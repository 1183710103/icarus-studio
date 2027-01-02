/*
 * TB-less stimulus model, validation and Verilog-2005 testbench generation.
 * Pure TypeScript (no Node/DOM imports) so it can be unit tested and used
 * by the renderer.
 *
 * All times are stored in nanoseconds (up to 1 ps precision, i.e. 3 decimals).
 */
import type { PortInfo } from './protocol';

export type RandomMode = 'uniform' | 'toggle';

export type StimulusSignal =
  | { kind: 'clock'; period: number; duty: number; phase: number; initial: '0' | '1' }
  | { kind: 'random'; seed: number; interval: number; mode?: RandomMode }
  | { kind: 'timeline'; events: { time: number; value: string }[] };

export interface StimulusCheckpoint {
  time: number;
  expect: Record<string, string>;
}

export interface Stimulus {
  version: 1;
  top: string;
  stopTime: number;
  /** Keyed by input port name. Output/inout ports are not driven. */
  signals: Record<string, StimulusSignal>;
  /** Optional expected values keyed by output port name (hex or binary text). */
  expect?: Record<string, string>;
  /** Optional time-stamped expected output checkpoints. */
  checks?: StimulusCheckpoint[];
  /** Optional top-module parameter overrides passed via #(.NAME(value)). */
  params?: Record<string, string>;
}

export function defaultRandomSignal(): Extract<StimulusSignal, { kind: 'random' }> {
  return { kind: 'random', seed: 1, interval: 10, mode: 'uniform' };
}

export function isSafeParameterValue(rawValue: string): boolean {
  const value = rawValue.trim();
  if (!value) return false;
  return !value.includes('//') && !value.includes('/*')
    && /^[A-Za-z0-9_$'()+\-*/%<>=!&|^~?:. \[\]]+$/.test(value);
}

/** Drop malformed parameter entries before passing them to Icarus `-P`. */
export function sanitizeParameterOverrides(raw: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (!raw || typeof raw !== 'object') return out;
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) continue;
    if (typeof value !== 'string') continue;
    const trimmed = value.trim();
    if (!trimmed || !isSafeParameterValue(trimmed)) continue;
    out[name] = trimmed;
  }
  return out;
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
    } else if (s.kind === 'random') {
      out.signals[port.name] = {
        kind: 'random',
        seed: typeof s.seed === 'number' && Number.isFinite(s.seed) ? s.seed : 1,
        interval: typeof s.interval === 'number' && Number.isFinite(s.interval) ? s.interval : 10,
        mode: s.mode === 'toggle' ? 'toggle' : 'uniform',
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
  const rawChecks = Array.isArray(input.checks) ? input.checks : [];
  if (rawChecks.length) {
    const checks: StimulusCheckpoint[] = [];
    for (const rawCheck of rawChecks) {
      if (!rawCheck || typeof rawCheck !== 'object') continue;
      const c = rawCheck as Record<string, unknown>;
      if (typeof c.time !== 'number' || !Number.isFinite(c.time)) continue;
      const rawCheckExpect = (c.expect && typeof c.expect === 'object' && !Array.isArray(c.expect))
        ? c.expect as Record<string, unknown> : {};
      const checkExpect: Record<string, string> = {};
      for (const port of ports) {
        if (port.direction !== 'output') continue;
        const rawValue = rawCheckExpect[port.name];
        if (typeof rawValue === 'string' && rawValue.trim()) checkExpect[port.name] = rawValue.trim();
      }
      checks.push({ time: c.time, expect: checkExpect });
    }
    if (checks.length) out.checks = checks;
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
    } else if (signal.kind === 'random') {
      if (!Number.isFinite(signal.seed) || !Number.isInteger(signal.seed)) {
        errors.push(`随机信号「${port.name}」种子必须为整数`);
      } else if (signal.seed < -2147483648 || signal.seed > 2147483647) {
        errors.push(`随机信号「${port.name}」种子超出 32 位整数范围`);
      }
      if (!Number.isFinite(signal.interval) || roundTime(signal.interval) < 0.001) {
        errors.push(`随机信号「${port.name}」更新间隔必须不小于 0.001 ns`);
      } else if (signal.interval > 1e9) {
        errors.push(`随机信号「${port.name}」更新间隔过大`);
      }
      if (signal.mode !== undefined && signal.mode !== 'uniform' && signal.mode !== 'toggle') {
        errors.push(`随机信号「${port.name}」模式无效`);
      }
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
  const outputPortByName = new Map(
    ports.filter(p => p.direction === 'output').map(p => [p.name, p] as const),
  );
  if (stimulus.checks !== undefined && !Array.isArray(stimulus.checks)) {
    errors.push('检查点配置必须为数组');
  } else {
    const seenCheckTimes = new Set<number>();
    (stimulus.checks ?? []).forEach((checkpoint, index) => {
      if (!checkpoint || typeof checkpoint !== 'object') {
        errors.push(`第 ${index + 1} 个检查点格式无效`);
        return;
      }
      if (!Number.isFinite(checkpoint.time)) {
        errors.push(`第 ${index + 1} 个检查点时间无效`);
        return;
      }
      const checkTime = roundTime(checkpoint.time);
      if (checkTime < 0 || checkTime > stop + 1e-9) {
        errors.push(`检查点时间 ${formatNs(checkTime)} ns 超出范围（0 到 ${formatNs(stop)} ns）`);
      }
      if (seenCheckTimes.has(checkTime)) {
        errors.push(`检查点时间 ${formatNs(checkTime)} ns 重复`);
      }
      seenCheckTimes.add(checkTime);
      const rawExpect = checkpoint.expect;
      if (!rawExpect || typeof rawExpect !== 'object' || Array.isArray(rawExpect)) {
        errors.push(`检查点 ${formatNs(checkTime)} ns 缺少期望输出配置`);
        return;
      }
      for (const [portName, raw] of Object.entries(rawExpect)) {
        const outputPort = outputPortByName.get(portName);
        if (!outputPort) {
          errors.push(`检查点 ${formatNs(checkTime)} ns 的输出端口「${portName}」无效`);
          continue;
        }
        if (typeof raw !== 'string' || !raw.trim()) {
          errors.push(`检查点 ${formatNs(checkTime)} ns 的输出端口「${portName}」期望值为空`);
          continue;
        }
        try {
          parseExpectedSpec(raw, outputPort.width);
        } catch (error) {
          errors.push(`检查点 ${formatNs(checkTime)} ns 的输出端口「${portName}」期望值无效：${(error as Error).message}`);
        }
      }
    });
  }
  const params = stimulus.params ?? {};
  for (const [name, rawValue] of Object.entries(params)) {
    if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(name)) {
      errors.push(`参数名「${name}」无效`);
      continue;
    }
    if (typeof rawValue !== 'string' || !rawValue.trim()) continue;
    if (!isSafeParameterValue(rawValue)) {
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

export interface ParsedStimulusMarker {
  kind: 'exp' | 'chk';
  status: 'PASS' | 'FAIL';
  /** Checkpoint time in ns (only for kind === 'chk'). */
  time?: number;
  port: string;
  expected?: string;
  actual?: string;
}

/** Parse a `@@STIMEXP` or `@@STIMCHK` marker emitted by a generated testbench. */
export function parseStimulusMarker(line: string): ParsedStimulusMarker | null {
  const trimmed = line.trim();
  const exp = /^@@STIMEXP\s+(PASS|FAIL)\s+(\S+)(?:\s+(\S+))?(?:\s+(\S+))?$/.exec(trimmed);
  if (exp) {
    const status = exp[1] as 'PASS' | 'FAIL';
    if (status === 'PASS') {
      return { kind: 'exp', status, port: exp[2], actual: exp[3] };
    }
    return { kind: 'exp', status, port: exp[2], expected: exp[3], actual: exp[4] };
  }
  const chk = /^@@STIMCHK\s+(PASS|FAIL)\s+(\S+)\s+(\S+)(?:\s+(\S+))?(?:\s+(\S+))?$/.exec(trimmed);
  if (!chk) return null;
  const time = Number(chk[2]);
  if (!Number.isFinite(time)) return null;
  const status = chk[1] as 'PASS' | 'FAIL';
  if (chk[5] !== undefined) {
    return { kind: 'chk', status, time, port: chk[3], expected: chk[4], actual: chk[5] };
  }
  return { kind: 'chk', status, time, port: chk[3], actual: chk[4] };
}

function xmlEscape(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function previewHash32(seed: number, index: number): number {
  let x = (Math.trunc(seed) ^ Math.imul(index + 0x9e3779b9, 0x85ebca6b)) >>> 0;
  x ^= x >>> 16;
  x = Math.imul(x, 0x7feb352d) >>> 0;
  x ^= x >>> 15;
  x = Math.imul(x, 0x846ca68b) >>> 0;
  x ^= x >>> 16;
  return x >>> 0;
}

/**
 * Render a compact offline SVG timeline preview for the stimulus panel.
 * Pure string generation (no DOM dependency) so it is easy to test.
 */
export function renderStimulusTimelineSvg(signal: StimulusSignal, port: PortInfo, stopTimeInput: number): string {
  const stop = Number.isFinite(stopTimeInput) && stopTimeInput > 0 ? roundTime(stopTimeInput) : 100;
  const width = 720;
  const height = 116;
  const padL = 26;
  const padR = 12;
  const waveTop = 26;
  const waveH = 44;
  const topLine = waveTop + 4;
  const botLine = waveTop + waveH - 4;
  const axisY = 82;
  const xFor = (t: number) => padL + (Math.max(0, Math.min(stop, t)) / stop) * (width - padL - padR);
  const coord = (v: number) => (Number.isFinite(v) ? String(Math.round(v * 10) / 10) : '0');
  const parts: string[] = [];
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" role="img" aria-label="信号 ${xmlEscape(port.name)} 时间线预览">`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" rx="5" fill="#0d141d" stroke="#243548"/>`);

  let title = '';
  if (signal.kind === 'clock') {
    const period = Number.isFinite(signal.period) ? signal.period : 10;
    const phase = Number.isFinite(signal.phase) ? signal.phase : 0;
    title = `时钟 · 周期 ${formatNs(period)} ns · 占空比 ${signal.duty}% · 相位 ${formatNs(phase)} ns · 初始 ${signal.initial}`;
  } else if (signal.kind === 'random') {
    const interval = Number.isFinite(signal.interval) ? signal.interval : 10;
    title = `随机 · 种子 ${Number.isFinite(signal.seed) ? signal.seed : 1} · 间隔 ${formatNs(interval)} ns · ${signal.mode === 'toggle' ? '随机翻转' : '均匀随机'}`;
  } else {
    title = `时间线 · ${signal.events.length} 个事件 · 位宽 ${port.width}`;
  }
  parts.push(`<text x="10" y="16" fill="#cfdaea" font-size="11" font-family="sans-serif">${xmlEscape(port.name)} · ${xmlEscape(title)}</text>`);
  parts.push(`<text x="${width - 10}" y="16" fill="#7f93aa" font-size="10" text-anchor="end" font-family="sans-serif">0 – ${formatNs(stop)} ns</text>`);

  // Subtle grid + time axis.
  for (let i = 0; i <= 4; i += 1) {
    const t = (stop * i) / 4;
    const x = xFor(t);
    parts.push(`<line x1="${coord(x)}" y1="${waveTop}" x2="${coord(x)}" y2="${axisY}" stroke="#172536" stroke-width="1"/>`);
  }
  parts.push(`<line x1="${coord(padL)}" y1="${axisY}" x2="${coord(width - padR)}" y2="${axisY}" stroke="#3a506a" stroke-width="1"/>`);
  for (let i = 0; i <= 4; i += 1) {
    const t = roundTime((stop * i) / 4);
    const x = xFor(t);
    const anchor = i === 0 ? 'start' : i === 4 ? 'end' : 'middle';
    parts.push(`<line x1="${coord(x)}" y1="${axisY - 3}" x2="${coord(x)}" y2="${axisY + 3}" stroke="#3a506a" stroke-width="1"/>`);
    parts.push(`<text x="${coord(x)}" y="${axisY + 15}" fill="#7f93aa" font-size="9.5" text-anchor="${anchor}" font-family="sans-serif">${xmlEscape(formatNs(t))}${i === 4 ? ' ns' : ''}</text>`);
  }

  const showBinaryLevels = signal.kind === 'clock'
    || ((signal.kind === 'timeline' || signal.kind === 'random') && port.width === 1);
  if (showBinaryLevels) {
    parts.push(`<text x="${padL - 6}" y="${topLine + 3}" fill="#6d8199" font-size="9" text-anchor="end" font-family="monospace">1</text>`);
    parts.push(`<text x="${padL - 6}" y="${botLine + 3}" fill="#6d8199" font-size="9" text-anchor="end" font-family="monospace">0</text>`);
  } else if (port.width > 1) {
    parts.push(`<text x="${padL - 6}" y="${waveTop + waveH / 2 + 3}" fill="#6d8199" font-size="8.5" text-anchor="end" font-family="sans-serif">总线</text>`);
  }

  if (signal.kind === 'timeline') {
    const events = signal.events
      .filter(event => Number.isFinite(event.time) && event.time >= 0)
      .map(event => ({ time: Math.max(0, Math.min(stop, roundTime(event.time))), value: event.value.toLowerCase() }))
      .sort((a, b) => a.time - b.time);
    if (!events.length) {
      parts.push(`<text x="${width / 2}" y="${waveTop + waveH / 2}" fill="#7f93aa" font-size="11" text-anchor="middle" font-family="sans-serif">暂无事件</text>`);
    } else {
      const segments: { start: number; end: number; value: string }[] = [];
      for (let i = 0; i < events.length; i += 1) {
        const start = events[i].time;
        const end = i + 1 < events.length ? events[i + 1].time : stop;
        if (end > start) segments.push({ start, end, value: events[i].value });
      }
      if (!segments.length) {
        segments.push({ start: 0, end: stop, value: events[events.length - 1].value });
      }
      for (const event of events) {
        if (event.time <= 0) continue;
        const x = xFor(event.time);
        parts.push(`<line x1="${coord(x)}" y1="${waveTop}" x2="${coord(x)}" y2="${waveTop + waveH}" stroke="#263a50" stroke-width="1" stroke-dasharray="2 3"/>`);
      }
      if (port.width === 1) {
        let d = '';
        let prevY: number | undefined;
        for (let i = 0; i < segments.length; i += 1) {
          const seg = segments[i];
          const x1 = xFor(seg.start);
          const x2 = xFor(seg.end);
          const y = seg.value === '1' ? topLine : seg.value === '0' ? botLine : (topLine + botLine) / 2;
          if (i === 0) d += `M ${coord(x1)} ${coord(y)}`;
          else if (prevY !== undefined && prevY !== y) d += ` V ${coord(y)}`;
          d += ` H ${coord(x2)}`;
          prevY = y;
          if (x2 - x1 >= 12) {
            const labelY = y <= (topLine + botLine) / 2 ? y + 11 : y - 4;
            parts.push(`<text x="${coord((x1 + x2) / 2)}" y="${coord(labelY)}" fill="#9fb4ca" font-size="8.5" text-anchor="middle" font-family="monospace">${xmlEscape(seg.value === '0' || seg.value === '1' ? seg.value : seg.value[0] ?? 'x')}</text>`);
          }
        }
        parts.push(`<path d="${d}" fill="none" stroke="#5ae9bd" stroke-width="1.8" stroke-linejoin="round"/>`);
      } else {
        for (const seg of segments) {
          const x1 = xFor(seg.start);
          const x2 = xFor(seg.end);
          const w = Math.max(1, x2 - x1 - 2);
          parts.push(`<rect x="${coord(x1 + 1)}" y="${waveTop + 8}" width="${coord(w)}" height="${waveH - 16}" rx="2" fill="rgba(90,233,189,0.13)" stroke="#3d7f72" stroke-width="1"/>`);
          if (w >= 16) {
            let label = formatStimulusBits(seg.value, port.width, port.width >= 16);
            const maxChars = Math.max(1, Math.floor((w - 4) / 5.6));
            if (label.length > maxChars) label = label.slice(0, Math.max(1, maxChars - 1)) + '…';
            parts.push(`<text x="${coord((x1 + x2) / 2)}" y="${waveTop + waveH / 2 + 3}" fill="#cfe9f4" font-size="9" text-anchor="middle" font-family="monospace">${xmlEscape(label)}</text>`);
          }
        }
      }
    }
  } else if (signal.kind === 'clock') {
    const period = roundTime(signal.period);
    const phase = roundTime(signal.phase);
    const high = roundTime(period * signal.duty / 100);
    const low = roundTime(period - period * signal.duty / 100);
    if (!Number.isFinite(period) || period < 0.002 || !Number.isFinite(high) || !Number.isFinite(low) || high < 0.001 || low < 0.001) {
      parts.push(`<text x="${width / 2}" y="${waveTop + waveH / 2}" fill="#7f93aa" font-size="11" text-anchor="middle" font-family="sans-serif">时钟参数无效</text>`);
    } else {
      const initialHigh = signal.initial === '1';
      const valueAt = (t: number): number => {
        if (t < phase) return initialHigh ? topLine : botLine;
        const u = t - phase;
        const within = u % period;
        const highNow = initialHigh ? within < high : within >= low;
        return highNow ? topLine : botLine;
      };
      const approxEdges = Math.max(0, (stop - phase) / period) * 2;
      let d = '';
      if (approxEdges <= 180) {
        let t = 0;
        let highNow = initialHigh;
        d = `M ${coord(xFor(0))} ${coord(highNow ? topLine : botLine)}`;
        let next = phase + (initialHigh ? high : low);
        let guard = 0;
        while (next <= stop + 1e-9 && guard < 200) {
          d += ` H ${coord(xFor(next))}`;
          highNow = !highNow;
          d += ` V ${coord(highNow ? topLine : botLine)}`;
          next = roundTime(next + (highNow ? high : low));
          guard += 1;
        }
        d += ` H ${coord(xFor(stop))}`;
      } else {
        const samples = 180;
        for (let i = 0; i <= samples; i += 1) {
          const t = (stop * i) / samples;
          const y = valueAt(t);
          d += `${i === 0 ? 'M' : ' L'} ${coord(xFor(t))} ${coord(y)}`;
        }
      }
      parts.push(`<path d="${d}" fill="none" stroke="#7ea2f7" stroke-width="1.8" stroke-linejoin="round"/>`);
      if (approxEdges > 180) {
        parts.push(`<text x="${width - padR - 4}" y="${waveTop + 11}" fill="#7f93aa" font-size="9" text-anchor="end" font-family="sans-serif">高频时钟（采样示意）</text>`);
      }
    }
  } else {
    const seed = Number.isFinite(signal.seed) ? Math.trunc(signal.seed) : 1;
    const interval = Number.isFinite(signal.interval) && signal.interval > 0 ? roundTime(signal.interval) : 10;
    const toggle = signal.mode === 'toggle';
    const steps = Math.floor(stop / interval);
    const drawStep = (x1: number, x2: number, level: number): string => {
      const y = port.width === 1
        ? (level ? topLine : botLine)
        : botLine - level * (botLine - topLine);
      return `M ${coord(x1)} ${coord(y)} H ${coord(x2)}`;
    };
    if (steps <= 120) {
      let d = '';
      let prevY: number | undefined;
      let cumulative = 0;
      const tickEvery = (width - padL - padR) / Math.max(1, steps);
      for (let i = 0; i <= steps; i += 1) {
        const start = i * interval;
        if (start >= stop) break;
        const end = Math.min(stop, (i + 1) * interval);
        const h = previewHash32(seed, i);
        cumulative = (cumulative ^ h) >>> 0;
        const raw = toggle ? cumulative : h;
        const level = port.width === 1 ? (raw & 1) : (raw / 0xffffffff);
        const x1 = xFor(start);
        const x2 = xFor(end);
        if (i > 0 && tickEvery >= 6) {
          parts.push(`<line x1="${coord(x1)}" y1="${waveTop}" x2="${coord(x1)}" y2="${waveTop + waveH}" stroke="#1f3145" stroke-width="1"/>`);
        }
        const y = port.width === 1 ? (level ? topLine : botLine) : botLine - level * (botLine - topLine);
        if (i === 0) d += `M ${coord(x1)} ${coord(y)}`;
        else if (prevY !== undefined && prevY !== y) d += ` V ${coord(y)}`;
        d += ` H ${coord(x2)}`;
        prevY = y;
      }
      parts.push(`<path d="${d || drawStep(xFor(0), xFor(stop), 0)}" fill="none" stroke="#f3b966" stroke-width="1.6" stroke-linejoin="round"/>`);
    } else {
      let d = '';
      const samples = 160;
      let cumulative = 0;
      for (let s = 0; s <= samples; s += 1) {
        const t = (stop * s) / samples;
        const idx = Math.min(steps, Math.floor(t / interval));
        const h = previewHash32(seed, idx);
        cumulative = (cumulative ^ h) >>> 0;
        const raw = toggle ? cumulative : h;
        const level = port.width === 1 ? (raw & 1) : (raw / 0xffffffff);
        const y = port.width === 1 ? (level ? topLine : botLine) : botLine - level * (botLine - topLine);
        d += `${s === 0 ? 'M' : ' L'} ${coord(xFor(t))} ${coord(y)}`;
      }
      parts.push(`<path d="${d}" fill="none" stroke="#f3b966" stroke-width="1.4" stroke-linejoin="round"/>`);
      parts.push(`<text x="${width - padR - 4}" y="${waveTop + 11}" fill="#7f93aa" font-size="9" text-anchor="end" font-family="sans-serif">共 ${steps} 步（示意）</text>`);
    }
  }

  parts.push('</svg>');
  return parts.join('');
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
  const inputPorts = ports.filter(p => p.direction === 'input');
  const clockPorts = inputPorts.filter(p => stimulus.signals[p.name]?.kind === 'clock');
  const randomPorts = inputPorts.filter(p => stimulus.signals[p.name]?.kind === 'random');
  const timelinePorts = inputPorts.filter(p => stimulus.signals[p.name]?.kind === 'timeline');
  const lines: string[] = [];
  lines.push('`timescale 1ns/1ps');
  lines.push(`// 由 Icarus Studio 根据激励配置自动生成（顶层模块 ${top}）`);
  lines.push(`module ${moduleName};`);

  for (const port of ports) {
    const kind = port.direction === 'input' ? 'reg' : 'wire';
    lines.push(`  ${kind} ${declRange(port)}${port.name};`);
  }
  randomPorts.forEach((port, index) => {
    lines.push(`  reg [${port.width - 1}:0] stim_rnd_tmp_${index};`);
    lines.push(`  integer stim_rnd_seed_${index};`);
  });
  if (ports.length || randomPorts.length) lines.push('');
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

  // Checkpoint comparisons are evaluated in the postponed region via $strobe
  // so sequential (nonblocking) outputs have settled within the same time slot.
  interface CheckEntry { time: number; port: PortInfo; spec: ParsedExpected; msgWire: string; }
  const checkpointEntries: CheckEntry[] = [];
  for (const checkpoint of stimulus.checks ?? []) {
    const time = roundTime(checkpoint.time);
    for (const port of ports) {
      if (port.direction !== 'output') continue;
      const raw = checkpoint.expect?.[port.name];
      if (typeof raw !== 'string' || !raw.trim()) continue;
      checkpointEntries.push({
        time,
        port,
        spec: parseExpectedSpec(raw, port.width),
        msgWire: `__stim_chk_msg_${checkpointEntries.length}`,
      });
    }
  }
  checkpointEntries.sort((a, b) => a.time - b.time);
  if (checkpointEntries.length) {
    lines.push('');
    lines.push('  // 检查点标记格式：@@STIMCHK PASS|FAIL <time_ns> <port> <expected> <actual>');
    for (const entry of checkpointEntries) {
      const { port, spec } = entry;
      lines.push(`  wire [31:0] ${entry.msgWire};`);
      if (/^1+$/.test(spec.mask)) {
        lines.push(`  assign ${entry.msgWire} = (${port.name} === ${literal(port.width, spec.bits)}) ? "PASS" : "FAIL";`);
      } else {
        const maskLiteral = literal(port.width, spec.mask);
        const bitsLiteral = literal(port.width, spec.bits);
        lines.push(`  assign ${entry.msgWire} = ((${port.name} & ${maskLiteral}) === (${bitsLiteral} & ${maskLiteral})) ? "PASS" : "FAIL";`);
      }
    }
  }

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

  const emitRandomDraw = (indent: string, tmp: string, seedVar: string, portWidth: number) => {
    if (portWidth <= 32) {
      lines.push(`${indent}${tmp} = $random(${seedVar});`);
      return;
    }
    lines.push(`${indent}${tmp} = {${portWidth}{1'b0}};`);
    for (let offset = 0; offset < portWidth; offset += 32) {
      const highBit = Math.min(offset + 31, portWidth - 1);
      lines.push(`${indent}${tmp}[${highBit}:${offset}] = $random(${seedVar});`);
    }
  };
  randomPorts.forEach((port, index) => {
    const signal = stimulus.signals[port.name];
    if (!signal || signal.kind !== 'random') return;
    const interval = roundTime(signal.interval);
    const mode = signal.mode === 'toggle' ? 'toggle' : 'uniform';
    const tmp = `stim_rnd_tmp_${index}`;
    const seedVar = `stim_rnd_seed_${index}`;
    const seedValue = String(Math.trunc(signal.seed));
    lines.push('');
    lines.push(`  // 随机信号 ${port.name}：种子 ${seedValue}，间隔 ${formatNs(interval)} ns，模式 ${mode === 'toggle' ? '随机翻转' : '均匀随机'}`);
    lines.push('  initial begin');
    lines.push(`    ${seedVar} = ${seedValue};`);
    if (mode === 'toggle') {
      lines.push(`    ${port.name} = {${port.width}{1'b0}};`);
    } else {
      emitRandomDraw('    ', tmp, seedVar, port.width);
      lines.push(`    ${port.name} = ${tmp};`);
    }
    lines.push('    forever begin');
    lines.push(`      #${formatNs(interval)};`);
    emitRandomDraw('      ', tmp, seedVar, port.width);
    if (mode === 'toggle') lines.push(`      ${port.name} = ${port.name} ^ ${tmp};`);
    else lines.push(`      ${port.name} = ${tmp};`);
    lines.push('    end');
    lines.push('  end');
  });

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
  const checksAt = new Map<number, CheckEntry[]>();
  for (const entry of checkpointEntries) {
    const list = checksAt.get(entry.time) ?? [];
    list.push(entry);
    checksAt.set(entry.time, list);
  }
  // Merge timeline stimulus events and output checkpoints chronologically.
  const mergedTimes = [...new Set<number>([...eventsAt.keys(), ...checksAt.keys()])]
    .filter(time => time > 0)
    .sort((a, b) => a - b);
  let lastTime = 0;
  lines.push('');
  lines.push('  initial begin');
  lines.push(`    $dumpfile("${vcdFile}");`);
  lines.push(`    $dumpvars(0, ${moduleName});`);
  for (const assignment of initialAssignments) lines.push(`    ${assignment}`);
  const emitCheckStrobe = (time: number, entry: CheckEntry) => {
    lines.push(`    $strobe("@@STIMCHK %0s ${formatNs(time)} ${entry.port.name} ${entry.spec.bits} %b", ${entry.msgWire}, ${entry.port.name});`);
  };
  for (const entry of checksAt.get(0) ?? []) emitCheckStrobe(0, entry);
  for (const time of mergedTimes) {
    const delta = roundTime(time - lastTime);
    lines.push(`    #${formatNs(Math.max(delta, 0.001))};`);
    for (const { port, value } of eventsAt.get(time) ?? []) {
      lines.push(`    ${port.name} = ${literal(port.width, value)};`);
    }
    for (const entry of checksAt.get(time) ?? []) emitCheckStrobe(time, entry);
    lastTime = time;
  }
  const remaining = roundTime(stop - lastTime);
  const expect = stimulus.expect ?? {};
  const checkedOutputs = ports
    .filter(port => port.direction === 'output' && typeof expect[port.name] === 'string' && expect[port.name].trim() !== '')
    .map(port => ({ port, spec: parseExpectedSpec(expect[port.name], port.width) }));
  if (checkedOutputs.length) {
    if (remaining > 0) lines.push(`    #${formatNs(remaining)};`);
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
  } else if (remaining > 0) {
    lines.push(`    #${formatNs(remaining)} $finish;`);
  } else {
    lines.push('    $finish;');
  }
  lines.push('  end');
  lines.push('endmodule');
  lines.push('');

  return { moduleName, vcdFile, source: lines.join('\n') };
}
