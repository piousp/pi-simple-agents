// Probe run in a child process with --expose-gc.
//
// It reproduces the shape of extensions/index.ts: the repaint callback is a
// local constant handed to the tree session, captured by no other closure. The
// session must own it strongly; when it was a bare constant held only by a
// WeakRef in the hub, the collector took it seconds after startup and the
// widget stopped repainting for good, with no error anywhere.
//
// Prints one JSON line: { before, after, pushes }. `after > before` means the
// callback survived the collection.

import { createJobRegistry } from "../../src/background-jobs.ts";
import { createJobTreeHub } from "../../src/job-tree.ts";
import { createJobWidget } from "../../src/job-widget.ts";

const pushes: number[] = [];
let clock = 1_000;

const theme = { fg: (_color: string, text: string) => text };
const ui = {
  setWidget: (_key: string, lines: string[] | undefined) => {
    if (lines !== undefined) pushes.push(lines.length);
  },
  theme,
};

const hub = createJobTreeHub();
const session = hub.openSession();
const jobs = createJobRegistry({
  now: () => clock,
  mintJobId: hub.mintJobId,
  onSettled: () => {},
  onChange: (list) => session.publish(list),
});
const widget = createJobWidget({
  getUi: () => ui,
  now: () => clock,
  schedule: () => 0,
  cancel: () => {},
});

function install(): void {
  // Mirrors extensions/index.ts: a local constant, used only as the subscribe
  // argument and captured by no inner closure.
  const onTreeChange = () => {
    widget.refresh(session.listFor(jobs.list()));
  };
  session.subscribe(onTreeChange);
}

install();

function launch(task: string): void {
  clock += 1_000;
  jobs.start({ runId: `run-${task}`, task: { agent: "scout", task }, run: () => new Promise(() => {}) });
}

launch("first");
const before = pushes.length;

// The creating scope is unreachable from here on. A WeakRef is not collected in
// the same turn it was created, so the collection needs a later macrotask.
await new Promise((resolve) => setTimeout(resolve, 0));
const gc = (globalThis as unknown as { gc?: () => void }).gc;
gc?.();
gc?.();

launch("second");
const after = pushes.length;

console.log(JSON.stringify({ before, after, pushes }));
process.exit(0);
