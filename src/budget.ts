import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { SUBAGENT_BUDGET_TOOL_NAME } from "./extension-binding.ts";
import type { RunBudgetState } from "./run.ts";

function turnsLine(turnCount: number, maxTurns: number | undefined): string {
  if (maxTurns === undefined) return `Turns: ${turnCount} used (no limit)`;
  return `Turns: ${turnCount} of ${maxTurns} used (${Math.max(0, maxTurns - turnCount)} remaining)`;
}

function timeLine(state: RunBudgetState, t: number): string {
  if (state.promptStartedAt === undefined || state.timeoutMs === undefined) return "Time: not started";
  const deadline = state.promptStartedAt + state.timeoutMs;
  const elapsed = Math.max(0, t - state.promptStartedAt);
  return `Time: ${elapsed} of ${state.timeoutMs} ms elapsed (${Math.max(0, deadline - t)} ms remaining)`;
}

export function createSubagentBudgetTool(state: RunBudgetState, now: () => number = Date.now): ToolDefinition {
  return {
    name: SUBAGENT_BUDGET_TOOL_NAME,
    label: "Subagent budget",
    description:
      "Report the budget left in this run: how many model turns and how much prompt time remain. " +
      "It reports two lines, `Turns:` and `Time:`. " +
      "Call it before deciding how much more work fits, and plan the remaining work against what it reports. " +
      "Calling it does not consume a turn: one turn is one model response plus its tool calls. " +
      "Prompt time is measured from the moment this run's prompt started. " +
      "This tool exists only when the agent that launched the run defines maxTurns and/or timeoutMs.",
    parameters: Type.Object({}),
    execute: async () => {
      const t = now();
      const text = [turnsLine(state.turnCount, state.maxTurns), timeLine(state, t)].join("\n");
      return { content: [{ type: "text" as const, text }], details: {} };
    },
  };
}
