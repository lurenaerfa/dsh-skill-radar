// Benchmark parsing and evaluation helpers for teleprompter retrieval/drafts.
//
// Pure functions only: no network, no LLM, no filesystem access except
// loadBenchmarkFile. Retrieval evaluation accepts an injectable retrieve
// function so tests never depend on the real index or model.

import fs from 'node:fs';
import { retrieveCapabilities } from './retrieval.mjs';

export const DEFAULT_RECALL_TARGET = 0.8;
const DEFAULT_TOP_K = 3;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finiteNumber(value) {
  return typeof value === 'number' && Number.isFinite(value);
}

function nonNegativeNumber(value) {
  return finiteNumber(value) && value >= 0 ? value : null;
}

function roundTo(value, digits) {
  if (!finiteNumber(value)) return value;
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function uniqueStrings(value) {
  if (!Array.isArray(value)) return [];
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string') continue;
    if (seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

function normalizeTopK(value) {
  if (finiteNumber(value)) return Math.max(0, Math.floor(value));
  return DEFAULT_TOP_K;
}

function extractCapabilities(indexOrCapabilities) {
  if (Array.isArray(indexOrCapabilities)) return indexOrCapabilities;
  if (isPlainObject(indexOrCapabilities) && Array.isArray(indexOrCapabilities.capabilities)) {
    return indexOrCapabilities.capabilities;
  }
  return [];
}

function knownIdSet(indexOrCapabilities) {
  const ids = new Set();
  for (const card of extractCapabilities(indexOrCapabilities)) {
    if (card && typeof card.id === 'string' && card.id.length > 0) ids.add(card.id);
  }
  return ids;
}

/**
 * Extract ordered, unique capability ids from retrieval results.
 * Accepts the real `{card: {id}}` shape plus raw cards / strings defensively.
 */
function candidateIdsFromResults(results) {
  if (!Array.isArray(results)) return [];
  const ids = [];
  const seen = new Set();
  for (const item of results) {
    let id = null;
    if (typeof item === 'string') id = item;
    else if (item && typeof item === 'object') {
      if (item.card && typeof item.card.id === 'string') id = item.card.id;
      else if (typeof item.id === 'string') id = item.id;
    }
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function sameSet(a, b) {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  if (set.size !== b.length) return false;
  for (const item of b) if (!set.has(item)) return false;
  return true;
}

function evaluateSelection(expectedRaw, selectedIds) {
  const expected = uniqueStrings(expectedRaw);
  const selected = uniqueStrings(selectedIds);
  const selectedSet = new Set(selected);
  const expectedSet = new Set(expected);
  const hit = expected.filter((id) => selectedSet.has(id));
  const missed = expected.filter((id) => !selectedSet.has(id));
  const extra = selected.filter((id) => !expectedSet.has(id));
  return { expected, selected, hit, missed, extra };
}

/**
 * Parse benchmark JSONL text.
 *
 * Each non-empty line must be a JSON object with:
 *   id: non-empty unique string
 *   request: non-empty string
 *   expectedCapabilities: string[] (may be empty = no suitable local capability)
 * Optional: notes (string), source (string).
 *
 * @param {string} text
 * @returns {{items: object[], errors: {line: number, message: string}[]}}
 */
export function parseBenchmarkJsonl(text) {
  let source = typeof text === 'string' ? text : String(text ?? '');
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  const items = [];
  const errors = [];
  const validIds = new Set();
  const lines = source.split(/\r?\n/);

  for (let index = 0; index < lines.length; index += 1) {
    const lineNumber = index + 1;
    const line = lines[index].trim();
    if (line.length === 0) continue;

    let value;
    try {
      value = JSON.parse(line);
    } catch (error) {
      errors.push({ line: lineNumber, message: `invalid JSON: ${error.message}` });
      continue;
    }
    if (!isPlainObject(value)) {
      errors.push({ line: lineNumber, message: 'line must be a JSON object' });
      continue;
    }
    if (typeof value.id !== 'string' || value.id.trim().length === 0) {
      errors.push({ line: lineNumber, message: 'missing or invalid id' });
      continue;
    }
    const id = value.id.trim();
    if (validIds.has(id)) {
      errors.push({ line: lineNumber, message: `duplicate id: ${id}` });
      continue;
    }
    if (typeof value.request !== 'string' || value.request.trim().length === 0) {
      errors.push({ line: lineNumber, message: 'missing or invalid request' });
      continue;
    }
    if (
      !Array.isArray(value.expectedCapabilities) ||
      !value.expectedCapabilities.every(
        (entry) => typeof entry === 'string' && entry.trim().length > 0,
      )
    ) {
      errors.push({
        line: lineNumber,
        message: 'expectedCapabilities must be an array of non-empty strings',
      });
      continue;
    }

    const item = {
      id,
      request: value.request,
      expectedCapabilities: value.expectedCapabilities.slice(),
    };
    if (typeof value.notes === 'string') item.notes = value.notes;
    if (typeof value.source === 'string') item.source = value.source;
    items.push(item);
    validIds.add(id);
  }

  return { items, errors };
}

/**
 * Load and parse a benchmark JSONL file. Throws a path-bearing error when the
 * file is missing or unreadable.
 *
 * @param {string} filePath
 * @returns {{items: object[], errors: {line: number, message: string}[]}}
 */
export function loadBenchmarkFile(filePath) {
  if (typeof filePath !== 'string' || filePath.trim().length === 0) {
    throw new TypeError('filePath is required');
  }
  let text;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    const wrapped = new Error(
      `benchmark file not found or unreadable: ${filePath} (${error.code ?? error.message})`,
    );
    wrapped.code = error.code;
    wrapped.cause = error;
    throw wrapped;
  }
  return parseBenchmarkJsonl(text);
}

function summarizeRetrievalMetrics(details, options) {
  const { n, topK, emptyRequests, falsePositiveEmptyRequests, unknownReferences } = options;
  let recallSum = 0;
  let precisionSum = 0;
  let recallCases = 0;
  let exactMatches = 0;
  for (const detail of details) {
    if (detail.expected.length > 0) {
      recallCases += 1;
      recallSum += detail.hit.length / detail.expected.length;
      precisionSum += detail.retrieved.length > 0
        ? detail.hit.length / detail.retrieved.length
        : 0;
    }
    if (sameSet(detail.expected, detail.retrieved)) exactMatches += 1;
  }
  return {
    n,
    topK,
    recallAtK: recallCases > 0 ? roundTo(recallSum / recallCases, 4) : 0,
    precisionAtK: recallCases > 0 ? roundTo(precisionSum / recallCases, 4) : 0,
    exactSetMatch: n > 0 ? roundTo(exactMatches / n, 4) : 0,
    emptyRequests,
    falsePositiveEmptyRequests,
    unknownReferences,
  };
}

/**
 * Evaluate retrieval against benchmark items using an injectable retrieve
 * function with the `retrieveCapabilities(index, request, options)` contract.
 *
 * @param {object[]} items
 * @param {object|object[]} indexOrCapabilities
 * @param {(index: object|object[], requestText: string, options: object) => object[]} [retrieve]
 * @param {{topK?: number, retrievalOptions?: object}} [options]
 */
export function evaluateRetrieval(items, indexOrCapabilities, retrieve, options = {}) {
  const list = Array.isArray(items) ? items : [];
  const retrieveFn = typeof retrieve === 'function' ? retrieve : retrieveCapabilities;
  const topK = normalizeTopK(options && options.topK);
  const retrievalOptions = isPlainObject(options && options.retrievalOptions)
    ? { ...options.retrievalOptions }
    : {};
  retrievalOptions.topK = topK;
  const knownIds = knownIdSet(indexOrCapabilities);

  const details = [];
  let emptyRequests = 0;
  let falsePositiveEmptyRequests = 0;
  let unknownReferences = 0;

  for (const item of list) {
    const id = item && typeof item.id === 'string' ? item.id : '';
    const request = item && typeof item.request === 'string' ? item.request : '';
    const expectedRaw = Array.isArray(item?.expectedCapabilities) ? item.expectedCapabilities : [];
    const expected = uniqueStrings(expectedRaw);

    const results = retrieveFn(indexOrCapabilities, request, { ...retrievalOptions });
    const retrieved = candidateIdsFromResults(results)
      .slice(0, topK)
      .filter((candidateId) => {
        if (knownIds.has(candidateId)) return true;
        unknownReferences += 1;
        return true;
      });

    const selection = evaluateSelection(expected, retrieved);

    if (expected.length === 0) {
      emptyRequests += 1;
      if (retrieved.length > 0) falsePositiveEmptyRequests += 1;
    }

    details.push({
      id,
      expected: selection.expected,
      retrieved: selection.selected,
      hit: selection.hit,
      missed: selection.missed,
      extra: selection.extra,
    });
  }

  const metrics = summarizeRetrievalMetrics(details, {
    n: list.length,
    topK,
    emptyRequests,
    falsePositiveEmptyRequests,
    unknownReferences,
  });
  return { ...metrics, details };
}

/**
 * Convenience wrapper that uses the real lexical retrieveCapabilities.
 */
export function evaluateRetrievalWithIndex(items, indexOrCapabilities, options = {}) {
  return evaluateRetrieval(items, indexOrCapabilities, retrieveCapabilities, options);
}

function parseDraftTokens(value) {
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
  if (prompt !== null || completion !== null) return (prompt ?? 0) + (completion ?? 0);
  return null;
}

function draftTokensOf(draft) {
  for (const key of ['tokens', 'usage', 'totalTokens']) {
    if (draft[key] !== undefined && draft[key] !== null) {
      const value = parseDraftTokens(draft[key]);
      if (value !== null) return value;
    }
  }
  return null;
}

function selectedIdsOf(draft) {
  if (!Array.isArray(draft.selectedCapabilities)) return [];
  const ids = [];
  const seen = new Set();
  for (const entry of draft.selectedCapabilities) {
    let id = null;
    if (typeof entry === 'string') id = entry;
    else if (entry && typeof entry === 'object' && typeof entry.id === 'string') id = entry.id;
    if (typeof id !== 'string' || id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}

function percentile95(samples) {
  if (samples.length === 0) return null;
  const sorted = samples.slice().sort((a, b) => a - b);
  const rank = Math.ceil(0.95 * sorted.length);
  const index = Math.min(sorted.length - 1, Math.max(0, rank - 1));
  return sorted[index];
}

/**
 * Evaluate draft generation using an injectable generate(requestText, item)
 * function (may be async). Never calls a real LLM itself.
 *
 * @param {object[]} items
 * @param {object|object[]} index
 * @param {(requestText: string, item: object) => object|Promise<object>} generate
 * @param {object} [options]
 */
export async function evaluateDrafts(items, index, generate, options = {}) {
  const list = Array.isArray(items) ? items : [];
  if (typeof generate !== 'function') {
    throw new TypeError('generate must be a function');
  }
  void options;
  void index;

  const generationModes = { llm: 0, 'llm-repaired': 0, fallback: 0 };
  const details = [];
  const recallSamples = [];
  const precisionSamples = [];
  const latencySamples = [];
  const tokenSamples = [];
  let schemaValidCount = 0;
  let unknownReferences = 0;
  let exactMatches = 0;
  let emptyExpected = 0;
  let emptySelectionOnExpectedEmpty = 0;
  let unexpectedSelectionOnExpectedEmpty = 0;
  let totalTokens = 0;

  for (const item of list) {
    const id = item && typeof item.id === 'string' ? item.id : '';
    const request = item && typeof item.request === 'string' ? item.request : '';
    const expectedRaw = Array.isArray(item?.expectedCapabilities) ? item.expectedCapabilities : [];
    const expected = uniqueStrings(expectedRaw);

    const rawDraft = await generate(request, item);
    const draft = isPlainObject(rawDraft) ? rawDraft : {};
    const selectedIds = selectedIdsOf(draft);
    const selection = evaluateSelection(expected, selectedIds);
    const schemaValid = draft.schemaValid === true && draft.validation?.valid === true;
    const draftUnknown = nonNegativeNumber(draft.unknownCapabilityReferences) ?? 0;
    const latencyMs = nonNegativeNumber(draft.latencyMs);
    const tokens = draftTokensOf(draft);
    const generationMode =
      typeof draft.generationMode === 'string' && draft.generationMode.length > 0
        ? draft.generationMode
        : null;

    if (schemaValid) schemaValidCount += 1;
    unknownReferences += draftUnknown;
    if (latencyMs !== null) latencySamples.push(latencyMs);
    if (tokens !== null) {
      tokenSamples.push(tokens);
      totalTokens += tokens;
    }
    if (generationMode !== null && Object.hasOwn(generationModes, generationMode)) {
      generationModes[generationMode] += 1;
    }

    if (expected.length > 0) {
      recallSamples.push(selection.hit.length / expected.length);
      precisionSamples.push(
        selectedIds.length > 0 ? selection.hit.length / selectedIds.length : 0,
      );
    } else {
      emptyExpected += 1;
      if (selectedIds.length === 0) emptySelectionOnExpectedEmpty += 1;
      else unexpectedSelectionOnExpectedEmpty += 1;
    }
    if (sameSet(selection.expected, selection.selected)) exactMatches += 1;

    details.push({
      id,
      expected: selection.expected,
      selected: selection.selected,
      hit: selection.hit,
      missed: selection.missed,
      extra: selection.extra,
      schemaValid,
      unknownCapabilityReferences: draftUnknown,
      latencyMs,
      tokens,
      generationMode,
    });
  }

  const n = list.length;
  const average = (samples) => {
    if (samples.length === 0) return null;
    let sum = 0;
    for (const value of samples) sum += value;
    return sum / samples.length;
  };
  const avgLatencyMs = average(latencySamples);
  const p95LatencyMs = percentile95(latencySamples);
  const avgTokens = average(tokenSamples);

  return {
    n,
    draftSchemaValidRate: n > 0 ? roundTo(schemaValidCount / n, 4) : 0,
    unknownReferences,
    recallAtSelected: recallSamples.length > 0 ? roundTo(average(recallSamples), 4) : 0,
    precisionAtSelected: precisionSamples.length > 0 ? roundTo(average(precisionSamples), 4) : 0,
    exactSetMatch: n > 0 ? roundTo(exactMatches / n, 4) : 0,
    emptyExpected,
    emptySelectionOnExpectedEmpty,
    unexpectedSelectionOnExpectedEmpty,
    avgLatencyMs: avgLatencyMs === null ? null : roundTo(avgLatencyMs, 2),
    p95LatencyMs: p95LatencyMs === null ? null : roundTo(p95LatencyMs, 2),
    totalTokens: roundTo(totalTokens, 2),
    avgTokens: avgTokens === null ? null : roundTo(avgTokens, 2),
    generationModes,
    details,
  };
}

/**
 * @param {{recallAtK?: number}} metrics
 * @param {number|{recallAtK?: number}} [target]
 * @returns {boolean}
 */
export function meetsRecallTarget(metrics, target = DEFAULT_RECALL_TARGET) {
  let threshold = target;
  if (isPlainObject(target)) threshold = target.recallAtK;
  if (typeof threshold !== 'number' || !Number.isFinite(threshold)) return false;
  if (!isPlainObject(metrics)) return false;
  const recall = metrics.recallAtK;
  if (typeof recall !== 'number' || !Number.isFinite(recall)) return false;
  return recall >= threshold;
}
