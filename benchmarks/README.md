# Suggestion scenarios benchmark

`suggestion-scenarios.jsonl` contains **synthetic** conversation/draft scenarios for the
deterministic suggestion engine. No real user session or request data is included and no
session logs are read by the evaluator.

Each line is a JSON object:

- `id`, `source` (`synthetic`), `description`
- `events`: session events (user/assistant messages, turn starts) for context extraction
- `draftText`: current native composer draft
- `expectedTop`: expected capability id of the first suggestion (optional)
- `expectedContains`: capability ids expected somewhere in the suggestions (optional)
- `expectedSuggestion`: exact suggested invocation text expected (optional)
- `expectedTrigger`: expected trigger for the matching suggestion (optional)
- `expectedEmpty`: when true, no suggestions are expected

Run:

```powershell
npm run eval:suggest
```

The evaluator builds a fixed synthetic inventory representing typical installed
capabilities (user-invocable skills such as `/in-your-own-words`, `/tdd`, `/bro`,
`/grill-me`, slash commands including both `/compact` and `/compose`, native tools,
a prompt template and preset agents). Including both compaction commands verifies that the
engine prefers `/compose` when it is installed; the runtime only suggests commands that the
current DSH Agent actually registered.

The report is written to `reports/suggest-eval.json` with pass rate, top-1 accuracy and
per-scenario details. It is an offline regression/quality check, not a measurement of real
user traffic.
