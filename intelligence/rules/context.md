# Operator (ainova-systems/operator-autopilot)

A small, generic runtime: it runs a project's operations - scripts and agent CLIs -
on timers and named triggers, with its state in Ainoflow, optionally placing runs in herdr tabs.
Published as `@ainova-systems/operator` with the `operator` CLI.

**The boundary is the design.** The runtime knows operations, triggers, pools, state and delivery.
It does not know milestones, labels, pull requests, review, merge or release: a project's own
scripts and skills decide those and return a contract result. Adding a workflow is a manifest
change in that project, never a runtime change. A feature that needs the runtime to understand a
project's process is in the wrong repository.

**A run a person watches is a session they can steer.** That is why the runtime places runs in
terminals: the owner asks a slot's agent a question or redirects it while it works. Claude work in
a tab is `kind: interactive`. `kind: agent` (`claude -p`, `codex exec`) answers and exits and nobody
can talk to it, so it belongs to unattended runs; in a tab it only shows output, and a change that
polishes that output instead of making the run interactive solves the wrong problem.

**Projects set themselves up from the setup task alone.** `operator init` hands a project's root
session `templates/root/setup.md`, and that task is the only place a project learns what Operator
needs from it. A change that adds or changes what a project can or must do - a manifest key, a result
or input contract field, a CLI command a project's scripts call, an obligation such as ending its
subjects - updates the setup task in the same change: what it is, whether it is required or optional,
and what goes wrong without it. A review treats a missing setup-task update for such a change as a
Critical finding, because the project that needs the feature never hears of it.

## Layout

```
src/
  cli.ts          the operator CLI (validate, run, trigger, enqueue, jobs, job, waits, status, state, claim, queue, job-exec)
  manifest.ts     operator.yaml: workflows, triggers (every/cron/on), operations, pools; all problems at once
  contract.ts     contract 1: the input file every run gets, the result file it writes back
  daemon.ts       leader lease, timers, dispatch into pools, observe runs, collect results, restart adoption
  triggers.ts     timer slots and named triggers (resume a wait, else the workflow's `on:` trigger)
  jobs.ts waits.ts job and wait records; job ids are dedupe keys (workflow, operation, subject, trigger id)
  pools.ts        limit pools on Guard, workspace pools on renewable Shield leases; a named member, read placement
  launch.ts job-exec.ts runfiles.ts   run directory, detached wrapper, heartbeat and exit.json
  collect.ts      exit + result file -> contract result (Codex output -> result via `then`)
  engines.ts      argv for command / claude -p, or a claude session when attended / codex exec (resume per subject)
  herdr.ts        the herdr CLI calls: own tab, metadata, run, close, status, notification
  hc.ts           the same calls on Herdr Core (`hc`): a labelled terminal stands for tab and pane
  terminal.ts     which of the two the manifest's `terminal` names (hc when unset)
  pause.ts        the control/pause record the daemon reads before it starts anything
  claims.ts       compare-and-set leases on opaque subjects (reserved collection subject-claims)
  slot-holds.ts   which members hold a subject's unfinished work; subject holds and releases
  subject-tabs.ts the per-subject tab record: its collection, shape and key
  queue.ts        a private work queue with fixed status transitions (reserved collection work-queue)
  locks.ts        ends a lock only by its token (shortened to a second), never by deleting its key
  redact.ts       strips lock, lease and slot tokens from everything a command prints
  status.ts       operator status: a bounded, read-only, versioned snapshot of health and work (docs/status.md)
  tasks.ts        the task list a result publishes: rules, the kept state and cards, the read with the runtime's facts (docs/tasks.md)
  notes.ts        a person's notes about a subject: rules, the create-only record, delivery state (reserved collection notes, docs/notes.md)
  session-events.ts what happened to a branch, typed into the person's session in a manual slot: rules, the create-only record, delivery (reserved collection session-events, docs/events.md)
  service.ts      the systemd user unit and `operator service` install / uninstall / status
  state/          one interface; ainoflow.ts (HTTP) and file.ts (tests and dry runs only)
fixtures/demo/    a complete example project used by tests and the live demo
```

## Invariants

- A duplicate trigger is one job: the create-only write of a deterministic job id is the dedupe.
- Exit 0 without a valid result file is a failure. Business success is the operation's evidence,
  never the runtime's inference.
- A run is collected from its run directory, never from screen state. A restarted daemon adopts a
  live run and re-runs one whose wrapper died; it never starts the same attempt twice.
- The runtime never answers an agent prompt; a pane becoming `blocked` raises a notification and, with
  root sessions, a root inbox notice of what it asks. Into a run's
  session it types only the idle nudge, when it sits without a result (`runtime.idleNudge`), and its
  subject's notes; into a person's own session only the events of its branch, in a slot with `events: session`.
- An interactive run is collected like any other: its result file is the proof. The wrapper ends the
  session after that file is written, because the slot goes to the next run; the terminal is where
  it runs, never how its end is decided. A kept or per-subject session is handed over instead, and
  ends only when the runtime closes its tab or the next run of its operation takes the tab.
- The runtime closes a tab, ends a kept session or reuses a per-subject tab only when herdr reports
  its pane idle, done, gone, or `unknown` twice in a row; working, blocked or no answer wait for a
  later poll, however long. One exception: the retry of an interrupted run replaces its tab when herdr
  reports the pane working or blocked and names the session there as that run's own, which herdr
  resumed after the run's wrapper was gone.
- A workspace member that holds unfinished work of one subject (an open wait, a queued job, a kept
  tab, or a `hold: subject` pool's subject hold) is never handed to another subject's job that names
  no member. Holds come from the runtime's own records - slot, subject and the runs in it - never from
  a project's process; they end with those records, a result's `endSubjects`, or `operator slot
  release`. In doubt - a failed run, an unreadable state - the slot is held; a member nothing ran in is free.
- The file state driver is for tests and dry runs; a live daemon refuses it unless told explicitly.
- Every Ainoflow feature the runtime relies on is checked through `/api/v1/capabilities` at start.

## Conventions

- TypeScript with erasable syntax only (`erasableSyntaxOnly`): Node runs `src/*.ts` directly in
  tests, `npm run build` emits `dist/`. Relative imports carry the `.ts` extension.
- Named exports and imports only. Errors are `OperatorError` with a stable `code`.
- Log lines are `<iso> <LEVEL> <message> key=value ...`; every externally visible action and every
  decision (queued, started, interrupted, finished, why) has an INFO line.
- Tests are colocated `*.test.ts` on `node:test`; integration tests use the file driver, real
  temporary directories and real processes (a crash test kills a real daemon).
- Dependencies stay minimal: `yaml` at runtime; `typescript` and `@types/node` for development.

## Commands

```bash
npm ci
npm run typecheck
npm test
npm run test:pack
node src/cli.ts validate --manifest fixtures/demo/operator.yaml --offline
```
