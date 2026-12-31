## Answering a subagent's question

`subagent_callback` is the one tool for questions, in both directions: a child asks the session
that launched it, and a session asks a direct child job. One `action` field decides which half of
the cycle a call is, and an optional `wait` decides whether a question put to the caller returns
the answer inside that same call:

```json
{"action": "ask", "question": "Which schema should the migrations target?"}
```
```json
{"action": "ask", "question": "Which schema should the migrations target?", "wait": false}
```
```json
{"action": "ask", "to": "S1001", "question": "Which schema do the migrations target?"}
```
```json
{"action": "answer", "id": "Q1001", "answer": "Use the Postgres schema under db/migrations; ignore the legacy one."}
```

`ask` without `to` goes to the session that launched this run and waits for the answer inside that
call by default: `wait` defaults to `true` there, so the call stays open and the job stays
`running` while it waits, and the answer is that same call's own result, verbatim. A blocking
question's answer writes no `subagent-answer` message into the child's session: the call's result
is the whole of what the child receives, and it carries on with the answer in its context. Pass
`wait: false` there to keep the non-blocking path: the call returns the question id at once, and
the answer arrives later as a `subagent-answer` message in the session that asked. Every question
carries a process-unique id (`Q1001`, `Q1002`, ...), so several can be open on one job at a time;
put every point you need into a single message anyway, since one id answers one question.

`ask` with `to` asks a direct child job and never waits: it returns the question id at once, and
the child's answer arrives later as a `subagent-answer` message in this session. `wait` is refused
alongside `to` as a validation error before any question opens, and so are a non-boolean `wait`
and `wait` on `action: "answer"`. `to` names a direct child job, which must be running with a live
session: a question asked of an unknown, settled or still-starting job is refused with the state
it is in, and nothing is delivered. Without `to` the question goes to the session that launched
this run, which is the child's side of the contract. A top-level session has no caller to ask, so
there `to` is required, and a nested job — a grandchild — is never a target from above it.

The question lands in the other session as a `subagent-question` message carrying the job, the
agent, the direction, the question id and the question verbatim, plus the line that says how to
answer it. It is delivered with `steer` semantics: at the next turn boundary, after the current
tool calls finish and before the next model call, without aborting anything in flight, so the
receiving session reads it mid-task and is told to answer with that one call and continue its
task unchanged. A non-blocking question's answer comes back as a `subagent-answer` message with
the answer verbatim, and it is the whole of what the other side receives; a blocking question's
answer is the waiting call's own result instead. Either way put the decision in the answer rather
than a pointer to where the decision lives. [ALWAYS] answer when the decision actually matters:
the other side cannot go on without it.

`answer` takes the id exactly as the question message carried it. An id resolves only in the
session it was asked in, so an unknown id answers like one from another session, and a question
that has already closed is refused with the reason it closed.

There is no timeout of its own to configure, and nothing to wait out: a blocking `ask` is bounded
only by the child run's own deadline — the `timeoutMs` resolved for that run, the 24-hour ceiling
when no layer sets one — which settles the run, and by a job cancel or the owning session's end.
A question closes without an answer when its job settles, when its job is cancelled, or when the
session that owns it ends; the waiting call then returns that closure as an error, a later
`answer` is refused with the same closure, and the question's outcome is recorded under its id. A
blocking question's ending emits no `subagent-question-closed` notice; a question the session
asked a direct child job still closes with that message to the asker, when its session is still
live, naming the reason. Silence therefore reads as "decide it yourself", never as "stop".

`steer` and `followUp` are interventions and never answers: they inject into the child's live
session and leave an open question exactly as it was.

The capability is switchable by whoever runs it:

- Per agent, with `disallowedTools: subagent_callback` in the agent's frontmatter, or in its
  `settings.json` override. `disallowedTools: subagent` does not turn it off: launching a child
  and reporting back to the launcher are separate directions.
- Globally, with `"disallowChildCallback": true` under the `pi-simple-agents` key of
  `settings.json`. Absent means enabled.

Every session registers the tool, so the switch is what withholds it: the name is kept out of the
child's allowlist and named in its session's `excludeTools`, which removes the session's own
registered copy along with the injected one. A child that cannot hold the tool runs exactly as it
did before the tool existed.
