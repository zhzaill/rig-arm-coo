#!/usr/bin/env node
// Read-only deployment check. No event.push, no callbacks, no device traffic.
import { isDeepStrictEqual } from 'node:util';
import definition from '../world/world.js';

async function get(url) {
  const r = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(3000) });
  if (!r.ok) throw new Error('HTTP ' + r.status);
  return r.json();
}

async function check() {
  const port = Number(process.env.COO_LLM_PORT || 18090);
  const api = 'http://127.0.0.1:17788/api';
  const [health, { tools }, { worlds }] = await Promise.all([
    get('http://127.0.0.1:' + port + '/health'), get(api + '/tool-schemas'), get(api + '/worlds'),
  ]);
  const arm = worlds.find(w => w.id === definition.id);
  const live = tools.filter(t => t.owner?.id === definition.id);
  const local = arm?.lamps?.some(l => l.label === '本地 MCP');
  const expected = definition.create({ cfg: { mcpMode: local ? 'rig_local' : 'cloud' } }).tools();
  const mismatch = expected.filter(t => !isDeepStrictEqual(t.parameters, live.find(d => d.name === t.name)?.parameters));
  const mounted = arm?.status === 'active' && !mismatch.length && live.length === expected.length;
  const connected = health.ok && health.cooRemote === 'connected' && Object.hasOwn(health, 'last');
  let vision = true;
  if (local) {
    const { segments } = await get(api + '/prompts/prefix');
    const prompt = segments.find(s => s.sourceKey === 'worlds.rig-arm.env')?.text || '';
    vision = /rig_arm_find/.test(prompt) && prompt.includes('扭头找我') && prompt.includes('转转身子找我') &&
      health.cameraMailbox === 1;
    console.log('找人引导与取景通道版本：' + (vision ? '已加载' : '未就绪，请检查实际前缀和语音网关版本'));
  }
  console.log('Coo 事件通道：' + (connected ? '已连接' : '未就绪或旧版'));
  console.log('World 参数：' + (mounted ? live.length + ' 项一致' : '未加载或声明不符 ' + mismatch.map(t => t.name).join(', ')));
  const last = health.last;
  console.log('文字回填：' + (health.pending ? '等待中' : last ? last.outcome + ' · ' + last.elapsedMs + ' ms · ' + last.at : '暂无记录'));
  console.log('设备通道：' + (local ? '本地 MCP' : '云 MCP') + '（未请求真机，未检查扬声器）');
  if (!mounted || !connected || !vision) process.exitCode = 1;
}

check().catch(() => {
  console.error('无法读取本机 Coo 或语音服务，请先检查 17788 和语音服务端口。');
  process.exitCode = 1;
});
