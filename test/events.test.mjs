// TDD tests for lib/core/events.mjs
// Local JSONL event log: append/read, text redaction, secret redaction,
// deterministic aggregation (summarizeEvents), and human-readable summary.

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createEventLog,
  readEventsFile,
  summarizeEvents,
  formatSummaryText,
  MAX_TEXT_LENGTH,
} from '../lib/core/events.mjs';

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'teleprompter-events-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function readJsonl(filePath) {
  return fs
    .readFileSync(filePath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line));
}

test('createEventLog requires dataDir', () => {
  assert.throws(() => createEventLog(), /dataDir/i);
  assert.throws(() => createEventLog({}), /dataDir/i);
  assert.throws(() => createEventLog({ dataDir: '' }), /dataDir/i);
  assert.throws(() => createEventLog({ dataDir: '   ' }), /dataDir/i);
});

test('disabled log writes nothing, creates no directory, and reports written:false', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'nested', 'data');
  let touched = false;
  const log = createEventLog({
    dataDir,
    enabled: false,
    fsImpl: {
      mkdirSync() {
        touched = true;
        throw new Error('must not touch fs when disabled');
      },
      appendFileSync() {
        touched = true;
        throw new Error('must not touch fs when disabled');
      },
    },
  });

  assert.equal(log.enabled, false);
  assert.equal(log.logPath, path.join(dataDir, 'events.jsonl'));
  const result = log.append({ type: 'draft_generated', draftId: 'D1' });
  assert.deepEqual(result, { written: false });
  assert.equal(touched, false);
  assert.equal(fs.existsSync(dataDir), false);
  assert.deepEqual(log.readAll(), []);
  assert.equal(log.summarize().total, 0);
  assert.doesNotThrow(() => log.close());
});

test('enabled log creates the directory on first append and round-trips JSONL in order', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'a', 'b');
  const fixedTs = '2026-02-03T04:05:06.789Z';
  const log = createEventLog({
    dataDir,
    now: () => fixedTs,
  });

  assert.equal(log.enabled, true);
  assert.equal(log.logPath, path.join(dataDir, 'events.jsonl'));
  assert.equal(fs.existsSync(dataDir), false, 'directory is created lazily on first append');

  const first = log.append({ type: 'draft_generated', draftId: 'D1', latencyMs: 12 });
  assert.equal(first.written, true);
  assert.equal(first.path, log.logPath);
  assert.equal(fs.existsSync(log.logPath), true);

  const second = log.append({
    type: 'draft_adopted',
    draftId: 'D1',
    ts: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(second.written, true);

  const stored = readJsonl(log.logPath);
  assert.equal(stored.length, 2);
  assert.equal(stored[0].type, 'draft_generated');
  assert.equal(stored[0].draftId, 'D1');
  assert.equal(stored[0].latencyMs, 12);
  assert.equal(stored[0].ts, fixedTs, 'missing ts is filled from now()');
  assert.equal(stored[0].v, 1, 'schema version marker is added');
  assert.equal(stored[1].type, 'draft_adopted');
  assert.equal(stored[1].ts, '2026-01-01T00:00:00.000Z', 'provided ts is preserved');
  assert.equal(stored[1].v, 1);

  const events = log.readAll();
  assert.deepEqual(events, stored);
  assert.equal(log.summarize().total, 2);
  assert.equal(log.summarize().generated, 1);
  assert.equal(log.summarize().adopted, 1);
  assert.equal(log.summarize().adoptionRate, 1);

  assert.doesNotThrow(() => log.close());
});

test('append throws when the underlying write fails, and does not swallow the error', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const log = createEventLog({
    dataDir,
    fsImpl: {
      appendFileSync() {
        throw new Error('disk full');
      },
    },
  });
  assert.throws(() => log.append({ type: 'draft_generated' }), /disk full/);
});

test('append rejects non-object events', (t) => {
  const root = tempDir(t);
  const log = createEventLog({ dataDir: path.join(root, 'data') });
  assert.throws(() => log.append(null), /object/i);
  assert.throws(() => log.append('nope'), /object/i);
  assert.throws(() => log.append([1, 2]), /object/i);
});

test('readAll returns [] when the events file does not exist', (t) => {
  const root = tempDir(t);
  const log = createEventLog({ dataDir: path.join(root, 'does-not-exist') });
  assert.deepEqual(log.readAll(), []);
  assert.equal(fs.existsSync(log.logPath), false);
});

test('bad lines are skipped: readAll and readEventsFile tolerate corrupt JSONL', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  fs.mkdirSync(dataDir, { recursive: true });
  const file = path.join(dataDir, 'events.jsonl');
  fs.writeFileSync(
    file,
    [
      '{"type":"draft_generated","draftId":"D1"}',
      '',
      'not json at all',
      '[1,2,3]',
      '   ',
      '  {"type":"draft_adopted","draftId":"D1"}  ',
      '"just a string"',
      'null',
      '{"type":"draft_copied"}',
    ].join('\r\n'),
    'utf8',
  );

  const parsed = readEventsFile(file);
  assert.deepEqual(parsed.events, [
    { type: 'draft_generated', draftId: 'D1' },
    { type: 'draft_adopted', draftId: 'D1' },
    { type: 'draft_copied' },
  ]);
  assert.equal(parsed.invalidLines, 4, 'non-JSON, array, string primitive, and null are invalid');

  const log = createEventLog({ dataDir });
  assert.deepEqual(log.readAll(), parsed.events);
  assert.equal(log.summarize().total, 3);
  assert.equal(log.summarize().generated, 1);
  assert.equal(log.summarize().adopted, 1);
});

test('readEventsFile throws when the file is missing', (t) => {
  const root = tempDir(t);
  assert.throws(
    () => readEventsFile(path.join(root, 'missing.jsonl')),
    /ENOENT|no such file/i,
  );
});

test('storeText=false (default) strips text fields but keeps hashes, lengths and flags', (t) => {
  const root = tempDir(t);
  const log = createEventLog({ dataDir: path.join(root, 'data') });
  assert.equal(log.storeText, false);

  const event = {
    type: 'draft_generated',
    draftId: 'D1',
    requestText: 'secret user request body',
    draftText: 'generated draft body',
    editedText: 'edited draft body',
    text: 'generic text',
    requestTextHash: 'sha256:abc',
    requestTextLength: 24,
    draftTextLength: 20,
    editedTextLength: 18,
    unknownCapabilityReferences: 0,
  };
  const result = log.append(event);
  assert.equal(result.written, true);

  const raw = fs.readFileSync(log.logPath, 'utf8');
  assert.ok(!raw.includes('secret user request body'));
  assert.ok(!raw.includes('generated draft body'));
  assert.ok(!raw.includes('edited draft body'));
  assert.ok(!raw.includes('generic text'));

  const [stored] = log.readAll();
  assert.equal(stored.requestText, undefined);
  assert.equal(stored.draftText, undefined);
  assert.equal(stored.editedText, undefined);
  assert.equal(stored.text, undefined);
  assert.equal(stored.textStored, false);
  assert.equal(stored.requestTextHash, 'sha256:abc');
  assert.equal(stored.requestTextLength, 24);
  assert.equal(stored.draftTextLength, 20);
  assert.equal(stored.editedTextLength, 18);
  assert.equal(stored.unknownCapabilityReferences, 0);

  // Caller's event object must not be mutated by redaction.
  assert.equal(event.requestText, 'secret user request body');
  assert.equal(event.draftText, 'generated draft body');
});

test('storeText=false strips text fields recursively in nested structures', (t) => {
  const root = tempDir(t);
  const log = createEventLog({ dataDir: path.join(root, 'data') });
  log.append({
    type: 'custom',
    payload: {
      requestText: 'nested request',
      text: 'nested text',
      keep: 'ok',
      list: [{ draftText: 'nested draft', n: 1 }],
    },
  });
  const raw = fs.readFileSync(log.logPath, 'utf8');
  assert.ok(!raw.includes('nested request'));
  assert.ok(!raw.includes('nested text'));
  assert.ok(!raw.includes('nested draft'));
  const [stored] = log.readAll();
  assert.deepEqual(stored.payload, { keep: 'ok', list: [{ n: 1 }] });
  assert.equal(stored.textStored, false);
});

test('storeText=true preserves text and truncates overly long text fields', (t) => {
  const root = tempDir(t);
  const log = createEventLog({ dataDir: path.join(root, 'data'), storeText: true });
  assert.equal(log.storeText, true);
  assert.equal(MAX_TEXT_LENGTH, 20000);

  const longRequest = 'x'.repeat(MAX_TEXT_LENGTH + 1234);
  log.append({
    type: 'draft_generated',
    requestText: longRequest,
    draftText: 'short draft',
    draftTextLength: 11,
  });

  const [stored] = log.readAll();
  assert.equal(typeof stored.requestText, 'string');
  assert.equal(stored.requestText.length, MAX_TEXT_LENGTH);
  assert.equal(stored.draftText, 'short draft');
  assert.equal(stored.truncated, true);
  assert.equal(stored.textStored, undefined, 'storeText=true keeps text without redaction marker');
  assert.equal(stored.draftTextLength, 11);

  log.append({ type: 'draft_generated', requestText: 'short', draftText: 'short draft' });
  const second = log.readAll()[1];
  assert.equal(second.requestText, 'short');
  assert.equal(second.truncated, undefined, 'no truncation marker when nothing was truncated');
});

test('sensitive keys are recursively removed case-insensitively while metrics like tokens survive', (t) => {
  const root = tempDir(t);
  const log = createEventLog({ dataDir: path.join(root, 'data'), storeText: true });

  const event = {
    type: 'draft_generated',
    draftId: 'D1',
    apiKey: 'sk-live-AAAA',
    token: 'bearer-BBBB',
    Authorization: 'Bearer CCCC',
    cookie: 'session=DDDD',
    secret: 'EEEE',
    tokens: 42,
    tokenCount: 7,
    sessionId: 'session-1',
    meta: {
      API_KEY: 'FFFF',
      authToken: 'GGGG',
      clientSecret: 'HHHH',
      password: 'IIII',
      totalTokens: { totalTokens: 12, promptTokens: 8, completionTokens: 4 },
      safe: 'kept',
    },
    nested: [
      { access_token: 'JJJJ', keep: 1 },
      { 'Set-Cookie': 'KKKK', keep: 2 },
      { nested: { privateKey: 'LLLL', credentials: 'MMMM' } },
    ],
  };
  log.append(event);

  const raw = fs.readFileSync(log.logPath, 'utf8');
  for (const leaked of [
    'sk-live-AAAA',
    'bearer-BBBB',
    'Bearer CCCC',
    'session=DDDD',
    'EEEE',
    'FFFF',
    'GGGG',
    'HHHH',
    'IIII',
    'JJJJ',
    'KKKK',
    'LLLL',
    'MMMM',
  ]) {
    assert.ok(!raw.includes(leaked), `secret value ${leaked} must never be written to the log`);
  }
  for (const leakedKey of ['apiKey', 'token"', 'Authorization', 'cookie', 'secret', 'API_KEY', 'authToken', 'clientSecret', 'password', 'access_token', 'Set-Cookie', 'privateKey', 'credentials']) {
    assert.ok(!raw.includes(`"${leakedKey}"`), `sensitive key ${leakedKey} must be removed`);
  }

  const [stored] = log.readAll();
  assert.equal(stored.tokens, 42, 'token usage metrics must survive');
  assert.equal(stored.tokenCount, 7);
  assert.equal(stored.sessionId, 'session-1');
  assert.equal(stored.meta.safe, 'kept');
  assert.deepEqual(stored.meta.totalTokens, { totalTokens: 12, promptTokens: 8, completionTokens: 4 });
  assert.deepEqual(stored.nested, [{ keep: 1 }, { keep: 2 }, { nested: {} }]);

  // Caller's event object must not be mutated.
  assert.equal(event.apiKey, 'sk-live-AAAA');
  assert.equal(event.meta.API_KEY, 'FFFF');
});

test('summarizeEvents([]) returns deterministic empty aggregates', () => {
  const summary = summarizeEvents([]);
  assert.deepEqual(summary, {
    total: 0,
    byType: {},
    generated: 0,
    failed: 0,
    adopted: 0,
    adoptedUniqueDraftIds: 0,
    copied: 0,
    adoptedAfterCopied: 0,
    abandonedExplicit: 0,
    adoptionRate: 0,
    unadoptedRate: 0,
    avgEditDistance: null,
    totalEditDistance: 0,
    avgGeneratedLength: null,
    avgAdoptedLength: null,
    avgLatencyMs: null,
    p95LatencyMs: null,
    totalTokens: 0,
    avgTokens: null,
    unknownCapabilityReferences: 0,
    generationModes: { llm: 0, 'llm-repaired': 0, fallback: 0 },
    sideEffectCounts: {},
    suggestions: {
      shownEvents: 0,
      uniqueShown: 0,
      copyEvents: 0,
      fillEvents: 0,
      uniqueCopied: 0,
      uniqueFilled: 0,
      copyRate: 0,
      fillRate: 0,
      longContextShown: 0,
      byTrigger: {},
      byKind: {},
    },
    bySession: {},
    errors: {},
  });

  // Non-array input is tolerated and matches the empty summary shape.
  assert.deepEqual(summarizeEvents(null), summary);
  assert.deepEqual(summarizeEvents(undefined), summary);
});

test('summarizeEvents aggregates all metrics, dedupes retried adoptions, and is deterministic', () => {
  const events = [
    { type: 'draft_generated', sessionId: 's1', draftId: 'D1', generationMode: 'llm', latencyMs: 100, tokens: 50, generatedLength: 200, unknownCapabilityReferences: 0 },
    { type: 'draft_generated', sessionId: 's1', draftId: 'D2', generationMode: 'fallback', latencyMs: 300, tokens: { totalTokens: 150, promptTokens: 100, completionTokens: 50 }, generatedLength: 400, unknownCapabilityReferences: 1 },
    { type: 'draft_generated', sessionId: 's2', draftId: 'D3', generationMode: 'llm-repaired', latencyMs: 200, tokens: 100, generatedLength: 300, unknownCapabilityReferences: 2 },
    { type: 'draft_generated', sessionId: 's2', draftId: 'D4', generationMode: 'fallback' },
    { type: 'draft_failed', sessionId: 's1', code: 'timeout' },
    { type: 'draft_failed', sessionId: 's2', errorCode: 'timeout' },
    { type: 'draft_copied', sessionId: 's1', draftId: 'D1' },
    { type: 'draft_adopted', sessionId: 's1', draftId: 'D1', requestId: 'R1', editDistance: 10, adoptedLength: 180 },
    { type: 'draft_adopted', sessionId: 's1', draftId: 'D1', requestId: 'R1', editDistance: 10, adoptedLength: 180 },
    { type: 'draft_adopted', sessionId: 's2', draftId: 'D2', requestId: 'R2', editDistance: 30, adoptedLength: 380 },
    { type: 'draft_abandoned', sessionId: 's2', draftId: 'D4' },
    { type: 'session_event', sessionId: 's1', eventType: 'user/message' },
    { type: 'session_event', sessionId: 's1', eventType: 'user/message' },
    { type: 'session_event', sessionId: 's1', eventType: 'turn/start' },
    { type: 'session_event', sessionId: 's1', eventType: 'tool/call' },
  ];

  const summary = summarizeEvents(events);

  assert.equal(summary.total, 15);
  assert.deepEqual(summary.byType, {
    draft_abandoned: 1,
    draft_adopted: 3,
    draft_copied: 1,
    draft_failed: 2,
    draft_generated: 4,
    session_event: 4,
  });
  assert.equal(summary.generated, 4);
  assert.equal(summary.failed, 2);
  assert.equal(summary.adopted, 2, 'retried adoption of D1/R1 counts once');
  assert.equal(summary.adoptedUniqueDraftIds, 2);
  assert.equal(summary.copied, 1);
  assert.equal(summary.adoptedAfterCopied, 1);
  assert.equal(summary.abandonedExplicit, 1);
  assert.equal(summary.adoptionRate, 0.5);
  assert.equal(summary.unadoptedRate, 0.5);
  assert.equal(summary.totalEditDistance, 40, 'duplicate adoption retry is not double-counted');
  assert.equal(summary.avgEditDistance, 20);
  assert.equal(summary.avgGeneratedLength, 300);
  assert.equal(summary.avgAdoptedLength, 280);
  assert.equal(summary.avgLatencyMs, 200);
  assert.equal(summary.p95LatencyMs, 300);
  assert.equal(summary.totalTokens, 300);
  assert.equal(summary.avgTokens, 100);
  assert.equal(summary.unknownCapabilityReferences, 3);
  assert.deepEqual(summary.generationModes, { llm: 1, 'llm-repaired': 1, fallback: 2 });
  assert.deepEqual(summary.sideEffectCounts, {
    'tool/call': 1,
    'turn/start': 1,
    'user/message': 2,
  });
  assert.deepEqual(summary.errors, { timeout: 2 });
  assert.deepEqual(summary.bySession, {
    s1: { generated: 2, adopted: 1, copied: 1, abandoned: 0, failed: 1, total: 10 },
    s2: { generated: 2, adopted: 1, copied: 0, abandoned: 1, failed: 1, total: 5 },
  });

  // Deterministic: calling again yields a deep-equal object, and keys are sorted.
  const again = summarizeEvents(events);
  assert.deepEqual(again, summary);
  const sortedKeys = (obj) => Object.keys(obj).sort();
  assert.deepEqual(Object.keys(summary.byType), sortedKeys(summary.byType));
  assert.deepEqual(Object.keys(summary.errors), sortedKeys(summary.errors));
  assert.deepEqual(Object.keys(summary.bySession), sortedKeys(summary.bySession));
  assert.deepEqual(Object.keys(summary.sideEffectCounts), sortedKeys(summary.sideEffectCounts));
});

test('summarizeEvents tolerates malformed events and non-numeric metrics', () => {
  const events = [
    null,
    undefined,
    'not-an-event',
    { type: 'draft_generated', latencyMs: 'fast', tokens: 'many', generatedLength: 'long' },
    { type: 'draft_adopted', editDistance: 'far', adoptedLength: null, unknownCapabilityReferences: 'x' },
    {},
  ];
  const summary = summarizeEvents(events);
  assert.equal(summary.total, 3, 'only object events are counted');
  assert.deepEqual(summary.byType, { draft_adopted: 1, draft_generated: 1 });
  assert.equal(summary.generated, 1);
  assert.equal(summary.adopted, 1);
  assert.equal(summary.avgGeneratedLength, null);
  assert.equal(summary.avgLatencyMs, null);
  assert.equal(summary.p95LatencyMs, null);
  assert.equal(summary.avgTokens, null);
  assert.equal(summary.totalTokens, 0);
  assert.equal(summary.avgEditDistance, null);
  assert.equal(summary.totalEditDistance, 0);
  assert.equal(summary.unknownCapabilityReferences, 0);
  assert.equal(summary.adoptionRate, 1, 'generated is 1 and one unique draft was adopted');

  // Unknown capability references are summed from any event carrying them.
  const refs = summarizeEvents([
    { type: 'draft_generated', unknownCapabilityReferences: 2 },
    { type: 'draft_failed', unknownCapabilityReferences: 1 },
    { type: 'draft_generated', unknownCapabilityReferences: 0 },
    { type: 'draft_generated' },
  ]);
  assert.equal(refs.unknownCapabilityReferences, 3);
});

test('summarizeEvents handles adoptions with no generated event and copied-before-adopt ordering', () => {
  const summary = summarizeEvents([
    { type: 'draft_adopted', sessionId: 's1', draftId: 'Dx', editDistance: 0 },
    { type: 'draft_copied', sessionId: 's1', draftId: 'Dy' },
    { type: 'draft_adopted', sessionId: 's1', draftId: 'Dy', editDistance: 4 },
  ]);
  assert.equal(summary.generated, 0);
  assert.equal(summary.adopted, 2);
  assert.equal(summary.adoptionRate, 0, 'no generated drafts -> rate is 0');
  assert.equal(summary.unadoptedRate, 0);
  assert.equal(summary.adoptedAfterCopied, 1);
  assert.equal(summary.avgEditDistance, 2);
});

test('summarizeEvents records draft_adopt_failed error codes without counting them as draft_failed', () => {
  const summary = summarizeEvents([
    { type: 'draft_generated', sessionId: 's1', draftId: 'D1', generationMode: 'llm' },
    { type: 'draft_adopt_failed', sessionId: 's1', draftId: 'D1', errorCode: 'send-failed' },
    { type: 'draft_adopt_failed', sessionId: 's1', draftId: 'D1', code: 'send-failed' },
  ]);
  assert.equal(summary.total, 3);
  assert.equal(summary.generated, 1);
  assert.equal(summary.failed, 0, 'adopt failures are not generation failures');
  assert.deepEqual(summary.errors, { 'send-failed': 2 });
  assert.equal(summary.bySession.s1.generated, 1);
  assert.equal(summary.bySession.s1.failed, 0);
});

test('formatSummaryText renders a readable Chinese summary', () => {
  const empty = formatSummaryText(summarizeEvents([]));
  assert.equal(typeof empty, 'string');
  assert.match(empty, /事件总数/);

  const summary = summarizeEvents([
    { type: 'draft_generated', sessionId: 's1', draftId: 'D1', latencyMs: 100, tokens: 50, generatedLength: 200 },
    { type: 'draft_adopted', sessionId: 's1', draftId: 'D1', editDistance: 10, adoptedLength: 180 },
    { type: 'draft_failed', sessionId: 's1', code: 'timeout' },
    { type: 'session_event', sessionId: 's1', eventType: 'tool/call' },
  ]);
  const text = formatSummaryText(summary);
  assert.match(text, /事件总数[:：]\s*4/);
  assert.match(text, /采纳率/);
  assert.match(text, /50/);
  assert.match(text, /未知能力引用[:：]\s*0/);
  assert.match(text, /timeout/);
  assert.match(text, /tool\/call/);
});

test('createEventLog.summarize reads the file, skips corrupt lines, and aggregates', (t) => {
  const root = tempDir(t);
  const dataDir = path.join(root, 'data');
  const log = createEventLog({ dataDir });
  log.append({ type: 'draft_generated', sessionId: 's1', draftId: 'D1', generationMode: 'llm', latencyMs: 20, tokens: 5, requestTextLength: 10 });
  log.append({ type: 'draft_adopted', sessionId: 's1', draftId: 'D1', requestId: 'R1', editDistance: 3, adoptedLength: 9 });
  fs.appendFileSync(log.logPath, 'corrupted line\n', 'utf8');
  log.append({ type: 'draft_abandoned', sessionId: 's1', draftId: 'D2' });

  const summary = log.summarize();
  assert.equal(summary.total, 3);
  assert.equal(summary.generated, 1);
  assert.equal(summary.adopted, 1);
  assert.equal(summary.abandonedExplicit, 1);
  assert.equal(summary.adoptionRate, 1);
  assert.equal(summary.avgEditDistance, 3);
  // storeText=false still preserves caller-provided length fields in the log.
  assert.ok(summary.avgGeneratedLength === null, 'generatedLength was not provided on the event');
  assert.equal(log.readAll().length, 3);
});
