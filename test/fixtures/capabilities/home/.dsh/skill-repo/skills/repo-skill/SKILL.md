---
name: repo-skill
description: "Repo skill for capability index tests. Use when verifying local repository indexing, deterministic hashing, and card summaries."
disable-model-invocation: false
---
# Repo Skill

SECRET_BODY_MARKER_REPO_SKILL
This body text must never be copied into the capability card purpose field.
It is intentionally long so a naive implementation that copies the whole
SKILL.md into a card would be caught by the leakage assertions. The parser
must only read frontmatter metadata and produce a short purpose summary.
