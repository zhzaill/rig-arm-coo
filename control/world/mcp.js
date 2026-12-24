// Two distinct transports. Only the fixed cloud origin may receive cloud credentials.
export const DEFAULT_MCP_URL = 'https://mcp-xl.xgorobot.com/mcp';
export const DEFAULT_DEVICE_ID = 'DC:00:00:00:00:01';
export const DEFAULT_SECRET = 'RIG_ARM_MCP_TOKEN';

function localName(deviceId) {
  if (!/^([\da-f]{2}:){5}[\da-f]{2}$/i.test(deviceId)) throw new Error('设备 MAC 格式错误');
  return 'rig-arm-' + deviceId.replaceAll(':', '').slice(-4).toLowerCase();
}

function checkLocalUrl(url, deviceId) {
  const u = new URL(url);
  const local = u.hostname === localName(deviceId) + '.local' ||
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)\d+(\.\d+){1,2}$/.test(u.hostname);
  if (!local || url !== 'http://' + u.hostname + '/mcp')
    throw new Error('本地 MCP 仅允许该机械臂的 .local 名或内网 IPv4，端口 80 /mcp');
}

export function parseMcpResponse(text, wantId) {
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

function checkTool(tools, { name, args }) {
  const matches = tools.filter(t => t?.name === name);
  const schema = matches[0]?.inputSchema;
  if (matches.length !== 1 || schema?.type !== 'object' ||
      matches[0].annotations?.audience?.includes('user') ||
      (schema.required || []).some(k => !Object.hasOwn(args, k)))
    throw new Error('本地工具缺失或声明不兼容：' + name);
  for (const [k, v] of Object.entries(args)) {
    const p = schema.properties?.[k];
    if (p?.type === 'string') {
      if (typeof v !== 'string' || !v.length || (Number.isInteger(p.maxLength) && v.length > p.maxLength))
        throw new Error('本地工具参数不兼容：' + k);
      continue;
    }
    if (p?.type === 'boolean') {
      if (typeof v !== 'boolean') throw new Error('本地工具参数不兼容：' + k);
      continue;
    }
    if (p?.type !== 'integer' || !Number.isInteger(v) || !Number.isInteger(p.minimum) ||
        !Number.isInteger(p.maximum) || v < p.minimum || v > p.maximum ||
        (p.enum && !p.enum.includes(v))) throw new Error('本地工具参数不兼容：' + k);
  }
}

export class McpClient {
  constructor({ url, deviceId, token, timeoutMs = 30000, fetchImpl = fetch, mode = 'cloud', signal }) {
    this.url = url;
    this.deviceId = deviceId;
    this.mode = mode;
    if (mode === 'rig_local') {
      checkLocalUrl(url, deviceId);
    } else if (mode !== 'cloud' || url !== DEFAULT_MCP_URL || !token) {
      throw new Error('云 MCP 地址或密钥无效，不发送凭据');
    } else {
      this.token = token;
    }
    this.timeoutMs = timeoutMs;
    this.signal = signal;
    this.fetchImpl = fetchImpl;
    this.seq = 0;
  }

  async rpc(method, params, notification = false) {
    const id = notification ? undefined : ++this.seq;
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    if (this.mode === 'cloud') {
      headers.Authorization = 'Bearer ' + this.token;
      headers['X-Device-Id'] = this.deviceId;
    }
    try {
      this.signal?.throwIfAborted();
      const timeout = AbortSignal.timeout(this.timeoutMs);
      const res = await this.fetchImpl(this.url, {
        method: 'POST', headers, redirect: 'error', signal: this.signal ? AbortSignal.any([this.signal, timeout]) : timeout,
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
      });
      if (!res.ok) throw new Error('MCP HTTP ' + res.status);
      if (notification) {
        if (res.status !== 202) throw new Error('MCP 初始化通知未受理');
        return;
      }
      const msg = parseMcpResponse(await res.text(), id);
      if (!msg || msg.error || !msg.result || typeof msg.result !== 'object')
        throw new Error('MCP 回执缺失、错误或编号不符');
      return msg.result;
    } catch (e) {
      this.signal?.throwIfAborted();
      if (e.name === 'TimeoutError' || e.name === 'AbortError') throw new Error('MCP 超时，结果未知');
      throw e;
    }
  }

  async preflight(steps) {
    if (this.mode !== 'rig_local') return;
    const protocolVersion = '2025-06-18';
    const hello = await this.rpc('initialize', { protocolVersion, capabilities: {},
      clientInfo: { name: 'rig-arm-world', version: '0.1.0' } });
    if (hello.protocolVersion !== protocolVersion || hello.serverInfo?.name !== localName(this.deviceId) ||
        !hello.capabilities?.tools) throw new Error('本地 MCP 设备名或协议不符');
    await this.rpc('notifications/initialized', {}, true);
    const { tools } = await this.rpc('tools/list', {});
    if (!Array.isArray(tools) || !tools.length) throw new Error('本地 MCP 工具表为空');
    // Validate the entire request before sending the first relative movement.
    for (const step of steps) checkTool(tools, step);
    this.localTools = tools;
  }

  async callTool(name, args) {
    // Dynamic steps (camera tickets and absolute yaw) share one handshake,
    // but their actual arguments must still be checked against this device.
    if (this.localTools) checkTool(this.localTools, { name, args });
    const result = await this.rpc('tools/call', { name, arguments: args || {} });
    const text = Array.isArray(result.content) && result.content
      .filter(c => c?.type === 'text' && typeof c.text === 'string').map(c => c.text).join('\n').trim();
    if (!text) throw new Error('设备未提供文字回执');
    const failed = !!result.isError || /设备返回错误|unauthorized|^error:|^false$|无法进入示教|无法退出示教|^示教模式未处于|^当前未处于示教/im.test(text);
    return { text, failed };
  }
}

export function makeClient(ctx, cfg, fetchImpl, signal) {
  const mode = cfg.mcpMode ?? 'cloud';
  const url = cfg.mcpUrl || DEFAULT_MCP_URL;
  let token;
  if (mode === 'cloud' && url === DEFAULT_MCP_URL) {
    const name = cfg.tokenSecret || DEFAULT_SECRET;
    token = ctx.secret?.(name);
    if (!token) throw new Error('缺少密钥 ' + name);
  }
  const timeoutMs = Number.isSafeInteger(cfg.requestTimeoutMs) && cfg.requestTimeoutMs > 0 ? cfg.requestTimeoutMs : 30000;
  return new McpClient({ mode, url, token, deviceId: cfg.deviceId || DEFAULT_DEVICE_ID, timeoutMs, fetchImpl, signal });
}
