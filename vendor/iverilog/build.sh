#!/usr/bin/env bash
# Build a patched Icarus Verilog (v13_0 + IDE debug server) from the vendored
# upstream tarball. The result is installed to vendor/iverilog/out.
#
# Requirements on the build machine: bash, tar, patch, C/C++ compiler, make,
# flex, bison, gperf. None of these are needed at runtime.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
version="13_0"
top="iverilog-${version}"
build_dir="${root}/.build"
src="${build_dir}/${top}"
out="${root}/out"
jobs="${JOBS:-$(nproc 2>/dev/null || echo 4)}"
patch_file="${root}/patches/0001-vvp-ide-debug-server.patch"

for tool in flex bison gperf make "${CC:-cc}" "${CXX:-c++}"; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    echo "error: required build tool not found: $tool" >&2
    exit 1
  fi
done

mkdir -p "$build_dir"
if [ ! -d "$src" ]; then
  echo "extracting ${top}.tar.gz"
  tar xzf "${root}/iverilog-${version}.tar.gz" -C "$build_dir"
fi

if [ ! -f "${src}/.ivstudio-patched" ]; then
  echo "applying IDE debug server patch"
  (cd "$src" && patch -p1 --forward < "$patch_file")
  touch "${src}/.ivstudio-patched"
fi

cd "$src"
if [ ! -f config.h ]; then
  echo "configuring in ${src} (install prefix: ${out})"
  ./configure --prefix="$out" "$@"
fi

echo "building with -j${jobs}"
make -j"$jobs"
make install

echo "installed patched Icarus Verilog to ${out}"
# sed reads the complete stream (head can close the pipe early and trigger
# SIGPIPE under pipefail on Windows/MSYS2).
if [ -x "${out}/bin/vvp.exe" ]; then
  "${out}/bin/vvp.exe" -V 2>&1 | sed -n '1,2p'
else
  "${out}/bin/vvp" -V 2>&1 | sed -n '1,2p'
fi
