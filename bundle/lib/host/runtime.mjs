// Teleprompter host runtime: config resolution, draft generation orchestration,
// event recording, session observation, persistence and RPC dispatch.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as coreCapabilityIndex from '../core/capability-index.mjs';
import * as coreDraft from '../core/draft.mjs';
import { createLlmCall } from './llm.mjs';

export const VERSION = '0.1.0';

const CORE_PATH_PASSTHROUGH = [
  'skillRepoDir',
  'sharedToolsDir',
  'agentsSkillsDir',
  'agentPresetsDir',
  'builtinPresetDirs',
  'promptTemplateDirs',
  'nativeToolsSnapshot',
];

const CLIENT_EVENT_TYPES = new Set([
  'draft_copied',
  'draft_adopted',
  'draft_adopt_failed',
  'draft_abandoned',
  'teleprompter_toggled',
]);

const INTERESTING_SESSION_EVENTS = new Set([
  'user/message',
  'turn/start',
  'step/start',
  'assistant/attempt',
  'assistant/message',
  'tool/call',
  'tool/result',
  'llm/retry',
  'approval/asked',
]);

const KNOWN_ERROR_CODES = new Set([
  'bad-request',
  'forbidden',
  'unknown-endpoint',
  'generation-failed',
  'index-failed',
  'event-log-failed',
]);

// core/events.mjs is owned by another slice and may land after this module.
// Load it when present; the default event log uses it when available.
const eventsFilePath = fileURLToPath(new URL('../core/events.mjs', import.meta.url));
let coreEvents = null;
if (fs.existsSync(eventsFilePath)) {
  coreEvents = await import(pathToFileURL(eventsFilePath).href);
}

export class TeleprompterError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'TeleprompterError';
    this.code = code;
    this.details = details && typeof details === 'object' && !Array.isArray(details) ? details : {};
  }
}

function redactSecrets(text) {
  return String(text)
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\bsk-[A-Za-z0-9_-]{4,}\b/g, '[redacted]')
    .replace(
      /((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|authorization)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi,
      '$1[redacted]',
    );
}

function sanitizeErrorMessage(value, maxLength = 300) {
  let text = typeof value === 'string'
    ? value
    : value === undefined || value === null
      ? ''
      : String(value);
  if (!text) text = 'unknown error';
  // Never leak stack-trace-shaped lines.
  text = text
    .split(/\r?\n/)
    .filter((line) => !/^\s*at\s+/.test(line))
    .join(' ');
  text = redactSecrets(text).replace(/\s+/g, ' ').trim();
  if (!text) text = 'unknown error';
  if (text.length > maxLength) {
    text = maxLength > 1 ? `${text.slice(0, maxLength - 1)}…` : text.slice(0, maxLength);
  }
  return text;
}

function logWarn(logger, message) {
  try {
    if (logger && typeof logger.warn === 'function') logger.warn(message);
  } catch {
    // Logging must never break the main flow.
  }
}

function preferUnpackedInstallDir(dir) {
  if (typeof dir !== 'string' || dir.length === 0) return dir;
  if (!/app\.asar([\\/])/i.test(dir)) return dir;
  const unpacked = dir.replace(/app\.asar([\\/])/i, 'app$1');
  try {
    if (fs.existsSync(unpacked)) return unpacked;
  } catch {
    // Keep the original path when the sibling cannot be inspected.
  }
  return dir;
}

export function resolveHostConfig(config = {}, env = process.env) {
  const cfg = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const sourceEnv = env && typeof env === 'object' ? env : {};
  const dshHome = cfg.dshHome ?? sourceEnv.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const collectEvents = cfg.collectEvents ?? (cfg.logging === false ? false : true);
  const resolved = {
    dshHome,
    dshInstallDir: preferUnpackedInstallDir(cfg.dshInstallDir ?? sourceEnv.DSH_INSTALL_DIR ?? null),
    profileDir: cfg.profileDir ?? sourceEnv.DSH_PROFILE_DIR ?? null,
    dataDir: cfg.dataDir ?? path.join(dshHome, 'teleprompter'),
    collectEvents,
    storeText: cfg.storeText ?? false,
    persistIndex: cfg.persistIndex ?? true,
    observeSessionEvents: cfg.observeSessionEvents ?? true,
    deterministicOnly: cfg.deterministicOnly ?? false,
    maxCandidates: cfg.maxCandidates ?? 12,
    maxCapabilities: cfg.maxCapabilities ?? 3,
    temperature: cfg.temperature ?? 0,
    maxTokens: cfg.maxTokens ?? 2048,
    timeoutMs: cfg.timeoutMs ?? 60000,
    provider: cfg.provider ?? null,
    model: cfg.model ?? null,
    llmEnabled: cfg.llmEnabled ?? true,
  };
  for (const key of CORE_PATH_PASSTHROUGH) {
    if (cfg[key] !== undefined) resolved[key] = cfg[key];
  }
  return resolved;
}

function toCoreConfig(resolved) {
  const out = { dshHome: resolved.dshHome };
  for (const key of [
    'dshInstallDir',
    'profileDir',
    'dataDir',
    'collectEvents',
    'storeText',
    'persistIndex',
    'observeSessionEvents',
    'deterministicOnly',
    'maxCandidates',
    'maxCapabilities',
    'temperature',
    'maxTokens',
    'timeoutMs',
    'provider',
    'model',
    'llmEnabled',
  ]) {
    if (resolved[key] !== undefined && resolved[key] !== null) out[key] = resolved[key];
  }
  for (const key of CORE_PATH_PASSTHROUGH) {
    if (resolved[key] !== undefined && resolved[key] !== null) out[key] = resolved[key];
  }
  return out;
}

function createDisabledEventLog() {
  return {
    logPath: null,
    append() {},
    readAll() {
      return [];
    },
    summarize() {
      return { total: 0 };
    },
  };
}

function createDefaultEventLog(resolved, now) {
  if (coreEvents && typeof coreEvents.createEventLog === 'function') {
    return coreEvents.createEventLog({
      dataDir: resolved.dataDir,
      enabled: resolved.collectEvents,
      storeText: resolved.storeText,
      now,
    });
  }
  if (!resolved.collectEvents) return createDisabledEventLog();
  throw new Error('core events module (bundle/lib/core/events.mjs) is not available');
}

const defaultVerifier = coreCapabilityIndex.verifyCapabilityIndex;

function normalizeNativeTools(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const tool = {};
    for (const key of ['name', 'description', 'parameters', 'sourcePath']) {
      if (item[key] !== undefined) tool[key] = item[key];
    }
    out.push(tool);
  }
  return out;
}

function normalizeClientEventField(event) {
  const out = {};
  const stringFields = ['draftId', 'mode', 'requestId', 'generationMode', 'reason', 'errorCode'];
  for (const key of stringFields) {
    if (typeof event[key] === 'string') out[key] = event[key];
  }
  const numberFields = ['editDistance', 'generatedLength', 'adoptedLength', 'length'];
  for (const key of numberFields) {
    const value = event[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  for (const key of ['bypass', 'enabled']) {
    if (typeof event[key] === 'boolean') out[key] = event[key];
  }
  if (typeof event.errorMessage === 'string') {
    out.errorMessage = redactSecrets(event.errorMessage).slice(0, 500);
  }
  if (Array.isArray(event.selectedCapabilityIds)) {
    out.selectedCapabilityIds = event.selectedCapabilityIds.filter((id) => typeof id === 'string');
  }
  return out;
}

function rpcErrorFromException(error) {
  const code = error && typeof error.code === 'string' ? error.code : null;
  const isKnown = error instanceof TeleprompterError || (code !== null && KNOWN_ERROR_CODES.has(code));
  if (isKnown) {
    const knownCode = typeof code === 'string' && code.length > 0 ? code : 'internal';
    return {
      ok: false,
      error: {
        code: knownCode,
        message: sanitizeErrorMessage(error.message, 300),
        details: error.details && typeof error.details === 'object' && !Array.isArray(error.details)
          ? error.details
          : {},
      },
    };
  }
  return {
    ok: false,
    error: {
      code: 'internal',
      message: sanitizeErrorMessage(error && error.message !== undefined ? error.message : error, 300),
      details: {},
    },
  };
}

export function createTeleprompterRuntime(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {};
  const resolvedConfig = resolveHostConfig(d.config ?? {}, d.env ?? process.env);
  const coreConfig = toCoreConfig(resolvedConfig);
  const now = typeof d.now === 'function' ? d.now : () => new Date().toISOString();
  const logger = d.logger ?? null;
  const fsImpl = d.fsImpl ?? fs;
  const eventLog = d.eventLog ?? createDefaultEventLog(resolvedConfig, now);
  const indexBuilder = typeof d.indexBuilder === 'function'
    ? d.indexBuilder
    : coreCapabilityIndex.buildCapabilityIndex;
  const verifier = typeof d.verifier === 'function' ? d.verifier : defaultVerifier;
  const draftGenerator = typeof d.draftGenerator === 'function'
    ? d.draftGenerator
    : coreDraft.generateDraft;

  let nativeToolsProvider = typeof d.nativeToolsProvider === 'function'
    ? d.nativeToolsProvider
    : () => [];
  let llmProvider = typeof d.llmProvider === 'function' ? d.llmProvider : () => undefined;
  let routeProvider = typeof d.routeProvider === 'function' ? d.routeProvider : () => undefined;
  let sessionSeqProvider = typeof d.sessionSeqProvider === 'function'
    ? d.sessionSeqProvider
    : () => undefined;

  const tracked = new Set();
  let lastIndex = null;
  let lastIndexStats = null;
  let lastVerifiedAt = null;
  let disposed = false;

  function trackSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return false;
    tracked.add(sessionId);
    return true;
  }

  function isTracked(sessionId) {
    return tracked.has(sessionId);
  }

  async function appendEventSafe(event) {
    if (!eventLog || typeof eventLog.append !== 'function') return;
    try {
      await eventLog.append(event);
    } catch (error) {
      logWarn(logger, `teleprompter event append failed: ${sanitizeErrorMessage(error?.message, 200)}`);
    }
  }

  function observeSessionEvent(sessionId, event) {
    if (!resolvedConfig.observeSessionEvents || !resolvedConfig.collectEvents) return false;
    if (!tracked.has(sessionId)) return false;
    if (!event || typeof event !== 'object' || typeof event.type !== 'string') return false;
    if (!INTERESTING_SESSION_EVENTS.has(event.type)) return false;
    if (event.seq === undefined || event.seq === null) return false;
    const record = {
      type: 'session_event',
      sessionId,
      eventType: event.type,
      seq: event.seq,
    };
    if (event.type === 'user/message') record.sourceKind = event.data?.source?.kind ?? null;
    if (event.type === 'tool/call') {
      record.toolName = event.data?.name ?? null;
      record.callId = event.data?.callId ?? null;
    }
    if (event.type === 'tool/result') record.isError = event.data?.isError === true;
    try {
      if (!eventLog || typeof eventLog.append !== 'function') return false;
      const result = eventLog.append(record);
      if (result && typeof result.then === 'function') result.catch(() => {});
      return true;
    } catch {
      // Observability must never affect the host flow.
      return false;
    }
  }

  async function recordEvent(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new TeleprompterError('bad-request', 'payload must be an object');
    }
    const { sessionId, event } = payload;
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      throw new TeleprompterError('bad-request', 'sessionId must be a non-empty string');
    }
    if (!event || typeof event !== 'object' || Array.isArray(event)) {
      throw new TeleprompterError('bad-request', 'event must be an object');
    }
    if (typeof event.type !== 'string' || !CLIENT_EVENT_TYPES.has(event.type)) {
      const label = typeof event.type === 'string' ? event.type.slice(0, 60) : typeof event.type;
      throw new TeleprompterError('bad-request', `event.type is not allowed: ${label}`);
    }
    const record = {
      type: event.type,
      ...normalizeClientEventField(event),
      sessionId,
      source: 'client',
    };
    if (!eventLog || typeof eventLog.append !== 'function') {
      throw new TeleprompterError('event-log-failed', 'event log is not available');
    }
    try {
      await eventLog.append(record);
    } catch (error) {
      throw new TeleprompterError(
        'event-log-failed',
        sanitizeErrorMessage(error?.message ?? 'event log append failed', 300),
      );
    }
    return { recorded: true };
  }

  function persistIndex(index) {
    const dataDir = resolvedConfig.dataDir;
    if (!dataDir) return;
    const target = path.join(dataDir, 'index.json');
    const tmpPath = `${target}.tmp-${process.pid}-${Date.now()}`;
    try {
      fsImpl.mkdirSync(dataDir, { recursive: true });
      fsImpl.writeFileSync(tmpPath, JSON.stringify(index, null, 2), 'utf8');
      fsImpl.renameSync(tmpPath, target);
    } catch (error) {
      try {
        if (typeof fsImpl.unlinkSync === 'function') fsImpl.unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup only.
      }
      logWarn(logger, `index persistence failed: ${sanitizeErrorMessage(error?.message, 200)}`);
    }
  }

  function persistNativeTools(nativeTools) {
    const dataDir = resolvedConfig.dataDir;
    if (!dataDir) return;
    const target = path.join(dataDir, 'native-tools.json');
    const tmpPath = `${target}.tmp-${process.pid}-${Date.now()}`;
    try {
      fsImpl.mkdirSync(dataDir, { recursive: true });
      fsImpl.writeFileSync(tmpPath, JSON.stringify(nativeTools, null, 2), 'utf8');
      fsImpl.renameSync(tmpPath, target);
    } catch (error) {
      try {
        if (typeof fsImpl.unlinkSync === 'function') fsImpl.unlinkSync(tmpPath);
      } catch {
        // Best-effort temp cleanup only.
      }
      logWarn(logger, `native tools snapshot persistence failed: ${sanitizeErrorMessage(error?.message, 200)}`);
    }
  }

  async function resolveNativeTools(sessionId) {
    try {
      const raw = await nativeToolsProvider(sessionId);
      return normalizeNativeTools(raw);
    } catch (error) {
      logWarn(logger, `native tools provider failed: ${sanitizeErrorMessage(error?.message, 200)}`);
      return [];
    }
  }

  function buildLlm(sessionId, signal) {
    let llmService;
    try {
      llmService = llmProvider();
    } catch (error) {
      logWarn(logger, `llm provider failed: ${sanitizeErrorMessage(error?.message, 200)}`);
      return undefined;
    }
    if (!llmService || typeof llmService.stream !== 'function') return undefined;
    let route;
    try {
      route = routeProvider();
    } catch (error) {
      logWarn(logger, `route provider failed: ${sanitizeErrorMessage(error?.message, 200)}`);
      route = undefined;
    }
    const routeObj = route && typeof route === 'object' ? route : {};
    const provider = resolvedConfig.provider ?? routeObj.provider;
    const model = resolvedConfig.model ?? routeObj.model;
    if (!provider && !model) return undefined;
    try {
      return createLlmCall({
        llm: llmService,
        route: { provider, model },
        sessionId,
        config: resolvedConfig,
        signal,
        timeoutMs: resolvedConfig.timeoutMs,
      });
    } catch (error) {
      logWarn(logger, `llm setup failed: ${sanitizeErrorMessage(error?.message, 200)}`);
      return undefined;
    }
  }

  async function generate(payload, options = {}) {
    const signal = options && typeof options === 'object' ? options.signal : undefined;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new TeleprompterError('bad-request', 'payload must be an object');
    }
    const { sessionId, requestText } = payload;
    const mode = payload.mode ?? 'generate';
    if (typeof sessionId !== 'string' || sessionId.trim().length === 0) {
      throw new TeleprompterError('bad-request', 'sessionId must be a non-empty string');
    }
    if (typeof requestText !== 'string' || requestText.trim().length === 0) {
      throw new TeleprompterError('bad-request', 'requestText must be a non-empty string');
    }
    if (mode !== 'generate' && mode !== 'regenerate') {
      throw new TeleprompterError('bad-request', 'mode must be "generate" or "regenerate"');
    }

    const startedAt = Date.now();
    trackSession(sessionId);
    const requestHash = 'sha256:' + crypto.createHash('sha256').update(requestText, 'utf8').digest('hex');
    await appendEventSafe({
      type: 'draft_requested',
      sessionId,
      mode,
      requestHash,
      requestLength: requestText.length,
      ...(resolvedConfig.storeText ? { requestText } : {}),
    });

    try {
      const indexBuildStartedAt = Date.now();
      const nativeTools = await resolveNativeTools(sessionId);
      let index;
      try {
        index = await indexBuilder(coreConfig, { now: now(), nativeTools });
      } catch (error) {
        throw new TeleprompterError(
          'index-failed',
          sanitizeErrorMessage(error?.message ?? 'index build failed', 300),
        );
      }
      let verified;
      try {
        verified = await verifier(index, coreConfig, { now: now(), nativeTools });
      } catch (error) {
        throw new TeleprompterError(
          'index-failed',
          sanitizeErrorMessage(error?.message ?? 'index verify failed', 300),
        );
      }
      const finalIndex = {
        ...index,
        capabilities: verified?.capabilities ?? index?.capabilities ?? [],
        invalid: verified?.invalid ?? index?.invalid ?? [],
        stats: verified?.stats ?? index?.stats ?? null,
        verifiedAt: verified?.verifiedAt ?? now(),
      };
      lastIndex = finalIndex;
      lastIndexStats = finalIndex.stats ?? null;
      lastVerifiedAt = finalIndex.verifiedAt ?? null;
      const indexBuildMs = Math.max(0, Date.now() - indexBuildStartedAt);

      if (resolvedConfig.persistIndex && resolvedConfig.dataDir) {
        persistIndex(finalIndex);
        persistNativeTools(nativeTools);
      }

      let llm;
      if (!resolvedConfig.deterministicOnly && resolvedConfig.llmEnabled !== false) {
        llm = buildLlm(sessionId, signal);
      }

      const draft = await draftGenerator({
        requestText,
        index: finalIndex,
        llm,
        options: {
          maxCandidates: resolvedConfig.maxCandidates,
          maxCapabilities: resolvedConfig.maxCapabilities,
          timeoutMs: resolvedConfig.timeoutMs,
          deterministicOnly: resolvedConfig.deterministicOnly,
        },
      });

      const selectedCapabilities = Array.isArray(draft?.selectedCapabilities)
        ? draft.selectedCapabilities
        : [];
      const selectedCapabilityIds = selectedCapabilities
        .map((item) => (item && typeof item.id === 'string' ? item.id : null))
        .filter((id) => typeof id === 'string');
      const candidateIds = Array.isArray(draft?.retrieval?.candidateIds)
        ? draft.retrieval.candidateIds.slice()
        : [];
      const schemaValid = draft?.schemaValid === true && draft?.validation?.valid === true;
      const generatedLength = typeof draft?.draftText === 'string' ? draft.draftText.length : 0;
      const generatedEvent = {
        type: 'draft_generated',
        sessionId,
        draftId: draft?.draftId ?? null,
        mode,
        generationMode: draft?.generationMode ?? null,
        latencyMs: draft?.latencyMs ?? null,
        generatedLength,
        tokens: draft?.tokens ?? null,
        selectedCapabilityIds,
        selectedCapabilityCount: selectedCapabilityIds.length,
        candidateCount: draft?.retrieval?.candidateCount ?? null,
        candidateIds,
        unknownCapabilityReferences: draft?.unknownCapabilityReferences ?? 0,
        schemaValid,
        requestHash,
        indexStats: {
          verified: finalIndex.stats?.verified ?? null,
          invalid: finalIndex.stats?.invalid ?? null,
          byType: finalIndex.stats?.byType ?? null,
        },
        indexBuildMs,
        totalMs: Date.now() - startedAt,
        ...(resolvedConfig.storeText
          ? {
              requestText,
              draftText: draft?.draftText ?? '',
              selectedCapabilities,
            }
          : {}),
      };
      await appendEventSafe(generatedEvent);

      return { draft: draft ?? null, indexStats: finalIndex.stats ?? null };
    } catch (error) {
      const isCoded = error instanceof TeleprompterError;
      const code = isCoded ? error.code : 'generation-failed';
      const message = sanitizeErrorMessage(
        error && error.message !== undefined ? error.message : error,
        300,
      );
      const safeError = new TeleprompterError(
        code,
        message,
        isCoded && error.details && typeof error.details === 'object' ? error.details : {},
      );
      await appendEventSafe({
        type: 'draft_failed',
        sessionId,
        mode,
        code: safeError.code,
        message,
        latencyMs: Date.now() - startedAt,
      });
      throw safeError;
    }
  }

  function status() {
    const configSummary = {
      collectEvents: resolvedConfig.collectEvents,
      storeText: resolvedConfig.storeText,
      deterministicOnly: resolvedConfig.deterministicOnly,
      maxCandidates: resolvedConfig.maxCandidates,
      maxCapabilities: resolvedConfig.maxCapabilities,
      timeoutMs: resolvedConfig.timeoutMs,
    };
    if (resolvedConfig.dataDir) configSummary.dataDir = resolvedConfig.dataDir;
    return {
      version: VERSION,
      config: configSummary,
      lastIndexStats: lastIndexStats ?? null,
      lastIndexVerifiedAt: lastVerifiedAt ?? null,
      logPath: eventLog?.logPath ?? null,
    };
  }

  function dispose() {
    disposed = true;
    lastIndex = null;
    tracked.clear();
  }

  function setLlmProvider(fn) {
    llmProvider = typeof fn === 'function' ? fn : () => undefined;
    return api;
  }

  function setRouteProvider(fn) {
    routeProvider = typeof fn === 'function' ? fn : () => undefined;
    return api;
  }

  function setNativeToolsProvider(fn) {
    nativeToolsProvider = typeof fn === 'function' ? fn : () => [];
    return api;
  }

  function setSessionSeqProvider(fn) {
    sessionSeqProvider = typeof fn === 'function' ? fn : () => undefined;
    return api;
  }

  const api = {
    generate,
    recordEvent,
    status,
    trackSession,
    isTracked,
    observeSessionEvent,
    dispose,
    setLlmProvider,
    setRouteProvider,
    setNativeToolsProvider,
    setSessionSeqProvider,
    get disposed() {
      return disposed;
    },
    getLastIndex() {
      return lastIndex;
    },
  };
  return api;
}

export function createTeleprompterRpcHandler(runtime) {
  if (!runtime || typeof runtime !== 'object') {
    throw new TypeError('runtime is required');
  }
  return async function handleTeleprompterRpc(endpoint, payload, signal, peer) {
    const kind = peer && typeof peer === 'object' && peer.principal && typeof peer.principal === 'object'
      ? peer.principal.kind
      : undefined;
    if (kind !== undefined && kind !== null && kind !== 'owner') {
      return { ok: false, error: { code: 'forbidden', message: 'owner only', details: {} } };
    }
    try {
      let value;
      if (endpoint === 'generate') {
        value = await runtime.generate(payload, { signal });
      } else if (endpoint === 'event') {
        value = await runtime.recordEvent(payload);
      } else if (endpoint === 'status') {
        value = await runtime.status();
      } else {
        const label = typeof endpoint === 'string'
          ? endpoint.replace(/\s+/g, ' ').slice(0, 80)
          : typeof endpoint;
        return {
          ok: false,
          error: { code: 'unknown-endpoint', message: `unknown endpoint: ${label}`, details: {} },
        };
      }
      return { ok: true, value };
    } catch (error) {
      return rpcErrorFromException(error);
    }
  };
}
