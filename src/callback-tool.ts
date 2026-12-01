import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.ts";
import type { CallbackChannel } from "./background-jobs.ts";
import { matchesToolEntries, SUBAGENT_JOB_TOOL_NAME, SUBAGENT_TOOL_NAME } from "./extension-binding.ts";
import { awaitAtMost, MAX_TIMEOUT_MS } from "./run.ts";
import { toErrorMessage } from "./warn.ts";

export const SUBAGENT_CALLBACK_TOOL_NAME = "subagent_callback";

export const CALLBACK_DEFAULT_TIMEOUT_MS = 300_000;

export interface ChildToolExtras {
  readonly injectCallback: boolean;
  readonly grantJobTool: boolean;
  readonly extraToolNames: readonly string[];
}

export function resolveChildTools(agent: AgentConfig, disallowChildCallback: boolean): ChildToolExtras {
  const denied = (name: string): boolean =>
    agent.disallowedTools !== undefined && matchesToolEntries(agent.disallowedTools, name);

  const available = (name: string): boolean =>
    (agent.tools === undefined || matchesToolEntries(agent.tools, name)) && !denied(name);

  const injectCallback = !disallowChildCallback && !denied(SUBAGENT_CALLBACK_TOOL_NAME);
  const grantJobTool = available(SUBAGENT_TOOL_NAME) && !denied(SUBAGENT_JOB_TOOL_NAME);
  const extraToolNames = [
    ...(injectCallback ? [SUBAGENT_CALLBACK_TOOL_NAME] : []),
    ...(grantJobTool ? [SUBAGENT_JOB_TOOL_NAME] : []),
  ];
  return { injectCallback, grantJobTool, extraToolNames };
}

function answerResult(answer: string) {
  return { content: [{ type: "text" as const, text: answer }], details: {} };
}

function errorResult(error: string) {
  return { content: [{ type: "text" as const, text: error }], details: { error }, isError: true };
}

function invalidParams(question: unknown, timeoutMs: unknown): string | undefined {
  if (typeof question !== "string" || question.trim().length === 0) {
    return "question must be a non-empty string: the parent has nothing to answer otherwise.";
  }
  const timeoutOk =
    timeoutMs === undefined ||
    (typeof timeoutMs === "number" && Number.isInteger(timeoutMs) && timeoutMs >= 1 && timeoutMs <= MAX_TIMEOUT_MS);
  if (!timeoutOk) {
    return `timeoutMs must be an integer between 1 and ${MAX_TIMEOUT_MS} ms; got ${String(timeoutMs)}.`;
  }
  return undefined;
}

export function createSubagentCallbackTool(channel: CallbackChannel): ToolDefinition {
  return {
    name: SUBAGENT_CALLBACK_TOOL_NAME,
    label: "Subagent callback",
    description:
      "Ask the agent that launched this subagent a question and wait for its answer. " +
      "Use it when a decision needs context or approval only the parent has, and the run cannot continue without it. " +
      "One question at a time: while a question is unanswered, a second call is refused, so put every point you need into a single message instead of asking several. " +
      "If nobody answers before the timeout, the call returns an error and no answer: decide on your own with what you have.",
    parameters: Type.Object({
      question: Type.String({
        description:
          "The question for the agent that launched this subagent. It is sent whole; only one question can be waiting at a time.",
      }),
      timeoutMs: Type.Optional(
        Type.Integer({
          minimum: 1,
          maximum: MAX_TIMEOUT_MS,
          description: `How long to wait for the answer, in milliseconds (1-${MAX_TIMEOUT_MS}). Omit to wait ${CALLBACK_DEFAULT_TIMEOUT_MS} ms (5 minutes).`,
        }),
      ),
    }),
    execute: async (_toolCallId, params, signal) => {
      const { question, timeoutMs: requested } = params as { question: string; timeoutMs?: number };
      const invalid = invalidParams(question, requested);
      if (invalid !== undefined) return errorResult(invalid);
      const timeoutMs = requested ?? CALLBACK_DEFAULT_TIMEOUT_MS;
      const ask = channel.ask(question);
      if (!ask.ok) {
        return errorResult(
          "a question from this run is already waiting for an answer; another one cannot be opened until it is answered or expires.",
        );
      }
      try {
        const wait = await awaitAtMost(ask.settled, timeoutMs, signal);
        // Narrowed from the settled side: AwaitResult's non-settled member
        // carries its three outcomes as one union, which the compiler can only
        // discriminate by testing the settled member positively.
        if (wait.outcome !== "settled") {
          if (wait.outcome === "timeout") {
            return errorResult(`no answer within ${timeoutMs}ms; the question was withdrawn — decide on your own.`);
          }
          if (wait.outcome === "aborted") {
            return errorResult("the wait was aborted before an answer arrived; decide on your own.");
          }
          return errorResult(`the wait failed: ${toErrorMessage(wait.error)}`);
        }
        const settlement = wait.value;
        if (settlement.status === "answered") return answerResult(settlement.answer);
        return errorResult("the run was cancelled while waiting for an answer");
      } finally {
        ask.close();
      }
    },
  };
}
