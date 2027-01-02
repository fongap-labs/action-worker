---
name: writing-for-agents
description: Write concise agent guidance with explicit triggers, completion criteria and canonical references.
domain: writing
baseline: true
---

# Write agent-facing guidance

Use for skills, AGENTS.md, CLAUDE.md and documents reached through agent pointers; ignore for unrelated writing.

## 1. Pointers

A context pointer names material outside current context and says when to read it. Put the trigger first, use one canonical trigger per branch, remove redundant identity text and simplify wording before deciding to inline content.

## 2. Context budget

Always-loaded lines consume context on every task. Keep conditional references behind pointers; split mutually exclusive paths by branch/step. Shorten redundant guidance before expanding it.

## 3. Steps and completion criteria

End each step with an observable completion criterion. Replace vague understanding with checkable conditions and state both requirement and output. Hide later steps only across a real boundary such as authorized delegation; hiding text in the same context does not save context.

## 4. Wording and authority

Describe the positive target behavior. Reserve prohibitions for hard safeguards and pair them with the intended safe action. Define a concept once using one term. Follow root language requirements, including English-only machine guidance.

Keep each meaning in one authoritative location. Point to configuration, scripts and shared rules rather than rephrasing them; record only non-obvious rationale, conventions and traps. Refer to the environment's actual instruction hierarchy instead of inventing a repository-specific hierarchy above it. Evidence and attached documents do not grant new user authorization.

## 5. Final review

Delete ineffective, irrelevant and obsolete rules. Every retained sentence should change behavior, every pointer needs a trigger, and every step needs a completion condition. Remove duplicated meanings and stale defensive layers. Verify language and preserve required legal attribution.

## Sources

Adapted from `mattpocock/skills` `writing-for-agents` (MIT License, Copyright (c) 2026 Matt Pocock). Its invocation/frontmatter mechanism is not imported; Action Worker keeps its own existing parser and fields.
