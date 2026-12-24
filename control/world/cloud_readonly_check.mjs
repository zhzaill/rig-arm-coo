#!/usr/bin/env node
// Read-only check of the current rig-arm World against the REAL device via the
// official cloud MCP (only self.get_device_status; never a write/action tool).
// Run: node cloud_readonly_check.mjs
import { readFileSync } from 'node:fs';
import { parseEnv } from 'node:util';
import { RigArmWorld } from './world.js';

const ENV_FILE = process.env.RIG_ARM_ENV_FILE;
if (!ENV_FILE) throw new Error('set RIG_ARM_ENV_FILE to the companion .env file path');
const env = parseEnv(readFileSync(ENV_FILE, 'utf8'));
const ctx = {
  cfg: {
    mcpMode: 'cloud',
    readOnly: true,
    mcpUrl: 'https://mcp-xl.xgorobot.com/mcp',
    deviceId: 'DC:00:00:00:00:01',
    tokenSecret: 'RIG_ARM_MCP_TOKEN',
    requestTimeoutMs: 20000,
    replyUrl: 'http://127.0.0.1:18090/internal/reply',
  },
  secret: (name) => env[name] || '',
};
const world = new RigArmWorld(ctx);
const tool = (name) => world.tools().find(t => t.name === name);

const status = await tool('rig_arm_status').handler({});
console.log('status failed=' + Boolean(status.failed));
console.log(status.text.slice(0, 600));

const write = await tool('rig_arm_move').handler({ x: 1 });
console.log('readOnly write rejected=' + Boolean(write.failed) + ' :: ' + String(write.text).slice(0, 80));
process.exitCode = status.failed ? 1 : 0;
