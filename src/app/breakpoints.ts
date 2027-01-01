/*
 * Conditional breakpoint expressions and logpoint templates (pure TS).
 *
 * Condition examples:
 *   count == 8'hFF
 *   state != 0 && valid
 *   (count >= 16) || force_stop
 *
 * Log templates use {signal}, {signal:hex}, {signal:bin} or {signal:dec}.
 */
export interface BreakpointSignalValue {
  bits: string;
  width: number;
  signed?: boolean;
}

export type SignalLookup = (name: string) => BreakpointSignalValue | null;

export interface ConditionResult {
  ok: boolean;
  value: boolean;
  error?: string;
}

export interface LogFormatResult {
  text: string;
  errors: string[];
}

type TokenKind = 'id' | 'num' | 'op' | '(' | ')' | 'end';
interface Token {
  kind: TokenKind;
  text: string;
  value?: bigint;
  width?: number;
  pos: number;
}

const OPERATORS = ['===', '!==', '==', '!=', '<=', '>=', '&&', '||', '<', '>', '!'];

function parseVerilogLiteral(raw: string): { value: bigint; width?: number } {
  const clean = raw.replace(/_/g, '');
  const sized = /^(\d*)'([sS])?([bBoOdDhH])([0-9a-fA-F]+)$/.exec(clean);
  let base = 10;
  let digits = clean;
  let width: number | undefined;
  if (sized) {
    const parsedWidth = sized[1] ? Number(sized[1]) : undefined;
    if (sized[1] && (!Number.isInteger(parsedWidth) || (parsedWidth ?? 0) <= 0)) {
      throw new Error(`无效的位宽字面量：${raw}`);
    }
    width = parsedWidth;
    const radix = sized[3].toLowerCase();
    digits = sized[4];
    base = radix === 'b' ? 2 : radix === 'o' ? 8 : radix === 'd' ? 10 : 16;
    if (digits.length > 64) throw new Error('字面量过长');
    let value = base === 10 ? BigInt(digits) : BigInt(`0${radixPrefix(base)}${digits}`);
    if (width !== undefined) value &= (1n << BigInt(width)) - 1n;
    return { value, width };
  }
  if (/^0[xX][0-9a-fA-F]+$/.test(clean)) {
    return { value: BigInt(clean) };
  }
  if (/^0[bB][01]+$/.test(clean)) {
    return { value: BigInt(clean) };
  }
  if (/^0[dD][0-9]+$/.test(clean)) {
    return { value: BigInt(clean.replace(/^0[dD]/, '')) };
  }
  if (/^[0-9]+$/.test(clean)) {
    return { value: BigInt(clean) };
  }
  throw new Error(`无效的数字字面量：${raw}`);
}

function radixPrefix(base: number): string {
  return base === 2 ? 'b' : base === 8 ? 'o' : base === 16 ? 'x' : '';
}

export function tokenizeCondition(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < input.length) {
    const ch = input[i];
    if (/\s/.test(ch)) { i += 1; continue; }
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: ch, text: ch, pos: i });
      i += 1;
      continue;
    }
    const op = OPERATORS.find(candidate => input.startsWith(candidate, i));
    if (op) {
      tokens.push({ kind: 'op', text: op, pos: i });
      i += op.length;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "'" && /[sS]?[bBoOdDhH]/.test(input.slice(i + 1, i + 4)))) {
      const start = i;
      const match = /^(?:\d*'[sS]?[bBoOdDhH][0-9a-fA-F_]+|0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[dD][0-9_]+|[0-9][0-9_]*)/.exec(input.slice(i));
      if (!match) throw new Error(`无法识别的数字（位置 ${i + 1}）`);
      i += match[0].length;
      const text = input.slice(start, i);
      const parsed = parseVerilogLiteral(text);
      tokens.push({ kind: 'num', text, value: parsed.value, width: parsed.width, pos: start });
      continue;
    }
    if (/[A-Za-z_\\]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < input.length && /[A-Za-z0-9_$.\\]/.test(input[i])) i += 1;
      tokens.push({ kind: 'id', text: input.slice(start, i), pos: start });
      continue;
    }
    throw new Error(`无法识别的字符「${ch}」（位置 ${i + 1}）`);
  }
  tokens.push({ kind: 'end', text: '', pos: input.length });
  return tokens;
}

/** Collect signal identifiers used by a breakpoint condition. */
export function conditionSignals(expr: string): string[] {
  const tokens = tokenizeCondition(expr);
  return [...new Set(tokens.filter(t => t.kind === 'id').map(t => t.text))];
}

class Parser {
  private index = 0;
  constructor(private readonly tokens: Token[], private readonly lookup: SignalLookup) {}

  private peek(): Token { return this.tokens[this.index]; }
  private next(): Token { return this.tokens[this.index++]; }

  parse(): { ok: boolean; value: boolean } {
    if (this.peek().kind === 'end') throw new Error('条件表达式为空');
    const value = this.parseOr();
    if (this.peek().kind !== 'end') throw new Error(`多余的内容：${this.peek().text}`);
    return { ok: true, value };
  }

  private parseOr(): boolean {
    let value = this.parseAnd();
    while (this.peek().kind === 'op' && this.peek().text === '||') {
      this.next();
      const rhs = this.parseAnd();
      value = value || rhs;
    }
    return value;
  }

  private parseAnd(): boolean {
    let value = this.parseUnary();
    while (this.peek().kind === 'op' && this.peek().text === '&&') {
      this.next();
      const rhs = this.parseUnary();
      value = value && rhs;
    }
    return value;
  }

  private parseUnary(): boolean {
    const token = this.peek();
    if (token.kind === 'op' && token.text === '!') {
      this.next();
      return !this.parseUnary();
    }
    if (token.kind === '(') {
      this.next();
      const value = this.parseOr();
      if (this.next().kind !== ')') throw new Error('缺少右括号');
      return value;
    }
    return this.parseComparison();
  }

  private parseComparison(): boolean {
    const left = this.parseOperand();
    const op = this.peek();
    if (op.kind !== 'op' || !['==', '!=', '===', '!==', '<', '<=', '>', '>='].includes(op.text)) {
      return truthy(left);
    }
    this.next();
    const right = this.parseOperand();
    if (left.unknown || right.unknown) {
      if (op.text === '!==') return true;
      return false;
    }
    switch (op.text) {
      case '==': case '===': return left.value === right.value;
      case '!=': case '!==': return left.value !== right.value;
      case '<': return left.value < right.value;
      case '<=': return left.value <= right.value;
      case '>': return left.value > right.value;
      case '>=': return left.value >= right.value;
      default: return false;
    }
  }

  private parseOperand(): { value: bigint; unknown: boolean; width?: number } {
    const token = this.next();
    if (token.kind === 'num') {
      return { value: token.value ?? 0n, unknown: false, width: token.width };
    }
    if (token.kind === 'id') {
      const signal = this.lookup(token.text);
      if (!signal) throw new Error(`未找到信号「${token.text}」`);
      if (!/^[01]+$/.test(signal.bits)) return { value: 0n, unknown: true, width: signal.width };
      return { value: BigInt(`0b${signal.bits}`), unknown: false, width: signal.width };
    }
    if (token.kind === 'op' && token.text === '!') throw new Error('不支持的表达式');
    throw new Error(token.kind === 'end' ? '表达式不完整' : `需要信号或数字，遇到「${token.text}」`);
  }
}

function truthy(value: { value: bigint; unknown: boolean }): boolean {
  return !value.unknown && value.value !== 0n;
}

export function evaluateBreakpointCondition(expr: string, lookup: SignalLookup): ConditionResult {
  try {
    const tokens = tokenizeCondition(expr.trim());
    const result = new Parser(tokens, lookup).parse();
    return { ok: true, value: result.value };
  } catch (error) {
    return { ok: false, value: false, error: (error as Error).message };
  }
}

export interface LogTemplateField { name: string; format: 'bin' | 'hex' | 'dec'; raw: string; start: number; end: number; }

export function logTemplateFields(template: string): LogTemplateField[] {
  const fields: LogTemplateField[] = [];
  for (const match of template.matchAll(/\{([^{}]+)\}/g)) {
    const raw = match[1].trim();
    const colon = raw.lastIndexOf(':');
    const name = (colon >= 0 ? raw.slice(0, colon) : raw).trim();
    const fmt = (colon >= 0 ? raw.slice(colon + 1).trim().toLowerCase() : 'bin');
    if (!name) continue;
    const format = fmt === 'hex' || fmt === 'h' ? 'hex' : fmt === 'dec' || fmt === 'd' ? 'dec' : 'bin';
    fields.push({ name, format, raw: match[0], start: match.index ?? 0, end: (match.index ?? 0) + match[0].length });
  }
  return fields;
}

function formatSignalValue(signal: BreakpointSignalValue, format: 'bin' | 'hex' | 'dec'): string {
  const bits = signal.bits.toLowerCase();
  if (format === 'bin') return bits;
  if (format === 'dec') {
    return /^[01]+$/.test(bits) ? BigInt(`0b${bits}`).toString(10) : bits;
  }
  const width = Math.max(signal.width, bits.length);
  const padded = bits.padStart(Math.ceil(width / 4) * 4, '0');
  let out = '';
  for (let i = 0; i < padded.length; i += 4) {
    const chunk = padded.slice(i, i + 4);
    if (/^[01]+$/.test(chunk)) out += Number.parseInt(chunk, 2).toString(16).toUpperCase();
    else if (/^x+$/.test(chunk)) out += 'X';
    else if (/^z+$/.test(chunk)) out += 'Z';
    else out += '?';
  }
  return out;
}

export function formatBreakpointLog(template: string, lookup: SignalLookup): LogFormatResult {
  const errors: string[] = [];
  let text = template;
  const fields = logTemplateFields(template).sort((a, b) => b.start - a.start);
  for (const field of fields) {
    const signal = lookup(field.name);
    if (!signal) {
      errors.push(`未找到信号「${field.name}」`);
      text = text.slice(0, field.start) + `<${field.name}?>` + text.slice(field.end);
    } else {
      text = text.slice(0, field.start) + formatSignalValue(signal, field.format) + text.slice(field.end);
    }
  }
  return { text, errors };
}
