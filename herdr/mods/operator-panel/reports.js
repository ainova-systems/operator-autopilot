// Only project display fields and identities. Never retain subjects, transcripts or command output.
const name = value => typeof value === "string" && /^[\w./:@-]{1,128}$/.test(value) ? value : null;
const count = n => Number.isSafeInteger(n) && n >= 0;
const time = value => typeof value === "string" ? Date.parse(value) : NaN;
// Operator scrubs these fields. Drop suspect content again before rendering as plain text.
function detail(value) {
  if (typeof value !== "string") return null;
  const clean = value.replace(/[\x00-\x1f\x7f-\x9f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, " ")
    .replace(/\s+/g, " ").trim();
  if (!clean || /password|secret|bearer|private key|api[_ -]?key|token|authorization|cookie|:\/\/|[A-Za-z0-9_=-]{32,}|traceback|stack trace/i.test(clean)) return null;
  return clean.length > 300 ? clean.slice(0, 299) + "…" : clean;
}

function delay(value) {
  const match = typeof value === "string" && /^([\w.-]+|available provider) usage limit until ([\dT.:Z-]+)$/.exec(value);
  if (match && Number.isFinite(time(match[2]))) return { provider: match[1], until: time(match[2]) };
  return null;
}

function requireField(value) {
  if (!value) throw Error("Invalid status");
  return value;
}

// Older snapshots describe only the oldest assignment. Never turn reasons into slot counts.
function reservationDetails({ held, heldBy }) {
  const kinds = new Set();
  const add = k => kinds.add(["wait", "queued", "hold", "tab"].includes(k) ? k : "unknown");
  for (const reason of held?.reasons ?? []) add(reason?.kind);
  const oldestReasons = [...kinds].sort().join(",");
  if (heldBy !== undefined) {
    if ((heldBy === null) !== (held === null)) return null;
    if (heldBy !== null) {
      const { subjects, groups, truncated } = heldBy;
      if (!count(subjects) || !subjects || !Array.isArray(groups) ||
          groups.length !== Math.min(subjects, 10) || truncated !== (subjects > groups.length)) return null;
      for (const group of groups) {
        const values = group?.kinds;
        if (!values || typeof values !== "object" || Array.isArray(values) || !Object.keys(values).length) return null;
        for (const [kind, n] of Object.entries(values)) {
          if (!count(n) || !n) return null;
          add(kind);
        }
      }
    }
  }
  return { oldestReasons, reasons: [...kinds].sort(), subjects: heldBy?.subjects ?? null, truncated: heldBy?.truncated ?? false };
}

// Operator owns allocation. Validate the additive schema before showing any counts.
// Manual and temporary slots must never inflate the regular pool's free count.
function allocation(slots, totals, machines) {
  if (totals === undefined) return null;
  const invalid = { invalid: true };
  if (totals?.total !== slots.length || slots.length > 200) return invalid;
  const counts = { free: 0, running: 0, held: 0, unavailable: 0 };
  const members = new Set(), groups = new Map();
  for (const s of slots) {
    const { state, manual, onDemand, held } = s;
    const pool = name(s.pool), member = name(s.member);
    const host = s.host === null ? null : machines.find(m => m.host === s.host);
    const id = JSON.stringify([pool, member]);
    if (!pool || !member || members.has(id) || host === undefined ||
        typeof manual !== "boolean" || typeof onDemand !== "boolean" ||
        !Object.hasOwn(counts, state) || (state === "running") !== Boolean(s.job) ||
        (state === "free" && (held !== null || host?.paused || host?.stale)) ||
        (state === "held" && !held?.reasons?.length) ||
        (held !== null && !Array.isArray(held?.reasons))) return invalid;
    members.add(id);
    counts[state]++;
    const kind = manual ? "manual" : onDemand ? "temporary" : "regular";
    const group = groups.get(kind) ?? { kind, free: 0, running: 0, held: 0, unavailable: 0, slots: [] };
    group[state]++;
    const details = reservationDetails(s);
    if (!details) return invalid;
    group.slots.push({ pool, member, host: host?.host ?? null, state, ...details });
    groups.set(kind, group);
  }
  if (Object.keys(counts).some(k => counts[k] !== totals[k])) return invalid;
  const result = ["regular", "manual", "temporary"].flatMap(k => groups.get(k) ?? []);
  for (const group of result) group.slots.sort((a, b) => a.pool.localeCompare(b.pool) || a.member.localeCompare(b.member));
  return { groups: result, capped: slots.length === 200 };
}

// During a rolling upgrade only some connections supply heldBy. Compare the shared
// fields of each sorted member, then retain the more detailed reservation when available.
function mergeAllocations(a, b) {
  const invalid = { invalid: true };
  if (!a || !b) return a === b ? null : invalid;
  if (a.invalid || b.invalid || a.groups.length !== b.groups.length) return invalid;
  const groups = [];
  for (const [index, group] of a.groups.entries()) {
    const peer = b.groups[index];
    if (group.kind !== peer.kind || group.slots.length !== peer.slots.length) return invalid;
    const slots = [];
    for (const [i, slot] of group.slots.entries()) {
      const other = peer.slots[i];
      if (slot.pool !== other.pool || slot.member !== other.member || slot.host !== other.host ||
          slot.state !== other.state || slot.oldestReasons !== other.oldestReasons) return invalid;
      if (slot.subjects !== null && other.subjects !== null &&
          (slot.subjects !== other.subjects || slot.truncated !== other.truncated ||
           slot.reasons.join(",") !== other.reasons.join(","))) return invalid;
      slots.push(slot.subjects === null ? other : slot);
    }
    groups.push({ ...group, slots });
  }
  return { ...a, groups };
}

function snapshot(entry, source, now) {
  const { project, hosts, attention, queue, failures, slots, providers, root } = entry;
  const at = time(entry.at);
  requireField(entry.schema === 1 && name(project.name) && name(project.state) &&
    Array.isArray(project.hosts) && Array.isArray(hosts) && hosts.length &&
    count(queue.count) && count(queue.deferred) && queue.deferred <= queue.count && count(attention.waits.count) &&
    count(failures.lastDay) && Number.isFinite(at));
  const jobs = new Map(), blocked = new Map();
  for (const slot of slots) {
    if (slot.job === null) continue;
    const job = slot.job;
    jobs.set(requireField(name(job.id)), {
      provider: name(job.provider),
      pool: name(slot.pool), member: name(slot.member), operation: name(job.operation),
      host: name(slot.host), started: time(job.startedAt), agent: name(job.agent),
    });
  }
  for (const job of attention.blocked) {
    blocked.set(requireField(name(job.id)), { host: name(job.host) });
  }
  const waits = new Map(attention.waits.items.map(w => [requireField(name(w.id)),
    { question: detail(w.question), since: time(w.createdAt) }]));
  const members = project.hosts.map(h => requireField(name(h))).sort();
  const primary = name(project.primary);
  const machines = hosts.map(h => ({
    host: requireField(name(h.host)), primary: Boolean(primary && h.host === primary),
    paused: Boolean(h.paused || entry.paused), at: time(h.at), version: name(h.version),
    freeBytes: count(h.disk?.freeBytes) ? h.disk.freeBytes : null,
    errors: count(h.errorsLastHour) ? h.errorsLastHour : null,
    stale: h.reported !== true || h.stale !== false || !Number.isFinite(time(h.at)),
  })).sort((a, b) => Number(b.primary) - Number(a.primary));
  const identity = JSON.stringify([project.name, project.state, primary, members]);
  // Schema 1 omits the state namespace. Require matching work IDs as independent evidence.
  const shared = project.state === "ainoflow" && primary && members.includes(primary) && members.length > 1;
  const evidence = new Set([...jobs.keys(), ...blocked.keys(), ...waits.keys(),
    name(queue.oldest?.id), ...failures.recent.map(f => name(f.id))].filter(Boolean));
  return {
    source, at, identity, shared, evidence, title: project.name, machines,
    stale: Math.abs(now - at) > 90000 || machines.every(h => h.stale),
    jobs, blocked, waits, waiting: attention.waits.count, queued: queue.count, deferred: queue.deferred,
    allocation: allocation(slots, entry.slotTotals, machines),
    oldestId: name(queue.oldest?.id), oldestDelay: delay(queue.oldest?.waitingFor), failed: failures.lastDay,
    recent: failures.recent.slice(0, 5).map(f => ({
      host: name(f.host), at: time(f.finishedAt), reason: detail(f.reason),
    })),
    chatHost: root.configured && root.communication?.recorded ? name(root.communication.host) : null,
    undelivered: count(root.inbox?.undelivered) ? root.inbox.undelivered : null,
    cooldowns: providers.map(p => ({ provider: name(p.provider), until: time(p.until), host: name(p.host) })),
  };
}

export function decode(text, source, now = Date.now()) {
  const reports = [], issues = [];
  const entries = JSON.parse(text);
  requireField(Array.isArray(entries));
  if (!entries.length) issues.push("No registered projects");
  for (const entry of entries) {
    const title = name(entry?.project?.name ?? entry?.project) ?? "Project";
    if (entry && typeof entry === "object" && "error" in entry) {
      const missing = typeof entry.error === "string" && /manifest|operator\.ya?ml/i.test(entry.error) &&
        /ENOENT|not found|does not exist|no such file|missing/i.test(entry.error);
      issues.push(title + (missing ? " · manifest missing" : " · registration error"));
      continue;
    }
    try { reports.push(snapshot(entry, source, now)); }
    catch { issues.push(title + " · invalid report"); }
  }
  return { source, reports, issues };
}

function signature(report) {
  return JSON.stringify([report.queued, report.deferred, report.waiting, report.failed, [...report.jobs.keys()].sort(),
    [...report.blocked.keys()].sort(), [...report.waits.keys()].sort()]);
}

export function summarize(accounts) {
  const projects = [], issues = [];
  const reports = accounts.flatMap(account => {
    for (const issue of account.issues) issues.push({ source: account.source, issue });
    return account.reports;
  }).sort((a, b) => Number(a.stale) - Number(b.stale) || b.at - a.at);
  for (const r of reports) {
    const match = r.shared && projects.find(p => p.identity === r.identity && p.shared &&
      [...r.evidence].some(id => p.evidence.has(id)));
    if (match) {
      if (!match.sources.includes(r.source)) match.sources.push(r.source);
      if (signature(match) !== signature(r)) match.conflict = true;
      if (!r.stale) match.allocation = mergeAllocations(match.allocation, r.allocation);
      if (r.stale) issues.push({ source: r.source, issue: r.title + " · stale report" });
      continue;
    }
    projects.push({ ...r, sources: [r.source] });
  }
  for (const p of projects) {
    p.sources.sort();
    p.key = JSON.stringify([p.identity, p.sources]);
    // A shared Operator report can list peers. Only the matching connection can measure its own VM.
    p.machines = p.machines.map(m => {
      const samples = accounts.filter(a => p.sources.includes(a.source) && a.host === m.host);
      const sample = samples.length === 1 ? samples[0] : null;
      return { ...m, key: p.key + "/host/" + m.host, connection: sample?.source ?? null, memory: sample?.memory ?? null };
    });
  }
  issues.sort((a, b) => String(a.source).localeCompare(String(b.source)));
  const attention = p => p.stale || p.conflict || p.blocked.size > 0 || p.waiting > 0 ||
    p.failed > 0 || p.cooldowns.length > 0 || p.undelivered > 0 || p.machines.some(h => h.stale || h.paused || h.errors);
  projects.sort((a, b) => Number(attention(b)) - Number(attention(a)) ||
    b.waiting - a.waiting || a.title.localeCompare(b.title));
  return { projects, issues };
}

export function questionCount(projects) {
  return projects.reduce((n, p) => n + (p.stale || p.conflict ? 0 : p.waiting), 0);
}

// Herdr observes whole accounts. A terminal in a project folder need not be an Operator run.
export function connections(projects, machines, spaces, agents) {
  const managed = new Set(projects.flatMap(p => p.machines.map(m => m.connection)).filter(Boolean));
  const accounts = new Map(spaces.map(s => [s.id, s.machine]));
  return machines.filter(m => managed.has(m.name)).map(({ name: source, layout }) => {
    const states = new Map();
    if (layout === "ready") {
      for (const a of agents) {
        if (accounts.get(a.space) !== source) continue;
        const status = ["working", "blocked", "done", "idle", "error"].includes(a.status) ? a.status : "unknown";
        states.set(status, (states.get(status) ?? 0) + 1);
      }
    }
    return { source, layout, states };
  });
}

export function readMemory(text, at = Date.now()) {
  const fields = new Map();
  for (const line of text.split(/\r?\n/)) {
    const match = /^(MemTotal|MemAvailable|MemFree):\s+(\d+)\s+kB\s*$/.exec(line);
    if (!match) continue;
    const bytes = Number(match[2]) * 1024;
    if (!count(bytes) || fields.has(match[1])) return null;
    fields.set(match[1], bytes);
  }
  const total = fields.get("MemTotal"), available = fields.get("MemAvailable"), free = fields.get("MemFree");
  if (!total || fields.size !== 3 || available > total || free > total) return null;
  return { at, total, used: total - available, available, free };
}

export async function collect(machines, exec, home, visible) {
  const pending = [...machines], accounts = [];
  async function worker() {
    while (pending.length && visible()) {
      const { name: source, layout } = pending.shift();
      const issue = message => accounts.push({ source, reports: [], issues: [message] });
      if (layout !== "ready") { issue(layout === "loading" ? "Connecting" : "Unreachable"); continue; }
      // Leaving remote cwd unset selects the account home. Never resolve a manifest from an open checkout.
      const options = { on: source, timeout: 12000, ...(source === null ? { cwd: home } : {}) };
      let version;
      try {
        const v = await exec("operator", ["--version"], options);
        version = v.code === 0 && v.stdout.trim();
        if (!version || !/^\d+\.\d+\.\d+$/.test(version)) { issue("CLI unavailable"); continue; }
        if (/^0\.(?:[0-9]|1[0-8])\./.test(version)) { issue("CLI " + version + " · no status API"); continue; }
        if (!visible()) return;
        const result = await exec("operator", ["status", "--all", "--json"], options);
        if (result.code !== 0) { issue("Status failed"); continue; }
        const account = decode(result.stdout, source);
        accounts.push(account);
        if (source !== null && account.reports.length && visible()) {
          try {
            const memory = await exec("cat", ["/proc/sys/kernel/hostname", "/proc/meminfo"], { on: source, timeout: 3000 });
            if (memory.code === 0) {
              account.host = name(memory.stdout.split(/\r?\n/, 1)[0]);
              account.memory = readMemory(memory.stdout);
            }
          } catch { /* An unsupported host still has a usable Operator report. */ }
        }
      } catch {
        issue(version ? "Status unavailable" : "CLI unavailable");
      }
    }
  }
  await Promise.all([worker(), worker(), worker()]);
  return summarize(accounts);
}
