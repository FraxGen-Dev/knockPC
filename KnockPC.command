#!/bin/bash
# Double click to start KnockPC on a Mac. It keeps running after this window is closed.
cd "$(dirname "$0")" || exit 1
PATH="$PWD/.tools/bin:$PATH:/opt/homebrew/bin:/usr/local/bin"

stop() { echo; echo "$1"; echo; read -r -p "Press Enter to close this window. " _; exit 1; }

command -v node >/dev/null 2>&1 || stop "Node.js 22 or later is needed. In this folder run:  ./install.sh"
[ -d node_modules ] || stop "First run  ./install.sh  in this folder: $(pwd)"

umask 077
mkdir -p data || stop "This folder cannot be written to. Move it somewhere in your home folder."

echo "Starting KnockPC. The first start builds the screen helper and can take a minute."
nohup node main.mjs >data/start-error.txt 2>&1 </dev/null &
pid=$!
# data/running.json appears when the page is ready. An early exit means a fault, or that it was already running.
for _ in $(seq 1 600); do
  if ! kill -0 "$pid" 2>/dev/null; then
    wait "$pid" && exit 0
    cat data/start-error.txt
    stop "KnockPC stopped. See above, and data/log.txt."
  fi
  if [ -f data/running.json ] && grep -q "\"pid\":$pid[,}]" data/running.json; then
    grep -i -E "permission|warning" data/start-error.txt
    disown "$pid"
    echo "KnockPC is running. You may close this window."
    exit 0
  fi
  sleep 0.5
done
stop "KnockPC is taking very long. See data/start-error.txt."
