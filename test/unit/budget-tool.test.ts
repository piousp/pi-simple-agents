import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { createSubagentBudgetTool } from "../../src/budget.ts";
import type { RunBudgetState } from "../../src/run.ts";

// The tool never reads a context: it renders the state it was built with.
const ctx = {} as ExtensionToolContext;

function textOf(result: AgentToolResult<unknown>): string {
  const block = result.content[0];
  assert.ok(block && block.type === "text", "the tool result carries one text block");
  return block.text;
}

async function render(state: RunBudgetState, nowMs: number): Promise<string> {
  const tool = createSubagentBudgetTool(state, () => nowMs);
  const result = await tool.execute("call-1", {}, undefined, undefined, ctx);
  return textOf(result as AgentToolResult<unknown>);
}

test("createSubagentBudgetTool: registers as the package's subagent_budget tool and takes no parameters", () => {
  const tool = createSubagentBudgetTool({ turnCount: 0 });

  assert.equal(tool.name, "subagent_budget");
  assert.deepEqual(tool.parameters, { type: "object", properties: {} });
});

test("createSubagentBudgetTool: with both limits set it reports turns used, turns remaining, prompt time elapsed and prompt time remaining", async () => {
  const text = await render(
    { maxTurns: 10, timeoutMs: 600_000, promptStartedAt: 1_000, turnCount: 3 },
    131_000,
  );

  assert.match(text, /^Turns: 3 of 10 used \(7 remaining\)$/m);
  assert.match(text, /^Time: 130000 of 600000 ms elapsed \(470000 ms remaining\)$/m);
});

test("createSubagentBudgetTool: without maxTurns it reports the turns used with no limit, and still reports the prompt time", async () => {
  const text = await render({ timeoutMs: 60_000, promptStartedAt: 1_000, turnCount: 4 }, 21_000);

  assert.match(text, /^Turns: 4 used \(no limit\)$/m);
  assert.match(text, /^Time: 20000 of 60000 ms elapsed \(40000 ms remaining\)$/m);
});

test("createSubagentBudgetTool: past the deadline it reports zero prompt time remaining instead of a negative number", async () => {
  const text = await render({ timeoutMs: 60_000, promptStartedAt: 1_000, turnCount: 1 }, 200_000);

  assert.match(text, /^Time: 199000 of 60000 ms elapsed \(0 ms remaining\)$/m);
});

test("createSubagentBudgetTool: before the prompt started it reports the time as not started", async () => {
  const text = await render({ maxTurns: 5, timeoutMs: 60_000, turnCount: 0 }, 5_000);

  assert.match(text, /^Turns: 0 of 5 used \(5 remaining\)$/m);
  assert.match(text, /^Time: not started$/m);
});
