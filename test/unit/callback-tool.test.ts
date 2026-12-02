import { test } from "node:test";
import assert from "node:assert/strict";
import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../../src/agents.ts";
import type { CallbackChannel, CallbackSettlement } from "../../src/background-jobs.ts";
import { CALLBACK_DEFAULT_TIMEOUT_MS, createSubagentCallbackTool } from "../../src/callback-tool.ts";
import { resolveChildTools } from "../../src/extension-binding.ts";

// The tool never reads its context, so an empty stand-in is enough and keeps
// these tests free of the SDK's session plumbing.
const ctx = {} as ExtensionToolContext;

test("description: tells the child the tool is injected at startup even when its role does not list it", () => {
  const channel: CallbackChannel = { ask: () => ({ ok: false, reason: "already-open" } as never) };
  const tool = createSubagentCallbackTool(channel);

  // The child's agent file lists its own tools; without this line a model can
  // read that list as "this tool is not mine" and never use a capability the
  // launch gave it anyway.
  assert.match(tool.description, /injected into every subagent session at startup/);
  assert.match(tool.description, /whether or not the agent's own tool list names it/);
});

// A channel whose single open question is settled by the test, not by a clock:
// `settle` answers it, `fail` rejects it (the late-settlement case), and a test
// that never calls either leaves the question waiting until the tool's timeout.
function controllableChannel() {
  const questions: string[] = [];
  let closes = 0;
  let resolve!: (settlement: CallbackSettlement) => void;
  let reject!: (error: unknown) => void;
  const settled = new Promise<CallbackSettlement>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  const channel: CallbackChannel = {
    ask: (question) => {
      questions.push(question);
      return { ok: true, settled, close: () => { closes += 1; } };
    },
  };
  return { channel, questions, closeCount: () => closes, settle: resolve, fail: reject };
}

// A channel that mirrors the registry's one-question-at-a-time rule: the first
// ask stays open until its own close runs, and every ask after it is refused.
function oneQuestionChannel(): CallbackChannel {
  let open = false;
  return {
    ask: () => {
      if (open) return { ok: false };
      open = true;
      return {
        ok: true,
        settled: new Promise<CallbackSettlement>(() => {}),
        close: () => { open = false; },
      };
    },
  };
}

function textOf(result: AgentToolResult<unknown>): string {
  const block = result.content[0];
  assert.ok(block && block.type === "text", "the tool result carries one text block");
  return block.text;
}

// A tool that never comes back would hang the runner instead of failing it, so
// every test whose point is that the call RETURNED races the call against this
// real-time budget: generous next to the 20ms timeouts these tests use, and
// short enough to fail fast when the waiting path is missing.
async function within<T>(ms: number, work: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`the tool did not return within ${ms}ms`)), ms);
  });
  try {
    return await Promise.race([work, guard]);
  } finally {
    clearTimeout(timer);
  }
}

test("subagent_callback: an answered question returns the answer verbatim as the tool result text", async () => {
  const fake = controllableChannel();
  const tool = createSubagentCallbackTool(fake.channel);

  const running = tool.execute("call-1", { question: "which branch should I target?" }, undefined, undefined, ctx);
  fake.settle({ status: "answered", answer: "feat/subagent-callback" });
  const result = await running;

  assert.deepEqual(fake.questions, ["which branch should I target?"]);
  assert.equal(textOf(result), "feat/subagent-callback");
  assert.equal(result.isError, undefined);
  assert.equal(fake.closeCount(), 1);
});

test("subagent_callback: an unanswered question returns an error naming the wait and withdraws it", async () => {
  const fake = controllableChannel();
  const tool = createSubagentCallbackTool(fake.channel);

  const result = await within(1_000, tool.execute("call-2", { question: "which branch?", timeoutMs: 20 }, undefined, undefined, ctx));

  assert.equal(result.isError, true);
  assert.match(textOf(result), /no answer within 20 ?ms/);
  assert.equal(fake.closeCount(), 1);
});

test("subagent_callback: an aborted wait returns an error naming the abort and withdraws the question", async () => {
  const fake = controllableChannel();
  const tool = createSubagentCallbackTool(fake.channel);
  const controller = new AbortController();

  // A timeout far longer than the guard below: only honouring the abort can
  // make this call return in time.
  const running = tool.execute("call-3", { question: "which branch?", timeoutMs: 5_000 }, controller.signal, undefined, ctx);
  controller.abort();
  const result = await within(1_000, running);

  assert.equal(result.isError, true);
  assert.match(textOf(result), /abort/i);
  assert.equal(fake.closeCount(), 1);
});

test("subagent_callback: a second question is refused while one is already waiting", async () => {
  const tool = createSubagentCallbackTool(oneQuestionChannel());

  const first = tool.execute("call-4a", { question: "which branch?", timeoutMs: 20 }, undefined, undefined, ctx);
  const second = await within(1_000, tool.execute("call-4b", { question: "and now?", timeoutMs: 20 }, undefined, undefined, ctx));

  // Both facts the refusal has to carry: a question is already open, and the
  // only way to ask again is after it is answered or expires.
  assert.equal(second.isError, true);
  const text = textOf(second);
  assert.match(text, /already waiting/);
  assert.match(text, /answered or expires/);
  await first;
});

test("subagent_callback: a blank question or an out-of-range timeout is rejected before anything is asked", async () => {
  const fake = controllableChannel();
  const tool = createSubagentCallbackTool(fake.channel);

  const blank = await within(1_000, tool.execute("call-6a", { question: "   " }, undefined, undefined, ctx));
  const zero = await within(1_000, tool.execute("call-6b", { question: "which branch?", timeoutMs: 0 }, undefined, undefined, ctx));

  assert.equal(blank.isError, true);
  assert.match(textOf(blank), /question/);
  assert.equal(zero.isError, true);
  assert.match(textOf(zero), /timeoutMs/);
  // Nothing reached the channel: a bad call never opens a question the parent
  // would then have to answer.
  assert.deepEqual(fake.questions, []);
});

test("subagent_callback: a settlement arriving after the timeout changes nothing and leaks no rejection", async () => {
  const fake = controllableChannel();
  const tool = createSubagentCallbackTool(fake.channel);
  const rejections: unknown[] = [];
  const collect = (reason: unknown): void => { rejections.push(reason); };
  process.on("unhandledRejection", collect);
  try {
    const result = await within(1_000, tool.execute("call-5", { question: "which branch?", timeoutMs: 20 }, undefined, undefined, ctx));
    const timedOut = textOf(result);

    // The channel fails AFTER the tool already gave up: whoever stopped waiting
    // has to leave this rejection handled, and the result it returned stands.
    fake.fail(new Error("the parent channel failed too late"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.deepEqual(rejections, []);
    assert.equal(result.isError, true);
    assert.equal(textOf(result), timedOut);
    assert.match(timedOut, /no answer within 20 ?ms/);
  } finally {
    process.off("unhandledRejection", collect);
  }
});

// The definition is the model's whole view of this tool — the name it calls, the
// label the host renders, the description it reads before deciding to call, and
// the schema its arguments are validated against before execute runs. All four
// are public surface, so all four are pinned here.
test("subagent_callback: the definition names the tool and declares a question plus an optional timeout", () => {
  const tool = createSubagentCallbackTool(controllableChannel().channel);
  const schema = tool.parameters as unknown as {
    properties?: Record<string, unknown>;
    required?: readonly string[];
  };

  assert.equal(tool.name, "subagent_callback");
  assert.ok(tool.label.trim().length > 0, "the host renders this label");
  assert.ok(tool.description.trim().length > 0, "the model decides when to call from this description");
  assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), ["question", "timeoutMs"]);
  assert.deepEqual([...(schema.required ?? [])], ["question"], "only question is required; the timeout has a default");
  assert.equal(CALLBACK_DEFAULT_TIMEOUT_MS, 300_000);
});

// resolveChildTools reads exactly two fields of an agent, so everything else is
// filled with the shape's required defaults and left alone.
function agentWith(fields: { tools?: string[]; disallowedTools?: string[] }): AgentConfig {
  return {
    name: "child",
    description: "A child agent",
    systemPromptMode: "append",
    inheritProjectContext: false,
    defaultReads: [],
    source: "user",
    filePath: "/fake/child.md",
    systemPrompt: "Body.",
    ...fields,
  };
}

// Literal names, not the module's own constants: the extra tools a child gets
// are named `subagent_callback` and `subagent_job` for the host, and an
// expectation built from the constants would agree with any rename.
test("resolveChildTools: an agent with no allowlist and no denylist gets the callback and the job tool", () => {
  const extras = resolveChildTools(agentWith({}), false);

  assert.equal(extras.injectCallback, true);
  assert.equal(extras.grantJobTool, true);
  assert.deepEqual(extras.extraToolNames, ["subagent_callback", "subagent_job"]);
});

// The settings-level opt-out withholds the callback from every child run. It is
// a separate switch from the agent's own denylist, and it says nothing about
// the job tool: a child that may not ask its parent can still manage jobs.
test("resolveChildTools: disallowChildCallback withholds the callback and still grants the job tool", () => {
  const extras = resolveChildTools(agentWith({}), true);

  assert.equal(extras.injectCallback, false);
  assert.equal(extras.grantJobTool, true);
});

// An agent's own denylist withholds the callback the same way the global switch
// does, and just as narrowly: naming the callback there says nothing about the
// job tool.
test("resolveChildTools: an agent that disallows the callback is still granted the job tool", () => {
  const extras = resolveChildTools(agentWith({ disallowedTools: ["subagent_callback"] }), false);

  assert.equal(extras.injectCallback, false);
  assert.equal(extras.grantJobTool, true);
});

// The job tool manages the jobs a child spawned, so it only makes sense where
// the child may spawn subagents at all: denying the subagent tool denies the job
// tool with it. The callback answers to its own rules and survives.
test("resolveChildTools: an agent that disallows the subagent tool keeps the callback and loses the job tool", () => {
  const extras = resolveChildTools(agentWith({ disallowedTools: ["subagent"] }), false);

  assert.equal(extras.injectCallback, true);
  assert.equal(extras.grantJobTool, false);
});

// An allowlist that does not admit the subagent tool describes a child that
// cannot spawn, and the job tool would manage an empty set of jobs. A literal
// entry and a `*` pattern covering the name both admit it, and neither of them
// has a say over the callback.
test("resolveChildTools: only an allowlist that admits the subagent tool grants the job tool", () => {
  const readOnly = resolveChildTools(agentWith({ tools: ["read"] }), false);
  assert.equal(readOnly.grantJobTool, false);
  assert.equal(readOnly.injectCallback, true);

  for (const tools of [["read", "subagent"], ["read", "sub*"]]) {
    const extras = resolveChildTools(agentWith({ tools }), false);
    assert.equal(extras.grantJobTool, true, `expected ${JSON.stringify(tools)} to grant the job tool`);
  }
});

// Denying the job tool by name is honoured on its own, even where the child may
// spawn subagents: the allowlist says the subagent tool is fine, the denylist
// says subagent_job is not, and the denylist wins for the tool it names.
test("resolveChildTools: an agent that disallows the job tool loses it even with the subagent tool allowed", () => {
  const extras = resolveChildTools(agentWith({ tools: ["subagent"], disallowedTools: ["subagent_job"] }), false);

  assert.equal(extras.grantJobTool, false);
  assert.equal(extras.injectCallback, true);
});

// The list handed to the child session is derived from the two flags, callback
// first and job second, so a withheld tool never travels in it: here the callback
// is denied by the agent's own denylist and only the job tool remains.
test("resolveChildTools: the extra tool list carries only what the flags grant", () => {
  const extras = resolveChildTools(agentWith({ tools: ["subagent"], disallowedTools: ["subagent_callback"] }), false);

  assert.deepEqual(extras.extraToolNames, ["subagent_job"]);
});

// A withheld grant is only a decision; what actually takes the tool away from the
// child is a name handed to its session. With no `tools:` list the child sees
// every tool the extension registers, so subagent_job has to be named as excluded
// for the deny to have any effect — and where the child may spawn, nothing is
// excluded and the session keeps the shape it always had.
test("resolveChildTools: the excluded names carry exactly the job tool the child was not granted", () => {
  const mayNotSpawn = resolveChildTools(agentWith({ disallowedTools: ["subagent"] }), false);
  assert.equal(mayNotSpawn.grantJobTool, false);
  assert.deepEqual(mayNotSpawn.excludeToolNames, ["subagent_job"]);

  const maySpawn = resolveChildTools(agentWith({}), false);
  assert.equal(maySpawn.grantJobTool, true);
  assert.deepEqual(maySpawn.excludeToolNames, []);
});

// The other half of the validation contract, and the half a model actually hits:
// the schema typebox rejects these shapes before the tool body runs, so what
// these cases pin is that the body rejects them on its own too — a tool whose
// only guard is the schema would ask the parent a question about a number, or
// wait a fraction of a millisecond, the moment a host skipped that validation.
// None of them opens a question: a bad call never reaches the channel.
test("subagent_callback: a non-integer timeout, a timeout above the ceiling, and a non-string question are rejected before anything is asked", async () => {
  const fake = controllableChannel();
  const tool = createSubagentCallbackTool(fake.channel);

  const fractional = await within(1_000, tool.execute("call-7a", { question: "which branch?", timeoutMs: 1.5 }, undefined, undefined, ctx));
  const tooLong = await within(1_000, tool.execute("call-7b", { question: "which branch?", timeoutMs: 86_400_001 }, undefined, undefined, ctx));
  const numeric = await within(1_000, tool.execute("call-7c", { question: 42 as unknown as string }, undefined, undefined, ctx));

  assert.equal(fractional.isError, true);
  assert.match(textOf(fractional), /timeoutMs/);
  assert.equal(tooLong.isError, true);
  assert.match(textOf(tooLong), /timeoutMs/);
  assert.equal(numeric.isError, true);
  assert.match(textOf(numeric), /question/);
  assert.deepEqual(fake.questions, []);
});
