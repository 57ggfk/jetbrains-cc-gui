/**
 * Persistent PI RPC runtime service (daemon mode).
 *
 * Owns one long-lived `pi --mode rpc` process per channel/session epoch and
 * adapts its JSONL protocol to the shared marker protocol. PI exposes native
 * steering only in RPC mode; `--print` exits with the turn and cannot steer.
 *
 * PI has no native steer id. Accepted steers are matched to the next native
 * user message by exact transformed text and FIFO order. A match is the only
 * evidence that emits a `folded` receipt; anything else remains unconfirmed.
 */

import { spawn } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { homedir } from 'node:os';
import {
  buildCliSpawnEnv,
  resolvePiCliPath,
  resolveCliSpawn,
} from '../../utils/cli-path.js';
import { killChildTree } from '../../utils/cli-spawn.js';
import {
  beginStream,
  createToolIds,
  emitSendError,
  emitSessionId,
  endStream,
  isNonEmptySessionId,
  rejectInvalidResume,
} from '../../utils/marker-protocol.js';
import {
  cleanupMaterializedImagePaths,
} from '../../utils/cli-image-input.js';
import {
  buildPiRpcArgs,
  emitPiEventMarkers,
  preparePiPrompt,
} from './message-service.js';

const RUNTIMES = new Map();
const REQUEST_TIMEOUT_MS = 15_000;
const STARTUP_TIMEOUT_MS = 15_000;
const ABORT_TIMEOUT_MS = 10_000;
const STOP_GRACE_MS = 1_500;
const MAX_RECENT_STEER_IDS = 256;

let nextRequestId = 0;
let steerEventSink = null;
let steerRequestTimeoutMs = REQUEST_TIMEOUT_MS;

function runtimeKey(params = {}) {
  const channelId = String(params.channelId || params.sessionId || 'default').trim() || 'default';
  const epoch = String(
    params.runtimeSessionEpoch || params.sessionEpoch || params.epoch || 'default'
  ).trim() || 'default';
  return `${channelId}::${epoch}`;
}

function runtimeConfig(params = {}) {
  return {
    channelId: String(params.channelId || params.sessionId || 'default').trim() || 'default',
    epoch: String(
      params.runtimeSessionEpoch || params.sessionEpoch || params.epoch || 'default'
    ).trim() || 'default',
    requestedSessionId: typeof params.sessionId === 'string' ? params.sessionId.trim() : '',
    cwd: params.cwd && params.cwd !== 'undefined' && params.cwd !== 'null'
      ? String(params.cwd) : process.cwd(),
    model: params.model != null ? String(params.model) : '',
    reasoningEffort: params.reasoningEffort != null ? String(params.reasoningEffort) : '',
  };
}

function logStderr(runtime, text) {
  const message = String(text || '').trim();
  if (!message) return;
  runtime.stderrTail = `${runtime.stderrTail}${message}\n`.slice(-8192);
  console.error(`[PI-RPC:${runtime.channelId}] ${message}`);
}

function emitProcessLevel(obj) {
  if (steerEventSink) {
    try {
      steerEventSink(obj);
    } catch (error) {
      console.error('[PI] steer event sink failed:', error?.message || error);
    }
    return;
  }
  const write = process.stdout._originalStdoutWrite;
  if (write) {
    write.call(process.stdout, JSON.stringify(obj) + '\n', 'utf8');
  } else {
    process.stdout.write(JSON.stringify(obj) + '\n', 'utf8');
  }
}

function emitSteerResult(runtime, record, status, extra = {}) {
  const payload = {
    type: 'daemon',
    event: 'steer_result',
    provider: 'pi',
    steerId: record.steerId,
    sessionId: runtime.sessionId || runtime.requestedSessionId || '',
    channelId: runtime.channelId,
    runtimeSessionEpoch: runtime.epoch,
    status,
    ...extra,
  };
  emitProcessLevel(payload);
}

function cleanupImages(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return;
  cleanupMaterializedImagePaths(paths).catch((error) => {
    console.error('[PI] failed to clean materialized images:', error?.message || error);
  });
}

function rememberSteerId(runtime, steerId) {
  if (!steerId || runtime.seenSteerIds.has(steerId)) return;
  runtime.seenSteerIds.add(steerId);
  runtime.recentSteerIds.push(steerId);
  while (runtime.recentSteerIds.length > MAX_RECENT_STEER_IDS) {
    const oldest = runtime.recentSteerIds.shift();
    runtime.seenSteerIds.delete(oldest);
  }
}

function isRuntimeUsable(runtime) {
  return Boolean(runtime && runtime.alive && runtime.child && runtime.child.exitCode === null);
}

function isSameActiveTurn(runtime, turn) {
  return Boolean(runtime && turn && runtime.activeTurn === turn && !turn.settled);
}

function createSpawnInvocation(bin, args, cwd, env) {
  return resolveCliSpawn(bin, args, {
    cwd,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    detached: process.platform !== 'win32',
    windowsHide: true,
  });
}

function rejectPendingRequests(runtime, error) {
  if (error && !error.code) error.code = 'PI_RUNTIME_CLOSED';
  for (const pending of runtime.pendingRequests.values()) {
    clearTimeout(pending.timer);
    pending.reject(error);
  }
  runtime.pendingRequests.clear();
}

function cleanupSteerRecord(record) {
  cleanupImages(record.imagePaths);
  record.imagePaths = [];
}

function clearPendingSteers(runtime, { undeliveredReason = null } = {}) {
  const records = runtime.pendingSteers;
  runtime.pendingSteers = [];
  const reason = undeliveredReason || 'delivery_unknown';
  for (const record of records) {
    rememberSteerId(runtime, record.steerId);
    if (record.state === 'folded' || record.state === 'undelivered') {
      cleanupSteerRecord(record);
      continue;
    }
    record.state = 'undelivered';
    emitSteerResult(runtime, record, 'undelivered', { reason });
    cleanupSteerRecord(record);
  }
}

function settleActiveTurn(
  runtime,
  { aborted = false, error = null, undeliveredReason = null } = {}
) {
  const turn = runtime.activeTurn;
  if (!turn || turn.settled) return;
  turn.settled = true;
  turn.aborted = turn.aborted || Boolean(aborted);
  if (error) turn.error = error;
  clearPendingSteers(runtime, { undeliveredReason });
  runtime.queue = { steering: [], followUp: [] };
  turn.resolve();
}

async function stopRuntime(runtime, { remove = true } = {}) {
  if (!runtime || runtime.stopped) return;
  runtime.stopped = true;
  runtime.alive = false;
  rejectPendingRequests(runtime, new Error('PI runtime closed'));
  settleActiveTurn(runtime, {
    aborted: true,
    error: 'PI runtime closed',
    undeliveredReason: 'runtime_closed',
  });
  clearPendingSteers(runtime, { undeliveredReason: 'runtime_closed' });
  if (remove && RUNTIMES.get(runtime.key) === runtime) {
    RUNTIMES.delete(runtime.key);
  }

  const child = runtime.child;
  if (!child) return;
  try {
    if (child.stdin && !child.stdin.destroyed) child.stdin.end();
  } catch {
    // stdin may already be closed
  }
  if (child.exitCode === null) {
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        killChildTree(child, 'PI-RPC');
        resolve();
      }, STOP_GRACE_MS);
      timer.unref?.();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

function writeCommand(runtime, payload) {
  return new Promise((resolve, reject) => {
    if (!isRuntimeUsable(runtime) || !runtime.child.stdin || runtime.child.stdin.destroyed) {
      const error = new Error('PI runtime is closed');
      error.code = 'PI_NOT_WRITTEN';
      reject(error);
      return;
    }
    const line = JSON.stringify(payload) + '\n';
    try {
      runtime.child.stdin.write(line, 'utf8', (error) => {
        if (error) reject(error);
        else resolve();
      });
    } catch (error) {
      reject(error);
    }
  });
}

function writeFireAndForget(runtime, payload) {
  if (!isRuntimeUsable(runtime) || !runtime.child.stdin || runtime.child.stdin.destroyed) return;
  try {
    runtime.child.stdin.write(JSON.stringify(payload) + '\n');
  } catch {
    // The runtime exit path will surface the failure.
  }
}

async function request(runtime, type, payload = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const id = `pi-${++nextRequestId}`;
  const response = new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      runtime.pendingRequests.delete(id);
      const error = new Error(`PI ${type} timed out after ${timeoutMs}ms`);
      error.code = 'PI_REQUEST_TIMEOUT';
      reject(error);
    }, timeoutMs);
    timer.unref?.();
    runtime.pendingRequests.set(id, { type, resolve, reject, timer });
  });

  try {
    await writeCommand(runtime, { id, type, ...payload });
  } catch (error) {
    const pending = runtime.pendingRequests.get(id);
    if (pending) {
      clearTimeout(pending.timer);
      runtime.pendingRequests.delete(id);
    }
    throw error;
  }
  return response;
}

async function requestOk(runtime, type, payload = {}, timeoutMs = REQUEST_TIMEOUT_MS) {
  const response = await request(runtime, type, payload, timeoutMs);
  if (!response || response.success !== true) {
    throw new Error(response?.error || `PI ${type} failed`);
  }
  return response;
}

async function queryState(runtime) {
  const response = await requestOk(runtime, 'get_state', {}, STARTUP_TIMEOUT_MS);
  return response.data && typeof response.data === 'object' ? response.data : {};
}

function extractUserMessageText(message) {
  const content = message?.content;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part && part.type === 'text' && typeof part.text === 'string') return part.text;
      return '';
    })
    .join('');
}

function handleUserMessage(runtime, text) {
  const turn = runtime.activeTurn;
  if (!turn) return;
  // PI may expand skills or templates before persisting the initiating prompt,
  // so its wire text can differ from the submitted prompt. The first user
  // message in a turn is still the initiating prompt, not a steer.
  if (!turn.initialUserSeen) {
    turn.initialUserSeen = true;
    return;
  }
  const record = runtime.pendingSteers.find((candidate) =>
    (candidate.state === 'sending' || candidate.state === 'queued'
      || candidate.state === 'handled')
    && candidate.wireText === text
  );
  if (!record) return;
  record.state = 'folded';
  emitSteerResult(runtime, record, 'folded', { atResult: false });
}

function handleEvent(runtime, event) {
  if (!event || typeof event !== 'object') return;

  if (event.type === 'extension_ui_request') {
    if (
      typeof event.id === 'string'
      && ['select', 'confirm', 'input', 'editor'].includes(event.method)
    ) {
      writeFireAndForget(runtime, {
        type: 'extension_ui_response',
        id: event.id,
        cancelled: true,
      });
    }
    return;
  }

  if (event.type === 'response') {
    const pending = typeof event.id === 'string' ? runtime.pendingRequests.get(event.id) : null;
    if (pending) {
      clearTimeout(pending.timer);
      runtime.pendingRequests.delete(event.id);
      if (pending.type === 'prompt' && event.success === true) {
        const turn = runtime.activeTurn;
        if (turn && !turn.streamStarted) {
          turn.streamStarted = true;
          beginStream();
        }
      }
      pending.resolve(event);
    }
    return;
  }

  if (event.type === 'queue_update') {
    runtime.queue = {
      steering: Array.isArray(event.steering) ? event.steering.slice() : [],
      followUp: Array.isArray(event.followUp) ? event.followUp.slice() : [],
    };
    return;
  }

  const turn = runtime.activeTurn;
  if (!turn) return;

  if (event.type === 'message_start') {
    const message = event.message;
    if (message?.role === 'user') {
      handleUserMessage(runtime, extractUserMessageText(message));
    }
    return;
  }

  if (event.type === 'message_end') {
    const message = event.message;
    if (message?.role === 'assistant') {
      if (message.stopReason === 'error') {
        turn.error = typeof message.errorMessage === 'string' && message.errorMessage
          ? message.errorMessage : 'PI model error';
      } else if (message.stopReason === 'aborted') {
        turn.aborted = true;
      }
    }
    emitPiEventMarkers(event, turn.ids);
    return;
  }

  if (event.type === 'message_update'
      || event.type === 'tool_execution_start'
      || event.type === 'tool_execution_end') {
    emitPiEventMarkers(event, turn.ids);
    return;
  }

  if (event.type === 'auto_retry_end') {
    if (event.success === false && typeof event.finalError === 'string' && event.finalError) {
      turn.error = event.finalError;
    } else if (event.success === true) {
      turn.error = null;
    }
    return;
  }

  if (event.type === 'agent_settled') {
    settleActiveTurn(runtime, {
      aborted: Boolean(event.aborted),
      error: turn.error,
      undeliveredReason: event.aborted ? 'cancelled' : null,
    });
  }
}

function consumeBufferedLines(runtime) {
  let newline;
  while ((newline = runtime.stdoutBuffer.indexOf('\n')) >= 0) {
    let line = runtime.stdoutBuffer.slice(0, newline);
    runtime.stdoutBuffer = runtime.stdoutBuffer.slice(newline + 1);
    if (line.endsWith('\r')) line = line.slice(0, -1);
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      logStderr(runtime, `ignored non-JSON stdout line: ${line.slice(0, 200)}`);
      continue;
    }
    handleEvent(runtime, event);
  }
}

function consumeStdout(runtime, chunk) {
  runtime.stdoutBuffer += runtime.stdoutDecoder.write(chunk);
  consumeBufferedLines(runtime);
}

function attachProcess(runtime, child) {
  runtime.child = child;
  runtime.alive = true;
  runtime.stdoutBuffer = '';
  runtime.stdoutDecoder = new StringDecoder('utf8');

  child.stdout.on('data', (chunk) => consumeStdout(runtime, chunk));
  child.stdout.on('end', () => {
    const tail = runtime.stdoutDecoder.end();
    if (tail) runtime.stdoutBuffer += tail;
    consumeBufferedLines(runtime);
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => logStderr(runtime, chunk));
  child.stdin.on('error', (error) => logStderr(runtime, `stdin error: ${error?.message || error}`));
  child.on('error', (error) => {
    logStderr(runtime, `spawn error: ${error?.message || error}`);
    runtime.alive = false;
    rejectPendingRequests(runtime, error);
    settleActiveTurn(runtime, {
      aborted: false,
      error: error?.message || String(error),
      undeliveredReason: 'runtime_closed',
    });
    clearPendingSteers(runtime, { undeliveredReason: 'runtime_closed' });
  });
  child.on('exit', (code, signal) => {
    runtime.alive = false;
    if (RUNTIMES.get(runtime.key) === runtime) RUNTIMES.delete(runtime.key);
    const message = `PI runtime exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
    logStderr(runtime, message);
    rejectPendingRequests(runtime, new Error(message));
    settleActiveTurn(runtime, {
      aborted: runtime.stopped,
      error: message,
      undeliveredReason: 'runtime_closed',
    });
    clearPendingSteers(runtime, { undeliveredReason: 'runtime_closed' });
  });
}

async function createRuntime(config) {
  const bin = resolvePiCliPath();
  const args = buildPiRpcArgs({
    sessionId: config.requestedSessionId,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
  });
  const home = process.env.HOME || process.env.USERPROFILE || homedir();
  const env = buildCliSpawnEnv(bin, home);
  const invocation = createSpawnInvocation(bin, args, config.cwd, env);
  const child = spawn(invocation.file, invocation.args, invocation.options);

  const runtime = {
    key: runtimeKey(config),
    channelId: config.channelId,
    epoch: config.epoch,
    requestedSessionId: config.requestedSessionId,
    cwd: config.cwd,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    child: null,
    alive: false,
    stopped: false,
    sessionId: '',
    stdoutBuffer: '',
    stdoutDecoder: null,
    stderrTail: '',
    pendingRequests: new Map(),
    activeTurn: null,
    pendingSteers: [],
    inflightSteerIds: new Set(),
    seenSteerIds: new Set(),
    recentSteerIds: [],
    queue: { steering: [], followUp: [] },
  };
  attachProcess(runtime, child);
  RUNTIMES.set(runtime.key, runtime);

  try {
    const state = await queryState(runtime);
    runtime.sessionId = typeof state.sessionId === 'string' ? state.sessionId : '';
    if (!runtime.sessionId && config.requestedSessionId) {
      runtime.sessionId = config.requestedSessionId;
    }
    if (!isNonEmptySessionId(runtime.sessionId) && runtime.sessionId) {
      throw new Error('PI returned an invalid session id');
    }
    return runtime;
  } catch (error) {
    await stopRuntime(runtime);
    throw error;
  }
}

function needsRespawn(runtime, config) {
  if (runtime.cwd !== config.cwd
      || runtime.model !== config.model
      || runtime.reasoningEffort !== config.reasoningEffort) {
    return true;
  }
  if (config.requestedSessionId && runtime.sessionId
      && config.requestedSessionId !== runtime.sessionId) {
    return true;
  }
  return false;
}

async function ensureRuntime(config) {
  const key = runtimeKey(config);
  let runtime = RUNTIMES.get(key);
  if (isRuntimeUsable(runtime) && !needsRespawn(runtime, config)) {
    return runtime;
  }
  if (runtime) {
    await stopRuntime(runtime);
  }

  // A new epoch on the same channel replaces the old process instead of
  // letting stale runtimes accumulate until daemon shutdown.
  for (const [otherKey, other] of RUNTIMES) {
    if (other.channelId === config.channelId && otherKey !== key) {
      await stopRuntime(other);
    }
  }
  return createRuntime(config);
}

function createTurn(promptText) {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return {
    ids: createToolIds(),
    promptText,
    streamStarted: false,
    initialUserSeen: false,
    promptDisposition: null,
    settled: false,
    aborted: false,
    error: null,
    promise,
    resolve,
  };
}

/**
 * Execute one PI turn over the persistent RPC runtime.
 */
export async function sendMessagePersistent(params = {}) {
  const rejection = rejectInvalidResume(params.sessionId);
  if (rejection) return rejection;

  let runtime = null;
  let turn = null;
  let promptImagePaths = [];
  let streamStarted = false;

  try {
    const prepared = await preparePiPrompt(params.message, params.attachments);
    promptImagePaths = prepared.imagePaths;
    const config = runtimeConfig(params);
    runtime = await ensureRuntime(config);
    emitSessionId(runtime.sessionId || config.requestedSessionId);

    if (runtime.activeTurn && !runtime.activeTurn.settled) {
      throw new Error('PI runtime is already processing a turn');
    }

    turn = createTurn(prepared.promptText);
    runtime.activeTurn = turn;

    const response = await requestOk(runtime, 'prompt', { message: prepared.promptText });
    if (!turn.streamStarted) {
      turn.streamStarted = true;
      beginStream();
    }
    streamStarted = true;
    const disposition = response.data && typeof response.data.disposition === 'string'
      ? response.data.disposition : 'started';
    turn.promptDisposition = disposition;

    if (disposition === 'handled') {
      settleActiveTurn(runtime);
    } else {
      await turn.promise;
    }

    if (turn.aborted) {
      return { outcome: 'cancelled', error: 'User interrupted' };
    }
    if (turn.error) {
      emitSendError(turn.error, 'PI');
      return { outcome: 'error', error: turn.error };
    }
    return { outcome: 'completed' };
  } catch (error) {
    const message = error?.message || String(error);
    if (turn?.streamStarted) streamStarted = true;
    if (!streamStarted) {
      beginStream();
      streamStarted = true;
      if (turn) turn.streamStarted = true;
    }
    if (runtime && turn && runtime.activeTurn === turn) {
      settleActiveTurn(runtime, { aborted: false, error: message });
    }
    emitSendError(message, 'PI');
    return { outcome: 'error', error: message };
  } finally {
    await cleanupMaterializedImagePaths(promptImagePaths).catch(() => {});
    if (runtime && turn && runtime.activeTurn === turn) {
      runtime.activeTurn = null;
    }
    if (streamStarted) endStream();
  }
}

/**
 * Queue a native steer against the live PI turn.
 */
export async function steerPersistent(params = {}) {
  const steerId = typeof params.steerId === 'string' ? params.steerId.trim() : '';
  const fail = (reason) => ({ accepted: false, steerId, reason });
  if (!steerId) return fail('invalid_steer_id');

  const key = runtimeKey(params);
  const runtime = RUNTIMES.get(key);
  if (!isRuntimeUsable(runtime)) return fail('runtime_closed');
  if (params.sessionId && runtime.sessionId && params.sessionId !== runtime.sessionId) {
    return fail('session_mismatch');
  }
  if (runtime.seenSteerIds.has(steerId)
      || runtime.inflightSteerIds.has(steerId)
      || runtime.pendingSteers.some((record) => record.steerId === steerId)) {
    return fail('duplicate_steer_id');
  }
  const activeTurn = runtime.activeTurn;
  if (!activeTurn || activeTurn.settled) return fail('no_active_turn');
  runtime.inflightSteerIds.add(steerId);

  let record;
  try {
    let state;
    try {
      state = await queryState(runtime);
    } catch {
      return fail('runtime_closed');
    }
    if (state.isStreaming !== true || !isSameActiveTurn(runtime, activeTurn)) {
      return fail('no_active_turn');
    }
    if (params.sessionId && state.sessionId && state.sessionId !== params.sessionId) {
      return fail('session_mismatch');
    }
    if (!isRuntimeUsable(runtime) || RUNTIMES.get(key) !== runtime) {
      return fail('runtime_closed');
    }

    const prepared = await preparePiPrompt(params.message, params.attachments);
    if (!isRuntimeUsable(runtime) || RUNTIMES.get(key) !== runtime) {
      cleanupImages(prepared.imagePaths);
      return fail('runtime_closed');
    }
    if (!isSameActiveTurn(runtime, activeTurn)) {
      cleanupImages(prepared.imagePaths);
      return fail('no_active_turn');
    }
    record = {
      steerId,
      wireText: prepared.promptText,
      state: 'sending',
      disposition: null,
      imagePaths: prepared.imagePaths,
      acceptedAt: Date.now(),
    };
    runtime.pendingSteers.push(record);
  } finally {
    runtime.inflightSteerIds.delete(steerId);
  }

  let response;
  try {
    response = await request(runtime, 'steer', { message: record.wireText }, steerRequestTimeoutMs);
  } catch (error) {
    if (record.state === 'folded') {
      return { accepted: true, steerId, disposition: record.disposition || 'queued' };
    }
    if (record.state === 'undelivered') {
      runtime.pendingSteers = runtime.pendingSteers.filter((candidate) => candidate !== record);
      rememberSteerId(runtime, steerId);
      cleanupImages(record.imagePaths);
      record.imagePaths = [];
      return fail('no_active_turn');
    }
    if (error?.code === 'PI_NOT_WRITTEN') {
      runtime.pendingSteers = runtime.pendingSteers.filter((candidate) => candidate !== record);
      cleanupImages(record.imagePaths);
      return fail('runtime_closed');
    }
    // The steer command was written but its response was lost. Treat it like
    // Codex: keep the attempt pending and never requeue it as a definite reject.
    return { accepted: true, steerId, disposition: 'queued', deliveryUnconfirmed: true };
  }

  if (!response || response.success !== true) {
    if (record.state === 'folded') {
      return { accepted: true, steerId, disposition: record.disposition || 'queued' };
    }
    if (record.state === 'undelivered') {
      runtime.pendingSteers = runtime.pendingSteers.filter((candidate) => candidate !== record);
      rememberSteerId(runtime, steerId);
      cleanupImages(record.imagePaths);
      record.imagePaths = [];
      return fail('no_active_turn');
    }
    runtime.pendingSteers = runtime.pendingSteers.filter((candidate) => candidate !== record);
    cleanupImages(record.imagePaths);
    const message = String(response?.error || '');
    return fail(/not.*(stream|running)|idle/i.test(message) ? 'no_active_turn' : 'runtime_closed');
  }

  if (record.state === 'undelivered') {
    // clear_queue may remove the steer while its RPC response is still in
    // flight. The terminal undelivered receipt already won; do not report a
    // second accepted outcome for the same attempt.
    runtime.pendingSteers = runtime.pendingSteers.filter((candidate) => candidate !== record);
    rememberSteerId(runtime, steerId);
    cleanupImages(record.imagePaths);
    record.imagePaths = [];
    return fail('no_active_turn');
  }
  const disposition = response.data && typeof response.data.disposition === 'string'
    ? response.data.disposition : 'queued';
  record.disposition = disposition;
  if (record.state === 'sending') {
    record.state = disposition === 'queued' ? 'queued' : 'handled';
  }
  rememberSteerId(runtime, steerId);
  return { accepted: true, steerId, disposition };
}

/**
 * Probe whether the live runtime is streaming and can accept a steer.
 */
export async function getCapabilities(params = {}) {
  const runtime = RUNTIMES.get(runtimeKey(params));
  const epoch = runtime?.epoch || String(params.runtimeSessionEpoch || '');
  if (!isRuntimeUsable(runtime)) {
    return { steer: false, runtimeSessionEpoch: epoch };
  }
  if (params.sessionId && runtime.sessionId && params.sessionId !== runtime.sessionId) {
    return {
      steer: false,
      reason: 'session_mismatch',
      runtimeSessionEpoch: runtime.epoch,
      sessionId: runtime.sessionId,
    };
  }
  try {
    const state = await queryState(runtime);
    return {
      steer: state.isStreaming === true,
      runtimeSessionEpoch: runtime.epoch,
      sessionId: runtime.sessionId || (typeof state.sessionId === 'string' ? state.sessionId : ''),
    };
  } catch {
    return { steer: false, runtimeSessionEpoch: runtime.epoch };
  }
}

/**
 * Stop everything: clear queued steering first, then abort the active turn.
 */
export async function abortTurnPersistent(params = {}) {
  const runtime = RUNTIMES.get(runtimeKey(params));
  if (!isRuntimeUsable(runtime)) return { stopped: false };

  try {
    const cleared = await request(runtime, 'clear_queue', {}, ABORT_TIMEOUT_MS);
    if (cleared?.success === true) {
      const steering = Array.isArray(cleared.data?.steering) ? cleared.data.steering : [];
      for (const text of steering) {
        const record = runtime.pendingSteers.find((candidate) =>
          (candidate.state === 'queued' || candidate.state === 'sending'
            || candidate.state === 'handled')
          && candidate.wireText === text
        );
        if (!record) continue;
        record.state = 'undelivered';
        emitSteerResult(runtime, record, 'undelivered', { reason: 'cancelled' });
        cleanupImages(record.imagePaths);
        record.imagePaths = [];
      }
    }
  } catch {
    // clear_queue may be unavailable on older PI builds; abort still runs.
  }

  try {
    const response = await request(runtime, 'abort', {}, ABORT_TIMEOUT_MS);
    if (response?.success !== true) {
      throw new Error(response?.error || 'PI abort failed');
    }
  } catch {
    await stopRuntime(runtime);
  }
  return { stopped: true };
}

export async function resetRuntimePersistent(params = {}) {
  if (!params.channelId && !params.runtimeSessionEpoch && !params.sessionEpoch) {
    return { reset: 0 };
  }
  const runtime = RUNTIMES.get(runtimeKey(params));
  if (!runtime) return { reset: 0 };
  await stopRuntime(runtime);
  return { reset: 1 };
}

export async function shutdownPersistentRuntimes() {
  const runtimes = [...RUNTIMES.values()];
  await Promise.allSettled(runtimes.map((runtime) => stopRuntime(runtime)));
}

export function getRuntimeSnapshot() {
  const runtimes = [...RUNTIMES.values()];
  return {
    runtimeCount: runtimes.length,
    activeTurnCount: runtimes.filter((runtime) => Boolean(runtime.activeTurn)).length,
    streamingCount: runtimes.filter((runtime) => isRuntimeUsable(runtime)).length,
    pendingSteerCount: runtimes.reduce((total, runtime) => total + runtime.pendingSteers.length, 0),
  };
}

export const __testing = {
  runtimeKey,
  runtimeConfig,
  extractUserMessageText,
  getRuntimeCount: () => RUNTIMES.size,
  getRuntime: (params) => RUNTIMES.get(runtimeKey(params)),
  setSteerEventSink: (sink) => {
    steerEventSink = typeof sink === 'function' ? sink : null;
  },
  setSteerRequestTimeoutMs: (ms) => {
    steerRequestTimeoutMs = Number.isFinite(ms) && ms > 0 ? ms : REQUEST_TIMEOUT_MS;
  },
  async resetAll() {
    await shutdownPersistentRuntimes();
    steerEventSink = null;
    steerRequestTimeoutMs = REQUEST_TIMEOUT_MS;
  },
};
