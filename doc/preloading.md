# Preloading of Lean servers

Every player gets their own Lean server. Before a player sees the first level of a game which uses
Mathlib, Lake has to load the configuration of the game, find the imported modules, and Lean has to
load them. In production mode on Linux, the relay does this in advance.

It doesn't change what Lean processes: a server gets the same document, arguments and environment as
one which is started by `lake serve`. During development, and for games with Lean v4.7.0 or older,
nothing is preloaded.

## Starting Lean without Lake

What Lake tells about a game only changes if the game is built again. The relay asks Lake once and
stores the answers in the folder `cache/` next to `games/`:

* how `lake serve` starts Lean, i.e. the arguments (for example `moreServerArgs` in the lakefile) and
  the environment
* the answer of `lake setup-file` for each level. For the games in the pool (see below), the relay
  asks for all levels when it starts, or when the game has been built again. This runs in the background
  with a low priority and takes about 3 s per level with Mathlib. For other games, the answer is added
  some seconds after somebody has opened the level for the first time.

This works for all games without any configuration. When a game is imported or built again, the relay
notices this and asks Lake again. You can delete `cache/` at any time.

As players can run arbitrary code in Lean, they can read the answers for their game but not
modify them. The relay gets them from a separate Lean server which never sees any input of a player.
(Without a container, i.e. with `NO_BWRAP=true`, nothing is protected from the players.)

The relevant files are `relay/src/leanLauncher.ts` and the scripts in `relay/scripts/sandbox/`.
Set `ALWAYS_USE_LAKE=true` to disable this.

## Pool of Lean servers

For the games in the environment variable `WARM_POOL`, the relay also keeps Lean servers running which
have already loaded the imports of the first level. A player who opens this level gets one of them, and
the relay starts the next one. For example, use

```shell
WARM_POOL=zrtmrh/linearalgebragame=2,leanprover-community/nng4=1 npm run production
```

* If more players arrive at the same time than there are servers in the pool, the others get a new
  server as usual.
* A server in the pool needs about 0.5 GB of RAM for a game with Mathlib. The relay doesn't add servers
  if less than 20 % of the RAM is available.
* The pool is only used for the first level. Other levels have other imports, so for them, the relay
  starts a new server without Lake.
* With `=0`, no servers are kept ready, but the levels are still prepared. This needs no additional RAM.

The relevant file is `relay/src/warmPool.ts`.

### Updating the default client

The answer of a Lean server to its first message `initialize` depends on the capabilities of the
client. The pool starts servers with the parameters in `relay/defaultClient.json`. If a client sends
other ones, for example because `lean4monaco` has been updated, its player gets a new server as usual,
and the pool uses these parameters from then on. The relay logs

```
The pool uses the parameters of a new client, see .../client.json
```

In this case, replace `relay/defaultClient.json` with that file, so that the first player after an
installation doesn't have to wait. The fields `rootPath`, `rootUri` and `workspaceFolders` can be
removed.
