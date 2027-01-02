/*
 * Build a lightweight module instantiation hierarchy for the left sidebar.
 * It works on the tolerant project parser output and never throws on unknown
 * module types, recursive references or missing files.
 */
import type { ModuleInfo } from './verilog-index';

export interface ModuleInstanceRef {
  name: string;
  type: string;
  file: string;
  line: number;
}

export interface ModuleTreeNode {
  key: string;
  moduleName: string;
  instanceName?: string;
  known: boolean;
  file?: string;
  line?: number;
  cycle: boolean;
  children: ModuleTreeNode[];
}

export interface ModuleHierarchy {
  topName: string;
  designRoots: ModuleTreeNode[];
  tbRoots: ModuleTreeNode[];
  tbCount: number;
}

export function isTbModuleName(name: string): boolean {
  return /^(tb|testbench|sim)(_|$)/i.test(name) || /(_tb|_testbench|_sim|_test)$/i.test(name);
}

export function moduleInstanceRefs(module: ModuleInfo): ModuleInstanceRef[] {
  return [...module.symbols.values()]
    .filter(symbol => symbol.kind === 'instance' && typeof symbol.detail === 'string' && !!symbol.detail)
    .map(symbol => ({ name: symbol.name, type: symbol.detail!, file: symbol.file, line: symbol.line }))
    .sort((a, b) => a.line - b.line || a.name.localeCompare(b.name));
}

/**
 * Classify project modules as testbenches using the same naming rule and
 * "no ports, never instantiated, instantiates design modules" heuristic as the
 * module hierarchy tree.
 */
export function classifyTestbenchModules(modulesInput: Iterable<ModuleInfo>): Set<string> {
  const modules = new Map<string, ModuleInfo>();
  for (const module of modulesInput) modules.set(module.name, module);
  const all = [...modules.values()];
  const instancesByModule = new Map<string, ModuleInstanceRef[]>();
  for (const module of all) instancesByModule.set(module.name, moduleInstanceRefs(module));

  const instantiatedAny = new Set<string>();
  for (const instances of instancesByModule.values()) {
    for (const inst of instances) if (modules.has(inst.type)) instantiatedAny.add(inst.type);
  }

  const tbNames = new Set<string>();
  for (const module of all) if (isTbModuleName(module.name)) tbNames.add(module.name);
  // Modules with no ports that instantiate design modules and are not themselves
  // instantiated are very likely unnamed testbenches.
  for (const module of all) {
    if (tbNames.has(module.name)) continue;
    const instances = instancesByModule.get(module.name) ?? [];
    const hasDesignChild = instances.some(inst => modules.has(inst.type) && !tbNames.has(inst.type) && !isTbModuleName(inst.type));
    if (!instantiatedAny.has(module.name) && module.portNames.length === 0 && hasDesignChild) tbNames.add(module.name);
  }
  return tbNames;
}

export function buildModuleHierarchy(modulesInput: Iterable<ModuleInfo>, topHints: Array<string | undefined>): ModuleHierarchy {
  const modules = new Map<string, ModuleInfo>();
  for (const module of modulesInput) modules.set(module.name, module);
  const all = [...modules.values()];
  const instancesByModule = new Map<string, ModuleInstanceRef[]>();
  for (const module of all) instancesByModule.set(module.name, moduleInstanceRefs(module));
  const tbNames = classifyTestbenchModules(all);

  const tbModules = all.filter(module => tbNames.has(module.name));
  const designModules = all.filter(module => !tbNames.has(module.name));
  const designNames = new Set(designModules.map(module => module.name));
  const instantiatedByDesign = new Set<string>();
  for (const module of designModules) {
    for (const inst of instancesByModule.get(module.name) ?? []) {
      if (designNames.has(inst.type)) instantiatedByDesign.add(inst.type);
    }
  }
  const designRootsInfo = designModules.filter(module => !instantiatedByDesign.has(module.name));
  const configuredTop = topHints
    .map(name => (name ?? '').trim())
    .find(name => !!name && designNames.has(name) && designRootsInfo.some(root => root.name === name));
  const topName = configuredTop ?? designRootsInfo[0]?.name ?? designModules[0]?.name ?? '';

  const buildNode = (moduleName: string, instanceName: string | undefined, pathKey: string, stack: string[]): ModuleTreeNode => {
    const key = `${pathKey}/${instanceName ?? '$'}@${moduleName}`;
    const info = modules.get(moduleName);
    if (!info) {
      return { key, moduleName, instanceName, known: false, cycle: false, children: [] };
    }
    if (stack.includes(moduleName)) {
      return { key, moduleName, instanceName, known: true, file: info.file, line: info.line, cycle: true, children: [] };
    }
    const nextStack = [...stack, moduleName];
    const children = (instancesByModule.get(moduleName) ?? []).map(inst =>
      buildNode(inst.type, inst.name, key, nextStack));
    return { key, moduleName, instanceName, known: true, file: info.file, line: info.line, cycle: false, children };
  };

  const designRoots = (designRootsInfo.length ? designRootsInfo : designModules.slice(0, 1))
    .map(module => buildNode(module.name, undefined, 'design', []));
  const tbRoots = tbModules.map(module => buildNode(module.name, undefined, 'tb', []));
  return { topName, designRoots, tbRoots, tbCount: tbModules.length };
}
