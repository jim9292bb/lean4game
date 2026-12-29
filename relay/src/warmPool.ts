import { ChildProcess } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import type { IConnection } from 'vscode-ws-jsonrpc/server';
import { LeanLauncher, documentUri, levelHeader } from './leanLauncher.js';
import { Game, connectToServer } from './sandbox.js';

/*
Keeps Lean servers ready which have already loaded the imports of the first level of a game, e.g.
all of Mathlib. A player who opens this level gets one of them and only waits for their own proof.
Other levels have other imports, so for them a new server is faster.

Every server is used by one player only. It has seen nothing but the imports of the level before,
and the player's messages are passed on to it, so Lean processes the same document as in a server
which has been started for the player.

The answer of a server to `initialize` depends on the client. Therefore the pool starts servers with
the parameters of the last client, and only hands them out to clients which send the same ones.
*/

const MAINTAIN_MS = 60_000;
/** Leave some time to a player who has just got their level before starting a new server */
const REFILL_DELAY_MS = 5_000;
/** Don't start servers for a game for this long if they fail to load the level, unless it is built again */
const RETRY_MS = 10 * 60_000;
/** Loading the imports can be slow if they aren't in the disk cache of the system */
const LOAD_TIMEOUT_MS = 5 * 60_000;
/** Don't start servers if less than this share of the RAM is available */
const MIN_FREE_MEMORY = 0.2;
/** Clients send about 10 KB. Don't store arbitrary amounts of data. */
const MAX_PARAMS_LENGTH = 100_000;

const INITIALIZE_ID = 'preload-initialize';
const LOADED_ID = 'preload-loaded';

/** Parses e.g. `leanprover-community/nng4=2,hhu-adam/robo=1` */
export function parsePoolSizes(value: string): Map<string, number> {
  const sizes = new Map<string, number>();
  for (const entry of value.split(',').map(e => e.trim()).filter(e => e)) {
    const match = /^([\w.-]+\/[\w.-]+)=(\d+)$/.exec(entry);
    if (!match) throw new Error(`Invalid entry in WARM_POOL: ${entry}`);
    sizes.set(`g/${match[1].toLowerCase()}`, Number(match[2]));
  }
  return sizes;
}

/**
 * The part of the `initialize` parameters which matters to Lean. In particular, it ignores the
 * workspace, which is the world the player has opened first. The relay itself processes
 * `difficulty` and `inventory`.
 */
export function clientKey(params: any): string {
  const { difficulty, inventory, ...options } = params?.initializationOptions ?? {};
  return JSON.stringify([params?.capabilities, params?.trace, options]);
}

/** The first level of a world without prerequisites, which new players open first */
export function firstLevelModule(gameDir: string): string | undefined {
  const dataDir = path.join(gameDir, '.lake', 'gamedata');
  const { worlds } = JSON.parse(fs.readFileSync(path.join(dataDir, 'game.json'), 'utf8'));
  const dependent = new Set((worlds?.edges ?? []).map((edge: string[]) => edge[1]));
  for (const world of Object.keys(worlds?.nodes ?? {})) {
    const file = path.join(dataDir, `level__${world}__1.json`);
    if (!dependent.has(world) && fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8')).module;
    }
  }
  return undefined;
}

/** A Lean server which has opened a document with the imports of `module` */
export class WarmServer {
  readonly key: string;
  /** the beginning of the documents which this server can open quickly */
  readonly header: string;
  readonly connection: IConnection;
  /** the answer to `initialize`, as soon as the server is ready for a player */
  initializeResult: any = undefined;
  /** `true` once the imports are loaded, `false` if this failed */
  readonly loaded: Promise<boolean>;
  isLoaded = false;
  exited = false;
  /** Messages for the player from the time when there was none */
  private backlog: any[] = [];
  private toPlayer?: (message: any) => void;

  constructor(
    process: ChildProcess,
    game: Game,
    readonly build: string,
    module: string,
    params: any,
  ) {
    this.key = clientKey(params);
    this.header = levelHeader(module);
    this.connection = connectToServer(process);
    const uri = documentUri(game);
    let hasErrors = false;

    this.loaded = new Promise(resolve => {
      const exit = () => { this.exited = true; resolve(false); };
      process.once('exit', exit);
      process.once('error', exit);
      setTimeout(() => resolve(false), LOAD_TIMEOUT_MS).unref();

      this.connection.reader.listen((message: any) => {
        if (message.id === INITIALIZE_ID && !message.method) {
          if (message.error) { resolve(false); return; }
          this.initializeResult = message.result;
          this.send({ method: 'initialized', params: {} });
          this.send({
            method: 'textDocument/didOpen',
            params: { textDocument: { uri, languageId: 'lean4', version: 0, text: this.header } }
          });
          this.send({ id: LOADED_ID, method: 'textDocument/waitForDiagnostics', params: { uri, version: 0 } });
        } else if (message.id === LOADED_ID && !message.method) {
          this.isLoaded = !message.error && !hasErrors;
          resolve(this.isLoaded);
        } else if (isAboutPreloading(message)) {
          if (message.method === 'textDocument/publishDiagnostics') {
            hasErrors = message.params.diagnostics.some((d: any) => d.severity === 1);
          }
        } else if (this.toPlayer) {
          this.toPlayer(message);
        } else {
          this.backlog.push(message);
        }
      });
    });
    this.send({ id: INITIALIZE_ID, method: 'initialize', params });
  }

  private send(message: object) {
    this.connection.writer.write({ jsonrpc: '2.0', ...message } as any);
  }

  /** From now on, the messages of the server are passed on */
  attach(toPlayer: (message: any) => void) {
    this.backlog.splice(0).forEach(toPlayer);
    this.toPlayer = toPlayer;
  }

  dispose() {
    this.connection.dispose();
  }
}

/** Whether the message is about version 0 of the document. The client starts with version 1. */
function isAboutPreloading(message: any): boolean {
  return message.params?.version === 0 || message.params?.textDocument?.version === 0;
}

export class WarmPool {
  private servers = new Map<string, WarmServer[]>();
  private params = new Map<string, any>();
  private retryAt = new Map<string, number>();
  private maintaining = false;
  private maintainAgain = false;

  constructor(
    private sizes: Map<string, number>,
    private launcher: LeanLauncher,
    /** `undefined` if the game is not available (yet) */
    private findGame: (tag: string) => Game | undefined,
    private spawn: (game: Game) => ChildProcess,
    private refillDelayMs = REFILL_DELAY_MS,
  ) { }

  start() {
    if (this.sizes.size === 0) return;
    setInterval(() => this.maintain(), MAINTAIN_MS).unref();
    this.maintain();
  }

  has(game: Game): boolean {
    return (this.sizes.get(game.tag) ?? 0) > 0;
  }

  /** How the servers in the pool have answered these `initialize` parameters, if there are any */
  initializeResult(game: Game, params: any): any {
    this.rememberClient(game, params);
    return this.ready(game, params)[0]?.initializeResult;
  }

  /** Remove a server from the pool which has loaded the imports of this document, if there is one */
  take(game: Game, params: any, text: string): WarmServer | undefined {
    const candidates = this.ready(game, params).filter(s => text.startsWith(s.header));
    const server = candidates.find(s => s.isLoaded) ?? candidates[0];
    if (server) this.remove(game, server);
    return server;
  }

  private ready(game: Game, params: any): WarmServer[] {
    this.dropUnusable(game);
    const key = clientKey(params);
    return (this.servers.get(game.tag) ?? []).filter(s => s.initializeResult !== undefined && s.key === key);
  }

  /** Returns `false` if it wasn't in the pool any more */
  private remove(game: Game, server: WarmServer): boolean {
    const servers = this.servers.get(game.tag) ?? [];
    const i = servers.indexOf(server);
    if (i >= 0) servers.splice(i, 1);
    return i >= 0;
  }

  /** Call this once the player's level is loaded. Before, a new server would only slow them down. */
  refillLater() {
    setTimeout(() => this.maintain(), this.refillDelayMs).unref();
  }

  /** Stop servers of previous builds or for other clients, and start new ones where they are missing */
  async maintain() {
    this.maintainAgain = true;
    if (this.maintaining) return;
    this.maintaining = true;
    while (this.maintainAgain) {
      this.maintainAgain = false;
      for (const tag of Array.from(this.sizes.keys())) {
        try {
          const game = this.findGame(tag);
          if (game) await this.fill(game);
        } catch (e) {
          console.error(`[${new Date()}] Could not fill the pool for ${tag}: ${e}`);
        }
      }
    }
    this.maintaining = false;
  }

  private async fill(game: Game) {
    this.dropUnusable(game);
    const servers = this.servers.get(game.tag) ?? [];
    this.servers.set(game.tag, servers);
    const missing = () => servers.length < (this.sizes.get(game.tag) ?? 0);
    if (!missing() || !this.clientParams(game)) return;
    const build = this.launcher.build(game);
    const id = `${game.tag} ${build}`;
    if ((this.retryAt.get(id) ?? 0) > Date.now()) return;
    const module = firstLevelModule(game.dir);
    if (!module) return;

    await this.launcher.prepare(game, module);
    // one after the other, to leave CPU time to the players
    while (missing() && os.freemem() / os.totalmem() > MIN_FREE_MEMORY) {
      if (this.launcher.build(game) !== build) {
        // The game has just been imported again. Start over, as the first level may be another one.
        this.maintainAgain = true;
        return;
      }
      const server = new WarmServer(this.spawn(game), game, build, module, this.clientParams(game));
      servers.push(server);
      if (!await server.loaded && this.remove(game, server)) {
        server.dispose();
        this.retryAt.set(id, Date.now() + RETRY_MS);
        console.error(`[${new Date()}] Preloading ${game.tag} failed. Is the game fully built?`);
        return;
      }
      this.dropUnusable(game);
    }
  }

  private dropUnusable(game: Game) {
    const servers = this.servers.get(game.tag);
    if (!servers?.length) return;
    const build = this.launcher.build(game);
    const key = clientKey(this.clientParams(game));
    for (const server of servers.slice()) {
      if (server.exited || server.build !== build || server.key !== key) {
        this.remove(game, server);
        server.dispose();
      }
    }
  }

  private clientFile(game: Game): string {
    return path.join(this.launcher.gameCacheDir(game), 'client.json');
  }

  /** The `initialize` parameters of the last client, also if this was before a restart */
  private clientParams(game: Game): any {
    if (!this.params.has(game.tag)) {
      let params: any = undefined;
      try {
        params = JSON.parse(fs.readFileSync(this.clientFile(game), 'utf8'));
      } catch {
        // There hasn't been a client yet. We get the parameters from the next one.
      }
      this.params.set(game.tag, params);
    }
    return this.params.get(game.tag);
  }

  private rememberClient(game: Game, params: any) {
    if (clientKey(this.clientParams(game)) === clientKey(params)) return;
    const text = JSON.stringify(params);
    if (text.length > MAX_PARAMS_LENGTH) return;
    this.params.set(game.tag, JSON.parse(text));
    fs.mkdirSync(path.dirname(this.clientFile(game)), { recursive: true });
    fs.writeFileSync(this.clientFile(game), text);
  }
}

/**
 * The connection to the Lean server of a player.
 *
 * Which level the player opens is only known after the client has got the answer to `initialize`. So
 * if there are servers in the pool, this is answered with their result, and the player gets a server
 * once they open the level: one from the pool if it has loaded this level, or else a new one.
 */
export function createPooledConnection(
  game: Game,
  pool: WarmPool,
  spawn: () => ChildProcess,
): IConnection {
  let server: IConnection | undefined;
  let initialize: any;
  /** The messages of the client which the server has not got yet. `undefined` if it gets them directly. */
  let queue: any[] | undefined = [];
  let forward: (message: any) => void = () => { };
  let levelLoaded = false;
  let isDisposed = false;
  const onClose: (() => void)[] = [];

  function toPlayer(message: any) {
    if (!levelLoaded && message.method === '$/lean/fileProgress' && message.params.processing.length === 0) {
      levelLoaded = true;
      pool.refillLater();
    }
    forward(message);
  }

  function setServer(connection: IConnection) {
    server = connection;
    onClose.forEach(callback => connection.onClose(callback));
  }

  function sendQueue() {
    const messages = queue ?? [];
    queue = undefined;
    messages.forEach(message => server!.writer.write(message));
  }

  /** @param isAnswered whether the client already has the answer to `initialize` */
  function startServer(isAnswered: boolean) {
    setServer(connectToServer(spawn()));
    server!.reader.listen((message: any) => {
      if (isAnswered && message.id === initialize.id && !message.method) {
        isAnswered = false;
        sendQueue();
      } else {
        toPlayer(message);
      }
    });
    server!.writer.write(initialize);
    if (!isAnswered) sendQueue();
  }

  function useWarmServer(warm: WarmServer, didOpen: any) {
    const { uri, version, text } = didOpen.params.textDocument;
    setServer(warm.connection);
    warm.attach(toPlayer);
    queue = queue!
      // The pool has already sent this
      .filter(message => message.method !== 'initialized')
      .map(message => message !== didOpen ? message : {
        jsonrpc: '2.0',
        method: 'textDocument/didChange',
        params: { textDocument: { uri, version }, contentChanges: [{ text }] },
      });
    sendQueue();
  }

  function log(text: string) {
    console.log(`[${new Date()}] ${game.tag}: ${text}`);
  }

  function write(message: any) {
    // The player has left. Don't start a server which nobody would stop.
    if (isDisposed) return;
    if (!queue) {
      server!.writer.write(message);
    } else if (!initialize) {
      if (message.method !== 'initialize') return;
      initialize = message;
      const result = attempt(() => pool.initializeResult(game, message.params));
      if (result === undefined) {
        log('no Lean server in the pool');
        startServer(false);
      } else {
        // A copy, as the relay modifies the message
        toPlayer({ jsonrpc: '2.0', id: message.id, result: JSON.parse(JSON.stringify(result)) });
      }
    } else {
      queue.push(message);
      if (server || message.method !== 'textDocument/didOpen') return;
      const { version, text } = message.params.textDocument;
      const warm = version > 0
        ? attempt(() => pool.take(game, initialize.params, text))
        : undefined;
      if (warm) {
        log(`using a Lean server from the pool (${warm.isLoaded ? 'loaded' : 'loading'})`);
        useWarmServer(warm, message);
      } else {
        log('no Lean server in the pool for this level');
        startServer(true);
      }
    }
  }

  return {
    // Only `forward` needs it
    reader: undefined as any,
    writer: { write: async (message: any) => write(message) } as any,
    forward: (to, map = message => message) => { forward = message => { to.writer.write(map(message)); }; },
    onClose: callback => {
      if (server) return server.onClose(callback);
      onClose.push(callback);
      return { dispose: () => { onClose.splice(onClose.indexOf(callback), 1); } };
    },
    dispose: () => {
      isDisposed = true;
      server?.dispose();
    },
  };
}

/** The pool is only an optimization, so its errors should not affect the player */
function attempt<T>(action: () => T): T | undefined {
  try {
    return action();
  } catch (e) {
    console.error(`[${new Date()}] Could not use the pool of Lean servers: ${e}`);
    return undefined;
  }
}
