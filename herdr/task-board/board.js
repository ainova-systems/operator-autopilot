import { div, svg } from "gpui-kit";
import { h_flex, v_flex, Input } from "gpui-base";
import { phases } from "./tasks.js";

const line = () => h_flex().w_full().min_w(0).flex_none().items_center().gap(7);
const group = () => v_flex().min_w(0).w_full().gap(6).flex_none();
const text = (value, color) => div().min_w(0).truncate().text_color(color).child(value);
const paragraph = (value, color) => div().w_full().min_w(0).flex_none().text_color(color).line_height("18px").child(value);
const icon = name => svg("mods/workspace-chrome/" + name + ".svg").size(14).flex_none();
const clock = time => new Date(time).toTimeString().slice(0, 5);
function stamp(time) {
  if (!Number.isFinite(time)) return "Unknown";
  const d = new Date(time);
  return d.getDate() + " " + "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ")[d.getMonth()] + " " + clock(time);
}
const join = (...items) => items.filter(Boolean).join(" · ");
const short = (s, n) => s.length > n ? s.slice(0, n - 1) + "…" : s;

export function renderBoard(t, state, actions) {
  const { projects, issues } = state.data;
  const selected = state.selection;
  const press = (element, id, label, fn) => element.id("tasks-" + id)
    .cursor_pointer().accessibility_label(label).hover(style => style.bg(t.hover))
    .on_click((_e, tick) => { fn(tick); tick.notify(); });
  const button = (id, label, fn, active = false) => press(h_flex().items_center().gap(5)
    .px(8).h(27).flex_none().rounded(6).when(active, el => el.bg(t.selected))
    .text_color(active ? t.foreground : t.muted), id, label, fn);
  const pill = (id, label, fn, active) => button(id, label, fn, active).child(label);
  const divider = () => div().h(1).w_full().flex_none().bg(t.border);
  const heading = line().h(32).child(icon("circle-check"))
    .child(text("Tasks", t.foreground).font_semibold().text_size(17))
    .child(div().flex_1());
  if (issues.length) heading.child(button("sources", "Show unavailable sources", () => {
    state.showIssues = !state.showIssues;
  }, state.showIssues).child("Unavailable · " + issues.length).child(icon(state.showIssues ? "chevron-down" : "chevron-right")));
  heading.child(text(state.busy ? "Checking…" : state.read ? "Checked " + clock(state.read) : "", t.muted))
    .child(button("refresh", "Refresh tasks", actions.refresh).tooltip("Read the latest Operator snapshot")
      .child(state.busy ? icon("spinner").spin(900) : "↻").text_size(17))
    .child(button("close", "Close tasks", actions.close).child(icon("x")));
  const root = v_flex().size_full().min_w(0).min_h(0).p(16).gap(10)
    .bg(t.background).text_color(t.foreground).text_size(12).child(heading);
  if (state.failed) root.child(paragraph("Refresh failed. Showing the previous result.", t.blocked));
  if (issues.length && state.showIssues) {
    root.child(paragraph(issues.slice(0, 8).join("   •   "), t.muted));
  }
  if (!projects.length) return root.child(paragraph(!state.read && !state.failed
    ? "Reading project tasks…" : issues.length
      ? "No task lists could be read. Check the connections and Operator versions."
      : "No registered projects found.", t.muted));

  const scope = projects.filter(p => !state.project || state.project === p.id);
  const colorOf = p => actions.colors?.get(p.id) ?? "#2583C5";
  const mark = p => div().size(8).rounded(3).flex_none().bg(colorOf(p));
  const badge = p => h_flex().min_w(0).items_center().gap(5).px(6).h(20).rounded(5)
    .bg(colorOf(p) + "1C").child(mark(p))
    .child(text(p.label, t.foreground).font_semibold().text_size(11)).tooltip(p.label);
  const selectProject = id => {
    state.project = id;
    state.selection = null;
    state.limits.clear();
  };
  const filter = line().id("tasks-filters").h(37).overflow_x_scrollbar().mode("hover")
    .child(pill("all", "All projects", () => selectProject(null), !state.project));
  for (const p of projects) {
    const active = state.project === p.id, color = colorOf(p);
    filter.child(button("project-" + p.id, p.label, () => selectProject(p.id))
      .border_1().border_color(active ? color : color + "40").bg(color + (active ? "32" : "17"))
      .child(active ? icon("check").text_color(t.foreground) : mark(p))
      .child(text(p.label, t.foreground).font_semibold())
      .child(text(p.warnings.length ? "!" : clock(p.stored), p.warnings.length ? t.blocked : t.muted).text_size(11))
      .tooltip(p.warnings.length ? p.warnings.join(", ") : "Collected " + stamp(p.stored)));
  }
  filter.child(div().flex_1());
  if (state.search) filter.child(Input.new(state.search).h(28).w(214).px(9).flex_none()
    .rounded(7).border_1().border_color(t.input).bg(t.background).text_color(t.foreground));
  filter
    .child(pill("mine", (state.mine ? "✓ " : "") + "Needs me", () => {
      state.mine = !state.mine;
      state.selection = null;
      state.limits.clear();
    }, state.mine));
  root.child(filter);
  for (const p of scope) {
    if (p.warnings.length) root.child(paragraph(join(p.label, p.warnings.join(", "),
      p.stored && "Collected " + stamp(p.stored)), t.blocked));
  }
  if (!scope.length || !scope.some(p => Number.isFinite(p.stored))) {
    return root.child(paragraph(!state.read && !state.failed ? "Reading project tasks…" :
      state.project && !scope.length ? "Project unavailable. Select All projects to see the other boards." :
      "No published task lists available. Check the project discovery and Operator version.", t.muted));
  }

  const columns = new Map(phases.map(([id]) => [id, []]));
  for (const project of scope) {
    for (const item of project.cards) {
      if (state.query && !(item.id + " " + item.title).toLowerCase().includes(state.query)) continue;
      if (!state.mine || item.needsOwner) columns.get(item.phase).push({ project, item });
    }
  }
  const compact = state.width < 830 && !!selected;
  const body = h_flex().min_h(0).flex_1().min_w(0).gap(12);
  const board = h_flex().id("tasks-columns").min_h(0).h_full().min_w(0).flex_1().gap(8)
    .pb(10).overflow_x_scrollbar().mode("hover");
  root.on_size_change(({ width }, cx) => {
    if (width !== state.width) { state.width = width; cx.notify(); }
  });

  function tile(p, c) {
    const key = JSON.stringify([p.id, c.id]);
    const chosen = selected?.project.id === p.id && selected.item.id === c.id;
    const node = press(group().rounded(9).border_1().border_color(chosen ? t.accent : t.border)
      .p(10).bg(t.background), "card-" + key, c.title, tick => actions.select(p, c, tick));
    node.child(line().child(badge(p)).child(div().flex_1())
      .child(text(c.id, t.muted).max_w(112).text_size(11).tooltip(c.id)));
    node.child(paragraph(short(c.title, 105), t.foreground).font_semibold());
    const stage = join(c.stage, c.outcome);
    if (stage) node.child(text(stage, t.muted).text_size(11));
    if (c.needsOwner) node.child(text("Needs you", t.accent).font_semibold());
    const hint = c.next || c.why;
    if (hint) node.child(paragraph(short(hint, 90), c.needsOwner ? t.accent : t.muted));
    if (c.seen < p.stored) node.child(text("Last seen " + stamp(c.seen), t.blocked).text_size(11));
    return node.tooltip(c.title);
  }

  const colors = [t.muted, t.ansi6, t.accent, t.ansi3, t.ansi2, t.muted];
  for (const [i, [id, title]] of phases.entries()) {
    if (id === "cancelled" && !columns.get(id).length) continue;
    const rows = columns.get(id);
    const top = line().h(29).px(4)
      .child(div().size(7).rounded(4).bg(colors[i] ?? t.accent).flex_none())
      .child(text(title, t.foreground).font_semibold().flex_1())
      .child(text(String(rows.length), t.muted).tooltip("Cards shown by this filter"));
    const list = v_flex().id("tasks-list-" + id).flex_1().min_h(0).w_full()
      .overflow_y_scrollbar().mode("hover").gap(7).pb(8);
    const limit = state.limits.get(id) ?? 24;
    if (!rows.length) list.child(text("No matching cards", t.muted).p(8).text_size(11));
    if (!compact) for (const { project, item } of rows.slice(0, limit)) list.child(tile(project, item));
    if (limit < rows.length) list.child(pill("more-" + id, "Show more · " + (rows.length - limit) + " left",
      () => state.limits.set(id, limit + 40)));
    board.child(v_flex().min_w(194).flex_1().h_full().rounded(11).bg(t.raised).p(7).gap(5).child(top).child(list));
  }

  if (!compact) body.child(board);
  if (selected) {
    const { project: p, item: c } = selected;
    const panel = v_flex().h_full().min_h(0).gap(9).when(compact, el => el.flex_1())
      .when(!compact, el => el.w(326).flex_none()).px(6);
    panel.child(line().child(badge(p)).child(text(c.id, t.muted).flex_1().tooltip(c.id))
      .child(button("back", "Back to board", () => { state.selection = null; }).child(icon("x"))));
    const box = v_flex().id("tasks-details-" + JSON.stringify([p.id, c.id])).min_h(0).flex_1()
      .gap(9).overflow_y_scrollbar().mode("hover").pr(7).pb(12);
    box.child(paragraph(c.title, t.foreground).font_semibold().text_size(15))
      .child(paragraph(join(phases.find(([id]) => id === c.phase)[1], c.stage, c.outcome), t.muted));
    if (selected.missing) box.child(paragraph("This card is no longer listed. Its outcome is unknown.", t.blocked));
    if (selected.loading) box.child(text("Loading details…", t.muted));
    if (selected.failed) box.child(paragraph("Details unavailable. Refresh to check for changes.", t.blocked));
    if (c.needsOwner) box.child(text("Needs you", t.accent).font_semibold());
    if (c.why) box.child(paragraph(c.why, t.foreground));
    if (c.next) box.child(paragraph(c.next, t.accent));
    if (c.description) box.child(divider()).child(paragraph(c.description, t.foreground));
    if (c.links.length) box.child(divider());
    for (const [i, link] of c.links.entries()) {
      box.child(button("link-" + i, link.ref, tick => tick.open_url(link.ref))
        .child(text(link.name + " ↗", t.accent)).tooltip(link.ref));
    }
    for (const [i, s] of c.subjects.entries()) {
      box.child(divider()).child(paragraph(join(s.workflow, s.subject), t.muted).font_medium());
      if (s.slot) box.child(paragraph(join(s.slot.host, s.slot.pool, s.slot.member), t.foreground));
      for (const j of s.jobs) box.child(paragraph(join(j.operation, j.state, j.host, j.member), t.foreground));
      for (const w of s.waits) box.child(paragraph(join("Waiting since " + stamp(w.since), w.resume), t.muted));
      if (s.cooldown) box.child(paragraph(s.cooldown.provider + " limited until " + stamp(s.cooldown.until), t.blocked));
      const target = actions.match(selected, s);
      if (target) box.child(button("open-" + i, "Open verified session", () => actions.focus(selected, s, target))
        .child(icon("terminal")).child(text("Open session →", t.accent)));
      else if (s.terminal && !selected.loading) box.child(text("Session unavailable", t.muted));
    }
    if (c.updated) box.child(text("Updated " + stamp(c.updated), t.muted).text_size(11));
    box.child(text("Last seen " + stamp(c.seen), t.muted).text_size(11));
    body.child(panel.child(box));
  }
  return root.child(body);
}
