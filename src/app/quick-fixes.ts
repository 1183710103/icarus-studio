/*
 * Pure quick-fix planning for common Verilog-2005 issues, derived from the
 * lightweight project index. The renderer maps these plans onto Monaco
 * CodeActions/commands without duplicating path or edit calculations.
 */
import { rangeWidthFromText } from './module-docs';
import {
  isKeywordWord,
  isValidIdentifier,
  lexVerilog,
  type IndexedOccurrence,
  type ProjectIndex,
  type SymbolInfo,
} from './verilog-index';

export interface QuickFixRange {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export interface QuickFixOptions {
  index: ProjectIndex;
  file: string;
  source: string;
  range: QuickFixRange;
  /** Files known to exist, used to avoid suggesting overwrites. */
  existingFiles?: Iterable<string>;
}

export interface CreateFileQuickFix {
  kind: 'create-file';
  action: 'create-include' | 'create-module';
  title: string;
  file: string;
  targetPath: string;
  content: string;
  requiresConfirm: boolean;
  confirmMessage?: string;
  occurrence: IndexedOccurrence;
}

export interface DeclareWireQuickFix {
  kind: 'declare-wire';
  title: string;
  file: string;
  declaration: string;
  insertLine: number;
  insertColumn: number;
  text: string;
  occurrence: IndexedOccurrence;
}

export type QuickFix = CreateFileQuickFix | DeclareWireQuickFix;

function normalizeFileKey(file: string): string {
  return file.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

/** Normalize a project-relative path, rejecting escapes above the project root. */
export function normalizeProjectRelative(pathText: string): string | undefined {
  const clean = pathText.replace(/\\/g, '/').trim();
  if (!clean || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) return undefined;
  const out: string[] = [];
  for (const part of clean.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!out.length) return undefined;
      out.pop();
      continue;
    }
    out.push(part);
  }
  return out.length ? out.join('/') : undefined;
}

function dirname(relPath: string): string {
  const normalized = normalizeFileKey(relPath);
  const slash = normalized.lastIndexOf('/');
  return slash >= 0 ? normalized.slice(0, slash) : '';
}

export function resolveIncludeTargetPath(currentFile: string, includePath: string): string | undefined {
  const clean = includePath.replace(/\\/g, '/').trim();
  if (!clean || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) return undefined;
  const dir = dirname(currentFile);
  const target = normalizeProjectRelative(dir ? `${dir}/${clean}` : clean);
  if (!target || !/\.(v|vh)$/i.test(target)) return undefined;
  return target;
}

/** Choose a creation path for a missing module, preferring the current directory. */
export function suggestModuleFilePath(
  currentFile: string,
  moduleName: string,
  existingFiles: Iterable<string> = [],
): string {
  if (!isValidIdentifier(moduleName)) return '';
  const safeName = moduleName.replace(/[^A-Za-z0-9_$]/g, '_');
  const existing = new Set([...existingFiles].map(normalizeFileKey));
  const dir = dirname(currentFile);
  const topDir = dir.split('/')[0] ?? '';
  const inTestbenchDir = !!dir && /^(tb|test|tests|sim|bench)$/i.test(topDir);
  const hasRtlDir = [...existing].some(file => file.startsWith('rtl/'));
  if (dir && !inTestbenchDir) return `${dir}/${safeName}.v`;
  if (hasRtlDir) return `rtl/${safeName}.v`;
  if (dir) return `${dir}/${safeName}.v`;
  return `rtl/${safeName}.v`;
}

/** Generate a compilable module skeleton with placeholder port directions. */
export function generateModuleSkeleton(moduleName: string, portNames: string[] = []): string {
  const ports = [...new Set(portNames)].filter(isValidIdentifier);
  const lines = [`// 自动创建的模块骨架：${moduleName}`, `module ${moduleName} (`];
  if (ports.length) {
    ports.forEach((port, index) => {
      lines.push(`  input wire ${port}${index < ports.length - 1 ? ',' : ''}`);
    });
    lines.push('  // TODO: 按实际设计调整端口方向与位宽');
  } else {
    lines.push('  // TODO: 在此添加端口声明');
  }
  lines.push(');');
  lines.push(`  // TODO: 实现 ${moduleName}`);
  lines.push('endmodule');
  return lines.join('\n') + '\n';
}

function rangeOverlaps(occ: IndexedOccurrence, range: QuickFixRange): boolean {
  const startLine = Math.min(range.startLineNumber, range.endLineNumber);
  const endLine = Math.max(range.startLineNumber, range.endLineNumber);
  if (occ.line < startLine || occ.line > endLine) return false;
  if (startLine === endLine) {
    const startCol = Math.min(range.startColumn, range.endColumn);
    const endCol = Math.max(range.startColumn, range.endColumn);
    return occ.column <= endCol && occ.endColumn >= startCol;
  }
  if (occ.line === startLine) return occ.endColumn >= range.startColumn;
  if (occ.line === endLine) return occ.column <= range.endColumn;
  return true;
}

function findStatementEndOffset(source: string, from: number): number {
  let i = from;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    if (ch === '"') {
      i += 1;
      while (i < source.length) {
        if (source[i] === '\\') { i += 2; continue; }
        if (source[i] === '"') { i += 1; break; }
        i += 1;
      }
      continue;
    }
    if (ch === ';') return i;
    i += 1;
  }
  return source.length;
}

function collectInstancePortNames(
  index: ProjectIndex,
  file: string,
  source: string,
  occurrence: IndexedOccurrence,
): string[] {
  const moduleType = occurrence.moduleType ?? occurrence.name;
  const end = findStatementEndOffset(source, occurrence.end);
  const list = index.byFile.get(file) ?? [];
  const names: string[] = [];
  for (const occ of list) {
    if (occ.role !== 'portLabel') continue;
    if (occ.moduleType !== moduleType) continue;
    if (occ.start < occurrence.start || occ.start >= end) continue;
    if (!names.includes(occ.name)) names.push(occ.name);
  }
  return names;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function symbolRangeText(symbol: SymbolInfo): string | undefined {
  const range = symbol.rangeText?.trim();
  if (!range) return undefined;
  const width = rangeWidthFromText(range);
  if (width !== undefined) return range;
  return undefined;
}

function guessWireRange(
  index: ProjectIndex,
  file: string,
  occurrence: IndexedOccurrence,
  lines: string[],
): string | undefined {
  const line = lines[occurrence.line - 1] ?? '';
  // Part select on the same identifier: foo[7:0] -> [7:0].
  const after = line.slice(Math.max(0, occurrence.endColumn - 1));
  const slice = /^\s*\[(\d+)\s*:\s*(\d+)\]/.exec(after);
  if (slice) return `[${slice[1]}:${slice[2]}]`;

  // Connection to a known module port on the same line: .data(sig) -> port range.
  const portLabels = (index.byFile.get(file) ?? []).filter(occ =>
    occ.role === 'portLabel' && occ.line === occurrence.line && occ.targetKey);
  for (const label of portLabels) {
    const symbol = label.targetKey ? index.symbols.get(label.targetKey) : undefined;
    if (!symbol || symbol.kind !== 'port') continue;
    const range = symbolRangeText(symbol);
    if (!range) continue;
    const connection = new RegExp(`\\.${escapeRegExp(label.name)}\\s*\\(([^)]*)\\)`).exec(line);
    if (!connection) continue;
    const identifier = new RegExp(`(^|[^A-Za-z0-9_$])${escapeRegExp(occurrence.name)}([^A-Za-z0-9_$]|$)`);
    if (identifier.test(connection[1])) return range;
  }

  // Sized literal on the right-hand side: assign foo = 8'h00; -> [7:0].
  const literal = /(?:<=|=)\s*(\d+)\s*'[sS]?[bBoOdDhH]/.exec(after);
  if (literal) {
    const width = Number.parseInt(literal[1], 10);
    if (Number.isInteger(width) && width > 0) return `[${width - 1}:0]`;
  }
  return undefined;
}

function wireDeclaration(name: string, range: string | undefined): string {
  return range ? `wire ${range} ${name};` : `wire ${name};`;
}

function planWireDeclaration(
  index: ProjectIndex,
  file: string,
  source: string,
  occurrence: IndexedOccurrence,
  tokens: ReturnType<typeof lexVerilog>,
): DeclareWireQuickFix | undefined {
  const module = index.modules.get(occurrence.moduleName);
  if (!module || !isValidIdentifier(occurrence.name)) return undefined;
  if (!occurrence.moduleName || isKeywordWord(occurrence.name)) return undefined;
  if (occurrence.name.startsWith('$')) return undefined;
  const lines = source.split(/\r?\n/);
  const range = guessWireRange(index, file, occurrence, lines);
  const declaration = wireDeclaration(occurrence.name, range);

  const endmoduleToken = tokens.find(token =>
    token.kind === 'keyword' && token.text === 'endmodule' && token.line >= module.line);
  const endmoduleLine = endmoduleToken?.line;
  const limitLine = endmoduleLine ?? lines.length + 1;
  const declarationKinds = new Set([
    'port', 'wire', 'reg', 'integer', 'genvar', 'time', 'real', 'event',
    'parameter', 'localparam',
  ]);
  let lastDeclLine = 0;
  for (const symbol of module.symbols.values()) {
    if (!symbol.key.startsWith(`sym:${module.name}#`)) continue;
    if (!declarationKinds.has(symbol.kind)) continue;
    if (symbol.line < module.line || symbol.line >= limitLine) continue;
    lastDeclLine = Math.max(lastDeclLine, symbol.line);
  }

  let insertAfterLine = 0;
  if (lastDeclLine) {
    const semi = tokens.find(token => token.text === ';' && token.line >= lastDeclLine && token.line < limitLine);
    insertAfterLine = semi?.line ?? lastDeclLine;
  } else {
    const headerSemi = tokens.find(token => token.text === ';' && token.line >= module.line && token.line < limitLine);
    insertAfterLine = headerSemi?.line ?? 0;
  }

  let indent = '  ';
  if (lastDeclLine) {
    const matched = /^[ \t]*/.exec(lines[lastDeclLine - 1] ?? '')?.[0] ?? '';
    indent = matched || '  ';
  } else if (insertAfterLine > 0) {
    const matched = /^[ \t]*/.exec(lines[insertAfterLine - 1] ?? '')?.[0] ?? '';
    indent = matched || '  ';
  } else if (endmoduleLine) {
    const matched = /^[ \t]*/.exec(lines[endmoduleLine - 1] ?? '')?.[0] ?? '';
    indent = `${matched}  `;
  }

  let insertLine: number;
  let insertColumn: number;
  let text: string;
  if (insertAfterLine > 0) {
    if (insertAfterLine < lines.length) {
      insertLine = insertAfterLine + 1;
      insertColumn = 1;
      text = `${indent}${declaration}\n`;
    } else {
      const lastLine = lines[lines.length - 1] ?? '';
      insertLine = lines.length;
      insertColumn = lastLine.length + 1;
      text = `\n${indent}${declaration}\n`;
    }
  } else if (endmoduleLine) {
    insertLine = endmoduleLine;
    insertColumn = 1;
    text = `${indent}${declaration}\n`;
  } else {
    const lastLine = lines[lines.length - 1] ?? '';
    insertLine = lines.length;
    insertColumn = lastLine.length + 1;
    text = `\n${indent}${declaration}\n`;
  }
  return {
    kind: 'declare-wire',
    title: `在模块中声明 ${declaration.replace(/;$/, '')}`,
    file,
    declaration,
    insertLine,
    insertColumn,
    text,
    occurrence,
  };
}

/** Produce ordered quick-fix plans for the occurrences intersecting `range`. */
export function planQuickFixes(options: QuickFixOptions): QuickFix[] {
  const { index, file, source, range } = options;
  const existingFiles = new Set([...options.existingFiles ?? []].map(normalizeFileKey));
  const list = (index.byFile.get(file) ?? []).filter(occ => rangeOverlaps(occ, range));
  const plans: QuickFix[] = [];
  const seen = new Set<string>();
  let tokens: ReturnType<typeof lexVerilog> | undefined;

  for (const occ of list) {
    const key = `${occ.role}:${occ.line}:${occ.column}:${occ.endColumn}`;
    if (seen.has(key)) continue;
    if (occ.role === 'include' && !occ.targetKey) {
      const targetPath = resolveIncludeTargetPath(file, occ.name);
      if (!targetPath || existingFiles.has(targetPath)) continue;
      seen.add(key);
      const escaped = occ.name.replace(/\\/g, '/');
      const requiresConfirm = escaped.split('/').includes('..');
      const content = `// 缺失头文件：${targetPath}\n// TODO: 在此补充宏定义、参数或声明\n`;
      plans.push({
        kind: 'create-file',
        action: 'create-include',
        title: '创建缺失头文件并打开',
        file,
        targetPath,
        content,
        requiresConfirm,
        ...(requiresConfirm ? {
          confirmMessage: `将创建位于当前文件上级路径的头文件 ${targetPath}，是否继续？`,
        } : {}),
        occurrence: occ,
      });
      continue;
    }
    if (occ.role === 'moduleRef' && !occ.targetKey && occ.moduleType) {
      const moduleName = occ.moduleType;
      if (!isValidIdentifier(moduleName)) continue;
      const targetPath = suggestModuleFilePath(file, moduleName, existingFiles);
      if (!targetPath || existingFiles.has(targetPath)) continue;
      seen.add(key);
      const ports = collectInstancePortNames(index, file, source, occ);
      plans.push({
        kind: 'create-file',
        action: 'create-module',
        title: '创建模块定义文件',
        file,
        targetPath,
        content: generateModuleSkeleton(moduleName, ports),
        requiresConfirm: false,
        occurrence: occ,
      });
      continue;
    }
    if (occ.role === 'ref' && !occ.targetKey && occ.moduleName) {
      if (!tokens) tokens = lexVerilog(source);
      const plan = planWireDeclaration(index, file, source, occ, tokens);
      if (!plan) continue;
      seen.add(key);
      plans.push(plan);
    }
  }
  return plans;
}
