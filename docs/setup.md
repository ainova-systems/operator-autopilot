# Setting up a managed project

The prompts themselves are in the README's [Fast start](../README.md#fast-start); this page says
what each one decides and why. They follow the setup steps of
[project-boundaries.md](project-boundaries.md#the-setup-prompt).

| Prompt | Run | Ends with |
|---|---|---|
| 1. Install Operator on a host | once per host | the runtime installed, signed-in tools, the state key stored privately, a checklist |
| 2a. The project's own workflow | at the repository root | a workflow written for this repository alone |
| 2b. The recommended workflow | at the repository root | the operator packs installed and adapted to this repository |

## On the host: two files per project, and a user of its own

Each project on a host has its settings and its secrets in separate files under
`~/.config/operator/`, as a tool's configuration and its credentials usually are:

| File | Holds | Who writes it |
|---|---|---|
| `<project>.env` | the service's settings: the manifest, the secrets file, the `PATH` jobs start with, `OPERATOR_HOST` with several hosts | `operator service install`, or any tool that manages the service; it holds no secret, so rewriting it loses nothing |
| `<project>.credentials` | the project's secrets, such as `AINOFLOW_API_KEY`; mode 0600 | the user, once; `operator init --state ainoflow` creates it empty and the manifest's `envFile` points at it |

A key left in `<project>.env` from an earlier setup keeps working; `operator validate` names the line
to move and the manifest line to change.

Nothing in the repository belongs to one machine. A project on one host names no `primary`: the host
it runs on is the primary. With several hosts the manifest uses logical names, and each machine sets
its own in `OPERATOR_HOST` in its `<project>.env`.

The runtime runs as a dedicated user without administrator rights - not root, and no sudo without a
password - because the agents it starts act on their own with that user's rights. `operator init`,
`operator service install` and `operator run` warn otherwise; `operator run` refuses root unless
given `--allow-root`, and `operator service install` refuses root.

## Why the prompts work this way

- **Outcomes, not steps.** Each prompt states the state to reach, the limits and how to show it is
  reached. The agent works out the commands for the host and repository it finds - the OS, the
  service manager (`operator service` installs a systemd user service on Linux and a LaunchAgent on
  macOS; elsewhere `operator run` runs under the host's own service manager), the code host and the tools already there.
- **One question at a time, with a recommendation.** Every choice a workflow makes - phases, judges,
  QA admission, merge gates - is the owner's. The prompts research first, then ask; nothing is
  decided silently, and the pattern docs supply the options and the reasoning behind each.
- **The host and the repository are separate.** Installing the runtime, its state key and the
  service is host work and happens once; the workflow is repository work and is committed. A
  secret never crosses into the repository: the state key is stored where only the service user
  can read it.
- **Nothing is enabled before the owner sees it work.** `operator validate --describe` resolves
  every operation and script, and `operator run --dry-run` shows the requests discovery would make
  for the repository's current pull requests and queue. The service is installed only on the
  owner's go.
- **Work a person watches is a session they can steer.** An operation placed in a tab is
  `kind: interactive`, so the person can question and redirect it; `kind: agent` answers once and
  nobody can talk to it, so it is for unattended runs. The kinds are in
  [manifest.md > Operations](manifest.md#operations), and `operator validate` warns about a Claude
  agent placed in a tab.
- **A change never reaches a task in flight.** A pipeline branch runs the skills and rules it was
  created with. A newer workflow, or a newer pack version, applies to branches started after it.
  The one exception is an engine that is unavailable, which the manifest swaps for every run.

## 2a or 2b

2a suits a repository whose process the reference pipeline does not fit: the setup writes the
discovery script and one skill per phase for this repository, and the project owns them from then
on. 2b suits a repository that wants the reference pull-request pipeline: the phase skills come from
the `operator` pack through intelligence, and the setup writes only what is the repository's own -
the profile keys, the workflow configuration, the discovery script built on the pack's helpers, and
rules for whatever the packs do not cover. Under 2b the installed packs are never edited in place;
a repository that needs different behaviour overrides it with its own rule or configuration, or
moves to 2a for that part.

After either setup the workflow is the project's own code and changes through its normal review.

The agent writes the manifest from [manifest.md](manifest.md), the reference of every key, and may
start from [examples/](../examples/README.md): `minimal` for a first try, `team` for a mid-size
team's pull-request pipeline.
