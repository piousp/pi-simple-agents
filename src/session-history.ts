/** Read-only pager over a persisted child session file (JSONL): the peek
 * window asks it for the entries older than the ones the in-memory transcript
 * still holds, so history survives the transcript's ring eviction.
 *
 * The file is replayed through the live reducer (applySessionEvent): each
 * persisted `message` line is turned back into the session event it came from
 * — an assistant message into `message_end`, a tool result into
 * `tool_execution_end` — so shape and order match the live source by
 * construction instead of by a second implementation.
 *
 * Degradations, by design:
 * - Quiescence: the file and the in-memory transcript are read at different
 *   instants. Entries appended between the two reads can be seen twice or not
 *   at all; the pager never re-reads the prefix it already covered.
 * - Tool durations are not persisted in the JSONL, so history entries carry no
 *   `durationMs` (the live transcript's do, when the host reports one).
 * - A page boundary can split a call from its result: the result then folds
 *   into nothing and its call renders unresolved. Both lines still exist in
 *   the file; only the page that holds both shows the pair as one unit.
 */

import { open, readdir, stat, type FileHandle } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  applySessionEvent,
  initialTranscriptState,
  type EntryDraft,
  type TranscriptEntry,
  type TranscriptState,
} from "./transcript.ts";

/** Bytes read per backwards step. */
export const HISTORY_BLOCK_BYTES = 65_536;

// What a UTF-8 decoder produces for a sequence cut in half; the block walk
// walks its start down while this is the edge character.
const REPLACEMENT = "\uFFFD";

/** The child session file a job's peek window can page, resolved from the path
 * the launch PREDICTED (src/subagent-session.ts) into the file the run actually
 * wrote. The default context persists `<childDir>/session.jsonl`, but a forked
 * or seeded child names its own file inside that same directory
 * (`<timestamp>_<sessionId>.jsonl`) — and neither exists yet at launch time, so
 * the directory is the accurate part of the prediction and its newest
 * `.jsonl` stands in. `undefined` means there is nothing to page (the run
 * never started, or wrote no session there); the peek window then degrades to
 * scrolling the in-memory transcript alone, with no error and no warning. */
export async function resolveSessionHistoryFile(expectedPath: string): Promise<string | undefined> {
  try {
    if ((await stat(expectedPath)).isFile()) return expectedPath;
  } catch {
    // Absent (or a directory standing where the file should be): fall through
    // to the run directory, the part of the prediction that always holds.
  }
  const dir = dirname(expectedPath);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return undefined;
  }
  let newest: { path: string; mtimeMs: number } | undefined;
  for (const name of names) {
    if (!name.endsWith(".jsonl")) continue;
    const path = join(dir, name);
    try {
      const info = await stat(path);
      if (!info.isFile()) continue;
      if (newest === undefined || info.mtimeMs > newest.mtimeMs) newest = { path, mtimeMs: info.mtimeMs };
    } catch {
      continue;
    }
  }
  return newest?.path;
}

export interface SessionHistoryIo {
  statSize(path: string): Promise<number | undefined>;
  readSlice(path: string, start: number, end: number): Promise<string | undefined>;
}

export interface HistoryPage {
  readonly entries: readonly EntryDraft[];
  readonly reachedStart: boolean;
}

export interface SessionHistory {
  /** The `count` entries immediately older than the `skipFromEnd` newest ones
   * of the file, oldest-first. `skipFromEnd` counts from the newest entry of
   * the file — the part the in-memory transcript covers — and later calls
   * continue at the cursor, so they page further towards the past. */
  page(skipFromEnd: number, count: number): Promise<HistoryPage | undefined>;
}

/** Byte-level reads over the session file. `undefined` means absent or
 * unreadable — the pager reports "no history" instead of throwing, since the
 * session file is optional state from its point of view. One handle per slice:
 * the pager owns no closeable resource between pages (YAGNI). */
const defaultIo: SessionHistoryIo = {
  async statSize(path) {
    try {
      return (await stat(path)).size;
    } catch {
      return undefined;
    }
  },
  async readSlice(path, start, end) {
    const length = Math.max(0, end - start);
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, "r");
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, start);
      return buffer.subarray(0, bytesRead).toString("utf8");
    } catch {
      return undefined;
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  },
};

// An entry before its seq is stamped; the returned pages are drafts and the
// view numbers them.
function toDraft(entry: TranscriptEntry): EntryDraft {
  if (entry.kind === "text") return { kind: "text", content: entry.content };
  if (entry.kind === "thinking") return { kind: "thinking", content: entry.content };
  return entry.result === undefined
    ? { kind: "tool", toolCallId: entry.toolCallId, label: entry.label }
    : { kind: "tool", toolCallId: entry.toolCallId, label: entry.label, result: entry.result };
}

// The session event a persisted line came from, or undefined for the lines a
// transcript never mirrors (header, user, system, compaction, custom, label,
// usage, model and thinking-level changes). Blank and malformed lines are
// skipped, the same tolerance pi's own loader shows.
function eventOfLine(line: string): AgentSessionEvent | undefined {
  const trimmed = line.trim();
  if (trimmed === "") return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object") return undefined;
  const record = parsed as { type?: unknown; message?: unknown };
  if (record.type !== "message") return undefined;
  const message = record.message as
    | { role?: unknown; content?: unknown; toolCallId?: unknown; isError?: unknown }
    | null
    | undefined;
  if (message === null || typeof message !== "object") return undefined;
  if (message.role === "assistant") {
    return { type: "message_end", message } as AgentSessionEvent;
  }
  if (message.role === "toolResult") {
    const toolCallId = message.toolCallId;
    if (typeof toolCallId !== "string" || toolCallId === "") return undefined;
    return {
      type: "tool_execution_end",
      toolCallId,
      // The persisted result is the message's own content list; the reducer's
      // toolResultText reads exactly that shape.
      result: { content: message.content },
      isError: message.isError === true,
    } as AgentSessionEvent;
  }
  return undefined;
}

// One ordered replay through the live reducer: the same fold the running
// session used, so entries come out in the same shape and order.
function replay(lines: readonly string[]): TranscriptState {
  let state = initialTranscriptState();
  for (const line of lines) {
    const event = eventOfLine(line);
    if (event !== undefined) state = applySessionEvent(state, event);
  }
  return state;
}

// Entries one line will produce, asked of the reducer itself (a tool result
// yields none — it folds into the call that asked for it) so the block walk
// never counts message blocks a second time.
function lineEntryCount(line: string): number {
  const event = eventOfLine(line);
  if (event === undefined) return 0;
  // A single event cannot evict: the ring keeps its last entry.
  return applySessionEvent(initialTranscriptState(), event).entries.length;
}

export function createFileSessionHistory(sessionFile: string, io: SessionHistoryIo = defaultIo): SessionHistory {
  // Cursor into the file, walking towards byte zero. `position` is the
  // absolute offset the next read ends at — the file prefix is immutable, so
  // lines appended by the live run never move it.
  let position: number | undefined;
  // Lines of the block being consumed, newest first.
  let queue: string[] = [];
  // The line cut by the LOW boundary of the last block: carried until the
  // next block towards byte zero joins its head to it.
  let pending = "";
  // Entries already produced but not yet returned, oldest-first.
  let carry: EntryDraft[] = [];
  // Entries passed over (skipped or returned): skipFromEnd is counted from the
  // newest entry of the file, so later pages continue at the cursor.
  let consumed = 0;
  let reachedStart = false;
  let exhausted = false;

  // The next line towards the start of the file, or undefined at the start of
  // the file (reachedStart) or when a read fails.
  async function nextOlderLine(): Promise<string | undefined> {
    while (queue.length === 0) {
      if (position === undefined) {
        const size = await io.statSize(sessionFile);
        if (size === undefined || size <= 0) return undefined;
        position = size;
      }
      if (position === 0) {
        // The one line left at the top of the file, if any.
        if (pending === "") {
          reachedStart = true;
          return undefined;
        }
        const first = pending;
        pending = "";
        reachedStart = true;
        return first;
      }
      const end = position;
      let start = Math.max(0, end - HISTORY_BLOCK_BYTES);
      let text = await io.readSlice(sessionFile, start, end);
      if (text === undefined) return undefined;
      // Never cut a character in half: a slice that begins inside a UTF-8
      // sequence decodes to a replacement character at its edge, so the start
      // walks down until the edge is a character boundary. At most three bytes
      // are walked (no UTF-8 sequence is longer), and a literal U+FFFD sitting
      // on the edge only costs one byte of extra lookback.
      while (start > 0 && text.startsWith(REPLACEMENT)) {
        start -= 1;
        const retry = await io.readSlice(sessionFile, start, end);
        if (retry === undefined) return undefined;
        text = retry;
      }
      // Inside a block the lines run oldest to newest; the cursor walks the
      // other way. The lowest line is cut at the block start, so it joins the
      // block below before it is parsed.
      const parts = (text + pending).split("\n");
      pending = parts.shift() ?? "";
      queue = parts.reverse();
      position = start;
    }
    return queue.shift();
  }

  return {
    async page(skipFromEnd, count) {
      if (count <= 0) return { entries: [], reachedStart };
      if (exhausted) return undefined;
      let skip = Math.max(0, skipFromEnd - consumed);
      // The page is built newest-first (the carry end first, then the block
      // walk) and reversed into the oldest-first order the view renders.
      const newestFirst: EntryDraft[] = [];

      // 1. Entries already read: the newest of them continue the stream.
      while (carry.length > 0 && (skip > 0 || newestFirst.length < count)) {
        const entry = carry.pop() as EntryDraft;
        if (skip > 0) {
          skip -= 1;
          consumed += 1;
          continue;
        }
        newestFirst.push(entry);
      }

      // 2. Older lines, newest first, until the page is full or the file ends.
      const missing = count - newestFirst.length;
      const lines: string[] = [];
      let available = 0;
      let straddle = 0;
      while (available < missing) {
        const line = await nextOlderLine();
        if (line === undefined) break;
        const produced = lineEntryCount(line);
        if (skip > 0) {
          // Entries the live buffer covers are passed over whole; the line
          // that straddles the boundary is replayed and trimmed below.
          if (produced <= skip) {
            skip -= produced;
            consumed += produced;
            continue;
          }
          straddle = skip;
          consumed += skip;
          skip = 0;
          lines.push(line);
          available += produced - straddle;
          continue;
        }
        lines.push(line);
        available += produced;
      }
      const surplus = Math.max(0, available - missing);

      // 3. One replay of the batch, in file order: the reducer is what decides
      // which blocks become entries and how a result folds into its call.
      const state = replay(lines.slice().reverse());
      const drafts = state.entries.map(toDraft);
      // The straddling line was replayed whole; its newest `straddle` entries
      // belong to the side the live buffer already covers.
      const end = Math.max(0, drafts.length - straddle);
      // The surplus sits at the old edge of the batch: it goes back into the
      // carry so the next page starts where this one stopped. Entries the
      // replay's own ring evicted are already gone.
      const surplusEnd = Math.max(0, Math.min(surplus, end) - state.dropped);
      if (surplusEnd > 0) carry = [...drafts.slice(0, surplusEnd), ...carry];
      const entries = [...drafts.slice(surplusEnd, end), ...newestFirst.reverse()];
      consumed += entries.length;

      if (entries.length === 0) {
        if (reachedStart) exhausted = true;
        // Nothing older is returnable: the file ended, or a read failed.
        return reachedStart ? { entries: [], reachedStart: true } : undefined;
      }
      if (reachedStart && carry.length === 0 && queue.length === 0) exhausted = true;
      return { entries, reachedStart };
    },
  };
}
