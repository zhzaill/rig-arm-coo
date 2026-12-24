import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createVoiceServer, parseMultipart } from './server.mjs';
import { RigArmWorld } from '../world/world.js';

const KEY = 'k'.repeat(40);
const AUTH = { Authorization: 'Bearer ' + KEY };
const DEFAULT_QUESTION = '请用一两句中文描述你看到的东西。';
const explainPath = '/camera/explain';

// ── helpers ──────────────────────────────────────────────────────────

function makeMultipart(boundary, parts) {
  const chunks = [];
  for (const part of parts) {
    let head = `--${boundary}\r\nContent-Disposition: form-data; name="${part.name}"`;
    if (part.filename !== undefined) head += `; filename="${part.filename}"`;
    head += '\r\n';
    if (part.type) head += `Content-Type: ${part.type}\r\n`;
    head += '\r\n';
    chunks.push(Buffer.from(head, 'utf8'), Buffer.isBuffer(part.data) ? part.data : Buffer.from(part.data, 'utf8'), Buffer.from('\r\n'));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return Buffer.concat(chunks);
}

function sampleImage() {
  // Includes every byte value and a CRLF sequence that looks like a delimiter prefix.
  const bytes = Buffer.alloc(1024);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i & 0xff;
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), bytes, Buffer.from('\r\n--not-the-boundary\r\n')]);
}

async function freePort() {
  const s = net.createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const port = s.address().port;
  s.close();
  await once(s, 'close');
  return port;
}

async function gateway(t, options = {}) {
  const logs = [];
  const remote = { connected: true, scopes: ['event.push'], async pushEvent() { return { cursor: 1 }; } };
  const server = createVoiceServer({ remote, logger: l => logs.push(l), ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const postExplain = (body, headers = {}) => fetch(base + explainPath, { method: 'POST', headers, body });
  return { server, base, port: server.address().port, postExplain, logs };
}

async function fakeVlm(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const text = Buffer.concat(chunks).toString('utf8');
      let body = null;
      try { body = JSON.parse(text); } catch {}
      requests.push({ method: req.method, url: req.url, headers: req.headers, body, rawLength: text.length });
      await respond(req, res, body, requests);
    } catch (e) {
      try { res.writeHead(500); res.end(String(e)); } catch {}
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections?.(); });
  return { url: 'http://127.0.0.1:' + server.address().port + '/v1/chat/completions', requests };
}

function chunkedPost(port, path, headers, chunks) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'POST', headers }, res => {
      const b = [];
      res.on('data', c => b.push(c));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(b).toString('utf8') }));
    });
    req.on('error', reject);
    (async () => {
      for (const c of chunks) { req.write(c); await delay(5); }
      req.end();
    })().catch(reject);
  });
}

function okAnswer(text = '这是一张红色的图片。') {
  return { choices: [{ index: 0, message: { role: 'assistant', content: '  ' + text + '  ' } }] };
}

const device = 'DC:00:00:00:00:01';
const jpeg = Buffer.concat([sampleImage(), Buffer.from([0xff, 0xd9])]);
function upload(g, question, { bytes = jpeg, id = device.toLowerCase(), auth = AUTH } = {}) {
  const boundary = '----ESP32_CAMERA_BOUNDARY';
  return g.postExplain(makeMultipart(boundary, [
    { name: 'question', data: question },
    { name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: bytes },
  ]), { ...auth, 'Device-Id': id, 'Content-Type': 'multipart/form-data; boundary=' + boundary });
}

test('camera tickets: loopback only, one device, one complete frame, one reader, no VLM', async t => {
  const vlm = await fakeVlm(t, (_, res) => res.end());
  const g = await gateway(t, { key: KEY, vlmUrl: vlm.url });
  const mailbox = (body, headers = {}) => fetch(g.base + '/internal/camera', {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const reserve = { device_id: device };
  assert.equal((await mailbox(reserve, { Origin: 'http://example.invalid' })).status, 403);
  assert.equal((await mailbox({ device_id: 'other' })).status, 400);
  const { ticket } = await (await mailbox(reserve)).json();
  const question = 'coo-frame:' + ticket;
  assert.equal((await mailbox(reserve)).status, 409);
  assert.equal((await mailbox({ ticket })).status, 409);
  assert.equal((await upload(g, question, { auth: {} })).status, 401);
  assert.equal((await upload(g, question, { id: '00:00:00:00:00:00' })).status, 409);
  assert.equal((await upload(g, question, { bytes: sampleImage() })).status, 400);
  assert.equal((await upload(g, 'coo-frame:old')).status, 409);
  assert.equal(await (await upload(g, question)).text(), question);
  assert.equal((await upload(g, question)).status, 409);
  assert.equal((await mailbox({ ticket: 'wrong' })).status, 409);
  const frame = await mailbox({ ticket });
  assert.equal(frame.headers.get('content-type'), 'image/jpeg');
  assert.equal(frame.headers.get('cache-control'), 'no-store');
  assert.deepEqual(Buffer.from(await frame.arrayBuffer()), jpeg);
  assert.equal((await mailbox({ ticket })).status, 409);
  assert.equal((await upload(g, question)).status, 409);
  assert.equal(vlm.requests.length, 0);
});

test('World -> simulated firmware -> real HTTP gateway -> same tool outcome, without a second event', async t => {
  const g = await gateway(t, { key: KEY });
  const seen = [];
  let pendingView = null, pendingQuestion = null, viewSeq = 0;
  const world = new RigArmWorld({ cfg: { mcpMode: 'rig_local', mcpUrl: 'http://rig-arm-0001.local/mcp',
    replyUrl: g.base + '/internal/reply' } }, async (url, init) => {
    if (url === g.base + '/internal/camera') return fetch(url, init);
    assert.equal(url, 'http://rig-arm-0001.local/mcp');
    const { id, method, params } = JSON.parse(init.body);
    let result;
    if (method === 'initialize') result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} },
      serverInfo: { name: 'rig-arm-0001' } };
    else if (method === 'notifications/initialized') return new Response(null, { status: 202 });
    else if (method === 'tools/list') result = { tools: [
      { name: 'self.camera.take_photo',
        inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] } },
      // 2026-12-23：World 自阶段②起要求异步取景契约（take_photo→capture_status→mailbox）。
      { name: 'self.camera.capture_status', inputSchema: { type: 'object', properties: {} } }] };
    else {
      if (params.name === 'self.camera.take_photo') {
        seen.push(params.arguments.question);
        assert.match(params.arguments.question, /^coo-frame:[0-9a-f]{32}$/);
        pendingView = 'v' + (++viewSeq);
        pendingQuestion = seen.at(-1);
        result = { content: [{ type: 'text', text: JSON.stringify({ accepted: true, view: pendingView, state: 'uploading' }) }] };
      } else if (params.name === 'self.camera.capture_status') {
        assert.equal(pendingView !== null, true);
        const response = await upload(g, pendingQuestion);
        const text = await response.text();
        result = { content: [{ type: 'text', text: JSON.stringify({ view: pendingView, state: 'done',
          code: response.ok ? 0 : -5, text }) }] };
        pendingView = null; pendingQuestion = null;
      } else assert.fail('unexpected tool ' + params.name);
    }
    return Response.json({ jsonrpc: '2.0', id, result });
  });
  const look = world.tools().find(t => t.name === 'rig_arm_look');
  for (let i = 0; i < 2; i++) {
    const r = await look.handler({ question: '这是什么？' });
    assert.equal(r.failed, undefined, r.text);
    assert.deepEqual(r.blobs[0].bytes, jpeg);
    assert.equal(r.blobs[0].mime, 'image/jpeg');
  }
  assert.notEqual(seen[0], seen[1]);
});

// ── multipart parser (unit) ──────────────────────────────────────────

test('parseMultipart extracts UTF-8 question and binary file without corrupting bytes', () => {
  const boundary = '----kakaBoundary7MA4YWxkTrZu0gW';
  const image = sampleImage();
  const body = makeMultipart(boundary, [
    { name: 'question', data: '图片里是什么？请用中文。' },
    { name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: image },
  ]);
  const parts = parseMultipart(body, boundary);
  assert.equal(parts.length, 2);
  assert.equal(parts[0].name, 'question');
  assert.equal(parts[0].data.toString('utf8'), '图片里是什么？请用中文。');
  assert.equal(parts[1].name, 'file');
  assert.equal(parts[1].filename, 'camera.jpg');
  assert.equal(parts[1].contentType, 'image/jpeg');
  assert.ok(parts[1].data.equals(image), 'image bytes must be intact');
  // A body with no delimiter / missing closing boundary is rejected, not silently truncated.
  assert.throws(() => parseMultipart(Buffer.from('garbage'), boundary));
  assert.throws(() => parseMultipart(body.subarray(0, body.length - 20), boundary));
  // Preamble before the first delimiter is tolerated.
  const withPreamble = Buffer.concat([Buffer.from('preamble\r\n'), body]);
  assert.equal(parseMultipart(withPreamble, boundary).length, 2);
});

// ── success path ─────────────────────────────────────────────────────

test('camera explain forwards question + data URL to VLM and returns plain-text answer', async t => {
  const vlm = await fakeVlm(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(okAnswer()));
  });
  const g = await gateway(t, { key: KEY, vlmUrl: vlm.url, vlmModel: 'qwen2.5vl:3b',
    vlmKey: 'vlm-secret-key', vlmTimeoutMs: 5000 });
  const image = sampleImage();
  const boundary = 'kaka-boundary-001';
  const body = makeMultipart(boundary, [
    { name: 'question', data: '图片里是什么？' },
    { name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: image },
  ]);
  const res = await g.postExplain(body, { ...AUTH,
    'Content-Type': 'multipart/form-data; boundary=' + boundary });
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'text/plain; charset=utf-8');
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.equal(text, '这是一张红色的图片。');

  assert.equal(vlm.requests.length, 1);
  const up = vlm.requests[0];
  assert.equal(up.method, 'POST');
  assert.equal(up.url, '/v1/chat/completions');
  assert.equal(up.headers.authorization, 'Bearer vlm-secret-key');
  assert.equal(up.headers['content-type'], 'application/json');
  assert.equal(up.body.model, 'qwen2.5vl:3b');
  assert.equal(up.body.stream, false);
  assert.equal(up.body.max_tokens, 200);
  const content = up.body.messages[0].content;
  assert.equal(up.body.messages[0].role, 'user');
  assert.deepEqual(content[0], { type: 'text', text: '图片里是什么？' });
  assert.equal(content[1].type, 'image_url');
  assert.equal(content[1].image_url.url, 'data:image/jpeg;base64,' + image.toString('base64'));

  // Logs record lengths/durations only: no image/base64 and no keys.
  const logged = g.logs.join('\n');
  assert.match(logged, /camera explain ok img=\d+ q=\d+ answer=\d+ \d+ms/);
  assert.ok(!logged.includes(image.toString('base64').slice(0, 32)), 'log must not contain image data');
  assert.ok(!logged.includes('vlm-secret-key'), 'log must not contain the VLM key');
  assert.ok(!logged.includes('图片里是什么'), 'log must not contain the question text');
});

test('empty question falls back to default prompt; missing vlmKey sends no Authorization header', async t => {
  const vlm = await fakeVlm(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(okAnswer('红色方块。')));
  });
  const g = await gateway(t, { key: KEY, vlmUrl: vlm.url });
  const boundary = 'b2';
  const body = makeMultipart(boundary, [
    { name: 'question', data: '   ' },
    { name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: Buffer.from([1, 2, 3, 4]) },
  ]);
  const res = await g.postExplain(body, { ...AUTH, 'Content-Type': 'multipart/form-data; boundary=' + boundary });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), '红色方块。');
  assert.equal(vlm.requests[0].body.messages[0].content[0].text, DEFAULT_QUESTION);
  assert.equal(vlm.requests[0].headers.authorization, undefined);

  // No question field at all also uses the default.
  const b3 = 'b3';
  const body2 = makeMultipart(b3, [{ name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: Buffer.from([9]) }]);
  const res2 = await g.postExplain(body2, { ...AUTH, 'Content-Type': 'multipart/form-data; boundary=' + b3 });
  assert.equal(res2.status, 200);
  assert.equal(vlm.requests[1].body.messages[0].content[0].text, DEFAULT_QUESTION);
});

// ── request parsing edge cases ───────────────────────────────────────

test('chunked multipart request with firmware headers is accepted', async t => {
  const vlm = await fakeVlm(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(okAnswer('一个红色的圆形。')));
  });
  const g = await gateway(t, { key: KEY, vlmUrl: vlm.url });
  const boundary = '----firmwareChunkedBoundary';
  const body = makeMultipart(boundary, [
    { name: 'question', data: '这是什么颜色？' },
    { name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: sampleImage() },
  ]);
  // Three writes, no Content-Length: Node adds Transfer-Encoding: chunked itself.
  const cut1 = Math.floor(body.length / 3);
  const cut2 = Math.floor(body.length * 2 / 3);
  const r = await chunkedPost(g.port, explainPath, {
    'Content-Type': 'multipart/form-data; boundary=' + boundary,
    'Transfer-Encoding': 'chunked',
    Authorization: 'Bearer ' + KEY,
    'Device-Id': 'dc:00:00:00:00:01',
    'Client-Id': 'kaka-test',
  }, [body.subarray(0, cut1), body.subarray(cut1, cut2), body.subarray(cut2)]);
  assert.equal(r.status, 200, r.body);
  assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
  assert.equal(r.body, '一个红色的圆形。');
  assert.equal(vlm.requests[0].body.messages[0].content[0].text, '这是什么颜色？');
});

test('quoted boundary in Content-Type is supported', async t => {
  const vlm = await fakeVlm(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(okAnswer('ok')));
  });
  const g = await gateway(t, { key: KEY, vlmUrl: vlm.url });
  const boundary = 'quoted-boundary-42';
  const body = makeMultipart(boundary, [
    { name: 'question', data: 'q' },
    { name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: Buffer.from([7, 7]) },
  ]);
  const res = await g.postExplain(body, { ...AUTH,
    'Content-Type': `multipart/form-data; boundary="${boundary}"` });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), 'ok');
});

test('camera explain rejects missing auth, Origin, wrong content type, bad bodies and wrong method', async t => {
  const vlm = await fakeVlm(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(okAnswer()));
  });
  const g = await gateway(t, { key: KEY, vlmUrl: vlm.url });
  const boundary = 'b4';
  const good = makeMultipart(boundary, [
    { name: 'question', data: 'q' },
    { name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: Buffer.from([1, 2, 3]) },
  ]);
  const ct = 'multipart/form-data; boundary=' + boundary;

  // 401 before anything else: no key, wrong key, wrong scheme.
  let r = await g.postExplain(good, { 'Content-Type': ct });
  assert.equal(r.status, 401);
  r = await g.postExplain(good, { 'Content-Type': ct, Authorization: 'Bearer wrong' });
  assert.equal(r.status, 401);
  r = await g.postExplain(good, { 'Content-Type': ct, Authorization: 'Basic ' + 'a'.repeat(40) });
  assert.equal(r.status, 401);
  // Origin header is forbidden (same as /v1), even with a valid key.
  r = await g.postExplain(good, { ...AUTH, 'Content-Type': ct, Origin: 'http://evil.example' });
  assert.equal(r.status, 403);
  // Wrong method / path.
  r = await fetch(g.base + explainPath, { headers: AUTH });
  assert.equal(r.status, 404);
  r = await g.postExplain(good, { ...AUTH, 'Content-Type': 'application/json' });
  assert.equal(r.status, 415);
  assert.deepEqual(await r.json(), { error: { message: 'multipart/form-data required' } });
  r = await g.postExplain(good, { ...AUTH, 'Content-Type': 'multipart/form-data' });
  assert.equal(r.status, 400);
  // Missing file field -> 400 JSON.
  const noFile = makeMultipart(boundary, [{ name: 'question', data: 'q' }]);
  r = await g.postExplain(noFile, { ...AUTH, 'Content-Type': ct });
  assert.equal(r.status, 400);
  assert.equal((await r.json()).error.message, 'file field required');
  // Empty file -> 400.
  const emptyFile = makeMultipart(boundary, [{ name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: Buffer.alloc(0) }]);
  r = await g.postExplain(emptyFile, { ...AUTH, 'Content-Type': ct });
  assert.equal(r.status, 400);
  // Garbage body (no boundary lines at all) -> 400 JSON.
  r = await g.postExplain(Buffer.from('not multipart at all'), { ...AUTH, 'Content-Type': ct });
  assert.equal(r.status, 400);
  assert.deepEqual(await r.json(), { error: { message: 'invalid multipart body' } });
  // Truncated multipart -> 400.
  r = await g.postExplain(good.subarray(0, good.length - 10), { ...AUTH, 'Content-Type': ct });
  assert.equal(r.status, 400);
  // None of these reached the VLM.
  assert.equal(vlm.requests.length, 0);
});

test('camera explain rejects bodies over 6 MB with 413', async t => {
  const vlm = await fakeVlm(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(okAnswer()));
  });
  const g = await gateway(t, { key: KEY, vlmUrl: vlm.url });
  const boundary = 'big';
  const body = makeMultipart(boundary, [
    { name: 'question', data: 'q' },
    { name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: Buffer.alloc(6 * 1024 * 1024, 1) },
  ]);
  const res = await g.postExplain(body, { ...AUTH, 'Content-Type': 'multipart/form-data; boundary=' + boundary });
  assert.equal(res.status, 413);
  assert.deepEqual(await res.json(), { error: { message: 'body too large' } });
  assert.equal(vlm.requests.length, 0);

  // Just under the limit (plus multipart overhead) must still be accepted.
  const okBoundary = 'under';
  const okBody = makeMultipart(okBoundary, [
    { name: 'question', data: 'q' },
    { name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: Buffer.alloc(5 * 1024 * 1024, 2) },
  ]);
  const res2 = await g.postExplain(okBody, { ...AUTH, 'Content-Type': 'multipart/form-data; boundary=' + okBoundary });
  assert.equal(res2.status, 200);
  assert.equal(vlm.requests.length, 1);
  assert.equal(vlm.requests[0].body.messages[0].content[1].image_url.url.startsWith('data:image/jpeg;base64,'), true);
});

// ── VLM backend failures ─────────────────────────────────────────────

test('VLM backend unreachable, non-2xx, timeout -> 503 vlm backend unavailable', async t => {
  const boundary = 'err';
  const body = makeMultipart(boundary, [
    { name: 'question', data: 'q' },
    { name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: Buffer.from([1, 2, 3]) },
  ]);
  const headers = { ...AUTH, 'Content-Type': 'multipart/form-data; boundary=' + boundary };

  // Unreachable: a port with nothing listening.
  const deadPort = await freePort();
  const g1 = await gateway(t, { key: KEY, vlmUrl: 'http://127.0.0.1:' + deadPort + '/v1/chat/completions' });
  let res = await g1.postExplain(body, headers);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: { message: 'vlm backend unavailable' } });
  assert.match(g1.logs.join('\n'), /camera explain failed \(vlm unavailable\)/);

  // Backend 500 and 401 are mapped to 503 (firmware only accepts 200 as success).
  for (const status of [500, 401, 404, 429]) {
    const vlm = await fakeVlm(t, (req, r) => { r.writeHead(status, { 'Content-Type': 'application/json' }); r.end('{"error":"no"}'); });
    const g = await gateway(t, { key: KEY, vlmUrl: vlm.url });
    res = await g.postExplain(body, headers);
    assert.equal(res.status, 503, 'backend ' + status);
    assert.deepEqual(await res.json(), { error: { message: 'vlm backend unavailable' } });
    assert.ok(!g.logs.join('\n').includes('"no"'), 'backend body must not be logged');
  }

  // Timeout: backend accepts but never replies.
  const hang = await fakeVlm(t, () => new Promise(() => {}));
  const g2 = await gateway(t, { key: KEY, vlmUrl: hang.url, vlmTimeoutMs: 150 });
  const started = Date.now();
  res = await g2.postExplain(body, headers);
  const elapsed = Date.now() - started;
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: { message: 'vlm backend unavailable' } });
  assert.ok(elapsed < 3000, 'timeout should map promptly, took ' + elapsed + 'ms');

  // Timeout while reading the response body (headers sent, body stalls) -> 503 as well.
  const stall = await fakeVlm(t, (req, r) => {
    r.writeHead(200, { 'Content-Type': 'application/json' });
    r.write('{"choices":[{"message":{"content":"part');
  });
  const g3 = await gateway(t, { key: KEY, vlmUrl: stall.url, vlmTimeoutMs: 150 });
  res = await g3.postExplain(body, headers);
  assert.equal(res.status, 503);
  assert.deepEqual(await res.json(), { error: { message: 'vlm backend unavailable' } });
  assert.match(g3.logs.join('\n'), /camera explain failed \(vlm timeout\)/);
});

test('VLM backend empty answer or malformed response -> 502', async t => {
  const boundary = 'bad';
  const body = makeMultipart(boundary, [
    { name: 'question', data: 'q' },
    { name: 'file', filename: 'camera.jpg', type: 'image/jpeg', data: Buffer.from([1, 2, 3]) },
  ]);
  const headers = { ...AUTH, 'Content-Type': 'multipart/form-data; boundary=' + boundary };

  const cases = [
    ['blank content', JSON.stringify({ choices: [{ message: { content: '   \n ' } }] })],
    ['null content', JSON.stringify({ choices: [{ message: { content: null } }] })],
    ['no choices', JSON.stringify({ choices: [] })],
    ['not json', '<html>oops</html>'],
  ];
  for (const [label, payload] of cases) {
    const vlm = await fakeVlm(t, (req, r) => { r.writeHead(200, { 'Content-Type': 'application/json' }); r.end(payload); });
    const g = await gateway(t, { key: KEY, vlmUrl: vlm.url });
    const res = await g.postExplain(body, headers);
    assert.equal(res.status, 502, label);
    const data = await res.json();
    assert.ok(data.error && data.error.message, label);
  }
});
