import { retrieveCapabilities } from './retrieval.mjs';

const DEFAULT_OPTIONS = Object.freeze({
  maxSuggestions: 4,
  longContextMinTurns: 4,
  longContextMinMessages: 6,
  longContextMinChars: 6000,
});

const CAPABILITY_SUMMARIES = Object.freeze({
  'skill:in-your-own-words': '让 DSH 用自己的话复述它理解的目标和问题，先确认双方理解一致。',
  'skill:bro': '用简单直白的话复述上一条长回复，去掉术语。',
  'skill:tdd': '测试驱动开发：先写一个失败测试，再实现到通过并重构。',
  'skill:grill-me': '通过连续追问来打磨计划或设计。',
  'skill:grilling': '通过连续追问来打磨计划、决策或设计。',
  'skill:to-spec': '把当前会话整理成一份规格说明。',
  'skill:handoff': '把当前会话整理成交接文档，供另一个 Agent 或新会话继续。',
  'skill:retro': '对当前会话做复盘，并提出环境与流程改进建议。',
  'skill:reframe': '用更准确的概念和术语重新表述你在构建的问题。',
  'skill:sharpen': '把任务做得更深而不是更大，并重写提示词。',
  'skill:correct': '找出 Agent 在这个仓库里反复犯的错误，并用代码、类型、检查或测试让它们不再发生。',
  'skill:no-prose': '审计面向 Agent 的冗长说明文字，能变成代码或检查的规则就不留在提示词里。',
  'command:compact': '把较早的会话历史压缩成摘要，释放上下文空间，让长对话继续进行。',
  'command:compose': '压缩当前会话的上下文，减少上下文内容的长度。',
  'command:context': '查看当前会话的上下文构成、token 分布与变化。',
  'command:find-plugin': '用一句话描述需求，让 DSH 在插件市场里挑选插件。',
  'command:free-search': '使用本机配置的搜索引擎搜索网络资料。',
  'command:goal': '为当前会话创建、查看或控制持久目标。',
  'command:vision-cache': '查看当前会话的匿名缓存 token 统计。',
  'command:acp': '查看 billion-context 上下文压缩状态。',
  'tool:pwsh': '执行命令或脚本（例如运行测试、构建或检查文件）。',
  'tool:web_search': '搜索网络信息。',
  'tool:web_fetch': '读取指定网页的内容。',
  'tool:read': '读取本地文件内容。',
  'tool:write': '创建或覆盖文件。',
  'tool:edit': '修改已有文件。',
  'tool:apply_patch': '以补丁形式修改多个文件。',
  'tool:glob': '按名称模式查找文件。',
  'tool:grep': '在文件中搜索文本。',
  'tool:todo_write': '记录和跟踪任务步骤。',
  'tool:ask_user_question': '向用户提出关键问题以确认选择。',
  'tool:subagent': '把独立子任务交给子智能体处理。',
  'tool:present': '展示文件或结果给用户。',
  'tool:skill': '加载一个模型可调用的技能。',
});

const TOOL_PROMPTS = Object.freeze({
  pwsh: '请使用 pwsh 工具运行命令或测试，并根据结果继续。',
  web_search: '请使用 web_search 工具搜索最新资料。',
  web_fetch: '请使用 web_fetch 工具读取指定网页内容。',
  read: '请使用 read 工具读取相关文件。',
  write: '请使用 write 工具创建文件。',
  edit: '请使用 edit 工具修改相关文件。',
  apply_patch: '请使用 apply_patch 工具应用代码补丁。',
  glob: '请使用 glob 工具查找相关文件。',
  grep: '请使用 grep 工具搜索相关代码或文本。',
  todo_write: '请使用 todo_write 工具跟踪任务步骤。',
  ask_user_question: '请使用 ask_user_question 工具向我确认关键选择。',
  subagent: '请使用 subagent 工具拆分并按需并行处理子任务。',
  present: '请使用 present 工具展示结果。',
});

const NO_TARGET_SKILLS = new Set([
  'bro',
  'handoff',
  'retro',
  'grill-me',
  'grilling',
  'in-your-own-words',
]);

function clampInt(value, fallback, min, max) {
  const n = typeof value === 'number' && Number.isFinite(value) ? Math.trunc(value) : fallback;
  return Math.max(min, Math.min(max, n));
}

function normalizeOptions(options) {
  const opts = options && typeof options === 'object' ? options : {};
  return {
    maxSuggestions: clampInt(opts.maxSuggestions, DEFAULT_OPTIONS.maxSuggestions, 1, 12),
    longContextMinTurns: clampInt(opts.longContextMinTurns, DEFAULT_OPTIONS.longContextMinTurns, 1, 200),
    longContextMinMessages: clampInt(opts.longContextMinMessages, DEFAULT_OPTIONS.longContextMinMessages, 1, 500),
    longContextMinChars: clampInt(opts.longContextMinChars, DEFAULT_OPTIONS.longContextMinChars, 100, 2_000_000),
  };
}

function shortText(text, max = 64) {
  const value = String(text ?? '').replace(/\s+/g, ' ').trim();
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

export function extractTextFromContent(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const block of content) {
    if (typeof block === 'string') {
      parts.push(block);
      continue;
    }
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('');
}

function slashCommandsInText(text) {
  const out = [];
  if (typeof text !== 'string' || text.length === 0) return out;
  const re = /(?:^|\s)\/([a-z][a-z0-9-]*)\b/gi;
  let match;
  while ((match = re.exec(text)) !== null) {
    const name = match[1].toLowerCase();
    if (!out.includes(name)) out.push(name);
  }
  return out;
}

/**
 * Build a privacy-safe local summary of a session's conversation plus the
 * current composer draft. Injected user-role context (skills, instructions,
 * system notices) is deliberately ignored; only direct human messages count.
 */
export function extractConversationContext(events, options = {}) {
  const list = Array.isArray(events) ? events : [];
  const messages = [];
  const toolsUsed = [];
  let turnCount = 0;
  let compactionSeq = null;
  let lastCompactionSeq = null;
  for (const ev of list) {
    if (!ev || typeof ev !== 'object') continue;
    const type = typeof ev.type === 'string' ? ev.type : '';
    const data = ev.data && typeof ev.data === 'object' ? ev.data : {};
    if (type === 'turn/start') {
      turnCount += 1;
      continue;
    }
    if (type === 'user/message') {
      const message = data.message && typeof data.message === 'object' ? data.message : data;
      const sourceKind = message.source?.kind ?? data.source?.kind ?? null;
      if (sourceKind !== 'user') continue;
      const text = extractTextFromContent(message.content ?? data.content ?? data.text).trim();
      if (text.length > 0) {
        messages.push({ role: 'user', text, seq: typeof ev.seq === 'number' ? ev.seq : messages.length });
      }
      continue;
    }
    if (type === 'assistant/message') {
      const message = data.message && typeof data.message === 'object' ? data.message : data;
      const text = extractTextFromContent(message.content ?? data.content).trim();
      if (text.length > 0) {
        messages.push({
          role: 'assistant',
          text,
          seq: typeof ev.seq === 'number' ? ev.seq : messages.length,
          usage: data.usage && typeof data.usage === 'object' ? data.usage : null,
        });
      }
      continue;
    }
    if (type === 'tool/call') {
      const name = typeof data.name === 'string' && data.name.trim()
        ? data.name.trim()
        : typeof data.toolName === 'string' && data.toolName.trim()
          ? data.toolName.trim()
          : '';
      if (name) toolsUsed.push(name);
      continue;
    }
    if (type === 'compaction/end' || type === 'compaction/summary') {
      lastCompactionSeq = typeof ev.seq === 'number' ? ev.seq : compactionSeq;
      if (lastCompactionSeq !== null) compactionSeq = lastCompactionSeq;
    }
  }

  const draftText = typeof options.draftText === 'string' ? options.draftText.trim().slice(0, 4000) : '';
  const userMessages = messages.filter((m) => m.role === 'user');
  const assistantMessages = messages.filter((m) => m.role === 'assistant');
  const latestUser = userMessages.at(-1) ?? null;
  const latestAssistant = assistantMessages.at(-1) ?? null;
  const latestMessage = messages.at(-1) ?? null;
  const totalChars = messages.reduce((sum, m) => sum + m.text.length, 0);
  const usedSlashCommands = [];
  for (const m of userMessages) {
    for (const name of slashCommandsInText(m.text)) {
      if (!usedSlashCommands.includes(name)) usedSlashCommands.push(name);
    }
  }
  for (const name of slashCommandsInText(draftText)) {
    if (!usedSlashCommands.includes(name)) usedSlashCommands.push(name);
  }
  const latestUsedCommands = [
    ...(latestUser ? slashCommandsInText(latestUser.text) : []),
    ...slashCommandsInText(draftText),
  ].filter((name, i, arr) => arr.indexOf(name) === i);

  const lastAssistantUsage = latestAssistant?.usage ?? null;
  return {
    messages,
    userMessages,
    assistantMessages,
    latestUserText: latestUser?.text ?? '',
    latestUserSeq: latestUser?.seq ?? null,
    latestAssistantText: latestAssistant?.text ?? '',
    latestAssistantSeq: latestAssistant?.seq ?? null,
    lastMessageRole: latestMessage?.role ?? null,
    draftText,
    turnCount,
    userTurnCount: userMessages.length,
    assistantTurnCount: assistantMessages.length,
    messageCount: messages.length,
    totalChars,
    approxTokens: Math.round(totalChars / 2.5),
    toolsUsed: [...new Set(toolsUsed)],
    usedSlashCommands,
    latestUsedCommands,
    lastAssistantUsage,
    presetId: typeof options.presetId === 'string' && options.presetId ? options.presetId : null,
    compactedAtSeq: compactionSeq,
  };
}

export function isLongContext(context, options = {}) {
  const opts = normalizeOptions(options);
  const ctx = context && typeof context === 'object' ? context : {};
  const turns = Number(ctx.turnCount) || 0;
  const messages = Number(ctx.messageCount) || 0;
  const chars = Number(ctx.totalChars) || 0;
  return turns >= opts.longContextMinTurns
    || messages >= opts.longContextMinMessages
    || chars >= opts.longContextMinChars;
}

function kindForCard(card) {
  if (card.type === 'native-tool') return 'tool';
  if (card.type === 'prompt-template') return 'prompt-template';
  if (card.type === 'preset') return 'preset';
  if (card.type === 'command') return 'command';
  if (card.type === 'skill') return 'skill';
  return 'capability';
}

function isUserInvocableSkill(card) {
  if (!card || card.type !== 'skill') return false;
  const policy = card.metadata?.invocationPolicy;
  if (policy && policy.userInvocable === false) return false;
  const flags = card.metadata?.flags;
  if (flags && flags.userInvocable === false) return false;
  if (card.metadata?.userInvocable === false) return false;
  return true;
}

function summaryFor(card) {
  const key = `${kindForCard(card)}:${card.name}`;
  if (CAPABILITY_SUMMARIES[key]) return CAPABILITY_SUMMARIES[key];
  return typeof card.purpose === 'string' && card.purpose.trim()
    ? card.purpose.trim()
    : (typeof card.description === 'string' && card.description.trim() ? card.description.trim() : card.name);
}

function displayTitle(card) {
  if (card.type === 'command') return `/${card.name}`;
  if (card.type === 'skill') return card.name;
  return typeof card.title === 'string' && card.title.trim() ? card.title.trim() : card.name;
}

function commandTakesTarget(name) {
  return name === 'find-plugin' || name === 'free-search';
}

function buildSuggestion(card, spec) {
  const kind = kindForCard(card);
  const slashName = kind === 'skill' || kind === 'command' ? card.name : null;
  return {
    id: card.id,
    capabilityId: card.id,
    kind,
    slashName,
    name: card.name,
    title: displayTitle(card),
    suggestionText: typeof spec.suggestionText === 'string' ? spec.suggestionText : '',
    invocation: typeof spec.invocation === 'string'
      ? spec.invocation
      : slashName
        ? `/${slashName}`
        : (typeof card.invocation === 'string' ? card.invocation : ''),
    description: summaryFor(card),
    rawDescription: typeof card.purpose === 'string' ? card.purpose : '',
    whyNow: typeof spec.whyNow === 'string' ? spec.whyNow : '',
    trigger: spec.trigger || 'matched',
    score: typeof spec.score === 'number' ? spec.score : 0,
    confidence: spec.score >= 85 ? 'high' : spec.score >= 55 ? 'medium' : 'low',
    actionable: spec.actionable || (slashName ? 'slash' : kind === 'preset' ? 'selector' : 'prompt'),
    sourcePath: typeof card.sourcePath === 'string' ? card.sourcePath : '',
    sourceKind: typeof card.sourceKind === 'string' ? card.sourceKind : '',
    verified: card.verified === true,
  };
}

function normalizeCards(indexOrCapabilities) {
  if (Array.isArray(indexOrCapabilities)) return indexOrCapabilities;
  if (indexOrCapabilities && Array.isArray(indexOrCapabilities.capabilities)) {
    return indexOrCapabilities.capabilities;
  }
  return [];
}

/**
 * Deterministic local recommendation engine. It consumes only verified,
 * recommendable capability cards and a conversation summary; no model call is
 * made and no session state is modified.
 */
export function recommendCapabilities(indexOrCapabilities, context = {}, options = {}) {
  const opts = normalizeOptions(options);
  const ctx = context && typeof context === 'object' ? context : {};
  const cards = normalizeCards(indexOrCapabilities)
    .filter((card) => card && typeof card === 'object' && typeof card.id === 'string')
    .filter((card) => card.verified !== false && card.recommendable !== false);
  const commands = cards.filter((card) => card.type === 'command');
  const userSkills = cards.filter((card) => card.type === 'skill' && isUserInvocableSkill(card));
  const commandByName = new Map(commands.map((card) => [card.name, card]));
  const slashCapabilities = [
    ...commands,
    ...userSkills.filter((card) => !commandByName.has(card.name)),
  ];
  const tools = cards.filter((card) => card.type === 'native-tool');
  const promptTemplates = cards.filter((card) => card.type === 'prompt-template');
  const presets = cards.filter((card) => card.type === 'preset');

  const draftText = typeof ctx.draftText === 'string' ? ctx.draftText.trim() : '';
  const draftIsSlash = draftText.startsWith('/');
  const pendingRequest = draftText && !draftIsSlash ? draftText : '';
  const latestUserText = typeof ctx.latestUserText === 'string' ? ctx.latestUserText.trim() : '';
  const latestIsSlash = latestUserText.startsWith('/');
  const freshUserRequest = !latestIsSlash && ctx.lastMessageRole === 'user' ? latestUserText : '';
  const targetRequest = pendingRequest || freshUserRequest;
  const latestAssistantText = typeof ctx.latestAssistantText === 'string' ? ctx.latestAssistantText.trim() : '';
  const latestUsed = new Set(Array.isArray(ctx.latestUsedCommands) ? ctx.latestUsedCommands : []);
  const matchText = targetRequest;
  const contextText = `${matchText}\n${latestAssistantText}`.trim();

  const candidates = [];
  const addSlash = (card, spec) => {
    if (!card || typeof card.name !== 'string' || !card.name) return;
    if (latestUsed.has(card.name)) return;
    const kind = kindForCard(card);
    if (kind !== 'skill' && kind !== 'command') return;
    // DSH resolves a command and a skill with the same name to the command.
    if (kind === 'skill' && commandByName.has(card.name)) return;
    let suggestionText = spec.suggestionText;
    if (typeof suggestionText !== 'string') {
      const includeTarget = kind === 'skill'
        ? !NO_TARGET_SKILLS.has(card.name) || card.name === 'in-your-own-words'
          ? spec.includeTarget === true
          : false
        : commandTakesTarget(card.name) && spec.includeTarget === true;
      suggestionText = `/${card.name}${includeTarget && targetRequest ? ` ${targetRequest}` : ''}`;
    }
    candidates.push(buildSuggestion(card, { ...spec, suggestionText, actionable: 'slash' }));
  };
  const addOther = (card, spec) => {
    if (!card) return;
    candidates.push(buildSuggestion(card, spec));
  };
  const findCommand = (name) => commands.find((card) => card.name === name);
  const findSkill = (...names) => {
    for (const name of names) {
      const found = userSkills.find((card) => card.name === name);
      if (found) return found;
    }
    return null;
  };

  // 1. Goal clarification: a fresh request or draft can be restated first.
  const clarify = findSkill('in-your-own-words')
    ?? userSkills.find((card) => /restate.*(goal|problem)|复述.*(目标|问题)|用自己的话/i.test(`${card.purpose} ${card.metadata?.whenToUse ?? ''}`));
  if (clarify && targetRequest.length >= 4) {
    const isDraft = Boolean(pendingRequest);
    addSlash(clarify, {
      score: 90,
      trigger: 'new-request',
      suggestionText: `/${clarify.name} ${targetRequest}`,
      whyNow: isDraft
        ? `检测到你正在输入新需求「${shortText(targetRequest)}」，可先让 DSH 用自己的话复述目标与问题，确认理解一致后再发送或开始实现。`
        : `你刚提出新的目标或需求「${shortText(targetRequest)}」，可让 DSH 先用自己的话复述它理解的目标与问题，避免理解偏差。`,
    });
  }

  // 2. Long conversation: recommend the installed compaction command/skill.
  const longContext = isLongContext(ctx, opts);
  if (longContext) {
    const compaction = slashCapabilities
      .filter((card) => card.name === 'compose'
        || card.name === 'compact'
        || /compact|compress.*context|上下文.*压缩|压缩.*上下文|condense.*(conversation|context)/i.test(`${card.purpose} ${card.metadata?.whenToUse ?? ''}`))
      .sort((a, b) => {
        const rank = (name) => (name === 'compose' ? 0 : name === 'compact' ? 1 : 2);
        return rank(a.name) - rank(b.name) || a.name.localeCompare(b.name);
      });
    for (const card of compaction.slice(0, 2)) {
      addSlash(card, {
        score: card.name === compaction[0].name ? 112 : 102,
        trigger: 'long-context',
        suggestionText: `/${card.name}`,
        whyNow: `当前会话已有 ${ctx.turnCount || 0} 轮 / ${ctx.messageCount || 0} 条对话消息，累计约 ${ctx.totalChars || 0} 字符，上下文较长；可用 /${card.name} 压缩上下文后继续。`,
      });
    }
    const contextCommand = findCommand('context');
    if (contextCommand) {
      addSlash(contextCommand, {
        score: 56,
        trigger: 'long-context',
        suggestionText: '/context',
        whyNow: '可用 /context 查看当前上下文构成、token 分布与变化。',
      });
    }
  }

  // 3. Stage-specific rules that map common intents to installed capabilities.
  const codingIntent = /(程序|代码|编程|函数|脚本|软件|应用|网站|网页|算法|修复|调试|实现|开发|重构|测试|bug|code|program|function|implement|refactor|debug|test|script|app|website|feature)/i.test(matchText);
  if (codingIntent) {
    const tdd = findSkill('tdd', 'poteto-tdd');
    if (tdd) {
      addSlash(tdd, {
        score: 72,
        trigger: 'coding',
        includeTarget: true,
        suggestionText: `/${tdd.name}${targetRequest ? ` ${targetRequest}` : ''}`,
        whyNow: '需求涉及编写或修复代码，可用 TDD 技能先写失败测试，再实现到通过并重构。',
      });
    }
    const pwsh = tools.find((card) => card.name === 'pwsh');
    if (pwsh) {
      addOther(pwsh, {
        score: 55,
        trigger: 'coding',
        suggestionText: TOOL_PROMPTS.pwsh,
        whyNow: '需求涉及编写或运行程序，可让 Agent 使用 pwsh 工具执行命令或测试。',
      });
    }
  }

  const planningIntent = /(计划|方案|规划|设计|架构|需求|规格|决策|选型|plan|design|architecture|spec|requirement|decision)/i.test(matchText);
  if (planningIntent) {
    const grill = findSkill('grill-me', 'grilling');
    if (grill) {
      addSlash(grill, {
        score: 68,
        trigger: 'planning',
        suggestionText: `/${grill.name}${targetRequest ? ` ${targetRequest}` : ''}`,
        whyNow: '当前在讨论方案、规划或设计，可用追问技能打磨计划。',
      });
    }
    if ((ctx.userTurnCount || 0) >= 2 || (ctx.messageCount || 0) >= 4) {
      const toSpec = findSkill('to-spec');
      if (toSpec) {
        addSlash(toSpec, {
          score: 58,
          trigger: 'planning',
          suggestionText: '/to-spec',
          whyNow: '会话已经过多次讨论，可把当前会话整理成一份规格说明。',
        });
      }
    }
  }

  const contextRelated = /(上下文|context|token|tokens|压缩|compress)/i.test(matchText);
  if (contextRelated && !longContext) {
    const contextCommand = findCommand('context');
    if (contextCommand) {
      addSlash(contextCommand, {
        score: 66,
        trigger: 'context',
        suggestionText: '/context',
        whyNow: '你在询问上下文相关情况，可用 /context 查看当前上下文构成与 token 分布。',
      });
    }
  }

  const pluginSearchIntent = /(插件|plugin|插件市场|安装.{0,6}插件|寻找.{0,6}插件|find plugin)/i.test(matchText);
  if (pluginSearchIntent) {
    const findPlugin = findCommand('find-plugin');
    if (findPlugin) {
      addSlash(findPlugin, {
        score: 95,
        trigger: 'plugin-search',
        suggestionText: `/find-plugin${targetRequest ? ` ${targetRequest}` : ''}`,
        whyNow: '你在查找或安装插件，可用 /find-plugin 让 DSH 在插件市场里挑选。',
      });
    }
  }

  const webSearchIntent = /(搜索|搜一下|查一下|查查|最新|新闻|天气|资料|search|look up|latest|news)/i.test(matchText);
  if (webSearchIntent) {
    const freeSearch = findCommand('free-search');
    if (freeSearch) {
      addSlash(freeSearch, {
        score: 95,
        trigger: 'web-search',
        suggestionText: `/free-search${targetRequest ? ` ${targetRequest}` : ''}`,
        whyNow: '当前需求可能需要联网查找信息，可用 /free-search 搜索。',
      });
    } else {
      const webSearch = tools.find((card) => card.name === 'web_search');
      if (webSearch) {
        addOther(webSearch, {
          score: 62,
          trigger: 'web-search',
          suggestionText: TOOL_PROMPTS.web_search,
          whyNow: '当前需求可能需要联网查找信息，可让 Agent 使用 web_search 工具。',
        });
      }
    }
  }

  if (!targetRequest && latestAssistantText.length >= 400) {
    const bro = findSkill('bro');
    if (bro) {
      addSlash(bro, {
        score: 60,
        trigger: 'assistant-reply',
        suggestionText: '/bro',
        whyNow: `上一条回复较长（约 ${latestAssistantText.length} 字符）或术语较多，可用 /bro 让 DSH 用更直白的话复述。`,
      });
    }
  }

  const handoffIntent = longContext || /(换会话|交接|新会话|下一会话|handoff|next session|continue elsewhere)/i.test(matchText);
  if (handoffIntent) {
    const handoff = findSkill('handoff');
    if (handoff) {
      addSlash(handoff, {
        score: longContext ? 50 : 64,
        trigger: 'handoff',
        suggestionText: '/handoff',
        whyNow: longContext
          ? '会话已经较长，可使用 /handoff 生成交接文档，供新会话或另一个 Agent 继续。'
          : '你想把工作交接给新的会话或 Agent，可用 /handoff 生成交接文档。',
      });
    }
  }

  if (/(复盘|回顾|retro|回顾会话)/i.test(matchText)) {
    const retro = findSkill('retro');
    if (retro) {
      addSlash(retro, {
        score: 64,
        trigger: 'retro',
        suggestionText: '/retro',
        whyNow: '你提到复盘或回顾，可用 /retro 对当前会话做复盘并提出改进建议。',
      });
    }
  }

  if (/(长期目标|持久目标|设置.{0,4}目标|goal)/i.test(matchText)) {
    const goal = findCommand('goal');
    if (goal) {
      addSlash(goal, {
        score: 58,
        trigger: 'goal',
        suggestionText: '/goal',
        whyNow: '可用 /goal 为当前会话创建、查看或控制持久目标。',
      });
    }
  }

  // 4. Generic lexical matches over installed user-invocable skills/commands.
  if (matchText.length > 0 && slashCapabilities.length > 0) {
    const matched = retrieveCapabilities(slashCapabilities, matchText, { topK: 5, minScore: 6 });
    for (const item of matched.slice(0, 2)) {
      const card = item.card;
      const kind = kindForCard(card);
      const score = Math.min(64, 40 + Math.min(24, Number(item.score) / 4));
      if (kind === 'skill') {
        const includeTarget = !NO_TARGET_SKILLS.has(card.name);
        addSlash(card, {
          score,
          trigger: 'matched',
          suggestionText: `/${card.name}${includeTarget && targetRequest ? ` ${targetRequest}` : ''}`,
          whyNow: `与会话内容匹配：${(item.matchedTerms ?? []).slice(0, 5).join(', ') || shortText(matchText)}。`,
        });
      } else if (kind === 'command') {
        addSlash(card, {
          score,
          trigger: 'matched',
          suggestionText: `/${card.name}`,
          whyNow: `与会话内容匹配：${(item.matchedTerms ?? []).slice(0, 5).join(', ') || shortText(matchText)}。`,
        });
      }
    }
  }

  // 5. Tools matched lexically (the user can ask the Agent to use them).
  if (matchText.length > 0 && tools.length > 0) {
    const matchedTools = retrieveCapabilities(tools, matchText, { topK: 3, minScore: 6 });
    for (const item of matchedTools.slice(0, 2)) {
      const card = item.card;
      const prompt = TOOL_PROMPTS[card.name] ?? `请使用 ${card.name} 工具协助完成当前任务。`;
      addOther(card, {
        score: Math.min(58, 38 + Math.min(16, Number(item.score) / 4)),
        trigger: 'tool-match',
        suggestionText: prompt,
        whyNow: `与会话内容匹配：${(item.matchedTerms ?? []).slice(0, 4).join(', ')}；可让 Agent 调用该工具。`,
      });
    }
  }

  // 6. Prompt templates matched lexically.
  if (matchText.length > 0 && promptTemplates.length > 0) {
    const matchedTemplates = retrieveCapabilities(promptTemplates, matchText, { topK: 1, minScore: 6 });
    for (const item of matchedTemplates) {
      const card = item.card;
      addOther(card, {
        score: 38,
        trigger: 'prompt-template',
        suggestionText: `请参考本地提示词模板「${displayTitle(card)}」的指引来完成当前任务。`,
        whyNow: `与会话内容匹配：${(item.matchedTerms ?? []).slice(0, 4).join(', ')}；该模板已在本机安装。`,
      });
    }
  }

  // 7. Preset agents are selectable only on blank sessions; recommend one when clearly relevant.
  if ((ctx.turnCount || 0) === 0 && (ctx.messageCount || 0) === 0 && targetRequest.length > 0 && presets.length > 0) {
    const available = presets.filter((card) => card.name !== ctx.presetId && card.name !== 'standard');
    const matchedPresets = available.length > 0
      ? retrieveCapabilities(available, targetRequest, { topK: 1, minScore: 6 })
      : [];
    for (const item of matchedPresets) {
      const card = item.card;
      addOther(card, {
        score: 35,
        trigger: 'preset',
        actionable: 'selector',
        suggestionText: `在输入框上方选择预设 Agent「${displayTitle(card)}」来处理当前任务。`,
        whyNow: `当前是空白会话，预设「${displayTitle(card)}」与会话内容匹配：${(item.matchedTerms ?? []).slice(0, 4).join(', ')}。`,
      });
    }
  }

  candidates.sort((a, b) => (
    b.score - a.score
    || (a.trigger === 'long-context' ? -1 : 0) - (b.trigger === 'long-context' ? -1 : 0)
    || a.id.localeCompare(b.id)
  ));
  const seenIds = new Set();
  const seenSlash = new Set();
  const out = [];
  for (const suggestion of candidates) {
    if (seenIds.has(suggestion.id)) continue;
    if (suggestion.slashName) {
      if (seenSlash.has(suggestion.slashName)) continue;
      seenSlash.add(suggestion.slashName);
    }
    seenIds.add(suggestion.id);
    out.push(suggestion);
    if (out.length >= opts.maxSuggestions) break;
  }
  return out;
}

export { DEFAULT_OPTIONS as SUGGEST_DEFAULT_OPTIONS, TOOL_PROMPTS, CAPABILITY_SUMMARIES };
