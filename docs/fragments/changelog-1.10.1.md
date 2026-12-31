## [1.10.1] - 2026-12-31

### Added

- `subagent_callback` takes an optional `wait` boolean on `action: "ask"`. For an ask with no `to` it defaults to `true`: the call waits inside itself, the job stays `running`, and the parent's answer is that call's result verbatim, with `details: { questionId }`. `wait: false` returns the question id at once and delivers the answer later as a `subagent-answer` message, as before.
- the wait is resolved by the job registry through `askAndWait` on the callback channel and a waiter per question id, so an answer, a job settle, a cancel and the owning session's end each close the question and hand that outcome to the waiting call.

### Changed

- an `ask` with `to` (parent to a direct child) never waits: it returns the question id at once and the child's answer arrives as a message. Passing `wait` together with `to` is a validation error, as are a non-boolean `wait` and `wait` on `action: "answer"`.
- the waiting ask has no timeout of its own: it is bounded by the child run's resolved `timeoutMs` (24 h ceiling). When that deadline ends the run, the job settles, the question is recorded closed, the call returns that closure as an error, and a late `answer` is refused with the same closure.
- the `subagent` and `subagent_job` descriptions and the callback sections of `docs/REFERENCE.md`, `DEVELOPER.md` and `skills/invoking-subagents/SKILL.md` describe the `wait` contract, including both defaults, the refusal with `to` and the bound taken from the child run's `timeoutMs`.

### Fixed

- a child that asks its parent a question and has no other work no longer ends its turn before the answer arrives, which used to settle the job, close the question as `job-settled` and reject the parent's answer as a closed question, forcing the run to be relaunched.
- an answered blocking question writes no `subagent-answer` message into the child's session and its closure emits no `subagent-question-closed` notice, so the answer reaches the child once as the tool result; non-blocking questions keep the message delivery.
