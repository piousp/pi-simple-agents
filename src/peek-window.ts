import {
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
  type OverlayOptions,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { isActive, isSettled, type JobSnapshot, type JobState } from "./background-jobs.ts";
import { buildFinishedTaskLine, formatElapsed, formatToolDuration, WAITING_FOR_ANSWER } from "./job-view.ts";
import { firstLine } from "./text-utils.ts";
import type { HistoryPage, SessionHistory } from "./session-history.ts";
import type { TranscriptEntry, TranscriptState } from "./transcript.ts";
import { formatRunUsage } from "./usage.ts";
import { toErrorMessage, WARN_PREFIX } from "./warn.ts";

/** Fullscreen live window for `/subagents peek`: renders a job's transcript
 * (src/transcript.ts state) as a bounded tail of activity lines. Structure
 * mirrors src/job-widget.ts: pure render helper first, then the component and
 * the manager controller, all themed through structural subsets (no concrete
 * pi-tui theme classes in the exported types). */

/** Columns an expanded tool result is indented under its call line. */
const RESULT_INDENT = 2;
const RESULT_INDENT_TEXT = " ".repeat(RESULT_INDENT);
/** The body (everything between header and footer) is tail-sliced to this. */
const BODY_LINES = 24;
/** Entries asked of the session-history pager per page: a screenful at least,
 * so one page always fills the window that asked for it. */
const HISTORY_PAGE_ENTRIES = 25;
/** Live-window pulse: re-render cadence while the target job is active. */
const PULSE_MS = 250;

export interface PeekTheme {
  fg(color: "accent" | "dim" | "success" | "error" | "warning" | "muted", text: string): string;
}

export interface PeekKeybindings {
  matches(data: string, action: string): boolean;
}

/** Render preferences the peek window follows: thinking visibility and
 * tool-result expansion. Both optional; absent/false keeps the default
 * behaviour (thinking rendered whole, tool results expanded).
 * Tool-result expansion is read fresh on every render; thinking visibility
 * only seeds the window at mount, because the window owns a Ctrl+T toggle of
 * its own (see PeekOverlayComponent.thinkingHidden). */
export interface PeekRenderPrefs {
  hideThinking?: boolean;
  toolsExpanded?: boolean;
}

export interface PeekTui {
  requestRender(): void;
}

function statusColor(status: JobState["status"]): "accent" | "success" | "error" {
  if (status === "completed") return "success";
  if (status === "failed" || status === "errored" || status === "cancelled") return "error";
  return "accent"; // running / cancelling
}

// Header: "<id> <agent> <status> · <elapsed>[ · waiting for answer][ · <usage>]".
// Usage comes from the live progress snapshot, so a running job shows tokens
// spent so far. The model ref is NOT a header segment: it gets its own line
// right below (see modelLine in src/job-view.ts), so a narrow terminal never
// trades the status/elapsed/usage columns away for it.
export function buildHeader(job: JobSnapshot, now: number, theme: PeekTheme): string {
  // Settled jobs freeze the elapsed clock at settle time (the same rule
  // buildJobListEntry applies in src/job-view.ts): re-opening one no longer
  // recomputes elapsed from `now`.
  const elapsedUntil = isSettled(job.state) ? job.state.settledAt : now;
  const parts = [
    job.id,
    theme.fg("accent", job.task.agent),
    theme.fg(statusColor(job.state.status), job.state.status),
    `\u00b7 ${formatElapsed(elapsedUntil - job.startedAt)}`,
  ];
  if ((job.callback?.pending?.length ?? 0) > 0) parts.push(`\u00b7 ${WAITING_FOR_ANSWER}`);
  if (job.progress.usage) parts.push(`\u00b7 ${theme.fg("dim", formatRunUsage(job.progress.usage))}`);
  return parts.join(" ");
}

// Footer: one short dim line. The scroll hint joins only once the body outgrows
// the window (the frame's width guard truncates the line if it ever got too
// long). The thinking toggle is always advertised: Ctrl+T works whatever the
// body holds. One mode only, so there is no window-size hint either.
function buildFooter(theme: PeekTheme, scrollable = false): string {
  const base = " Esc/q close";
  const scroll = scrollable ? " \u00b7 \u2191/\u2193 scroll" : "";
  return theme.fg("dim", `${base}${scroll} \u00b7 Ctrl+T thinking`);
}

// Wraps one display line to the viewport width. Returns [] for empty content
// (wrapTextWithAnsi("") is [""], a blank line nothing needs).
function wrapLines(text: string, width: number): string[] {
  if (!text) return [];
  const lines = wrapTextWithAnsi(text, width);
  // A trailing newline would yield a phantom blank line; dropping it makes a
  // segment cut after "\n" wrap exactly like the uncut text.
  if (text.endsWith("\n") && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

const UNCACHED_WRAP: Pick<EntryWrapCache, "lines"> = { lines: (_seq, content, width) => wrapLines(content, width) };

// A tool entry renders as its call line plus, once it has an outcome, its
// result: only the entry's own fields are read here.
type ToolEntry = Extract<TranscriptEntry, { kind: "tool" }>;

// One thinking block, in the two forms the window knows: hidden is a single
// dim marker line with the block's first line (enough to know it reasoned),
// shown is the whole block, dim, with no line cap — the body's own tail slice
// is what bounds the frame. `seq` is present for transcript entries (their
// wrap is cacheable) and absent for the live run.
function thinkingLines(
  content: string,
  seq: number | undefined,
  width: number,
  theme: PeekTheme,
  hidden: boolean,
  wrap: Pick<EntryWrapCache, "lines">,
): string[] {
  if (hidden) return [theme.fg("dim", `\u2026 ${firstLine(content)}`)];
  const lines = seq === undefined ? wrapLines(content, width) : wrap.lines(seq, content, width);
  return lines.map((line) => theme.fg("dim", line));
}

// One tool entry: the call line — with its duration once the result carries
// one — followed by the result itself, whole and indented when tool output is
// expanded, or a single dim line counting the hidden lines when it is not.
// The result is dim on success and in the error color on failure, so a failed
// call stands out in a long body.
function toolLines(
  entry: ToolEntry,
  width: number,
  theme: PeekTheme,
  collapsed: boolean,
  wrap: Pick<EntryWrapCache, "lines">,
): string[] {
  const result = entry.result;
  const duration = result?.durationMs === undefined ? "" : ` \u00b7 ${formatToolDuration(result.durationMs)}`;
  const lines = [`\u25b8 ${entry.label}${duration}`];
  if (!result) return lines; // still running: no outcome to show
  const contentLines = wrap.lines(entry.seq, result.content, Math.max(1, width - RESULT_INDENT));
  if (collapsed) {
    lines.push(theme.fg("dim", `\u25aa result (${contentLines.length} lines)`));
    return lines;
  }
  const color = result.ok ? "dim" : "error";
  for (const line of contentLines) lines.push(theme.fg(color, `${RESULT_INDENT_TEXT}${line}`));
  return lines;
}

export interface EntryWrapCache {
  lines(seq: number, content: string, width: number): readonly string[];
  prune(firstSeq: number): void;
  clear(): void;
  size(): number;
}

// Wrap results of immutable transcript entries, keyed by seq. Each entry is
// wrapped at the one width it renders at — the body width for text and
// thinking blocks, its indented width for an expanded tool result — so a seq
// holds a single wrap and a width change re-wraps it on the next render.
// Returned arrays are shared: callers must not mutate them. Theme and prefs
// invalidate the wrap cache only through invalidate().
export function createEntryWrapCache(): EntryWrapCache {
  const byseq = new Map<number, { content: string; width: number; lines: readonly string[] }>();
  return {
    lines(seq, content, width) {
      const hit = byseq.get(seq);
      if (hit && hit.content === content && hit.width === width) return hit.lines;
      const lines = wrapLines(content, width);
      byseq.set(seq, { content, width, lines });
      return lines;
    },
    prune(firstSeq) {
      for (const seq of byseq.keys()) if (seq < firstSeq) byseq.delete(seq);
    },
    clear() {
      byseq.clear();
    },
    size: () => byseq.size,
  };
}

// One entry as its body lines, whatever its kind: a text or thinking block
// renders whole, a tool entry renders as its call plus whatever outcome it
// already has. Shared by the history and the in-memory entries, which render
// the same way — history entries only bring their own (lower) seq.
function entryLines(
  entry: TranscriptEntry,
  width: number,
  theme: PeekTheme,
  hideThinking: boolean,
  collapseTools: boolean,
  wrap: Pick<EntryWrapCache, "lines">,
): string[] {
  if (entry.kind === "text") return wrap.lines(entry.seq, entry.content, width) as string[];
  if (entry.kind === "thinking") return thinkingLines(entry.content, entry.seq, width, theme, hideThinking, wrap);
  return toolLines(entry, width, theme, collapseTools, wrap);
}

// Entries the view knows exist but has not loaded. While history is not paged
// that is the ring's own dropped count; with pages loaded it is whatever the
// oldest loaded page does not cover — and nothing at all once the file's start
// is reached, whatever the ring counted, because no older entry exists.
function elidedEntries(
  transcript: TranscriptState | undefined,
  history: readonly TranscriptEntry[],
  reachedStart: boolean,
): number {
  if (reachedStart) return 0;
  if (history.length === 0) return transcript?.dropped ?? 0;
  const watermark = transcript?.entries[0]?.seq ?? 0;
  return Math.max(0, watermark - history.length);
}

// Builds the FULL body line list (no tail slice, no elision line): one block
// of lines per transcript entry, in entry order, then the live streaming
// tails (only while the state is live), plus how many entries the transcript's
// ring buffer already dropped. Prefs gates: hideThinking renders a thinking
// block as its one-line marker; toolsExpanded === false renders a tool result
// as its counted line, keeping the call line either way. The settled final
// result line is appended AFTER the scroll slice (see buildPeekLines) so it
// never scrolls off.
function buildFullBody(
  job: JobSnapshot,
  transcript: TranscriptState | undefined,
  theme: PeekTheme,
  width: number,
  prefs: PeekRenderPrefs | undefined,
  wrap: Pick<EntryWrapCache, "lines">,
  history: readonly TranscriptEntry[] = [],
  historyReachedStart = false,
): { body: string[]; dropped: number } {
  const settled = !isActive(job.state);
  const hideThinking = prefs?.hideThinking === true;
  const collapseTools = prefs?.toolsExpanded === false;
  const hasContent = history.length > 0 ||
    (transcript !== undefined &&
      (transcript.entries.length > 0 || transcript.currentText !== "" || transcript.currentThinking !== ""));

  if (!hasContent) {
    // Never blank: the task's first line stands in until anything streams.
    const dropped = transcript?.dropped ?? 0;
    return { body: [theme.fg("dim", firstLine(job.task.task))], dropped };
  }

  // Loaded history first (it is older than everything memory holds), then the
  // in-memory entries in their own order.
  const body: string[] = [];
  for (const e of history) body.push(...entryLines(e, width, theme, hideThinking, collapseTools, wrap));
  for (const e of transcript?.entries ?? []) {
    body.push(...entryLines(e, width, theme, hideThinking, collapseTools, wrap));
  }

  // Live streaming tails ("en vivo") — only while the job is still going, and
  // after the settled entries, because the block they belong to has not
  // closed yet. The thinking tail follows the same hidden/shown gate.
  if (!settled && transcript !== undefined) {
    if (transcript.currentThinking !== "") {
      body.push(...thinkingLines(transcript.currentThinking, undefined, width, theme, hideThinking, wrap));
    }
    if (transcript.currentText !== "") body.push(...wrapLines(transcript.currentText, width));
  }

  return { body, dropped: elidedEntries(transcript, history, historyReachedStart) };
}

/** Draws the complete peek window frame: 1-cell box borders with a title
 * set into the top border, one cell of horizontal padding so content never
 * touches the side borders, and per-line pad/truncate at the inner width.
 * `truncateToWidth`'s pad option measures visible width, so themed lines pad
 * correctly despite their escape sequences. */
function withFrame(contentLines: readonly string[], title: string, theme: PeekTheme, width: number): string[] {
  const outer = Math.max(4, width); // corners + at least one interior cell
  const inner = outer - 4; // border + 1 padding cell per side
  const titleSlot = Math.max(0, outer - 6); // corners, border dashes, spaces
  const bordered = theme.fg("accent", truncateToWidth(title, titleSlot));
  // Dashes fill from the STYLED title's visible width: ANSI (real renderer) is
  // zero-width while the test theme's tags are visible — both must fit.
  const topDashes = Math.max(0, outer - 6 - visibleWidth(bordered));
  const frame: string[] = [
    `\u250c\u2500 ${bordered} ${"\u2500".repeat(topDashes)}\u2510`,
    ...contentLines.map((line) => `\u2502 ${truncateToWidth(line, inner, "\u2026", true)} \u2502`),
    `\u2514${"\u2500".repeat(outer - 2)}\u2518`,
  ];
  return frame.map((line) => truncateToWidth(line, outer));
}

// Pure line builder for one peek frame: title row, header, the job's model line
// when it recorded one, body, footer inside a 1-cell box border frame with
// horizontal padding. `prefs` optionally gates thinking/tool-result rendering;
// `scroll`, when present, slices the body `offset` lines up from its bottom
// (0 = follow the live tail, byte-identical to the no-scroll path).
export function buildPeekLines(
  job: JobSnapshot,
  transcript: TranscriptState | undefined,
  now: number,
  theme: PeekTheme,
  width: number,
  prefs?: PeekRenderPrefs,
  scroll?: { offset: number },
): string[] {
  const inner = Math.max(1, Math.max(4, width) - 4);
  const { body: fullBody, dropped } = buildFullBody(job, transcript, theme, inner, prefs, UNCACHED_WRAP);
  return assemblePeekFrame(job, fullBody, dropped, now, theme, width, scroll?.offset);
}

// Everything after the full body: scroll slice, elision line, settled result,
// header/footer and the frame. `offset` undefined = the plain tail slice.
// Never mutates `fullBody` (a cached/shared array may be passed in).
function assemblePeekFrame(
  job: JobSnapshot,
  fullBody: readonly string[],
  dropped: number,
  now: number,
  theme: PeekTheme,
  width: number,
  offset: number | undefined,
): string[] {
  const cap = scrollCapOf(fullBody);

  // Scrolled mode slices the full body `offset` lines up from the bottom;
  // follow mode keeps the plain tail slice — the two coincide at offset 0.
  // Either way the shown window is at most BODY_LINES lines, and everything
  // above it joins the transcript's own dropped entries in the elision count.
  let elided = dropped;
  let body: string[];
  if (offset !== undefined) {
    const off = Math.max(0, offset);
    const start = Math.max(0, fullBody.length - BODY_LINES - off);
    elided += start;
    body = fullBody.slice(start, Math.max(0, fullBody.length - off));
  } else if (fullBody.length > BODY_LINES) {
    elided += fullBody.length - BODY_LINES;
    body = fullBody.slice(-BODY_LINES);
  } else {
    body = fullBody.slice();
  }
  if (elided > 0) body.unshift(theme.fg("dim", `\u2026 (+${elided} earlier)`));

  // Settled jobs append their final outcome right after the body — outside
  // the scroll window, so it stays visible while scrolled.
  if (isSettled(job.state)) {
    const state = job.state;
    body.push(state.status === "errored" ? `  ${state.error}` : buildFinishedTaskLine(state.result, theme));
  }

  const content = [
    buildHeader(job, now, theme),
    // The model ref sits on its own dim line between header and body: the ref
    // is long, and the header's columns must survive a narrow terminal. Omitted
    // entirely (no blank line) when the job recorded no model.
    ...(job.task.model ? [theme.fg("dim", job.task.model)] : []),
    ...body,
    buildFooter(theme, cap > 0),
  ];
  return withFrame(content, `peek \u00b7 ${job.id} \u00b7 ${job.task.agent}`, theme, width);
}

function scrollCapOf(body: readonly string[]): number {
  return Math.max(0, body.length - BODY_LINES);
}

/** Result delivered to the manager through ctx.ui.custom's `done`:
 * `undefined` closes the window — closing is the only outcome, since the
 * window has a single mode. */
export type PeekDone = (result: undefined) => void;

/** What the host hands a PeekOverlayComponent: live accessors for the job
 * snapshot and transcript, the injected scheduler for the pulse timer, and the
 * render prefs. The initial scroll offset and the scroll callback are this
 * component's own observation seams: the manager supplies neither any more
 * (there is no mode switch that would have to survive a rebuild), so
 * production always opens at offset 0, following the tail, and the offset
 * lives only inside the open instance. */
export interface PeekOverlayDeps {
  getJob: () => JobSnapshot | undefined;
  getTranscript: () => TranscriptState | undefined;
  now: () => number;
  schedule: (fn: () => void, ms: number) => unknown;
  cancel: (handle: unknown) => void;
  /** Render prefs: tool expansion is read on every render, thinking
   * visibility only once, as the window's initial seed. */
  getPrefs?: () => PeekRenderPrefs | undefined;
  /** Initial scroll offset: full-body lines up from the bottom (0 follows). */
  scrollOffset?: number;
  /** Notified after every keyboard/wheel scroll with the new offset. */
  onScroll?: (offset: number) => void;
  /** Notified on the app.tools.expand key: the manager routes it to the
   * main view's tool-expansion toggle (optional like onScroll, so test
   * fakes keep compiling without it). */
  onToggleTools?: () => void;
  /** Older history of the same run (src/session-history.ts), when the job's
   * child session persists. Absent = memory-only scrolling, the unchanged
   * behaviour: the window pages towards the past only once the scroll reaches
   * the top of what the in-memory transcript still holds. */
  history?: SessionHistory;
}

interface FrameKey {
  id: string;
  state: JobState;
  usage: JobSnapshot["progress"]["usage"];
  transcript: TranscriptState | undefined;
  /** Loaded history: its length and whether it reached the start of the file
   * are the frame's own version — a page can change what the frame draws
   * without touching the transcript or the scroll offset. */
  history: number;
  historyReachedStart: boolean;
  hideThinking: boolean;
  toolsExpanded: boolean | undefined;
  scrollOffset: number;
  bucket: number | "settled";
  theme: PeekTheme;
}

function sameKey(a: FrameKey, b: FrameKey): boolean {
  return a.id === b.id && a.state === b.state && a.usage === b.usage && a.transcript === b.transcript &&
    a.history === b.history && a.historyReachedStart === b.historyReachedStart &&
    a.hideThinking === b.hideThinking && a.toolsExpanded === b.toolsExpanded &&
    a.scrollOffset === b.scrollOffset && a.bucket === b.bucket && a.theme === b.theme;
}

/** One overlay instance per open (one-interaction-per-instance rule): it owns
 * the pulse timer and resolves `done` exactly once from its own input
 * handling. `dispose()` only stops the timer — the shutdown path may call it
 * without the window ever having been closed by the user. */
export class PeekOverlayComponent {
  private timer: unknown;
  // Fields + explicit assignments (no parameter properties): node's
  // strip-only TypeScript mode rejects constructor parameter properties.
  private tui: PeekTui;
  private theme: PeekTheme;
  private keybindings: PeekKeybindings;
  private done: PeekDone;
  private deps: PeekOverlayDeps;
  private scrollOffset: number;
  // Thinking visibility: the window's own state, seeded once from the global
  // pref and flipped by Ctrl+T. The host exposes no extension-visible setter
  // for hideThinkingBlock, so a toggle here cannot be a global change — and
  // it must not be: a later getPrefs() moves no open window, while a fresh
  // window seeds again from whatever the pref says at that point.
  private thinkingHidden: boolean;
  // Scroll capacity, re-derived on every render (the full body grows and
  // shrinks); until the first render arrives there is nothing to scroll.
  private scrollCap = 0;
  private wrapCache = createEntryWrapCache();
  // Scroll-back state: a page is in flight, and whether the first one was
  // already asked for (the pager owns the cursor after that, so later pages
  // are requested with skipFromEnd 0).
  private historyLoading = false;
  private historyPaged = false;
  // Entries loaded from the child session, oldest first and already numbered:
  // they render before the in-memory ones (see applyPage).
  private historyEntries: TranscriptEntry[] = [];
  private historyReachedStart = false;
  // The next seq a loaded entry gets: one below the previous page's oldest.
  private historyNextSeq: number | undefined;
  // Lines a page prepended above the window, applied by the next render so the
  // reader keeps the view they had.
  private pendingShift = 0;
  // Set by dispose(): a page that lands afterwards is dropped instead of
  // rendering into a window the host already closed.
  private disposed = false;
  // Last render's shape, so a page landing between two renders measures the
  // lines it added at the width the window is actually shown at.
  private lastInner = 0;
  private lastPrefs: PeekRenderPrefs | undefined;
  private lastBodyLines = 0;
  // Last frame computed, and the key of the last render (tick compares it).
  private frame: { key: FrameKey; width: number; lines: string[] } | undefined;

  constructor(
    tui: PeekTui,
    theme: PeekTheme,
    keybindings: PeekKeybindings,
    done: PeekDone,
    deps: PeekOverlayDeps,
  ) {
    this.tui = tui;
    this.theme = theme;
    this.keybindings = keybindings;
    this.done = done;
    this.deps = deps;
    this.scrollOffset = deps.scrollOffset ?? 0;
    this.thinkingHidden = deps.getPrefs?.()?.hideThinking === true;
    this.timer = this.deps.schedule(() => this.tick(), PULSE_MS);
  }

  // Everything a frame depends on except the width: references for the
  // immutable inputs (the transcript snapshot's identity is its version) plus
  // the one-second elapsed bucket the header shows.
  private frameKey(job: JobSnapshot, transcript: TranscriptState | undefined, prefs: PeekRenderPrefs | undefined): FrameKey {
    return {
      id: job.id,
      state: job.state,
      usage: job.progress.usage,
      transcript,
      history: this.historyEntries.length,
      historyReachedStart: this.historyReachedStart,
      hideThinking: this.thinkingHidden,
      toolsExpanded: prefs?.toolsExpanded,
      scrollOffset: this.scrollOffset,
      bucket: isSettled(job.state) ? "settled" : Math.floor((this.deps.now() - job.startedAt) / 1000),
      theme: this.theme,
    };
  }

  // Pulse tick: while the target job is active, ask for a render only when
  // the frame key moved since the last render; on the first observation of a
  // settled (or pruned) job, render once more — freezing the frame to the
  // final result — and stop rescheduling.
  private tick(): void {
    this.timer = undefined; // this invocation consumed the scheduled handle
    const job = this.deps.getJob();
    if (job && isActive(job.state)) {
      const key = this.frameKey(job, this.deps.getTranscript(), this.deps.getPrefs?.());
      if (!this.frame || !sameKey(this.frame.key, key)) this.tui.requestRender();
      this.timer = this.deps.schedule(() => this.tick(), PULSE_MS);
    } else {
      this.tui.requestRender();
    }
  }

  private stopPulse(): void {
    if (this.timer !== undefined) {
      this.deps.cancel(this.timer);
      this.timer = undefined;
    }
  }

  render(width: number): string[] {
    const job = this.deps.getJob();
    if (!job) {
      // The registry pruned the job (maxRecent): a minimal dim frame. No model
      // line is possible — the task snapshot itself is gone.
      return withFrame(
        [this.theme.fg("dim", "job finished and evicted"), buildFooter(this.theme)],
        "peek",
        this.theme,
        width,
      );
    }
    // Tool expansion is read live on every render, thinking visibility comes
    // from the window's own state; the scroll offset is clamped against the
    // (text-dependent) cap before it reaches the body slice. The cap is
    // measured at the body's own wrap width (the frame's inner width).
    //
    // A page landed since the last frame: its lines went in ABOVE the window,
    // so the offset grows by them (clamped against the new cap below) and the
    // reader keeps the line they were on, instead of the view jumping.
    if (this.pendingShift !== 0) {
      this.scrollOffset += this.pendingShift;
      this.pendingShift = 0;
    }
    const prefs = this.deps.getPrefs?.();
    const renderPrefs: PeekRenderPrefs = { hideThinking: this.thinkingHidden, toolsExpanded: prefs?.toolsExpanded };
    const transcript = this.deps.getTranscript();
    const key = this.frameKey(job, transcript, renderPrefs);
    if (this.frame && this.frame.width === width && sameKey(this.frame.key, key)) return this.frame.lines.slice();

    const inner = Math.max(1, Math.max(4, width) - 4);
    const { body, dropped } = buildFullBody(
      job,
      transcript,
      this.theme,
      inner,
      renderPrefs,
      this.wrapCache,
      this.historyEntries,
      this.historyReachedStart,
    );
    this.lastInner = inner;
    this.lastPrefs = renderPrefs;
    this.lastBodyLines = body.length;
    // Prune at the OLDEST rendered seq, which is a loaded history entry when
    // there is one: the loaded entries are numbered below the transcript's own,
    // so pruning at the transcript's first seq would drop them on every render.
    const firstSeq = transcript?.entries[0]?.seq;
    const oldestLoaded = this.historyEntries[0]?.seq;
    const pruneFloor = firstSeq === undefined
      ? oldestLoaded
      : oldestLoaded === undefined
        ? firstSeq
        : Math.min(firstSeq, oldestLoaded);
    if (pruneFloor === undefined) this.wrapCache.clear();
    else this.wrapCache.prune(pruneFloor);
    this.scrollCap = scrollCapOf(body);
    const offset = this.clampScroll(this.scrollOffset, this.scrollCap);
    const lines = assemblePeekFrame(job, body, dropped, this.deps.now(), this.theme, width, offset);
    this.frame = { key, width, lines };
    return lines.slice();
  }

  // Scroll offset, counted in full-body lines up from the bottom (0 = follow
  // the live tail). Reaching the bottom — offset 0 — re-engages the follow.
  private clampScroll(offset: number, cap: number): number {
    return Math.max(0, Math.min(offset, cap));
  }

  // Shared step for keyboard and mouse-wheel scrolling: applies the delta,
  // clamps, and reports the new offset (also at a boundary, where it is an
  // idempotent no-op). The cap comes from the last render — overlays always
  // render before input reaches the component.
  private stepScroll(delta: number): void {
    this.scrollOffset = this.clampScroll(this.scrollOffset + delta, this.scrollCap);
    this.deps.onScroll?.(this.scrollOffset);
    // Towards the past and now at the top of what memory holds: the older
    // entries the ring already dropped come from the child session file.
    if (delta > 0 && this.scrollOffset >= this.scrollCap) this.maybeLoadHistory();
  }

  // Asks the pager for the entries older than the ones memory covers, at most
  // one page at a time: a request already in flight is what the next press at
  // the top waits for.
  private maybeLoadHistory(): void {
    const history = this.deps.history;
    if (!history || this.historyLoading) return;
    // Nothing was ever elided and nothing was loaded: the file holds nothing
    // memory does not already have.
    const transcript = this.deps.getTranscript();
    if ((transcript?.dropped ?? 0) === 0 && !this.historyPaged) return;
    // The first page starts right before the entries memory covers; from then
    // on the pager continues at its own cursor.
    const skipFromEnd = this.historyPaged ? 0 : (transcript?.entries.length ?? 0);
    this.historyLoading = true;
    this.historyPaged = true;
    history.page(skipFromEnd, HISTORY_PAGE_ENTRIES).then(
      (page) => {
        this.historyLoading = false;
        this.applyPage(page);
      },
      () => {
        this.historyLoading = false;
      },
    );
  }

  // The seq the oldest in-memory entry carries: the ring's dropped count, and
  // therefore the number the loaded entries count down from.
  private watermark(): number {
    const transcript = this.deps.getTranscript();
    return transcript?.entries[0]?.seq ?? transcript?.dropped ?? 0;
  }

  // A page that landed. Its entries are older than everything memory holds, so
  // they are prepended and numbered DOWNWARD from the watermark: disjoint from
  // the in-memory seqs and stable across renders, which is what keeps the wrap
  // cache valid (it keys on seq).
  private applyPage(page: HistoryPage | undefined): void {
    if (page === undefined || this.disposed) return;
    if (page.entries.length > 0) {
      let seq = this.historyNextSeq ?? this.watermark();
      const stamped: TranscriptEntry[] = new Array(page.entries.length);
      for (let i = page.entries.length - 1; i >= 0; i -= 1) {
        seq -= 1;
        stamped[i] = { ...page.entries[i], seq } as TranscriptEntry;
      }
      this.historyNextSeq = seq;
      this.historyEntries = [...stamped, ...this.historyEntries];
      this.pendingShift += this.addedLines();
    }
    this.historyReachedStart = page.reachedStart;
    this.tui.requestRender();
  }

  // Body lines the prepend just added, measured at the width of the last
  // render: the next frame shifts the offset by them so the viewport stays put.
  private addedLines(): number {
    const job = this.deps.getJob();
    if (job === undefined || this.lastInner === 0) return 0;
    const { body } = buildFullBody(
      job,
      this.deps.getTranscript(),
      this.theme,
      this.lastInner,
      this.lastPrefs,
      this.wrapCache,
      this.historyEntries,
      this.historyReachedStart,
    );
    return Math.max(0, body.length - this.lastBodyLines);
  }

  handleInput(data: string): void {
    if (this.keybindings.matches(data, "tui.select.cancel") || data === "q") {
      this.stopPulse();
      this.done(undefined);
      return;
    }
    // Tool-output expansion (Ctrl+O by default), resolved through the
    // injected keybindings so user rebindings are respected. Delegated to
    // the manager, which routes it to the main view's toggle: the window
    // stays open (no stopPulse, no done, no scrollOffset move).
    if (this.keybindings.matches(data, "app.tools.expand")) {
      this.deps.onToggleTools?.();
      return;
    }
    // Scrolling, resolved through the injected keybindings: Up/PageUp move
    // toward the past (the offset grows), Down/PageDn back toward the
    // bottom. Pages are half the body's visible capacity.
    if (this.keybindings.matches(data, "tui.select.up")) {
      this.stepScroll(1);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.down")) {
      this.stepScroll(-1);
      return;
    }
    const page = Math.floor(BODY_LINES / 2);
    if (this.keybindings.matches(data, "tui.select.pageUp")) {
      this.stepScroll(page);
      return;
    }
    if (this.keybindings.matches(data, "tui.select.pageDown")) {
      this.stepScroll(-page);
      return;
    }
    // Thinking visibility (Ctrl+T by default), resolved through the injected
    // keybindings. There is no extension-visible setter for
    // hideThinkingBlock (pi.getSettings() returns a copy;
    // SettingsManager.setHideThinkingBlock is internal), so the window flips
    // its own flag. The cached frame is dropped because it was built from the
    // other state; the window itself stays open (no stopPulse, no done, no
    // scrollOffset move).
    if (this.keybindings.matches(data, "app.thinking.toggle")) {
      this.thinkingHidden = !this.thinkingHidden;
      this.frame = undefined;
      return;
    }
    // Any other input is ignored: the window has no further keys.
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // Wheel only. wheelDelta is negative scrolling up (toward the past), so
    // the offset from the bottom grows by -wheelDelta; returning
    // handled:true keeps the renderer's own wheel fallback (e.g. the
    // fullscreen "jump to latest message") out of the way while the pointer
    // is over the window. Any other mouse event passes through untouched.
    if (event.type !== "wheel") return undefined;
    this.stepScroll(-(event.wheelDelta ?? 0));
    return { handled: true };
  }

  // Themes/prefs are not part of the wrap cache; a host invalidation (theme
  // change) drops both caches so the next render recomputes everything.
  invalidate(): void {
    this.frame = undefined;
    this.wrapCache.clear();
  }

  dispose(): void {
    this.disposed = true;
    this.stopPulse();
  }
}

/** Structural subset of the host UI context the manager needs. */
export interface PeekManagerUi {
  custom: ExtensionUIContext["custom"];
  notify(message: string, level?: "info" | "warning" | "error"): void;
  theme: PeekTheme;
  /** Tool-output expansion state of the MAIN view: the peek window's
   * Ctrl+O routes here (ExtensionUIContext supplies both; the real
   * getUi() in extensions/index.ts satisfies it as-is). */
  getToolsExpanded(): boolean;
  setToolsExpanded(expanded: boolean): void;
}

export interface PeekManagerDeps {
  /** Returns undefined in non-interactive modes (no UI to open a window in). */
  getUi: () => PeekManagerUi | undefined;
  now: () => number;
  schedule: (fn: () => void, ms: number) => unknown;
  cancel: (handle: unknown) => void;
  /** Live peek render prefs (thinking visibility / tool expansion); each
   * window reads them through its component on every render. */
  getRenderPrefs?: () => PeekRenderPrefs;
  /** Builds the history pager for one job's child session — the on-disk
   * resolution lives in extensions/index.ts (src/session-history.ts owns the
   * read). Undefined = that job has no persisted child session, so its window
   * scrolls the in-memory transcript alone. */
  createHistory?: (job: JobSnapshot) => SessionHistory | undefined;
}

export interface PeekManager {
  /** Opens the peek window for `job`. Returns false (no-op) without a UI. */
  open(
    job: JobSnapshot,
    getJob: () => JobSnapshot | undefined,
    getTranscript: () => TranscriptState | undefined,
  ): boolean;
  /** Idempotent timer stop for session shutdown — never resolves done(). */
  close(): void;
}

const FULLSCREEN_OVERLAY: OverlayOptions = { width: "100%", maxHeight: "100%", margin: 0 };

// Drives the peek overlay: `open` fires ctx.ui.custom without awaiting it
// (McpManager precedent — the overlay lives until the component's done()
// fires), closing is the only outcome (one mode, so nothing reopens), and a
// rejection degrades to a console warning. The latest component is tracked so
// `close()` can stop its pulse on shutdown.
export function createPeekManager(deps: PeekManagerDeps): PeekManager {
  let current: PeekOverlayComponent | undefined;

  function openWith(
    ui: PeekManagerUi,
    job: JobSnapshot,
    getJob: () => JobSnapshot | undefined,
    getTranscript: () => TranscriptState | undefined,
  ): void {
    void ui.custom<undefined>((tui, theme, keybindings, done) => {
      current = new PeekOverlayComponent(tui, theme, keybindings, done, {
        getJob,
        getTranscript,
        now: deps.now,
        schedule: deps.schedule,
        cancel: deps.cancel,
        getPrefs: () => deps.getRenderPrefs?.(),
        // The pager is built once per open, from the job the window shows.
        history: deps.createHistory?.(job),
        // Parity with the host's own Ctrl+O: flipping the main view's
        // toggle triggers the host re-render, and the window reads the
        // prefs fresh on its next frame — no local state to keep.
        onToggleTools: () => ui.setToolsExpanded(!ui.getToolsExpanded()),
      });
      return current;
    }, { overlay: true, overlayOptions: FULLSCREEN_OVERLAY }).then(() => {
      current = undefined;
    }).catch((error: unknown) => {
      current = undefined;
      console.warn(`${WARN_PREFIX}peek window failed: ${toErrorMessage(error)}`);
    });
  }

  return {
    open(job, getJob, getTranscript) {
      const ui = deps.getUi();
      if (!ui) return false;
      openWith(ui, job, getJob, getTranscript); // one mode only: the fullscreen takeover
      return true;
    },
    close() {
      current?.dispose();
      current = undefined;
    },
  };
}
