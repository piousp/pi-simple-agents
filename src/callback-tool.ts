import { Type } from "typebox";
import type { AgentToolResult, ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AnswerQuestionResult, AskChildResult, ChannelAnswerResult, ChannelAskOutcome } from "./background-jobs.ts";
import { SUBAGENT_CALLBACK_TOOL_NAME } from "./extension-binding.ts";
import { errorToolResult } from "./format-results.ts";
import { describeAskChildResult } from "./job-view.ts";
import { isNotBlank } from "./overrides.ts";
import type { ValidationResult } from "./validate.ts";

export { SUBAGENT_CALLBACK_TOOL_NAME };

// What one edge reports about an answer attempt: the question took the answer,
// no question of that session carries the id, or the question refused it
// (already closed, or its own delivery failed) with the reason to show.
export type AnswerOutcome =
  | { readonly kind: "answered"; readonly questionId: string }
  | { readonly kind: "unknown-question"; readonly questionId: string }
  | { readonly kind: "rejected"; readonly questionId: string; readonly error: string };

// What one ask reports back to the tool: the id the question was opened under,
// or the guard it stopped at, already worded for the model to read.
export type AskOutcome =
  | { readonly ok: true; readonly questionId: string }
  | { readonly ok: false; readonly error: string };

// The edge to the session this tool belongs to: the direct child jobs it may
// ask, and the questions its own jobs' children asked it, answered by the id
// the registry minted for each.
export interface SessionQuestionEdge {
  askChild(jobId: string, question: string): Promise<AskOutcome>;
  answerChildQuestion(questionId: string, answer: string): Promise<AnswerOutcome>;
}

// The edge to the session that launched this run: the child asks and answers
// through the per-job channel its own job handed to the run.
export interface LauncherQuestionEdge {
  ask(question: string): string;
  askAndWait(question: string): Promise<LauncherAskOutcome>;
  answer(questionId: string, answer: string): Promise<AnswerOutcome>;
}

// What one ask the asker waits on reports back to the tool: the answer the
// launcher handed back, or the closure that ended the question under its own
// wording.
export type LauncherAskOutcome =
  | { readonly kind: "answered"; readonly questionId: string; readonly answer: string }
  | { readonly kind: "closed"; readonly questionId: string; readonly error: string };

// The two edges the one tool body is parameterized by. A session registers the
// tool with its own edge; the copy injected into a subagent carries the edge
// to the session that launched it.
export interface CallbackToolHost {
  readonly session?: SessionQuestionEdge;
  readonly launcher?: LauncherQuestionEdge;
}

export type CallbackParams =
  | { readonly action: "ask"; readonly question: string; readonly to?: string; readonly wait?: boolean }
  | { readonly action: "answer"; readonly id: string; readonly answer: string };

export const SubagentCallbackParams = Type.Object({
  action: Type.Union([Type.Literal("ask"), Type.Literal("answer")], {
    description:
      'Which half of the cycle this call is: "ask" opens a question and "answer" answers an open question by id.',
  }),
  to: Type.Optional(Type.String({
    description: 'The job id of the direct child to ask. Required for "ask" from a top-level session; unused by "answer".',
  })),
  question: Type.Optional(Type.String({
    description: 'The question for "ask". It is sent whole: put every point you need into one message.',
  })),
  id: Type.Optional(Type.String({
    description: 'The question id to answer, exactly as the question message carried it (e.g. "Q1001"). Required for "answer".',
  })),
  answer: Type.Optional(Type.String({
    description: 'The answer for "answer", delivered verbatim to whoever asked. Required for "answer".',
  })),
  wait: Type.Optional(Type.Boolean({
    description: 'Whether the call waits for the answer. Defaults to true for an "ask" with no "to": the answer is the result of that same call. Pass false to get the question id at once and read the answer later as a message. Not valid together with "to" or on "answer"; invalid values are rejected.',
  })),
});

// Raw-params validator for subagent_callback, shaped like validateSubagentParams
// (src/validate.ts): execute() receives whatever the model reported, so each
// action's own fields are narrowed here and a call naming neither action is
// refused. Structural problems only — an unknown id or a closed question is a
// normal result the edges answer.
export function validateCallbackParams(raw: unknown): ValidationResult<CallbackParams> {
  if (typeof raw !== "object" || raw === null) {
    return { ok: false, error: 'Provide an object with an "action" of "ask" or "answer".' };
  }
  const fields = raw as Record<string, unknown>;
  if (fields.action === "ask") {
    if (!isNotBlank(fields.question)) {
      return { ok: false, error: '"question" must be a non-blank string: the agent being asked has nothing to answer otherwise.' };
    }
    if (fields.to !== undefined && !isNotBlank(fields.to)) {
      return { ok: false, error: '"to" must be the job id of a direct child job.' };
    }
    if (fields.wait !== undefined && typeof fields.wait !== "boolean") {
      return { ok: false, error: '"wait" must be true or false.' };
    }
    if (fields.wait !== undefined && fields.to !== undefined) {
      return { ok: false, error: '"wait" is only valid for an ask with no "to": a question put to a direct child job returns its id at once.' };
    }
    return {
      ok: true,
      value: {
        action: "ask",
        question: fields.question,
        ...(fields.to === undefined ? {} : { to: fields.to }),
        ...(fields.wait === undefined ? {} : { wait: fields.wait }),
      },
    };
  }
  if (fields.action === "answer") {
    if (fields.wait !== undefined) {
      return { ok: false, error: '"wait" is only valid for action "ask".' };
    }
    if (!isNotBlank(fields.id)) {
      return { ok: false, error: '"id" must be the question id to answer, exactly as the question message carried it.' };
    }
    if (!isNotBlank(fields.answer)) {
      return { ok: false, error: '"answer" must be a non-blank string: an empty answer says nothing to whoever asked.' };
    }
    return { ok: true, value: { action: "answer", id: fields.id, answer: fields.answer } };
  }
  return { ok: false, error: `Unknown action ${JSON.stringify(fields.action)} \u2014 expected "ask" or "answer".` };
}

// One wording for a question an answer arrived too late for, shared by the
// channel edge (the registry's own outcome) and the tool's error result.
export function closedQuestionError(questionId: string, outcome: "answered" | "cancelled" | "closed"): string {
  const why = outcome === "answered"
    ? "it was already answered"
    : outcome === "cancelled"
      ? "its job was cancelled before it was answered"
      : "it closed without an answer";
  return `question ${questionId} is closed: ${why}.`;
}

export function answerOutcomeOfChannel(result: ChannelAnswerResult): AnswerOutcome {
  if (result.kind === "answered") return { kind: "answered", questionId: result.questionId };
  if (result.kind === "unknown-question") return { kind: "unknown-question", questionId: result.questionId };
  return { kind: "rejected", questionId: result.questionId, error: closedQuestionError(result.questionId, result.outcome) };
}

// The same three outcomes from the registry's own answer path (the session
// edge): a closed question and an undeliverable answer are both refusals, and
// each says why in its own words.
export function answerOutcomeOfRegistry(result: AnswerQuestionResult): AnswerOutcome {
  if (result.kind === "answered") return { kind: "answered", questionId: result.questionId };
  if (result.kind === "unknown-question") return { kind: "unknown-question", questionId: result.questionId };
  if (result.kind === "closed") {
    return { kind: "rejected", questionId: result.questionId, error: closedQuestionError(result.questionId, result.outcome) };
  }
  return { kind: "rejected", questionId: result.questionId, error: `the answer could not be delivered: ${result.error}` };
}

export function launcherAskOutcomeOfChannel(result: ChannelAskOutcome): LauncherAskOutcome {
  if (result.kind === "answered") return { kind: "answered", questionId: result.questionId, answer: result.answer };
  return { kind: "closed", questionId: result.questionId, error: closedQuestionError(result.questionId, result.outcome) };
}

// The same outcome for an ask of a direct child: the registry's own guard
// chain, worded once in src/job-view.ts, is what the model reads as the error.
export function askOutcomeOfRegistry(jobId: string, result: AskChildResult): AskOutcome {
  if (result.kind === "asked") return { ok: true, questionId: result.question.id };
  return { ok: false, error: describeAskChildResult(jobId, result) };
}

function questionToolResult(questionId: string, text: string): AgentToolResult<unknown> {
  return {
    content: [{ type: "text", text }],
    details: { questionId },
  };
}

// The one result shape an ask has: the id the question was opened under, which
// is what the later answer message will name.
function askedResult(questionId: string): AgentToolResult<unknown> {
  return questionToolResult(questionId, `Asked question ${questionId}. The answer arrives later, as a message in this session.`);
}

async function askQuestion(
  host: CallbackToolHost,
  params: { question: string; to?: string; wait?: boolean },
): Promise<AgentToolResult<unknown>> {
  // A target names a direct child job of this session: the question goes into
  // that child's live session, and the id comes back at once like any other
  // ask.
  if (params.to !== undefined) {
    const session = host.session;
    if (session === undefined) {
      return errorToolResult(
        `this session cannot ask job ${params.to}: no job registry of its own is wired to this tool, so the only question it can open is the one to its caller.`,
      );
    }
    const outcome = await session.askChild(params.to, params.question);
    if (outcome.ok) return askedResult(outcome.questionId);
    return errorToolResult(outcome.error);
  }
  const launcher = host.launcher;
  if (launcher === undefined) {
    return errorToolResult(
      'this session has no caller to ask: pass the job id of a direct child job in "to".',
    );
  }
  if (params.wait === false) return askedResult(launcher.ask(params.question));
  const asked = await launcher.askAndWait(params.question);
  if (asked.kind === "closed") return errorToolResult(asked.error);
  return questionToolResult(asked.questionId, asked.answer);
}

function answeredResult(questionId: string): AgentToolResult<unknown> {
  return questionToolResult(questionId, `Answered question ${questionId}. The answer is on its way to whoever asked it.`);
}

async function answerQuestion(
  host: CallbackToolHost,
  params: { id: string; answer: string },
): Promise<AgentToolResult<unknown>> {
  const launcher = host.launcher;
  if (launcher !== undefined) {
    const viaLauncher = await launcher.answer(params.id, params.answer);
    if (viaLauncher.kind === "answered") return answeredResult(viaLauncher.questionId);
    if (viaLauncher.kind === "rejected") return errorToolResult(viaLauncher.error);
  }
  const session = host.session;
  if (session !== undefined) {
    const viaSession = await session.answerChildQuestion(params.id, params.answer);
    if (viaSession.kind === "answered") return answeredResult(viaSession.questionId);
    if (viaSession.kind === "rejected") return errorToolResult(viaSession.error);
  }
  return errorToolResult(
    `no open question with id ${params.id} in this session or the session that launched it: an id only resolves in the session it was asked in.`,
  );
}

const CALLBACK_HOST_KEY = Symbol.for("pi-simple-agents.subagent-callback-tool-host");

// The unified question tool. Its body is parameterized by the two host edges
// rather than by a direction: which session it reaches is what the session
// that called it decides, never a parameter of the call.
export function createSubagentCallbackTool(host: CallbackToolHost): ToolDefinition {
  const tool: ToolDefinition = {
    name: SUBAGENT_CALLBACK_TOOL_NAME,
    label: "Subagent callback",
    description:
      'Ask the agent that launched this subagent a question, or answer the one it asked you. ' +
      'An "ask" with no "to" waits for the answer inside the call: the answer is the result of that same call, verbatim. ' +
      'Pass "wait": false there for the question id at once and the answer as a later message. ' +
      'An "ask" with "to" asks a direct child and returns the question id at once; "wait" is refused together with "to". ' +
      'An "answer" answers an open question by the id its message carried. ' +
      'Every question carries a process-unique id, so several may be open at once. ' +
      'Put every point you need into a single message, not several: one id answers one question. ' +
      "No timeout of its own bounds the wait. " +
      "An unanswered question closes when its job settles, is cancelled, or the session that owns it ends; decide on your own with what you have. " +
      "This tool is injected into every subagent session at startup, whether or not the agent's own tool list names it: treat it as part of the launch contract, not as an optional tool of your role.",
    parameters: SubagentCallbackParams,
    execute: async (_toolCallId, rawParams) => {
      const parsed = validateCallbackParams(rawParams);
      if (!parsed.ok) return errorToolResult(parsed.error);
      if (parsed.value.action === "ask") return askQuestion(host, parsed.value);
      return answerQuestion(host, parsed.value);
    },
  };
  Object.defineProperty(tool, CALLBACK_HOST_KEY, { value: host });
  return tool;
}

/** The host a callback tool was built with, readable across module copies. */
export function callbackHostOf(tool: unknown): CallbackToolHost | undefined {
  if (typeof tool !== "object" || tool === null) return undefined;
  const host = (tool as Record<symbol, unknown>)[CALLBACK_HOST_KEY];
  return typeof host === "object" && host !== null ? (host as CallbackToolHost) : undefined;
}
