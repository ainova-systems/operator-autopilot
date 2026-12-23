# Operator - Project Status & Task Board

Two buttons at the right end of Herdr's tab row, beside Files and Changes. **Operator** opens a side panel with every
project [Operator](https://github.com/ainova-systems/operator-autopilot) runs on the machines this
window connects to: their machines, slots, running jobs, questions waiting for an answer, failures and
provider delays; the button shows how many questions wait in a small badge. **Tasks** opens a board of each project's published tasks, from backlog to done, with
the runs, waits and live session of every card.

![Operator - Project Status & Task Board](preview.png)

## Ask your agent

> Install the Herdr mod "Operator - Project Status & Task Board" from
> https://github.com/ainova-systems/operator-autopilot/tree/master/herdr. Read its RECIPE.md first. Use
> the installer it names (`npx @ainova-systems/operator@latest herdr install`, with `herdr-app` on
> PATH), not a hand copy. Then run `herdr-app status` and `herdr-app shot`, look at the picture,
> and confirm the **Operator** and **Tasks** buttons are visible at the right end of the tab row and open the
> side panel and the board. If the installer printed a manual step instead, show it to me.

## What you see

- **Tab row:** `Operator` (server icon) and `Tasks` (check-circle icon) at the right end, in this order,
  in the same 28px, 12.5px-text buttons as Files and Changes: right before Files and Changes when they
  are shown, right before the window buttons when they are not. After the Operator label, a small
  rounded badge in the theme's accent colors shows how many questions wait for an answer; none at 0 or
  when the reports are stale or unknown. A narrower row drops the badge first, then shows icons with a
  tooltip and a dot on the Operator icon for the count, and hides them a step before Files and Changes,
  so the tabs keep their room.
- **Operator panel:** in Herdr's side panel, where Files and Changes open (an overlay of 490px x 88% when
  opened from the palette). A header with the title,
  the time of the last update, Refresh and Close; then one block per project: machines with their
  state and memory, slots and the job in each, questions waiting for an answer, failures of the last
  day, queued jobs and provider cooldowns.
- **Tasks board:** an overlay of 94% x 88% of the window. A header with search and Refresh, one
  column per phase - Backlog, Ready, In progress, Review, Done, Cancelled - and a detail pane for the
  selected card: title, stage, why it waits, what comes next, links, subjects with their runs, waits,
  slot and terminal, and *Open session* when that terminal is live.

## How it behaves

- **Operator** toggles its side panel, as Files and Changes do, also when Herdr shows neither of them;
  **Tasks** toggles the board over the window, and Esc or Close shuts it. Both are also in the command palette as
  *Operator status* and *Operator tasks*.
- Both read every connected machine with `operator status --all --json` and
  `operator tasks --all --json` (details: `operator task --json`), about every 30 seconds while
  visible and on Refresh. They never start work or change anything on a host.
- The count on the Operator button comes from a copy of the panel in a block beside the tab row that
  takes no room. It reads the same status once a minute while the window shows and the panel is closed,
  and sends the number to the tab row as a command to that row's mod. Nothing goes into Herdr's
  settings, and no question text leaves the panel.
- Agent status shows as the panel reads it: `working` jobs in their slot, `blocked` ones and open
  questions first, failures in the failure color. A card carrying `needsOwner` is marked.
- An unreachable machine, a project that failed to report and a stale, partial or conflicting report
  are named rather than shown as an empty list.

## Built from

- `mods/operator-panel/` and `mods/task-board/`: `mod.json` with `place: "none"`, an overlay size and
  a `palette` entry running `mod.open`; `main.js` a gpui-kit `View`. They use `exec` (on each machine
  from `machines()`), `spaces()`, `panes()`, `terminals()`, `agents()`, `layout()`, `run`,
  `closeOverlay` and `theme()`.
- The buttons: Herdr draws the right end of the tab row inside its tab row mod (`sheet-tabs`), so they
  are lines in a copy of it. At install time the installer copies your installed `sheet-tabs` to
  `mods/operator-sheet-tabs`, points the copy's hidden-tabs popup at the copy, and inserts its marked
  lines right before `.when(panelIcons && enabled.includes("files")`: Operator through the row's own
  `panelButton("operator-panel", ...)`, Tasks as a button of the same style running `mod.open`
  `{ "name": "task-board" }`, both under `panelIcons`, labelled under `panelLabels`, and one marked line
  at the start of the file importing `nextCommand`, which takes the count. It adds a block
  `operator-panel` to the layout's `panel-body` stack and a block `operator-waits` that takes no room right after
  the tab row, both with `props.badgeTarget` naming the tab row's mod. On Herdr's `main` it does that in a personal copy,
  *Herdr + Operator* (`layouts/operator-main.json`, `cloned_from: main`); on a personal layout it points
  the tab row node at the copy, or inserts the lines into another copy of the tab row that layout already
  uses. Every change is recorded, and uninstall undoes exactly that.
- No Herdr source and no `layouts/` folder ship: both copies are made on your machine from your Herdr.

## Uninstall

`npx @ainova-systems/operator@latest herdr uninstall` takes the buttons, the side panel node, the count block and the tab row
copy out, deletes the two mods and the receipts, and shows `main` again when *Herdr + Operator* holds
nothing but its copy of `main` (otherwise it stays, working, without the buttons until a later uninstall). Herdr settings, your own
layouts and every mod it did not install stay. A repeat changes nothing.

## Watch out

- Each machine needs `operator` on its PATH and its projects registered as Operator user services
  (Operator 0.19+ for the panel, 0.23+ for the board). A board is empty until a project publishes its
  tasks.
- *Herdr + Operator* and the tab row copy are copies: Herdr's later changes to `main` do not reach the
  layout. `herdr status` says when the installed tab row is newer than the copy; `herdr update` brings
  the copy up to it. To start from a new `main`, uninstall and install again.
- The installer never changes Herdr's own files or the Files and Changes setting (`workspace.panels`),
  and does not depend on either.
- A layout file is edited only when it is in the two-space JSON form Herdr writes, with exactly one tab
  row and a side panel, and a tab row only when its Files line is there exactly once; otherwise the
  installer prints a manual step and changes nothing.
- Docked by hand as a `panel-body` child, the panel polls only while that child shows, so its id
  must be `operator-panel`.

## Done when

- `herdr-app status` lists `"layout": "operator-main"` and no errors.
- A `herdr-app shot` shows Operator and Tasks at the right end of the tab row, right before Files and
  Changes, with a badge after Operator while a question waits; clicking Operator opens its side panel
  and Tasks opens the board.
- `npx @ainova-systems/operator@latest herdr status` reports the buttons as shown.
- `npx @ainova-systems/operator@latest herdr uninstall` takes the buttons away and shows `main` again;
  a second run prints `not installed, nothing to uninstall`.
