# 提词器（Teleprompter）使用说明

DSH 插件（包名 `@local/dsh-teleprompter`）：根据当前会话内容与本机已安装的技能、斜杠命令、工具、预设 Agent 和提示词模板，在右侧边栏提示下一步可以调用什么、怎么调用、为什么现在调用。它不接管输入框、不修改会话内容、不自动发送消息。

## 安装

- **DSH 界面（推荐）**：左侧 **插件 / Plugins → 添加插件 / Add plugin**，粘贴 `github:lurenaerfa/dsh-skill-radar`，点击 **安装**，完成后点击 **立即启用**（或稍后在已安装插件中开启 **提词器**），必要时重启 DSH。
- **命令行**：退出 DSH 后运行 `dsh plugin --profile <你的-profile> add "github:lurenaerfa/dsh-skill-radar"`，再启动 DSH。
- **本地源码**：克隆仓库后运行 `dsh plugin --profile <你的-profile> add "<克隆目录绝对路径>"`。
- 卸载：插件页移除，或 `dsh plugin --profile <你的-profile> remove @local/dsh-teleprompter`。
- 更新：通过 `github:` 地址安装的版本未固定提交，不支持自动更新；卸载后重新添加即可。

## 功能

1. **输入框下方入口**：原生输入框保持原样；新增 **提词器建议** 按钮（显示当前建议数量），点击打开/刷新右侧边栏建议面板。空会话 hero 工具栏与已有会话输入框下方均有入口。
2. **自动建议**：插件观察当前会话的直接用户消息、助手回复和原生输入框草稿；在首次出现建议或首次检测到长上下文时自动打开侧边栏面板；面板打开后随会话/草稿变化自动刷新（约 1.5 秒轮询 + 草稿变化 350 毫秒防抖），也可手动点击 **刷新**。
3. **建议卡片**：每张卡片显示能力类型（技能/命令/工具/预设/提示词模板）、名称、可直接使用的调用文本、作用说明、为什么现在推荐、真实来源路径；“作用”和“为什么现在推荐”以醒目的蓝色胶囊标签展示。除能力名、斜杠命令、工具名、路径等关键字外，描述统一为中文（英文元数据通过内置中文映射或中文通用说明生成）。以及：
   - **复制**：复制调用文本（或建议的提示词文本）到剪贴板；
   - **填入输入框**：只把建议文本写入原生输入框草稿，不发送；用户可继续编辑并自行发送。
   - 预设 Agent 仅在空白会话且匹配时提示在输入框上方选择，不提供自动切换。
4. **典型规则**：
   - 新需求/草稿：若安装了 `/in-your-own-words`（或其他“复述目标”同名/描述匹配技能），推荐 `/in-your-own-words <当前需求>` 并解释其作用是复述目标与问题、先确认理解。
   - 代码/测试意图：推荐 TDD 类技能（如 `/tdd <需求>`）及 `pwsh` 等工具建议。
   - 方案/规划讨论：推荐追问类技能（如 `/grill-me`）；多轮后推荐 `/to-spec`。
   - 上一条助手回复很长（≥400 字符）：推荐 `/bro` 用直白语言复述。
   - 长上下文（默认 ≥4 轮或 ≥6 条直接消息或 ≥6000 字符）：优先推荐 `/compose`（若已安装/注册），否则推荐实际存在的 `/compact`；并可推荐 `/context` 查看上下文构成。
   - 插件发现/联网搜索/长期目标/复盘/交接等意图：匹配已安装命令/技能；其他已安装用户可调用技能和命令按中英词法相关性排序。
   - 工具、提示词模板按内容相关性补充推荐；不可验证或不可推荐的条目不参与。
5. **不修改会话**：插件从不调用 `session.prompt`、主 Agent 或业务工具；发送始终由用户使用原生输入框完成。

## 推荐能力来源与校验

| 类型 | 来源 | 说明 |
| --- | --- | --- |
| `skill` | `~/.dsh/skill-repo`、`~/.agents/skills`、DSH 内置/插件技能 + 当前会话的用户可调用技能目录 | 解析 `SKILL.md` frontmatter，读取 `disable-model-invocation` / `user-invocable` 与 `argument-hint`。用户可调用技能以 `/name` 进入建议；`disable-model-invocation` 技能仍是可推荐的用户可调用技能；两者都不可调用的技能不可推荐。 |
| `command` | 当前 Agent 的 DSH 命令注册表（`ctx.commands.list(agent)`） | 运行时读取，例如 `/compact`、`/context`、`/find-plugin`、`/free-search`；不会缓存到 `index.json`（索引文件保持可离线校验的文件来源）。 |
| `native-tool` | 当前 Agent/preset 可见的原生工具 | 仅作为“让 Agent 使用”的建议；按会话/预设作用域读取并写入 `native-tools.json` 快照。 |
| `preset` | `~/.dsh/.agent-presets`、内置与 profile 插件 preset | 仅在空白会话且匹配时提示在预设选择器中选择；未注册 preset 不可推荐。 |
| `prompt-template` | 已安装包 `prompts/*.md` 与显式配置目录 | 仅保存元数据与哈希；任意根目录 prompt 文件（包括 `prompt-inject.md`）被明确排除。 |
| `shared-tool` | `~/.dsh/shared-tools/registry.json` | 已登记且有效的共享工具进入统一索引（当前建议规则主要面向用户可调用技能/命令/工具/预设/模板；未登记目录不进入推荐）。 |

能力卡包含稳定 ID、用途、调用方式、权限、真实来源路径、SHA-256 内容哈希、最近验证时间与 Phase 2 Skill Radar 预留字段；来源缺失、入口无效、哈希不符的条目不进入推荐。

## 隐私与本地数据

- 所有推荐在本机确定性计算，**不调用外部模型或服务**，不上传会话内容。
- 默认数据目录：`$DSH_HOME/teleprompter`：
  - `events.jsonl`：只记录 `suggestions_shown`（建议 ID/类型/数量/触发原因/上下文规模）、`suggestion_copied`、`suggestion_filled` 等；不记录消息正文或建议文本；
  - `index.json`：文件型能力索引快照；
  - `native-tools.json`：原生工具定义快照。
- `collectEvents: false` 完全停用事件日志（不创建目录/文件）；`storeText: false`（默认）不保存任何正文并递归剔除疑似凭据字段。
- 重置/重建：停止 DSH 后删除 `$DSH_HOME/teleprompter`；下次建议时自动重建，或使用仓库脚本构建/校验。
- Phase 2 预留：每张能力卡保留 `radar` 对象；第一阶段不做网页发现、每日推荐或安装器。

## 配置

Host 配置键均可选（`cordis.patch.yml` 或 `--patch` overlay）：

- 建议：`maxSuggestions`（默认 4）、`longContextMinTurns`（4）、`longContextMinMessages`（6）、`longContextMinChars`（6000）、`indexCacheTtlMs`（15000）
- 数据与观测：`dataDir`、`collectEvents`、`storeText`、`persistIndex`
- 路径覆盖：`dshHome`、`skillRepoDir`、`sharedToolsDir`、`agentsSkillsDir`、`agentPresetsDir`、`dshInstallDir`、`profileDir`、`promptTemplateDirs`、`nativeToolsSnapshot`

## 已知限制

- 推荐由规则 + 词法匹配驱动，不是通用语义模型；可能错过合理调用时机，或给出相关性一般的额外能力（最多 `maxSuggestions` 张卡片）。
- `/compose` 不是 DSH `0.3.0-rc.4` 基础安装自带命令；若环境中未安装同名命令/技能，插件会提示实际存在的 `/compact`，不会编造 `/compose`。
- 预设切换需要在空白会话的输入框上方选择器完成；插件只给选择提示。
- 侧边栏建议实时读取当前会话与草稿；不读取、不推荐未安装/未登记能力。
- 已在 Windows + DSH `0.3.0-rc.4` Web 的 light/dark 主题验证；macOS/Linux、Desktop Electron、窄屏未做视觉回归。
- 场景基准为合成数据（`benchmarks/suggestion-scenarios.jsonl`）；未读取用户真实会话用于评测。

## 验证

- `npm test`：100 个单元/集成测试（索引策略、合并运行能力、推荐规则、上下文提取、中文描述映射与回退、Host 运行时、RPC、事件脱敏、客户端控制器/组件）。
- `npm run e2e`：隔离 DSH Web 浏览器 E2E（真实本地技能/命令；原生输入框、自动侧边栏、`/in-your-own-words` 建议、复制/填入不发送、原生发送、4 轮后 `/compact`、索引校验、light/dark 对比度）。
- `npm run eval:suggest`：合成会话场景推荐基准。
- `npm run eval:feedback -- --events evidence/e2e-events.jsonl --json`：建议展示/复制/填入与副作用汇总。
- `node scripts/build-index.mjs` / `node scripts/verify-index.mjs`：离线索引构建/校验。
