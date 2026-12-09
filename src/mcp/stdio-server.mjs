import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { defaults, LIMITS, settings, validWaitLimit } from '../config.mjs';
import { MAX_PROFILE, normalizeProfile } from '../policy/profile.mjs';
import { canonical, resolveFromRoot } from '../runtime/paths.mjs';
import { collectEnvSecretValues, redactSecrets } from '../runtime/redact.mjs';
import world from '../world.mjs';
import { createFrameReader, formatFrame } from './framing.mjs';

const PKG_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const PKG_META = JSON.parse(readFileSync(join(PKG_ROOT, 'package.json'), 'utf8'));
const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-06-18', '2025-03-26', '2024-11-05']);
const DEFAULT_PROTOCOL_VERSION = '2025-03-26';
const DEFAULT_MCP_MAX_WAIT_MS = 25_000;
const DEFAULT_PROGRESS_INTERVAL_MS = 5_000;

const JSONRPC_ERR = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
});

const FILE_TOOLS = new Set(['workspace_read', 'workspace_write', 'workspace_edit']);

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isDotEnvPath(filePath) {
  const name = basename(String(filePath ?? ''));
  return name === '.env' || name.startsWith('.env.');
}

function defaultDataDirForRoot(absRoot) {
  const hash = createHash('sha256').update(absRoot).digest('hex').slice(0, 16);
  return join(tmpdir(), 'cortico-wse-mcp', hash);
}

function mcpDescriptionFor(spec, sandboxOnly, maxWaitMs) {
  let desc = spec.description;
  if (spec.name === 'workspace_run') {
    desc = desc.replace(
      'wake on workspace.job. End the turn instead of polling.',
      `return a running job id (sync wait capped at ${maxWaitMs}ms to stay within MCP read timeouts; poll workspace_job action="read" with id).`,
    );
  } else if (spec.name === 'workspace_subagent') {
    const base = desc.replace(
      'wait for workspace.subagent, then read (id=subagentId) and cleanup.',
      'poll workspace_subagent action="read" (or workspace_job action="status" with laneId) until completion, then cleanup. Lane patches require human-only CLI approval (`cortico-wse lane apply`).',
    );
    desc = sandboxOnly
      ? `${base} [sandbox-only: spawn requires sandbox=true]`
      : base;
  }
  return desc;
}

function looksLikeDeploymentRoot(absRoot) {
  return ['config.json', 'memory', 'providers'].some(name => existsSync(join(absRoot, name)));
}

function buildMcpContext(options) {
  const mode = options.mode ?? 'workspace-write';
  if (mode !== 'workspace-write' && mode !== 'read-only') {
    throw new Error(`Unsupported MCP --mode "${mode}" (expected workspace-write or read-only)`);
  }
  if (!options.root || typeof options.root !== 'string' || !options.root.trim()) {
    throw new Error('MCP server requires --root <dir>');
  }
  const absRoot = resolve(options.root);
  const absDataDir = options.dataDir ? resolve(options.dataDir) : defaultDataDirForRoot(absRoot);
  const allowDeploymentAccess = Boolean(options.allowDeploymentAccess);
  const inferredBotDir = !options.botDir && !allowDeploymentAccess && looksLikeDeploymentRoot(absRoot) ? absRoot : '';
  const absBotDir = options.botDir ? resolve(options.botDir) : inferredBotDir;
  const sandboxOnly = Boolean(options.sandboxOnly);
  const wantSubagent = Boolean(options.subagent || sandboxOnly);
  const wantExecute = Boolean(options.execute);
  const needInternalExecute = wantExecute || wantSubagent;
  const readOnly = mode === 'read-only';
  if (readOnly && needInternalExecute) {
    throw new Error('--mode read-only cannot be combined with --execute, --subagent, or --sandbox-only');
  }

  const processEnv = { ...(options.processEnv ?? process.env) };
  if (options.profile !== undefined) {
    processEnv.CORTICO_WSE_PROFILE = normalizeProfile(options.profile, '--profile');
  }

  const maxWaitMs = options.maxWaitMs ?? DEFAULT_MCP_MAX_WAIT_MS;
  if (!validWaitLimit(maxWaitMs)) {
    throw new Error(`Invalid --max-wait-ms (${maxWaitMs}): must be an integer from ${LIMITS.waitMs.min} to ${LIMITS.waitMs.max}`);
  }

  const cfg = {
    ...defaults(),
    enabled: true,
    mode: 'workspace-write',
    root: absRoot,
    maxWaitMs,
    allowRead: true,
    allowWrite: !readOnly,
    allowExecute: needInternalExecute,
    unconfinedExecute: needInternalExecute,
    allowSubagent: wantSubagent,
    allowDeploymentAccess,
    allowSkills: Boolean(options.allowSkills && !readOnly),
    requireSkillApproval: options.requireSkillApproval ?? true,
    sandboxEngine: options.sandboxEngine ?? 'auto',
    allowWeakSandbox: Boolean(options.allowWeakSandbox),
  };

  return {
    ctx: {
      cfg,
      root: absRoot,
      botDir: absBotDir,
      dataDir: absDataDir,
      packageDir: PKG_ROOT,
      processEnv,
    },
    mcpPolicy: {
      requestedMode: mode,
      exposeRun: wantExecute,
      sandboxOnly,
      allowDeploymentAccess,
      maxWaitMs,
      absRoot,
      absDataDir,
      absBotDir,
    },
  };
}

function makeNullHost(stderr) {
  return {
    log: {
      warn(tag, detail) {
        stderr.write(`[cortico-wse:mcp] warn ${tag}: ${JSON.stringify(detail)}\n`);
      },
      info(tag, detail) {
        stderr.write(`[cortico-wse:mcp] info ${tag}: ${JSON.stringify(detail)}\n`);
      },
    },
    store: {
      async range() { return []; },
    },
    async pushEvent() {
      return { cursor: 1 };
    },
  };
}

export async function createMcpStdioServer(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;

  const { ctx, mcpPolicy } = buildMcpContext(options);
  const resolvedCfg = settings(ctx);
  const instance = world.create(ctx);
  const host = makeNullHost(stderr);
  await instance.start(host);

  const secretValues = collectEnvSecretValues({
    botDir: ctx.botDir,
    dataDir: ctx.dataDir,
    files: [mcpPolicy.absRoot],
  });
  const realRoot = await canonical(mcpPolicy.absRoot);

  const progressIntervalMs = Number.isSafeInteger(options.progressIntervalMs) && options.progressIntervalMs >= 10
    ? options.progressIntervalMs
    : DEFAULT_PROGRESS_INTERVAL_MS;

  let initialized = false;
  let closed = false;
  let activeFrameMode = 'ndjson';
  const inFlight = new Set();
  const activeRequests = new Map();
  const abortAll = new AbortController();
  let resolveClosed;
  const closedDeferred = new Promise(r => { resolveClosed = r; });

  function getExposedTools() {
    return instance.tools().filter(tool => {
      if (tool.name === 'workspace_run' && !mcpPolicy.exposeRun) return false;
      return true;
    });
  }

  function send(payload, frameMode = activeFrameMode) {
    if (closed || output.destroyed || output.writableEnded) return;
    output.write(formatFrame(payload, frameMode));
  }

  function sendResult(id, result, frameMode) {
    send({ jsonrpc: '2.0', id, result }, frameMode);
  }

  function sendError(id, code, message, data, frameMode) {
    const error = { code, message };
    if (data !== undefined) error.data = data;
    send({ jsonrpc: '2.0', id: id ?? null, error }, frameMode);
  }

  function toolErrorResult(code, message) {
    const safeMsg = redactSecrets(message, secretValues);
    return {
      content: [{
        type: 'text',
        text: JSON.stringify({
          ok: false,
          error: code,
          message: safeMsg,
          profile: resolvedCfg.profile,
        }),
      }],
      isError: true,
    };
  }

  function sendNotification(method, params, frameMode) {
    send({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) }, frameMode);
  }

  function extractProgressToken(params) {
    const token = isPlainObject(params?._meta) ? params._meta.progressToken : undefined;
    if (typeof token === 'string' && token.length > 0) return token;
    if (typeof token === 'number' && Number.isFinite(token)) return token;
    return undefined;
  }

  function enrichToolOutput(toolName, rawJson, { clampedWait } = {}) {
    const safeRaw = redactSecrets(rawJson, secretValues);
    if (toolName !== 'workspace_run' && toolName !== 'workspace_subagent' && toolName !== 'workspace_job') {
      return safeRaw;
    }
    try {
      const parsed = JSON.parse(safeRaw);
      if (!isPlainObject(parsed)) return safeRaw;
      let modified = false;
      const applyGateLabel = mcpPolicy.exposeRun ? 'cli-tty-gated-with-host-execute' : 'cli-tty-gated';
      const securitySummary = {
        profile: resolvedCfg.profile,
        maxProfile: MAX_PROFILE,
        mode: mcpPolicy.requestedMode,
        sandboxOnly: mcpPolicy.sandboxOnly,
        applyGate: applyGateLabel,
      };
      if ((toolName === 'workspace_run' || toolName === 'workspace_subagent') && parsed.state === 'running') {
        const isSub = toolName === 'workspace_subagent';
        parsed.mcpAsyncHint = isSub
          ? 'MCP stdio has no push wake; poll workspace_subagent(action="read", id) or workspace_job(action="status", laneId) for completion.'
          : 'MCP stdio has no push wake; poll workspace_job(action="read", id) for live output and completion.';
        parsed.pollTool = isSub ? 'workspace_subagent' : 'workspace_job';
        parsed.pollArgs = isSub && parsed.laneId
          ? { action: 'read', id: parsed.id }
          : { action: 'read', id: parsed.id };
        if (clampedWait) parsed.mcpWaitClamped = clampedWait;
        parsed.securitySummary = securitySummary;
        modified = true;
      } else if ((toolName === 'workspace_subagent' || toolName === 'workspace_job') && (parsed.laneId || parsed.bundleHash)) {
        parsed.applyGate = applyGateLabel;
        modified = true;
      }
      if (modified) return redactSecrets(JSON.stringify(parsed), secretValues);
    } catch { /* Preserve original JSON text. */ }
    return safeRaw;
  }

  async function enforceDotEnvGuard(toolArgs) {
    if (mcpPolicy.allowDeploymentAccess) return;
    const rawPath = toolArgs?.path;
    if (typeof rawPath !== 'string' || !rawPath.trim()) return;
    if (isDotEnvPath(rawPath)) {
      throw new Error('WORKSPACE_DEPLOYMENT_PATH: .env files are blocked by deployment guardrail');
    }
    const resolved = await canonical(resolveFromRoot(realRoot, rawPath));
    if (isDotEnvPath(resolved)) {
      throw new Error('WORKSPACE_DEPLOYMENT_PATH: .env files are blocked by deployment guardrail');
    }
  }

  async function handleToolCall(params, { signal, frameMode } = {}) {
    if (!isPlainObject(params) || typeof params.name !== 'string' || !params.name.trim()) {
      throw { rpcCode: JSONRPC_ERR.INVALID_PARAMS, message: 'tools/call requires non-empty string params.name' };
    }
    if (params.arguments !== undefined && !isPlainObject(params.arguments)) {
      throw { rpcCode: JSONRPC_ERR.INVALID_PARAMS, message: 'tools/call params.arguments must be an object' };
    }
    const name = params.name.trim();
    const rawArgs = params.arguments ?? {};

    const tool = getExposedTools().find(t => t.name === name);
    if (!tool) {
      return toolErrorResult(
        'WORKSPACE_PERMISSION_DENIED',
        `Tool "${name}" is disabled or unavailable under current MCP policy (profile=${resolvedCfg.profile}, mode=${mcpPolicy.requestedMode})`,
      );
    }

    const required = Array.isArray(tool.parameters?.required) ? tool.parameters.required : [];
    const missing = required.filter(key => !Object.hasOwn(rawArgs, key) || rawArgs[key] === undefined);
    if (missing.length > 0) {
      throw {
        rpcCode: JSONRPC_ERR.INVALID_PARAMS,
        message: `Tool "${name}" missing required argument(s): ${missing.join(', ')}`,
      };
    }

    if (mcpPolicy.sandboxOnly && name === 'workspace_subagent' && rawArgs.action === 'spawn' && rawArgs.sandbox !== true) {
      return toolErrorResult(
        'WORKSPACE_SANDBOX_REQUIRED',
        'MCP server is running in --sandbox-only mode; workspace_subagent spawn requires sandbox=true',
      );
    }

    let callArgs = rawArgs;
    let clampedWait;
    if (name === 'workspace_run' && Number.isInteger(rawArgs.waitMs) && rawArgs.waitMs > mcpPolicy.maxWaitMs) {
      callArgs = { ...rawArgs, waitMs: mcpPolicy.maxWaitMs };
      clampedWait = { requestedMs: rawArgs.waitMs, effectiveMs: mcpPolicy.maxWaitMs };
    }

    const progressToken = extractProgressToken(params);
    let progressTick = 0;
    let progressTimer = null;
    const emitProgress = message => {
      if (progressToken === undefined || closed) return;
      progressTick += 1;
      sendNotification('notifications/progress', {
        progressToken,
        progress: progressTick,
        message,
      }, frameMode);
    };
    if (progressToken !== undefined) {
      emitProgress(`Running ${name}`);
      progressTimer = setInterval(() => emitProgress(`Still running ${name}`), progressIntervalMs);
      progressTimer.unref?.();
    }

    const callSignal = signal ? AbortSignal.any([abortAll.signal, signal]) : abortAll.signal;
    try {
      if (FILE_TOOLS.has(name)) await enforceDotEnvGuard(callArgs);
      const rawText = await tool.handler(callArgs, { signal: callSignal });
      const outText = enrichToolOutput(name, rawText, { clampedWait });
      return {
        content: [{ type: 'text', text: outText }],
        isError: false,
      };
    } catch (err) {
      const msg = String(err?.message || err);
      const codeMatch = msg.match(/^([A-Z][A-Z0-9_]{3,})\b/);
      return toolErrorResult(codeMatch ? codeMatch[1] : 'WORKSPACE_TOOL_ERROR', msg);
    } finally {
      if (progressTimer) clearInterval(progressTimer);
    }
  }

  async function dispatch(msg, frameMode) {
    activeFrameMode = frameMode;
    if (!isPlainObject(msg) || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      sendError(isPlainObject(msg) ? msg.id : null, JSONRPC_ERR.INVALID_REQUEST, 'Invalid JSON-RPC 2.0 request', undefined, frameMode);
      return;
    }
    const isNotification = !Object.hasOwn(msg, 'id') || msg.id === undefined;
    const { id, method, params } = msg;

    if (method === 'notifications/initialized') {
      initialized = true;
      return;
    }
    if (method === 'notifications/cancelled') {
      const reqId = isPlainObject(params) ? params.requestId : undefined;
      if (reqId !== undefined) {
        const ctrl = activeRequests.get(reqId);
        ctrl?.abort(new Error('WORKSPACE_REQUEST_CANCELLED: cancelled by MCP client'));
      }
      return;
    }
    if (isNotification) return;

    const reqController = new AbortController();
    activeRequests.set(id, reqController);
    try {
      if (method === 'initialize') {
        const reqVer = isPlainObject(params) && typeof params.protocolVersion === 'string'
          ? params.protocolVersion
          : DEFAULT_PROTOCOL_VERSION;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(reqVer) ? reqVer : DEFAULT_PROTOCOL_VERSION;
        sendResult(id, {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: PKG_META.name, version: PKG_META.version },
          instructions: [
            `cortico-world-self-evolution MCP server (profile=${resolvedCfg.profile}, maxProfile=${MAX_PROFILE}, mode=${mcpPolicy.requestedMode}, maxWaitMs=${mcpPolicy.maxWaitMs}).`,
            'All file operations enforce root containment, symlink checks, and deployment/.env guardrails.',
            'Sandbox lane patches are never auto-applied via MCP; humans must verify bundleHash and run `cortico-wse lane apply`.',
          ].join(' '),
        }, frameMode);
        return;
      }
      if (method === 'ping') {
        sendResult(id, {}, frameMode);
        return;
      }
      if (method === 'tools/list') {
        const tools = getExposedTools().map(spec => ({
          name: spec.name,
          description: mcpDescriptionFor(spec, mcpPolicy.sandboxOnly, mcpPolicy.maxWaitMs),
          inputSchema: spec.parameters,
        }));
        sendResult(id, { tools }, frameMode);
        return;
      }
      if (method === 'tools/call') {
        const result = await handleToolCall(params, { signal: reqController.signal, frameMode });
        if (!reqController.signal.aborted) {
          sendResult(id, result, frameMode);
        }
        return;
      }
      sendError(id, JSONRPC_ERR.METHOD_NOT_FOUND, `Method not found: ${method}`, undefined, frameMode);
    } catch (err) {
      if (reqController.signal.aborted) return;
      if (err && typeof err.rpcCode === 'number') {
        sendError(id, err.rpcCode, err.message, undefined, frameMode);
        return;
      }
      sendError(id, JSONRPC_ERR.INTERNAL_ERROR, redactSecrets(String(err?.message || err), secretValues), undefined, frameMode);
    } finally {
      activeRequests.delete(id);
    }
  }

  const reader = createFrameReader({
    onMessage(msg, mode) {
      const task = dispatch(msg, mode).finally(() => inFlight.delete(task));
      inFlight.add(task);
    },
    onParseError(err, mode) {
      sendError(null, JSONRPC_ERR.PARSE_ERROR, `Parse error: ${err?.message || 'invalid JSON'}`, undefined, mode);
    },
  });

  const onData = chunk => reader.push(chunk);
  const onEnd = () => {
    reader.flush();
    void close();
  };

  let closePromise;
  function close({ abortFirst = false } = {}) {
    if (abortFirst) abortAll.abort();
    if (!closePromise) {
      closePromise = (async () => {
        input.off('data', onData);
        input.off('end', onEnd);
        await Promise.allSettled([...inFlight]);
        abortAll.abort();
        closed = true;
        await instance.stop();
        resolveClosed();
      })();
    }
    return closePromise;
  }

  input.on('data', onData);
  input.once('end', onEnd);
  if (typeof input.resume === 'function') input.resume();

  return {
    profile: resolvedCfg.profile,
    maxProfile: MAX_PROFILE,
    isInitialized: () => initialized,
    close,
    waitUntilClosed: () => closedDeferred,
  };
}
