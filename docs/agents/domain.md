# Domain Docs

How the engineering skills should consume this repo's domain documentation when
exploring the codebase.

拾光 is a **single-context** repo: one product, one bounded context (a
single-user always-on personal agent). There is no `CONTEXT-MAP.md`.

## Before exploring, read these

- **`CONTEXT.md`** at the repo root, if it exists
- **`docs/adr/`**: read ADRs that touch the area you're about to work in.
  `docs/adr/0001-monorepo-and-stack.md`,
  `docs/adr/0002-userhub-and-events.md` and
  `docs/adr/0003-optional-workflows-and-llm.md` cover the stack, the event model
  and the optional Workflows/LLM decisions respectively.

If any of these files don't exist, **proceed silently**. Don't flag their
absence; don't suggest creating them upfront. The `/domain-modeling` skill
(reached via `/grill-with-docs` and `/improve-codebase-architecture`) creates
them lazily when terms or decisions actually get resolved.

## File structure

```
/
├── CONTEXT.md          ← optional, created lazily by /domain-modeling
├── docs/
│   ├── adr/           ← architectural decision records
│   ├── agents/        ← this directory: tracker + domain consumption rules
│   └── specs/         ← local issue tracker (specs and tickets)
└── apps/, packages/
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor
proposal, a hypothesis, a test name), use the term as defined in `CONTEXT.md`.
Don't drift to synonyms the glossary explicitly avoids.

The vocabulary already in use across `AGENTS.md`, `DESIGN.md` and `docs/`:

| Term                | Means                                                                 |
| ------------------- | --------------------------------------------------------------------- |
| 回廊                | The capture timeline. Append-only, never modified by the agent        |
| 移交                | Hand-off: user moves selected 回廊 threads into the main conversation |
| 主对话              | The single continuous conversation                                    |
| 事情 / 后台任务     | A unit of work the agent runs in its own session                      |
| 例程                | A recurring rule (cron) that produces 事情 on each firing             |
| 夜间整理 / Dreaming | The overnight pass that maintains long-term memory                    |
| 长期记忆            | Markdown files under the memory store, versioned                      |
| 行为准则            | The user's standing instructions for the agent                        |
| 视界 / 透明视界     | The inspector surface that exposes the six always-on primitives       |
| 事件收件箱 / Inbox  | Where all events land before a worker drains them                     |
| 投递队列 / Outbox   | Where agent output waits to be delivered                              |
| 审批                | A deferred external action awaiting explicit user consent             |
| 挂起                | Suspending a run until an approval is resolved                        |
| 静默                | Ending a run without disturbing the user                              |

If the concept you need isn't in the glossary yet, that's a signal: either
you're inventing language the project doesn't use (reconsider) or there's a
real gap (note it for `/domain-modeling`).

## Flag ADR conflicts

If your output contradicts an existing ADR, surface it explicitly rather than
silently overriding:

> _Contradicts ADR-0007 (event-sourced orders), but worth reopening because…_
