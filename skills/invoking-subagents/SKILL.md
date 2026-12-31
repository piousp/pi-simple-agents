---
name: invoking-subagents
description: "How to invoke the subagent tool that runs pre-defined agents: single mode ({agent, task}) and the six per-call overrides (model, tools, skills, thinking, maxTurns, timeoutMs), plus the subagent_job tool that acts on the background jobs each call starts (status, list, cancel, steer, followUp, retry, continue). Each call returns a job id immediately and the result arrives later as a message. Interventions are on the model's own initiative, with no per-job limit; when a second attempt fails the same way, the model stops and reports. Use when delegating work to a subagent, running several concurrently, overriding model/tools/skills/thinking/maxTurns/timeoutMs for one run, recovering a failed or interrupted run, or redirecting, stopping, or checking on a running job. [DO NOT] use for defining new agents or configuring persistent overrides."
---

# Invoking subagents

`subagent` runs a pre-defined agent. The available agents and their descriptions sit inside the
tool's own description at call time; read that list before picking an `agent` value.

## One call, one task

```json
{"agent": "sbt-test", "task": "Run the unit tests under core/src/test/scala/foo"}
```

The call answers in the same turn with a job id, not the agent's output. The result arrives
later as its own message and wakes the model up to act on it. [NEVER] call `subagent` again to
poll: nothing new comes back, and the result lands on its own.

No batch mode exists. Several agents at once means several calls in the same turn, and no cap
limits how many run together:

```json
{"agent": "scout", "task": "List all .ts files in src/"}
```
```json
{"agent": "web-scout", "task": "Find the latest API docs version"}
```

Wait for every result before declaring the work done. A result that answers something other
than its original task was probably redirected mid-run, by the user or by the model itself; that
is by design.

## Managing a job: `subagent_job`

`subagent_job` acts on the jobs `subagent` starts. One `action` field, an optional `id`, and a
`message` for the two inject verbs.

```json
{"action": "list"}
```
```json
{"action": "status", "id": "S1001"}
```
```json
{"action": "cancel", "id": "S1001"}
```
```json
{"action": "steer", "id": "S1001", "message": "Skip the benchmarks; report the totals only."}
```
```json
{"action": "followUp", "id": "S1001", "message": "Then summarize what changed."}
```
```json
{"action": "retry", "id": "S1001"}
```
```json
{"action": "continue", "id": "S1001"}
```

What each one does:

- `status` and `list` are read-only, always allowed, and change nothing. Bare `status` picks the
  single active job, or the newest settled one. `list` also carries the jobs your subagents
  launched, nested under the job that started each one. Those are listed, not commandable: an
  action on one of their ids answers like an unknown id in this session does, so leave them to the
  session that owns them.
- `cancel` stops a running job. Files already written and commands already fired stay as they
  are.
- `steer` injects into the run's live session after its current tool calls, so the agent reads it
  before the next model call. That is how a run gets redirected without restarting it.
- `followUp` queues a message for the end of the run and extends it. The run can still hit
  `maxTurns` or `timeoutMs` while processing the follow-up.
- `retry` re-dispatches the same agent and task as a NEW job, from zero.
- `continue` relaunches an interrupted run from its persisted child session, keeping the partial
  work; the agent re-verifies half-done files first.

Without an `id`, `cancel`, `steer` and `followUp` target the single active job and report the
ids to pick from when several are active. `retry` and `continue` resolve their target from
settled runs on disk. [ALWAYS] prefer the explicit id from the launch acknowledgment.

### Interventions on your own initiative

`cancel`, `steer`, `followUp`, `retry` and `continue` are interventions. [ALWAYS] act on your own
initiative: a run that failed with a network error, hit `maxTurns`, or is heading the wrong way
gets a recovery without waiting to be asked, and there is no per-job limit on how many
interventions you make. A guard failure (unknown id, settled job, no live session yet) means
nothing happened. When the job needs something only the user can judge, [ALWAYS] tell them what
is left and let them decide.

The case that matters most: a job comes back `failed` with `ECONNRESET`, or with `reached
maxTurns limit of 5` while half its files are already written. Do not start a new `subagent`
call and do not hand the user a shell command. Make the tool call yourself
(`{"action": "continue", "id": "S1001"}`), then say what was relaunched and why. The relaunched
run keeps the id in its own acknowledgment, which is the id the next intervention would use.

`retry` and `continue` mint a new job id, so the relaunched run is a fresh target. That is not
licence to loop: when the second attempt fails the same way, stop and report instead of
relaunching again.

### Retry or continue

- `continue` when the run hit `maxTurns` or `timeoutMs`, or left files half-done. The forked
  history keeps that work.
- `retry` when the partial state is worthless.

`continue` only works on an agent that already finished: a job still running cannot be continued,
so cancel it first, and a run that completed successfully is not a target — `retry` re-dispatches
it from zero. Once a failed, errored, cancelled or interrupted run is settled, `continue` revives
it from its persisted child session.

Both re-apply the original call's recorded overrides when the launch acknowledgment persisted
them, and the agent's own defaults otherwise. A run settled as `cancelled` is user intent, not a
failure: relaunch it [ONLY] when the user asks.

## Answering a subagent's question

`subagent_callback` is the one tool for questions, in both directions: a child asks the session
that launched it, and a session asks a direct child job. One `action` field decides which half of
the cycle a call is, and an optional `wait` decides whether a question put to the caller returns
the answer inside that same call:

```json
{"action": "ask", "question": "Which schema should the migrations target?"}
```
```json
{"action": "ask", "question": "Which schema should the migrations target?", "wait": false}
```
```json
{"action": "ask", "to": "S1001", "question": "Which schema do the migrations target?"}
```
```json
{"action": "answer", "id": "Q1001", "answer": "Use the Postgres schema under db/migrations; ignore the legacy one."}
```

`ask` without `to` goes to the session that launched this run and waits for the answer inside that
call by default: `wait` defaults to `true` there, so the call stays open and the job stays
`running` while it waits, and the answer is that same call's own result, verbatim. A blocking
question's answer writes no `subagent-answer` message into the child's session: the call's result
is the whole of what the child receives, and it carries on with the answer in its context. Pass
`wait: false` there to keep the non-blocking path: the call returns the question id at once, and
the answer arrives later as a `subagent-answer` message in the session that asked. Every question
carries a process-unique id (`Q1001`, `Q1002`, ...), so several can be open on one job at a time;
put every point you need into a single message anyway, since one id answers one question.

`ask` with `to` asks a direct child job and never waits: it returns the question id at once, and
the child's answer arrives later as a `subagent-answer` message in this session. `wait` is refused
alongside `to` as a validation error before any question opens, and so are a non-boolean `wait`
and `wait` on `action: "answer"`. `to` names a direct child job, which must be running with a live
session: a question asked of an unknown, settled or still-starting job is refused with the state
it is in, and nothing is delivered. Without `to` the question goes to the session that launched
this run, which is the child's side of the contract. A top-level session has no caller to ask, so
there `to` is required, and a nested job — a grandchild — is never a target from above it.

The question lands in the other session as a `subagent-question` message carrying the job, the
agent, the direction, the question id and the question verbatim, plus the line that says how to
answer it. It is delivered with `steer` semantics: at the next turn boundary, after the current
tool calls finish and before the next model call, without aborting anything in flight, so the
receiving session reads it mid-task and is told to answer with that one call and continue its
task unchanged. A non-blocking question's answer comes back as a `subagent-answer` message with
the answer verbatim, and it is the whole of what the other side receives; a blocking question's
answer is the waiting call's own result instead. Either way put the decision in the answer rather
than a pointer to where the decision lives. [ALWAYS] answer when the decision actually matters:
the other side cannot go on without it.

`answer` takes the id exactly as the question message carried it. An id resolves only in the
session it was asked in, so an unknown id answers like one from another session, and a question
that has already closed is refused with the reason it closed.

There is no timeout of its own to configure, and nothing to wait out: a blocking `ask` is bounded
only by the child run's own deadline — the `timeoutMs` resolved for that run, the 24-hour ceiling
when no layer sets one — which settles the run, and by a job cancel or the owning session's end.
A question closes without an answer when its job settles, when its job is cancelled, or when the
session that owns it ends; the waiting call then returns that closure as an error, a later
`answer` is refused with the same closure, and the question's outcome is recorded under its id. A
blocking question's ending emits no `subagent-question-closed` notice; a question the session
asked a direct child job still closes with that message to the asker, when its session is still
live, naming the reason. Silence therefore reads as "decide it yourself", never as "stop".

`steer` and `followUp` are interventions and never answers: they inject into the child's live
session and leave an open question exactly as it was.

The capability is switchable by whoever runs it:

- Per agent, with `disallowedTools: subagent_callback` in the agent's frontmatter, or in its
  `settings.json` override. `disallowedTools: subagent` does not turn it off: launching a child
  and reporting back to the launcher are separate directions.
- Globally, with `"disallowChildCallback": true` under the `pi-simple-agents` key of
  `settings.json`. Absent means enabled.

Every session registers the tool, so the switch is what withholds it: the name is kept out of the
child's allowlist and named in its session's `excludeTools`, which removes the session's own
registered copy along with the injected one. A child that cannot hold the tool runs exactly as it
did before the tool existed.

## Checking a run's budget

When the agent being launched defines `maxTurns` and/or `timeoutMs`, its session receives
`subagent_budget`, a no-parameter tool that reports how much of the budget is left:

```
Turns: 3 of 10 used (7 remaining)
Time: 130000 of 600000 ms elapsed (470000 ms remaining)
```

Turns count model responses plus their tool calls; time counts from when the prompt started,
against the deadline the run really enforces (the 24-hour maximum when the agent defines no
`timeoutMs`). Calling it does not consume a turn. The child is told the limits in its own system
prompt, so it does not need to be reminded, and `disallowedTools: subagent_budget` withholds the
tool per agent; an agent without configured limits never sees it. This is the child's own
budget, not something the caller passes: to give a run a shorter one, set `maxTurns` or
`timeoutMs` on the call.

## Per-call overrides

Six fields sit alongside `agent`/`task`: `model`, `tools`, `skills`, `thinking`, `maxTurns`,
`timeoutMs`. **[ALWAYS]** omit them. Each one overrides the agent's resolved configuration for
that single call, so pass one [ONLY] at the user's explicit request.

- **`model`**: `provider/modelId`, multi-slash allowed. A bare alias (`sonnet`) is rejected.
  [NEVER] choose a model on your own initiative; when the user asks for a model without naming
  it, ask for the exact id first.
- **`tools`**, **`skills`**: string arrays, and both replace rather than merge. `[]` means none;
  omitting the field means inherit. MCP tools are `mcp__<server>__<tool>` or `mcp__<server>__*`.
- **`thinking`**: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. An unknown level is
  warned and ignored for that call.
- **`maxTurns`**: integer 1 to 100. One turn is a model response plus its tool calls. Overflow
  settles the run as an error.
- **`timeoutMs`**: positive milliseconds; when unset, the run's deadline is the 24-hour maximum
  (`86,400,000` ms), not a shorter default. Values above that clamp to the ceiling. Expiry
  settles the run as an error.

Precedence for all six: invocation > settings `agentOverrides` > agent frontmatter > session
default.

## Errors

- Unknown `agent`: the error lists the available agents.
- Missing or blank `agent`/`task`: validation error naming the field.
- `model` without `provider/`, or `tools`/`skills` that are not string arrays.
- Unknown `action`, or `steer`/`followUp` without a non-empty `message`: tool error.
- A guard stops an intervention before it reaches the job (unknown id, settled job, no live
  session yet): the warning names the state, and nothing happened.

## Out of scope

Defining new agents, persistent overrides in `settings.json`, and the `/subagents` extras with no
tool equivalent (`peek`, `clear`, `session`).
