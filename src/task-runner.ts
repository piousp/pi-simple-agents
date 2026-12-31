import os from "node:os";
import path from "node:path";
import { createAgentSession, DefaultResourceLoader, SessionManager, type ModelRegistry, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "./agents.ts";
import { applyInvocationOverride } from "./agents.ts";
import type { CallbackChannel } from "./background-jobs.ts";
import { createSubagentBudgetTool } from "./budget.ts";
import { createSubagentCallbackTool, answerOutcomeOfChannel, launcherAskOutcomeOfChannel, callbackHostOf, SUBAGENT_CALLBACK_TOOL_NAME, type CallbackToolHost, type LauncherQuestionEdge, type SessionQuestionEdge } from "./callback-tool.ts";
import { resolveChildTools } from "./extension-binding.ts";
import { runAgentViaSdk, type AgentRunResult, type RunAgentViaSdkOptions, type RunBudgetState } from "./run.ts";
import type { ProgressTracker } from "./progress.ts";
import { buildLoaderOptions } from "./loader-config.ts";
import { danglingToolCalls } from "./session-reconcile.ts";
import { childSessionDir, createSubagentSessionManager } from "./subagent-session.ts";
import { invocationOverrideOf } from "./validate.ts";
import type { SubagentParams as ValidatedSubagentParams } from "./validate.ts";
import { emitWarnings } from "./warn.ts";

export const SESSION_MANAGER_FACTORY = {
  forkFrom: (s: string, t: string, d: string) => SessionManager.forkFrom(s, t, d),
  atPath: (f: string, c: string) => SessionManager.open(f, path.dirname(f), c),
  inMemory: (c: string) => SessionManager.inMemory(c),
};

// childSessionDir's run index. Always 0 now that a job runs exactly one
// task; kept as a named constant (not inlined) to preserve the "run-0"
// session path convention downstream usage tooling already reconciles
// against.
export const RUN_INDEX = 0;

export interface RunTaskOptions {
  cwd: string;
  signal: AbortSignal | undefined;
  modelRuntime: ModelRuntime;
  /** ctx.modelRegistry of the host. A provider registered by ANOTHER extension
      is invisible to this package's own ModelRuntime at load (that runtime is
      populated when a child session re-runs the factory), while the host's
      registry sees it immediately — this is the second resolution source
      (see runAgentViaSdk's findModel). Optional: SDK consumers and tests have
      none, which degrades to single-source resolution, never a crash. */
  hostModelRegistry?: ModelRegistry;
  callerSessionFile: string | undefined;
  /** The subagent tool call's own toolCallId — the basis for this run's childSessionDir. */
  runId: string;
  /** Raw session-event tap passed verbatim to runAgentViaSdk; the job
      registry feeds these into the run's transcript (see src/transcript.ts).
      Independent of `tracker`: present even when no progress tracking. */
  onSessionEvent?: RunAgentViaSdkOptions["onSessionEvent"];
  /** Live-session tap passed verbatim to runAgentViaSdk; the job registry
      feeds these into its per-job live-session sink so /subagents
      steer|followUp can inject into the running session. */
  onSessionReady?: RunAgentViaSdkOptions["onSessionReady"];
  /** Counterpart to onSessionReady (see src/run.ts). */
  onSessionGone?: RunAgentViaSdkOptions["onSessionGone"];
  /** Test seam: defaults to the real createAgentSession. */
  createSession?: RunAgentViaSdkOptions["createSession"];
  /** Test seam: the home root the nested loader derives agentDir from
      (`path.join(homeDir, ".pi", "agent")`, src/loader-config.ts). The entry
      derives it from the effective agents dir's layout; direct callers (tests)
      pass a tmpdir. Defaults to the real os.homedir(). */
  homeDir?: string;
  /** The interrupted run's own child session — set ONLY by the /subagents
      continue wiring. The new session is seeded from it (branching from the
      old conversation, overriding defaultContext), and the forked copy gets
      synthetic toolResults for the tool calls the interrupt left dangling.
      The original file on disk is read-only for this whole path. */
  seedSessionFile?: string;
  /** This run's channel into the job that launched it (the registry's
      io.callback). Present only when a job launched the run: SDK consumers
      and tests have none, and then no callback tool is injected. */
  callbackChannel?: CallbackChannel;
  /** The user's kill switch (settings disallowChildCallback, resolved at the
      launch's registry load): true withholds the callback tool even when a
      channel exists. Absent reads as the setting's own default, false. */
  disallowChildCallback?: boolean;
}

// Each dangling pair is answered with one synthetic toolResult named by the
// assistant toolCall block that opened it (danglingToolCalls reads the name
// from that same block in one pass) — a synthetic result with a guessed name
// would corrupt the conversation the seed carries, and a malformed opening
// block still yields a closable pair named "unknown".
//
// Structural entry shape the dangling-repair pass works over — the SDK's
// getEntries() union is not applicable here without importing host types.
type TaskRunnerSessionEntries = Parameters<typeof danglingToolCalls>[0];

// Closes the dangling toolCall pairs a seeded session carries over: the
// interrupted attempt may have been killed between launching a tool call and
// appending its result. Appended to the FORKED copy only; the source file on
// disk is never modified.
function repairDanglingToolCalls(manager: { getEntries(): unknown[]; appendMessage(message: unknown): string }): void {
  for (const { toolCallId, toolName } of danglingToolCalls(manager.getEntries() as TaskRunnerSessionEntries)) {
    manager.appendMessage({
      role: "toolResult",
      toolCallId,
      toolName,
      content: [{ type: "text", text: "[interrupted: the previous attempt ended before this tool call returned a result]" }],
      isError: false,
      timestamp: Date.now(),
    });
  }
}

// The injected tool's edge to the launching session: the per-job channel the
// job handed to this run, shaped as the tool's launcher edge.
function launcherEdgeOf(channel: CallbackChannel): LauncherQuestionEdge {
  return {
    ask: (question) => channel.ask(question),
    askAndWait: async (question) => launcherAskOutcomeOfChannel(await channel.askAndWait(question)),
    answer: async (questionId, answer) => answerOutcomeOfChannel(channel.answer(questionId, answer)),
  };
}

type ChildAgentSession = Awaited<ReturnType<RunAgentViaSdkOptions["createSession"]>>["session"];

// The child session's own downward edge: the subagent_callback its own extension
// instance registered, which that session's extensionRunner resolves.
function childSessionEdgeOf(session: ChildAgentSession | undefined): SessionQuestionEdge | undefined {
  return callbackHostOf(session?.extensionRunner.getToolDefinition(SUBAGENT_CALLBACK_TOOL_NAME))?.session;
}

// The injected tool's host: the edge to the launching session it was handed, and
// the edge to the child session's own jobs, read from the tool that session
// registered each time it is used.
function injectedCallbackHost(
  channel: CallbackChannel,
  childSessionOf: () => ChildAgentSession | undefined,
): CallbackToolHost {
  return {
    launcher: launcherEdgeOf(channel),
    get session() {
      return childSessionEdgeOf(childSessionOf());
    },
  };
}

// Runs one task end-to-end: resource loader creation/reload, session manager
// creation, the SDK run, and progress tracking teardown. The tracker (owned
// by the background job that invoked this) receives tool-use progress (see
// src/progress.ts); the job registry's `onChange` turns that into the live
// widget/`/subagents` feed — there is no more direct line to this tool
// call's own `onUpdate`, since execute() has already returned by the time
// any of this runs. The optional `onSessionEvent` observer (independent of
// the tracker) receives the run's RAW session events so the job can record
// a transcript for `/subagents peek` (see src/transcript.ts).
export async function runSingleTask(
  t: ValidatedSubagentParams,
  agent: AgentConfig,
  tracker: ProgressTracker | undefined,
  options: RunTaskOptions,
): Promise<AgentRunResult> {
  const { cwd, signal, modelRuntime, hostModelRegistry, callerSessionFile, runId, seedSessionFile, callbackChannel, disallowChildCallback, createSession = createAgentSession, homeDir = os.homedir(), onSessionEvent, onSessionReady, onSessionGone } = options;
  const effectiveAgent = applyInvocationOverride(agent, invocationOverrideOf(t));
  // Resolved on the EFFECTIVE agent: a per-call `tools:` override changes what
  // this child may reach, so the extras follow the override, not the file.
  const extras = resolveChildTools(effectiveAgent, disallowChildCallback === true);
  const budgetState: RunBudgetState | undefined = extras.budget !== undefined ? { turnCount: 0 } : undefined;
  let childSession: ChildAgentSession | undefined;
  const createChildSession: RunAgentViaSdkOptions["createSession"] = async (sessionOptions) => {
    const created = await createSession(sessionOptions);
    childSession = created.session;
    return created;
  };
  // undefined (never an empty array) when nothing is injected: the SDK option
  // and the allowlist merge both read absence as "no extras". A channel is not
  // enough on its own — the extras' verdict and the channel must both be there.
  const customTools = [
    ...(extras.injectCallback && callbackChannel !== undefined
      ? [createSubagentCallbackTool(injectedCallbackHost(callbackChannel, () => childSession))]
      : []),
    ...(budgetState !== undefined ? [createSubagentBudgetTool(budgetState)] : []),
  ];
  const injectedTools = customTools.length > 0 ? customTools : undefined;
  let usage: AgentRunResult["usage"];

  try {
    // Q2: loader warnings (eager + skills-closure-appended during reload())
    // are emitted in ONE point, right after reload() resolves, before any
    // run work — the warnings array is live (see LoaderOptionsResult).
    const loaderOptions = buildLoaderOptions(effectiveAgent, cwd, homeDir, extras.budget);
    const resourceLoader = new DefaultResourceLoader(loaderOptions.options);
    await resourceLoader.reload();
    emitWarnings(loaderOptions.warnings);

    const { manager, warnings } = createSubagentSessionManager(
      effectiveAgent,
      callerSessionFile,
      cwd,
      childSessionDir(callerSessionFile, runId, RUN_INDEX),
      SESSION_MANAGER_FACTORY,
      seedSessionFile,
    );
    emitWarnings(warnings);

    // Seeding forks an interrupted run's file verbatim, which may carry open
    // toolCall pairs; close them before the first prompt, or the model sees
    // calls it asked for and never received. The forked copy is the only
    // thing repaired — the old file on disk stays untouched.
    if (seedSessionFile) repairDanglingToolCalls(manager);

    const result = await runAgentViaSdk(
      effectiveAgent,
      t.task,
      {
        modelRuntime,
        signal,
        createSession: createChildSession,
        resourceLoader,
        sessionManager: manager,
        getModel: (provider, modelId) => modelRuntime.getModel(provider, modelId),
        // Second source: the host's registry, only when the package's own
        // runtime misses the ref. `find` is ModelRegistry's synchronous
        // facade over runtime.getModel — same catalogue, no credential or
        // enabledModels gating (neither ever gated explicit refs).
        findModel: hostModelRegistry
          ? (provider, modelId) => hostModelRegistry.find(provider, modelId)
          : undefined,
        onProgressEvent: tracker ? (event) => tracker.onEvent(event) : undefined,
        onSessionEvent,
        onSessionReady,
        onSessionGone,
        // The callback tool's closure lives in THIS parent process, so the
        // question reaches the job that launched the run and its answer comes
        // back through the same channel (see src/callback-tool.ts).
        customTools: injectedTools,
        extraToolNames: extras.extraToolNames,
        excludedToolNames: extras.excludeToolNames,
        budgetState,
      },
    );
    usage = result.usage;
    return result;
  } finally {
    // usage is only set once runAgentViaSdk actually resolves; a throw before
    // that (e.g. resourceLoader.reload() rejecting) leaves it undefined, which
    // markTaskDone treats identically to the argument being omitted.
    tracker?.markTaskDone(usage);
  }
}
