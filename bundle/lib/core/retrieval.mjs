// Deterministic lexical capability retrieval (no network, no embeddings).

const CJK_RANGES = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const ASCII_ALNUM = /[A-Za-z0-9]/;

/**
 * Tokenize mixed Chinese/English text into lowercase lexical tokens.
 *
 * English: lowercase, split on non-alphanumeric characters and on camelCase
 * boundaries, keep tokens of length >= 2.
 *
 * Chinese: a contiguous CJK run is converted to overlapping 2-grams. Bigrams
 * were chosen over whole-run tokens because a whole Chinese phrase almost
 * never equals the phrase used in a card, while bigrams still carry enough
 * context to avoid the noise of single characters. A run of exactly one CJK
 * character is kept as a single-character token as a fallback (e.g. "测").
 *
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const normalized = text.normalize('NFKC');
  const tokens = [];
  const chars = Array.from(normalized);
  let i = 0;

  while (i < chars.length) {
    const ch = chars[i];

    if (CJK_RANGES.test(ch)) {
      let run = '';
      while (i < chars.length && CJK_RANGES.test(chars[i])) {
        run += chars[i];
        i += 1;
      }
      const runChars = Array.from(run);
      if (runChars.length === 1) {
        tokens.push(runChars[0]);
      } else {
        for (let j = 0; j < runChars.length - 1; j += 1) {
          tokens.push(runChars[j] + runChars[j + 1]);
        }
      }
      continue;
    }

    if (ASCII_ALNUM.test(ch)) {
      let run = '';
      while (i < chars.length && ASCII_ALNUM.test(chars[i])) {
        run += chars[i];
        i += 1;
      }
      const parts = run
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(/\s+/);
      for (const part of parts) {
        const lower = part.toLowerCase();
        if (lower.length >= 2) tokens.push(lower);
      }
      continue;
    }

    i += 1;
  }

  return tokens;
}

const FIELD_ORDER = ['name', 'title', 'triggers', 'purpose', 'type', 'invocation'];

/**
 * Field weights. name/title/triggers are high-signal identifiers of a
 * capability, purpose is medium, and type/invocation are low-signal.
 */
const DEFAULT_WEIGHTS = Object.freeze({
  name: 4,
  title: 4,
  triggers: 4,
  purpose: 2,
  type: 0.5,
  invocation: 0.5,
});

const DEFAULT_TOP_K = 12;
// A positive floor: cards with zero lexical overlap are never returned.
const DEFAULT_MIN_SCORE = 0.01;
const SCORE_SCALE = 10000;

function toText(value, depth = 0) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value.map((item) => toText(item, depth + 1)).join(' ');
  }
  if (value && typeof value === 'object' && depth < 3) {
    return Object.values(value)
      .map((item) => toText(item, depth + 1))
      .join(' ');
  }
  return '';
}

function fieldText(card, field) {
  if (field === 'name') return toText(card.name);
  if (field === 'title') return toText(card.title);
  if (field === 'triggers') return toText(card.triggers);
  if (field === 'purpose') return toText(card.purpose);
  if (field === 'type') return toText(card.type);
  if (field === 'invocation') return toText(card.invocation);
  return '';
}

function extractCapabilities(indexOrCapabilities) {
  if (Array.isArray(indexOrCapabilities)) return indexOrCapabilities;
  if (
    indexOrCapabilities &&
    typeof indexOrCapabilities === 'object' &&
    Array.isArray(indexOrCapabilities.capabilities)
  ) {
    return indexOrCapabilities.capabilities;
  }
  return [];
}

function isEligibleCard(card) {
  return (
    Boolean(card) &&
    typeof card === 'object' &&
    typeof card.id === 'string' &&
    card.id.length > 0 &&
    card.verified === true &&
    card.recommendable === true
  );
}

function normalizeWeights(weights) {
  const result = { ...DEFAULT_WEIGHTS };
  if (weights && typeof weights === 'object') {
    for (const field of FIELD_ORDER) {
      const value = weights[field];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        result[field] = value;
      }
    }
  }
  return result;
}

function normalizeIntegerOption(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.floor(value));
  }
  return fallback;
}

function indexCard(card) {
  const fields = {};
  const allTokens = new Set();
  for (const field of FIELD_ORDER) {
    const counts = new Map();
    for (const token of tokenize(fieldText(card, field))) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
      allTokens.add(token);
    }
    fields[field] = counts;
  }
  return { card, fields, allTokens };
}

function roundScore(value) {
  return Math.round(value * SCORE_SCALE) / SCORE_SCALE;
}

function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Deterministic weighted lexical retrieval.
 *
 * Scoring formula (explainable TF-IDF with field weights):
 *
 *   idf(t) = ln(1 + (N - df(t) + 0.5) / (df(t) + 0.5)) + 0.5
 *   fieldScore(card, t) = sum_f weight[f] * (tf(f, t) > 0 ? 1 + ln(tf(f, t)) : 0)
 *   score(card) = sum_{t in unique(queryTokens)} idf(t) * fieldScore(card, t)
 *
 * N is the number of verified+recommendable cards considered and df(t) is the
 * number of those cards whose indexed fields contain t. The +0.5 floor on idf
 * keeps a matching single-card index usable; the +0.5 in the BM25 numerator
 * avoids zero/negative idf for terms present in many cards. Log-saturated term
 * frequency dampens repetition. Scores are rounded to 4 decimals, results are
 * sorted by score descending then card.id ascending (stable determinism).
 *
 * @param {object|object[]} indexOrCapabilities
 * @param {string} requestText
 * @param {object} [options]
 * @returns {{card: object, score: number, matchedTerms: string[], reason: string}[]}
 */
export function retrieveCapabilities(indexOrCapabilities, requestText, options = {}) {
  const queryTokens = [];
  const seenQuery = new Set();
  for (const token of tokenize(requestText)) {
    if (!seenQuery.has(token)) {
      seenQuery.add(token);
      queryTokens.push(token);
    }
  }
  if (queryTokens.length === 0) return [];

  const opts = options && typeof options === 'object' ? options : {};
  const topK = normalizeIntegerOption(opts.topK, DEFAULT_TOP_K);
  if (topK === 0) return [];
  const minScore =
    typeof opts.minScore === 'number' && Number.isFinite(opts.minScore)
      ? opts.minScore
      : DEFAULT_MIN_SCORE;
  const maxCandidates = normalizeIntegerOption(opts.maxCandidates, Infinity);
  if (maxCandidates === 0) return [];
  const weights = normalizeWeights(opts.weights);

  const eligible = extractCapabilities(indexOrCapabilities)
    .filter(isEligibleCard)
    .sort((a, b) => compareStrings(a.id, b.id));
  const considered = Number.isFinite(maxCandidates)
    ? eligible.slice(0, maxCandidates)
    : eligible;
  if (considered.length === 0) return [];

  const docs = considered.map(indexCard);
  const documentFrequency = new Map();
  for (const doc of docs) {
    for (const token of doc.allTokens) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const N = docs.length;
  const idfByToken = new Map();
  for (const token of queryTokens) {
    const df = documentFrequency.get(token) ?? 0;
    if (df > 0) {
      idfByToken.set(token, Math.log(1 + (N - df + 0.5) / (df + 0.5)) + 0.5);
    }
  }
  if (idfByToken.size === 0) return [];

  const results = [];
  for (const doc of docs) {
    let rawScore = 0;
    const matches = [];
    for (const token of queryTokens) {
      const idf = idfByToken.get(token);
      if (idf === undefined) continue;
      let fieldScore = 0;
      for (const field of FIELD_ORDER) {
        const tf = doc.fields[field].get(token) ?? 0;
        if (tf > 0) {
          fieldScore += weights[field] * (1 + Math.log(tf));
        }
      }
      if (fieldScore > 0) {
        const contribution = idf * fieldScore;
        rawScore += contribution;
        matches.push({ term: token, contribution });
      }
    }
    if (matches.length === 0) continue;
    const score = roundScore(rawScore);
    if (!(score > 0) || score < minScore) continue;
    matches.sort(
      (a, b) => b.contribution - a.contribution || compareStrings(a.term, b.term),
    );
    const matchedTerms = matches.map((m) => m.term);
    const cardType =
      typeof doc.card.type === 'string' && doc.card.type.length > 0
        ? doc.card.type
        : 'unknown';
    results.push({
      card: doc.card,
      score,
      matchedTerms,
      reason: `命中: ${matchedTerms.join(', ')}；类型: ${cardType}`,
    });
  }

  results.sort(
    (a, b) => b.score - a.score || compareStrings(a.card.id, b.card.id),
  );
  return results.slice(0, topK);
}

/**
 * Small deterministic summary of retrieval output for logs/evaluation.
 *
 * @param {{card: {id: string}, score: number}[]} results
 */
export function summarizeRetrieval(results) {
  if (!Array.isArray(results)) {
    return { candidateCount: 0, candidateIds: [], topScores: [] };
  }
  const safe = results.filter(
    (item) => item && item.card && typeof item.card.id === 'string',
  );
  return {
    candidateCount: safe.length,
    candidateIds: safe.map((item) => item.card.id),
    topScores: safe.map((item) =>
      typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : 0,
    ),
  };
}
