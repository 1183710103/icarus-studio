/*
 * Pure module dependency graph analysis, SVG layout and markup generation.
 *
 * It consumes the tolerant ProjectIndex output (modules + instance symbols)
 * and has no DOM or Node dependency so it can be unit-tested under Node.
 * Graph edges point from a module to the module types it instantiates.
 */
import type { ModuleInfo, ProjectIndex } from './verilog-index';
import { lexVerilog } from './verilog-index';
import { classifyTestbenchModules, moduleInstanceRefs } from './module-hierarchy';

export interface DependencySource {
  path: string;
  text: string;
}

export interface DependencyInstanceLocation {
  instance: string;
  file: string;
  line: number;
}

export interface DependencyEdge {
  from: string;
  to: string;
  /** Number of instantiation sites of `to` inside `from`. */
  count: number;
  instances: DependencyInstanceLocation[];
  /** Target module type is not defined by any project module. */
  external: boolean;
  /** Edge belongs to a cyclic strongly connected component (or self loop). */
  cycle: boolean;
}

export interface DependencyNode {
  name: string;
  /** True when no project module defines this module type. */
  external: boolean;
  /** Testbench classification (project modules only). */
  tb: boolean;
  /** No module instantiates this node (in-degree 0). */
  root: boolean;
  /** Selected top-level design module. */
  top: boolean;
  /** Uninstantiated non-testbench design module other than the selected top. */
  unused: boolean;
  /** Part of a dependency cycle (SCC size > 1 or self loop). */
  cycle: boolean;
  file?: string;
  line?: number;
  column?: number;
  /** Number of distinct modules directly instantiating this node. */
  fanIn: number;
  /** Number of distinct module types directly instantiated by this node. */
  fanOut: number;
  /** Total instantiation sites of this node across all modules. */
  instanceIn: number;
  /** Total instantiation sites inside this node. */
  instanceOut: number;
  /** Transitive outgoing dependency closure (excluding self), sorted. */
  dependencies: string[];
  /** Transitive incoming dependents closure (excluding self), sorted. */
  dependents: string[];
}

export interface DuplicateModuleDefinition {
  file: string;
  line: number;
  column: number;
}

export interface DuplicateModuleInfo {
  name: string;
  definitions: DuplicateModuleDefinition[];
}

export interface DependencyGraphCounts {
  modules: number;
  external: number;
  edges: number;
  roots: number;
  unused: number;
  cycles: number;
  testbenches: number;
  duplicates: number;
}

export interface DependencyGraphAnalysis {
  /** Nodes sorted by module name (deterministic, code-unit order). */
  nodes: DependencyNode[];
  /** Edges sorted by `from`, then `to`, one edge per ordered pair. */
  edges: DependencyEdge[];
  roots: string[];
  unused: string[];
  external: string[];
  tbModules: string[];
  topName: string;
  /** Simple cycles; each cycle lists modules once starting at the smallest name. */
  cycles: string[][];
  /** Cyclic strongly connected components (including self loops). */
  stronglyConnected: string[][];
  cyclesTruncated: boolean;
  duplicates: DuplicateModuleInfo[];
  counts: DependencyGraphCounts;
}

export interface DependencyGraphOptions {
  topHints?: Array<string | undefined>;
  /** Optional source scan enabling duplicate module definition detection. */
  sources?: DependencySource[];
  maxCycles?: number;
  maxCycleLength?: number;
}

export interface DependencyGraphFilter {
  search?: string;
  hideTestbench?: boolean;
  onlyCycles?: boolean;
  showExternal?: boolean;
}

export interface DependencyGraphSubset {
  nodes: DependencyNode[];
  edges: DependencyEdge[];
}

export interface DependencyDiagramBadge {
  label: string;
  kind: 'tb' | 'external' | 'unused' | 'cycle';
}

export interface DependencyDiagramNode extends DependencyNode {
  x: number;
  y: number;
  width: number;
  height: number;
  cx: number;
  cy: number;
  layer: number;
  badges: DependencyDiagramBadge[];
}

export interface DependencyDiagramEdge {
  from: string;
  to: string;
  count: number;
  external: boolean;
  cycle: boolean;
  instances: DependencyInstanceLocation[];
  path: string;
  label?: string;
  labelX: number;
  labelY: number;
  selfLoop: boolean;
  backward: boolean;
}

export interface DependencyDiagramLayout {
  width: number;
  height: number;
  nodes: DependencyDiagramNode[];
  edges: DependencyDiagramEdge[];
  layers: number;
}

export interface DependencyDiagramRender {
  inner: string;
  width: number;
  height: number;
  layout: DependencyDiagramLayout;
}

export const DEP_NODE_WIDTH = 196;
export const DEP_NODE_HEIGHT = 66;
export const DEP_H_GAP = 68;
export const DEP_V_GAP = 104;
const DEP_PADDING_X = 64;
const DEP_PADDING_Y = 56;
const DEP_EXTRA_RIGHT = 120;

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compareStrings);
}

function escapeXmlText(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

/**
 * Scan source texts for duplicate module/macromodule declarations. The
 * ProjectIndex keeps the first definition of a duplicated name, so this
 * optional lexical scan surfaces the extras for diagnostics.
 */
export function findDuplicateModuleDefinitions(sources: DependencySource[]): DuplicateModuleInfo[] {
  const byName = new Map<string, DuplicateModuleDefinition[]>();
  for (const source of sources) {
    const tokens = lexVerilog(source.text);
    for (let i = 0; i < tokens.length - 1; i += 1) {
      const tok = tokens[i];
      if (tok.kind !== 'keyword' || (tok.text !== 'module' && tok.text !== 'macromodule')) continue;
      const nameTok = tokens[i + 1];
      if (!nameTok || nameTok.kind !== 'ident') continue;
      const list = byName.get(nameTok.text) ?? [];
      list.push({ file: source.path, line: nameTok.line, column: nameTok.column });
      byName.set(nameTok.text, list);
    }
  }
  const duplicates: DuplicateModuleInfo[] = [];
  for (const name of [...byName.keys()].sort(compareStrings)) {
    const definitions = byName.get(name)!
      .slice()
      .sort((a, b) => compareStrings(a.file, b.file) || a.line - b.line || a.column - b.column);
    if (definitions.length > 1) duplicates.push({ name, definitions });
  }
  return duplicates;
}

export function analyzeModuleDependencies(
  index: ProjectIndex,
  options: DependencyGraphOptions = {},
): DependencyGraphAnalysis {
  const modules = new Map<string, ModuleInfo>();
  for (const module of index.modules.values()) modules.set(module.name, module);
  const moduleNames = uniqueSorted(modules.keys());
  const knownNames = new Set(moduleNames);
  const tbNames = classifyTestbenchModules(modules.values());

  interface EdgeAccumulator {
    from: string;
    to: string;
    instances: DependencyInstanceLocation[];
  }
  const edgeMap = new Map<string, EdgeAccumulator>();
  for (const moduleName of moduleNames) {
    const module = modules.get(moduleName)!;
    for (const inst of moduleInstanceRefs(module)) {
      if (!inst.type) continue;
      const key = `${moduleName}\u0000${inst.type}`;
      let edge = edgeMap.get(key);
      if (!edge) {
        edge = { from: moduleName, to: inst.type, instances: [] };
        edgeMap.set(key, edge);
      }
      edge.instances.push({ instance: inst.name, file: inst.file, line: inst.line });
    }
  }

  const allNames = new Set<string>(moduleNames);
  for (const edge of edgeMap.values()) allNames.add(edge.to);
  const nodeNames = uniqueSorted(allNames);

  const outgoing = new Map<string, string[]>();
  const incoming = new Map<string, string[]>();
  for (const name of nodeNames) {
    outgoing.set(name, []);
    incoming.set(name, []);
  }

  const rawEdges = [...edgeMap.values()].sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to));
  for (const edge of rawEdges) {
    // Deterministic location order.
    edge.instances.sort((a, b) => compareStrings(a.file, b.file) || a.line - b.line || compareStrings(a.instance, b.instance));
    outgoing.get(edge.from)!.push(edge.to);
    incoming.get(edge.to)!.push(edge.from);
  }
  for (const list of outgoing.values()) list.sort(compareStrings);
  for (const list of incoming.values()) list.sort(compareStrings);

  const initialEdges: DependencyEdge[] = rawEdges.map(edge => ({
    from: edge.from,
    to: edge.to,
    count: edge.instances.length,
    instances: edge.instances,
    external: !knownNames.has(edge.to),
    cycle: false,
  }));

  const sccs = stronglyConnectedComponents(nodeNames, outgoing);
  const cycleComponents = sccs.filter(comp => comp.length > 1 || (outgoing.get(comp[0]) ?? []).includes(comp[0]));
  const componentOf = new Map<string, number>();
  cycleComponents.forEach((comp, idx) => {
    for (const name of comp) componentOf.set(name, idx);
  });
  const cyclicNodes = new Set<string>();
  for (const comp of cycleComponents) for (const name of comp) cyclicNodes.add(name);
  const edges: DependencyEdge[] = initialEdges.map(edge => ({
    ...edge,
    cycle: edge.from === edge.to || (
      cyclicNodes.has(edge.from)
      && cyclicNodes.has(edge.to)
      && componentOf.get(edge.from) === componentOf.get(edge.to)
    ),
  }));

  const enumerated = enumerateSimpleCycles(
    cycleComponents,
    outgoing,
    options.maxCycles ?? 100,
    options.maxCycleLength ?? 32,
  );
  const stronglyConnected = cycleComponents
    .map(comp => comp.slice().sort(compareStrings))
    .sort((a, b) => compareStrings(a[0], b[0]));

  // Top-level design selection mirrors module-hierarchy: consider design
  // instantiation only (testbenches instantiating a design module do not stop
  // it from being a design root).
  const orderedModuleNames = [...modules.keys()];
  const designModules = orderedModuleNames.filter(name => !tbNames.has(name));
  const designRoots: string[] = [];
  const designInstantiated = new Set<string>();
  for (const edge of edges) {
    if (!knownNames.has(edge.from) || !knownNames.has(edge.to)) continue;
    if (tbNames.has(edge.from) || tbNames.has(edge.to)) continue;
    designInstantiated.add(edge.to);
  }
  for (const name of designModules) if (!designInstantiated.has(name)) designRoots.push(name);
  const designRootSet = new Set(designRoots);
  const hints = (options.topHints ?? []).map(name => (name ?? '').trim()).filter(Boolean);
  const configuredTop = hints.find(name => modules.has(name) && !tbNames.has(name) && designRootSet.has(name));
  const topName = configuredTop ?? designRoots[0] ?? designModules[0] ?? '';

  const roots = nodeNames.filter(name => (incoming.get(name)?.length ?? 0) === 0);
  const external = nodeNames.filter(name => !knownNames.has(name));
  const tbModules = moduleNames.filter(name => tbNames.has(name));
  const unused = moduleNames.filter(name =>
    !tbNames.has(name)
    && name !== topName
    && (incoming.get(name)?.length ?? 0) === 0);

  const dependenciesByNode = new Map<string, string[]>();
  const dependentsByNode = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const name of nodeNames) reverse.set(name, []);
  for (const name of nodeNames) {
    for (const target of outgoing.get(name) ?? []) reverse.get(target)!.push(name);
  }
  for (const list of reverse.values()) list.sort(compareStrings);
  for (const name of nodeNames) {
    dependenciesByNode.set(name, transitiveClosure(name, outgoing));
    dependentsByNode.set(name, transitiveClosure(name, reverse));
  }

  const outgoingInstanceCount = new Map<string, number>();
  const incomingInstanceCount = new Map<string, number>();
  for (const edge of edges) {
    outgoingInstanceCount.set(edge.from, (outgoingInstanceCount.get(edge.from) ?? 0) + edge.count);
    incomingInstanceCount.set(edge.to, (incomingInstanceCount.get(edge.to) ?? 0) + edge.count);
  }

  const nodes: DependencyNode[] = nodeNames.map(name => {
    const module = modules.get(name);
    const isExternal = !knownNames.has(name);
    const fanIn = incoming.get(name)?.length ?? 0;
    const fanOut = outgoing.get(name)?.length ?? 0;
    return {
      name,
      external: isExternal,
      tb: !isExternal && tbNames.has(name),
      root: fanIn === 0,
      top: !isExternal && name === topName,
      unused: !isExternal && !tbNames.has(name) && name !== topName && fanIn === 0,
      cycle: cyclicNodes.has(name),
      file: module?.file,
      line: module?.line,
      column: module?.column,
      fanIn,
      fanOut,
      instanceIn: incomingInstanceCount.get(name) ?? 0,
      instanceOut: outgoingInstanceCount.get(name) ?? 0,
      dependencies: dependenciesByNode.get(name) ?? [],
      dependents: dependentsByNode.get(name) ?? [],
    };
  });

  const duplicates = options.sources ? findDuplicateModuleDefinitions(options.sources) : [];
  const counts: DependencyGraphCounts = {
    modules: moduleNames.length,
    external: external.length,
    edges: edges.length,
    roots: roots.length,
    unused: unused.length,
    cycles: enumerated.cycles.length,
    testbenches: tbModules.length,
    duplicates: duplicates.length,
  };

  return {
    nodes,
    edges,
    roots,
    unused,
    external,
    tbModules,
    topName,
    cycles: enumerated.cycles,
    stronglyConnected,
    cyclesTruncated: enumerated.truncated,
    duplicates,
    counts,
  };
}

function transitiveClosure(start: string, adjacency: Map<string, string[]>): string[] {
  const seen = new Set<string>();
  const stack = [...(adjacency.get(start) ?? [])];
  while (stack.length) {
    const next = stack.pop()!;
    if (next === start || seen.has(next)) continue;
    seen.add(next);
    for (const neighbor of adjacency.get(next) ?? []) {
      if (neighbor !== start && !seen.has(neighbor)) stack.push(neighbor);
    }
  }
  return [...seen].sort(compareStrings);
}

function stronglyConnectedComponents(nodeNames: string[], adjacency: Map<string, string[]>): string[][] {
  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  const visit = (node: string): void => {
    indices.set(node, nextIndex);
    lowlinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);
    for (const next of adjacency.get(node) ?? []) {
      if (!indices.has(next)) {
        visit(next);
        lowlinks.set(node, Math.min(lowlinks.get(node)!, lowlinks.get(next)!));
      } else if (onStack.has(next)) {
        lowlinks.set(node, Math.min(lowlinks.get(node)!, indices.get(next)!));
      }
    }
    if (lowlinks.get(node) === indices.get(node)) {
      const component: string[] = [];
      while (stack.length) {
        const item = stack.pop()!;
        onStack.delete(item);
        component.push(item);
        if (item === node) break;
      }
      components.push(component);
    }
  };

  for (const name of nodeNames) if (!indices.has(name)) visit(name);
  return components;
}

function enumerateSimpleCycles(
  components: string[][],
  adjacency: Map<string, string[]>,
  maxCycles: number,
  maxCycleLength: number,
): { cycles: string[][]; truncated: boolean } {
  const cycles: string[][] = [];
  const limit = Math.max(1, maxCycles);
  const maxLen = Math.max(1, maxCycleLength);
  let truncated = false;
  let stop = false;

  const sortedComponents = components
    .map(comp => comp.slice().sort(compareStrings))
    .sort((a, b) => compareStrings(a[0], b[0]));

  for (const comp of sortedComponents) {
    if (stop) break;
    if (comp.length === 1) {
      if ((adjacency.get(comp[0]) ?? []).includes(comp[0])) {
        if (cycles.length < limit) cycles.push([comp[0]]);
        else { truncated = true; stop = true; }
      }
      continue;
    }
    const componentSet = new Set(comp);
    const indexInComp = new Map<string, number>();
    comp.forEach((name, idx) => indexInComp.set(name, idx));
    for (let startIdx = 0; startIdx < comp.length && !stop; startIdx += 1) {
      const start = comp[startIdx];
      const path = [start];
      const visited = new Set<string>([start]);
      const dfs = (node: string): void => {
        const neighbors = (adjacency.get(node) ?? []).filter(next => componentSet.has(next));
        for (const next of neighbors) {
          if (stop) return;
          if (next === start) {
            if (path.length <= maxLen) {
              if (cycles.length < limit) cycles.push(path.slice());
              else { truncated = true; stop = true; return; }
            }
            continue;
          }
          if (indexInComp.get(next)! <= startIdx || visited.has(next)) continue;
          if (path.length >= maxLen) continue;
          visited.add(next);
          path.push(next);
          dfs(next);
          path.pop();
          visited.delete(next);
        }
      };
      dfs(start);
    }
  }
  return { cycles, truncated };
}

/** Filter nodes/edges for the dialog search box and toggle switches. */
export function filterDependencyGraph(
  graph: Pick<DependencyGraphAnalysis, 'nodes' | 'edges'>,
  options: DependencyGraphFilter = {},
): DependencyGraphSubset {
  const query = (options.search ?? '').trim().toLowerCase();
  const visible = new Set<string>();
  const nodes: DependencyNode[] = [];
  for (const node of graph.nodes) {
    if (options.hideTestbench && node.tb) continue;
    if (options.onlyCycles && !node.cycle) continue;
    if (options.showExternal === false && node.external) continue;
    if (query && !node.name.toLowerCase().includes(query)) continue;
    visible.add(node.name);
    nodes.push(node);
  }
  const edges = graph.edges.filter(edge => visible.has(edge.from) && visible.has(edge.to));
  nodes.sort((a, b) => compareStrings(a.name, b.name));
  edges.sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to));
  return { nodes, edges };
}

function buildDiagramBadges(node: DependencyNode): DependencyDiagramBadge[] {
  const badges: DependencyDiagramBadge[] = [];
  if (node.tb) badges.push({ label: 'TB', kind: 'tb' });
  if (node.external) badges.push({ label: '未知', kind: 'external' });
  if (node.unused) badges.push({ label: '未用', kind: 'unused' });
  if (node.cycle) badges.push({ label: '环', kind: 'cycle' });
  return badges;
}

/**
 * Deterministic layered layout. Nodes are grouped into dependency layers via
 * SCC condensation (cycles collapse into one layer) and longest-path levels,
 * sorted by name within each layer.
 */
export function layoutDependencyGraph(
  graph: DependencyGraphSubset,
  options: {
    nodeWidth?: number;
    nodeHeight?: number;
    gapX?: number;
    gapY?: number;
  } = {},
): DependencyDiagramLayout {
  const nodeW = options.nodeWidth ?? DEP_NODE_WIDTH;
  const nodeH = options.nodeHeight ?? DEP_NODE_HEIGHT;
  const gapX = options.gapX ?? DEP_H_GAP;
  const gapY = options.gapY ?? DEP_V_GAP;

  const sortedNodes = graph.nodes.slice().sort((a, b) => compareStrings(a.name, b.name));
  const nodeByName = new Map<string, DependencyNode>();
  for (const node of sortedNodes) nodeByName.set(node.name, node);
  const nodeNames = sortedNodes.map(node => node.name);
  const edges = graph.edges
    .filter(edge => nodeByName.has(edge.from) && nodeByName.has(edge.to))
    .slice()
    .sort((a, b) => compareStrings(a.from, b.from) || compareStrings(a.to, b.to));

  const adjacency = new Map<string, string[]>();
  const reverse = new Map<string, string[]>();
  for (const name of nodeNames) {
    adjacency.set(name, []);
    reverse.set(name, []);
  }
  for (const edge of edges) {
    adjacency.get(edge.from)!.push(edge.to);
    reverse.get(edge.to)!.push(edge.from);
  }
  for (const list of adjacency.values()) list.sort(compareStrings);
  for (const list of reverse.values()) list.sort(compareStrings);

  const components = stronglyConnectedComponents(nodeNames, adjacency)
    .map(comp => comp.slice().sort(compareStrings))
    .sort((a, b) => compareStrings(a[0], b[0]));
  const componentOf = new Map<string, number>();
  components.forEach((comp, idx) => { for (const name of comp) componentOf.set(name, idx); });

  // Condensation DAG longest-path layering.
  const compAdj: number[][] = components.map(() => []);
  const indegree = components.map(() => 0);
  for (const edge of edges) {
    const fromComp = componentOf.get(edge.from)!;
    const toComp = componentOf.get(edge.to)!;
    if (fromComp === toComp) continue;
    if (!compAdj[fromComp].includes(toComp)) {
      compAdj[fromComp].push(toComp);
      indegree[toComp] += 1;
    }
  }
  for (const list of compAdj) list.sort((a, b) => a - b);
  const compLevel = components.map(() => 0);
  const queue: number[] = [];
  for (let i = 0; i < components.length; i += 1) if (indegree[i] === 0) queue.push(i);
  while (queue.length) {
    const current = queue.shift()!;
    for (const next of compAdj[current]) {
      compLevel[next] = Math.max(compLevel[next], compLevel[current] + 1);
      indegree[next] -= 1;
      if (indegree[next] === 0) queue.push(next);
    }
  }

  const layers = components.length ? Math.max(...compLevel) + 1 : 0;
  const rows: string[][] = Array.from({ length: layers }, () => []);
  for (const name of nodeNames) {
    const comp = componentOf.get(name)!;
    rows[compLevel[comp]].push(name);
  }
  for (const row of rows) row.sort(compareStrings);

  const rowWidths = rows.map(row => row.length * nodeW + Math.max(0, row.length - 1) * gapX);
  const contentWidth = rowWidths.length ? Math.max(...rowWidths) : 0;
  const width = Math.max(460, DEP_PADDING_X * 2 + contentWidth + DEP_EXTRA_RIGHT);
  const height = layers
    ? Math.max(280, DEP_PADDING_Y * 2 + layers * nodeH + (layers - 1) * gapY)
    : 280;

  const diagramNodes: DependencyDiagramNode[] = [];
  for (let layer = 0; layer < layers; layer += 1) {
    const row = rows[layer];
    const rowWidth = rowWidths[layer];
    const baseX = DEP_PADDING_X + Math.max(0, (contentWidth - rowWidth) / 2);
    const y = DEP_PADDING_Y + layer * (nodeH + gapY);
    row.forEach((name, col) => {
      const node = nodeByName.get(name)!;
      const x = baseX + col * (nodeW + gapX);
      diagramNodes.push({
        ...node,
        x,
        y,
        width: nodeW,
        height: nodeH,
        cx: x + nodeW / 2,
        cy: y + nodeH / 2,
        layer,
        badges: buildDiagramBadges(node),
      });
    });
  }
  const diagramByName = new Map<string, DependencyDiagramNode>();
  for (const node of diagramNodes) diagramByName.set(node.name, node);

  // Spread forward edge endpoints across node bottom/top boundaries.
  const outgoingEdges = new Map<string, DependencyEdge[]>();
  const incomingEdges = new Map<string, DependencyEdge[]>();
  for (const edge of edges) {
    const from = diagramByName.get(edge.from);
    const to = diagramByName.get(edge.to);
    if (!from || !to) continue;
    if (edge.from === edge.to || to.layer <= from.layer) continue;
    const outList = outgoingEdges.get(edge.from) ?? [];
    outList.push(edge);
    outgoingEdges.set(edge.from, outList);
    const inList = incomingEdges.get(edge.to) ?? [];
    inList.push(edge);
    incomingEdges.set(edge.to, inList);
  }
  for (const list of outgoingEdges.values()) list.sort((a, b) => compareStrings(a.to, b.to));
  for (const list of incomingEdges.values()) list.sort((a, b) => compareStrings(a.from, b.from));

  const contentRight = DEP_PADDING_X + contentWidth;
  let backIndex = 0;
  let sameIndex = 0;
  const diagramEdges: DependencyDiagramEdge[] = [];
  for (const edge of edges) {
    const from = diagramByName.get(edge.from)!;
    const to = diagramByName.get(edge.to)!;
    const label = edge.count > 1 ? `×${edge.count}` : undefined;
    let path: string;
    let labelX: number;
    let labelY: number;
    let selfLoop = false;
    let backward = false;

    if (edge.from === edge.to) {
      selfLoop = true;
      const x = from.x + from.width;
      const y1 = from.cy - 11;
      const y2 = from.cy + 11;
      const c1 = x + 44;
      const c2 = x + 44;
      path = `M ${x.toFixed(1)} ${y1.toFixed(1)} C ${c1.toFixed(1)} ${(y1 - 24).toFixed(1)}, ${c2.toFixed(1)} ${(y2 + 24).toFixed(1)}, ${x.toFixed(1)} ${y2.toFixed(1)}`;
      labelX = x + 46;
      labelY = from.cy;
    } else if (to.layer > from.layer) {
      const outList = outgoingEdges.get(edge.from) ?? [edge];
      const inList = incomingEdges.get(edge.to) ?? [edge];
      const outIndex = Math.max(0, outList.indexOf(edge));
      const inIndex = Math.max(0, inList.indexOf(edge));
      const sx = from.x + from.width * ((outIndex + 1) / (outList.length + 1));
      const tx = to.x + to.width * ((inIndex + 1) / (inList.length + 1));
      const sy = from.y + from.height;
      const ty = to.y;
      const bend = Math.max(22, Math.min(140, Math.abs(ty - sy) * 0.45));
      const c1y = sy + bend;
      const c2y = ty - bend;
      path = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${sx.toFixed(1)} ${c1y.toFixed(1)}, ${tx.toFixed(1)} ${c2y.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`;
      labelX = (sx + tx) / 2;
      labelY = 0.125 * sy + 0.375 * c1y + 0.375 * c2y + 0.125 * ty;
    } else if (to.layer === from.layer) {
      const sx = from.cx;
      const sy = from.y + from.height;
      const tx = to.cx;
      const ty = to.y + to.height;
      const ctrlY = Math.max(sy, ty) + 36 + (sameIndex % 4) * 8;
      sameIndex += 1;
      path = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${sx.toFixed(1)} ${ctrlY.toFixed(1)}, ${tx.toFixed(1)} ${ctrlY.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`;
      labelX = (sx + tx) / 2;
      labelY = 0.125 * (sy + ty) + 0.75 * ctrlY;
    } else {
      backward = true;
      const sx = from.x + from.width;
      const sy = from.cy;
      const tx = to.x + to.width;
      const ty = to.cy;
      const cx = contentRight + 34 + (backIndex % 6) * 10;
      backIndex += 1;
      path = `M ${sx.toFixed(1)} ${sy.toFixed(1)} C ${cx.toFixed(1)} ${sy.toFixed(1)}, ${cx.toFixed(1)} ${ty.toFixed(1)}, ${tx.toFixed(1)} ${ty.toFixed(1)}`;
      labelX = 0.125 * (sx + tx) + 0.75 * cx;
      labelY = (sy + ty) / 2;
    }

    diagramEdges.push({
      from: edge.from,
      to: edge.to,
      count: edge.count,
      external: edge.external,
      cycle: edge.cycle,
      instances: edge.instances,
      path,
      label,
      labelX,
      labelY,
      selfLoop,
      backward,
    });
  }

  return {
    width: Math.ceil(width),
    height: Math.ceil(height),
    nodes: diagramNodes,
    edges: diagramEdges,
    layers,
  };
}

export function dependencyDiagramInnerSvg(layout: DependencyDiagramLayout): string {
  const parts: string[] = [];
  parts.push(
    '<defs>'
    + '<marker id="dep-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
    + '<path d="M 0 0 L 10 5 L 0 10 z" fill="#8fd0ff"></path></marker>'
    + '<marker id="dep-arrow-external" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
    + '<path d="M 0 0 L 10 5 L 0 10 z" fill="#8fa8c4"></path></marker>'
    + '<marker id="dep-arrow-cycle" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">'
    + '<path d="M 0 0 L 10 5 L 0 10 z" fill="#f3c77c"></path></marker>'
    + '</defs>',
  );

  if (!layout.nodes.length) {
    const cx = (layout.width / 2).toFixed(1);
    const cy = (layout.height / 2).toFixed(1);
    parts.push(`<text class="dep-empty-text" x="${cx}" y="${cy}" text-anchor="middle">没有可显示的模块依赖</text>`);
    return parts.join('');
  }

  const edgeParts: string[] = [];
  const labelParts: string[] = [];
  for (const edge of layout.edges) {
    const marker = edge.cycle ? 'dep-arrow-cycle' : edge.external ? 'dep-arrow-external' : 'dep-arrow';
    const classes = ['dep-edge', edge.external ? 'external' : '', edge.cycle ? 'cycle' : ''].filter(Boolean).join(' ');
    const location = edge.instances[0] ? `${edge.instances[0].file}:${edge.instances[0].line}` : '';
    const titleParts = [
      `${edge.from} → ${edge.to}`,
      `${edge.count} 个实例`,
      edge.external ? '外部/未知模块' : '',
      edge.cycle ? '循环依赖' : '',
      location,
    ].filter(Boolean);
    const title = titleParts.join(' · ');
    const dash = edge.external ? ' stroke-dasharray="5 4"' : '';
    edgeParts.push(
      `<path class="dep-edge-hit" data-from="${escapeXmlText(edge.from)}" data-to="${escapeXmlText(edge.to)}" d="${edge.path}" fill="none" stroke="transparent" stroke-width="12" pointer-events="stroke"><title>${escapeXmlText(title)}</title></path>`,
      `<path class="${classes}" data-from="${escapeXmlText(edge.from)}" data-to="${escapeXmlText(edge.to)}" d="${edge.path}" fill="none"${dash} marker-end="url(#${marker})"></path>`,
    );
    if (edge.label) {
      const labelW = Math.max(26, edge.label.length * 7 + 12);
      const lx = edge.labelX;
      const ly = edge.labelY;
      labelParts.push(
        `<g class="dep-edge-label-group" data-from="${escapeXmlText(edge.from)}" data-to="${escapeXmlText(edge.to)}">`
        + `<title>${escapeXmlText(title)}</title>`
        + `<rect class="dep-edge-label-bg" x="${(lx - labelW / 2).toFixed(1)}" y="${(ly - 9).toFixed(1)}" width="${labelW.toFixed(1)}" height="18" rx="4"></rect>`
        + `<text class="dep-edge-label" x="${lx.toFixed(1)}" y="${(ly + 4).toFixed(1)}" text-anchor="middle">${escapeXmlText(edge.label)}</text>`
        + '</g>',
      );
    }
  }

  const nodeParts: string[] = [];
  for (const node of layout.nodes) {
    const modifiers = [
      node.external ? 'external' : '',
      node.tb ? 'tb' : '',
      node.unused ? 'unused' : '',
      node.cycle ? 'cycle' : '',
      node.top ? 'top' : '',
      node.root ? 'root' : '',
    ].filter(Boolean);
    const classes = ['dep-node', ...modifiers].join(' ');
    const flags = [
      node.tb ? '测试平台' : '',
      node.external ? '外部/未知模块' : '',
      node.top ? '顶层' : '',
      node.unused ? '未使用' : '',
      node.cycle ? '循环依赖' : '',
      node.root && !node.top ? '根模块' : '',
    ].filter(Boolean);
    const titleParts = [
      node.name,
      ...flags,
      `扇入 ${node.fanIn}（${node.instanceIn} 实例）`,
      `扇出 ${node.fanOut}（${node.instanceOut} 实例）`,
      node.file ? `${node.file}:${node.line ?? 1}` : '',
    ].filter(Boolean);
    const title = titleParts.join(' · ');
    const maxNameChars = Math.max(8, Math.floor((node.width - 24) / 7.2));
    const nameText = truncate(node.name, maxNameChars);
    const metaText = `入 ${node.fanIn} · 出 ${node.fanOut}`;
    const badges: string[] = [];
    let bx = node.x + node.width - 8;
    for (const badge of node.badges) {
      const badgeW = Math.max(22, badge.label.length * 9 + 10);
      bx -= badgeW;
      const by = node.y + node.height - 27;
      badges.push(
        `<g class="dep-badge ${badge.kind}">`
        + `<rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${badgeW.toFixed(1)}" height="16" rx="4"></rect>`
        + `<text x="${(bx + badgeW / 2).toFixed(1)}" y="${(by + 11.5).toFixed(1)}" text-anchor="middle">${escapeXmlText(badge.label)}</text>`
        + '</g>',
      );
      bx -= 4;
    }
    nodeParts.push(
      `<g class="${classes}" data-module="${escapeXmlText(node.name)}"><title>${escapeXmlText(title)}</title>`
      + `<rect x="${node.x.toFixed(1)}" y="${node.y.toFixed(1)}" width="${node.width}" height="${node.height}" rx="10"></rect>`
      + `<text class="dep-node-name" x="${(node.x + 12).toFixed(1)}" y="${(node.y + 25).toFixed(1)}">${escapeXmlText(nameText)}</text>`
      + `<text class="dep-node-meta" x="${(node.x + 12).toFixed(1)}" y="${(node.y + node.height - 14).toFixed(1)}">${escapeXmlText(metaText)}</text>`
      + badges.join('')
      + '</g>',
    );
  }

  parts.push(...edgeParts, ...labelParts, ...nodeParts);
  return parts.join('');
}

export function renderDependencyDiagram(
  graph: DependencyGraphSubset,
  options: {
    nodeWidth?: number;
    nodeHeight?: number;
    gapX?: number;
    gapY?: number;
  } = {},
): DependencyDiagramRender {
  const layout = layoutDependencyGraph(graph, options);
  return {
    inner: dependencyDiagramInnerSvg(layout),
    width: layout.width,
    height: layout.height,
    layout,
  };
}
