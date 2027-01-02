import type { Design } from '../design';
import type { Netlist } from '../protocol';

export interface SourceLocation {
  file: string;
  startLine: number;
  endLine: number;
}

export interface SourceProbeQuery {
  /** Path normalized relative to the project root (or matching Yosys src). */
  file: string;
  startLine: number;
  endLine?: number;
  /** Optional project root used to strip absolute source paths. */
  root?: string;
}

export type SourceProbeKind = 'cell' | 'port' | 'net' | 'module';

export interface SourceProbeMatch {
  scopeId: string;
  scopeLabel: string;
  moduleName: string;
  partId?: string;
  partName?: string;
  signalId?: string;
  kind: SourceProbeKind;
  file: string;
  startLine: number;
  endLine: number;
}

/** Parse Yosys src attributes such as `a.v:10.1-12.3|b.v:4`. */
export function parseSourceAttribute(raw: string | undefined): SourceLocation[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  const locations: SourceLocation[] = [];
  for (const segment of raw.split('|')) {
    const text = segment.trim();
    if (!text) continue;
    const match = /^(.*):(\d+)(?:\.\d+)?(?:-(\d+)(?:\.\d+)?)?$/.exec(text);
    if (!match) continue;
    const file = match[1].trim().replace(/^"|"$/g, '').replace(/\\/g, '/');
    const startLine = Number(match[2]);
    const endLine = match[3] ? Number(match[3]) : startLine;
    if (!file || !Number.isInteger(startLine) || startLine < 1) continue;
    locations.push({ file, startLine, endLine: Math.max(startLine, Number.isInteger(endLine) ? endLine : startLine) });
  }
  return locations;
}

export function normalizeProbePath(file: string, root = ''): string {
  let cleaned = file.trim().replace(/\\/g, '/').replace(/^"|"$/g, '');
  const normalizedRoot = root.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalizedRoot && cleaned.startsWith(normalizedRoot + '/')) {
    cleaned = cleaned.slice(normalizedRoot.length + 1);
  }
  cleaned = cleaned.replace(/^\.\//, '').replace(/\/{2,}/g, '/');
  return cleaned;
}

export function findMatchingSourceLocation(
  locations: SourceLocation[],
  query: SourceProbeQuery,
): SourceLocation | undefined {
  const queryFile = normalizeProbePath(query.file, query.root ?? '');
  const startLine = Math.max(1, Math.trunc(query.startLine));
  const endLine = Math.max(startLine, Math.trunc(query.endLine ?? startLine));
  for (const location of locations) {
    if (normalizeProbePath(location.file, query.root) !== queryFile) continue;
    if (location.startLine <= endLine && location.endLine >= startLine) return location;
  }
  return undefined;
}

function resolveScopeModule(netlist: Netlist, scopeId: string) {
  const modules = (netlist as unknown as { modules?: Record<string, any> }).modules;
  if (!modules) return undefined;
  let path: string[];
  try {
    const parsed = JSON.parse(scopeId) as unknown;
    if (!Array.isArray(parsed) || !parsed.every(item => typeof item === 'string') || !parsed.length) return undefined;
    path = parsed;
  } catch {
    return undefined;
  }
  let moduleName = path[0];
  let mod = modules[moduleName];
  for (let i = 1; i < path.length && mod; i += 1) {
    const cell = mod.cells?.[path[i]];
    if (!cell) return undefined;
    moduleName = cell.type;
    mod = modules[moduleName];
  }
  if (!mod) return undefined;
  return { path, moduleName, mod, modules };
}

/** Resolve the first source location for one schematic part (forward probe helper). */
export function resolvePartSourceLocation(
  netlist: Netlist,
  scopeId: string,
  partName: string,
  isSignal = false,
): SourceLocation | undefined {
  const resolved = resolveScopeModule(netlist, scopeId);
  if (!resolved) return undefined;
  const { moduleName, mod, modules } = resolved;
  const raw = mod.cells?.[partName]?.attributes?.src
    ?? mod.netnames?.[partName]?.attributes?.src
    ?? mod.ports?.[partName]?.attributes?.src
    ?? (isSignal ? undefined : modules[moduleName]?.attributes?.src);
  return parseSourceAttribute(typeof raw === 'string' ? raw : undefined)[0];
}

/**
 * Build the reverse source-to-schematic map on demand for a source line/range.
 * Matches cells/netnames/ports src attributes across every compiled scope and
 * falls back to a scope-level match for the module's own src attribute.
 */
export function findSourceProbeMatches(netlist: Netlist, design: Design, query: SourceProbeQuery): SourceProbeMatch[] {
  const matches: SourceProbeMatch[] = [];
  const modules = (netlist as unknown as { modules?: Record<string, any> }).modules;
  if (!modules) return matches;
  const queryFile = normalizeProbePath(query.file, query.root ?? '');

  for (const scope of design.scopes) {
    const resolved = resolveScopeModule(netlist, scope.id);
    if (!resolved) continue;
    const { moduleName, mod } = resolved;
    const matchedNames = new Set<string>();

    for (const part of scope.parts) {
      const raw = mod.cells?.[part.name]?.attributes?.src
        ?? mod.netnames?.[part.name]?.attributes?.src
        ?? mod.ports?.[part.name]?.attributes?.src;
      if (typeof raw !== 'string') continue;
      const location = findMatchingSourceLocation(parseSourceAttribute(raw), query);
      if (!location) continue;
      const kind: SourceProbeKind = mod.cells?.[part.name] ? 'cell' : mod.ports?.[part.name] ? 'port' : 'net';
      matchedNames.add(part.name);
      matches.push({
        scopeId: scope.id,
        scopeLabel: scope.label,
        moduleName,
        partId: part.id,
        partName: part.name,
        kind,
        file: location.file,
        startLine: location.startLine,
        endLine: location.endLine,
      });
    }

    // Netnames that do not map to a visible schematic part still locate the scope.
    for (const [name, rawNet] of Object.entries(mod.netnames ?? {})) {
      const net = rawNet as { hide_name?: number; attributes?: Record<string, string> };
      if (matchedNames.has(name) || net.hide_name || name.startsWith('$')) continue;
      const raw = net.attributes?.src;
      if (typeof raw !== 'string') continue;
      const location = findMatchingSourceLocation(parseSourceAttribute(raw), query);
      if (!location) continue;
      matches.push({
        scopeId: scope.id,
        scopeLabel: scope.label,
        moduleName,
        partName: name,
        signalId: JSON.stringify([...resolved.path, name]),
        kind: 'net',
        file: location.file,
        startLine: location.startLine,
        endLine: location.endLine,
      });
    }

    const moduleRaw = modules[moduleName]?.attributes?.src;
    const moduleMatched = matches.some(match => match.scopeId === scope.id);
    if (!moduleMatched && typeof moduleRaw === 'string') {
      const location = findMatchingSourceLocation(parseSourceAttribute(moduleRaw), query);
      if (location) {
        matches.push({
          scopeId: scope.id,
          scopeLabel: scope.label,
          moduleName,
          partName: moduleName,
          kind: 'module',
          file: location.file,
          startLine: location.startLine,
          endLine: location.endLine,
        });
      }
    }
  }

  return matches.filter(match => normalizeProbePath(match.file, query.root) === queryFile);
}
