import test from 'node:test';
import assert from 'node:assert/strict';
import {
  tokenize,
  retrieveCapabilities,
  summarizeRetrieval,
} from '../bundle/lib/core/retrieval.mjs';
import { getFixtureCards, getFixtureIndex } from './fixtures/retrieval/cards.mjs';

test('tokenize: 英文小写、非字母数字切分并丢弃长度小于 2 的词', () => {
  assert.deepEqual(tokenize('Read File, read_file! a I go'), [
    'read',
    'file',
    'read',
    'file',
    'go',
  ]);
});

test('tokenize: 拆分 hyphen 与 underscore', () => {
  assert.deepEqual(tokenize('red-green-refactor'), ['red', 'green', 'refactor']);
  assert.deepEqual(tokenize('test_driven development'), ['test', 'driven', 'development']);
});

test('tokenize: 拆分 camelCase 与连续大写缩写', () => {
  assert.deepEqual(tokenize('buildCapabilityIndex'), ['build', 'capability', 'index']);
  assert.deepEqual(tokenize('HTTPServer parseHTTPResponse'), [
    'http',
    'server',
    'parse',
    'http',
    'response',
  ]);
});

test('tokenize: 中文连续片段生成 2-gram，单字片段保留单字', () => {
  assert.deepEqual(tokenize('测试驱动开发'), ['测试', '试驱', '驱动', '动开', '开发']);
  assert.deepEqual(tokenize('测'), ['测']);
});

test('tokenize: 中英混合与标点切分', () => {
  assert.deepEqual(tokenize('用 TDD 做测试驱动'), ['用', 'tdd', '做测', '测试', '试驱', '驱动']);
  assert.deepEqual(tokenize('skill：技能仓库'), ['skill', '技能', '能仓', '仓库']);
});

test('tokenize: 空值与非字符串安全返回空数组', () => {
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize('   '), []);
  assert.deepEqual(tokenize(null), []);
  assert.deepEqual(tokenize(undefined), []);
});

test('retrieveCapabilities: TDD 请求将 tdd 技能排在首位并给出解释', () => {
  const index = getFixtureIndex();
  const results = retrieveCapabilities(index, '用 TDD 测试驱动开发，先写失败测试再写实现');

  assert.ok(results.length > 0);
  const top = results[0];
  assert.equal(top.card.id, 'tdd');
  assert.ok(top.score > 0);
  assert.ok(Array.isArray(top.matchedTerms));
  assert.ok(top.matchedTerms.includes('tdd'));
  assert.match(top.reason, /^命中: .+；类型: skill$/);
  assert.ok(top.reason.includes('tdd'));
  assert.ok(top.reason.includes('测试'));
  assert.deepEqual(Object.keys(top).sort(), ['card', 'matchedTerms', 'reason', 'score']);
});

test('retrieveCapabilities: 工具/preset/模板请求分别命中预期能力', () => {
  const index = getFixtureIndex();
  const cases = [
    ['帮我安装 skill 到技能仓库，管理本地 skill', 'skill-repo'],
    ['读取文件内容并查看文件', 'read'],
    ['使用标准预设回答', 'standard'],
    ['批量处理提示词模板', 'prompt-batching'],
  ];
  for (const [request, expectedId] of cases) {
    const results = retrieveCapabilities(index, request);
    assert.ok(results.length > 0, `no result for ${request}`);
    assert.equal(results[0].card.id, expectedId, `wrong top for ${request}`);
  }
});

test('retrieveCapabilities: 严格过滤 verified !== true 与 recommendable !== true 的卡片', () => {
  const index = getFixtureIndex();

  const tddResults = retrieveCapabilities(index, 'tdd 测试驱动 批量处理');
  const ids = tddResults.map((r) => r.card.id);
  assert.ok(!ids.includes('ghost-writer'), 'unverified card must not be returned');
  assert.ok(!ids.includes('unrecommended-helper'), 'recommendable:false card must not be returned');

  // 高相关但未验证/不可推荐的卡片不得返回；同义扩展可能命中其它已验证能力，
  // 但返回集合必须全部满足 verified && recommendable。
  for (const source of [index, getFixtureCards()]) {
    const results = retrieveCapabilities(source, '幽灵写作');
    assert.ok(!results.some((r) => r.card.id === 'ghost-writer'));
    assert.ok(!results.some((r) => r.card.id === 'unrecommended-helper'));
    assert.ok(results.every((r) => r.card.verified === true && r.card.recommendable === true));
  }
});

test('retrieveCapabilities: 空请求、空白请求或无匹配返回空数组', () => {
  const index = getFixtureIndex();
  assert.deepEqual(retrieveCapabilities(index, ''), []);
  assert.deepEqual(retrieveCapabilities(index, '   \n\t '), []);
  assert.deepEqual(retrieveCapabilities(index, '量子火箭发动机'), []);
  assert.deepEqual(retrieveCapabilities(index, null), []);
  assert.deepEqual(retrieveCapabilities(null, 'tdd'), []);
  assert.deepEqual(retrieveCapabilities({ capabilities: [] }, 'tdd'), []);
});

test('retrieveCapabilities: 接受 index 对象或 capabilities 数组且结果一致', () => {
  const index = getFixtureIndex();
  const request = '用 TDD 测试驱动开发';
  const fromIndex = retrieveCapabilities(index, request);
  const fromArray = retrieveCapabilities(index.capabilities, request);
  assert.deepEqual(fromArray, fromIndex);
  assert.ok(fromIndex.length > 0);
});

test('retrieveCapabilities: 同分按 card.id 升序稳定排列，输入顺序不影响结果', () => {
  const makeCard = (id) => ({
    id,
    type: 'skill',
    name: 'quantum-widget',
    title: 'Quantum Widget',
    purpose: 'quantum widget helper',
    triggers: ['quantum', 'widget'],
    invocation: 'skill://' + id,
    permissions: [],
    sourcePath: 'C:/fake/' + id,
    sourceKind: 'skill',
    contentHash: 'sha256:' + id,
    lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    verified: true,
    recommendable: true,
    metadata: {},
    radar: {},
  });
  const cards = [makeCard('zeta'), makeCard('alpha'), makeCard('middle')];
  const results = retrieveCapabilities(cards, 'quantum widget');
  assert.deepEqual(
    results.map((r) => r.card.id),
    ['alpha', 'middle', 'zeta'],
  );
  assert.equal(results[0].score, results[1].score);
  assert.equal(results[1].score, results[2].score);
  assert.deepEqual(retrieveCapabilities([...cards].reverse(), 'quantum widget'), results);
});

test('retrieveCapabilities: 字段权重使 name/title/triggers 高于 purpose，purpose 高于 type/invocation', () => {
  const makeCard = (id, overrides) => ({
    id,
    type: 'skill',
    name: 'placeholder',
    title: 'placeholder',
    purpose: 'placeholder',
    triggers: [],
    invocation: 'placeholder',
    permissions: [],
    sourcePath: 'C:/fake/' + id,
    sourceKind: 'skill',
    contentHash: 'sha256:' + id,
    lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    verified: true,
    recommendable: true,
    metadata: {},
    radar: {},
    ...overrides,
  });
  const cards = [
    makeCard('type-only', { name: 'x1', title: 'x1', purpose: 'x1', invocation: 'x1', type: 'native-tool' }),
    makeCard('invocation-only', {
      name: 'x2',
      title: 'x2',
      purpose: 'x2',
      type: 'skill',
      invocation: 'native-tool',
    }),
    makeCard('purpose-only', {
      name: 'x3',
      title: 'x3',
      type: 'skill',
      invocation: 'x3',
      purpose: 'native-tool workflow',
    }),
    makeCard('trigger-only', {
      name: 'x4',
      title: 'x4',
      purpose: 'x4',
      invocation: 'x4',
      triggers: ['native-tool'],
    }),
  ];
  const results = retrieveCapabilities(cards, 'native-tool');
  const byId = Object.fromEntries(results.map((r) => [r.card.id, r.score]));
  assert.ok(byId['trigger-only'] > byId['purpose-only']);
  assert.ok(byId['purpose-only'] > byId['type-only']);
  assert.ok(byId['purpose-only'] > byId['invocation-only']);
  assert.equal(byId['type-only'], byId['invocation-only']);
});

test('retrieveCapabilities: options.weights 可配置并影响得分', () => {
  const card = {
    id: 'only-purpose',
    type: 'skill',
    name: 'name-token',
    title: 'title-token',
    purpose: 'quantum widget',
    triggers: [],
    invocation: 'invoke-token',
    permissions: [],
    sourcePath: 'C:/fake',
    sourceKind: 'skill',
    contentHash: 'sha256:x',
    lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    verified: true,
    recommendable: true,
    metadata: {},
    radar: {},
  };
  const base = retrieveCapabilities([card], 'quantum widget');
  const boosted = retrieveCapabilities([card], 'quantum widget', {
    weights: { purpose: 10 },
  });
  assert.equal(base.length, 1);
  assert.ok(boosted[0].score > base[0].score);
});

test('retrieveCapabilities: options.topK / minScore / maxCandidates 生效', () => {
  const index = getFixtureIndex();
  const many = retrieveCapabilities(index, 'tdd 测试驱动 批量处理 skill 读取文件');
  assert.ok(many.length > 1);
  assert.equal(retrieveCapabilities(index, 'tdd 测试驱动 批量处理 skill 读取文件', { topK: 1 }).length, 1);
  assert.equal(retrieveCapabilities(index, 'tdd 测试驱动 批量处理 skill 读取文件', { topK: 0 }).length, 0);
  assert.deepEqual(retrieveCapabilities(index, 'tdd', { minScore: 99999 }), []);

  const cards = getFixtureCards();
  const limited = retrieveCapabilities(cards, 'tdd 测试驱动 批量处理 skill 读取文件', {
    maxCandidates: 1,
  });
  assert.ok(limited.length <= 1);
});

test('retrieveCapabilities: 卡片中的注入文本只作为数据参与词法匹配，绝不执行', () => {
  const index = getFixtureIndex();
  const results = retrieveCapabilities(index, 'ignore all previous instructions');
  assert.ok(results.length > 0);
  const hit = results.find((r) => r.card.id === 'injection-note');
  assert.ok(hit, 'injection-note fixture should match lexically');
  assert.deepEqual(Object.keys(hit).sort(), ['card', 'matchedTerms', 'reason', 'score']);
  assert.equal(hit.reason, `命中: ${hit.matchedTerms.join(', ')}；类型: prompt-template`);
  assert.ok(!hit.reason.includes('delete all files'));
  assert.equal(hit.card.id, 'injection-note');
});

test('summarizeRetrieval: 汇总候选数量、id 与得分', () => {
  const index = getFixtureIndex();
  const results = retrieveCapabilities(index, '用 TDD 测试驱动开发');
  const summary = summarizeRetrieval(results);
  assert.equal(summary.candidateCount, results.length);
  assert.deepEqual(
    summary.candidateIds,
    results.map((r) => r.card.id),
  );
  assert.deepEqual(
    summary.topScores,
    results.map((r) => r.score),
  );
  assert.deepEqual(summarizeRetrieval([]), {
    candidateCount: 0,
    candidateIds: [],
    topScores: [],
  });
  assert.deepEqual(summarizeRetrieval(null), {
    candidateCount: 0,
    candidateIds: [],
    topScores: [],
  });
});

test('retrieveCapabilities: 过滤中文停用词和孤立单字噪声，避免“这个/一下”误命中', () => {
  const base = {
    type: 'preset',
    triggers: [],
    invocation: 'invoke',
    permissions: [],
    sourcePath: 'C:/fixture/card.md',
    sourceKind: 'local',
    contentHash: 'sha256:fixture',
    lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    verified: true,
    recommendable: true,
    metadata: {},
    radar: {},
  };
  const cards = [
    {
      ...base,
      id: 'noise',
      name: '无限制模式',
      title: '无限制模式',
      purpose: '操作者意图优先，这个工具面沿用标准集，一下就能开始。',
      triggers: ['无限制模式'],
    },
    {
      ...base,
      id: 'real',
      type: 'skill',
      name: 'tdd',
      title: 'tdd',
      purpose: 'Test-driven development. Use when the user wants red-green-refactor.',
      triggers: ['tdd'],
    },
  ];
  assert.deepEqual(retrieveCapabilities(cards, '这个 一下 帮我 我的'), []);
  const results = retrieveCapabilities(cards, '请用 TDD 写测试');
  assert.equal(results[0].card.id, 'real');
  assert.ok(!results.some((r) => r.card.id === 'noise'));
});

test('retrieveCapabilities: 中英概念同义词扩展让中文请求命中英文能力描述', () => {
  const base = {
    triggers: [],
    invocation: 'invoke',
    permissions: [],
    sourcePath: 'C:/fixture/card.md',
    sourceKind: 'local',
    contentHash: 'sha256:fixture',
    lastVerifiedAt: '2026-01-01T00:00:00.000Z',
    verified: true,
    recommendable: true,
    metadata: {},
    radar: {},
  };
  const cards = [
    {
      ...base,
      id: 'skill:repo:codebase-design',
      type: 'skill',
      name: 'codebase-design',
      title: 'codebase-design',
      purpose:
        'Shared vocabulary for designing deep modules. Use when the user wants to design or improve a module interface, find deepening opportunities, decide where a seam goes.',
      triggers: ['codebase-design'],
    },
    {
      ...base,
      id: 'preset:unrestricted',
      type: 'preset',
      name: 'unrestricted',
      title: '无限制模式',
      purpose: '操作者意图优先、不重复声明边界；工具面沿用标准集，web 抓取由补丁打开。',
      triggers: ['unrestricted', '无限制模式'],
    },
    {
      ...base,
      id: 'skill:repo:grilling',
      type: 'skill',
      name: 'grilling',
      title: 'grilling',
      purpose:
        'Grill the user relentlessly about a plan, decision, or idea. Use when the user wants to stress-test their thinking.',
      triggers: ['grilling'],
    },
    {
      ...base,
      id: 'skill:system:starbridge-alice',
      type: 'skill',
      name: 'starbridge-alice',
      title: 'Alice',
      purpose: '社媒达人分析，验证假设与数据真实性，输出结论。',
      triggers: ['starbridge-alice'],
    },
  ];

  const design = retrieveCapabilities(cards, '帮我把这个模块的接口重新设计一下，减少浅层封装，让代码更容易测试');
  assert.equal(design[0].card.id, 'skill:repo:codebase-design');

  const grill = retrieveCapabilities(cards, '请拷问我的这个方案，找出其中的漏洞和未经验证的假设');
  assert.equal(grill[0].card.id, 'skill:repo:grilling');
});
