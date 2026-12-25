import type { AgentConfig } from "./agents.ts";

export const SUBAGENT_BASE_DESCRIPTION =
  "Launch a subagent in the background. Returns immediately with a job id; the job's result is delivered later as a message in this conversation. Do not call this tool again to poll for or wait on a result \u2014 it arrives automatically. To run several subagents concurrently, call this tool once per task (each call starts its own independent background job). A running job can be cancelled, steered, or queued a follow-up with the `subagent_job` tool, or with the user's `/subagents` command; a job that has already settled can no longer be messaged. A run that settled as failed or errored, or was interrupted mid-run, can be re-dispatched with `subagent_job` action `retry` or, when it left a persisted child session, continued from that point with action `continue` \u2014 both relaunch with the original call's recorded parameters when the launch acknowledgment persisted them, and with the agent's own defaults otherwise. Interventions (cancel, steer, followUp, retry, continue) are on your own initiative, with no per-job cap \u2014 you may act on the same job as often as the situation calls for. A subagent can also ask you a question mid-run, and you can ask a direct child one, with the `subagent_callback` tool: it carries `action` `ask` and `action` `answer` in both directions \u2014 the question arrives as a message in the session it was asked in, and the answer arrives later as a message in the asker's session, so nothing waits; put a direct child's job id in `to` when you ask it. The `subagent_job` `steer` and `followUp` actions never answer a question: they inject a message and leave an open question open. `status` and `list` are read-only and always allowed. Advice, not a rule: when a second recovery attempt fails the same way, stop and report instead of relaunching again.";

export const SUBAGENT_JOB_DESCRIPTION =
  "Manage a background subagent job launched by the subagent tool. Actions: status (detail one job; without an id it auto-targets the single active job), list (all running/recent jobs, newest first, plus the jobs your subagents launched, nested under the job that started each one and read-only from this session: an action on one of those ids answers as if it were unknown in this session), cancel (stop a running job), steer (inject a message into a running job's live session to redirect it; an open question stays open; needs message), followUp (queue a message for the end of the run; it extends the run; an open question stays open; needs message), retry (re-dispatch a settled run as a NEW job), continue (relaunch an interrupted run from its persisted child session, keeping its partial work; the agent re-verifies half-done work first). A question is asked and answered only through `subagent_callback`, which carries `action` `ask` and `action` `answer` in both directions; `steer` and `followUp` never answer a question. status and list are read-only and always allowed. The other five are interventions: allowed on your own initiative, with no per-job cap \u2014 you may act on the same job repeatedly. Advice, not a rule: when a second intervention fails the same way, stop and report instead of repeating it. Target by job id (from the subagent acknowledgment, e.g. S1002); retry/continue also accept a run id, and without an id they resolve their target from settled runs on disk (cancelled runs are user intent and need an explicit id).";

export function buildSubagentToolDescription(
  agents: ReadonlyArray<Pick<AgentConfig, "name" | "description">>,
): string {
  if (agents.length === 0) {
    return SUBAGENT_BASE_DESCRIPTION;
  }

  const lines = [...agents]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((agent) => `- ${agent.name}: ${agent.description.trim()}`);

  return `${SUBAGENT_BASE_DESCRIPTION}\n\nAvailable agents:\n${lines.join("\n")}`;
}
