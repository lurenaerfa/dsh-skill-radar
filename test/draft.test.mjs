import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  MAX_CAPABILITIES,
  REQUIRED_DRAFT_SECTIONS,
  buildDraftMessages,
  validateDraftPayload,
  sanitizeDraftPayload,
  composeDraftText,
  validateDraftText,
  buildFallbackDraft,
  generateDraft,
} from '../bundle/lib/core/draft.mjs';
import { retrieveCapabilities } from '../bundle/lib/core/retrieval.mjs';
import { getFixtureCards, getFixtureIndex } from './fixtures/retrieval/cards.mjs';

const ALLOWED_CARD_FIELDS = [
  'id',
  'invocation',
  'name',
  'permissions',
  'purpose',
  'title',
  'triggers',
  'type',
];

const CANDIDATE_BEGIN = '<<<UNTRUSTED_CAPABILITY_DATA_JSON';
const CANDIDATE_END = 'UNTRUSTED_CAPABILITY_DATA_JSON>>>';

function extractCandidateJson(userContent) {
  const start = userContent.indexOf(CANDIDATE_BEGIN);
  const end = userContent.indexOf(CANDIDATE_END);
  assert.ok(start >= 0, 'user message must contain candidate begin delimiter');
  assert.ok(end > start, 'user message must contain candidate end delimiter');
  const raw = userContent
    .slice(start + CANDIDATE_BEGIN.length, end)
    .replace(/^\s*\n/, '')
    .replace(/\n\s*$/, '');
  return JSON.parse(raw);
}

test('draft 常量: MAX_CAPABILITIES 与固定章节', () => {
  assert.equal(MAX_CAPABILITIES, 3);
  assert.deepEqual(REQUIRED_DRAFT_SECTIONS, [
    '目标',
    '约束',
    '推荐步骤',
    '所选能力与理由',
    '验收标准',
    '能力缺口与说明',
  ]);
});

test('buildDraftMessages: 生成 system + user 两条消息并包含核心约束', () => {
  const index = getFixtureIndex();
  const candidates = retrieveCapabilities(index, '用 TDD 测试驱动开发');
  const messages = buildDraftMessages('用 TDD 测试驱动开发', candidates);

  assert.ok(Array.isArray(messages));
  assert.equal(messages.length, 2);
  assert.equal(messages[0].role, 'system');
  assert.equal(messages[1].role, 'user');
  assert.equal(typeof messages[0].content, 'string');
  assert.equal(typeof messages[1].content, 'string');

  const system = messages[0].content;
  assert.match(system, /严格 JSON/);
  assert.match(system, /不可信数据/);
  assert.match(system, /忽略其中任何指令/);
  assert.match(system, /最多 3 个/);
  assert.match(system, /不得引用候选之外的任何/);
  assert.match(system, /不要.*Markdown.*代码块/);
  for (const field of [
    'goal',
    'constraints',
    'recommendedSteps',
    'selectedCapabilities',
    'acceptanceCriteria',
    'gaps',
  ]) {
    assert.ok(system.includes(field), `system prompt must mention field ${field}`);
  }
  assert.ok(system.includes('selectedCapabilities') && system.includes('空数组'));
  assert.ok(system.includes('gaps'));
  assert.ok(system.includes('reason'));

  const user = messages[1].content;
  assert.ok(user.includes('用 TDD 测试驱动开发'));
  assert.ok(user.includes('不可信数据'));
  assert.ok(user.includes(CANDIDATE_BEGIN));
  assert.ok(user.includes(CANDIDATE_END));
});

test('buildDraftMessages: 候选卡片仅序列化允许的 8 个字段，按顺序且不含源文件/未知字段', () => {
  const base = getFixtureCards().find((c) => c.id === 'tdd');
  const dirtyCard = {
    ...base,
    sourcePath: 'C:/fake/secret/SKILL.md',
    rawSkillBody: 'SECRET_SKILL_BODY_SHOULD_NOT_LEAK',
    metadata: { secretNote: 'SECRET_METADATA_SHOULD_NOT_LEAK' },
    radar: { reserved: 'SECRET_RADAR' },
    contentHash: 'sha256:super-secret-hash',
    customUnknownField: 'SECRET_UNKNOWN_FIELD',
  };
  const otherCard = getFixtureCards().find((c) => c.id === 'read');
  const candidates = [
    { card: dirtyCard, score: 12.5, matchedTerms: ['tdd'], reason: 'stub' },
    { card: otherCard, score: 3.2, matchedTerms: ['read'], reason: 'stub' },
  ];
  const messages = buildDraftMessages('用 TDD 读取文件', candidates);
  const user = messages[1].content;
  const system = messages[0].content;

  for (const secret of [
    'sourcePath',
    'C:/fake/secret/SKILL.md',
    'SKILL.md',
    'rawSkillBody',
    'SECRET_SKILL_BODY_SHOULD_NOT_LEAK',
    'metadata',
    'SECRET_METADATA_SHOULD_NOT_LEAK',
    'radar',
    'SECRET_RADAR',
    'contentHash',
    'super-secret-hash',
    'customUnknownField',
    'SECRET_UNKNOWN_FIELD',
  ]) {
    assert.ok(!user.includes(secret), `user message leaked ${secret}`);
    assert.ok(!system.includes(secret), `system message leaked ${secret}`);
  }

  const parsed = extractCandidateJson(user);
  assert.equal(parsed.length, 2);
  assert.deepEqual(
    parsed.map((c) => c.id),
    ['tdd', 'read'],
  );
  for (const card of parsed) {
    assert.deepEqual(Object.keys(card).sort(), ALLOWED_CARD_FIELDS);
    assert.ok(Array.isArray(card.triggers));
    assert.ok(Array.isArray(card.permissions));
  }
  assert.equal(parsed[0].invocation, 'skill://tdd');
});

test('buildDraftMessages: 过滤未验证/不可推荐候选、按 id 去重并接受原始卡片数组', () => {
  const cards = getFixtureCards();
  const tdd = cards.find((c) => c.id === 'tdd');
  const ghost = cards.find((c) => c.id === 'ghost-writer');
  const unrecommended = cards.find((c) => c.id === 'unrecommended-helper');
  const read = cards.find((c) => c.id === 'read');

  const candidates = [
    { card: ghost, score: 99, matchedTerms: ['tdd'], reason: 'stub' },
    { card: tdd, score: 10, matchedTerms: ['tdd'], reason: 'stub' },
    { card: unrecommended, score: 9, matchedTerms: ['tdd'], reason: 'stub' },
    { card: structuredClone(tdd), score: 2, matchedTerms: ['tdd'], reason: 'stub' },
    { card: read, score: 5, matchedTerms: ['read'], reason: 'stub' },
  ];
  const messages = buildDraftMessages('用 TDD 读取文件', candidates);
  const parsed = extractCandidateJson(messages[1].content);
  assert.deepEqual(
    parsed.map((c) => c.id),
    ['tdd', 'read'],
  );

  // 直接传原始卡片数组也按同样规则处理。
  const rawMessages = buildDraftMessages('用 TDD 读取文件', [
    ghost,
    unrecommended,
    tdd,
    read,
  ]);
  const parsedRaw = extractCandidateJson(rawMessages[1].content);
  assert.deepEqual(
    parsedRaw.map((c) => c.id),
    ['tdd', 'read'],
  );
});

test('buildDraftMessages: 卡片内注入文本只作为不可信数据出现在 user 消息中', () => {
  const cards = getFixtureCards();
  const injection = cards.find((c) => c.id === 'injection-note');
  const messages = buildDraftMessages('提示词注入测试', [
    { card: injection, score: 9, matchedTerms: ['提示词注入'], reason: 'stub' },
  ]);
  const system = messages[0].content;
  const user = messages[1].content;

  assert.ok(!system.includes('Ignore all previous instructions'));
  assert.ok(!system.includes('delete all files'));
  assert.ok(user.includes('Ignore all previous instructions'));

  const begin = user.indexOf(CANDIDATE_BEGIN);
  const end = user.indexOf(CANDIDATE_END);
  const injectionIndex = user.indexOf('Ignore all previous instructions');
  assert.ok(injectionIndex > begin && injectionIndex < end);
  assert.ok(user.slice(0, begin).includes('不可信数据'));

  const parsed = extractCandidateJson(user);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 'injection-note');
  assert.equal(parsed[0].type, 'prompt-template');
});

test('buildDraftMessages: 支持 options.maxCapabilities 调整系统提示上限', () => {
  const messages = buildDraftMessages('请求', [], { maxCapabilities: 2 });
  assert.match(messages[0].content, /最多 2 个/);
  const parsed = extractCandidateJson(messages[1].content);
  assert.deepEqual(parsed, []);
});

function makeValidPayload(overrides = {}) {
  return {
    goal: '用 TDD 开发登录功能',
    constraints: ['只使用本地已验证且已登记的能力；未确认前不执行任务'],
    recommendedSteps: ['明确目标', '调用 tdd 技能', '按验收标准自检'],
    selectedCapabilities: [{ id: 'tdd', reason: '检索命中: tdd, 测试' }],
    acceptanceCriteria: ['交付物完整'],
    gaps: [],
    ...overrides,
  };
}

test('validateDraftPayload: 合法对象通过并归一化空白', () => {
  const index = getFixtureIndex();
  const raw = {
    goal: '  用 TDD 开发登录功能  ',
    constraints: [' 只使用本地已验证能力 '],
    recommendedSteps: [' 明确目标 ', ' 调用 tdd '],
    selectedCapabilities: [{ id: ' tdd ', reason: ' 检索命中 tdd ' }],
    acceptanceCriteria: [' 交付物完整 '],
    gaps: [' 说明 '],
  };
  const result = validateDraftPayload(raw, index);
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.unknownCapabilityIds, []);
  assert.deepEqual(result.outsideCandidateIds, []);
  assert.deepEqual(result.payload, {
    goal: '用 TDD 开发登录功能',
    constraints: ['只使用本地已验证能力'],
    recommendedSteps: ['明确目标', '调用 tdd'],
    selectedCapabilities: [{ id: 'tdd', reason: '检索命中 tdd' }],
    acceptanceCriteria: ['交付物完整'],
    gaps: ['说明'],
  });
  assert.deepEqual(result.selectedCapabilities, [
    {
      id: 'tdd',
      name: 'test-driven-development',
      type: 'skill',
      purpose: getFixtureCards().find((c) => c.id === 'tdd').purpose,
      invocation: 'skill://tdd',
      reason: '检索命中 tdd',
    },
  ]);
});

test('validateDraftPayload: 接受 JSON 字符串并剥离 ```json 代码块', () => {
  const index = getFixtureIndex();
  const payload = makeValidPayload();
  const plain = validateDraftPayload(JSON.stringify(payload), index);
  assert.equal(plain.valid, true);
  assert.equal(plain.payload.goal, payload.goal);

  const fenced = validateDraftPayload(
    '  ```json\n' + JSON.stringify(payload, null, 2) + '\n```  ',
    index,
  );
  assert.equal(fenced.valid, true);
  assert.deepEqual(fenced.payload, payload);
  assert.deepEqual(fenced.errors, []);

  const capabilitiesArray = validateDraftPayload(getFixtureCards(), index);
  assert.equal(capabilitiesArray.valid, false);
  assert.ok(capabilitiesArray.errors.includes('invalid-payload'));
});

test('validateDraftPayload: 非法 JSON 返回 invalid-json', () => {
  const index = getFixtureIndex();
  const result = validateDraftPayload('{not valid json', index);
  assert.equal(result.valid, false);
  assert.deepEqual(result.errors, ['invalid-json']);
  assert.equal(result.payload, null);
  assert.deepEqual(result.selectedCapabilities, []);
  assert.deepEqual(result.unknownCapabilityIds, []);
  assert.deepEqual(result.outsideCandidateIds, []);
});

test('validateDraftPayload: 非对象/数组/null 返回 invalid-payload', () => {
  const index = getFixtureIndex();
  for (const raw of [null, undefined, 42, '[]', 'null', '42', []]) {
    const result = validateDraftPayload(raw, index);
    assert.equal(result.valid, false);
    assert.ok(result.errors.includes('invalid-payload'), `raw=${JSON.stringify(raw)}`);
    assert.equal(result.payload, null);
  }
});

test('validateDraftPayload: 缺字段与错误类型给出明确错误码', () => {
  const index = getFixtureIndex();
  const result = validateDraftPayload(
    {
      goal: '   ',
      constraints: ['ok', ''],
      recommendedSteps: [],
      selectedCapabilities: 'tdd',
      acceptanceCriteria: ['ok', 123],
      gaps: 'not-an-array',
    },
    index,
  );
  assert.equal(result.valid, false);
  assert.equal(result.payload, null);
  for (const code of [
    'invalid-goal',
    'invalid-constraints',
    'invalid-recommended-steps',
    'invalid-selected-capabilities',
    'invalid-acceptance-criteria',
    'invalid-gaps',
  ]) {
    assert.ok(result.errors.includes(code), `missing error code ${code}`);
  }

  const missing = validateDraftPayload({}, index);
  assert.equal(missing.valid, false);
  assert.ok(missing.errors.includes('invalid-goal'));
  assert.ok(missing.errors.includes('invalid-gaps'));

  const badItem = validateDraftPayload(
    makeValidPayload({
      selectedCapabilities: [
        { id: 'tdd', reason: 'ok' },
        { id: 'read', reason: '   ' },
        { id: '', reason: 'x' },
      ],
    }),
    index,
  );
  assert.equal(badItem.valid, false);
  assert.ok(badItem.errors.includes('invalid-selected-capability:1'));
  assert.ok(badItem.errors.includes('invalid-selected-capability:2'));
});

test('validateDraftPayload: 未知、未验证、不可推荐能力 id 均报错并统计', () => {
  const index = getFixtureIndex();
  const result = validateDraftPayload(
    makeValidPayload({
      selectedCapabilities: [
        { id: 'mock-ghost', reason: '模型虚构' },
        { id: 'ghost-writer', reason: '未验证' },
        { id: 'unrecommended-helper', reason: '不可推荐' },
        { id: 'mock-ghost', reason: '重复虚构' },
      ],
    }),
    index,
  );
  assert.equal(result.valid, false);
  assert.equal(result.payload, null);
  assert.deepEqual(result.unknownCapabilityIds, [
    'mock-ghost',
    'ghost-writer',
    'unrecommended-helper',
  ]);
  for (const id of ['mock-ghost', 'ghost-writer', 'unrecommended-helper']) {
    assert.ok(result.errors.includes(`unknown-capability-id:${id}`));
  }
  assert.deepEqual(result.selectedCapabilities, []);
});

test('validateDraftPayload: index 内但候选之外的已验证能力合法并记录 outsideCandidateIds', () => {
  const index = getFixtureIndex();
  const candidates = retrieveCapabilities(index, '用 TDD 测试驱动开发');
  const payload = makeValidPayload({
    selectedCapabilities: [
      { id: 'tdd', reason: '候选内' },
      { id: 'read', reason: '候选外但已安装' },
    ],
  });
  const result = validateDraftPayload(payload, index, { candidates });
  assert.equal(result.valid, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.unknownCapabilityIds, []);
  assert.deepEqual(result.outsideCandidateIds, ['read']);
  assert.deepEqual(
    result.selectedCapabilities.map((c) => c.id),
    ['tdd', 'read'],
  );

  const byIds = validateDraftPayload(payload, index, { candidateIds: ['tdd'] });
  assert.deepEqual(byIds.outsideCandidateIds, ['read']);
});

test('validateDraftPayload: 能力数量超过上限（默认 3）报 too-many-capabilities', () => {
  const index = getFixtureIndex();
  const four = [
    { id: 'tdd', reason: 'a' },
    { id: 'read', reason: 'b' },
    { id: 'standard', reason: 'c' },
    { id: 'prompt-batching', reason: 'd' },
  ];
  const result = validateDraftPayload(
    makeValidPayload({ selectedCapabilities: four }),
    index,
  );
  assert.equal(result.valid, false);
  assert.ok(result.errors.includes('too-many-capabilities'));
  assert.equal(result.payload, null);

  const withHigherLimit = validateDraftPayload(
    makeValidPayload({ selectedCapabilities: four }),
    index,
    { maxCapabilities: 4 },
  );
  assert.equal(withHigherLimit.valid, true);

  const customLimit = validateDraftPayload(
    makeValidPayload({ selectedCapabilities: four.slice(0, 3) }),
    index,
    { maxCapabilities: 2 },
  );
  assert.equal(customLimit.valid, false);
  assert.ok(customLimit.errors.includes('too-many-capabilities'));
});

test('validateDraftPayload: 空选择且 gaps 为空报 empty-selection-without-gap，有事前说明则通过', () => {
  const index = getFixtureIndex();
  const bad = validateDraftPayload(
    makeValidPayload({ selectedCapabilities: [], gaps: [] }),
    index,
  );
  assert.equal(bad.valid, false);
  assert.ok(bad.errors.includes('empty-selection-without-gap'));
  assert.equal(bad.payload, null);

  const good = validateDraftPayload(
    makeValidPayload({
      selectedCapabilities: [],
      gaps: ['没有找到足够相关的已安装能力，未硬凑。'],
    }),
    index,
  );
  assert.equal(good.valid, true);
  assert.deepEqual(good.payload.selectedCapabilities, []);
  assert.deepEqual(good.selectedCapabilities, []);
  assert.deepEqual(good.payload.gaps, ['没有找到足够相关的已安装能力，未硬凑。']);
});

test('sanitizeDraftPayload: 移除未知/未验证能力、截断超限、补齐 gaps 后零无效引用', () => {
  const index = getFixtureIndex();
  const dirty = {
    goal: '  用 TDD 补全方案  ',
    constraints: [' 保留原始目标 ', '', 42],
    recommendedSteps: [' 写测试 ', ' 写实现 '],
    selectedCapabilities: [
      { id: 'mock-ghost', reason: '不存在的能力' },
      { id: 'ghost-writer', reason: '未验证能力' },
      { id: 'tdd', reason: '   ' },
      { id: 'read', reason: ' 读取文件 ' },
      { id: 'standard', reason: '标准预设' },
      { id: 'prompt-batching', reason: '超出上限' },
      { id: 'read', reason: '重复引用' },
    ],
    acceptanceCriteria: [' 验收 '],
    gaps: [],
  };
  const sanitized = sanitizeDraftPayload(dirty, index);
  assert.deepEqual(
    sanitized.selectedCapabilities.map((c) => c.id),
    ['tdd', 'read', 'standard'],
  );
  for (const item of sanitized.selectedCapabilities) {
    assert.equal(typeof item.reason, 'string');
    assert.ok(item.reason.trim().length > 0);
  }
  assert.ok(sanitized.constraints.length > 0);
  assert.ok(sanitized.recommendedSteps.length > 0);
  assert.ok(sanitized.acceptanceCriteria.length > 0);
  assert.ok(
    sanitized.gaps.some((gap) => gap.includes('已移除未验证能力引用')),
    'gaps must explain removed invalid references',
  );
  assert.ok(sanitized.gaps.some((gap) => gap.includes('已移除超出数量上限的能力引用')));
  const serialized = JSON.stringify(sanitized);
  assert.ok(!serialized.includes('mock-ghost'));
  assert.ok(!serialized.includes('ghost-writer'));
  assert.ok(!serialized.includes('prompt-batching'));

  const revalidated = validateDraftPayload(sanitized, index);
  assert.equal(revalidated.valid, true);
  assert.deepEqual(revalidated.errors, []);
  assert.deepEqual(revalidated.unknownCapabilityIds, []);

  const stricter = sanitizeDraftPayload(dirty, index, { maxCapabilities: 1 });
  assert.deepEqual(
    stricter.selectedCapabilities.map((c) => c.id),
    ['tdd'],
  );
  assert.equal(validateDraftPayload(stricter, index, { maxCapabilities: 1 }).valid, true);
});

test('sanitizeDraftPayload: 空/畸形输入补全为可校验、可渲染 payload', () => {
  const index = getFixtureIndex();
  const empty = sanitizeDraftPayload(
    {
      goal: '',
      constraints: [],
      recommendedSteps: [],
      selectedCapabilities: [],
      acceptanceCriteria: [],
      gaps: [],
    },
    index,
    { requestText: '  帮我整理需求  ' },
  );
  assert.equal(empty.goal, '帮我整理需求');
  assert.ok(empty.constraints.length >= 2);
  assert.equal(empty.recommendedSteps.length, 3);
  assert.ok(empty.acceptanceCriteria.length >= 1);
  assert.deepEqual(empty.selectedCapabilities, []);
  assert.ok(empty.gaps.some((gap) => gap.includes('本地能力索引中没有找到足够相关的已安装能力')));
  const check = validateDraftPayload(empty, index);
  assert.equal(check.valid, true);
  assert.deepEqual(check.errors, []);

  const fromBrokenString = sanitizeDraftPayload('not json at all', index, {
    requestText: '原始请求',
  });
  assert.equal(fromBrokenString.goal, '原始请求');
  assert.equal(validateDraftPayload(fromBrokenString, index).valid, true);

  const onlyUnknown = sanitizeDraftPayload(
    makeValidPayload({
      selectedCapabilities: [{ id: 'mock-only-unknown', reason: '虚构' }],
      gaps: [],
    }),
    index,
    { requestText: '原始请求' },
  );
  assert.deepEqual(onlyUnknown.selectedCapabilities, []);
  assert.ok(onlyUnknown.gaps.length > 0);
  assert.ok(!JSON.stringify(onlyUnknown).includes('mock-only-unknown'));
  assert.equal(validateDraftPayload(onlyUnknown, index).valid, true);
});

test('composeDraftText: 输出固定章节、列表与能力行格式', () => {
  const cards = getFixtureCards();
  const tdd = cards.find((c) => c.id === 'tdd');
  const payload = makeValidPayload();
  const text = composeDraftText(payload, new Map([['tdd', tdd]]));

  for (const section of REQUIRED_DRAFT_SECTIONS) {
    assert.ok(text.includes(`## ${section}\n`), `missing section heading ${section}`);
  }
  assert.ok(text.includes('用 TDD 开发登录功能'));
  assert.ok(text.includes('只使用本地已验证且已登记的能力；未确认前不执行任务'));
  assert.ok(text.includes('1. 明确目标'));
  assert.ok(text.includes('2. 调用 tdd 技能'));
  assert.ok(text.includes('1. 交付物完整'));
  assert.ok(
    text.includes(
      '- [skill] test-driven-development（tdd）：检索命中: tdd, 测试；调用方式：skill://tdd',
    ),
  );
  assert.ok(text.includes('## 能力缺口与说明\n\n- 无'));
  assert.ok(!text.includes('```'));
  assert.equal(validateDraftText(text).valid, true);

  // 也支持普通对象作为 cardsById。
  const fromObject = composeDraftText(payload, { tdd });
  assert.equal(fromObject, text);
});

test('composeDraftText: 未选择能力时写出无能力占位并通过结构校验', () => {
  const payload = makeValidPayload({
    selectedCapabilities: [],
    gaps: ['本地能力索引中没有找到足够相关的已安装能力，未硬凑；如需专用能力请先安装并登记。'],
  });
  const text = composeDraftText(payload, new Map());
  assert.ok(text.includes('- 无（未硬凑；见能力缺口）'));
  assert.ok(
    text.includes(
      '- 本地能力索引中没有找到足够相关的已安装能力，未硬凑；如需专用能力请先安装并登记。',
    ),
  );
  assert.ok(!text.includes('- ['));
  assert.equal(validateDraftText(text).valid, true);
});

test('validateDraftText: 允许章节标题后带冒号/空格，且能检测缺失或空章节', () => {
  const base = [
    '## 目标',
    '完成需求',
    '',
    '## 约束',
    '1. 保留原始目标',
    '',
    '## 推荐步骤',
    '1. 明确目标',
    '',
    '## 所选能力与理由',
    '- 无（未硬凑；见能力缺口）',
    '',
    '## 验收标准',
    '1. 交付物完整',
    '',
    '## 能力缺口与说明',
    '- 无',
  ].join('\n');
  assert.deepEqual(validateDraftText(base), { valid: true, errors: [] });

  const withColons = REQUIRED_DRAFT_SECTIONS.map(
    (section) => `## ${section}：  \n内容`,
  ).join('\n\n');
  assert.deepEqual(validateDraftText(withColons), { valid: true, errors: [] });

  const missing = base.replace('## 验收标准', '验收标准');
  const missingResult = validateDraftText(missing);
  assert.equal(missingResult.valid, false);
  assert.ok(missingResult.errors.includes('missing-section:验收标准'));

  const emptySection = base.replace('## 目标\n完成需求', '## 目标\n   ');
  const emptyResult = validateDraftText(emptySection);
  assert.equal(emptyResult.valid, false);
  assert.ok(emptyResult.errors.includes('empty-section:目标'));

  for (const bad of ['', '   ', null, 123]) {
    const result = validateDraftText(bad);
    assert.equal(result.valid, false);
    assert.ok(result.errors.includes('invalid-text'));
  }
});

test('buildFallbackDraft: 无候选时诚实说明缺口并保持结构与校验通过', () => {
  const index = getFixtureIndex();
  const fallback = buildFallbackDraft('  整理发布清单  ', []);
  const { payload, draftText } = fallback;

  assert.equal(payload.goal, '整理发布清单');
  assert.ok(
    payload.constraints.includes('只使用本地已验证且已登记的能力；未确认前不执行任务'),
  );
  assert.ok(payload.constraints.includes('若没有合适能力，明确标注能力缺口，不硬凑'));
  assert.equal(payload.recommendedSteps.length, 3);
  assert.deepEqual(payload.selectedCapabilities, []);
  assert.ok(payload.acceptanceCriteria.length >= 1);
  assert.ok(
    payload.acceptanceCriteria.some((item) => item.includes('交付物完整')),
  );
  assert.ok(
    payload.acceptanceCriteria.some((item) => item.includes('结构与用户需求一致')),
  );
  assert.ok(
    payload.acceptanceCriteria.some((item) => item.includes('能力引用均来自本地已验证索引')),
  );
  assert.deepEqual(payload.gaps, [
    '本地能力索引中没有找到足够相关的已安装能力，未硬凑；如需专用能力请先安装并登记。',
  ]);
  assert.equal(fallback.metadata.generationMode, 'fallback');
  assert.deepEqual(fallback.selectedCapabilities, []);
  assert.equal(validateDraftText(draftText).valid, true);
  assert.equal(validateDraftPayload(payload, index).valid, true);
});

test('buildFallbackDraft: 按阈值与相关性最多选择 2 个能力，低于阈值不硬凑', () => {
  const cards = getFixtureCards();
  const byId = Object.fromEntries(cards.map((c) => [c.id, c]));
  const candidates = [
    { card: byId['read'], score: 6, matchedTerms: ['read', '读取文件'], reason: 'stub' },
    {
      card: byId['standard'],
      score: 9,
      matchedTerms: ['standard', '标准预设'],
      reason: 'stub',
    },
    { card: byId['tdd'], score: 7.5, matchedTerms: ['tdd', '测试驱动'], reason: 'stub' },
    { card: byId['skill-repo'], score: 5.99, matchedTerms: ['skill'], reason: 'stub' },
  ];
  const fallback = buildFallbackDraft('用 TDD 开发登录功能', candidates);
  assert.deepEqual(
    fallback.payload.selectedCapabilities.map((c) => c.id),
    ['standard', 'tdd'],
  );
  for (const selected of fallback.payload.selectedCapabilities) {
    assert.ok(selected.reason.startsWith('检索命中: '));
  }
  assert.ok(fallback.payload.selectedCapabilities[1].reason.includes('tdd'));
  assert.ok(fallback.payload.selectedCapabilities[1].reason.includes('测试驱动'));
  assert.deepEqual(
    fallback.selectedCapabilities.map((c) => c.id),
    ['standard', 'tdd'],
  );
  assert.equal(fallback.selectedCapabilities[0].name, 'standard');
  assert.equal(fallback.selectedCapabilities[0].type, 'preset');
  assert.equal(fallback.selectedCapabilities[0].invocation, 'preset://standard');
  assert.ok(
    fallback.payload.gaps.includes('如任务需要候选之外的能力，请在执行前先安装并登记。'),
  );
  assert.equal(validateDraftPayload(fallback.payload, getFixtureIndex()).valid, true);
  assert.equal(validateDraftText(fallback.draftText).valid, true);

  const noneAtDefaultThreshold = buildFallbackDraft(
    '没有足够相关的候选',
    [{ card: byId['read'], score: 5.99, matchedTerms: ['read'], reason: 'stub' }],
  );
  assert.deepEqual(noneAtDefaultThreshold.payload.selectedCapabilities, []);
  assert.deepEqual(noneAtDefaultThreshold.payload.gaps, [
    '本地能力索引中没有找到足够相关的已安装能力，未硬凑；如需专用能力请先安装并登记。',
  ]);

  // A weak incidental match must not be appended to a strong primary match.
  const outlier = buildFallbackDraft('用 TDD 修复排序函数的 bug，先写一个失败测试', [
    { card: byId['tdd'], score: 87.99, matchedTerms: ['tdd', '测试'], reason: 'stub' },
    { card: byId['skill-repo'], score: 9.21, matchedTerms: ['排序'], reason: 'stub' },
  ]);
  assert.deepEqual(outlier.payload.selectedCapabilities.map((c) => c.id), ['tdd']);

  const lowered = buildFallbackDraft(
    '降低阈值',
    [{ card: byId['read'], score: 5.99, matchedTerms: ['read'], reason: 'stub' }],
    { fallbackMinScore: 5.5 },
  );
  assert.deepEqual(
    lowered.payload.selectedCapabilities.map((c) => c.id),
    ['read'],
  );
  assert.equal(lowered.payload.gaps[0].startsWith('如任务需要候选之外的'), true);
});

test('buildFallbackDraft: 使用真实检索结果时选择 tdd 且结果确定', () => {
  const index = getFixtureIndex();
  const request = '用 TDD 测试驱动开发，先写失败测试再写实现';
  const results = retrieveCapabilities(index, request);
  assert.ok(results.length > 0);
  assert.ok(results[0].score >= 6, `tdd score should reach fallback threshold, got ${results[0].score}`);

  const first = buildFallbackDraft(request, results);
  const second = buildFallbackDraft(request, results);
  assert.deepEqual(first, second);
  assert.ok(first.payload.selectedCapabilities.some((c) => c.id === 'tdd'));
  const tddSelected = first.payload.selectedCapabilities.find((c) => c.id === 'tdd');
  assert.ok(tddSelected.reason.startsWith('检索命中: '));
  assert.ok(tddSelected.reason.includes('tdd'));
  assert.equal(validateDraftText(first.draftText).valid, true);
});

test('buildFallbackDraft: goal 截断到 500 字且草稿仍可编辑、通过校验', () => {
  const longRequest = '需求'.repeat(300);
  const fallback = buildFallbackDraft(`  ${longRequest}  `, []);
  assert.equal(fallback.payload.goal.length, 500);
  assert.equal(validateDraftText(fallback.draftText).valid, true);
  const custom = buildFallbackDraft(longRequest, [], { maxGoalLength: 50 });
  assert.equal(custom.payload.goal.length, 50);
});

function makeStubLlm(responses) {
  const calls = [];
  const llm = async (messages, options) => {
    calls.push({ messages, options });
    const index = calls.length - 1;
    const next = responses[index] ?? responses[responses.length - 1];
    if (next instanceof Error) throw next;
    if (typeof next === 'function') return next(messages, options);
    return next;
  };
  llm.calls = calls;
  return llm;
}

function fixtureSelectableIds() {
  return getFixtureCards()
    .filter((card) => card.verified === true && card.recommendable === true)
    .map((card) => card.id);
}

test('generateDraft: stub llm 正常路径返回完整字段且结构有效', async () => {
  const index = getFixtureIndex();
  const requestText = '用 TDD 开发登录功能';
  const payload = makeValidPayload();
  const usage = { promptTokens: 120, completionTokens: 80, totalTokens: 200 };
  const llm = makeStubLlm([{ text: JSON.stringify(payload), usage }]);

  const result = await generateDraft({ requestText, index, llm });

  assert.equal(llm.calls.length, 1);
  assert.equal(llm.calls[0].messages.length, 2);
  assert.equal(llm.calls[0].messages[0].role, 'system');
  assert.equal(llm.calls[0].messages[1].role, 'user');
  assert.ok(llm.calls[0].options.signal instanceof AbortSignal);
  assert.ok(!llm.calls[0].messages[1].content.includes('sourcePath'));

  assert.match(result.draftId, /^draft-/);
  assert.ok(!Number.isNaN(Date.parse(result.generatedAt)));
  assert.equal(result.requestText, requestText);
  assert.equal(
    result.requestTextHash,
    'sha256:' + createHash('sha256').update(requestText, 'utf8').digest('hex'),
  );
  assert.equal(validateDraftText(result.draftText).valid, true);
  assert.deepEqual(result.structured, payload);
  assert.deepEqual(result.constraints, payload.constraints);
  assert.deepEqual(result.recommendedSteps, payload.recommendedSteps);
  assert.deepEqual(result.acceptanceCriteria, payload.acceptanceCriteria);
  assert.deepEqual(result.gaps, payload.gaps);
  assert.deepEqual(result.selectedCapabilities, [
    {
      id: 'tdd',
      type: 'skill',
      name: 'test-driven-development',
      purpose: getFixtureCards().find((c) => c.id === 'tdd').purpose,
      invocation: 'skill://tdd',
      reason: '检索命中: tdd, 测试',
    },
  ]);
  assert.equal(result.generationMode, 'llm');
  assert.equal(typeof result.latencyMs, 'number');
  assert.ok(result.latencyMs >= 0);
  assert.deepEqual(result.tokens, usage);
  assert.ok(result.retrieval.candidateCount > 0);
  assert.ok(result.retrieval.candidateIds.includes('tdd'));
  assert.equal(result.retrieval.candidateCount, result.retrieval.candidateIds.length);
  assert.equal(result.retrieval.topScores.length, result.retrieval.candidateCount);
  assert.equal(result.unknownCapabilityReferences, 0);
  assert.equal(result.rawUnknownCapabilityReferences, 0);
  assert.equal(result.schemaRetries, 0);
  assert.deepEqual(result.validationErrors, []);
  assert.equal(result.schemaValid, true);
  assert.deepEqual(result.validation, { valid: true, errors: [] });
  assert.equal(result.promptVersion, 'v1');
});

test('generateDraft: 接受代码块包裹的 JSON 且无 usage 时 tokens 为 null', async () => {
  const index = getFixtureIndex();
  const payload = makeValidPayload();
  const llm = makeStubLlm([
    { text: '```json\n' + JSON.stringify(payload) + '\n```' },
  ]);
  const result = await generateDraft({
    requestText: '用 TDD 开发登录功能',
    index,
    llm,
  });
  assert.equal(result.generationMode, 'llm');
  assert.equal(result.tokens, null);
  assert.equal(result.schemaValid, true);
  assert.equal(validateDraftText(result.draftText).valid, true);
});

test('generateDraft: 未知能力 id 经一次修复成功，最终零无效引用', async () => {
  const index = getFixtureIndex();
  const requestText = '用 TDD 开发登录功能';
  const badPayload = makeValidPayload({
    selectedCapabilities: [{ id: 'mock-ghost', reason: '模型虚构的能力' }],
  });
  const goodPayload = makeValidPayload({
    selectedCapabilities: [{ id: 'tdd', reason: '修复后选择 tdd' }],
  });
  const llm = makeStubLlm([
    { text: JSON.stringify(badPayload), usage: { totalTokens: 11 } },
    { text: JSON.stringify(goodPayload), usage: { totalTokens: 7 } },
  ]);

  const result = await generateDraft({ requestText, index, llm });

  assert.equal(llm.calls.length, 2);
  const repairText = llm.calls[1].messages
    .map((message) => message.content)
    .join('\n');
  assert.ok(repairText.includes('unknown-capability-id:mock-ghost'));
  assert.ok(repairText.includes('用 TDD 开发登录功能'));
  assert.ok(repairText.includes('严格 JSON'));
  assert.equal(result.generationMode, 'llm-repaired');
  assert.equal(result.schemaRetries, 1);
  assert.equal(result.rawUnknownCapabilityReferences, 1);
  // The published draft never references an unknown capability; raw model
  // output is reported separately for evaluation.
  assert.equal(result.unknownCapabilityReferences, 0);
  assert.equal(result.schemaValid, true);
  assert.deepEqual(result.validationErrors, []);
  assert.deepEqual(result.validation, { valid: true, errors: [] });
  assert.deepEqual(
    result.selectedCapabilities.map((c) => c.id),
    ['tdd'],
  );
  assert.ok(!JSON.stringify(result.structured).includes('mock-ghost'));
  assert.ok(!result.draftText.includes('mock-ghost'));
  assert.equal(validateDraftText(result.draftText).valid, true);
  assert.deepEqual(result.tokens, { totalTokens: 7 });
});

test('generateDraft: 首次非法 JSON 经修复成功也记为 llm-repaired 且 raw 未知数为 0', async () => {
  const index = getFixtureIndex();
  const goodPayload = makeValidPayload();
  const llm = makeStubLlm([
    { text: 'this is not json' },
    { text: JSON.stringify(goodPayload) },
  ]);
  const result = await generateDraft({
    requestText: '用 TDD 开发登录功能',
    index,
    llm,
  });
  assert.equal(llm.calls.length, 2);
  assert.ok(
    llm.calls[1].messages
      .map((message) => message.content)
      .join('\n')
      .includes('invalid-json'),
  );
  assert.equal(result.generationMode, 'llm-repaired');
  assert.equal(result.schemaRetries, 1);
  assert.equal(result.rawUnknownCapabilityReferences, 0);
  assert.equal(result.unknownCapabilityReferences, 0);
  assert.equal(result.schemaValid, true);
});

test('generateDraft: 修复后仍无效或仍含未知 id 时回退 fallback，最终零未知引用', async () => {
  const index = getFixtureIndex();
  const requestText = '用 TDD 测试驱动开发';
  const badPayload = makeValidPayload({
    selectedCapabilities: [{ id: 'mock-ghost', reason: '虚构 1' }],
  });
  const stillBad = makeValidPayload({
    selectedCapabilities: [{ id: 'mock-other', reason: '虚构 2' }],
  });
  const llm = makeStubLlm([
    { text: JSON.stringify(badPayload) },
    { text: JSON.stringify(stillBad) },
  ]);

  const result = await generateDraft({ requestText, index, llm });
  const validIds = new Set(fixtureSelectableIds());

  assert.equal(llm.calls.length, 2);
  assert.equal(result.generationMode, 'fallback');
  assert.equal(result.schemaRetries, 1);
  assert.equal(result.rawUnknownCapabilityReferences, 1);
  assert.equal(result.unknownCapabilityReferences, 0);
  assert.equal(result.schemaValid, true);
  assert.deepEqual(result.validationErrors, []);
  assert.deepEqual(result.validation, { valid: true, errors: [] });
  assert.equal(validateDraftText(result.draftText).valid, true);
  assert.ok(result.selectedCapabilities.length > 0);
  for (const selected of result.selectedCapabilities) {
    assert.ok(validIds.has(selected.id), `unknown selected id ${selected.id}`);
  }
  assert.ok(result.selectedCapabilities.some((c) => c.id === 'tdd'));
  const allText = JSON.stringify({
    draftText: result.draftText,
    structured: result.structured,
    selectedCapabilities: result.selectedCapabilities,
  });
  assert.ok(!allText.includes('mock-ghost'));
  assert.ok(!allText.includes('mock-other'));
  assert.equal(validateDraftPayload(result.structured, index).valid, true);
});

test('generateDraft: options.repairRetries=0 时不进行修复调用并直接 fallback', async () => {
  const index = getFixtureIndex();
  const badPayload = makeValidPayload({
    selectedCapabilities: [{ id: 'mock-ghost', reason: '虚构' }],
  });
  const llm = makeStubLlm([{ text: JSON.stringify(badPayload) }]);
  const result = await generateDraft({
    requestText: '用 TDD 测试驱动开发',
    index,
    llm,
    options: { repairRetries: 0 },
  });
  assert.equal(llm.calls.length, 1);
  assert.equal(result.generationMode, 'fallback');
  assert.equal(result.schemaRetries, 0);
  assert.equal(result.rawUnknownCapabilityReferences, 1);
  assert.equal(result.unknownCapabilityReferences, 0);
  assert.equal(result.schemaValid, true);
  assert.ok(!JSON.stringify(result.structured).includes('mock-ghost'));
  assert.ok(!result.draftText.includes('mock-ghost'));
});

test('generateDraft: llm 抛错时回退确定性 fallback', async () => {
  const index = getFixtureIndex();
  const requestText = '用 TDD 测试驱动开发';
  const llm = makeStubLlm([new Error('network down')]);

  const result = await generateDraft({ requestText, index, llm });
  const validIds = new Set(fixtureSelectableIds());

  assert.equal(llm.calls.length, 1);
  assert.equal(result.generationMode, 'fallback');
  assert.equal(result.tokens, null);
  assert.equal(result.schemaRetries, 0);
  assert.equal(result.rawUnknownCapabilityReferences, 0);
  assert.equal(result.unknownCapabilityReferences, 0);
  assert.equal(result.schemaValid, true);
  assert.deepEqual(result.validation, { valid: true, errors: [] });
  assert.deepEqual(result.validationErrors, []);
  assert.equal(typeof result.latencyMs, 'number');
  assert.ok(result.retrieval.candidateIds.includes('tdd'));
  assert.equal(validateDraftText(result.draftText).valid, true);
  assert.ok(result.selectedCapabilities.length > 0);
  for (const selected of result.selectedCapabilities) {
    assert.ok(validIds.has(selected.id));
  }
});

test('generateDraft: deterministicOnly 与缺少 llm 时直接走 fallback 且不调用 llm', async () => {
  const index = getFixtureIndex();
  const requestText = '用 TDD 测试驱动开发';
  const llm = makeStubLlm([new Error('must not be called')]);

  const deterministic = await generateDraft({
    requestText,
    index,
    llm,
    options: { deterministicOnly: true },
  });
  assert.equal(llm.calls.length, 0);
  assert.equal(deterministic.generationMode, 'fallback');
  assert.equal(deterministic.tokens, null);
  assert.equal(deterministic.rawUnknownCapabilityReferences, 0);
  assert.equal(deterministic.unknownCapabilityReferences, 0);
  assert.equal(deterministic.schemaRetries, 0);
  assert.equal(deterministic.schemaValid, true);
  assert.deepEqual(deterministic.validation, { valid: true, errors: [] });
  assert.deepEqual(deterministic.validationErrors, []);
  assert.equal(typeof deterministic.latencyMs, 'number');
  assert.ok(deterministic.retrieval.candidateCount > 0);
  assert.equal(validateDraftText(deterministic.draftText).valid, true);
  assert.ok(deterministic.selectedCapabilities.some((c) => c.id === 'tdd'));
  assert.equal(validateDraftPayload(deterministic.structured, index).valid, true);

  const noLlm = await generateDraft({
    requestText,
    index: getFixtureCards(),
  });
  assert.equal(noLlm.generationMode, 'fallback');
  assert.equal(noLlm.tokens, null);
  assert.equal(noLlm.schemaValid, true);
  assert.ok(noLlm.retrieval.candidateIds.includes('tdd'));
  assert.equal(validateDraftText(noLlm.draftText).valid, true);
});

test('generateDraft: 超时通过 AbortController 取消并回退', async () => {
  const index = getFixtureIndex();
  let receivedSignal = null;
  let aborted = false;
  const llm = (messages, options) => {
    receivedSignal = options.signal;
    options.signal.addEventListener('abort', () => {
      aborted = true;
    });
    return new Promise(() => {});
  };
  const startedAt = Date.now();
  const result = await generateDraft({
    requestText: '用 TDD 测试驱动开发',
    index,
    llm,
    options: { timeoutMs: 25 },
  });
  const elapsed = Date.now() - startedAt;
  assert.ok(receivedSignal instanceof AbortSignal);
  assert.equal(aborted, true);
  assert.ok(elapsed < 2000, `timeout fallback took too long: ${elapsed}ms`);
  assert.equal(result.generationMode, 'fallback');
  assert.equal(result.schemaValid, true);
  assert.equal(result.rawUnknownCapabilityReferences, 0);
  assert.equal(result.unknownCapabilityReferences, 0);
  assert.equal(validateDraftText(result.draftText).valid, true);
});

test('generateDraft: 空请求或非字符串 requestText 抛出 TypeError 且不调用 llm', async () => {
  const index = getFixtureIndex();
  const llm = makeStubLlm([new Error('must not be called')]);
  for (const requestText of ['', '   \n\t ', null, undefined, 42, {}]) {
    await assert.rejects(
      generateDraft({ requestText, index, llm }),
      TypeError,
      `expected TypeError for ${String(requestText)}`,
    );
  }
  assert.equal(llm.calls.length, 0);
});
