import fs from 'fs';
import path from 'path';

/** The folder with the information about the game which Lean has created when it was built */
function dataDir(gameDir: string): string {
  return path.join(gameDir, '.lake', 'gamedata');
}

function readGame(gameDir: string): any {
  return JSON.parse(fs.readFileSync(path.join(dataDir(gameDir), 'game.json'), 'utf8'));
}

/**
 * The `initialize` parameters for the Lean server of a game. The game server expects the name of the
 * game in the field `rootUri`, and Lean itself doesn't use this field.
 */
export function withGameName(gameDir: string, params: any): any {
  return { ...params, rootUri: readGame(gameDir).name };
}

/** The first level of a world without prerequisites, which new players open first */
export function firstLevelModule(gameDir: string): string | undefined {
  const { worlds } = readGame(gameDir);
  const dependent = new Set((worlds?.edges ?? []).map((edge: string[]) => edge[1]));
  for (const world of Object.keys(worlds?.nodes ?? {})) {
    const file = path.join(dataDir(gameDir), `level__${world}__1.json`);
    if (!dependent.has(world) && fs.existsSync(file)) {
      return JSON.parse(fs.readFileSync(file, 'utf8')).module;
    }
  }
  return undefined;
}

/** The modules of all levels */
export function levelModules(gameDir: string): string[] {
  const modules = fs.readdirSync(dataDir(gameDir))
    .filter(file => /^level__.*\.json$/.test(file))
    .map(file => JSON.parse(fs.readFileSync(path.join(dataDir(gameDir), file), 'utf8')).module);
  return Array.from(new Set<string>(modules));
}
