import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { once } from 'node:events';
import { randomBytes } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  createVoiceServer, encodeWsFrame, WsFrameParser, wsAcceptKey, wavToPcm16Mono, createPcm16StreamResampler, KernelClient,
} from './server.mjs';

// ── helpers ──────────────────────────────────────────────────────────

function makeWav({ sampleRate = 16000, channels = 1, samples }) {
  const dataSize = samples.length * 2;
  const b = Buffer.alloc(44 + dataSize);
  b.write('RIFF', 0); b.writeUInt32LE(36 + dataSize, 4); b.write('WAVE', 8); b.write('fmt ', 12);
  b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(sampleRate, 24); b.writeUInt32LE(sampleRate * channels * 2, 28);
  b.writeUInt16LE(channels * 2, 32); b.writeUInt16LE(16, 34);
  b.write('data', 36); b.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < samples.length; i++) b.writeInt16LE(samples[i], 44 + i * 2);
  return b;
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
  const events = [];
  const logs = [];
  const remote = options.remote || {
    connected: true, scopes: ['event.push'],
    async pushEvent(e) { events.push(e); return { cursor: events.length }; },
  };
  const server = createVoiceServer({ remote, logger: l => logs.push(l), ...options.server });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (path, body, headers = {}) => fetch(base + path, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
  return { server, base, post, events, logs, port: server.address().port };
}

async function startTts(t, respond) {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      requests.push({ method: req.method, url: req.url, headers: req.headers, body });
      await respond(req, res, body, requests);
    } catch (e) {
      try { res.writeHead(500); res.end(String(e)); } catch {}
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections?.(); });
  return { url: 'http://127.0.0.1:' + server.address().port + '/v1/audio/speech', requests };
}

async function fakeAsr(t, onMessage) {
  const connections = [];
  const server = http.createServer();
  server.on('upgrade', (req, socket) => {
    const accept = wsAcceptKey(req.headers['sec-websocket-key']);
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n' +
      'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    const conn = { headers: req.headers, socket, messages: [], bytes: 0, closed: false };
    connections.push(conn);
    const parser = new WsFrameParser();
    conn.send = obj => { if (!socket.destroyed) socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(obj)))); };
    socket.on('data', chunk => {
      let frames;
      try { frames = parser.push(chunk); } catch { socket.destroy(); return; }
      for (const f of frames) {
        if (f.opcode === 0x1) {
          let m; try { m = JSON.parse(f.payload.toString('utf8')); } catch { continue; }
          conn.messages.push(m);
          try { onMessage?.(conn, m); } catch {}
        } else if (f.opcode === 0x2) conn.bytes += f.payload.length;
        else if (f.opcode === 0x8) { try { socket.end(encodeWsFrame(0x8, f.payload)); } catch {} }
        else if (f.opcode === 0x9) socket.write(encodeWsFrame(0xA, f.payload));
      }
    });
    socket.on('close', () => { conn.closed = true; });
    socket.on('error', () => { conn.closed = true; });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    for (const c of connections) { try { c.socket.destroy(); } catch {} }
    server.close(); server.closeAllConnections?.();
  });
  return { url: 'ws://127.0.0.1:' + server.address().port + '/asr', connections };
}

function wsOpen(url, headers) {
  return new Promise((resolve, reject) => {
    const ws = headers ? new WebSocket(url, { headers }) : new WebSocket(url);
    ws.binaryType = 'arraybuffer';
    const msgs = [];
    const closed = new Promise(r => ws.addEventListener('close', e => r(e)));
    ws.addEventListener('message', ev => {
      if (typeof ev.data === 'string') {
        try { msgs.push(JSON.parse(ev.data)); } catch { msgs.push(ev.data); }
      }
    });
    ws.addEventListener('open', () => resolve({ ws, msgs, closed }));
    setTimeout(() => { if (ws.readyState === 0) reject(new Error('ws open timeout')); }, 3000).unref?.();
  });
}

async function waitFor(fn, message = 'timeout', ms = 3000) {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > ms) throw new Error(message);
    await delay(10);
  }
}

function rawUpgrade(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let data = '';
    const timer = setTimeout(() => { socket.destroy(); reject(new Error('raw upgrade timeout')); }, 3000);
    socket.on('connect', () => {
      const lines = ['GET ' + path + ' HTTP/1.1', 'Host: 127.0.0.1:' + port,
        'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
        'Sec-WebSocket-Key: ' + randomBytes(16).toString('base64')];
      for (const [k, v] of Object.entries(headers)) lines.push(k + ': ' + v);
      socket.write(lines.join('\r\n') + '\r\n\r\n');
    });
    socket.on('data', chunk => {
      data += chunk.toString('latin1');
      const end = data.indexOf('\r\n\r\n');
      if (end >= 0) {
        clearTimeout(timer);
        const status = Number(data.slice(0, data.indexOf('\r\n')).split(' ')[1]);
        socket.destroy();
        resolve({ status, head: data.slice(0, end) });
      }
    });
    socket.on('error', e => { clearTimeout(timer); reject(e); });
  });
}

async function rawWsConnect(port, path, headers = {}) {
  const socket = net.connect(port, '127.0.0.1');
  await once(socket, 'connect');
  const key = randomBytes(16).toString('base64');
  socket.write(['GET ' + path + ' HTTP/1.1', 'Host: 127.0.0.1:' + port,
    'Connection: Upgrade', 'Upgrade: websocket', 'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: ' + key, ...Object.entries(headers).map(([k, v]) => k + ': ' + v),
    '', ''].join('\r\n'));
  let head = Buffer.alloc(0);
  while (!head.includes('\r\n\r\n')) {
    const [chunk] = await once(socket, 'data');
    head = Buffer.concat([head, chunk]);
  }
  const idx = head.indexOf('\r\n\r\n');
  const parser = new WsFrameParser();
  const frames = [];
  const waiters = [];
  const push = chunk => {
    for (const f of parser.push(chunk)) {
      frames.push(f);
      for (let i = waiters.length - 1; i >= 0; i--) if (waiters[i]()) waiters.splice(i, 1);
    }
  };
  socket.on('data', push);
  if (head.length > idx + 4) push(head.subarray(idx + 4));
  return {
    socket, frames,
    send: (opcode, payload, opts = {}) => socket.write(encodeWsFrame(opcode, payload, { ...opts, mask: true })),
    waitFrame: (pred, ms = 3000) => new Promise((resolve, reject) => {
      const hit = frames.find(pred);
      if (hit) return resolve(hit);
      const timer = setTimeout(() => reject(new Error('frame timeout')), ms);
      waiters.push(() => {
        const f = frames.find(pred);
        if (!f) return false;
        clearTimeout(timer);
        resolve(f);
        return true;
      });
    }),
  };
}

// ── TTS ──────────────────────────────────────────────────────────────

test('tts: decodes WAV, mixes stereo and resamples to 16 kHz PCM16 LE', async t => {
  const frames = 2400;
  const stereo = new Int16Array(frames * 2);
  for (let i = 0; i < frames; i++) { stereo[i * 2] = 8192; stereo[i * 2 + 1] = 8192; }
  const wav = makeWav({ sampleRate: 24000, channels: 2, samples: stereo });
  const tts = await startTts(t, (req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/wav' });
    res.end(wav);
  });
  const g = await gateway(t, { server: { ttsUrl: tts.url, ttsKey: 'audio-key-xyz', ttsModel: 'tts-1', ttsVoice: 'voice-default' } });
  const res = await g.post('/tts', { text: ' 你好 ', sample_rate: 16000 });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/L16; rate=16000; channels=1');
  assert.match(res.headers.get('transfer-encoding') || '', /chunked/);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  const pcm = Buffer.from(await res.arrayBuffer());
  assert.equal(pcm.length, 1600 * 2);
  for (let i = 0; i < 1600; i++) assert.equal(pcm.readInt16LE(i * 2), 8192);
  assert.equal(tts.requests.length, 1);
  const r = tts.requests[0];
  assert.equal(r.method, 'POST');
  assert.equal(r.url, '/v1/audio/speech');
  assert.equal(r.headers.authorization, 'Bearer audio-key-xyz');
  assert.deepEqual(r.body, { model: 'tts-1', input: '你好', voice: 'voice-default', response_format: 'wav' });
  assert.equal(g.events.length, 0);
});

test('tts: per-request voice, sample_rate override and configured default voice', async t => {
  const wav16 = makeWav({ sampleRate: 16000, channels: 1, samples: new Int16Array(1600).fill(4096) });
  const tts = await startTts(t, (req, res) => { res.writeHead(200); res.end(wav16); });
  const g = await gateway(t, { server: { ttsUrl: tts.url, ttsKey: 'k', ttsVoice: 'env-voice' } });
  const res = await g.post('/tts', { text: 'hi', voice: 'custom', sample_rate: 8000 });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/L16; rate=8000; channels=1');
  const pcm = Buffer.from(await res.arrayBuffer());
  assert.equal(pcm.length, 800 * 2);
  assert.equal(pcm.readInt16LE(0), 4096);
  assert.equal(tts.requests[0].body.voice, 'custom');
  assert.equal(tts.requests[0].body.model, 'tts-1');
  const res2 = await g.post('/tts', { text: 'hi' });
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get('content-type'), 'audio/L16; rate=16000; channels=1');
  assert.equal((await res2.arrayBuffer()).byteLength, 1600 * 2);
  assert.equal(tts.requests[1].body.voice, 'env-voice');
});

test('tts: auth, origin and request boundaries', async t => {
  const key = 'k'.repeat(40);
  let called = 0;
  const tts = await startTts(t, (req, res) => {
    called++;
    res.writeHead(200);
    res.end(makeWav({ sampleRate: 16000, channels: 1, samples: new Int16Array(160).fill(1000) }));
  });
  const g = await gateway(t, { server: { key, ttsUrl: tts.url, ttsKey: 'x' } });
  const auth = { Authorization: 'Bearer ' + key };
  assert.equal((await g.post('/tts', { text: 'a' })).status, 401);
  assert.equal((await g.post('/tts', { text: 'a' }, { Authorization: 'Bearer wrong' })).status, 401);
  assert.equal((await g.post('/tts', { text: 'a' }, { ...auth, origin: 'http://x' })).status, 403);
  const plain = await fetch(g.base + '/tts', {
    method: 'POST', headers: { ...auth, 'Content-Type': 'text/plain' }, body: '{}',
  });
  assert.equal(plain.status, 415);
  assert.equal((await g.post('/tts', 'oops', auth)).status, 400);
  assert.equal((await g.post('/tts', { text: '' }, auth)).status, 400);
  assert.equal((await g.post('/tts', { text: 'x'.repeat(2001) }, auth)).status, 400);
  assert.equal((await g.post('/tts', { text: 'a', voice: 'v'.repeat(65) }, auth)).status, 400);
  assert.equal((await g.post('/tts', { text: 'a', sample_rate: 7999 }, auth)).status, 400);
  assert.equal((await g.post('/tts', { text: 'a', sample_rate: 16000.5 }, auth)).status, 400);
  assert.equal((await g.post('/tts', { text: 'x'.repeat(70000) }, auth)).status, 413);
  assert.equal(called, 0);
  const ok = await g.post('/tts', { text: 'a' }, auth);
  assert.equal(ok.status, 200);
  await ok.arrayBuffer();
  assert.equal(called, 1);
  assert.ok(!JSON.stringify(g.logs).includes(key));
});

test('tts: upstream failures map to JSON errors without leaking details', async t => {
  const good = makeWav({ sampleRate: 16000, channels: 1, samples: new Int16Array(320).fill(2000) });
  let mode = 'ok';
  const tts = await startTts(t, (req, res) => {
    if (mode === 'ok') { res.writeHead(200); res.end(good); }
    else if (mode === 'garbage') { res.writeHead(200); res.end('not a wav'); }
    else if (mode === 'empty') { res.writeHead(200); res.end(makeWav({ sampleRate: 16000, channels: 1, samples: new Int16Array(0) })); }
    else { res.writeHead(Number(mode)); res.end('upstream-secret-body'); }
  });
  const g = await gateway(t, { server: { ttsUrl: tts.url, ttsKey: 'k' } });
  for (const [m, status] of [['500', 503], ['400', 400], ['401', 502], ['429', 429], ['garbage', 502], ['empty', 502]]) {
    mode = m;
    const res = await g.post('/tts', { text: 'hi' });
    assert.equal(res.status, status, m);
    const body = await res.json();
    assert.ok(body.error?.message, 'json error for ' + m);
    assert.ok(!JSON.stringify(body).includes('secret'));
  }
  const deadPort = await freePort();
  const g2 = await gateway(t, { server: { ttsUrl: 'http://127.0.0.1:' + deadPort + '/v1/audio/speech', ttsKey: 'k' } });
  const dead = await g2.post('/tts', { text: 'hi' });
  assert.equal(dead.status, 503);
  assert.match((await dead.json()).error.message, /unavailable/);
});

test('wavToPcm16Mono: linear resampling keeps length and slope', () => {
  const frames = 2400;
  const samples = new Int16Array(frames);
  for (let i = 0; i < frames; i++) samples[i] = Math.round((i / (frames - 1)) * 32767);
  const out = wavToPcm16Mono(makeWav({ sampleRate: 24000, channels: 1, samples }), 16000);
  assert.equal(out.sampleRate, 16000);
  assert.equal(out.frames, 1600);
  assert.equal(out.pcm.length, 3200);
  assert.ok(Math.abs(out.pcm.readInt16LE(0)) <= 20);
  assert.ok(Math.abs(out.pcm.readInt16LE(3198) - 32767) <= 20);
  for (let i = 1; i < 1600; i++) assert.ok(out.pcm.readInt16LE(i * 2) >= out.pcm.readInt16LE((i - 1) * 2));
  assert.throws(() => wavToPcm16Mono(Buffer.from('not wav'), 16000));
});

// ── ASR WebSocket ────────────────────────────────────────────────────

test('asr: websocket handshake requires Bearer key, /asr and no browser origin', async t => {
  const key = 'b'.repeat(40);
  const backend = await fakeAsr(t);
  const g = await gateway(t, { server: { key, asrUrl: backend.url } });
  assert.equal((await rawUpgrade(g.port, '/asr')).status, 401);
  assert.equal((await rawUpgrade(g.port, '/asr', { Authorization: 'Bearer ' + 'x'.repeat(40) })).status, 401);
  assert.equal((await rawUpgrade(g.port, '/asr', { Authorization: 'Bearer ' + key, Origin: 'http://localhost' })).status, 403);
  assert.equal((await rawUpgrade(g.port, '/other', { Authorization: 'Bearer ' + key })).status, 404);
  assert.equal((await rawUpgrade(g.port, '/asr', { Authorization: 'Bearer ' + key, 'Sec-WebSocket-Version': '12' })).status, 400);
  const ok = await rawUpgrade(g.port, '/asr', { Authorization: 'Bearer ' + key });
  assert.equal(ok.status, 101);
  assert.match(ok.head, /Sec-WebSocket-Accept: /i);
  assert.equal(backend.connections.length, 0);
  const anon = await fetch(g.base + '/asr');
  assert.equal(anon.status, 401);
  const http = await fetch(g.base + '/asr', { headers: { Authorization: 'Bearer ' + key } });
  assert.equal(http.status, 426);
});

test('asr: proxies start/audio/stop to backend and forwards ready/partial/final', async t => {
  const key = 'c'.repeat(40);
  const backend = await fakeAsr(t, (conn, m) => {
    if (m.type === 'start') { conn.send({ type: 'ready' }); conn.send({ type: 'partial', text: '你' }); }
    if (m.type === 'stop') { conn.send({ type: 'partial', text: '你好' }); conn.send({ type: 'final', text: '你好世界' }); }
  });
  const g = await gateway(t, { server: { key, asrUrl: backend.url, asrKey: 'asr-secret' } });
  const c = await wsOpen('ws://127.0.0.1:' + g.port + '/asr', { Authorization: 'Bearer ' + key });
  c.ws.send(JSON.stringify({ type: 'start', language: 'zh', sample_rate: 16000, extra: 'drop me' }));
  await waitFor(() => c.msgs.some(m => m.type === 'ready') && c.msgs.some(m => m.type === 'partial'));
  c.ws.send(Buffer.alloc(320, 1));
  c.ws.send(Buffer.alloc(640, 2));
  c.ws.send(JSON.stringify({ type: 'stop' }));
  await waitFor(() => c.msgs.some(m => m.type === 'final'));
  assert.deepEqual(c.msgs, [
    { type: 'ready' }, { type: 'partial', text: '你' },
    { type: 'partial', text: '你好' }, { type: 'final', text: '你好世界' },
  ]);
  const conn = backend.connections[0];
  assert.equal(conn.headers.authorization, 'Bearer asr-secret');
  assert.deepEqual(conn.messages[0], { type: 'start', language: 'zh', sample_rate: 16000 });
  assert.equal(conn.messages[1].type, 'stop');
  assert.equal(conn.bytes, 960);
  // second turn on the same client connection reuses the backend connection
  c.msgs.length = 0;
  c.ws.send(JSON.stringify({ type: 'start', language: 'zh', sample_rate: 16000 }));
  await waitFor(() => c.msgs.some(m => m.type === 'ready'));
  c.ws.send(JSON.stringify({ type: 'stop' }));
  await waitFor(() => c.msgs.some(m => m.type === 'final'));
  assert.equal(backend.connections.length, 1);
  c.ws.close();
  await c.closed;
  await waitFor(() => conn.closed, 'backend socket not closed', 3000);
});

test('asr: concurrent connections stay isolated', async t => {
  const backend = await fakeAsr(t, (conn, m) => {
    if (m.type === 'start') conn.send({ type: 'ready' });
    if (m.type === 'stop') conn.send({ type: 'final', text: 'bytes:' + conn.bytes });
  });
  const g = await gateway(t, { server: { asrUrl: backend.url } });
  const a = await wsOpen('ws://127.0.0.1:' + g.port + '/asr');
  const b = await wsOpen('ws://127.0.0.1:' + g.port + '/asr');
  a.ws.send(JSON.stringify({ type: 'start', language: 'zh', sample_rate: 16000 }));
  b.ws.send(JSON.stringify({ type: 'start', language: 'zh', sample_rate: 16000 }));
  await waitFor(() => a.msgs.some(m => m.type === 'ready') && b.msgs.some(m => m.type === 'ready'));
  a.ws.send(Buffer.alloc(100, 7));
  b.ws.send(Buffer.alloc(300, 7));
  await waitFor(() => backend.connections.length === 2 && backend.connections.every(c => c.bytes > 0));
  a.ws.send(JSON.stringify({ type: 'stop' }));
  await waitFor(() => a.msgs.some(m => m.type === 'final'));
  assert.equal(a.msgs.find(m => m.type === 'final').text, 'bytes:100');
  assert.ok(!b.msgs.some(m => m.type === 'final'));
  b.ws.send(JSON.stringify({ type: 'stop' }));
  await waitFor(() => b.msgs.some(m => m.type === 'final'));
  assert.equal(b.msgs.find(m => m.type === 'final').text, 'bytes:300');
  a.ws.close(); b.ws.close();
  await Promise.all([a.closed, b.closed]);
});

test('asr: backend unavailable or failing sends error and closes without crashing', async t => {
  const deadPort = await freePort();
  const g = await gateway(t, { server: { asrUrl: 'ws://127.0.0.1:' + deadPort + '/asr', asrConnectTimeoutMs: 800 } });
  const c = await wsOpen('ws://127.0.0.1:' + g.port + '/asr');
  c.ws.send(JSON.stringify({ type: 'start', language: 'zh', sample_rate: 16000 }));
  await waitFor(() => c.msgs.some(m => m.type === 'error'));
  assert.match(c.msgs.find(m => m.type === 'error').message, /unavailable|timeout|closed/);
  const ev = await c.closed;
  assert.ok(ev.code >= 1000);
  assert.equal((await fetch(g.base + '/health')).status, 200);

  const backend = await fakeAsr(t, (conn, m) => { if (m.type === 'start') conn.send({ type: 'error', message: 'asr failed' }); });
  const g2 = await gateway(t, { server: { asrUrl: backend.url } });
  const c2 = await wsOpen('ws://127.0.0.1:' + g2.port + '/asr');
  c2.ws.send(JSON.stringify({ type: 'start' }));
  await waitFor(() => c2.msgs.some(m => m.type === 'error'));
  assert.deepEqual(c2.msgs[0], { type: 'error', message: 'asr failed' });
  await c2.closed;

  let kill = null;
  const backend2 = await fakeAsr(t, (conn, m) => {
    if (m.type === 'start') { conn.send({ type: 'ready' }); kill = () => conn.socket.destroy(); }
  });
  const g3 = await gateway(t, { server: { asrUrl: backend2.url } });
  const c3 = await wsOpen('ws://127.0.0.1:' + g3.port + '/asr');
  c3.ws.send(JSON.stringify({ type: 'start' }));
  await waitFor(() => c3.msgs.some(m => m.type === 'ready'));
  kill();
  await waitFor(() => c3.msgs.some(m => m.type === 'error'));
  await c3.closed;
});

test('asr: malformed messages and audio before start close only that connection', async t => {
  const backend = await fakeAsr(t, (conn, m) => { if (m.type === 'start') conn.send({ type: 'ready' }); });
  const g = await gateway(t, { server: { asrUrl: backend.url } });
  const bad = [
    { send: ws => ws.send(Buffer.alloc(320, 0)), re: /before start/ },
    { send: ws => ws.send('not json'), re: /invalid JSON/ },
    { send: ws => ws.send(JSON.stringify({ type: 'start', sample_rate: 100 })), re: /invalid sample_rate/ },
    { send: ws => ws.send(JSON.stringify({ type: 'wat' })), re: /unknown message type/ },
  ];
  for (const { send, re } of bad) {
    const c = await wsOpen('ws://127.0.0.1:' + g.port + '/asr');
    send(c.ws);
    await waitFor(() => c.msgs.some(m => m.type === 'error'));
    assert.match(c.msgs.find(m => m.type === 'error').message, re);
    await c.closed;
  }
  assert.equal(backend.connections.length, 0);
  const good = await wsOpen('ws://127.0.0.1:' + g.port + '/asr');
  good.ws.send(JSON.stringify({ type: 'start', language: 'zh', sample_rate: 16000 }));
  await waitFor(() => good.msgs.some(m => m.type === 'ready'));
  good.ws.close();
  await good.closed;
});

test('asr: fragmented text and ping/pong are handled at frame level', async t => {
  const backend = await fakeAsr(t, (conn, m) => { if (m.type === 'start') conn.send({ type: 'ready' }); });
  const g = await gateway(t, { server: { asrUrl: backend.url } });
  const c = await rawWsConnect(g.port, '/asr');
  t.after(() => c.socket.destroy());
  c.send(0x9, Buffer.from('hi'));
  const pong = await c.waitFrame(f => f.opcode === 0xA);
  assert.equal(pong.payload.toString(), 'hi');
  assert.equal(pong.masked, false);
  const msg = Buffer.from(JSON.stringify({ type: 'start', language: 'zh', sample_rate: 16000 }));
  c.send(0x1, msg.subarray(0, 10), { fin: false });
  c.send(0x0, msg.subarray(10), { fin: true });
  await waitFor(() => backend.connections.length === 1 && backend.connections[0].messages.length === 1);
  assert.deepEqual(backend.connections[0].messages[0], { type: 'start', language: 'zh', sample_rate: 16000 });
  const ready = await c.waitFrame(f => f.opcode === 0x1 && JSON.parse(f.payload.toString()).type === 'ready');
  assert.equal(JSON.parse(ready.payload.toString()).type, 'ready');
  c.send(0x8, Buffer.from([0x03, 0xe8]));
  const close = await c.waitFrame(f => f.opcode === 0x8);
  assert.equal(close.payload.readUInt16BE(0), 1000);
});

// ── kernel transport ────────────────────────────────────────────────

test('kernel transport: gateway posts voice to the kaka-voice World and waits for /internal/reply', async t => {
  const requests = [];
  const kernelSrv = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({ url: req.url, headers: req.headers, body });
    res.writeHead(202, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, cursor: 1 }));
  });
  kernelSrv.listen(0, '127.0.0.1');
  await once(kernelSrv, 'listening');
  t.after(() => { kernelSrv.close(); kernelSrv.closeAllConnections?.(); });
  const kernel = new KernelClient({ url: 'http://127.0.0.1:' + kernelSrv.address().port + '/voice', key: 'kernel-key' });
  const g = await gateway(t, { remote: kernel });
  const pending = g.post('/v1/chat/completions', { model: 'coo', messages: [{ role: 'user', content: '你好' }] });
  await waitFor(() => requests.length === 1);
  const { request_id, text } = requests[0].body;
  assert.match(request_id, /^[a-f0-9]{24}$/);
  assert.equal(text, '你好');
  assert.equal(requests[0].url, '/voice');
  assert.equal(requests[0].headers.authorization, 'Bearer kernel-key');
  assert.equal((await g.post('/internal/reply', { request_id, text: '收到' })).status, 200);
  const body = await (await pending).json();
  assert.equal(body.choices[0].message.content, '收到');
  assert.equal(g.events.length, 0);
});

test('kernel transport: upstream errors surface as push_failed fallback', async t => {
  const kernelSrv = http.createServer(async (req, res) => {
    for await (const _ of req);
    res.writeHead(401); res.end('{}');
  });
  kernelSrv.listen(0, '127.0.0.1');
  await once(kernelSrv, 'listening');
  t.after(() => { kernelSrv.close(); kernelSrv.closeAllConnections?.(); });
  const kernel = new KernelClient({ url: 'http://127.0.0.1:' + kernelSrv.address().port + '/voice', key: 'bad' });
  const g = await gateway(t, { remote: kernel, server: { fallback: '未收到' } });
  const res = await g.post('/v1/chat/completions', { model: 'coo', messages: [{ role: 'user', content: '你好' }] });
  assert.equal((await res.json()).choices[0].message.content, '未收到');
  const h = await (await fetch(g.base + '/health')).json();
  assert.equal(h.last.outcome, 'push_failed');
  assert.ok(!JSON.stringify(g.logs).includes('bad'));
  await assert.rejects(() => kernel.pushEvent({ meta: { request_id: 'short', transcript: 'x' } }), /invalid kernel voice event/);
  await assert.rejects(() => new KernelClient({ url: 'http://127.0.0.1:1/voice' }).pushEvent({
    meta: { request_id: 'f'.repeat(24), transcript: 'x' },
  }));
});

// ── 2026-12-23 阶段4b-2：broker 流式 PCM 的网关增量重采样与透传 ──────────
test('pcm16 stream resampler: odd byte splits and chunk boundaries match one-shot linear resampling', () => {
  const frames = 2400;
  const samples = new Int16Array(frames);
  for (let i = 0; i < frames; i++) samples[i] = Math.round((i / (frames - 1)) * 32767);
  const oneShot = wavToPcm16Mono(makeWav({ sampleRate: 24000, channels: 1, samples }), 16000).pcm;
  const raw = Buffer.from(samples.buffer);
  const rs = createPcm16StreamResampler(24000, 16000);
  const out = [];
  let pos = 0;
  for (const n of [1, 3, 7, 333, 999, 2, 555, 501, 10000]) {
    if (pos + n > raw.length) break;
    out.push(rs.push(raw.subarray(pos, pos + n)));
    pos += n;
  }
  out.push(rs.push(raw.subarray(pos)));
  out.push(rs.finish());
  const got = Buffer.concat(out);
  assert.equal(got.length, oneShot.length);
  let maxDiff = 0;
  for (let i = 0; i < got.length; i += 2) maxDiff = Math.max(maxDiff, Math.abs(got.readInt16LE(i) - oneShot.readInt16LE(i)));
  assert.ok(maxDiff <= 1, 'max diff ' + maxDiff);

  const flat = Buffer.alloc(2400 * 2, 0);
  for (let i = 0; i < 2400; i++) flat.writeInt16LE(8192, i * 2);
  const rs2 = createPcm16StreamResampler(24000, 16000);
  const parts = [];
  for (let p = 0; p < flat.length;) { const n = Math.min((p % 777) + 1, flat.length - p); parts.push(rs2.push(flat.subarray(p, p + n))); p += n; }
  parts.push(rs2.finish());
  const flatOut = Buffer.concat(parts);
  assert.equal(flatOut.length, 1600 * 2);
  for (let i = 0; i < 1600; i++) assert.equal(flatOut.readInt16LE(i * 2), 8192);

  const rs3 = createPcm16StreamResampler(24000, 16000);
  rs3.push(Buffer.from([1, 2, 3]));
  assert.throws(() => rs3.finish(), /odd trailing/);
});

test('tts stream: gateway resends first decoded PCM before upstream finishes and forwards cancellation close', async t => {
  const frames = 2400;
  const pcm = Buffer.alloc(frames * 2);
  for (let i = 0; i < frames; i++) pcm.writeInt16LE(8192, i * 2);
  let release;
  const gate = new Promise(r => { release = r; });
  let upstreamClosedEarly = false;
  const tts = await startTts(t, async (req, res) => {
    if (req.url !== '/v1/audio/speech/stream') { res.writeHead(404); res.end('wrong path'); return; }
    res.writeHead(200, { 'Content-Type': 'audio/L16; rate=24000; channels=1',
      'X-TTS-Engine': 'qwen3-tts-softvoice', 'X-TTS-Sample-Rate': '24000', 'Transfer-Encoding': 'chunked' });
    res.write(pcm.subarray(0, pcm.length / 2));
    res.on('close', () => { if (!res.writableFinished) upstreamClosedEarly = true; });
    await gate;
    res.end(pcm.subarray(pcm.length / 2));
  });
  const g = await gateway(t, { server: { ttsUrl: tts.url, ttsKey: 'k', ttsStream: true } });
  const res = await g.post('/tts', { text: '你好', sample_rate: 16000 });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'audio/L16; rate=16000; channels=1');
  const reader = res.body.getReader();
  const first = await reader.read();
  assert.ok(first.value && first.value.length > 0, 'first resampled PCM must arrive before upstream end');
  assert.equal(first.value.byteLength % 2, 0);
  // 上游仍挂在 gate 上时已经拿到下游第一批 PCM。
  assert.equal(upstreamClosedEarly, false);
  release();
  const chunks = [Buffer.from(first.value)];
  for (;;) { const r = await reader.read(); if (r.done) break; chunks.push(Buffer.from(r.value)); }
  const out = Buffer.concat(chunks);
  assert.equal(out.length, 1600 * 2);
  for (let i = 0; i < 1600; i++) assert.equal(out.readInt16LE(i * 2), 8192);
  assert.equal(tts.requests.length, 1);
  assert.equal(tts.requests[0].url, '/v1/audio/speech/stream');
  assert.deepEqual(tts.requests[0].body, { input: '你好', language: 'auto', response_format: 'pcm' });
  assert.equal(tts.requests[0].headers.authorization, 'Bearer k');
  assert.ok(g.logs.some(l => l.includes('headers flushed 200')));
});

test('tts stream: truncated upstream tears down downstream instead of ending cleanly', async t => {
  const pcm = Buffer.alloc(960 * 2);
  for (let i = 0; i < 960; i++) pcm.writeInt16LE(3000, i * 2);
  const tts = await startTts(t, async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/L16; rate=24000; channels=1',
      'X-TTS-Engine': 'qwen3-tts-softvoice', 'X-TTS-Sample-Rate': '24000', 'Transfer-Encoding': 'chunked' });
    res.write(pcm);
    await delay(150);
    res.destroy();
  });
  const g = await gateway(t, { server: { ttsUrl: tts.url, ttsKey: 'k', ttsStream: true } });
  const res = await g.post('/tts', { text: '断流', sample_rate: 16000 });
  assert.equal(res.status, 200);
  await assert.rejects(res.arrayBuffer(), 'truncated stream must not complete cleanly');
  assert.ok(g.logs.some(l => l.includes('upstream stream broken')), g.logs.join('\n'));
});

test('tts stream: downstream client disconnect cancels upstream stream', async t => {
  let upstreamClosedEarly = false;
  const tts = await startTts(t, async (req, res) => {
    res.writeHead(200, { 'Content-Type': 'audio/L16; rate=24000; channels=1',
      'X-TTS-Engine': 'qwen3-tts-softvoice', 'X-TTS-Sample-Rate': '24000', 'Transfer-Encoding': 'chunked' });
    res.on('close', () => { if (!res.writableFinished) upstreamClosedEarly = true; });
    return await new Promise(resolve => {
      const timer = setInterval(() => {
        if (res.destroyed) { clearInterval(timer); return; }
        res.write(Buffer.alloc(2400 * 2, 0).fill(8192));
      }, 25);
      timer.unref?.();
      res.on('close', () => { clearInterval(timer); resolve(); });
    });
  });
  const g = await gateway(t, { server: { ttsUrl: tts.url, ttsKey: 'k', ttsStream: true } });
  await new Promise((resolve, reject) => {
    const body = JSON.stringify({ text: '取消测试', sample_rate: 16000 });
    const r = http.request({ host: '127.0.0.1', port: g.port, path: '/tts', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } }, resp => {
      resp.once('data', () => { r.destroy(); resolve(); });
    });
    r.on('error', () => {});
    r.end(body);
  });
  for (let i = 0; i < 40 && !upstreamClosedEarly; i++) await delay(50);
  assert.equal(upstreamClosedEarly, true, 'gateway must cancel upstream fetch when device disconnects');
  assert.ok(g.logs.some(l => l.includes('client gone') || l.includes('close 0ms') || l.includes('client')), g.logs.join('\n'));
});