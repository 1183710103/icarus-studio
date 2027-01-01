/*
 * Simple line-based project-wide search/replace used by the workbench.
 * Pure TypeScript so it can be unit tested without DOM or Node APIs.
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
}

export interface SearchFilesResult {
  matches: SearchMatch[];
  totalMatches: number;
  filesSearched: number;
  truncated: boolean;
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
    return new RegExp(source, options.caseSensitive ? 'g' : 'gi');
  } catch (error) {
    throw new Error(`正则表达式无效：${(error as Error).message}`);
  }
}

export function searchText(file: string, text: string, query: string, options: SearchOptions = {}): SearchMatch[] {
  const regex = compileSearchPattern(query, options);
  const matches: SearchMatch[] = [];
  const lines = text.split(/\r?\n/);
  for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
    const lineText = lines[lineIndex];
    regex.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = regex.exec(lineText)) !== null) {
      if (match[0].length === 0) {
        regex.lastIndex += 1;
        if (regex.lastIndex > lineText.length) break;
        continue;
      }
      matches.push({
        file,
        line: lineIndex + 1,
        column: match.index + 1,
        endColumn: match.index + match[0].length + 1,
        lineText,
        matchText: match[0],
      });
    }
  }
  return matches;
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
  const next = text.replace(regex, (...args) => {
    count += 1;
    if (!options.regex) return replacement;
    // Support $1..$99 capture references for regex replacements.
    const groups = args.slice(1, -2) as (string | undefined)[];
    return replacement.replace(/\$(\$|\d{1,2})/g, (_whole, token: string) => {
      if (token === '$') return '$';
      const index = Number(token);
      return groups[index - 1] ?? '';
    });
  });
  return { text: next, count };
}
