// Ask the installed Operator for its own registered workspaces, on the selected account.
// No checkout code, command from a terminal, service settings or job data reach the panel.
export const workspaceQuery = String.raw`
const { homedir, hostname } = require("node:os");
const { dirname, join } = require("node:path");
const { realpathSync } = require("node:fs");
const { execFileSync } = require("node:child_process");
try {
  const bin = realpathSync(execFileSync("/usr/bin/which", ["operator"], { encoding: "utf8", timeout: 1500 }).trim());
  if (!bin.endsWith("/node_modules/@ainova-systems/operator/dist/cli.js")) process.exit(2);
  const dir = dirname(bin);
  const { serviceProjects } = require(join(dir, "status.js"));
  const { loadManifest, isLocal } = require(join(dir, "manifest.js"));
  const { projectId } = require(join(dir, "tasks.js"));
  const host = hostname();
  const projects = [];
  for (const service of serviceProjects(homedir()).slice(0, 100)) {
    if (!service.manifest) continue;
    try {
      const { manifest: m } = loadManifest(service.manifest);
      if (service.project !== m.project) continue;
      const slots = [];
      for (const [pool, spec] of m.pools) {
        if (spec.kind !== "workspaces") continue;
        for (const member of spec.members) {
          if (isLocal(member, host)) slots.push({ pool, member: member.name, cwd: member.cwd, workspace: member.herdr });
        }
      }
      projects.push({ title: m.project, id: projectId(m.state, host), root: m.root, slots: slots.length <= 200 ? slots : [] });
    } catch {}
  }
  process.stdout.write(JSON.stringify({ host, projects }));
} catch { process.exit(2); }
`;

const safe = value => typeof value === "string" && /^[\w./:@-]{1,128}$/.test(value);
const path = value => typeof value === "string" && value.startsWith("/") && value.length > 1 &&
  value.length <= 2048 && !/[\x00-\x1f\x7f]/.test(value) && !value.split("/").includes("..");

export async function readWorkspaces(exec, on) {
  try {
    const result = await exec("node", ["-e", workspaceQuery], { on, timeout: 5000 });
    if (result.code !== 0 || result.stdout.length > 256000) return null;
    const { host, projects } = JSON.parse(result.stdout);
    if (!safe(host) || !Array.isArray(projects) || projects.length > 100) return null;
    if (!projects.every(p => safe(p.title) && /^p[0-9a-f]{16}$/.test(p.id) && path(p.root) &&
      Array.isArray(p.slots) && p.slots.length <= 200 && p.slots.every(s =>
        safe(s.pool) && safe(s.member) && path(s.cwd) && safe(s.workspace)))) return null;
    return { on, host, projects };
  } catch { return null; }
}

export function selection(space, panes, terminals) {
  const tab = space?.tabs.find(t => t.active);
  if (!tab) return;
  const list = panes.filter(p => p.tab === tab.id);
  const pane = list.find(p => p.focused) ?? list.find(p => p.zoomed) ?? (list.length === 1 ? list[0] : null);
  if (!pane?.terminal) return;
  const terminal = terminals.find(t => t.address === pane.terminal && t.state === "live");
  const labels = terminal?.labels;
  return {
    key: JSON.stringify([space.machine, space.id, tab.id, pane.pane, pane.terminal]),
    on: space.machine, space: space.name, cwd: pane.cwd,
    title: labels?.["operator.project"], id: labels?.["operator.projectId"],
    workspace: labels?.["operator.workspace"],
  };
}

const within = (cwd, root) => path(cwd) && (cwd === root || cwd.startsWith(root + "/"));

// No suffix matching: a member name is meaningful only inside its project, host and pool.
export function resolveFocus(active, projects, index) {
  if (!active) return;
  const candidates = projects.filter(p => p.sources.includes(active.on));
  const registered = index?.on === active.on ? index.projects : [];
  const matches = [];
  for (const p of candidates) {
    if (active.title && active.title !== p.title) continue;
    const definitions = registered.filter(d => d.title === p.title);
    if (definitions.length > 1) continue;
    const def = definitions[0];
    if (active.id && def && active.id !== def.id) continue;
    const slots = def?.slots.filter(s => within(active.cwd, s.cwd)) ?? [];
    const byLabel = active.workspace ? def?.slots.filter(s => s.workspace === active.workspace) ?? [] : [];
    const root = def && within(active.cwd, def.root);
    const exact = active.title || (active.id && def) || root || slots.length || byLabel.length;
    const folder = active.cwd?.split(/[\\/]/).filter(Boolean).pop();
    if (!exact && (def || (p.title !== folder && p.title !== active.space))) continue;
    let slot;
    const route = slots.length === 1 ? slots[0] : !active.cwd && byLabel.length === 1 ? byLabel[0] : null;
    if (route && (!active.workspace || route.workspace === active.workspace) &&
        !p.stale && !p.conflict && !p.allocation?.invalid &&
        p.machines.some(m => m.connection === active.on && m.host === index.host && !m.stale)) {
      slot = p.allocation?.groups.flatMap(g => g.slots).find(s =>
        s.host === index.host && s.pool === route.pool && s.member === route.member);
    }
    matches.push({ project: p, slot, key: active.key });
  }
  return matches.length === 1 ? matches[0] : undefined;
}
