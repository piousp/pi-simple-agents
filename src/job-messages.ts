import { formatRunResult } from "./format-results.ts";
import { firstLine, truncate } from "./text-utils.ts";
import { toAggregatedUsage, type AggregatedUsage } from "./usage.ts";
import type { AgentRunResult } from "./run.ts";
import type { JobCallback, JobQuestionPending, JobSnapshot, JobTask, QuestionCloseReason, QuestionDirection, SettledJob } from "./background-jobs.ts";
import type { InvocationOverride } from "./overrides.ts";

// Pure assembly of a settled job's result shape — runId/run/usage,
// unit-testable without a real model session. The package's published entry
// point (extensions/index.ts) re-exports this for existing external call
// sites; buildJobCompletionMessage below does not use it (it needs only a
// subset of this shape, see the comment there).
export function buildSubagentToolResult(result: AgentRunResult, runId: string) {
  const formatted = formatRunResult(result);
  return {
    content: [{ type: "text" as const, text: formatted.text }],
    details: { runId, run: result },
    usage: toAggregatedUsage(result.usage),
    isError: formatted.isError,
  };
}

function describeTaskLine(t: { agent: string; task: string }): string {
  return `- ${t.agent}: ${truncate(firstLine(t.task))}`;
}

// Immediate tool result: a launch acknowledgment, not the subagent's own
// output. The model is told explicitly not to poll — the real result
// arrives later as a `subagent-result` message (see buildJobCompletionMessage).
//
// `params` (the tool call's REQUESTED invocation override, passed as
// invocationOverrideOf(params) by the caller — {} when nothing was
// overridden) rides in details so /subagents retry|continue can relaunch
// faithfully. Only the requested values are persisted, deliberately: the
// effective resolution materializes inside the run (after this ack is
// returned), so it can never reach here — fidelity is preserved because a
// relaunch re-enters the same runSingleTask → applyInvocationOverride
// pipeline a first launch does. The key is omitted entirely when nothing
// was overridden (JSON.stringify elision is the existing precedent), so
// legacy consumers see exactly the pre-params shape.
export function buildSubagentAckResult(job: JobSnapshot, params?: InvocationOverride) {
  const lines = [
    `Started background subagent job ${job.id}:`,
    describeTaskLine(job.task),
    `The result will be delivered automatically to this conversation as a message when the job finishes. Do not call subagent again to poll or wait for it. The user can cancel it with /subagents cancel ${job.id}.`,
  ];
  const hasParams = params !== undefined && Object.keys(params).length > 0;
  return {
    content: [{ type: "text" as const, text: lines.join("\n") }],
    details: hasParams
      ? { jobId: job.id, runId: job.runId, task: job.task, params }
      : { jobId: job.id, runId: job.runId, task: job.task },
    isError: false,
  };
}

export const SUBAGENT_RESULT_MESSAGE_TYPE = "subagent-result";

interface SubagentJobMessageDetailsBase {
  jobId: string;
  runId: string;
  task: JobTask;
  isError: boolean;
  /** The job's callback question counters, for a job that asked at least one.
      Absent — not present-but-undefined — when it asked none, the same
      presence rule as params in buildSubagentAckResult. */
  questions?: Pick<JobCallback, "asked" | "answered">;
}

// Status-keyed discriminated union over SettledJob["state"]["status"]:
// completed/cancelled jobs carry the settled run and its aggregated usage;
// failed jobs carry neither (there is no run result to show). Type-only
// tightening — the persisted message shape is unchanged (JSON.stringify
// elides undefined values either way).
export type SubagentJobMessageDetails =
  | (SubagentJobMessageDetailsBase & {
      status: "completed" | "cancelled";
      run: AgentRunResult;
      usage?: AggregatedUsage;
    })
  | (SubagentJobMessageDetailsBase & {
      // failed = run-level error; the errored run result is carried so the
      // consumption footer keeps working (tokens were spent).
      status: "failed";
      run: AgentRunResult;
      usage?: AggregatedUsage;
      isError: true;
    })
  | (SubagentJobMessageDetailsBase & { status: "errored"; isError: true });

export interface SubagentJobMessage {
  customType: typeof SUBAGENT_RESULT_MESSAGE_TYPE;
  content: string;
  display: true;
  details: SubagentJobMessageDetails;
}

export type SubagentJobDeliveryOptions = { triggerTurn: true; deliverAs: "followUp" } | { triggerTurn: false };

function buildCompletionHeader(job: SettledJob): string {
  switch (job.state.status) {
    case "completed":
      return `Background subagent job ${job.id} finished \u2014 completed`;
    case "cancelled": {
      const by = job.state.reason === "user" ? "cancelled by the user" : "cancelled (session ending)";
      return `Background subagent job ${job.id} finished \u2014 ${by}`;
    }
    case "failed":
      // The formatted run result in the body already carries the error text;
      // the header just labels the settlement.
      return `Background subagent job ${job.id} finished \u2014 failed`;
    case "errored":
      return `Background subagent job ${job.id} finished \u2014 errored: ${job.state.error}`;
  }
}

// Delivery options depend only on job.state.status — cancellation is user
// intent, so it's informational only (`triggerTurn: false`); completed, failed
// (run-level error) and errored (infrastructure crash) all wake the model as a
// follow-up.
const DELIVERY_OPTIONS_BY_STATUS: Record<SettledJob["state"]["status"], SubagentJobDeliveryOptions> = {
  completed: { triggerTurn: true, deliverAs: "followUp" },
  cancelled: { triggerTurn: false },
  failed: { triggerTurn: true, deliverAs: "followUp" },
  errored: { triggerTurn: true, deliverAs: "followUp" },
};

// The job's question history, as the completion message reports it: the two
// lifetime counters of JobSnapshot.callback, which the registry only populates
// once a job has asked something. Undefined keeps the key out of details
// entirely, so a job that never asked is byte-identical to the pre-callback
// message.
function askedQuestions(job: SettledJob): Pick<JobCallback, "asked" | "answered"> | undefined {
  const callback = job.callback;
  if (callback === undefined || callback.asked === 0) return undefined;
  return { asked: callback.asked, answered: callback.answered };
}

// Builds the message injected back into the conversation when a background
// job settles (via pi.sendMessage), plus the delivery options above. Does
// not go through buildSubagentToolResult: that function's full tool-result
// shape (content/details/usage/isError) would be built only to be taken
// apart again for the subset of fields this message actually needs.
export function buildJobCompletionMessage(job: SettledJob): { message: SubagentJobMessage; options: SubagentJobDeliveryOptions } {
  const header = buildCompletionHeader(job);
  // Copied, not the shared table entry itself — options goes to
  // pi.sendMessage, which belongs to the host; each call gets its own object.
  const options: SubagentJobDeliveryOptions = { ...DELIVERY_OPTIONS_BY_STATUS[job.state.status] };

  let content = header;
  let details: SubagentJobMessageDetails;

  if (job.state.status === "errored") {
    details = {
      jobId: job.id, runId: job.runId, status: "errored", task: job.task, isError: true,
    };
  } else if (job.state.status === "failed") {
    const result = job.state.result;
    const formatted = formatRunResult(result);
    content = `${header}\n\n${formatted.text}`;
    details = {
      jobId: job.id,
      runId: job.runId,
      status: "failed",
      task: job.task,
      run: result,
      usage: toAggregatedUsage(result.usage),
      isError: true,
    };
  } else {
    const result = job.state.result;
    const formatted = formatRunResult(result);
    content = `${header}\n\n${formatted.text}`;
    details = {
      jobId: job.id,
      runId: job.runId,
      status: job.state.status,
      task: job.task,
      run: result,
      usage: toAggregatedUsage(result.usage),
      isError: formatted.isError,
    };
  }

  // How the job's questions ended is part of the settlement, not of the run's
  // output: the line closes the text, and the counters ride in details so a
  // consumer that only has the message can still report them.
  const questions = askedQuestions(job);
  if (questions) {
    content += `\n\nQuestions to its caller: ${questions.asked} asked, ${questions.answered} answered.`;
    details.questions = questions;
  }

  return { message: { customType: SUBAGENT_RESULT_MESSAGE_TYPE, content, display: true, details }, options };
}

export const SUBAGENT_QUESTION_MESSAGE_TYPE = "subagent-question";

// One text for every caller that has to say how to answer a question: this
// module's own question messages and the status view in src/job-view.ts.
export function answerHint(questionId: string): string {
  return `Answer with the subagent_callback tool \u2014 action "answer", id ${questionId}.`;
}

export interface SubagentQuestionMessageDetails {
  jobId: string;
  runId: string;
  task: JobTask;
  question: string;
  /** Identity of THIS question: the id the registry minted for it, so a
      renderer holding only the persisted message can tell two questions of the
      same job apart. */
  questionId: string;
  /** Which way the question travels: from the job's child to its caller, or
      from the caller to the job's child. */
  direction: QuestionDirection;
}

export interface SubagentQuestionMessage {
  customType: typeof SUBAGENT_QUESTION_MESSAGE_TYPE;
  content: string;
  display: true;
  details: SubagentQuestionMessageDetails;
}

function questionDetails(job: JobSnapshot, pending: JobQuestionPending): SubagentQuestionMessageDetails {
  return {
    jobId: job.id,
    runId: job.runId,
    task: job.task,
    question: pending.question,
    questionId: pending.id,
    direction: pending.direction,
  };
}

// Builds the message injected into the parent's conversation when a job's child
// opens a question (the registry's onQuestion hook, wired in
// extensions/index.ts). Three parts, in order: which child is waiting, the
// question verbatim (the coordinator must answer without scrolling back
// through the job's transcript), and how to answer.
//
// The options are a fresh object per call for the same reason
// DELIVERY_OPTIONS_BY_STATUS is copied in buildJobCompletionMessage: it is
// handed to pi.sendMessage and belongs to the host from then on. triggerTurn
// is the point of the message — a question nobody is woken for would just sit
// there unread — and steer lands it after the current tool calls and before
// the next model call, so a long-running child reads the question mid-task
// instead of at the end of its run.
export function buildChildQuestionMessage(
  job: JobSnapshot,
  pending: JobQuestionPending,
): { message: SubagentQuestionMessage; options: { triggerTurn: true; deliverAs: "steer" } } {
  const header = `Subagent job ${job.id} (${job.task.agent}) is waiting for an answer:`;
  // The hint verbatim, then this message's own sentences around it: what the
  // answer does, that the task continues unchanged, and that leaving the
  // question alone is legitimate.
  const instruction =
    `${answerHint(pending.id)} ` +
    "What you send is delivered to the child as the answer to its question. " +
    "Answer with that one call and then continue the work you were doing unchanged. " +
    "If no answer is needed, do nothing: the question closes when the job settles or is cancelled.";

  return {
    message: {
      customType: SUBAGENT_QUESTION_MESSAGE_TYPE,
      content: [header, pending.question, instruction].join("\n\n"),
      display: true,
      details: questionDetails(job, pending),
    },
    options: { triggerTurn: true, deliverAs: "steer" },
  };
}

export const SUBAGENT_QUESTION_CLOSED_MESSAGE_TYPE = "subagent-question-closed";

export interface SubagentQuestionClosedMessageDetails {
  jobId: string;
  runId: string;
  task: JobTask;
  question: string;
  questionId: string;
  direction: QuestionDirection;
  reason: QuestionCloseReason;
}

export interface SubagentQuestionClosedMessage {
  customType: typeof SUBAGENT_QUESTION_CLOSED_MESSAGE_TYPE;
  content: string;
  display: true;
  details: SubagentQuestionClosedMessageDetails;
}

// Why a question closed without an answer, one wording per reason: the job is
// gone, or the session that asked is.
const CLOSED_REASON_TEXT: Record<QuestionCloseReason, string> = {
  "job-settled": "the job settled before the question was answered",
  "job-cancelled": "the job was cancelled before the question was answered",
  "session-ended": "the launching session ended before the question was answered; decide with what you have",
};

// The closure notice: which question closed, why, then the question itself.
export function buildQuestionClosedMessage(
  job: JobSnapshot,
  pending: JobQuestionPending,
  reason: QuestionCloseReason,
): { message: SubagentQuestionClosedMessage; options: { triggerTurn: true; deliverAs: "steer" } } {
  const header = `Question ${pending.id} to job ${job.id} (${job.task.agent}) closed without an answer: ${CLOSED_REASON_TEXT[reason]}.`;
  return {
    message: {
      customType: SUBAGENT_QUESTION_CLOSED_MESSAGE_TYPE,
      content: [header, pending.question].join("\n\n"),
      display: true,
      details: {
        jobId: job.id,
        runId: job.runId,
        task: job.task,
        question: pending.question,
        questionId: pending.id,
        direction: pending.direction,
        reason,
      },
    },
    options: { triggerTurn: true, deliverAs: "steer" },
  };
}

export const SUBAGENT_ANSWER_MESSAGE_TYPE = "subagent-answer";

export interface SubagentAnswerMessageDetails {
  jobId: string;
  runId: string;
  task: JobTask;
  question: string;
  questionId: string;
  direction: QuestionDirection;
  answer: string;
}

export interface SubagentAnswerMessage {
  customType: typeof SUBAGENT_ANSWER_MESSAGE_TYPE;
  content: string;
  display: true;
  details: SubagentAnswerMessageDetails;
}

// The answer to a question, delivered back to the side that asked it: which
// question it answers, the question itself, then the answer verbatim.
export function buildAnswerMessage(
  job: JobSnapshot,
  pending: JobQuestionPending,
  answer: string,
): { message: SubagentAnswerMessage; options: { triggerTurn: true; deliverAs: "steer" } } {
  const header = pending.direction === "from-child"
    ? `Subagent job ${job.id} (${job.task.agent}) answered question ${pending.id}:`
    : `Question ${pending.id} to job ${job.id} (${job.task.agent}) was answered:`;
  return {
    message: {
      customType: SUBAGENT_ANSWER_MESSAGE_TYPE,
      content: [header, pending.question, answer].join("\n\n"),
      display: true,
      details: {
        jobId: job.id,
        runId: job.runId,
        task: job.task,
        question: pending.question,
        questionId: pending.id,
        direction: pending.direction,
        answer,
      },
    },
    options: { triggerTurn: true, deliverAs: "steer" },
  };
}

// The same message in the other direction: a child session is told its caller
// asks it something, the question verbatim, and how to answer it.
export function buildParentQuestionMessage(
  job: JobSnapshot,
  pending: JobQuestionPending,
): { message: SubagentQuestionMessage; options: { triggerTurn: true; deliverAs: "steer" } } {
  const header = `Job ${job.id}'s caller asks you a question:`;
  const instruction =
    `${answerHint(pending.id)} ` +
    "What you send is delivered to the caller as the answer to its question. " +
    "Answer with that one call and then continue your task unchanged. " +
    "If no answer is needed, do nothing: the question closes when the job settles or is cancelled.";
  return {
    message: {
      customType: SUBAGENT_QUESTION_MESSAGE_TYPE,
      content: [header, pending.question, instruction].join("\n\n"),
      display: true,
      details: questionDetails(job, pending),
    },
    options: { triggerTurn: true, deliverAs: "steer" },
  };
}
