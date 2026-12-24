import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createVoiceServer, listenOptions, remoteOptions } from './server.mjs';
import { RigArmWorld } from '../world/world.js';

const chat = '/v1/chat/completions';
const callback = '/internal/reply';
const input = { model: 'coo', messages: [{ role: 'user', content: '你好' }] };

async function fixture(t, options = {}) {
  const events = [];
  const logs = [];
  const remote = { connected: true, scopes: ['event.push'], async pushEvent(e) {
    events.push(e);
    return { cursor: events.length };
  } };
  const server = createVoiceServer({ remote, logger: line => logs.push(line), timeoutMs: 1500, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body, headers = {}, signal) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, signal,
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  const health = () => fetch(base + '/health').then(res => res.json());
  const world = new RigArmWorld({ cfg: { replyUrl: base + callback } });
  const reply = world.tools().find(t => t.name === 'kaka_reply').handler;
  async function event(index) {
    for (let i = 0; i < 100 && !events[index]; i++) await delay(5);
    assert.ok(events[index], 'missing voice event ' + index);
    return events[index].meta.request_id;
  }
  return { base, post, health, remote, logs, events, event, reply, world };
}

test('default is local, LAN requires explicit opt-in and separate key', () => {
  assert.deepEqual(listenOptions({}, ''), { host: '127.0.0.1', port: 18090 });
  assert.throws(() => listenOptions({ COO_LLM_HOST: '0.0.0.0' }, ''));
  assert.throws(() => createVoiceServer({ key: 'coo' }));
  assert.throws(() => createVoiceServer({ timeoutMs: NaN }));
  assert.equal(listenOptions({ COO_LLM_HOST: '0.0.0.0' }, 'a'.repeat(32)).host, '0.0.0.0');
});

test('no fallback to demo or excess permissions when connecting SDK', () => {
  const client = { clientId: 'demo', token: 'fake', scopes: ['event.push'] };
  assert.throws(() => remoteOptions({ clients: [client] }));
  client.clientId = 'kaka_llm';
  assert.equal(remoteOptions({ clients: [client] }).clientId, client.clientId);
  assert.throws(() => remoteOptions({ clients: [client], bind: '0.0.0.0' }));
  client.scopes.push('event.read');
  assert.throws(() => remoteOptions({ clients: [client] }));
});

test('only current user transcript reaches Coo, not history, supplied instructions or tools', async t => {
  const f = await fixture(t);
  const pending = f.post(chat, { model: 'coo', enable_thinking: false, tools: [{ name: 'untrusted' }],
    messages: [{ role: 'system', content: 'untrusted' }, { role: 'user', content: 'past' },
      { role: 'assistant', content: 'old reply' }, { role: 'user', content: [
        { type: 'input_text', text: '你好' }, { type: 'text', text: '卡卡' }] }] });
  const request_id = await f.event(0);
  assert.match(request_id, /^[a-f0-9]{24}$/);
  assert.equal(f.events[0].idempotencyKey, request_id);
  assert.equal(JSON.parse(f.events[0].text.split('\n').at(-1)).request_id, request_id);
  assert.match(f.events[0].text, /你好 卡卡/);
  assert.match(f.events[0].text, /扭头找我→rig_arm_find.*head/);
  assert.match(f.events[0].text, /转转身子找我→rig_arm_find.*body/);
  assert.doesNotMatch(f.events[0].text, /yaw 10°/);
  assert.doesNotMatch(f.events[0].text, /untrusted|past|old reply/);
  assert.equal((await f.health()).pending, 1);
  assert.equal((await f.post(callback, { text: 'missing' })).status, 400);
  assert.equal((await f.post(callback, { request_id: 'wrong', text: 'wrong' })).status, 409);
  assert.equal((await f.post(chat, input)).status, 429);
  assert.equal((await f.reply({ request_id, text: '收到' })).failed, undefined);
  const body = await (await pending).json();
  assert.equal(body.choices[0].message.content, '收到');
  assert.equal(body.choices[0].message.tool_calls, undefined);
  assert.equal(f.events.length, 1);
  assert.equal((await f.post(callback, { request_id, text: 'duplicate' })).status, 409);
  const h = await f.health();
  assert.equal(h.pending, 0);
  assert.equal(h.last.outcome, 'answered');
  assert.ok(!JSON.stringify([h, f.logs, body.id]).includes(request_id));
  assert.doesNotMatch(JSON.stringify([h, f.logs]), /你好|收到/);
});

test('rig_local SSE gets immediate comments, heartbeats, one answer, stop and DONE', async t => {
  const f = await fixture(t, { heartbeatMs: 15 });
  const res = await f.post(chat, { ...input, stream: true });
  assert.match(res.headers.get('content-type'), /text\/event-stream/);
  const request_id = await f.event(0);
  await delay(45);
  assert.equal((await f.reply({ request_id, text: '答复。' })).failed, undefined);
  const wire = await res.text();
  assert.ok(wire.startsWith(': waiting\n\n'));
  assert.ok(wire.split(': waiting').length >= 3);
  const frames = wire.split('\n\n').filter(b => b.startsWith('data: ')).map(b => b.slice(6));
  assert.equal(frames.length, 3);
  assert.deepEqual(JSON.parse(frames[0]).choices[0].delta, { role: 'assistant', content: '答复。' });
  assert.equal(JSON.parse(frames[1]).choices[0].finish_reason, 'stop');
  assert.equal(frames[2], '[DONE]');
});

test('late callback after timeout cannot satisfy the next request', async t => {
  const f = await fixture(t, { timeoutMs: 220, fallback: '已超时' });
  const first = await (await f.post(chat, input)).json();
  assert.equal(first.choices[0].message.content, '已超时');
  assert.equal((await f.health()).last.outcome, 'timeout');
  const second = f.post(chat, input);
  const id = await f.event(1);
  assert.notEqual(id, await f.event(0));
  assert.equal((await f.reply({ request_id: await f.event(0), text: '前一轮' })).failed, true);
  assert.equal((await f.reply({ request_id: id, text: '本轮' })).failed, undefined);
  assert.equal((await (await second).json()).choices[0].message.content, '本轮');
});

test('client disconnect revokes the turn, even with a pending gateway ack', async t => {
  const f = await fixture(t);
  const deferred = Promise.withResolvers();
  const send = f.remote.pushEvent;
  f.remote.pushEvent = e => { f.events.push(e); return deferred.promise; };
  const ctrl = new AbortController();
  const res = await f.post(chat, { ...input, stream: true }, {}, ctrl.signal);
  assert.equal(res.status, 200);
  const oldId = await f.event(0);
  ctrl.abort();
  for (let n = 0; n < 60 && (await f.health()).pending; n++) await delay(5);
  assert.equal((await f.health()).last.outcome, 'cancelled');
  f.remote.pushEvent = send;
  const second = f.post(chat, input);
  const request_id = await f.event(1);
  deferred.reject(new Error('late rejection'));
  assert.equal((await f.post(callback, { request_id: oldId, text: 'old' })).status, 409);
  assert.equal((await f.reply({ request_id, text: 'new' })).failed, undefined);
  assert.equal((await (await second).json()).choices[0].message.content, 'new');
});

test('offline and gateway rejection are not answers and reveal no internal errors', async t => {
  const f = await fixture(t, { fallback: '未收到' });
  f.remote.connected = false;
  assert.equal((await f.health()).ok, false);
  assert.equal((await (await f.post(chat, input)).json()).choices[0].message.content, '未收到');
  assert.equal((await f.health()).last.outcome, 'offline');
  assert.equal(f.events.length, 0);
  f.remote.connected = true;
  f.remote.pushEvent = async () => { throw new Error('private failure'); };
  assert.equal((await (await f.post(chat, input)).json()).choices[0].message.content, '未收到');
  assert.equal((await f.health()).last.outcome, 'push_failed');
  assert.doesNotMatch(f.logs.join(' '), /private failure/);
});

test('device auth, browser and input boundaries fail before push', async t => {
  const key = 'a'.repeat(40);
  const f = await fixture(t, { key });
  const auth = { Authorization: 'Bearer ' + key };
  assert.equal((await f.post(chat, input)).status, 401);
  assert.equal((await f.post(chat, input, { Authorization: 'Bearer invalid' })).status, 401);
  assert.equal((await fetch(f.base + '/v1/models')).status, 401);
  assert.equal((await fetch(f.base + '/v1/models', { headers: auth })).status, 200);
  assert.equal((await f.post(chat, input, { ...auth, origin: 'http://localhost' })).status, 403);
  assert.equal((await f.post(chat, input, { ...auth, 'Content-Type': 'text/plain' })).status, 415);
  assert.equal((await f.post(chat, 'oops', auth)).status, 400);
  assert.equal((await f.post(callback, { text: 'x'.repeat(9000) })).status, 413);
  assert.equal((await f.post(chat, { ...input, model: 'other' }, auth)).status, 404);
  for (const last of [{ role: 'user', content: '' }, { role: 'tool', content: 'x' },
    { role: 'user', content: 'x'.repeat(1001) }]) {
    assert.equal((await f.post(chat, { messages: [...input.messages, last] }, auth)).status, 400);
  }
  assert.equal(f.events.length, 0);
  const good = f.post(chat, input, auth);
  assert.equal((await f.reply({ request_id: await f.event(0), text: 'ok' })).failed, undefined);
  assert.equal((await good).status, 200);
});
