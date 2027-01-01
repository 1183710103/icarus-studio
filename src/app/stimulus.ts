/*
 * TB-less stimulus model, validation and Verilog-2005 testbench generation.
 * Pure TypeScript (no Node/DOM imports) so it can be unit tested and used
 * by the renderer.
 *
 * All times are stored in nanoseconds (up to 1 ps precision, i.e. 3 decimals).
 */
import type { PortInfo } from './protocol';

export type StimulusSignal =
  | { kind: 'clock'; period: number; duty: number; phase: number; initial: '0' | '1' }
  | { kind: 'timeline'; events: { time: number; value: string }[] };

export interface Stimulus {
  version: 1;
  top: string;
  stopTime: number;
  /** Keyed by input port name. Output/inout ports are not driven. */
  signals: Record<string, StimulusSignal>;
  /** Optional expected values keyed by output port name (hex or binary text). */
  expect?: Record<string, string>;
  /** Optional top-module parameter overrides passed via #(.NAME(value)). */
  params?: Record<string, string>;
}

export function roundTime(ns: number): number {
  return Math.round(ns * 1000) / 1000;
}

export function formatNs(ns: number): string {
  const rounded = roundTime(ns);
  if (Object.is(rounded, -0)) return '0';
  return String(rounded);
}

export function isClockPort(name: string, width: number): boolean {
  if (width !== 1) return false;
  const n = name.toLowerCase();
  return /^(clk|clock|aclk|mclk|sclk|pclk|hclk)(_|$)/.test(n)
    || /(^|_)(clk|clock)(_|$)/.test(n)
    || /(_clk|_clock)$/.test(n);
}

/** Returns reset polarity for 1-bit input ports whose names look like resets. */
export function resetPolarity(name: string, width: number): 'low' | 'high' | undefined {
  if (width !== 1) return undefined;
  const n = name.toLowerCase();
  if (!/rst|reset/.test(n)) return undefined;
  if (/(_n|_b|n)$/.test(n) || n.startsWith('n') || /n(rst|reset)/.test(n)) return 'low';
  return 'high';
}

export function defaultStimulus(top: string, ports: PortInfo[]): Stimulus {
  const signals: Record<string, StimulusSignal> = {};
  for (const port of ports) {
    if (port.direction !== 'input') continue;
    if (isClockPort(port.name, port.width)) {
      signals[port.name] = { kind: 'clock', period: 10, duty: 50, phase: 0, initial: '0' };
      continue;
    }
    const reset = resetPolarity(port.name, port.width);
    if (reset) {
      const active = reset === 'low' ? '0' : '1';
      const inactive = reset === 'low' ? '1' : '0';
      signals[port.name] = {
        kind: 'timeline',
        events: [{ time: 0, value: active }, { time: 20, value: inactive }],
      };
      continue;
    }
    signals[port.name] = { kind: 'timeline', events: [{ time: 0, value: '0'.repeat(Math.max(1, port.width)) }] };
  }
  return { version: 1, top, stopTime: 100, signals, expect: {}, params: {} };
}

/** Merge a loaded/partial stimulus file with defaults for the given ports. */
export function coerceStimulus(raw: unknown, top: string, ports: PortInfo[]): Stimulus {
  const defaults = defaultStimulus(top, ports);
  if (!raw || typeof raw !== 'object') return defaults;
  const input = raw as Record<string, unknown>;
  const out: Stimulus = {
    version: 1,
    top,
    stopTime: typeof input.stopTime === 'number' && Number.isFinite(input.stopTime) && input.stopTime > 0
      ? input.stopTime : defaults.stopTime,
    signals: {},
    expect: {},
    params: {},
  };
  const rawSignals = (input.signals && typeof input.signals === 'object') ? input.signals as Record<string, unknown> : {};
  for (const port of ports) {
    if (port.direction !== 'input') continue;
    const rawSignal = rawSignals[port.name];
    const fallback = defaults.signals[port.name];
    if (!rawSignal || typeof rawSignal !== 'object') {
      out.signals[port.name] = fallback;
      continue;
    }
    const s = rawSignal as Record<string, unknown>;
    if (s.kind === 'clock') {
      out.signals[port.name] = {
        kind: 'clock',
        period: typeof s.period === 'number' && Number.isFinite(s.period) ? s.period : 10,
        duty: typeof s.duty === 'number' && Number.isFinite(s.duty) ? s.duty : 50,
        phase: typeof s.phase === 'number' && Number.isFinite(s.phase) ? s.phase : 0,
        initial: s.initial === '1' ? '1' : '0',
      };
    } else if (s.kind === 'timeline' && Array.isArray(s.events)) {
      const events = s.events
        .filter(e => e && typeof e === 'object')
        .map(e => {
          const ev = e as Record<string, unknown>;
          return {
            time: typeof ev.time === 'number' && Number.isFinite(ev.time) ? ev.time : 0,
            value: typeof ev.value === 'string' ? ev.value.toLowerCase() : '0',
          };
        });
      out.signals[port.name] = { kind: 'timeline', events: events.length ? events : [{ time: 0, value: '0'.repeat(Math.max(1, port.width)) }] };
    } else {
      out.signals[port.name] = fallback;
    }
  }
  const rawExpect = (input.expect && typeof input.expect === 'object') ? input.expect as Record<string, unknown> : {};
  for (const port of ports) {
    if (port.direction !== 'output') continue;
    const raw = rawExpect[port.name];
    if (typeof raw === 'string' && raw.trim()) out.expect![port.name] = raw.trim();
  }
  const rawParams = (input.params && typeof input.params === 'object') ? input.params as Record<string, unknown> : {};
  for (const [name, rawValue] of Object.entries(rawParams)) {
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) continue;
    if (typeof rawValue === 'string' && rawValue.trim()) out.params![name] = rawValue.trim();
  }
  return out;
}

function hexToExpectedBits(hex: string): string {
  let out = '';
  for (const ch of hex.toLowerCase()) {
    out += Number.parseInt(ch, 16).toString(2).padStart(4, '0');
  }
  return out;
}

/**
 * Parse an expected output value into an exact-width MSB-first bit string.
 * Accepts 0x/0b prefixes; unprefixed values are hex unless they are pure 0/1
 * digits whose length equals the port width (then binary).
 */
export function parseExpectedBits(rawInput: string, width: number): string {
  if (!Number.isInteger(width) || width <= 0) throw new Error(`位宽无效：${width}`);
  let raw = rawInput.trim().replace(/[\s_:]+/g, '');
  if (!raw) throw new Error('期望值为空');
  let mode: 'hex' | 'bin';
  if (/^0x/i.test(raw)) { mode = 'hex'; raw = raw.slice(2); }
  else if (/^0b/i.test(raw)) { mode = 'bin'; raw = raw.slice(2); }
  else mode = (/^[01]+$/.test(raw) && raw.length === width) ? 'bin' : 'hex';
  if (!raw) throw new Error('期望值为空');
  let bits: string;
  if (mode === 'bin') {
    if (!/^[01]+$/.test(raw)) throw new Error('二进制期望值只能包含 0/1');
    bits = raw;
  } else {
    if (!/^[0-9a-f]+$/i.test(raw)) throw new Error('十六进制期望值只能包含 0-9/a-f（二进制请加 0b 前缀）');
    bits = hexToExpectedBits(raw);
  }
  if (bits.length < width) return '0'.repeat(width - bits.length) + bits;
  if (bits.length > width) {
    const extra = bits.slice(0, bits.length - width);
    if (/^0+$/.test(extra)) return bits.slice(bits.length - width);
    throw new Error(`期望值超出端口位宽 ${width}`);
  }
  return bits;
}

/**
 * Parse a stimulus bus value into a width-bit binary string (0/1/x/z).
 * Hex is the default for long buses; 0x/0b prefixes always override.
 */
export function parseStimulusBits(rawInput: string, width: number, preferHex = false): string {
  if (!Number.isInteger(width) || width <= 0) throw new Error(`位宽无效：${width}`);
  let raw = rawInput.trim().replace(/[\s_:]+/g, '');
  if (!raw) throw new Error('值不能为空');
  let mode: 'bin' | 'hex';
  if (/^0x/i.test(raw)) { mode = 'hex'; raw = raw.slice(2); }
  else if (/^0b/i.test(raw)) { mode = 'bin'; raw = raw.slice(2); }
  else mode = preferHex ? 'hex' : 'bin';
  if (!raw) throw new Error('值不能为空');
  let bits = '';
  if (mode === 'bin') {
    if (!/^[01xz]+$/i.test(raw)) throw new Error('二进制值只能包含 0/1/x/z');
    bits = raw.toLowerCase();
  } else {
    if (!/^[0-9a-fxz]+$/i.test(raw)) throw new Error('十六进制值只能包含 0-9/a-f/x/z');
    for (const ch of raw.toLowerCase()) {
      if (ch === 'x') bits += 'xxxx';
      else if (ch === 'z') bits += 'zzzz';
      else bits += Number.parseInt(ch, 16).toString(2).padStart(4, '0');
    }
  }
  if (bits.length < width) return '0'.repeat(width - bits.length) + bits;
  if (bits.length > width) {
    const extra = bits.slice(0, bits.length - width);
    if (/^[0z]+$/.test(extra)) return bits.slice(bits.length - width);
    throw new Error(`值超出端口位宽 ${width}`);
  }
  return bits;
}

/** Format a stimulus bus value for display/editing (hex for long buses). */
export function formatStimulusBits(bits: string, width: number, preferHex = false): string {
  if (!preferHex) return bits.toLowerCase();
  let padded = bits.toLowerCase();
  const rem = padded.length % 4;
  if (rem) padded = '0'.repeat(4 - rem) + padded;
  let hex = '';
  for (let i = 0; i < padded.length; i += 4) {
    const chunk = padded.slice(i, i + 4);
    if (/^[01]{4}$/.test(chunk)) hex += Number.parseInt(chunk, 2).toString(16).toUpperCase();
    else if (/^x{4}$/.test(chunk)) hex += 'X';
    else if (/^z{4}$/.test(chunk)) hex += 'Z';
    else return `0b${bits.toLowerCase()}`;
  }
  return `0x${hex.padStart(Math.ceil(width / 4), '0')}`;
}

export interface ParsedExpected {
  /** Concrete expected bits (wildcard bits normalized to 0). */
  bits: string;
  /** Compare mask: 1 = compare, 0 = ignore (wildcard). */
  mask: string;
}

/**
 * Parse an expected output value with optional wildcard bits.
 * Binary values may contain x/z/? for ignored bits; hex wildcards x/z/? ignore
 * the whole hex nibble. Unprefixed values are hex unless they are 0/1/x/z/?
 * whose length equals the port width (then binary).
 */
export function parseExpectedSpec(rawInput: string, width: number): ParsedExpected {
  if (!Number.isInteger(width) || width <= 0) throw new Error(`位宽无效：${width}`);
  let raw = rawInput.trim().replace(/[\s_:]+/g, '');
  if (!raw) throw new Error('期望值为空');
  let mode: 'hex' | 'bin';
  if (/^0x/i.test(raw)) { mode = 'hex'; raw = raw.slice(2); }
  else if (/^0b/i.test(raw)) { mode = 'bin'; raw = raw.slice(2); }
  else mode = (/^[01xz?]+$/i.test(raw) && raw.length === width) ? 'bin' : 'hex';
  if (!raw) throw new Error('期望值为空');
  let bits = '';
  let mask = '';
  if (mode === 'bin') {
    if (!/^[01xz?]+$/i.test(raw)) throw new Error('二进制期望值只能包含 0/1/x/z/?');
    for (const ch of raw.toLowerCase()) {
      if (ch === 'x' || ch === 'z' || ch === '?') { bits += '0'; mask += '0'; }
      else { bits += ch; mask += '1'; }
    }
  } else {
    if (!/^[0-9a-fxz?]+$/i.test(raw)) throw new Error('十六进制期望值只能包含 0-9/a-f/x/z/?');
    for (const ch of raw.toLowerCase()) {
      if (ch === 'x' || ch === 'z' || ch === '?') { bits += '0000'; mask += '0000'; }
      else { bits += hexToExpectedBits(ch); mask += '1111'; }
    }
  }
  if (bits.length < width) {
    const pad = width - bits.length;
    return { bits: '0'.repeat(pad) + bits, mask: '1'.repeat(pad) + mask };
  }
  if (bits.length > width) {
    const extraBits = bits.slice(0, bits.length - width);
    const extraMask = mask.slice(0, bits.length - width);
    if (/^0+$/.test(extraBits)) return { bits: bits.slice(bits.length - width), mask: mask.slice(mask.length - width) };
    // Allow leading wildcard nibbles to be dropped when they only ignore bits.
    if (/^0+$/.test(extraMask)) return { bits: bits.slice(bits.length - width), mask: mask.slice(mask.length - width) };
    throw new Error(`期望值超出端口位宽 ${width}`);
  }
  return { bits, mask };
}

export function validateStimulus(stimulus: Stimulus, ports: PortInfo[]): string[] {
  const errors: string[] = [];
  if (!stimulus.top || !/^[A-Za-z_][A-Za-z0-9_$]*$/.test(stimulus.top)) errors.push('顶层模块名无效');
  if (!ports.length) errors.push('没有可用的端口信息');
  if (stimulus.version !== 1) errors.push('激励文件版本不受支持');
  if (!Number.isFinite(stimulus.stopTime)) errors.push('结束时间无效');
  else if (roundTime(stimulus.stopTime) < 0.001) errors.push('结束时间必须至少为 0.001 ns');
  else if (stimulus.stopTime > 1e9) errors.push('结束时间过大');
  const stop = Number.isFinite(stimulus.stopTime) ? roundTime(stimulus.stopTime) : 0;

  for (const port of ports) {
    if (port.direction !== 'input') continue;
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(port.name)) {
      errors.push(`端口名「${port.name}」包含不支持的字符`);
      continue;
    }
    const signal = stimulus.signals[port.name];
    if (!signal) { errors.push(`缺少输入端口「${port.name}」的激励配置`); continue; }
    if (signal.kind === 'clock') {
      if (port.width !== 1) { errors.push(`端口「${port.name}」位宽为 ${port.width}，只有 1 位输入可以配置为时钟`); continue; }
      if (!Number.isFinite(signal.period) || roundTime(signal.period) < 0.002) {
        errors.push(`时钟「${port.name}」周期必须不小于 0.002 ns`);
        continue;
      }
      if (!Number.isFinite(signal.duty) || signal.duty <= 0 || signal.duty >= 100) {
        errors.push(`时钟「${port.name}」占空比必须在 0 到 100 之间（不含端点）`);
        continue;
      }
      if (!Number.isFinite(signal.phase) || signal.phase < 0) {
        errors.push(`时钟「${port.name}」初相位不能为负`);
        continue;
      }
      const high = roundTime(signal.period * signal.duty / 100);
      const low = roundTime(signal.period - signal.period * signal.duty / 100);
      if (high < 0.001 || low < 0.001) {
        errors.push(`时钟「${port.name}」高/低电平持续时间必须不小于 0.001 ns`);
      }
      if (signal.initial !== '0' && signal.initial !== '1') errors.push(`时钟「${port.name}」初始电平无效`);
    } else if (signal.kind === 'timeline') {
      const events = signal.events;
      if (!events.length) { errors.push(`端口「${port.name}」至少需要一个时间线事件`); continue; }
      const seenTimes = new Set<number>();
      for (const event of events) {
        if (!Number.isFinite(event.time) || event.time < 0) {
          errors.push(`端口「${port.name}」存在无效的事件时间`);
          continue;
        }
        const t = roundTime(event.time);
        if (t > stop + 1e-9) errors.push(`端口「${port.name}」有事件时间 ${t} ns 超过结束时间 ${stop} ns`);
        if (seenTimes.has(t)) errors.push(`端口「${port.name}」在 ${t} ns 存在重复事件`);
        seenTimes.add(t);
        if (typeof event.value !== 'string' || event.value.length !== port.width || !/^[01xz]+$/.test(event.value)) {
          errors.push(`端口「${port.name}」在 ${t} ns 的值必须是 ${port.width} 位二进制（可含 x/z）`);
        }
      }
      if (!seenTimes.has(0)) errors.push(`端口「${port.name}」必须包含时间 0 的初始事件`);
    } else {
      errors.push(`端口「${port.name}」的激励类型无效`);
    }
  }
  const expect = stimulus.expect ?? {};
  for (const port of ports) {
    if (port.direction !== 'output') continue;
    const raw = expect[port.name];
    if (typeof raw !== 'string' || !raw.trim()) continue;
    try {
      parseExpectedSpec(raw, port.width);
    } catch (error) {
      errors.push(`输出端口「${port.name}」期望值无效：${(error as Error).message}`);
    }
  }
  const params = stimulus.params ?? {};
  for (const [name, rawValue] of Object.entries(params)) {
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) {
      errors.push(`参数名「${name}」无效`);
      continue;
    }
    if (typeof rawValue !== 'string' || !rawValue.trim()) continue;
    const value = rawValue.trim();
    if (!/^[A-Za-z0-9_$'()+\-*/%<>=!&|^~?:. \[\]]+$/.test(value) || value.includes('//') || value.includes('/*')) {
      errors.push(`参数「${name}」的值包含不支持的字符`);
    }
  }
  return errors;
}

export function defaultTbModuleName(top: string): string {
  return `iv_tb_${top}`;
}

export function uniqueTbModuleName(top: string, existingModules: string[]): string {
  const base = defaultTbModuleName(top);
  if (!existingModules.includes(base)) return base;
  for (let i = 2; i < 10_000; i += 1) {
    const candidate = `${base}_${i}`;
    if (!existingModules.includes(candidate)) return candidate;
  }
  return `${base}_x`;
}

export interface TbGenOptions {
  moduleName?: string;
}

export interface GeneratedTestbench {
  moduleName: string;
  vcdFile: string;
  source: string;
}

function declRange(port: PortInfo): string {
  const width = Math.abs(port.msb - port.lsb) + 1;
  return width > 1 ? `[${port.msb}:${port.lsb}] ` : '';
}

function literal(width: number, value: string): string {
  return `${width}'b${value}`;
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
  if (width >= 8 && width % 8 === 0) return hex.replace(/(.{2})(?=.)/g, '$1 ');
  return hex;
}

export interface OutputCompareResult {
  ok: boolean;
  expected: string;
  actual: string;
  mask: string;
  diff: string;
  error?: string;
}

function normalizeActualBits(actual: string, width: number): string | null {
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

/** Compare an expected output bit string against an actual output bit string. */
export function compareOutputBits(expected: string, actualRaw: string, mask?: string): OutputCompareResult {
  const width = expected.length;
  const normalizedMask = (mask && mask.length === width ? mask : '1'.repeat(width)).replace(/[^01]/g, '0');
  const actual = normalizeActualBits(actualRaw, width);
  if (actual === null) {
    return {
      ok: false,
      expected,
      actual: actualRaw,
      mask: normalizedMask,
      diff: '1'.repeat(width),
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
    } else {
      diff += '0';
    }
  }
  return { ok: !mismatch, expected, actual, mask: normalizedMask, diff };
}

/** Validate and generate a standalone Verilog-2005 testbench for the stimulus. */
export function generateTestbench(stimulus: Stimulus, ports: PortInfo[], options: TbGenOptions = {}): GeneratedTestbench {
  const errors = validateStimulus(stimulus, ports);
  if (errors.length) throw new Error(errors.join('\n'));
  const top = stimulus.top;
  const moduleName = options.moduleName ?? defaultTbModuleName(top);
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(moduleName)) throw new Error(`生成的 testbench 模块名无效：${moduleName}`);
  const vcdFile = `${moduleName}.vcd`;
  const stop = roundTime(stimulus.stopTime);
  const lines: string[] = [];
  lines.push('`timescale 1ns/1ps');
  lines.push(`// 由 Icarus Studio 根据激励配置自动生成（顶层模块 ${top}）`);
  lines.push(`module ${moduleName};`);

  for (const port of ports) {
    const kind = port.direction === 'input' ? 'reg' : 'wire';
    lines.push(`  ${kind} ${declRange(port)}${port.name};`);
  }
  if (ports.length) lines.push('');
  const paramEntries = Object.entries(stimulus.params ?? {})
    .map(([name, value]) => [name, value.trim()] as const)
    .filter(([, value]) => value !== '');
  if (paramEntries.length) {
    lines.push(`  ${top} #(`);
    paramEntries.forEach(([name, value], index) => {
      const comma = index === paramEntries.length - 1 ? '' : ',';
      lines.push(`    .${name}(${value})${comma}`);
    });
    lines.push('  ) dut (');
  } else {
    lines.push(`  ${top} dut (`);
  }
  ports.forEach((port, index) => {
    const comma = index === ports.length - 1 ? '' : ',';
    lines.push(`    .${port.name}(${port.name})${comma}`);
  });
  lines.push('  );');

  const inputPorts = ports.filter(p => p.direction === 'input');
  const clockPorts = inputPorts.filter(p => stimulus.signals[p.name]?.kind === 'clock');
  const timelinePorts = inputPorts.filter(p => stimulus.signals[p.name]?.kind === 'timeline');

  for (const port of clockPorts) {
    const signal = stimulus.signals[port.name];
    if (!signal || signal.kind !== 'clock') continue;
    const period = roundTime(signal.period);
    const high = roundTime(period * signal.duty / 100);
    const low = roundTime(period - period * signal.duty / 100);
    lines.push('');
    lines.push(`  // 时钟 ${port.name}：周期 ${formatNs(period)} ns，占空比 ${signal.duty}%，相位 ${formatNs(signal.phase)} ns，初始电平 ${signal.initial}`);
    lines.push('  initial begin');
    lines.push(`    ${port.name} = 1'b${signal.initial};`);
    if (roundTime(signal.phase) > 0) lines.push(`    #${formatNs(signal.phase)};`);
    lines.push('    forever begin');
    if (signal.initial === '0') {
      lines.push(`      #${formatNs(low)} ${port.name} = 1'b1;`);
      lines.push(`      #${formatNs(high)} ${port.name} = 1'b0;`);
    } else {
      lines.push(`      #${formatNs(high)} ${port.name} = 1'b0;`);
      lines.push(`      #${formatNs(low)} ${port.name} = 1'b1;`);
    }
    lines.push('    end');
    lines.push('  end');
  }

  // Timeline events: initial value at time 0, then grouped by time.
  const initialAssignments: string[] = [];
  const eventsAt = new Map<number, { port: PortInfo; value: string }[]>();
  for (const port of timelinePorts) {
    const signal = stimulus.signals[port.name];
    if (!signal || signal.kind !== 'timeline') continue;
    const sorted = signal.events
      .map(e => ({ time: roundTime(e.time), value: e.value.toLowerCase() }))
      .sort((a, b) => a.time - b.time);
    for (const event of sorted) {
      const value = event.value;
      if (event.time === 0) {
        initialAssignments.push(`${port.name} = ${literal(port.width, value)};`);
      } else {
        const list = eventsAt.get(event.time) ?? [];
        list.push({ port, value });
        eventsAt.set(event.time, list);
      }
    }
  }
  const times = [...eventsAt.keys()].sort((a, b) => a - b);
  let lastTime = 0;
  lines.push('');
  lines.push('  initial begin');
  lines.push(`    $dumpfile("${vcdFile}");`);
  lines.push(`    $dumpvars(0, ${moduleName});`);
  for (const assignment of initialAssignments) lines.push(`    ${assignment}`);
  for (const time of times) {
    const delta = roundTime(time - lastTime);
    lines.push(`    #${formatNs(Math.max(delta, 0.001))};`);
    for (const { port, value } of eventsAt.get(time) ?? []) {
      lines.push(`    ${port.name} = ${literal(port.width, value)};`);
    }
    lastTime = time;
  }
  const remaining = Math.max(roundTime(stop - lastTime), 0.001);
  const expect = stimulus.expect ?? {};
  const checkedOutputs = ports
    .filter(port => port.direction === 'output' && typeof expect[port.name] === 'string' && expect[port.name].trim() !== '')
    .map(port => ({ port, spec: parseExpectedSpec(expect[port.name], port.width) }));
  if (checkedOutputs.length) {
    lines.push(`    #${formatNs(remaining)};`);
    for (const { port, spec } of checkedOutputs) {
      const bits = spec.bits;
      const allCompare = /^1+$/.test(spec.mask);
      if (allCompare) {
        lines.push(`    if (${port.name} === ${literal(port.width, bits)})`);
      } else {
        const maskLiteral = literal(port.width, spec.mask);
        const bitsLiteral = literal(port.width, bits);
        lines.push(`    if ((${port.name} & ${maskLiteral}) === (${bitsLiteral} & ${maskLiteral}))`);
      }
      lines.push(`      $display("@@STIMEXP PASS ${port.name} %b", ${port.name});`);
      lines.push('    else');
      lines.push(`      $display("@@STIMEXP FAIL ${port.name} ${bits} %b", ${port.name});`);
    }
    lines.push('    $finish;');
  } else {
    lines.push(`    #${formatNs(remaining)} $finish;`);
  }
  lines.push('  end');
  lines.push('endmodule');
  lines.push('');

  return { moduleName, vcdFile, source: lines.join('\n') };
}
