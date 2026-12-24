import { div, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { run } from "herdr";

const icon = (name, size = 14) => svg("mods/workspace-chrome/" + name + ".svg").size(size).flex_none();
const line = () => h_flex().w_full().min_w(0).items_center().gap(6).flex_none();
const stack = () => v_flex().w_full().min_w(0).flex_none().gap(4);
const text = (value, color) => div().min_w(0).truncate().text_color(color).child(value);
const paragraph = (value, color) => div().w_full().min_w(0).flex_none().text_size(12)
  .line_height("17px").text_color(color).child(value);
const clock = time => new Date(time).toTimeString().slice(0, 5);
const gib = bytes => (bytes / 1073741824).toFixed(1) + " GiB";
const account = source => source ?? "This computer";
const dot = color => div().size(6).rounded(3).bg(color).flex_none();
const plural = (n, one, many) => n + " " + (n === 1 ? one : many);
const reservation = {
  wait: "awaiting input", queued: "queued work", hold: "ongoing work",
  tab: "session kept", unknown: "assignment unknown",
};
function stamp(time) {
  if (!Number.isFinite(time)) return "Time unknown";
  const date = new Date(time);
  const month = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")[date.getMonth()];
  return date.getDate() + " " + month + " " + clock(time);
}

export function renderPanel(t, state) {
  const { projects, busy, updated, failed, expanded } = state;
  const button = (id, label, fn) => h_flex().id("operator-" + id).items_center().justify_center()
    .h(27).px(6).gap(7).rounded(6).cursor_pointer().accessibility_label(label).tooltip(label)
    .hover(style => style.bg(t.hover)).on_click((_e, tick) => { fn(tick); tick.notify(); });
  const row = (label, value, color = t.muted, hint = label + " · " + value) => line().h(21)
    .child(text(label, t.foreground).flex_1()).child(text(value, color))
    .tooltip(hint);
  const note = value => paragraph(value, t.muted).text_size(11);
  const divider = () => div().w_full().h(1).my(3).flex_none().bg(t.border);
  const header = line().h(32).child(icon("layers", 16))
    .child(text("Operator", t.foreground).font_semibold().text_size(14).flex_1())
    .child(text(busy ? "Refreshing…" : failed ? "Failed" : updated ? "Updated " + clock(updated) : "", t.muted).text_size(11))
    .child(button("refresh", "Refresh now", state.refresh).child(busy ? icon("spinner").spin(900) : "↻").text_size(16))
    .child(button("close", "Close Operator", state.dismiss ?? (() => run("layout.hide", { id: "panel" }))).child(icon("x")));
  const { focus, all } = state;
  const focused = focus && !all;
  const body = v_flex().id(focused ? "operator-body-" + focus.key : "operator-body").flex_1().min_h(0).w_full().gap(10)
    .overflow_y_scrollbar().mode("hover").pb(12);

  function disclose(parent, key, label, color, build, server) {
    const open = expanded.has(key);
    const heading = button(key, label, tick => state.toggle(key, tick)).w_full().flex_none()
      .child(icon(open ? "chevron-down" : "chevron-right", 12));
    if (server) heading.child(icon("server", 12));
    heading.child(text(label, color).flex_1().font_medium());
    if (server) heading.child(text(server.value, server.color).text_size(11));
    parent.child(heading);
    if (open) {
      const details = stack().pl(24).pr(6).pb(6);
      build(details);
      parent.child(details);
    }
  }

  function actions(box, key, item, queued = false) {
    if (!item) return false;
    const pane = item.target && state.paneFor(item.target);
    if (!item.url && !pane) return false;
    const links = line().gap(4);
    if (item.url) links.child(button(key + "/source", item.url, tick => tick.open_url(item.url))
      .child(text(item.label + " ↗", t.accent).font_medium()));
    if (pane) links.child(button(key + "/session", "Open related Herdr session", () => {
      if (state.paneFor(item.target) === pane) {
        state.dismiss?.();
        run("pane.focus", { pane });
      }
    }).child(text("Related session →", t.accent).font_medium()));
    if (queued && item.until > Date.now()) links.child(text("Until " + stamp(item.until), t.muted).text_size(11));
    box.child(links);
    return true;
  }

  const root = v_flex().size_full().min_w(0).p(12).gap(10).bg(t.background).text_color(t.foreground).text_size(12)
    .child(header);
  if (focus) {
    const option = (id, label, active, showAll) => button(id, label, () => state.showAll(showAll))
      .min_w(0).flex_1().when(active, el => el.bg(t.background))
      .child(text(label, active ? t.foreground : t.muted).when(active, el => el.font_semibold()));
    root.child(line().gap(3).rounded(8).p(3).bg(t.raised)
      .child(option("current", focus.project.title, !all, false))
      .child(option("all", "All projects", all, true)));
  }
  if (failed || !updated || !projects.length) {
    body.child(note(failed ? "Refresh failed. Try again." : !updated || state.resolving ? "Reading Operator status…" :
      "No project reports. Check the Operator service and refresh."));
  }
  if (focused && focus.slot) {
    const { slot, project } = focus;
    const status = { free: "Free", running: "Running", held: "Reserved", unavailable: "Unavailable" }[slot.state];
    const card = stack().p(12).gap(6).border_1().border_color(t.border).rounded(10).bg(t.raised);
    card.child(line().child(icon("terminal")).child(text("Slot " + slot.member, t.foreground).font_semibold()
      .text_size(14).flex_1()).child(text(status, slot.state === "running" ? t.accent : t.foreground).font_medium()))
      .child(note(slot.host + " · " + slot.pool));
    if (slot.state === "running") {
      const current = [...project.jobs].find(([, job]) => job.member === slot.member &&
        job.pool === slot.pool && job.host === slot.host);
      if (current) {
        const [id, job] = current;
        const activity = [job.operation, job.provider, project.blocked.has(id) ? "blocked" : job.agent].filter(Boolean);
        if (activity.length) card.child(paragraph(activity.join(" · "), t.foreground));
        if (Number.isFinite(job.started)) card.child(note("Started " + stamp(job.started)));
      }
    }
    if (slot.reasons.length) {
      const reasons = slot.reasons.map(k => reservation[k]).join(" · ");
      card.child(paragraph(reasons[0].toUpperCase() + reasons.slice(1), t.foreground));
      if (slot.subjects > 1) card.child(note(slot.subjects + " assignments" +
        (slot.truncated ? " · reasons for the first 10" : "")));
    }
    body.child(card);
  }
  for (const p of projects) {
    const card = stack().p(10).border_1().border_color(t.border).rounded(10);
    const key = p.key;
    const stale = p.stale || p.machines.some(m => m.stale);
    const paused = p.machines.filter(m => m.paused).length;
    const health = p.stale ? "Out of date" : p.conflict ? "Reports differ" : stale ? "Missing report" :
      paused ? paused === p.machines.length ? "Paused" : "Partly paused" :
      p.machines.some(m => m.errors) ? "Service errors" : "Reporting";
    const title = focused ? "Project status" : projects.some(other => other !== p && other.title === p.title)
      ? p.title + " · " + account(p.source) : p.title;
    card.child(line().h(24).px(5).child(text(title, t.foreground).flex_1().font_semibold().text_size(14))
      .child(dot(health === "Reporting" ? t.ansi2 : t.blocked)).child(text(health, t.muted).text_size(11)));
    if (p.stale) card.child(note("Last snapshot " + stamp(p.at) + ". Current activity is unknown."));
    if (p.conflict) card.child(note("Connections disagree. Showing the latest report from " + account(p.source) + "."));
    if (!p.stale) {
      if (p.allocation?.invalid) card.child(note("Slot reports are inconsistent. Refresh to check again."));
      else if (p.allocation && !p.conflict) {
        for (const group of p.allocation.groups) {
          const title = group.kind === "regular" ? "Pool slots" : group.kind === "manual" ? "Manual slots" : "On-demand slots";
          const label = title + " · " + group.free + " of " + group.slots.length + " free";
          disclose(card, key + "/slots/" + group.kind, label, t.foreground, box => {
            box.child(note(group.running + " running · " + group.held + " reserved · " + group.unavailable + " unavailable"));
            box.child(note(group.kind === "manual" ? "Only work requesting a specific slot can use it." :
              "Free slots can still be limited by pool rules and provider limits."));
            let pool;
            for (const slot of group.slots) {
              if (pool !== slot.pool) {
                pool = slot.pool;
                box.child(divider()).child(text(pool, t.foreground).font_semibold());
              }
              const status = slot.state === "held" ? "Reserved" : slot.state[0].toUpperCase() + slot.state.slice(1);
              box.child(row([slot.member, slot.host].filter(Boolean).join(" · "), status));
              if (slot.reasons.length) {
                const label = slot.subjects > 1 ? slot.subjects + " assignments" : "Reservation";
                box.child(note(label + " · " + slot.reasons.map(k => reservation[k]).join(" · ")));
                if (slot.truncated) box.child(note("Reasons shown for the first 10 assignments."));
              }
            }
          });
        }
        if (p.allocation.capped) card.child(note("Showing the first 200 reported slots. More may exist."));
      }
      if (p.waiting) disclose(card, key + "/questions",
        plural(p.waiting, "question needs an answer", "questions need answers"), t.accent, box => {
          const links = state.links.get(key + "/questions");
          let shown = 0;
          for (const [id, w] of p.waits) {
            if (shown++) box.child(divider());
            box.child(note("Asked " + stamp(w.since)))
              .child(paragraph(w.question ?? "Question text unavailable.", t.foreground));
            const item = links?.items?.find(i => i.id === id);
            if (!actions(box, key + "/questions/" + id, item) && !links?.loading)
              box.child(note("No direct link. Check the project chat."));
          }
          if (links?.loading) box.child(note("Finding links…"));
          if (p.waiting > p.waits.size) box.child(note("Showing " + p.waits.size + " of " + p.waiting + " questions."));
        });
      if (p.blocked.size) disclose(card, key + "/blocked",
        plural(p.blocked.size, "agent is blocked", "agents are blocked"), t.blocked, box => {
          for (const b of p.blocked.values()) box.child(note(b.host ?? "Host unknown"));
          box.child(note("Check the agent session for the prompt."));
        });
      if (p.queued) {
        const queued = plural(p.queued, "run queued", "runs queued");
        const label = !p.deferred ? queued : p.deferred === p.queued ?
          plural(p.queued, "queued run is delayed", "queued runs are delayed") : queued + " · " + p.deferred + " delayed";
        disclose(card, key + "/queue", label, t.foreground, box => {
          if (p.deferred) box.child(note("Delayed runs have a start time or a usage limit in the future."));
          const delay = p.oldestDelay;
          if (delay) box.child(paragraph("Oldest run · " + delay.provider + " usage limit until " + stamp(delay.until), t.foreground));
          if (!delay || p.queued > 1) box.child(note(delay ? "Other reasons are not reported." : "No detailed reason reported."));
          const links = state.links.get(key + "/queue");
          let linked = 0;
          for (const item of links?.items ?? []) {
            if (actions(box, key + "/queue/" + item.id, item, true)) linked++;
          }
          if (links?.loading) box.child(note("Finding links…"));
          else if (linked < p.queued) box.child(note(linked ? "Links for " + linked + " of " + p.queued + " runs." : "No direct links available."));
        });
      }
      for (const c of p.cooldowns) {
        const provider = c.provider ? c.provider[0].toUpperCase() + c.provider.slice(1) : "Provider";
        const multiple = p.cooldowns.some(other => other !== c && other.provider === c.provider);
        const label = provider + " usage limit" + (Number.isFinite(c.until) ? " until " + stamp(c.until) : "") +
          (multiple && c.host ? " · " + c.host : "");
        disclose(card, key + "/limit/" + JSON.stringify([c.provider, c.host]), label, t.foreground, box => {
          box.child(row("Affected machine", c.host ?? "Not specified"));
          box.child(note("Operator pauses new runs with this provider while the limit applies."));
        });
      }
      if (p.failed) disclose(card, key + "/failures",
        plural(p.failed, "run failed", "runs failed") + " in the last 24 hours", t.ansi1, box => {
          for (const f of p.recent) {
            box.child(note([stamp(f.at), f.host].filter(Boolean).join(" · ")))
              .child(paragraph(f.reason ?? "Failure reason unavailable.", t.foreground)).child(divider());
          }
          if (p.failed > p.recent.length) box.child(note("Showing " + p.recent.length + " of " + p.failed + " failures."));
          box.child(note("Recovery and retry status are not reported."));
        });
      if (p.undelivered) card.child(paragraph(plural(p.undelivered, "message pending delivery", "messages pending delivery") +
        " in the project chat", t.blocked));
      const unplaced = [...p.jobs.values()].filter(job => !p.machines.some(m => m.host === job.host));
      if (unplaced.length) card.child(note(plural(unplaced.length, "run", "runs") + " with no reported machine"));
    }
    if (p.allocation?.groups?.length || p.waiting || p.blocked.size || p.queued || p.cooldowns.length || p.failed || p.undelivered) card.child(divider());
    for (const m of p.machines) {
      const status = p.stale || m.stale ? "Unknown" : m.paused ? "Paused" : m.errors ? "Errors" : "Reporting";
      disclose(card, m.key, m.host + (m.primary ? " · Primary" : ""), t.foreground, box => {
        const chat = p.chatHost === m.host ? " · Operator saved the project chat here. Live status unknown." : "";
        box.child(row("Operator", m.version ?? "Version unknown", t.muted, "Last report · " + stamp(m.at) + chat));
        if (status !== "Reporting") box.child(note("Last report · " + stamp(m.at)));
        if (m.errors) box.child(row("Service errors in the last hour", String(m.errors), t.blocked));
        const c = state.connections.find(c => c.source === m.connection);
        const ready = c?.layout === "ready";
        box.child(row(c ? "Herdr · " + c.source : "Herdr", ready ? "Connected" :
          !c ? "Unknown" : c.layout === "loading" ? "Connecting" : "Unavailable", ready ? t.ansi2 : t.muted));
        if (ready) {
          const counts = [...c.states].map(([status, n]) => n + " " + status).join(" · ");
          box.child(row("Herdr agents", counts || "None reported"));
        }
        if (!p.stale && !m.stale) {
          for (const [id, job] of p.jobs) {
            if (job.host !== m.host) continue;
            box.child(row("Operator run" + (job.provider ? " · " + job.provider : ""),
              p.blocked.has(id) ? "blocked" : job.agent ?? "State unknown"));
          }
        }
        const check = state.checks?.get(m.key);
        if (!ready || !m.connection || m.stale || p.stale || p.conflict) {
          box.child(row("Intelligence sync", "Unavailable", t.muted,
            "A fresh Operator report and a verified Herdr connection are required."));
        } else if (check?.pending) {
          box.child(row("Intelligence sync", "Checking…"));
        } else {
          const hint = "Check generated files in " + (check?.cwd ?? "the registered project folder") +
            " on " + m.host + ". Excludes slot folders. Intelligence may restore locked packages.";
          const sync = line().child(text("Intelligence sync", t.foreground).flex_1());
          if (check) sync.child(text(check.label + " · " + clock(check.at), check.current ? t.ansi2 : t.muted)
            .tooltip(stamp(check.at) + " · " + (check.cwd ?? check.label)));
          box.child(sync.child(button(m.key + "/sync", hint, tick => state.checkProject(p, m, tick))
            .child(text(check ? "Recheck" : "Check", t.accent).font_medium())));
        }
        box.child(row("Disk space left", m.freeBytes === null ? "Unknown" : gib(m.freeBytes)));
        const ram = m.memory;
        if (ram && Date.now() - ram.at < 90000) {
          const usage = gib(ram.used) + " used · " + gib(ram.available) + " available";
          box.child(row("RAM", usage, t.muted, clock(ram.at) + " · " + gib(ram.total) + " total · " +
            gib(ram.free) + " free. Available memory includes reclaimable cache."));
        } else box.child(row("RAM", "Unknown"));
      }, { value: status === "Reporting" ? clock(m.at) : status, color: status === "Reporting" ? t.muted : t.blocked });
    }
    body.child(card);
  }
  return root.child(body);
}
