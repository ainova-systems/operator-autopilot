# Changelog

## [Unreleased]

## [0.30.1] - 2027-01-02

- With several hosts, a job of an operation a host's manifest does not have yet - one added by a change another host loaded first - stays queued for half an hour plus the `control` interval from when it was queued before it fails, instead of failing at once, so the host starts it after loading the change. A job of an operation that was removed or disabled waits the same, and once twice that has passed since it was queued, restarts, pauses and holds no longer keep it queued.

## [0.30.0] - 2027-01-01

- An `every` trigger no longer adds a job while its job of an earlier interval has not started, so hours in which nothing starts, a provider's usage limit included, no longer leave a queue of identical jobs.
- On Herdr Core, an interactive run whose turn ended on an error (`Send a message to try again`) and has no result is now nudged after `runtime.idleNudge` like an idle session, besides the root inbox hearing it is blocked; a dialog is still never nudged.
- The root monitor runs headless instead of opening a herdr tab per event that showed `claude -p` output nobody could talk to; its output stays in the run's log and its notices still reach the communication session.
- `operator service install` writes the `PATH` a new terminal of yours gets instead of the calling shell's, so an agent session's temporary directories and repeated entries no longer reach the service; `--refresh-path` rewrites the `PATH` of an existing env file, and `operator service status` warns when that `PATH` is empty, repeats a directory or names one that is gone.
- The npm package of a release is now the very tarball that passed the tests, published by a job that runs only on a release and runs none of the project's code.

## [0.29.0] - 2026-12-28

- On macOS a repeat `operator service install` that reloads a changed LaunchAgent tries the load again for a few seconds when launchd is still taking the old agent down, instead of failing with `Bootstrap failed: 5`.
- `events: session` on a manual slot types new events of the branch checked out there - which any operation returns as `events`, each with a link - as one line into the agent session a person has open in it, once per event; with no session open nothing happens ([docs/events.md](docs/events.md)).

## [0.28.0] - 2026-12-27

- `operator service install`, `status` and `uninstall` work on macOS too: the same command installs the LaunchAgent `operator.<project>`, which reads the same `~/.config/operator/<project>.env` and writes its output to `~/Library/Logs/operator/<project>.log`; the README shows the same setup by hand.
- On macOS the daemon tells a run's own process from a reused process id, so a run another daemon took over, or one superseded across a restart, is stopped there as on Linux. CI runs the whole suite and the packed install on macOS.
- An interactive Claude run no longer waits in its own tab for an answer: it starts without the question dialog and plan mode and asks through a `needs-input` result, which the idle nudge now says too; `runtime.sessionQuestions: true` keeps the earlier behaviour, which an operation started in plan mode needs (`operator validate` warns about one).
- The root's communication session reports each notice in a line or two without waiting on the person, goes through questions when they ask, and answers them where the project's instructions say.
- The README opens with what Operator does for a developer: one task from queue to merge on an animated task board, what the runtime and a workflow each handle, and how to install on hosts and on Herdr Desktop.

## [0.27.0] - 2026-12-24

- A manifest's new `control: { update, every, timeout }` keeps each host's checkout current: every daemon, worker hosts included, runs the command in the manifest's directory - once at start, then every `every` (default 5m), one at a time and not while paused or held - and when it succeeds and the manifest changed and the daemon could start on it - it validates, its env file reads, its state backend has what it needs - the daemon stops and `operator run` exits with status 75 so the service starts it again on the new manifest, running jobs adopted, at most once per ten minutes, never while the host is paused and never after a stop; a changed manifest that does not validate, or a failing command, is an ERROR on each run, so one that lasts reaches the monitor through the host's health, and the daemon keeps running on the manifest it loaded.
- With several hosts each host runs its own monitor, for what happens there: a failed job on the host that recorded it, a stuck job on the host of the member it is bound to, a host's disk, errors and restarts on that host, one monitor at a time on each; a silent worker still goes to the primary's monitor, and each worker now watches the primary's record, so a primary gone silent reaches the worker's monitor and its terminal. The monitor's input names the host it runs on (`runsOn`).
- Another host is reached only through fixed actions its daemon carries out from the shared state: `operator pause`, `operator resume` and `operator cooldown clear` take `--host h`, `operator event <name> --host h` hands an event to that host's monitor, and `operator order <host> update|restart` runs that host's control update at once - a restart it brings still waits for a pause, a hold or the ten-minute spacing - or restarts its daemon, refused while the manifest on disk is one it could not start on; the recorded result says what happened when the order ran; `operator orders` shows who asked and what each host did.
- A started task of an operation with `fallback: codex` no longer waits days for its provider: once that provider's usage-limit reset lies more than `runtime.pinnedWait` (default `1h`, or `off`) past the moment the other engine is free, the task moves there without its conversation, and a live session waiting that long is stopped and its task requeued the same way, without spending a retry. A task any host may run moves only once no host has its provider sooner.

## [0.26.3] - 2026-12-23

- The **Operator** button in Herdr Desktop shows how many questions wait for an answer, in a small accent badge after its label (a dot on its icon in a narrow row), kept current while the window shows without opening the panel; `operator herdr update` adds it to the buttons of 0.26.2 in place.

## [0.26.2] - 2026-12-23

- `operator herdr install` and `update` place the **Operator** and **Tasks** buttons at the right end of the tab row, in the style of Files and Changes and right before them, or right before the window buttons when Herdr hides Files and Changes; `update` moves the buttons of 0.26.1 there from the start of the tab row.
- **Operator** opens its view in Herdr's side panel, where Files and Changes open; **Tasks** still opens its board over the window.
- `operator herdr uninstall` also deletes what Herdr keeps for this package's mods and layout: their data folders, which hold only the side panel each space had open, and the layout's panel state.
- `operator herdr status` says when Herdr's installed tab row is newer than the copy carrying the buttons, and `update` brings that copy up to it.

## [0.26.1] - 2026-12-22

- `operator herdr install` and `update` place the **Operator** and **Tasks** buttons as one block of this package's own at the start of the tab row - in a personal copy of Herdr's `main` layout, or added to the person's own layout - and keep everything else in the window untouched; the layout of 0.26.0 is retired on update when it is unchanged.
- `operator herdr uninstall` removes the mods, the buttons and the receipts, shows `main` again when the copy holds nothing else, and keeps Herdr settings and everything it did not install; `remove` stays as its earlier name.
- **Operator** opens its panel over the window, as **Tasks** does.

## [0.26.0] - 2026-12-22

- `operator herdr install` and `update` now show **Operator** and **Tasks** buttons in the Herdr Desktop tab row, through a managed copy of Herdr's main layout; update repairs a 0.25.0 install that has only palette entries, and removal takes the buttons away before the mods.
- The container image now carries the project templates and the Herdr Desktop extension that the npm package ships.

## [0.25.0] - 2026-12-21

- `operator herdr install` adds Operator status and Operator tasks to the Herdr Desktop palette as one optional workstation extension with update, status and removal commands.

## [0.24.0] - 2026-12-20

- A result may return `notes`, a person's comments about a subject, and `operator note` sends one by hand: the runtime stores each id once, types it into the subject's live interactive session or hands it in its next run's input, can start `workflows.<name>.notes.start` for a subject that waits, and drops with a root notice a note it cannot deliver (docs/notes.md); the state collection `notes` is now reserved.

## [0.23.0] - 2026-12-20

- A discovery result may publish the project's task list (`tasks`, `tasksComplete`): `operator tasks`, `operator task <projectId> <id>` and `operator tasks clear` show it with each task's runs, waits, slot, terminal and cooldown (docs/tasks.md); the list is kept once in the state, written only when it changes, and taken out of the run's result file once applied, and `terminal: hc` labels each job's terminal with its project id, workflow and subject.
- Changed: the state collection `tasks` is reserved for the task list; `operator state` no longer writes it, so a project that kept its own documents there moves them to another collection.
- `operator init` gives each slot a terminal space of its own, named after its worktree folder, instead of placing every slot's tabs in the project's space beside the root; the setup task names this as a choice.

## [0.22.0] - 2026-12-20

- The root's setup task opens with how work is meant to run - a task keeps its slot and its conversation for its whole life, slots are cheap and a `limit` pool caps the runs at once - and asks the person to choose that or record why not.
- Fixed `terminal: hc`: a Herdr App space the runtime creates for a workspace now carries the workspace's name instead of the checkout's folder name; a name a person gave the space stays.
- Changed: `state.provider` is required - a manifest without it is refused with the fix to write, `state: { provider: file }` or `state: { provider: ainoflow }`; an existing manifest that leaves it out must add it.
- Changed: a manifest without `terminal` opens its watched runs and root sessions in Herdr Core (`hc`); an existing herdr project that leaves it out must add `terminal: herdr`.
- `herdr.workspace` defaults to the project's name with `terminal: herdr` too, so root sessions need none written and `operator init` no longer writes it.
- A member of a `hold: subject` pool with no hold, no release and no run retained is free at once, instead of held for unknown work until `operator slot release`.

## [0.21.2] - 2026-12-20

- `operator status --json` counts, for each slot, the pins of every subject that holds it by kind as `heldBy`, so a wait of other work behind the tab `held` names shows, without naming that work.

## [0.21.1] - 2026-12-20

- The notes the runtime writes once an interactive session has handed over its result - kept open, or closing in a few seconds - go to the run's log only, not over the session in its terminal, where they could leave the session's last frame half drawn so that the terminal reported the idle session as working and its tab's next step waited for good.

## [0.21.0] - 2026-12-19

- A workspace member that still holds unfinished work of one subject - an open wait, a queued job pinned to it, or a kept per-subject tab - is no longer handed to another subject's job, and `operator slot release` frees one by hand.
- A workspaces pool with `hold: subject` keeps each member for the subject of its run until a result ends the subject (`endSubjects`, which also cancels that subject's old queued jobs there) or moves the slot to another subject (`slotSubject`); every run's input lists the holds as `slotHolds`.
- A workspace member with `manual: true` runs only work that names it.
- `operator status` reports each slot's state and what holds it, and slot totals.

## [0.20.2] - 2026-12-19

- A daemon whose run another host took over - its run lease lapsed while the host slept or lost the state store - gives back that run's workspace as it stops the run, instead of keeping the member busy for every job it places there until it restarts.

## [0.20.1] - 2026-12-19

- A run in a per-subject tab that asks its question on another subject - a scheduled release asking on the pull request it found - is answered in the tab and session that asked it, instead of a new tab with a new session; a tab that subject kept from earlier work closes.

## [0.20.0] - 2026-12-18

- `operator status` names the host a slot runs on when the manifest names no hosts, shows an open wait's question alone, without the asking run's title or the runtime's answering hint, reads the monitor as running on events instead of as never run, and gives a failed `--all` entry `project` as `{ name }` like every other entry, as docs/status.md describes.
- Fixed `terminal: hc`: each Herdr App tab the runtime opens - a run, the root and monitor sessions - now carries the runtime's title (`item-1 op:plan`, `operator: root`) instead of its position, and a name a person gave the tab is never replaced.
- `operator init` writes the `work` operation as `kind: interactive`, a Claude session in the slot's tab the person can question and redirect, and the root's setup task and the setup prompts explain the operation kinds; `operator validate`, the daemon at start and every command that reads the manifest warn about a Claude `agent` operation with `placement: herdr`, whose tab nobody can talk to.
- The `minimal` and `team` example manifests name `state.provider: ainoflow`, without which `operator validate` refused them, and the team example runs every Claude phase it places in a tab as `kind: interactive`.

## [0.19.0] - 2026-12-18

- `operator status` prints a bounded, read-only snapshot of a project's health and work - slots and what runs in them, the queue, open questions and blocked runs, recent failures, provider cooldowns, each host's last report and run times - as a short summary, or with `--json` as schema 1, documented field by field in docs/status.md; `--all` prints it for every project with an `operator@<project>` service for this user, a project that cannot be read showing why without failing the rest.

## [0.18.0] - 2026-12-18

- `terminal: hc` in `operator.yaml` places watched runs and the root sessions in Herdr Core terminals that Herdr App shows as tabs of the workspace's space, kept across a restart so the runtime resumes their sessions in place; a manifest without `terminal` keeps herdr, so a project switches with one line. `operator init` picks the terminal installed on the host, asks which when both are, and takes `--terminal`; `operator activity` reads the terminal the manifest names.
- With root sessions, everything that waits on a person reaches the communication session from any host, on herdr too: a run whose agent becomes blocked (with what it asks, on Herdr Core), an idle session past its nudges, a tab whose next run waits too long, a quota continuation that needs a person, a failure when no monitor looks at it, and a full pause. A blocked agent is now seen on the next poll rather than at the next lease renewal.

## [0.17.0] - 2026-12-17

- `base: <branch>` in `operator.yaml` names the branch managed slots start from: a new or reset slot is checked out at the freshly fetched `origin/<branch>` whatever the main checkout holds, a base origin lacks or a failed fetch fails the job with a reason naming the base, and while the main checkout is on another branch or detached the daemon starts no job until it is back, saying so in its log. `operator validate` checks the base on origin and warns about a checkout off it, `--describe` prints the base in use and where it came from, and `operator init` writes origin's default branch as the base. Without `base`, nothing changes.

## [0.16.0] - 2026-12-16

- A project's secrets live apart from its service settings: `operator init --state ainoflow` creates `~/.config/operator/<project>.credentials`, readable only by the user and empty until the key is put there, and points the manifest's `envFile` at it, so `~/.config/operator/<project>.env` holds settings only and any tool may rewrite it. A key still in `<project>.env` keeps working; `operator validate` and `operator service install` say how to move it.
- `operator init` writes no `primary` into `operator.yaml`: a project on one host runs on whichever host runs it, and one on several names logical hosts, each machine setting its own in `OPERATOR_HOST`. `operator validate` warns when `primary` names a host that is neither this machine nor `OPERATOR_HOST`.
- `operator init`, `operator service install` and `operator run` warn when the user is root or has sudo without a password, since the agents the runtime starts act with that user's rights; `operator run` as root refuses to start unless given `--allow-root`, and `operator service install` as root refuses, since that service would never start. Breaking for a daemon that ran as root: it now stops at start until it runs as an ordinary user or with `--allow-root`.

## [0.15.0] - 2026-12-16

- A project on one host keeps its state in a folder there by default, with no Ainoflow account: `state.provider` defaults to `file`, `state.dir` to `~/.local/state/operator/_state`, and `operator init` writes a starter on file state unless given `--state ainoflow`, asking for the Ainoflow key only then. The file store is now fit for a running daemon: the folders it creates are readable by their owner only; the mutex that serialises its writers is taken over once its holder is gone - a restarted process with the same pid, as a container's daemon always has, included - by one process at a time; and the daemon removes what has expired every ten minutes. A project on several hosts still needs Ainoflow: with file state, a manifest that names more than one host is refused when the state is opened or validated, offline too.
- Breaking: a manifest that names no `state.provider` used Ainoflow and now uses a folder on the host. While an Ainoflow key is in reach - the environment, `envKeys`, or a key named in the manifest's `envFile`, the project's `~/.config/operator/<project>.env` or the secrets file that one points to - such a manifest is refused, so a project whose state is in Ainoflow - one `operator init` wrote before this release included - adds `state: { provider: ainoflow }`. `--allow-file-state` and `OPERATOR_ALLOW_FILE_STATE` are gone; file state needs neither.

## [0.14.0] - 2026-12-16

- Every daemon records its host's health every five minutes - the runtime's version, the daemon starts of the last hour, the free disk where the root lives and the errors it logged in the last hour - and the primary hands the monitor a host whose record has not changed for 15 minutes, a disk under a tenth free or unreadable, errors in three separate five-minute spans of an hour, and three daemon starts within an hour, each once per episode, kept in the state so a restarted primary raises none again. A stopped host, a filling disk or a restart loop reaches the person without anyone keeping a watch running by hand. `operator activity --hosts` prints each host's health and the primary's judgement first; its `--json` output is unchanged. The state collections `host-health` and `host-health-episodes` are now reserved.

## [0.13.0] - 2026-12-15

- A project can have a root (`root:` in `operator.yaml`, design in `docs/root-sessions.md`): the daemon keeps a Claude communication session open in the main checkout for the person to talk to, types the questions runs ask and the monitor's outcomes into it once it has been idle for a minute, as whole notices a shell could run nothing from, and runs a fresh monitor session for each job that failed after its retries, each job queued past `root.monitor.stuckAfter`, and each event `operator event` raises.
- `operator init` sets up a repository: it checks what the project needs, writes a starter manifest, a file-based discovery that honours the root's `hold` and `priority` directives, and the root's instructions where none exist, names the root and slot folders Claude Code does not trust yet, and starts the communication session with fitting the workflow to the repository as its first task.
- A workspace member with `worktree: true` is a worktree the runtime creates before its first run and resets to the newest base, its `clean` paths removed, when its next task is another subject's - never when that would lose work, and never outside a worktree of this repository.
- `operator slot add <pool> --subject <s>` adds an on-demand slot for one task; its host removes it once nothing works in it any more.
- `primary: <host>` runs the root and every job no workspace pool binds, while a job for a workspace pool runs where its members are; each host records what its running jobs are doing, read with `operator activity --hosts`.

## [0.12.0] - 2026-12-15

- `operator activity [dir]` reports what works in a directory on this host: the herdr panes there with their agent, status and session, the newest Claude sessions started there with when each last wrote, and the last message of the newest. A script can tell a slot where a person still talks to a session from one nobody has touched for hours.

## [0.11.15] - 2026-12-14

- A per-subject tab blocked on a finished run's session that herdr resumed after a host restart - at Claude's resume dialog, say - is replaced once it has been in use past `runtime.idleNudge`, and the next run continues the session in a new tab instead of waiting for it forever.

## [0.11.14] - 2026-12-10

- A run whose provider binary dies of `SIGILL` - the host's processor lacks an instruction the build needs - starts that provider's four-hour cooldown on the host without spending a retry, so a Codex operation with `fallback: claude` runs on Claude. Every retry died the same way, and a Codex review never reached its Claude fallback.

## [0.11.13] - 2026-12-10

- An interactive session that goes idle after writing a result the contract rejects - a missing or misspelled `status`, for example - is told at once in the session what is wrong, once per distinct set of problems, and one that ignores it is nudged once more and reported to the owner. It believed its result handed over while nothing read it, and with its idle nudges already spent earlier in the run it held its slot until the operation timed out.
- `docs/manifest.md` documents every `operator.yaml` key with its type, default and limits, and a test keeps it in step with the parser. `examples/` adds a minimal manifest with its discovery script and a mid-size team's pull-request pipeline.

## [0.11.12] - 2026-12-06

- A Codex run that resumes its per-subject thread while another process still writes it - a tab the runtime just closed, or one a console restored after a restart - resumes again after 5 s and 15 s, then continues in a fresh thread, instead of failing on Codex's `already has an active writer` and waiting for the operation's retry.

## [0.11.11] - 2026-11-30

- A `next` request is left to the answer when, while its run was looking, a question opened on its subject whose answer resumes the requested operation: the run could not see that question, and the request ran the operation once more for nothing. Requests for a subject the same result ends still run.

## [0.11.10] - 2026-11-18

- A result's `evidence` of any shape is read as a list of strings: a map as `key: value` entries and a value that is not a string as JSON. A map holding numbers, booleans or nested values still failed the finished run as an invalid result, and the subject stopped moving.

## [0.11.9] - 2026-11-17

- A result whose `evidence` is one string or a map of strings, or whose `next` is one request instead of a list, is read as the list it means; such a slip failed the finished run as an invalid result, and the repeated request then mapped to that failed job, so the subject stopped moving.

## [0.11.8] - 2026-11-16

- `operator trigger` without `--subject` starts the job on the `subject` its `on` trigger declares, with that trigger's `input` under the request's; both were dropped, so a manual start of a workflow ran on an empty subject.

## [0.11.7] - 2026-11-14

- `operator cooldown clear <claude|codex>` ends a provider's usage-limit cooldown on this host once its usage is back before the reset it reported. The daemon notices any change of a cooldown at its next poll and decides every queued quota wait again, a job any host may run included. A run replaying evidence observed before the clear cannot restore the cooldown, and a limit observed after it stands. Until now a weekly limit that was reset early kept every run on the fallback provider until the reported reset, because the cooldown record is read-only through `operator state`.

## [0.11.6] - 2026-11-13

- `operator pause` and `operator resume` refuse a host that no workspace names and no daemon runs as, once a manifest names hosts. Run in a shell without the service's `OPERATOR_HOST`, they took the machine's name, paused a host no daemon reads and reported the pause in force.
- `operator validate` warns when no workspace names this host: it checks only this host's workspace directories, so a shell without `OPERATOR_HOST` skipped every named host's workspaces and still reported ok.

## [0.11.5] - 2026-11-12

- The retry of an interrupted run replaces its per-subject tab when herdr names the session in its pane as the run's own, even while the pane reports `working` or `blocked`: after a host restart herdr resumes that session, often stopped at a dialog, and the retry waited for it to go idle indefinitely. Any other session in the pane still keeps the retry waiting.

## [0.11.4] - 2026-11-10

- The Claude fallback run takes the operation's agent instructions as an appended system prompt instead of `--agent`: an agent definition's `tools` list left out the tool Claude answers a schema with, so the run ended in prose and failed with no structured output.

## [0.11.3] - 2026-11-10

- The Claude fallback run may run the read-only git commands a review needs (`rev-parse`, `merge-base`, `diff`, `log`, `show`, `status`) and `sha256sum`, with git's file-writing `--output` option denied; under `dontAsk` a project that allows no commands left it unable to read the diff.

## [0.11.2] - 2026-11-10

- The Claude fallback run may read any file, as Codex's read-only sandbox does; under `dontAsk` it could not read the operation's input file in the run directory and ended without an answer.

## [0.11.1] - 2026-11-10

- A task of a `fallback: claude` operation is no longer held to Codex by its own history: a started, retried or quota-limited review runs on Claude while Codex is in a usage-limit cooldown, and quota waits queued by an older daemon are decided again when the daemon starts.

## [0.11.0] - 2026-11-10

- A Codex agent operation with a schema may declare `fallback: claude`: while Codex is in a usage-limit cooldown, a new task runs once on Claude, without file-editing tools and limited to the project's own permission rules, with the same `output.json` and `then`.
- A result's `endSubjects` also ends the open waits of those subjects in its workflow (status `ended`), so a question on work that was closed no longer stays open forever.

## [0.10.2] - 2026-11-08

- Releases are published to npm through npm trusted publishing (GitHub Actions OIDC) with provenance; the release workflow no longer uses a stored npm token.
- A final release points npm's `next` dist-tag at itself unless `next` holds a newer release candidate, so `@ainova-systems/operator@next` no longer installs a stale release candidate.

## [0.10.1] - 2026-11-07

- A per-subject tab whose pane holds an agent session no run started, such as one herdr resumes after a restart, is closed and replaced by a new tab that continues the session, instead of receiving the next run's launch command as a prompt; herdr's `pane process-info` decides whether a pane is back at its shell.

## [0.10.0] - 2026-11-06

- One project runs on several hosts that share its state: a workspace names its `host`, a key with `count` declares a numbered group, and each host runs its own daemon over one job queue, starting only the jobs it can place and keeping its own provider cooldowns, `perHost` limit pools, herdr tabs and `operator pause`.

## [0.9.0] - 2026-11-05

- Usage limits keep attended Claude sessions open until reset, queue same-provider resumptions without spending retries, and allow explicitly compatible new tasks to use Codex during a persisted cooldown (four hours when no reset time is reported).

## [0.8.1]

- A leader lease whose renewal finds it gone is taken again instead of stopping the daemon; the daemon stops only when another daemon holds the lease.

## [0.8.0]

- `tabs: per-subject` keeps one herdr tab and claude session per subject and operation until a result names the subject in `endSubjects` (`operator tabs` lists them), resuming a session only while claude keeps its transcript, and no tab is closed, reused or has its session ended unless herdr reports its pane idle, done, gone or twice `unknown` - a kept `keepTab` session now ends when its tab closes (also for tabs an older daemon recorded) and stays open, with the owner notified, while its pane works or is blocked.
- Locks are given back only by their token (shortened to a second and left to lapse, then taken again within seconds when still needed, including by a daemon restarted on the same host), never deleted by key, another host's run is interrupted only after its lease stayed missing for six seconds, a lost workspace lease is reported once per job, `operator job`, `jobs`, `claim` and `state` no longer print any `token` field in any collection, and files holding tokens are owner-only.
- `operator claim` takes, renews and releases a compare-and-set lease on a subject, and `operator queue` keeps a private work queue with fixed status transitions, both in reserved state collections.

## [0.7.0]

- Replaced the previous closed-loop engine with a small generic runtime: a YAML
  manifest of workflows, triggers, operations and pools; a versioned operation contract; state in
  Ainoflow (Storage, Shield, Guard); headless or herdr placement; crash-safe runs; and the
  `operator` CLI (`validate`, `run`, `trigger`, `enqueue`, `jobs`, `waits`, `state`).
- Operation kinds `script`, `agent` and `interactive`: an interactive run is a session a person
  can attend in a herdr tab, ended by its wrapper once its result file is written, and run as an
  agent when no terminal is reachable. `notify` names the final result statuses that raise an
  owner notification.
- A `next` request or a `wait` may name the workspace `member` its operation runs in; an operation
  may hold a `limit` pool alongside its `pool`, and `access: read` shares a member without holding it.
  A follow-on in the same workspace pool stays in its run's member, which the input file names.
- `keepTab` keeps a herdr run's tab, and an interactive session in it, open for a set time after its
  result, without holding the pipeline back; a `noop` run keeps none.
- `operator pause` starts no new job and fires no timer while running jobs finish; `--wait` returns,
  and the daemon logs and notifies the owner, once none runs. `operator resume` ends it, and so does
  the service starting again.
- `operator service install|uninstall|status <project>` runs the daemon as the systemd user service
  `operator@<project>`: install writes the unit and a private env file and enables it, uninstall
  stops it and keeps the env file. A host without systemd is refused before anything is written.
- An interactive session idle in herdr for `runtime.idleNudge` (default 20m) without a result is asked
  to write its result or say what it waits for; after two nudges the owner is notified once.
- Published as the npm package `@ainova-systems/operator` and the image
  `ghcr.io/ainova-systems/operator-autopilot/operator`.

Releases up to 0.6.0 were the previous engine; their notes are in this file at tag `v0.6.0`.
