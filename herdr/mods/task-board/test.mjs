import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { collect, combine, decode, detail, initialProject, paneFor, phases, projectColors, safeRef, tabContext } from "./tasks.js";

const at = new Date().toISOString();
const id = "p0123456789abcdef";
function row(host = "primary") {
  return {
    schema: 1, project: { id, name: "Example" }, at, replica: { host, version: "1.0.0" },
    snapshot: { at, complete: true, attempt: { ok: true }, notRunning: null }, truncated: false,
    tasks: [{
      id: "A1", title: "Export orders", seenAt: at, updatedAt: at, stage: "QA", phase: "review",
      needsOwner: true, why: "Confirmation required", next: "Check totals",
      links: [{ name: "PR", ref: "https://github.com/example/example/pull/42" }],
      subjects: [{ workflow: "work", subject: "A1", runtime: {
        slot: { host: "worker", member: "w2", pool: "pool" },
        jobs: [{ state: "queued", operation: "run", host: "worker", member: "w2" }],
        waits: [{ resume: "review", since: at }], cooldown: { provider: "Agent", until: at },
        terminal: { kind: "hc", address: "t9", host: "worker" },
      }}],
    }],
  };
}
const account = (source, ...rows) => ({ source, ...decode(JSON.stringify(rows), source) });
const result = data => ({ code: 0, stdout: JSON.stringify(data) });

test("two shared reports make one card, equal display names with independent IDs stay apart", () => {
  const other = row();
  other.project.id = "paaaaaaaaaaaaaaaa";
  other.tasks[0].subjects = [];
  const { projects } = combine([account("A", row()), account("B", row("worker")), account("C", other)]);
  assert.equal(projects.length, 2);
  assert.notEqual(projects[0].label, projects[1].label);
  assert.equal(projects.flatMap(p => p.cards).length, 2);
  assert.equal(projects[0].peers.length, 2);
  const conflict = row("worker");
  conflict.tasks[0].phase = "done";
  assert.deepEqual(combine([account("A", row()), account("B", conflict)]).projects[0].warnings,
    ["Replicas disagree"]);
});

test("incomplete, refused, truncated, old, absent and unavailable reports remain distinct from an empty board", () => {
  const partial = row();
  Object.assign(partial.snapshot, { at: "2020-01-01T00:00:00Z", complete: false,
    attempt: { ok: false }, notRunning: "paused" });
  partial.truncated = true;
  const { projects, issues } = combine([account("A", partial, { project: { name: "Other" }, error: "private" })]);
  assert.equal(projects[0].cards.length, 1);
  assert.equal(projects[0].warnings.length, 5);
  assert.deepEqual(issues, ["A · Other unavailable"]);
  const missing = row();
  missing.tasks = [];
  assert.deepEqual(account("A", missing).reports[0].warnings, []);
  missing.snapshot = null;
  assert.deepEqual(account("A", missing).reports[0].warnings, ["No snapshot yet"]);
  const offline = combine([{ source: "A", reports: [], errors: ["Failed"] }], projects).projects[0];
  assert.equal(offline.cards.length, 1);
  assert.equal(offline.peers.length, 0);
  assert.equal(combine([account("A")], projects).projects.length, 0);
});

test("recovery never reports the previous snapshot as current or a missing body as an empty board", () => {
  const backup = row();
  backup.snapshot.error = "body-missing";
  const last = combine([account("A", backup)]).projects;
  assert.match(last[0].warnings[0], /previous/);
  assert.equal(last[0].peers.length, 0);
  const healthy = combine([account("A", backup), account("B", row("worker"))]).projects[0];
  assert.equal(healthy.source, "B");
  assert.equal(healthy.peers.length, 1);
  backup.snapshot.at = null;
  backup.snapshot.complete = false;
  backup.tasks = [];
  const cached = combine([account("A", backup)], last).projects[0];
  assert.equal(cached.cards.length, 1);
  assert.match(cached.warnings[0], /last known/);
  assert.equal(cached.peers.length, 0);
});

test("bad reports are isolated and raw input, session data and unsafe URLs stay out of the model", () => {
  const duplicate = row();
  duplicate.tasks.push(duplicate.tasks[0]);
  const valid = row();
  Object.assign(valid.tasks[0], { description: "private", input: "private", sessionId: "private" });
  valid.tasks[0].links.push({ name: "private", ref: "file:///private" });
  const a = account("A", duplicate, valid, { ...row(), schema: 8 });
  assert.equal(a.errors.length, 2);
  assert.equal(a.reports.length, 1);
  assert.doesNotMatch(JSON.stringify(a.reports), /private/);
  for (const ref of ["javascript:alert(1)", "https://github.com.evil/a", "https://a@github.com/a",
    "https://github.com/a?token=bad", "https://github.com/%0a", "https://github.com/../host"])
    assert.equal(safeRef(ref), false);
  assert.ok(safeRef("https://app.asana.com/0/100/200"));
  assert.ok(safeRef("https://bitbucket.org/team/repo/pull-requests/123"));
});

test("read only registered projects with bounded parallelism and details from the chosen replica", async () => {
  let peak = 0, inflight = 0;
  const machines = [null, "a", "b", "c", "d"].map(name => ({ name, layout: "ready" }));
  const data = await collect(machines, async (cmd, args, options) => {
    assert.equal(cmd, "operator");
    assert.deepEqual(args, ["tasks", "--all", "--limit", "1000", "--json"]);
    assert.equal(options.cwd, options.on === null ? "/home" : undefined);
    peak = Math.max(peak, ++inflight);
    await Promise.resolve();
    inflight--;
    return options.on === "a" ? result([row()]) : { code: 1 };
  }, "/home", () => true);
  assert.equal(peak, 3);
  assert.equal(data.issues.length, 4);
  const p = data.projects[0], c = p.cards[0];
  const response = { ...row(), task: { ...row().tasks[0], description: "More information" } };
  const full = await detail(p, c, async (cmd, args, options) => {
    assert.equal(options.on, "a");
    assert.deepEqual(args, ["task", "--json", "--", id, c.id]);
    return result(response);
  });
  assert.equal(full.description, "More information");
  response.task.id = "different";
  await assert.rejects(detail(p, c, async () => result(response)));
});

test("a session requires a fresh host mapping, matching labels, a live terminal and exactly one visible agent", () => {
  const p = combine([account("a", row()), account("b", row("worker"))]).projects[0];
  const s = p.cards[0].subjects[0];
  const t = { address: "b/t9", state: "live", labels: {
    "operator.projectId": id, "operator.workflow": "work", "operator.subject": "A1",
  }};
  const a = { address: t.address, pane: "b/p9" };
  assert.equal(paneFor(p, s, [t], [a]), a.pane);
  assert.equal(paneFor(p, s, [t], [a, a]), undefined);
  assert.equal(paneFor(p, s, [{ ...t, state: "exited" }], [a]), undefined);
  t.labels["operator.subject"] = "A2";
  assert.equal(paneFor(p, s, [t], [a]), undefined);
});

test("the project badge follows one matching space and survives replica reordering", () => {
  const { projects } = combine([account("a", row()), account("b", row("worker"))]);
  const space = { id: "s", machine: "b", name: "Example" };
  const color = (spaces, value) => projectColors(projects, spaces, { s: value }, { ansi3: "#997711" }).get(id);
  assert.equal(color([space], "ansi3"), "#997711");
  assert.equal(color([space], "#135abc"), "#135abc");
  const fallback = color([], null);
  assert.match(fallback, /^#[0-9a-f]{6}$/i);
  projects[0].sources.reverse();
  assert.equal(color([space, { ...space, id: "other" }], "ansi3"), fallback);
  assert.equal(color([{ ...space, machine: "elsewhere" }], "ansi3"), fallback);
});

test("opening Tasks follows the focused split and never guesses from the connection", () => {
  const { projects } = combine([account("a", row()), account("b", row("worker"))]);
  const space = { machine: "b", tabs: [{ id: "x", active: true }] };
  const panes = [{ tab: "x", terminal: "b/t1" }, { tab: "x", terminal: "b/t2", focused: true }];
  const labels = { "operator.projectId": id };
  const term = { address: "b/t2", state: "live", labels };
  const context = () => tabContext(space, panes, [term]);
  assert.equal(initialProject(context(), projects), id);
  assert.equal(initialProject(context(), [{ ...projects[0], stored: NaN }]), null);
  term.labels = { "operator.project": "Example" };
  assert.equal(initialProject(context(), projects), id);
  term.labels = {};
  assert.equal(initialProject(context(), projects), null);
  panes[1].cwd = "/work/Example/";
  assert.equal(initialProject(context(), projects), id);
  assert.equal(initialProject(context(), [...projects, { ...projects[0], id: "different" }]), null);
  term.labels = { "operator.projectId": "unregistered" };
  assert.equal(initialProject(context(), projects), null);
  term.labels = labels;
  space.machine = "c";
  assert.equal(initialProject(context(), projects), null);
  panes[1].focused = false;
  assert.equal(context(), undefined);
});

test("refresh preserves a manual switch to All projects until the board reopens", async () => {
  const source = readFileSync(new URL("./main.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace("export default class", "class");
  const data = combine([account("a", row())]);
  const Board = runInNewContext(source + "\nTaskBoard", { View: class {}, initialProject,
    collect: async () => data, window: () => ({ visible: true }), machines: () => [], home: () => "", exec() {} });
  const board = new Board();
  board.context = { machine: "a", space: "Example" };
  board.data = { projects: [] };
  let pending;
  const cx = { notify() {}, spawn(fn) { pending = fn(this); } };
  board.refresh(cx);
  await pending;
  assert.equal(board.project, id);
  board.project = null;
  board.refresh(cx);
  await pending;
  assert.equal(board.project, null);
});

test("board shows pending cards without runs, keeps review and waiting together and opens contextual details", () => {
  const nodes = new Map(), strings = [];
  const attached = new WeakSet();
  function element() {
    const node = new Proxy({}, { get: (target, key) => {
      if (key in target) return target[key];
      return (...args) => {
        assert.ok(!attached.has(node), "GPUI elements are immutable after attachment");
        if (key === "child" && typeof args[0] === "object") {
          assert.ok(!attached.has(args[0]), "GPUI elements have only one parent");
          attached.add(args[0]);
        }
        if (key === "when" && args[0]) args[1](node);
        if (key === "child" && typeof args[0] === "string") strings.push(args[0]);
        if (key === "id") nodes.set(args[0], node);
        if (key === "on_click") target.click = () => args[0]({}, { notify() {} });
        return node;
      };
    }});
    return node;
  }
  const code = readFileSync(new URL("./board.js", import.meta.url), "utf8")
    .replace(/^import .*$/gm, "").replace("export function", "function");
  const render = runInNewContext(code + "\nrenderBoard", { phases, div: element, svg: element,
    v_flex: element, h_flex: element, Input: { new: element } });
  const r = row();
  r.tasks.push({ id: "A2", title: "Plan", phase: "backlog", seenAt: at, subjects: [] });
  const state = { data: combine([account("a", r)]), limits: new Map(), width: 1200, search: {} };
  const paint = () => {
    strings.length = 0;
    render({}, state, { select: (project, item) => { state.selection = { project, item }; }, match: () => true });
  };
  paint();
  assert.ok(strings.includes("Plan"));
  state.query = "a2";
  paint();
  assert.ok(strings.includes("Plan") && !strings.includes("Export orders"));
  state.query = "";
  nodes.get("tasks-mine").click();
  paint();
  assert.ok(!strings.includes("Plan") && strings.includes("Export orders"));
  nodes.get("tasks-card-" + JSON.stringify([id, "A1"])).click();
  paint();
  assert.ok(strings.includes("Open session →"));
  state.width = 680;
  paint();
  for (const label of ["Review · QA", "Needs you", "Check totals", "PR ↗", "Open session →", "worker · pool · w2"])
    assert.ok(strings.includes(label), label);
  assert.ok(strings.some(s => s.startsWith("Waiting since")));
  assert.ok(strings.some(s => s.startsWith("Agent limited")));
});
