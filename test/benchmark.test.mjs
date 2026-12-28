// TDD tests for bundle/lib/core/benchmark.mjs, synthetic benchmark data,
// and the two evaluation CLIs (scripts/eval-feedback.mjs, scripts/eval-retrieval.mjs).

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

import {
  parseBenchmarkJsonl,
  loadBenchmarkFile,
  evaluateRetrieval,
  evaluateRetrievalWithIndex,
  evaluateDrafts,
  meetsRecallTarget,
  DEFAULT_RECALL_TARGET,
} from '../bundle/lib/core/benchmark.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teleprompter-bench-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeCard(id, fields = {}) {
  return {
    id,
    type: 'skill',
    name: id,
    title: id,
    purpose: '',
    triggers: [],
    invocation: `skill://${id}`,
    permissions: [],
    sourcePath: `C:/fake/${id}`,
    sourceKind: 'fake',
    contentHash: `sha256:${id}`,
    lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    verified: true,
    recommendable: true,
    metadata: {},
    radar: {},
    ...fields,
  };
}

test('parseBenchmarkJsonl parses valid items and skips blank lines', () => {
  const text = [
    '{"id":"q1","request":"用 TDD 先写失败测试","expectedCapabilities":["skill:repo:tdd"],"notes":"dev note","source":"synthetic"}',
    '',
    '   ',
    '{"id":"q2","request":"把音频转成 MIDI","expectedCapabilities":[]}',
    '',
  ].join('\n');

  const { items, errors } = parseBenchmarkJsonl(text);
  assert.deepEqual(errors, []);
  assert.equal(items.length, 2);
  assert.deepEqual(items[0], {
    id: 'q1',
    request: '用 TDD 先写失败测试',
    expectedCapabilities: ['skill:repo:tdd'],
    notes: 'dev note',
    source: 'synthetic',
  });
  assert.deepEqual(items[1], {
    id: 'q2',
    request: '把音频转成 MIDI',
    expectedCapabilities: [],
  });
  assert.equal(items[1].notes, undefined);
  assert.equal(items[1].source, undefined);

  // Empty / whitespace-only input is valid and yields an empty benchmark.
  assert.deepEqual(parseBenchmarkJsonl(''), { items: [], errors: [] });
  assert.deepEqual(parseBenchmarkJsonl('\n  \n'), { items: [], errors: [] });
});

test('parseBenchmarkJsonl reports bad lines and duplicate ids without crashing', () => {
  const lines = [
    '{"id":"q1","request":"valid one","expectedCapabilities":["a"],"notes":"n","source":"synthetic"}',
    'not json',
    '',
    '{"request":"no id","expectedCapabilities":[]}',
    '{"id":"q2","request":"   ","expectedCapabilities":[]}',
    '{"id":"q3","request":"no expected"}',
    '{"id":"q4","request":"bad type","expectedCapabilities":"a"}',
    '{"id":"q5","request":"bad elem","expectedCapabilities":["a",5]}',
    '{"id":"q1","request":"duplicate id","expectedCapabilities":[]}',
    '["not","object"]',
    '{"id":"q6","request":"valid two","expectedCapabilities":[]}',
  ];
  const { items, errors } = parseBenchmarkJsonl(lines.join('\n'));

  assert.deepEqual(items.map((item) => item.id), ['q1', 'q6']);
  assert.equal(items[0].request, 'valid one', 'first occurrence of a duplicated id wins');
  assert.deepEqual(errors.map((error) => error.line), [2, 4, 5, 6, 7, 8, 9, 10]);
  for (const error of errors) {
    assert.equal(typeof error.message, 'string');
    assert.ok(error.message.length > 0);
  }
  const messageFor = (line) => errors.find((error) => error.line === line).message;
  assert.match(messageFor(2), /JSON/i);
  assert.match(messageFor(4), /id/i);
  assert.match(messageFor(5), /request/i);
  assert.match(messageFor(6), /expectedCapabilities/i);
  assert.match(messageFor(7), /expectedCapabilities/i);
  assert.match(messageFor(8), /string/i);
  assert.match(messageFor(9), /duplicate/i);
  assert.match(messageFor(10), /object/i);
});

test('loadBenchmarkFile loads a file and throws a path-bearing error when missing', (t) => {
  const dir = tempDir(t);
  const file = path.join(dir, 'bench.jsonl');
  fs.writeFileSync(
    file,
    '{"id":"x1","request":"hello","expectedCapabilities":[]}\n',
    'utf8',
  );
  const loaded = loadBenchmarkFile(file);
  assert.equal(loaded.errors.length, 0);
  assert.equal(loaded.items.length, 1);
  assert.equal(loaded.items[0].id, 'x1');

  const missing = path.join(dir, 'does-not-exist.jsonl');
  assert.throws(() => loadBenchmarkFile(missing), (error) => {
    assert.ok(error instanceof Error);
    assert.ok(error.message.includes(missing), 'error message must include the missing path');
    return true;
  });
});

const REAL_CAPABILITY_IDS = new Set([
  'skill:repo:tdd',
  'skill:repo:codebase-design',
  'skill:repo:writing-for-agents',
  'skill:repo:creator-dd',
  'skill:repo:domain-modeling',
  'skill:repo:grilling',
  'skill:external:vercel-react-best-practices',
  'tool:shared:skill-repo',
  'tool:native:read',
  'tool:native:write',
  'tool:native:apply_patch',
  'tool:native:glob',
  'tool:native:grep',
  'tool:native:pwsh',
  'preset:standard',
  'prompt:plugin:ops-batching-guidance',
]);

test('synthetic dev and holdout benchmark files are valid, use real capability ids, and have no duplicates', () => {
  const dev = loadBenchmarkFile(path.join(ROOT, 'benchmarks', 'synthetic-dev.jsonl'));
  const holdout = loadBenchmarkFile(path.join(ROOT, 'benchmarks', 'synthetic-holdout.jsonl'));

  assert.deepEqual(dev.errors, []);
  assert.deepEqual(holdout.errors, []);

  for (const [name, set] of [['dev', dev], ['holdout', holdout]]) {
    assert.ok(
      set.items.length >= 10 && set.items.length <= 12,
      `${name} must contain 10-12 items, got ${set.items.length}`,
    );
    const ids = new Set();
    for (const item of set.items) {
      assert.ok(typeof item.id === 'string' && item.id.length > 0);
      assert.ok(!ids.has(item.id), `duplicate id ${item.id} in ${name}`);
      ids.add(item.id);
      assert.ok(typeof item.request === 'string' && item.request.trim().length > 0);
      assert.ok(Array.isArray(item.expectedCapabilities));
      assert.equal(item.source, 'synthetic', 'every seed item is explicitly synthetic');
      for (const expectedId of item.expectedCapabilities) {
        assert.ok(
          REAL_CAPABILITY_IDS.has(expectedId),
          `${name}:${item.id} references unexpected capability id: ${expectedId}`,
        );
      }
    }
  }

  const devIds = new Set(dev.items.map((item) => item.id));
  for (const item of holdout.items) {
    assert.ok(!devIds.has(item.id), `dev and holdout ids must be disjoint: ${item.id}`);
    assert.ok(item.id.startsWith('holdout-'), `holdout ids use holdout- prefix: ${item.id}`);
  }

  const devExpected = new Set(dev.items.flatMap((item) => item.expectedCapabilities));
  for (const requiredType of [
    'skill:repo:tdd',
    'tool:shared:skill-repo',
    'tool:native:glob',
    'tool:native:grep',
    'tool:native:apply_patch',
    'preset:standard',
    'prompt:plugin:ops-batching-guidance',
  ]) {
    assert.ok(devExpected.has(requiredType), `dev benchmark should cover ${requiredType}`);
  }

  const holdoutExpected = new Set(holdout.items.flatMap((item) => item.expectedCapabilities));
  assert.ok(holdoutExpected.has('skill:external:vercel-react-best-practices'));
  const emptyItems = holdout.items.filter((item) => item.expectedCapabilities.length === 0);
  assert.ok(emptyItems.length >= 1, 'holdout must include a no-suitable-capability request');
  assert.ok(
    holdoutExpected.size >= 6,
    'holdout should cover multiple real capability families',
  );
});

test('benchmarks/README.md documents synthetic status, limitations, and approved-import format', () => {
  const readmePath = path.join(ROOT, 'benchmarks', 'README.md');
  assert.ok(fs.existsSync(readmePath), 'benchmarks/README.md must exist');
  const text = fs.readFileSync(readmePath, 'utf8');
  assert.match(text, /synthetic/i);
  assert.match(text, /holdout/i);
  assert.match(text, /dev/i);
  assert.match(text, /<user-approved-file>/);
  assert.match(text, /真实/);
  assert.match(text, /(局限|限制|limitation)/i);
  assert.match(text, /expectedCapabilities/);
});

test('evaluateRetrieval computes recall, precision, exact set match, empty-case and unknown-reference metrics', () => {
  const index = {
    capabilities: [
      { id: 'a' },
      { id: 'b' },
      { id: 'c' },
      { id: 'd' },
    ],
  };
  const items = [
    { id: 'q1', request: 'request-q1', expectedCapabilities: ['a', 'b'] },
    { id: 'q2', request: 'request-q2', expectedCapabilities: ['c'] },
    { id: 'q3', request: 'request-q3', expectedCapabilities: [] },
    { id: 'q4', request: 'request-q4', expectedCapabilities: ['d'] },
    { id: 'q5', request: 'request-q5', expectedCapabilities: ['a', 'b'] },
    { id: 'q6', request: 'request-q6', expectedCapabilities: [] },
    { id: 'q7', request: 'request-q7', expectedCapabilities: [] },
    { id: 'q8', request: 'request-q8', expectedCapabilities: ['a'] },
  ];
  const responses = {
    'request-q1': [{ card: { id: 'a' } }, { card: { id: 'c' } }],
    'request-q2': [{ card: { id: 'c' } }],
    'request-q3': [{ card: { id: 'a' } }],
    'request-q4': [],
    'request-q5': [{ card: { id: 'b' } }, { card: { id: 'a' } }],
    'request-q6': [],
    'request-q7': [],
    'request-q8': [{ card: { id: 'a' } }, { card: { id: 'ghost' } }],
  };
  const calls = [];
  const retrieve = (receivedIndex, requestText, options) => {
    calls.push({ receivedIndex, requestText, options });
    return responses[requestText];
  };

  const result = evaluateRetrieval(items, index, retrieve);

  assert.equal(result.n, 8);
  assert.equal(result.topK, 3);
  // Non-empty expected cases: q1 (0.5), q2 (1), q4 (0), q5 (1), q8 (1) -> 3.5 / 5 = 0.7
  assert.equal(result.recallAtK, 0.7);
  // Precision: q1 1/2, q2 2/2, q4 0, q5 2/2, q8 1/2 = 3 / 5 = 0.6
  assert.equal(result.precisionAtK, 0.6);
  // Exact set match over all 8 items: q2, q5, q6, q7 -> 4 / 8 = 0.5
  assert.equal(result.exactSetMatch, 0.5);
  assert.equal(result.emptyRequests, 3);
  assert.equal(result.falsePositiveEmptyRequests, 1);
  assert.equal(result.unknownReferences, 1);

  assert.equal(calls.length, 8);
  for (let i = 0; i < items.length; i += 1) {
    assert.equal(calls[i].receivedIndex, index);
    assert.equal(calls[i].requestText, items[i].request);
    assert.equal(calls[i].options.topK, 3);
  }

  const detail = (id) => result.details.find((d) => d.id === id);
  assert.deepEqual(detail('q1'), {
    id: 'q1',
    expected: ['a', 'b'],
    retrieved: ['a', 'c'],
    hit: ['a'],
    missed: ['b'],
    extra: ['c'],
  });
  assert.deepEqual(detail('q5'), {
    id: 'q5',
    expected: ['a', 'b'],
    retrieved: ['b', 'a'],
    hit: ['a', 'b'],
    missed: [],
    extra: [],
  });
  assert.deepEqual(detail('q4'), {
    id: 'q4',
    expected: ['d'],
    retrieved: [],
    hit: [],
    missed: ['d'],
    extra: [],
  });
  assert.deepEqual(detail('q3'), {
    id: 'q3',
    expected: [],
    retrieved: ['a'],
    hit: [],
    missed: [],
    extra: ['a'],
  });
  assert.deepEqual(detail('q8'), {
    id: 'q8',
    expected: ['a'],
    retrieved: ['a', 'ghost'],
    hit: ['a'],
    missed: [],
    extra: ['ghost'],
  });
});

test('evaluateRetrieval honors topK, merges retrievalOptions, tolerates bad return values', () => {
  const index = [
    makeCard('a'),
    makeCard('b'),
    makeCard('c'),
  ];
  const calls = [];
  const retrieve = (receivedIndex, requestText, options) => {
    calls.push(options);
    if (requestText === 'many') {
      return [{ card: { id: 'a' } }, { card: { id: 'b' } }, { card: { id: 'c' } }];
    }
    if (requestText === 'nullish') return null;
    return [];
  };
  const items = [
    { id: 't1', request: 'many', expectedCapabilities: ['a'] },
    { id: 't2', request: 'nullish', expectedCapabilities: ['a'] },
  ];
  const result = evaluateRetrieval(items, index, retrieve, {
    topK: 2,
    retrievalOptions: { minScore: 0.5 },
  });
  assert.equal(result.topK, 2);
  assert.deepEqual(calls[0], { minScore: 0.5, topK: 2 });
  assert.deepEqual(result.details[0].retrieved, ['a', 'b'], 'results are capped to topK');
  assert.deepEqual(result.details[1].retrieved, []);
  assert.equal(result.recallAtK, 0.5);
  // t1 precision = 1 hit / 2 returned = 0.5; t2 returned nothing -> 0; average 0.25.
  assert.equal(result.precisionAtK, 0.25);
  assert.equal(result.unknownReferences, 0);
});

test('evaluateRetrievalWithIndex uses the real retrieveCapabilities contract', () => {
  const cards = [
    makeCard('skill:repo:tdd', {
      type: 'skill',
      name: 'tdd',
      title: '测试驱动开发',
      purpose: '用红绿重构循环先写失败测试再实现功能',
      triggers: ['tdd', '测试驱动', '失败测试', '先写测试'],
    }),
    makeCard('tool:native:glob', {
      type: 'native-tool',
      name: 'glob',
      title: '按模式查找文件',
      purpose: '使用 glob 模式匹配仓库中的文件路径',
      triggers: ['glob', '查找文件', '匹配文件'],
    }),
    makeCard('skill:repo:ghost', {
      type: 'skill',
      name: 'ghost',
      title: '测试驱动幽灵',
      purpose: 'tdd 测试驱动 查找文件 glob 但未验证',
      triggers: ['tdd', '测试驱动', 'glob', '查找文件'],
      verified: false,
    }),
  ];
  const items = [
    { id: 'r1', request: '用 TDD 先写失败测试再实现', expectedCapabilities: ['skill:repo:tdd'] },
    { id: 'r2', request: '用 glob 按模式查找文件', expectedCapabilities: ['tool:native:glob'] },
    { id: 'r3', request: '把这段音频转成 MIDI 并自动混音母带', expectedCapabilities: [] },
  ];
  const result = evaluateRetrievalWithIndex(items, { capabilities: cards }, { topK: 3 });

  assert.equal(result.n, 3);
  assert.equal(result.topK, 3);
  assert.equal(result.recallAtK, 1);
  assert.equal(result.precisionAtK, 1);
  assert.equal(result.exactSetMatch, 1);
  assert.equal(result.emptyRequests, 1);
  assert.equal(result.falsePositiveEmptyRequests, 0);
  assert.equal(result.unknownReferences, 0);
  for (const detail of result.details) {
    for (const id of detail.retrieved) {
      assert.ok(cards.some((card) => card.id === id), `retrieved id ${id} exists in index`);
    }
    assert.ok(!detail.retrieved.includes('skill:repo:ghost'), 'unverified card must not be retrieved');
  }
});

test('meetsRecallTarget compares recallAtK against a threshold', () => {
  assert.equal(DEFAULT_RECALL_TARGET, 0.8);
  assert.equal(meetsRecallTarget({ recallAtK: 0.8 }, 0.8), true);
  assert.equal(meetsRecallTarget({ recallAtK: 0.9 }, 0.8), true);
  assert.equal(meetsRecallTarget({ recallAtK: 0.7999 }, 0.8), false);
  assert.equal(meetsRecallTarget({ recallAtK: 0.5 }, 0.5), true);
  assert.equal(meetsRecallTarget({ recallAtK: 0.4 }, 0.5), false);
  assert.equal(meetsRecallTarget({ recallAtK: 0.9 }), 0.9 >= DEFAULT_RECALL_TARGET);
  assert.equal(meetsRecallTarget({ recallAtK: 0.5 }), false);
  assert.equal(meetsRecallTarget(null, 0.5), false);
  assert.equal(meetsRecallTarget({}, 0.5), false);
  assert.equal(meetsRecallTarget({ recallAtK: 'high' }, 0.5), false);
  assert.equal(meetsRecallTarget({ recallAtK: 0.9 }, Number.NaN), false);
});

test('evaluateDrafts aggregates schema validity, unknown refs, recall at selected, latency, tokens and modes', async () => {
  const index = { capabilities: [makeCard('a'), makeCard('b'), makeCard('c')] };
  const items = [
    { id: 'd1', request: 'r1', expectedCapabilities: ['a'] },
    { id: 'd2', request: 'r2', expectedCapabilities: ['a', 'b'] },
    { id: 'd3', request: 'r3', expectedCapabilities: [] },
    { id: 'd4', request: 'r4', expectedCapabilities: [] },
  ];
  const drafts = {
    r1: {
      schemaValid: true,
      validation: { valid: true, errors: [] },
      unknownCapabilityReferences: 0,
      selectedCapabilities: [{ id: 'a' }],
      latencyMs: 100,
      tokens: 50,
      generationMode: 'llm',
    },
    r2: {
      schemaValid: false,
      validation: { valid: false, errors: ['invalid-goal'] },
      unknownCapabilityReferences: 2,
      selectedCapabilities: [{ id: 'a' }, { id: 'ghost' }],
      latencyMs: 300,
      tokens: { totalTokens: 150, promptTokens: 100, completionTokens: 50 },
      generationMode: 'fallback',
    },
    r3: {
      schemaValid: true,
      validation: { valid: true, errors: [] },
      unknownCapabilityReferences: 0,
      selectedCapabilities: [],
      latencyMs: 50,
      tokens: 10,
      generationMode: 'llm-repaired',
    },
    r4: {
      schemaValid: true,
      validation: { valid: true, errors: [] },
      unknownCapabilityReferences: 0,
      selectedCapabilities: [{ id: 'c' }],
      latencyMs: 150,
      tokens: null,
      generationMode: 'llm',
    },
  };
  const calls = [];
  const generate = async (requestText, item) => {
    calls.push({ requestText, itemId: item.id });
    return drafts[requestText];
  };

  const result = await evaluateDrafts(items, index, generate);

  assert.deepEqual(calls, [
    { requestText: 'r1', itemId: 'd1' },
    { requestText: 'r2', itemId: 'd2' },
    { requestText: 'r3', itemId: 'd3' },
    { requestText: 'r4', itemId: 'd4' },
  ]);
  assert.equal(result.n, 4);
  assert.equal(result.draftSchemaValidRate, 0.75);
  assert.equal(result.unknownReferences, 2);
  // Non-empty expected items: d1 (1), d2 (0.5) -> 0.75
  assert.equal(result.recallAtSelected, 0.75);
  assert.equal(result.precisionAtSelected, 0.75);
  // Exact set match over all 4 items: d1 true, d3 true -> 2 / 4 = 0.5
  assert.equal(result.exactSetMatch, 0.5);
  assert.equal(result.emptyExpected, 2);
  assert.equal(result.emptySelectionOnExpectedEmpty, 1);
  assert.equal(result.unexpectedSelectionOnExpectedEmpty, 1);
  assert.equal(result.avgLatencyMs, 150);
  assert.equal(result.p95LatencyMs, 300);
  assert.equal(result.totalTokens, 210);
  assert.equal(result.avgTokens, 70);
  assert.deepEqual(result.generationModes, {
    llm: 2,
    'llm-repaired': 1,
    fallback: 1,
  });

  assert.deepEqual(result.details[0], {
    id: 'd1',
    expected: ['a'],
    selected: ['a'],
    hit: ['a'],
    missed: [],
    extra: [],
    schemaValid: true,
    unknownCapabilityReferences: 0,
    latencyMs: 100,
    tokens: 50,
    generationMode: 'llm',
  });
  assert.deepEqual(result.details[1], {
    id: 'd2',
    expected: ['a', 'b'],
    selected: ['a', 'ghost'],
    hit: ['a'],
    missed: ['b'],
    extra: ['ghost'],
    schemaValid: false,
    unknownCapabilityReferences: 2,
    latencyMs: 300,
    tokens: 150,
    generationMode: 'fallback',
  });
  assert.deepEqual(result.details[2], {
    id: 'd3',
    expected: [],
    selected: [],
    hit: [],
    missed: [],
    extra: [],
    schemaValid: true,
    unknownCapabilityReferences: 0,
    latencyMs: 50,
    tokens: 10,
    generationMode: 'llm-repaired',
  });
  assert.deepEqual(result.details[3], {
    id: 'd4',
    expected: [],
    selected: ['c'],
    hit: [],
    missed: [],
    extra: ['c'],
    schemaValid: true,
    unknownCapabilityReferences: 0,
    latencyMs: 150,
    tokens: null,
    generationMode: 'llm',
  });
});

test('evaluateDrafts requires both schemaValid and validation.valid and handles empty items', async () => {
  const index = { capabilities: [makeCard('a')] };
  const items = [
    { id: 's1', request: 'r1', expectedCapabilities: ['a'] },
    { id: 's2', request: 'r2', expectedCapabilities: ['a'] },
  ];
  const drafts = {
    r1: {
      schemaValid: true,
      validation: { valid: false, errors: ['missing-section:目标'] },
      unknownCapabilityReferences: 0,
      selectedCapabilities: [{ id: 'a' }],
    },
    r2: {
      schemaValid: false,
      validation: { valid: true, errors: [] },
      unknownCapabilityReferences: 0,
      selectedCapabilities: [{ id: 'a' }],
    },
  };
  const result = await evaluateDrafts(items, index, (requestText) => drafts[requestText]);
  assert.equal(result.draftSchemaValidRate, 0);
  assert.equal(result.details[0].schemaValid, false);
  assert.equal(result.details[1].schemaValid, false);
  assert.equal(result.recallAtSelected, 1);
  assert.equal(result.unknownReferences, 0);

  let called = false;
  const empty = await evaluateDrafts([], index, () => {
    called = true;
    return null;
  });
  assert.equal(called, false);
  assert.equal(empty.n, 0);
  assert.equal(empty.draftSchemaValidRate, 0);
  assert.equal(empty.unknownReferences, 0);
  assert.equal(empty.recallAtSelected, 0);
  assert.equal(empty.precisionAtSelected, 0);
  assert.equal(empty.exactSetMatch, 0);
  assert.equal(empty.emptyExpected, 0);
  assert.equal(empty.emptySelectionOnExpectedEmpty, 0);
  assert.equal(empty.unexpectedSelectionOnExpectedEmpty, 0);
  assert.equal(empty.avgLatencyMs, null);
  assert.equal(empty.p95LatencyMs, null);
  assert.equal(empty.totalTokens, 0);
  assert.equal(empty.avgTokens, null);
  assert.deepEqual(empty.generationModes, { llm: 0, 'llm-repaired': 0, fallback: 0 });
  assert.deepEqual(empty.details, []);
});

test('scripts/eval-feedback.mjs runs as a repeatable CLI with --json, filters and --out', (t) => {
  const dir = tempDir(t);
  const eventsFile = path.join(dir, 'events.jsonl');
  const events = [
    { type: 'draft_generated', ts: '2026-01-01T00:00:00.000Z', sessionId: 's1', draftId: 'D1', generationMode: 'llm', latencyMs: 10, tokens: 5, generatedLength: 20, requestText: 'TOP SECRET USER REQUEST', requestTextHash: 'sha256:abc' },
    { type: 'draft_adopted', ts: '2026-01-02T00:00:00.000Z', sessionId: 's1', draftId: 'D1', requestId: 'R1', editDistance: 2, adoptedLength: 18 },
    { type: 'draft_copied', ts: '2026-02-01T00:00:00.000Z', sessionId: 's2', draftId: 'D9' },
  ];
  fs.writeFileSync(
    eventsFile,
    events.map((event) => JSON.stringify(event)).join('\n') + '\nnot-json-line\n',
    'utf8',
  );
  const script = path.join(ROOT, 'scripts', 'eval-feedback.mjs');

  const jsonRun = spawnSync(process.execPath, [script, '--events', eventsFile, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  assert.ok(!jsonRun.stdout.includes('TOP SECRET USER REQUEST'), 'stdout must not leak request text');
  const summary = JSON.parse(jsonRun.stdout);
  assert.equal(summary.total, 3);
  assert.equal(summary.generated, 1);
  assert.equal(summary.adopted, 1);
  assert.equal(summary.adoptionRate, 1);
  assert.equal(summary.avgEditDistance, 2);
  assert.equal(summary.avgLatencyMs, 10);
  assert.equal(summary.totalTokens, 5);
  assert.equal(summary.avgGeneratedLength, 20);
  assert.equal(summary.avgAdoptedLength, 18);

  // Repeatable: identical invocation yields identical stdout.
  const jsonRunAgain = spawnSync(process.execPath, [script, '--events', eventsFile, '--json'], {
    encoding: 'utf8',
  });
  assert.equal(jsonRunAgain.status, 0);
  assert.equal(jsonRunAgain.stdout, jsonRun.stdout);

  // --session filter
  const sessionRun = spawnSync(process.execPath, [script, '--events', eventsFile, '--json', '--session', 's2'], {
    encoding: 'utf8',
  });
  assert.equal(sessionRun.status, 0, sessionRun.stderr);
  const sessionSummary = JSON.parse(sessionRun.stdout);
  assert.equal(sessionSummary.total, 1);
  assert.equal(sessionSummary.copied, 1);
  assert.equal(sessionSummary.generated, 0);

  // --since filter (only February event remains)
  const sinceRun = spawnSync(
    process.execPath,
    [script, '--events', eventsFile, '--json', '--since', '2026-01-15T00:00:00.000Z'],
    { encoding: 'utf8' },
  );
  assert.equal(sinceRun.status, 0, sinceRun.stderr);
  const sinceSummary = JSON.parse(sinceRun.stdout);
  assert.equal(sinceSummary.total, 1);
  assert.equal(sinceSummary.copied, 1);

  // Human-readable default output
  const humanRun = spawnSync(process.execPath, [script, '--events', eventsFile], {
    encoding: 'utf8',
  });
  assert.equal(humanRun.status, 0, humanRun.stderr);
  assert.match(humanRun.stdout, /事件总数/);
  assert.match(humanRun.stdout, /采纳率/);
  assert.ok(!humanRun.stdout.includes('TOP SECRET USER REQUEST'));

  // --out writes a JSON report file without changing stdout JSON semantics
  const outFile = path.join(dir, 'reports', 'feedback.json');
  const outRun = spawnSync(process.execPath, [script, '--events', eventsFile, '--json', '--out', outFile], {
    encoding: 'utf8',
  });
  assert.equal(outRun.status, 0, outRun.stderr);
  assert.equal(fs.existsSync(outFile), true);
  const report = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(report.summary.total, 3);
  assert.equal(report.summary.adopted, 1);
  assert.ok(report.filters);

  // Missing events file fails clearly with exit code 1.
  const missingRun = spawnSync(process.execPath, [script, '--events', path.join(dir, 'missing.jsonl'), '--json'], {
    encoding: 'utf8',
  });
  assert.equal(missingRun.status, 1);
  assert.match(missingRun.stderr, /not found|ENOENT|不存在/i);

  // --help exits 0
  const helpRun = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /eval-feedback|--events/);
});

test('scripts/eval-retrieval.mjs runs against an index file and benchmark file', (t) => {
  const dir = tempDir(t);
  const indexFile = path.join(dir, 'index.json');
  const benchmarkFile = path.join(dir, 'bench.jsonl');
  const index = {
    schemaVersion: 1,
    capabilities: [
      makeCard('skill:repo:tdd', {
        type: 'skill',
        name: 'tdd',
        title: '测试驱动开发',
        purpose: '用红绿重构循环先写失败测试再实现功能',
        triggers: ['tdd', '测试驱动', '失败测试', '先写测试'],
      }),
      makeCard('tool:native:glob', {
        type: 'native-tool',
        name: 'glob',
        title: '按模式查找文件',
        purpose: '使用 glob 模式匹配仓库中的文件路径',
        triggers: ['glob', '查找文件', '匹配文件'],
      }),
    ],
    invalid: [],
    stats: {},
  };
  fs.writeFileSync(indexFile, JSON.stringify(index, null, 2), 'utf8');
  fs.writeFileSync(
    benchmarkFile,
    [
      '{"id":"b1","request":"用 TDD 先写失败测试再实现","expectedCapabilities":["skill:repo:tdd"],"source":"synthetic"}',
      '{"id":"b2","request":"把这段音频转成 MIDI 并自动混音母带","expectedCapabilities":[],"source":"synthetic"}',
    ].join('\n') + '\n',
    'utf8',
  );
  const script = path.join(ROOT, 'scripts', 'eval-retrieval.mjs');

  const run = spawnSync(
    process.execPath,
    [script, '--benchmark', benchmarkFile, '--index', indexFile, '--json', '--top-k', '3', '--target', '0.5'],
    { encoding: 'utf8' },
  );
  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout);
  assert.equal(report.benchmark, benchmarkFile);
  assert.equal(report.topK, 3);
  assert.equal(report.target, 0.5);
  assert.equal(report.meetsTarget, true);
  assert.equal(report.metrics.n, 2);
  assert.equal(report.metrics.recallAtK, 1);
  assert.equal(report.metrics.precisionAtK, 1);
  assert.equal(report.metrics.emptyRequests, 1);
  assert.equal(report.metrics.falsePositiveEmptyRequests, 0);
  assert.equal(report.metrics.unknownReferences, 0);
  assert.equal(report.details.length, 2);

  // --out writes the same report shape.
  const outFile = path.join(dir, 'reports', 'retrieval.json');
  const outRun = spawnSync(
    process.execPath,
    [script, '--benchmark', benchmarkFile, '--index', indexFile, '--json', '--out', outFile],
    { encoding: 'utf8' },
  );
  assert.equal(outRun.status, 0, outRun.stderr);
  const written = JSON.parse(fs.readFileSync(outFile, 'utf8'));
  assert.equal(written.metrics.recallAtK, 1);
  assert.equal(written.topK, 3);
  assert.equal(written.target, DEFAULT_RECALL_TARGET);

  // Human-readable default output
  const humanRun = spawnSync(
    process.execPath,
    [script, '--benchmark', benchmarkFile, '--index', indexFile],
    { encoding: 'utf8' },
  );
  assert.equal(humanRun.status, 0, humanRun.stderr);
  assert.match(humanRun.stdout, /recall|召回/i);
  assert.match(humanRun.stdout, /meetsTarget|达标|阈值/i);

  // A target miss still exits 0 unless --strict is passed.
  const missBenchmarkFile = path.join(dir, 'bench-miss.jsonl');
  fs.writeFileSync(
    missBenchmarkFile,
    [
      '{"id":"m1","request":"用 TDD 先写失败测试再实现","expectedCapabilities":["skill:repo:tdd"],"source":"synthetic"}',
      '{"id":"m2","request":"把这段音频转成 MIDI 并自动混音母带","expectedCapabilities":["tool:native:glob"],"source":"synthetic"}',
    ].join('\n') + '\n',
    'utf8',
  );
  const missRun = spawnSync(
    process.execPath,
    [script, '--benchmark', missBenchmarkFile, '--index', indexFile, '--json', '--target', '0.99'],
    { encoding: 'utf8' },
  );
  assert.equal(missRun.status, 0, missRun.stderr);
  assert.equal(JSON.parse(missRun.stdout).meetsTarget, false);
  const strictRun = spawnSync(
    process.execPath,
    [script, '--benchmark', missBenchmarkFile, '--index', indexFile, '--json', '--target', '0.99', '--strict'],
    { encoding: 'utf8' },
  );
  assert.equal(strictRun.status, 1);

  // Missing benchmark file fails clearly.
  const missingRun = spawnSync(
    process.execPath,
    [script, '--benchmark', path.join(dir, 'missing.jsonl'), '--index', indexFile, '--json'],
    { encoding: 'utf8' },
  );
  assert.equal(missingRun.status, 1);
  assert.match(missingRun.stderr, /not found|ENOENT|不存在/i);

  // --help exits 0
  const helpRun = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8' });
  assert.equal(helpRun.status, 0);
  assert.match(helpRun.stdout, /eval-retrieval|--benchmark/);
});
