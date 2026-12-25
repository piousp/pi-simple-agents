import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createRenderQuestionMessage,
  resolveQuestionStatus,
  questionStatusView,
  type QuestionDisplayStatus,
  type QuestionJobSource,
  type QuestionStatusView,
} from "../../src/render-question.ts";
import { initialTaskProgress } from "../../src/progress.ts";
import type { JobSnapshot, JobState } from "../../src/background-jobs.ts";
import { SUBAGENT_QUESTION_MESSAGE_TYPE, type SubagentQuestionMessageDetails } from "../../src/job-messages.ts";

// The state variants the resolver distinguishes, completed to the snapshot's
// own union: the resolver reads `status` alone, and the rest are the fields
// that union requires of each arm.
const RUNNING_STATE: JobState = { status: "running" };
const CANCELLING_STATE: JobState = { status: "cancelling", reason: "user" };
const CANCELLED_STATE: JobState = {
  status: "cancelled",
  settledAt: 2_000,
  reason: "user",
  result: { agent: "scout", task: "a", durationMs: 1, status: "success", finalText: "done" },
};

// The open question a fixture reports: the resolver reads its id alone, so the
// text is a stand-in.
function pendingById(id: string) {
  return { id, question: "may I deploy now?", askedAt: 1_500, direction: "from-child" as const };
}

// The snapshot of a job that asked twice and answered once: the second question
// (Q2) is the one still open.
function twoQuestionsOpen(): QuestionJobSource {
  return {
    state: RUNNING_STATE,
    callback: { asked: 2, answered: 1, pending: [pendingById("Q2")] },
  };
}

// The message the child's first question persisted carries the same identity
// shape as the one buildChildQuestionMessage writes: job id plus the id the
// registry minted for that question.
test("resolveQuestionStatus: the question the job still waits on is pending", () => {
  const status = resolveQuestionStatus({ jobId: "S1001", questionId: "Q2" }, twoQuestionsOpen());
  assert.equal(status, "pending");
});

test("resolveQuestionStatus: an earlier question of a job that did answer one is answered", () => {
  const status = resolveQuestionStatus({ jobId: "S1001", questionId: "Q1" }, twoQuestionsOpen());
  assert.equal(status, "answered");
});

test("resolveQuestionStatus: an earlier question of a job that answered none is closed", () => {
  const status = resolveQuestionStatus(
    { jobId: "S1001", questionId: "Q1" },
    { state: RUNNING_STATE, callback: { asked: 2, answered: 0, pending: [pendingById("Q2")] } },
  );
  assert.equal(status, "closed");
});

test("resolveQuestionStatus: a question of a cancelled job is cancelled", () => {
  const status = resolveQuestionStatus(
    { jobId: "S1001", questionId: "Q1" },
    { state: CANCELLED_STATE, callback: { asked: 1, answered: 0 } },
  );
  assert.equal(status, "cancelled");
});

test("resolveQuestionStatus: a question of a job being cancelled is cancelled", () => {
  const status = resolveQuestionStatus(
    { jobId: "S1001", questionId: "Q1" },
    { state: CANCELLING_STATE, callback: { asked: 1, answered: 0 } },
  );
  assert.equal(status, "cancelled");
});

test("resolveQuestionStatus: a question whose job left the registry is pending", () => {
  const status = resolveQuestionStatus({ jobId: "S1001", questionId: "Q2" }, undefined);
  assert.equal(status, "pending");
});

test("resolveQuestionStatus: a message with no question identity is pending", () => {
  const status = resolveQuestionStatus({ jobId: "S1001" }, twoQuestionsOpen());
  assert.equal(status, "pending");
});

test("resolveQuestionStatus: a message with no details is pending", () => {
  const status = resolveQuestionStatus(undefined, twoQuestionsOpen());
  assert.equal(status, "pending");
});

// R1: the case both reviewers reported. The job answered its first question and
// its second died unanswered; the lifetime totals still say one answer, so a
// resolver reading only them repaints the second question as answered. The
// record names that question's own ending, which is the one that counts.
test("resolveQuestionStatus: the question a job left unanswered stays closed, whatever the totals say", () => {
  const status = resolveQuestionStatus(
    { jobId: "S1001", questionId: "Q1" },
    {
      state: { status: "running" },
      callback: {
        asked: 2,
        answered: 1,
        settled: [
          { id: "Q1", outcome: "closed" },
          { id: "Q2", outcome: "answered" },
        ],
      },
    },
  );
  assert.equal(status, "closed");
});

// R2: the same job, the other ending. The job went on running after the cancel,
// so nothing in the totals or in `state` says cancelled — only the record of
// this question does.
test("resolveQuestionStatus: the question a cancel ended reads cancelled although the job answered another", () => {
  const status = resolveQuestionStatus(
    { jobId: "S1001", questionId: "Q2" },
    {
      state: { status: "running" },
      callback: {
        asked: 2,
        answered: 1,
        settled: [
          { id: "Q1", outcome: "answered" },
          { id: "Q2", outcome: "cancelled" },
        ],
      },
    },
  );
  assert.equal(status, "cancelled");
});

// R3: the old path, pinned explicitly. A snapshot with no entry for this very
// question — an older registry, or a record pruned while the counters survived —
// has only the totals to go on, and the verdict they produced must not change.
// The record next to it belongs to another question and must not be borrowed.
test("resolveQuestionStatus: with no record for this question the lifetime totals still decide", () => {
  const status = resolveQuestionStatus(
    { jobId: "S1001", questionId: "Q1" },
    {
      state: { status: "running" },
      callback: {
        asked: 2,
        answered: 1,
        settled: [{ id: "Q2", outcome: "closed" }],
      },
    },
  );
  assert.equal(status, "answered");
});

// T8: identity is the question's own id. The job holds one question open and
// another closed: each id is read on its own, so neither question borrows the
// other's ending.
test("resolveQuestionStatus: a question is pending while its own id is open and takes its own recorded ending, never another question's", () => {
  const snapshot: QuestionJobSource = {
    state: RUNNING_STATE,
    callback: {
      asked: 2,
      answered: 1,
      pending: [{ id: "Q1", question: "may I deploy now?", askedAt: 2_000, direction: "from-child" }],
      settled: [{ id: "Q2", outcome: "answered" }],
    },
  };

  assert.equal(resolveQuestionStatus({ jobId: "S1001", questionId: "Q1" }, snapshot), "pending");
  assert.equal(resolveQuestionStatus({ jobId: "S1001", questionId: "Q2" }, snapshot), "answered");
});

// One row per status of the closed set: the renderer picks a background and a
// suffix from this table and from nothing else.
const statusViews: ReadonlyArray<readonly [QuestionDisplayStatus, QuestionStatusView]> = [
  ["pending", { bgToken: "toolPendingBg", titleSuffix: "" }],
  ["answered", { bgToken: "toolSuccessBg", titleSuffix: " \u00b7 answered" }],
  ["closed", { bgToken: "toolErrorBg", titleSuffix: " \u00b7 no answer" }],
  ["cancelled", { bgToken: "toolErrorBg", titleSuffix: " \u00b7 cancelled" }],
];

test("questionStatusView: every display status maps to its own background and suffix", () => {
  for (const [status, expected] of statusViews) {
    assert.deepEqual(questionStatusView(status), expected, `status=${status}`);
  }
});

// The marker theme below is the one the block's own tests read: every token
// becomes a tag, so a test asserts both that a token was used and which text it
// painted. `bg` matters most — the block's state is the background, and Box
// applies it to every line it emits.
const markerTheme = {
  fg: (c: string, t: string) => `<${c}>${t}</${c}>`,
  bold: (t: string) => `<b>${t}</b>`,
  bg: (c: string, t: string) => `<bg:${c}>${t}</bg:${c}>`,
};

// Rendered wide deliberately: the marker tags above are ordinary text to the
// wrappers, so they count as visible width and a narrow viewport breaks the
// title mid-tag, splitting a status suffix away from the title it belongs to.
const RENDER_WIDTH = 400;

// A full snapshot, because the renderer's lookup is typed on the registry's own
// JobSnapshot (the registry hands out these, never the resolver's structural
// subset). Only `state` and `callback` reach the block; the rest is what the
// registry requires.
function jobOf(state: JobState, callback?: JobSnapshot["callback"]): JobSnapshot {
  return {
    id: "S1001",
    runId: "call-1",
    startedAt: 1000,
    task: { agent: "scout", task: "may I deploy now?" },
    progress: initialTaskProgress("scout"),
    state,
    ...(callback ? { callback } : {}),
  };
}

// The message buildChildQuestionMessage persists, with the identity fields the
// renderer resolves the status from.
function questionMessage(details: Partial<SubagentQuestionMessageDetails> = {}) {
  return {
    customType: SUBAGENT_QUESTION_MESSAGE_TYPE,
    content: "the raw content",
    display: true as const,
    details: {
      jobId: "S1001",
      runId: "call-1",
      task: { agent: "scout", task: "may I deploy now?" },
      question: "may I deploy now?",
      questionId: "Q1",
      ...details,
    },
  };
}

// Renders one question message through the shipped factory, with the job lookup
// the test supplies, and returns the component the transcript keeps across
// repaints. The lookup answers only for the message's own job, the way the
// registry does for a job it holds.
function renderQuestion(
  job: JobSnapshot | undefined,
  details: Partial<SubagentQuestionMessageDetails> = {},
): { render(width: number): string[]; invalidate(): void } {
  const renderer = createRenderQuestionMessage((id) => (job?.id === id ? job : undefined));
  const component = renderer(questionMessage(details) as any, { expanded: false, outputPad: 1 } as any, markerTheme as any);
  assert.ok(component, "the question message renderer must return a component");
  return component as any;
}

// T6: the block says how to answer with the shared answerHint, and prints none
// of the retired steer, followUp and timeout instruction.
test("createRenderQuestionMessage: the question block says how to answer with the shared answerHint and no longer prints the retired steer, followUp or timeout instruction", () => {
  const text = renderQuestion(undefined, { questionId: "Q1001" }).render(RENDER_WIDTH).join("\n");
  assert.match(text, /subagent scout asks/);
  assert.match(text, /\u00b7 job S1001/);
  assert.match(text, /may I deploy now\?/);
  assert.match(text, /Answer with the subagent_callback tool \u2014 action "answer", id Q1001\./);
  assert.match(text, /<bg:toolPendingBg>/);
  assert.doesNotMatch(text, /\u00b7 answered/);
  assert.doesNotMatch(text, /\u00b7 no answer/);
  assert.doesNotMatch(text, /steer|followUp|time out/);
});

// T7: a message persisted without a question id carries nothing to answer by,
// so its block prints no answer hint at all.
test("createRenderQuestionMessage: a question message persisted without a question id renders its block without an answer hint", () => {
  const text = renderQuestion(jobOf({ status: "running" }), { questionId: undefined as unknown as string })
    .render(RENDER_WIDTH)
    .join("\n");
  assert.match(text, /subagent scout asks/);
  assert.match(text, /\u00b7 job S1001/);
  assert.match(text, /may I deploy now\?/);
  assert.doesNotMatch(text, /subagent_callback/);
  assert.doesNotMatch(text, /steer|followUp|time out/);
});

// T13: once the answer reached the child, the block says so and moves to the
// success background — the answer is what the question was for.
test("createRenderQuestionMessage: an answered question renders on the success background with its suffix", () => {
  const job = jobOf({ status: "running" }, { asked: 1, answered: 1 });
  const text = renderQuestion(job, { questionId: "Q1" }).render(RENDER_WIDTH).join("\n");
  assert.match(text, /<bg:toolSuccessBg>/);
  assert.match(text, /\u00b7 answered/);
  assert.doesNotMatch(text, /<bg:toolPendingBg>/);
  assert.doesNotMatch(text, /\u00b7 no answer/);
});

// T14: the job moved on without an answer (the question timed out, or the run
// settled under it). The block must not keep looking open: it goes to the error
// background and says the question got no answer.
test("createRenderQuestionMessage: a question settled without an answer renders on the error background", () => {
  const job = jobOf({ status: "running" }, { asked: 2, answered: 0, pending: [pendingById("Q2")] });
  const text = renderQuestion(job, { questionId: "Q1" }).render(RENDER_WIDTH).join("\n");
  assert.match(text, /<bg:toolErrorBg>/);
  assert.match(text, /\u00b7 no answer/);
  assert.doesNotMatch(text, /<bg:toolPendingBg>/);
  assert.doesNotMatch(text, /\u00b7 answered/);
});

// T15: the job was cancelled, so the question died with it. A cancellation is
// not an answer, and the block has to say which of the two failure shapes this
// one is — the same error background, its own suffix.
test("createRenderQuestionMessage: a question its cancelled job left open renders as cancelled", () => {
  const job = jobOf({
    status: "cancelled",
    settledAt: 2000,
    reason: "user",
    result: { agent: "scout", task: "may I deploy now?", durationMs: 1, status: "error", error: "run was aborted" },
  }, { asked: 1, answered: 0 });
  const text = renderQuestion(job, { questionId: "Q1" }).render(RENDER_WIDTH).join("\n");
  assert.match(text, /<bg:toolErrorBg>/);
  assert.match(text, /\u00b7 cancelled/);
  assert.doesNotMatch(text, /\u00b7 no answer/);
  assert.doesNotMatch(text, /<bg:toolSuccessBg>/);
});

// T16: the persisted message cannot carry the state (`details` is frozen at ask
// time), and the host rebuilds a component only on its own schedule, so one
// component instance outlives the answer. It therefore re-reads the registry on
// every paint: the same instance moves from pending to answered on its second
// render, without the renderer being called again.
test("createRenderQuestionMessage: one component re-resolves the status on each paint", () => {
  const pending = jobOf({ status: "running" }, { asked: 1, answered: 0, pending: [pendingById("Q1")] });
  const answered = jobOf({ status: "running" }, { asked: 1, answered: 1 });
  let lookups = 0;
  const renderer = createRenderQuestionMessage(() => (lookups++ === 0 ? pending : answered));
  const component = renderer(questionMessage() as any, { expanded: false, outputPad: 1 } as any, markerTheme as any) as any;

  const first = component.render(RENDER_WIDTH).join("\n");
  assert.match(first, /<bg:toolPendingBg>/);
  assert.doesNotMatch(first, /\u00b7 answered/);

  const second = component.render(RENDER_WIDTH).join("\n");
  assert.match(second, /<bg:toolSuccessBg>/);
  assert.match(second, /\u00b7 answered/);
  assert.doesNotMatch(second, /<bg:toolPendingBg>/);
});
