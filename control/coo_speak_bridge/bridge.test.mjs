import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createServer } from 'node:http';
import { copyFile, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sayAndWait, splitText } from './bridge.mjs';

const resources = (round, active = 0, kind = 1) => ({ round, active, kind, min: 1335, e_free: 7787 });
const audio = (state, active = 0, age = 300) => ({ state, active, age });
function fake(steps) {
  let ms = 0;
  const calls = [];
  const device = { async callTool(name, args) {
    const key = name.split('.').at(-1);
    calls.push(key);
    const value = steps.shift();
    if (value instanceof Error) throw value;
    assert.ok(value, '多余调用 ' + key);
    if (value === 'ack' || value === 'reject') {
      assert.equal(key, 'say');
      assert.ok(Buffer.byteLength(args.text) <= 300);
      return { text: String(value === 'ack') };
    }
    assert.equal(key, 'round' in value ? 'get_resources' : 'get_interaction');
    return { text: JSON.stringify(value) };
  }};
  const run = (opts = {}) => sayAndWait(device, '跨段', {
    retries: 0, now: () => ms, wait: async duration => { ms += duration; }, ...opts,
  });
  return { run, calls, steps, time: () => ms };
}
const begin = [resources(3), audio(0), 'ack'];

test('UTF-8 硬上限、代理对和中文标点', () => {
  const input = '中'.repeat(99) + '😄' + '一二三，四五六。'.repeat(50);
  const parts = splitText(input, 500, 999);
  assert.equal(parts.join(''), input);
  assert.ok(parts.every(p => Buffer.byteLength(p) <= 300 && p.isWellFormed()));
  assert.throws(() => splitText('😄', 1), RangeError);
});

test('先等同一轮结束，SPEAK 或语音仍活动时继续等待，HOLD 时可续发', async () => {
  const f = fake([...begin, resources(3), resources(4, 1), resources(4), audio(3),
    resources(4), audio(5, 1), resources(4), audio(5)]);
  let accepted;
  const r = await f.run({ onAccepted: () => { accepted = f.time(); } });
  assert.equal(accepted, 0);
  assert.equal(f.time(), 4000);
  assert.equal(r.round, 4);
  assert.equal(r.min, 1335);
  assert.equal(f.steps.length, 0);
});

test('前一轮仍忙时不发新 say，连续 12 轮串行并覆盖计数器回绕', async () => {
  const steps = [resources(0xfffffffe, 1), resources(0xffffffff), audio(3, 1)];
  for (let i = 0; i < 12; ++i) {
    steps.push(resources((i - 1) >>> 0), audio(0), 'ack', resources(i, 1), resources(i), audio(i % 2 ? 4 : 5));
  }
  const f = fake(steps);
  for (let i = 0; i < 12; ++i) assert.equal((await f.run()).round, i);
  assert.equal(f.calls.filter(k => k === 'say').length, 12);
  assert.equal(f.steps.length, 0);
});

test('拒绝、丢回执时均不重发，遥测临时失败可只读重试', async () => {
  for (const value of ['reject', new Error('ack lost')]) {
    const f = fake([resources(3), audio(0), value]);
    await assert.rejects(f.run({ retries: 1 }), /未确认受理|ack lost/);
    assert.equal(f.calls.filter(k => k === 'say').length, 1);
  }
  const f = fake([...begin, new Error('late'), resources(4), audio(0)]);
  assert.equal((await f.run({ retries: 1 })).round, 4);
  assert.equal(f.calls.filter(k => k === 'say').length, 1);
});

test('设备重启、取景抢占、跳轮、转听和旧音频不能被算作完成', async () => {
  for (const [steps, pattern] of [
    [[resources(0)], /轮次/], [[resources(4, 0, 2)], /轮次/], [[resources(5)], /轮次/],
    [[resources(4), audio(2)], /聆听/], [[resources(4), audio(0, 0, 120000)], /语音帧/],
    [[resources(4), audio(5, 0, null)], /语音帧/], [[resources(4), audio(null)], /遥测/],
  ]) await assert.rejects(fake([...begin, ...steps]).run(), pattern);
});

test('只有受理或只有持续忙均会超时', async () => {
  for (const r of [resources(3), resources(4, 1)]) {
    await assert.rejects(fake([...begin, r]).run({ timeoutMs: 1000 }), /超时/);
  }
});

test('命令行用本机模拟 MCP 完整播两段，首段无输出时禁止第二次下发', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'kaka-bridge-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'bridge.mjs');
  await copyFile(new URL('./bridge.mjs', import.meta.url), file);
  await writeFile(join(dir, 'config.json'), '{"gatewayHealthUrl":"","dryRun":false}');
  let round = 0, silent = false, outputChecked = true, overlap = false;
  const chunks = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { id, method, params } = JSON.parse(raw);
    let result = { capabilities: { tools: {} } };
    if (method === 'tools/call') {
      let value;
      if (params.name === 'self.audio_speaker.say') {
        if (!outputChecked) overlap = true;
        outputChecked = false;
        chunks.push(params.arguments.text);
        round++;
        value = true;
      } else if (params.name === 'self.arm.get_resources') {
        value = resources(round);
      } else {
        value = audio(5, 0, silent ? 999999 : 100);
        outputChecked = true;
      }
      result = { content: [{ type: 'text', text: JSON.stringify(value) }] };
    }
    res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const input = '长'.repeat(101);
  const run = () => promisify(execFile)(process.execPath, [file, '--say', input], {
    timeout: 10000, env: { ...process.env, COO_BRIDGE_DRY_RUN: '0', COO_BRIDGE_GATEWAY_HEALTH_URL: '',
      DEVICE_MCP_URL: 'http://127.0.0.1:' + server.address().port + '/mcp' },
  });
  const { stdout } = await run();
  assert.match(stdout, /cli-mirrored.*confirmed=2 ok=true/);
  assert.equal(chunks.join(''), input);
  assert.equal(overlap, false);
  silent = true;
  await assert.rejects(run(), err => err.code === 1 && /cli-say-fail/.test(err.stdout));
  assert.equal(chunks.length, 3);
});
