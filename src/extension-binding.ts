import type { SourceInfo } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.ts";
import { CLAUDE_INERT_TOOLS } from "./claude-compat.ts";
import { configuredBudget, type ConfiguredBudget } from "./overrides.ts";

/**
 * Structural subset of the host's ToolInfo: the fields this module
 * consumes. The SDK's `ToolInfo[]` is assignable to `readonly ToolSource[]`.
 */
export interface ToolSource {
  name: string;
  sourceInfo: Pick<SourceInfo, "path" | "origin" | "source">;
}

/** The tool this package itself registers. Excluded from needsExtensionBinding: an agent that can nest subagents does not, by that fact alone, need any MCP server connected — the nested subagent makes its own binding decision independently. */
export const SUBAGENT_TOOL_NAME = "subagent";

/** The job-management tool this package registers alongside the subagent tool: status/list/cancel/steer/followUp/retry/continue over the same job registry. */
export const SUBAGENT_JOB_TOOL_NAME = "subagent_job";

/** The callback tool this package injects into a child session (src/callback-tool.ts builds it): it lets a subagent ask the agent that launched it a question and wait for the answer. The name lives here, beside the other names, because this module is the one that decides which names are the package's own — callback-tool.ts imports and re-exports it, so a module cycle never appears. */
export const SUBAGENT_CALLBACK_TOOL_NAME = "subagent_callback";

/** The budget tool this package injects into a child session (src/budget.ts builds it): it reports the turns and the prompt time this run has left. Lives beside the other names for the same reason as the callback's. */
export const SUBAGENT_BUDGET_TOOL_NAME = "subagent_budget";

/** Every tool this package registers or injects itself. Excluded as a set from
    needsExtensionBinding and missingRequestedTools: a run whose toolset shows
    only these needs no session_start (the nested run makes its own binding
    decision), and a requested package tool is never "missing". Missing an entry
    here is what made 1.5.2's subagent_job trigger a bind for every run whose
    toolset included it, and what made a child that listed the injected callback
    fail the fail-loud check with "requested tool(s) never registered" instead of
    running without it. */
export const PACKAGE_TOOL_NAMES: ReadonlySet<string> = new Set([
  SUBAGENT_TOOL_NAME,
  SUBAGENT_JOB_TOOL_NAME,
  SUBAGENT_CALLBACK_TOOL_NAME,
  SUBAGENT_BUDGET_TOOL_NAME,
]);

/**
 * Source paths of pi's built-in extensions whose tools depend on session_start
 * (MCP connects its servers there; tool_search/codemode reach MCP tools). Base
 * tools share origin "top-level" + source "builtin" with these, so the path
 * (`builtin:<extension>` vs `builtin:<tool>`) is the only distinguishing field.
 */
const SESSION_START_BUILTIN_PATHS: ReadonlySet<string> = new Set([
  "builtin:mcp",
  "builtin:tool-search",
  "builtin:codemode",
]);

function isBindingTool(tool: ToolSource): boolean {
  return tool.sourceInfo.origin === "package" || SESSION_START_BUILTIN_PATHS.has(tool.sourceInfo.path);
}

/**
 * True if the subagent needs session_start emitted: some registered tool
 * (other than this package's own tools) came from an installed
 * extension package or a session_start-dependent built-in extension, or some
 * requested tool isn't registered yet — only an extension can still supply it
 * at session_start (e.g. `mcp__<server>__<tool>`, registered once the server connects).
 * Inert Claude Code tool names stay in agent.tools but no extension ever
 * supplies them, so they are ignored.
 */
export function needsExtensionBinding(
  tools: readonly ToolSource[],
  requestedToolNames: readonly string[] = [],
): boolean {
  const candidates = tools.filter((tool) => !PACKAGE_TOOL_NAMES.has(tool.name));
  if (candidates.some(isBindingTool)) return true;
  // Same predicate as the fail-loud check after bind in runAgentViaSdk: the
  // bind decision and the missing-tools verdict must agree on what counts as
  // missing (shared predicate, src/run.ts).
  return missingRequestedTools(tools, requestedToolNames).length > 0;
}

function toolPattern(entry: string): RegExp {
  const source = entry
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`);
}

/** Matches a tool name against entries (exact names or `*` patterns).
 * Inline mirror of the SDK's core/mcp-servers.ts createToolNameMatcher (not exported from the
 * package root): `*` matches any characters, everything else is literal. */
export function matchesToolEntries(entries: readonly string[], name: string): boolean {
  const literals = new Set<string>();
  const patterns: RegExp[] = [];
  for (const entry of entries) {
    if (!entry.includes("*")) literals.add(entry);
    else patterns.push(toolPattern(entry));
  }
  if (literals.has(name)) return true;
  return patterns.some((pattern) => pattern.test(name));
}

/** Requested tool names that are not registered — the names a session will
    never be able to execute. Entries without `*` are unsatisfied unless an
    exact registered name matches; entries with `*` are unsatisfied unless at
    least one registered tool name matches the pattern (matchesToolEntries,
    so a matching pattern counts as satisfied and the check stays pattern-aware).
    Inert Claude Code tool names have no pi equivalent by design, so they
    never count as missing. */
export function missingRequestedTools(
  tools: readonly ToolSource[],
  requestedToolNames: readonly string[] = [],
): string[] {
  const names = tools.map((tool) => tool.name);
  const registered = new Set(names);
  return requestedToolNames.filter((name) => {
    if (PACKAGE_TOOL_NAMES.has(name) || CLAUDE_INERT_TOOLS.has(name)) return false;
    if (!name.includes("*")) return !registered.has(name);
    const pattern = toolPattern(name);
    return !names.some((toolName) => pattern.test(toolName));
  });
}

/** What resolveChildTools decides for one child session: whether this package
    injects the callback tool and the job tool, the extra names to merge into
    its allowlist, and the names to exclude. */
export interface ChildToolExtras {
  readonly injectCallback: boolean;
  /** The budget the child may report, or undefined when it gets no budget tool:
      the limits the agent defines, unless SUBAGENT_BUDGET_TOOL_NAME is denied. */
  readonly budget: ConfiguredBudget | undefined;
  readonly grantJobTool: boolean;
  readonly extraToolNames: readonly string[];
  /** Names the child session must exclude. The extension registers both
      `subagent_job` and `subagent_callback` for every session, so a child with
      no `tools:` list reaches either whatever the flags decided: naming a
      withheld tool here is what makes the withhold real. Empty only when the
      child is granted both. */
  readonly excludeToolNames: readonly string[];
}

/** The package's own tools a child session gets, resolved from the agent's own
    `tools:` allowlist and `disallowedTools:` denylist and from the
    settings-level callback opt-out. The four names it reads are this module's
    constants, beside the matcher that reads the entries. */
export function resolveChildTools(agent: AgentConfig, disallowChildCallback: boolean): ChildToolExtras {
  const denied = (name: string): boolean =>
    agent.disallowedTools !== undefined && matchesToolEntries(agent.disallowedTools, name);

  const available = (name: string): boolean =>
    (agent.tools === undefined || matchesToolEntries(agent.tools, name)) && !denied(name);

  const injectCallback = !disallowChildCallback && !denied(SUBAGENT_CALLBACK_TOOL_NAME);
  const budget = denied(SUBAGENT_BUDGET_TOOL_NAME) ? undefined : configuredBudget(agent);
  const grantJobTool = available(SUBAGENT_TOOL_NAME) && !denied(SUBAGENT_JOB_TOOL_NAME);
  const extraToolNames = [
    ...(injectCallback ? [SUBAGENT_CALLBACK_TOOL_NAME] : []),
    ...(budget !== undefined ? [SUBAGENT_BUDGET_TOOL_NAME] : []),
    ...(grantJobTool ? [SUBAGENT_JOB_TOOL_NAME] : []),
  ];
  const excludeToolNames = [
    ...(injectCallback ? [] : [SUBAGENT_CALLBACK_TOOL_NAME]),
    ...(grantJobTool ? [] : [SUBAGENT_JOB_TOOL_NAME]),
  ];
  return { injectCallback, budget, grantJobTool, extraToolNames, excludeToolNames };
}
