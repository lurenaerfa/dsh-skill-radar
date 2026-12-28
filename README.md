# DSH Teleprompter (Phase 1) — 提词器 + 统一本地能力索引

Local-first DSH plugin/bundle that rewrites a user request into an editable, capability-aware instruction draft in the right sidebar **before** any task or business tool runs.

- Bundle package: [`bundle/`](bundle) (`@local/dsh-teleprompter`)
- Full phase-1 report & evidence: [`reports/PHASE1_REPORT.md`](reports/PHASE1_REPORT.md)
- Plugin detail page source: [`bundle/docs/DETAIL.md`](bundle/docs/DETAIL.md)

## Quick start

### Install into a DSH profile

From DSH: **Plugins → Add plugin** and choose the `bundle/` directory.

Or with the DSH CLI (recommended for an isolated test profile; the Desktop profile is managed by the Electron app):

```powershell
$env:DSH_HOME = '<your-dsh-home>'
dsh --profile tp-test --from-default-profile web --help   # create a non-shipped profile
dsh plugin --profile tp-test add "<absolute path to bundle>"
dsh --profile tp-test --no-open --port 0
```

Uninstall: remove the bundle in Plugins, or run `dsh plugin --profile tp-test remove @local/dsh-teleprompter`; local data stays in `$DSH_HOME/teleprompter` until you delete it.

Open the printed tokenized URL, click **提词器 / Teleprompter** under the composer (or in the hero toolbar), type a request, and press send. Nothing executes until you click **采用并执行 / Adopt & Execute**.

### Controls

- **提词器开关**: below the active composer; also in the new-session hero toolbar.
- While on, sending takes over the composer and only calls the Host draft endpoint:
  - **复制 / Copy**: copy the edited Markdown draft.
  - **采用并执行 / Adopt & Execute**: send the edited draft once via the normal session prompt API (stable request id; rapid double-click guarded; bypasses the rewriter).
  - **重新生成 / Regenerate**: rebuild the draft without executing the task.
- The right sidebar panel lists the selected verified local capabilities with reasons/invocation and an editable Markdown draft containing: 目标 / 约束 / 推荐步骤 / 所选能力与理由 / 验收标准 / 能力缺口与说明.

### Data, privacy, reset

- Local data directory (default): `$DSH_HOME/teleprompter` containing `events.jsonl`, `index.json`, and `native-tools.json`.
- `collectEvents: false` disables event logging entirely; `storeText: false` (default) strips request/draft text and keeps hashes/lengths; sensitive credential keys are recursively removed.
- Rebuild/reset: stop DSH, delete `$DSH_HOME/teleprompter` (optional), restart; the index is rebuilt from local sources on the next draft or via `scripts/build-index.mjs`.
- No accounts, cloud sync, telemetry, web discovery, or installer in this phase. Phase 2 radar fields are reserved in every capability card.

## Local capability index

`bundle/lib/core/capability-index.mjs` builds and verifies cards for:

- local skills (`~/.dsh/skill-repo` registry + `~/.agents/skills` + DSH bundled/plugin skills),
- registered shared tools (`~/.dsh/shared-tools`),
- DSH native tools visible to the current Agent/preset at runtime (`ctx.tools.getAll(agent)` / preset scope),
- agent presets (`~/.dsh/.agent-presets`, built-in/plugin preset patches),
- prompt templates from installed packages `prompts/*.md` and explicit prompt directories.

Each card has a stable ID, type, purpose/triggers, invocation, permissions, real source path, SHA-256 content hash, last verification time, and reserved `radar` fields. Parse errors, missing sources, invalid entries, hash drift, or unregistered presets/items are not recommendable. `disable-model-invocation` skills and unregistered local presets stay verified but `recommendable: false`.

## Verification commands

```powershell
npm test                                  # 197 unit/integration tests
npm run e2e                              # isolated DSH web E2E (deterministic drafting)
npm run e2e:llm                          # isolated DSH web E2E with real local model
node scripts/build-index.mjs --help      # offline index build
node scripts/verify-index.mjs --help     # offline index verify
npm run eval:retrieval -- --benchmark benchmarks/synthetic-holdout.jsonl --index <index.json> --json
npm run eval:llm -- --benchmark benchmarks/synthetic-holdout.jsonl --json
npm run eval:ab                          # isolated original-vs-enhanced task comparison
npm run eval:feedback -- --events evidence/e2e-events.jsonl --json
```

`eval:llm`, `e2e:llm`, and `eval:ab` read `MAGPIE_GATEWAY_KEY` from the environment or the local user's `$DSH_HOME/.env`; keys are never printed or persisted. `e2e:llm` and `e2e` use isolated state under `.test-profile/` (gitignored) and never modify the live desktop/acp profiles.

The E2E/A-B scripts find the DSH CLI via `PATH` by default; set `DSH_CLI` to an explicit `dsh`/`dsh.cmd` path if needed. Offline index scripts use `DSH_INSTALL_DIR` (or a config file's `dshInstallDir`) to locate the DSH package tree.

## Repository layout

- `bundle/` — installable DSH bundle: `index.js` Host entry, `client.js` browser module, `lib/core/*` shared logic, `lib/host/*`, `locale/*`, `docs/DETAIL.md`, `icon.svg`, `cordis.patch.yml`.
- `test/` — Node test suite (197 tests) and fixtures.
- `benchmarks/` — synthetic dev/holdout JSONL + provenance/limitations/import format.
- `scripts/` — index build/verify, retrieval/LLM/feedback/A-B evaluation, isolated web E2E, gateway helper.
- `evidence/` — actual E2E reports, sanitized event logs, screenshots.
- `reports/` — phase-1 report, index check, retrieval/LLM/feedback/A-B evaluation results.
- `docs/PLAN.md` — original scope, seams, and vertical-slice plan.

## Important limitations

- The held-out benchmark in this repository is **synthetic** (task-derived) because no user-approved real recent requests were provided; no unrelated sessions were scanned. See `benchmarks/README.md` for how to import approved, desensitized requests.
- While the teleprompter is on, the supported composer takeover renders a focused input surface; native composer controls (model picker, attachments, slash menu) are hidden until it is turned off.
- The bundle was verified in an isolated `tp-test` profile; the live `desktop` profile was not modified. Install it via Plugins → Add plugin when ready.
- A/B results on three simple coding tasks showed no success-rate gain for enhanced drafts and higher token/time cost; see `reports/PHASE1_REPORT.md` for the honest negative/neutral result and recommendations.
