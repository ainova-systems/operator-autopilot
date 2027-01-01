# Design: a project with a root session

Status: accepted, 2026-12-15; built in 0.13.0. How to use it: the README's
[Root sessions](../README.md#root-sessions); its keys: [manifest reference](manifest.md#root-sessions).

Today the runtime is a scheduler with no session of its own. A project's discovery decides the next
operation, its phase skills run in named slots, and the person reaches the workflow only through the
code host: questions in pull request comments, state in labels. Watching the runtime, fixing what
breaks, checking quality and adding capacity are left to whoever looks.

This design gives every project a root: one place where the person talks to the project, and where
the project watches itself. It keeps what already works - a deterministic runtime and discovery that
cost no model tokens per cycle - and adds the root on top, not in their place.

## The model

```text
person ◀── chat ──▶ ROOT (the checkout holding operator.yaml)
                     ├─ communication session: the person's commands and questions
                     └─ monitor session: events, fixes, quality checks
                              │ tasks, wait answers, directives, extra slots
                              ▼
          runtime (deterministic): discovery, jobs, waits, leases, slots
                              │
                              ▼
          slots: worktrees of the root checkout, on the primary and on worker hosts
```

| Concept | What it is |
|---|---|
| **Root** | The checkout that holds `operator.yaml`: the main checkout, on the integration branch, never a worktree. It needs no declaration; the manifest's directory is the root. |
| **Root sessions** | Agent sessions in the root, each with a role. Two to start: **communication**, in its own herdr tab, and **monitor**, which runs headless: one `claude -p` run per event that nobody talks to, its output in the run's log and its notices in the communication session. |
| **Runtime** | Unchanged in kind: timers, triggers, jobs, dedupe, waits, leases, crash recovery. No model runs in it. |
| **Discovery** | Still the default router: it reads the live state and requests the next operation per subject. |
| **Slot** | A locked git worktree of the root checkout in which one task runs. Permanent or on demand. |
| **Primary host** | The one host that runs the root sessions and every job no host's workspace binds, discovery included. Others are workers. |

## Who decides what

Discovery routes ordinary work; the root acts on events and on the person's requests. Neither
silently overrides the other:

- **Discovery** requests the next operation for every subject, every cycle, deterministically.
- **The root** adds work (`operator enqueue`, a new task in the queue), answers waits, sets a
  directive on a subject (`hold`, `priority`, or one the project's discovery defines) that discovery reads, pauses or resumes the
  runtime, and asks for an extra slot. Every such act is a job, a wait answer or a recorded
  directive with who set it and when - never a change only a chat remembers.
- **The person** speaks to the communication session in plain words - "add this task", "this one
  first", "leave that pull request alone", "run this in a slot of its own now" - and the root turns
  each into one of the acts above.

A root that is down stops none of the ordinary work: discovery and the slots keep going, and events
wait for the monitor.

## Root sessions

| Session | Role | Lifetime |
|---|---|---|
| communication | The person's chat: their commands, and the project's notices and questions, reported as they arrive and gone through one at a time when the person asks | persistent: the conversation's context matters |
| monitor | Events from the runtime: a job failed after its retries (a run interrupted too often or past its timeout included), a job queued past `stuckAfter`, a host gone quiet, its disk running full or unreadable, its daemon logging errors or restarting in a loop, or an event a script or person raises; fixes what is the runtime's or the workflow's to fix. With several hosts each host runs its own, for what happens there (*Several hosts*) | a fresh session per event, so its context never fills with logs |

Rules that keep them from colliding:

1. **Only one session writes, and never in the root checkout.** A fix is made in a detached
   worktree and lands through the repository's normal change process. The root checkout stays clean
   on the integration branch.
2. **Sessions exchange nothing directly.** A question the monitor needs answered is a wait; the
   communication session reports it and, once the person decides, answers it with `operator trigger`. Nothing is lost when a tab
   restarts.
3. **A running task is never steered by typing into it.** The root answers its waits, holds its
   subject or stops its job. A change to rules or configuration reaches tasks started after it.

A project may add a session later - a separate quality reviewer, for example - with the same rules.

## Slots

- A workspace group's `count` is the number of **permanent** slots. The runtime creates each one's
  worktree when it is first needed and resets it whenever its task changes: detached at the
  manifest's `base` as freshly fetched from origin, or without `base` at the branch the root holds
  (its remote copy when there is one), the declared `clean` paths removed. A slot
  holding work it would lose is left as it is.
- An **on-demand** slot is added when the person asks for one, for a single task or direct request.
  It is disposed of once that task ended and every tab of it closed. A pool may therefore briefly
  run more slots than `count`.
- Discovery never fills an on-demand slot with other work.

## Several hosts

- `primary: <host>` names the host that runs the root sessions and every job no workspace pool
  binds, discovery and the monitor included. Other hosts are **workers**: they run only their own slots, and their main
  checkout is just the base of those worktrees. With `primary` set and no host named, a daemon on any
  other host stays idle.
- Work reaches a worker through the shared state - Ainoflow, since a folder on one host is no shared state: a job for a worker's slot is
  that host's daemon to start, and its result, waits and status come back the same way. The code
  host is never the channel between hosts.
- Each daemon records a short snapshot of its running jobs - pane status, the session's last
  message, when it last moved - so the root sees a worker's runs as it sees its own.
- Each daemon also records its host's health every five minutes - the runtime's version, when it
  started, the free disk where the root lives, the errors it logged in the last hour - and the
  primary raises a monitor event, once per episode (kept in the state, so a restarted primary
  raises none again), for a host whose record stopped changing for 15 minutes, a disk under a tenth free or unreadable, recurring errors, or a restart loop. Nobody has
  to keep a watch running by hand. Each worker watches the primary's record the same way, for a
  silence only - the primary judges the rest of its own record - so a primary gone down is noticed
  too.
- **Each host has its own monitor.** An event is handled where it can be read: a job that failed,
  on the host whose daemon recorded the failure - the one it ran on, or the one that found a lapsed
  run of a host gone quiet; a job stuck in the queue, on the host of the workspace member it is bound
  to; a host's disk, errors and restarts, on that host. A silent host's monitor could never start,
  so the primary's monitor hears of a silent worker, and a worker's monitor of the primary gone
  silent. Every other event is the primary's. Each host runs one monitor at a time, beside the
  others; its input names the host it runs on (`runsOn`), and its result reaches the person through
  the communication session - a worker's through that host's terminal notification as well, since
  the session is down with a silent primary. `operator event <name> --host <h>` hands an event to a
  host's monitor by hand.
- **Another host is reached only through fixed actions** carried by the shared state and carried
  out by that host's own daemon: `operator pause --host <h>`, `operator resume --host <h>`,
  `operator cooldown clear <provider> --host <h>`, `operator event <name> --host <h>`, and the two
  orders: `operator order <h> update` runs that host's `control` update at once, paused or not
  (refused while its checkout is held off the base; a manifest it changes restarts the daemon only
  once the host may restart, as the timed update does), and `operator order <h> restart` restarts its
  daemon as a changed manifest does, refused while the manifest on disk is one it could not start on. A daemon reads its orders every 30 seconds, logs each with who
  asked, and records it done or failed with what happened; `operator orders` lists them for a week.
  An order names its action and nothing else, and a daemon refuses any action it does not know.
  Nothing runs a command typed on one host on another: whoever can write the project's state can
  already queue its jobs, so a closed set of actions adds no way in. An event's input is the one
  free text that crosses: the target's monitor reads it as what someone saw, to check on its own
  host, never as an instruction. A monitor led astray could still pause, resume or restart a host,
  or run its control update - each within the closed set, logged with who asked.
- A host's own monitor that has not started within `stuckAfter` - the host paused, held off its
  base, or down before its silence was noticed - moves to the primary's monitor, its input naming
  the host it came from (`movedFrom`). With several workers, the first to see the primary go silent
  raises the event; the others' terminals stay quiet, and the person hears of it from that one.
- While the primary is down, workers finish what they run and nothing new is routed. Fail-over is
  left out until a project needs it.

## Discovery and the task queue

Discovery is always the project's own. Projects differ in where they host code (GitHub, GitLab,
Bitbucket), where they track work (todo files in the repository, the forge's issues, Jira, a board
such as Asana) and which states a task passes through - from a todo file that is simply done, to a
pull-request pipeline with several review and verification phases - so no single discovery fits
them. What every project shares is the interface:

- discovery is an operation, usually a `script`, that reads the live state of the project's own
  systems and answers with a contract-1 result whose `next` requests the operations to run, each
  with its subject and a dedupe `key`;
- it reads the root's directives for a subject from the project state collection `directives` and
  honours them: `hold` and `priority` at least, and whatever else the project defines;
- it never does the work and never changes state elsewhere; the operations it requests do.

Setting up a project writes its discovery. The runtime ships a **file-based starter** - each task a
Markdown file in a queue folder, done by an agent run in a slot - which `operator init` copies into
the repository. The communication session then learns the repository and proposes what fits:

- keep the starter, with the queue in the folder the project already keeps tasks in, a new one, or
  an untracked one when a public repository keeps its queue private (discovery runs on the primary
  only);
- or replace it with a discovery over the project's own forge, tracker and states, written in the
  repository and tested there.

"Add a task" in the communication session puts the task where that discovery reads it - a file, a
tracker item, a board card. Discovery picks it up in its normal order, or, when the person asks, the
root hands it straight to a free slot or an on-demand slot.

Skill packs may offer building blocks for a family of workflows - the operator packs do for a
pull-request pipeline on a forge they support - but a project composes its discovery from them;
none is shared at run time.

## Setting up a project

`operator init`, at the root of a repository, is deterministic and safe to run again:

1. **Prerequisites.** A git checkout, Node, herdr, Claude Code and the state backend's key (checked,
   never printed); Codex and intelligence are reported but optional, and the code host's CLI is the
   setup session's to check, since the forge differs per project. Whatever is missing is named with
   how to install it, and init stops; a rerun continues from there. It installs nothing that needs elevated rights
   and never asks for a secret to be pasted. It also names the root and slot folders Claude Code does
   not trust yet, since a run there waits on Claude's trust question, and the one folder to trust for
   all of them; it never answers that question itself.
2. **Scaffold.** A minimal `operator.yaml` - no `primary`, so the host it runs on is the primary, the root sessions, one slot
   pool - and the file-based starter discovery with its queue folder. Skill packs are the setup
   session's choice, not init's.
3. **Root.** The communication session starts (the monitor starts per event once the service runs),
   and receives the setup prompt as its first task: learn the repository, propose where tasks are queued and how
   discovery reads them, settle the workflow with the person one question at a time, run a dry run,
   and install the service only on their go.

## Invariants

- No model runs in the runtime, and none is needed for ordinary routing.
- One root per project, on the primary host; the root checkout is never a slot.
- Everything the root changes is recorded in project state or in the repository - never only in a
  conversation.
- Secrets stay out of the repository, out of `operator.yaml` and out of every report.
- A change to the workflow reaches only tasks started after it.
