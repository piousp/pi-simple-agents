// Run: node --experimental-strip-types test/bench/peek.bench.ts
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PeekOverlayComponent, type PeekTheme } from "../../src/peek-window.ts";
import { createFileSessionHistory, type HistoryPage, type SessionHistory } from "../../src/session-history.ts";
import { createTranscriptSink, MAX_TRANSCRIPT_CHARS, type TranscriptSink } from "../../src/transcript.ts";
import type { JobSnapshot } from "../../src/background-jobs.ts";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { TuiMouseEvent } from "@earendil-works/pi-tui";

const theme: PeekTheme = { fg: (c, t) => `<${c}>${t}</${c}>` };
const ITER = 200;
const WIDTH = 80;

const ev = (e: unknown) => e as AgentSessionEvent;
const word = (n: number, tag: string) => `${tag} `.repeat(Math.ceil(n / (tag.length + 1))).slice(0, n);

// The v2 entry shape is one message BLOCK per entry, so every fixture is a
// stream of assistant messages: text_end/thinking_end are identity now, and a
// message's blocks are what becomes the transcript.
const textBlock = (text: string) => ({ type: "text", text });
const thinkingBlock = (thinking: string) => ({ type: "thinking", thinking });
const toolCallBlock = (id: string) => ({ type: "toolCall", id, name: "read", arguments: { path: `f${id}` } });
const messageEnd = (blocks: readonly unknown[]) =>
  ev({ type: "message_end", message: { role: "assistant", content: blocks } });
const toolEnd = (id: string, result: string) =>
  ev({ type: "tool_execution_end", toolCallId: id, toolName: "read", result, isError: false, durationMs: 12 });
const textDelta = (delta: string) => ev({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta } });

// One assistant message per iteration: text, thinking, text, and a tool call
// whose result lands when the message ends. 600 iterations push the ring past
// both caps (2000 entries, 512 000 chars), which is the state a live window
// actually renders.
function fullSink(): TranscriptSink {
  const sink = createTranscriptSink();
  for (let i = 0; i < 600; i++) {
    sink.onSessionEvent(messageEnd([
      textBlock(word(90, `a${i}`)),
      thinkingBlock(word(50, `th${i}`)),
      textBlock(word(90, `b${i}`)),
      toolCallBlock(`t${i}`),
    ]));
    sink.onSessionEvent(toolEnd(`t${i}`, word(200, `r${i}`)));
  }
  sink.onSessionEvent(textDelta("live streaming text ".repeat(10)));
  return sink;
}

// A ~2000-line tool result, the shape the live view now renders whole where
// the preview it replaced cut at 200 chars.
const BIG_RESULT_LINES = 2000;
function bigResultSink(): TranscriptSink {
  const sink = createTranscriptSink();
  sink.onSessionEvent(messageEnd([textBlock("reading the build log"), toolCallBlock("big")]));
  const lines: string[] = [];
  for (let i = 0; i < BIG_RESULT_LINES; i++) {
    lines.push(`[build] ${String(i).padStart(4, "0")} ${word(48, "line")}`);
  }
  sink.onSessionEvent(toolEnd("big", lines.join("\n")));
  return sink;
}

const job: JobSnapshot = {
  id: "S1",
  runId: "r1",
  startedAt: 0,
  task: { agent: "scout", task: "bench" },
  progress: { agent: "scout", runningTools: [], history: [], done: false },
  state: { status: "running" },
};

function makeComponent(sink: TranscriptSink, clock: { t: number }, history?: SessionHistory) {
  const pending: Array<() => void> = [];
  const counter = { renders: 0 };
  let comp: PeekOverlayComponent;
  const tui = { requestRender: () => { counter.renders++; comp.render(WIDTH); } };
  comp = new PeekOverlayComponent(tui, theme, { matches: () => false }, () => {}, {
    getJob: () => job,
    getTranscript: () => sink.snapshot(),
    now: () => clock.t,
    schedule: (fn) => { pending.push(fn); return pending.length; },
    cancel: () => {},
    history,
  });
  const fire = () => pending.pop()?.();
  return { comp, fire, counter };
}

function stats(samples: number[]): { median: number; p95: number } {
  const s = [...samples].sort((a, b) => a - b);
  return { median: s[Math.floor(s.length / 2)], p95: s[Math.min(s.length - 1, Math.floor(s.length * 0.95))] };
}

function time(fn: () => void): number {
  const t0 = performance.now();
  fn();
  return performance.now() - t0;
}

// Normalized wheel event as pi-tui would deliver it (negative delta = up).
const wheelEvent = (delta: number): TuiMouseEvent => ({
  type: "wheel",
  button: "none",
  x: 0,
  y: 0,
  screenX: 0,
  screenY: 0,
  width: WIDTH,
  height: 10,
  shift: false,
  alt: false,
  ctrl: false,
  wheelDelta: delta,
});

async function timeAsync(fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

const rows: string[] = [];
const fmt = (n: number) => n.toFixed(3).padStart(10);
function report(name: string, samples: number[], unit = "ms") {
  const { median, p95 } = stats(samples);
  rows.push(`${name.padEnd(46)} median ${fmt(median)} ${unit}   p95 ${fmt(p95)} ${unit}`);
}

// A persisted child session to page: the same message-block shapes
// src/session-history.ts replays, well past the in-memory ring so a page
// really walks back into the file.
const HISTORY_MESSAGES = 2600;
const STAMP = "2026-01-01T00:00:00.000Z";
const jsonlLine = (value: unknown) => JSON.stringify(value);
const assistantLine = (i: number) => jsonlLine({
  type: "message",
  id: `m${i}`,
  parentId: null,
  timestamp: STAMP,
  message: {
    role: "assistant",
    content: [textBlock(word(90, `h${i}`)), toolCallBlock(`h${i}`)],
    timestamp: 2,
  },
});
const toolResultLine = (i: number) => jsonlLine({
  type: "message",
  id: `t${i}`,
  parentId: null,
  timestamp: STAMP,
  message: { role: "toolResult", toolCallId: `h${i}`, toolName: "read", content: [textBlock(word(200, `hr${i}`))], isError: false, timestamp: 3 },
});

async function withSessionFile(run: (file: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "peek-bench-"));
  try {
    const lines: string[] = [jsonlLine({ type: "session", version: 3, id: "s-1", timestamp: STAMP, cwd: dir })];
    for (let i = 0; i < HISTORY_MESSAGES; i++) {
      lines.push(assistantLine(i), toolResultLine(i));
    }
    const file = join(dir, "session.jsonl");
    await writeFile(file, lines.join("\n") + "\n", "utf8");
    await run(file);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

// Warm-up (JIT) so the first-render case measures cold caches, not cold code.
{
  const w = makeComponent(fullSink(), { t: 1000 });
  for (let i = 0; i < 20; i++) w.comp.render(WIDTH);
  w.comp.dispose();
}

// (a) first render: fresh component each iteration
{
  const sink = fullSink();
  const samples: number[] = [];
  for (let i = 0; i < ITER; i++) {
    const { comp } = makeComponent(sink, { t: 1000 });
    samples.push(time(() => comp.render(WIDTH)));
    comp.dispose();
  }
  report("(a) first render", samples);
}

// (b) hot render, same state
{
  const { comp } = makeComponent(fullSink(), { t: 1000 });
  comp.render(WIDTH);
  const samples: number[] = [];
  for (let i = 0; i < ITER; i++) samples.push(time(() => comp.render(WIDTH)));
  report("(b) hot render, same state", samples);
  comp.dispose();
}

// (c) render after appending one entry (the append itself is not timed)
{
  const sink = fullSink();
  const { comp } = makeComponent(sink, { t: 1000 });
  comp.render(WIDTH);
  const samples: number[] = [];
  for (let i = 0; i < ITER; i++) {
    sink.onSessionEvent(messageEnd([textBlock(word(90, `n${i}`))]));
    samples.push(time(() => comp.render(WIDTH)));
  }
  report("(c) render after +1 entry", samples);
  comp.dispose();
}

// (d) width change on every render
{
  const { comp } = makeComponent(fullSink(), { t: 1000 });
  comp.render(WIDTH);
  const samples: number[] = [];
  for (let i = 0; i < ITER; i++) {
    const w = i % 2 === 0 ? WIDTH + 20 : WIDTH;
    samples.push(time(() => comp.render(w)));
  }
  report("(d) width change", samples);
  comp.dispose();
}

// (e) 40 pulse ticks (10 s of 250 ms) with no transcript changes; the fake
// requestRender counts calls and renders like the TUI would.
let renderCalls = 0;
{
  const samples: number[] = [];
  for (let i = 0; i < ITER; i++) {
    const clock = { t: 1000 };
    const { comp, fire, counter } = makeComponent(fullSink(), clock);
    comp.render(WIDTH);
    samples.push(time(() => {
      for (let k = 0; k < 40; k++) {
        clock.t += 250;
        fire();
      }
    }));
    renderCalls = counter.renders;
    comp.dispose();
  }
  report("(e) 40 ticks / 10 s, no changes (total)", samples);
  rows.push(`    requestRender calls in 40 ticks: ${renderCalls}`);
}

// (f) first render with a 2000-line tool result: the expanded result is
// wrapped and styled line by line, which is the cost the live view added.
{
  const sink = bigResultSink();
  const samples: number[] = [];
  for (let i = 0; i < ITER; i++) {
    const { comp } = makeComponent(sink, { t: 1000 });
    samples.push(time(() => comp.render(WIDTH)));
    comp.dispose();
  }
  report(`(f) first render, ${BIG_RESULT_LINES}-line result`, samples);
}

// pushEntry at the eviction ceiling: 600 more assistant messages on the full
// 2000-entry ring, so every one of them evicts a head entry.
{
  const perEvent: number[] = [];
  for (let run = 0; run < 20; run++) {
    const sink = fullSink();
    const ms = time(() => {
      for (let i = 0; i < 600; i++) sink.onSessionEvent(messageEnd([toolCallBlock(`x${i}`)]));
    });
    perEvent.push((ms * 1000) / 600);
  }
  report("pushEntry at eviction cap (per message)", perEvent, "µs");
}

await withSessionFile(async (file) => {
  // (g) page-back: the first page of 25 entries older than everything memory
  // holds, over a fresh pager (cold: it reads its first 64 KiB block).
  {
    const samples: number[] = [];
    for (let i = 0; i < ITER; i++) {
      const history = createFileSessionHistory(file);
      samples.push(await timeAsync(() => history.page(0, 25)));
    }
    report("(g) page-back, first page (25 entries)", samples);
  }

  // (h) page-back deeper: ten consecutive pages from one pager, walking
  // 250 entries towards the start of the file.
  {
    const samples: number[] = [];
    for (let i = 0; i < ITER; i++) {
      const history = createFileSessionHistory(file);
      samples.push(await timeAsync(async () => {
        for (let p = 0; p < 10; p++) await history.page(0, 25);
      }));
    }
    report("(h) page-back, 10 pages from one pager", samples);
  }

  // (i) the scroll-top path end to end: one wheel to the top of the in-memory
  // body, the pager answers, the page is prepended (its lines measured at the
  // last render width), and the window repaints with it.
  {
    const sink = fullSink();
    const samples: number[] = [];
    for (let i = 0; i < ITER; i++) {
      const pager = createFileSessionHistory(file);
      let inFlight: Promise<HistoryPage | undefined> | undefined;
      const { comp } = makeComponent(sink, { t: 1000 }, {
        page(skipFromEnd, count) {
          inFlight = pager.page(skipFromEnd, count);
          return inFlight;
        },
      });
      comp.render(WIDTH);
      samples.push(await timeAsync(async () => {
        comp.handleMouse(wheelEvent(-100_000));
        await (inFlight ?? Promise.resolve());
        comp.render(WIDTH);
      }));
      comp.dispose();
    }
    report("(i) scroll to top + one page + repaint", samples);
  }
});

console.log(`peek bench — ${ITER} iterations, width ${WIDTH}, MAX_TRANSCRIPT_CHARS=${MAX_TRANSCRIPT_CHARS}`);
console.log(rows.join("\n"));
