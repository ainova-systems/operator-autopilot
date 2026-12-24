import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { collect, connections, decode, readMemory, summarize, questionCount } from "./reports.js";
import { lookup, projection, targetPane } from "./navigation.js";
import { readWorkspaces, resolveFocus, selection, workspaceQuery } from "./context.js";
import { checkSync, syncQuery } from "./sync.js";

const now = Date.now();
const at = new Date(now).toISOString();
function report() {
  return {
    schema: 1, at, project: { name: "example", primary: "one", hosts: ["one", "two"], state: "ainoflow" },
    root: { configured: true, communication: { recorded: true, host: "one" } },
    hosts: ["one", "two"].map(host => ({ host, reported: true, stale: false, at, version: "1" })),
    slots: [{ host: "two", job: { id: "job1", workflow: "launch", operation: "run", startedAt: at,
      provider: "test", subject: "private", lastMessage: "private" } }, { job: null }],
    attention: { waits: { count: 25, items: [{ id: "wait1", createdAt: at, workflow: "check", question: "Proceed?" }] },
      blocked: [{ id: "job1", operation: "run", lastMessage: "private" }] },
    queue: { count: 4, deferred: 1 }, failures: { lastDay: 3, recent: [] }, providers: [],
  };
}
const account = (source, ...items) => decode(JSON.stringify(items), source, now);

test("shared job and wait IDs contribute once, newest counts win, disagreements surface", () => {
  const first = report(), second = report();
  first.at = new Date(now - 1000).toISOString();
  first.queue.count = 8;
  second.project.hosts.reverse();
  second.hosts.reverse();
  second.slots.push(second.slots[0]);
  const { projects } = summarize([account("a", first), account("b", second)]);
  assert.equal(projects.length, 1);
  assert.equal(projects[0].conflict, true);
  assert.equal(projects[0].machines[0].host, "one");
  assert.equal(projects[0].machines[0].primary, true);
  assert.equal(questionCount(projects), 0);
  assert.equal(projects[0].queued, 4);
  assert.equal(projects[0].jobs.size, 1);
  assert.equal(projects[0].blocked.size, 1);
  assert.equal(projects[0].failed, 3);
  assert.equal(questionCount(summarize([account("a", second), account("b", second)]).projects), 25);
  assert.equal(projects[0].waits.size, 1);
  assert.equal(projects[0].chatHost, "one");
});

test("unrelated namesakes stay separate and stale reports do not count", () => {
  const second = report(), third = report();
  second.project.state = "file";
  second.hosts.forEach(h => h.stale = true);
  third.slots[0].job.id = "different";
  third.attention.blocked[0].id = "different";
  third.attention.waits.items[0].id = "independent";
  third.at = new Date(now - 100000).toISOString();
  const { projects } = summarize([account("a", report()), account("b", second), account("c", third)]);
  assert.equal(projects.length, 3);
  assert.equal(questionCount(projects), 25);
});

test("retain good projects alongside errors without retaining raw messages", () => {
  const result = account("a", { project: { name: "demo" }, error: "ENOENT private/ operator.yaml" },
    { project: "legacy", error: "private" }, { schema: 2 }, report());
  assert.equal(result.issues.length, 3);
  assert.equal(result.issues[0], "demo · manifest missing");
  assert.equal(result.reports.length, 1);
  assert.ok(!JSON.stringify(result, (_, v) => v instanceof Map ? [...v] : v).includes("private"));
  assert.equal(account("b").issues[0], "No registered projects");
});

test("bounded read-only collection distinguishes unsupported, missing and unreachable accounts", async () => {
  const targets = ["a", "old", "missing", "offline", "empty", "broken"].map(name =>
    ({ name, layout: name === "offline" ? "unavailable" : "ready" }));
  const calls = [];
  const exec = async (command, args, { on, timeout }) => {
    calls.push({ command, args, on, timeout });
    if (command === "cat") throw Error("unsupported");
    if (on === "missing") throw Error("not found");
    if (args[0] === "--version") return { code: 0, stdout: on === "old" ? "0.18.0" : "0.20.0" };
    if (on === "broken") return { code: 1 };
    return { code: 0, stdout: JSON.stringify(on === "empty" ? [] : [report()]) };
  };
  const result = await collect(targets, exec, "/local", () => true);
  assert.equal(result.projects.length, 1);
  assert.equal(result.issues.length, 5);
  assert.equal(result.projects[0].machines[0].memory, null);
  assert.equal(calls.filter(c => c.command === "cat").length, 1);
  for (const { command, args, on, timeout } of calls) {
    if (command === "cat") {
      assert.equal(on, "a");
      assert.equal(timeout, 3000);
      assert.deepEqual(args, ["/proc/sys/kernel/hostname", "/proc/meminfo"]);
      continue;
    }
    assert.equal(command, "operator");
    assert.notEqual(on, "offline");
    assert.ok(timeout > 0);
    if (args[0] !== "--version") {
      assert.notEqual(on, "old");
      assert.deepEqual(args, ["status", "--all", "--json"]);
    }
  }
  calls.length = 0;
  await collect(targets, exec, "/local", () => false);
  assert.equal(calls.length, 0);
});

const meminfo = "MemTotal: 8388608 kB\nMemFree: 1048576 kB\nMemAvailable: 3145728 kB\n";

test("available RAM accounts for reclaimable memory and incomplete samples stay unknown", () => {
  const gib = 1024 ** 3;
  assert.deepEqual(readMemory(meminfo, now), { at: now, total: 8*gib, used: 5*gib, free: gib, available: 3*gib });
  for (const invalid of ["", meminfo.replace("MemAvailable", "Cached"), meminfo + meminfo,
    meminfo.replace("3145728", "9999999"), meminfo.replace("kB", "MB")]) assert.equal(readMemory(invalid), null);
});

test("shared projects join RAM by confirmed host and reporting source, never by order", async () => {
  const targets = ["a", "b", "unrelated"].map(name => ({ name, layout: "ready" }));
  const exec = async (command, args, { on }) => {
    if (command === "cat") return { code: 0, stdout: (on === "a" ? "two" : "one") + "\n" +
      meminfo.replace("1048576", on === "b" ? "0" : "1048576") };
    const entry = report();
    if (on === "unrelated") entry.project.name = "other";
    return { code: 0, stdout: args[0] === "--version" ? "0.20.2" : JSON.stringify([entry]) };
  };
  const { projects } = await collect(targets, exec, "/local", () => true);
  const [one, two] = projects.find(p => p.title === "example").machines;
  assert.equal(one.connection, "b");
  assert.equal(one.memory.free, 0);
  assert.equal(two.connection, "a");
  assert.equal(two.memory.free, 1024 ** 3);
  const missing = await collect(targets.slice(0, 1), exec, "/local", () => true);
  assert.equal(missing.projects[0].machines[0].memory, null);
});

test("only verified Operator VMs contribute Herdr sessions, with no cross-account counts", () => {
  const projects = [{ machines: [{ connection: "a" }, { connection: "b" }, { connection: null }] }];
  const rows = connections(projects, [{ name: null, layout: "ready" }, { name: "other", layout: "ready" }, { name: "a", layout: "ready" },
    { name: "b", layout: "unavailable" }], [{ id: "1", machine: null }, { id: "a/1", machine: "a" },
    { id: "b/1", machine: "b" }], [{ space: "1", status: "done" }, { space: "a/1", status: "working" },
    { space: "b/1", status: "working" }, { space: "missing", status: "working" }]);
  assert.deepEqual(rows.map(r => r.source), ["a", "b"]);
  assert.deepEqual(rows.map(r => [...r.states]), [[["working", 1]], []]);
});

test("zero runs cannot establish availability, even when every member has a null job", () => {
  const entry = report();
  entry.slots = Array.from({ length: 12 }, () => ({ job: null }));
  entry.attention.blocked = [];
  const [p] = account("a", entry).reports;
  assert.equal(p.jobs.size, 0);
  for (const field of ["busy", "free", "slots", "available"]) assert.ok(!(field in p));
  entry.queue.deferred = 5;
  assert.equal(account("a", entry).reports.length, 0);
});

function allocationReport() {
  const entry = report();
  const base = { pool: "pool", host: "one", onDemand: false, manual: false, job: null, held: null };
  entry.slots = [
    { ...base, member: "a", state: "held", held: { subject: "private",
      reasons: [{ kind: "wait", id: "private" }, { kind: "wait" }, { kind: "queued" }] } },
    { ...base, member: "b", state: "held", held: { subject: null, reasons: [{ kind: "unknown" }] } },
    { ...base, member: "c", state: "running", job: entry.slots[0].job, host: "two" },
    { ...base, member: "d", state: "free", manual: true },
    { ...base, member: "e", state: "unavailable", onDemand: true },
  ];
  entry.slotTotals = { total: 5, free: 1, running: 1, held: 2, unavailable: 1 };
  return entry;
}

test("operator slot states count once across hosts and separate manual and temporary slots", () => {
  const first = allocationReport(), second = allocationReport();
  second.slots.reverse();
  const { projects } = summarize([account("a", first), account("b", second)]);
  assert.equal(projects.length, 1);
  const [regular, manual, extra] = projects[0].allocation.groups;
  assert.deepEqual([regular.kind, regular.slots.length, regular.free, regular.running, regular.held],
    ["regular", 3, 0, 1, 2]);
  assert.deepEqual(regular.slots[0].reasons, ["queued", "wait"]);
  assert.deepEqual(regular.slots[1].reasons, ["unknown"]);
  assert.equal(manual.free, 1);
  assert.equal(extra.unavailable, 1);
  assert.ok(!JSON.stringify(projects[0].allocation).includes("private"));
});

test("mixed Operator versions agree on slots even when only one reports all assignments", () => {
  const legacy = allocationReport(), current = allocationReport();
  current.slots[0].heldBy = { subjects: 2, groups: [
    { kinds: { queued: 1, wait: 2 } }, { kinds: { tab: 1 } },
  ], truncated: false };
  current.slots[1].heldBy = { subjects: 1, groups: [{ kinds: { unknown: 1 } }], truncated: false };
  for (const slot of current.slots.slice(2)) slot.heldBy = null;
  legacy.slots.reverse();
  for (const [a, b] of [[legacy, current], [current, legacy]]) {
    const { projects } = summarize([account("a", a), account("b", b)]);
    assert.equal(projects.length, 1);
    assert.ok(!projects[0].allocation.invalid);
    const [regular, manual] = projects[0].allocation.groups;
    assert.equal(regular.held, 2);
    assert.equal(manual.free, 1);
    assert.equal(regular.slots[0].subjects, 2);
    assert.deepEqual(regular.slots[0].reasons, ["queued", "tab", "wait"]);
  }
  const changed = structuredClone(current);
  changed.slots[0].heldBy.groups[1].kinds = { hold: 1 };
  assert.ok(summarize([account("a", legacy), account("b", current), account("c", changed)]).projects[0].allocation.invalid);
  const moved = allocationReport();
  moved.slots[0].state = "free";
  moved.slots[0].held = null;
  moved.slots[3].state = "held";
  moved.slots[3].held = current.slots[0].held;
  assert.ok(summarize([account("a", moved), account("b", current)]).projects[0].allocation.invalid);
});

test("multiple assignments on one slot reveal every reported reason without exposing work details", () => {
  const r = allocationReport();
  const slot = r.slots[0];
  slot.held.reasons = [{ kind: "tab" }];
  slot.heldBy = { subjects: 2, groups: [
    { kinds: { tab: 1 } }, { kinds: { wait: 1, tab: 2 }, id: "private" },
  ], truncated: false };
  const allocation = account("a", r).reports[0].allocation;
  const regular = allocation.groups[0];
  assert.equal(regular.held, 2);
  assert.deepEqual(regular.slots[0].reasons, ["tab", "wait"]);
  assert.equal(regular.slots[0].subjects, 2);
  assert.equal(regular.slots[0].truncated, false);
  assert.ok(!JSON.stringify(allocation).includes("private"));
  slot.heldBy = { subjects: 11, groups: Array(10).fill({ kinds: { tab: 1 } }), truncated: true };
  assert.equal(account("a", r).reports[0].allocation.groups[0].slots[0].truncated, true);
});

test("paused hosts keep reservation reasons while their idle slots are unavailable", () => {
  const r = allocationReport();
  for (const host of r.hosts) host.paused = true;
  for (const slot of r.slots) slot.state = "unavailable";
  r.slots[2].job = null;
  r.slotTotals = { total: 5, free: 0, held: 0, running: 0, unavailable: 5 };
  const [regular, manual, extra] = account("a", r).reports[0].allocation.groups;
  assert.deepEqual([regular.unavailable, manual.unavailable, extra.unavailable], [3, 1, 1]);
  assert.deepEqual(regular.slots[0].reasons, ["queued", "wait"]);
});

test("a contradictory or malformed reservation cannot make a slot appear free", () => {
  for (const corrupt of [
    r => r.slots[3].heldBy = { subjects: 1, groups: [{ kinds: { wait: 1 } }], truncated: false },
    r => r.slots[0].heldBy = null,
    r => r.slots[0].heldBy = { subjects: 2, groups: [{ kinds: { wait: 1 } }], truncated: false },
    r => r.slots[0].heldBy = { subjects: 1, groups: [{ kinds: { tab: -1 } }], truncated: false },
  ]) {
    const r = allocationReport();
    corrupt(r);
    assert.ok(account("a", r).reports[0].allocation.invalid);
  }
});

test("old, malformed and conflicting snapshots never invent a free slot", () => {
  assert.equal(account("a", report()).reports[0].allocation, null);
  for (const corrupt of [
    r => r.slotTotals.free++, r => delete r.slots[0].manual, r => r.slots[3].state = "other",
    r => r.slots[3].member = "a", r => r.hosts[0].paused = true, r => r.slots[0].held = null,
  ]) {
    const r = allocationReport();
    corrupt(r);
    const view = account("a", r).reports[0];
    assert.ok(view.allocation.invalid);
    assert.equal(view.waiting, 25);
  }
  const changed = allocationReport();
  changed.slots[3].manual = false;
  const data = summarize([account("a", allocationReport()), account("b", changed)]);
  assert.ok(data.projects[0].allocation.invalid);
});

test("details are bounded plain text and drop suspect content", () => {
  const entry = report();
  entry.attention.waits.items[0].question = "Should\nwe\u202e proceed? " + "yes ".repeat(120);
  entry.failures.recent = [{ reason: "secret value" }, { reason: "https://private/" }, { reason: "Timed out" }];
  const [p] = account("a", entry).reports;
  assert.match(p.waits.get("wait1").question, /^Should we proceed\?.*…$/);
  assert.equal(p.waits.get("wait1").question.length, 300);
  assert.deepEqual(p.recent.map(f => f.reason), [null, null, "Timed out"]);
});

test("the account adapter emits bounded references without exposing input or session material", () => {
  const rules = [{ type: "pull", prefix: "change-", field: "reference" }];
  const item = { id: "wait1", status: "open", project: "example", subject: "change-7",
    workflow: "public", input: { reference: 7, body: "private" }, jobId: "headless" };
  const tab = { subject: item.subject, workflow: item.workflow, paneId: "t5", tabId: "t5",
    workspaceId: "space", operation: "plan", jobId: "related", sessionId: "private", host: "one" };
  function project(tabs, number = 7, repo = "team/repo") {
    let output;
    runInNewContext(projection, {
      process: { argv: ["node", "example", "team/repo", "questions", JSON.stringify(rules)],
        stdout: { write: v => { output = v; } }, exit: () => { throw Error("rejected"); } },
      require: () => ({ execFileSync: (program, args) => {
        if (program === "/usr/bin/git") return "git@github.com:" + repo + ".git";
        assert.equal(program, "operator");
        if (args[0] === "tabs") return JSON.stringify(tabs);
        assert.equal(args.join(" "), "waits --manifest ./operator.yaml --json");
        return JSON.stringify([{ ...item, input: { ...item.input, reference: number } }]);
      } }),
    });
    assert.ok(!output.includes("private"));
    return JSON.parse(output).list[0];
  }
  assert.deepEqual(project([tab]).ref, { type: "pull", number: 7 });
  assert.equal(project([tab]).tab.address, "t5");
  assert.equal(project([tab, tab]).tab, null);
  assert.equal(project([{ ...tab, workflow: "other" }]).tab, null);
  assert.equal(project([], 8).ref, null);
  assert.throws(() => project([], 7, "other/repo"), /rejected/);
});

test("navigation validates source, project, wait or queue identity and live operator labels", async () => {
  const entry = report();
  entry.queue = { count: 1, deferred: 0, oldest: { id: "job2" } };
  entry.attention.waits.count = 1;
  const [p] = summarize([{ ...account("a", entry), host: "one" }]).projects;
  const config = { project: "example", source: "a", cwd: "/work/repo", repository: "team/repo",
    refs: [{ field: "ref", type: "issues", prefix: "item-" }] };
  let id = "wait1", calls = 0;
  const exec = async (command, args, options) => {
    calls++;
    assert.equal(command, "/usr/bin/node");
    assert.equal(args[1], projection);
    assert.equal(options.cwd, config.cwd);
    assert.equal(options.on, "a");
    return { code: 0, stdout: JSON.stringify({ total: 1, list: [{ id, ref: { type: "issues", number: 7 },
      tab: { host: "one", workspace: "work", subject: "item-7", operation: "plan", address: "t5" } }] }) };
  };
  for (const bad of [{ source: "b" }, { project: "other" }, { repository: "wrong.example/r?q" }, { cwd: "/../repo" }])
    assert.deepEqual(await lookup(p, "questions", [{ ...config, ...bad }], exec), []);
  assert.equal(calls, 0);
  const [link] = await lookup(p, "questions", [config], exec);
  assert.equal(link.url, "https://github.com/team/repo/issues/7");
  const live = { address: "a/t5", state: "live", labels: { "operator.project": "example",
    "operator.workspace": "work", "operator.title": "item-7 op:plan" } };
  const agents = [{ address: "a/t5", pane: "a/p5" }];
  assert.equal(targetPane(link.target, [live], agents), "a/p5");
  assert.equal(targetPane(link.target, [live], []), undefined);
  live.labels["operator.title"] = "item-8 op:plan";
  assert.equal(targetPane(link.target, [live], agents), undefined);
  assert.deepEqual(await lookup(p, "queue", [config], exec), []);
  id = "job2";
  assert.equal((await lookup(p, "queue", [config], exec)).length, 1);
  assert.deepEqual(await lookup(p, "questions", [config], exec), []);
});

function routing() {
  const data = summarize([{ ...account("desk", allocationReport()), host: "one" }]);
  const slot = { pool: "pool", member: "a", cwd: "/work/worker", workspace: "worktree-7" };
  const project = { title: "example", root: "/work/control", id: "p1234567890abcdef", slots: [slot] };
  const index = { on: "desk", host: "one", projects: [project] };
  const active = { on: "desk", key: "key", cwd: "/work/worker/src" };
  return { data, slot, project, index, active };
}

test("registered workspace lookup projects only local routes and rejects a different provider", async () => {
  const { project, slot } = routing();
  const m = { root: project.root, project: project.title, state: { private: "private" },
    pools: new Map([[slot.pool, { kind: "workspaces", members: [
      { name: slot.member, cwd: slot.cwd, host: "one", herdr: slot.workspace, private: "private" },
      { name: "foreign", cwd: "/foreign", host: "two", herdr: "other" },
    ] }]]) };
  let stdout = "";
  const modules = {
    "node:os": { homedir: () => "/home", hostname: () => "one" },
    "node:path": { dirname: () => "/installed", join: (...parts) => parts.join("/") },
    "node:fs": { realpathSync: file => file },
    "node:child_process": { execFileSync: () => "/bin/node_modules/@ainova-systems/operator/dist/cli.js" },
    "/installed/status.js": { serviceProjects: () => [{ project: "example", manifest: "/path" }] },
    "/installed/manifest.js": { loadManifest: () => ({ manifest: m }), isLocal: (s, host) => s.host === host },
    "/installed/tasks.js": { projectId: () => project.id },
  };
  runInNewContext(workspaceQuery, { require: key => modules[key],
    process: { exit: () => { throw Error("unexpected exit"); }, stdout: { write: v => { stdout = v; } } } });
  const routes = await readWorkspaces(async (program, args, options) => {
    assert.equal(program, "node");
    assert.deepEqual(args, ["-e", workspaceQuery]);
    assert.equal(options.on, "desk");
    assert.ok(options.timeout <= 5000);
    return { code: 0, stdout };
  }, "desk");
  assert.deepEqual(routes, routing().index);
  assert.ok(!stdout.includes("private"));
  assert.equal(await readWorkspaces(async () => ({ code: 0, stdout: "{}" }), "desk"), null);
  assert.equal(await readWorkspaces(async () => { throw Error("unavailable"); }, "desk"), null);
});

test("project and slot follow the focused pane, exact path boundaries and registered host", () => {
  const { data, active, project, index } = routing();
  const space = { id: "s", machine: "desk", name: "different", tabs: [{ id: "x", active: true }] };
  const panes = ["/work/control", active.cwd].map((cwd, i) => ({ tab: "x", pane: i, cwd, terminal: "desk/t" + i }));
  const selected = () => selection(space, panes, []);
  const focus = () => resolveFocus(selected(), data.projects, index);
  assert.equal(selected(), undefined);
  panes[0].focused = true;
  assert.equal(focus().project.title, "example");
  assert.equal(focus().slot, undefined);
  panes[0].focused = false;
  panes[1].zoomed = true;
  assert.equal(focus().slot.member, "a");
  assert.equal(focus().slot.state, "held");
  panes[1].cwd = "/work/worker-extra";
  assert.equal(focus(), undefined);
  panes[1].cwd = active.cwd;
  const terminal = { address: "desk/t1", state: "live", labels: { "operator.project": project.title,
    "operator.projectId": "p0000000000000000" } };
  assert.equal(resolveFocus(selection(space, panes, [terminal]), data.projects, index), undefined);
  assert.equal(resolveFocus({ ...active, on: "other" }, data.projects, index), undefined);
  assert.equal(resolveFocus({ ...active, title: project.title }, data.projects, null).slot, undefined);
  assert.equal(resolveFocus({ ...active, workspace: "different" }, data.projects, index).slot, undefined);
  assert.equal(resolveFocus(active, data.projects, { ...index, host: "two" }).slot, undefined);
  assert.equal(resolveFocus(active, [...data.projects, ...data.projects], index), undefined);
});

test("a conflicting or stale report cannot supply current slot activity", () => {
  const { data, active, index, slot } = routing();
  const p = data.projects[0];
  for (const bad of [{ conflict: true }, { stale: true }, { allocation: { invalid: true } },
    { machines: p.machines.map(m => ({ ...m, stale: true })) }]) {
    assert.equal(resolveFocus(active, [{ ...p, ...bad }], index).slot, undefined);
  }
  index.projects[0].slots.push({ ...slot, member: "b" });
  assert.equal(resolveFocus(active, data.projects, index).slot, undefined);
});

test("sync checks a unique registration on its reporting host, never a slot or the selected terminal", async () => {
  const project = { title: "example", sources: ["desk"] };
  const machine = { host: "one", connection: "desk" };
  const def = { title: project.title, root: "/work/root", id: "p1234567890abcdef", slots: [] };
  let host = "one", projects = [def], calls = 0, output = "current";
  const exec = async (bin, args, options) => {
    assert.equal(options.on, "desk");
    if (args[1] === workspaceQuery) return { code: 0, stdout: JSON.stringify({ host, projects }) };
    calls++;
    assert.equal(bin, "/usr/bin/node");
    assert.deepEqual(args, ["-e", syncQuery, "--", "one", def.root]);
    assert.equal(options.cwd, def.root);
    return { code: 0, stdout: output };
  };
  const check = (p = project, active = true) => checkSync(p, machine, exec, () => active);
  assert.equal((await check()).label, "Up to date");
  output = "drift";
  assert.equal((await check()).label, "Sync needed");
  output = "raw diagnostics";
  assert.equal((await check()).label, "Check failed");
  for (const flags of [{ conflict: true }, { stale: true }, { sources: ["other"] }]) {
    assert.equal((await check({ ...project, ...flags })).label, "Unverified folder");
  }
  await check(project, false);
  host = "two";
  await check();
  host = "one";
  projects = [def, def];
  await check();
  assert.equal(calls, 3);
});

test("sync requires matching CLI support, output and exit code and suppresses raw details", () => {
  const bin = "/usr/lib/node_modules/@ainova-systems/intelligence/bin/intelligence.js";
  function probe(status, value, support = true, busy = false) {
    const calls = [];
    let output;
    const modules = {
      "node:os": { hostname: () => "one" },
      "node:fs": { realpathSync: path => path, lstatSync: path =>
        path === ".intelligence/sync.lock" ? busy : { isFile: () => true, isDirectory: () => true } },
      "node:child_process": { spawnSync: (cmd, args) => {
        if (cmd === "/usr/bin/which") return { stdout: bin };
        calls.push([cmd, ...args]);
        if (args[0] === "--help") return { status: 0, stdout: support ? " sync [--check]" : " status [--check]" };
        return { status, stdout: "IS_STATUS=" + value + " IS_DETAIL=private" };
      } },
    };
    runInNewContext(syncQuery, { require: name => modules[name], process: {
      argv: ["node", "one", "/project"], cwd: () => "/project", stdout: { write: v => output = v },
    } });
    assert.deepEqual(calls, busy ? [] : support ? [[bin, "--help"], [bin, "sync", "--check"]] : [[bin, "--help"]]);
    return output;
  }
  assert.equal(probe(0, "ok"), "current");
  assert.equal(probe(2, "out-of-date"), "drift");
  assert.equal(probe(6, "needs-update"), "update");
  assert.equal(probe(4, "ahead-of-engine"), "engine");
  assert.equal(probe(2, "ok"), "failed");
  assert.equal(probe(0, "unknown"), "failed");
  assert.equal(probe(0, "ok", false), "unsupported");
  assert.equal(probe(0, "ok", true, true), "busy");
});

test("sync is manual, single-flight and discards late results after a terminal change", async () => {
  const data = summarize([{ ...account("desk", report()), host: "one" }]);
  const project = data.projects[0], machine = project.machines[0];
  const code = readFileSync(new URL("./main.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace("export default class", "class");
  let finish, calls = 0;
  const pending = [];
  const cx = { notify() {}, spawn(fn) { pending.push(fn(cx)); } };
  const Panel = runInNewContext(code + "\nOperatorPanel", {
    View: class {}, spaces: () => [], checking: () => true, resolveFocus, exec() {}, props: () => ({}),
    window: () => ({ visible: true }),
    layout: () => ({ id: "panel", children: [{ id: "panel-body", active: "operator-panel" }] }),
    checkSync: () => { calls++; return new Promise(resolve => finish = resolve); },
  });
  const view = new Panel();
  view.init();
  view.summary = data;
  view.followTab(cx, true);
  assert.equal(calls, 0);
  view.checkProject(project, machine, cx);
  view.checkProject(project, machine, cx);
  assert.equal(calls, 1);
  view.activeKey = "previous terminal";
  view.followTab(cx);
  finish({ label: "Up to date" });
  await Promise.all(pending);
  assert.equal(view.checks.size, 0);
});

test("panel refresh is single-flight, stops when hidden and resumes on reopen", async () => {
  let visible = false, calls = 0;
  const spawn = [], commands = [];
  const cx = { timer: { every() {} }, notify() {}, spawn(fn) { spawn.push(fn(cx)); } };
  const code = readFileSync(new URL("./main.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace("export default class", "class");
  const Panel = runInNewContext(code + "\nOperatorPanel", {
    View: class {}, home: () => "/home", checking: () => false, exec: () => {}, props: () => ({ badgeTarget: "tab-status" }),
    window: () => ({ visible: true }), machines: () => [], spaces: () => [], questionCount, resolveFocus,
    layout: () => ({ id: "panel", hidden: !visible, children: [{ id: "panel-body", active: "operator-panel" }] }),
    run: command => commands.push(command),
    collect: async () => { calls++; return summarize([account("a", report())]); },
  });
  const view = new Panel();
  view.init({}, cx);
  assert.equal(calls, 0);
  visible = true;
  view.tick(cx);
  view.tick(cx);
  await Promise.all(spawn);
  view.tick(cx);
  assert.equal(calls, 1);
  visible = false;
  view.tick(cx);
  assert.equal(view.summary.projects.length, 0);
  visible = true;
  view.tick(cx);
  await Promise.all(spawn);
  assert.equal(calls, 2);
  assert.deepEqual(commands, ["tab-status.waits-25", "tab-status.waits-25"]);
});

test("overview stays selected on refresh but a different terminal returns to its own project", async () => {
  const { data, index, active } = routing();
  const second = { ...data.projects[0], title: "second", sources: ["other"] };
  data.projects.push(second);
  const pane = { terminal: "desk/t1", tab: "tab", pane: "pane", focused: true, cwd: active.cwd };
  const code = readFileSync(new URL("./main.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace("export default class", "class");
  const Panel = runInNewContext(code + "\nOperatorPanel", { View: class {}, spaces: () => [{
    machine: "desk", id: "s", active: true, tabs: [{ id: "tab", active: true }] }],
    panes: () => [pane], terminals: () => [], selection, resolveFocus, checking: () => true, props: () => ({}),
    theme: () => ({}), renderPanel: (_, view) => view, run() {}, questionCount });
  const view = new Panel();
  view.init();
  view.summary = data;
  view.contextRead = { on: "desk", index };
  assert.equal(view.render().projects.length, 1);
  view.render().showAll(true);
  view.summary = { ...data };
  assert.equal(view.render().projects.length, 2);
  pane.terminal = "desk/t2";
  assert.equal(view.render().projects.length, 1);
  pane.cwd = "/unrelated";
  assert.equal(view.render().projects.length, 2);
});

test("single overview discloses questions, failures and scoped delays without issuing job commands", () => {
  const handlers = new Map(), labels = [], commands = [], hints = [];
  function element() {
    let id;
    const node = new Proxy({}, { get: (_, method) => (value, fn) => {
      if (method === "id") id = value;
      if (method === "child" && typeof value === "string") labels.push(value);
      if (method === "tooltip") hints.push(value);
      if (method === "on_click") handlers.set(id, value);
      if (method === "when" && value) fn(node);
      return node;
    } });
    return node;
  }
  const code = readFileSync(new URL("./view.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace("export function", "function");
  const render = runInNewContext(code + "\nrenderPanel", {
    div: element, svg: element, h_flex: element, v_flex: element, run: command => commands.push(command),
  });
  const entry = report();
  const until = new Date(2027, 0, 3, 10, 5).toISOString();
  entry.providers.push({ provider: "test", host: "one", until }, { provider: "test", host: "two", until });
  entry.queue.deferred = 4;
  entry.queue.oldest = { waitingFor: "test usage limit until " + until };
  entry.failures.recent = [{ reason: "Timed out", host: "two", finishedAt: at }];
  const data = summarize([{ ...account("a", entry), host: "one", memory: readMemory(meminfo) }]);
  const state = { ...data, updated: now, expanded: new Set(), links: new Map(),
    connections: [{ source: "a", layout: "ready", states: new Map([["working", 2]]) }],
    toggle: key => state.expanded.has(key) ? state.expanded.delete(key) : state.expanded.add(key),
    refresh: () => state.refreshed = true };
  const opened = [];
  const click = id => handlers.get("operator-" + id)(null, { notify() {}, open_url: url => opened.push(url) });
  render({}, state);
  assert.ok(labels.includes("Test usage limit until 3 Jan 10:05 · one"));
  assert.ok(!labels.includes("Affected machine"));
  const limit = host => data.projects[0].key + "/limit/" + JSON.stringify(["test", host]);
  click(limit("two"));
  labels.length = 0;
  render({}, state);
  const affected = () => labels.flatMap((v, i) => v === "Affected machine" ? [labels[i + 1]] : []);
  assert.deepEqual(affected(), ["two"]);
  click(limit("two"));
  click(limit("one"));
  labels.length = 0;
  render({}, state);
  assert.deepEqual(affected(), ["one"]);
  assert.ok(labels.includes("4 queued runs are delayed"));
  assert.ok(!labels.some(l => /Proceed\?|Timed out|Current project|Busy slots|All projects/.test(l)));
  assert.ok(!labels.some(l => ["Service & agents", "Project assistant", "Intelligence sync", "RAM"].includes(l)));
  const [primary, worker] = data.projects[0].machines;
  assert.equal(labels.filter(l => l === "one · Primary").length, 1);
  assert.equal(labels.filter(l => l === "two").length, 1);
  labels.length = 0;
  click(primary.key);
  render({}, state);
  assert.ok(labels.includes("Herdr · a") && labels.includes("Intelligence sync"));
  assert.ok(labels.includes("Check") && !labels.includes("Not reported"));
  state.checks = new Map();
  state.checkProject = (p, m) => state.checks.set(m.key, { label: "Up to date", cwd: "/root/project", at: now });
  click(primary.key + "/sync");
  render({}, state);
  assert.ok(labels.some(label => label.startsWith("Up to date · ")) && labels.includes("Recheck"));
  assert.ok(hints.some(h => h.includes("/root/project")));
  assert.ok(!labels.includes("Operator run · test"));
  assert.ok(hints.some(h => h.includes("saved the project chat here")));
  labels.length = hints.length = 0;
  click(primary.key);
  click(worker.key);
  render({}, state);
  assert.ok(labels.includes("Operator run · test") && labels.includes("blocked"));
  assert.ok(!labels.includes("Herdr · a") && !labels.includes("2 working"));
  assert.ok(labels.includes("Unavailable") && !labels.includes("Recheck"));
  assert.ok(!hints.some(h => h.includes("saved the project chat here")));
  labels.length = 0;
  click(primary.key);
  for (const item of ["questions", "queue", "failures"]) click(data.projects[0].key + "/" + item);
  render({}, state);
  assert.ok(!labels.includes("Herdr connections & agents"));
  assert.equal(labels.filter(l => l === "Intelligence sync").length, 2);
  assert.deepEqual(labels.flatMap((v, i) => v === "RAM" ? [labels[i + 1]] : []),
    ["5.0 GiB used · 3.0 GiB available", "Unknown"]);
  assert.ok(!labels.some(l => /RAM used|RAM available|reclaimable cache/.test(l)));
  assert.ok(hints.some(h => h.includes("8.0 GiB total · 1.0 GiB free. Available memory includes reclaimable cache.")));
  for (const label of ["Herdr agents", "2 working",
    "Proceed?", "Showing 1 of 25 questions.", "Timed out", "Showing 1 of 3 failures.",
    "Oldest run · test usage limit until 3 Jan 10:05", "Other reasons are not reported."]) assert.ok(labels.includes(label), label);
  const target = { address: "a/t5" };
  const url = "https://github.com/team/repo/pull/7";
  const base = data.projects[0].key;
  state.links.set(base + "/questions", { items: [{ id: "wait1", target, label: "PR #7", url }] });
  state.links.set(base + "/queue", { items: [{ id: "job2", label: "PR #7", url }] });
  state.paneFor = () => "a/p5";
  render({}, state);
  assert.deepEqual(opened, []);
  click(base + "/questions/wait1/source");
  click(base + "/queue/job2/source");
  assert.deepEqual(opened, [url, url]);
  click(base + "/questions/wait1/session");
  state.paneFor = () => undefined;
  click(base + "/questions/wait1/session");
  assert.deepEqual(commands, ["pane.focus"]);
  const withSlots = summarize([account("a", allocationReport())]);
  labels.length = 0;
  render({}, { ...state, ...withSlots });
  assert.ok(labels.includes("Pool slots · 0 of 3 free"));
  assert.ok(labels.includes("Manual slots · 1 of 1 free"));
  assert.ok(labels.includes("On-demand slots · 0 of 1 free"));
  click(withSlots.projects[0].key + "/slots/regular");
  render({}, { ...state, ...withSlots });
  assert.ok(labels.includes("Reservation · queued work · awaiting input"));
  assert.ok(labels.includes("Reservation · assignment unknown"));
  labels.length = 0;
  withSlots.projects[0].stale = true;
  render({}, { ...state, ...withSlots });
  assert.ok(!labels.some(l => l.includes("of 3 free")));
  labels.length = 0;
  data.projects[0].stale = true;
  render({}, state);
  assert.ok(!labels.includes("Proceed?"));
  assert.ok(!labels.includes("Operator run · test"));
  assert.ok(labels.includes("Out of date"));
  click("refresh");
  assert.ok(state.refreshed);
  click("close");
  assert.deepEqual(commands, ["pane.focus", "layout.hide"]);
  let dismissed = false;
  render({}, { ...state, dismiss: () => { dismissed = true; } });
  click("close");
  assert.ok(dismissed);
  assert.deepEqual(commands, ["pane.focus", "layout.hide"]);
  const { data: scoped, index, active } = routing();
  const focus = resolveFocus(active, scoped.projects, index);
  let all = false;
  const paint = () => {
    labels.length = 0;
    render({}, { ...state, ...scoped, focus, all, showAll: value => { all = value; } });
  };
  paint();
  assert.ok(labels.includes("Slot a") && labels.indexOf("Slot a") < labels.indexOf("Project status"));
  assert.ok(labels.includes("Reserved") && labels.includes("Queued work · awaiting input"));
  click("all");
  paint();
  assert.ok(labels.includes("example") && !labels.includes("Slot a"));
  click("current");
  paint();
  assert.ok(labels.includes("Slot a"));
});

test("the palette overlay needs no dock and never sends badge commands", async () => {
  const code = readFileSync(new URL("./main.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace("export default class", "class");
  const calls = [];
  const Panel = runInNewContext(code + "\nOperatorPanel", {
    View: class {}, spaces: () => [], machines: () => [], checking: () => false,
    props: () => ({ overlay: "status", badgeTarget: "tab-status" }),
    home: () => "/home", theme: () => ({}), window: () => ({ visible: true }),
    exec() {}, collect: async () => summarize([account("a", report())]), resolveFocus, questionCount,
    run: command => calls.push(command), closeOverlay: id => calls.push(id),
    renderPanel: (_, state) => state,
  });
  const panel = new Panel();
  let pending;
  const cx = { timer: { every() {} }, notify() {}, spawn(fn) { pending = fn(this); } };
  panel.init({}, cx);
  await pending;
  const state = panel.render(cx);
  assert.equal(state.projects.length, 1);
  state.dismiss();
  assert.deepEqual(calls, ["status"]);
});

test("a background copy counts while the window shows and the panel does not, draws nothing, and clears the count with the window", async () => {
  let shown = false, panelOpen = false, calls = 0;
  const spawn = [], commands = [];
  const cx = { timer: { every() {} }, notify() {}, spawn(fn) { spawn.push(fn(cx)); } };
  const code = readFileSync(new URL("./main.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace("export default class", "class");
  const Panel = runInNewContext(code + "\nOperatorPanel", {
    View: class {}, div: () => "nothing", home: () => "/home", checking: () => false, exec: () => {},
    props: () => ({ background: true, badgeTarget: "tab-row" }),
    window: () => ({ visible: shown }), machines: () => [], spaces: () => [], questionCount, resolveFocus,
    layout: () => ({ id: "panel", hidden: !panelOpen, children: [{ id: "panel-body", active: "operator-panel" }] }),
    run: command => commands.push(command),
    collect: async () => { calls++; return summarize([account("a", report())]); },
  });
  const view = new Panel();
  view.init({}, cx);
  assert.equal(calls, 0, "nothing is read while the window does not show");
  shown = true;
  view.tick(cx);
  await Promise.all(spawn);
  assert.equal(calls, 1);
  assert.deepEqual(commands, ["tab-row.waits-25"]);
  assert.equal(view.render(cx), "nothing");
  // A bounded refresh: once a minute, not every half minute as the open panel does.
  view.updated = Date.now() - 31000;
  view.tick(cx);
  assert.equal(calls, 1);
  view.updated = Date.now() - 61000;
  view.tick(cx);
  await Promise.all(spawn);
  assert.equal(calls, 2);
  // The open panel counts for itself; the background copy stops and leaves its count.
  panelOpen = true;
  view.tick(cx);
  view.updated = 0;
  view.tick(cx);
  assert.equal(calls, 2);
  assert.equal(commands.at(-1), "tab-row.waits-25");
  // A hidden window shows no count, so an old one never reads as current when it shows again.
  panelOpen = false;
  view.tick(cx);
  await Promise.all(spawn);
  assert.equal(calls, 3);
  shown = false;
  view.tick(cx);
  assert.equal(commands.at(-1), "tab-row.waits-0");
});

test("a failed read or stale reports give no count, and a scope still being resolved sends nothing", async () => {
  const spawn = [], commands = [];
  const cx = { timer: { every() {} }, notify() {}, spawn(fn) { spawn.push(fn(cx)); } };
  const code = readFileSync(new URL("./main.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace("export default class", "class");
  let fail = true;
  const Panel = runInNewContext(code + "\nOperatorPanel", {
    View: class {}, div: () => "nothing", home: () => "/home", checking: () => false, exec: () => {},
    props: () => ({ background: true, badgeTarget: "tab-row" }),
    window: () => ({ visible: true }), machines: () => [], spaces: () => [], questionCount, resolveFocus,
    layout: () => ({ id: "panel", hidden: true, children: [] }),
    run: command => commands.push(command),
    collect: async () => { if (fail) throw new Error("unreachable"); return summarize([account("a", { ...report(), at: new Date(now - 86400000).toISOString() })]); },
  });
  const view = new Panel();
  view.init({}, cx);
  await Promise.all(spawn);
  assert.deepEqual(commands, ["tab-row.waits-0"]);
  fail = false;
  view.tick(cx, true);
  await Promise.all(spawn);
  assert.deepEqual(commands, ["tab-row.waits-0", "tab-row.waits-0"]);
  view.scope = () => ({ resolving: true, projects: [] });
  view.badge = 7;
  view.updateBadge();
  assert.equal(commands.length, 2);
});
