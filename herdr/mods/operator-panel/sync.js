import { readWorkspaces } from "./context.js";

// Keep CLI output on the VM. Never pass an unsupported --check to a sync command.
export const syncQuery = String.raw`
const { hostname } = require("node:os");
const { lstatSync, realpathSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const [host, root] = process.argv.slice(1);
function check() {
  if (hostname() !== host || process.cwd() !== realpathSync(root)) return "unverified";
  const stat = path => lstatSync(path, { throwIfNoEntry: false });
  if (!stat("intelligence.yaml")) return "absent";
  if (!stat("intelligence.yaml").isFile() || !stat("intelligence.lock")?.isFile() ||
      !stat(".intelligence")?.isDirectory() || !stat(".intelligence/packages")?.isDirectory()) return "setup";
  if (stat(".intelligence/sync.lock")) return "busy";
  const bin = spawnSync("/usr/bin/which", ["intelligence"], { encoding: "utf8", timeout: 1500 }).stdout?.trim();
  if (!bin?.startsWith("/") || !realpathSync(bin).endsWith("/node_modules/@ainova-systems/intelligence/bin/intelligence.js")) return "cli";
  const run = (args, timeout) => spawnSync(bin, args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 65536, timeout,
  });
  const help = run(["--help"], 3500);
  if (help.status !== 0 || !/^\s*sync\s.*\[--check\]/m.test(help.stdout)) return "unsupported";
  const result = run(["sync", "--check"], 24000);
  if (result.error) return result.error.code === "ETIMEDOUT" ? "timeout" : "failed";
  const status = /^IS_STATUS=([\w-]+) IS_DETAIL=.*$/.exec(result.stdout.trim())?.[1];
  return ({ "0/ok": "current", "2/out-of-date": "drift", "6/needs-update": "update",
    "4/ahead-of-engine": "engine" })[result.status + "/" + status] ?? "failed";
}
try { process.stdout.write(check()); } catch { process.stdout.write("failed"); }
`;

const labels = new Map([
  ["current", "Up to date"], ["drift", "Sync needed"], ["update", "Project update needed"],
  ["engine", "CLI update needed"], ["absent", "Not configured"], ["setup", "Check setup"],
  ["busy", "Sync busy"], ["cli", "CLI unavailable"], ["unsupported", "Check unavailable"],
  ["timeout", "Timed out"], ["unverified", "Unverified folder"],
]);

export async function checkSync(p, m, exec, active) {
  const on = m.connection;
  const unknown = { label: "Unverified folder" };
  if (!on || p.stale || p.conflict || m.stale || !p.sources.includes(on)) return unknown;
  const index = await readWorkspaces(exec, on);
  const matches = index?.projects.filter(d => d.title === p.title);
  if (index?.host !== m.host || matches?.length !== 1 || !active()) return unknown;
  const cwd = matches[0].root;
  try {
    const result = await exec("/usr/bin/node", ["-e", syncQuery, "--", m.host, cwd], { on, cwd, timeout: 32000 });
    const code = result.code === 0 && result.stdout.trim();
    return { label: labels.get(code) ?? "Check failed", cwd, current: code === "current" };
  } catch { return { label: "Check failed", cwd }; }
}
