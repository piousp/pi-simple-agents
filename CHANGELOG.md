# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [1.10.1] - 2026-12-31

### Added

- `subagent_callback` takes an optional `wait` boolean on `action: "ask"`. For an ask with no `to` it defaults to `true`: the call waits inside itself, the job stays `running`, and the parent's answer is that call's result verbatim, with `details: { questionId }`. `wait: false` returns the question id at once and delivers the answer later as a `subagent-answer` message, as before.
- the wait is resolved by the job registry through `askAndWait` on the callback channel and a waiter per question id, so an answer, a job settle, a cancel and the owning session's end each close the question and hand that outcome to the waiting call.

### Changed

- an `ask` with `to` (parent to a direct child) never waits: it returns the question id at once and the child's answer arrives as a message. Passing `wait` together with `to` is a validation error, as are a non-boolean `wait` and `wait` on `action: "answer"`.
- the waiting ask has no timeout of its own: it is bounded by the child run's resolved `timeoutMs` (24 h ceiling). When that deadline ends the run, the job settles, the question is recorded closed, the call returns that closure as an error, and a late `answer` is refused with the same closure.
- the `subagent` and `subagent_job` descriptions and the callback sections of `docs/REFERENCE.md`, `DEVELOPER.md` and `skills/invoking-subagents/SKILL.md` describe the `wait` contract, including both defaults, the refusal with `to` and the bound taken from the child run's `timeoutMs`.

### Fixed

- a child that asks its parent a question and has no other work no longer ends its turn before the answer arrives, which used to settle the job, close the question as `job-settled` and reject the parent's answer as a closed question, forcing the run to be relaunched.
- an answered blocking question writes no `subagent-answer` message into the child's session and its closure emits no `subagent-question-closed` notice, so the answer reaches the child once as the tool result; non-blocking questions keep the message delivery.

## [1.10.0] - 2026-12-25

### Added

- question ids come from one counter shared by the whole process, `Q1001` and up, so one id names exactly one question even when two are asked in the same millisecond.
- a job's callback block lists every question open on it with its own id and direction, and records each closed question's own outcome by id, so more than one question can be open on a job at a time.
- a parent asks a direct child mid-run with `subagent_callback` `action: "ask"` and the job id in `to`. The question lands in the child's session as a message and the answer reaches the parent's session as a message, the parent's call returning at once.
- an unanswered question closes when its job settles or is cancelled, or when the session that owns it ends, and the asker is told in its own session why it closed. There is no timeout to configure.
- a child asks its own direct children through the `subagent_callback` tool its own session registers, so grandchildren are reached transitively on the same contract.

### Changed

- `subagent_callback` is the one question tool and neither direction blocks. `action: "ask"` returns the question id at once and the answer arrives later as a message in the asker's session; `timeoutMs` is gone.
- `subagent_job` `steer` and `followUp` against a job with an open question inject into the live session and leave the question open. They are interventions again, and the `answered` outcome they used to report is gone.

### Fixed

- `subagent-question`, `subagent-answer` and `subagent-question-closed` messages are delivered with `steer` semantics instead of `followUp`, so a long-running child reads a question at its next turn boundary mid-task instead of at the end of its run; the question message also tells the receiver to answer with that one call and continue its task unchanged.
- `disallowedTools: subagent_callback` and `pi-simple-agents.disallowChildCallback` keep withholding the tool now that every session's extension registers it, excluding both the injected copy and the session-registered one.
- the `subagent` and `subagent_job` descriptions say `subagent_callback` carries `action: "ask"` and `action: "answer"` in both directions, and that `steer` and `followUp` never answer a question.
- a question the caller asked a child is on the job's callback block while its message is being delivered and gone again when that delivery fails, and a child's question is recorded answered before its answer message is delivered and reopened when that delivery fails, so a job settling inside either window no longer loses the question.
- a question that closes because its session ended announces nothing — its asker is the session that is ending — so a shutdown writes no closure notice into the terminating session.
- the `subagent-question` block says how to answer with the shared `answerHint` (`subagent_callback`), and no longer prints the retired `steer`/`followUp` and timeout instruction.
- a question whose answer fails to deliver after its job settled or was cancelled keeps that job's own ending instead of reopening, and a question the caller asked whose failed delivery closed it leaves no trace on the record.

## [1.9.0] - 2026-12-07

### Added

- subagent spend reaches pi's own footer, its session statistics and `/session`. Every settled job writes a `usage` entry of kind `subagent`, with the agent's name as its note, and a run whose subagents launched their own records the whole tree, a child's compaction spend included.
- `/subagents session` skips `kind: "subagent"` entries in its Main Session block, because the child files it walks already account for that spend.
- `effort` in an agent's frontmatter is accepted as Claude Code's alias of `thinking` (`low`, `medium`, `high`, `xhigh`, `max`); `thinking` wins when both are set, with a warning. `effort` is no longer reported as an inert field.
- `subagent_budget`, a tool injected into a child whose agent defines `maxTurns` and/or `timeoutMs`. It takes no parameters and reports the turns and prompt time left against the deadline the run actually enforces; `disallowedTools: subagent_budget` withholds it.
- the same run gets one line appended to its system prompt naming the configured limits, independent of the agent's own prompt and of `systemPromptMode` (`replace` included).

### Changed

- the package now requires pi 1.8.0 or later. Each settled job records its usage with `pi.appendUsage`, called directly, so a host older than 1.8.0 fails on the first settle rather than only missing the feature; `DEFAULT_TIMEOUT_MS` is also gone from the public exports.
- an agent without `timeoutMs` no longer gets a 10-minute default. Its run is bounded by the 24-hour maximum, which is now the deadline when nothing is configured; an invalid value warns and falls back to that maximum too.

## [1.8.0] - 2026-12-05

### Removed

- `RunAgentViaSdkOptions.mode` and `RunTaskOptions.mode` are removed. The launch path no longer threads the host's run mode anywhere; the child session's `bindExtensions({})` call passes no mode, and SDK consumers passing `mode` must drop it.

### Fixed

- a subagent's extensions always observe pi's default non-interactive mode (`"print"`, the same context `pi -p` gives) instead of inheriting the launching session's run mode, so an extension that gates on `ctx.mode` — a pane integration treating every non-tui session as a root — no longer reads a child launched from a TUI pane as a second root reporting to the same pane, which left the pane stuck on "working" forever after a turn that used `subagent`.

## [1.7.1] - 2026-12-02

### Fixed

- the running-jobs widget paints again. Its repaint callback was held only by a `WeakRef` in the job-tree hub, so the garbage collector took it seconds after startup and the panel stayed invisible for the rest of the session, with no error anywhere; a job tree session now owns its callbacks and the hub holds the session weakly.
- a launched job is announced the moment it exists, so the widget paints it without waiting for the child's first progress event.
- `subagent_callback`'s description now says the tool is injected into every subagent session at startup, whether or not the agent's own tool list names it, so a child does not discard a capability its role file never listed.

## [1.7.0] - 2026-12-01

### Added

- the job listings (`subagent_job` `list`, `/subagents list`, the running-jobs widget) show a subagent's own jobs under the job that launched it, indented two spaces per level, three levels in total, the hidden rest summed up as `… +N deeper jobs not shown`. A list carrying a nested job closes with `Indented jobs run in nested sub-sessions of your jobs, read-only from this session.`
- job ids come from one counter shared by the whole process instead of one per registry, so a job a subagent launches never repeats an id its parent already minted, and the numbering starts over with each new process.
- `subagent_callback`, a tool every launch injects into the child session: the child asks the agent that launched it a question and waits for the answer as that tool call's result, inside the same run. Its `timeoutMs` (default 5 minutes) is its own bound, and the wait also ends on cancel, on abort, or on the job settling; a cancelled question is settled as cancelled, never left open.
- the launch grants `subagent_job` to the agents that can actually launch subagents (`subagent` listed in `tools` and not denied), with `disallowedTools: subagent_job` as the escape.
- `pi-simple-agents.disallowChildCallback` in `settings.json` withholds `subagent_callback` from every child of the session (boolean, default `false`, OR-ed between user and project), and `disallowedTools: subagent_callback` withholds it per agent.
- a job waiting on a question shows `waiting for answer` in the widget, `/subagents list`, `/subagents status` and the `/subagents peek` header, and its completion message reports `Questions to its caller: N asked, M answered.`
- the question message renders as a block that reports its own outcome: pending while it waits, green `· answered` once answered, red `· no answer` or `· cancelled` when it dies unanswered, resolved from the live job on the next repaint.

### Changed

- `subagent_job` `steer` and `followUp` against a job with a pending question deliver the message to the child as that question's answer instead of injecting it into the live session or queueing it; the result reports the case as `answered`. With no question pending, both verbs behave exactly as before.

## [1.6.0] - 2026-11-30

### Added

- agents defined in `<project>/.pi/agents` are discovered (nearest directory first, project over user) when the project is trusted.
- the `timeoutMs` ceiling is now 24 hours (`86400000` ms); values above it still clamp with a warning.
- `/subagents peek` renders the run as a live view, one entry per text block, thinking block and tool call, with full tool output instead of a 200-char preview.
- `Ctrl+T` in the peek window toggles thinking for that window only, and the footer advertises the key.
- scrolling to the top of the peek window pages older entries out of the run's persisted child session.

### Changed

- `TranscriptEntry` is now `text`/`thinking`/`tool` (a `tool` entry carries an optional `result`), `TOOL_RESULT_MAX_CHARS` and `SEGMENT_SPLIT_CHARS` are gone, and the transcript budget is 512 000 chars with the newest entry kept even when it alone exceeds it.

## [1.5.11] - 2026-11-16

### Changed

- `docs/REFERENCE.md` ships with the package.
- `buildSubagentSessionReport` takes a `Map` (runId to agent) instead of a `Set`. Callers passing a `Set` must switch.

### Fixed

- an errored or retried message no longer pastes its partial text onto the retry or drops the next block.
- the live context percentage catches up at the next tool start.

## [1.5.10] - 2026-11-16

### Changed

- Dev dependencies on `@earendil-works/pi-coding-agent` and `pi-tui` move to `^1.5.1`. The published package is unchanged.

### Removed

- the package no longer installs the unused `glob` dependency, which cleared the `npm audit` warnings.

## [1.5.9] - 2026-11-16

### Changed

- the peek window renders much faster (same state 5.72 ms → ~0 ms, one new entry 5.83 → 0.58 ms).
- an idle peek window repaints once per second instead of four times.
- the running-jobs widget skips redundant updates (105 → 6 calls over 100 progress events).
- tool wildcard matching is faster (127 → 11.7 µs per `missingRequestedTools` call).
- the live context-usage read runs at most once per second while a job runs.
- startup loads the model runtime and agent discovery concurrently.
- `retry` and `continue` read the session tree less (38.4 → 18.7 ms on a 5 MB root).
- the session report reads each child once (100 → 50 reads).
- the npm package ships only what runs, via a `files` allowlist (83 → 42 files). Adds the MIT `LICENSE` file.
- a closed transcript entry that ends in a newline no longer renders a trailing blank line.

### Fixed

- live transcript segments no longer split words across entries in the peek window.
- `/subagents session` labels a running job with its agent instead of `unknown … (orphaned)`.

## [1.5.8] - 2026-11-05

### Added

- every job view (`/subagents list`, `status`, the widget, the peek window) shows the model the run uses.

### Changed

- the tool call's parameter line shows where each value came from (`settings.json`, `frontmatter`), and `none` replaces `inherited`.

### Removed

- the peek window is always fullscreen and the `w` key is gone. Each open starts at the tail.

## [1.5.7] - 2026-11-04

### Fixed

- a subagent whose `model` names a provider registered by another extension now starts.
- `retry` and `continue` resolve such models the same way as a first launch.

## [1.5.6] - 2026-10-31

### Changed

- 22 deduplications across `src/`, with no change to behavior beyond the two items below.
- `agent` and `task` must be non-blank, not just non-empty. Whitespace-only values are rejected.
- a non-object tool argument (such as `[]`) gets the shape error `Provide an object with "agent" and "task".`

## [1.5.5] - 2026-10-26

### Changed

- The `subagent_job` tool no longer registers `executionMode: "sequential"`.

### Removed

- the one-intervention-per-job limit is gone. The model can `cancel`, `steer`, `followUp`, `retry` or `continue` a job as often as needed.

## [1.5.4] - 2026-10-26

### Changed

- Package gallery: the pi.dev page gets a real description, the MIT license and a preview image.
- `package.json` gains `description`, `license` and `pi.image`, and more `keywords`.
- No code changes.

## [1.5.3] - 2026-10-26

### Changed

- No code changes.

### Removed

- drop the unused `zod` dependency, which `npm audit` reported as high severity.

## [1.5.2] - 2026-10-23

### Added

- the `subagent_job` tool lets a model act on jobs it started: `status`, `list`, `cancel`, `steer`, `followUp`, `retry`, `continue`.
- the tool allows one intervention per job on the model's own initiative. The `/subagents` command is never limited.

### Changed

- the model-facing description no longer forbids acting on jobs.
- The bundled `invoking-subagents` skill is rewritten to teach the tool.

### Fixed

- `subagent_job` no longer triggers extension binding and MCP connections for nothing.

## [1.5.1] - 2026-10-22

### Added

- `/subagents help` is an alias of the bare view, and `list` takes no arguments.

### Changed

- bare `/subagents` prints a help text. The job listing moved to `/subagents list`.
- The command `description` is now one compact line.

## [1.5.0] - 2026-10-21

### Added

- `/subagents retry [id]` re-dispatches a failed, errored, cancelled or interrupted run as a new job.
- `/subagents continue [id]` re-launches an interrupted run from its saved child session.
- Both reuse the original call's per-call overrides when recorded, and fall back to the agent's defaults otherwise.
- Cancelled runs are never auto-picked and need an explicit id.
- `/subagents session` shows Main, Subagents and Total blocks.
- a footer status line shows running subagent spend, such as `sub: 3 runs, 1.2M tok, $0.980`.

## [1.4.1] - 2026-10-19

### Changed

- Docs only: new override example in the README, separate `steer` and `followUp` bullets, and a steering section in the skill.
- No code changes.

## [1.4.0] - 2026-10-19

### Added

- `/subagents steer <id> <message>` redirects a running job after its current turn.
- `/subagents followUp <id> <message>` queues a message and extends the run until it is processed.
- Bare `steer` and `followUp` auto-select the single active job, like bare `cancel`.
- A follow-up can push a run past `timeoutMs`, and follow-up turns count toward `maxTurns`.

### Changed

- The widget footer hint lists the new commands.

## [1.3.3] - 2026-10-14

### Added

- the peek window shows per-tool durations, such as `▪ read a.ts: ok · 420ms` (pi 1.1.0 or newer).
- Ctrl+O toggles tool output while the peek window is open.

### Changed

- an externally aborted child run now settles as aborted instead of completed. `/subagents session` counts it as failed.
- Ctrl+T is not supported inside the peek window. Close it and press Ctrl+T in the main UI.

## [1.3.2] - 2026-10-13

### Changed

- Runs wait up to 10 s for requested tools and `*` patterns to register. A pattern that matches nothing fails the run.

### Fixed

- an agent requesting MCP tools no longer fails or runs without them before the server connects.

## [1.3.1] - 2026-10-12

### Changed

- Docs only: README trimmed from 865 to 654 words.
- No code changes.

### Fixed

- the README now states pi 1.0.4 as the minimum, and says MCP `tools` entries accept `*` patterns.

## [1.3.0] - 2026-10-12

### Added

- `/subagents peek [id]` opens a live window over a background job's transcript, read-only.
- The window scrolls with `↑/↓`, PgUp/PgDn or the mouse wheel. `w` toggles fullscreen, Esc or `q` closes. It needs a TUI session.
- bare `/subagents status` and `cancel` auto-select the single active job, like `peek`.
- `/subagents session` reports usage and cost per subagent for the current session, rebuilt from disk.
- The report needs a persisted session. It includes token totals, a per-model cost breakdown and a per-agent summary.
- Runs that died mid-run still count, shown as `unknown (orphaned)`.

## [1.2.1] - 2026-10-10

### Changed

- a run fails with an error naming the tools when an explicitly requested tool never registered.
- a run that ends with no assistant text fails with an error instead of `completed` with an empty result.

### Fixed

- subagent sessions no longer lose user package tools (`web_search`, `web_read`, ...). Broken in 1.2.0.

## [1.2.0] - 2026-10-09

### Added

- settings `agentOverrides` are validated per field. Bad types and identity fields are dropped with a warning.

### Changed

- `model` must be `provider/modelId` that resolves in the registry, or `inherit`. Otherwise the run errors.
- a run that settles with an error marks the job `failed`. A crashed run marks it `errored`.
- all loader warnings, including unknown skills, are emitted together right after the loader reloads.
- entry point split into `src/render-extensions.ts` and `src/task-runner.ts`; tests no longer read the real home.

### Removed

- the `sonnet`/`opus`/`haiku`/`fable` aliases are removed. A bare word is now an invalid model.

## [1.1.0] - 2026-10-08

### Added

- `/subagents status <id>` shows one job in detail: current activity, last 10 tool calls and live usage.
- the running-jobs widget shows a one-word activity per job (tool name, `thinking`, `output` or `waiting`).

### Changed

- run option `onToolEvent` is now `onProgressEvent`. No change for integrating callers.

## [1.0.0] - 2026-10-06

### Added

- `/subagents` lists jobs. `/subagents cancel <id>` cancels one and `/subagents clear` drops finished ones.
- a widget below the editor lists running jobs with a ticking elapsed time.
- a job's result renders like a native tool result, and each one expands on click.
- Headless and nested sessions wait for their own background jobs before settling.
- Background jobs live in memory only, per pi session.
- `tools`/`disallowedTools` accept `*` patterns, e.g. `mcp__mde-build__*`.

### Changed

- Raise the `pi` dependency floor to `>=1.0.4`.
- `subagent` no longer waits. It starts a background job and returns a job id (`S1001`, ...) right away.
- a finished job's result arrives as a new message that wakes the model. Cancelled jobs are delivered quietly.
- `agent` and `task` are required top-level fields.
- `buildSubagentToolResult` and the result types take a single result. `details` is now `{runId, run}`.
- `formatRunResults` is now `formatRunResult`, and `aggregateRunUsage` is now `toAggregatedUsage`.
- Esc no longer cancels a subagent run. Use `/subagents cancel`.
- Usage moved from the launch result to the completion message's `details.usage`.

### Removed

- the `tasks:[...]` parallel mode and the `concurrency` setting are removed. Call `subagent` once per task.

### Fixed

- deeply nested subagents no longer fail session persistence with `ENAMETOOLONG`. Long paths are shortened.

## [0.20.1] - 2026-09-30

### Added

- Ctrl+O or a click shows the full task under each agent in the call title.

### Changed

- Progress lines for `mcp__<server>__<tool>`, `tool_search` and `codemode` calls are readable instead of raw JSON.

## [0.20.0] - 2026-09-30

### Added

- Subagents can use pi's built-in MCP, `tool_search` and `codemode`.

### Changed

- requires pi `>=0.99.0`.
- `inheritExtensions: false` also turns off the built-in `mcp`, `tool-search` and `codemode` extensions.

### Removed

- `pi-mcp-adapter` is no longer supported. Use pi's built-in MCP (`~/.pi/agent/mcp.json`).

## [0.15.0] - 2026-09-24

### Added

- each subagent run saves its own session to disk, under the parent session path (`<runId>/run-<n>/session.jsonl`).

### Changed

- `defaultContext: "forked"` agents save at the same path instead of `~/.pi/agent/sessions/subagents/`.
- The tool result reports usage on `AgentToolResult.usage`. `details` gains `runId` and `results`.

## [0.14.1] - 2026-08-14

### Changed

- Rewrite the README for new users and move advanced usage to `docs/REFERENCE.md`.

## [0.14.0] - 2026-08-14

### Added

- subagents can use MCP tools and other extensions that need `session_start`.
- Extensions bind only when the agent has an active package tool, and shut down with the session.
- The bind times out after 60s by default.

## [0.13.1] - 2026-08-11

### Added

- each subagent run shows a one-line usage footer (tokens, cache, cost, context %), including on errors and aborts.
- The footer shows collapsed and expanded, one per task, with no total.

## [0.13.0] - 2026-08-11

### Changed

- The `subagent` call display follows the `expanded` flag (Ctrl+O).
- Running and expanded: shows one line per tool call (name and args, never the output).
- A finished result is empty when collapsed and shows the full output when expanded.
- A muted divider separates header and body when the body has content.

## [0.12.0] - 2026-08-10

### Added

- `thinking` param on `subagent` calls. It overrides settings and frontmatter.
- `timeoutMs` param on `subagent` calls, and a `timeoutMs` agent frontmatter field.
- `timeoutMs` is capped at 2 hours. Larger values are clamped with a warning.

### Fixed

- the call display shows the effective `thinking` after overrides, and a new `timeoutMs` segment.
- the `SubagentParams` type was missing `maxTurns` in the tasks-mode branch. Type only.

## [0.11.0] - 2026-08-07

### Changed

- requires pi `>=0.83`. No support for older releases.
- `peerDependencies` floor for `@earendil-works/pi-coding-agent` and `@earendil-works/pi-tui` is now `>=0.84.1`.
- subagents share one `ModelRuntime`, created when the extension loads. Fixes a bug where the registry was ignored.
- If `ModelRuntime.create()` fails at load, every `subagent` call returns an error until `/reload`.
- A `/login` or new provider after load is not seen by subagents until `/reload`.

## [0.10.0] - 2026-08-06

### Added

- `maxTurns` is now a real per-agent turn limit (integer 1..100). Invalid values warn and mean no limit.
- Set `maxTurns` in agent frontmatter, in `agentOverrides` in `settings.json`, or per call on the `subagent` tool.
- Per-call `maxTurns` goes top-level in single mode, or inside each `tasks[]` item in parallel mode.
- Precedence: invocation > project settings > user settings > frontmatter > no limit.
- When the limit is reached, the run ends with `error: "reached maxTurns limit of N"`.
- One model response plus its tool calls counts as one turn.
- The `subagent` call display shows `maxTurns: <N>` (or `inherited`).

### Changed

- `maxTurns` is no longer listed as an inert Claude field, so it no longer triggers the inert-usage warning.

## [0.9.4] - 2026-08-05

### Changed

- The duplicate-agent warning is now throttled like other inert-usage warnings.

### Fixed

- discovery order of same-named agents is now deterministic (entries sorted by name).

## [0.9.3] - 2026-08-05

### Added

- directory-style agents, `<agentsDir>/<name>/AGENT.md`, alongside flat `<name>.md` files.
- The agent name comes from the manifest `name:`, or the directory name if absent. `description` is still required.
- when two agents resolve to the same name, the first wins and a warning names both paths.

### Changed

- two same-named flat files used to resolve to the last one. Now the first one wins.
- Public API unchanged.

## [0.9.2] - 2026-08-05

### Fixed

- an unknown `provider/modelId` now warns before falling back to the session default model.

## [0.9.1] - 2026-07-30

### Changed

- README restructure: agent examples now link to `examples/`, plus new usage examples for the `subagent` tool.

## [0.9.0] - 2026-07-30

### Added

- optional `tools` and `skills` params on the `subagent` tool, in single mode or per `tasks[]` item.
- Both replace the agent's resolved values. `[]` means none, and omitting the field inherits.
- `tools` takes native pi tool names only. `disallowedTools` stays settings and frontmatter only.
- Precedence for `model`, `tools` and `skills`: invocation > project settings > user settings > frontmatter > session default.

### Changed

- Known gap: with `inheritSkills: false`, a `skills` override shows in the display but is dropped at runtime with a warning.

### Fixed

- the `subagent` call display now shows the effective `tools`/`skills` after overrides, and a new `skills` segment.
- an invocation `skills` override now reaches resource loading instead of being silently ignored.

## [0.8.1] - 2026-07-30

### Changed

- Internal cleanup and extra tests. No change to the `subagent` tool contract.

## [0.8.0] - 2026-07-29

### Added

- optional `model` param on the `subagent` tool, as `provider/modelId`, in single mode or per `tasks[]` item.
- Precedence: invocation `model` > project settings > user settings > frontmatter > session default.
- A bare alias without `/` (e.g. `sonnet`) is rejected as a validation error.
- bundled `invoking-subagents` skill, also available as `/skill:invoking-subagents`.

## [0.7.0] - 2026-07-29

### Added

- `concurrency` setting, default `4`, capped at 8 by the parallel task limit. Invalid values warn and use the default.
- `createAgentRegistry` module that loads agents, settings and overrides in one call.

### Changed

- `discoverAgents` is now async and returns a `Promise`. Call sites must `await` it.
- `loadOverrides` is replaced by `loadSettings`, which also returns `concurrency`.
- skip theme loading in subagent sessions (`noThemes: true`).

### Deprecated

- Using the legacy `subagents` settings key now logs a deprecation warning. It still works.

### Fixed

- `agentOverrides` and `concurrency` now fall back between `pi-simple-agents` and `subagents` keys per field.
- a malformed `agentOverrides` value is ignored with a warning.

## [0.6.0] - 2026-07-29

### Added

- `timeoutMs` per agent, set through `agentOverrides`. Invalid values warn and use the default.
- A timed-out run ends with `status: "error"` and `"timed out after <N>ms"`. Partial output is discarded.
- live progress line per task in the `subagent` tool box: `<agent> · tools: <N> · <status>`.

### Changed

- subagent runs now time out after 10 minutes by default. Before, they could hang forever.

## [0.5.0] - 2026-07-29

### Added

- `defaultReads` preloads files into the agent context. Bad or missing entries warn and are skipped.
- `defaultContext` default is documented as `fresh`, which is what it always did. `forked` now works, with fallback to `fresh`.
- `skills` filters the inherited skills by exact name. Unmatched names warn. It does not preload skill content.
- `description` now builds the `subagent` tool description. New agents show up after a pi restart.

### Changed

- `defaultReads`, `defaultContext`, `skills` and `description` now have real effect. They were parsed before but ignored.

### Fixed

- fresh sessions record the real invocation cwd.

## [0.4.1] - 2026-07-28

### Added

- the `subagent` call title shows a second line with the agent's `model`, `thinking` and `tools`.
- Unset fields show `inherited`, empty tools show `none`, and more than 5 tools are cut with `+k more`.
- Parallel mode shows one line per task entry. Unknown agents are omitted.

### Fixed

- a partial `tasks` entry while streaming no longer crashes the renderer.

## [0.4.0] - 2026-07-28

### Added

- `disallowedTools` field, a denylist applied after `tools`.
- Claude Code agent files in `.claude/agents/*.md` load and run unchanged.
- `tools` and `disallowedTools` accept Claude Code tool names (`Read`, `Bash`, `Edit`, ...) and map them to pi names.
- Claude-only tools with no pi equivalent pass through and are reported in one aggregated warning per 60 seconds.
- `model` accepts Claude aliases (`sonnet`, `opus`, `haiku`, `fable`, `inherit`), which fall back to the session default model.
- Claude fields with no effect in pi (e.g. `permissionMode`, `maxTurns`, `hooks`) are accepted and ignored, with one aggregated warning.
- warning when an unquoted `#` truncates a scalar value.

### Changed

- Frontmatter is now parsed with the `yaml` package (new dependency).
- `thinking`, `inheritSkills`, `inheritExtensions`, `defaultContext` and `skills` are now actually parsed.
- Existing pi-native agent files behave as before.

### Fixed

- an invalid `systemPromptMode` or `defaultContext` now falls back to the default with a warning.
- values like `description: Use when: X` no longer drop the agent. They are recovered with a warning.

## [0.3.3] - 2026-07-28

### Added

- live e2e smoke test, run with `PI_LIVE_E2E=1 npm run test:e2e`.
- New scripts: `test:types` and `test:e2e`.

### Changed

- the extension now uses `modelRegistry` directly, with typed SDK options.
- `@earendil-works/pi-coding-agent`, `@earendil-works/pi-tui` and `typebox` are peer dependencies again.

## [0.3.2] - 2026-07-27

### Added

- `inheritExtensions` field (default `true`). When `false`, the agent starts without pi extensions.

### Changed

- README split into user guide (`README.md`) and developer guide (`DEVELOPER.md`), both in English.

## [0.3.1] - 2026-07-27

### Added

- `inheritExtensions` field on `AgentConfig`.

### Changed

- The extension uses `DefaultResourceLoader` for field-to-behavior mapping.

## [0.3.0] - 2026-07-27

### Added

- `discoverAgents` and `loadOverrides` accept an optional 5s cache.
- New agent fields: `thinking`, `inheritSkills`, `defaultContext` and `skills`.
- `settings.json` accepts a `subagents` key as an alias for `pi-simple-agents`.

### Changed

- Subagents now run through the pi SDK (`runAgentViaSdk`) instead of child processes.
- Parallel tasks are capped at 4 at a time.
- the pi peer dependencies are dropped. `glob` and `zod` are now runtime dependencies.

### Removed

- Removed `parse-output.ts`.

## [0.2.2] - 2026-07-25

### Changed

- no TUI re-renders during subagent runs. A light "Running..." indicator shows instead.
- no incremental JSON parsing when nothing listens for progress.
- Partial results render empty. Content shows only on the final result.

## [0.2.1] - 2026-07-25

### Fixed

- TUI freeze on large tool output. Progress text is cut to 500 characters.

## [0.2.0] - 2026-07-25

### Changed

- stdout is parsed incrementally, only new lines.
- Progress updates are throttled to 100ms.
- Custom `renderResult` reuses `Text` to avoid render tree rebuilds.

## [0.1.2] - 2026-07-23

### Fixed

- add the `pi` manifest to `package.json` and move the extension to `extensions/`.

## [0.1.1] - 2026-07-23

### Changed

- Update README.md.

## [0.1.0] - 2026-07-23

### Added

- Initial npm release as `pi-simple-agents`.
- `subagent` tool with single and parallel modes.
- YAML frontmatter parsing and validation.
- Claude Code compatible agent format, plus pi-simple-agents extensions.
- Agent overrides from `settings.json`.
- Streaming progress for parallel execution.

[Unreleased]: https://github.com/piousp/pi-simple-agents/compare/v1.10.1...HEAD
[1.10.1]: https://github.com/piousp/pi-simple-agents/compare/v1.10.0...v1.10.1
[1.10.0]: https://github.com/piousp/pi-simple-agents/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/piousp/pi-simple-agents/compare/v1.8.0...v1.9.0
[1.8.0]: https://github.com/piousp/pi-simple-agents/compare/v1.7.1...v1.8.0
[1.7.1]: https://github.com/piousp/pi-simple-agents/compare/v1.7.0...v1.7.1
[1.7.0]: https://github.com/piousp/pi-simple-agents/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/piousp/pi-simple-agents/compare/v0.14.1...v1.6.0
