#!/usr/bin/env node
// Read-only acceptance for describe_body. No tools/call is ever sent.
// Default: compare the source World schema + body registry with the captured real LAN tools/list.
// --live: re-run initialize -> notifications/initialized -> tools/list (read-only) and compare in memory.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dirname, resolve } from 'node:path';
import { RigArmWorld } from './world.js';
import {
  BODY_BASELINE_DATE, BODY_DESCRIPTION_SCHEMA, BODY_PRIMITIVE_NAMES, EVIDENCE_LEVELS,
  buildBodyManifest, formatBodyDetailText, formatBodyIndexText, validateBodyAgainstTools,
} from './body.js';

const SNAPSHOT_SCHEMA = 'rig_arm_device_tools_snapshot/v1';
const DEFAULT_URL = 'http://192.168.1.20/mcp';
const SNAPSHOT_PATH = fileURLToPath(new URL('./tools-list.lan.snapshot.json', import.meta.url));
const DEFAULT_OUT = fileURLToPath(new URL('../../State/describe-body/reconcile-latest.json', import.meta.url));
const BANNED_PROPOSAL_NAMES = ['perform_recipe', '统一关节目标层', '自稳策略内环'];
const sha = s => createHash('sha256').update(s).digest('hex');

function checkSnapshotIntegrity(snapshot) {
  if (snapshot?.schema !== SNAPSHOT_SCHEMA) throw new Error('snapshot schema 不符');
  if (!Array.isArray(snapshot.tools) || !snapshot.tools.length) throw new Error('snapshot.tools 为空');
  if (snapshot.count !== snapshot.tools.length) throw new Error('snapshot.count 与工具数不符');
  const actual = sha(JSON.stringify(snapshot.tools));
  if (actual !== snapshot.toolsSha256) throw new Error('snapshot.toolsSha256 不符，工具表可能被改动');
  if (!Number.isFinite(Date.parse(snapshot.capturedAt))) throw new Error('snapshot.capturedAt 无效');
  return actual;
}

async function readLiveTools(url = DEFAULT_URL) {
  const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
  let id = 0;
  async function rpc(method, params, notification = false) {
    const body = { jsonrpc: '2.0', method, params };
    if (!notification) body.id = ++id;
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(8000) });
    const text = await res.text();
    if (!res.ok) throw new Error(method + ' HTTP ' + res.status + '（未发送 tools/call）');
    if (notification) return null;
    const frames = /^\s*[\[{]/.test(text) ? [text] : text.split(/\r?\n\r?\n/).map(c => c.split(/\r?\n/)
      .filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n'));
    for (const frame of frames) {
      let msg;
      try { msg = JSON.parse(frame); } catch { continue; }
      if (msg?.id === id) {
        if (msg.error) throw new Error(method + ' RPC error：' + JSON.stringify(msg.error).slice(0, 160));
        return msg.result;
      }
    }
    throw new Error(method + ' 回执缺失或编号不符');
  }
  const hello = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {},
    clientInfo: { name: 'rig-arm-describe-body-reconcile', version: '0.1.0' } });
  if (hello?.protocolVersion !== '2025-06-18' || hello?.serverInfo?.name !== 'rig-arm-0001' || !hello?.capabilities?.tools)
    throw new Error('真机握手身份/协议不符，停止对账');
  await rpc('notifications/initialized', {}, true);
  const { tools } = await rpc('tools/list', {});
  if (!Array.isArray(tools) || !tools.length) throw new Error('真机 tools/list 为空');
  return { schema: SNAPSHOT_SCHEMA, capturedAt: new Date().toISOString(),
    transport: 'LAN MCP read-only initialize + tools/list (no tools/call)', endpoint: url,
    serverInfo: hello.serverInfo, protocolVersion: hello.protocolVersion, count: tools.length,
    toolsSha256: sha(JSON.stringify(tools)), tools };
}

export function makeReadOnlyWorld() {
  // tools() is pure; the throw-only fetch/secret functions prove reconciliation never calls the device.
  return new RigArmWorld({ cfg: { mcpMode: 'rig_local', mcpUrl: DEFAULT_URL, deviceId: 'DC:00:00:00:00:01',
    allowLocalActions: false, readOnly: true }, secret: () => { throw new Error('reconcile must not read secrets'); } },
  async () => { throw new Error('reconcile must not call the device'); });
}

export async function reconcile({ snapshot, source = 'snapshot' }) {
  const digest = checkSnapshotIntegrity(snapshot);
  const world = makeReadOnlyWorld();
  const worldTools = world.tools();
  const checks = validateBodyAgainstTools(worldTools, snapshot);
  const manifest = buildBodyManifest(worldTools);
  const meta = worldTools.find(t => t.name === 'describe_body');
  const failures = [...checks.errors];
  if (worldTools.length !== 24) failures.push('本地 World 工具数应为 24（原 23 + describe_body），实际 ' + worldTools.length);
  if (!meta) failures.push('describe_body 未注册');
  else {
    if (!meta.tags.includes('read')) failures.push('describe_body 未标 read');
    if (meta.description.includes('perform_recipe')) failures.push('describe_body 描述混入提案 perform_recipe');
    const enumNames = JSON.stringify(meta.parameters?.properties?.name?.enum || []);
    if (enumNames !== JSON.stringify(BODY_PRIMITIVE_NAMES)) failures.push('describe_body name enum 与身体原语登记不一致');
  }
  const allText = JSON.stringify({ descriptions: worldTools.map(t => ({ name: t.name, description: t.description, parameters: t.parameters })),
    manifest: formatBodyIndexText(manifest) + '\n' + manifest.primitives.map(p => formatBodyDetailText({ ...manifest, primitives: [p] })).join('\n') });
  for (const banned of BANNED_PROPOSAL_NAMES) if (allText.includes(banned)) failures.push('提案名出现在公开描述：' + banned);
  const allowedGrades = Object.keys(EVIDENCE_LEVELS);
  const grades = {};
  for (const p of manifest.primitives) {
    grades[p.evidence.level] = (grades[p.evidence.level] || 0) + 1;
    if (!allowedGrades.includes(p.evidence.level)) failures.push(p.name + ' 证据等级非法：' + p.evidence.level);
    if (!Array.isArray(p.parameters)) failures.push(p.name + ' 缺少 parameters');
    for (const field of ['preconditions', 'sideEffects', 'stop', 'evidence'])
      if (!p[field] || (Array.isArray(p[field]) && p[field].length === 0)) failures.push(p.name + ' 缺少 ' + field);
  }
  if (manifest.schema !== BODY_DESCRIPTION_SCHEMA || manifest.baselineDate !== BODY_BASELINE_DATE) failures.push('manifest schema/baseline 不符');
  if (manifest.counts.worldBodyPrimitives !== BODY_PRIMITIVE_NAMES.length) failures.push('manifest 原语数不符');
  const warnings = [
    'D-01：rig_arm_find 的 World handler 为阻塞等待并返回结构化回执；用户口径“结果不走工具返回值”若指 Coo/宿主更上层异步契约，仍需接口/日志，不在 P1 静默判定。',
  ];
  const teachStop = snapshot.tools.find(t => t.name === 'self.arm.teach_stop');
  const worldTeach = worldTools.find(t => t.name === 'rig_arm_teach');
  if (teachStop && /不自动回放/.test(teachStop.description || '') && worldTeach &&
      /stop 结束示教并回放/.test(worldTeach.description || ''))
    warnings.push('D-04：World rig_arm_teach 描述把 stop 写成回放；本次真机 tools/list 的 self.arm.teach_stop 明确“保存但不自动回放”，回放需 teach_play。describe_body 以真机 tools/list 为准；旧描述未改。');
  const report = {
    schema: 'rig_arm_describe_body_reconcile/v1', generatedAt: new Date().toISOString(), source,
    ok: failures.length === 0, failures, warnings,
    snapshot: { capturedAt: snapshot.capturedAt, transport: snapshot.transport, endpoint: snapshot.endpoint,
      protocolVersion: snapshot.protocolVersion, serverInfo: snapshot.serverInfo, count: snapshot.count, toolsSha256: digest },
    counts: { ...checks.counts, evidenceGrades: grades, continuousParameters: manifest.counts.continuousParameters,
      discreteParameters: manifest.counts.discreteParameters, textParameters: manifest.counts.textParameters },
    unreferencedDeviceTools: checks.unreferencedDeviceTools,
    notes: ['本脚本只发送 initialize、notifications/initialized、tools/list；不发送 tools/call、不写状态。',
      'World 的源代码工具面为 24 项（23 原有 + describe_body 元工具）；Coo 当前已加载的进程是否已含新工具需另行只读核对，不能由本报告推断。'],
  };
  return report;
}

async function main() {
  const argv = process.argv.slice(2);
  const live = argv.includes('--live');
  let snapshotPath = SNAPSHOT_PATH;
  let outPath = DEFAULT_OUT;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--snapshot') snapshotPath = resolve(argv[++i] || '');
    if (argv[i] === '--out') outPath = resolve(argv[++i] || '');
  }
  let snapshot;
  if (live) snapshot = await readLiveTools();
  else snapshot = JSON.parse((await readFile(snapshotPath, 'utf8')).replace(/^\uFEFF/, ''));
  const report = await reconcile({ snapshot, source: live ? 'live tools/list (this run)' : 'captured real tools/list snapshot' });
  report.snapshot.path = live ? null : snapshotPath;
  await mkdir(dirname(outPath), { recursive: true });
  await writeFile(outPath, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(JSON.stringify({ ok: report.ok, out: outPath, snapshot: report.snapshot.capturedAt, counts: report.counts,
    failures: report.failures, warnings: report.warnings }, null, 2));
  if (!report.ok) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error('reconcile_body failed: ' + (e.message || e)); process.exitCode = 1; });
}
