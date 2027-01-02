/*
 * Pure Markdown module documentation and Verilog header comment generator.
 * Uses the lightweight project index (verilog-index.ts) so it works offline
 * without invoking any external tool.
 */
import {
  modulePortsInOrder,
  type ProjectIndex,
  type SymbolInfo,
} from './verilog-index';

export interface ModuleDocPort {
  name: string;
  direction: 'input' | 'output' | 'inout';
  rangeText?: string;
  /** Numeric width when the range is a literal `[msb:lsb]`, else undefined. */
  width?: number;
  type: string;
  description: string;
}

export interface ModuleDocParameter {
  name: string;
  kind: 'parameter' | 'localparam';
  rangeText?: string;
  defaultValue?: string;
  signed: boolean;
  description: string;
}

export interface ModuleDocInstance {
  name: string;
  moduleType: string;
}

export interface ModuleDoc {
  name: string;
  file: string;
  line: number;
  description: string;
  ports: ModuleDocPort[];
  parameters: ModuleDocParameter[];
  localparams: ModuleDocParameter[];
  instances: ModuleDocInstance[];
}

export interface ModuleDocOptions {
  /** Optional module description override (defaults to the placeholder `待补充`). */
  description?: string;
  /** Optional per-port descriptions keyed by port name. */
  portDescriptions?: Record<string, string>;
  /** Optional per-parameter descriptions keyed by parameter name. */
  parameterDescriptions?: Record<string, string>;
}

const DESCRIPTION_PLACEHOLDER = '待补充';

/** Parse a literal vector range like `[7:0]` into its bit width. */
export function rangeWidthFromText(rangeText: string | undefined): number | undefined {
  if (!rangeText) return undefined;
  const match = /^\[\s*(-?\d+)\s*:\s*(-?\d+)\s*\]$/.exec(rangeText.trim());
  if (!match) return undefined;
  const msb = Number(match[1]);
  const lsb = Number(match[2]);
  if (!Number.isInteger(msb) || !Number.isInteger(lsb)) return undefined;
  return Math.abs(msb - lsb) + 1;
}

function cleanText(value: string | undefined): string {
  const trimmed = (value ?? '').trim();
  return trimmed || DESCRIPTION_PLACEHOLDER;
}

function portTypeLabel(symbol: SymbolInfo): string {
  const parts: string[] = [];
  const detail = (symbol.detail ?? '').trim();
  if (detail && detail !== '参数') parts.push(detail);
  else parts.push('wire');
  if (symbol.signed) parts.push('signed');
  return parts.join(' ');
}

function parameterDescription(symbol: SymbolInfo): string {
  return symbol.detail && symbol.detail !== '参数' ? cleanText(symbol.detail) : cleanText(undefined);
}

/** Collect documentation data for a single indexed module. */
export function collectModuleDoc(
  index: ProjectIndex,
  moduleName: string,
  options: ModuleDocOptions = {},
): ModuleDoc | null {
  const mod = index.modules.get(moduleName);
  if (!mod) return null;
  const portDescriptions = options.portDescriptions ?? {};
  const parameterDescriptions = options.parameterDescriptions ?? {};
  const ports: ModuleDocPort[] = modulePortsInOrder(index, moduleName).map(symbol => {
    const rangeText = symbol.rangeText?.trim() || undefined;
    const width = rangeWidthFromText(rangeText);
    return {
      name: symbol.name,
      direction: symbol.direction ?? 'input',
      ...(rangeText ? { rangeText } : {}),
      ...(width !== undefined ? { width } : {}),
      type: portTypeLabel(symbol),
      description: cleanText(portDescriptions[symbol.name] ?? symbol.docComment),
    };
  });
  const parameters: ModuleDocParameter[] = [];
  const localparams: ModuleDocParameter[] = [];
  const seen = new Set<string>();
  const parameterSymbols = [...mod.symbols.values()]
    .filter(symbol => symbol.moduleName === moduleName && (symbol.kind === 'parameter' || symbol.kind === 'localparam'))
    .sort((a, b) => a.line - b.line || a.column - b.column);
  for (const symbol of parameterSymbols) {
    const key = `${symbol.kind}:${symbol.name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const defaultValue = symbol.parameterValue?.trim() || undefined;
    const entry: ModuleDocParameter = {
      name: symbol.name,
      kind: symbol.kind === 'localparam' ? 'localparam' : 'parameter',
      ...(symbol.rangeText?.trim() ? { rangeText: symbol.rangeText.trim() } : {}),
      ...(defaultValue ? { defaultValue } : {}),
      signed: symbol.signed === true,
      description: cleanText(parameterDescriptions[symbol.name] ?? symbol.docComment ?? parameterDescription(symbol)),
    };
    if (entry.kind === 'localparam') localparams.push(entry);
    else parameters.push(entry);
  }
  const instances: ModuleDocInstance[] = [...mod.symbols.values()]
    .filter(symbol => symbol.moduleName === moduleName && symbol.kind === 'instance')
    .sort((a, b) => a.line - b.line || a.column - b.column)
    .map(symbol => ({ name: symbol.name, moduleType: symbol.detail?.trim() || '?' }));
  return {
    name: mod.name,
    file: mod.file,
    line: mod.line,
    description: cleanText(options.description ?? mod.docComment),
    ports,
    parameters,
    localparams,
    instances,
  };
}

function escapeTableCellText(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '\\' && value[i + 1] === '|') {
      out += '\\|';
      i += 1;
      continue;
    }
    if (ch === '|') {
      out += '\\|';
      continue;
    }
    out += ch;
  }
  return out;
}

function mdCell(value: string): string {
  const clean = escapeTableCellText(value.replace(/\r?\n/g, ' ')).trim();
  return clean || '—';
}

function mdCode(value: string | undefined): string {
  const clean = escapeTableCellText((value ?? '').replace(/\r?\n/g, ' ')).trim();
  if (!clean) return '—';
  if (!clean.includes('`')) return `\`${clean}\``;
  return `\`\` ${clean} \`\``;
}

function rangeLabel(port: ModuleDocPort): string {
  if (!port.rangeText) return '1 位';
  if (port.width !== undefined) return `${port.rangeText}（${port.width} 位）`;
  return port.rangeText;
}

function parameterRows(params: ModuleDocParameter[]): string[] {
  if (!params.length) return ['（无）'];
  const rows = [
    '| 参数 | 类型 | 范围 | 默认值 | 说明 |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const param of params) {
    const type = `${param.kind}${param.signed ? ' signed' : ''}`;
    rows.push(`| ${mdCode(param.name)} | ${mdCell(type)} | ${mdCode(param.rangeText)} | ${mdCode(param.defaultValue)} | ${mdCell(param.description)} |`);
  }
  return rows;
}

/** Render a single module as Markdown. Ends with a trailing newline. */
export function renderModuleMarkdown(doc: ModuleDoc): string {
  const lines: string[] = [];
  lines.push(`# 模块 ${mdCode(doc.name)}`);
  lines.push('');
  lines.push(`- 文件：${mdCode(`${doc.file}:${doc.line}`)}`);
  lines.push(`- 端口：${doc.ports.length} 个`);
  lines.push(`- 参数：${doc.parameters.length} 个`);
  if (doc.localparams.length) lines.push(`- 局部参数：${doc.localparams.length} 个`);
  if (doc.instances.length) lines.push(`- 子模块实例：${doc.instances.length} 个`);
  lines.push('');
  lines.push('## 参数');
  lines.push('');
  lines.push(...parameterRows(doc.parameters));
  lines.push('');
  if (doc.localparams.length) {
    lines.push('## 局部参数');
    lines.push('');
    lines.push(...parameterRows(doc.localparams));
    lines.push('');
  }
  lines.push('## 端口');
  lines.push('');
  if (!doc.ports.length) {
    lines.push('（无端口）');
  } else {
    lines.push('| 端口 | 方向 | 位宽/范围 | 类型 | 说明 |');
    lines.push('| --- | --- | --- | --- | --- |');
    for (const port of doc.ports) {
      lines.push(`| ${mdCode(port.name)} | ${mdCell(port.direction)} | ${mdCell(rangeLabel(port))} | ${mdCell(port.type)} | ${mdCell(port.description)} |`);
    }
  }
  lines.push('');
  if (doc.instances.length) {
    lines.push('## 子模块实例');
    lines.push('');
    lines.push('| 实例 | 模块类型 |');
    lines.push('| --- | --- |');
    for (const instance of doc.instances) {
      lines.push(`| ${mdCode(instance.name)} | ${mdCode(instance.moduleType)} |`);
    }
    lines.push('');
  }
  lines.push('## 说明');
  lines.push('');
  lines.push(mdCell(doc.description));
  lines.push('');
  return lines.join('\n');
}

export interface ProjectDocsOptions {
  title?: string;
  /** Optional explicit module list; defaults to every module in the index. */
  moduleNames?: string[];
}

/** Render Markdown documentation for all modules (sorted by file/line/name). */
export function renderProjectMarkdown(index: ProjectIndex, options: ProjectDocsOptions = {}): string {
  const title = (options.title ?? '项目模块文档').trim() || '项目模块文档';
  const requested = options.moduleNames ? new Set(options.moduleNames) : null;
  const modules = [...index.modules.values()]
    .filter(mod => !requested || requested.has(mod.name))
    .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.name.localeCompare(b.name));
  const lines: string[] = [];
  lines.push(`# ${title}`);
  lines.push('');
  if (!modules.length) {
    lines.push('> 暂无模块。');
    lines.push('');
    return lines.join('\n');
  }
  lines.push(`共 ${modules.length} 个模块。`);
  lines.push('');
  lines.push('## 模块目录');
  lines.push('');
  for (const mod of modules) {
    lines.push(`- ${mdCode(mod.name)} — ${mdCode(`${mod.file}:${mod.line}`)}`);
  }
  lines.push('');
  for (const mod of modules) {
    const doc = collectModuleDoc(index, mod.name);
    if (!doc) continue;
    lines.push('---');
    lines.push('');
    lines.push(renderModuleMarkdown(doc).trimEnd());
    lines.push('');
  }
  return lines.join('\n');
}

/** Make arbitrary text safe inside a `/* ... *\/` Verilog block comment. */
export function sanitizeVerilogCommentText(text: string): string {
  return text
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\*\//g, '* /')
    .replace(/\/\*/g, '/ *')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Generate a Verilog-2005 block comment header summarizing a module. */
export function generateModuleHeaderComment(doc: ModuleDoc): string {
  const safe = sanitizeVerilogCommentText;
  const lines: string[] = ['/*'];
  if (doc.description && doc.description !== DESCRIPTION_PLACEHOLDER) {
    lines.push(` * ${safe(doc.description)}`);
    lines.push(' *');
  }
  lines.push(` * 模块：${safe(doc.name)}`);
  lines.push(` * 文件：${safe(doc.file)}:${doc.line}`);
  const params = [...doc.parameters, ...doc.localparams];
  if (params.length) {
    lines.push(' *');
    lines.push(' * 参数：');
    for (const param of params) {
      const range = param.rangeText ? ` ${safe(param.rangeText)}` : '';
      const value = param.defaultValue ? ` = ${safe(param.defaultValue)}` : '';
      const signed = param.signed ? ' signed' : '';
      const desc = param.description && param.description !== DESCRIPTION_PLACEHOLDER ? ` — ${safe(param.description)}` : '';
      lines.push(` *   - ${safe(param.name)} (${param.kind}${signed})${range}${value}${desc}`);
    }
  }
  lines.push(' *');
  lines.push(' * 端口：');
  if (!doc.ports.length) {
    lines.push(' *   （无端口）');
  } else {
    for (const port of doc.ports) {
      const range = port.rangeText ? ` ${safe(port.rangeText)}` : '';
      const desc = port.description && port.description !== DESCRIPTION_PLACEHOLDER ? ` — ${safe(port.description)}` : '';
      lines.push(` *   - ${port.direction} ${safe(port.type)}${range} ${safe(port.name)}${desc}`);
    }
  }
  if (doc.instances.length) {
    lines.push(' *');
    lines.push(' * 子模块实例：');
    for (const instance of doc.instances) {
      lines.push(` *   - ${safe(instance.moduleType)} ${safe(instance.name)}`);
    }
  }
  lines.push(' */');
  return lines.join('\n');
}

/** Insert a generated comment immediately before a 1-based source line. */
export function insertCommentBeforeLine(source: string, line: number, comment: string): string {
  const eol = source.includes('\r\n') ? '\r\n' : '\n';
  const lines = source.split(/\r?\n/);
  const index = Math.max(0, Math.min(lines.length, Math.trunc(line) - 1));
  const commentLines = comment.replace(/\r\n?/g, '\n').split('\n');
  lines.splice(index, 0, ...commentLines);
  return lines.join(eol);
}
