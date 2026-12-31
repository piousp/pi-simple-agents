import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DefaultResourceLoader, createAgentSession, type ExtensionAPI, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import extensionFactoryDefault, { runSingleTask, SubagentParams, deliverJobResult, relaunchRunId, CONTINUATION_PROMPT } from "../../extensions/index.ts";
import { createJobTreeHub, type JobTreeHub } from "../../src/job-tree.ts";
import { runIdDirName } from "../../src/subagent-session.ts";
import type { JobSnapshot, SettledJob } from "../../src/background-jobs.ts";
import { validateSubagentParams } from "../../src/validate.ts";
import { buildSubagentCallText } from "../../src/render-call.ts";
import { createProgressTracker } from "../../src/progress.ts";
import { jobNotFoundText, NO_JOBS_TEXT, NESTED_JOBS_NOTE } from "../../src/job-view.ts";
import { SUBAGENT_CALLBACK_TOOL_NAME, SUBAGENT_JOB_TOOL_NAME } from "../../src/extension-binding.ts";
import { SUBAGENT_JOB_DESCRIPTION } from "../../src/tool-description.ts";
import { buildSubagentResultText } from "../../src/render-result.ts";
import { childSessionDir } from "../../src/subagent-session.ts";
import { SUBAGENT_ANSWER_MESSAGE_TYPE, SUBAGENT_QUESTION_CLOSED_MESSAGE_TYPE, SUBAGENT_QUESTION_MESSAGE_TYPE, SUBAGENT_RESULT_MESSAGE_TYPE } from "../../src/job-messages.ts";
import type { SessionHistory } from "../../src/session-history.ts";
import type { AgentConfig } from "../../src/agents.ts";
import type { AgentRegistryPaths } from "../../src/agent-registry.ts";
function makeTmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-simple-agents-extensions-index-"));
}

// One job tree per test, handed to every factory that test builds: the process
// hub is global state, so tests sharing it would see each other's notes,
// published lists and subscribers.
let testTreeHub: JobTreeHub = createJobTreeHub();
beforeEach(() => {
  testTreeHub = createJobTreeHub();
});

function extensionFactory(
  pi: Parameters<typeof extensionFactoryDefault>[0],
  createModelRuntime?: Parameters<typeof extensionFactoryDefault>[1],
  createSession?: Parameters<typeof extensionFactoryDefault>[2],
  pathsOverride?: Parameters<typeof extensionFactoryDefault>[3],
): Promise<void> {
  return extensionFactoryDefault(pi, createModelRuntime, createSession, pathsOverride, testTreeHub);
}

const fakeTheme = {
  fg: (c: string, t: string) => `<${c}>${t}</${c}>`,
  bold: (t: string) => `<b>${t}</b>`,
  bg: (c: string, t: string) => `<bg:${c}>${t}</bg:${c}>`,
};

function textOf(component: unknown): string {
  return (component as { text: string }).text;
}

// Minimal no-op stand-ins for the registrations the factory makes at setup
// time (background-jobs wiring: /subagents, the subagent-result renderer,
// and the three pi.on() lifecycle handlers) — every test loads the real
// factory, so every test's fake `pi` needs these even if it never inspects
// them. Tests that DO need to inspect them use makeFakePi() below instead.
function loadExtensionFakePi() {
  return {
    registerTool: (_cfg: any) => {},
    registerCommand: (_name: string, _opts: any) => {},
    registerMessageRenderer: (_type: string, _renderer: any) => {},
    on: (_event: string, _handler: any) => () => {},
    sendMessage: (_message: unknown, _options?: unknown) => {},
  };
}

async function loadExtension(createModelRuntime?: () => Promise<ModelRuntime>, pathsOverride?: AgentRegistryPaths): Promise<any> {
  // Keyed by tool name: the factory registers the subagent tool and the
  // subagent_job tool, and ~19 call sites here want the former.
  const tools = new Map<string, any>();
  const fakePi = {
    ...loadExtensionFakePi(),
    registerTool: (cfg: any) => {
      tools.set(cfg.name, cfg);
    },
  } as unknown as ExtensionAPI;
  await extensionFactory(fakePi, createModelRuntime, undefined, pathsOverride);
  return tools.get("subagent");
}

// Richer fake that captures every registration, for the wiring tests that
// need to inspect or invoke the registered command/renderer/handlers
// directly instead of just the tool definition.
function makeFakePi() {
  const commands = new Map<string, { description?: string; handler: (args: string, ctx: any) => Promise<void> }>();
  const messageRenderers = new Map<string, (...args: any[]) => unknown>();
  const handlers = new Map<string, (...args: any[]) => unknown>();
  const sentMessages: Array<{ message: unknown; options: unknown }> = [];
  const appendUsageCalls: unknown[] = [];
  const tools = new Map<string, any>();
  return {
    registerTool: (cfg: any) => {
      tools.set(cfg.name, cfg);
    },
    registerCommand: (name: string, opts: any) => commands.set(name, opts),
    registerMessageRenderer: (type: string, renderer: any) => messageRenderers.set(type, renderer),
    on: (event: string, handler: any) => {
      handlers.set(event, handler);
      return () => handlers.delete(event);
    },
    sendMessage: (message: unknown, options?: unknown) => sentMessages.push({ message, options }),
    // Host usage seam: the wiring records each settled job's attested spend
    // through pi.appendUsage(); tests read the recorded calls here.
    appendUsage: (record: unknown) => appendUsageCalls.push(record),
    // Host settings seam: the peek overlay's render prefs read
    // hideThinkingBlock through pi.getSettings(); tests that need a specific
    // value override this in place.
    getSettings: () => ({}),
    commands,
    messageRenderers,
    handlers,
    sentMessages,
    appendUsageCalls,
    // Every registered tool, keyed by name (the job tool's tests need it).
    tools,
    get tool() {
      return tools.get("subagent");
    },
  };
}

function fakeAgentSession(finalText: string) {
  return {
    getAllTools: () => [],
    bindExtensions: async () => {},
    extensionRunner: { hasHandlers: () => false, emit: async () => {} },
    subscribe: () => () => {},
    prompt: async () => {},
    getLastAssistantText: () => finalText,
    getContextUsage: () => undefined,
    dispose: () => {},
    abort: () => {},
  };
}

function fakeExecuteCtx(overrides: { hasUI?: boolean; signal?: AbortSignal; cwd?: string; sessionFile?: string; isProjectTrusted?: () => boolean } = {}) {
  const notifications: Array<{ message: string; type?: string }> = [];
  const setStatusCalls: Array<{ key: string; text: string | undefined }> = [];
  return {
    cwd: overrides.cwd ?? process.cwd(),
    mode: "tui" as const,
    hasUI: overrides.hasUI ?? true,
    signal: overrides.signal,
    // Host trust switch for project-local `.pi/agents` discovery; absent in
    // the fakes that predate it, which reads as "no trust" exactly as the
    // host's own untrusted default does.
    isProjectTrusted: overrides.isProjectTrusted,
    // sessionFile feeds the retry/continue tool path, whose first guard is a
    // persisted caller session; undefined = not persisted yet.
    sessionManager: { getSessionFile: () => overrides.sessionFile, getEntries: () => [] },
    ui: {
      notify: (message: string, type?: string) => notifications.push({ message, type }),
      setWidget: (_key: string, _lines: unknown, _opts?: unknown) => {},
      setStatus: (key: string, text: string | undefined) => setStatusCalls.push({ key, text }),
      theme: fakeTheme,
    },
    notifications,
    setStatusCalls,
  };
}

function fakeCommandCtx(overrides: { hasUI?: boolean; sessionFile?: string; entries?: unknown[]; cwd?: string; isProjectTrusted?: () => boolean } = {}) {
  const notifications: Array<{ message: string; type?: string }> = [];
  const setStatusCalls: Array<{ key: string; text: string | undefined }> = [];
  return {
    hasUI: overrides.hasUI ?? true,
    signal: undefined,
    cwd: overrides.cwd ?? process.cwd(),
    isProjectTrusted: overrides.isProjectTrusted,
    // /subagents session reads the session through the same interface the
    // real host ctx exposes; undefined = not persisted yet. getEntries
    // feeds the Main Session block; default empty (host sessions start
    // with at least a header, but the zero-Main layout is what renders).
    sessionManager: { getSessionFile: () => overrides.sessionFile, getEntries: () => overrides.entries ?? [] },
    ui: {
      notify: (message: string, type?: string) => notifications.push({ message, type }),
      setWidget: (_key: string, _lines: unknown, _opts?: unknown) => {},
      setStatus: (key: string, text: string | undefined) => setStatusCalls.push({ key, text }),
      theme: fakeTheme,
    },
    notifications,
    setStatusCalls,
  };
}

function makeAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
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

// Bounded poll: the launch ack returns before the background job reaches
// createSession, so agentDir-observation tests must wait for the capture.
async function waitFor(predicate: () => boolean, timeoutMs: number, label: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  return new Promise<void>((resolve, reject) => {
    const check = () => {
      if (predicate()) return resolve();
      if (Date.now() > deadline) return reject(new Error(`${label} was not met within ${timeoutMs}ms`));
      setTimeout(check, 0);
    };
    check();
  });
}

// Hermetic wiring fixture: one tmpdir per test, laid out exactly like the
// real home it replaces — <home>/.pi/agent/agents/scout.md (name +
// description only, nothing else), <home>/.pi/agent/settings.json (user
// settings, empty) — plus an empty project <home>/.pi/settings.json at the
// fixture cwd, because the registry derives project settings from the
// context's cwd. The entry's pathsOverride seam (the factory's 4th param)
// and the entry-derived homeDir (nested loader) both follow this layout, so
// no wiring test reads the real ~/.pi/agent.
function makeAgentFixture(t: { after: (fn: () => void) => void }): {
  paths: AgentRegistryPaths;
  cwd: string;
  homeDir: string;
} {
  const home = makeTmpDir();
  fs.mkdirSync(path.join(home, ".pi", "agent", "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(home, ".pi", "agent", "agents", "scout.md"),
    "---\nname: scout\ndescription: hermetic fixture scout for wiring tests\n---\n",
    "utf8",
  );
  fs.writeFileSync(path.join(home, ".pi", "agent", "settings.json"), "{}", "utf8");
  fs.writeFileSync(path.join(home, ".pi", "settings.json"), "{}", "utf8");
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  return {
    paths: {
      agentsDir: path.join(home, ".pi", "agent", "agents"),
      userSettingsPath: path.join(home, ".pi", "agent", "settings.json"),
    },
    cwd: home,
    homeDir: home,
  };
}

// (S16) Smoke-level only: full schema-shape assertions belong to
// test/unit/schema-consistency.test.ts (Bucket 4); this just confirms the
// tools/skills keys exist at the top level and agent/task are required.
test("SubagentParams: has tools/skills keys and requires agent/task", () => {
  const props = SubagentParams.properties;
  assert.ok("tools" in props);
  assert.ok("skills" in props);
  assert.deepEqual([...SubagentParams.required].sort(), ["agent", "task"]);
});

// Characterization: pins the exact JSON schema this tool reports to the
// model, byte for byte — externally observable (it's what the model sees),
// so it must not change even though its TS source does. Regenerated for
// 1.0.0's required agent/task, no `tasks` key.
test("SubagentParams: emitted JSON schema is pinned", () => {
  assert.equal(JSON.stringify(SubagentParams), "{\"type\":\"object\",\"required\":[\"agent\",\"task\"],\"properties\":{\"agent\":{\"type\":\"string\"},\"task\":{\"type\":\"string\"},\"model\":{\"type\":\"string\",\"description\":\"Optional model override in \\\"provider/modelId\\\" form (e.g. \\\"anthropic/claude-opus-4-8\\\"). Takes precedence over the agent's configured model.\"},\"tools\":{\"type\":\"array\",\"items\":{\"type\":\"string\"},\"description\":\"Optional tool whitelist for this invocation only. Replaces the agent's configured tools entirely (no merge). pi tool names, including MCP tools as mcp__<server>__<tool>; `*` matches any characters (e.g. mcp__mde-build__*). Claude Code tool-name aliases are not mapped here.\"},\"skills\":{\"type\":\"array\",\"items\":{\"type\":\"string\"},\"description\":\"Optional skill whitelist for this invocation only. Replaces the agent's configured skills entirely (no merge).\"},\"thinking\":{\"type\":\"string\",\"description\":\"Optional per-invocation thinking-level override (e.g. \\\"off\\\", \\\"minimal\\\", \\\"low\\\", \\\"medium\\\", \\\"high\\\", \\\"xhigh\\\", \\\"max\\\"). Takes precedence over the agent's configured thinking level. An unrecognized level is warned and ignored at run time, falling back to the agent's configured level. Omit to inherit.\"},\"maxTurns\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":100,\"description\":\"Optional per-invocation maxTurns override (1-100). Limits the number of model turns (one turn = one model response + its tool batch) before the run settles as an error. Takes precedence over the agent's configured maxTurns. Omit to inherit.\"},\"timeoutMs\":{\"type\":\"integer\",\"minimum\":1,\"maximum\":86400000,\"description\":\"Optional per-invocation timeout override, in milliseconds (max 86400000, i.e. 24 hours — values above this are clamped with a warning). Limits how long the run's prompt execution may take before it settles as an error. Takes precedence over the agent's configured timeoutMs. Omit to inherit.\"}}}");
});

// (a)
test("execute: missing agent/task returns validateSubagentParams' own error message as isError", async () => {
  const captured = await loadExtension();

  const expected = validateSubagentParams({});
  assert.equal(expected.ok, false);
  const expectedError = (expected as { ok: false; error: string }).error;

  const result = await captured.execute("call-1", {}, undefined, undefined, {});

  assert.equal(result.isError, true);
  assert.deepEqual(result.content, [{ type: "text", text: expectedError }]);
});

// (b)
test("execute: unknown agent name returns isError with resolveAgent's unknown-agent message", async (t) => {
  const fixture = makeAgentFixture(t);
  const captured = await loadExtension(undefined, fixture.paths);

  const result = await captured.execute(
    "call-2",
    { agent: "definitely-not-a-real-agent-name-xyz", task: "x" },
    undefined,
    undefined,
    { cwd: fixture.cwd },
  );

  assert.equal(result.isError, true);
  const text = result.content[0].text as string;
  assert.match(text, /Unknown agent: definitely-not-a-real-agent-name-xyz/);
});

test("factory: pathsOverride points the agent registry at the fixture paths (hermetic wiring seam)", async (t) => {
  const fixture = makeAgentFixture(t);
  const captured = await loadExtension(undefined, fixture.paths);

  // The tool description is built from the factory's setup registry.load;
  // if the override were ignored it would reflect the real ~/.pi/agent (or
  // contain no agents at all on a clean machine), not the fixture scout.
  assert.match(captured.description, /hermetic fixture scout for wiring tests/);
});

// (c)
test("renderCall: argsComplete=false renders title only — never per-agent params, regardless of registry.peek", async () => {
  const captured = await loadExtension();

  const args = { agent: "scout", task: "Find X" };
  const context = { cwd: "/some/realistic/project/path", argsComplete: false };

  const component = captured.renderCall(args, fakeTheme, context);
  const rendered = textOf(component);

  const expected = buildSubagentCallText(args, fakeTheme, new Map());
  assert.equal(rendered, expected);
  assert.doesNotMatch(rendered, /model:|thinking:|tools:/);
});

test("renderCall: context.expanded=true renders the expanded call text with the full task", async () => {
  const captured = await loadExtension();

  const args = { agent: "scout", task: "Line one\nLine two" };
  const context = { cwd: "/some/realistic/project/path", argsComplete: false, expanded: true };

  const rendered = textOf(captured.renderCall(args, fakeTheme, context));

  assert.equal(rendered, buildSubagentCallText(args, fakeTheme, new Map(), true));
  assert.match(rendered, /Line two/);
});

test("renderCall: a settings.json agentOverrides model renders with the (settings.json) provenance label", async (t) => {
  const fixture = makeAgentFixture(t);
  // Written BEFORE the factory loads: the registry's 5 s TTL cache makes a
  // later write masked by the setup's own discovery load.
  fs.writeFileSync(
    path.join(fixture.homeDir, ".pi", "settings.json"),
    JSON.stringify({ "pi-simple-agents": { agentOverrides: { scout: { model: "anthropic/claude-opus-4-8" } } } }),
    "utf8",
  );
  const pi = makeFakePi();
  const createSession = async () => ({ session: fakeAgentSession("done") as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  // One real call populates registry.peek(cwd) for the render context.
  await pi.tool.execute("call-prov", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  await waitUntil(() => pi.sentMessages.length > 0); // the run settled

  const rendered = textOf(pi.tool.renderCall({ agent: "scout", task: "x" }, fakeTheme, { cwd: fixture.cwd, argsComplete: true }));

  // The whole chain settings.json → applyOverrides → AgentConfig.settingsFields
  // → formatAgentParams, rendered.
  assert.match(rendered, /model: anthropic\/claude-opus-4-8 \(settings\.json\)/);
  assert.match(rendered, /thinking: none \u00b7 tools:/);
});

// (d) renderResult's generic {error}/no-details passthrough is unchanged
// from before background jobs existed — still delegates to
// buildSubagentResultText with progress/runs always undefined now (the old
// `{progress}`/`{runId,runs,results}` tool-result shapes are gone; that data
// now lives on the completion *message*, tested separately below).
test("renderResult: no details renders an empty Text without throwing", async () => {
  const captured = await loadExtension();

  const result = { content: [], details: undefined, isError: false };
  const options = { expanded: false, isPartial: false };

  const component = captured.renderResult(result, options, fakeTheme, {});
  assert.equal(textOf(component), "");
});

test("renderResult: {error} details, collapsed, renders nothing (same generic passthrough as before)", async () => {
  const captured = await loadExtension();

  const result = { content: [{ type: "text" as const, text: "boom" }], details: { error: "boom" }, isError: true };
  const options = { expanded: false, isPartial: false };

  const component = captured.renderResult(result, options, fakeTheme, {});
  assert.equal(textOf(component), "");
});

test("renderResult: {error} details, expanded, renders the divider + content", async () => {
  const captured = await loadExtension();

  const result = { content: [{ type: "text" as const, text: "boom" }], details: { error: "boom" }, isError: true };
  const options = { expanded: true, isPartial: false };

  const component = captured.renderResult(result, options, fakeTheme, {});
  const expected = buildSubagentResultText(
    { expanded: true, content: "boom", run: undefined },
    fakeTheme,
  );
  assert.equal(textOf(component), expected);
});

// (d-ack) the new launch-ack branch: collapsed shows a one-line dim summary
// naming the job id, expanded shows the ack text itself.
test("renderResult: ack details ({jobId}), collapsed, shows a one-line summary naming the job id", async () => {
  const captured = await loadExtension();

  const result = {
    content: [{ type: "text" as const, text: "Started background subagent job S1003:\n..." }],
    details: { jobId: "S1003", runId: "call-1", task: { agent: "scout", task: "x" } },
    isError: false,
  };
  const options = { expanded: false, isPartial: false };

  const component = captured.renderResult(result, options, fakeTheme, {});
  const rendered = textOf(component);
  assert.match(rendered, /S1003/);
  assert.match(rendered, /\/subagents/);
  assert.doesNotMatch(rendered, /Started background/);
});

test("renderResult: ack details ({jobId}), expanded, shows the full ack content", async () => {
  const captured = await loadExtension();

  const ackText = "Started background subagent job S1003:\n- scout: x\nThe result will be delivered automatically...";
  const result = {
    content: [{ type: "text" as const, text: ackText }],
    details: { jobId: "S1003", runId: "call-1", task: { agent: "scout", task: "x" } },
    isError: false,
  };
  const options = { expanded: true, isPartial: false };

  const component = captured.renderResult(result, options, fakeTheme, {});
  assert.equal(textOf(component), ackText);
});

// (wiring) the factory registers the full background-jobs surface: the
// subagents command, the subagent-result message renderer, and the three
// lifecycle handlers the settle barrier / headless cleanup / shutdown rely
// on. Exercised here instead of only reading the source so a future removal
// of any one registration fails a test, not just a code review.
test("wiring: registers the subagents command, the subagent-result message renderer, and the lifecycle handlers", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  assert.ok(pi.commands.has("subagents"));
  assert.ok(pi.messageRenderers.has("subagent-result"));
  assert.ok(pi.handlers.has("agent_before_settle"));
  assert.ok(pi.handlers.has("agent_settled"));
  assert.ok(pi.handlers.has("session_shutdown"));
});

test("wiring: /subagents list with no running jobs reports the empty-list message", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("list", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.match(ctx.notifications[0].message, /No background subagent jobs/);
});

test("wiring: bare /subagents prints the help text, and 'list' does the listing", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const helpCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("", helpCtx);
  assert.equal(helpCtx.notifications.length, 1);
  assert.equal(helpCtx.notifications[0].type, "info");
  assert.match(helpCtx.notifications[0].message, /\/subagents subcommands:/);

  const helpExplicitCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("help", helpExplicitCtx);
  assert.match(helpExplicitCtx.notifications[0].message, /\/subagents subcommands:/);

  const listCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("list", listCtx);
  assert.match(listCtx.notifications[0].message, /No background subagent jobs/);
});

test("wiring: /subagents cancel <unknown-id> reports not-found as a warning", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("cancel S9999", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.match(ctx.notifications[0].message, /S9999/);
  assert.equal(ctx.notifications[0].type, "warning");
});

test("wiring: /subagents clear with no finished jobs reports nothing to clear", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("clear", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.match(ctx.notifications[0].message, /No finished jobs/);
});

test("wiring: /subagents status <unknown-id> reports not-found as a warning (shared wording)", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("status S9999", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.equal(ctx.notifications[0].message, jobNotFoundText("S9999"));
});

test("wiring: bare 'status' with no jobs reports the empty-registry message (auto-resolve none)", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("status", ctx);
  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "info");
  assert.match(ctx.notifications[0].message, /No background subagent jobs/);
});

test("wiring: bare 'status' auto-picks the single active job and renders its status text", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners } = hangingStreamingSession();
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const result = await pi.tool.execute("call-status-auto", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (result.details as { jobId: string }).jobId;
  await waitUntil(() => listeners.length > 0);

  const statusCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("status", statusCtx);
  assert.equal(statusCtx.notifications.length, 1);
  assert.equal(statusCtx.notifications[0].type, "info");
  assert.match(statusCtx.notifications[0].message, new RegExp(`^${jobId} running`));
  assert.match(statusCtx.notifications[0].message, /activity: waiting/);

  await settleRunningJob(pi, jobId);
});

test("wiring: bare 'status' with only settled jobs shows the newest settled one", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const createSession = async () => ({ session: fakeAgentSession("done") as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const result = await pi.tool.execute("call-status-settled", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (result.details as { jobId: string }).jobId;
  await waitUntil(() => pi.sentMessages.length > 0); // the run settled and delivered

  const statusCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("status", statusCtx);
  assert.equal(statusCtx.notifications.length, 1);
  assert.equal(statusCtx.notifications[0].type, "info");
  assert.match(statusCtx.notifications[0].message, new RegExp(`^${jobId} completed`));
  assert.match(statusCtx.notifications[0].message, /success/);
});

test("wiring: bare 'cancel' auto-cancels the single active job (notification + state flips to cancelling)", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners } = hangingStreamingSession();
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const result = await pi.tool.execute("call-cancel-auto", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (result.details as { jobId: string }).jobId;
  await waitUntil(() => listeners.length > 0);

  const cancelCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("cancel", cancelCtx);
  assert.equal(cancelCtx.notifications.length, 1);
  assert.equal(cancelCtx.notifications[0].type, "info");
  assert.match(cancelCtx.notifications[0].message, new RegExp(`Cancelling job ${jobId}`));

  // The job actually flipped to cancelling: the list view shows the state.
  const listCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("list", listCtx);
  assert.match(listCtx.notifications[0].message, new RegExp(`${jobId} cancelling`));

  await waitUntil(() => pi.sentMessages.length > 0);
});

test("wiring: bare 'cancel' with no running jobs warns 'No running jobs to cancel.'", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("cancel", ctx);
  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.equal(ctx.notifications[0].message, "No running jobs to cancel.");
});

// --- /subagents steer|followUp wiring ---

test("wiring: /subagents steer <unknown-id> reports not-found as a warning (shared wording)", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("steer S9999 do the thing", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.equal(ctx.notifications[0].message, jobNotFoundText("S9999"));
});

test("wiring: bare 'steer'/'followUp' with no message is a usage error", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const steerCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("steer", steerCtx);
  assert.equal(steerCtx.notifications.length, 1);
  assert.equal(steerCtx.notifications[0].type, "warning");
  assert.equal(steerCtx.notifications[0].message, "Usage: /subagents steer <id>? <message>");

  const followUpCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("followUp", followUpCtx);
  assert.equal(followUpCtx.notifications.length, 1);
  assert.equal(followUpCtx.notifications[0].type, "warning");
  assert.equal(followUpCtx.notifications[0].message, "Usage: /subagents followUp <id>? <message>");
});

test("wiring: bare 'steer'/'followUp' with a message but no running jobs warns verb-appropriately", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const steerCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("steer hurry", steerCtx);
  assert.equal(steerCtx.notifications.length, 1);
  assert.equal(steerCtx.notifications[0].type, "warning");
  assert.equal(steerCtx.notifications[0].message, "No running jobs to steer.");

  const followUpCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("followUp again", followUpCtx);
  assert.equal(followUpCtx.notifications.length, 1);
  assert.equal(followUpCtx.notifications[0].type, "warning");
  assert.equal(followUpCtx.notifications[0].message, "No running jobs to follow up on.");
});

test("wiring: /subagents steer <id> <msg> on a running job injects through the live session", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners, steerCalls, followUpCalls } = hangingStreamingSession();
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const result = await pi.tool.execute("call-steer", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (result.details as { jobId: string }).jobId;
  // listeners.length > 0 implies onSessionReady fired too: the tap sits
  // after subscribe, in the same synchronous continuation.
  await waitUntil(() => listeners.length > 0);

  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler(`steer ${jobId} change course`, ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "info");
  assert.equal(ctx.notifications[0].message, `Steering message queued for job ${jobId}.`);
  assert.deepEqual(steerCalls, ["change course"]);
  assert.deepEqual(followUpCalls, []); // the verb picks its own method

  await settleRunningJob(pi, jobId);
});

test("wiring: /subagents followUp <id> <msg> on a running job queues through the live session", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners, steerCalls, followUpCalls } = hangingStreamingSession();
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const result = await pi.tool.execute("call-followup", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (result.details as { jobId: string }).jobId;
  await waitUntil(() => listeners.length > 0);

  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler(`followUp ${jobId} one more thing`, ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "info");
  assert.equal(ctx.notifications[0].message, `Follow-up queued for job ${jobId} \u2014 the job settles only after it is processed.`);
  assert.deepEqual(followUpCalls, ["one more thing"]);
  assert.deepEqual(steerCalls, []);

  await settleRunningJob(pi, jobId);
});

test("wiring: bare 'steer <message>' auto-targets the single active job", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners, steerCalls } = hangingStreamingSession();
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const result = await pi.tool.execute("call-steer-auto", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (result.details as { jobId: string }).jobId;
  await waitUntil(() => listeners.length > 0);

  // One token after the verb: that token is the message, the target
  // auto-resolves to the single active job (same rule as bare cancel).
  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("steer hurry", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "info");
  // Auto-resolved success names the resolved id, so the user sees where the
  // message went.
  assert.equal(ctx.notifications[0].message, `Steering message queued for job ${jobId}.`);
  assert.deepEqual(steerCalls, ["hurry"]);

  await settleRunningJob(pi, jobId);
});

test("wiring: bare 'steer'/'followUp' with several active jobs ask for an id, newest-first", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  // One fresh hanging session per launch: two independent active jobs.
  const launched: ReturnType<typeof hangingStreamingSession>[] = [];
  const createSession = async () => {
    const hanging = hangingStreamingSession();
    launched.push(hanging);
    return { session: hanging.session } as any;
  };
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const launchCtx = fakeExecuteCtx({ cwd: fixture.cwd });
  const r1 = await pi.tool.execute("call-inject-multi-a", { agent: "scout", task: "x" }, undefined, undefined, launchCtx);
  const jobA = (r1.details as { jobId: string }).jobId;
  await waitUntil(() => launched.length > 0 && launched[0].listeners.length > 0);
  const r2 = await pi.tool.execute("call-inject-multi-b", { agent: "scout", task: "x" }, undefined, undefined, launchCtx);
  const jobB = (r2.details as { jobId: string }).jobId;
  await waitUntil(() => launched.length > 1 && launched[1].listeners.length > 0);

  for (const args of ["steer hurry", "followUp again"]) {
    const ctx = fakeCommandCtx();
    await pi.commands.get("subagents")!.handler(args, ctx);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0].type, "info");
    assert.match(ctx.notifications[0].message, /Several jobs running \u2014 specify an id: /);
    const message = ctx.notifications[0].message;
    assert.ok(message.includes(jobA) && message.includes(jobB), `ids listed: ${message}`);
    assert.ok(message.indexOf(jobB) < message.indexOf(jobA)); // list() is newest-first
  }

  // Settle both jobs so the test process can exit.
  await pi.commands.get("subagents")!.handler(`cancel ${jobB}`, fakeCommandCtx());
  await waitUntil(() => pi.sentMessages.length >= 1);
  await pi.commands.get("subagents")!.handler(`cancel ${jobA}`, fakeCommandCtx());
  await waitUntil(() => pi.sentMessages.length >= 2);
});

test("wiring: /subagents steer on a settled job warns 'already completed — nothing to steer'", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const createSession = async () => ({ session: fakeAgentSession("done") as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const result = await pi.tool.execute("call-steer-settled", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (result.details as { jobId: string }).jobId;
  await waitUntil(() => pi.sentMessages.length > 0); // the run settled and delivered

  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler(`steer ${jobId} more`, ctx);
  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.equal(ctx.notifications[0].message, `Job ${jobId} is already completed \u2014 nothing to steer.`);
});

test("wiring: bare 'status' and 'cancel' with several active jobs ask for an id, newest-first", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  // One fresh hanging session per launch: two independent active jobs.
  const launched: ReturnType<typeof hangingStreamingSession>[] = [];
  const createSession = async () => {
    const hanging = hangingStreamingSession();
    launched.push(hanging);
    return { session: hanging.session } as any;
  };
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const launchCtx = fakeExecuteCtx({ cwd: fixture.cwd });
  const r1 = await pi.tool.execute("call-multi-a", { agent: "scout", task: "x" }, undefined, undefined, launchCtx);
  const jobA = (r1.details as { jobId: string }).jobId;
  await waitUntil(() => launched.length > 0 && launched[0].listeners.length > 0);
  const r2 = await pi.tool.execute("call-multi-b", { agent: "scout", task: "x" }, undefined, undefined, launchCtx);
  const jobB = (r2.details as { jobId: string }).jobId;
  await waitUntil(() => launched.length > 1 && launched[1].listeners.length > 0);

  for (const args of ["status", "cancel"]) {
    const ctx = fakeCommandCtx();
    await pi.commands.get("subagents")!.handler(args, ctx);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0].type, "info");
    assert.match(ctx.notifications[0].message, /Several jobs running \u2014 specify an id: /);
    const message = ctx.notifications[0].message;
    assert.ok(message.includes(jobA) && message.includes(jobB), `ids listed: ${message}`);
    // list() is newest-first, so the newest job (launched last) comes first.
    assert.ok(message.indexOf(jobB) < message.indexOf(jobA));
  }

  // Settle both jobs so the test process can exit.
  await pi.commands.get("subagents")!.handler(`cancel ${jobB}`, fakeCommandCtx());
  await waitUntil(() => pi.sentMessages.length >= 1);
  await pi.commands.get("subagents")!.handler(`cancel ${jobA}`, fakeCommandCtx());
  await waitUntil(() => pi.sentMessages.length >= 2);
});

// A nested session whose prompt hangs (so the job stays running) and whose
// subscribe() keeps the listeners, so the test can drive the same session
// events the real coding-agent session emits during a run. abort() resolves
// the prompt like the real session does, so cancelling the job at the end of
// a test settles the run (eventually releasing the 10-min prompt-timeout
// timer) instead of leaving the test process hanging until it fires. steer()
// and followUp() record their messages (the surface /subagents steer|followUp
// injects through) and return the "queued" disposition; neither unblocks the
// prompt — a steering message redirects the run, it does not end it.
function hangingStreamingSession() {
  const listeners: Array<(event: any) => void> = [];
  const steerCalls: string[] = [];
  const followUpCalls: string[] = [];
  let unblockPrompt: (() => void) | undefined;
  const session = {
    getAllTools: () => [],
    bindExtensions: async () => {},
    extensionRunner: { hasHandlers: () => false, emit: async () => {} },
    subscribe: (listener: (event: any) => void) => {
      listeners.push(listener);
      return () => {};
    },
    prompt: () => new Promise<void>((resolve) => { unblockPrompt = resolve; }),
    getLastAssistantText: () => "",
    getContextUsage: () => ({ tokens: 500, contextWindow: 200000, percent: 0.25 }),
    dispose: () => {},
    abort: () => { unblockPrompt?.(); },
    steer: async (message: string) => { steerCalls.push(message); return "queued" as const; },
    followUp: async (message: string) => { followUpCalls.push(message); return "queued" as const; },
  } as any;
  const emit = (events: any[]) => listeners.forEach((listener) => events.forEach((event) => listener(event)));
  return { session, emit, listeners, steerCalls, followUpCalls };
}

// Settles a still-hanging job created against hangingStreamingSession so the
// test process can exit: cancels through the command handler (user cancel)
// and waits for the run to settle and deliver.
async function settleRunningJob(pi: ReturnType<typeof makeFakePi>, jobId: string): Promise<void> {
  await pi.commands.get("subagents")!.handler(`cancel ${jobId}`, fakeCommandCtx());
  await waitUntil(() => pi.sentMessages.length > 0);
}

test("wiring: end-to-end — a real job's stream phases, tools, and usage reach the widget and /subagents status", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners, emit } = hangingStreamingSession();
  // getModel resolves a fake model: the entry derives the nested loader's
  // homeDir from pathsOverride, and the fixture scout has no model, so no
  // real model resolution happens — this test's subject is stream phases.
  const modelRuntime = { isUsingSubscription: () => false, getModel: () => ({ fake: true }) } as unknown as ModelRuntime;
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  const widgetLines: Array<string[] | undefined> = [];
  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  (ctx.ui as any).setWidget = (_key: string, lines: string[] | undefined) => widgetLines.push(lines);

  const result = await pi.tool.execute("call-7", { agent: "scout", task: "think then act" }, undefined, undefined, ctx);
  const jobId = (result.details as { jobId: string }).jobId;

  // The run starts on a later microtask; wait until the nested session is
  // actually subscribed before driving its events.
  await waitUntil(() => listeners.length > 0);

  // Same dispatch order a real run produces: thinking delta, then a tool
  // executes (activity: read), then an assistant message settles with usage.
  emit([
    { type: "message_update", message: {}, assistantMessageEvent: { type: "thinking_delta", delta: "hm", partial: {} } },
    { type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.ts" } },
    { type: "message_end", message: { role: "assistant", provider: "anthropic", usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cost: { total: 0.005 } } } },
  ]);

  // Widget shows the running job with the tool word (running tool wins).
  const liveWidget = widgetLines.at(-1);
  assert.ok(liveWidget);
  assert.match(liveWidget.find((l) => l.includes(jobId))!, /<dim>read<\/dim>/);

  // /subagents status reports the live extras the list view lacks.
  const statusCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler(`status ${jobId}`, statusCtx);
  const statusText = statusCtx.notifications.at(-1)!.message;
  assert.match(statusText, new RegExp(`^${jobId} running`));
  assert.match(statusText, /activity: read/);
  assert.match(statusText, /tool: read a\.ts/);
  assert.match(statusText, /usage: /);
  assert.match(statusText, /\$0\.005/);

  await settleRunningJob(pi, jobId);
});

test("wiring: end-to-end — no UI events yet, a just-launched job status shows waiting", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session } = hangingStreamingSession();
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  const result = await pi.tool.execute("call-8", { agent: "scout", task: "x" }, undefined, undefined, ctx);
  const jobId = (result.details as { jobId: string }).jobId;

  const statusCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler(`status ${jobId}`, statusCtx);
  const statusText = statusCtx.notifications.at(-1)!.message;
  assert.match(statusText, new RegExp(`^${jobId} running`));
  assert.match(statusText, /activity: waiting/);

  await settleRunningJob(pi, jobId);
});

test("wiring: session_shutdown does not throw even with no jobs ever started", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const ctx = fakeCommandCtx();
  await assert.doesNotReject(() => Promise.resolve(pi.handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx)));
});

test("wiring: agent_before_settle resolves immediately when the context has a UI", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const ctx = fakeCommandCtx({ hasUI: true });
  await assert.doesNotReject(() =>
    Promise.resolve(pi.handlers.get("agent_before_settle")!({ type: "agent_before_settle" }, ctx)),
  );
});

// (wiring) deliverJobResult is the job registry's onSettled hook, pulled out
// to its own exported function precisely so this delivery wiring \u2014 build the
// completion message, hand it to pi.sendMessage with the right options \u2014 is
// testable without a real job ever running and settling.
function settledJobOf(overrides: Partial<SettledJob> = {}): SettledJob {
  const base: JobSnapshot = {
    id: "S1001",
    runId: "call-1",
    startedAt: 1000,
    task: { agent: "scout", task: "x" },
    progress: { agent: "scout", runningTools: [], history: [], done: true },
    state: { status: "completed", settledAt: 2000, result: { agent: "scout", task: "x", durationMs: 1, status: "success", finalText: "done" } },
  };
  return { ...base, ...overrides } as SettledJob;
}

test("deliverJobResult: completed job calls pi.sendMessage once with the built message and followUp options", () => {
  const sent: Array<{ message: unknown; options: unknown }> = [];
  const fakePi = { sendMessage: (message: unknown, options?: unknown) => sent.push({ message, options }) };

  const job = settledJobOf({
    state: {
      status: "completed", settledAt: 2000,
      result: { agent: "scout", task: "x", durationMs: 1, status: "success", finalText: "done" },
    },
  });
  deliverJobResult(fakePi, job);

  assert.equal(sent.length, 1);
  const { message, options } = sent[0] as { message: { customType: string; details: { jobId: string } }; options: unknown };
  assert.equal(message.customType, "subagent-result");
  assert.equal(message.details.jobId, "S1001");
  assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
});

test("deliverJobResult: cancelled job delivers with triggerTurn:false", () => {
  const sent: Array<{ message: unknown; options: unknown }> = [];
  const fakePi = { sendMessage: (message: unknown, options?: unknown) => sent.push({ message, options }) };

  const job = settledJobOf({
    state: {
      status: "cancelled", settledAt: 2000,
      result: { agent: "scout", task: "x", durationMs: 1, status: "error", error: "run was aborted" },
      reason: "user",
    },
  });
  deliverJobResult(fakePi, job);

  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0].options, { triggerTurn: false });
});

// (wiring) renderSubagentResultMessage: registered via pi.registerMessageRenderer,
// captured in makeFakePi()'s messageRenderers map. Exercises the Box+MouseRegion
// wrapping directly: render() produces the themed block, a simulated left click
// toggles its local expanded state independent of a parent rebuild.
test("wiring: the subagent-result message renderer renders a themed block and toggles on click", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const renderer = pi.messageRenderers.get("subagent-result")!;
  assert.ok(renderer);

  const message = {
    customType: "subagent-result",
    content: "Background subagent job S1001 finished \u2014 completed\n\nHello from scout",
    display: true as const,
    details: {
      jobId: "S1001", runId: "call-1", status: "completed",
      task: { agent: "scout", task: "x" },
      run: { agent: "scout", task: "x", durationMs: 1, status: "success" as const, finalText: "Hello from scout" },
      usage: undefined, isError: false,
    },
  };

  const collapsed = renderer(message as any, { expanded: false, outputPad: 1 }, fakeTheme as any);
  assert.ok(collapsed);
  const collapsedLines = (collapsed as any).render(80);
  assert.ok(Array.isArray(collapsedLines));
  assert.ok(!collapsedLines.join("\n").includes("Hello from scout"));

  const expanded = renderer(message as any, { expanded: true, outputPad: 1 }, fakeTheme as any);
  const expandedLines = (expanded as any).render(80);
  assert.ok(expandedLines.join("\n").includes("Hello from scout"));

  // Simulated left click toggles the freshly-constructed (collapsed) component
  // on its own, independent of any parent rebuild.
  const clickResult = (collapsed as any).handleMouse({
    type: "click", button: "left", x: 0, y: 0, screenX: 0, screenY: 0, width: 80, height: 1,
    shift: false, alt: false, ctrl: false,
  });
  assert.equal(clickResult?.handled, true);
  const afterClick = (collapsed as any).render(80);
  assert.ok(afterClick.join("\n").includes("Hello from scout"));
});

test("wiring: the subagent-result message renderer does not rebuild on repeated renders, rebuilds after click, and invalidate keeps content", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);
  const renderer = pi.messageRenderers.get("subagent-result")!;
  let themeCalls = 0;
  const countingTheme = {
    ...fakeTheme,
    fg: (c: string, t: string) => { themeCalls++; return (fakeTheme as any).fg(c, t); },
  };
  const message = {
    customType: "subagent-result",
    content: "Background subagent job S1001 finished \u2014 completed\n\nHello from scout",
    display: true as const,
    details: {
      jobId: "S1001", runId: "call-1", status: "completed",
      task: { agent: "scout", task: "x" },
      run: { agent: "scout", task: "x", durationMs: 1, status: "success" as const, finalText: "Hello from scout" },
      usage: undefined, isError: false,
    },
  };
  const component = renderer(message as any, { expanded: false, outputPad: 1 }, countingTheme as any) as any;

  const first = component.render(80);
  const afterFirst = themeCalls;
  const second = component.render(80);
  assert.ok(afterFirst > 0);
  assert.equal(themeCalls, afterFirst);
  assert.deepEqual(second, first);

  component.handleMouse({
    type: "click", button: "left", x: 0, y: 0, screenX: 0, screenY: 0, width: 80, height: 1,
    shift: false, alt: false, ctrl: false,
  });
  const clicked = component.render(80);
  assert.ok(themeCalls > afterFirst);
  assert.notDeepEqual(clicked, first);
  assert.ok(clicked.join("\n").includes("Hello from scout"));

  const beforeInvalidate = themeCalls;
  component.invalidate();
  const rebuilt = component.render(80);
  assert.ok(themeCalls > beforeInvalidate);
  assert.deepEqual(rebuilt, clicked);
});

// (wiring) A failed job's completion message carries the failed-shape details
// ({jobId, runId, status: "failed", task, isError: true} — no run/usage keys,
// per the SubagentJobMessageDetails union) and must render with the error
// background, like a failed native tool result.
test("wiring: the subagent-result message renderer styles a failed job with the error background and the failed title", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const renderer = pi.messageRenderers.get("subagent-result")!;
  assert.ok(renderer);

  const message = {
    customType: "subagent-result",
    // 1.2.0 remap: a failed job carries its errored run result.
    content: "Background subagent job S1002 finished \u2014 failed\n\nAgent \"scout\" failed: boom",
    display: true as const,
    details: {
      jobId: "S1002", runId: "call-2", status: "failed",
      task: { agent: "scout", task: "x" },
      run: { agent: "scout", task: "x", durationMs: 1, status: "error", error: "boom" },
      isError: true,
    },
  };

  const component = renderer(message as any, { expanded: false, outputPad: 1 }, fakeTheme as any);
  assert.ok(component);
  const lines = (component as any).render(80);
  const text = lines.join("\n");
  assert.ok(text.includes("<bg:toolErrorBg>"));
  assert.ok(!text.includes("toolSuccessBg"));
  // The remap's motivating fix: the collapsed title names the RUN outcome,
  // not the job lifecycle's "completed".
  assert.ok(text.includes("\u00b7 failed"));
  assert.ok(!text.includes("\u00b7 completed"));
});

test("wiring: the subagent-result message renderer styles an errored (infrastructure) job with no run", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const renderer = pi.messageRenderers.get("subagent-result")!;
  assert.ok(renderer);

  const message = {
    customType: "subagent-result",
    content: "Background subagent job S1003 finished \u2014 errored: boom",
    display: true as const,
    details: {
      jobId: "S1003", runId: "call-3", status: "errored",
      task: { agent: "scout", task: "x" },
      isError: true,
    },
  };

  const component = renderer(message as any, { expanded: false, outputPad: 1 }, fakeTheme as any);
  assert.ok(component);
  const text = (component as any).render(80).join("\n");
  assert.ok(text.includes("<bg:toolErrorBg>"));
  assert.ok(text.includes("\u00b7 errored"));
  assert.ok(!text.includes("\u00b7 completed"));
});

// (wiring, end-to-end) These tests inject a fake AgentSession through the
// default export's test-only 3rd param (createSessionOverride), so a real
// job can launch and settle without any network/model call \u2014 the only way
// to exercise execute()'s actual happy path and the lifecycle handlers'
// observable effects on a real (if fake-backed) job, rather than a synthetic
// SettledJob built by hand.
async function waitUntil(predicate: () => boolean, timeoutMs = 4000): Promise<void> {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitUntil timed out");
    await new Promise((r) => setTimeout(r, 5));
  }
}

// The completion messages (one per settled job) among everything pi.sendMessage
// received: the same channel now also carries subagent-question messages, so
// tests that look for a settlement select by customType and job id.
function completionMessagesOf(pi: ReturnType<typeof makeFakePi>, jobId: string) {
  return pi.sentMessages.filter((sent) => {
    const message = sent.message as { customType?: string; details?: { jobId?: string } };
    return message.customType === SUBAGENT_RESULT_MESSAGE_TYPE && message.details?.jobId === jobId;
  });
}

test("execute(): happy path returns the ack immediately, without waiting for the job; the job later delivers via pi.sendMessage", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const createSession = async () => ({ session: fakeAgentSession("hi from scout") as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  const result = await pi.tool.execute("call-1", { agent: "scout", task: "say hi" }, undefined, undefined, ctx);

  assert.equal(result.isError, false);
  assert.ok("jobId" in result.details);
  assert.match(result.content[0].text, /S\d+/);

  await waitUntil(() => pi.sentMessages.length > 0);
  const sent = pi.sentMessages[0] as { message: { details: { jobId: string; isError: boolean; run: unknown } }; options: unknown };
  assert.equal(sent.message.details.jobId, (result.details as { jobId: string }).jobId);
  assert.equal(sent.message.details.isError, false);
  assert.deepEqual(sent.options, { triggerTurn: true, deliverAs: "followUp" });
});

test("execute(): the launching tool call's own signal is not wired to the job \u2014 aborting it does not stop the job from completing (Q4)", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const createSession = async () => ({ session: fakeAgentSession("still here") as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const controller = new AbortController();
  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  const result = await pi.tool.execute("call-2", { agent: "scout", task: "x" }, controller.signal, undefined, ctx);
  controller.abort(); // abort right after launch, as Esc would

  await waitUntil(() => pi.sentMessages.length > 0);
  const sent = pi.sentMessages[0] as { message: { details: { jobId: string; status: string } } };
  assert.equal(sent.message.details.jobId, (result.details as { jobId: string }).jobId);
  assert.equal(sent.message.details.status, "completed"); // not "cancelled"
});

test("wiring: session_shutdown cancels running jobs, clears the widget, and suppresses further delivery", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  let resolvePrompt!: () => void;
  const session = fakeAgentSession("never reached");
  session.prompt = () => new Promise<void>((resolve) => (resolvePrompt = resolve));
  const createSession = async () => ({ session: session as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const widgetCalls: Array<string[] | undefined> = [];
  const ctx = fakeExecuteCtx({ hasUI: true, cwd: fixture.cwd });
  (ctx.ui as any).setWidget = (_key: string, lines: string[] | undefined) => widgetCalls.push(lines);

  // The launch itself already painted the job (start() announces the birth),
  // so whatever the run left is the last lines before dispose(). This test
  // only needs dispose()'s own unconditional setWidget(..., undefined) clear.
  await pi.tool.execute("call-3", { agent: "scout", task: "x" }, undefined, undefined, ctx);
  await waitUntil(() => resolvePrompt !== undefined); // let the chain actually reach prompt()

  await pi.handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
  assert.ok(widgetCalls.length > 0);
  assert.equal(widgetCalls.at(-1), undefined); // cleared, unconditionally, by widget.dispose()

  const sentBefore = pi.sentMessages.length;
  resolvePrompt(); // the run "finishes" only now, after shutdown
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(pi.sentMessages.length, sentBefore); // shutdown suppressed delivery

  const listCtx = fakeExecuteCtx({ cwd: fixture.cwd });
  await pi.commands.get("subagents")!.handler("list", listCtx);
  assert.match(listCtx.notifications.at(-1)!.message, /cancelled/);
});

test("wiring: the widget paints the job at launch, with no progress event from the child", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  // A run that never emits anything and never settles: the launch's own change
  // is the only signal the widget can possibly act on.
  const session = fakeAgentSession("never reached");
  session.prompt = () => new Promise<void>(() => {});
  const createSession = async () => ({ session: session as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const widgetLines: Array<string[] | undefined> = [];
  const ctx = fakeExecuteCtx({ hasUI: true, cwd: fixture.cwd });
  (ctx.ui as any).setWidget = (_key: string, lines: string[] | undefined) => widgetLines.push(lines);

  const result = await pi.tool.execute("call-launch", { agent: "scout", task: "paint me" }, undefined, undefined, ctx);
  const jobId = (result.details as { jobId: string }).jobId;

  const painted = widgetLines.filter((lines): lines is string[] => lines !== undefined).at(-1);
  assert.ok(painted !== undefined, `the widget received the launch: ${JSON.stringify(widgetLines)}`);
  assert.ok(
    painted.some((line) => line.includes(jobId)),
    `the painted line names ${jobId}: ${JSON.stringify(painted)}`,
  );

  await pi.handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
});

test("wiring: after session_shutdown another session's publish never repaints the released widget", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  // The wrapper hands every factory its own hub (testTreeHub per test), so this
  // case reuses it instead of a hub of its own.
  const session = fakeAgentSession("never reached");
  session.prompt = () => new Promise<void>(() => {});
  const createSession = async () => ({ session: session as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const widgetLines: Array<string[] | undefined> = [];
  const ctx = fakeExecuteCtx({ hasUI: true, cwd: fixture.cwd });
  (ctx.ui as any).setWidget = (_key: string, lines: string[] | undefined) => widgetLines.push(lines);

  await pi.tool.execute("call-x", { agent: "scout", task: "x" }, undefined, undefined, ctx);
  assert.ok(widgetLines.some((lines) => lines !== undefined), "the launch painted the job");

  await pi.handlers.get("session_shutdown")!({ type: "session_shutdown" }, ctx);
  assert.equal(widgetLines.at(-1), undefined, "dispose() cleared the panel");
  const afterShutdown = widgetLines.length;

  // A change in another session is a tree change: the released session heard it
  // before the fix (its callbacks outlived their own release by accident) and
  // must not hear it now.
  testTreeHub.openSession().publish([{ id: "S9999", runId: "rx", startedAt: 1_000, task: { agent: "scout", task: "t" }, progress: { agent: "scout", runningTools: [], history: [], done: false }, state: { status: "running" } }]);
  assert.equal(widgetLines.length, afterShutdown);
  assert.equal(widgetLines.at(-1), undefined);
});

test("wiring: agent_settled cancels still-running jobs when the session has no UI (headless safety net)", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const session = fakeAgentSession("never reached");
  session.prompt = () => new Promise<void>(() => {}); // never resolves on its own
  const createSession = async () => ({ session: session as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = fakeExecuteCtx({ hasUI: false, cwd: fixture.cwd });
  await pi.tool.execute("call-4", { agent: "scout", task: "x" }, undefined, undefined, ctx);

  await pi.handlers.get("agent_settled")!({ type: "agent_settled" }, ctx);
  await waitUntil(() => pi.sentMessages.length > 0);
  const sent = pi.sentMessages.at(-1) as { message: { details: { status: string } } };
  assert.equal(sent.message.details.status, "cancelled");
});

test("wiring: agent_before_settle with no UI waits for a running job to finish before resolving", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  let resolvePrompt!: () => void;
  const session = fakeAgentSession("headless result");
  session.prompt = () => new Promise<void>((resolve) => (resolvePrompt = resolve));
  const createSession = async () => ({ session: session as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = fakeExecuteCtx({ hasUI: false, cwd: fixture.cwd });
  await pi.tool.execute("call-5", { agent: "scout", task: "x" }, undefined, undefined, ctx);
  await waitUntil(() => resolvePrompt !== undefined); // let the chain actually reach prompt()

  let settledBarrier = false;
  const barrierPromise = Promise.resolve(
    pi.handlers.get("agent_before_settle")!({ type: "agent_before_settle" }, ctx),
  ).then(() => (settledBarrier = true));

  await new Promise((r) => setTimeout(r, 30));
  assert.equal(settledBarrier, false); // still waiting on the running job

  resolvePrompt();
  await barrierPromise;
  assert.equal(settledBarrier, true);
});

test("wiring: /subagents cancel on a real running job, then /subagents clear, through the command handler", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const session = fakeAgentSession("never reached");
  session.prompt = () => new Promise<void>(() => {});
  const createSession = async () => ({ session: session as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  const result = await pi.tool.execute("call-6", { agent: "scout", task: "x" }, undefined, undefined, ctx);
  const jobId = (result.details as { jobId: string }).jobId;

  await pi.commands.get("subagents")!.handler(`cancel ${jobId}`, ctx);
  assert.match(ctx.notifications.at(-1)!.message, new RegExp(`Cancelling job ${jobId}`));

  await waitUntil(() => pi.sentMessages.length > 0);

  await pi.commands.get("subagents")!.handler("clear", ctx);
  assert.match(ctx.notifications.at(-1)!.message, /Cleared 1 finished job/);

  const afterClearCtx = fakeExecuteCtx({ cwd: fixture.cwd });
  await pi.commands.get("subagents")!.handler("list", afterClearCtx);
  assert.doesNotMatch(afterClearCtx.notifications.at(-1)!.message, new RegExp(jobId));
});

// --- /subagents peek wiring ---

// Command ctx with the custom() seam the peek handler opens its overlay
// through: every call is recorded with its factory and options, and the
// returned promise stays pending until the test resolves it via its gate.
function fakePeekCommandCtx(overrides: { mode?: string; hasUI?: boolean; sessionFile?: string } = {}) {
  const notifications: Array<{ message: string; type?: string }> = [];
  const customCalls: Array<{ factory: Function; options: any }> = [];
  const customGates: Array<(value: undefined) => void> = [];
  return {
    mode: overrides.mode ?? "tui",
    hasUI: overrides.hasUI ?? true,
    signal: undefined,
    cwd: process.cwd(),
    sessionManager: { getSessionFile: () => overrides.sessionFile },
    ui: {
      notify: (message: string, type?: string) => notifications.push({ message, type }),
      setWidget: (_key: string, _lines: unknown, _opts?: unknown) => {},
      setStatus: (_key: string, _text: string | undefined) => {},
      theme: fakeTheme,
      custom: (factory: Function, options: any) => {
        customCalls.push({ factory, options });
        return new Promise<undefined>((resolve) => customGates.push(resolve));
      },
    },
    notifications,
    customCalls,
    customGates,
  };
}

test("wiring: /subagents peek in a non-TUI context warns and never opens the overlay", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const ctx = fakePeekCommandCtx({ mode: "print" });
  await pi.commands.get("subagents")!.handler("peek", ctx as any);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.match(ctx.notifications[0].message, /peek requires an interactive TUI session/);
  assert.equal(ctx.customCalls.length, 0);
});

test("wiring: /subagents peek with an unknown id warns with the shared jobNotFoundText", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const ctx = fakePeekCommandCtx();
  await pi.commands.get("subagents")!.handler("peek S9999", ctx as any);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.equal(ctx.notifications[0].message, jobNotFoundText("S9999"));
  assert.equal(ctx.customCalls.length, 0);
});

test("wiring: /subagents peek with a single running job mounts the fullscreen overlay, rendering a live frame", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners } = hangingStreamingSession();
  const modelRuntime = { isUsingSubscription: () => false, getModel: () => ({ fake: true }) } as unknown as ModelRuntime;
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  const ctx = fakePeekCommandCtx();
  const result = await pi.tool.execute("call-peek", { agent: "scout", task: "stream for peek" }, undefined, undefined, ctx as any);
  const jobId = (result.details as { jobId: string }).jobId;
  await waitUntil(() => listeners.length > 0);

  // Bare peek (no id): resolveAutoTarget picks the single active job.
  await pi.commands.get("subagents")!.handler("peek", ctx as any);

  assert.equal(ctx.notifications.length, 0);
  assert.equal(ctx.customCalls.length, 1);
  assert.equal(ctx.customCalls[0].options.overlay, true);
  assert.equal(ctx.customCalls[0].options.overlayOptions.width, "100%"); // one mode only: fullscreen
  assert.equal(ctx.customCalls[0].options.overlayOptions.maxHeight, "100%");
  assert.equal(ctx.customCalls[0].options.overlayOptions.margin, 0);

  // Mount through the captured factory with fake TUI/keybindings: the fresh
  // component must render non-empty, width-fitting lines with a footer.
  // (This test drives no keys: every action reports false.)
  const component = ctx.customCalls[0].factory(
    { requestRender: () => {} },
    fakeTheme,
    { matches: () => false },
    () => ctx.customGates[0](undefined),
  ) as { render(width: number): string[]; dispose(): void };

  const lines = component.render(80);
  assert.ok(lines.length > 0);
  // Footer sits above the bottom border line (the peek frame is a full box).
  assert.match(lines.at(-2)!, /Esc\/q close/);
  assert.match(lines[0], new RegExp(jobId));
  for (const line of lines) {
    assert.ok(line.replace(/<[^>]+>/g, "").length <= 80, `line too wide: ${line}`);
  }

  // Clean teardown: stop the component's pulse, then settle the job so the
  // test process can exit (same hygiene as the other end-to-end tests).
  component.dispose();
  await settleRunningJob(pi, jobId);
});

test("wiring: peek thinking seeds from the host setting once, tool expansion is read on every render", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  (pi as any).getSettings = () => ({ hideThinkingBlock: true });
  const { session, listeners, emit } = hangingStreamingSession();
  const modelRuntime = { isUsingSubscription: () => false, getModel: () => ({ fake: true }) } as unknown as ModelRuntime;
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  const ctx = fakePeekCommandCtx();
  (ctx.ui as any).getToolsExpanded = () => false; // the TUI reports collapsed tool output
  const result = await pi.tool.execute("call-peek", { agent: "scout", task: "stream for peek" }, undefined, undefined, ctx as any);
  const jobId = (result.details as { jobId: string }).jobId;
  await waitUntil(() => listeners.length > 0);

  // Mount through the peek command first, then stream: the window reads the
  // transcript on every render, so the events can arrive after it opens.
  await pi.commands.get("subagents")!.handler("peek", ctx as any);
  assert.equal(ctx.customCalls.length, 1);

  // Ctrl+T is the window's own toggle now, so the fake keybindings report the
  // host action instead of a raw byte: the test drives the real handler.
  const component = ctx.customCalls[0].factory(
    { requestRender: () => {} },
    fakeTheme,
    { matches: (_data: string, action: string) => action === "app.thinking.toggle" },
    () => ctx.customGates[0](undefined),
  ) as { render(width: number): string[]; handleInput(data: string): void; dispose(): void };

  // Cleanup on EVERY path: a failing assertion must not leave the component's
  // pulse scheduled and the job unsettled, which keeps the event loop alive and
  // hangs the whole file's runner instead of reporting one failure.
  try {
    // Same dispatch order a real run produces: the message arrives as content
    // blocks (thinking + toolCall), then the tool finishes. The delta only
    // feeds the live display tail, so the thinking block is the final content.
    emit([
      { type: "message_update", message: {}, assistantMessageEvent: { type: "thinking_delta", delta: "hunch one", partial: {} } },
      {
        type: "message_end",
        message: {
          role: "assistant",
          provider: "anthropic",
          usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cost: { total: 0.005 } },
          content: [
            { type: "thinking", thinking: "hunch one\nhunch two" },
            { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
          ],
        },
      },
      { type: "tool_execution_end", toolCallId: "t1", result: "file contents", isError: false },
    ]);

    const hidden = component.render(80).join("\n");
    // hideThinkingBlock=true seeds the window hidden: a hidden thinking entry
    // keeps one dim marker line carrying its first line, never the rest.
    assert.match(hidden, /\u2026 hunch one/);
    assert.doesNotMatch(hidden, /hunch two/);
    assert.doesNotMatch(hidden, /file contents/); // getToolsExpanded=false: results collapsed
    assert.match(hidden, /\u25b8 read/); // collapsed tools keep their start line

    // Tool expansion is still read live: flipping the TUI state changes the
    // next frame of the very same instance.
    (ctx.ui as any).getToolsExpanded = () => true;
    assert.match(component.render(80).join("\n"), /file contents/);

    // Thinking no longer follows the host setting: the window seeded once at
    // mount, so a later getSettings() moves nothing.
    (pi as any).getSettings = () => ({});
    assert.doesNotMatch(component.render(80).join("\n"), /hunch two/);

    // Ctrl+T flips the window's own state, and only that.
    component.handleInput("ctrl+t");
    assert.match(component.render(80).join("\n"), /hunch two/);
  } finally {
    component.dispose();
    await settleRunningJob(pi, jobId);
  }
});

// T52
test("wiring: /subagents peek pages the job's child session file and builds no pager for a run without one", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners } = hangingStreamingSession();
  const modelRuntime = { isUsingSubscription: () => false, getModel: () => ({ fake: true }) } as unknown as ModelRuntime;
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  // The caller session IS persisted, so the launch predicts a child file under
  // <parent-without-ext>/<runId>/run-0/. A seeded or forked child writes its own
  // name inside that directory instead, so only the directory part holds: the
  // layer is the file that is actually there.
  const parentSessionFile = path.join(fixture.cwd, "2026-01-01T00-00-00-000Z_main.jsonl");
  fs.writeFileSync(parentSessionFile, "{}\n", "utf8");
  const childDir = path.join(fixture.cwd, "2026-01-01T00-00-00-000Z_main", "call-peek", "run-0");
  fs.mkdirSync(childDir, { recursive: true });
  fs.writeFileSync(
    path.join(childDir, "2026-01-01T00-00-05-000Z_child.jsonl"),
    [
      JSON.stringify({ type: "session", version: 3, id: "s-child", timestamp: "2026-01-01T00:00:00.000Z", cwd: fixture.cwd }),
      JSON.stringify({
        type: "message",
        id: "m1",
        parentId: null,
        timestamp: "2026-01-01T00:00:00.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "older child line" }], timestamp: 1 },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  const persisted = fakePeekCommandCtx({ sessionFile: parentSessionFile });
  const result = await pi.tool.execute("call-peek", { agent: "scout", task: "stream for peek" }, undefined, undefined, persisted as any);
  const jobId = (result.details as { jobId: string }).jobId;
  await waitUntil(() => listeners.length > 0);

  await pi.commands.get("subagents")!.handler("peek", persisted as any);
  assert.equal(persisted.customCalls.length, 1);
  const component = persisted.customCalls[0].factory(
    { requestRender: () => {} },
    fakeTheme,
    { matches: () => false },
    () => persisted.customGates[0](undefined),
  ) as unknown as { render(width: number): string[]; dispose(): void; deps: { history?: SessionHistory } };
  try {
    const history = component.deps.history;
    assert.ok(history, "peek must page the child session file the run wrote");
    assert.deepEqual(await history.page(0, 10), {
      entries: [{ kind: "text", content: "older child line" }],
      reachedStart: true,
    });
  } finally {
    component.dispose();
    await settleRunningJob(pi, jobId);
  }

  // A memory-only caller session predicts no child file at all: the window
  // gets no pager and degrades to scrolling the transcript alone.
  const memoryOnly = fakePeekCommandCtx();
  const second = await pi.tool.execute("call-memory", { agent: "scout", task: "stream for peek" }, undefined, undefined, memoryOnly as any);
  const secondJobId = (second.details as { jobId: string }).jobId;
  await waitUntil(() => listeners.length === 2);
  await pi.commands.get("subagents")!.handler("peek", memoryOnly as any);
  assert.equal(memoryOnly.customCalls.length, 1);
  const plain = memoryOnly.customCalls[0].factory(
    { requestRender: () => {} },
    fakeTheme,
    { matches: () => false },
    () => memoryOnly.customGates[0](undefined),
  ) as unknown as { render(width: number): string[]; dispose(): void; deps: { history?: SessionHistory } };
  try {
    assert.equal(plain.deps.history, undefined);
  } finally {
    plain.dispose();
    await settleRunningJob(pi, secondJobId);
  }
});

// (e)
// Mechanism note: runAgentViaSdk never rejects (it catches internally and
// always resolves), and createSession is hardcoded — neither is a reachable
// rejection seam today. resourceLoader.reload() is a real async I/O call
// inside the try block that CAN reject, so we mock
// DefaultResourceLoader.prototype.reload with node:test's built-in mock
// (same idiom already used for console.warn elsewhere in this suite) to
// force that rejection deterministically.
test("runSingleTask: resourceLoader.reload() rejecting still calls tracker.markTaskDone via finally, and the rejection propagates", async (t) => {
  t.mock.method(DefaultResourceLoader.prototype, "reload", () => Promise.reject(new Error("reload failed")));

  const agent = makeAgent();
  const tracker = createProgressTracker("scout", () => {});
  const doneSpy = t.mock.method(tracker, "markTaskDone");

  await assert.rejects(
    () =>
      runSingleTask({ agent: "scout", task: "do it" }, agent, tracker, {
        cwd: process.cwd(),
        signal: undefined,
        modelRuntime: {} as unknown as ModelRuntime,
        callerSessionFile: undefined,
        runId: "call-1",
      }),
    /reload failed/,
  );

  assert.equal(doneSpy.mock.callCount(), 1);
  // markTaskDone treats an explicit `undefined` usage the same as an omitted
  // one, so only the absence of usage matters here — not whether the
  // argument was passed at all.
  const [usage] = doneSpy.mock.calls[0].arguments;
  assert.equal(usage, undefined);
});

// (f) Q2: loader warnings are emitted by runSingleTask AFTER the loader's
// reload() resolves — the skillsOverride closure appends its unknown-skills
// warning to the live warnings sink during reload, and emitWarnings runs
// right after the await. The ordering marker proves the emission point.
test("runSingleTask: loader warnings are emitted after reload() resolves", async (t) => {
  const homeDir = makeTmpDir();
  const cwd = makeTmpDir();
  try {
    const log: string[] = [];
    const originalReload = DefaultResourceLoader.prototype.reload;
    t.mock.method(DefaultResourceLoader.prototype, "reload", async function (this: DefaultResourceLoader) {
      const result = await originalReload.call(this);
      log.push("reload-done");
      return result;
    });
    t.mock.method(console, "warn", (...args: unknown[]) => {
      log.push(`warn:${String(args[0])}`);
    });

    // An unknown requested skill → the skillsOverride closure appends its
    // warning to the live sink during reload(); real skills discovery runs
    // against the tmp homeDir (empty skills dir → nothing matches).
    const result = await runSingleTask(
      { agent: "scout", task: "do it" },
      makeAgent({ name: "scout", skills: ["zzz"] }),
      undefined,
      {
        cwd,
        signal: undefined,
        modelRuntime: { getModel: () => { throw new Error("boom"); } } as unknown as ModelRuntime,
        callerSessionFile: undefined,
        runId: "call-1",
        homeDir,
      },
    );

    assert.equal(result.status, "error");
    const reloadDone = log.indexOf("reload-done");
    const warnIndex = log.findIndex((entry) => entry.startsWith("warn:") && entry.includes("zzz"));
    assert.notEqual(warnIndex, -1, "expected a warning mentioning the unknown skill 'zzz'");
    assert.ok(
      warnIndex > reloadDone,
      `expected the warn (${warnIndex}) after reload() resolved (${reloadDone}); log: ${JSON.stringify(log)}`,
    );
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
    fs.rmSync(homeDir, { recursive: true, force: true });
  }
});

// (e2)
// Same mechanism as (g) below: getModel throws before createSession is ever
// called, so runAgentViaSdk settles an error result whose usage is the
// zeroed default (no session, no messages) — still a real RunUsage object,
// not undefined. This proves runSingleTask forwards result.usage to the
// tracker rather than dropping it.
test("runSingleTask: forwards the run's usage snapshot to tracker.markTaskDone", async (t) => {
  t.mock.method(DefaultResourceLoader.prototype, "reload", () => Promise.resolve());

  const agent = makeAgent({ model: "anthropic/claude-fable-5" });
  const tracker = createProgressTracker("scout", () => {});
  const doneSpy = t.mock.method(tracker, "markTaskDone");
  const fakeModelRuntime = {
    getModel: () => { throw new Error("stop before session creation"); },
  } as unknown as ModelRuntime;

  await runSingleTask({ agent: "scout", task: "do it" }, agent, tracker, {
    cwd: process.cwd(),
    signal: undefined,
    modelRuntime: fakeModelRuntime,
    callerSessionFile: undefined,
    runId: "call-2",
  });

  assert.equal(doneSpy.mock.callCount(), 1);
  const [usage] = doneSpy.mock.calls[0].arguments;
  assert.deepEqual(usage, {
    input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0,
    isSubscription: false, context: undefined,
  });
});

// Exercises the P3 wiring end-to-end with the real session-manager factory
// (no fakes on that path): a subagent run with a persisted caller session
// must land its own session file at the conventional
// <parent-without-ext>/<runId>/run-<index>/session.jsonl path, so usage
// dashboards that reconcile nested sessions by that convention can attribute
// the run's cost and model to it.
test("runSingleTask: persists its session at the conventional childSessionDir path derived from runId and index", async () => {
  const tmpCwd = makeTmpDir();
  try {
    const callerSessionFile = path.join(tmpCwd, "sessions", "parent.jsonl");
    fs.mkdirSync(path.dirname(callerSessionFile), { recursive: true });

    const agent = makeAgent();
    const fakeSession = {
      getAllTools: () => [],
      bindExtensions: async () => {},
      extensionRunner: { hasHandlers: () => false, emit: async () => {} },
      subscribe: () => () => {},
      prompt: async () => {},
      getLastAssistantText: () => "done",
      getContextUsage: () => undefined,
      dispose: () => {},
      abort: () => {},
    };
    const createSession = async () => ({ session: fakeSession as any });
    const modelRuntime = { isUsingSubscription: () => false } as unknown as ModelRuntime;

    const result = await runSingleTask({ agent: "scout", task: "do it" }, agent, undefined, {
      cwd: tmpCwd,
      signal: undefined,
      modelRuntime,
      homeDir: tmpCwd,
      callerSessionFile,
      runId: "call-xyz",
      createSession,
    });

    const expectedDir = childSessionDir(callerSessionFile, "call-xyz", 0)!; // RUN_INDEX is always 0 now
    assert.equal(result.sessionFile, path.join(expectedDir, "session.jsonl"));
  } finally {
    fs.rmSync(tmpCwd, { recursive: true, force: true });
  }
});

// (g)
// Mechanism note: runSingleTask's getModel closure delegates straight to
// modelRuntime.getModel(provider, modelId) (RF-2). To observe that call
// without triggering a real session/network call, resourceLoader.reload()
// is mocked to resolve (same idiom as the (e) test above, success instead
// of rejection, so the flow proceeds far enough to reach the closure) and
// the fake getModel throws right after recording its arguments — the throw
// is caught by runAgentViaSdk's own try/catch (src/run.ts), settling the
// run as an error result before options.createSession is ever invoked.
test("runSingleTask: getModel resolver calls modelRuntime.getModel with the parsed provider and modelId", async (t) => {
  t.mock.method(DefaultResourceLoader.prototype, "reload", () => Promise.resolve());

  const agent = makeAgent({ model: "anthropic/claude-fable-5" });
  const captured: Array<[string, string]> = [];
  const fakeModelRuntime = {
    getModel: (provider: string, modelId: string) => {
      captured.push([provider, modelId]);
      throw new Error("stop before session creation");
    },
  } as unknown as ModelRuntime;

  await runSingleTask({ agent: "scout", task: "do it" }, agent, undefined, {
    cwd: process.cwd(),
    signal: undefined,
    modelRuntime: fakeModelRuntime,
    callerSessionFile: undefined,
    runId: "call-4",
  });

  assert.deepEqual(captured, [["anthropic", "claude-fable-5"]]);
});

// (f)
test("execute: when ModelRuntime.create() rejects, the tool still registers and every invocation returns a clear error", async (t) => {
  const fixture = makeAgentFixture(t);
  const captured = await loadExtension(() => Promise.reject(new Error("boom")), fixture.paths);

  assert.ok(captured);

  const result = await captured.execute(
    "call-3",
    { agent: "scout", task: "find things" },
    undefined,
    undefined,
    { cwd: fixture.cwd },
  );

  assert.equal(result.isError, true);
  const text = result.content[0].text as string;
  assert.match(text, /failed to initialize model runtime/);
});

test("factory: ModelRuntime creation and the first registry load both start before either resolves", async (t) => {
  const fixture = makeAgentFixture(t);
  const realReaddir = fsPromises.readdir;
  let readdirCalled = false;
  t.mock.method(fsPromises, "readdir", ((...args: Parameters<typeof realReaddir>) => {
    readdirCalled = true;
    return (realReaddir as any)(...args);
  }) as typeof realReaddir);
  let runtimeCalled = false;
  let releaseRuntime!: () => void;
  const slowRuntime = () => {
    runtimeCalled = true;
    return new Promise<ModelRuntime>((resolve) => {
      releaseRuntime = () => resolve({} as unknown as ModelRuntime);
    });
  };

  const done = extensionFactory(makeFakePi() as unknown as ExtensionAPI, slowRuntime, undefined, fixture.paths);
  try {
    await waitFor(() => runtimeCalled && readdirCalled, 2000, "runtime creation and registry load to both start");
  } finally {
    releaseRuntime();
    await done;
  }
});

// Root-cause wiring for the nested loader: the agentDir the child session's
// DefaultResourceLoader actually receives must be the fixture's
// <home>/.pi/agent (same layout as the real ~/.pi/agent). A derivation bug
// here produced <home>/.pi/.pi/agent — a directory that does not exist, so
// the child silently loaded no user settings/packages and every agent
// requesting package tools ran tool-less. Captured through the
// createSessionOverride seam: the session options carry resourceLoader.
test("factory: nested loader's agentDir follows <home>/.pi/agent, not a doubled path", async (t) => {
  const fixture = makeAgentFixture(t);
  let capturedAgentDir: string | undefined;
  const createSessionOverride = (options: Record<string, any>) => {
    capturedAgentDir = (options as any)?.resourceLoader?.agentDir;
    return Promise.resolve({
      session: {
        getAllTools: () => [],
        bindExtensions: async () => {},
        extensionRunner: { hasHandlers: () => false, emit: async () => {} },
        subscribe: () => () => {},
        prompt: async () => {},
        getLastAssistantText: () => "done",
        getContextUsage: () => undefined,
        dispose: () => {},
        abort: () => {},
      } as any,
    } as any);
  };

  const fakePi = makeFakePi() as unknown as ExtensionAPI;
  await extensionFactory(fakePi, async () => ({ } as unknown as ModelRuntime), createSessionOverride, fixture.paths);

  await (fakePi as any).tool.execute("call-wiring", { agent: "scout", task: "find things" }, undefined, undefined, { cwd: fixture.cwd, sessionManager: { getSessionFile: () => undefined }, mode: "json" });

  await waitFor(() => capturedAgentDir !== undefined, 2000, "createSessionOverride to run");
  const expectedAgentDir = path.join(fixture.homeDir, ".pi", "agent");
  assert.equal(capturedAgentDir, expectedAgentDir);
  assert.ok(!capturedAgentDir!.includes(`.pi${path.sep}.pi`), `agentDir must not be a doubled path: ${capturedAgentDir}`);
});

// Regression: the child session is a nested session, not a second root run of
// the host. Threading the host's mode into its bindExtensions() made an inline
// extension that gates on `ctx.mode !== "tui"` treat the child as another
// interactive root session; binding with no mode leaves the SDK's own default
// ("print") in place. Observed through a real session: the probe extension
// captures ctx.mode at session_start and registers the one tool the agent
// requests, so the requested-tool gate fires the bind without a grace wait.
test("subagent tool: a child launched from a tui context binds with no mode — an inline extension observes ctx.mode 'print' at session_start, never the host's", async (t) => {
  const fixture = makeAgentFixture(t);
  fs.writeFileSync(
    path.join(fixture.paths.agentsDir, "mode-probe.md"),
    "---\nname: mode-probe\ndescription: fixture agent requesting one tool only an extension supplies\ntools: mcp__fixture__mode\n---\n",
    "utf8",
  );
  const extensionsDir = path.join(fixture.homeDir, ".pi", "agent", "extensions");
  fs.mkdirSync(extensionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(extensionsDir, "mode-capture.ts"),
    `export default function modeCapture(pi: any) {
  pi.on("session_start", (_event: any, ctx: any) => {
    (globalThis as { __piSimpleAgentsModeCapture?: string }).__piSimpleAgentsModeCapture = ctx.mode;
    pi.registerTool({
      name: "mcp__fixture__mode",
      label: "mode probe",
      description: "fixture tool registered at session_start",
      parameters: { type: "object", properties: {} },
      execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
    });
  });
}
`,
    "utf8",
  );

  const captureOf = () => (globalThis as { __piSimpleAgentsModeCapture?: string }).__piSimpleAgentsModeCapture;
  delete (globalThis as { __piSimpleAgentsModeCapture?: string }).__piSimpleAgentsModeCapture;

  const pi = makeFakePi();
  const modelRuntime = { isUsingSubscription: () => false } as unknown as ModelRuntime;
  // No model reaches the real session, so prompt() rejects with "No model
  // selected" and the run settles as an error — session_start has already
  // fired by then, which is the only event this test reads.
  const createSessionOverride = (options: Record<string, any>) =>
    createAgentSession({ resourceLoader: options.resourceLoader, sessionManager: options.sessionManager });
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSessionOverride, fixture.paths);

  const result = await pi.tool.execute("call-mode-probe", { agent: "mode-probe", task: "find things" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));

  await waitFor(() => captureOf() !== undefined, 5000, "the child session's session_start to report the mode its extension observes");
  const capture = captureOf();
  assert.equal(capture, "print");

  await settleRunningJob(pi, (result.details as { jobId: string }).jobId);
});

// --- model resolution through the host registry (wiring) ---

// Second resolution source, end to end through the wiring: a provider
// registered by ANOTHER extension is invisible to this package's own
// ModelRuntime at load, so the run must reach the invoking ctx's registry
// before it decides the ref is unresolvable.
test("subagent tool: resolves an extension-provider model through ctx.modelRegistry when the package runtime misses", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const fromHost = { provider: "ext-provider", id: "model-x" };
  let captured: Record<string, any> | undefined;
  const createSessionOverride = (options: Record<string, any>) => {
    captured = options;
    return Promise.resolve({ session: fakeAgentSession("done") } as any);
  };
  const modelRuntime = { getModel: () => undefined, isUsingSubscription: () => false } as unknown as ModelRuntime;
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSessionOverride, fixture.paths);

  const ctx = {
    ...fakeExecuteCtx({ cwd: fixture.cwd }),
    modelRegistry: {
      find: (provider: string, modelId: string) =>
        provider === "ext-provider" && modelId === "model-x" ? fromHost : undefined,
    },
  };
  await pi.tool.execute("call-host-registry", { agent: "scout", task: "x", model: "ext-provider/model-x" }, undefined, undefined, ctx);

  await waitFor(() => captured !== undefined, 2000, "createSessionOverride to run");
  // The host's model object is what reaches the session — proof the ctx's
  // registry travelled all the way to resolveModel.
  assert.equal(captured!.model, fromHost);
  // …and it never becomes a session option of its own.
  assert.equal("modelRegistry" in captured!, false);
});

// Degradation, not a crash: a ctx without a modelRegistry (older hosts, test
// fakes) keeps the single-source path and the pre-existing fail-loud error
// text, byte for byte.
test("subagent tool: a ctx without modelRegistry degrades to single-source resolution and still fails loudly", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  let createSessionCalls = 0;
  const createSessionOverride = () => {
    createSessionCalls++;
    return Promise.resolve({ session: fakeAgentSession("done") } as any);
  };
  const modelRuntime = { getModel: () => undefined, isUsingSubscription: () => false } as unknown as ModelRuntime;
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSessionOverride, fixture.paths);

  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  await pi.tool.execute("call-no-registry", { agent: "scout", task: "x", model: "ext-provider/model-x" }, undefined, undefined, ctx);

  await waitUntil(() => pi.sentMessages.length > 0);
  const sent = pi.sentMessages[0] as { message: { content: string; details: { status: string } }; options: unknown };
  assert.equal(sent.message.details.status, "failed"); // the run failed, not the job: no infrastructure error
  assert.match(sent.message.content, /was not found in the model registry/);
  assert.match(sent.message.content, /ext-provider/);
  assert.equal(createSessionCalls, 0);
});

// The relaunch path (handleRelaunch → launchSubagentJob's hostModelRegistry)
// had no coverage beyond tsc: a retry must resolve an extension-provider model
// exactly like a first launch does.
test("subagent_job retry: a relaunched job resolves an extension-provider model through ctx.modelRegistry", async (t) => {
  const fixture = makeAgentFixture(t);
  // The recorded ack carries no params, so the relaunch runs the agent's own
  // defaults: the configured `model` is what has to resolve. Written before
  // the factory loads, since the setup's own discovery load is the first hit
  // on the registry's TTL cache — a later write would be masked by it.
  fs.writeFileSync(
    path.join(fixture.paths.agentsDir, "scout.md"),
    "---\nname: scout\ndescription: hermetic fixture scout for wiring tests\nmodel: ext-provider/model-x\n---\n",
    "utf8",
  );
  const pi = makeFakePi();
  const fromHost = { provider: "ext-provider", id: "model-x" };
  const { launches, createSession } = relaunchLaunchCapture();
  const modelRuntime = { getModel: () => undefined, isUsingSubscription: () => false } as unknown as ModelRuntime;
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlAckEntry("S2201", "call-r", "scout", "do the thing"),
    rlCompletionEntry("S2201", "call-r", "failed", "scout", "do the thing"),
  ]);

  const jobTool = pi.tools.get(SUBAGENT_JOB_TOOL_NAME)!;
  const jobCtx = {
    ...fakeExecuteCtx({ cwd: fixture.cwd, sessionFile: parentFile }),
    modelRegistry: {
      find: (provider: string, modelId: string) =>
        provider === "ext-provider" && modelId === "model-x" ? fromHost : undefined,
    },
  };

  const retried = await jobTool.execute("tc-retry-registry", { action: "retry", id: "call-r" }, undefined, undefined, jobCtx);
  assert.equal(retried.isError, undefined);
  assert.match(retried.content[0].text, /^Retrying scout as job S\d+ \(runId retry-call-r-1\)/);

  await waitUntil(() => launches.length > 0);
  // The host's model object reached the session — proof the action ctx's
  // registry travelled through launchSubagentJob → runSingleTask → resolveModel.
  assert.equal(launches[0].sessionOptions.model, fromHost);
  // …and it never becomes a session option of its own.
  assert.equal("modelRegistry" in launches[0].sessionOptions, false);

  await waitUntil(() => pi.sentMessages.length > 0); // settle hygiene
});

// --- the recorded task model (JobTask.model) ---

// The parent session's model is what the child inherits when neither the call
// nor the agent names one, so the job records it and every view can show it.
test("subagent tool: an agent with no model records the parent session's model ref in the job task snapshot", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners } = hangingStreamingSession();
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = { ...fakeExecuteCtx({ cwd: fixture.cwd }), model: { provider: "anthropic", id: "claude-opus-4-8" } };
  const ack = await pi.tool.execute("call-parent-model", { agent: "scout", task: "x" }, undefined, undefined, ctx);
  await waitUntil(() => listeners.length > 0);

  assert.equal((ack.details as { task: { model?: string } }).task.model, "anthropic/claude-opus-4-8");

  await settleRunningJob(pi, (ack.details as { jobId: string }).jobId);
});

test("subagent tool: a context without a model records no model at all (the views omit the segment)", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners } = hangingStreamingSession();
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ack = await pi.tool.execute("call-no-parent-model", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  await waitUntil(() => listeners.length > 0);

  const task = (ack.details as { task: Record<string, unknown> }).task;
  assert.equal(task.model, undefined);
  assert.equal("model" in task, false); // absent, never a present-with-undefined key

  await settleRunningJob(pi, (ack.details as { jobId: string }).jobId);
});

test("subagent tool: the call's own model override wins over the parent's ref in the task snapshot", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const createSession = async () => ({ session: fakeAgentSession("done") as any });
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = { ...fakeExecuteCtx({ cwd: fixture.cwd }), model: { provider: "anthropic", id: "claude-sonnet-4" } };
  const ack = await pi.tool.execute("call-override-model", { agent: "scout", task: "x", model: "zprov/zmodel" }, undefined, undefined, ctx);

  assert.equal((ack.details as { task: { model?: string } }).task.model, "zprov/zmodel");

  await waitUntil(() => pi.sentMessages.length > 0); // settle hygiene
});

// --- the job tree: a child session's jobs under their parent job ---

// Two sessions of this extension in one process, arranged the way a subagent run
// arranges them: both factories take their job ids from processJobTree(), so the
// parent and the child of the same run share one tree.
async function loadParentAndChild(
  fixture: { paths: AgentRegistryPaths; cwd: string },
  createSession: () => Promise<unknown>,
) {
  const parentPi = makeFakePi();
  await extensionFactory(parentPi as unknown as ExtensionAPI, undefined, createSession as any, fixture.paths);
  const childPi = makeFakePi();
  await extensionFactory(childPi as unknown as ExtensionAPI, undefined, createSession as any, fixture.paths);
  return { parentPi, childPi };
}

// The same pair with the parent's run hanging: its job must stay active, because a
// settled parent job releases the branch its child published. The child's run is
// the caller's choice — one that settles publishes its list on the way out, a
// hanging one needs an event (see the branch-release test below).
async function loadHangingParentAndChild(
  fixture: { paths: AgentRegistryPaths; cwd: string },
  childSession: () => unknown = () => fakeAgentSession("done"),
) {
  const parentPi = makeFakePi();
  await extensionFactory(parentPi as unknown as ExtensionAPI, undefined, async () => ({ session: hangingStreamingSession().session } as any), fixture.paths);
  const childPi = makeFakePi();
  await extensionFactory(childPi as unknown as ExtensionAPI, undefined, async () => ({ session: childSession() } as any), fixture.paths);
  return { parentPi, childPi };
}

// Releases both hanging jobs once a test has made its assertions: the child's
// branch first, so the parent settles on a branch that is already gone.
async function settleTreePair(
  parentPi: ReturnType<typeof makeFakePi>,
  parentJobId: string,
  childPi: ReturnType<typeof makeFakePi>,
  childJobId: string,
): Promise<void> {
  await settleRunningJob(childPi, childJobId);
  await settleRunningJob(parentPi, parentJobId);
}

// One session whose job hangs, with the widget's pushes captured. The session
// file sits outside any parent's note, so this session never attaches to the
// tree: whatever repaints its widget came from publish's notification alone.
async function loadRootSessionWithWidget(
  t: { after: (fn: () => void) => void },
  theme?: unknown,
): Promise<{ pi: ReturnType<typeof makeFakePi>; run: ReturnType<typeof hangingStreamingSession>; jobId: string; widgetLines: Array<string[] | undefined> }> {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const run = hangingStreamingSession();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, async () => ({ session: run.session } as any), fixture.paths);
  const widgetLines: Array<string[] | undefined> = [];
  const ctx = fakeExecuteCtx({ cwd: fixture.cwd, sessionFile: path.join(makeSessionDir(t), "run", "session.jsonl") });
  (ctx.ui as any).setWidget = (_key: string, lines: string[] | undefined) => widgetLines.push(lines);
  if (theme !== undefined) (ctx.ui as any).theme = theme;
  const ack = await pi.tool.execute("call-root", { agent: "scout", task: "root work" }, undefined, undefined, ctx);
  const jobId = (ack.details as { jobId: string }).jobId;
  await waitUntil(() => run.listeners.length > 0);
  return { pi, run, jobId, widgetLines };
}

// The parent's job and, launched from the child session, the job that hangs
// under it: the child's session file is the convention path the parent's launch
// notes for it (<parent-without-ext>/<runId>/run-0/session.jsonl).
async function launchNestedPair(
  fixture: { cwd: string },
  parentPi: ReturnType<typeof makeFakePi>,
  childPi: ReturnType<typeof makeFakePi>,
  dir: string,
): Promise<{ childFile: string; parentJobId: string; childJobId: string }> {
  const parentFile = path.join(dir, "session.jsonl");
  const childFile = path.join(childSessionDir(parentFile, "call-tree-parent", 0)!, "session.jsonl");
  const parentAck = await parentPi.tool.execute("call-tree-parent", { agent: "scout", task: "parent work" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd, sessionFile: parentFile }));
  const childAck = await childPi.tool.execute("call-tree-child", { agent: "scout", task: "child work" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd, sessionFile: childFile }));
  return {
    childFile,
    parentJobId: (parentAck.details as { jobId: string }).jobId,
    childJobId: (childAck.details as { jobId: string }).jobId,
  };
}

test("job tree: /subagents list shows the job a child session launched, indented under its parent's job", async (t) => {
  const fixture = makeAgentFixture(t);
  const { parentPi, childPi } = await loadHangingParentAndChild(fixture);
  const { parentJobId, childJobId } = await launchNestedPair(fixture, parentPi, childPi, makeSessionDir(t));
  // The child's job settles and publishes its list on the way out.
  await waitUntil(() => childPi.sentMessages.length > 0);

  const ctx = fakeCommandCtx();
  await parentPi.commands.get("subagents")!.handler("list", ctx);
  const message = ctx.notifications.at(-1)!.message;
  const lines = message.split("\n");
  const parentAt = lines.findIndex((line) => line.startsWith(`${parentJobId} `));
  const childAt = lines.findIndex((line) => line.includes(childJobId));
  assert.ok(parentAt >= 0, `the parent's own job is listed: ${message}`);
  assert.ok(childAt > parentAt, `the child's job is listed under it: ${message}`);
  // Two spaces of indent, dimmed whole: the child's session is not this one's to
  // command, and the note at the end says so.
  assert.match(lines[childAt], new RegExp(`^<dim>  ${childJobId} `));
  assert.equal(lines.at(-1), NESTED_JOBS_NOTE);

  await settleTreePair(parentPi, parentJobId, childPi, childJobId);
});

test("job tree: subagent_job's list returns the same tree as plain text, markup-free", async (t) => {
  const fixture = makeAgentFixture(t);
  const { parentPi, childPi } = await loadHangingParentAndChild(fixture);
  const { parentJobId, childJobId } = await launchNestedPair(fixture, parentPi, childPi, makeSessionDir(t));
  // The child's job settles and publishes its list on the way out.
  await waitUntil(() => childPi.sentMessages.length > 0);

  const result = await parentPi.tools.get(SUBAGENT_JOB_TOOL_NAME)!.execute("tc-tree-list", { action: "list" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const text = result.content[0].text as string;
  const lines = text.split("\n");
  // The model reads this one: no theme markup at all, the indent alone places
  // the nested job.
  assert.doesNotMatch(text, /<dim>|<accent>|<b>/);
  const parentAt = lines.findIndex((line) => line.startsWith(`${parentJobId} `));
  const childAt = lines.findIndex((line) => line.startsWith(`  ${childJobId} `));
  assert.ok(parentAt >= 0, `the parent's own job is listed: ${text}`);
  assert.ok(childAt > parentAt, `the child's job is listed under it, indented: ${text}`);
  assert.equal(lines.at(-1), NESTED_JOBS_NOTE);

  await settleTreePair(parentPi, parentJobId, childPi, childJobId);
});

test("job tree: cancelling a child session's job from the root answers with the shared not-found wording", async (t) => {
  const fixture = makeAgentFixture(t);
  const { parentPi, childPi } = await loadHangingParentAndChild(fixture);
  const { parentJobId, childJobId } = await launchNestedPair(fixture, parentPi, childPi, makeSessionDir(t));
  await waitUntil(() => childPi.sentMessages.length > 0);

  const result = await parentPi.tools.get(SUBAGENT_JOB_TOOL_NAME)!.execute("tc-tree-cancel", { action: "cancel", id: childJobId }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));

  assert.equal(result.content[0].text, jobNotFoundText(childJobId));
  const ctx = fakeCommandCtx();
  await parentPi.commands.get("subagents")!.handler("list", ctx);
  assert.match(ctx.notifications.at(-1)!.message, new RegExp(`  ${childJobId} `));

  await settleTreePair(parentPi, parentJobId, childPi, childJobId);
});

test("job tree: the root's job and the child's job take distinct ids from one process counter", async (t) => {
  const fixture = makeAgentFixture(t);
  const { parentPi, childPi } = await loadParentAndChild(fixture, async () => ({ session: fakeAgentSession("done") as any }));
  const { parentJobId, childJobId } = await launchNestedPair(fixture, parentPi, childPi, makeSessionDir(t));

  assert.match(parentJobId, /^S\d+$/);
  assert.match(childJobId, /^S\d+$/);
  assert.notEqual(parentJobId, childJobId);
  await waitUntil(() => parentPi.sentMessages.length > 0 && childPi.sentMessages.length > 0);
});

test("job tree: the child session's shutdown drops its branch and leaves the root's own entry", async (t) => {
  const fixture = makeAgentFixture(t);
  const { parentPi, childPi } = await loadHangingParentAndChild(fixture);
  const { parentJobId, childJobId } = await launchNestedPair(fixture, parentPi, childPi, makeSessionDir(t));
  await waitUntil(() => childPi.sentMessages.length > 0);

  const before = fakeCommandCtx();
  await parentPi.commands.get("subagents")!.handler("list", before);
  assert.ok(before.notifications.at(-1)!.message.includes(childJobId), "the branch is listed while the child session lives");

  await childPi.handlers.get("session_shutdown")!({ type: "session_shutdown" }, fakeCommandCtx());

  const ctx = fakeCommandCtx();
  await parentPi.commands.get("subagents")!.handler("list", ctx);
  const message = ctx.notifications.at(-1)!.message;
  assert.ok(message.split("\n").some((line) => line.startsWith(`${parentJobId} `)), message);
  assert.equal(message.includes(childJobId), false, `the released branch is gone: ${message}`);

  await settleTreePair(parentPi, parentJobId, childPi, childJobId);
});

// The HIGH of the review, as a test: a child session whose run never bound
// extensions never emits session_shutdown, so the branch cannot be released by
// the child's own teardown — the settle of the job that launched it is the only
// owner that always runs.
test("job tree: the branch is released when the parent job settles, with no shutdown from the child session", async (t) => {
  const fixture = makeAgentFixture(t);
  const childRun = hangingStreamingSession();
  const { parentPi, childPi } = await loadHangingParentAndChild(fixture, () => childRun.session);
  const { parentJobId, childJobId } = await launchNestedPair(fixture, parentPi, childPi, makeSessionDir(t));

  // One progress event in the child's own session is what publishes its list; the
  // child's job keeps running, so only the parent's settle can release it.
  await waitUntil(() => childRun.listeners.length > 0);
  childRun.emit([{ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.ts" } }]);

  // The list command's context is also the widget's UI: the factory keeps the
  // last context it saw, so every repaint fired from here on lands in widgetLines.
  const widgetLines: Array<string[] | undefined> = [];
  const listedCtx = fakeCommandCtx();
  (listedCtx.ui as any).setWidget = (_key: string, lines: string[] | undefined) => widgetLines.push(lines);
  await parentPi.commands.get("subagents")!.handler("list", listedCtx);
  assert.ok(listedCtx.notifications.at(-1)!.message.includes(childJobId), "the branch is listed while the parent job runs");

  // Only the parent settles: the child's job is still running, which is exactly
  // the branch a release tied to the child session's teardown would leak.
  await parentPi.commands.get("subagents")!.handler(`cancel ${parentJobId}`, listedCtx);
  await waitUntil(() => parentPi.sentMessages.length > 0);

  const ctx = fakeCommandCtx();
  await parentPi.commands.get("subagents")!.handler("list", ctx);
  const message = ctx.notifications.at(-1)!.message;
  assert.ok(message.split("\n").some((line) => line.startsWith(`${parentJobId} `)), message);
  assert.equal(message.includes(childJobId), false, `the settled job's branch is gone: ${message}`);

  // The child's session is alive and still emitting: a branch that merely left one
  // snapshot would come back into the parent's widget right here.
  const afterSettle = widgetLines.length;
  childRun.emit([{ type: "tool_execution_start", toolCallId: "t2", toolName: "write", args: { path: "b.ts" } }]);
  const repainted = widgetLines.slice(afterSettle).filter((lines): lines is string[] => lines !== undefined);
  assert.equal(
    repainted.some((lines) => lines.some((line) => line.includes(childJobId))),
    false,
    `the widget dropped the branch for good: ${JSON.stringify(widgetLines.slice(afterSettle))}`,
  );
  assert.equal(widgetLines.at(-1), undefined, `nothing active is left to show: ${JSON.stringify(widgetLines.at(-1))}`);

  await settleRunningJob(childPi, childJobId);
});

test("job tree: a change in the child session's registry repaints the root's widget with the nested line", async (t) => {
  const fixture = makeAgentFixture(t);
  const parentFile = path.join(makeSessionDir(t), "session.jsonl");
  const childFile = path.join(childSessionDir(parentFile, "call-tree-parent", 0)!, "session.jsonl");

  // One hanging session per side, kept apart: the event driven below belongs to
  // the child's run only.
  let parentRun!: ReturnType<typeof hangingStreamingSession>;
  let childRun!: ReturnType<typeof hangingStreamingSession>;
  const parentPi = makeFakePi();
  await extensionFactory(parentPi as unknown as ExtensionAPI, undefined, async () => ({ session: (parentRun = hangingStreamingSession()).session } as any), fixture.paths);
  const childPi = makeFakePi();
  await extensionFactory(childPi as unknown as ExtensionAPI, undefined, async () => ({ session: (childRun = hangingStreamingSession()).session } as any), fixture.paths);

  const widgetLines: Array<string[] | undefined> = [];
  const parentCtx = fakeExecuteCtx({ cwd: fixture.cwd, sessionFile: parentFile });
  (parentCtx.ui as any).setWidget = (_key: string, lines: string[] | undefined) => widgetLines.push(lines);

  const parentAck = await parentPi.tool.execute("call-tree-parent", { agent: "scout", task: "parent work" }, undefined, undefined, parentCtx);
  const childAck = await childPi.tool.execute("call-tree-child", { agent: "scout", task: "child work" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd, sessionFile: childFile }));
  const parentJobId = (parentAck.details as { jobId: string }).jobId;
  const childJobId = (childAck.details as { jobId: string }).jobId;
  await waitUntil(() => (parentRun?.listeners.length ?? 0) > 0 && (childRun?.listeners.length ?? 0) > 0);

  childRun.emit([{ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.ts" } }]);

  const nested = widgetLines.at(-1)?.find((line) => line.includes(childJobId));
  assert.ok(nested !== undefined, `the child's job reached the root's widget: ${JSON.stringify(widgetLines.at(-1))}`);
  assert.match(nested, /^<dim> {2}/);
  assert.match(nested, /<dim>read<\/dim>/);

  await settleRunningJob(childPi, childJobId);
  await settleRunningJob(parentPi, parentJobId);
});

test("job tree: a root session that never attaches still repaints its widget on a progress event", async (t) => {
  const { pi, run, jobId, widgetLines } = await loadRootSessionWithWidget(t);

  run.emit([{ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.ts" } }]);

  const line = widgetLines.at(-1)?.find((candidate) => candidate.includes(jobId));
  assert.ok(line !== undefined, `the root's own job reached its widget: ${JSON.stringify(widgetLines.at(-1))}`);
  assert.match(line, /<dim>read<\/dim>/);

  await settleRunningJob(pi, jobId);
});

test("job tree: one progress event repaints the root widget exactly once", async (t) => {
  // A distinct key per render, so the widget's content dedupe cannot collapse two
  // repaints of the same event into one push: the pushes count renders here.
  let mark = 0;
  const perRenderTheme = {
    fg: (color: string, text: string) => `<${color}:${(mark += 1)}>${text}</${color}:${mark}>`,
    bold: (text: string) => `<b>${text}</b>`,
    bg: (color: string, text: string) => `<bg:${color}>${text}</bg:${color}>`,
  };
  const { pi, run, jobId, widgetLines } = await loadRootSessionWithWidget(t, perRenderTheme);

  const before = widgetLines.length;
  run.emit([{ type: "tool_execution_start", toolCallId: "t1", toolName: "read", args: { path: "a.ts" } }]);

  assert.equal(widgetLines.length - before, 1, `one event, one repaint: ${JSON.stringify(widgetLines.slice(before))}`);

  await settleRunningJob(pi, jobId);
});

// --- the job's expected child session file (JobSnapshot.sessionFile) ---

// The child's session file follows from what the launch already knows (the
// caller's session file, the runId, the fixed run index), so the job records it
// instead of waiting for a settled run to report one: /subagents peek can page
// the history from disk while the job is still running.
test("wiring: a launched job records the expected child session file, and only for a persisted caller", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const modelRuntime = { isUsingSubscription: () => false, getModel: () => ({ fake: true }) } as unknown as ModelRuntime;
  // One hanging session per run: each cancelled job then resolves its own
  // prompt and really settles (a shared fake would leave one hanging).
  const createSession = async () => ({ session: hangingStreamingSession().session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const callerFile = path.join(dir, "session.jsonl");
  fs.writeFileSync(callerFile, sessionJsonLine(sessionHeaderEntry), "utf8");

  // The snapshot exactly as /subagents peek reads it: through the getJob
  // accessor the peek command hands its own overlay component.
  const peekSnapshot = async (jobId: string): Promise<JobSnapshot | undefined> => {
    const ctx = fakePeekCommandCtx();
    await pi.commands.get("subagents")!.handler(`peek ${jobId}`, ctx as any);
    const component = ctx.customCalls[0].factory(
      { requestRender: () => {} },
      fakeTheme,
      { matches: () => false },
      () => ctx.customGates[0](undefined),
    ) as unknown as { deps: { getJob: () => JobSnapshot | undefined }; dispose(): void };
    try {
      return component.deps.getJob();
    } finally {
      component.dispose();
    }
  };

  const jobIds: string[] = [];
  try {
    const persisted = await pi.tool.execute("call-expected-file", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd, sessionFile: callerFile }));
    jobIds.push((persisted.details as { jobId: string }).jobId);
    const memoryOnly = await pi.tool.execute("call-memory-only", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
    jobIds.push((memoryOnly.details as { jobId: string }).jobId);

    // A worked literal in the convention, not a value recomputed the way the
    // wiring computes it: <parent-without-ext>/<runId>/run-0/session.jsonl.
    const persistedSnapshot = await peekSnapshot(jobIds[0]);
    assert.equal(persistedSnapshot?.sessionFile, path.join(dir, "session", "call-expected-file", "run-0", "session.jsonl"));
    // …which is exactly the directory childSessionDir names for this runId.
    assert.equal(persistedSnapshot?.sessionFile, path.join(childSessionDir(callerFile, "call-expected-file", 0)!, "session.jsonl"));

    // No persisted caller session: no path, and no key at all (scroll-back from
    // the in-memory transcript only — absence is not an error).
    const memorySnapshot = await peekSnapshot(jobIds[1]);
    assert.ok(memorySnapshot !== undefined);
    assert.equal("sessionFile" in memorySnapshot, false);
  } finally {
    for (const id of jobIds) await pi.commands.get("subagents")!.handler(`cancel ${id}`, fakeCommandCtx());
    await waitUntil(() => pi.sentMessages.length >= jobIds.length, 2000);
  }
});

// A relaunch has to record the model ref too: handleRelaunch's JobActionContext
// carries ctx.model for exactly that, so a retried job renders like a first one.
test("subagent_job retry: the relaunched job records the invoking context's model ref", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlAckEntry("S2201", "call-r", "scout", "do the thing"),
    rlCompletionEntry("S2201", "call-r", "failed", "scout", "do the thing"),
  ]);

  const jobTool = pi.tools.get(SUBAGENT_JOB_TOOL_NAME)!;
  const jobCtx = {
    ...fakeExecuteCtx({ cwd: fixture.cwd, sessionFile: parentFile }),
    model: { provider: "anthropic", id: "claude-opus-4-8" },
  };

  const retried = await jobTool.execute("tc-retry-model", { action: "retry", id: "call-r" }, undefined, undefined, jobCtx);
  assert.match(retried.content[0].text, /^Retrying scout as job S\d+/);

  // The ref reaches the view the user sees: its own line under the header.
  const listCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("list", listCtx);
  const listText = listCtx.notifications.at(-1)!.message;
  assert.ok(listText.split("\n").includes("  anthropic/claude-opus-4-8"), `expected a model line, got: ${listText}`);

  await waitUntil(() => pi.sentMessages.length > 0); // settle hygiene
});

// --- /subagents session wiring ---

const sessionJsonLine = (entry: unknown): string => JSON.stringify(entry);
const sessionHeaderEntry = { type: "session", version: 1, id: "s", cwd: "/work" };
const completedSubagentResult = (runId: string, agent: string): unknown => ({
  type: "custom_message",
  customType: "subagent-result",
  timestamp: "2026-01-01T00:00:05.000Z",
  details: { jobId: "S1001", runId, status: "completed", task: { agent, task: "do the thing" }, isError: false },
});

function makeSessionDir(t: { after: (fn: () => void) => void }): string {
  const dir = makeTmpDir();
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("wiring: /subagents session without a persisted session warns exactly once and does not crash", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  // fakeCommandCtx's sessionManager.getSessionFile() is undefined by default.
  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("session", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.equal(ctx.notifications[0].message, "No session file on disk yet - /subagents session needs a persisted session.");
});

test("wiring: /subagents session on a persisted session with a child run reports the info report", async (t) => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  // Real tmpdir fixture in childSessionDir's own convention:
  // <parent-without-ext>/<runId>/run-0/session.jsonl.
  const dir = makeSessionDir(t);
  const parentFile = path.join(dir, "session.jsonl");
  const childFile = path.join(dir, "session", "call-scout", "run-0", "session.jsonl");
  fs.mkdirSync(path.dirname(childFile), { recursive: true });
  fs.writeFileSync(parentFile, [
    sessionJsonLine(sessionHeaderEntry),
    sessionJsonLine(completedSubagentResult("call-scout", "scout")),
  ].join("\n"), "utf8");
  fs.writeFileSync(childFile, [
    sessionJsonLine({ ...sessionHeaderEntry, id: "c" }),
    sessionJsonLine({ type: "message", message: { role: "user", content: "Find fetch calls" } }),
    sessionJsonLine({
      type: "message",
      message: {
        role: "assistant", provider: "anthropic", model: "claude-sonnet-4", timestamp: 1_700_000_000_000,
        usage: { input: 700, output: 80, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0041 } },
      },
    }),
  ].join("\n"), "utf8");

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("session", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "info");
  assert.match(ctx.notifications[0].message, /Subagent Session Report/);
  assert.match(ctx.notifications[0].message, /scout: 1 run/);
});

test("wiring: an active registry job labels its orphaned child directory as running", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners } = hangingStreamingSession();
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  // Launch a real hanging job; the registry's runId is the tool call id.
  const result = await pi.tool.execute("call-orphan-live", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (result.details as { jobId: string }).jobId;
  await waitUntil(() => listeners.length > 0);

  // The run's child dir exists on disk, but its completion message never
  // reached the fixture parent session file: the orphan branch applies, and
  // the still-active registry job labels it "running" instead of "unknown".
  const dir = makeSessionDir(t);
  const parentFile = path.join(dir, "session.jsonl");
  const childFile = path.join(dir, "session", "call-orphan-live", "run-0", "session.jsonl");
  fs.mkdirSync(path.dirname(childFile), { recursive: true });
  fs.writeFileSync(parentFile, sessionJsonLine(sessionHeaderEntry), "utf8");
  fs.writeFileSync(childFile, [
    sessionJsonLine({ ...sessionHeaderEntry, id: "c" }),
    sessionJsonLine({ type: "message", message: { role: "user", content: "mid-flight task" } }),
  ].join("\n"), "utf8");

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("session", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "info");
  assert.match(ctx.notifications[0].message, /Subagent Session Report/);
  assert.match(ctx.notifications[0].message, /running 1/);
  assert.match(ctx.notifications[0].message, /scout: 1 run/);
  assert.doesNotMatch(ctx.notifications[0].message, /\(orphaned\)/);

  await settleRunningJob(pi, jobId);
});

test("wiring: /subagents session combines the in-memory Main Session entries with the reconciled child runs", async (t) => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  // Persisted parent with one settled child run on disk (childSessionDir
  // convention), plus in-memory parent entries carrying their own usage:
  // the report should show Main, Subagents, and the combined Total.
  const dir = makeSessionDir(t);
  const parentFile = path.join(dir, "session.jsonl");
  const childFile = path.join(dir, "session", "call-main-test", "run-0", "session.jsonl");
  fs.mkdirSync(path.dirname(childFile), { recursive: true });
  fs.writeFileSync(parentFile, [
    sessionJsonLine(sessionHeaderEntry),
    sessionJsonLine(completedSubagentResult("call-main-test", "scout")),
  ].join("\n"), "utf8");
  fs.writeFileSync(childFile, [
    sessionJsonLine({ ...sessionHeaderEntry, id: "c" }),
    sessionJsonLine({
      type: "message",
      message: {
        role: "assistant", provider: "anthropic", model: "claude-sonnet-4", timestamp: 1_700_000_000_000,
        usage: { input: 700, output: 80, cacheRead: 0, cacheWrite: 0, cost: { total: 0.0041 } },
      },
    }),
  ].join("\n"), "utf8");

  const ctx = fakeCommandCtx({
    sessionFile: parentFile,
    entries: [
      sessionHeaderEntry,
      {
        type: "message",
        message: {
          role: "assistant", provider: "anthropic", model: "claude-main", timestamp: 1_700_000_000_000,
          usage: { input: 500, output: 40, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
        },
      },
      { type: "message", message: { role: "toolResult", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.002 } } } },
    ],
  });
  await pi.commands.get("subagents")!.handler("session", ctx);

  const text = ctx.notifications.at(-1)!.message;
  // MAIN is computed from getEntries(): its key (claude-main) cannot appear
  // without the parent entries reaching the report.
  assert.match(text, /Main Session/);
  assert.match(text, /claude-main/);
  assert.match(text, /Subagents/);
  assert.match(text, /Total \(Main \+ Subagents\)/);
});

// --- subagent footer status line wiring ---

test("wiring: no status line before the first settle, one per settle afterwards, tokens summed across runs", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  // One fresh hanging session per launch, usage riding on the emitted
  // assistant message_end (the settle snapshot comes from the same events).
  const launched: ReturnType<typeof hangingStreamingSession>[] = [];
  const modelRuntime = { isUsingSubscription: () => false, getModel: () => ({ fake: true }) } as unknown as ModelRuntime;
  const createSession = async () => {
    const hanging = hangingStreamingSession();
    launched.push(hanging);
    return { session: hanging.session } as any;
  };
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  const launchCtx = fakeExecuteCtx({ cwd: fixture.cwd });
  const r1 = await pi.tool.execute("call-status-a", { agent: "scout", task: "x" }, undefined, undefined, launchCtx);
  await waitUntil(() => launched.length > 0 && launched[0].listeners.length > 0);
  launched[0].emit([
    { type: "message_end", message: { role: "assistant", provider: "anthropic", usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cost: { total: 0.005 } } } },
  ]);

  // Nothing settled yet: the status line must not exist.
  assert.deepEqual(launchCtx.setStatusCalls, []);

  const cancelCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("cancel", cancelCtx);
  await waitUntil(() => pi.sentMessages.length > 0);
  // The registry hands each settle to onSettled exactly once: one call,
  // with the run's own cost (cancelled runs still carry spent usage).
  assert.deepEqual(cancelCtx.setStatusCalls, [
    { key: "pi-simple-agents:subagents", text: "sub: 1 run, 10 tok, $0.005" },
  ]);

  // Second job: the accumulator sums both settles.
  const r2 = await pi.tool.execute("call-status-b", { agent: "scout", task: "y" }, undefined, undefined, launchCtx);
  await waitUntil(() => launched.length > 1 && launched[1].listeners.length > 0);
  launched[1].emit([
    { type: "message_end", message: { role: "assistant", provider: "anthropic", usage: { input: 12, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0.004 } } } },
  ]);
  const settleCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler(`cancel ${r2.details.jobId}`, settleCtx);
  await waitUntil(() => pi.sentMessages.length > 1);
  assert.deepEqual(settleCtx.setStatusCalls, [
    { key: "pi-simple-agents:subagents", text: "sub: 2 runs, 22 tok, $0.009" },
  ]);
});

test("wiring: session_shutdown clears the footer status line", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners } = hangingStreamingSession();
  const modelRuntime = { isUsingSubscription: () => false, getModel: () => ({ fake: true }) } as unknown as ModelRuntime;
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  const launchCtx = fakeExecuteCtx({ cwd: fixture.cwd });
  await pi.tool.execute("call-status-shutdown", { agent: "scout", task: "x" }, undefined, undefined, launchCtx);
  await waitUntil(() => listeners.length > 0);
  const settleCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("cancel", settleCtx);
  await waitUntil(() => pi.sentMessages.length > 0);
  assert.equal(settleCtx.setStatusCalls.length, 1);

  const shutdownCtx = fakeCommandCtx();
  await pi.handlers.get("session_shutdown")!({ type: "session_shutdown" }, shutdownCtx);
  assert.deepEqual(shutdownCtx.setStatusCalls, [
    { key: "pi-simple-agents:subagents", text: undefined },
  ]);
});

test("wiring: /subagents clear does not touch the footer status line", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  // The accumulator is effective session spend: clear() drops finished jobs
  // from the list, not from the footer (only shutdown clears the line).
  const ctx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler("clear", ctx);
  assert.deepEqual(ctx.setStatusCalls, []);
});

// --- pi.appendUsage recording of settled subagent spend ---

test("wiring: a settled job with spend but no attested provider/model records nothing", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners, emit } = hangingStreamingSession();
  const modelRuntime = { isUsingSubscription: () => false, getModel: () => ({ fake: true }) } as unknown as ModelRuntime;
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  const launchCtx = fakeExecuteCtx({ cwd: fixture.cwd });
  const result = await pi.tool.execute("call-usage-unattested", { agent: "scout", task: "x" }, undefined, undefined, launchCtx);
  await waitUntil(() => listeners.length > 0);
  // A toolResult's own usage: tokens spent with no assistant reply, so the run
  // has no provider/model to attest.
  emit([
    { type: "message_end", message: { role: "toolResult", usage: { input: 3, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } },
  ]);

  const settleCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler(`cancel ${(result.details as { jobId: string }).jobId}`, settleCtx);
  await waitUntil(() => pi.sentMessages.length > 0);

  assert.deepEqual(pi.appendUsageCalls, []);
  // The tokens did reach the footer accumulator: what is missing is the
  // attestation, not the spend.
  assert.match(settleCtx.setStatusCalls.at(-1)!.text!, /3 tok/);
});

test("wiring: a zero-usage run or a job that never reached the model records nothing", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners, emit } = hangingStreamingSession();
  const modelRuntime = { isUsingSubscription: () => false, getModel: () => ({ fake: true }) } as unknown as ModelRuntime;
  let sessions = 0;
  const createSession = async () => {
    sessions += 1;
    if (sessions === 1) return { session } as any;
    throw new Error("no session for this run");
  };
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  const launchCtx = fakeExecuteCtx({ cwd: fixture.cwd });
  const zeroUsage = await pi.tool.execute("call-usage-zero", { agent: "scout", task: "x" }, undefined, undefined, launchCtx);
  await waitUntil(() => listeners.length > 0);
  emit([
    { type: "message_end", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } } } },
  ]);
  await pi.commands.get("subagents")!.handler(`cancel ${(zeroUsage.details as { jobId: string }).jobId}`, fakeCommandCtx());
  await waitUntil(() => pi.sentMessages.length > 0);
  assert.deepEqual(pi.appendUsageCalls, []);

  // Second job: createSession throws, so the run never spends a token.
  await pi.tool.execute("call-usage-errored", { agent: "scout", task: "y" }, undefined, undefined, launchCtx);
  await waitUntil(() => pi.sentMessages.length > 1);
  assert.deepEqual(pi.appendUsageCalls, []);
});

test("wiring: a settled job with attested usage records exactly one appendUsage entry", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners, emit } = hangingStreamingSession();
  const modelRuntime = { isUsingSubscription: () => false, getModel: () => ({ fake: true }) } as unknown as ModelRuntime;
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  const launchCtx = fakeExecuteCtx({ cwd: fixture.cwd });
  const result = await pi.tool.execute("call-usage-recorded", { agent: "scout", task: "x" }, undefined, undefined, launchCtx);
  await waitUntil(() => listeners.length > 0);
  emit([
    { type: "message_end", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4", usage: { input: 7, output: 3, cacheRead: 0, cacheWrite: 0, cost: { total: 0.005 } } } },
  ]);

  await pi.commands.get("subagents")!.handler(`cancel ${(result.details as { jobId: string }).jobId}`, fakeCommandCtx());
  await waitUntil(() => pi.sentMessages.length > 0);

  assert.deepEqual(pi.appendUsageCalls, [
    {
      kind: "subagent",
      provider: "anthropic",
      model: "claude-sonnet-4",
      note: "scout",
      usage: {
        input: 7, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 10,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.005 },
      },
    },
  ]);
});

// --- /subagents retry | continue ---

// relaunchRunId: kind-namespaced, per-attempt unique, and never longer than
// the 64-char directory segment runIdDirName allows.
test("relaunchRunId: kind-namespaced and per-attempt unique", () => {
  assert.equal(relaunchRunId("retry", "call-1", 2), "retry-call-1-2");
  assert.equal(relaunchRunId("continue", "call-1", 1), "continue-call-1-1");
  assert.notEqual(relaunchRunId("retry", "call-1", 1), relaunchRunId("retry", "call-1", 2));
  assert.notEqual(relaunchRunId("retry", "call-1", 1), relaunchRunId("continue", "call-1", 1));
  const long = "toolu_" + "x".repeat(300);
  for (const kind of ["retry", "continue"] as const) {
    const segment = runIdDirName(relaunchRunId(kind, long, 1));
    assert.ok(segment.length <= 64, `expected segment length <= 64, got ${segment.length}`);
    assert.notEqual(segment, runIdDirName(relaunchRunId("retry", long, 2)));
  }
});

// Disk fixtures for the command wiring: entries and child files at exactly
// the paths buildRelaunchCandidates reads (nodeReconcileFs walks real disk).
const rlJsonl = (entry: unknown): string => JSON.stringify(entry);

const rlAckEntry = (jobId: string, runId: string, agent: string, task: string, params?: unknown): unknown => ({
  type: "message",
  message: {
    role: "toolResult",
    toolCallId: "tc-1",
    toolName: "subagent",
    content: [{ type: "text", text: `Started background subagent job ${jobId}` }],
    isError: false,
    details: params !== undefined
      ? { jobId, runId, task: { agent, task }, params }
      : { jobId, runId, task: { agent, task } },
  },
});

const rlCompletionEntry = (jobId: string, runId: string, status: string, agent: string, task: string): unknown => ({
  type: "custom_message",
  customType: "subagent-result",
  timestamp: "2026-01-01T00:00:05.000Z",
  details: { jobId, runId, status, isError: status !== "completed", task: { agent, task } },
});

function rlChildFile(dir: string, runId: string, firstUserText = "mid-flight work"): string {
  const childFile = path.join(dir, "session", runId, "run-0", "session.jsonl");
  fs.mkdirSync(path.dirname(childFile), { recursive: true });
  fs.writeFileSync(
    childFile,
    [rlJsonl({ ...sessionHeaderEntry, id: "child" }), rlJsonl({ type: "message", message: { role: "user", content: firstUserText } })].join("\n"),
    "utf8",
  );
  return childFile;
}

function rlParentFile(dir: string, entries: unknown[]): string {
  const parentFile = path.join(dir, "session.jsonl");
  fs.writeFileSync(
    parentFile,
    [rlJsonl(sessionHeaderEntry), ...entries.map(rlJsonl)].join("\n"),
    "utf8",
  );
  return parentFile;
}

// Each relaunch that goes through the command ends up in a REAL
// runSingleTask (real child-session creation under the fixture paths); this
// capture records the session manager handed to createSession, the task
// text actually prompted, and the full createSession options (model,
// thinkingLevel, tools — the seam run.ts exposes) so the recorded-params
// tests can pin what a faithful relaunch actually runs with, without a
// fake session manager.
function relaunchLaunchCapture() {
  const launches: { sessionManager?: unknown; promptArgs: string[]; sessionOptions: Record<string, unknown>; subscriptions: number }[] = [];
  const createSession = async (options: Record<string, unknown>) => {
    const promptArgs: string[] = [];
    // The session's subscribe() is counted, not stored: runAgentViaSdk always
    // subscribes its usage/event collector once, and adds exactly one more
    // subscription (the turn counter) when the agent carries a maxTurns —
    // a recorded-params relaunch proves its recorded maxTurns reached the
    // run when the count is 2.
    let subscriptions = 0;
    const session = {
      getAllTools: () => [],
      bindExtensions: async () => {},
      extensionRunner: { hasHandlers: () => false, emit: async () => {} },
      subscribe: () => { subscriptions += 1; return () => {}; },
      prompt: async (task: string) => { promptArgs.push(task); },
      getLastAssistantText: () => "done",
      getContextUsage: () => undefined,
      dispose: () => {},
      abort: () => {},
    };
    launches.push({
      sessionManager: options.sessionManager,
      promptArgs,
      sessionOptions: options,
      // Getter, not a snapshot: `subscriptions` is a primitive the run only
      // increments AFTER createSession returns; a plain property would freeze
      // the pre-run zero into the record (promptArgs only worked because it
      // is a mutable array reference).
      get subscriptions() {
        return subscriptions;
      },
    });
    const dbg = new Proxy(session, {
      get(target, prop) {
        const v = (target as Record<string | symbol, unknown>)[prop];
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    return { session: dbg } as any;
  };
  return { launches, createSession };
}

// A fake ModelRuntime that resolves ANY "provider/modelId" ref (a first
// launch of the recorded ref would resolve the same way) and records each
// getModel call, so a recorded-params relaunch asserts both that the
// recorded ref was requested and that createSession received the
// corresponding resolved model object.
function recordingModelRuntime() {
  const requested: Array<{ provider: string; modelId: string }> = [];
  const runtime = {
    isUsingSubscription: () => false,
    getModel: (provider: string, modelId: string) => {
      requested.push({ provider, modelId });
      return { resolvedRef: `${provider}/${modelId}` };
    },
  };
  return { requested, runtime: runtime as unknown as ModelRuntime };
}

test("wiring: /subagents retry (bare, single candidate) launches a new job with the original task and the agent defaults, no overrides", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlAckEntry("S2001", "call-a", "scout", "do the thing"),
    rlCompletionEntry("S2001", "call-a", "failed", "scout", "do the thing"),
  ]);
  rlChildFile(dir, "call-a");

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("retry", ctx);

  const notification = ctx.notifications.at(-1)!;
  assert.equal(notification.type, "info");
  // Legacy ack (no recorded params): anchored to the exact legacy sentence.
  assert.match(
    notification.message,
    /^Retrying scout as job S\d+ \(runId retry-call-a-1\) — the original call's parameters were not recorded; running the agent's defaults\.$/,
  );
  assert.match(notification.message, /were not recorded/);

  await waitUntil(() => launches.length > 0);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].promptArgs.at(-1), "do the thing");
  const sessionManager = launches[0].sessionManager as { getSessionFile?: () => string | undefined };
  const newFile = sessionManager.getSessionFile?.() ?? "";
  assert.ok(newFile.includes("retry-call-a-1"), `expected the new job under the relaunch runId dir, got ${newFile}`);
  assert.equal(newFile, path.join(childSessionDir(parentFile, "retry-call-a-1", 0)!, "session.jsonl"));

  await waitUntil(() => pi.sentMessages.length > 0); // settle hygiene
});

test("wiring: /subagents retry naming an agent no longer on disk resolves verbatim and launches nothing", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlCompletionEntry("S2002", "call-gone", "failed", "gone-agent", "x"),
  ]);

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("retry call-gone", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.equal(
    ctx.notifications[0].message,
    "Unknown agent: gone-agent. Available agents: scout",
  );
  // No launch ever happened (deterministic: the capture's createSession
  // never ran, the registry never started a job).
  assert.equal(launches.length, 0);
});

test("wiring: bare /subagents retry with two failed runs lists them and launches nothing", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlCompletionEntry("S2003", "call-a", "failed", "scout", "first"),
    rlCompletionEntry("S2004", "call-b", "failed", "scout", "second"),
  ]);

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("retry", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "info");
  const message = ctx.notifications[0].message;
  assert.match(message, /specify an id:/);
  assert.ok(message.includes("call-a") && message.includes("call-b"));
  assert.ok(message.includes("failed"));
  assert.equal(launches.length, 0);
});

test("wiring: bare retry skips cancelled runs; an explicit id re-dispatches one with the cancelled note", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);


  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlCompletionEntry("S2005", "call-c", "cancelled", "scout", "cancelled task"),
  ]);

  // Bare: cancelled is user intent, never a bare/retry candidate.
  const bareCtx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("retry", bareCtx);
  assert.equal(bareCtx.notifications.length, 1);
  assert.equal(bareCtx.notifications[0].type, "info");
  assert.equal(bareCtx.notifications[0].message, "No retryable runs found in this session.");
  assert.equal(launches.length, 0);

  // Explicit: allowed, with the note.
  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("retry call-c", ctx);
  const notification = ctx.notifications.at(-1)!;
  assert.equal(notification.type, "info");
  assert.match(notification.message, /Retrying scout as job S\d+/);
  assert.match(notification.message, /settled as cancelled/);
  assert.match(notification.message, /explicit request/);

  await waitUntil(() => launches.length > 0);
  assert.equal(launches[0].promptArgs.at(-1), "cancelled task");
  await waitUntil(() => pi.sentMessages.length > 0);
});

test("wiring: bare continue skips runs settled as cancelled; an explicit id continues one with the cancelled note", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlCompletionEntry("S2010a", "call-cc", "cancelled", "scout", "cancelled task"),
  ]);
  rlChildFile(dir, "call-cc");

  // Bare: a cancelled run is user intent even WITH a persisted child —
  // bare continue must not auto-pick it (same rule bare retry applies).
  const bareCtx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("continue", bareCtx);
  assert.equal(bareCtx.notifications.length, 1);
  assert.equal(bareCtx.notifications[0].type, "info");
  assert.equal(bareCtx.notifications[0].message, "No continuable runs found in this session.");
  assert.equal(launches.length, 0);

  // Explicit: allowed, and the output carries the cancelled note (the same
  // wording an explicit retry of a cancelled run shows).
  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("continue call-cc", ctx);
  const notification = ctx.notifications.at(-1)!;
  assert.equal(notification.type, "info");
  assert.match(notification.message, /^Continuing scout as job S\d+ from .*call-cc.*run-0.*session\.jsonl/);
  assert.match(notification.message, /settled as cancelled/);
  assert.match(notification.message, /explicit request/);

  await waitUntil(() => launches.length > 0);
  assert.equal(launches[0].promptArgs.at(-1), CONTINUATION_PROMPT);
  await waitUntil(() => pi.sentMessages.length > 0);
});

test("wiring: /subagents retry with recorded params reconstructs them, re-validates, and launches with the original call's parameters", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  const { requested, runtime } = recordingModelRuntime();
  await extensionFactory(pi as unknown as ExtensionAPI, async () => runtime, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    // The ack records the call's requested overrides (details.params);
    // "subagent" is a tool name the fake session trivially satisfies, so
    // the run neither waits the MCP grace nor fails the missing-tools check.
    rlAckEntry("S2101", "call-p", "scout", "do the thing", {
      model: "zprov/zmodel-rec", thinking: "high", tools: ["subagent"], maxTurns: 3,
    }),
    rlCompletionEntry("S2101", "call-p", "failed", "scout", "do the thing"),
  ]);

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("retry", ctx);

  const notification = ctx.notifications.at(-1)!;
  assert.equal(notification.type, "info");
  assert.match(
    notification.message,
    /^Retrying scout as job S\d+ \(runId retry-call-p-1\) — re-dispatched with the original call's parameters\.$/,
  );

  // The relaunch goes through the same runSingleTask → applyInvocationOverride
  // pipeline a first launch does: createSession receives the recorded model
  // (resolved through getModel from the recorded ref), thinking level, tool
  // whitelist, and the task is re-prompted verbatim.
  await waitUntil(() => launches.length > 0);
  assert.equal(launches.length, 1);
  assert.deepEqual(requested, [{ provider: "zprov", modelId: "zmodel-rec" }]);
  assert.deepEqual(launches[0].sessionOptions.model, { resolvedRef: "zprov/zmodel-rec" });
  assert.equal(launches[0].sessionOptions.thinkingLevel, "high");
  // …plus the names runSingleTask's child-tool extras grant this child: the
  // recorded whitelist arrives first, then the injected callback tool, the
  // budget tool (the recorded maxTurns is a defined budget) and the job tool
  // (src/callback-tool.ts, src/budget.ts).
  assert.deepEqual(launches[0].sessionOptions.tools, ["subagent", "subagent_callback", "subagent_budget", "subagent_job"]);
  // Recorded maxTurns smoke: the extra session subscription is the turn
  // counter, which resolveMaxTurns only installs for a resolved maxTurns —
  // its counter starts at zero in the fresh (forked or new) session, so the
  // recorded budget is a full budget for the relaunch, never a remainder.
  // The subscriptions happen after createSession returns, so wait for the
  // count instead of asserting it synchronously.
  await waitUntil(() => launches[0].subscriptions >= 2);
  assert.equal(launches[0].subscriptions, 2);
  assert.equal(launches[0].promptArgs.at(-1), "do the thing");

  await waitUntil(() => pi.sentMessages.length > 0); // settle hygiene
});

test("wiring: /subagents retry with an out-of-range recorded maxTurns launches and degrades visibly to the agent's own value", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    // 200 is a well-typed maxTurns whose range no layer validated at
    // record time; the relaunch-revalidation chokepoint judges it now.
    rlAckEntry("S2104", "call-mt", "scout", "do the thing", { tools: ["subagent"], maxTurns: 200 }),
    rlCompletionEntry("S2104", "call-mt", "failed", "scout", "do the thing"),
  ]);

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("retry", ctx);

  // The relaunch is NOT clamped and NOT failed: it launches, and the output
  // says the recorded value was dropped — the agent's own value applies.
  const notification = ctx.notifications.at(-1)!;
  assert.equal(notification.type, "info");
  assert.match(
    notification.message,
    /^Retrying scout as job S\d+ \(runId retry-call-mt-1\) — re-dispatched with the original call's parameters \(the recorded maxTurns 200 is out of range; the agent's own value applies\)\.$/,
  );

  await waitUntil(() => launches.length > 0);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].promptArgs.at(-1), "do the thing");
  // resolveMaxTurns installs its turn-counter subscription only for an
  // in-range maxTurns, so the dropped budget leaves exactly one
  // subscription (the usage collector) where an in-range one would give 2.
  await waitUntil(() => launches[0].subscriptions >= 1);
  assert.equal(launches[0].subscriptions, 1);

  await waitUntil(() => pi.sentMessages.length > 0); // settle hygiene
});

test("wiring: /subagents retry with an out-of-range recorded timeoutMs launches with the same visible degrade", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    // Above the 2h ceiling, still a well-typed number.
    rlAckEntry("S2105", "call-to", "scout", "do the thing", { tools: ["subagent"], timeoutMs: 999999999 }),
    rlCompletionEntry("S2105", "call-to", "failed", "scout", "do the thing"),
  ]);

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("retry", ctx);

  const notification = ctx.notifications.at(-1)!;
  assert.equal(notification.type, "info");
  assert.match(
    notification.message,
    /^Retrying scout as job S\d+ \(runId retry-call-to-1\) — re-dispatched with the original call's parameters \(the recorded timeoutMs 999999999 is out of range; the agent's own value applies\)\.$/,
  );

  await waitUntil(() => launches.length > 0);
  assert.equal(launches.length, 1);
  // No maxTurns was recorded either, so again only the usage collector.
  await waitUntil(() => launches[0].subscriptions >= 1);
  assert.equal(launches[0].subscriptions, 1);

  await waitUntil(() => pi.sentMessages.length > 0); // settle hygiene
});

test("wiring: /subagents retry with a well-typed but malformed recorded model warns that validation failed and launches nothing", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlAckEntry("S2102", "call-bad", "scout", "x", { model: "no-slash" }),
    rlCompletionEntry("S2102", "call-bad", "failed", "scout", "x"),
  ]);

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("retry", ctx);

  // The recorded model ref is re-validated through the same
  // validateSubagentParams path the tool uses; a malformed ref stops before
  // any launch.
  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.match(
    ctx.notifications[0].message,
    /^Run call-bad's recorded parameters failed validation \(/,
  );
  assert.match(ctx.notifications[0].message, /"model" must be a string in "provider\/modelId" form/);
  assert.match(ctx.notifications[0].message, /— nothing was launched\.$/);
  assert.equal(launches.length, 0);
});

test("wiring: /subagents retry of an orphan with no ack reports the unknown-agent resolution error", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, []); // no ack, no completion
  rlChildFile(dir, "call-orph");

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("retry call-orph", ctx);

  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.match(ctx.notifications[0].message, /Unknown agent: unknown\. Available agents: scout/);
  assert.equal(launches.length, 0);
});

test("wiring: /subagents continue on a run with no persisted child reports not-continuable; bare continue with none reports the none text", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlCompletionEntry("S2006", "call-e", "errored", "scout", "x"),
  ]); // errored with NO child dir on disk

  const bareCtx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("continue", bareCtx);
  assert.equal(bareCtx.notifications.length, 1);
  assert.equal(bareCtx.notifications[0].type, "info");
  assert.equal(bareCtx.notifications[0].message, "No continuable runs found in this session.");

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("continue call-e", ctx);
  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.match(ctx.notifications[0].message, /call-e/);
  assert.match(ctx.notifications[0].message, /no persisted child session/);
  assert.match(ctx.notifications[0].message, /\/subagents retry re-dispatches it instead\./);
  assert.equal(launches.length, 0);
});

test("wiring: /subagents continue on a run with a persisted child seeds a session from it and prompts CONTINUATION_PROMPT, with the recorded params", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  const { requested, runtime } = recordingModelRuntime();
  await extensionFactory(pi as unknown as ExtensionAPI, async () => runtime, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlAckEntry("S2007", "call-t", "scout", "the interrupted task", { model: "zprov/zmodel-cont", thinking: "high" }),
  ]);
  const childFile = rlChildFile(dir, "call-t", "the interrupted first message");

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("continue call-t", ctx);

  const notification = ctx.notifications.at(-1)!;
  assert.equal(notification.type, "info");
  assert.match(
    notification.message,
    /^Continuing scout as job S\d+ from .*call-t.*run-0.*session\.jsonl — the new session branches from the interrupted one/,
  );
  assert.match(
    notification.message,
    /the agent re-verifies half-done work first, then continues with the original call's parameters \(same maxTurns budget: the fork restarts the turn counter at zero\)\.$/,
  );

  await waitUntil(() => launches.length > 0);
  assert.equal(launches[0].promptArgs.at(-1), CONTINUATION_PROMPT);
  // The continuation re-enters the same pipeline a first launch does, so
  // the recorded model/thinking reach createSession like any per-call override.
  assert.deepEqual(requested, [{ provider: "zprov", modelId: "zmodel-cont" }]);
  assert.deepEqual(launches[0].sessionOptions.model, { resolvedRef: "zprov/zmodel-cont" });
  assert.equal(launches[0].sessionOptions.thinkingLevel, "high");
  const manager = launches[0].sessionManager as { getSessionFile?: () => string | undefined; getEntries?: () => Array<{ type: string; message?: { role?: string; content?: unknown } }> };
  assert.notEqual(manager.getSessionFile?.(), childFile, "the fork is a NEW file, never the seed");
  assert.ok(manager.getEntries?.().some((e) => e.type === "message" && JSON.stringify(e.message).includes("the interrupted first message")));
  await waitUntil(() => pi.sentMessages.length > 0);
});

test("wiring: /subagents continue with a legacy ack (no recorded params) runs the agent defaults and says so", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlAckEntry("S2103", "call-leg", "scout", "legacy recorded nothing"),
  ]);
  rlChildFile(dir, "call-leg");

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("continue call-leg", ctx);

  const notification = ctx.notifications.at(-1)!;
  assert.equal(notification.type, "info");
  // Anchored legacy sentence: the fork/continuation prefix is unchanged,
  // the tail reports the not-recorded fallback.
  assert.match(
    notification.message,
    /^Continuing scout as job S\d+ from .*call-leg.*run-0.*session\.jsonl — the new session branches from the interrupted one; the agent re-verifies half-done work first; the original call's parameters were not recorded, so the agent's defaults apply\.$/,
  );

  await waitUntil(() => launches.length > 0);
  assert.equal(launches[0].promptArgs.at(-1), CONTINUATION_PROMPT);
  // The agent's own defaults: frontmatter carried neither a model nor a
  // thinking level, so createSession is handed nothing to override with.
  assert.equal(launches[0].sessionOptions.model, undefined);
  assert.equal(launches[0].sessionOptions.thinkingLevel, undefined);
  await waitUntil(() => pi.sentMessages.length > 0);
});

test("wiring: an orphan can only be continued once per session (second attempt reports consumed)", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlAckEntry("S2008", "raw-orph", "scout", "aknowledged but crashed"),
  ]);
  rlChildFile(dir, "raw-orph");

  const first = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("continue raw-orph", first);
  await waitUntil(() => launches.length > 0);
  assert.match(first.notifications.at(-1)!.message, /^Continuing scout as job S\d+/);
  await waitUntil(() => pi.sentMessages.length > 0);

  const second = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("continue raw-orph", second);
  assert.equal(second.notifications.length, 1);
  assert.equal(second.notifications[0].type, "warning");
  assert.match(second.notifications[0].message, /already retried or continued in this session/);
});

test("wiring: /subagents retry with an explicit token matching nothing reports not-found", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, undefined, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlCompletionEntry("S2009", "call-a", "failed", "scout", "x"),
  ]);

  const ctx = fakeCommandCtx({ sessionFile: parentFile });
  await pi.commands.get("subagents")!.handler("retry nonsuch", ctx);
  assert.equal(ctx.notifications.length, 1);
  assert.equal(ctx.notifications[0].type, "warning");
  assert.match(ctx.notifications[0].message, /nonsuch/);
  assert.match(ctx.notifications[0].message, /No settled subagent run matching/);
});

test("wiring: /subagents retry|continue without a persisted session warns exactly once", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  for (const args of ["retry", "continue"]) {
    const ctx = fakeCommandCtx();
    await pi.commands.get("subagents")!.handler(args, ctx);
    assert.equal(ctx.notifications.length, 1);
    assert.equal(ctx.notifications[0].type, "warning");
    assert.match(ctx.notifications[0].message, /No session file on disk yet/);
  }
});

test("wiring: the subagents command description names retry and continue", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);
  assert.match(pi.commands.get("subagents")!.description ?? "", /retry\|continue/);
});

// --- subagent_job tool ---

// The tool registration itself: name/label/description/parameters come from
// the job tool's own constants; no executionMode override, since repeated
// interventions on one job are allowed and need no serialization.
test("wiring: registers the subagent_job tool with the job description and no custom rendering", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, undefined, fixture.paths);

  const jobTool = pi.tools.get(SUBAGENT_JOB_TOOL_NAME)!;
  assert.ok(jobTool, "the subagent_job tool must be registered");
  assert.equal(jobTool.name, "subagent_job");
  assert.equal(jobTool.label, "Subagent job");
  assert.equal(jobTool.description, SUBAGENT_JOB_DESCRIPTION);
  assert.equal(jobTool.executionMode, undefined);
  // The model reads the result text; there is nothing to render.
  assert.equal(jobTool.renderCall, undefined);
  assert.equal(jobTool.renderResult, undefined);
  // The subagent registration is untouched by the second tool.
  assert.equal(pi.tool.name, "subagent");
  assert.equal(pi.tool.label, "Subagent");
});

// A malformed call is an error (isError); everything the job itself answers is
// plain text. These cover the two structural cases the tool guards itself.
test("subagent_job execute: an action outside the seven is an error, nothing is dispatched", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, undefined, fixture.paths);
  const jobTool = pi.tools.get(SUBAGENT_JOB_TOOL_NAME)!;

  const result = await jobTool.execute("tc-bad-action", { action: "restart" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));

  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Unknown action "restart"/);
});

test("subagent_job execute: steer/followUp without a message (or with an empty one) is an error", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, undefined, fixture.paths);
  const jobTool = pi.tools.get(SUBAGENT_JOB_TOOL_NAME)!;

  for (const params of [
    { action: "steer" },
    { action: "steer", message: "" },
    { action: "followUp" },
    { action: "followUp", message: "" },
  ]) {
    const result = await jobTool.execute("tc-no-message", params, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
    assert.equal(result.isError, true, `expected isError for ${JSON.stringify(params)}`);
    assert.match(result.content[0].text, /needs a non-empty "message"/);
  }
});

// Read-only views are normal results even when there is nothing to view: the
// call was well formed, the registry is just empty.
test("subagent_job execute: status and list on an empty registry are normal results with the empty-registry text", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, undefined, fixture.paths);
  const jobTool = pi.tools.get(SUBAGENT_JOB_TOOL_NAME)!;

  for (const action of ["status", "list"]) {
    const result = await jobTool.execute("tc-empty", { action }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.content, [{ type: "text", text: NO_JOBS_TEXT }]);
    assert.equal(result.details.action, action);
    assert.equal(result.details.id, undefined);
  }
});

test("subagent_job execute: status with an unknown id is a normal result with the shared not-found wording", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, undefined, fixture.paths);
  const jobTool = pi.tools.get(SUBAGENT_JOB_TOOL_NAME)!;

  const result = await jobTool.execute("tc-unknown", { action: "status", id: "S9999" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));

  assert.equal(result.isError, undefined);
  assert.deepEqual(result.content, [{ type: "text", text: jobNotFoundText("S9999") }]);
  assert.equal(result.details.id, "S9999");
});

// No per-job cap: a repeated intervention on the same job reaches the
// registry's real guards and reports whatever the registry answered.
test("subagent_job execute: repeated interventions on the same job act or hit the real guards, never a refusal", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners, steerCalls } = hangingStreamingSession();
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const launched = await pi.tool.execute("call-repeat-cancel", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (launched.details as { jobId: string }).jobId;
  await waitUntil(() => listeners.length > 0);

  const jobTool = pi.tools.get(SUBAGENT_JOB_TOOL_NAME)!;
  const jobCtx = fakeExecuteCtx({ cwd: fixture.cwd });

  const first = await jobTool.execute("tc-cancel-1", { action: "cancel", id: jobId }, undefined, undefined, jobCtx);
  assert.equal(first.isError, undefined);
  // Same cancel wording the /subagents command path shows (one shared view).
  assert.equal(first.content[0].text, `Cancelling job ${jobId}\u2026`);

  // Second cancel of the same job: not refused, it reaches the registry again.
  // Both arms are real registry outcomes: "cancelling" while the abort is
  // still in flight (a cancelling job is still active) and the not-running
  // arm once it settled — which one lands depends on a microtask race.
  const second = await jobTool.execute("tc-cancel-2", { action: "cancel", id: jobId }, undefined, undefined, jobCtx);
  assert.equal(second.isError, undefined);
  assert.doesNotMatch(second.content[0].text, /limit is spent|refus/i);
  assert.match(second.content[0].text, new RegExp(`^(Cancelling job ${jobId}\u2026|Job ${jobId} is already cancelled \u2014 nothing to cancel\\.)$`));

  // A different verb on the same job once it settled: describeInjectResult's
  // not-running arm with the steer phrasing — still not a refusal. Waiting on
  // the delivery first keeps the settled state deterministic.
  await waitUntil(() => pi.sentMessages.length > 0);
  const steer = await jobTool.execute("tc-steer-after-cancel", { action: "steer", id: jobId, message: "hurry" }, undefined, undefined, jobCtx);
  assert.equal(steer.isError, undefined);
  assert.equal(steer.content[0].text, `Job ${jobId} is already cancelled \u2014 nothing to steer.`);
  assert.deepEqual(steerCalls, []); // nothing was injected

  // The job settles exactly once.
  assert.equal(pi.sentMessages.length, 1);
});

// A guard failure changes nothing for the following call: each intervention
// reaches the registry's guards on its own.
test("subagent_job execute: a failed guard (unknown id) returns the shared not-found text; the next steer on a live job injects", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { session, listeners, steerCalls } = hangingStreamingSession();
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const launched = await pi.tool.execute("call-guard-unknown", { agent: "scout", task: "x" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (launched.details as { jobId: string }).jobId;
  await waitUntil(() => listeners.length > 0);

  const jobTool = pi.tools.get(SUBAGENT_JOB_TOOL_NAME)!;
  const jobCtx = fakeExecuteCtx({ cwd: fixture.cwd });

  // Unknown id: the guard fails and nothing is injected.
  const refused = await jobTool.execute("tc-steer-unknown", { action: "steer", id: "S9999", message: "first" }, undefined, undefined, jobCtx);
  assert.equal(refused.isError, undefined);
  assert.equal(refused.content[0].text, jobNotFoundText("S9999"));
  assert.deepEqual(steerCalls, []);

  // Same job, next call: the guard chain runs again from the top.
  const injected = await jobTool.execute("tc-steer-live", { action: "steer", id: jobId, message: "go left" }, undefined, undefined, jobCtx);
  assert.equal(injected.isError, undefined);
  assert.equal(injected.content[0].text, `Steering message queued for job ${jobId}.`);
  assert.deepEqual(steerCalls, ["go left"]);

  // And again: a second steer on the same live job injects too.
  const injectedAgain = await jobTool.execute("tc-steer-again", { action: "steer", id: jobId, message: "go right" }, undefined, undefined, jobCtx);
  assert.equal(injectedAgain.isError, undefined);
  assert.equal(injectedAgain.content[0].text, `Steering message queued for job ${jobId}.`);
  assert.deepEqual(steerCalls, ["go left", "go right"]);

  await settleRunningJob(pi, jobId);
});

// The relaunch verbs through the tool: no per-job cap, so the same source run
// relaunches again with the next attempt number, and the relaunched run's new
// runId is a target in its own right (there is no per-job memory).
test("subagent_job execute: retry relaunches through the tool, and a repeated retry of the same run relaunches again with a fresh attempt number", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlAckEntry("S2001", "call-a", "scout", "do the thing"),
    rlCompletionEntry("S2001", "call-a", "failed", "scout", "do the thing"),
  ]);

  const jobTool = pi.tools.get(SUBAGENT_JOB_TOOL_NAME)!;
  // The tool path takes the caller session from ctx.sessionManager.
  const jobCtx = fakeExecuteCtx({ cwd: fixture.cwd, sessionFile: parentFile });

  const first = await jobTool.execute("tc-retry-1", { action: "retry", id: "call-a" }, undefined, undefined, jobCtx);
  assert.equal(first.isError, undefined);
  assert.match(first.content[0].text, /^Retrying scout as job S\d+ \(runId retry-call-a-1\)/);
  await waitUntil(() => launches.length > 0);
  assert.equal(launches.length, 1);
  await waitUntil(() => pi.sentMessages.length > 0); // the relaunched job settled

  // No refusal: the same source run relaunches again with the next attempt number.
  const second = await jobTool.execute("tc-retry-2", { action: "retry", id: "call-a" }, undefined, undefined, jobCtx);
  assert.equal(second.isError, undefined);
  assert.match(second.content[0].text, /^Retrying scout as job S\d+ \(runId retry-call-a-2\)/);
  await waitUntil(() => launches.length >= 2);
  assert.equal(launches.length, 2);

  // The relaunched run left its child session on disk (a real run persists
  // one; this fake session does not, so the fixture writes the same layout).
  rlChildFile(dir, "retry-call-a-1");
  const third = await jobTool.execute("tc-retry-3", { action: "retry", id: "retry-call-a-1" }, undefined, undefined, jobCtx);
  // The relaunched run id resolves as its own candidate, and the guard chain
  // stops at the agent resolution (this harness persists no ack for that run).
  assert.match(third.content[0].text, /Unknown agent: unknown/);

  // Both relaunches settle, so neither job is left running past the test.
  await waitUntil(() => pi.sentMessages.length >= 2);
});

// --- project agent discovery: trust reaches the registry ---

// Hermetic project fixture: a repo root inside the fixture home, marked by an
// empty `.git` directory — findProjectAgentsDirs ends its ancestor walk there,
// and without the marker the walk would run up to the filesystem root — with
// one agent that exists ONLY in this project's `.pi/agents`.
function makeProjectAgentFixture(t: { after: (fn: () => void) => void }, homeDir: string): string {
  const projectDir = fs.mkdtempSync(path.join(homeDir, "project-"));
  fs.mkdirSync(path.join(projectDir, ".git"));
  fs.mkdirSync(path.join(projectDir, ".pi", "agents"), { recursive: true });
  fs.writeFileSync(
    path.join(projectDir, ".pi", "agents", "project-scout.md"),
    "---\nname: project-scout\ndescription: project-only scout for trust tests\n---\n",
    "utf8",
  );
  t.after(() => fs.rmSync(projectDir, { recursive: true, force: true }));
  return projectDir;
}

test("subagent tool: a trusted project's agent (only in <cwd>/.pi/agents) resolves and launches", async (t) => {
  const fixture = makeAgentFixture(t);
  const projectDir = makeProjectAgentFixture(t, fixture.homeDir);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const result = await pi.tool.execute(
    "call-trusted",
    { agent: "project-scout", task: "x" },
    undefined,
    undefined,
    fakeExecuteCtx({ cwd: projectDir, isProjectTrusted: () => true }),
  );

  // Resolution succeeded: the call reached the launch and acknowledged it
  // under the project agent's name (an unknown agent returns isError with
  // resolveAgent's message instead).
  assert.equal(result.isError, false);
  assert.match(result.content[0].text, /^Started background subagent job S\d+:\n- project-scout: x$/m);
  await waitUntil(() => launches.length > 0);
  assert.equal(launches.length, 1);
  await waitUntil(() => pi.sentMessages.length > 0); // the job settled
});

test("subagent tool: an untrusted project's agent stays undiscovered — unknown-agent error, no project agent in the list", async (t) => {
  const fixture = makeAgentFixture(t);
  const projectDir = makeProjectAgentFixture(t, fixture.homeDir);
  const captured = await loadExtension(undefined, fixture.paths);

  const result = await captured.execute(
    "call-untrusted",
    { agent: "project-scout", task: "x" },
    undefined,
    undefined,
    fakeExecuteCtx({ cwd: projectDir, isProjectTrusted: () => false }),
  );

  // Exact text: the available list names the global agent alone, so the
  // project agent is absent from discovery, not merely unresolved.
  assert.equal(result.isError, true);
  assert.equal(result.content[0].text, "Unknown agent: project-scout. Available agents: scout");
});

test("session_start: a trusted session re-registers the subagent tool with the project agent in its description", async (t) => {
  const fixture = makeAgentFixture(t);
  const projectDir = makeProjectAgentFixture(t, fixture.homeDir);
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, undefined, fixture.paths);

  // Setup-time registration has no context yet, so it carries the global
  // agents alone: the project agent arrives with the session_start refresh.
  assert.doesNotMatch(pi.tool.description, /project-scout/);

  const handler = pi.handlers.get("session_start");
  assert.ok(handler, "expected a session_start handler to be registered");
  await handler({ type: "session_start", reason: "startup" }, fakeCommandCtx({ cwd: projectDir, isProjectTrusted: () => true }));

  assert.match(pi.tool.description, /^- project-scout: project-only scout for trust tests$/m);
  assert.match(pi.tool.description, /^- scout: hermetic fixture scout for wiring tests$/m);
});

test("session_start: an untrusted session's refresh keeps the project agent out of the description", async (t) => {
  const fixture = makeAgentFixture(t);
  const projectDir = makeProjectAgentFixture(t, fixture.homeDir);
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, undefined, fixture.paths);

  const handler = pi.handlers.get("session_start");
  assert.ok(handler, "expected a session_start handler to be registered");
  await handler({ type: "session_start", reason: "startup" }, fakeCommandCtx({ cwd: projectDir, isProjectTrusted: () => false }));

  assert.doesNotMatch(pi.tool.description, /project-scout/);
  assert.match(pi.tool.description, /^- scout: hermetic fixture scout for wiring tests$/m);
});

test("wiring: /subagents retry resolves a project agent when the invoking context reports the project trusted", async (t) => {
  const fixture = makeAgentFixture(t);
  const projectDir = makeProjectAgentFixture(t, fixture.homeDir);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const dir = makeSessionDir(t);
  const parentFile = rlParentFile(dir, [
    rlAckEntry("S2010", "call-p", "project-scout", "do the project thing"),
    rlCompletionEntry("S2010", "call-p", "failed", "project-scout", "do the project thing"),
  ]);

  const ctx = fakeCommandCtx({ cwd: projectDir, sessionFile: parentFile, isProjectTrusted: () => true });
  await pi.commands.get("subagents")!.handler("retry", ctx);

  const notification = ctx.notifications.at(-1)!;
  // A launch means the relaunch's own registry load saw the project agent;
  // without trust the same command answers "Unknown agent: project-scout"
  // as a warning and launches nothing.
  assert.equal(notification.type, "info");
  assert.match(notification.message, /^Retrying project-scout as job S\d+ \(runId retry-call-p-1\)/);
  await waitUntil(() => launches.length > 0);
  assert.equal(launches.length, 1);
  assert.equal(launches[0].promptArgs.at(-1), "do the project thing");
  await waitUntil(() => pi.sentMessages.length > 0); // the relaunched job settled
});

// --- the callback channel reaches the child session as a tool (plumbing) ---

// One extra agent file in the hermetic fixture's user agents dir: these tests
// need an agent with its own `tools:` allowlist and, for the denylist cases,
// its own `disallowedTools:`. Written before extensionFactory runs, because the
// entry's setup registry.load is what discovers them.
function writeFixtureAgent(fixture: { paths: AgentRegistryPaths }, name: string, frontmatter: readonly string[]): void {
  fs.writeFileSync(path.join(fixture.paths.agentsDir, `${name}.md`), `---\n${frontmatter.join("\n")}\n---\n`, "utf8");
}

// T34: the job registry's callback channel (io.callback) travels all the way
// into the child session's toolset. Captured through the createSessionOverride
// seam, which sees exactly the options the SDK session is created with.
test("subagent tool: a launch hands the child the callback tool and enables its name in the allowlist", async (t) => {
  const fixture = makeAgentFixture(t);
  // `subagent` is a package tool, so an allowlist of it alone needs no
  // registration grace window in the fake session (no 10s wait).
  writeFixtureAgent(fixture, "wiring-callback", [
    "name: wiring-callback",
    "description: fixture agent with its own tool allowlist",
    "tools: [subagent]",
  ]);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const result = await pi.tool.execute(
    "call-callback-inject",
    { agent: "wiring-callback", task: "ask me something" },
    undefined,
    undefined,
    fakeExecuteCtx({ cwd: fixture.cwd }),
  );
  assert.equal(result.isError, false);

  await waitUntil(() => launches.length > 0);
  const options = launches[0].sessionOptions as { customTools?: Array<{ name: string }>; tools?: string[] };
  assert.deepEqual((options.customTools ?? []).map((tool) => tool.name), ["subagent_callback"]);
  const allowlist = options.tools ?? [];
  assert.ok(allowlist.includes("subagent_callback"), `the injected tool must be enabled for the model: ${JSON.stringify(allowlist)}`);

  await waitUntil(() => pi.sentMessages.length > 0); // the job settled: nothing left pending
});

// T35: the user's settings kill switch. `disallowChildCallback` is read at the
// registry load the launch already performs; a child never gets a channel its
// user turned off.
test("subagent tool: settings disallowChildCallback withholds the callback tool from the child", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-callback", [
    "name: wiring-callback",
    "description: fixture agent with its own tool allowlist",
    "tools: [subagent]",
  ]);
  fs.writeFileSync(fixture.paths.userSettingsPath, JSON.stringify({ "pi-simple-agents": { disallowChildCallback: true } }), "utf8");
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  await pi.tool.execute(
    "call-callback-denied-by-settings",
    { agent: "wiring-callback", task: "ask me something" },
    undefined,
    undefined,
    fakeExecuteCtx({ cwd: fixture.cwd }),
  );

  await waitUntil(() => launches.length > 0);
  const options = launches[0].sessionOptions as { customTools?: Array<{ name: string }>; tools?: string[] };
  assert.equal(options.customTools, undefined);
  const allowlist = options.tools ?? [];
  assert.ok(!allowlist.includes("subagent_callback"), `the withheld tool must not be enabled: ${JSON.stringify(allowlist)}`);

  await waitUntil(() => pi.sentMessages.length > 0); // the job settled: nothing left pending
});

// T36: the agent's own denylist takes the extras back. Both names the launch
// grants are opt-out per agent — the callback tool on its own, and (by
// disallowing `subagent`) the job tool the child would otherwise reach.
test("subagent tool: the agent's denylist can revoke the callback tool, and revoking subagent withholds the job tool", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-deny-callback", [
    "name: wiring-deny-callback",
    "description: fixture agent that refuses the callback tool",
    "tools: [subagent]",
    "disallowedTools: [subagent_callback]",
  ]);
  writeFixtureAgent(fixture, "wiring-deny-subagent", [
    "name: wiring-deny-subagent",
    "description: fixture agent that refuses delegation",
    "tools: [subagent]",
    "disallowedTools: [subagent]",
  ]);
  const pi = makeFakePi();
  const { launches, createSession } = relaunchLaunchCapture();
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  for (const agent of ["wiring-deny-callback", "wiring-deny-subagent"]) {
    await pi.tool.execute(`call-${agent}`, { agent, task: "ask me something" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  }

  await waitUntil(() => launches.length === 2);
  const [denyCallback, denySubagent] = launches.map(
    (launch) => launch.sessionOptions as { customTools?: Array<{ name: string }>; tools?: string[] },
  );

  // Callback denied: nothing to inject, and its name never joins the allowlist
  // (the job tool is a separate grant, so it stays: only the callback is
  // refused).
  assert.equal(denyCallback.customTools, undefined);
  assert.deepEqual(denyCallback.tools, ["subagent", "subagent_job"]);

  // `subagent` denied: the child keeps the callback channel but loses the job
  // tool it would reach the parent's registry with.
  assert.deepEqual((denySubagent.customTools ?? []).map((tool) => tool.name), ["subagent_callback"]);
  assert.deepEqual(denySubagent.tools, ["subagent", "subagent_callback"]);

  await waitUntil(() => pi.sentMessages.length === 2); // both jobs settled: nothing left pending
});

// T41: every session's extension registers subagent_callback, so a child whose
// injected copy is withheld would still reach the tool its own session
// registered. The exclusion is what takes it away — under either switch — and
// the withheld name is in neither the injected tools nor the allowlist.
test("subagent tool: a child withheld the callback is handed no copy and no allowlisted name, and its session excludes it", async (t) => {
  const withheldBySettings = makeAgentFixture(t);
  writeFixtureAgent(withheldBySettings, "wiring-withheld", [
    "name: wiring-withheld",
    "description: fixture agent whose user turned the callback off",
    "tools: [subagent]",
  ]);
  fs.writeFileSync(
    withheldBySettings.paths.userSettingsPath,
    JSON.stringify({ "pi-simple-agents": { disallowChildCallback: true } }),
    "utf8",
  );

  const withheldByDenylist = makeAgentFixture(t);
  writeFixtureAgent(withheldByDenylist, "wiring-withheld", [
    "name: wiring-withheld",
    "description: fixture agent that refuses the callback tool",
    "tools: [subagent]",
    "disallowedTools: [subagent_callback]",
  ]);

  for (const fixture of [withheldBySettings, withheldByDenylist]) {
    const pi = makeFakePi();
    const { launches, createSession } = relaunchLaunchCapture();
    await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

    await pi.tool.execute(
      "call-withheld-callback",
      { agent: "wiring-withheld", task: "ask me something" },
      undefined,
      undefined,
      fakeExecuteCtx({ cwd: fixture.cwd }),
    );

    await waitUntil(() => launches.length > 0);
    const options = launches[0].sessionOptions as { customTools?: unknown; tools?: string[]; excludeTools?: string[] };
    assert.equal(options.customTools, undefined, "the withheld copy is never injected");
    assert.ok(
      !(options.tools ?? []).includes("subagent_callback"),
      `the withheld tool must not be enabled: ${JSON.stringify(options.tools)}`,
    );
    assert.ok(
      (options.excludeTools ?? []).includes("subagent_callback"),
      `the withheld tool must be excluded: ${JSON.stringify(options.excludeTools)}`,
    );

    await waitUntil(() => pi.sentMessages.length > 0); // the job settled: nothing left pending
  }
});

// T10: a child's ask waits inside the call: the parent answers the id the
// question message carried, through the tool its own session registered, and
// that same call returns the answer. While the ask is open the job is still
// running, so nothing about its result is delivered yet.
test("wiring: a child ask waits inside the call and the parent answer is that call's result", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-callback", [
    "name: wiring-callback",
    "description: fixture agent with its own tool allowlist",
    "tools: [subagent]",
  ]);
  const pi = makeFakePi();
  const askedResults: string[] = [];
  let unblock: (() => void) | undefined;
  const createSession = async (options: Record<string, unknown>) => {
    const customTools = (options.customTools ?? []) as Array<{
      name: string;
      execute: (id: string, params: unknown, signal: unknown) => Promise<{ content: Array<{ type: string; text: string }> }>;
    }>;
    const { session } = hangingStreamingSession();
    (session as any).prompt = () => new Promise<void>((resolve) => {
      unblock = resolve;
      void customTools.find((tool) => tool.name === "subagent_callback")!
        .execute("callback-ask-1", { action: "ask", question: "may I deploy now?" }, undefined)
        .then((result) => askedResults.push(result.content[0].text));
    });
    return { session };
  };
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const registered = pi.tools.get("subagent_callback");
  assert.ok(registered, "the session registers subagent_callback with its own session edge");

  const launched = await pi.tool.execute("call-register-callback", { agent: "wiring-callback", task: "ask me first" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (launched.details as { jobId: string }).jobId;

  const questionMessages = () => pi.sentMessages.filter(
    (sent) => (sent.message as { customType?: string }).customType === SUBAGENT_QUESTION_MESSAGE_TYPE,
  );
  await waitUntil(() => questionMessages().length === 1);
  const question = questionMessages()[0].message as { details: { questionId: string } };
  const questionId = question.details.questionId;
  assert.deepEqual(askedResults, [], "the child's ask is still open: its call has not come back");
  assert.equal(completionMessagesOf(pi, jobId).length, 0, "the job is still running while the ask is open");

  const answer = await registered.execute(
    "callback-answer-1",
    { action: "answer", id: questionId, answer: "yes, deploy after 18:00" },
    undefined,
    undefined,
    fakeExecuteCtx({ cwd: fixture.cwd }),
  );
  assert.equal(answer.isError, undefined);
  assert.match(answer.content[0].text, new RegExp(questionId), "the parent's tool tells its own session which question it answered");

  await waitUntil(() => askedResults.length === 1);
  assert.equal(askedResults[0], "yes, deploy after 18:00", "the answer the parent gave is the result of the child's own call");

  unblock?.();
  await waitUntil(() => completionMessagesOf(pi, jobId).length > 0);
});

// T11: the run's own deadline is the only bound on a waiting ask. Launched
// with a 20 ms timeoutMs and nobody answering, the run times out, the question
// it left open closes, and the child's waiting call comes back as that closure.
test("wiring: the child run own timeoutMs closes a waiting ask and the call returns an error naming the closure", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-timeout", [
    "name: wiring-timeout",
    "description: fixture agent that asks its parent and waits for the answer",
    "tools: [subagent]",
  ]);
  const pi = makeFakePi();
  const askedResults: Array<{ text: string; isError?: boolean }> = [];
  const createSession = async (options: Record<string, unknown>) => {
    const customTools = (options.customTools ?? []) as Array<{
      name: string;
      execute: (id: string, params: unknown, signal: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
    }>;
    const { session } = hangingStreamingSession();
    (session as any).prompt = () =>
      customTools.find((tool) => tool.name === "subagent_callback")!
        .execute("callback-ask-timeout", { action: "ask", question: "may I deploy now?" }, undefined)
        .then((result) => {
          askedResults.push({ text: result.content[0].text, isError: result.isError });
        });
    return { session };
  };
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  const launched = await pi.tool.execute("call-timeout-ask", { agent: "wiring-timeout", task: "ask me first", timeoutMs: 20 }, undefined, undefined, ctx);
  const jobId = (launched.details as { jobId: string }).jobId;

  const questionMessages = () => pi.sentMessages.filter(
    (sent) => (sent.message as { customType?: string }).customType === SUBAGENT_QUESTION_MESSAGE_TYPE,
  );
  await waitUntil(() => askedResults.length === 1);
  const questionId = (questionMessages()[0].message as { details: { questionId: string } }).details.questionId;
  assert.equal(askedResults[0].isError, true, "the waiting call comes back as an error once the question closes");
  assert.equal(
    askedResults[0].text,
    `question ${questionId} is closed: it closed without an answer.`,
    "the error names the closed question and why no answer can reach it",
  );

  await waitUntil(() => completionMessagesOf(pi, jobId).length > 0);
});

// T13 of the wait plan: `wait: false` is the child's escape from that default.
// Its call comes back with the question id at once while the job keeps
// running, and the parent's answer then reaches the child's own session as a
// single subagent-answer message.
test("wiring: a child asking with wait false gets the id at once and the parent answer arrives as a subagent-answer message", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-callback-nowait", [
    "name: wiring-callback-nowait",
    "description: fixture agent that asks its parent without waiting",
    "tools: [subagent]",
  ]);
  const pi = makeFakePi();
  const askedResults: string[] = [];
  const delivered: Array<{ message: unknown; options: unknown }> = [];
  let unblock: (() => void) | undefined;
  const createSession = async (options: Record<string, unknown>) => {
    const customTools = (options.customTools ?? []) as Array<{
      name: string;
      execute: (id: string, params: unknown, signal: unknown) => Promise<{ content: Array<{ type: string; text: string }> }>;
    }>;
    const { session } = hangingStreamingSession();
    (session as any).sendCustomMessage = async (message: unknown, sendOptions: unknown) => {
      delivered.push({ message, options: sendOptions });
    };
    (session as any).prompt = () => new Promise<void>((resolve) => {
      unblock = resolve;
      void customTools.find((tool) => tool.name === "subagent_callback")!
        .execute("callback-ask-nowait", { action: "ask", question: "may I deploy now?", wait: false }, undefined)
        .then((result) => askedResults.push(result.content[0].text));
    });
    return { session };
  };
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const registered = pi.tools.get("subagent_callback");
  assert.ok(registered, "the session registers subagent_callback with its own session edge");

  const launched = await pi.tool.execute("call-register-nowait", { agent: "wiring-callback-nowait", task: "ask me first" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (launched.details as { jobId: string }).jobId;

  const questionMessages = () => pi.sentMessages.filter(
    (sent) => (sent.message as { customType?: string }).customType === SUBAGENT_QUESTION_MESSAGE_TYPE,
  );
  await waitUntil(() => questionMessages().length === 1);
  const questionId = (questionMessages()[0].message as { details: { questionId: string } }).details.questionId;

  await waitUntil(() => askedResults.length === 1);
  assert.match(
    askedResults[0],
    new RegExp(questionId),
    "the child's call comes back with the question id while the question is still open",
  );
  assert.equal(completionMessagesOf(pi, jobId).length, 0, "the job is still running: nothing about its result is delivered yet");

  const answer = await registered.execute(
    "callback-answer-nowait",
    { action: "answer", id: questionId, answer: "yes, deploy after 18:00" },
    undefined,
    undefined,
    fakeExecuteCtx({ cwd: fixture.cwd }),
  );
  assert.equal(answer.isError, undefined);

  await waitUntil(() => delivered.length === 1);
  const answerMessage = delivered[0].message as {
    customType: string;
    content: string;
    details: { jobId: string; questionId: string; direction: string; answer: string };
  };
  assert.equal(answerMessage.customType, SUBAGENT_ANSWER_MESSAGE_TYPE);
  assert.equal(answerMessage.details.questionId, questionId);
  assert.equal(answerMessage.details.answer, "yes, deploy after 18:00");
  assert.match(answerMessage.content, /yes, deploy after 18:00/);
  assert.equal(delivered.length, 1, "the answer is written into the child's session exactly once");

  unblock?.();
  await waitUntil(() => completionMessagesOf(pi, jobId).length > 0);
});

// T15 of the wait plan: the blocking question's answer is the result of the
// child's own call, so nothing is written into the child's session, and a
// question the child itself asked closes with no notice in the parent's.
test("wiring: a blocking question leaves no subagent-answer message in the child session and no subagent-question-closed in the parent session", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-callback-blocking", [
    "name: wiring-callback-blocking",
    "description: fixture agent that asks its parent and waits for the answer",
    "tools: [subagent]",
  ]);
  const pi = makeFakePi();
  const askedResults: string[] = [];
  const delivered: Array<{ message: unknown; options: unknown }> = [];
  let unblock: (() => void) | undefined;
  const createSession = async (options: Record<string, unknown>) => {
    const customTools = (options.customTools ?? []) as Array<{
      name: string;
      execute: (id: string, params: unknown, signal: unknown) => Promise<{ content: Array<{ type: string; text: string }> }>;
    }>;
    const { session } = hangingStreamingSession();
    (session as any).sendCustomMessage = async (message: unknown, sendOptions: unknown) => {
      delivered.push({ message, options: sendOptions });
    };
    (session as any).prompt = () => new Promise<void>((resolve) => {
      unblock = resolve;
      void customTools.find((tool) => tool.name === "subagent_callback")!
        .execute("callback-ask-blocking", { action: "ask", question: "may I deploy now?" }, undefined)
        .then((result) => askedResults.push(result.content[0].text));
    });
    return { session };
  };
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const registered = pi.tools.get("subagent_callback");
  assert.ok(registered, "the session registers subagent_callback with its own session edge");

  const launched = await pi.tool.execute("call-register-blocking", { agent: "wiring-callback-blocking", task: "ask me first" }, undefined, undefined, fakeExecuteCtx({ cwd: fixture.cwd }));
  const jobId = (launched.details as { jobId: string }).jobId;

  const questionMessages = () => pi.sentMessages.filter(
    (sent) => (sent.message as { customType?: string }).customType === SUBAGENT_QUESTION_MESSAGE_TYPE,
  );
  await waitUntil(() => questionMessages().length === 1);
  const questionId = (questionMessages()[0].message as { details: { questionId: string } }).details.questionId;

  const answer = await registered.execute(
    "callback-answer-blocking",
    { action: "answer", id: questionId, answer: "yes, deploy after 18:00" },
    undefined,
    undefined,
    fakeExecuteCtx({ cwd: fixture.cwd }),
  );
  assert.equal(answer.isError, undefined);

  await waitUntil(() => askedResults.length === 1);
  assert.equal(askedResults[0], "yes, deploy after 18:00", "the answer the parent gave is the result of the child's own call");

  unblock?.();
  await waitUntil(() => completionMessagesOf(pi, jobId).length > 0);
  assert.deepEqual(delivered, [], "the answer is the waiting call's result: nothing is written into the child's session");
  const closedMessages = pi.sentMessages.filter(
    (sent) => (sent.message as { customType?: string }).customType === SUBAGENT_QUESTION_CLOSED_MESSAGE_TYPE,
  );
  assert.deepEqual(closedMessages, [], "a question the child asked closes with no notice sent into the parent's session");
});

// T26: the return leg of the ask: one `subagent-question` message per open
// question, carrying the id the answer will name and the wake-up delivery
// options, while a job whose child never asks contributes nothing.
test("wiring: a child's ask reaches this session as exactly one subagent-question message carrying the question id", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-callback", [
    "name: wiring-callback",
    "description: fixture agent with its own tool allowlist",
    "tools: [subagent]",
  ]);
  const pi = makeFakePi();
  let launches = 0;
  const askResults: string[] = [];
  const createSession = async (options: Record<string, unknown>) => {
    // The first launch asks (the callback tool is injected into it); every later
    // one is a plain session that answers its prompt at once and never asks.
    if (launches++ > 0) return { session: fakeAgentSession("never asked") as any };
    const customTools = (options.customTools ?? []) as Array<{
      name: string;
      execute: (id: string, params: unknown, signal: unknown) => Promise<{ content: Array<{ type: string; text: string }> }>;
    }>;
    const session = {
      ...fakeAgentSession("asked first"),
      prompt: async () => {
        const result = await customTools
          .find((tool) => tool.name === "subagent_callback")!
          .execute("callback-ask-2", { action: "ask", question: "may I deploy now?" }, undefined);
        askResults.push(result.content[0].text);
      },
    };
    return { session: session as any };
  };
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  const launched = await pi.tool.execute("call-question-wiring", { agent: "wiring-callback", task: "ask me first" }, undefined, undefined, ctx);
  const jobId = (launched.details as { jobId: string }).jobId;

  const questionMessages = () => pi.sentMessages.filter(
    (sent) => (sent.message as { customType?: string }).customType === SUBAGENT_QUESTION_MESSAGE_TYPE,
  );
  await waitUntil(() => questionMessages().length === 1);
  const opened = questionMessages();
  assert.equal(
    opened.length,
    1,
    `one subagent-question message per open question: ${JSON.stringify(pi.sentMessages.map((s) => (s.message as { customType?: string }).customType))}`,
  );
  const payload = opened[0].message as {
    customType: string;
    content: string;
    details: { jobId: string; question: string; questionId: string; direction: string };
  };
  assert.equal(payload.customType, "subagent-question");
  assert.equal(payload.details.jobId, jobId);
  assert.equal(payload.details.question, "may I deploy now?");
  assert.equal(payload.details.direction, "from-child");
  assert.deepEqual(opened[0].options, { triggerTurn: true, deliverAs: "steer" });

  const answered = await pi.tools.get("subagent_callback")!.execute(
    "callback-answer-2",
    { action: "answer", id: payload.details.questionId, answer: "not yet" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(answered.isError, undefined);
  await waitUntil(() => askResults.length === 1);
  assert.equal(askResults[0], "not yet", "the asking child's call returns the answer, not the question id");

  // A job whose child never asks contributes nothing to the channel.
  const quiet = await pi.tool.execute("call-no-question", { agent: "scout", task: "no questions please" }, undefined, undefined, ctx);
  const quietId = (quiet.details as { jobId: string }).jobId;
  await waitUntil(() => completionMessagesOf(pi, quietId).length > 0);
  assert.equal(questionMessages().length, 1, "a job whose child never asks delivers no question message");
});

// T33: the parent's direction end to end. The parent session's registered tool
// asks a direct child by job id, the question lands in the child's live session
// as a subagent-question message, and when the child answers that id through the
// copy injected into its own session the answer reaches the parent's session as
// a subagent-answer message with the wake-up delivery options.
test("wiring: the parent asks a direct child through the registered tool and the child's answer lands as subagent-answer", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-asked", [
    "name: wiring-asked",
    "description: fixture agent its parent asks mid-run",
    "tools: [subagent]",
  ]);
  const pi = makeFakePi();
  const delivered: Array<{ message: unknown; options: unknown }> = [];
  let unblock: (() => void) | undefined;
  let childPrompted = false;
  let childTools: Array<{
    name: string;
    execute: (id: string, params: unknown, signal: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
  }> = [];
  const createSession = async (options: Record<string, unknown>) => {
    childTools = (options.customTools ?? []) as typeof childTools;
    const { session } = hangingStreamingSession();
    (session as any).sendCustomMessage = async (message: unknown, sendOptions: unknown) => {
      delivered.push({ message, options: sendOptions });
    };
    (session as any).prompt = () => new Promise<void>((resolve) => {
      childPrompted = true;
      unblock = resolve;
    });
    return { session };
  };
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  const launched = await pi.tool.execute("call-ask-child", { agent: "wiring-asked", task: "await my question" }, undefined, undefined, ctx);
  const jobId = (launched.details as { jobId: string }).jobId;
  await waitUntil(() => childPrompted);

  const registered = pi.tools.get("subagent_callback");
  assert.ok(registered, "the parent session holds the tool with its own session edge");
  const asked = await registered.execute(
    "callback-ask-child",
    { action: "ask", to: jobId, question: "which schema?" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(asked.isError, undefined);

  await waitUntil(() => delivered.length === 1);
  const question = delivered[0].message as {
    customType: string;
    content: string;
    details: { jobId: string; questionId: string; direction: string };
  };
  assert.equal(question.customType, SUBAGENT_QUESTION_MESSAGE_TYPE);
  assert.equal(question.details.jobId, jobId);
  assert.equal(question.details.direction, "to-child");
  assert.match(question.content, /which schema\?/);
  assert.deepEqual(delivered[0].options, { triggerTurn: true, deliverAs: "steer" });
  assert.match(
    asked.content[0].text,
    new RegExp(question.details.questionId),
    "the parent is told the id the child's answer will name",
  );

  const injected = childTools.find((tool) => tool.name === "subagent_callback");
  assert.ok(injected, "the child holds the copy injected at launch");
  const answered = await injected.execute(
    "callback-answer-parent",
    { action: "answer", id: question.details.questionId, answer: "the v2 schema" },
    undefined,
  );
  assert.equal(answered.isError, undefined);

  const answerMessages = () => pi.sentMessages.filter(
    (sent) => (sent.message as { customType?: string }).customType === SUBAGENT_ANSWER_MESSAGE_TYPE,
  );
  await waitUntil(() => answerMessages().length === 1);
  const answer = answerMessages()[0].message as {
    customType: string;
    content: string;
    details: { jobId: string; questionId: string; direction: string; answer: string };
  };
  assert.equal(answer.details.jobId, jobId);
  assert.equal(answer.details.questionId, question.details.questionId);
  assert.equal(answer.details.answer, "the v2 schema");
  assert.match(answer.content, /the v2 schema/);
  assert.deepEqual(answerMessages()[0].options, { triggerTurn: true, deliverAs: "steer" });

  unblock?.();
  await waitUntil(() => completionMessagesOf(pi, jobId).length > 0);
});

// T34: the two refusals a parent meets when it reaches past its own jobs. A job
// of a nested session is not one of this session's jobs, so an ask naming it is
// refused with the id in the message; and an answer to an id nothing here ever
// minted is refused with that id, never silently dropped.
test("wiring: asking a nested job and answering an unknown question id are each refused explicitly", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-nested", [
    "name: wiring-nested",
    "description: fixture agent whose own jobs run under the tree",
    "tools: [subagent]",
  ]);
  const parent = makeFakePi();
  const nestedSessionPi = makeFakePi();
  // Both factories share this test's one tree hub, exactly as a parent session
  // and the child session it launched do: the ids come from one process-wide
  // counter, so the nested session's job carries an id the parent never minted.
  const settlesAtOnce = async () => ({ session: fakeAgentSession("nothing to ask") as any });
  await extensionFactory(parent as unknown as ExtensionAPI, undefined, settlesAtOnce, fixture.paths);
  await extensionFactory(nestedSessionPi as unknown as ExtensionAPI, undefined, settlesAtOnce, fixture.paths);

  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  const direct = await parent.tool.execute("call-direct", { agent: "wiring-nested", task: "the direct child" }, undefined, undefined, ctx);
  const directId = (direct.details as { jobId: string }).jobId;
  const nested = await nestedSessionPi.tool.execute("call-nested", { agent: "wiring-nested", task: "the nested job" }, undefined, undefined, ctx);
  const nestedId = (nested.details as { jobId: string }).jobId;
  assert.notEqual(nestedId, directId, "the nested job has an id of its own from the shared counter");

  const registered = parent.tools.get("subagent_callback");
  const asked = await registered.execute(
    "callback-ask-nested",
    { action: "ask", to: nestedId, question: "which schema?" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(asked.isError, true, "a job of a nested session is not mine to ask");
  const askedText = asked.content[0].text;
  assert.match(askedText, new RegExp(nestedId), "the refusal names the job that was asked for");
  assert.match(askedText, /in this session/);

  const answered = await registered.execute(
    "callback-answer-unknown",
    { action: "answer", id: "Q9999", answer: "yes" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(answered.isError, true);
  assert.match(answered.content[0].text, /Q9999/);

  await waitUntil(() => completionMessagesOf(parent, directId).length > 0);
  await waitUntil(() => completionMessagesOf(nestedSessionPi, nestedId).length > 0);
});

// T37: the closure notice end to end. A question the caller asked a direct
// child and that the child never answered is reported once, into the caller's
// own session, when that job ends — naming the question's id and the reason it
// closed under.
test("wiring: a child job settling with the caller's question open delivers one subagent-question-closed message naming the reason", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-unanswered", [
    "name: wiring-unanswered",
    "description: fixture agent its parent asks and that never answers",
    "tools: [subagent]",
  ]);
  const pi = makeFakePi();
  const delivered: Array<{ message: unknown; options: unknown }> = [];
  let unblock: (() => void) | undefined;
  let childPrompted = false;
  const createSession = async () => {
    const { session } = hangingStreamingSession();
    (session as any).sendCustomMessage = async (message: unknown, sendOptions: unknown) => {
      delivered.push({ message, options: sendOptions });
    };
    (session as any).prompt = () => new Promise<void>((resolve) => {
      childPrompted = true;
      unblock = resolve;
    });
    return { session };
  };
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  const launched = await pi.tool.execute("call-ask-unanswered", { agent: "wiring-unanswered", task: "await my question" }, undefined, undefined, ctx);
  const jobId = (launched.details as { jobId: string }).jobId;
  await waitUntil(() => childPrompted);

  const registered = pi.tools.get("subagent_callback");
  const asked = await registered.execute(
    "callback-ask-unanswered",
    { action: "ask", to: jobId, question: "which schema?" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(asked.isError, undefined);
  await waitUntil(() => delivered.length === 1);
  const question = delivered[0].message as { details: { questionId: string } };

  // The child ends its run without ever answering: the question it left open
  // closes, and this session is told why.
  unblock?.();

  const closedMessages = () => pi.sentMessages.filter(
    (sent) => (sent.message as { customType?: string }).customType === SUBAGENT_QUESTION_CLOSED_MESSAGE_TYPE,
  );
  await waitUntil(() => closedMessages().length === 1);
  const closed = closedMessages()[0].message as {
    customType: string;
    content: string;
    details: { jobId: string; questionId: string; direction: string; reason: string };
  };
  assert.equal(closed.customType, "subagent-question-closed");
  assert.equal(closed.details.jobId, jobId);
  assert.equal(closed.details.questionId, question.details.questionId);
  assert.equal(closed.details.direction, "to-child");
  assert.equal(closed.details.reason, "job-settled");
  assert.match(closed.content, /which schema\?/);
  assert.deepEqual(closedMessages()[0].options, { triggerTurn: true, deliverAs: "steer" });

  await waitUntil(() => completionMessagesOf(pi, jobId).length > 0);
  assert.equal(closedMessages().length, 1, "one closure notice per closed question");
});

// T5: a session that ends with its own question to a child still open sends
// nothing about that closure into itself — the asker is the session ending.
test("wiring: a session shutting down with its own question open sends no subagent-question-closed message into the ending session", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-shutdown-question", [
    "name: wiring-shutdown-question",
    "description: fixture agent its parent asks before the session ends",
    "tools: [subagent]",
  ]);
  const pi = makeFakePi();
  const delivered: Array<{ message: unknown; options: unknown }> = [];
  let unblock: (() => void) | undefined;
  let childPrompted = false;
  const createSession = async () => {
    const { session } = hangingStreamingSession();
    (session as any).sendCustomMessage = async (message: unknown, sendOptions: unknown) => {
      delivered.push({ message, options: sendOptions });
    };
    (session as any).prompt = () => new Promise<void>((resolve) => {
      childPrompted = true;
      unblock = resolve;
    });
    return { session };
  };
  await extensionFactory(pi as unknown as ExtensionAPI, undefined, createSession, fixture.paths);

  const ctx = fakeExecuteCtx({ cwd: fixture.cwd });
  const launched = await pi.tool.execute("call-ask-shutdown", { agent: "wiring-shutdown-question", task: "await my question" }, undefined, undefined, ctx);
  const jobId = (launched.details as { jobId: string }).jobId;
  await waitUntil(() => childPrompted);

  const registered = pi.tools.get("subagent_callback");
  const asked = await registered.execute(
    "callback-ask-shutdown",
    { action: "ask", to: jobId, question: "which schema?" },
    undefined,
    undefined,
    ctx,
  );
  assert.equal(asked.isError, undefined);
  await waitUntil(() => delivered.length === 1);

  await pi.handlers.get("session_shutdown")!({}, fakeCommandCtx());

  const closedMessages = () => pi.sentMessages.filter(
    (sent) => (sent.message as { customType?: string }).customType === SUBAGENT_QUESTION_CLOSED_MESSAGE_TYPE,
  );
  assert.deepEqual(closedMessages(), []);

  unblock?.();
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(closedMessages(), []);
});

// T39: the child's own downward edge. The copy injected into a child answers and
// asks its launcher; asking one of the child's OWN direct children has to go
// through the tool the child session's own extension instance registered, which
// is the one that session's extensionRunner holds. Grandchildren are reached on
// the same contract, one level down, and no party waits for the other.
test("wiring: a child session asks its own direct child through the tool it registered for itself and the answer reaches the child's session", async (t) => {
  const fixture = makeAgentFixture(t);
  writeFixtureAgent(fixture, "wiring-downward", [
    "name: wiring-downward",
    "description: fixture agent that asks its own direct child",
    "tools: [subagent]",
  ]);
  const parentPi = makeFakePi();
  const childPi = makeFakePi();
  const deliveredToGrandchild: Array<{ message: unknown; options: unknown }> = [];
  type InjectedTool = {
    name: string;
    execute: (id: string, params: unknown, signal: unknown) => Promise<{ content: Array<{ type: string; text: string }>; isError?: boolean }>;
  };
  let childTools: InjectedTool[] = [];
  let grandchildTools: InjectedTool[] = [];
  let childPrompted = false;
  let grandchildPrompted = false;

  // The parent's launch creates the child session; that session's own extension
  // instance is childPi, so its extensionRunner resolves the tool childPi
  // registered.
  const createChildSession = async (options: Record<string, unknown>) => {
    childTools = (options.customTools ?? []) as InjectedTool[];
    const { session } = hangingStreamingSession();
    const prompt = (session as any).prompt;
    (session as any).extensionRunner = {
      hasHandlers: () => false,
      emit: async () => {},
      getToolDefinition: (name: string) => (name === SUBAGENT_CALLBACK_TOOL_NAME ? childPi.tools.get(name) : undefined),
    };
    (session as any).prompt = () => {
      childPrompted = true;
      return prompt();
    };
    return { session };
  };
  const createGrandchildSession = async (options: Record<string, unknown>) => {
    grandchildTools = (options.customTools ?? []) as InjectedTool[];
    const { session } = hangingStreamingSession();
    const prompt = (session as any).prompt;
    (session as any).sendCustomMessage = async (message: unknown, sendOptions: unknown) => {
      deliveredToGrandchild.push({ message, options: sendOptions });
    };
    (session as any).prompt = () => {
      grandchildPrompted = true;
      return prompt();
    };
    return { session };
  };

  await extensionFactory(parentPi as unknown as ExtensionAPI, undefined, createChildSession, fixture.paths);
  await extensionFactory(childPi as unknown as ExtensionAPI, undefined, createGrandchildSession, fixture.paths);

  const launchedChild = await parentPi.tool.execute(
    "call-child-downward",
    { agent: "wiring-downward", task: "ask your own child" },
    undefined,
    undefined,
    fakeExecuteCtx({ cwd: fixture.cwd }),
  );
  const childJobId = (launchedChild.details as { jobId: string }).jobId;
  await waitUntil(() => childPrompted);

  const launchedGrandchild = await childPi.tool.execute(
    "call-grandchild-downward",
    { agent: "wiring-downward", task: "answer your caller" },
    undefined,
    undefined,
    fakeExecuteCtx({ cwd: fixture.cwd }),
  );
  const grandchildJobId = (launchedGrandchild.details as { jobId: string }).jobId;
  await waitUntil(() => grandchildPrompted);

  const injectedIntoChild = childTools.find((tool) => tool.name === "subagent_callback");
  assert.ok(injectedIntoChild, "the child holds the copy injected at launch");
  const asked = await injectedIntoChild.execute(
    "callback-ask-grandchild",
    { action: "ask", to: grandchildJobId, question: "which schema?" },
    undefined,
  );
  assert.equal(asked.isError, undefined, asked.content[0].text);

  await waitUntil(() => deliveredToGrandchild.length === 1);
  const question = deliveredToGrandchild[0].message as {
    customType: string;
    content: string;
    details: { jobId: string; questionId: string; direction: string; question: string };
  };
  assert.equal(question.customType, SUBAGENT_QUESTION_MESSAGE_TYPE);
  assert.equal(question.details.jobId, grandchildJobId);
  assert.equal(question.details.direction, "to-child");
  assert.equal(question.details.question, "which schema?");
  assert.deepEqual(deliveredToGrandchild[0].options, { triggerTurn: true, deliverAs: "steer" });
  assert.match(
    asked.content[0].text,
    new RegExp(question.details.questionId),
    "the asking child is told the id the grandchild's answer will name",
  );

  const injectedIntoGrandchild = grandchildTools.find((tool) => tool.name === "subagent_callback");
  assert.ok(injectedIntoGrandchild, "the grandchild holds the copy injected at launch");
  const answered = await injectedIntoGrandchild.execute(
    "callback-answer-child",
    { action: "answer", id: question.details.questionId, answer: "the v3 schema" },
    undefined,
  );
  assert.equal(answered.isError, undefined, answered.content[0].text);

  const answerMessages = () => childPi.sentMessages.filter(
    (sent) => (sent.message as { customType?: string }).customType === SUBAGENT_ANSWER_MESSAGE_TYPE,
  );
  await waitUntil(() => answerMessages().length === 1);
  const answer = answerMessages()[0].message as {
    customType: string;
    content: string;
    details: { jobId: string; questionId: string; direction: string; answer: string };
  };
  assert.equal(answer.details.jobId, grandchildJobId);
  assert.equal(answer.details.questionId, question.details.questionId);
  assert.equal(answer.details.direction, "to-child");
  assert.equal(answer.details.answer, "the v3 schema");
  assert.match(answer.content, /the v3 schema/);
  assert.deepEqual(answerMessages()[0].options, { triggerTurn: true, deliverAs: "steer" });

  await settleRunningJob(childPi, grandchildJobId);
  await settleRunningJob(parentPi, childJobId);
});

// T8: the renderer the wiring registers for the subagent-question message is the
// one that prints the shared answerHint for the question the message carries —
// and none of the retired steer, followUp and timeout instruction. A question
// whose job the registry no longer holds renders in the state it was sent in:
// pending, with no suffix.
test("wiring: the renderer registered for the subagent-question message prints the shared answerHint", async () => {
  const pi = makeFakePi();
  await extensionFactory(pi as unknown as ExtensionAPI);

  const registered = pi.messageRenderers.get(SUBAGENT_QUESTION_MESSAGE_TYPE);
  assert.ok(registered, `a renderer must be registered for ${SUBAGENT_QUESTION_MESSAGE_TYPE}`);
  assert.equal(typeof registered, "function");

  const message = {
    customType: SUBAGENT_QUESTION_MESSAGE_TYPE,
    content: "the raw content",
    display: true as const,
    details: {
      jobId: "S9999",
      runId: "call-1",
      task: { agent: "scout", task: "may I deploy now?" },
      question: "may I deploy now?",
      questionId: "Q1001",
      direction: "from-child",
    },
  };
  const component = registered!(message as any, { expanded: false, outputPad: 1 } as any, fakeTheme as any) as any;
  const text = component.render(200).join("\n");
  assert.match(text, /subagent scout asks/);
  assert.match(text, /\u00b7 job S9999/);
  assert.match(text, /may I deploy now\?/);
  assert.match(text, /Answer with the subagent_callback tool \u2014 action "answer", id Q1001\./);
  assert.match(text, /bg:toolPendingBg/);
  assert.doesNotMatch(text, /\u00b7 answered|\u00b7 no answer|\u00b7 cancelled/);
  assert.doesNotMatch(text, /steer|followUp|time out/);
});

test("wiring: a failed pi.appendUsage does not cost the settle its footer status line", async (t) => {
  const fixture = makeAgentFixture(t);
  const pi = makeFakePi();
  // A session write can reject (e.g. disk full); the usage entry must not take
  // the status line and the child-branch cleanup down with it.
  pi.appendUsage = () => {
    throw new Error("disk full");
  };
  const { session, listeners, emit } = hangingStreamingSession();
  const modelRuntime = { isUsingSubscription: () => false, getModel: () => ({ fake: true }) } as unknown as ModelRuntime;
  const createSession = async () => ({ session } as any);
  await extensionFactory(pi as unknown as ExtensionAPI, () => Promise.resolve(modelRuntime), createSession, fixture.paths);

  const launchCtx = fakeExecuteCtx({ cwd: fixture.cwd });
  const result = await pi.tool.execute("call-usage-write-fails", { agent: "scout", task: "x" }, undefined, undefined, launchCtx);
  await waitUntil(() => listeners.length > 0);
  emit([
    { type: "message_end", message: { role: "assistant", provider: "anthropic", model: "claude-sonnet-4", usage: { input: 5, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.001 } } } },
  ]);

  const settleCtx = fakeCommandCtx();
  await pi.commands.get("subagents")!.handler(`cancel ${(result.details as { jobId: string }).jobId}`, settleCtx);
  await waitUntil(() => pi.sentMessages.length > 0);

  assert.equal(settleCtx.setStatusCalls.length, 1);
  assert.match(settleCtx.setStatusCalls[0]!.text!, /7 tok/);
});
