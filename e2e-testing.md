# End-to-end testing

How to exercise the extension by hand in a real pi session before publishing a change. The unit
suite (`npm test`) stubs the host session, the job registry and the model; a manual run is the only
thing that proves the extension binds in the host, that its tools and messages reach a real model,
and that a subagent behaves as the contract says.

`npm run test:e2e` drives a real pi session for the hardened paths (subagent startup, extension
binding, MCP grace). Use it when the change touches those. Everything else that changes observable
behavior — a tool parameter, a message, a lifecycle state, a view — is checked here, by hand,
before the change is declared done.

## Before starting

1. `npm run typecheck` and `npm test` are green.
2. You have a pi with the model you will use working, and its provider extension available if the
   provider is served by one.
3. The working tree is on the branch you are testing, and you will load the extension from that
   working tree, not the installed copy.

## Launch the session

Run pi interactively, in its own terminal, with extension discovery off and both extensions
loaded explicitly:

```sh
pi -ne -e <path to the provider extension> -e <repo>/extensions/index.ts --model <provider/model> --thinking low
```

Why each flag matters:

- `-ne` disables extension discovery and built-in extensions, so only the explicit `-e` paths load.
  Without it the installed `pi-simple-agents` from npm loads too, and you would be testing that
  copy instead of the working tree.
- `-e <repo>/extensions/index.ts` (or the repository directory) loads the extension under test from
  the working tree.
- `-e <path to the provider extension>` loads the provider of the model you picked, when the
  provider is an extension.
- `--model` and `--thinking` are explicit: never inherit the model of another session or of the
  user's settings, never pick a slower flex variant, and keep the thinking level low so the test
  is cheap and deterministic.

Read the startup banner before typing anything: its Extensions list must name the working-tree
extension and the provider extension and nothing else. If the installed copy appears, stop and fix
the launch.

## Rules for the session's model

- An interactive session, never headless: the point is the live session, its tool injection and
  its turn lifecycle.
- Tell the model in the first prompt not to call the advisor or any escalation tool you do not want
  in the test. Repeat it in every prompt you send by hand.
- Subagents must run with the same model and thinking level as the coordinator. Agent files and
  settings carry their own `model` and `thinking`; pass the override on every `subagent` call
  (`model`, `thinking`) so a test never falls back to another model or provider.
- One rule per prompt, with the end state spelled out, so a failure can be told apart from a model
  that did not follow the script.

## Scenarios

Pick the ones the change can break, and at least one from each area it touches.

### Subagent call and result

Launch `subagent` with an agent that needs no file work (for example `worker`), with the model and
thinking overrides, and a task that answers a fixed word. Expect the ack line with the job id, the
running-jobs widget entry, and later the completion message carrying that word and the usage footer.

### Child asks the parent and waits

The default for an `ask` with no `to` is to wait inside the call. Have the subagent call
`subagent_callback` with `action: "ask"` and no `to`, with a question, and tell it to answer the
question's answer verbatim and stop.

Expect, in order:

1. The parent receives a `subagent-question` block naming the job, the question and a question id.
2. The child job stays `running` while the question is open — even when the child has no other work
   to do. `/subagents status` and the widget show `waiting for answer`.
3. Answering with `subagent_callback` `action: "answer"`, the id and the decision makes the child's
   blocked call return the decision as its tool result, verbatim, and the child's next turn reads
   it.
4. The job completes with the word the child answered.

The child's own transcript is the proof: its `subagent_callback` call is followed by a tool result
whose text is the answer itself.

### Child asks and does not wait

Same question with `wait: false`. Expect the call to return the question id at once, the child to
keep working, and the answer to arrive later as a `subagent-answer` message in the child's session.

### Parent asks a child

From the parent, call `subagent_callback` with `action: "ask"`, `to: <job id>` and a question.
Expect the call to return the question id at once; the child receives a `subagent-question` message
and answers with `subagent_callback` `action: "answer"`, id included; the answer reaches the parent
as a `subagent-answer` message. Passing `wait` together with `to` must be rejected with a
validation error and nothing sent.

### Closures without an answer

- Cancel the job while a question is open (`/subagents cancel <id>` or `subagent_job` `cancel`):
  the question closes, the blocked call returns an error that names the closure, and a late
  `answer` is refused with the reason.
- Let a waiting child run out its `timeoutMs` (use a short one on the call) with the question
  unanswered: the run settles as timed out and the call returns the closure, not a hang.

### Interventions are not answers

With a question open, `steer` and `followUp` into the job leave the question open and the blocked
call still waiting. Only `subagent_callback` `action: "answer"` answers it.

### Refused launch and recovery paths

For changes around guard chains, retries or continuation: launch against a settled job id, a
cancelling job, or a job with no live session yet, and read the error each guard returns; then
`retry` a settled failed run and `continue` an interrupted one, and check the new job id, the
replayed parameters and the result.

## Where the evidence lives

- Parent session: the session's `.jsonl` file records every message, tool call and tool result as
  the TUI saw them.
- Child transcript: under the session's directory, the run's `call_<id>/run-<n>/session.jsonl`.
  Read it to confirm the exact tool result the child received, the model and provider recorded for
  the child, its `stopReason` and any `errorMessage`.
- Job views: `/subagents list`, `/subagents status <id>` and `/subagents peek <id>` for the state
  and the open questions. `/subagents session <id>` for the spend the run recorded.

A passing TUI conversation is not proof by itself: confirm the tool result text, the job states and
the closure outcomes in the transcripts before declaring the change tested.

## What a manual run does and does not prove

- It proves the extension loads and binds in a real pi session, the injected tool reaches the
  model, messages are delivered and turns are triggered, and the observable outcomes match the
  contract.
- It does not prove the edge cases: those belong to the unit suite. If a manual run finds a defect
  the unit suite does not cover, add the unit test first, then fix.
- Record what you ran and what you saw when the change is summarized, including the model and
  thinking level used.
