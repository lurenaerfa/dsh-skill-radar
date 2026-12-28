# 提词器（Teleprompter）使用说明

DSH 插件（包名 `@local/dsh-teleprompter`）：在任务真正执行前，把用户需求改写成右侧边栏里一份可编辑、融合本机已安装能力的指令草稿。

## 安装

- **DSH 界面（推荐）**：左侧 **插件 / Plugins → 添加插件 / Add plugin**，粘贴 `github:lurenaerfa/dsh-skill-radar`，点击 **安装**，完成后点击 **立即启用**（或稍后在已安装插件中开启 **提词器**），必要时重启 DSH。
- **命令行**：退出 DSH 后运行 `dsh plugin --profile <你的-profile> add "github:lurenaerfa/dsh-skill-radar"`，再启动 DSH。
- **本地源码**：克隆仓库后运行 `dsh plugin --profile <你的-profile> add "<克隆目录绝对路径>"`。
- 卸载：插件页移除，或 `dsh plugin --profile <你的-profile> remove @local/dsh-teleprompter`。
- 更新：通过 `github:` 地址安装的版本未固定提交，不支持自动更新；卸载后重新添加即可。

## 功能

1. 在会话输入框下方（以及新会话 hero 工具栏）加入 **提词器** 开关。
2. 开启后，发送请求会接管输入区：**只请求 Host 生成草稿**，不会入队 prompt、不会启动主 Agent，也不会调用业务工具。
3. Host 构建并校验 **统一本地能力索引**，检索少量相关且已验证的能力，再用配置的模型（或确定性回退）生成结构化草稿：
   - 目标
   - 约束
   - 推荐步骤
   - 所选能力与理由
   - 验收标准
   - 能力缺口与说明
4. 草稿在右侧边栏以可编辑 Markdown 呈现，支持：
   - **复制**：复制当前编辑后的草稿；失败时在面板内提示且可重试；
   - **重新生成**：重新生成草稿，不执行任务；
   - **采用并执行**：把编辑后的草稿作为普通用户消息只发送一次（稳定 requestId、同步锁防双击），该次发送绕过提词器改写。
5. 关闭提词器开关后恢复原生输入框。
6. 本地事件日志记录：生成模式、延迟、tokens、选中能力 ID、未知引用数、复制/采用/失败状态、采用时编辑距离，以及使用过提词器的会话的副作用探针（`user/message`、`turn/start`、`tool/call`、`tool/result` 等）。

## 统一本地能力索引

| 类型 | 来源 | 说明 |
| --- | --- | --- |
| `skill` | `~/.dsh/skill-repo` 注册表 + `~/.agents/skills` + DSH 内置/插件技能 | 解析 `SKILL.md` frontmatter；按目录或资产文件计算哈希；`disable-model-invocation` 技能保持已验证但不可推荐。 |
| `shared-tool` | `~/.dsh/shared-tools/registry.json` 与已登记工具 manifest | 只收录已登记、状态有效且入口/调用/自检字段合法的工具；未登记目录报告为无效。 |
| `native-tool` | Host 运行时的当前 Agent/preset 可见工具 | 优先 live Agent 作用域，其次 preset 租约，最后回退到未限定视图；哈希为规范化 `{name, description, parameters}` JSON；来源解析通过 DSH 工具目录、插件清单或包扫描。 |
| `preset` | `~/.dsh/.agent-presets`、DSH 内置 preset 补丁、profile 插件 preset 补丁 | 未注册的本地 preset 保持已验证但不可推荐。 |
| `prompt-template` | 已安装包的 `prompts/*.md` 与显式配置的 prompt 目录 | 只存元数据与哈希，不把完整 prompt 文本发给模型；任意根目录 prompt 文件（包括 `prompt-inject.md`）被排除。 |

每张能力卡包含稳定 id、类型、名称、用途/触发、调用方式、权限限制、真实来源路径、SHA-256 内容哈希、最近验证时间以及为 Phase 2 Skill Radar 保留的 `radar` 字段。解析失败、来源缺失、入口无效、哈希不符的条目不会进入推荐。

## 隐私与本地数据

- 仅本机使用；无账号、云同步或遥测。
- 默认数据目录：`$DSH_HOME/teleprompter`：
  - `events.jsonl`：运行事件与指标；
  - `index.json`：最近一次验证后的能力索引；
  - `native-tools.json`：原生工具定义快照，用于离线复核。
- `collectEvents: false` 完全停用事件日志（不创建目录/文件）。
- `storeText: false`（默认）：剥离请求/草稿/编辑文本，只保留哈希、长度和指标；日志写入前递归剔除疑似凭据字段。
- 重置/重建：停止 DSH 后删除 `$DSH_HOME/teleprompter`（可只删 `index.json`），重启后下次生成时自动重建，或使用仓库脚本离线构建/校验。

## Phase 2 预留字段

每张能力卡保留 `radar` 对象：`reserved`、`installState`、`installTier`、`sourceUrl`、`sourceTrust`、`fetchedAt`、`recommendationState`、`lastRecommendedAt`、`ignoredAt`。第一阶段不做网页发现、每日推荐或安装器。

## 配置

Host 配置键均可选：

- 数据与观测：`dataDir`、`collectEvents`、`storeText`、`persistIndex`、`observeSessionEvents`
- 模型：`deterministicOnly`（不调用模型，使用确定性回退）、`provider`、`model`、`temperature`、`maxTokens`、`timeoutMs`
- 检索与草稿：`maxCandidates`、`maxCapabilities`
- 路径覆盖：`dshHome`、`skillRepoDir`、`sharedToolsDir`、`agentsSkillsDir`、`agentPresetsDir`、`dshInstallDir`、`profileDir`、`promptTemplateDirs`、`nativeToolsSnapshot`

## 已知限制

- 开启提词器时，受支持的输入区接管会替代原生 composer，模型选择器、附件、`/` 命令、`@` 引用以及新会话 hero 标题/工作区模式行会隐藏；关闭后恢复。
- 草稿只保存在当前页面内存；刷新或关闭页面会丢失；开关状态保存在浏览器本地存储。
- 已在 Windows + DSH `0.3.0-rc.4` 的 Web 界面验证 light/dark 主题、关键文本对比度与 E2E 流程；窄屏/移动端、Desktop Electron、真实键盘/输入法长文本尚未做视觉回归。
- A/B 对照在 3 个简单合成编码任务上未显示成功率提升，且增强草稿增加 token 与耗时；详见 `reports/PHASE1_REPORT.md`。
- 当前评测基准为合成数据；真实近期请求基准需要用户批准脱敏后导入。

## 验证

- `npm test`：197 个单元/集成测试。
- `npm run e2e`：隔离 DSH Web 浏览器 E2E（确定性草稿、light/dark、零副作用、采用后恰好一次、复制失败恢复、对比度检查）。
- `npm run e2e:llm`：隔离 DSH Web E2E（真实本地模型）。
- `node scripts/build-index.mjs` / `node scripts/verify-index.mjs`：离线索引构建/校验。
- `node scripts/eval-retrieval.mjs`、`scripts/eval-llm.mjs`、`scripts/eval-ab.mjs`、`scripts/eval-feedback.mjs`：检索、真实模型草稿、A/B 对照与反馈聚合。
