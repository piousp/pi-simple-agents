# pi-simple-agents: Reference

Detailed usage notes for pi-simple-agents. The short introduction lives in [README.md](../README.md).

## How it works

Agents are defined as Markdown files with YAML frontmatter. Each file describes an agent: its name, which tools it can use, which model runs it, and the system prompt that defines its behavior.

pi-simple-agents looks for these files in `~/.pi/agent/agents/` and exposes them as the `subagent` tool. When the project is trusted, it also discovers `<project>/.pi/agents` — from the working directory up to the repository root, nearest first, and a project agent shadows a user agent of the same name.

## Directory-style agents

`<agentsDir>/<name>/AGENT.md` is discovered directly, no symlink required. The agent's name comes from frontmatter `name:`, falling back to the directory's basename if absent. You can also symlink a directory into `agentsDir` to reuse an agent defined elsewhere. If both a flat `<name>.md` and a directory `<name>/AGENT.md` resolve to the same name, one is kept and a warning is logged: don't define an agent both ways. The winner is deterministic: entries are sorted alphabetically by filename before dedup, so the alphabetically-first source always wins, regardless of the filesystem's raw directory-listing order. The duplicate-agent warning is throttled the same way as other pi-simple-agents warnings, so repeated discovery calls within the throttle window won't spam repeated warnings for the same collision.

Note: the manifest filename (`AGENT.md`) is matched case-sensitively by design. Name it exactly `AGENT.md`, since a typo'd case (e.g. `agent.md`) can silently fail to match on case-sensitive filesystems (Linux) even though it appears to work on case-insensitive ones (macOS/Windows).

## Per-call overrides, in detail

The `subagent` tool accepts optional per-invocation overrides: `model`, `tools`, `skills`, `thinking`, `maxTurns`, and `timeoutMs`. They apply to one call and take precedence over every other configuration layer.

### Overriding the model per invocation

`subagent` accepts an optional `model` param, in `provider/modelId` form (e.g. `"anthropic/claude-opus-4-8"`). Multiple slashes are valid: the first segment is the provider, the rest is the model ID (e.g. `"openrouter/anthropic/claude-sonnet-4-5"`).

```
subagent agent: "scout", task: "Find all functions that use fetch() in src/", model: "anthropic/claude-opus-4-8"
```

It can also be done by natural language:

```
Use the agent scout with model "anthropic/claude-opus-4-8" to find all the functions that use fetch in src
```

As with frontmatter `model`, the reference is validated strictly and there is no silent fallback: a well-formed but **unknown** model (unregistered provider, or a model id that does not exist) makes the run settle as an error — the error names the model, the provider, and the fix (remove the `model` value to inherit the session default). A bare alias without a `/` (e.g. `"sonnet"`) is rejected outright: the whole `subagent` call fails with a validation error before any agent runs. Always use the full `provider/modelId` form.

### Overriding tools per invocation

`subagent` accepts an optional `tools` param: an array of pi tool names. Unlike frontmatter `tools`, this does **not** accept Claude Code tool-name aliases (`Read`, `Grep`, etc.): that mapping is frontmatter-only. See [Claude Code compatibility](#claude-code-compatibility). Names are exact pi tool names: built-ins (`read`, `grep`, `find`, `ls`, `write`, `edit`, `bash`, ...), tools from installed extensions, and MCP tools (`mcp__<server>__<tool>`, see [MCP tools in subagents](#mcp-tools-in-subagents)).

```
subagent agent: "scout", task: "Find all functions that use fetch() in src/", tools: ["read", "grep"]
```

`tools` is a **total replacement**, not a merge. It does not add to or subtract from the agent's configured tool list; it replaces it outright for that call. An explicit `tools: []` means "no tools for this call"; omitting `tools` entirely means "use whatever settings.json/frontmatter already resolved". These are two different things. The `subagent` tool's call display always shows the effective (post-override) tool list, so a call with `tools: []` renders as `tools: none` in that line, never the agent's configured tools.

### Overriding skills per invocation

`subagent` accepts an optional `skills` param: an array of skill names, matched the same way as frontmatter `skills`: an explicit whitelist, by exact case-sensitive name against the inherited set.

```
subagent agent: "scout", task: "Find all functions that use fetch() in src/", skills: ["tdd"]
```

As with `tools`, `skills` is a **total replacement**, not a merge. An explicit `skills: []` means "no skills for this call"; omitting `skills` means "inherit whatever settings.json/frontmatter already resolved". This has the same limitation as the frontmatter `skills` field (see [Frontmatter fields](#frontmatter-fields)): the whitelist narrows *which* skills are available, but doesn't preload the named skills' content into the subagent's context.

### Overriding maxTurns per invocation

`subagent` accepts an optional `maxTurns` param: an integer from 1 to 100 that bounds the number of model turns (one model response + its batch of tool calls = 1 turn) for that call. When the limit is exceeded, the run settles as an error (`"reached maxTurns limit of N"`) and the session is aborted.

```
subagent agent: "scout", task: "Find all functions that use fetch() in src/", maxTurns: 5
```

Invocation-level `maxTurns` takes precedence over the agent's configured value (frontmatter or settings-level `agentOverrides`). An invalid value (0, negative, > 100, `NaN`, `Infinity`, non-integer, or non-numeric) is warned and treated as "no limit" for that call: same fallback as at the frontmatter layer.

### Overriding thinking per invocation

`subagent` accepts an optional `thinking` param: one of `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`, which sets the thinking-budget level for that call.

```
subagent agent: "scout", task: "Find all functions that use fetch() in src/", thinking: "high"
```

Invocation-level `thinking` takes precedence over the agent's configured value (frontmatter or settings-level `agentOverrides`). It's a free string, not validated at the tool boundary. An unrecognized level is warned and ignored at run time, falling back to the agent's otherwise-resolved thinking level: the same fallback the frontmatter/settings layers already use.

### Overriding timeoutMs per invocation

`subagent` accepts an optional `timeoutMs` param: a positive number of milliseconds bounding how long that call may run before it's aborted.

```
subagent agent: "scout", task: "Find all functions that use fetch() in src/", timeoutMs: 120000
```

Invocation-level `timeoutMs` takes precedence over the agent's configured value (frontmatter or settings-level `agentOverrides`). When no layer sets it, the run's deadline is the 24-hour maximum (`86400000` ms), so the run is bounded by that ceiling and by cancellation, not by a shorter default. A value above the ceiling is **clamped** to it with a `console.warn`, not rejected. A non-number, `<= 0`, `NaN`, or `Infinity` value is warned and falls back to the same 24-hour maximum. On expiry, the run settles as an error (`"timed out after <N>ms"`) and any partial output is discarded.

## Background jobs

`subagent` never waits for a run to finish. Calling it launches one job for that one `{agent, task}` call and returns almost immediately with an acknowledgment: a job id (`S1001`, `S1002`, ...), the agent, and the task. The model is told explicitly not to call `subagent` again to poll for that job's result.

The job keeps running in the background. When it settles, its result is delivered automatically as a new message in the conversation — the model sees it without needing to ask, and (unless the job was cancelled) it wakes the model up with a follow-up turn so it can act on the result. A job the user cancels via `/subagents cancel` still delivers a message, but quietly: it doesn't trigger a new turn. A running job can also be redirected while it works: the user can inject a message into its live session with `/subagents steer <id> <message>` or queue a post-run one with `/subagents followUp <id> <message>` (see [The `/subagents` command](#the-subagents-command)). A result that answers something other than its original task may reflect such a redirect.

This means a subagent call never blocks the conversation: the model can keep working, and the user can keep typing, while one or more jobs run underneath. Running several agents at once means calling `subagent` once per task, in the same turn — each call gets its own independent job, and there is no overall limit on how many jobs run at once.

Jobs are **in-memory only, per pi session**: nothing persists across a restart. A nested subagent (one `subagent` call dispatching another) runs its own registry, and the two sessions share one job tree, so the child's jobs are listed under the job that started the child (three levels in total, the session's own jobs plus two levels of nesting under them), and leave that listing when the child session ends. The launcher reads them and nothing more: `status`, `cancel`, `steer`, `followUp` and `peek` on a nested id report the not-found wording this session already uses for an unknown id, and `retry`/`continue` find no matching settled run under this session's files. A session with no interactive UI (`pi -p`, `--mode json`, or a nested child session) still waits for its own background jobs to finish before the run settles — it just doesn't show the widget or `/subagents` below, since there's nothing to render them into.

### The `/subagents` command

Bare `/subagents` (and `/subagents help`) prints the help text: every subcommand with its argument shape, plus the auto-resolution rules. `/subagents list` lists every running and recently-finished job in the current session (newest first): its id, status, elapsed time, the model it runs (`provider/modelId`) on its own line under the header, and per-task detail (live tool activity for a running job, success/failure and a usage footer for a finished one). A job launched by a subagent of this session is listed under the job that started that subagent, indented two spaces per nesting level, and blocks from other sessions are dimmed in the TUI; a list built for the model carries the same indent with no markup. Three levels are shown in total, the session's own jobs plus two levels of nesting below them, and what the cut leaves out is summarized under its last visible ancestor as `… +N deeper jobs not shown`, N counting every hidden job of that branch. When at least one nested job is listed, the list ends with `Indented jobs run in nested sub-sessions of your jobs, read-only from this session.`

`/subagents status <id>` shows what one job is doing in more detail than the list. For a running job it reports: status, elapsed time, the model it runs, the current **activity** (see below), the most recent tool call with its arguments summary, the last 10 tool calls of the run (`… (+N earlier)` elides older ones), and the live usage footer (the list view only carries usage once a job settles). For a finished job it renders exactly the list view's entry (result or error plus the usage footer). An unknown id reports `No job with id "<id>" in this session.`, the same warning wording as `cancel`.

`/subagents cancel <id>` cancels a running job. `/subagents clear` drops every finished job from the list (running ones are untouched) — useful after a long session accumulates a lot of history; by default the 50 most recent finished jobs are kept automatically even without clearing.

`/subagents steer <id> <message>` and `/subagents followUp <id> <message>` inject a message into a **running** job's live session. `steer` delivers the message after the job's current assistant turn and its tool calls complete, before the next model call: the agent reads it and adjusts the work still pending. `followUp` queues the message until the run finishes its pending work, and deliberately **extends the run**: the job settles only after the follow-up is processed (the run includes its follow-ups). The extension has teeth. A follow-up can push the job past the agent's `timeoutMs`, and the run then settles as timed out after N ms; follow-up turns also count toward `maxTurns`. Both commands report the SDK's own disposition for the message, `queued` (the model will receive it) or `handled` (an extension in the job's own session consumed it), as `Steering message queued for job <id>.` / `Follow-up queued for job <id> — the job settles only after it is processed.`, or the `… handled for job <id> (an extension consumed it).` variants. Neither verb answers a question: against a job with an open question they inject exactly as on any other job and leave the question open, because answering is the `subagent_callback` tool's job (see [Answering a question from a subagent](#answering-a-question-from-a-subagent)).

With an explicit id, a guard chain runs first, and each stop is a warning: an unknown id (`No job with id "<id>" in this session.`, the same wording as `cancel`); a settled job (`Job <id> is already <status> — nothing to steer.`, or the `nothing to follow up on.` variant); a cancelling job (same shape); and a running job with no live session yet (`Job <id> is running but has no live session yet (still starting up, or already wrapping up) — …`). That last guard is what liveness tracking buys. The registry holds a per-job live-session handle, wired from the run's own `onSessionReady` (fired immediately before the task prompt, after every fail-loud check) and `onSessionGone` (fired at the top of teardown, before shutdown/dispose) callbacks, so a message racing the teardown window lands on the guard, never on a disposing session.

Parsing is deterministic, with no id-guessing. Two or more tokens after the subcommand mean id, then message (whitespace runs collapse); a single token is the message, and the target auto-resolves the same way bare `cancel` does it: only running jobs are candidates, one active job wins, several actives report `Several jobs running — specify an id: <ids>`, and none warn `No running jobs to steer.` / `No running jobs to follow up on.` A one-token message with an explicit id is not expressible; zero tokens is a usage error (`Usage: /subagents steer <id>? <message>`). The model reaches the same actions through [`subagent_job`](#the-subagent_job-tool), on its own initiative, and a settled job can no longer be messaged. This paragraph describes the user's side.

`/subagents session` reports the current session's spend in three blocks. **Main Session** sums the parent session's own countable entries: assistant messages, tool results that carry usage, `type:"usage"` entries, and compaction/branch-summary generation, the same set pi's native `/session` counts. **Subagents** covers the session's subagent runs, reconstructed from the child sessions persisted on disk (see [Session persistence](#session-persistence)): aggregate totals mirroring pi's `/session` output, input with a cached/uncached split and cache hit rate, output, per-model cost rows (tool results and compaction summaries group under `Tools/summaries`), the cache re-billed cost, and a per-agent breakdown in the form `scout: 3 runs, 1.2M tokens, $0.980`. Nested subagents are included and each child session is counted exactly once. **Total (Main + Subagents)** adds the two. Each settled job also writes a `usage` entry of kind `subagent` into the parent session (see [Subagent spend in pi's own footer](#subagent-spend-in-pis-own-footer)), which the Main block would otherwise count a second time against the child files the walk reads: the report skips `kind: "subagent"` entries for exactly that reason, and the completion message stays a custom message with no countable usage, so the sum never double-counts. A child session on disk with no matching completion message (the process died before it settled) is attributed to `unknown` with the run's first user message as the task and marked `(orphaned)`; if a job with that run id is still active in the current session it is labeled `running` instead. The command needs a persisted session; before the session has ever been written to disk it warns and exits.

`/subagents retry [id]` re-dispatches a settled run as a NEW job: same agent, same task, fresh runId (`retry-<old-runId>-<attempt>`, so repeated retries of the same run collide with nothing). Resolution precedence: an explicit token matches a candidate's runId or jobId against every settled/orphaned run on disk; with no token, a single retryable candidate wins on its own and several ask for an id. Retryable runs are the session's depth-1 runs that settled as `failed`, `errored`, or `cancelled` (from their completion message), plus the runs whose process died mid-run, displayed as `interrupted` (crash, kill, and disconnect leave the same trace on disk: an orphaned child dir with no completion message). `cancelled` is excluded from the bare/auto candidate set deliberately — cancelling is user intent, not a failure to recover from; an explicit id targeting a cancelled run is still allowed, and the output notes that it is being re-dispatched at the explicit request. The original call's per-call overrides are carried: the launch acknowledgment persists the call's requested `model`/`tools`/`skills`/`thinking`/`maxTurns`/`timeoutMs` in its `details.params`, they are reconstructed from there and re-validated through the same validation path the `subagent` tool runs — malformed recorded values are reported (warning, nothing launched) instead of launched. Acks without recorded parameters (older sessions whose acks predate persistence, a crash before the ack was flushed, runs whose launch was itself a retry or a continue) fall back to the agent's own resolved defaults, and the success output says which of the two happened. An orphan whose launch acknowledgment was also lost has no agent name anywhere on disk; recovery falls back to `unknown`, and `retry` reports that verbatim through the same `Unknown agent: X. Available agents: …` resolution error the tool call itself uses — no launch happens.

`/subagents continue [id]` re-launches a run from where it stopped. Its bare/auto candidate set is pre-filtered to runs that left a persisted child session on disk and did not settle as cancelled (a cancelled run is user intent, the same rule bare `retry` applies; an explicit id still targets a cancelled run, with the same at-your-explicit-request note `retry` shows, and an explicit-id attempt on a run settled with no persisted child reports `settled as errored with no persisted child session — nothing to continue from; /subagents retry re-dispatches it instead.`). The new job's session is forked from the child's `session.jsonl` (a fresh session file of its own next to it, never a modification of the old one), a fixed continuation prompt replaces the original task — the agent first re-verifies files or operations the interrupted attempt may have left half-done, then completes the task — and a dangling tool call the old session carried over (an interrupted tool execution that never produced a result) is closed with a synthetic tool result in the forked copy only, so the agent's first turn sees a complete conversation. An orphaned child can be consumed once per session: a second retry-or-continue attempt on the same orphan reports it as already retried or continued in this session (the consumed set is in-memory and per session, so a restart clears it). Two pi processes over the same session can both retry the same orphan — this is safe: each fork lands in its own timestamped session file, and a true collision on it degrades to an in-memory session with a warning. The report's disk walk only ever reads a run's `run-N/session.jsonl` — those timestamped fork files are never re-read — so the continued run's spend is attributed from its completion message's `details.usage` (the fork replays the seed's history without re-calling the LLM) and the seed run is attributed exactly once from its own `session.jsonl`: never double-counted, by construction. With recorded parameters the continuation runs the same per-call overrides the interrupted launch acknowledged (reconstructed from `details.params` and re-validated like `retry`); the fork restarts the turn counter at zero, so a recorded `maxTurns` budget is fresh for the continuation (not a remainder of the interrupted run) and the timeout window starts fresh too; acks without recorded parameters run the agent's own defaults, and the output says so. Both commands follow the same rule as steer/followUp: the user runs them freely, and the model reaches them through [`subagent_job`](#the-subagent_job-tool) on its own initiative, with no per-job limit on how many interventions a job receives.

Like `session`, both commands read disk under the current session file; before the session has ever hit disk they warn and exit.

### The `subagent_job` tool

The model acts on jobs through a second tool, `subagent_job`, registered next to `subagent`. One `action` field, an optional `id` (job id from the launch acknowledgment, or a run id for the two relaunch verbs), and a `message` for `steer`/`followUp`:

```json
{"action": "continue", "id": "S1001"}
```

| action | effect |
| --- | --- |
| `status` | one job's activity, last tool calls, and usage. Bare: the single active job, or the newest settled one. |
| `list` | every running and recently finished job, newest first, plus the jobs this session's subagents launched, nested under the job that started each one. |
| `cancel` | stop a running job. Half-done work stays as it is. |
| `steer` | inject into a running job's live session, after its current tool calls. Needs `message`. |
| `followUp` | queue a message for the end of the run; extends the run. Needs `message`. |
| `retry` | re-dispatch a settled run as a NEW job, from zero. |
| `continue` | relaunch an interrupted run from its persisted child session. |

`steer` and `followUp` never answer a question: a job with an open `subagent_callback` question is injected like any other, and the question stays open until it is answered through `subagent_callback` (`action: "answer"`, by its id) or closes with the job (see [Answering a question from a subagent](#answering-a-question-from-a-subagent)).

`status` and `list` are read-only and unlimited. The other five are interventions, and the tool applies **no per-job limit**: any intervention on a run id is allowed on the model's own initiative, and a repeated one behaves exactly like the first. A failed guard (unknown id, settled job, no live session yet, ambiguous target) means nothing reached the job. `retry` and `continue` mint a fresh run id, so the relaunched job is a target in its own right. The only brake on a recovery loop is advisory, not enforced: when a second attempt fails the same way, the model should stop and report instead of relaunching again.

A nested job is listed, never commandable from the session above it. The registry that session resolves against does not hold it, so `status`, `cancel`, `steer` and `followUp` answer `No job with id "<id>" in this session.`, and `retry`/`continue` find no run matching it on disk; the session that launched the job acts on it as usual. Each session lists its own subtree and nothing else: its jobs, the jobs those launched, and so on, three levels in total, counting its own as the first and two of nesting below them. It does not see a sibling's jobs, nor the job of its own parent. Ids come from one counter for the whole process, so a nested job is never `S1001` twice; the tree lives in memory like the jobs it lists, so a restart starts empty.

Results are plain text with no theme markup, since they are read by the model. A malformed call (unknown `action`, missing or empty `message` on `steer`/`followUp`) is a tool error; every guard-chain outcome is a normal result.

`peek`, `clear` and `session` have no tool equivalent: they stay command-only, because one opens a TUI overlay and the other two are user-facing bookkeeping.

### Answering a question from a subagent

A child run can ask the agent that launched it a question, and a session can ask one of its direct child jobs, through one tool every session carries: `subagent_callback`. Every session's extension registers its own copy, built with that session's edge to its own job registry; a child session is additionally injected a copy at startup, whether or not the agent's own `tools:` list names it, and its description says so, because a child that only trusted its role file would never reach a capability the launch gave it anyway. `action` is the whole of the interface: `"ask"` opens a question and `"answer"` answers one. Beside it: `question` (a non-empty string), an optional `to` (a job id) and an optional `wait` (a boolean, valid only on an `"ask"` with no `to`) for `"ask"`, and `id` (a question id, exactly as the question message carried it) and `answer` (a non-empty string) for `"answer"`. No `timeoutMs` exists, and nothing configures a wait: the wait has no timeout of its own.

`ask` without `to` — the child asking the session that launched it — waits for the answer by default: `wait` defaults to `true` there, so the tool call stays open while the job stays `running`, and the answer is the result of that same call, verbatim, with the question id in `details`. A blocking question's answer writes no `subagent-answer` message into the child's session: the call's result is the whole of what the asker receives, and the child carries on with the answer in its context. Passing `wait: false` there keeps the non-blocking path: the call returns the question id at once — `Q1001`, `Q1002`, ... from one counter shared by the whole process, so an id names exactly one question across every session of it — and the answer arrives later as its own `subagent-answer` message in the session that asked, read at the run's next turn: no relaunch, no second task, no partial work thrown away. `ask` with `to` — a session asking one of its direct child jobs — never waits, and its `wait` defaults to `false` there: the call returns the question id at once and the child's answer arrives later as a message. `wait` itself is refused alongside `to`: passing it together with `to` is a validation error before any question opens (`"wait" is only valid for an ask with no "to": a question put to a direct child job returns its id at once.`), as are a non-boolean `wait` and `wait` on `"answer"`. Several questions may be open on one job at a time, each under its own id; the child is still told to put every point it needs into a single message, since one id answers one question.

`to` names a direct child job of the calling session's own registry. The guard chain is the one `steer` and `followUp` apply — unknown id, settled job, cancelling job, running with no live session yet — and a delivery that fails leaves no question open, so the outcome the model reads names the job's actual state. Without `to` the question goes to the session that launched the run, through the per-job channel the launch handed it; a top-level session has no launcher, so an `ask` there is refused with an explicit error naming `to`. A nested job — a grandchild — is never a target from above: it belongs to the registry of the session that launched it.

When a question opens, it lands in the other session as a custom message of type `subagent-question`, delivered with `triggerTurn: true` and `deliverAs: "steer"` — it wakes a turn when the target is idle, and when the target is mid-turn it lands after the current tool calls finish and before the next model call, without aborting anything in flight, so a long-running child reads the question mid-task instead of at the end of its run. It carries the job id, the agent, the direction (`from-child` for a question the child asked its caller, `to-child` for one the caller asked a child), the question id and the question verbatim, plus the line saying how to answer it: `Answer with the subagent_callback tool — action "answer", id Q1001.` and the sentence telling the receiver to answer with that one call and continue its task unchanged. A non-blocking question's answer travels back the same way, as a `subagent-answer` message with `triggerTurn: true` and `deliverAs: "steer"`, carrying the question id, the direction and the answer verbatim; a blocking question's answer, being the waiting call's own result, writes no such message. Either way the answer text is the whole of what the asker receives, so the decision goes in it rather than a pointer to where the decision lives. An id resolves only in the session it was asked in, so an id of another session's question answers like an unknown one, and a question that has already closed answers with the reason it closed.

There is no timeout of its own to wait out, and no expiry. A waiting call is bounded only by the child run's own deadline — the `timeoutMs` resolved for that run, the 24-hour ceiling when no layer sets it. When it expires, the run settles as timed out (`timed out after <N>ms`), its job settles, and the open question closes under `job-settled`. A question closes without an answer in three cases: its job settles (`job-settled`), its job is cancelled (`job-cancelled`), or the session that owns it ends (`session-ended`, on shutdown). The closing records that question's own outcome under its id — a closed or cancelled question is not an answered one, and only an answer to a question the child asked moves `answered`. A waiting call returns that closure as the call's own error, in the same wording a late `answer` is refused with (`question Q1001 is closed: it closed without an answer.`, or `question Q1001 is closed: its job was cancelled before it was answered.`), and a blocking question's ending emits no `subagent-question-closed` notice; a question the session asked a direct child job still closes with that message to the asker, when its session is still live, with `triggerTurn: true` and `deliverAs: "steer"` naming the reason and the question. A late `answer` is refused with that closure, and nothing else changes. Silence therefore reads as "decide it yourself", never as "stop".

`steer` and `followUp` are interventions and never answers: against a job with an open question they inject into its live session and leave the question open, exactly as on a job with none (see [The `subagent_job` tool](#the-subagent_job-tool)). Answering is `subagent_callback` with `action: "answer"` and the id.

Open questions are visible everywhere a running job is. The running-jobs widget, `/subagents list`, `/subagents status` and the `/subagents peek` header all mark the job `waiting for answer`, with how long the oldest open question has been open: the one-line views preview that question and append `(+N more)` when several are open, `status` lists every open question whole with its own answer-hint line, and `peek` keeps the mark and the elapsed time in its header. When the job settles, its completion message closes the text with `Questions to its caller: N asked, M answered.` when the run asked any: the counters are the child's own questions, a caller's question does not count, and a closed or cancelled question is not an answered one.

The question message is drawn as a block that reports its own outcome. While the question waits it carries the pending background every in-flight tool box uses; once the question is answered it turns green with `· answered`, and when it dies without an answer it turns red with `· no answer`, or `· cancelled` if the job itself was cancelled. The block derives that state from the live job rather than from the message, so it follows the question at the next repaint of the transcript instead of the instant it is answered: right after the answer message, or when the completion message lands, the color is already correct. A question whose job the session no longer knows — after a restart, or once the job has aged out of the recent 50 — keeps the pending look it had when it was written. Only the question message has a renderer of its own: `subagent-answer` and `subagent-question-closed` are drawn by the host's generic custom-message rendering.

Two things withhold the capability. Per agent, `disallowedTools: subagent_callback` in the agent's frontmatter (or its settings override) leaves that agent's runs without the tool; globally, `"pi-simple-agents": { "disallowChildCallback": true }` in `settings.json` does it for every child of the session (see [Overriding agent configuration (overrides)](#overriding-agent-configuration-overrides)). Because every session's extension now registers a copy of its own, the withholding is an exclusion: the name stays out of the child's allowlist and is added to the session's `excludeTools`, which removes the session-registered copy together with the injected one. `disallowedTools: subagent` is a different direction and does not revoke it.

### Checking the run's budget

When the agent being launched defines `maxTurns` and/or `timeoutMs` — in its frontmatter or a settings `agentOverrides` entry, or through the per-call override — its child session receives one more tool: `subagent_budget`. It takes no parameters and reports what is left of the budget, in two lines:

```
Turns: 3 of 10 used (7 remaining)
Time: 130000 of 600000 ms elapsed (470000 ms remaining)
```

`Turns:` counts model turns started (one model response plus its tool batch) against the resolved `maxTurns`, and reads `Turns: N used (no limit)` when the agent defines no turn cap. `Time:` counts from the instant the run's prompt started — the same anchor the timeout timer uses, not the earlier session setup — against the resolved deadline, and reads `Time: not started` until the prompt begins. Both remainders stop at zero, and calling the tool does not consume a turn.

The timeout the tool reports is the run's real deadline: an agent that defines `timeoutMs` sees that value (clamped to the 24-hour ceiling), while an agent that defines only `maxTurns` sees the 24-hour maximum its run is bounded by. The tool is injected only when there is a budget to report, so an agent that defines neither never sees it; `disallowedTools: subagent_budget` withholds it per agent.

Alongside the tool, the same run gets one line appended to its system prompt, independent of the agent's own prompt and of `systemPromptMode` (`replace` included): it names the configured limits and tells the model to call `subagent_budget` and converge before they run out. Tool and line both read the effective configuration, so an invocation-level `maxTurns` or `timeoutMs` reaches them.

### The activity word (what a job is doing right now)

Both `/subagents status <id>` and the running-jobs widget describe a running job with a single word. The word is derived at render time from the run's real-time session events; nothing about it is stored:

1. A tool currently executing shows that tool, with MCP tools collapsed to their server name (`mcp__playwright__navigate` → `playwright`).
2. With no tool executing, the model's current streaming phase shows instead: `thinking` or `output`.
3. With neither (e.g. right after launch, waiting on the turn's first token), it shows `waiting` once the run is underway and `done` once the task finished.

The event stream is deduplicated before it reaches the widget: streaming deltas arrive per token, but the widget only refreshes when the word actually changes, so thinking-heavy phases don't repaint the UI per token.

### The running-jobs widget

While at least one job is running, a persistent panel appears below the editor: one line per still-running task, with its agent, the model the run uses, the activity word (see above), a truncated preview of the task, and elapsed time, ticking once a second. The line appears as soon as the job is launched, before the child's first token. A sample line:

```
◯ S1001 scout anthropic/claude-opus-4-8 grep Find all fetch() calls in src/  1m 23s
```

The model ref is truncated to 32 cells, so the elapsed column at the end of the line always stays visible. A job whose model is unknown (SDK and embedded callers, contexts without a session model) shows no model segment at all rather than a placeholder.

The panel follows the same nesting as `/subagents list`: while a subagent's own job is running, its line sits under its launcher's line, indented two spaces per level and dimmed, and it goes away with the nested job or with the session that published it. The read-only note the list ends with has no place here, since the widget carries nothing but running jobs.

It disappears automatically once nothing is running. This is how you keep track of a job that outlives whatever else the conversation moves on to: the same thing `/subagents list` shows on demand, kept visible without asking.

### The peek window (`/subagents peek`)

`/subagents peek [id]` opens a fullscreen live view of one job. The body is rendered per entry, in the order the model produced it: an assistant text block whole, a thinking block whole, and a tool call as `▸ <label> · <duration>` followed by the tool's output. Nothing is cut to a preview: a 2000-line build log is all there, and the window shows the last screenful of it. A call that has not returned yet shows its call line alone — running is simply the absence of a result, and the duration joins the line once the result carries one. Tool output is expanded or collapsed by the same `Ctrl+O` toggle the main view uses; collapsed, each result becomes one dim `▪ result (N lines)` line and the call line stays.

`Ctrl+T` (`app.thinking.toggle`) toggles thinking inside the window: hidden, a thinking block is one dim `… <first line>` marker; shown, it is the whole block. The window seeds that state from the session's `hideThinkingBlock` when it opens and owns it from then on. The toggle never writes the setting, never moves the main view, and is not remembered: the next open seeds again from whatever the setting says at that point.

The footer always advertises the key (` Esc/q close · Ctrl+T thinking`), and adds `· ↑/↓ scroll` once the body is taller than the window. Scrolling moves through the whole body, and what sits above the window is summarized in one dim `… (+N earlier)` line that counts both the entries the in-memory transcript dropped and, while scrolled, the body lines above the viewport.

Scrolling past the oldest entry the transcript still holds in memory pages older history out of the run's persisted child session file, 25 entries at a time, replayed through the same reducer the live stream used, so history and live entries render alike. Once the start of that file is reached nothing older exists, so the line stops counting missing entries, whatever the ring buffer dropped; while scrolled above the body slice it still counts the lines above the viewport. A run with no persisted session (an in-memory caller session) or a job that has not written its file yet keeps the window on what memory holds: scroll-back stops at the buffer boundary, with no warning, no error and no missing feature shown.

The in-memory transcript is bounded twice, at 2000 entries and at 512 000 characters, evicting the oldest first. The newest entry survives even when it alone exceeds the character budget — it is exactly what the reader is watching — so the stored total can pass 512 000 by that one entry's own size. Paging is what keeps that bound from being the end of the story.

### Expanding a job's result (Ctrl+O)

A background job shows up as **two** separate blocks in the transcript, each collapsible/expandable independently, both styled and behaving like a native tool result (same themed background, same `toolTitle` header convention, individually clickable to toggle):

- **The launch itself** (`subagent <agent>[...]`): collapsed, a one-line `backgrounded job <id>` summary; expanded, the full acknowledgment text.
- **The result**, once it arrives (`subagent <agent> · job <id> · <status>`): collapsed, just a one-line usage footer per task; expanded, the full output — same divider + content convention the tool used to show inline before background jobs existed.

Ctrl+O (`app.tools.expand`) toggles every expandable block in the transcript at once, including both of the above. Clicking directly on either block toggles just that one, independent of the global toggle, the same way a plain tool result already worked.

### Usage footer

A job's result block carries a one-line consumption footer per task, in the same format as pi's own status-bar footer: `↑<input> ↓<output> R<cache-read> W<cache-write> CH<hit%>% $<cost>[ (sub)] <ctx%>/<window>`. Fields at zero are omitted (no cache activity means no `R`/`W`/`CH`); `$` only shows when cost is non-zero or the model is subscription-backed. Cache-hit % is cumulative over the whole run, not just the last turn. The footer is visible in both collapsed and expanded views. It also appears on error/timeout/maxTurns runs: the tokens were spent regardless of the outcome.

```
scout ↑13k ↓840 R1.2M W3.0k CH98.7% $0.412 12.3%/200k
```

This usage is **not** on the launch tool call's own result (there is nothing to report yet at launch time) — see [Session persistence](#session-persistence) below for where it lives once the job settles.

### Subagent spend in pi's own footer

Every settled job also records its consumption in the caller's session through `pi.appendUsage()` (pi 1.8.0 or later): one `usage` entry of kind `subagent`, with `note` set to the agent's name and the run's aggregated tokens and cost. pi's status-bar footer, its session statistics and the per-model breakdown in `/session` count those entries, so subagent spend now shows in the same totals as the session's own work — no separate command needed.

A run whose subagent tree went deeper records the whole tree: a child that launched its own subagents folds their spend (the `usage` entries they write into its session) into its own total, so the entry the root session gets already includes every descendant. The record is skipped only when there is nothing to attest: a run that never got an assistant reply has no provider/model to attribute, and a zero-spend settle adds nothing. A cancelled job with no run behind it records nothing either.

Because the same spend also lives in the child session files, the [`/subagents session`](#the-subagents-command) report skips `kind: "subagent"` entries when it sums the parent's own entries; it keeps counting the child files directly.

### Session persistence

When the caller's own pi session is persisted to disk, each subagent run now persists its
session too, at `<parent-session-file-without-.jsonl>/<toolCallId>/run-0/session.jsonl`
— next to the parent's own session file, not in a separate shared directory. The `run-0` segment
is a fixed convention (each job now runs exactly one task): this is the same path several
usage-tracking tools already know how to reconcile a nested-agent tool call's child session
against, so a session file there still attributes the run's cost to its real model (e.g. a
different, more expensive model than the caller's) instead of a generic bucket. It doesn't show
up in `pi --continue`/`/resume`'s own listing (those only look one level deep), and it doesn't
change what conversation history the subagent starts with — that's `defaultContext`, above.

When the caller's own session isn't persisted (e.g. it's running in-memory), a subagent run has
no parent path to nest under and falls back to running fully in-memory, as before — no file is
written, and no warning either: this is normal, not a degraded case.

Disk is the record, and it has limits. With a persisted caller session, pi writes every session
entry synchronously, so a settled run's usage lives in at least one file: the child session file,
and once delivered the completion message's `details.usage` in the parent. The persisted launch
acknowledgment also records the original call's requested per-call overrides (`details.params`),
which is what lets `/subagents retry` and `/subagents continue` relaunch with the parameters the
run was first dispatched with. A `--no-session`
session keeps all of that in memory; there is nothing to reconcile after a restart. A crash
loses the in-flight turn and the parent's completion message, but the partial child file stays
on disk and `/subagents session` picks it up as an orphan. If the child session itself cannot be
persisted (the `forkFrom`/`atPath` fallback to in-memory), the only trace is the aggregate
`details.usage`, rendered as a single `unattributed` row with no per-model split. Usage a
provider never reports is not recorded anywhere.

The launch tool call's own result carries no `usage` field — there is nothing to report yet,
since the run hasn't started. The usage is on the **completion message**'s own `details.usage`
field instead, once the job settles, alongside the run itself at `details.run`.

## Frontmatter fields

| Field | Type | Default | Description |
|---|---|---|---|
| `name` | string | — **(required)** | Agent name. Used to reference it in `subagent`. |
| `description` | string | — **(required)** | Short description visible in the UI. Also used to build the `subagent` tool's description shown to the model (a `name: description` line per discovered agent), rebuilt when the session starts with that session's project trust: agents added or renamed while pi is running aren't reflected until the next start. |
| `tools` | list | `[]` | Tools the agent is allowed to use, by exact name. Comma-separated in YAML. Accepts pi tool names, MCP tools as `mcp__<server>__<tool>` (see [MCP tools in subagents](#mcp-tools-in-subagents)), or Claude Code tool names (see [Claude Code compatibility](#claude-code-compatibility)). |
| `disallowedTools` | list | `[]` | Tools the agent is denied, applied after `tools`. Comma-separated in YAML. Same name compatibility as `tools`. Forwarded to the SDK as `excludeTools`. |
| `model` | string | *inherited from parent session* | Model to use, in `provider/modelId` form, e.g. `openrouter/gpt-4o`. Also accepted: `inherit` (same as omitting the field). Strict validation at run time: a well-formed but unknown model makes the run fail; a bare alias (no `/`) is an invalid value and also fails the run. |
| `systemPromptMode` | `append` or `replace` | `append` | `append`: the agent's system prompt is added to the parent session context. `replace`: replaces the entire system context. |
| `inheritProjectContext` | boolean | `true` | If `false`, the agent starts without loading project context files (AGENTS.md, CLAUDE.md, etc.). |
| `inheritSkills` | boolean | `true` | If `false`, the agent does not inherit the parent's active skills. |
| `inheritExtensions` | boolean | `true` | If `false`, the agent starts without loading pi extensions, including pi's built-in `mcp`, `tool-search` and `codemode` extensions (same as `pi --no-extensions`): no MCP tools, `tool_search` or `codemode` in that agent. |
| `defaultReads` | list | `[]` | Files to pre-load into the agent's context on startup. Relative paths resolve against the **invocation's cwd** (not the agent's `.md` file location); `~`/`~/...` expands to the home directory; absolute paths pass through unchanged. A missing, unreadable, or non-regular-file entry produces a warning and is skipped: the rest of the list still loads. Duplicate entries (same resolved path) are deduped, first occurrence wins. |
| `defaultContext` | `forked` or `fresh` | `fresh` | `fresh`: starts with an empty conversation (default). `forked`: attempts to copy the parent session's conversation history via a real persisted session. If the parent session isn't persisted, or the fork fails, it falls back to `fresh` with a warning: a subagent run never fails because of this. Either way, when the parent session is persisted, the run's own session now persists too (see [Session persistence](#session-persistence) below); it doesn't affect what context the subagent starts with, only whether its transcript is written to disk. |
| `thinking` | string | *inherited* | Thinking budget level: `off`, `minimal`, `low`, `medium`, `high`, `xhigh`, `max`. |
| `effort` | string | *inherited* | Claude Code's effort level, accepted as an alias of `thinking`: `low`, `medium`, `high`, `xhigh`, `max` (pi's `off` and `minimal` have no Claude Code equivalent and remain `thinking`-only values). The value is copied verbatim into `thinking` when `thinking` is absent; when both are set, `thinking` wins and a warning names the ignored alias. Level validation stays at run time: an unrecognized level is warned and ignored there, exactly like `thinking`. |
| `skills` | list | *inherited* | Explicit whitelist of skills to load, matched by exact, case-sensitive name against the inherited set. When set, overrides automatic inheritance; requested names with no match produce a warning per run. Setting `skills` together with `inheritSkills: false` is contradictory config: it produces a warning and the filter is ignored. **Limitation:** the filter narrows *which* skills are available, but still doesn't preload the named skills' content into the subagent's context. This is not the same as Claude Code's skill-preload semantics. |
| `maxTurns` | integer 1–100 | *no limit* | Max number of model turns (one model response + its batch of tool calls = 1 turn) before the run settles as an error (`"reached maxTurns limit of N"`) and the session is aborted. Out-of-range or non-integer values (≤ 0, > 100, `NaN`, `Infinity`, non-integer like 2.5) are warned and ignored, falling back to no limit. |
| `timeoutMs` | number (ms) | *24 h maximum* | Bounds how long a subagent run may take before it's aborted. When no layer sets it, the deadline is the 24-hour maximum (`86400000` ms): the run is bounded by that ceiling and by cancellation, not by a shorter default. A value above the ceiling is clamped to it with a warning. A non-number, `<= 0`, `NaN`, or `Infinity` value falls back to the same maximum with a warning. On expiry, the run settles as an error (`"timed out after <N>ms"`) and any partial output is discarded. |

## MCP tools in subagents

Subagents get MCP through pi's built-in MCP support, configured in `~/.pi/agent/mcp.json` (or a trusted project's `mcp.json`). This needs pi 0.99.0 or later. `pi-mcp-adapter` is not supported.

pi's CLI loads its built-in `mcp`, `tool-search` and `codemode` extensions on its own; an SDK session, which is what a subagent runs in, doesn't. pi-simple-agents adds them to every subagent, so they follow the same settings as the host: `-builtin:<name>` in the `extensions` setting turns one off, and `inheritExtensions: false` turns all three off.

### Tool names and the `tools` list

MCP tools are registered as `mcp__<server>__<tool>`, with every server name character other than letters, digits, and `_` replaced by `_` — a server named `mde-build` registers `mcp__mde_build__mvn` for its `mvn` tool, and its `tools`-list name is `mcp__mde_build__mvn`. `pi mcp list` shows the servers; match what it prints.

When an agent has a `tools` list (frontmatter, `settings.json` override, or per call), pi filters by exact name before anything else:

- A tool that isn't on the list is never registered in that subagent. `tool_search` can't find it and `codemode` can't call it.
- Entries can be exact names or `*` patterns, where `*` matches any characters, e.g. `mcp__mde-build__*` matches every tool of the `mde-build` server (requires pi >=1.0.4; pin pi-simple-agents's `@earendil-works/pi-coding-agent` peer dep to that floor). A `*` pattern counts for the extension bind too, and after the bind the subagent waits up to 10 s for every requested name or pattern to register — pi connects MCP servers in the background when session_start fires (the host's own order) — and a pattern that still matches nothing after the wait fails the run naming it.
- `disallowedTools` removes tools by exact name or pattern after `tools` is applied.
- A per-call `tools` replaces the agent's list, it doesn't add to it. Repeat the agent's own tools if it still needs them.

An agent with no `tools` list gets every tool the session has, every MCP tool included.

This package adds its own tools to a child's allowlist at launch, so a `tools` list never has to name them: `subagent_callback` in every child; `subagent_budget` in the children whose agent defines `maxTurns` and/or `timeoutMs` (see [Checking the run's budget](#checking-the-runs-budget)); and `subagent_job` in the children whose agent has `subagent` effectively available — listed in `tools` (or no list at all) and not denied. `disallowedTools` revokes any of them by exact name; `disallowedTools: subagent` also takes `subagent_job` away with it, since the grant follows the ability to launch, and it leaves the other two alone.

### Exposure

Each server's `exposure` in `mcp.json` (default `codemode`) decides how the model reaches its tools, once they pass the `tools` list:

| `exposure` | What the model sees | What `tools` needs |
|---|---|---|
| `direct` | The tool, declared right away | The MCP tool name |
| `deferred` | Nothing until `tool_search` loads it | `tool_search` and the MCP tool name |
| `codemode` (default) | Only through `codemode` scripts | `codemode` and the MCP tool name |
| `hidden` | Nothing | Unreachable |

`toolExposure` in `mcp.json` can override the exposure of single tools; the same table applies per tool. See pi's [MCP docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/mcp.md) for the config format.

Measured against a real `mcp.json` with `mde-build` (`direct`: `mvn`, `sbt`, `npm`) and `codegraph` (`deferred`: `codegraph_explore`):

| `tools` | What the subagent ends up with |
|---|---|
| `[read, tool_search]` | `tool_search`, and no MCP tools |
| `[read, tool_search, mcp__codegraph__codegraph_explore]` | `tool_search`, plus `codegraph_explore` for it to load |
| `[read, codemode]` | `codemode`, and no MCP tools |
| `[read, codemode, mcp__mde-build__mvn]` | `codemode` and `mvn`, both active |
| `[read, codemode, mcp__mde-build__*]` | `codemode` and every `mde-build` tool (`mvn`, `sbt`, `npm`), all active |
| none | Every MCP tool, `tool_search` active, `codemode` registered but inactive |

`codemode` is only active by default when some server uses `codemode` or `codemode-deferred` exposure, or when `defaultTools` in `settings.json` includes `"+codemode"`. Listing it in `tools` activates it.

### When MCP connects

MCP servers connect when a session emits `session_start`. A subagent emits its own only when it needs one, to skip the connection cost otherwise. It does when, before connecting, it has:

- a tool from an installed extension package (`sourceInfo.origin === "package"`), e.g. `pi-search-hub`;
- a tool from the built-in `mcp`, `tool-search` or `codemode` extension (`sourceInfo.path` `builtin:mcp`, `builtin:tool-search`, `builtin:codemode`);
- a `tools` entry that isn't registered yet. MCP tools only appear once their server connects, so an `mcp__...` name always counts. So does a misspelled name, which only costs connection time. Inert Claude Code tools (`Task`, `TodoWrite`, ...) and this package's own `subagent` tool are ignored.

The subagent emits `session_shutdown` before it is disposed, which stops the servers it started. The host's own connections are untouched: each subagent gets its own instance of the MCP extension. This works in every host mode, `tui`, `rpc`, `print` (`pi -p`) and `json`; whatever the host runs, the subagent's own extensions always observe a non-interactive context — `ctx.mode` is `print`, the same as `pi -p` — never the host's mode.

## Claude Code compatibility

Frontmatter values are parsed as real YAML. If a scalar value (like `description`) contains an unquoted colon followed by a space (e.g. `description: Use when: X happens`), strict YAML parsing fails on that colon; pi-simple-agents then auto-quotes the offending line and retries once, so the agent still loads, with a warning naming the recovered field. The safe/recommended practice is to quote such values yourself to avoid the warning: `description: "Use when: X happens"`. Similarly, an unquoted `#` inside a value is treated as a YAML comment and silently truncates everything after it. This is detected (not auto-repaired, since a `#` might be intentional) and produces a warning; quote the value if the `#` is meant to be literal text.

Agent files written for Claude Code's subagent frontmatter format (`.claude/agents/*.md`) load and run unchanged as pi-simple-agents agents. Compatibility is **one-directional**: Claude → pi. The reverse isn't guaranteed: pi's own extension fields (`systemPromptMode`, `inheritProjectContext`, `defaultReads`, `thinking`, `inheritSkills`, `inheritExtensions`, `defaultContext`) have no Claude Code equivalent and are ignored by Claude Code.

### Tool name mapping

`tools` and `disallowedTools` accept Claude Code's capitalized tool names and map them to pi's tool names. Any other name (already a lowercase pi name, or unrecognized) passes through unchanged. Duplicates after mapping are deduped.

| Claude Code name | pi name |
|---|---|
| `Read` | `read` |
| `Grep` | `grep` |
| `Glob` | `find` |
| `Bash` | `bash` |
| `Write` | `write` |
| `Edit` | `edit` |
| `MultiEdit` | `edit` |
| `LS` | `ls` |
| `WebSearch` | `web_search` |
| `WebFetch` | `web_read` |

Some Claude Code tool names have no pi equivalent (`Task`, `TodoWrite`, `NotebookEdit`, `SlashCommand`, `KillShell`, `BashOutput`, `ExitPlanMode`, `AskUserQuestion`). They pass through in the `tools`/`disallowedTools` array unchanged (harmless: the SDK is unlikely to ever match them) and are reported in the aggregated inert-fields warning below, not per file.

### Inert fields

These Claude Code frontmatter fields are accepted without error and their values are preserved on the parsed frontmatter, but they have no functional effect in pi: `permissionMode`, `mcpServers`, `hooks`, `memory`, `background`, `isolation`, `color`, `initialPrompt`.

Inert fields and inert tool names are reported together in one aggregated `console.warn`, at most once per 60 seconds (not per file), e.g.:

```
pi-simple-agents: accepted but inert in pi — fields: permissionMode, hooks; tools: Task
```

## Overriding agent configuration (overrides)

You can change any agent field from `settings.json` without modifying the original `.md` file. This is useful for, say, using a more powerful model in a specific project without altering the shared agent definition.

### Configuration files

pi-simple-agents looks for overrides at two levels, merging them:

1. **User level:** `~/.pi/agent/settings.json`
2. **Project level:** `{project-folder}/.pi/settings.json`

Project values take precedence over user values.

### Format

Use either the `pi-simple-agents.agentOverrides` or `subagents.agentOverrides` key (both work):

```json
{
  "pi-simple-agents": {
    "agentOverrides": {
      "scout": {
        "model": "openrouter/anthropic/claude-sonnet-4-20250514",
        "thinking": "high"
      },
      "planner": {
        "thinking": "xhigh",
        "timeoutMs": 1800000
      }
    }
  }
}
```

> `model` must be a well-formed `provider/modelId` reference, or `"inherit"` (same as omitted). Validation is strict: a non-string value is warned and dropped at load; a bare alias (no `/`) or a well-formed but unknown model makes the run fail with a clear error — there is no silent fallback to the session default.

> `timeoutMs` (number, milliseconds) bounds how long a subagent run may take before it's aborted. It can be set at any layer: frontmatter, settings-level `agentOverrides`, or per invocation (see [Overriding timeoutMs per invocation](#overriding-timeoutms-per-invocation)). When unset, the deadline is the 24-hour maximum (`86400000` ms), so the run is bounded by that ceiling and by cancellation. A ceiling of `86400000` ms (24 hours) applies everywhere: a finite value above it is clamped to the ceiling with a `console.warn`, not rejected. An invalid value (`0`, negative, `NaN`, `Infinity`, or a non-numeric value from raw JSON) warns and falls back to the same maximum. On expiry, the run settles as an error (`"timed out after <N>ms"`) and any partial output is discarded: it is not returned as a truncated success. The example above raises `planner`'s timeout to 30 minutes for a heavy-thinking, long-running agent. It bounds only the model/prompt execution phase: session creation and resource-loader setup happen before the timer starts and are not covered.

One key sits beside `agentOverrides` rather than inside it, because it is not an agent field: `pi-simple-agents.disallowChildCallback`, a boolean that withholds the `subagent_callback` tool from every child this session launches, so no subagent can stop and ask a question (see [Answering a question from a subagent](#answering-a-question-from-a-subagent)). Default `false`. It is read at both levels and OR-ed: `true` at either level turns it off, `false` or an absent key leaves it on, and a project cannot re-enable what the user switched off. A value that is not a boolean is warned about and read as `false`.

```json
{
  "pi-simple-agents": {
    "disallowChildCallback": true
  }
}
```

### Precedence rules

```
Invocation (subagent call)  >  Project settings  >  User settings  >  Frontmatter (.md file)
```

Merge is field-level: each present field replaces independently, and any field left absent falls through to the next-lower precedence layer. Invocation-level overrides cover `model` (see [Overriding the model per invocation](#overriding-the-model-per-invocation)), `tools` (see [Overriding tools per invocation](#overriding-tools-per-invocation)), `skills` (see [Overriding skills per invocation](#overriding-skills-per-invocation)), `thinking` (see [Overriding thinking per invocation](#overriding-thinking-per-invocation)), `maxTurns` (see [Overriding maxTurns per invocation](#overriding-maxturns-per-invocation)), and `timeoutMs` (see [Overriding timeoutMs per invocation](#overriding-timeoutms-per-invocation)): each overrides only its own field for that one call. `disallowedTools` is the only field **not** overridable at invocation level: it can only be changed via settings-level `agentOverrides` or frontmatter, which can override any field, including that one.

### Complete example

**Base definition** (`~/.pi/agent/agents/scout.md`):

```markdown
---
name: scout
description: Code explorer
tools: read, grep, find, ls
model: openrouter/anthropic/claude-haiku-4-5
maxTurns: 10
---
...
```

**User override** (`~/.pi/agent/settings.json`):

```json
{
  "pi-simple-agents": {
    "agentOverrides": {
      "scout": {
        "model": "openrouter/anthropic/claude-sonnet-4-20250514",
        "thinking": "low"
      }
    }
  }
}
```

**Project override** (`{project}/.pi/settings.json`):

```json
{
  "subagents": {
    "agentOverrides": {
      "scout": {
        "model": "openrouter/gpt-4o"
      }
    }
  }
}
```

**Final result for scout:**
- `model` → `openrouter/gpt-4o` (from project, wins by precedence)
- `thinking` → `low` (from user, project didn't touch it)
- `maxTurns` → `10` (from frontmatter, no override modified it)
- `tools`, `description`, etc. → from frontmatter (no override modified them)

The session-wide child-callback switch lives in the same files, beside `agentOverrides` (`~/.pi/agent/settings.json` here):

```json
{
  "pi-simple-agents": {
    "disallowChildCallback": true
  }
}
```

With that in place, every child this session launches runs without `subagent_callback`, and the `scout` resolution above is untouched: the key answers "may a subagent ask a question at all", never which agent runs.

## Limits

- **No limit on concurrent background jobs.** Each `subagent` call gets its own independent job; calling it N times in a row starts N jobs running at once, with no cap.
- Agents run inside a pi SDK session with proper resource handling, context management, and cleanup.

## Known limitations

- A background job's own abort signal is independent of the launching tool call's. Pressing Esc on the turn that launched a job (or that job's own turn otherwise ending) does **not** cancel it \u2014 only `/subagents cancel <id>`, a session shutdown, or the headless safety nets (the settle barrier's abort path, `agent_settled`) do. This is intentional: coupling them would cancel every job the instant its launching turn ends, defeating the point of running in the background.
- Background jobs are in-memory only, scoped to the current pi process. There is no persistence across a restart or reload: an in-flight job is simply gone, with no completion message ever delivered for it. `/subagents clear` and the default 50-job retention also only ever affect the current process's history.
- Subagents share a `ModelRuntime` snapshot taken when the extension loads, which affects credentials: (a) performing `/login` later in the same session requires running `/reload` before subagents will see the new credentials. Model resolution is not held back by it: (b) resolving an agent's `model: "provider/modelId"` config value against a provider or model that only became available after extension load (e.g. a provider registered after load, or a newly available model) is retried against the host's registry, so it resolves without `/reload`.
- MCP in subagents has its own section, [MCP tools in subagents](#mcp-tools-in-subagents). The two limitations below are its residual risks.
- A `~/.pi/agent/extensions/*.ts` file that registers tools and also depends on `session_start` won't have it fire in a subagent, since it isn't an installed package. An extension that listens for `session_start` but registers no tools is never detected either.
- A hung MCP handshake during bind is bounded to `EXTENSION_BIND_TIMEOUT_MS` (60s by default) and is abortable via the job's own cancellation (`/subagents cancel`, not the launching tool call's signal \u2014 see [Background jobs](#background-jobs)): it can't block the run indefinitely, but a handshake that never resolves still delays that job's result by up to that bound.
- The symmetric shutdown stops the MCP connections *this subagent's own nested session* opened; it never touches the host's own MCP state (each nested session gets an independent instance of the MCP extension's factory), and its extensions always see a non-interactive context (`print`, as `pi -p`), never the launching session's mode. A shutdown that itself hangs (no timeout is applied to it) is a known residual risk. See `DEVELOPER.md` for the reasoning and the mitigation this took instead (removing the artificial mode restriction, not adding another timeout layer).
- Question delivery depends on both sessions running in-process through the SDK: the copy injected into a child is a `customTools` closure held by the launching process, and the copy a session registers reads that session's own registry, so a question, its answer and the wait of a blocking `ask` travel inside that one process. A child that does not run that way has no route to its launcher, and two pi processes have no route to each other.
- A question reaches the other session as a `steer` message, processed at that session's next turn boundary, so an answer can take as long as the receiving side's current turn; a blocking `ask` waits inside its call for exactly that long while its job stays `running`, bounded only by the child run's resolved `timeoutMs` (24 h ceiling) and not by any timeout of its own. A question whose job settles, is cancelled or whose session ends first closes: the waiting call then returns that closure as its error, and a question a session asked a direct child job reports the closure to the asker as a `subagent-question-closed` message. A chain of questions therefore never deadlocks; it only depends on each level answering before the job it asks is gone, or on the closure deciding in its place.

## For developers

If you're integrating `pi-simple-agents` programmatically (importing its internal functions, contributing to the package, or just want the low-level API reference), see [DEVELOPER.md](../DEVELOPER.md).
