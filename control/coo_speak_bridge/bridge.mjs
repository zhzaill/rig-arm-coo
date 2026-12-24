#!/usr/bin/env node
// coo_speak_bridge — 把 Coo 的「朗读气泡播报」(pet_say) 镜像到 RIG-Arm「卡卡」的喇叭。
//
// 链路：Coo run 的 toolcalls.jsonl 中成功的 pet_say
//   → 本桥（清掉【动作】/<动作> 标记，与 softvoice-stream 的 parser 同规则）
//   → 设备 LAN MCP self.audio_speaker.say {text}
//   → 设备 TTS 网关 /tts（本地 SAPI）→ 卡卡喇叭。
//
// 零依赖，Node 22+（本机 v24.12.0）。只读 Coo 的运行记录，不修改 Coo 配置，不重启宿主。
// 用法：
//   node bridge.mjs                 常驻镜像（Ctrl+C 退出）
//   node bridge.mjs --say "文本"    直接让卡卡说一句（不走 Coo，验证设备用）
//   node bridge.mjs --selftest      解析/切分自测 + 设备 MCP tools/list（不出声）
//   node bridge.mjs --status        打印 Coo 当前 run、桥状态文件、设备 tools/list 计数
import {
  existsSync, mkdirSync, appendFileSync, readFileSync, writeFileSync,
  statSync, openSync, readSync, closeSync, readdirSync,
} from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { homedir } from 'node:os';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const BASE = dirname(fileURLToPath(import.meta.url));
const RUN_ID = /^r-\d{8}-\d{6}-[0-9a-f]{4}$/;

const DEFAULTS = {
  cooDataDir: join(homedir(), 'Coo', 'data', 'home', 'companion', 'data'),
  deviceMcpUrl: 'http://192.168.1.20/mcp',
  deviceTimeoutMs: 12000,
  gatewayHealthUrl: 'http://127.0.0.1:18090/health', // 设备 /tts 依赖的语音网关；空字符串可禁用预检
  gatewayCheckMs: 1500,
  pollMs: 100,
  maxCharsPerCall: 300,
  maxBytesPerCall: 300,     // 固件检查 UTF-8 字节数
  skipHistory: true,        // 启动时跳过当前 run 已有的发言（只镜像新发言）
  dryRun: false,            // true = 只记日志不调设备
  retries: 1,               // 仅重试只读遥测，不能盲重发异步 say
  queueLimit: 16,
  logDir: 'logs',
  statusFile: 'bridge.status.json',
};

function loadConfig() {
  const cfg = { ...DEFAULTS };
  const file = join(BASE, 'config.json');
  if (existsSync(file)) {
    try { Object.assign(cfg, JSON.parse(readFileSync(file, 'utf8'))); }
    catch (e) { console.error('[config] config.json 无法解析，使用默认值: ' + e.message); }
  }
  if (process.env.COO_BRIDGE_DRY_RUN === '1') cfg.dryRun = true;
  if (process.env.COO_DATA_DIR) cfg.cooDataDir = process.env.COO_DATA_DIR;
  if (process.env.DEVICE_MCP_URL) cfg.deviceMcpUrl = process.env.DEVICE_MCP_URL;
  if (process.env.COO_BRIDGE_GATEWAY_HEALTH_URL !== undefined) cfg.gatewayHealthUrl = process.env.COO_BRIDGE_GATEWAY_HEALTH_URL;
  return cfg;
}

// 设备 say 的 MCP 回执只表示“设备接受了指令”，真正的 TTS 由设备再 POST 网关 /tts。
// 网关不在时 MCP 仍回 true 但喇叭无声，所以这里先探测网关 /health，失败就明确记 say-fail。
async function checkGateway(url, timeoutMs) {
  if (!url) return { ok: true, skipped: true };
  try {
    const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs || 1500) });
    if (!res.ok) return { ok: false, error: 'HTTP ' + res.status };
    const j = await res.json();
    return j && j.ok === true ? { ok: true } : { ok: false, error: 'health ok=false' };
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

// ---------------------------------------------------------------- logging
let cfg = loadConfig();
const logDir = resolve(BASE, cfg.logDir);
mkdirSync(logDir, { recursive: true });
const day = () => new Date().toLocaleDateString('sv-SE'); // YYYY-MM-DD local
const stamp = () => new Date().toTimeString().slice(0, 8) + '.' + String(new Date().getMilliseconds()).padStart(3, '0');
function log(event, fields = {}) {
  const rec = { ts: new Date().toISOString(), event, pid: process.pid, ...fields };
  try { appendFileSync(join(logDir, `bridge-${day()}.jsonl`), JSON.stringify(rec) + '\n', 'utf8'); } catch { /* ignore */ }
  const parts = Object.entries(fields).map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`);
  console.log(`[${stamp()}] ${event}${parts.length ? ' ' + parts.join(' ') : ''}`);
}

function saveStatus(patch) {
  let cur = {};
  try { cur = JSON.parse(readFileSync(join(BASE, cfg.statusFile), 'utf8')); } catch { /* first run */ }
  const next = { ...cur, ...patch, pid: process.pid, updatedAt: new Date().toISOString() };
  try { writeFileSync(join(BASE, cfg.statusFile), JSON.stringify(next, null, 2), 'utf8'); } catch { /* ignore */ }
}

// ---------------------------------------------------------------- Coo run / parser
export function speechText(script) {
  if (typeof script !== 'string') return '';
  return script
    .replace(/【[^】]*】/g, '')
    .replace(/<[^<>\r\n]*>|＜[^＜＞\r\n]*＞/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\s*\n\s*/g, ' ')
    .trim();
}

export function petSayFromEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (entry.tool !== 'pet_say' || entry.failed === true) return null;
  if (entry.mod && entry.mod !== 'desktop-pet') return null;
  const script = entry.args && typeof entry.args === 'object' ? entry.args.script : null;
  const text = speechText(script);
  if (!text) return null;
  if (!/[\p{L}\p{N}]/u.test(text)) return null;
  if (typeof entry.run !== 'string' || !Number.isSafeInteger(entry.seq) || entry.seq < 1) return null;
  return { key: JSON.stringify([entry.run, entry.seq, entry.call ?? '']), run: entry.run, seq: entry.seq, text };
}

// 设备检查 std::string::size()，单位为 UTF-8 字节。
// 2026-12-23：此前桥只按 JS 字符数切 300，中文长句 >100 字就超过 300 字节被设备拒绝
// （成功 111 字 291 B；失败 135/150/159/177/190/257 字均 >300 B）。按字节与字符双上限切。
/** 把长文本按句末/逗号/空格切成每段 ≤ max 个 UTF-16 单元且 ≤ maxBytes UTF-8 字节（设备 say 上限 300 字节；新 say 会打断旧的）。 */
export function splitText(text, max = 300, maxBytes = 300) {
  if (!Number.isSafeInteger(max) || max < 1 || !Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RangeError('切段上限必须是正整数');
  }
  maxBytes = Math.min(maxBytes, 300);
  const out = [];
  let rest = text.trim();
  const fits = s => s.length <= max && Buffer.byteLength(s, 'utf8') <= maxBytes;
  while (!fits(rest)) {
    // 本轮可用的硬切上界：不超字符上限、不超字节上限，且不切断 UTF-16 代理对。
    let hard = 0, hardBytes = 0;
    for (const ch of rest) {
      const cu = ch.length, b = Buffer.byteLength(ch, 'utf8');
      if (hard + cu > max || hardBytes + b > maxBytes) break;
      hard += cu; hardBytes += b;
    }
    if (!hard) throw new RangeError('切段上限不足以容纳单个码点');
    let cut = -1;
    for (const re of [/[。！？!?；;\n]/, /[，、,:：…]/, /\s/]) {
      const head = rest.slice(0, hard);
      let m, last = -1;
      const g = new RegExp(re.source, 'g');
      while ((m = g.exec(head))) { if (m.index + 1 >= 10) last = m.index + 1; }
      if (last > 0) { cut = last; break; }
    }
    if (cut < 0) {
      cut = hard;
    }
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out;
}

export function currentRun(dataDir) {
  const root = join(dataDir, 'runs');
  const index = join(root, 'index.jsonl');
  if (existsSync(index)) {
    let current = null;
    for (const line of readFileSync(index, 'utf8').split(/\r?\n/)) {
      try {
        const e = JSON.parse(line);
        if (e && typeof e.run === 'string' && RUN_ID.test(e.run) && e.startedAt &&
            existsSync(join(root, e.run, 'toolcalls.jsonl'))) current = e.run;
      } catch { /* 半行，下次再读 */ }
    }
    if (current) return current;
  }
  if (!existsSync(root)) return null;
  // index 不可用时的兜底：按目录 mtime 取最新
  const dirs = readdirSync(root, { withFileTypes: true }).filter(d => d.isDirectory() && RUN_ID.test(d.name))
    .map(d => ({ name: d.name, m: statSync(join(root, d.name)).mtimeMs })).sort((a, b) => b.m - a.m);
  return dirs[0]?.name ?? null;
}

// ---------------------------------------------------------------- device MCP
function parseMcpResponse(text, wantId) {
  const source = String(text || '').trim();
  const frames = /^[{\[]/.test(source) ? [source] :
    source.split(/\r?\n\r?\n/).map(chunk => chunk.split(/\r?\n/)
      .filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('\n'));
  for (const frame of frames) {
    if (!frame) continue;
    let json;
    try { json = JSON.parse(frame); } catch { continue; }
    const match = [json].flat().find(m => m?.jsonrpc === '2.0' && m.id === wantId);
    if (match) return match;
  }
  return null;
}

class DeviceMcp {
  constructor(url, timeoutMs) { this.url = url; this.timeoutMs = timeoutMs; this.seq = 0; this.ready = false; }
  async rpc(method, params, notification = false) {
    const id = notification ? undefined : ++this.seq;
    const res = await fetch(this.url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(this.timeoutMs),
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    });
    if (!res.ok) throw new Error('MCP HTTP ' + res.status);
    if (notification) return;
    const msg = parseMcpResponse(await res.text(), id);
    if (!msg || msg.error || !msg.result || typeof msg.result !== 'object') throw new Error('MCP 回执缺失或错误: ' + JSON.stringify(msg?.error ?? null));
    return msg.result;
  }
  async init() {
    const hello = await this.rpc('initialize', {
      protocolVersion: '2025-03-26', capabilities: {},
      clientInfo: { name: 'coo-speak-bridge', version: '1.0.0' },
    });
    if (!hello?.capabilities?.tools) throw new Error('设备 MCP 无 tools 能力');
    await this.rpc('notifications/initialized', {}, true);
    this.ready = true;
    return hello;
  }
  async listTools() {
    if (!this.ready) await this.init();
    const r = await this.rpc('tools/list', {});
    return Array.isArray(r.tools) ? r.tools : [];
  }
  async callTool(name, args) {
    if (!this.ready) await this.init();
    const result = await this.rpc('tools/call', { name, arguments: args || {} });
    const text = Array.isArray(result.content) && result.content
      .filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n').trim();
    return { text, isError: !!result.isError };
  }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 5c 的 say 回 true 仅表示已创建任务。先对齐新一轮说话，再等播放队列退出 SPEAK。
// round 结束可能早于最后一帧几秒，HOLD / RELAX 是播完后的姿态，不能只等 IDLE。
export async function sayAndWait(device, text, {
  retries = 1, timeoutMs = 90000, now = () => performance.now(), wait = sleep,
  onAccepted = () => {},
} = {}) {
  const deadline = now() + timeoutMs;
  function checkTime() {
    if (now() >= deadline) throw new Error('等待设备播报状态超时');
  }
  async function read(name) {
    for (let attempt = 0; ; attempt++) {
      checkTime();
      try {
        const reply = await device.callTool('self.arm.' + name, {});
        if (reply.isError) throw new Error(name + ' 被拒绝');
        const data = JSON.parse(reply.text);
        if (![0, 1].includes(data?.active) ||
            (name === 'get_resources'
              ? !Number.isInteger(data.round) || data.round < 0 || data.round > 0xffffffff
              : !Number.isInteger(data.state) || data.state < 0 || data.state > 5)) {
          throw new Error(name + ' 遥测不完整');
        }
        return data;
      } catch (err) {
        device.ready = false;
        if (attempt >= retries) throw err;
        await wait(500);
      }
    }
  }

  let before;
  for (;;) {
    before = await read('get_resources');
    if (!before.active) {
      const idle = await read('get_interaction');
      if (!idle.active && idle.state !== 3) break;
    }
    await wait(1000);
  }
  checkTime();
  const started = now();
  // 回执丢失时无法知道任务是否已创建，重发可能打断自己或重复朗读。
  const ack = await device.callTool('self.audio_speaker.say', { text });
  if (ack.isError || ack.text !== 'true') throw new Error('设备未确认受理播报');
  onAccepted();
  const expected = (before.round + 1) >>> 0;
  let startedRound = false;
  for (;;) {
    await wait(startedRound ? 1000 : 500);
    const r = await read('get_resources');
    if (!startedRound && r.round === before.round) continue;
    if (r.round !== expected || r.kind !== 1) throw new Error('播报轮次被替换或设备重启');
    startedRound = true;
    if (r.active) continue;
    const audio = await read('get_interaction');
    checkTime();
    if (audio.state === 2) throw new Error('设备已转入聆听，停止续发');
    if (audio.active || ![0, 4, 5].includes(audio.state)) continue;
    // age 来自输出端语音帧，提示音不计。过期、从未写过或被清零的旧帧均不能证明本段有输出。
    if (!Number.isInteger(audio.age) || audio.age < 0 || audio.age > now() - started) {
      throw new Error('没有本段的新语音帧证据');
    }
    return { round: r.round, lastFrameAgeMs: audio.age, min: r.min,
      nod10: audio.nod10, tilt10: audio.tilt10,
      r_low: r.r_low, r_peak: r.r_peak, e_free: r.e_free };
  }
}

// ---------------------------------------------------------------- bridge
class Bridge {
  constructor(cfg) {
    this.cfg = cfg;
    this.device = new DeviceMcp(cfg.deviceMcpUrl, cfg.deviceTimeoutMs);
    this.run = null;
    this.file = null;
    this.offset = 0;
    this.skipPartial = false;
    this.recent = new Set();
    this.queue = [];
    this.busy = false;
    this.stopped = false;
  }

  attach(run) {
    const file = join(this.cfg.cooDataDir, 'runs', run, 'toolcalls.jsonl');
    this.run = run; this.file = file;
    this.offset = 0; this.skipPartial = false;
    if (this.cfg.skipHistory && existsSync(file)) {
      this.offset = statSync(file).size;
      if (this.offset > 0) {
        const fd = openSync(file, 'r'), b = Buffer.alloc(1);
        try { readSync(fd, b, 0, 1, this.offset - 1); } finally { closeSync(fd); }
        this.skipPartial = b[0] !== 10;
      }
    }
    log('attached', { run, offset: this.offset, skipHistory: !!this.cfg.skipHistory });
    saveStatus({ run, offset: this.offset, attachedAt: new Date().toISOString() });
  }

  poll() {
    const run = currentRun(this.cfg.cooDataDir);
    if (!run) return;
    if (run !== this.run) this.attach(run);
    const file = this.file;
    if (!existsSync(file)) return;
    const size = statSync(file).size;
    if (size < this.offset) { this.offset = 0; this.skipPartial = false; }
    if (size === this.offset) return;
    const fd = openSync(file, 'r');
    try {
      const buf = Buffer.alloc(Math.min(size - this.offset, 256 * 1024));
      const count = readSync(fd, buf, 0, buf.length, this.offset);
      let start = 0;
      for (let end = 0; end < count; end++) {
        if (buf[end] !== 10) continue;
        if (this.skipPartial) {
          this.skipPartial = false; this.offset += end + 1 - start; start = end + 1; continue;
        }
        const raw = buf.subarray(start, end).toString('utf8').trim();
        let entry = null;
        try { entry = raw ? JSON.parse(raw) : null; }
        catch { log('warn', { msg: 'toolcalls 行无法解析，已跳过' }); }
        if (entry) this.onEntry(entry);
        this.offset += end + 1 - start; start = end + 1;
      }
      if (start === 0 && count === 256 * 1024 && !buf.includes(10)) {
        this.offset += count; this.skipPartial = true;
        log('warn', { msg: 'toolcall 行超过 256 KiB，已跳过' });
      }
    } finally { closeSync(fd); }
    saveStatus({ run: this.run, offset: this.offset });
  }

  onEntry(entry) {
    if (!entry || entry.run !== this.run) return;
    if (entry.tool !== 'pet_say') return;
    const item = petSayFromEntry(entry);
    if (!item) {
      if (entry.tool === 'pet_say') log('skip', { run: entry.run, seq: entry.seq, failed: entry.failed === true, mod: entry.mod ?? '' });
      return;
    }
    if (this.recent.has(item.key)) return;
    this.recent.add(item.key);
    if (this.recent.size > 512) this.recent.delete(this.recent.values().next().value);
    if (this.queue.length >= this.cfg.queueLimit) {
      log('warn', { msg: '队列已满，丢弃最旧一条', run: item.run, seq: item.seq });
      this.queue.shift();
    }
    this.queue.push({ ...item, ts: entry.ts ?? new Date().toISOString() });
    log('queued', { run: item.run, seq: item.seq, chars: item.text.length, text: item.text.slice(0, 160) });
    void this.drain();
  }

  async drain() {
    if (this.busy || this.stopped) return;
    this.busy = true;
    try {
      while (this.queue.length && !this.stopped) {
        const item = this.queue.shift();
        try { await this.mirror(item); }
        catch (err) { log('say-fail', { run: item.run, seq: item.seq, ok: false, error: String(err?.message ?? err) }); }
      }
    } finally { this.busy = false; }
  }

  async mirror(item, cli = false) {
    const chunks = splitText(item.text, this.cfg.maxCharsPerCall, this.cfg.maxBytesPerCall);
    const startedAt = Date.now();
    const id = { run: item.run, seq: item.seq };
    const prefix = cli ? 'cli-' : '';
    const status = patch => { if (!cli) saveStatus(patch); };
    let confirmed = 0;
    for (const [i, chunk] of chunks.entries()) {
      const part = { ...id, chunk: i + 1, of: chunks.length, chars: chunk.length, bytes: Buffer.byteLength(chunk) };
      if (this.cfg.dryRun) {
        log('say-dry', { ...part, text: chunk.slice(0, 160) });
        continue;
      }
      let accepted = false;
      const t0 = Date.now();
      const record = (phase, fields) => {
        const data = { ...part, phase, accepted, ms: Date.now() - t0, ...fields };
        log(prefix + phase, data);
        status({ lastSay: { ...data, ts: new Date().toISOString(), chunks: chunks.length, text: item.text.slice(0, 80) } });
      };
      try {
        const gw = await checkGateway(this.cfg.gatewayHealthUrl, this.cfg.gatewayCheckMs);
        status({ gatewayOk: gw.ok });
        if (!gw.ok) throw new Error('voice gateway unreachable: ' + gw.error);
        const evidence = await sayAndWait(this.device, chunk, {
          retries: this.cfg.retries,
          onAccepted: () => {
            accepted = true;
            record('say', { mcp: 'true', text: chunk.slice(0, 160) });
          },
        });
        confirmed++;
        record('output-observed', { ok: true, ...evidence });
      } catch (err) {
        record('say-fail', { ok: false, error: String(err?.message ?? err) });
        break;
      }
    }
    const ok = !!chunks.length && confirmed === chunks.length;
    log(prefix + 'mirrored', { ...id, chars: item.text.length, chunks: chunks.length, confirmed,
      ok, dryRun: !!this.cfg.dryRun, totalMs: Date.now() - startedAt });
    return ok || this.cfg.dryRun;
  }

  start() {
    log('start', { cooDataDir: this.cfg.cooDataDir, device: this.cfg.deviceMcpUrl, dryRun: !!this.cfg.dryRun, skipHistory: !!this.cfg.skipHistory, pollMs: this.cfg.pollMs });
    saveStatus({ startedAt: new Date().toISOString(), device: this.cfg.deviceMcpUrl, dryRun: !!this.cfg.dryRun });
    this.timer = setInterval(() => { try { this.poll(); } catch (e) { log('poll-error', { error: e.message }); } }, this.cfg.pollMs);
    this.poll();
    // 启动时探测设备（不出声），只记日志
    this.device.listTools().then(t => {
      log('device-ok', { tools: t.length, hasSay: t.some(x => x.name === 'self.audio_speaker.say') });
      saveStatus({ deviceOk: true, deviceTools: t.length });
    }).catch(e => { log('device-warn', { error: e.message }); saveStatus({ deviceOk: false, deviceError: e.message }); });
    checkGateway(this.cfg.gatewayHealthUrl, this.cfg.gatewayCheckMs).then(g => {
      log(g.ok ? 'gateway-ok' : 'gateway-warn', { url: this.cfg.gatewayHealthUrl, ok: g.ok, error: g.error });
      saveStatus({ gatewayOk: g.ok });
    });
  }
  stop() { this.stopped = true; clearInterval(this.timer); }
}

// ---------------------------------------------------------------- CLI
async function selftest() {
  const assert = (cond, msg) => { if (!cond) throw new Error('selftest failed: ' + msg); };
  const p1 = petSayFromEntry({ run: 'r-20261221-163836-9834', seq: 4, tool: 'pet_say', mod: 'desktop-pet', call: 'c1', args: { script: '<happy>你好呀，【smile】我是 Coo' } });
  assert(p1 && p1.text === '你好呀，我是 Coo', 'speechText 清理标记');
  assert(!petSayFromEntry({ run: 'r-20261221-163836-9834', seq: 5, tool: 'pet_say', failed: true, args: { script: 'x' } }), 'failed 跳过');
  assert(!petSayFromEntry({ run: 'r-20261221-163836-9834', seq: 6, tool: 'pet_ask', args: { script: 'x' } }), '非 pet_say 跳过');
  const chunks = splitText('第一句话。'.repeat(100), 300);
  assert(chunks.length > 1 && chunks.every(c => c.length <= 300 && c.length > 0), 'splitText ≤300');
  const s = splitText('a'.repeat(305) + '中文', 300);
  assert(s.every(c => c.length <= 300), 'splitText 硬切');
  // 2026-12-23：固件按 UTF-8 字节限 300（不是字符）；中文长句每段也必须 ≤300 B，且不丢字。
  const zh = '长句子。'.repeat(80);
  const z = splitText(zh, 300, 300);
  assert(z.length > 1 && z.every(c => c.length <= 300 && Buffer.byteLength(c, 'utf8') <= 300), 'splitText 中文字节≤300');
  assert(z.join('').replace(/\s+/g, '') === zh.replace(/\s+/g, ''), 'splitText 中文不丢字');
  const mixed = ('abc 123 测试，混合。\n').repeat(60);
  const m = splitText(mixed, 300, 300);
  assert(m.every(c => Buffer.byteLength(c, 'utf8') <= 300 && c.length <= 300 && c.length > 0), 'splitText 混合字节≤300');
  const oldFailures = [135, 150, 159, 177, 190, 257].map(n => '测试句子，中文内容。'.repeat(Math.ceil(n / 10)).slice(0, n));
  for (const text of oldFailures) {
    const parts = splitText(text, 300, 300);
    assert(parts.every(c => Buffer.byteLength(c, 'utf8') <= 300 && c.length <= 300), '旧失败长度分段均 ≤300B');
  }
  const mcp = new DeviceMcp(cfg.deviceMcpUrl, cfg.deviceTimeoutMs);
  const tools = await mcp.listTools();
  assert(tools.some(t => t.name === 'self.audio_speaker.say'), '设备有 self.audio_speaker.say');
  for (const name of ['self.arm.get_resources', 'self.arm.get_interaction']) {
    assert(tools.some(t => t.name === name), '设备有 ' + name);
    const reply = await mcp.callTool(name, {});
    const value = JSON.parse(reply.text);
    assert(!reply.isError && [0, 1].includes(value?.active), name + ' active');
    if (name.endsWith('get_resources')) assert(Number.isInteger(value.round), '轮次');
    else assert(Number.isInteger(value.state) && Number.isInteger(value.age), '动作状态和语音帧时间');
  }
  console.log(`selftest ok: parser/split 通过；设备 tools=${tools.length}，含 self.audio_speaker.say`);
}

async function main() {
  const args = process.argv.slice(2);
  if (args.includes('--selftest')) { await selftest(); return; }
  if (args.includes('--status')) {
    console.log(JSON.stringify({ currentRun: currentRun(cfg.cooDataDir), config: cfg, status: existsSync(join(BASE, cfg.statusFile)) ? JSON.parse(readFileSync(join(BASE, cfg.statusFile), 'utf8')) : null }, null, 2));
    return;
  }
  if (args.includes('--say')) {
    const text = args[args.indexOf('--say') + 1];
    if (!text) { console.error('用法: node bridge.mjs --say "文本"'); process.exit(2); }
    if (!await new Bridge(cfg).mirror({ text }, true)) process.exitCode = 1;
    return;
  }
  const bridge = new Bridge(cfg);
  process.on('SIGINT', () => { log('stop', { signal: 'SIGINT' }); bridge.stop(); process.exit(0); });
  process.on('SIGTERM', () => { log('stop', { signal: 'SIGTERM' }); bridge.stop(); process.exit(0); });
  bridge.start();
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(e => { console.error('[fatal] ' + (e?.stack || e)); process.exit(1); });
}
