/**
 * Figma MCP capture checks. Copilot CLI and the network are faked, so URL parsing, the
 * "Figma MCP not configured" gate, stream harvesting and the MCP-only download rule are
 * exercised without a Figma call.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import {
  assertFigmaMcp, captureFigmaSource, dumpScript, ensureFigmaSignIn, FigmaMcpError, figmaMcpStatus, findEditorFigmaMcp,
  isMcpAssetUrl, NOT_CONFIGURED, parseFigmaUrl,
} from './figma.mjs';
import {
  asciiJson, dumpPart, MAX_PARTS, packText, PART_SIZE, parseAsciiJson, unpackText,
} from '../tools/lib/figma-pack.mjs';

const failures = [];
const expect = (condition, message) => { if (!condition) failures.push(message); };
const fixtureDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'tools', 'test', 'figma-fixture');
const copilot = { executable: 'fake-copilot', direct: true };
const FILE_KEY = 'gBjL7g8XQgT8Q6dbTsoc7L';
const FIGMA = `https://www.figma.com/design/${FILE_KEY}/Test?node-id=1-2`;

/** A fake Copilot CLI process that prints the given stream events, then exits. */
function fakeCopilot(eventsFor) {
  const launches = [];
  const spawnFn = (executable, args) => {
    launches.push(args);
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.kill = () => {};
    setImmediate(() => {
      for (const event of eventsFor(args, launches.length)) child.stdout.write(`${JSON.stringify(event)}\n`);
      child.stdout.end();
      child.stderr.end();
      child.exitCode = 0;
      setImmediate(() => child.emit('close', 0));
    });
    return child;
  };
  return { spawnFn, launches };
}
const status = (value) => ({ type: 'session.mcp_server_status_changed', data: { serverName: 'figma', status: value } });

async function rejection(promise) {
  try {
    await promise;
    return null;
  } catch (error) {
    return error;
  }
}

// Links: a design link resolves to its file and node; anything else is refused up front.
const parsed = parseFigmaUrl(FIGMA);
expect(parsed.fileKey === FILE_KEY && parsed.nodeId === '1:2', `node-id 1-2 must become 1:2, got ${JSON.stringify(parsed)}`);
expect(parseFigmaUrl(`https://www.figma.com/design/${FILE_KEY}/branch/AbCdEfGhIjKlMnOpQrStUv/x`).fileKey === 'AbCdEfGhIjKlMnOpQrStUv',
  'a branch link must read the branch key');
expect(Boolean(await rejection(Promise.resolve().then(() => parseFigmaUrl(`https://www.figma.com/board/${FILE_KEY}/x`)))),
  'a FigJam link must be refused');

// Only links the Figma MCP server returns are ever fetched — never the REST API.
expect(isMcpAssetUrl('https://www.figma.com/api/mcp/asset/9d1f4672-ccda-4f74-a69c-4fc0e6a0c2e3.png'), 'an MCP asset link is allowed');
expect(!isMcpAssetUrl(`https://api.figma.com/v1/images/${FILE_KEY}?ids=1:3`), 'the Figma REST API must never be fetched');
expect(!isMcpAssetUrl('http://www.figma.com/api/mcp/asset/x.png') && !isMcpAssetUrl('https://evil.test/api/mcp/asset/x.png'),
  'only https figma.com MCP asset links are allowed');

// The Figma MCP is the one configured in the developer's editor, found by its URL, not its name.
const editorRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-editor-'));
const workspace = path.join(editorRoot, 'repo');
const env = { home: path.join(editorRoot, 'home'), appData: path.join(editorRoot, 'appdata'), platform: 'win32' };
const write = (file, text) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
};
const signedOut = [status('pending'), status('needs-auth'), { type: 'assistant.turn_start', data: {} }];

const answering = (status, challenge) => async (url, request) => {
  probes.push({ url, request });
  return { ok: status < 300, status, headers: { get: (name) => (name.toLowerCase() === 'www-authenticate' ? challenge : null) } };
};
const probes = [];

const none = await rejection(assertFigmaMcp({ repoRoot: workspace, env, fetchFn: answering(401, 'Bearer x') }));
expect(none instanceof FigmaMcpError && none.message === 'Figma MCP not configured' && none.hint.includes('.vscode/mcp.json')
  && !probes.length,
`no Figma MCP in any mcp.json must throw exactly "Figma MCP not configured" without contacting anything, got ${none?.message}`);

// VS Code's user mcp.json, as the MCP gallery writes it.
write(path.join(env.appData, 'Code', 'User', 'mcp.json'),
  '{ "servers": { "com.figma.mcp/mcp": { "type": "http", "url": "https://mcp.figma.com/mcp", "gallery": "https://api.mcp.github.com" } } }');
expect(findEditorFigmaMcp(workspace, env)?.source === 'VS Code user mcp.json', 'a Figma server in VS Code user mcp.json must be found');

// The workspace's .vscode/mcp.json wins, and VS Code allows comments and trailing commas there.
write(path.join(workspace, '.vscode', 'mcp.json'), `{
  // Figma for design-to-code
  "servers": {
    "Other": { "type": "http", "url": "https://example.test/mcp" },
    "Figma": { "type": "http", "url": "https://mcp.figma.com/mcp", },
  },
}`);
const found = findEditorFigmaMcp(workspace, env);
expect(found?.source === '.vscode/mcp.json' && found.name === 'Figma' && found.url === 'https://mcp.figma.com/mcp',
  `the workspace's .vscode/mcp.json must come first, got ${JSON.stringify(found)}`);

// Running means the endpoint answers MCP; a 401 OAuth challenge is a running server asking for sign-in.
const ok = await assertFigmaMcp({ repoRoot: workspace, env, fetchFn: answering(401, 'Bearer resource_metadata="https://mcp.figma.com/.well-known/oauth-protected-resource"') });
expect(ok.status === 'running' && ok.server.name === 'Figma', `a configured server that answers must pass, got ${ok.status}`);
expect(probes.at(-1)?.url === 'https://mcp.figma.com/mcp' && JSON.parse(probes.at(-1).request.body).method === 'initialize',
  'the check must ask the configured endpoint itself with an MCP initialize');
const down = await rejection(assertFigmaMcp({
  repoRoot: workspace, env, fetchFn: async () => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); },
}));
expect(down?.message === 'Figma MCP not running' && down.hint.includes('ECONNREFUSED'),
  `a configured server that does not answer must throw "Figma MCP not running", got ${down?.message}`);
const notMcp = await rejection(assertFigmaMcp({ repoRoot: workspace, env, fetchFn: answering(404, null) }));
expect(notMcp?.message === 'Figma MCP not running', 'an endpoint that is not an MCP server must not count as running');

// The CLI status probe, used only by --figma-login, hands the session the editor's own definition.
const connected = fakeCopilot(() => [status('pending'), status('connected')]);
expect(await figmaMcpStatus(copilot, { server: found, spawnFn: connected.spawnFn }) === 'connected', 'a connected CLI session must report connected');
const handed = JSON.parse(connected.launches[0][connected.launches[0].indexOf('--additional-mcp-config') + 1]);
expect(handed.mcpServers.figma.url === 'https://mcp.figma.com/mcp' && handed.mcpServers.figma.type === 'http',
  `Copilot CLI must be handed the editor's own server definition, got ${JSON.stringify(handed)}`);
expect(await figmaMcpStatus(copilot, { server: found, spawnFn: fakeCopilot(() => signedOut).spawnFn }) === 'needs-auth',
  'a CLI session that is not signed in must report needs-auth');

// Not signed in: the run opens the browser sign-in itself, notices it succeed, closes it and goes on.
const copilotHome = path.join(editorRoot, 'copilot-home');
fs.mkdirSync(path.join(copilotHome, 'logs'), { recursive: true });
const launched = [];
let signedIn = false;
const signInSpawn = (executable, args, spawnOptions) => {
  launched.push({ args, spawnOptions });
  if (!args.includes('-i')) return fakeCopilot(() => (signedIn ? [status('connected')] : signedOut)).spawnFn(executable, args);
  const window = new EventEmitter();
  window.pid = 4242;
  window.exitCode = null;
  window.kill = () => {
    window.killed = true;
    window.exitCode = 1;
    setImmediate(() => window.emit('close', 1));
  };
  setImmediate(() => {
    signedIn = true;
    fs.writeFileSync(path.join(copilotHome, 'logs', 'process-1-4242.log'), 'Waiting for authorization in browser...\nSuccessfully authenticated with figma\n');
  });
  launched.window = window;
  return window;
};
const messages = [];
const afterSignIn = await ensureFigmaSignIn(copilot, {
  server: found, spawnFn: signInSpawn, interactive: true, platform: 'win32', copilotHome, pollMs: 10, log: (text) => messages.push(text),
});
const signInLaunch = launched.find((entry) => entry.args.includes('-i'));
expect(afterSignIn === 'connected', `a successful browser sign-in must let the run continue, got ${afterSignIn}`);
expect(signInLaunch?.args.includes('/mcp auth figma') && signInLaunch.spawnOptions.detached === true
  && signInLaunch.spawnOptions.windowsHide === false, 'the sign-in must open in its own window on Windows');
expect(launched.window?.killed === true, 'the sign-in window must be closed once the sign-in succeeded');
expect(messages.some((text) => text.includes('browser')), 'the user must be told the browser is opening');

// Without a terminal nobody can approve in a browser, so nothing is opened and the error says what to do.
signedIn = false;
launched.length = 0;
const headless = await rejection(ensureFigmaSignIn(copilot, {
  server: found, spawnFn: signInSpawn, interactive: false, platform: 'win32', copilotHome,
}));
expect(headless?.message === 'Figma MCP not signed in' && headless.hint.includes('--figma-login')
  && !launched.some((entry) => entry.args.includes('-i')),
`a non-interactive run must not open a browser and must name the fix, got ${headless?.message}`);

write(path.join(workspace, '.vscode', 'mcp.json'), '{ "servers": { "Figma": { "type": "http", "url": "https://mcp.figma.com/mcp", "disabled": true } } }');
fs.rmSync(path.join(env.appData, 'Code'), { recursive: true, force: true });
expect(!findEditorFigmaMcp(workspace, env), 'a disabled editor entry does not count as configured');

// A capture: the stream's raw tool results are the evidence, verified and downloaded here.
const dump = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'dump.json'), 'utf8'));
const script = dumpScript({ nodeId: '1:2', frames: null });
let compiles = true;
try {
  // Figma runs the script as the body of an async function.
  new (Object.getPrototypeOf(async () => {}).constructor)('figma', script);
} catch (error) {
  compiles = false;
  console.log(`  dump script: ${error.message}`);
}
expect(compiles && !/__[A-Z_]+__/.test(script), 'the dump script must be valid JavaScript with every placeholder filled');

// use_figma refuses results over 48,000 bytes, so the dump travels packed; this must be lossless.
const awkward = { text: 'quote " back \\ tilde ~~~~~~~~ apos \' tick ` emoji \u{1F600} \u00e9 \u4e2d \u0000\u001f\u007f\u2028', list: Array.from({ length: 500 }, (_, index) => ({ k: index % 7 })) };
expect(JSON.stringify(parseAsciiJson(unpackText(packText(asciiJson(awkward))))) === JSON.stringify(awkward),
  'packing must survive quotes, backslashes, tildes, emoji and control characters');
expect(dumpPart(dump, 0, PART_SIZE, MAX_PARTS).length < JSON.stringify(dump).length / 4, 'the packed dump should be several times smaller');

const assetFor = (id) => `https://www.figma.com/api/mcp/asset/${id.replace(':', '-')}.png`;
const dumpEvents = ({ code, size = PART_SIZE, cut = 0, data = dump }) => {
  const { parts } = dumpPart(data, 0, size, MAX_PARTS);
  return Array.from({ length: parts }, (_, part) => {
    const result = dumpPart(data, part, size, MAX_PARTS);
    if (cut && part === parts - 1) result.data = result.data.slice(0, -cut);
    return [
      { type: 'tool.execution_start', data: { toolCallId: `u${part}`, toolName: 'figma-use_figma', arguments: { fileKey: FILE_KEY, code: code ?? dumpScript({ nodeId: '1:2', frames: null, part }) } } },
      { type: 'tool.execution_complete', data: { toolCallId: `u${part}`, success: true, result: { content: JSON.stringify(result) } } },
    ];
  }).flat();
};
const toolEvents = ({ exportUrl = assetFor, ...dumpOptions } = {}) => [
  status('connected'),
  ...dumpEvents(dumpOptions),
  ...dump.frames.flatMap((frame, index) => [
    { type: 'tool.execution_start', data: { toolCallId: `d${index}`, toolName: 'figma-download_assets', arguments: { fileKey: FILE_KEY, nodeId: frame.id, defaultScale: 1 } } },
    {
      type: 'tool.execution_complete',
      data: {
        toolCallId: `d${index}`,
        success: true,
        result: {
          content: `${JSON.stringify({
            export: { nodeId: frame.id, url: exportUrl(frame.id), format: 'png' },
            rawImages: [{ imageHash: 'd003e01ccf3511632ee4133fa0dd92633d5dc7d5', url: 'https://www.figma.com/api/mcp/asset/raw-image', format: 'png' }],
          })}Download by running: curl ...`,
        },
      },
    },
  ]),
];
const fetched = [];
const fetchFn = async (url) => {
  fetched.push(url);
  const file = url.endsWith('raw-image')
    ? path.join(fixtureDir, 'images', 'd003e01ccf3511632ee4133fa0dd92633d5dc7d5.png')
    : path.join(fixtureDir, 'frames', url.split('/').pop());
  return {
    ok: true,
    status: 200,
    headers: { get: () => 'image/png' },
    arrayBuffer: async () => fs.readFileSync(file),
  };
};

const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'figma-check-'));
const server = { name: 'Figma', url: 'https://mcp.figma.com/mcp', type: 'http', source: '.vscode/mcp.json' };
const outDir = path.join(sandbox, 'figma-source');
const capture = fakeCopilot(() => toolEvents());
const captured = await captureFigmaSource({
  figmaUrl: FIGMA, outDir, copilot, server, spawnFn: capture.spawnFn, fetchFn,
});
expect(captured.status === 'PASS', `a complete capture must pass, got ${captured.error}`);
expect(captured.capture?.frames.length === 3 && captured.capture.mcp_calls.use_figma === 1 && captured.capture.mcp_calls.download_assets === 3,
  `a capture costs one use_figma and one download_assets per frame, got ${JSON.stringify(captured.capture?.mcp_calls)}`);
expect(captured.capture?.frames.every((frame) => fs.existsSync(path.join(outDir, frame.render)))
  && fs.existsSync(path.join(outDir, captured.capture.images.d003e01ccf3511632ee4133fa0dd92633d5dc7d5)),
'every frame render and image fill must be stored');
expect(fetched.every(isMcpAssetUrl), 'only Figma MCP asset links may be fetched');
expect(!fs.readFileSync(path.join(outDir, 'capture.json'), 'utf8').includes('/api/mcp/asset/'),
  'the short-lived asset links must not be kept');

const again = await captureFigmaSource({
  figmaUrl: FIGMA, outDir, copilot, spawnFn: () => { throw new Error('must not launch'); }, fetchFn,
});
expect(again.status === 'PASS' && again.reused, 'the same link must reuse its capture without a Figma call');

// A REST API link in a result is refused, not fetched.
fetched.length = 0;
const rest = await captureFigmaSource({
  figmaUrl: FIGMA,
  outDir: path.join(sandbox, 'rest'),
  copilot,
  server,
  spawnFn: fakeCopilot(() => toolEvents({ exportUrl: (id) => `https://api.figma.com/v1/images/${FILE_KEY}?ids=${id}` })).spawnFn,
  fetchFn,
});
expect(rest.status === 'FAIL' && rest.error.includes('not a Figma MCP asset link') && !fetched.length,
  `a non-MCP link must fail the capture without being fetched, got ${rest.status}: ${rest.error}`);

const altered = await captureFigmaSource({
  figmaUrl: FIGMA,
  outDir: path.join(sandbox, 'altered'),
  copilot,
  server,
  spawnFn: fakeCopilot(() => toolEvents({ code: `${script}\nfigma.currentPage.remove();` })).spawnFn,
  fetchFn,
});
expect(altered.status === 'FAIL' && altered.error.includes('altered'), 'a changed dump script must be refused');

// A design too big for one use_figma result arrives in parts, one call per part script.
const partsDir = path.join(sandbox, 'parts');
const inParts = await captureFigmaSource({
  figmaUrl: FIGMA, outDir: partsDir, copilot, server, fetchFn,
  spawnFn: fakeCopilot(() => {
    const events = toolEvents({ size: 2500 });
    for (const { type, data } of events) {
      if (type !== 'tool.execution_complete' || !data.toolCallId.startsWith('u')) continue;
      const text = data.result.content;
      const part = JSON.parse(text);
      data.result = {
        content: `Output too large to read at once. Saved to: ${path.join(sandbox, 'expired.txt')}`,
        detailedContent: JSON.stringify({ ...part, data: `${part.data.slice(0, 80)}<output too long>` }),
        contents: [{ type: 'text', text }],
      };
    }
    return events;
  }).spawnFn,
});
const partCount = dumpPart(dump, 0, 2500, MAX_PARTS).parts;
expect(partCount > 1 && inParts.status === 'PASS' && inParts.capture.mcp_calls.use_figma === partCount && inParts.capture.dump_parts === partCount,
  `a dump in ${partCount} parts must be joined from ${partCount} use_figma calls, got ${inParts.status}: ${inParts.error || JSON.stringify(inParts.capture?.mcp_calls)}`);
expect(inParts.status === 'PASS' && fs.readFileSync(path.join(partsDir, 'dump.json'), 'utf8') === JSON.stringify(dump),
  'the joined dump must equal what the script read');

const cut = await captureFigmaSource({
  figmaUrl: FIGMA,
  outDir: path.join(sandbox, 'cut'),
  copilot,
  server,
  spawnFn: fakeCopilot(() => toolEvents({ size: 2500, cut: 7 })).spawnFn,
  fetchFn,
});
expect(cut.status === 'FAIL' && cut.error.includes('cut short'), `a shortened part must fail the capture, got ${cut.status}: ${cut.error}`);

const changed = await captureFigmaSource({
  figmaUrl: FIGMA,
  outDir: path.join(sandbox, 'changed'),
  copilot,
  server,
  spawnFn: fakeCopilot(() => [
    ...toolEvents({ size: 2500 }).slice(0, 3),
    ...dumpEvents({ size: 2500, data: { ...dump, page: 'edited meanwhile' } }).slice(2),
  ]).spawnFn,
  fetchFn,
});
expect(changed.status === 'FAIL' && changed.error.includes('changed while'),
  `parts from two versions of the design must not be mixed, got ${changed.status}: ${changed.error}`);

const unsigned = await captureFigmaSource({
  figmaUrl: FIGMA,
  outDir: path.join(sandbox, 'unsigned'),
  copilot,
  server,
  spawnFn: fakeCopilot(() => [status('needs-auth')]).spawnFn,
  fetchFn,
});
expect(unsigned.status === 'FAIL' && unsigned.error.startsWith('Figma MCP not signed in'),
  `a capture whose server is not signed in must say so, got ${unsigned.error}`);

const unconfigured = await captureFigmaSource({
  figmaUrl: FIGMA,
  outDir: path.join(sandbox, 'unconfigured'),
  copilot,
  cwd: workspace,
  env,
  spawnFn: () => { throw new Error('must not launch'); },
  fetchFn,
});
expect(unconfigured.status === 'FAIL' && unconfigured.error.startsWith(NOT_CONFIGURED),
  `a capture with no editor Figma MCP must report "${NOT_CONFIGURED}" without launching anything, got ${unconfigured.error}`);

fs.rmSync(sandbox, { recursive: true, force: true });
fs.rmSync(editorRoot, { recursive: true, force: true });

if (failures.length) {
  for (const failure of failures) console.log(`  FAIL ${failure}`);
  console.log(`\n${failures.length} assertion(s) failed.`);
  process.exitCode = 1;
} else {
  console.log('figma capture assertions: all passed');
}
