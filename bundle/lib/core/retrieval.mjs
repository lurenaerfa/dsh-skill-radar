// Deterministic lexical capability retrieval (no network, no embeddings).

const CJK_RANGES = /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]/;
const ASCII_ALNUM = /[A-Za-z0-9]/;

const CJK_STOP_CHARS = new Set(
  Array.from('的了么吗呢啊吧呀哦嗯我你他她它这那哪谁请帮把在是和与及或等就也都更再又还只才该其之此个'),
);

// Function words / request boilerplate that carry no capability signal.
const QUERY_STOPWORDS = new Set([
  // English
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are', 'be',
  'this', 'that', 'it', 'as', 'at', 'by', 'from', 'when', 'use', 'using', 'user', 'wants',
  'want', 'can', 'you', 'your', 'please', 'help', 'me', 'my', 'about', 'into', 'than', 'then',
  'so', 'if', 'not', 'no', 'do', 'does', 'did', 'has', 'have', 'had', 'will', 'would',
  'could', 'should', 'may', 'might', 'must', 'there', 'their', 'them', 'they', 'we', 'our',
  'us', 'he', 'she', 'his', 'her', 'its', 'but', 'also', 'more', 'most', 'some', 'any', 'all',
  'just', 'only', 'very', 'too', 'up', 'out', 'over', 'under', 'again', 'once', 'here', 'what',
  'which', 'who', 'whom', 'whose', 'how', 'why', 'where', 'while', 'after', 'before', 'during',
  'between', 'through', 'because', 'both', 'each', 'few', 'other', 'such', 'own', 'same',
  // Chinese bigrams that appear in requests but not in capability cards
  '一下', '一个', '一些', '什么', '怎么', '如何', '是否', '已经', '没有', '不要', '不能', '不会',
  '应该', '可能', '因为', '所以', '但是', '而且', '并且', '通过', '关于', '对于', '为了',
  '我们', '你们', '他们', '她们', '它们', '以及', '或者', '然后', '如果', '只是', '就是',
  '还是', '还有', '这样', '那样', '这里', '那里', '时候', '的话', '来说', '来看', '用来',
  '作为', '用于', '需要', '进行', '使用', '可以', '这个', '那个', '这种', '那种', '同时',
  '不过', '然而', '因此', '于是', '另外', '此外', '包括', '包含', '相关', '有关', '对应',
  '如下', '以下', '上述', '找出', '查看', '帮我', '我的', '你的', '他的', '她的', '它的',
  '其中', '所有', '任何', '每个', '有没有', '能不能', '可不可以', '麻烦', '一下',
]);

// Bilingual concept groups. Entries are natural words/phrases; each group is
// tokenized with the same tokenizer before use, so English hyphen/underscore
// and Chinese bigram tokens stay consistent. Expansion is one hop, weighted
// below direct matches (see SYNONYM_WEIGHT).
const SYNONYM_GROUPS_RAW = [
  ['tdd', 'test', 'testing', 'tests', 'red-green-refactor', 'refactor', 'bug', '测试', '测试驱动开发', '红绿', '重构', '失败', '修复'],
  ['codebase', 'design', 'designing', 'module', 'modules', 'interface', 'architecture', 'seam', 'deep', 'deepening', '模块', '接口', '设计', '架构', '重构', '封装', '边界', '浅层', '耦合', '内聚', '抽象', '分层', '代码', '结构', '可测试'],
  ['grill', 'grilling', 'question', 'challenge', 'stress', 'plan', 'decision', 'idea', '拷问', '质疑', '挑战', '审问', '追问', '漏洞', '假设', '方案', '决策', '思路', '想法', '批判', '压力', '风险', '拆解', '问题'],
  ['writing', 'write', 'agents', 'agent', 'skills', 'skill', 'instructions', 'guidelines', 'prose', 'documentation', '规范', '写作', '撰写', '编写', '说明', '文档', '指令', '提示词', '组织', '文字', '文案', '代理', '可读', '技能'],
  ['creator', 'influencer', 'blogger', 'due', 'diligence', 'dd', '社媒', '社交媒体', '达人', '博主', '网红', '创作者', '尽调', '账号', '粉丝', '真实性', '证据', '带货', '公开页', '采集', '数据'],
  ['domain', 'glossary', 'adr', 'terminology', 'modeling', '领域', '术语', '概念', '词汇', '词表', '建模', '架构决策', '决策记录', '记录'],
  ['skill', 'repo', 'registry', 'catalog', 'sync', 'register', '仓库', '索引', '同步', '登记', '编目', '目录', '共享工具', '工具库', '注册', '技能库'],
  ['glob', 'find', 'path', 'paths', 'file', 'files', 'match', 'pattern', '查找', '匹配', '文件', '路径', '模式', '目录', '遍历', '扫描', '列出'],
  ['grep', 'search', 'regex', 'ripgrep', '搜索', '检索', '正则', '匹配', '包含', '内容', '代码'],
  ['apply_patch', 'apply', 'patch', 'edit', 'replace', 'modify', 'change', '修改', '编辑', '补丁', '替换', '更新', '导入', '路径'],
  ['pwsh', 'powershell', 'bash', 'shell', 'command', 'cmd', 'terminal', '终端', '命令', '脚本', '执行', '运行'],
  ['batch', 'batching', 'tools', 'tool', 'run_code', '批量', '批处理', '工具调用', '调用', '并行', '工具'],
  ['preset', 'presets', 'standard', 'mode', 'default', '预设', '模式', '标准', '默认', '助手', '回答'],
  ['prompt', 'template', 'guidance', '提示词', '模板', '指导', '引导'],
  ['read', '读取', '阅读', '查看', '图片', '图像', '文件'],
  ['write', 'create', '写入', '创建', '新建', '保存'],
  ['workflow', 'subagent', 'orchestration', '工作流', '编排', '子代理', '并行', '分工', '委派'],
  ['plan', 'planning', 'todo', 'task', '计划', '规划', '待办', '任务', '清单', '拆解'],
  ['web', 'fetch', 'search', 'research', '网页', '搜索', '抓取', '联网', '研究', '调研', '资料'],
  ['memory', 'recall', 'remember', '记忆', '回忆', '记住', '回顾'],
  ['office', 'docx', 'xlsx', 'pptx', 'pdf', 'document', 'word', 'excel', 'ppt', '文档', '表格', '演示', '幻灯片', '办公'],
  ['cua', 'browser', 'computer', 'gui', '浏览器', '桌面', '点击', '界面', '操作'],
  ['react', 'frontend', 'component', 'performance', 'vercel', '前端', '组件', '性能', '渲染', '最佳实践'],
  ['deploy', 'vercel', 'deployment', '发布', '部署', '上线'],
  ['remotion', 'video', 'motion', 'animation', 'caption', '视频', '动画', '字幕', '剪辑'],
  ['design', 'ui', 'ux', 'css', 'accessibility', '设计', '界面', '交互', '无障碍', '可访问性', '美观', '样式'],
  ['git', 'commit', 'branch', 'merge', 'github', '提交', '分支', '合并', '版本控制'],
];

const SYNONYM_WEIGHT = 0.6;

/**
 * Tokenize mixed Chinese/English text into lowercase lexical tokens.
 *
 * English: lowercase, split on non-alphanumeric characters and on camelCase
 * boundaries, keep tokens of length >= 2.
 *
 * Chinese: a contiguous CJK run is converted to overlapping 2-grams. Bigrams
 * were chosen over whole-run tokens because a whole Chinese phrase almost
 * never equals the phrase used in a card, while bigrams still carry enough
 * context to avoid the noise of single characters. A run of exactly one CJK
 * character is kept as a single-character token as a fallback (e.g. "测").
 *
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  if (typeof text !== 'string' || text.length === 0) return [];
  const normalized = text.normalize('NFKC');
  const tokens = [];
  const chars = Array.from(normalized);
  let i = 0;

  while (i < chars.length) {
    const ch = chars[i];

    if (CJK_RANGES.test(ch)) {
      let run = '';
      while (i < chars.length && CJK_RANGES.test(chars[i])) {
        run += chars[i];
        i += 1;
      }
      const runChars = Array.from(run);
      if (runChars.length === 1) {
        tokens.push(runChars[0]);
      } else {
        for (let j = 0; j < runChars.length - 1; j += 1) {
          tokens.push(runChars[j] + runChars[j + 1]);
        }
      }
      continue;
    }

    if (ASCII_ALNUM.test(ch)) {
      let run = '';
      while (i < chars.length && ASCII_ALNUM.test(chars[i])) {
        run += chars[i];
        i += 1;
      }
      const parts = run
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
        .split(/\s+/);
      for (const part of parts) {
        const lower = part.toLowerCase();
        if (lower.length >= 2) tokens.push(lower);
      }
      continue;
    }

    i += 1;
  }

  return tokens;
}

function isCjkSingleChar(token) {
  return typeof token === 'string' && Array.from(token).length === 1 && CJK_RANGES.test(token);
}

function isQueryStopword(token) {
  if (typeof token !== 'string' || token.length === 0) return true;
  if (QUERY_STOPWORDS.has(token)) return true;
  if (isCjkSingleChar(token)) {
    return CJK_STOP_CHARS.has(token) ? true : false;
  }
  // A CJK bigram touching a pronoun/particle is usually a cross-word fragment
  // ("这个", "我的", "的漏", "个方") rather than a capability concept.
  const chars = Array.from(token);
  if (chars.length === 2 && CJK_RANGES.test(chars[0]) && CJK_RANGES.test(chars[1])) {
    return CJK_STOP_CHARS.has(chars[0]) || CJK_STOP_CHARS.has(chars[1]);
  }
  return false;
}

const SYNONYM_ALIASES = (() => {
  const groups = [];
  for (const rawGroup of SYNONYM_GROUPS_RAW) {
    const tokens = new Set();
    for (const entry of rawGroup) {
      for (const token of tokenize(entry)) {
        if (isQueryStopword(token) || isCjkSingleChar(token)) continue;
        tokens.add(token);
      }
    }
    if (tokens.size > 1) groups.push([...tokens]);
  }
  const aliases = new Map();
  for (const group of groups) {
    for (const token of group) {
      let set = aliases.get(token);
      if (!set) {
        set = new Set();
        aliases.set(token, set);
      }
      for (const other of group) {
        if (other !== token) set.add(other);
      }
    }
  }
  return aliases;
})();

function buildQueryWeights(requestText, options = {}) {
  const rawTokens = tokenize(requestText);
  const direct = [];
  for (const token of rawTokens) {
    if (isQueryStopword(token) || isCjkSingleChar(token)) continue;
    direct.push(token);
  }
  // If the entire query is a single CJK character (e.g. "测"), keep it as a
  // last-resort direct token instead of returning nothing.
  const fallbackSingle = direct.length === 0
    ? rawTokens.filter((token) => isCjkSingleChar(token) && !isQueryStopword(token))
    : [];
  const baseTokens = direct.length > 0 ? direct : fallbackSingle;
  if (baseTokens.length === 0) return new Map();

  const weights = new Map();
  const setWeight = (token, weight) => {
    const prev = weights.get(token) ?? 0;
    if (weight > prev) weights.set(token, weight);
  };
  const synonymWeight =
    typeof options.synonymWeight === 'number' &&
    Number.isFinite(options.synonymWeight) &&
    options.synonymWeight >= 0
      ? options.synonymWeight
      : SYNONYM_WEIGHT;
  const expandSynonyms = options.expandSynonyms !== false;
  for (const token of baseTokens) setWeight(token, 1);
  if (expandSynonyms && synonymWeight > 0) {
    for (const token of baseTokens) {
      const aliases = SYNONYM_ALIASES.get(token);
      if (!aliases) continue;
      for (const alias of aliases) setWeight(alias, synonymWeight);
    }
  }
  return weights;
}

const FIELD_ORDER = ['name', 'title', 'triggers', 'purpose', 'type', 'invocation'];

/**
 * Field weights. name/title/triggers are high-signal identifiers of a
 * capability, purpose is medium, and type/invocation are low-signal.
 */
const DEFAULT_WEIGHTS = Object.freeze({
  name: 4,
  title: 4,
  triggers: 4,
  purpose: 2,
  type: 0.5,
  invocation: 0.5,
});

const DEFAULT_TOP_K = 12;
// A positive floor: cards with zero lexical overlap are never returned.
const DEFAULT_MIN_SCORE = 0.01;
const SCORE_SCALE = 10000;

function toText(value, depth = 0) {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) {
    return value.map((item) => toText(item, depth + 1)).join(' ');
  }
  if (value && typeof value === 'object' && depth < 3) {
    return Object.values(value)
      .map((item) => toText(item, depth + 1))
      .join(' ');
  }
  return '';
}

function fieldText(card, field) {
  if (field === 'name') return toText(card.name);
  if (field === 'title') return toText(card.title);
  if (field === 'triggers') return toText(card.triggers);
  if (field === 'purpose') return toText(card.purpose);
  if (field === 'type') return toText(card.type);
  if (field === 'invocation') return toText(card.invocation);
  return '';
}

function extractCapabilities(indexOrCapabilities) {
  if (Array.isArray(indexOrCapabilities)) return indexOrCapabilities;
  if (
    indexOrCapabilities &&
    typeof indexOrCapabilities === 'object' &&
    Array.isArray(indexOrCapabilities.capabilities)
  ) {
    return indexOrCapabilities.capabilities;
  }
  return [];
}

function isEligibleCard(card) {
  return (
    Boolean(card) &&
    typeof card === 'object' &&
    typeof card.id === 'string' &&
    card.id.length > 0 &&
    card.verified === true &&
    card.recommendable === true
  );
}

function normalizeWeights(weights) {
  const result = { ...DEFAULT_WEIGHTS };
  if (weights && typeof weights === 'object') {
    for (const field of FIELD_ORDER) {
      const value = weights[field];
      if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
        result[field] = value;
      }
    }
  }
  return result;
}

function normalizeIntegerOption(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return Math.max(0, Math.floor(value));
  }
  return fallback;
}

function indexCard(card) {
  const fields = {};
  const allTokens = new Set();
  for (const field of FIELD_ORDER) {
    const counts = new Map();
    for (const token of tokenize(fieldText(card, field))) {
      counts.set(token, (counts.get(token) ?? 0) + 1);
      allTokens.add(token);
    }
    fields[field] = counts;
  }
  return { card, fields, allTokens };
}

function roundScore(value) {
  return Math.round(value * SCORE_SCALE) / SCORE_SCALE;
}

function compareStrings(a, b) {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

/**
 * Deterministic weighted lexical retrieval.
 *
 * Scoring formula (explainable TF-IDF with field weights):
 *
 *   idf(t) = ln(1 + (N - df(t) + 0.5) / (df(t) + 0.5)) + 0.5
 *   fieldScore(card, t) = sum_f weight[f] * (tf(f, t) > 0 ? 1 + ln(tf(f, t)) : 0)
 *   score(card) = sum_{t in unique(queryTokens)} idf(t) * fieldScore(card, t)
 *
 * N is the number of verified+recommendable cards considered and df(t) is the
 * number of those cards whose indexed fields contain t. The +0.5 floor on idf
 * keeps a matching single-card index usable; the +0.5 in the BM25 numerator
 * avoids zero/negative idf for terms present in many cards. Log-saturated term
 * frequency dampens repetition. Scores are rounded to 4 decimals, results are
 * sorted by score descending then card.id ascending (stable determinism).
 *
 * @param {object|object[]} indexOrCapabilities
 * @param {string} requestText
 * @param {object} [options]
 * @returns {{card: object, score: number, matchedTerms: string[], reason: string}[]}
 */
export function retrieveCapabilities(indexOrCapabilities, requestText, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const queryWeights = buildQueryWeights(requestText, opts);
  const queryTokens = [...queryWeights.keys()];
  if (queryTokens.length === 0) return [];
  const topK = normalizeIntegerOption(opts.topK, DEFAULT_TOP_K);
  if (topK === 0) return [];
  const minScore =
    typeof opts.minScore === 'number' && Number.isFinite(opts.minScore)
      ? opts.minScore
      : DEFAULT_MIN_SCORE;
  const maxCandidates = normalizeIntegerOption(opts.maxCandidates, Infinity);
  if (maxCandidates === 0) return [];
  const weights = normalizeWeights(opts.weights);

  const eligible = extractCapabilities(indexOrCapabilities)
    .filter(isEligibleCard)
    .sort((a, b) => compareStrings(a.id, b.id));
  const considered = Number.isFinite(maxCandidates)
    ? eligible.slice(0, maxCandidates)
    : eligible;
  if (considered.length === 0) return [];

  const docs = considered.map(indexCard);
  const documentFrequency = new Map();
  for (const doc of docs) {
    for (const token of doc.allTokens) {
      documentFrequency.set(token, (documentFrequency.get(token) ?? 0) + 1);
    }
  }
  const N = docs.length;
  const idfByToken = new Map();
  for (const token of queryTokens) {
    const df = documentFrequency.get(token) ?? 0;
    if (df > 0) {
      idfByToken.set(token, Math.log(1 + (N - df + 0.5) / (df + 0.5)) + 0.5);
    }
  }
  if (idfByToken.size === 0) return [];

  const results = [];
  for (const doc of docs) {
    let rawScore = 0;
    const matches = [];
    for (const token of queryTokens) {
      const idf = idfByToken.get(token);
      if (idf === undefined) continue;
      let fieldScore = 0;
      for (const field of FIELD_ORDER) {
        const tf = doc.fields[field].get(token) ?? 0;
        if (tf > 0) {
          fieldScore += weights[field] * (1 + Math.log(tf));
        }
      }
      if (fieldScore > 0) {
        const contribution = idf * fieldScore * queryWeights.get(token);
        rawScore += contribution;
        matches.push({ term: token, contribution });
      }
    }
    if (matches.length === 0) continue;
    const score = roundScore(rawScore);
    if (!(score > 0) || score < minScore) continue;
    matches.sort(
      (a, b) => b.contribution - a.contribution || compareStrings(a.term, b.term),
    );
    const matchedTerms = matches.map((m) => m.term);
    const cardType =
      typeof doc.card.type === 'string' && doc.card.type.length > 0
        ? doc.card.type
        : 'unknown';
    results.push({
      card: doc.card,
      score,
      matchedTerms,
      reason: `命中: ${matchedTerms.join(', ')}；类型: ${cardType}`,
    });
  }

  results.sort(
    (a, b) => b.score - a.score || compareStrings(a.card.id, b.card.id),
  );
  return results.slice(0, topK);
}

/**
 * Small deterministic summary of retrieval output for logs/evaluation.
 *
 * @param {{card: {id: string}, score: number}[]} results
 */
export function summarizeRetrieval(results) {
  if (!Array.isArray(results)) {
    return { candidateCount: 0, candidateIds: [], topScores: [] };
  }
  const safe = results.filter(
    (item) => item && item.card && typeof item.card.id === 'string',
  );
  return {
    candidateCount: safe.length,
    candidateIds: safe.map((item) => item.card.id),
    topScores: safe.map((item) =>
      typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : 0,
    ),
  };
}
