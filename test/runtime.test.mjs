import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  resolveHostConfig,
  createTeleprompterRuntime,
  createTeleprompterRpcHandler,
} from '../lib/host/runtime.mjs';
import { createEventLog } from '../lib/core/events.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_INSTALL = path.join(TEST_DIR, 'fixtures', 'capabilities', 'install', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');
const FIXED_NOW = '2026-03-01T00:00:00.000Z';

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-teleprompter-runtime-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeSkillCard() {
  return {
    id: 'skill:repo:in-your-own-words',
    type: 'skill',
    name: 'in-your-own-words',
    title: 'in-your-own-words',
    purpose: "Restate in your own words what you think the user's goals are and what problem they're trying to solve.",
    triggers: ['in-your-own-words'],
    invocation: '/in-your-own-words',
    permissions: ['writable', 'user-invocable', 'non-model-invocable', 'user-only-invocation'],
    sourcePath: path.join(TEST_DIR, 'fixtures', 'capabilities', 'home', '.dsh', 'skill-repo', 'skills', 'repo-noninvoke', 'SKILL.md'),
    sourceKind: 'repo',
    contentHash: 'sha256:fixture',
    lastVerifiedAt: FIXED_NOW,
    verified: true,
    recommendable: true,
    metadata: {
      origin: 'repo',
      writable: true,
      userInvocable: true,
      invocationPolicy: { modelInvocable: false, userInvocable: true },
      flags: { disableModelInvocation: true, userInvocable: true, modelInvocable: false },
      recommendationReasons: [],
    },
    radar: { reserved: true, installTier: 'text-asset' },
  };
}

function makeRuntime(t, overrides = {}) {
  const tmp = makeTmpDir(t);
  const config = {
    dshHome: path.join(tmp, '.dsh'),
    dshInstallDir: FIXTURE_INSTALL,
    dataDir: path.join(tmp, '.dsh', 'teleprompter'),
    collectEvents: true,
    storeText: false,
    persistIndex: false,
    indexCacheTtlMs: 15000,
    ...overrides.config,
  };
  const card = makeSkillCard();
  const rawIndex = { schemaVersion: 1, generatedAt: FIXED_NOW, sources: [], capabilities: [card], invalid: [] };
  const calls = { index: 0, verify: 0, contexts: [], commands: [], userSkills: [], merged: [] };
  const runtime = createTeleprompterRuntime({
    config,
    now: () => FIXED_NOW,
    indexBuilder: overrides.indexBuilder ?? ((cfg, opts) => { calls.index += 1; return rawIndex; }),
    verifier: overrides.verifier ?? ((index, cfg, opts) => {
      calls.verify += 1;
      return { verifiedAt: FIXED_NOW, capabilities: index.capabilities, invalid: [], stats: { total: 1, verified: 1, invalid: 0, recommendable: 1, nonRecommendable: 0, byType: { skill: 1, 'shared-tool': 0, 'native-tool': 0, preset: 0, 'prompt-template': 0 } } };
    }),
    nativeToolsProvider: overrides.nativeToolsProvider ?? (() => []),
    sessionContextProvider: overrides.sessionContextProvider ?? (async (sessionId) => {
      calls.contexts.push(sessionId);
      return { events: [], header: { agentPreset: 'standard' } };
    }),
    commandsProvider: overrides.commandsProvider ?? (async (sessionId) => {
      calls.commands.push(sessionId);
      return [{ name: 'compact', description: 'Condense the conversation on demand' }];
    }),
    userSkillsProvider: overrides.userSkillsProvider ?? (async () => []),
    eventLog: overrides.eventLog,
  });
  return { runtime, tmp, calls, config };
}

test('resolveHostConfig: defaults, overrides and unpacked app directory preference', () => {
  const env = { DSH_HOME: '/tmp/dsh-home', DSH_INSTALL_DIR: '/opt/dsh/resources/app.asar/dsh/node_modules/@deepseek-ai/dsh' };
  const config = resolveHostConfig({ maxSuggestions: 3, longContextMinTurns: 2, collectEvents: false }, env);
  assert.equal(config.dshHome, '/tmp/dsh-home');
  assert.equal(config.dataDir, path.join('/tmp/dsh-home', 'teleprompter'));
  assert.equal(config.maxSuggestions, 3);
  assert.equal(config.longContextMinTurns, 2);
  assert.equal(config.collectEvents, false);
  assert.equal(config.storeText, false);
  assert.equal(config.persistIndex, true);
  assert.match(config.dshInstallDir, /resources[\\/]app\.asar[\\/]dsh/);
});

test('suggest: returns /in-your-own-words suggestion for a draft request and never writes events', async (t) => {
  const { runtime, calls } = makeRuntime(t);
  const result = await runtime.suggest({ sessionId: 'sess-1', draftText: '我想写个提醒每天饮食、减肥的程序' });
  assert.equal(result.sessionId, 'sess-1');
  assert.ok(result.suggestions.length >= 1);
  assert.equal(result.suggestions[0].suggestionText, '/in-your-own-words 我想写个提醒每天饮食、减肥的程序');
  assert.equal(result.suggestions[0].kind, 'skill');
  assert.match(result.suggestions[0].description, /复述/);
  assert.equal(result.context.hasDraft, true);
  assert.equal(result.context.presetId, 'standard');
  assert.equal(result.inventory.skills >= 1, true);
  assert.equal(result.inventory.commands, 1);
  assert.equal(calls.index, 1);
  assert.equal(calls.verify, 1);
  assert.deepEqual(calls.contexts, ['sess-1']);
  assert.deepEqual(calls.commands, ['sess-1']);
  assert.equal(result.indexStats.verified, 2);
});

test('suggest: reads session events, detects long context and suggests /compact (or /compose when registered)', async (t) => {
  const events = [];
  for (let turn = 1; turn <= 4; turn += 1) {
    events.push({ type: 'turn/start', seq: events.length + 1, data: { turn } });
    events.push({ type: 'user/message', seq: events.length + 1, data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: `第${turn}轮需求` }] } });
    events.push({ type: 'assistant/message', seq: events.length + 1, data: { message: { role: 'assistant', content: [{ type: 'text', text: `第${turn}轮回答` }] } } });
  }
  const { runtime } = makeRuntime(t, {
    sessionContextProvider: async () => ({ events, header: { agentPreset: 'standard' } }),
  });
  const result = await runtime.suggest({ sessionId: 'sess-long', draftText: '' });
  assert.equal(result.context.longContext, true);
  assert.equal(result.suggestions[0].suggestionText, '/compact');
  assert.equal(result.suggestions[0].trigger, 'long-context');
  assert.match(result.suggestions[0].whyNow, /上下文较长/);

  const { runtime: composeRuntime } = makeRuntime(t, {
    sessionContextProvider: async () => ({ events, header: { agentPreset: 'standard' } }),
    commandsProvider: async () => [
      { name: 'compact', description: 'Condense conversation' },
      { name: 'compose', description: 'Compress context' },
    ],
  });
  const composed = await composeRuntime.suggest({ sessionId: 'sess-long-2', draftText: '' });
  assert.equal(composed.suggestions[0].suggestionText, '/compose');
});

test('suggest: caches the verified index until ttl expires or invalidated', async (t) => {
  const { runtime, calls } = makeRuntime(t, { config: { indexCacheTtlMs: 60000 } });
  await runtime.suggest({ sessionId: 's1', draftText: '我想写程序' });
  await runtime.suggest({ sessionId: 's1', draftText: '我想写程序' });
  assert.equal(calls.index, 1);
  runtime.invalidateIndex();
  await runtime.suggest({ sessionId: 's1', draftText: '我想写程序' });
  assert.equal(calls.index, 2);
});

test('suggest: persists verified index and native tools snapshot atomically when enabled', async (t) => {
  const overrides = { config: { persistIndex: true }, nativeToolsProvider: () => [{ name: 'read', description: 'Read a file', parameters: { type: 'object', properties: {} }, execute: () => 'never' }] };
  const { runtime, tmp } = makeRuntime(t, overrides);
  await runtime.suggest({ sessionId: 'sess-persist', draftText: '我想写程序' });
  const dataDir = path.join(tmp, '.dsh', 'teleprompter');
  assert.equal(fs.existsSync(path.join(dataDir, 'index.json')), true);
  assert.equal(fs.existsSync(path.join(dataDir, 'native-tools.json')), true);
  const snapshot = JSON.parse(fs.readFileSync(path.join(dataDir, 'native-tools.json'), 'utf8'));
  assert.equal(snapshot.length, 1);
  assert.equal(snapshot[0].name, 'read');
  assert.equal(Object.hasOwn(snapshot[0], 'execute'), false);
  const leftovers = fs.readdirSync(dataDir).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftovers, []);
});

test('suggest: validates payload and maps provider failures to safe errors', async (t) => {
  const { runtime } = makeRuntime(t);
  await assert.rejects(() => runtime.suggest(null), (err) => err.code === 'bad-request');
  await assert.rejects(() => runtime.suggest({ sessionId: '' }), (err) => err.code === 'bad-request');
  await assert.rejects(() => runtime.suggest({ sessionId: 's', draftText: 42 }), (err) => err.code === 'bad-request');

  const { runtime: broken } = makeRuntime(t, {
    sessionContextProvider: async () => { throw new Error('query failed token=SECRET_CTX_TOKEN'); },
  });
  await assert.rejects(
    () => broken.suggest({ sessionId: 'sess-break', draftText: 'hi' }),
    (err) => err.code === 'context-failed' && !String(err.message).includes('SECRET_CTX_TOKEN'),
  );
});

test('recordEvent: accepts suggestion events, rejects unknown events and never stores draft text', async (t) => {
  const { runtime, tmp } = makeRuntime(t);
  const result = await runtime.recordEvent({
    sessionId: 'sess-1',
    event: {
      type: 'suggestions_shown',
      suggestionIds: ['skill:a', 'command:compact'],
      suggestionKinds: ['skill', 'command'],
      trigger: 'new-request',
      suggestedCount: 2,
      turnCount: 1,
      longContext: false,
      draftText: 'SECRET DRAFT TEXT',
    },
  });
  assert.deepEqual(result, { recorded: true });
  await runtime.recordEvent({
    sessionId: 'sess-1',
    event: { type: 'suggestion_filled', suggestionId: 'skill:a', kind: 'skill', trigger: 'new-request', length: 12, text: 'SECRET TEXT' },
  });
  await assert.rejects(
    () => runtime.recordEvent({ sessionId: 'sess-1', event: { type: 'draft_adopted' } }),
    (err) => err.code === 'bad-request',
  );
  const logText = fs.readFileSync(path.join(tmp, '.dsh', 'teleprompter', 'events.jsonl'), 'utf8');
  assert.ok(logText.includes('suggestions_shown'));
  assert.ok(logText.includes('suggestion_filled'));
  assert.equal(logText.includes('SECRET DRAFT TEXT'), false);
  assert.equal(logText.includes('SECRET TEXT'), false);
  assert.equal(logText.includes('draftText'), false);
  assert.deepEqual(JSON.parse(logText.split('\n')[0]).suggestionIds, ['skill:a', 'command:compact']);
});

test('collectEvents=false: event log is disabled and does not create files', async (t) => {
  const { runtime, tmp } = makeRuntime(t, { config: { collectEvents: false } });
  const eventLog = createEventLog({
    dataDir: path.join(tmp, '.dsh', 'teleprompter'),
    enabled: false,
    storeText: false,
    now: () => FIXED_NOW,
  });
  assert.equal(eventLog.enabled, false);
  assert.equal(eventLog.append({ type: 'suggestions_shown' }).written, false);
  assert.equal(fs.existsSync(path.join(tmp, '.dsh', 'teleprompter')), false);
  // Suggest is read-only regardless of logging.
  await runtime.suggest({ sessionId: 'sess-1', draftText: '我想写程序' });
  assert.equal(fs.existsSync(path.join(tmp, '.dsh', 'teleprompter')), false);
});

test('createTeleprompterRpcHandler: owner-only suggest/event/status, unknown endpoints and sanitized errors', async (t) => {
  const { runtime } = makeRuntime(t);
  const handler = createTeleprompterRpcHandler(runtime);
  const forbidden = await handler('suggest', { sessionId: 's' }, undefined, { principal: { kind: 'guest' } });
  assert.equal(forbidden.ok, false);
  assert.equal(forbidden.error.code, 'forbidden');
  const ok = await handler('suggest', { sessionId: 'sess-1', draftText: '我想写程序' }, undefined, { principal: { kind: 'owner' } });
  assert.equal(ok.ok, true);
  assert.equal(ok.value.suggestions[0].name, 'in-your-own-words');
  const event = await handler('event', { sessionId: 'sess-1', event: { type: 'suggestion_copied', suggestionId: 'skill:a' } }, undefined, { principal: { kind: 'owner' } });
  assert.equal(event.ok, true);
  const status = await handler('status', {}, undefined, { principal: { kind: 'owner' } });
  assert.equal(status.value.version, '0.2.0');
  const unknown = await handler('generate', {}, undefined, { principal: { kind: 'owner' } });
  assert.equal(unknown.error.code, 'unknown-endpoint');
  const handler2 = createTeleprompterRpcHandler({ suggest: async () => { throw new Error('boom Bearer SECRET_RPC_TOKEN'); } });
  const error = await handler2('suggest', {}, undefined, { principal: { kind: 'owner' } });
  assert.equal(error.ok, false);
  assert.equal(error.error.code, 'internal');
  assert.equal(error.error.message.includes('SECRET_RPC_TOKEN'), false);
});
