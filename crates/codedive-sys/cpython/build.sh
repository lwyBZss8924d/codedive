#!/usr/bin/env bash
# Compile the optional CPython 3.11 module with a bootstrapped Rattle.
# The destination must be a NEW directory under a user-controlled parent.
set -euo pipefail
umask 077
export LC_ALL=C
if (( $# != 3 )); then
  echo 'usage: build.sh /path/to/rattle /path/to/include/python3.11 /new/plugin-dir' >&2
  exit 2
fi
[[ $(uname -sm) = 'Linux x86_64' ]] || { echo 'requires Linux x86-64' >&2; exit 1; }
R=$(realpath -e -- "$1")
headers=$(realpath -e -- "$2")
src=$(cd -- "$(dirname -- "$0")" && pwd -P)
parent=$(realpath -e -- "$(dirname -- "$3")")
target=$parent/$(basename -- "$3")
if [[ ! -d $parent || -e $target || -L $target || $target == *:* ]]; then
  echo 'choose a new extension directory without colons' >&2
  exit 2
fi
scratch=$(mktemp -d -- "$parent/.cell-build.XXXXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
cd "$scratch"
# Header checks only. No object is produced by the C compiler.
gcc -x c -I"$headers" -fsyntax-only - <<'CHECK'
#include <Python.h>
#include <stddef.h>
#include <fcntl.h>
#include <unistd.h>
_Static_assert(sizeof(off_t) == 8 && sizeof(uid_t) == 4, "file lock ABI");
_Static_assert(F_TLOCK == 2 && O_NOFOLLOW == 0400000 && O_NONBLOCK == 04000 && O_DIRECTORY == 0200000, "file flags");
#if defined(Py_TRACE_REFS) || defined(Py_DEBUG)
#error use a standard CPython build
#endif
_Static_assert(PY_MAJOR_VERSION == 3 && PY_MINOR_VERSION == 11, "3.11");
_Static_assert(sizeof(PyModuleDef) == 104 && sizeof(PyModuleDef_Slot) == 16, "module layout");
_Static_assert(offsetof(PyModuleDef, m_name) == 40 && offsetof(PyModuleDef, m_slots) == 72, "offsets");
_Static_assert(sizeof(PyMethodDef) == 32 && offsetof(PyMethodDef, ml_flags) == 16, "method layout");
_Static_assert(sizeof(long) == 8 && sizeof(void *) == 8, "LP64");
_Static_assert(Py_mod_exec == 2 && METH_O == 8 && METH_NOARGS == 4 && METH_VARARGS == 1 && METH_KEYWORDS == 2, "slots");
_Static_assert(PyCF_ALLOW_TOP_LEVEL_AWAIT == 0x2000 && CO_COROUTINE == 0x80, "compiler flags");
CHECK

# Keep build-machine paths out of diagnostic strings in the image.
mkdir -p codedive-json/src codedive-python/src
cp -- "$src"/../../codedive-json/src/*.rt codedive-json/src/
cp -- "$src"/src/*.rt codedive-python/src/
# Share the existing Rattle byte-digest implementation with file editing.
cp -- "$src"/../../codedive-edit/src/digest.rt codedive-python/src/digest.rt
rt="$R/build/rattle"
std="$R/build/stage5"
flags=(--library-crates core,os,access,heap,global,alloc,std)
base=(--interface "$std/core.interface" --codegen-interface "$std/core.codegen-interface"
      --interface "$std/std.interface" --codegen-interface "$std/std.codegen-interface")
objects=()
for lib in core os access heap global alloc std; do
  objects+=("$std/$lib.object")
done
source_step() {
  local step=$1 name=$2 output=$3
  shift 3
  "$rt" "$step" --crate-name "$name" --output "$output" "${flags[@]}" "$@"
}
source_step interface codedive_json json.rti --codegen-output json.rtc "${base[@]}" codedive-json/src/lib.rt
source_step object codedive_json json.o --baseline "${base[@]}" codedive-json/src/lib.rt
source_step object codedive_python python.o --baseline "${base[@]}" --interface json.rti --codegen-interface json.rtc codedive-python/src/lib.rt
objects+=(json.o python.o)
source_step imports codedive_python imports.o "${objects[@]}"
gcc -shared -fuse-ld=bfd -pthread -Wl,-z,nodelete imports.o -o base.so
mkdir plugin
lib=plugin/sitecustomize.cpython-311-x86_64-linux-gnu.so
source_step link codedive_python "$lib" --unproved --foreign-stack 2097152 --table-space 67108864 --image base.so "${objects[@]}"
readelf -W -d "$lib" | grep 'FLAGS_1.*NODELETE'
readelf -W --dyn-syms "$lib" | grep 'GLOBAL.*DEFAULT.* PyInit_sitecustomize$'
readelf -W --dyn-syms "$lib" | grep 'GLOBAL.*DEFAULT.* PyInit_rlm$'
chmod 0555 "$lib"
mkdir -m 0700 plugin/child
ln -- "$lib" plugin/child/rlm.cpython-311-x86_64-linux-gnu.so
sha256sum "$lib"
mv -T -n -- plugin "$target"
[[ ! -e plugin ]] || { echo 'destination already exists' >&2; exit 1; }
printf 'Installed the cell extension in %s\n' "$target"
