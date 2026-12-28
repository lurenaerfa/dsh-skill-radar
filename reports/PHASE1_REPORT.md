# Phase 1 修订报告 — 上下文能力建议（提词器）

日期：2026-12-28（本机时间）｜DSH：`0.3.0-rc.4`｜插件：`@local/dsh-teleprompter`

## 1. 本次修订结论

根据反馈，第一阶段的核心行为已经从“改写用户输入并生成待采用草稿”修订为：

> **根据用户当前会话内容、原生输入框草稿和本机已安装的技能、斜杠命令、工具、预设 Agent、提示词模板，在右侧边栏提示用户在适当位置调用什么能力、如何调用以及为什么现在调用。**

插件现在：

- **不接管原生输入框**，不注册 `conversation.composer` 覆盖（E2E 断言 `noComposerTakeover:true`）。
- **不调用 `session.prompt`**，不修改会话内容，不自动发送消息；点击「复制」只写剪贴板，点击「填入输入框」只改原生输入框草稿。
- **自动打开右侧边栏**展示建议卡片；输入框下方和空会话 hero 工具栏提供「提词器建议」入口与数量角标。
- 卡片展示：能力类型、名称、可直接使用的调用文本、作用说明、为什么现在推荐、真实来源路径；支持「复制」与「填入输入框」。
- 覆盖五类本地能力：用户可调用技能、DSH 斜杠命令、原生工具、预设 Agent、提示词模板；`disable-model-invocation` 技能按 DSH 语义作为 `/name` 用户可调用技能进入推荐。

用户给出的两个例子在真实 DSH Web 环境中的结果：

1. 在原生输入框输入 **“我想写个提醒每天饮食、减肥的程序”**：
   - 侧边栏自动打开，首张建议卡片为 **`/in-your-own-words 我想写个提醒每天饮食、减肥的程序`**；
   - 卡片显示作用：“让 DSH 用自己的话复述它理解的目标和问题，先确认双方理解一致。”
   - 显示推荐原因：“检测到你正在输入新需求「我想写个提醒每天饮食、减肥的程序」，可先让 DSH 用自己的话复述目标与问题，确认理解一致后再发送或开始实现。”
   - 同时给出 `/tdd ...` 与 `pwsh` 工具建议（因需求含“程序”）。
2. 发送消息并继续对话到 **4 轮** 后：
   - 侧边栏提示 **`/compact`**，说明“把较早的会话历史压缩成摘要，释放上下文空间，让长对话继续进行。”，并显示“当前会话已有 4 轮 / 4 条对话消息，累计约 61 字符，上下文较长；可用 /compact 压缩上下文后继续。”
   - 关于 `/compose`：当前 DSH `0.3.0-rc.4` 基础安装与用户本机能力列表中没有名为 `compose` 的命令或技能，因此实际提示为真实存在的 `/compact`；引擎规则优先匹配 `/compose`，若用户环境安装/注册了 `/compose` 命令或同名技能，将优先提示 `/compose`（合成基准 `suggest-03` 验证了该优先级）。

## 2. 实现与文件

- 根目录即 DSH bundle（GitHub 直接安装）：`package.json`、`cordis.patch.yml`、`index.js`、`client.js`、`lib/`、`locale/`、`docs/DETAIL.md`、`icon.svg`、`README.md`、`LICENSE`。
- `lib/core/capability-index.mjs`：技能索引按 DSH 语义解析 `user-invocable` / `disable-model-invocation`（用户可调用技能 `recommendable:true`，invocation 为 `/name`）；新增 `mergeRuntimeCapabilities` 合并运行时斜杠命令与当前会话的用户可调用技能目录。
- `lib/core/suggest.mjs`（新增）：会话上下文提取（只统计直接用户/助手消息，忽略注入上下文；提取草稿、轮次、字符数、已用斜杠命令、工具使用、压缩事件）、长上下文判定、确定性规则 + 中文/英文词法匹配推荐引擎、去重、数量上限与禁止推荐已使用命令。
- `lib/core/zh-descriptions.mjs`（新增）：为当前已安装的英文技能/工具/命令/预设元数据提供中文描述映射；未收录的能力按类型回退为中文通用描述，保证侧边栏除能力名、命令、工具名与路径等关键字外均为中文；同时修正了长上下文压缩匹配把 `/handoff` 的英文 “Compact the conversation into a handoff document” 误判为压缩命令的问题。
- `client.js` 样式：将“作用”“为什么现在推荐”改为醒目的蓝色胶囊标签（light/dark 双主题对比度均通过 AA 4.5:1 校验）。
- `lib/host/runtime.mjs`：重写为 `suggest` / `event` / `status` RPC；TTL 缓存已验证的文件能力索引；原子写 `index.json` 与 `native-tools.json`；事件白名单只接受 `suggestions_shown` / `suggestion_copied` / `suggestion_filled` / `teleprompter_panel_opened` 并剥离文本。
- `index.js`：Host 注入 `sessionQuery`（读取会话事件）、`sessionSkillCatalog`（当前会话用户可调用技能）、`commands` + `agents`（当前 Agent 注册的斜杠命令）、`tools` + `agents` + `agentPresets`（会话/预设作用域原生工具）、RPC 通道；不再注入 `llm`/`agentDefaultModel`，不调用模型。
- `client.js`：重写为建议侧边栏；`createSuggestionController` 负责轮询（1.5s）、草稿订阅防抖（350ms）、建议签名去重、自动打开（首次建议/首次长上下文）、复制/填入；`conversation.input.for` 读写原生草稿；无 `conversation.composer` 覆盖、无 `session.prompt` 调用。
- `scripts/e2e-web.mjs`：重写为真实浏览器验收（原生 contenteditable 输入、自动侧边栏、`/in-your-own-words` 建议、复制/填入不发送、原生发送、4 轮后 `/compact`、light/dark 对比度、索引校验）。
- `scripts/eval-suggest.mjs` + `benchmarks/suggestion-scenarios.jsonl`：合成会话场景基准。
- 删除旧的 draft/LLM/AB/旧 E2E 代码、旧基准、旧报告与旧截图，避免 GitHub 上出现与当前功能不符的说明和证据。
- `README.md`、`docs/DETAIL.md`、`docs/PLAN.md` 已按新功能重写；安装方式仍为 GitHub 根目录直接安装。

## 3. 自动化测试与真实运行证据

### 3.1 单元/集成测试

- `npm test`：**100 / 100 通过**（约 4 秒）。
- 覆盖：能力索引用户调用策略与运行时命令/技能合并、会话上下文提取、推荐规则（新需求、长上下文、编码、规划、长回复、搜索、插件发现、预设、空会话、去重与已用命令抑制）、Host 运行时与 RPC、事件脱敏与建议汇总、客户端控制器（轮询/防抖/签名去重/自动打开/复制/填入/不发送）、组件渲染与 slot 注册（无 composer 接管）。

### 3.2 真实 DSH Web E2E（`evidence/e2e-report.json` / `e2e-dark-report.json`）

隔离 `DSH_HOME=.test-profile/dsh-home`、profile `tp-test`、真实本地技能仓库（通过 overlay 配置 `skill-filesystem.customSkillDirs` 指向本机 `skill-repo/skills`）、真实共享工具与预设目录；light 与 dark 两套主题均 `ok:true`：

- 原生输入框存在，`noComposerTakeover:true`、`panelBeforeInput:false`、`dockButtonVisible:true`（初始 scope=hero）。
- 输入草稿后 `sidebarAutoOpened:true`；首张建议 `skill:repo:in-your-own-words`，文本逐一匹配 `/in-your-own-words 我想写个提醒每天饮食、减肥的程序`，描述与原因文案见第 1 节；`chineseDescriptions:true`（除关键字外，卡片描述均为中文）；字段标签为 `作用` / `为什么现在推荐`，使用蓝色胶囊标签样式并满足对比度；`zeroSessionSideEffectsBeforeSend:true`（输入/复制/填入期间会话日志无用户消息）。
- `copyWorks:true`（写入剪贴板，记录 `suggestion_copied`；无头 Chrome 未开放 clipboard-read，因此粘贴内容读取未验证，记录为 `null`）。
- `fillWritesComposerOnly:true`：填入后原生输入框文本变为建议文本，会话日志无新增消息。
- `nativeSendWorks:true`：用户按 Enter 发送后，会话日志恰好 1 条 `user/message`（文本为 `/in-your-own-words 我想写个提醒每天饮食、减肥的程序`）、1 条 `turn/start`。
- 继续发送 3 条消息达到 4 轮后：出现 `command:compact` 长上下文建议（`trigger:long-context`、`text:/compact`、`longContextBadge:true`）；`compactFillWritesComposerOnly:true`（只填入输入框、不发送）。
- 对比度：卡片调用文本/说明/原因/类型标签/按钮/上下文摘要/入口按钮在 light 与 dark 下均 ≥ 4.5:1（`contrastAA:true`）。
- 事件：`suggestions_shown:4`、`suggestion_copied:1`、`suggestion_filled:2`、`suggest_failed:0`；事件日志不包含草稿或会话正文。
- 能力索引：持久化文件索引 109 verified / 0 invalid / 106 recommendable / 3 nonRecommendable；所有来源路径存在；`verifyCapabilityIndex` 0 invalid；固定时钟重复构建一致；运行时合并后 UI 上下文显示 **115 项能力**（文件索引 109 + 运行时命令/用户可调用技能目录）。
- 证据截图：`evidence/e2e-01-native-composer.png`、`e2e-02-draft-suggestion.png`、`e2e-03-filled-composer.png`、`e2e-04-sent-native.png`、`e2e-05-long-context-compact.png`、`e2e-06-compact-filled.png` 及 dark 对应文件；`e2e-events.jsonl` / `e2e-dark-events.jsonl` 为脱敏事件日志。

### 3.3 合成场景推荐基准（`reports/suggest-eval.json`，`npm run eval:suggest`）

- 11 条合成会话/草稿场景：通过 **11/11**，top-1 准确率 **1.0**，空会话语料 **1.0**。
- 场景覆盖：草稿新需求 → `/in-your-own-words <需求>`；已发送首条需求 → 同样建议；4 轮长上下文 → 同时安装 `/compose` 与 `/compact` 时优先 `/compose` 并包含 `/compact`；TDD 编码 → `tdd` + `pwsh`；长助手回复 → `/bro`；规划 → `/grill-me`；已使用 `/in-your-own-words` 不再重复；搜索 → `/free-search`；找插件 → `/find-plugin`；空白会话安全需求 → `redteam` 预设；空会话 → 无建议。
- 说明：场景为合成数据，不代表真实用户流量；没有读取用户会话日志用于评测。

### 3.4 反馈聚合（`reports/feedback-e2e.json`）

从最新 E2E 事件日志（7 条事件）聚合：展示建议事件 4 次、唯一建议 9 条、复制事件 1、填入事件 2、长上下文建议展示 1 次；按 trigger：`new-request` 3、`long-context` 1；按类型：skill 10、command 3、tool 2。说明这是一次 E2E 的行为样本，不是长期采用率。

## 4. 技术选型及依据

- **不改会话的只读建议**：用户反馈明确要求建议而非改写；客户端不再注册 `conversation.composer`，不调用 `session.prompt`，只读取会话上下文与原生草稿、写入草稿由用户点击触发。E2E 明确断言无 composer 接管、填入不发送、原生发送恰好一次。
- **本地确定性推荐而非 LLM**：推荐由规则 + 中英词法检索完成；无需模型/API Key，不上传会话内容，毫秒级响应（首次含索引构建约 0.5 秒，之后约几毫秒）；避免把用户会话内容发送给外部模型。实测真实 E2E 中无模型密钥仍能完整给出 `/in-your-own-words` 与 `/compact` 建议。
- **权威能力来源**：
  - 斜杠命令通过 `ctx.commands.list(agent)` 获取当前 Agent 真实注册的命令（`/compact` 由此出现）；
  - 用户可调用技能通过 `ctx.sessionSkillCatalog.list({sessionId})` 获取当前会话可见技能（`/in-your-own-words`、`/tdd` 等由此出现，且与 DSH 的 `/name` 调用路径一致）；
  - 会话内容通过 `ctx.sessionQuery.readSession` 冷读取（不激活/不驱动 Agent）；
  - 原生工具按 Agent/preset 作用域读取；索引文件保持文件来源可离线验证，运行命令与用户技能在内存中合并。
- **前端读取草稿与填入**：通过 `conversation.input.for(sessions.scope(sessionId))` 的 `state` 订阅与 `setDraft` 接入原生输入框；不替换输入框。
- **自动打开与刷新**：首次出现建议/首次长上下文自动打开右侧边栏（每类只自动打开一次）；之后控制器 1.5 秒轮询 + 草稿变化 350 毫秒防抖；建议签名去重避免重复事件。
- **隐私事件**：只记录建议 ID/类型/触发原因/数量/上下文规模与复制/填入动作，事件写入前剥离文本与疑似凭据；`collectEvents:false` 不创建文件（测试验证）。
- **`/compose` 兼容策略**：规则按名称与描述识别压缩上下文能力，优先 `/compose`，否则真实存在的 `/compact`；不硬编码不存在的命令。当前 DSH `0.3.0-rc.4` 实际提供 `/compact`。

## 5. 需要用户决定或提供的事项

1. **`/compose` 来源**：你提到的 `/compose` 在当前本机 DSH 能力中未找到；如果它来自某个插件/技能或你希望我实现一个 `/compose` 命令，请告知来源或希望的行为（例如与 `/compact` 的差异）。
2. **推荐规则偏好**：当前偏保守、可解释的规则 + 词法匹配；是否希望为更多技能补充特定触发规则、调整 `maxSuggestions`、或增加“按会话阶段自动提示”的更多场景（如 `/handoff`、`/to-spec` 阈值）？
3. **自动打开侧边栏**：当前每个会话首次出现建议/首次长上下文会自动打开右侧边栏；是否希望改为仅显示入口角标、不自动打开？
4. **真实会话评测**：当前基准为合成场景；是否允许（在脱敏前提下）导入少量真实会话片段用于评测建议召回/误报？
5. **是否安装到 live desktop profile**：当前仅在隔离 `tp-test` 验证；是否要在你的 desktop profile 中启用并重启 DSH 验证？

## 6. 已知限制

- 推荐引擎是规则 + 词法匹配，不是通用语义模型；可能错过合理时机或给出少量相关性较弱的能力。
- `/compose` 仅在环境中存在同名命令/技能时出现；基础 DSH 提供 `/compact`。
- 预设 Agent 只能在空白会话的输入框上方选择器切换；插件只展示选择提示。
- 草稿/会话正文不写入事件日志；事件日志中不保存建议文本。
- 无头 Chrome E2E 中 clipboard 读取权限不可用，仅验证了复制事件与 UI 反馈；真实浏览器中复制依赖页面焦点与浏览器剪贴板权限。
- 仅在 Windows + DSH `0.3.0-rc.4` Web light/dark 验证；macOS/Linux、Desktop Electron、窄屏与真实输入法长文本未验证。
- 合成推荐基准只有 11 条场景，未使用真实用户会话。
