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

`operator.yaml` and `operator/discover.mjs` go to the repository root. Each `tasks/<name>.md` becomes
one `work` job; editing the file asks for it again. Try it without a state account by setting
`state: { provider: file, dir: .operator-state }`, then `operator run --dry-run` lists the requests
discovery would make.

## team

The phase operations follow the development pack of
[operator-packs](https://github.com/ainova-systems/operator-packs): install it through intelligence,
which also brings `operator.example.yaml` and `runtime-manifest.md`, the source for each phase's
model, effort and retries. The project supplies the rest:

- `scripts/operator/discover.mjs`, the discovery, built on the pack's `discovery-contract` helpers;
- `scripts/operator/review.schema.json`, the review's findings schema the pack defines;
- the profile keys and operator configuration the pack's README lists (milestones, labels, slots,
  QA admission, quotas, the issue queue).

[docs/patterns/](../docs/patterns/README.md) explains each choice this pipeline makes, and
[reference-pr-pipeline.md](../docs/patterns/reference-pr-pipeline.md) the whole flow.
