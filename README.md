# DSH 提词器（DSH Teleprompter）

> 一个本地优先的 DSH 插件：**根据当前会话内容和你本机已安装的技能、斜杠命令、工具、预设和提示词模板，在右侧边栏提示下一步可以调用什么、怎么调用、为什么现在调用。**

它**不会**接管输入框、**不会**改写或发送消息、**不会**修改会话内容。它只是在你输入需求或对话进行到合适阶段时，给出可以直接复制或填入输入框的建议，发送与否始终由你决定。

[功能](#功能) · [从 GitHub 安装](#从-github-安装) · [使用方法](#使用方法) · [推荐能力来源](#推荐能力来源) · [隐私与数据](#隐私本地数据与关闭方式) · [常见问题](#常见问题) · [开发与验证](#开发与验证)

## 功能

- **不改会话，只给建议**：不替换原生输入框、不拦截发送、不调用 `session.prompt`、不自动执行任务。
- **上下文感知的侧边栏建议**：
  - 你在原生输入框写下需求时，侧边栏会自动打开（每个会话首次出现建议时），或可随时点击输入框下方的 **提词器建议** 按钮 / 右侧边栏标签页查看；
  - 建议卡片展示：能力类型、名称、**可直接使用的调用文本**（例如 `/in-your-own-words 我想写个提醒每天饮食、减肥的程序`）、**作用说明**、**为什么现在推荐**、真实来源路径；“作用”和“为什么现在推荐”使用醒目的蓝色标签样式；
  - 除能力名、斜杠命令、工具名、路径等关键字外，作用与推荐原因等描述统一使用中文（英文元数据会映射或回退为中文说明，不会直接显示英文长句）；
  - 每张卡片提供 **复制** 和 **填入输入框**：复制写入剪贴板；填入输入框只把建议文本写进原生输入框，**不会自动发送**，你可以继续编辑后再发送。
- **典型场景 1：新需求先复述目标**
  - 当你在会话里写下“我想写个提醒每天饮食、减肥的程序”，插件会推荐已安装的 `/in-your-own-words`，给出 `/in-your-own-words 我想写个提醒每天饮食、减肥的程序` 并解释它的作用：“让 DSH 用自己的话复述它理解的目标和问题，先确认双方理解一致。”
- **典型场景 2：长对话建议压缩上下文**
  - 默认在会话达到 **4 轮** 或 **6 条对话消息** 或约 **6000 字符** 时，提示当前安装的上下文压缩能力（本机 DSH `0.3.0-rc.4` 自带 `/compact`：`/compact`）。
  - 如果你的 DSH 安装了 `/compose` 命令或同名可调用技能，插件会优先提示 `/compose`；否则提示实际存在的压缩命令，不会凭空推荐不存在的命令。
- **覆盖多类本地能力**：
  - 已安装的**用户可调用技能**（`/in-your-own-words`、`/tdd`、`/grill-me`、`/bro`、`/handoff`、`/retro` 等）
  - DSH **斜杠命令**（`/compact`、`/context`、`/find-plugin`、`/free-search`、`/goal` 等当前注册的命令）
  - **原生工具**（如 `pwsh`、`web_search` 等，以可直接填入的自然语言提示呈现）
  - **提示词模板**（本机已安装包内的 prompt 模板）
  - **预设 Agent**（仅在空白会话中，建议在输入框上方的预设选择器中选择）
- **本地确定性推荐，不调用模型**：推荐引擎在本地完成（规则 + 中英词法检索 + 已安装能力索引），无需配置模型或 API Key；响应快，不上传会话内容。
- **严格只推荐真实可用能力**：每个能力条目带稳定 ID、类型、用途、调用方式、来源路径、内容哈希与验证时间；解析失败、来源缺失、入口无效、哈希不符的条目不参与推荐；`disable-model-invocation` 技能作为用户可调用技能正确进入 `/` 调用建议。
- **本地优先**：无账号、云同步、遥测或联网请求。

### 界面预览

在原生输入框里写下需求后，侧边栏自动给出 `/in-your-own-words` 建议、作用说明与理由：

![输入需求后的侧边栏建议](evidence/e2e-02-draft-suggestion.png)

填充到输入框（不会自动发送）：

![填入输入框](evidence/e2e-03-filled-composer.png)

多轮对话后提示 `/compact` 压缩上下文：

![长对话压缩上下文建议](evidence/e2e-05-long-context-compact.png)

## 从 GitHub 安装

**前置条件**

- DSH `0.3.0-rc.4`（插件声明 `engines.dsh: ^0.3.0-rc.4`）。
- 能访问 GitHub（需要 `git`；命令行方式还需要 DSH 可调用的 pnpm）。
- 本仓库根目录本身就是一个完整的 DSH bundle（`package.json` 含 `dsh.bundle` 与 `dsh.client`），直接安装本仓库即可，不需要指定子目录。

### 方法 A：在 DSH 界面安装（推荐）

1. 打开 DSH（Desktop 或 Web）。
2. 左侧进入 **插件 / Plugins** 页面。
3. 点击 **添加插件 / Add plugin**。
4. 粘贴下面这一整段：

   ```text
   github:lurenaerfa/dsh-skill-radar
   ```

5. 点击 **安装 / Install**，等待完成。
6. 安装完成后点击结果页的 **立即启用 / Enable now**。如果关闭了对话框，到 **已安装插件 / Installed plugins** 找到 **提词器 / Teleprompter**，打开开关。
7. 如果 DSH 提示刷新或重启，请按提示操作。

### 方法 B：命令行安装

先退出 DSH，然后在终端运行：

```powershell
dsh plugin --profile <你的-profile> add "github:lurenaerfa/dsh-skill-radar"
```

把 `<你的-profile>` 换成实际使用的 profile 名称（例如 Desktop 通常是 `desktop`）。然后重新启动 DSH。若未自动启用，到 **插件** 页面手动开启 **提词器**。

### 方法 C：从本地源码目录安装（开发/离线）

```powershell
git clone https://github.com/lurenaerfa/dsh-skill-radar.git
dsh plugin --profile <你的-profile> add "<clone 目录的绝对路径>"
```

也可以在 **插件 → 添加插件** 中填入该目录的绝对路径。

### 怎么确认安装成功

- **插件 / Plugins → 已安装插件** 中可见 **提词器**（包名 `@local/dsh-teleprompter`）。
- 会话输入框下方出现 **提词器建议** 按钮；右侧边栏出现 **提词器建议** 标签页。
- 如果全新 profile 首页显示「选择一个工作区开始」，请先选择/创建工作区并进入会话。
- 若看不到入口：确认插件已启用并刷新/重启 DSH；查看启动终端是否有插件加载报错。

### 更新与卸载

- **更新**：通过 `github:` 安装的版本未固定提交，DSH 不提供自动更新按钮。在 **插件** 页面卸载后重新 **添加插件** 安装，或命令行为先 `remove` 再 `add`。
- **卸载**：

  ```powershell
  dsh plugin --profile <你的-profile> remove @local/dsh-teleprompter
  ```

  本地数据保留在 `$DSH_HOME/teleprompter`，不会自动删除。

## 使用方法

1. 打开或新建会话。原生输入框保持原样，可直接输入。
2. 在输入框写下需求（例如“我想写个提醒每天饮食、减肥的程序”），或等待对话进行几轮：
   - 输入框下方的 **提词器建议** 按钮会显示建议数量；
   - 右侧边栏会自动打开（每个会话首次出现建议时）并展示建议卡片；
   - 也可随时点击按钮或右侧边栏标签页手动查看/点击 **刷新**。
3. 阅读卡片上的 **调用文本**、**作用** 和 **为什么现在推荐**：
   - 点击 **复制** 复制建议；
   - 点击 **填入输入框** 把建议写入原生输入框（只写草稿，不发送）；
   - 自己编辑后按 Enter 或点击发送，才会真正把消息发出去。
4. 关闭/切换会话后，建议按钮随会话上下文更新。

### 长上下文触发

默认阈值（可在配置中调整）：

- 对话达到 `longContextMinTurns: 4` 轮，**或**
- 达到 `longContextMinMessages: 6` 条直接对话消息，**或**
- 累计约 `longContextMinChars: 6000` 字符。

触发后优先推荐已安装的 `/compose`；若未安装则推荐实际存在的 `/compact`（当前 DSH 自带）并展示作用与原因。

### 已知边界

- 推荐基于**本地规则 + 词法匹配**，不是通用语义模型；它不会为每个能力都给出建议，也不保证覆盖所有合理调用时机。
- 推荐结果只包含当前会话实际可见/已安装的能力：`/in-your-own-words` 来自已安装的用户可调用技能；`/compact` 等来自当前 DSH 注册的命令；工具来自当前 Agent/preset 可见工具；预设仅建议在空白会话上选择。
- `/compose` 并非 DSH 基础安装自带命令；如果你的环境没有安装名为 `compose` 的命令或技能，插件不会编造它，而会提示实际存在的 `/compact`。安装 `/compose` 后引擎会优先提示它。
- 预设 Agent 的切换需要在输入框上方的预设选择器完成；会话开始后插件只展示提示，不会自动切换。
- 侧边栏建议只在当前页面内存保存；刷新页面会重新获取（每次仍基于当前会话上下文计算）。
- 当前已在 Windows + DSH `0.3.0-rc.4` 的 Web 界面验证 light/dark；macOS/Linux、Desktop Electron 与窄屏未做视觉回归。

## 推荐能力来源

| 来源 | 示例 | 如何进入建议 |
| --- | --- | --- |
| 用户可调用技能 | `/in-your-own-words`、`/tdd`、`/grill-me`、`/bro`、`/handoff`、`/retro` 等 | 本地 skill 索引 + 会话的技能目录；按场景规则或会话内容词法匹配 |
| DSH 斜杠命令 | `/compact`、`/context`、`/find-plugin`、`/free-search`、`/goal` 等 | 当前 Agent 的实时命令注册表 |
| 原生工具 | `pwsh`、`web_search`、`read`、`edit` 等 | 当前 Agent/preset 可见工具；作为“让 Agent 调用”的建议 |
| 提示词模板 | 已安装包 `prompts/*.md` | 本地索引，按会话内容匹配 |
| 预设 Agent | 已注册 preset | 仅空白会话且匹配时提示在预设选择器中选择 |

每条能力都经过来源存在性、入口与内容哈希校验；`prompt-inject.md` 等任意根目录 prompt 文件被明确排除，不会被索引或发送。

## 隐私、本地数据与关闭方式

- 所有建议在本机生成；**不调用外部模型或服务**，不上传会话或草稿。
- 本地数据目录：`$DSH_HOME/teleprompter`：
  - `events.jsonl`：本地事件，只记录建议 ID/类型/数量/触发原因/用户操作（复制/填入）与上下文规模；**不记录消息正文或建议文本**；
  - `index.json`：文件型本地能力索引快照；
  - `native-tools.json`：当前可见原生工具快照。
- **关闭**：在插件配置中设置 `collectEvents: false` 可完全停用事件日志（不创建日志目录/文件）；`storeText: false`（默认）不保存任何正文；`persistIndex: false` 可不写索引文件。
- **重置/重建**：停止 DSH 后删除 `$DSH_HOME/teleprompter`；下次查看建议时自动重建索引。也可用仓库脚本离线构建/校验。
- 配置项（数据目录、日志、建议数量、上下文阈值、索引缓存 TTL、路径覆盖等）见 [`docs/DETAIL.md`](docs/DETAIL.md)。

## 常见问题

**开启后输入框被替换了吗？为什么还看到原生输入框？**
没有被替换。当前版本不接管输入框：你始终使用原生输入框、模型选择、附件和 `/` 命令；插件只增加侧边栏建议和输入框下方的建议入口。

**为什么举例的 `/compose` 没有出现？**
当前 DSH `0.3.0-rc.4` 基础安装提供的是 `/compact`，本机能力列表中没有 `/compose` 命令或技能，所以插件推荐真实存在的 `/compact`。如果你的 DSH 安装了 `/compose` 命令或用户可调用技能，引擎会优先推荐它（可在建议卡片上的调用文本确认）。

**`/in-your-own-words` 是从哪里来的？**
它来自你本机安装的用户可调用技能（本机位于 `~/.dsh/skill-repo/skills/in-your-own-words`）。如果没有安装该技能，插件不会推荐它。

**点击“填入输入框”会直接发送吗？**
不会。它只写入原生输入框的草稿，你仍然可以编辑，必须自己按 Enter/点击发送才会发送。

**需要配置模型吗？**
不需要。推荐完全在本地计算；你的模型配置只影响之后与主 Agent 的对话。

**安装了新技能/命令后没有立刻出现在建议里？**
索引缓存默认 15 秒；点击建议面板的 **刷新** 或稍等片刻后再试。切换 preset 或重载插件会清空客户端缓存。

## 开发与验证

```powershell
npm install
npm test                                  # 100 个单元/集成测试
npm run e2e                               # 隔离 DSH Web E2E（真实本地技能/命令 + 浏览器）
npm run eval:suggest                      # 合成会话场景的推荐基准
npm run eval:feedback -- --events evidence/e2e-events.jsonl --json
```

- E2E 在隔离 `DSH_HOME=.test-profile/dsh-home` 中运行，不改动 live desktop/acp profile；需要本机 `dsh`（可用 `DSH_CLI` 指定）和 Chrome/Edge（可用 `CHROME_PATH` 指定）。
- 离线索引脚本使用 `DSH_INSTALL_DIR` 或配置文件定位 DSH 安装；索引构建/校验：`node scripts/build-index.mjs`、`node scripts/verify-index.mjs`。
- 完整报告与证据：[`reports/PHASE1_REPORT.md`](reports/PHASE1_REPORT.md)
- 插件详细说明：[`docs/DETAIL.md`](docs/DETAIL.md)
- 基准说明：[`benchmarks/README.md`](benchmarks/README.md)（当前为合成场景；真实会话数据不会自动读取用于评测）

## 许可证

MIT（见 [`LICENSE`](LICENSE)）。
