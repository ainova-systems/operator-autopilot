# Notes

A note is a person's comment about a task - written in the tracker, in a chat, or at the command line -
that the runtime hands to the run working on that task. Without notes, a comment written while a run
works reaches that run only when it ends and the next discovery reads it, and a comment written and
answered elsewhere in the meantime can be lost. With notes, the comment reaches the run as soon as it
can: typed into a live session a person could also type into, or handed in the input of the subject's
next run.

The runtime never reads a tracker. A project's discovery reads the comments and returns them as notes,
or a person runs `operator note`; the runtime stores each note once and decides only how to deliver
it.

## Returning notes: the result field

Any operation may add `notes` to its result file ([contract 1](../README.md#how-it-works)); normally the
discovery does, on every cycle, for the comments it finds:

```json
{
  "status": "done",
  "next": [{ "operation": "work", "subject": "item-42", "key": "item-42" }],
  "notes": [
    { "id": "comment-1187", "workflow": "tasks", "subject": "item-42", "text": "Keep the old export button until the release." }
  ]
}
```

| Field | Type | Limit | Meaning |
|---|---|---|---|
| `id` | string | 1-200 chars, no control characters | The note's own id, such as the comment's id in the tracker. The same `workflow`, `subject` and `id` is one note, however many results carry it. |
| `workflow` | string | a workflow of the manifest | The workflow of the subject the note is about. |
| `subject` | string | | The subject whose run reads the note, exactly as its jobs carry it. |
| `text` | string | 1-2000 chars, not only whitespace | What the person wrote. |

At most 100 notes per result; the ones after the first 100 are dropped. A note that breaks a rule is
dropped on its own, and the job's history records why (`notes dropped`, with each note's place and the
rule - never its text). An invalid note never fails the run: its `next`, `wait`, `endSubjects` and the
rest of the result apply as they would without it. A runtime older than notes ignores the field.

Because a note's id is its dedupe key, a discovery returns the same comments every cycle without
harm: the first result stores a note, every later one finds it known. A note stays one note across
daemon restarts and for as long as its subject lives, however long that is ([State](#state) says how
long its record is kept). To say something new, send a new id; an edited comment with the same id is
not read again.

## Who may get a note

A note is stored only for a subject the runtime knows: one a retained job, an open wait or a kept
per-subject tab of that workflow names, or one the same result's `next` starts. A note for any other
subject is dropped as `unknown subject`. A note for a subject a result ended with `endSubjects`, with
nothing naming it since, is dropped as `its subject ended`, and a result that ends a subject drops
that subject's pending notes too (unless the same result's `next` starts it again).

A pending note is never kept forever: one that no run took within 7 days is dropped.

Each dropped note - unknown subject, ended subject or expired - raises one notice in the root inbox
(and the terminal's notification) and one WARN log line, each naming the note's id, workflow, subject
and reason, never its text.

## How a note is delivered

The daemon looks at the pending notes on every poll, per subject, oldest first:

1. **A live interactive run of the subject** (`kind: interactive`, running in a terminal): at most 10
   notes a poll, oldest first, the rest waiting for the next poll; each note is typed into its session
   as one line, `[operator note <id>] <text>`, with every run of whitespace
   in the text made one space. It is typed when the pane reports `working`, `idle` or `done` -
   Claude Code takes input while it works and reads it at its next step - and never while the pane
   reports `blocked`, `unknown` or gives no answer: the note waits for a later poll. A session that has
   already written its result leaves its notes to the subject's next run.
2. **No live interactive run:** the note waits for the subject's next run of that workflow, whatever
   its operation, and is handed in that run's input file as `notes`, oldest first, at most 100:

   ```json
   "notes": [{ "id": "comment-1187", "text": "Keep the old export button until the release.", "createdAt": "2026-12-20T10:00:00.000Z" }]
   ```

   The note is marked delivered once the run started. A retry of the same job gets the same notes
   again.
3. **A subject that waits:** with `workflows.<name>.notes.start` set
   ([manifest](manifest.md#workflows)), a subject with an open wait and no queued or running job gets
   that operation started once for its pending notes, in the subject's slot - the member its wait
   names, else the one that holds the subject - with the notes in its input and `trigger.kind` `note`.
   The start is keyed by the oldest pending note's id, so the same notes never start it twice. The wait
   stays open: the operation reads the notes and decides what to do, such as asking again or ending
   its turn. Without the setting nothing starts, and the note waits for the run the answer resumes.

Every note stored, typed, handed in an input or that started a run has an INFO log line with its id,
workflow, subject and job; the text is never logged.

## Command line

```bash
operator note <workflow> --subject item-42 --id comment-1187 --text "Keep the old export button."
operator note <workflow> --subject item-42 --id comment-1188 --text-file note.md   # or --text-file - for stdin
```

`operator note` stores one note exactly as a result's note is stored and prints whether it is new or
already known; `--json` prints `{ outcome, id, workflow, subject, state, reason, deliveries }`. A note
that breaks a rule is a usage error (exit 2); a new note dropped for its subject exits 3.

`operator job <id>` lists the notes delivered to that job as `notes`: `{ id, how, at }`, where `how` is
`typed`, `input` or `started` - never the text. `operator status --json` carries `notes.pending` and the
newest dropped notes ([status.md](status.md)).

## State

Notes live in the reserved state collection `notes`, one record per note under a key derived from its
workflow, subject and id, written create-only: `id`, `workflow`, `subject`, `text`, `createdAt`,
`state` (`pending`, `delivered` or `dropped`), `deliveries` (`{ how, job, at }`), `reason`,
`lastSeen` and `endedAt`. `operator state` reads the collection and never writes it.

A delivered or dropped note becomes a **tombstone**: the same record under the same key, keeping its
id, state, deliveries and reason, without its text. A note typed into a session or dropped is a
tombstone at once; one handed in a run's input keeps its text until that job ends without a retry
left, so a retry reads it again. The record is kept by one rule:

- A pending note expires 7 days after it arrived (dropped, with its notice) - see above.
- A tombstone expires 180 days after the later of its last change and `lastSeen`, the last time a
  result or `operator note` returned its id. A known id returned again refreshes `lastSeen` at most
  once a day, so a note a discovery returns at least once in 180 days - every cycle, normally - is
  never stored again and never delivered twice while its subject lives.
- Once a result ends the subject (`endSubjects`), each of its notes records `endedAt` and expires
  `runtime.retention.done` after that end, whatever its state; a subject started again takes its
  tombstones back to the 180-day rule the next time their ids return.

So the collection holds at most the notes of live subjects returned within 180 days, plus those of
subjects ended within the retention. An id returned again after its tombstone expired is a new note.

## What a note is not

- Not an answer. A note never resolves, ends or changes a wait and answers no question; a question
  is answered with `operator trigger`, as before.
- Not a trigger. A note starts nothing except the one operation `notes.start` names, for a subject
  that waits.
- Not a decision. The runtime never reads a note's text; the run that gets it decides what it means.
- Not a tracker. The runtime does not fetch comments, mark them read or write back; the project's
  discovery and skills do.
