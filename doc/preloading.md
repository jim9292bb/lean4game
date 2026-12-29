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
* the answer of `lake setup-file` for each level. This is added some seconds after somebody has opened
  the level for the first time.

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

* The first player after the very first start of the relay still has to wait, because the relay learns
  from them how the client initializes a Lean server.
* If more players arrive at the same time than there are servers in the pool, the others get a new
  server as usual.
* A server in the pool needs about 0.5 GB of RAM for a game with Mathlib. The relay doesn't add servers
  if less than 20 % of the RAM is available.
* The pool is only used for the first level. Other levels have other imports, so for them, the relay
  starts a new server without Lake.

The relevant file is `relay/src/warmPool.ts`.
