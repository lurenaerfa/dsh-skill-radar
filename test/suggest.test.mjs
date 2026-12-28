import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractConversationContext,
  isLongContext,
  recommendCapabilities,
} from '../lib/core/suggest.mjs';

function makeCard(type, name, purpose, overrides = {}) {
  const base = {
    id: `${type === 'native-tool' ? 'tool' : type}:test:${name}`,
    type,
    name,
    title: name,
    purpose,
    triggers: [name],
    invocation: type === 'skill' || type === 'command' ? `/${name}` : name,
    permissions: ['read-only'],
    sourcePath: `/tmp/${type}/${name}`,
    sourceKind: 'local',
    contentHash: `sha256:${name}`,
    lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    verified: true,
    recommendable: true,
    metadata: {},
    radar: { reserved: true, installTier: 'text-asset' },
  };
  return { ...base, ...overrides, metadata: { ...base.metadata, ...(overrides.metadata ?? {}) } };
}

function skill(name, purpose, overrides = {}) {
  return makeCard('skill', name, purpose, {
    metadata: { invocationPolicy: { modelInvocable: true, userInvocable: true }, flags: { userInvocable: true, modelInvocable: true }, ...(overrides.metadata ?? {}) },
    ...overrides,
  });
}

function command(name, purpose, overrides = {}) {
  return makeCard('command', name, purpose, overrides);
}

function userEvent(text, seq = 1) {
  return {
    type: 'user/message',
    seq,
    data: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] },
  };
}

function injectedEvent(text, seq = 2) {
  return {
    type: 'user/message',
    seq,
    data: { role: 'user', source: { kind: 'agent-instructions' }, content: [{ type: 'text', text }] },
  };
}

function assistantEvent(text, seq = 3, usage = null) {
  return {
    type: 'assistant/message',
    seq,
    data: { message: { role: 'assistant', content: [{ type: 'text', text }] }, usage },
  };
}

const IN_YOUR_OWN_WORDS = skill('in-your-own-words', "Restate in your own words what you think the user's goals are and what problem they're trying to solve. Use for /in-your-own-words.", {
  id: 'skill:repo:in-your-own-words',
  metadata: { invocationPolicy: { modelInvocable: false, userInvocable: true }, flags: { disableModelInvocation: true, userInvocable: true, modelInvocable: false } },
});

test('extractConversationContext: ignores injected context and summarizes direct messages, draft and slash usage', () => {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    injectedEvent('SECRET INJECTED CONTEXT', 2),
    userEvent('我想写个提醒每天饮食、减肥的程序', 3),
    assistantEvent('好的，我先复述一下。', 4, { totalTokens: 120 }),
    { type: 'tool/call', seq: 5, data: { name: 'read' } },
    { type: 'compaction/end', seq: 6, data: {} },
  ];
  const context = extractConversationContext(events, { draftText: '  /in-your-own-words 我想写程序  ', presetId: 'standard' });
  assert.equal(context.userTurnCount, 1);
  assert.equal(context.assistantTurnCount, 1);
  assert.equal(context.turnCount, 1);
  assert.equal(context.latestUserText, '我想写个提醒每天饮食、减肥的程序');
  assert.equal(context.latestAssistantText, '好的，我先复述一下。');
  assert.equal(context.lastMessageRole, 'assistant');
  assert.equal(context.draftText, '/in-your-own-words 我想写程序');
  assert.equal(context.totalChars, '我想写个提醒每天饮食、减肥的程序'.length + '好的，我先复述一下。'.length);
  assert.deepEqual(context.usedSlashCommands, ['in-your-own-words']);
  assert.deepEqual(context.latestUsedCommands, ['in-your-own-words']);
  assert.deepEqual(context.toolsUsed, ['read']);
  assert.equal(context.presetId, 'standard');
  assert.equal(context.compactedAtSeq, 6);
  assert.equal(JSON.stringify(context).includes('SECRET INJECTED CONTEXT'), false);
});

test('extractConversationContext: assistant data may be flat and user data may be wrapped', () => {
  const events = [
    { type: 'user/message', seq: 1, data: { message: { role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: '直接用户消息' }] } } },
    { type: 'assistant/message', seq: 2, data: { role: 'assistant', content: [{ type: 'text', text: '扁平助手消息' }] } },
  ];
  const context = extractConversationContext(events);
  assert.equal(context.latestUserText, '直接用户消息');
  assert.equal(context.latestAssistantText, '扁平助手消息');
  assert.equal(context.lastMessageRole, 'assistant');
});

test('recommendCapabilities: new request draft suggests /in-your-own-words with the request text and explanation', () => {
  const cards = [IN_YOUR_OWN_WORDS, command('compact', 'Condense the conversation on demand')];
  const context = extractConversationContext([], { draftText: '我想写个提醒每天饮食、减肥的程序' });
  const suggestions = recommendCapabilities(cards, context);
  assert.ok(suggestions.length >= 1);
  assert.equal(suggestions[0].id, 'skill:repo:in-your-own-words');
  assert.equal(suggestions[0].kind, 'skill');
  assert.equal(suggestions[0].suggestionText, '/in-your-own-words 我想写个提醒每天饮食、减肥的程序');
  assert.match(suggestions[0].description, /复述/);
  assert.match(suggestions[0].whyNow, /新需求/);
  assert.equal(suggestions[0].actionable, 'slash');
  assert.equal(suggestions.every((item) => item.verified === true), true);
});

test('recommendCapabilities: sent first user message also suggests /in-your-own-words with that message', () => {
  const cards = [IN_YOUR_OWN_WORDS];
  const context = extractConversationContext([userEvent('我想写个提醒每天饮食、减肥的程序', 1)]);
  const suggestions = recommendCapabilities(cards, context);
  assert.equal(suggestions[0].suggestionText, '/in-your-own-words 我想写个提醒每天饮食、减肥的程序');
  assert.match(suggestions[0].whyNow, /刚提出/);
});

test('recommendCapabilities: already invoking /in-your-own-words suppresses that suggestion', () => {
  const cards = [IN_YOUR_OWN_WORDS];
  const draftContext = extractConversationContext([], { draftText: '/in-your-own-words 我想写程序' });
  assert.equal(recommendCapabilities(cards, draftContext).some((s) => s.name === 'in-your-own-words'), false);
  const sentContext = extractConversationContext([userEvent('/in-your-own-words 我想写程序', 1)]);
  assert.equal(recommendCapabilities(cards, sentContext).some((s) => s.name === 'in-your-own-words'), false);
});

test('recommendCapabilities: long context recommends compaction, preferring /compose when installed', () => {
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    userEvent('第一轮需求', 2),
    assistantEvent('第一轮回答', 3),
    { type: 'turn/start', seq: 4, data: { turn: 2 } },
    userEvent('第二轮需求', 5),
    assistantEvent('第二轮回答', 6),
    { type: 'turn/start', seq: 7, data: { turn: 3 } },
    userEvent('第三轮需求', 8),
    assistantEvent('第三轮回答', 9),
    { type: 'turn/start', seq: 10, data: { turn: 4 } },
    userEvent('第四轮需求', 11),
    assistantEvent('第四轮回答', 12),
  ];
  const compact = command('compact', 'Condense the conversation on demand');
  const context = extractConversationContext(events);
  assert.equal(isLongContext(context), true);
  const withCompact = recommendCapabilities([compact], context);
  assert.equal(withCompact[0].suggestionText, '/compact');
  assert.equal(withCompact[0].trigger, 'long-context');
  assert.match(withCompact[0].whyNow, /上下文较长/);
  const compose = command('compose', '压缩当前上下文，减少上下文长度');
  const withBoth = recommendCapabilities([compact, compose], context);
  assert.equal(withBoth[0].suggestionText, '/compose');
  assert.equal(withBoth[1].suggestionText, '/compact');
});

test('recommendCapabilities: long context is also detected by message count or character threshold', () => {
  const many = [];
  for (let i = 0; i < 6; i += 1) many.push(i % 2 === 0 ? userEvent(`消息 ${i}`, i + 1) : assistantEvent(`回答 ${i}`, i + 1));
  const manyContext = extractConversationContext(many);
  assert.equal(isLongContext(manyContext), true);
  const longText = extractConversationContext([userEvent('长文本'.repeat(2500), 1)]);
  assert.equal(isLongContext(longText), true);
  const small = extractConversationContext([userEvent('短消息', 1)]);
  assert.equal(isLongContext(small), false);
});

test('recommendCapabilities: long context does not mistake /handoff ("Compact the conversation into a handoff document") for context compaction', () => {
  const cards = [
    skill('handoff', 'Compact the current conversation into a handoff document for another agent to pick up.'),
    command('compact', 'Condense the conversation on demand.'),
    IN_YOUR_OWN_WORDS,
  ];
  const context = extractConversationContext([
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    userEvent('第一轮', 2),
    { type: 'turn/start', seq: 3, data: { turn: 2 } },
    userEvent('第二轮', 4),
    { type: 'turn/start', seq: 5, data: { turn: 3 } },
    userEvent('第三轮', 6),
    { type: 'turn/start', seq: 7, data: { turn: 4 } },
    userEvent('第四轮', 8),
  ]);
  const suggestions = recommendCapabilities(cards, context, { maxSuggestions: 6 });
  const compactSuggestions = suggestions.filter((item) => item.trigger === 'long-context');
  assert.deepEqual(compactSuggestions.map((item) => item.name), ['compact']);
  const handoff = suggestions.find((item) => item.name === 'handoff');
  if (handoff) {
    assert.notEqual(handoff.trigger, 'long-context');
    assert.doesNotMatch(handoff.whyNow, /压缩上下文/);
    assert.match(handoff.whyNow, /交接文档/);
  }
});

test('recommendCapabilities: using /compact in the latest turn suppresses repeat suggestion', () => {
  const compact = command('compact', 'Condense the conversation on demand');
  const events = [
    { type: 'turn/start', seq: 1, data: { turn: 1 } },
    userEvent('第一轮需求', 2),
    assistantEvent('第一轮回答', 3),
    { type: 'turn/start', seq: 4, data: { turn: 2 } },
    userEvent('/compact', 5),
    assistantEvent('已压缩', 6),
    { type: 'turn/start', seq: 7, data: { turn: 3 } },
    userEvent('继续任务', 8),
    assistantEvent('继续回答', 9),
    { type: 'turn/start', seq: 10, data: { turn: 4 } },
    userEvent('还有新任务', 11),
    assistantEvent('回答', 12),
  ];
  const context = extractConversationContext(events);
  assert.equal(context.latestUsedCommands.includes('compact'), false);
  const suggestions = recommendCapabilities([compact], context);
  assert.equal(suggestions.some((s) => s.suggestionText === '/compact'), true);
  const context2 = extractConversationContext([...events, userEvent('/compact', 13)], {});
  assert.equal(recommendCapabilities([compact], context2).some((s) => s.name === 'compact'), false);
});

test('recommendCapabilities: coding intent suggests tdd and pwsh; generic retrieval surfaces relevant skills/commands', () => {
  const cards = [
    IN_YOUR_OWN_WORDS,
    skill('tdd', 'Test-driven development. Use when the user wants to build features or fix bugs test-first.'),
    makeCard('native-tool', 'pwsh', 'Run PowerShell commands and scripts in the workspace.'),
    skill('web-design-guidelines', 'Review UI code for Web Interface Guidelines compliance.'),
  ];
  const context = extractConversationContext([], { draftText: '用 TDD 修复这个排序函数的 bug，先写一个失败测试' });
  const suggestions = recommendCapabilities(cards, context);
  assert.equal(suggestions[0].name, 'in-your-own-words');
  const tdd = suggestions.find((s) => s.name === 'tdd');
  assert.ok(tdd);
  assert.equal(tdd.kind, 'skill');
  assert.match(tdd.suggestionText, /^\/tdd /);
  assert.match(tdd.whyNow, /代码/);
  assert.ok(suggestions.some((s) => s.kind === 'tool' && s.name === 'pwsh' && s.suggestionText.includes('pwsh')));
});

test('recommendCapabilities: planning suggests grilling; long assistant reply suggests /bro', () => {
  const cards = [
    skill('grill-me', 'A relentless interview to sharpen a plan or design.'),
    skill('bro', 'Restate the last message in plain human language, with no jargon.'),
  ];
  const planContext = extractConversationContext([], { draftText: '帮我评审一下这个系统架构设计方案' });
  const planSuggestions = recommendCapabilities(cards, planContext);
  const grill = planSuggestions.find((s) => s.name === 'grill-me');
  assert.ok(grill);
  assert.match(grill.suggestionText, /^\/grill-me /);
  const longReply = extractConversationContext([
    userEvent('解释一下', 1),
    assistantEvent('这是一段非常长的术语回复。'.repeat(80), 2),
  ]);
  const broSuggestions = recommendCapabilities(cards, longReply);
  const bro = broSuggestions.find((s) => s.name === 'bro');
  assert.ok(bro);
  assert.equal(bro.suggestionText, '/bro');
  assert.match(bro.whyNow, /回复较长/);
});

test('recommendCapabilities: installed commands, prompt templates and preset agents are surfaced only when relevant', () => {
  const cards = [
    command('find-plugin', '用一句话在插件市场里找插件'),
    command('free-search', 'Free web search'),
    makeCard('prompt-template', 'batching-guidance', 'Batch tool calls and parallelize independent work.'),
    makeCard('preset', 'redteam', 'Security review and red-team preset.', { id: 'preset:redteam' }),
    makeCard('preset', 'standard', 'Standard coding preset.', { id: 'preset:standard' }),
    makeCard('native-tool', 'web_search', 'Search the web for current information.'),
  ];
  const pluginContext = extractConversationContext([], { draftText: '帮我找一下适合的插件' });
  assert.ok(recommendCapabilities(cards, pluginContext).some((s) => s.kind === 'command' && s.suggestionText.startsWith('/find-plugin')));
  const searchContext = extractConversationContext([], { draftText: '搜索一下最新资料' });
  assert.ok(recommendCapabilities(cards, searchContext).some((s) => s.name === 'free-search'));
  const batchContext = extractConversationContext([], { draftText: '请并行批量调用工具调用 batching parallel' });
  assert.ok(recommendCapabilities(cards, batchContext).some((s) => s.kind === 'prompt-template' && s.name === 'batching-guidance'));
  const presetContext = extractConversationContext([], { draftText: '对登录接口做安全红队测试 redteam security' });
  assert.ok(recommendCapabilities(cards, presetContext).some((s) => s.kind === 'preset' && s.name === 'redteam' && s.actionable === 'selector'));
});

test('recommendCapabilities: empty session returns no suggestions; unverified or non-recommendable cards are never suggested', () => {
  const cards = [IN_YOUR_OWN_WORDS, command('compact', 'Condense conversation')];
  assert.deepEqual(recommendCapabilities(cards, extractConversationContext([])), []);
  const disabled = skill('bad-skill', 'Restate goals in your own words', { id: 'skill:bad', verified: false });
  const nonRec = skill('nonrec', 'Test-driven development', { id: 'skill:nonrec', recommendable: false });
  const suggestions = recommendCapabilities([disabled, nonRec], extractConversationContext([], { draftText: '用 TDD 写程序并复述目标' }));
  assert.equal(suggestions.some((s) => s.id === 'skill:bad' || s.id === 'skill:nonrec'), false);
});

test('recommendCapabilities: respects maxSuggestions and deduplicates slash names', () => {
  const cards = [
    command('tdd', 'Test-driven development command'),
    skill('tdd', 'Test-driven development. Use when the user wants to build features test-first.'),
    skill('grill-me', 'A relentless interview to sharpen a plan or design.'),
    IN_YOUR_OWN_WORDS,
  ];
  const context = extractConversationContext([], { draftText: '用 TDD 写程序并复盘计划' });
  const suggestions = recommendCapabilities(cards, context, { maxSuggestions: 3 });
  assert.equal(suggestions.length, 3);
  assert.equal(suggestions.filter((s) => s.slashName === 'tdd').length, 1);
  assert.equal(suggestions.find((s) => s.slashName === 'tdd').kind, 'command');
});

test('recommendCapabilities: displayed descriptions are Chinese, keeping only capability keywords in English', () => {
  const hasChinese = (text) => /[\u3400-\u9fff]/.test(text);
  const cases = [
    {
      card: skill('opencli-browser', 'Drive Chrome with OpenCLI to inspect pages and interact with logged-in sites.'),
      draft: 'opencli-browser Drive Chrome OpenCLI inspect pages interact sites',
      expect: /OpenCLI/,
      reject: /Drive Chrome/,
    },
    {
      card: makeCard('native-tool', 'cua_run_code', 'Run a TypeScript program to observe and operate desktop applications.'),
      draft: 'cua_run_code TypeScript program observe operate desktop applications',
      expect: /桌面/,
      reject: /Run a TypeScript program/,
    },
    {
      card: makeCard('preset', 'chat', 'Builtin agent preset chat.', { id: 'preset:chat' }),
      draft: 'chat Builtin agent preset chat',
      expect: /预设/,
      reject: /Builtin agent preset/,
    },
    {
      card: makeCard('prompt-template', 'batching-guidance', 'Batch tool calls and parallelize independent work.'),
      draft: 'batching-guidance Batch tool calls parallelize independent work',
      expect: /工具/,
      reject: /Batch tool calls/,
    },
    {
      card: makeCard('native-tool', 'custom_tool', 'Some untranslated English tool description.'),
      draft: 'custom_tool untranslated English tool description',
      expect: /原生工具/,
      reject: /untranslated English/,
    },
    {
      card: command('custom-command', 'Some untranslated English command description.'),
      draft: 'custom-command untranslated English command description',
      expect: /斜杠命令/,
      reject: /untranslated English/,
    },
    {
      card: skill('custom-english-skill', 'Some untranslated English skill description.'),
      draft: 'custom-english-skill untranslated English skill description',
      expect: /已安装技能/,
      reject: /untranslated English/,
    },
    {
      card: makeCard('preset', 'custom-preset', 'Some untranslated English preset description.', { id: 'preset:custom-preset' }),
      draft: 'custom-preset untranslated English preset description',
      expect: /预设 Agent/,
      reject: /untranslated English/,
    },
    {
      card: skill('custom-chinese-skill', '这是用户自己写的中文技能说明，用于验证中文描述会原样保留。'),
      draft: 'custom-chinese-skill 用户自己写的中文技能说明',
      exact: '这是用户自己写的中文技能说明，用于验证中文描述会原样保留。',
    },
  ];
  for (const item of cases) {
    const context = extractConversationContext([], { draftText: item.draft });
    const suggestions = recommendCapabilities([item.card], context, { maxSuggestions: 12 });
    const suggestion = suggestions.find((entry) => entry.id === item.card.id);
    assert.ok(suggestion, `expected a suggestion for ${item.card.name}`);
    assert.equal(typeof suggestion.description, 'string');
    assert.ok(hasChinese(suggestion.description), `${item.card.name}: ${suggestion.description}`);
    if (item.exact) assert.equal(suggestion.description, item.exact);
    if (item.expect) assert.match(suggestion.description, item.expect);
    if (item.reject) assert.doesNotMatch(suggestion.description, item.reject);
  }
});
