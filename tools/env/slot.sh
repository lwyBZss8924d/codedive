#!/bin/bash
# Runs a command once one of the locks is free. Rattle's bootstrap starts every crate at once, which needs 32 GiB.
# The number of locks is in /work/slots, so it can change while a stage runs. Without that file it is $SLOTS.
while :; do
  slots=$(cat /work/slots 2> /dev/null || echo "${SLOTS:-2}")
  for ((slot = 0; slot < slots; slot++)); do
    exec {lock}> "/tmp/slot.$slot"
    flock --nonblock "$lock" && exec "$@"
    exec {lock}>&-
  done
  sleep 0.2
done
