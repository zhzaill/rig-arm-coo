import test from 'node:test';
import assert from 'node:assert/strict';
import { McpServer, TOOLS } from './bridge.mjs';

function mk() {
  const events = [];
  const asks = [];
  const server = new McpServer({
    pushEvent: async (type, text, meta) => { events.push({ type, text, meta }); return events.length; },
    status: async () => ({ cooApi: 'online', cooRemoteEventLink: 'connected', bridge: 'coo-bridge 0.1.0' }),
    askCoo: async (message) => { asks.push(message); return 'Coo 的回答：' + message; },
  });
  return { server, events, asks };
}
const call = (server, id, name, args) => server.handle(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } }));

test('initialize + tools/list', async () => {
  const { server } = mk();
  const r1 = await server.handle(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26' } }));
  assert.equal(r1[0].result.protocolVersion, '2025-03-26');
  assert.equal(r1[0].result.serverInfo.name, 'coo-bridge');
  const r2 = await server.handle(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }));
  assert.deepEqual(r2[0].result.tools.map((t) => t.name), ['coo_notify', 'coo_say', 'coo_status', 'coo_ask']);
  assert.equal(TOOLS.length, 4);
});

test('coo_ask returns Coo reply text and validates message', async () => {
  const { server, asks } = mk();
  const r1 = await call(server, 20, 'coo_ask', { message: '今天吃什么' });
  assert.equal(r1[0].result.isError, false);
  assert.equal(r1[0].result.content[0].text, 'Coo 的回答：今天吃什么');
  assert.deepEqual(asks, ['今天吃什么']);
  const r2 = await call(server, 21, 'coo_ask', { message: '' });
  assert.equal(r2[0].result.isError, true);
  const r3 = await call(server, 22, 'coo_ask', { message: 'x'.repeat(1001) });
  assert.equal(r3[0].result.isError, true);
});

test('notifications get no reply', async () => {
  const { server } = mk();
  const r = await server.handle(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }));
  assert.deepEqual(r, []);
});

test('coo_notify pushes remote.rig_arm.notify event', async () => {
  const { server, events } = mk();
  const r = await call(server, 3, 'coo_notify', { message: '你好 Coo' });
  assert.equal(r[0].result.isError, false);
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'remote.rig_arm.notify');
  assert.match(events[0].text, /来自卡卡/);
  assert.match(events[0].text, /你好 Coo/);
});

test('coo_say + validation + coo_status + unknown', async () => {
  const { server, events } = mk();
  const r1 = await call(server, 4, 'coo_say', { text: '晚安' });
  assert.equal(r1[0].result.isError, false);
  assert.equal(events[0].type, 'remote.rig_arm.say');
  const r2 = await call(server, 5, 'coo_say', { text: '' });
  assert.equal(r2[0].result.isError, true);
  const r3 = await call(server, 6, 'coo_status', {});
  assert.match(r3[0].result.content[0].text, /"cooApi":"online"/);
  const r4 = await call(server, 7, 'nope', {});
  assert.equal(r4[0].result.isError, true);
  const r5 = await server.handle(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'bogus' }));
  assert.equal(r5[0].error.code, -32601);
});
