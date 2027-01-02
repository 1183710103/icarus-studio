/*
 * Incremental VCD (Value Change Dump) parser and formatting helpers.
 * Pure TypeScript with no DOM/Node dependencies so it can be unit tested.
 *
 * Parsed data is kept in VCD tick units (not picoseconds); tick -> time
 * formatting uses the file's $timescale converted to picoseconds.
 */

export type Radix = 'bin' | 'hex' | 'oct' | 'dec' | 'sdec' | 'ascii';

export interface VcdVar {
  /** VCD identifier code (changes are shared by vars with the same id). */
  id: string;
  /** Base signal name without range suffix. */
  name: string;
  /** Range suffix such as "[7:0]" if present in the declaration. */
  range?: string;
  /** Hierarchical path without range suffix, e.g. "tb.dut.q". */
  path: string;
  /** Display path with range suffix if present. */
  displayPath: string;
  width: number;
  type: string;
}

export interface VcdChange {
  time: number;
  /** Binary string (0/1/x/z, MSB first) or raw text for real values. */
  value: string;
}

export interface VcdData {
  vars: VcdVar[];
  /** First var for each hierarchical base path. */
  varByPath: Map<string, VcdVar>;
  /** Value changes per VCD identifier code. */
  changes: Map<string, VcdChange[]>;
  /** Multiplier from VCD ticks to picoseconds. */
  timescalePs: number;
  timescaleText: string;
  maxTime: number;
  headerDone: boolean;
  realIds: Set<string>;
}

export function createVcdData(): VcdData {
  return {
    vars: [],
    varByPath: new Map(),
    changes: new Map(),
    timescalePs: 1,
    timescaleText: '1ps',
    maxTime: 0,
    headerDone: false,
    realIds: new Set(),
  };
}

const TIMESCALE_UNITS: Record<string, number> = {
  s: 1e12, ms: 1e9, us: 1e6, ns: 1e3, ps: 1, fs: 1e-3,
};

function parseTimescale(tokens: string[]): { ps: number; text: string } | undefined {
  const joined = tokens.join(' ').trim().replace(/\s+/g, ' ');
  const match = /^(\d+)\s*(s|ms|us|ns|ps|fs)$/i.exec(joined);
  if (!match) return undefined;
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  if (!(amount > 0) || !(unit in TIMESCALE_UNITS)) return undefined;
  return { ps: amount * TIMESCALE_UNITS[unit], text: `${amount}${unit}` };
}

export class VcdParser {
  data: VcdData = createVcdData();
  private buffer = '';
  private scopes: string[] = [];
  private currentTime = 0;
  private skipBlock = false;
  private timescaleTokens: string[] = [];
  private readingTimescale = false;
  private idWidths = new Map<string, number>();

  /** Trailing unterminated line currently buffered (for worker fallback hand-off). */
  get pendingText(): string {
    return this.buffer;
  }

  /** Latest VCD timestamp seen in tick units. */
  get currentTimeTicks(): number {
    return this.currentTime;
  }

  /**
   * Continue parsing from an already parsed snapshot after the header has
   * completed. Used when falling back from the worker to synchronous parsing
   * without reparsing the whole stream.
   */
  adopt(data: VcdData, currentTime: number, carry: string): void {
    this.data = data;
    this.currentTime = Number.isFinite(currentTime) ? currentTime : 0;
    this.buffer = carry;
    this.scopes = [];
    this.skipBlock = false;
    this.readingTimescale = false;
    this.timescaleTokens = [];
    this.idWidths.clear();
    for (const v of data.vars) {
      const known = this.idWidths.get(v.id) ?? 0;
      if (v.width > known) this.idWidths.set(v.id, v.width);
    }
  }

  append(chunk: string): void {
    if (!chunk) return;
    this.buffer += chunk;
    for (;;) {
      const nl = this.buffer.indexOf('\n');
      if (nl < 0) break;
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      this.processLine(line);
    }
  }

  /** Flush a trailing line without newline (e.g. at end of file). */
  finish(): void {
    if (this.buffer.length) {
      this.processLine(this.buffer);
      this.buffer = '';
    }
  }

  private addVar(type: string, widthText: string, id: string, rest: string[]): void {
    const width = Math.max(1, Number(widthText) || 1);
    let name = '';
    let range: string | undefined;
    if (rest.length > 1 && /^\[.*\]$/.test(rest[rest.length - 1])) {
      name = rest.slice(0, -1).join(' ');
      range = rest[rest.length - 1];
    } else {
      name = rest.join(' ');
      const bracket = name.indexOf('[');
      if (bracket > 0) {
        range = name.slice(bracket);
        name = name.slice(0, bracket);
      }
    }
    if (!name) return;
    const prefix = this.scopes.length ? this.scopes.join('.') + '.' : '';
    const path = prefix + name;
    const v: VcdVar = {
      id,
      name,
      range,
      path,
      displayPath: path + (range ?? ''),
      width,
      type,
    };
    this.data.vars.push(v);
    if (!this.data.varByPath.has(path)) this.data.varByPath.set(path, v);
    const known = this.idWidths.get(id) ?? 0;
    if (width > known) this.idWidths.set(id, width);
    if (type === 'real' || type === 'realtime') this.data.realIds.add(id);
    if (!this.data.changes.has(id)) this.data.changes.set(id, []);
  }

  private processLine(rawLine: string): void {
    const line = rawLine.replace(/\r$/, '').trim();
    if (!line) return;

    if (this.skipBlock) {
      if (line === '$end' || /\s\$end$/.test(line)) this.skipBlock = false;
      return;
    }
    if (this.readingTimescale) {
      const tokens = line.split(/\s+/);
      for (const token of tokens) {
        if (token === '$end') {
          this.readingTimescale = false;
          const parsed = parseTimescale(this.timescaleTokens);
          if (parsed && !this.data.headerDone) {
            this.data.timescalePs = parsed.ps;
            this.data.timescaleText = parsed.text;
          }
          this.timescaleTokens = [];
        } else {
          this.timescaleTokens.push(token);
        }
      }
      return;
    }

    if (line.startsWith('$')) {
      const tokens = line.split(/\s+/);
      const keyword = tokens[0];
      switch (keyword) {
        case '$comment':
        case '$date':
        case '$version': {
          const endsHere = tokens.length > 1 && tokens[tokens.length - 1] === '$end';
          if (!endsHere) this.skipBlock = true;
          return;
        }
        case '$timescale': {
          const rest = tokens.slice(1);
          if (rest.length && rest[rest.length - 1] === '$end') {
            const parsed = parseTimescale(rest.slice(0, -1));
            if (parsed) {
              this.data.timescalePs = parsed.ps;
              this.data.timescaleText = parsed.text;
            }
          } else {
            this.timescaleTokens = rest.slice();
            this.readingTimescale = true;
          }
          return;
        }
        case '$scope': {
          if (tokens.length >= 3) {
            const end = tokens[tokens.length - 1] === '$end' ? -1 : undefined;
            const nameTokens = end ? tokens.slice(2, end) : tokens.slice(2);
            this.scopes.push(nameTokens.join(' '));
          }
          return;
        }
        case '$upscope':
          this.scopes.pop();
          return;
        case '$var': {
          if (!this.data.headerDone && tokens.length >= 5) {
            const type = tokens[1];
            const widthText = tokens[2];
            const id = tokens[3];
            const rest = tokens.slice(4);
            if (rest[rest.length - 1] === '$end') rest.pop();
            this.addVar(type, widthText, id, rest);
          }
          return;
        }
        case '$enddefinitions':
          this.data.headerDone = true;
          this.scopes = [];
          return;
        case '$dumpvars':
        case '$dumpall':
        case '$dumpon':
        case '$dumpoff':
        case '$end':
          return;
        default:
          // Unknown $directive: skip until $end (may be on this line).
          if (tokens[tokens.length - 1] !== '$end') this.skipBlock = true;
          return;
      }
    }

    if (!this.data.headerDone) return;

    if (line.startsWith('#')) {
      const time = Number(line.slice(1));
      if (Number.isFinite(time) && time >= 0) {
        this.currentTime = time;
        if (time > this.data.maxTime) this.data.maxTime = time;
      }
      return;
    }

    const first = line[0];
    if (first === 'b' || first === 'B') {
      const tokens = line.split(/\s+/);
      if (tokens.length < 2) return;
      const rawBits = tokens[0].slice(1).toLowerCase();
      const id = tokens[1];
      if (!rawBits || !/^[01xz]+$/.test(rawBits)) return;
      const width = this.idWidths.get(id) ?? rawBits.length;
      let bits = rawBits;
      if (bits.length < width) {
        const pad = bits[0] === 'x' ? 'x' : bits[0] === 'z' ? 'z' : '0';
        bits = pad.repeat(width - bits.length) + bits;
      } else if (bits.length > width) {
        bits = bits.slice(bits.length - width);
      }
      this.recordChange(id, bits);
      return;
    }
    if (first === 'r' || first === 'R') {
      const tokens = line.split(/\s+/);
      if (tokens.length < 2) return;
      this.data.realIds.add(tokens[1]);
      this.recordChange(tokens[1], tokens[0].slice(1));
      return;
    }
    if (first === '0' || first === '1' || first === 'x' || first === 'X' || first === 'z' || first === 'Z') {
      const value = first.toLowerCase();
      const id = line.slice(1).trim();
      if (!id) return;
      this.recordChange(id, value);
    }
  }

  private recordChange(id: string, value: string): void {
    let changes = this.data.changes.get(id);
    if (!changes) {
      changes = [];
      this.data.changes.set(id, changes);
    }
    const last = changes[changes.length - 1];
    if (last && last.time === this.currentTime) last.value = value;
    else changes.push({ time: this.currentTime, value });
  }
}

/** Normalize a value to the given bit width (MSB first). */
export function normalizeBits(bits: string, width: number): string {
  if (bits.length === width) return bits;
  if (bits.length > width) return bits.slice(bits.length - width);
  const pad = bits[0] === 'x' ? 'x' : bits[0] === 'z' ? 'z' : '0';
  return pad.repeat(width - bits.length) + bits;
}

export function unknownBits(width: number): string {
  return 'x'.repeat(Math.max(1, width));
}

/** Value at a VCD tick, or x-filled value if the signal has no changes yet. */
export function valueAtTime(data: VcdData, v: VcdVar, time: number): string {
  const changes = data.changes.get(v.id);
  if (!changes || !changes.length) return unknownBits(v.width);
  let low = 0;
  let high = changes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (changes[mid].time <= time) low = mid + 1;
    else high = mid;
  }
  if (low === 0) return unknownBits(v.width);
  const raw = changes[low - 1].value;
  if (data.realIds.has(v.id) || !/^[01xz]+$/.test(raw)) return raw;
  return normalizeBits(raw, v.width);
}

/** First change index with time > t. */
export function firstChangeAfter(changes: VcdChange[], t: number): number {
  let low = 0;
  let high = changes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (changes[mid].time <= t) low = mid + 1;
    else high = mid;
  }
  return low;
}

function hexDigit(bits: string): string {
  let hasX = false;
  let hasZ = false;
  let value = 0;
  for (const ch of bits) {
    value = (value << 1) | (ch === '1' ? 1 : 0);
    if (ch === 'x') hasX = true;
    else if (ch === 'z') hasZ = true;
  }
  if (!hasX && !hasZ) return value.toString(16).toUpperCase();
  if (hasX && !hasZ && [...bits].every(ch => ch === 'x' || ch === '0')) return 'x';
  if (hasZ && !hasX && [...bits].every(ch => ch === 'z' || ch === '0')) return 'z';
  return hasX ? 'X' : 'Z';
}

function octDigit(bits: string): string {
  let hasX = false;
  let hasZ = false;
  let value = 0;
  for (const ch of bits) {
    value = (value << 1) | (ch === '1' ? 1 : 0);
    if (ch === 'x') hasX = true;
    else if (ch === 'z') hasZ = true;
  }
  if (!hasX && !hasZ) return value.toString(8);
  if (hasX && !hasZ && [...bits].every(ch => ch === 'x' || ch === '0')) return 'x';
  if (hasZ && !hasX && [...bits].every(ch => ch === 'z' || ch === '0')) return 'z';
  return hasX ? 'X' : 'Z';
}

function unknownSummary(norm: string): string {
  if (/^x+$/.test(norm)) return 'x';
  if (/^z+$/.test(norm)) return 'z';
  return 'X';
}

/** Decode binary bits as bytes; printable ASCII stays as-is, others use \xHH / \\ escapes. */
function asciiText(norm: string): string {
  if (/[xz]/.test(norm)) return unknownSummary(norm);
  const padded = norm.padStart(Math.ceil(norm.length / 8) * 8, '0');
  let out = '';
  for (let i = 0; i < padded.length; i += 8) {
    const byte = Number.parseInt(padded.slice(i, i + 8), 2);
    if (byte >= 0x20 && byte <= 0x7e) {
      out += byte === 0x5c ? '\\\\' : String.fromCharCode(byte);
    } else {
      out += `\\x${byte.toString(16).toUpperCase().padStart(2, '0')}`;
    }
  }
  return out;
}

export function formatValue(bits: string, width: number, radix: Radix): string {
  if (bits === '' || bits == null) return '—';
  if (!/^[01xzXZ]+$/.test(bits)) return bits;
  const lower = bits.toLowerCase();
  const norm = normalizeBits(lower, Math.max(1, width));
  if (radix === 'bin') return norm;
  if (radix === 'dec') {
    if (/[xz]/.test(norm)) return unknownSummary(norm);
    return BigInt('0b' + norm).toString(10);
  }
  if (radix === 'sdec') {
    if (/[xz]/.test(norm)) return unknownSummary(norm);
    let value = BigInt('0b' + norm);
    if (value & (1n << BigInt(norm.length - 1))) value -= 1n << BigInt(norm.length);
    return value.toString(10);
  }
  if (radix === 'ascii') return asciiText(norm);
  const groupSize = radix === 'hex' ? 4 : 3;
  const padded = norm.padStart(Math.ceil(norm.length / groupSize) * groupSize, '0');
  let out = '';
  for (let i = 0; i < padded.length; i += groupSize) {
    const group = padded.slice(i, i + groupSize);
    out += radix === 'hex' ? hexDigit(group) : octDigit(group);
  }
  if (!/[xz]/i.test(out)) out = out.replace(/^0+(?=.)/, '');
  return out;
}

/** Format picoseconds with a suitable unit. */
export function formatTimePs(ps: number): string {
  const abs = Math.abs(ps);
  if (abs === 0) return '0';
  if (abs >= 1e9) return trimNumber(ps / 1e9) + ' ms';
  if (abs >= 1e6) return trimNumber(ps / 1e6) + ' µs';
  if (abs >= 1e3) return trimNumber(ps / 1e3) + ' ns';
  return trimNumber(ps) + ' ps';
}

export function formatTicks(ticks: number, timescalePs: number): string {
  return formatTimePs(ticks * timescalePs);
}

function trimNumber(value: number): string {
  if (!Number.isFinite(value)) return '0';
  const rounded = Math.round(value * 1e6) / 1e6;
  return String(rounded);
}
