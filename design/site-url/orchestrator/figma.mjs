/**
 * Figma source capture through the Figma MCP server, driven by GitHub Copilot CLI (an approved
 * Figma MCP client). The model only relays two deterministic tool calls — `use_figma` with a
 * read-only script this file supplies, and `download_assets` per breakpoint frame. Their raw
 * results are read back from the session's event stream, verified, and downloaded here; nothing
 * the agent says is trusted.
 *
 * Figma meters read tools (Starter plans and View/Collab seats get 20 calls a month). `use_figma`
 * is one of Figma's write tools, which are exempt, so a capture spends one read per frame
 * (`download_assets`), and a resumed run reuses it instead of calling Figma again.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import {
  MAX_PARTS, PACK_SOURCE, PART_SIZE, unpackDump,
} from '../tools/lib/figma-pack.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const DUMP_TEMPLATE = path.join(path.dirname(here), 'tools', 'lib', 'figma-dump.plugin.js');

export const FIGMA_SERVER = Object.freeze({ name: 'figma', url: 'https://mcp.figma.com/mcp' });
export const CAPTURE_FILE = 'capture.json';

/** Figma is read only through its MCP server; a run without one stops with exactly this. */
export const NOT_CONFIGURED = 'Figma MCP not configured';

export class FigmaMcpError extends Error {
  constructor(message, hint) {
    super(message);
    this.name = 'FigmaMcpError';
    this.hint = hint;
  }
}

/**
 * The only Figma URLs this pipeline ever fetches: the short-lived download links the Figma MCP
 * server's own `download_assets` returns. The Figma REST API (api.figma.com) is never called.
 */
export function isMcpAssetUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' && /^(www\.)?figma\.com$/i.test(url.hostname) && url.pathname.startsWith('/api/mcp/asset/');
  } catch {
    return false;
  }
}

const FIGMA_HOST = /(^|\.)figma\.com$/i;
const FILE_KEY = /^[0-9a-zA-Z]{22,128}$/;
const NODE_ID = /^(?:\d+:\d+|I\d+:\d+(?:;\d+:\d+)*)$/;
const MIME_EXTENSION = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg' };

export function isFigmaUrl(value) {
  try {
    const url = new URL(String(value));
    return FIGMA_HOST.test(url.hostname) && /^\/(design|file|proto|board|slides|make)\//.test(url.pathname);
  } catch {
    return false;
  }
}

/** figma.com/design/:fileKey/:name?node-id=1-2 → { fileKey, nodeId: '1:2' }; branches use the branch key. */
export function parseFigmaUrl(value) {
  let url;
  try {
    url = new URL(String(value).trim());
  } catch {
    throw new Error(`--figma-url is not a URL: ${value}`);
  }
  if (!FIGMA_HOST.test(url.hostname)) throw new Error(`--figma-url must be a figma.com link, got ${url.hostname}`);
  const parts = url.pathname.split('/').filter(Boolean);
  if (['board', 'slides', 'make'].includes(parts[0])) {
    throw new Error(`--figma-url must link a Figma Design file (figma.com/design/...), not a ${parts[0]} file`);
  }
  if (!['design', 'file', 'proto'].includes(parts[0]) || !parts[1]) {
    throw new Error('--figma-url must look like https://www.figma.com/design/<fileKey>/<name>?node-id=<id>');
  }
  const fileKey = parts[2] === 'branch' && parts[3] ? parts[3] : parts[1];
  if (!FILE_KEY.test(fileKey)) throw new Error(`--figma-url has no valid file key: ${fileKey}`);
  const raw = url.searchParams.get('node-id') || url.searchParams.get('starting-point-node-id');
  const nodeId = raw ? raw.replace(/-/g, ':') : null;
  if (nodeId && !NODE_ID.test(nodeId)) throw new Error(`--figma-url has an invalid node-id: ${raw}`);
  return { url: url.toString(), fileKey, nodeId };
}

export function normalizeFrameIds(value) {
  if (!value) return null;
  const ids = (Array.isArray(value) ? value : String(value).split(','))
    .map((entry) => String(entry).trim().replace(/-/g, ':')).filter(Boolean);
  for (const id of ids) {
    if (!NODE_ID.test(id)) throw new Error(`--figma-frames entry "${id}" is not a Figma node id such as 1:23`);
  }
  return ids.length ? ids : null;
}

/** The read-only plugin script for one part of the dump, with this capture's root and frames filled in. */
export function dumpScript({ nodeId, frames, part = 0 }) {
  const values = {
    __PART__: String(part),
    __PART_SIZE__: String(PART_SIZE),
    __MAX_PARTS__: String(MAX_PARTS),
    __ROOT__: JSON.stringify(nodeId || null),
    __PICK__: JSON.stringify(frames?.length ? frames : null),
  };
  return fs.readFileSync(DUMP_TEMPLATE, 'utf8')
    .split(/\r?\n/).filter((line) => !/^\s*\/\//.test(line)).join('\n')
    .replace(/__[A-Z_]+__/g, (name) => values[name] ?? name)
    .replace('__PACK__;', () => PACK_SOURCE);
}

const sameCode = (left, right) => String(left).replace(/\s+/g, '') === String(right).replace(/\s+/g, '');

/** The first JSON object in a tool result, which Figma follows with download hints. */
export function leadingJson(text) {
  const parsed = firstObject(text);
  // Some clients relay the MCP envelope itself rather than its text content.
  if (parsed && Array.isArray(parsed.content) && !parsed.frames && !parsed.export) {
    const inner = parsed.content.find((item) => typeof item?.text === 'string');
    return inner ? firstObject(inner.text) : parsed;
  }
  return parsed;
}

function firstObject(text) {
  const start = String(text || '').indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  for (let index = start; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (char === '\\') index += 1;
      else if (char === '"') inString = false;
    } else if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, index + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

/** The CLI can shorten its display text even when the stream contains the full MCP text blocks. */
function resultText(result) {
  if (Array.isArray(result?.contents)) {
    const blocks = result.contents.filter((block) => block?.type === 'text' && typeof block.text === 'string');
    if (blocks.length) return blocks.map((block) => block.text).join('\n');
  }
  const candidates = [result?.content, result?.detailedContent].filter((value) => typeof value === 'string');
  for (const text of candidates) {
    const spilled = text.match(/Saved to:\s*(\S+)/);
    if (spilled && fs.existsSync(spilled[1])) return fs.readFileSync(spilled[1], 'utf8');
  }
  return candidates.sort((a, b) => b.length - a.length)[0] || '';
}

/** Pairs every tool call in a Copilot CLI JSON stream with its arguments and raw result. */
export function readToolCalls(streamText) {
  const calls = new Map();
  const servers = {};
  for (const line of String(streamText).split(/\r?\n/)) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    const data = event.data || {};
    if (event.type === 'session.mcp_server_status_changed' && data.serverName) servers[data.serverName] = data.status;
    if (event.type === 'session.mcp_servers_loaded') {
      for (const server of data.servers || []) servers[server.name] = servers[server.name] || server.status;
    }
    const register = (id, name, args) => {
      if (!id) return;
      const call = calls.get(id) || { id };
      if (name) call.name = name;
      if (args) call.arguments = args;
      calls.set(id, call);
    };
    if (event.type === 'assistant.message') {
      for (const request of data.toolRequests || []) register(request.toolCallId, request.name, request.arguments);
    }
    if (event.type === 'tool.execution_start') register(data.toolCallId, data.toolName, data.arguments);
    if (event.type === 'tool.execution_complete' && data.toolCallId) {
      register(data.toolCallId);
      const call = calls.get(data.toolCallId);
      call.success = data.success !== false;
      call.text = resultText(data.result);
      if (data.error) call.error = typeof data.error === 'string' ? data.error : data.error.message;
    }
  }
  return { calls: [...calls.values()], servers };
}

const isTool = (call, tool) => new RegExp(`(^|[-_.:])${tool}$`).test(call.name || '');

function capturePrompt({ fileKey, scriptPath, parts, frameIds }) {
  const download = (ids) => [
    'For every frame id, call the Figma MCP `download_assets` tool exactly once with:',
    `   - fileKey: "${fileKey}"`,
    '   - nodeId: the frame id',
    '   - defaultFormat: "png"',
    '   - defaultScale: 1',
    ...(ids ? ['', `   Frame ids: ${ids.join(', ')}`] : []),
  ];
  const useFigma = (file) => [
    `Read \`${file}\` with the view tool, then call the Figma MCP \`use_figma\` tool once with:`,
    `   - fileKey: "${fileKey}"`,
    '   - description: "Read-only dump of breakpoint frames for an AEM migration snapshot"',
    '   - code: the entire file content, verbatim. Do not edit, reformat, shorten or extend it.',
  ].join('\n');
  let steps;
  if (!parts) {
    steps = [
      `1. ${useFigma(scriptPath(0))}`,
      '2. If that result has an "error" field, stop.',
      `3. The result starts with "part":0,"parts":N. If N is more than 1, the dump comes in N parts: for each p from 1 to N-1, ${useFigma(scriptPath('<p>'))}`,
      `4. Read the frame ids from the "summary" list of the first result. ${download(null).join('\n')}`,
    ];
  } else {
    steps = [];
    for (const part of parts) steps.push(`${steps.length + 1}. ${useFigma(scriptPath(part))}`);
    if (frameIds.length) steps.push(`${steps.length + 1}. ${download(frameIds).join('\n')}`);
  }
  return [
    '# Figma capture',
    '',
    'You are the capture step of an AEM migration. You only relay Figma MCP tool calls. Do not',
    'analyse the design or its results, download any URL, write or edit files, run shell commands,',
    'or call any other Figma tool: Figma read calls spend the account\'s limited monthly quota.',
    '',
    ...steps,
    '',
    'When the calls are done, reply with the single word DONE.',
    '',
  ].join('\n');
}

function captureArguments({ promptPath, model, effort, name, server }) {
  const list = [
    '-p', `Read and execute the instructions in ${promptPath}`,
    '--output-format', 'json',
    '--stream', 'on',
    '--allow-all',
    '--no-ask-user',
    '--no-remote',
    '--no-remote-export',
    '--no-auto-update',
    '--disable-builtin-mcps',
    '--name', name,
    '--deny-tool', 'shell',
    '--deny-tool', 'write',
    // The editor's Figma MCP server, under the name the prompt and the stream parser expect.
    '--additional-mcp-config', mcpConfigArgument(server),
  ];
  if (model) list.push('--model', model);
  if (effort) list.push('--effort', effort);
  return list;
}

async function runCopilot({ copilot, args, cwd, streamPath, stderrPath, spawnFn, renderer }) {
  const child = spawnFn(copilot.executable, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  const raw = fs.createWriteStream(streamPath, { flags: 'a' });
  const errors = fs.createWriteStream(stderrPath, { flags: 'a' });
  child.stderr.pipe(errors);
  const exit = new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });
  // Parsed from memory: the file is evidence, and may not be flushed when the process exits.
  const received = [];
  const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  for await (const line of lines) {
    raw.write(`${line}\n`);
    received.push(line);
    if (!line.includes('"tool.execution_start"')) continue;
    try {
      const event = JSON.parse(line);
      if (event.type === 'tool.execution_start') renderer?.activity(event.data?.toolName || 'tool', '[figma-capture]');
    } catch { /* partial line */ }
  }
  const code = await exit;
  raw.end();
  return { code, text: received.join('\n') };
}

async function download(url, fetchFn) {
  if (!isMcpAssetUrl(url)) throw new Error('not a Figma MCP asset link; only links returned by the Figma MCP server are fetched');
  const response = await fetchFn(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (!bytes.length) throw new Error('empty response');
  const mime = String(response.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase();
  return { bytes, mime };
}

export const loginHint = 'Sign GitHub Copilot CLI in to it once with: node design/site-url/orchestrator/run.mjs --figma-login';

function authProblem(servers) {
  const status = servers[FIGMA_SERVER.name];
  if (status === 'needs-auth') return `Figma MCP not signed in for GitHub Copilot CLI. ${loginHint}`;
  if (status === 'failed' || status === 'error') return `Figma MCP not reachable: the server failed to connect (${status})`;
  if (!status) return `Figma MCP not reachable: GitHub Copilot CLI did not load the editor's Figma MCP server`;
  return null;
}

/** The capture already on disk, when it is for this same link and frame selection. */
export function reusableCapture(outDir, { figmaUrl, frames }) {
  try {
    const capture = JSON.parse(fs.readFileSync(path.join(outDir, CAPTURE_FILE), 'utf8'));
    if (capture.figma_url !== figmaUrl) return null;
    if (JSON.stringify(capture.frames_requested || null) !== JSON.stringify(frames || null)) return null;
    if (!fs.existsSync(path.join(outDir, 'dump.json'))) return null;
    if (!capture.frames?.length || capture.frames.some((frame) => !fs.existsSync(path.join(outDir, frame.render)))) return null;
    return capture;
  } catch {
    return null;
  }
}

/**
 * Captures one Figma link into `outDir`: dump.json, frames/<id>.png, images/<hash>.<ext> and
 * capture.json. Returns `{ status: 'PASS', capture, reused }` or `{ status: 'FAIL', error }`.
 */
export async function captureFigmaSource({
  figmaUrl, frames, outDir, copilot, model, effort, spawnFn = spawn, fetchFn = fetch, renderer, cwd, server, env,
}) {
  let figma;
  let frameIds;
  try {
    figma = parseFigmaUrl(figmaUrl);
    frameIds = normalizeFrameIds(frames);
  } catch (error) {
    return { status: 'FAIL', error: error.message };
  }
  const reused = reusableCapture(outDir, { figmaUrl: figma.url, frames: frameIds });
  if (reused) return { status: 'PASS', capture: reused, reused: true };
  const figmaServer = server || findEditorFigmaMcp(cwd || process.cwd(), env);
  if (!figmaServer) return { status: 'FAIL', error: `${NOT_CONFIGURED}: ${notConfiguredHint}` };

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(outDir, 'frames'), { recursive: true });
  fs.mkdirSync(path.join(outDir, 'images'), { recursive: true });
  const agentDir = path.join(outDir, 'agent');
  fs.mkdirSync(agentDir, { recursive: true });
  const scriptPath = (part) => path.join(agentDir, `figma-dump-${part}.js`);
  const scripts = [];
  for (let part = 0; part < MAX_PARTS; part += 1) {
    scripts.push(dumpScript({ nodeId: figma.nodeId, frames: frameIds, part }));
    fs.writeFileSync(scriptPath(part), scripts[part], 'utf8');
  }

  const calls = { use_figma: 0, download_assets: 0 };
  // The first dump part seen: how many parts there are, their checksum and the frame list.
  let header = null;
  const chunks = new Map();
  const exported = new Map();
  const rawImages = new Map();
  const missingParts = () => Array.from({ length: header.parts }, (_, part) => part).filter((part) => !chunks.has(part));

  for (let session = 1; session <= 2; session += 1) {
    const pendingParts = header ? missingParts() : null;
    const pendingFrames = header ? header.summary.map((frame) => frame.id).filter((id) => !exported.has(id)) : null;
    if (header && !pendingParts.length && !pendingFrames.length) break;
    const promptPath = path.join(agentDir, `prompt-${session}.md`);
    const streamPath = path.join(agentDir, `stream-${session}.jsonl`);
    fs.writeFileSync(promptPath, capturePrompt({
      fileKey: figma.fileKey, scriptPath, parts: pendingParts, frameIds: pendingFrames,
    }), 'utf8');
    const { code: exitCode, text: streamText } = await runCopilot({
      copilot,
      args: captureArguments({
        promptPath, model, effort, name: `aem-figma-capture-${session}`, server: figmaServer,
      }),
      cwd: cwd || outDir,
      streamPath,
      stderrPath: path.join(agentDir, `stderr-${session}.log`),
      spawnFn,
      renderer,
    });
    const parsed = readToolCalls(streamText);
    const figmaCalls = parsed.calls.filter((call) => isTool(call, 'use_figma') || isTool(call, 'download_assets'));
    if (!figmaCalls.length) {
      const problem = authProblem(parsed.servers);
      return { status: 'FAIL', error: problem || `no Figma MCP call was made (copilot exited ${exitCode})` };
    }

    for (const call of figmaCalls) {
      if (isTool(call, 'use_figma')) {
        calls.use_figma += 1;
        const part = scripts.findIndex((script) => sameCode(call.arguments?.code, script));
        if (part < 0) {
          return { status: 'FAIL', error: 'the capture agent altered the read-only dump script; nothing it returned was used' };
        }
        const result = leadingJson(call.text);
        if (!call.success || !result) {
          return { status: 'FAIL', error: `use_figma failed: ${(call.error || call.text || 'no result').slice(0, 400)}` };
        }
        if (result.error) {
          const listed = (result.frames || result.summary || []).map((frame) => `${frame.id} "${frame.name}" ${frame.w}x${frame.h}`);
          return {
            status: 'FAIL',
            error: `Figma: ${result.error}${listed.length ? `. Frames found: ${listed.join('; ')}` : ''}`,
          };
        }
        if (result.part !== part || !Number.isInteger(result.parts) || typeof result.data !== 'string' || !Array.isArray(result.summary)) {
          return { status: 'FAIL', error: 'use_figma returned something other than a part of the dump' };
        }
        if (header && (result.sum !== header.sum || result.parts !== header.parts)) {
          return { status: 'FAIL', error: 'the Figma design changed while it was being captured; run the migration again' };
        }
        header = header || result;
        if (part < result.parts && !chunks.has(part)) chunks.set(part, result.data);
      } else {
        calls.download_assets += 1;
        const nodeId = String(call.arguments?.nodeId || '').replace(/-/g, ':');
        const result = leadingJson(call.text);
        if (!call.success || !result?.export?.url) continue;
        if (call.arguments?.defaultScale !== undefined && Number(call.arguments.defaultScale) !== 1) continue;
        exported.set(nodeId, result.export.url);
        for (const image of result.rawImages || []) {
          if (image.imageHash && image.url && !rawImages.has(image.imageHash)) rawImages.set(image.imageHash, image);
        }
      }
    }
    if (!header) return { status: 'FAIL', error: 'the capture agent did not run the use_figma dump' };
  }

  if (missingParts().length) {
    return { status: 'FAIL', error: `use_figma did not return part(s) ${missingParts().join(', ')} of the ${header.parts}-part dump` };
  }
  let dump;
  try {
    dump = unpackDump(header, chunks);
  } catch (error) {
    return { status: 'FAIL', error: `the use_figma dump could not be read: ${error.message}` };
  }
  if (!Array.isArray(dump.frames) || !dump.frames.length) return { status: 'FAIL', error: 'use_figma returned no frames' };

  const missing = dump.frames.filter((frame) => !exported.has(frame.id));
  if (missing.length) {
    return { status: 'FAIL', error: `download_assets did not return a render for frame(s) ${missing.map((frame) => frame.id).join(', ')}` };
  }

  // Figma's asset URLs are short-lived, so everything is fetched now and the URLs are not kept.
  const frameEntries = [];
  for (const frame of dump.frames) {
    const file = `frames/${frame.id.replace(/[:;]/g, '-')}.png`;
    try {
      const { bytes } = await download(exported.get(frame.id), fetchFn);
      fs.writeFileSync(path.join(outDir, file), bytes);
    } catch (error) {
      return { status: 'FAIL', error: `could not download the render of frame ${frame.id}: ${error.message}` };
    }
    frameEntries.push({ id: frame.id, name: frame.name, width: frame.w, height: frame.h, render: file });
  }
  const images = {};
  const imageFailures = [];
  for (const [hash, image] of rawImages) {
    try {
      const { bytes, mime } = await download(image.url, fetchFn);
      const extension = MIME_EXTENSION[mime] || ({ jpeg: 'jpg' }[image.format] || image.format || 'png');
      const file = `images/${hash}.${extension}`;
      fs.writeFileSync(path.join(outDir, file), bytes);
      images[hash] = file;
    } catch (error) {
      // The snapshot falls back to a crop of the frame render for an image it does not have.
      imageFailures.push(`${hash}: ${error.message}`);
    }
  }

  fs.writeFileSync(path.join(outDir, 'dump.json'), JSON.stringify(dump), 'utf8');
  const capture = {
    schema_version: 1,
    figma_url: figma.url,
    file_key: figma.fileKey,
    node_id: figma.nodeId,
    frames_requested: frameIds,
    root: dump.root,
    frames: frameEntries,
    images,
    image_failures: imageFailures,
    mcp_calls: calls,
    dump_parts: header.parts,
    captured_at: new Date().toISOString(),
  };
  fs.writeFileSync(path.join(outDir, CAPTURE_FILE), `${JSON.stringify(capture, null, 2)}\n`, 'utf8');
  return { status: 'PASS', capture, reused: false };
}

/** Figma's MCP endpoints: the remote server, and the Figma desktop app's local one. */
const FIGMA_MCP_URL = /^(https:\/\/mcp\.figma\.com\/mcp|http:\/\/(127\.0\.0\.1|localhost):3845\/(mcp|sse))\b/i;

/** Where editors keep their MCP servers, the workspace's own files first. */
export function editorMcpFiles(repoRoot, { home = os.homedir(), appData = process.env.APPDATA, platform = process.platform } = {}) {
  const vscodeUser = (product) => {
    if (platform === 'win32') return path.join(appData || path.join(home, 'AppData', 'Roaming'), product, 'User', 'mcp.json');
    if (platform === 'darwin') return path.join(home, 'Library', 'Application Support', product, 'User', 'mcp.json');
    return path.join(home, '.config', product, 'User', 'mcp.json');
  };
  return [
    { label: '.vscode/mcp.json', file: path.join(repoRoot, '.vscode', 'mcp.json') },
    { label: 'VS Code user mcp.json', file: vscodeUser('Code') },
    { label: 'VS Code Insiders user mcp.json', file: vscodeUser('Code - Insiders') },
    { label: '.cursor/mcp.json', file: path.join(repoRoot, '.cursor', 'mcp.json') },
    { label: '~/.cursor/mcp.json', file: path.join(home, '.cursor', 'mcp.json') },
    { label: '.mcp.json', file: path.join(repoRoot, '.mcp.json') },
    { label: '.github/mcp.json', file: path.join(repoRoot, '.github', 'mcp.json') },
    { label: '~/.copilot/mcp-config.json', file: path.join(home, '.copilot', 'mcp-config.json') },
  ];
}

/** VS Code's mcp.json is JSONC: comments and trailing commas are allowed. */
export function parseJsonc(text) {
  let out = '';
  let inString = false;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    const next = text[index + 1];
    if (inString) {
      out += char;
      if (char === '\\') {
        out += next ?? '';
        index += 1;
      } else if (char === '"') {
        inString = false;
      }
    } else if (char === '"') {
      inString = true;
      out += char;
    } else if (char === '/' && next === '/') {
      while (index < text.length && text[index] !== '\n') index += 1;
      out += '\n';
    } else if (char === '/' && next === '*') {
      index += 2;
      while (index < text.length && !(text[index] === '*' && text[index + 1] === '/')) index += 1;
      index += 1;
    } else {
      out += char;
    }
  }
  return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

/**
 * The Figma MCP server the developer's editor is configured with — VS Code's .vscode/mcp.json or
 * user mcp.json, Cursor, or a workspace .mcp.json — matched by Figma's MCP URL, not by name.
 */
export function findEditorFigmaMcp(repoRoot, env) {
  for (const { label, file } of editorMcpFiles(repoRoot, env)) {
    if (!fs.existsSync(file)) continue;
    let config;
    try {
      config = parseJsonc(fs.readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    for (const [name, server] of Object.entries(config?.servers || config?.mcpServers || {})) {
      if (typeof server?.url !== 'string' || !FIGMA_MCP_URL.test(server.url)) continue;
      if (server.disabled === true || server.enabled === false) continue;
      return { source: label, file, name, url: server.url, type: server.type === 'sse' ? 'sse' : 'http' };
    }
  }
  return null;
}

/** The editor's Figma server, handed to a Copilot CLI session under one fixed name. */
export function mcpConfigArgument(server) {
  return JSON.stringify({ mcpServers: { [FIGMA_SERVER.name]: { type: server.type, url: server.url, tools: ['*'] } } });
}

export const notConfiguredHint = 'No Figma MCP server was found in the editor\'s MCP configuration (.vscode/mcp.json, VS Code'
  + ' user mcp.json, .cursor/mcp.json, .mcp.json, .github/mcp.json). Add it to .vscode/mcp.json:'
  + ` "servers": { "Figma": { "type": "http", "url": "${FIGMA_SERVER.url}" } }`;

/**
 * The Figma MCP server's connection state as a Copilot CLI session sees it. The session is
 * stopped as soon as the state is known, before the model or any Figma tool is used, so the
 * check costs no Figma quota.
 */
export function figmaMcpStatus(copilot, {
  server, spawnFn = spawn, cwd, timeoutMs = 90000,
} = {}) {
  const args = [
    '-p', 'Reply with the single word OK.',
    '--output-format', 'json', '--stream', 'on',
    '--no-ask-user', '--no-remote', '--no-remote-export', '--no-auto-update',
    '--disable-builtin-mcps', '--deny-tool', 'shell', '--deny-tool', 'write',
    '--additional-mcp-config', mcpConfigArgument(server),
  ];
  const child = spawnFn(copilot.executable, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
  return new Promise((resolve) => {
    let last = null;
    let needsAuth = false;
    let settled = false;
    const finish = (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (child.exitCode === null) child.kill();
      resolve(status);
    };
    const timer = setTimeout(() => finish(needsAuth ? 'needs-auth' : last || 'timeout'), timeoutMs);
    child.once('error', () => finish('copilot-failed'));
    child.stderr?.resume();
    const lines = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on('line', (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      const data = event.data || {};
      if (event.type === 'session.mcp_server_status_changed' && data.serverName === FIGMA_SERVER.name) {
        last = data.status;
        if (data.status === 'needs-auth') needsAuth = true;
        if (['connected', 'failed', 'disabled'].includes(data.status)) finish(data.status);
      }
      if (event.type === 'session.mcp_servers_loaded') {
        const entry = (data.servers || []).find((item) => item.name === FIGMA_SERVER.name);
        if (!entry) finish('missing');
        else if (['connected', 'disabled', 'failed'].includes(entry.status)) finish(entry.status);
      }
      // The CLI does not wait for a server that wants a browser sign-in; the turn starting is the answer.
      if (event.type === 'assistant.turn_start' && needsAuth) finish('needs-auth');
    });
    child.once('close', () => finish(needsAuth ? 'needs-auth' : last || 'missing'));
  });
}

/**
 * Whether the Figma MCP endpoint is up, asked directly with an MCP `initialize`. Any MCP answer
 * counts, including 401 with an OAuth challenge: that is the server running and asking for a
 * sign-in. No Copilot CLI, no model and no Figma tool call is involved.
 */
export async function figmaMcpRunning(server, { fetchFn = fetch, timeoutMs = 15000 } = {}) {
  const body = JSON.stringify({
    jsonrpc: '2.0', id: 1, method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'aem-migration-check', version: '1' } },
  });
  try {
    const response = await fetchFn(server.url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    await response.body?.cancel?.();
    const challenge = String(response.headers?.get?.('www-authenticate') || '');
    if (response.ok || (response.status === 401 && /bearer/i.test(challenge))) return { running: true, status: response.status };
    return { running: false, reason: `HTTP ${response.status}` };
  } catch (error) {
    return { running: false, reason: error.cause?.code || (error.name === 'TimeoutError' ? 'timed out' : error.message) };
  }
}

/**
 * A --figma-url run reads Figma only through the Figma MCP server configured in the developer's
 * editor (mcp.json). None configured: "Figma MCP not configured". Configured but not answering:
 * "Figma MCP not running".
 */
export async function assertFigmaMcp({ repoRoot, env, fetchFn } = {}) {
  const server = findEditorFigmaMcp(repoRoot, env);
  if (!server) throw new FigmaMcpError(NOT_CONFIGURED, notConfiguredHint);
  const check = await figmaMcpRunning(server, { fetchFn });
  if (check.running) return { status: 'running', server };
  const local = /127\.0\.0\.1|localhost/.test(server.url);
  throw new FigmaMcpError('Figma MCP not running', `"${server.name}" (${server.url}) from ${server.source} did not respond (${check.reason}).`
    + (local ? ' Start the Figma desktop app and enable its MCP server.' : ' Check the network or proxy, then retry.'));
}

/** Copilot CLI writes one log per process, named after its pid. */
function cliLogText(pid, copilotHome) {
  const dir = path.join(copilotHome || process.env.COPILOT_HOME || path.join(os.homedir(), '.copilot'), 'logs');
  try {
    const file = fs.readdirSync(dir).find((name) => name.endsWith(`-${pid}.log`));
    return file ? fs.readFileSync(path.join(dir, file), 'utf8') : '';
  } catch {
    return '';
  }
}

/**
 * Opens Copilot CLI's own Figma sign-in, which opens the browser, and waits for it. On Windows it
 * runs in a window of its own that is closed as soon as the CLI reports the sign-in succeeded;
 * elsewhere it takes over this terminal until the user types /exit.
 */
export async function signInFigmaMcp(copilot, {
  server, cwd, log = console.log, spawnFn = spawn, platform = process.platform, copilotHome,
  timeoutMs = 5 * 60 * 1000, pollMs = 2000,
} = {}) {
  const ownWindow = platform === 'win32';
  log(ownWindow
    ? 'Opening the Figma sign-in in your browser. Approve access there; the Copilot CLI window that opens closes by itself.'
    : 'Opening the Figma sign-in in your browser. Approve access there, then type /exit to continue.');
  const child = spawnFn(copilot.executable, ['--additional-mcp-config', mcpConfigArgument(server), '-i', '/mcp auth figma'], ownWindow
    ? { cwd, detached: true, stdio: 'ignore', windowsHide: false, shell: false }
    : { cwd, stdio: 'inherit', shell: false });
  const outcome = await new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => finish('timeout'), timeoutMs);
    const poll = setInterval(() => {
      if (/Successfully authenticated with figma/i.test(cliLogText(child.pid, copilotHome))) finish('authenticated');
    }, pollMs);
    child.once('error', () => finish('failed'));
    child.once('close', () => finish(/Successfully authenticated with figma/i.test(cliLogText(child.pid, copilotHome)) ? 'authenticated' : 'closed'));
  });
  if (ownWindow && child.exitCode === null) child.kill();
  return outcome;
}

/**
 * The capture runs in Copilot CLI, which keeps its own Figma sign-in. When it has none, the
 * sign-in is opened in the browser right away and the run carries on once it succeeds.
 */
export async function ensureFigmaSignIn(copilot, {
  server, cwd, log = console.log, interactive = process.stdin.isTTY, ...options
} = {}) {
  let status = await figmaMcpStatus(copilot, { server, cwd, spawnFn: options.spawnFn });
  if (status === 'connected') return status;
  if (status === 'needs-auth' && interactive) {
    await signInFigmaMcp(copilot, { server, cwd, log, ...options });
    status = await figmaMcpStatus(copilot, { server, cwd, spawnFn: options.spawnFn });
    if (status === 'connected') return status;
  }
  throw new FigmaMcpError('Figma MCP not signed in', status === 'needs-auth'
    ? `Copilot CLI, which runs the capture, is not signed in to "${server.name}" (${server.url}).`
      + (interactive ? ' The browser sign-in did not complete; run again to retry.' : ` ${loginHint}`)
    : `Copilot CLI could not use "${server.name}" (${server.url}): ${status}.`);
}

/** One-time sign-in on request: opens the browser and reports the result. */
export async function figmaLogin(copilot, { repoRoot, log = console.log, ...options } = {}) {
  const server = findEditorFigmaMcp(repoRoot);
  if (!server) throw new FigmaMcpError(NOT_CONFIGURED, notConfiguredHint);
  await signInFigmaMcp(copilot, { server, cwd: repoRoot, log, ...options });
  const status = await figmaMcpStatus(copilot, { server, cwd: repoRoot, spawnFn: options.spawnFn });
  log(`Figma MCP for GitHub Copilot CLI: ${status}.`);
  return status === 'connected' ? 0 : 1;
}