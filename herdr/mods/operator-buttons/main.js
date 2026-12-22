// The Operator and Tasks buttons: a small block the installer docks at the start of the tab row.
// Each button opens its view over the window; a second click closes it.
import { View, svg } from "gpui-kit";
import { h_flex } from "gpui-base";
import { run, theme } from "herdr";

// The tab row's own height for tabs and buttons, so these sit on the same line as Files and Changes.
const ROW_HEIGHT = 35;
const BUTTONS = [
  { id: "operator", label: "Operator", icon: "mods/workspace-chrome/server.svg", mod: "operator-panel" },
  { id: "tasks", label: "Tasks", icon: "mods/workspace-chrome/circle-check.svg", mod: "task-board" },
];

export default class OperatorButtons extends View {
  render() {
    const t = theme();
    // A press on a button must not start a window drag on the block around it.
    const stop = (_e, cx) => cx.stop_propagation();
    return h_flex().id("operator-buttons").size_full().items_end().pl(11).pr(2)
      .child(h_flex().h(ROW_HEIGHT).flex_none().items_center().gap(2).children(BUTTONS.map(b =>
        h_flex().id("operator-button-" + b.id).h(28).px(9).gap(6).flex_none().items_center().rounded(7)
          .accessibility_label(b.label).text_size(12.5).text_color(t.muted).hover(s => s.bg(t.hover))
          .on_mouse_down("left", stop).on_click(() => run("mod.open", { name: b.mod }))
          .child(svg(b.icon).size(14)).child(b.label))));
  }
}
