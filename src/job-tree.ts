import type { JobSnapshot } from "./background-jobs.ts";
import { toErrorMessage, WARN_PREFIX } from "./warn.ts";

export const MAX_LIST_DEPTH = 3;

const FIRST_JOB_NUMBER = 1001;

interface JobTreeNote {
  readonly owner: JobTreeSession;
  readonly childDir: string;
}

export interface JobNode extends JobSnapshot {
  /** Levels from this session's own job: 1 for a job this session launched, 2 and up for the nested ones. */
  readonly level: number;
  /** Jobs left out below MAX_LIST_DEPTH under this node; omitted when none. */
  readonly hidden?: number;
}

export interface JobTreeLinks {
  childDirOf(jobId: string): string | undefined;
  snapshotsOf(childDir: string): readonly JobSnapshot[] | undefined;
}

/**
 * A session's view of the job tree. The calls are ordered, and the order is not
 * enforced: the parent writes the note of a job it launched with noteChild
 * before that job's session calls attach, and attach comes before that
 * session's first publish. A publish before a successful attach is discarded,
 * so its list is lost without an error.
 */
export interface JobTreeSession {
  noteChild(jobId: string, childDir: string): void;
  attach(childDir: string | undefined): boolean;
  publish(list: readonly JobSnapshot[]): void;
  /** What this session's views show: its own jobs plus everything its child sessions published under them. Sweeps the notes of jobs that are gone, so callers stay pure. */
  listFor(own: readonly JobSnapshot[]): readonly JobNode[];
  /** Drops a job's branch once the job that launched it is done: the note and whatever that child session published. */
  dropChild(jobId: string): void;
  release(): void;
}

export interface JobTreeHub {
  mintJobId(): string;
  openSession(): JobTreeSession;
  subscribe(viewsChanged: () => void): () => void;
}

export function flattenJobTree(
  own: readonly JobSnapshot[],
  links: JobTreeLinks,
  maxDepth: number = MAX_LIST_DEPTH,
): readonly JobNode[] {
  const state: FlattenState = { nodes: [], links, maxDepth, seen: new Set(own.map((job) => job.id)) };
  for (const job of own) {
    appendJobNode(state, job, 1);
  }
  return state.nodes;
}

interface FlattenState {
  readonly nodes: JobNode[];
  readonly links: JobTreeLinks;
  readonly maxDepth: number;
  readonly seen: Set<string>;
}

// The jobs a job's own session published, in that session's newest-first order.
function childSnapshots(links: JobTreeLinks, jobId: string): readonly JobSnapshot[] {
  const childDir = links.childDirOf(jobId);
  if (childDir === undefined) return [];
  return links.snapshotsOf(childDir) ?? [];
}

function nodeOf(job: JobSnapshot, level: number): JobNode {
  return { ...job, level };
}

function withHidden(node: JobNode, hidden: number): JobNode {
  return hidden === 0 ? node : { ...node, hidden };
}

// Everything the cut leaves out, counted through every level below it: the
// marker promises how many jobs the reader is not seeing, so counting only the
// next level would understate a subtree that is two or more levels deep.
function hiddenJobs(state: FlattenState, jobs: readonly JobSnapshot[], visited: Set<string>): number {
  let hidden = 0;
  for (const job of jobs) {
    if (visited.has(job.id)) continue;
    visited.add(job.id);
    hidden += 1 + hiddenJobs(state, childSnapshots(state.links, job.id), visited);
  }
  return hidden;
}

function appendJobNode(state: FlattenState, job: JobSnapshot, level: number): void {
  const children = childSnapshots(state.links, job.id);
  const atLimit = level >= state.maxDepth;
  if (atLimit) {
    state.nodes.push(withHidden(nodeOf(job, level), hiddenJobs(state, children, new Set(state.seen))));
    return;
  }
  state.nodes.push(nodeOf(job, level));
  for (const child of children) {
    // A job reaches the list once: a child dir that points back at a job
    // already placed (a cycle) neither repeats it nor keeps the walk going.
    if (state.seen.has(child.id)) continue;
    state.seen.add(child.id);
    appendJobNode(state, child, level + 1);
  }
}

export function createJobTreeHub(firstJobNumber: number = FIRST_JOB_NUMBER): JobTreeHub {
  let nextJobNumber = firstJobNumber;
  const notes = new Map<string, JobTreeNote>();
  const published = new Map<string, readonly JobSnapshot[]>();
  // Weak: a session whose teardown never runs (a run with no extension binding)
  // must not leave a subscriber that flattens the whole tree on every other
  // session's progress event.
  const subscribers = new Set<WeakRef<() => void>>();

  // "S" for "subagent job"; four digits so ids read as a stable-width label
  // (S1001, S1002, ...) rather than a counter that looks like an array index.
  // One counter per process is what keeps a parent and its child sessions from
  // minting the same id out of their own registries.
  function mintJobId(): string {
    const jobId = `S${nextJobNumber}`;
    nextJobNumber += 1;
    return jobId;
  }

  const links: JobTreeLinks = {
    childDirOf: (jobId) => notes.get(jobId)?.childDir,
    snapshotsOf: (childDir) => published.get(childDir),
  };

  function openSession(): JobTreeSession {
    let attachedDir: string | undefined;

    // The notes of other sessions belong to the sweep those sessions run: this
    // live set never named their jobs in the first place.
    function sweep(liveJobIds: ReadonlySet<string>): boolean {
      let dropped = false;
      for (const [jobId, note] of notes) {
        if (note.owner !== session || liveJobIds.has(jobId)) continue;
        notes.delete(jobId);
        dropped = true;
      }
      return dropped;
    }

    const session: JobTreeSession = {
      noteChild: (jobId, childDir) => {
        notes.set(jobId, { owner: session, childDir });
      },
      attach: (childDir) => {
        if (childDir === undefined) return false;
        if (attachedDir === childDir) return true;
        if (!awaitsDir(childDir)) return false;
        attachedDir = childDir;
        return true;
      },
      publish: (list) => {
        if (attachedDir !== undefined) published.set(attachedDir, list);
        notifyViewsChanged();
      },
      listFor: (own) => {
        if (sweep(new Set(own.map((job) => job.id)))) notifyViewsChanged();
        return flattenJobTree(own, links);
      },
      dropChild: (jobId) => {
        const note = notes.get(jobId);
        if (note === undefined) return;
        notes.delete(jobId);
        published.delete(note.childDir);
        notifyViewsChanged();
      },
      release: () => {
        let dropped = sweep(new Set());
        // The parent's note outlives this session (it belongs to the parent),
        // so what was published is what has to go: a note pointing at a dead
        // session's leftovers would keep an empty branch in the parent's tree.
        if (attachedDir !== undefined) {
          dropped = published.delete(attachedDir) || dropped;
          attachedDir = undefined;
        }
        if (dropped) notifyViewsChanged();
      },
    };
    return session;
  }

  function awaitsDir(childDir: string): boolean {
    for (const note of notes.values()) {
      if (note.childDir === childDir) return true;
    }
    return false;
  }

  // One throwing subscriber must not keep the others from repainting, nor
  // break the publish that fired it (same containment as the job registry's
  // emitChange). A collected subscriber is dropped on the way through.
  function notifyViewsChanged(): void {
    for (const ref of subscribers) {
      const subscriber = ref.deref();
      if (subscriber === undefined) {
        subscribers.delete(ref);
        continue;
      }
      try {
        subscriber();
      } catch (err) {
        console.warn(`${WARN_PREFIX}job tree subscriber threw: ${toErrorMessage(err)}`);
      }
    }
  }

  function subscribe(viewsChanged: () => void): () => void {
    const ref = new WeakRef(viewsChanged);
    subscribers.add(ref);
    return () => {
      subscribers.delete(ref);
    };
  }

  return { mintJobId, openSession, subscribe };
}

const PROCESS_JOB_TREE_KEY = "pi-simple-agents:job-tree";

interface JobTreeScope {
  [PROCESS_JOB_TREE_KEY]?: JobTreeHub;
}

/**
 * The job tree of this process. The host loads extensions with jiti's module
 * cache off (node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/loader.js,
 * `moduleCache: false`), so a parent session and its subagent session each hold
 * their own copy of this module: a module-level singleton would give them two
 * trees, and the handshake from one would never reach the other. globalThis is
 * the copy both sides share.
 */
export function processJobTree(): JobTreeHub {
  const scope = globalThis as JobTreeScope;
  const existing = scope[PROCESS_JOB_TREE_KEY];
  if (existing !== undefined) return existing;
  const created = createJobTreeHub();
  scope[PROCESS_JOB_TREE_KEY] = created;
  return created;
}
