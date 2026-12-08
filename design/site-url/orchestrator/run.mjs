#!/usr/bin/env node
/**
 * Multi-agent orchestrator. Deterministic code owns the phase graph, the locks, the ledger and
 * every verdict; agents only do judgement work inside scopes this file hands them.
 *
 *   node design/site-url/orchestrator/run.mjs --url <live-url> --target-path <page> --aem-port 4506
 *   node design/site-url/orchestrator/run.mjs --figma-url <figma-link> --target-path <page> --aem-port 4506
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';

import { runAgentRole } from './agent.mjs';
import { createRenderer, formatDuration } from './console.mjs';
import { findCopilot, listAvailableModels, modelEfforts } from './copilot.mjs';
import { applyContributions, validateContribution, verifyComposeTargets } from './contributions.mjs';
import { acquireAssets, ensureFilterRoot } from './assets.mjs';
import {
  describeBrokenBundles, focusedTestPlan, planDeployment, runDeployment, runValidation,
  validationPlan, verifyBundles,
} from './deploy.mjs';
import {
  assertFigmaMcp, captureFigmaSource, ensureFigmaSignIn, FigmaMcpError, figmaLogin, isFigmaUrl, normalizeFrameIds,
  parseFigmaUrl, reusableCapture,
} from './figma.mjs';
import { parityComponents, planSummary, sharedDesignPaths, validatePlan } from './plan.mjs';
import {
  advanceRound, applyParity, createLedger, environmentBlocked, finalizeLedger, ledgerSnapshot,
  PAGE_SCOPE_ID, recordAttempt, routeFailures, terminalStatus,
} from './remediation.mjs';
import { buildReport, writeReport } from './report.mjs';
import { openTimings } from './timings.mjs';
import {
  captureFiles, collectChanges, createWorkspace, mergeChanges, removeWorkspace, restoreFiles, snapshotTree, watchTree,
} from './workspaces.mjs';
import { ensureCopilot, ensureTools } from '../tools/setup.mjs';
import { explainParity } from '../tools/lib/verdict.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const siteUrlDir = path.dirname(here);
const defaultRepoRoot = path.resolve(siteUrlDir, '../..');
const promptsDir = path.join(siteUrlDir, 'prompts');
const toolsDir = path.join(siteUrlDir, 'tools');

const PHASES = ['discover', 'plan', 'foundations', 'assets', 'fanout', 'compose', 'deploy', 'parity', 'remediation', 'report'];

/** Roles that spawn an agent. One model and one effort govern every one of them. */
export const AGENT_ROLES = ['planner', 'foundations', 'component', 'remediation'];

/**
 * What a run is allowed to call a pass, scaled to how hard it was asked to think. Cheap reasoning
 * is for iterating on structure, not for certifying fidelity, so the bar moves with the effort
 * rather than letting a low-effort run claim the same result as a full one. The structured gates
 * — typography, colour, spacing, geometry — are unaffected and stay exact at every level.
 */
export const EFFORT_THRESHOLDS = Object.freeze({
  max: 0.9,
  xhigh: 0.9,
  high: 0.85,
  medium: 0.75,
  low: 0.55,
  minimal: 0.55,
  none: 0.55,
});

/** A model that manages its own reasoning gets the same bar as an explicit high-effort run. */
export function thresholdForEffort(effort, fallback = DEFAULTS.threshold) {
  return EFFORT_THRESHOLDS[effort] ?? fallback;
}

const TUNING_FILE = 'run-tuning.json';
const FOUNDATIONS_VERDICT = 'foundations.json';
const COMPOSE_RECEIPT = 'compose.json';

// Content-package sources; every one is built after foundations, whatever it touched.
const CONTENT_SOURCE = /^[^/]+\/src\/main\/content\/jcr_root\//;

/** Single source of truth for run defaults, shared by the CLI and direct orchestrate() calls. */
export const DEFAULTS = Object.freeze({
  aemHost: 'localhost',
  aemPort: 4502,
  aemUser: 'admin',
  breakpoints: [375, 768, 1440],
  maxParallel: 4,
  componentAttempts: 4,
  threshold: 0.85,
  maxParityRetries: 2,
  planRepairs: 2,
  foundationsRepairs: 2,
  // How long discovery waits for scripts to finish mutating the layout before it scans.
  settleMs: 3000,
});

function readPrompt(name) {
  return fs.readFileSync(path.join(promptsDir, name), 'utf8');
}

/**
 * A role's standing instructions: the shared contract and the role prompt, plus — only for a
 * Figma source — the note on how to read the captured design.
 */
export function rolePrompt(file, { figmaDir } = {}) {
  const parts = [readPrompt('_contract.md'), '', readPrompt(file)];
  if (figmaDir) {
    parts.push([
      '', readPrompt('_figma-source.md').trimEnd(), '',
      '### Figma source', '',
      `- design: \`${path.join(figmaDir, 'design.json')}\``,
      `- frame renders: \`${path.join(figmaDir, 'frames')}\``,
      `- snapshot: \`${path.join(figmaDir, 'index.html')}\` (assets in \`${path.join(figmaDir, 'assets')}\`)`,
    ].join('\n'));
  }
  return parts.join('\n');
}

/** One model and one effort for the whole run, so every agent's work is comparable. */
export function agentTuning(options) {
  return { model: options.model, effort: options.effort };
}

/** Matches a model by id or display name, so either form may be typed or passed as a flag. */
export function findModel(models, wanted) {
  const needle = String(wanted).toLowerCase();
  return models.find((model) => model.id.toLowerCase() === needle || model.name?.toLowerCase() === needle);
}

/** Reasoning is the expensive part, so the newest Opus is offered first when the account has it. */
export function preferredModelIndex(models) {
  const opus = models
    .map((model, index) => ({ model, index }))
    .filter(({ model }) => /opus/i.test(`${model.name} ${model.id}`))
    .sort((left, right) => right.model.name.localeCompare(left.model.name, undefined, { numeric: true }));
  if (opus.length) return opus[0].index;
  const auto = models.findIndex((model) => model.id === 'auto');
  return auto >= 0 ? auto : 0;
}

export function describeModel(model, index) {
  const efforts = modelEfforts(model);
  const effort = efforts.length ? `effort: ${efforts.join('/')}` : 'effort: managed by model';
  const billing = model.billing?.multiplier === undefined ? '' : `; billing: ${model.billing.multiplier}x`;
  return `  ${index + 1}. ${model.name} (${model.id}); ${effort}${billing}`;
}

/**
 * Settles the model and the effort together against what the account actually has. A model that
 * manages its own reasoning takes no effort flag at all, and one that does advertises exactly
 * which levels it accepts, so an impossible pairing is refused here rather than mid-run.
 */
export function selectTuning(models, wanted) {
  if (!models.length) {
    throw new Error('The authenticated GitHub account returned no enabled Copilot models.');
  }
  const model = findModel(models, wanted.model);
  if (!model) {
    throw new Error(`Model "${wanted.model}" is not available to this account.`
      + ` Available: ${models.map((entry) => entry.id).join(', ')}`);
  }

  const efforts = modelEfforts(model);
  if (!efforts.length) {
    if (wanted.effort) {
      throw new Error(`Model "${model.name}" manages its own reasoning and accepts no effort setting.`);
    }
    return { model: model.id, effort: null, efforts };
  }
  const effort = wanted.effort || (efforts.includes('high') ? 'high' : efforts[0]);
  if (!efforts.includes(effort)) {
    throw new Error(`Model "${model.name}" supports effort ${efforts.join('/')}, not "${effort}".`);
  }
  return { model: model.id, effort, efforts };
}

/** Asks for whatever was not supplied, offering the account's real models by number. */
export async function promptForTuning(models, wanted, { input = process.stdin, output = process.stdout } = {}) {
  const rl = readline.createInterface({ input, output });
  try {
    let chosenModel = wanted.model;
    if (!chosenModel) {
      output.write('\nModels available to the authenticated GitHub account:\n');
      models.forEach((model, index) => output.write(`${describeModel(model, index)}\n`));
      const fallback = preferredModelIndex(models);
      const answer = (await rl.question(`Select model [${fallback + 1}]: `)).trim();
      const index = answer ? Number.parseInt(answer, 10) - 1 : fallback;
      if (!Number.isInteger(index) || index < 0 || index >= models.length) {
        throw new Error(`Model selection must be a number between 1 and ${models.length}.`);
      }
      chosenModel = models[index].id;
    }

    const efforts = modelEfforts(findModel(models, chosenModel) || {});
    let chosenEffort = wanted.effort;
    if (!chosenEffort && efforts.length) {
      const fallback = efforts.includes('high') ? 'high' : efforts[0];
      output.write('\nReasoning effort:\n');
      efforts.forEach((level, index) => output.write(`  ${index + 1}. ${level}\n`));
      const answer = (await rl.question(`Select effort [${efforts.indexOf(fallback) + 1}]: `)).trim();
      chosenEffort = efforts[Number.parseInt(answer, 10) - 1] || answer || fallback;
    }
    return selectTuning(models, { model: chosenModel, effort: chosenEffort });
  } finally {
    rl.close();
  }
}

/** One DAM folder per authored page, so re-running a different source cannot mix two sites' assets. */
function damPathFor(targetPath) {
  return String(targetPath).replace(/^\/content\//, '/content/dam/');
}

function readJson(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Artefacts from an earlier run that are safe to reuse. Every one is re-verified here rather
 * than trusted, so a resume can never build on a stale plan or a half-written phase.
 */
export function readCheckpoint({
  evidenceDir, siteUrl, figmaUrl, figmaFrames, targetPath,
}) {
  const checkpoint = {
    discovery: null, plan: null, foundations: false, assets: null, workers: [],
  };

  const discovery = readJson(path.join(evidenceDir, 'discovery', 'discovery.json'));
  if (!discovery?.instances?.length || discovery.status !== 'PASS') return checkpoint;
  // Resuming onto a different source would reuse the wrong evidence and the wrong assets.
  if (figmaUrl) {
    const figma = discovery.source?.figma;
    if (discovery.source?.kind !== 'figma' || figma?.url !== figmaUrl) return checkpoint;
    if (figmaFrames?.length && figma.frames?.map((frame) => frame.id).join(',') !== figmaFrames.join(',')) return checkpoint;
  } else {
    if (discovery.source?.kind === 'figma') return checkpoint;
    const recorded = discovery.source?.requested_url || discovery.source?.final_url;
    if (siteUrl && recorded && recorded !== siteUrl) return checkpoint;
  }
  checkpoint.discovery = discovery;

  const plan = readJson(path.join(evidenceDir, 'plan.json'));
  if (!plan?.components?.length || plan.source_fingerprint !== discovery.source_fingerprint) return checkpoint;
  // A plan that authors a different page cannot be reused: its contribution paths, its page
  // skeleton and the foundations work behind it all belong to the old target.
  if (targetPath && plan.shared?.page_path !== targetPath) return checkpoint;
  checkpoint.plan = plan;

  // The orchestrator's verdict, not the agent's; runs that predate it fall back to the agent result.
  const foundations = readJson(path.join(evidenceDir, FOUNDATIONS_VERDICT))
    ?? readJson(path.join(evidenceDir, 'agents', 'foundations', 'result.json'));
  checkpoint.foundations = foundations?.status === 'PASS';
  if (!checkpoint.foundations) return checkpoint;

  const assets = readJson(path.join(evidenceDir, 'assets.json'));
  checkpoint.assets = assets?.status === 'PASS' ? assets : null;
  if (!checkpoint.assets) return checkpoint;

  // A cancelled fan-out banks whatever finished, so a partial set is still worth reusing.
  const workers = readJson(path.join(evidenceDir, 'workers.json'));
  const ids = new Set(plan.components.map((component) => component.id));
  checkpoint.workers = Array.isArray(workers)
    ? workers.filter((entry) => entry?.status === 'PASS' && ids.has(entry.component_id))
    : [];

  return checkpoint;
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  return filePath;
}

export function parseArgs(argv) {
  const options = {
    ...DEFAULTS,
    breakpoints: [...DEFAULTS.breakpoints],
    aemHost: process.env.AEM_HOST || DEFAULTS.aemHost,
    aemPort: Number.parseInt(process.env.AEM_PORT || String(DEFAULTS.aemPort), 10),
    aemUser: process.env.AEM_USER || DEFAULTS.aemUser,
    dryRun: false,
  };
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    switch (flag) {
      case '--url': options.siteUrl = value; index += 1; break;
      case '--figma-url': options.figmaUrl = value; index += 1; break;
      case '--figma-frames': options.figmaFrames = normalizeFrameIds(value); index += 1; break;
      case '--figma-login': options.figmaLogin = true; break;
      case '--target-path': options.targetPath = value; index += 1; break;
      case '--aem-host': options.aemHost = value; index += 1; break;
      case '--aem-port': options.aemPort = Number.parseInt(value, 10); index += 1; break;
      case '--aem-user': options.aemUser = value; index += 1; break;
      case '--breakpoints':
        options.breakpoints = value.split(',').map((entry) => Number.parseInt(entry.trim(), 10));
        options.breakpointsGiven = true;
        index += 1;
        break;
      case '--settle-ms': options.settleMs = Number.parseInt(value, 10); index += 1; break;
      case '--max-parallel': options.maxParallel = Number.parseInt(value, 10); index += 1; break;
      case '--component-attempts': options.componentAttempts = Number.parseInt(value, 10); index += 1; break;
      case '--visual-pass-ratio': options.threshold = Number.parseFloat(value); options.thresholdPinned = true; index += 1; break;
      case '--max-parity-retries': options.maxParityRetries = Number.parseInt(value, 10); index += 1; break;
      case '--evidence-dir': options.evidenceDir = value; index += 1; break;
      case '--resume': options.resume = value; index += 1; break;
      case '--model': options.model = value; index += 1; break;
      case '--effort': options.effort = value; index += 1; break;
      case '--list-models': options.listModels = true; break;
      case '--dry-run': options.dryRun = true; break;
      case '--help': options.help = true; break;
      default:
        // One run, one setting: a per-role override would make agents' work incomparable.
        if (flag.startsWith('--model:') || flag.startsWith('--effort:')) {
          throw new Error(`${flag} is not supported: one model and one effort govern the whole run.`);
        }
        if (!flag.startsWith('--') && !options.siteUrl && !options.figmaUrl) options.siteUrl = flag;
        else throw new Error(`Unknown argument: ${flag}`);
    }
  }
  if (options.siteUrl && options.figmaUrl) throw new Error('Pass either --url or --figma-url, not both.');
  assertWebsiteUrl(options.siteUrl, '--url');
  return options;
}

/**
 * A Figma design is migrated only with --figma-url, which is also the only way a run ever needs
 * the Figma MCP. A Figma link given as a website is refused instead.
 */
export function assertWebsiteUrl(value, setting) {
  if (value && isFigmaUrl(value)) {
    throw new Error(`${setting} is for a website. To migrate a Figma design, pass the link with --figma-url.`);
  }
}

/** Runs tasks with a bounded pool; this is the only place real parallelism happens. */
async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(items[index], index);
    }
  });
  await Promise.all(runners);
  return results;
}

/** Names what changed under a phase that merges agents' work, and how to carry on. */
function describeEdits(files, during, runId) {
  const shown = files.length > 8 ? `${files.slice(0, 8).join(', ')} and ${files.length - 8} more` : files.join(', ');
  return `${files.length} file(s) changed in the repository during ${during}, outside any merge: ${shown}. `
    + `Nothing was merged over them. Finish editing, then rerun the same command with --resume ${runId};`
    + ' edits made between runs are kept and deployed';
}

/** One launch of a run is one timing session; every way out of it, failure included, closes it. */
export async function orchestrate(rawOptions, services) {
  const timings = openTimings(services.evidenceDir, { runId: services.runId, resumed: Boolean(rawOptions.resume) });
  try {
    const outcome = await runStages(rawOptions, services, timings);
    const sessionSeconds = timings.finish(outcome.status);
    if (outcome.state && outcome.state.duration_seconds === undefined) outcome.state.duration_seconds = sessionSeconds;
    return { ...outcome, timings: timings.summary() };
  } catch (error) {
    timings.finish('ERROR');
    throw error;
  }
}

async function runStages(rawOptions, services, timings) {
  const {
    copilot, renderer, runId, evidenceDir, runTool, spawnFn, execFn,
  } = services;
  const repoRoot = services.repoRoot || defaultRepoRoot;
  // orchestrate() is called directly by tests as well as by the CLI, so defaults live here.
  const options = { ...DEFAULTS, ...rawOptions };

  const phases = [];
  const invocations = [];
  /** Every agent process is timed so the report can attribute the run's wall clock. */
  const track = (invocation, extra = {}) => {
    invocations.push({
      role: invocation.role,
      id: invocation.id,
      status: invocation.status,
      duration_seconds: invocation.durationSeconds ?? null,
      ...extra,
    });
    return invocation;
  };
  const startPhase = (name) => {
    const entry = { name, status: 'RUNNING', started_at: Date.now() };
    phases.push(entry);
    renderer.stageStarted(name);
    timings.stageStarted(name);
    return entry;
  };
  const endPhase = (entry, status, message) => {
    entry.status = status;
    entry.duration_seconds = Number(((Date.now() - entry.started_at) / 1000).toFixed(2));
    renderer.stageFinished(entry.name, status, message);
    timings.stageFinished(entry.name, status, { reused: Boolean(entry.reused) });
    return entry;
  };
  const reusePhase = (entry, message) => {
    entry.reused = true;
    return endPhase(entry, 'PASS', `reused · ${message}`);
  };

  const checkpoint = options.resume
    ? readCheckpoint({
      evidenceDir,
      siteUrl: options.siteUrl,
      figmaUrl: options.figmaUrl,
      figmaFrames: options.figmaFrames,
      targetPath: options.targetPath,
    })
    : {
      discovery: null, plan: null, foundations: false, assets: null, workers: [],
    };
  // A Figma source is read through its captured snapshot; agents get its design files too.
  const figmaDir = options.figmaUrl ? path.join(evidenceDir, 'figma-source') : null;
  const promptFor = (file) => rolePrompt(file, { figmaDir });

  // Cheap reasoning is for iterating, not for certifying, so the bar it may claim moves with it.
  // An explicit --visual-pass-ratio still wins: a stated number is never overridden.
  if (!options.thresholdPinned) {
    options.threshold = thresholdForEffort(options.effort, options.threshold);
  }

  // One run, one setting: banked so a resume cannot silently compare work made under one
  // model against work made under another.
  writeJson(path.join(evidenceDir, TUNING_FILE), {
    model: options.model ?? null,
    effort: options.effort ?? null,
    threshold: options.threshold,
    maxParityRetries: options.maxParityRetries,
    updated_at: new Date().toISOString(),
  });

  const state = {
    run_id: runId,
    inputs: {
      SITE_URL: options.siteUrl,
      ...(options.figmaUrl ? { FIGMA_URL: options.figmaUrl, FIGMA_FRAMES: options.figmaFrames || 'auto' } : {}),
      AEM_HOST: options.aemHost,
      AEM_PORT: options.aemPort,
      BREAKPOINTS: options.breakpoints,
      VISUAL_PASS_RATIO: options.threshold,
      MODEL: options.model || 'auto',
      EFFORT: options.effort || 'default',
    },
    started_at: Date.now(),
  };
  if (timings.previous.sessions) {
    renderer.note(`resumed: ${timings.previous.sessions} earlier session(s) already spent `
      + `${formatDuration(timings.previous.total_seconds)} (timings.json)`);
  }

  // 1. Discovery — deterministic, no model. A Figma source is first captured through the Figma
  // MCP server and built into a static snapshot, which discovery then scans like any live page.
  let phase = startPhase('discover');
  const discoveryDir = path.join(evidenceDir, 'discovery');
  let discovery = checkpoint.discovery;
  if (!discovery) {
    let sourceUrl = options.siteUrl;
    const sourceArgs = [];
    if (figmaDir) {
      const captured = await (services.captureFigma || captureFigmaSource)({
        figmaUrl: options.figmaUrl,
        frames: options.figmaFrames,
        outDir: figmaDir,
        copilot,
        model: options.model,
        effort: options.effort,
        spawnFn,
        fetchFn: options.fetchFn,
        renderer,
        cwd: repoRoot,
        server: options.figmaServer,
      });
      if (captured.status !== 'PASS') {
        endPhase(phase, 'FAIL', `Figma capture failed: ${captured.error}`);
        return { status: 'FAIL', phases, state };
      }
      const calls = captured.capture.mcp_calls || {};
      renderer.note(captured.reused
        ? 'Figma capture reused from this run; no Figma calls made'
        : `Figma capture: ${captured.capture.frames.length} frame(s) using ${(calls.use_figma || 0) + (calls.download_assets || 0)} Figma MCP call(s)`);
      const built = await runTool('figma-source', [path.join(toolsDir, 'figma-source.mjs'), '--capture', figmaDir]);
      const snapshot = readJson(path.join(figmaDir, 'snapshot.json'));
      if (built.code !== 0 || !snapshot?.url) {
        endPhase(phase, 'FAIL', 'figma-source tool could not build the snapshot');
        return { status: 'FAIL', phases, state };
      }
      sourceUrl = snapshot.url;
      // A Figma source's breakpoints are its frames' widths, whatever was configured.
      options.breakpoints = snapshot.breakpoints;
      sourceArgs.push('--figma-capture', path.join(figmaDir, 'capture.json'));
    }
    const discoveryResult = await runTool('discover', [
      path.join(toolsDir, 'discover.mjs'),
      '--url', sourceUrl,
      '--out', discoveryDir,
      '--breakpoints', options.breakpoints.join(','),
      '--settle-ms', String(options.settleMs),
      '--run-id', runId,
      ...sourceArgs,
    ]);
    if (discoveryResult.code !== 0) {
      endPhase(phase, 'FAIL', 'discovery tool failed');
      return { status: 'FAIL', phases, state };
    }
    discovery = JSON.parse(fs.readFileSync(path.join(discoveryDir, 'discovery.json'), 'utf8'));
  }
  if (figmaDir) {
    options.breakpoints = discovery.breakpoints;
    state.inputs.BREAKPOINTS = options.breakpoints;
  }
  const instanceOrder = new Map(discovery.instances.map((instance) => [instance.id, instance.order]));
  const discoverySummary = `${discovery.instances.length} instances, fingerprint ${discovery.source_fingerprint.slice(0, 20)}`;
  if (checkpoint.discovery) reusePhase(phase, discoverySummary);
  else endPhase(phase, 'PASS', discoverySummary);

  // 2. Planning — one sequential agent, bounded repairs, orchestrator-owned gate.
  phase = startPhase('plan');
  const planPath = path.join(evidenceDir, 'plan.json');
  let plan = null;
  let gate = null;
  let feedback = '';
  if (checkpoint.plan) {
    // The gate is deterministic, so re-running it costs nothing and re-derives the waves.
    const revalidated = validatePlan(checkpoint.plan, { discovery, runId: checkpoint.plan.run_id, pagePath: options.targetPath });
    if (revalidated.valid) {
      plan = checkpoint.plan;
      gate = revalidated;
    }
  }
  for (let attempt = 1; attempt <= options.planRepairs + 1 && !plan; attempt += 1) {
    const agentDir = path.join(evidenceDir, 'agents', `planner-${attempt}`);
    const task = [
      promptFor('planner.md'), '',
      '## Task', '',
      `- run_id: \`${runId}\``,
      `- discovery: \`${path.relative(repoRoot, path.join(discoveryDir, 'discovery.json'))}\``,
      `- source_fingerprint: \`${discovery.source_fingerprint}\``,
      `- breakpoints: ${options.breakpoints.join(', ')}`,
      `- page path: \`${options.targetPath}\` — set \`shared.page_path\` to exactly this, and root every`,
      '  content component\'s `contribution.path` in its `jcr:content`. Parity scores this page and no other.',
      `- write plan to: \`${path.relative(repoRoot, planPath)}\``,
      `- write result to: \`${path.relative(repoRoot, path.join(agentDir, 'result.json'))}\``,
      feedback,
    ].join('\n');

    const invocation = await runAgentRole({
      copilot, role: 'planner', id: `planner-${attempt}`, prompt: task, cwd: repoRoot,
      ...agentTuning(options), agentDir, renderer, spawnFn,
    });
    track(invocation, { phase: 'plan', attempt });
    if (invocation.status !== 'PASS' || !fs.existsSync(planPath)) {
      feedback = `\n## Previous attempt rejected\n\n${invocation.error || 'no plan.json was written'}\n`;
      continue;
    }
    const candidate = JSON.parse(fs.readFileSync(planPath, 'utf8'));
    gate = validatePlan(candidate, { discovery, runId, pagePath: options.targetPath });
    if (gate.valid) plan = candidate;
    else feedback = `\n## Previous plan rejected by the gate\n\n- ${gate.errors.join('\n- ')}\n`;
  }
  if (!plan) {
    endPhase(phase, 'FAIL', gate ? gate.errors.slice(0, 3).join('; ') : 'planner produced no valid plan');
    return { status: 'FAIL', phases, state, plan: null };
  }
  const summary = planSummary(plan, gate.waves);
  renderer.setKnownComponents?.(plan.components.map((component) => component.id));
  const planMessage = `${summary.components} components, ${summary.waves.length} waves, chrome via XF: ${summary.chrome.join(', ') || 'none'}`;
  if (plan === checkpoint.plan) reusePhase(phase, planMessage);
  else endPhase(phase, 'PASS', planMessage);

  // 3. Foundations — serialized; the only writer of shared design files.
  phase = startPhase('foundations');
  if (!checkpoint.foundations) {
    const verdictPath = path.join(evidenceDir, FOUNDATIONS_VERDICT);
    // Written first, so a run killed mid-phase cannot resume on a tree nobody checked.
    writeJson(verdictPath, { status: 'RUNNING' });
    // Foundations rewrites the skeletons compose fills, so compose's last write no longer tells an edit apart.
    fs.rmSync(path.join(evidenceDir, COMPOSE_RECEIPT), { force: true });
    const maxAttempts = options.foundationsRepairs + 1;
    let feedback = '';
    let validation = null;
    let attempt = 0;
    while (attempt < maxAttempts && validation?.status !== 'PASS') {
      attempt += 1;
      const id = attempt === 1 ? 'foundations' : `foundations-${attempt}`;
      const agentDir = path.join(evidenceDir, 'agents', id);
      const foundations = await runAgentRole({
        copilot,
        role: 'foundations',
        id,
        prompt: [
          promptFor('foundations.md'), '',
          '## Task', '',
          `- plan: \`${path.relative(repoRoot, planPath)}\``,
          `- discovery: \`${path.relative(repoRoot, path.join(discoveryDir, 'discovery.json'))}\``,
          `- page path: \`${options.targetPath}\` — build its skeleton and give it its own`,
          '  replace-mode filter root, not a `mode="merge"` one.',
          `- chrome fragments: ${plan.components.filter((c) => c.role === 'chrome').map((c) => c.contribution.path).join(', ') || 'none'}`,
          `- write result to: \`${path.relative(repoRoot, path.join(agentDir, 'result.json'))}\``,
          feedback,
        ].join('\n'),
        cwd: repoRoot,
        ...agentTuning(options),
        agentDir,
        renderer,
        spawnFn,
      });
      track(foundations, { phase: 'foundations', attempt });
      if (foundations.status !== 'PASS') {
        writeJson(verdictPath, { status: 'FAIL', attempts: attempt, error: foundations.error || 'foundations failed' });
        endPhase(phase, 'FAIL', foundations.error || 'foundations failed');
        return { status: 'FAIL', phases, state, plan };
      }
      // Every content package, all folders: afterwards a worker's check can only fail on its own files.
      validation = await runValidation({
        workspaceRoot: repoRoot,
        steps: validationPlan([...snapshotTree(repoRoot, options.workspace).keys()]
          .filter((file) => CONTENT_SOURCE.test(file))),
        execFn,
      });
      if (validation.status !== 'PASS' && attempt < maxAttempts) {
        renderer.warn(`foundations attempt ${attempt}/${maxAttempts} rejected: ${validation.label} does not build`);
        feedback = [
          '', `## Attempt ${attempt} of ${maxAttempts} was rejected`, '',
          `The tree does not build after your changes (${validation.label}):`, validation.detail, '',
          'Fix exactly this, then write your result again. The tree is not reset between attempts,',
          'so keep the rest of your work.',
        ].join('\n');
      }
    }
    writeJson(verdictPath, validation.status === 'PASS'
      ? { status: 'PASS', attempts: attempt }
      : { status: 'FAIL', attempts: attempt, label: validation.label, detail: validation.detail });
    if (validation.status !== 'PASS') {
      endPhase(phase, 'FAIL', `tree does not build after ${attempt} foundations attempt(s) (${validation.label}): `
        + validation.detail.split('\n')[0]);
      return { status: 'FAIL', phases, state, plan };
    }
  }
  // Compose runs after the fan-out, so its structural preconditions are checked here instead.
  // A resumed run re-checks too: the tree may have moved on since the skeleton was written.
  const contentFilter = plan.shared?.content_filter || 'ui.content/src/main/content/META-INF/vault/filter.xml';
  // Before the check, not after: the page root is computed from --target-path, so the orchestrator
  // owns it rather than failing the run because an agent forgot to write it.
  if (ensureFilterRoot({ repoRoot, filterPath: contentFilter, jcrPath: options.targetPath })) {
    renderer.note(`filter.xml now covers ${options.targetPath}`);
  }
  const composeProblems = verifyComposeTargets({ repoRoot, plan });
  if (composeProblems.length) {
    endPhase(phase, 'FAIL', `foundations left compose without a target: ${composeProblems.join('; ')}`);
    return { status: 'FAIL', phases, state, plan };
  }
  if (checkpoint.foundations) reusePhase(phase, 'tokens, template and policies already in the tree');
  else endPhase(phase, 'PASS', 'tokens, template and policies ready');

  // 4. Assets — deterministic; re-acquired every run so a changed source URL cannot leave orphans.
  phase = startPhase('assets');
  const damPath = plan.shared?.dam_path || damPathFor(options.targetPath);
  const damRoot = plan.shared?.dam_root || `ui.content/src/main/content/jcr_root${damPath}`;
  // Reuse only while every acquired binary is still on disk; a partial DAM must be re-fetched.
  const assetsIntact = checkpoint.assets?.manifest
    ?.every((entry) => fs.existsSync(path.join(repoRoot, damRoot, path.basename(entry.dam_path), '_jcr_content', 'renditions', 'original')));
  const assets = assetsIntact ? checkpoint.assets : await acquireAssets({
    repoRoot, discovery, damRoot, damPath, fetchFn: options.fetchFn,
  });
  writeJson(path.join(evidenceDir, 'assets.json'), assets);
  if (assets.status !== 'PASS') {
    endPhase(phase, 'FAIL', assets.failures.map((entry) => `${entry.url}: ${entry.reason}`).slice(0, 4).join('; '));
    return { status: 'FAIL', phases, state, plan, assets };
  }
  const assetsMessage = `${assets.manifest.length} assets in ${damPath}`;
  // Done here rather than in foundations: a resumed run skips that agent but still needs the root.
  const filterWritten = ensureFilterRoot({
    repoRoot,
    filterPath: contentFilter,
    jcrPath: damPath,
  });
  if (filterWritten) renderer.note(`filter.xml now covers ${damPath}`);
  if (assetsIntact) reusePhase(phase, assetsMessage);
  else endPhase(phase, 'PASS', assetsMessage);

  // 5. Fan-out — parallel component workers, one isolated checkout each.
  phase = startPhase('fanout');
  const byId = new Map(plan.components.map((component) => [component.id, component]));
  const claimed = new Map();
  const workerResults = [];
  let fanoutFailed = false;
  const planIndex = new Map(plan.components.map((component, index) => [component.id, index]));
  const persistWorkers = () => writeJson(
    path.join(evidenceDir, 'workers.json'),
    [...workerResults].sort((left, right) => (planIndex.get(left.component_id) ?? 0) - (planIndex.get(right.component_id) ?? 0)),
  );

  if (checkpoint.workers.length) {
    workerResults.push(...checkpoint.workers);
    // Re-claim their files so a rebuilt neighbour cannot overwrite work this run did not redo.
    for (const entry of checkpoint.workers) {
      for (const file of entry.applied || []) claimed.set(file, entry.component_id);
    }
  }
  const alreadyBuilt = new Set(workerResults.map((entry) => entry.component_id));
  // Nothing holds a workspace at this point; anything here is debris from a killed run.
  fs.rmSync(path.join(evidenceDir, 'workspaces'), { recursive: true, force: true });

  if (alreadyBuilt.size === plan.components.length) {
    reusePhase(phase, `${alreadyBuilt.size} components already built`);
  } else {
  // What is in the tree now is kept and shipped; a change made while workers run is refused.
  const guard = watchTree(repoRoot, options.workspace);
  let edited = [];
  for (const [waveIndex, wave] of gate.waves.entries()) {
    const pending = wave.filter((componentId) => !alreadyBuilt.has(componentId));
    if (!pending.length) continue;
    renderer.note(`wave ${waveIndex + 1}/${gate.waves.length}: ${pending.join(', ')}`);
    const waveResults = await pool(pending, options.maxParallel, async (componentId) => {
      // Banked per component, not per wave: a cancellation must not discard finished work.
      const outcome = await (async () => {
      const component = byId.get(componentId);
      renderer.componentStarted(componentId, `tier ${component.tier}${component.role === 'chrome' ? ' · XF chrome' : ''}`);
      const maxAttempts = options.componentAttempts;
      const history = [];
      let feedback = '';

      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {        const workspaceRoot = path.join(evidenceDir, 'workspaces', `${componentId}-attempt-${attempt}`);
        const workspace = createWorkspace(repoRoot, workspaceRoot, options.workspace);
        workspace.id = componentId;
        const agentDir = path.join(evidenceDir, 'agents', `component-${componentId}-attempt-${attempt}`);

        // A worker copy is large; it must be removed whatever the outcome.
        try {
          const invocation = await runAgentRole({
            copilot,
            role: 'component',
            id: componentId,
            componentId,
            prompt: [
              promptFor('component.md'), '',
              '## Task', '',
              '```json',
              JSON.stringify({
                component,
                breakpoints: options.breakpoints,
                assets: assets.manifest
                  .filter((entry) => entry.instances.some((id) => component.instances.includes(id)))
                  .map(({ source_url, dam_path, mime, alt, width, height }) => ({
                    source_url, dam_path, mime, alt, width, height,
                  })),
                evidence_slice: path.relative(repoRoot, path.join(discoveryDir, 'discovery.json')),
                result_path: path.relative(repoRoot, path.join(agentDir, 'result.json')),
              }, null, 2),
              '```',
              feedback,
            ].join('\n'),
            cwd: workspaceRoot,
            ...agentTuning(options),
            agentDir,
            renderer,
            spawnFn,
          });
          track(invocation, {
            phase: 'fanout', component_id: componentId, wave: waveIndex + 1, attempt,
          });
          history.push({ attempt, status: invocation.status, duration_seconds: invocation.durationSeconds });

          const changes = collectChanges(workspace, component.owned_paths);
          let rejection = null;

          if (!changes.valid) {
            rejection = `Your changes touched files outside your scope: ${changes.violations.slice(0, 8).join(', ')}.\n`
              + `You may only write: ${component.owned_paths.join(', ')}.\n`
              + 'Shared files are declared through the `contributions` block, never edited directly.';
          } else if (invocation.status === 'BLOCKED') {
            // An external prerequisite will not resolve by asking again.
            renderer.componentFinished(componentId, 'BLOCKED');
            return {
              component_id: componentId,
              status: 'BLOCKED',
              invocation,
              attempts: attempt,
              history,
              duration_seconds: invocation.durationSeconds,
              error: invocation.result?.notes || invocation.error || 'agent reported an external blocker',
            };
          } else if (invocation.status !== 'PASS') {
            const failing = (invocation.result?.checks || [])
              .filter((check) => check.status !== 'PASS')
              .map((check) => `${check.name}: ${check.evidence || 'no evidence given'}`);
            rejection = invocation.error
              || `Your result reported ${invocation.status}. Failing checks: ${failing.join('; ') || 'none recorded'}.`;
          } else {
            const contributionProblems = validateContribution(component, invocation.result, {
              instanceOrder, writtenFiles: changes.owned,
            });
            if (contributionProblems.length) {
              rejection = `Your \`contributions\` block cannot be composed onto the page:\n`
                + contributionProblems.map((problem) => `- ${problem}`).join('\n');
            } else {
              const validation = await runValidation({
                workspaceRoot,
                steps: validationPlan(changes.changed, {
                  focusedTests: invocation.result?.focused_test?.tests || [],
                }),
                execFn,
              });
              if (validation.status !== 'PASS') {
                rejection = `Your code does not build (${validation.label}):\n${validation.detail}`;
              }
            }
          }

          if (!rejection && invocation.status === 'PASS') {
            const merged = mergeChanges(workspace, repoRoot, changes, claimed, guard);
            if (merged.edited.length) {
              // Not the worker's fault, and a retry would meet the same edit.
              renderer.componentFinished(componentId, 'FAIL');
              return {
                component_id: componentId,
                status: 'FAIL',
                invocation,
                attempts: attempt,
                history,
                duration_seconds: invocation.durationSeconds,
                error: `not merged: ${merged.edited.join(', ')} changed in the repository while it was being built`,
              };
            }
            if (merged.conflicts.length) {
              rejection = `Another component already owns ${merged.conflicts.map((entry) => `${entry.path} (${entry.owner})`).join(', ')}. `
                + 'Keep your changes inside your own scope and declare shared content through `contributions`.';
            } else {
              renderer.componentFinished(componentId, 'PASS');
              return {
                component_id: componentId,
                status: 'PASS',
                invocation,
                attempts: attempt,
                history,
                duration_seconds: invocation.durationSeconds,
                result: invocation.result,
                applied: merged.applied,
              };
            }
          }

          history[history.length - 1].rejection = rejection;
          if (attempt < maxAttempts) {
            renderer.warn(`${componentId} attempt ${attempt}/${maxAttempts} rejected: ${rejection.split('\n')[0]}`);
            feedback = [
              '', `## Attempt ${attempt} of ${maxAttempts} was rejected`, '',
              rejection, '',
              'Fix exactly this, then write your result again. Do not repeat the rejected approach,',
              'and do not start from your previous attempt — this is a fresh checkout of the repository.',
            ].join('\n');
          } else {
            renderer.componentFinished(componentId, 'FAIL');
            return {
              component_id: componentId,
              status: 'FAIL',
              invocation,
              attempts: attempt,
              history,
              duration_seconds: invocation.durationSeconds,
              error: `exhausted ${maxAttempts} attempts; last rejection: ${rejection}`,
            };
          }
        } finally {
          removeWorkspace(workspaceRoot);
        }
      }
      return { component_id: componentId, status: 'FAIL', attempts: maxAttempts, history, error: 'no attempt produced a result' };
      })();
      workerResults.push(outcome);
      persistWorkers();
      return outcome;
    });
    edited = guard.drift();
    if (edited.length || waveResults.some((entry) => entry.status !== 'PASS')) {
      fanoutFailed = true;
      break;
    }
  }
  if (fanoutFailed) {
    const broken = workerResults.filter((entry) => entry.status !== 'PASS')
      .map((entry) => `${entry.component_id}: ${entry.error}`);
    endPhase(phase, 'FAIL', [...(edited.length ? [describeEdits(edited, 'fan-out', runId)] : []), ...broken].join('; '));
    return {
      status: 'FAIL', phases, state, plan, workerResults, edited,
    };
  }
  endPhase(phase, 'PASS', `${workerResults.length} components built across ${gate.waves.length} waves`
    + (alreadyBuilt.size ? `, ${alreadyBuilt.size} reused` : ''));
  }

  // 6. Compose — the orchestrator writes every shared file, except one changed since it last wrote it.
  phase = startPhase('compose');
  const receiptPath = path.join(evidenceDir, COMPOSE_RECEIPT);
  const composed = applyContributions({
    repoRoot,
    plan,
    results: workerResults.map((entry) => entry.result),
    instanceOrder: new Map(discovery.instances.map((instance) => [instance.id, instance.order])),
    receipt: readJson(receiptPath)?.files,
  });
  // Stored even on a conflict, so a file compose did write is never taken for an edit next time.
  writeJson(receiptPath, { files: composed.receipt });
  if (composed.conflicts.length) {
    const describe = (entry) => [
      entry.kind,
      entry.other && entry.other !== entry.component ? `${entry.component} vs ${entry.other}` : entry.component,
      entry.detail,
      entry.target || entry.property,
    ].filter(Boolean).join(' · ');
    endPhase(phase, 'FAIL', composed.conflicts.map(describe).join('; '));
    return { status: 'FAIL', phases, state, plan, conflicts: composed.conflicts };
  }
  for (const rename of composed.collected?.renames || []) {
    renderer.note(`${rename.component} node "${rename.from}" renamed to "${rename.to}" to keep the page unique`);
  }
  for (const file of composed.kept) {
    renderer.warn(`${file} changed since compose last wrote it; kept as it is, and deployed that way`);
  }
  endPhase(phase, 'PASS', `${composed.written.length} shared files composed`
    + (composed.kept.length ? `, ${composed.kept.length} kept as edited` : ''));

  // 7. Deploy — exclusive, deterministic, whole reactor.
  phase = startPhase('deploy');
  const checkBundles = () => verifyBundles({
    aemUrl: `http://${options.aemHost}:${options.aemPort}`,
    username: options.aemUser,
    password: process.env.AEM_PASSWORD,
    fetchFn: services.fetchFn || fetch,
  });
  const steps = [focusedTestPlan(workerResults), ...planDeployment(options.aemPort)].filter(Boolean);
  const deployment = await runDeployment({
    repoRoot, steps, renderer, execFn, logPath: path.join(evidenceDir, 'deploy.log'), writeLog: fs.appendFileSync,
  });
  writeJson(path.join(evidenceDir, 'deployment.json'), deployment);
  if (deployment.status !== 'PASS') {
    endPhase(phase, 'FAIL', `${deployment.failure.step} exited ${deployment.failure.exit_code}`);
    return { status: 'FAIL', phases, state, plan, deployment };
  }

  // A green build only proves the artefact was uploaded, not that the instance could start it.
  const bundles = await checkBundles();
  if (bundles.status === 'FAIL') {
    deployment.bundles = bundles;
    writeJson(path.join(evidenceDir, 'deployment.json'), deployment);
    renderer.note(`unresolved bundles:\n${describeBrokenBundles(bundles.broken)}`);
    endPhase(phase, 'FAIL', `${bundles.broken.length} bundle(s) did not start: `
      + bundles.broken.map((entry) => entry.symbolicName).join(', '));
    return { status: 'FAIL', phases, state, plan, deployment };
  }
  if (bundles.status === 'UNKNOWN') renderer.note(`bundle check skipped: ${bundles.reason}`);
  endPhase(phase, 'PASS', `${deployment.executed.length} steps`
    + (bundles.status === 'PASS' ? `, ${bundles.total} bundles active` : ''));

  // 7. Parity + 8. bounded remediation.
  const targetUrl = options.targetPath
    ? `http://${options.aemHost}:${options.aemPort}${options.targetPath}.html?wcmmode=disabled`
    : null;
  const parityDir = path.join(evidenceDir, 'parity');
  const parityConfigPath = path.join(parityDir, 'parity-config.json');
  writeJson(parityConfigPath, {
    run_id: runId,
    source_url: discovery.source.final_url,
    targets: [{ mode: 'disabled', url: targetUrl }],
    breakpoints: options.breakpoints,
    threshold: options.threshold,
    auth: { username: options.aemUser || 'admin', password_env: 'AEM_PASSWORD' },
    components: parityComponents(plan, discovery, options.breakpoints, {
      onNested: (entry, host, share) => renderer.note(`${entry.id} ${entry.instance} @${entry.source.bp} is not scored on its own: `
        + `${Math.round(share * 100)}% of it lies inside ${host.instance}, which is scored there`),
    }),
  });

  // Evidence paths are recorded relative to the parity directory, and agents run in a workspace
  // copy that excludes it, so only an absolute path is openable from where they stand.
  const evidenceFile = (value) => (value ? path.resolve(parityDir, value) : null);
  const withEvidence = (row) => ({
    ...row,
    side_by_side: evidenceFile(row.side_by_side),
    diff_mask: evidenceFile(row.diff_mask),
    source: { ...row.source, screenshot: evidenceFile(row.source?.screenshot) },
    target: { ...row.target, screenshot: evidenceFile(row.target?.screenshot) },
  });
  const compositeWithEvidence = (composite) => Object.fromEntries(
    Object.entries(composite || {}).map(([key, entry]) => [key, {
      ...entry,
      source: evidenceFile(entry.source),
      target: evidenceFile(entry.target),
      mask: evidenceFile(entry.mask),
      side_by_side: evidenceFile(entry.side_by_side),
    }]),
  );

  const runParity = async (cycle) => {
    const outcome = await runTool('parity', [
      path.join(toolsDir, 'parity.mjs'), '--config', parityConfigPath, '--out', parityDir, '--cycle', String(cycle),
    ]);
    const artefactPath = path.join(parityDir, 'parity.json');
    const artefact = fs.existsSync(artefactPath) ? JSON.parse(fs.readFileSync(artefactPath, 'utf8')) : null;
    // A crashed runner leaves the previous cycle's artefact in place, and reading it back would
    // report a stale measurement as a fresh one and spend an attempt on nothing.
    if (!artefact || artefact.cycle !== cycle) {
      return {
        artefact: null,
        code: outcome.code,
        error: `parity.mjs exited with code ${outcome.code} before writing parity.json for cycle ${cycle},`
          + ' so nothing was measured; its error is printed above',
      };
    }
    fs.copyFileSync(artefactPath, path.join(parityDir, `parity-cycle-${cycle}.json`));
    return { artefact, code: outcome.code };
  };

  phase = startPhase('parity');
  let cycle = 0;
  const first = await runParity(cycle);
  if (!first.artefact) {
    endPhase(phase, 'FAIL', first.error);
    return { status: 'FAIL', phases, state, plan };
  }
  let parity = first.artefact;
  const ledger = createLedger(plan.components.map((component) => component.id), {
    retries: options.maxParityRetries,
  });
  applyParity(ledger, parity);
  endPhase(phase, parity.status, explainParity(parity).headline);

  phase = startPhase('remediation');
  // Nothing an agent edits can move a score that was never taken against the right page.
  const blocked = environmentBlocked(parity);
  if (blocked) {
    writeJson(path.join(evidenceDir, 'remediation-ledger.json'), ledgerSnapshot(ledger));
    endPhase(phase, 'FAIL', `${blocked}; no edit can fix that, so fix it and rerun`);
    return { status: 'FAIL', phases, state, plan, parity, ledger: ledgerSnapshot(ledger) };
  }

  // A fix is built in its own checkout before it is merged, exactly as a fan-out worker's is.
  const buildProblem = async (workspaceRoot, changes) => {
    const validation = await runValidation({ workspaceRoot, steps: validationPlan(changes.changed), execFn });
    if (validation.status === 'PASS') return null;
    const first = validation.detail.split('\n')[0];
    return `it does not build (${validation.label})${first ? `: ${first}` : ''}`;
  };
  // Puts a round's merges back and redeploys, so the tree and AEM match the last measured cycle again.
  const revertRound = async (round, before, broken) => {
    if (!before.size) return `round ${round} could not redeploy (${broken}) although it merged nothing`;
    const keptDir = path.join(evidenceDir, `remediation-${round}-reverted`);
    restoreFiles(repoRoot, before, keptDir);
    const restored = await runDeployment({
      repoRoot,
      steps: planDeployment(options.aemPort),
      renderer,
      execFn,
      logPath: path.join(evidenceDir, 'deploy.log'),
      writeLog: fs.appendFileSync,
    });
    return `round ${round} broke the deploy (${broken}); its ${before.size} merged file(s) were reverted`
      + ` and kept in ${keptDir}, ${restored.status === 'PASS'
        ? 'and the previous build was redeployed'
        : 'but redeploying the previous build failed too, so AEM may still run the broken one'}`;
  };

  let rounds = 0;
  while (parity.status !== 'PASS' && rounds < options.maxParityRetries) {
    const progress = advanceRound(ledger);
    if (progress.done) break;
    const routed = routeFailures(parity, plan, ledger);
    if (!routed.batches.length) break;
    rounds += 1;
    // Watched per round, because the redeploy between rounds regenerates build output in the tree.
    const guard = watchTree(repoRoot, options.workspace);
    const edited = new Set();
    // Each file this round merges, as it was before, so a round that breaks the deploy can be undone.
    const before = new Map();

    // A shared cause is fixed once, first and alone, so every component agent builds on the fix.
    let sharedRepair = null;
    if (routed.shared) {
      const shared = routed.shared;
      renderer.note(`round ${ledger.round} | shared repair | ${shared.layer} | ${shared.components.join(', ')}`);
      const sharedPaths = sharedDesignPaths(repoRoot);
      const workspaceRoot = path.join(evidenceDir, 'workspaces', `fix-${ledger.round}-shared`);
      const workspace = createWorkspace(repoRoot, workspaceRoot, options.workspace);
      workspace.id = 'fix-shared';
      const agentDir = path.join(evidenceDir, 'agents', `remediation-${ledger.round}-shared`);
      try {
        const invocation = await runAgentRole({
          copilot,
          role: 'remediation',
          id: 'fix-shared',
          prompt: [
            promptFor('foundations.md'), '',
            '## Task', '',
            '```json',
            JSON.stringify({
              mode: 'repair', round: ledger.round, batch: shared.batch_id, owning_layer: shared.layer,
              components: shared.components, owned_paths: sharedPaths,
              breakpoints: shared.breakpoints,
              threshold: parity.threshold,
              result_path: path.relative(repoRoot, path.join(agentDir, 'result.json')),
              page_composite: compositeWithEvidence(parity.page_composite),
              deltas: shared.components.map((id) => parity.results.filter((row) => row.component_id === id).map(withEvidence)),
            }, null, 2),
            '```',
          ].join('\n'),
          cwd: workspaceRoot,
          model: options.model,
          effort: options.effort,
          agentDir,
          renderer,
          spawnFn,
        });
        track(invocation, { phase: 'remediation', round: ledger.round, batch: shared.batch_id, component_id: shared.components.join('+') });

        // No component attempt is charged: each blamed component still gets its own agent below.
        const changes = collectChanges(workspace, sharedPaths);
        if (changes.valid && invocation.status === 'PASS') {
          const rejection = await buildProblem(workspaceRoot, changes);
          if (rejection) {
            renderer.note(`shared repair not applied: ${rejection}`);
          } else {
            captureFiles(repoRoot, changes.changed, before);
            const merged = mergeChanges(workspace, repoRoot, changes, new Map(), guard);
            merged.edited.forEach((file) => edited.add(file));
            if (!merged.edited.length) sharedRepair = { changed_files: changes.changed, notes: invocation.result?.notes || null };
          }
        } else {
          renderer.note(`shared repair not applied: ${invocation.error || `outside the shared layer: ${changes.violations.join(', ')}`}`);
        }
      } finally {
        removeWorkspace(workspaceRoot);
      }
      for (const file of guard.drift()) edited.add(file);
    }

    // One agent per batch, all at once up to --max-parallel; a page batch only ever comes alone.
    // An edit made during the shared repair stops the round before any of them starts.
    const roundBatches = edited.size ? [] : routed.batches;
    for (const batch of roundBatches) {
      renderer.note(`round ${ledger.round} | ${batch.scope} batch | ${batch.layer} | ${batch.components.join(', ')}`);
    }
    await pool(roundBatches, options.maxParallel, async (batch) => {
      const ids = batch.components;
      // A page batch owns every component, so name it for the scope instead of concatenating ids.
      const label = batch.scope === 'page' ? 'page' : ids.join('-');
      const ledgerIds = batch.scope === 'page' ? [PAGE_SCOPE_ID] : ids;
      const scopePaths = ids.flatMap((id) => byId.get(id)?.owned_paths || []);
      const workspaceRoot = path.join(evidenceDir, 'workspaces', `fix-${ledger.round}-${label}`);
      const workspace = createWorkspace(repoRoot, workspaceRoot, options.workspace);
      workspace.id = `fix-${label}`;
      const agentDir = path.join(evidenceDir, 'agents', `remediation-${ledger.round}-${label}`);
      const deltas = ids.map((id) => parity.results.filter((row) => row.component_id === id).map(withEvidence));

      try {
        const invocation = await runAgentRole({
          copilot,
          role: 'remediation',
          id: `fix-${label}`,
          prompt: [
            promptFor('remediation.md'), '',
            '## Task', '',
            '```json',
            JSON.stringify({
              round: ledger.round, batch: batch.batch_id, owning_layer: batch.layer,
              components: ids, owned_paths: scopePaths,
              // The widths this component is failing at; one edit has to hold at all of them.
              breakpoints: batch.breakpoints,
              threshold: parity.threshold,
              result_path: path.relative(repoRoot, path.join(agentDir, 'result.json')),
              // Per-component crops cannot show a missing or reordered section; the page can.
              page_composite: compositeWithEvidence(parity.page_composite),
              deltas,
              ...(sharedRepair ? { shared_repair: sharedRepair } : {}),
            }, null, 2),
            '```',
          ].join('\n'),
          cwd: workspaceRoot,
          model: options.model,
          effort: options.effort,
          agentDir,
          renderer,
          spawnFn,
        });
        track(invocation, { phase: 'remediation', round: ledger.round, batch: batch.batch_id, component_id: ids.join('+') });

        const changes = collectChanges(workspace, scopePaths);
        if (changes.valid && invocation.status === 'PASS') {
          const rejection = await buildProblem(workspaceRoot, changes);
          if (rejection) {
            renderer.note(`round ${ledger.round} | ${label} not merged: ${rejection}`);
            for (const id of ledgerIds) {
              recordAttempt(ledger, {
                componentId: id,
                batchId: batch.batch_id,
                layer: batch.layer,
                hypothesis: invocation.result?.notes,
                changedFiles: changes.changed,
                rejection,
              });
            }
            return invocation;
          }
          captureFiles(repoRoot, changes.changed, before);
          const merged = mergeChanges(workspace, repoRoot, changes, new Map(), guard);
          if (merged.edited.length) {
            merged.edited.forEach((file) => edited.add(file));
            return invocation;
          }
          for (const id of ledgerIds) {
            recordAttempt(ledger, {
              componentId: id,
              batchId: batch.batch_id,
              layer: batch.layer,
              hypothesis: invocation.result?.notes,
              changedFiles: changes.changed,
            });
          }
        } else {
          for (const id of ledgerIds) {
            recordAttempt(ledger, {
              componentId: id,
              batchId: batch.batch_id,
              layer: batch.layer,
              hypothesis: invocation.error,
            });
          }
        }
        return invocation;
      } finally {
        removeWorkspace(workspaceRoot);
      }
    });
    for (const file of guard.drift()) edited.add(file);
    if (edited.size) {
      const files = [...edited].sort();
      writeJson(path.join(evidenceDir, 'remediation-ledger.json'), ledgerSnapshot(ledger));
      endPhase(phase, 'FAIL', describeEdits(files, 'remediation', runId));
      return {
        status: 'FAIL', phases, state, plan, parity, ledger: ledgerSnapshot(ledger), edited: files,
      };
    }

    const redeploy = await runDeployment({
      repoRoot,
      steps: planDeployment(options.aemPort),
      renderer,
      execFn,
      logPath: path.join(evidenceDir, 'deploy.log'),
      writeLog: fs.appendFileSync,
    });
    let broken = null;
    if (redeploy.status !== 'PASS') {
      broken = `${redeploy.failure.step} exited ${redeploy.failure.exit_code}, see deploy.log`;
    } else {
      // A fix that leaves the bundle unresolved would be measured as if it had deployed.
      const redeployBundles = await checkBundles();
      if (redeployBundles.status === 'FAIL') {
        renderer.note(`remediation left bundles unresolved:\n${describeBrokenBundles(redeployBundles.broken)}`);
        broken = `bundle(s) did not start: ${redeployBundles.broken.map((entry) => entry.symbolicName).join(', ')}`;
      }
    }
    if (broken) {
      ledger.stopped = await revertRound(ledger.round, before, broken);
      renderer.note(ledger.stopped);
      break;
    }

    cycle += 1;
    const next = await runParity(cycle);
    if (!next.artefact) {
      renderer.note(`${next.error}; keeping the last measured cycle and stopping remediation`);
      break;
    }
    parity = next.artefact;
    applyParity(ledger, parity);
  }
  // The loop can stop on its own bound, leaving entries merely FAILING; unresolved is final.
  if (parity.status !== 'PASS') finalizeLedger(ledger);
  const terminal = terminalStatus(ledger);
  writeJson(path.join(evidenceDir, 'remediation-ledger.json'), ledgerSnapshot(ledger));
  // A cycle that produced no artefact leaves an older measurement standing; say which one it is.
  const measured = parity.cycle === cycle ? '' : ` (cycle ${cycle} was not measured; this is cycle ${parity.cycle})`;
  const verdict = explainParity(parity);
  endPhase(phase, terminal.status, `Visual parity ${verdict.status === 'PASS' ? 'PASSED' : 'FAILED'}`
    + ` after ${rounds} remediation round(s)${measured}: ${verdict.summary}${ledger.stopped ? `; ${ledger.stopped}` : ''}`);

  // 9. Report — deterministic.
  phase = startPhase('report');
  state.duration_seconds = Number(((Date.now() - state.started_at) / 1000).toFixed(2));
  const report = buildReport({
    state,
    plan,
    parity,
    ledger: ledgerSnapshot(ledger),
    phases: phases.map((entry) => ({ ...entry })),
    invocations,
    workers: workerResults.map((entry) => ({
      component_id: entry.component_id,
      status: entry.status,
      duration_seconds: entry.duration_seconds ?? null,
      attempts: entry.attempts ?? null,
      history: entry.history || [],
    })),
    deployment,
    timings: timings.summary(),
  });
  const written = writeReport(evidenceDir, report);
  endPhase(phase, report.status === 'COMPLETE' ? 'PASS' : 'FAIL', written.markdownPath);

  return {
    status: report.status,
    phases,
    state,
    plan,
    parity,
    ledger: ledgerSnapshot(ledger),
    invocations,
    report,
  };
}

const HELP = () => `
orchestrator/run.mjs — multi-agent AEM migration

  node design/site-url/orchestrator/run.mjs --url <website> --target-path <page> --aem-port <port>
  node design/site-url/orchestrator/run.mjs --figma-url <figma-link> --target-path <page> --aem-port <port>

Source (exactly one):
  --url <url>               Website (live page) to migrate
  --figma-url <url>         Figma Design link: one frame, or a section/page with a frame per breakpoint.
                            Read only through the Figma MCP server configured in your editor
                            (.vscode/mcp.json, VS Code user mcp.json, Cursor, .mcp.json); without one
                            the run stops with "Figma MCP not configured"
  --figma-frames <ids>      Figma frame ids to use, e.g. 1:3,1:46,1:89 (default: auto-detect)
  --figma-login             Sign GitHub Copilot CLI in once to the editor's Figma MCP server, then exit

Target and AEM:
  --target-path <path>      AEM page path, e.g. /content/site/us/en/page (required)
  --aem-host <host>         Default from AEM_HOST or localhost
  --aem-port <port>         Default from AEM_PORT or 4502
  --aem-user <name>         Default from AEM_USER or admin; password from AEM_PASSWORD

Tuning:
  --breakpoints <list>      Default 375,768,1440 (a Figma source uses its frame widths)
  --settle-ms <n>           Discovery settle before scanning (default ${DEFAULTS.settleMs});
                            raised automatically on one retry if the layout is still moving
  --max-parallel <n>        Component workers in flight (default ${DEFAULTS.maxParallel})
  --component-attempts <n>  Attempts per component before the run fails (default ${DEFAULTS.componentAttempts})
  --visual-pass-ratio <n>   Pin the minimum ratio; otherwise derived from effort
                            (${Object.entries(EFFORT_THRESHOLDS).map(([k, v]) => `${k} ${v}`).join(', ')})
  --max-parity-retries <n>  Attempts per component before it is failed-final (default ${DEFAULTS.maxParityRetries})
  --model <id>              Model id or name; chosen from the account's list when omitted
  --effort <level>          Limited to what the chosen model advertises; asked for when omitted
                            One model and one effort govern every agent in the run

Run control:
  --list-models             List the models this GitHub account can use, then exit
  --evidence-dir <path>
  --resume <run-id|path>    Continue a previous run, reusing every phase it verifiably finished
                            and the model and effort it started with
  --dry-run                 Validate inputs and exit
  --help
`;

/**
 * Node only trusts its bundled roots, so behind a TLS-inspecting proxy every asset download
 * fails while Chrome works. Adding the operating system's roots gives Node the trust Chrome has.
 */
function trustSystemCertificates() {
  if (typeof tls.setDefaultCACertificates !== 'function' || typeof tls.getCACertificates !== 'function') return;
  try {
    tls.setDefaultCACertificates([...new Set([...tls.getCACertificates('default'), ...tls.getCACertificates('system')])]);
  } catch { /* keep Node's own trust store */ }
}

/** Reachability is reported, never enforced: bot protection can refuse Node and still serve Chrome. */
async function probe(url, label) {
  for (const method of ['HEAD', 'GET']) {
    try {
      const response = await fetch(url, { method, redirect: 'follow', signal: AbortSignal.timeout(15000) });
      await response.body?.cancel();
      if (response.ok || (response.status >= 300 && response.status < 400)) return `${label} reachable (HTTP ${response.status})`;
      if (method === 'GET') return `WARNING: ${label} answered HTTP ${response.status}: ${url}`;
    } catch (error) {
      if (method === 'GET') return `WARNING: ${label} is not reachable (${error.cause?.code || error.message}): ${url}`;
    }
  }
  return null;
}

async function main() {
  trustSystemCertificates();
  const options = parseArgs(process.argv.slice(2));

  // Listing what the account can use is a question about the account, not about a migration.
  if (options.listModels) {
    ensureCopilot();
    findCopilot();
    const models = await listAvailableModels();
    console.log('\nModels available to the authenticated GitHub account:');
    models.forEach((model, index) => console.log(describeModel(model, index)));
    return;
  }

  if (options.figmaLogin) {
    ensureCopilot();
    process.exitCode = await figmaLogin(findCopilot(), { repoRoot: defaultRepoRoot });
    return;
  }

  if (options.help || (!options.siteUrl && !options.figmaUrl)) {
    console.log(HELP());
    return;
  }

  if (options.figmaUrl) {
    options.figmaUrl = parseFigmaUrl(options.figmaUrl).url;
    if (options.breakpointsGiven) {
      console.log('Note: --breakpoints is ignored for a Figma source; its frames\' widths are the breakpoints.');
    }
  }

  if (!options.targetPath) {
    throw new Error('--target-path is required: parity needs the deployed AEM page to compare against.');
  }
  if (!Number.isInteger(options.componentAttempts) || options.componentAttempts < 1 || options.componentAttempts > 10) {
    throw new Error('--component-attempts must be an integer between 1 and 10.');
  }
  // A local SDK ships with admin/admin; never guess credentials for a remote instance.
  const localHost = ['localhost', '127.0.0.1', '::1'].includes(options.aemHost);
  if (!process.env.AEM_PASSWORD) {
    if (!localHost) {
      throw new Error(`AEM_PASSWORD must be set for ${options.aemHost}; the default is only assumed for a local instance.`);
    }
    process.env.AEM_PASSWORD = 'admin';
    console.log(`Using the default local credentials for user "${options.aemUser}". Set AEM_PASSWORD to override.`);
  }

  const scratchDir = path.join(defaultRepoRoot, 'design', 'scratch');
  const resumeDir = options.resume
    ? [
      path.resolve(defaultRepoRoot, options.resume),
      path.join(scratchDir, options.resume),
      path.join(scratchDir, `migration-${options.resume}`),
    ].find((candidate) => fs.existsSync(candidate))
    : null;
  if (options.resume && !resumeDir) {
    throw new Error(`--resume ${options.resume}: no such run under design/scratch.`);
  }

  const runId = resumeDir ? path.basename(resumeDir).replace(/^migration-/, '') : crypto.randomUUID();
  const evidenceDir = resumeDir || (options.evidenceDir
    ? path.resolve(defaultRepoRoot, options.evidenceDir)
    : path.join(scratchDir, `migration-${runId}`));
  fs.mkdirSync(evidenceDir, { recursive: true });

  ensureCopilot();
  const copilot = findCopilot();

  // A resume inherits what the run began with, so only what is still unanswered is asked for.
  const banked = options.resume ? readJson(path.join(evidenceDir, TUNING_FILE)) : null;
  options.model = options.model ?? banked?.model ?? null;
  options.effort = options.effort ?? banked?.effort ?? null;

  const models = await listAvailableModels();

  if (!options.model || !options.effort) {
    if (!process.stdin.isTTY) {
      throw new Error('--model and --effort are required when stdin is not a terminal.'
        + ' Run with --list-models to see what this account can use.');
    }
  }
  const settled = process.stdin.isTTY && (!options.model || !options.effort)
    ? await promptForTuning(models, { model: options.model, effort: options.effort })
    : selectTuning(models, { model: options.model, effort: options.effort });
  options.model = settled.model;
  options.effort = settled.effort;

  // --figma-url reads Figma only through the Figma MCP server configured in the developer's
  // editor (.vscode/mcp.json and the like); none there is "Figma MCP not configured". A resume
  // that already holds this capture needs no Figma call, so it is not asked for one.
  if (options.figmaUrl) {
    const capturedBefore = resumeDir && reusableCapture(path.join(evidenceDir, 'figma-source'), {
      figmaUrl: options.figmaUrl, frames: options.figmaFrames,
    });
    if (capturedBefore) {
      console.log('Figma source: reusing this run\'s capture; no Figma MCP call needed.');
    } else {
      process.stdout.write('Checking the Figma MCP server from mcp.json ... ');
      const figmaMcp = await assertFigmaMcp({ repoRoot: defaultRepoRoot });
      options.figmaServer = figmaMcp.server;
      console.log(`${figmaMcp.status}: "${figmaMcp.server.name}" (${figmaMcp.server.url}) from ${figmaMcp.server.source}`);
      // The capture runs in Copilot CLI; a missing sign-in is opened in the browser right here.
      process.stdout.write('Checking Copilot CLI\'s Figma sign-in ... ');
      console.log(await ensureFigmaSignIn(copilot, { server: figmaMcp.server, cwd: defaultRepoRoot }));
    }
  } else {
    console.log(await probe(options.siteUrl, 'Source'));
  }
  const aemProbe = await probe(`http://${options.aemHost}:${options.aemPort}/libs/granite/core/content/login.html`, 'AEM author');
  console.log(aemProbe);

  const renderer = createRenderer({ stageIds: PHASES });
  renderer.runHeader({
    siteUrl: options.figmaUrl ? `${options.figmaUrl} (Figma)` : options.siteUrl,
    aemUrl: `http://${options.aemHost}:${options.aemPort}`,
    runId,
    evidenceDir: path.relative(defaultRepoRoot, evidenceDir),
    model: options.model || 'auto',
    effort: options.effort,
  });

  const gate = options.thresholdPinned ? options.threshold : thresholdForEffort(options.effort, options.threshold);
  console.log(`  parity gate > ${(gate * 100).toFixed(0)}%`
    + `${options.thresholdPinned ? ' (pinned)' : ` (from ${options.effort || 'model-managed'} effort)`}`
    + `, ${options.maxParityRetries} remediation round(s) max\n`);

  if (options.dryRun) {
    console.log('Dry run: inputs valid, evidence directory created, no agents started.');
    return;
  }

  console.log(`  capture tools: ${await ensureTools({ log: (text) => console.log(`  ${text}`) })}\n`);

  const { spawn } = await import('node:child_process');
  const runTool = (name, args) => new Promise((resolve) => {
    const child = spawn(process.execPath, args, { cwd: defaultRepoRoot, stdio: ['ignore', 'inherit', 'inherit'] });
    child.once('close', (code) => resolve({ name, code }));
  });

  renderer.startHeartbeat();
  const outcome = await orchestrate(options, { copilot, renderer, runId, evidenceDir, runTool, execFn: spawn });
  renderer.stopHeartbeat();

  renderer.summary(
    {
      status: outcome.status,
      duration_seconds: outcome.state?.duration_seconds,
      stages: outcome.phases.map((phase) => ({
        stage: phase.name, status: phase.status, duration_seconds: phase.duration_seconds, failing_checks: [],
      })),
    },
    {
      evidenceDir: path.relative(defaultRepoRoot, evidenceDir),
      targetUrl: `http://${options.aemHost}:${options.aemPort}${options.targetPath}.html?wcmmode=disabled`,
      components: (outcome.ledger?.components || []).map((entry) => ({
        id: entry.id, status: entry.status, duration_seconds: null,
      })),
      timings: outcome.timings,
      parity: outcome.parity ? explainParity(outcome.parity) : null,
    },
  );
  process.exitCode = outcome.status === 'COMPLETE' ? 0 : 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    if (error instanceof FigmaMcpError) {
      // A setup problem, not a crash: the message and the fix, without a stack trace.
      process.stdout.write('\n');
      console.error(`ERROR: ${error.message}`);
      if (error.hint) console.error(`  ${error.hint}`);
    } else {
      console.error(`orchestrator failed: ${error.stack || error.message}`);
    }
    process.exitCode = 1;
  });
}
