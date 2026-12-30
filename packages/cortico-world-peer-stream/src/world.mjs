import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  assertLoopbackHost,
  assertLoopbackUrl,
  assertNonEmptyToken,
  extractBearerToken,
  loadOrCreateInboundToken,
  readTokenFile,
  redactSecrets,
  timingSafeTokenEqual,
} from './auth.mjs';
import {
  buildMainCallbackPayload,
  buildNeedsContinuePayload,
  formatHop, waitingForInput, continuationPaused,
  formatStartupUnreadSteerWakeText,
  MAX_ARTIFACTS, MAX_ARTIFACT_CHARS, MAX_NEXT_ACTION_CHARS, MAX_SUMMARY_CHARS,
  MAX_BODY_BYTES,
  REPORT_STATUSES, TASK_ID_RE,
  PeerTaskStore,
  protocolError,
  resolveArtifactRoot,
  sanitizeWorkerTag,
} from './protocol.mjs';

export { buildCallbackId, TASK_ID_RE } from './protocol.mjs';

export const ID = 'peer-stream';
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 7811;
export const DEFAULT_CALLBACK_URL = 'http://127.0.0.1:4321/v1/messages';
export const DEFAULT_CALLBACK_TIMEOUT_MS = 30000;
export const CALLBACK_TIMEOUT_ENV = 'PEER_STREAM_CALLBACK_TIMEOUT_MS';
export const MIN_CALLBACK_TIMEOUT_MS = 100;
export const MAX_CALLBACK_TIMEOUT_MS = 120000;
export const DEFAULT_IDLE_STALL_NOTIFY_MS = 8000;

const BUSY_RUN_PHASES = new Set(['delivering', 'model', 'tools']);
const envPromptPath = fileURLToPath(new URL('../ENV_PROMPT.md', import.meta.url));

const FENCE_FIELDS = ['assignmentRev', 'epoch', 'hop', 'reportSeq'];

function reportSpec(strictFence, verifyArtifacts, rooted = false) {
  return {
    name: 'peer_report',
    description: '回报派单。续派或修订后带该帧 assignmentRev，严格模式还需 epoch、hop 和 reportSeq（取 nextReportSeq）。同序同内容可重试。',
    tags: ['speak', 'flow'],
    parameters: {
      type: 'object',
      additionalProperties: false,
      required: ['taskId', 'status', 'summary', ...(strictFence ? FENCE_FIELDS : [])],
      properties: {
        taskId: { type: 'string', pattern: TASK_ID_RE.source },
        status: { type: 'string', enum: [...REPORT_STATUSES] },
        assignmentRev: { type: 'integer', minimum: 1 },
        epoch: { type: 'integer', minimum: 0 },
        hop: { type: 'integer', minimum: 1 },
        reportSeq: { type: 'integer', minimum: 1, description: '递增序号，对应 nextReportSeq。' },
        summary: { type: 'string', minLength: 1, maxLength: MAX_SUMMARY_CHARS },
        artifacts: {
          type: 'array', maxItems: MAX_ARTIFACTS,
          items: { type: 'string', minLength: 1, maxLength: MAX_ARTIFACT_CHARS },
          description: verifyArtifacts && rooted ? '提交工作区相对路径。done 核验文件或目录非空，网址仅作引用。'
            : verifyArtifacts ? '路径或引用。done 检查本地绝对路径是否存在且非空。' : '路径或引用。未启用文件检查。',
        },
        nextSuggestedAction: { type: 'string', maxLength: MAX_NEXT_ACTION_CHARS },
        awaitingAsync: { type: 'boolean', description: 'progress 等待异步结果时暂停空闲提醒。' },
      },
    },
  };
}

export const PEER_REPORT_SPEC = Object.freeze(reportSpec(false, true));

const TOOL_SUMMARIES = {
  peer_report: {
    zh: '向主脑回环接口汇报副流任务进展、请示、阻塞、失败或完工结果。',
    en: 'Report worker task progress, decision requests, blockers, failures, or completion back to the main brain.',
  },
};

/**
 * Renders pure static ENV_PROMPT with process-lifetime endpoint only.
 * Strips volatile per-task / per-hop / per-epoch / per-steer variables
 * so system[0] remains byte-identical across task transitions.
 */
export function renderStaticPeerEnvPrompt({ endpoint = 'http://127.0.0.1:0', template = null } = {}) {
  const source = typeof template === 'string' ? template : readFileSync(envPromptPath, 'utf8');
  return source.replaceAll('{{peer.endpoint}}', String(endpoint)).trim();
}

/**
 * Pure helper formatting volatile runtime telemetry into a compact single-line
 * HTML comment for ephemeral tail-only injection (never polluting system[0]).
 */
export function renderPeerGauge(snapshot = {}, { ctxRatio = null, round = null, maxRounds = null, bgJobs = [] } = {}) {
  const parts = [];
  if (Number.isFinite(ctxRatio)) {
    parts.push(`ctx=${Math.round(ctxRatio * 100)}%`);
  }
  if (Number.isInteger(round) && Number.isInteger(maxRounds)) {
    parts.push(`round=${round}/${maxRounds}`);
  }
  const active = snapshot?.activeTask ?? (snapshot?.taskId ? snapshot : null);
  const epoch = snapshot?.epoch ?? active?.epoch ?? 0;
  const steers = snapshot?.unreadSteerCount ?? 0;
  if (active) {
    const rev = active.assignmentRev ?? snapshot?.assignmentRev ?? 0;
    const hop = active.hop ?? 0;
    const taskEpoch = active.epoch ?? epoch;
    parts.push(`peer=${active.taskId}(rev=${rev},hop=${formatHop(hop, active.maxHops)},epoch=${taskEpoch},steers=${steers})`);
  } else {
    parts.push(`peer=idle(epoch=${epoch},steers=${steers})`);
  }
  if (Array.isArray(bgJobs) && bgJobs.length > 0) {
    const ids = bgJobs.slice(0, 3).map((j) => (typeof j === 'string' ? j : j.id)).join(',');
    parts.push(`bgJobs=${bgJobs.length}(${ids})`);
  } else {
    parts.push('bgJobs=0');
  }
  return `<!-- gauge: ${parts.join(' ')} -->`;
}

export function defaults() {
  return {
    enabled: false,
    host: DEFAULT_HOST,
    port: DEFAULT_PORT,
    tokenSecret: 'PEER_STREAM_TOKEN',
    tokenFile: '',
    callbackUrl: DEFAULT_CALLBACK_URL,
    callbackTokenSecret: 'PEER_CALLBACK_TOKEN',
    callbackTokenFile: '',
    callbackTimeoutMs: DEFAULT_CALLBACK_TIMEOUT_MS,
    idleStallNotifyMs: DEFAULT_IDLE_STALL_NOTIFY_MS,
    workerTag: '',
    stateFile: '',
    strictFence: false,
    verifyArtifacts: true,
  };
}

function resolveToken(ctx, { directKey, secretKey, fileKey, defaultSecretName, env }) {
  const cfg = ctx?.cfg ?? {};
  const direct = typeof cfg[directKey] === 'string' ? cfg[directKey].trim() : '';
  if (direct) return direct;
  const secretName = typeof cfg[secretKey] === 'string' && cfg[secretKey].trim()
    ? cfg[secretKey].trim()
    : defaultSecretName;
  if (typeof ctx?.secret === 'function') {
    const fromSecret = String(ctx.secret(secretName) ?? '').trim();
    if (fromSecret) return fromSecret;
  }
  const fromEnv = env?.[secretName]?.trim();
  if (fromEnv) return fromEnv;
  const filePath = typeof cfg[fileKey] === 'string' ? cfg[fileKey].trim() : '';
  if (filePath) return readTokenFile(filePath, { requirePrivateMode: true });
  return '';
}

function resolveSettings(ctx) {
  const cfg = { ...defaults(), ...(ctx?.cfg ?? {}) };
  const host = assertLoopbackHost(cfg.host ?? DEFAULT_HOST);
  const port = Number(cfg.port ?? DEFAULT_PORT);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
    throw protocolError('INVALID_PORT', 400, `port must be an integer in 0..65535; got ${cfg.port}`);
  }
  const callbackUrl = assertLoopbackUrl(cfg.callbackUrl ?? DEFAULT_CALLBACK_URL, 'callbackUrl').toString();
  const envTimeoutRaw = process.env[CALLBACK_TIMEOUT_ENV];
  const envTimeout = envTimeoutRaw !== undefined && String(envTimeoutRaw).trim() !== ''
    ? Number(envTimeoutRaw)
    : null;
  const configuredTimeout = Number(cfg.callbackTimeoutMs ?? DEFAULT_CALLBACK_TIMEOUT_MS);
  const callbackTimeoutMs = (
    Number.isFinite(envTimeout) && envTimeout > 0
  ) ? envTimeout : configuredTimeout;
  if (
    !Number.isSafeInteger(callbackTimeoutMs)
    || callbackTimeoutMs < MIN_CALLBACK_TIMEOUT_MS
    || callbackTimeoutMs > MAX_CALLBACK_TIMEOUT_MS
  ) {
    throw protocolError(
      'INVALID_CALLBACK_TIMEOUT',
      400,
      `callbackTimeoutMs must be in ${MIN_CALLBACK_TIMEOUT_MS}..${MAX_CALLBACK_TIMEOUT_MS}`,
    );
  }
  const idleStallNotifyMs = Number(cfg.idleStallNotifyMs ?? DEFAULT_IDLE_STALL_NOTIFY_MS);
  if (!Number.isSafeInteger(idleStallNotifyMs) || idleStallNotifyMs < 0 || idleStallNotifyMs > 600000) {
    throw protocolError('INVALID_IDLE_STALL_NOTIFY_MS', 400, 'idleStallNotifyMs must be in 0..600000');
  }
  const inboundToken = resolveToken(ctx, {
    directKey: 'token',
    secretKey: 'tokenSecret',
    fileKey: 'tokenFile',
    defaultSecretName: 'PEER_STREAM_TOKEN',
    env: process.env,
  });
  const customSecret = cfg.tokenSecret && cfg.tokenSecret !== 'PEER_STREAM_TOKEN';
  if (inboundToken || cfg.token !== undefined || customSecret || cfg.tokenFile) {
    assertNonEmptyToken(inboundToken, 'peer-stream inbound token');
  }
  const callbackToken = resolveToken(ctx, {
    directKey: 'callbackToken',
    secretKey: 'callbackTokenSecret',
    fileKey: 'callbackTokenFile',
    defaultSecretName: 'PEER_CALLBACK_TOKEN',
    env: process.env,
  });
  const baseDir = ctx?.dataDir || ctx?.botDir || process.cwd();
  const stateFile = typeof cfg.stateFile === 'string' && cfg.stateFile.trim()
    ? cfg.stateFile.trim()
    : join(baseDir, 'peer-stream-state.json');
  const workerTag = sanitizeWorkerTag(typeof cfg.workerTag === 'string' ? cfg.workerTag : '');
  const strictFence = cfg.strictFence === true;
  const verifyArtifacts = cfg.verifyArtifacts !== false;

  return {
    host,
    port,
    inboundToken,
    callbackUrl,
    callbackToken,
    callbackTimeoutMs,
    idleStallNotifyMs,
    workerTag,
    stateFile,
    strictFence,
    verifyArtifacts,
  };
}

function sendJson(res, status, payload, { close = false } = {}) {
  if (res.writableEnded) return;
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  };
  if (close) headers.connection = 'close';
  res.writeHead(status, headers);
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req, limit = MAX_BODY_BYTES) {
  const rawLength = req.headers['content-length'];
  if (rawLength !== undefined) {
    const declared = Number(rawLength);
    if (Number.isFinite(declared) && declared > limit) {
      req.resume();
      throw protocolError('BODY_TOO_LARGE', 413, `Request body exceeds ${limit} bytes`);
    }
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) {
      req.resume();
      throw protocolError('BODY_TOO_LARGE', 413, `Request body exceeds ${limit} bytes`);
    }
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    throw protocolError('INVALID_JSON', 400, 'Request body must be valid JSON');
  }
}

async function pushToHost(host, event, opts) {
  if (typeof host?.pushEvent === 'function') {
    return await host.pushEvent(event, opts);
  }
  if (typeof host?.push === 'function') {
    return await host.push(event, opts);
  }
  throw protocolError('HOST_UNAVAILABLE', 503, 'World host push interface is unavailable');
}

async function postCallback({ url, token, timeoutMs, payload, signal, secretsToRedact = [] }) {
  if (!token) {
    return {
      ok: false,
      error: 'CALLBACK_TOKEN_MISSING',
      status: null,
      message: 'Main brain callback token is not configured',
    };
  }
  const target = assertLoopbackUrl(url, 'callbackUrl');
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  try {
    const res = await fetch(target, {
      method: 'POST',
      headers: {
        'content-type': 'application/json; charset=utf-8',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
      signal: combinedSignal,
    });
    const rawText = await res.text();
    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {}
    if (!res.ok || parsed?.ok === false || parsed?.accepted === false || parsed?.state === 'rejected') {
      const code = parsed?.error || (res.ok ? 'CALLBACK_REJECTED' : `CALLBACK_HTTP_${res.status}`);
      const msg = redactSecrets(parsed?.message || rawText.slice(0, 240) || res.statusText, secretsToRedact);
      return { ok: false, error: redactSecrets(String(code), secretsToRedact), status: res.status, message: msg };
    }
    return { ok: true, status: res.status, body: parsed };
  } catch (error) {
    const isTimeout = error?.name === 'TimeoutError' || error?.code === 'ABORT_ERR';
    const rawMsg = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      error: isTimeout ? 'CALLBACK_TIMEOUT' : 'CALLBACK_REQUEST_FAILED',
      status: null,
      message: redactSecrets(rawMsg, secretsToRedact),
    };
  }
}

// A lost reply cannot establish whether the receiver committed the report.
function failureStatus(code, status) {
  if (code === 'CALLBACK_TIMEOUT' || code === 'CALLBACK_REQUEST_FAILED') {
    return { phase: 'unknown', outcome: 'unknown' };
  }
  if (code === 'CALLBACK_TOKEN_MISSING' || status === 401 || status === 403) {
    return { phase: 'blocked', outcome: 'needs_permission' };
  }
  if (status === 503) return { phase: 'blocked', outcome: 'unavailable' };
  if (status >= 500) return { phase: 'failed', outcome: 'failed' };
  return { phase: 'blocked', outcome: 'rejected' };
}

function errorPayload(error, secrets, fallback) {
  const code = error?.code || fallback;
  const extra = {};
  for (const key of ['missing', 'empty', 'expected', 'got', 'nextReportSeq']) {
    if (error?.[key] !== undefined) extra[key] = error[key];
  }
  return {
    ok: false, ...failureStatus(code, error?.status ?? 500),
    error: code, ...extra, message: redactSecrets(error?.message || String(error), secrets),
  };
}

function peerConfigGroup(zh) {
  const owner = `world:${ID}`;
  const field = (type, title, description, extra = {}) => ({
    type,
    title,
    description,
    'x-hot': false,
    ...extra,
  });
  return {
    id: owner,
    owner,
    schema: {
      type: 'object',
      title: zh ? '主副事件流桥接' : 'Peer Event Stream Bridge',
      description: zh
        ? '仅绑定本地回环地址接收主脑派单/纠偏/取消指令，并向主脑本地回环回调回报状态。'
        : 'Binds exclusively on a loopback address for main-brain dispatch/steer/cancel and callback reporting.',
      properties: {
        'worlds.peer-stream.host': field('string', zh ? '监听地址（仅限回环）' : 'Listen Host (loopback only)',
          zh ? '仅允许 127.0.0.1、::1 或 localhost。' : 'Only 127.0.0.1, ::1, or localhost is permitted.'),
        'worlds.peer-stream.port': field('integer', zh ? '监听端口' : 'Listen Port',
          zh ? '副流回环端口（默认 7811）。' : 'Loopback HTTP port (default 7811).', { minimum: 0, maximum: 65535 }),
        'worlds.peer-stream.tokenSecret': field('string', zh ? '入站鉴权密钥名' : 'Inbound Token Secret Name',
          zh ? '从 .env 读取的入站 Bearer 密钥名（默认 PEER_STREAM_TOKEN）。' : 'Env secret name for inbound Bearer auth.'),
        'worlds.peer-stream.tokenFile': field('string', zh ? '入站密钥文件路径' : 'Inbound Token File',
          zh ? '可选密钥文件路径（POSIX 0600）。' : 'Optional token file path (POSIX 0600).'),
        'worlds.peer-stream.callbackUrl': field('string', zh ? '主脑回调 URL' : 'Main Brain Callback URL',
          zh ? '主脑接收副流回报的回环地址（默认 http://127.0.0.1:4321/v1/messages）。' : 'Loopback callback endpoint on main brain.'),
        'worlds.peer-stream.callbackTokenSecret': field('string', zh ? '回调鉴权密钥名' : 'Callback Token Secret Name',
          zh ? '向主脑回调使用的密钥名（默认 PEER_CALLBACK_TOKEN）。' : 'Env secret name for callback Bearer auth.'),
        'worlds.peer-stream.callbackTokenFile': field('string', zh ? '回调密钥文件路径' : 'Callback Token File',
          zh ? '可选回调密钥文件路径（POSIX 0600）。' : 'Optional callback token file path (POSIX 0600).'),
        'worlds.peer-stream.callbackTimeoutMs': field('integer', zh ? '回调超时（毫秒）' : 'Callback Timeout (ms)',
          zh ? '向主脑回调 HTTP 超时时间（默认 30000；可用环境变量 PEER_STREAM_CALLBACK_TIMEOUT_MS 覆盖）。' : 'HTTP timeout for callback requests (default 30000; env PEER_STREAM_CALLBACK_TIMEOUT_MS overrides).', { minimum: 100, maximum: 120000 }),
        'worlds.peer-stream.idleStallNotifyMs': field('integer', zh ? '空闲停滞提醒防抖（毫秒）' : 'Idle-While-Running Notify Debounce (ms)',
          zh ? '任务空闲后延迟发 needs_continue。等待决策或异步结果时暂停。0 同时关闭即时补叫，默认 8000。' : 'Delay needs_continue on idle (default 8000 ms). Decision and async waits pause reminders. Zero also disables immediate nudges.', { minimum: 0, maximum: 600000 }),
        'worlds.peer-stream.workerTag': field('string', zh ? '节点标识（回调防碰撞）' : 'Worker Instance Tag',
          zh ? '可选：留空时自动按监听端口生成 p<port>，用于隔离多副流回调消息 ID。' : 'Optional worker tag for callback ID isolation (defaults to p<port>).'),
        'worlds.peer-stream.stateFile': field('string', zh ? '状态文件路径' : 'State File Path',
          zh ? '留空时默认保存在 <dataDir>/peer-stream-state.json。' : 'Defaults to <dataDir>/peer-stream-state.json.'),
        'worlds.peer-stream.strictFence': field('boolean', zh ? '严格四元组栅栏校验' : 'Strict 4-Tuple Fence Mode',
          zh ? '开启后 peer_report 工具也强制要求传齐 assignmentRev/epoch/hop/reportSeq（默认关闭以兼容旧调用方）。' : 'When true, peer_report also requires all 4 fence fields (assignmentRev, epoch, hop, reportSeq).'),
        'worlds.peer-stream.verifyArtifacts': field('boolean', zh ? '结单产物落盘核验' : 'Verify Done Artifacts',
          zh ? '开启后 peer_report(status="done") 会校验本地绝对路径产物存在且非空（默认开启）。' : 'When true, peer_report(status="done") verifies declared local paths exist and are non-empty (default true).'),
      },
    },
  };
}

export class PeerStreamWorld {
  id = ID;

  constructor(ctx) {
    this.ctx = ctx;
    this.artifactRoot = resolveArtifactRoot(ctx?.artifactRoot);
    this.host = null;
    this.server = null;
    this.settings = null;
    this.store = null;
    this.runPhase = null;
    this.boundAddress = null;
    this.lifecycle = Promise.resolve();
    this.sawBusyForCurrentHop = false;
    this.idleWhileRunningSince = null;
    this.nudgeWhenIdle = false;
    this.idleStallTimer = null;
    this.stallNotifyInFlightKey = null;
    this.reportInFlightCount = 0;
    this.stallNotifyAbort = null;
    this.awaitingPostSteerExitFromTools = false;
    this.unsettledSteerIds = new Set();
    this.hostUsesSettledHook = false;
    this.lastTurnEnded = null;
    this.autoNudgeCountForHop = 0;
    this.sawToolsInCurrentTurn = false;
    this.sawReportInCurrentTurn = false;
  }

  enqueue(work) {
    const next = this.lifecycle.then(work);
    this.lifecycle = next.catch(() => {});
    return next;
  }

  address() {
    return this.boundAddress;
  }

  getWorkerTag() {
    if (this.settings?.workerTag) return this.settings.workerTag;
    const port = this.boundAddress?.port ?? this.settings?.port;
    if (Number.isSafeInteger(port) && port > 0) return `p${port}`;
    return '';
  }

  clearIdleStallTimer() {
    if (this.idleStallTimer) {
      clearTimeout(this.idleStallTimer);
      this.idleStallTimer = null;
    }
  }

  clearIdleStallTracking({ resetSawBusy = false } = {}) {
    this.clearIdleStallTimer();
    this.idleWhileRunningSince = null;
    this.nudgeWhenIdle = false;
    if (resetSawBusy) {
      this.sawBusyForCurrentHop = false;
      this.autoNudgeCountForHop = 0;
      this.sawToolsInCurrentTurn = false;
      this.sawReportInCurrentTurn = false;
    }
  }

  scheduleIdleStallCheck(taskId, expectedAssignmentRev, expectedEpoch, expectedHop) {
    const delayMs = this.settings?.idleStallNotifyMs ?? DEFAULT_IDLE_STALL_NOTIFY_MS;
    if (delayMs <= 0 || this.idleStallTimer || this.reportInFlightCount > 0) return;
    const timer = setTimeout(() => {
      if (this.idleStallTimer === timer) this.idleStallTimer = null;
      void this.sendNeedsContinueNotification(taskId, expectedAssignmentRev, expectedEpoch, expectedHop);
    }, delayMs);
    timer.unref?.();
    this.idleStallTimer = timer;
  }

  rescheduleIdleStallIfNeeded() {
    if (this.reportInFlightCount > 0) return;
    if (this.runPhase?.state !== 'idle' || this.runPhase.failure || !this.sawBusyForCurrentHop) return;
    const activeTask = this.store?.activeTask() ?? null;
    if (
      !activeTask
      || activeTask.status !== 'running'
      || continuationPaused(activeTask)
      || activeTask.needsContinueNotifiedHop === activeTask.hop
      || activeTask.needsContinueNotifiedAt
    ) {
      return;
    }
    if (this.idleWhileRunningSince === null) {
      this.idleWhileRunningSince = Date.now();
    }
    this.scheduleIdleStallCheck(
      activeTask.taskId,
      activeTask.assignmentRev,
      activeTask.epoch,
      activeTask.hop,
    );
  }

  onRunPhase(phase) {
    if (!phase || typeof phase.state !== 'string') return;
    const prevState = this.runPhase?.state ?? null;
    this.runPhase = phase;

    const state = phase.state;
    const activeTask = this.store?.activeTask() ?? null;

    if (BUSY_RUN_PHASES.has(state)) {
      this.sawBusyForCurrentHop = true;
      this.clearIdleStallTracking();
    } else if (state === 'backoff' || state === 'handoff') {
      this.clearIdleStallTracking();
    }

    if (state !== 'tools') {
      this.awaitingPostSteerExitFromTools = false;
    } else {
      this.sawToolsInCurrentTurn = true;
      if (!this.awaitingPostSteerExitFromTools && activeTask) {
        const unsettledIds = this.hostUsesSettledHook ? this.unsettledSteerIds : null;
        this.store.markPendingSteersDelivered(activeTask.taskId, { readBy: 'tools', unsettledIds });
      }
    }

    if (state === 'idle') {
      // Core may signal a failed turn through idle.failure only after onTurnEnded.
      if (phase.failure) {
        this.clearIdleStallTracking();
        return;
      }
      this.flushIdleNudge(activeTask);
      if (
        activeTask
        && !continuationPaused(activeTask)
        && this.sawBusyForCurrentHop
        && activeTask.needsContinueNotifiedHop !== activeTask.hop
      ) {
        if (prevState !== 'idle' || this.idleWhileRunningSince === null) {
          this.idleWhileRunningSince = Date.now();
        }
        this.scheduleIdleStallCheck(
          activeTask.taskId,
          activeTask.assignmentRev,
          activeTask.epoch,
          activeTask.hop,
        );
      }
    }
  }

  onTurnEnded(context) {
    const kind = context?.kind ?? 'normal';
    this.lastTurnEnded = {
      at: new Date().toISOString(),
      kind,
      incompleteReason: context?.incompleteReason ?? null,
    };
    const hadTools = this.sawToolsInCurrentTurn;
    const hadReport = this.sawReportInCurrentTurn;
    this.sawToolsInCurrentTurn = false;
    this.sawReportInCurrentTurn = false;
    this.nudgeWhenIdle = this.sawBusyForCurrentHop && !hadTools && !hadReport && kind === 'normal';
    if (this.runPhase?.state === 'idle') this.flushIdleNudge(this.store?.activeTask());
  }

  flushIdleNudge(activeTask) {
    if (!this.nudgeWhenIdle) return;
    this.nudgeWhenIdle = false;
    if (
      this.host
      && activeTask
      && activeTask.status === 'running'
      && !continuationPaused(activeTask)
      && this.settings?.idleStallNotifyMs !== 0
      && !this.runPhase?.failure
      && this.autoNudgeCountForHop < 1
    ) {
      this.autoNudgeCountForHop += 1;
      const nextReportSeq = (activeTask.reportSeq ?? 0) + 1;
      const wakeText = `[机械层提醒 task=${activeTask.taskId} assignmentRev=${activeTask.assignmentRev} epoch=${activeTask.epoch} hop=${formatHop(activeTask.hop, activeTask.maxHops)} nextReportSeq=${nextReportSeq}] 任务尚未结单，本轮未记录 peer_report 回执。`;
      void this.pushTaskWakeEvent(this.host, {
        task: activeTask,
        eventType: 'peer.steer',
        trigger: 'flush',
        wakeText,
        extraMeta: { kind: 'auto_nudge', nudgeCount: this.autoNudgeCountForHop },
      }).catch((err) => {
        this.host?.log?.warn?.('peer-stream.auto_nudge_failed', {
          taskId: activeTask.taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
    }
  }

  onHandoffEnded() {}

  onEventsSettled(events, outcome) {
    if (!Array.isArray(events) || events.length === 0) return;
    this.hostUsesSettledHook = true;
    for (const ev of events) {
      const ids = [];
      if (typeof ev?.meta?.steerId === 'string') ids.push(ev.meta.steerId);
      if (Array.isArray(ev?.meta?.recoverySteerIds)) {
        for (const id of ev.meta.recoverySteerIds) {
          if (typeof id === 'string') ids.push(id);
        }
      }
      if (outcome === 'delivered') {
        for (const id of ids) this.unsettledSteerIds.delete(id);
      }
    }
  }

  computeStallStatus(snap) {
    const active = snap?.activeTask;
    if (!active || active.status !== 'running') {
      return { idleWhileRunningMs: 0, needsContinue: false, awaitingAsync: false };
    }
    const awaitingAsync = Boolean(active.awaitingAsync);
    if (continuationPaused(active) || this.runPhase?.failure) {
      return { idleWhileRunningMs: 0, needsContinue: false, awaitingAsync };
    }
    const isIdle = this.runPhase?.state === 'idle';
    const idleWhileRunningMs = isIdle && this.idleWhileRunningSince !== null
      ? Math.max(0, Date.now() - this.idleWhileRunningSince)
      : 0;
    const threshold = this.settings?.idleStallNotifyMs ?? DEFAULT_IDLE_STALL_NOTIFY_MS;
    const thresholdElapsed = threshold > 0 && isIdle && this.idleWhileRunningSince !== null && idleWhileRunningMs >= threshold;
    const needsContinue = Boolean(active.needsContinueNotifiedAt) || thresholdElapsed;
    return { idleWhileRunningMs, needsContinue, awaitingAsync: false };
  }

  envPromptVars() {
    const addr = this.boundAddress;
    const host = addr?.address ?? this.ctx?.cfg?.host ?? DEFAULT_HOST;
    const port = addr?.port ?? this.ctx?.cfg?.port ?? DEFAULT_PORT;
    return {
      'peer.endpoint': `http://${host.includes(':') ? `[${host}]` : host}:${port}`,
    };
  }

  webUi(language = 'zh') {
    const zh = language === 'zh' || language === 'zh-Hant';
    const snap = this.store?.statusSnapshot();
    const active = snap?.activeTask;
    const running = Boolean(this.server && this.boundAddress);
    return {
      label: zh ? '自我进化 · 反向汇报' : 'Self Evolution · Reverse Report',
      lamps: [{
        label: zh ? '回环桥' : 'Loopback Bridge',
        state: running ? 'online' : 'offline',
        hint: running
          ? `${this.boundAddress.address}:${this.boundAddress.port}`
          : (zh ? '未启动' : 'Offline'),
      }],
      badges: [
        { label: zh ? '活跃任务' : 'Active Task', value: active ? active.taskId : (zh ? '空闲' : 'Idle'), tone: active ? 'on' : 'plain' },
        { label: 'Rev', value: snap?.assignmentRev ?? 0, tone: 'plain' },
        { label: 'Epoch', value: snap?.epoch ?? 0, tone: 'plain' },
        { label: zh ? '未读 Steer' : 'Unread Steers', value: snap?.unreadSteerCount ?? 0, tone: (snap?.unreadSteerCount ?? 0) > 0 ? 'on' : 'plain' },
        { label: zh ? '累计跳数' : 'Total Hops', value: snap?.totalHops ?? 0, tone: 'plain' },
        { label: zh ? '最近回报' : 'Last Report', value: snap?.lastReportAt ?? '-', tone: 'plain' },
      ],
      config: [peerConfigGroup(zh)],
      promptDocs: [{
        key: 'worlds.peer-stream.envPrompt',
        title: zh ? '自我进化 · 反向汇报 · 环境提示词' : 'Self Evolution · Reverse Report · Environment Prompt',
        description: zh
          ? '派单回报的适用范围与回执含义。'
          : 'Scope of peer reports and the meaning of their receipts.',
        path: envPromptPath,
        role: 'envPrompt',
        vars: [
          { name: 'peer.endpoint', description: zh ? '当前回环监听地址。' : 'Bound loopback endpoint.' },
        ],
      }],
    };
  }

  tools() {
    const config = this.settings ?? this.ctx?.cfg;
    const strict = config?.strictFence === true;
    const spec = reportSpec(strict, config?.verifyArtifacts !== false, Boolean(this.artifactRoot));
    if (!strict && typeof this.ctx?.reportFenceForCall === 'function') {
      spec.description = '回报当前派单，宿主按本次工具调用绑定任务版本和报告序号。';
      for (const field of FENCE_FIELDS) delete spec.parameters.properties[field];
    }
    return [
      {
        ...spec,
        handler: async (args, context) => this.handlePeerReport(args, context),
      },
    ];
  }

  async sendNeedsContinueNotification(taskId, expectedAssignmentRev, expectedEpoch, expectedHop) {
    const key = `${taskId}:${expectedAssignmentRev}:${expectedEpoch}:${expectedHop}`;
    if (this.stallNotifyInFlightKey === key) return;
    if (this.reportInFlightCount > 0) return;
    const settings = this.settings;
    const store = this.store;
    if (!this.host || !this.server || !settings || !store || !settings.callbackToken) return;
    if (this.runPhase?.state !== 'idle' || this.runPhase.failure) return;
    const task = store.state.tasks[taskId];
    if (
      !task
      || task.status !== 'running'
      || task.assignmentRev !== expectedAssignmentRev
      || task.epoch !== expectedEpoch
      || task.hop !== expectedHop
      || continuationPaused(task)
      || task.needsContinueNotifiedHop === expectedHop
      || task.needsContinueNotifiedAt
    ) {
      return;
    }

    this.stallNotifyInFlightKey = key;
    try {
      const { seq, fence } = store.allocateNeedsContinueFence(
        taskId,
        expectedAssignmentRev,
        expectedEpoch,
        expectedHop,
      );
      const unreadSteerCount = store.unreadSteers(taskId).length;
      const payload = buildNeedsContinuePayload({
        taskId: task.taskId,
        seq,
        assignmentRev: fence.assignmentRev,
        hop: task.hop,
        maxHops: task.maxHops,
        epoch: task.epoch,
        workerTag: this.getWorkerTag(),
        unreadSteerCount,
      });
      const result = await postCallback({
        url: settings.callbackUrl,
        token: settings.callbackToken,
        timeoutMs: settings.callbackTimeoutMs,
        payload,
        signal: this.stallNotifyAbort?.signal,
        secretsToRedact: [settings.inboundToken, settings.callbackToken],
      });
      if (store !== this.store || !this.host) return;
      const outcome = store.recordNeedsContinueNotifyResult(taskId, {
        fence,
        ok: result.ok,
        reportId: payload.id,
        error: result.ok ? null : result.error,
      });
      if (outcome?.rejected) {
        this.host?.log?.warn?.('peer-stream.needs_continue_stale_ack_rejected', {
          taskId,
          code: outcome.code,
          fence,
        });
      } else if (!result.ok) {
        this.host?.log?.warn?.('peer-stream.needs_continue_notify_failed', {
          taskId,
          assignmentRev: expectedAssignmentRev,
          epoch: expectedEpoch,
          hop: expectedHop,
          error: result.error,
        });
      }
    } catch (error) {
      this.host?.log?.warn?.('peer-stream.needs_continue_notify_failed', {
        taskId,
        assignmentRev: expectedAssignmentRev,
        epoch: expectedEpoch,
        hop: expectedHop,
        error: error?.code || (error instanceof Error ? error.message : String(error)),
      });
    } finally {
      if (this.stallNotifyInFlightKey === key) {
        this.stallNotifyInFlightKey = null;
      }
    }
  }

  async sendBlockedNotification(task, attemptedHop) {
    const settings = this.settings;
    const store = this.store;
    if (!settings || !store || !settings.callbackToken) return;
    const { seq, fence } = store.allocateBlockedNotifyFence(task.taskId);
    const payload = buildMainCallbackPayload({
      taskId: task.taskId,
      seq,
      status: 'blocked',
      assignmentRev: fence.assignmentRev,
      hop: task.hop,
      maxHops: task.maxHops,
      epoch: task.epoch,
      workerTag: this.getWorkerTag(),
      summary: `HOP_LIMIT_EXCEEDED: attempted hop ${attemptedHop} exceeded maxHops ${task.maxHops}; worker stopped accepting hops for ${task.taskId}.`,
      nextSuggestedAction: 'Inspect worker state or dispatch a fresh taskId if more work is required.',
    });
    const result = await postCallback({
      url: settings.callbackUrl,
      token: settings.callbackToken,
      timeoutMs: settings.callbackTimeoutMs,
      payload,
      secretsToRedact: [settings.inboundToken, settings.callbackToken],
    });
    if (store !== this.store || !this.host) return;
    const outcome = store.recordBlockedNotifyResult(task.taskId, {
      fence,
      ok: result.ok,
      reportId: payload.id,
      error: result.ok ? null : result.error,
    });
    if (outcome?.rejected) {
      this.host?.log?.warn?.('peer-stream.blocked_notify_stale_ack_rejected', {
        taskId: task.taskId,
        code: outcome.code,
        fence,
      });
    } else if (!result.ok) {
      this.host?.log?.warn?.('peer-stream.blocked_notify_failed', {
        taskId: task.taskId,
        error: result.error,
      });
    }
  }

  async submitReport(rawArgs, { requireFence = false, signal = undefined } = {}) {
    if (!this.host || !this.settings || !this.store) {
      throw protocolError('PEER_STREAM_NOT_STARTED', 503, 'peer-stream world is not running');
    }
    // An HTTP callback can outlive stop/start. Never finalize against the
    // replacement store, even when its counters happen to start at one again.
    const store = this.store;
    this.clearIdleStallTimer();
    this.reportInFlightCount += 1;
    try {
      return await this._submitReportInner(store, rawArgs, { requireFence, signal });
    } finally {
      if (this.store === store) {
        this.reportInFlightCount = Math.max(0, this.reportInFlightCount - 1);
        this.rescheduleIdleStallIfNeeded();
      }
    }
  }

  async _submitReportInner(store, rawArgs, { requireFence = false, signal = undefined } = {}) {
    const prepared = store.prepareReport(rawArgs, {
      requireFence,
      verifyArtifacts: this.settings.verifyArtifacts !== false,
      artifactRoot: this.artifactRoot,
    });
    if (prepared.idempotent) {
      this.sawReportInCurrentTurn = true;
      return {
        ok: true,
        statusCode: 200,
        payload: {
          ok: true,
          idempotent: true,
          // Old journals predate phase/outcome and artifact evidence.
          phase: 'accepted',
          outcome: 'pending',
          ...prepared.receipt,
        },
      };
    }

    const { input, fence, signature, assignmentRev, epoch, hop, maxHops, seq, artifactCheck } = prepared;
    const payload = buildMainCallbackPayload({
      taskId: input.taskId,
      seq,
      status: input.status,
      assignmentRev,
      hop,
      maxHops,
      epoch,
      workerTag: this.getWorkerTag(),
      summary: input.summary,
      artifacts: input.artifacts,
      artifactCheck,
      nextSuggestedAction: input.nextSuggestedAction,
    });

    const result = await postCallback({
      url: this.settings.callbackUrl,
      token: this.settings.callbackToken,
      timeoutMs: this.settings.callbackTimeoutMs,
      payload,
      signal,
      secretsToRedact: [this.settings.inboundToken, this.settings.callbackToken],
    });

    if (store !== this.store || !this.host) {
      throw protocolError('STALE_WORKER', 409, 'The worker restarted while the report was in flight.');
    }
    const finalOutcome = store.finalizeReport(input.taskId, {
      fence,
      ok: result.ok,
      status: input.status,
      awaitingAsync: input.awaitingAsync,
      artifactCheck,
      reportId: payload.id,
      callbackStatus: result.status,
      serverSeq: result.body?.server_seq ?? null,
      signature,
      error: result.ok ? null : result.error,
    });

    if (finalOutcome.rejected) {
      this.host?.log?.warn?.('peer-stream.report_stale_ack_rejected', {
        taskId: input.taskId,
        code: finalOutcome.code,
        fence,
        expected: finalOutcome.expected,
      });
      return {
        ok: false,
        statusCode: 409,
        payload: {
          ok: false,
          phase: 'blocked', outcome: 'rejected',
          error: finalOutcome.code,
          fenceRejected: true,
          taskId: input.taskId,
          assignmentRev,
          epoch,
          hop,
          seq,
          reportSeq: seq,
          expected: finalOutcome.expected,
          got: finalOutcome.got,
          message: `Report commit rejected by 4-tuple fence (${finalOutcome.code})`,
        },
      };
    }

    if (finalOutcome.accepted) {
      this.sawReportInCurrentTurn = true;
      if (!this.store.activeTask()) {
        this.clearIdleStallTracking({ resetSawBusy: true });
        this.unsettledSteerIds.clear();
      } else if (waitingForInput(this.store.activeTask())) {
        this.clearIdleStallTracking();
      }
      return {
        ok: true,
        statusCode: 200,
        payload: {
          ok: true,
          idempotent: false,
          ...finalOutcome.receipt,
        },
      };
    }

    return {
      ok: false,
      statusCode: result.status && result.status < 400 ? 409 : (result.status || 502),
      payload: {
        ok: false,
        ...failureStatus(result.error, result.status),
        error: result.error,
        status: result.status,
        taskId: input.taskId,
        assignmentRev,
        epoch,
        hop,
        seq,
        reportSeq: seq,
        message: result.message,
        ...(result.error === 'CALLBACK_TIMEOUT'
          ? { retryable: true, retryReportSeq: seq, retryHint: 'Outcome unknown: safely retry peer_report with the same reportSeq (same or revised summary).' }
          : {}),
      },
    };
  }

  async handlePeerReport(args, context) {
    if (!this.host || !this.settings || !this.store) {
      return {
        text: JSON.stringify({ ok: false, phase: 'blocked', outcome: 'unavailable', error: 'PEER_STREAM_NOT_STARTED', message: 'peer-stream world is not running' }),
        failed: true,
      };
    }
    try {
      const strict = this.settings.strictFence;
      // RunPhase.round restarts per batch. Only a host that owns the input
      // for this exact call can supply its snapshot. Never read activeTask
      // here to fill a missing assignment after an interrupt.
      const resolve = this.ctx?.reportFenceForCall;
      if (!strict && typeof resolve === 'function') {
        const fence = context?.callId && Number.isSafeInteger(context.round)
          ? resolve.call(this.ctx, { role: context.role, round: context.round, callId: context.callId })
          : null;
        if (!fence || fence.taskId !== args?.taskId || !FENCE_FIELDS.every(k => Number.isSafeInteger(fence[k]))) {
          throw protocolError('ASSIGNMENT_REQUIRED', 409, 'No matching task in the host call snapshot.');
        }
        args = { ...args };
        for (const key of FENCE_FIELDS) {
          if (args[key] !== undefined && args[key] !== fence[key]) {
            throw protocolError('ASSIGNMENT_MISMATCH', 409, `${key} differs from the host call snapshot.`);
          }
          args[key] = fence[key];
        }
      }
      const outcome = await this.submitReport(args, {
        requireFence: Boolean(strict),
        signal: context?.signal,
      });
      if (!outcome.ok) {
        return {
          text: JSON.stringify(outcome.payload),
          failed: true,
        };
      }
      return JSON.stringify(outcome.payload);
    } catch (error) {
      return {
        text: JSON.stringify(errorPayload(error, [this.settings?.inboundToken, this.settings?.callbackToken], 'INVALID_REPORT')),
        failed: true,
      };
    }
  }

  async pushTaskWakeEvent(host, { task, eventType, trigger, wakeText, extraMeta = {} }) {
    const snap = this.store?.statusSnapshot() ?? {
      epoch: task.epoch,
      assignmentRev: task.assignmentRev,
      activeTask: task.status === 'running' ? task : null,
      unreadSteerCount: 0,
    };
    const gauge = renderPeerGauge(snap);
    const trimmed = String(wakeText ?? '').trimEnd();
    const textWithGauge = trimmed ? `${trimmed}\n${gauge}` : gauge;

    return await pushToHost(
      host,
      {
        source: this.id,
        type: eventType,
        origin: 'internal',
        ts: new Date().toISOString(),
        senderKey: task.taskId,
        text: textWithGauge,
        meta: {
          taskId: task.taskId,
          kind: extraMeta.kind ?? task.lastKind,
          attempt: task.attempt,
          assignmentRev: task.assignmentRev,
          hop: task.hop,
          maxHops: task.maxHops,
          epoch: task.epoch,
          lastReportSeq: task.lastReportSeq ?? 0,
          nextReportSeq: (task.reportSeq ?? 0) + 1,
          ...extraMeta,
        },
      },
      { trigger },
    );
  }

  async handleHttpRequest(req, res) {
    const secrets = [this.settings.inboundToken, this.settings.callbackToken];
    try {
      const token = extractBearerToken(req.headers.authorization);
      if (!timingSafeTokenEqual(token, this.settings.inboundToken)) {
        sendJson(res, 401, { ok: false, phase: 'blocked', outcome: 'needs_permission', error: 'UNAUTHORIZED', message: 'Valid Bearer token required' });
        return;
      }

      const url = new URL(req.url || '/', 'http://127.0.0.1');
      if (req.method === 'GET' && (url.pathname === '/v1/status' || url.pathname === '/status')) {
        const snap = this.store.statusSnapshot();
        const { idleWhileRunningMs, needsContinue, awaitingAsync } = this.computeStallStatus(snap);
        sendJson(res, 200, {
          ok: true,
          runPhase: this.runPhase ?? null,
          idleWhileRunningMs,
          needsContinue,
          awaitingAsync,
          lastTurnEnded: this.lastTurnEnded,
          address: this.boundAddress
            ? { host: this.boundAddress.address, port: this.boundAddress.port }
            : null,
          ...snap,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/tasks') {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const outcome = this.store.applyTaskAction(body);
        if (outcome.limitExceeded) {
          if (outcome.shouldNotifyBlocked) {
            await this.sendBlockedNotification(outcome.task, outcome.attemptedHop);
          }
          sendJson(res, 409, {
            ok: false,
            error: 'HOP_LIMIT_EXCEEDED',
            message: `Task ${outcome.task.taskId} exceeded maxHops (${outcome.task.maxHops})`,
            task: outcome.task,
          });
          return;
        }
        if (outcome.shouldWake) {
          this.clearIdleStallTracking({ resetSawBusy: true });
          if (outcome.steer?.id) {
            this.unsettledSteerIds.add(outcome.steer.id);
            if (this.runPhase?.state === 'tools') {
              this.awaitingPostSteerExitFromTools = true;
            }
          }
          if (outcome.task.status === 'cancelled') {
            this.unsettledSteerIds.clear();
          }
          await this.pushTaskWakeEvent(this.host, {
            task: outcome.task,
            eventType: outcome.eventType,
            trigger: outcome.trigger,
            wakeText: outcome.wakeText,
            extraMeta: outcome.steer?.id ? { steerId: outcome.steer.id } : {},
          });
        }
        sendJson(res, 200, {
          ok: true,
          trigger: outcome.trigger ?? null,
          alreadyTerminal: Boolean(outcome.alreadyTerminal),
          task: outcome.task,
        });
        return;
      }

      if (req.method === 'POST' && url.pathname === '/v1/cancel') {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const outcome = this.store.cancelTask(body);
        if (outcome.shouldWake) {
          this.clearIdleStallTracking({ resetSawBusy: true });
          this.unsettledSteerIds.clear();
          await this.pushTaskWakeEvent(this.host, {
            task: outcome.task,
            eventType: outcome.eventType,
            trigger: 'interrupt',
            wakeText: outcome.wakeText,
            extraMeta: { kind: 'cancel' },
          });
        }
        sendJson(res, 200, {
          ok: true,
          trigger: outcome.shouldWake ? 'interrupt' : null,
          alreadyTerminal: Boolean(outcome.alreadyTerminal),
          task: outcome.task,
        });
        return;
      }

      if (req.method === 'POST' && (url.pathname === '/v1/report' || url.pathname === '/report')) {
        const body = await readJsonBody(req, MAX_BODY_BYTES);
        const outcome = await this.submitReport(body, { requireFence: true });
        sendJson(res, outcome.statusCode, outcome.payload);
        return;
      }

      sendJson(res, 404, { ok: false, error: 'NOT_FOUND' });
    } catch (error) {
      const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 599
        ? error.status
        : 500;
      sendJson(res, status, errorPayload(error, secrets, 'INTERNAL_ERROR'), { close: status === 413 });
    }
  }

  async requeueUnreadSteersOnStart(host, store) {
    const active = store.activeTask();
    if (!active || waitingForInput(active)) return;
    const unread = store.unreadSteers(active.taskId);
    if (unread.length === 0) return;

    const recoverySteerIds = unread.map((s) => s.id);
    for (const id of recoverySteerIds) this.unsettledSteerIds.add(id);

    try {
      await this.pushTaskWakeEvent(host, {
        task: active,
        eventType: 'peer.steer',
        trigger: 'flush',
        wakeText: formatStartupUnreadSteerWakeText(active, unread),
        extraMeta: { kind: active.lastKind === 'revise' ? 'revise' : 'steer', recovery: true, recoverySteerIds },
      });
    } catch (error) {
      host?.log?.warn?.('peer-stream.startup_requeue_failed', {
        taskId: active.taskId,
        error: error?.code || (error instanceof Error ? error.message : String(error)),
      });
    }
  }

  start(host) {
    return this.enqueue(async () => {
      if (this.server && this.host === host) return;
      await this.closeServer();
      const settings = resolveSettings(this.ctx);
      settings.inboundToken ||= loadOrCreateInboundToken(
        this.ctx?.dataDir || this.ctx?.stateDir || this.ctx?.botDir || process.cwd(),
      );
      const store = new PeerTaskStore(settings.stateFile);
      const server = createServer((req, res) => {
        void this.handleHttpRequest(req, res);
      });
      await new Promise((resolveListen, rejectListen) => {
        const onError = (err) => {
          server.removeListener('listening', onListening);
          rejectListen(err);
        };
        const onListening = () => {
          server.removeListener('error', onError);
          resolveListen();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(settings.port, settings.host);
      });
      this.host = host;
      this.settings = settings;
      this.store = store;
      this.server = server;
      this.boundAddress = server.address();
      this.runPhase = null;
      this.lastTurnEnded = null;
      this.clearIdleStallTracking({ resetSawBusy: true });
      this.stallNotifyInFlightKey = null;
      this.reportInFlightCount = 0;
      this.stallNotifyAbort = new AbortController();
      this.awaitingPostSteerExitFromTools = false;
      this.unsettledSteerIds.clear();
      this.hostUsesSettledHook = false;
      await this.requeueUnreadSteersOnStart(host, store);
    });
  }

  async closeServer() {
    this.clearIdleStallTracking({ resetSawBusy: true });
    this.stallNotifyAbort?.abort();
    this.stallNotifyAbort = null;
    this.stallNotifyInFlightKey = null;
    this.reportInFlightCount = 0;
    const server = this.server;
    this.server = null;
    this.boundAddress = null;
    this.host = null;
    if (!server) return;
    await new Promise((resolveClose) => {
      server.close(() => resolveClose());
      server.closeAllConnections?.();
    });
  }

  stop() {
    return this.enqueue(async () => {
      await this.closeServer();
      this.settings = null;
      this.store = null;
      this.runPhase = null;
      this.lastTurnEnded = null;
      this.unsettledSteerIds.clear();
      this.hostUsesSettledHook = false;
    });
  }
}

export default {
  id: ID,
  label: '自我进化 · 反向汇报',
  defaults,
  preflight(ctx) {
    resolveSettings(ctx);
  },
  create(ctx) {
    return new PeerStreamWorld(ctx);
  },
  describe: {
    tools: [
      {
        ...PEER_REPORT_SPEC,
        summary: TOOL_SUMMARIES.peer_report,
      },
    ],
    events: [
      {
        type: 'peer.dispatch',
        trigger: 'flush',
        description: {
          zh: '主脑通过 peer-stream 派发给副流的新任务指令。',
          en: 'A new task dispatched by the main brain to the worker stream.',
        },
      },
      {
        type: 'peer.steer',
        trigger: 'interrupt',
        description: {
          zh: '主脑续派、纠偏或退回修订，沿用原任务编号。',
          en: 'Continuation, correction or revision of the same task.',
        },
      },
      {
        type: 'peer.cancel',
        trigger: 'interrupt',
        description: {
          zh: '主脑取消当前任务指令，以 interrupt 模式立即中止本轮。',
          en: 'A task cancellation directive delivered with interrupt.',
        },
      },
    ],
  },
};
