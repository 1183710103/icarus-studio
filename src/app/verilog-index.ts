/*
 * Lightweight Verilog-2005 project index used by the editor language services
 * (hover, go-to-definition, references, rename, document symbols).
 *
 * It is intentionally tolerant: incomplete code and unknown constructs are
 * skipped rather than raising errors. It does not replace Icarus/slang
 * semantic checking; it only indexes declarations and identifier occurrences.
 */

export type SymbolKind =
  | 'module' | 'port' | 'wire' | 'reg' | 'integer' | 'genvar' | 'time' | 'real'
  | 'event' | 'parameter' | 'localparam' | 'instance' | 'function' | 'task' | 'macro' | 'other';

export interface SymbolInfo {
  key: string;
  kind: SymbolKind;
  name: string;
  moduleName: string;
  file: string;
  line: number;
  column: number;
  endColumn: number;
  rangeText?: string;
  signed?: boolean;
  direction?: 'input' | 'output' | 'inout';
  /** Additional description, e.g. net type ("reg", "wire") or instance module type. */
  detail?: string;
  /** True for non-ANSI header ports whose body declaration has not been seen yet. */
  placeholder?: boolean;
  /** Preprocessor macro parameter list (without parentheses). */
  macroParams?: string;
  /** Preprocessor macro replacement text. */
  macroBody?: string;
  /** Default value expression of a parameter/localparam, when present. */
  parameterValue?: string;
  /** Leading comment text extracted immediately above the declaration. */
  docComment?: string;
}

export interface IndexedOccurrence {
  name: string;
  file: string;
  line: number;
  column: number;
  endColumn: number;
  start: number;
  end: number;
  moduleName: string;
  role: 'moduleDecl' | 'moduleRef' | 'decl' | 'ref' | 'portLabel' | 'paramLabel' | 'include';
  targetKey?: string;
  moduleType?: string;
  /** Named parameter override expression text for `paramLabel` occurrences. */
  value?: string;
}

export interface ModuleInfo {
  name: string;
  file: string;
  line: number;
  column: number;
  endColumn: number;
  symbols: Map<string, SymbolInfo>;
  /** Port names in declaration order (as far as parsed). */
  portNames: string[];
  /** Leading comment text extracted immediately above the module declaration. */
  docComment?: string;
}

export interface ProjectIndex {
  modules: Map<string, ModuleInfo>;
  symbols: Map<string, SymbolInfo>;
  occurrences: IndexedOccurrence[];
  byFile: Map<string, IndexedOccurrence[]>;
}

interface Token {
  kind: 'ident' | 'keyword' | 'number' | 'symbol' | 'directive' | 'system';
  text: string;
  line: number;
  column: number;
  start: number;
  end: number;
  index: number;
}

const KEYWORDS = new Set([
  'always', 'and', 'assign', 'automatic', 'begin', 'buf', 'bufif0', 'bufif1', 'case', 'casex', 'casez',
  'cell', 'cmos', 'config', 'deassign', 'default', 'defparam', 'design', 'disable', 'edge', 'else', 'end',
  'endcase', 'endconfig', 'endfunction', 'endgenerate', 'endmodule', 'endprimitive', 'endspecify', 'endtable',
  'endtask', 'event', 'for', 'force', 'forever', 'fork', 'function', 'generate', 'genvar', 'highz0', 'highz1',
  'if', 'ifnone', 'incdir', 'include', 'initial', 'inout', 'input', 'instance', 'integer', 'join', 'large',
  'liblist', 'library', 'localparam', 'macromodule', 'medium', 'module', 'nand', 'negedge', 'nmos', 'nor',
  'noshowcancelled', 'not', 'notif0', 'notif1', 'or', 'output', 'parameter', 'pmos', 'posedge', 'primitive',
  'pull0', 'pull1', 'pulldown', 'pullup', 'pulsestyle_onevent', 'pulsestyle_ondetect', 'rcmos', 'real',
  'realtime', 'reg', 'release', 'repeat', 'rnmos', 'rpmos', 'rtran', 'rtranif0', 'rtranif1', 'scalared',
  'showcancelled', 'signed', 'small', 'specify', 'specparam', 'strong0', 'strong1', 'supply0', 'supply1',
  'table', 'task', 'time', 'tran', 'tranif0', 'tranif1', 'tri', 'tri0', 'tri1', 'triand', 'trior', 'trireg',
  'unsigned', 'use', 'uwire', 'vectored', 'wait', 'wand', 'weak0', 'weak1', 'while', 'wire', 'wor', 'xnor', 'xor',
  // A few SystemVerilog keywords tolerated in source but treated as types.
  'logic', 'bit', 'byte', 'shortint', 'int', 'longint',
]);

const DIRECTION = new Set(['input', 'output', 'inout']);
const NET_TYPES = new Set([
  'wire', 'reg', 'integer', 'genvar', 'time', 'real', 'realtime', 'event',
  'tri', 'tri0', 'tri1', 'triand', 'trior', 'trireg', 'wand', 'wor',
  'supply0', 'supply1', 'uwire', 'logic', 'bit', 'byte', 'shortint', 'int', 'longint',
]);
const PREFIX_KEYWORDS = new Set([...NET_TYPES, 'signed', 'unsigned', 'scalared', 'vectored', 'automatic', 'parameter', 'localparam']);

function isIdentStart(ch: string): boolean {
  return /[A-Za-z_]/.test(ch);
}
function isIdentPart(ch: string): boolean {
  return /[A-Za-z0-9_$]/.test(ch);
}

export function lexVerilog(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  let line = 1;
  let column = 1;
  const len = text.length;
  const advance = (n = 1) => {
    for (let k = 0; k < n && i < len; k += 1) {
      if (text[i] === '\n') { line += 1; column = 1; } else { column += 1; }
      i += 1;
    }
  };
  const push = (kind: Token['kind'], start: number, startLine: number, startCol: number) => {
    tokens.push({ kind, text: text.slice(start, i), line: startLine, column: startCol, start, end: i, index: tokens.length });
  };
  while (i < len) {
    const ch = text[i];
    if (/\s/.test(ch)) { advance(); continue; }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < len && text[i] !== '\n') advance();
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      advance(2);
      while (i < len && !(text[i] === '*' && text[i + 1] === '/')) advance();
      if (i < len) advance(2);
      continue;
    }
    if (ch === '"') {
      advance();
      while (i < len) {
        if (text[i] === '\\') { advance(2); continue; }
        if (text[i] === '"') { advance(); break; }
        advance();
      }
      continue;
    }
    const start = i;
    const startLine = line;
    const startCol = column;
    if (ch === '`') {
      advance();
      while (i < len && isIdentPart(text[i])) advance();
      push('directive', start, startLine, startCol);
      continue;
    }
    if (ch === '$') {
      advance();
      while (i < len && isIdentPart(text[i])) advance();
      push('system', start, startLine, startCol);
      continue;
    }
    if (isIdentStart(ch)) {
      advance();
      while (i < len && isIdentPart(text[i])) advance();
      const word = text.slice(start, i);
      push(KEYWORDS.has(word) ? 'keyword' : 'ident', start, startLine, startCol);
      continue;
    }
    if (ch === '\\') {
      // Escaped identifier: consume until whitespace.
      advance();
      while (i < len && !/\s/.test(text[i])) advance();
      push('ident', start, startLine, startCol);
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "'" && /[bBoOdDhHsS]/.test(text[i + 1] ?? ''))) {
      if (/[0-9]/.test(ch)) {
        advance();
        while (i < len && /[0-9_]/.test(text[i])) advance();
        if (text[i] === '.' && /[0-9]/.test(text[i + 1] ?? '')) {
          advance();
          while (i < len && /[0-9_]/.test(text[i])) advance();
        }
        if ((text[i] === 'e' || text[i] === 'E') && /[0-9+-]/.test(text[i + 1] ?? '')) {
          advance();
          if (text[i] === '+' || text[i] === '-') advance();
          while (i < len && /[0-9]/.test(text[i])) advance();
        }
      }
      if (text[i] === "'") {
        advance();
        if (text[i] === 's' || text[i] === 'S') advance();
        if (/[bBoOdDhH]/.test(text[i] ?? '')) {
          advance();
          while (i < len && /[0-9a-fA-FxXzZ_?]/.test(text[i])) advance();
        } else if (/[01xXzZ]/.test(text[i] ?? '')) {
          advance();
        }
      }
      push('number', start, startLine, startCol);
      continue;
    }
    advance();
    push('symbol', start, startLine, startCol);
  }
  return tokens;
}

interface PrefixInfo {
  next: number;
  direction?: 'input' | 'output' | 'inout';
  rangeText?: string;
  signed?: boolean;
  typeText?: string;
}

function findMatching(tokens: Token[], openIndex: number, end: number, open: string, close: string): number {
  let depth = 0;
  for (let i = openIndex; i < end; i += 1) {
    const t = tokens[i].text;
    if (t === open) depth += 1;
    else if (t === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function parsePrefix(tokens: Token[], start: number, end: number): PrefixInfo {
  let j = start;
  let direction: PrefixInfo['direction'];
  let rangeText: string | undefined;
  let signed: boolean | undefined;
  let typeText: string | undefined;
  while (j < end) {
    const t = tokens[j];
    if (t.kind === 'keyword' && DIRECTION.has(t.text)) {
      direction = t.text as PrefixInfo['direction'];
      j += 1;
      continue;
    }
    if (t.kind === 'keyword' && NET_TYPES.has(t.text)) {
      typeText = t.text;
      j += 1;
      continue;
    }
    if (t.kind === 'keyword' && (t.text === 'signed' || t.text === 'unsigned')) {
      signed = t.text === 'signed';
      j += 1;
      continue;
    }
    if (t.kind === 'keyword' && (t.text === 'scalared' || t.text === 'vectored' || t.text === 'automatic')) {
      j += 1;
      continue;
    }
    if (t.text === '[') {
      const close = findMatching(tokens, j, end, '[', ']');
      if (close < 0) break;
      if (!rangeText) rangeText = tokens.slice(j, close + 1).map(x => x.text).join('');
      j = close + 1;
      continue;
    }
    break;
  }
  return { next: j, direction, rangeText, signed, typeText };
}

function splitTopLevel(tokens: Token[], start: number, end: number, delimiter = ','): Array<[number, number]> {
  const parts: Array<[number, number]> = [];
  let depth = 0;
  let segStart = start;
  for (let i = start; i < end; i += 1) {
    const t = tokens[i].text;
    if (t === '(' || t === '[' || t === '{') depth += 1;
    else if (t === ')' || t === ']' || t === '}') depth = Math.max(0, depth - 1);
    else if (t === delimiter && depth === 0) {
      parts.push([segStart, i]);
      segStart = i + 1;
    }
  }
  if (segStart < end) parts.push([segStart, end]);
  return parts;
}

function findTopLevel(tokens: Token[], start: number, end: number, text: string): number {
  let depth = 0;
  for (let i = start; i < end; i += 1) {
    const t = tokens[i].text;
    if (t === '(' || t === '[' || t === '{') depth += 1;
    else if (t === ')' || t === ']' || t === '}') depth = Math.max(0, depth - 1);
    else if (depth === 0 && t === text) return i;
  }
  return -1;
}

function findSemicolon(tokens: Token[], start: number, end: number): number {
  return findTopLevel(tokens, start, end, ';');
}

function firstDeclaredIdent(tokens: Token[], start: number, end: number): Token | undefined {
  let depth = 0;
  for (let i = start; i < end; i += 1) {
    const tk = tokens[i];
    if (tk.text === '=' && depth === 0) return undefined;
    if (tk.text === '(' || tk.text === '[' || tk.text === '{') { depth += 1; continue; }
    if (tk.text === ')' || tk.text === ']' || tk.text === '}') { depth = Math.max(0, depth - 1); continue; }
    if (depth === 0 && tk.kind === 'ident') return tk;
  }
  return undefined;
}

function varKind(typeText: string | undefined): SymbolKind {
  switch (typeText) {
    case 'reg': return 'reg';
    case 'integer': case 'int': return 'integer';
    case 'genvar': return 'genvar';
    case 'time': return 'time';
    case 'real': case 'realtime': return 'real';
    case 'event': return 'event';
    default: return 'wire';
  }
}

function symbolKey(moduleName: string, name: string): string {
  return `sym:${moduleName}#${name}`;
}

/** Strip comment markers and normalize one extracted comment block into plain text. */
function normalizeExtractedComment(text: string): string | undefined {
  const clean = text
    .replace(/\r\n?|\n/g, ' ')
    .replace(/\*\//g, '* /')
    .replace(/\/\*/g, '/ *')
    .replace(/[ \t]+/g, ' ')
    .trim();
  return clean || undefined;
}

/** Extract contiguous comments immediately above a 1-based source line. */
function extractLeadingCommentFromLines(lines: string[], line: number): string | undefined {
  let idx = Math.min(lines.length, Math.max(0, Math.trunc(line) - 1)) - 1;
  const parts: string[] = [];
  while (idx >= 0) {
    const trimmed = lines[idx].trim();
    if (!trimmed) break;
    if (trimmed.startsWith('//')) {
      const text = normalizeExtractedComment(trimmed.replace(/^\/\/+/, ''));
      if (text) parts.unshift(text);
      idx -= 1;
      continue;
    }
    if (trimmed.endsWith('*/')) {
      let start = idx;
      while (start >= 0 && !lines[start].includes('/*')) start -= 1;
      if (start < 0 || !lines[start].trim().startsWith('/*')) break;
      const block = lines.slice(start, idx + 1).join('\n');
      const open = block.indexOf('/*');
      const close = block.lastIndexOf('*/');
      if (open < 0 || close <= open) break;
      const body = block.slice(open + 2, close)
        .split(/\r?\n/)
        .map(part => part.replace(/^\s*\*+\s?/, '').trim())
        .filter(Boolean)
        .join(' ');
      const text = normalizeExtractedComment(body);
      if (text) parts.unshift(text);
      idx = start - 1;
      continue;
    }
    break;
  }
  return parts.length ? normalizeExtractedComment(parts.join(' ')) : undefined;
}

/** Extract contiguous leading comments (line or block) immediately above a 1-based line. */
export function extractLeadingComment(source: string, line: number): string | undefined {
  return extractLeadingCommentFromLines(source.replace(/\r\n?/g, '\n').split('\n'), line);
}

export interface BuildIndexOptions {
  /** Preprocessor macro names enabled for the project (e.g. config.defines). */
  defines?: string[];
  /** Project-relative directories searched for `include files. */
  includeDirs?: string[];
}

/** Expand simple `define/undef/ifdef/ifndef/elsif/else/endif conditionals while preserving offsets. */
export interface MacroDefinitionInfo {
  name: string;
  line: number;
  column: number;
  endColumn: number;
  start: number;
  end: number;
  params?: string;
  body: string;
}

export interface MacroDirectiveRefInfo {
  name: string;
  line: number;
  column: number;
  endColumn: number;
  start: number;
  end: number;
}

export interface IncludeRefInfo {
  path: string;
  line: number;
  column: number;
  endColumn: number;
  start: number;
  end: number;
}

export interface PreprocessedVerilog {
  text: string;
  definitions: MacroDefinitionInfo[];
  directiveRefs: MacroDirectiveRefInfo[];
  includeRefs: IncludeRefInfo[];
}

export interface PreprocessOptions {
  /** Project-relative path of the file being preprocessed (enables include expansion). */
  filePath?: string;
  /** Project files available for resolving `include directives. */
  fileTexts?: ReadonlyMap<string, string>;
  /** Project-relative include search directories. */
  includeDirs?: string[];
  /** Internal cycle guard; callers normally omit this. */
  includeStack?: Set<string>;
}

function normalizeProjectPath(input: string): string {
  const parts: string[] = [];
  for (const part of input.replace(/\\/g, '/').split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') { parts.pop(); continue; }
    parts.push(part);
  }
  return parts.join('/');
}

/** Resolve an `include path relative to the including file, then project include directories. */
export function resolveProjectInclude(
  fromFile: string,
  includePath: string,
  files: { has(path: string): boolean },
  includeDirs: string[] = [],
): string | undefined {
  const fromDir = fromFile.replace(/\\/g, '/').split('/').slice(0, -1).join('/');
  const cleanPath = includePath.replace(/\\/g, '/');
  const candidates = [fromDir ? `${fromDir}/${cleanPath}` : cleanPath];
  for (const dir of includeDirs) {
    const base = dir.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    candidates.push(base ? `${base}/${cleanPath}` : cleanPath);
  }
  for (const candidate of candidates) {
    const normalized = normalizeProjectPath(candidate);
    if (normalized && files.has(normalized)) return normalized;
  }
  return undefined;
}

/**
 * Preprocess `define/undef/ifdef/ifndef/elsif/else/endif while preserving
 * offsets, and collect active macro definitions plus conditional/undef
 * directive references for language services.
 *
 * When `options.filePath` and `options.fileTexts` are provided, active
 * `include directives recursively preprocess project files using the same
 * macro state (so header `define`s affect following conditionals) with a
 * stack-based cycle guard. Inactive branch includes are ignored.
 */
export function preprocessVerilogDetailed(text: string, defines: Set<string>, options: PreprocessOptions = {}): PreprocessedVerilog {
  const lines = text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
  const stack: { parentActive: boolean; branchTaken: boolean }[] = [];
  let active: boolean = true;
  let blockComment = false;
  let out = '';
  let offset = 0;
  const definitions: MacroDefinitionInfo[] = [];
  const directiveRefs: MacroDirectiveRefInfo[] = [];
  const includeRefs: IncludeRefInfo[] = [];
  const includeStack = options.includeStack ?? new Set<string>();
  const blank = (line: string) => line.replace(/[^\r\n]/g, ' ');
  for (let li = 0; li < lines.length; li += 1) {
    const line = lines[li];
    const lineStart = offset;
    offset += line.length;
    const raw = line.replace(/\r?\n$/, '');
    if (active && !blockComment) {
      const inc = /^\s*`include\s+"([^"]+)"/.exec(raw);
      if (inc) {
        const pathStart = raw.indexOf('"' + inc[1] + '"') + 1;
        const column = pathStart + 1;
        includeRefs.push({
          path: inc[1], line: li + 1, column, endColumn: column + inc[1].length,
          start: lineStart + pathStart, end: lineStart + pathStart + inc[1].length,
        });
        if (options.filePath && options.fileTexts) {
          const resolved = resolveProjectInclude(options.filePath, inc[1], options.fileTexts, options.includeDirs ?? []);
          if (resolved && !includeStack.has(resolved) && includeStack.size < 64) {
            const includedText = options.fileTexts.get(resolved);
            if (includedText !== undefined) {
              includeStack.add(resolved);
              try {
                // Recursively evaluate conditionals in the header with the same
                // mutable defines set; its own definitions are recorded when the
                // header itself is indexed, avoiding duplicate macro symbols.
                preprocessVerilogDetailed(includedText, defines, {
                  ...options, filePath: resolved, includeStack,
                });
              } finally {
                includeStack.delete(resolved);
              }
            }
          }
        }
      }
    }
    const match = !blockComment ? /^\s*`(ifdef|ifndef|elsif|else|endif|define|undef)\b(.*)$/.exec(raw) : null;
    if (match) {
      const kind = match[1];
      const restRaw = match[2];
      const rest = restRaw.replace(/\/\/.*$/, '').trim();
      const nameMatch = /^\s*([A-Za-z_][A-Za-z0-9_$]*)/.exec(restRaw);
      const name = nameMatch ? nameMatch[1] : '';
      const restStart = raw.length - restRaw.length;
      const nameStartInRest = nameMatch ? nameMatch[0].length - nameMatch[1].length : 0;
      const nameStartInRaw = restStart + nameStartInRest;
      const column = nameStartInRaw + 1;
      const pushDirectiveRef = () => {
        if (!name) return;
        directiveRefs.push({
          name, line: li + 1, column, endColumn: column + name.length,
          start: lineStart + nameStartInRaw, end: lineStart + nameStartInRaw + name.length,
        });
      };
      if (kind === 'ifdef' || kind === 'ifndef') {
        pushDirectiveRef();
        const cond = defines.has(name);
        const take = kind === 'ifdef' ? cond : !cond;
        const parentActive: boolean = active;
        const branchTaken = parentActive && take;
        stack.push({ parentActive, branchTaken });
        active = parentActive && take;
        out += blank(line);
        continue;
      }
      if (kind === 'elsif') {
        pushDirectiveRef();
        const top = stack[stack.length - 1];
        if (top) {
          const take = !top.branchTaken && defines.has(name);
          active = top.parentActive && take;
          if (active) top.branchTaken = true;
        }
        out += blank(line);
        continue;
      }
      if (kind === 'else') {
        const top = stack[stack.length - 1];
        if (top) {
          active = top.parentActive && !top.branchTaken;
          top.branchTaken = true;
        }
        out += blank(line);
        continue;
      }
      if (kind === 'endif') {
        const top = stack.pop();
        active = top ? top.parentActive : active;
        out += blank(line);
        continue;
      }
      if (kind === 'undef') {
        pushDirectiveRef();
        if (active && name) defines.delete(name);
        out += blank(line);
        continue;
      }
      // `define, including backslash-continued macro bodies.
      const collected = [restRaw];
      let consumed = 1;
      let currentRaw = raw;
      while (/\\[ \t]*$/.test(currentRaw) && li + consumed < lines.length) {
        const nextLine = lines[li + consumed];
        offset += nextLine.length;
        currentRaw = nextLine.replace(/\r?\n$/, '');
        collected.push(currentRaw);
        consumed += 1;
      }
      if (active && name) {
        defines.add(name);
        const combined = collected.map(part => part.replace(/\\[ \t]*$/, '')).join('\n');
        let afterName = combined.slice(nameStartInRest + name.length);
        let params: string | undefined;
        if (afterName.startsWith('(')) {
          const close = afterName.indexOf(')');
          if (close >= 0) {
            params = afterName.slice(1, close).trim();
            afterName = afterName.slice(close + 1);
          }
        }
        const body = afterName.trim();
        definitions.push({
          name, line: li + 1, column, endColumn: column + name.length,
          start: lineStart + nameStartInRaw, end: lineStart + nameStartInRaw + name.length,
          ...(params !== undefined ? { params } : {}),
          body,
        });
      }
      for (let ci = 0; ci < consumed; ci += 1) out += blank(lines[li + ci]);
      li += consumed - 1;
      continue;
    }
    out += active ? line : blank(line);
    if (!blockComment) {
      let inString = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        const next = line[i + 1];
        if (inString) {
          if (ch === '\\') i += 1;
          else if (ch === '"') inString = false;
          continue;
        }
        if (blockComment) {
          if (ch === '*' && next === '/') { blockComment = false; i += 1; }
          continue;
        }
        if (ch === '"') { inString = true; continue; }
        if (ch === '/' && next === '/') break;
        if (ch === '/' && next === '*') { blockComment = true; i += 1; }
      }
    }
  }
  return { text: out, definitions, directiveRefs, includeRefs };
}

/** Expand simple `define/undef/ifdef/ifndef/elsif/else/endif conditionals while preserving offsets. */
export function preprocessVerilog(text: string, defines: Set<string>): string {
  return preprocessVerilogDetailed(text, defines).text;
}

/* ------------------------------------------------------------------ */
/* Simple constant evaluation and generate structure helpers           */
/* ------------------------------------------------------------------ */

function parseVerilogNumber(text: string): number | undefined {
  const clean = text.replace(/_/g, '');
  const based = /^(\d+)?'([sS]?)([bBoOdDhH])([0-9a-fA-FxXzZ?]+)$/.exec(clean);
  if (based) {
    const digits = based[4];
    if (/[xXzZ?]/.test(digits)) return undefined;
    const radix = based[3].toLowerCase() === 'b' ? 2
      : based[3].toLowerCase() === 'o' ? 8
      : based[3].toLowerCase() === 'd' ? 10 : 16;
    const value = Number.parseInt(digits, radix);
    return Number.isFinite(value) ? value : undefined;
  }
  if (/^\d+$/.test(clean)) return Number.parseInt(clean, 10);
  return undefined;
}

/** Evaluate a small constant integer expression (parameters, literals, arithmetic/comparison/logic). */
function evaluateConstantExpression(tokens: Token[], start: number, end: number, env: Map<string, number>): number | undefined {
  let pos = start;
  const peek = () => pos < end ? tokens[pos] : undefined;
  const peekText = () => pos < end ? tokens[pos].text : '';
  const take = (text: string) => {
    if (pos < end && tokens[pos].text === text) { pos += 1; return true; }
    return false;
  };
  const matchesOp = (op: string): boolean => {
    for (let i = 0; i < op.length; i += 1) {
      const token = tokens[pos + i];
      if (!token || token.kind !== 'symbol' || token.text !== op[i]) return false;
    }
    return true;
  };
  const matchBinaryOp = (ops: string[]): string | undefined => {
    const sorted = [...ops].sort((a, b) => b.length - a.length);
    for (const op of sorted) {
      if (!matchesOp(op)) continue;
      // The lexer emits multi-character operators as separate symbol tokens;
      // do not consume the first half of && or || as bitwise & / |.
      if ((op === '&' && tokens[pos + 1]?.text === '&') || (op === '|' && tokens[pos + 1]?.text === '|')) continue;
      return op;
    }
    return undefined;
  };
  const parsePrimary = (): number | undefined => {
    const t = peek();
    if (!t) return undefined;
    if (t.text === '(') {
      pos += 1;
      const value = parseTernary();
      if (!take(')')) return undefined;
      return value;
    }
    if (t.kind === 'number') {
      pos += 1;
      return parseVerilogNumber(t.text);
    }
    if (t.kind === 'ident') {
      pos += 1;
      return env.get(t.text);
    }
    if (t.kind === 'system') {
      const name = t.text.toLowerCase();
      pos += 1;
      if (!take('(')) return undefined;
      const arg = parseTernary();
      if (!take(')')) return undefined;
      if (arg === undefined) return undefined;
      if (name === '$clog2') return arg <= 1 ? 0 : Math.ceil(Math.log2(arg));
      if (name === '$signed' || name === '$unsigned') return arg;
      return undefined;
    }
    return undefined;
  };
  const parseUnary = (): number | undefined => {
    const t = peekText();
    if (t === '+' || t === '-' || t === '!' || t === '~') {
      pos += 1;
      const value = parseUnary();
      if (value === undefined) return undefined;
      if (t === '+') return value;
      if (t === '-') return -value;
      if (t === '!') return value === 0 ? 1 : 0;
      return ~value;
    }
    return parsePrimary();
  };
  const parseBinary = (next: () => number | undefined, ops: string[]): number | undefined => {
    let left = next();
    if (left === undefined) return undefined;
    for (let op = matchBinaryOp(ops); op !== undefined; op = matchBinaryOp(ops)) {
      pos += op.length;
      const right = next();
      if (right === undefined) return undefined;
      switch (op) {
        case '**': left = Math.pow(left, right); break;
        case '*': left *= right; break;
        case '/': if (right === 0) return undefined; left = Math.trunc(left / right); break;
        case '%': if (right === 0) return undefined; left = left % right; break;
        case '+': left += right; break;
        case '-': left -= right; break;
        case '<<': left = left << right; break;
        case '>>': left = left >> right; break;
        case '<<<': left = left << right; break;
        case '>>>': left = left >>> right; break;
        case '<': left = left < right ? 1 : 0; break;
        case '<=': left = left <= right ? 1 : 0; break;
        case '>': left = left > right ? 1 : 0; break;
        case '>=': left = left >= right ? 1 : 0; break;
        case '==': case '===': left = left === right ? 1 : 0; break;
        case '!=': case '!==': left = left !== right ? 1 : 0; break;
        case '&': left = left & right; break;
        case '|': left = left | right; break;
        case '^': left = left ^ right; break;
        case '~^': case '^~': left = ~(left ^ right); break;
        case '&&': left = left !== 0 && right !== 0 ? 1 : 0; break;
        case '||': left = left !== 0 || right !== 0 ? 1 : 0; break;
        default: return undefined;
      }
    }
    return left;
  };
  const parseMul = () => parseBinary(parseUnary, ['**', '*', '/', '%']);
  const parseAdd = () => parseBinary(parseMul, ['+', '-']);
  const parseShift = () => parseBinary(parseAdd, ['<<', '>>', '<<<', '>>>']);
  const parseRel = () => parseBinary(parseShift, ['<', '<=', '>', '>=']);
  const parseEq = () => parseBinary(parseRel, ['==', '!=', '===', '!==']);
  const parseBitAnd = () => parseBinary(parseEq, ['&']);
  const parseBitXor = () => parseBinary(parseBitAnd, ['^', '~^', '^~']);
  const parseBitOr = () => parseBinary(parseBitXor, ['|']);
  const parseLogAnd = () => parseBinary(parseBitOr, ['&&']);
  const parseLogOr = () => parseBinary(parseLogAnd, ['||']);
  const parseTernary = (): number | undefined => {
    const cond = parseLogOr();
    if (cond === undefined) return undefined;
    if (take('?')) {
      const yes = parseTernary();
      if (!take(':')) return undefined;
      const no = parseTernary();
      if (yes === undefined || no === undefined) return undefined;
      return cond !== 0 ? yes : no;
    }
    return cond;
  };
  const value = parseTernary();
  if (pos !== end) return undefined;
  return value;
}

/** Index just after the block closed by the matching `end`/`join`, or -1 if incomplete. */
function findBlockEnd(tokens: Token[], start: number, limit: number): number {
  let depth = 0;
  for (let i = start; i < limit; i += 1) {
    const t = tokens[i];
    if (t.kind !== 'keyword') continue;
    if (t.text === 'begin' || t.text === 'fork') depth += 1;
    else if (t.text === 'end' || t.text === 'join' || t.text === 'join_any' || t.text === 'join_none') {
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return -1;
}

function findStatementEnd(tokens: Token[], start: number, limit: number): number {
  if (start >= limit) return limit;
  const t = tokens[start];
  if (t.kind === 'keyword') {
    if (t.text === 'begin' || t.text === 'fork') {
      const end = findBlockEnd(tokens, start, limit);
      return end > 0 ? end : limit;
    }
    if (t.text === 'case' || t.text === 'casex' || t.text === 'casez') {
      let depth = 0;
      for (let i = start; i < limit; i += 1) {
        const word = tokens[i].text;
        if (tokens[i].kind !== 'keyword') continue;
        if (word === 'case' || word === 'casex' || word === 'casez') depth += 1;
        else if (word === 'endcase') {
          depth -= 1;
          if (depth === 0) return i + 1;
        }
      }
      return limit;
    }
    if (t.text === 'if') {
      let j = start + 1;
      if (tokens[j]?.text === '(') {
        const close = findMatching(tokens, j, limit, '(', ')');
        if (close < 0) return limit;
        j = close + 1;
      }
      j = findStatementEnd(tokens, j, limit);
      if (tokens[j]?.text === 'else') j = findStatementEnd(tokens, j + 1, limit);
      return j;
    }
    if (t.text === 'for' || t.text === 'while' || t.text === 'repeat') {
      let j = start + 1;
      if (tokens[j]?.text === '(') {
        const close = findMatching(tokens, j, limit, '(', ')');
        if (close < 0) return limit;
        j = close + 1;
      }
      return findStatementEnd(tokens, j, limit);
    }
    if (t.text === 'forever') return findStatementEnd(tokens, start + 1, limit);
    if (t.text === 'wait') {
      let j = start + 1;
      if (tokens[j]?.text === '(') {
        const close = findMatching(tokens, j, limit, '(', ')');
        if (close < 0) return limit;
        j = close + 1;
        return findStatementEnd(tokens, j, limit);
      }
    }
    if (t.text === 'always' || t.text === 'initial') {
      let j = start + 1;
      if (tokens[j]?.text === '@') {
        j += 1;
        if (tokens[j]?.text === '*') j += 1;
        else if (tokens[j]?.text === '(') {
          const close = findMatching(tokens, j, limit, '(', ')');
          j = close >= 0 ? close + 1 : limit;
        } else j += 1;
      }
      return findStatementEnd(tokens, j, limit);
    }
  }
  if (t.text === '@') {
    let j = start + 1;
    if (tokens[j]?.text === '*') j += 1;
    else if (tokens[j]?.text === '(') {
      const close = findMatching(tokens, j, limit, '(', ')');
      j = close >= 0 ? close + 1 : limit;
    } else j += 1;
    return findStatementEnd(tokens, j, limit);
  }
  // Simple statement: scan to a top-level semicolon.
  let depth = 0;
  for (let i = start; i < limit; i += 1) {
    const word = tokens[i].text;
    if (word === '(' || word === '[' || word === '{') depth += 1;
    else if (word === ')' || word === ']' || word === '}') depth = Math.max(0, depth - 1);
    else if (word === ';' && depth === 0) return i + 1;
  }
  return limit;
}

function computeProceduralMask(tokens: Token[], start: number, end: number): Uint8Array {
  const mask = new Uint8Array(tokens.length);
  const diff = new Int32Array(tokens.length + 1);
  const addRange = (from: number, to: number) => {
    const a = Math.max(start, from);
    const b = Math.min(end, to);
    if (a >= b) return;
    diff[a] += 1;
    diff[b] -= 1;
  };
  for (let i = start; i < end; i += 1) {
    const t = tokens[i];
    if (t.kind !== 'keyword') continue;
    if (t.text === 'function' || t.text === 'task') {
      const endKeyword = t.text === 'function' ? 'endfunction' : 'endtask';
      let e = i + 1;
      for (; e < end; e += 1) {
        if (tokens[e].kind === 'keyword' && tokens[e].text === endKeyword) break;
      }
      addRange(i, e + 1);
      i = e;
    } else if (t.text === 'always' || t.text === 'initial') {
      const e = findStatementEnd(tokens, i, end);
      addRange(i, e);
      i = Math.max(i, e - 1);
    }
  }
  let active = 0;
  for (let i = 0; i < tokens.length; i += 1) {
    active += diff[i];
    if (active > 0) mask[i] = 1;
  }
  return mask;
}

export function buildProjectIndex(files: { path: string; text: string }[], options: BuildIndexOptions = {}): ProjectIndex {
  const index: ProjectIndex = {
    modules: new Map(),
    symbols: new Map(),
    occurrences: [],
    byFile: new Map(),
  };
  const projectDefines = new Set<string>();
  for (const def of options.defines ?? []) {
    const name = def.trim().split(/[=:]/)[0].trim();
    if (name) projectDefines.add(name);
  }
  const addOccurrence = (occ: IndexedOccurrence) => {
    index.occurrences.push(occ);
    const list = index.byFile.get(occ.file) ?? [];
    list.push(occ);
    index.byFile.set(occ.file, list);
  };
  const tokenOccurrence = (tok: Token, file: string, moduleName: string, role: IndexedOccurrence['role'], extra?: Partial<IndexedOccurrence>): IndexedOccurrence => ({
    name: tok.text, file, line: tok.line, column: tok.column, endColumn: tok.column + tok.text.length,
    start: tok.start, end: tok.end, moduleName, role, ...extra,
  });

  const fileTexts = new Map(files.map(source => [source.path.replace(/\\/g, '/'), source.text]));
  const fileSet = new Set(fileTexts.keys());
  const prepared = files.map(source => {
    const path = source.path.replace(/\\/g, '/');
    const result = preprocessVerilogDetailed(source.text, new Set(projectDefines), {
      filePath: path,
      fileTexts,
      includeDirs: options.includeDirs ?? [],
      includeStack: new Set([path]),
    });
    return { source, result, tokens: lexVerilog(result.text) };
  });

  // Index project macros first so references in all files and `ifdef directives resolve.
  const macroKeys = new Set<string>();
  for (const { source, result } of prepared) {
    for (const def of result.definitions) {
      const key = `macro:${def.name}`;
      macroKeys.add(key);
      if (!index.symbols.has(key)) {
        const symbol: SymbolInfo = {
          key, kind: 'macro', name: def.name, moduleName: '', file: source.path,
          line: def.line, column: def.column, endColumn: def.endColumn,
          detail: '预处理器宏', macroParams: def.params, macroBody: def.body,
        };
        index.symbols.set(key, symbol);
      }
    }
  }
  for (const { source, result, tokens } of prepared) {
    const file = source.path;
    for (const def of result.definitions) {
      addOccurrence({
        name: def.name, file, line: def.line, column: def.column, endColumn: def.endColumn,
        start: def.start, end: def.end, moduleName: '', role: 'decl', targetKey: `macro:${def.name}`,
      });
    }
    for (const ref of result.directiveRefs) {
      const key = `macro:${ref.name}`;
      if (!macroKeys.has(key)) continue;
      addOccurrence({
        name: ref.name, file, line: ref.line, column: ref.column, endColumn: ref.endColumn,
        start: ref.start, end: ref.end, moduleName: '', role: 'ref', targetKey: key,
      });
    }
    for (const inc of result.includeRefs) {
      const resolved = resolveProjectInclude(file, inc.path, fileSet, options.includeDirs ?? []);
      addOccurrence({
        name: inc.path, file, line: inc.line, column: inc.column, endColumn: inc.endColumn,
        start: inc.start, end: inc.end, moduleName: '', role: 'include',
        ...(resolved ? { targetKey: `file:${resolved}` } : {}),
      });
    }
    for (const tok of tokens) {
      if (tok.kind !== 'directive') continue;
      const name = tok.text.slice(1);
      const key = `macro:${name}`;
      if (!macroKeys.has(key)) continue;
      addOccurrence({
        name, file, line: tok.line, column: tok.column + 1, endColumn: tok.column + 1 + name.length,
        start: tok.start + 1, end: tok.start + 1 + name.length, moduleName: '', role: 'ref', targetKey: key,
      });
    }
  }

  for (const { source, result: preprocessed, tokens } of prepared) {
    const file = source.path;
    const commentLines = preprocessed.text.replace(/\r\n?/g, '\n').split('\n');
    const commentCache = new Map<number, string | undefined>();
    const commentAt = (line: number): string | undefined => {
      if (commentCache.has(line)) return commentCache.get(line);
      const comment = extractLeadingCommentFromLines(commentLines, line);
      commentCache.set(line, comment);
      return comment;
    };
    let cursor = 0;
    while (cursor < tokens.length) {
      // Find next module / macromodule keyword.
      let modStart = -1;
      for (let i = cursor; i < tokens.length; i += 1) {
        if (tokens[i].kind === 'keyword' && (tokens[i].text === 'module' || tokens[i].text === 'macromodule')) { modStart = i; break; }
      }
      if (modStart < 0) break;
      const nameTok = tokens[modStart + 1];
      if (!nameTok || nameTok.kind !== 'ident') { cursor = modStart + 1; continue; }
      const moduleName = nameTok.text;
      // Find endmodule (or EOF).
      let modEnd = tokens.length;
      for (let i = modStart + 2; i < tokens.length; i += 1) {
        if (tokens[i].kind === 'keyword' && tokens[i].text === 'endmodule') { modEnd = i; break; }
      }
      const moduleDoc = commentAt(nameTok.line);
      const moduleInfo: ModuleInfo = {
        name: moduleName, file, line: nameTok.line, column: nameTok.column, endColumn: nameTok.column + nameTok.text.length,
        symbols: new Map(), portNames: [],
        ...(moduleDoc ? { docComment: moduleDoc } : {}),
      };
      const moduleKey = `mod:${moduleName}`;
      const existingModule = index.modules.get(moduleName);
      // Keep first module definition if duplicate names exist; still index tokens inside.
      const canDefine = !existingModule;
      if (canDefine) index.modules.set(moduleName, moduleInfo);
      const moduleSymbol: SymbolInfo = {
        key: moduleKey, kind: 'module', name: moduleName, moduleName, file,
        line: nameTok.line, column: nameTok.column, endColumn: nameTok.column + nameTok.text.length,
        ...(moduleDoc ? { docComment: moduleDoc } : {}),
      };
      if (canDefine) {
        index.symbols.set(moduleKey, moduleSymbol);
        addOccurrence(tokenOccurrence(nameTok, file, moduleName, 'moduleDecl', { targetKey: moduleKey }));
      }
      const excluded = new Set<number>();
      excluded.add(nameTok.index);
      const localScopes: { start: number; end: number; keys: Map<string, string> }[] = [];
      const blockDeclSkip = new Map<number, number>();
      const symbols = moduleInfo.symbols;
      const portNames = moduleInfo.portNames;
      const constValues = new Map<string, number>();
      const inactiveRanges: { start: number; end: number }[] = [];
      const inactiveEndAt = (idx: number): number | undefined => {
        for (const range of inactiveRanges) {
          if (idx >= range.start && idx < range.end) return range.end;
        }
        return undefined;
      };
      const proceduralMask = computeProceduralMask(tokens, modStart + 2, modEnd);

      const defineSymbol = (tok: Token, kind: SymbolKind, extra: Partial<SymbolInfo> = {}, occurrenceRole: IndexedOccurrence['role'] = 'decl') => {
        excluded.add(tok.index);
        const name = tok.text;
        const key = symbolKey(moduleName, name);
        const existing = symbols.get(key);
        const doc = commentAt(tok.line);
        if (existing) {
          if (extra.direction) {
            // A real port declaration replaces a header placeholder / variable symbol
            // and merges with an earlier port declaration.
            if (existing.placeholder || existing.kind !== 'port') {
              existing.kind = 'port';
              existing.placeholder = false;
              existing.file = file;
              existing.line = tok.line;
              existing.column = tok.column;
              existing.endColumn = tok.column + tok.text.length;
              existing.direction = extra.direction;
              existing.rangeText = extra.rangeText ?? existing.rangeText;
              existing.signed = extra.signed ?? existing.signed;
              existing.detail = extra.detail ?? existing.detail;
            } else {
              existing.direction = extra.direction ?? existing.direction;
              existing.rangeText = extra.rangeText ?? existing.rangeText;
              existing.signed = extra.signed ?? existing.signed;
              existing.detail = extra.detail ?? existing.detail;
            }
          } else if (existing.kind === 'port') {
            // e.g. "output q; reg q;" — attach type details without moving the port declaration.
            existing.detail = existing.detail || extra.detail;
            existing.rangeText = existing.rangeText ?? extra.rangeText;
            existing.signed = existing.signed ?? extra.signed;
          } else {
            existing.rangeText = extra.rangeText ?? existing.rangeText;
            existing.signed = extra.signed ?? existing.signed;
            existing.detail = extra.detail ?? existing.detail;
            if (existing.kind === 'other' || existing.placeholder) {
              existing.kind = kind;
              existing.placeholder = false;
              existing.file = file;
              existing.line = tok.line;
              existing.column = tok.column;
              existing.endColumn = tok.column + tok.text.length;
            }
          }
          if (doc) existing.docComment = doc;
          if (canDefine) {
            index.symbols.set(key, existing);
            addOccurrence(tokenOccurrence(tok, file, moduleName, occurrenceRole, { targetKey: key }));
          }
          return existing;
        }
        const symbol: SymbolInfo = {
          key, kind, name, moduleName, file, line: tok.line, column: tok.column, endColumn: tok.column + tok.text.length,
          ...(doc ? { docComment: doc } : {}), ...extra,
        };
        symbols.set(key, symbol);
        if (canDefine) {
          index.symbols.set(key, symbol);
          addOccurrence(tokenOccurrence(tok, file, moduleName, occurrenceRole, { targetKey: key }));
        }
        return symbol;
      };

      const defineScopedLocal = (prefix: string, localKeys: Map<string, string>, nt: Token, kind: SymbolKind, extra: Partial<SymbolInfo> = {}): string => {
        excluded.add(nt.index);
        const key = prefix + nt.text;
        const existing = index.symbols.get(key);
        const doc = commentAt(nt.line);
        if (existing) {
          if (extra.direction) existing.direction = extra.direction;
          if (extra.detail) existing.detail = extra.detail;
          existing.rangeText = extra.rangeText ?? existing.rangeText;
          existing.signed = extra.signed ?? existing.signed;
          if (existing.kind === 'other' && kind !== 'other') existing.kind = kind;
          if (doc) existing.docComment = doc;
        } else {
          const symbol: SymbolInfo = {
            key, kind, name: nt.text, moduleName, file,
            line: nt.line, column: nt.column, endColumn: nt.column + nt.text.length,
            ...(doc ? { docComment: doc } : {}), ...extra,
          };
          index.symbols.set(key, symbol);
          symbols.set(key, symbol);
        }
        localKeys.set(nt.text, key);
        if (canDefine) addOccurrence(tokenOccurrence(nt, file, moduleName, 'decl', { targetKey: key }));
        return key;
      };

      const parseBlockDeclarations = (start: number, end: number, prefix: string, localKeys: Map<string, string>) => {
        let p = start;
        while (p < end) {
          const t = tokens[p];
          if (t.text === ';') { p += 1; continue; }
          const isDirection = t.kind === 'keyword' && DIRECTION.has(t.text);
          const isType = t.kind === 'keyword' && NET_TYPES.has(t.text);
          const isParam = t.kind === 'keyword' && (t.text === 'parameter' || t.text === 'localparam');
          if (!isDirection && !isType && !isParam) break;
          const semi = findSemicolon(tokens, p, end);
          const stmtEnd = semi >= 0 ? semi : end;
          blockDeclSkip.set(p, stmtEnd);
          if (isDirection) {
            const prefixInfo = parsePrefix(tokens, p, stmtEnd);
            const direction = prefixInfo.direction ?? (t.text as 'input' | 'output' | 'inout');
            for (const [ds, de] of splitTopLevel(tokens, prefixInfo.next, stmtEnd)) {
              const eq = findTopLevel(tokens, ds, de, '=');
              const nt = firstDeclaredIdent(tokens, ds, eq >= 0 ? eq : de);
              if (nt) defineScopedLocal(prefix, localKeys, nt, 'port', {
                direction, rangeText: prefixInfo.rangeText, signed: prefixInfo.signed,
                detail: prefixInfo.typeText ?? (direction === 'output' ? '' : 'wire'),
              });
            }
          } else if (isParam) {
            const kind: SymbolKind = t.text === 'localparam' ? 'localparam' : 'parameter';
            const prefixInfo = parsePrefix(tokens, p + 1, stmtEnd);
            for (const [ds, de] of splitTopLevel(tokens, prefixInfo.next, stmtEnd)) {
              const eq = findTopLevel(tokens, ds, de, '=');
              const nt = firstDeclaredIdent(tokens, ds, eq >= 0 ? eq : de);
              if (nt) defineScopedLocal(prefix, localKeys, nt, kind, {
                rangeText: prefixInfo.rangeText, signed: prefixInfo.signed, detail: '参数',
              });
            }
          } else if (isType) {
            const prefixInfo = parsePrefix(tokens, p, stmtEnd);
            const kind = varKind(prefixInfo.typeText ?? t.text);
            for (const [ds, de] of splitTopLevel(tokens, prefixInfo.next, stmtEnd)) {
              const eq = findTopLevel(tokens, ds, de, '=');
              const nt = firstDeclaredIdent(tokens, ds, eq >= 0 ? eq : de);
              if (nt) defineScopedLocal(prefix, localKeys, nt, kind, {
                rangeText: prefixInfo.rangeText, signed: prefixInfo.signed, detail: prefixInfo.typeText ?? t.text,
              });
            }
          }
          p = semi >= 0 ? semi + 1 : end;
        }
      };

      const addPortName = (name: string) => {
        if (!portNames.includes(name)) portNames.push(name);
      };

      // Locate header end (first top-level ';' after module name) but skip parameter list.
      let headerSemi = -1;
      {
        let depth = 0;
        for (let i = modStart + 2; i < modEnd; i += 1) {
          const t = tokens[i].text;
          if (t === '(' || t === '[' || t === '{') depth += 1;
          else if (t === ')' || t === ']' || t === '}') depth = Math.max(0, depth - 1);
          else if (t === ';' && depth === 0) { headerSemi = i; break; }
        }
      }
      if (headerSemi < 0) { cursor = modEnd + 1; continue; }
      let h = modStart + 2;
      // Optional parameter list: #( ... )
      if (tokens[h]?.text === '#' && tokens[h + 1]?.text === '(') {
        const close = findMatching(tokens, h + 1, headerSemi, '(', ')');
        if (close > 0) {
          const parts = splitTopLevel(tokens, h + 2, close);
          let inheritedKind: SymbolKind = 'parameter';
          for (const [ps, pe] of parts) {
            if (ps >= pe) continue;
            let prefixStart = ps;
            if (tokens[prefixStart].kind === 'keyword' && (tokens[prefixStart].text === 'parameter' || tokens[prefixStart].text === 'localparam')) {
              inheritedKind = tokens[prefixStart].text === 'localparam' ? 'localparam' : 'parameter';
              prefixStart += 1;
            }
            const prefix = parsePrefix(tokens, prefixStart, pe);
            const eq = findTopLevel(tokens, prefix.next, pe, '=');
            const nameTokIn = firstDeclaredIdent(tokens, prefix.next, eq >= 0 ? eq : pe);
            if (nameTokIn) {
              const parameterValue = eq >= 0 ? tokens.slice(eq + 1, pe).map(t => t.text).join(' ').trim() : undefined;
              if (eq >= 0) {
                const value = evaluateConstantExpression(tokens, eq + 1, pe, constValues);
                if (value !== undefined) constValues.set(nameTokIn.text, value);
              }
              defineSymbol(nameTokIn, inheritedKind, {
                rangeText: prefix.rangeText, signed: prefix.signed, detail: '参数',
                ...(parameterValue ? { parameterValue } : {}),
              });
            }
          }
          h = close + 1;
        }
      }
      // Optional port list: ( ... )
      if (tokens[h]?.text === '(') {
        const close = findMatching(tokens, h, headerSemi, '(', ')');
        if (close > 0) {
          const parts = splitTopLevel(tokens, h + 1, close);
          // Detect ANSI port list: any item contains direction/type keywords before first ident.
          let ansi = false;
          for (const [ps, pe] of parts) {
            for (let i = ps; i < pe; i += 1) {
              if (tokens[i].kind === 'keyword' && (DIRECTION.has(tokens[i].text) || NET_TYPES.has(tokens[i].text) || tokens[i].text === 'signed')) { ansi = true; break; }
              if (tokens[i].kind === 'ident') break;
            }
            if (ansi) break;
          }
          let ctx: PrefixInfo = { next: 0 };
          for (const [ps, pe] of parts) {
            if (ps >= pe) continue;
            const first = tokens[ps];
            if (first.text === '.') {
              // Explicit port expression (SystemVerilog style): skip.
              continue;
            }
            if (ansi) {
              const itemHasDirection = (() => {
                for (let i = ps; i < pe; i += 1) {
                  if (tokens[i].text === '.') return false;
                  if (tokens[i].kind === 'keyword' && (DIRECTION.has(tokens[i].text) || NET_TYPES.has(tokens[i].text))) return true;
                  if (tokens[i].kind === 'ident') break;
                }
                return false;
              })();
              if (itemHasDirection) {
                const prefix = parsePrefix(tokens, ps, pe);
                ctx = prefix;
                const eq = findTopLevel(tokens, prefix.next, pe, '=');
                const nt = firstDeclaredIdent(tokens, prefix.next, eq >= 0 ? eq : pe);
                if (nt) {
                  defineSymbol(nt, 'port', {
                    direction: prefix.direction ?? ctx.direction ?? 'input',
                    rangeText: prefix.rangeText, signed: prefix.signed,
                    detail: prefix.typeText ?? (prefix.direction === 'output' ? '' : 'wire'),
                  });
                  addPortName(nt.text);
                }
              } else {
                // Continuation of previous ANSI declaration (possibly with its own range).
                const localPrefix = parsePrefix(tokens, ps, pe);
                const eq = findTopLevel(tokens, localPrefix.next, pe, '=');
                const nt = firstDeclaredIdent(tokens, localPrefix.next, eq >= 0 ? eq : pe);
                if (nt) {
                  defineSymbol(nt, 'port', {
                    direction: localPrefix.direction ?? ctx.direction ?? 'input',
                    rangeText: localPrefix.rangeText ?? ctx.rangeText, signed: localPrefix.signed ?? ctx.signed,
                    detail: localPrefix.typeText ?? ctx.typeText ?? '',
                  });
                  addPortName(nt.text);
                }
              }
            } else {
              // Non-ANSI port list: identifiers (possibly separated by commas; splitTopLevel did that).
              const nt = firstDeclaredIdent(tokens, ps, pe);
              if (nt) {
                defineSymbol(nt, 'other', { detail: '端口（方向待声明）', placeholder: true }, 'ref');
                addPortName(nt.text);
              }
            }
          }
          h = close + 1;
        }
      }

      // Body parsing.
      let k = headerSemi + 1;
      while (k < modEnd) {
        const inactiveEnd = inactiveEndAt(k);
        if (inactiveEnd !== undefined) { k = inactiveEnd; continue; }
        const tok = tokens[k];
        // Generate-if with a statically evaluable constant condition: prune the
        // inactive branch from symbols, instances and references.
        if (tok.kind === 'keyword' && tok.text === 'if' && !proceduralMask[tok.index]) {
          const open = k + 1;
          if (tokens[open]?.text === '(') {
            const close = findMatching(tokens, open, modEnd, '(', ')');
            if (close > 0) {
              const condValue = evaluateConstantExpression(tokens, open + 1, close, constValues);
              if (condValue !== undefined) {
                const thenStart = close + 1;
                const thenEnd = findStatementEnd(tokens, thenStart, modEnd);
                let elseStart = -1;
                let elseEnd = -1;
                if (tokens[thenEnd]?.text === 'else') {
                  elseStart = thenEnd + 1;
                  elseEnd = findStatementEnd(tokens, elseStart, modEnd);
                }
                if (condValue === 0) {
                  if (thenStart < thenEnd) inactiveRanges.push({ start: thenStart, end: thenEnd });
                } else if (elseStart >= 0 && elseStart < elseEnd) {
                  inactiveRanges.push({ start: elseStart, end: elseEnd });
                }
              }
            }
          }
        }
        const skipTo = blockDeclSkip.get(k);
        if (skipTo !== undefined) { k = skipTo + 1; continue; }
        if (tok.kind === 'keyword' && (tok.text === 'begin' || tok.text === 'fork')
            && tokens[k + 1]?.text === ':' && tokens[k + 2]?.kind === 'ident') {
          const blockNameTok = tokens[k + 2];
          let depth = 0;
          let blockEnd = k + 1;
          for (; blockEnd < modEnd; blockEnd += 1) {
            const t = tokens[blockEnd];
            if (t.kind === 'keyword' && (t.text === 'begin' || t.text === 'fork')) depth += 1;
            else if (t.kind === 'keyword' && (t.text === 'end' || t.text === 'join'
              || t.text === 'join_any' || t.text === 'join_none')) {
              if (depth === 0) break;
              depth -= 1;
            }
          }
          if (blockEnd < modEnd) {
            const localKeys = new Map<string, string>();
            const prefix = `sym:${moduleName}::block:${blockNameTok.text}:${blockNameTok.line}:${blockNameTok.column}#`;
            excluded.add(blockNameTok.index);
            parseBlockDeclarations(k + 3, blockEnd, prefix, localKeys);
            if (localKeys.size) localScopes.push({ start: k, end: blockEnd, keys: localKeys });
            k += 3;
            continue;
          }
        }
        if (tok.kind === 'keyword' && DIRECTION.has(tok.text)) {
          const semi = findSemicolon(tokens, k, modEnd);
          const stmtEnd = semi >= 0 ? semi : modEnd;
          const prefix = parsePrefix(tokens, k, stmtEnd);
          const direction = prefix.direction ?? (tok.text as 'input' | 'output' | 'inout');
          const declarators = splitTopLevel(tokens, prefix.next, stmtEnd);
          for (const [ds, de] of declarators) {
            const eq = findTopLevel(tokens, ds, de, '=');
            const nt = firstDeclaredIdent(tokens, ds, eq >= 0 ? eq : de);
            if (nt) {
              defineSymbol(nt, 'port', {
                direction, rangeText: prefix.rangeText, signed: prefix.signed,
                detail: prefix.typeText ?? (direction === 'output' ? '' : 'wire'),
              });
              addPortName(nt.text);
            }
          }
          k = stmtEnd + 1;
          continue;
        }
        if (tok.kind === 'keyword' && NET_TYPES.has(tok.text)) {
          const semi = findSemicolon(tokens, k, modEnd);
          const stmtEnd = semi >= 0 ? semi : modEnd;
          const prefix = parsePrefix(tokens, k, stmtEnd);
          const kind = varKind(prefix.typeText ?? tok.text);
          const declarators = splitTopLevel(tokens, prefix.next, stmtEnd);
          for (const [ds, de] of declarators) {
            const eq = findTopLevel(tokens, ds, de, '=');
            const nt = firstDeclaredIdent(tokens, ds, eq >= 0 ? eq : de);
            if (nt) {
              defineSymbol(nt, kind, { rangeText: prefix.rangeText, signed: prefix.signed, detail: prefix.typeText ?? tok.text });
            }
          }
          k = stmtEnd + 1;
          continue;
        }
        if (tok.kind === 'keyword' && (tok.text === 'parameter' || tok.text === 'localparam')) {
          const semi = findSemicolon(tokens, k, modEnd);
          const stmtEnd = semi >= 0 ? semi : modEnd;
          const kind: SymbolKind = tok.text === 'localparam' ? 'localparam' : 'parameter';
          const prefix = parsePrefix(tokens, k + 1, stmtEnd);
          const declarators = splitTopLevel(tokens, prefix.next, stmtEnd);
          for (const [ds, de] of declarators) {
            const eq = findTopLevel(tokens, ds, de, '=');
            const nt = firstDeclaredIdent(tokens, ds, eq >= 0 ? eq : de);
            const parameterValue = eq >= 0 ? tokens.slice(eq + 1, de).map(t => t.text).join(' ').trim() : undefined;
            if (nt) {
              if (eq >= 0) {
                const value = evaluateConstantExpression(tokens, eq + 1, de, constValues);
                if (value !== undefined) constValues.set(nt.text, value);
              }
              defineSymbol(nt, kind, {
                rangeText: prefix.rangeText, signed: prefix.signed, detail: '参数',
                ...(parameterValue ? { parameterValue } : {}),
              });
            }
          }
          k = stmtEnd + 1;
          continue;
        }
        if (tok.kind === 'keyword' && (tok.text === 'function' || tok.text === 'task')) {
          const endKeyword = tok.text === 'function' ? 'endfunction' : 'endtask';
          let e = k + 1;
          for (; e < modEnd; e += 1) {
            if (tokens[e].kind === 'keyword' && tokens[e].text === endKeyword) break;
          }
          const j = k + 1;
          // Skip function/task type/range before the name; name is the first identifier
          // before the header '(' or ';' (ignoring ranges).
          const semiOrParen = (() => {
            let depth = 0;
            for (let i = j; i < e; i += 1) {
              const t = tokens[i].text;
              if (depth === 0 && (t === '(' || t === ';')) return i;
              if (t === '(' || t === '[') depth += 1;
              else if (t === ')' || t === ']') depth = Math.max(0, depth - 1);
            }
            return e;
          })();
          let nameTokFn: Token | undefined;
          {
            let depth = 0;
            for (let i = j; i < semiOrParen; i += 1) {
              const t = tokens[i];
              if (t.text === '[') { depth += 1; continue; }
              if (t.text === ']') { depth = Math.max(0, depth - 1); continue; }
              if (depth === 0 && t.kind === 'ident') nameTokFn = t;
            }
          }
          if (nameTokFn) defineSymbol(nameTokFn, tok.text === 'function' ? 'function' : 'task', { detail: tok.text }, 'decl');
          const fnName = nameTokFn?.text ?? (tok.text === 'function' ? '$function' : '$task');
          const localPrefix = `sym:${moduleName}::${fnName}:${nameTokFn?.line ?? tok.line}#`;
          const localKeys = new Map<string, string>();
          const defineLocal = (nt: Token, kind: SymbolKind, extra: Partial<SymbolInfo> = {}) => {
            excluded.add(nt.index);
            const key = localPrefix + nt.text;
            const existing = index.symbols.get(key);
            if (existing) {
              if (extra.direction) existing.direction = extra.direction;
              if (extra.detail) existing.detail = extra.detail;
              existing.rangeText = extra.rangeText ?? existing.rangeText;
              existing.signed = extra.signed ?? existing.signed;
              if (existing.kind === 'other' && kind !== 'other') existing.kind = kind;
            } else {
              const symbol: SymbolInfo = {
                key, kind, name: nt.text, moduleName, file,
                line: nt.line, column: nt.column, endColumn: nt.column + nt.text.length, ...extra,
              };
              index.symbols.set(key, symbol);
              symbols.set(key, symbol);
              localKeys.set(nt.text, key);
            }
            if (canDefine) addOccurrence(tokenOccurrence(nt, file, moduleName, 'decl', { targetKey: key }));
          };
          const parseLocalDecl = (from: number, to: number) => {
            let p = from;
            while (p < to) {
              const t = tokens[p];
              if (t.kind === 'keyword' && (DIRECTION.has(t.text) || NET_TYPES.has(t.text) || t.text === 'parameter' || t.text === 'localparam')) {
                const semi = findSemicolon(tokens, p, to);
                const endStmt = semi >= 0 ? semi : to;
                if (DIRECTION.has(t.text)) {
                  const prefix = parsePrefix(tokens, p, endStmt);
                  const direction = prefix.direction ?? (t.text as 'input' | 'output' | 'inout');
                  const declarators = splitTopLevel(tokens, prefix.next, endStmt);
                  for (const [ds, de] of declarators) {
                    const eq = findTopLevel(tokens, ds, de, '=');
                    const nt = firstDeclaredIdent(tokens, ds, eq >= 0 ? eq : de);
                    if (nt) defineLocal(nt, 'port', {
                      direction, rangeText: prefix.rangeText, signed: prefix.signed,
                      detail: prefix.typeText ?? (direction === 'output' ? '' : 'wire'),
                    });
                  }
                } else if (NET_TYPES.has(t.text)) {
                  const prefix = parsePrefix(tokens, p, endStmt);
                  const kind = varKind(prefix.typeText ?? t.text);
                  const declarators = splitTopLevel(tokens, prefix.next, endStmt);
                  for (const [ds, de] of declarators) {
                    const eq = findTopLevel(tokens, ds, de, '=');
                    const nt = firstDeclaredIdent(tokens, ds, eq >= 0 ? eq : de);
                    if (nt) defineLocal(nt, kind, {
                      rangeText: prefix.rangeText, signed: prefix.signed, detail: prefix.typeText ?? t.text,
                    });
                  }
                } else {
                  const kind: SymbolKind = t.text === 'localparam' ? 'localparam' : 'parameter';
                  const prefix = parsePrefix(tokens, p + 1, endStmt);
                  const declarators = splitTopLevel(tokens, prefix.next, endStmt);
                  for (const [ds, de] of declarators) {
                    const eq = findTopLevel(tokens, ds, de, '=');
                    const nt = firstDeclaredIdent(tokens, ds, eq >= 0 ? eq : de);
                    if (nt) defineLocal(nt, kind, { rangeText: prefix.rangeText, signed: prefix.signed, detail: '参数' });
                  }
                }
                p = endStmt + 1;
                continue;
              }
              p += 1;
            }
          };
          let headerEnd = semiOrParen;
          if (tokens[semiOrParen]?.text === '(') {
            const close = findMatching(tokens, semiOrParen, e, '(', ')');
            if (close > 0) {
              let ctx: PrefixInfo = { next: semiOrParen + 1 };
              for (const [ps, pe] of splitTopLevel(tokens, semiOrParen + 1, close)) {
                if (ps >= pe) continue;
                const prefix = parsePrefix(tokens, ps, pe);
                if (prefix.direction) ctx = prefix;
                const eq = findTopLevel(tokens, prefix.next, pe, '=');
                const nt = firstDeclaredIdent(tokens, prefix.next, eq >= 0 ? eq : pe);
                if (nt) defineLocal(nt, 'port', {
                  direction: prefix.direction ?? ctx.direction ?? 'input',
                  rangeText: prefix.rangeText ?? (prefix.direction ? undefined : ctx.rangeText),
                  signed: prefix.signed ?? (prefix.direction ? undefined : ctx.signed),
                  detail: prefix.typeText ?? ctx.typeText ?? 'wire',
                });
              }
              headerEnd = findSemicolon(tokens, close + 1, e);
            } else {
              headerEnd = semiOrParen;
            }
          } else if (tokens[headerEnd]?.text !== ';') {
            headerEnd = findSemicolon(tokens, headerEnd, e);
          }
          parseLocalDecl(headerEnd + 1, e);
          if (localKeys.size) localScopes.push({ start: k, end: e, keys: localKeys });
          k = e + 1;
          continue;
        }
        if (tok.text === 'primitive' || tok.kind === 'keyword' && tok.text === 'specify') {
          // Skip primitive/specify blocks conservatively.
          const endToken = tok.text === 'primitive' ? 'endprimitive' : 'endspecify';
          let e = k + 1;
          for (; e < modEnd; e += 1) {
            if (tokens[e].kind === 'keyword' && tokens[e].text === endToken) break;
          }
          k = e + 1;
          continue;
        }
        // Instance declaration: <moduleType> [#(...)] <instName> [range] ( ... ) ;
        if (tok.kind === 'ident' && !excluded.has(tok.index)) {
          const parsed = tryParseInstance(tokens, k, modEnd, excluded);
          if (parsed) {
            const { typeTok, instTok, portLabels, paramLabels, next } = parsed;
            excluded.add(typeTok.index);
            excluded.add(instTok.index);
            index.symbols.set(symbolKey(moduleName, instTok.text), {
              key: symbolKey(moduleName, instTok.text), kind: 'instance', name: instTok.text, moduleName, file,
              line: instTok.line, column: instTok.column, endColumn: instTok.column + instTok.text.length, detail: typeTok.text,
            });
            if (canDefine) {
              // Record type and instance name occurrences after symbols map is available.
              addOccurrence(tokenOccurrence(typeTok, file, moduleName, 'moduleRef', { moduleType: typeTok.text }));
              addOccurrence(tokenOccurrence(instTok, file, moduleName, 'decl', { targetKey: symbolKey(moduleName, instTok.text) }));
              symbols.set(symbolKey(moduleName, instTok.text), index.symbols.get(symbolKey(moduleName, instTok.text))!);
              for (const label of portLabels) {
                addOccurrence(tokenOccurrence(label, file, moduleName, 'portLabel', { moduleType: typeTok.text }));
              }
              for (const param of paramLabels) {
                addOccurrence(tokenOccurrence(param.token, file, moduleName, 'paramLabel', {
                  moduleType: typeTok.text,
                  ...(param.value ? { value: param.value } : {}),
                }));
              }
            }
            k = next;
            continue;
          }
        }
        k += 1;
      }

      // Generic identifier references in the module body/header.
      if (canDefine) {
        for (let i = modStart + 2; i < modEnd; i += 1) {
          if (inactiveEndAt(i) !== undefined) continue;
          const t = tokens[i];
          if (t.kind !== 'ident' || excluded.has(t.index)) continue;
          if (i > 0 && tokens[i - 1].text === '.') continue;
          let targetKey: string | undefined;
          for (let s = localScopes.length - 1; s >= 0; s -= 1) {
            const scope = localScopes[s];
            if (i < scope.start || i >= scope.end) continue;
            const scoped = scope.keys.get(t.text);
            if (scoped) { targetKey = scoped; break; }
          }
          if (!targetKey) {
            const key = symbolKey(moduleName, t.text);
            targetKey = symbols.has(key) ? key : undefined;
          }
          addOccurrence(tokenOccurrence(t, file, moduleName, 'ref', { targetKey }));
        }
      }
      cursor = modEnd + 1;
    }
  }

  // Resolve module type and named port label occurrences after all modules are known.
  for (const occ of index.occurrences) {
    if (occ.role === 'moduleRef' && occ.moduleType) {
      occ.targetKey = index.modules.has(occ.moduleType) ? `mod:${occ.moduleType}` : undefined;
    } else if (occ.role === 'portLabel' && occ.moduleType) {
      const targetModule = index.modules.get(occ.moduleType);
      const key = targetModule ? symbolKey(occ.moduleType, occ.name) : undefined;
      occ.targetKey = key && targetModule!.symbols.has(key) ? key : undefined;
    } else if (occ.role === 'paramLabel' && occ.moduleType) {
      const targetModule = index.modules.get(occ.moduleType);
      const key = targetModule ? symbolKey(occ.moduleType, occ.name) : undefined;
      const symbol = key ? targetModule!.symbols.get(key) : undefined;
      occ.targetKey = symbol && (symbol.kind === 'parameter' || symbol.kind === 'localparam') ? key : undefined;
    }
  }
  return index;
}

interface ParsedParamLabel {
  token: Token;
  value?: string;
}

interface ParsedInstance {
  typeTok: Token;
  instTok: Token;
  portLabels: Token[];
  paramLabels: ParsedParamLabel[];
  next: number;
}

function tryParseInstance(tokens: Token[], start: number, end: number, excluded: Set<number>): ParsedInstance | undefined {
  const typeTok = tokens[start];
  if (typeTok.kind !== 'ident' || excluded.has(typeTok.index)) return undefined;
  let j = start + 1;
  const paramLabels: ParsedParamLabel[] = [];
  // Optional parameter override: #( ... )
  if (tokens[j]?.text === '#') {
    if (tokens[j + 1]?.text !== '(') return undefined;
    const close = findMatching(tokens, j + 1, end, '(', ')');
    if (close < 0) return undefined;
    let depth = 0;
    for (let i = j + 2; i < close; i += 1) {
      const t = tokens[i];
      if (t.text === '(' || t.text === '[' || t.text === '{') { depth += 1; continue; }
      if (t.text === ')' || t.text === ']' || t.text === '}') { depth = Math.max(0, depth - 1); continue; }
      if (depth === 0 && t.text === '.' && tokens[i + 1]?.kind === 'ident') {
        const labelTok = tokens[i + 1];
        let value: string | undefined;
        if (tokens[i + 2]?.text === '(') {
          const valueClose = findMatching(tokens, i + 2, close, '(', ')');
          if (valueClose > 0) {
            value = tokens.slice(i + 3, valueClose).map(part => part.text).join('').trim() || undefined;
            i = valueClose;
          }
        }
        paramLabels.push({ token: labelTok, ...(value ? { value } : {}) });
        i += 1;
      }
    }
    j = close + 1;
  }
  const instTok = tokens[j];
  if (!instTok || instTok.kind !== 'ident' || excluded.has(instTok.index)) return undefined;
  j += 1;
  // Optional instance array range: [ msb : lsb ]
  if (tokens[j]?.text === '[') {
    const close = findMatching(tokens, j, end, '[', ']');
    if (close < 0) return undefined;
    j = close + 1;
  }
  // Must be followed by '(' eventually (allowing multiple instances "u1(...), u2(...);" only parse first? handle one).
  if (tokens[j]?.text !== '(') return undefined;
  const closeParen = findMatching(tokens, j, end, '(', ')');
  if (closeParen < 0) return undefined;
  // Sanity: after ')' expect ';' or ',' (multiple instances) to avoid matching function calls in weird contexts.
  const after = tokens[closeParen + 1]?.text;
  if (after !== ';' && after !== ',') return undefined;
  const portLabels: Token[] = [];
  let depth = 0;
  for (let i = j + 1; i < closeParen; i += 1) {
    const t = tokens[i];
    if (t.text === '(') depth += 1;
    else if (t.text === ')') depth = Math.max(0, depth - 1);
    // Named connection at any depth inside the port list: .name(
    if (t.text === '.' && depth === 0 && tokens[i + 1]?.kind === 'ident') {
      portLabels.push(tokens[i + 1]);
      i += 1;
    }
  }
  // Find the terminating ';' after ')' (support multiple instances by scanning to semicolon).
  let semi = closeParen + 1;
  while (semi < end && tokens[semi].text !== ';') semi += 1;
  return { typeTok, instTok, portLabels, paramLabels, next: semi + 1 };
}

export const INDEX_WORKER_PROTOCOL_VERSION = 1;

export interface SerializedModuleInfo {
  name: string;
  file: string;
  line: number;
  column: number;
  endColumn: number;
  symbols: SymbolInfo[];
  portNames: string[];
  docComment?: string;
}

export interface SerializedProjectIndex {
  modules: SerializedModuleInfo[];
  symbols: SymbolInfo[];
  occurrences: IndexedOccurrence[];
}

export interface IndexWorkerRequest {
  type: 'build';
  version: number;
  requestId: number;
  files: { path: string; text: string }[];
  options: BuildIndexOptions;
}

export interface IndexWorkerResponse {
  type: 'result' | 'error';
  version: number;
  requestId: number;
  index?: SerializedProjectIndex;
  error?: string;
}

export function serializeProjectIndex(index: ProjectIndex): SerializedProjectIndex {
  return {
    modules: [...index.modules.values()].map(mod => ({
      name: mod.name, file: mod.file, line: mod.line, column: mod.column, endColumn: mod.endColumn,
      symbols: [...mod.symbols.values()], portNames: [...mod.portNames],
      ...(mod.docComment ? { docComment: mod.docComment } : {}),
    })),
    symbols: [...index.symbols.values()],
    occurrences: [...index.occurrences],
  };
}

export function deserializeProjectIndex(data: SerializedProjectIndex): ProjectIndex {
  if (!data || !Array.isArray(data.modules) || !Array.isArray(data.symbols) || !Array.isArray(data.occurrences)) {
    throw new Error('索引响应格式无效');
  }
  const index: ProjectIndex = {
    modules: new Map(),
    symbols: new Map(),
    occurrences: [],
    byFile: new Map(),
  };
  for (const mod of data.modules) {
    const symbols = new Map<string, SymbolInfo>();
    for (const symbol of mod.symbols ?? []) symbols.set(symbol.key, symbol);
    index.modules.set(mod.name, {
      name: mod.name, file: mod.file, line: mod.line, column: mod.column, endColumn: mod.endColumn,
      symbols, portNames: [...(mod.portNames ?? [])],
      ...(mod.docComment ? { docComment: mod.docComment } : {}),
    });
  }
  for (const symbol of data.symbols) index.symbols.set(symbol.key, symbol);
  for (const occ of data.occurrences) {
    index.occurrences.push(occ);
    const list = index.byFile.get(occ.file) ?? [];
    list.push(occ);
    index.byFile.set(occ.file, list);
  }
  return index;
}

export function findOccurrenceAt(index: ProjectIndex, file: string, line: number, column: number): IndexedOccurrence | undefined {
  const list = index.byFile.get(file);
  if (!list) return undefined;
  let best: IndexedOccurrence | undefined;
  for (const occ of list) {
    if (occ.line !== line) continue;
    if (column >= occ.column && column <= occ.endColumn) {
      if (!best || (occ.endColumn - occ.column) < (best.endColumn - best.column)) best = occ;
    }
  }
  return best;
}

export function occurrencesForTarget(index: ProjectIndex, targetKey: string): IndexedOccurrence[] {
  return index.occurrences.filter(occ => occ.targetKey === targetKey);
}

export function definitionForTarget(index: ProjectIndex, targetKey: string): SymbolInfo | undefined {
  return index.symbols.get(targetKey);
}

export function modulePortsInOrder(index: ProjectIndex, moduleName: string): SymbolInfo[] {
  const mod = index.modules.get(moduleName);
  if (!mod) return [];
  const ports: SymbolInfo[] = [];
  for (const name of mod.portNames) {
    const symbol = mod.symbols.get(symbolKey(moduleName, name));
    if (symbol) ports.push(symbol);
  }
  return ports;
}

export function isValidIdentifier(name: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_$]*$/.test(name) && !KEYWORDS.has(name);
}

export function isKeywordWord(name: string): boolean {
  return KEYWORDS.has(name);
}
