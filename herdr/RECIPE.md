# Operator - Project Status & Task Board

Two buttons in Herdr's tab row, beside Files and Changes. **Operator** opens a side panel with every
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
> and confirm the **Operator** and **Tasks** buttons are visible in the tab row and open the panel
> and the board. If the installer printed a manual step instead, show it to me.

## What you see

- **Tab row:** `Operator` (server icon) and `Tasks` (check-circle icon) after `Changes`, in the same
  28px, 12.5px-text buttons as Files and Changes; with Herdr Code installed, `Code` sits before
  Files. On a narrow window the labels fold to icons as Files and Changes do.
- **Operator panel:** the side panel Files uses (368px, resizable 280-900px). A header with the title,
  the time of the last update, Refresh and Close; then one block per project: machines with their
  state and memory, slots and the job in each, questions waiting for an answer, failures of the last
  day, queued jobs and provider cooldowns.
- **Tasks board:** an overlay of 94% x 88% of the window. A header with search and Refresh, one
  column per phase - Backlog, Ready, In progress, Review, Done, Cancelled - and a detail pane for the
  selected card: title, stage, why it waits, what comes next, links, subjects with their runs, waits,
  slot and terminal, and *Open session* when that terminal is live.

## How it behaves

- **Operator** toggles the side panel like Files; picking Files or Changes takes its place.
  **Tasks** toggles the board; Esc or Close shuts it. Both are also in the command palette as
  *Operator status* and *Operator tasks*.
- Both read every connected machine with `operator status --all --json` and
  `operator tasks --all --json` (details: `operator task --json`), about every 30 seconds while
  visible and on Refresh. They never start work or change anything on a host.
- Agent status shows as the panel reads it: `working` jobs in their slot, `blocked` ones and open
  questions first, failures in the failure color. A card carrying `needsOwner` is marked.
- An unreachable machine, a project that failed to report and a stale, partial or conflicting report
  are named rather than shown as an empty list.

## Built from

- `mods/operator-panel/` and `mods/task-board/`: `mod.json` with `place: "none"`, an overlay size and
  a `palette` entry running `mod.open`; `main.js` a gpui-kit `View`. They use `exec` (on each machine
  from `machines()`), `spaces()`, `panes()`, `terminals()`, `agents()`, `layout()`, `run`,
  `closeOverlay` and `theme()`.
- The buttons: Herdr's tab row (`sheet-tabs`) draws only Files and Changes and is read-only, so the
  installer composes a managed layout, *Herdr + extensions* (`layouts/herdr-extensions.json`), from the
  locally installed `main` layout, with a managed copy of the tab row (`mods/herdr-extensions-tabs/`)
  that adds the buttons. The side panel stack `panel-body` gets a child `operator-panel`; Tasks runs
  `mod.open {name: "task-board"}`. `layout/herdr-layout.js` does this; it is shared with Herdr Code.
- No `layouts/` folder ships: the layout is made on your machine from your Herdr's own files.

## Watch out

- Each machine needs `operator` on its PATH and its projects registered as Operator user services
  (Operator 0.19+ for the panel, 0.23+ for the board). A board is empty until a project publishes its
  tasks.
- The managed layout is a copy: after updating Herdr, run `npx @ainova-systems/operator@latest herdr
  update` to rebuild it from the new `main`.
- On your own layout the installer changes nothing and prints how to add the views: dock
  `operator-panel` as a `panel-body` child with id `operator-panel`, and bind `mod.open`
  `{name: "task-board"}`.
- The panel polls only while its stack child shows, so that child's id must be `operator-panel`.

## Done when

- `herdr-app status` lists `"layout": "herdr-extensions"` and no errors.
- A `herdr-app shot` shows Operator and Tasks after Changes; clicking Operator opens the panel and
  Tasks opens the board.
- `npx @ainova-systems/operator@latest herdr status` reports the buttons as shown.
- `npx @ainova-systems/operator@latest herdr remove` takes the buttons away and shows `main` again.
