// Small stand-ins for Herdr's main layout and sheet-tabs mod, written for the tests. They carry
// only the anchors the tests need; Herdr's own sources are not copied.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const stockLayout = JSON.stringify({
  id: 'root', type: 'row', options: { pane_gaps: { kind: 'choice', default: 'off', choices: [] } },
  children: [
    { id: 'sidebar', type: 'column', children: [] },
    { id: 'work', type: 'column', children: [
      { id: 'tabs', type: 'block', size: { px: 46 }, window_drag: true, content: { mod: 'sheet-tabs' } },
      { id: 'sheet', type: 'row', children: [
        { id: 'main', type: 'block', content: { tab: 'active' } },
        { id: 'panel', type: 'column', hidden: true, children: [
          { id: 'panel-body', type: 'stack', active: 'files', children: [
            { id: 'files', type: 'block', content: { mod: 'files' } },
            { id: 'changes', type: 'block', content: { mod: 'changes' } },
          ] },
        ] },
      ] },
    ] },
  ],
});
export const stockMain = [
  'import { View, div, svg } from "gpui-kit";',
  'import { h_flex } from "gpui-base";',
  'import { checking, run, shared, openOverlay, theme } from "herdr";',
  'import { helper } from "./sidebar.js";',
  'export default class Tabs extends View {',
  '  render(cx) {',
  '    const t = theme();',
  '    const enabled = shared("workspace.panels") ?? ["files", "changes"];',
  '    const tabRoom = 900;',
  '    const panelWidths = (enabled.includes("files") ? 64 : 0) + (enabled.includes("changes") ? 86 : 0);',
  '    const iconWidths = enabled.filter(panel => panel === "files" || panel === "changes").length * 32;',
  '    const panelLabels = helper > 0, panelIcons = true;',
  '    const stop = (_e, cx) => cx.stop_propagation();',
  '    const panelButton = (id, label, icon) => h_flex().id("panel-" + id).child(svg(icon)).when(panelLabels, el => el.child(label))',
  '      .on_click(() => run("layout.select", { stack: "panel-body", child: id }));',
  '    const more = () => openOverlay({ mod: "sheet-tabs", kind: "popup", width: 220 });',
  '    return h_flex().on_mouse_down("left", stop)',
  '      .child(h_flex()',
  '        .when(panelIcons && enabled.includes("files"), el => el.child(panelButton("files", "Files", "mods/files/file.svg")))',
  '        .when(panelIcons && enabled.includes("changes"), el => el.child(panelButton("changes", "Changes", "mods/changes/changes.svg"))));',
  '  }',
  '}',
  '',
].join('\n');
export const stockTabs = { 'main.js': stockMain, 'mod.json': '{ "place": "none", "title": "Sheet tabs" }', 'sidebar.js': 'export const helper = 1;\n' };

/** Writes the stand-ins into a Herdr profile, as Desktop writes its shipped files on start. */
export function writeStock(home) {
  const put = (name, text) => { mkdirSync(dirname(join(home, name)), { recursive: true }); writeFileSync(join(home, name), text); };
  put('layouts/main.json', stockLayout);
  for (const [name, text] of Object.entries(stockTabs)) put('mods/sheet-tabs/' + name, text);
}
