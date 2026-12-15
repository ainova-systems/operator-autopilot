# Roadmap

Planned work. Each entry states the problem it fixes and the shape agreed for it, so a contributor
can pick it up without re-deriving the reasoning. Shipped entries move to the CHANGELOG. Pack-side
work (phase skills, discovery, the forge contract) is in the operator packs repository's roadmap.

## A project with a root session

The design is [docs/root-sessions.md](docs/root-sessions.md): a root checkout whose sessions talk to
the person and watch the runtime, while the runtime and discovery stay deterministic. Built in this
order; each entry is useful on its own.

### 1. Root sessions

**Problem.** Nothing in the runtime talks to the person or watches the runtime itself.

**Shape.** An optional `root` section in `operator.yaml` declares the root sessions (communication,
persistent; monitor, a fresh session per event) as herdr tabs of the root checkout, and the daemon
starts and keeps them. Rules: design > Root sessions.

### 2. Events and directives

**Problem.** A failed or interrupted job, a run with no progress, or a subject ready for a quality
check is seen only by someone reading `operator jobs`, and the root has no supported way to steer
discovery.

**Shape.** The daemon delivers each event as a job of the monitor's operation, with the event as its
input, so dedupe, retries and history come with it. Directives on a subject (`hold`, `priority`,
`route`) are kept in project state with who set them and when, and discovery reads them.

### 3. Permanent and on-demand slots

**Problem.** Slots are declared and created by hand, keep the previous task's temporary files, and
more parallel work needs a manifest edit and a restart.

**Shape.** `count` stays the number of permanent slots; the runtime creates their worktrees and
resets them on every task change. `operator slot add <pool> --for <subject>` adds an on-demand slot
for one task, disposed of once the task ended and its tabs closed. Design > Slots.

### 4. A primary host

**Problem.** Hosts sharing a project are peers, so exclusive operations move between them and a root
on each would be two conversations with one person.

**Shape.** `primary: <host>` runs the root sessions and every exclusive operation; other hosts run
only their own slots. Fail-over is left out. Design > Several hosts.

### 5. Seeing runs on worker hosts

**Problem.** `operator activity` and herdr tabs are local to a host, so the root cannot see what a
worker's session is doing.

**Shape.** Each daemon records a snapshot of its running jobs (pane status, last message, last
movement) in project state, and `operator activity` reads it on any host.

### 6. `operator init`

**Problem.** A new project is set up from paste-ready prompts: each run differs, prerequisites fail
one at a time, and no root session results.

**Shape.** An idempotent command: check prerequisites and stop naming what is missing, write a
minimal `operator.yaml` and install the packs, start the root sessions and hand the communication
session the setup prompt as its first task. Design > Setting up a project.
