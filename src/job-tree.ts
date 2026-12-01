import type { JobSnapshot } from "./background-jobs.ts";
import { toErrorMessage, WARN_PREFIX } from "./warn.ts";

export const MAX_LIST_DEPTH = 3;

const FIRST_JOB_NUMBER = 1001;

interface JobTreeNote {
  readonly owner: JobTreeSession;
  readonly childDir: string;
}

export interface JobNode extends JobSnapshot {
  readonly depth?: number;
  readonly foreign?: boolean;
  readonly deeper?: number;
}

export interface JobTreeLinks {
  childDirOf(jobId: string): string | undefined;
  snapshotsOf(childDir: string): readonly JobSnapshot[] | undefined;
}

export interface JobTreeSession {
  noteChild(jobId: string, childDir: string): void;
  attach(childDir: string | undefined): boolean;
  publish(list: readonly JobSnapshot[]): void;
  links(): JobTreeLinks;
  sweepNotes(liveJobIds: ReadonlySet<string>): void;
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

function nodeOf(job: JobSnapshot, depth: number): JobNode {
  return depth === 1 ? job : { ...job, depth, foreign: true };
}

function withDeeper(node: JobNode, deeper: number): JobNode {
  return deeper === 0 ? node : { ...node, deeper };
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

function appendJobNode(state: FlattenState, job: JobSnapshot, depth: number): void {
  const children = childSnapshots(state.links, job.id);
  const atLimit = depth >= state.maxDepth;
  if (atLimit) {
    state.nodes.push(withDeeper(nodeOf(job, depth), hiddenJobs(state, children, new Set(state.seen))));
    return;
  }
  state.nodes.push(nodeOf(job, depth));
  for (const child of children) {
    // A job reaches the list once: a child dir that points back at a job
    // already placed (a cycle) neither repeats it nor keeps the walk going.
    if (state.seen.has(child.id)) continue;
    state.seen.add(child.id);
    appendJobNode(state, child, depth + 1);
  }
}

export function createJobTreeHub(firstJobNumber: number = FIRST_JOB_NUMBER): JobTreeHub {
  let nextJobNumber = firstJobNumber;
  const notes = new Map<string, JobTreeNote>();
  const published = new Map<string, readonly JobSnapshot[]>();
  const subscribers = new Set<() => void>();

  function mintJobId(): string {
    const jobId = `S${nextJobNumber}`;
    nextJobNumber += 1;
    return jobId;
  }

  function openSession(): JobTreeSession {
    let attachedDir: string | undefined;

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
        const childDir = attachedDir;
        if (childDir === undefined) return;
        published.set(childDir, list);
        notifyViewsChanged();
      },
      links: () => ({ childDirOf: (jobId) => notes.get(jobId)?.childDir, snapshotsOf: (childDir) => published.get(childDir) }),
      sweepNotes: (liveJobIds) => {
        for (const [jobId, note] of notes) {
          // The notes of other sessions belong to the sweep those sessions run:
          // this live set never named their jobs in the first place.
          if (note.owner !== session || liveJobIds.has(jobId)) continue;
          notes.delete(jobId);
        }
      },
      release: () => {
        for (const [jobId, note] of notes) {
          if (note.owner === session) notes.delete(jobId);
        }
        // The parent's note outlives this session (it belongs to the parent),
        // so what was published is what has to go: a note pointing at a dead
        // session's leftovers would keep an empty branch in the parent's tree.
        if (attachedDir !== undefined) published.delete(attachedDir);
        attachedDir = undefined;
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
  // emitChange).
  function notifyViewsChanged(): void {
    for (const subscriber of subscribers) {
      try {
        subscriber();
      } catch (err) {
        console.warn(`${WARN_PREFIX}job tree subscriber threw: ${toErrorMessage(err)}`);
      }
    }
  }

  function subscribe(viewsChanged: () => void): () => void {
    subscribers.add(viewsChanged);
    return () => {
      subscribers.delete(viewsChanged);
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
