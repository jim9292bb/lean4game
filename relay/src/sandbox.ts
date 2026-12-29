import * as cp from 'child_process';
import path from 'path';
import { fileURLToPath } from 'url';
import type { IConnection } from 'vscode-ws-jsonrpc/server';
import * as jsonrpcserver from 'vscode-ws-jsonrpc/server';

const isDevelopment = process.env.NODE_ENV === 'development';
/** Whether Lean runs inside a bubblewrap container */
export const usesBwrap = !isDevelopment && process.env.NO_BWRAP != "true";

const scriptsDir = path.join(fileURLToPath(new URL('.', import.meta.url)), '..', '..', 'scripts');

export interface Game {
  /** lower case, e.g. `g/leanprover-community/nng4` */
  tag: string
  dir: string
  /** additional options for bubblewrap which are specific to this game */
  bwrapOptions: string[]
}

/** The game's Lean server as started by Lake. This has to load the Lake configuration first. */
export function spawnLakeServe(game: Game): cp.ChildProcess {
  if (!usesBwrap) {
    return cp.spawn("lake", ["serve", "--"], { cwd: game.dir });
  }
  return cp.spawn(path.join(scriptsDir, 'bubblewrap.sh'), [game.dir, "false", ...game.bwrapOptions]);
}

/** Games for Lean versions ≤ v4.7.0 have their own Lean server */
export function spawnCustomServer(game: Game, binary: string): cp.ChildProcess {
  if (!usesBwrap) {
    // Note: `cwd` is important to be the `bin` directory as `Watchdog` calls `./gameserver` again
    return cp.spawn("./" + path.basename(binary), ["--server", game.dir], { cwd: path.dirname(binary) });
  }
  return cp.spawn(path.join(scriptsDir, 'bubblewrap.sh'), [game.dir, "true", ...game.bwrapOptions]);
}

/** Where the commands of `spawnCommand` find the folder `scripts/sandbox` */
export const sandboxScripts = usesBwrap ? '/lean4game/bin' : path.join(scriptsDir, 'sandbox');

interface CommandOptions {
  /** `LEAN_SRC_PATH` is not needed or set by the command itself */
  skipLeanSrcPath?: boolean
  /** a folder which the command can read, but not modify, as `readOnlyDir(folder)` */
  readOnlyDir?: string
  /** let the command write to the pipe `stdio[3]` */
  pipe3?: boolean
}

/** Where a command finds the `readOnlyDir` it has been started with */
export function readOnlyDir(dir: string): string {
  return usesBwrap ? '/lean4game/data' : dir;
}

/** Run a command in the folder of the game, in the same container as the Lean server */
export function spawnCommand(game: Game, command: string[], options: CommandOptions = {}): cp.ChildProcess {
  const stdio: cp.StdioOptions = options.pipe3 ? ['pipe', 'pipe', 'pipe', 'pipe'] : 'pipe';
  if (!usesBwrap) {
    return cp.spawn(command[0], command.slice(1), { cwd: game.dir, stdio });
  }
  const binds = ['--ro-bind', path.join(scriptsDir, 'sandbox'), sandboxScripts];
  if (options.readOnlyDir) {
    binds.push('--ro-bind', options.readOnlyDir, readOnlyDir(options.readOnlyDir));
  }
  return cp.spawn(
    path.join(scriptsDir, 'bubblewrap.sh'),
    [game.dir, "false", ...game.bwrapOptions, ...binds, '--', ...command],
    { stdio, env: { ...process.env, SKIP_LEAN_SRC_PATH: options.skipLeanSrcPath ? "true" : "false" } }
  );
}

/** The connection to a Lean server. Disposing it stops the server. */
export function connectToServer(process: cp.ChildProcess): IConnection {
  const connection = jsonrpcserver.createProcessStreamConnection(process as any);
  const { writer } = connection;
  const write = writer.write.bind(writer);
  // Messages may still be on their way when the server stops, e.g. because the player has left. An
  // unhandled error would stop the relay. Whoever needs to know about it uses `onClose`.
  writer.write = message => write(message).catch(() => { });
  return connection;
}
