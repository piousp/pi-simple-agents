import { test } from "node:test";
import assert from "node:assert/strict";
import {
  needsExtensionBinding,
  PACKAGE_TOOL_NAMES,
  resolveChildTools,
  SUBAGENT_BUDGET_TOOL_NAME,
  SUBAGENT_TOOL_NAME,
  SUBAGENT_JOB_TOOL_NAME,
  missingRequestedTools,
  type ToolSource,
} from "../../src/extension-binding.ts";
import type { AgentConfig } from "../../src/agents.ts";

// Shapes mirror what pi 0.99's AgentSession.getAllTools() really returns:
// base tools and built-in extension tools are all origin "top-level" +
// source "builtin"; only sourceInfo.path tells them apart.
function builtinTool(name: string): ToolSource {
  return { name, sourceInfo: { path: `builtin:${name}`, origin: "top-level", source: "builtin" } };
}

function builtinExtensionTool(name: string, extension: string): ToolSource {
  return { name, sourceInfo: { path: `builtin:${extension}`, origin: "top-level", source: "builtin" } };
}

function packageTool(name: string, source: string): ToolSource {
  return { name, sourceInfo: { path: `/pkgs/${source}/index.ts`, origin: "package", source } };
}

function localTool(name: string, source: string): ToolSource {
  return { name, sourceInfo: { path: `/ext/${name}.ts`, origin: "top-level", source } };
}

test("needsExtensionBinding: only base built-in tools returns false", () => {
  assert.equal(needsExtensionBinding([builtinTool("read"), builtinTool("bash")]), false);
});

test("needsExtensionBinding: a tool with origin package (an installed extension, e.g. pi-search-hub) returns true", () => {
  assert.equal(needsExtensionBinding([builtinTool("read"), packageTool("pkg_tool", "some-extension-package")]), true);
});

test("needsExtensionBinding: a top-level local extension tool returns false", () => {
  assert.equal(needsExtensionBinding([localTool("custom-tool", "local")]), false);
});

test("needsExtensionBinding: an SDK custom tool returns false", () => {
  assert.equal(needsExtensionBinding([localTool("custom-tool", "sdk")]), false);
});

test("needsExtensionBinding: empty tool set and no requested tools returns false", () => {
  assert.equal(needsExtensionBinding([]), false);
  assert.equal(needsExtensionBinding([], []), false);
});

test("needsExtensionBinding: the package's own subagent tool is excluded", () => {
  assert.equal(needsExtensionBinding([packageTool(SUBAGENT_TOOL_NAME, "pi-simple-agents"), builtinTool("read")]), false);
});

test("needsExtensionBinding: the package's own subagent_job tool is excluded too", () => {
  // 1.5.2 regression guard: an agent with no `tools:` list sees both package
  // tools, and neither may trigger a bind (that would pay the MCP connect
  // cost in every such run).
  assert.equal(needsExtensionBinding([packageTool(SUBAGENT_JOB_TOOL_NAME, "pi-simple-agents"), builtinTool("read")]), false);
  assert.equal(
    needsExtensionBinding([
      packageTool(SUBAGENT_TOOL_NAME, "pi-simple-agents"),
      packageTool(SUBAGENT_JOB_TOOL_NAME, "pi-simple-agents"),
      localTool("custom-tool", "local"),
    ]),
    false,
  );
});

test("missingRequestedTools: a requested package tool is never reported missing", () => {
  assert.deepEqual(missingRequestedTools([], [SUBAGENT_TOOL_NAME, SUBAGENT_JOB_TOOL_NAME]), []);
  assert.deepEqual(missingRequestedTools([], [SUBAGENT_JOB_TOOL_NAME, "mcp__srv__tool"]), ["mcp__srv__tool"]);
});

// The callback is the third tool this package registers and injects, so a child
// whose frontmatter asks for it is asking for a tool that does exist: counting it
// as missing failed the run outright with "requested tool(s) never registered"
// instead of running without the tool the run had deliberately withheld.
test("missingRequestedTools: the package's own subagent_callback is never missing either", () => {
  assert.equal(PACKAGE_TOOL_NAMES.has("subagent_callback"), true);
  assert.deepEqual(missingRequestedTools([], [SUBAGENT_TOOL_NAME, SUBAGENT_JOB_TOOL_NAME, "subagent_callback"]), []);
  assert.deepEqual(missingRequestedTools([], ["subagent_callback", "mcp__srv__tool"]), ["mcp__srv__tool"]);
});

test("needsExtensionBinding: a real package tool alongside the subagent tool still returns true", () => {
  assert.equal(
    needsExtensionBinding([packageTool(SUBAGENT_TOOL_NAME, "pi-simple-agents"), packageTool("pkg_tool", "some-extension-package")]),
    true,
  );
});

for (const [name, extension] of [["tool_search", "tool-search"], ["codemode", "codemode"], ["mcp__srv__tool", "mcp"]] as const) {
  test(`needsExtensionBinding: a tool from the built-in ${extension} extension (path builtin:${extension}) returns true`, () => {
    assert.equal(needsExtensionBinding([builtinTool("read"), builtinExtensionTool(name, extension)]), true);
  });
}

test("needsExtensionBinding: a requested tool not registered yet (only an extension can supply it at session_start) returns true", () => {
  assert.equal(needsExtensionBinding([builtinTool("read")], ["read", "mcp__mde-build__mvn"]), true);
});

test("needsExtensionBinding: every requested tool already registered as a base built-in returns false", () => {
  assert.equal(needsExtensionBinding([builtinTool("read"), builtinTool("bash")], ["read", "bash"]), false);
});

test("needsExtensionBinding: requesting the subagent tool alone never triggers binding, registered or not", () => {
  assert.equal(needsExtensionBinding([builtinTool("read")], ["read", SUBAGENT_TOOL_NAME]), false);
});

test("needsExtensionBinding: inert Claude Code tools kept in agent.tools (Task, TodoWrite, ...) are never registered and never trigger binding", () => {
  assert.equal(needsExtensionBinding([builtinTool("read")], ["read", "Task", "TodoWrite"]), false);
});

// Wildcard entries are pattern-aware since 1.3.2: a pattern that matches no
// registered tool counts in the bind decision, because only an extension can
// still register a tool matching it at session_start.
test("needsExtensionBinding: a wildcard-only requested pattern with no matching registered tool returns true", () => {
  assert.equal(needsExtensionBinding([builtinTool("read")], ["read", "mcp__x__*"]), true);
});

test("needsExtensionBinding: a requested pattern already matched by a registered name returns false (no bind cost)", () => {
  // The registered match is an SDK custom tool (not an extension tool): the
  // only bind-relevant signal is the requested pattern, and it is satisfied.
  assert.equal(
    needsExtensionBinding(
      [builtinTool("read"), localTool("mcp__x__echo", "sdk")],
      ["read", "mcp__x__*"],
    ),
    false,
  );
});

test("missingRequestedTools: a wildcard pattern matching no registered tool is returned as missing", () => {
  assert.deepEqual(
    missingRequestedTools([builtinTool("read")], ["read", "mcp__x__*"]),
    ["mcp__x__*"],
  );
});

test("missingRequestedTools: a wildcard pattern matching a registered tool is not returned", () => {
  assert.deepEqual(
    missingRequestedTools(
      [builtinTool("read"), builtinExtensionTool("mcp__x__echo", "mcp")],
      ["read", "mcp__x__*"],
    ),
    [],
  );
});

test("missingRequestedTools: inert names and the subagent tool are still never missing (pinned 1.2.1 behavior)", () => {
  assert.deepEqual(
    missingRequestedTools([builtinTool("read")], ["read", "Task", "TodoWrite", SUBAGENT_TOOL_NAME]),
    [],
  );
});

test("missingRequestedTools: a pattern's regex metacharacters are literal (a.b* does not match aXb)", () => {
  assert.deepEqual(missingRequestedTools([{ name: "aXb1", sourceInfo: { origin: "top-level" } } as ToolSource], ["a.b*"]), ["a.b*"]);
  assert.deepEqual(missingRequestedTools([{ name: "a.b1", sourceInfo: { origin: "top-level" } } as ToolSource], ["a.b*"]), []);
});

// --- resolveChildTools: the budget tool's injection ---

// Only the fields resolveChildTools reads matter; the rest is the shape every
// AgentConfig carries (same values the other suites' makeAgent uses).
function agentWith(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    name: "scout",
    description: "finds things",
    systemPromptMode: "append",
    inheritProjectContext: true,
    defaultReads: [],
    source: "user",
    filePath: "/agents/scout.md",
    systemPrompt: "",
    ...overrides,
  };
}

test("resolveChildTools: an agent that defines maxTurns gets the budget tool injected and enabled", () => {
  const extras = resolveChildTools(agentWith({ maxTurns: 5 }), false);

  assert.deepEqual(extras.budget, { maxTurns: 5 });
  assert.ok(extras.extraToolNames.includes(SUBAGENT_BUDGET_TOOL_NAME));
});

test("resolveChildTools: an agent that defines only timeoutMs gets the budget tool injected too", () => {
  const extras = resolveChildTools(agentWith({ timeoutMs: 60_000 }), false);

  assert.deepEqual(extras.budget, { timeoutMs: 60_000 });
  assert.ok(extras.extraToolNames.includes(SUBAGENT_BUDGET_TOOL_NAME));
});

// Without a limit the tool has nothing to report: an injected tool that answers
// "no limit / not started" is prompt weight for every run that never asked for
// a budget.
test("resolveChildTools: an agent that defines no maxTurns and no timeoutMs gets no budget tool at all", () => {
  const extras = resolveChildTools(agentWith(), false);

  assert.equal(extras.budget, undefined);
  assert.equal(extras.extraToolNames.includes(SUBAGENT_BUDGET_TOOL_NAME), false);
});

test("resolveChildTools: disallowedTools subagent_budget withdraws the injected budget tool", () => {
  const extras = resolveChildTools(agentWith({ maxTurns: 5, disallowedTools: [SUBAGENT_BUDGET_TOOL_NAME] }), false);

  assert.equal(extras.budget, undefined);
  assert.equal(extras.extraToolNames.includes(SUBAGENT_BUDGET_TOOL_NAME), false);
});

// The tool is injected per run, never registered for every child like the job
// tool: a child whose frontmatter lists it must not fail the fail-loud check
// for a name only the run's own injection can supply.
test("missingRequestedTools: a requested subagent_budget is never reported missing", () => {
  assert.equal(PACKAGE_TOOL_NAMES.has(SUBAGENT_BUDGET_TOOL_NAME), true);
  assert.deepEqual(missingRequestedTools([], [SUBAGENT_BUDGET_TOOL_NAME, "mcp__srv__tool"]), ["mcp__srv__tool"]);
  assert.deepEqual(missingRequestedTools([builtinTool("read")], ["read", SUBAGENT_BUDGET_TOOL_NAME]), []);
});
