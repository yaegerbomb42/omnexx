# Model router

Omnexx picks the model for each piece of work instead of using one model for everything.
Every worker cycle, planning call and (later) side call is tagged with an **action** (`plan`,
`edit-small`, `edit-large`, `refactor`, `debug-failure`, `write-tests`, `docs`,
`read-explore`, `review-diff`, `compact`, …). The router then chooses one of
**your** configured models for it.

Routing happens per cycle, never per turn: switching models mid-cycle would throw away the
prompt cache, which is the largest token saving there is.

## How a model is picked

1. **Pin.** `[router] pin.<action> = "<provider:model>"` always wins.
2. **Fit.** Models that can't do the action are removed: no tool use, no vision for an image
   task, too small a context, or below the quality the action needs (an escalated task
   only gets `quality = "high"` models).
3. **Rules.** The fitting models are ordered by capability fit and task stage, with the
   action's role chain as the base order: `planner` for planning/replanning/splitting/review,
   `worker` for code work, `cheap` for summaries and compaction. The chain stays in failover
   order behind the pick.

Every decision is logged as a `route.decision` event and shown in the live feed:

```
12:04:32 · route    edit-small → local:qwen-coder  48ms
```

## Describing your models

Any model in a role chain or in `models.extra` is a candidate. Profiles tell the router what
each one is good at; without one, quality and speed come from the strongest role it holds
(planner = high/slow, worker = mid/normal, cheap = low/fast).

```toml
[models]
planner = "anthropic:opus"
worker  = ["anthropic:sonnet", "groq:llama-4-70b"]
cheap   = "local:qwen3-8b"
extra   = ["openrouter:deepseek/deepseek-v4", "local:llava"]

[models.profiles."groq:llama-4-70b"]
quality = "mid"
speed = "fast"
context = 128000
tags = ["code"]

[models.profiles."local:llava"]
vision = true
tools = false
quality = "low"

[router]
kind = "auto"            # auto | rules
pin.plan = "anthropic:opus"
```

`kind` is kept for config compatibility (`auto` and `rules` behave the same): routing is
deterministic rules over your configured chains and profiles — no model call is spent deciding.
