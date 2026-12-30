#!/bin/bash
# Fetches the pinned Rattle source onto a case-sensitive volume and builds stage 0 (AnTT).
set -euo pipefail
sha=3237c1496bb7566637d2bacf51c67d8c984d4e56
cd /work
[ -d rattle/.git ] || { git init -q rattle; git -C rattle remote add origin https://github.com/anthropics/rattle.git; }
git -C rattle fetch -q --depth 1 origin $sha
git -C rattle checkout -q --detach $sha
echo "source $(git -C rattle rev-parse HEAD), $(git -C rattle status --porcelain | wc -l) changed files"
(cd rattle/antt && rustup toolchain install && rustup target add x86_64-unknown-linux-musl && rustc --version)
time /env/bootstrap.sh /work/rattle/rattle 0
