import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import type { AgentToolResult, ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import type { AgentConfig } from "../../src/agents.ts";
import { askOutcomeOfRegistry, createSubagentCallbackTool } from "../../src/callback-tool.ts";
import { resolveChildTools } from "../../src/extension-binding.ts";
import type { AskChildResult, JobSnapshot } from "../../src/background-jobs.ts";

// The tool never reads its context, so an empty stand-in is enough and keeps
// these tests free of the SDK's session plumbing.
const ctx = {} as ExtensionToolContext;

test("description: tells the child the tool is injected at startup even when its role does not list it", () => {
  const tool = createSubagentCallbackTool({});

  // The child's agent file lists its own tools; without this line a model can
  // read that list as "this tool is not mine" and never use a capability the
  // launch gave it anyway.
  assert.match(tool.description, /injected into every subagent session at startup/);
  assert.match(tool.description, /whether or not the agent's own tool list names it/);
});

// The description is the model's only view of the wait contract before it
// decides to call: an ask to the caller blocks by default, so a description
// promising that no call waits would have the model plan around a call that
// actually holds until the answer arrives.
test("subagent_callback: the tool description states that an ask with no to waits for the answer inside the call, that wait false returns the id at once, and that an ask with to returns its id at once, and drops the retired no-call-waits sentence", () => {
  const tool = createSubagentCallbackTool({});

  assert.ok(
    tool.description.includes('An "ask" with no "to" waits for the answer inside the call: the answer is the result of that same call, verbatim.'),
    `the description states the default wait: ${tool.description}`,
  );
  assert.ok(
    tool.description.includes('Pass "wait": false there for the question id at once and the answer as a later message.'),
    `the description names the escape from the default: ${tool.description}`,
  );
  assert.ok(
    tool.description.includes('An "ask" with "to" asks a direct child and returns the question id at once; "wait" is refused together with "to".'),
    `the description states the child-ask direction: ${tool.description}`,
  );
  assert.doesNotMatch(tool.description, /no call waits/i);
  assert.doesNotMatch(tool.description, /there is no timeout to wait out/i);
});

// The action schema is read beside the description when the model builds its
// call: a schema saying an ask returns its id at once would contradict the
// blocking default and the wait field its own description states.
test("subagent_callback: the action schema description names both halves of the cycle and no longer says an ask returns its id at once", () => {
  const tool = createSubagentCallbackTool({});
  const schema = tool.parameters as unknown as {
    properties?: Record<string, { description?: string }>;
  };
  const actionDescription = schema.properties?.action?.description ?? "";

  assert.equal(
    actionDescription,
    'Which half of the cycle this call is: "ask" opens a question and "answer" answers an open question by id.',
  );
  assert.doesNotMatch(actionDescription, /returns its id at once/);
});

// Every ask and every answer path hands the model the same result envelope: one
// text block and the id of the question it names. Reading the module source,
// that envelope is written once.
test("the question result envelope is written once", () => {
  const source = fs.readFileSync(new URL("../../src/callback-tool.ts", import.meta.url), "utf8");
  const envelopes = source.match(/details: \{ questionId \}/g) ?? [];

  assert.equal(envelopes.length, 1);
});

function textOf(result: AgentToolResult<unknown>): string {
  const block = result.content[0];
  assert.ok(block && block.type === "text", "the tool result carries one text block");
  return block.text;
}

// A tool that never comes back would hang the runner instead of failing it, so
// every test whose point is that the call RETURNED races the call against this
// real-time budget: short enough to fail fast when a waiting path is left in.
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

// T5: the definition is the model's whole view of this tool — the name it
// calls, the label the host renders, the description it reads before deciding
// to call, and the schema its arguments are validated against before execute
// runs. All four are public surface, so all four are pinned here.
test("subagent_callback: the definition exposes wait beside action, to, question, id and answer, and still no timeout", () => {
  const tool = createSubagentCallbackTool({});
  const schema = tool.parameters as unknown as {
    properties?: Record<string, unknown>;
    required?: readonly string[];
  };

  assert.equal(tool.name, "subagent_callback");
  assert.ok(tool.label.trim().length > 0, "the host renders this label");
  assert.ok(tool.description.trim().length > 0, "the model decides when to call from this description");
  assert.deepEqual(Object.keys(schema.properties ?? {}).sort(), ["action", "answer", "id", "question", "to", "wait"]);
  assert.deepEqual([...(schema.required ?? [])], ["action"], "only action is required: the rest belong to one action or the other");
  assert.equal("timeoutMs" in (schema.properties ?? {}), false, "the tool carries no timeout to configure");
});

// T6: `wait` is a rule about the caller's own ask. A question put to a direct
// child job returns its id at once by construction, so a call asking to wait
// on it would promise a wait that never happens: the pair is refused in the
// validator and no edge ever sees the call.
test("subagent_callback: wait together with to is a validation error and reaches no edge", async () => {
  let edgeCalls = 0;
  const tool = createSubagentCallbackTool({
    launcher: {
      ask: () => {
        edgeCalls += 1;
        return "Q1001";
      },
      askAndWait: async () => {
        throw new Error("no waiting ask is expected in this test");
      },
      answer: async (questionId) => {
        edgeCalls += 1;
        return { kind: "unknown-question", questionId };
      },
    },
    session: {
      askChild: async (jobId) => {
        edgeCalls += 1;
        return { ok: false, error: `no job ${jobId} in this session` };
      },
      answerChildQuestion: async (questionId) => {
        edgeCalls += 1;
        return { kind: "unknown-question", questionId };
      },
    },
  });

  const result = await tool.execute(
    "call-wait-to",
    { action: "ask", to: "S1002", question: "which schema?", wait: false },
    undefined,
    undefined,
    ctx,
  );

  assert.equal(result.isError, true);
  assert.equal(
    textOf(result),
    '"wait" is only valid for an ask with no "to": a question put to a direct child job returns its id at once.',
  );
  assert.equal(edgeCalls, 0, "the refusal happens before any edge is asked");
});

// T7: the other two ways `wait` is malformed. It belongs to "ask" alone, so an
// answer carrying it is refused; and a value that is neither true nor false
// cannot say whether the call waits, so it is refused too. Both wordings are
// literals here, not computed, and neither call reaches an edge.
test("subagent_callback: wait on answer or a non-boolean wait is a validation error and reaches no edge", async () => {
  let edgeCalls = 0;
  const tool = createSubagentCallbackTool({
    launcher: {
      ask: () => {
        edgeCalls += 1;
        return "Q1001";
      },
      askAndWait: async () => {
        throw new Error("no waiting ask is expected in this test");
      },
      answer: async (questionId) => {
        edgeCalls += 1;
        return { kind: "unknown-question", questionId };
      },
    },
    session: {
      askChild: async (jobId) => {
        edgeCalls += 1;
        return { ok: false, error: `no job ${jobId} in this session` };
      },
      answerChildQuestion: async (questionId) => {
        edgeCalls += 1;
        return { kind: "unknown-question", questionId };
      },
    },
  });

  const malformed: Array<{ params: Record<string, unknown>; wording: string }> = [
    { params: { action: "answer", id: "Q1001", answer: "yes", wait: true }, wording: '"wait" is only valid for action "ask".' },
    { params: { action: "ask", question: "x", wait: "yes" }, wording: '"wait" must be true or false.' },
  ];
  for (const { params, wording } of malformed) {
    const result = await tool.execute("call-wait-malformed", params as never, undefined, undefined, ctx);
    assert.equal(result.isError, true, `expected an error for ${JSON.stringify(params)}`);
    assert.equal(textOf(result), wording);
  }
  assert.equal(edgeCalls, 0, "a malformed wait never opens or answers a question");
});

// T8: an ask with no target in an injected copy goes to the session that
// launched the run and waits there: the answer the launcher hands back is that
// same call's result, verbatim, and nothing about the question arrives later.
test("subagent_callback: an ask with no target waits by default and the answer is that call's result verbatim", async () => {
  const waited: string[] = [];
  const tool = createSubagentCallbackTool({
    launcher: {
      ask: () => "Q9999",
      askAndWait: async (question) => {
        waited.push(question);
        return { kind: "answered", questionId: "Q1001", answer: "use the v2 schema" };
      },
      answer: async (questionId) => ({ kind: "unknown-question", questionId }),
    },
  });

  const result = await within(1_000, tool.execute("call-ask", { action: "ask", question: "which branch?" }, undefined, undefined, ctx));

  assert.equal(result.isError, undefined);
  assert.equal(textOf(result), "use the v2 schema");
  assert.deepEqual(result.details, { questionId: "Q1001" });
  assert.deepEqual(waited, ["which branch?"]);
});

// T12 of the wait plan: `wait: false` is the escape from that default. The
// question still opens on the launcher edge, but the call comes back with its
// id straight away and the answer is left to arrive as a message.
test("subagent_callback: wait false on an ask with no target returns the question id at once", async () => {
  const asked: string[] = [];
  const waited: string[] = [];
  const tool = createSubagentCallbackTool({
    launcher: {
      ask: (question) => {
        asked.push(question);
        return "Q1001";
      },
      askAndWait: async (question) => {
        waited.push(question);
        return { kind: "answered", questionId: "Q1001", answer: "use the v2 schema" };
      },
      answer: async (questionId) => ({ kind: "unknown-question", questionId }),
    },
  });

  const result = await within(
    1_000,
    tool.execute("call-ask-nowait", { action: "ask", question: "which branch?", wait: false }, undefined, undefined, ctx),
  );

  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /Q1001/);
  assert.deepEqual(result.details, { questionId: "Q1001" });
  assert.deepEqual(asked, ["which branch?"]);
  assert.deepEqual(waited, [], "wait false never blocks the call on the launcher edge");
});

// T12: a session that launched nothing has no caller to ask: the tool refuses
// and names the way out — the `to` field with a direct child job id — rather
// than opening a question nobody will ever see.
test("subagent_callback: ask with no target in a top-level session is refused and names the target field", async () => {
  const tool = createSubagentCallbackTool({
    session: {
      askChild: async (jobId) => ({ ok: false, error: `no job ${jobId} in this session` }),
      answerChildQuestion: async (questionId) => ({ kind: "unknown-question", questionId }),
    },
  });

  const result = await tool.execute("call-ask-top", { action: "ask", question: "which branch?" }, undefined, undefined, ctx);

  assert.equal(result.isError, true);
  const text = textOf(result);
  assert.match(text, /"to"/);
  assert.match(text, /direct child job/);
});

// T31: the other direction of an ask. A call that names a target asks a direct
// child job, so it goes to this session's own registry — the only party that
// holds the child's live session — and the id comes back at once, exactly as
// the launcher ask does.
test("subagent_callback: ask with a target opens the question on this session's own edge and returns its id at once", async () => {
  const asked: Array<[string, string]> = [];
  const tool = createSubagentCallbackTool({
    session: {
      askChild: async (jobId, question) => {
        asked.push([jobId, question]);
        return { ok: true, questionId: "Q1001" };
      },
      answerChildQuestion: async (questionId) => ({ kind: "unknown-question", questionId }),
    },
  });

  const result = await within(
    1_000,
    tool.execute("call-ask-to", { action: "ask", to: "S1002", question: "which schema?" }, undefined, undefined, ctx),
  );

  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /Q1001/);
  assert.deepEqual(asked, [["S1002", "which schema?"]]);
});

// T32: every guard an ask of a direct child can stop at is a refusal the model
// reads, each in the guard's own wording: the job is not there, it already
// settled, it is being cancelled, it has no live session yet, or the delivery
// failed. The wording is pinned here as a literal, not computed.
test("subagent_callback: an ask a guard refuses becomes that guard's error text", async () => {
  const snapshot = (state: JobSnapshot["state"]): JobSnapshot => ({
    id: "S1001",
    runId: "r1",
    startedAt: 1_000,
    task: { agent: "scout", task: "x" },
    progress: { agent: "scout", runningTools: [], history: [], done: false },
    state,
  });
  const running = snapshot({ status: "running" });
  const guards: Array<{ result: AskChildResult; wording: RegExp }> = [
    { result: { kind: "not-found", jobId: "S9999" }, wording: /No job with id "S9999" in this session/ },
    {
      result: {
        kind: "not-running",
        job: snapshot({
          status: "completed",
          settledAt: 2_000,
          result: { agent: "scout", task: "x", status: "success", finalText: "ok", durationMs: 1 },
        }),
      },
      wording: /Job S1001 is already completed \u2014 nothing to ask/,
    },
    { result: { kind: "cancelling", job: snapshot({ status: "cancelling", reason: "user" }) }, wording: /Job S1001 is cancelling \u2014 nothing to ask/ },
    { result: { kind: "not-live", job: running }, wording: /has no live session yet .* \u2014 nothing to ask/ },
    { result: { kind: "failed", job: running, error: "message boom" }, wording: /Failed to ask job S1001: message boom/ },
  ];

  for (const { result, wording } of guards) {
    const tool = createSubagentCallbackTool({
      session: {
        askChild: async (jobId) => askOutcomeOfRegistry(jobId, result),
        answerChildQuestion: async (questionId) => ({ kind: "unknown-question", questionId }),
      },
    });

    const refused = await tool.execute(
      "call-ask-guard",
      { action: "ask", to: "S9999", question: "may I deploy?" },
      undefined,
      undefined,
      ctx,
    );

    assert.equal(refused.isError, true, `expected the ${result.kind} guard to refuse the ask`);
    assert.match(textOf(refused), wording);
  }
});

// T13: in an injected copy the launcher edge is the first place an answer is
// tried — that is the question the caller asked this run — and an id it holds
// ends there: this session's own edge is never consulted.
test("subagent_callback: answer tries the launcher edge first and reports the answer when that edge holds the id", async () => {
  const launcherCalls: Array<[string, string]> = [];
  let sessionCalls = 0;
  const tool = createSubagentCallbackTool({
    launcher: {
      ask: () => "Q1001",
      askAndWait: async () => {
        throw new Error("no waiting ask is expected in this test");
      },
      answer: async (questionId, answer) => {
        launcherCalls.push([questionId, answer]);
        return { kind: "answered", questionId };
      },
    },
    session: {
      askChild: async (jobId) => ({ ok: false, error: `no job ${jobId} in this session` }),
      answerChildQuestion: async (questionId) => {
        sessionCalls += 1;
        return { kind: "unknown-question", questionId };
      },
    },
  });

  const result = await tool.execute("call-answer", { action: "answer", id: "Q1001", answer: "after 18:00" }, undefined, undefined, ctx);

  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /Q1001/);
  assert.deepEqual(launcherCalls, [["Q1001", "after 18:00"]]);
  assert.equal(sessionCalls, 0, "the launcher holds the id, so this session's own edge is never asked");
});

// T14: the same call also answers a question a child of THIS session asked,
// and the injected copy cannot tell the two apart beforehand: an id the
// launcher does not hold falls through to this session's own edge, in that
// order, and the second edge gets it.
test("subagent_callback: answer falls through to this session's own edge when the launcher answers unknown-question", async () => {
  const calls: string[] = [];
  const tool = createSubagentCallbackTool({
    launcher: {
      ask: () => "Q1001",
      askAndWait: async () => {
        throw new Error("no waiting ask is expected in this test");
      },
      answer: async (questionId) => {
        calls.push(`launcher:${questionId}`);
        return { kind: "unknown-question", questionId };
      },
    },
    session: {
      askChild: async (jobId) => ({ ok: false, error: `no job ${jobId} in this session` }),
      answerChildQuestion: async (questionId) => {
        calls.push(`session:${questionId}`);
        return { kind: "answered", questionId };
      },
    },
  });

  const result = await tool.execute("call-answer-fall", { action: "answer", id: "Q1002", answer: "yes" }, undefined, undefined, ctx);

  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /Q1002/);
  assert.deepEqual(calls, ["launcher:Q1002", "session:Q1002"]);
});

// T15: an id no edge knows is a refusal with the id in it and the reason it
// cannot resolve — a question id lives in the session it was asked in, so a
// wrong or foreign id is never silently swallowed.
test("subagent_callback: answer with an id neither edge knows is an explicit error naming the id", async () => {
  const tool = createSubagentCallbackTool({
    launcher: {
      ask: () => "Q1001",
      askAndWait: async () => {
        throw new Error("no waiting ask is expected in this test");
      },
      answer: async (questionId) => ({ kind: "unknown-question", questionId }),
    },
    session: {
      askChild: async (jobId) => ({ ok: false, error: `no job ${jobId} in this session` }),
      answerChildQuestion: async (questionId) => ({ kind: "unknown-question", questionId }),
    },
  });

  const result = await tool.execute("call-answer-unknown", { action: "answer", id: "Q9999", answer: "yes" }, undefined, undefined, ctx);

  assert.equal(result.isError, true);
  const text = textOf(result);
  assert.match(text, /Q9999/);
  assert.match(text, /only resolves in the session it was asked in/);
});

// T16: a question that already closed refuses the answer with its own reason.
// The edge hands the closure over as the error text, so the model reads which
// question it tried to answer and why no answer can reach it any more.
test("subagent_callback: an answer to an already closed question is an explicit error naming the closure", async () => {
  const tool = createSubagentCallbackTool({
    session: {
      askChild: async (jobId) => ({ ok: false, error: `no job ${jobId} in this session` }),
      answerChildQuestion: async (questionId) => ({
        kind: "rejected",
        questionId,
        error: `question ${questionId} is closed: its job was cancelled before it was answered.`,
      }),
    },
  });

  const result = await tool.execute("call-answer-closed", { action: "answer", id: "Q1001", answer: "yes" }, undefined, undefined, ctx);

  assert.equal(result.isError, true);
  const text = textOf(result);
  assert.match(text, /Q1001/);
  assert.match(text, /cancelled before it was answered/);
});

// T17: the other half of the validation contract, and the half a model
// actually hits: the schema rejects these before the body runs, and the body
// rejects them on its own too — a tool whose only guard were the schema would
// open a question with nothing in it, or answer with an empty id, the moment a
// host skipped that validation. None of them reaches an edge.
test("subagent_callback: a malformed call is refused before any edge is called", async () => {
  let edgeCalls = 0;
  const tool = createSubagentCallbackTool({
    launcher: {
      ask: () => {
        edgeCalls += 1;
        return "Q1001";
      },
      askAndWait: async () => {
        throw new Error("no waiting ask is expected in this test");
      },
      answer: async (questionId) => {
        edgeCalls += 1;
        return { kind: "unknown-question", questionId };
      },
    },
    session: {
      askChild: async (jobId) => ({ ok: false, error: `no job ${jobId} in this session` }),
      answerChildQuestion: async (questionId) => {
        edgeCalls += 1;
        return { kind: "unknown-question", questionId };
      },
    },
  });

  const malformed: unknown[] = [
    { action: "cancel" },
    { action: "ask", question: "   " },
    { action: "answer", answer: "yes" },
    { action: "answer", id: "Q1001" },
    { action: "ask", question: "which branch?", to: 42 },
  ];
  for (const params of malformed) {
    const result = await tool.execute("call-malformed", params as never, undefined, undefined, ctx);
    assert.equal(result.isError, true, `expected an error for ${JSON.stringify(params)}`);
  }
  assert.equal(edgeCalls, 0, "a malformed call never opens or answers a question");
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

// T40: every session's extension registers subagent_callback, so withholding the
// injected copy leaves the child with the tool its own session registered. The
// exclusion is what takes it away, and it applies under either switch: the
// settings-level opt-out and the agent's own denylist.
test("resolveChildTools: a child that may not hold the callback has its name excluded so the session's own registered copy is gone too", () => {
  const bySettings = resolveChildTools(agentWith({}), true);
  assert.equal(bySettings.injectCallback, false);
  assert.ok(
    bySettings.excludeToolNames.includes("subagent_callback"),
    `disallowChildCallback must exclude the name: ${JSON.stringify(bySettings.excludeToolNames)}`,
  );

  const byDenylist = resolveChildTools(agentWith({ disallowedTools: ["subagent_callback"] }), false);
  assert.equal(byDenylist.injectCallback, false);
  assert.ok(
    byDenylist.excludeToolNames.includes("subagent_callback"),
    `disallowedTools must exclude the name: ${JSON.stringify(byDenylist.excludeToolNames)}`,
  );
});
