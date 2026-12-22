# Operator + Tasks for Herdr Desktop

Operator runs a project's work - its agents and scripts - on one or more hosts, each run in a
terminal a person can watch and steer (see the [README](../README.md) and its
[fast start](../README.md#fast-start)). This optional extension puts that work in front of the person
at the workstation running Herdr Desktop:

- **Operator** opens a panel over the window with every project the workstation can reach: its machines, slots
  and what runs in them, questions that wait for an answer, failures, queued jobs and provider delays.
- **Tasks** opens the task board: every task a project publishes, in columns from backlog to done,
  with the runs, waits, slot and terminal of each. Selecting a card shows its details, links, and
  the related Herdr session when one is live.

Both buttons sit at the start of the tab row, before the tabs, and both views stay in the command
palette as **Operator status** and **Operator tasks**. They only read: they never start work or
change a tracker.

## Two places, two installs

| Where | What | How |
|---|---|---|
| **Host** - the machine where a project's work runs | Operator itself, one user service per project | the [fast start](../README.md#fast-start) |
| **Workstation** - the computer running Herdr Desktop | this extension: three mods - the two views and the buttons | the commands below |

The workstation needs no project checkout, credentials or service. The views reach hosts through the
machines Herdr Desktop already has (Settings > Machines), as the users those connections log in as.
Connect only accounts you trust.

## Install on the workstation

Use Herdr Desktop 0.1.21 with its `herdr-app` command on PATH, Node.js 24+ and npm. Run, as your
Desktop user, from a folder outside any project:

```sh
npx @ainova-systems/operator@latest herdr install
npx @ainova-systems/operator@latest herdr status
```

Install copies three mods (`mods/operator-panel`, `mods/task-board`, and `mods/operator-buttons` for
the buttons) and then docks the buttons block, a node of its own, at the start of the tab row of the
layout your window shows:

- **Herdr's `main` layout** is read-only, so install makes a personal copy of it, **Herdr + Operator**
  (`layouts/operator-main.json`), with the buttons block added, carries your Look choices for `main`
  (pane gaps, sidebar button, ...) over to it and shows it. Nothing else in the window changes.
- **A layout of your own** gets only the buttons block, in a row of its own around the tab row. The
  tab row keeps its mod and content; its size moves to that row while the buttons are placed and comes
  back on uninstall. Every other node stays exactly as it was.

Install changes nothing in the layout, and prints the exact step instead, when:

- the window shows Herdr's Terminals or Herdr 98 layout, which have no tab row for the buttons: switch to
  `main` (Settings > Look) and run install again, or add the block to your own layout (below);
- your layout has no tab row, more than one, or a file in a form Herdr does not write, where an edit
  could move other parts of it;
- the window cannot be asked which layout it shows (Herdr running but not answering): the files are
  placed, and the next install or update shows them.

The buttons sit before the tabs rather than after Changes because the right end of the tab row, with
Files, Changes and the window buttons on Windows and Linux, is drawn by Herdr's own tab row, which
the installer never copies or edits.

## Check what a host reports

The views show what these read-only commands print on each connected account. Run them there to see
what the views see:

```sh
operator status --all --json
operator tasks --all --json
```

The Operator panel needs Operator 0.19+ on that account, the task board 0.23+. Each account needs
`operator` on its PATH and its projects registered as Operator user services
(`operator service install`).

## Why the board can be empty

- **No published task list.** A project shows tasks only when its discovery publishes them
  ([tasks.md](tasks.md)); a board cannot infer a backlog nobody published. Until it does,
  `operator tasks` on the host names `no source yet` and the board marks the project *No snapshot yet*.
- **Wrong account.** The views read the accounts Herdr Desktop connects as. A project whose service
  runs under another user is not there: connect that user's machine, or register the service under
  the connected user.
- **Service not registered.** `--all` reads only projects with an `operator@<project>` service set up
  for that user; with none, `operator tasks --all` prints `no operator service is set up for this user`.
  A project started by hand from a checkout does not appear.

The panel and the board name each unreachable account, a project that failed to report, and a stale,
partial or conflicting report, instead of showing an empty list.

## Daily use

- **Operator** toggles its panel over the window; Esc or Close shuts it. The panel follows
  the active terminal when it belongs to a project's run, and lists questions and failures first.
- **Tasks** toggles the board over the window. Search filters the cards; selecting one fetches its
  details. *Related session* opens the run's terminal when it is live.
- Both refresh about every 30 seconds while visible, and on Refresh.
- A task may link to GitHub, Bitbucket or Asana. Follow only links you trust.

## Update, status, rollback and uninstall

```sh
npx @ainova-systems/operator@latest herdr update
npx @ainova-systems/operator@latest herdr status
npx @ainova-systems/operator@latest herdr uninstall
```

Update also repairs an install that has no buttons, such as one made with 0.25.0 (palette entries
only). A repeat run with nothing to change changes nothing. `status` reads the files and says whether
the buttons are placed and shown.

Install and update also retire the layout an earlier version (0.26.0) placed - `layouts/herdr-extensions.json`,
`mods/herdr-extensions-tabs/` and `.herdr-extensions-layout.json` - when those files are exactly as
that version wrote them, and then place only these buttons. Files changed by hand are kept and named
in the output.

Record the installed version from `status` before updating. To roll back, run
`npx @ainova-systems/operator@<version> herdr update` with that exact version; a version before 0.26.0
has no buttons, so uninstall first (below) to take them away.

## Uninstall

```sh
npx @ainova-systems/operator@latest herdr uninstall
```

Uninstall takes the buttons block out first, so the window never shows a layout naming a missing mod,
then deletes the three mods and the receipts `.operator-herdr.json` and `.operator-herdr-layout.json`.
It works with the Herdr window open or closed, and after an install by any earlier version, including
the layout of 0.26.0. `remove`, the earlier name of this action, still works.

- **Herdr + Operator**, the copy install made, is deleted and Herdr's `main` layout is shown again,
  unless another mod's block was added to it since: then the copy stays without the buttons and the
  output says so; a later uninstall deletes it once nothing else is left in it.
- **A layout of your own** gets back exactly the file it had before install. If another mod's block
  was put into the row around the tab row meanwhile, that row stays with the block in it; the next
  install puts the buttons back into it.
- If the window cannot be switched back safely, uninstall changes nothing and says what to do.

Kept on purpose, because none of it belongs to this extension: your Herdr settings in `settings.json`
(your Look choices, theme and the rest; only the entry install added for **Herdr + Operator** goes with
that layout), `shared.json` (only the shown layout changes when `main` is shown again),
`operator-links.json`, files of your own in the mod folders, and every
layout and mod this extension did not install. Repeating uninstall prints `not installed, nothing to
uninstall` and changes nothing.

### How install keeps your files safe

Install and update validate each mod with `herdr-app check` in an isolated profile, then publish only
JavaScript and `mod.json` into the three mod folders, recording their hashes in `.operator-herdr.json`.
Where the buttons were placed is recorded in `.operator-herdr-layout.json`. A file changed by hand,
an unowned or incomplete copy, or a redirected path stops the operation. A complete, byte-identical
copy of any of the mods can be adopted by install or update; uninstall never adopts files. Uninstall also
deletes the editor files Herdr adds to a mod folder when nothing else is left in it; a folder holding
your own files stays.

If the layout step fails, the mod change is undone with it. Use a local filesystem supporting hard
links within the profile and avoid concurrent edits. An interrupted process may leave
`.operator-herdr-stage` in the profile, and further operations stop.
Confirm no installer is running, back up the profile, restore the original files from the staged
`backup` tree, move the staging folder aside and run `status` again.

The installer uses `HERDR_APP_HOME` when set, otherwise `~/.config/herdr-app`. Use the same profile
for Desktop and every invocation.

## Add the views to your own layout

Install docks the buttons in your own layout by itself when it can. By hand, add a block
`{ "id": "operator-buttons", "type": "block", "size": { "px": 190 }, "content": { "mod": "operator-buttons" } }`
where you want the buttons. A custom layout can also dock `operator-panel` under a visible `panel`
whose `panel-body` stack has a child with id `operator-panel` active; docked that way, the panel polls
only while that child shows. To receive wait
counts, set the view's `props.badgeTarget` to a command prefix such as `tab-status`; the receiving
mod handles commands such as `tab-status.waits-3`. Open the board with the command `mod.open`
`{ "name": "task-board" }`. Remove such references yourself if you stop using the views.

## Details

- **Operator status** (`operator-panel`) shows slots, waits, failures and provider delays. Optional
  Linux memory readings use `/proc`. Workspace lookup and the manual Intelligence sync check need
  compatible npm CLI installations, Node and standard Linux tools; the sync check runs only on
  request with `sync --check`.
- **Operator tasks** (`task-board`) requests up to 1,000 tasks per project and fetches details on
  selection. Missing, stale or conflicting reports can limit navigation. Opening a session requires a
  matching live Herdr Core terminal. The board requires nonblank task IDs, workflows and subjects
  without bidirectional formatting controls; one card outside that subset makes the whole project
  unavailable in the board, so use the CLI in that case. Cards without runtime associations can omit
  the subjects list.
- For optional legacy queue and question links, Desktop reads `operator-links.json` in the profile
  when you expand a section. Each binding names a connected account, an absolute project folder on
  that account and a matching GitHub origin. Use only trusted bindings. For example, this maps an
  input field to a pull request when its number matches the subject:

```json
[
  {
    "project": "demo", "source": "worker", "cwd": "/work/demo", "repository": "example/demo",
    "refs": [{ "field": "pr", "prefix": "pr-", "type": "pull" }]
  }
]
```

  The lookup reads the remote origin, waits or queued jobs and tabs on that account. The installer
  never edits this file.
