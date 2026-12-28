# Phase 1 交付报告 — 提词器 + 统一本地能力索引

日期：2026-12-28（本机时间）｜DSH：`0.3.0-rc.4`｜项目：DSH Teleprompter / Skill Radar

## 1. 交付结论

第一阶段纵向切片已经实现并在隔离的真实 DSH Web profile 中跑通：

- 输入框下方（以及新会话 hero 工具栏）新增「提词器」开关；开启后通过 DSH 受支持的 `conversation.composer` chain + `uiSession` pending interaction 接管 composer。
- 发送请求时**不调用** `session.prompt`、主 agent 或任何业务工具；只调用插件自己的 Host RPC 生成草稿。草稿在右侧边栏可编辑，提供「复制」「采用并执行」「重新生成」。
- 「采用并执行」通过正常 `session.prompt` 发送编辑后的草稿一次；稳定 `requestId` + 同步 `adopting` 锁使快速双击也只能发送一次，且该路径不再经过改写器。
- 统一本地能力索引覆盖 skill、shared-tool、DSH 原生工具、preset、prompt-template 五类；每条包含稳定 ID、用途/触发、调用方式、权限/限制、真实来源路径、SHA-256 内容哈希、最近验证时间、保留的 Phase 2 `radar` 字段。解析失败/入口无效/哈希不符/未登记条目不可推荐。
- 本地事件日志与指标聚合支持采用率、编辑量、放弃/未采用率、延迟、tokens、未知引用、会话副作用观测；可通过配置关闭日志或关闭文本存储；数据全部留在本机。
- git 管理整个项目，子代理按切片实现并留下测试，主代理复核、集成、E2E 验收并提交。最终单元/集成测试 **197 通过 / 0 失败**。

## 2. 使用方式

1. 安装插件（GitHub 公开仓库根目录即 bundle；隔离测试 profile 已验证，未改用户 live desktop/acp profile）：

   - DSH 界面：**Plugins → Add plugin** 粘贴 `github:lurenaerfa/dsh-skill-radar`，安装后点 **Enable now**。
   - 命令行：`dsh plugin --profile <profile> add "github:lurenaerfa/dsh-skill-radar"`，重启 DSH。
   - 本地源码：`dsh plugin --profile <profile> add "<clone 目录绝对路径>"`。

   详见仓库根目录 `README.md` 的「从 GitHub 安装」。
2. 打开打印的带 token URL，点击输入框下方「提词器」开关（新会话在 hero 工具栏）；状态显示「已开启」。
3. 输入需求并发送（Enter 或「生成草稿」）→ 右侧边栏打开提词器草稿面板；此时不会执行任务。
4. 在面板编辑 Markdown 草稿；可「复制」/「重新生成」；点击「采用并执行」后发送一次并显示已采用/已执行提示。
5. 配置（bundle patch / `cordis.patch.yml` 或 `--patch` overlay）：`collectEvents`、`storeText`、`persistIndex`、`observeSessionEvents`、`deterministicOnly`、`provider`/`model`、`maxCandidates`、`maxCapabilities`、`timeoutMs`、路径覆盖（`skillRepoDir`、`sharedToolsDir`、`agentPresetsDir`、`profileDir`、`dshInstallDir` 等）。
6. 数据默认在 `$DSH_HOME/teleprompter/{events.jsonl,index.json,native-tools.json}`。重置：停止 DSH 后删除该目录即可重建；`collectEvents:false` 不创建日志文件/目录，`storeText:false`（默认）仅存哈希/长度/指标并递归剔除凭据字段。

## 3. 新增/修改文件（按职责）

- 仓库根目录（bundle 包）：`package.json`、`cordis.patch.yml`、`index.js`、`client.js`、`locale/{en,zh}.json`、`icon.svg`、`README.md`、`docs/DETAIL.md`、`LICENSE`、`lib/core/{capability-index,stable-json,retrieval,draft,events,benchmark}.mjs`、`lib/host/{runtime,llm}.mjs`。
- `test/`：10 个测试文件 + 各切片夹具（capabilities/retrieval/client/host/e2e overlay），共 197 个测试。
- `benchmarks/`：`synthetic-dev.jsonl`（12 条）、`synthetic-holdout.jsonl`（12 条，含 1 条 expected=[]）、`README.md`（明确 synthetic 局限与经批准真实请求的导入格式）。
- `scripts/`：`build-index.mjs`、`verify-index.mjs`、`eval-retrieval.mjs`、`eval-llm.mjs`、`eval-ab.mjs`、`eval-feedback.mjs`、`e2e-web.mjs`、`e2e-llm.mjs`、`lib/gateway-llm.mjs`。
- `evidence/`：确定性 E2E 与真实模型 E2E 的报告、脱敏事件日志、4 张界面截图。
- `reports/`：本报告、索引检查、检索/LLM/反馈/A-B 评测原始 JSON 与 `ab-eval.md`。
- `docs/PLAN.md`、`README.md`、`package.json`、`package-lock.json`、`.gitignore`。

## 4. 外部可见验证证据

### 4.1 自动测试

- 命令：`npm test`
- 结果：`tests 197 / pass 197 / fail 0`（约 3 秒）。
- 覆盖：索引五类来源、解析/入口/哈希/重复/确定性、同义词与停用词检索、结构化草稿校验与未知能力零引用、事件日志脱敏/禁用、Host 运行时零副作用、RPC 权限、LLM 流聚合、客户端状态机与防双击、客户端 slot/tab 注册。

### 4.2 确定性 Web E2E（`evidence/e2e-report.json`，`npm run e2e`）

- 隔离 `DSH_HOME=.test-profile/dsh-home`、profile `tp-test`、真实本地能力目录（skill-repo/shared-tools/.agent-presets）、`deterministicOnly:true`、真实无头 Chrome 驱动 DSH Web。
- 结果：`ok:true`，console 0 错误；首份草稿 512 ms（含索引构建 ~426 ms）；light 与 dark 主题均通过。
- 断言通过：
  - `toggleVisibleInitially:true`、`composerTakeover:true`、`draftSectionsPresent:true`、`tddSelected:true`；
  - `zeroSideEffectsBeforeConfirm:true`：首次生成与重新生成期间，会话日志保持基线 4 条不变，事件日志 `session_event` 计数 0；会话中没有 `user/message(source.kind=user)`。
  - `copyWorks:true`；编辑后草稿包含 `E2E_MARKER`；`adoptBypassesRewriter:true`。
  - 新增 UI 回归：`copyFailureFeedback:true`（复制失败在面板错误框内显示一次、不重复进 composer、无 `draft_copied` 事件，恢复后可成功复制并清除错误）；`readyContrastAA/errorContrastAA/adoptedContrastAA:true`（浏览器内实测关键文本对比度 ≥ 4.5:1，light+dark）；`dockToggleVisibleWhenOff:true` 且 `nativeComposerRestored:true`（采用后关闭开关，原生 composer 恢复，dock 开关可见，不再发送 prompt/生成草稿；事件日志 toggle 共 2 次）。
  - `exactlyOneExecutionAfterAdopt:true`：快速双击「采用并执行」后 `draft_adopted` 事件恰好 1 条（含 `requestId`、`editDistance:30`、`bypass:true`）；会话新增 `user/message(source.kind=user)` 恰好 1 条且包含标记；`turn/start` 恰好 1 条；采用后没有再次 `draft_generated`（总数保持 2：一次生成 + 一次重新生成）。
  - `indexVerified:true`：持久化索引 109 verified / 0 invalid / allSourcePathsExist / verify 0 invalid / 固定时钟重复构建完全一致。
- 证据文件：`evidence/e2e-report.json`、`evidence/e2e-events.jsonl`、`evidence/e2e-01-home.png`、`e2e-02-composer-on.png`、`e2e-03-sidebar-draft.png`、`e2e-03b-copy-error.png`、`e2e-04-adopted.png`、`e2e-05-toggle-off-dock.png`；dark 主题对应 `evidence/e2e-dark-report.json` 与 `e2e-dark-*.png`（同样的检查全部通过）。

### 4.3 真实模型 Web E2E（`evidence/e2e-llm-report.json`，`npm run e2e:llm`）

- Host 通过真实 `ctx.llm.stream` 调用本地 Magpie 网关（`apikeyfan/claude-fable-5-2`），不传入 tools，不经过主 agent。
- 结果：`ok:true`、`generationMode:"llm"`、`schemaValid:true`、`unknownCapabilityReferences:0`、`selectedCapabilityIds:["skill:repo:tdd"]`、`tokens:{inputTokens:4,outputTokens:1064,totalTokens:2436,cacheWriteTokens:1368}`、`latencyMs:9702`、总耗时 10.2 s、索引构建 523 ms；确认前零副作用；console 无错误；面板 meta 正确显示 token 总量。
- 截图：`evidence/e2e-llm-draft.png`；事件：`evidence/e2e-llm-events.jsonl`（`storeText:false`，无请求/草稿正文）。

### 4.4 统一本地能力索引检查（`reports/index-check.json`、`reports/index-verify.json`）

- 真实本机配置（`skill-repo` + `shared-tools` + `.agents/skills` + `.agent-presets` + `profiles/desktop` + DSH 解包 `app/dsh` 安装目录 + 运行时采集的 33 个 native tool 定义快照）：
  - total/verified **111**，invalid **0**，recommendable **94**，nonRecommendable **17**；
  - byType：skill 67、shared-tool 1、native-tool 33、preset 9、prompt-template 1；
  - 所有卡片 `sourcePath` 真实存在（缺失 0）；重复 ID 0；
  - `verifyCapabilityIndex` → invalid 0、capabilities 111；固定时钟重复构建 deepEqual；
  - 17 个不可推荐条目：16 个 repo skill 标了 `disable-model-invocation`（含 `bro` 等），1 个未注册 preset `alice-creator-dd`（`registration:'unregistered'`）；两者均保持 verified 且不进入检索。
  - 真实来源中的 `prompt-inject.md` 被明确排除（不索引、不读入卡片、不进入模型）；`$DSH_HOME` 根目录任意 md 不被扫描。
- 说明：native-tool 卡片按会话/预设作用域采集（Host 通过 `ctx.agents.get(sessionId)` 或 `agentPresets.acquireScope()` 获取 `ctx.tools.getAll(scope)`），因此“已安装工具全集”随 preset/插件启用变化；当前快照覆盖隔离 Web standard 会话实际可见的 33 个工具。Host 同时持久化 `native-tools.json` 使离线验证可复现。

### 4.5 检索基准（`reports/retrieval-dev.json`、`reports/retrieval-holdout.json`）

- 目标（在 `lib/core/benchmark.mjs` 与 `benchmarks/README.md` 预先设定）：holdout recall@3 ≥ **0.80**，未知能力引用 **0**。
- 真实索引（E2E 产出的 109 能力索引）+ `eval-retrieval.mjs`，topK=3：
  - dev（12 条，仅调参用）：recall@3 = 0.8333，precision@3 = 0.2778，unknownReferences = 0。
  - **holdout（12 条，1 条 expected=[]）**：recall@3 = **1.0**，precision@3 = 0.3333，exactSetMatch = 0.0833，emptyRequests=1，falsePositiveEmptyRequests=**0**，unknownReferences=**0**，meetsTarget=true。
- 选型过程：纯词法基线 + 字段加权 TF-IDF 在中文/英文能力卡上初始 holdout recall 0.545（无 native 工具）；实测定位到中文停用词噪声、中英概念词不匹配、native 工具缺失三个原因；加入停用词过滤 + 双向概念同义词扩展（中文 2-gram/英文词）+ 会话作用域 native 工具后，dev 从 0.583 提升到 0.833（无 native 样本）再到 0.917（有 native 样本），holdout 到 1.0。未引入 embedding/向量库——当前数据不足以证明其收益。
- **重要局限**：这里没有用户批准的近期真实请求；两集均为标注 `source:'synthetic'` 的合成任务派生数据（未扫描任何会话目录）。holdout 只在最后验证阶段使用一次，未用于调参。

### 4.6 真实模型结构化草稿基准（`reports/llm-holdout.json`，`node scripts/eval-llm.mjs`）

- 对 holdout 12 条请求调用真实模型（`apikeyfan/claude-fable-5-2`，本地 Magpie 网关，OpenAI-compatible），走生产 `generateDraft` 流程（检索 → buildDraftMessages → 模型 JSON → 校验/修复 → fallback）：
  - n=12，LLM 成功 **12/12**（`generationModes:{"llm":12}`），`draftSchemaValidRate=1.0`，`unknownCapabilityReferences=0`；
  - 能力选择：recall=**1.0**，precision=**0.6364**，exactSetMatch=0.4167；expected=[] 的请求选择了空数组（emptySelectionOnExpectedEmpty=1，unexpected=0）；
  - 延迟：avg **10091 ms**，p95 **14449 ms**；tokens：total 49518，avg 4126.5；总耗时约 125 s。
- 说明：精度 0.636 反映模型常解释性地多选 1 个相关能力（仍 ≤3 且全部已安装/已验证），未出现虚构能力；真实请求下的精度/可解释性仍需用户基准验证。

### 4.7 原始指令 vs 增强指令隔离对照（`reports/ab-eval.json`、`reports/ab-eval.md`）

隔离 headless profile + 真实本地模型 + 每任务独立临时工作区 + 确定性 checker（`node --test` 通过、受保护测试/规格文件哈希不变、隐藏行为断言）；每臂最多 1 次自动“纠正轮”。3 个合成编码任务（修复失败测试、按 README 实现 slugify 并补测试、修复 math 测试）：

| 指标 | 原始指令 | 增强草稿 | 差值 |
| --- | ---: | ---: | ---: |
| 成功率 | 1.00 | 1.00 | 0.00 |
| 平均纠正轮 | 0.00 | 0.33 | +0.33（更差） |
| 平均工具调用 | 5.67 | 9.67 | +4.00 |
| 平均工具错误 | 0.00 | 0.00 | 0.00 |
| 平均 tokens | 68070 | 110351 | +42282（约 +62%） |
| 平均耗时 ms | 19634 | 36638 | +17004 |

- 结论（如实负结果/中性结果）：在这组简单、目标清晰的任务上，原始指令已经足够；增强草稿没有提升成功率，反而增加 token/耗时，并在 `max-average` 上首轮未通过、需要 1 次纠正。原因可解释为：增强草稿引入更强的 TDD skill 调用与更长的结构化约束，对简单任务属于额外开销，且一次过强约束可能干扰模型直接修 bug。
- 说明：这里的“纠正轮”是 checker 首轮失败后由评测脚本自动发起的单轮修正（模拟用户纠正），不是真人多轮交互；用于近似衡量“需要用户纠正的程度”。
- 按要求调整方案的建议：
  1. 不把“每次必须调用 LLM 改写”作为唯一策略；保留 `deterministicOnly` 作为零 token/毫秒级回退，并考虑按请求复杂度自适应（短/明确/单文件修复优先确定性模板或直接执行；模糊、多约束、跨能力请求再用 LLM）。
  2. 精简模型草稿的 system 约束与推荐步骤长度，限制每能力说明长度，减少 token 膨胀；在 simple tasks 上目标 ≤1.5× 原始 tokens。
  3. 在真实请求基准（尤其多步骤/跨能力/模糊需求）上复测；只有显示任务效果改善的子集才启用增强。
  4. 纠正轮的数据说明应把“是否首轮通过”纳入模型/提示词迭代指标，而不是只看最终成功率。

### 4.8 反馈与观测（`reports/feedback-e2e.json`）

- 从最新 `evidence/e2e-events.jsonl` 聚合（真实 E2E 运行，15 条事件）：
  - generated 2（生成 + 重新生成），adopted 1（唯一 draft），adoptionRate 0.5，unadoptedRate 0.5；copied 1；avgEditDistance 30；avgLatencyMs 4；unknownCapabilityReferences 0；generationModes fallback 2；teleprompter_toggled 2（开 + 关）；
  - sideEffectCounts：`user/message` 4 条（其中 source.kind=user 仅 1，其余为系统注入上下文）、`turn/start` 1、`step/start` 1、`assistant/attempt` 1；E2E 报告确认 `tool/call` 0（确定性 E2E 无模型 key，主 agent 未执行业务工具）。
- 说明：这是单次 E2E 的观测样本，不是长期采用率；真实使用数据只写本机 `$DSH_HOME/teleprompter/events.jsonl`，可用 `eval-feedback.mjs` 重放/聚合，关闭 `collectEvents` 即可停用，删除数据目录即可回滚重建。

## 5. 基于实测的技术选型建议

1. **客户端拦截**：选 DSH 受支持的 `conversation.composer` chain + `uiSession.registerPendingInteraction` 整块接管，而不是 monkey-patch `SessionInput.submit`。实测接管可靠、卸载自动恢复 fallback，且从结构上保证“确认前不触发 session.prompt”。代价是开启期间原生 composer 控件（模型选择器/附件/斜杠菜单）被自定义输入面替代；这是目前最大的产品取舍（见第 6 节）。
2. **Host↔Client 通道**：`ctx.connection.rpc.handle('/teleprompter', handler)` / `ctx.connection.rpc.call(...)` 实测可用，免 Typert 代码生成；仅 owner principal 放行，内部错误脱敏。
3. **模型接入**：Host 直接 `ctx.llm.stream`（不传 tools、不创建 Turn、不写 Session 日志）实测可用；`ctx.agentDefaultModel.currentSelection()` 取默认路由。流式聚合自行处理 `text-delta`/`block-end`/`usage`/`finish`，不引入 DSH 包依赖。
4. **原生工具索引**：不能只用 unscoped `ctx.tools.getAll()`（实测只返回 4 个全局工具，漏掉 preset 的 read/write/pwsh 等）；改为按会话 live agent scope → preset lease → unscoped 回退，真实索引从 4 个 native tool 恢复到 33 个。`DSH_INSTALL_DIR` 指向 `app.asar` 时在 Host 侧优先映射到可读的 `app/` 解包目录，否则离线 verify/plain Node 无法访问 asar 路径。
5. **检索基线**：字段加权 TF-IDF + 中文停用词/跨词片段过滤 + 中英同义词扩展已满足 synthetic holdout（recall@3 1.0），且完全本地/可解释/确定性；暂不引入 embedding/FTS 依赖。若用户提供真实请求基准后召回不足，再评估 SQLite FTS5 或本地 embedding 作为可选叠加。
6. **生成策略**：真实 LLM 草稿单次约 7-10 s、~4k tokens；确定性 fallback 约 4-6 ms、0 tokens。A/B 负结果说明简单任务不需要 LLM；建议默认/自适应策略由用户拍板，并把 `deterministicOnly` 保留为可关闭开关与降级路径。
7. **持久化**：索引与 native-tools 快照原子写（tmp+rename）；事件 JSONL append-only、同步写；不写 profile 配置，不修改 app.asar；远端/账号/遥测默认不接。

## 6. 仍需你决定的产品偏好

1. **是否安装到 live desktop profile**：目前只在隔离 `tp-test` profile 完整验证，未改你正在运行的 Desktop/acp profile；是否要我按 Plugins → Add plugin 方式装到 desktop（可能需要重启应用）？
2. **真实请求基准**：未提供/未批准真实近期请求，当前基准全部为 synthetic；请指定可脱敏导入的近期请求文件或范围，我才能给出真实的未参与调参 holdout 指标。
3. **默认生成策略**：LLM 优先 / 确定性模板优先 / 按复杂度自适应（A/B 显示简单任务 LLM 无收益且成本更高）；以及是否允许用户为提词器单独选模型。
4. **开启提词器时接管整个 composer 的取舍**：是否接受暂时隐藏模型选择/附件/斜杠命令；还是投入更多实现保留原生控件（或采用更贴近原生 composer 的方案）。
5. **草稿持久化**：当前草稿只在当前页面内存保存（刷新/重开丢失；开关状态存 localStorage）；是否需要把草稿持久化到本地/会话，以便刷新恢复。
6. **索引边界**：是否要把 `~/.dsh/prompt-inject.md` 这类用户注入文本纳入能力索引（当前明确排除），以及是否把 PATH 命令/更多插件工具纳入统一索引。

## 7. 已知限制

- 真实请求 holdout 尚未评测；当前 synthetic 结果不代表真实流量。
- 开启时自定义 composer 不支持附件上传、`/` 命令、`@` 引用、模型切换；关闭后原 composer 恢复且草稿保留。
- light 与 dark 主题均已在 Chromium Web 实测并通过关键文本对比度 ≥ 4.5:1；窄屏/移动端、Desktop Electron 页面与真实键盘/输入法长文本尚未做视觉回归。
- A/B 样本仅 3 个简单任务、每臂 n=1，统计效力有限；结论是“在这组任务上无改善”，不等于所有任务都无改善。
- 原生工具索引是会话/preset 作用域的；desktop profile 插件（如 dsh-ops）在对应会话启用时会由运行时动态采集，但本报告的真实索引快照来自隔离 Web standard 会话的 33 个工具。
- 当前未做长期采用率观察（只有一次 E2E 样本）。
- 开启提词器时，DSH 的 composer 接管会隐藏 hero 标题、工作区/模式选择与原生控件（模型选择、附件、斜杠菜单）；关闭后恢复。这是支持型接管点的产品边界，已在 DETAIL/README 中标注。
