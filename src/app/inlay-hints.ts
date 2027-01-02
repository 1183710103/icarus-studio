/*
 * Pure Monaco inlay-hint data builder for Verilog-2005 named port
 * connections and parameter overrides. Keeps the renderer provider thin and
 * testable without Monaco/DOM.
 */
import { rangeWidthFromText } from './module-docs';
import type { IndexedOccurrence, ProjectIndex, SymbolInfo } from './verilog-index';

export interface InlayHintRange {
  startLineNumber: number;
  endLineNumber: number;
}

export interface InlayHintSpec {
  line: number;
  column: number;
  label: string;
  /** Distinguishes port connection metadata from parameter override values. */
  kind: 'port' | 'parameter';
  tooltip: string;
  paddingLeft: boolean;
  paddingRight: boolean;
}

export interface InlayHintOptions {
  /** Include `未找到` hints for unresolved named ports (default false: resolved only). */
  includeUnresolved?: boolean;
}

function directionLabel(direction: SymbolInfo['direction']): string {
  if (direction === 'output') return '输出';
  if (direction === 'inout') return '双向';
  return '输入';
}

/** Concise Chinese width label, e.g. `8位` for `[7:0]` or `1位` for a bare wire. */
export function portWidthLabel(symbol: SymbolInfo): string {
  const width = rangeWidthFromText(symbol.rangeText);
  if (width !== undefined) return `${width}位`;
  const range = symbol.rangeText?.trim();
  if (range) return range;
  return '1位';
}

export function portInlayLabel(symbol: SymbolInfo): string {
  return `${directionLabel(symbol.direction)} ${portWidthLabel(symbol)}`;
}

function compactParameterValue(value: string | undefined): string | undefined {
  const clean = (value ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return undefined;
  return clean.length > 28 ? `${clean.slice(0, 27)}…` : clean;
}

function occurrenceInRange(occ: IndexedOccurrence, range: InlayHintRange): boolean {
  return occ.line >= range.startLineNumber && occ.line <= range.endLineNumber;
}

function portTooltip(index: ProjectIndex, occ: IndexedOccurrence, symbol: SymbolInfo): string {
  const module = index.modules.get(symbol.moduleName);
  const details: string[] = [`端口 ${occ.name}`, directionLabel(symbol.direction), portWidthLabel(symbol)];
  if (symbol.rangeText) details.push(symbol.rangeText);
  if (symbol.detail) details.push(symbol.detail);
  if (symbol.signed) details.push('有符号');
  if (module) details.push(`模块 ${module.name}`);
  return details.join(' · ');
}

function parameterTooltip(symbol: SymbolInfo | undefined, value: string | undefined): string {
  const details = ['参数覆盖'];
  if (symbol) {
    details.push(`参数 ${symbol.name}`);
    if (symbol.parameterValue) details.push(`默认 ${symbol.parameterValue}`);
  }
  if (value) details.push(`覆盖为 ${value}`);
  return details.join(' · ');
}

/** Build inlay hints for occurrences in `file` whose lines intersect `range`. */
export function inlayHintsForFile(
  index: ProjectIndex,
  file: string,
  range: InlayHintRange,
  options: InlayHintOptions = {},
): InlayHintSpec[] {
  const list = index.byFile.get(file) ?? [];
  const hints: InlayHintSpec[] = [];
  const seen = new Set<string>();
  for (const occ of list) {
    if (occ.role !== 'portLabel' && occ.role !== 'paramLabel') continue;
    if (!occurrenceInRange(occ, range)) continue;
    const key = `${occ.role}:${occ.line}:${occ.column}:${occ.endColumn}`;
    if (seen.has(key)) continue;

    if (occ.role === 'portLabel') {
      const symbol = occ.targetKey ? index.symbols.get(occ.targetKey) : undefined;
      if (!symbol || (symbol.kind !== 'port' && !symbol.direction)) {
        if (options.includeUnresolved) {
          seen.add(key);
          hints.push({
            line: occ.line,
            column: occ.endColumn,
            label: '未找到',
            kind: 'port',
            tooltip: `端口 ${occ.name} 在模块 ${occ.moduleType ?? '?'} 中未找到`,
            paddingLeft: true,
            paddingRight: false,
          });
        }
        continue;
      }
      seen.add(key);
      hints.push({
        line: occ.line,
        column: occ.endColumn,
        label: portInlayLabel(symbol),
        kind: 'port',
        tooltip: portTooltip(index, occ, symbol),
        paddingLeft: true,
        paddingRight: false,
      });
      continue;
    }

    const targetParam = occ.targetKey ? index.symbols.get(occ.targetKey) : undefined;
    const overrideValue = compactParameterValue(occ.value);
    const fallbackValue = compactParameterValue(targetParam?.parameterValue);
    const value = overrideValue ?? fallbackValue;
    if (!overrideValue && !targetParam) continue;
    const label = value ? `参数=${value}` : '参数';
    seen.add(key);
    hints.push({
      line: occ.line,
      column: occ.endColumn,
      label,
      kind: 'parameter',
      tooltip: parameterTooltip(targetParam, value),
      paddingLeft: true,
      paddingRight: false,
    });
  }
  return hints;
}
