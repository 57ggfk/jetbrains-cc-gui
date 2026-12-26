/**
 * RPC probe #2: session resume via `--session`, and abort with a queued steer.
 *
 * Usage: node scripts/pi-rpc-resume-abort-probe.mjs [model]
 */
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const model = process.argv[2] || 'magpie/auto/free';
const cli =
  'C:/Users/Administrator/AppData/Roaming/npm/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js';

const runRpc = (extraArgs, scenario) =>
  new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      [cli, '--mode', 'rpc', '--model', model, '--thinking', 'off', ...extraArgs],
      { cwd: process.cwd(), env: { ...process.env, PI_OFFLINE: '1' }, stdio: ['pipe', 'pipe', 'pipe'] },
    );
    const timeline = [];
    let buffer = '';
    let state = null;
    let promptAt = 0;
    let steered = false;
    let aborted = false;

    const send = (obj) => {
      timeline.push({ at: Date.now() - promptAt, dir: '>>', ...obj });
      child.stdin.write(`${JSON.stringify(obj)}\n`);
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        if (!line.trim()) continue;
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        const at = Date.now() - promptAt;
        if (event.type === 'response' && event.id === 's1') {
          state = event.data || event.error;
          timeline.push({ at, event: 'get_state', data: state });
          if (scenario === 'resume') {
            timeline.push({ at, event: 'prompt_sent' });
            promptAt = Date.now();
            send({ id: 'p1', type: 'prompt', message: 'Reply with exactly: ONE' });
          } else {
            promptAt = Date.now();
            timeline.push({ at: 0, event: 'prompt_sent' });
            send({
              id: 'p1',
              type: 'prompt',
              message: 'Use the bash tool to run `sleep 10`, then reply DONE',
            });
          }
        } else if (event.type === 'tool_execution_start' && scenario === 'abort') {
          timeline.push({ at, event: 'tool_execution_start', tool: event.toolName });
          if (!steered) {
            steered = true;
            send({
              id: 'st1',
              type: 'steer',
              message: 'Change of plan: reply with exactly STEERED and run no tools.',
            });
          }
          if (!aborted) {
            aborted = true;
            setTimeout(() => {
              timeline.push({ at: Date.now() - promptAt, event: 'send_abort' });
              send({ id: 'a1', type: 'abort' });
            }, 600);
          }
        } else if (event.type === 'queue_update') {
          timeline.push({ at, event: 'queue_update', steering: event.steering, followUp: event.followUp });
        } else if (event.type === 'message_start' || event.type === 'message_end') {
          const msg = event.message || {};
          timeline.push({
            at,
            event: event.type,
            role: msg.role,
            text:
              typeof msg.content === 'string'
                ? msg.content.slice(0, 60)
                : Array.isArray(msg.content)
                  ? JSON.stringify(msg.content).slice(0, 80)
                  : undefined,
          });
        } else if (event.type === 'response' && (event.command === 'steer' || event.command === 'abort')) {
          timeline.push({ at, event: `response:${event.command}`, success: event.success, data: event.data });
        } else if (event.type === 'agent_settled') {
          timeline.push({ at, event: 'agent_settled', aborted: event.aborted });
          setTimeout(() => {
            child.stdin.end();
          }, 500);
        } else if (event.type === 'agent_end') {
          timeline.push({ at, event: 'agent_end', willRetry: event.willRetry });
        }
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (c) => {
      const text = c.trim();
      if (text) timeline.push({ event: 'stderr', text: text.slice(0, 200) });
    });
    child.on('exit', (code) => {
      resolve({ scenario, code, state, timeline });
    });
    setTimeout(() => {
      timeline.push({ event: 'timeout' });
      child.kill();
    }, 120_000);
    setTimeout(() => send({ id: 's1', type: 'get_state' }), 500);
  });

const sessionDir = mkdtempSync(join(tmpdir(), 'pi-rpc-probe-'));
console.log('sessionDir:', sessionDir);

const first = await runRpc(['--session-dir', sessionDir], 'resume');
console.log('\n=== scenario A1: initial session ===');
console.log(JSON.stringify(first.timeline.filter((e) => e.event !== 'message_start' && e.event !== 'message_end'), null, 2));
console.log('first sessionId:', first.state?.sessionId, 'messageCount:', first.state?.messageCount);

const resumed = await runRpc(['--session-dir', sessionDir, '--session', first.state.sessionId], 'resume');
console.log('\n=== scenario A2: resumed session ===');
console.log(JSON.stringify(resumed.timeline, null, 2));
console.log('resumed sessionId:', resumed.state?.sessionId, 'messageCount:', resumed.state?.messageCount);

const abortRun = await runRpc(['--no-session'], 'abort');
console.log('\n=== scenario B: abort with queued steer ===');
console.log(JSON.stringify(abortRun.timeline, null, 2));

writeFileSync(
  join(process.cwd(), 'pi-rpc-resume-abort-probe.log'),
  JSON.stringify({ sessionDir, first, resumed, abortRun }, null, 2),
  'utf8',
);
