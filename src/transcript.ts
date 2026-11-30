import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { formatToolCall } from "./format-tool-call.ts";

/** Bounded in-memory transcript of a background job's live activity, fed by
 * the raw session events and rendered later by `/subagents peek`.
 * Structure mirrors src/progress.ts: exported types + pure reducers first,
 * the one factory (`createTranscriptSink`) last.
 *
 * v2 model: one entry mirrors one message BLOCK — text, thinking or the tool
 * call — so peek renders the agent's output instead of a preview log. The tool
 * result is folded back into the entry of its call (matched by toolCallId), so
 * a call and its outcome render as one unit and "running" is simply the
 * absence of a result. */

const MAX_TRANSCRIPT_ENTRIES = 2000;
/** One entry now carries a whole message block or a whole tool result instead
 * of a preview, so the budget is sized for real agent output. */
const MAX_TRANSCRIPT_CHARS = 512_000;

export { MAX_TRANSCRIPT_ENTRIES, MAX_TRANSCRIPT_CHARS };

export type TranscriptEntry =
  | { readonly kind: "text"; readonly seq: number; readonly content: string }
  | { readonly kind: "thinking"; readonly seq: number; readonly content: string }
  | {
      readonly kind: "tool";
      readonly seq: number;
      readonly toolCallId: string;
      readonly label: string;
      /** Absent while the call runs. */
      readonly result?: { readonly ok: boolean; readonly content: string; readonly durationMs?: number };
    };

export interface TranscriptState {
  /** Bounded ring: entries[0] is the oldest surviving entry (head-evicted). */
  readonly entries: readonly TranscriptEntry[];
  /** Accumulating text_delta run of the block being streamed, display only:
   * message_end replaces it with the message's own blocks. */
  readonly currentText: string;
  /** Same, for the thinking run. */
  readonly currentThinking: string;
  /** Count of entries evicted by the caps (never decremented). */
  readonly dropped: number;
  /** Running total of stored entry characters; keeps eviction O(evicted).
   * Accepted consequence of keeping the newest entry: it can exceed
   * char-count(MAX_TRANSCRIPT_CHARS) by that one entry's own stored size. */
  readonly chars: number;
}

export function initialTranscriptState(): TranscriptState {
  return { entries: [], currentText: "", currentThinking: "", dropped: 0, chars: 0 };
}

// The three message blocks the transcript mirrors; anything else (images,
// tool results carried as their own message) is not an entry.
type MessageBlock =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "thinking"; readonly thinking: string }
  | { readonly type: "toolCall"; readonly id: string; readonly name: string; readonly arguments: unknown };

// The blocks of one assistant message, in the order the model produced them:
// that order is the render order of the body. `message` stays `unknown`
// because the event's union (AgentMessage) also covers messages with no
// content list at all, such as a bash execution record.
function messageBlocks(message: unknown): MessageBlock[] {
  const content = (message as { content?: unknown } | null | undefined)?.content;
  if (!Array.isArray(content)) return [];
  const blocks: MessageBlock[] = [];
  for (const raw of content) {
    if (typeof raw !== "object" || raw === null) continue;
    const type = (raw as { type?: unknown }).type;
    if (type === "text" || type === "thinking" || type === "toolCall") blocks.push(raw as MessageBlock);
  }
  return blocks;
}

// Stored character count of an entry, used to keep `chars` accurate while
// evicting. Numeric fields (durationMs, ok) never enter the budget.
function storedChars(entry: TranscriptEntry): number {
  switch (entry.kind) {
    case "text":
    case "thinking":
      return entry.content.length;
    case "tool":
      return entry.label.length + (entry.result?.content.length ?? 0);
  }
}

// An entry before its seq is stamped: same shapes as TranscriptEntry minus
// `seq` (kept as an explicit union — `Omit` over the union would collapse it
// to the common keys and reject the per-variant fields).
export type EntryDraft =
  | { kind: "text"; content: string }
  | { kind: "thinking"; content: string }
  | {
      kind: "tool";
      toolCallId: string;
      label: string;
      result?: { ok: boolean; content: string; durationMs?: number };
    };

// Head-eviction under both budgets, shared by every path that changes the
// stored size (an append, and a tool result landing in its entry): the ring
// keeps entries[0] as the oldest survivor and `dropped` counting the rest.
//
// The last surviving entry is never evicted. The newest content is what the
// reader is watching — and, for a tool result, what the update just produced —
// so a single over-sized entry stays alone and `chars` may exceed
// MAX_TRANSCRIPT_CHARS by at most that one entry's own stored size.
function applyBudget(state: TranscriptState): TranscriptState {
  const { entries } = state;
  let k = 0;
  let chars = state.chars;
  while (entries.length - k > 1 && (entries.length - k > MAX_TRANSCRIPT_ENTRIES || chars > MAX_TRANSCRIPT_CHARS)) {
    chars -= storedChars(entries[k]);
    k += 1;
  }
  if (k === 0) return state;
  return { ...state, entries: entries.slice(k), chars, dropped: state.dropped + k };
}

// The single append point for every entry: assigns a per-transcript
// monotonic seq (dropped + length = entries pushed so far, so it stays
// monotonic across head evictions), then hands the new entry to applyBudget.
function pushEntry(state: TranscriptState, entry: EntryDraft): TranscriptState {
  const seq = state.dropped + state.entries.length;
  const added = { ...entry, seq } as TranscriptEntry;
  return applyBudget({ ...state, entries: [...state.entries, added], chars: state.chars + storedChars(added) });
}

// One assistant message: its blocks become entries in order, and the live
// runs are cleared — the blocks are the complete content, the deltas only fed
// the display tail while the message streamed.
function foldMessage(state: TranscriptState, message: unknown): TranscriptState {
  let next = state;
  for (const block of messageBlocks(message)) {
    if (block.type === "text") {
      if (block.text !== "") next = pushEntry(next, { kind: "text", content: block.text });
    } else if (block.type === "thinking") {
      // Redacted thinking carries no text: nothing to mirror.
      if (block.thinking !== "") next = pushEntry(next, { kind: "thinking", content: block.thinking });
    } else {
      next = pushEntry(next, { kind: "tool", toolCallId: block.id, label: formatToolCall(block.name, block.arguments) });
    }
  }
  if (next === state && state.currentText === "" && state.currentThinking === "") return state;
  return { ...next, currentText: "", currentThinking: "" };
}

// Text of one content block of a tool result: text blocks keep their text,
// images are marked, anything else contributes nothing.
function resultBlockText(raw: unknown): string {
  if (typeof raw !== "object" || raw === null) return "";
  const block = raw as { type?: unknown; text?: unknown };
  if (block.type === "image") return "[image]";
  return typeof block.text === "string" ? block.text : "";
}

/** Full text of a tool result, never truncated (the peek window decides what
 * to show): a string is the text itself; a block list — bare or under
 * `content` — joins its text blocks with a newline and marks images; anything
 * else falls back to its JSON, and a JSONification failure to an empty text. */
function toolResultText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  const blocks = Array.isArray(raw) ? raw : (raw as { content?: unknown } | null)?.content;
  if (Array.isArray(blocks)) {
    return blocks.map(resultBlockText).filter((text) => text !== "").join("\n");
  }
  try {
    return JSON.stringify(raw) ?? "";
  } catch {
    return "";
  }
}

// Folds a tool result into the entry of its call, matched by toolCallId: the
// LAST unresolved entry wins, so parallel calls of the same tool each keep
// their own outcome and a re-sent result updates nothing (identity). No match
// (unknown id, or the call already evicted by the ring) is identity too.
function foldToolResult(
  state: TranscriptState,
  event: { toolCallId: string; result: unknown; isError: boolean; durationMs?: number },
): TranscriptState {
  const entries = state.entries;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (entry.kind !== "tool" || entry.toolCallId !== event.toolCallId || entry.result !== undefined) continue;
    const content = toolResultText(event.result);
    // durationMs is optional on the event (hosts < 1.1.0 omit it): copied only
    // when present, so a 1.0.x result carries no such own property.
    const result = event.durationMs !== undefined
      ? { ok: !event.isError, content, durationMs: event.durationMs }
      : { ok: !event.isError, content };
    const updated: TranscriptEntry = { ...entry, result };
    // The added content goes through the same shared budget as an append: a
    // large result can evict heads, while the entry it lands in (the newest)
    // always survives and keeps its seq.
    return applyBudget({
      ...state,
      entries: [...entries.slice(0, i), updated, ...entries.slice(i + 1)],
      chars: state.chars + content.length,
    });
  }
  return state;
}

// Folds one raw session event. Identity-preserving by design (progress.ts
// precedent): every event the transcript does not mirror returns the SAME
// state object, so renderers keyed on reference changes never fire for it.
export function applySessionEvent(state: TranscriptState, event: AgentSessionEvent): TranscriptState {
  if (event.type === "message_update") {
    const a = event.assistantMessageEvent;
    if (a.type === "text_delta") return a.delta === "" ? state : { ...state, currentText: state.currentText + a.delta };
    if (a.type === "thinking_delta") {
      return a.delta === "" ? state : { ...state, currentThinking: state.currentThinking + a.delta };
    }
    // text_end / thinking_end close a block; the message_end block is what
    // the transcript carries, so they change nothing.
    return state;
  }
  if (event.type === "message_end") return foldMessage(state, event.message);
  if (event.type === "tool_execution_end") return foldToolResult(state, event);
  // tool_execution_start carries no new content: the call is already a block
  // of the message that requested it.
  return state;
}

// The one stateful seam: append-only fold with the mutable state held as a
// closure local (same "local mutability is fine" precedent as
// createProgressTracker in src/progress.ts). Settled jobs simply stop
// feeding it — no close/flush API (YAGNI).
export interface TranscriptSink {
  onSessionEvent(event: AgentSessionEvent): void;
  /** The live state itself (immutable): its reference identity is the
   * transcript's version — it changes exactly when a fold changes it. */
  snapshot(): TranscriptState;
}

export function createTranscriptSink(): TranscriptSink {
  let state: TranscriptState = initialTranscriptState();

  return {
    onSessionEvent(event) {
      state = applySessionEvent(state, event);
    },
    snapshot() {
      return state;
    },
  };
}
