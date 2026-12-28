import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveHostConfig,
  createTeleprompterRuntime,
  createTeleprompterRpcHandler,
  TeleprompterError,
} from '../bundle/lib/host/runtime.mjs';
import { createLlmCall, collectLlmStream } from '../bundle/lib/host/llm.mjs';
import { getFixtureIndex } from './fixtures/retrieval/cards.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOST_FIXTURE = path.join(TEST_DIR, 'fixtures', 'host', 'mini-home');
const FIXED_NOW = '2026-05-06T07:08:09.000Z';
const VERIFIED_AT = '2026-05-06T07:08:10.000Z';

function makeTmpDir(t, prefix = 'dsh-tp-runtime-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeRuntimeConfig(t, overrides = {}) {
  const tmp = makeTmpDir(t);
  return {
    dshHome: path.join(tmp, '.dsh'),
    dataDir: path.join(tmp, 'teleprompter'),
    persistIndex: false,
    ...overrides,
  };
}

function sha256Hash(text) {
  return 'sha256:' + crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

function fakeLogger() {
  const logs = { info: [], warn: [], error: [] };
  return {
    logs,
    info: (...args) => logs.info.push(args),
    warn: (...args) => logs.warn.push(args),
    error: (...args) => logs.error.push(args),
  };
}

function fakeEventLog() {
  const events = [];
  const log = {
    events,
    logPath: 'C:/fake/teleprompter/events.jsonl',
    appendCalls: 0,
    failNext: false,
    append(event) {
      log.appendCalls += 1;
      if (log.failNext) {
        log.failNext = false;
        throw new Error('append boom');
      }
      events.push(event);
    },
    readAll() {
      return events.slice();
    },
    summarize() {
      return { total: events.length };
    },
  };
  return log;
}

function makeCard(overrides = {}) {
  return {
    id: 'skill:repo:demo-skill',
    type: 'skill',
    name: 'demo-skill',
    title: '演示技能',
    purpose: '用于测试的本地演示技能',
    triggers: ['demo-skill'],
    invocation: 'skill tool: skill(name="demo-skill")',
    permissions: ['read-only'],
    sourcePath: 'C:/fixture/skills/demo-skill/SKILL.md',
    sourceKind: 'repo',
    contentHash: 'sha256:' + 'a'.repeat(64),
    lastVerifiedAt: FIXED_NOW,
    verified: true,
    recommendable: true,
    metadata: { origin: 'repo', recommendationReasons: [] },
    radar: { reserved: true },
    ...overrides,
  };
}

function makeRawIndex() {
  return {
    schemaVersion: 1,
    generatedAt: FIXED_NOW,
    sources: [],
    capabilities: [makeCard({ id: 'skill:repo:unverified-raw', verified: false })],
    invalid: [],
    stats: { total: 1, verified: 0, invalid: 0, recommendable: 0, nonRecommendable: 1, byType: { skill: 1 } },
  };
}

function makeDraft(overrides = {}) {
  return {
    draftId: 'draft-test-1',
    generatedAt: FIXED_NOW,
    requestText: '用 demo-skill 写一个登录测试',
    requestTextHash: sha256Hash('用 demo-skill 写一个登录测试'),
    draftText: '## 目标\n\n...\n',
    structured: { goal: '...' },
    selectedCapabilities: [{ id: 'skill:repo:demo-skill', name: 'demo-skill', type: 'skill', reason: '匹配' }],
    constraints: [],
    recommendedSteps: [],
    acceptanceCriteria: [],
    gaps: [],
    generationMode: 'llm',
    latencyMs: 12,
    tokens: { inputTokens: 10, outputTokens: 20, totalTokens: 30 },
    retrieval: { candidateCount: 2, candidateIds: ['skill:repo:demo-skill', 'tool:shared:other'], topScores: [8, 3] },
    unknownCapabilityReferences: 0,
    schemaValid: true,
    validation: { valid: true, errors: [] },
    ...overrides,
  };
}

function makeVerifiedStats(overrides = {}) {
  return {
    total: 2,
    verified: 1,
    invalid: 1,
    recommendable: 1,
    nonRecommendable: 0,
    byType: { skill: 1 },
    ...overrides,
  };
}

function makeDefaultBuilder() {
  return {
    indexBuilder: () => makeRawIndex(),
    verifier: () => ({
      verifiedAt: VERIFIED_AT,
      capabilities: [makeCard()],
      invalid: [],
      stats: makeVerifiedStats({ total: 1, invalid: 0 }),
    }),
  };
}

// ---------------------------------------------------------------------------
// resolveHostConfig
// ---------------------------------------------------------------------------

test('resolveHostConfig: defaults come from env and optional core overrides are omitted', () => {
  const fakeHome = path.join(os.tmpdir(), 'dsh-fake-home-defaults');
  const resolved = resolveHostConfig({}, { DSH_HOME: fakeHome });
  assert.equal(resolved.dshHome, fakeHome);
  assert.equal(resolved.dshInstallDir, null);
  assert.equal(resolved.profileDir, null);
  assert.equal(resolved.dataDir, path.join(fakeHome, 'teleprompter'));
  assert.equal(resolved.collectEvents, true);
  assert.equal(resolved.storeText, false);
  assert.equal(resolved.persistIndex, true);
  assert.equal(resolved.observeSessionEvents, true);
  assert.equal(resolved.deterministicOnly, false);
  assert.equal(resolved.maxCandidates, 12);
  assert.equal(resolved.maxCapabilities, 3);
  assert.equal(resolved.temperature, 0);
  assert.equal(resolved.maxTokens, 2048);
  assert.equal(resolved.timeoutMs, 60000);
  assert.equal(resolved.provider, null);
  assert.equal(resolved.model, null);
  for (const key of [
    'skillRepoDir',
    'sharedToolsDir',
    'agentsSkillsDir',
    'agentPresetsDir',
    'builtinPresetDirs',
    'promptTemplateDirs',
    'nativeToolsSnapshot',
  ]) {
    assert.equal(Object.hasOwn(resolved, key), false, `${key} should be omitted when undefined`);
  }

  const withEnv = resolveHostConfig({}, {
    DSH_HOME: fakeHome,
    DSH_INSTALL_DIR: path.join(fakeHome, 'install'),
    DSH_PROFILE_DIR: path.join(fakeHome, 'profile'),
  });
  assert.equal(withEnv.dshInstallDir, path.join(fakeHome, 'install'));
  assert.equal(withEnv.profileDir, path.join(fakeHome, 'profile'));

  const withoutEnv = resolveHostConfig({}, {});
  assert.equal(withoutEnv.dshHome, path.join(os.homedir(), '.dsh'));
  assert.equal(withoutEnv.dataDir, path.join(os.homedir(), '.dsh', 'teleprompter'));
});

test('resolveHostConfig: explicit config overrides env, supports logging alias, and never copies secrets', () => {
  const env = {
    DSH_HOME: 'C:/env/dsh',
    DSH_INSTALL_DIR: 'C:/env/install',
    DSH_PROFILE_DIR: 'C:/env/profile',
  };
  const config = {
    dshHome: 'C:/cfg/dsh',
    dshInstallDir: 'C:/cfg/install',
    profileDir: 'C:/cfg/profile',
    dataDir: 'C:/cfg/data',
    collectEvents: false,
    storeText: true,
    persistIndex: false,
    observeSessionEvents: false,
    deterministicOnly: true,
    maxCandidates: 5,
    maxCapabilities: 1,
    temperature: 0.3,
    maxTokens: 100,
    timeoutMs: 2500,
    provider: 'prov',
    model: 'mod',
    skillRepoDir: 'C:/cfg/skills',
    sharedToolsDir: 'C:/cfg/shared',
    agentsSkillsDir: 'C:/cfg/agents',
    agentPresetsDir: 'C:/cfg/presets',
    builtinPresetDirs: ['C:/cfg/builtin'],
    promptTemplateDirs: ['C:/cfg/prompts'],
    nativeToolsSnapshot: 'C:/cfg/native.json',
    apiKey: 'SECRET_NEVER_COPY',
  };
  const resolved = resolveHostConfig(config, env);
  assert.equal(resolved.dshHome, 'C:/cfg/dsh');
  assert.equal(resolved.dshInstallDir, 'C:/cfg/install');
  assert.equal(resolved.profileDir, 'C:/cfg/profile');
  assert.equal(resolved.dataDir, 'C:/cfg/data');
  assert.equal(resolved.collectEvents, false);
  assert.equal(resolved.storeText, true);
  assert.equal(resolved.persistIndex, false);
  assert.equal(resolved.observeSessionEvents, false);
  assert.equal(resolved.deterministicOnly, true);
  assert.equal(resolved.maxCandidates, 5);
  assert.equal(resolved.maxCapabilities, 1);
  assert.equal(resolved.temperature, 0.3);
  assert.equal(resolved.maxTokens, 100);
  assert.equal(resolved.timeoutMs, 2500);
  assert.equal(resolved.provider, 'prov');
  assert.equal(resolved.model, 'mod');
  assert.equal(resolved.skillRepoDir, 'C:/cfg/skills');
  assert.equal(resolved.sharedToolsDir, 'C:/cfg/shared');
  assert.equal(resolved.agentsSkillsDir, 'C:/cfg/agents');
  assert.equal(resolved.agentPresetsDir, 'C:/cfg/presets');
  assert.deepEqual(resolved.builtinPresetDirs, ['C:/cfg/builtin']);
  assert.deepEqual(resolved.promptTemplateDirs, ['C:/cfg/prompts']);
  assert.equal(resolved.nativeToolsSnapshot, 'C:/cfg/native.json');
  assert.equal(Object.hasOwn(resolved, 'apiKey'), false);
  assert.ok(!JSON.stringify(resolved).includes('SECRET_NEVER_COPY'));

  const loggingOff = resolveHostConfig({ logging: false }, { DSH_HOME: 'C:/x/.dsh' });
  assert.equal(loggingOff.collectEvents, false);
  const explicitOn = resolveHostConfig({ logging: false, collectEvents: true }, { DSH_HOME: 'C:/x/.dsh' });
  assert.equal(explicitOn.collectEvents, true);
  const loggingTrue = resolveHostConfig({ logging: true }, { DSH_HOME: 'C:/x/.dsh' });
  assert.equal(loggingTrue.collectEvents, true);
});

// ---------------------------------------------------------------------------
// runtime.generate
// ---------------------------------------------------------------------------

test('generate: builds verified index, calls draftGenerator, persists index, and records events', async (t) => {
  const dataDir = path.join(makeTmpDir(t), 'teleprompter');
  const eventLog = fakeEventLog();
  const rawIndex = makeRawIndex();
  const verifiedCard = makeCard();
  const verifiedInvalid = [{ type: 'skill', name: 'bad', reason: 'source-missing', sourcePath: 'C:/secret/local/path' }];
  const verifiedStats = makeVerifiedStats();
  const calls = { index: [], verify: [], draft: [] };
  const nativeTools = [
    {
      name: 'read',
      description: 'Read a file',
      parameters: { type: 'object', properties: {} },
      sourcePath: 'C:/dsh/read.js',
      execute: () => {
        throw new Error('must not be in index');
      },
      secret: 'TOOL_SECRET',
    },
    { name: 'write', description: 'Write', parameters: { type: 'object' }, extra: true },
  ];
  const runtime = createTeleprompterRuntime({
    config: {
      dshHome: 'C:/fake/home/.dsh',
      dataDir,
      deterministicOnly: false,
      maxCandidates: 7,
      maxCapabilities: 2,
      timeoutMs: 4321,
      persistIndex: true,
    },
    now: () => FIXED_NOW,
    eventLog,
    logger: fakeLogger(),
    nativeToolsProvider: async () => nativeTools,
    indexBuilder: async (config, options) => {
      calls.index.push({ config, options });
      return rawIndex;
    },
    verifier: async (index, config, options) => {
      calls.verify.push({ index, config, options });
      return { verifiedAt: VERIFIED_AT, capabilities: [verifiedCard], invalid: verifiedInvalid, stats: verifiedStats };
    },
    draftGenerator: async (args) => {
      calls.draft.push(args);
      return makeDraft({ requestText: args.requestText });
    },
  });

  const requestText = '用 demo-skill 写一个登录测试';
  const result = await runtime.generate({ sessionId: 'sess-1', requestText, mode: 'generate' });

  assert.equal(calls.index.length, 1);
  assert.equal(calls.verify.length, 1);
  assert.equal(calls.draft.length, 1);

  assert.equal(calls.index[0].config.dshHome, 'C:/fake/home/.dsh');
  assert.equal(calls.index[0].options.now, FIXED_NOW);
  assert.deepEqual(calls.index[0].options.nativeTools, [
    { name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} }, sourcePath: 'C:/dsh/read.js' },
    { name: 'write', description: 'Write', parameters: { type: 'object' } },
  ]);
  const nativeJson = JSON.stringify(calls.index[0].options.nativeTools);
  assert.ok(!nativeJson.includes('execute'));
  assert.ok(!nativeJson.includes('TOOL_SECRET'));

  assert.equal(calls.verify[0].index, rawIndex);
  assert.equal(calls.verify[0].options.now, FIXED_NOW);
  assert.deepEqual(calls.verify[0].options.nativeTools, calls.index[0].options.nativeTools);

  const draftArgs = calls.draft[0];
  assert.equal(draftArgs.requestText, requestText);
  assert.equal(draftArgs.llm, undefined);
  assert.deepEqual(draftArgs.index.capabilities, [verifiedCard]);
  assert.deepEqual(draftArgs.index.invalid, verifiedInvalid);
  assert.deepEqual(draftArgs.index.stats, verifiedStats);
  assert.equal(draftArgs.index.verifiedAt, VERIFIED_AT);
  assert.deepEqual(draftArgs.options, {
    maxCandidates: 7,
    maxCapabilities: 2,
    timeoutMs: 4321,
    deterministicOnly: false,
  });

  assert.equal(result.draft.draftId, 'draft-test-1');
  assert.deepEqual(result.indexStats, verifiedStats);
  assert.ok(!Object.hasOwn(result, 'indexInvalid'));
  assert.ok(!JSON.stringify(result).includes('C:/secret/local/path'));

  assert.equal(eventLog.events.length, 2);
  const [requested, generated] = eventLog.events;
  assert.deepEqual(requested, {
    type: 'draft_requested',
    sessionId: 'sess-1',
    mode: 'generate',
    requestHash: sha256Hash(requestText),
    requestLength: requestText.length,
  });
  assert.equal(requested.requestText, undefined);

  assert.equal(generated.type, 'draft_generated');
  assert.equal(generated.sessionId, 'sess-1');
  assert.equal(generated.draftId, 'draft-test-1');
  assert.equal(generated.mode, 'generate');
  assert.equal(generated.generationMode, 'llm');
  assert.equal(generated.latencyMs, 12);
  assert.equal(generated.generatedLength, makeDraft().draftText.length);
  assert.deepEqual(generated.tokens, { inputTokens: 10, outputTokens: 20, totalTokens: 30 });
  assert.deepEqual(generated.selectedCapabilityIds, ['skill:repo:demo-skill']);
  assert.equal(generated.selectedCapabilityCount, 1);
  assert.equal(generated.candidateCount, 2);
  assert.deepEqual(generated.candidateIds, ['skill:repo:demo-skill', 'tool:shared:other']);
  assert.equal(generated.unknownCapabilityReferences, 0);
  assert.equal(generated.schemaValid, true);
  assert.equal(generated.requestHash, sha256Hash(requestText));
  assert.deepEqual(generated.indexStats, { verified: 1, invalid: 1, byType: { skill: 1 } });
  assert.equal(typeof generated.indexBuildMs, 'number');
  assert.ok(generated.indexBuildMs >= 0);
  assert.equal(typeof generated.totalMs, 'number');
  assert.ok(generated.totalMs >= 0);
  assert.equal(generated.requestText, undefined);
  assert.equal(generated.draftText, undefined);
  assert.equal(generated.selectedCapabilities, undefined);

  const indexFile = path.join(dataDir, 'index.json');
  assert.ok(fs.existsSync(indexFile));
  const persisted = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  assert.deepEqual(persisted.capabilities, [verifiedCard]);
  assert.deepEqual(persisted.invalid, verifiedInvalid);
  assert.equal(persisted.verifiedAt, VERIFIED_AT);
  const leftovers = fs.readdirSync(dataDir).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftovers, []);

  assert.equal(runtime.isTracked('sess-1'), true);
  assert.equal(runtime.isTracked('sess-2'), false);

  const status = runtime.status();
  assert.equal(status.version, '0.1.0');
  assert.equal(status.config.collectEvents, true);
  assert.equal(status.config.storeText, false);
  assert.equal(status.config.deterministicOnly, false);
  assert.equal(status.config.maxCandidates, 7);
  assert.equal(status.config.maxCapabilities, 2);
  assert.equal(status.config.timeoutMs, 4321);
  assert.equal(status.config.dataDir, dataDir);
  assert.deepEqual(status.lastIndexStats, verifiedStats);
  assert.equal(status.lastIndexVerifiedAt, VERIFIED_AT);
  assert.equal(status.logPath, eventLog.logPath);
  const statusJson = JSON.stringify(status);
  assert.ok(!statusJson.includes(requestText));
  assert.ok(!statusJson.includes('apiKey'));
});

test('generate: regenerate mode forwards mode and storeText controls text fields only when enabled', async (t) => {
  const dataDir = path.join(makeTmpDir(t), 'data');
  const eventLog = fakeEventLog();
  const { indexBuilder, verifier } = makeDefaultBuilder();
  const runtime = createTeleprompterRuntime({
    config: {
      dshHome: path.join(makeTmpDir(t), 'home'),
      dataDir,
      storeText: true,
      persistIndex: false,
      deterministicOnly: true,
    },
    now: () => FIXED_NOW,
    eventLog,
    indexBuilder,
    verifier,
    draftGenerator: async (args) => makeDraft({ requestText: args.requestText }),
  });
  const requestText = '  保留原始请求文本  ';
  const result = await runtime.generate({ sessionId: 'sess-store', requestText, mode: 'regenerate' });
  assert.equal(result.draft.requestText, requestText);
  assert.equal(eventLog.events.length, 2);
  const [requested, generated] = eventLog.events;
  assert.equal(requested.mode, 'regenerate');
  assert.equal(requested.requestText, requestText);
  assert.equal(requested.requestLength, requestText.length);
  assert.equal(generated.mode, 'regenerate');
  assert.equal(generated.requestText, requestText);
  assert.equal(generated.draftText, '## 目标\n\n...\n');
  assert.deepEqual(generated.selectedCapabilities, [
    { id: 'skill:repo:demo-skill', name: 'demo-skill', type: 'skill', reason: '匹配' },
  ]);
  assert.equal(fs.existsSync(path.join(dataDir, 'index.json')), false);
});

test('generate: rejects malformed payloads with bad-request before touching index or logs', async (t) => {
  const eventLog = fakeEventLog();
  let indexCalls = 0;
  const runtime = createTeleprompterRuntime({
    config: makeRuntimeConfig(t),
    eventLog,
    indexBuilder: () => {
      indexCalls += 1;
      return makeRawIndex();
    },
    verifier: () => ({
      verifiedAt: VERIFIED_AT,
      capabilities: [makeCard()],
      invalid: [],
      stats: makeVerifiedStats({ total: 1, invalid: 0 }),
    }),
    draftGenerator: () => makeDraft(),
  });
  const badPayloads = [
    undefined,
    null,
    'x',
    42,
    [],
    {},
    { sessionId: '', requestText: 'ok' },
    { sessionId: '   ', requestText: 'ok' },
    { sessionId: 7, requestText: 'ok' },
    { sessionId: 's', requestText: '' },
    { sessionId: 's', requestText: '   ' },
    { sessionId: 's', requestText: 123 },
    { sessionId: 's', requestText: 'ok', mode: 'other' },
    { sessionId: 's', requestText: 'ok', mode: 7 },
  ];
  for (const payload of badPayloads) {
    await assert.rejects(
      () => runtime.generate(payload),
      (err) => {
        assert.ok(err instanceof TeleprompterError);
        assert.equal(err.code, 'bad-request');
        assert.equal(typeof err.message, 'string');
        return true;
      },
    );
  }
  assert.equal(indexCalls, 0);
  assert.equal(eventLog.events.length, 0);
  assert.equal(runtime.isTracked('s'), false);
});

test('generate: nativeToolsProvider failure is tolerated and generation still succeeds', async (t) => {
  const logger = fakeLogger();
  const eventLog = fakeEventLog();
  const captured = {};
  const { verifier } = makeDefaultBuilder();
  const runtime = createTeleprompterRuntime({
    config: makeRuntimeConfig(t, { persistIndex: false }),
    eventLog,
    logger,
    nativeToolsProvider: () => {
      throw new Error('native tools provider exploded');
    },
    indexBuilder: (config, options) => {
      captured.options = options;
      return makeRawIndex();
    },
    verifier,
    draftGenerator: () => makeDraft(),
  });
  const result = await runtime.generate({ sessionId: 'sess-native-fail', requestText: 'hello' });
  assert.equal(result.draft.draftId, 'draft-test-1');
  assert.deepEqual(captured.options.nativeTools, []);
  assert.ok(logger.logs.warn.length >= 1);
  assert.equal(eventLog.events.length, 2);
});

test('generate: index persistence failure does not block generation', async (t) => {
  const tmp = makeTmpDir(t);
  const blocker = path.join(tmp, 'not-a-directory');
  fs.writeFileSync(blocker, 'this is a file');
  const logger = fakeLogger();
  const eventLog = fakeEventLog();
  const { indexBuilder, verifier } = makeDefaultBuilder();
  const runtime = createTeleprompterRuntime({
    config: {
      dshHome: path.join(tmp, '.dsh'),
      dataDir: blocker,
      persistIndex: true,
    },
    eventLog,
    logger,
    indexBuilder,
    verifier,
    draftGenerator: () => makeDraft(),
  });
  const result = await runtime.generate({ sessionId: 'sess-persist-fail', requestText: 'hello' });
  assert.equal(result.draft.draftId, 'draft-test-1');
  assert.ok(logger.logs.warn.length >= 1);
  assert.equal(eventLog.events.length, 2);
  assert.equal(fs.statSync(blocker).isFile(), true);
});

test('generate: deterministicOnly bypasses llmProvider and createLlmCall entirely', async (t) => {
  let llmProviderCalls = 0;
  let capturedLlm = 'unset';
  const { indexBuilder, verifier } = makeDefaultBuilder();
  const runtime = createTeleprompterRuntime({
    config: makeRuntimeConfig(t, { deterministicOnly: true }),
    eventLog: fakeEventLog(),
    indexBuilder,
    verifier,
    llmProvider: () => {
      llmProviderCalls += 1;
      return {
        stream() {
          throw new Error('llm.stream must not be called');
        },
      };
    },
    routeProvider: () => ({ provider: 'p', model: 'm' }),
    draftGenerator: (args) => {
      capturedLlm = args.llm;
      return makeDraft();
    },
  });
  await runtime.generate({ sessionId: 'sess-det', requestText: 'hello' });
  assert.equal(llmProviderCalls, 0);
  assert.equal(capturedLlm, undefined);
});

test('generate: wires createLlmCall with routeProvider, llm service and session, and publishes llm draft', async (t) => {
  const eventLog = fakeEventLog();
  const verifiedStats = makeVerifiedStats({ total: 1, invalid: 0 });
  const draftPayload = {
    goal: '用 demo-skill 写一个登录测试',
    constraints: ['只使用本地已验证能力'],
    recommendedSteps: ['调用 demo-skill 编写测试'],
    selectedCapabilities: [{ id: 'skill:repo:demo-skill', reason: '匹配' }],
    acceptanceCriteria: ['登录测试通过'],
    gaps: [],
  };
  const streamCalls = [];
  const llmService = {
    stream(options) {
      streamCalls.push(options);
      const text = JSON.stringify(draftPayload);
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: text.slice(0, 20) };
        yield { type: 'text-delta', index: 0, text: text.slice(20) };
        yield { type: 'usage', usage: { inputTokens: 11, outputTokens: 22, totalTokens: 33 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const { indexBuilder, verifier } = makeDefaultBuilder();
  const runtime = createTeleprompterRuntime({
    config: makeRuntimeConfig(t, {
      deterministicOnly: false,
      temperature: 0.1,
      maxTokens: 1024,
      timeoutMs: 5000,
    }),
    eventLog,
    now: () => FIXED_NOW,
    indexBuilder,
    verifier: () => ({
      verifiedAt: VERIFIED_AT,
      capabilities: [makeCard()],
      invalid: [],
      stats: verifiedStats,
    }),
    llmProvider: () => llmService,
    routeProvider: () => ({ provider: 'route-provider', model: 'route-model' }),
  });
  const requestText = '用 demo-skill 写一个登录测试';
  const result = await runtime.generate({ sessionId: 'sess-llm', requestText });

  assert.equal(streamCalls.length, 1);
  const opts = streamCalls[0];
  assert.equal(opts.provider, 'route-provider');
  assert.equal(opts.model, 'route-model');
  assert.equal(opts.purpose, 'teleprompter');
  assert.equal(opts.sessionId, 'sess-llm');
  assert.equal(opts.temperature, 0.1);
  assert.equal(opts.maxTokens, 1024);
  assert.ok(opts.signal instanceof AbortSignal);
  assert.ok(!('tools' in opts));
  assert.equal(typeof opts.system, 'string');
  assert.ok(opts.system.length > 0);
  assert.equal(opts.messages.length, 1);
  assert.equal(opts.messages[0].role, 'user');
  assert.ok(Array.isArray(opts.messages[0].content));

  assert.equal(result.draft.generationMode, 'llm');
  assert.deepEqual(result.draft.selectedCapabilities.map((c) => c.id), ['skill:repo:demo-skill']);
  assert.deepEqual(result.draft.tokens, { inputTokens: 11, outputTokens: 22, totalTokens: 33 });
  const generated = eventLog.events.at(-1);
  assert.equal(generated.type, 'draft_generated');
  assert.equal(generated.generationMode, 'llm');
  assert.equal(generated.schemaValid, true);
  assert.equal(generated.selectedCapabilityIds[0], 'skill:repo:demo-skill');
});

test('generate: config provider/model win over routeProvider and missing route leaves llm undefined', async (t) => {
  const streams = [];
  const service = {
    stream(options) {
      streams.push(options);
      return (async function* () {
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const { indexBuilder, verifier } = makeDefaultBuilder();

  const withConfigRoute = createTeleprompterRuntime({
    config: makeRuntimeConfig(t, {
      deterministicOnly: false,
      provider: 'cfg-provider',
      model: 'cfg-model',
    }),
    eventLog: fakeEventLog(),
    indexBuilder,
    verifier,
    draftGenerator: async (args) => {
      if (args.llm) await args.llm([{ role: 'user', content: 'hi' }]);
      return makeDraft();
    },
    llmProvider: () => service,
    routeProvider: () => ({ provider: 'route-provider', model: 'route-model' }),
  });
  await withConfigRoute.generate({ sessionId: 's', requestText: 'x' });
  assert.equal(streams.length, 1);
  assert.equal(streams[0].provider, 'cfg-provider');
  assert.equal(streams[0].model, 'cfg-model');

  let capturedLlm = 'unset';
  const withoutRoute = createTeleprompterRuntime({
    config: makeRuntimeConfig(t, { deterministicOnly: false }),
    eventLog: fakeEventLog(),
    indexBuilder,
    verifier,
    draftGenerator: async (args) => {
      capturedLlm = args.llm;
      return makeDraft();
    },
    llmProvider: () => service,
    routeProvider: () => undefined,
  });
  await withoutRoute.generate({ sessionId: 's', requestText: 'x' });
  assert.equal(capturedLlm, undefined);
  assert.equal(streams.length, 1);
});

test('generate: llm stream failure falls back to a deterministic draft', async (t) => {
  const eventLog = fakeEventLog();
  const { indexBuilder, verifier } = makeDefaultBuilder();
  const runtime = createTeleprompterRuntime({
    config: makeRuntimeConfig(t, { deterministicOnly: false }),
    eventLog,
    indexBuilder: () => ({ ...makeRawIndex(), capabilities: [makeCard()] }),
    verifier: () => ({
      verifiedAt: VERIFIED_AT,
      capabilities: [makeCard()],
      invalid: [],
      stats: makeVerifiedStats({ total: 1, invalid: 0 }),
    }),
    llmProvider: () => ({
      stream() {
        return (async function* () {
          yield {
            type: 'finish',
            reason: { kind: 'error', failure: { code: 'PROVIDER_DOWN', message: 'service unavailable' } },
          };
        })();
      },
    }),
    routeProvider: () => ({ provider: 'p', model: 'm' }),
  });
  const result = await runtime.generate({ sessionId: 'sess-fallback', requestText: '用 demo-skill 写一个登录测试' });
  assert.equal(result.draft.generationMode, 'fallback');
  assert.equal(result.draft.schemaValid, true);
  assert.equal(result.draft.validation.valid, true);
  assert.deepEqual(result.draft.selectedCapabilities.map((c) => c.id), ['skill:repo:demo-skill']);
  const generated = eventLog.events.at(-1);
  assert.equal(generated.type, 'draft_generated');
  assert.equal(generated.generationMode, 'fallback');
  assert.equal(generated.schemaValid, true);
});

test('generate: draftGenerator failure records sanitized draft_failed and throws a coded error', async (t) => {
  const eventLog = fakeEventLog();
  const logger = fakeLogger();
  const secret = 'sk-supersecret1234567890';
  const { indexBuilder, verifier } = makeDefaultBuilder();
  const runtime = createTeleprompterRuntime({
    config: makeRuntimeConfig(t, { deterministicOnly: true }),
    eventLog,
    logger,
    indexBuilder,
    verifier,
    draftGenerator: async () => {
      throw new Error(`draft failed API_KEY=${secret} ${'x'.repeat(600)}\n    at secret-stack.js:1:1`);
    },
  });
  await assert.rejects(
    () => runtime.generate({ sessionId: 'sess-fail', requestText: 'hello', mode: 'regenerate' }),
    (err) => {
      assert.ok(err instanceof TeleprompterError);
      assert.equal(typeof err.code, 'string');
      assert.ok(err.code.length > 0);
      assert.ok(err.message.length <= 303);
      assert.ok(!err.message.includes(secret));
      assert.ok(!err.message.includes(`API_KEY=${secret}`));
      assert.ok(!String(err.stack ?? '').includes(secret));
      return true;
    },
  );
  assert.equal(eventLog.events.length, 2);
  const failed = eventLog.events[1];
  assert.equal(failed.type, 'draft_failed');
  assert.equal(failed.sessionId, 'sess-fail');
  assert.equal(failed.mode, 'regenerate');
  assert.equal(typeof failed.code, 'string');
  assert.ok(failed.message.length <= 300);
  assert.ok(!failed.message.includes(secret));
  assert.ok(!failed.message.includes('secret-stack.js'));
  assert.equal(typeof failed.latencyMs, 'number');
  assert.ok(failed.latencyMs >= 0);
  assert.equal(runtime.isTracked('sess-fail'), true);
});

test('generate: indexBuilder failure also records draft_failed with a code', async (t) => {
  const eventLog = fakeEventLog();
  const runtime = createTeleprompterRuntime({
    config: makeRuntimeConfig(t, {}),
    eventLog,
    indexBuilder: () => {
      throw new Error('index build failed token=SECRET_INDEX_TOKEN');
    },
  });
  await assert.rejects(
    () => runtime.generate({ sessionId: 'sess-index-fail', requestText: 'hello' }),
    (err) => {
      assert.ok(err instanceof TeleprompterError);
      assert.equal(typeof err.code, 'string');
      assert.ok(!err.message.includes('SECRET_INDEX_TOKEN'));
      return true;
    },
  );
  assert.equal(eventLog.events.length, 2);
  assert.equal(eventLog.events[1].type, 'draft_failed');
  assert.ok(!eventLog.events[1].message.includes('SECRET_INDEX_TOKEN'));
});

// ---------------------------------------------------------------------------
// runtime.recordEvent
// ---------------------------------------------------------------------------

test('recordEvent: whitelists fields, truncates errorMessage, drops sensitive keys and tags source', async (t) => {
  const eventLog = fakeEventLog();
  const runtime = createTeleprompterRuntime({ config: makeRuntimeConfig(t), eventLog });
  const result = await runtime.recordEvent({
    sessionId: 'sess-1',
    event: {
      type: 'draft_adopted',
      draftId: 'draft-1',
      mode: 'generate',
      editDistance: 4,
      generatedLength: 100,
      adoptedLength: 104,
      length: 88,
      requestId: 'req-1',
      bypass: true,
      generationMode: 'llm',
      reason: 'user-confirmed',
      enabled: true,
      errorCode: 'E_NONE',
      errorMessage: 'E'.repeat(700),
      selectedCapabilityIds: ['skill:repo:demo-skill', 'tool:shared:x', 42, null],
      apiKey: 'SECRET_API_KEY',
      authorization: 'Bearer SECRET_TOKEN',
      password: 'hunter2',
      requestText: 'SECRET_REQUEST_TEXT',
      draftText: 'SECRET_DRAFT_TEXT',
      ts: 'client-ts',
      v: 99,
    },
  });
  assert.deepEqual(result, { recorded: true });
  assert.equal(eventLog.events.length, 1);
  const recorded = eventLog.events[0];
  assert.equal(recorded.type, 'draft_adopted');
  assert.equal(recorded.sessionId, 'sess-1');
  assert.equal(recorded.source, 'client');
  assert.equal(recorded.draftId, 'draft-1');
  assert.equal(recorded.mode, 'generate');
  assert.equal(recorded.editDistance, 4);
  assert.equal(recorded.generatedLength, 100);
  assert.equal(recorded.adoptedLength, 104);
  assert.equal(recorded.length, 88);
  assert.equal(recorded.bypass, true);
  assert.equal(recorded.generationMode, 'llm');
  assert.equal(recorded.reason, 'user-confirmed');
  assert.equal(recorded.enabled, true);
  assert.equal(recorded.errorCode, 'E_NONE');
  assert.equal(recorded.errorMessage.length, 500);
  assert.ok(recorded.errorMessage.startsWith('EEEE'));
  assert.deepEqual(recorded.selectedCapabilityIds, ['skill:repo:demo-skill', 'tool:shared:x']);
  for (const key of ['apiKey', 'authorization', 'password', 'requestText', 'draftText', 'ts', 'v']) {
    assert.equal(Object.hasOwn(recorded, key), false, `${key} should be dropped`);
  }
  const json = JSON.stringify(recorded);
  assert.ok(!json.includes('SECRET_API_KEY'));
  assert.ok(!json.includes('SECRET_TOKEN'));
  assert.ok(!json.includes('SECRET_REQUEST_TEXT'));
  assert.ok(!json.includes('SECRET_DRAFT_TEXT'));
});

test('recordEvent: allows only allowlisted event types and validates payloads', async (t) => {
  const eventLog = fakeEventLog();
  const runtime = createTeleprompterRuntime({ config: makeRuntimeConfig(t), eventLog });
  const allowed = ['draft_copied', 'draft_adopted', 'draft_adopt_failed', 'draft_abandoned', 'teleprompter_toggled'];
  for (const type of allowed) {
    const result = await runtime.recordEvent({ sessionId: 'sess-1', event: { type } });
    assert.deepEqual(result, { recorded: true });
  }
  assert.equal(eventLog.events.length, 5);
  assert.deepEqual(
    eventLog.events.map((e) => e.type),
    allowed,
  );

  const badPayloads = [
    undefined,
    null,
    'x',
    [],
    {},
    { sessionId: '', event: { type: 'draft_copied' } },
    { sessionId: 7, event: { type: 'draft_copied' } },
    { sessionId: 's' },
    { sessionId: 's', event: null },
    { sessionId: 's', event: [] },
    { sessionId: 's', event: { type: 'draft_generated' } },
    { sessionId: 's', event: { type: 'unknown_event' } },
    { sessionId: 's', event: { type: 42 } },
    { sessionId: 's', event: {} },
  ];
  for (const payload of badPayloads) {
    await assert.rejects(
      () => runtime.recordEvent(payload),
      (err) => {
        assert.ok(err instanceof TeleprompterError);
        assert.equal(err.code, 'bad-request');
        return true;
      },
    );
  }
  assert.equal(eventLog.events.length, 5);

  const result = await runtime.recordEvent({
    sessionId: 'sess-1',
    event: {
      type: 'draft_copied',
      draftId: 5,
      mode: 7,
      editDistance: 'far',
      generatedLength: null,
      adoptedLength: NaN,
      length: Infinity,
      bypass: 'true',
      enabled: 1,
      reason: {},
      errorCode: [],
      errorMessage: 123,
      selectedCapabilityIds: 'not-an-array',
    },
  });
  assert.deepEqual(result, { recorded: true });
  assert.deepEqual(eventLog.events.at(-1), {
    type: 'draft_copied',
    sessionId: 'sess-1',
    source: 'client',
  });
});

// ---------------------------------------------------------------------------
// runtime.observeSessionEvent
// ---------------------------------------------------------------------------

test('observeSessionEvent: ignores untracked sessions, unknown types, and missing seq', async (t) => {
  const eventLog = fakeEventLog();
  const runtime = createTeleprompterRuntime({ config: makeRuntimeConfig(t), eventLog });
  runtime.observeSessionEvent('sess-1', { type: 'user/message', seq: 1, data: { source: { kind: 'user' } } });
  assert.equal(eventLog.events.length, 0);

  runtime.trackSession('sess-1');
  runtime.observeSessionEvent('sess-1', { type: 'assistant/delta', seq: 2, data: {} });
  runtime.observeSessionEvent('sess-1', { type: 'user/message', data: {} });
  runtime.observeSessionEvent('sess-1', null);
  runtime.observeSessionEvent('sess-2', { type: 'turn/start', seq: 1 });
  assert.equal(eventLog.events.length, 0);

  runtime.observeSessionEvent('sess-1', { type: 'user/message', seq: 3, data: { source: { kind: 'user' } } });
  assert.equal(eventLog.events.length, 1);
  assert.deepEqual(eventLog.events[0], {
    type: 'session_event',
    sessionId: 'sess-1',
    eventType: 'user/message',
    seq: 3,
    sourceKind: 'user',
  });
});

test('observeSessionEvent: records all interesting types with targeted fields', async (t) => {
  const eventLog = fakeEventLog();
  const runtime = createTeleprompterRuntime({ config: makeRuntimeConfig(t), eventLog });
  runtime.trackSession('s1');
  const cases = [
    [{ type: 'user/message', seq: 1, data: { source: { kind: 'user' } } }, { sourceKind: 'user' }],
    [{ type: 'user/message', seq: 2, data: {} }, { sourceKind: null }],
    [{ type: 'turn/start', seq: 3, data: {} }, {}],
    [{ type: 'step/start', seq: 4 }, {}],
    [{ type: 'assistant/attempt', seq: 5 }, {}],
    [{ type: 'assistant/message', seq: 6 }, {}],
    [{ type: 'tool/call', seq: 7, data: { name: 'read', callId: 'call-1' } }, { toolName: 'read', callId: 'call-1' }],
    [{ type: 'tool/call', seq: 8, data: {} }, { toolName: null, callId: null }],
    [{ type: 'tool/result', seq: 9, data: { isError: true } }, { isError: true }],
    [{ type: 'tool/result', seq: 10, data: {} }, { isError: false }],
    [{ type: 'llm/retry', seq: 11 }, {}],
    [{ type: 'approval/asked', seq: 12 }, {}],
  ];
  for (const [event] of cases) runtime.observeSessionEvent('s1', event);
  assert.equal(eventLog.events.length, cases.length);
  cases.forEach(([event, extra], index) => {
    assert.deepEqual(eventLog.events[index], {
      type: 'session_event',
      sessionId: 's1',
      eventType: event.type,
      seq: event.seq,
      ...extra,
    });
  });
});

test('observeSessionEvent: obeys config gates and swallows sync and async append failures', async (t) => {
  const eventLog = fakeEventLog();
  const disabledObserve = createTeleprompterRuntime({
    config: makeRuntimeConfig(t, { observeSessionEvents: false }),
    eventLog,
  });
  disabledObserve.trackSession('s');
  disabledObserve.observeSessionEvent('s', { type: 'turn/start', seq: 1 });

  const disabledCollect = createTeleprompterRuntime({
    config: makeRuntimeConfig(t, { collectEvents: false }),
    eventLog,
  });
  disabledCollect.trackSession('s');
  disabledCollect.observeSessionEvent('s', { type: 'turn/start', seq: 1 });
  assert.equal(eventLog.events.length, 0);

  const runtime = createTeleprompterRuntime({ config: makeRuntimeConfig(t), eventLog, logger: fakeLogger() });
  runtime.trackSession('s');
  eventLog.failNext = true;
  assert.doesNotThrow(() => runtime.observeSessionEvent('s', { type: 'turn/start', seq: 1 }));
  eventLog.append = () => Promise.reject(new Error('async append boom'));
  assert.doesNotThrow(() => runtime.observeSessionEvent('s', { type: 'turn/start', seq: 2 }));
  await new Promise((resolve) => setImmediate(resolve));
});

// ---------------------------------------------------------------------------
// runtime.status / dispose
// ---------------------------------------------------------------------------

test('status: exposes only safe config summary and never secrets or request text', (t) => {
  const eventLog = fakeEventLog();
  const config = makeRuntimeConfig(t, {
    collectEvents: true,
    storeText: true,
    deterministicOnly: true,
    maxCandidates: 9,
    maxCapabilities: 2,
    timeoutMs: 1234,
    provider: 'secret-provider',
    model: 'secret-model',
    apiKey: 'SUPER_SECRET_KEY',
    token: 'SUPER_SECRET_TOKEN',
  });
  const runtime = createTeleprompterRuntime({ config, eventLog, logger: fakeLogger() });
  const status = runtime.status();
  assert.equal(status.version, '0.1.0');
  assert.deepEqual(status.config, {
    collectEvents: true,
    storeText: true,
    deterministicOnly: true,
    maxCandidates: 9,
    maxCapabilities: 2,
    timeoutMs: 1234,
    dataDir: config.dataDir,
  });
  assert.equal(status.lastIndexStats, null);
  assert.equal(status.lastIndexVerifiedAt, null);
  assert.equal(status.logPath, eventLog.logPath);
  const json = JSON.stringify(status);
  for (const marker of ['SUPER_SECRET_KEY', 'SUPER_SECRET_TOKEN', 'secret-provider', 'secret-model', 'apiKey']) {
    assert.ok(!json.includes(marker), `status must not include ${marker}`);
  }
});

test('dispose: can be called repeatedly without throwing', (t) => {
  const runtime = createTeleprompterRuntime({
    config: makeRuntimeConfig(t),
    eventLog: fakeEventLog(),
  });
  runtime.trackSession('s');
  assert.doesNotThrow(() => runtime.dispose());
  assert.doesNotThrow(() => runtime.dispose());
});

// ---------------------------------------------------------------------------
// real core integration
// ---------------------------------------------------------------------------

test('generate (real core): default draftGenerator runs deterministic fallback over verified cards', async (t) => {
  const cardIndex = getFixtureIndex();
  const eventLog = fakeEventLog();
  const runtime = createTeleprompterRuntime({
    config: makeRuntimeConfig(t, { deterministicOnly: true }),
    eventLog,
    now: () => FIXED_NOW,
    indexBuilder: () => cardIndex,
    verifier: () => ({
      verifiedAt: FIXED_NOW,
      capabilities: cardIndex.capabilities,
      invalid: cardIndex.invalid ?? [],
      stats: cardIndex.stats,
    }),
    llmProvider: () => {
      throw new Error('llmProvider must not be called in deterministicOnly mode');
    },
  });
  const result = await runtime.generate({ sessionId: 'sess-core', requestText: '用 TDD 开发登录功能' });
  assert.equal(result.draft.generationMode, 'fallback');
  assert.equal(result.draft.schemaValid, true);
  assert.equal(result.draft.validation.valid, true);
  assert.ok(result.draft.draftText.includes('## 目标'));
  assert.ok(result.draft.draftText.includes('## 验收标准'));
  assert.ok(result.draft.selectedCapabilities.some((c) => c.id === 'tdd'));
  assert.equal(result.draft.unknownCapabilityReferences, 0);
  assert.equal(result.draft.tokens, null);
  assert.deepEqual(result.indexStats, cardIndex.stats);
  assert.equal(eventLog.events.length, 2);
  assert.equal(eventLog.events[1].generationMode, 'fallback');
});

test('generate (real core + host fixture): default index builder, verifier and draft generator wire together', async (t) => {
  const tmp = makeTmpDir(t);
  const dataDir = path.join(tmp, 'teleprompter');
  const eventLog = fakeEventLog();
  const config = {
    dshHome: path.join(HOST_FIXTURE, '.dsh'),
    skillRepoDir: path.join(HOST_FIXTURE, '.dsh', 'skill-repo'),
    sharedToolsDir: path.join(HOST_FIXTURE, '.dsh', 'shared-tools'),
    agentsSkillsDir: path.join(HOST_FIXTURE, '.agents', 'skills'),
    agentPresetsDir: path.join(HOST_FIXTURE, '.dsh', '.agent-presets'),
    dshInstallDir: path.join(HOST_FIXTURE, 'install', 'dsh'),
    profileDir: path.join(HOST_FIXTURE, 'profile'),
    dataDir,
    deterministicOnly: true,
    persistIndex: true,
  };
  const runtime = createTeleprompterRuntime({ config, eventLog, now: () => FIXED_NOW });
  const result = await runtime.generate({
    sessionId: 'sess-fixture',
    requestText: '用 demo-skill 帮我写一个登录测试',
  });
  assert.equal(result.draft.generationMode, 'fallback');
  assert.equal(result.draft.schemaValid, true);
  assert.equal(result.draft.validation.valid, true);
  assert.ok(result.draft.selectedCapabilities.some((c) => c.id === 'skill:repo:demo-skill'));
  assert.ok(result.indexStats.verified >= 1);
  assert.ok(result.indexStats.byType.skill >= 1);
  const persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'index.json'), 'utf8'));
  assert.ok(persisted.capabilities.some((c) => c.id === 'skill:repo:demo-skill'));
  assert.equal(persisted.verifiedAt, FIXED_NOW);
});

// ---------------------------------------------------------------------------
// RPC handler
// ---------------------------------------------------------------------------

function makeFakeRuntime(overrides = {}) {
  const calls = [];
  return {
    calls,
    generate: async (payload, opts) => {
      calls.push(['generate', payload, opts]);
      if (overrides.generate) return overrides.generate(payload, opts);
      return { draft: makeDraft(), indexStats: { verified: 1 } };
    },
    recordEvent: async (payload) => {
      calls.push(['recordEvent', payload]);
      if (overrides.recordEvent) return overrides.recordEvent(payload);
      return { recorded: true };
    },
    status: () => {
      calls.push(['status']);
      if (overrides.status) return overrides.status();
      return { version: '0.1.0' };
    },
  };
}

test('createTeleprompterRpcHandler: dispatches generate/event/status for owner and missing peers', async () => {
  const runtime = makeFakeRuntime();
  const handler = createTeleprompterRpcHandler(runtime);
  const owner = { principal: { kind: 'owner' } };
  const controller = new AbortController();

  const genResult = await handler(
    'generate',
    { sessionId: 's', requestText: 'hi' },
    controller.signal,
    owner,
  );
  assert.equal(genResult.ok, true);
  assert.equal(genResult.value.indexStats.verified, 1);
  assert.equal(runtime.calls[0][0], 'generate');
  assert.deepEqual(runtime.calls[0][1], { sessionId: 's', requestText: 'hi' });
  assert.equal(runtime.calls[0][2].signal, controller.signal);

  const evResult = await handler('event', { sessionId: 's', event: { type: 'draft_copied' } }, undefined, owner);
  assert.deepEqual(evResult, { ok: true, value: { recorded: true } });
  assert.equal(runtime.calls[1][0], 'recordEvent');

  const stResult = await handler('status', undefined, undefined, owner);
  assert.deepEqual(stResult, { ok: true, value: { version: '0.1.0' } });
  assert.equal(runtime.calls[2][0], 'status');

  const missingPeer = await handler('status', null, undefined, undefined);
  assert.equal(missingPeer.ok, true);
  const noKind = await handler('status', null, undefined, { principal: {} });
  assert.equal(noKind.ok, true);
});

test('createTeleprompterRpcHandler: rejects non-owner principals with forbidden before dispatch', async () => {
  const runtime = makeFakeRuntime();
  const handler = createTeleprompterRpcHandler(runtime);
  const peers = [
    { principal: { kind: 'guest' } },
    { principal: { kind: 'admin' } },
    { principal: { kind: 'unknown' } },
    { principal: { kind: 'owner2' } },
  ];
  for (const peer of peers) {
    for (const endpoint of ['generate', 'event', 'status', 'nope']) {
      const result = await handler(endpoint, { sessionId: 's', requestText: 'x' }, undefined, peer);
      assert.deepEqual(result, {
        ok: false,
        error: { code: 'forbidden', message: 'owner only', details: {} },
      });
    }
  }
  assert.equal(runtime.calls.length, 0);
});

test('createTeleprompterRpcHandler: unknown endpoint returns unknown-endpoint without dispatch', async () => {
  const runtime = makeFakeRuntime();
  const handler = createTeleprompterRpcHandler(runtime);
  const result = await handler('does-not-exist', { x: 1 }, undefined, { principal: { kind: 'owner' } });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'unknown-endpoint');
  assert.equal(typeof result.error.message, 'string');
  assert.equal(runtime.calls.length, 0);
});

test('createTeleprompterRpcHandler: maps TeleprompterError code, message and details', async () => {
  const runtime = makeFakeRuntime({
    generate: async () => {
      throw new TeleprompterError('bad-request', 'requestText required', { field: 'requestText' });
    },
    recordEvent: async () => {
      throw new TeleprompterError('bad-request', 'bad event');
    },
  });
  const handler = createTeleprompterRpcHandler(runtime);
  const owner = { principal: { kind: 'owner' } };
  const a = await handler('generate', {}, undefined, owner);
  assert.deepEqual(a, {
    ok: false,
    error: { code: 'bad-request', message: 'requestText required', details: { field: 'requestText' } },
  });
  const b = await handler('event', {}, undefined, owner);
  assert.deepEqual(b, {
    ok: false,
    error: { code: 'bad-request', message: 'bad event', details: {} },
  });
});

test('createTeleprompterRpcHandler: internal errors are sanitized, truncated and hide stacks/secrets', async () => {
  const secret = 'sk-internalsecret1234567890';
  const longMessage = `boom API_KEY=${secret} ${'x'.repeat(500)}\n    at secret-file.js:10:2`;
  const runtime = makeFakeRuntime({
    generate: async () => {
      const error = new Error(longMessage);
      error.code = 'ENOENT';
      error.stack = `Error: boom\n    at leaked-stack-frame.js:1:1\nAPI_KEY=${secret}`;
      throw error;
    },
    status: () => {
      throw new Error('status exploded');
    },
  });
  const handler = createTeleprompterRpcHandler(runtime);
  const owner = { principal: { kind: 'owner' } };
  const result = await handler('generate', {}, undefined, owner);
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'internal');
  assert.deepEqual(result.error.details, {});
  assert.ok(result.error.message.length <= 300);
  assert.ok(!result.error.message.includes(secret));
  assert.ok(!result.error.message.includes('secret-file.js'));
  assert.ok(!result.error.message.includes('leaked-stack-frame'));
  const json = JSON.stringify(result);
  assert.ok(!json.includes('stack'));
  assert.ok(!json.includes(secret));

  const statusResult = await handler('status', undefined, undefined, owner);
  assert.equal(statusResult.ok, false);
  assert.equal(statusResult.error.code, 'internal');
  assert.equal(statusResult.error.message, 'status exploded');
});

// ---------------------------------------------------------------------------
// llm wrapper
// ---------------------------------------------------------------------------

test('createLlmCall: forwards the DSH stream request and concatenates text deltas', async () => {
  const captured = [];
  const llmService = {
    stream(options) {
      captured.push(options);
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: '{"a":' };
        yield { type: 'text-delta', index: 0, text: '1}' };
        yield { type: 'block-end', index: 0, block: { type: 'text', text: '{"a":1}' } };
        yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const external = new AbortController();
  const call = createLlmCall({
    llm: llmService,
    route: { provider: 'p', model: 'm' },
    sessionId: 'sess-1',
    config: { temperature: 0.2, maxTokens: 777 },
    signal: external.signal,
    timeoutMs: 5000,
  });
  const callController = new AbortController();
  const result = await call(
    [
      { role: 'system', content: 'sys-one' },
      { role: 'system', content: 'sys-two' },
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'previous' },
      { role: 'user', content: [{ type: 'text', text: 'already-structured' }] },
    ],
    { signal: callController.signal },
  );
  assert.deepEqual(result, {
    text: '{"a":1}',
    usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 },
  });
  assert.equal(captured.length, 1);
  const options = captured[0];
  assert.equal(options.provider, 'p');
  assert.equal(options.model, 'm');
  assert.equal(options.system, 'sys-one\n\nsys-two');
  assert.equal(options.purpose, 'teleprompter');
  assert.equal(options.sessionId, 'sess-1');
  assert.equal(options.temperature, 0.2);
  assert.equal(options.maxTokens, 777);
  assert.ok(!('tools' in options));
  assert.ok(options.signal instanceof AbortSignal);
  assert.equal(options.signal.aborted, false);
  assert.deepEqual(options.messages, [
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
    { role: 'assistant', content: [{ type: 'text', text: 'previous' }] },
    { role: 'user', content: [{ type: 'text', text: 'already-structured' }] },
  ]);
});

test('createLlmCall: uses defaults, block-end fallback only without deltas, and sorts text by index', async () => {
  const captured = [];
  const llmService = {
    stream(options) {
      captured.push(options);
      return (async function* () {
        yield { type: 'block-end', index: 0, block: { type: 'text', text: 'A' } };
        yield { type: 'text-delta', index: 1, text: 'B' };
        yield { type: 'text-delta', index: 1, text: 'C' };
        yield { type: 'block-end', index: 1, block: { type: 'text', text: 'IGNORED' } };
        yield { type: 'block-end', index: 2, block: { type: 'reasoning', text: 'R' } };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };
  const call = createLlmCall({
    llm: llmService,
    route: { provider: 'p', model: 'm' },
    sessionId: 's',
    config: {},
    timeoutMs: 1000,
  });
  const result = await call([{ role: 'user', content: 'x' }]);
  assert.deepEqual(result, { text: 'ABC', usage: null });
  assert.equal(captured[0].temperature, 0);
  assert.equal(captured[0].maxTokens, 2048);

  const emptyCall = createLlmCall({
    llm: {
      stream() {
        return (async function* () {
          yield { type: 'finish', reason: { kind: 'stop' } };
        })();
      },
    },
    route: { provider: 'p', model: 'm' },
    sessionId: 's',
    config: {},
    timeoutMs: 1000,
  });
  assert.deepEqual(await emptyCall([{ role: 'user', content: 'x' }]), { text: '', usage: null });
});

test('createLlmCall: finish error, aborted, and missing finish reject with safe errors', async () => {
  const makeCall = (chunks) =>
    createLlmCall({
      llm: {
        stream() {
          return (async function* () {
            for (const chunk of chunks) yield chunk;
          })();
        },
      },
      route: { provider: 'p', model: 'm' },
      sessionId: 's',
      config: {},
      timeoutMs: 1000,
    });

  await assert.rejects(
    () =>
      makeCall([
        {
          type: 'finish',
          reason: { kind: 'error', failure: { code: 'PROVIDER_DOWN', message: 'service unavailable' } },
        },
      ])([{ role: 'user', content: 'x' }]),
    (err) => {
      assert.equal(err.message, 'LLM error PROVIDER_DOWN: service unavailable');
      return true;
    },
  );

  await assert.rejects(
    () =>
      makeCall([
        { type: 'finish', reason: { kind: 'aborted', failure: { code: 'ABORTED', message: 'x' } } },
      ])([{ role: 'user', content: 'x' }]),
    (err) => {
      assert.equal(err.message, 'LLM aborted');
      return true;
    },
  );

  await assert.rejects(
    () => makeCall([{ type: 'text-delta', index: 0, text: 'partial' }])([{ role: 'user', content: 'x' }]),
    /LLM stream ended without finish/,
  );
  await assert.rejects(
    () => makeCall([])([{ role: 'user', content: 'x' }]),
    /LLM stream ended without finish/,
  );
});

test('createLlmCall: timeout aborts the stream and rejects promptly', async () => {
  let capturedSignal;
  const llmService = {
    stream(options) {
      capturedSignal = options.signal;
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: 'partial' };
        await new Promise((_, reject) => {
          if (options.signal.aborted) {
            reject(new Error('already aborted'));
            return;
          }
          options.signal.addEventListener('abort', () => reject(new Error('stream saw abort')), { once: true });
        });
      })();
    },
  };
  const call = createLlmCall({
    llm: llmService,
    route: { provider: 'p', model: 'm' },
    sessionId: 's',
    config: {},
    timeoutMs: 25,
  });
  const started = Date.now();
  await assert.rejects(
    () => call([{ role: 'user', content: 'x' }]),
    (err) => {
      assert.ok(err instanceof Error);
      assert.match(err.message, /LLM aborted|abort/i);
      return true;
    },
  );
  assert.ok(Date.now() - started < 2000);
  assert.equal(capturedSignal.aborted, true);
});

test('createLlmCall: external abort signal is merged into the stream signal', async () => {
  const controller = new AbortController();
  const llmService = {
    stream(options) {
      return (async function* () {
        if (options.signal.aborted) throw new Error('aborted before start');
        await new Promise((_, reject) => {
          options.signal.addEventListener('abort', () => reject(new Error('external abort')), { once: true });
        });
      })();
    },
  };
  const call = createLlmCall({
    llm: llmService,
    route: { provider: 'p', model: 'm' },
    sessionId: 's',
    config: {},
    signal: controller.signal,
    timeoutMs: 5000,
  });
  const pending = call([{ role: 'user', content: 'x' }]);
  setTimeout(() => controller.abort(), 10);
  await assert.rejects(() => pending, /LLM aborted|abort/i);
});

test('createLlmCall: rejects a missing stream service at construction time', () => {
  assert.throws(
    () =>
      createLlmCall({
        llm: null,
        route: { provider: 'p', model: 'm' },
        sessionId: 's',
        config: {},
        timeoutMs: 1000,
      }),
    /stream/i,
  );
});

test('collectLlmStream: exported helper collects text and usage from raw chunks', async () => {
  const stream = (async function* () {
    yield { type: 'text-delta', index: 0, text: 'hi' };
    yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 2 } };
    yield { type: 'finish', reason: { kind: 'stop' } };
  })();
  const result = await collectLlmStream(stream);
  assert.deepEqual(result, { text: 'hi', usage: { inputTokens: 1, outputTokens: 2 } });
});

test('resolveHostConfig prefers the unpacked app sibling when DSH_INSTALL_DIR points inside app.asar', (t) => {
  const tmp = makeTmpDir(t, 'dsh-tp-install-');
  const asarDsh = path.join(tmp, 'resources', 'app.asar', 'dsh');
  const unpackedDsh = path.join(tmp, 'resources', 'app', 'dsh');
  fs.mkdirSync(asarDsh, { recursive: true });
  fs.mkdirSync(unpackedDsh, { recursive: true });
  const resolved = resolveHostConfig({}, {
    DSH_HOME: path.join(tmp, '.dsh'),
    DSH_INSTALL_DIR: asarDsh,
  });
  assert.equal(path.normalize(resolved.dshInstallDir), path.normalize(unpackedDsh));
  // If no unpacked sibling exists, keep the requested path.
  const missingAsar = path.join(tmp, 'resources2', 'app.asar', 'dsh');
  const kept = resolveHostConfig({}, {
    DSH_HOME: path.join(tmp, '.dsh'),
    DSH_INSTALL_DIR: missingAsar,
  });
  assert.equal(path.normalize(kept.dshInstallDir), path.normalize(missingAsar));
});
