import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileSessionHistory, HISTORY_BLOCK_BYTES, resolveSessionHistoryFile } from "../../src/session-history.ts";
import { createTranscriptSink, type EntryDraft, type TranscriptEntry } from "../../src/transcript.ts";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

// Fixtures are real pi session JSONL files written to a temp directory: the
// pager reads bytes, so an in-memory string map would hide exactly the cases
// this module exists for (block boundaries, multibyte cuts).
const STAMP = "2026-01-01T00:00:00.000Z";

const header = () => ({ type: "session", version: 3, id: "s-1", timestamp: STAMP, cwd: "/tmp/work" });

const userMessage = (id: string, text: string) => ({
  type: "message",
  id,
  parentId: null,
  timestamp: STAMP,
  message: { role: "user", content: text, timestamp: 1 },
});

const assistantMessage = (id: string, blocks: readonly unknown[]) => ({
  type: "message",
  id,
  parentId: null,
  timestamp: STAMP,
  message: {
    role: "assistant",
    content: blocks,
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude-sonnet-4-5",
    usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: { total: 0 } },
    stopReason: "stop",
    timestamp: 2,
  },
});

const toolResultMessage = (id: string, toolCallId: string, text: string, isError = false) => ({
  type: "message",
  id,
  parentId: null,
  timestamp: STAMP,
  message: { role: "toolResult", toolCallId, toolName: "bash", content: [{ type: "text", text }], isError, timestamp: 3 },
});

const textBlock = (text: string) => ({ type: "text", text });
const thinkingBlock = (thinking: string) => ({ type: "thinking", thinking });
const asEvent = (value: unknown): AgentSessionEvent => value as AgentSessionEvent;

// A live transcript entry as the history pager returns it: no seq (the view
// numbers entries) and no durationMs (a tool duration is not persisted in the
// JSONL, the one documented difference between the two sources).
const draftOf = (entry: TranscriptEntry): EntryDraft => {
  if (entry.kind === "text") return { kind: "text", content: entry.content };
  if (entry.kind === "thinking") return { kind: "thinking", content: entry.content };
  const result = entry.result;
  return result === undefined
    ? { kind: "tool", toolCallId: entry.toolCallId, label: entry.label }
    : { kind: "tool", toolCallId: entry.toolCallId, label: entry.label, result: { ok: result.ok, content: result.content } };
};
const toolCallBlock = (id: string, name: string, args: unknown) => ({ type: "toolCall", id, name, arguments: args });

function jsonl(lines: readonly unknown[]): string {
  return lines.map((line) => JSON.stringify(line)).join("\n") + "\n";
}

// One temp directory per case, removed in finally: the pager keeps no handles,
// but a failing assertion must not leave the tree behind.
async function withSessionFile<T>(content: string, run: (sessionFile: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "session-history-"));
  try {
    const sessionFile = join(dir, "session.jsonl");
    await writeFile(sessionFile, content, "utf8");
    return await run(sessionFile);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// T37
test("sessionHistoryReportsNoHistoryForAnUnreadableSession", async () => {
  const dir = await mkdtemp(join(tmpdir(), "session-history-"));
  try {
    // Absent file: the run never persisted one.
    assert.equal(await createFileSessionHistory(join(dir, "missing.jsonl")).page(0, 10), undefined);
    // Empty file: zero bytes is not a session.
    const empty = join(dir, "empty.jsonl");
    await writeFile(empty, "", "utf8");
    assert.equal(await createFileSessionHistory(empty).page(0, 10), undefined);
    // Unreadable: a directory standing where the session file used to be.
    const directory = join(dir, "not-a-file");
    await mkdir(directory);
    assert.equal(await createFileSessionHistory(directory).page(0, 10), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// T34
test("sessionHistoryPagesOlderEntriesOldestFirst", async () => {
  const content = jsonl([
    header(),
    userMessage("m1", "lista el directorio"),
    assistantMessage("m2", [textBlock("Voy a listar el directorio."), toolCallBlock("call_1", "bash", { command: "ls -la" })]),
    toolResultMessage("m3", "call_1", "total 0"),
    assistantMessage("m4", [textBlock("El directorio esta vacio.")]),
  ]);

  await withSessionFile(content, async (sessionFile) => {
    const page = await createFileSessionHistory(sessionFile).page(0, 10);
    assert.equal(page?.reachedStart, true);
    // Oldest-first, one entry per message block, the tool result folded into
    // its call and no durationMs (the JSONL carries no tool duration).
    assert.deepEqual(page?.entries, [
      { kind: "text", content: "Voy a listar el directorio." },
      { kind: "tool", toolCallId: "call_1", label: "$ ls -la", result: { ok: true, content: "total 0" } },
      { kind: "text", content: "El directorio esta vacio." },
    ]);
  });
});

// T35
test("sessionHistorySkipsTheEntriesTheLiveBufferAlreadyCovers", async () => {
  const content = jsonl([
    header(),
    userMessage("m1", "una tarea cualquiera"),
    assistantMessage("m2", [textBlock("primera")]),
    assistantMessage("m3", [textBlock("segunda")]),
    assistantMessage("m4", [textBlock("tercera")]),
  ]);

  await withSessionFile(content, async (sessionFile) => {
    const all = await createFileSessionHistory(sessionFile).page(0, 10);
    assert.deepEqual(all?.entries, [
      { kind: "text", content: "primera" },
      { kind: "text", content: "segunda" },
      { kind: "text", content: "tercera" },
    ]);
    // The two newest entries are the ones the in-memory transcript still
    // holds: the page starts right before them.
    const older = await createFileSessionHistory(sessionFile).page(2, 10);
    assert.deepEqual(older?.entries, [{ kind: "text", content: "primera" }]);
  });
});

// T38
test("sessionHistoryReachesTheStartOfTheSessionOnTheLastPage", async () => {
  const content = jsonl([
    header(),
    userMessage("m1", "una tarea cualquiera"),
    assistantMessage("m2", [textBlock("e1")]),
    assistantMessage("m3", [textBlock("e2")]),
    assistantMessage("m4", [textBlock("e3")]),
    assistantMessage("m5", [textBlock("e4")]),
    assistantMessage("m6", [textBlock("e5")]),
  ]);

  await withSessionFile(content, async (sessionFile) => {
    const history = createFileSessionHistory(sessionFile);
    assert.deepEqual(await history.page(0, 2), {
      entries: [{ kind: "text", content: "e4" }, { kind: "text", content: "e5" }],
      reachedStart: false,
    });
    // The cursor continues where the previous page stopped.
    assert.deepEqual(await history.page(0, 2), {
      entries: [{ kind: "text", content: "e2" }, { kind: "text", content: "e3" }],
      reachedStart: false,
    });
    // The last page returns what is left and reports the start of the file.
    assert.deepEqual(await history.page(0, 2), {
      entries: [{ kind: "text", content: "e1" }],
      reachedStart: true,
    });
    // Nothing older remains.
    assert.equal(await history.page(0, 2), undefined);
  });
});

// T39
test("sessionHistoryParsesALineLongerThanItsReadBlock", async () => {
  // One assistant message whose serialized line is bigger than a read block:
  // the line is cut by the block boundary and must still be one message.
  const longText = "x".repeat(HISTORY_BLOCK_BYTES + 1_000);
  const content = jsonl([
    header(),
    userMessage("m1", "una tarea cualquiera"),
    assistantMessage("m2", [textBlock("antes")]),
    assistantMessage("m3", [textBlock(longText)]),
    assistantMessage("m4", [textBlock("despues")]),
  ]);

  await withSessionFile(content, async (sessionFile) => {
    const page = await createFileSessionHistory(sessionFile).page(0, 10);
    assert.equal(page?.reachedStart, true);
    assert.deepEqual(page?.entries, [
      { kind: "text", content: "antes" },
      { kind: "text", content: longText },
      { kind: "text", content: "despues" },
    ]);
  });
});

// T40
const EMOJI = "\u{1F600}";

test("sessionHistoryKeepsMultibyteCharactersCutAtABlockBoundary", async () => {
  const sessionText = (pad: number) =>
    jsonl([
      header(),
      userMessage("m1", "una tarea cualquiera"),
      assistantMessage("m2", [textBlock("antes")]),
      assistantMessage("m3", [textBlock(`${EMOJI}${"y".repeat(pad)}`)]),
      assistantMessage("m9", [textBlock("final")]),
    ]);
  const emojiOffset = (pad: number) => {
    const text = sessionText(pad);
    return Buffer.byteLength(text.slice(0, text.indexOf(EMOJI)), "utf8");
  };
  // Pad AFTER the emoji so the read block starts on the emoji's third byte: the
  // cut is what a byte-oriented reader has to survive.
  const pad = HISTORY_BLOCK_BYTES + 2 - (Buffer.byteLength(sessionText(0), "utf8") - emojiOffset(0));
  const content = sessionText(pad);
  assert.equal(emojiOffset(pad), Buffer.byteLength(content, "utf8") - HISTORY_BLOCK_BYTES - 2);

  await withSessionFile(content, async (sessionFile) => {
    const page = await createFileSessionHistory(sessionFile).page(0, 10);
    assert.deepEqual(page?.entries, [
      { kind: "text", content: "antes" },
      { kind: "text", content: `${EMOJI}${"y".repeat(pad)}` },
      { kind: "text", content: "final" },
    ]);
  });
});

// T42
test("sessionHistoryAttachesAToolResultToItsCall", async () => {
  const content = jsonl([
    header(),
    userMessage("m1", "lee el archivo"),
    assistantMessage("m2", [toolCallBlock("call_7", "read", { path: "src/a.ts" })]),
    toolResultMessage("m3", "call_7", "linea leida"),
    assistantMessage("m4", [toolCallBlock("call_8", "bash", { command: "false" })]),
    toolResultMessage("m5", "call_8", "fallo", true),
  ]);

  await withSessionFile(content, async (sessionFile) => {
    const page = await createFileSessionHistory(sessionFile).page(0, 10);
    assert.deepEqual(page?.entries, [
      { kind: "tool", toolCallId: "call_7", label: "read src/a.ts", result: { ok: true, content: "linea leida" } },
      { kind: "tool", toolCallId: "call_8", label: "$ false", result: { ok: false, content: "fallo" } },
    ]);
  });
});

// T41
test("sessionHistoryIgnoresLinesThatAreNotAssistantOrToolResult", async () => {
  const content = jsonl([
    header(),
    { type: "model_change", id: "x1", parentId: null, timestamp: STAMP, provider: "anthropic", modelId: "claude-sonnet-4-5" },
    userMessage("m1", "una tarea cualquiera"),
    {
      type: "message",
      id: "m2",
      parentId: null,
      timestamp: STAMP,
      message: { role: "system", content: "", sections: { preamble: "reglas" }, timestamp: 1 },
    },
    { type: "compaction", id: "m3", parentId: null, timestamp: STAMP, summary: "resumen", firstKeptEntryId: "m3", tokensBefore: 10 },
    { type: "custom", id: "m4", parentId: null, timestamp: STAMP, customType: "mi-extension", data: { count: 1 } },
    { type: "custom_message", id: "m5", parentId: null, timestamp: STAMP, customType: "mi-extension", content: "inyectado", display: true },
    assistantMessage("m6", [textBlock("unica entrada")]),
    { type: "label", id: "m7", parentId: null, timestamp: STAMP, targetId: "m6", label: "checkpoint" },
    { type: "usage", id: "m8", parentId: null, timestamp: STAMP, kind: "cache_warm", usage: { input: 0, output: 0 } },
  ]);

  await withSessionFile(content, async (sessionFile) => {
    // Only the assistant message reaches the transcript; the header, the user,
    // system and compaction records, the extension state and the bookkeeping
    // entries produce nothing.
    assert.deepEqual(await createFileSessionHistory(sessionFile).page(0, 10), {
      entries: [{ kind: "text", content: "unica entrada" }],
      reachedStart: true,
    });
  });
});

// T36
test("sessionHistoryMatchesTheLiveTranscriptForTheSameSession", async () => {
  const blocks = [thinkingBlock("pienso"), textBlock("mirando"), toolCallBlock("c1", "bash", { command: "ls" })];
  const content = jsonl([
    header(),
    userMessage("m1", "lista el directorio"),
    assistantMessage("m2", blocks),
    toolResultMessage("m3", "c1", "a.txt"),
    assistantMessage("m4", [textBlock("listo")]),
  ]);
  // The same run as the live sink saw it: the streaming deltas, the two closed
  // messages and the tool result, whose duration the file does not keep.
  const live: AgentSessionEvent[] = [
    asEvent({ type: "message_update", message: {}, assistantMessageEvent: { type: "thinking_delta", delta: "pienso" } }),
    asEvent({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "mirando" } }),
    asEvent({ type: "message_end", message: { content: blocks } }),
    asEvent({
      type: "tool_execution_end",
      toolCallId: "c1",
      toolName: "bash",
      result: { content: [{ type: "text", text: "a.txt" }] },
      isError: false,
      durationMs: 42,
    }),
    asEvent({ type: "message_end", message: { content: [textBlock("listo")] } }),
  ];
  const sink = createTranscriptSink();
  for (const event of live) sink.onSessionEvent(event);

  await withSessionFile(content, async (sessionFile) => {
    const history = createFileSessionHistory(sessionFile);
    // Pages walk towards the past, so each one is PREPENDED to the sequence.
    const entries: EntryDraft[] = [];
    for (;;) {
      const page = await history.page(0, 2);
      if (page === undefined) break;
      entries.unshift(...page.entries);
    }
    assert.deepEqual(entries, sink.snapshot().entries.map(draftOf));
  });
});

// T53a
test("sessionHistoryResolvesTheFileARunActuallyWrote", async () => {
  const dir = await mkdtemp(join(tmpdir(), "session-history-"));
  try {
    // The expected path (the shape the launch predicted) exists: it wins, even
    // though the directory also holds a NEWER *.jsonl — a forked child's own
    // name is only the fallback.
    const runDir = join(dir, "parent", "call-1", "run-0");
    await mkdir(runDir, { recursive: true });
    const expected = join(runDir, "session.jsonl");
    await writeFile(expected, jsonl([header(), assistantMessage("m1", [textBlock("uno")])]), "utf8");
    const forked = join(runDir, "2026-01-02T00-00-00-000Z_s-2.jsonl");
    await writeFile(forked, jsonl([header(), assistantMessage("m2", [textBlock("dos")])]), "utf8");
    await utimes(expected, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    await utimes(forked, new Date("2026-01-02T00:00:00Z"), new Date("2026-01-02T00:00:00Z"));
    assert.equal(await resolveSessionHistoryFile(expected), expected);

    // The expected path is absent (a seeded/forked child named its own file in
    // that same directory): the newest *.jsonl of the run directory stands in.
    const forkedRunDir = join(dir, "parent", "call-2", "run-0");
    await mkdir(forkedRunDir, { recursive: true });
    const older = join(forkedRunDir, "2026-01-01T00-00-00-000Z_s-3.jsonl");
    const newer = join(forkedRunDir, "2026-01-03T00-00-00-000Z_s-4.jsonl");
    await writeFile(older, jsonl([header()]), "utf8");
    await writeFile(newer, jsonl([header()]), "utf8");
    await utimes(older, new Date("2026-01-01T00:00:00Z"), new Date("2026-01-01T00:00:00Z"));
    await utimes(newer, new Date("2026-01-03T00:00:00Z"), new Date("2026-01-03T00:00:00Z"));
    // A non-JSONL file never counts, however new it is.
    const decoy = join(forkedRunDir, "notes.txt");
    await writeFile(decoy, "no es una sesion", "utf8");
    await utimes(decoy, new Date("2026-01-04T00:00:00Z"), new Date("2026-01-04T00:00:00Z"));
    assert.equal(await resolveSessionHistoryFile(join(forkedRunDir, "session.jsonl")), newer);

    // No run directory at all (the run never started): no history to page.
    assert.equal(await resolveSessionHistoryFile(join(dir, "missing-run", "run-0", "session.jsonl")), undefined);

    // The run directory exists but holds no *.jsonl: same degradation.
    const emptyRunDir = join(dir, "parent", "call-3", "run-0");
    await mkdir(emptyRunDir, { recursive: true });
    assert.equal(await resolveSessionHistoryFile(join(emptyRunDir, "session.jsonl")), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
