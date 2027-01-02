# Roadmap

Planned work. Each entry states the problem it fixes and the shape agreed for it, so a contributor
can pick it up without re-deriving the reasoning. Shipped entries move to the CHANGELOG. Pack-side
work (phase skills, discovery, the forge contract) is in the operator packs repository's roadmap.

## A project with a root session

The design is [docs/root-sessions.md](docs/root-sessions.md). Its six stages - root sessions, events
and directives, permanent and on-demand slots, a primary host, seeing runs on worker hosts and
`operator init` - shipped in 0.13.0 (CHANGELOG). Left for later:

- **Quality-check events.** Discovery or a phase skill raises `operator event` when a subject is
  ready for a check, and the monitor runs it; today a project wires that itself.
- **Fail-over of the primary.** While the primary is down, workers finish their runs and nothing new
  is routed.

## A job of an operation only another host has

Problem: with several hosts, the host that decides a job of an operation it does not have has failed
is the one that lacks it. A host that has the operation but cannot start it for longer than the wait -
paused, held, cooling down or on a full pool - sees the job failed by a host that never loaded the
change. Shape: hosts record which operations their loaded manifest has, and a job is failed as unknown
only when no host that reported recently has its operation.
