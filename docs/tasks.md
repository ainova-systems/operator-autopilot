# Tasks

`operator tasks` shows a project's own task list - the cards its discovery reads from its tracker -
with what the runtime is doing for each: the runs, waits, slot and terminal of the task's subjects.
It is read-only, bounded and versioned like `operator status` ([status.md](status.md)). The runtime
never reads a tracker itself: it keeps the last valid list one discovery operation published, and
adds only facts from its own records.

> Status: schema 1, implemented for the next release. Fields may still change until that release ships.

## Publishing: the result fields

One operation of the project - normally its discovery, a `kind: script` with no pool, which runs
whether or not any slot is free - adds two fields to its result file
([contract 1](../README.md#how-it-works)):

```json
{
  "status": "done",
  "tasks": [
    {
      "id": "item-42",
      "title": "Export orders as CSV",
      "phase": "in_progress",
      "stage": "implementing",
      "outcome": null,
      "needsOwner": false,
      "why": "picked from the ready column",
      "next": "open a pull request",
      "updatedAt": "2026-12-20T10:00:00.000Z",
      "description": "Short, safe summary for the detail view.",
      "links": [{ "name": "issue", "ref": "https://example.test/issues/42" }],
      "subjects": [{ "workflow": "tasks", "subject": "item-42" }]
    }
  ],
  "tasksComplete": true
}
```

| Field | Type | Required | Meaning |
|---|---|---|---|
| `tasks` | array | yes, to publish | The cards. An empty array with `tasksComplete: true` is a valid empty list. |
| `tasksComplete` | boolean | yes, with `tasks` | `true`: this is every task the project shows. `false`: the read was partial - see below. |

A task:

| Field | Type | Required | Limit | Meaning |
|---|---|---|---|---|
| `id` | string | yes | 1-200 chars, no control characters | Unique within the project's list. |
| `title` | string | yes | 300 chars | |
| `phase` | string | yes | one of `backlog` `ready` `in_progress` `review` `done` `cancelled` | The board column. |
| `stage` | string | no | 60 | The project's own name for where the task is, shown as is. |
| `outcome` | string or null | no | 60 | The project's own result word, e.g. for a done task. |
| `needsOwner` | boolean | no | | The task waits for a person. |
| `why` | string | no | 500 | Why the task is where it is. |
| `next` | string | no | 300 | The next action, and who takes it. |
| `updatedAt` | ISO 8601 string | no | | When the project last saw the task change. |
| `description` | string | no | 2000 | Shown by `operator task` only, never in the list. |
| `links` | array of `{name, ref}` | no | 10 links; `name` 60, `ref` 500 | References the person opens; the runtime never follows them. |
| `subjects` | array of `{workflow, subject}` | no | 20 | The runtime subjects of this task - the exact pairs its jobs, waits and slots carry. Only these link runtime facts to the card. |

At most 1000 tasks, and the stored list at most 1 MiB (as JSON). A text over its limit, a field of
the wrong type or a phase not in the list refuses the whole list (`invalid`); nothing is cut short.
Every text is scrubbed of what reads as a credential, as `operator status` does; an `id` and a
subject pair are keys and are kept as written. Line breaks are kept in `description` only.

The project decides which tasks it lists: how long a done or cancelled task stays is its choice. A
task that disappears from a complete list is gone from the board; the runtime never infers `done`.

## What the runtime keeps

The list is kept in the project's state backend, collection `tasks` - shared by every replica of the
project that shares its state:

- key `state`, small, written compare-and-set on every publication, each write one `generation`
  higher: the source, the last attempt, and references to the current cards (`body`) and the ones
  before them (`previous`) - each a key, the cards' SHA-256 hash, the generation that wrote them,
  when they were last published and whether that list was complete;
- keys `body-<generation>-<hash>`, the cards, at most 1 MiB each, written create-only and never
  changed. A body carries its generation, hash and source, and no per-publication time: a card of the
  list a body holds reads as seen when that body was last published, and only a card a partial list
  carried over stores its own `seenAt`.

A publication read at generation N writes generation N+1. Cards that differ from the current ones
go to a new body first, under a key of generation N+1; then the state moves to N+1, naming it. The
same cards again write no body while the current body verifies: only the state moves. When it is
missing or does not agree, the same cards go to a new body of generation N+1 like any other change,
and the state names it, so the next publication repairs the list; `previous` then keeps the body
before the damaged one. The source is decided and claimed in that
same state write, so of two operations publishing first one becomes the source and the other is
refused (`other-source`). A publisher whose state write lost reads the state again and decides anew
for the generation after it, with a new body; it never names a body it wrote before.

A reader reads the state, then the body it names, and takes it only when key, generation and hash
agree. The hash is SHA-256 over the cards' canonical JSON - every object's keys sorted, at every
level, arrays in their order - both when a body is written and when it is read, so a backend that
returns the keys in another order still verifies. When the current body is missing or does not agree, the previous one is shown, verified the
same way, and the snapshot says `error: "body-missing"` with the `at` and `complete` of the list
actually shown; when neither verifies, `tasks` is empty, `at` null and `complete` false, with the
same error - never an empty complete list. A partial list merges only into verified cards.

After its state write, a publisher that wrote a body - and every twelfth generation any publisher -
deletes the bodies of lower generations the state names neither as current nor previous. A body of
the state's generation or later may be one another publisher is about to name, so it stays until a
later sweep. What is kept is therefore the current and previous bodies, plus a body of a publisher
in flight or one that lost a race or stopped, until the next sweep. A sweep that fails is logged
(WARN) and done by a later publication.

`operator state` cannot write the collection; `operator tasks clear` removes the state and every body.

**The result file loses the list once it is applied.** After the publication is stored - or its
refusal recorded as the attempt - and before the job's record ends, the runtime rewrites the run's
result file in one rename without `tasks`, every other field as it was, and adds
`"tasksApplied": {"count": <cards in the list>, "outcome": "stored" | "refused" | "unchanged", "code": <refusal code>}`.
A run directory therefore holds a few hundred bytes of it, never the list. A daemon that stops between
the two steps collects the file again: a stripped file publishes nothing, and its `next`, `wait`,
`endSubjects` and the rest apply exactly as before; an unstripped one applies the same list again,
which changes no card. The list never enters the job record, its history or outcome, a log line, a
later run's input, a wait or `operator status`.

- **The source.** The first operation whose list is kept becomes the source, recorded as
  `{workflow, operation}`. A list from another operation is refused (`other-source`) and the kept
  list stays. `operator tasks clear` forgets the list and its source, so the next publisher becomes
  the source.
- **Refused lists** leave the kept one as it was and are recorded as the last attempt: a failed
  run (`run-failed`), a list breaking a rule above (`invalid`, `duplicate-id`, `too-many`,
  `too-large`), or `other-source`. The rest of the result - waits, next operations, ended
  subjects - is applied as before; a bad list never fails the run. A refused list never makes its
  operation the source: before any list was kept, the snapshot reads `source: null`, `at: null`.
  A failed run of any other operation changes nothing.
- **A complete list** replaces the kept one.
- **A partial list** (`tasksComplete: false`) updates the tasks it names and keeps the other kept
  tasks, each with its old `seenAt`; the snapshot reads `complete: false` until a complete list
  arrives. A partial list that would keep more than 1000 tasks or 1 MiB is refused (`too-many`,
  `too-large`).
- **A run of the source operation that publishes nothing** changes nothing.

## Reading: `operator tasks`

```
operator tasks [--manifest <path>] [--json] [--limit <n>] [--phase <phase>,...]
operator tasks --all [--json]
operator task <projectId> <id> [--json]
operator tasks clear [--manifest <path>]
```

`--all` reads every project with a service on this host, as `operator status --all` does.
`--limit` caps the tasks returned (default 200, at most 1000); `truncated` says when it cut.
Phases `done` and `cancelled` come last.

### List (`operator tasks --json`)

```json
{
  "schema": 1,
  "at": "2026-12-20T10:05:00.000Z",
  "project": { "id": "p3f1c0a9e2b7d4c51", "name": "demo" },
  "replica": { "host": "vm1", "version": "0.23.0" },
  "snapshot": {
    "at": "2026-12-20T10:00:00.000Z",
    "complete": true,
    "error": null,
    "source": { "workflow": "tasks", "operation": "discover" },
    "attempt": { "at": "2026-12-20T10:00:00.000Z", "ok": true, "error": null, "detail": null },
    "notRunning": null
  },
  "truncated": false,
  "tasks": [
    {
      "id": "item-42",
      "title": "Export orders as CSV",
      "phase": "in_progress",
      "stage": "implementing",
      "outcome": null,
      "needsOwner": false,
      "why": "picked from the ready column",
      "next": "open a pull request",
      "updatedAt": "2026-12-20T10:00:00.000Z",
      "seenAt": "2026-12-20T10:00:00.000Z",
      "links": [{ "name": "issue", "ref": "https://example.test/issues/42" }],
      "subjects": [
        {
          "workflow": "tasks",
          "subject": "item-42",
          "runtime": {
            "jobs": [{ "operation": "work", "state": "running", "since": "2026-12-20T09:40:00.000Z", "host": "vm1", "member": "w1" }],
            "waits": [{ "resume": "review", "since": "2026-12-20T09:00:00.000Z", "expiresAt": null }],
            "slot": { "pool": "slot", "member": "w1", "host": "vm1", "held": true },
            "terminal": { "kind": "hc", "address": "t1p", "host": "vm1" },
            "cooldown": null
          }
        }
      ]
    }
  ]
}
```

- `project.id` is the same on every replica that shares the project's state and differs for
  anything else: `p` + 16 hex characters of SHA-256 over the state provider and its address
  (Ainoflow: base URL without a trailing slash, and namespace; file: host, directory and namespace).
  `project.name` is the manifest's.
- `replica` is the host and runtime version that answered. Two replicas of one project return the
  same `project.id` and `snapshot`; Herdr shows a task once by `project.id` + `id` and merges the
  runtime facts, each of which names its host.
- `snapshot` is `null` before anything was published. `snapshot.at` and `snapshot.complete` are
  those of the list shown: when it was last published, and whether it was complete (`null` and
  `false` while only refused lists arrived); its age is `at` minus `snapshot.at`. `error` is
  `body-missing` when the current list cannot be read (above), else `null`.
  `attempt` is the last publication made or refused, `error` one of the codes above or `null`, and
  `detail` a short scrubbed sentence on what was wrong (which field of which task, by its position;
  for `duplicate-id` only how many ids repeat, never the ids), or `null`. `notRunning` says why the
  source is not running now, when the runtime knows: `paused`, `base-not-checked-out`, or
  `host-stale` (no live daemon on the host that would run it).
- `seenAt` is when the task was last in a published list.
- `runtime` holds only the runtime's own records whose workflow and subject equal one of the
  task's `subjects`: queued and running jobs (`jobs`, at most 10), open waits (`waits`, at most
  10), the workspace member holding the subject (`slot`), the terminal of its running or kept run
  (`terminal`), and the provider cooldown that holds its next run (`cooldown`). Never job input,
  commands, session ids, wait questions or terminal content.
  - `jobs[].since` is when a running job started or a queued one joined the queue; `host` is the
    host running it (`null` while queued), `member` its workspace member or `null`.
  - `slot` is the member a running job of the pair holds, else a member pinned for the subject (an
    open wait, a pinned queued job, a kept tab, a `hold: subject` hold) in a pool the workflow's
    operations use, whose record names the same workflow - the wait's, the job's, the tab's, or for
    a hold the run that started it. A hold whose starting run is no longer retained names no
    workflow any more, so it is matched on pool and subject only; `held` says the member stays with the subject between runs.
  - `terminal.kind` is the manifest's `terminal` (`hc` or `herdr`), `address` the terminal (hc) or
    pane (herdr) to open.

### Detail (`operator task <projectId> <id> --json`)

The same header, and `task`: the card as in the list plus `description`. The project is looked
for in the manifest the command would read (`--manifest`, `$OPERATOR_MANIFEST` or
`./operator.yaml`) and in every project with a service on this host. A project id no such project
has, or an id not in the list, exits 1 with `{"error": "..."}` (on stderr without `--json`).

## Terminal labels (`terminal: hc`)

Every terminal the runtime starts for a job carries, besides `operator.project`,
`operator.workspace` and `operator.title`:

| Label | Value |
|---|---|
| `operator.projectId` | `project.id` above |
| `operator.workflow` | the job's workflow |
| `operator.subject` | the job's subject |

A root session carries `operator.projectId` only. An empty subject is left out. When a kept
per-subject terminal moves to the subject of a question its run asked, its `operator.subject` label
moves with it.
