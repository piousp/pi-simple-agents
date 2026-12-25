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

// --- mintQuestionId ---

test("mintQuestionId: the question counter starts at Q1001 for every hub, whatever job number the hub was seeded with", () => {
  const hub = createJobTreeHub(2001);
  assert.equal(typeof hub.mintQuestionId, "function");
  assert.equal(hub.mintJobId(), "S2001");
  assert.equal(hub.mintQuestionId(), "Q1001");
  assert.equal(hub.mintQuestionId(), "Q1002");
  // The job-number seed stays out of the question counter: a default hub takes
  // its question ids from the same Q1001.
  assert.equal(createJobTreeHub().mintQuestionId(), "Q1001");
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

  // The handshake already happened: a sweep that drops the note afterwards must
  // not un-attach the session that won it.
  parent.listFor([snapshot("S1002")]);
  assert.equal(child.attach("dir:S1001"), true);
});

// --- publish ---

test("publish: before attach it stores nothing and still notifies every subscriber", (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const hub = createJobTreeHub();
  const parent = hub.openSession();
  parent.noteChild("S1001", "dir:S1001");
  const child = hub.openSession();

  let notifications = 0;
  // Registered before the counting one: a publish that lets it through proves
  // one throwing subscriber cannot silence the rest.
  parent.subscribe(() => {
    throw new Error("subscriber exploded");
  });
  parent.subscribe(() => {
    notifications += 1;
  });

  child.publish([snapshot("S2001")]);

  assert.equal(notifications, 1);
  assert.equal(warnings.mock.calls.length, 1);
  // Nothing was stored, so the handshake that follows finds no list behind it.
  assert.equal(child.attach("dir:S1001"), true);
  assert.deepEqual(parent.listFor([snapshot("S1001")]).map((node) => node.id), ["S1001"]);
});

test("publish: after attach the list hangs under the job that launched it, newest first", () => {
  const hub = createJobTreeHub();
  const parent = hub.openSession();
  parent.noteChild("S1001", "dir:S1001");
  const child = hub.openSession();
  assert.equal(child.attach("dir:S1001"), true);

  let notifications = 0;
  const dispose = parent.subscribe(() => {
    notifications += 1;
  });

  child.publish([snapshot("S2001")]);
  child.publish([snapshot("S2002"), snapshot("S2003")]);

  assert.equal(notifications, 2);
  const nodes = parent.listFor([snapshot("S1001")]);
  assert.deepEqual(nodes.map((node) => node.id), ["S1001", "S2002", "S2003"]);
  assert.deepEqual(nodes.map((node) => node.level), [1, 2, 2]);

  dispose();
  child.publish([snapshot("S2004")]);
  assert.equal(notifications, 2);
});

// --- listFor: the sweep of notes ---

test("listFor: a job that left the live set stops hanging from its parent, and another session's notes stay", () => {
  const hub = createJobTreeHub();
  const parent = hub.openSession();
  const sibling = hub.openSession();
  const firstChild = hub.openSession();
  const secondChild = hub.openSession();
  parent.noteChild("S1001", "dir:S1001");
  sibling.noteChild("S1002", "dir:S1002");
  firstChild.attach("dir:S1001");
  firstChild.publish([snapshot("S2001")]);
  secondChild.attach("dir:S1002");
  secondChild.publish([snapshot("S2002")]);

  let notifications = 0;
  parent.subscribe(() => {
    notifications += 1;
  });

  assert.deepEqual(parent.listFor([snapshot("S1001")]).map((node) => node.id), ["S1001", "S2001"]);
  assert.equal(notifications, 0);

  // S1001 is gone from the live set, so the sweep drops its note and notifies.
  assert.deepEqual(parent.listFor([]).map((node) => node.id), []);
  assert.equal(notifications, 1);

  // Another session's notes are not this sweep's to drop.
  assert.deepEqual(sibling.listFor([snapshot("S1002")]).map((node) => node.id), ["S1002", "S2002"]);
  assert.equal(notifications, 1);
});

// --- dropChild ---

test("dropChild: the job's branch leaves the list and notifies; a job with no branch notifies nobody", () => {
  const hub = createJobTreeHub();
  const parent = hub.openSession();
  const child = hub.openSession();
  parent.noteChild("S1001", "dir:S1001");
  child.attach("dir:S1001");
  child.publish([snapshot("S2001")]);

  let notifications = 0;
  parent.subscribe(() => {
    notifications += 1;
  });

  assert.deepEqual(parent.listFor([snapshot("S1001")]).map((node) => node.id), ["S1001", "S2001"]);
  assert.equal(notifications, 0);

  parent.dropChild("S9999");
  assert.equal(notifications, 0);

  parent.dropChild("S1001");
  assert.equal(notifications, 1);
  assert.deepEqual(parent.listFor([snapshot("S1001")]).map((node) => node.id), ["S1001"]);

  // The note is gone, so there is nothing left to drop.
  parent.dropChild("S1001");
  assert.equal(notifications, 1);
});

// --- release ---

test("release: the list it published leaves the parent's tree, and the release notifies", () => {
  const hub = createJobTreeHub();
  const parent = hub.openSession();
  const child = hub.openSession();
  parent.noteChild("S1001", "dir:S1001");
  child.attach("dir:S1001");
  child.publish([snapshot("S2001")]);

  let notifications = 0;
  parent.subscribe(() => {
    notifications += 1;
  });

  assert.deepEqual(parent.listFor([snapshot("S1001")]).map((node) => node.id), ["S1001", "S2001"]);

  child.release();

  assert.equal(notifications, 1);
  // The parent's note still names this dir, so what was published here is what
  // must not survive: an empty branch under a live parent job otherwise stays.
  assert.deepEqual(parent.listFor([snapshot("S1001")]).map((node) => node.id), ["S1001"]);
});

test("release: the notes it owns stop hanging their branches, and a second release notifies nobody", () => {
  const hub = createJobTreeHub();
  const parent = hub.openSession();
  const grandChild = hub.openSession();
  // A live witness: the session being released is not the one counting.
  const witness = hub.openSession();
  parent.noteChild("S1001", "dir:S1001");
  grandChild.attach("dir:S1001");
  grandChild.publish([snapshot("S2001")]);
  assert.deepEqual(parent.listFor([snapshot("S1001")]).map((node) => node.id), ["S1001", "S2001"]);

  let notifications = 0;
  witness.subscribe(() => {
    notifications += 1;
  });

  parent.release();

  assert.equal(notifications, 1);
  assert.deepEqual(parent.listFor([snapshot("S1001")]).map((node) => node.id), ["S1001"]);

  parent.release();
  assert.equal(notifications, 1);
});

// --- subscribe ---

test("subscribe: the returned dispose stops the notifications it was part of", (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const hub = createJobTreeHub();
  const session = hub.openSession();

  let counted = 0;
  const disposeThrowing = session.subscribe(() => {
    throw new Error("subscriber exploded");
  });
  const disposeCounted = session.subscribe(() => {
    counted += 1;
  });

  session.publish([snapshot("S2001")]);
  assert.equal(counted, 1);
  assert.equal(warnings.mock.calls.length, 1);

  disposeCounted();
  session.publish([snapshot("S2002")]);
  assert.equal(counted, 1);
  assert.equal(warnings.mock.calls.length, 2);

  disposeThrowing();
  session.publish([snapshot("S2003")]);
  assert.equal(counted, 1);
  assert.equal(warnings.mock.calls.length, 2);
});

test("subscribe: a live session hears another session's publish, and release stops the hearing", () => {
  const hub = createJobTreeHub();
  const witness = hub.openSession();
  const other = hub.openSession();

  let notifications = 0;
  witness.subscribe(() => {
    notifications += 1;
  });

  other.publish([snapshot("S2001")]);
  assert.equal(notifications, 1);

  // Release clears the session's callbacks and takes it out of the registry
  // before anything else: nothing can repaint a session that is closing.
  witness.release();
  other.publish([snapshot("S2002")]);
  assert.equal(notifications, 1);
});

test("release: the release's own change reaches the other sessions but never the releasing one", () => {
  const hub = createJobTreeHub();
  const parent = hub.openSession();
  const child = hub.openSession();
  const witness = hub.openSession();
  parent.noteChild("S1001", "dir:S1001");
  child.attach("dir:S1001");
  child.publish([snapshot("S2001")]);

  let releasing = 0;
  let hearing = 0;
  parent.subscribe(() => {
    releasing += 1;
  });
  witness.subscribe(() => {
    hearing += 1;
  });

  // Dropping the branch is a change the rest of the tree must hear about —
  // the panel of the session that released it was cleared right before.
  parent.release();
  assert.equal(releasing, 0);
  assert.equal(hearing, 1);
});

// --- flattenJobTree: own jobs ---

test("flattenJobTree: an own job is level 1 and carries no hidden key", () => {
  const nodes = flattenJobTree([snapshot("S1001"), snapshot("S1002")], linksOf({}));

  assert.deepEqual(nodes.map((node) => node.id), ["S1001", "S1002"]);
  for (const node of nodes) {
    assert.equal(node.level, 1);
    assert.equal(Object.hasOwn(node, "hidden"), false);
  }
});

// --- flattenJobTree: nesting ---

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
  assert.deepEqual(nodes.map((node) => node.level), [1, 2, 3, 2, 1]);
  // The level-3 node owns the cut, so its one child stays out.
  assert.equal(nodes[2].hidden, 1);
  // MAX_LIST_DEPTH is the default level limit.
  assert.deepEqual(flattenJobTree([parent, other], links), nodes);

  // Cutting at 2 keeps the grandchildren out of the list and counts them on the
  // node that owns the cut level — every level below, not just the next one.
  const cut = flattenJobTree([parent], links, 2);
  assert.deepEqual(cut.map((node) => node.id), ["S1001", "S1003", "S1004"]);
  assert.equal(cut[1].hidden, 2);
});

test("flattenJobTree: hidden is absent from a node that has nothing under the cut", () => {
  const nodes = flattenJobTree([snapshot("S1001")], linksOf({ S1001: [snapshot("S1002")] }), MAX_LIST_DEPTH);

  assert.deepEqual(nodes.map((node) => node.level), [1, 2]);
  assert.equal(Object.hasOwn(nodes[0], "hidden"), false);
  assert.equal(Object.hasOwn(nodes[1], "hidden"), false);
});

// --- flattenJobTree: cycles ---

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
