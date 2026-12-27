import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join, resolve } from 'node:path';
import { CONTRACT_VERSION, type OperationInput } from './contract.ts';
import { readCodexAgent } from './codex-agent.ts';
import { buildCommand, type EngineCommand } from './engines.ts';
import { shellQuote, type Herdr, type HerdrTab, type TerminalTags } from './herdr.ts';
import type { JobRecord } from './jobs.ts';
import type { Manifest, OperationSpec } from './manifest.ts';
import { runPath, writeJsonAtomic, type LaunchSpec } from './runfiles.ts';

/** The CLI entry the wrapper is started from: the built `cli.js`, or `cli.ts` when run from source. */
export const CLI_ENTRY = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './cli.ts' : './cli.js', import.meta.url));

export interface PreparedRun {
  runDir: string;
  command: EngineCommand;
  launch: LaunchSpec;
  input: OperationInput;
}

export function jobTitle(job: JobRecord): string {
  return `${job.subject ? `${job.subject} ` : ''}op:${job.operation}`;
}

/** The run directory of a job's current attempt. */
export function runDirFor(manifest: Manifest, job: JobRecord): string {
  return join(manifest.runtime.stateDir, 'runs', job.id, `a${job.attempt}`);
}

/** How long an attended session keeps its terminal after the result file appears, to finish its last message. */
export const ATTENDED_CLOSE_GRACE_MS = 5_000;

/**
 * Writes the run directory: the contract input file and the wrapper's launch spec. `attended` is
 * an interactive operation that got its terminal; one that did not runs as an agent.
 */
export async function prepareRun(manifest: Manifest, job: JobRecord, op: OperationSpec, options: { cwd: string; threadId?: string; dryRun: boolean; attended?: boolean; member?: string; session?: { id: string; resume: boolean }; retain?: boolean; host?: string; slotHolds?: OperationInput['slotHolds']; notes?: OperationInput['notes'] }): Promise<PreparedRun> {
  const runDir = runDirFor(manifest, job);
  await rm(runDir, { recursive: true, force: true });
  await mkdir(runDir, { recursive: true });
  const inputPath = runPath(runDir, 'input');
  const resultPath = runPath(runDir, 'result');
  const codexAgent = op.engine === 'codex' && op.agent ? await readCodexAgent(join(options.cwd, '.codex', 'agents', `${op.agent}.toml`)) : undefined;
  // Claude takes the schema itself, and the agent only where the run's checkout defines it for Claude.
  const jsonSchema = op.structuredOutput && op.schema ? JSON.stringify(JSON.parse(await readFile(resolve(manifest.root, op.schema), 'utf8'))) : undefined;
  const claudeAgentFile = op.structuredOutput && op.agent ? join(options.cwd, '.claude', 'agents', `${op.agent}.md`) : undefined;
  const claudeAgentPrompt = claudeAgentFile && existsSync(claudeAgentFile) ? agentBody(await readFile(claudeAgentFile, 'utf8')) : undefined;
  const command = buildCommand(op, {
    root: manifest.root,
    cwd: options.cwd,
    runDir,
    inputPath,
    resultPath,
    workflow: job.workflow,
    operation: job.operation,
    subject: job.subject,
    ...(options.threadId ? { threadId: options.threadId } : {}),
    ...(codexAgent ? { codexAgent } : {}),
    ...(options.attended ? { attended: true } : {}),
    ...(manifest.runtime.sessionQuestions ? { sessionQuestions: true } : {}),
    ...(options.session ? { session: options.session } : {}),
    ...(jsonSchema !== undefined ? { jsonSchema } : {}),
    ...(claudeAgentPrompt ? { claudeAgentPrompt } : {}),
  });
  const input: OperationInput = {
    contract: CONTRACT_VERSION,
    run: { id: `${job.id}-a${job.attempt}`, jobId: job.id, project: manifest.project, workflow: job.workflow, operation: job.operation, attempt: job.attempt },
    subject: job.subject,
    input: job.input,
    trigger: job.trigger,
    resultPath,
    dryRun: options.dryRun,
    ...(options.member ? { member: options.member } : {}),
    ...(options.slotHolds ? { slotHolds: options.slotHolds } : {}),
    ...(options.notes && options.notes.length > 0 ? { notes: options.notes } : {}),
    ...(op.kind !== 'script' ? { agent: { engine: op.engine, ...(op.skill ? { skill: op.skill } : {}), ...(op.agent ? { agent: op.agent } : {}), ...(command.outputPath ? { outputPath: command.outputPath } : {}) } } : {}),
  };
  const launch: LaunchSpec = {
    ...(options.host ? { host: options.host } : {}),
    jobId: job.id,
    attempt: job.attempt,
    title: jobTitle(job),
    argv: command.argv,
    cwd: options.cwd,
    env: {
      ...op.env,
      OPERATOR_INPUT: inputPath,
      OPERATOR_RESULT: resultPath,
      OPERATOR_RUN_ID: input.run.id,
      OPERATOR_MANIFEST: manifest.path,
      ...(options.dryRun ? { OPERATOR_DRY_RUN: '1' } : {}),
      // A command run as an interactive operation learns it owns a terminal a person may attend.
      ...(options.attended ? { OPERATOR_ATTENDED: '1' } : {}),
    },
    timeoutMs: op.timeoutMs,
    suspendQuotaTimeout: Boolean(options.attended) && ![op.pool, op.limit].some((name) => name && manifest.pools.get(name)?.kind === 'limit'),
    ...(op.engine !== 'command' ? { provider: op.engine } : {}),
    ...(command.session ? { claudeSession: command.session } : {}),
    ...(command.codexThread ? { codexThread: command.codexThread } : {}),
    ...(options.retain ? { retainedTab: true } : {}),
    ...(options.attended ? { attended: { resultPath, graceMs: ATTENDED_CLOSE_GRACE_MS, ...(options.retain ? { retain: true } : op.keepTabMs > 0 ? { keepMs: op.keepTabMs } : {}) } } : {}),
    ...(manifest.envFile ? { envFile: manifest.envFile } : {}),
    ...(manifest.envKeys ? { envKeys: manifest.envKeys } : {}),
  };
  await writeJsonAtomic(inputPath, input);
  await writeJsonAtomic(runPath(runDir, 'launch'), launch);
  return { runDir, command, launch, input };
}

/** Starts the wrapper as a detached child, so a daemon restart does not end the run. */
export async function startHeadless(runDir: string): Promise<number> {
  const child = spawn(process.execPath, [CLI_ENTRY, 'job-exec', runDir], { cwd: runDir, detached: true, stdio: 'ignore' });
  await new Promise<void>((resolveSpawn, rejectSpawn) => {
    child.once('spawn', resolveSpawn);
    child.once('error', rejectSpawn);
  });
  child.unref();
  return child.pid ?? 0;
}

/** Opens a tab of its own in the target herdr workspace; the wrapper starts there separately. */
export async function openHerdrTab(herdr: Herdr, workspace: string, cwd: string, title: string, tags?: TerminalTags): Promise<HerdrTab | { degraded: string }> {
  if (!(await herdr.available())) return { degraded: 'herdr is not reachable' };
  const workspaceId = await herdr.findWorkspace(workspace);
  if (!workspaceId) return { degraded: `herdr workspace ${workspace} not found` };
  return herdr.createTab(workspaceId, cwd, title, tags);
}

export async function startInHerdr(herdr: Herdr, paneId: string, runDir: string): Promise<void> {
  await herdr.runInPane(paneId, [process.execPath, CLI_ENTRY, 'job-exec', runDir].map(shellQuote).join(' '));
}

/** A Claude agent definition without its frontmatter: the instructions an appended system prompt carries. */
export function agentBody(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/^---\r?\n(?:[\s\S]*?\r?\n)?---(?:\r?\n|$)/, '').trim();
}
