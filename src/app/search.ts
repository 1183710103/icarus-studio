/*
 * Project-wide search/replace used by the workbench.
 * Pure TypeScript so it can be unit tested without DOM or Node APIs.
 *
 * Literal search stays line-based; regex search runs over the whole file with
 * the `m` flag so patterns can span multiple lines while `^`/`$` still match
 * line boundaries. Multi-line matches carry `endLine` and line/column map for
 * editor jump selection and replacement preview.
 */
export interface SearchOptions {
  caseSensitive?: boolean;
  regex?: boolean;
  wholeWord?: boolean;
}

export interface SearchMatch {
  file: string;
  line: number;
  column: number;
  endColumn: number;
  lineText: string;
  matchText: string;
  /** End line of a multi-line regex match (omitted for single-line matches). */
  endLine?: number;
}

export interface SearchFilesResult {
  matches: SearchMatch[];
  totalMatches: number;
  filesSearched: number;
  truncated: boolean;
}

export interface ReplacePreviewEntry {
  line: number;
  endLine?: number;
  before: string;
  after: string;
}

export interface ReplacePreviewFile {
  file: string;
  matches: number;
  changes: ReplacePreviewEntry[];
}

export interface ReplacePreview {
  files: ReplacePreviewFile[];
  totalMatches: number;
  changedFiles: number;
}

const MAX_MATCHES = 2000;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function compileSearchPattern(query: string, options: SearchOptions = {}): RegExp {
  if (!query) throw new Error('请输入查找内容');
  let source = options.regex ? query : escapeRegExp(query);
  if (options.wholeWord) source = `\\b(?:${source})\\b`;
  try {
    return new RegExp(source, `g${options.caseSensitive ? '' : 'i'}${options.regex ? 'm' : ''}`);
  } catch (error) {
    throw new Error(`正则表达式无效：${(error as Error).message}`);
  }
}

/** Expand $1..$99 and $$ capture references in a regex replacement string. */
function expandReplacement(replacement: string, groups: (string | undefined)[]): string {
  return replacement.replace(/\$(\$|\d{1,2})/g, (_whole, token: string) => {
    if (token === '$') return '$';
    const index = Number(token);
    return groups[index - 1] ?? '';
  });
}

function lineStartsFor(text: string): number[] {
  const starts = [0];
  for (let i = 0; i < text.length; i += 1) {
    if (text[i] === '\n') starts.push(i + 1);
  }
  return starts;
}

function lineIndexAt(starts: number[], offset: number): number {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

interface RawMatch {
  matchText: string;
  groups: (string | undefined)[];
  index: number;
  end: number;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  lineText: string;
}

function collectMatches(text: string, query: string, options: SearchOptions = {}): RawMatch[] {
  const regex = compileSearchPattern(query, options);
  const raw: RawMatch[] = [];
  if (!options.regex) {
    const lines = text.split(/\r?\n/);
    const starts = lineStartsFor(text);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const lineText = lines[lineIndex];
      const lineStart = starts[lineIndex] ?? 0;
      regex.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(lineText)) !== null) {
        if (match[0].length === 0) {
          regex.lastIndex += 1;
          if (regex.lastIndex > lineText.length) break;
          continue;
        }
        const column = match.index + 1;
        const endColumn = column + match[0].length;
        raw.push({
          matchText: match[0], groups: [], index: lineStart + match.index,
          end: lineStart + match.index + match[0].length,
          line: lineIndex + 1, column, endLine: lineIndex + 1, endColumn, lineText,
        });
      }
    }
    return raw;
  }
  const lines = text.split(/\r?\n/);
  const starts = lineStartsFor(text);
  const lineTextAt = (lineIndex: number): string => lines[lineIndex] ?? '';
  regex.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    if (match[0].length === 0) {
      regex.lastIndex += 1;
      if (regex.lastIndex > text.length) break;
      continue;
    }
    const start = match.index;
    const end = start + match[0].length;
    const startLineIndex = lineIndexAt(starts, start);
    const endLineIndex = lineIndexAt(starts, end);
    const column = start - starts[startLineIndex] + 1;
    const endColumn = end - starts[endLineIndex] + 1;
    raw.push({
      matchText: match[0], groups: match.slice(1), index: start, end,
      line: startLineIndex + 1, column, endLine: endLineIndex + 1, endColumn,
      lineText: lineTextAt(startLineIndex),
    });
  }
  return raw;
}

export function searchText(file: string, text: string, query: string, options: SearchOptions = {}): SearchMatch[] {
  return collectMatches(text, query, options).map(match => ({
    file,
    line: match.line,
    column: match.column,
    endColumn: match.endColumn,
    lineText: match.lineText,
    matchText: match.matchText,
    ...(match.endLine !== match.line ? { endLine: match.endLine } : {}),
  }));
}

export function searchFiles(
  files: { path: string; text: string }[],
  query: string,
  options: SearchOptions = {},
): SearchFilesResult {
  const matches: SearchMatch[] = [];
  let totalMatches = 0;
  let truncated = false;
  for (const file of files) {
    const found = searchText(file.path, file.text, query, options);
    totalMatches += found.length;
    if (matches.length < MAX_MATCHES) {
      const room = MAX_MATCHES - matches.length;
      matches.push(...found.slice(0, room));
      if (found.length > room) truncated = true;
    } else if (found.length) {
      truncated = true;
    }
  }
  return { matches, totalMatches, filesSearched: files.length, truncated };
}

export function replaceText(text: string, query: string, options: SearchOptions, replacement: string): { text: string; count: number } {
  const regex = compileSearchPattern(query, options);
  let count = 0;
  const next = text.replace(regex, (...rawArgs: unknown[]) => {
    count += 1;
    if (!options.regex) return replacement;
    const args = rawArgs;
    let end = args.length;
    if (end > 0 && args[end - 1] !== null && typeof args[end - 1] === 'object') end -= 1; // named groups object
    if (end >= 2 && typeof args[end - 2] === 'number' && typeof args[end - 1] === 'string') end -= 2;
    const groups = args.slice(1, end) as (string | undefined)[];
    return expandReplacement(replacement, groups);
  });
  return { text: next, count };
}

/** Build a list of changed lines before applying project-wide replacement. */
export function buildReplacePreview(
  files: { path: string; text: string }[],
  query: string,
  options: SearchOptions = {},
  replacement: string,
): ReplacePreview {
  const previewFiles: ReplacePreviewFile[] = [];
  let totalMatches = 0;
  for (const file of files) {
    const raw = collectMatches(file.text, query, options);
    if (!raw.length) continue;
    totalMatches += raw.length;
    const lines = file.text.split(/\r?\n/);
    const starts = lineStartsFor(file.text);
    const changes: ReplacePreviewEntry[] = [];
    const singleLine = new Map<number, RawMatch[]>();
    const multiLine: RawMatch[] = [];
    for (const match of raw) {
      if (match.endLine === match.line) {
        const list = singleLine.get(match.line) ?? [];
        list.push(match);
        singleLine.set(match.line, list);
      } else {
        multiLine.push(match);
      }
    }
    for (const [line, matches] of [...singleLine].sort((a, b) => a[0] - b[0])) {
      const lineStart = starts[line - 1] ?? 0;
      const before = lines[line - 1] ?? '';
      let after = before;
      for (const match of [...matches].sort((a, b) => b.column - a.column)) {
        const replacementText = options.regex ? expandReplacement(replacement, match.groups) : replacement;
        const relStart = match.index - lineStart;
        const relEnd = match.end - lineStart;
        after = after.slice(0, relStart) + replacementText + after.slice(relEnd);
      }
      changes.push({ line, before, after });
    }
    for (const match of multiLine) {
      const startLineIndex = match.line - 1;
      const endLineIndex = match.endLine - 1;
      const blockStart = starts[startLineIndex] ?? 0;
      let blockEnd = endLineIndex + 1 < starts.length ? starts[endLineIndex + 1] - 1 : file.text.length;
      if (blockEnd > blockStart && file.text[blockEnd - 1] === '\r') blockEnd -= 1;
      const before = file.text.slice(blockStart, blockEnd);
      const replacementText = options.regex ? expandReplacement(replacement, match.groups) : replacement;
      const suffix = match.end <= blockEnd ? file.text.slice(match.end, blockEnd) : '';
      const after = file.text.slice(blockStart, match.index) + replacementText + suffix;
      changes.push({ line: match.line, endLine: match.endLine, before, after });
    }
    changes.sort((a, b) => a.line - b.line);
    previewFiles.push({ file: file.path, matches: raw.length, changes });
  }
  return { files: previewFiles, totalMatches, changedFiles: previewFiles.length };
}
