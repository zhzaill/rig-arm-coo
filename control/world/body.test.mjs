import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { RigArmWorld } from './world.js';
import {
  BODY_DESCRIPTION_SCHEMA, BODY_PRIMITIVE_NAMES, NON_BODY_WORLD_TOOLS, EVIDENCE_LEVELS,
  buildBodyManifest, formatBodyIndexText, formatBodyDetailText,
} from './body.js';
import { reconcile, makeReadOnlyWorld } from './reconcile_body.mjs';

const snapshotPath = new URL('./tools-list.lan.snapshot.json', import.meta.url);
const snapshot = () => JSON.parse(readFileSync(snapshotPath, 'utf8'));
const byName = (manifest, name) => manifest.primitives.find(p => p.name === name);

test('describe_body: 真实 World 工具表 + 身体登记一一对账，无连续数值参数被冒充', () => {
  const world = makeReadOnlyWorld();
  const tools = world.tools();
  assert.equal(tools.length, 24);
  assert.ok(tools.some(t => t.name === 'describe_body'));
  const manifest = buildBodyManifest(tools);
  assert.equal(manifest.schema, BODY_DESCRIPTION_SCHEMA);
  assert.equal(manifest.readOnly, true);
  assert.equal(manifest.deviceCalls, 0);
  assert.equal(manifest.primitives.length, 21);
  assert.deepEqual(manifest.primitives.map(p => p.name).sort(), [...BODY_PRIMITIVE_NAMES].sort());
  assert.deepEqual(manifest.nonBodyWorldTools.map(p => p.name).sort(), Object.keys(NON_BODY_WORLD_TOOLS).sort());
  assert.equal(manifest.counts.continuousParameters, 0);
  assert.equal(manifest.counts.discreteParameters, 38);
  assert.equal(manifest.counts.textParameters, 6);
  for (const p of manifest.primitives) {
    assert.ok(EVIDENCE_LEVELS[p.evidence.level], p.name + ' evidence level');
    assert.ok(p.preconditions.length && p.sideEffects.length && p.stop.rules.length, p.name + ' required semantics');
    assert.ok(p.result.mode && p.result.acceptance && p.result.query, p.name + ' result contract');
    assert.ok(p.evidence.basis.length && p.evidence.limits.length, p.name + ' evidence boundaries');
    assert.equal(typeof p.stop.isEmergencyStop, 'boolean');
    for (const x of p.parameters) {
      assert.ok(['continuous', 'discrete', 'text'].includes(x.domain), p.name + '.' + x.name + ' domain');
      assert.ok(Number.isInteger(x.minimum) && Number.isInteger(x.maximum) || x.values || x.type === 'string' || x.type === 'boolean', p.name + '.' + x.name + ' scope');
    }
  }
  const find = byName(manifest, 'rig_arm_find');
  assert.equal(find.evidence.level, 'E1');
  assert.equal(find.result.mode, 'blocking_world_task');
  assert.match(find.result.acceptance, /等待整轮/);
  assert.match(find.result.query, /没有另发|不是异步命令回执查询/);
  assert.match(find.stop.rules.join('\n'), /不自动回位/);
  assert.match(find.evidence.limits.join('\n'), /1\.0° 是测试注入/);
  assert.match(find.evidence.limits.join('\n'), /3\.0/);
  assert.match(find.constraints.join('\n'), /没有连续角度/);
  assert.deepEqual(find.parameters.map(x => [x.name, x.domain]), [
    ['op', 'discrete'], ['scope', 'discrete'], ['side', 'discrete'], ['hint', 'text'],
  ]);
  assert.equal(byName(manifest, 'rig_arm_look').evidence.level, 'E1');
  assert.equal(byName(manifest, 'rig_arm_pose').evidence.level, 'E1');
  assert.equal(byName(manifest, 'rig_arm_move_to').evidence.level, 'E1');
  assert.equal(byName(manifest, 'rig_arm_teach').evidence.level, 'E2');
  assert.match(byName(manifest, 'rig_arm_teach').evidence.knownConflicts[0], /D-04.*不自动回放/);
  assert.match(byName(manifest, 'rig_arm_say').constraints.join('\n'), /300 字节/);
  const serialized = JSON.stringify(manifest);
  for (const banned of ['perform_recipe', '统一关节目标层', '自稳策略内环']) assert.equal(serialized.includes(banned), false, banned + ' 不得出现在能力说明');
});

test('describe_body: 本地只读可用，handler 零设备调用，非法/提案名被拒', async () => {
  let calls = 0;
  const world = new RigArmWorld({ cfg: { mcpMode: 'rig_local', mcpUrl: 'http://rig-arm-0001.local/mcp',
    deviceId: 'DC:00:00:00:00:01', allowLocalActions: false, readOnly: true } },
  async () => { calls++; throw new Error('must not fetch'); });
  const tool = world.tools().find(t => t.name === 'describe_body');
  assert.ok(tool);
  assert.deepEqual(tool.tags, ['read']);
  assert.ok(tool.parameters.properties.name.enum.includes('rig_arm_find'));
  const all = await tool.handler({});
  assert.equal(all.failed, undefined);
  assert.equal(calls, 0);
  assert.equal(all.body.schema, BODY_DESCRIPTION_SCHEMA);
  assert.equal(all.body.primitives.length, 21);
  assert.match(all.text, /不探测在线、不调用设备、不驱动/);
  assert.match(all.text, /连续数值参数.*0 个|0 个连续数值参数/);
  assert.doesNotMatch(all.text, /perform_recipe|统一关节目标层|自稳策略内环/);
  const one = await tool.handler({ name: 'rig_arm_find' });
  assert.equal(one.failed, undefined);
  assert.equal(one.body.primitives.length, 1);
  assert.equal(one.body.primitives[0].name, 'rig_arm_find');
  assert.match(one.text, /受理\/结果模式：blocking_world_task/);
  assert.match(one.text, /不自动回位/);
  assert.equal(calls, 0);
  for (const args of [{ name: 'perform_recipe' }, { name: 'describe_body' }, { name: 'rig_arm_find', extra: 1 }]) {
    const r = await tool.handler(args);
    assert.equal(r.failed, true, JSON.stringify(args));
  }
  assert.equal(calls, 0);
  const cloud = new RigArmWorld({ cfg: { mcpMode: 'cloud' }, secret: () => 'tok' }, async () => { calls++; throw new Error('no'); });
  assert.equal(cloud.tools().length, 7);
  assert.equal(cloud.tools().some(t => t.name === 'describe_body'), false);
});

test('describe_body: 每项详情都说明参数/前置/副作用/受理/停止/证据边界', () => {
  const manifest = buildBodyManifest(makeReadOnlyWorld().tools());
  const index = formatBodyIndexText(manifest);
  assert.match(index, /E1=.*E2=.*E0=/s);
  assert.match(index, /21 项身体原语/);
  for (const p of manifest.primitives) {
    const text = formatBodyDetailText({ ...manifest, primitives: [p] });
    for (const label of ['证据等级：', '参数：', '前置：', '副作用：', '受理/结果模式：', '结果查询：', '停止/回位：', '对应真机工具：', '证据：', '边界/未验：'])
      assert.ok(text.includes(label), p.name + ' detail missing ' + label);
  }
  const move = byName(manifest, 'rig_arm_move');
  assert.ok(move.parameters.every(x => x.domain === 'discrete'));
  assert.match(formatBodyDetailText({ ...manifest, primitives: [move] }), /单位=cm/);
  const solve = byName(manifest, 'rig_arm_solve');
  assert.equal(solve.result.mode, 'synchronous_read');
  assert.match(formatBodyDetailText({ ...manifest, primitives: [solve] }), /不驱动/);
});

test('reconcile_body: 与真机 tools/list 快照对账通过，D-04 以警告保留', async () => {
  const snap = snapshot();
  assert.equal(snap.schema, 'rig_arm_device_tools_snapshot/v1');
  assert.equal(snap.count, 42);
  assert.equal(snap.serverInfo.name, 'rig-arm-0001');
  assert.equal(snap.protocolVersion, '2025-06-18');
  const report = await reconcile({ snapshot: snap });
  assert.equal(report.ok, true, report.failures.join('\n'));
  assert.ok(report.counts.worldTools === 24 && report.counts.worldBodyPrimitives === 21 && report.counts.deviceTools === 42);
  assert.equal(report.counts.referencedDeviceTools, 39);
  assert.equal(report.counts.unreferencedDeviceTools, 3);
  assert.deepEqual(report.unreferencedDeviceTools, ['self.camera.capture_cancel', 'self.arm.get_interaction', 'self.arm.get_resources']);
  assert.deepEqual(report.counts.evidenceGrades, { E1: 5, E2: 6, E0: 10 });
  assert.equal(report.failures.length, 0);
  assert.ok(report.warnings.some(w => w.includes('D-04')));
  assert.ok(report.warnings.some(w => w.includes('D-01')));
  const tampered = structuredClone(snap);
  tampered.tools[0].description += ' changed';
  await assert.rejects(() => reconcile({ snapshot: tampered }), /toolsSha256 不符|toolsSha256/);
});
