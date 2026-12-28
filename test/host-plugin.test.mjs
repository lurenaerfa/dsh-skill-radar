import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../bundle/index.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOST_FIXTURE = path.join(TEST_DIR, 'fixtures', 'host', 'mini-home');

function makeTmpDir(t, prefix = 'dsh-tp-host-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function hostFixtureConfig(dataDir, overrides = {}) {
  return {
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
    collectEvents: true,
    observeSessionEvents: true,
    ...overrides,
  };
}

function createFakeCtx({ tools = [] } = {}) {
  const state = {
    cleanups: [],
    cleanupLabels: [],
    listeners: new Map(),
    channels: new Map(),
    injections: [],
    calls: {
      toolsGetAll: 0,
      toolsExecute: 0,
      toolsCall: 0,
      sessionsGet: 0,
      sessionsPrompt: 0,
      agentFollowup: 0,
      sessionControllerPrompt: 0,
      llmStream: 0,
    },
    warnings: [],
    logLines: [],
  };

  const logger = {
    info: (...args) => state.logLines.push(['info', ...args]),
    warn: (...args) => {
      state.warnings.push(args);
      state.logLines.push(['warn', ...args]);
    },
    error: (...args) => state.logLines.push(['error', ...args]),
  };

  const llmService = {
    stream() {
      state.calls.llmStream += 1;
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: '{}' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      })();
    },
  };

  const toolsService = {
    getAll() {
      state.calls.toolsGetAll += 1;
      return tools;
    },
    execute() {
      state.calls.toolsExecute += 1;
      throw new Error('tools.execute must not be called');
    },
    call() {
      state.calls.toolsCall += 1;
      throw new Error('tools.call must not be called');
    },
  };

  const sessionsService = {
    get(sessionId) {
      state.calls.sessionsGet += 1;
      return { id: sessionId, seq: 7 };
    },
    prompt() {
      state.calls.sessionsPrompt += 1;
      throw new Error('sessions.prompt must not be called');
    },
    send() {
      state.calls.sessionsPrompt += 1;
      throw new Error('sessions.send must not be called');
    },
  };

  const sessionController = {
    prompt() {
      state.calls.sessionControllerPrompt += 1;
      throw new Error('sessionController.prompt must not be called');
    },
  };

  const agent = {
    followup() {
      state.calls.agentFollowup += 1;
      throw new Error('agent.followup must not be called');
    },
    run() {
      state.calls.agentFollowup += 1;
      throw new Error('agent.run must not be called');
    },
  };

  const agentDefaultModel = {
    currentSelection() {
      return { provider: 'fake-provider', model: 'fake-model' };
    },
  };

  const registerEffect = (fn, label) => {
    if (typeof fn !== 'function') throw new TypeError('effect expects a function');
    const cleanup = fn();
    const normalized = typeof cleanup === 'function' ? cleanup : null;
    state.cleanups.push({ label: label ?? null, cleanup: normalized });
    state.cleanupLabels.push(label ?? null);
    return normalized ?? (() => {});
  };

  const services = {
    logger,
    tools: toolsService,
    sessions: sessionsService,
    llm: llmService,
    agentDefaultModel,
    sessionController,
    agent,
  };

  const ctx = {
    logger,
    tools: toolsService,
    sessions: sessionsService,
    llm: llmService,
    agentDefaultModel,
    sessionController,
    agent,
    get(key) {
      return services[key];
    },
    effect(fn, label) {
      return registerEffect(fn, label);
    },
    on(event, listener) {
      if (!state.listeners.has(event)) state.listeners.set(event, []);
      const list = state.listeners.get(event);
      list.push(listener);
      const disposer = () => {
        const index = list.indexOf(listener);
        if (index >= 0) list.splice(index, 1);
      };
      return disposer;
    },
    inject(names, callback) {
      const scope = makeScope(names);
      state.injections.push({ names: [...names], scope });
      const result = callback(scope);
      return typeof result === 'function' ? result : () => {};
    },
  };

  function makeScope(names) {
    const connection = {
      rpc: {
        handle(channel, handler) {
          state.channels.set(channel, handler);
          return () => {
            if (state.channels.get(channel) === handler) state.channels.delete(channel);
          };
        },
      },
    };
    const webServer = {};
    return {
      effect(fn, label) {
        return registerEffect(fn, label);
      },
      on(event, listener) {
        return ctx.on(event, listener);
      },
      get(key) {
        const map = {
          llm: llmService,
          agentDefaultModel,
          tools: toolsService,
          sessions: sessionsService,
          connection,
          webServer,
          logger,
          sessionController,
          agent,
        };
        return map[key];
      },
      llm: names.includes('llm') ? llmService : undefined,
      agentDefaultModel: names.includes('agentDefaultModel') ? agentDefaultModel : undefined,
      tools: names.includes('tools') ? toolsService : undefined,
      sessions: names.includes('sessions') ? sessionsService : undefined,
      connection: names.includes('connection') ? connection : undefined,
      webServer: names.includes('webServer') ? webServer : undefined,
      logger,
      sessionController,
      agent,
    };
  }

  return {
    ctx,
    state,
    logger,
    services,
    toolsService,
    sessionsService,
    llmService,
    agentDefaultModel,
    sessionController,
    agent,
  };
}

function runAllCleanups(state) {
  for (const entry of state.cleanups) {
    if (entry.cleanup) assert.doesNotThrow(() => entry.cleanup());
  }
}

test('apply: registers the /teleprompter channel, session observer, and cleanups with zero side effects', (t) => {
  const tmp = makeTmpDir(t);
  const fake = createFakeCtx({ tools: [] });
  apply(fake.ctx, hostFixtureConfig(path.join(tmp, 'teleprompter')));

  assert.equal(fake.state.channels.has('/teleprompter'), true);
  assert.equal(typeof fake.state.channels.get('/teleprompter'), 'function');
  assert.equal((fake.state.listeners.get('session/event') ?? []).length, 1);
  assert.ok(fake.state.cleanups.length >= 2);
  assert.ok(fake.state.cleanupLabels.includes('teleprompter: runtime'));
  assert.ok(fake.state.cleanupLabels.includes('teleprompter: session observer'));
  assert.ok(fake.state.cleanupLabels.some((label) => typeof label === 'string' && label.includes('rpc channel')));
  assert.ok(fake.state.injections.some((entry) => entry.names.join(',') === 'connection,webServer'));
  assert.ok(fake.state.injections.some((entry) => entry.names.join(',') === 'tools'));
  assert.ok(fake.state.injections.some((entry) => entry.names.join(',') === 'sessions'));
  assert.ok(fake.state.injections.some((entry) => entry.names.join(',') === 'llm,agentDefaultModel'));

  assert.equal(fake.state.calls.toolsExecute, 0);
  assert.equal(fake.state.calls.toolsGetAll, 0);
  assert.equal(fake.state.calls.toolsCall, 0);
  assert.equal(fake.state.calls.sessionsPrompt, 0);
  assert.equal(fake.state.calls.agentFollowup, 0);
  assert.equal(fake.state.calls.sessionControllerPrompt, 0);
  assert.equal(fake.state.calls.llmStream, 0);

  runAllCleanups(fake.state);
  assert.equal(fake.state.channels.has('/teleprompter'), false);
  assert.equal((fake.state.listeners.get('session/event') ?? []).length, 0);
});

test('apply: /teleprompter serves status, events, deterministic generate, and observes tracked sessions', async (t) => {
  const tmp = makeTmpDir(t);
  const dataDir = path.join(tmp, 'teleprompter');
  const fake = createFakeCtx({ tools: [] });
  apply(fake.ctx, hostFixtureConfig(dataDir));

  const handler = fake.state.channels.get('/teleprompter');
  assert.equal(typeof handler, 'function');
  const owner = { principal: { kind: 'owner' } };

  const before = await handler('status', undefined, undefined, owner);
  assert.equal(before.ok, true);
  assert.equal(before.value.version, '0.1.0');
  assert.equal(before.value.lastIndexStats, null);
  assert.equal(before.value.lastIndexVerifiedAt, null);
  assert.equal(before.value.config.collectEvents, true);
  assert.equal(before.value.config.storeText, false);
  assert.equal(before.value.config.deterministicOnly, true);
  assert.equal(before.value.config.maxCandidates, 12);
  assert.equal(before.value.config.maxCapabilities, 3);
  assert.equal(before.value.config.timeoutMs, 60000);
  assert.equal(before.value.config.dataDir, dataDir);
  const beforeJson = JSON.stringify(before.value);
  assert.ok(!beforeJson.includes('fake-provider'));
  assert.ok(!beforeJson.includes('fake-model'));

  const eventResult = await handler(
    'event',
    { sessionId: 'sess-1', event: { type: 'teleprompter_toggled', enabled: true } },
    undefined,
    owner,
  );
  assert.deepEqual(eventResult, { ok: true, value: { recorded: true } });

  const requestText = '用 demo-skill 帮我写一个登录测试';
  const genResult = await handler(
    'generate',
    { sessionId: 'sess-1', requestText, mode: 'generate' },
    undefined,
    owner,
  );
  assert.equal(genResult.ok, true, `generate failed: ${JSON.stringify(genResult)}`);
  const { draft, indexStats } = genResult.value;
  assert.equal(draft.generationMode, 'fallback');
  assert.equal(draft.schemaValid, true);
  assert.equal(draft.validation.valid, true);
  assert.ok(draft.draftText.includes('## 目标'));
  assert.ok(draft.draftText.includes('## 验收标准'));
  assert.ok(draft.selectedCapabilities.some((c) => c.id === 'skill:repo:demo-skill'));
  assert.ok(indexStats.verified >= 1);
  assert.ok(indexStats.byType.skill >= 1);
  assert.equal(Object.hasOwn(genResult.value, 'indexInvalid'), false);
  assert.ok(!JSON.stringify(genResult.value).includes(HOST_FIXTURE));

  const indexFile = path.join(dataDir, 'index.json');
  assert.ok(fs.existsSync(indexFile));
  const persisted = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  assert.ok(persisted.capabilities.some((c) => c.id === 'skill:repo:demo-skill'));
  const tmpFiles = fs.readdirSync(dataDir).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(tmpFiles, []);

  const after = await handler('status', undefined, undefined, owner);
  assert.equal(after.ok, true);
  assert.deepEqual(after.value.lastIndexStats, indexStats);
  assert.equal(typeof after.value.lastIndexVerifiedAt, 'string');
  assert.equal(typeof after.value.logPath, 'string');
  assert.ok(fs.existsSync(after.value.logPath));

  const listeners = fake.state.listeners.get('session/event');
  assert.equal(listeners.length, 1);
  listeners[0]({ id: 'sess-1' }, { type: 'user/message', seq: 1, data: { source: { kind: 'user' } } });
  listeners[0]({ id: 'sess-1' }, { type: 'tool/call', seq: 2, data: { name: 'read', callId: 'call-1' } });
  listeners[0]({ id: 'sess-1' }, { type: 'tool/result', seq: 3, data: { isError: false } });
  listeners[0]({ id: 'sess-1' }, { type: 'assistant/delta', seq: 4, data: {} });
  listeners[0]({ id: 'sess-2' }, { type: 'user/message', seq: 9, data: { source: { kind: 'user' } } });
  await new Promise((resolve) => setTimeout(resolve, 30));

  const rawLog = fs.readFileSync(after.value.logPath, 'utf8');
  const lines = rawLog
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const types = lines.map((entry) => entry.type);
  assert.ok(types.includes('teleprompter_toggled'));
  assert.ok(types.includes('draft_requested'));
  assert.ok(types.includes('draft_generated'));
  assert.equal(types.filter((type) => type === 'session_event').length, 3);

  const sessionEvents = lines.filter((entry) => entry.type === 'session_event');
  assert.ok(sessionEvents.every((entry) => entry.sessionId === 'sess-1'));
  const userEvent = sessionEvents.find((entry) => entry.eventType === 'user/message');
  assert.equal(userEvent.seq, 1);
  assert.equal(userEvent.sourceKind, 'user');
  const callEvent = sessionEvents.find((entry) => entry.eventType === 'tool/call');
  assert.equal(callEvent.toolName, 'read');
  assert.equal(callEvent.callId, 'call-1');
  const resultEvent = sessionEvents.find((entry) => entry.eventType === 'tool/result');
  assert.equal(resultEvent.isError, false);
  assert.equal(
    sessionEvents.some((entry) => entry.eventType === 'assistant/delta'),
    false,
  );

  const generatedEvent = lines.find((entry) => entry.type === 'draft_generated');
  assert.equal(generatedEvent.generationMode, 'fallback');
  assert.equal(generatedEvent.schemaValid, true);
  assert.ok(generatedEvent.selectedCapabilityIds.includes('skill:repo:demo-skill'));
  assert.equal(Object.hasOwn(generatedEvent, 'requestText'), false);
  assert.equal(Object.hasOwn(generatedEvent, 'draftText'), false);
  assert.ok(!rawLog.includes('fake-provider'));
  assert.ok(!rawLog.includes('fake-model'));

  const forbidden = await handler('status', undefined, undefined, { principal: { kind: 'guest' } });
  assert.deepEqual(forbidden, {
    ok: false,
    error: { code: 'forbidden', message: 'owner only', details: {} },
  });

  assert.equal(fake.state.calls.toolsExecute, 0);
  assert.equal(fake.state.calls.toolsCall, 0);
  assert.equal(fake.state.calls.sessionsPrompt, 0);
  assert.equal(fake.state.calls.agentFollowup, 0);
  assert.equal(fake.state.calls.sessionControllerPrompt, 0);
  assert.equal(fake.state.calls.llmStream, 0);
  assert.ok(fake.state.calls.toolsGetAll >= 1);

  runAllCleanups(fake.state);
});

test('apply: collectEvents=false keeps the event log completely off (no files or directories)', async (t) => {
  const tmp = makeTmpDir(t);
  const dataDir = path.join(tmp, 'disabled-data');
  const fake = createFakeCtx({ tools: [] });
  apply(fake.ctx, hostFixtureConfig(dataDir, { collectEvents: false, persistIndex: false }));

  const handler = fake.state.channels.get('/teleprompter');
  const owner = { principal: { kind: 'owner' } };

  const before = await handler('status', undefined, undefined, owner);
  assert.equal(before.ok, true);
  assert.equal(before.value.config.collectEvents, false);

  const gen = await handler(
    'generate',
    { sessionId: 'sess-off', requestText: '用 demo-skill 写一个登录测试' },
    undefined,
    owner,
  );
  assert.equal(gen.ok, true, `generate failed: ${JSON.stringify(gen)}`);
  assert.equal(gen.value.draft.generationMode, 'fallback');

  const ev = await handler(
    'event',
    { sessionId: 'sess-off', event: { type: 'draft_copied', draftId: gen.value.draft.draftId } },
    undefined,
    owner,
  );
  assert.deepEqual(ev, { ok: true, value: { recorded: true } });

  const listeners = fake.state.listeners.get('session/event');
  listeners[0]({ id: 'sess-off' }, { type: 'turn/start', seq: 1 });
  await new Promise((resolve) => setTimeout(resolve, 20));

  assert.equal(fs.existsSync(dataDir), false);
  for (const candidate of [before.value.logPath, (await handler('status', undefined, undefined, owner)).value.logPath]) {
    if (typeof candidate === 'string') assert.equal(fs.existsSync(candidate), false);
  }

  assert.equal(fake.state.calls.toolsExecute, 0);
  assert.equal(fake.state.calls.toolsCall, 0);
  assert.equal(fake.state.calls.sessionsPrompt, 0);
  assert.equal(fake.state.calls.agentFollowup, 0);
  assert.equal(fake.state.calls.sessionControllerPrompt, 0);
  assert.equal(fake.state.calls.llmStream, 0);

  runAllCleanups(fake.state);
});

test('apply: native tools come from the live agent scope, then preset scope, not unscoped only', async (t) => {
  const tmp = makeTmpDir(t);
  const dataDir = path.join(tmp, 'teleprompter');
  const toolSource = path.join(tmp, 'tool-source.js');
  fs.writeFileSync(toolSource, '// fixture tool source\n');
  const agent = { id: 'sess-a', session: { id: 'sess-a' } };
  const presetKey = { preset: true };
  const agentTools = [{ name: 'agent_scoped_tool', description: 'Agent scoped tool', parameters: { type: 'object' }, sourcePath: toolSource }];
  const presetTools = [{ name: 'preset_scoped_tool', description: 'Preset scoped tool', parameters: { type: 'object' }, sourcePath: toolSource }];
  const unscopedTools = [{ name: 'unscoped_tool', description: 'Unscoped tool', parameters: { type: 'object' }, sourcePath: toolSource }];
  const getAllScopes = [];
  let leaseDisposed = 0;
  const toolsService = {
    getAll(scope) {
      if (scope !== undefined) getAllScopes.push(scope);
      if (scope === agent) return agentTools;
      if (scope === presetKey) return presetTools;
      return unscopedTools;
    },
    execute() { throw new Error('tools.execute must not be called'); },
  };
  const services = {
    logger: { info() {}, warn() {}, error() {} },
    tools: toolsService,
    agents: { get(id) { return id === 'sess-a' ? agent : undefined; } },
    agentPresets: {
      async acquireScope() {
        return {
          key: presetKey,
          async [Symbol.asyncDispose]() { leaseDisposed += 1; },
        };
      },
    },
    sessions: { get(id) { return { id, seq: 1 }; } },
    connection: { rpc: { handle(channel, handler) { channels.set(channel, handler); return () => channels.delete(channel); } } },
    webServer: {},
  };
  const channels = new Map();
  const cleanups = [];
  const effect = (fn) => {
    const cleanup = fn();
    if (typeof cleanup === 'function') cleanups.push(cleanup);
    return cleanup ?? (() => {});
  };
  const ctx = {
    logger: services.logger,
    get(key) { return services[key]; },
    effect,
    on() { return () => {}; },
    inject(names, callback) {
      const scope = {
        ...services,
        effect,
        get(key) { return services[key]; },
      };
      const result = callback(scope);
      return typeof result === 'function' ? result : () => {};
    },
  };
  apply(ctx, hostFixtureConfig(dataDir));
  const handler = channels.get('/teleprompter');
  assert.equal(typeof handler, 'function');
  const owner = { principal: { kind: 'owner' } };

  const first = await handler('generate', { sessionId: 'sess-a', requestText: '用 demo-skill 写测试' }, undefined, owner);
  assert.equal(first.ok, true, `generate failed: ${JSON.stringify(first)}`);
  let persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'index.json'), 'utf8'));
  assert.ok(persisted.capabilities.some((c) => c.id === 'tool:native:agent_scoped_tool'));
  assert.ok(!persisted.capabilities.some((c) => c.id === 'tool:native:unscoped_tool'));
  assert.ok(getAllScopes.includes(agent));

  const second = await handler('generate', { sessionId: 'sess-b', requestText: '用 demo-skill 写测试' }, undefined, owner);
  assert.equal(second.ok, true, `generate failed: ${JSON.stringify(second)}`);
  persisted = JSON.parse(fs.readFileSync(path.join(dataDir, 'index.json'), 'utf8'));
  assert.ok(persisted.capabilities.some((c) => c.id === 'tool:native:preset_scoped_tool'));
  assert.ok(getAllScopes.includes(presetKey));
  assert.ok(leaseDisposed >= 1);

  for (const cleanup of cleanups) assert.doesNotThrow(() => cleanup());
});
