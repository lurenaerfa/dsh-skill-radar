# Phase 1 implementation plan — contextual teleprompter suggestions

This repository is the isolated workspace for the DSH "teleprompter" phase 1 plugin/bundle.
All work is tracked with git. Subagents implement and test slices; the lead reviews and accepts them.

## Scope (committed product boundaries)

- Local-first, personal machine only. No account, cloud sync, telemetry or model call for suggestions.
- Deliver as a DSH plugin/bundle (`@local/dsh-teleprompter`) installable from GitHub repo root.
- The teleprompter **does not rewrite or modify session content**, does not take over the
  composer and does not send messages. It observes the current conversation and composer
  draft locally and suggests which installed capability to invoke next in the right sidebar.
- Suggestions explain the exact invocation text, what the capability does, why it fits now,
  and its real source path. Copy and Fill composer only write to the clipboard / composer draft.
- Capabilities cover installed user-invocable skills (`/in-your-own-words`, `/tdd`, ...),
  registered slash commands (`/compact`, `/context`, ...), native tools, preset agents and
  prompt templates; only verified, available capabilities are suggested.
- Phase 2 "Skill Radar" is reserved as data structures only; no web discovery, daily
  recommendations, or installer in this phase.

## External acceptance evidence

1. Automated tests and real browser E2E prove: the native composer is untouched; typing
   "我想写个提醒每天饮食、减肥的程序" opens the sidebar and suggests
   `/in-your-own-words 我想写个提醒每天饮食、减肥的程序` with its purpose and why-now;
   Copy and Fill composer produce no session message; sending via the native composer sends
   exactly one user message; after four turns the sidebar suggests `/compact` (or `/compose`
   when installed) with a long-context explanation.
2. No capability is suggested unless its source exists and its hash/entry verifies; the
   file-backed index verifies with 0 invalid entries and deterministic fixed-clock rebuilds.
3. Synthetic conversation-scenario benchmark (`npm run eval:suggest`) covers new-request
   clarification, long-context compaction preference (`/compose` over `/compact`), coding,
   planning, long assistant replies, web search, plugin discovery, presets and suppression
   of already-used or empty-session suggestions.
4. Local event log records only suggestion ids/kinds/triggers/actions and context sizes,
   never message bodies or suggestion text; disabled logging writes nothing.
5. Installation from GitHub (`github:lurenaerfa/dsh-skill-radar`) is documented in README
   and verified through the DSH Web Add plugin flow and CLI.

## Test seams (TDD works only at these public boundaries)

### Core library seams (`lib/core/`)

- `buildCapabilityIndex(config, { now })` — verified + invalid diagnostics, stable ids/hashes.
- `mergeRuntimeCapabilities(index, { commands, userSkills, now, config })` — merges live
  slash commands and user-invocable skills into the verified file-backed index.
- `extractConversationContext(events, { draftText, presetId })` — privacy-safe context
  summary of direct user/assistant messages, draft, slash usage and turn/message counts.
- `recommendCapabilities(indexOrCapabilities, context, options)` — deterministic local
  recommendation engine with stage rules, lexical matching and dedupe/caps.
- `createEventLog({ dataDir, enabled, storeText })` / `summarizeEvents(events)` — local JSONL
  events, disabled switch and suggestion action aggregates.

### Host/RPC seams (`index.js` + `lib/host/runtime.mjs`)

- `createTeleprompterRuntime({ config, ...providers })` —
  `suggest`, `recordEvent`, `status`, TTL index cache, atomic index/native-tools snapshots.
- `createTeleprompterRpcHandler(runtime)` — owner-only `suggest`/`event`/`status` endpoints
  under `/teleprompter`, error sanitization.
- Host providers: session context via `sessionQuery`, commands via `commands.list(agent)`,
  user-invocable skills via `sessionSkillCatalog.list`, native tools via `tools.getAll(scope)`.

### Client seams (`client.js`)

- `createSuggestionController({ sessionId, api, getInput, openPanel, writeClipboard, log })` —
  polling, draft subscription, signature dedupe, auto-open, copy/fill only, no send.
- `createSessionManager(ctx)` — per-session controllers wired to `/teleprompter` RPC,
  `conversation.input.for` draft access, `sidebarRight.openTab`.
- Slots: `conversation.composer.dock` / `conversation.input.left` suggestion button and
  `sidebar.right.pane.tab` suggestion panel. No `conversation.composer` takeover.

### Browser E2E (`scripts/e2e-web.mjs`)

- Isolated DSH Web profile with real local skill-repo/shared-tools/presets and
  `skill-filesystem` custom dirs; lightweight Chinese request typed into native composer;
  sidebar auto-opens with `/in-your-own-words` suggestion; copy/fill; native send; 4 turns
  then `/compact`; light/dark contrast; persisted index verification.

## Planned vertical slices

1. **S0 research**: verify DSH command/skill/runtime APIs, native composer DOM, GitHub install.
2. **S1 capability index**: user-invocable skill policy, runtime command/user-skill merge,
   tests + offline verify.
3. **S2 suggestion engine**: context extraction, recommendation rules, lexical matching,
   tests + synthetic scenario benchmark.
4. **S3 host runtime + RPC**: suggest endpoint, providers, cache/persistence, event logging,
   tests.
5. **S4 client UI**: dock button, sidebar suggestion cards, copy/fill, auto-open, no composer
   takeover, tests + real E2E light/dark.
6. **S5 docs/packaging**: README, DETAIL, report, evidence, GitHub install verification.
