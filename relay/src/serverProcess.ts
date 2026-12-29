import { ChildProcess } from 'child_process';
import { IncomingMessage } from 'http';
import * as jsonrpcserver from 'vscode-ws-jsonrpc/server';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { withGameName } from './gameData.js';
import { LeanLauncher, documentUri, levelHeader } from './leanLauncher.js';
import { Game, connectToServer, spawnCustomServer, spawnLakeServe } from './sandbox.js';
import { WarmPool, createPooledConnection, parsePoolSizes } from './warmPool.js';

type Tag = { owner: string; repo: string; };
export type GameSession = {
  connection: jsonrpcserver.IConnection,
  /** as requested by the player, e.g. `leanprover-community/NNG4` */
  name: string,
  game: Game,
  usesCustomLeanServer: boolean
}
const environment = process.env.NODE_ENV;
const isDevelopment = environment === 'development';

/**
 * The number of Lean servers to keep ready for each game, with the imports of the first level
 * already loaded. Each of them takes about 0.5 GB of RAM, plus the size of the imported files (4 GB
 * for Mathlib) which is shared by all servers of the same game.
 *
 * Overwritten by the environment variable `WARM_POOL`.
 */
const DEFAULT_POOL = "zrtmrh/linearalgebragame=2"

/** see `doc/preloading.md` on how to update it */
const DEFAULT_CLIENT = path.join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'defaultClient.json')

export class GameManager {
  urlRegEx: RegExp
  dir: string
  launcher: LeanLauncher
  pool: WarmPool

  constructor(directory: string) {
    this.urlRegEx = /^\/websocket\/g\/([\w.-]+)\/([\w.-]+)$/;
    this.dir = directory
    // During development, games may be modified at any time. Outside of Linux, there is no `/proc`.
    const enabled = !isDevelopment && process.platform === 'linux'
    this.launcher = new LeanLauncher(
      path.join(directory, '..', '..', '..', 'cache'),
      enabled && process.env.ALWAYS_USE_LAKE != "true"
    )
    this.pool = new WarmPool(
      parsePoolSizes(enabled ? process.env.WARM_POOL ?? DEFAULT_POOL : ""),
      this.launcher,
      tag => {
        const [, owner, repo] = tag.split('/')
        const available = fs.existsSync(path.join(this.dir, '..', '..', '..', 'games', owner, repo, '.lake', 'gamedata', 'game.json'))
        return available && !this.getCustomLeanServer(owner, repo) ? this.getGame(owner, repo) : undefined
      },
      game => this.createGameProcess(game),
      JSON.parse(fs.readFileSync(DEFAULT_CLIENT, 'utf8')),
    )
    this.pool.start()
  }

  startGame(req: IncomingMessage, ip: string): GameSession | undefined {
    const reRes = this.urlRegEx.exec(req.url);

    if (!reRes) { console.error(`Connection refused because of invalid URL: ${req.url}`); return; }
    const [, owner, repo] = reRes;
    const game = this.getGame(owner, repo)
    if (!game) return;

    const name = `${owner}/${repo}`
    console.log(`[${new Date()}] Socket opened by ${ip} on ${name}`);
    // TODO (Matvey): extract further information from `req`, for example browser language.

    const customLeanServer = this.getCustomLeanServer(owner, repo)
    if (customLeanServer) {
      const process = this.watchProcess(spawnCustomServer(game, customLeanServer))
      return { connection: connectToServer(process), name, game, usesCustomLeanServer: true }
    }
    const connection = this.pool.has(game)
      ? createPooledConnection(game, this.pool, () => this.createGameProcess(game))
      : connectToServer(this.createGameProcess(game))
    return { connection, name, game, usesCustomLeanServer: false }
  }

  getGame(owner: string, repo: string): Game | undefined {
    const dir = this.getGameDir(owner, repo);
    if (!dir) return undefined;
    // TestGame doesn't have its own copy of the server and needs lean4game as a local dependency
    const bwrapOptions = owner == "test"
      ? ["--bind", path.join(this.dir, '..', '..', '..', 'server'), "/server"]
      : []
    return { tag: this.getTagString({ owner, repo }), dir, bwrapOptions }
  }

  getCustomLeanServer(owner, repo) : string | null {
    let gameDir = this.getGameDir(owner, repo);
    let binary = path.join(gameDir, ".lake", "packages", "GameServer", "server", ".lake", "build", "bin", "gameserver");
    if (fs.existsSync(binary)) {
      return binary
    } else {
      return null
    }
  }

  createGameProcess(game: Game): ChildProcess {
    return this.watchProcess(this.launcher.start(game) ?? spawnLakeServe(game))
  }

  private watchProcess(serverProcess: ChildProcess): ChildProcess {
    serverProcess.on('error', error => console.error(`[${new Date()}] Launching Lean Server failed: ${error}`));
    if (serverProcess.stderr !== null) {
      serverProcess.stderr.on('data', data => console.error(`[${new Date()}] Lean Server: ${data}`)
      );
    }
    return serverProcess;
  }

  messageTranslation(
    socketConnection: jsonrpcserver.IConnection,
    serverConnection: jsonrpcserver.IConnection,
    game: Game,
    usesCustomLeanServer: boolean
  ) {
    const gameDir = game.dir

    let shift = (line: number, offset: number) => Math.max(0, line + offset)

    let shiftLines = (p : any, offset : number) => {
      if (p.hasOwnProperty("line")) {
        p.line = shift(p.line, offset)
      }
      if (p.hasOwnProperty("lineRange")) {
        p.lineRange.start = shift(p.lineRange.start, offset)
        p.lineRange.end = shift(p.lineRange.end, offset)
      }
      for (let key in p) {
        if (typeof p[key] === 'object' && p[key] !== null) {
          p[key] = shiftLines(p[key], offset);
        }
      }
      return p;
    }

    function replaceUri(obj: object, val: string) {
      for (const key in obj) {
        if (key === 'uri') {
          obj[key] = val;
        } else if (typeof obj[key] === 'object' && obj[key] !== null) {
          replaceUri(obj[key], val);
        }
      }
      return obj
    }


    // These values will be set by the initialize message
    let difficulty: number
    let inventory: string[]
    let worldId: string
    let levelId: string

    let semanticTokenRequestIds = new Set<number>()

    const PROOF_START_LINE = 2

    const gameDataPath = path.join(gameDir, '.lake', 'gamedata', `game.json`)
    const gameData = JSON.parse(fs.readFileSync(gameDataPath, 'utf8'))

    /** Sending messages from the client to the server */
    socketConnection.forward(serverConnection, (message: any) => {
      if (message?.error) {
        console.error(`[${new Date()}] CLIENT->SERVER error payload: ${JSON.stringify(message.error)}`)
      }

      // backwards compatibility for versions ≤ v4.7.0
      if (usesCustomLeanServer) {
        if (isDevelopment) { console.log(`CLIENT: ${JSON.stringify(message)}`); }
        return message
      }

      if (message.method === "initialize") {
        difficulty = message.params.initializationOptions.difficulty
        inventory = message.params.initializationOptions.inventory
        message.params = withGameName(gameDir, message.params)
      }

      if (message.method === "textDocument/semanticTokens/full") {
        semanticTokenRequestIds.add(message.id)
      }

      if (message.method === "textDocument/didOpen") {
        console.info(`[${new Date()}] didOpen: ${message.params?.textDocument?.uri}`)
        // Parse the URI to get world and level
        const uri = new URL(message.params.textDocument.uri)
        const pathParts = path.parse(uri.pathname)
        worldId = path.basename(pathParts.dir)
        levelId = pathParts.name

        replaceUri(message, documentUri(game))

        // Read level data from JSON file
        const levelDataPath = path.join(gameDir, '.lake', 'gamedata', `level__${worldId}__${levelId}.json`)
        if (!fs.existsSync(levelDataPath)) {
          console.error(`[${new Date()}] Missing level data: ${levelDataPath}`)
        }
        const levelData = JSON.parse(fs.readFileSync(levelDataPath, 'utf8'))

        if (difficulty === undefined || inventory === undefined) {
          console.error("Did not receive difficulty/inventory from client!")
          difficulty = 1
          inventory = []
        }

        let content = message.params.textDocument.text;
        message.params.textDocument.text =
          `${levelHeader(levelData.module)}Runner ` +
          `${JSON.stringify(gameData.name)} ${JSON.stringify(worldId)} ${levelId} ` +
          `(difficulty := ${difficulty}) ` +
          `(inventory := [${inventory.map(s => JSON.stringify(s)).join(',')}]) ` +
          `:= by\n${content}\n`

        this.launcher.prepareLater(game, levelData.module)
      } else {
        replaceUri(message, documentUri(game))
      }

      shiftLines(message, +PROOF_START_LINE)

      // Print the message as the server will receive it
      if (isDevelopment) { console.log(`CLIENT: ${JSON.stringify(message)}`); }

      return message
    });


    /** Sending messages from the server to the client */
    serverConnection.forward(socketConnection, message => {
      if ((message as any)?.error) {
        console.error(`[${new Date()}] SERVER->CLIENT error payload: ${JSON.stringify((message as any).error)}`)
      }

      // Print the message as the server sends it
      if (isDevelopment) { console.log(`SERVER: ${JSON.stringify(message)}`); }

      // backwards compatibility for versions ≤ v4.7.0
      if (usesCustomLeanServer) return message

      shiftLines(message, -PROOF_START_LINE);
      replaceUri(message, `file:///${worldId}/${levelId}.lean`) // as defined in `level.tsx`

      // Disable range semantic tokens because they are difficult to shift
      if ((message as any)?.result?.capabilities?.semanticTokensProvider?.range) {
        (message as any).result.capabilities.semanticTokensProvider.range = false
      }

      // Shift semantic tokens (https://microsoft.github.io/language-server-protocol/specifications/lsp/3.17/specification/#textDocument_semanticTokens)
      if (semanticTokenRequestIds.delete((message as any)?.id)) {
        const data : number[] = (message as any).result.data
        let i = 0
        let newData = []
        let line = 0
        // Search for semantic tokens at or after PROOF_START_LINE
        while (i < data.length) {
          line += data[i] // line info is a delta
          if (line >= PROOF_START_LINE) {
            // Relevant tokens start here. Copy them.
            newData = data.slice(i);
            // Adjust the first line number to be relative to the proof
            newData[0] = line - PROOF_START_LINE;
            break;
          }
          i += 5 // Line info is on every fifth entry
        }
        (message as any).result.data = newData
      }

      return message
    });
  }

  getGameDir(owner: string, repo: string) {
    owner = owner.toLowerCase();
    if (owner == 'local' && !isDevelopment) {
      console.error(`[${new Date()}] No local games in production mode.`);
      return "";
    }

    let game_dir: string
    if(owner == 'local') {
      game_dir = path.join(this.dir, '..', '..', '..', '..', repo)
    } else if (owner == 'test') {
      game_dir = path.join(this.dir, '..', '..', '..', 'cypress', repo)
      console.debug(game_dir)
    } else {
      const gamesPath = path.join(this.dir, '..', '..', '..', 'games');
      if (!fs.existsSync(gamesPath)) {
        console.error(`[${new Date()}] Did not find the following folder: ${gamesPath}`);
        console.error(`[${new Date()}] Did you already import any games?`);
        return "";
      }
      game_dir = path.join(gamesPath, `${owner}`, `${repo.toLowerCase()}`);
    }

    if (!fs.existsSync(game_dir)) {
      console.error(`[${new Date()}] Game '${game_dir}' does not exist!`);
      return "";
    }

    let game_json: string = path.join(game_dir, ".lake", "gamedata", "game.json")

    if (!fs.existsSync(game_json)) {
      console.error(`[${new Date()}] game.json file does not exist for ${owner}/${repo}!`);
      return "";
    }

    return game_dir;
  }

  getTagString(tag: Tag) {
    return `g/${tag.owner.toLowerCase()}/${tag.repo.toLowerCase()}`;
  }
}
