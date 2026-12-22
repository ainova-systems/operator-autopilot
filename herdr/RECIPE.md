# Operator - Project Status & Task Board

Two buttons at the start of Herdr's tab row. **Operator** opens a panel with every
project [Operator](https://github.com/ainova-systems/operator-autopilot) runs on the machines this
window connects to: their machines, slots, running jobs, questions waiting for an answer, failures and
provider delays. **Tasks** opens a board of each project's published tasks, from backlog to done, with
the runs, waits and live session of every card.

![Operator - Project Status & Task Board](preview.png)

## Ask your agent

> Install the Herdr mod "Operator - Project Status & Task Board" from
> https://github.com/ainova-systems/operator-autopilot/tree/master/herdr. Read its RECIPE.md first. Use
> the installer it names (`npx @ainova-systems/operator@latest herdr install`, with `herdr-app` on
> PATH), not a hand copy. Then run `herdr-app status` and `herdr-app shot`, look at the picture,
> and confirm the **Operator** and **Tasks** buttons are visible at the start of the tab row and open the panel
> and the board. If the installer printed a manual step instead, show it to me.

## What you see

- **Tab row:** `Operator` (server icon) and `Tasks` (check-circle icon) in a 190px block before the
  tabs, in the same 28px, 12.5px-text buttons as Files and Changes, on the tabs' line.
- **Operator panel:** an overlay of 490px x 88% of the window. A header with the title,
  the time of the last update, Refresh and Close; then one block per project: machines with their
  state and memory, slots and the job in each, questions waiting for an answer, failures of the last
  day, queued jobs and provider cooldowns.
- **Tasks board:** an overlay of 94% x 88% of the window. A header with search and Refresh, one
  column per phase - Backlog, Ready, In progress, Review, Done, Cancelled - and a detail pane for the
  selected card: title, stage, why it waits, what comes next, links, subjects with their runs, waits,
  slot and terminal, and *Open session* when that terminal is live.

## How it behaves

- **Operator** toggles its panel and **Tasks** toggles the board; Esc or Close shuts either. Both are also in the command palette as
  *Operator status* and *Operator tasks*.
- Both read every connected machine with `operator status --all --json` and
  `operator tasks --all --json` (details: `operator task --json`), about every 30 seconds while
  visible and on Refresh. They never start work or change anything on a host.
- Agent status shows as the panel reads it: `working` jobs in their slot, `blocked` ones and open
  questions first, failures in the failure color. A card carrying `needsOwner` is marked.
- An unreachable machine, a project that failed to report and a stale, partial or conflicting report
  are named rather than shown as an empty list.

## Built from

- `mods/operator-buttons/`: `mod.json` with `place: "none"`; `main.js` a gpui-kit `View` drawing the two
  buttons, each running `mod.open` for its view; a press does not start the window drag of its block.
- `mods/operator-panel/` and `mods/task-board/`: `mod.json` with `place: "none"`, an overlay size and
  a `palette` entry running `mod.open`; `main.js` a gpui-kit `View`. They use `exec` (on each machine
  from `machines()`), `spaces()`, `panes()`, `terminals()`, `agents()`, `layout()`, `run`,
  `closeOverlay` and `theme()`.
- The buttons: Herdr's tab row (`sheet-tabs`) and its layouts are read-only, and the installer never
  copies or edits the tab row. It wraps the layout's one `sheet-tabs` block in a row of its own,
  `operator-tab-row` (taking over the tab row's size; the tab row gets `weight: 1`), whose first child is
  the block `operator-buttons` (190px, `window_drag: true`). On Herdr's `main` it does that in a
  personal copy, *Herdr + Operator* (`layouts/operator-main.json`, `cloned_from: main`); on a personal
  layout in place. The tab row keeps its mod and content; only its size moves to the wrapping row.
  Uninstall unwraps it, which gives the layout back byte for byte.
- No `layouts/` folder ships: the copy is made on your machine from your Herdr's own `main`.

## Uninstall

`npx @ainova-systems/operator@latest herdr uninstall` takes the buttons block out, deletes the three mods
and the receipts, and shows `main` again when *Herdr + Operator* holds nothing but its copy of `main`
(otherwise that copy stays without the buttons until a later uninstall). Herdr settings, your own
layouts and every mod it did not install stay. A repeat changes nothing.

## Watch out

- Each machine needs `operator` on its PATH and its projects registered as Operator user services
  (Operator 0.19+ for the panel, 0.23+ for the board). A board is empty until a project publishes its
  tasks.
- *Herdr + Operator* is a copy: Herdr's later changes to `main` do not reach it. To start from the
  new `main`, uninstall and install again.
- The buttons go before the tabs: the right end of the row (Files, Changes, the window buttons) is
  drawn by `sheet-tabs` itself, so a block after it would sit outside the window buttons.
- A layout file is edited only when it is in the two-space JSON form Herdr writes, with exactly one
  `sheet-tabs` block; otherwise the installer prints a manual step and changes nothing.
- Docked by hand as a `panel-body` child, the panel polls only while that child shows, so its id
  must be `operator-panel`.

## Done when

- `herdr-app status` lists `"layout": "operator-main"` and no errors.
- A `herdr-app shot` shows Operator and Tasks before the tabs, with Files and Changes unchanged at the
  right; clicking Operator opens the panel and Tasks opens the board.
- `npx @ainova-systems/operator@latest herdr status` reports the buttons as shown.
- `npx @ainova-systems/operator@latest herdr uninstall` takes the buttons away and shows `main` again;
  a second run prints `not installed, nothing to uninstall`.
