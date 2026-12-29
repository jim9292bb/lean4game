import fs from 'fs';
import os from 'os';
import path from 'path';

/*
Stand-ins for `lake` and `lean`, so that the relay can be tested without Lean. They write everything
that matters for the tests to `calls.log`.
*/

const common = `
const cp = require('child_process'), fs = require('fs'), path = require('path');
const log = entry => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify({ pid: process.pid, ...entry }) + '\\n');
const args = process.argv.slice(2);
`;

const lake = `
if (args[0] === 'serve') {
  log({ call: 'lake serve' });
  // see \`lake serve\`: additional arguments from the lakefile, and the environment of the workspace
  const env = { ...process.env, LAKE: __filename, LEAN_SRC_PATH: '/src of/game', LEAN_PATH: '/oleans' };
  delete env.FAKE_REMOVED_BY_LAKE;
  if (fs.existsSync('invalid-config')) env.LAKE_INVALID_CONFIG = 'error';
  const lean = cp.spawn(path.join(__dirname, 'lean'), ['--server', '-DmaxHeartbeats=1 000', ...args.slice(2)], { stdio: 'inherit', env });
  lean.on('exit', code => process.exit(code ?? 1));
} else if (args[0] === 'setup-file') {
  const header = fs.readFileSync(0, 'utf8');
  log({ call: 'lake setup-file', header, args });
  if (header.includes('NotBuilt')) { console.error('not built'); process.exit(1); }
  console.log(JSON.stringify({ answerFor: header, build: fs.readFileSync('.lake/gamedata/game.json', 'utf8') }));
}
`;

const lean = `
// Not everything, as this might end up in public logs
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => /^(LEAN|LAKE|FAKE|PATH$)/.test(name)));
log({ call: 'lean', args, env });
let buffer = Buffer.alloc(0), text = '', open = false, flags = [], header, answer, gameName;
const send = message => {
  const json = JSON.stringify({ jsonrpc: '2.0', ...message });
  process.stdout.write('Content-Length: ' + Buffer.byteLength(json) + '\\r\\n\\r\\n' + json);
};
const check = (uri, version) => {
  const progress = processing => send({ method: '$/lean/fileProgress', params: { textDocument: { uri, version }, processing } });
  progress([{ range: { start: { line: 0, character: 0 }, end: { line: 9, character: 0 } }, kind: 1 }]);
  if (header !== text.split('\\n')[0]) {
    header = text.split('\\n')[0];
    // Node only passes the file descriptor 3 on if it is told so
    const stdio = ['pipe', 'pipe', 'pipe', ...(process.env.LEAN4GAME_RECORD ? [3] : [])];
    const result = cp.spawnSync(process.env.LAKE, ['setup-file', uri.replace('file://', ''), '-', ...flags], { input: header, encoding: 'utf8', stdio });
    answer = result.status === 0 ? result.stdout.trim() : undefined;
  }
  const diagnostics = answer === undefined
    ? [{ severity: 1, message: 'unknown module', range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } } }]
    : text.trim() === header.trim() ? [] : [{ severity: 3, message: JSON.stringify({ text, answer, gameName }), range: { start: { line: 2, character: 0 }, end: { line: 2, character: 1 } } }];
  send({ method: 'textDocument/publishDiagnostics', params: { uri, version, diagnostics } });
  progress([]);
};
const receive = ({ id, method, params }) => {
  log({ call: 'message', method, id });
  switch (method) {
    case 'initialize': gameName = params.rootUri; return send({ id, result: { capabilities: { hoverProvider: true }, serverInfo: { name: 'fake' } } });
    case 'initialized': return send({ id: 'register', method: 'client/registerCapability', params: {} });
    case 'textDocument/didOpen':
      if (open) throw new Error('The document is already open');
      open = true;
      flags = params.dependencyBuildMode === 'never' ? ['--no-build', '--no-cache'] : [];
      text = params.textDocument.text;
      return check(params.textDocument.uri, params.textDocument.version);
    case 'textDocument/didChange': {
      const [change] = params.contentChanges;
      text = [...text.split('\\n').slice(0, change.range?.start.line ?? 0), change.text].join('\\n');
      return check(params.textDocument.uri, params.textDocument.version);
    }
    case 'textDocument/didClose': open = false; header = undefined; return;
    case 'textDocument/waitForDiagnostics': return send({ id, result: {} });
  }
};
process.stdin.on('data', data => {
  buffer = Buffer.concat([buffer, data]);
  for (;;) {
    const match = /^Content-Length: (\\d+)\\r\\n\\r\\n/.exec(buffer.toString('latin1'));
    if (!match || buffer.length < match[0].length + Number(match[1])) return;
    const end = match[0].length + Number(match[1]);
    const message = JSON.parse(buffer.subarray(match[0].length, end));
    buffer = buffer.subarray(end);
    receive(message);
  }
});
process.stdin.on('end', () => process.exit(0));
`;

/** Creates a folder like the one of lean4game with the game `acme/game` */
export function createWorkspace() {
  // The path contains a space on purpose
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lean4game test-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  for (const [name, code] of Object.entries({ lake, lean })) {
    fs.writeFileSync(path.join(bin, name), `#!${process.execPath}\n${common}${code}`, { mode: 0o755 });
  }

  const gameDir = path.join(root, 'games', 'acme', 'game');
  const data = path.join(gameDir, '.lake', 'gamedata');
  fs.mkdirSync(data, { recursive: true });
  const build = (version, name = 'Fake') => fs.writeFileSync(path.join(data, 'game.json'), JSON.stringify({
    name, version, worlds: { nodes: { Second: {}, First: {} }, edges: [['First', 'Second']] },
  }));
  build(1);
  for (const [world, level] of [['First', 1], ['First', 2], ['Second', 1]]) {
    fs.writeFileSync(path.join(data, `level__${world}__${level}.json`),
      JSON.stringify({ module: `Game.${world}.L${level}` }));
  }

  const logFile = path.join(root, 'calls.log');
  fs.writeFileSync(logFile, '');
  return {
    root, bin, gameDir, build, logFile,
    /** as if the relay was in this folder */
    relayDir: path.join(root, 'relay', 'dist', 'src'),
    calls: (call) => fs.readFileSync(logFile, 'utf8').split('\n').filter(l => l).map(l => JSON.parse(l))
      .filter(entry => !call || entry.call === call),
    clearCalls: () => fs.writeFileSync(logFile, ''),
  };
}
