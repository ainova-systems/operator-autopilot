# Examples

Manifests to start from. Every key is in [docs/manifest.md](../docs/manifest.md); a test parses each
manifest here, so they stay valid as the runtime changes.

| Example | For | Shows |
|---|---|---|
| [minimal/](minimal/) | trying the runtime on a repository in an hour | one host, one engine, two checkouts, a short discovery script, one agent operation with its own prompt |
| [team/](team/) | a mid-size product team's pull-request pipeline | two hosts with three slots each, the development pack's phases, an independent review on another engine, each engine standing in for the other, sessions attended in terminal tabs, a clarification slot |

## What a host needs

The README's [Fast start](../README.md#fast-start) prompt 1 sets these up:

- Node.js and `@ainova-systems/operator`; systemd for `operator service install` (elsewhere,
  `operator run` under the host's own service manager).
- An Ainoflow account key, `AINOFLOW_API_KEY`, in a file only the service user can read.
- The agent CLIs the manifest's operations use (`claude`, `codex`), signed in, and the code host's
  CLI (`gh`) signed in with the identity that pushes and comments.
- herdr, when an operation sets `placement: herdr`; without it runs degrade to headless.
- One working directory per workspace member: a locked git worktree of the project's main checkout.

## minimal

`operator.yaml` and `operator/discover.mjs` go to the repository root. Each `tasks/<name>.md` on the
main branch becomes one `work` job; editing the file asks for it again. Discovery reads the checkout
the manifest is in, so keep that checkout current (a `git pull` before discovery, or in it). To see
the requests without a state account or agents, drop `envFile` and `envKeys` and run
`operator run --dry-run`: it runs the scripts on a local file store and only logs the agent runs.

## team

Each phase is one operation naming the skill that does it. The skill names are the development pack's
of [operator-packs](https://github.com/ainova-systems/operator-packs), one ready-made set; a team with
skills of its own puts their names in `skill:` (or a `prompt`) and keeps the rest. The project
supplies:

- one skill per phase, its own or the pack's, each writing the contract-1 result;
- `scripts/operator/discover.mjs`, the discovery that decides the next phase for each pull request
  (with the pack, built on its `discovery-contract` helpers);
- `scripts/operator/review.schema.json`, the schema of the review's answer.

With the pack installed, its own reference manifest (`operator.example.yaml`, explained in
`runtime-manifest.md`) is tuned to its skills - model, effort and retries per phase - and may differ
from this one.

[docs/patterns/](../docs/patterns/README.md) explains each choice this pipeline makes, and
[reference-pr-pipeline.md](../docs/patterns/reference-pr-pipeline.md) the whole flow.
