// Host LLM adapter: maps the teleprompter's simple messages/llm contract onto
// the DSH `llm.stream()` StreamChunk protocol without importing DSH packages.

function makeAbortError() {
  const error = new Error('LLM aborted');
  error.name = 'AbortError';
  return error;
}

function toContentBlocks(content) {
  if (Array.isArray(content)) return content;
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (content === undefined || content === null) return [];
  return [{ type: 'text', text: String(content) }];
}

function buildStreamMessages(messages) {
  const systemParts = [];
  const requestMessages = [];
  for (const message of Array.isArray(messages) ? messages : []) {
    if (!message || typeof message !== 'object') continue;
    const role = typeof message.role === 'string' ? message.role : 'user';
    if (role === 'system') {
      if (typeof message.content === 'string') systemParts.push(message.content);
      else if (message.content !== undefined && message.content !== null) {
        systemParts.push(String(message.content));
      }
      continue;
    }
    const normalizedRole = role === 'assistant' ? 'assistant' : 'user';
    requestMessages.push({ role: normalizedRole, content: toContentBlocks(message.content) });
  }
  return {
    system: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
    messages: requestMessages,
  };
}

/**
 * Consume a DSH StreamChunk async iterable into `{ text, usage }`.
 *
 * Text deltas are accumulated per block index; a `block-end` text block is
 * used only when that index produced no deltas. The stream must terminate with
 * a `finish` chunk. `error` and `aborted` finishes reject, and an abort signal
 * interrupts a stream that ignores cancellation.
 *
 * @param {AsyncIterable<object>|Iterable<object>} stream
 * @param {{signal?: AbortSignal}} [options]
 * @returns {Promise<{text: string, usage: object|null}>}
 */
export async function collectLlmStream(stream, options = {}) {
  const signal = options.signal;
  if (!stream || typeof stream !== 'object') throw new Error('LLM stream is not iterable');

  let iterator;
  if (typeof stream[Symbol.asyncIterator] === 'function') {
    iterator = stream[Symbol.asyncIterator]();
  } else if (typeof stream[Symbol.iterator] === 'function') {
    iterator = stream[Symbol.iterator]();
  } else {
    throw new Error('LLM stream is not iterable');
  }

  const textDeltas = new Map();
  const blockFallbacks = new Map();
  const seenDelta = new Set();
  let usage = null;
  let finished = false;

  const closeIterator = () => {
    if (!iterator || typeof iterator.return !== 'function') return;
    try {
      const result = iterator.return();
      if (result && typeof result.then === 'function') result.catch(() => {});
    } catch {
      // Best-effort cleanup only.
    }
  };

  let rejectOnAbort = null;
  let abortPromise = null;
  let removeAbortListener = () => {};
  if (signal) {
    abortPromise = new Promise((_, reject) => {
      rejectOnAbort = reject;
    });
    // Avoid unhandled rejection noise when the stream finishes normally.
    abortPromise.catch(() => {});
    if (signal.aborted) {
      closeIterator();
      throw makeAbortError();
    }
    const onAbort = () => rejectOnAbort(makeAbortError());
    signal.addEventListener('abort', onAbort, { once: true });
    removeAbortListener = () => signal.removeEventListener('abort', onAbort);
  }

  try {
    while (true) {
      let step;
      try {
        const nextPromise = iterator.next();
        step = abortPromise ? await Promise.race([nextPromise, abortPromise]) : await nextPromise;
      } catch (error) {
        if (signal && signal.aborted) throw makeAbortError();
        throw error;
      }
      if (!step || step.done) break;
      const chunk = step.value;
      if (!chunk || typeof chunk !== 'object') continue;

      switch (chunk.type) {
        case 'text-delta': {
          if (typeof chunk.text === 'string') {
            const key = typeof chunk.index === 'number' ? chunk.index : 0;
            textDeltas.set(key, (textDeltas.get(key) ?? '') + chunk.text);
            seenDelta.add(key);
          }
          break;
        }
        case 'block-end': {
          const key = typeof chunk.index === 'number' ? chunk.index : 0;
          const block = chunk.block;
          if (
            block
            && block.type === 'text'
            && typeof block.text === 'string'
            && !seenDelta.has(key)
            && !blockFallbacks.has(key)
          ) {
            blockFallbacks.set(key, block.text);
          }
          break;
        }
        case 'usage': {
          if (chunk.usage && typeof chunk.usage === 'object') {
            usage = { ...chunk.usage };
          }
          break;
        }
        case 'finish': {
          const reason = chunk.reason && typeof chunk.reason === 'object'
            ? chunk.reason
            : { kind: chunk.kind, failure: chunk.failure };
          if (reason.kind === 'error') {
            const failure = reason.failure && typeof reason.failure === 'object' ? reason.failure : {};
            throw new Error(
              `LLM error ${failure.code ?? 'UNKNOWN'}: ${failure.message ?? 'unknown error'}`,
            );
          }
          if (reason.kind === 'aborted') throw new Error('LLM aborted');
          finished = true;
          break;
        }
        default:
          break;
      }
      if (finished) break;
    }
  } finally {
    removeAbortListener();
    closeIterator();
  }

  if (!finished) throw new Error('LLM stream ended without finish');

  const keys = [...new Set([...textDeltas.keys(), ...blockFallbacks.keys()])];
  keys.sort((a, b) => {
    if (typeof a === 'number' && typeof b === 'number') return a - b;
    const left = String(a);
    const right = String(b);
    return left < right ? -1 : left > right ? 1 : 0;
  });
  let text = '';
  for (const key of keys) {
    if (textDeltas.has(key)) text += textDeltas.get(key);
    else if (blockFallbacks.has(key)) text += blockFallbacks.get(key);
  }

  return { text, usage: usage ?? null };
}

/**
 * Create the `llm(messages, { signal })` function consumed by `generateDraft`.
 *
 * @param {object} params
 * @param {{stream: Function}} params.llm DSH llm service
 * @param {{provider?: string, model?: string}} params.route
 * @param {string} params.sessionId
 * @param {object} [params.config]
 * @param {AbortSignal} [params.signal]
 * @param {number} [params.timeoutMs]
 * @returns {(messages: object[], options?: {signal?: AbortSignal}) => Promise<{text: string, usage: object|null}>}
 */
export function createLlmCall({ llm, route, sessionId, config, signal, timeoutMs } = {}) {
  if (!llm || typeof llm.stream !== 'function') {
    throw new TypeError('llm service with a stream() method is required');
  }
  const cfg = config && typeof config === 'object' ? config : {};
  const routeObj = route && typeof route === 'object' ? route : {};

  const resolvedTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0
    ? timeoutMs
    : typeof cfg.timeoutMs === 'number' && Number.isFinite(cfg.timeoutMs) && cfg.timeoutMs >= 0
      ? cfg.timeoutMs
      : 60000;
  const timeoutSignal = AbortSignal.timeout(resolvedTimeout);
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;

  return async (messages, callOptions = {}) => {
    const callSignal = callOptions && callOptions.signal;
    const merged = callSignal ? AbortSignal.any([combinedSignal, callSignal]) : combinedSignal;
    if (merged.aborted) throw makeAbortError();

    const { system, messages: requestMessages } = buildStreamMessages(messages);
    const stream = llm.stream({
      provider: routeObj.provider ?? cfg.provider,
      model: routeObj.model ?? cfg.model,
      system,
      messages: requestMessages,
      temperature: cfg.temperature ?? 0,
      maxTokens: cfg.maxTokens ?? 2048,
      purpose: 'teleprompter',
      sessionId,
      signal: merged,
    });
    return collectLlmStream(stream, { signal: merged });
  };
}
