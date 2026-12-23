import { View, div } from "gpui-kit";
import { agents, appHome, checking, closeOverlay, exec, home, layout, machines, panes, props, readTextFile, run, spaces, terminals, theme, window } from "herdr";
import { collect, connections, questionCount } from "./reports.js";
import { lookup, targetPane } from "./navigation.js";
import { renderPanel } from "./view.js";
import { readWorkspaces, resolveFocus, selection } from "./context.js";
import { checkSync } from "./sync.js";

function currentTab() {
  const space = spaces().find(s => s.active);
  return space && selection(space, panes(), terminals());
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
}

function panelShown() {
  const panel = find(layout(), "panel");
  return !!panel && !panel.hidden && find(panel, "panel-body")?.active === "operator-panel";
}

// A copy with props.background draws nothing: it only keeps the tab row's question count current
// while the window shows and the panel, which counts while it is open, does not.
function background() {
  return props()?.background === true;
}

function visible() {
  if (!window()?.visible) return false;
  if (props()?.overlay) return true;
  return background() ? !panelShown() : panelShown();
}

export default class OperatorPanel extends View {
  init(_props, cx) {
    this.expanded = new Set();
    this.links = new Map();
    this.checks = new Map();
    this.summary = { projects: [], issues: [] };
    this.generation = 0;
    if (checking()) return;
    cx.timer.every(1000, tick => this.tick(tick));
    this.tick(cx);
  }

  tick(cx, force = false) {
    if (!visible()) {
      // A hidden window shows no count: an old one would read as current when it shows again.
      if (this.open && background() && !window()?.visible) this.sendBadge(0);
      if (this.open) {
        this.open = false;
        this.generation++;
        this.summary = { projects: [], issues: [] };
        this.expanded.clear();
        this.checks.clear();
        this.links.clear();
        this.updated = null;
        this.contextRead = this.overview = this.activeKey = null;
        this.badge = undefined;
      }
      return;
    }
    this.followTab(cx);
    if (this.updated) this.updateBadge();
    if (this.busy || (!force && this.open && Date.now() - this.updated < (background() ? 60000 : 30000))) return;
    this.open = true;
    this.busy = true;
    const generation = ++this.generation;
    const active = () => this.generation === generation && visible();
    cx.notify();
    cx.spawn(async task => {
      try {
        const summary = await collect(machines(), exec, home(), active);
        if (!active()) return;
        this.summary = summary;
        for (const [key, check] of this.checks) {
          if (!this.hasMachine(key, check.on)) this.checks.delete(key);
        }
        this.followTab(task, true);
        this.links.clear();
        this.loadLinks(task);
        this.updated = Date.now();
        this.failed = false;
        this.updateBadge(true);
      } catch {
        if (active()) {
          this.failed = true;
          this.updated = Date.now();
          this.summary = { projects: [], issues: [] };
          this.checks.clear();
          this.links.clear();
          this.contextRead = null;
          this.updateBadge(true);
        }
      } finally {
        this.busy = false;
        task.notify();
      }
    });
  }

  followTab(cx, refresh = false) {
    const active = currentTab();
    if (this.activeKey !== active?.key) {
      this.activeKey = active?.key;
      this.overview = null;
      this.expanded.clear();
      this.checks.clear();
      this.links.clear();
      cx.notify();
    }
    const on = active?.on;
    if (!on || !this.summary.projects.some(p => p.sources.includes(on))) {
      this.contextRead = null;
      return;
    }
    if (this.contextRead?.on === on && (!refresh || this.contextRead.pending)) return;
    const read = { on, pending: true, index: this.contextRead?.on === on ? this.contextRead.index : null };
    this.contextRead = read;
    cx.spawn(async task => {
      const index = await readWorkspaces(exec, on);
      if (this.contextRead !== read) return;
      if (!visible()) { this.contextRead = null; return; }
      read.index = index;
      read.pending = false;
      this.updateBadge();
      task.notify();
    });
  }

  updateBadge(force = false) {
    const scope = this.scope();
    if (scope.resolving) return;
    const count = questionCount(scope.projects);
    if (!force && this.badge === count) return;
    this.sendBadge(count);
  }

  sendBadge(count) {
    const target = props()?.badgeTarget;
    if (props()?.overlay || typeof target !== "string" || !/^[A-Za-z0-9_-]+$/.test(target)) return;
    this.badge = count;
    run(target + ".waits-" + count);
  }

  scope() {
    const active = currentTab();
    const read = this.contextRead;
    const focus = resolveFocus(active, this.summary.projects, read?.index);
    const all = focus && this.overview === focus.key;
    const resolving = active?.on && !focus && this.summary.projects.some(p => p.sources.includes(active.on))
      && (read?.on !== active.on || read.pending && !read.index);
    return { focus, all, resolving, projects: resolving ? [] : focus && !all ? [focus.project] : this.summary.projects };
  }

  hasMachine(key, on) {
    return this.scope().projects.some(p => !p.stale && !p.conflict &&
      p.machines.some(m => !m.stale && m.key === key && m.connection === on));
  }

  checkProject(p, m, cx) {
    const { key, connection: on } = m;
    if (!on || this.checks.get(key)?.pending || !this.hasMachine(key, on)) return;
    const pending = { on, pending: true };
    this.checks.set(key, pending);
    const active = () => visible() && this.checks.get(key) === pending && this.hasMachine(key, on);
    cx.spawn(async task => {
      const result = await checkSync(p, m, exec, active);
      if (active()) {
        this.checks.set(key, { ...result, on, at: Date.now() });
        task.notify();
      } else if (this.checks.get(key) === pending) this.checks.delete(key);
    });
  }

  loadLinks(cx) {
    for (const p of this.scope().projects) {
      if (p.stale || p.conflict) continue;
      for (const section of ["questions", "queue"]) {
        const key = p.key + "/" + section;
        if (!this.expanded.has(key) || this.links.has(key) || !(section === "questions" ? p.waiting : p.queued)) continue;
        const pending = { loading: true };
        this.links.set(key, pending);
        const current = () => visible() && this.links.get(key) === pending;
        cx.spawn(async task => {
          let items = [];
          try {
            const settings = JSON.parse(await readTextFile(appHome() + "/operator-links.json"));
            if (current()) items = await lookup(p, section, settings, exec);
          } catch { /* Missing bindings or unavailable source leave the report usable. */ }
          if (current()) {
            this.links.set(key, { items });
            task.notify();
          }
        });
      }
    }
  }

  render(cx) {
    if (background()) return div();
    const scope = this.scope();
    return renderPanel(theme(), {
      dismiss: props()?.overlay ? () => closeOverlay(props().overlay) : undefined,
      ...scope, expanded: this.expanded, busy: this.busy,
      showAll: all => {
        this.overview = all ? scope.focus.key : null;
        this.expanded.clear();
        this.checks.clear();
        this.links.clear();
        this.updateBadge();
      },
      links: this.links,
      checks: this.checks,
      checkProject: (p, m, tick) => this.checkProject(p, m, tick),
      paneFor: target => targetPane(target, terminals(), agents()),
      updated: this.updated, failed: this.failed,
      connections: scope.projects.some(p => p.machines.some(m => this.expanded.has(m.key)))
        ? connections(scope.projects, machines(), spaces(), agents()) : [],
      toggle: (key, tick) => {
        if (this.expanded.delete(key)) this.links.delete(key);
        else { this.expanded.add(key); this.loadLinks(tick); }
      },
      refresh: tick => this.tick(tick, true),
    });
  }
}
