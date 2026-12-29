import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { after, afterEach, before, beforeEach, describe, test } from 'node:test';
import { WebSocket, WebSocketServer } from 'ws';
import { createWorkspace } from './fakes.mjs';

process.env.NODE_ENV = 'production';
process.env.NO_BWRAP = 'true';
process.env.WARM_POOL = '';
delete process.env.ALWAYS_USE_LAKE;
const { GameManager } = await import('../dist/src/serverProcess.js');
const { GameSessionsObserver } = await import('../dist/src/websocket.js');
const { LeanLauncher, parseCapture } = await import('../dist/src/leanLauncher.js');
const { firstLevelModule, levelModules } = await import('../dist/src/gameData.js');
const { connectToServer } = await import('../dist/src/sandbox.js');
const { WarmPool, clientKey, createPooledConnection, parsePoolSizes } = await import('../dist/src/warmPool.js');

const INITIALIZE = {
  processId: null, capabilities: { textDocument: {} }, rootUri: 'file:///First', trace: 'off',
  initializationOptions: { hasWidgets: true, difficulty: 2, inventory: ['rfl'] },
};
const isAlive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function until(condition, what) {
  for (let i = 0; i < 200; i++) {
    if (await condition()) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.fail(`timeout: ${what}`);
}

describe('settings', () => {
  test('WARM_POOL', () => {
    assert.deepEqual([...parsePoolSizes(' Acme/Game=2, a/b.c=0,')], [['g/acme/game', 2], ['g/a/b.c', 0]]);
    assert.deepEqual([...parsePoolSizes('')], []);
    assert.throws(() => parsePoolSizes('acme/game'));
    assert.throws(() => parsePoolSizes('acme/game=-1'));
  });

  test('clients only share servers if Lean treats them the same', () => {
    const key = clientKey(INITIALIZE);
    assert.equal(clientKey({ ...INITIALIZE, rootUri: 'file:///Second', processId: 3 }), key);
    assert.equal(clientKey({ ...INITIALIZE, initializationOptions: { hasWidgets: true, inventory: [] } }), key);
    assert.notEqual(clientKey({ ...INITIALIZE, initializationOptions: { hasWidgets: false } }), key);
    assert.notEqual(clientKey({ ...INITIALIZE, capabilities: {} }), key);
    clientKey(undefined);
  });

  test('how Lake starts Lean', () => {
    const own = ['A=1', 'B=x=y', 'REMOVED=1', 'LEAN_SRC_PATH=/s', '_=bash'];
    const capture = env => [['/lean', '--server', '-Da=b c'], env, own].map(p => p.map(e => e + '\0').join('')).join('\0');
    assert.deepEqual(parseCapture(capture(['A=2', 'B=x=y', 'LAKE=/lake', 'LEAN_SRC_PATH=/s', '_=lake'])), {
      command: ['/lean', '--server', '-Da=b c'],
      set: { LAKE: '/lake', A: '2', LEAN_SRC_PATH: '/s' },
      unset: ['REMOVED'],
    });
    assert.throws(() => parseCapture(capture(['A=2'])), /Could not find out/);
    assert.throws(() => parseCapture(capture(['LAKE=/lake', 'LAKE_INVALID_CONFIG=1'])), /configuration/);
    assert.throws(() => parseCapture(''));
  });
});

describe('connections', () => {
  test('ignore messages to a server which has stopped', async () => {
    const child = spawn(process.execPath, ['-e', 'process.stdin.resume()']);
    const connection = connectToServer(child);
    connection.dispose();
    await once(child, 'close');
    await connection.writer.write({ jsonrpc: '2.0', method: 'test' });
  });

  test('do not start a server after the player has left', async () => {
    const pool = { initializeResult: () => ({}), take: () => undefined };
    const connection = createPooledConnection({ tag: 'g/acme/game' }, pool, () => assert.fail('started a server'));
    await connection.writer.write({ id: 1, method: 'initialize', params: {} });
    connection.dispose();
    await connection.writer.write({ method: 'textDocument/didOpen', params: { textDocument: { version: 1, text: '' } } });
  });
});

describe('Lean servers', { skip: process.platform !== 'linux' && 'only used on Linux' }, () => {
  let workspace, manager, server, port, clients;
  const originalPath = process.env.PATH;

  before(() => { for (const name of ['log', 'info', 'debug']) console[name] = () => { }; });
  after(() => { process.env.PATH = originalPath; });

  /**
   * @param {number} size of the pool
   * @param defaultParams how the pool initializes servers before there has been a client
   */
  async function startRelay(size, defaultParams = undefined) {
    manager = new GameManager(workspace.relayDir);
    // without delays, the tests call `maintain` and `prepare` themselves
    manager.launcher = new LeanLauncher(path.join(workspace.root, 'cache'), true, 3_600_000);
    manager.pool = new WarmPool(new Map([['g/acme/game', size]]), manager.launcher,
      () => manager.getGame('acme', 'game'), game => manager.createGameProcess(game), defaultParams, 3_600_000);
    server = http.createServer();
    const wss = new WebSocketServer({ server });
    const observer = new GameSessionsObserver(manager, wss);
    wss.on('connection', (ws, req) => observer.startObservedGame(ws, req));
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    port = server.address().port;
  }

  async function stopRelay() {
    for (const client of clients) client.close();
    clients = [];
    for (const servers of manager.pool.servers.values()) servers.splice(0).forEach(s => s.dispose());
    await new Promise(resolve => server.close(resolve));
  }

  beforeEach(async () => {
    workspace = createWorkspace();
    process.env.PATH = `${workspace.bin}:${originalPath}`;
    process.env.FAKE_LOG = workspace.logFile;
    process.env.FAKE_REMOVED_BY_LAKE = '1';
    clients = [];
  });

  afterEach(async () => {
    await stopRelay();
    const pids = () => new Set(workspace.calls().map(entry => entry.pid));
    await until(() => ![...pids()].some(isAlive), 'all servers have stopped');
    fs.rmSync(workspace.root, { recursive: true });
  });

  /** Opens a level like the client does. Returns the received messages when it is loaded. */
  async function play(world, level, { params = INITIALIZE, proof = 'rfl' } = {}) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/websocket/g/Acme/Game`);
    clients.push(ws);
    const messages = [];
    const send = message => ws.send(JSON.stringify({ jsonrpc: '2.0', ...message }));
    const uri = `file:///${world}/${level}.lean`;
    ws.on('message', data => {
      const message = JSON.parse(data);
      messages.push(message);
      if (message.id === 7) {
        send({ method: 'initialized', params: {} });
        send({ method: 'textDocument/didOpen', params: { textDocument: { uri, languageId: 'lean4', version: 1, text: proof } } });
      }
    });
    await new Promise((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });
    send({ id: 7, method: 'initialize', params });
    const diagnostics = () => messages.filter(m => m.method === 'textDocument/publishDiagnostics').at(-1)?.params;
    const loaded = () => messages.at(-1)?.method === '$/lean/fileProgress' && messages.at(-1).params.processing.length === 0
      && diagnostics()?.version === 1;
    await until(loaded, 'the level is loaded');
    return { ws, messages, send, uri, document: JSON.parse(diagnostics().diagnostics[0].message) };
  }

  const game = () => manager.getGame('acme', 'game');

  /** Waits until the pool is full and all levels are prepared */
  async function fillPool() {
    await manager.pool.maintain();
    await manager.launcher.prepareAll(game());
  }

  test('are started by Lake until we know how to do it', async () => {
    await startRelay(0);
    const viaLake = await play('First', 1);
    assert.equal(workspace.calls('lake serve').length, 1);
    assert.equal(workspace.calls('lake setup-file').length, 1);
    const [expected] = workspace.calls('lean');

    await manager.launcher.prepare(game(), 'Game.First.L1');
    assert.ok(manager.launcher.isPrepared(game(), 'Game.First.L1'));
    workspace.clearCalls();
    const direct = await play('First', 1);
    assert.deepEqual(workspace.calls().filter(entry => entry.call.startsWith('lake')), []);
    assert.deepEqual(direct.messages, viaLake.messages);

    // The process is the same as if Lake had started it, apart from the cache
    const [actual] = workspace.calls('lean');
    assert.deepEqual(actual.args, expected.args);
    for (const env of [actual.env, expected.env]) {
      for (const name of ['LAKE', 'LEAN4GAME_LAKE', 'LEAN4GAME_SETUP', '_', 'SHLVL', 'PWD', 'OLDPWD']) delete env[name];
    }
    assert.deepEqual(actual.env, expected.env);
  });

  test('ask Lake about levels which are not in the cache', async () => {
    await startRelay(0);
    await manager.launcher.prepare(game(), 'Game.First.L1');
    workspace.clearCalls();
    const { document } = await play('Second', 1);
    assert.equal(workspace.calls('lake serve').length, 0);
    const [call] = workspace.calls('lake setup-file');
    assert.match(call.header, /Game\.Second\.L1/);
    assert.deepEqual(call.args.slice(2), ['-']);
    assert.match(JSON.parse(document.answer).answerFor, /Game\.Second\.L1/);
    // Servers of players don't write to the cache
    const setup = path.join(manager.launcher.gameCacheDir(game()), manager.launcher.build(game()), 'setup');
    assert.equal(fs.readdirSync(setup).length, 1);
  });

  test('are started by Lake again if the game has been updated', async () => {
    await startRelay(1);
    await play('First', 1);
    await fillPool();
    const oldBuild = manager.launcher.build(game());
    workspace.build('updated');
    workspace.clearCalls();

    const { document } = await play('First', 1);
    assert.equal(workspace.calls('lake serve').length, 1);
    assert.match(JSON.parse(document.answer).build, /updated/);

    await fillPool();
    workspace.clearCalls();
    const next = await play('First', 1);
    assert.equal(workspace.calls('lake serve').length, 0);
    assert.match(JSON.parse(next.document.answer).build, /updated/);
    assert.ok(!fs.existsSync(path.join(manager.launcher.gameCacheDir(game()), oldBuild)));
  });

  test('are started by Lake if its answers are of no use', async t => {
    const errors = t.mock.method(console, 'error', () => { });
    await startRelay(1);
    fs.writeFileSync(path.join(workspace.gameDir, 'invalid-config'), '');
    await play('First', 1);
    await manager.launcher.prepare(game(), 'Game.First.L1');
    assert.ok(!manager.launcher.isPrepared(game(), 'Game.First.L1'));
    assert.ok(errors.mock.calls.some(call => /could not load the configuration/.test(call.arguments[0])));

    // A level whose module is not built
    fs.rmSync(path.join(workspace.gameDir, 'invalid-config'));
    await manager.launcher.prepare(game(), 'Game.NotBuilt');
    assert.ok(!manager.launcher.isPrepared(game(), 'Game.NotBuilt'));

    // Damaged cache
    await startRelayAgain();
    const cache = path.join(manager.launcher.gameCacheDir(game()), manager.launcher.build(game()));
    fs.writeFileSync(path.join(cache, 'server.json'), '{"comm');
    workspace.clearCalls();
    await play('First', 1);
    assert.equal(workspace.calls('lake serve').length, 1);
    await manager.launcher.prepare(game(), 'Game.First.L1');
    assert.ok(manager.launcher.isPrepared(game(), 'Game.First.L1'));
  });

  async function startRelayAgain() {
    await stopRelay();
    await startRelay(1);
  }

  test('from the pool are indistinguishable for the player', async () => {
    await startRelay(1);
    const cold = await play('First', 1);
    assert.equal(cold.document.text,
      'import Game.First.L1 import GameServer.Runner \nRunner "Fake" "First" 1 (difficulty := 2) (inventory := ["rfl"]) := by\nrfl\n');
    await fillPool();
    workspace.clearCalls();

    const warm = await play('First', 1);
    assert.deepEqual(workspace.calls('lean'), [], 'no new server');
    assert.deepEqual(workspace.calls().filter(entry => entry.call.startsWith('lake')), []);
    assert.deepEqual(workspace.calls('message').map(m => m.method), ['textDocument/didChange']);
    assert.deepEqual(warm.messages, cold.messages);

    // The client is connected to its own server
    warm.send({ method: 'textDocument/didChange', params: { textDocument: { uri: warm.uri, version: 2 }, contentChanges: [{ range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } }, text: 'new' }] } });
    await until(() => warm.messages.at(-2).params?.diagnostics?.[0]?.message.includes('new'), 'the change is processed');
    assert.deepEqual(warm.messages.slice(0, cold.messages.length), cold.messages);
  });

  test('from the pool are used once, and stop when the player leaves', async () => {
    await startRelay(2);
    await play('First', 1);
    await fillPool();
    workspace.clearCalls();
    const players = [await play('First', 1), await play('First', 1), await play('First', 1)];
    const servers = new Set(workspace.calls('message').map(m => m.pid));
    assert.equal(servers.size, 3);
    assert.equal(workspace.calls('lean').length, 1, 'only the third player has to wait');

    players[0].ws.close();
    const [first, second, third] = servers;
    await until(() => !isAlive(first), 'the server of the player has stopped');
    assert.ok(isAlive(second) && isAlive(third));
  });

  test('from the pool are kept for the first level', async () => {
    await startRelay(1);
    const cold = await play('Second', 1);
    await fillPool();
    const [server] = manager.pool.servers.get('g/acme/game');
    workspace.clearCalls();
    const other = await play('Second', 1);
    assert.deepEqual(other.messages, cold.messages);
    assert.deepEqual(workspace.calls('message').map(m => m.method), ['initialize', 'initialized', 'textDocument/didOpen']);
    assert.deepEqual(manager.pool.servers.get('g/acme/game'), [server]);
    await play('First', 1);
    assert.deepEqual(manager.pool.servers.get('g/acme/game'), []);
  });

  test('from the pool can be used while they are loading', async () => {
    await startRelay(1);
    const cold = await play('First', 1);
    const filled = manager.pool.maintain();
    await until(() => manager.pool.servers.get('g/acme/game')?.[0]?.initializeResult, 'a server has started');
    const [server] = manager.pool.servers.get('g/acme/game');
    const warm = await play('First', 1);
    assert.ok(!manager.pool.servers.get('g/acme/game').includes(server));
    assert.deepEqual(warm.messages, cold.messages);
    await filled;
  });

  test('from the pool are only given to clients with the same capabilities', async () => {
    await startRelay(1);
    await play('First', 1);
    await fillPool();
    workspace.clearCalls();
    const params = { ...INITIALIZE, capabilities: { other: true } };
    await play('First', 1, { params });
    assert.equal(workspace.calls('lean').length, 1);
    await fillPool();
    workspace.clearCalls();
    await play('First', 1, { params });
    assert.equal(workspace.calls('lean').length, 0);
  });

  test('from the pool are not given to clients whose parameters are too large to be stored', async () => {
    await startRelay(1);
    await play('First', 1);
    await fillPool();
    workspace.clearCalls();
    await play('First', 1, { params: { ...INITIALIZE, capabilities: { large: 'x'.repeat(200_000) } } });
    assert.equal(workspace.calls('lean').length, 1);
    await play('First', 1);
    assert.equal(workspace.calls('lean').length, 1);
  });

  test('from the pool are those of the current first level after an update', async () => {
    await startRelay(1);
    await play('First', 1);
    const filled = manager.pool.maintain();
    await until(() => workspace.calls('lake serve').length === 2, 'the relay asks Lake');
    fs.writeFileSync(path.join(workspace.gameDir, '.lake', 'gamedata', 'level__First__1.json'), '{"module": "Game.New.L1"}');
    workspace.build('updated', 'Renamed');
    await filled;
    const [server] = manager.pool.servers.get('g/acme/game');
    assert.match(server.header, /Game\.New\.L1/);
    const { document } = await play('First', 1);
    assert.deepEqual(manager.pool.servers.get('g/acme/game'), []);
    assert.equal(document.gameName, 'Renamed');
    assert.match(document.text, /Runner "Renamed"/);
  });

  test('are ready after a restart of the relay, before the first player arrives', async () => {
    await startRelay(1);
    await play('First', 1);
    await fillPool();
    await startRelayAgain();
    await fillPool();
    workspace.clearCalls();
    await play('First', 1);
    assert.equal(workspace.calls('lean').length, 0);
  });

  test('from the pool are replaced if they crash', async () => {
    await startRelay(1);
    await play('First', 1);
    workspace.clearCalls();
    await fillPool();
    // Only the servers in the pool get this message
    const { pid } = workspace.calls('message').findLast(m => m.method === 'textDocument/waitForDiagnostics');
    process.kill(pid, 'SIGKILL');
    await until(() => !isAlive(pid), 'the server has stopped');
    await until(() => manager.pool.servers.get('g/acme/game')[0].exited, 'the pool has noticed');
    const { document } = await play('First', 1);
    assert.match(document.text, /rfl/);
  });

  test('are not preloaded if the imports of the level do not work', async t => {
    const errors = t.mock.method(console, 'error', () => { });
    fs.writeFileSync(path.join(workspace.gameDir, '.lake', 'gamedata', 'level__First__1.json'), '{"module": "Game.NotBuilt"}');
    await startRelay(1);
    await play('Second', 1);
    workspace.clearCalls();
    await fillPool();
    assert.equal(manager.pool.servers.get('g/acme/game').length, 0);
    assert.ok(errors.mock.calls.some(call => /Preloading g\/acme\/game failed/.test(call.arguments[0])));
    const attempts = workspace.calls('lean').length;
    await fillPool();
    assert.equal(workspace.calls('lean').length, attempts, 'does not try again immediately');

    fs.writeFileSync(path.join(workspace.gameDir, '.lake', 'gamedata', 'level__First__1.json'), '{"module": "Game.First.L1"}');
    workspace.build('repaired');
    await fillPool();
    assert.equal(manager.pool.servers.get('g/acme/game').length, 1);
  });

  test('stop if the player leaves while the level is loading', async () => {
    await startRelay(1);
    await play('First', 1);
    // Without the pool, the relay has to start servers. Unhandled errors make the test fail.
    for (const maintain of [false, true]) {
      if (maintain) await fillPool();
      const leave = async delay => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/websocket/g/acme/game`);
        await new Promise(resolve => ws.on('open', resolve));
        const send = message => ws.send(JSON.stringify({ jsonrpc: '2.0', ...message }));
        const uri = 'file:///Second/1.lean';
        send({ id: 7, method: 'initialize', params: INITIALIZE });
        send({ method: 'initialized', params: {} });
        send({ method: 'textDocument/didOpen', params: { textDocument: { uri, languageId: 'lean4', version: 1, text: 'rfl' } } });
        for (let i = 0; i < 20; i++) send({ method: 'textDocument/didChange', params: { textDocument: { uri, version: 2 + i }, contentChanges: [{ text: 'x' }] } });
        await new Promise(resolve => setTimeout(resolve, delay));
        ws.terminate();
      };
      await Promise.all([0, 0, 5, 20, 40, 60, 80, 100, 150, 200].map(leave));
    }
    await play('First', 1);
    // `afterEach` checks that there are no servers left
  });

  test('of unknown games do not stop the relay', async t => {
    t.mock.method(console, 'error', () => { });
    await startRelay(1);
    const ws = new WebSocket(`ws://127.0.0.1:${port}/websocket/g/acme/missing`);
    await new Promise(resolve => ws.on('close', resolve));
    await play('First', 1);
  });

  test('are ready for the very first player', async () => {
    await startRelay(1, { ...INITIALIZE, rootUri: undefined });
    await fillPool();
    workspace.clearCalls();
    const warm = await play('First', 1);
    assert.equal(workspace.calls('lean').length, 0);
    assert.ok(!fs.existsSync(path.join(manager.launcher.gameCacheDir(game()), 'client.json')));
    assert.equal(warm.document.gameName, 'Fake');
    // The second player gets a new server, as the pool is empty
    const cold = await play('First', 1);
    assert.equal(workspace.calls('lean').length, 1);
    assert.deepEqual(warm.messages, cold.messages);
  });

  test('from the pool adapt to a client which differs from the default', async () => {
    await startRelay(1, { ...INITIALIZE, capabilities: { old: true } });
    await fillPool();
    workspace.clearCalls();
    await play('First', 1);
    assert.equal(workspace.calls('lean').length, 1);
    await startRelayAgain();
    await fillPool();
    workspace.clearCalls();
    await play('First', 1);
    assert.equal(workspace.calls('lean').length, 0);
  });

  test('do not need Lake for any level of a game in the pool', async () => {
    for (const size of [1, 0]) {
      await startRelay(size, INITIALIZE);
      workspace.build(`for a pool of ${size}`);
      await manager.pool.maintain();
      assert.equal(manager.pool.servers.get('g/acme/game').length, size);
      const modules = levelModules(workspace.gameDir);
      assert.deepEqual(modules.sort(), ['Game.First.L1', 'Game.First.L2', 'Game.Second.L1']);
      await until(() => modules.every(module => manager.launcher.isPrepared(game(), module)), 'all levels are prepared');
      workspace.clearCalls();
      await play('Second', 1);
      await fillPool();
      assert.deepEqual(workspace.calls().filter(entry => entry.call.startsWith('lake')), []);
      if (size > 0) await stopRelay();
    }
  });

  test('of players have priority over preparing other levels', async () => {
    await startRelay(1, INITIALIZE);
    const prepared = [];
    const { prepareNow } = manager.launcher;
    manager.launcher.prepareNow = function (game, module) { prepared.push(module); return prepareNow.call(this, game, module); };
    const all = manager.launcher.prepareAll(game());
    const last = levelModules(workspace.gameDir).at(-1);
    await manager.launcher.prepare(game(), last);
    assert.equal(prepared.indexOf(last), 1, 'only the level which was already in progress comes first');
    await all;
    assert.equal(prepared.length, 3);
  });

  test('first level', () => {
    assert.equal(firstLevelModule(workspace.gameDir), 'Game.First.L1');
    return startRelay(0);
  });
});
