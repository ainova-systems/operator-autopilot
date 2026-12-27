# operator status

`operator status` prints a bounded snapshot of one project's health and work, read from the state the
runtime already keeps. It is read-only: it writes nothing, starts nothing and asks no terminal, so a
dashboard or the root session can poll it as often as it likes instead of paging through every job
record. `--json` prints the snapshot below; without it, a short summary with each section on its own
line and its items indented under it.

```bash
operator status [--manifest operator.yaml] [--json]
operator status --all [--json]
```

`--all` reads every project that has an Operator service set up for this user (`operator service install`): one per
`~/.config/operator/<project>.env`, with the manifest its `OPERATOR_MANIFEST` line names. Nothing else in
that file is read into the output. It prints an array with one entry per project, sorted by the env
file's name: the project's snapshot, or `{ "project": { "name": "<name>" }, "error": "<why>" }`
when its env file names no manifest, the manifest is not found or does not load, or its state cannot
be opened (for example, `AINOFLOW_API_KEY` is not in reach). Every entry carries `project` as an
object, so a reader takes `entry.project.name` from either kind and tells a failed one by its
`error`. One broken project never fails the command: `--all` exits 0. Each project loads its own
`envFile`, and what it loaded is taken out of the environment again before the next project, so one
project's key never reaches another.

The snapshot carries only generic runtime data. It never holds a job's `input`, a Claude or Codex
session id, a run directory, a pane id, or a lock, lease or slot token. Free text - an agent's last
message, a failure reason, a question, a cooldown reason - is cut to 300 characters and scrubbed of
anything that reads as a credential, as host health records are.

## Schema 1

The snapshot is a contract other tools depend on. `schema` is `1`; a field whose meaning changes, or
one that goes away, comes with a new schema number. Times are ISO 8601 UTC strings; a value that is
not known is `null`, never a missing field.

Schema 1 was settled once more before any tool read it, and stays `1`: a slot reports its host when
the manifest names none, a wait's question is the run's question alone, without the asking run's
title in front or the runtime's answering hint behind it, and a
failed `--all` entry carries `project` as `{ name }` like a snapshot does.

Fields added later, without changing the meaning of one already there, keep schema 1: `slots[].state`,
`slots[].held`, `slots[].heldBy`, `slots[].manual`, `slotTotals` and `notes`.

| Field | Meaning |
|---|---|
| `schema` | `1`. |
| `at` | When the snapshot was read. Every age and window below is measured from it. |
| `project.name` | The manifest's `project`. |
| `project.primary` | The manifest's `primary` host, or `null`. |
| `project.hosts` | The hosts the manifest names (workspace members' hosts and the primary), sorted; `[]` when it names none. |
| `project.state` | `file` or `ainoflow`. |
| `project.terminal` | `hc` or `herdr`. |
| `project.version` | The version of the CLI that printed the snapshot (each host's daemon version is under `hosts`). |
| `paused` | The project's pause - `{ since, by, reason, quietAt }`, `reason` and `quietAt` `null` when unset - or `null`. With hosts named, each host pauses on its own and this is always `null`: read `hosts[].paused`. |
| `root.configured` | Whether the manifest has a `root` section. |
| `root.monitor` | Whether the root's monitor is on (`root.monitor`). |
| `root.communication.recorded` | Whether a communication session has been recorded. |
| `root.communication.host` | The host it was recorded on, or `null`. |
| `root.inbox.undelivered` | Notices for the person not yet typed into the communication session. |
| `root.monitorLastRunAt` | The newest retained monitor run: when it finished (or started, while it runs), or `null`. The monitor runs only when an event raises it - a failure, a stuck job, a host that needs a look - so `null` with the monitor on is the normal state of a quiet project, and the summary says `monitor on (runs on events; none kept)`. |
| `slots[]` | Every member of every `workspaces` pool in the manifest, then every on-demand slot. |
| `slots[].pool`, `.member` | The pool and the member's name. |
| `slots[].host` | The host the slot runs on. With hosts named, the member's host, or `null` when it names none. With none named, the one host `hosts` reports on - the host that left a health record, else this one - and `null` only when several hosts left a record, so which one runs the slot is not known. |
| `slots[].onDemand` | `true` for an on-demand slot (`operator slot add`). |
| `slots[].manual` | `true` for a member with `manual: true`, which only a job naming it takes. Its `state` reads as any other's, so a free manual member is `free` here and in `slotTotals.free`. |
| `slots[].state` | `running` when `job` is not `null`; else `unavailable` when its host is stale or paused (a slot without a known host: when every host is), or it is an on-demand slot being removed; else `held` when `held` is not `null`; else `free`. |
| `slots[].held` | What holds the slot for one subject ([Slot holds](manifest.md#slot-holds)), or `null`: `{ subject, reasons }`. `subject` is the subject of its oldest pin; `reasons` lists that subject's pins, `{ kind, id }`: `wait` (an open wait's id), `queued` (a queued job's id), `tab` (a kept per-subject tab's id), `hold` (a subject hold of a `hold: subject` pool, with `since`; `id` is the job whose run started or moved it). Pins recorded before `operator slot release` are left out. Shown whatever the `state`. |
| `slots[].heldBy` | Every subject that pins the slot, as counts, or `null` exactly when `held` is: `{ subjects, groups, truncated }`. `subjects` is how many subjects pin it; `groups` has one entry per subject, oldest pin first, so `groups[0]` is the subject `held` names, each `{ kinds }`, how many pins of each kind (`wait`, `queued`, `tab`, `hold`) that subject has there, a kind with none left out; `truncated` is `true` when `subjects` is more than `groups` lists. It names no subject, id or text: it shows, say, a wait of a second subject behind the tab `held` names, without saying whose. It changes neither `state` nor `slotTotals`, where a slot counts once however many subjects hold it. |
| `slots[].job` | The running job in the slot, or `null`: `{ id, workflow, operation, subject, provider, startedAt, status, agent, lastMessage }`. `provider` is `claude`, `codex` or `null` for a command; `agent` is the pane status (`idle`, `working`, `blocked`, `done`, ...) and `lastMessage` the session's last reply, both as the job's host last recorded them, else `null`. A job placed for reading only is shown when no job holds the slot. |
| `slotTotals` | `{ total, free, running, held, unavailable }`: how many `slots` entries are in each state; the parts sum to `total`, the length of `slots`. |
| `queue.count` | Queued jobs, the same number `operator jobs --status queued` lists. |
| `queue.deferred` | How many of them wait on a provider cooldown or a `notBefore` still ahead. |
| `queue.oldest` | The job longest in the queue, or `null`: `{ id, workflow, operation, subject, queuedAt, ageSeconds, waitingFor }`. `queuedAt` is when its current attempt was queued; `waitingFor` why it has not started, or `null`. |
| `attention.waits.count` | Open waits. |
| `attention.waits.items[]` | The oldest open waits: `{ id, workflow, resume, subject, createdAt, question }`. `resume` is the operation an answer starts; `question` is the run's question alone, or `null`: the root inbox notice also opens with the asking run's title and `asks the person:`, and ends with a hint on how to answer, and the runtime takes both off, since the item already names its workflow, resume and subject. |
| `attention.blocked[]` | Running jobs whose agent its host last recorded as `blocked`: `{ id, workflow, operation, subject, host, lastMessage }`. |
| `failures.lastDay` | Retained jobs that failed in the last 24 hours. |
| `failures.recent[]` | The newest of them: `{ id, workflow, operation, subject, host, finishedAt, reason }`. |
| `providers[]` | Provider cooldowns still in force: `{ provider, host, until, reason }`; `host` is `null` when the manifest names no hosts. |
| `hosts[]` | Each host the manifest names, with its primary; with none named, each host that left a health record, or this host when none did. |
| `hosts[].reported` | Whether the host has a health record. |
| `hosts[].at` | When the host wrote that record, by its own clock, or `null`. |
| `hosts[].stale` | `true` when the record is missing or older than 15 minutes. A missing record means no report, never an idle host. |
| `hosts[].version`, `.startedAt` | The runtime version of the host's daemon and when it started, or `null`. |
| `hosts[].disk` | `{ freeBytes, totalBytes }` of the disk that holds the project, `{ error }` when it could not be read, or `null`. |
| `hosts[].errorsLastHour` | Errors the daemon logged in the hour before its record, or `null`. |
| `hosts[].startsLastHour` | Daemon starts in the hour before `at`; three or more is a restart loop. `null` without a record. |
| `hosts[].paused` | The pause this host obeys, shaped like `paused`, or `null`. |
| `notes.pending` | Notes waiting for a run of their subject ([notes.md](notes.md)). |
| `notes.dropped[]` | The newest dropped notes: `{ id, subject, reason }` - why each reaches no run (`unknown subject`, `its subject ended`, or pending for more than 7 days). Never a note's text. |
| `operations[]` | Per operation with a retained run that finished in the last 7 days: `{ workflow, operation, runs, medianSeconds, maxSeconds }`, the duration running from the run's start to its outcome. |

## Bounds

| List | At most |
|---|---|
| `slots` | 200 |
| `slots[].held.reasons` | 10 |
| `slots[].heldBy.groups` | 10 (`subjects` is the total) |
| `attention.waits.items` | 20 (`count` is the total) |
| `attention.blocked` | 20 |
| `failures.recent` | 5 (`lastDay` is the total) |
| `operations` | 100 |
| `notes.dropped` | 5 (newest first; `notes.pending` is a total) |
| `providers`, `hosts` | one per provider and host the manifest names |

Failures and run times count only the job records still retained: `runtime.retention` decides how far
back they reach, so a project keeping done jobs two days reports two days of run times.
