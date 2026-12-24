#!/usr/bin/env node
// Live loopback verification of the rig-arm World's rig_local mode against a
// MOCK rig_local MCP device on ephemeral loopback (no real device, no cloud, no secrets).
// Run: node local_loopback.mjs
import http from 'node:http';
import assert from 'node:assert/strict';
import { RigArmWorld } from './world.js';

const DEVICE = 'DC:00:00:00:00:01';
const MOCK_URL = 'http://192.168.0.10/mcp'; // schema validation only; fetch below always targets loopback

const int = (name, min, max, extra = {}) => ({ type: 'integer', minimum: min, maximum: max, description: name, ...extra });
const TOOLS = [
  { name: 'self.get_device_status', description: 'status', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.audio_speaker.set_volume', description: 'vol', inputSchema: { type: 'object', properties: { volume: int('volume', 0, 100) }, required: ['volume'] } },
  { name: 'self.arm.x', description: 'x', inputSchema: { type: 'object', properties: { x: int('x', -3, 3) }, required: ['x'] } },
  { name: 'self.arm.y', description: 'y', inputSchema: { type: 'object', properties: { y: int('y', -2, 2) }, required: ['y'] } },
  { name: 'self.arm.z', description: 'z', inputSchema: { type: 'object', properties: { z: int('z', -5, 5) }, required: ['z'] } },
  { name: 'self.arm.yaw', description: 'yaw', inputSchema: { type: 'object', properties: { yaw: int('yaw', -150, 150) }, required: ['yaw'] } },
  { name: 'self.arm.pitch', description: 'pitch', inputSchema: { type: 'object', properties: { pitch: int('pitch', -30, 30) }, required: ['pitch'] } },
  { name: 'self.arm.roll', description: 'roll', inputSchema: { type: 'object', properties: { roll: int('roll', -30, 30) }, required: ['roll'] } },
  { name: 'self.arm.node', description: 'node', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.shake', description: 'shake', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.stretch', description: 'stretch', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.apology', description: 'apology', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.shy', description: 'shy', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.coquetry', description: 'coquetry', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.bow', description: 'bow', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.feign_death', description: 'feign_death', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.wag_tail', description: 'wag_tail', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.teach_start', description: 'teach', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.teach_stop', description: 'teach', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.teach_cancel', description: 'teach', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.teach_status', description: 'teach', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.arm.idle_motion', description: 'idle', inputSchema: { type: 'object', properties: { enable: int('enable', 0, 1, { enum: [0, 1] }) }, required: ['enable'] } },
  { name: 'self.camera.take_photo', description: 'photo', inputSchema: { type: 'object', properties: { question: { type: 'string' } }, required: ['question'] } },
  { name: 'self.camera.capture_status', description: 'capture status', inputSchema: { type: 'object', properties: {} } },
  { name: 'self.camera.preview', description: 'preview', inputSchema: { type: 'object', properties: {} } },
];

const calls = []; // {method, name, args, headers}
let lastPhoto = null, lastView = null, photoSeq = 0;

const server = http.createServer((req, res) => {
  if (req.method !== 'POST' || req.url !== '/mcp') { res.writeHead(404); res.end('not found'); return; }
  let body = '';
  req.on('data', c => { body += c; });
  req.on('end', () => {
    let msg;
    try { msg = JSON.parse(body); } catch { res.writeHead(400); res.end(); return; }
    const rec = { method: msg.method, id: msg.id, name: msg.params?.name, args: msg.params?.arguments,
      auth: req.headers.authorization || '', device: req.headers['x-device-id'] || '' };
    calls.push(rec);
    const send = (obj, status = 200) => { const s = JSON.stringify(obj); res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(s); };
    if (msg.method === 'initialize') return send({ jsonrpc: '2.0', id: msg.id, result: {
      protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'rig-arm-0001', version: '0.0.0-mock' } } });
    if (msg.method === 'notifications/initialized') { res.writeHead(202); res.end(); return; }
    if (msg.method === 'tools/list') return send({ jsonrpc: '2.0', id: msg.id, result: { tools: TOOLS } });
    if (msg.method === 'tools/call') {
      const name = msg.params?.name;
      let text;
      if (name === 'self.get_device_status') text = JSON.stringify({ battery: { level: 50 }, firmware_version: 'rig_local-3.7.0-mock', mock: true });
      else if (name === 'self.camera.take_photo') {
        lastPhoto = rec.args.question; lastView = 'v' + (++photoSeq);
        text = JSON.stringify({ accepted: true, view: lastView, state: 'uploading' });
      } else if (name === 'self.camera.capture_status') {
        text = JSON.stringify({ view: lastView, state: 'done', age_ms: 10, code: 0, text: lastPhoto });
      } else text = 'mock ' + name + ' ok';
      return send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text }], isError: false } });
    }
    send({ jsonrpc: '2.0', id: msg.id ?? null, error: { code: -32601, message: 'method not found' } });
  });
});

function mk(cfg, secret = () => { throw new Error('secret must not be read in rig_local mode'); }) {
  const ctx = { cfg: { mcpMode: 'rig_local', mcpUrl: MOCK_URL, deviceId: DEVICE, tokenSecret: 'RIG_ARM_MCP_TOKEN', requestTimeoutMs: 5000, ...cfg }, secret };
  // The loopback fixture must not contact a running voice gateway.
  return new RigArmWorld(ctx, (url, init) => {
    if (url === 'http://127.0.0.1:18090/internal/camera') {
      return JSON.parse(init.body).ticket
        ? new Response(Buffer.from([255,216,255,217]), { headers: { 'Content-Type': 'image/jpeg' } })
        : Response.json({ ticket: 'ab'.repeat(16) });
    }
    assert.equal(url, MOCK_URL);
    return fetch('http://127.0.0.1:' + server.address().port + '/mcp', init);
  });
}
const tool = (w, name) => w.tools().find(t => t.name === name);

let passed = 0;
async function check(name, fn) { try { await fn(); passed++; console.log('PASS', name); } catch (e) { console.log('FAIL', name, '-', e.message); process.exitCode = 1; } }

server.listen(0, '127.0.0.1', async () => {
  try {
    await check('read-only local status: preflight, no credentials, no secret read', async () => {
      calls.length = 0;
      const w = mk({ readOnly: true });
      const r = await tool(w, 'rig_arm_status').handler({});
      assert.equal(r.failed, undefined, r.text);
      assert.match(r.text, /rig_local-3\.7\.0-mock/);
      assert.deepEqual(calls.map(c => c.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
      assert.equal(calls.at(-1).name, 'self.get_device_status');
      assert.ok(calls.every(c => c.auth === '' && c.device === ''), 'no cloud credentials on local MCP');
    });

    await check('read-only rejects writes before any device traffic', async () => {
      calls.length = 0;
      const w = mk({ readOnly: true });
      const r = await tool(w, 'rig_arm_move').handler({ x: 1 });
      assert.equal(r.failed, true);
      assert.equal(calls.length, 0);
    });

    await check('local default (no allowLocalActions) is read-only', async () => {
      calls.length = 0;
      const w = mk({});
      const r = await tool(w, 'rig_arm_gesture').handler({ action: 'node' });
      assert.equal(r.failed, true);
      assert.equal(calls.length, 0);
    });

    await check('allowLocalActions: x/z/y/yaw sequential, full gestures, no auth headers', async () => {
      calls.length = 0;
      const w = mk({ readOnly: false, allowLocalActions: true });
      const r1 = await tool(w, 'rig_arm_move').handler({ x: 1, z: 2, y: 1, yaw: 150 });
      assert.equal(r1.failed, undefined, r1.text);
      const tc = calls.filter(c => c.method === 'tools/call');
      assert.deepEqual(tc.map(c => [c.name, c.args]), [['self.arm.x', { x: 1 }], ['self.arm.y', { y: 1 }], ['self.arm.z', { z: 2 }], ['self.arm.yaw', { yaw: 150 }]]);
      assert.ok(calls.every(c => c.auth === '' && c.device === ''));
      const before = calls.length;
      assert.equal((await tool(w, 'rig_arm_move').handler({ yaw: 151 })).failed, true);
      assert.equal(calls.length, before);

      const r3 = await tool(w, 'rig_arm_gesture').handler({ action: 'stretch' });
      assert.equal(r3.failed, undefined, r3.text);
      const r4 = await tool(w, 'rig_arm_gesture').handler({ action: 'node' });
      assert.equal(r4.failed, undefined, r4.text);
      const r5 = await tool(w, 'rig_arm_teach').handler({ op: 'start' });
      assert.equal(r5.failed, undefined, r5.text);
      const r6 = await tool(w, 'rig_arm_idle_motion').handler({ enable: 0 });
      assert.equal(r6.failed, undefined, r6.text);
      const r7 = await tool(w, 'rig_arm_volume').handler({ volume: 60 });
      assert.equal(r7.failed, undefined, r7.text);
    });

    await check('camera tools rig_arm_look / rig_arm_photo work in read-only local mode', async () => {
      calls.length = 0;
      const w = mk({ readOnly: true });
      const r1 = await tool(w, 'rig_arm_look').handler({ question: '这是什么' });
      assert.equal(r1.failed, undefined, r1.text);
      const photo = calls.filter(c => c.name === 'self.camera.take_photo');
      assert.equal(photo.length, 1);
      assert.match(photo[0].args.question, /^coo-frame:/);
      assert.equal(calls.at(-1).name, 'self.camera.capture_status');
      assert.equal(r1.blobs.length, 1);
      const r2 = await tool(w, 'rig_arm_photo').handler({});
      assert.equal(r2.failed, undefined, r2.text);
      assert.equal(calls.at(-1).name, 'self.camera.preview');
    });

    await check('wrong device name fails preflight before any tool call', async () => {
      calls.length = 0;
      const w = mk({ readOnly: true, deviceId: 'DC:0A:69:EA:FF:00' });
      const r = await tool(w, 'rig_arm_status').handler({});
      assert.equal(r.failed, true);
      assert.match(r.text, /本地 MCP 设备名或协议不符|设备名/);
      assert.equal(calls.filter(c => c.method === 'tools/call').length, 0);
      assert.ok(calls.some(c => c.method === 'initialize'));
    });

    await check('kaka_reply in local mode still goes to 127.0.0.1 only (no device traffic)', async () => {
      calls.length = 0;
      const w = mk({ readOnly: true, replyUrl: 'http://127.0.0.1:18090/internal/reply' });
      const r = await tool(w, 'kaka_reply').handler({ request_id: 'a'.repeat(24), text: 'hi' });
      assert.equal(r.failed, true);
      assert.match(r.text, /回填地址/);
      assert.equal(calls.length, 0);
    });
  } finally {
    server.closeAllConnections?.();
    server.close(() => {
      console.log(`\n${passed} checks passed`);
      process.exitCode = process.exitCode || 0;
    });
  }
});
