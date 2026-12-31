# Repository rules

Instructions for agents working in this repository. Human-facing documentation lives in `README.md`.

## What this repository is

The pi extension that turns Markdown agent files into subagents: one file per agent, one tool call to run it, per-call overrides. Published to npm as `pi-simple-agents`. It was extracted from the `llm-skills` monorepo, so commits older than the extraction mention paths that do not exist here.

## Layout

- `extensions/index.ts` is the pi entry point: it registers the `subagent` and `subagent_job` tools, the `/subagents` command, the jobs widget and the status line.
- `src/` holds the implementation, one concern per module. Registration with pi happens only in `extensions/index.ts`.
- `skills/invoking-subagents/SKILL.md` is the skill published with the package and documents the tool contract. It travels in the tarball.
- `agents-examples/` holds example agent files, not the set of agents a user is expected to have.
- `test/unit/`, `test/e2e/`, `test/bench/` and `test/fixtures/`.
- `docs/REFERENCE.md` and `DEVELOPER.md` ship in the tarball; `docs/SIMPLIFICATION-PLAN.md` and `test/` do not. The allowlist is `files` in `package.json`.

## Checks before finishing

```sh
npm run typecheck
npm test
```

There is no build step: `tsconfig.json` sets `noEmit` and the tests run the TypeScript directly. The `ci` workflow runs both commands on every push and pull request; the publish workflow repeats them before staging a release.

`npm run test:e2e` drives a real pi session and is run by hand when a change touches subagent startup, the extension binding or MCP grace. `test/bench/` measures render and binding cost. Neither is part of the gate.

## Changelog

`CHANGELOG.md` follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/): an `## [Unreleased]` section at the top, one `## [X.Y.Z] - YYYY-MM-DD` section per released version, one short line per change under `Added`, `Changed`, `Deprecated`, `Removed`, `Fixed` or `Security`, and comparison links at the bottom. The notes are meant to be read by whoever upgrades: state the behavior change, not the refactor that produced it.

## Releasing

Manual, in four steps: bump `version`, commit and push to `main`, dispatch the `publish` workflow, then approve the staged version on npmjs.com. The workflow only stages, through npm trusted publishing (OIDC), so no token lives here. `DEVELOPER.md` has the full process, including the trust relationship that must be deleted and recreated whenever the repository or the workflow filename changes.

## Constraints

- No dependency when the runtime or an existing module covers the need. `yaml` is the only runtime dependency.
- The package ships TypeScript sources; nothing here is compiled before publishing.
