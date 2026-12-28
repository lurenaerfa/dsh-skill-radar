// Local JSONL event log for the teleprompter.
//
// Design constraints:
// - No network, no third-party dependencies, synchronous appends so ordering and
//   evidence are reliable.
// - Text bodies are never written unless storeText=true (and even then capped).
// - Credential-looking keys are recursively removed before anything is written.
// - Aggregation (summarizeEvents) is a pure, deterministic function of events.

import fs from 'node:fs';
import path from 'node:path';

export const MAX_TEXT_LENGTH = 20000;
const EVENTS_FILE_NAME = 'events.jsonl';
const TEXT_FIELDS = new Set(['requestText', 'draftText', 'editedText', 'text']);
const GENERATION_MODES = ['llm', 'llm-repaired', 'fallback'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function compareStr(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function roundTo(value, digits) {
  if (!finiteNumber(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function nonNegativeNumber(value) {
  return finiteNumber(value) && value >= 0 ? value : null;
}

/**
 * Normalize a key so that apiKey / API_KEY / api-key / x-api-key all match the
 * same secret patterns while metric names like `tokens` or `tokenCount` survive.
 */
function isSensitiveKey(key) {
  const normalized = String(key).toLowerCase().replace(/[^a-z0-9]/g, '');
  if (
    normalized === 'token' ||
    normalized === 'authorization' ||
    normalized === 'cookie' ||
    normalized === 'cookies' ||
    normalized === 'setcookie' ||
    normalized === 'secret' ||
    normalized === 'secrets' ||
    normalized === 'password' ||
    normalized === 'passwd' ||
    normalized === 'credential' ||
    normalized === 'credentials' ||
    normalized === 'apikey' ||
    normalized === 'auth' ||
    normalized === 'bearer'
  ) {
    return true;
  }
  // Plural `tokens` is a usage metric, never a credential.
  if (normalized.endsWith('token')) return true;
  if (normalized.endsWith('cookie')) return true;
  if (normalized.includes('secret')) return true;
  if (normalized.includes('password') || normalized.includes('passwd')) return true;
  if (normalized.includes('apikey')) return true;
  if (normalized.includes('credential')) return true;
  if (normalized.includes('privatekey') || normalized.includes('accesskey')) return true;
  if (normalized.endsWith('authorization')) return true;
  return false;
}

function sanitizeValue(value, storeText, state, seen) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'function' || typeof value === 'symbol') return undefined;
  if (value instanceof Date) return value.toISOString();
  if (seen.has(value)) {
    throw new TypeError('cannot serialize circular event');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      const out = [];
      for (const item of value) {
        const sanitized = sanitizeValue(item, storeText, state, seen);
        out.push(sanitized === undefined ? null : sanitized);
      }
      return out;
    }
    const out = {};
    for (const key of Object.keys(value)) {
      if (isSensitiveKey(key)) {
        state.secretsRemoved += 1;
        continue;
      }
      const child = value[key];
      if (TEXT_FIELDS.has(key)) {
        if (!storeText) {
          state.removedText = true;
          continue;
        }
        if (typeof child === 'string' && child.length > MAX_TEXT_LENGTH) {
          state.truncated = true;
          out[key] = child.slice(0, MAX_TEXT_LENGTH);
          continue;
        }
        const sanitized = sanitizeValue(child, storeText, state, seen);
        if (sanitized !== undefined) out[key] = sanitized;
        continue;
      }
      const sanitized = sanitizeValue(child, storeText, state, seen);
      if (sanitized !== undefined) out[key] = sanitized;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

function parseJsonlText(text) {
  let source = typeof text === 'string' ? text : String(text ?? '');
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  const events = [];
  let invalidLines = 0;
  for (const rawLine of source.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    let value;
    try {
      value = JSON.parse(line);
    } catch {
      invalidLines += 1;
      continue;
    }
    if (!isPlainObject(value)) {
      invalidLines += 1;
      continue;
    }
    events.push(value);
  }
  return { events, invalidLines };
}

/**
 * Parse a JSONL events file, skipping blank and corrupt lines.
 *
 * @param {string} filePath
 * @returns {{events: object[], invalidLines: number}}
 */
export function readEventsFile(filePath) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new TypeError('filePath is required');
  }
  const text = fs.readFileSync(filePath, 'utf8');
  return parseJsonlText(text);
}

function createEventLogInternal({
  dataDir,
  enabled = true,
  storeText = false,
  now = () => new Date().toISOString(),
  fsImpl,
} = {}) {
  if (typeof dataDir !== 'string' || dataDir.trim().length === 0) {
    throw new TypeError('dataDir is required');
  }
  const resolvedDataDir = path.resolve(dataDir);
  const logFilePath = path.join(resolvedDataDir, EVENTS_FILE_NAME);
  const isEnabled = Boolean(enabled);
  const storeTextEnabled = storeText === true;
  const nowFn = typeof now === 'function' ? now : () => new Date().toISOString();
  const io = {
    mkdirSync: fs.mkdirSync,
    appendFileSync: fs.appendFileSync,
    existsSync: fs.existsSync,
    readFileSync: fs.readFileSync,
    ...(fsImpl && typeof fsImpl === 'object' ? fsImpl : {}),
  };
  let directoryReady = false;

  function ensureDirectory() {
    if (directoryReady) return;
    io.mkdirSync(resolvedDataDir, { recursive: true });
    directoryReady = true;
  }

  function append(event) {
    if (!isEnabled) return { written: false };
    if (!isPlainObject(event)) {
      throw new TypeError('event must be a plain object');
    }
    const state = { removedText: false, truncated: false, secretsRemoved: 0 };
    const record = sanitizeValue(event, storeTextEnabled, state, new WeakSet());
    if (record.ts === undefined || record.ts === null) {
      record.ts = nowFn();
    }
    if (record.v === undefined) record.v = 1;
    if (!storeTextEnabled && state.removedText) {
      record.textStored = false;
    }
    if (storeTextEnabled && state.truncated) {
      record.truncated = true;
    }
    const line = `${JSON.stringify(record)}\n`;
    ensureDirectory();
    io.appendFileSync(logFilePath, line, 'utf8');
    return { written: true, path: logFilePath };
  }

  function readAll() {
    if (!io.existsSync(logFilePath)) return [];
    const text = io.readFileSync(logFilePath, 'utf8');
    return parseJsonlText(text).events;
  }

  function summarize() {
    return summarizeEvents(readAll());
  }

  function close() {
    // Appends are synchronous; nothing is buffered.
  }

  return {
    get enabled() {
      return isEnabled;
    },
    get storeText() {
      return storeTextEnabled;
    },
    get logPath() {
      return logFilePath;
    },
    append,
    readAll,
    summarize,
    close,
  };
}

/**
 * Create a local JSONL event log.
 *
 * @param {object} params
 * @param {string} params.dataDir required; events are stored at <dataDir>/events.jsonl
 * @param {boolean} [params.enabled=true] when false, append is a no-op and nothing touches the fs
 * @param {boolean} [params.storeText=false] when false, requestText/draftText/editedText/text are removed
 * @param {() => string} [params.now] timestamp generator for events without ts
 * @param {object} [params.fsImpl] optional fs override (mkdirSync/appendFileSync/existsSync/readFileSync)
 */
export function createEventLog(params) {
  return createEventLogInternal(params);
}

function tokensFrom(value) {
  const direct = nonNegativeNumber(value);
  if (direct !== null) return direct;
  if (!isPlainObject(value)) return null;
  for (const key of ['totalTokens', 'total_tokens', 'tokens', 'total']) {
    const candidate = nonNegativeNumber(value[key]);
    if (candidate !== null) return candidate;
  }
  const prompt = nonNegativeNumber(
    value.promptTokens ?? value.prompt_tokens ?? value.inputTokens ?? value.input_tokens,
  );
  const completion = nonNegativeNumber(
    value.completionTokens ?? value.completion_tokens ?? value.outputTokens ?? value.output_tokens,
  );
  if (prompt !== null || completion !== null) {
    return (prompt ?? 0) + (completion ?? 0);
  }
  return null;
}

function eventTokens(event) {
  for (const key of ['tokens', 'usage', 'totalTokens']) {
    if (event[key] !== undefined && event[key] !== null) {
      const value = tokensFrom(event[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

function lengthOf(event, fieldKeys, fallbackTextKeys) {
  for (const key of fieldKeys) {
    const value = nonNegativeNumber(event[key]);
    if (value !== null) return value;
  }
  for (const key of fallbackTextKeys) {
    if (typeof event[key] === 'string') return event[key].length;
  }
  return null;
}

function generatedLengthOf(event) {
  return lengthOf(
    event,
    ['generatedLength', 'draftTextLength', 'draftLength', 'generatedTextLength'],
    ['draftText'],
  );
}

function adoptedLengthOf(event) {
  return lengthOf(
    event,
    ['adoptedLength', 'editedTextLength', 'editedLength', 'finalLength'],
    ['editedText', 'draftText'],
  );
}

function sessionIdOf(event) {
  for (const key of ['sessionId', 'session']) {
    if (typeof event[key] === 'string' && event[key].length > 0) return event[key];
  }
  return null;
}

function draftIdOf(event) {
  return typeof event.draftId === 'string' && event.draftId.trim().length > 0
    ? event.draftId
    : null;
}

function errorCodeOf(event) {
  for (const key of ['code', 'errorCode', 'reason']) {
    if (typeof event[key] === 'string' && event[key].trim().length > 0) {
      return event[key].trim();
    }
  }
  if (isPlainObject(event.error) && typeof event.error.code === 'string' && event.error.code.trim()) {
    return event.error.code.trim();
  }
  return null;
}

function eventTypeOfSessionEvent(event) {
  for (const key of ['eventType', 'event', 'eventName', 'sessionEventType']) {
    if (typeof event[key] === 'string' && event[key].trim().length > 0) {
      return event[key].trim();
    }
  }
  return null;
}

function sortedCountObject(map) {
  const out = {};
  for (const key of [...map.keys()].sort(compareStr)) {
    out[key] = map.get(key);
  }
  return out;
}

function average(samples) {
  if (samples.length === 0) return null;
  let sum = 0;
  for (const value of samples) sum += value;
  return sum / samples.length;
}

function percentile95(samples) {
  if (samples.length === 0) return null;
  const sorted = samples.slice().sort((a, b) => a - b);
  const rank = Math.ceil(0.95 * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

/**
 * Deterministically aggregate an array of events (does not read files, does not
 * mutate input). Tolerates malformed events and missing numeric fields.
 */
export function summarizeEvents(events) {
  const list = Array.isArray(events) ? events : [];
  const byTypeMap = new Map();
  const errorsMap = new Map();
  const sideEffectMap = new Map();
  const sessions = new Map();
  const generationModes = {};
  for (const mode of GENERATION_MODES) generationModes[mode] = 0;
  const uniqueAdoptions = new Set();
  const copiedDraftKeys = new Set();
  const editDistances = [];
  const generatedLengths = [];
  const adoptedLengths = [];
  const latencies = [];
  const tokenSamples = [];
  const suggestedUniqueKeys = new Set();
  const copiedSuggestionKeys = new Set();
  const filledSuggestionKeys = new Set();
  const suggestionTriggerMap = new Map();
  const suggestionKindMap = new Map();
  let suggestionShownEvents = 0;
  let suggestionCopyEvents = 0;
  let suggestionFillEvents = 0;
  let suggestionLongContextShown = 0;

  let total = 0;
  let generated = 0;
  let failed = 0;
  let copied = 0;
  let adoptedAfterCopied = 0;
  let abandonedExplicit = 0;
  let totalEditDistance = 0;
  let totalTokens = 0;
  let unknownCapabilityReferences = 0;

  const sessionRecord = (sessionId) => {
    if (!sessions.has(sessionId)) {
      sessions.set(sessionId, {
        generated: 0,
        adopted: 0,
        copied: 0,
        abandoned: 0,
        failed: 0,
        total: 0,
        adoptedKeys: new Set(),
      });
    }
    return sessions.get(sessionId);
  };

  for (let index = 0; index < list.length; index += 1) {
    const event = list[index];
    if (!isPlainObject(event)) continue;
    total += 1;
    const type = typeof event.type === 'string' && event.type.length > 0 ? event.type : null;
    if (type !== null) {
      byTypeMap.set(type, (byTypeMap.get(type) ?? 0) + 1);
    }
    const sessionId = sessionIdOf(event);
    const session = sessionId !== null ? sessionRecord(sessionId) : null;
    if (session) session.total += 1;

    const refs = nonNegativeNumber(event.unknownCapabilityReferences);
    if (refs !== null) unknownCapabilityReferences += refs;

    if (type === 'draft_generated') {
      generated += 1;
      if (session) session.generated += 1;
      const latency = nonNegativeNumber(event.latencyMs);
      if (latency !== null) latencies.push(latency);
      const tokens = eventTokens(event);
      if (tokens !== null) {
        tokenSamples.push(tokens);
        totalTokens += tokens;
      }
      const length = generatedLengthOf(event);
      if (length !== null) generatedLengths.push(length);
      if (typeof event.generationMode === 'string' && Object.hasOwn(generationModes, event.generationMode)) {
        generationModes[event.generationMode] += 1;
      }
    } else if (type === 'draft_failed' || type === 'error' || type === 'draft_adopt_failed') {
      if (type === 'draft_failed') {
        failed += 1;
        if (session) session.failed += 1;
      }
      const code = errorCodeOf(event);
      if (code !== null) errorsMap.set(code, (errorsMap.get(code) ?? 0) + 1);
    } else if (type === 'draft_copied') {
      copied += 1;
      if (session) session.copied += 1;
      const draftId = draftIdOf(event);
      if (draftId !== null) copiedDraftKeys.add(`draft:${draftId}`);
    } else if (type === 'draft_adopted') {
      const draftId = draftIdOf(event);
      const requestId =
        typeof event.requestId === 'string' && event.requestId.trim().length > 0
          ? event.requestId
          : null;
      const adoptionKey = draftId !== null
        ? `draft:${draftId}`
        : requestId !== null
          ? `request:${requestId}`
          : `event:${index}`;
      const firstForSession = !session || !session.adoptedKeys.has(adoptionKey);
      if (session && firstForSession) {
        session.adoptedKeys.add(adoptionKey);
        session.adopted += 1;
      }
      if (uniqueAdoptions.has(adoptionKey)) continue;
      uniqueAdoptions.add(adoptionKey);
      if (draftId !== null && copiedDraftKeys.has(`draft:${draftId}`)) {
        adoptedAfterCopied += 1;
      }
      const editDistance = nonNegativeNumber(event.editDistance);
      if (editDistance !== null) {
        editDistances.push(editDistance);
        totalEditDistance += editDistance;
      }
      const adoptedLength = adoptedLengthOf(event);
      if (adoptedLength !== null) adoptedLengths.push(adoptedLength);
    } else if (type === 'draft_abandoned') {
      abandonedExplicit += 1;
      if (session) session.abandoned += 1;
    } else if (type === 'session_event') {
      const eventType = eventTypeOfSessionEvent(event);
      if (eventType !== null) {
        sideEffectMap.set(eventType, (sideEffectMap.get(eventType) ?? 0) + 1);
      }
    } else if (type === 'suggestions_shown') {
      suggestionShownEvents += 1;
      if (event.longContext === true) suggestionLongContextShown += 1;
      if (typeof event.trigger === 'string' && event.trigger.trim()) {
        const trigger = event.trigger.trim();
        suggestionTriggerMap.set(trigger, (suggestionTriggerMap.get(trigger) ?? 0) + 1);
      }
      if (Array.isArray(event.suggestionKinds)) {
        for (const kind of event.suggestionKinds) {
          if (typeof kind !== 'string' || !kind.trim()) continue;
          suggestionKindMap.set(kind.trim(), (suggestionKindMap.get(kind.trim()) ?? 0) + 1);
        }
      }
      if (Array.isArray(event.suggestionIds)) {
        for (const id of event.suggestionIds) {
          if (typeof id !== 'string' || !id.trim()) continue;
          suggestedUniqueKeys.add(`${sessionId ?? ''}:${id.trim()}`);
        }
      }
    } else if (type === 'suggestion_copied') {
      suggestionCopyEvents += 1;
      if (typeof event.suggestionId === 'string' && event.suggestionId.trim()) {
        copiedSuggestionKeys.add(`${sessionId ?? ''}:${event.suggestionId.trim()}`);
      }
      if (typeof event.kind === 'string' && event.kind.trim()) {
        suggestionKindMap.set(event.kind.trim(), (suggestionKindMap.get(event.kind.trim()) ?? 0) + 1);
      }
    } else if (type === 'suggestion_filled') {
      suggestionFillEvents += 1;
      if (typeof event.suggestionId === 'string' && event.suggestionId.trim()) {
        filledSuggestionKeys.add(`${sessionId ?? ''}:${event.suggestionId.trim()}`);
      }
      if (typeof event.kind === 'string' && event.kind.trim()) {
        suggestionKindMap.set(event.kind.trim(), (suggestionKindMap.get(event.kind.trim()) ?? 0) + 1);
      }
    }
  }

  const adopted = uniqueAdoptions.size;
  const adoptionRate = generated > 0 ? adopted / generated : 0;
  const unadoptedRate = generated > 0 ? (generated - adopted) / generated : 0;

  const avgEditDistance = average(editDistances);
  const avgGeneratedLength = average(generatedLengths);
  const avgAdoptedLength = average(adoptedLengths);
  const avgLatencyMs = average(latencies);
  const p95LatencyMs = percentile95(latencies);
  const avgTokens = average(tokenSamples);
  const uniqueSuggestionsShown = suggestedUniqueKeys.size;
  const uniqueSuggestionsCopied = copiedSuggestionKeys.size;
  const uniqueSuggestionsFilled = filledSuggestionKeys.size;

  const bySession = {};
  for (const sessionId of [...sessions.keys()].sort(compareStr)) {
    const s = sessions.get(sessionId);
    bySession[sessionId] = {
      generated: s.generated,
      adopted: s.adopted,
      copied: s.copied,
      abandoned: s.abandoned,
      failed: s.failed,
      total: s.total,
    };
  }

  return {
    total,
    byType: sortedCountObject(byTypeMap),
    generated,
    failed,
    adopted,
    adoptedUniqueDraftIds: adopted,
    copied,
    adoptedAfterCopied,
    abandonedExplicit,
    adoptionRate: roundTo(adoptionRate, 4),
    unadoptedRate: roundTo(unadoptedRate, 4),
    avgEditDistance: avgEditDistance === null ? null : roundTo(avgEditDistance, 2),
    totalEditDistance: roundTo(totalEditDistance, 2),
    avgGeneratedLength: avgGeneratedLength === null ? null : roundTo(avgGeneratedLength, 2),
    avgAdoptedLength: avgAdoptedLength === null ? null : roundTo(avgAdoptedLength, 2),
    avgLatencyMs: avgLatencyMs === null ? null : roundTo(avgLatencyMs, 2),
    p95LatencyMs: p95LatencyMs === null ? null : roundTo(p95LatencyMs, 2),
    totalTokens: roundTo(totalTokens, 2),
    avgTokens: avgTokens === null ? null : roundTo(avgTokens, 2),
    unknownCapabilityReferences,
    generationModes,
    sideEffectCounts: sortedCountObject(sideEffectMap),
    suggestions: {
      shownEvents: suggestionShownEvents,
      uniqueShown: uniqueSuggestionsShown,
      copyEvents: suggestionCopyEvents,
      fillEvents: suggestionFillEvents,
      uniqueCopied: uniqueSuggestionsCopied,
      uniqueFilled: uniqueSuggestionsFilled,
      copyRate: uniqueSuggestionsShown > 0 ? roundTo(uniqueSuggestionsCopied / uniqueSuggestionsShown, 4) : 0,
      fillRate: uniqueSuggestionsShown > 0 ? roundTo(uniqueSuggestionsFilled / uniqueSuggestionsShown, 4) : 0,
      longContextShown: suggestionLongContextShown,
      byTrigger: sortedCountObject(suggestionTriggerMap),
      byKind: sortedCountObject(suggestionKindMap),
    },
    bySession,
    errors: sortedCountObject(errorsMap),
  };
}

function percent(ratio) {
  const value = finiteNumber(ratio) ? ratio * 100 : 0;
  return `${value.toFixed(2)}%`;
}

function numberText(value, digits = 2) {
  if (value === null || value === undefined) return '无';
  if (!finiteNumber(value)) return '无';
  return String(roundTo(value, digits));
}

function mapText(object) {
  const entries = Object.entries(object ?? {});
  if (entries.length === 0) return '无';
  return entries.map(([key, value]) => `${key}=${value}`).join(', ');
}

/**
 * Render a deterministic Chinese summary for CLI output.
 *
 * @param {object} summary output of summarizeEvents
 * @returns {string}
 */
export function formatSummaryText(summary) {
  const s = isPlainObject(summary) ? summary : summarizeEvents([]);
  const lines = [];
  lines.push(`事件总数: ${s.total ?? 0}`);
  lines.push(`生成: ${s.generated ?? 0}（失败 ${s.failed ?? 0}）`);
  lines.push(
    `采纳: ${s.adopted ?? 0}（唯一草稿 ${s.adoptedUniqueDraftIds ?? 0}，采纳率 ${percent(s.adoptionRate)}，未采纳率 ${percent(s.unadoptedRate)}）`,
  );
  lines.push(
    `复制: ${s.copied ?? 0}；显式放弃: ${s.abandonedExplicit ?? 0}；复制后采纳: ${s.adoptedAfterCopied ?? 0}`,
  );
  lines.push(
    `编辑距离: 平均 ${numberText(s.avgEditDistance)}，总计 ${numberText(s.totalEditDistance)}`,
  );
  lines.push(
    `长度: 生成平均 ${numberText(s.avgGeneratedLength)}，采纳平均 ${numberText(s.avgAdoptedLength)}`,
  );
  lines.push(
    `延迟: 平均 ${numberText(s.avgLatencyMs)}ms，p95 ${numberText(s.p95LatencyMs)}ms`,
  );
  lines.push(`Token: 总计 ${s.totalTokens ?? 0}，平均 ${numberText(s.avgTokens)}`);
  lines.push(`未知能力引用: ${s.unknownCapabilityReferences ?? 0}`);
  lines.push(`生成模式: ${mapText(s.generationModes)}`);
  const suggestionSummary = s.suggestions && typeof s.suggestions === 'object' ? s.suggestions : {};
  lines.push(
    `能力建议: 展示事件 ${suggestionSummary.shownEvents ?? 0}，唯一建议 ${suggestionSummary.uniqueShown ?? 0}，复制 ${suggestionSummary.uniqueCopied ?? 0}（复制率 ${percent(suggestionSummary.copyRate)}），填入输入框 ${suggestionSummary.uniqueFilled ?? 0}（填入率 ${percent(suggestionSummary.fillRate)}）`,
  );
  lines.push(`建议触发分布: ${mapText(suggestionSummary.byTrigger)}；能力类型: ${mapText(suggestionSummary.byKind)}`);
  lines.push(`副作用事件: ${mapText(s.sideEffectCounts)}`);
  lines.push(`错误: ${mapText(s.errors)}`);
  const sessionEntries = Object.entries(s.bySession ?? {});
  const sessionText = sessionEntries.length === 0
    ? '无'
    : sessionEntries
        .map(
          ([id, v]) =>
            `${id}(生成${v.generated}/采纳${v.adopted}/复制${v.copied}/放弃${v.abandoned}/失败${v.failed}/事件${v.total})`,
        )
        .join(', ');
  lines.push(`会话: ${sessionText}`);
  return lines.join('\n');
}
