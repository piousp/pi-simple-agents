import type { AgentConfig } from "./agents.ts";

export const SUBAGENT_BASE_DESCRIPTION =
  "Launch a subagent in the background with `subagent {agent, task}`. " +
  "The call returns at once with a job id; the job's result is delivered later as a message in this conversation. " +
  "[NEVER] call this tool again to poll for or wait on a result, since it arrives automatically. " +
  "To run several subagents concurrently, call it once per task: each call starts its own independent background job. " +
  "A running job can be cancelled, steered, or queued a follow-up with the `subagent_job` tool, or with the user's `/subagents` command. " +
  "A job that has already settled can no longer be messaged. " +
  "Re-dispatch a run that settled as failed or errored, or was interrupted mid-run, with `subagent_job` action `retry`, " +
  "or resume it from the persisted child session with action `continue`; both relaunch with the original call's recorded " +
  "parameters when the launch acknowledgment persisted them, and with the agent's own defaults otherwise. " +
  "Interventions (cancel, steer, followUp, retry, continue) are on your own initiative, with no per-job cap, " +
  "so act on the same job as often as the situation calls for. " +
  "`status` and `list` are read-only and always allowed. " +
  "When a second recovery attempt fails the same way, stop and report instead of relaunching again. " +
  "Questions travel in both directions through `subagent_callback`, which carries `action` `ask` and `action` `answer`. " +
  "A subagent's `ask` waits for your answer inside that call: the answer is that call's result, so answer the question and the child carries on. " +
  "`ask` takes an optional `wait`: it defaults to true when a subagent asks you; " +
  "`wait: false` there returns the question id at once and the answer arrives later as a message. " +
  "`wait` is refused together with `to`. " +
  "To ask a direct child, put its job id in `to`: that call returns the question id at once and the child's answer arrives later as a message in this conversation. " +
  "No timeout of its own bounds the wait. " +
  "An unanswered question closes when its job settles, is cancelled, or its session ends, and the waiting call then returns that closure as an error. " +
  "The `subagent_job` `steer` and `followUp` actions never answer a question: they inject a message and leave an open question open.";

export const SUBAGENT_JOB_DESCRIPTION =
  "Manage a background subagent job launched by the `subagent` tool. " +
  "Target by job id from the subagent acknowledgment (e.g. `S1002`); `retry` and `continue` also accept a run id, " +
  "and without an id they resolve their target from settled runs on disk; cancelled runs are user intent and need an explicit id. " +
  "Actions: `status` (detail one job; without an id it auto-targets the single active job), " +
  "`list` (all running/recent jobs, newest first, plus the jobs your subagents launched, nested under the job that started " +
  "each one and read-only from this session; an action on one of those ids answers as if it were unknown in this session), " +
  "`cancel` (stop a running job), " +
  "`steer` (inject a message into a running job's live session to redirect it; an open question stays open; needs `message`), " +
  "`followUp` (queue a message for the end of the run; it extends the run; an open question stays open; needs `message`), " +
  "`retry` (re-dispatch a settled run as a NEW job), " +
  "`continue` (relaunch an interrupted run from its persisted child session, keeping its partial work; " +
  "the agent re-verifies half-done work first). " +
  "`status` and `list` are read-only and always allowed. " +
  "The other five are interventions: allowed on your own initiative, with no per-job cap, so act on the same job repeatedly. " +
  "When a second intervention fails the same way, stop and report instead of repeating it. " +
  "A question is asked and answered only through `subagent_callback`, which carries `action` `ask` and `action` `answer` in both directions: " +
  "a subagent's `ask` waits for your answer inside that call, and `wait: false` returns its question id at once. " +
  "`steer` and `followUp` never answer a question.";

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
