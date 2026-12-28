# Phase 1 implementation plan — teleprompter + unified local capability index

This repository is the isolated workspace for the DSH "teleprompter" phase 1 plugin/bundle.
All work is tracked with git. Subagents implement and test slices; the lead reviews and accepts them.

## Scope (committed product boundaries)

- Local-first, personal machine only. No account, cloud sync, or telemetry.
- Deliver as a DSH plugin/bundle (`@local/dsh-teleprompter`) so it can be packaged later.
- The teleprompter only references capabilities that are locally installed **and registered**.
  Verified capability cards are the only capability content sent to the model.
- When the teleprompter is enabled, sending a user request does not run the task or call
  business tools. It only generates an editable draft in the right sidebar.
- Actions: Copy, Adopt & Execute, Regenerate. Adopt & Execute sends exactly once and
  bypasses the rewriter for that send.
- Phase 2 "Skill Radar" is reserved as data structures only; no web discovery, daily
  recommendations, or installer in this phase.

## External acceptance evidence

1. Automated tests / event logs prove: zero main-agent and zero tool calls before confirm;
   exactly one send after Adopt & Execute, with no second rewrite.
2. Index validation passes on all installed capabilities: entries parse, sources exist,
   invocation/entry points verify, content hashes match, repeated builds are deterministic
   for stable fields.
3. On a held-out real-request benchmark: capability recall target met; zero references to
   nonexistent/uninstalled capabilities; 100% draft structural validation.
4. Isolated original-vs-enhanced instruction comparison is reproducible and shows an
   explainable effect (or an honest negative result).
5. Automated tests, evaluation reports, and actual run logs are committed.

## Test seams (TDD works only at these public boundaries)

### Core library seams (`bundle/lib/core/`)

- `buildCapabilityIndex(config, { now })`
  - Returns verified + invalid diagnostics, stable ids/hashes/sort order.
  - Catches: parse failures, missing sources, invalid entrypoints, hash drift, duplicates.
- `verifyCapabilityIndex(index, config)`
  - Re-verifies every entry against current local files/runtime.
  - Catches: modified file hash, deleted source, invalidated entry.
- `retrieveCapabilities(index, requestText, options)`
  - Input: verified index + request text. Output: ranked candidates + score explanation.
  - Baseline is deterministic lexical/BM25-style retrieval first; semantic retrieval is
    only added if measured recall justifies it.
- `buildDraftMessages(requestText, candidates, options)`
  - Builds the model prompt. Contains verified cards only, treats card text as untrusted data.
  - Catches: raw skill document leakage, invalid card inclusion.
- `validateDraftPayload(payload, index, options)`
  - Validates model output schema and capability ids.
  - Catches: unknown/unverified id, more than N capabilities, missing required sections.
- `generateDraft({ requestText, index, llm, options })`
  - Orchestrates retrieval -> model -> validation -> deterministic fallback.
  - Catches: model failure fallback, latency/token accounting, no unknown ids.
- `createEventLog({ dataDir, enabled, storeText })`
  - Local JSONL event log; disabled switch writes nothing; rebuildable aggregation.
- `summarizeEvents(events)`
  - Adoption rate, edit volume, abandonment rate, generation latency/tokens, side-effect probes.

### Host/HTTP seams (`bundle/index.js` + `bundle/lib/host/`)

- `createTeleprompterRuntime({ config, indexProvider, llm, tools, now, logger })`
  - Pure-ish runtime for generate/regenerate/event/status operations.
- `createTeleprompterHttpHandler(runtime, config)`
  - Authenticated `webServer` routes under `/api/teleprompter`.
  - Catches: malformed JSON, unknown action, disabled logging, no agent/tool side effects.
- Host observer (`session/event` listener)
  - Records `user/message`, `turn/start`, `assistant/message`, `tool/result` counts for
    teleprompter-active sessions to prove zero-before-confirm and one-after-adopt.

### Client seams (`bundle/client.js`)

- `createSessionInterceptor({ getInput, isEnabled, isBypassing, onIntercept, log })`
  - Wraps the public `SessionInput.submit` method for one session.
  - Catches: intercepted send does not call original submit; bypass sends once; cleanup restores.
- `createTeleprompterPanelController({ generate, log, session })`
  - Holds editable draft state, copy/edit/adopt/regenerate lifecycle, idempotent adopt.
  - Catches: double-click adopt only sends once; edit distance computed on adopt.
- Real browser E2E against an isolated DSH web profile using Chrome automation:
  - toggle button appears below composer; ON intercepts Enter/Send with zero session events;
  - sidebar panel opens with editable draft; Copy / Regenerate work;
  - Adopt & Execute appends exactly one `user/message` and no second rewrite.

## Planned vertical slices

1. **S0 scaffold + experiments**: verify DSH plugin host/client loading, HTTP bridge,
   input submit interception, right-sidebar tab, LLM stream call, model selection.
2. **S1 capability index**: parser/discovery/validation/hash/determinism + CLI + tests.
3. **S2 retrieval + draft generation**: baseline retrieval, prompt builder, validator,
   deterministic fallback, model orchestration, tests + baseline metrics.
4. **S3 host runtime + HTTP + event/observer**: generate/event routes, local logs,
   zero-side-effect observability, tests.
5. **S4 client UI**: composer toggle, send interceptor, right sidebar panel, actions,
   tests + real E2E.
6. **S5 evaluation**: benchmark ingestion, recall/unknown-ref/draft-validity, A/B harness,
   adoption/edit/abandon report, real run evidence.
7. **S6 packaging/install/docs**: bundle metadata/icon/docs, isolated profile install,
   final verification and delivery report.
