# DSH 提词器（DSH Teleprompter）

> 一个本地优先的 DSH 插件：在任务真正执行前，把你的需求改写成一份**可编辑、融合本机已安装能力**的指令草稿，确认后才发送执行。

[功能](#功能) · [从 GitHub 安装](#从-github-安装) · [使用方法](#使用方法) · [能力索引与隐私](#统一本地能力索引与隐私) · [常见问题](#常见问题) · [开发与验证](#开发与验证)

## 功能

- **提词器开关**：出现在会话输入框下方；新会话的 hero 工具栏也有入口。
- **发送前不执行**：开启后，在提词器输入框发送需求**只会生成草稿**，不会调用 `session.prompt`、主 Agent 或任何业务工具。
- **右侧边栏草稿**：草稿是可编辑 Markdown，固定包含六部分：目标、约束、推荐步骤、所选能力与理由、验收标准、能力缺口与说明。
- **三个操作**：
  - **复制**：复制当前编辑后的草稿（含失败提示与恢复）。
  - **重新生成**：重新生成草稿，仍然不执行任务。
  - **采用并执行**：把编辑后的草稿作为普通用户消息**只发送一次**，然后由主 Agent 正常处理；这次发送绕过提词器改写，并有双击/重复提交保护。
- **统一本地能力索引**：扫描并校验本机已安装的能力，作为模型唯一的能力依据：
  - 本地 skills（`~/.dsh/skill-repo`、`~/.agents/skills`、DSH 内置/插件技能）
  - 已登记的共享工具（`shared-tools`）
  - 当前 Agent/preset 可见的 DSH 原生工具
  - 本地与内置/插件 preset
  - 已安装包的 prompt 模板（明确排除 `prompt-inject.md` 等任意根目录 prompt 文件）
- **只推荐真实可用的能力**：每个能力条目带稳定 ID、类型、用途、调用方式、权限限制、真实来源路径、内容哈希和最近验证时间；解析失败、来源缺失、入口无效、哈希不符或未登记的条目不会进入推荐。`disable-model-invocation` 的 skill 和未注册 preset 保持已校验但不可推荐。
- **模型生成 + 本地回退**：配置了默认模型时用模型生成结构化草稿；没有模型或模型失败、超时时，毫秒级回退到本地确定性草稿，不编造能力。
- **本地优先，无账号/云同步/遥测**。数据只写本机 `$DSH_HOME/teleprompter`。
- **Phase 1 范围**：本仓库实现提词器与统一本地能力索引；第二阶段 Skill Radar 只在能力卡中预留字段，不包含网页抓取、每日推荐或安装器。

### 界面预览

开启提词器后的输入框（发送只生成草稿）：

![提词器开启状态](evidence/e2e-02-composer-on.png)

右侧边栏的可编辑草稿与推荐能力：

![侧边栏草稿](evidence/e2e-03-sidebar-draft.png)

## 从 GitHub 安装

**前置条件**

- DSH `0.3.0-rc.4`（插件声明 `engines.dsh: ^0.3.0-rc.4`）。
- 能访问 GitHub（本机需要 `git`；命令行方式还需要 DSH 可调用的 pnpm）。
- 本仓库的根目录本身就是一个完整的 DSH bundle（`package.json` 含 `dsh.bundle` 与 `dsh.client`），因此直接安装本仓库即可，不需要指定子目录。

### 方法 A：在 DSH 界面安装（推荐）

1. 打开 DSH（Desktop 或 Web）。
2. 在左侧打开 **插件 / Plugins** 页面。
3. 点击 **添加插件 / Add plugin**。
4. 在输入框中粘贴下面这一整段：

   ```text
   github:lurenaerfa/dsh-skill-radar
   ```

5. 点击 **安装 / Install**，等待下载与安装完成。
6. 安装完成后点击结果页的 **立即启用 / Enable now**。如果关闭了对话框，到 **已安装插件 / Installed plugins** 找到 **提词器 / Teleprompter**，打开开关。
7. 如果 DSH 提示需要刷新或重启，请按提示重启 DSH。

安装成功后，回到会话输入框下方即可看到 **提词器** 开关。

### 方法 B：命令行安装

先退出 DSH（Desktop 用户请完全退出应用），然后在终端运行：

```powershell
dsh plugin --profile <你的-profile> add "github:lurenaerfa/dsh-skill-radar"
```

把 `<你的-profile>` 换成你实际使用的 profile 名称（例如 Desktop 通常是 `desktop`，自建 Web profile 则填启动时 `--profile` 用的名字）。然后重新启动 DSH。

如果插件没有被自动启用，打开 **插件 / Plugins**，在已安装插件中找到 **提词器** 并手动开启。

### 方法 C：从本地源码目录安装（开发/离线）

```powershell
git clone https://github.com/lurenaerfa/dsh-skill-radar.git
dsh plugin --profile <你的-profile> add "<clone 目录的绝对路径>"
```

或者在 **插件 → 添加插件** 中填入该克隆目录的绝对路径。DSH 会以本地链接方式加载，适合修改源码和开发调试。

### 怎么确认安装成功

- 在 **插件 / Plugins → 已安装插件** 中能看到 **提词器**（包名 `@local/dsh-teleprompter`）。
- 任意会话输入框下方出现 **提词器** 开关；新会话的 hero 工具栏也有入口。
- 若看不到入口：确认插件已启用、已刷新/重启 DSH；确认 DSH 版本满足要求；查看启动 DSH 的终端是否有插件加载报错。
- 如果全新 profile 的首页显示「选择一个工作区开始」，请先选择或创建工作区并进入一个会话，输入框出现后即可看到提词器开关。

### 更新与卸载

- **更新**：通过 `github:` 地址安装的版本未固定到提交，DSH 不提供自动更新按钮。更新时在 **插件** 页面卸载后重新 **添加插件** 安装，或在命令行先 `remove` 再 `add`。
- **卸载**：在 **插件** 页面移除，或运行：

  ```powershell
  dsh plugin --profile <你的-profile> remove @local/dsh-teleprompter
  ```

  本地数据保留在 `$DSH_HOME/teleprompter`，不会自动删除。

## 使用方法

1. 打开或新建一个会话，点击输入框下方的 **提词器** 开关（新会话也可点击 hero 工具栏的入口）。
2. 在出现的提词器输入框中写下需求，按 Enter 或点击 **生成草稿**。此时不会执行任务，也不会调用主 Agent 或业务工具。
3. 右侧边栏打开 **提词器草稿** 面板：
   - 选中能力卡与理由显示在草稿中；可编辑草稿文本；
   - **复制** 保存到剪贴板；
   - **重新生成** 重新生成草稿；
   - **采用并执行** 将编辑后的草稿作为普通用户消息发送一次，主 Agent 随即开始正常处理。
4. 再次点击开关关闭提词器，恢复原生输入框。

### 已知行为边界

- 开启提词器时，插件会接管输入区；此时原生输入框的模型选择、附件、`/` 命令、`@` 引用以及新会话 hero 标题/工作区模式行会被隐藏，关闭开关后恢复。
- 草稿保存在当前页面内存中，刷新页面或关闭页面会丢失；提词器开关状态保存在浏览器本地存储。
- 模型生成草稿通常需要数秒（实测约 7–10 秒，取决于模型）；设置 `deterministicOnly: true` 可强制使用毫秒级本地确定性草稿。
- 当前已在 Windows + DSH `0.3.0-rc.4` 的 Web 界面验证；macOS/Linux 与 Desktop Electron 渲染尚未做视觉回归。

## 统一本地能力索引与隐私

- 索引来源：`~/.dsh/skill-repo`、`~/.agents/skills`、`shared-tools`、DSH 安装包内置技能/工具、`~/.dsh/.agent-presets`、profile 插件 presets 与 prompts。
- 每次生成草稿前会校验来源、入口与内容哈希；校验失败的条目不进入候选，也不会发给模型。
- 本地数据目录：`$DSH_HOME/teleprompter`（默认 `C:\Users\<你>\.dsh\teleprompter`）：
  - `events.jsonl`：本地运行事件与指标（复制/采用/失败/延迟/tokens/未知引用/会话副作用计数等）；
  - `index.json`：最近一次构建并校验的本地能力索引；
  - `native-tools.json`：原生工具定义快照，便于离线复核索引。
- **关闭与重置**：
  - 在 bundle 配置中设置 `collectEvents: false` 可完全关闭事件日志（不创建日志文件/目录）；
  - `storeText: false`（默认）不记录请求与草稿正文，只保留哈希、长度与指标，并剔除敏感字段；
  - 停止 DSH 后删除 `$DSH_HOME/teleprompter` 即可清空本地数据，下次生成时自动重建索引。
- 配置项（数据目录、日志、模型路由、索引路径覆盖等）与完整细节见 [`docs/DETAIL.md`](docs/DETAIL.md)。

## 常见问题

**Plugins 里找不到提词器开关或输入框没有变化？**
确认插件已启用；刷新页面或重启 DSH。若仍无效，检查 DSH 终端启动日志里是否有 `@local/dsh-teleprompter` 的加载错误，并确认 DSH 版本为 `0.3.0-rc.4` 或兼容版本。

**安装时提示 `declares no dsh.bundle` 或装成了普通依赖？**
请确认粘贴的是完整地址 `github:lurenaerfa/dsh-skill-radar`，不要使用 GitHub 网页下载 ZIP 链接或子目录地址。本仓库根目录就是 bundle；若问题仍存在，请确认本地/远端已是包含根目录 `dsh.bundle` 声明的最新 `main`。

**采用并执行后看起来没反应/报模型错误？**
“采用并执行”只负责把草稿作为用户消息发送一次并启动主 Agent；后续执行依赖你的 DSH 模型配置。如果未配置模型或模型不可用，主 Agent 会在会话中显示对应错误。提词器草稿生成本身在模型不可用时会自动回退到本地草稿。

**需要先配置模型吗？**
不需要。有可用默认模型时草稿由模型生成；没有模型或调用失败时使用本地回退草稿。设置 `deterministicOnly: true` 可以始终不调用模型。

**生成草稿很慢？**
模型调用是主要耗时（约 7–10 秒）。可在配置中设置 `deterministicOnly: true` 使用本地确定性草稿以降低延迟。

**开启后为什么没有附件/模型选择/`/` 命令？**
这是当前提词器接管输入区的已知边界，关闭开关即可恢复原生输入框。

## 开发与验证

```powershell
npm install
npm test                                  # 197 个单元/集成测试
npm run e2e                              # 隔离 DSH Web E2E（确定性草稿）
npm run e2e:llm                          # 隔离 DSH Web E2E（真实本地模型）
npm run eval:retrieval -- --benchmark benchmarks/synthetic-holdout.jsonl --index <index.json> --json
npm run eval:llm -- --benchmark benchmarks/synthetic-holdout.jsonl --json
npm run eval:ab                          # 原始 vs 增强指令隔离对照
npm run eval:feedback -- --events evidence/e2e-events.jsonl --json
```

- 完整交付报告、真实运行证据与限制说明：[`reports/PHASE1_REPORT.md`](reports/PHASE1_REPORT.md)
- 插件详细说明（功能、索引、配置、隐私）：[`docs/DETAIL.md`](docs/DETAIL.md)
- 评测基准说明：[`benchmarks/README.md`](benchmarks/README.md)（当前基准为合成数据；真实近期请求基准需要经你批准脱敏后导入，不扫描会话）
- E2E/A-B 脚本默认从 `PATH` 查找 `dsh`（可用 `DSH_CLI` 显式指定）；离线索引脚本使用 `DSH_INSTALL_DIR` 或配置文件定位 DSH 安装目录。模型评测从环境变量或本地 `$DSH_HOME/.env` 读取 `MAGPIE_GATEWAY_KEY`，不会打印或写入仓库。

## 许可证

MIT（见 [`LICENSE`](LICENSE)）。
