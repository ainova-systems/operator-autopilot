`operator init` has just set up this repository with a starter, and this is your first task as the
root session of project {{project}}: make the Operator workflow fit this repository, with the person.

What init wrote (only what did not exist):

- `operator.yaml` - the root sessions on the host the runtime runs on (no machine's name is written
  into it), one pool of slots (worktrees of this checkout the runtime creates when needed), and a `tasks` workflow: discovery every 5 minutes and a
  `work` operation that does one task in a slot and opens a change for it;
- `operator/discover.mjs` - the starter discovery: every Markdown file in `tasks/` is a task;
- `operator/root.md` - this project's instructions for the root sessions, still to be written.

## Concepts

The kinds and every key are in the Operator repository's docs/manifest.md > Operations; in short:

- **Root sessions and slots.** You and the monitor are the root sessions, on the project's main
  checkout. Slots are worktrees of it where the runtime places runs, one task at a time.
- **Kinds.** `script` runs a shell command. `agent` runs an agent CLI that answers once and exits
  (`claude -p`, `codex exec`): nobody can talk to it, so it suits unattended runs such as
  background checks. `interactive` is a normal Claude session in a tab that the person can question
  and redirect while it works. Work placed in a tab that the person should see and steer is
  `interactive`; `agent` is for runs nobody attends.
- **Placement.** `placement: herdr` opens a tab in the terminal the manifest names (`terminal`:
  Herdr Core or herdr); `headless` runs without one.
- **`tabs: per-subject`** keeps one session per subject - a pull request, a task - across its
  phases, so each later run continues the conversation the person already had with it.
- **The result file** is the only proof that a run ended: the runtime collects it, never the screen.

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
