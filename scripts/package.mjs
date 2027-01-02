/*
 * Offline distribution packager for Icarus Studio.
 *
 * Layout of the packaged application:
 *   <release>/<name>/
 *     icarus-studio (or "Icarus Studio.exe")
 *     resources/app/{package.json,dist/...}
 *     resources/toolchain/iverilog/{bin,lib,...}   patched Icarus Verilog
 *     resources/toolchain/{bin,lib,libexec,share,license}  Yosys + slang + ABC + waveform converters
 *     resources/toolchain/verible/{bin,LICENSE,NOTICE.md} Verible formatter + style linter
 *     resources/toolchain/{bin,lib,libexec,share,license}  Yosys + slang + ABC
 *     resources/source/{app,iverilog}              corresponding source (GPL)
 *     LICENSE, THIRD_PARTY_NOTICES.md, README.md, docs/...
 *
 * No network access is required or attempted: the Electron ZIP is taken from
 * --electron-zip, runtime/, or the local Electron cache; the toolchains come
 * from vendor/iverilog/out, --toolchain (default /opt/oss-cad-suite) and
 * --verible-dir / IVSTUDIO_VERIBLE_DIR (default /tmp/opencode/verible or
 * vendor/verible, pinned to Verible v0.0-4318-g18044dc8).
 */
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import {
  access, chmod, copyFile, cp, mkdir, readFile, readdir, realpath, rename, rm, stat, symlink, writeFile,
} from 'node:fs/promises';
import { constants as fsConstants, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { copyLibraries } from './windows-libraries.mjs';

const { values: args } = parseArgs({
  options: {
    platform: { type: 'string', default: process.platform },
    toolchain: { type: 'string' },
    'verible-dir': { type: 'string' },
    'electron-zip': { type: 'string' },
    'output-dir': { type: 'string', default: 'release' },
    'skip-archive': { type: 'boolean', default: false },
    'keep-staging': { type: 'boolean', default: false },
  },
});

const platform = args.platform;
if (!['linux', 'win32'].includes(platform)) throw new Error('仅支持 linux 或 win32 x64 目标');
const windows = platform === 'win32';
const root = process.cwd();
const releaseDir = path.resolve(args['output-dir']);
const run = (cmd, argv, options = {}) => {
  const result = spawnSync(cmd, argv, { encoding: 'utf8', ...options });
  if (result.status !== 0) {
    throw new Error(`${cmd} ${argv.join(' ')} 失败：\n${result.stderr || result.stdout}`);
  }
  return result;
};

async function exists(file) {
  try { await access(file, fsConstants.F_OK); return true; } catch { return false; }
}
async function findFileRecursive(dir, target) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return undefined; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = await findFileRecursive(full, target);
      if (found) return found;
    } else if (entry.name === target) return full;
  }
  return undefined;
}

// ---------------------------------------------------------------- preconditions
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const electronPkg = JSON.parse(await readFile(path.join(root, 'node_modules/electron/package.json'), 'utf8'));
const ivlOut = path.join(root, 'vendor/iverilog/out');
for (const rel of ['dist/main.cjs', 'dist/preload.cjs', 'dist/renderer.js', 'dist/index.html']) {
  if (!(await exists(path.join(root, rel)))) throw new Error(`缺少 ${rel}，请先运行 npm run build`);
}
const ivlExe = windows ? '.exe' : '';
for (const rel of ['bin/iverilog' + ivlExe, 'bin/vvp' + ivlExe, 'lib/ivl']) {
  if (!(await exists(path.join(ivlOut, rel)))) {
    throw new Error(`缺少补丁版 Icarus Verilog（${ivlOut}/${rel}），请先运行 npm run ivdbg:build`);
  }
}
const toolchain = args.toolchain || process.env.IVSTUDIO_OSS_CAD_SUITE || process.env.VERILOG_IDE_TOOLCHAIN
  || (existsSync('/opt/oss-cad-suite') ? '/opt/oss-cad-suite' : undefined);
if (!toolchain) throw new Error('未找到 OSS CAD Suite：请通过 --toolchain 或 IVSTUDIO_OSS_CAD_SUITE 指定');
const toolchainRoot = path.resolve(toolchain);
const exeSuffix = windows ? '.exe' : '';
const toolBins = ['yosys', 'yosys-abc', 'slang', 'fst2vcd', 'lxt2vcd', 'vzt2vcd'].map(name => name + exeSuffix);
for (const name of toolBins) {
  if (!(await exists(path.join(toolchainRoot, 'bin', name)))) {
    throw new Error(`OSS CAD Suite 缺少 bin/${name}（${toolchainRoot}）`);
  }
}
if (!(await exists(path.join(toolchainRoot, 'share/yosys')))) {
  throw new Error(`OSS CAD Suite 缺少 share/yosys（${toolchainRoot}）`);
}

// ---------------------------------------------------------------- Verible
const VERIBLE_VERSION = 'v0.0-4318-g18044dc8';
const veribleExe = windows ? '.exe' : '';
const veribleBinNames = ['verible-verilog-format', 'verible-verilog-lint'].map(name => name + veribleExe);
const veribleExplicit = args['verible-dir'] || process.env.IVSTUDIO_VERIBLE_DIR;
let veribleRoot;
let veribleBinaries;
if (veribleExplicit) {
  veribleRoot = path.resolve(veribleExplicit);
  if (!(await exists(veribleRoot))) {
    throw new Error(`未找到 Verible 目录：${veribleRoot}。请通过 --verible-dir 或 IVSTUDIO_VERIBLE_DIR 指定包含 verible-verilog-format / verible-verilog-lint 的目录`);
  }
  veribleBinaries = {};
  for (const name of veribleBinNames) {
    const found = path.join(veribleRoot, 'bin', name);
    const located = (await exists(found)) ? found : await findFileRecursive(veribleRoot, name);
    if (!located) {
      throw new Error(`Verible 目录缺少 ${name}（${veribleRoot}）。请使用官方 ${VERIBLE_VERSION} ${windows ? 'win64' : 'linux-static-x86_64'} 发行包`);
    }
    veribleBinaries[name] = located;
  }
} else {
  const missing = [];
  for (const candidate of [path.join(root, 'vendor/verible'), '/tmp/opencode/verible']) {
    if (!(await exists(candidate))) continue;
    const found = {};
    let complete = true;
    for (const name of veribleBinNames) {
      const located = (await exists(path.join(candidate, 'bin', name)))
        ? path.join(candidate, 'bin', name)
        : await findFileRecursive(candidate, name);
      if (!located) { complete = false; missing.push(`${candidate} 缺少 ${name}`); break; }
      found[name] = located;
    }
    if (complete) { veribleRoot = candidate; veribleBinaries = found; break; }
  }
  if (!veribleRoot) {
    throw new Error(
      `未找到 Verible 工具链（${VERIBLE_VERSION}）。请下载官方发行包并解压到 vendor/verible 或 /tmp/opencode/verible，` +
      '或通过 --verible-dir / IVSTUDIO_VERIBLE_DIR 指定目录。\n' +
      'Linux x86_64: https://github.com/chipsalliance/verible/releases/download/' + VERIBLE_VERSION + '/verible-' + VERIBLE_VERSION + '-linux-static-x86_64.tar.gz\n' +
      '  SHA-256: b8a949679a10ee2f469c2966e251ff9e39c738938897691e92cbdedc89f7e88d\n' +
      'Windows x64: https://github.com/chipsalliance/verible/releases/download/' + VERIBLE_VERSION + '/verible-' + VERIBLE_VERSION + '-win64.zip\n' +
      '  SHA-256: 6fcb359b9bfde0c2c0a4ccc5e13a4eb0529cc7aecba70face15f87c16a10e812' +
      (missing.length ? `\n已检查目录：${missing.join('；')}` : ''),
    );
  }
}

// ---------------------------------------------------------------- Electron ZIP
const electronFile = `electron-v${electronPkg.version}-${platform}-x64.zip`;
let zipPath = args['electron-zip'];
if (zipPath) {
  zipPath = path.resolve(zipPath);
} else {
  const candidates = [path.join(root, 'runtime', electronFile)];
  const cacheRoot = process.env.electron_config_cache || path.join(os.homedir(), '.cache', 'electron');
  const cached = await findFileRecursive(cacheRoot, electronFile);
  if (cached) candidates.push(cached);
  for (const candidate of candidates) {
    if (await exists(candidate)) { zipPath = candidate; break; }
  }
}
if (!zipPath || !(await exists(zipPath))) {
  throw new Error(
    `未找到 Electron 压缩包 ${electronFile}。离线打包请通过 --electron-zip 指定，` +
    `或放到 runtime/${electronFile}。脚本不会访问网络。`,
  );
}
const checksumsPath = path.join(root, 'node_modules/electron/checksums.json');
if (await exists(checksumsPath)) {
  const checksums = JSON.parse(await readFile(checksumsPath, 'utf8'));
  const expected = checksums[electronFile];
  if (expected) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(zipPath)) hash.update(chunk);
    if (hash.digest('hex') !== expected) throw new Error('Electron 压缩包校验失败（SHA-256 不匹配）');
  }
}

// ---------------------------------------------------------------- staging
const name = `Icarus-Studio-${pkg.version}-${platform}-x64`;
const output = path.join(releaseDir, name);
await mkdir(releaseDir, { recursive: true });
await rm(output, { recursive: true, force: true });
await mkdir(output, { recursive: true });

const psQuote = (value) => `'${value.replace(/'/g, "''")}'`;
if (windows) {
  run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
    `Expand-Archive -LiteralPath ${psQuote(zipPath)} -DestinationPath ${psQuote(output)} -Force`]);
} else {
  run('unzip', ['-q', zipPath, '-d', output]);
}

const electronExe = windows ? 'electron.exe' : 'electron';
const appExe = windows ? 'Icarus Studio.exe' : 'icarus-studio';
await rename(path.join(output, electronExe), path.join(output, appExe));
if (!windows) await chmod(path.join(output, appExe), 0o755);
const resources = path.join(output, 'resources');
await rm(path.join(resources, 'default_app.asar'), { force: true });

// Application bundle (resources/app).
const appDir = path.join(resources, 'app');
await mkdir(appDir, { recursive: true });
await cp(path.join(root, 'dist'), path.join(appDir, 'dist'), { recursive: true });
const runtimePackage = {
  name: pkg.name,
  productName: pkg.productName,
  version: pkg.version,
  description: pkg.description,
  license: pkg.license,
  private: true,
  main: pkg.main,
};
await writeFile(path.join(appDir, 'package.json'), JSON.stringify(runtimePackage, null, 2) + '\n');

// Docs and notices at the distribution root.
for (const file of ['README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'LICENSE.Verilog-IDE-MIT']) {
  if (await exists(path.join(root, file))) await copyFile(path.join(root, file), path.join(output, file));
}
if (await exists(path.join(root, 'docs'))) await cp(path.join(root, 'docs'), path.join(output, 'docs'), { recursive: true });

// ---------------------------------------------------------------- patched Icarus Verilog
const toolDir = path.join(resources, 'toolchain');
await cp(ivlOut, path.join(toolDir, 'iverilog'), { recursive: true, verbatimSymlinks: true });
await copyFile(path.join(root, 'vendor/iverilog/README.md'), path.join(toolDir, 'iverilog/README.md'));

// ---------------------------------------------------------------- OSS CAD Suite subset (Yosys / ABC / slang / waveform converters)
// ---------------------------------------------------------------- Verible (formatter + style linter)
const veribleDir = path.join(toolDir, 'verible');
await mkdir(path.join(veribleDir, 'bin'), { recursive: true });
for (const name of veribleBinNames) {
  const dest = path.join(veribleDir, 'bin', name);
  await copyFile(veribleBinaries[name], dest);
  if (!windows) await chmod(dest, 0o755);
}
let veribleLicenseCopied = false;
for (const candidate of [
  path.join(veribleRoot, 'LICENSE'),
  path.join(root, 'vendor/verible/LICENSE'),
]) {
  if (await exists(candidate)) {
    await copyFile(candidate, path.join(veribleDir, 'LICENSE'));
    veribleLicenseCopied = true;
    break;
  }
}
if (!veribleLicenseCopied) {
  throw new Error('缺少 Verible Apache-2.0 LICENSE 文件（请保留 vendor/verible/LICENSE 或将其复制到 Verible 目录）');
}
let veribleNoticeCopied = false;
for (const candidate of [
  path.join(veribleRoot, 'NOTICE.md'),
  path.join(root, 'vendor/verible/NOTICE.md'),
]) {
  if (await exists(candidate)) {
    await copyFile(candidate, path.join(veribleDir, 'NOTICE.md'));
    veribleNoticeCopied = true;
    break;
  }
}
if (!veribleNoticeCopied) {
  await writeFile(path.join(veribleDir, 'NOTICE.md'),
    `Verible ${VERIBLE_VERSION}\nSource: https://github.com/chipsalliance/verible\nLicense: Apache-2.0\n`);
}

// ---------------------------------------------------------------- OSS CAD Suite subset (Yosys / ABC / slang)
await mkdir(path.join(toolDir, 'bin'), { recursive: true });
await mkdir(path.join(toolDir, 'lib'), { recursive: true });
if (await exists(path.join(toolchainRoot, 'libexec'))) await mkdir(path.join(toolDir, 'libexec'), { recursive: true });
if (await exists(path.join(toolchainRoot, 'license'))) await cp(path.join(toolchainRoot, 'license'), path.join(toolDir, 'license'), { recursive: true });
await cp(path.join(toolchainRoot, 'share/yosys'), path.join(toolDir, 'share/yosys'), { recursive: true, verbatimSymlinks: true });

if (windows) {
  for (const bin of toolBins) {
    await copyFile(path.join(toolchainRoot, 'bin', bin), path.join(toolDir, 'bin', bin));
  }
  await copyLibraries(toolchainRoot, toolBins, path.join(toolDir, 'bin'));
  if (await exists(path.join(toolchainRoot, 'lib'))) {
    const entries = await readdir(path.join(toolchainRoot, 'lib'));
    for (const entry of entries) {
      if (/^tcl\d/.test(entry)) await cp(path.join(toolchainRoot, 'lib', entry), path.join(toolDir, 'lib', entry), { recursive: true });
    }
  }
  if (await exists(path.join(toolchainRoot, 'share'))) {
    const entries = await readdir(path.join(toolchainRoot, 'share'));
    for (const entry of entries) {
      if (/^tcl\d/.test(entry)) await cp(path.join(toolchainRoot, 'share', entry), path.join(toolDir, 'share', entry), { recursive: true });
    }
  }
} else {
  for (const bin of toolBins) {
    const src = path.join(toolchainRoot, 'bin', bin);
    const dest = path.join(toolDir, 'bin', bin);
    const text = await readFile(src, 'utf8');
    // The wrappers use the script location to find their top directory, so a
    // flat copy under resources/toolchain/bin works unchanged.
    await writeFile(dest, text.replaceAll(toolchainRoot, toolDir), { mode: 0o755 });
    await chmod(dest, 0o755);
  }
  const libexecDir = path.join(toolchainRoot, 'libexec');
  const libexecBins = [];
  if (await exists(libexecDir)) {
    for (const bin of toolBins) {
      const src = path.join(libexecDir, bin);
      if (await exists(src)) {
        await cp(src, path.join(toolDir, 'libexec', bin), { verbatimSymlinks: true });
        await chmod(path.join(toolDir, 'libexec', bin), 0o755);
        libexecBins.push(src);
      }
    }
  }
  // Copy the shared library closure of the actual binaries plus the bundled loader.
  const libs = new Set();
  const loaderSrc = path.join(toolchainRoot, 'lib/ld-linux-x86-64.so.2');
  if (await exists(loaderSrc)) libs.add(loaderSrc);
  if (libexecBins.length) {
    const suiteLib = path.join(toolchainRoot, 'lib');
    let listing = '';
    if (await exists(loaderSrc)) {
      // Query dependencies with the suite's own loader: it works on older
      // build hosts whose glibc cannot run the (newer) bundled binaries.
      for (const bin of libexecBins) {
        const out = spawnSync(loaderSrc, ['--library-path', suiteLib, '--list', bin], {
          encoding: 'utf8',
        });
        listing += `${out.stdout ?? ''}\n${out.stderr ?? ''}\n`;
      }
    } else {
      const out = spawnSync('ldd', libexecBins, {
        encoding: 'utf8',
        env: { ...process.env, LD_LIBRARY_PATH: suiteLib },
      });
      listing = `${out.stdout ?? ''}\n${out.stderr ?? ''}`;
    }
    for (const line of listing.split('\n')) {
      const arrow = /=>\s*(\/\S+)/.exec(line);
      if (arrow && arrow[1].startsWith(toolchainRoot)) libs.add(arrow[1]);
    }
  }
  for (const lib of libs) {
    if (!(await exists(lib))) continue;
    const real = await realpath(lib);
    const dest = path.join(toolDir, 'lib', path.basename(lib));
    if (!(await exists(dest))) {
      await copyFile(real, dest);
      await chmod(dest, 0o755);
    }
  }
  // Tcl runtime data used by Yosys' Tcl support (if present in the suite).
  for (const entry of await readdir(path.join(toolchainRoot, 'lib')).catch(() => [])) {
    if (/^tcl\d/.test(entry)) {
      await cp(path.join(toolchainRoot, 'lib', entry), path.join(toolDir, 'lib', entry), { recursive: true, verbatimSymlinks: true });
    }
  }
  // Yosys looks for ABC beside the bundled loader as well as in PATH.
  try {
    await symlink('../bin/yosys-abc', path.join(toolDir, 'lib', 'yosys-abc'));
  } catch { /* already exists or unsupported */ }
}

// ---------------------------------------------------------------- corresponding source (GPL)
const sourceDir = path.join(resources, 'source');
await mkdir(path.join(sourceDir, 'iverilog'), { recursive: true });
for (const rel of ['iverilog-13_0.tar.gz', 'build.sh', 'README.md']) {
  const src = path.join(root, 'vendor/iverilog', rel);
  if (await exists(src)) await copyFile(src, path.join(sourceDir, 'iverilog', rel));
}
if (await exists(path.join(root, 'vendor/iverilog/patches'))) {
  await cp(path.join(root, 'vendor/iverilog/patches'), path.join(sourceDir, 'iverilog/patches'), { recursive: true });
}
const appSource = path.join(sourceDir, 'app');
await mkdir(appSource, { recursive: true });
for (const rel of ['src', 'scripts', 'test', 'docs', 'package.json', 'package-lock.json', 'tsconfig.json', 'README.md', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'LICENSE.Verilog-IDE-MIT', 'vendor/verible']) {
  const src = path.join(root, rel);
  if (await exists(src)) await cp(src, path.join(appSource, rel), { recursive: true });
}

// ---------------------------------------------------------------- archive + checksum
let archivePath;
if (!args['skip-archive']) {
  archivePath = path.join(releaseDir, `${name}${windows ? '.zip' : '.tar.gz'}`);
  await rm(archivePath, { force: true });
  if (windows) {
    // PowerShell Compress-Archive is available on stock Windows runners and
    // avoids depending on an external zip executable.
    run('powershell', ['-NoProfile', '-NonInteractive', '-Command',
      `Compress-Archive -LiteralPath ${psQuote(path.join(releaseDir, name))} -DestinationPath ${psQuote(archivePath)} -Force`]);
  } else {
    run('tar', ['-czf', archivePath, '-C', releaseDir, name]);
  }
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(archivePath)) hash.update(chunk);
  await writeFile(`${archivePath}.sha256`, `${hash.digest('hex')}  ${path.basename(archivePath)}\n`);
}

// Report (directory size computed in Node so the script also works on Windows hosts).
async function sizeOf(target) {
  const st = await stat(target);
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const entry of await readdir(target, { withFileTypes: true })) {
    const full = path.join(target, entry.name);
    if (entry.isDirectory()) total += await sizeOf(full);
    else if (entry.isFile()) total += (await stat(full)).size;
  }
  return total;
}
const human = bytes => `${(bytes / 1024 / 1024).toFixed(1)} MB`;
console.log(`离线发行目录：${output}（${human(await sizeOf(output))}）`);
if (archivePath) {
  console.log(`离线压缩包：${archivePath}（${human(await sizeOf(archivePath))}）`);
  console.log(`SHA-256：${archivePath}.sha256`);
}
