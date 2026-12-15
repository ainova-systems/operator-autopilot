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
