/*
 * Tolerant heuristic FSM (finite state machine) extraction from
 * Verilog-2001/2005 source. Pure module: no DOM or Node.js dependencies,
 * never throws on incomplete or malformed input.
 *
 * Supported styles:
 *  - one-process clocked FSM using case(state) / casez / casex
 *  - two-process FSM (clocked state <= next_state + combinational case/if)
 *  - simple if/else FSM comparing the state register with parameters/literals
 *  - parameter/localparam state encodings (binary/octal/decimal/hex, sized or not)
 *  - synchronous/asynchronous reset branches and initial-value fallback
 *  - basic Moore/Mealy output assignment labels inside state branches
 */

export interface FsmTransition {
  /** Destination state name. */
  to: string;
  /** Boolean/input condition label ('' for unconditional). */
  condition: string;
  /** 1-based source line of the assignment. */
  sourceLine: number;
  /** Output assignments active in the same branch (Mealy style labels). */
  outputs?: string[];
}

export interface FsmState {
  name: string;
  /** Original encoding expression, e.g. 2'b00 or parameter expression. */
  encoding: string;
  /** Normalised binary value (may contain x/z/? for wildcard/incomplete encodings). */
  value?: string;
  reset: boolean;
  sourceLine?: number;
  transitions: FsmTransition[];
  /** Output assignments in the state branch (Moore style labels). */
  outputs?: string[];
}

export interface FsmMachine {
  /** moduleName.stateRegister */
  name: string;
  moduleName: string;
  file: string;
  /** 1-based line of the state register declaration. */
  line: number;
  stateRegister: string;
  stateWidth?: number;
  resetState?: string;
  states: FsmState[];
  warnings: string[];
}

export interface FsmExtractionResult {
  machines: FsmMachine[];
  warnings: string[];
}

export interface FsmSourceFile {
  file: string;
  text: string;
}

const MAX_SOURCE_CHARS = 1_500_000;
const MAX_TOKENS = 250_000;
const MAX_MODULES = 200;
const MAX_MACHINES_PER_MODULE = 16;
const MAX_STATES = 256;
const MAX_TRANSITIONS = 512;
const MAX_WARNINGS = 80;

/* ------------------------------------------------------------------ */
/* Public API                                                          */
/* ------------------------------------------------------------------ */

export function extractFsms(source: string, file = ''): FsmExtractionResult {
  const result: FsmExtractionResult = { machines: [], warnings: [] };
  try {
    extractFromSource(source, file, result);
  } catch (error) {
    addWarning(result.warnings, `解析状态机时出现内部错误：${error instanceof Error ? error.message : String(error)}`);
  }
  return result;
}

export function extractFsmsFromFiles(files: FsmSourceFile[]): FsmExtractionResult {
  const result: FsmExtractionResult = { machines: [], warnings: [] };
  for (const item of files) {
    try {
      const one = extractFsms(item.text, item.file);
      result.machines.push(...one.machines);
      for (const warning of one.warnings) addWarning(result.warnings, `${item.file}: ${warning}`);
    } catch (error) {
      addWarning(result.warnings, `${item.file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return result;
}

/* ------------------------------------------------------------------ */
/* Lexer                                                               */
/* ------------------------------------------------------------------ */

interface Tok {
  kind: 'ident' | 'number' | 'string' | 'op' | 'punct';
  value: string;
  line: number;
  start: number;
  end: number;
}

const MULTI_OPS = [
  '<<<', '>>>', '===', '!==', '<=', '>=', '==', '!=', '&&', '||', '<<', '>>', '**',
  '~&', '~|', '~^', '^~', '+:', '-:', '->', '::',
];

function cleanSource(source: string): string {
  // Blank comments (keeping newlines and character offsets) and preprocessor lines.
  const chars = source.split('');
  let i = 0;
  let inString = false;
  const n = source.length;
  const topLines = source.split('\n');
  const lineBlank = new Set<number>();
  let lineNo = 1;
  let lineStart = 0;
  for (let p = 0; p <= source.length; p++) {
    if (p === source.length || source.charCodeAt(p) === 10) {
      const lineText = source.slice(lineStart, p);
      if (/^[ \t]*`/.test(lineText)) lineBlank.add(lineNo);
      lineStart = p + 1;
      lineNo += 1;
    }
  }
  // Preprocessor lines containing continued macro bodies (trailing backslash).
  for (let ln = 1; ln < topLines.length + 1; ln++) {
    if (!lineBlank.has(ln)) continue;
    let endLn = ln;
    while (endLn <= topLines.length && /\\\s*$/.test(topLines[endLn - 1] ?? '')) {
      endLn += 1;
      lineBlank.add(endLn);
    }
    ln = endLn;
  }
  while (i < n) {
    const ch = source[i];
    if (inString) {
      if (ch === '\\') { i += 2; continue; }
      if (ch === '"') inString = false;
      i += 1;
      continue;
    }
    if (ch === '"') { inString = true; i += 1; continue; }
    if (ch === '/' && source[i + 1] === '/') {
      while (i < n && source[i] !== '\n') { chars[i] = ' '; i += 1; }
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      chars[i] = ' '; chars[i + 1] = ' ';
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] !== '\n') chars[i] = ' ';
        i += 1;
      }
      if (i < n) { chars[i] = ' '; chars[i + 1] = ' '; i += 2; }
      continue;
    }
    i += 1;
  }
  let cleaned = chars.join('');
  if (lineBlank.size) {
    const lines = cleaned.split('\n');
    for (const ln of lineBlank) {
      if (ln >= 1 && ln <= lines.length) lines[ln - 1] = ' '.repeat(lines[ln - 1].length);
    }
    cleaned = lines.join('\n');
  }
  return cleaned;
}

const NUMBER_RE = /^(?:\d[\d_]*[ \t]*)?'[sS]?[bBoOdDhH][ \t]*[0-9a-fA-FxXzZ?_]+|^\d[\d_]*(?:\.[\d_]+)?(?:[eE][+-]?\d+)?|^'[01xXzZ]/;

function tokenize(src: string): Tok[] {
  const tokens: Tok[] = [];
  const n = src.length;
  let i = 0;
  let line = 1;
  while (i < n) {
    const ch = src[i];
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (/\s/.test(ch)) { i += 1; continue; }
    const start = i;
    const startLine = line;
    if (ch === '"') {
      i += 1;
      while (i < n) {
        if (src[i] === '\\') { i += 2; continue; }
        if (src[i] === '"') { i += 1; break; }
        if (src[i] === '\n') line += 1;
        i += 1;
      }
      tokens.push({ kind: 'string', value: src.slice(start, i), line: startLine, start, end: i });
    } else if (ch === '\\') {
      // Escaped identifier: up to whitespace.
      i += 1;
      while (i < n && !/\s/.test(src[i])) i += 1;
      tokens.push({ kind: 'ident', value: src.slice(start + 1, i), line: startLine, start, end: i });
    } else if (/[A-Za-z_$]/.test(ch)) {
      i += 1;
      while (i < n && /[A-Za-z0-9_$]/.test(src[i])) i += 1;
      tokens.push({ kind: 'ident', value: src.slice(start, i), line: startLine, start, end: i });
    } else if (/[0-9']/.test(ch)) {
      const rest = src.slice(i, Math.min(n, i + 256));
      const match = rest.match(NUMBER_RE);
      if (match && match[0]) {
        i += match[0].length;
        tokens.push({ kind: 'number', value: match[0].trim(), line: startLine, start, end: i });
      } else {
        i += 1;
        tokens.push({ kind: 'number', value: src.slice(start, i), line: startLine, start, end: i });
      }
    } else {
      let matched = '';
      for (const op of MULTI_OPS) {
        if (src.startsWith(op, i)) { matched = op; break; }
      }
      if (matched) {
        i += matched.length;
        tokens.push({ kind: 'op', value: matched, line: startLine, start, end: i });
      } else {
        i += 1;
        const kind: Tok['kind'] = '()[]{};,:'.includes(ch) ? 'punct' : 'op';
        tokens.push({ kind, value: ch, line: startLine, start, end: i });
      }
    }
    if (tokens.length > MAX_TOKENS) break;
  }
  return tokens;
}

function addWarning(list: string[], message: string): void {
  if (list.length >= MAX_WARNINGS) return;
  if (!list.includes(message)) list.push(message);
}

/* ------------------------------------------------------------------ */
/* Constant evaluation                                                 */
/* ------------------------------------------------------------------ */

interface ConstVal {
  raw: string;
  value?: bigint;
  bits?: string;
  width?: number;
  hasXZ: boolean;
  wildcard: boolean;
}

interface ParamDef {
  name: string;
  rawExpr: string;
  line: number;
  constVal?: ConstVal;
}

function parseLiteral(text: string): ConstVal | undefined {
  const raw = text.trim();
  if (!raw) return undefined;
  const based = raw.match(/^(\d[\d_]*)?[ \t]*'([sS]?)([bBoOdDhH])[ \t]*([0-9a-fA-FxXzZ?_]+)$/);
  if (based) {
    const width = based[1] ? Number.parseInt(based[1].replace(/_/g, ''), 10) : undefined;
    if (width !== undefined && (!Number.isFinite(width) || width <= 0 || width > 4096)) return undefined;
    const base = based[3].toLowerCase();
    const digits = based[4].replace(/_/g, '').toLowerCase();
    const hasXZ = /[xz?]/.test(digits);
    if (base === 'd') {
      if (hasXZ) {
        const bit = digits.includes('x') ? 'x' : digits.includes('z') ? 'z' : '?';
        const bits = width ? bit.repeat(width) : bit;
        return { raw, bits, width: width ?? bit.length, hasXZ: true, wildcard: true };
      }
      try {
        const value = BigInt(digits);
        let bits = value.toString(2);
        if (width) bits = bits.length >= width ? bits.slice(-width) : bits.padStart(width, '0');
        return { raw, value, bits, width: width ?? bits.length, hasXZ: false, wildcard: false };
      } catch {
        return undefined;
      }
    }
    const bitsPerDigit = base === 'b' ? 1 : base === 'o' ? 3 : 4;
    let bits = '';
    for (const d of digits) {
      if (d === 'x' || d === 'z' || d === '?') {
        bits += d.repeat(bitsPerDigit);
      } else {
        const v = Number.parseInt(d, base === 'b' ? 2 : base === 'o' ? 8 : 16);
        if (!Number.isFinite(v)) return undefined;
        bits += v.toString(2).padStart(bitsPerDigit, '0');
      }
    }
    if (width) bits = bits.length >= width ? bits.slice(-width) : bits.padStart(width, '0');
    if (hasXZ) {
      return { raw, bits, width: width ?? bits.length, hasXZ: true, wildcard: /[?x]/.test(bits) };
    }
    const value = bits.length ? BigInt(`0b${bits}`) : 0n;
    return { raw, value, bits, width: width ?? bits.length, hasXZ: false, wildcard: false };
  }
  if (/^\d[\d_]*$/.test(raw)) {
    try {
      const value = BigInt(raw.replace(/_/g, ''));
      const bits = value.toString(2);
      return { raw, value, bits, width: bits.length, hasXZ: false, wildcard: false };
    } catch {
      return undefined;
    }
  }
  if (/^'[01xXzZ]$/.test(raw)) {
    const c = raw[1].toLowerCase();
    if (c === '0' || c === '1') {
      return { raw, value: BigInt(c), bits: c, width: 1, hasXZ: false, wildcard: false };
    }
    return { raw, bits: c, width: 1, hasXZ: true, wildcard: true };
  }
  return undefined;
}

function constKey(c: ConstVal): string {
  if (!c.hasXZ && c.value !== undefined) return `n:${c.value.toString()}`;
  return `b:${c.bits ?? ''}`;
}

function constFromTokens(tokens: Tok[], params: Map<string, ParamDef>): ConstVal | undefined {
  if (!tokens.length) return undefined;
  const raw = tokens.map(t => t.value).join(' ').trim();
  // Single literal or single parameter.
  if (tokens.length === 1) {
    const t = tokens[0];
    if (t.kind === 'number') return parseLiteral(t.value);
    if (t.kind === 'ident' && params.has(t.value)) {
      const p = params.get(t.value)!;
      return p.constVal ? { ...p.constVal, raw: t.value } : undefined;
    }
  }
  // Numeric expression evaluation.
  let pos = 0;
  const peek = () => tokens[pos];
  const eat = (value: string) => {
    if (pos < tokens.length && tokens[pos].value === value) { pos += 1; return true; }
    return false;
  };
  let failed = false;
  const parsePrimary = (): bigint | undefined => {
    if (failed) return undefined;
    if (eat('(')) {
      const v = parseTernary();
      if (!eat(')')) failed = true;
      return v;
    }
    const t = peek();
    if (!t) { failed = true; return undefined; }
    if (t.kind === 'op' && (t.value === '+' || t.value === '-' || t.value === '~' || t.value === '!')) {
      pos += 1;
      const v = parsePrimary();
      if (v === undefined) return undefined;
      if (t.value === '+') return v;
      if (t.value === '-') return -v;
      if (t.value === '~') return ~v;
      return v === 0n ? 1n : 0n;
    }
    if (t.kind === 'number') {
      pos += 1;
      const lit = parseLiteral(t.value);
      if (!lit || lit.hasXZ || lit.value === undefined) { failed = true; return undefined; }
      return lit.value;
    }
    if (t.kind === 'ident') {
      pos += 1;
      const p = params.get(t.value);
      if (!p || !p.constVal || p.constVal.hasXZ || p.constVal.value === undefined) { failed = true; return undefined; }
      return p.constVal.value;
    }
    failed = true;
    return undefined;
  };
  const parseBinary = (level: number): bigint | undefined => {
    const levels: string[][] = [
      ['||'], ['&&'], ['|'], ['^', '^~', '~^'], ['&'], ['==', '!=', '===', '!=='],
      ['<', '<=', '>', '>='], ['<<', '>>', '<<<', '>>>'], ['+', '-'], ['*', '/', '%'], ['**'],
    ];
    if (level >= levels.length) return parsePrimary();
    let left = parseBinary(level + 1);
    if (left === undefined) return undefined;
    while (pos < tokens.length && levels[level].includes(tokens[pos].value)) {
      const op = tokens[pos].value;
      pos += 1;
      const right = parseBinary(level + 1);
      if (right === undefined) return undefined;
      switch (op) {
        case '||': left = (left !== 0n || right !== 0n) ? 1n : 0n; break;
        case '&&': left = (left !== 0n && right !== 0n) ? 1n : 0n; break;
        case '|': left = left | right; break;
        case '^': case '^~': case '~^': left = op === '^' ? (left ^ right) : ~(left ^ right); break;
        case '&': left = left & right; break;
        case '==': case '===': left = left === right ? 1n : 0n; break;
        case '!=': case '!==': left = left !== right ? 1n : 0n; break;
        case '<': left = left < right ? 1n : 0n; break;
        case '<=': left = left <= right ? 1n : 0n; break;
        case '>': left = left > right ? 1n : 0n; break;
        case '>=': left = left >= right ? 1n : 0n; break;
        case '<<': case '<<<': left = left << right; break;
        case '>>': case '>>>': left = left >> right; break;
        case '+': left = left + right; break;
        case '-': left = left - right; break;
        case '*': left = left * right; break;
        case '/': if (right === 0n) return undefined; left = left / right; break;
        case '%': if (right === 0n) return undefined; left = left % right; break;
        case '**': {
          if (right < 0n || right > 64n) return undefined;
          let acc = 1n;
          for (let k = 0; k < Number(right); k += 1) acc *= left;
          left = acc;
          break;
        }
      }
    }
    return left;
  };
  const parseTernary = (): bigint | undefined => {
    const cond = parseBinary(0);
    if (cond === undefined) return undefined;
    if (eat('?')) {
      const a = parseTernary();
      if (!eat(':')) { failed = true; return undefined; }
      const b = parseTernary();
      if (a === undefined || b === undefined) return undefined;
      return cond !== 0n ? a : b;
    }
    return cond;
  };
  const value = parseTernary();
  if (failed || pos !== tokens.length || value === undefined) return undefined;
  const bits = value.toString(2);
  return { raw, value, bits, width: bits.length, hasXZ: false, wildcard: false };
}

function evalWidth(rangeTokens: Tok[], params: Map<string, ParamDef>): number | undefined {
  // rangeTokens includes the surrounding [ ].
  const inner = rangeTokens.slice(1, -1);
  let colon = -1;
  let depth = 0;
  for (let i = 0; i < inner.length; i++) {
    if (inner[i].value === '(' || inner[i].value === '[') depth += 1;
    else if (inner[i].value === ')' || inner[i].value === ']') depth -= 1;
    else if (inner[i].value === ':' && depth === 0) { colon = i; break; }
  }
  if (colon < 0) return undefined;
  const msb = constFromTokens(inner.slice(0, colon), params);
  const lsb = constFromTokens(inner.slice(colon + 1), params);
  if (!msb || !lsb || msb.value === undefined || lsb.value === undefined) return undefined;
  const diff = msb.value - lsb.value;
  const abs = diff < 0n ? -diff : diff;
  const width = Number(abs + 1n);
  if (!Number.isFinite(width) || width <= 0 || width > 4096) return undefined;
  return width;
}

/* ------------------------------------------------------------------ */
/* Statement AST and parser                                            */
/* ------------------------------------------------------------------ */

interface CaseItem {
  labels: string[];
  stmt: Stmt;
  line: number;
}

type Stmt =
  | { kind: 'block'; stmts: Stmt[]; line: number }
  | { kind: 'if'; cond: string; then: Stmt; else?: Stmt; line: number }
  | { kind: 'case'; caseKind: string; selector: string; items: CaseItem[]; line: number }
  | { kind: 'assign'; lhs: string; lhsBase: string; op: '=' | '<='; rhs: string; line: number }
  | { kind: 'other'; text: string; line: number };

const BLOCK_END = new Set(['end', 'endcase', 'endmodule', 'endfunction', 'endtask', 'endgenerate', 'join', 'join_any', 'join_none']);

class StmtParser {
  pos: number;
  constructor(
    public toks: Tok[],
    public src: string,
    start: number,
    public end: number,
  ) {
    this.pos = start;
  }

  peek(offset = 0): Tok | undefined {
    const i = this.pos + offset;
    return i >= 0 && i < this.end ? this.toks[i] : undefined;
  }

  at(value: string, offset = 0): boolean {
    return this.peek(offset)?.value === value;
  }

  next(): Tok | undefined {
    return this.pos < this.end ? this.toks[this.pos++] : undefined;
  }

  format(from: number, to: number): string {
    if (to <= from) return '';
    const a = this.toks[from];
    const b = this.toks[to - 1];
    if (!a || !b) return '';
    return this.src.slice(a.start, b.end).replace(/\s+/g, ' ').trim();
  }

  private collectBalanced(open: string, close: string): Tok[] {
    // Assumes current token is `open`. Returns inner tokens (excluding delimiters).
    const collected: Tok[] = [];
    if (!this.at(open)) return collected;
    this.next();
    let depth = 1;
    while (this.pos < this.end) {
      const t = this.next()!;
      if (t.value === open) depth += 1;
      else if (t.value === close) {
        depth -= 1;
        if (depth === 0) break;
      }
      if (depth > 0) collected.push(t);
    }
    return collected;
  }

  parseStatement(): Stmt {
    const first = this.peek();
    if (!first) return { kind: 'other', text: '', line: 1 };
    const line = first.line;

    if (first.value === ';') { this.next(); return { kind: 'block', stmts: [], line }; }

    if (first.value === 'begin') {
      this.next();
      if (this.at(':')) { this.next(); this.next(); }
      const stmts: Stmt[] = [];
      let guard = 0;
      while (this.pos < this.end && guard++ < 100000) {
        const t = this.peek();
        if (!t) break;
        if (t.value === 'end') { this.next(); if (this.at(':')) { this.next(); this.next(); } break; }
        if (BLOCK_END.has(t.value)) break;
        if (t.value === ';') { this.next(); continue; }
        const before = this.pos;
        stmts.push(this.parseStatement());
        if (this.pos === before) this.next();
      }
      return { kind: 'block', stmts, line };
    }

    if (first.value === 'if') {
      this.next();
      let cond = '';
      if (this.at('(')) {
        const startTok = this.pos;
        const inner = this.collectBalanced('(', ')');
        void startTok;
        cond = inner.length
          ? this.src.slice(inner[0].start, inner[inner.length - 1].end).replace(/\s+/g, ' ').trim()
          : '';
      } else {
        const t = this.next();
        cond = t?.value ?? '';
      }
      const thenStmt = this.parseStatement();
      let elseStmt: Stmt | undefined;
      if (this.at('else')) {
        this.next();
        elseStmt = this.parseStatement();
      }
      return elseStmt ? { kind: 'if', cond, then: thenStmt, else: elseStmt, line } : { kind: 'if', cond, then: thenStmt, line };
    }

    if (first.value === 'case' || first.value === 'casez' || first.value === 'casex') {
      const caseKind = first.value;
      this.next();
      let selector = '';
      if (this.at('(')) {
        const inner = this.collectBalanced('(', ')');
        selector = inner.length
          ? this.src.slice(inner[0].start, inner[inner.length - 1].end).replace(/\s+/g, ' ').trim()
          : '';
      } else {
        const t = this.next();
        selector = t?.value ?? '';
      }
      const items: CaseItem[] = [];
      let guard = 0;
      while (this.pos < this.end && guard++ < 100000) {
        if (this.at('endcase')) { this.next(); break; }
        if (BLOCK_END.has(this.peek()?.value ?? '')) break;
        if (this.at(';')) { this.next(); continue; }
        const itemLine = this.peek()?.line ?? line;
        const labelTokens: Tok[] = [];
        let depth = 0;
        let ternary = 0;
        let foundColon = false;
        while (this.pos < this.end) {
          const t = this.peek()!;
          if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
          else if (t.value === ')' || t.value === ']' || t.value === '}') depth -= 1;
          else if (t.value === '?') ternary += 1;
          else if (t.value === ':' && depth === 0) {
            if (ternary > 0) { ternary -= 1; labelTokens.push(this.next()!); continue; }
            this.next();
            foundColon = true;
            break;
          } else if (BLOCK_END.has(t.value) || t.value === ';') {
            break;
          }
          labelTokens.push(this.next()!);
        }
        if (!foundColon) {
          if (labelTokens.length === 0) this.next();
          continue;
        }
        const labels: string[] = [];
        let segment: Tok[] = [];
        depth = 0;
        for (const t of labelTokens) {
          if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
          else if (t.value === ')' || t.value === ']' || t.value === '}') depth -= 1;
          if (t.value === ',' && depth === 0) {
            if (segment.length) labels.push(this.src.slice(segment[0].start, segment[segment.length - 1].end).replace(/\s+/g, ' ').trim());
            segment = [];
          } else {
            segment.push(t);
          }
        }
        if (segment.length) labels.push(this.src.slice(segment[0].start, segment[segment.length - 1].end).replace(/\s+/g, ' ').trim());
        const before = this.pos;
        const stmt = this.parseStatement();
        if (this.pos === before) this.next();
        items.push({ labels: labels.length ? labels : ['default'], stmt, line: itemLine });
        if (items.length > 2048) break;
      }
      return { kind: 'case', caseKind, selector, items, line };
    }

    if (['for', 'while', 'repeat', 'wait', 'foreach'].includes(first.value)) {
      const kw = first.value;
      this.next();
      const inner: Tok[] = [];
      if (this.at('(')) inner.push(...this.collectBalanced('(', ')'));
      const body = this.parseStatement();
      if (kw === 'wait' && inner.length) {
        const cond = this.src.slice(inner[0].start, inner[inner.length - 1].end).replace(/\s+/g, ' ').trim();
        return {
          kind: 'if',
          cond,
          then: body,
          line,
        };
      }
      return { kind: 'block', stmts: [body], line };
    }

    if (first.value === 'forever') {
      this.next();
      return this.parseStatement();
    }

    if (first.value === 'fork') {
      this.next();
      if (this.at(':')) { this.next(); this.next(); }
      const stmts: Stmt[] = [];
      let guard = 0;
      while (this.pos < this.end && guard++ < 100000) {
        const t = this.peek();
        if (!t) break;
        if (t.value === 'join' || t.value === 'join_any' || t.value === 'join_none') { this.next(); break; }
        if (t.value === ';') { this.next(); continue; }
        const before = this.pos;
        stmts.push(this.parseStatement());
        if (this.pos === before) this.next();
      }
      return { kind: 'block', stmts, line };
    }

    if (first.value === '#' || first.value === '@') {
      this.next();
      if (this.at('(')) this.collectBalanced('(', ')');
      else if (this.at('*')) this.next();
      else if (this.pos < this.end) this.next();
      if (this.at(';')) { this.next(); return { kind: 'block', stmts: [], line }; }
      return this.parseStatement();
    }

    if (['assign', 'deassign', 'force', 'release', 'disable', 'wait', 'return', 'break', 'continue'].includes(first.value)) {
      this.next();
      const startIdx = this.pos;
      let depth = 0;
      while (this.pos < this.end) {
        const t = this.peek()!;
        if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
        else if (t.value === ')' || t.value === ']' || t.value === '}') depth -= 1;
        if (t.value === ';' && depth <= 0) { this.next(); break; }
        if (depth < 0) break;
        this.next();
      }
      const text = this.format(startIdx, this.pos).replace(/;$/, '').trim();
      return { kind: 'other', text, line };
    }

    if (BLOCK_END.has(first.value)) {
      // Unexpected terminator: consume to guarantee progress.
      this.next();
      return { kind: 'other', text: first.value, line };
    }

    // Simple statement / assignment / task call: consume until ';' at depth 0.
    const stmtStart = this.pos;
    let depth = 0;
    while (this.pos < this.end) {
      const t = this.peek()!;
      if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
      else if (t.value === ')' || t.value === ']' || t.value === '}') depth -= 1;
      if (t.value === ';' && depth <= 0) { this.next(); break; }
      if (depth <= 0 && BLOCK_END.has(t.value)) break;
      if (depth < 0) break;
      this.next();
    }
    const stmtEnd = this.pos > stmtStart && this.toks[this.pos - 1]?.value === ';' ? this.pos - 1 : this.pos;
    if (stmtEnd <= stmtStart) {
      if (this.pos === stmtStart) this.next();
      return { kind: 'other', text: '', line };
    }
    const slice = this.toks.slice(stmtStart, stmtEnd);
    // Find top-level assignment operator.
    let opIdx = -1;
    let d = 0;
    for (let k = 0; k < slice.length; k++) {
      const v = slice[k].value;
      if (v === '(' || v === '[' || v === '{') d += 1;
      else if (v === ')' || v === ']' || v === '}') d -= 1;
      else if (d === 0 && (v === '=' || v === '<=')) { opIdx = k; break; }
    }
    if (opIdx > 0 && opIdx < slice.length - 1) {
      const lhsToks = slice.slice(0, opIdx);
      const rhsToks = slice.slice(opIdx + 1);
      const lhs = this.src.slice(lhsToks[0].start, lhsToks[lhsToks.length - 1].end).replace(/\s+/g, ' ').trim();
      const rhs = this.src.slice(rhsToks[0].start, rhsToks[rhsToks.length - 1].end).replace(/\s+/g, ' ').trim();
      const lhsIdent = lhsToks.find(t => t.kind === 'ident');
      const lhsBase = lhsIdent ? lhsIdent.value : lhs;
      const op = slice[opIdx].value === '<=' ? '<=' : '=';
      return { kind: 'assign', lhs, lhsBase, op, rhs, line };
    }
    const text = this.format(stmtStart, stmtEnd);
    return { kind: 'other', text, line };
  }
}

/* ------------------------------------------------------------------ */
/* Module analysis                                                     */
/* ------------------------------------------------------------------ */

interface RegDecl {
  name: string;
  line: number;
  width?: number;
  hasRange: boolean;
  rangeText?: string;
}

interface AlwaysBlock {
  clocked: boolean;
  sensitivity: string;
  line: number;
  body: Stmt;
}

interface ModuleSlice {
  name: string;
  line: number;
  tokens: Tok[];
  start: number;
  end: number;
}

function stripParens(text: string): string {
  let s = text.trim();
  while (s.startsWith('(') && s.endsWith(')')) {
    let depth = 0;
    let wraps = true;
    for (let i = 0; i < s.length; i++) {
      const ch = s[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') {
        depth -= 1;
        if (depth === 0 && i < s.length - 1) { wraps = false; break; }
      }
    }
    if (!wraps) break;
    s = s.slice(1, -1).trim();
  }
  return s;
}

function isSimpleIdent(text: string): boolean {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(text);
}

function simpleIdent(text: string): string | undefined {
  const s = stripParens(text);
  return isSimpleIdent(s) ? s : undefined;
}

function isResetCondition(cond: string): boolean {
  const clean = cond.replace(/\s+/g, ' ').trim();
  if (!clean) return false;
  return /(?:^|[^A-Za-z0-9_$])(?:rst|reset|resetn|rstn|arst|areset|clr|clear|init|nrst)(?:_n|_b|n|b)?(?:[^A-Za-z0-9_$]|$)/i.test(clean);
}

function extractModuleSlices(tokens: Tok[]): ModuleSlice[] {
  const slices: ModuleSlice[] = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if ((t.value === 'module' || t.value === 'macromodule') && tokens[i + 1]?.kind === 'ident') {
      const name = tokens[i + 1].value;
      const line = t.line;
      let j = i + 2;
      while (j < tokens.length && tokens[j].value !== 'endmodule') j += 1;
      const end = Math.min(j, tokens.length);
      slices.push({ name, line, tokens: tokens.slice(i + 2, end), start: i + 2, end });
      if (slices.length >= MAX_MODULES) break;
      i = end < tokens.length ? end + 1 : end;
      continue;
    }
    i += 1;
  }
  return slices;
}

function parseParameters(tokens: Tok[], src: string, warnings: string[]): Map<string, ParamDef> {
  const params = new Map<string, ParamDef>();
  const identLike = /^(?:parameter|localparam|integer|real|realtime|time|signed|unsigned|logic|bit|int)$/;
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.value !== 'parameter' && t.value !== 'localparam') { i += 1; continue; }
    i += 1;
    let guard = 0;
    while (i < tokens.length && guard++ < 512) {
      // Skip declaration qualifiers/range before the parameter name.
      while (i < tokens.length && (identLike.test(tokens[i].value) || tokens[i].value === '[')) {
        if (tokens[i].value === '[') {
          let depth = 0;
          while (i < tokens.length) {
            if (tokens[i].value === '[') depth += 1;
            else if (tokens[i].value === ']') { depth -= 1; if (depth === 0) { i += 1; break; } }
            i += 1;
          }
        } else {
          i += 1;
        }
      }
      if (i >= tokens.length) break;
      // Find '=' at top level, bounded by ',' ';' ')'.
      const declStart = i;
      let depth = 0;
      let eq = -1;
      let term = -1;
      while (i < tokens.length) {
        const v = tokens[i].value;
        if (v === '[' || v === '(' || v === '{') depth += 1;
        else if (v === ']' || v === ')' || v === '}') {
          if (depth === 0 && v === ')') { term = i; break; }
          depth -= 1;
        } else if (depth === 0 && v === '=') { eq = i; i += 1; break; }
        else if (depth === 0 && (v === ',' || v === ';')) { term = i; break; }
        i += 1;
      }
      if (eq < 0) {
        if (term >= 0) {
          if (tokens[term].value === ';') { i = term + 1; break; }
          if (tokens[term].value === ',') { i = term + 1; continue; }
          i = term;
        }
        break;
      }
      // Name is the last identifier before '=' (outside brackets).
      let nameTok: Tok | undefined;
      for (let k = declStart; k < eq; k++) {
        if (tokens[k].kind === 'ident') nameTok = tokens[k];
      }
      const rhsStart = i;
      depth = 0;
      let rhsEnd = i;
      while (i < tokens.length) {
        const v = tokens[i].value;
        if (v === '[' || v === '(' || v === '{') depth += 1;
        else if (v === ']' || v === ')' || v === '}') {
          if (depth === 0 && v === ')') break;
          depth -= 1;
        } else if (depth === 0 && (v === ',' || v === ';')) break;
        i += 1;
        rhsEnd = i;
      }
      if (nameTok && rhsEnd > rhsStart) {
        const rhsTokens = tokens.slice(rhsStart, rhsEnd);
        const rawExpr = src.slice(rhsTokens[0].start, rhsTokens[rhsTokens.length - 1].end).replace(/\s+/g, ' ').trim();
        if (!params.has(nameTok.value)) {
          const def: ParamDef = { name: nameTok.value, rawExpr, line: nameTok.line };
          const cv = constFromTokens(rhsTokens, params);
          if (cv) def.constVal = { ...cv, raw: rawExpr };
          else if (rhsTokens.length) addWarning(warnings, `无法求值参数 ${nameTok.value} = ${rawExpr}`);
          params.set(nameTok.value, def);
        } else {
          // Re-declaration in another scope: keep first, but don't loop.
        }
      }
      if (i >= tokens.length) break;
      if (tokens[i].value === ',') { i += 1; continue; }
      if (tokens[i].value === ';') { i += 1; break; }
      // ')' closes parameter port list; leave it for the outer scanner.
      break;
    }
  }
  return params;
}

function parseRegisters(tokens: Tok[], params: Map<string, ParamDef>): Map<string, RegDecl> {
  const regs = new Map<string, RegDecl>();
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].value !== 'reg') { i += 1; continue; }
    const line = tokens[i].line;
    i += 1;
    while (i < tokens.length && (tokens[i].value === 'signed' || tokens[i].value === 'unsigned')) i += 1;
    let rangeText: string | undefined;
    let width: number | undefined;
    let hasRange = false;
    if (i < tokens.length && tokens[i].value === '[') {
      hasRange = true;
      const start = i;
      let depth = 0;
      while (i < tokens.length) {
        if (tokens[i].value === '[') depth += 1;
        else if (tokens[i].value === ']') { depth -= 1; if (depth === 0) { i += 1; break; } }
        i += 1;
      }
      const rangeTokens = tokens.slice(start, i);
      width = evalWidth(rangeTokens, params);
      rangeText = rangeTokens.map(t => t.value).join(' ');
    }
    // Names until semicolon.
    let guard = 0;
    while (i < tokens.length && guard++ < 256) {
      const start = i;
      let depth = 0;
      while (i < tokens.length) {
        const v = tokens[i].value;
        if (v === '(' || v === '[' || v === '{') depth += 1;
        else if (v === ')') {
          if (depth <= 0) break;
          depth -= 1;
        } else if (v === ']' || v === '}') depth -= 1;
        else if (depth === 0 && (v === ',' || v === ';')) break;
        i += 1;
      }
      const segment = tokens.slice(start, i);
      const nameTok = segment.find(t => t.kind === 'ident');
      if (nameTok && !regs.has(nameTok.value)) {
        regs.set(nameTok.value, { name: nameTok.value, line: nameTok.line, width, hasRange, rangeText });
      }
      if (i >= tokens.length) break;
      if (tokens[i].value === ',') { i += 1; continue; }
      if (tokens[i].value === ';') { i += 1; break; }
      break;
    }
  }
  return regs;
}

function parseAlwaysBlocks(tokens: Tok[], src: string, warnings: string[]): { always: AlwaysBlock[]; initial: { line: number; body: Stmt }[] } {
  const always: AlwaysBlock[] = [];
  const initial: { line: number; body: Stmt }[] = [];
  let i = 0;
  while (i < tokens.length) {
    const t = tokens[i];
    if (t.value !== 'always' && t.value !== 'initial') { i += 1; continue; }
    const isAlways = t.value === 'always';
    const line = t.line;
    const parser = new StmtParser(tokens, src, i + 1, tokens.length);
    let sensitivity = '';
    let clocked = false;
    if (isAlways) {
      if (parser.at('@')) {
        parser.next();
        if (parser.at('(')) {
          const start = parser.pos;
          // Reuse collectBalanced indirectly by parsing until matching parenthesis.
          parser.next();
          let depth = 1;
          while (parser.pos < parser.end && depth > 0) {
            const tok = parser.next()!;
            if (tok.value === '(') depth += 1;
            else if (tok.value === ')') depth -= 1;
          }
          sensitivity = parser.pos > start
            ? src.slice(tokens[start].end, tokens[parser.pos - 1].start).replace(/\s+/g, ' ').trim()
            : '';
        } else if (parser.at('*')) {
          parser.next();
        } else if (parser.pos < parser.end) {
          sensitivity = parser.next()?.value ?? '';
        }
        clocked = /\b(?:posedge|negedge)\b/.test(sensitivity);
      } else if (parser.at('#')) {
        // Delay-controlled always block (clock generator etc.): not a state machine.
        parser.next();
        if (parser.at('(')) {
          parser.next();
          let depth = 1;
          while (parser.pos < parser.end && depth > 0) {
            const tok = parser.next()!;
            if (tok.value === '(') depth += 1;
            else if (tok.value === ')') depth -= 1;
          }
        } else if (parser.pos < parser.end) parser.next();
      }
    }
    let body: Stmt;
    try {
      body = parser.parseStatement();
    } catch (error) {
      addWarning(warnings, `语句解析失败（行 ${line}）：${error instanceof Error ? error.message : String(error)}`);
      i = Math.max(i + 1, parser.pos);
      continue;
    }
    if (isAlways) always.push({ clocked, sensitivity, line, body });
    else initial.push({ line, body });
    i = Math.max(i + 1, parser.pos);
    if (always.length + initial.length > 4096) break;
  }
  return { always, initial };
}

/* ------------------------------------------------------------------ */
/* AST helpers                                                         */
/* ------------------------------------------------------------------ */

function forEachStmt(stmt: Stmt, visit: (s: Stmt) => void): void {
  visit(stmt);
  if (stmt.kind === 'block') for (const s of stmt.stmts) forEachStmt(s, visit);
  else if (stmt.kind === 'if') {
    forEachStmt(stmt.then, visit);
    if (stmt.else) forEachStmt(stmt.else, visit);
  } else if (stmt.kind === 'case') {
    for (const item of stmt.items) forEachStmt(item.stmt, visit);
  }
}

function collectAssignments(stmt: Stmt): Extract<Stmt, { kind: 'assign' }>[] {
  const out: Extract<Stmt, { kind: 'assign' }>[] = [];
  forEachStmt(stmt, s => { if (s.kind === 'assign') out.push(s); });
  return out;
}

function findCases(stmt: Stmt): Extract<Stmt, { kind: 'case' }>[] {
  const out: Extract<Stmt, { kind: 'case' }>[] = [];
  forEachStmt(stmt, s => { if (s.kind === 'case') out.push(s); });
  return out;
}

function findIfs(stmt: Stmt): Extract<Stmt, { kind: 'if' }>[] {
  const out: Extract<Stmt, { kind: 'if' }>[] = [];
  forEachStmt(stmt, s => { if (s.kind === 'if') out.push(s); });
  return out;
}

function exprTokens(expr: string): Tok[] {
  return tokenize(cleanSource(expr));
}

function splitTopLevel(expr: string, separators: string[]): { parts: string[]; ops: string[] } {
  const toks = exprTokens(expr);
  const parts: string[] = [];
  const ops: string[] = [];
  if (!toks.length) return { parts, ops };
  let depth = 0;
  let segStart = 0;
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i];
    if (t.value === '(' || t.value === '[' || t.value === '{') depth += 1;
    else if (t.value === ')' || t.value === ']' || t.value === '}') depth -= 1;
    else if (depth === 0 && separators.includes(t.value)) {
      const prev = toks[i - 1];
      parts.push(prev ? expr.slice(toks[segStart].start, prev.end).trim() : '');
      ops.push(t.value);
      segStart = i + 1;
    }
  }
  const last = toks[toks.length - 1];
  parts.push(expr.slice(toks[segStart]?.start ?? 0, last.end).trim());
  return { parts, ops };
}

/* ------------------------------------------------------------------ */
/* State resolution                                                    */
/* ------------------------------------------------------------------ */

interface StateEntry {
  name: string;
  encoding: string;
  constVal?: ConstVal;
  line?: number;
  unknownEncoding?: boolean;
  explicitOrder: number;
}

interface StateRegistry {
  states: StateEntry[];
  byName: Map<string, StateEntry>;
  byKey: Map<string, StateEntry>;
  byRaw: Map<string, StateEntry>;
}

function buildStateRegistry(
  params: Map<string, ParamDef>,
  referencedParams: Set<string>,
  literalEntries: { expr: string; line: number; cv?: ConstVal }[],
  unknownIdents: { name: string; line: number }[],
  warnings: string[],
): StateRegistry {
  const items: StateEntry[] = [];
  let order = 0;
  // Match literals against declared parameters before building parameter states.
  const unmatchedLiterals: { expr: string; line: number; cv?: ConstVal }[] = [];
  for (const lit of literalEntries) {
    let matched: ParamDef | undefined;
    if (lit.cv) {
      const key = constKey(lit.cv);
      for (const p of params.values()) {
        if (!p.constVal) continue;
        if (constKey(p.constVal) === key) {
          // Prefer parameters close in width when both widths are known.
          if (!matched) matched = p;
          else if (lit.cv.width !== undefined && p.constVal.width === lit.cv.width) { matched = p; break; }
        }
      }
    }
    if (matched) referencedParams.add(matched.name);
    else unmatchedLiterals.push(lit);
  }
  for (const p of params.values()) {
    if (!referencedParams.has(p.name)) continue;
    items.push({
      name: p.name,
      encoding: p.rawExpr,
      constVal: p.constVal,
      line: p.line,
      explicitOrder: order++,
    });
  }
  for (const lit of unmatchedLiterals) {
    const expr = lit.expr.trim();
    const name = expr || '?';
    if (items.some(s => s.name === name)) continue;
    items.push({
      name,
      encoding: expr || '?',
      constVal: lit.cv,
      line: lit.line,
      explicitOrder: order++,
    });
  }
  for (const unk of unknownIdents) {
    if (items.some(s => s.name === unk.name)) continue;
    addWarning(warnings, `状态名 ${unk.name} 未找到参数/局部参数定义（行 ${unk.line}）`);
    items.push({
      name: unk.name,
      encoding: '?',
      line: unk.line,
      unknownEncoding: true,
      explicitOrder: order++,
    });
  }
  if (items.length > MAX_STATES) {
    addWarning(warnings, `状态数量超过上限 ${MAX_STATES}，已截断`);
    items.length = MAX_STATES;
  }
  const registry: StateRegistry = {
    states: items,
    byName: new Map(),
    byKey: new Map(),
    byRaw: new Map(),
  };
  for (const s of items) {
    registry.byName.set(s.name, s);
    registry.byRaw.set(s.name, s);
    if (s.encoding) {
      const norm = stripParens(s.encoding).replace(/\s+/g, ' ').trim();
      if (!registry.byRaw.has(norm)) registry.byRaw.set(norm, s);
    }
    if (s.constVal) {
      const key = constKey(s.constVal);
      if (!registry.byKey.has(key)) registry.byKey.set(key, s);
      else if (registry.byKey.get(key) !== s && !s.constVal.hasXZ) {
        addWarning(warnings, `状态编码冲突：${s.name} 与 ${registry.byKey.get(key)!.name} 使用相同编码 ${s.encoding}`);
      }
    }
  }
  return registry;
}

function resolveStateExpr(expr: string, registry: StateRegistry, params: Map<string, ParamDef>): StateEntry | undefined {
  const s = stripParens(expr).replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  if (registry.byName.has(s)) return registry.byName.get(s);
  if (registry.byRaw.has(s)) return registry.byRaw.get(s);
  const simple = simpleIdent(s);
  if (simple) {
    if (registry.byName.has(simple)) return registry.byName.get(simple);
    if (params.has(simple)) {
      const p = params.get(simple)!;
      if (p.constVal) {
        const byKey = registry.byKey.get(constKey(p.constVal));
        if (byKey) return byKey;
      }
    }
    return undefined;
  }
  const cv = constFromTokens(exprTokens(s), params);
  if (cv) {
    const byKey = registry.byKey.get(constKey(cv));
    if (byKey) return byKey;
  }
  return undefined;
}

function matchPattern(pattern: ConstVal, state: StateEntry, stateWidth: number | undefined, caseKind: string): boolean {
  if (!pattern.hasXZ || !pattern.bits) return false;
  let stateBits = state.constVal?.bits;
  if (!stateBits && state.constVal?.value !== undefined) stateBits = state.constVal.value.toString(2);
  if (!stateBits) return false;
  const width = stateWidth ?? Math.max(pattern.bits.length, stateBits.length);
  const p = pattern.bits.padStart(width, '0');
  const b = stateBits.padStart(width, '0');
  if (p.length !== b.length) return false;
  for (let i = 0; i < p.length; i++) {
    const pc = p[i];
    const wildcard = caseKind === 'casex' ? /[xXzZ?]/.test(pc) : caseKind === 'casez' ? /[?zZ]/.test(pc) : false;
    if (wildcard) continue;
    if (pc !== b[i]) return false;
  }
  return true;
}

/* ------------------------------------------------------------------ */
/* Machine candidate detection                                         */
/* ------------------------------------------------------------------ */

interface CandidateInfo {
  reg: RegDecl;
  nextVars: Set<string>;
  clockedBlocks: AlwaysBlock[];
  combBlocks: AlwaysBlock[];
  relatedBlocks: AlwaysBlock[];
  hasCaseSelector: boolean;
  comparedInCondition: boolean;
}

function stateCompareExprs(cond: string, stateReg: string): string[] {
  const out: string[] = [];
  const clauses = splitTopLevel(cond, ['&&', '||']);
  for (const part of clauses.parts) {
    const s = stripParens(part);
    const toks = exprTokens(s);
    if (!toks.length) continue;
    let lhs = '';
    let rhs = '';
    let op = '';
    // Strip outer parens tokens.
    let a = 0;
    let b = toks.length;
    while (a < b && toks[a].value === '(') a += 1;
    while (b > a && toks[b - 1].value === ')') b -= 1;
    for (let i = a; i < b; i++) {
      const v = toks[i].value;
      if (v === '==' || v === '===' || v === '!=' || v === '!==') {
        lhs = s.slice(toks[a].start, toks[i - 1]?.end ?? toks[i].start).trim();
        rhs = s.slice(toks[i + 1]?.start ?? toks[i].end, toks[b - 1].end).trim();
        op = v;
        break;
      }
    }
    if (!op) continue;
    if (simpleIdent(lhs) === stateReg && op.startsWith('==')) out.push(rhs);
    else if (simpleIdent(rhs) === stateReg && op.startsWith('==')) out.push(lhs);
  }
  return out;
}

function conditionReferencesState(cond: string, stateReg: string): boolean {
  return stateCompareExprs(cond, stateReg).length > 0;
}

function findCandidates(
  moduleName: string,
  file: string,
  params: Map<string, ParamDef>,
  regs: Map<string, RegDecl>,
  always: AlwaysBlock[],
  warnings: string[],
): CandidateInfo[] {
  const candidates: CandidateInfo[] = [];
  const combBlocks = always.filter(b => !b.clocked);
  const clockedBlocks = always.filter(b => b.clocked);
  const assignsIn = (block: AlwaysBlock, signal: string): boolean => {
    let found = false;
    forEachStmt(block.body, s => {
      if (s.kind === 'assign' && s.lhsBase === signal) found = true;
    });
    return found;
  };
  for (const reg of regs.values()) {
    const widthOk = (reg.width !== undefined && reg.width > 1) || (reg.width === undefined && reg.hasRange);
    if (!widthOk) continue;
    const ownClocked = clockedBlocks.filter(b => assignsIn(b, reg.name));
    if (!ownClocked.length) continue;

    const nextVars = new Set<string>();
    for (const block of ownClocked) {
      for (const a of collectAssignments(block.body)) {
        if (a.lhsBase !== reg.name) continue;
        const rhsSimple = simpleIdent(a.rhs);
        if (rhsSimple && rhsSimple !== reg.name && regs.has(rhsSimple)) {
          if (combBlocks.some(cb => assignsIn(cb, rhsSimple))) nextVars.add(rhsSimple);
        }
      }
    }
    const relatedComb = combBlocks.filter(cb => [...nextVars].some(nv => assignsIn(cb, nv)));
    // Also consider combinational blocks that use reg as a case selector or in conditions.
    for (const cb of combBlocks) {
      if (relatedComb.includes(cb)) continue;
      if (findCases(cb.body).some(c => simpleIdent(c.selector) === reg.name)
        || findIfs(cb.body).some(i => conditionReferencesState(i.cond, reg.name))) {
        relatedComb.push(cb);
      }
    }
    const relatedClocked = clockedBlocks.filter(block =>
      assignsIn(block, reg.name)
      || findCases(block.body).some(c => simpleIdent(c.selector) === reg.name)
      || findIfs(block.body).some(i => conditionReferencesState(i.cond, reg.name)));
    const relatedBlocks = [...relatedClocked, ...relatedComb];
    const hasCaseSelector = relatedBlocks.some(b => findCases(b.body).some(c => simpleIdent(c.selector) === reg.name));
    const comparedInCondition = relatedBlocks.some(b => findIfs(b.body).some(i => conditionReferencesState(i.cond, reg.name)));

    const targetExprs = new Set<string>();
    let usesParam = false;
    let usesNumber = false;
    let arithmetic = 0;
    const considerTarget = (rhs: string) => {
      const s = stripParens(rhs).replace(/\s+/g, ' ').trim();
      if (!s) return;
      if (simpleIdent(s) === reg.name) return;
      if (simpleIdent(s) && nextVars.has(simpleIdent(s)!)) return;
      const ident = simpleIdent(s);
      if (ident) {
        targetExprs.add(ident);
        if (params.has(ident)) usesParam = true;
        return;
      }
      if (parseLiteral(s)) {
        targetExprs.add(s);
        usesNumber = true;
        return;
      }
      const cv = constFromTokens(exprTokens(s), params);
      if (cv) {
        targetExprs.add(s);
        if (ident || params.size) usesParam = params.size > 0;
        return;
      }
      arithmetic += 1;
    };
    for (const block of ownClocked) {
      for (const a of collectAssignments(block.body)) {
        if (a.lhsBase === reg.name) considerTarget(a.rhs);
      }
    }
    for (const block of relatedComb) {
      for (const a of collectAssignments(block.body)) {
        if (nextVars.has(a.lhsBase)) considerTarget(a.rhs);
      }
    }
    // Reset evidence.
    let hasReset = false;
    for (const block of ownClocked) {
      for (const ifs of findIfs(block.body)) {
        if (!isResetCondition(ifs.cond)) continue;
        const assigns = collectAssignments(ifs.then).some(a => a.lhsBase === reg.name);
        if (assigns) { hasReset = true; break; }
      }
    }
    const stateLikeName = /(?:^|_)(?:state|st|fsm|mode|phase|status|ps|ns)(?:_|$)/i.test(reg.name)
      || /(?:state|fsm|mode|phase|status)/i.test(reg.name);
    const strongStructure = hasCaseSelector || comparedInCondition;
    const simpleIfElse = targetExprs.size >= 2
      && arithmetic === 0
      && (usesParam || usesNumber || stateLikeName || hasReset);
    if (!(strongStructure && (targetExprs.size > 0 || nextVars.size > 0 || hasReset || hasCaseSelector))
      && !(simpleIfElse && (usesParam || stateLikeName || hasReset))) {
      continue;
    }
    if (hasCaseSelector && targetExprs.size === 0 && nextVars.size === 0 && !usesParam) {
      // Still allow if there are reset/init targets discovered later; otherwise skip empty.
      if (relatedBlocks.every(b => collectAssignments(b.body).filter(a => a.lhsBase === reg.name).length === 1)) continue;
    }
    candidates.push({
      reg,
      nextVars,
      clockedBlocks: ownClocked,
      combBlocks: relatedComb,
      relatedBlocks,
      hasCaseSelector,
      comparedInCondition,
    });
    if (candidates.length >= MAX_MACHINES_PER_MODULE) {
      addWarning(warnings, `模块 ${moduleName} 的状态机数量超过上限 ${MAX_MACHINES_PER_MODULE}，已截断`);
      break;
    }
  }
  void file;
  return candidates;
}

/* ------------------------------------------------------------------ */
/* Walk context / transition extraction                                */
/* ------------------------------------------------------------------ */

interface WalkCtx {
  sources: string[] | null;
  conditions: string[];
  outputs: string[];
  condDepth: number;
  topLevel: boolean;
  blockKind: 'clocked' | 'comb';
}

interface MachineBuild {
  registry: StateRegistry;
  params: Map<string, ParamDef>;
  stateReg: string;
  nextVars: Set<string>;
  statesByName: Map<string, FsmState>;
  allStateNames: string[];
  transitionsCount: number;
  warnings: string[];
  resetTarget?: string;
  resetLine?: number;
  stateWidth?: number;
  outputsByState: Map<string, string[]>;
  outputsSeen: Set<string>;
}

function cloneCtx(ctx: WalkCtx, patch: Partial<WalkCtx> = {}): WalkCtx {
  return {
    sources: patch.sources !== undefined ? patch.sources : ctx.sources ? [...ctx.sources] : null,
    conditions: patch.conditions !== undefined ? [...patch.conditions] : [...ctx.conditions],
    outputs: patch.outputs !== undefined ? [...patch.outputs] : [...ctx.outputs],
    condDepth: patch.condDepth !== undefined ? patch.condDepth : ctx.condDepth,
    topLevel: patch.topLevel !== undefined ? patch.topLevel : ctx.topLevel,
    blockKind: patch.blockKind !== undefined ? patch.blockKind : ctx.blockKind,
  };
}

function addOutputLabel(ctx: WalkCtx, label: string): void {
  if (!ctx.outputs.includes(label)) ctx.outputs.push(label);
}

function mapOutputsToStates(mb: MachineBuild, sources: string[], label: string): void {
  for (const src of sources) {
    const state = mb.statesByName.get(src);
    if (!state) continue;
    if (!state.outputs) state.outputs = [];
    if (!state.outputs.includes(label) && state.outputs.length < 64) state.outputs.push(label);
  }
}

function guardForCondition(cond: string, mb: MachineBuild): { guardState?: string; residual: string } {
  const clauses = splitTopLevel(cond, ['&&']);
  let guardState: string | undefined;
  const residual: string[] = [];
  for (const rawPart of clauses.parts) {
    const part = stripParens(rawPart);
    if (!part) continue;
    const exprs = stateCompareExprs(part, mb.stateReg);
    if (exprs.length === 1 && exprs[0]) {
      const state = resolveStateExpr(exprs[0], mb.registry, mb.params);
      if (state) {
        // Ensure the clause is exactly a positive state comparison (no residual logical operators).
        const toks = exprTokens(part);
        const hasOtherLogical = toks.some(t => t.value === '||' || t.value === '!');
        if (!hasOtherLogical) {
          if (!guardState) guardState = state.name;
          continue;
        }
      }
    }
    residual.push(part);
  }
  return { guardState, residual: residual.join(' && ') };
}

type AssignmentStmt = Extract<Stmt, { kind: 'assign' }>;

function walkStmt(
  stmt: Stmt,
  ctx: WalkCtx,
  mb: MachineBuild,
  allowReset: boolean,
): void {
  switch (stmt.kind) {
    case 'block': {
      const local = cloneCtx(ctx);
      for (const s of stmt.stmts) walkStmt(s, local, mb, allowReset && local.topLevel);
      return;
    }
    case 'if': {
      const cond = stmt.cond.trim();
      const guard = guardForCondition(cond, mb);
      // Reset branch at top level of a clocked block.
      if (allowReset && ctx.topLevel && ctx.blockKind === 'clocked' && !guard.guardState && isResetCondition(cond)) {
        for (const a of collectAssignments(stmt.then)) {
          if (a.lhsBase !== mb.stateReg) continue;
          const state = resolveStateExpr(a.rhs, mb.registry, mb.params);
          if (state) {
            if (!mb.resetTarget) {
              mb.resetTarget = state.name;
              mb.resetLine = a.line;
            }
          }
          break;
        }
        // Do not emit reset edges; traverse the else branch as normal logic.
        if (stmt.else) walkStmt(stmt.else, cloneCtx(ctx, { topLevel: false }), mb, false);
        return;
      }
      let thenSources = ctx.sources;
      if (guard.guardState) {
        if (ctx.sources) {
          thenSources = ctx.sources.includes(guard.guardState) ? [guard.guardState] : [guard.guardState];
        } else {
          thenSources = [guard.guardState];
        }
      }
      const thenConds = [...ctx.conditions];
      if (guard.residual) thenConds.push(guard.residual);
      const thenCtx = cloneCtx(ctx, {
        sources: thenSources,
        conditions: thenConds,
        condDepth: ctx.condDepth + (guard.guardState ? 0 : 1),
        topLevel: false,
      });
      walkStmt(stmt.then, thenCtx, mb, false);
      if (stmt.else) {
        const elseConds = [...ctx.conditions];
        let elseSources = ctx.sources;
        if (guard.guardState) {
          if (guard.residual) {
            elseConds.push(negateCondition(guard.residual));
          } else {
            // Pure `if (state == X) ... else ...`: else applies to every other state.
            const base = ctx.sources === null ? mb.allStateNames : ctx.sources;
            elseSources = base.filter(s => s !== guard.guardState);
          }
        } else {
          elseConds.push(negateCondition(cond));
        }
        const elseCtx = cloneCtx(ctx, {
          sources: elseSources,
          conditions: elseConds,
          condDepth: ctx.condDepth + (guard.guardState && !guard.residual ? 0 : 1),
          topLevel: false,
        });
        walkStmt(stmt.else, elseCtx, mb, false);
      }
      return;
    }
    case 'case': {
      const selector = stripParens(stmt.selector).replace(/\s+/g, ' ').trim();
      const selectorIdent = simpleIdent(selector);
      if (selectorIdent === mb.stateReg) {
        const explicit = new Set<string>();
        let defaultItem: CaseItem | undefined;
        for (const item of stmt.items) {
          const isDefault = item.labels.length === 1 && item.labels[0] === 'default';
          if (isDefault) { defaultItem = item; continue; }
          if (item.labels.every(l => l === 'default')) { defaultItem = item; continue; }
          const itemSources: string[] = [];
          for (const label of item.labels) {
            if (label === 'default') continue;
            const resolved = resolveCaseSource(label, stmt.caseKind, mb);
            for (const src of resolved) {
              if (!itemSources.includes(src)) itemSources.push(src);
              explicit.add(src);
            }
            if (!resolved.length) {
              addWarning(mb.warnings, `无法解析 case 标签 ${label}（行 ${item.line}）`);
            }
          }
          if (!itemSources.length) continue;
          let sources: string[];
          if (ctx.sources && ctx.sources.length) {
            const inter = itemSources.filter(s => ctx.sources!.includes(s));
            sources = inter.length ? inter : itemSources;
          } else {
            sources = itemSources;
          }
          const itemCtx = cloneCtx(ctx, { sources, topLevel: false });
          walkStmt(item.stmt, itemCtx, mb, false);
        }
        if (defaultItem) {
          const missing = mb.allStateNames.filter(s => !explicit.has(s));
          if (missing.length) {
            let sources = ctx.sources && ctx.sources.length
              ? ctx.sources.filter(s => missing.includes(s))
              : missing;
            if (!sources.length) sources = missing;
            const itemCtx = cloneCtx(ctx, {
              sources,
              conditions: [...ctx.conditions, 'default'],
              condDepth: ctx.condDepth,
              topLevel: false,
            });
            walkStmt(defaultItem.stmt, itemCtx, mb, false);
          }
        }
        return;
      }
      // Case over another expression (typically an input): turn labels into conditions.
      for (const item of stmt.items) {
        const isDefault = item.labels.length === 1 && item.labels[0] === 'default';
        let label: string;
        if (isDefault) {
          label = 'default';
        } else {
          const parts = item.labels.map(l => l === 'default' ? 'default' : `${selector} == ${l}`);
          label = parts.length > 1 ? `(${parts.join(' || ')})` : parts[0];
        }
        const itemCtx = cloneCtx(ctx, {
          conditions: [...ctx.conditions, label],
          condDepth: ctx.condDepth + 1,
          topLevel: false,
        });
        walkStmt(item.stmt, itemCtx, mb, false);
      }
      return;
    }
    case 'assign': {
      handleAssignment(stmt, ctx, mb);
      return;
    }
    case 'other':
      return;
  }
}

function negateCondition(cond: string): string {
  const s = cond.trim();
  if (!s) return '';
  if (isSimpleIdent(s) || /^\w+\[[^\]]+\]$/.test(s)) return `!${s}`;
  if (s.startsWith('!') && !s.startsWith('!=')) {
    const inner = s.slice(1).trim();
    return isSimpleIdent(inner) ? inner : `!(${s})`;
  }
  return `!(${s})`;
}

function resolveCaseSource(label: string, caseKind: string, mb: MachineBuild): string[] {
  const state = resolveStateExpr(label, mb.registry, mb.params);
  if (state) return [state.name];
  // Wildcard pattern support for casez/casex.
  if (caseKind === 'casez' || caseKind === 'casex') {
    const cv = parseLiteral(label) ?? constFromTokens(exprTokens(label), mb.params);
    if (cv && cv.hasXZ && cv.bits) {
      const matches = mb.registry.states
        .filter(s => matchPattern(cv, s, mb.stateWidth, caseKind))
        .map(s => s.name);
      return matches;
    }
  }
  return [];
}

function handleAssignment(stmt: AssignmentStmt, ctx: WalkCtx, mb: MachineBuild): void {
  if (stmt.lhsBase === mb.stateReg) {
    if (ctx.blockKind === 'clocked' && simpleIdent(stmt.rhs) && mb.nextVars.has(simpleIdent(stmt.rhs)!)) {
      // state <= next_state, handled by the combinational next-state block.
      return;
    }
    emitTransition(stmt, ctx, mb);
    return;
  }
  if (mb.nextVars.has(stmt.lhsBase)) {
    emitTransition(stmt, ctx, mb);
    return;
  }
  // Output assignment detection (best effort; skip local loop indexes etc. by only
  // recording assignments that occur under known state context or explicit conditions).
  if (!ctx.sources || ctx.sources.length === 0) return;
  const label = `${stmt.lhs} = ${stmt.rhs}`;
  if (!ctx.outputs.includes(label) && ctx.outputs.length < 64) ctx.outputs.push(label);
  if (ctx.condDepth === 0) {
    mapOutputsToStates(mb, ctx.sources, label);
  }
}

function resolveTransitionTarget(rhs: string, ctx: WalkCtx, mb: MachineBuild): string[] | null {
  const s = stripParens(rhs).replace(/\s+/g, ' ').trim();
  if (!s) return null;
  const ident = simpleIdent(s);
  if (ident === mb.stateReg || (ident && ctx.blockKind === 'comb' && ident === mb.stateReg)) {
    // Hold current state: explicit self-loop only when source state is known.
    if (!ctx.sources || ctx.sources.length === 0) return null;
    return [...ctx.sources];
  }
  if (ident && mb.nextVars.has(ident)) return null;
  if (ident) {
    const state = resolveStateExpr(ident, mb.registry, mb.params);
    if (state) return [state.name];
    // Unknown identifier not converted to a state during discovery.
    return null;
  }
  const state = resolveStateExpr(s, mb.registry, mb.params);
  if (state) return [state.name];
  return null;
}

function emitTransition(stmt: AssignmentStmt, ctx: WalkCtx, mb: MachineBuild): void {
  if (mb.transitionsCount >= MAX_TRANSITIONS || mb.statesByName.size === 0) return;
  if (ctx.sources !== null && ctx.sources.length === 0) return;
  const rhsSimple = simpleIdent(stmt.rhs);
  if (rhsSimple === mb.stateReg && (!ctx.sources || ctx.sources.length === 0)) {
    // Default hold assignment (e.g. next_state = state before a case): not a transition.
    return;
  }
  if (rhsSimple && mb.nextVars.has(rhsSimple)) return;
  const targets = resolveTransitionTarget(stmt.rhs, ctx, mb);
  if (!targets) {
    addWarning(mb.warnings, `无法解析状态转移目标：${stmt.lhs} <= ${stmt.rhs}（行 ${stmt.line}）`);
    return;
  }
  let sources: string[];
  if (ctx.sources && ctx.sources.length) sources = ctx.sources;
  else if (ctx.conditions.length || ctx.outputs.length) sources = mb.allStateNames;
  else sources = mb.allStateNames;
  const condition = ctx.conditions.filter(Boolean).join(' && ');
  const outputs = ctx.outputs.length ? [...ctx.outputs] : undefined;
  for (const src of sources) {
    const state = mb.statesByName.get(src);
    if (!state) continue;
    for (const target of targets) {
      if (mb.transitionsCount >= MAX_TRANSITIONS) {
        addWarning(mb.warnings, `状态转移数量超过上限 ${MAX_TRANSITIONS}，已截断`);
        return;
      }
      if (state.transitions.some(t => t.to === target && t.condition === condition && t.sourceLine === stmt.line)) continue;
      if (state.transitions.length >= 64) {
        addWarning(mb.warnings, `状态 ${state.name} 的转移数量超过上限，已截断`);
        continue;
      }
      const transition: FsmTransition = { to: target, condition, sourceLine: stmt.line };
      if (outputs && outputs.length) transition.outputs = outputs;
      state.transitions.push(transition);
      mb.transitionsCount += 1;
    }
  }
}

/* ------------------------------------------------------------------ */
/* Machine extraction                                                  */
/* ------------------------------------------------------------------ */

function collectResetFromInitial(initial: { line: number; body: Stmt }[], stateReg: string, mb: MachineBuild): void {
  for (const block of initial) {
    for (const a of collectAssignments(block.body)) {
      if (a.lhsBase !== stateReg) continue;
      const state = resolveStateExpr(a.rhs, mb.registry, mb.params);
      if (state && !mb.resetTarget) {
        mb.resetTarget = state.name;
        mb.resetLine = a.line;
      }
    }
  }
}

function extractMachine(
  moduleName: string,
  file: string,
  candidate: CandidateInfo,
  params: Map<string, ParamDef>,
  initial: { line: number; body: Stmt }[],
  fileWarnings: string[],
): FsmMachine {
  const warnings: string[] = [];
  const stateReg = candidate.reg.name;
  const width = candidate.reg.width ?? candidate.reg.width;
  const referencedParams = new Set<string>();
  const literalEntries: { expr: string; line: number; cv?: ConstVal }[] = [];
  const unknownIdents: { name: string; line: number }[] = [];
  let order = 0;

  const addStateExpr = (expr: string, line: number) => {
    const text = stripParens(expr).replace(/\s+/g, ' ').trim();
    if (!text) return;
    const ident = simpleIdent(text);
    if (ident) {
      if (ident === stateReg) return;
      if (params.has(ident)) { referencedParams.add(ident); return; }
      if (!unknownIdents.some(u => u.name === ident)) unknownIdents.push({ name: ident, line });
      return;
    }
    if (parseLiteral(text)) {
      const cv = parseLiteral(text);
      literalEntries.push({ expr: text, line, cv });
      return;
    }
    const toks = exprTokens(text);
    const cv = constFromTokens(toks, params);
    if (cv) {
      literalEntries.push({ expr: text, line, cv });
      return;
    }
    addWarning(warnings, `无法解析状态编码表达式 ${text}（行 ${line}）`);
  };

  for (const block of candidate.clockedBlocks) {
    for (const a of collectAssignments(block.body)) {
      if (a.lhsBase !== stateReg) continue;
      const rhsIdent = simpleIdent(a.rhs);
      if (rhsIdent && candidate.nextVars.has(rhsIdent)) continue;
      if (rhsIdent === stateReg) continue;
      addStateExpr(a.rhs, a.line);
    }
  }
  for (const block of candidate.combBlocks) {
    for (const a of collectAssignments(block.body)) {
      if (!candidate.nextVars.has(a.lhsBase)) continue;
      const rhsIdent = simpleIdent(a.rhs);
      if (rhsIdent === stateReg || (rhsIdent && candidate.nextVars.has(rhsIdent))) continue;
      addStateExpr(a.rhs, a.line);
    }
  }
  for (const block of candidate.relatedBlocks) {
    for (const c of findCases(block.body)) {
      if (simpleIdent(stripParens(c.selector)) !== stateReg) continue;
      for (const item of c.items) {
        for (const label of item.labels) {
          if (label === 'default') continue;
          const cv = parseLiteral(label);
          if (cv?.hasXZ && (c.caseKind === 'casez' || c.caseKind === 'casex')) continue;
          addStateExpr(label, item.line);
        }
      }
    }
    for (const ifs of findIfs(block.body)) {
      for (const expr of stateCompareExprs(ifs.cond, stateReg)) addStateExpr(expr, ifs.line);
    }
  }
  // Reset targets from clocked blocks (also used for reset state discovery).
  for (const block of candidate.clockedBlocks) {
    for (const ifs of findIfs(block.body)) {
      if (!isResetCondition(ifs.cond)) continue;
      for (const a of collectAssignments(ifs.then)) {
        if (a.lhsBase !== stateReg) continue;
        const rhsIdent = simpleIdent(a.rhs);
        if (rhsIdent && candidate.nextVars.has(rhsIdent)) continue;
        addStateExpr(a.rhs, a.line);
        break;
      }
    }
  }
  for (const block of initial) {
    for (const a of collectAssignments(block.body)) {
      if (a.lhsBase === stateReg && simpleIdent(a.rhs) !== stateReg) addStateExpr(a.rhs, a.line);
    }
  }
  void order;

  const registry = buildStateRegistry(params, referencedParams, literalEntries, unknownIdents, warnings);
  if (!registry.states.length) addWarning(warnings, `未能解析出状态寄存器 ${stateReg} 的状态编码`);

  // Derive state width from register range or encodings.
  let stateWidth = candidate.reg.width;
  if (stateWidth === undefined) {
    let maxWidth = 0;
    for (const s of registry.states) {
      const w = s.constVal?.width ?? s.constVal?.bits?.length ?? 0;
      if (w > maxWidth) maxWidth = w;
    }
    if (maxWidth > 0) stateWidth = maxWidth;
  }

  const states: FsmState[] = registry.states.map(s => {
    let value = s.constVal?.bits;
    if (s.constVal && !s.constVal.hasXZ && s.constVal.value !== undefined && stateWidth) {
      const bits = s.constVal.value.toString(2);
      value = bits.length >= stateWidth ? bits.slice(-stateWidth) : bits.padStart(stateWidth, '0');
    }
    return {
      name: s.name,
      encoding: s.encoding || '?',
      ...(value ? { value } : {}),
      reset: false,
      ...(s.line ? { sourceLine: s.line } : {}),
      transitions: [],
    };
  });
  const statesByName = new Map<string, FsmState>();
  for (const st of states) statesByName.set(st.name, st);
  const mb: MachineBuild = {
    registry,
    params,
    stateReg,
    nextVars: candidate.nextVars,
    statesByName,
    allStateNames: states.map(s => s.name),
    transitionsCount: 0,
    warnings,
    stateWidth,
    outputsByState: new Map(),
    outputsSeen: new Set(),
  };

  // Transition extraction.
  for (const block of candidate.clockedBlocks) {
    const ctx: WalkCtx = {
      sources: null,
      conditions: [],
      outputs: [],
      condDepth: 0,
      topLevel: true,
      blockKind: 'clocked',
    };
    walkStmt(block.body, ctx, mb, true);
  }
  for (const block of candidate.combBlocks) {
    const ctx: WalkCtx = {
      sources: null,
      conditions: [],
      outputs: [],
      condDepth: 0,
      topLevel: false,
      blockKind: 'comb',
    };
    walkStmt(block.body, ctx, mb, false);
  }
  if (!mb.resetTarget) {
    collectResetFromInitial(initial, stateReg, mb);
    if (mb.resetTarget) {
      addWarning(warnings, `未找到时钟复位分支，使用 initial 块的初值 ${mb.resetTarget} 作为复位状态`);
    }
  }
  if (mb.resetTarget) {
    const resetState = statesByName.get(mb.resetTarget);
    if (resetState) resetState.reset = true;
  }

  const machine: FsmMachine = {
    name: `${moduleName}.${stateReg}`,
    moduleName,
    file,
    line: candidate.reg.line,
    stateRegister: stateReg,
    ...(stateWidth !== undefined ? { stateWidth } : {}),
    ...(mb.resetTarget ? { resetState: mb.resetTarget } : {}),
    states,
    warnings,
  };
  if (!candidate.reg.hasRange) {
    addWarning(fileWarnings, `${moduleName}.${stateReg} 没有显式位宽范围`);
  }
  return machine;
}

/* ------------------------------------------------------------------ */
/* Entry                                                               */
/* ------------------------------------------------------------------ */

function extractFromSource(sourceInput: string, file: string, result: FsmExtractionResult): void {
  if (typeof sourceInput !== 'string' || !sourceInput.trim()) return;
  let source = sourceInput;
  if (source.length > MAX_SOURCE_CHARS) {
    addWarning(result.warnings, `${file || '源文件'}: 源文件过大，仅解析前 ${MAX_SOURCE_CHARS} 个字符`);
    source = source.slice(0, MAX_SOURCE_CHARS);
  }
  const cleaned = cleanSource(source);
  const tokens = tokenize(cleaned);
  if (!tokens.length) return;
  const modules = extractModuleSlices(tokens);
  if (!modules.length) {
    // Tolerant fallback: treat the whole file as a synthetic module.
    const fallbackName = (file.split('/').pop() ?? 'module').replace(/\.[^.]+$/, '') || 'module';
    modules.push({ name: fallbackName, line: 1, tokens, start: 0, end: tokens.length });
  }
  for (const mod of modules) {
    try {
      const modWarnings: string[] = [];
      const modSrc = cleaned;
      const params = parseParameters(mod.tokens, modSrc, modWarnings);
      const regs = parseRegisters(mod.tokens, params);
      const { always, initial } = parseAlwaysBlocks(mod.tokens, modSrc, modWarnings);
      const candidates = findCandidates(mod.name, file, params, regs, always, modWarnings);
      for (const candidate of candidates) {
        try {
          const machine = extractMachine(mod.name, file, candidate, params, initial, modWarnings);
          result.machines.push(machine);
          for (const w of machine.warnings) addWarning(result.warnings, `${file || mod.name}: ${w}`);
        } catch (error) {
          addWarning(result.warnings, `${file || mod.name}: 提取 ${candidate.reg.name} 状态机失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      for (const w of modWarnings) addWarning(result.warnings, `${file || mod.name}: ${w}`);
    } catch (error) {
      addWarning(result.warnings, `${file || mod.name}: 解析模块 ${mod.name} 失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
