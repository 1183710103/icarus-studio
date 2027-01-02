/*
 * Pure helpers for the command palette and quick open overlay:
 * subsequence fuzzy matching (Chinese/English labels), command filtering and
 * project-file ranking with recently opened files first.
 */

export interface FuzzyMatch {
  score: number;
  /** Matched character indices in the original candidate text. */
  positions: number[];
}

export interface PaletteCommand {
  id: string;
  title: string;
  category: string;
  shortcut?: string;
  keywords?: string[];
  run: () => void;
}

export interface FuzzyFilterResult<T> {
  item: T;
  score: number;
  positions: number[];
  index: number;
}

export interface QuickOpenFile {
  path: string;
  name: string;
  dir: string;
  recent: boolean;
  score: number;
  positions: number[];
}

const BOUNDARY_CHARS = new Set(['/', '\\', '_', '-', '.', ' ', ':', '(', ')', '[', ']', '#']);

function normalizeQuery(query: string): string {
  return query.trim().toLowerCase().replace(/\s+/g, '');
}

function isCamelBoundary(text: string, index: number): boolean {
  if (index <= 0) return false;
  const current = text[index];
  const previous = text[index - 1];
  return current >= 'A' && current <= 'Z' && previous >= 'a' && previous <= 'z';
}

/**
 * Subsequence fuzzy match. Returns null when the query characters do not
 * appear in order in the candidate. Scoring rewards prefix/exact matches,
 * consecutive characters and word/path boundaries; case is ignored but exact
 * case gets a small bonus.
 */
export function fuzzyMatch(query: string, text: string): FuzzyMatch | null {
  const q = normalizeQuery(query);
  if (!q) return { score: 0, positions: [] };
  if (!text) return null;
  const lowered = text.toLowerCase();
  const rawQuery = query.trim().replace(/\s+/g, '');
  const queryLower = rawQuery.toLowerCase();
  const positions: number[] = [];
  let score = 0;
  let previousIndex = -1;
  for (let i = 0; i < queryLower.length; i += 1) {
    const ch = queryLower[i];
    const index = lowered.indexOf(ch, previousIndex + 1);
    if (index < 0) return null;
    positions.push(index);
    score += 2;
    if (index === previousIndex + 1) score += 15;
    else if (previousIndex >= 0) score -= Math.min(index - previousIndex - 1, 10);
    if (index === 0) score += 20;
    else if (BOUNDARY_CHARS.has(text[index - 1]) || isCamelBoundary(text, index)) score += 12;
    if (text[index] === rawQuery[i]) score += 1;
    previousIndex = index;
  }
  if (lowered === q) score += 100;
  else if (lowered.startsWith(q)) score += 40;
  else if (lowered.includes(q)) score += 25;
  score -= Math.min(text.length, 200) * 0.05;
  return { score, positions };
}

function matchText(query: string, text: string | string[]): FuzzyMatch | null {
  const candidates = Array.isArray(text) ? text : [text];
  let best: FuzzyMatch | null = null;
  for (const candidate of candidates) {
    const result = fuzzyMatch(query, candidate);
    if (!result) continue;
    if (!best || result.score > best.score) best = result;
  }
  return best;
}

/** Filter and rank items by fuzzy score; stable for ties and empty queries. */
export function fuzzyFilter<T>(
  items: T[],
  query: string,
  textOf: (item: T) => string | string[],
): FuzzyFilterResult<T>[] {
  const empty = !normalizeQuery(query);
  const results: FuzzyFilterResult<T>[] = [];
  items.forEach((item, index) => {
    if (empty) {
      results.push({ item, score: 0, positions: [], index });
      return;
    }
    const match = matchText(query, textOf(item));
    if (!match) return;
    results.push({ item, score: match.score, positions: match.positions, index });
  });
  if (!empty) {
    results.sort((a, b) => b.score - a.score || a.index - b.index);
  }
  return results;
}

/** Normalize a project-relative file path to forward slashes. */
export function normalizeProjectPath(file: string): string {
  return file.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
}

function quickOpenEntry(path: string, recent: boolean, score: number, positions: number[]): QuickOpenFile {
  const normalized = normalizeProjectPath(path);
  const slash = normalized.lastIndexOf('/');
  return {
    path: normalized,
    name: slash >= 0 ? normalized.slice(slash + 1) : normalized,
    dir: slash >= 0 ? normalized.slice(0, slash) : '',
    recent,
    score,
    positions,
  };
}

/**
 * Build the Quick Open list. With an empty query, recently opened project
 * files come first (most recent first), followed by remaining files sorted by
 * path. With a query, files are fuzzy-filtered on their path and sorted by
 * score with recent files winning ties.
 */
export function filterQuickOpenFiles(
  files: string[],
  query: string,
  recentFiles: string[] = [],
  limit = 200,
): QuickOpenFile[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const file of files) {
    const normalized = normalizeProjectPath(file);
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    unique.push(normalized);
  }
  const recentOrder: string[] = [];
  const recentRank = new Map<string, number>();
  for (const file of recentFiles) {
    const normalized = normalizeProjectPath(file);
    if (!seen.has(normalized) || recentRank.has(normalized)) continue;
    recentRank.set(normalized, recentOrder.length);
    recentOrder.push(normalized);
  }
  const max = Math.max(1, limit);
  if (!normalizeQuery(query)) {
    const ordered = [...recentOrder, ...unique.filter(file => !recentRank.has(file)).sort((a, b) => a.localeCompare(b))];
    return ordered.slice(0, max).map(file => quickOpenEntry(file, recentRank.has(file), 0, []));
  }
  const results: Array<QuickOpenFile & { rank: number }> = [];
  for (const file of unique) {
    const match = fuzzyMatch(query, file);
    if (!match) continue;
    const rank = recentRank.get(file);
    results.push({ ...quickOpenEntry(file, rank !== undefined, match.score, match.positions), rank: rank ?? Number.MAX_SAFE_INTEGER });
  }
  results.sort((a, b) => b.score - a.score || a.rank - b.rank || a.path.localeCompare(b.path));
  return results.slice(0, max).map(({ rank: _rank, ...entry }) => entry);
}
