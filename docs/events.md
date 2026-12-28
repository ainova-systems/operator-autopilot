# Session events

A session event is something new that happened to a git branch - a review comment, a failed check -
that the runtime types as one line into the agent session a person has open in the slot where that
branch is checked out. It is for work a person drives by hand: they learn what happened to their branch
in the session they are working in, without watching for it.

It takes two things: `events: session` on a manual slot, and an operation that returns events. The
runtime never reads a forge or a tracker; the project's discovery does.

```yaml
pools:
  hand:
    workspaces:
      mine: { manual: true, events: session, cwd: ../acme-mine }
```

`events: session` needs `manual: true` and works on a `count` group too
([manifest](manifest.md#pools)). Without it nothing changes: the `events` of a result are not read
while no member has the flag.

## Returning events: the result field

Any operation may add `events` to its result file ([contract 1](../README.md#how-it-works)); normally the
discovery does, on every cycle, for what it finds:

```json
{
  "status": "done",
  "events": [
    { "id": "comment-1187", "branch": "feature/export", "kind": "review-comment", "link": "https://example.com/changes/7#comment-1187", "at": "2026-12-20T10:00:00Z" }
  ]
}
```

| Field | Type | Limit | Meaning |
|---|---|---|---|
| `id` | string | 1-200 chars, no control characters | The event's own stable id. The same `id` is one event in the whole project, however many results carry it. |
| `branch` | string | 1-255 chars, no whitespace, no single quote | The git branch it happened to, exactly as `git branch` names it in the slot. |
| `kind` | string | 1-40 chars | What happened: a short lower-case word with dashes, such as `checks-failed`. |
| `link` | string | at most 2000 chars, no whitespace, no single quote | An `http` or `https` URL where the session reads what happened. Write a single quote in it as `%27`; every other character of a URL, `&` included, is typed as it is. |
| `at` | string | ISO 8601 with its zone (`Z` or `+02:00`), at most an hour ahead | When it happened, the same every time the event is returned. |

At most 100 events per result; the ones after the first 100 are dropped. An event that breaks a rule is
dropped on its own, and the job's history records why (`events dropped`, with each event's place and the
rule). An invalid event never fails the run: the rest of its result applies as it would without it. A
runtime older than events ignores the field.

There is no text field: the session gets the kind, the branch and the link, opens the link and judges
what it reads there. A branch name is still a name somebody chose, and so may be parts of a link.

**Leave out what the session itself caused.** The runtime cannot tell who caused an event. When an agent
answers a review comment or pushes a commit and discovery returns that answer, or that push, as an
event, it is typed into the same session, which reacts to it, which makes the next event: a loop that
spends usage until someone stops it. Discovery must leave out every event the session's own work
caused - for example by the account that acted, or by a mark the session's skills put on what they write.

## How an event is delivered

Each host's daemon looks at an event once for the slots on its own host, on the poll that follows it:

1. **The slot** is the member with `events: session` whose checkout has the event's branch checked out
   now. The branch is read with git and nothing is changed; a detached HEAD matches nothing.
2. **The session** is the first pane the terminal lists that holds an agent and whose directory is inside
   the slot's `cwd` (and not in another member's directory inside it). A plain shell is no session, and
   neither are the runtime's own panes: running jobs, kept and per-subject tabs, the root sessions.
3. **The line** is typed when that session reads `idle` or `done`:

   ```text
   [operator event] review-comment 'feature/export' 'https://example.com/changes/7#comment-1187'
   ```

   The branch and the link are in single quotes, and neither may hold one: if the session closes just
   before the line arrives, the shell left in the pane runs nothing taken from them.

   While it reads `working`, `blocked` or `unknown`, the event waits for that session. If the session
   closes first, or the slot has another branch by the time it is free, the event is over. Several
   events for one session go one a poll, oldest first.

**With no agent session open in the slot, nothing happens.** The event is over: it is not kept for later,
nobody is notified, and no session is started. A session opened afterwards does not get it, although
discovery returns the same event every cycle. An event no slot has checked out is over in the same way.
With several hosts, a host without the branch or without a session leaves the event to the others; it is
over once every host with such a slot has looked.

A terminal or a git that does not answer is not a missing session: the event waits for a later poll.
However it waits, an event is over 24 hours after it was stored.

One id is typed at most once, across polls, daemon restarts and hosts: the event is marked delivered
before it is typed. A daemon that dies between the two, or a terminal that fails while typing, therefore
loses the line rather than typing it twice.

An event whose `at` is more than 24 hours ago when it is first seen is ignored, so turning the flag on
does not replay a branch's history.

Each event typed, waiting or skipped has an INFO log line with its id, kind and branch, and the reason it
was skipped; one lost to a failing terminal has a WARN line.

## Limits

- **A half-written prompt.** Herdr Core (`terminal: hc`) holds a typed line while a person has an unsent
  draft in the terminal, for up to a minute after their last key by default. The runtime sends to
  `terminal: herdr` with `herdr pane run`, which types the text and Enter at once and promises no such
  wait: a line may be joined to what the person was typing and sent with it.
- **What counts as an agent** is what the terminal reports. herdr names the agent it detected in a pane.
  hc knows only a program's own status report, so an agent that reports none is not found there, and
  any other program that reports one is taken for an agent.
- **A session replaced in the same pane** while an event waits for it is noticed only when the terminal
  names sessions, or shows the pane without an agent in between; hc names none.
- **A host whose daemon was down** when an event came looks when it is back, within the 24 hours, and
  finds the session that is open then.
- On-demand slots (`operator slot add`) are never manual, so they get no events.

## State

Events live in the reserved state collection `session-events`, one record per id, written create-only:
the event, `state` (`open`, `delivered` or `ended`), the hosts that `passed` it, the session it is `bound`
to, and the `reason` it ended. A record expires 49 hours after the event's `at`: by then its id is
ignored for its age, so an event returned every cycle is still delivered once. That holds only while
`at` stays the same; an id returned with a new `at` after its record expired is a new event.
`operator state` reads the collection and never writes it.

## Not a note

A [note](notes.md) carries a person's words to the runtime's own run of a subject, and is kept until a run
reads it. An event carries only a link to a session a person opened, and is gone when there is none.
