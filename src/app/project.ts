/*
 * Project model for Icarus Studio (main process / Node).
 * A project is a directory with an optional ivstudio.json file.
 */
import { constants as fsConstants } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { BreakpointInput, DebugSettings, FileNode, LintSettings, ProjectConfig, ProjectData, Standard, SynthesisSettings, TimingSettings, WatchpointInput } from './protocol';

export const CONFIG_FILE = 'ivstudio.json';
const SKIP_DIRS = new Set([
  '.git', '.svn', '.hg', '.ivstudio', '.test-output', 'node_modules',
  'dist', 'build', 'out', 'release', 'vendor',
]);
const VERILOG_EXTENSIONS = ['.v', '.vh'];

export function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/** Resolve a project-relative path and refuse to escape the project root. */
export function safeResolve(root: string, relPath: string): string {
  if (!relPath || path.isAbsolute(relPath)) throw new Error(`无效的项目内路径：${relPath}`);
  const target = path.resolve(root, relPath);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`路径超出项目目录：${relPath}`);
  }
  return target;
}

export function isVerilogFile(name: string): boolean {
  const lower = name.toLowerCase();
  return VERILOG_EXTENSIONS.some(ext => lower.endsWith(ext));
}

export function defaultConfig(name = ''): ProjectConfig {
  return {
    name,
    standard: '2005',
    top: '',
    files: [],
    includes: [],
    defines: [],
    plusargs: [],
    autoVcd: true,
    vcdDepth: 0,
    synthesis: { template: 'rtl-debug', script: '', top: '' },
    lint: { mode: 'full', preset: 'strict', extra: '' },
    timing: { clockPeriodNs: 1, endNs: 100, delaysNs: {} },
    debug: { breakpoints: [], watches: [] },
    referenceVcd: '',
  };
}

function normalizeTiming(raw: unknown): TimingSettings {
  const input = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  const rawPeriod = Number(input.clockPeriodNs);
  const period = Number.isFinite(rawPeriod) ? Math.min(1e6, Math.max(0.05, Math.round(rawPeriod * 1000) / 1000)) : 1;
  const rawEnd = Number(input.endNs);
  const end = Number.isFinite(rawEnd) ? Math.min(1e7, Math.max(period, Math.round(rawEnd * 1000) / 1000)) : Math.max(period, 100);
  const delaysNs: Record<string, number> = {};
  if (input.delaysNs && typeof input.delaysNs === 'object' && !Array.isArray(input.delaysNs)) {
    for (const [type, rawDelay] of Object.entries(input.delaysNs as Record<string, unknown>)) {
      const delay = Number(rawDelay);
      if (!type || !Number.isFinite(delay) || delay < 0 || delay > 1e6) continue;
      delaysNs[type] = Math.round(delay * 1000) / 1000;
    }
  }
  return { clockPeriodNs: period, endNs: end, delaysNs };
}

function normalizeLint(raw: unknown): LintSettings {
  const input = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  const mode = input.mode === 'quick' ? 'quick' : 'full';
  const preset = input.preset === 'default' || input.preset === 'all' ? input.preset : 'strict';
  return { mode, preset, extra: typeof input.extra === 'string' ? input.extra.trim() : '' };
}

function normalizeSynthesis(raw: unknown): SynthesisSettings {
  const input = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  return {
    template: typeof input.template === 'string' && input.template.trim() ? input.template.trim() : 'rtl-debug',
    script: typeof input.script === 'string' ? input.script : '',
    top: typeof input.top === 'string' ? input.top.trim() : '',
  };
}

function normalizeDebug(raw: unknown): DebugSettings {
  const input = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  const breakpoints: BreakpointInput[] = [];
  const seen = new Set<string>();
  if (Array.isArray(input.breakpoints)) {
    for (const item of input.breakpoints) {
      if (!item || typeof item !== 'object') continue;
      const bp = item as Record<string, unknown>;
      if (typeof bp.file !== 'string') continue;
      const file = toPosix(bp.file).replace(/^\.\//, '').replace(/^\/+/, '');
      const line = Number(bp.line);
      if (!file || !Number.isInteger(line) || line <= 0) continue;
      const key = `${file}:${line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const condition = typeof bp.condition === 'string' && bp.condition.trim() ? bp.condition.trim() : undefined;
      const logMessage = typeof bp.logMessage === 'string' && bp.logMessage.trim() ? bp.logMessage.trim() : undefined;
      breakpoints.push({ file, line, ...(condition ? { condition } : {}), ...(logMessage ? { logMessage } : {}) });
    }
  }
  const watchpoints: WatchpointInput[] = [];
  const seenWp = new Set<string>();
  if (Array.isArray(input.watchpoints)) {
    for (const item of input.watchpoints) {
      let name = '';
      let condition: string | undefined;
      if (typeof item === 'string') {
        name = item.trim();
      } else if (item && typeof item === 'object') {
        const wp = item as Record<string, unknown>;
        name = typeof wp.name === 'string' ? wp.name.trim() : '';
        condition = typeof wp.condition === 'string' && wp.condition.trim() ? wp.condition.trim() : undefined;
      }
      if (!name || seenWp.has(name)) continue;
      seenWp.add(name);
      watchpoints.push({ name, ...(condition ? { condition } : {}) });
    }
  }
  return {
    breakpoints,
    watches: stringArray(input.watches),
    ...(watchpoints.length ? { watchpoints } : {}),
  };
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function normalizeConfig(raw: unknown, fallbackName: string): ProjectConfig {
  const input = (raw && typeof raw === 'object') ? raw as Record<string, unknown> : {};
  const standard: Standard = String(input.standard) === '2001' ? '2001' : '2005';
  const depth = Number(input.vcdDepth);
  return {
    name: typeof input.name === 'string' && input.name.trim() ? input.name.trim() : fallbackName,
    standard,
    top: typeof input.top === 'string' ? input.top.trim() : '',
    files: stringArray(input.files).map(f => toPosix(f).replace(/^\.\//, '')),
    includes: stringArray(input.includes).map(f => toPosix(f).replace(/^\.\//, '')),
    defines: stringArray(input.defines),
    plusargs: stringArray(input.plusargs),
    autoVcd: input.autoVcd !== false,
    vcdDepth: Number.isInteger(depth) && depth >= 0 ? depth : 0,
    synthesis: normalizeSynthesis(input.synthesis),
    lint: normalizeLint(input.lint),
    timing: normalizeTiming(input.timing),
    debug: normalizeDebug(input.debug),
    referenceVcd: typeof input.referenceVcd === 'string' ? input.referenceVcd.trim() : '',
  };
}

async function scanDir(root: string, rel: string, tree: FileNode[], sources: string[]): Promise<void> {
  const dir = rel ? path.join(root, rel) : root;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  entries.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name, 'en');
  });
  for (const entry of entries) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const childRel = rel ? `${rel}/${entry.name}` : entry.name;
    const full = path.join(root, childRel);
    if (entry.isDirectory()) {
      const children: FileNode[] = [];
      const before = sources.length;
      await scanDir(root, childRel, children, sources);
      // Only show directories that contain Verilog files.
      if (sources.length > before || children.length) tree.push({ name: entry.name, relPath: childRel, type: 'dir', children });
    } else if (entry.isFile()) {
      let isFile = isVerilogFile(entry.name);
      if (!isFile) {
        // Also include symlinked files.
        try {
          const st = await fs.stat(full);
          isFile = st.isFile() && isVerilogFile(entry.name);
        } catch { isFile = false; }
      }
      if (!isFile) continue;
      tree.push({ name: entry.name, relPath: childRel, type: 'file' });
      sources.push(childRel);
    }
  }
}

export async function scanProjectTree(root: string): Promise<{ files: FileNode[]; verilogFiles: string[] }> {
  const files: FileNode[] = [];
  const sources: string[] = [];
  await scanDir(root, '', files, sources);
  sources.sort((a, b) => a.localeCompare(b, 'en'));
  return { files, verilogFiles: sources };
}

export async function discoverModules(root: string, verilogFiles: string[]): Promise<string[]> {
  const modules: string[] = [];
  const seen = new Set<string>();
  for (const rel of verilogFiles) {
    let text: string;
    try {
      text = await fs.readFile(path.join(root, rel), 'utf8');
    } catch {
      continue;
    }
    // Strip block comments and line comments roughly so commented modules are ignored.
    const cleaned = text.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/\/\/[^\n]*/g, '');
    for (const match of cleaned.matchAll(/\b(?:module|macromodule)\s+([A-Za-z_][A-Za-z0-9_$]*)/g)) {
      if (!seen.has(match[1])) {
        seen.add(match[1]);
        modules.push(match[1]);
      }
    }
  }
  return modules;
}

export function pickDefaultTop(modules: string[]): string {
  if (modules.length === 0) return '';
  const candidates = modules.filter(m => /^(tb|testbench|sim)(_|$)/i.test(m) || /(_tb|_testbench|_test)$/i.test(m));
  const namedTb = candidates.find(m => /^tb$/i.test(m)) ?? candidates[0];
  if (namedTb) return namedTb;
  return '';
}

function readJsonProxy<T>(value: unknown): T | null {
  if (!value || typeof value !== 'object') return null;
  return value as T;
}

export async function loadProject(rootInput: string): Promise<ProjectData> {
  const root = path.resolve(rootInput);
  const stat = await fs.stat(root).catch(() => null);
  if (!stat || !stat.isDirectory()) throw new Error(`项目目录不存在：${root}`);

  const configPath = path.join(root, CONFIG_FILE);
  let rawConfig: unknown = null;
  let hasProjectFile = false;
  try {
    const text = await fs.readFile(configPath, 'utf8');
    rawConfig = JSON.parse(text);
    hasProjectFile = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      // Malformed ivstudio.json: keep defaults but do not overwrite the file until the user saves.
      hasProjectFile = true;
    }
  }

  const { files, verilogFiles } = await scanProjectTree(root);
  const modules = await discoverModules(root, verilogFiles);
  const config = normalizeConfig(rawConfig, path.basename(root));
  if (!config.top && !hasProjectFile) config.top = pickDefaultTop(modules);
  // Drop explicit file entries that no longer exist or are outside the project.
  config.files = config.files.filter(rel => {
    try { safeResolve(root, rel); return true; } catch { return false; }
  });
  const validSet = new Set(verilogFiles);
  config.files = config.files.filter(rel => validSet.has(rel));

  return {
    root,
    name: config.name || path.basename(root),
    config,
    files,
    verilogFiles,
    modules,
    hasProjectFile,
  };
}

export async function saveProjectConfig(root: string, config: ProjectConfig, verilogFiles: string[], modules: string[]): Promise<ProjectData> {
  const normalized = normalizeConfig(config, path.basename(root));
  if (!normalized.top) normalized.top = pickDefaultTop(modules);
  await fs.writeFile(path.join(root, CONFIG_FILE), JSON.stringify(normalized, null, 2) + '\n', 'utf8');
  const { files, verilogFiles: scanned } = await scanProjectTree(root);
  const discoveredModules = await discoverModules(root, scanned);
  return {
    root,
    name: normalized.name || path.basename(root),
    config: normalized,
    files,
    verilogFiles: scanned,
    modules: discoveredModules,
    hasProjectFile: true,
  };
}

export async function readProjectFile(root: string, relPath: string): Promise<string> {
  return fs.readFile(safeResolve(root, relPath), 'utf8');
}

export async function writeProjectFile(root: string, relPath: string, text: string): Promise<void> {
  const target = safeResolve(root, relPath);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, text, 'utf8');
}

export async function createProjectFile(root: string, relPath: string, text = ''): Promise<void> {
  const normalized = toPosix(relPath).replace(/^\.\//, '').replace(/^\/+/, '');
  if (!isVerilogFile(normalized)) throw new Error('只能新建 .v 或 .vh 文件');
  const target = safeResolve(root, normalized);
  await fs.mkdir(path.dirname(target), { recursive: true });
  try {
    await fs.writeFile(target, text, { encoding: 'utf8', flag: 'wx' });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`文件已存在：${normalized}`);
    throw error;
  }
}

function normalizeProjectRel(relPath: string): string {
  const normalized = toPosix(relPath).replace(/^\.\//, '').replace(/^\/+/, '');
  if (!normalized) throw new Error('路径不能为空');
  return normalized;
}

export async function renameProjectFile(root: string, oldInput: string, newInput: string): Promise<void> {
  const oldRel = normalizeProjectRel(oldInput);
  const newRel = normalizeProjectRel(newInput);
  if (!isVerilogFile(oldRel) || !isVerilogFile(newRel)) throw new Error('只能重命名 .v 或 .vh 文件');
  const oldAbs = safeResolve(root, oldRel);
  const newAbs = safeResolve(root, newRel);
  if (oldAbs === newAbs) return;
  const oldStat = await fs.stat(oldAbs).catch(() => null);
  if (!oldStat || !oldStat.isFile()) throw new Error(`文件不存在：${oldRel}`);
  const targetStat = await fs.stat(newAbs).catch(() => null);
  if (targetStat) throw new Error(`目标文件已存在：${newRel}`);
  await fs.mkdir(path.dirname(newAbs), { recursive: true });
  await fs.rename(oldAbs, newAbs);
  // Keep explicit file order/config in sync when it referenced the old path.
  const configPath = path.join(root, CONFIG_FILE);
  try {
    const raw = JSON.parse(await fs.readFile(configPath, 'utf8')) as Record<string, unknown>;
    let changed = false;
    if (Array.isArray(raw.files)) {
      raw.files = raw.files.map(item => {
        if (typeof item !== 'string') return item;
        if (normalizeProjectRel(item) === oldRel) { changed = true; return newRel; }
        return item;
      });
    }
    const debug = raw.debug && typeof raw.debug === 'object' ? raw.debug as Record<string, unknown> : undefined;
    if (debug && Array.isArray(debug.breakpoints)) {
      debug.breakpoints = debug.breakpoints.map(item => {
        if (!item || typeof item !== 'object') return item;
        const bp = item as Record<string, unknown>;
        if (typeof bp.file === 'string' && normalizeProjectRel(bp.file) === oldRel) {
          changed = true;
          return { ...bp, file: newRel };
        }
        return item;
      });
    }
    if (changed) await fs.writeFile(configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  } catch { /* optional config update */ }
}

export async function deleteProjectFile(root: string, input: string): Promise<void> {
  const rel = normalizeProjectRel(input);
  if (!isVerilogFile(rel)) throw new Error('只能删除 .v 或 .vh 文件');
  const abs = safeResolve(root, rel);
  const st = await fs.stat(abs).catch(() => null);
  if (!st || !st.isFile()) throw new Error(`文件不存在：${rel}`);
  await fs.unlink(abs);
  const configPath = path.join(root, CONFIG_FILE);
  try {
    const raw = JSON.parse(await fs.readFile(configPath, 'utf8')) as Record<string, unknown>;
    const debug = raw.debug && typeof raw.debug === 'object' ? raw.debug as Record<string, unknown> : undefined;
    if (debug && Array.isArray(debug.breakpoints)) {
      const next = debug.breakpoints.filter(item => {
        if (!item || typeof item !== 'object') return false;
        const bp = item as Record<string, unknown>;
        return !(typeof bp.file === 'string' && normalizeProjectRel(bp.file) === rel);
      });
      if (next.length !== debug.breakpoints.length) {
        debug.breakpoints = next;
        await fs.writeFile(configPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
      }
    }
  } catch { /* optional config update */ }
}

/** Compile inputs: explicit config.files, else all discovered .v files sorted. */
export function compileFileList(config: ProjectConfig, verilogFiles: string[]): string[] {
  if (config.files.length) return config.files.filter(f => f.toLowerCase().endsWith('.v'));
  return verilogFiles.filter(f => f.toLowerCase().endsWith('.v'));
}

// Exported for tests.
export { normalizeConfig, normalizeTiming, readJsonProxy, fsConstants };
