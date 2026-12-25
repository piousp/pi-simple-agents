import { test } from "node:test";
import assert from "node:assert/strict";
import {
  buildPeekLines,
  buildHeader,
  PeekOverlayComponent,
  createPeekManager,
  type EntryWrapCache,
  type PeekKeybindings,
  type PeekManagerUi,
  type PeekOverlayDeps,
  type PeekRenderPrefs,
  type PeekTheme,
} from "../../src/peek-window.ts";
import type { TuiMouseEvent, TuiMouseEventResult } from "@earendil-works/pi-tui";
import { formatRunUsage } from "../../src/usage.ts";
import { WARN_PREFIX } from "../../src/warn.ts";
import type { JobSnapshot } from "../../src/background-jobs.ts";
import type { HistoryPage, SessionHistory } from "../../src/session-history.ts";
import { type EntryDraft, type TranscriptEntry, type TranscriptState } from "../../src/transcript.ts";

const theme: PeekTheme = { fg: (c, t) => `<${c}>${t}</${c}>` };

// Strips the fake-theme tags so a line's visible width can be asserted (the
// real renderer's truncateToWidth guard sees the same visible width).
function visible(line: string): string {
  return line.replace(/<[^>]+>/g, "");
}

function runningJob(overrides: Partial<JobSnapshot> = {}): JobSnapshot {
  return {
    id: "S1001",
    runId: "call-1",
    startedAt: 0,
    task: { agent: "scout", task: "look around the repo" },
    progress: { agent: "scout", runningTools: [], history: [], done: false },
    state: { status: "running" },
    ...overrides,
  };
}

// Hand-built TranscriptState: peek rendering is a pure view over the state
// shape, so the tests build it directly instead of folding raw events.
// Entries are drafted as the exported EntryDraft union (an Omit over the
// union would collapse it to a common-property intersection).
let nextSeq = 0;
function entry(e: EntryDraft): TranscriptEntry {
  return { ...e, seq: nextSeq++ } as TranscriptEntry;
}

function state(
  entries: TranscriptEntry[],
  opts: { currentText?: string; currentThinking?: string; dropped?: number } = {},
): TranscriptState {
  return {
    entries,
    currentText: opts.currentText ?? "",
    currentThinking: opts.currentThinking ?? "",
    dropped: opts.dropped ?? 0,
    chars: 0,
  };
}

function lines(n: number, prefix = "line"): string {
  return Array.from({ length: n }, (_, i) => `${prefix} ${i + 1}`).join("\n");
}

// --- buildPeekLines ---

test("buildPeekLines: frame has a titled top border; header has id, agent, status and elapsed; footer closes with Esc/q and offers no `w`", () => {
  const linesOut = buildPeekLines(runningJob(), state([]), 5_000, theme, 80);

  // The fake theme wraps the title in accent tags; the real renderer emits ANSI there.
  assert.match(linesOut[0], /^\u250c\u2500 <accent>peek \u00b7 S1001 \u00b7 scout<\/accent> \u2500+\u2510$/);
  assert.match(linesOut[1], /^\u2502 S1001 <accent>scout<\/accent> <accent>running<\/accent> \u00b7 5s.*\u2502$/);
  assert.match(linesOut[1], /^\u2502 .*\u2502$/);
  assert.match(linesOut.at(-2)!, /Esc\/q close/);
  assert.doesNotMatch(linesOut.at(-2)!, /w /);
  assert.match(linesOut.at(-1)!, /^\u2514\u2500+\u2518$/);
});

test("buildPeekLines: every line fits the given width", () => {
  const long = "x".repeat(300);
  const transcript = state([entry({ kind: "text", content: long })], { currentText: long });
  const linesOut = buildPeekLines(runningJob(), transcript, 1_000, theme, 60);

  assert.ok(linesOut.length > 0);
  for (const line of linesOut) assert.ok(visible(line).length <= 60, `too wide: ${visible(line)}`);
});

test("buildPeekLines: header shows live usage from progress when present", () => {
  const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, isSubscription: false, context: undefined };
  const job = runningJob({ progress: { agent: "scout", runningTools: [], history: [], done: false, usage } });
  // Wide width: the fake theme's <dim> tags count into truncateToWidth's
  // visible width, so the full usage footer needs room to survive the guard.
  const linesOut = buildPeekLines(job, state([]), 1_000, theme, 120);

  // Line 0 is the top border with the title; the header follows.
  assert.match(linesOut[1], new RegExp(formatRunUsage(usage).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("buildPeekLines: status colors — running accent, completed success, failed error", () => {
  const result = { agent: "scout", task: "t", durationMs: 1, status: "success" as const };
  // Line 1: the header sits under the titled top border (line 0).
  const running = buildPeekLines(runningJob(), state([]), 1_000, theme, 80)[1];
  const completed = buildPeekLines(
    runningJob({ state: { status: "completed", settledAt: 1_000, result } }),
    state([]), 2_000, theme, 80,
  )[1];
  const failed = buildPeekLines(
    runningJob({ state: { status: "failed", settledAt: 1_000, result: { agent: "scout", task: "t", durationMs: 1, status: "error" as const, error: "boom" } } }),
    state([]), 2_000, theme, 80,
  )[1];

  assert.match(running, /<accent>running<\/accent>/);
  assert.match(completed, /<success>completed<\/success>/);
  assert.match(failed, /<error>failed<\/error>/);
});

test("buildPeekLines: a thinking entry renders its whole block, dim, with no line cap and no marker", () => {
  const transcript = state([
    entry({ kind: "text", content: "before" }),
    entry({ kind: "thinking", content: lines(8, "thought") }),
  ]);
  const linesOut = buildPeekLines(runningJob(), transcript, 1_000, theme, 80);
  const body = linesOut.slice(1, -1).join("\n");

  assert.match(body, /thought 1\b/); // no tail cap any more: the block starts where it starts
  assert.match(body, /thought 8/);
  assert.equal(linesOut.filter((l) => l.includes("thought")).length, 8);
  const first = linesOut.find((l) => l.includes("thought 1"))!;
  assert.match(first, /<dim>/);
  assert.doesNotMatch(first, /\u2026/); // shown whole: no ellipsis marker
});

test("buildPeekLines: text and tool entries render in order, each tool as its call plus its whole result", () => {
  const transcript = state([
    entry({ kind: "text", content: "reading now" }),
    entry({ kind: "tool", toolCallId: "t1", label: "read a.ts", result: { ok: true, content: "contents of a.ts" } }),
    entry({ kind: "tool", toolCallId: "t2", label: "read b.ts", result: { ok: false, content: "no such file" } }),
  ]);
  const linesOut = buildPeekLines(runningJob(), transcript, 1_000, theme, 80);
  const body = linesOut.slice(1, -1).join("\n");

  assert.match(body, /reading now/);
  assert.match(body, /\u25b8 read a\.ts/);
  assert.match(body, /\u25b8 read b\.ts/);
  assert.match(body, /contents of a\.ts/); // expanded by default: the result text itself
  assert.ok(body.indexOf("read a.ts") < body.indexOf("contents of a.ts")); // the result follows its call
  assert.match(linesOut.find((l) => l.includes("no such file"))!, /<error>/); // failed result in error color
});

test("buildPeekLines: live currentText renders after the entries", () => {
  const transcript = state([entry({ kind: "text", content: "settled paragraph" })], {
    currentText: "streaming right now",
  });
  const linesOut = buildPeekLines(runningJob(), transcript, 1_000, theme, 80);
  const body = linesOut.join("\n");

  assert.match(body, /settled paragraph/);
  assert.match(body, /streaming right now/);
  assert.ok(body.indexOf("settled paragraph") < body.indexOf("streaming right now"));
});

test("buildPeekLines: an entry ending in a newline renders no trailing blank line", () => {
  const withNl = buildPeekLines(runningJob(), state([entry({ kind: "text", content: "alpha\n" })]), 1_000, theme, 80);
  const without = buildPeekLines(runningJob(), state([entry({ kind: "text", content: "alpha" })]), 1_000, theme, 80);
  assert.deepEqual(withNl, without);
});

test("buildPeekLines: body beyond 24 lines is tail-sliced with an elision line", () => {
  const transcript = state([entry({ kind: "text", content: lines(30) })]);
  const linesOut = buildPeekLines(runningJob(), transcript, 1_000, theme, 80);

  // top/bottom borders + header + elision + 24 body lines + footer
  assert.equal(linesOut.length, 2 + 1 + 1 + 24 + 1);
  assert.match(linesOut[2], /\(\+6 earlier\)/);
  assert.match(linesOut.join("\n"), /line 30/); // the newest lines survive
  assert.doesNotMatch(linesOut.join("\n"), /line 5\b/);
});

test("buildPeekLines: dropped entry count feeds the elision line", () => {
  const transcript = state([entry({ kind: "text", content: lines(30) })], { dropped: 3 });
  const linesOut = buildPeekLines(runningJob(), transcript, 1_000, theme, 80);

  assert.match(linesOut[2], /\(\+9 earlier\)/);
});

test("buildPeekLines: a settled job freezes to its result line (no live tails)", () => {
  const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, isSubscription: false, context: undefined };
  const result = { agent: "scout", task: "t", durationMs: 1, status: "success" as const, finalText: "done", usage };
  const job = runningJob({ state: { status: "completed", settledAt: 4_000, result } });
  const transcript = state([entry({ kind: "text", content: "body text" })], { currentText: "streaming" });
  const linesOut = buildPeekLines(job, transcript, 9_000, theme, 80);
  const body = linesOut.join("\n");

  assert.match(body, /<accent>scout<\/accent> \u2014 success/); // buildFinishedTaskLine shape
  assert.match(body, new RegExp(formatRunUsage(usage).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(body, /streaming/); // settled state froze: no live tail
  assert.match(body, /body text/); // transcript entries still shown
});

test("buildPeekLines: a settled job's header freezes elapsed at settledAt, even re-opened far later", () => {
  const result = { agent: "scout", task: "t", durationMs: 1, status: "success" as const };
  const job = runningJob({ state: { status: "completed", settledAt: 4_000, result } });
  const linesOut = buildPeekLines(job, state([]), 40_000, theme, 80);

  assert.match(linesOut[1]!, /\u00b7 4s\b/); // settledAt - startedAt: frozen at settle time
  assert.doesNotMatch(linesOut[1]!, /40s/); // not recomputed from `now`
});

test("buildPeekLines: a failed settled job shows FAILED plus its usage", () => {
  const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, isSubscription: false, context: undefined };
  const job = runningJob({
    state: { status: "failed", settledAt: 4_000, result: { agent: "scout", task: "t", durationMs: 1, status: "error" as const, error: "boom", usage } },
  });
  const linesOut = buildPeekLines(job, state([]), 9_000, theme, 80);

  assert.match(linesOut.join("\n"), /FAILED/);
  assert.match(linesOut.join("\n"), new RegExp(formatRunUsage(usage).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
});

test("buildPeekLines: an errored settled job shows the error text instead of a result line", () => {
  const job = runningJob({ state: { status: "errored", settledAt: 4_000, error: "crashed unexpectedly" } });
  const linesOut = buildPeekLines(job, state([]), 9_000, theme, 80);

  assert.match(linesOut.join("\n"), /crashed unexpectedly/);
  assert.doesNotMatch(linesOut.join("\n"), /FAILED/);
});

test("buildPeekLines: a cancelled settled job shows its result line", () => {
  const result = { agent: "scout", task: "t", durationMs: 1, status: "success" as const, finalText: "partial" };
  const job = runningJob({ state: { status: "cancelled", settledAt: 4_000, result, reason: "user" } });
  const linesOut = buildPeekLines(job, state([]), 9_000, theme, 80);

  assert.match(linesOut.join("\n"), /\u2014 success/);
});

test("buildPeekLines: an empty transcript falls back to the task's first line", () => {
  const linesOut = buildPeekLines(runningJob(), state([]), 1_000, theme, 80);

  assert.match(linesOut.join("\n"), /<dim>look around the repo<\/dim>/);
});

test("buildPeekLines: an undefined transcript falls back the same way", () => {
  const linesOut = buildPeekLines(runningJob(), undefined, 1_000, theme, 80);

  assert.match(linesOut.join("\n"), /look around the repo/);
});

test("buildPeekLines: an empty transcript with dropped entries keeps the elision hint", () => {
  const linesOut = buildPeekLines(runningJob(), state([], { dropped: 7 }), 1_000, theme, 80);

  assert.match(linesOut.join("\n"), /\(\+7 earlier\)/);
  assert.match(linesOut.join("\n"), /look around the repo/);
});

test("buildPeekLines: the model ref gets a dedicated dim line right below the header", () => {
  const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, isSubscription: false, context: undefined };
  const job = runningJob({
    task: { agent: "scout", task: "look around the repo", model: "anthropic/claude-opus-4-8" },
    progress: { agent: "scout", runningTools: [], history: [], done: false, usage },
  });
  // Wide width so the fake theme's tags do not push the segments out.
  const linesOut = buildPeekLines(job, state([]), 5_000, theme, 120);

  // Line 0 is the titled top border, line 1 the header, line 2 the model line —
  // its own line, directly under the header, not a header tail.
  assert.match(linesOut[1], /<accent>running<\/accent>/);
  assert.match(linesOut[1], /\u00b7 5s/);
  assert.doesNotMatch(linesOut[1], /anthropic\/claude-opus-4-8/);
  assert.match(linesOut[2], /^\u2502 <dim>anthropic\/claude-opus-4-8<\/dim> +\u2502$/);
});

test("buildPeekLines: a model-less job gets no model line at all (no blank line left behind)", () => {
  const job = runningJob({
    task: { agent: "scout", task: "look around the repo" },
    progress: { agent: "scout", runningTools: [], history: [], done: false },
  });
  const linesOut = buildPeekLines(job, state([]), 1_000, theme, 80);

  // The body's fallback line follows the header immediately: no dim model
  // segment anywhere in the header block, and no empty frame line either.
  assert.doesNotMatch(linesOut[1], /<dim>/);
  assert.match(linesOut[2], /<dim>look around the repo<\/dim>/);
  for (const line of linesOut) assert.doesNotMatch(line, /\u2502[ \t]+\u2502/); // no blank content line
});

// --- buildPeekLines render prefs ---

test("buildPeekLines: hidden thinking is one dim marker line with the block's first line, for entries and the live tail alike", () => {
  const transcript = state([
    entry({ kind: "text", content: "before" }),
    entry({ kind: "thinking", content: "first thought line\nsecond thought line" }),
  ], { currentThinking: "live first line\nlive second line" });
  const linesOut = buildPeekLines(runningJob(), transcript, 1_000, theme, 80, { hideThinking: true });
  const frame = linesOut.join("\n");

  assert.doesNotMatch(frame, /second thought line/); // the block itself is not rendered
  assert.doesNotMatch(frame, /live second line/);
  assert.match(frame, /<dim>\u2026 first thought line<\/dim>/); // the marker says thinking happened
  assert.match(frame, /<dim>\u2026 live first line<\/dim>/);
  assert.match(frame, /before/); // the rest of the body is untouched
});

test("buildPeekLines: a tool entry with durationMs appends the per-tool duration to its call line", () => {
  const transcript = state([
    entry({ kind: "tool", toolCallId: "t1", label: "read a.ts", result: { ok: true, content: "contents of a.ts", durationMs: 420 } }),
    entry({ kind: "tool", toolCallId: "t2", label: "read b.ts", result: { ok: false, content: "no such file", durationMs: 1234 } }),
  ]);
  const body = buildPeekLines(runningJob(), transcript, 1_000, theme, 80).slice(1, -1).join("\n");

  assert.match(body, /\u25b8 read a\.ts \u00b7 420ms/);
  assert.match(body, /\u25b8 read b\.ts \u00b7 1\.2s/); // formatToolDuration rolls over at a second
  assert.match(body, /no such file/); // the result text still renders below its call
});

test("buildPeekLines: a tool result without durationMs renders with no duration segment", () => {
  const transcript = state([
    entry({ kind: "tool", toolCallId: "t1", label: "read a.ts", result: { ok: true, content: "contents of a.ts" } }),
  ]);
  const body = buildPeekLines(runningJob(), transcript, 1_000, theme, 80).slice(1, -1).join("\n");

  assert.match(body, /\u25b8 read a\.ts/);
  assert.match(body, /contents of a\.ts/);
  assert.doesNotMatch(body, /\d+ms|\d+\.\ds/); // no duration segment anywhere
});

test("buildPeekLines: a tool call still running (no result yet) renders only its call line", () => {
  const transcript = state([entry({ kind: "tool", toolCallId: "t1", label: "read a.ts" })]);
  const body = buildPeekLines(runningJob(), transcript, 1_000, theme, 80).join("\n");

  assert.match(body, /\u25b8 read a\.ts/);
  assert.doesNotMatch(body, /\u25aa/); // no result marker: the call has no outcome yet
});

test("buildPeekLines: toolsExpanded=false collapses a result to one dim line carrying its line count", () => {
  const transcript = state([
    entry({ kind: "tool", toolCallId: "t1", label: "read a.ts", result: { ok: true, content: "one\ntwo\nthree", durationMs: 420 } }),
  ]);
  const frame = buildPeekLines(runningJob(), transcript, 1_000, theme, 80, { toolsExpanded: false }).join("\n");

  assert.doesNotMatch(frame, /two/); // the result content itself is hidden
  assert.match(frame, /<dim>\u25aa result \(3 lines\)<\/dim>/);
  assert.match(frame, /\u25b8 read a\.ts \u00b7 420ms/); // the call line keeps its duration
});

test("buildPeekLines: toolsExpanded=true expands the result under its call, indented and dim when it succeeded", () => {
  const transcript = state([
    entry({ kind: "tool", toolCallId: "t1", label: "read a.ts", result: { ok: true, content: "alpha\nbeta" } }),
  ]);
  const body = buildPeekLines(runningJob(), transcript, 1_000, theme, 80, { toolsExpanded: true }).slice(1, -1);

  assert.match(body.find((l) => l.includes("alpha"))!, /^\u2502 <dim> {2}alpha<\/dim>/); // indented two cells, dim
  assert.match(body.find((l) => l.includes("beta"))!, /<dim> {2}beta/);
  assert.doesNotMatch(body.join("\n"), /result \(/); // no collapsed marker while expanded
});

test("buildPeekLines: an error result expands in the error color, never dim", () => {
  const transcript = state([
    entry({ kind: "tool", toolCallId: "t1", label: "read a.ts", result: { ok: false, content: "no such file" } }),
  ]);
  const body = buildPeekLines(runningJob(), transcript, 1_000, theme, 80).join("\n");

  assert.match(body, /<error> {2}no such file<\/error>/);
  assert.doesNotMatch(body, /<dim> {2}no such file/);
});

test("buildPeekLines: toolsExpanded=false keeps every call line and the settled outcome, hiding the results", () => {
  const transcript = state([
    entry({ kind: "tool", toolCallId: "t1", label: "read a.ts", result: { ok: true, content: "contents of a.ts" } }),
    entry({ kind: "tool", toolCallId: "t2", label: "read b.ts", result: { ok: false, content: "no such file" } }),
  ]);
  const result = { agent: "scout", task: "t", durationMs: 1, status: "error" as const, error: "boom" };
  const job = runningJob({ state: { status: "failed", settledAt: 1_000, result } });
  const frame = buildPeekLines(job, transcript, 9_000, theme, 80, { toolsExpanded: false }).join("\n");

  assert.doesNotMatch(frame, /contents of a\.ts|no such file/); // collapsed tools hide their results
  assert.match(frame, /\u25b8 read a\.ts/); // the call lines stay
  assert.match(frame, /\u25b8 read b\.ts/);
  assert.equal(frame.match(/\u25aa result \(/g)?.length, 2); // each result is one counted line
  assert.match(frame, /FAILED/); // the settled outcome still shows below the body
});

// --- buildPeekLines scroll ---

test("buildPeekLines: scroll mode at offset 0 stays byte-identical to follow mode", () => {
  const transcript = state([entry({ kind: "text", content: lines(30) })]);
  const follow = buildPeekLines(runningJob(), transcript, 1_000, theme, 80);
  const scrolled = buildPeekLines(runningJob(), transcript, 1_000, theme, 80, undefined, { offset: 0 });

  assert.deepEqual(scrolled, follow);
});

test("buildPeekLines: a negative scroll offset clamps to follow mode", () => {
  const transcript = state([entry({ kind: "text", content: lines(30) })]);
  const follow = buildPeekLines(runningJob(), transcript, 1_000, theme, 80);
  const negative = buildPeekLines(runningJob(), transcript, 1_000, theme, 80, undefined, { offset: -5 });

  assert.deepEqual(negative, follow);
});

test("buildPeekLines: scrolling up shows older body lines, grows the elision count, and slides the newest off", () => {
  const transcript = state([entry({ kind: "text", content: lines(30) })]);
  // offset 3: the window becomes lines 4..27; the three lines hidden above
  // it elide into the marker (nothing was dropped by the ring buffer here).
  const scrolled = buildPeekLines(runningJob(), transcript, 1_000, theme, 80, undefined, { offset: 3 });
  const body = scrolled.join("\n");

  assert.match(body, /\u0028\+3 earlier\u0029/);
  assert.match(body, /line 4\b/); // the first line hidden in follow mode is now visible
  assert.doesNotMatch(body, /line 28\b/); // the newest lines scrolled away
});

test("buildPeekLines: the footer gains the scroll hint only when the body outgrows the window", () => {
  const long = buildPeekLines(runningJob(), state([entry({ kind: "text", content: lines(30) })]), 1_000, theme, 80);
  const short = buildPeekLines(runningJob(), state([entry({ kind: "text", content: "one line" })]), 1_000, theme, 80);

  assert.match(long.at(-2)!, /\u2191\/\u2193 scroll/);
  assert.doesNotMatch(short.at(-2)!, /scroll/);
});

// --- PeekOverlayComponent ---

function fakeScheduler() {
  let nextId = 1;
  const pending = new Map<number, () => void>();
  return {
    schedule: (fn: () => void, _ms: number) => {
      const id = nextId++;
      pending.set(id, fn);
      return id;
    },
    cancel: (handle: unknown) => {
      pending.delete(handle as number);
    },
    fire(handle: number) {
      const fn = pending.get(handle);
      pending.delete(handle);
      fn?.();
    },
    pendingCount: () => pending.size,
  };
}

function fakeTui() {
  const renders: number[] = [];
  return { tui: { requestRender: () => void renders.push(1) }, renders };
}

// The real KeybindingsManager resolves Esc to tui.select.cancel; the fake
// matches only that action, so "esc" is indistinguishable from any other
// data — exactly the seam handleInput relies on. The ctrl+o and ctrl+t
// entries answer app.tools.expand and app.thinking.toggle the same way
// (their real default bindings).
const keybindings: PeekKeybindings = {
  // The real matcher pairs the action with the incoming data; a fake keyed
  // only on the action would match EVERY key and close the window on w.
  matches: (data, action) =>
    (data === "esc" && action === "tui.select.cancel") ||
    (data === "ctrl+o" && action === "app.tools.expand") ||
    (data === "ctrl+t" && action === "app.thinking.toggle"),
};

function mount(
  jobRef: { current: JobSnapshot | undefined },
  extra: Partial<PeekOverlayDeps> = {},
  kb: PeekKeybindings = keybindings,
) {
  const scheduler = fakeScheduler();
  const { tui, renders } = fakeTui();
  const doneResults: Array<undefined> = [];
  const component = new PeekOverlayComponent(tui, theme, kb, (r) => doneResults.push(r), {
    getJob: () => jobRef.current,
    getTranscript: () => state([entry({ kind: "text", content: "hi" })]),
    now: () => 1_000,
    schedule: scheduler.schedule,
    cancel: scheduler.cancel,
    ...extra,
  });
  return { component, scheduler, renders, doneResults };
}

// Scroll-key fake: the real keybindings resolve the arrow/page keys to these
// select actions; the fake answers for exactly the actions handleInput asks.
const scrollKeybindings: PeekKeybindings = {
  matches: (data, action) =>
    (data === "esc" && action === "tui.select.cancel") ||
    (data === "up" && action === "tui.select.up") ||
    (data === "down" && action === "tui.select.down") ||
    (data === "pageup" && action === "tui.select.pageUp") ||
    (data === "pagedown" && action === "tui.select.pageDown"),
};

// Normalized wheel event as pi-tui would deliver it (negative delta = up).
function wheelEvent(delta: number): TuiMouseEvent {
  return {
    type: "wheel",
    button: "none",
    x: 0,
    y: 0,
    screenX: 0,
    screenY: 0,
    width: 80,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
    wheelDelta: delta,
  };
}

function pressEvent(): TuiMouseEvent {
  return {
    type: "press",
    button: "left",
    x: 3,
    y: 3,
    screenX: 3,
    screenY: 3,
    width: 80,
    height: 10,
    shift: false,
    alt: false,
    ctrl: false,
  };
}

// A 30-body-line transcript: follow shows lines 7..30 (plus the elision
// marker), so the scroll cap is 6.
function scrollTranscript(): TranscriptState {
  return state([entry({ kind: "text", content: lines(30) })]);
}

// The thinking toggle's observable is whether the whole thinking block
// survives the render (the hidden form is a one-line marker with the block's
// first line); the text entry proves the rest of the body is untouched.
function thinkingTranscript(): TranscriptState {
  return state([
    entry({ kind: "thinking", content: "secret thought\nsecond thought" }),
    entry({ kind: "text", content: "visible body" }),
  ]);
}

test("PeekOverlayComponent: Esc (via keybindings) closes — done(undefined) and the pulse stops", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const { component, scheduler, doneResults } = mount(jobRef);

  component.handleInput("esc");

  assert.deepEqual(doneResults, [undefined]);
  assert.equal(scheduler.pendingCount(), 0);
});

test("PeekOverlayComponent: q closes the same way", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const { component, scheduler, doneResults } = mount(jobRef);

  component.handleInput("q");

  assert.deepEqual(doneResults, [undefined]);
  assert.equal(scheduler.pendingCount(), 0);
});

test("PeekOverlayComponent: w is ignored like any other key now", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const { component, scheduler, doneResults } = mount(jobRef);

  component.handleInput("w");

  // The key was removed, not remapped: nothing closes and the pulse keeps
  // running (the same outcome as any unbound key).
  assert.equal(doneResults.length, 0);
  assert.equal(scheduler.pendingCount(), 1);
});

test("PeekOverlayComponent: other input is ignored", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const { component, scheduler, doneResults } = mount(jobRef);

  component.handleInput("x");

  assert.equal(doneResults.length, 0);
  assert.equal(scheduler.pendingCount(), 1); // still pulsing
});

test("PeekOverlayComponent: Ctrl+O (via app.tools.expand) calls onToggleTools exactly once and leaves the window alone", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const toggles: number[] = [];
  const onScrolls: number[] = [];
  const { component, scheduler, doneResults } = mount(jobRef, {
    getTranscript: scrollTranscript,
    onScroll: (o) => onScrolls.push(o),
    onToggleTools: () => toggles.push(1),
  });
  component.render(80); // fixes the scroll cap (30 - 24 = 6)

  component.handleInput("ctrl+o");

  assert.deepEqual(toggles, [1]); // exactly once
  assert.equal(doneResults.length, 0); // the window stays open: no done()
  assert.equal(scheduler.pendingCount(), 1); // the pulse keeps running
  assert.deepEqual(onScrolls, []); // the scroll offset did not move
  assert.match(component.render(80).join("\n"), /line 30/); // still in follow mode
});

test("PeekOverlayComponent: Ctrl+O without onToggleTools wired is a no-op (done, pulse, scroll untouched)", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const onScrolls: number[] = [];
  const { component, scheduler, doneResults } = mount(jobRef, {
    getTranscript: scrollTranscript,
    onScroll: (o) => onScrolls.push(o),
  });
  component.render(80);

  component.handleInput("ctrl+o");

  assert.equal(doneResults.length, 0);
  assert.equal(scheduler.pendingCount(), 1);
  assert.deepEqual(onScrolls, []);
});

test("PeekOverlayComponent: Ctrl+T (via app.thinking.toggle) flips thinking visibility per press and leaves the window alone", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const onScrolls: number[] = [];
  const { component, scheduler, doneResults } = mount(jobRef, {
    getTranscript: thinkingTranscript,
    onScroll: (o) => onScrolls.push(o),
  });
  assert.match(component.render(80).join("\n"), /second thought/); // no pref: the whole block shows

  component.handleInput("ctrl+t"); // hidden
  assert.doesNotMatch(component.render(80).join("\n"), /second thought/);

  component.handleInput("ctrl+t"); // visible again
  assert.match(component.render(80).join("\n"), /second thought/);

  component.handleInput("ctrl+t"); // and hidden on the third press
  assert.doesNotMatch(component.render(80).join("\n"), /second thought/);
  assert.match(component.render(80).join("\n"), /visible body/); // the body stays

  // The flip leaves the window alone: no close, the pulse keeps running, and
  // the scroll offset never moved.
  assert.equal(doneResults.length, 0);
  assert.equal(scheduler.pendingCount(), 1);
  assert.deepEqual(onScrolls, []);
});

test("PeekOverlayComponent: thinking visibility seeds from the global pref at mount and is not remembered between opens", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const prefs: PeekRenderPrefs = { hideThinking: true };
  const deps = { getTranscript: thinkingTranscript, getPrefs: () => prefs };

  const first = mount(jobRef, deps);
  assert.doesNotMatch(first.component.render(80).join("\n"), /second thought/); // seeded hidden
  first.component.handleInput("ctrl+t"); // the window's own flip: shown
  assert.match(first.component.render(80).join("\n"), /second thought/);

  // A new window is a new open: it seeds from the global pref again instead of
  // inheriting the toggle of the window that closed.
  const second = mount(jobRef, deps);
  assert.doesNotMatch(second.component.render(80).join("\n"), /second thought/);
});

test("PeekOverlayComponent: after a local toggle, a later getPrefs change does not move the open window's state", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  let prefs: PeekRenderPrefs | undefined = { hideThinking: false };
  const { component } = mount(jobRef, { getTranscript: thinkingTranscript, getPrefs: () => prefs });

  assert.match(component.render(80).join("\n"), /second thought/); // seeded visible
  component.handleInput("ctrl+t"); // the window's own state: hidden
  assert.doesNotMatch(component.render(80).join("\n"), /second thought/);

  prefs = { hideThinking: false }; // the global pref still says "show thinking"
  assert.doesNotMatch(component.render(80).join("\n"), /second thought/); // the local state stands
  prefs = undefined;
  assert.doesNotMatch(component.render(80).join("\n"), /second thought/);
});

test("PeekOverlayComponent: a pulse tick re-renders while the job is active and reschedules itself", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const { component, scheduler, renders } = mount(jobRef);

  scheduler.fire(1);

  assert.equal(renders.length, 1);
  assert.equal(scheduler.pendingCount(), 1);
  component.dispose();
});

test("PeekOverlayComponent: a tick that finds the job settled renders once more and stops the pulse", () => {
  const jobRef = {
    current: runningJob({
      state: { status: "completed" as const, settledAt: 1_000, result: { agent: "scout", task: "t", durationMs: 1, status: "success" as const } },
    }) as JobSnapshot | undefined,
  };
  const { component, scheduler, renders } = mount(jobRef);

  scheduler.fire(1);

  assert.equal(renders.length, 1);
  assert.equal(scheduler.pendingCount(), 0); // no reschedule after settling
});

test("PeekOverlayComponent: a tick that finds the job pruned stops the pulse too", () => {
  const jobRef = { current: undefined as JobSnapshot | undefined };
  const { component, scheduler, renders } = mount(jobRef);

  scheduler.fire(1);

  assert.equal(renders.length, 1);
  assert.equal(scheduler.pendingCount(), 0);
  assert.match(component.render(80).join("\n"), /job finished and evicted/);
});

test("PeekOverlayComponent: render yields non-empty width-fitting lines with a footer", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const { component } = mount(jobRef);
  const linesOut = component.render(80);

  assert.ok(linesOut.length > 0);
  // Footer sits above the bottom border line.
  assert.match(linesOut.at(-2)!, /Esc\/q close/);
  for (const line of linesOut) assert.ok(visible(line).length <= 80);
});

test("PeekOverlayComponent: the evicted-job frame still closes with Esc/q", () => {
  const { component } = mount({ current: undefined });
  const frame = component.render(80);

  // The pruned-job branch renders a minimal frame — the same one-mode footer.
  assert.match(frame.join("\n"), /job finished and evicted/);
  assert.match(frame.at(-2)!, /Esc\/q close/);
  assert.doesNotMatch(frame.at(-2)!, /w /);
});

test("PeekOverlayComponent: dispose stops the timer without calling done; a second dispose is a no-op", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const { component, scheduler, doneResults } = mount(jobRef);

  component.dispose();
  component.dispose();

  assert.equal(scheduler.pendingCount(), 0);
  assert.equal(doneResults.length, 0);
});

// --- PeekOverlayComponent render prefs ---

test("PeekOverlayComponent: thinking visibility is seeded from getPrefs at mount \u2014 a later pref change leaves the open window alone", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  let prefs: PeekRenderPrefs | undefined = { hideThinking: true };
  const { component } = mount(jobRef, {
    getTranscript: () =>
      state([entry({ kind: "text", content: "visible" }), entry({ kind: "thinking", content: "hidden once\nhidden twice" })]),
    getPrefs: () => prefs,
  });

  assert.doesNotMatch(component.render(80).join("\n"), /hidden twice/); // seeded hidden

  // The pref now says "show thinking", but the window already holds its own
  // state: the seed is read once at mount, the flip is the window's own.
  prefs = undefined;
  assert.doesNotMatch(component.render(80).join("\n"), /hidden twice/);
});

// --- PeekOverlayComponent scroll ---

test("PeekOverlayComponent: Up/PageUp scroll toward the past, Down/PageDn back, 0 re-engages follow", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const onScrolls: number[] = [];
  const { component } = mount(
    jobRef,
    { getTranscript: scrollTranscript, onScroll: (o) => onScrolls.push(o) },
    scrollKeybindings,
  );
  component.render(80); // mount render: fixes the scroll cap (30 - 24 = 6)

  component.handleInput("up"); // one line toward the past
  assert.deepEqual(onScrolls, [1]);
  component.handleInput("pageup"); // half the body capacity: +12 clamps at the cap
  assert.deepEqual(onScrolls, [1, 6]);
  component.handleInput("down"); // one line back toward the bottom
  assert.deepEqual(onScrolls, [1, 6, 5]);
  component.handleInput("pagedown"); // -12 clamps at 0: follow re-engages
  assert.deepEqual(onScrolls, [1, 6, 5, 0]);
});

test("PeekOverlayComponent: scrolling honours the cap \u2014 Up past the top of the body stays clamped", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const onScrolls: number[] = [];
  const { component } = mount(
    jobRef,
    { getTranscript: scrollTranscript, onScroll: (o) => onScrolls.push(o) },
    scrollKeybindings,
  );
  component.render(80); // cap = 6

  component.handleInput("pageup"); // +12 > cap 6
  assert.deepEqual(onScrolls, [6]);
  component.handleInput("up"); // already at the top: unchanged, still idempotently notified
  assert.deepEqual(onScrolls, [6, 6]);
});

test("PeekOverlayComponent: wheel events scroll \u2014 negative delta up, positive back; handled, not passed through", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const onScrolls: number[] = [];
  const { component } = mount(jobRef, { getTranscript: scrollTranscript, onScroll: (o) => onScrolls.push(o) });
  component.render(80); // cap = 6

  assert.deepEqual(component.handleMouse(wheelEvent(-3)), { handled: true } as TuiMouseEventResult);
  assert.deepEqual(onScrolls, [3]);
  assert.deepEqual(component.handleMouse(wheelEvent(3)), { handled: true } as TuiMouseEventResult);
  assert.deepEqual(onScrolls, [3, 0]); // back to the bottom: follow re-engages
});

test("PeekOverlayComponent: non-wheel mouse events are not handled (the main view keeps them)", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const onScrolls: number[] = [];
  const { component } = mount(jobRef, { getTranscript: scrollTranscript, onScroll: (o) => onScrolls.push(o) });

  assert.equal(component.handleMouse(pressEvent()), undefined);
  assert.deepEqual(onScrolls, []);
});

test("PeekOverlayComponent: scrolled rendering shows an older window, the newest slides off, Down re-follows", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const onScrolls: number[] = [];
  const { component } = mount(
    jobRef,
    { getTranscript: scrollTranscript, onScroll: (o) => onScrolls.push(o) },
    scrollKeybindings,
  );

  const follow = component.render(80).join("\n");
  assert.match(follow, /line 30/); // the live tail
  assert.match(follow, /\u0028\+6 earlier\u0029/);

  component.handleInput("up"); // offset 1: the window slides one line up
  const scrolled = component.render(80).join("\n");
  assert.match(scrolled, /line 6\b/); // an older line became visible
  assert.doesNotMatch(scrolled, /line 30/); // the newest slid off
  assert.match(scrolled, /\u0028\+5 earlier\u0029/); // +5 hidden above the window
  assert.match(component.render(80).at(-2)!, /\u2191/); // the scroll hint shows once scrollable

  component.handleInput("down"); // back to 0: the live tail resumes
  assert.equal(onScrolls.at(-1), 0);
  assert.match(component.render(80).join("\n"), /line 30/);
});

test("PeekOverlayComponent: short body \u2014 footer has no scroll hint and Up stays in follow mode", () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const onScrolls: number[] = [];
  const { component } = mount(jobRef, { onScroll: (o) => onScrolls.push(o) }, scrollKeybindings);

  const frame = component.render(80);
  assert.doesNotMatch(frame.at(-2)!, /scroll/);
  component.handleInput("up");
  assert.deepEqual(onScrolls, [0]); // clamped at the (0) cap: still following
});

// --- createPeekManager ---

function fakePeekUi() {
  // The fake carries the main view's tool-expansion state, the same state
  // PeekManagerUi.getToolsExpanded/setToolsExpanded read and flip.
  let toolsExpanded = true;
  const calls: Array<{
    factory: (tui: unknown, theme: PeekTheme, keybindings: PeekKeybindings, done: (r: undefined) => void) => unknown;
    options: { overlay?: boolean; overlayOptions?: Record<string, unknown> };
  }> = [];
  const gates: Array<(value: undefined) => void> = [];
  // Generic signature mirrors the host's ExtensionUIContext.custom so the
  // fake is structurally assignable to PeekManagerUi.
  const ui = {
    custom: <T,>(
      factory: (tui: unknown, theme: PeekTheme, keybindings: PeekKeybindings, done: (result: T) => void) => unknown,
      options?: unknown,
    ): Promise<T> => {
      calls.push({
        factory: factory as unknown as typeof calls[number]["factory"],
        options: options as typeof calls[number]["options"],
      });
      return new Promise<T>((resolve) => gates.push(resolve as (value: undefined) => void));
    },
    notify: (_m: string, _level?: "info" | "warning" | "error") => {},
    theme,
    getToolsExpanded: () => toolsExpanded,
    setToolsExpanded: (expanded: boolean) => { toolsExpanded = expanded; },
  };
  // Assignment cast: the fake's property-typed custom has the host's
  // contravariant factory params, so it needs the cast to PeekManagerUi
  // (a method-syntax signature elsewhere avoids it; this object literal
  // cannot). The tests only exercise the fake, never the real TUI types.
  return { ui: ui as unknown as PeekManagerUi, calls, gates };
}

function settleMicrotasks(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

test("createPeekManager: open with no UI returns false and never calls custom", () => {
  const manager = createPeekManager({ getUi: () => undefined, now: () => 0, schedule: () => 0, cancel: () => {} });
  const job = runningJob();

  assert.equal(manager.open(job, () => job, () => undefined), false);
});

test("createPeekManager: open returns before custom resolves (fire-and-forget), always fullscreen", () => {
  const { ui, calls, gates } = fakePeekUi();
  const manager = createPeekManager({ getUi: () => ui, now: () => 0, schedule: () => 0, cancel: () => {} });
  const job = runningJob();

  // The custom promise is still pending here — open() must already have
  // returned true, having only scheduled the overlay.
  assert.equal(manager.open(job, () => job, () => undefined), true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].options.overlay, true);
  assert.equal(calls[0].options.overlayOptions!.width, "100%");
  assert.equal(calls[0].options.overlayOptions!.maxHeight, "100%");
  assert.equal(calls[0].options.overlayOptions!.margin, 0);
  assert.equal(gates.length, 1);
});

test("createPeekManager: a close never reopens — one ctx.ui.custom call per open", async () => {
  const { ui, calls, gates } = fakePeekUi();
  const manager = createPeekManager({ getUi: () => ui, now: () => 0, schedule: () => 0, cancel: () => {} });
  const job = runningJob();
  manager.open(job, () => job, () => undefined);

  // Mount the window and close it: closing is the only outcome now, so
  // nothing reopens and the manager holds no component afterwards.
  calls[0].factory({ requestRender: () => {} }, theme, keybindings, (r) => gates[0](r));
  gates[0](undefined);
  await settleMicrotasks();

  assert.equal(calls.length, 1);
  assert.equal(gates.length, 1);
});

test("createPeekManager: a rejected custom promise takes the warn path", async () => {
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (m: unknown) => warnings.push(String(m));
  try {
    const ui = {
      custom: () => Promise.reject(new Error("overlay exploded")),
      notify: (_m: string, _level?: "info" | "warning" | "error") => {},
      theme,
      // Structural stubs: PeekManagerUi requires the tool-expansion pair,
      // though the rejection path never reaches them.
      getToolsExpanded: () => true,
      setToolsExpanded: (_expanded: boolean) => {},
    };
    const manager = createPeekManager({ getUi: () => ui, now: () => 0, schedule: () => 0, cancel: () => {} });
    const job = runningJob();
    manager.open(job, () => job, () => undefined);

    await settleMicrotasks();

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], new RegExp(`^${WARN_PREFIX}`));
    assert.match(warnings[0], /overlay exploded/);
  } finally {
    console.warn = originalWarn;
  }
});

test("createPeekManager: close stops the live window's pulse idempotently, without resolving done", () => {
  const { ui, calls, gates } = fakePeekUi();
  const scheduler = fakeScheduler();
  const manager = createPeekManager({ getUi: () => ui, now: () => 0, schedule: scheduler.schedule, cancel: scheduler.cancel });
  const job = runningJob();
  manager.open(job, () => job, () => undefined);

  // Mounting via the factory starts the component's pulse on the manager's
  // own schedule/cancel pair — that is what close() has to stop.
  calls[0].factory({ requestRender: () => {} }, theme, keybindings, (r) => gates[0](r));
  assert.equal(scheduler.pendingCount(), 1);

  manager.close();
  manager.close(); // idempotent

  assert.equal(scheduler.pendingCount(), 0);
  assert.equal(gates.length, 1); // done() never fired
});

// --- createPeekManager scroll persistence ---

const componentShape = (component: unknown) =>
  component as {
    render(width: number): string[];
    handleInput(data: string): void;
    handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined;
  };

test("createPeekManager: close() resets the scroll offset for the next open too", async () => {
  const { ui, calls, gates } = fakePeekUi();
  const manager = createPeekManager({ getUi: () => ui, now: () => 0, schedule: () => 0, cancel: () => {} });
  const job = runningJob();
  manager.open(job, () => job, scrollTranscript);
  const first = componentShape(calls[0].factory({ requestRender: () => {} }, theme, keybindings, (r) => gates[0](r)));
  first.render(80);
  first.handleMouse(wheelEvent(-2));

  manager.close();
  manager.open(job, () => job, scrollTranscript);
  assert.equal(calls.length, 2);
  const second = componentShape(calls[1].factory({ requestRender: () => {} }, theme, keybindings, (r) => gates[1](r)));
  const frame = second.render(80).join("\n");
  assert.match(frame, /line 30/); // following again, not the scrolled affordance
  assert.doesNotMatch(frame, /\u0028\+2 earlier\u0029/); // the scrolled offset did not leak
});

// --- createPeekManager tool-expansion toggle wiring ---

test("createPeekManager: onToggleTools flips the ui's tool expansion through the main-view toggle, per press", () => {
  const { ui, calls, gates } = fakePeekUi();
  const manager = createPeekManager({ getUi: () => ui, now: () => 0, schedule: () => 0, cancel: () => {} });
  const job = runningJob();
  manager.open(job, () => job, () => undefined);

  // Mount the window and press the expansion key twice: each press routes
  // through onToggleTools to ui.setToolsExpanded(!ui.getToolsExpanded()).
  let doneInvoked = false;
  const component = componentShape(
    calls[0].factory({ requestRender: () => {} }, theme, keybindings, (r) => {
      doneInvoked = true;
      gates[0](r);
    }),
  );

  component.handleInput("ctrl+o");
  assert.equal(ui.getToolsExpanded(), false); // flipped off (default true)
  component.handleInput("ctrl+o");
  assert.equal(ui.getToolsExpanded(), true); // and back on

  assert.equal(doneInvoked, false); // done() never fired: the window stays open
});

// --- thinking tail across segments ---

test("buildPeekLines: several thinking entries each render their whole block, in their own position", () => {
  const transcript = state([
    entry({ kind: "thinking", content: lines(3, "alpha") }),
    entry({ kind: "thinking", content: lines(2, "beta") }),
  ]);
  const frame = buildPeekLines(runningJob(), transcript, 1_000, theme, 80).join("\n");

  assert.match(frame, /<dim>alpha 1<\/dim>/);
  assert.match(frame, /<dim>beta 2<\/dim>/);
  assert.ok(frame.indexOf("alpha 1") < frame.indexOf("beta 2")); // render order is block order
});

// --- wrap cache + frame cache ---

function mixedTranscript(n: number, firstDropped = 0): TranscriptState {
  const entries: TranscriptEntry[] = [];
  for (let i = 0; i < n; i += 1) {
    entries.push(entry({ kind: "text", content: `text ${i} ${"word ".repeat(30)}` }));
    entries.push(entry({ kind: "thinking", content: lines(3, `think${i}`) }));
    entries.push(entry({
      kind: "tool",
      toolCallId: `t${i}`,
      label: `read f${i}`,
      result: { ok: true, content: `result ${i} ${"word ".repeat(10)}`, durationMs: 5 },
    }));
  }
  return state(entries.slice(firstDropped), { currentText: "live tail", currentThinking: "live thought", dropped: firstDropped });
}

function countingTheme() {
  const calls = { n: 0 };
  const t: PeekTheme = { fg: (c, text) => { calls.n += 1; return `<${c}>${text}</${c}>`; } };
  return { theme: t, calls };
}

function mountStable(
  jobRef: { current: JobSnapshot | undefined },
  tr: { current: TranscriptState | undefined },
  opts: {
    clock?: { t: number };
    prefs?: { current: PeekRenderPrefs | undefined };
    theme?: PeekTheme;
    history?: SessionHistory;
  } = {},
) {
  const scheduler = fakeScheduler();
  const { tui, renders } = fakeTui();
  const clock = opts.clock ?? { t: 1_000 };
  const component = new PeekOverlayComponent(tui, opts.theme ?? theme, keybindings, () => {}, {
    getJob: () => jobRef.current,
    getTranscript: () => tr.current,
    now: () => clock.t,
    schedule: scheduler.schedule,
    cancel: scheduler.cancel,
    getPrefs: () => opts.prefs?.current,
    history: opts.history,
  });
  let handle = 1;
  return { component, renders, clock, scheduler, tick: () => scheduler.fire(handle++), pending: () => scheduler.pendingCount() };
}

test("PeekOverlayComponent render: wrap cache gives the same frames as uncached buildPeekLines across width changes", () => {
  const tr = { current: mixedTranscript(40) as TranscriptState | undefined };
  const job = runningJob();
  const { component } = mountStable({ current: job }, tr);

  for (const width of [80, 50, 80, 120, 50]) {
    assert.deepEqual(
      component.render(width),
      buildPeekLines(job, tr.current, 1_000, theme, width, undefined, { offset: 0 }),
      `width ${width}`,
    );
  }
});

test("PeekOverlayComponent render: head eviction keeps frames equal to uncached and the wrap cache bounded", () => {
  const full = mixedTranscript(40);
  const trimmed = mixedTranscript(40, 20);
  const tr = { current: full as TranscriptState | undefined };
  const job = runningJob();
  const { component } = mountStable({ current: job }, tr);
  const cacheSize = () => (component as unknown as { wrapCache: { size(): number } }).wrapCache.size();

  component.render(80);
  const before = cacheSize();
  tr.current = trimmed;
  assert.deepEqual(component.render(80), buildPeekLines(job, trimmed, 1_000, theme, 80, undefined, { offset: 0 }));

  // One wrap per live entry, whatever its kind: a tool result is cached too
  // (at its indented width), so the bound is the transcript's own size.
  const live = trimmed.entries.length;
  assert.ok(cacheSize() <= live, `cache ${cacheSize()} > live entries ${live}`);
  assert.ok(cacheSize() < before);
});

test("PeekOverlayComponent render: toolsExpanded false -> true matches uncached output both times", () => {
  const tr = { current: mixedTranscript(5) as TranscriptState | undefined };
  const job = runningJob();
  const prefs = { current: { toolsExpanded: false } as PeekRenderPrefs | undefined };
  const { component } = mountStable({ current: job }, tr, { prefs });

  const collapsed = component.render(80);
  assert.deepEqual(collapsed, buildPeekLines(job, tr.current, 1_000, theme, 80, { toolsExpanded: false }, { offset: 0 }));
  prefs.current = { toolsExpanded: true };
  const expanded = component.render(80);
  assert.deepEqual(expanded, buildPeekLines(job, tr.current, 1_000, theme, 80, { toolsExpanded: true }, { offset: 0 }));
  assert.notDeepEqual(collapsed, expanded);
});

test("PeekOverlayComponent render: a mount seeded with hideThinking renders no thinking", () => {
  const tr = { current: state([entry({ kind: "thinking", content: "secret thought\nsecond thought" })]) as TranscriptState | undefined };
  const shown = mountStable({ current: runningJob() }, tr);
  const hidden = mountStable({ current: runningJob() }, tr, { prefs: { current: { hideThinking: true } } });

  assert.match(shown.component.render(80).join("\n"), /second thought/);
  assert.doesNotMatch(hidden.component.render(80).join("\n"), /second thought/);
});

test("PeekOverlayComponent render: a scrolled short body rendered twice does not duplicate the elision or result line", () => {
  const result = { agent: "scout", task: "t", durationMs: 1, status: "success" as const };
  const job = runningJob({ state: { status: "completed", settledAt: 1_000, result } });
  const tr = { current: state([entry({ kind: "text", content: "short" })], { dropped: 3 }) as TranscriptState | undefined };
  const { component } = mountStable({ current: job }, tr);

  const first = component.render(80);
  const second = component.render(80);
  assert.deepEqual(second, first);
  assert.deepEqual(first, buildPeekLines(job, tr.current, 1_000, theme, 80, undefined, { offset: 0 }));
  assert.equal(first.filter((l) => l.includes("earlier")).length, 1);
  assert.equal(first.filter((l) => l.includes("(+3 earlier)")).length, 1);
});

test("PeekOverlayComponent render: a cached frame is returned as a copy and survives caller mutation", () => {
  const tr = { current: mixedTranscript(2) as TranscriptState | undefined };
  const { component } = mountStable({ current: runningJob() }, tr);
  const first = component.render(80);
  const snapshot = [...first];
  first.length = 0;
  assert.deepEqual(component.render(80), snapshot);
});

test("PeekOverlayComponent render: same key and width reuse the frame; another width or invalidate() recomputes", () => {
  const { theme: counting, calls } = countingTheme();
  const tr = { current: mixedTranscript(3) as TranscriptState | undefined };
  const { component } = mountStable({ current: runningJob() }, tr, { theme: counting });

  component.render(80);
  const afterFirst = calls.n;
  component.render(80);
  assert.equal(calls.n, afterFirst); // cache hit: no theming at all

  component.render(100);
  assert.ok(calls.n > afterFirst);

  const afterWidth = calls.n;
  component.invalidate();
  component.render(100);
  assert.ok(calls.n > afterWidth);
});

test("PeekOverlayComponent tick: nothing changed -> no requestRender and the pulse is rescheduled", () => {
  const tr = { current: mixedTranscript(2) as TranscriptState | undefined };
  const { component, renders, tick, pending } = mountStable({ current: runningJob() }, tr);
  component.render(80);

  tick();

  assert.equal(renders.length, 0);
  assert.equal(pending(), 1);
});

test("PeekOverlayComponent tick: a changed transcript requests exactly one render", () => {
  const tr = { current: mixedTranscript(2) as TranscriptState | undefined };
  const { component, renders, tick, pending } = mountStable({ current: runningJob() }, tr);
  component.render(80);

  tr.current = { ...tr.current!, currentText: "more" };
  tick();

  assert.equal(renders.length, 1);
  assert.equal(pending(), 1);
});

test("PeekOverlayComponent tick: crossing a second boundary requests one render, staying within it requests none", () => {
  const tr = { current: mixedTranscript(2) as TranscriptState | undefined };
  const { component, renders, clock, tick } = mountStable({ current: runningJob() }, tr);
  component.render(80); // elapsed bucket 1 (now 1_000, startedAt 0)

  clock.t = 1_500;
  tick();
  assert.equal(renders.length, 0);

  clock.t = 2_000;
  tick();
  assert.equal(renders.length, 1);
});

test("PeekOverlayComponent render: a thinking flip drops the cached frame \u2014 the next render recomputes instead of replaying it", () => {
  const { theme: counting, calls } = countingTheme();
  const tr = { current: thinkingTranscript() as TranscriptState | undefined };
  const { component } = mountStable({ current: runningJob() }, tr, { theme: counting });

  component.render(80);
  const afterFirst = calls.n;
  component.handleInput("ctrl+t");
  const afterFlip = component.render(80);

  assert.ok(calls.n > afterFirst, "the cached frame must not survive the flip");
  assert.doesNotMatch(afterFlip.join("\n"), /second thought/);
});

test("PeekOverlayComponent tick: a new usage reference requests one render", () => {
  const tr = { current: mixedTranscript(2) as TranscriptState | undefined };
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const { component, renders, tick } = mountStable(jobRef, tr);
  component.render(80);

  const usage = { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0, isSubscription: false, context: undefined };
  jobRef.current = runningJob({ progress: { agent: "scout", runningTools: [], history: [], done: false, usage } });
  tick();

  assert.equal(renders.length, 1);
});

// --- PeekOverlayComponent history (scroll-back into the child session) ---

// A pager whose pages the test resolves by hand: the in-flight window is what
// the window's own de-duplication must observe, so page() never settles on its
// own.
function fakeHistory() {
  const calls: Array<{ skipFromEnd: number; count: number }> = [];
  const pending: Array<(page: HistoryPage | undefined) => void> = [];
  const history: SessionHistory = {
    page: (skipFromEnd, count) => {
      calls.push({ skipFromEnd, count });
      return new Promise<HistoryPage | undefined>((resolve) => pending.push(resolve));
    },
  };
  return {
    history,
    calls,
    resolvePage(index: number, page: HistoryPage | undefined) {
      pending[index]?.(page);
    },
  };
}

// Lets the microtask chain of a resolved page run.
function flushPage(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

// The transcript shape the ring produces: entries[0].seq is the count of the
// entries already dropped (seq = dropped + index), which is the watermark the
// history entry numbers count down from.
function ringState(texts: readonly string[], dropped: number): TranscriptState {
  return state(
    texts.map((content, i) => ({ kind: "text", content, seq: dropped + i }) as TranscriptEntry),
    { dropped },
  );
}

// Six 5-line entries over a ring that already dropped ten: the body is 30
// lines, so the scroll cap is 6 — the top of the transcript is where the
// window has to ask for a page.
function ringTranscript(): TranscriptState {
  return ringState(Array.from({ length: 6 }, (_, i) => lines(5, `memory ${i + 1}`)), 10);
}

// A page of two 5-line entries, oldest first: ten lines a prepend adds.
function olderPage(reachedStart = false): HistoryPage {
  return {
    entries: [
      { kind: "text", content: lines(5, "older a") },
      { kind: "text", content: lines(5, "older b") },
    ],
    reachedStart,
  };
}

// Up, Up, ... to the top of the body (cap 6 for ringTranscript).
function reachTop(component: PeekOverlayComponent, presses = 6): void {
  for (let i = 0; i < presses; i += 1) component.handleInput("up");
}

// T45
test("PeekOverlayComponent history: reaching the top asks the pager for the older page and never duplicates the load in flight", async () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const fake = fakeHistory();
  const { component } = mount(jobRef, { getTranscript: ringTranscript, history: fake.history }, scrollKeybindings);
  component.render(80); // cap = 30 - 24 = 6

  // Five presses stay inside what memory holds: nothing older to fetch yet.
  reachTop(component, 5);
  assert.equal(fake.calls.length, 0);

  // The sixth reaches the top: the page older than the six in-memory entries.
  component.handleInput("up");
  assert.equal(fake.calls.length, 1);
  assert.equal(fake.calls[0].skipFromEnd, 6); // the entries memory already covers
  assert.ok(fake.calls[0].count >= 24, `page of ${fake.calls[0].count} entries is smaller than the window`);

  // Still in flight: further presses at the top wait for the page instead of
  // stacking a second request.
  reachTop(component, 3);
  assert.equal(fake.calls.length, 1);

  // Once it lands, the pager's own cursor continues towards the past.
  fake.resolvePage(0, olderPage());
  await flushPage();
  component.handleInput("up");
  assert.deepEqual(fake.calls.map((call) => call.skipFromEnd), [6, 0]);
});

// T46
test("PeekOverlayComponent history: a resolved page is prepended above the window and the offset grows by the lines it added", async () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const fake = fakeHistory();
  const transcript = ringTranscript();
  const { component } = mount(jobRef, { getTranscript: () => transcript, history: fake.history }, scrollKeybindings);
  const scrollOffset = () => (component as unknown as { scrollOffset: number }).scrollOffset;

  component.render(80); // cap = 30 - 24 = 6
  reachTop(component); // six presses: offset 6 = cap, the page is asked for
  assert.equal(fake.calls.length, 1);
  const atTop = component.render(80);
  assert.equal(scrollOffset(), 6);
  assert.match(atTop.join("\n"), /\(\+10 earlier\)/); // ten ring entries are not in memory

  fake.resolvePage(0, olderPage());
  await flushPage();

  const after = component.render(80);
  // The ten prepended lines sit above the window, so the offset grows by them:
  // the reader keeps the view they had instead of it jumping.
  assert.equal(scrollOffset(), 16);
  assert.equal(after.length, atTop.length); // the window still holds the same number of lines
  // History renders first, oldest entry first, and memory follows it in order.
  assert.match(after.join("\n"), /older a 1/);
  assert.match(after.join("\n"), /older b 1/);
  assert.match(after.join("\n"), /memory 1 1/);
  assert.ok(after.join("\n").indexOf("older a 1") < after.join("\n").indexOf("memory 1 1"));
  // Two of the ten dropped entries are now loaded, so the marker counts eight.
  assert.match(after.join("\n"), /\(\+8 earlier\)/);
});

// T47
test("PeekOverlayComponent history: a page that reaches the start of the file drops the elision line", async () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const fake = fakeHistory();
  const transcript = ringTranscript();
  const { component } = mount(jobRef, { getTranscript: () => transcript, history: fake.history }, scrollKeybindings);

  component.render(80);
  reachTop(component);
  assert.equal(fake.calls.length, 1);
  assert.match(component.render(80).join("\n"), /\(\+10 earlier\)/); // the ring's own count

  // The page reports the start of the file: nothing older exists, so the
  // marker must not claim that something does.
  fake.resolvePage(0, olderPage(true));
  await flushPage();

  const after = component.render(80).join("\n");
  assert.doesNotMatch(after, /earlier/);
  assert.match(after, /older a 1/); // the page itself still renders
});

// T48
test("PeekOverlayComponent history: without a pager the window is exactly the memory-only frame", () => {
  const job = runningJob();
  const transcript = ringTranscript();
  const { component, renders } = mount({ current: job }, { getTranscript: () => transcript }, scrollKeybindings);

  component.render(80); // cap = 6
  // Reaching the top and pressing past it changes nothing: there is no file to
  // page, so the window keeps scrolling the transcript alone.
  reachTop(component, 8);
  const frame = component.render(80);

  assert.deepEqual(frame, buildPeekLines(job, transcript, 1_000, theme, 80, undefined, { offset: 6 }));
  assert.match(frame.join("\n"), /\(\+10 earlier\)/); // the ring's own count stands
  assert.equal(renders.length, 0); // and no render was ever requested on its own
  assert.deepEqual(component.render(80), frame);
});

// T49
test("PeekOverlayComponent history: loaded entries are numbered down from the watermark and never collide with the in-memory seqs", async () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const fake = fakeHistory();
  // Two in-memory entries over a ring that already dropped a hundred: their
  // seqs are 100 and 101, so the watermark every loaded entry counts down from
  // is 100.
  const transcript = ringState(["memory one", "memory two"], 100);
  const { component } = mount(jobRef, { getTranscript: () => transcript, history: fake.history }, scrollKeybindings);
  const cache = () => (component as unknown as { wrapCache: EntryWrapCache }).wrapCache;
  const cached = () => cache().size();

  component.render(80); // two body lines: the top is offset 0
  component.handleInput("up");
  assert.equal(fake.calls.length, 1);
  fake.resolvePage(0, {
    entries: [
      { kind: "text", content: "older a" },
      { kind: "text", content: "older b" },
      { kind: "text", content: "older c" },
    ],
    reachedStart: false,
  });
  await flushPage();

  const frame = component.render(80);
  assert.match(frame.join("\n"), /older c/);
  // One wrap per rendered entry: the three loaded ones hold their own seqs, so
  // nothing of the in-memory wraps was overwritten.
  assert.equal(cached(), 5);
  // A recompute (another width) hands the same frame back: the numbering is
  // stable across renders, so the cache stays valid.
  component.render(60);
  assert.deepEqual(component.render(80), frame);
  assert.equal(cached(), 5);

  // The numbering is readable through the cache's own key space: everything
  // loaded sits BELOW the watermark, ...
  cache().prune(100);
  assert.equal(cached(), 2);
  // ... and exactly three below it, one per loaded entry: the oldest is the
  // watermark minus three, so pruning at it drops nothing.
  component.render(60); // refills the three loaded wraps
  assert.equal(cached(), 5);
  cache().prune(98);
  assert.equal(cached(), 4);
  cache().prune(97);
  assert.equal(cached(), 4);
});

// T50
test("PeekOverlayComponent history: a page that adds no lines still drops the cached frame", async () => {
  const fake = fakeHistory();
  const transcript = ringTranscript();
  const tr = { current: transcript as TranscriptState | undefined };
  const { theme: counting, calls } = countingTheme();
  const { component } = mountStable({ current: runningJob() }, tr, { theme: counting, history: fake.history });

  component.render(80); // cap = 6
  component.handleMouse(wheelEvent(-6)); // to the top: the page is asked for
  assert.equal(fake.calls.length, 1);
  const atTop = component.render(80);
  const themedAtTop = calls.n;
  assert.match(atTop.join("\n"), /\(\+10 earlier\)/);
  component.render(80);
  assert.equal(calls.n, themedAtTop); // cached: the frame above is the one drawn

  // A page with no entries that reaches the start of the file: it adds no
  // lines, but the marker the cached frame drew is no longer true.
  fake.resolvePage(0, { entries: [], reachedStart: true });
  await flushPage();

  const after = component.render(80);
  assert.ok(calls.n > themedAtTop, "the cached frame must not survive the page");
  assert.doesNotMatch(after.join("\n"), /earlier/);
});

// T51
test("PeekOverlayComponent history: a page that lands after dispose is discarded", async () => {
  const jobRef = { current: runningJob() as JobSnapshot | undefined };
  const fake = fakeHistory();
  const transcript = ringTranscript();
  const { component, renders, scheduler } = mount(
    jobRef,
    { getTranscript: () => transcript, history: fake.history },
    scrollKeybindings,
  );

  component.render(80);
  reachTop(component);
  assert.equal(fake.calls.length, 1);
  component.dispose();
  assert.equal(scheduler.pendingCount(), 0); // the pulse is already gone

  // The page arrives after the window closed: no render, no throw.
  fake.resolvePage(0, olderPage());
  await flushPage();

  assert.equal(renders.length, 0);
  // And nothing of it is kept: the closed window still shows memory alone.
  const frame = component.render(80).join("\n");
  assert.doesNotMatch(frame, /older a/);
  assert.match(frame, /\(\+10 earlier\)/);
});

// T53
test("buildPeekLines: the footer always offers the thinking toggle beside the scroll hint", () => {
  const long = buildPeekLines(runningJob(), state([entry({ kind: "text", content: lines(30) })]), 1_000, theme, 80);
  const longFooter = long.at(-2)!;
  assert.match(longFooter, /Esc\/q close/);
  assert.match(longFooter, /\u2191\/\u2193 scroll/); // the hint the footer already had
  assert.match(longFooter, /Ctrl\+T/); // and the window's own thinking toggle
  for (const line of long) assert.ok(visible(line).length <= 80);

  // A body that fits the window still advertises the toggle, without the
  // scroll hint it has nothing to offer.
  const short = buildPeekLines(runningJob(), state([entry({ kind: "text", content: "one line" })]), 1_000, theme, 80);
  assert.match(short.at(-2)!, /Ctrl\+T/);
  assert.doesNotMatch(short.at(-2)!, /scroll/);

  // The longer footer still fits the frame it is drawn in.
  for (const line of short) assert.ok(visible(line).length <= 80, `too wide: ${visible(line)}`);
});

// T41: the window's own header names the block, right after the elapsed column
// (where the reader already looks for how long the job has been going) and
// before the usage footer, which keeps its place at the tail.
test("buildHeader: an open question adds a '· waiting for answer' segment after the elapsed one and leaves the rest of the header alone", () => {
  const pending = runningJob({ callback: { asked: 1, answered: 0, pending: [{ id: "Q1001", question: "may I deploy now?", askedAt: 0, direction: "from-child" }] } });
  assert.equal(
    buildHeader(pending, 5_000, theme),
    "S1001 <accent>scout</accent> <accent>running</accent> \u00b7 5s \u00b7 waiting for answer",
  );

  const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, cost: 0.01, isSubscription: false, context: undefined };
  const withUsage = runningJob({
    callback: { asked: 1, answered: 0, pending: [{ id: "Q1001", question: "may I deploy now?", askedAt: 0, direction: "from-child" }] },
    progress: { agent: "scout", runningTools: [], history: [], done: false, usage },
  });
  assert.equal(
    buildHeader(withUsage, 5_000, theme),
    "S1001 <accent>scout</accent> <accent>running</accent> \u00b7 5s \u00b7 waiting for answer \u00b7 <dim>\u219110 \u21935 $0.010</dim>",
  );

  // Asked and answered, or never asked: byte-identical to the pre-question header.
  assert.equal(
    buildHeader(runningJob({ callback: { asked: 1, answered: 1 } }), 5_000, theme),
    "S1001 <accent>scout</accent> <accent>running</accent> \u00b7 5s",
  );
  assert.equal(buildHeader(runningJob(), 5_000, theme), "S1001 <accent>scout</accent> <accent>running</accent> \u00b7 5s");
});
