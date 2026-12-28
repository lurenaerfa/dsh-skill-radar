# Teleprompter (提词器)

A local-first DSH plugin/bundle that turns a user request into an editable, capability-aware instruction draft in the right sidebar **before** any task or business tool runs.

## What it does

1. Adds a **提词器 / Teleprompter** toggle below the composer (and in the new-session hero toolbar).
2. When the toggle is on, sending a request **takes over the composer** through DSH's supported temporary composer extension point. Pressing send only asks the Host plugin to build a draft; it does not enqueue a prompt, start an agent turn, or execute tools.
3. The Host plugin builds and verifies the **unified local capability index** (skills, shared tools, native DSH tools, prompt templates, agent presets), retrieves a small set of relevant verified capabilities, and asks the configured model (or a deterministic fallback) to produce a structured draft:
   - 目标 / goal
   - 约束 / constraints
   - 推荐步骤 / recommended steps
   - 所选能力与理由 / selected capabilities and reasons
   - 验收标准 / acceptance criteria
   - 能力缺口与说明 / capability gaps
4. The draft opens in the right sidebar as editable Markdown. Actions:
   - **复制** — copy the edited draft.
   - **采用并执行** — sends the edited draft once as an ordinary user prompt, with a stable request id so retries/double-clicks cannot double-send. The teleprompter rewriter is bypassed for this send.
   - **重新生成** — regenerate a draft without running the task.
5. Drafts record locally: generation mode, latency, tokens, selected capability ids, unknown-reference count, copy/adopt/failed/abandoned actions, edit distance on adoption, and session side-effect probes (`user/message`, `turn/start`, `tool/call`, `tool/result`, etc.) for sessions that used the teleprompter.

## Unified local capability index

The index covers the capabilities that exist on this machine:

| Type | Source | Notes |
| --- | --- | --- |
| `skill` | `~/.dsh/skill-repo` registry + `~/.agents/skills` + DSH bundled/plugin skills | Parses `SKILL.md` frontmatter; hashes the skill directory (or asset file); `disable-model-invocation` skills stay verified but are not recommendable. |
| `shared-tool` | `~/.dsh/shared-tools/registry.json` + `tools/<name>/manifest.json` | Only registered `active` tools whose declared entry/invoke/selfcheck are valid; unregistered directories are reported invalid. |
| `native-tool` | Runtime `ctx.tools.getAll(agent)` / preset scope at Host execution time | Session/preset-scoped: prefers the live Agent's tool root, then the preset lease, then the unscoped view. Hash is the canonical `{name, description, parameters}` JSON; source path resolves through the DSH tool catalog, plugin manifests, or package scans. |
| `preset` | `~/.dsh/.agent-presets`, DSH built-in preset patches, profile plugin preset patches | Unregistered local presets are verified but not recommendable. |
| `prompt-template` | Installed package `prompts/*.md` and explicitly configured prompt directories | Only metadata + hash are stored; full prompt text is never sent to the model. Arbitrary root prompt files (including `prompt-inject.md`) are excluded. |

Every card records a stable id, type, name, purpose/triggers, invocation, permissions/limits, real source path, SHA-256 content hash, last verification time, and reserved Phase 2 radar fields. Entries that fail parsing, lack a valid entry point, or fail hash verification are never recommendable and are reported in `invalid`.

## Privacy and local data

- Data stays on this machine. No account, cloud sync, or telemetry.
- Default data directory: `$DSH_HOME/teleprompter` (`events.jsonl`, `index.json`, `native-tools.json` snapshot used for reproducible offline verification).
- `collectEvents: false` disables the event log completely (no file/directory is created). `storeText: false` (default) strips request/draft/edited text and keeps hashes, lengths, and metrics. Credential-like keys are recursively removed from logs.
- To reset or rebuild: stop DSH, delete `$DSH_HOME/teleprompter` (and/or `index.json`), then restart; the index is rebuilt from local files on the next draft or via the provided scripts.

## Phase 2 reserved fields

Each capability card carries a `radar` object reserved for the future Skill Radar: `reserved`, `installState`, `installTier`, `sourceUrl`, `sourceTrust`, `fetchedAt`, `recommendationState`, `lastRecommendedAt`, `ignoredAt`. Phase 1 performs no web discovery, daily recommendation, or installation.

## Configuration

The bundle patch exposes these Host config keys (all optional):

- `dataDir`, `collectEvents`, `storeText`, `persistIndex`, `observeSessionEvents`
- `deterministicOnly` (no model call; deterministic fallback), `provider`, `model`
- `maxCandidates`, `maxCapabilities`, `temperature`, `maxTokens`, `timeoutMs`
- path overrides: `dshHome`, `skillRepoDir`, `sharedToolsDir`, `agentsSkillsDir`, `agentPresetsDir`, `dshInstallDir`, `profileDir`, `promptTemplateDirs`, `nativeToolsSnapshot`

## Known limitations

- While the toggle is on, the supported composer takeover replaces the native composer surface, so native controls such as the model picker, attachments, and slash commands are hidden until it is turned off.
- The verified UI evidence currently covers the light Chromium Web surface; dark theme, narrow screens, Desktop Electron rendering, and real IME input are not visually regression-tested yet.
- The A/B evaluation on three simple synthetic tasks showed no success-rate gain for enhanced drafts and higher token/time cost; see `reports/PHASE1_REPORT.md` for the negative/neutral result and proposed adaptive strategy.
- No real user-approved recent requests were available; retrieval benchmarks are synthetic until an approved, desensitized request set is imported.

## Verification

- `npm test` — unit/integration suite (index, retrieval, draft validation, events, runtime, host plugin, client state machine/registration).
- `node scripts/build-index.mjs` / `node scripts/verify-index.mjs` — offline index build/verify.
- `node scripts/eval-retrieval.mjs` — benchmark evaluation.
- `node scripts/eval-feedback.mjs` — local adoption/edit/abandonment and side-effect aggregation.
- `node scripts/e2e-web.mjs` — isolated DSH Web profile browser E2E (see repository README).
