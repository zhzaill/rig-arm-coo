import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import definition, { RigArmWorld, parseMcpResponse } from './world.js';
import { parseHint, stepTrack, boxIoU, TRACK_MAX_AGE_S, TRACK_MIN_IOU, FIND_POLICY } from './vision.js';

const sse = (obj) => `event: message\ndata: ${JSON.stringify(obj)}\n\n`;
const toolResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

function mkWorld(handler, cfg = {}, secret = (n) => (n === 'RIG_ARM_MCP_TOKEN' ? 'tok' : '')) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push({ url, headers: init.headers, body });
    const result = await handler(body);
    return new Response(sse({ jsonrpc: '2.0', id: body.id, result }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const ctx = { cfg: { mcpUrl: 'https://mcp-xl.xgorobot.com/mcp', deviceId: 'DC:00:00:00:00:01', tokenSecret: 'RIG_ARM_MCP_TOKEN', requestTimeoutMs: 5000, ...cfg }, secret };
  const world = new RigArmWorld(ctx, fetchImpl);
  const tool = (name) => world.tools().find((t) => t.name === name);
  return { world, calls, tool };
}

test('parseMcpResponse: SSE and JSON', () => {
  const a = parseMcpResponse(sse({ jsonrpc: '2.0', id: 3, result: { ok: 1 } }), 3);
  assert.equal(a.result.ok, 1);
  const b = parseMcpResponse(JSON.stringify({ jsonrpc: '2.0', id: 4, result: { ok: 2 } }), 4);
  assert.equal(b.result.ok, 2);
  assert.equal(parseMcpResponse('', 1), null);
});

test('rig_arm_status sends headers and returns device text', async () => {
  const { tool, calls } = mkWorld(async () => toolResult('{"battery":{"level":50}}'));
  const r = await tool('rig_arm_status').handler({});
  assert.equal(r.failed, undefined);
  assert.match(r.text, /battery/);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].headers.Authorization, 'Bearer tok');
  assert.equal(calls[0].headers['X-Device-Id'], 'DC:00:00:00:00:01');
  assert.equal(calls[0].body.method, 'tools/call');
  assert.equal(calls[0].body.params.name, 'self.get_device_status');
});

test('rig_arm_move validates and calls sequentially', async () => {
  const { tool, calls } = mkWorld(async (b) => toolResult('ok ' + b.params.name));
  assert.equal(tool('rig_arm_move').parameters.properties.yaw.minimum, -150);
  assert.equal(tool('rig_arm_move').parameters.properties.yaw.maximum, 150);
  const r = await tool('rig_arm_move').handler({ x: 1, yaw: -10 });
  assert.equal(r.failed, undefined);
  assert.deepEqual(calls.map((c) => c.body.params), [
    { name: 'self.arm.x', arguments: { x: 1 } },
    { name: 'self.arm.yaw', arguments: { yaw: -10 } },
  ]);
  const bad = await tool('rig_arm_move').handler({ x: 9 });
  assert.equal(bad.failed, true);
  const empty = await tool('rig_arm_move').handler({});
  assert.equal(empty.failed, true);
  assert.equal(calls.length, 2);
});

test('gesture / teach / idle_motion / volume map to cloud tool names', async () => {
  const { tool, calls } = mkWorld(async () => toolResult('done'));
  assert.equal((await tool('rig_arm_gesture').handler({ action: 'node' })).failed, undefined);
  assert.equal((await tool('rig_arm_gesture').handler({ action: 'nope' })).failed, true);
  assert.equal((await tool('rig_arm_teach').handler({ op: 'stop' })).failed, undefined);
  assert.equal((await tool('rig_arm_teach').handler({ op: 'play' })).failed, undefined);
  assert.equal((await tool('rig_arm_idle_motion').handler({ enable: 0 })).failed, undefined);
  assert.equal((await tool('rig_arm_idle_motion').handler({ enable: 2 })).failed, true);
  assert.equal((await tool('rig_arm_volume').handler({ volume: 60 })).failed, undefined);
  assert.equal((await tool('rig_arm_volume').handler({ volume: 101 })).failed, true);
  assert.deepEqual(calls.map((c) => c.body.params.name), [
    'self.arm.node', 'self.arm.teach_stop', 'self.arm.teach_play', 'self.arm.idle_motion', 'self.audio_speaker.set_volume',
  ]);
});

test('device-side error text and missing secret are reported as failed', async () => {
  const a = mkWorld(async () => toolResult('设备返回错误: Unauthorized', false));
  const r1 = await a.tool('rig_arm_status').handler({});
  assert.equal(r1.failed, true);
  const b = mkWorld(async () => toolResult('x'), {}, () => '');
  const r2 = await b.tool('rig_arm_status').handler({});
  assert.equal(r2.failed, true);
  assert.match(r2.text, /RIG_ARM_MCP_TOKEN/);
});

test('definition defaults and describe', () => {
  const d = definition.defaults();
  assert.equal(d.enabled, false);
  assert.equal(d.mcpUrl, 'https://mcp-xl.xgorobot.com/mcp');
  assert.equal(d.deviceId, 'DC:00:00:00:00:01');
  assert.equal(d.tokenSecret, 'RIG_ARM_MCP_TOKEN');
  assert.equal(definition.describe.tools.length, 7);
  assert.deepEqual(definition.describe.tools.map((t) => t.name),
    ['rig_arm_status', 'rig_arm_move', 'rig_arm_gesture', 'rig_arm_teach', 'rig_arm_idle_motion', 'rig_arm_volume', 'kaka_reply']);
});

const ticket = { request_id: 'ab'.repeat(12), text: '听得到，库……' };
test('kaka_reply requires a matching acknowledgement and does not report a device online', async () => {
  const calls = [];
  const world = new RigArmWorld({ cfg: {} }, async (url, init) => {
    calls.push({ url, init });
    return Response.json({ ok: true, request_id: ticket.request_id });
  });
  const reply = world.tools().find(t => t.name === 'kaka_reply');
  assert.deepEqual(reply.parameters.required, ['request_id', 'text']);
  for (const args of [{ text: '迟到' }, { ...ticket, text: '' }, { ...ticket, text: 'a'.repeat(501) },
    { ...ticket, request_id: 'bad' }, { ...ticket, reboot: true }]) {
    assert.equal((await reply.handler(args)).failed, true);
  }
  assert.equal((await reply.handler(ticket)).failed, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'http://127.0.0.1:18090/internal/reply');
  assert.equal(calls[0].init.redirect, 'error');
  assert.deepEqual(JSON.parse(calls[0].init.body), ticket);
  assert.deepEqual(world.webUi().lamps.map(l => l.state), ['offline', 'online']);
  world.voice.at -= 61000;
  assert.equal(world.webUi().lamps[1].state, 'offline');
  assert.equal((await reply.handler({ ...ticket, request_id: 'cd'.repeat(12) })).failed, true);
  world.ctx.cfg.replyUrl = 'http://192.168.1.1/internal/reply';
  assert.equal((await reply.handler(ticket)).failed, true);
  assert.equal(calls.length, 2);
});

test('unrelated JSON-RPC and malformed results are never treated as success', async () => {
  const other = { jsonrpc: '2.0', id: 2, result: toolResult('wrong') };
  for (const text of [JSON.stringify(other), JSON.stringify([other]), sse(other)]) {
    assert.equal(parseMcpResponse(text, 1), null);
  }
  for (const r of [null, {}, { content: [] }, toolResult('false'), toolResult('当前不在录制状态，无法退出示教')]) {
    const { tool } = mkWorld(async () => r);
    assert.equal((await tool('rig_arm_status').handler({})).failed, true);
  }
});

test('no secrets read or transmitted for mistaken URLs or mode', async () => {
  let reads = 0;
  for (const cfg of [
    { mcpUrl: 'http://rig-arm-0001.local/mcp' },
    { mcpUrl: 'https://example.com/mcp' },
    { mcpMode: 'invalid' },
    { mcpMode: 'rig_local', mcpUrl: 'http://rig-arm-0000.local/mcp' },
    { mcpMode: 'rig_local', mcpUrl: 'http://127.0.0.1/mcp' },
    { mcpMode: 'rig_local', mcpUrl: 'http://8.8.8.8/mcp' },
    { mcpMode: 'rig_local', mcpUrl: 'http://10.0.0.8/mcp?x=1' },
  ]) {
    const { tool, calls } = mkWorld(async () => toolResult('bad'), cfg, () => { reads++; return 'tok'; });
    assert.equal((await tool('rig_arm_status').handler({})).failed, true);
    assert.equal(calls.length, 0);
  }
  assert.equal(reads, 0);
});

test('device busy refuses another command, failure halts a group and reports partial receipts', async () => {
  const pending = Promise.withResolvers();
  const { tool, calls } = mkWorld(async b => b.params.name === 'self.arm.x' ? pending.promise : toolResult('拒绝', true));
  const moving = tool('rig_arm_move').handler({ x: 1, z: 2, yaw: 5 });
  assert.equal((await tool('rig_arm_volume').handler({ volume: 60 })).failed, true);
  pending.resolve(toolResult('true'));
  const r = await moving;
  assert.equal(r.failed, true);
  assert.match(r.text, /1\/3/);
  assert.deepEqual(calls.map(c => c.body.params.name), ['self.arm.x', 'self.arm.z']);
  assert.equal((await tool('rig_arm_move').handler({ x: 1 })).failed, undefined);
  assert.equal((await tool('rig_arm_move').handler({ x: 2, fake: 1 })).failed, true);
  assert.equal(calls.length, 3);
});

const status = { name: 'self.get_device_status', inputSchema: { type: 'object', properties: {} } };
const x = { name: 'self.arm.x', inputSchema: { type: 'object', properties: {
  x: { type: 'integer', minimum: -3, maximum: 3 },
}, required: ['x'] } };
function fakeLocal({ name = 'rig-arm-0001', tools = [status, x], allowLocalActions = false, invoke, detect, findPolicy } = {}) {
  const calls = [];
  let frame = 0;
  let secretReads = 0;
  let lastPhoto = null, lastView = null, viewSeq = 0;
  const ctx = { cfg: { mcpMode: 'rig_local', mcpUrl: 'http://rig-arm-0001.local/mcp', allowLocalActions,
    ...(findPolicy ? { findPolicy } : {}) },
    secret() { secretReads++; return 'not-for-lan'; } };
  const world = new RigArmWorld(ctx, async (url, init) => {
    const body = JSON.parse(init.body);
    if (url === 'http://127.0.0.1:18090/internal/camera') {
      if (!body.ticket) return Response.json({ ticket: (++frame).toString(16).padStart(32, '0') });
      assert.equal(parseInt(body.ticket, 16), frame);
      return new Response(Buffer.from([255,216,frame,255,217]), { headers: { 'Content-Type': 'image/jpeg' } });
    }
    calls.push({ body, init });
    if (body.method === 'notifications/initialized') return new Response(null, { status: 202 });
    const result = body.method === 'initialize'
      ? { protocolVersion: body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name } }
      : body.method === 'tools/list' ? { tools } : toolResult(await invoke?.(body.params.name, body.params.arguments)
          ?? (body.params.name === 'self.camera.take_photo'
            ? (lastPhoto = body.params.arguments.question, lastView = 'v' + (++viewSeq),
              JSON.stringify({ accepted: true, view: lastView, state: 'uploading' }))
            : body.params.name === 'self.camera.capture_status'
              ? JSON.stringify({ view: lastView, state: 'done', age_ms: 12, code: 0, text: lastPhoto ?? '' })
              : 'true'));
    return Response.json({ jsonrpc: '2.0', id: body.id, result });
  }, detect);
  return { calls, world, secretReads: () => secretReads, tool: name => world.tools().find(t => t.name === name) };
}

test('rig_local: handshake, tool discovery, no auth, no redirects, read only by default', async () => {
  const { calls, world, secretReads, tool } = fakeLocal();
  assert.equal((await tool('rig_arm_move').handler({ x: 1 })).failed, true);
  assert.equal(calls.length, 0);
  assert.equal((await tool('rig_arm_status').handler()).failed, undefined);
  assert.deepEqual(calls.map(c => c.body.method), ['initialize', 'notifications/initialized', 'tools/list', 'tools/call']);
  assert.equal(calls[1].body.id, undefined);
  assert.equal(secretReads(), 0);
  for (const { init } of calls) {
    assert.equal(init.headers.Authorization, undefined);
    assert.equal(init.headers['X-Device-Id'], undefined);
    assert.equal(init.redirect, 'error');
  }
  assert.equal(world.webUi().lamps[0].label, '本地 MCP');
  assert.equal(world.webUi().lamps[0].state, 'online');
});

test('rig_local: device mismatch, empty list, missing second axis and narrow range send no actions', async () => {
  const narrow = structuredClone(x);
  narrow.inputSchema.properties.x.maximum = 0;
  for (const params of [{ name: 'rig-arm-0000' }, { tools: [] }, { tools: [x] }, { tools: [narrow] }]) {
    const { tool, calls } = fakeLocal({ ...params, allowLocalActions: true });
    const args = params.tools?.[0] === narrow ? { x: 1 } : { x: 1, z: 1 };
    assert.equal((await tool('rig_arm_move').handler(args)).failed, true);
    assert.ok(calls.length > 0 && calls.every(c => c.body.method !== 'tools/call'));
  }
});

test('rig_local: coo_firmware (3.8.2 base) exposes y and all gestures; preflight still validates against device tools', async () => {
  const yTool = { name: 'self.arm.y', inputSchema: { type: 'object', properties: {
    y: { type: 'integer', minimum: -2, maximum: 2 },
  }, required: ['y'] } };
  const { tool, calls } = fakeLocal({ allowLocalActions: true, tools: [status, x, yTool] });
  assert.equal(tool('rig_arm_move').parameters.properties.y.minimum, -2);
  assert.ok(tool('rig_arm_gesture').parameters.properties.action.enum.includes('bow'));
  assert.equal((await tool('rig_arm_move').handler({ x: 1, y: 1 })).failed, undefined);
  assert.deepEqual(calls.filter(c => c.body.method === 'tools/call').map(c => c.body.params.name), ['self.arm.x', 'self.arm.y']);
  // a legacy device without self.arm.y in its tools/list is refused in preflight before any tools/call
  const legacy = fakeLocal({ allowLocalActions: true, tools: [status, x] });
  const before = legacy.calls.length;
  assert.equal((await legacy.tool('rig_arm_move').handler({ x: 1, y: 1 })).failed, true);
  assert.ok(legacy.calls.length > before);
  assert.equal(legacy.calls.filter(c => c.body.method === 'tools/call').length, 0);
});


test('rig_local: camera tools rig_arm_look / rig_arm_photo are local-only and allowed in read-only mode', async () => {
  const takePhoto = { name: 'self.camera.take_photo', inputSchema: { type: 'object', properties: {
    question: { type: 'string' },
  }, required: ['question'] } };
  const captureStatus = { name: 'self.camera.capture_status', inputSchema: { type: 'object', properties: {} } };
  const preview = { name: 'self.camera.preview', inputSchema: { type: 'object', properties: {} } };
  const cloudWorld = new RigArmWorld({ cfg: { mcpMode: 'cloud' }, secret: () => 'x' }, async () => Response.json({}));
  assert.equal(cloudWorld.tools().some(t => t.name === 'rig_arm_look'), false);
  assert.equal(cloudWorld.tools().some(t => t.name === 'rig_arm_photo'), false);
  const { tool, calls } = fakeLocal({ tools: [status, x, takePhoto, captureStatus, preview] });
  assert.ok(tool('rig_arm_look'));
  assert.ok(tool('rig_arm_photo'));
  const r1 = await tool('rig_arm_look').handler({ question: '你看到了什么' });
  assert.equal(r1.failed, undefined, r1.text);
  const photo = calls.filter(c => c.body.method === 'tools/call' && c.body.params.name === 'self.camera.take_photo');
  assert.equal(photo.length, 1);
  assert.match(photo[0].body.params.arguments.question, /^coo-frame:[0-9a-f]{32}$/);
  assert.equal(calls.at(-1).body.params.name, 'self.camera.capture_status');
  assert.match(r1.text, /你看到了什么/);
  assert.equal(r1.blobs[0].bytes[2], 1);
  const r2 = await tool('rig_arm_look').handler({});
  assert.equal(r2.failed, undefined, r2.text);
  assert.equal(r2.blobs[0].bytes[2], 2);
  const r3 = await tool('rig_arm_photo').handler({});
  assert.equal(r3.failed, undefined, r3.text);
  assert.equal(calls.at(-1).body.params.name, 'self.camera.preview');
});

test('API 6 runtime parameters match the declarations; reply ends the turn even on failure', async () => {
  const { world, calls, tool } = mkWorld(async () => toolResult('unexpected'));
  for (const t of world.tools()) {
    assert.equal(t.parameters.type, 'object');
    assert.deepEqual(t.parameters, definition.describe.tools.find(d => d.name === t.name).parameters);
    assert.equal(t.endsTurn, t.name === 'kaka_reply');
  }
  assert.equal((await tool('rig_arm_move').handler({ x: 1 }, { signal: AbortSignal.abort() })).failed, true);
  assert.equal(calls.length, 0);
});

test('cancelling after a receipt prevents remaining axes from being submitted', async () => {
  const ctrl = new AbortController();
  const { tool, calls } = mkWorld(async () => { ctrl.abort(); return toolResult('true'); });
  const result = await tool('rig_arm_move').handler({ x: 1, z: 1 }, { signal: ctrl.signal });
  assert.equal(result.failed, true);
  assert.match(result.text, /未发送剩余/);
  assert.deepEqual(calls.map(c => c.body.params.name), ['self.arm.x']);
});

function scenery({ start = 0, hit = null, override, detect, policy, mutatePose } = {}) {
  const yaw = { type: 'integer', minimum: -150, maximum: 150 };
  const schema = (name, properties = {}) => ({ name, inputSchema: { type: 'object', properties } });
  const tools = [
    schema('self.camera.take_photo', { question: { type: 'string' } }),
    schema('self.camera.capture_status'),
    schema('self.arm.teach_status'), schema('self.arm.get_pose'), schema('self.arm.solve', { yaw }),
    schema('self.arm.move_to', { yaw, strict: { type: 'boolean' } }),
    schema('self.arm.motion_hold', { active: { type: 'integer', minimum: 0, maximum: 1 },
      ttl_ms: { type: 'integer', minimum: 100, maximum: 60000 } }),
  ];
  const angles = yaw => [yaw * Math.PI / 180, -1, -1.7, 0, -1];
  const targets = yaw => ({ x: 1, y: -1, z: 20, yaw, pitch: -17, roll: 0 });
  const mode = 'orientation_first';
  const moves = [], views = [], holdCalls = [];
  const seq = [0, 0, 0, 0, 0];
  let holding = false;
  let actual = start;
  let lastQuestion = null, lastPhotoView = null, photoSeq = 0;
  const poseJson = () => {
    for (let i = 0; i < 5; i++) seq[i] += 1;
    const p = { targets: targets(actual), angles: angles(actual), mode, ik_ok: true,
      ik: { saturated_mask: 0, w_pct: -1 }, calibrate_mode: 0, fb_valid: true,
      idle_motion: true, feedback: { seq: seq.slice(), age_ms: [5, 5, 5, 5, 5],
        pos: [500, 500, 500, 500, 500], achieved: { x: 1, y: -1, z: 20, roll: 0, pitch: -17, yaw: actual } } };
    mutatePose?.(p, moves, holding);
    return JSON.stringify(p);
  };
  // 默认快时钟只加速测试等待；生产默认值由 FIND_POLICY 测试单独锁定。
  const testPolicy = { pollMs: 10, holdFadeWaitMs: 5, stepDeadlineMs: 500, budgetMs: 4000,
    cleanupBudgetMs: 3000, holdTtlMs: 1000, holdRenewMs: 500, ...(policy || {}) };
  const local = fakeLocal({ tools, allowLocalActions: true, findPolicy: testPolicy,
    detect: detect ?? (async () => actual === hit ? 1 : 0),
    invoke: async (name, args) => {
      const custom = await override?.(name, args, moves, views);
      if (custom !== undefined) return custom;
      if (name === 'self.arm.teach_status') return '示教空闲，轨迹可用=0，帧数=0';
      if (name === 'self.arm.get_pose') return poseJson();
      if (name === 'self.arm.motion_hold') {
        holdCalls.push({ ...args });
        holding = args.active === 1;
        return JSON.stringify({ ok: true, active: args.active, held: holding });
      }
      if (name === 'self.arm.solve') return JSON.stringify({ ok: true, saturated_mask: 0, mode,
        angles: angles(args.yaw), ori_err_rad: 0, target: targets(args.yaw) });
      if (name === 'self.arm.move_to') {
        assert.deepEqual(args, { yaw: args.yaw, strict: true });
        assert.ok(Math.abs(actual - args.yaw) <= 24);
        actual = args.yaw;
        moves.push(actual);
        return 'true';
      }
      if (name === 'self.camera.take_photo') {
        views.push(actual);
        lastQuestion = args.question;
        lastPhotoView = 'v' + (++photoSeq);
        return JSON.stringify({ accepted: true, view: lastPhotoView, state: 'uploading' });
      }
      if (name === 'self.camera.capture_status') {
        return JSON.stringify({ view: lastPhotoView, state: 'done', age_ms: 30, code: 0, text: lastQuestion });
      }
      throw new Error('unexpected action ' + name);
  } });
  return { ...local, moves, views, holdCalls, find: local.tool('rig_arm_find').handler,
    isHolding: () => holding, getSeq: () => seq.slice() };
}

test('find is local, interruptible, opt-in, scoped, and not advertised as a second neck', async () => {
  const cloud = mkWorld(() => {});
  assert.equal(cloud.tool('rig_arm_find'), undefined);
  assert.equal(cloud.world.envPromptVars(), null);
  const f = fakeLocal();
  assert.match(f.world.envPromptVars().control, /只读/);
  assert.equal(f.tool('rig_arm_find').interruptible, true);
  assert.equal((await f.tool('rig_arm_find').handler({ scope: 'body' })).failed, true);
  assert.equal(f.calls.length, 0);
  const s = scenery();
  assert.equal(s.tool('rig_arm_solve').parameters.properties.yaw.minimum, -150);
  assert.equal(s.tool('rig_arm_solve').parameters.properties.yaw.maximum, 150);
  assert.equal(s.tool('rig_arm_move_to').parameters.properties.yaw.minimum, -150);
  assert.equal(s.tool('rig_arm_move_to').parameters.properties.yaw.maximum, 150);
  for (const args of [{}, { scope: 'wide' }, { scope: 'body', yaw: 90 }, { scope: 'head', side: 'both' }])
    assert.equal((await s.find(args)).failed, true);
  assert.equal((await s.tool('rig_arm_move_to').handler({ detail: true })).failed, true);
  assert.equal(s.calls.length, 0);
  assert.match(s.tool('rig_arm_move_to').description, /仍然驱动/);
});

test('find sees a candidate in the first frame: no rotation and no claim of identity', async () => {
  const s = scenery({ hit: 0 });
  const r = await s.find({ scope: 'head' });
  assert.equal(r.failed, undefined, r.text);
  assert.match(r.text, /不能确认身份/);
  assert.deepEqual(s.moves, []);
  assert.deepEqual(s.views, [0]);
  assert.equal(r.blobs.length, 1);
  // legacy detectors return a bare count: the search still works, boxes/time are absent
  assert.deepEqual(r.candidates, []);
  assert.equal(r.t, null);
  assert.deepEqual(r.frames, [{ yaw: 0, measured_yaw_deg: 0, count: 1, candidates: [], t: null,
    track: { matched: null, age_s: null, iou: null, stale: false } }]);
  assert.deepEqual(r.track, { matched: null, age_s: null, iou: null, stale: false });
  assert.equal(s.world._track, null);
});

test('扭头找我: small arc around the actual starting yaw, stop on a candidate, one handshake', async () => {
  const s = scenery({ start: -20, hit: -40 });
  const r = await s.find({ scope: 'head' });
  assert.equal(r.failed, undefined, r.text);
  assert.deepEqual(s.moves, [0, -20, -40]);
  assert.deepEqual(s.views, [-20, 0, -40]);
  assert.deepEqual(r.blobs.map(b => b.bytes[2]), [1, 2, 3]);
  assert.equal(s.calls.filter(c => c.body.method === 'initialize').length, 1);
});

test('转转身子找我: wider, bounded path; no candidate returns to original yaw', async () => {
  const s = scenery({ start: 50 });
  const r = await s.find({ scope: 'body' });
  assert.equal(r.failed, undefined, r.text);
  assert.match(r.text, /未检出正脸/);
  assert.deepEqual(s.moves, [74, 98, 74, 50, 26, 2, 26, 50]);
  assert.deepEqual(s.views, [50, 74, 98, 26, 2]);
  assert.equal(r.blobs.length, 5);
  assert.deepEqual(r.candidates, []);
  assert.equal(r.t, null);
  assert.deepEqual(r.frames.map(f => f.yaw), [50, 74, 98, 26, 2]);
  assert.ok(r.frames.every(f => f.count === 0 && f.candidates.length === 0 && f.t === null));
  assert.ok(r.frames.every(f => f.track.matched === null && f.track.age_s === null &&
    f.track.iou === null && f.track.stale === false));
  assert.equal(s.world._track, null);
});

test('detector hint: JSON candidate boxes and monotonic sample time parse; bare counts stay valid', () => {
  assert.deepEqual(parseHint('{"count":2,"boxes":[[10,20,30,40],[1,2,24,24]],"t":123.456}'),
    { count: 2, boxes: [[10, 20, 30, 40], [1, 2, 24, 24]], t: 123.456 });
  assert.deepEqual(parseHint('3'), { count: 3, boxes: [], t: null });
});

test('detector hint: zero candidates is a valid result, not an error', () => {
  assert.deepEqual(parseHint('{"count":0,"boxes":[],"t":0.5}'), { count: 0, boxes: [], t: 0.5 });
});

test('detector hint: malformed or error-tagged lines are rejected, not guessed at', () => {
  for (const line of ['', '  ', 'not json', '[]', 'null', '{"count":1,"boxes":[],"t":1}',
    '{"count":1,"boxes":[[1,2,0,4]],"t":1}', '{"count":1,"boxes":[[1,2,3]],"t":1}',
    '{"count":1,"boxes":[[1,2,3,4]],"t":"1"}', '{"count":1,"boxes":[[1,2,3,4]]}',
    '{"count":-1,"boxes":[],"t":1}', '{"count":0,"boxes":[],"t":1,"error":"ValueError"}'])
    assert.throws(() => parseHint(line), /本地人脸检测/);
});

test('find passes per-frame candidate boxes and sample times through; blobs stay unchanged', async () => {
  const samples = [101.25, 102.5, 103.75];
  let i = 0;
  const s = scenery({ start: -20, hit: -40, detect: async () => {
    const t = samples[i++];
    const hit = t === samples[2];
    return { count: hit ? 1 : 0, boxes: hit ? [[40, 30, 80, 96]] : [], t };
  } });
  const r = await s.find({ scope: 'head' });
  assert.equal(r.failed, undefined, r.text);
  assert.match(r.text, /1 个疑似正脸/);
  assert.deepEqual(r.candidates, [{ x: 40, y: 30, w: 80, h: 96 }]);
  assert.equal(r.t, 103.75);
  assert.deepEqual(r.frames, [
    { yaw: -20, measured_yaw_deg: -20, count: 0, candidates: [], t: 101.25,
      track: { matched: null, age_s: null, iou: null, stale: false } },
    { yaw: 0, measured_yaw_deg: 0, count: 0, candidates: [], t: 102.5,
      track: { matched: null, age_s: null, iou: null, stale: false } },
    { yaw: -40, measured_yaw_deg: -40, count: 1, candidates: [{ x: 40, y: 30, w: 80, h: 96 }], t: 103.75,
      track: { matched: false, age_s: null, iou: null, stale: false } },
  ]);
  assert.deepEqual(r.track, { matched: false, age_s: null, iou: null, stale: false });
  assert.deepEqual(r.track, r.frames[2].track);
  assert.deepEqual(s.world._track, { box: { x: 40, y: 30, w: 80, h: 96 }, t: 103.75, yaw: -40, hits: 1 });
  assert.deepEqual(r.blobs.map(b => Object.keys(b)),
    Array(3).fill(['bytes', 'mime', 'name', 'fallbackText']));
  assert.deepEqual(s.moves, [0, -20, -40]);
});

test('a malformed detector hint stops the search without moving', async () => {
  for (const bad of [
    async () => ({ count: 1, boxes: [], t: 5 }),
    async () => ({ count: 0, boxes: [], t: 'soon' }),
    async () => ({ count: 1, boxes: [[1, 2, 0, 4]], t: 5 }),
    async () => ({ count: -1, boxes: [], t: 5 }),
    async () => '1 0',
    async () => null,
  ]) {
    const s = scenery({ detect: bad });
    const r = await s.find({ scope: 'head' });
    assert.equal(r.failed, true, r.text);
    assert.deepEqual(s.moves, []);
    assert.equal(r.blobs, undefined);
    assert.deepEqual(r.frames, []);
  }
});

test('single side never crosses origin; busy until complete, second action is not queued', async () => {
  const s = scenery({ hit: -48 });
  const pending = s.find({ scope: 'body', side: 'right' });
  assert.match((await s.tool('rig_arm_move').handler({ yaw: 8 })).text, /忙/);
  const r = await pending;
  assert.equal(r.failed, undefined, r.text);
  assert.deepEqual(s.moves, [-24, -48]);
  assert.equal(s.world.busy, false);
});

test('camera receipt mismatch, unavailable detector, teach mode, missing feedback and unsafe IK never trigger a move', async () => {
  for (const cfg of [
    { override: n => n === 'self.camera.take_photo' ? 'coo-frame:stale' : undefined },
    { detect: async () => { throw new Error('no detector'); } },
    { override: n => n === 'self.arm.teach_status' ? '示教录制中' : undefined },
    { override: n => n === 'self.arm.get_pose' ? '{"fb_valid":false}' : undefined },
    { override: n => n === 'self.arm.solve' ? '{"ok":false}' : undefined },
  ]) {
    const s = scenery(cfg);
    const r = await s.find({ scope: 'head' });
    assert.equal(r.failed, true, r.text);
    assert.equal(r.blobs, undefined);
    assert.deepEqual(s.moves, []);
    assert.equal(s.world.busy, false);
  }
  const stale = scenery({ override: n => n === 'self.camera.take_photo' ? 'false' : undefined });
  const r = await stale.tool('rig_arm_look').handler({});
  assert.equal(r.failed, true);
  assert.equal(r.blobs, undefined);
});

test('async capture: busy, failed/cancelled status, or status of another view never yield an image or a move', async () => {
  for (const cfg of [
    { override: n => n === 'self.camera.take_photo'
      ? JSON.stringify({ accepted: false, busy: true, view: 'v1', state: 'uploading' }) : undefined },
    { override: n => n === 'self.camera.capture_status'
      ? JSON.stringify({ view: 'v1', state: 'failed', code: -5, text: '' }) : undefined },
    { override: n => n === 'self.camera.capture_status'
      ? JSON.stringify({ view: 'v1', state: 'cancelled', code: -7, text: '' }) : undefined },
    { override: n => n === 'self.camera.capture_status'
      ? JSON.stringify({ view: 'v9', state: 'done', code: 0, text: '' }) : undefined },
  ]) {
    const s = scenery(cfg);
    const r = await s.find({ scope: 'head' });
    assert.equal(r.failed, true, r.text);
    assert.equal(r.blobs, undefined);
    assert.deepEqual(s.moves, []);
    assert.equal(s.world.busy, false);
  }
});

test('strict refusal in a text receipt is an error, not successful movement', async () => {
  const s = scenery({ override: n => n === 'self.arm.move_to' ? 'error: unreachable' : undefined });
  const r = await s.tool('rig_arm_move_to').handler({ yaw: 30, strict: true });
  assert.equal(r.failed, true);
  assert.match(r.text, /unreachable/);
});

test('cancel or World stop after first write: no late image, second step or automatic return', async () => {
  for (const shutdown of [true, false]) {
    const ctrl = new AbortController();
    const s = scenery({ override: n => {
      if (n === 'self.arm.move_to') { if (shutdown) s.world.stop(); else ctrl.abort(); }
    } });
    const r = await s.find({ scope: 'body' }, { signal: ctrl.signal });
    assert.equal(r.failed, true);
    assert.match(r.text, /取消/);
    assert.deepEqual(s.moves, [24]);
    assert.deepEqual(s.views, [0]);
    assert.equal(r.blobs, undefined);
    assert.equal(s.world.busy, false);
  }
});

test('loss of feedback mid-sweep cancels all remaining moves and pictures', async () => {
  const s = scenery({ override: (n, args, moves) => n === 'self.arm.get_pose' && moves.length ? '{}' : undefined });
  const r = await s.find({ scope: 'head' });
  assert.equal(r.failed, true);
  assert.deepEqual(s.moves, [20]);
  assert.deepEqual(s.views, [0]);
});

test('echoed target without joint motion settles short; no second picture, safe return to rest', async () => {
  let seq = 100;
  const s = scenery({ override: (n, args, moves) => {
    if (n === 'self.arm.get_pose' && moves.length) {
      seq += 1;
      return JSON.stringify({
        mode: 'orientation_first', calibrate_mode: 0, fb_valid: true, ik_ok: true,
        ik: { saturated_mask: 0, w_pct: -1 }, angles: [0, -1, -1.7, 0, -1],
        targets: { x: 1, y: -1, z: 20, pitch: -17, yaw: moves.at(-1), roll: 0 },
        feedback: { seq: [seq, seq, seq, seq, seq], age_ms: [5, 5, 5, 5, 5],
          pos: [500, 500, 500, 500, 500], achieved: { x: 1, y: -1, z: 20, roll: 0, pitch: -17, yaw: 0 } },
      });
    }
  } });
  const r = await s.find({ scope: 'body' });
  assert.equal(r.failed, true);
  assert.equal(r.code, 'settled_short', r.text + ' returnError=' + r.returnError);
  assert.equal(r.settled, true);
  assert.equal(r.reached, false);
  assert.equal(r.targetYawDeg, 24);
  assert.equal(r.observedYawDeg, 0);
  assert.equal(r.returnedToRest, true);
  assert.match(r.text, /已回到起始朝向 yaw=0°/);
  assert.deepEqual(s.views, [0]);
  assert.deepEqual(s.moves, [24, 0]);
  assert.equal(s.isHolding(), false);
});

test('unloaded camera gateway: no device capture, no move, no fallback to an old image', async () => {
  const s = scenery();
  const saved = s.world.fetchImpl;
  s.world.fetchImpl = (url, init) => url.endsWith('/internal/camera') ? new Response(null, { status: 404 }) : saved(url, init);
  for (const task of [() => s.find({ scope: 'head' }), () => s.tool('rig_arm_look').handler({})]) {
    const r = await task();
    assert.equal(r.failed, true);
    assert.match(r.text, /404/);
    assert.equal(r.blobs, undefined);
  }
  assert.deepEqual(s.views, []);
  assert.deepEqual(s.moves, []);
});

// ---- K7 short-term target memory: first-version candidate constants, age + IoU only ----

test('track: first-version constants; the 6 s and IoU boundaries decide a match', () => {
  assert.equal(TRACK_MAX_AGE_S, 6.0);
  assert.equal(TRACK_MIN_IOU, 0.3);
  const A = { x: 0, y: 0, w: 100, h: 100 };
  const prev = { box: A, t: 10, yaw: 0, hits: 1 };
  const at = (t, boxes = [A]) => stepTrack(prev, boxes, t, 0);
  assert.deepEqual(at(10.5).track, { matched: true, age_s: 0.5, iou: 1, stale: false });
  assert.equal(at(10.5).state.hits, 2);
  assert.equal(at(10.5).state.t, 10.5);
  assert.equal(at(16.0).track.matched, true, 'age == 6.0 is still inside the window');
  assert.equal(at(16.0).state.hits, 2);
  assert.deepEqual(at(16.001).track, { matched: false, age_s: 16.001 - 10, iou: 1, stale: true });
  assert.equal(at(16.001).state.hits, 1, 'an expired track starts over');
  assert.equal(at(16.001).state.t, 16.001);
  const near = { x: 53, y: 0, w: 100, h: 100 }; // IoU 4700/15300 ≈ 0.307
  const far = { x: 54, y: 0, w: 100, h: 100 };  // IoU 4600/15400 ≈ 0.299
  assert.ok(boxIoU(A, near) >= TRACK_MIN_IOU && boxIoU(A, far) < TRACK_MIN_IOU);
  assert.equal(at(10.5, [near]).track.matched, true);
  assert.equal(at(10.5, [near]).state.hits, 2);
  assert.equal(at(10.5, [far]).track.matched, false);
  assert.equal(at(10.5, [far]).state.hits, 1);
  assert.deepEqual(at(10.5, [far]).state.box, far);
  // several candidates: the best-IoU one is compared and kept
  const multi = at(10.5, [far, A]);
  assert.equal(multi.track.matched, true);
  assert.equal(multi.track.iou, 1);
  assert.deepEqual(multi.state.box, A);
  // a clock that runs backwards is never "fresh"
  assert.equal(at(9.5).track.matched, false);
  assert.equal(at(9.5).track.stale, true);
});

test('find track: the same box within 6 s matches and increments hits; top-level track mirrors the hit frame', async () => {
  let t = 100;
  const s = scenery({ detect: async () => ({ count: 1, boxes: [[40, 30, 80, 96]], t }) });
  const r1 = await s.find({ scope: 'head' });
  assert.equal(r1.failed, undefined, r1.text);
  assert.deepEqual(r1.track, { matched: false, age_s: null, iou: null, stale: false });
  assert.deepEqual(r1.frames[0].track, r1.track);
  assert.deepEqual(s.world._track, { box: { x: 40, y: 30, w: 80, h: 96 }, t: 100, yaw: 0, hits: 1 });
  t = 102.5;
  const r2 = await s.find({ scope: 'head' });
  assert.equal(r2.failed, undefined, r2.text);
  assert.deepEqual(r2.track, { matched: true, age_s: 2.5, iou: 1, stale: false });
  assert.deepEqual(r2.frames[0].track, r2.track);
  assert.deepEqual(s.world._track, { box: { x: 40, y: 30, w: 80, h: 96 }, t: 102.5, yaw: 0, hits: 2 });
  assert.deepEqual(s.moves, []);
});

test('find track: a low-IoU box is not the same target and replaces the track', async () => {
  let box = [40, 30, 80, 96], t = 100;
  const s = scenery({ detect: async () => ({ count: 1, boxes: [box], t }) });
  const r1 = await s.find({ scope: 'head' });
  assert.equal(r1.failed, undefined, r1.text);
  assert.equal(s.world._track.hits, 1);
  box = [300, 200, 60, 60]; t = 100.5;
  const r2 = await s.find({ scope: 'head' });
  assert.equal(r2.failed, undefined, r2.text);
  assert.equal(r2.track.matched, false);
  assert.equal(r2.track.stale, false);
  assert.equal(r2.track.age_s, 0.5);
  assert.equal(r2.track.iou, 0);
  assert.deepEqual(r2.frames[0].track, r2.track);
  assert.deepEqual(s.world._track, { box: { x: 300, y: 200, w: 60, h: 60 }, t: 100.5, yaw: 0, hits: 1 });
});

test('find track: the same box seen after more than 6 s is not a match', async () => {
  let t = 100;
  const s = scenery({ detect: async () => ({ count: 1, boxes: [[40, 30, 80, 96]], t }) });
  const r1 = await s.find({ scope: 'head' });
  assert.equal(r1.failed, undefined, r1.text);
  assert.equal(s.world._track.hits, 1);
  t = 106.5;
  const r2 = await s.find({ scope: 'head' });
  assert.equal(r2.failed, undefined, r2.text);
  assert.deepEqual(r2.track, { matched: false, age_s: 6.5, iou: 1, stale: true });
  assert.deepEqual(r2.frames[0].track, r2.track);
  assert.deepEqual(s.world._track, { box: { x: 40, y: 30, w: 80, h: 96 }, t: 106.5, yaw: 0, hits: 1 });
});

test('find track: no candidate keeps the old box as unknown until it expires, then clears it', async () => {
  let frame = 0;
  const seq = [
    { count: 1, boxes: [[40, 30, 80, 96]], t: 100 }, // call 1: hit at the start yaw
    { count: 0, boxes: [], t: 101 }, { count: 0, boxes: [], t: 101.5 }, { count: 0, boxes: [], t: 102 }, // call 2
    { count: 0, boxes: [], t: 106.5 }, { count: 0, boxes: [], t: 106.6 }, { count: 0, boxes: [], t: 106.7 }, // call 3
  ];
  const s = scenery({ detect: async () => seq[frame++] });
  const r1 = await s.find({ scope: 'head' });
  assert.equal(r1.failed, undefined, r1.text);
  assert.deepEqual(s.world._track, { box: { x: 40, y: 30, w: 80, h: 96 }, t: 100, yaw: 0, hits: 1 });
  const r2 = await s.find({ scope: 'head' });
  assert.equal(r2.failed, undefined, r2.text);
  assert.deepEqual(r2.frames.map(f => f.yaw), [0, 20, -20]);
  assert.deepEqual(r2.frames.map(f => f.track), [
    { matched: null, age_s: 1, iou: null, stale: false },
    { matched: null, age_s: 1.5, iou: null, stale: false },
    { matched: null, age_s: 2, iou: null, stale: false },
  ]);
  assert.deepEqual(s.world._track, { box: { x: 40, y: 30, w: 80, h: 96 }, t: 100, yaw: 0, hits: 1 },
    'no candidate: the old track is retained and not updated');
  const r3 = await s.find({ scope: 'head' });
  assert.equal(r3.failed, undefined, r3.text);
  assert.deepEqual(r3.frames[0].track, { matched: null, age_s: 6.5, iou: null, stale: true });
  assert.deepEqual(r3.frames.slice(1).map(f => f.track), [
    { matched: null, age_s: null, iou: null, stale: false },
    { matched: null, age_s: null, iou: null, stale: false },
  ]);
  assert.equal(s.world._track, null, 'the expired track is forgotten');
  assert.equal(frame, 7);
});

test('find track: a null sample time leaves the track unknown and the state untouched', async () => {
  let n = 0;
  const s = scenery({ detect: async () => [
    { count: 1, boxes: [[40, 30, 80, 96]], t: 100 },  // establishes the track
    { count: 1, boxes: [[40, 30, 80, 96]], t: null }, // boxes but no sample time: unknown
  ][n++] });
  const r1 = await s.find({ scope: 'head' });
  assert.equal(r1.failed, undefined, r1.text);
  const before = { ...s.world._track, box: { ...s.world._track.box } };
  const r2 = await s.find({ scope: 'head' });
  assert.equal(r2.failed, undefined, r2.text);
  assert.deepEqual(r2.track, { matched: null, age_s: null, iou: null, stale: false });
  assert.deepEqual(r2.frames[0].track, r2.track);
  assert.deepEqual(s.world._track, before);
  // a legacy bare-count line (readHint(1) -> candidates:[], t:null) still hits, but its track is unknown
  const legacy = scenery({ hit: 0 });
  const r3 = await legacy.find({ scope: 'head' });
  assert.equal(r3.failed, undefined, r3.text);
  assert.match(r3.text, /1 个疑似正脸/);
  assert.deepEqual(r3.track, { matched: null, age_s: null, iou: null, stale: false });
  assert.deepEqual(r3.frames[0].track, r3.track);
  assert.equal(legacy.world._track, null);
});

test('rig_arm_shadow: demo publishes report and PNG without touching the device; latest reads it back', async () => {
    const dir = await mkdtemp(join(process.env.TEMP || process.cwd(), 'rig-arm-shadow-test-'));
  try {
    const { tool, calls } = mkWorld(async () => { throw new Error('demo must not call the device'); },
      { mcpMode: 'rig_local', allowLocalActions: true, shadowDir: dir });
    assert.ok(tool('rig_arm_shadow'));
    const r = await tool('rig_arm_shadow').handler({ source: 'demo', render: true });
    assert.equal(r.failed, undefined, r.text);
    assert.match(r.text, /5\.249 mm/);
    assert.match(r.text, /14\.058°/);
    assert.match(r.text, /离线演示（模拟/);
    assert.equal(calls.length, 0);
    assert.equal(r.blobs[0].mime, 'image/png');
    assert.equal(r.blobs[0].bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    const meta = JSON.parse(await readFile(join(dir, 'latest.meta.json'), 'utf8'));
    assert.equal(meta.schema, 'rig_arm_shadow_publication/v1');
    assert.equal(meta.source, 'demo');
    assert.equal(meta.simulated, true);
    assert.equal(meta.readOnly, true);
    assert.equal(meta.snapshotPath, 'latest.png');
    const report = JSON.parse(await readFile(join(dir, 'latest.json'), 'utf8'));
    assert.equal(report.schema, 'rig_arm_shadow/v1');
    assert.equal(report.summary.n, 35);
    assert.equal(report.summary.feedback_age_status, 'unavailable_no_per_axis_sample_metadata');
    const again = await tool('rig_arm_shadow').handler({ source: 'latest', render: true });
    assert.equal(again.failed, undefined, again.text);
    assert.match(again.text, /35 个样本/);
    assert.equal(again.blobs[0].mime, 'image/png');
    assert.equal(calls.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('rig_arm_shadow: local-only, validates source, and missing latest does not touch the device', async () => {
  const cloud = new RigArmWorld({ cfg: { mcpMode: 'cloud' }, secret: () => 'x' }, async () => Response.json({}));
  assert.equal(cloud.tools().some(t => t.name === 'rig_arm_shadow'), false);
    const dir = await mkdtemp(join(process.env.TEMP || process.cwd(), 'rig-arm-shadow-test-'));
  try {
    const { tool, calls } = mkWorld(async () => toolResult('{}'),
      { mcpMode: 'rig_local', allowLocalActions: true, shadowDir: dir });
    const missing = await tool('rig_arm_shadow').handler({ source: 'latest' });
    assert.equal(missing.failed, true);
    assert.match(missing.text, /尚无可用影子报告/);
    const bad = await tool('rig_arm_shadow').handler({ source: 'nope' });
    assert.equal(bad.failed, true);
    assert.match(bad.text, /参数超出声明范围/);
    assert.equal(calls.length, 0);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('find task: retarget re-observes the same yaw, invalidates old candidates; continue resumes original route', async () => {
  let n = 0;
  const t = () => 10 + n * 0.5;
  const detect = async () => {
    n++;
    if (n === 1) return { count: 1, boxes: [[10, 10, 40, 40]], t: t() };
    return { count: 0, boxes: [], t: t() };
  };
  const s = scenery({ detect });
  const r = await s.find({ scope: 'head' });
  assert.equal(r.failed, undefined, r.text);
  assert.equal(r.task.status, 'awaiting_choice');
  assert.equal(r.task.generation, 0);
  assert.deepEqual(s.moves, []);
  assert.deepEqual(s.views, [0]);
  const before = s.calls.length;
  const rt = await s.find({ op: 'retarget', hint: '不是戴帽子的，是他手上的鸭子' });
  assert.equal(rt.failed, undefined, rt.text);
  assert.equal(rt.task.status, 'needs_decision');
  assert.equal(rt.task.generation, 1);
  assert.equal(rt.task.hint, '不是戴帽子的，是他手上的鸭子');
  assert.match(rt.text, /鸭子/);
  assert.match(rt.text, /再次|重新看/);
  assert.match(rt.text, /失效/);
  assert.deepEqual(s.moves, []);
  assert.deepEqual(s.views, [0, 0]);
  assert.equal(rt.blobs.length, 1);
  assert.equal(rt.frames.length, 1);
  assert.equal(rt.frames[0].yaw, 0);
  assert.ok(s.calls.length > before);
  const c = await s.find({ op: 'continue' });
  assert.equal(c.failed, undefined, c.text);
  assert.equal(c.task.status, 'done');
  assert.equal(c.task.generation, 1);
  assert.deepEqual(s.moves, [20, 0, -20, 0]);
  assert.deepEqual(s.views, [0, 0, 20, -20]);
  assert.deepEqual(c.frames.map(f => f.yaw), [20, -20]);
});

test('find task: a paused task continues from the confirmed pose without repeating the move', async () => {
  let n = 0;
  const detect = async () => {
    n++;
    if (n === 1) return { count: 0, boxes: [], t: 1 };
    if (n === 2) throw new Error('模拟检测进程退出');
    return { count: 0, boxes: [], t: 10 + n };
  };
  const s = scenery({ detect });
  const r1 = await s.find({ scope: 'head' });
  assert.equal(r1.failed, true);
  assert.match(r1.text, /模拟检测进程退出/);
  assert.equal(r1.task.status, 'paused');
  assert.equal(r1.task.lastYaw, 20);
  assert.equal(r1.task.waitingObserve, 20);
  assert.deepEqual(s.moves, [20]);
  assert.deepEqual(s.views, [0, 20]);
  const r2 = await s.find({ op: 'continue' });
  assert.equal(r2.failed, undefined, r2.text);
  assert.equal(r2.task.status, 'done');
  assert.deepEqual(s.moves, [20, 0, -20, 0]);
  assert.deepEqual(s.views, [0, 20, 20, -20]);
  assert.deepEqual(r2.frames.map(f => f.yaw), [20, -20]);
});

test('find task: status/cancel are local only; cancel stops without return, and cannot be continued', async () => {
  const s = scenery({ hit: 0 });
  const r = await s.find({ scope: 'head' });
  assert.equal(r.task.status, 'awaiting_choice');
  const before = s.calls.length;
  const st = await s.find({ op: 'status' });
  assert.equal(st.failed, undefined, st.text);
  assert.equal(st.task.status, 'awaiting_choice');
  assert.equal(st.task.lastYaw, 0);
  assert.match(st.text, /未发设备动作/);
  const cx = await s.find({ op: 'cancel' });
  assert.equal(cx.failed, undefined, cx.text);
  assert.equal(cx.task.status, 'cancelled');
  assert.match(cx.text, /未自动回位/);
  assert.match(cx.text, /已发动作不能撤回/);
  assert.equal(s.calls.length, before, 'status/cancel must not touch the device');
  assert.deepEqual(s.moves, []);
  const after = await s.find({ op: 'continue' });
  assert.equal(after.failed, true);
  assert.match(after.text, /已结束|cancelled/);
  assert.equal(s.calls.length, before);
  assert.equal(s.world._findTask.status, 'cancelled');
  assert.equal(s.world._findTask.history.at(-1).autoReturn, false);
});

test('find task: conditional args and missing tasks fail before any device call; readOnly can still cancel/status', async () => {
  const s = scenery();
  for (const args of [{}, { op: 'retarget' }, { op: 'retarget', hint: '   ' }, { op: 'continue' },
    { op: 'retarget', hint: '鸭子' }, { op: 'status' }, { op: 'bogus', scope: 'head' }]) {
    const r = await s.find(args);
    if (['retarget', 'continue'].includes(args.op) && !(args.hint === undefined && args.op === 'retarget') && !(args.op === 'retarget' && typeof args.hint !== 'string')) {
      assert.equal(r.failed, true, JSON.stringify(args));
    } else if (args.op === 'status') {
      assert.equal(r.failed, undefined, JSON.stringify(args));
    } else {
      assert.equal(r.failed, true, JSON.stringify(args));
    }
  }
  assert.equal(s.calls.length, 0);
  const ro = scenery({ hit: 0 });
  const hit = await ro.find({ scope: 'head' });
  assert.equal(hit.task.status, 'awaiting_choice');
  // 拉回只读后仍允许查询/取消任务记录，但拒绝 start/continue。
  ro.world.cfg().readOnly = true;
  const before = ro.calls.length;
  const st = await ro.find({ op: 'status' });
  assert.equal(st.failed, undefined, st.text);
  const blocked = await ro.find({ op: 'continue' });
  assert.equal(blocked.failed, true);
  assert.match(blocked.text, /不允许转动搜索/);
  const cx = await ro.find({ op: 'cancel' });
  assert.equal(cx.failed, undefined, cx.text);
  assert.equal(cx.task.status, 'cancelled');
  assert.equal(ro.calls.length, before);
});

// ===== M0（2026-12-23）：反馈新鲜度判稳 / 实测 yaw / 限条件安全回位 =====

test('M0 policy: calibrated candidate values are locked (not safety limits)', () => {
  assert.deepEqual({ ...FIND_POLICY }, {
    yawReachTolDeg: 3.0, feedbackMaxAgeMs: 3500, settleEpsDeg: 0.6, stableSamples: 3,
    pollMs: 110, stepDeadlineMs: 8000, budgetMs: 60000, cleanupBudgetMs: 20000,
    holdTtlMs: 15000, holdRenewMs: 5000, holdFadeWaitMs: 1800,
  });
});

test('M0 find: freshly settled feedback within calibrated yaw band succeeds and reports measured yaw', async () => {
  let k = 100;
  const s = scenery({ hit: 20, override: (n, args, moves) => {
    if (n === 'self.arm.get_pose' && moves.length) {
      k += 1;
      const tgt = moves.at(-1);
      const measured = tgt === 20 ? 18 : tgt;
      return JSON.stringify({
        mode: 'orientation_first', calibrate_mode: 0, fb_valid: true, ik_ok: true, idle_motion: true,
        ik: { saturated_mask: 0, w_pct: -1 }, angles: [measured * Math.PI / 180, -1, -1.7, 0, -1],
        targets: { x: 1, y: -1, z: 20, pitch: -17, roll: 0, yaw: tgt },
        feedback: { seq: [k, k, k, k, k], age_ms: [5, 5, 5, 5, 5], pos: [1, 2, 3, 4, 5],
          achieved: { x: 1, y: -1, z: 20, roll: 0, pitch: -17, yaw: measured } },
      });
    }
  } });
  const r = await s.find({ scope: 'head' });
  assert.equal(r.failed, undefined, r.text);
  assert.deepEqual(s.moves, [20]);
  assert.deepEqual(s.views, [0, 20]);
  assert.equal(r.targetYawDeg, 20);
  assert.equal(r.observedYawDeg, 18);
  assert.equal(r.settled, true);
  assert.equal(r.reached, true);
  assert.equal(r.frames.at(-1).measured_yaw_deg, 18);
  assert.ok(s.holdCalls[0].active === 1 && s.holdCalls.at(-1).active === 0);
  assert.equal(s.isHolding(), false);
});

test('M0 find: settled but outside calibrated yaw band is classified short, then safely returns', async () => {
  let k = 100;
  const s = scenery({ override: (n, args, moves) => {
    if (n === 'self.arm.get_pose' && moves.length) {
      k += 1;
      const tgt = moves.at(-1);
      const measured = tgt === 0 ? 0 : tgt - 4;   // 目标 20 时停稳在 16：超 ±3° 带
      return JSON.stringify({
        mode: 'orientation_first', calibrate_mode: 0, fb_valid: true, ik_ok: true, idle_motion: true,
        ik: { saturated_mask: 0, w_pct: -1 }, angles: [measured * Math.PI / 180, -1, -1.7, 0, -1],
        targets: { x: 1, y: -1, z: 20, pitch: -17, roll: 0, yaw: tgt },
        feedback: { seq: [k, k, k, k, k], age_ms: [5, 5, 5, 5, 5], pos: [1, 2, 3, 4, 5],
          achieved: { x: 1, y: -1, z: 20, roll: 0, pitch: -17, yaw: measured } },
      });
    }
  } });
  const r = await s.find({ scope: 'head' });
  assert.equal(r.failed, true);
  assert.equal(r.code, 'settled_short', r.text);
  assert.equal(r.targetYawDeg, 20);
  assert.equal(r.observedYawDeg, 16);
  assert.equal(r.yawErrorDeg, -4);
  assert.equal(r.settled, true);
  assert.equal(r.reached, false);
  assert.equal(r.returnedToRest, true);
  assert.equal(r.restYawDeg, 0);
  assert.equal(r.task.status, 'paused');
  assert.equal(r.task.autoReturned, true);
  assert.deepEqual(s.moves, [20, 0]);
  assert.deepEqual(s.views, [0]);
  assert.match(r.text, /自动安全回位/);
  assert.equal(s.isHolding(), false);
  const before = s.calls.length;
  const cont = await s.find({ op: 'continue' });
  assert.equal(cont.failed, true);
  assert.match(cont.text, /旧计划不可继续/);
  const ret = await s.find({ op: 'retarget', hint: '鸭子' });
  assert.equal(ret.failed, true);
  assert.match(ret.text, /旧计划不可继续/);
  assert.equal(s.calls.length, before);
  assert.deepEqual(s.moves, [20, 0]);
});

test('M0 find: repeated cached seq is never counted as new stability evidence and does not auto-return', async () => {
  let s;
  let frozen = null;
  s = scenery({ override: (n, args, moves) => {
    if (n === 'self.arm.get_pose' && moves.length) {
      if (frozen === null) frozen = s.getSeq();
      return JSON.stringify({
        mode: 'orientation_first', calibrate_mode: 0, fb_valid: true, ik_ok: true, idle_motion: true,
        ik: { saturated_mask: 0, w_pct: -1 }, angles: [0, -1, -1.7, 0, -1],
        targets: { x: 1, y: -1, z: 20, pitch: -17, roll: 0, yaw: moves.at(-1) },
        feedback: { seq: frozen, age_ms: [5, 5, 5, 5, 5], pos: [1, 2, 3, 4, 5],
          achieved: { x: 1, y: -1, z: 20, roll: 0, pitch: -17, yaw: 0 } },
      });
    }
  } });
  const r = await s.find({ scope: 'head' });
  assert.equal(r.failed, true);
  assert.equal(r.code, 'feedback_stale', r.text);
  assert.equal(r.returnedToRest, false);
  assert.deepEqual(s.moves, [20]);
  assert.deepEqual(s.views, [0]);
  assert.equal(s.isHolding(), false);
});

test('M0 find: fresh feedback that never settles classifies motion_timeout and auto-returns; no second photo', async () => {
  let k = 500;
  const s = scenery({ policy: { stepDeadlineMs: 220, pollMs: 10, holdFadeWaitMs: 5, cleanupBudgetMs: 1500 },
    override: (n, args, moves) => {
      if (n === 'self.arm.get_pose' && moves.length) {
        k += 1;
        const jitter = moves.length === 1 ? ((k % 2) ? 14 : 22) : 0;
        return JSON.stringify({
          mode: 'orientation_first', calibrate_mode: 0, fb_valid: true, ik_ok: true, idle_motion: true,
          ik: { saturated_mask: 0, w_pct: -1 }, angles: [jitter * Math.PI / 180, -1, -1.7, 0, -1],
          targets: { x: 1, y: -1, z: 20, pitch: -17, roll: 0, yaw: moves.at(-1) },
          feedback: { seq: [k, k, k, k, k], age_ms: [5, 5, 5, 5, 5], pos: [1, 2, 3, 4, 5],
            achieved: { x: 1, y: -1, z: 20, roll: 0, pitch: -17, yaw: moves.length === 1 ? jitter : 0 } },
        });
      }
    } });
  const r = await s.find({ scope: 'head' });
  assert.equal(r.failed, true);
  assert.equal(r.code, 'motion_timeout', r.text);
  assert.equal(r.causeCode, 'motion_timeout');
  assert.equal(r.settled, false);
  assert.equal(r.returnedToRest, true);
  assert.equal(r.restYawDeg, 0);
  assert.deepEqual(s.moves, [20, 0]);
  assert.deepEqual(s.views, [0]);
  assert.equal(r.task.autoReturned, true);
  assert.match(r.text, /自动安全回位/);
  assert.equal(s.isHolding(), false);
});

test('M0 find: external stop during auto-return cancels cleanup immediately; no further moves', async () => {
  const ctrl = new AbortController();
  let k = 700;
  const s = scenery({ override: (n, args, moves) => {
    if (n === 'self.arm.get_pose' && moves.length) {
      k += 1;
      const tgt = moves.at(-1);
      const measured = tgt === 0 ? 0 : tgt - 4;
      return JSON.stringify({
        mode: 'orientation_first', calibrate_mode: 0, fb_valid: true, ik_ok: true, idle_motion: true,
        ik: { saturated_mask: 0, w_pct: -1 }, angles: [measured * Math.PI / 180, -1, -1.7, 0, -1],
        targets: { x: 1, y: -1, z: 20, pitch: -17, roll: 0, yaw: tgt },
        feedback: { seq: [k, k, k, k, k], age_ms: [5, 5, 5, 5, 5], pos: [1, 2, 3, 4, 5],
          achieved: { x: 1, y: -1, z: 20, roll: 0, pitch: -17, yaw: measured } },
      });
    }
    if (n === 'self.arm.move_to' && args.yaw === 0 && moves.length === 1) ctrl.abort();
  } });
  const r = await s.find({ scope: 'head' }, { signal: ctrl.signal });
  assert.equal(r.failed, true);
  assert.equal(r.code, 'external_stop', r.text);
  assert.match(r.text, /取消/);
  assert.equal(r.returnedToRest, false);
  assert.deepEqual(s.moves, [20, 0]);
  assert.deepEqual(s.views, [0]);
  // 外部取消会中止带同一 signal 的 RPC；固件 hold 租约按 TTL 自动释放（不是急停）。
  assert.equal(s.isHolding(), true);
});

test('M0 find: stale baseline or unknown age after hold fade blocks the first move', async () => {
  for (const afterHold of [false, true]) {
    const s = scenery({ mutatePose(p, moves, holding) {
      if (holding === afterHold) p.feedback.age_ms[4] = afterHold ? null : 3501;
    } });
    const r = await s.find({ scope: 'head' });
    assert.equal(r.code, 'feedback_stale', r.text);
    assert.equal(r.feedbackCurrent, false);
    assert.equal(r.returnedToRest, false);
    assert.deepEqual(s.moves, []);
    assert.equal(s.isHolding(), false);
  }
});

test('M0 find: a single frozen or regressing axis prohibits auto-return', async () => {
  for (const rollback of [false, true]) {
    let before;
    const s = scenery({ policy: { stepDeadlineMs: 90 }, mutatePose(p, moves) {
      if (!moves.length) before = p.feedback.seq[4];
      else p.feedback.seq[4] = rollback ? before - 1 : before;
    } });
    const r = await s.find({ scope: 'head' });
    assert.equal(r.code, 'feedback_stale', r.text);
    assert.equal(r.feedbackCurrent, false);
    assert.equal(r.returnedToRest, false);
    assert.deepEqual(s.moves, [20]);
    assert.deepEqual(s.views, [0]);
  }
});

test('M0 find: budget expiry before motion or on stale feedback never reports a return', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const phase of ['capture', 'preflight', 'settling']) {
    const s = scenery({ detect: async () => {
      if (phase === 'capture') now += 5000;
      return 0;
    }, mutatePose(p, moves, holding) {
      if (phase === 'preflight' && holding) now += 5000;
      if (phase === 'settling' && moves.length) {
        p.feedback.age_ms[2] = 9999;
        now += 5000;
      }
    } });
    const r = await s.find({ scope: 'head' });
    assert.equal(r.code, 'budget_timeout', r.text);
    assert.equal(r.returnedToRest, false);
    if (phase === 'settling') {
      assert.equal(r.feedbackCurrent, false);
      assert.equal(r.observedYawDeg, null);
      assert.equal(r.yawErrorDeg, null);
    }
    assert.deepEqual(s.moves, phase === 'settling' ? [20] : []);
    assert.equal(s.isHolding(), false);
  }
});

test('M0 find: fresh budget timeout may return but a failed home step never sends a detour', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const atHome of [false, true]) {
    const afterDeadline = now + 5000;
    const s = scenery({ mutatePose(p, moves) {
      if (moves.length === 1 && !atHome) now = afterDeadline;
      if (moves.length === 2 && atHome) p.feedback.achieved.yaw = 5;
    } });
    const r = await s.find({ scope: 'head' });
    assert.equal(r.code, atHome ? 'settled_short' : 'budget_timeout', r.text);
    assert.equal(r.returnedToRest, !atHome);
    assert.deepEqual(s.moves, [20, 0]);
    assert.equal(s.isHolding(), false);
  }
});

test('M0 find: recheck teach, pose, solve and deadline before the recovery write', async t => {
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  for (const fault of ['teach', 'stale', 'changed', 'wrongTarget', 'orientation', 'deadline']) {
    let returning = false;
    const s = scenery({ mutatePose(p, moves) {
      if (moves.length === 1) p.feedback.achieved.yaw = 16; // 20° 目标，停稳但超差
      if (returning && fault === 'stale') p.feedback.age_ms[0] = null;
      if (returning && fault === 'changed') p.targets.x += 1;
    }, override(name, args, moves) {
      if (!moves.length) return;
      if (name === 'self.arm.teach_status' && fault === 'teach') return '示教录制中';
      if (name !== 'self.arm.solve') return;
      returning = true;
      if (fault === 'deadline') now += 4000;
      if (fault === 'wrongTarget' || fault === 'orientation')
        return JSON.stringify({ ok: true, mode: 'orientation_first', saturated_mask: 0,
          angles: [0, -1, -1.7, 0, -1], ori_err_rad: fault === 'orientation' ? 0.06 : 0,
          target: { x: 1, y: -1, z: 20, yaw: fault === 'wrongTarget' ? 99 : args.yaw, pitch: -17, roll: 0 } });
    } });
    const r = await s.find({ scope: 'head' });
    assert.equal(r.causeCode, 'settled_short', fault + ': ' + r.text);
    assert.equal(r.code, 'return_incomplete', fault + ': ' + r.text);
    assert.equal(r.returnedToRest, false);
    assert.deepEqual(s.moves, [20], fault);
    assert.deepEqual(s.views, [0]);
    assert.equal(s.isHolding(), false);
  }
});
