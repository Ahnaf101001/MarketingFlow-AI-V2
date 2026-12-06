#!/bin/sh
# Starts Ollama so that it really uses the NVIDIA card (docker-compose.yml, service "ollama").
# Ollama looks for the GPU once, when it starts, and then stays on the CPU (several times slower) until it is restarted:
#  - after a reboot Docker Desktop started it before the card was passed through: so we wait up to 90 s for the card;
#  - when the whole stack started at once, the card was there but Ollama's own search for it timed out ("GPU discovery
#    watchdog timed out"): so we read what it found and start it again, at most twice, if it took the CPU.
# Without NVIDIA tools (no GPU, docker/compose.no-gpu.yml) Ollama starts at once, as before.
# The healthcheck (docker-compose.yml) passes only when READY exists: services that wait for a healthy Ollama must not
# start against a server that is started again a moment later (ollama-models failed with "could not connect").
READY=/tmp/ollama-ready
rm -f "$READY" # a restarted container keeps its /tmp
command -v nvidia-smi >/dev/null 2>&1 || { touch "$READY"; exec /bin/ollama serve; }

i=0
until nvidia-smi -L 2>/dev/null | grep -q GPU || [ "$i" -ge 45 ]; do i=$((i + 1)); sleep 2; done
nvidia-smi -L 2>/dev/null | grep -q GPU || { touch "$READY"; exec /bin/ollama serve; } # no card after 90 s: the CPU, as before

LOG=/tmp/ollama-start.log
pid=""
trap '[ -n "$pid" ] && kill "$pid" 2>/dev/null' TERM INT
for try in 1 2 3; do
  : > "$LOG"
  /bin/ollama serve > "$LOG" 2>&1 &
  pid=$!
  tail -n +1 -f "$LOG" & # the log still goes to "docker logs"
  tailpid=$!
  i=0
  until grep -q "inference compute" "$LOG" || ! kill -0 "$pid" 2>/dev/null || [ "$i" -ge 180 ]; do i=$((i + 1)); sleep 1; done
  if ! grep "inference compute" "$LOG" | grep -q "library=cpu" || [ "$try" -eq 3 ]; then
    touch "$READY"
    wait "$pid"; code=$?
    kill "$tailpid" 2>/dev/null
    exit "$code"
  fi
  echo "ollama-start: the GPU is there but Ollama took the CPU (try $try of 3): starting it again"
  kill "$pid"; wait "$pid" 2>/dev/null
  kill "$tailpid" 2>/dev/null
  sleep 5
done
