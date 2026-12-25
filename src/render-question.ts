import type { MessageRenderer } from "@earendil-works/pi-coding-agent";
import { Box, Text } from "@earendil-works/pi-tui";
import type { JobSnapshot, SettledQuestion } from "./background-jobs.ts";
import { answerHint, type SubagentQuestionMessageDetails } from "./job-messages.ts";

export type QuestionDisplayStatus = "pending" | "answered" | "closed" | "cancelled";

// The part of a persisted subagent-question message the resolver reads: the job
// it belongs to and the id the registry minted for that question.
export interface QuestionStatusSource {
  readonly jobId?: string;
  readonly questionId?: string;
}

// The part of a job snapshot the resolver reads: the run's state and its
// callback block, both taken from the snapshot's own declaration (see
// JobSnapshot in src/background-jobs.ts) rather than restated here.
export type QuestionJobSource = Pick<JobSnapshot, "state" | "callback">;

/** What a question's own recorded ending maps to. An answer is the only ending
    that reads as answered; the two failures keep their own suffix because they
    are different stories (withdrawn by the asker, or cancelled with the job). */
const RECORDED_STATUS: Record<SettledQuestion["outcome"], QuestionDisplayStatus> = {
  answered: "answered",
  cancelled: "cancelled",
  closed: "closed",
};

/**
 * Derives what a persisted question should display now, from the message's own
 * identity and the job's live snapshot. Precedence, in order:
 *
 * 1. No identity and no snapshot → `pending`: a message written before
 *    `questionId` existed, or a job the registry no longer holds (pruned, or pi
 *    restarted) shows as it was when it was sent.
 * 2. The snapshot's open questions include this one → `pending`.
 * 3. The question's own recorded ending (`callback.settled`) decides: an
 *    `answered` entry → `answered`, `cancelled` → `cancelled`, `closed` →
 *    `closed`. This is the rule: one question's ending never implies another's.
 * 4. Last resort, for snapshots that carry no record for this question — an
 *    older registry, or a job whose record was pruned while the counters
 *    survived — the lifetime totals are read as before: any answer →
 *    `answered`. It outranks `cancelled` on purpose: a question that got its
 *    answer must not read as cancelled because the job was cancelled after it.
 * 5. The job is `cancelling` or `cancelled` → `cancelled`.
 * 6. Anything else → `closed`: settled without an answer (question timeout, or
 *    the run failed or errored out from under it).
 *
 * Known approximation, now confined to rule 4: the totals keep no per-question
 * history, so where the record is missing two *past* questions of the same job
 * share whatever verdict those totals imply — the first one inherits `answered`
 * as soon as any later question is answered.
 */
export function resolveQuestionStatus(
  details: QuestionStatusSource | undefined,
  snapshot: QuestionJobSource | undefined,
): QuestionDisplayStatus {
  if (details?.jobId === undefined || details.questionId === undefined || snapshot?.callback === undefined) {
    return "pending";
  }
  const { questionId } = details;
  const { callback, state } = snapshot;
  if (callback.pending?.some((open) => open.id === questionId)) return "pending";
  // The ending recorded for this very question outranks the lifetime totals:
  // those say some question of this job was answered, never which one.
  const recorded = callback.settled?.find((entry) => entry.id === questionId);
  if (recorded !== undefined) return RECORDED_STATUS[recorded.outcome];
  if (callback.answered > 0) return "answered";
  return state.status === "cancelling" || state.status === "cancelled" ? "cancelled" : "closed";
}

// What the renderer paints for a status: the background token of the host's
// theme and the suffix appended to the title. `closed` and `cancelled` share
// the error background and differ only by their suffix.
export interface QuestionStatusView {
  readonly bgToken: "toolPendingBg" | "toolSuccessBg" | "toolErrorBg";
  readonly titleSuffix: string;
}

const STATUS_VIEWS: Record<QuestionDisplayStatus, QuestionStatusView> = {
  pending: { bgToken: "toolPendingBg", titleSuffix: "" },
  answered: { bgToken: "toolSuccessBg", titleSuffix: " \u00b7 answered" },
  closed: { bgToken: "toolErrorBg", titleSuffix: " \u00b7 no answer" },
  cancelled: { bgToken: "toolErrorBg", titleSuffix: " \u00b7 cancelled" },
};

/** The background and title suffix every display status maps to. */
export function questionStatusView(status: QuestionDisplayStatus): QuestionStatusView {
  return STATUS_VIEWS[status];
}

// The job snapshot a question message's status is resolved from, looked up by
// the job id the message carries.
export type GetQuestionJob = (id: string) => QuestionJobSource | undefined;

// Renders the persisted subagent-question message as the block the host paints:
// the title carrying the question's current status, the question itself, and
// the line that says how to answer. The status is resolved from the live
// snapshot on every paint, so the background follows the question as it
// settles.
export function createRenderQuestionMessage(getJob: GetQuestionJob): MessageRenderer<SubagentQuestionMessageDetails> {
  return (message, _options, theme) => {
    const details = message.details;
    const who = details?.task?.agent ?? "subagent";
    const job = details?.jobId ? ` \u00b7 job ${details.jobId}` : "";
    const question = details?.question ?? (typeof message.content === "string" ? message.content : "");
    const hint = details?.questionId ? theme.fg("dim", answerHint(details.questionId)) : undefined;

    let builtFor: QuestionDisplayStatus | undefined;
    const box = new Box(1, 1);

    function build(status: QuestionDisplayStatus): void {
      const view = questionStatusView(status);
      const title = `${theme.fg("toolTitle", theme.bold(`subagent ${who} asks`))}${theme.fg("dim", `${job}${view.titleSuffix}`)}`;
      box.setBgFn((t) => theme.bg(view.bgToken, t));
      box.clear();
      box.addChild(new Text(`${title}\n${question}${hint === undefined ? "" : `\n${hint}`}`, 0, 0));
    }

    return {
      render: (width: number) => {
        const status = resolveQuestionStatus(details, details?.jobId ? getJob(details.jobId) : undefined);
        if (builtFor !== status) {
          build(status);
          builtFor = status;
        }
        return box.render(width);
      },
      invalidate: () => {
        builtFor = undefined;
        box.invalidate();
      },
    };
  };
}
