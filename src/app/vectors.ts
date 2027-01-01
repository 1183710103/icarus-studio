/*
 * Standard vector parsing, port binding, testbench generation and comparison
 * for cryptographic / arithmetic regression vectors.
 *
 * Pure TypeScript (no Node or DOM imports) so it can be shared by the main
 * process and unit tests.
 */
import type { PortInfo, VectorOutputResult } from './protocol';
import { formatNs, isClockPort, resetPolarity, roundTime } from './stimulus';

export type VectorRadix = 'hex' | 'bin';
export type ResetPolarity = 'auto' | 'high' | 'low';

export interface ParsedVector {
  name: string;
  section?: string;
  fields: Record<string, string>;
  /** Optional masks from JSON ({ "ciphertext": "ffff" } or { port: ... }). */
  masks?: Record<string, string>;
}

export interface ParsedVectorFile {
  format: 'json' | 'csv' | 'rsp';
  title?: string;
  fields: string[];
  vectors: ParsedVector[];
  /** port -> vector field mapping from JSON. */
  portsMap?: Record<string, string>;
  /** port -> constant value from JSON. */
  consts?: Record<string, string>;
}

export interface VectorPrepareOptions {
  top: string;
  radix?: VectorRadix;
  mappingText?: string;
  clockPort?: string;
  resetPort?: string;
  resetPolarity?: ResetPolarity;
  clockPeriod?: number;
  resetCycles?: number;
  latencyCycles?: number;
  settleNs?: number;
}

export interface ResolvedVectorOptions {
  top: string;
  radix: VectorRadix;
  clockPeriod: number;
  resetCycles: number;
  latencyCycles: number;
  settleNs: number;
}

export interface PreparedInputPort {
  port: PortInfo;
  field: string;
  values: string[];
}

export interface PreparedOutputPort {
  port: PortInfo;
  field: string;
  expected: string[];
  masks: string[];
}

export interface PreparedVectorMeta {
  index: number;
  name: string;
  section?: string;
  inputs: Record<string, string>;
  expected: Record<string, string>;
  masks: Record<string, string>;
}

export interface PreparedVectorPlan {
  top: string;
  ports: PortInfo[];
  options: ResolvedVectorOptions;
  clockPort?: PortInfo;
  resetPort?: PortInfo;
  resetActiveLow: boolean;
  inputs: PreparedInputPort[];
  outputs: PreparedOutputPort[];
  constants: { port: PortInfo; bits: string }[];
  vectors: PreparedVectorMeta[];
  unmappedOutputs: string[];
  warnings: string[];
}

function fieldsUnion(vectors: ParsedVector[]): string[] {
  const seen = new Map<string, string>();
  for (const vector of vectors) {
    for (const key of Object.keys(vector.fields)) {
      const lower = key.toLowerCase();
      if (!seen.has(lower)) seen.set(lower, key);
    }
    if (vector.masks) {
      for (const key of Object.keys(vector.masks)) {
        const name = `${key}_mask`;
        if (!seen.has(name.toLowerCase())) seen.set(name.toLowerCase(), name);
      }
    }
  }
  return [...seen.values()];
}

function cleanScalar(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  if (typeof value === 'boolean') return value ? '1' : '0';
  return '';
}

function flattenVectorObject(input: Record<string, unknown>, index: number): ParsedVector {
  const fields: Record<string, string> = {};
  let masks: Record<string, string> | undefined;
  const nameRaw = cleanScalar(input.name ?? input.NAME ?? input.count ?? input.COUNT ?? input.id);
  const section = cleanScalar(input.section ?? input.SECTION) || undefined;
  for (const [key, raw] of Object.entries(input)) {
    const lower = key.toLowerCase();
    if (['name', 'id', 'count', 'mask', 'in', 'out', 'expected', 'inputs', 'outputs', 'section'].includes(lower)) continue;
    const value = cleanScalar(raw);
    if (value !== '') fields[key] = value;
  }
  for (const containerKey of ['in', 'inputs', 'out', 'outputs', 'expected']) {
    const container = input[containerKey];
    if (container && typeof container === 'object' && !Array.isArray(container)) {
      for (const [key, raw] of Object.entries(container as Record<string, unknown>)) {
        const value = cleanScalar(raw);
        if (value !== '') fields[key] = value;
      }
    }
  }
  if (input.mask && typeof input.mask === 'object' && !Array.isArray(input.mask)) {
    masks = {};
    for (const [key, raw] of Object.entries(input.mask as Record<string, unknown>)) {
      const value = cleanScalar(raw);
      if (value !== '') masks[key] = value;
    }
  }
  return {
    name: nameRaw || `#${index}`,
    section,
    fields,
    masks,
  };
}

function parseJsonVectors(text: string): ParsedVectorFile {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (error) {
    throw new Error(`JSON 向量文件解析失败：${(error as Error).message}`);
  }
  const root = (data && typeof data === 'object' && !Array.isArray(data)) ? data as Record<string, unknown> : null;
  const rawVectors: unknown[] = Array.isArray(data) ? data : Array.isArray(root?.vectors) ? root!.vectors as unknown[] : [];
  if (!rawVectors.length) throw new Error('JSON 向量文件中没有 vectors 数组或数组为空');
  const vectors: ParsedVector[] = [];
  rawVectors.forEach((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      throw new Error(`第 ${index + 1} 条向量不是对象`);
    }
    vectors.push(flattenVectorObject(item as Record<string, unknown>, index));
  });
  const portsMap: Record<string, string> = {};
  const consts: Record<string, string> = {};
  const rootPorts = root?.ports ?? root?.mapping;
  if (rootPorts && typeof rootPorts === 'object' && !Array.isArray(rootPorts)) {
    const portsObj = rootPorts as Record<string, unknown>;
    for (const [key, raw] of Object.entries(portsObj)) {
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        for (const [port, field] of Object.entries(raw as Record<string, unknown>)) {
          const value = cleanScalar(field);
          if (value) portsMap[port] = value;
        }
      } else {
        const value = cleanScalar(raw);
        if (value) portsMap[key] = value;
      }
    }
  }
  if (root?.consts && typeof root.consts === 'object' && !Array.isArray(root.consts)) {
    for (const [key, raw] of Object.entries(root.consts as Record<string, unknown>)) {
      const value = cleanScalar(raw);
      if (value) consts[key] = value;
    }
  }
  return {
    format: 'json',
    title: cleanScalar(root?.name ?? root?.title) || undefined,
    fields: fieldsUnion(vectors),
    vectors,
    portsMap: Object.keys(portsMap).length ? portsMap : undefined,
    consts: Object.keys(consts).length ? consts : undefined,
  };
}

function parseDelimitedLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"') {
        if (line[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
      } else cell += ch;
    } else if (ch === '"') {
      quoted = true;
    } else if (ch === delimiter) {
      cells.push(cell.trim());
      cell = '';
    } else {
      cell += ch;
    }
  }
  cells.push(cell.trim());
  return cells;
}

function parseCsvVectors(text: string): ParsedVectorFile {
  const rawLines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const lines = rawLines.map(line => line.trim()).filter(line => line && !line.startsWith('#'));
  if (lines.length < 2) throw new Error('CSV/TSV 向量文件至少需要表头和一行数据');
  const headerLine = lines[0];
  const candidates = [',', '\t', ';'];
  let delimiter = ',';
  let bestCount = -1;
  for (const candidate of candidates) {
    const count = headerLine.split(candidate).length;
    if (count > bestCount) { bestCount = count; delimiter = candidate; }
  }
  const headers = parseDelimitedLine(headerLine, delimiter);
  if (!headers.length || headers.some(h => !h)) throw new Error('CSV/TSV 表头有空列名');
  const lowerHeaders = headers.map(h => h.toLowerCase());
  const vectors: ParsedVector[] = [];
  for (let lineIndex = 1; lineIndex < lines.length; lineIndex += 1) {
    const cells = parseDelimitedLine(lines[lineIndex], delimiter);
    if (cells.every(cell => cell === '')) continue;
    const fields: Record<string, string> = {};
    let name = '';
    for (let i = 0; i < headers.length; i += 1) {
      const key = headers[i];
      const value = (cells[i] ?? '').trim();
      const lower = lowerHeaders[i];
      if (lower === 'name' || lower === 'id') { name = value; continue; }
      if (lower === 'count') { if (!name) name = value; }
      fields[key] = value;
    }
    vectors.push({ name: name || `#${vectors.length}`, fields });
  }
  if (!vectors.length) throw new Error('CSV/TSV 文件中没有数据行');
  return { format: 'csv', fields: fieldsUnion(vectors), vectors };
}

function parseRspVectors(text: string): ParsedVectorFile {
  const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/);
  const vectors: ParsedVector[] = [];
  const carry: Record<string, string> = {};
  const canonical: Record<string, string> = {};
  let current: Record<string, string> = {};
  let currentSection: string | undefined;
  let section: string | undefined;
  const flush = () => {
    if (!Object.keys(current).length) return;
    const merged: Record<string, string> = { ...carry };
    for (const [key, value] of Object.entries(current)) {
      merged[key] = value;
      if (key.toLowerCase() !== 'count') carry[key] = value;
    }
    const lowerMap = new Map(Object.entries(merged).map(([k, v]) => [k.toLowerCase(), { k, v }]));
    const countEntry = lowerMap.get('count') ?? lowerMap.get('name');
    const baseName = countEntry?.v || `#${vectors.length}`;
    const name = currentSection ? `${currentSection}/${baseName}` : baseName;
    const fields: Record<string, string> = {};
    for (const [lower, { k, v }] of lowerMap.entries()) {
      if (lower === 'name' || lower === 'count') continue;
      fields[k] = v;
    }
    vectors.push({ name, section: currentSection, fields });
    current = {};
  };
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) { flush(); continue; }
    if (line.startsWith('#') || line.startsWith('//')) continue;
    const sectionMatch = /^\[([^\]]+)\]$/.exec(line);
    if (sectionMatch) {
      flush();
      section = sectionMatch[1].trim();
      currentSection = section;
      // Reset carry across sections so fields do not bleed from encrypt to decrypt.
      for (const key of Object.keys(carry)) delete carry[key];
      continue;
    }
    if (/^\[[^\]]+\]$/.test(line)) continue;
    const eq = line.indexOf('=');
    if (eq < 0) continue;
    const rawKey = line.slice(0, eq).trim();
    const rawValue = line.slice(eq + 1).trim();
    if (!rawKey) continue;
    const lower = rawKey.toLowerCase();
    const key = canonical[lower] ?? (canonical[lower] = rawKey);
    // Some NIST files use a header such as "# Config" or values spanning lines; ignore empty values.
    if (rawValue === '') continue;
    // Tolerate files that omit the blank line between vector blocks.
    if (lower === 'count' && Object.keys(current).some(k => k.toLowerCase() === 'count')) flush();
    current[key] = rawValue;
  }
  flush();
  if (!vectors.length) throw new Error('RSP 文件中没有找到 “字段 = 值” 形式的向量块');
  return { format: 'rsp', fields: fieldsUnion(vectors), vectors };
}

/** Parse CSV/TSV, JSON or NIST .rsp vector files. */
export function parseVectorFile(text: string, fileName = ''): ParsedVectorFile {
  if (!text.trim()) throw new Error('向量文件为空');
  const trimmed = text.trimStart();
  const ext = fileName.toLowerCase().split('.').pop() ?? '';
  if (ext === 'json' || trimmed.startsWith('{') || /^\[\s*[{\]\"\d-]/.test(trimmed)) return parseJsonVectors(text);
  if (ext === 'rsp') return parseRspVectors(text);
  // A line containing '=' before any delimiter is treated as RSP-like data.
  const firstLines = trimmed.split(/\r?\n/).map(l => l.trim()).filter(l => l && !l.startsWith('#') && !l.startsWith('//'));
  const first = firstLines[0] ?? '';
  if (/^\[[^\]]+\]\s*$/m.test(trimmed) || (first.includes('=') && !first.includes(','))) {
    return parseRspVectors(text);
  }
  return parseCsvVectors(text);
}

function parseMapping(text: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!text) return out;
  for (const piece of text.split(/[,\n;]+/)) {
    const part = piece.trim();
    if (!part) continue;
    const eq = part.indexOf('=');
    if (eq <= 0) continue;
    const port = part.slice(0, eq).trim();
    const field = part.slice(eq + 1).trim();
    if (port && field) out[port.toLowerCase()] = field;
  }
  return out;
}

const PORT_FIELD_ALIASES: Record<string, string[]> = {
  plaintext: ['pt', 'plaintext', 'text', 'msg', 'message', 'data', 'din'],
  pt: ['pt', 'plaintext'],
  ciphertext: ['ct', 'ciphertext', 'cipher', 'crypto', 'dout'],
  ct: ['ct', 'ciphertext'],
  key: ['key'],
  iv: ['iv', 'nonce'],
  nonce: ['nonce', 'iv'],
  aad: ['aad', 'ad', 'header'],
  tag: ['tag', 'mac'],
  mac: ['mac', 'tag'],
  digest: ['digest', 'md', 'hash', 'out'],
  md: ['md', 'digest', 'hash'],
  hash: ['hash', 'digest', 'md'],
  message: ['message', 'msg', 'pt', 'plaintext'],
  msg: ['msg', 'message', 'pt', 'plaintext'],
  len: ['len', 'length'],
  length: ['length', 'len'],
};

function resolveField(
  portName: string,
  explicit: Record<string, string>,
  fieldByLower: Map<string, string>,
): { field?: string; error?: string } {
  const lowerPort = portName.toLowerCase();
  const mapped = explicit[lowerPort];
  if (mapped) {
    const canonical = fieldByLower.get(mapped.toLowerCase());
    if (!canonical) return { error: `端口「${portName}」映射的字段「${mapped}」不在向量文件中` };
    return { field: canonical };
  }
  if (fieldByLower.has(lowerPort)) return { field: fieldByLower.get(lowerPort) };
  for (const alias of PORT_FIELD_ALIASES[lowerPort] ?? []) {
    if (fieldByLower.has(alias)) return { field: fieldByLower.get(alias) };
  }
  return {};
}

function hexToBits(hex: string): string {
  let out = '';
  for (const ch of hex.toLowerCase()) {
    if (ch === 'x') { out += 'xxxx'; continue; }
    if (ch === 'z') { out += 'zzzz'; continue; }
    const nibble = Number.parseInt(ch, 16);
    out += nibble.toString(2).padStart(4, '0');
  }
  return out;
}

/** Parse a vector value into an exact-width MSB-first bit string. */
export function parseVectorBits(rawInput: string, width: number, radix: VectorRadix, role: 'input' | 'expected' = 'input'): string {
  if (!Number.isInteger(width) || width <= 0) throw new Error(`位宽无效：${width}`);
  let raw = rawInput.trim().replace(/[\s_:]+/g, '');
  if (!raw) throw new Error('值为空');
  let mode = radix;
  if (/^0x/i.test(raw)) { mode = 'hex'; raw = raw.slice(2); }
  else if (/^0b/i.test(raw)) { mode = 'bin'; raw = raw.slice(2); }
  if (role === 'expected') raw = raw.replace(/\?/g, 'x');
  if (!raw) throw new Error('值为空');
  let bits: string;
  if (mode === 'bin') {
    if (!/^[01xz]+$/i.test(raw)) throw new Error(`二进制值包含非法字符：${rawInput.trim()}`);
    bits = raw.toLowerCase();
  } else {
    if (!/^[0-9a-f]+$/i.test(raw)) throw new Error(`十六进制值包含非法字符：${rawInput.trim()}（含 x/z 时请使用二进制，或使用掩码忽略该位）`);
    bits = hexToBits(raw);
  }
  if (bits.length < width) return '0'.repeat(width - bits.length) + bits;
  if (bits.length > width) {
    const extra = bits.slice(0, bits.length - width);
    if (/^0+$/.test(extra)) return bits.slice(bits.length - width);
    throw new Error(`值超出位宽 ${width}：${rawInput.trim()}`);
  }
  return bits;
}

function parseMaskBits(raw: string, width: number, radix: VectorRadix): string {
  const bits = parseVectorBits(raw, width, radix, 'expected');
  return [...bits].map(ch => (ch === '1' ? '1' : '0')).join('');
}

export function resolveVectorPlan(
  parsed: ParsedVectorFile,
  ports: PortInfo[],
  options: VectorPrepareOptions,
): { plan?: PreparedVectorPlan; errors: string[] } {
  const errors: string[] = [];
  const warnings: string[] = [];
  const top = options.top.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(top)) errors.push(`顶层模块名无效：${top || '（空）'}`);
  if (!ports.length) errors.push(`模块「${top}」没有端口`);
  if (!parsed.vectors.length) errors.push('向量文件中没有有效向量');
  const radix: VectorRadix = options.radix === 'bin' ? 'bin' : 'hex';
  const fieldByLower = new Map<string, string>();
  for (const field of parsed.fields) fieldByLower.set(field.toLowerCase(), field);

  const explicit: Record<string, string> = {};
  if (parsed.portsMap) for (const [port, field] of Object.entries(parsed.portsMap)) explicit[port.toLowerCase()] = field;
  Object.assign(explicit, parseMapping(options.mappingText));

  const inputPorts = ports.filter(p => p.direction === 'input');
  const outputPorts = ports.filter(p => p.direction === 'output');
  for (const port of ports) {
    if (port.direction === 'inout') errors.push(`暂不支持双向端口「${port.name}」`);
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(port.name)) errors.push(`端口名「${port.name}」包含不支持的字符`);
  }

  const clockSetting = (options.clockPort ?? '').trim();
  const resetSetting = (options.resetPort ?? '').trim();
  let clockPort: PortInfo | undefined;
  if (clockSetting && !/^(auto)$/i.test(clockSetting)) {
    if (!/^(none|-|off)$/i.test(clockSetting)) {
      clockPort = inputPorts.find(p => p.name === clockSetting);
      if (!clockPort) errors.push(`时钟端口「${clockSetting}」不存在或不是输入端口`);
      else if (clockPort.width !== 1) errors.push(`时钟端口「${clockPort.name}」必须为 1 位`);
    }
  } else {
    clockPort = inputPorts.find(p => isClockPort(p.name, p.width));
  }
  let resetPort: PortInfo | undefined;
  if (resetSetting && !/^(auto)$/i.test(resetSetting)) {
    if (!/^(none|-|off)$/i.test(resetSetting)) {
      resetPort = inputPorts.find(p => p.name === resetSetting);
      if (!resetPort) errors.push(`复位端口「${resetSetting}」不存在或不是输入端口`);
      else if (resetPort.width !== 1) errors.push(`复位端口「${resetPort.name}」必须为 1 位`);
    }
  } else {
    resetPort = inputPorts.find(p => p !== clockPort && resetPolarity(p.name, p.width) !== undefined);
  }
  if (clockPort && resetPort && resetPort === clockPort) {
    errors.push('时钟端口和复位端口不能相同');
  }
  let resetActiveLow = false;
  if (resetPort) {
    const auto = resetPolarity(resetPort.name, resetPort.width);
    const setting = options.resetPolarity ?? 'auto';
    if (setting === 'low') resetActiveLow = true;
    else if (setting === 'high') resetActiveLow = false;
    else resetActiveLow = auto === 'low';
  }
  const rawClockPeriod = options.clockPeriod ?? 10;
  const rawSettle = options.settleNs ?? 1;
  const rawResetCycles = options.resetCycles ?? 2;
  const rawLatency = options.latencyCycles ?? 1;
  if (!Number.isFinite(rawClockPeriod) || roundTime(rawClockPeriod) < 0.002) errors.push('时钟周期必须不小于 0.002 ns');
  if (!Number.isFinite(rawSettle) || roundTime(rawSettle) < 0.001) errors.push('每向量等待时间必须不小于 0.001 ns');
  if (!Number.isInteger(rawResetCycles) || rawResetCycles < 0 || rawResetCycles > 100000) errors.push('复位周期必须是非负整数');
  if (!Number.isInteger(rawLatency) || rawLatency < 0 || rawLatency > 1000000) errors.push('每向量等待周期必须是非负整数');
  const resolvedOptions: ResolvedVectorOptions = {
    top,
    radix,
    clockPeriod: roundTime(Number.isFinite(rawClockPeriod) ? rawClockPeriod : 10),
    resetCycles: Number.isInteger(rawResetCycles) ? rawResetCycles : 2,
    latencyCycles: Number.isInteger(rawLatency) ? rawLatency : 1,
    settleNs: roundTime(Number.isFinite(rawSettle) ? rawSettle : 1),
  };

  interface InputBinding { port: PortInfo; field: string; values: string[] }
  interface OutputBinding { port: PortInfo; field: string; expected: string[]; masks: string[] }
  const inputBindings: InputBinding[] = [];
  const outputBindings: OutputBinding[] = [];
  const constants: { port: PortInfo; bits: string }[] = [];
  const constsByLower = new Map<string, string>();
  if (parsed.consts) for (const [port, value] of Object.entries(parsed.consts)) constsByLower.set(port.toLowerCase(), value);

  for (const port of inputPorts) {
    if (port === clockPort || port === resetPort) continue;
    const found = resolveField(port.name, explicit, fieldByLower);
    if (found.error) { errors.push(found.error); continue; }
    if (!found.field) {
      const constValue = constsByLower.get(port.name.toLowerCase());
      if (constValue !== undefined) {
        try {
          constants.push({ port, bits: parseVectorBits(constValue, port.width, radix, 'input') });
        } catch (error) {
          errors.push(`常量输入端口「${port.name}」的值无效：${(error as Error).message}`);
        }
        continue;
      }
      errors.push(`缺少输入端口「${port.name}」对应的向量字段（可用字段：${parsed.fields.join(', ') || '无'}）；可通过端口映射指定，或在 JSON 中提供 consts`);
      continue;
    }
    inputBindings.push({ port, field: found.field, values: [] });
  }
  for (const port of outputPorts) {
    const found = resolveField(port.name, explicit, fieldByLower);
    if (found.error) { errors.push(found.error); continue; }
    if (!found.field) continue;
    outputBindings.push({ port, field: found.field, expected: [], masks: [] });
  }
  const mappedOutputNames = new Set(outputBindings.map(b => b.port.name));
  const unmappedOutputs = outputPorts.filter(p => !mappedOutputNames.has(p.name)).map(p => p.name);
  if (!outputBindings.length) {
    errors.push(`没有找到与输出端口对应的期望字段（输出端口：${outputPorts.map(p => p.name).join(', ') || '无'}；可用字段：${parsed.fields.join(', ') || '无'}）`);
  }
  if (errors.length) return { errors };

  const vectors: PreparedVectorMeta[] = [];
  for (let i = 0; i < parsed.vectors.length; i += 1) {
    const vector = parsed.vectors[i];
    const vectorFields = new Map<string, string>();
    for (const [key, value] of Object.entries(vector.fields)) vectorFields.set(key.toLowerCase(), value);
    const inputs: Record<string, string> = {};
    const expected: Record<string, string> = {};
    const masks: Record<string, string> = {};
    let vectorFailed = false;
    for (const binding of inputBindings) {
      const raw = vectorFields.get(binding.field.toLowerCase());
      try {
        if (raw === undefined || raw === '') throw new Error('缺少值');
        const bits = parseVectorBits(raw, binding.port.width, radix, 'input');
        binding.values.push(bits);
        inputs[binding.port.name] = bits;
      } catch (error) {
        errors.push(`向量「${vector.name}」字段「${binding.field}」（端口 ${binding.port.name}）无效：${(error as Error).message}`);
        vectorFailed = true;
      }
    }
    for (const binding of outputBindings) {
      const raw = vectorFields.get(binding.field.toLowerCase());
      try {
        if (raw === undefined || raw === '') throw new Error('缺少值');
        const bits = parseVectorBits(raw, binding.port.width, radix, 'expected');
        let maskBits = '1'.repeat(binding.port.width);
        const maskKeys = new Set<string>([
          binding.port.name.toLowerCase(),
          binding.field.toLowerCase(),
          `${binding.port.name}_mask`.toLowerCase(),
          `${binding.field}_mask`.toLowerCase(),
        ]);
        let rawMask: string | undefined;
        if (vector.masks) {
          for (const [key, value] of Object.entries(vector.masks)) {
            if (maskKeys.has(key.toLowerCase())) { rawMask = value; break; }
          }
        }
        if (rawMask === undefined) {
          for (const key of [`${binding.field}_mask`, `${binding.port.name}_mask`]) {
            const candidate = vectorFields.get(key.toLowerCase());
            if (candidate !== undefined && candidate !== '') { rawMask = candidate; break; }
          }
        }
        if (rawMask !== undefined) maskBits = parseMaskBits(rawMask, binding.port.width, radix);
        // Expected x/z bits are treated as don't-care.
        const adjusted = [...maskBits].map((m, index) => {
          const ch = bits[index];
          return (m === '1' && ch !== 'x' && ch !== 'z') ? '1' : '0';
        }).join('');
        binding.expected.push(bits);
        binding.masks.push(adjusted);
        expected[binding.port.name] = bits;
        masks[binding.port.name] = adjusted;
      } catch (error) {
        errors.push(`向量「${vector.name}」字段「${binding.field}」（端口 ${binding.port.name}）无效：${(error as Error).message}`);
        vectorFailed = true;
      }
    }
    if (!vectorFailed) vectors.push({
      index: i,
      name: vector.name,
      section: vector.section,
      inputs,
      expected,
      masks,
    });
  }
  if (errors.length) return { errors };
  if (unmappedOutputs.length) warnings.push(`未提供期望值的输出端口：${unmappedOutputs.join(', ')}`);
  if (resetPort && !clockPort) warnings.push('未选择时钟端口，复位端口保持无效电平');
  return {
    errors: [],
    plan: {
      top,
      ports,
      options: resolvedOptions,
      clockPort,
      resetPort,
      resetActiveLow,
      inputs: inputBindings,
      outputs: outputBindings,
      constants,
      vectors,
      unmappedOutputs,
      warnings,
    },
  };
}

function declRange(port: PortInfo): string {
  return port.width > 1 ? `[${port.msb}:${port.lsb}] ` : '';
}

function verilogBits(width: number, bits: string): string {
  return `${width}'b${bits}`;
}

export interface GeneratedVectorTestbench {
  moduleName: string;
  source: string;
  memoryFiles: { name: string; text: string }[];
}

/** Generate a Verilog-2005 testbench that drives all vectors in one simulation. */
export function generateVectorTestbench(plan: PreparedVectorPlan, moduleName: string): GeneratedVectorTestbench {
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(moduleName)) throw new Error(`向量 testbench 模块名无效：${moduleName}`);
  if (!plan.vectors.length) throw new Error('没有可运行的向量');
  const lines: string[] = [];
  const memoryFiles: { name: string; text: string }[] = [];
  lines.push('`timescale 1ns/1ps');
  lines.push(`// 由 Icarus Studio 向量比对自动生成（顶层模块 ${plan.top}，共 ${plan.vectors.length} 条向量）`);
  lines.push(`module ${moduleName};`);
  for (const port of plan.ports) {
    const kind = port.direction === 'input' ? 'reg' : 'wire';
    lines.push(`  ${kind} ${declRange(port)}${port.name};`);
  }
  if (plan.ports.length) lines.push('');
  for (const input of plan.inputs) {
    const filename = `ivvec_${input.port.name}.mem`;
    memoryFiles.push({ name: filename, text: `${input.values.join('\n')}\n` });
    lines.push(`  reg [${input.port.width - 1}:0] vecin_${input.port.name} [0:${plan.vectors.length - 1}];`);
  }
  lines.push('');
  lines.push(`  ${plan.top} dut (`);
  plan.ports.forEach((port, index) => {
    const comma = index === plan.ports.length - 1 ? '' : ',';
    lines.push(`    .${port.name}(${port.name})${comma}`);
  });
  lines.push('  );');
  lines.push('');
  lines.push(`  integer vec_i;`);
  lines.push('  initial begin');
  for (const input of plan.inputs) {
    lines.push(`    $readmemb("ivvec_${input.port.name}.mem", vecin_${input.port.name});`);
  }
  for (const constant of plan.constants) {
    lines.push(`    ${constant.port.name} = ${verilogBits(constant.port.width, constant.bits)};`);
  }
  const half = roundTime(plan.options.clockPeriod / 2);
  const halfText = formatNs(half);
  const settleText = formatNs(plan.options.settleNs);
  if (plan.clockPort) {
    lines.push(`    ${plan.clockPort.name} = 1'b0;`);
    if (plan.resetPort) {
      const active = plan.resetActiveLow ? '1\'b0' : '1\'b1';
      const inactive = plan.resetActiveLow ? '1\'b1' : '1\'b0';
      lines.push(`    ${plan.resetPort.name} = ${active};`);
      if (plan.options.resetCycles > 0) {
        lines.push(`    repeat (${plan.options.resetCycles}) begin`);
        lines.push(`      #${halfText} ${plan.clockPort.name} = 1'b1;`);
        lines.push(`      #${halfText} ${plan.clockPort.name} = 1'b0;`);
        lines.push('    end');
      }
      lines.push(`    ${plan.resetPort.name} = ${inactive};`);
    }
  } else if (plan.resetPort) {
    lines.push(`    ${plan.resetPort.name} = ${plan.resetActiveLow ? '1\'b1' : '1\'b0'};`);
  }
  lines.push(`    for (vec_i = 0; vec_i < ${plan.vectors.length}; vec_i = vec_i + 1) begin`);
  for (const input of plan.inputs) {
    lines.push(`      ${input.port.name} = vecin_${input.port.name}[vec_i];`);
  }
  if (plan.clockPort && plan.options.latencyCycles > 0) {
    lines.push(`      repeat (${plan.options.latencyCycles}) begin`);
    lines.push(`        #${halfText} ${plan.clockPort.name} = 1'b1;`);
    lines.push(`        #${halfText} ${plan.clockPort.name} = 1'b0;`);
    lines.push('      end');
  } else {
    lines.push(`      #${settleText};`);
  }
  const formatParts = plan.outputs.map(() => '%b').join(' ');
  const args = ['vec_i', ...plan.outputs.map(o => o.port.name)].join(', ');
  lines.push(`      $display("@@IVVEC %0d ${formatParts}", ${args});`);
  lines.push('    end');
  lines.push(`    $display("@@IVVEC_DONE %0d", ${plan.vectors.length});`);
  lines.push('    $finish;');
  lines.push('  end');
  lines.push('endmodule');
  lines.push('');
  return { moduleName, source: lines.join('\n'), memoryFiles };
}

function normalizeActual(actual: string, width: number): string | null {
  let bits = actual.trim().toLowerCase();
  if (!bits) return null;
  if (bits.length < width) bits = '0'.repeat(width - bits.length) + bits;
  else if (bits.length > width) {
    const extra = bits.slice(0, bits.length - width);
    if (!/^0+$/.test(extra)) return null;
    bits = bits.slice(bits.length - width);
  }
  return /^[01xz]+$/.test(bits) ? bits : null;
}

/** Compare one output bus against expected bits using a compare mask (1=compare). */
export function compareVectorOutput(port: string, expected: string, actualRaw: string, mask?: string): VectorOutputResult {
  const width = expected.length;
  const normalizedMask = (mask && mask.length === width ? mask : '1'.repeat(width)).replace(/[^01]/g, '0');
  const actual = normalizeActual(actualRaw, width);
  if (actual === null) {
    return {
      port,
      expected,
      actual: actualRaw,
      mask: normalizedMask,
      diff: '1'.repeat(width),
      ok: false,
      error: `实际值位宽或字符无效（期望 ${width} 位）`,
    };
  }
  let diff = '';
  let mismatch = false;
  for (let i = 0; i < width; i += 1) {
    const exp = expected[i]?.toLowerCase() ?? '0';
    const act = actual[i];
    const compare = normalizedMask[i] === '1' && exp !== 'x' && exp !== 'z';
    if (compare && act !== exp) {
      diff += '1';
      mismatch = true;
    } else if (compare && (act === 'x' || act === 'z')) {
      diff += '1';
      mismatch = true;
    } else {
      diff += '0';
    }
  }
  return {
    port,
    expected,
    actual,
    mask: normalizedMask,
    diff,
    ok: !mismatch,
  };
}

/** Convert an MSB-first binary string to uppercase hex (padded to a nibble). */
export function bitsToHex(bits: string): string {
  const width = bits.length;
  const padded = width % 4 === 0 ? bits : '0'.repeat(4 - (width % 4)) + bits;
  let out = '';
  for (let i = 0; i < padded.length; i += 4) {
    const chunk = padded.slice(i, i + 4).toLowerCase();
    if (/^[01]+$/.test(chunk)) {
      out += Number.parseInt(chunk, 2).toString(16).toUpperCase();
    } else if (/^x+$/.test(chunk)) {
      out += 'X';
    } else if (/^z+$/.test(chunk)) {
      out += 'Z';
    } else {
      out += '?';
    }
  }
  return out;
}

/** Format a binary value as grouped hex bytes for display. */
export function formatBitsDisplay(bits: string): string {
  const hex = bitsToHex(bits);
  if (bits.length === 0) return '';
  const width = bits.length;
  if (width >= 8 && width % 8 === 0) {
    return hex.replace(/(.{2})(?=.)/g, '$1 ');
  }
  return hex;
}
