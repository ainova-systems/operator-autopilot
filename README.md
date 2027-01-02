# Operator

Operator runs your team's development work on your own machines. You queue tasks. Operator gives each
task a free slot, and AI agents (Claude Code, Codex) take it through its phases: plan, implement,
check, review. You make only the decisions that are yours: you answer the questions, and you accept
what gets merged.

![The task board in Herdr Desktop, in seven steps. 1: task ACME-164 is queued in Ready. 2: a slot frees up and ACME-164 moves to In progress. 3: the agent implements it while other tasks move on. 4: ACME-164 asks a question, its card says Needs you, and the Operator button shows 1. 5: the question is answered and the work goes on. 6: ACME-164 moves to Review for tests, CI and review. 7: ACME-164 is ready to merge and waits for the owner's accept, while the freed slot starts the next task.](https://raw.githubusercontent.com/ainova-systems/operator-autopilot/master/docs/images/task-flow.gif)

*The task board: work keeps moving by itself, and you are called only for decisions. The same story as steps:*

1. **You** queue a task. It waits in *Ready* until a slot is free.
2. **Operator** starts it in a free slot. A slot is a separate copy of the repository (a git worktree)
   on one of your machines.
3. **Operator** lets an agent plan and implement it. Other tasks move on in other slots at the same time.
4. **You** get a question when a decision is yours. The Operator button shows how many questions wait.
5. **You** answer. The work goes on from where it stopped.
6. **Operator** runs the checks: tests, CI and a review.
7. **You** accept the pull request, and only then it merges. A freed slot can take the next queued task.

## What Operator handles for you

The runtime does these for any project:

- **Several tasks in parallel.** Each slot is its own working copy of the repository. With
  `worktree: true` the runtime creates it as a git worktree and resets it for each new task. A slot
  that holds unfinished work of one task is not given to another task.
- **Waiting, then going on.** A run can end with a wait - for CI, for an answer - and free its process.
  A timer or a trigger starts the next step later.
- **Retries and stuck jobs.** A run that fails in a retryable way runs again, as often as you allow. A
  run whose process died runs again. A job that failed after its retries, or that waits too long in
  the queue, goes to the monitor: a session that looks into it, when the project has a root session.
  An interactive session that sits idle without a result gets a reminder.
- **Provider usage limits.** When Claude or Codex reports that its usage limit is reached, the task
  waits for the reset and then goes on, without spending a retry. With `fallback` set, an operation
  can run a task on the other engine, Claude or Codex, instead of waiting for the reset.
- **Several hosts.** One project can use slots on several machines; they share the project's state.
- **Questions in one place.** Every question that waits is listed by `operator status`, in the
  Operator panel, and in the root session: the Claude session where you talk to the project.

The phases themselves come from a **workflow**: the project's own scripts and skills, or the
recommended pull-request workflow from the [operator packs](https://github.com/ainova-systems/operator-packs).
The workflow decides what a phase is, when a task is planned, implemented, checked or reviewed, how it
waits for CI, and when a pull request merges. The runtime alone knows nothing about pull requests: it
runs the operations a project declares.

What Operator does not do:

- The runtime never merges and never answers an agent's question for you. In the recommended workflow a
  pull request merges only after you accept it ([merge gates](docs/patterns/merge-gates.md)); the one
  exception is a clarification pull request: it changes only documents, records your answers, and
  merges when CI passes, because your answers were its review.
- It does not run your work in someone else's cloud. Agents run on hosts you own, with the accounts you
  signed in. A project's state stays in a folder on the host, or in Ainoflow when you choose it, which a
  project on several hosts needs.

![The Operator panel in six steps: three slots on two hosts all run while three tasks wait; a slot finishes and takes the next queued task; a question waits, its slot stays reserved and the Operator button shows 1; after the answer the reserved slot runs again; another slot frees up and takes the next task; the queue is empty and every slot is busy.](https://raw.githubusercontent.com/ainova-systems/operator-autopilot/master/docs/images/slots.gif)

*The Operator panel: a slot that frees up takes the next queued task, and a question holds only its own slot.*

## Install

Operator has two parts. The runtime goes on each host that does the work. The Desktop extension is
optional and goes on your own computer, so you can see the work.

**On each host (a VM, a server or a workstation).** Sign in to Claude Code (and Codex, and your code
host's CLI) as the user that will run the work. Then:

```sh
npm install --global @ainova-systems/operator
cd <your repository>
operator init
```

`operator init` checks what is missing, writes a starter, and opens the root session, which fits
the workflow to your repository. When you say go, it installs the background service
(`operator service install`). A project on several hosts keeps its state in
[Ainoflow](https://ainoflow.io) and needs its key on each host. [Fast start](#fast-start) has the
prompts and every detail.

**On your computer, with Herdr Desktop 0.1.21.** With Node.js 24 or newer and `herdr-app` on `PATH`,
run these outside any project folder:

```sh
npx @ainova-systems/operator@latest herdr install     # adds the Operator and Tasks buttons
npx @ainova-systems/operator@latest herdr update      # after a new release
npx @ainova-systems/operator@latest herdr uninstall   # takes back everything it added
```

The extension only shows what your hosts report. An empty board means that no host reports yet. The
[Desktop guide](https://github.com/ainova-systems/operator-autopilot/blob/master/docs/herdr-desktop.md)
explains how the buttons are placed, what each view reads, update and uninstall.

## How the runtime is built

A small, generic runtime that runs a project's workflow operations - deterministic scripts and
agent CLIs (Claude Code, Codex) - on timers and named triggers, keeps its state in a folder on the
host or, for a project on several hosts, in [Ainoflow](https://ainoflow.io), and can place runs in
[herdr](https://herdr.dev) tabs so a person sees them working, or attends an interactive session there.

The runtime knows operations, triggers, pools, state and delivery. It does not know milestones,
labels, pull requests or merge rules: those live in the project's own scripts and skills, which
return a small versioned result and may request the next operation. Where the line between the
runtime, the installable skill packs and a project's own workflow runs is [docs/project-boundaries.md](docs/project-boundaries.md).
[Fast start](#fast-start) holds the prompts that install the runtime and make a repository a
managed project, and [docs/patterns/](docs/patterns/README.md) holds the SDLC patterns they recommend from.
Every `operator.yaml` key, with its default and limits, is in [docs/manifest.md](docs/manifest.md), and
[examples/](examples/README.md) holds a minimal manifest and a mid-size team's pipeline to start from.
A project can have a root: a Claude session the person talks to, and a monitor that looks into
failed and stuck jobs and into hosts that need a look ([Root sessions](#root-sessions), designed in [docs/root-sessions.md](docs/root-sessions.md));
`operator init` sets one up in any repository. What comes next is [ROADMAP.md](ROADMAP.md).

## Fast start

The quickest way, on a host with Herdr Core (`hc`) and Claude Code: install the runtime (prompt 1 below, or
`npm install --global @ainova-systems/operator`), then at the root of the repository run

```bash
operator init            # --project <name> when the directory name is not the project's name;
                         # --terminal hc|herdr when both are installed and no terminal should ask
```

It checks what the project needs and names whatever is missing (git, Herdr Core or herdr, Claude Code, the state
key in `~/.config/operator/<project>.credentials` when the state is in Ainoflow; Codex and intelligence are reported, not required), writes
a starter where none exists - `operator.yaml`, a file-based discovery `operator/discover.mjs`, the
root's instructions `operator/root.md` and a `tasks/` folder - and starts the communication session
in the terminal installed on the host - asking which when both Herdr Core and herdr are: a Herdr Core
terminal Herdr App shows in the project's space, or a tab of the herdr workspace named after the
project - with fitting the workflow to the repository as its first task. Open Herdr App (or herdr)
and continue there. It is safe to run again: it never overwrites a file.

Claude Code asks once per folder whether to trust it, and a run in a folder it does not trust waits
on that question. `operator init` names the root and slot folders it does not trust yet and the
folder that holds them all: run `claude` there once and trust it, and every folder below is trusted
(the home folder itself cannot be, so keep the checkout in a folder under it).

Without a root session, three paste-ready prompts for an agent session do the same by hand. Each one describes the state to reach, the limits to
respect and how to show it is reached; the agent works out the steps for the host and the repository
in front of it. Run the first once per host, then one of the other two at the root of the repository
to be managed. [docs/setup.md](docs/setup.md) explains what each choice decides.

### 1. Install Operator on a host

````text
Goal: this host can run the Operator runtime (@ainova-systems/operator, latest release) as a
background service for the projects I will set up on it.

Done when:
- `operator --version` prints the latest release, on a Node version the package supports;
- the code host's CLI and the agent CLIs I want operations to use are installed and signed in with
  the identity that will push and comment;
- the runtime runs as a dedicated user without administrator rights - not root, and no sudo without
  a password - because the agents it starts act on their own with that user's rights;
- the state backend's key is stored where only my user can read it, outside any repository;
- user services keep running when I am logged out, if the host supports that;
- herdr is installed if I want runs visible in terminal tabs (optional).

Limits: work out the steps for this OS yourself. Ask me before anything that needs sudo, a login or a
secret, and never print a secret or ask me to paste a token - I sign in myself. Install nothing I did
not confirm. Do not install a service yet: that needs a project's manifest.

Finish with a short table: each item ready, missing, or needs me.
````

### 2a. Set up the project's own workflow

````text
Goal: this repository is run by the Operator runtime with a workflow of its own - pull requests move
from queued work to merge-ready through phases that fit how this team already works, and I only make
the decisions that are mine.

Done when:
- the workflow is described in the repository (operator.yaml, a discovery that decides the next
  operation for each pull request, and one skill per phase) and validated, with tests;
- each agent slot is a locked git worktree of this checkout, unless I choose separate clones;
- every operation placed in a tab is `kind: interactive`, a session I can question and redirect, and
  `kind: agent` only for runs nobody watches, unless I choose otherwise (the Operator repository's
  docs/manifest.md > Operations explains the kinds);
- a dry run lists, for the current pull requests and queue, the operation each would get and why,
  and I agree with every line;
- the service is installed only after I say go.

How to get there: learn the repository first (branching, CI and which checks decide, tests, preview
or QA environments, where work is queued, where I make decisions, existing agent rules), then settle
each open choice with me one question at a time - what you found, two to four options, your
recommendation. Use the Operator repository's docs/patterns as the reference for what each choice
decides.

Limits: secrets stay out of the repository and are never printed; a public repository keeps its work
queue private; a change to the workflow never reaches a task already in flight; never force-push,
bypass branch protection, or record a decision as mine that I did not make. Everything lands through
the repository's normal change process.
````

### 2b. Adopt the recommended workflow from the operator packs

````text
Goal: this repository is run by the Operator runtime with the recommended pull-request workflow from
the operator packs (https://github.com/ainova-systems/operator-packs), installed and kept up to date
through intelligence (@ainova-systems/intelligence) as that repository's README describes, and
adapted to how this repository already works.

Done when:
- intelligence manages the packs: the operator-packs registry is added and the `operator` pack
  installed from it, and the `core` pack from intelligence-dev-packs too unless the repository
  already has its own equivalents, which the operator profile keys then point to;
- everything the packs leave to the project is answered in the repository's own rules and
  configuration - never by editing installed pack files - including the profile keys the operator
  pack lists in its README;
- operator.yaml and a discovery built on the pack's helpers are validated, with tests, and the pack's
  forge contract test passes against the configured code host;
- each agent slot is a locked git worktree of this checkout, unless I choose separate clones;
- every operation placed in a tab is `kind: interactive`, a session I can question and redirect, and
  `kind: agent` only for runs nobody watches, unless I choose otherwise (the Operator repository's
  docs/manifest.md > Operations explains the kinds);
- a dry run lists, for the current pull requests and queue, the operation each would get and why,
  and I agree with every line;
- the service is installed only after I say go.

How to get there: learn the repository first, compare it with what the packs expect, and settle each
gap with me one question at a time - what you found, two to four options, your recommendation. If a
pack is not published yet, say so and stop there.

Limits: as for any setup - secrets stay out of the repository and are never printed; a public
repository keeps its work queue private; a change never reaches a task already in flight; pack
versions change only through intelligence's own update; never force-push, bypass branch protection,
or record a decision as mine that I did not make. Everything lands through the repository's normal
change process.
````

## How it works

```text
timer / trigger ─▶ job (deduped) ─▶ pool slot ─▶ run: script, agent or interactive, headless or in a herdr tab
                                                     │
                       next operations / a wait ◀── result file (contract 1)
```

- **Manifest** (`operator.yaml`, next to the project's sources; every key in [docs/manifest.md](docs/manifest.md)) names workflows, their triggers
  (`every`, `cron`, `on`), operations and pools. A trigger's `subject` and `input` go to the job it
  starts; for an `on` trigger they are defaults that `operator trigger --subject` and `--input` override.
- **Contract 1.** Every run gets an input file (`$OPERATOR_INPUT`) and writes one result file
  (`$OPERATOR_RESULT`): `status` is `done | noop | waiting | needs-input | failed`, with `evidence`,
  `next` requests and, for a question, a `wait` that a later `operator trigger` resumes. Optional
  `endSubjects` names subjects whose work is over: their per-subject tabs close, their sessions
  and Codex threads are forgotten and their open waits in the workflow end unanswered (`ended`);
  a result without it is read as before. `evidence` is only recorded, so any shape is read as a
  list of strings (a map as `key: value` entries, other values as JSON), and `next` written as one
  request is read as the list it means. In a `hold: subject` pool a result may name `slotSubject`,
  the subject that takes the run's slot over, and the input file carries the project's subject holds as
  `slotHolds` ([Slot holds](docs/manifest.md#slot-holds)). Optional `tasks` and `tasksComplete`
  publish the project's task list, which `operator tasks` shows with what the runtime runs for each
  task ([docs/tasks.md](docs/tasks.md)); a list the runtime refuses never fails the run, and once
  applied the list is taken out of the run's result file. Optional `notes` hand a person's comments
  about a subject to its run - typed into its live interactive session, else in the input of its next
  run as `notes` ([docs/notes.md](docs/notes.md)); an invalid note is dropped, never failing the run. Optional
  `events` name what happened to a git branch, by link; each is typed once into the agent session a
  person has open in the manual slot (`events: session`) with that branch checked out
  ([docs/events.md](docs/events.md)). Exit 0 without a valid result is a failure.
- **Dedupe, not exactly-once.** A job's id is derived from (workflow, operation, subject, trigger
  id); the same trigger twice is one job. A `next` request may carry a `key`: requests with the
  same operation, subject and key are one job while its record is kept, so a discovery that runs
  every few minutes can ask for the same work each time. A request whose subject got a question
  during the run, answered by the same operation, is left to that answer. Operations re-read live
  state before acting.
- **Crash safety.** A run's wrapper is detached from the daemon and leaves a heartbeat and
  `exit.json` in its run directory. A restarted daemon adopts running jobs instead of starting them
  again, and re-runs a job whose wrapper died.
- **Codex agents.** `engine: codex` with `agent: <name>` runs read-only with the model, reasoning
  effort and instructions of `.codex/agents/<name>.toml` in the run's working directory; `validate`
  reads the definition and names what it cannot read.
- **Exclusive operations.** `exclusive: true` keeps an operation - typically discovery - to one run
  at a time, so a timer slot and a manual trigger cannot both take the same work.
- **Pools.** `limit` pools are Ainoflow Guard semaphores (optionally shared across projects, or counted per host with `perHost`);
  `workspaces` pools hand out named working directories, each held by a renewable Shield lease.
  With `worktree: true` the runtime creates each one as a detached, locked git worktree of the main
  checkout and resets it for a new subject ([manifest](docs/manifest.md#pools)); otherwise create each
  agent slot yourself as a locked git worktree of the project's main checkout (`git worktree add --lock`): the slots share its objects and remote refs, so none
  needs a clone of its own. The main checkout holds the integration branch, so the project's
  return-to-base step (core's `git-to-base`, for example) leaves a slot detached at the remote
  integration branch between tasks.
  The runtime gives every lock back - a workspace, a run lease, the leader lease - by shortening it
  to one second with its token, never by deleting the key, which could remove a successor's lock;
  the next job that wants it retries once that second passed. A lease past its 24h lifetime is
  ended the same way and taken again within a few seconds - the leader lease, a run lease and a
  workspace alike. While a host takes its run lease again the key is briefly missing, so a daemon
  observing that host's job reads the run as expired only once the key stayed missing for six
  seconds. A workspace lease lost to another host is reported to the owner once per job, and a
  daemon that stops during a retake gives up the wait without reporting a loss.
  A daemon restarted on the same host takes the leader lease as soon as the stopped one's second
  passed. No command prints a token: any field named `token`, at any depth and in every
  collection, is left out of `operator job`, `jobs`, `claim` and `state` output, and the files that
  hold tokens (`leader.json`, the file state) are written readable by their owner only.
  A `next` request (or a `wait`, for the operation it resumes) may name the `member` to run in -
  for example the workspace that holds its subject - and the job waits for that member rather than
  taking another. A follow-on in the same workspace pool stays in the member its run held unless its
  request names another, and the input file tells each run its `member`. An operation may hold a `limit` pool alongside its `pool`, and `access: read`
  places a run in its named member without holding it, so read-only runs share a workspace.
- **Three kinds.** `script` is a deterministic program; `agent` is an agent CLI that answers and
  exits (`claude -p`, `codex exec`); `interactive` is a session a person can attend in a terminal
  (`claude` without `-p`, or a command). An interactive run needs a terminal placement: the
  wrapper hands it the terminal and ends it a few seconds after its result file is written, because
  the slot it holds goes to the next run. Without a reachable terminal it runs as an agent, and the
  job record says so. The command learns it has a terminal from `OPERATOR_ATTENDED=1`.
- **Kept tabs.** `keepTab: 30m` leaves a herdr run's tab open that long after its result: the
  result is collected and the follow-on starts at once, while an interactive session stays live in
  the tab for a person's questions and any other run's output stays readable; then the session ends
  and the tab closes, after a daemon restart too.
- **Per-subject tabs.** `tabs: per-subject` keeps one herdr tab per subject, operation and workspace
  member for the whole life of the subject. The first run opens it; every later run of the same
  operation for that subject runs in it, after the session the previous run left open there has
  ended. A `claude` run starts its session under a runtime-chosen `--session-id`, and the next run in
  the tab continues it with `--resume`, so a step that needs more work picks up where it stopped;
  other operations keep tabs and sessions of their own, so a reviewer never shares the implementer's
  context. One conversation per key: while a run of the key still works in the tab, the next one
  waits rather than forking it. A run that asks its question on another subject - one started on a
  schedule asking on the pull request it found - moves its tab and session to that subject, so the
  answer, which resumes the same operation there, continues the session that asked; a tab that
  subject kept from earlier work closes, unless a run still works in it, and then the answer waits
  for that run there. The tab stays open until a result names its subject in
  `endSubjects`; `operator tabs` lists the tabs kept and their sessions, and the records survive a
  daemon restart and are renewed while their tabs stay open. A tab is recorded as soon as it opens,
  so a run that fails to start leaks none. A tab closed by hand is replaced, with a new session, by
  the next run. The wrapper, in the pane with the session's own environment and cwd, resumes the
  session when claude has its transcript (`<CLAUDE_CONFIG_DIR or ~/.claude>/projects/<real path of
  the cwd as letters, digits and dashes>/<id>.jsonl`), however its last run ended, and otherwise starts
  it new under the same id - its first run never got to start it. If an agent run's claude still
  refuses ("already in use", "No conversation found"), the wrapper tries once the other way; never
  after a result, a signal or a hand-over, and never in an attended session, whose terminal output the
  wrapper does not see - one the owner quit stays quit. A Codex run whose per-subject thread is still
  held by an earlier client ("already has an active writer") resumes it again after 5 s and 15 s, then
  continues in a fresh thread, which becomes the subject's thread; a signal during a wait ends the run. A session kept after its result no longer has a timeout. `keepTab` applies to per-job tabs
  only.
- **Tabs in use.** The runtime closes a tab - a kept tab whose `keepTab` ran out, a per-subject tab
  whose subject ended - or ends the session in a per-subject tab for the next run only when herdr
  reports the pane `idle`, `done`, gone, or `unknown` on two polls in a row (herdr reports `unknown`
  for a shell, but also for an agent a person just started before it detects it). `working`,
  `blocked` or a herdr that does not answer mean someone, usually the owner talking to the session after its
  result, may be doing work that closing it would cut off: the close waits for a later poll, an ended
  subject's tab leaves the registry and waits in the close retries, and the next run stays queued,
  saying why. A session on another host, or a pane not back at its shell, also keeps the next run
  waiting. A pane is back at its shell when herdr's `pane process-info` shows the shell holding its
  terminal; an agent still sitting idle or done there after the run's session ended is one no run
  started - herdr resumes the sessions of its panes after a restart - so the runtime closes that tab
  and the next run opens a new one that continues the subject's session. The retry of an
  interrupted run does the same even while the pane reports `working` or `blocked`, when herdr
  names the session there as that run's own: its wrapper is gone, and herdr resumed the session,
  often stopped at a prompt or a dialog. Any other session there keeps the retry waiting. A new run
  does the same when the pane is `blocked` on the session of the subject's earlier, finished run whose
  wrapper was recorded before the host restarted - herdr resumed it, typically at a dialog nobody
  answers - once the pane has been in use past `runtime.idleNudge`; closing the tab ends the turn at
  that prompt, and the conversation continues in the new tab. A wrapper of the current boot, or one
  recorded without its identity, keeps the run waiting.
  An episode of use is logged once, and past `runtime.idleNudge` (30m when off) it is a
  warning and one owner notification, sent again on later polls until herdr delivers it. Timing: an
  ended subject's tab closes in the poll that ends it when its pane reads idle, done or gone, and on
  the next poll when it reads `unknown`; a tab still in use is asked again every minute, so it closes
  up to a minute after its pane frees. A pane left
  working or blocked keeps its tab open for as long as it stays so - the owner is told, and closes
  or frees it. A kept session is ended by closing its tab, never by its own clock; a tab an older
  daemon recorded without its pane closes as before.
- **Notifications.** `notify` lists the final result statuses that raise an owner notification
  (default `needs-input` and `failed` for agent and interactive operations, none for scripts); a
  scheduled retry is not final. With root sessions, everything that waits on a person also reaches
  the communication session, from any host (manifest reference, `terminal`).
- **herdr.** `placement: herdr` opens a tab of the runtime's own in the target workspace and runs the
  wrapper there. Screen state is only a hint; a `blocked` agent raises a notification, and a notice
  in the communication session with what it asks, each time it becomes blocked, and is never
  answered by the runtime. Unless `runtime.sessionQuestions` is on, an interactive Claude session starts
  without its question dialog and plan mode, so a run asks the person through a `needs-input` result
  instead of waiting in a tab nobody watches. An interactive session whose pane reads `done` or `idle` for
  `runtime.idleNudge` (default 20m, `off` to disable) without a result is asked, in the session, to
  write its result or say what it waits for; after two such nudges the owner is notified once. On
  Herdr Core a session whose turn ended on an error is nudged the same way; one at a dialog never is. A
  session waiting on its own background work answers and keeps waiting. A session that goes idle
  after writing a result the contract rejects is told at once what is wrong, once per distinct set of
  problems, whatever nudges were already spent, since nothing reads that file; one it ignores is
  nudged once more and then reported to the owner. Without herdr the run
  degrades to headless and the job record says so.
  A tab herdr cannot close when its run ends is closed on a later poll; one closed by hand counts
  as closed.

## Several hosts

![The Operator panel of project acme-shop: three slots on two hosts, build-01 and build-02; two slots run and one is reserved for a task that waits for input; one question waits for an answer; two runs are queued.](https://raw.githubusercontent.com/ainova-systems/operator-autopilot/master/docs/images/operator-panel.png)

*One panel for every host: which slots run, which one waits for you, and what is queued.*

One project can run on several hosts that share its state namespace in Ainoflow
(`state: { provider: ainoflow }`). Give each workspace the host
that runs it; a key with `count` declares a group, numbered from 1, whose `{name}` fills in the
directory and the herdr workspace:

```yaml
pools:
  claude-slot:
    workspaces:
      d: { count: 3, host: vm1, cwd: '../repo-{name}', herdr: 'repo-{name}' }   # d1, d2, d3
      a: { count: 3, host: vm2, cwd: '../repo-{name}', herdr: 'repo-{name}' }   # a1, a2, a3
  codex-review: { limit: 3, perHost: true }
```

Each host installs the service with the same manifest and an `OPERATOR_HOST=<name>` line in the
service's env file (the machine's host name when unset). The names in the manifest are logical -
`vm1`, `vm2` - so the repository holds no machine's own host name, and each machine says which one
it is. A project on one host names no host and no `primary` at all: the host it runs on is the primary. Once any workspace names a host:

- every host runs its own daemon under its own leader lease, and all of them read one job queue;
- a host starts only jobs it can place: one for a workspace of another host is left to that host,
  and one for any member of a pool goes to whichever host takes a free member first. Timers fire
  once, since every host enqueues the same job; an `exclusive` operation runs once across all hosts;
- provider cooldowns, `perHost` limit pools, herdr tabs and `operator pause` belong to the host,
  because its accounts, its terminal and its restarts are its own (`operator pause`, `resume` and
  `validate` run in a shell take the host from `OPERATOR_HOST` there too: pause and resume refuse a
  host no workspace names and no daemon runs as, and validate warns that it skipped the
  workspaces of the named hosts);
  other limit pools, run leases,
  claims, the work queue and waits stay shared;
- an expired run of another host is taken over only after this host holds its run lease, so the
  host that ran it cannot take the lease back and keep running; a run that finds its lease held by
  another daemon stops;
- `validate` checks only this host's workspaces.

Every host's daemon reads the manifest and the operations' scripts from its own checkout, so a
change that lands on the forge reaches a worker host only when its checkout is pulled; discovery
runs on the primary, so a discovery that pulls updates the primary's checkout alone. `control: { update: 'git pull --ff-only', every: 5m }` has each
daemon run that command in the manifest's directory on its own host and restart itself when the
manifest it pulled changed and it could start on it; a failing command, or a manifest it could not
start on, is an ERROR on each run and the daemon keeps the manifest it runs on
([docs/manifest.md > Control](docs/manifest.md#control)). Hosts load a change minutes apart, so a job of
an operation a host does not have yet waits for a while before it fails, as described there.

A daemon of the manifest before it named hosts placed every job anywhere: hosted daemons wait while
one still holds the project's leader lease, so stop it, then start the hosted ones.

A subject's work stays on its host while it is bound to one workspace, which is what keeps a
session, a kept tab or a Codex thread where it was started. Hosts keep their clocks in sync.

## Root sessions

A `root` section gives the project a root: the checkout that holds `operator.yaml`, where the person
talks to the project and where the project watches itself. The design and its rules are in
[docs/root-sessions.md](docs/root-sessions.md); every key is in [docs/manifest.md](docs/manifest.md#root-sessions).

```yaml
primary: vm1                       # the host that runs the root and every job no workspace pool binds
root:
  instructions: operator/root.md   # the project's own: where tasks live, what the person decided
  args: ['--permission-mode', 'auto']
  monitor: { stuckAfter: 2h }      # false: no monitor
pools:
  slot:
    workspaces:
      w: { count: 2, cwd: '../acme-{name}', herdr: acme, worktree: true, clean: [Temp] }
```

- **Communication session.** The daemon on the primary keeps a Claude session open in the root, in
  the herdr tab `operator: root`: it starts it, resumes it in its tab when it ended (at most every
  five minutes), and reopens the tab when it is gone. Its instructions are the runtime's
  `templates/root/communication.md` and the project's own file. Notices for the person - a question
  a run asks (`needs-input`) and what the monitor did - are typed into it as one message starting
  `operator:` once it has been idle for a minute, so a notice rarely lands in a message the person
  is still writing. Only whole notices go into one message, only while the agent holds the pane, and
  in a form a shell could run nothing from; delivery is at least once.
- **Monitor.** A job that fails after its retries, one queued longer than `stuckAfter`, or a host
  that needs a look (below) queues one run of the operation `monitor` in the reserved workflow `root` with the event as its input;
  `operator event <name>` raises one by hand or from a script. Each run is a fresh Claude session in
  the root, run headless with no tab (its output is in the run's log), that finds out what happened, re-runs what was passing, fixes the project's workflow in a
  detached worktree, or asks the person (`needs-input`, answered with `operator trigger root answer`).
  Its runs are ordinary jobs, so `operator jobs` shows them. With several hosts each host runs its
  own monitor, one run at a time, for what happens there: a failure on the host that recorded it, a
  stuck job on the host of the member it is bound to, a host's disk, errors and restarts on that host;
  a silent host's on the primary, and the primary's silence - which each worker watches for - on the
  worker that saw it (docs/root-sessions.md > Several hosts). The input names the host it runs on
  (`runsOn`), and `operator event <name> --host h` picks one by hand.
- **Host health.** Every daemon records its host's health every five minutes, in the collection
  `host-health`: the runtime's version, the host's daemon starts of the last hour (each daemon carries
  its predecessors'), the free space of the disk that holds the root, the errors it logged in the last
  hour (their text scrubbed of credentials), when it last could not write its record, and a pause. The primary judges the records every five minutes, paused or not, and hands the monitor a
  host whose record it has not seen change for 15 minutes (`host-silent`), a disk with less than a
  tenth free (`disk-low`) or one it cannot read (`disk-unreadable`), errors in three separate
  five-minute spans of an hour (`errors`), and three daemon starts within an hour (`restarts`) - each
  once per episode. Open episodes are kept in `host-health-episodes`, so a restarted primary raises
  none of them again. A silence ends when the host writes again, a low disk once it has 12% free, and
  the other conditions once they have stayed gone for an hour, so one that comes and goes is one
  episode; a condition still holding after 30 days is raised again. Ages are measured on the
  primary's clock, so a host whose clock runs off is not taken for silent. After a stretch in which
  the primary could not judge - its own restart, a state backend outage - every host gets the full 15
  minutes again, and a record is judged on its content only once the host has written anew. A host's
  errors are not judged within an hour of its failing to write its record: they are the state
  backend's. A host that never recorded its health, one still on an older runtime, is not judged; one
  that stops recording, a rollback included, is reported once. `operator activity
  --hosts` prints each host's health and the primary's open episodes first; `--json` keeps printing
  only the activity.
- **Managed slots.** A member with `worktree: true` is a detached, locked worktree of the root that
  the runtime creates before its first run, each in a directory of its own (`{name}` in a group's
  `cwd`). The manifest's top-level `base: <branch>` names where slots start: each new or reset slot
  is checked out at `origin/<branch>`, fetched just before, whatever the main checkout holds; a base
  origin lacks, or a failed fetch, fails the job with a reason naming the base, never starting the slot
  from something else. While the main checkout is on another branch or detached, the daemon starts no
  job and says so in its log, running jobs finish, and it goes on by itself once the checkout is back
  on the base - no pause record is involved. Without `base`, slots start from the branch the main
  checkout holds, as its origin has it. When a run comes for another subject than the last, the slot
  is checked out at the newest base and its `clean` paths removed - unless it holds uncommitted changes or commits no branch has,
  which keeps it as it is and logs why. Only a worktree of this repository at its own top is ever
  reset or removed, and a `clean` path never reaches out of it, a symlink included.
- **On-demand slots.** `operator slot add <pool> --subject <s>` adds one more slot for one task, named
  after the pool's managed group (`wx1`, ...); `operator enqueue ... --member wx1` runs the task there.
  The slot's host removes it once no job is queued or running in it, no question waits on it and no
  tab of it is left (after ten minutes' grace, or at once after `operator slot remove`), keeping it
  when that would lose work. The slot's host takes it into use before its first run, and refuses one
  whose directory, as that host resolves it, another slot already holds.
- **Slot holds.** A member that still holds unfinished work of one subject - an open wait, a queued
  job pinned to it, a kept per-subject tab, or with `hold: subject` on the pool the subject's durable
  hold, kept from its run until a result ends the subject - is handed to no other subject's job that
  names no member. `operator slot release` frees one by hand, and a member with `manual: true` runs
  only work that names it ([docs/manifest.md](docs/manifest.md#slot-holds)).
- **Directives.** The root steers discovery through the project state collection `directives`,
  keyed by subject: `{"hold": true}` and `{"priority": 10}` are what the starter discovery honours; a
  project's own discovery may honour more.
- **Several hosts.** With hosts named, `primary` is required and runs the root, discovery and the
  monitor of what is not another host's, while a job for a workspace pool runs where its members are;
  each host records what its running jobs are doing every minute, and `operator activity --hosts`
  reads that on any host. With `primary` set and no host named, a daemon on any other host stays
  idle. Another host is reached only through fixed actions its own daemon carries out from the
  shared state - `pause`, `resume` and `cooldown clear` with `--host h`, `event --host h` for
  its monitor, and `operator order <h> update|restart` for its control update and its restart -
  never a command run there.

## Provider usage limits

Usage exhaustion is an availability wait, not an ordinary failed attempt. The runtime recognizes
Claude's rejected `rate_limit_event` and transcript API usage errors, and Codex's structured usage
errors. User messages, tool output, context-window exhaustion, authentication failures and allowed
or warning-only rate-limit events do not start a cooldown. A reported future reset time wins;
without a usable reset time the default is **four hours from detection**. Codex reset clocks
use the CLI process timezone, including an operation’s `env.TZ` override. Repeated notifications
for the same window do not keep extending it. Cooldowns persist in the state backend, scoped to
this project's namespace and provider, and to the host when the manifest names hosts (below); use
separate namespaces for independent provider accounts.

A provider whose binary the host's processor cannot execute - its run dies of `SIGILL`, as a build
for a newer instruction set does on an older virtual CPU - is unavailable on that host in the same
way: the run starts the default four-hour cooldown without spending a retry, so a Codex operation
with `fallback: claude` runs on Claude at its next start, and the provider is tried again once the
cooldown ends. Like a usage-limit wait, a task that cannot switch - no fallback, or a started task
whose provider is back within `runtime.pinnedWait` (below) - waits for the cooldown to end.

An attended Claude task keeps its **same process, conversation and workspace** while waiting.
Its active execution timeout pauses, and idle nudges stop. At reset the daemon continues an idle
or done pane once; a working client is allowed to resume itself. Blocked, unknown and unreachable
panes are never answered automatically. Unconfirmed continuation delivery retries up to three
times, at least a minute apart, checking for activity first; an unresolved delivery notifies the
owner and leaves the session open. The per-run deadline and delivery state survive a daemon
restart. A valid completed operation result always wins over earlier quota evidence.
Once a continuation is recorded as sent, another refusal reporting the same reset starts no new
quota wait: it has the id of the evidence already recorded, and one whose reset has passed is ignored.
The active timeout counts down again, so a session that neither completes nor meets a recognised wait
times out as a retryable failure. With retries left it runs again after the operation's retry delay,
spending one, and the new run waits on a newly detected limit; with none left (the default), the job
fails.

The existing wall-time cap still applies to headless runs and any operation holding a
**nonrenewable `limit` pool**, whether through `pool` or `limit`: a session cannot outlive its Guard
capacity. If that cap ends a quota-limited run, the same job queues until reset and resumes its
saved Claude session or Codex thread. This does not spend ordinary retries. `attempt` counts
physical launches; `retryCount` counts ordinary failed retries. Every launch keeps its own run
files. An automatically assigned workspace stays pinned through quota recovery and ordinary retries.
An already-started queued task, a retry, and a new round in a retained conversation switch provider
only when their own provider is further off than `runtime.pinnedWait`, or in an operation with
`fallback: claude` (both below).

Fallback is **opt-in per compatible operation**, in either direction: a Claude operation may
declare `fallback: codex`, and a Codex agent operation with a `schema` may declare
`fallback: claude`:

```yaml
workflows:
  development:
    operations:
      work:
        kind: interactive
        engine: claude
        fallback: codex
        prompt: >-
          Perform the task described in {input}. Preserve existing work and write the
          operation result (contract 1) to {result}.
        placement: herdr
        tabs: per-subject
        args: ['--permission-mode', auto]
      review:
        kind: agent
        engine: codex
        fallback: claude
        agent: code-reviewer
        schema: review.schema.json
        thread: per-subject
        then: review-verdict
```

Only a **new task that has not started** can choose the fallback provider when its own provider's
cooldown is already known. The task that first discovers the limit has already started and stays
with its provider. A retained
conversation for the same subject and operation also counts as started. Its provider is pinned
until the subject ends - **while the wait is short**. In an operation with `fallback: codex`, once
the pinned provider's reset lies more than `runtime.pinnedWait` (default one hour) past the moment
the operation's other engine is free, the task moves to that engine without the conversation it was
pinned to: neither the Claude session nor the subject's Codex thread is resumed. A queued task moves
at its next start, or at the other engine's reset when that one cools down too. A task any host may
run moves only once its provider is that far off on every host, since another host's account may
still continue it. A live attended session waiting that long is stopped, and its task is requeued
the same way once the session has exited, so it never holds its workspace through a reset days away.
What the stopped session left in the workspace stays for the run that continues, and no retry is
spent. `pinnedWait: off` keeps every started task with its provider. If both providers are cooling
down, new tasks stay queued until the first usable reset, and existing tasks wait for their own
provider while it resets sooner. A waiting live task keeps its workspace
lease, so fallback cannot borrow that workspace. An operation with `fallback: claude` is the
exception, described below. When the daemon starts, every queued job waiting for a provider reset
is decided again against the current manifest and cooldowns; a job still pinned to a cooling
provider gets the same wait back.

Enabling fallback declares that the prompt/skill can be performed by either engine. Codex runs as
an agent, retains the original task input and result contract, and uses its own conversation.
Claude model and CLI arguments are not forwarded. Untranslatable tool restrictions, injected
system prompts or settings arguments make validation refuse fallback instead of dropping a policy.
Codex uses `on-request` approvals and `read-only` for declared read access; write access uses
`workspace-write` plus only the current run directory. No permission bypass is added. Nobody is at
an unattended run to approve a request, so the service account's own Codex configuration turns on
Codex's automatic reviewer (`approvals_reviewer = "auto_review"`) on every host that may run this
fallback; without it each request is refused, and a task that needs the network or a write outside
its sandbox fails. Fallback may
return its contract as its final JSON message (including from a read-only sandbox); plain text,
invalid JSON or exit zero alone is never success. Existing native Codex output/schema operations
keep their output contract and read-only sandbox.

`fallback: claude` runs the same rendered prompt (`{output}` included) through `claude -p` with
`--json-schema` set to the operation's schema, and the instructions of `.claude/agents/<agent>.md`
(frontmatter removed) as `--append-system-prompt` only when the run's checkout defines it (`operator
validate` warns otherwise). It is not `--agent`: an agent's `tools` list leaves out the tool Claude
answers a schema with, and the run would end in prose. The agent's frontmatter (`tools`, `model` and
the rest) therefore does not apply; what the run may do is the permissions above. Without one, the default
Codex prompt names the Codex agent file, so a project using this fallback gives the operation its
own prompt or a Claude agent definition. Codex model and CLI arguments are not forwarded. The
Claude fallback run has no file-editing tools (Edit, Write and NotebookEdit are removed), may read
any file (`Read(//**)`, as Codex's read-only sandbox does - the input file lives in the run
directory), may run the read-only git commands a review needs (`rev-parse`, `merge-base`,
`diff`, `log`, `show`, `status`, with or without `-C`) and `sha256sum` - git's `--output`
option, which writes a file, is denied - runs unattended under `--permission-mode dontAsk` so it never waits on a permission
prompt, and every other tool is limited to what the project's own permission rules allow; the
project's deny rules, a `Read(.env)` deny included, still apply. That is not Codex's
read-only sandbox: a command those rules allow still runs. The runtime writes the
`structured_output` of Claude's final result to the run's `output.json`, so the result and the
`then` operation are exactly those of a Codex run; a run that ends without structured output, or
exits nonzero, fails. The fallback run answers once: it keeps no session, tab or provider affinity
for the subject, a retry starts afresh, and it never touches the operation's Codex thread, which
the next Codex run continues. Because the conversation lives in that thread, nothing in a task's
own history pins such an operation to Codex: not the subject's Codex affinity, not an idle Codex
tab, not an earlier start, a retry, or a Codex run that hit the usage limit. Each start chooses
from the cooldowns: during a Codex cooldown it runs on Claude when Claude is free, a task whose
Claude run hit the limit returns to Codex when Codex is free, and while both cool down it waits
for the earlier reset. Only a Codex review the subject tab is still running holds a new task to
Codex. A subject whose older Codex job is only queued, for example waiting for the quota reset,
counts as idle.

`operator job <id>` / `operator jobs --json` show `provider`, `quotaWait.until`, and the reason for
waiting; `operator state get provider-cooldowns claude` reads the cached provider deadline. These
runtime-owned collections are read-only through the state CLI. This behavior applies to wrappers
started by this version; upgrading the daemon does not replace code in an already-running wrapper.

A provider whose usage comes back before its reported reset - a plan upgraded, a limit reset by the
provider - is freed with `operator cooldown clear <claude|codex>`, for this host once the manifest
names hosts, or with `--host h` for that one. The daemon notices the change at its next poll and
decides every job waiting for a quota again, so a job waiting for the fallback's reset moves back too. A run replaying evidence observed
before the clear cannot bring the cooldown back; a limit observed after it starts a new one, and one
recorded while the clear runs stands - the command then exits 1 naming it.

## Use

```bash
npm install --global @ainova-systems/operator   # or: npm install && npm run build
operator validate --manifest operator.yaml      # manifest, scripts (--describe), skills, schemas, state
operator run --manifest operator.yaml          # the daemon; one active daemon per project
operator run --dry-run                          # scripts run, agents are only logged, local state
operator run --allow-root                       # start even as root (not recommended: see below)
operator init [--project name]                  # check, write a starter, start the root's communication session
operator slot add <pool> --subject s [--host h]  |  operator slot list  |  operator slot remove <name>
operator slot release <pool> <member>             # free a slot a subject still holds
operator event <name> [--subject s] [--input json] [--id id] [--host h]   # one monitor run per event id; --host: that host's own monitor
operator activity --hosts                       # every host's running jobs, as each last recorded them
operator trigger <workflow> <name> --subject pr-7 --key q-1 --input '{"answer":"yes"}'
operator jobs [--status queued]  |  operator job <id>  |  operator waits  |  operator tabs [--json]
operator note <workflow> --subject item-1 --id c-1 --text '...'   # a person's note to the subject's run (docs/notes.md)
operator status [--json]  |  operator status --all [--json]   # a bounded snapshot of health and work (docs/status.md)
operator tasks [--json] [--limit n] [--phase p,...] [--all]  |  operator task <projectId> <id>  |  operator tasks clear   # the task list (docs/tasks.md)
operator activity [dir] [--json]                 # what works in a directory on this host: panes, sessions, last message
operator state get|put|list|delete <collection> [key]   # project state for scripts and skills
operator claim take|renew|release <subject> --run <id> [--ttl 1h]  |  operator claim show [subject]
operator queue add --title t --body-file spec.md  |  queue list|get|take|update   # private work queue
operator pause --wait [--reason text] [--timeout 2h] [--host h]   # finish running jobs, start none; before a host restart (only this host's, or --host h's, once hosts are named)
operator resume [--host h]                      # also happens by itself when the service starts again
operator cooldown clear <claude|codex> [--host h]   # the provider's usage is back before its reported reset
operator order <host> update|restart  |  operator orders [--host h]   # a fixed action for another host's daemon, and what each did
operator service install <project> --manifest operator.yaml [--env-file secrets.env] [--no-start] [--refresh-path]
operator service status <project>  |  operator service uninstall <project>
```

A project keeps its state - queue, claims, leases, slots - in a folder on its host with
`state: { provider: file }`, or in Ainoflow with `state: { provider: ainoflow }`. The folder is
`~/.local/state/operator/_state`, one for every project of the user so a `shared` limit is counted
across them, readable by its owner only; the daemon removes its expired entries every ten minutes. A project on several hosts needs Ainoflow, which they all
share; with file state, a manifest that names more than one host is refused. `operator init --state
ainoflow` starts a project there. `state.provider` is required, so a manifest always says where its
state lives; `operator init` writes it.

`AINOFLOW_API_KEY` comes from the environment, or from the manifest's `envFile` /
`OPERATOR_ENV_FILE` (`envKeys` / `OPERATOR_ENV_KEYS` limit what is taken, and a missing file is fine
once the environment already holds every one of them).

The same CLI ships as an image, `ghcr.io/ainova-systems/operator-autopilot/operator`, for hosts
that run it in a container. The image carries no agent CLIs, so it suits script operations or a
base image that adds them; it runs as the `node` user, which must be able to read the mounted
project, and a daemon there on file state keeps it in a mounted volume (`XDG_STATE_HOME`, or
`state.dir`) that every CLI command reaches through the same container (`docker exec`), since the
folder's writers tell a living process by its pid:

```bash
docker run --rm -v "$PWD:/project" ghcr.io/ainova-systems/operator-autopilot/operator validate
```

A project on a host has two files under `~/.config/operator/`, apart the way a tool's configuration
and its credentials usually are:

- `<project>.env` - the service's settings: the manifest, the secrets file, the `PATH` jobs start
  with and, with several hosts, `OPERATOR_HOST`. It holds no secret, so any tool that manages the
  service may rewrite it without losing anything.
- `<project>.credentials` - the project's secrets, such as `AINOFLOW_API_KEY`, readable only by the
  user (mode 0600) and touched only by that user and the runtime. `operator init --state ainoflow`
  creates it empty and points the manifest's `envFile` at it.

A project set up before this split may keep its key in `<project>.env`; it keeps working, and
`operator validate` and `operator service install` name the line to move and where.

`operator service install` runs the daemon as a user service under the host's own manager - systemd
on Linux, launchd on macOS - with the same command and the same files. It writes
`~/.config/operator/<project>.env` with the manifest, the secrets file and the `PATH` the jobs start
with, then installs and starts the service. That `PATH` is the one a new terminal of yours gets - your
shell asked fresh, rc files included - with the directory of the `node` that ran the command in front,
each directory once; directories the calling shell added for itself alone, such as an agent session's
own, stay out. A shell that gives no answer within ten seconds is not used: the calling shell's
`PATH` is written instead, cleaned the same way, and the install warns so you can check it. An
existing env file is kept as it is; `--refresh-path` rewrites its `PATH` line, and only that line.
`uninstall` stops the service and keeps the env file; running jobs are detached and finish on their
own, so `operator pause --wait` first lets them end. `operator service status <project>` says whether
it is enabled and running, and warns when the env file's `PATH` is empty, repeats a directory or names
one that is gone. Elsewhere, run `operator run` under the host's own service manager.

- **Linux** - the systemd user service `operator@<project>`: the unit goes to
  `~/.config/systemd/user/`, and the daemon's output to the journal
  (`journalctl --user -u operator@<project>`). Without linger the service stops when you log out
  (`loginctl enable-linger`). `uninstall` removes the unit once no other project uses it.
- **macOS** - the LaunchAgent `operator.<project>`: its plist goes to `~/Library/LaunchAgents/`, and the
  daemon's output to `~/Library/Logs/operator/<project>.log`. A LaunchAgent runs in the user's login
  session, so install it from a session where that user is logged in to the Mac's desktop (over SSH,
  log in on the Mac once first), and on a Mac that runs unattended, such as a Mac mini, turn on
  automatic login for that user (System Settings > Users & Groups) so the service comes back after a
  restart. launchd does not rotate the log file; empty it when it grows. `uninstall` removes the plist.

<details>
<summary>Setting up the macOS service by hand</summary>

What `operator service install <project>` does on macOS, for a host where you set it up yourself or want
to see each step. Replace `demo` with the project's name.

1. The env file, readable only by you. Values with spaces go in single quotes:

   ```bash
   mkdir -p ~/.config/operator ~/Library/Logs/operator ~/Library/LaunchAgents
   printf 'OPERATOR_MANIFEST=%s\nPATH=%s\n' "$PWD/operator.yaml" "$PATH" > ~/.config/operator/demo.env
   chmod 600 ~/.config/operator/demo.env
   ```

2. The agent, `~/Library/LaunchAgents/operator.demo.plist`, with your home folder in place of
   `/Users/me`. It reads the env file in `/bin/sh` and starts `operator run`; launchd restarts it if it
   exits, and a stop leaves running jobs alone:

   ```xml
   <?xml version="1.0" encoding="UTF-8"?>
   <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
   <plist version="1.0">
   <dict>
     <key>Label</key>
     <string>operator.demo</string>
     <key>ProgramArguments</key>
     <array>
       <string>/bin/sh</string>
       <string>-c</string>
       <string>set -a; . "$0"; set +a; exec operator run</string>
       <string>/Users/me/.config/operator/demo.env</string>
     </array>
     <key>RunAtLoad</key>
     <true/>
     <key>KeepAlive</key>
     <true/>
     <key>ThrottleInterval</key>
     <integer>5</integer>
     <key>AbandonProcessGroup</key>
     <true/>
     <key>ExitTimeOut</key>
     <integer>30</integer>
     <key>StandardOutPath</key>
     <string>/Users/me/Library/Logs/operator/demo.log</string>
     <key>StandardErrorPath</key>
     <string>/Users/me/Library/Logs/operator/demo.log</string>
   </dict>
   </plist>
   ```

3. Check it, load it and see it run:

   ```bash
   plutil -lint ~/Library/LaunchAgents/operator.demo.plist
   launchctl enable gui/$(id -u)/operator.demo
   launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/operator.demo.plist
   launchctl print gui/$(id -u)/operator.demo | grep 'state ='     # state = running
   tail -f ~/Library/Logs/operator/demo.log
   ```

   After editing the env file, restart it with `launchctl kickstart -k gui/$(id -u)/operator.demo`. To
   remove it: `launchctl bootout gui/$(id -u)/operator.demo`, then delete the plist.

</details>

Run the runtime as a dedicated user without administrator rights. The agent CLIs it starts act on
their own with that user's rights, so under root, or a user with sudo that asks no password, one run
can change the whole machine. `operator init`, `operator service install` and `operator run` warn
about both; `operator run` as root refuses to start unless given `--allow-root`, and `operator service
install` as root refuses, since the service it installs would refuse to start.

**Activity in a directory.** `operator activity [dir]` (default: the current directory) reads, on
the host it runs on, what works in a directory - a slot, typically: the herdr panes whose working
directory is in it or below it, with their agent, status and session; the newest Claude sessions
started there or below, with when each last wrote - its sub-agents' writes beside it included; and the text of the newest one's last reply
(`lastMessage`, cut to its last 3000 characters, with `lastMessageAt`), leaving out sub-agents' replies
and the API errors claude records in a reply's place. Sessions are found in `projects`, the
`<CLAUDE_CONFIG_DIR or ~/.claude>/projects` directory read: claude names a project after the session's
directory - its real path or the name it was given - in a lossy way, so a candidate counts when its
transcript says it ran inside, and also when the transcript says nothing readable about where it ran.
`live` is true while a pane there reads `working`, false when none does, and null when herdr did not
answer: then only `lastActivityAt` tells anything, and a session herdr does not track - a terminal
outside it - is never seen. A pane at a dialog reads `blocked`: it waits for a person and is not live. So `live: false` does
not mean nobody is there - an `idle` or `blocked` agent in `panes` may be answered any time - and a
session is quiet in its transcript during a long tool call or while a person types. A session started
in a directory above this one and moved into it is not found.
`lastActivityAt` and `lastMessage` count every session there, the runtime's own runs included. What
cannot be read is an error, never an empty reading: a directory that is not there, a relative
`CLAUDE_CONFIG_DIR`, a projects directory or transcript that cannot be read, a herdr answer without its
list of panes; only a projects directory claude never made reads as no sessions. It reads only: no
manifest, no state, and no tab is touched. The last message is whatever the session wrote, private text
included; a consumer that publishes it decides how much. A script that must not mistake a person's
work for an abandoned one - a stale claim, say - runs it in that directory, on that directory's host.

**Claims and the work queue.** `operator claim` is a lease on an opaque subject. The state
backend's atomic lock (Shield on Ainoflow) decides who holds it, so two runs never both hold one:
`take` wins only when the lock is free or the same run already holds it, and a conflict exits 3 and
names the holder, or says it is unknown while the winner is still writing its record. That record
only describes the holder, and its expiry is advisory; `claim show` reports both and says when they
disagree. `renew` and `release` act only for the holder, and the holder may renew its own lease that
ran out while nobody else took the subject. A lease is whole seconds and at most 24 hours, the lock's
lifetime; renewing keeps a subject longer, up to the end of the lock's day, after which the holder
takes it again like anyone else. `release` shortens the lock to one second by its token and lets it
lapse, since the backend has no token-checked delete; the lock token itself is never printed, not
even by `operator state`. A take whose answer is lost after the backend granted the lock leaves a
lock nobody holds a token for: it cannot be ended early, so the subject reads held, with the holder
unknown, until that lease runs out. The record's expiry is judged by the clock of the host reading it, so
hosts sharing a namespace keep their clocks in sync. Subjects, run ids and item ids use letters,
digits, `.`, `_`, `:` and `-`, at most 120. `operator queue` keeps a project's private work items
(`{ id, title, body, priority, status, source, createdAt, updatedAt, takenBy: { run, ref } }`) in its
own namespace: `take` moves a `ready` or `needs-decision` item to `taken` for one run, with an opaque
`--ref` to what the run delivers it in; `update` needs the `--if-match` etag from `get` and answers
the new one; statuses follow fixed transitions, and a `done` or `cancelled` item no longer changes.
Both live in reserved collections that `operator state` cannot write. A key that may only create
queue items, for another project's sessions filing findings, is a property of the state provider's
key, not something the runtime enforces.

`fixtures/demo` is a complete
example project: a discovery script, a stand-in agent placed in a herdr tab, a follow-on step and a
question answered through a trigger.

## Develop

```bash
npm ci
npm run typecheck
npm test            # unit and integration tests; live Ainoflow tests run when AINOFLOW_API_KEY is set
                    # in the environment or in .env.local (see .env.local.example)
npm run test:pack   # packs the package, installs it into an empty directory and runs the CLI
```

Node 24 or newer. See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

MIT
