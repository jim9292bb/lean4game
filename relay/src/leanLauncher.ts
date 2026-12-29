import { ChildProcess } from 'child_process';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
import { levelModules } from './gameData.js';
import { Game, connectToServer, readOnlyDir, sandboxScripts, spawnCommand, usesBwrap } from './sandbox.js';

/*
Starts the Lean server of a game without Lake.

Lake is involved twice until a player sees a level: `lake serve` loads the configuration of the
game to start `lean --server`, and Lean calls `lake setup-file` to find the imported modules. With
Mathlib, this takes longer than loading the modules. The result only depends on the built game, so
we ask Lake once and remember the answers in `cache/`:

- how `lake serve` starts Lean, i.e. the arguments and the environment
- the answer of `lake setup-file` for each level, once the level has been played. For the games in the
  pool (see `warmPool.ts`), this is done for all levels in advance.

As long as something is missing, Lake is used as usual. So is it by games which use a custom Lean
server, and during development, where the game may change at any time.
*/

/** Increase this if the format of the files in `cache/` changes */
const CACHE_VERSION = 1;
/** Asking Lake can be slow if the game isn't in the disk cache of the system */
const TIMEOUT_MS = 5 * 60_000;
/** Don't bother Lake again for this long if it failed, unless the game is built again */
const RETRY_MS = 10 * 60_000;
/** Give the player who has just opened a level priority */
const DELAY_MS = 10_000;
/** The answers of `lake setup-file` have about 2.5 MB with Mathlib */
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** These files change if the game or its dependencies are built again */
const BUILD_FILES = [
  'lean-toolchain', 'lake-manifest.json', 'lakefile.lean', 'lakefile.toml',
  path.join('.lake', 'gamedata', 'game.json'),
];

/** How `lake serve` starts Lean */
interface LeanCommand {
  command: string[]
  /** the variables which Lake adds to the environment */
  set: { [name: string]: string }
  /** the variables which Lake removes from the environment */
  unset: string[]
}

/** The first lines of the document which the Lean server sees */
export function levelHeader(module: string): string {
  return `import ${module} import GameServer.Runner \n`;
}

/** The document of the player as the Lean server sees it. All levels use the same one. */
export function documentUri(game: Game): string {
  return `file://${game.dir}/Game/Metadata.lean`;
}

/** Parses the output of `capture_server.sh` */
export function parseCapture(output: string): LeanCommand {
  const parts: string[][] = [[]];
  for (const entry of output.split('\0')) {
    if (entry === '') parts.push([]);
    else parts[parts.length - 1].push(entry);
  }
  const [command, leanEnv, ownEnv] = parts;
  const toMap = (env: string[] = []) => new Map(env.map((entry): [string, string] => {
    const i = entry.indexOf('=');
    return [entry.slice(0, i), entry.slice(i + 1)];
  }));
  const before = toMap(ownEnv);
  const after = toMap(leanEnv);
  // set by bash itself
  for (const name of ['_', 'SHLVL', 'PWD', 'OLDPWD']) { before.delete(name); after.delete(name); }

  if (!command.includes('--server') || !after.get('LAKE')) {
    throw new Error('Could not find out how Lake starts the Lean server');
  }
  if (after.has('LAKE_INVALID_CONFIG')) {
    throw new Error('Lake could not load the configuration of the game');
  }
  const set: LeanCommand['set'] = { LAKE: after.get('LAKE')! };
  after.forEach((value, name) => {
    // `LEAN_SRC_PATH` was only there because we didn't use `skipLeanSrcPath`
    if (before.get(name) !== value || name === 'LEAN_SRC_PATH') set[name] = value;
  });
  return { command, set, unset: Array.from(before.keys()).filter(name => !after.has(name)) };
}

export class LeanLauncher {
  /** What we know about each game, for its current build */
  private commands = new Map<string, { build: string, lean: LeanCommand }>();
  private retryAt = new Map<string, number>();
  /** The calls of `prepareAll`, for each build of a game */
  private preparingAll = new Map<string, Promise<void>>();
  /** Lake is only asked one question at a time */
  private jobs: Promise<void> = Promise.resolve();

  constructor(
    private cacheDir: string,
    private enabled: boolean,
    private delayMs = DELAY_MS,
  ) { }

  /** Changes whenever the game is imported or built again */
  build(game: Game): string {
    const files = BUILD_FILES.map(file => {
      const stat = fs.statSync(path.join(game.dir, file), { throwIfNoEntry: false });
      return stat ? [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs] : null;
    });
    return createHash('sha256')
      .update(JSON.stringify([CACHE_VERSION, usesBwrap, game.dir, files]))
      .digest('hex').slice(0, 16);
  }

  /** All files about this game, for any build */
  gameCacheDir(game: Game): string {
    // One path segment, as `..` is a valid name of an owner for `urlRegEx`
    return path.join(this.cacheDir, encodeURIComponent(game.tag));
  }

  private buildDir(game: Game, build = this.build(game)): string {
    return path.join(this.gameCacheDir(game), build);
  }

  private setupDir(game: Game): string {
    return path.join(this.buildDir(game), 'setup');
  }

  /** Exists if the answer of `lake setup-file` for this module is in the cache */
  private moduleMarker(game: Game, module: string): string {
    return path.join(this.buildDir(game), `module-${encodeURIComponent(module)}`);
  }

  private leanCommand(game: Game): LeanCommand | undefined {
    if (!this.enabled) return undefined;
    const build = this.build(game);
    const known = this.commands.get(game.tag);
    if (known?.build === build) return known.lean;

    const file = path.join(this.buildDir(game, build), 'server.json');
    const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    if (!isJson(text)) return undefined;
    const lean: LeanCommand = JSON.parse(text);
    // Without the container, the toolchain has the path it was found at back then
    if (!usesBwrap && !(fs.existsSync(lean.command[0]) && fs.existsSync(lean.set.LAKE))) return undefined;
    this.commands.set(game.tag, { build, lean });
    return lean;
  }

  private spawn(game: Game, lean: LeanCommand, record: boolean): ChildProcess {
    const setupDir = this.setupDir(game);
    fs.mkdirSync(setupDir, { recursive: true });
    const env = {
      ...lean.set,
      LAKE: path.posix.join(sandboxScripts, 'lake'),
      LEAN4GAME_LAKE: lean.set.LAKE,
      LEAN4GAME_SETUP: readOnlyDir(setupDir),
      ...(record ? { LEAN4GAME_RECORD: '1' } : {}),
    };
    return spawnCommand(game, [
      // Players have priority
      ...(record ? ['nice', '-n', '10'] : []),
      'env',
      ...lean.unset.reduce((args: string[], name) => [...args, '-u', name], []),
      ...Object.keys(env).map(name => `${name}=${env[name]}`),
      ...lean.command,
    ], { skipLeanSrcPath: true, readOnlyDir: setupDir, pipe3: record });
  }

  /** Start the Lean server without Lake. Returns `undefined` if we have to use Lake. */
  start(game: Game): ChildProcess | undefined {
    try {
      const lean = this.leanCommand(game);
      return lean && this.spawn(game, lean, false);
    } catch (e) {
      console.error(`[${new Date()}] Using Lake to start ${game.tag}: ${e}`);
      return undefined;
    }
  }

  /** Whether opening a level which is in `module` works without Lake */
  isPrepared(game: Game, module: string): boolean {
    return this.leanCommand(game) !== undefined && fs.existsSync(this.moduleMarker(game, module));
  }

  /** Ask Lake everything we need to open the level in `module` without it. Never rejects. */
  prepare(game: Game, module: string): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    this.jobs = this.jobs.then(async () => {
      let id = '';
      try {
        id = [game.tag, this.build(game), module].join(' ');
        if ((this.retryAt.get(id) ?? 0) > Date.now() || this.isPrepared(game, module)) return;
        await this.prepareNow(game, module);
        this.retryAt.delete(id);
      } catch (e) {
        this.retryAt.set(id, Date.now() + RETRY_MS);
        console.error(`[${new Date()}] Could not prepare ${game.tag} ${module}: ${e}`);
      }
    });
    return this.jobs;
  }

  /** Same as `prepare`, but once the player has got the level */
  prepareLater(game: Game, module: string) {
    if (!this.enabled) return;
    setTimeout(() => this.prepare(game, module), this.delayMs).unref();
  }

  /** Prepare all levels. This is only done once for each build of the game. */
  prepareAll(game: Game): Promise<void> {
    if (!this.enabled) return Promise.resolve();
    const build = this.build(game);
    const id = `${game.tag} ${build}`;
    if (!this.preparingAll.has(id)) this.preparingAll.set(id, this.prepareLevels(game, build));
    return this.preparingAll.get(id)!;
  }

  private async prepareLevels(game: Game, build: string) {
    for (const module of levelModules(game.dir)) {
      if (this.build(game) !== build) return;
      // Wait for each of them, so that the level of a player doesn't have to queue behind all others
      if (!this.isPrepared(game, module)) await this.prepare(game, module);
    }
  }

  private async prepareNow(game: Game, module: string) {
    const started = Date.now();
    const build = this.build(game);
    /** The game must not have been imported again since we started to ask Lake */
    const write = (file: string, content: string) => {
      if (this.build(game) !== build) throw new Error('The game has changed meanwhile');
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(`${file}.tmp`, content);
      fs.renameSync(`${file}.tmp`, file);
    };

    // Forget previous builds. Running servers fall back to Lake.
    const gameCacheDir = this.gameCacheDir(game);
    if (fs.existsSync(gameCacheDir)) {
      for (const entry of fs.readdirSync(gameCacheDir, { withFileTypes: true })) {
        if (entry.isDirectory() && entry.name !== build) {
          fs.rmSync(path.join(gameCacheDir, entry.name), { recursive: true, force: true });
        }
      }
    }

    if (!this.leanCommand(game)) {
      const lean = parseCapture(await this.capture(game));
      write(path.join(this.buildDir(game, build), 'server.json'), JSON.stringify(lean));
    }
    const [key, answer] = await this.record(game, module);
    write(path.join(this.setupDir(game), key), answer + '\n');
    write(this.moduleMarker(game, module), key);
    console.log(`[${new Date()}] Prepared ${game.tag} ${module} in ${Date.now() - started} ms`);
  }

  private capture(game: Game): Promise<string> {
    const process = spawnCommand(game, ['nice', '-n', '10', 'bash', path.posix.join(sandboxScripts, 'capture_server.sh')]);
    return withProcess(process, 'lake serve', (resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      process.stdout!.on('data', (data: Buffer) => {
        chunks.push(data);
        if ((size += data.length) > MAX_OUTPUT_BYTES) reject(new Error('Too much output'));
      });
      process.once('close', code => {
        if (code === 0) resolve(Buffer.concat(chunks).toString());
        else reject(new Error(`exited with code ${code}`));
      });
    });
  }

  /**
   * Let Lean open the level without any input of a player, and note what it asks Lake for.
   * Returns the name `scripts/sandbox/lake` uses for the question, and Lake's answer.
   */
  private record(game: Game, module: string): Promise<[string, string]> {
    const process = this.spawn(game, this.leanCommand(game)!, true);
    return withProcess(process, 'lake setup-file', (resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      process.stdio[3]!.on('data', (data: Buffer) => {
        chunks.push(data);
        if ((size += data.length) > MAX_OUTPUT_BYTES) reject(new Error('Too much output'));
        // Two lines, see `scripts/sandbox/lake`
        if (data[data.length - 1] !== 0x0a) return;
        const lines = Buffer.concat(chunks).toString().split('\n');
        if (lines.length < 3) return;
        const [key, answer] = lines;
        if (/^[0-9a-f]{64}$/.test(key) && isJson(answer)) resolve([key, answer]);
        else reject(new Error('Unexpected output'));
      });
      process.once('exit', code => reject(new Error(`Lean exited with code ${code}`)));

      const connection = connectToServer(process);
      const send = (message: object) => connection.writer.write({ jsonrpc: '2.0', ...message } as any);
      connection.reader.listen((message: any) => {
        if (message.id === 0) {
          send({ method: 'initialized', params: {} });
          send({
            method: 'textDocument/didOpen', params: {
              textDocument: { uri: documentUri(game), languageId: 'lean4', version: 0, text: levelHeader(module) },
              dependencyBuildMode: 'never',
            }
          });
        } else if (message.method === 'textDocument/publishDiagnostics') {
          const error = message.params.diagnostics.find((d: any) => d.severity === 1);
          if (error) reject(new Error(error.message));
        } else if (message.method === '$/lean/fileProgress' && message.params.processing.length === 0) {
          // The answer has been written before, but we may not have read all of it yet
          setTimeout(() => reject(new Error('Lean did not use the answer of Lake')), 5000).unref();
        }
      });
      send({ id: 0, method: 'initialize', params: { processId: null, rootUri: null, capabilities: {} } });
    });
  }
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** Kills the process once the promise is settled, or after `TIMEOUT_MS` */
function withProcess<T>(
  process: ChildProcess,
  name: string,
  executor: (resolve: (value: T) => void, reject: (reason: Error) => void) => void,
): Promise<T> {
  let timer: NodeJS.Timeout;
  let stderr = '';
  process.stderr?.on('data', data => { stderr = (stderr + data).slice(-2000); });
  return new Promise<T>((resolve, reject) => {
    timer = setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS);
    process.once('error', reject);
    executor(resolve, reject);
  }).catch(e => {
    throw new Error(`${name}: ${e.message}${stderr ? `\n${stderr}` : ''}`);
  }).finally(() => {
    clearTimeout(timer);
    process.kill();
  });
}
