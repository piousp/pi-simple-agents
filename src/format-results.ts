import type { AgentRunResult } from "./run.ts";

export interface FormattedResults {
  text: string;
  isError: boolean;
}

const NO_FINAL_TEXT = "(agent produced no final answer)";

export function formatRunResult(result: AgentRunResult): FormattedResults {
  if (result.status === "error") {
    return { text: `Agent "${result.agent}" failed: ${result.error}`, isError: true };
  }
  return { text: result.finalText ?? NO_FINAL_TEXT, isError: false };
}

/** A tool call that could not run: the message is what the model reads and what
    the host records under details, with isError marking the failure. The one
    shape this package returns from a failed tool call. */
export function errorToolResult(error: string) {
  return { content: [{ type: "text" as const, text: error }], details: { error }, isError: true };
}
