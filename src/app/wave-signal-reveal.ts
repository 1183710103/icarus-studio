/*
 * Best-effort resolver from a VCD/hierarchical simulation signal path
 * (e.g. "tb.dut.count") to its Verilog declaration in the project index.
 * Pure TypeScript with no DOM/Node dependencies so it can be unit tested.
 */
import type { ModuleInfo, ProjectIndex, SymbolInfo } from './verilog-index';

export interface WaveRevealOptions {
  /** Candidate top-module names (e.g. project.config.top) used as fallbacks. */
  topHints?: string[];
}

export interface WaveRevealInstance {
  name: string;
  moduleName: string;
  symbol: SymbolInfo;
}

export interface WaveSignalDeclaration {
  /** Original simulation path passed to the resolver. */
  path: string;
  /** Module containing the resolved symbol. */
  moduleName: string;
  symbol: SymbolInfo;
  /** Resolved instance chain from the root module to the signal's module. */
  instances: WaveRevealInstance[];
  /** True when resolution fell back to a top hint or unique symbol name. */
  viaFallback: boolean;
}

function stripRangeSuffix(segment: string): string {
  return segment.replace(/\[[^\]]*\]$/, '');
}

function symbolByName(module: ModuleInfo, name: string): SymbolInfo | undefined {
  for (const symbol of module.symbols.values()) {
    if (symbol.name === name) return symbol;
  }
  return undefined;
}

function findInstance(module: ModuleInfo, segment: string): SymbolInfo | undefined {
  const candidates = [segment, stripRangeSuffix(segment)];
  for (const name of candidates) {
    for (const symbol of module.symbols.values()) {
      if (symbol.kind === 'instance' && symbol.name === name) return symbol;
    }
  }
  return undefined;
}

function findSignal(module: ModuleInfo, segment: string): SymbolInfo | undefined {
  const candidates = [segment, stripRangeSuffix(segment)];
  for (const name of candidates) {
    for (const symbol of module.symbols.values()) {
      if (symbol.kind === 'instance' || symbol.kind === 'module') continue;
      if (symbol.name === name) return symbol;
    }
  }
  return undefined;
}

function resolveFromModule(
  index: ProjectIndex,
  startModule: string,
  segments: string[],
  consumeModulePrefix: boolean,
): { moduleName: string; symbol: SymbolInfo; instances: WaveRevealInstance[] } | undefined {
  let moduleName = startModule;
  let pos = 0;
  const instances: WaveRevealInstance[] = [];
  if (consumeModulePrefix && segments[0] === moduleName) pos = 1;
  if (pos >= segments.length) {
    const moduleSymbol = index.symbols.get(`mod:${moduleName}`);
    if (moduleSymbol) return { moduleName, symbol: moduleSymbol, instances };
    return undefined;
  }
  while (pos < segments.length - 1) {
    const module = index.modules.get(moduleName);
    if (!module) return undefined;
    const instance = findInstance(module, segments[pos]);
    if (!instance || !instance.detail) return undefined;
    const targetModule = instance.detail;
    if (!index.modules.has(targetModule)) return undefined;
    instances.push({ name: instance.name, moduleName: targetModule, symbol: instance });
    moduleName = targetModule;
    pos += 1;
  }
  const module = index.modules.get(moduleName);
  if (!module) return undefined;
  const signal = findSignal(module, segments[segments.length - 1]);
  if (!signal) return undefined;
  return { moduleName, symbol: signal, instances };
}

/**
 * Resolve a hierarchical simulation signal path to its declaration.
 * Tries the leading module scope (normal Icarus VCD layout), then configured
 * top-module hints (including paths that start at an instance or generated TB
 * wrapper scope), and finally a unique symbol-name fallback across the index.
 */
export function resolveWaveSignalDeclaration(
  index: ProjectIndex,
  simPath: string,
  options: WaveRevealOptions = {},
): WaveSignalDeclaration | undefined {
  const rawSegments = simPath.replace(/\\/g, '/').split('.').map(part => part.trim()).filter(Boolean);
  if (!rawSegments.length) return undefined;
  if (rawSegments[0] === '$root') rawSegments.shift();
  if (!rawSegments.length) return undefined;
  const segments = rawSegments.map((part, i) =>
    i === rawSegments.length - 1 ? stripRangeSuffix(part) : part);
  const topHints = (options.topHints ?? []).map(name => (name ?? '').trim()).filter(Boolean);

  // Normal layout: "<module>.<instance>...<signal>" where the first scope is a module.
  const first = segments[0];
  if (index.modules.has(first)) {
    const direct = resolveFromModule(index, first, segments, true);
    if (direct) return { path: simPath, ...direct, viaFallback: false };
  }

  // Configured top hints: path may start at an instance relative to the top module.
  for (const hint of topHints) {
    if (!index.modules.has(hint)) continue;
    const relative = resolveFromModule(index, hint, segments, segments[0] !== hint);
    if (relative) return { path: simPath, ...relative, viaFallback: true };
  }

  // Generated testbench wrappers add an unknown outer scope (e.g. "iv_tb_sel.clk").
  const withoutUnknownOuter = segments.length > 1 ? segments.slice(1) : [];
  if (withoutUnknownOuter.length) {
    for (const hint of topHints) {
      if (!index.modules.has(hint)) continue;
      const relative = resolveFromModule(index, hint, withoutUnknownOuter, withoutUnknownOuter[0] === hint);
      if (relative) return { path: simPath, ...relative, viaFallback: true };
    }
    if (index.modules.has(withoutUnknownOuter[0])) {
      const direct = resolveFromModule(index, withoutUnknownOuter[0], withoutUnknownOuter, true);
      if (direct) return { path: simPath, ...direct, viaFallback: true };
    }
  }

  // Last resort: a unique matching signal/module name in the whole project.
  const leaf = segments[segments.length - 1];
  const hintCandidates: Array<{ moduleName: string; symbol: SymbolInfo; instances: WaveRevealInstance[] }> = [];
  for (const hint of topHints) {
    const module = index.modules.get(hint);
    if (!module) continue;
    const symbol = findSignal(module, leaf);
    if (symbol) hintCandidates.push({ moduleName: hint, symbol, instances: [] });
  }
  if (hintCandidates.length === 1) {
    return { path: simPath, ...hintCandidates[0], viaFallback: true };
  }
  const allCandidates: Array<{ moduleName: string; symbol: SymbolInfo; instances: WaveRevealInstance[] }> = [];
  for (const module of index.modules.values()) {
    const symbol = findSignal(module, leaf);
    if (symbol) allCandidates.push({ moduleName: module.name, symbol, instances: [] });
  }
  if (allCandidates.length === 1) {
    return { path: simPath, ...allCandidates[0], viaFallback: true };
  }
  return undefined;
}
