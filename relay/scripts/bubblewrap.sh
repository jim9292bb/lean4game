#!/bin/bash

# Limit CPU time per process to 1h
ulimit -t 3600
# NB: The RSS limit (ulimit -m) is not supported by modern linux!

# Usage: bubblewrap.sh GAME_DIR CUSTOM_SERVER [BWRAP_OPTION...] [-- COMMAND...]
#
# GAME_DIR      : the game directory
# CUSTOM_SERVER : does the game use a custom Lean server? (`true` or `false`)
# BWRAP_OPTION  : additional bwrap options
# COMMAND       : run this in the game directory instead of the Lean server
#
# If `SKIP_LEAN_SRC_PATH` is `true`, then `LEAN_SRC_PATH` is left to COMMAND. This saves
# loading the Lake configuration of the game.

GAME_DIR="$1"
CUSTOM_SERVER="$2"
shift 2

BWRAP_OPTIONS=()
while [ "$#" -gt 0 ] && [ "$1" != "--" ]; do
  BWRAP_OPTIONS+=("$1")
  shift
done
[ "$#" -gt 0 ] && shift # the `--`

LEAN_ROOT="$(cd "$GAME_DIR" && lean --print-prefix)"
if [ "$SKIP_LEAN_SRC_PATH" != "true" ]; then
  LEAN_SRC_PATH=$(cd "$GAME_DIR" && lake env printenv LEAN_SRC_PATH)
  BWRAP_OPTIONS+=(--setenv LEAN_SRC_PATH "$LEAN_SRC_PATH")
fi

GAMESERVER_PATH="/game"
if [ "$#" -gt 0 ]; then
  GAMESERVER_CMD=("$@")
elif [ "$CUSTOM_SERVER" = "true" ]; then
  GAMESERVER_PATH="/game/.lake/packages/GameServer/server/.lake/build/bin/"
  GAMESERVER_CMD=(./gameserver --server /game)
else
  GAMESERVER_CMD=(lake serve --)
fi

exec bwrap\
  --ro-bind "$GAME_DIR" /game \
  --ro-bind "$LEAN_ROOT" /lean \
  --ro-bind /usr /usr \
  --ro-bind /etc/localtime /etc/localtime \
  --dev /dev \
  --tmpfs /tmp \
  --proc /proc \
  --symlink usr/lib /lib\
  --symlink usr/lib64 /lib64\
  --symlink usr/bin /bin\
  --symlink usr/sbin /sbin\
  --clearenv \
  --setenv PATH "/bin:/usr/bin:/lean/bin" \
  --unshare-user \
  --unshare-pid  \
  --unshare-net  \
  --unshare-uts  \
  --unshare-cgroup \
  --die-with-parent \
  --chdir "$GAMESERVER_PATH" \
  "${BWRAP_OPTIONS[@]}" \
  "${GAMESERVER_CMD[@]}"
