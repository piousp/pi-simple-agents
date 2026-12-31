### Child callbacks: the question channel (`subagent_callback`)

A session and the subagents it launches ask each other questions through one tool,
`subagent_callback`, in both directions: a child asks its launcher (`from-child`), and a session asks
one of its direct child jobs (`to-child`). Since 1.10.1 the `from-child` ask waits for the answer
inside that same call by default — the tool result is the answer verbatim, so a child with nothing
else pending no longer ends its turn before its caller answers. A `to-child` ask and a `wait: false`
child ask keep the non-blocking path: the question id comes back at once and the answer arrives
later as a message. Five pieces carry it: `src/callback-tool.ts` (the tool), `resolveChildTools`
plus `ChildToolExtras` in `src/extension-binding.ts` (the extras verdict, next to the tool names and
patterns it reads), `CallbackChannel`, the `waitingAsks` map and the `JobRecord.pending` list in
`src/background-jobs.ts` (the state and the plumbing), the question/answer/closure message builders
in `src/job-messages.ts`, and the `onQuestion`/`onAnswer`/`onQuestionClosed` wiring in
`extensions/index.ts` (the injected copy's edge is built in `src/task-runner.ts`'s `launcherEdgeOf`).

**The `wait` contract, as types.** `wait` is an optional boolean on the tool schema, valid only on
an `ask` with no `to`. `validateCallbackParams` resolves the raw call into a target union so the
meaningless combination is unrepresentable after validation: the caller arm carries the resolved
`wait` (default `true`), the child arm carries only the job id (never a `wait`), and `answer` has
neither. Passing `wait` together with `to`, passing `wait` on `answer`, or passing a non-boolean
`wait` is a validation error that reaches no edge.

```ts
// src/background-jobs.ts
export type ChannelAskOutcome =
  | { readonly kind: "answered"; readonly questionId: string; readonly answer: string }
  | { readonly kind: "closed"; readonly questionId: string; readonly outcome: SettledQuestion["outcome"] };

export interface CallbackChannel {
  ask(question: string): string;                                 // unchanged
  askAndWait(question: string): Promise<ChannelAskOutcome>;      // new
  answer(questionId: string, answer: string): ChannelAnswerResult; // unchanged
}
```

```ts
// src/callback-tool.ts
export const SubagentCallbackParams: TypeObject; // gains wait: Type.Optional(Type.Boolean({ description }))

export type CallbackParams =
  | { readonly action: "ask"; readonly question: string; readonly target: { readonly kind: "child"; readonly jobId: string } }
  | { readonly action: "ask"; readonly question: string; readonly target: { readonly kind: "caller"; readonly wait: boolean } }
  | { readonly action: "answer"; readonly id: string; readonly answer: string };

export type LauncherAskOutcome =
  | { readonly kind: "answered"; readonly questionId: string; readonly answer: string }
  | { readonly kind: "closed"; readonly questionId: string; readonly error: string };

export function launcherAskOutcomeOfChannel(result: ChannelAskOutcome): LauncherAskOutcome;

export interface LauncherQuestionEdge {
  ask(question: string): string;
  askAndWait(question: string): Promise<LauncherAskOutcome>;
  answer(questionId: string, answer: string): Promise<AnswerOutcome>;
}
```

The three validation errors, worded once in `validateCallbackParams`:

- `wait` with `to`: `'"wait" is only valid for an ask with no "to": a question put to a direct child job returns its id at once.'`
- `wait` on `answer`: `'"wait" is only valid for action "ask".'`
- non-boolean `wait`: `'"wait" must be true or false.'`

Tool results:

- blocking ask answered: `{ content: [{ type: "text", text: <answer verbatim> }], details: { questionId }, isError: undefined }`
- blocking ask closed: `errorToolResult(closedQuestionError(questionId, outcome))` — text `question Q1001 is closed: it closed without an answer.` (outcome `closed`) or `question Q1001 is closed: its job was cancelled before it was answered.` (outcome `cancelled`), `details: { error }`, `isError: true`
- `wait: false` ask: the existing `askedResult(questionId)` unchanged

**The waiter map lives in the registry, not in the tool.** `createJobRegistry` holds a
`waitingAsks: Map<string, (result: ChannelAskOutcome) => void>`, keyed by the question id, with the
resolver of every question whose asker is blocked. The tool holds no future at all. The reason is
who can end the wait: the answer arrives from `answerQuestion` (the `subagent_callback` `answer`
path), and the closure arrives from `cancel()`, `cancelAll()` and `finalizeSettle()` through
`settleOpenQuestions` — the four call sites that hold the record and never hold the tool. The map
is deliberately not on `JobRecord` and never reaches a snapshot: `toPendingSnapshot` keeps copying
only the four public fields (`id`, `question`, `askedAt`, `direction`), so no view or persisted
message shape changes for the wait.

**`ask` and `askAndWait` share one opener.** `CallbackChannel` keeps `ask(question): string`
exactly as it was for the non-blocking path and gains `askAndWait(question): Promise<ChannelAskOutcome>`.
Both go through one internal opener that mints the pending question (`mintQuestionId`), pushes it
onto `record.pending`, increments `asked`, and runs `emitChange()` then `notifyQuestion`. The
waiting flavour additionally registers its resolver in `waitingAsks` **before** those observers run,
so the parent is notified only once the future exists and an answer can never arrive before it is
registered. `askChild` and its guard chain stay untouched: a `to-child` ask always
returns its id at once.

**`answerQuestion` resolves a registered waiter before touching a live session.** The
`from-child` branch checks `waitingAsks` before the `record.live` guard: a waiting question is
settled as answered and its resolver is called with `{ kind: "answered", questionId, answer }`, and
nothing is written into the child's session — no `buildAnswerMessage` call, no `subagent-answer`
custom message. No live-session handle is needed either, which is what lets the answer reach a
blocked child whose session is sitting inside the pending tool call. A question with no registered
waiter (a `wait: false` child question) keeps the existing delivery: `buildAnswerMessage` through
`api.sendCustomMessage`, with `reopenQuestion` when the delivery rejects. `notifyAnswer` still fires
for a `to-child` answer, through the channel's `answer`. A blocking question's closure emits no
`subagent-question-closed`:
`notifyQuestionClosed` already emits only when `direction === "to-child"` (and never for
`session-ended`), so the `from-child` waiter learns of a closure from its own promise, with no
message added; the non-blocking question keeps the message delivery unchanged.

**A closure resolves the waiter, and a late answer gets the same wording.**
`settleOpenQuestions` resolves any registered waiter with `{ kind: "closed", questionId, outcome }`
while recording that outcome under the question id in `record.settled`. The tool turns a closed
outcome into `errorToolResult(closedQuestionError(questionId, outcome))` — the same one wording a
late `answer` gets back from the recorded outcome (`answerOutcomeOfChannel` /
`answerOutcomeOfRegistry`), so the blocked caller and the too-late answerer read the same reason.
The waiter is resolved once: a second close or a late answer finds the settled record and returns
the recorded outcome.

**The run deadline is the only bound on the wait.** No timer is added for the question and
`subagent_callback` gains no `timeoutMs` field of its own: the wait is bounded by the child run's
resolved `timeoutMs`, with the 24-hour ceiling (`MAX_TIMEOUT_MS`) that `resolveTimeoutMs` applies to
every run (a run that configures none is still bounded by the maximum). `runWithTimeoutAndAbort`'s
`onTimeout` settles the run through `settleOnce`; the job settles, `finalizeSettle` calls
`settleOpenQuestions(record, "closed", "job-settled")`, and the waiter resolves closed, so the
pending tool call returns the closure error before the run's own settlement unwinds. A job cancel
(`cancel`/`cancelAll`) or the owning session's end (`shutdown()` → `cancelAll("session-ended")`)
takes the same path with the outcome `cancelled`. The wait is deliberately not bound to the SDK's
per-tool-call `AbortSignal`: only the run deadline, a cancel and a session end end it.

**Design seam: whether a question's asker waits.** The choice is made once, in
`validateCallbackParams` (`src/callback-tool.ts`), the only place that sees the model's raw `wait`
and `to`; it travels to the registry through `CallbackChannel.ask` versus
`CallbackChannel.askAndWait` and stops at the `waitingAsks` map. `answerQuestion` reads the
registered waiter for the question id: with one, the answer resolves that future and writes no
message; without one, the existing `buildAnswerMessage` delivery runs. The second enabling point
for a question's ending is `settleOpenQuestions` resolving the waiter, and the injected tool's
`launcherAskOutcomeOfChannel` is the sibling of `answerOutcomeOfChannel` that turns a
`ChannelAskOutcome` into the tool edge's `LauncherAskOutcome` (carrying `closedQuestionError` on
the closed arm).

**Injection is a `customTools` closure, held by the launching process.** `runSingleTask` builds
`createSubagentCallbackTool(injectedCallbackHost(channel, () => childSession))` and passes it
through `RunAgentViaSdkOptions.customTools`, which `src/run.ts` forwards to `createAgentSession`.
`injectedCallbackHost` wraps the job's channel with `launcherEdgeOf` (`src/task-runner.ts`): `ask`
maps straight through, `askAndWait` maps the channel outcome through `launcherAskOutcomeOfChannel`,
and `answer` maps through `answerOutcomeOfChannel`; it also adds, lazily, the child session's own
downward edge (`childSessionEdgeOf`) so the injected copy can ask its own direct children as well.
The closure captures the channel of the job that launched that child, so the question crosses
processes only inside the tool call's own result — which is why the channel requires the child to
run in-process through the SDK. To be precise, `customTools` is `undefined` (never an empty array)
when the extras withhold the tool or when no channel exists: absence is what both the SDK option
and the allowlist merge read as "no extras".

**The allowlist merge and the SDK's order.** `resolveChildTools(agent, disallowChildCallback)` (in
`src/extension-binding.ts`)
returns `{ injectCallback, grantJobTool, extraToolNames }` and is resolved on the **effective**
agent, after `applyInvocationOverride`, so a per-call `tools` override decides the extras too:
`grantJobTool` follows `subagent` being effectively available (listed in `tools` or no list at all,
and not denied), and `injectCallback` follows the setting and `disallowedTools`. `src/run.ts`
builds `tools: agent.tools === undefined ? undefined : [...new Set([...agent.tools, ...extraToolNames])]`
and passes `excludeTools: agent.disallowedTools` — the SDK applies the allowlist first and excludes
after, so the merge can never re-add a tool `disallowedTools` denies, and `disallowedTools`
revokes an extra the merge just added. The merge stays `undefined` for an agent with no `tools`
list: it already sees the injected tools, and an `undefined` list is not the same thing to the SDK
as a list of names.

**No `reply` verb on `subagent_job`.** A third inject verb would need its own "is a question
pending" pre-check, its own guard wording, and its own row in every view and every document, while
meaning exactly what `steer` already means for a blocked run: put this text in front of it now.
Keeping the two injection verbs and leaving questions to `subagent_callback` also keeps the
no-question case byte-identical to what it was before the feature — the same two verbs, the same
SDK call, the same disposition — instead of splitting each verb into an answered/unanswered pair
the model has to choose between. `steer` and `followUp` never answer a question: an open question
stays open on the job's record — and, when its asker waits, in `waitingAsks` — until it is answered
through `subagent_callback` by its id, closed by `settleOpenQuestions`, or withdrawn with a
`to-child` delivery that failed.

**`onQuestion`, `onAnswer`, `onQuestionClosed` and throw containment.** The registry deps are
optional, and `notifyQuestion`, `notifyAnswer` and `notifyQuestionClosed` each wrap their call in
`try`/`catch` with `warn(...)`: they run synchronously inside `ask()`/`askAndWait()`,
`answerQuestion()` and the closing transition, which run inside the child's tool `execute` or a
cancel, so a throwing handler must neither fail the question nor leave the record without its
pending entry. The wiring's `deliverChildQuestion`, `deliverAnswer` and `deliverQuestionClosed`
deliberately have no `catch` of their own — the registry already contains the throw and warns with
its cause, and a second `catch` would only lose that reason. `notifyQuestion` is fired with the
snapshot already carrying the question, so the message names the job and the agent without a second
lookup, and it is delivered with `triggerTurn: true` and `deliverAs: "steer"`: a question nobody is
woken for would simply expire, and landing after the current tool calls is what lets a running
child read it mid-task. The closure notice follows the same rule, and for a question whose asker is
blocked inside its own `subagent_callback` wait, the `steer` delivery waits until that pending tool
call ends, exactly like any other steering message.

**A question is a `steer`, so a child blocked in its own wait defers its child's question.**
`deliverAs: "steer"` lands after the current tool calls finish and before the next model call, so a
subagent waiting inside its own `subagent_callback` `askAndWait` has not ended its turn and its
own direct child's question is delivered only once that wait resolves — after its caller answers
it, or after its run's deadline, a cancel or a session end closes it. Two consequences follow, both
deliberate. The nested question is never lost, because the message is queued rather than dropped
and the registry holds its future in `waitingAsks` meanwhile. Its `timeoutMs` keeps running
regardless, so a chain whose upper levels answer slowly lets the lower wait expire; the lower child
then takes the closure error and decides on its own, which is the same contract as any unanswered
question.

**The setting is read where the agent is resolved.** `readSettingsFile` materializes
`disallowChildCallback` as a boolean in every branch, so `SubagentSettings.disallowChildCallback`
is required and no consumer checks for `undefined`; `loadSettings` ORs the user and project values
(`user || project`), which makes `true` sticky across levels and lets project settings disable but
never re-enable. It travels through the same `settingsCache` as `agentOverrides`
(`CACHE_TTL_MS = 5_000` in `src/agents.ts`), and every launch path reads it from the same
`registry.load()` result that resolved the agent — `execute()` and `handleRelaunch` alike — so the
verdict and the agent can never disagree inside one call. A launch after the TTL expires re-reads
the file, which is the same reload rule every other setting follows.

**The question block derives its state on every paint.** The `subagent-question` message is persisted
into the transcript, so nothing stored in its `details` can change afterwards: the block's color is
resolved in `render()` from the live job registry instead. `src/render-question.ts` holds the two pure
pieces — `resolveQuestionStatus` (pending, answered, closed without an answer, cancelled) and
`questionStatusView` (background token plus title suffix) — and
`createRenderQuestionMessage(getJob)` in `src/render-question.ts` is the component that calls them,
with `(id) => jobs.get(id)` injected by the wiring (`extensions/index.ts`). Identity is the
question, not the job: the message's `questionId` is matched against the job's `callback.pending`
list and, once closed, its own entry in `callback.settled`, so a job that asks twice keeps each
message's own state; a message without `questionId` (one persisted by an earlier build) and a job
the registry no longer knows (pruned from the recent 50, or a restart) both render as pending,
which is what the transcript said when it was written. Two questions of the same job that are
already past and have no per-id record share the verdict derived from the lifetime counters,
because the snapshot keeps no per-question history beyond `settled`. There is no `invalidate` in
`MessageRenderOptions`, so the color follows the question at the next repaint of the transcript,
not at the instant of the answer; the `builtFor` guard keeps every paint in between from rebuilding
the box.
