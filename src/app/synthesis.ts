/*
 * Yosys synthesis script generation, diagnostics parsing and netlist stats.
 * Pure TypeScript (no Node/DOM imports) so both main and renderer can use it.
 */
import type { Diagnostic, SynthCellType, SynthStats } from './protocol';

export interface SynthTemplate {
  id: string;
  label: string;
  description: string;
}

export const SYNTH_TEMPLATES: SynthTemplate[] = [
  { id: 'rtl-debug', label: 'RTL · 信号调试', description: '保留层次与可读的 RTL 运算单元，保留源码信号名，适合对照源码调试。' },
  { id: 'rtl-mem', label: 'RTL · 保留存储器', description: '保留 $mem 存储器单元不展开为触发器，适合在 QIS 中查看与编辑 RAM/ROM。' },
  { id: 'rtl-opt', label: 'RTL · 深度优化', description: '执行 memory_map 与 opt -full，简化组合逻辑，但仍保留 RTL 运算单元。' },
  { id: 'gate-std', label: '门级 · 标准综合（无 ABC）', description: '执行 synth -noabc -nofsm，映射为内部逻辑门与触发器，适合快速网表仿真。' },
  { id: 'gate-abc', label: '门级 · ABC 映射', description: '执行 synth -nofsm（含 ABC），映射为 ABC 优化后的门级网表。' },
  { id: 'gate-area', label: '门级 · 面积优先', description: '共享运算器并优化面积（share -aggressive、alumacc、ABC）。' },
  { id: 'gate-timing', label: '门级 · 时序优先', description: '使用 ABC balance/rewrite/refactor 平衡组合逻辑，并输出最长拓扑路径。' },
  { id: 'gate-arith', label: '门级 · 算术优化', description: '使用 alumacc、maccmap 与 ABC 优化多操作数加法和乘加结构。' },
  { id: 'lut4', label: 'LUT4 估算', description: '在门级网表上执行 abc -lut 4，统计 LUT4 数量，可用于资源估算。' },
];

export function synthTemplate(id: string): SynthTemplate {
  return SYNTH_TEMPLATES.find(t => t.id === id) ?? SYNTH_TEMPLATES[0];
}

/** Quote an argument for the Yosys command parser. */
export function quoteYosys(value: string): string {
  if (/["\\;\r\n\0]/.test(value)) throw new Error(`参数包含 Yosys 脚本不支持的字符：${value}`);
  return `"${value}"`;
}

export interface SynthesisScriptInputs {
  template: string;
  top: string;
  files: string[];
  includes: string[];
  defines: string[];
}

/** Commands after hierarchy for each built-in template. */
export function templateCommands(template: string): string[] {
  switch (template) {
    case 'rtl-mem':
      return ['proc', 'write_json .ivstudio_source.json', 'opt -keepdc', 'memory_collect', 'opt -keepdc', 'check', 'stat'];
    case 'rtl-opt':
      return ['proc', 'memory_map', 'opt -full'];
    case 'gate-std':
      return ['synth -noabc -nofsm', 'opt_clean', 'check', 'stat', 'ltp -noff'];
    case 'gate-abc':
      return ['synth -nofsm', 'opt_clean', 'check', 'stat', 'ltp -noff'];
    case 'gate-area':
      return [
        'opt', 'fsm', 'opt', 'wreduce', 'opt', 'share -aggressive', 'opt -full',
        'alumacc', 'memory', 'opt', 'techmap', 'opt -full', 'abc', 'opt_clean',
        'check', 'stat',
      ];
    case 'gate-timing':
      return [
        'opt', 'fsm', 'opt', 'wreduce', 'opt', 'alumacc', 'memory', 'opt', 'techmap',
        'opt -full', 'ltp -noff',
        'abc -g simple -script +strash;balance;rewrite;refactor;balance;map',
        'opt_clean', 'check', 'stat', 'ltp -noff',
      ];
    case 'gate-arith':
      return [
        'opt', 'fsm', 'opt', 'wreduce', 'opt', 'alumacc', 'maccmap', 'memory', 'opt',
        'techmap', 'opt -full', 'ltp -noff', 'abc', 'opt_clean', 'check', 'stat', 'ltp -noff',
      ];
    case 'lut4':
      return [
        'synth -noabc -nofsm', 'abc -lut 4', 'opt_clean', 'check', 'stat', 'ltp -noff',
      ];
    case 'rtl-debug':
    default:
      return [
        'proc', 'opt -keepdc', 'memory_map', 'opt -keepdc',
        'setattr -set keep 1 w:*', 'check', 'stat',
      ];
  }
}

/** Generate a complete Yosys script (read_verilog ... hierarchy ... template ... write_json design.json). */
export function buildSynthesisScript(inputs: SynthesisScriptInputs): string {
  const { template, top, files, includes, defines } = inputs;
  if (!top || !/^[A-Za-z_\\][A-Za-z0-9_$]*$/.test(top)) {
    throw new Error(`顶层模块名无效：${top || '（空）'}`);
  }
  if (!files.length) throw new Error('没有可综合的 .v 文件');
  const read = ['read_verilog', '-defer'];
  for (const include of includes) read.push(`-I${quoteYosys(include)}`);
  for (const define of defines) read.push(`-D${quoteYosys(define)}`);
  for (const file of files) read.push(quoteYosys(file));
  const lines = [
    read.join(' '),
    `hierarchy -check -top ${top}`,
    ...templateCommands(template),
  ];
  if (template !== 'rtl-debug' && !lines.includes('stat')) lines.push('stat');
  lines.push('write_json design.json');
  return lines.join('\n') + '\n';
}

/** The script must produce design.json for the IDE to read the netlist. */
export function validateSynthesisScript(script: string): string | undefined {
  if (!script.trim()) return '综合脚本为空';
  if (!/^\s*write_json\s+["']?design\.json["']?\s*(?:;.*)?$/m.test(script)) {
    return '综合脚本必须包含一行「write_json design.json」以输出网表';
  }
  return undefined;
}

/** Heuristic: testbench-like files are normally not synthesizable. */
export function isTestbenchFile(relPath: string): boolean {
  const lower = relPath.toLowerCase().replace(/\\/g, '/');
  const parts = lower.split('/');
  const base = parts.pop() ?? lower;
  if (parts.some(part => part === 'tb' || part === 'test' || part === 'tests' || part === 'sim' || part === 'simulation')) return true;
  if (/^(tb_|test_|sim_|iv_tb_)/.test(base)) return true;
  if (/(_tb|_test|_sim|_testbench)\.v$/.test(base)) return true;
  return base === 'tb.v' || base === 'testbench.v';
}

/**
 * Files passed to Yosys: explicit config.files, else all discovered .v files.
 * Testbench-like files are excluded when at least one design file remains;
 * Yosys cannot parse some simulation-only constructs (e.g. "forever") and
 * uninstantiated testbenches are not needed for synthesis.
 */
export function synthesisInputFiles(configFiles: string[], verilogFiles: string[]): string[] {
  const explicit = configFiles.filter(f => f.toLowerCase().endsWith('.v'));
  const base = explicit.length ? explicit : verilogFiles.filter(f => f.toLowerCase().endsWith('.v'));
  const filtered = base.filter(f => !isTestbenchFile(f));
  return filtered.length ? filtered : base;
}

/** Pick a sensible default synthesis top: prefer a module that is not a testbench. */
export function pickSynthesisTop(modules: string[], simulationTop: string): string {
  const isTestbench = (m: string) => /^(tb|testbench|sim)([_\d]|$)/i.test(m) || /(_tb|_testbench|_test)$/i.test(m);
  const nonTb = modules.filter(m => !isTestbench(m));
  if (!nonTb.length) return simulationTop || modules[0] || '';
  if (simulationTop && nonTb.includes(simulationTop)) return simulationTop;
  return nonTb[0];
}

function mapYosysFile(fileRaw: string, overlayRoot: string): string {
  const cleaned = fileRaw.trim().replace(/^["']|["']$/g, '');
  if (!cleaned) return '';
  // Yosys prints paths as given on the command line (relative to its cwd).
  let rel = cleaned.replace(/\\/g, '/');
  const overlay = overlayRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (rel.startsWith(overlay + '/')) rel = rel.slice(overlay.length + 1);
  rel = rel.replace(/^\.\//, '');
  return rel;
}

/** Parse ERROR/Warning lines from a Yosys log into IDE diagnostics. */
export function parseYosysDiagnostics(log: string, overlayRoot: string): Diagnostic[] {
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
    // e.g. "bad.v:2: ERROR: syntax error, unexpected ';'"
    let match = /^(.*?):(\d+):\s*(ERROR|Warning|error|warning):\s*(.*)$/.exec(line);
    if (match) {
      const severity = /^error/i.test(match[3]) ? 'error' : 'warning';
      push({
        file: mapYosysFile(match[1], overlayRoot),
        line: Number(match[2]),
        severity,
        message: match[4].trim(),
        source: 'yosys',
      });
      continue;
    }
    // e.g. "ERROR: Can't open include file `defs.vh'!"
    match = /^(ERROR|Warning|error|warning):\s*(.*)$/.exec(line);
    if (match) {
      const severity = /^error/i.test(match[1]) ? 'error' : 'warning';
      const message = match[2].trim();
      if (!message) continue;
      // Sometimes the message itself starts with "file.v:12: ..."
      const located = /^(.*?):(\d+):\s*(.*)$/.exec(message);
      if (located) {
        push({
          file: mapYosysFile(located[1], overlayRoot),
          line: Number(located[2]),
          severity,
          message: located[3].trim(),
          source: 'yosys',
        });
      } else {
        push({ file: '', line: 0, severity, message, source: 'yosys' });
      }
    }
  }
  return diagnostics;
}

type JsonObject = Record<string, unknown>;

interface JsonCell {
  type?: unknown;
  parameters?: Record<string, unknown>;
}

interface JsonModule {
  cells?: Record<string, JsonCell>;
  netnames?: Record<string, { bits?: unknown[] }>;
}

function paramNumber(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text);
  if (/^[01xz]+$/i.test(text)) {
    if (/[xz]/i.test(text)) return undefined;
    return Number.parseInt(text, 2);
  }
  if (/^\d+'b[01xz]+$/i.test(text)) {
    const bits = text.slice(text.indexOf("'") + 2);
    if (/[xz]/i.test(bits)) return undefined;
    return Number.parseInt(bits, 2);
  }
  return undefined;
}

function isFfType(type: string): boolean {
  return /DFF|DLATCH/i.test(type);
}

function isLutType(type: string): boolean {
  return /LUT/i.test(type);
}

/** Compute resource statistics from a Yosys JSON netlist. */
export function computeNetlistStats(jsonText: string, top: string): SynthStats {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText);
  } catch (error) {
    throw new Error(`无法解析 Yosys 网表 JSON：${(error as Error).message}`);
  }
  const modules = (parsed as JsonObject)?.modules;
  if (!modules || typeof modules !== 'object') throw new Error('Yosys 网表 JSON 缺少 modules');
  const mods = modules as Record<string, JsonModule>;
  if (!mods[top]) throw new Error(`网表中未找到顶层模块：${top}`);

  const memo = new Map<string, Map<string, number>>();
  const memoryBitsMemo = new Map<string, number>();
  const visiting = new Set<string>();
  const countsFor = (name: string): Map<string, number> => {
    const cached = memo.get(name);
    if (cached) return cached;
    if (visiting.has(name)) throw new Error(`模块递归实例化：${name}`);
    visiting.add(name);
    const counts = new Map<string, number>();
    const mod = mods[name] ?? {};
    for (const cell of Object.values(mod.cells ?? {})) {
      const type = typeof cell.type === 'string' ? cell.type : '';
      if (!type) continue;
      if (mods[type]) {
        // Submodule instance: recursively add its primitive cells.
        for (const [t, n] of countsFor(type)) counts.set(t, (counts.get(t) ?? 0) + n);
      } else {
        counts.set(type, (counts.get(type) ?? 0) + 1);
      }
    }
    visiting.delete(name);
    memo.set(name, counts);
    return counts;
  };

  // Memory bits only make sense for primitive memory cells; expand hierarchy
  // for the count as well.
  const memoryBitsFor = (name: string): number => {
    const cached = memoryBitsMemo.get(name);
    if (cached !== undefined) return cached;
    let bits = 0;
    const mod = mods[name] ?? {};
    for (const cell of Object.values(mod.cells ?? {})) {
      const type = typeof cell.type === 'string' ? cell.type : '';
      if (mods[type]) { bits += memoryBitsFor(type); continue; }
      if (/^\$mem/i.test(type)) {
        const params = cell.parameters ?? {};
        const width = paramNumber(params.WIDTH ?? params.width);
        const size = paramNumber(params.SIZE ?? params.size);
        if (width && size) bits += width * size;
      }
    }
    memoryBitsMemo.set(name, bits);
    return bits;
  };

  const topCounts = countsFor(top);
  let cells = 0;
  let ffCount = 0;
  let lutCount = 0;
  const cellTypes: SynthCellType[] = [];
  for (const [type, count] of topCounts) {
    cells += count;
    if (isFfType(type)) ffCount += count;
    if (isLutType(type)) lutCount += count;
    cellTypes.push({ type, count });
  }
  cellTypes.sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));

  const topModule = mods[top];
  let wireBits = 0;
  for (const net of Object.values(topModule.netnames ?? {})) {
    if (Array.isArray(net.bits)) wireBits += net.bits.length;
  }

  return {
    top,
    modules: Object.keys(mods).length,
    cells,
    wireBits,
    ffCount,
    lutCount,
    memoryBits: memoryBitsFor(top),
    cellTypes,
  };
}
