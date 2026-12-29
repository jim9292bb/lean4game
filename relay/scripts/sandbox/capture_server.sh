#!/bin/bash

# Prints how `lake serve` starts the Lean server, see `relay/src/leanLauncher.ts`: Lean's command
# line, its environment and the environment of this script. The entries are terminated by NUL, and
# an empty entry separates the three parts.
#
# Looking at the running process is independent of what the Lake version of the game does.

# A pipe which is never closed, as `lake serve` stops at the end of its input
exec 3<> <(:)
lake serve -- <&3 3>&- > /dev/null &
lake=$!

while kill -0 "$lake" 2> /dev/null; do
  for status in $(grep -lsx "PPid:[[:space:]]$lake" /proc/[0-9]*/status); do
    proc=${status%/status}
    # Before it executes Lean, the child is a copy of Lake
    if tr '\0' '\n' < "$proc/cmdline" | grep -qx -- --server; then
      cat "$proc/cmdline"
      printf '\0'
      cat "$proc/environ"
      printf '\0'
      cat "/proc/$$/environ"
      kill "${proc#/proc/}" "$lake"
      exit 0
    fi
  done
  sleep 0.05
done
exit 1
