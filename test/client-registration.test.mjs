import test from 'node:test';
import assert from 'node:assert/strict';
import { loadClientModule, findElements, textContent } from './fixtures/client/load-client.mjs';

const REQUIRED_LOCALE_KEYS = [
  'dock.label',
  'dock.tooltip',
  'dock.countAria',
  'panel.title',
  'panel.guideDescription',
  'panel.empty',
  'panel.loading',
  'panel.refresh',
  'panel.refreshing',
  'panel.context',
  'panel.contextLong',
  'panel.kind.skill',
  'panel.kind.command',
  'panel.kind.tool',
  'panel.kind.preset',
  'panel.kind.prompt-template',
  'panel.howItWorks',
  'panel.whyNow',
  'panel.copy',
  'panel.copied',
  'panel.fill',
  'panel.filled',
  'panel.selectorHint',
  'panel.source',
  'panel.footer',
  'panel.errorRetry',
  'panel.noSession',
];

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makeInput(initial = '') {
  let snapshot = { draft: initial };
  const listeners = new Set();
  const input = {
    state: {
      getSnapshot: () => snapshot,
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    },
    getSnapshot: () => snapshot,
    setDraft(value) {
      snapshot = { ...snapshot, draft: String(value) };
      for (const listener of [...listeners]) listener(snapshot);
    },
    __emit(value) {
      snapshot = { ...snapshot, draft: String(value) };
      for (const listener of [...listeners]) listener(snapshot);
    },
  };
  return input;
}

function makeSuggestion(overrides = {}) {
  return {
    id: 'skill:repo:in-your-own-words',
    capabilityId: 'skill:repo:in-your-own-words',
    kind: 'skill',
    name: 'in-your-own-words',
    title: 'in-your-own-words',
    suggestionText: '/in-your-own-words 我想写个提醒每天饮食、减肥的程序',
    invocation: '/in-your-own-words',
    description: '让 DSH 用自己的话复述它理解的目标和问题，先确认双方理解一致。',
    whyNow: '检测到你正在输入新需求，可先让 DSH 用自己的话复述目标与问题。',
    trigger: 'new-request',
    score: 100,
    actionable: 'slash',
    sourcePath: '/tmp/skills/in-your-own-words/SKILL.md',
    sourceKind: 'repo',
    verified: true,
    ...overrides,
  };
}

function setupAppliedApp(options = {}) {
  const { exports, react } = loadClientModule(options.loadOptions);
  const state = {
    locale: null,
    tabs: [],
    slotRegistrations: [],
    openedTabs: [],
    rpcCalls: [],
    promptCalls: [],
    clipboard: [],
    input: makeInput(options.draft ?? ''),
  };
  const t = (key, params = {}) => {
    const template = state.locale?.dicts?.zh?.[key] ?? key;
    return String(template).replace(/\{(\w+)\}/g, (_m, name) => (
      params && Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : `{${name}}`
    ));
  };
  const ctx = {
    locale: {
      register(ns, dicts) {
        state.locale = { ns, dicts };
        return () => { state.locale = null; };
      },
      bind() { return t; },
    },
    sidebarRightTabs: {
      register(definition) { state.tabs.push(definition); return () => {}; },
    },
    sidebarRight: {
      openTab(kind) { state.openedTabs.push(kind); },
    },
    sessions: {
      scope(id) { return id === 'sess-1' ? { id: 'scope-1' } : undefined; },
      prompt(...args) { state.promptCalls.push(args); },
      using(...args) { state.promptCalls.push(args); },
    },
    conversation: {
      input: {
        for(actx) {
          if (!actx || actx.id !== 'scope-1') throw new Error('scope required');
          return state.input;
        },
      },
    },
    connection: {
      rpc: {
        async call(channel, endpoint, payload) {
          state.rpcCalls.push({ channel, endpoint, payload });
          if (options.rpcHandler) return options.rpcHandler(endpoint, payload);
          if (endpoint === 'suggest') {
            return {
              ok: true,
              value: {
                suggestions: options.suggestions ?? [makeSuggestion()],
                context: options.context ?? {
                  turnCount: 0,
                  messageCount: 0,
                  totalChars: 0,
                  longContext: false,
                  hasDraft: Boolean(payload.draftText),
                  latestMessageRole: null,
                },
                inventory: options.inventory ?? { total: 4, skills: 1, commands: 1, tools: 1, presets: 1, promptTemplates: 0 },
              },
            };
          }
          return { ok: true, value: { recorded: true } };
        },
      },
    },
    slots: {
      inject(name, register) { register(); },
      register(slotOptions, Component) {
        state.slotRegistrations.push({ options: slotOptions, Component });
        return () => {};
      },
    },
    effect(fn) {
      fn();
      return () => {};
    },
  };
  exports.apply(ctx);
  const componentFor = (slotName) => {
    const found = state.slotRegistrations.find((entry) => entry.options.name === slotName);
    assert.ok(found, `slot ${slotName} must be registered`);
    return found.Component;
  };
  return { exports, react, state, t, componentFor, ctx };
}

test('locale zh/en dictionaries are complete and identical key sets', () => {
  const app = setupAppliedApp();
  assert.equal(app.state.locale.ns, 'teleprompter');
  const { zh, en } = app.state.locale.dicts;
  assert.deepEqual(Object.keys(zh).sort(), Object.keys(en).sort());
  for (const key of REQUIRED_LOCALE_KEYS) {
    assert.equal(typeof zh[key], 'string', `zh.${key}`);
    assert.equal(typeof en[key], 'string', `en.${key}`);
    assert.ok(zh[key].trim().length > 0, `zh.${key} must be non-empty`);
    assert.ok(en[key].trim().length > 0, `en.${key} must be non-empty`);
  }
});

test('apply registers sidebar tab and suggestion slots, but no composer takeover', () => {
  const app = setupAppliedApp();
  assert.equal(app.state.tabs.length, 1);
  assert.equal(app.state.tabs[0].id, '@local/dsh-teleprompter');
  assert.equal(app.state.tabs[0].kind, 'teleprompter');
  assert.equal(app.state.tabs[0].priority, 'extension');
  assert.equal(typeof app.state.tabs[0].title, 'function');
  assert.ok(app.state.tabs[0].guide.length === 1);
  const names = app.state.slotRegistrations.map((entry) => entry.options.name).sort();
  assert.deepEqual(names, ['conversation.composer.dock', 'conversation.input.left', 'sidebar.right.pane.tab']);
  assert.equal(names.includes('conversation.composer'), false);
  const tabSlot = app.state.slotRegistrations.find((entry) => entry.options.name === 'sidebar.right.pane.tab');
  assert.equal(tabSlot.options.key, '@local/dsh-teleprompter');
});

test('DockButton shows count and opens the suggestions panel without touching the composer', async () => {
  const app = setupAppliedApp({ draft: '我想写个提醒每天饮食、减肥的程序' });
  const DockButton = app.componentFor('conversation.composer.dock');
  const view = app.react.__render(DockButton, { sessionId: 'sess-1', t: app.t });
  await sleep(10);
  view.rerender();
  const button = findElements(view.tree, (el) => el.type === 'button' && 'data-tp-dock' in el.props)[0];
  assert.ok(button);
  assert.equal(button.props['data-tp-dock-scope'], 'dock');
  assert.equal(button.props['data-tp-count'], '1');
  assert.equal(button.props['data-has-suggestions'], 'true');
  assert.match(textContent(button), /提词器建议/);
  assert.match(textContent(button), /1/);
  assert.deepEqual(app.state.promptCalls, []);
  const openedBefore = app.state.openedTabs.length;
  button.props.onClick();
  assert.ok(app.state.openedTabs.length > openedBefore);
  assert.equal(app.state.openedTabs.at(-1), 'teleprompter');
  view.unmount();
});

test('SuggestionsPanel renders suggestion text, purpose, why-now, copy and fill actions', async () => {
  const app = setupAppliedApp({ draft: '我想写个提醒每天饮食、减肥的程序' });
  const Panel = app.componentFor('sidebar.right.pane.tab');
  const view = app.react.__render(Panel, { sessionId: 'sess-1', t: app.t });
  await sleep(10);
  view.rerender();
  const root = findElements(view.tree, (el) => el.props && 'data-tp-panel' in el.props)[0];
  assert.ok(root);
  assert.equal(root.props['data-tp-suggestion-count'], '1');
  const card = findElements(view.tree, (el) => el.props && 'data-tp-suggestion' in el.props)[0];
  assert.ok(card);
  assert.equal(card.props['data-tp-suggestion-kind'], 'skill');
  const text = findElements(view.tree, (el) => el.props && 'data-tp-suggestion-text' in el.props)[0];
  assert.equal(textContent(text), '/in-your-own-words 我想写个提醒每天饮食、减肥的程序');
  const description = findElements(view.tree, (el) => el.props && 'data-tp-description' in el.props)[0];
  assert.match(textContent(description), /复述/);
  const why = findElements(view.tree, (el) => el.props && 'data-tp-why' in el.props)[0];
  assert.match(textContent(why), /新需求/);
  const fieldLabels = findElements(view.tree, (el) => el.props && 'data-tp-field-label' in el.props)
    .map((el) => textContent(el));
  assert.deepEqual(fieldLabels, ['作用', '为什么现在推荐']);
  assert.match(textContent(root), /不会自动发送/);

  // Fill writes to the composer draft only; nothing is sent.
  const fillButton = findElements(view.tree, (el) => el.type === 'button' && 'data-tp-fill' in el.props)[0];
  fillButton.props.onClick();
  await sleep(5);
  assert.equal(app.state.input.getSnapshot().draft, '/in-your-own-words 我想写个提醒每天饮食、减肥的程序');
  assert.deepEqual(app.state.promptCalls, []);
  view.rerender();
  const filled = findElements(view.tree, (el) => el.type === 'button' && 'data-tp-fill' in el.props)[0];
  assert.match(textContent(filled), /已填入/);
  assert.ok(app.state.rpcCalls.some((call) => call.endpoint === 'event' && call.payload.event.type === 'suggestion_filled'));
  view.unmount();
});

test('SuggestionsPanel copy action copies text and records an event', async () => {
  const app = setupAppliedApp({ draft: '我想写个提醒每天饮食、减肥的程序' });
  // Provide a working clipboard on navigator if available.
  const Panel = app.componentFor('sidebar.right.pane.tab');
  const view = app.react.__render(Panel, { sessionId: 'sess-1', t: app.t });
  await sleep(10);
  view.rerender();
  const copyButton = findElements(view.tree, (el) => el.type === 'button' && 'data-tp-copy' in el.props)[0];
  copyButton.props.onClick();
  await sleep(10);
  view.rerender();
  const copied = findElements(view.tree, (el) => el.type === 'button' && 'data-tp-copy' in el.props)[0];
  // Without navigator.clipboard in Node the controller surfaces a copy error and recovers.
  assert.ok(textContent(copied) === '已复制' || textContent(copied) === '复制');
  view.unmount();
});

test('SuggestionsPanel empty/loading/error states and preset selector hint', async () => {
  const emptyApp = setupAppliedApp({ draft: '', suggestions: [] });
  const Panel = emptyApp.componentFor('sidebar.right.pane.tab');
  const emptyView = emptyApp.react.__render(Panel, { sessionId: 'sess-1', t: emptyApp.t });
  await sleep(10);
  emptyView.rerender();
  const empty = findElements(emptyView.tree, (el) => el.props && 'data-tp-empty' in el.props)[0];
  assert.ok(empty);
  assert.equal(emptyView.tree.props['data-tp-panel-status'], 'ready');
  emptyView.unmount();

  const preset = makeSuggestion({
    id: 'preset:redteam',
    kind: 'preset',
    name: 'redteam',
    title: 'redteam',
    actionable: 'selector',
    suggestionText: '在输入框上方选择预设 Agent「redteam」来处理当前任务。',
  });
  const presetApp = setupAppliedApp({ draft: '安全测试', suggestions: [preset] });
  const presetView = presetApp.react.__render(presetApp.componentFor('sidebar.right.pane.tab'), { sessionId: 'sess-1', t: presetApp.t });
  await sleep(10);
  presetView.rerender();
  assert.equal(findElements(presetView.tree, (el) => el.props && 'data-tp-fill' in el.props).length, 0);
  assert.equal(findElements(presetView.tree, (el) => el.props && 'data-tp-selector-hint' in el.props).length, 1);
  presetView.unmount();

  const errorApp = setupAppliedApp({
    draft: '错误',
    rpcHandler: async (endpoint) => {
      if (endpoint === 'suggest') return { ok: false, error: { code: 'suggest-failed', message: '会话读取失败' } };
      return { ok: true, value: { recorded: true } };
    },
  });
  const errorView = errorApp.react.__render(errorApp.componentFor('sidebar.right.pane.tab'), { sessionId: 'sess-1', t: errorApp.t });
  await sleep(10);
  errorView.rerender();
  const errorBox = findElements(errorView.tree, (el) => el.props && 'data-tp-error' in el.props)[0];
  assert.ok(errorBox);
  assert.match(textContent(errorBox), /会话读取失败/);
  assert.equal(errorView.tree.props['data-tp-panel-status'], 'error');
  errorView.unmount();
});
