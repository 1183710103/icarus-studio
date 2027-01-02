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
patch2_file="${root}/patches/0002-vvp-debug-stepping.patch"
patch3_file="${root}/patches/0003-vvp-debug-watchpoints.patch"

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
if [ ! -f "${src}/.ivstudio-patched-step" ]; then
  echo "applying IDE debug stepping patch"
  (cd "$src" && patch -p1 --forward < "$patch2_file")
  touch "${src}/.ivstudio-patched-step"
fi
if [ ! -f "${src}/.ivstudio-patched-watch" ]; then
  echo "applying IDE debug watchpoints/cycle/line precision patch"
  (cd "$src" && patch -p1 --forward < "$patch3_file")
  touch "${src}/.ivstudio-patched-watch"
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
# Capture the version output through a file: piping to head under pipefail
# can fail with SIGPIPE on Windows/MSYS2. The build itself has succeeded.
if [ -x "${out}/bin/vvp.exe" ]; then
  vvp_bin="${out}/bin/vvp.exe"
else
  vvp_bin="${out}/bin/vvp"
fi
vvp_log="${build_dir}/vvp-version.txt"
set +e
"$vvp_bin" -V > "$vvp_log" 2>&1
vvp_rc=$?
set -e
sed -n '1,2p' "$vvp_log" || true
echo "vvp -V exit code: ${vvp_rc}"
