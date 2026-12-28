import test from 'node:test';
import assert from 'node:assert/strict';
import { loadClientModule } from './fixtures/client/load-client.mjs';

function getTestExports() {
  const { exports } = loadClientModule();
  assert.equal(typeof exports.__test, 'object');
  return exports.__test;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeFakeInput(initial = '') {
  let snapshot = { draft: initial };
  const listeners = new Set();
  const state = {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  const input = {
    state,
    getSnapshot: () => snapshot,
    setDraft(value) {
      snapshot = { ...snapshot, draft: String(value) };
      for (const listener of [...listeners]) listener(snapshot);
    },
    __setDraftFromUser(value) {
      snapshot = { ...snapshot, draft: String(value) };
      for (const listener of [...listeners]) listener(snapshot);
    },
    __listenerCount: () => listeners.size,
  };
  return input;
}

function makeSuggestion(overrides = {}) {
  return {
    id: 'skill:repo:in-your-own-words',
    capabilityId: 'skill:repo:in-your-own-words',
    kind: 'skill',
    slashName: 'in-your-own-words',
    name: 'in-your-own-words',
    title: 'in-your-own-words',
    suggestionText: '/in-your-own-words 我想写个提醒每天饮食、减肥的程序',
    invocation: '/in-your-own-words',
    description: '让 DSH 用自己的话复述它理解的目标和问题，先确认双方理解一致。',
    rawDescription: 'Restate in your own words...',
    whyNow: '检测到你正在输入新需求，可先让 DSH 用自己的话复述目标与问题。',
    trigger: 'new-request',
    score: 100,
    confidence: 'high',
    actionable: 'slash',
    sourcePath: '/tmp/skills/in-your-own-words/SKILL.md',
    sourceKind: 'repo',
    verified: true,
    ...overrides,
  };
}

function makeController(overrides = {}) {
  const { createSuggestionController } = getTestExports();
  const input = overrides.input || makeFakeInput('');
  const logs = [];
  const calls = { suggest: [], openPanel: 0, clipboard: [] };
  const api = overrides.api || {
    async suggest(payload) {
      calls.suggest.push(payload);
      return {
        suggestions: [makeSuggestion()],
        context: { turnCount: 0, messageCount: 0, totalChars: 0, longContext: false, hasDraft: Boolean(payload.draftText), latestMessageRole: null },
        inventory: { total: 5, skills: 1, commands: 1, tools: 1, presets: 1, promptTemplates: 1 },
      };
    },
  };
  const controller = createSuggestionController({
    sessionId: 'sess-1',
    api,
    getInput: () => input,
    openPanel: () => { calls.openPanel += 1; },
    writeClipboard: overrides.writeClipboard || (async (text) => { calls.clipboard.push(text); }),
    log: (event) => logs.push(event),
    pollIntervalMs: overrides.pollIntervalMs ?? 0,
    debounceMs: overrides.debounceMs ?? 0,
  });
  return { controller, input, logs, calls, api };
}

test('client module loads through __ModuleLoader__ and exports inject/apply/__test', () => {
  const { definition, exports, requireCalls } = loadClientModule();
  assert.equal(definition.id, '@local/dsh-teleprompter');
  assert.equal(typeof definition.factory, 'function');
  assert.ok(Array.isArray(exports.inject));
  assert.equal(typeof exports.apply, 'function');
  assert.deepEqual(requireCalls, ['react'], 'only react may be required');
});

test('createSuggestionController.refresh: exposes suggestions/context/inventory and auto-opens the sidebar', async () => {
  const { controller, logs, calls, input } = makeController();
  input.__setDraftFromUser('我想写个提醒每天饮食、减肥的程序');
  const result = await controller.refresh({ reason: 'manual' });
  assert.equal(result.suggestions.length, 1);
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.status, 'ready');
  assert.equal(snapshot.suggestions[0].suggestionText, '/in-your-own-words 我想写个提醒每天饮食、减肥的程序');
  assert.equal(snapshot.context.hasDraft, true);
  assert.equal(snapshot.inventory.total, 5);
  assert.equal(calls.suggest[0].draftText, '我想写个提醒每天饮食、减肥的程序');
  assert.equal(calls.openPanel, 1);
  assert.equal(logs.filter((e) => e.type === 'suggestions_shown').length, 1);
  assert.deepEqual(logs[0].suggestionIds, ['skill:repo:in-your-own-words']);
  assert.equal(JSON.stringify(logs).includes('我想写个提醒'), false, 'event log must not include draft text');

  // Same suggestion on refresh must not log suggestions_shown again.
  await controller.refresh({ reason: 'poll' });
  assert.equal(logs.filter((e) => e.type === 'suggestions_shown').length, 1);
  assert.equal(calls.openPanel, 1);
  controller.dispose();
});

test('createSuggestionController: long context triggers auto-open once and logs longContext', async () => {
  const suggestion = makeSuggestion({ id: 'command:compact', kind: 'command', name: 'compact', suggestionText: '/compact', trigger: 'long-context', whyNow: '上下文较长' });
  const { controller, logs, calls, input } = makeController({
    api: {
      async suggest() {
        return {
          suggestions: [suggestion],
          context: { turnCount: 4, messageCount: 8, totalChars: 1000, longContext: true, hasDraft: false, latestMessageRole: 'assistant' },
          inventory: { total: 3 },
        };
      },
    },
  });
  input.__setDraftFromUser('继续');
  await controller.refresh();
  assert.equal(calls.openPanel, 1);
  assert.equal(logs.at(-1).longContext, true);
  assert.equal(logs.at(-1).trigger, 'long-context');
  controller.dispose();
});

test('createSuggestionController.copy: copies suggestion text, records event, handles failure', async () => {
  const { controller, logs, calls, input } = makeController();
  input.__setDraftFromUser('我想写程序');
  await controller.refresh();
  const ok = await controller.copy('skill:repo:in-your-own-words');
  assert.equal(ok.ok, true);
  assert.deepEqual(calls.clipboard, ['/in-your-own-words 我想写个提醒每天饮食、减肥的程序']);
  assert.equal(controller.getSnapshot().copiedId, 'skill:repo:in-your-own-words');
  const copiedEvent = logs.find((e) => e.type === 'suggestion_copied');
  assert.ok(copiedEvent);
  assert.equal(copiedEvent.suggestionId, 'skill:repo:in-your-own-words');
  assert.equal(copiedEvent.kind, 'skill');
  assert.equal(copiedEvent.trigger, 'new-request');
  assert.equal(JSON.stringify(copiedEvent).includes('我想写个提醒'), false);

  const failing = makeController({ writeClipboard: async () => { throw new Error('denied'); } });
  failing.input.__setDraftFromUser('我想写程序');
  await failing.controller.refresh();
  const failed = await failing.controller.copy('skill:repo:in-your-own-words');
  assert.equal(failed.ok, false);
  assert.ok(failing.controller.getSnapshot().error);
  assert.equal(failing.logs.some((e) => e.type === 'suggestion_copied'), false);
  controller.dispose();
  failing.controller.dispose();
});

test('createSuggestionController.fill: writes only into the composer draft, records event and never sends', async () => {
  const { controller, logs, input } = makeController();
  input.__setDraftFromUser('我想写程序');
  await controller.refresh();
  const result = controller.fill('skill:repo:in-your-own-words');
  assert.equal(result.ok, true);
  assert.equal(input.getSnapshot().draft, '/in-your-own-words 我想写个提醒每天饮食、减肥的程序');
  assert.equal(controller.getSnapshot().filledId, 'skill:repo:in-your-own-words');
  const filled = logs.find((e) => e.type === 'suggestion_filled');
  assert.ok(filled);
  assert.equal(filled.suggestionId, 'skill:repo:in-your-own-words');
  assert.equal(filled.length, '/in-your-own-words 我想写个提醒每天饮食、减肥的程序'.length);

  const selector = makeController({
    api: { async suggest() { return { suggestions: [makeSuggestion({ id: 'preset:redteam', kind: 'preset', actionable: 'selector', suggestionText: '在输入框上方选择预设 Agent「redteam」' })], context: { hasDraft: true }, inventory: {} }; } },
  });
  selector.input.__setDraftFromUser('红队测试');
  await selector.controller.refresh();
  const refused = selector.controller.fill('preset:redteam');
  assert.equal(refused.ok, false);
  assert.equal(refused.reason, 'selector');
  assert.equal(selector.input.getSnapshot().draft, '红队测试');
  controller.dispose();
  selector.controller.dispose();
});

test('createSuggestionController.fill: missing input surfaces an error without throwing', async () => {
  const { createSuggestionController } = getTestExports();
  const controller = createSuggestionController({
    sessionId: 'sess-no-input',
    api: { async suggest() { return { suggestions: [makeSuggestion()], context: { hasDraft: true }, inventory: {} }; } },
    getInput: () => undefined,
    pollIntervalMs: 0,
  });
  await controller.refresh();
  const result = controller.fill('skill:repo:in-your-own-words');
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'input-unavailable');
  assert.ok(controller.getSnapshot().error);
  controller.dispose();
});

test('createSuggestionController: subscribes to draft changes, debounces refresh and cleans up on unmount', async () => {
  const { controller, calls, input, logs } = makeController({ debounceMs: 0 });
  const unsubscribe = controller.subscribe(() => {});
  // start() triggers an immediate refresh
  await sleep(5);
  assert.ok(calls.suggest.length >= 1);
  input.__setDraftFromUser('帮我写个程序');
  await sleep(15);
  assert.ok(calls.suggest.some((payload) => payload.draftText === '帮我写个程序'));
  assert.ok(logs.some((e) => e.type === 'suggestions_shown'));
  unsubscribe();
  assert.equal(input.__listenerCount(), 0);
  const before = calls.suggest.length;
  input.__setDraftFromUser('不会再触发');
  await sleep(15);
  assert.equal(calls.suggest.length, before);
  controller.dispose();
});

test('createSuggestionController: refresh failure surfaces error and retains previous suggestions', async () => {
  let shouldFail = false;
  const { controller, input } = makeController({
    api: {
      async suggest() {
        if (shouldFail) throw new Error('RPC unavailable');
        return { suggestions: [makeSuggestion()], context: { hasDraft: true }, inventory: { total: 1 } };
      },
    },
  });
  input.__setDraftFromUser('我想写程序');
  await controller.refresh();
  assert.equal(controller.getSnapshot().suggestions.length, 1);
  shouldFail = true;
  await controller.refresh();
  const snapshot = controller.getSnapshot();
  assert.equal(snapshot.suggestions.length, 1);
  assert.equal(snapshot.error, 'RPC unavailable');
  assert.equal(snapshot.status, 'ready');
  controller.dispose();
});

test('createSuggestionController: dispose ignores a late response', async () => {
  let resolveSuggest;
  const { controller, input } = makeController({
    api: { suggest: () => new Promise((resolve) => { resolveSuggest = resolve; }) },
  });
  input.__setDraftFromUser('我想写程序');
  const pending = controller.refresh();
  controller.dispose();
  resolveSuggest({ suggestions: [makeSuggestion()], context: { hasDraft: true }, inventory: {} });
  await pending;
  assert.notEqual(controller.getSnapshot().status, 'ready');
});

test('createSessionManager: calls /teleprompter RPC endpoints, wires input/panel/clipboard and never calls session.prompt', async () => {
  const { createSessionManager } = getTestExports();
  const rpcCalls = [];
  const input = makeFakeInput('我想写程序');
  const openTabCalls = [];
  const promptCalls = [];
  const scope = { id: 'actx' };
  const ctx = {
    sessions: {
      scope: (id) => (id === 'sess-1' ? scope : undefined),
      prompt: (...args) => { promptCalls.push(args); },
      using: (...args) => { promptCalls.push(args); },
    },
    conversation: {
      input: {
        for(actx) {
          if (actx !== scope) throw new Error('missing scope');
          return input;
        },
      },
    },
    sidebarRight: { openTab(kind) { openTabCalls.push(kind); } },
    connection: {
      rpc: {
        async call(channel, endpoint, payload) {
          rpcCalls.push({ channel, endpoint, payload });
          if (endpoint === 'suggest') {
            return {
              ok: true,
              value: {
                suggestions: [makeSuggestion()],
                context: { turnCount: 0, messageCount: 0, totalChars: 0, longContext: false, hasDraft: true, latestMessageRole: null },
                inventory: { total: 2 },
              },
            };
          }
          return { ok: true, value: { recorded: true } };
        },
      },
    },
  };
  let copiedText = '';
  const manager = createSessionManager(ctx, {
    writeClipboard: async (text) => { copiedText = text; },
    pollIntervalMs: 0,
    debounceMs: 0,
  });
  const controller = manager.get('sess-1');
  assert.equal(manager.get('sess-1'), controller);
  await controller.refresh();
  const suggestCall = rpcCalls.find((call) => call.endpoint === 'suggest');
  assert.equal(suggestCall.channel, '/teleprompter');
  assert.equal(suggestCall.payload.sessionId, 'sess-1');
  assert.equal(suggestCall.payload.draftText, '我想写程序');
  assert.equal(controller.getSnapshot().suggestions.length, 1);
  assert.deepEqual(openTabCalls, ['teleprompter']);
  const copied = await controller.copy('skill:repo:in-your-own-words');
  assert.equal(copied.ok, true);
  assert.equal(copiedText, '/in-your-own-words 我想写个提醒每天饮食、减肥的程序');
  await sleep(5);
  assert.ok(rpcCalls.some((call) => call.endpoint === 'event' && call.payload.event.type === 'suggestion_copied'));
  const filled = controller.fill('skill:repo:in-your-own-words');
  assert.equal(filled.ok, true);
  assert.equal(input.getSnapshot().draft, '/in-your-own-words 我想写个提醒每天饮食、减肥的程序');
  assert.deepEqual(promptCalls, [], 'the client must never call session.prompt or sessions.using');
  manager.dispose();
  assert.equal(manager.peek('sess-1'), undefined);
});
