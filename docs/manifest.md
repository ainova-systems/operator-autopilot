# Manifest reference

Every key `operator.yaml` accepts, with its type, default and limits. The README's
[How it works](../README.md#how-it-works) explains the mechanisms behind them; this page is the
lookup. `operator validate --manifest operator.yaml` reports every problem at once, each with its
field path, and refuses a key this page does not list. Worked manifests are in
[examples/](../examples/README.md).

Conventions:

- **Names** - projects, pools, workspace members, workflows, operations, `on` triggers and hosts -
  are lower-case letters, digits and dashes, starting with a letter, at most 63 characters.
- **Durations** are a positive number with a unit, `500ms`, `30s`, `5m`, `2h` or `1d`; a bare number
  is seconds. Zero is not a duration: leave the key out for its default.
- **Paths** resolve against the manifest's directory; a leading `~/` is the service user's home.

## Top level

| Key | Type | Default | Meaning |
|---|---|---|---|
| `contract` | `1` | required | The run contract this manifest speaks. A runtime refuses any other value. |
| `project` | name | required | The project's name: the service is `operator@<project>` under systemd and `operator.<project>` under launchd, and the state namespace and state directory default from it. |
| `envFile` | path | `OPERATOR_ENV_FILE` | A dotenv file the runtime and each run read for variables the environment lacks, such as `AINOFLOW_API_KEY`. Keep it outside version control: `~/.config/operator/<project>.credentials`, readable only by the user, which `operator init --state ainoflow` writes here, and never the service's settings file `<project>.env`, which a tool may rewrite ([README > Use](../README.md#use)). |
| `envKeys` | list of variable names | `OPERATOR_ENV_KEYS`, else every variable | Only these are taken from `envFile`, so a shared project env file does not leak into every run. A missing file is fine when the environment already holds every one of them. |
| `state` | mapping | | [State](#state). |
| `runtime` | mapping | | [Runtime](#runtime). |
| `terminal` | `hc` or `herdr` | `hc` | Where runs a person can watch, and the root sessions, open: [terminal](#terminal). |
| `herdr` | mapping | | [herdr](#herdr). |
| `primary` | host name | none | The host that runs the root sessions and every job no workspace pool binds, such as discovery and the monitor; a job for a workspace pool runs where its members are. Required with `root` once any member names a `host`, and then one of the declared hosts. A project on one host leaves it out, and the host it runs on is the primary; with several hosts the names are logical and each machine sets its own in `OPERATOR_HOST`, so no machine's host name is committed. With no host named, a daemon on any other host stays idle, and `operator validate` warns when `primary` is neither this machine nor `OPERATOR_HOST` ([root sessions](root-sessions.md#several-hosts)). |
| `base` | branch name | none | The branch managed slots (`worktree: true`) start from: a new or reset slot is checked out at `origin/<base>`, fetched just before, whatever the main checkout holds. While the main checkout is on another branch or a detached HEAD, the daemon starts no job - no timer fires and no queued job starts, running jobs finish - and logs one INFO line naming the branch it found and the base; it goes on by itself, with another INFO line, once the checkout is back on the base. The hold acts like a pause - the host's health record shows it under `paused` and the stuck-job check waits - but it is no pause record: `operator pause` and `operator resume` neither see nor change it. When origin has no such branch, or the fetch fails, the job that needed the slot fails with a reason naming the base; the slot is never prepared from another revision. Left out, a slot starts from the branch the main checkout holds, as its origin has it, or from its commit when it is detached, so switching the main checkout changes what every later slot starts from. `operator init` writes the branch origin's HEAD points to, else the one the checkout is on. |
| `root` | mapping | none | [Root sessions](#root-sessions): the person's communication session and the monitor. |
| `control` | mapping | none | [Control](#control): the command that keeps each host's checkout, and the manifest the daemon reads from it, current. |
| `pools` | mapping of name to pool | `{}` | [Pools](#pools). |
| `workflows` | mapping of name to workflow | required, at least one | [Workflows](#workflows). |

## State

Where the runtime keeps jobs, waits, leases and claims.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `state.provider` | `file` or `ainoflow` | required | `file` keeps the state in a folder on this host; a manifest that names more than one host is refused with it. `ainoflow` shares the state between hosts and needs `AINOFLOW_API_KEY`. A manifest without it is refused, so where the state lives is never a guess; `operator init` writes it. `operator run --dry-run` uses a file store of its own whatever this says. |
| `state.namespace` | name | `op-<project>` | The namespace in the state backend. Hosts that run the same project share it. |
| `state.dir` | path | `~/.local/state/operator/_state` (`$XDG_STATE_HOME/operator/_state`) | The `file` provider's folder. Every project of the user shares the default, each in its namespace, so a `shared` limit counts across them. |
| `state.baseUrl` | URL | `https://api.ainoflow.io` | The Ainoflow API address. |
| `state.require` | mapping of limit name to number | `{}` | Minimums checked against the account's plan at start. The built-in ones are `shieldLocksMonthly: 5000` and, when the manifest has a limit pool or names hosts and has an `exclusive` operation, `guardChecksMonthly: 5000`; an entry here with the same name replaces it, and `0` skips a check. |

## Runtime

| Key | Type | Default | Meaning |
|---|---|---|---|
| `runtime.stateDir` | path | `$XDG_STATE_HOME/operator/<project>` (`~/.local/state/...`) | Run directories, logs and the leader file of this host. |
| `runtime.tick` | duration | `5s` | How often the daemon fires due timers and starts queued jobs. |
| `runtime.poll` | duration | `10s` | How often it checks running jobs, herdr panes and finished results. |
| `runtime.leaseTtl` | duration | `2m` | Lifetime of the leader, run and workspace leases between renewals. |
| `runtime.idleNudge` | duration or `off` | `20m` | An interactive session idle this long without a result is asked to write it or say what it waits for; after two nudges the owner is notified once. An idle session whose result file breaks the contract is told what to fix as soon as it goes idle, then nudged once more and reported like any other; `off` turns this off too. The same interval (30m when `off`) decides when a tab still in use, which the runtime wants to close, becomes a warning and an owner notification. |
| `runtime.pinnedWait` | duration or `off` | `1h` | In an operation with `fallback: codex`: how far a started task's own provider may reset beyond the moment the other engine is free and the task still waits for it. Past it the task moves to the other engine without its conversation, a live session waiting so long included (README > Provider usage limits); `off` always waits for the same provider. |
| `runtime.sessionQuestions` | `true` or `false` | `false` | Whether an interactive run may ask the person in its own session and wait there. Off, Claude starts without its question dialog and plan mode (`--disallowedTools=AskUserQuestion,EnterPlanMode,ExitPlanMode`), so a run asks through a `needs-input` result and holds no slot on an unseen dialog, and the idle nudge says so; the person can still type into the session. An operation whose arguments start it in plan mode needs `true`, since it cannot leave that mode otherwise; `operator validate` warns about one. Permission prompts are not affected. |
| `runtime.retention` | mapping | | How long job records are kept, by final status: the four rows below. |
| `runtime.retention.done` | duration | `14d` | How long a finished job's record is kept. A `next` request with the same key maps to the kept job instead of running again. |
| `runtime.retention.noop` | duration | `1d` | The same for a `noop` job. |
| `runtime.retention.failed` | duration | `30d` | The same for a failed or cancelled job. |
| `runtime.retention.waiting` | duration | `30d` | The same for a job that ended `waiting` or `needs-input`. The wait itself is kept until its own expiry, at most 90 days. |

## terminal

`terminal` picks the program that holds every run with `placement: herdr` and the root sessions; one
line switches a project, and a manifest without it uses `hc`. `operator init` writes the one
installed on the host, asks which when both are (offering `hc`), and takes `--terminal` to decide.

- `herdr` - [herdr](https://herdr.dev), the terminal multiplexer: each run opens a tab in a herdr workspace.
- `hc` - Herdr Core, the terminal runtime under Herdr App: each run opens a terminal of its own, shown
  in Herdr App as a tab, where a person watches it, types into it and gets the App's alerts when its
  agent is done or blocked. The terminals of a workspace (`herdr.workspace`, default the project, or a
  member's `herdr`) go to the App space named after it, and to a space of the runtime's own when the
  App has none by that name. The runtime names a space of its own after the workspace in the same
  write as its tab, while the space has no name or the folder name the App gave it - a name a person
  typed stays. Each tab is named after the
  run (`item-1 op:plan`, `operator: root`): once the App shows the terminal, the runtime writes that
  name into the App's layout (the Core document `herdr-app`), only for a tab its own terminal stands
  in, only while the tab has no name or one the runtime gave it - a name a person typed stays - and,
  besides its own space's name, nothing else in the layout. A tab the App has not shown within two minutes keeps the App's own name.
  The root session `operator init` opens is named by the daemon: the first time it finds the session
  running it names that tab the same way, and so it does for a session a restart left running.
  Every terminal carries `operator.project=<project>` and `operator.title=<the run>`, and the
  runtime touches only the terminals it recorded starting. Each is kept (`hc run --keep`): after a
  restart it is back at the same address with a shell in its folder, and the runtime resumes the
  session there as it does in a herdr pane - the root session with its conversation, a run by its
  retry. The status is the agent's own report (OSC 7501); a terminal that reports nothing - a shell -
  reads `unknown`, and `error` counts as `blocked`, except that an interactive run whose turn ended
  on an error without a result is also nudged as an idle one (`runtime.idleNudge`). Core names no
  agent session, so the retry of an interrupted run never takes over a terminal that is still busy:
  it waits, as it does with a herdr that does not say.

Whichever terminal it is, what needs a person reaches the communication session too, when the
project has root sessions: a run whose agent is blocked (with what it asks, when the terminal says),
an interactive session still idle without a result after its nudges, a tab whose next run has waited
past `runtime.idleNudge`, a quota continuation that needs a person, a failure when no monitor looks
at it first, and a full pause. A daemon on any host leaves the notice in the shared root inbox; the
primary host types it into the session, and one the inbox could not take is posted again on a later
poll.

## herdr

| Key | Type | Default | Meaning |
|---|---|---|---|
| `herdr.workspace` | string | the project | The herdr workspace of the root sessions and of a `placement: herdr` run that holds no workspace pool member. A member's own `herdr` wins. With `terminal: hc`, the `operator.workspace` label instead. |

## Root sessions

The root is the checkout that holds `operator.yaml`. With `root` set, the daemon on the primary host
keeps a **communication session** open there - a Claude session in a herdr tab named
`operator: root` of `herdr.workspace`, which the person talks to - and runs a **monitor** for each
event: a job that failed after its retries, a job queued past `stuckAfter`, or an event raised with
`operator event`. The monitor is the operation `monitor` of the reserved workflow `root`, so its
runs are ordinary jobs (`operator jobs`). Questions runs ask and the monitor's outcomes reach the
communication session as notices once it has been idle for a minute. The design: [root sessions](root-sessions.md).
No workflow may be named `root` once `root` is set.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `root.instructions` | path | none | The project's own instructions for both root sessions: where tasks live, what discovery reads, what the person decided. Must exist. |
| `root.args` | list of strings | `[]` | Extra Claude arguments for both root sessions, such as `['--permission-mode', 'auto']`. |
| `root.model` | string | the CLI's | Passed as `--model` to both root sessions. |
| `root.monitor` | mapping, `true` or `false` | on | `false` runs no monitor: failures, stuck jobs and hosts that need a look then reach nobody but the log. |
| `root.monitor.stuckAfter` | duration | `2h` | A job queued this long without starting is reported to the monitor once per attempt. |
| `root.monitor.timeout` | duration | `1h` | How long one monitor run may take. |

## Control

A daemon reads its manifest, and the scripts its operations run, from the checkout on its own host,
and a change that lands on the forge reaches that checkout only when something pulls it. With
`control`, every daemon - each host's, the primary's and the workers' alike - runs one command in the
manifest's directory to bring it current, and restarts itself to load a manifest that changed.
Left out, nothing pulls: a change reaches a host when a person, or one of the project's own
operations, updates its checkout and restarts the service there. `operator order <host> update`
runs the command on that host at once, paused or not - the restart a changed manifest needs still waits
as above - and `operator order <host> restart` restarts its daemon unless the manifest on disk is one
it could not start on (docs/root-sessions.md > Several hosts).

| Key | Type | Default | Meaning |
|---|---|---|---|
| `control.update` | shell command | required | Run by `/bin/sh -c` in the manifest's directory with the daemon's environment, for example `git pull --ff-only` or the project's own sync script. It runs once right after the daemon starts and then every `every`, never two at once, and not while the host is paused or held off its `base` or in a dry run. When it exits 0 the daemon reads the manifest file again: unchanged, nothing happens; changed and valid, the daemon logs an INFO line, stops as `systemctl --user restart` stops it - its leader lease is released, running jobs keep running and the next daemon adopts them - and `operator run` exits with status 75, so the service manager starts it again on the new manifest (a daemon started by hand ends there and is started again by hand); changed and invalid, it logs an ERROR naming the problems and keeps running on the manifest it loaded, until a valid one lands. Valid means what `operator run` needs at its start, not only a manifest that parses: its `envFile` can be read (or the environment holds every `envKeys` name), its `state` suits the manifest, and the state backend it names opens and has what the manifest needs. The check uses the environment a fresh start would have - the daemon's own, without what its env file put there, plus what the new `envFile` adds - and opens the backend from it, so a key only the old env file held is missed here and not after the restart; a daemon restarted into a manifest it cannot start on would stop and never run the update that brings the fix. The check is made when the change is found, and once more at the restart when the restart had to wait, so an env file or backend that changed meanwhile is caught; a manifest that changes while the restart waits is judged again from the start. The restart waits while the host is paused or held off its `base`, and a stop that comes first stays a stop (exit 0). A manifest that changes again within ten minutes of the last restart for a change restarts at the end of those ten minutes, with a WARN once: an update must leave a manifest it did not change byte for byte as it is, or the daemon would restart on every run. The time of that restart is in `control-restart.json` in `runtime.stateDir`, by the host's clock; a clock set back past it lifts the wait. A command a stopped daemon left running (`KillMode=process`) is waited for, never run beside, and on Linux ended with its process group once it runs past `timeout` - an ERROR each interval when it cannot be ended; `control-update.pid` in `runtime.stateDir` names it with its start time, so on Linux a process that only reused its id is never taken for it. Elsewhere the id alone is known: a leftover is waited for until `timeout` and never ended. Only the command's own process is watched, so work it starts in the background and leaves behind is not waited for. A command that exits non-zero, is killed or runs past `timeout` logs an ERROR with the end of its output, credentials scrubbed, and an INFO line once it succeeds again; the daemon keeps running. Each such run is one ERROR in the host's health record, so a failure that passes by itself raises nothing and one that lasts raises the monitor once its errors fall in three separate five-minute periods of an hour - within about fifteen minutes at the default interval, while with `every` longer than about half an hour it stays in the log. The command's output of its last run is in `control-update.log` in `runtime.stateDir`, readable by the account alone. POSIX hosts only: Windows has no `/bin/sh`. |
| `control.every` | duration | `5m` | How often the command runs. |
| `control.timeout` | duration | `10m` | How long one run may take; past it, the command's process group is killed and the run counts as a failure. |

Hosts load a changed manifest minutes apart, so a host may meet a queued job of an operation only
another host's manifest has, or one of an operation that was removed or whose workflow was disabled.
Once the manifest names hosts, such a job stays queued until half an hour plus `every` (half an hour
without `control`) has passed since it was last queued - a retry or an interruption queues it again -
and then fails. A daemon that has just met it -
after a start, a pause or a hold - still gives its host `every`, and at least five minutes, to load a
change; once twice that half hour plus `every` has passed since it was queued, the next pass of a
host that is neither paused nor held fails it at once. Without named hosts, and in a dry run, it fails
at once.

## Pools

A pool is either a **limit pool**, a counted semaphore (Ainoflow Guard), or a **workspaces pool**,
named working directories handed out one run at a time (Ainoflow Shield leases). Set exactly one of
`limit` or `workspaces`.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `limit` | integer >= 1 | | How many runs hold the pool at once. |
| `slotTtl` | duration, at most `24h` | `4h` | A slot's lease. A Guard slot cannot be renewed, so every operation holding the pool needs a `timeout` no longer than this. |
| `shared` | boolean | `false` | Count the limit across every project on the Ainoflow account, for example one provider account several projects use. |
| `perHost` | boolean | `false` | Count the limit on each host separately. At most one of `shared` and `perHost`. |
| `workspaces` | list of member names, or mapping of member to spec | | The pool's members. A list gives each member the manifest's directory. |
| `hold` | `subject` | none | Workspaces pools only. A member stays held for the subject of the run placed in it - across runs, idle time and daemon restarts - until a result names the subject in `endSubjects`, hands the slot to another subject with `slotSubject`, or `operator slot release` frees it ([Slot holds](#slot-holds)). |

A workspace member spec:

| Key | Type | Default | Meaning |
|---|---|---|---|
| `cwd` | path | the manifest's directory | The member's working directory. Make each one a locked git worktree of the project's main checkout. |
| `herdr` | string | the member's name | The herdr workspace its runs open tabs in. |
| `host` | name | every host | The one host whose daemon runs this member. A host's name is `OPERATOR_HOST` in its service's env file, else the machine's host name; it must be a valid name, so set `OPERATOR_HOST` where the host name has dots or capitals. Once any member names a host, each host runs its own daemon and places only its own members ([Several hosts](../README.md#several-hosts)). |
| `count` | integer >= 1 | none | Make the key a prefix: `d: { count: 3 }` declares `d1`, `d2` and `d3`, and `{name}` in `cwd` and `herdr` stands for each member's name. |
| `worktree` | boolean | `false` | The runtime manages the member's `cwd` as a detached, locked git worktree of the main checkout: it creates it before the first run, and when a run comes for another subject than the last, it checks out the newest base again (top-level `base`, else what the main checkout holds) and removes the `clean` paths - unless that would lose uncommitted changes or commits no branch holds, which keeps the worktree as it is and logs why. Needs a `cwd` other than the main checkout; an existing directory there must be a worktree of this repository, never a plain directory. A group with `count` and `worktree` is also the template `operator slot add` makes on-demand slots from (`<prefix>x1`, ...). |
| `manual` | boolean | `false` | The member is never handed to a job that names no member; a job that names it (`--member`, a wait's or a follow-on's member) still runs there. `operator status` flags it `manual`. |
| `events` | `session` | none | Needs `manual: true`. New events of the git branch checked out in the member, which a project's operations return as `events`, are typed as one line each into the agent session a person has open there; with no session open, nothing happens ([events.md](events.md)). |
| `clean` | list of relative paths | `[]` | With `worktree: true`: paths removed when the member switches to another subject, such as a scratch directory; what changed under them never counts as work to keep. Not `.` itself, no `..`, no `.git`. |

```yaml
pools:
  dev-slot:
    workspaces:
      w: { count: 3, cwd: '../acme-{name}', herdr: 'acme-{name}' }   # w1, w2, w3
  managed-slot:
    workspaces:
      m: { count: 2, cwd: '../acme-{name}', herdr: acme, worktree: true, clean: [Temp] }
  codex-review: { limit: 2, perHost: true }
```

### Slot holds

A job that names no member takes a free member of its pool, and a member that still holds unfinished
work of another subject is not free. With every pool, the runtime reads that work from the records it
already keeps: an open wait whose answer resumes in the member, a queued job pinned to it (deferred ones
included), and a per-subject tab kept there. A job of the same subject may still take the member, and
a job that names the member always runs there. The member is free again once the last of those records
is gone - the wait answered or ended, the job started or cancelled, the tab closed - with no step by
anyone. Each waiting job's `waitingFor` says when every member was busy or held.

`hold: subject` adds a durable subject hold, for work that goes on while nothing of it is recorded, such
as a change waiting for a person's review or for a provider's usage limit to reset. The runtime knows
only the slot, the subject and the runs in it:

- A run of a subject placed in a member holds the member for that subject; a later job of the subject
  that names no member runs there, and no other subject's job takes it. A subject holds at most one
  member of the pool: its second job, even one queued together with the first, waits for that member
  while it is busy rather than taking another free one.
- A result may name `slotSubject`: the subject that takes the slot over, such as new work an intake
  run created under its own subject.
- A result that names the subject in `endSubjects` ends its hold. It also cancels that subject's queued
  and deferred jobs in the same workflow whose operation runs in a `hold: subject` pool, except the
  requests the same result makes, so old work never starts in a slot already given to other work; each
  cancellation is logged at INFO. Pools without the option see no change.
- A failed or interrupted run changes no hold. While the runtime cannot read the hold state it hands
  out no member of the pool, and a run whose hold it cannot write does not start: its member is given
  back and its job tries again. In doubt the slot is held.
- Every run's input file carries the project's subject holds as `slotHolds` (at most 200), so a
  project's discovery can answer the subjects whose work is over with `endSubjects`; a missed answer is
  corrected on its next run.
- An on-demand slot of such a pool stays while its hold does.

`operator slot release <pool> <member>` frees a member by hand: it ends the subject hold and records a
release time, after which every wait, queued job and tab recorded before it no longer holds the member
(a job pinned there still runs there when the member is free). A record written after the release holds
it again. The command prints what it released and logs an INFO line.

**A member with no record.** A declared member, as when `hold: subject` is first turned on, with neither a hold nor a release recorded is judged
once from the retained job history: the subject of the newest run placed there (or the subject its
result moved the slot to) holds it, unless a later result ended that subject, which leaves it free.
When no run there is retained, nothing ran there and it is free. A member judged once, released once,
or used once is never judged from history again: later, a member with no hold is simply free.

`operator status` shows each member's state (`free`, `running`, `held`, `unavailable`) and what
holds it ([docs/status.md](status.md)).

## Workflows

| Key | Type | Default | Meaning |
|---|---|---|---|
| `enabled` | boolean | `true` | A disabled workflow fires no timer and starts no job. Its dangling references are warnings, not errors, so it can be a sketch. |
| `timezone` | IANA time zone | `UTC` | The zone its `cron` triggers read. |
| `triggers` | list | `[]` | [Triggers](#triggers). |
| `operations` | mapping of name to operation | `{}` | [Operations](#operations). |
| `notes` | mapping | | How a person's notes reach a subject's runs ([docs/notes.md](notes.md)). Without it, a note waits for the subject's next run. |
| `notes.start` | operation name of this workflow | | The operation a note starts, once per batch of pending notes, on a subject that has an open wait and no queued or running job: in the subject's slot, with the notes in its input. It resolves no wait. Unset: nothing starts for a note. |

## Triggers

Each trigger sets exactly one of `every`, `cron` or `on`.

| Key | Type | Default | Meaning |
|---|---|---|---|
| `every` | duration | | Start `run` once per interval, on slots aligned to the clock. A slot missed while no daemon ran is not replayed, and a slot is dropped while this trigger's job of an earlier slot has not started yet, whatever it waits for; only a retry waiting out its delay does not count. |
| `cron` | five-field cron expression | | Start `run` on this schedule, in the workflow's `timezone`: minute, hour, day of month, month, day of week (0-7, Sunday is 0 or 7), each `*`, a number, a range `a-b`, a list `a,b` or a step `*/n`; no month or weekday names. Missed minutes are not replayed. |
| `on` | name | | Start `run` when `operator trigger <workflow> <name>` delivers this name, or resume a wait that names it. |
| `run` | operation name | required | The operation to start. |
| `subject` | string | `''` | The job's subject. For `on`, the default that `operator trigger --subject` replaces. |
| `input` | mapping | `{}` | Passed to the run's input file. For `on`, the default that `operator trigger --input` is merged over, key by key. |

## Operations

What runs, where, and how its end is proven.

### What runs

| Key | Type | Default | Meaning |
|---|---|---|---|
| `kind` | `script`, `agent` or `interactive` | required | `script`: a deterministic command. `agent`: an agent CLI that answers and exits (`claude -p`, `codex exec`); nobody can talk to it, so it suits unattended runs, and with `placement: herdr` its tab only shows output. `interactive`: a session a person can attend in a herdr tab - ask it questions and redirect it while it works - ended by the runtime once its result file is written; Claude work a person should be able to steer is this kind. |
| `engine` | `claude`, `codex` or `command` | `command` for a script, otherwise required | There is no default agent engine. A script runs only `command`. An interactive operation runs `claude` or a command, never `codex`. |
| `command` | shell command | required with `engine: command` | Run with `/bin/sh -c` in the run's working directory. |
| `skill` | string | none | The skill a `claude` run is told to run. A `claude` operation needs `skill` or `prompt`. |
| `agent` | string | none | A `codex` run acts as the agent defined in `.codex/agents/<agent>.toml` of its working directory, taking its model, reasoning effort and instructions. A `codex` operation needs `agent` or `prompt`. With `fallback: claude`, the Claude run takes the body of `.claude/agents/<agent>.md` as an appended system prompt; its frontmatter (tools, model) does not apply. |
| `prompt` | string | built in | Replaces the default prompt. Placeholders: `{input}`, `{result}`, `{subject}`, `{operation}`, `{workflow}`, `{skill}`, `{agent}`, `{agentFile}`, and `{output}`, the answer file of a Codex run and of a Claude run standing in for one. |
| `model` | string | the CLI's, or the Codex agent's | Passed as `--model` (Claude) or `-m` (Codex). Not passed to a fallback run on the other engine. |
| `args` | list of strings | `[]` | Extra CLI arguments. A `claude` agent run streams `--output-format stream-json --verbose` unless `args` sets an output format. A fallback run on the other engine gets only what translates (see `fallback`). |
| `env` | mapping of string to string | `{}` | Extra environment for the run. |
| `fallback` | `codex` or `claude` | none | Opt-in: while the operation's own provider is in a usage-limit cooldown (or cannot run on this host, README > Provider usage limits), a task that has not started runs on the other one, and a started one too once its own provider is further off than `runtime.pinnedWait`. `codex` only on a `claude` operation, and only when every Claude argument translates (`--permission-mode auto`, `default` or `acceptEdits`, `plan` with `access: read`, the output-format flags). `claude` only on a `codex` `agent` operation with a `schema`. Without it, the task waits for its provider. |

The default prompts:

- Claude: `Run the {skill} skill for subject {subject}. The operation input file is {input}. Write the operation result (contract 1) to {result}.`
- Codex: `Act as the {agent} agent defined in {agentFile} for subject {subject}. The operation input file is {input}. Answer only with the requested output.`

### Codex answers

| Key | Type | Default | Meaning |
|---|---|---|---|
| `schema` | path to a JSON Schema | none | `codex` only. The run answers with JSON that matches it, written to the run's `output.json`. A Codex run cannot write a result file, so its result is that answer. |
| `then` | operation name | none | `codex` with `schema` only. The operation that runs next with the answer as its input, usually a `claude` operation that acts on it. Every other operation requests its follow-ons in its own result's `next`. |
| `thread` | `per-subject` or `none` | `none` | `codex` only. `per-subject` resumes the subject's Codex thread for the next run of this operation, so a re-review keeps its context. |

### Where it runs

| Key | Type | Default | Meaning |
|---|---|---|---|
| `pool` | pool name | none | The pool the run holds: a member of a workspaces pool (the run's working directory) or a slot of a limit pool. Without one the run uses the manifest's directory. |
| `limit` | limit pool name | none | A limit pool held alongside `pool`, for example an engine's concurrency while the run sits in a workspace. |
| `access` | `write` or `read` | `write` | `read` places the run in the member its request names without holding it, so read-only runs, such as a review, share a workspace with each other and with the work they judge. Needs `pool` to name a workspaces pool. |
| `placement` | `headless` or `herdr` | `headless` | `herdr` opens a tab so a person sees the run; without a reachable herdr it degrades to headless and the job record says so. `interactive` needs `herdr`. |
| `tabs` | `per-job` or `per-subject` | `per-job` | `per-subject` keeps one herdr tab, and one Claude session, per subject, operation and member until a result names the subject in `endSubjects`; each later run continues that session. Needs `placement: herdr`. |
| `keepTab` | duration | none (the tab closes when the run ends) | How long a `per-job` herdr tab stays open after its result, so a person can read it or keep talking to the session; a `noop` result closes it at once. Not with `headless` or `per-subject`. |

### How long, how often

| Key | Type | Default | Meaning |
|---|---|---|---|
| `timeout` | duration | `15m` for a script, `4h` for an agent or interactive run | The run is stopped after this long. Must not exceed the `slotTtl` of a limit pool it holds. |
| `retries` | integer >= 0 | `0` | How many times a retryable failure runs again: a timeout, a Codex run (or a Claude run standing in for one) that exited non-zero, or a result whose `failure.retryable` is true. A script or Claude run that exits non-zero without such a result is not retried. A run whose wrapper died is re-run without spending one, until its third interruption fails the job; a task held by a provider usage limit spends none either. |
| `retryDelay` | duration | `1m` | The wait before a retry. |
| `exclusive` | boolean | `false` | At most one run of this operation at a time in its workflow, across every host: typically discovery, so a timer and a manual trigger never take the same work. |
| `notify` | list of result statuses | `[needs-input, failed]` for agent and interactive, `[]` for a script | Final statuses that raise an owner notification. Statuses: `done`, `noop`, `waiting`, `needs-input`, `failed`. A scheduled retry is not final. |

## Rules `validate` enforces across keys

- A `claude` operation has `skill` or `prompt`; a `codex` operation has `agent` or `prompt`; a
  `command` operation has `command`.
- `schema` and `thread` only on `codex`; `then` only on `codex` with `schema`, naming an operation
  of the same workflow.
- `fallback: codex` only on `claude`; `fallback: claude` only on a `codex` agent with `schema`.
- `interactive` never runs `codex`, and needs `placement: herdr`.
- `tabs: per-subject` and `keepTab` need `placement: herdr`, and never together.
- `access: read` needs `pool` to name a workspaces pool; `limit` names a limit pool.
- A `timeout` fits within the `slotTtl` of every limit pool the operation holds.
- `pool`, `limit`, `then` and a trigger's `run` name something that exists.
- On this host's workspaces, every script file a `command` names, every `skill` (`.claude/skills/<skill>/SKILL.md`),
  every Codex `agent` definition and every `schema` exists; the state backend's plan is checked unless
  `--offline` is passed.
- `validate --describe` also runs each script with `--describe` and expects `{"contract": 1}` on its
  output, so a script answers that flag before it reads its input, and prints the base slots start
  from and whether the manifest's `base` set it or it was taken from the main checkout.
- An `agent` operation with `engine: claude` and `placement: herdr` is a warning, printed by
  `validate` and by every command that reads the manifest, the daemon at start included: its tab shows
  `claude -p` output nobody can talk to, so work a person should steer is `kind: interactive`. The
  root sessions' own monitor is not judged.
- With `base`, a main checkout on another branch or a detached HEAD is a warning; a base origin does
  not have, or an origin that cannot be asked, is a problem, unless `--offline` is passed.
