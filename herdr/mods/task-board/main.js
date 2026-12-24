import { View } from "gpui-kit";
import { InputState } from "gpui-base";
import { agents, checking, closeOverlay, exec, home, machines, panes, props, run, shared, spaces, terminals, theme, window } from "herdr";
import { collect, detail, initialProject, paneFor, projectColors, tabContext } from "./tasks.js";
import { renderBoard } from "./board.js";

export default class TaskBoard extends View {
  init(_props, cx) {
    this.data = { projects: [], issues: [] };
    this.limits = new Map();
    this.search = InputState.new({ placeholder: "Find a task by title or ID…" });
    this.search.on("change", (_event, tick) => {
      this.query = this.search.value().trim().toLowerCase();
      this.limits.clear();
      this.selection = null;
      tick.notify();
    });
    if (checking()) return;
    this.context = tabContext(spaces().find(s => s.active), panes(), terminals());
    cx.timer.every(30000, tick => this.refresh(tick));
    this.refresh(cx);
  }

  refresh(cx) {
    if (this.busy || !window()?.visible) return;
    this.busy = true;
    cx.notify();
    cx.spawn(async task => {
      try {
        this.data = await collect(machines(), exec, home(), () => window()?.visible, this.data.projects);
        if (this.project === undefined && this.data.projects.length) {
          this.project = initialProject(this.context, this.data.projects);
        }
        this.failed = false;
        this.read = Date.now();
        if (this.selection) {
          const { project, item } = this.selection;
          const fresh = this.data.projects.find(p => p.id === project.id);
          const card = fresh?.cards.find(c => c.id === item.id);
          if (card) this.select(fresh, card, task);
          else this.selection = { project, item, missing: true };
        }
      } catch {
        this.failed = true;
      } finally {
        this.busy = false;
        task.notify();
      }
    });
  }

  select(project, item, cx) {
    const choice = { project, item, loading: true };
    this.selection = choice;
    if (!project.peers.length) {
      choice.loading = false;
      choice.failed = true;
      return;
    }
    cx.spawn(async task => {
      try {
        choice.item = await detail(project, item, exec, home());
      } catch {
        choice.failed = true;
      } finally {
        choice.loading = false;
        if (this.selection === choice) task.notify();
      }
    });
  }

  render(cx) {
    const close = () => closeOverlay(props().overlay);
    const match = (choice, subject) => this.selection === choice && !this.failed &&
      !choice.failed && !choice.loading && !choice.missing &&
      paneFor(choice.project, subject, terminals(), agents());
    const t = theme();
    return renderBoard(t, this, {
      colors: projectColors(this.data.projects, spaces(), shared("space.colors") ?? {}, t),
      close, refresh: tick => this.refresh(tick),
      select: (project, item, tick) => this.select(project, item, tick),
      match, focus: (choice, subject, pane) => {
        if (pane && match(choice, subject) === pane) {
          close();
          run("pane.focus", { pane });
        }
      },
    });
  }
}
