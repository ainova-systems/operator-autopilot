// Compatibility adapter for Operator 0.20. Project bindings stay on this computer.
// Filter inside the account. Never send input bodies, transcripts or session IDs to Desktop.
// Script text is fixed. No shell, command from settings or code interpolation.
export const projection = String.raw`
const { execFileSync } = require("node:child_process");
const [project, repository, section, config] = process.argv.slice(1);
const rules = JSON.parse(config);
function read(program, args) {
  return execFileSync(program, args, { encoding: "utf8", timeout: 8000, maxBuffer: 8 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"] });
}
try {
  const origin = read("/usr/bin/git", ["remote", "get-url", "origin"]).trim();
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?$/.exec(origin);
  if (!repo || repo[1] !== repository) process.exit(2);
  const questions = section === "questions";
  const options = ["--manifest", "./operator.yaml", "--json"];
  const items = JSON.parse(read("operator", questions ? ["waits", ...options] : ["jobs", "--status", "queued", ...options]));
  if (!Array.isArray(items) || items.some(i => i.project !== project || i.status !== (questions ? "open" : "queued"))) process.exit(2);
  let tabs = [];
  try { tabs = JSON.parse(read("operator", ["tabs", ...options])); } catch {}
  const list = items.slice(0, 100).map(i => {
    const refs = rules.flatMap(r => {
      const n = i.input?.[r.field];
      return Number.isSafeInteger(n) && n > 0 && i.subject === r.prefix + n ? [{ type: r.type, number: n }] : [];
    });
    const matches = Array.isArray(tabs) && i.subject && i.workflow ? tabs.filter(t =>
      t.subject === i.subject && t.workflow === i.workflow && (!i.member || t.member === i.member) &&
      t.tabId === t.paneId && /^t[a-z0-9]+$/i.test(t.paneId)) : [];
    const exact = matches.filter(t => t.jobId && t.jobId === (questions ? i.jobId : i.id));
    const tab = exact.length === 1 ? exact[0] : matches.length === 1 ? matches[0] : null;
    return { id: i.id, ref: refs.length === 1 ? refs[0] : null,
      until: i.quotaWait?.until ?? i.notBefore,
      tab: tab && { address: tab.paneId, host: tab.host, workspace: tab.workspaceId,
        subject: tab.subject, operation: tab.operation } };
  });
  process.stdout.write(JSON.stringify({ total: items.length, list }));
} catch { process.exit(2); }
`;

const safeId = value => typeof value === "string" && /^[\w./:@-]{1,128}$/.test(value);
function binding(project, settings) {
  if (!Array.isArray(settings)) return;
  const hits = settings.filter(s => s?.project === project.title && s.source &&
    project.machines.some(m => !m.stale && m.connection === s.source));
  if (hits.length !== 1) return;
  const b = hits[0];
  if (!/^[\w-]+\/[\w.-]+$/.test(b.repository) || /\/\.{1,2}$/.test(b.repository) ||
      !/^\/[\w./-]+$/.test(b.cwd) || b.cwd.split("/").includes("..") ||
      !Array.isArray(b.refs) || b.refs.length > 4 || !b.refs.every(r =>
        ["pull", "issues"].includes(r.type) && /^\w{1,32}$/.test(r.field) && /^[\w:-]{1,32}$/.test(r.prefix))) return;
  return b;
}

export async function lookup(p, section, settings, exec) {
  const b = binding(p, settings);
  if (!b || p.stale || p.conflict || !["questions", "queue"].includes(section)) return [];
  const result = await exec("/usr/bin/node", ["-e", projection, "--", p.title, b.repository, section, JSON.stringify(b.refs)],
    { on: b.source, cwd: b.cwd, timeout: 18000 });
  if (result.code !== 0) return [];
  const { total, list } = JSON.parse(result.stdout);
  const questions = section === "questions";
  if (!Array.isArray(list) || list.length > 100 || total !== (questions ? p.waiting : p.queued) ||
      new Set(list.map(i => i.id)).size !== list.length ||
      (!questions && !list.some(i => i.id === p.oldestId))) return [];
  return list.flatMap(({ id, ref, tab, until }) => {
    if (!safeId(id) || (questions && !p.waits.has(id))) return [];
    const item = { id, until: typeof until === "string" ? Date.parse(until) : NaN };
    if (ref && b.refs.some(r => r.type === ref.type) && Number.isSafeInteger(ref.number) && ref.number > 0) {
      item.label = (ref.type === "pull" ? "PR #" : "Issue #") + ref.number;
      item.url = "https://github.com/" + b.repository + "/" + ref.type + "/" + ref.number;
    }
    const host = tab && p.machines.find(m => m.host === tab.host && m.connection && !m.stale);
    if (host && /^t[a-z0-9]+$/i.test(tab.address) && safeId(tab.workspace) && safeId(tab.subject) && safeId(tab.operation)) {
      item.target = { address: host.connection + "/" + tab.address, project: p.title,
        workspace: tab.workspace, title: tab.subject + " op:" + tab.operation };
    }
    return item.url || item.target ? [item] : [];
  });
}

// The tab record supplies the address. Labels guard against a closed or repurposed terminal.
export function targetPane(target, terminals, agents) {
  if (!target) return;
  const live = terminals.find(t => t.address === target.address && t.state === "live");
  const labels = live?.labels;
  if (labels?.["operator.project"] !== target.project || labels["operator.workspace"] !== target.workspace ||
      labels["operator.title"] !== target.title) return;
  const matches = agents.filter(a => a.address === target.address);
  return matches.length === 1 ? matches[0].pane : undefined;
}
