// Teleprompter host runtime: local capability index cache, conversation
// analysis, sidebar suggestion generation, event recording, persistence and
// authenticated RPC dispatch. It never submits prompts, runs agents, or
// executes tools.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import * as coreCapabilityIndex from '../core/capability-index.mjs';
import { sha256Hex, stableStringify } from '../core/stable-json.mjs';
import {
  extractConversationContext,
  isLongContext,
  recommendCapabilities,
} from '../core/suggest.mjs';

export const VERSION = '0.2.0';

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
  'suggestions_shown',
  'suggestion_copied',
  'suggestion_filled',
  'teleprompter_panel_opened',
]);

const KNOWN_ERROR_CODES = new Set([
  'bad-request',
  'forbidden',
  'unknown-endpoint',
  'suggest-failed',
  'context-failed',
  'index-failed',
  'event-log-failed',
]);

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
  text = text
    .split(/\r?\n/)
    .filter((line) => !/^\s+at\s+/.test(line))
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

function boundedInt(value, fallback, min, max) {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.max(min, Math.min(max, n));
}

export function resolveHostConfig(config = {}, env = process.env) {
  const cfg = config && typeof config === 'object' && !Array.isArray(config) ? config : {};
  const sourceEnv = env && typeof env === 'object' ? env : {};
  const dshHome = cfg.dshHome ?? sourceEnv.DSH_HOME ?? path.join(os.homedir(), '.dsh');
  const resolved = {
    dshHome,
    dshInstallDir: preferUnpackedInstallDir(cfg.dshInstallDir ?? sourceEnv.DSH_INSTALL_DIR ?? null),
    profileDir: cfg.profileDir ?? sourceEnv.DSH_PROFILE_DIR ?? null,
    dataDir: cfg.dataDir ?? path.join(dshHome, 'teleprompter'),
    collectEvents: cfg.collectEvents ?? (cfg.logging === false ? false : true),
    storeText: cfg.storeText ?? false,
    persistIndex: cfg.persistIndex ?? true,
    maxSuggestions: boundedInt(cfg.maxSuggestions, 4, 1, 12),
    longContextMinTurns: boundedInt(cfg.longContextMinTurns, 4, 1, 200),
    longContextMinMessages: boundedInt(cfg.longContextMinMessages, 6, 1, 500),
    longContextMinChars: boundedInt(cfg.longContextMinChars, 6000, 100, 2_000_000),
    indexCacheTtlMs: boundedInt(cfg.indexCacheTtlMs, 15000, 0, 600000),
  };
  for (const key of CORE_PATH_PASSTHROUGH) {
    if (cfg[key] !== undefined) resolved[key] = cfg[key];
  }
  return resolved;
}

function toCoreConfig(resolved) {
  const out = { dshHome: resolved.dshHome };
  for (const key of ['dshInstallDir', 'profileDir', 'dataDir', ...CORE_PATH_PASSTHROUGH]) {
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
  throw new Error('core events module (lib/core/events.mjs) is not available');
}

function normalizeNonEmptyString(value, max = 200) {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length > max ? trimmed.slice(0, max) : trimmed;
}

function normalizeClientEventField(event) {
  const out = {};
  for (const key of ['suggestionId', 'kind', 'trigger', 'reason', 'errorCode', 'panel']) {
    const value = normalizeNonEmptyString(event[key], 200);
    if (value !== undefined) out[key] = value;
  }
  for (const key of ['length', 'suggestedCount', 'turnCount', 'messageCount', 'totalChars']) {
    const value = event[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) out[key] = Math.trunc(value);
  }
  for (const key of ['longContext', 'hadDraft', 'autoOpened']) {
    if (typeof event[key] === 'boolean') out[key] = event[key];
  }
  if (Array.isArray(event.suggestionIds)) {
    out.suggestionIds = event.suggestionIds
      .filter((item) => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim().slice(0, 160))
      .slice(0, 12);
  }
  if (Array.isArray(event.suggestionKinds)) {
    out.suggestionKinds = event.suggestionKinds
      .filter((item) => typeof item === 'string' && item.trim().length > 0)
      .map((item) => item.trim().slice(0, 40))
      .slice(0, 12);
  }
  return out;
}

function rpcErrorFromException(error) {
  if (error instanceof TeleprompterError) {
    const code = KNOWN_ERROR_CODES.has(error.code) ? error.code : 'internal';
    return {
      ok: false,
      error: {
        code,
        message: sanitizeErrorMessage(error.message, 300),
        details: error.details && typeof error.details === 'object' ? error.details : {},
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

function normalizeRuntimeCommands(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!name) continue;
    const descriptor = {
      name,
      description: typeof item.description === 'string' ? item.description : '',
    };
    if (item.input && typeof item.input === 'object' && !Array.isArray(item.input)) {
      descriptor.input = {
        hint: typeof item.input.hint === 'string' ? item.input.hint : '',
        attachments: item.input.attachments === true,
      };
    }
    out.push(descriptor);
  }
  return out;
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
  const verifier = typeof d.verifier === 'function'
    ? d.verifier
    : coreCapabilityIndex.verifyCapabilityIndex;
  const merger = typeof d.merger === 'function'
    ? d.merger
    : coreCapabilityIndex.mergeRuntimeCapabilities;

  let nativeToolsProvider = typeof d.nativeToolsProvider === 'function' ? d.nativeToolsProvider : () => [];
  let sessionContextProvider = typeof d.sessionContextProvider === 'function'
    ? d.sessionContextProvider
    : async () => ({ events: [], header: null });
  let commandsProvider = typeof d.commandsProvider === 'function' ? d.commandsProvider : async () => [];
  let userSkillsProvider = typeof d.userSkillsProvider === 'function' ? d.userSkillsProvider : async () => [];

  let cachedIndex = null;
  let cachedIndexAt = 0;
  let cachedToolsSignature = '';
  let lastIndex = null;
  let lastIndexStats = null;
  let lastVerifiedAt = null;
  let disposed = false;

  async function appendEventSafe(event) {
    if (!eventLog || typeof eventLog.append !== 'function') return;
    try {
      await eventLog.append(event);
    } catch (error) {
      logWarn(logger, `teleprompter event append failed: ${sanitizeErrorMessage(error?.message, 200)}`);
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

  async function resolveCommands(sessionId) {
    try {
      return normalizeRuntimeCommands(await commandsProvider(sessionId));
    } catch (error) {
      logWarn(logger, `commands provider failed: ${sanitizeErrorMessage(error?.message, 200)}`);
      return [];
    }
  }

  async function resolveUserSkills(sessionId) {
    try {
      const raw = await userSkillsProvider(sessionId);
      return Array.isArray(raw) ? raw : [];
    } catch (error) {
      logWarn(logger, `user skills provider failed: ${sanitizeErrorMessage(error?.message, 200)}`);
      return [];
    }
  }

  async function resolveSessionContext(sessionId) {
    try {
      const raw = await sessionContextProvider(sessionId);
      if (Array.isArray(raw)) return { events: raw, header: null };
      return {
        events: Array.isArray(raw?.events) ? raw.events : [],
        header: raw?.header && typeof raw.header === 'object' ? raw.header : null,
      };
    } catch (error) {
      throw new TeleprompterError(
        'context-failed',
        `session context unavailable: ${sanitizeErrorMessage(error?.message, 240)}`,
      );
    }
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

  async function ensureFileIndex(nativeTools) {
    const signature = sha256Hex(stableStringify(nativeTools));
    const currentMs = Date.parse(now());
    const referenceMs = Number.isFinite(currentMs) ? currentMs : Date.now();
    if (
      cachedIndex
      && signature === cachedToolsSignature
      && resolvedConfig.indexCacheTtlMs > 0
      && (referenceMs - cachedIndexAt) < resolvedConfig.indexCacheTtlMs
    ) {
      return cachedIndex;
    }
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
    cachedIndex = finalIndex;
    cachedIndexAt = referenceMs;
    cachedToolsSignature = signature;
    lastIndex = finalIndex;
    lastIndexStats = finalIndex.stats ?? null;
    lastVerifiedAt = finalIndex.verifiedAt ?? null;
    if (resolvedConfig.persistIndex && resolvedConfig.dataDir) {
      persistIndex(finalIndex);
      persistNativeTools(nativeTools);
    }
    return finalIndex;
  }

  async function suggest(payload, options = {}) {
    if (disposed) throw new TeleprompterError('bad-request', 'runtime is disposed');
    const signal = options && typeof options === 'object' ? options.signal : undefined;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new TeleprompterError('bad-request', 'payload must be an object');
    }
    const sessionId = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : '';
    if (!sessionId) {
      throw new TeleprompterError('bad-request', 'sessionId must be a non-empty string');
    }
    if (payload.draftText !== undefined && payload.draftText !== null && typeof payload.draftText !== 'string') {
      throw new TeleprompterError('bad-request', 'draftText must be a string');
    }
    const draftText = typeof payload.draftText === 'string' ? payload.draftText.slice(0, 4000) : '';
    const startedAt = Date.now();
    try {
      if (signal?.aborted) {
        throw new TeleprompterError('suggest-failed', 'suggestion request aborted');
      }
      const sessionSnapshot = await resolveSessionContext(sessionId);
      const nativeTools = await resolveNativeTools(sessionId);
      const [commands, userSkills] = await Promise.all([
        resolveCommands(sessionId),
        resolveUserSkills(sessionId),
      ]);
      if (signal?.aborted) {
        throw new TeleprompterError('suggest-failed', 'suggestion request aborted');
      }
      const fileIndex = await ensureFileIndex(nativeTools);
      const merged = merger(fileIndex, {
        config: coreConfig,
        commands,
        userSkills,
        now: now(),
      });
      const header = sessionSnapshot.header ?? {};
      const presetId = header.agentPreset ?? header.preset ?? header.agentPresetId ?? null;
      const context = extractConversationContext(sessionSnapshot.events, { draftText, presetId });
      const longContext = isLongContext(context, resolvedConfig);
      const suggestions = recommendCapabilities(merged, context, {
        maxSuggestions: resolvedConfig.maxSuggestions,
        longContextMinTurns: resolvedConfig.longContextMinTurns,
        longContextMinMessages: resolvedConfig.longContextMinMessages,
        longContextMinChars: resolvedConfig.longContextMinChars,
      });
      const inventory = {
        total: merged.stats?.verified ?? 0,
        recommendable: merged.stats?.recommendable ?? 0,
        skills: merged.stats?.byType?.skill ?? 0,
        commands: merged.stats?.byType?.command ?? 0,
        tools: merged.stats?.byType?.['native-tool'] ?? 0,
        presets: merged.stats?.byType?.preset ?? 0,
        promptTemplates: merged.stats?.byType?.['prompt-template'] ?? 0,
      };
      return {
        sessionId,
        suggestions,
        context: {
          turnCount: context.turnCount,
          userTurnCount: context.userTurnCount,
          assistantTurnCount: context.assistantTurnCount,
          messageCount: context.messageCount,
          totalChars: context.totalChars,
          approxTokens: context.approxTokens,
          longContext,
          latestMessageRole: context.lastMessageRole,
          hasDraft: context.draftText.length > 0,
          presetId: context.presetId,
        },
        inventory,
        indexStats: merged.stats ?? null,
        generatedAt: now(),
        elapsedMs: Math.max(0, Date.now() - startedAt),
      };
    } catch (error) {
      const isCoded = error instanceof TeleprompterError;
      const code = isCoded && (error.code === 'context-failed' || error.code === 'index-failed')
        ? error.code
        : 'suggest-failed';
      const safeError = new TeleprompterError(
        code,
        sanitizeErrorMessage(error?.message ?? 'suggestion failed', 300),
        isCoded ? error.details : {},
      );
      await appendEventSafe({
        type: 'suggest_failed',
        sessionId,
        code: safeError.code,
        message: safeError.message,
        elapsedMs: Math.max(0, Date.now() - startedAt),
      });
      throw safeError;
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

  function status() {
    const configSummary = {
      collectEvents: resolvedConfig.collectEvents,
      storeText: resolvedConfig.storeText,
      maxSuggestions: resolvedConfig.maxSuggestions,
      longContextMinTurns: resolvedConfig.longContextMinTurns,
      longContextMinMessages: resolvedConfig.longContextMinMessages,
      longContextMinChars: resolvedConfig.longContextMinChars,
      indexCacheTtlMs: resolvedConfig.indexCacheTtlMs,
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
    cachedIndex = null;
    lastIndex = null;
  }

  function setNativeToolsProvider(fn) {
    nativeToolsProvider = typeof fn === 'function' ? fn : () => [];
    cachedIndex = null;
    cachedToolsSignature = '';
    return api;
  }

  function setSessionContextProvider(fn) {
    sessionContextProvider = typeof fn === 'function' ? fn : async () => ({ events: [], header: null });
    return api;
  }

  function setCommandsProvider(fn) {
    commandsProvider = typeof fn === 'function' ? fn : async () => [];
    return api;
  }

  function setUserSkillsProvider(fn) {
    userSkillsProvider = typeof fn === 'function' ? fn : async () => [];
    return api;
  }

  function invalidateIndex() {
    cachedIndex = null;
    cachedToolsSignature = '';
  }

  const api = {
    suggest,
    recordEvent,
    status,
    dispose,
    invalidateIndex,
    setNativeToolsProvider,
    setSessionContextProvider,
    setCommandsProvider,
    setUserSkillsProvider,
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
      if (endpoint === 'suggest') {
        value = await runtime.suggest(payload, { signal });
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
