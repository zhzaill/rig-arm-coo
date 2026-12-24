#!/usr/bin/env node
// RIG-Arm <-> Coo bridge.
//
// Two WebSocket links:
//   1. 小陆同学 MCP 接入点 (wss://mcp.xgorobot.com/mcp_endpoint/mcp/?token=...):
//      the RIG-Arm cloud agent is the MCP *client*; we are the MCP *server*.
//      Secret comes from Coo's .env: RIG_MCP_ENDPOINT (never log it).
//   2. Coo remote-world gateway (ws://127.0.0.1:17901, config worlds.remote):
//      we push `remote.rig_arm.*` events so Coo's model receives the message
//      and answers (pet_say etc.).
//
// Tools exposed to the RIG-Arm agent:
//   coo_notify {message}  relay a message to Coo and let her reply
//   coo_say    {text}     ask Coo to say the given text verbatim
//   coo_status {}         check Coo API / remote link / RIG link state
//   coo_ask    {message}  ask the real Coo via device/llm-api (loopback) and return her reply text
//
// Run: node bridge.mjs   (or run_bridge.bat)
// Node >= 22 (global WebSocket/fetch). No npm dependencies.

import { readFileSync, appendFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const COO_ROOT = process.env.COO_ROOT || join(HERE, '..', '..', '.coo');
const COMPANION_DIR = join(COO_ROOT, 'data', 'home', 'companion');
const ENV_FILE = join(COMPANION_DIR, '.env');
const CONFIG_FILE = join(COMPANION_DIR, 'config.json');
const LOG_FILE = process.env.RIG_MCP_BRIDGE_LOG || join(HERE, 'bridge.log');

function log(...parts) {
  const line = `${new Date().toISOString()} ${parts.join(' ')}`;
  try { appendFileSync(LOG_FILE, line + '\n'); } catch { /* ignore */ }
  console.log(line);
}

function readSecret(name) {
  if (process.env[name]) return process.env[name];
  try {
    const m = new RegExp(`^[ \\t]*${name}[ \\t]*=[ \\t]*(\\S+)`, 'm').exec(readFileSync(ENV_FILE, 'utf8'));
    return m ? m[1] : '';
  } catch { return ''; }
}

function readJson(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return null; }
}

export const TOOLS = [
  {
    name: 'coo_notify',
    description: '把一句话转达给本机的桌面伙伴 Coo（Cortico/Coopanion），Coo 会收到事件并用自己的声音/气泡回应。' +
      '用于用户让卡卡给 Coo 带话、打招呼、告知事情、转达问题时。只转达文字，不操作电脑、不控制机械臂。',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: '要转达给 Coo 的话，建议 200 字以内', maxLength: 500 },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
  {
    name: 'coo_say',
    description: '让本机桌面伙伴 Coo 用她的声音/气泡原样说出指定的一句话（例如替卡卡传话）。只传话，不操作电脑。',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: '要 Coo 原样说出的内容，建议 100 字以内', maxLength: 200 },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'coo_status',
    description: '查看桌面伙伴 Coo 是否在线：Coo 本地 API 是否可达、事件通道是否已连接、MCP 接入点是否已连接。',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'coo_ask',
    description: '把用户对卡卡（RIG-Arm）说的话交给 Coo 本人（本机 Coopanion），等 Coo 回答后返回她的原话。' +
      '当用户对卡卡说话、提问、聊天时优先调用本工具，把用户的话放进 message；拿到返回的 text 后原样说出，不要自己编回答或改写成客服腔。只做文字问答，不操作设备。',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: '用户对卡卡说的话（1–1000 字）', maxLength: 1000 },
      },
      required: ['message'],
      additionalProperties: false,
    },
  },
];

const textResult = (text, isError = false) => ({ content: [{ type: 'text', text }], isError });

/** Ask the real Coo through the local Coo LLM API (device/llm-api, loopback). */
export async function askCoo(message, opts = {}) {
  const key = opts.key !== undefined ? opts.key : readSecret('RIG_ARM_LLM_KEY');
  const port = opts.port || Number(process.env.COO_LLM_PORT || 18090);
  const res = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(key ? { Authorization: 'Bearer ' + key } : {}) },
    body: JSON.stringify({ model: 'coo', stream: false, messages: [{ role: 'user', content: message }] }),
    signal: AbortSignal.timeout(opts.timeoutMs || 30000),
  });
  const raw = await res.text();
  if (!res.ok) throw new Error(`voice api HTTP ${res.status}: ${raw.slice(0, 120)}`);
  let json;
  try { json = JSON.parse(raw); } catch { throw new Error('voice api returned invalid JSON'); }
  const answer = json?.choices?.[0]?.message?.content;
  if (typeof answer !== 'string' || !answer.trim()) throw new Error('voice api returned no answer');
  return answer.trim();
}

/** Minimal MCP server (JSON-RPC 2.0 over any transport) for unit tests and the bridge. */
export class McpServer {
  constructor({ pushEvent, status, askCoo: ask, logger = () => {} }) {
    this.pushEvent = pushEvent; // async (type, text, meta) => cursor
    this.status = status;       // async () => object
    this.askCoo = ask;          // async (message) => Coo's reply text
    this.log = logger;
  }

  /** Returns an array of reply objects (possibly empty) for one incoming frame. */
  async handle(raw) {
    let parsed;
    try { parsed = JSON.parse(raw); } catch { return []; }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const replies = [];
    for (const m of messages) {
      if (!m || typeof m !== 'object' || m.jsonrpc !== '2.0' || typeof m.method !== 'string') continue;
      const hasId = Object.prototype.hasOwnProperty.call(m, 'id') && m.id !== null && m.id !== undefined;
      const method = m.method;
      if (!hasId) { // notification: initialized / cancelled / ... — no reply
        continue;
      }
      const id = m.id;
      try {
        if (method === 'initialize') {
          const pv = m.params && typeof m.params.protocolVersion === 'string' ? m.params.protocolVersion : '2025-03-26';
          replies.push({ jsonrpc: '2.0', id, result: {
            protocolVersion: pv,
            capabilities: { tools: {} },
            serverInfo: { name: 'coo-bridge', version: '0.1.0' },
          } });
        } else if (method === 'ping') {
          replies.push({ jsonrpc: '2.0', id, result: {} });
        } else if (method === 'tools/list') {
          replies.push({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        } else if (method === 'tools/call') {
          const name = m.params?.name;
          const args = (m.params && typeof m.params.arguments === 'object' && m.params.arguments) || {};
          this.log(`tools/call ${name}`);
          if (name === 'coo_notify') {
            const message = typeof args.message === 'string' ? args.message.trim() : '';
            if (!message || message.length > 500) {
              replies.push({ jsonrpc: '2.0', id, result: textResult('message 需为 1–500 字的字符串。', true) });
            } else {
              const cursor = await this.pushEvent(
                'remote.rig_arm.notify',
                `【来自卡卡（RIG-Arm）的消息】${message}\n请用 pet_say 用一句简短自然的话回应；不要操作电脑或设备。`,
                { from: 'rig-arm', kind: 'notify' },
              );
              replies.push({ jsonrpc: '2.0', id, result: textResult(`已转达给 Coo（事件游标 ${cursor}）。`) });
            }
          } else if (name === 'coo_say') {
            const text = typeof args.text === 'string' ? args.text.trim() : '';
            if (!text || text.length > 200) {
              replies.push({ jsonrpc: '2.0', id, result: textResult('text 需为 1–200 字的字符串。', true) });
            } else {
              const cursor = await this.pushEvent(
                'remote.rig_arm.say',
                `【来自卡卡（RIG-Arm）的传话】请用 pet_say 原样说出下面这句话，不要改动或补充：\n「${text}」`,
                { from: 'rig-arm', kind: 'say' },
              );
              replies.push({ jsonrpc: '2.0', id, result: textResult(`已请 Coo 说出（事件游标 ${cursor}）。`) });
            }
          } else if (name === 'coo_status') {
            let st;
            try { st = await this.status(); } catch (e) { st = { error: String(e && e.message || e) }; }
            replies.push({ jsonrpc: '2.0', id, result: textResult(JSON.stringify(st)) });
          } else if (name === 'coo_ask') {
            const message = typeof args.message === 'string' ? args.message.trim() : '';
            if (!message || message.length > 1000) {
              replies.push({ jsonrpc: '2.0', id, result: textResult('message 需为 1–1000 字的字符串。', true) });
            } else if (typeof this.askCoo !== 'function') {
              replies.push({ jsonrpc: '2.0', id, result: textResult('coo_ask 未配置（本机语音接口未接通）。', true) });
            } else {
              const answer = await this.askCoo(message);
              replies.push({ jsonrpc: '2.0', id, result: textResult(answer) });
            }
          } else {
            replies.push({ jsonrpc: '2.0', id, result: textResult(`未知工具: ${String(name)}`, true) });
          }
        } else {
          replies.push({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
        }
      } catch (e) {
        const msg = String((e && e.message) || e);
        this.log(`error in ${method}: ${msg}`);
        replies.push({ jsonrpc: '2.0', id, result: textResult(`桥接执行失败: ${msg}`, true) });
      }
    }
    return replies;
  }
}

/** Coo remote-world gateway client (push events into Coo). */
export class CooRemote {
  constructor({ cfg, logger = () => {} }) {
    this.cfg = cfg || {};
    this.log = logger;
    this.ws = null;
    this.connected = false;
    this.readyWaiters = [];
    this.pending = new Map();
    this.seq = 0;
    this.closedByUs = false;
  }

  pickClient() {
    const clients = Array.isArray(this.cfg.clients) ? this.cfg.clients : [];
    const wanted = process.env.RIG_COO_CLIENT_ID;
    const hasPush = (c) => Array.isArray(c.scopes) && c.scopes.includes('event.push');
    return (wanted && clients.find((c) => c.clientId === wanted && hasPush(c))) || clients.find(hasPush) || null;
  }

  url() {
    const bind = this.cfg.bind || '127.0.0.1';
    const port = this.cfg.port || 17901;
    return `ws://${bind}:${port}`;
  }

  start() {
    if (this.cfg.enabled === false) { this.log('coo remote world disabled in config; not connecting'); return; }
    this.closedByUs = false;
    this.connectLoop();
  }

  async connectLoop() {
    while (!this.closedByUs) {
      try {
        await this.connectOnce();
      } catch (e) {
        this.log('coo remote link error:', String((e && e.message) || e));
      }
      this.connected = false;
      this.readyWaiters.forEach((w) => w.reject(new Error('coo remote link closed')));
      this.readyWaiters = [];
      for (const p of this.pending.values()) p.reject(new Error('coo remote link closed'));
      this.pending.clear();
      if (this.closedByUs) break;
      await new Promise((r) => setTimeout(r, 3000));
    }
  }

  connectOnce() {
    return new Promise((resolve) => {
      const client = this.pickClient();
      if (!client) { this.log('no Coo remote client with event.push scope'); setTimeout(resolve, 5000); return; }
      let ws;
      try { ws = new WebSocket(this.url()); } catch (e) { this.log('coo ws create failed:', String(e.message || e)); setTimeout(resolve, 3000); return; }
      this.ws = ws;
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ type: 'hello', protocol: 1, clientId: client.clientId, token: client.token, label: 'rig-mcp-bridge' }));
      });
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data !== 'string') return;
        let m; try { m = JSON.parse(ev.data); } catch { return; }
        if (m.type === 'welcome') {
          this.connected = true;
          this.log(`coo remote link connected (client ${client.clientId}, scopes ${(m.scopes || []).join(',')})`);
          this.readyWaiters.forEach((w) => w.resolve());
          this.readyWaiters = [];
        } else if (m.type === 'ack' && this.pending.has(m.id)) {
          const p = this.pending.get(m.id);
          this.pending.delete(m.id);
          p.resolve(m);
        } else if (m.type === 'ping') {
          // remote-world heartbeat: must answer pong or the gateway drops us (~2 missed pings)
          try { ws.send(JSON.stringify({ type: 'pong', id: m.id })); } catch { /* ignore */ }
        } else if (m.type === 'error') {
          this.log('coo remote error:', m.code || '', String(m.message || '').slice(0, 120));
        }
      });
      ws.addEventListener('close', () => { this.connected = false; resolve(); });
      ws.addEventListener('error', () => { /* close follows */ });
    });
  }

  waitReady(timeoutMs = 5000) {
    if (this.connected) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const w = { resolve: () => { clearTimeout(t); resolve(); }, reject: (e) => { clearTimeout(t); reject(e); } };
      const t = setTimeout(() => { this.readyWaiters = this.readyWaiters.filter((x) => x !== w); reject(new Error('coo remote link not ready')); }, timeoutMs);
      this.readyWaiters.push(w);
    });
  }

  async pushEvent(type, text, meta) {
    await this.waitReady();
    const id = `b${++this.seq}`;
    const prefix = this.cfg.eventPrefix || 'remote.';
    if (!type.startsWith(prefix)) throw new Error(`event type must start with ${prefix}`);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('push_event ack timeout')); }, 5000);
      this.pending.set(id, {
        resolve: (ack) => { clearTimeout(timer); ack.ok ? resolve(ack.cursor) : reject(new Error(`push_event failed: ${ack.code || ''} ${ack.error || ''}`.trim())); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      try {
        this.ws.send(JSON.stringify({ type: 'push_event', id, event: { type, text, meta } }));
      } catch (e) {
        clearTimeout(timer); this.pending.delete(id); reject(e);
      }
    });
  }
}

export function loadCooConfig() {
  return readJson(CONFIG_FILE) || {};
}

export async function cooStatus(remote) {
  let api = 'offline';
  try {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 2000);
    const r = await fetch('http://127.0.0.1:17788/api/worlds', { signal: ctrl.signal });
    clearTimeout(t);
    api = r.ok ? 'online' : `http_${r.status}`;
  } catch { api = 'offline'; }
  return { cooApi: api, cooRemoteEventLink: remote && remote.connected ? 'connected' : 'disconnected', bridge: 'coo-bridge 0.1.0' };
}

function connectRigLink(endpoint, server) {
  let ws = null;
  let closedByUs = false;
  const connect = () => {
    if (closedByUs) return;
    try { ws = new WebSocket(endpoint); } catch (e) { log('rig link create failed:', String(e.message || e)); setTimeout(connect, 5000); return; }
    ws.addEventListener('open', () => log('rig MCP endpoint connected (waiting for server-initiated requests)'));
    ws.addEventListener('message', async (ev) => {
      if (typeof ev.data !== 'string') return;
      let method = '';
      try { const p = JSON.parse(ev.data); const m = Array.isArray(p) ? p[0] : p; method = m && m.method || ''; } catch { /* ignore */ }
      if (method) log(`rig -> bridge: ${method}`);
      const replies = await server.handle(ev.data);
      for (const r of replies) {
        try { ws.send(JSON.stringify(r)); } catch (e) { log('rig send failed:', String(e.message || e)); }
      }
    });
    ws.addEventListener('close', (ev) => {
      log(`rig MCP endpoint closed (${ev.code})`);
      if (!closedByUs) setTimeout(connect, 3000);
    });
    ws.addEventListener('error', () => { /* close follows */ });
  };
  connect();
  return () => { closedByUs = true; try { ws && ws.close(); } catch { /* ignore */ } };
}

async function main() {
  mkdirSync(dirname(LOG_FILE), { recursive: true });
  const endpoint = readSecret('RIG_MCP_ENDPOINT');
  if (!endpoint) { log('RIG_MCP_ENDPOINT missing in Coo .env'); process.exit(1); }
  if (!/^wss?:\/\//.test(endpoint)) { log('RIG_MCP_ENDPOINT is not a ws(s) URL'); process.exit(1); }
  log('bridge starting (node', process.version + ')');

  const cfg = loadCooConfig();
  const remoteCfg = (cfg.worlds && cfg.worlds.remote) || {};
  const remote = new CooRemote({ cfg: remoteCfg, logger: log });
  remote.start();

  const server = new McpServer({
    pushEvent: (type, text, meta) => remote.pushEvent(type, text, meta),
    status: () => cooStatus(remote),
    askCoo: (message) => askCoo(message),
    logger: log,
  });
  const stopRig = connectRigLink(endpoint, server);

  const shutdown = () => {
    log('bridge stopping');
    stopRig();
    try { remote.ws && remote.ws.close(); } catch { /* ignore */ }
    setTimeout(() => process.exit(0), 200);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => { log('fatal:', String((e && e.stack) || e)); process.exit(1); });
}
