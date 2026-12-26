import test, { after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  abortTurnPersistent,
  getCapabilities,
  getRuntimeSnapshot,
  resetRuntimePersistent,
  sendMessagePersistent,
  steerPersistent,
  __testing,
} from './persistent-pi-service.js';

const peerPath = fileURLToPath(new URL('./testing/fake-pi-rpc-peer.mjs', import.meta.url));
const tempDir = mkdtempSync(join(tmpdir(), 'pi-rpc-test-'));
const cliPath = process.platform === 'win32'
  ? join(tempDir, 'fake-pi.cmd')
  : join(tempDir, 'fake-pi.sh');

if (process.platform === 'win32') {
  writeFileSync(cliPath, `@echo off\r\n"${process.execPath}" "${peerPath}" %*\r\n`, 'utf8');
} else {
  writeFileSync(cliPath, `#!/bin/sh\nexec "${process.execPath}" "${peerPath}" "$@"\n`, 'utf8');
  chmodSync(cliPath, 0o755);
}
process.env.PI_CLI_PATH = cliPath;

const BASE = {
  channelId: 'channel-1',
  runtimeSessionEpoch: 'epoch-1',
  cwd: process.cwd(),
};

function withTimeout(promise, ms = 5_000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]);
}

async function waitFor(predicate, timeoutMs = 3_000) {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) {
      throw new Error('condition timed out');
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

afterEach(async () => {
  await __testing.resetAll();
});

test('send reuses one persistent runtime and emits the PI session id', async () => {
  const first = await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'hello',
  }));
  assert.equal(first.outcome, 'completed');

  const runtime = __testing.getRuntime(BASE);
  assert.ok(runtime);
  assert.equal(runtime.sessionId, 'fake-session-1');
  const firstPid = runtime.child.pid;

  const second = await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    message: 'second turn',
  }));
  assert.equal(second.outcome, 'completed');
  assert.equal(__testing.getRuntime(BASE), runtime);
  assert.equal(runtime.child.pid, firstPid);
  assert.equal(getRuntimeSnapshot().runtimeCount, 1);
});

test('handled prompt completes without waiting for agent_settled', async () => {
  const result = await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'HANDLED',
  }));
  assert.equal(result.outcome, 'completed');
  assert.equal(getRuntimeSnapshot().activeTurnCount, 0);
});

test('first turn emits the session id before stream start', async () => {
  const lines = [];
  const originalLog = console.log;
  console.log = (...args) => {
    lines.push(args.join(' '));
  };
  try {
    const result = await withTimeout(sendMessagePersistent({
      ...BASE,
      sessionId: '',
      message: 'hello',
    }));
    assert.equal(result.outcome, 'completed');
  } finally {
    console.log = originalLog;
  }

  const sessionIndex = lines.indexOf('[SESSION_ID] fake-session-1');
  const streamIndex = lines.indexOf('[STREAM_START]');
  assert.ok(sessionIndex >= 0, 'session id marker was emitted');
  assert.ok(streamIndex > sessionIndex, 'stream start follows session id');
  assert.equal(lines.filter((line) => line === '[STREAM_START]').length, 1);
});

test('capability probe triggered by stream start sees the live turn', async () => {
  let capabilityProbe = null;
  const originalLog = console.log;
  console.log = (...args) => {
    if (args[0] === '[STREAM_START]' && !capabilityProbe) {
      capabilityProbe = getCapabilities({
        ...BASE,
        sessionId: 'fake-session-1',
      });
    }
  };
  try {
    const sending = sendMessagePersistent({
      ...BASE,
      sessionId: '',
      message: 'WAIT_FOR_STEER',
    });
    await waitFor(() => capabilityProbe !== null);
    const caps = await withTimeout(capabilityProbe);
    assert.equal(caps.steer, true);
    assert.equal(caps.runtimeSessionEpoch, 'epoch-1');
    assert.equal(caps.sessionId, 'fake-session-1');
    await abortTurnPersistent({ ...BASE, sessionId: 'fake-session-1' });
    await withTimeout(sending);
  } finally {
    console.log = originalLog;
  }
});

test('capability probe and native steer fold by exact text', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const caps = await getCapabilities({
    ...BASE,
    sessionId: 'fake-session-1',
  });
  assert.equal(caps.steer, true);
  assert.equal(caps.runtimeSessionEpoch, 'epoch-1');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-1',
    message: 'Change plan',
  });
  assert.deepEqual(accepted, {
    accepted: true,
    steerId: 'steer-1',
    disposition: 'queued',
  });

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'completed');
  const folded = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-1' && event.status === 'folded');
  assert.ok(folded);
  assert.equal(folded.sessionId, 'fake-session-1');
  assert.equal(folded.runtimeSessionEpoch, 'epoch-1');
  assert.equal(folded.atResult, false);
});

test('expanded initial prompt does not swallow an equal-text steer', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'EXPANDED_PROMPT',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-expanded',
    message: 'EXPANDED_PROMPT',
  });
  assert.equal(accepted.accepted, true);

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'completed');
  const folded = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-expanded' && event.status === 'folded');
  assert.ok(folded);
});

test('handled steer disposition still folds on its user message', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'HANDLED_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-handled',
    message: 'HANDLED_STEER',
  });
  assert.equal(accepted.accepted, true);
  assert.equal(accepted.disposition, 'handled');

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'completed');
  const folded = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-handled' && event.status === 'folded');
  assert.ok(folded);
});

test('unmatched steer settles as delivery_unknown at turn end', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-nofold',
    message: 'NO_FOLD',
  });
  assert.equal(accepted.accepted, true);

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'completed');
  assert.equal(events.some((event) => event.event === 'steer_result'
    && event.steerId === 'steer-nofold' && event.status === 'folded'), false);
  const terminal = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-nofold');
  assert.ok(terminal);
  assert.equal(terminal.status, 'undelivered');
  assert.equal(terminal.reason, 'delivery_unknown');
  assert.equal(__testing.getRuntime(BASE).pendingSteers.length, 0);

  const duplicate = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-nofold',
    message: 'NO_FOLD',
  });
  assert.equal(duplicate.reason, 'duplicate_steer_id');
});

test('steer does not cross into a newer turn after its target settles', async () => {
  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'STEER_AFTER_SETTLE',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const result = await withTimeout(steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-stale-turn',
    message: 'KEEP_QUEUED',
  }));

  assert.deepEqual(result, {
    accepted: false,
    steerId: 'steer-stale-turn',
    reason: 'no_active_turn',
  });
  assert.equal((await withTimeout(sending)).outcome, 'completed');
});

test('clear_queue before abort reports removed steering as cancelled', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-abort',
    message: 'KEEP_QUEUED',
  });
  assert.equal(accepted.accepted, true);

  const aborted = await abortTurnPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
  });
  assert.equal(aborted.stopped, true);

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'cancelled');
  const undelivered = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-abort');
  assert.ok(undelivered);
  assert.equal(undelivered.status, 'undelivered');
  assert.equal(undelivered.reason, 'cancelled');
});

test('late steer success cannot override clear_queue undelivered', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const steering = steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-slow',
    message: 'SLOW_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.queue?.steering?.includes('SLOW_STEER'));

  const aborted = await abortTurnPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
  });
  assert.equal(aborted.stopped, true);

  const steerResult = await withTimeout(steering);
  assert.deepEqual(steerResult, {
    accepted: false,
    steerId: 'steer-slow',
    reason: 'no_active_turn',
  });
  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'cancelled');

  const terminal = events.filter((event) => event.event === 'steer_result'
    && event.steerId === 'steer-slow');
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].status, 'undelivered');
  assert.equal(terminal[0].reason, 'cancelled');
  assert.equal(__testing.getRuntime(BASE).activeTurn, null);
});

test('steer response timeout stays unconfirmed and reconciles through abort', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));
  __testing.setSteerRequestTimeoutMs(100);

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const steering = await withTimeout(steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-timeout',
    message: 'TIMEOUT_STEER',
  }));
  assert.deepEqual(steering, {
    accepted: true,
    steerId: 'steer-timeout',
    disposition: 'queued',
    deliveryUnconfirmed: true,
  });
  assert.equal(__testing.getRuntime(BASE).pendingSteers.length, 1);

  await abortTurnPersistent({ ...BASE, sessionId: 'fake-session-1' });
  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'cancelled');
  const undelivered = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-timeout');
  assert.ok(undelivered);
  assert.equal(undelivered.status, 'undelivered');
  assert.equal(undelivered.reason, 'cancelled');
});

test('runtime crash during an in-flight steer rejects without an unconfirmed accept', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'CRASH_ON_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const steering = await withTimeout(steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-crash-inflight',
    message: 'CRASH_ON_STEER',
  }));
  assert.deepEqual(steering, {
    accepted: false,
    steerId: 'steer-crash-inflight',
    reason: 'no_active_turn',
  });

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'error');
  const terminal = events.filter((event) => event.event === 'steer_result'
    && event.steerId === 'steer-crash-inflight');
  assert.equal(terminal.length, 1);
  assert.equal(terminal[0].status, 'undelivered');
  assert.equal(terminal[0].reason, 'runtime_closed');
});

test('runtime crash reports an accepted pending steer as undelivered', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'CRASH_AFTER_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-crash',
    message: 'CRASH_AFTER_STEER',
  });
  assert.equal(accepted.accepted, true);

  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'error');
  const undelivered = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-crash' && event.status === 'undelivered');
  assert.ok(undelivered);
  assert.equal(undelivered.reason, 'runtime_closed');
});

test('resetRuntime reports an accepted pending steer as undelivered', async () => {
  const events = [];
  __testing.setSteerEventSink((event) => events.push(event));

  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const accepted = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-reset',
    message: 'KEEP_QUEUED',
  });
  assert.equal(accepted.accepted, true);

  const reset = await resetRuntimePersistent(BASE);
  assert.equal(reset.reset, 1);
  const result = await withTimeout(sending);
  assert.equal(result.outcome, 'cancelled');
  const undelivered = events.find((event) => event.event === 'steer_result'
    && event.steerId === 'steer-reset' && event.status === 'undelivered');
  assert.ok(undelivered);
  assert.equal(undelivered.reason, 'runtime_closed');
});

test('interactive extension UI is cancelled so the turn cannot stall', async () => {
  const result = await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'EXTENSION_UI',
  }), 3_000);
  assert.equal(result.outcome, 'completed');
});

test('U+2028 and U+2029 inside JSON strings do not split stdout records', async () => {
  const result = await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'UNICODE_SEPARATOR',
  }), 3_000);
  assert.equal(result.outcome, 'completed');
});

test('session mismatch and duplicate steer ids are rejected', async () => {
  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const wrongSession = await steerPersistent({
    ...BASE,
    sessionId: 'other-session',
    steerId: 'steer-wrong',
    message: 'KEEP_QUEUED',
  });
  assert.equal(wrongSession.reason, 'session_mismatch');

  const wrongCaps = await getCapabilities({
    ...BASE,
    sessionId: 'other-session',
  });
  assert.equal(wrongCaps.steer, false);
  assert.equal(wrongCaps.reason, 'session_mismatch');

  const first = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-dup',
    message: 'KEEP_QUEUED',
  });
  assert.equal(first.accepted, true);
  const duplicate = await steerPersistent({
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-dup',
    message: 'KEEP_QUEUED',
  });
  assert.equal(duplicate.reason, 'duplicate_steer_id');

  await abortTurnPersistent({ ...BASE, sessionId: 'fake-session-1' });
  await withTimeout(sending);
});

test('concurrent duplicate steer ids claim the attempt once', async () => {
  const sending = sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'WAIT_FOR_STEER',
  });
  await waitFor(() => __testing.getRuntime(BASE)?.activeTurn?.promptDisposition === 'started');

  const params = {
    ...BASE,
    sessionId: 'fake-session-1',
    steerId: 'steer-concurrent',
    message: 'KEEP_QUEUED',
  };
  const results = await withTimeout(Promise.all([
    steerPersistent(params),
    steerPersistent(params),
  ]));
  assert.equal(results.filter((result) => result.accepted === true).length, 1);
  assert.equal(results.filter((result) => result.reason === 'duplicate_steer_id').length, 1);
  assert.equal(
    __testing.getRuntime(BASE).pendingSteers
      .filter((record) => record.steerId === 'steer-concurrent').length,
    1,
  );

  await abortTurnPersistent({ ...BASE, sessionId: 'fake-session-1' });
  await withTimeout(sending);
});

test('resetRuntime stops the selected runtime', async () => {
  await withTimeout(sendMessagePersistent({
    ...BASE,
    sessionId: '',
    message: 'hello',
  }));
  assert.equal(getRuntimeSnapshot().runtimeCount, 1);

  const reset = await resetRuntimePersistent(BASE);
  assert.equal(reset.reset, 1);
  assert.equal(getRuntimeSnapshot().runtimeCount, 0);
});

after(() => {
  rmSync(tempDir, { recursive: true, force: true });
});
