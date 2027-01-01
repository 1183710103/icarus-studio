/*
 * Conditional breakpoint expressions and logpoint templates (pure TS).
 *
 * Condition examples:
 *   count == 8'hFF
 *   state != 0 && valid
 *   (count >= 16) || force_stop
 *   count[3:0] == 4'hA && (data >> 8) + 1 > limit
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

type TokenKind = 'id' | 'sys' | 'num' | 'op' | '(' | ')' | '[' | ']' | ':' | ',' | 'end';
interface Token {
  kind: TokenKind;
  text: string;
  value?: bigint;
  width?: number;
  signed?: boolean;
  pos: number;
}

// Longest operators first so << / >> / === / !== / <= / >= are matched before shorter ones.
const OPERATORS = [
  '===', '!==', '**', '<<', '>>', '==', '!=', '<=', '>=', '&&', '||',
  '<', '>', '!', '+', '-', '*', '/', '%', '&', '|', '^', '~',
];

function parseVerilogLiteral(raw: string): { value: bigint; width?: number; signed?: boolean } {
  const clean = raw.replace(/_/g, '');
  const sized = /^(\d*)'([sS])?([bBoOdDhH])([0-9a-fA-F]+)$/.exec(clean);
  let base = 10;
  let digits = clean;
  let width: number | undefined;
  let signed: boolean | undefined;
  if (sized) {
    const parsedWidth = sized[1] ? Number(sized[1]) : undefined;
    if (sized[1] && (!Number.isInteger(parsedWidth) || (parsedWidth ?? 0) <= 0)) {
      throw new Error(`无效的位宽字面量：${raw}`);
    }
    width = parsedWidth;
    signed = !!sized[2];
    const radix = sized[3].toLowerCase();
    digits = sized[4];
    base = radix === 'b' ? 2 : radix === 'o' ? 8 : radix === 'd' ? 10 : 16;
    if (digits.length > 64) throw new Error('字面量过长');
    let value = base === 10 ? BigInt(digits) : BigInt(`0${radixPrefix(base)}${digits}`);
    if (width !== undefined) value &= (1n << BigInt(width)) - 1n;
    if (signed && width !== undefined && (value & (1n << BigInt(width - 1)))) {
      value -= 1n << BigInt(width);
    }
    return { value, width, ...(signed ? { signed: true } : {}) };
  }
  if (/^0[xX][0-9a-fA-F]+$/.test(clean)) return { value: BigInt(clean), width: 32 };
  if (/^0[bB][01]+$/.test(clean)) return { value: BigInt(clean), width: 32 };
  if (/^0[dD][0-9]+$/.test(clean)) return { value: BigInt(clean.replace(/^0[dD]/, '')), width: 32 };
  if (/^[0-9]+$/.test(clean)) return { value: BigInt(clean), width: 32, signed: true };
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
    if (ch === '(' || ch === ')' || ch === '[' || ch === ']' || ch === ':' || ch === ',') {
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
      tokens.push({
        kind: 'num', text, value: parsed.value, width: parsed.width,
        ...(parsed.signed ? { signed: true } : {}), pos: start,
      });
      continue;
    }
    if (ch === '$') {
      const start = i;
      i += 1;
      while (i < input.length && /[A-Za-z0-9_$]/.test(input[i])) i += 1;
      if (i === start + 1) throw new Error(`无法识别的字符「$」（位置 ${start + 1}）`);
      tokens.push({ kind: 'sys', text: input.slice(start, i), pos: start });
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

interface Value {
  value: bigint;
  unknown: boolean;
  width: number;
  signed: boolean;
}

function makeValue(value: bigint, width = 32, signed = false, unknown = false): Value {
  return { value, unknown, width: Math.max(1, width), signed };
}

function toUnsigned(value: Value): bigint {
  if (!value.signed) return value.value;
  const mask = (1n << BigInt(value.width)) - 1n;
  return value.value & mask;
}

function truthy(value: Value): boolean {
  return !value.unknown && value.value !== 0n;
}

function extendWidth(value: Value, width: number): Value {
  return makeValue(value.value, Math.max(width, value.width), value.signed, value.unknown);
}

class Parser {
  private index = 0;
  constructor(private readonly tokens: Token[], private readonly lookup: SignalLookup) {}

  private peek(): Token { return this.tokens[this.index]; }
  private next(): Token { return this.tokens[this.index++]; }

  parse(): { ok: boolean; value: boolean } {
    if (this.peek().kind === 'end') throw new Error('条件表达式为空');
    const value = this.parseLogicalOr();
    if (this.peek().kind !== 'end') throw new Error(`多余的内容：${this.peek().text}`);
    return { ok: true, value: truthy(value) };
  }

  private parseLogicalOr(): Value {
    let left = this.parseLogicalAnd();
    while (this.peek().kind === 'op' && this.peek().text === '||') {
      this.next();
      const right = this.parseLogicalAnd();
      left = makeValue(truthy(left) || truthy(right) ? 1n : 0n, 1);
    }
    return left;
  }

  private parseLogicalAnd(): Value {
    let left = this.parseBitOr();
    while (this.peek().kind === 'op' && this.peek().text === '&&') {
      this.next();
      const right = this.parseBitOr();
      left = makeValue(truthy(left) && truthy(right) ? 1n : 0n, 1);
    }
    return left;
  }

  private parseBitOr(): Value {
    let left = this.parseBitXor();
    while (this.peek().kind === 'op' && this.peek().text === '|') {
      this.next();
      left = this.binaryBitwise(left, this.parseBitXor(), '|');
    }
    return left;
  }

  private parseBitXor(): Value {
    let left = this.parseBitAnd();
    while (this.peek().kind === 'op' && this.peek().text === '^') {
      this.next();
      left = this.binaryBitwise(left, this.parseBitAnd(), '^');
    }
    return left;
  }

  private parseBitAnd(): Value {
    let left = this.parseEquality();
    while (this.peek().kind === 'op' && this.peek().text === '&') {
      this.next();
      left = this.binaryBitwise(left, this.parseEquality(), '&');
    }
    return left;
  }

  private parseEquality(): Value {
    let left = this.parseRelational();
    while (this.peek().kind === 'op' && ['==', '!=', '===', '!=='].includes(this.peek().text)) {
      const op = this.next().text;
      left = this.compare(left, this.parseRelational(), op);
    }
    return left;
  }

  private parseRelational(): Value {
    let left = this.parseShift();
    while (this.peek().kind === 'op' && ['<', '<=', '>', '>='].includes(this.peek().text)) {
      const op = this.next().text;
      left = this.compare(left, this.parseShift(), op);
    }
    return left;
  }

  private parseShift(): Value {
    let left = this.parseAdditive();
    while (this.peek().kind === 'op' && (this.peek().text === '<<' || this.peek().text === '>>')) {
      const op = this.next().text;
      const right = this.parseAdditive();
      if (left.unknown || right.unknown) {
        left = makeValue(0n, left.width, left.signed, true);
        continue;
      }
      if (right.value < 0n) throw new Error('移位位数不能为负');
      if (right.value > 4096n) throw new Error('移位位数过大');
      const amount = Number(right.value);
      if (op === '<<') {
        const mask = (1n << BigInt(left.width)) - 1n;
        left = makeValue((left.value << BigInt(amount)) & mask, left.width, left.signed);
      } else {
        left = makeValue(left.value >> BigInt(amount), left.width, left.signed);
      }
    }
    return left;
  }

  private parseAdditive(): Value {
    let left = this.parseMultiplicative();
    while (this.peek().kind === 'op' && (this.peek().text === '+' || this.peek().text === '-')) {
      const op = this.next().text;
      left = this.binaryArithmetic(left, this.parseMultiplicative(), op);
    }
    return left;
  }

  private parseMultiplicative(): Value {
    let left = this.parseUnary();
    while (this.peek().kind === 'op' && ['*', '/', '%', '**'].includes(this.peek().text)) {
      const op = this.next().text;
      left = this.binaryArithmetic(left, this.parseUnary(), op);
    }
    return left;
  }

  private parseUnary(): Value {
    const token = this.peek();
    if (token.kind === 'op' && ['!', '~', '+', '-'].includes(token.text)) {
      this.next();
      const value = this.parseUnary();
      if (token.text === '!') return makeValue(truthy(value) ? 0n : 1n, 1);
      if (token.text === '+') return value;
      if (token.text === '~') {
        if (value.unknown) return makeValue(0n, value.width, value.signed, true);
        const mask = (1n << BigInt(value.width)) - 1n;
        return makeValue((~value.value) & mask, value.width, value.signed);
      }
      return makeValue(value.unknown ? 0n : -value.value, value.width, value.signed, value.unknown);
    }
    return this.parsePostfix();
  }

  private parsePostfix(): Value {
    let value = this.parsePrimary();
    while (this.peek().kind === '[') {
      this.next();
      const first = this.parseLogicalOr();
      let msb = first;
      let lsb = first;
      if (this.peek().kind === ':') {
        this.next();
        lsb = first;
        msb = this.parseLogicalOr();
      }
      if (this.next().kind !== ']') throw new Error('缺少右方括号');
      if (value.unknown || msb.unknown || lsb.unknown) {
        value = makeValue(0n, 1, false, true);
        continue;
      }
      if (msb.value < 0n || lsb.value < 0n) {
        value = makeValue(0n, 1, false, true);
        continue;
      }
      if (msb.value > 4096n || lsb.value > 4096n) throw new Error('位选索引过大');
      const high = Number(msb.value);
      const low = Number(lsb.value);
      const width = Math.abs(high - low) + 1;
      const shift = Math.min(high, low);
      const bits = toUnsigned(value);
      value = makeValue((bits >> BigInt(shift)) & ((1n << BigInt(width)) - 1n), width);
    }
    return value;
  }

  private parsePrimary(): Value {
    const token = this.next();
    if (token.kind === 'num') {
      return makeValue(token.value ?? 0n, token.width ?? 32, !!token.signed);
    }
    if (token.kind === 'id') {
      const signal = this.lookup(token.text);
      if (!signal) throw new Error(`未找到信号「${token.text}」`);
      if (!/^[01]+$/.test(signal.bits)) return makeValue(0n, signal.width, !!signal.signed, true);
      let numeric = BigInt(`0b${signal.bits}`);
      if (signal.signed && signal.width > 0 && signal.bits[0] === '1') {
        numeric -= 1n << BigInt(signal.width);
      }
      return makeValue(numeric, signal.width, !!signal.signed);
    }
    if (token.kind === '(') {
      const value = this.parseLogicalOr();
      if (this.next().kind !== ')') throw new Error('缺少右括号');
      return value;
    }
    if (token.kind === 'sys') {
      const name = token.text.toLowerCase();
      if (this.next().kind !== '(') throw new Error(`系统函数 ${token.text} 需要括号参数`);
      const arg = this.parseLogicalOr();
      if (this.next().kind !== ')') throw new Error(`系统函数 ${token.text} 缺少右括号`);
      switch (name) {
        case '$signed': {
          if (arg.unknown) return makeValue(0n, arg.width, true, true);
          const bits = toUnsigned(arg);
          const signed = arg.width > 0 && ((bits >> BigInt(arg.width - 1)) & 1n) === 1n;
          return makeValue(signed ? bits - (1n << BigInt(arg.width)) : bits, arg.width, true);
        }
        case '$unsigned':
          return makeValue(arg.unknown ? 0n : toUnsigned(arg), arg.width, false, arg.unknown);
        case '$clog2': {
          if (arg.unknown) return makeValue(0n, 32, false, true);
          if (arg.value <= 1n) return makeValue(0n, 32);
          let n = arg.value - 1n;
          let bits = 0;
          while (n > 0n) { n >>= 1n; bits += 1; }
          return makeValue(BigInt(bits), 32);
        }
        default:
          throw new Error(`不支持的系统函数「${token.text}」`);
      }
    }
    if (token.kind === 'end') throw new Error('表达式不完整');
    throw new Error(`需要信号、数字或表达式，遇到「${token.text}」`);
  }

  private binaryBitwise(left: Value, right: Value, op: '&' | '|' | '^'): Value {
    const width = Math.max(left.width, right.width);
    const signed = left.signed && right.signed;
    if (left.unknown || right.unknown) return makeValue(0n, width, signed, true);
    const a = left.value;
    const b = right.value;
    const value = op === '&' ? a & b : op === '|' ? a | b : a ^ b;
    return makeValue(value, width, signed);
  }

  private binaryArithmetic(left: Value, right: Value, op: string): Value {
    const width = Math.max(left.width, right.width);
    const signed = left.signed && right.signed;
    if (left.unknown || right.unknown) return makeValue(0n, width, signed, true);
    if (op === '+') return makeValue(left.value + right.value, width, signed);
    if (op === '-') return makeValue(left.value - right.value, width, signed);
    if (op === '*') return makeValue(left.value * right.value, width, signed);
    if (op === '/') {
      if (right.value === 0n) throw new Error('除数不能为 0');
      return makeValue(left.value / right.value, width, signed);
    }
    if (op === '%') {
      if (right.value === 0n) throw new Error('除数不能为 0');
      return makeValue(left.value % right.value, width, signed);
    }
    if (op === '**') {
      if (right.value < 0n) throw new Error('指数不能为负');
      if (right.value > 4096n) throw new Error('指数过大');
      return makeValue(left.value ** right.value, width, signed);
    }
    throw new Error(`不支持的运算符「${op}」`);
  }

  private compare(left: Value, right: Value, op: string): Value {
    if (left.unknown || right.unknown) {
      if (op === '!==' || op === '!=') return makeValue(1n, 1);
      return makeValue(0n, 1);
    }
    let a = left.value;
    let b = right.value;
    // When both operands are signed, compare as signed. Mixed signedness compares as unsigned.
    if (left.signed && right.signed) {
      // Values are already signed (or masked for unsigned), no extra conversion.
    } else if (left.signed || right.signed) {
      a = toUnsigned(left);
      b = toUnsigned(right);
    }
    let result = false;
    switch (op) {
      case '==': case '===': result = a === b; break;
      case '!=': case '!==': result = a !== b; break;
      case '<': result = a < b; break;
      case '<=': result = a <= b; break;
      case '>': result = a > b; break;
      case '>=': result = a >= b; break;
    }
    return makeValue(result ? 1n : 0n, 1);
  }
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
