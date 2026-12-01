import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_LIST_DEPTH, createJobTreeHub, flattenJobTree, processJobTree, type JobTreeLinks } from "../../src/job-tree.ts";
import type { JobSnapshot } from "../../src/background-jobs.ts";

function snapshot(id: string): JobSnapshot {
  return {
    id,
    runId: `run-${id}`,
    startedAt: 1_000,
    task: { agent: "scout", task: `task ${id}` },
    progress: { agent: "scout", runningTools: [], history: [], done: false },
    state: { status: "running" },
  };
}

// A links fake keyed by job id: job `S1` owns the child dir `dir:S1`, and the
// snapshots that dir published are the ones the test handed in.
function linksOf(subs: Record<string, readonly JobSnapshot[]>): JobTreeLinks {
  const byDir = new Map(Object.entries(subs).map(([jobId, list]) => [`dir:${jobId}`, list]));
  return {
    childDirOf: (jobId) => (byDir.has(`dir:${jobId}`) ? `dir:${jobId}` : undefined),
    snapshotsOf: (childDir) => byDir.get(childDir),
  };
}

// --- mintJobId ---

test("mintJobId: two sessions of one hub take their ids from one counter, from S1001 up", () => {
  const hub = createJobTreeHub();
  const parent = hub.openSession();
  const child = hub.openSession();
  assert.notEqual(parent, child);
  assert.equal(hub.mintJobId(), "S1001");
  assert.equal(hub.mintJobId(), "S1002");
  assert.equal(hub.mintJobId(), "S1003");
  // The first job number is the seam a test needs to keep ids out of the
  // already-minted range.
  assert.equal(createJobTreeHub(2001).mintJobId(), "S2001");
  assert.equal(hub.mintJobId(), "S1004");
});

// --- attach ---

test("attach: claims a child dir only while a note waits for it, and a repeat claim stays true", () => {
  const hub = createJobTreeHub();
  const parent = hub.openSession();
  const child = hub.openSession();

  assert.equal(child.attach(undefined), false);
  assert.equal(child.attach("dir:S1001"), false);

  parent.noteChild("S1001", "dir:S1001");
  assert.equal(child.attach("dir:S1001"), true);
  assert.equal(child.attach("dir:S1001"), true);

  // The handshake already happened: a note swept afterwards must not un-attach
  // the session that won it.
  parent.sweepNotes(new Set());
  assert.equal(child.attach("dir:S1001"), true);
});

// --- publish ---

test("publish: stores the last list for the attached dir and notifies every subscriber", (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const hub = createJobTreeHub();
  const parent = hub.openSession();
  parent.noteChild("S1001", "dir:S1001");
  const child = hub.openSession();
  assert.equal(child.attach("dir:S1001"), true);

  let notifications = 0;
  // Registered before the counting one: a publish that lets it through proves
  // one throwing subscriber cannot silence the rest.
  hub.subscribe(() => {
    throw new Error("subscriber exploded");
  });
  const dispose = hub.subscribe(() => {
    notifications += 1;
  });

  child.publish([snapshot("S2001")]);
  const latest = [snapshot("S2002")];
  child.publish(latest);

  assert.equal(notifications, 2);
  assert.equal(warnings.mock.calls.length, 2);
  assert.deepEqual(parent.links().snapshotsOf("dir:S1001"), latest);

  dispose();
  child.publish([snapshot("S2003")]);
  assert.equal(notifications, 2);
});

// --- publish before attach ---

test("publish: before a successful attach it stores nothing and notifies nobody", () => {
  const hub = createJobTreeHub();
  let notifications = 0;
  hub.subscribe(() => {
    notifications += 1;
  });
  const parent = hub.openSession();
  parent.noteChild("S1001", "dir:S1001");
  const child = hub.openSession();

  child.publish([snapshot("S2001")]);
  assert.equal(notifications, 0);

  assert.equal(child.attach("dir:S1001"), true);
  assert.equal(child.links().snapshotsOf("dir:S1001"), undefined);
  assert.equal(notifications, 0);
});

// --- sweepNotes ---

test("sweepNotes: drops the notes of jobs that left the live set and keeps the rest", () => {
  const hub = createJobTreeHub();
  const parent = hub.openSession();
  const sibling = hub.openSession();
  parent.noteChild("S1001", "dir:a");
  parent.noteChild("S1002", "dir:b");
  sibling.noteChild("S1003", "dir:c");

  parent.sweepNotes(new Set(["S1002"]));

  assert.equal(parent.links().childDirOf("S1001"), undefined);
  assert.equal(parent.links().childDirOf("S1002"), "dir:b");
  // Another session's notes are not this sweep's to drop.
  assert.equal(sibling.links().childDirOf("S1003"), "dir:c");
});

// --- release ---

test("release: clears the session's notes, its attachment and what it published", () => {
  const hub = createJobTreeHub();
  let notifications = 0;
  hub.subscribe(() => {
    notifications += 1;
  });
  const parent = hub.openSession();
  const child = hub.openSession();
  parent.noteChild("S1001", "dir:S1001");
  child.noteChild("S1002", "dir:S1002");
  assert.equal(child.attach("dir:S1002"), true);
  const first = [snapshot("S2001")];
  child.publish(first);
  assert.equal(notifications, 1);

  child.release();

  assert.equal(child.links().childDirOf("S1002"), undefined);
  // Another session's notes are not this release's to drop.
  assert.equal(parent.links().childDirOf("S1001"), "dir:S1001");

  child.publish([snapshot("S2002")]);
  assert.equal(notifications, 1);
  // The parent's note still names this dir, so what was published here is what
  // must not survive: an empty branch under a live parent job otherwise stays.
  assert.equal(parent.links().snapshotsOf("dir:S1002"), undefined);
});

// --- flattenJobTree: own jobs (T8, written before T7 so its red is real) ---

test("flattenJobTree: an own job with no subtree carries no depth, foreign or deeper key", () => {
  const nodes = flattenJobTree([snapshot("S1001"), snapshot("S1002")], linksOf({}));

  assert.deepEqual(nodes.map((node) => node.id), ["S1001", "S1002"]);
  for (const node of nodes) {
    assert.equal(Object.hasOwn(node, "depth"), false);
    assert.equal(Object.hasOwn(node, "foreign"), false);
    assert.equal(Object.hasOwn(node, "deeper"), false);
  }
});

// --- flattenJobTree: nesting (T7) ---

test("flattenJobTree: a child session's jobs hang under their parent, newest first, cut at maxDepth", () => {
  const parent = snapshot("S1001");
  const other = snapshot("S1002");
  const newestChild = snapshot("S1003");
  const oldestChild = snapshot("S1004");
  const grandChild = snapshot("S1005");
  const greatGrandChild = snapshot("S1006");
  const links = linksOf({
    S1001: [newestChild, oldestChild],
    S1003: [grandChild],
    S1005: [greatGrandChild],
  });

  const nodes = flattenJobTree([parent, other], links, MAX_LIST_DEPTH);
  assert.deepEqual(nodes.map((node) => node.id), ["S1001", "S1003", "S1005", "S1004", "S1002"]);
  assert.deepEqual(nodes.slice(1, 4).map((node) => node.depth), [2, 3, 2]);
  assert.equal(nodes[1].foreign, true);
  assert.equal(nodes[2].foreign, true);
  // The level-3 node owns the cut, so its one child stays out.
  assert.equal(nodes[2].deeper, 1);
  // MAX_LIST_DEPTH is the default depth.
  assert.deepEqual(flattenJobTree([parent, other], links), nodes);

  // Cutting at 2 keeps the grandchildren out of the list and counts them on the
  // node that owns the cut level — every level below, not just the next one.
  const cut = flattenJobTree([parent], links, 2);
  assert.deepEqual(cut.map((node) => node.id), ["S1001", "S1003", "S1004"]);
  assert.equal(cut[1].deeper, 2);
});

// --- flattenJobTree: cycles (T9) ---

test("flattenJobTree: a cycle in the links terminates and never repeats a job", () => {
  const first = snapshot("S1001");
  const second = snapshot("S1002");

  const through = flattenJobTree([first], linksOf({ S1001: [second], S1002: [first] }));
  assert.deepEqual(through.map((node) => node.id), ["S1001", "S1002"]);

  const self = flattenJobTree([first], linksOf({ S1001: [first] }));
  assert.deepEqual(self.map((node) => node.id), ["S1001"]);
});

// --- processJobTree ---

test("processJobTree: one hub per process, and not a hub a caller created by hand", () => {
  const first = processJobTree();
  assert.equal(processJobTree(), first);
  assert.notEqual(createJobTreeHub(), first);
  // The id counter is process-wide too: the singleton keeps counting.
  assert.equal(first.mintJobId(), "S1001");
  assert.equal(processJobTree().mintJobId(), "S1002");
});
