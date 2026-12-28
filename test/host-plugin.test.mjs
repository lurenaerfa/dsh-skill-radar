import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { apply } from '../index.js';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE_INSTALL = path.join(TEST_DIR, 'fixtures', 'capabilities', 'install', 'dsh', 'node_modules', '@deepseek-ai', 'dsh');

function makeTmpDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-teleprompter-plugin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function makeFakeCtx({ sessionId = 'session-1', tools = [], commands = [], userSkills = [], events = [] } = {}) {
  const state = {
    effects: [],
    rpcHandlers: new Map(),
    cleanups: [],
    toolCalls: [],
    commandCalls: [],
    skillCalls: [],
    sessionCalls: [],
  };
  const fakeAgent = { id: sessionId };
  const services = {
    tools: {
      getAll(scope) {
        state.toolCalls.push(scope);
        return scope === fakeAgent ? tools : [];
      },
    },
    agents: {
      get(id) {
        return id === sessionId ? fakeAgent : undefined;
      },
    },
    agentPresets: {},
    commands: {
      list(agent) {
        state.commandCalls.push(agent);
        return commands;
      },
    },
    sessionSkillCatalog: {
      async list(request, signal) {
        state.skillCalls.push({ request, aborted: Boolean(signal?.aborted) });
        return { skills: userSkills };
      },
    },
    sessionQuery: {
      async readSession(id) {
        state.sessionCalls.push(id);
        return { events, header: { agentPreset: 'standard' } };
      },
    },
    sessions: { get: () => undefined },
    connection: {
      rpc: {
        handle(channel, handler) {
          state.rpcHandlers.set(channel, handler);
          return () => state.rpcHandlers.delete(channel);
        },
      },
    },
    webServer: {},
  };
  const ctx = {
    ...services,
    get(name) { return services[name]; },
    logger: { warn() {} },
    effect(fn) {
      const cleanup = fn();
      if (typeof cleanup === 'function') state.effects.push(cleanup);
      return () => {};
    },
    inject(names, callback) {
      const missing = names.filter((name) => !Object.prototype.hasOwnProperty.call(services, name));
      if (missing.length > 0) return () => {};
      const scope = {
        ...services,
        get(name) { return services[name]; },
        effect(fn) {
          const cleanup = fn();
          if (typeof cleanup === 'function') state.effects.push(cleanup);
          return () => {};
        },
      };
      const cleanup = callback(scope);
      if (typeof cleanup === 'function') state.effects.push(cleanup);
      return () => {};
    },
  };
  return { ctx, state, fakeAgent };
}

function pluginConfig(tmp, overrides = {}) {
  return {
    dshHome: path.join(tmp, '.dsh'),
    dshInstallDir: FIXTURE_INSTALL,
    skillRepoDir: path.join(tmp, 'missing-skill-repo'),
    sharedToolsDir: path.join(tmp, 'missing-shared-tools'),
    agentsSkillsDir: path.join(tmp, 'missing-agents-skills'),
    agentPresetsDir: path.join(tmp, 'missing-presets'),
    collectEvents: false,
    persistIndex: false,
    ...overrides,
  };
}

test('apply wires providers and serves suggestions through /teleprompter RPC', async (t) => {
  const tmp = makeTmpDir(t);
  const userSkills = [{
    name: 'in-your-own-words',
    description: "Restate in your own words what you think the user's goals are.",
    path: path.join(TEST_DIR, 'fixtures', 'capabilities', 'home', '.dsh', 'skill-repo', 'skills', 'repo-noninvoke', 'SKILL.md'),
    modelInvocable: false,
  }];
  const commands = [
    { name: 'compact', description: 'Condense the conversation on demand' },
  ];
  const { ctx, state, fakeAgent } = makeFakeCtx({
    userSkills,
    commands,
    tools: [{ name: 'read', description: 'Read a file from disk', parameters: { type: 'object', properties: {} } }],
  });
  apply(ctx, pluginConfig(tmp, { persistIndex: true }));
  const handler = state.rpcHandlers.get('/teleprompter');
  assert.equal(typeof handler, 'function');

  const response = await handler(
    'suggest',
    { sessionId: 'session-1', draftText: '我想写个提醒每天饮食、减肥的程序' },
    undefined,
    { principal: { kind: 'owner' } },
  );
  assert.equal(response.ok, true);
  assert.equal(response.value.suggestions[0].suggestionText, '/in-your-own-words 我想写个提醒每天饮食、减肥的程序');
  assert.equal(response.value.inventory.commands, 1);
  assert.equal(response.value.inventory.tools, 1);
  assert.deepEqual(state.commandCalls, [fakeAgent]);
  assert.equal(state.skillCalls.length, 1);
  assert.deepEqual(state.skillCalls[0].request, { sessionId: 'session-1' });
  assert.deepEqual(state.sessionCalls, ['session-1']);
  assert.ok(state.toolCalls.includes(fakeAgent));
  const snapshotPath = path.join(tmp, '.dsh', 'teleprompter', 'native-tools.json');
  assert.equal(fs.existsSync(snapshotPath), true);
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  assert.equal(snapshot[0].name, 'read');
  assert.equal(Object.hasOwn(snapshot[0], 'execute'), false);

  // Cleanup removes the RPC channel and disposes providers without throwing.
  for (const cleanup of state.effects.reverse()) {
    try { cleanup(); } catch { /* ignore */ }
  }
  assert.equal(state.rpcHandlers.has('/teleprompter'), false);
});

test('apply works without optional command/skill/session services and reports errors safely', async (t) => {
  const tmp = makeTmpDir(t);
  const { ctx, state } = makeFakeCtx({});
  ctx.sessionQuery.readSession = async () => { throw new Error('session not found'); };
  apply(ctx, pluginConfig(tmp));
  const handler = state.rpcHandlers.get('/teleprompter');
  const response = await handler(
    'suggest',
    { sessionId: 'session-missing', draftText: '我想写程序' },
    undefined,
    { principal: { kind: 'owner' } },
  );
  assert.equal(response.ok, false);
  assert.equal(response.error.code, 'context-failed');
  const bad = await handler('suggest', { sessionId: '' }, undefined, { principal: { kind: 'owner' } });
  assert.equal(bad.ok, false);
  assert.equal(bad.error.code, 'bad-request');
});

test('apply does not register a composer takeover or send prompts', (t) => {
  const tmp = makeTmpDir(t);
  const { ctx, state } = makeFakeCtx({});
  // Track slot registrations if the client-like slots service were present.
  const registrations = [];
  ctx.slots = {
    inject(_name, register) { register(); },
    register(options) { registrations.push(options.name); return () => {}; },
  };
  apply(ctx, pluginConfig(tmp));
  assert.equal(registrations.includes('conversation.composer'), false);
  assert.equal(state.rpcHandlers.has('/teleprompter'), true);
});
