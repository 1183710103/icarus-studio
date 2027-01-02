/*
 * Toolchain discovery. Prefers the bundled patched Icarus Verilog under
 * vendor/iverilog/out (development) or resources/toolchain/iverilog
 * (packaged), falling back to tools on PATH.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { ToolchainInfo, WaveformConvertersInfo } from './protocol';

function findOnPath(name: string): string | undefined {
  const pathVar = process.env.PATH ?? '';
  const exts = process.platform === 'win32' ? ['.exe', '.cmd', '.bat', ''] : [''];
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch { /* keep looking */ }
    }
  }
  return undefined;
}

function prefixCandidates(appRoot: string, resourcesPath?: string): string[] {
  const candidates: string[] = [];
  if (process.env.IVSTUDIO_IVL_PREFIX) candidates.push(process.env.IVSTUDIO_IVL_PREFIX);
  candidates.push(path.join(appRoot, 'vendor', 'iverilog', 'out'));
  if (resourcesPath) candidates.push(path.join(resourcesPath, 'toolchain', 'iverilog'));
  return candidates;
}

function isExecutable(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function probePatched(vvpPath: string): boolean {
  if (!vvpPath) return false;
  try {
    const result = spawnSync(vvpPath, ['-h'], { encoding: 'utf8', timeout: 4000 });
    const output = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
    return /-d\s+port/.test(output);
  } catch {
    return false;
  }
}

export function resolveToolchain(appRoot: string, resourcesPath?: string): ToolchainInfo {
  const waveformConverters = resolveWaveformConverters(appRoot, resourcesPath);
  const verible = {
    veribleFormat: findVerible(appRoot, resourcesPath, 'format'),
    veribleLint: findVerible(appRoot, resourcesPath, 'lint'),
  };
  for (const prefix of prefixCandidates(appRoot, resourcesPath)) {
    const binDir = path.join(prefix, 'bin');
    const iverilog = path.join(binDir, process.platform === 'win32' ? 'iverilog.exe' : 'iverilog');
    const vvp = path.join(binDir, process.platform === 'win32' ? 'vvp.exe' : 'vvp');
    if (isExecutable(iverilog) && isExecutable(vvp)) {
      return {
        iverilog, vvp, yosys: findYosys(appRoot, resourcesPath), slang: findSlang(appRoot, resourcesPath),
        waveformConverters, ...verible, patched: probePatched(vvp), source: 'bundled', prefix,
      };
    }
  }
  const iverilog = findOnPath('iverilog') ?? '';
  const vvp = findOnPath('vvp') ?? '';
  if (iverilog || vvp) {
    return {
      iverilog, vvp, yosys: findYosys(appRoot, resourcesPath), slang: findSlang(appRoot, resourcesPath),
      waveformConverters, ...verible, patched: probePatched(vvp), source: iverilog && vvp ? 'system' : 'missing',
    };
  }
  return {
    iverilog: '', vvp: '', yosys: findYosys(appRoot, resourcesPath), slang: findSlang(appRoot, resourcesPath),
    waveformConverters, ...verible, patched: false, source: 'missing',
  };
}

function findWaveformTool(tool: string, appRoot: string, resourcesPath?: string): string {
  const exe = process.platform === 'win32' ? `${tool}.exe` : tool;
  const candidates: string[] = [];
  const envName = `IVSTUDIO_${tool.toUpperCase()}`;
  if (process.env[envName]) candidates.push(process.env[envName] as string);
  if (process.env.IVSTUDIO_OSS_CAD_SUITE) {
    candidates.push(path.join(process.env.IVSTUDIO_OSS_CAD_SUITE, 'bin', exe));
  }
  candidates.push(path.join(appRoot, 'vendor', 'oss-cad-suite', 'bin', exe));
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'toolchain', 'oss-cad-suite', 'bin', exe));
    candidates.push(path.join(resourcesPath, 'toolchain', 'bin', exe));
  }
  for (const candidate of candidates) if (isExecutable(candidate)) return candidate;
  return findOnPath(tool) ?? '';
}

export function resolveWaveformConverters(appRoot: string, resourcesPath?: string): WaveformConvertersInfo {
  const fst = findWaveformTool('fst2vcd', appRoot, resourcesPath);
  const lxt2 = findWaveformTool('lxt2vcd', appRoot, resourcesPath);
  const vzt = findWaveformTool('vzt2vcd', appRoot, resourcesPath);
  return { fst, lxt: lxt2, lxt2, vzt };
}

/**
 * Prepare the environment for bundled tool processes. Linux builds are shell
 * wrappers that set this up themselves; on Windows the executables are native
 * binaries, so we add their directories to PATH and point Tcl at the bundled
 * runtime data (needed when Yosys initialises its Tcl interpreter).
 */
export function applyToolchainEnv(info: ToolchainInfo): void {
  if (info.source !== 'bundled') return;
  const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  const entries = (process.env[pathKey] ?? '').split(path.delimiter).filter(Boolean);
  const addFront = (dir: string) => {
    if (!dir || entries.includes(dir)) return;
    entries.unshift(dir);
  };
  if (info.iverilog) addFront(path.dirname(info.iverilog));
  for (const converter of Object.values(info.waveformConverters ?? {})) {
    if (!converter) continue;
    addFront(path.dirname(converter));
    if (process.platform === 'win32') {
      const toolRoot = path.dirname(path.dirname(converter));
      addFront(path.join(toolRoot, 'bin'));
      addFront(path.join(toolRoot, 'lib'));
    }
  }
  if (info.veribleFormat) addFront(path.dirname(info.veribleFormat));
  if (info.veribleLint) addFront(path.dirname(info.veribleLint));
  if (info.yosys) {
    const toolRoot = path.dirname(path.dirname(info.yosys));
    addFront(path.dirname(info.yosys));
    if (process.platform === 'win32') {
      const lib = path.join(toolRoot, 'lib');
      addFront(lib);
      try {
        for (const entry of fs.readdirSync(lib)) {
          if (/^tcl\d/i.test(entry) && !process.env.TCL_LIBRARY) {
            process.env.TCL_LIBRARY = path.join(lib, entry);
          } else if (/^tk\d/i.test(entry) && !process.env.TK_LIBRARY) {
            process.env.TK_LIBRARY = path.join(lib, entry);
          }
        }
      } catch { /* optional runtime data */ }
    }
  }
  process.env[pathKey] = entries.join(path.delimiter);
}

function findSlang(appRoot: string, resourcesPath?: string): string {
  const exe = process.platform === 'win32' ? 'slang.exe' : 'slang';
  const candidates: string[] = [];
  if (process.env.IVSTUDIO_SLANG) candidates.push(process.env.IVSTUDIO_SLANG);
  candidates.push(path.join(appRoot, 'vendor', 'oss-cad-suite', 'bin', exe));
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'toolchain', 'oss-cad-suite', 'bin', exe));
    candidates.push(path.join(resourcesPath, 'toolchain', 'bin', exe));
  }
  for (const candidate of candidates) if (isExecutable(candidate)) return candidate;
  return findOnPath('slang') ?? '';
}

function findYosys(appRoot: string, resourcesPath?: string): string {
  const candidates: string[] = [];
  if (process.env.IVSTUDIO_YOSYS) candidates.push(process.env.IVSTUDIO_YOSYS);
  candidates.push(path.join(appRoot, 'vendor', 'oss-cad-suite', 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys'));
  if (resourcesPath) {
    candidates.push(path.join(resourcesPath, 'toolchain', 'oss-cad-suite', 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys'));
    candidates.push(path.join(resourcesPath, 'toolchain', 'bin', process.platform === 'win32' ? 'yosys.exe' : 'yosys'));
  }
  for (const candidate of candidates) if (isExecutable(candidate)) return candidate;
  return findOnPath('yosys') ?? '';
}

function findVerible(appRoot: string, resourcesPath: string | undefined, kind: 'format' | 'lint'): string {
  const base = `verible-verilog-${kind}`;
  const exe = process.platform === 'win32' ? `${base}.exe` : base;
  const envFile = process.env[kind === 'format' ? 'IVSTUDIO_VERIBLE_FORMAT' : 'IVSTUDIO_VERIBLE_LINT'];
  if (envFile && isExecutable(envFile)) return envFile;
  const dirs: string[] = [];
  if (process.env.IVSTUDIO_VERIBLE_DIR) dirs.push(process.env.IVSTUDIO_VERIBLE_DIR);
  dirs.push(path.join(appRoot, 'vendor', 'verible'));
  dirs.push(path.join(appRoot, 'vendor', 'verible', 'bin'));
  dirs.push(path.join(appRoot, 'resources', 'toolchain', 'verible', 'bin'));
  if (resourcesPath) {
    dirs.push(path.join(resourcesPath, 'toolchain', 'verible', 'bin'));
    dirs.push(path.join(resourcesPath, 'toolchain', 'verible'));
    dirs.push(path.join(resourcesPath, 'toolchain', 'bin'));
  }
  for (const dir of dirs) {
    if (!dir) continue;
    for (const candidate of [path.join(dir, exe), path.join(dir, 'bin', exe)]) {
      if (isExecutable(candidate)) return candidate;
    }
  }
  return findOnPath(base) ?? '';
}
