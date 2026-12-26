/**
 * Minimal RPC probe for pi steering semantics.
 *
 * Spawns `pi --mode rpc`, asks for a tool call, sends a `steer` mid-run and
 * records the raw JSONL transcript so we can see what pi actually emits.
 *
 * Usage: node scripts/pi-steer-probe.mjs [model]
 */
import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const model = process.argv[2] || 'magpie/auto/free';
const cli =
  'C:/Users/Administrator/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js';
const outFile = join(process.cwd(), 'pi-steer-probe.log');

const args = [
  cli,
  '--mode', 'rpc',
  '--no-session',
  '--model', model,
  '--thinking', 'off',
];

const child = spawn(process.execPath, args, {
  cwd: process.cwd(),
  env: { ...process.env, PI_OFFLINE: '1' },
  stdio: ['pipe', 'pipe', 'pipe'],
});

const log = [];
const record = (dir, raw) => {
  log.push(`${dir} ${raw}`);
  const trimmed = raw.length > 600 ? `${raw.slice(0, 600)}…(${raw.length})` : raw;
  console.log(`${dir} ${trimmed}`);
};

const send = (obj) => {
  const line = JSON.stringify(obj);
  record('>>', line);
  child.stdin.write(`${line}\n`);
};

let buffer = '';
let prompted = false;
let steered = false;
let promptAt = 0;
const timeline = [];

const finish = (code) => {
  writeFileSync(outFile, log.join('\n'), 'utf8');
  console.log(`\n--- saved ${outFile} (${log.length} records) ---`);
  console.log('timeline:', JSON.stringify(timeline, null, 2));
  process.exit(code);
};

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).replace(/\r$/, '');
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    record('<<', line);
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event.type === 'response' && event.id === 's1') {
      console.log('state:', JSON.stringify(event.data || event.error));
      if (event.success) {
        prompted = true;
        promptAt = Date.now();
        send({
          id: 'p1',
          type: 'prompt',
          message:
            'Use the bash tool to run the command `sleep 6`, wait for it to finish, then reply with exactly: DONE',
        });
      }
    }
    if (event.type === 'tool_execution_start') {
      timeline.push({ at: Date.now() - promptAt, event: 'tool_execution_start', tool: event.toolName });
      if (!steered) {
        steered = true;
        send({
          id: 'st1',
          type: 'steer',
          message: 'Change of plan: reply with exactly STEERED and do not run any more tools.',
        });
      }
    }
    if (event.type === 'queue_update') {
      timeline.push({
        at: Date.now() - promptAt,
        event: 'queue_update',
        steering: event.steering,
        followUp: event.followUp,
      });
    }
    if (event.type === 'message_start' || event.type === 'message_end') {
      const msg = event.message || {};
      timeline.push({
        at: Date.now() - promptAt,
        event: event.type,
        role: msg.role,
        steering: msg.steering,
        text: typeof msg.content === 'string' ? msg.content.slice(0, 80) : undefined,
      });
    }
    if (event.type === 'agent_settled') {
      timeline.push({ at: Date.now() - promptAt, event: 'agent_settled', aborted: event.aborted });
      setTimeout(() => {
        child.stdin.end();
        finish(0);
      }, 500);
    }
  }
});

child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => record('!!', chunk.trimEnd()));

setTimeout(() => send({ id: 's1', type: 'get_state' }), 500);

child.on('exit', (code, signal) => {
  console.log(`\nchild exit code=${code} signal=${signal}`);
});

setTimeout(() => {
  console.error('timeout after 120s');
  child.kill();
  finish(2);
}, 120_000);
