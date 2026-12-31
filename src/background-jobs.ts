import { createProgressTracker, initialTaskProgress, type ProgressTracker, type TaskProgress } from "./progress.ts";
import { buildAnswerMessage, buildParentQuestionMessage } from "./job-messages.ts";
import { createTranscriptSink, type TranscriptSink, type TranscriptState } from "./transcript.ts";
import { toErrorMessage, WARN_PREFIX } from "./warn.ts";
import type { AgentRunResult } from "./run.ts";

export interface JobTask {
  readonly agent: string;
  readonly task: string;
  /** The model ref ("provider/modelId") the launched run will use, recorded at
      launch for the job views (/subagents list|status, the jobs widget, the
      peek header): the call's own model override, else the agent's configured
      model, else the parent session's model — the child really does inherit it
      when neither names one. Absent when none of the three is known (SDK
      consumers, contexts without a model): the views omit the segment rather
      than inventing a placeholder. Informational only — the run resolves its
      own model at src/run.ts's resolveModel regardless. */
  readonly model?: string;
}

/** Who asked for a cancellation: "user" (a specific `/subagents cancel <id>`) or "system" (cancelAll \u2014 shutdown, or the headless safety nets in extensions/index.ts). Carried from "cancelling" through to "cancelled" so the completion message can word it accurately (see src/job-messages.ts). */
export type CancelReason = "user" | "system";

// Settled-state semantics (1.2.0 remap, deliberate 1.2.0 behavior change):
// - `failed` = the run itself settled with an error result (timeout, maxTurns,
//   unresolvable model, ...) — the errored result is retained (with its usage:
//   the tokens were spent); error text lives in result.error.
// - `errored` = the job's promise rejected (infrastructure/unexpected) — no
//   result exists, only the exception message.
export type JobState =
  | { readonly status: "running" }
  | { readonly status: "cancelling"; readonly reason: CancelReason }
  | { readonly status: "completed"; readonly settledAt: number; readonly result: AgentRunResult }
  | { readonly status: "cancelled"; readonly settledAt: number; readonly result: AgentRunResult; readonly reason: CancelReason }
  | { readonly status: "failed"; readonly settledAt: number; readonly result: AgentRunResult }
  | { readonly status: "errored"; readonly settledAt: number; readonly error: string };

/** Which way a question travels: "from-child" (the job's child asked its
    caller) or "to-child" (the caller asked the job's child). */
export type QuestionDirection = "from-child" | "to-child";

/** Why a question closed without an answer: the job settled, the job was
    cancelled, or the session that owned the question ended. */
export type QuestionCloseReason = "job-settled" | "job-cancelled" | "session-ended";

/** One question a job is waiting on, as its snapshot reports it: the id the
    registry minted for it, the text, the stamp the registry gave it when it was
    asked, and the direction it travels. The id is the identity every answer and
    every recorded ending is matched against. */
export interface JobQuestionPending {
  readonly id: string;
  readonly question: string;
  readonly askedAt: number;
  readonly direction: QuestionDirection;
}

/** A job's callback block (JobSnapshot.callback): the lifetime question
    counters, the questions open right now, and the outcome of every question
    already closed. The one declaration of the shape — every view that reads the
    block narrows this one instead of redeclaring it. */
export interface JobCallback {
  readonly asked: number;
  readonly answered: number;
  readonly pending?: readonly JobQuestionPending[];
  /** The outcome of every question already closed, each identified by the id
      the registry minted for it. The lifetime counters above cannot say which
      question got what, so a renderer reading only them repaints a question
      that died unanswered with the verdict of an earlier one; this list is the
      per-question answer. Its key is omitted while no question has closed, the
      same presence rule as the rest of the block. */
  readonly settled?: readonly SettledQuestion[];
}

export interface JobSnapshot {
  readonly id: string;
  readonly runId: string;
  readonly startedAt: number;
  readonly task: JobTask;
  readonly progress: TaskProgress;
  readonly state: JobState;
  /** The file the run's child session is expected to persist at, as derived
      at launch (see expectedChildSessionFile, src/subagent-session.ts). Absent
      when the caller's own session is memory-only: that means scroll-back
      from the in-memory transcript alone, never an error. Copied only when
      the launch supplied one, so a job without a file keeps the snapshot's
      pre-existing shape. */
  readonly sessionFile?: string;
  /** Questions this job's callback channel opened: how many were asked, how
      many were answered (a question that closed without an answer is not an
      answer), and the ones still waiting. Absent until the first question — the
      same presence rule as sessionFile — and `pending` is absent unless a
      question is open right now. */
  readonly callback?: JobCallback;
}

export type SettledJob = JobSnapshot & { readonly state: Extract<JobState, { settledAt: number }> };

/** How one already-closed question ended, keyed by its id: answered with a
    message, cancelled (the job was cancelled or settled under it), or closed
    (nobody answered it and it was withdrawn). Every closed question ends up in
    exactly one of these, and only here. */
export interface SettledQuestion {
  readonly id: string;
  readonly outcome: "answered" | "cancelled" | "closed";
}

// How one answer attempt went: the question took the answer, no question of
// this session carried the id, or the question is already closed and the
// outcome the record holds for it is what the caller has to be told.
export type ChannelAnswerResult =
  | { readonly kind: "answered"; readonly questionId: string }
  | { readonly kind: "unknown-question"; readonly questionId: string }
  | { readonly kind: "closed"; readonly questionId: string; readonly outcome: SettledQuestion["outcome"] };

// How one question an asker waited on ended: answered with the answer text, or
// closed without one under the outcome the record kept for it.
export type ChannelAskOutcome =
  | { readonly kind: "answered"; readonly questionId: string; readonly answer: string }
  | { readonly kind: "closed"; readonly questionId: string; readonly outcome: SettledQuestion["outcome"] };

// Per-job channel a run asks and answers through. The child asks through it and
// the question id comes back at once; the child answers a question its caller
// asked it by id.
export interface CallbackChannel {
  ask(question: string): string;
  /** Opens a question and holds the call open until it is answered or closed. */
  askAndWait(question: string): Promise<ChannelAskOutcome>;
  answer(questionId: string, answer: string): ChannelAnswerResult;
}

export type JobRun = (io: { signal: AbortSignal; tracker: ProgressTracker; transcript: TranscriptSink; live: LiveSessionSink; callback: CallbackChannel }) => Promise<AgentRunResult>;

export interface JobRegistryDeps {
  now: () => number;
  onSettled: (job: SettledJob) => void;
  onChange: (jobs: readonly JobSnapshot[]) => void;
  /** Notification that a job opened a question, fired synchronously with the
      snapshot already carrying it (JobSnapshot.callback.pending), so the caller
      can put the question in front of whoever answers it. */
  onQuestion?: (job: JobSnapshot, pending: JobQuestionPending) => void;
  /** Notification that a question this session's caller asked a job's child was
      answered by that child, fired with the answer verbatim so the asker's
      session can be told. */
  onAnswer?: (job: JobSnapshot, pending: JobQuestionPending, answer: string) => void;
  /** Notification that a question this session asked a job's child closed
      without an answer, with the reason it closed under. A question the job's
      child asked has its asker in the child's session, which this registry
      cannot reach: it fires nothing, and that asker learns of the closure
      from the error a late answer gets. */
  onQuestionClosed?: (job: JobSnapshot, pending: JobQuestionPending, reason: QuestionCloseReason) => void;
  maxRecent?: number;
  /** Mints each job's id. The production wiring passes the process-wide hub's
      mintJobId (src/job-tree.ts), which is what keeps ids unique when a child
      session, with a registry of its own, also launches jobs; the tests pass a
      fresh hub's so their ids stay deterministic instead of following the
      process. Required: a registry has no id source of its own. */
  mintJobId: () => string;
  /** Mints each question's id, from the same hub's own counter and for the same
      reason as mintJobId: one id space over the process. Optional: a registry
      given none mints from a counter of this module's own. */
  mintQuestionId?: () => string;
}

export type CancelResult =
  | { readonly kind: "cancelling"; readonly job: JobSnapshot }
  | { readonly kind: "not-running"; readonly job: JobSnapshot }
  | { readonly kind: "not-found"; readonly id: string };

// The subset of a live SDK session the registry needs to inject a message
// into a running job (handed over by run.ts's onSessionReady). A structural
// type on purpose — no SDK import — so unit-test fakes stay trivial. The
// "queued" (the model will receive it) vs "handled" (an extension consumed
// it) disposition is the SDK's own return value, surfaced verbatim.
export interface LiveSessionApi {
  steer(message: string): Promise<"queued" | "handled">;
  followUp(message: string): Promise<"queued" | "handled">;
  /** Delivers a package custom message (a question, an answer, a closure
      notice) into the session's conversation, with the delivery options the
      message builder chose. */
  sendCustomMessage(
    message: { customType: string; content: string; display: boolean; details?: unknown },
    options?: { triggerTurn?: boolean; deliverAs?: "steer" | "followUp" },
  ): Promise<void>;
}

// Per-job live-session sink, built in start() and handed to the run io. `set`
// is guarded on the job still being active so a callback landing after the
// job settled can never resurrect a handle against a dead session;
// finalizeSettle nulls the record's field too (belt-and-braces).
export interface LiveSessionSink {
  set(api: LiveSessionApi): void;
  clear(): void;
}

// Which message-injection verb the user asked for: "steer" (interrupt the
// model mid-run; delivered after the current turn's tool calls finish, before
// the next model call) or "followUp" (queued; processed once the run's own
// work is done — which also extends the run: the job settles only after the
// follow-up is processed).
export type InjectKind = "steer" | "followUp";

export type InjectResult =
  | { readonly kind: "not-found"; readonly id: string }
  | { readonly kind: "not-running"; readonly job: JobSnapshot }
  | { readonly kind: "cancelling"; readonly job: JobSnapshot }
  | { readonly kind: "not-live"; readonly job: JobSnapshot }
  | { readonly kind: "failed"; readonly job: JobSnapshot; readonly error: string }
  | { readonly kind: "injected"; readonly job: JobSnapshot; readonly disposition: "queued" | "handled" };

export type AnswerQuestionResult =
  | { readonly kind: "answered"; readonly job: JobSnapshot; readonly questionId: string }
  | { readonly kind: "unknown-question"; readonly questionId: string }
  | { readonly kind: "closed"; readonly job: JobSnapshot; readonly questionId: string; readonly outcome: SettledQuestion["outcome"] }
  | { readonly kind: "failed"; readonly job: JobSnapshot; readonly questionId: string; readonly error: string };

// How one ask of a direct child went: the question opened on the child and
// delivered into its live session, or the guard it stopped at.
export type AskChildResult =
  | { readonly kind: "asked"; readonly job: JobSnapshot; readonly question: JobQuestionPending }
  | { readonly kind: "not-found"; readonly jobId: string }
  | { readonly kind: "not-running"; readonly job: JobSnapshot }
  | { readonly kind: "cancelling"; readonly job: JobSnapshot }
  | { readonly kind: "not-live"; readonly job: JobSnapshot }
  | { readonly kind: "failed"; readonly job: JobSnapshot; readonly error: string };

export interface JobRegistry {
  start(input: { runId: string; task: JobTask; run: JobRun; sessionFile?: string }): JobSnapshot;
  /** Snapshot of the job with the given id, or undefined when unknown (also for ids pruned by maxRecent). */
  get(id: string): JobSnapshot | undefined;
  /** Transcript snapshot of the job with the given id, or undefined when unknown (also for ids pruned by maxRecent) — same semantics as `get`. */
  getTranscript(id: string): TranscriptState | undefined;
  cancel(id: string): CancelResult;
  /** Answers a question a job's child asked, by the id the registry minted
      for it: the answer is delivered into the child's live session. */
  answerQuestion(questionId: string, answer: string): Promise<AnswerQuestionResult>;
  /** Asks a direct child job a question, by its job id: the question is
      delivered into the child's live session and its id comes back at once. */
  askChild(jobId: string, question: string): Promise<AskChildResult>;
  /** Injects a steering message into a running job's live session (see InjectResult for the guard chain). */
  steer(id: string, message: string): Promise<InjectResult>;
  /** Queues a follow-up message into a running job's live session — the job settles only after it is processed. */
  followUp(id: string, message: string): Promise<InjectResult>;
  cancelAll(): void;
  shutdown(): void;
  list(): readonly JobSnapshot[];
  hasRunning(): boolean;
  whenIdle(): Promise<void>;
  /** Drops every settled job (running/cancelling ones are untouched). Returns the count removed. */
  clearFinished(): number;
}

const MAX_RECENT_JOBS = 50;

export function isSettled(state: JobState): state is Extract<JobState, { settledAt: number }> {
  return "settledAt" in state;
}

export function isActive(state: JobState): boolean {
  return !isSettled(state);
}

// The question a job is waiting on, as the record holds it. The snapshot half
// of it is JobQuestionPending, and the id is its whole identity: an answer, a
// cancel or a close is matched against that id, never against a position.
type PendingQuestion = JobQuestionPending;

interface JobRecord {
  id: string;
  runId: string;
  startedAt: number;
  task: JobTask;
  progress: TaskProgress;
  state: JobState;
  controller: AbortController;
  transcript: TranscriptSink;
  // The expected child session file of this job's run (JobSnapshot.sessionFile).
  sessionFile?: string;
  // Live session handle, non-null exactly between the run's onSessionReady
  // (right before the prompt) and its onSessionGone (top of the teardown)
  // callbacks; steer/followUp inject through it (see inject below).
  live: LiveSessionApi | null;
  // Callback questions this job asked (JobSnapshot.callback): the two counters
  // are lifetime totals, `pending` holds the questions still unanswered, and
  // `settled` is the per-question record of those already closed.
  asked: number;
  answered: number;
  pending: PendingQuestion[];
  settled: SettledQuestion[];
}

function toPendingSnapshot(pending: JobQuestionPending): JobQuestionPending {
  return { id: pending.id, question: pending.question, askedAt: pending.askedAt, direction: pending.direction };
}

function toSnapshot(record: JobRecord): JobSnapshot {
  const snapshot: JobSnapshot = {
    id: record.id,
    runId: record.runId,
    startedAt: record.startedAt,
    task: record.task,
    progress: record.progress,
    state: record.state,
  };
  // Key present only when the launch knew a file: a memory-only job's snapshot
  // keeps exactly its previous shape (no `sessionFile: undefined`).
  const withSessionFile = record.sessionFile === undefined
    ? snapshot
    : { ...snapshot, sessionFile: record.sessionFile };
  // The callback block follows the same presence rule: a job that never had a
  // question of either direction keeps the shape it had before the field
  // existed.
  if (record.asked === 0 && record.pending.length === 0 && record.settled.length === 0) return withSessionFile;
  const callback: NonNullable<JobSnapshot["callback"]> = {
    asked: record.asked,
    answered: record.answered,
    ...(record.settled.length > 0 ? { settled: [...record.settled] } : {}),
    ...(record.pending.length > 0 ? { pending: record.pending.map(toPendingSnapshot) } : {}),
  };
  return { ...withSessionFile, callback };
}

function warn(message: string): void {
  console.warn(`${WARN_PREFIX}${message}`);
}

// The question id source of a registry given none: a counter of this module's
// own, in the "Q" space job-tree.ts's hub mints from.
let nextDefaultQuestionNumber = 1001;

function defaultMintQuestionId(): string {
  const questionId = `Q${nextDefaultQuestionNumber}`;
  nextDefaultQuestionNumber += 1;
  return questionId;
}

/**
 * In-memory registry of background subagent jobs: launches `run` detached
 * from the caller, tracks the run's progress, and settles each job into a
 * terminal `JobState` without ever rejecting `start()` itself. No
 * persistence — a process restart orphans whatever is in flight.
 */
export function createJobRegistry(deps: JobRegistryDeps): JobRegistry {
  const maxRecent = deps.maxRecent ?? MAX_RECENT_JOBS;
  const mintQuestionId = deps.mintQuestionId ?? defaultMintQuestionId;
  const jobs = new Map<string, JobRecord>();
  // The resolver of every question whose asker is blocked on its answer, by
  // the id of the question it waits on.
  const waitingAsks = new Map<string, (outcome: ChannelAskOutcome) => void>();
  let closed = false;
  let idleWaiters: Array<() => void> = [];

  function hasRunning(): boolean {
    for (const record of jobs.values()) {
      if (isActive(record.state)) return true;
    }
    return false;
  }

  function list(): readonly JobSnapshot[] {
    return [...jobs.values()].reverse().map(toSnapshot);
  }

  function emitChange(): void {
    if (closed) return;
    try {
      deps.onChange(list());
    } catch (err) {
      warn(`onChange handler threw: ${toErrorMessage(err)}`);
    }
  }

  function releaseIdleWaitersIfDone(): void {
    if (hasRunning()) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function finishedIds(newestFirst: boolean): string[] {
    const ids = [...jobs.values()].filter((r) => isSettled(r.state)).map((r) => r.id);
    return newestFirst ? ids.reverse() : ids;
  }

  function pruneFinished(): void {
    for (const id of finishedIds(true).slice(maxRecent)) {
      jobs.delete(id);
    }
  }

  // Notification of an opened question: the snapshot already shows it, and a
  // throwing handler is contained here so it can neither break the job nor
  // fail the ask that fired it.
  function notifyQuestion(record: JobRecord, pending: PendingQuestion): void {
    if (deps.onQuestion === undefined) return;
    try {
      deps.onQuestion(toSnapshot(record), toPendingSnapshot(pending));
    } catch (err) {
      warn(`onQuestion handler threw: ${toErrorMessage(err)}`);
    }
  }

  // Same containment as notifyQuestion: a throwing handler can neither break
  // the job nor fail the answer that fired it.
  function notifyAnswer(record: JobRecord, pending: PendingQuestion, answer: string): void {
    if (deps.onAnswer === undefined) return;
    try {
      deps.onAnswer(toSnapshot(record), toPendingSnapshot(pending), answer);
    } catch (err) {
      warn(`onAnswer handler threw: ${toErrorMessage(err)}`);
    }
  }

  // Same containment as notifyQuestion: a throwing handler can neither break
  // the job nor fail the transition that closed the question.
  function notifyQuestionClosed(record: JobRecord, pending: PendingQuestion, reason: QuestionCloseReason): void {
    if (deps.onQuestionClosed === undefined) return;
    if (pending.direction !== "to-child" || reason === "session-ended") return;
    try {
      deps.onQuestionClosed(toSnapshot(record), toPendingSnapshot(pending), reason);
    } catch (err) {
      warn(`onQuestionClosed handler threw: ${toErrorMessage(err)}`);
    }
  }

  // Closes a job's open question under its own outcome and drops it from the
  // record: a second close or a late answer arriving afterwards finds nothing
  // to do. No onChange here — the caller's own transition emits once.
  function settleQuestion(record: JobRecord, pending: PendingQuestion, outcome: SettledQuestion["outcome"]): void {
    const index = record.pending.indexOf(pending);
    if (index === -1) return;
    record.pending.splice(index, 1);
    // Recorded under the id of the question being closed: a consumer reading
    // the snapshot that explains the ending already finds it here. Only an
    // answer moves the lifetime counter, and only one to a question the job's
    // child asked: a cancel and a close are not answers, and the counters
    // report the child's own questions.
    record.settled.push({ id: pending.id, outcome });
    if (outcome === "answered" && pending.direction === "from-child") record.answered += 1;
  }

  // Undoes an answered record: drops its settled entry, decrements `answered`
  // when the question is the child's, and reopens the question at its old
  // position while its job still runs. A job that settled or was cancelled
  // while the answer was being delivered reopens nothing: the question keeps
  // the ending that transition gave it, and nobody is left to answer it.
  function reopenQuestion(record: JobRecord, pending: PendingQuestion, at: number): void {
    const index = record.settled.findIndex((entry) => entry.id === pending.id && entry.outcome === "answered");
    if (index === -1) return;
    record.settled.splice(index, 1);
    if (pending.direction === "from-child") record.answered -= 1;
    if (record.state.status === "running") {
      record.pending.splice(at, 0, pending);
      return;
    }
    const cancelled = record.state.status === "cancelling" || record.state.status === "cancelled";
    record.settled.push({ id: pending.id, outcome: cancelled ? "cancelled" : "closed" });
  }

  // Drops a question from the record's open list and any ending already
  // recorded for its id: a delivery that failed leaves the record as if the
  // question had never opened, even when a settle landed in that window.
  function withdrawQuestion(record: JobRecord, pending: PendingQuestion): void {
    const index = record.pending.indexOf(pending);
    if (index !== -1) record.pending.splice(index, 1);
    const settledIndex = record.settled.findIndex((entry) => entry.id === pending.id);
    if (settledIndex !== -1) record.settled.splice(settledIndex, 1);
  }

  // Every open question of a job that is going away, closed in one pass under
  // the outcome and the reason that job's own transition gives them. Each
  // closure is announced: an answer is not what closed these.
  function settleOpenQuestions(record: JobRecord, outcome: SettledQuestion["outcome"], reason: QuestionCloseReason): void {
    for (const pending of [...record.pending]) {
      settleQuestion(record, pending, outcome);
      resolveWaitingAsk(pending.id, { kind: "closed", questionId: pending.id, outcome });
      notifyQuestionClosed(record, pending, reason);
    }
  }

  function finalizeSettle(record: JobRecord, state: Extract<JobState, { settledAt: number }>): void {
    record.state = state;
    // Belt-and-braces: the run's own onSessionGone (run.ts's finally) already
    // clears the sink before this runs, but a stale sink callback must never
    // resurrect the handle against a settled job either (the sink's `set` is
    // guarded on isActive for the same reason).
    record.live = null;
    // Same belt-and-braces for an open question: a job that settles still
    // waiting on an answer would leave nothing behind to explain its ending.
    settleOpenQuestions(record, "closed", "job-settled");
    // `whenIdle()` waiters must be released on every settle, closed or not —
    // only the onSettled/onChange *notifications* are suppressed post-shutdown
    // (emitChange already no-ops internally when closed). A whenIdle() caller
    // (e.g. the settle barrier, mid-wait during a shutdown) must still resolve
    // once the job it's waiting on actually finishes.
    if (!closed) {
      const settledJob: SettledJob = { ...toSnapshot(record), state };
      try {
        deps.onSettled(settledJob);
      } catch (err) {
        warn(`onSettled handler threw: ${toErrorMessage(err)}`);
      }
      pruneFinished();
    }
    emitChange();
    releaseIdleWaitersIfDone();
  }

  // Puts a question on the record's open list under a fresh id.
  function openQuestion(record: JobRecord, question: string, direction: QuestionDirection): PendingQuestion {
    const pending: PendingQuestion = {
      id: mintQuestionId(),
      question,
      askedAt: deps.now(),
      direction,
    };
    record.pending.push(pending);
    return pending;
  }

  // Opens a child's question on the record: the id is minted, the counters and
  // the open list move, and the waiter — when the asker is blocked — is
  // registered before anything is announced.
  function openChildQuestion(
    record: JobRecord,
    question: string,
    waiter?: (outcome: ChannelAskOutcome) => void,
  ): PendingQuestion {
    const pending = openQuestion(record, question, "from-child");
    record.asked += 1;
    if (waiter !== undefined) waitingAsks.set(pending.id, waiter);
    emitChange();
    notifyQuestion(record, pending);
    return pending;
  }

  function resolveWaitingAsk(questionId: string, outcome: ChannelAskOutcome): void {
    const waiter = waitingAsks.get(questionId);
    if (waiter === undefined) return;
    waitingAsks.delete(questionId);
    waiter(outcome);
  }

  // Per-job callback channel the run io hands to the tool injected into the
  // child: the child asks through it and answers the caller's question by id.
  function createCallbackChannel(record: JobRecord): CallbackChannel {
    return {
      ask: (question) => openChildQuestion(record, question).id,
      askAndWait: (question) =>
        new Promise<ChannelAskOutcome>((resolve) => {
          openChildQuestion(record, question, resolve);
        }),
      answer: (questionId, answer) => {
        // The channel answers what this session's caller asked the job's child:
        // a question the child asked its caller is the other direction, and it
        // stays unknown here rather than being answered from beneath its asker.
        const pending = record.pending.find((open) => open.id === questionId && open.direction === "to-child");
        if (pending !== undefined) {
          settleQuestion(record, pending, "answered");
          emitChange();
          notifyAnswer(record, pending, answer);
          return { kind: "answered", questionId };
        }
        const settled = record.settled.find((entry) => entry.id === questionId);
        if (settled !== undefined) return { kind: "closed", questionId, outcome: settled.outcome };
        return { kind: "unknown-question", questionId };
      },
    };
  }

  function start(input: { runId: string; task: JobTask; run: JobRun; sessionFile?: string }): JobSnapshot {
    // The id is minted by the process hub wired into deps.mintJobId; its own
    // counter keeps them unique across a parent and its child sessions.
    const id = deps.mintJobId();
    const controller = new AbortController();
    // Append-only transcript of the run's raw session events (see
    // src/transcript.ts); append-only means feeding it never emits onChange,
    // so the live widget feed is unaffected.
    const record: JobRecord = {
      id,
      runId: input.runId,
      startedAt: deps.now(),
      task: input.task,
      progress: initialTaskProgress(input.task.agent),
      state: { status: "running" },
      controller,
      transcript: createTranscriptSink(),
      sessionFile: input.sessionFile,
      live: null,
      asked: 0,
      answered: 0,
      pending: [],
      settled: [],
    };
    jobs.set(id, record);
    // Announce the birth: every live view repaints on a change, and a run that
    // takes a while to emit its first progress event (model resolution, the
    // first turn) — or never emits one — would otherwise stay invisible until
    // it settles, which is already too late to show anything.
    emitChange();

    // Per-job live-session sink: the run's onSessionReady/onSessionGone
    // callbacks (wired through runSingleTask/runAgentViaSdk in
    // extensions/index.ts) land here; steer/followUp inject through the
    // stored handle. `set` is guarded on the job still being active so a
    // callback racing past a settle can never resurrect a handle against a
    // dead session.
    const live: LiveSessionSink = {
      set: (api) => { if (isActive(record.state)) record.live = api; },
      clear: () => { record.live = null; },
    };

    const callback = createCallbackChannel(record);

    const tracker = createProgressTracker(input.task.agent, (progress) => {
      record.progress = progress;
      emitChange();
    });

    // Scheduled on a later microtask so start() always returns before `run`
    // begins — a synchronous throw inside `run` is caught here too.
    Promise.resolve()
      .then(() => input.run({ signal: controller.signal, tracker, transcript: record.transcript, live, callback }))
      .then(
        (result) => {
          if (record.state.status === "cancelling") {
            finalizeSettle(record, { status: "cancelled", settledAt: deps.now(), result, reason: record.state.reason });
          } else {
            finalizeSettle(
              record,
              result.status === "error"
                ? { status: "failed", settledAt: deps.now(), result }
                : { status: "completed", settledAt: deps.now(), result },
            );
          }
        },
        (err) => {
          finalizeSettle(record, { status: "errored", settledAt: deps.now(), error: toErrorMessage(err) });
        },
      );

    return toSnapshot(record);
  }

  function cancel(id: string): CancelResult {
    const record = jobs.get(id);
    if (!record) return { kind: "not-found", id };
    if (!isActive(record.state)) return { kind: "not-running", job: toSnapshot(record) };
    if (record.state.status === "running") {
      record.state = { status: "cancelling", reason: "user" };
      record.controller.abort();
      // The question dies with the run: closing it under this job's own
      // outcome leaves nothing open on a job nobody can answer any more.
      settleOpenQuestions(record, "cancelled", "job-cancelled");
      emitChange();
    }
    return { kind: "cancelling", job: toSnapshot(record) };
  }

  // Shared body of steer/followUp. Guard order mirrors cancel(): unknown id,
  // then settled (nothing running to message), then cancelling (the abort is
  // already in flight), then running-but-no-live-session (the pre-prompt
  // startup window, or the teardown window after the prompt resolved but before
  // the run's promise settled — onSessionGone fires before dispose, so a message
  // racing that window lands here, never on a disposing session). Only then is
  // the live session's own method called; its rejection (e.g. steering an
  // already-aborting session) surfaces as "failed" instead of throwing at the
  // caller. An open question is untouched either way: answering one is the
  // subagent_callback tool's job, by the question's id.
  async function inject(id: string, which: InjectKind, message: string): Promise<InjectResult> {
    const record = jobs.get(id);
    if (!record) return { kind: "not-found", id };
    if (!isActive(record.state)) return { kind: "not-running", job: toSnapshot(record) };
    if (record.state.status === "cancelling") return { kind: "cancelling", job: toSnapshot(record) };
    const api = record.live;
    if (!api) return { kind: "not-live", job: toSnapshot(record) };
    try {
      const disposition = which === "steer" ? await api.steer(message) : await api.followUp(message);
      return { kind: "injected", job: toSnapshot(record), disposition };
    } catch (err) {
      return { kind: "failed", job: toSnapshot(record), error: toErrorMessage(err) };
    }
  }

  function steer(id: string, message: string): Promise<InjectResult> {
    return inject(id, "steer", message);
  }

  function followUp(id: string, message: string): Promise<InjectResult> {
    return inject(id, "followUp", message);
  }

  // Answers a question one of this registry's jobs opened, by the id the
  // registry minted for it: the id is the whole lookup, so a question of any
  // job of this session is reached without naming the job, and a question of
  // another session is simply unknown here. Only a question the job's child
  // asked is answered here: this session's own questions are the child's to
  // answer, through its channel. The question is recorded answered before the
  // answer is delivered into the child's live session, and a delivery that
  // rejects reopens it to be answered again.
  async function answerQuestion(questionId: string, answer: string): Promise<AnswerQuestionResult> {
    for (const record of jobs.values()) {
      const pending = record.pending.find((open) => open.id === questionId && open.direction === "from-child");
      if (pending === undefined) continue;
      const job = toSnapshot(record);
      if (waitingAsks.has(questionId)) {
        settleQuestion(record, pending, "answered");
        emitChange();
        resolveWaitingAsk(questionId, { kind: "answered", questionId, answer });
        return { kind: "answered", job: toSnapshot(record), questionId };
      }
      const api = record.live;
      if (!api) {
        return { kind: "failed", job, questionId, error: "the job has no live session to deliver the answer to." };
      }
      const { message, options } = buildAnswerMessage(job, pending, answer);
      const at = record.pending.indexOf(pending);
      settleQuestion(record, pending, "answered");
      emitChange();
      try {
        await api.sendCustomMessage(message, options);
      } catch (err) {
        reopenQuestion(record, pending, at);
        emitChange();
        return { kind: "failed", job: toSnapshot(record), questionId, error: toErrorMessage(err) };
      }
      return { kind: "answered", job: toSnapshot(record), questionId };
    }
    // An id this registry minted and already closed: the answer arrived too
    // late, and the outcome the record kept for that id is why.
    for (const record of jobs.values()) {
      const settled = record.settled.find((entry) => entry.id === questionId);
      if (settled === undefined) continue;
      return { kind: "closed", job: toSnapshot(record), questionId, outcome: settled.outcome };
    }
    return { kind: "unknown-question", questionId };
  }

  // Asks a direct child job a question: the guards mirror inject()'s, the
  // question is recorded on the job before its message is delivered into the
  // child's live session, and a delivery that rejects withdraws it again.
  async function askChild(jobId: string, question: string): Promise<AskChildResult> {
    const record = jobs.get(jobId);
    if (!record) return { kind: "not-found", jobId };
    if (!isActive(record.state)) return { kind: "not-running", job: toSnapshot(record) };
    if (record.state.status === "cancelling") return { kind: "cancelling", job: toSnapshot(record) };
    const api = record.live;
    if (!api) return { kind: "not-live", job: toSnapshot(record) };
    const pending = openQuestion(record, question, "to-child");
    emitChange();
    try {
      const { message, options } = buildParentQuestionMessage(toSnapshot(record), pending);
      await api.sendCustomMessage(message, options);
    } catch (err) {
      withdrawQuestion(record, pending);
      emitChange();
      return { kind: "failed", job: toSnapshot(record), error: toErrorMessage(err) };
    }
    return { kind: "asked", job: toSnapshot(record), question: pending };
  }

  // `closeReason` is the reason the closure notices of the questions this pass
  // releases carry.
  function cancelAll(closeReason: QuestionCloseReason = "job-cancelled"): void {
    // Only a running->cancelling transition is a real change; re-processing a
    // job that's already cancelling (e.g. shutdown() called twice, or the
    // settle barrier's abort path firing after a user cancel) must not emit a
    // redundant onChange.
    let changed = false;
    for (const record of jobs.values()) {
      if (record.state.status === "running") {
        record.state = { status: "cancelling", reason: "system" };
        record.controller.abort();
        changed = true;
      }
      // An open question is a change of its own: nobody is going to answer it
      // now, so it is released as cancelled even on an already-cancelling job
      // (its channel may have asked after the transition).
      if (record.pending.length > 0) {
        settleOpenQuestions(record, "cancelled", closeReason);
        changed = true;
      }
    }
    if (changed) emitChange();
  }

  function shutdown(): void {
    cancelAll("session-ended");
    closed = true;
  }

  function clearFinished(): number {
    const settled = finishedIds(false);
    for (const id of settled) jobs.delete(id);
    if (settled.length > 0) emitChange();
    return settled.length;
  }

  function whenIdle(): Promise<void> {
    if (!hasRunning()) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.push(resolve));
  }

  function get(id: string): JobSnapshot | undefined {
    const record = jobs.get(id);
    return record ? toSnapshot(record) : undefined;
  }

  function getTranscript(id: string): TranscriptState | undefined {
    const record = jobs.get(id);
    return record ? record.transcript.snapshot() : undefined;
  }

  return { start, get, getTranscript, cancel, answerQuestion, askChild, steer, followUp, cancelAll, shutdown, list, hasRunning, whenIdle, clearFinished };
}

/**
 * Delays a no-UI session's settle (`agent_before_settle`) until every
 * background job finishes, so a headless run (`pi -p`, `--mode json`, or a
 * nested child session) never tears down before its subagent results can be
 * delivered. A no-op when the session has a UI — the widget/command surface
 * lets the user track jobs that outlive the current turn there instead.
 */
export function createSettleBarrier(
  jobs: Pick<JobRegistry, "hasRunning" | "whenIdle" | "cancelAll">,
): (event: unknown, ctx: { hasUI: boolean; signal: AbortSignal | undefined }) => Promise<void> {
  return async (_event, ctx) => {
    if (ctx.hasUI) return;
    if (!jobs.hasRunning()) return;

    const signal = ctx.signal;
    if (!signal) {
      await jobs.whenIdle();
      return;
    }

    await new Promise<void>((resolve) => {
      // Calling resolve() or removing an already-removed listener twice is
      // harmless, so no "already finished" guard is needed here.
      const finish = (): void => {
        // Drop the listener once whenIdle wins the race, so a later abort of
        // this same signal (e.g. a shutdown right after the jobs finished)
        // doesn't still call cancelAll() against jobs that already settled.
        signal.removeEventListener("abort", onAbort);
        resolve();
      };
      const onAbort = (): void => {
        jobs.cancelAll();
        finish();
      };
      jobs.whenIdle().then(finish);

      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    });
  };
}
