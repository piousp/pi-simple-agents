import { test } from "node:test";
import assert from "node:assert/strict";
import {
  initialTranscriptState,
  applySessionEvent,
  createTranscriptSink,
  MAX_TRANSCRIPT_CHARS,
  MAX_TRANSCRIPT_ENTRIES,
} from "../../src/transcript.ts";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

// Synthetic AgentSessionEvent literals (progress.test.ts style): the exact
// SDK shapes are not needed, only the fields transcript.ts actually reads.
function asEvent(value: unknown): AgentSessionEvent {
  return value as AgentSessionEvent;
}

// Message blocks, as the SDK's AssistantMessage carries them.
const textBlock = (text: string) => ({ type: "text", text });
const thinkingBlock = (thinking: string) => ({ type: "thinking", thinking });
const toolCallBlock = (id: string, name: string, args: unknown) => ({ type: "toolCall", id, name, arguments: args });

function messageUpdate(assistantMessageEvent: Record<string, unknown>): AgentSessionEvent {
  return asEvent({ type: "message_update", message: {}, assistantMessageEvent });
}
function textDelta(delta: string): AgentSessionEvent {
  return messageUpdate({ type: "text_delta", delta });
}
function textEnd(content: string): AgentSessionEvent {
  return messageUpdate({ type: "text_end", content });
}
function thinkingDelta(delta: string): AgentSessionEvent {
  return messageUpdate({ type: "thinking_delta", delta });
}
function thinkingEnd(content: string): AgentSessionEvent {
  return messageUpdate({ type: "thinking_end", content });
}
function messageEnd(content?: unknown[]): AgentSessionEvent {
  return asEvent({ type: "message_end", message: content === undefined ? {} : { content } });
}
function toolStart(toolCallId: string, toolName: string, args: unknown): AgentSessionEvent {
  return asEvent({ type: "tool_execution_start", toolCallId, toolName, args });
}
function toolEnd(toolCallId: string, result: unknown, isError = false, durationMs?: number): AgentSessionEvent {
  // durationMs is optional on the event: included only when supplied, so
  // the 1.0.x (field-absent) shape is what the fold actually receives.
  const base: Record<string, unknown> = { type: "tool_execution_end", toolCallId, toolName: "read", result, isError };
  if (durationMs !== undefined) base.durationMs = durationMs;
  return asEvent(base);
}

const fold = (events: AgentSessionEvent[]) => events.reduce(applySessionEvent, initialTranscriptState());

// The spec's own definition of the `chars` bookkeeping: the stored string of
// each entry, at its real size (numeric fields such as a duration never count).
const storedSize = (e: { kind: string; content?: string; label?: string; result?: { content: string } }) =>
  e.kind === "tool" ? (e.label?.length ?? 0) + (e.result?.content.length ?? 0) : (e.content?.length ?? 0);

// --- initialTranscriptState ---

test("initialTranscriptState: zeroed, empty, unbounded counters", () => {
  assert.deepEqual(initialTranscriptState(), {
    entries: [],
    currentText: "",
    currentThinking: "",
    dropped: 0,
    chars: 0,
  });
});

// --- live runs ---

test("text deltas accumulate into currentText without entries", () => {
  let state = initialTranscriptState();
  state = applySessionEvent(state, textDelta("hello "));
  state = applySessionEvent(state, textDelta("world"));
  assert.equal(state.currentText, "hello world");
  assert.equal(state.currentThinking, "");
  assert.equal(state.entries.length, 0);
});

test("thinking deltas accumulate into currentThinking without entries", () => {
  let state = initialTranscriptState();
  state = applySessionEvent(state, thinkingDelta("hmm "));
  state = applySessionEvent(state, thinkingDelta("ok"));
  assert.equal(state.currentThinking, "hmm ok");
  assert.equal(state.currentText, "");
  assert.equal(state.entries.length, 0);
});

test("a no-op delta is identity: the same state object comes back", () => {
  const state = initialTranscriptState();
  assert.equal(applySessionEvent(state, textDelta("")), state);
  assert.equal(applySessionEvent(state, thinkingDelta("")), state);
});

// --- message_end: one entry per block, in order ---

test("message_end extracts one entry per content block, in order", () => {
  const state = fold([
    messageEnd([
      thinkingBlock("weighing the options"),
      textBlock("here is the answer"),
      toolCallBlock("t1", "read", { path: "a.ts" }),
    ]),
  ]);

  assert.deepEqual(state.entries.map((e) => e.kind), ["thinking", "text", "tool"]);
  const [thinking, text] = state.entries;
  assert.equal(thinking.kind === "thinking" ? thinking.content : undefined, "weighing the options");
  assert.equal(text.kind === "text" ? text.content : undefined, "here is the answer");
  // seq is per entry and in block order.
  assert.deepEqual(state.entries.map((e) => e.seq), [0, 1, 2]);
});

test("message_end: empty or redacted thinking and empty text push nothing", () => {
  const state = fold([
    messageEnd([
      thinkingBlock(""),
      { type: "thinking", thinking: "", redacted: true },
      textBlock(""),
      textBlock("the only real content"),
    ]),
  ]);

  assert.deepEqual(state.entries.map((e) => e.kind), ["text"]);
  const only = state.entries[0];
  assert.equal(only.kind === "text" ? only.content : undefined, "the only real content");
});

test("a ToolCall block becomes a tool entry labeled by formatToolCall, keyed by the block id", () => {
  const state = fold([messageEnd([toolCallBlock("call-7", "read", { path: "src/a.ts" })])]);

  const entry = state.entries[0];
  assert.equal(entry.kind === "tool" ? entry.toolCallId : undefined, "call-7");
  assert.equal(entry.kind === "tool" ? entry.label : undefined, "read src/a.ts");
  // The call is unresolved while it runs: the renderer derives "running" from
  // the absent result instead of a separate entry kind.
  assert.equal(entry.kind === "tool" ? entry.result : "missing", undefined);
});

test("currentText and currentThinking accumulate while streaming and are cleared at message_end; text_end and thinking_end are identity", () => {
  let state = initialTranscriptState();
  state = applySessionEvent(state, thinkingDelta("the live thought"));
  state = applySessionEvent(state, textDelta("the live text"));
  assert.equal(state.currentThinking, "the live thought");
  assert.equal(state.currentText, "the live text");

  // text_end/thinking_end close a block but carry no entry of their own: the
  // message block is what the transcript mirrors.
  const afterEnds = applySessionEvent(applySessionEvent(state, textEnd("the live text")), thinkingEnd("the live thought"));
  assert.equal(afterEnds, state);

  state = applySessionEvent(afterEnds, messageEnd([thinkingBlock("the live thought"), textBlock("the live text")]));
  assert.equal(state.currentText, "");
  assert.equal(state.currentThinking, "");
  assert.deepEqual(
    state.entries.map((e) => (e.kind === "text" || e.kind === "thinking" ? e.content : "")),
    ["the live thought", "the live text"],
  );
});

// --- tool events ---

test("tool_execution_start is identity: the call already exists as a message block", () => {
  const state = fold([messageEnd([toolCallBlock("t1", "read", { path: "a.ts" })])]);
  const next = applySessionEvent(state, toolStart("t1", "read", { path: "a.ts" }));
  assert.equal(next, state);
});

test("tool_execution_update is identity: the same state object comes back", () => {
  const state = initialTranscriptState();
  const next = applySessionEvent(state, asEvent({ type: "tool_execution_update", toolCallId: "t1", toolName: "read", args: {}, partialResult: "p" }));
  assert.equal(next, state);
});

test("events the transcript does not carry are identity", () => {
  const state = initialTranscriptState();
  assert.equal(applySessionEvent(state, messageEnd()), state);
  assert.equal(applySessionEvent(state, asEvent({ type: "queue_update", steering: [], followUp: [] })), state);
  assert.equal(applySessionEvent(state, asEvent({ type: "session_start" })), state);
});

// --- tool results fold back into their call ---

test("tool_execution_end fills its tool entry with the whole result, untruncated, plus durationMs", () => {
  const body = "first line\nsecond line\nthird line";
  const state = fold([messageEnd([toolCallBlock("t1", "bash", { command: "seq 3" })]), toolEnd("t1", body, false, 1234)]);

  const entry = state.entries[0];
  assert.equal(entry.kind === "tool" ? entry.result?.content : undefined, body); // whole text, newlines kept
  assert.equal(entry.kind === "tool" ? entry.result?.ok : undefined, true);
  assert.equal(entry.kind === "tool" ? entry.result?.durationMs : undefined, 1234);
  assert.equal(state.entries.length, 1); // the result lands in the call entry, not next to it
});

test("tool_execution_end reads structured results: text blocks joined, images marked", () => {
  const state = fold([
    messageEnd([toolCallBlock("t1", "read", { path: "a.png" })]),
    toolEnd("t1", {
      content: [
        { type: "text", text: "line a" },
        { type: "image", data: "bytes", mimeType: "image/png" },
        { type: "text", text: "line b" },
      ],
      details: {},
    }),
  ]);

  const entry = state.entries[0];
  assert.equal(entry.kind === "tool" ? entry.result?.content : undefined, "line a\n[image]\nline b");
});

test("tool_execution_end: isError marks ok false, and a result without durationMs leaves the field absent", () => {
  const state = fold([
    messageEnd([toolCallBlock("t1", "read", { path: "missing.ts" })]),
    toolEnd("t1", "no such file", true),
  ]);

  const entry = state.entries[0];
  assert.ok(entry.kind === "tool" && entry.result !== undefined);
  assert.equal(entry.result.ok, false);
  // 1.0.x hosts omit durationMs: no own property appears on the result.
  assert.ok(!("durationMs" in entry.result), "no own durationMs property on a duration-less result");
});

test("tool_execution_end for an unknown or already-resolved toolCallId is identity", () => {
  const state = fold([messageEnd([toolCallBlock("t1", "read", { path: "a.ts" })]), toolEnd("t1", "done")]);

  assert.equal(applySessionEvent(state, toolEnd("unknown", "x")), state);
  assert.equal(applySessionEvent(state, toolEnd("t1", "a second result")), state); // already resolved
});

test("tool_execution_end after the call was evicted by the ring is identity", () => {
  let state = applySessionEvent(initialTranscriptState(), messageEnd([toolCallBlock("t1", "read", { path: "a.ts" })]));
  for (let i = 0; i < MAX_TRANSCRIPT_ENTRIES; i += 1) {
    state = applySessionEvent(state, messageEnd([textBlock(`block ${i}`)]));
  }

  assert.equal(state.dropped, 1); // the tool call was the head: evicted
  assert.equal(applySessionEvent(state, toolEnd("t1", "late result")), state);
});

test("parallel tool results land in their own entry by id, whatever order they finish in", () => {
  let state = fold([
    messageEnd([toolCallBlock("t1", "read", { path: "a.ts" }), toolCallBlock("t2", "read", { path: "b.ts" })]),
  ]);
  state = applySessionEvent(state, toolEnd("t2", "contents of b"));
  state = applySessionEvent(state, toolEnd("t1", "contents of a"));

  const [first, second] = state.entries;
  assert.equal(first.kind === "tool" ? first.result?.content : undefined, "contents of a");
  assert.equal(second.kind === "tool" ? second.result?.content : undefined, "contents of b");
  assert.deepEqual(state.entries.map((e) => e.seq), [0, 1]); // each update keeps its entry's seq
});

test("durationMs changes no eviction budget: entries, dropped and chars match the no-duration fold", () => {
  const run = (withDuration: boolean) => {
    let state = initialTranscriptState();
    for (let i = 0; i < 30; i += 1) {
      state = applySessionEvent(state, messageEnd([toolCallBlock(`t${i}`, "read", { path: `f${i}.ts` })]));
      state = applySessionEvent(state, withDuration ? toolEnd(`t${i}`, `r${i}`, false, 1234) : toolEnd(`t${i}`, `r${i}`));
    }
    return state;
  };

  const withDuration = run(true);
  const withoutDuration = run(false);
  assert.equal(withDuration.entries.length, withoutDuration.entries.length);
  assert.equal(withDuration.dropped, withoutDuration.dropped);
  assert.equal(withDuration.chars, withoutDuration.chars);
});

// --- budgets ---

test("the char budget is 512 000 and the 2000-entry cap is unchanged", () => {
  assert.equal(MAX_TRANSCRIPT_CHARS, 512_000);
  assert.equal(MAX_TRANSCRIPT_ENTRIES, 2000);

  // Exactly at the budget: nothing is evicted.
  const block = "c".repeat(64_000);
  let state = initialTranscriptState();
  for (let i = 0; i < 8; i += 1) state = applySessionEvent(state, messageEnd([textBlock(block)]));
  assert.equal(state.entries.length, 8);
  assert.equal(state.chars, MAX_TRANSCRIPT_CHARS);
  assert.equal(state.dropped, 0);

  // One more block overflows it: heads go until the total fits again.
  state = applySessionEvent(state, messageEnd([textBlock("x".repeat(1_000))]));
  assert.equal(state.entries.length, 8);
  assert.equal(state.dropped, 1);
  assert.equal(state.chars, 7 * 64_000 + 1_000);

  // The entry cap is still 2000 entries, unchanged by the bigger char budget.
  let many = initialTranscriptState();
  for (let i = 0; i < MAX_TRANSCRIPT_ENTRIES + 5; i += 1) {
    many = applySessionEvent(many, messageEnd([textBlock(`b${i}`)]));
  }
  assert.equal(many.entries.length, MAX_TRANSCRIPT_ENTRIES);
  assert.equal(many.dropped, 5);
});

test("an entry larger than the whole budget survives alone, with chars counting its real size", () => {
  let state = initialTranscriptState();
  for (let i = 0; i < 3; i += 1) state = applySessionEvent(state, messageEnd([textBlock(`block ${i}`)]));
  assert.equal(state.entries.length, 3);

  const huge = "x".repeat(MAX_TRANSCRIPT_CHARS + 1);
  state = applySessionEvent(state, messageEnd([textBlock(huge)]));

  assert.equal(state.entries.length, 1); // the newest entry survives whatever its size
  assert.equal(state.dropped, 3); // its three predecessors went
  assert.equal(state.chars, huge.length); // counted at its real size, above the budget
  const only = state.entries[0];
  assert.equal(only.kind === "text" && only.content.length, huge.length);
});

test("a tool result that overflows the budget evicts heads, keeps its seq and grows dropped", () => {
  // Just under the budget: 160 blocks of 3 000 chars, then the call itself.
  let state = initialTranscriptState();
  for (let i = 0; i < 160; i += 1) state = applySessionEvent(state, messageEnd([textBlock("y".repeat(3_000))]));
  state = applySessionEvent(state, messageEnd([toolCallBlock("t1", "bash", { command: "generate" })]));
  const callSeq = state.entries.at(-1)?.seq;
  assert.equal(state.dropped, 0);

  const result = "z".repeat(100_000); // the result alone pushes the total over the budget
  state = applySessionEvent(state, toolEnd("t1", result));

  const updated = state.entries.at(-1);
  assert.equal(updated?.kind, "tool");
  assert.equal(updated?.seq, callSeq); // the updated entry keeps its seq
  assert.equal(updated?.kind === "tool" ? updated.result?.content.length : undefined, 100_000);
  assert.ok(state.dropped > 0, "the added result evicts heads");
  assert.equal(state.chars, state.entries.reduce((n, e) => n + storedSize(e), 0)); // exact, real sizes
  assert.ok(state.chars <= MAX_TRANSCRIPT_CHARS);
});

// --- sink ---

test("createTranscriptSink: onSessionEvent folds events, snapshot reflects them", () => {
  const sink = createTranscriptSink();
  sink.onSessionEvent(messageEnd([textBlock("hi")]));
  const snap = sink.snapshot();
  assert.equal(snap.entries.length, 1);
  assert.equal(snap.currentText, "");
});

test("createTranscriptSink: snapshot is isolated from later mutations", () => {
  const sink = createTranscriptSink();
  sink.onSessionEvent(messageEnd([textBlock("hi")]));
  const snap = sink.snapshot();
  sink.onSessionEvent(messageEnd([textBlock("more")]));
  assert.equal(snap.entries.length, 1); // old snapshot untouched
  assert.equal(sink.snapshot().entries.length, 2);
});

test("createTranscriptSink: snapshot() is the same object until an event changes the state", () => {
  const sink = createTranscriptSink();
  sink.onSessionEvent(messageEnd([textBlock("hi")]));
  const first = sink.snapshot();
  assert.equal(sink.snapshot(), first);

  sink.onSessionEvent(asEvent({ type: "tool_execution_update", toolCallId: "t1", toolName: "read", args: {}, partialResult: "p" }));
  assert.equal(sink.snapshot(), first);

  sink.onSessionEvent(textDelta("hi"));
  assert.notEqual(sink.snapshot(), first);
});
