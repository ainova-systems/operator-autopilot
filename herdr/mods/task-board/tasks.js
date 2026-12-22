// Read Operator's schema 1 snapshots only. No tracker access or persisted task data.
export const phases = [
  ["backlog", "Backlog"], ["ready", "Ready"], ["in_progress", "In progress"],
  ["review", "Review"], ["done", "Done"], ["cancelled", "Cancelled"],
];
const text = (value, limit = 300) => typeof value === "string" &&
  !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(value) && value.length <= limit ? value.trim() : "";
const date = value => typeof value === "string" ? Date.parse(value) : NaN;
const requireField = valid => { if (!valid) throw new Error("Invalid task report"); };
function list(values, max) {
  requireField(Array.isArray(values) && values.length <= max);
  return values;
}

// Explicit browser destinations. Project text cannot inject credentials or an executable scheme.
export function safeRef(ref) {
  return typeof ref === "string" && ref.length <= 500 &&
    /^https:\/\/(?:github\.com|bitbucket\.org|app\.asana\.com)\/[A-Za-z0-9._~%/+@#:-]+$/.test(ref) &&
    !/%(?:0[ad]|00)|\/\.\.?(?:\/|$)/i.test(ref);
}

function subject(s) {
  const r = s.runtime;
  requireField(text(s.workflow) && text(s.subject) && r);
  return {
    workflow: s.workflow, subject: s.subject,
    jobs: list(r.jobs, 10).map(j => ({
      operation: text(j.operation), state: text(j.state), host: text(j.host), member: text(j.member),
    })),
    waits: list(r.waits, 10).map(w => ({ resume: text(w.resume), since: date(w.since) })),
    slot: r.slot && { pool: text(r.slot.pool), member: text(r.slot.member), host: text(r.slot.host) },
    cooldown: r.cooldown && { provider: text(r.cooldown.provider), until: date(r.cooldown.until) },
    terminal: r.terminal?.kind === "hc" && { address: text(r.terminal.address), host: text(r.terminal.host) },
  };
}

function card(c) {
  requireField(text(c.id, 200) && text(c.title) &&
    phases.some(([phase]) => phase === c.phase) && Number.isFinite(date(c.seenAt)));
  return {
    id: c.id, title: text(c.title), phase: c.phase, stage: text(c.stage, 60), outcome: text(c.outcome, 60),
    needsOwner: c.needsOwner === true, why: text(c.why, 500), next: text(c.next),
    seen: date(c.seenAt), updated: date(c.updatedAt),
    links: list(c.links ?? [], 10).filter(l => text(l?.name, 60) && safeRef(l.ref))
      .map(l => ({ name: text(l.name), ref: l.ref })),
    subjects: list(c.subjects, 20).map(subject),
  };
}

function report(r, source, now) {
  const at = date(r.at), snapshot = r.snapshot, stored = date(snapshot?.at);
  requireField(r.schema === 1 && /^p[0-9a-f]{16}$/.test(r.project.id) &&
    text(r.project.name) && text(r.replica.host) && Number.isFinite(at) &&
    (snapshot === null || (snapshot.at === null || Number.isFinite(stored)) &&
      typeof snapshot.complete === "boolean" && typeof snapshot.attempt?.ok === "boolean"));
  const cards = list(r.tasks, 1000).map(card);
  requireField(typeof r.truncated === "boolean" && new Set(cards.map(c => c.id)).size === cards.length &&
    (Number.isFinite(stored) || !cards.length));
  const warnings = [];
  const fallback = Boolean(snapshot?.error);
  if (fallback) warnings.push(Number.isFinite(stored)
    ? "Latest snapshot unavailable · showing previous list" : "No verified snapshot available");
  if (!Number.isFinite(stored) && !fallback) warnings.push("No snapshot yet");
  if (Number.isFinite(stored)) {
    if (!snapshot.complete) warnings.push("Partial snapshot");
    if (r.truncated) warnings.push("List shortened");
    if (now - stored > 15 * 60000 || stored > now + 60000) warnings.push("Out of date");
  }
  if (snapshot?.attempt.ok === false) warnings.push("Last update failed");
  if (snapshot?.notRunning) warnings.push(({
    paused: "Collection paused", "host-stale": "Collector offline", "base-not-checked-out": "Checkout unavailable",
  })[snapshot.notRunning] ?? "Collection stopped");
  return { id: r.project.id, name: r.project.name, host: r.replica.host, source,
    at, stored, cards, warnings, fallback, truncated: r.truncated };
}

export function decode(stdout, source, now = Date.now()) {
  const reports = [], errors = [];
  const all = JSON.parse(stdout);
  for (const entry of list(all, 100)) {
    try { reports.push(report(entry, source, now)); }
    catch { errors.push((text(entry?.project?.name) || "Project") + " unavailable"); }
  }
  return { reports, errors };
}

export function combine(accounts, previous = []) {
  const groups = new Map(), issues = [];
  for (const { reports, errors, source } of accounts) {
    for (const message of errors) issues.push((source ?? "This computer") + " · " + message);
    for (const r of reports) {
      if (!groups.has(r.id)) groups.set(r.id, []);
      groups.get(r.id).push(r);
    }
  }
  const projects = [];
  for (const entries of groups.values()) {
    entries.sort((a, b) => (b.stored || 0) - (a.stored || 0) || Number(a.fallback) - Number(b.fallback) ||
      Number(a.truncated) - Number(b.truncated) || b.at - a.at);
    const first = entries[0];
    if (first.fallback && !Number.isFinite(first.stored)) {
      const last = previous.find(p => p.id === first.id && Number.isFinite(p.stored));
      if (last) {
        projects.push({ ...last, peers: [], warnings: ["No verified update · showing last known list"] });
        continue;
      }
    }
    const warnings = [...first.warnings];
    const signature = r => JSON.stringify(r.cards.map(c => [c.id, c.phase, c.seen, c.title, c.needsOwner]));
    if (entries.slice(1).some(r => r.stored === first.stored && r.truncated === first.truncated &&
      signature(r) !== signature(first))) warnings.push("Replicas disagree");
    const peers = entries.filter(r => r.stored === first.stored && !r.fallback);
    projects.push({ ...first, warnings, peers, sources: entries.map(r => r.source) });
  }
  for (const p of previous) {
    if (!groups.has(p.id) && accounts.some(a => a.source === p.source && a.errors.length)) {
      projects.push({ ...p, peers: [], warnings: ["Offline · last known snapshot"] });
    }
  }
  projects.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  for (const p of projects) {
    p.label = projects.some(other => p !== other && p.name === other.name)
      ? p.name + " · " + (p.source ?? "local") : p.name;
  }
  return { projects, issues };
}

// Capture the selection before the asynchronous poll. Never infer a project from a VM alone.
export function tabContext(space, panes, terminals) {
  const tab = space?.tabs.find(item => item.active);
  if (!tab) return;
  const list = panes.filter(p => p.tab === tab.id);
  const pane = list.find(p => p.focused) ?? list.find(p => p.zoomed) ?? (list.length === 1 ? list[0] : null);
  if (!pane?.terminal) return;
  const live = terminals.find(t => t.address === pane.terminal && t.state === "live");
  return {
    machine: space.machine, id: live?.labels?.["operator.projectId"], name: live?.labels?.["operator.project"],
    folder: pane.cwd?.split(/[\\/]/).filter(Boolean).pop(), space: space.name,
  };
}

export function initialProject(context, projects) {
  if (!context) return null;
  const candidates = projects.filter(p => p.sources.includes(context.machine));
  const matches = context.id ? candidates.filter(p => p.id === context.id)
    : context.name ? candidates.filter(p => p.name === context.name)
    : candidates.filter(p => p.name === context.folder || p.name === context.space);
  return matches.length === 1 && Number.isFinite(matches[0].stored) ? matches[0].id : null;
}

// Color is a visual hint only. Session routing still requires an exact live binding.
export function projectColors(projects, spaces, swatches, theme) {
  const result = new Map();
  for (const p of projects) {
    const matches = spaces.filter(s => p.sources.includes(s.machine) && s.name === p.name);
    if (matches.length !== 1) continue;
    const token = swatches[matches[0].id];
    const color = /^ansi[1-6]$/.test(token) ? theme[token] : token;
    if (typeof color === "string" && /^#[0-9a-f]{6}$/i.test(color)) result.set(p.id, color);
  }
  // The same project can have several replicas and no space named after it.
  const palette = ["#2583C5", "#0A957D", "#B55B95", "#7362C4", "#B57418", "#47844B"];
  for (const p of projects) {
    if (!result.has(p.id)) result.set(p.id, palette[parseInt(p.id.slice(-8), 16) % palette.length]);
  }
  return result;
}

const opts = (on, home) => ({ on, timeout: 15000, ...(on === null ? { cwd: home } : {}) });

export async function collect(machines, exec, home, active, previous) {
  const pending = [...machines], accounts = [];
  async function worker() {
    while (pending.length && active()) {
      const { name: source, layout } = pending.shift();
      const failed = message => accounts.push({ source, reports: [], errors: [message] });
      if (layout !== "ready") { failed("Connection unavailable"); continue; }
      try {
        const res = await exec("operator", ["tasks", "--all", "--limit", "1000", "--json"], opts(source, home));
        if (res.code !== 0) { failed("Tasks unavailable"); continue; }
        accounts.push({ source, ...decode(res.stdout, source) });
      } catch { failed("Tasks unavailable"); }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return combine(accounts, previous);
}

export async function detail(project, item, exec, home) {
  const res = await exec("operator", ["task", "--json", "--", project.id, item.id], opts(project.source, home));
  requireField(res.code === 0);
  const r = JSON.parse(res.stdout);
  const fresh = report({ ...r, tasks: [r.task], truncated: false }, project.source, Date.now());
  requireField(!fresh.fallback && fresh.id === project.id && fresh.host === project.host && fresh.cards[0].id === item.id &&
    fresh.stored === project.stored);
  return { ...fresh.cards[0], description: text(r.task.description?.replace?.(/[\r\n\t]+/g, " "), 2000) };
}

export function paneFor(project, s, terminals, agents) {
  const t = s.terminal;
  if (!t || !/^t[a-z0-9]+$/.test(t.address) || project.warnings.length ||
    Date.now() - project.stored > 15 * 60000) return;
  const routes = project.peers.filter(r => r.host === t.host);
  if (routes.length !== 1) return;
  const source = routes[0].source;
  const address = source === null ? t.address : source + "/" + t.address;
  const live = terminals.filter(v => v.address === address && v.state === "live");
  const labels = live[0]?.labels;
  if (live.length !== 1 || labels?.["operator.projectId"] !== project.id ||
    labels["operator.workflow"] !== s.workflow || labels["operator.subject"] !== s.subject) return;
  const matches = agents.filter(a => a.address === address);
  return matches.length === 1 ? matches[0].pane : undefined;
}
