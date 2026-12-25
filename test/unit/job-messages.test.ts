import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildSubagentToolResult,
  buildSubagentAckResult,
  buildJobCompletionMessage,
  buildChildQuestionMessage,
  buildParentQuestionMessage,
  buildAnswerMessage,
  buildQuestionClosedMessage,
  SUBAGENT_QUESTION_CLOSED_MESSAGE_TYPE,
  SUBAGENT_ANSWER_MESSAGE_TYPE,
  SUBAGENT_RESULT_MESSAGE_TYPE,
  SUBAGENT_QUESTION_MESSAGE_TYPE,
} from "../../src/job-messages.ts";
import type { JobSnapshot, SettledJob } from "../../src/background-jobs.ts";
import type { AgentRunResult } from "../../src/run.ts";
import type { InvocationOverride } from "../../src/overrides.ts";

function runningSnapshot(overrides: Partial<JobSnapshot> = {}): JobSnapshot {
  return {
    id: "S1003",
    runId: "call-1",
    startedAt: 1000,
    task: { agent: "scout", task: "Find all fetch() calls in src/" },
    progress: { agent: "scout", runningTools: [], history: [], done: false },
    state: { status: "running" },
    ...overrides,
  };
}

function settledOf(snapshot: JobSnapshot, state: SettledJob["state"]): SettledJob {
  return { ...snapshot, state };
}

// --- buildSubagentToolResult (moved from extensions/index.ts, same contract) ---

test("buildSubagentToolResult: assembles runId, run, and usage for a success", () => {
  const result: AgentRunResult = {
    agent: "scout", task: "a", durationMs: 5, status: "success", finalText: "done",
    sessionFile: "/sessions/parent/call-1/run-0/session.jsonl",
    usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.1, isSubscription: false, context: undefined },
  };

  const toolResult = buildSubagentToolResult(result, "call-1");

  assert.equal(toolResult.details.runId, "call-1");
  assert.equal(toolResult.details.run, result);
  assert.deepEqual(toolResult.usage, {
    input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 },
  });
  assert.equal(toolResult.isError, false);
});

test("buildSubagentToolResult: a run without usage yields undefined aggregate usage", () => {
  const result: AgentRunResult = { agent: "scout", task: "a", durationMs: 5, status: "error", error: "boom" };
  const toolResult = buildSubagentToolResult(result, "call-2");
  assert.equal(toolResult.usage, undefined);
  assert.equal(toolResult.isError, true);
});

// --- ack result ---

test("buildSubagentAckResult: text names the job id, the agent/task (truncated first line), and the do-not-poll sentence", () => {
  const job = runningSnapshot();
  const result = buildSubagentAckResult(job);

  assert.equal(result.content[0].type, "text");
  const text = result.content[0].text;
  assert.match(text, /\bS1003\b/);
  assert.match(text, /scout: Find all fetch\(\) calls in src\//);
  assert.match(text, /delivered automatically/);
  assert.match(text, /[Dd]o not call subagent again/);
  assert.match(text, /\/subagents cancel S1003/);
});

test("buildSubagentAckResult: truncates a long first line of the task", () => {
  const longTask = "x".repeat(200);
  const job = runningSnapshot({ task: { agent: "scout", task: longTask } });
  const result = buildSubagentAckResult(job);
  assert.ok(result.content[0].text.includes("\u2026"));
  assert.ok(!result.content[0].text.includes("x".repeat(200)));
});

test("buildSubagentAckResult: details is exactly {jobId, runId, task}, isError false, no usage key", () => {
  const job = runningSnapshot();
  const result = buildSubagentAckResult(job);
  assert.deepEqual(result.details, { jobId: "S1003", runId: "call-1", task: job.task });
  assert.equal(result.isError, false);
  assert.equal("usage" in result, false);
});

test("buildSubagentAckResult: a partial override rides in details.params with only the overridden keys; the ack text is unchanged", () => {
  const job = runningSnapshot();
  const result = buildSubagentAckResult(job, { model: "anthropic/claude-opus-4-8", maxTurns: 5 });

  // The ternary in the builder gives details a two-member union type, so the
  // test reads it through the documented disk shape (the type the
  // host/persisted session sees).
  const details = result.details as { jobId: string; runId: string; task: JobSnapshot["task"]; params?: InvocationOverride };

  // Key present (not undefined), carrying ONLY the overridden fields — the
  // caller passes invocationOverrideOf(params), which drops absent keys.
  assert.deepEqual(details.params, { model: "anthropic/claude-opus-4-8", maxTurns: 5 });
  assert.equal(details.params && "tools" in details.params, false);

  // The params ride in details only: the ack TEXT stays byte-identical.
  const bare = buildSubagentAckResult(job);
  assert.deepEqual(result.content, bare.content);
});

test("buildSubagentAckResult: no overrides means the params key is ABSENT, not undefined-valued", () => {
  const job = runningSnapshot();
  const result = buildSubagentAckResult(job, {}); // invocationOverrideOf of a call with no overrides

  // Exact-shape pin: a present-but-undefined key would surprise consumers
  // that deepEqual the details (the persisted JSON would also differ).
  assert.equal("params" in (result.details as { params?: unknown }), false);
  assert.deepEqual(result.details, { jobId: "S1003", runId: "call-1", task: job.task });
});

// --- completion message ---

test("buildJobCompletionMessage: completed header + formatRunResult body", () => {
  const snapshot = runningSnapshot({ task: { agent: "scout", task: "a" } });
  const result: AgentRunResult = { agent: "scout", task: "a", durationMs: 1, status: "success", finalText: "done" };
  const job = settledOf(snapshot, { status: "completed", settledAt: 2000, result });

  const { message, options } = buildJobCompletionMessage(job);

  assert.equal(message.customType, SUBAGENT_RESULT_MESSAGE_TYPE);
  assert.equal(message.display, true);
  assert.match(message.content, /S1003/);
  assert.match(message.content, /completed/);
  assert.doesNotMatch(message.content, /\(\d+ tasks?\)/);
  assert.match(message.content, /done/);
  assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
});

test("buildJobCompletionMessage: completed details carries the run and aggregate usage", () => {
  const snapshot = runningSnapshot({ task: { agent: "scout", task: "a" } });
  const result: AgentRunResult = {
    agent: "scout", task: "a", durationMs: 1, status: "success", finalText: "done",
    sessionFile: "/s/f", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.01, isSubscription: false, context: undefined },
  };
  const job = settledOf(snapshot, { status: "completed", settledAt: 2000, result });

  const { message } = buildJobCompletionMessage(job);
  assert.equal(message.details.jobId, "S1003");
  assert.equal(message.details.runId, "call-1");
  assert.equal(message.details.status, "completed");
  assert.deepEqual(message.details.run, result);
  assert.deepEqual(message.details.usage, {
    input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 },
  });
  assert.equal(message.details.isError, false);
});

test("buildJobCompletionMessage: cancelled header names the user, triggerTurn is false", () => {
  const snapshot = runningSnapshot({ task: { agent: "scout", task: "a" } });
  const result: AgentRunResult = { agent: "scout", task: "a", durationMs: 1, status: "error", error: "run was aborted" };
  const job = settledOf(snapshot, { status: "cancelled", settledAt: 2000, result, reason: "user" });

  const { message, options } = buildJobCompletionMessage(job);
  assert.match(message.content, /cancelled by the user/);
  assert.deepEqual(options, { triggerTurn: false });
});

test("buildJobCompletionMessage: a system-cancelled job (shutdown/headless safety net) wording differs from a user cancel", () => {
  const snapshot = runningSnapshot({ task: { agent: "scout", task: "a" } });
  const result: AgentRunResult = { agent: "scout", task: "a", durationMs: 1, status: "error", error: "run was aborted" };
  const job = settledOf(snapshot, { status: "cancelled", settledAt: 2000, result, reason: "system" });

  const { message, options } = buildJobCompletionMessage(job);
  assert.doesNotMatch(message.content, /cancelled by the user/);
  assert.match(message.content, /session ending/);
  assert.deepEqual(options, { triggerTurn: false });
});

test("buildJobCompletionMessage: failed (run-level error) carries the run, isError true", () => {
  const snapshot = runningSnapshot({ task: { agent: "scout", task: "a" } });
  const result: AgentRunResult = { agent: "scout", task: "a", durationMs: 1, status: "error", error: "boom" };
  const job = settledOf(snapshot, { status: "failed", settledAt: 2000, result });

  const { message, options } = buildJobCompletionMessage(job);
  assert.match(message.content, /finished \u2014 failed/);
  assert.match(message.content, /Agent "scout" failed: boom/);
  assert.equal(message.details.status, "failed");
  assert.equal(message.details.isError, true);
  assert.deepEqual((message.details as { run: AgentRunResult }).run, result);
  assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
});

// --- child question message ---

// T6: the closure notice names which question closed and why — the three
// reasons are worded apart, so the reader knows whether the job is gone or the
// session that asked is.
test("buildQuestionClosedMessage: names why the question ended, per reason", () => {
  const pending = { id: "Q1001", question: "may I deploy now?", askedAt: 1500, direction: "from-child" as const };
  const job = runningSnapshot({ callback: { asked: 1, answered: 0, settled: [{ id: "Q1001", outcome: "closed" }] } });

  const settledMsg = buildQuestionClosedMessage(job, pending, "job-settled");
  assert.equal(settledMsg.message.customType, SUBAGENT_QUESTION_CLOSED_MESSAGE_TYPE);
  assert.equal(settledMsg.message.customType, "subagent-question-closed");
  assert.equal(settledMsg.message.display, true);
  assert.match(settledMsg.message.content, /Q1001/);
  assert.match(settledMsg.message.content, /the job settled/);
  assert.deepEqual(settledMsg.message.details, {
    jobId: "S1003",
    runId: "call-1",
    task: job.task,
    question: "may I deploy now?",
    questionId: "Q1001",
    direction: "from-child",
    reason: "job-settled",
  });
  assert.deepEqual(settledMsg.options, { triggerTurn: true, deliverAs: "followUp" });

  const cancelledMsg = buildQuestionClosedMessage(job, pending, "job-cancelled");
  assert.match(cancelledMsg.message.content, /Q1001/);
  assert.match(cancelledMsg.message.content, /the job was cancelled/);
  assert.equal(cancelledMsg.message.details.reason, "job-cancelled");

  const endedMsg = buildQuestionClosedMessage(job, pending, "session-ended");
  assert.match(endedMsg.message.content, /Q1001/);
  assert.match(endedMsg.message.content, /session/);
  assert.equal(endedMsg.message.details.reason, "session-ended");
});

// T38: when the session that asked the question is the one that ended, nobody
// is left to answer it: the notice names the launching session and leaves the
// decision with the asker's own judgement.
test("buildQuestionClosedMessage: a question its launching session left open tells the asker to decide on its own", () => {
  const pending = { id: "Q1004", question: "may I drop the table?", askedAt: 1_500, direction: "from-child" as const };
  const job = runningSnapshot({ callback: { asked: 1, answered: 0, settled: [{ id: "Q1004", outcome: "cancelled" }] } });

  const { message } = buildQuestionClosedMessage(job, pending, "session-ended");

  assert.match(
    message.content,
    /launching session/,
    `the notice must name whose session ended: ${JSON.stringify(message.content)}`,
  );
  assert.match(message.content, /decide with what you have/, "the asker is left to decide with what it has");
  assert.match(message.content, /Q1004/);
  assert.equal(message.details.reason, "session-ended");
  assert.equal(message.details.direction, "from-child");
});

// T5: the answer message carries the answer verbatim, and its details say
// which question it answers and which way that question travelled.
test("buildAnswerMessage: quotes the answer verbatim for both directions", () => {
  const fromChild = { id: "Q1001", question: "which file?", askedAt: 1500, direction: "from-child" as const };
  const toChild = { id: "Q1002", question: "which schema?", askedAt: 1500, direction: "to-child" as const };
  const job = runningSnapshot({ callback: { asked: 1, answered: 0, pending: [fromChild, toChild] } });

  const childAnswer = buildAnswerMessage(job, fromChild, "use A\nand keep the header");
  assert.equal(childAnswer.message.customType, SUBAGENT_ANSWER_MESSAGE_TYPE);
  assert.equal(childAnswer.message.customType, "subagent-answer");
  assert.equal(childAnswer.message.display, true);
  assert.ok(
    childAnswer.message.content.includes("use A\nand keep the header"),
    `the answer must be quoted verbatim: ${JSON.stringify(childAnswer.message.content)}`,
  );
  assert.deepEqual(childAnswer.message.details, {
    jobId: "S1003",
    runId: "call-1",
    task: job.task,
    question: "which file?",
    questionId: "Q1001",
    direction: "from-child",
    answer: "use A\nand keep the header",
  });
  assert.deepEqual(childAnswer.options, { triggerTurn: true, deliverAs: "followUp" });

  const parentAnswer = buildAnswerMessage(job, toChild, "the v2 schema");
  assert.equal(parentAnswer.message.customType, "subagent-answer");
  assert.ok(parentAnswer.message.content.includes("the v2 schema"));
  assert.deepEqual(parentAnswer.message.details, {
    jobId: "S1003",
    runId: "call-1",
    task: job.task,
    question: "which schema?",
    questionId: "Q1002",
    direction: "to-child",
    answer: "the v2 schema",
  });
  assert.deepEqual(parentAnswer.options, { triggerTurn: true, deliverAs: "followUp" });
});

// T4: the same message in the other direction: a child is told its caller asks
// it something, which question it is, and how to answer it.
test("buildParentQuestionMessage: tells the child its caller asks, with the question id and the answer hint", () => {
  const pending = { id: "Q1002", question: "which schema should I use?", askedAt: 1500, direction: "to-child" as const };
  const job = runningSnapshot({ callback: { asked: 0, answered: 0, pending: [pending] } });

  const { message, options } = buildParentQuestionMessage(job, pending);

  assert.equal(message.customType, SUBAGENT_QUESTION_MESSAGE_TYPE);
  assert.equal(message.customType, "subagent-question");
  assert.equal(message.display, true);
  // The child reads who asks: its own caller, not another child of the job.
  assert.match(message.content, /caller/i);
  assert.match(message.content, /S1003/);
  // The question whole, in a paragraph of its own.
  assert.ok(
    message.content.split("\n\n").includes("which schema should I use?"),
    `the question must be its own paragraph: ${JSON.stringify(message.content)}`,
  );
  // The hint names the question id the answer has to carry.
  assert.match(message.content, /subagent_callback/);
  assert.match(message.content, /action "answer", id Q1002/);
  assert.deepEqual(message.details, {
    jobId: "S1003",
    runId: "call-1",
    task: job.task,
    question: "which schema should I use?",
    questionId: "Q1002",
    direction: "to-child",
  });
  assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
});

// T3: the coordinator learns which child is waiting, what it asked, and which
// question id to answer — the message's own details carry the question's id and
// direction, and the delivery options are the wake-up pair the completion
// message uses.
test("buildChildQuestionMessage: carries the question id and direction and the subagent_callback answer hint", () => {
  const pending = { id: "Q1001", question: "may I deploy now?", askedAt: 1500, direction: "from-child" as const };
  const job = runningSnapshot({ callback: { asked: 1, answered: 0, pending: [pending] } });

  const { message, options } = buildChildQuestionMessage(job, pending);

  assert.equal(message.customType, SUBAGENT_QUESTION_MESSAGE_TYPE);
  assert.equal(message.customType, "subagent-question");
  assert.equal(message.display, true);
  // Header identifies the job and the agent: the coordinator may have several
  // children running, and only this pair says which one is blocked.
  assert.match(message.content, /subagent job S1003 \(scout\) is waiting for an answer:/i);
  // The question is quoted whole, in a paragraph of its own.
  assert.ok(
    message.content.split("\n\n").includes("may I deploy now?"),
    `the question must be its own paragraph: ${JSON.stringify(message.content)}`,
  );
  // The actionable line names the tool, the action and this question's id:
  // several questions of one job can be open at a time, and the id is what
  // tells them apart.
  assert.match(message.content, /subagent_callback/);
  assert.match(message.content, /action "answer", id Q1001/);
  // Leaving the question alone stays legitimate: it closes with the job.
  assert.match(message.content, /closes when the job settles or is cancelled/);

  // The identity of THAT question travels with the message: its id and the
  // direction it travels, taken from the pending question itself.
  assert.deepEqual(message.details, {
    jobId: "S1003",
    runId: "call-1",
    task: job.task,
    question: "may I deploy now?",
    questionId: "Q1001",
    direction: "from-child",
  });
  assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
});

test("buildJobCompletionMessage: errored (infrastructure) header carries the exception, no run", () => {
  const snapshot = runningSnapshot({ task: { agent: "scout", task: "a" } });
  const job = settledOf(snapshot, { status: "errored", settledAt: 2000, error: "boom" });

  const { message, options } = buildJobCompletionMessage(job);
  assert.match(message.content, /errored: boom/);
  assert.equal(message.details.status, "errored");
  assert.equal(message.details.isError, true);
  assert.equal("run" in message.details, false);
  assert.equal("usage" in message.details, false);
  assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
});

// T7: only the questions the child asked its caller are counted. A job whose
// own caller asked it something (an open to-child question) has asked its
// caller nothing, so neither the line nor the key appears.
test("buildJobCompletionMessage: counts only the child's questions and omits the line when it asked none", () => {
  const result: AgentRunResult = { agent: "scout", task: "a", durationMs: 1, status: "success", finalText: "done" };
  const toChild = { id: "Q1001", question: "which schema?", askedAt: 1500, direction: "to-child" as const };
  const job = runningSnapshot({
    task: { agent: "scout", task: "a" },
    callback: { asked: 0, answered: 0, pending: [toChild] },
  });

  const { message } = buildJobCompletionMessage(settledOf(job, { status: "completed", settledAt: 2_000, result }));

  assert.doesNotMatch(message.content, /Questions to its caller/);
  assert.equal("questions" in message.details, false);
});

// T42: a job that asked its caller questions reports them back when it settles,
// so the coordinator learns how many were asked and how many it answered — in
// the text it reads, and in the details anything rendering the message later
// has to work from. Jobs that never asked carry neither.
test("buildJobCompletionMessage: a job that asked questions reports the counters in content and details, one that asked none carries neither", () => {
  const result: AgentRunResult = { agent: "scout", task: "a", durationMs: 1, status: "success", finalText: "done" };
  const failure: AgentRunResult = { agent: "scout", task: "a", durationMs: 1, status: "error", error: "boom" };
  const task = { agent: "scout", task: "a" };
  const asked = runningSnapshot({ task, callback: { asked: 1, answered: 1 } });

  // Completed: the line is its own paragraph, after the run's own output.
  const completed = buildJobCompletionMessage(settledOf(asked, { status: "completed", settledAt: 2_000, result }));
  assert.match(completed.message.content, /^Questions to its caller: 1 asked, 1 answered\.$/m);
  assert.deepEqual(completed.message.details.questions, { asked: 1, answered: 1 });

  // Failed: the run failed, the counters still describe what it asked.
  const failed = buildJobCompletionMessage(settledOf(asked, { status: "failed", settledAt: 2_000, result: failure }));
  assert.match(failed.message.content, /^Questions to its caller: 1 asked, 1 answered\.$/m);
  assert.deepEqual(failed.message.details.questions, { asked: 1, answered: 1 });

  // Cancelled: a question cancelled with the job is not an answer, so the
  // counters keep the gap the user has to see (2 asked, 0 answered).
  const cancelledJob = runningSnapshot({ task, callback: { asked: 2, answered: 0 } });
  const cancelled = buildJobCompletionMessage(settledOf(cancelledJob, { status: "cancelled", settledAt: 2_000, result: failure, reason: "user" }));
  assert.match(cancelled.message.content, /^Questions to its caller: 2 asked, 0 answered\.$/m);
  assert.deepEqual(cancelled.message.details.questions, { asked: 2, answered: 0 });

  // Errored: no run result exists, the counters are all that is left to report.
  const erroredJob = runningSnapshot({ task, callback: { asked: 3, answered: 2 } });
  const errored = buildJobCompletionMessage(settledOf(erroredJob, { status: "errored", settledAt: 2_000, error: "boom" }));
  assert.match(errored.message.content, /^Questions to its caller: 3 asked, 2 answered\.$/m);
  assert.deepEqual(errored.message.details.questions, { asked: 3, answered: 2 });

  // Never asked (no callback at all): no line, and the key is ABSENT — the same
  // presence rule the rest of this file follows.
  const silent = buildJobCompletionMessage(settledOf(runningSnapshot({ task }), { status: "completed", settledAt: 2_000, result }));
  assert.doesNotMatch(silent.message.content, /Questions to its caller/);
  assert.equal("questions" in silent.message.details, false);
});
