# 基准评测数据说明

本目录包含能力检索/草稿质量的种子基准集，用于 Phase 1 的基线与回归评测。

## 文件

| 文件 | 用途 | 数量 |
| --- | --- | --- |
| `synthetic-dev.jsonl` | 调参集：请求较直白、关键词更贴近能力卡片，可用于调整检索参数/权重 | 12 |
| `synthetic-holdout.jsonl` | 验证集：更接近真实表达（中英文混合、口语化、含一条本地没有合适能力的请求），**不得用于调参** | 12 |

两集 id 不相交（`dev-*` / `holdout-*`）。holdout 仅用于报告最终指标，避免在看到结果后回头调整 dev 或检索逻辑而污染验证结论。

## 重要局限（当前是 synthetic，不是真实 held-out）

- 本机当前**没有**用户批准的“真实近期请求”素材，因此这些条目是**明确标注为 `synthetic` 的任务派生合成数据**（task-derived synthetic），由本机已安装能力的标题/用途/触发词和常见表达改写而来。
- 它们**不代表真实用户流量**，也不能替代真实 held-out 评测；当前 recall 数字只能说明在这组合成请求上的排序行为，存在作者偏差（作者知道检索是词法匹配，请求用词可能比真实请求更贴近卡片）。
- 没有扫描任何用户会话目录（未读取 `~/.dsh/sessions` 或其它会话数据）。
- 期望能力 id 来自本机真实能力命名（`capability-index` 约定）：技能 `skill:repo:<name>` / `skill:external:<name>`，共享工具 `tool:shared:<name>`，原生工具 `tool:native:<name>`，预设 `preset:<name>`，提示词模板 `prompt:plugin:<shortPkg>-<slug>`。合成集不引入假 id，但**本机能力索引变化时（技能卸载/改名）这些 id 可能失效**，需要同步更新或重新生成。
- holdout 里的原生工具期望（`tool:native:read/grep/pwsh`）只有在构建索引时提供 native tools 快照才会成为卡片；否则这些条目会因为索引缺少 native-tool 而降低 recall（这是索引缺口，不是检索 bug）。
- 原生工具和外部技能是否可推荐取决于本机安装状态；在没有这些能力的机器上跑基准会得到偏低的分数。

## JSONL 格式

每行一个 JSON 对象：

```json
{
  "id": "holdout-01",
  "request": "用户请求原文",
  "expectedCapabilities": ["skill:repo:tdd"],
  "notes": "可选：标注/理由",
  "source": "synthetic"
}
```

字段约束：

- `id`：非空且全文件唯一。
- `request`：非空字符串。
- `expectedCapabilities`：字符串数组；**空数组 `[]` 表示本地没有合适能力**，期望不选能力（或诚实说明能力缺口），此时不计入 recall 分母；若仍返回了候选则计入 `falsePositiveEmptyRequests`。
- `source`：`synthetic` 表示合成任务派生；导入真实脱敏请求时使用 `user-approved`。
- `notes`：可选说明。

## 后续导入真实脱敏请求（`<user-approved-file>`）

只有在用户明确批准并提供文件后，才可把真实请求导入为新的验证集（不要自行扫描会话目录，不要写入任何密钥/凭据/个人隐私）：

1. 将用户批准的文件路径传给导入流程，例如：

   ```powershell
   node scripts/eval-retrieval.mjs --benchmark <user-approved-file> --index <index.json> --json
   ```

2. 文件格式与上面的 JSONL 相同，但 `source` 写 `user-approved`，并由人工/脚本完成脱敏（删去姓名、联系方式、项目代号、token、密钥、cookie 等）。
3. 真实集单独存放与报告，不覆盖 `synthetic-holdout.jsonl`；在报告里注明来源、条数、脱敏方式和批准范围。

## 运行评测

反馈日志聚合（不读密钥、不打印请求正文）：

```powershell
node scripts/eval-feedback.mjs --events <events.jsonl> --json
node scripts/eval-feedback.mjs --events <events.jsonl> --since 2026-01-01T00:00:00.000Z --session <sessionId>
node scripts/eval-feedback.mjs --events <events.jsonl> --out <report.json>
```

检索评测（默认 `--benchmark benchmarks/synthetic-holdout.jsonl`、`topK=3`、目标 recall `0.8`）：

```powershell
# 使用已构建的索引文件
node scripts/eval-retrieval.mjs --benchmark benchmarks/synthetic-dev.jsonl --index <index.json> --json

# 现场用默认配置构建真实索引（可附带 native tools 快照）
node scripts/eval-retrieval.mjs --benchmark benchmarks/synthetic-holdout.jsonl --build-real --native-tools <native-tools.json> --json

# 目标不达标时让进程以退出码 1 结束（CI 用）
node scripts/eval-retrieval.mjs --benchmark benchmarks/synthetic-holdout.jsonl --index <index.json> --strict
```

`--native-tools <snapshot.json>` 的格式为对象数组 `{name, description, parameters, sourcePath?}`，用于让 `buildCapabilityIndex({}, { nativeTools })` 产出 `tool:native:<name>` 卡片。不提供时索引仍包含技能/共享工具/预设/提示词模板，但原生工具条目会缺失。

指标口径见 `bundle/lib/core/benchmark.mjs`：`expectedCapabilities` 非空的条目参与 `recallAtK` / `precisionAtK`；`expectedCapabilities` 为空的条目单独统计 `emptyRequests` / `falsePositiveEmptyRequests`；`exactSetMatch` 对全部条目计算；`unknownReferences` 统计返回 id 不在索引中的次数（应为 0）。
