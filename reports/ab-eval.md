# A/B evaluation report

- Run: `ab-1798442356102`
- Model: `apikeyfan/claude-fable-5-2`
- Protocol: isolated workspaces under `.test-profile/ab-runs`; DSH headless profile; deterministic checkers; at most one correction turn.

## Summary

| Metric | Original | Enhanced | Delta |
| --- | ---: | ---: | ---: |
| Success rate | 1.00 | 1.00 | 0.00 |
| Avg corrections | 0.00 | 0.33 | 0.33 |
| Avg tool calls | 5.67 | 9.67 | 4.00 |
| Avg tool errors | 0.00 | 0.00 | 0.00 |
| Avg tokens | 68069.7 | 110351.3 | 42281.7 |
| Avg duration ms | 19634 | 36638 | 17004 |

## Per-task

| Task | Arm | Success | First pass | Corrections | Tool calls | Tool errors | Tokens | Duration ms | Reasons |
| --- | --- | --- | --- | ---: | ---: | ---: | ---: | ---: | --- |
| fix-sum | original | true | true | 0 | 6 | 0 | 66739 | 16030 | ok |
| fix-sum | enhanced | true | true | 0 | 8 | 0 | 90763 | 23046 | ok |
| slugify | original | true | true | 0 | 7 | 0 | 69701 | 24229 | ok |
| slugify | enhanced | true | true | 0 | 9 | 0 | 121550 | 51721 | ok |
| max-average | original | true | true | 0 | 4 | 0 | 67769 | 18643 | ok |
| max-average | enhanced | true | false | 1 | 12 | 0 | 118741 | 35147 | ok |

## Enhanced drafts used

### fix-sum

- generationMode: llm
- selectedCapabilities: skill:repo:tdd

### slugify

- generationMode: llm
- selectedCapabilities: skill:repo:tdd

### max-average

- generationMode: llm
- selectedCapabilities: skill:repo:tdd

