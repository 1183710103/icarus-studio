/*
 * Icarus Verilog compile helpers (main process / Node):
 * overlay snapshots with unsaved buffers, command construction, diagnostics parsing.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { VCD_PROBE_MODULE, vcdProbeSource } from '../icarus-vcd';
import type { BufferInput, CompileResult, Diagnostic, ProjectConfig } from './protocol';
import { compileFileList, safeResolve, toPosix } from './project';

export interface Overlay {
  workDir: string;
  /** Root of the copied source tree; iverilog runs with this as cwd. */
  root: string;
  cleanup(): Promise<void>;
}

const SKIP_COPY_DIRS = new Set([
  '.git', '.svn', '.hg', '.ivstudio', '.test-output', 'node_modules',
  'dist', 'build', 'out', 'release', 'vendor',
]);
const SKIP_COPY_EXTENSIONS = new Set(['.vvp', '.vcd', '.fst', '.lxt', '.lxt2', '.vzt']);

/** Copy the project into a temporary overlay and apply unsaved buffers. */
export async function createOverlay(projectRoot: string, buffers: BufferInput[] = []): Promise<Overlay> {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ivstudio-'));
  const root = path.join(workDir, 'src');
  await fs.cp(projectRoot, root, {
    recursive: true,
    dereference: false,
    filter: (src) => {
      const rel = path.relative(projectRoot, src);
      if (!rel) return true;
      const parts = rel.split(path.sep);
      if (parts.some(part => SKIP_COPY_DIRS.has(part))) return false;
      const base = parts[parts.length - 1];
      const ext = path.extname(base).toLowerCase();
      if (SKIP_COPY_EXTENSIONS.has(ext)) return false;
      return true;
    },
  }).catch(async (error) => {
    // Empty projects / cp edge cases: make sure the destination exists.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      await fs.mkdir(root, { recursive: true });
      return;
    }
    throw error;
  });
  await fs.mkdir(root, { recursive: true });
  for (const buffer of buffers) {
    const targetAbs = safeResolve(root, buffer.path);
    await fs.mkdir(path.dirname(targetAbs), { recursive: true });
    await fs.writeFile(targetAbs, buffer.text, 'utf8');
  }
  return {
    workDir,
    root,
    cleanup: async () => {
      await fs.rm(workDir, { recursive: true, force: true }).catch(() => undefined);
    },
  };
}

export interface IcarusProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  log: string;
}

export function runIcarus(iverilogPath: string, args: string[], cwd: string): Promise<IcarusProcessResult> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(iverilogPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    const receive = (chunk: Buffer) => {
      log += chunk.toString('utf8');
    };
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('iverilog 编译超时'));
    }, 120_000);
    child.stdout.on('data', receive);
    child.stderr.on('data', receive);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolveRun({ code, signal, log });
    });
  });
}

function mapDiagnosticFile(fileRaw: string, overlayRoot: string, projectRoot: string): string {
  const cleaned = fileRaw.trim();
  if (!cleaned) return '';
  const abs = path.isAbsolute(cleaned) ? cleaned : path.resolve(overlayRoot, cleaned);
  const rel = path.relative(overlayRoot, abs);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    // Generated probe file is not part of the user project.
    if (toPosix(rel) === '.ivstudio_vcd_probe.v') return '';
    return toPosix(rel);
  }
  return toPosix(cleaned);
}

/**
 * Parse Icarus diagnostics from compiler output.
 * Examples:
 *   tb.v:7: error: Unable to bind wire/reg/memory ...
 *   tb.v:2: syntax error
 *   tb.v:1:      : 'b' is declared here as a wire.
 *   error: Unable to find the root module "tb"
 *   missing.v: No such file or directory
 */
export function parseIcarusDiagnostics(log: string, overlayRoot: string, projectRoot: string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  const push = (d: Diagnostic) => {
    const key = `${d.file}\0${d.line}\0${d.severity}\0${d.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    diagnostics.push(d);
  };

  for (const rawLine of log.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line) continue;

    const located = /^(.*):(\d+):\s*(.*)$/.exec(line);
    if (located) {
      const file = mapDiagnosticFile(located[1], overlayRoot, projectRoot);
      const lineNo = Number(located[2]);
      let rest = located[3].trim();
      let severity: Diagnostic['severity'] = 'error';
      const severityMatch = /^(error|warning|sorry|fatal|info)\s*:\s*(.*)$/i.exec(rest);
      if (severityMatch) {
        const kind = severityMatch[1].toLowerCase();
        severity = kind === 'warning' ? 'warning' : kind === 'info' ? 'info' : 'error';
        rest = severityMatch[2].trim();
      } else if (rest.startsWith(':')) {
        // Secondary elaboration note without a severity keyword.
        severity = 'info';
        rest = rest.replace(/^:\s*/, '');
      }
      if (!rest) continue;
      push({ file, line: lineNo, severity, message: rest, source: 'iverilog' });
      continue;
    }

    const globalSeverity = /^(error|warning|sorry|fatal|info)\s*:\s*(.*)$/i.exec(line);
    if (globalSeverity) {
      const kind = globalSeverity[1].toLowerCase();
      const severity: Diagnostic['severity'] = kind === 'warning' ? 'warning' : kind === 'info' ? 'info' : 'error';
      const message = globalSeverity[2].trim();
      if (message) push({ file: '', line: 0, severity, message, source: 'iverilog' });
      continue;
    }

    const missingFile = /^(.+?):\s*(No such file or directory|Permission denied)\s*$/.exec(line);
    if (missingFile) {
      push({
        file: mapDiagnosticFile(missingFile[1], overlayRoot, projectRoot),
        line: 0,
        severity: 'error',
        message: missingFile[2],
        source: 'iverilog',
      });
      continue;
    }

    // Unhandled warning lines from tools without a file prefix.
    const plainWarning = /^warning\s*:\s*(.*)$/i.exec(line);
    if (plainWarning) {
      push({ file: '', line: 0, severity: 'warning', message: plainWarning[1].trim(), source: 'iverilog' });
    }
  }
  return diagnostics;
}

export interface CompileOptions {
  iverilogPath: string;
  projectRoot: string;
  overlay: Overlay;
  config: ProjectConfig;
  files: string[];
  top?: string;
  outputPath: string;
  /** When set, append the automatic VCD probe root and source file. */
  probe?: { vcdPath: string; depth: number };
  /** Pass -Wall to iverilog (used by compile checks, not simulation runs). */
  warnings?: boolean;
  /** Optional top-module parameter overrides passed as -P<top>.<NAME>=<value>. */
  parameterOverrides?: Record<string, string>;
  /** Alias for parameterOverrides. */
  params?: Record<string, string>;
}

export interface IcarusCompileOutput {
  ok: boolean;
  log: string;
  diagnostics: Diagnostic[];
}

function icarusLibraryArgs(iverilogPath: string): string[] {
  // Bundled distributions are relocatable: iverilog lives in <prefix>/bin and
  // its target library in <prefix>/lib/ivl. Passing -B makes the generated
  // .vvp reference the bundled VPI modules instead of the build-time prefix.
  const prefix = path.resolve(path.dirname(iverilogPath), '..');
  const libDir = path.join(prefix, 'lib', 'ivl');
  return existsSync(libDir) ? ['-B', libDir] : [];
}

export async function compileInOverlay(options: CompileOptions): Promise<IcarusCompileOutput> {
  const { iverilogPath, projectRoot, overlay, config, outputPath, probe } = options;
  const args = [...icarusLibraryArgs(iverilogPath), `-g${config.standard}`, '-pfileline=1'];
  if (options.warnings === true) args.push('-Wall');
  for (const include of config.includes) args.push('-I', include);
  for (const define of config.defines) args.push('-D', define);
  const top = options.top ?? config.top;
  if (top) {
    args.push('-s', top);
    const overrides = options.parameterOverrides ?? options.params ?? {};
    for (const [name, rawValue] of Object.entries(overrides)) {
      if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) continue;
      if (typeof rawValue !== 'string') continue;
      const value = rawValue.trim();
      if (!value || value.includes('//') || value.includes('/*')) continue;
      if (!/^[A-Za-z0-9_$'()+\-*/%<>=!&|^~?:. \[\]]+$/.test(value)) continue;
      args.push(`-P${top}.${name}=${value}`);
    }
  }
  const files = [...options.files];
  if (probe && top) {
    const probePath = path.join(overlay.root, '.ivstudio_vcd_probe.v');
    await fs.writeFile(probePath, vcdProbeSource({ top, vcdPath: probe.vcdPath, depth: probe.depth }), 'utf8');
    args.push('-s', VCD_PROBE_MODULE);
    files.push('.ivstudio_vcd_probe.v');
  }
  args.push('-o', outputPath, ...files);
  const result = await runIcarus(iverilogPath, args, overlay.root);
  const diagnostics = parseIcarusDiagnostics(result.log, overlay.root, projectRoot);
  return { ok: result.code === 0, log: result.log, diagnostics };
}

export interface CheckOptions {
  iverilogPath: string;
  projectRoot: string;
  config: ProjectConfig;
  verilogFiles: string[];
  buffers: BufferInput[];
}

export async function checkProject(options: CheckOptions): Promise<CompileResult> {
  const { projectRoot, config, verilogFiles, buffers, iverilogPath } = options;
  const overlay = await createOverlay(projectRoot, buffers);
  try {
    const files = compileFileList(config, verilogFiles);
    const outputPath = path.join(overlay.workDir, 'check.vvp');
    // Do not force a top for checks: with no -s, Icarus uses all root modules.
    const compiled = await compileInOverlay({
      iverilogPath, projectRoot, overlay, config, files,
      top: config.top || undefined, outputPath,
    });
    return { ok: compiled.ok, diagnostics: compiled.diagnostics, log: compiled.log };
  } finally {
    await overlay.cleanup();
  }
}

export interface UserVcdInfo {
  hasDumpvars: boolean;
  dumpfile?: string;
}

/**
 * Inspect the top-module source for user-written $dumpvars/$dumpfile calls.
 * Only the file that declares the simulation top is inspected: other
 * (uninstantiated) testbench files in the project may contain their own dump
 * calls and must not affect this simulation.
 */
export async function detectUserVcd(overlayRoot: string, files: string[], top?: string): Promise<UserVcdInfo> {
  let hasDumpvars = false;
  let dumpfile: string | undefined;
  const inspect = (text: string) => {
    const stripped = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');
    if (/\$dumpvars\b/.test(stripped)) hasDumpvars = true;
    if (!dumpfile) {
      const m = /\$dumpfile\s*\(\s*"((?:[^"\\]|\\.)*)"\s*\)/.exec(stripped) ?? /\$dumpfile\s*\(\s*([^)]+)\)/.exec(stripped);
      if (m) dumpfile = m[1].trim().replace(/^"|"$/g, '');
    }
  };
  const topPattern = top ? new RegExp(`\\b(?:module|macromodule)\\s+${top.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`) : undefined;
  for (const rel of files) {
    try {
      const text = await fs.readFile(path.join(overlayRoot, rel), 'utf8');
      if (topPattern) {
        const stripped = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');
        if (!topPattern.test(stripped)) continue;
      }
      inspect(text);
    } catch { /* ignore missing */ }
  }
  return { hasDumpvars, dumpfile };
}
