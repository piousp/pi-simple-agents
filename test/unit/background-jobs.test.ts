import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createJobRegistry,
  createSettleBarrier,
  type InjectResult,
  type JobRegistry,
  type JobSnapshot,
  type LiveSessionApi,
  type LiveSessionSink,
  type SettledJob,
} from "../../src/background-jobs.ts";
import fs from "node:fs";
import type { AgentRunResult } from "../../src/run.ts";
import { createJobTreeHub } from "../../src/job-tree.ts";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

function asEvent(value: unknown): AgentSessionEvent {
  return value as AgentSessionEvent;
}

type JobIo = Parameters<Parameters<JobRegistry["start"]>[0]["run"]>[0];

function sampleRunResult(agent: string, task: string): AgentRunResult {
  return { agent, task, status: "success", finalText: "ok", durationMs: 1 };
}

// Deferred promise the test controls, so `run` settles only when the test says so.
function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeClock(start = 1_000) {
  let now = start;
  return { now: () => now, advance: (ms: number) => (now += ms) };
}

interface Harness {
  registry: JobRegistry;
  settled: SettledJob[];
  changes: (readonly JobSnapshot[])[];
  clock: ReturnType<typeof makeClock>;
}

function harness(maxRecent?: number): Harness {
  const clock = makeClock();
  const settled: SettledJob[] = [];
  const changes: (readonly JobSnapshot[])[] = [];
  // One hub per harness: the shared process hub's counter depends on what the
  // other tests already launched, so a fresh one keeps these ids known.
  const hub = createJobTreeHub();
  const registry = createJobRegistry({
    now: clock.now,
    onSettled: (job) => settled.push(job),
    onChange: (jobs) => changes.push(jobs),
    maxRecent,
    mintJobId: hub.mintJobId,
    mintQuestionId: hub.mintQuestionId,
  });
  return { registry, settled, changes, clock };
}

test("start: returns a running snapshot with a sequential id and copied tasks", () => {
  const { registry } = harness();
  const task = { agent: "scout", task: "find x" };
  const job1 = registry.start({ runId: "r1", task, run: () => new Promise(() => {}) });
  assert.equal(job1.id, "S1001");
  assert.equal(job1.state.status, "running");
  assert.deepEqual(job1.task, task);
  assert.deepEqual(job1.progress, { agent: task.agent, runningTools: [], history: [], done: false });

  const job2 = registry.start({ runId: "r2", task, run: () => new Promise(() => {}) });
  assert.equal(job2.id, "S1002");
});

test("start: announces the job once, so a live view paints it before any progress event", () => {
  const { registry, changes } = harness();
  const job = registry.start({ runId: "r1", task: { agent: "scout", task: "find x" }, run: () => new Promise(() => {}) });

  // The run has emitted nothing yet: the birth itself is what a view listens to.
  assert.equal(changes.length, 1);
  assert.deepEqual(changes[0].map((snapshot) => snapshot.id), [job.id]);
  assert.equal(changes[0][0].state.status, "running");
});

// The registry is the piece that has to stand on its own in a test: its minter
// arrives through its deps, so nothing in it may reach for the process-wide hub
// that a child session's copy of job-tree.ts owns.
test("registry: takes its ids from the injected minter, with no process-wide hub behind it", () => {
  const source = fs.readFileSync(new URL("../../src/background-jobs.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /import[^;]*from "\.\/job-tree\.ts"/);
});

// A question of either direction lands on its job's open list the same way, so
// the pending question is built and pushed in one place.
test("the open-question construction is written once", () => {
  const source = fs.readFileSync(new URL("../../src/background-jobs.ts", import.meta.url), "utf8");
  assert.equal(source.match(/record\.pending\.push\(/g)?.length, 1);
  assert.equal(source.match(/mintQuestionId\(\)/g)?.length, 1);
});

// Two registries of one process are what a parent session and its subagent
// session hold, so both take their minter from the same hub: one id space has
// to cover both, or two different jobs end up with the same id.
test("start: two registries on one hub's minter never mint the same id", () => {
  const shared = createJobTreeHub();
  const deps = {
    now: () => 1_000,
    onSettled: () => {},
    onChange: () => {},
    mintJobId: shared.mintJobId,
    mintQuestionId: shared.mintQuestionId,
  };
  const first = createJobRegistry(deps);
  const second = createJobRegistry(deps);
  const jobA = first.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => new Promise(() => {}) });
  const jobB = second.start({ runId: "r2", task: { agent: "scout", task: "y" }, run: () => new Promise(() => {}) });

  assert.deepEqual([jobA.id, jobB.id], ["S1001", "S1002"]);

  first.shutdown();
  second.shutdown();
});

// A registry built on its own hub's minter counts from that hub alone: this is
// what keeps a test's ids independent of the process and of the other tests.
test("start: a registry on its own hub's minter counts from that hub, isolated from another hub", () => {
  const hubA = createJobTreeHub();
  const hubB = createJobTreeHub();
  const first = createJobRegistry({ now: () => 1_000, onSettled: () => {}, onChange: () => {}, mintJobId: hubA.mintJobId, mintQuestionId: hubA.mintQuestionId });
  const second = createJobRegistry({ now: () => 1_000, onSettled: () => {}, onChange: () => {}, mintJobId: hubB.mintJobId, mintQuestionId: hubB.mintQuestionId });
  const launch = (registry: JobRegistry, runId: string) => registry.start({ runId, task: { agent: "scout", task: "x" }, run: () => new Promise(() => {}) });

  assert.equal(launch(first, "r1").id, "S1001");
  // The second hub's counter never saw the first registry's id, so it starts
  // over: ids of one id space are not ids of another.
  assert.equal(launch(second, "r1").id, "S1001");
  assert.equal(launch(first, "r2").id, "S1002");

  first.shutdown();
  second.shutdown();
});

test("start: a launch's session file reaches the snapshot, and an absent one leaves no property behind", () => {
  const { registry } = harness();
  const task = { agent: "scout", task: "find x" };
  // A known literal in childSessionDir's own convention
  // (<parent-without-ext>/<runId>/run-<N>/session.jsonl): the registry copies
  // the path its launch computed, it never derives one itself.
  const sessionFile = "/sessions/parent/scout-1/call-a/run-0/session.jsonl";
  try {
    const withFile = registry.start({ runId: "r1", task, sessionFile, run: () => new Promise(() => {}) });
    assert.equal(withFile.sessionFile, sessionFile);
    assert.equal(registry.get(withFile.id)?.sessionFile, sessionFile);

    // Absent, not present-and-undefined: a memory-only caller keeps the
    // snapshot's shape exactly as it was before the field existed.
    const withoutFile = registry.start({ runId: "r2", task, run: () => new Promise(() => {}) });
    assert.ok(!("sessionFile" in withoutFile));
  } finally {
    registry.shutdown();
  }
});

test("start: calls run exactly once, asynchronously, with a non-aborted signal", async () => {
  const { registry } = harness();
  let calls = 0;
  let sawSignal: AbortSignal | undefined;
  registry.start({
    runId: "r1",
    task: { agent: "scout", task: "x" },
    run: ({ signal }) => {
      calls += 1;
      sawSignal = signal;
      return Promise.resolve(sampleRunResult("scout", "x"));
    },
  });
  // run must not have been invoked synchronously inside start().
  assert.equal(calls, 0);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(calls, 1);
  assert.equal(sawSignal?.aborted, false);
});

test("tracker events update the snapshot's progress and call onChange", async () => {
  const { registry, changes } = harness();
  let tracker!: Parameters<Parameters<JobRegistry["start"]>[0]["run"]>[0]["tracker"];
  registry.start({
    runId: "r1",
    task: { agent: "scout", task: "x" },
    run: (io) => {
      tracker = io.tracker;
      return new Promise(() => {});
    },
  });
  await Promise.resolve();
  await Promise.resolve();

  tracker.onEvent({ type: "tool_start", toolCallId: "t1", toolName: "read", summary: "read foo" });
  const last = changes.at(-1)!;
  assert.equal(last[0].progress.history.length, 1);
  assert.equal(last[0].progress.runningTools.length, 1);

  tracker.markTaskDone();
  const afterDone = changes.at(-1)!;
  assert.equal(afterDone[0].progress.done, true);

  // Re-emitting after done is a no-op: createProgressTracker's own guard
  // (progress.ts) returns early without calling emit once a task is done.
  const beforeReemit = changes.length;
  tracker.onEvent({ type: "tool_start", toolCallId: "t2", toolName: "grep", summary: "grep bar" });
  assert.equal(changes.length, beforeReemit);
  assert.equal(changes.at(-1)![0].progress.runningTools.length, 0);
});

test("completion: run resolves -> completed, settledAt = now(), onSettled fires once, whenIdle resolves", async () => {
  const { registry, settled, clock } = harness();
  const d = deferred<AgentRunResult>();
  const job = registry.start({
    runId: "r1",
    task: { agent: "scout", task: "x" },
    run: () => d.promise,
  });
  await Promise.resolve();
  await Promise.resolve();

  clock.advance(500);
  const idle = registry.whenIdle();
  const result = sampleRunResult("scout", "x");
  d.resolve(result);
  await idle;

  assert.equal(settled.length, 1);
  const job1 = settled[0];
  assert.equal(job1.id, job.id);
  assert.equal(job1.state.status, "completed");
  assert.equal(job1.state.settledAt, 1_500);
  assert.deepEqual((job1.state as { result: AgentRunResult }).result, result);
  assert.equal(registry.hasRunning(), false);
});

test("crash: run rejects -> errored with toErrorMessage; start() itself never throws", async () => {
  const { registry, settled } = harness();
  const d = deferred<AgentRunResult>();
  registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => d.promise });
  await Promise.resolve();
  await Promise.resolve();

  d.reject(new Error("boom"));
  await registry.whenIdle();

  assert.equal(settled.length, 1);
  assert.equal(settled[0].state.status, "errored");
  assert.equal((settled[0].state as { error: string }).error, "boom");
});

test("failure: run resolves with an error result -> failed, run result retained", async () => {
  const { registry, settled } = harness();
  const result: AgentRunResult = { agent: "scout", task: "x", durationMs: 1, status: "error", error: "model not found" };
  const d = deferred<AgentRunResult>();
  registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => d.promise });
  await Promise.resolve();
  await Promise.resolve();

  d.resolve(result);
  await registry.whenIdle();

  assert.equal(settled.length, 1);
  assert.equal(settled[0].state.status, "failed");
  assert.deepEqual((settled[0].state as { result: AgentRunResult }).result, result);
});

test("failure: run throws synchronously -> failed, caught by start()", async () => {
  const { registry, settled } = harness();
  assert.doesNotThrow(() => {
    registry.start({
      runId: "r1",
      task: { agent: "scout", task: "x" },
      run: () => {
        throw new Error("sync boom");
      },
    });
  });
  await registry.whenIdle();
  assert.equal(settled.length, 1);
  assert.equal(settled[0].state.status, "errored");
  assert.equal((settled[0].state as { error: string }).error, "sync boom");
});

test("cancel: running -> cancelling, aborts the signal, onChange fires; resolves as cancelled not completed", async () => {
  const { registry, changes } = harness();
  let sawSignal!: AbortSignal;
  const d = deferred<AgentRunResult>();
  const job = registry.start({
    runId: "r1",
    task: { agent: "scout", task: "x" },
    run: ({ signal }) => {
      sawSignal = signal;
      return d.promise;
    },
  });
  await Promise.resolve();
  await Promise.resolve();

  const result = registry.cancel(job.id);
  assert.equal(result.kind, "cancelling");
  assert.equal(sawSignal.aborted, true);
  assert.equal(changes.at(-1)![0].state.status, "cancelling");

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
  const settledState = registry.list()[0].state;
  assert.equal(settledState.status, "cancelled");
  assert.equal((settledState as { reason: string }).reason, "user");
});

test("cancel: a second cancel does not abort again (idempotent)", async () => {
  const { registry } = harness();
  let abortCount = 0;
  const job = registry.start({
    runId: "r1",
    task: { agent: "scout", task: "x" },
    run: ({ signal }) => {
      signal.addEventListener("abort", () => (abortCount += 1));
      return new Promise(() => {});
    },
  });
  await Promise.resolve();
  await Promise.resolve();

  registry.cancel(job.id);
  registry.cancel(job.id);
  assert.equal(abortCount, 1);
});

test("cancel: cancelling an already-finished job returns not-running", async () => {
  const { registry } = harness();
  const job = registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => Promise.resolve(sampleRunResult("scout", "x")) });
  await registry.whenIdle();
  const result = registry.cancel(job.id);
  assert.equal(result.kind, "not-running");
});

test("cancel: unknown id returns not-found", () => {
  const { registry } = harness();
  const result = registry.cancel("S9999");
  assert.equal(result.kind, "not-found");
  assert.equal((result as { id: string }).id, "S9999");
});

test("cancelAll: marks cancelled jobs with reason 'system', distinct from a user cancel", async () => {
  const { registry } = harness();
  const d = deferred<AgentRunResult>();
  registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => d.promise });
  await Promise.resolve();
  await Promise.resolve();

  registry.cancelAll();
  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();

  const state = registry.list()[0].state;
  assert.equal(state.status, "cancelled");
  assert.equal((state as { reason: string }).reason, "system");
});

test("cancelAll: calling it again on an already-cancelling job does not emit a redundant onChange", async () => {
  const { registry, changes } = harness();
  registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => new Promise(() => {}) });
  await Promise.resolve();
  await Promise.resolve();

  registry.cancelAll();
  const changesAfterFirst = changes.length;
  registry.cancelAll(); // every job is already "cancelling" now
  assert.equal(changes.length, changesAfterFirst);
});

test("cancelAll: aborts every running job, keeps the registry open for future starts", async () => {
  const { registry, settled } = harness();
  const signals: AbortSignal[] = [];
  const d1 = deferred<AgentRunResult>();
  const d2 = deferred<AgentRunResult>();
  registry.start({
    runId: "r1",
    task: { agent: "scout", task: "x" },
    run: ({ signal }) => {
      signals.push(signal);
      return d1.promise;
    },
  });
  registry.start({
    runId: "r2",
    task: { agent: "scout", task: "y" },
    run: ({ signal }) => {
      signals.push(signal);
      return d2.promise;
    },
  });
  await Promise.resolve();
  await Promise.resolve();

  registry.cancelAll();
  assert.ok(signals.every((s) => s.aborted));

  d1.resolve(sampleRunResult("scout", "x"));
  d2.resolve(sampleRunResult("scout", "y"));
  await registry.whenIdle();
  assert.equal(settled.length, 2);

  // Registry still accepts new jobs after cancelAll.
  const job3 = registry.start({ runId: "r3", task: { agent: "scout", task: "z" }, run: () => Promise.resolve(sampleRunResult("scout", "x")) });
  assert.equal(job3.state.status, "running");
});

test("shutdown: aborts running jobs and suppresses onSettled/onChange for later settles; idempotent", async () => {
  const { registry, settled, changes } = harness();
  const d = deferred<AgentRunResult>();
  registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => d.promise });
  await Promise.resolve();
  await Promise.resolve();

  registry.shutdown();
  registry.shutdown(); // idempotent, must not throw

  const settledBefore = settled.length;
  const changesBefore = changes.length;
  d.resolve(sampleRunResult("scout", "x"));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(settled.length, settledBefore);
  assert.equal(changes.length, changesBefore);
});

test("shutdown: a whenIdle() caller waiting during shutdown still resolves once the job settles", async () => {
  const { registry } = harness();
  const d = deferred<AgentRunResult>();
  registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => d.promise });
  await Promise.resolve();
  await Promise.resolve();

  let idleResolved = false;
  const idle = registry.whenIdle().then(() => (idleResolved = true));

  registry.shutdown();
  assert.equal(idleResolved, false); // still running until the deferred settles

  d.resolve(sampleRunResult("scout", "x"));
  await idle;
  assert.equal(idleResolved, true);
});

test("list: newest first, retention drops the oldest finished job beyond maxRecent, running jobs are never dropped", async () => {
  const { registry } = harness(2);
  const d = deferred<AgentRunResult>();
  const stillRunning = registry.start({ runId: "r0", task: { agent: "scout", task: "keep-running" }, run: () => d.promise });

  for (let i = 1; i <= 3; i += 1) {
    registry.start({ runId: `r${i}`, task: { agent: "scout", task: `t${i}` }, run: () => Promise.resolve(sampleRunResult("scout", `t${i}`)) });
    // let each settle before starting the next, so ordering is deterministic
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  }

  const ids = registry.list().map((j) => j.id);
  // Running job always present; only the 2 most recent finished jobs kept (maxRecent=2).
  assert.ok(ids.includes(stillRunning.id));
  const finishedIds = ids.filter((id) => id !== stillRunning.id);
  assert.equal(finishedIds.length, 2);
  assert.deepEqual(finishedIds, ["S1004", "S1003"]); // newest first, S1002 dropped

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

test("list: default retention (no maxRecent override) keeps exactly the 50 most recent finished jobs", async () => {
  const { registry } = harness(); // no maxRecent override -> MAX_RECENT_JOBS default

  for (let i = 1; i <= 51; i += 1) {
    registry.start({ runId: `r${i}`, task: { agent: "scout", task: `t${i}` }, run: () => Promise.resolve(sampleRunResult("scout", `t${i}`)) });
    await new Promise((r) => setTimeout(r, 0));
    await new Promise((r) => setTimeout(r, 0));
  }

  const ids = registry.list().map((j) => j.id);
  assert.equal(ids.length, 50);
  assert.ok(!ids.includes("S1001")); // the very first job, oldest, is the one dropped
  assert.ok(ids.includes("S1051")); // the most recent of the 51 started
});

test("get: returns the live snapshot for a running job, and the settled one after completion", async () => {
  const { registry, settled } = harness();
  const d = deferred<AgentRunResult>();
  const running = registry.start({ runId: "r1", task: { agent: "scout", task: "watch me" }, run: () => d.promise });

  assert.deepEqual(registry.get(running.id), running);

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
  const settledSnapshot = registry.get(running.id);
  assert.equal(settledSnapshot?.state.status, "completed");
  assert.equal(settled?.length, 1);
});

test("get: unknown ids return undefined, including ids pruned by maxRecent", async () => {
  const { registry } = harness(1); // keep at most 1 finished job
  registry.start({ runId: "r1", task: { agent: "scout", task: "t1" }, run: () => Promise.resolve(sampleRunResult("scout", "t1")) });
  const second = registry.start({ runId: "r2", task: { agent: "scout", task: "t2" }, run: () => Promise.resolve(sampleRunResult("scout", "t2")) });
  await registry.whenIdle();

  assert.equal(registry.get("S9999"), undefined); // never existed
  assert.ok(registry.get(second.id)); // newest finished job kept
  const firstPruned = "S1001";
  assert.equal(registry.get(firstPruned), undefined); // pruned by maxRecent
});

test("getTranscript: every started job gets a transcript; events fed through the run io land in it", async () => {
  const { registry } = harness();
  let transcript!: JobIo["transcript"];
  const job = registry.start({
    runId: "r1",
    task: { agent: "scout", task: "x" },
    run: (io) => {
      transcript = io.transcript;
      // v2: the transcript mirrors message blocks, so the tool call arrives in
      // the message that requested it, not in its own start event.
      transcript.onSessionEvent(asEvent({
        type: "message_end",
        message: { content: [{ type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } }] },
      }));
      return new Promise(() => {});
    },
  });
  await Promise.resolve();
  await Promise.resolve();

  const snapshot = registry.getTranscript(job.id);
  assert.ok(snapshot);
  assert.equal(snapshot.entries.length, 1);
  const entry = snapshot.entries[0];
  assert.equal(entry && entry.kind === "tool" ? entry.label : undefined, "read a.ts");

  assert.equal(registry.getTranscript("S9999"), undefined); // unknown id
});

test("getTranscript: transcripts of pruned jobs are gone with the job", async () => {
  const { registry } = harness(1); // keep at most 1 finished job
  registry.start({ runId: "r1", task: { agent: "scout", task: "t1" }, run: () => Promise.resolve(sampleRunResult("scout", "t1")) });
  registry.start({ runId: "r2", task: { agent: "scout", task: "t2" }, run: () => Promise.resolve(sampleRunResult("scout", "t2")) });
  await registry.whenIdle();
  assert.equal(registry.getTranscript("S1001"), undefined); // pruned together with the job
  assert.ok(registry.getTranscript("S1002"));
});

test("transcript: feeding session events does NOT add any onChange emissions (no widget refresh for peek)", async () => {
  const fed = harness();
  const unfed = harness();
  const events: AgentSessionEvent[] = [
    asEvent({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_delta", delta: "hi", partial: {} } }),
    asEvent({ type: "message_update", message: {}, assistantMessageEvent: { type: "text_end", content: "hi", partial: {} } }),
    asEvent({
      type: "message_end",
      message: {
        content: [
          { type: "text", text: "hi" },
          { type: "toolCall", id: "t1", name: "read", arguments: { path: "a.ts" } },
        ],
      },
    }),
    asEvent({ type: "tool_execution_end", toolCallId: "t1", toolName: "read", result: "ok", isError: false }),
  ];
  const run = (io: JobIo, feed: boolean): Promise<AgentRunResult> => {
    if (feed) for (const event of events) io.transcript.onSessionEvent(event);
    return Promise.resolve(sampleRunResult("scout", "x"));
  };
  fed.registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: (io) => run(io, true) });
  unfed.registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: (io) => run(io, false) });
  await fed.registry.whenIdle();
  await unfed.registry.whenIdle();

  // Same run shape, same settle notifications — the transcript feed alone
  // must be invisible to onChange (the perf invariant pin).
  assert.equal(fed.changes.length, unfed.changes.length);
  // And the fed registry actually captured the events.
  assert.ok((fed.registry.getTranscript("S1001")?.entries.length ?? 0) >= 2);
});

test("clearFinished: drops every settled job, keeps running ones, returns the count removed", async () => {
  const { registry, changes } = harness();
  const d = deferred<AgentRunResult>();
  const stillRunning = registry.start({ runId: "r0", task: { agent: "scout", task: "keep-running" }, run: () => d.promise });
  registry.start({ runId: "r1", task: { agent: "scout", task: "t1" }, run: () => Promise.resolve(sampleRunResult("scout", "t1")) });
  registry.start({ runId: "r2", task: { agent: "scout", task: "t2" }, run: () => Promise.resolve(sampleRunResult("scout", "t2")) });
  await new Promise((r) => setTimeout(r, 0));
  await new Promise((r) => setTimeout(r, 0));

  const changesBefore = changes.length;
  const removed = registry.clearFinished();

  assert.equal(removed, 2);
  assert.deepEqual(registry.list().map((j) => j.id), [stillRunning.id]);
  assert.ok(changes.length > changesBefore); // emitChange fired

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

test("clearFinished: no-op (returns 0, no onChange) when there is nothing finished", () => {
  const { registry, changes } = harness();
  registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => new Promise(() => {}) });
  const changesBefore = changes.length;

  assert.equal(registry.clearFinished(), 0);
  assert.equal(changes.length, changesBefore);
});

test("whenIdle: resolves immediately when nothing is running", async () => {
  const { registry } = harness();
  let resolved = false;
  registry.whenIdle().then(() => (resolved = true));
  await Promise.resolve();
  assert.equal(resolved, true);
});

test("whenIdle: with two running jobs resolves only after the second settles", async () => {
  const { registry } = harness();
  const d1 = deferred<AgentRunResult>();
  const d2 = deferred<AgentRunResult>();
  registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => d1.promise });
  registry.start({ runId: "r2", task: { agent: "scout", task: "y" }, run: () => d2.promise });
  await Promise.resolve();
  await Promise.resolve();

  let resolved = false;
  registry.whenIdle().then(() => (resolved = true));

  d1.resolve(sampleRunResult("scout", "x"));
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(resolved, false);

  d2.resolve(sampleRunResult("scout", "y"));
  await registry.whenIdle();
  assert.equal(resolved, true);
});

test("hook errors: onSettled throwing does not break state and does not surface as an unhandled rejection", async (t) => {
  const clock = makeClock();
  const warnSpy = t.mock.method(console, "warn");
  const registry = createJobRegistry({
    now: clock.now,
    onSettled: () => {
      throw new Error("listener boom");
    },
    onChange: () => {},
    mintJobId: createJobTreeHub().mintJobId,
    mintQuestionId: createJobTreeHub().mintQuestionId,
  });
  const job = registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => Promise.resolve(sampleRunResult("scout", "x")) });
  await registry.whenIdle();
  assert.equal(registry.list().find((j) => j.id === job.id)?.state.status, "completed");
  assert.ok(warnSpy.mock.calls.some((c) => String(c.arguments[0]).includes("onSettled handler threw")));
});

test("hook errors: onChange throwing does not break state and warns once per occurrence", async (t) => {
  const clock = makeClock();
  const warnSpy = t.mock.method(console, "warn");
  const registry = createJobRegistry({
    now: clock.now,
    onSettled: () => {},
    onChange: () => {
      throw new Error("onChange boom");
    },
    mintJobId: createJobTreeHub().mintJobId,
    mintQuestionId: createJobTreeHub().mintQuestionId,
  });
  const job = registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => Promise.resolve(sampleRunResult("scout", "x")) });
  await registry.whenIdle();
  assert.equal(registry.list().find((j) => j.id === job.id)?.state.status, "completed");
  assert.ok(warnSpy.mock.calls.some((c) => String(c.arguments[0]).includes("onChange handler threw")));
});

// --- steer/followUp (message injection) ---

// Fake LiveSessionApi: records every steer/followUp call, returns the
// configured disposition, and optionally throws (a rejecting live session).
function fakeLive(opts: { disposition?: "queued" | "handled"; throws?: boolean; throwsMessage?: boolean } = {}) {
  const calls: Array<{ which: "steer" | "followUp"; message: string }> = [];
  const messages: Array<{ message: unknown; options: unknown }> = [];
  const api: LiveSessionApi = {
    steer: async (message) => {
      calls.push({ which: "steer", message });
      if (opts.throws) throw new Error("inject boom");
      return opts.disposition ?? "queued";
    },
    followUp: async (message) => {
      calls.push({ which: "followUp", message });
      if (opts.throws) throw new Error("inject boom");
      return opts.disposition ?? "queued";
    },
    sendCustomMessage: async (message, options) => {
      messages.push({ message, options });
      if (opts.throwsMessage) throw new Error("message boom");
    },
  };
  return { api, calls, messages };
}

// Starts one job whose run stays pending on the returned deferred, with the
// given live api already registered through the run io's sink (mirrors the
// real wiring: runAgentViaSdk's onSessionReady -> live.set).
function startLiveJob(registry: JobRegistry, api: LiveSessionApi) {
  const d = deferred<AgentRunResult>();
  const job = registry.start({
    runId: "r1",
    task: { agent: "scout", task: "x" },
    run: (io) => {
      io.live.set(api);
      return d.promise;
    },
  });
  return { job, d };
}

// The two microtasks every start()-based test needs before `run` (and its
// live.set) has actually been invoked.
async function afterRunStarts() {
  await Promise.resolve();
  await Promise.resolve();
}

test("steer/followUp: unknown id returns not-found", async () => {
  const { registry } = harness();
  assert.deepEqual(await registry.steer("S9999", "m"), { kind: "not-found", id: "S9999" });
  assert.deepEqual(await registry.followUp("S9999", "m"), { kind: "not-found", id: "S9999" });
});

test("steer/followUp: a settled job is not-running and the live session is never consulted", async () => {
  const { registry } = harness();
  const { api, calls } = fakeLive();
  const { job, d } = startLiveJob(registry, api);
  await afterRunStarts();
  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();

  const steerView = await registry.steer(job.id, "m");
  assert.equal(steerView.kind, "not-running");
  const followUpView = await registry.followUp(job.id, "m");
  assert.equal(followUpView.kind, "not-running");
  if (steerView.kind === "not-running") assert.equal(steerView.job.id, job.id);
  assert.deepEqual(calls, []); // finalizeSettle already nulled the handle
});

test("steer/followUp: a cancelling job is cancelling and the live session is never called", async () => {
  const { registry } = harness();
  const { api, calls } = fakeLive();
  const { job, d } = startLiveJob(registry, api);
  await afterRunStarts();

  registry.cancel(job.id);
  assert.equal((await registry.steer(job.id, "m")).kind, "cancelling");
  assert.equal((await registry.followUp(job.id, "m")).kind, "cancelling");
  assert.deepEqual(calls, []); // the abort is already in flight

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

test("steer: a running job with no live session yet (pre-prompt window) is not-live", async () => {
  const { registry } = harness();
  const d = deferred<AgentRunResult>();
  const job = registry.start({ runId: "r1", task: { agent: "scout", task: "x" }, run: () => d.promise });
  await afterRunStarts();

  const result = await registry.steer(job.id, "m");
  assert.equal(result.kind, "not-live");
  if (result.kind === "not-live") assert.equal(result.job.id, job.id);

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

test("steer: live cleared while the job still reads running (the teardown window) is not-live", async () => {
  const { registry } = harness();
  const { api } = fakeLive();
  let sink!: LiveSessionSink;
  const d = deferred<AgentRunResult>();
  const job = registry.start({
    runId: "r1",
    task: { agent: "scout", task: "x" },
    run: (io) => {
      sink = io.live;
      io.live.set(api);
      return d.promise;
    },
  });
  await afterRunStarts();

  // Simulates onSessionGone firing (top of the run's teardown) while the
  // run's promise — and so the job's state — has not settled yet.
  sink.clear();
  assert.equal((await registry.steer(job.id, "m")).kind, "not-live");

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

test("steer: a live session injects the message and surfaces the disposition verbatim", async () => {
  const { registry } = harness();
  const { api, calls } = fakeLive();
  const { job, d } = startLiveJob(registry, api);
  await afterRunStarts();

  const result = await registry.steer(job.id, "turn left");
  assert.deepEqual(result, { kind: "injected", job: registry.get(job.id), disposition: "queued" });
  assert.deepEqual(calls, [{ which: "steer", message: "turn left" }]);

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

test("followUp: a live session queues the message and surfaces the disposition verbatim", async () => {
  const { registry } = harness();
  const { api, calls } = fakeLive({ disposition: "handled" });
  const { job, d } = startLiveJob(registry, api);
  await afterRunStarts();

  const result = await registry.followUp(job.id, "one more thing");
  assert.deepEqual(result, { kind: "injected", job: registry.get(job.id), disposition: "handled" });
  assert.deepEqual(calls, [{ which: "followUp", message: "one more thing" }]);

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

test("steer: a live session that throws surfaces as failed with the error, never a rejection", async () => {
  const { registry } = harness();
  const { api } = fakeLive({ throws: true });
  const { job, d } = startLiveJob(registry, api);
  await afterRunStarts();

  const result: InjectResult = await registry.steer(job.id, "m");
  assert.deepEqual(result, { kind: "failed", job: registry.get(job.id), error: "inject boom" });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

test("steer: finalizeSettle nulls live — a stale sink set after the settle cannot resurrect the handle", async () => {
  const { registry } = harness();
  const { api } = fakeLive();
  let sink!: LiveSessionSink;
  const d = deferred<AgentRunResult>();
  const job = registry.start({
    runId: "r1",
    task: { agent: "scout", task: "x" },
    run: (io) => {
      sink = io.live;
      io.live.set(api);
      return d.promise;
    },
  });
  await afterRunStarts();
  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();

  // A late onSessionReady racing past the settle: the guarded sink must
  // refuse, and the guard chain reports the settled job as not-running.
  sink.set(api);
  assert.equal((await registry.steer(job.id, "m")).kind, "not-running");
});

// --- callback questions ---

// Starts one job that stays pending and hands back the run io (the callback
// channel hangs off it) plus, when given, a live api already registered — so a
// test can tell an answer apart from a live-session injection. Waits the two
// microtasks start() needs before `run` has actually been invoked.
async function startCallbackJob(registry: JobRegistry, api?: LiveSessionApi) {
  const d = deferred<AgentRunResult>();
  let io!: JobIo;
  const job = registry.start({
    runId: "r1",
    task: { agent: "scout", task: "x" },
    run: (runIo) => {
      io = runIo;
      if (api) runIo.live.set(api);
      return d.promise;
    },
  });
  await afterRunStarts();
  return { job, d, io };
}

// Opens one question on the job's channel and hands back the id the registry
// minted for it: that id is what every answer and every assertion names.
function openQuestion(io: JobIo, question: string): string {
  return io.callback.ask(question);
}

// A wait that never settles would hang the runner instead of failing the
// test, so a wait is awaited through this real-time budget: one still open
// after it comes back as "never settled" for the assertion to report.
async function settledWithin<T>(ms: number, wait: Promise<T>): Promise<T | "never settled"> {
  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<"never settled">((resolve) => {
    timer = setTimeout(() => resolve("never settled"), ms);
  });
  try {
    return await Promise.race([wait, guard]);
  } finally {
    clearTimeout(timer);
  }
}

// T1: an ask whose asker waits is an open question like any other, and the
// answer that settles it is what the wait resolves with.
test("callback: an ask that waits keeps the job running and resolves with the answer once the caller answers", async () => {
  const { registry } = harness();
  const { job, d, io } = await startCallbackJob(registry);

  const wait = io.callback.askAndWait("which file?");

  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 0,
    pending: [{ id: "Q1001", question: "which file?", askedAt: 1_000, direction: "from-child" }],
  });
  assert.equal(registry.get(job.id)?.state.status, "running");

  const result = await registry.answerQuestion("Q1001", "use A");

  assert.equal(result.kind, "answered");
  assert.deepEqual(await wait, { kind: "answered", questionId: "Q1001", answer: "use A" });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T2: a cancel closes the waiting question under the outcome of the job that
// died under it, and the wait resolves with that closure.
test("cancel: a waiting ask resolves with the closure and the question is recorded cancelled", async () => {
  const { registry } = harness();
  const { job, d, io } = await startCallbackJob(registry);

  const wait = io.callback.askAndWait("which file?");

  assert.equal(registry.cancel(job.id).kind, "cancelling");

  assert.deepEqual(await settledWithin(1_000, wait), { kind: "closed", questionId: "Q1001", outcome: "cancelled" });
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "cancelled" }],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T3: a job that settles with the question still open resolves the wait under
// the outcome a settled job gives its open questions.
test("callback: a waiting ask resolves with the closure when its job settles without an answer", async () => {
  const { registry } = harness();
  const { job, d, io } = await startCallbackJob(registry);

  const wait = io.callback.askAndWait("which file?");

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();

  assert.deepEqual(await settledWithin(1_000, wait), { kind: "closed", questionId: "Q1001", outcome: "closed" });
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "closed" }],
  });
});

// T4: the session that owns a waiting question going away closes it under the
// cancelled ending of a shutdown, and an answer arriving afterwards is refused
// with that same ending.
test("shutdown: a waiting ask resolves as cancelled when the owning session ends and a late answer is refused with that closure", async () => {
  const { registry } = harness();
  const { d, io } = await startCallbackJob(registry);

  const wait = io.callback.askAndWait("which file?");

  registry.shutdown();

  assert.deepEqual(await settledWithin(1_000, wait), { kind: "closed", questionId: "Q1001", outcome: "cancelled" });

  const late = await registry.answerQuestion("Q1001", "yes");

  assert.equal(late.kind, "closed");
  if (late.kind === "closed") assert.equal(late.outcome, "cancelled");

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T14: the answer to a waiting question is the result of that same call, so
// nothing about it is written into the child's session.
test("callback: a waiting question takes the answer as the call result and writes no subagent-answer message", async () => {
  const { registry } = harness();
  const { api, messages } = fakeLive();
  const { job, d, io } = await startCallbackJob(registry, api);

  const wait = io.callback.askAndWait("which file?");

  const result = await registry.answerQuestion("Q1001", "use A");

  assert.equal(result.kind, "answered");
  assert.deepEqual(await settledWithin(1_000, wait), { kind: "answered", questionId: "Q1001", answer: "use A" });
  assert.deepEqual(messages, [], "the answer is the waiting call's result: no message goes into the child's session");
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 1,
    settled: [{ id: "Q1001", outcome: "answered" }],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

test("callback: a question carries its own minted id, its direction and its text in the snapshot", async () => {
  const { registry } = harness();
  const { job, io } = await startCallbackJob(registry);

  openQuestion(io, "which file?");

  // The harness clock starts at 1_000 and nothing advances it, so askedAt is
  // the registry's own now() — not a reading taken by the test on the side. The
  // id comes from the hub's question counter, and the job's child is the asker.
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 0,
    pending: [{ id: "Q1001", question: "which file?", askedAt: 1_000, direction: "from-child" }],
  });
});

test("cancel: a pending question settles as cancelled and never counts as answered", async () => {
  const { registry } = harness();
  const { job, d, io } = await startCallbackJob(registry);
  openQuestion(io, "which file?");

  assert.equal(registry.cancel(job.id).kind, "cancelling");

  // A cancel closes the question instead of leaving it open on a job nobody
  // can answer any more; it is an ending, not an answer.
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "cancelled" }],
  });
  assert.equal(registry.get(job.id)?.state.status, "cancelling");

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

test("cancelAll and a settle with a question open both close it, leaving nothing pending", async () => {
  // cancelAll: shutdown, or the headless settle barrier aborting.
  const broadcast = harness();
  const first = await startCallbackJob(broadcast.registry);
  openQuestion(first.io, "which file?");

  broadcast.registry.cancelAll();
  assert.deepEqual(broadcast.registry.get(first.job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "cancelled" }],
  });
  first.d.resolve(sampleRunResult("scout", "x"));
  await broadcast.registry.whenIdle();

  // A run that settles with the question still open (the child exiting on its
  // own): the settle closes it too, under the outcome of a job that settled.
  const solo = harness();
  const second = await startCallbackJob(solo.registry);
  openQuestion(second.io, "which file?");
  second.d.resolve(sampleRunResult("scout", "x"));
  await solo.registry.whenIdle();

  const settledSnapshot = solo.registry.get(second.job.id);
  assert.deepEqual(settledSnapshot?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "closed" }],
  });
  assert.equal(settledSnapshot?.state.status, "completed");
});

test("callback: the snapshot omits the key until the first question, then counts asked and answered", async () => {
  const { registry } = harness();
  const { api } = fakeLive();
  const { job, d, io } = await startCallbackJob(registry, api);

  // Absent, not present-and-undefined: a job that never asks keeps the
  // snapshot shape it had before the channel existed.
  assert.ok(!("callback" in registry.get(job.id)!));

  openQuestion(io, "which file?");
  await registry.answerQuestion("Q1001", "use A");

  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 1,
    settled: [{ id: "Q1001", outcome: "answered" }],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

test("onQuestion: fires once per opened question and a throw never reaches ask", async (t) => {
  const clock = makeClock();
  const warnSpy = t.mock.method(console, "warn");
  const hub = createJobTreeHub();
  const seen: Array<{ id: string; questionId: string; question: string; pending: string | undefined }> = [];
  const registry = createJobRegistry({
    now: clock.now,
    onSettled: () => {},
    onChange: () => {},
    onQuestion: (job, pending) => {
      seen.push({
        id: job.id,
        questionId: pending.id,
        question: pending.question,
        pending: job.callback?.pending?.find((open) => open.id === pending.id)?.question,
      });
      if (pending.question.includes("boom")) throw new Error("question hook boom");
    },
    mintJobId: hub.mintJobId,
    mintQuestionId: hub.mintQuestionId,
  });
  const { job, d, io } = await startCallbackJob(registry);

  openQuestion(io, "which file?");
  // The handler sees the question already open: the snapshot it receives is the
  // one the views would render, not a pre-question one.
  assert.deepEqual(seen, [{ id: job.id, questionId: "Q1001", question: "which file?", pending: "which file?" }]);

  // A throwing handler is contained: the question still opens and the registry
  // keeps working (the same containment onChange and onSettled get).
  const boom = openQuestion(io, "boom?");
  assert.equal(boom, "Q1002");
  assert.equal(seen.length, 2);
  assert.deepEqual(seen[1], { id: job.id, questionId: "Q1002", question: "boom?", pending: "boom?" });
  assert.ok(warnSpy.mock.calls.some((call) => String(call.arguments[0]).includes("onQuestion handler threw")));

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T22: the block's presence rule is the first question asked on the job, and
// its counters count only the questions the job's child asked: the caller's own
// questions are listed open without ever moving `asked`.
test("callback: the block appears with the first question and its counters count only the child's own questions", async () => {
  const { registry } = harness();
  const { api } = fakeLive();
  const { job, d, io } = await startCallbackJob(registry, api);

  // Absent until the first question, present-and-complete after it.
  assert.ok(!("callback" in registry.get(job.id)!));

  openQuestion(io, "which file?");
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 0,
    pending: [{ id: "Q1001", question: "which file?", askedAt: 1_000, direction: "from-child" }],
  });

  openQuestion(io, "which directory?");
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 2,
    answered: 0,
    pending: [
      { id: "Q1001", question: "which file?", askedAt: 1_000, direction: "from-child" },
      { id: "Q1002", question: "which directory?", askedAt: 1_000, direction: "from-child" },
    ],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T24: a session going away takes every open question with it, under the
// outcome of a cancelled job, and once the registry is shut down nothing it
// does afterwards notifies anyone.
test("shutdown: every open question closes, and the closed registry notifies nothing afterwards", async () => {
  const { registry, settled, changes } = harness();
  const { job, d, io } = await startCallbackJob(registry);
  openQuestion(io, "which file?");

  registry.shutdown();

  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "cancelled" }],
  });
  const changesAtShutdown = changes.length;

  // The run finishing after the shutdown is the quiet path: no settle
  // notification, no change, and the question keeps the ending the shutdown
  // gave it.
  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
  assert.equal(settled.length, 0, "a closed registry fires no settle notification");
  assert.equal(changes.length, changesAtShutdown, "a closed registry fires no change notification");
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "cancelled" }],
  });
});

// T23: a question left open when its job ends gets the ending of that job:
// a settle closes it, a cancel cancels it, and neither is an answer — the
// lifetime counter stays where it was.
test("callback: a job settling or cancelling with a question open closes it under its own outcome and counts no answer", async () => {
  const settledHarness = harness();
  const first = await startCallbackJob(settledHarness.registry);
  openQuestion(first.io, "which file?");
  first.d.resolve(sampleRunResult("scout", "x"));
  await settledHarness.registry.whenIdle();

  assert.deepEqual(settledHarness.registry.get(first.job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "closed" }],
  });

  const cancelledHarness = harness();
  const second = await startCallbackJob(cancelledHarness.registry);
  openQuestion(second.io, "which file?");
  assert.equal(cancelledHarness.registry.cancel(second.job.id).kind, "cancelling");

  assert.deepEqual(cancelledHarness.registry.get(second.job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "cancelled" }],
  });

  second.d.resolve(sampleRunResult("scout", "x"));
  await cancelledHarness.registry.whenIdle();
});

// T21: a message to a running job is an intervention, never an answer: it
// reaches the live session by the verb the caller chose, and the child's open
// question stays open until someone answers it by its id.
test("steer/followUp: a job with an open question takes the message as a live injection and leaves the question open", async () => {
  const { registry } = harness();
  const { api, calls } = fakeLive();
  const { job, d, io } = await startCallbackJob(registry, api);
  openQuestion(io, "which file?");

  const steered = await registry.steer(job.id, "use A");
  const followed = await registry.followUp(job.id, "and B");

  assert.equal(steered.kind, "injected");
  assert.equal(followed.kind, "injected");
  assert.deepEqual(calls, [{ which: "steer", message: "use A" }, { which: "followUp", message: "and B" }]);
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 0,
    pending: [{ id: "Q1001", question: "which file?", askedAt: 1_000, direction: "from-child" }],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T20: ids make an answer unambiguous, so more than one question may be open
// on one job at a time: answering one closes that one under its own id and
// leaves the other open, whatever order they were asked in.
test("callback: several questions stay open at once and each keeps its own id and outcome", async () => {
  const { registry } = harness();
  const { api } = fakeLive();
  const { job, d, io } = await startCallbackJob(registry, api);

  const first = openQuestion(io, "which file?");
  const second = openQuestion(io, "which directory?");
  assert.deepEqual([first, second], ["Q1001", "Q1002"]);

  const result = await registry.answerQuestion(second, "the src one");

  assert.equal(result.kind, "answered");
  // The first question is untouched: its own id is still open, and only the
  // one that was answered carries an outcome.
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 2,
    answered: 1,
    pending: [{ id: "Q1001", question: "which file?", askedAt: 1_000, direction: "from-child" }],
    settled: [{ id: "Q1002", outcome: "answered" }],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T18: the answer reaches the child the way the question left it — as a
// custom message in the child's live session, with the id of the question it
// answers — and the question is recorded answered under that id.
test("callback: answerQuestion delivers the answer into the child's live session and records it answered", async () => {
  const { registry } = harness();
  const { api, messages } = fakeLive();
  const { job, d, io } = await startCallbackJob(registry, api);
  openQuestion(io, "which file?");

  const result = await registry.answerQuestion("Q1001", "yes, the src one");

  assert.equal(result.kind, "answered");
  assert.equal(messages.length, 1, "the answer travels as one message into the child's session");
  const delivered = messages[0].message as {
    customType: string;
    content: string;
    details: { questionId: string; direction: string };
  };
  assert.equal(delivered.customType, "subagent-answer");
  assert.match(delivered.content, /yes, the src one/);
  assert.equal(delivered.details.questionId, "Q1001");
  assert.equal(delivered.details.direction, "from-child");
  assert.deepEqual(messages[0].options, { triggerTurn: true, deliverAs: "steer" });
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 1,
    settled: [{ id: "Q1001", outcome: "answered" }],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T19: the three ways an answer cannot land, each with its own answer: an id
// nothing knows, an id whose question already closed (its own recorded outcome
// says how), and an id this session's registry never minted.
test("callback: answerQuestion reports an unknown id, a closed question and another job's question explicitly", async () => {
  const { registry } = harness();
  const { api } = fakeLive();
  const { job, d, io } = await startCallbackJob(registry, api);
  openQuestion(io, "which file?");

  assert.deepEqual(await registry.answerQuestion("Q9999", "yes"), { kind: "unknown-question", questionId: "Q9999" });

  assert.equal((await registry.answerQuestion("Q1001", "yes")).kind, "answered");
  // Answered once already: the second attempt reads the ending the record kept
  // for that very id rather than reopening or answering it again.
  assert.deepEqual(await registry.answerQuestion("Q1001", "yes again"), {
    kind: "closed",
    job: registry.get(job.id),
    questionId: "Q1001",
    outcome: "answered",
  });

  // A question of another job, in another session's registry, whose id this
  // registry's own counter never minted: an answer cannot cross sessions.
  const foreignRegistry = createJobRegistry({
    now: () => 1_000,
    onSettled: () => {},
    onChange: () => {},
    mintJobId: createJobTreeHub().mintJobId,
    mintQuestionId: () => "Q7001",
  });
  const foreign = await startCallbackJob(foreignRegistry);
  assert.equal(openQuestion(foreign.io, "which file?"), "Q7001");
  assert.deepEqual(await registry.answerQuestion("Q7001", "yes"), { kind: "unknown-question", questionId: "Q7001" });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
  foreign.d.resolve(sampleRunResult("scout", "y"));
  await foreignRegistry.whenIdle();
});

// B1: the per-question settlement record. The lifetime counter below says one
// question was answered; `settled` says *which* one, so a later question of the
// same job can never inherit this verdict.
test("callback: an answered question is recorded in callback.settled under its own id", async () => {
  const { registry } = harness();
  const { api } = fakeLive();
  const { job, d, io } = await startCallbackJob(registry, api);
  openQuestion(io, "which file?");

  await registry.answerQuestion("Q1001", "use A");

  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 1,
    settled: [{ id: "Q1001", outcome: "answered" }],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// B2: a cancel settles the open question too, and the record says which shape
// of ending it was — a cancellation is not an answer.
test("callback: a question its cancelled job held open is recorded as cancelled", async () => {
  const { registry } = harness();
  const { job, d, io } = await startCallbackJob(registry);
  openQuestion(io, "which file?");

  assert.equal(registry.cancel(job.id).kind, "cancelling");

  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "cancelled" }],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// B4: two questions closed in the same run. The record is per question, in the
// order they were asked, each entry carrying the identity of its own question —
// which is exactly what the lifetime totals cannot express.
test("callback: two questions closed in one run are recorded in ask order, each with its own id", async () => {
  const { registry, clock } = harness();
  const { api } = fakeLive();
  const { job, d, io } = await startCallbackJob(registry, api);

  openQuestion(io, "which file?");
  await registry.answerQuestion("Q1001", "use A");
  clock.advance(2_000);
  openQuestion(io, "which directory?");
  assert.equal(registry.cancel(job.id).kind, "cancelling");

  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 2,
    answered: 1,
    settled: [
      { id: "Q1001", outcome: "answered" },
      { id: "Q1002", outcome: "cancelled" },
    ],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T27: the parent's direction. The caller asks its direct child through the
// registry that holds the child's live session, and the question lands in that
// session as a custom message with the wake-up options: the call returns the
// question it opened, never a wait for the answer.
test("askChild: opens a question against a direct child and delivers it into the child's live session", async () => {
  const { registry } = harness();
  const { api, messages } = fakeLive();
  const { job, d } = await startCallbackJob(registry, api);

  const result = await registry.askChild(job.id, "may I deploy?");

  assert.equal(result.kind, "asked");
  const asked = result.kind === "asked" ? result.question : undefined;
  assert.deepEqual(asked, { id: "Q1001", question: "may I deploy?", askedAt: 1_000, direction: "to-child" });

  assert.equal(messages.length, 1, "the question travels as one message into the child's session");
  const delivered = messages[0].message as {
    customType: string;
    content: string;
    details: { questionId: string; question: string; direction: string };
  };
  assert.equal(delivered.customType, "subagent-question");
  assert.match(delivered.content, /may I deploy\?/);
  assert.equal(delivered.details.questionId, "Q1001");
  assert.equal(delivered.details.direction, "to-child");
  assert.deepEqual(messages[0].options, { triggerTurn: true, deliverAs: "steer" });

  // Open on the job under its own id, and the counters still count only the
  // questions the job's child asked its caller: this one is the caller's.
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 0,
    answered: 0,
    pending: [{ id: "Q1001", question: "may I deploy?", askedAt: 1_000, direction: "to-child" }],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T28: the guard chain of an ask, in the order the registry walks it: a job
// this session has not got, a job that already settled, one that is being
// cancelled, one with no live session to deliver into, and a delivery that
// rejects. Nothing is delivered before the last one, and the rejected
// delivery leaves no question open.
test("askChild: stops at each guard with its own kind and delivers nothing", async () => {
  const { registry } = harness();

  assert.deepEqual(await registry.askChild("S9999", "may I deploy?"), { kind: "not-found", jobId: "S9999" });

  const noSession = await startCallbackJob(registry);
  const idle = await registry.askChild(noSession.job.id, "may I deploy?");
  assert.equal(idle.kind, "not-live");
  assert.deepEqual(registry.get(noSession.job.id)?.callback, undefined, "a question that never reached a session is not open");

  noSession.d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
  const settled = await registry.askChild(noSession.job.id, "may I deploy?");
  assert.equal(settled.kind, "not-running");

  const { api, messages } = fakeLive();
  const cancelling = await startCallbackJob(registry, api);
  assert.equal(registry.cancel(cancelling.job.id).kind, "cancelling");
  const duringCancel = await registry.askChild(cancelling.job.id, "may I deploy?");
  assert.equal(duringCancel.kind, "cancelling");
  cancelling.d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();

  const { api: rejecting, messages: rejected } = fakeLive({ throwsMessage: true });
  const failing = await startCallbackJob(registry, rejecting);
  const failed = await registry.askChild(failing.job.id, "may I deploy?");
  assert.equal(failed.kind, "failed");
  assert.equal(failed.kind === "failed" ? failed.error : undefined, "message boom");
  assert.equal(rejected.length, 1, "the delivery was tried once, and its rejection is the failure");
  assert.deepEqual(registry.get(failing.job.id)?.callback, undefined, "no question is left open on a delivery that failed");
  assert.equal(messages.length, 0, "no guarded ask delivered anything into a session");

  failing.d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T29: the answer to a question the caller asked. The child answers through
// the channel its own run holds, and the registry tells this session through
// onAnswer — the hook the extension wires the answer message to — while the
// question is recorded answered under its own id.
test("callback channel: the child answers a caller question and the session hears it through onAnswer", async () => {
  const clock = makeClock();
  const hub = createJobTreeHub();
  const answers: Array<{ jobId: string; questionId: string; question: string; answer: string }> = [];
  const registry = createJobRegistry({
    now: clock.now,
    onSettled: () => {},
    onChange: () => {},
    onAnswer: (job, pending, answer) =>
      answers.push({ jobId: job.id, questionId: pending.id, question: pending.question, answer }),
    mintJobId: hub.mintJobId,
    mintQuestionId: hub.mintQuestionId,
  });
  const { api } = fakeLive();
  const { job, d, io } = await startCallbackJob(registry, api);

  // The caller asks first: that is the question the child's channel answers.
  assert.equal((await registry.askChild(job.id, "when may I deploy?")).kind, "asked");

  const answered = io.callback.answer("Q1001", "after 18:00");

  assert.deepEqual(answered, { kind: "answered", questionId: "Q1001" });
  assert.deepEqual(answers, [{ jobId: job.id, questionId: "Q1001", question: "when may I deploy?", answer: "after 18:00" }]);
  // Closed under its own id, and the counters still count only the questions
  // the job's child asked: the caller's question is not one of them.
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 0,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "answered" }],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// T30: the channel's own two refusals. An id no question of this job carries is
// unknown; an id whose question already closed is reported with the ending the
// record kept for it; and an id of a question asked of the caller — the other
// direction — is unknown to the channel and leaves that question open.
test("callback channel: answers unknown and closed ids explicitly and never touches the other direction", async () => {
  const { registry } = harness();
  const { api } = fakeLive();
  const { job, d, io } = await startCallbackJob(registry, api);

  // The child asks its caller first: that question is the one the channel
  // must leave alone.
  assert.equal(openQuestion(io, "which file?"), "Q1001");
  assert.equal((await registry.askChild(job.id, "when may I deploy?")).kind, "asked");

  assert.deepEqual(io.callback.answer("Q9999", "yes"), { kind: "unknown-question", questionId: "Q9999" });

  assert.deepEqual(io.callback.answer("Q1002", "after 18:00"), { kind: "answered", questionId: "Q1002" });
  assert.deepEqual(
    io.callback.answer("Q1002", "after 19:00"),
    { kind: "closed", questionId: "Q1002", outcome: "answered" },
    "an id that already closed is reported with the ending the record kept for it",
  );

  assert.deepEqual(
    io.callback.answer("Q1001", "use A"),
    { kind: "unknown-question", questionId: "Q1001" },
    "the channel answers what the caller asked the child, never what the child asked the caller",
  );
  assert.deepEqual(registry.get(job.id)?.callback, {
    asked: 1,
    answered: 0,
    pending: [{ id: "Q1001", question: "which file?", askedAt: 1_000, direction: "from-child" }],
    settled: [{ id: "Q1002", outcome: "answered" }],
  });

  d.resolve(sampleRunResult("scout", "x"));
  await registry.whenIdle();
});

// A registry that records every closure notice it fires: the job, the id of
// the question that closed and the reason it closed under.
function registryWatchingClosures() {
  const clock = makeClock();
  const hub = createJobTreeHub();
  const closed: Array<{ jobId: string; questionId: string; reason: string }> = [];
  const registry = createJobRegistry({
    now: clock.now,
    onSettled: () => {},
    onChange: () => {},
    onQuestionClosed: (job, pending, reason) => closed.push({ jobId: job.id, questionId: pending.id, reason }),
    mintJobId: hub.mintJobId,
    mintQuestionId: hub.mintQuestionId,
  });
  return { registry, closed };
}

// T35: a question the caller asked its child closes when that child's job ends,
// and this session is told why: a job that settles closes it under the settled
// reason, a job cancelled mid-question under the cancelled one.
test("callback: a caller question closes when its child job settles or is cancelled and the closure names the reason", async () => {
  const settling = registryWatchingClosures();
  const { api } = fakeLive();
  const asked = await startCallbackJob(settling.registry, api);
  assert.equal((await settling.registry.askChild(asked.job.id, "may I deploy?")).kind, "asked");

  asked.d.resolve(sampleRunResult("scout", "x"));
  await settling.registry.whenIdle();

  assert.deepEqual(settling.closed, [{ jobId: asked.job.id, questionId: "Q1001", reason: "job-settled" }]);
  assert.deepEqual(settling.registry.get(asked.job.id)?.callback, {
    asked: 0,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "closed" }],
  });

  const cancelling = registryWatchingClosures();
  const { api: cancelApi } = fakeLive();
  const cancelled = await startCallbackJob(cancelling.registry, cancelApi);
  assert.equal((await cancelling.registry.askChild(cancelled.job.id, "may I deploy?")).kind, "asked");

  assert.equal(cancelling.registry.cancel(cancelled.job.id).kind, "cancelling");

  assert.deepEqual(cancelling.closed, [{ jobId: cancelled.job.id, questionId: "Q1001", reason: "job-cancelled" }]);
  assert.deepEqual(cancelling.registry.get(cancelled.job.id)?.callback, {
    asked: 0,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "cancelled" }],
  });

  cancelled.d.resolve(sampleRunResult("scout", "x"));
  await cancelling.registry.whenIdle();
});

// T4: the launching session going away closes what it still had open — the
// child's question under the outcome of a cancelled job, its own question the
// same way — and announces no closure at all, because the asker of a
// session-ended question is the session that is ending. A late answer to either
// is refused with the closure the record kept.
test("shutdown: a question that closes because its session ended announces no closure and is recorded cancelled, and a late answer is refused", async () => {
  const { registry, closed } = registryWatchingClosures();
  const { api } = fakeLive();
  const childSide = await startCallbackJob(registry, api);
  assert.equal(openQuestion(childSide.io, "which file?"), "Q1001");
  const callerSide = await startCallbackJob(registry, api);
  assert.equal((await registry.askChild(callerSide.job.id, "may I deploy?")).kind, "asked");

  registry.shutdown();

  assert.deepEqual(closed, []);
  assert.deepEqual(registry.get(childSide.job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "cancelled" }],
  });
  assert.deepEqual(registry.get(callerSide.job.id)?.callback, {
    asked: 0,
    answered: 0,
    settled: [{ id: "Q1002", outcome: "cancelled" }],
  });

  // A late answer is refused either way: the child's own id through the
  // registry, the caller's id through the channel of the job it was asked on.
  const late = await registry.answerQuestion("Q1001", "use A");
  assert.equal(late.kind, "closed");
  assert.equal(late.kind === "closed" ? late.outcome : undefined, "cancelled");
  assert.deepEqual(callerSide.io.callback.answer("Q1002", "after 18:00"), {
    kind: "closed",
    questionId: "Q1002",
    outcome: "cancelled",
  });

  childSide.d.resolve(sampleRunResult("scout", "x"));
  callerSide.d.resolve(sampleRunResult("scout", "y"));
  await registry.whenIdle();
});

// A live session whose message deliveries wait for the test: each call parks
// until release settles it, and a failed release rejects the delivery.
function controlledLive() {
  const messages: Array<{ message: unknown; options: unknown }> = [];
  const parked: Array<(fail: boolean) => void> = [];
  const api: LiveSessionApi = {
    steer: async () => "queued",
    followUp: async () => "queued",
    sendCustomMessage: async (message, options) => {
      messages.push({ message, options });
      const outcome = deferred<boolean>();
      parked.push(outcome.resolve);
      if (await outcome.promise) throw new Error("message boom");
    },
  };
  return {
    api,
    messages,
    release: (fail = false) => {
      assert.ok(parked.length > 0, "a delivery must be parked");
      parked.shift()?.(fail);
    },
  };
}

// T2: the caller's question is on the record while its message is delivered, so
// a settle landing in that window closes it like any other open question, and a
// delivery that fails leaves nothing behind.
test("callback: a caller's question is open while its message is being delivered, so a settle landing there closes it and a failed delivery leaves nothing open", async () => {
  const settling = registryWatchingClosures();
  const live = controlledLive();
  const asked = await startCallbackJob(settling.registry, live.api);
  const ask = settling.registry.askChild(asked.job.id, "may I deploy?");

  asked.d.resolve(sampleRunResult("scout", "x"));
  await settling.registry.whenIdle();
  live.release();

  const result = await ask;
  assert.equal(result.kind, "asked");
  assert.deepEqual(settling.closed, [{ jobId: asked.job.id, questionId: "Q1001", reason: "job-settled" }]);
  assert.deepEqual(settling.registry.get(asked.job.id)?.callback, {
    asked: 0,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "closed" }],
  });

  const failing = harness();
  const failingLive = controlledLive();
  const child = await startCallbackJob(failing.registry, failingLive.api);
  const rejected = failing.registry.askChild(child.job.id, "may I deploy?");
  failingLive.release(true);

  assert.equal((await rejected).kind, "failed");
  assert.equal(failing.registry.get(child.job.id)?.callback, undefined);
  child.d.resolve(sampleRunResult("scout", "x"));
  await failing.registry.whenIdle();
});

// T3: the child's question is recorded answered while the answer message is
// delivered, so a settle landing in that window finds nothing left open and a
// delivery that rejects puts the question back for a retry.
test("callback: a child's question is recorded answered while its answer message is being delivered, so a settle landing there leaves it answered and a failed delivery leaves it open for a retry", async () => {
  const settling = registryWatchingClosures();
  const live = controlledLive();
  const asked = await startCallbackJob(settling.registry, live.api);
  assert.equal(openQuestion(asked.io, "which file?"), "Q1001");
  const answer = settling.registry.answerQuestion("Q1001", "use A");

  asked.d.resolve(sampleRunResult("scout", "x"));
  await settling.registry.whenIdle();
  live.release();

  assert.equal((await answer).kind, "answered");
  assert.deepEqual(settling.registry.get(asked.job.id)?.callback, {
    asked: 1,
    answered: 1,
    settled: [{ id: "Q1001", outcome: "answered" }],
  });
  assert.deepEqual(settling.closed, []);

  const plain = harness();
  const plainLive = controlledLive();
  const child = await startCallbackJob(plain.registry, plainLive.api);
  assert.equal(openQuestion(child.io, "which file?"), "Q1001");
  const failing = plain.registry.answerQuestion("Q1001", "use A");
  plainLive.release(true);

  assert.equal((await failing).kind, "failed");
  assert.deepEqual(plain.registry.get(child.job.id)?.callback, {
    asked: 1,
    answered: 0,
    pending: [{ id: "Q1001", question: "which file?", askedAt: 1_000, direction: "from-child" }],
  });

  const retried = plain.registry.answerQuestion("Q1001", "use A");
  plainLive.release();
  assert.equal((await retried).kind, "answered");
  assert.deepEqual(plain.registry.get(child.job.id)?.callback, {
    asked: 1,
    answered: 1,
    settled: [{ id: "Q1001", outcome: "answered" }],
  });
  child.d.resolve(sampleRunResult("scout", "x"));
  await plain.registry.whenIdle();
});

// T49: an answer whose delivery rejects after its job settled or was cancelled
// keeps the ending that transition would have given the question: it is never
// put back open on a job nobody can answer any more.
test("callback: an answer that fails after its job settled or was cancelled records the question's own closed ending instead of reopening it", async () => {
  const settling = harness();
  const settleLive = controlledLive();
  const settledChild = await startCallbackJob(settling.registry, settleLive.api);
  assert.equal(openQuestion(settledChild.io, "which file?"), "Q1001");
  const rejectedBySettle = settling.registry.answerQuestion("Q1001", "use A");

  settledChild.d.resolve(sampleRunResult("scout", "x"));
  await settling.registry.whenIdle();
  settleLive.release(true);

  assert.equal((await rejectedBySettle).kind, "failed");
  assert.deepEqual(settling.registry.get(settledChild.job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "closed" }],
  });

  const cancelling = harness();
  const cancelLive = controlledLive();
  const cancelledChild = await startCallbackJob(cancelling.registry, cancelLive.api);
  assert.equal(openQuestion(cancelledChild.io, "which file?"), "Q1001");
  const rejectedByCancel = cancelling.registry.answerQuestion("Q1001", "use A");

  assert.equal(cancelling.registry.cancel(cancelledChild.job.id).kind, "cancelling");
  cancelLive.release(true);

  assert.equal((await rejectedByCancel).kind, "failed");
  assert.deepEqual(cancelling.registry.get(cancelledChild.job.id)?.callback, {
    asked: 1,
    answered: 0,
    settled: [{ id: "Q1001", outcome: "cancelled" }],
  });

  cancelledChild.d.resolve(sampleRunResult("scout", "x"));
  await cancelling.registry.whenIdle();
});

// T50: an ask whose delivery rejects leaves the record as if the question had
// never opened, even when its job settled or was cancelled inside the delivery
// window: neither an open question nor the ending that window recorded for it
// stays behind.
test("askChild: a failed ask whose question closed inside the delivery window leaves the record as if it had never opened", async () => {
  const settling = harness();
  const settleLive = controlledLive();
  const settledChild = await startCallbackJob(settling.registry, settleLive.api);
  const rejectedBySettle = settling.registry.askChild(settledChild.job.id, "may I deploy?");

  settledChild.d.resolve(sampleRunResult("scout", "x"));
  await settling.registry.whenIdle();
  settleLive.release(true);

  assert.equal((await rejectedBySettle).kind, "failed");
  assert.deepEqual(settling.registry.get(settledChild.job.id)?.callback, undefined);

  const cancelling = harness();
  const cancelLive = controlledLive();
  const cancelledChild = await startCallbackJob(cancelling.registry, cancelLive.api);
  const rejectedByCancel = cancelling.registry.askChild(cancelledChild.job.id, "may I deploy?");

  assert.equal(cancelling.registry.cancel(cancelledChild.job.id).kind, "cancelling");
  cancelLive.release(true);

  assert.equal((await rejectedByCancel).kind, "failed");
  assert.deepEqual(cancelling.registry.get(cancelledChild.job.id)?.callback, undefined);

  cancelledChild.d.resolve(sampleRunResult("scout", "x"));
  await cancelling.registry.whenIdle();
});

// --- settle barrier ---

function fakeRegistry(opts: { hasRunning: boolean; whenIdle: () => Promise<void> }) {
  let cancelAllCalls = 0;
  return {
    hasRunning: () => opts.hasRunning,
    whenIdle: opts.whenIdle,
    cancelAll: () => {
      cancelAllCalls += 1;
    },
    get cancelAllCalls() {
      return cancelAllCalls;
    },
  };
}

test("settle barrier: hasUI true resolves without calling whenIdle", async () => {
  let whenIdleCalls = 0;
  const reg = fakeRegistry({
    hasRunning: true,
    whenIdle: () => {
      whenIdleCalls += 1;
      return new Promise(() => {});
    },
  });
  const barrier = createSettleBarrier(reg);
  await barrier(undefined, { hasUI: true, signal: undefined });
  assert.equal(whenIdleCalls, 0);
});

test("settle barrier: hasUI false, nothing running resolves immediately", async () => {
  const reg = fakeRegistry({ hasRunning: false, whenIdle: () => Promise.resolve() });
  const barrier = createSettleBarrier(reg);
  await barrier(undefined, { hasUI: false, signal: undefined });
});

test("settle barrier: hasUI false with running jobs waits for whenIdle", async () => {
  let released!: () => void;
  const idle = new Promise<void>((res) => (released = res));
  const reg = fakeRegistry({ hasRunning: true, whenIdle: () => idle });
  const barrier = createSettleBarrier(reg);

  let settledBarrier = false;
  const p = barrier(undefined, { hasUI: false, signal: undefined }).then(() => (settledBarrier = true));
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settledBarrier, false);

  released();
  await p;
  assert.equal(settledBarrier, true);
});

test("settle barrier: aborting the signal while waiting calls cancelAll and resolves", async () => {
  const controller = new AbortController();
  const reg = fakeRegistry({ hasRunning: true, whenIdle: () => new Promise(() => {}) });
  const barrier = createSettleBarrier(reg);

  const p = barrier(undefined, { hasUI: false, signal: controller.signal });
  controller.abort();
  await p;
  assert.equal(reg.cancelAllCalls, 1);
});
