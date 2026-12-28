`operator init` has just set up this repository with a starter, and this is your first task as the
root session of project {{project}}: make the Operator workflow fit this repository, with the person.

What init wrote (only what did not exist):

- `operator.yaml` - the root sessions on the host the runtime runs on (no machine's name is written
  into it), one pool of slots (worktrees of this checkout the runtime creates when needed, each with its tabs in a terminal space named after its folder), and a `tasks` workflow: discovery every 5 minutes and a
  `work` operation that does one task in a slot and opens a change for it;
- `operator/discover.mjs` - the starter discovery: every Markdown file in `tasks/` is a task;
- `operator/root.md` - this project's instructions for the root sessions, still to be written.

## Optional workstation views

If the person uses Herdr Desktop 0.1.21, offer Operator + Tasks on their workstation.
With Node.js 24+ and `herdr-app` on PATH, `npx @ainova-systems/operator@latest herdr install`
adds **Operator** and **Tasks** buttons at the right end of the tab row, beside Files and Changes (a
personal copy of Herdr's main layout, or the person's own layout), with Operator in the side panel, and
palette entries;
`npx @ainova-systems/operator@latest herdr uninstall` takes them away again.
Leave installation to the workstation. The project runs unchanged without these views.
The task board needs discovery to publish tasks. See the Desktop guide in `docs/herdr-desktop.md`
in the Operator repository for setup, limits and uninstall.

## How work is meant to run

Read this before choosing any setting: the settings below only make sense against it.

- **A task owns a slot and a conversation for its whole life.** A slot is where one task's work
  lives - its branch, its build, its environment - from its first phase to its end, and with
  `tabs: per-subject` its tab keeps one Claude session per phase that every later run continues.
  The person can open that tab at any time - during review, days later - and ask the agent that
  wrote the code why it did what it did. That is why the runtime places runs in terminals at all.
- **Without it, history is lost.** With a tab per run (the default) and slots handed to the next
  job, every run starts a new session that knows only what was written down - the branch, the plan,
  the card, the pull request. Its reasoning, the options it dropped and what the person told it in
  its tab are gone, and every later round reads the whole task again.
- **Slots are cheap; running agents are not.** A slot nobody runs in costs disk only: its sessions
  have ended. Memory, CPU and the account's usage limits are spent by runs, so the number of runs at
  once is capped with a `limit` pool the operations also name (`pools: { active: { limit: 2,
  slotTtl: <longest operation timeout> } }`, `limit: active` on each operation), never by having
  few slots. Many slots and a small `limit` keep every task's history and the host's load bounded.
- **So the usual setup** is a pool with `hold: subject` and enough slots for every task in progress
  including those waiting on review, `tabs: per-subject` on every operation placed in a tab, a
  `limit` pool for the runs at once, and discovery that ends each task's subject when it is over.
  Choose a run-per-slot setup only when the person decides history does not matter here, and
  record that decision and its cost in `operator/root.md`.

## Concepts

The kinds and every key are in the Operator repository's docs/manifest.md > Operations; in short:

- **Root sessions and slots.** You and the monitor are the root sessions, on the project's main
  checkout; with several hosts, each host's own monitor handles what happens there. Slots are worktrees of it where the runtime places runs, one task at a time.
- **Kinds.** `script` runs a shell command. `agent` runs an agent CLI that answers once and exits
  (`claude -p`, `codex exec`): nobody can talk to it, so it suits unattended runs such as
  background checks. `interactive` is a normal Claude session in a tab that the person can question
  and redirect while it works. Work placed in a tab that the person should see and steer is
  `interactive`; `agent` is for runs nobody attends.
- **Placement.** `placement: herdr` opens a tab in the terminal the manifest names (`terminal`:
  `hc`, Herdr Core, when left out, or `herdr`, whose tabs open in the herdr workspace named after the
  project unless `herdr.workspace` names another); `headless` runs without one. A slot's runs open in
  the space its member's `herdr` names: the starter gives each slot the space of its worktree folder,
  where a terminal the person opens there by hand also shows; `herdr: <project>` on the pool's group
  puts them beside the root instead - a choice to make with the person.
- **State.** `state.provider` is required: `file` keeps the queue, claims and leases on this host,
  `ainoflow` shares them between hosts. The starter names it; a manifest without it fails
  `operator validate` and the daemon does not start.
- **`tabs: per-subject`** keeps one session per subject - a pull request, a task - across its
  phases, so each later run continues the conversation the person already had with it.
- **The result file** is the only proof that a run ended: the runtime collects it, never the screen.
- **Questions to the person.** A run that needs a decision ends with a `needs-input` result that
  carries the question and its `wait`; the answer resumes the work. Required of every skill a run uses:
  interactive Claude runs start without the question dialog and plan mode, so a skill that relies on
  them cannot ask, and a question typed as plain text holds the slot until the idle nudge.
  `runtime.sessionQuestions: true` (optional, default `false`) gives both back, for a project whose
  person watches the tabs; a run then waits in its tab, holding its slot, until someone answers. An
  operation started in plan mode needs it. When questions are answered somewhere other than
  `operator trigger` - a pull request comment, a card - say where in `operator/root.md`: the
  communication session sends the person there.
- **Task list (optional).** Discovery may add `tasks` (the cards: `id`, `title`, `phase` - one of
  `backlog`, `ready`, `in_progress`, `review`, `done`, `cancelled` - and optionally `stage`,
  `needsOwner`, `why`, `next`, `links`, `description`, and the `subjects` - `{workflow, subject}`
  pairs - its runs use) and `tasksComplete` to its result. `tasksComplete` is required with `tasks`:
  `true` when the list is every task, `false` when the read was partial; a list without it is
  refused and the kept list stays. The runtime keeps the last valid list, and `operator tasks` (and
  Herdr's task board) shows each card with the runs, waits, slot and terminal of its subjects;
  `operator task <projectId> <id>` shows one card with its description. Only the first operation
  that publishes is read; a list from another operation is refused, so to move publishing to another
  operation run `operator tasks clear`, which forgets the list and its source. At most 1000 tasks and
  1 MiB; a refused list never fails the run. Without it there is no task board: the person sees runs
  and slots, never which task they belong to. Every field is in the Operator repository's docs/tasks.md.
- **Notes (optional).** Discovery may add `notes` to its result: a person's comments about a task,
  each `{id, workflow, subject, text}` (id up to 200 characters, text up to 2000, at most 100 per
  result), returned every cycle with a stable id such as the comment's own - the same id is stored
  and delivered once for as long as its subject lives, provided discovery returns it at least once
  in 180 days (an id unseen that long is forgotten). The runtime types a note into the subject's live interactive session, else hands it in the
  input of the subject's next run as `notes`; the skills a run uses should read that field.
  `workflows.<name>.notes.start` optionally names an operation a note starts on a subject that waits
  on a question with no run; that run's input has `trigger.kind: note` and the notes in `notes`. A note never answers a question - that is still `operator trigger`.
  `operator note` sends one by hand. Without notes, a comment written while a run works reaches it
  only when the run ends and discovery reads it again, and one written meanwhile can be lost. Every
  rule is in the Operator repository's docs/notes.md.
- **Session events (optional).** For slots the person works in by hand: with `events: session` on a
  member that has `manual: true`, discovery may add `events` to its result - each
  `{id, branch, kind, link, at}`: a stable id, the git branch it happened to, a short lower-case word
  such as `review-comment`, an http(s) link, the ISO time it happened with its zone; at most 100 per
  result - and the runtime types each new one, once, as a line with the kind and, in single quotes, the
  branch and the link into the agent session the person has open in the slot that has the branch checked
  out. An event whose branch or link holds a single quote is dropped, with the reason in the job's
  history: write `%27` for one in a link. With no session open there,
  nothing happens and nothing is kept for later. There is no text field: the session reads the link.
  Required when used: **leave out every event the session itself caused** - its own comments, replies
  and pushes. The runtime cannot tell who caused an event, so such an event is typed back into the
  session that made it, which answers it, which makes the next one: a loop that spends usage until
  someone stops it. Without session events, the person learns of a review comment or a failed check on
  a branch they drive by hand only by looking for it. Every rule is in the Operator repository's
  docs/events.md.
- **Keeping the checkout current (optional).** The daemon reads `operator.yaml` and the scripts from
  this checkout, and a workflow change merged on the forge reaches it only when the checkout is pulled.
  `control: { update: '<command>', every: 5m }` has every daemon run that command - `git pull
  --ff-only`, or the project's own sync script - in this directory on its own host, and restart
  itself when the manifest changed and it could start on it. The command must leave a manifest it
  did not change as it is, byte for byte. Without it, someone pulls and restarts the
  service on each host by hand, and a host whose checkout nobody pulls runs the old workflow.
- **Subjects.** A subject is one piece of work - a task, a pull request. It starts with the first run
  that names it and ends only when a result names it in `endSubjects`: that closes its per-subject
  tabs, ends its waits, frees its slot hold and cancels its queued jobs in hold pools. Required: the
  runtime never learns that work ended any other way (it does not watch the forge), so without it
  tabs of finished work stay open and their slots stay taken.
- **Slots.** A pool's members take queued work, and a member that still holds another subject's
  unfinished work (a wait, a pinned job, a kept tab) is not given to it. Optional, each:
  - `manual: true` on a member: only work that names it runs there; without it, queued work may take it.
  - `events: session` on a manual member: new events of its branch reach the session open there (*Session events* above).
  - `hold: subject` on a pool: a slot stays with the subject of its run until the subject ends, also
    while nothing runs (review, a usage-limit reset); without it, an idle slot goes to the next job.
    With it, ending subjects is what frees slots, and every run's input lists the holds as
    `slotHolds` for discovery to answer from.
  - `slotSubject` in a result: hands the run's held slot to another subject, e.g. from an intake run
    to the work it created; without it, the slot stays with the intake's subject.
  - `operator slot release <pool> <member>`: frees a slot by hand when its work is known to be over.
    Turning `hold: subject` on needs no step of its own: a slot nothing ran in is free, and one whose
    last run's subject has not ended stays with that subject.

## Goal

The repository is run by the runtime with a workflow of its own: tasks reach a slot, are done the
way this team works, and end where the person wants them (a pull or merge request, a direct commit,
a closed card), and the person decides only what is theirs.

## Done when

- `operator/root.md` says, for the root sessions and for whoever reads it next: where tasks are
  tracked and how one is added, what discovery reads and in what order, what a task's run does and
  where it ends, which checks decide, and what the person decided about each;
- discovery reads the place tasks really live - the starter's `tasks/` folder, another folder, the
  forge's issues (GitHub, GitLab, Bitbucket), Jira, a board - and honours the root's directives
  (`operator state list directives`: `hold`, `priority`); it is tested;
- the person chose how tasks hold slots and sessions (*How work is meant to run*): the usual setup, or
  another one with its cost written in `operator/root.md`; the number of slots and the `limit` on
  runs at once fit the host's disk and memory;
- discovery ends every subject whose work is over - merged, closed, cancelled, done, whatever "over"
  means here - by returning it in `endSubjects`, each cycle, from the `slotHolds` in its input and
  the work it still sees; it is tested, and the dry run shows it;
- the operations do the work the way this repository does it: its branching, its checks, its
  review, its preview or QA environments, its existing agent rules and skills (`intelligence`, when
  the repository uses it, keeps shared skills in step);
- every operation placed in a tab is `interactive` unless the person chose otherwise;
- `operator validate --describe` passes, and a dry run (`operator run --dry-run`, stopped once it has
  shown its first passes) lists for the current tasks the operation each would get, and the person
  agrees with every line;
- the service is installed only after the person says go: `operator service install {{project}}`,
  which keeps you running from then on, and the monitor with you.

## How

Learn the repository first: its language and stack, how it builds and tests, its branching and CI,
where work is queued, where the person makes decisions, any rules or skills it already has. Then
settle each open choice with the person, one question at a time - what you found, two to four
options with their cost, your recommendation. Start with the most fundamental: where tasks live.

## Limits

- The starter files are uncommitted in this checkout: adapt them here, then land them through the
  repository's normal change process (a branch and a pull or merge request where its main branch is
  protected) and bring this checkout back to its branch, clean, before the service is installed.
  From then on the workflow changes only in a detached worktree of this checkout.
- Secrets stay out of the repository and the manifest and are never printed; the state key lives in
  the env file the manifest names, readable only by this user.
- A public repository keeps its task queue private: an untracked folder, or a private tracker.
- Never force-push, bypass branch protection, or record a decision as the person's that they did not
  make.
