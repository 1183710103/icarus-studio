/*
 * Module instantiation assistant helpers: derive module signature data from
 * the lightweight project index and generate Verilog-2005 instance snippets.
 */
import { modulePortsInOrder, type ModuleInfo, type ProjectIndex, type SymbolInfo } from './verilog-index';

export interface ModulePortSpec {
  name: string;
  direction?: 'input' | 'output' | 'inout';
  rangeText?: string;
}

export interface ModuleParameterSpec {
  name: string;
  defaultValue?: string;
}

export interface ModuleSignature {
  name: string;
  ports: ModulePortSpec[];
  parameters: ModuleParameterSpec[];
}

export type InstanceConnectionStyle = 'named' | 'auto';

export interface GenerateInstanceOptions {
  instanceName: string;
  style?: InstanceConnectionStyle;
  /** Signals visible in the enclosing module, used for same-name auto matching. */
  availableSignals?: Iterable<string>;
  /** Only entries with a non-empty trimmed value are emitted as overrides. */
  parameterOverrides?: Record<string, string>;
  /** Leading indentation applied to every generated line. */
  indent?: string;
}

export function moduleSignatureFromIndex(index: ProjectIndex, moduleName: string): ModuleSignature | null {
  const mod = index.modules.get(moduleName);
  if (!mod) return null;
  const ports: ModulePortSpec[] = modulePortsInOrder(index, moduleName).map(symbol => ({
    name: symbol.name,
    ...(symbol.direction ? { direction: symbol.direction } : {}),
    ...(symbol.rangeText ? { rangeText: symbol.rangeText } : {}),
  }));
  const parameters: ModuleParameterSpec[] = [];
  const seen = new Set<string>();
  for (const symbol of mod.symbols.values()) {
    if (symbol.kind !== 'parameter') continue;
    if (symbol.moduleName !== moduleName) continue;
    if (seen.has(symbol.name)) continue;
    seen.add(symbol.name);
    parameters.push({
      name: symbol.name,
      ...(symbol.parameterValue !== undefined && symbol.parameterValue !== '' ? { defaultValue: symbol.parameterValue } : {}),
    });
  }
  return { name: moduleName, ports, parameters };
}

/** Find the module declaration enclosing a 1-based line in a source file. */
export function moduleAtPosition(index: ProjectIndex, file: string, line: number): ModuleInfo | undefined {
  let chosen: ModuleInfo | undefined;
  for (const mod of index.modules.values()) {
    if (mod.file !== file) continue;
    if (mod.line <= line && (!chosen || mod.line > chosen.line)) chosen = mod;
  }
  return chosen;
}

/** Signal/parameter names declared inside a module (used for auto matching). */
export function moduleSignalNames(index: ProjectIndex, moduleName: string): string[] {
  const mod = index.modules.get(moduleName);
  if (!mod) return [];
  const names: string[] = [];
  const seen = new Set<string>();
  for (const symbol of mod.symbols.values()) {
    const kind: SymbolInfo['kind'] = symbol.kind;
    if (kind === 'module' || kind === 'function' || kind === 'task' || kind === 'instance' || kind === 'macro' || kind === 'other') continue;
    if (symbol.moduleName !== moduleName) continue;
    if (seen.has(symbol.name)) continue;
    seen.add(symbol.name);
    names.push(symbol.name);
  }
  return names;
}

function sanitizeConnection(value: string | undefined): string {
  return (value ?? '').trim();
}

/**
 * Generate a Verilog-2005 named-port instance snippet.
 * - `named`: every port is connected as `.port()` (empty placeholder).
 * - `auto`: ports with a same-name signal visible in the enclosing module are
 *   connected as `.port(signal)`, others fall back to `.port()`.
 */
export function generateModuleInstance(signature: ModuleSignature, options: GenerateInstanceOptions): string {
  const moduleName = signature.name.trim();
  const instanceName = options.instanceName.trim() || `u_${moduleName}`;
  const style: InstanceConnectionStyle = options.style === 'auto' ? 'auto' : 'named';
  const indent = options.indent ?? '';
  const step = indent || '  ';
  const innerIndent = `${indent}${step}`;
  const available = new Set<string>(options.availableSignals ? [...options.availableSignals] : []);
  const overrides = options.parameterOverrides ?? {};

  const lines: string[] = [];
  const overrideEntries = signature.parameters
    .map(param => ({ name: param.name, value: sanitizeConnection(overrides[param.name]) }))
    .filter(entry => entry.value.length > 0);
  if (overrideEntries.length > 0) {
    lines.push(`${indent}${moduleName} #(`);
    overrideEntries.forEach((entry, index) => {
      const comma = index < overrideEntries.length - 1 ? ',' : '';
      lines.push(`${innerIndent}.${entry.name}(${entry.value})${comma}`);
    });
    lines.push(`${indent}) ${instanceName} (`);
  } else {
    lines.push(`${indent}${moduleName} ${instanceName} (`);
  }

  if (signature.ports.length === 0) {
    lines.push(`${indent});`);
    return lines.join('\n');
  }

  signature.ports.forEach((port, index) => {
    const signal = style === 'auto' && available.has(port.name) ? port.name : '';
    const comma = index < signature.ports.length - 1 ? ',' : '';
    lines.push(`${innerIndent}.${port.name}(${signal})${comma}`);
  });
  lines.push(`${indent});`);
  return lines.join('\n');
}
