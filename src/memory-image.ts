import { formatValue, parseValue, type Vector } from './design';
import type { Deposit } from './memory';
import { errorMessage, translate } from './i18n';

export type MemoryImageFormat = 'hex' | 'bin';

export interface MemoryImageParseOptions {
  width: number;
  format: MemoryImageFormat;
  /** Displayed address of offset 0 (native memory start_offset). */
  start?: number;
  /** Memory depth; when set, addresses are range checked while parsing. */
  size?: number;
  /** Allow x/z digits (enabled by default). */
  allowUnknown?: boolean;
}

export interface ParsedMemoryImage {
  /** Offset from memory.start -> word (LSB first, same as QIS vectors). */
  words: Map<number, Vector>;
  count: number;
  minOffset: number;
  maxOffset: number;
}

interface Token {
  token: string;
  line: number;
}

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let line = 1;
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (ch === '\n') { line += 1; i += 1; continue; }
    if (ch === '/' && text[i + 1] === '/') {
      while (i < text.length && text[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    if (/[\s,;]/.test(ch)) { i += 1; continue; }
    let j = i;
    while (j < text.length && !/[\s,;]/.test(text[j])
      && !(text[j] === '/' && (text[j + 1] === '/' || text[j + 1] === '*'))) j += 1;
    tokens.push({ token: text.slice(i, j), line });
    i = j;
  }
  return tokens;
}

export function formatMemoryAddress(address: number): string {
  return address >= 0 ? `0x${address.toString(16).toUpperCase()}` : String(address);
}

function addressRange(start: number, size: number): string {
  return `${formatMemoryAddress(start)} ~ ${formatMemoryAddress(start + Math.max(0, size - 1))}`;
}

/**
 * Parse a $readmemh/$readmemb-style textual memory image.
 * Supports whitespace/comma/semicolon separation, // and block comments,
 * @hex address directives (absolute displayed addresses), and x/z values.
 */
export function parseMemoryImage(text: string, options: MemoryImageParseOptions): ParsedMemoryImage {
  const width = Math.trunc(options.width);
  if (!Number.isFinite(width) || width < 1) throw Error('存储器位宽无效');
  const format: MemoryImageFormat = options.format === 'bin' ? 'bin' : 'hex';
  const radix = format === 'hex' ? 'hex' : 'bin';
  const start = Number.isFinite(options.start) ? Math.trunc(options.start!) : 0;
  const size = options.size !== undefined && Number.isFinite(options.size)
    ? Math.max(0, Math.trunc(options.size)) : undefined;
  const allowUnknown = options.allowUnknown !== false;
  const tokens = tokenize(text);
  if (!tokens.length) throw Error('存储器映像为空：没有可导入的存储字');

  const words = new Map<number, Vector>();
  let offset = 0;
  const label = format === 'hex' ? '十六进制' : '二进制';

  const checkRange = (line: number) => {
    if (size === undefined) return;
    if (offset < 0 || offset >= size) {
      const address = start + offset;
      throw Error(`第 ${line} 行：地址 ${formatMemoryAddress(address)} 超出存储器地址范围（${addressRange(start, size)}）`);
    }
  };

  for (const { token, line } of tokens) {
    if (token.startsWith('@')) {
      if (!/^@[0-9a-f]+$/i.test(token)) {
        throw Error(`第 ${line} 行：无效的地址标记 "${token}"（应使用 @十六进制地址）`);
      }
      const absolute = Number.parseInt(token.slice(1), 16);
      if (!Number.isSafeInteger(absolute)) throw Error(`第 ${line} 行：地址标记超出范围：${token}`);
      offset = absolute - start;
      checkRange(line);
      continue;
    }
    if (!allowUnknown && /[xz]/i.test(token)) {
      throw Error(`第 ${line} 行：当前格式不允许 X/Z 值 "${token}"`);
    }
    let value: Vector;
    try {
      value = parseValue(token, width, radix);
    } catch (error) {
      const detail = errorMessage(error);
      throw Error(`第 ${line} 行：无法解析${label}存储字 "${token}"（${typeof detail === 'string' ? detail : translate(detail)}）`);
    }
    checkRange(line);
    words.set(offset, value);
    offset += 1;
  }
  if (!words.size) throw Error('存储器映像为空：没有可导入的存储字');
  let minOffset = Infinity;
  let maxOffset = -Infinity;
  for (const index of words.keys()) {
    if (index < minOffset) minOffset = index;
    if (index > maxOffset) maxOffset = index;
  }
  return { words, count: words.size, minOffset, maxOffset };
}

/**
 * Serialize a complete memory image. `origin` is the displayed address of
 * words[0]; a non-zero positive origin emits a leading @address directive.
 */
export function serializeMemoryImage(words: Vector[], format: MemoryImageFormat, origin = 0): string {
  if (!words.length) return '';
  const radix = format === 'bin' ? 'bin' : 'hex';
  const lines: string[] = [];
  if (Number.isFinite(origin) && origin > 0) lines.push('@' + Math.trunc(origin).toString(16).toUpperCase());
  for (const word of words) {
    const text = formatValue(word, radix);
    if (radix === 'hex') {
      // Mixed X/Z within a nibble would lose its known bits in hex.
      let roundTrip = '';
      try { roundTrip = parseValue(text, word.length, 'hex').join(''); } catch { /* handled below */ }
      if (roundTrip !== word.join('')) {
        throw Error('含 X/Z 混合位的存储字无法用十六进制无损表示，请改用二进制（BIN）格式导出');
      }
    }
    lines.push(text);
  }
  return lines.join('\n') + '\n';
}

export interface MemoryImageTarget {
  id: string;
  width: number;
  start: number;
  rom: boolean;
  writable: boolean[];
}

/** Validate image words against a memory and convert them to deposit events. */
export function createMemoryImageDeposits(
  memory: MemoryImageTarget,
  words: Map<number, Vector>,
  time: number,
): Deposit[] {
  if (!Number.isSafeInteger(time) || time < 0) throw Error('写入时刻无效');
  if (!words.size) throw Error('存储器映像为空：没有可导入的存储字');
  if (memory.rom) throw Error('ROM 为只读存储器，无法导入存储器映像');
  const deposits: Deposit[] = [];
  for (const [offset, value] of words) {
    const address = formatMemoryAddress(memory.start + offset);
    if (!Number.isInteger(offset) || offset < 0 || offset >= memory.writable.length) {
      throw Error(`地址 ${address} 超出存储器范围`);
    }
    if (!memory.writable[offset]) {
      throw Error(`地址 ${address} 不可写（只读或由多个驱动组成）`);
    }
    if (value.length !== memory.width) {
      throw Error(`地址 ${address} 的存储字位宽为 ${value.length}，与存储器位宽 ${memory.width} 不一致`);
    }
    if (value.some(bit => !['0', '1', 'x', 'z'].includes(bit))) {
      throw Error(`地址 ${address} 的存储字包含无效位`);
    }
    deposits.push({ id: memory.id, index: offset, time, value: [...value] });
  }
  return deposits;
}
