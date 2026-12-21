# Operator + Tasks for Herdr Desktop

Install this optional extension **on the workstation running Herdr Desktop**. It adds two
command palette overlays to stock and custom layouts. It needs no project checkout, layout
edits, other extension, service restart or credentials on the workstation.

## Setup

Use Herdr Desktop 0.1.21 with its `herdr-app` command on PATH, Node.js 24+ and npm.
Run these commands from a neutral directory outside a project, as your Desktop user.

```sh
npx @ainova-systems/operator@latest herdr install
npx @ainova-systems/operator@latest herdr status
```

Open **Operator status** or **Operator tasks** in the command palette. Reopen Desktop
if the entries have not refreshed. The installer uses `HERDR_APP_HOME` when set, otherwise
`~/.config/herdr-app`. Use the same profile for Desktop and every invocation.

The views use Desktop's existing machine connections. Include only accounts you trust.
Opening a view runs read commands on reachable accounts as their connected users. No host
software is installed. Each account needs `operator` on its PATH and projects registered
as Operator user services. Try `operator status --all --json` and `operator tasks --all --json`
on that account to reproduce its reports.

- **Operator status** (`operator-panel`) shows slots, waits, failures and provider delays.
  Status requires Operator 0.19+ on the reporting account. Focus follows the active terminal
  when it can be matched. Optional Linux memory readings use `/proc`. Workspace lookup
  and the manual Intelligence sync check need compatible npm CLI installations, Node
  and standard Linux tools. The sync check runs only on request with `sync --check`.
- **Operator tasks** (`task-board`) needs Operator 0.23+ and [published task snapshots](tasks.md).
  It requests up to 1,000 tasks per project, supports search and fetches details on selection.
  It cannot infer an unpublished backlog. Missing, stale or conflicting reports can limit
  navigation. Opening a session requires a matching live Herdr Core terminal.
  The board requires nonblank task IDs, workflows and subjects without bidirectional
  formatting controls. The CLI accepts some keys outside this subset, including an empty
  subject. One such card makes the whole project unavailable in the board. Use the CLI
  in that case. Cards without runtime associations can omit the subjects list.

The views poll about every 30 seconds while visible. They do not update a tracker or start
work. A task may include a link to GitHub, Bitbucket or Asana. Follow only trusted links.

## Update, rollback and removal

```sh
npx @ainova-systems/operator@latest herdr update
npx @ainova-systems/operator@latest herdr status
npx @ainova-systems/operator@latest herdr remove
```

Record the installed version from `status` before updating. For rollback, substitute that
exact published version for `<version>` in
`npx @ainova-systems/operator@<version> herdr update`. The chosen package must contain
the extension and understand its receipt. This changes only the workstation views.

Install and update select the bundled version. Both validate changed installations with
`herdr-app check` for each staged mod in an isolated profile. Only JavaScript and
`mod.json` go into `mods/operator-panel` and `mods/task-board`. The installer records
their hashes and version in `.operator-herdr.json`. Repeat runs with the same files are
harmless. Status reads the receipt and files without starting Desktop.

A complete, byte-identical copy of either mod can be adopted by install or update.
After adoption removal deletes its managed files. Removal never adopts files. A conflict,
incomplete copy, modified or missing managed file, or redirected mod path stops the
operation. Save local edits elsewhere and restore the original files before retrying.
Extra settings and editor files stay in place, so a mod directory may remain after removal.

Use a local filesystem supporting hard links within the profile. Avoid concurrent edits.
A failed file replacement rolls back changes to both mods. An interrupted process or a
failed rollback may leave `.operator-herdr-stage` in the profile. Further operations stop.
Confirm no installer is running, back up the profile, inspect the staged `backup` tree
for original files and the receipt, and restore the matching set before moving the staging
directory aside and checking status again.

## Optional integration

A custom layout can dock `operator-panel` under a visible `panel` whose `panel-body`
has `operator-panel` active. To receive wait counts, set the view's `props.badgeTarget`
to a command prefix such as `tab-status`. The receiving mod handles commands such as
`tab-status.waits-3`. Omit the property for no badge. Overlays never send badge commands.

For optional legacy queue and question links, Desktop reads `operator-links.json` in the
profile when you expand a section. Each binding names a connected account, an absolute
project folder on that account and a matching GitHub origin. Use only trusted bindings.
For example, this maps an input field to a pull request when its number matches the subject.

```json
[
  {
    "project": "demo", "source": "worker", "cwd": "/work/demo", "repository": "example/demo",
    "refs": [{ "field": "pr", "prefix": "pr-", "type": "pull" }]
  }
]
```

The optional lookup reads the remote origin, waits or queued jobs and tabs on that account.
The installer never edits this file or any layout. Remove custom dock references separately
if you stop using the views.
