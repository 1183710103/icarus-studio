/*
 * TB-less stimulus model, validation and Verilog-2005 testbench generation.
 * Pure TypeScript (no Node/DOM imports) so it can be unit tested and used
 * by the renderer.
 *
 * All times are stored in nanoseconds (up to 1 ps precision, i.e. 3 decimals).
 */
import type { PortInfo } from './protocol';

export type RandomMode = 'uniform' | 'toggle';
export type StimulusRadix = 'bin' | 'hex' | 'oct' | 'dec';
export type StimulusRadixPreference = boolean | StimulusRadix;
export type ExpectedRadix = 'auto' | StimulusRadix;

export type StimulusSignal =
  | { kind: 'clock'; period: number; duty: number; phase: number; initial: '0' | '1' }
  | { kind: 'random'; seed: number; interval: number; mode?: RandomMode }
  | { kind: 'timeline'; events: { time: number; value: string }[]; radix?: StimulusRadix }
  | { kind: 'sequence'; step: number; values: string[]; radix?: StimulusRadix };

export function isStimulusRadix(value: unknown): value is StimulusRadix {
  return value === 'bin' || value === 'hex' || value === 'oct' || value === 'dec';
}

/** Default editing radix for an input signal: hex for buses >= 16 bits, otherwise binary. */
export function defaultStimulusRadix(width: number): StimulusRadix {
  return width >= 16 ? 'hex' : 'bin';
}

/** Radix actually used to edit a timeline/sequence signal. */
export function stimulusSignalRadix(signal: StimulusSignal, width: number): StimulusRadix {
  if ((signal.kind === 'timeline' || signal.kind === 'sequence') && signal.radix) return signal.radix;
  return defaultStimulusRadix(width);
}

/** Radix used for expected/checkpoint/assertion values of a top-level signal. */
export function expectedRadixForStimulus(stimulus: Stimulus, name: string, width: number): ExpectedRadix {
  const explicit = stimulus.expectRadix?.[name];
  if (explicit) return explicit;
  const signal = stimulus.signals[name];
  if (signal && (signal.kind === 'timeline' || signal.kind === 'sequence') && signal.radix) return signal.radix;
  return 'auto';
}

export interface StimulusCheckpoint {
  time: number;
  expect: Record<string, string>;
}

export interface StimulusAssertion {
  time: number;
  signal: string;
  op: '==' | '!=';
  value: string;
  /** Optional editing radix for this assertion value. */
  radix?: StimulusRadix;
}

export interface Stimulus {
  version: 1;
  top: string;
  stopTime: number;
  /** Keyed by input port name. Output/inout ports are not driven. */
  signals: Record<string, StimulusSignal>;
  /** Optional expected values keyed by output port name. */
  expect?: Record<string, string>;
  /** Optional editing radix for expected values keyed by port name. */
  expectRadix?: Record<string, StimulusRadix>;
  /** Optional time-stamped expected output checkpoints. */
  checks?: StimulusCheckpoint[];
  /** Optional time-stamped assertions on top-level input/output signals. */
  assertions?: StimulusAssertion[];
  /** Optional top-module parameter overrides passed via #(.NAME(value)). */
  params?: Record<string, string>;
}

export function defaultRandomSignal(): Extract<StimulusSignal, { kind: 'random' }> {
  return { kind: 'random', seed: 1, interval: 10, mode: 'uniform' };
}

export function defaultSequenceSignal(width = 1): Extract<StimulusSignal, { kind: 'sequence' }> {
  const w = Math.max(1, Math.trunc(width));
  return { kind: 'sequence', step: 10, values: w === 1 ? ['0', '1'] : ['0'.repeat(w)] };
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
      out.signals[port.name] = {
        kind: 'timeline',
        events: events.length ? events : [{ time: 0, value: '0'.repeat(Math.max(1, port.width)) }],
        ...(isStimulusRadix(s.radix) ? { radix: s.radix } : {}),
      };
    } else if (s.kind === 'sequence') {
      const values = Array.isArray(s.values)
        ? s.values
          .filter(v => typeof v === 'string')
          .map(v => (v as string).trim().toLowerCase())
          .filter(v => v !== '')
        : [];
      out.signals[port.name] = {
        kind: 'sequence',
        step: typeof s.step === 'number' && Number.isFinite(s.step) ? s.step : 10,
        values: values.length ? values : ['0'.repeat(Math.max(1, port.width))],
        ...(isStimulusRadix(s.radix) ? { radix: s.radix } : {}),
      };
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
  const rawExpectRadix = (input.expectRadix && typeof input.expectRadix === 'object' && !Array.isArray(input.expectRadix))
    ? input.expectRadix as Record<string, unknown> : {};
  const expectRadix: Record<string, StimulusRadix> = {};
  for (const port of ports) {
    if (port.direction === 'output' && isStimulusRadix(rawExpectRadix[port.name])) {
      expectRadix[port.name] = rawExpectRadix[port.name] as StimulusRadix;
    }
  }
  if (Object.keys(expectRadix).length) out.expectRadix = expectRadix;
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
  const rawAssertions = Array.isArray(input.assertions) ? input.assertions : [];
  if (rawAssertions.length) {
    const assertions: StimulusAssertion[] = [];
    for (const rawAssertion of rawAssertions) {
      if (!rawAssertion || typeof rawAssertion !== 'object') continue;
      const a = rawAssertion as Record<string, unknown>;
      if (typeof a.time !== 'number' || !Number.isFinite(a.time)) continue;
      if (typeof a.signal !== 'string' || !a.signal.trim()) continue;
      const signalName = a.signal.trim();
      const port = ports.find(p => p.name === signalName && p.direction !== 'inout');
      if (!port) continue;
      if (a.op !== '==' && a.op !== '!=') continue;
      if (typeof a.value !== 'string' || !a.value.trim()) continue;
      assertions.push({
        time: a.time,
        signal: signalName,
        op: a.op,
        value: a.value.trim(),
        ...(isStimulusRadix(a.radix) ? { radix: a.radix } : {}),
      });
    }
    if (assertions.length) out.assertions = assertions;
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

/** Parse a stimulus bus value into a width-bit binary string (0/1/x/z).
 * Accepts explicit 0x/0b/0o/0d prefixes; unprefixed input follows the selected radix
 * (boolean true = hex for legacy callers, false = binary).
 */
export function parseStimulusBits(rawInput: string, width: number, prefer: StimulusRadixPreference = false): string {
  if (!Number.isInteger(width) || width <= 0) throw new Error(`位宽无效：${width}`);
  let raw = rawInput.trim().replace(/[\s_:]+/g, '');
  if (!raw) throw new Error('值不能为空');
  let radix: StimulusRadix = typeof prefer === 'string' ? prefer : prefer ? 'hex' : 'bin';
  if (/^0x/i.test(raw)) { radix = 'hex'; raw = raw.slice(2); }
  else if (/^0b/i.test(raw)) { radix = 'bin'; raw = raw.slice(2); }
  else if (/^0o/i.test(raw)) { radix = 'oct'; raw = raw.slice(2); }
  else if (/^0d/i.test(raw)) { radix = 'dec'; raw = raw.slice(2); }
  if (!raw) throw new Error('值不能为空');
  let bits = '';
  if (radix === 'bin') {
    if (!/^[01xz]+$/i.test(raw)) throw new Error('二进制值只能包含 0/1/x/z');
    bits = raw.toLowerCase();
  } else if (radix === 'hex') {
    if (!/^[0-9a-fxz]+$/i.test(raw)) throw new Error('十六进制值只能包含 0-9/a-f/x/z');
    for (const ch of raw.toLowerCase()) {
      if (ch === 'x') bits += 'xxxx';
      else if (ch === 'z') bits += 'zzzz';
      else bits += Number.parseInt(ch, 16).toString(2).padStart(4, '0');
    }
  } else if (radix === 'oct') {
    if (!/^[0-7xz]+$/i.test(raw)) throw new Error('八进制值只能包含 0-7/x/z');
    for (const ch of raw.toLowerCase()) {
      if (ch === 'x') bits += 'xxx';
      else if (ch === 'z') bits += 'zzz';
      else bits += Number.parseInt(ch, 8).toString(2).padStart(3, '0');
    }
  } else {
    if (raw.length > 1024) throw new Error('十进制值过长');
    if (/^[xz]$/i.test(raw)) bits = raw.toLowerCase().repeat(width);
    else {
      if (!/^[0-9]+$/.test(raw)) throw new Error('十进制值只能包含 0-9（x/z 可表示全未知）');
      const value = BigInt(raw);
      if (value >= (1n << BigInt(width))) throw new Error(`值超出端口位宽 ${width}`);
      bits = value.toString(2).padStart(width, '0');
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

/** Format a stimulus bus value for display/editing in the selected radix. */
export function formatStimulusBits(bits: string, width: number, prefer: StimulusRadixPreference = false): string {
  const radix: StimulusRadix = typeof prefer === 'string' ? prefer : prefer ? 'hex' : 'bin';
  if (radix === 'bin') return bits.toLowerCase();
  if (radix === 'dec') {
    if (/^[01]+$/.test(bits)) return BigInt(`0b${bits}`).toString(10);
    if (/^x+$/i.test(bits)) return 'x';
    if (/^z+$/i.test(bits)) return 'z';
    return bits.toLowerCase();
  }
  const groupSize = radix === 'hex' ? 4 : 3;
  let padded = bits.toLowerCase();
  const rem = padded.length % groupSize;
  if (rem) padded = '0'.repeat(groupSize - rem) + padded;
  let out = '';
  for (let i = 0; i < padded.length; i += groupSize) {
    const chunk = padded.slice(i, i + groupSize);
    if (/^[01]+$/.test(chunk)) {
      out += Number.parseInt(chunk, 2).toString(radix === 'hex' ? 16 : 8).toUpperCase();
    } else if (/^x+$/.test(chunk)) {
      out += 'X';
    } else if (/^z+$/.test(chunk)) {
      out += 'Z';
    } else {
      return `0b${bits.toLowerCase()}`;
    }
  }
  if (radix === 'hex') return `0x${out.padStart(Math.ceil(width / 4), '0')}`;
  return `0o${out.padStart(Math.ceil(width / 3), '0')}`;
}

/** Infer an editing radix from an existing expected value string. */
export function inferExpectedRadix(rawInput: string | undefined, width: number): StimulusRadix {
  const raw = (rawInput ?? '').trim().replace(/[\s_:]+/g, '');
  if (!raw) return defaultStimulusRadix(width);
  if (/^0x/i.test(raw)) return 'hex';
  if (/^0b/i.test(raw)) return 'bin';
  if (/^0o/i.test(raw)) return 'oct';
  if (/^0d/i.test(raw)) return 'dec';
  if (/^[01xz?]+$/i.test(raw) && raw.length === width) return 'bin';
  return 'hex';
}

/** Format a parsed expected value/mask in the chosen radix when possible. */
export function formatExpectedSpec(spec: ParsedExpected, width: number, radix: StimulusRadix): string {
  const allCompare = /^1+$/.test(spec.mask);
  if (allCompare) return formatStimulusBits(spec.bits, width, radix);
  if (radix === 'bin') {
    let out = '';
    for (let i = 0; i < width; i += 1) out += spec.mask[i] === '1' ? spec.bits[i] : '?';
    return `0b${out}`;
  }
  const groupSize = radix === 'hex' ? 4 : radix === 'oct' ? 3 : 0;
  if (groupSize) {
    const pad = (groupSize - (width % groupSize)) % groupSize;
    const bits = '0'.repeat(pad) + spec.bits;
    const mask = '1'.repeat(pad) + spec.mask;
    let out = '';
    for (let i = 0; i < bits.length; i += groupSize) {
      const b = bits.slice(i, i + groupSize);
      const m = mask.slice(i, i + groupSize);
      if (/^1+$/.test(m)) out += Number.parseInt(b, 2).toString(radix === 'hex' ? 16 : 8).toUpperCase();
      else if (/^0+$/.test(m)) out += 'X';
      else return formatExpectedSpec(spec, width, 'bin');
    }
    return radix === 'hex' ? `0x${out}` : `0o${out}`;
  }
  return formatExpectedSpec(spec, width, 'bin');
}

/* ------------------------------------------------------------------ */
/* Pure timeline / live-simulation helpers                             */
/* ------------------------------------------------------------------ */

export const STIMULUS_SVG_WIDTH = 720;
export const STIMULUS_SVG_HEIGHT = 116;
export const STIMULUS_SVG_PAD_LEFT = 26;
export const STIMULUS_SVG_PAD_RIGHT = 12;
export const TIMELINE_DRAG_SNAP_NS = 0.1;
export const TIMELINE_DRAG_COARSE_SNAP_NS = 0.5;
/** Generated testbenches use `timescale 1ns/1ps, so vvp ticks are 1 ps. */
export const STIMULUS_TB_TICKS_PER_NS = 1000;

export function stimulusSvgPlotWidth(): number {
  return STIMULUS_SVG_WIDTH - STIMULUS_SVG_PAD_LEFT - STIMULUS_SVG_PAD_RIGHT;
}

export function clampTimelineTime(time: number, stopTimeInput: number): number {
  const stop = Number.isFinite(stopTimeInput) && stopTimeInput > 0 ? roundTime(stopTimeInput) : 100;
  if (!Number.isFinite(time)) return 0;
  return Math.max(0, Math.min(stop, roundTime(time)));
}

/** Snap a raw timeline time to a fine grid and clamp it to [0, stopTime]. */
export function snapTimelineTime(rawNs: number, stopTimeInput: number, snapNs = TIMELINE_DRAG_SNAP_NS): number {
  const stop = Number.isFinite(stopTimeInput) && stopTimeInput > 0 ? roundTime(stopTimeInput) : 100;
  const snap = Number.isFinite(snapNs) && snapNs > 0 ? snapNs : TIMELINE_DRAG_SNAP_NS;
  if (!Number.isFinite(rawNs)) return 0;
  const snapped = roundTime(Math.round(rawNs / snap) * snap);
  return Math.max(0, Math.min(stop, Object.is(snapped, -0) ? 0 : snapped));
}

export function timelineSvgXForTime(time: number, stopTimeInput: number): number {
  const stop = Number.isFinite(stopTimeInput) && stopTimeInput > 0 ? roundTime(stopTimeInput) : 100;
  const clamped = Number.isFinite(time) ? Math.max(0, Math.min(stop, time)) : 0;
  return STIMULUS_SVG_PAD_LEFT + (clamped / stop) * stimulusSvgPlotWidth();
}

export function timelineSvgTimeForX(svgX: number, stopTimeInput: number): number {
  const stop = Number.isFinite(stopTimeInput) && stopTimeInput > 0 ? roundTime(stopTimeInput) : 100;
  if (!Number.isFinite(svgX)) return 0;
  const ratio = (svgX - STIMULUS_SVG_PAD_LEFT) / stimulusSvgPlotWidth();
  if (ratio <= 0) return 0;
  if (ratio >= 1) return stop;
  return roundTime(ratio * stop);
}

/** Map a DOM client X coordinate inside the rendered SVG to a timeline time (ns). */
export function timelineSvgTimeFromClientX(
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  stopTimeInput: number,
): number {
  if (!Number.isFinite(rectWidth) || rectWidth <= 0) return 0;
  const svgX = ((clientX - rectLeft) / rectWidth) * STIMULUS_SVG_WIDTH;
  return timelineSvgTimeForX(svgX, stopTimeInput);
}

/** Compute the snapped target time while dragging a timeline marker. */
export function timelineDragTargetTime(
  startTime: number,
  startClientX: number,
  clientX: number,
  rectLeft: number,
  rectWidth: number,
  stopTimeInput: number,
  snapNs = TIMELINE_DRAG_SNAP_NS,
): number {
  if (!Number.isFinite(rectWidth) || rectWidth <= 0) return clampTimelineTime(startTime, stopTimeInput);
  const startAtPointer = timelineSvgTimeFromClientX(startClientX, rectLeft, rectWidth, stopTimeInput);
  const currentAtPointer = timelineSvgTimeFromClientX(clientX, rectLeft, rectWidth, stopTimeInput);
  return snapTimelineTime(startTime + (currentAtPointer - startAtPointer), stopTimeInput, snapNs);
}

/**
 * Find a free snapped time near `requestedTime` for a timeline event.
 * `ignoreIndex` excludes the event being dragged (pass -1 when inserting).
 * Returns null only when every grid slot within [0, stop] is already occupied.
 */
export function findFreeTimelineTime(
  events: readonly { time: number }[],
  requestedTime: number,
  stopTimeInput: number,
  snapNs = TIMELINE_DRAG_SNAP_NS,
  ignoreIndex = -1,
): number | null {
  const stop = Number.isFinite(stopTimeInput) && stopTimeInput > 0 ? roundTime(stopTimeInput) : 100;
  const snap = Number.isFinite(snapNs) && snapNs > 0 ? snapNs : TIMELINE_DRAG_SNAP_NS;
  const occupied = new Set<number>();
  events.forEach((event, index) => {
    if (index === ignoreIndex) return;
    if (Number.isFinite(event.time)) occupied.add(roundTime(event.time));
  });
  const snapped = snapTimelineTime(requestedTime, stop, snap);
  if (!occupied.has(snapped)) return snapped;
  const maxSteps = Math.ceil(stop / snap) + 1;
  for (let delta = 1; delta <= maxSteps; delta += 1) {
    const forward = roundTime(snapped + delta * snap);
    if (forward <= stop + 1e-9) {
      const candidate = Math.min(stop, roundTime(forward));
      if (!occupied.has(candidate)) return candidate;
    }
    const backward = roundTime(snapped - delta * snap);
    if (backward >= -1e-9) {
      const candidate = Math.max(0, roundTime(backward));
      if (!occupied.has(candidate)) return candidate;
    }
  }
  return null;
}

export function timelineValueAtTime(
  events: readonly { time: number; value: string }[],
  timeNs: number,
): string | null {
  const sorted = events
    .filter(event => Number.isFinite(event.time) && event.time >= 0 && typeof event.value === 'string')
    .slice()
    .sort((a, b) => a.time - b.time);
  if (!sorted.length) return null;
  const t = Number.isFinite(timeNs) ? Math.max(0, timeNs) : 0;
  let current = sorted[0].value.toLowerCase();
  for (const event of sorted) {
    if (roundTime(event.time) <= t + 1e-9) current = event.value.toLowerCase();
    else break;
  }
  return current;
}

/** Value to insert when clicking a timeline: toggle 1-bit 0/1, otherwise copy current. */
export function timelineNewEventValue(
  events: readonly { time: number; value: string }[],
  width: number,
  timeNs: number,
): string {
  const w = Math.max(1, Math.trunc(width));
  const current = timelineValueAtTime(events, timeNs);
  if (w === 1) {
    if (current === '0') return '1';
    if (current === '1') return '0';
    if (current && current.length === 1) return current;
    return '0';
  }
  if (current && current.length === w) return current;
  return '0'.repeat(w);
}

function lcgStep(seed: number): number {
  return ((Math.imul(69069, seed) + 1) >>> 0) | 0;
}

/** Apply the LCG seed update `n` times using affine exponentiation mod 2^32. */
function lcgAfter(seed: number, count: number): number {
  let x = seed >>> 0;
  let n = Math.max(0, Math.trunc(count));
  let a = 69069;
  let c = 1;
  let resA = 1;
  let resC = 0;
  while (n > 0) {
    if (n % 2 === 1) {
      const nextC = (Math.imul(a, resC) + c) >>> 0;
      const nextA = Math.imul(a, resA) >>> 0;
      resA = nextA;
      resC = nextC;
    }
    const nextC = (Math.imul(a, c) + c) >>> 0;
    const nextA = Math.imul(a, a) >>> 0;
    a = nextA;
    c = nextC;
    n = Math.floor(n / 2);
  }
  return (((Math.imul(resA, x) + resC) >>> 0) | 0);
}

/** Seed state before the draw at zero-based `drawIndex`, matching Icarus `$random(seed)`. */
function seedBeforeRandomDraw(initialSeed: number, drawIndex: number): number {
  const seed = initialSeed | 0;
  if (drawIndex <= 0) return seed;
  if (seed === 0) {
    const afterFirst = lcgStep(259341593);
    return lcgAfter(afterFirst, drawIndex - 1);
  }
  return lcgAfter(seed, drawIndex);
}

/** Single 32-bit Icarus Verilog `$random(seed)` draw (IEEE 1364 uniform algorithm). */
function icarusRandomDraw(state: { seed: number }): number {
  let oldseed = state.seed | 0;
  if (oldseed === 0) oldseed = 259341593;
  const newseed = ((Math.imul(69069, oldseed) + 1) >>> 0) >>> 0;
  state.seed = newseed | 0;
  const d = 0.00000011920928955078125;
  const a = -2147483648;
  const b = 2147483647;
  let c = 1.0 + (newseed >>> 9) * d;
  c = c + c * d;
  c = ((b - a) * (c - 1.0)) + a;
  let r = (c + 2147483648.0) / 4294967295.0;
  r = r * 4294967296.0 - 2147483648.0;
  const out = r >= 0 ? Math.trunc(r) : Math.trunc(r - 1);
  return out | 0;
}

function randomBitsFromState(state: { seed: number }, width: number): string {
  let bits = '';
  let remaining = Math.max(1, Math.trunc(width));
  while (remaining > 0) {
    const draw = icarusRandomDraw(state) >>> 0;
    const take = Math.min(32, remaining);
    const chunk = take === 32
      ? draw.toString(2).padStart(32, '0')
      : (draw & ((1 << take) - 1)).toString(2).padStart(take, '0');
    bits = chunk + bits;
    remaining -= take;
  }
  return bits;
}

function xorBitStrings(a: string, b: string): string {
  const width = Math.max(a.length, b.length);
  const pa = a.padStart(width, '0');
  const pb = b.padStart(width, '0');
  let out = '';
  for (let i = 0; i < width; i += 1) out += pa[i] === pb[i] ? '0' : '1';
  return out;
}

const MAX_RANDOM_TOGGLE_STEPS = 200000;

/** Clip generated 32-bit integer bits to the port width (Verilog assignment truncation). */
function clipBits(bits: string, width: number): string {
  if (bits.length === width) return bits;
  if (bits.length > width) return bits.slice(bits.length - width);
  return '0'.repeat(width - bits.length) + bits;
}

/**
 * Deterministic value of an input stimulus at `timeNs` (nanoseconds), as a
 * binary string of the port width. Matches the generated testbench behavior
 * (clock phase/duty, timeline events, sequence stepping, Icarus `$random`).
 * Returns null when the signal cannot be evaluated.
 */
export function stimulusValueAtTime(signal: StimulusSignal, port: PortInfo, timeNs: number): string | null {
  const width = Math.max(1, Math.trunc(port.width));
  const t = Number.isFinite(timeNs) ? Math.max(0, timeNs) : 0;
  if (signal.kind === 'timeline') {
    const value = timelineValueAtTime(signal.events, t);
    if (value === null) return null;
    return value.length === width ? value : clipBits(value, width);
  }
  if (signal.kind === 'sequence') {
    const step = roundTime(signal.step);
    if (!Number.isFinite(step) || step < 0.001 || !Array.isArray(signal.values) || !signal.values.length) return null;
    const index = Math.floor((t + 1e-9) / step) % signal.values.length;
    const value = String(signal.values[index] ?? '').toLowerCase();
    return value.length === width ? value : clipBits(value, width);
  }
  if (signal.kind === 'clock') {
    if (width !== 1) return null;
    const period = roundTime(signal.period);
    const phase = roundTime(signal.phase);
    if (!Number.isFinite(period) || period < 0.002 || !Number.isFinite(phase) || phase < 0) return null;
    const high = roundTime(period * signal.duty / 100);
    const low = roundTime(period - period * signal.duty / 100);
    if (high < 0.001 || low < 0.001) return null;
    const initial = signal.initial === '1';
    if (t + 1e-9 < phase) return initial ? '1' : '0';
    const u = Math.max(0, t - phase);
    let within = u % period;
    if (within < 0 || period - within < 1e-9) within = 0;
    if (initial) return within + 1e-9 < high ? '1' : '0';
    return within + 1e-9 < low ? '0' : '1';
  }
  if (signal.kind === 'random') {
    const interval = roundTime(signal.interval);
    if (!Number.isFinite(interval) || interval < 0.001 || !Number.isFinite(signal.seed)) return null;
    const stepIndex = Math.floor((t + 1e-9) / interval);
    const initialSeed = Math.trunc(signal.seed) | 0;
    if (signal.mode === 'toggle') {
      if (stepIndex > MAX_RANDOM_TOGGLE_STEPS) return null;
      let bits = '0'.repeat(width);
      const state = { seed: initialSeed };
      for (let i = 1; i <= stepIndex; i += 1) {
        bits = xorBitStrings(bits, randomBitsFromState(state, width));
      }
      return bits;
    }
    const state = { seed: seedBeforeRandomDraw(initialSeed, stepIndex) };
    return randomBitsFromState(state, width);
  }
  return null;
}

export function simTicksToNs(ticks: number, ticksPerNs = STIMULUS_TB_TICKS_PER_NS): number {
  if (!Number.isFinite(ticks)) return 0;
  const scale = Number.isFinite(ticksPerNs) && ticksPerNs > 0 ? ticksPerNs : STIMULUS_TB_TICKS_PER_NS;
  return roundTime(ticks / scale);
}

/** Resolve a stimulus port to the top-level testbench variable in the debug tree. */
export function findSimSignalName(
  tbModuleName: string,
  portName: string,
  varNames: Iterable<string>,
): string | null {
  const names = varNames instanceof Set ? varNames : new Set(varNames);
  if (!portName) return null;
  const qualified = tbModuleName ? `${tbModuleName}.${portName}` : portName;
  if (names.has(qualified)) return qualified;
  if (names.has(portName)) return portName;
  return null;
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
export function parseExpectedSpec(rawInput: string, width: number, radixPreference: ExpectedRadix = 'auto'): ParsedExpected {
  if (!Number.isInteger(width) || width <= 0) throw new Error(`位宽无效：${width}`);
  let raw = rawInput.trim().replace(/[\s_:]+/g, '');
  if (!raw) throw new Error('期望值为空');
  let mode: StimulusRadix;
  if (/^0x/i.test(raw)) { mode = 'hex'; raw = raw.slice(2); }
  else if (/^0b/i.test(raw)) { mode = 'bin'; raw = raw.slice(2); }
  else if (/^0o/i.test(raw)) { mode = 'oct'; raw = raw.slice(2); }
  else if (/^0d/i.test(raw)) { mode = 'dec'; raw = raw.slice(2); }
  else if (radixPreference !== 'auto') mode = radixPreference;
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
  } else if (mode === 'hex') {
    if (!/^[0-9a-fxz?]+$/i.test(raw)) throw new Error('十六进制期望值只能包含 0-9/a-f/x/z/?');
    for (const ch of raw.toLowerCase()) {
      if (ch === 'x' || ch === 'z' || ch === '?') { bits += '0000'; mask += '0000'; }
      else { bits += hexToExpectedBits(ch); mask += '1111'; }
    }
  } else if (mode === 'oct') {
    if (!/^[0-7xz?]+$/i.test(raw)) throw new Error('八进制期望值只能包含 0-7/x/z/?');
    for (const ch of raw.toLowerCase()) {
      if (ch === 'x' || ch === 'z' || ch === '?') { bits += '000'; mask += '000'; }
      else { bits += Number.parseInt(ch, 8).toString(2).padStart(3, '0'); mask += '111'; }
    }
  } else {
    if (raw.length > 1024) throw new Error('十进制期望值过长');
    if (/^[xz?]+$/i.test(raw)) { bits = '0'.repeat(width); mask = '0'.repeat(width); }
    else {
      if (!/^[0-9]+$/.test(raw)) throw new Error('十进制期望值只能包含 0-9（x/z/? 可表示全部忽略）');
      const value = BigInt(raw);
      if (value >= (1n << BigInt(width))) throw new Error(`期望值超出端口位宽 ${width}`);
      bits = value.toString(2).padStart(width, '0');
      mask = '1'.repeat(width);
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
    } else if (signal.kind === 'sequence') {
      if (!Number.isFinite(signal.step) || roundTime(signal.step) < 0.001) {
        errors.push(`序列「${port.name}」步长必须不小于 0.001 ns`);
      } else if (signal.step > 1e9) {
        errors.push(`序列「${port.name}」步长过大`);
      }
      if (!Array.isArray(signal.values) || !signal.values.length) {
        errors.push(`序列「${port.name}」至少需要一个值`);
      } else {
        signal.values.forEach((value, index) => {
          if (typeof value !== 'string' || value.length !== port.width || !/^[01xz]+$/.test(value)) {
            errors.push(`序列「${port.name}」第 ${index + 1} 个值必须是 ${port.width} 位二进制（可含 x/z）`);
          }
        });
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
      parseExpectedSpec(raw, port.width, expectedRadixForStimulus(stimulus, port.name, port.width));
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
          parseExpectedSpec(raw, outputPort.width, expectedRadixForStimulus(stimulus, outputPort.name, outputPort.width));
        } catch (error) {
          errors.push(`检查点 ${formatNs(checkTime)} ns 的输出端口「${portName}」期望值无效：${(error as Error).message}`);
        }
      }
    });
  }
  const signalPortByName = new Map(
    ports.filter(p => p.direction === 'input' || p.direction === 'output').map(p => [p.name, p] as const),
  );
  if (stimulus.assertions !== undefined && !Array.isArray(stimulus.assertions)) {
    errors.push('断言配置必须为数组');
  } else {
    const seenAssertionKeys = new Set<string>();
    (stimulus.assertions ?? []).forEach((assertion, index) => {
      if (!assertion || typeof assertion !== 'object') {
        errors.push(`第 ${index + 1} 个断言格式无效`);
        return;
      }
      if (!Number.isFinite(assertion.time)) {
        errors.push(`第 ${index + 1} 个断言时间无效`);
        return;
      }
      const assertTime = roundTime(assertion.time);
      if (assertTime < 0 || assertTime > stop + 1e-9) {
        errors.push(`断言时间 ${formatNs(assertTime)} ns 超出范围（0 到 ${formatNs(stop)} ns）`);
      }
      const key = `${assertTime}:${assertion.signal}`;
      if (seenAssertionKeys.has(key)) {
        errors.push(`断言时间 ${formatNs(assertTime)} ns 的信号「${assertion.signal}」重复`);
      }
      seenAssertionKeys.add(key);
      if (typeof assertion.signal !== 'string' || !assertion.signal.trim()) {
        errors.push(`断言 ${formatNs(assertTime)} ns 缺少信号名`);
        return;
      }
      const signalPort = signalPortByName.get(assertion.signal);
      if (!signalPort) {
        errors.push(`断言 ${formatNs(assertTime)} ns 的信号「${assertion.signal}」无效（仅支持顶层输入/输出端口）`);
        return;
      }
      if (assertion.op !== '==' && assertion.op !== '!=') {
        errors.push(`断言 ${formatNs(assertTime)} ns 的信号「${assertion.signal}」比较操作符无效`);
      }
      if (typeof assertion.value !== 'string' || !assertion.value.trim()) {
        errors.push(`断言 ${formatNs(assertTime)} ns 的信号「${assertion.signal}」期望值为空`);
        return;
      }
      try {
        parseExpectedSpec(assertion.value, signalPort.width, assertion.radix ?? expectedRadixForStimulus(stimulus, signalPort.name, signalPort.width));
      } catch (error) {
        errors.push(`断言 ${formatNs(assertTime)} ns 的信号「${assertion.signal}」期望值无效：${(error as Error).message}`);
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
  kind: 'exp' | 'chk' | 'assert';
  status: 'PASS' | 'FAIL';
  /** Checkpoint / assertion time in ns. */
  time?: number;
  port: string;
  expected?: string;
  actual?: string;
  /** Assertion operator (only for kind === 'assert'). */
  op?: '==' | '!=';
}

/** Parse a `@@STIMEXP`, `@@STIMCHK` or `@@STIMASSERT` marker emitted by a generated testbench. */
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
  const asrt = /^@@STIMASSERT\s+(PASS|FAIL)\s+(\S+)\s+(\S+)\s+(==|!=)\s+(\S+)(?:\s+(\S+))?$/.exec(trimmed);
  if (asrt) {
    const time = Number(asrt[2]);
    if (!Number.isFinite(time)) return null;
    return {
      kind: 'assert',
      status: asrt[1] as 'PASS' | 'FAIL',
      time,
      port: asrt[3],
      op: asrt[4] as '==' | '!=',
      expected: asrt[5],
      actual: asrt[6],
    };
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
 * Timeline markers expose data attributes for interactive drag / click
 * editing in the renderer; keyboard focus is supported through tabindex.
 */
export function renderStimulusTimelineSvg(
  signal: StimulusSignal,
  port: PortInfo,
  stopTimeInput: number,
  options: { interactiveTimeline?: boolean } = {},
): string {
  const stop = Number.isFinite(stopTimeInput) && stopTimeInput > 0 ? roundTime(stopTimeInput) : 100;
  const width = STIMULUS_SVG_WIDTH;
  const height = STIMULUS_SVG_HEIGHT;
  const padL = STIMULUS_SVG_PAD_LEFT;
  const padR = STIMULUS_SVG_PAD_RIGHT;
  const waveTop = 26;
  const waveH = 44;
  const topLine = waveTop + 4;
  const botLine = waveTop + waveH - 4;
  const axisY = 82;
  const xFor = (t: number) => timelineSvgXForTime(t, stop);
  const coord = (v: number) => (Number.isFinite(v) ? String(Math.round(v * 10) / 10) : '0');
  const interactive = options.interactiveTimeline !== false;
  const parts: string[] = [];
  const className = signal.kind === 'timeline' && interactive ? ' class="stim-timeline-svg" data-interactive="1"' : ' class="stim-timeline-svg"';
  parts.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}"${className} role="img" aria-label="信号 ${xmlEscape(port.name)} 时间线预览">`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" rx="5" fill="#0d141d" stroke="#243548"/>`);

  let title = '';
  if (signal.kind === 'clock') {
    const period = Number.isFinite(signal.period) ? signal.period : 10;
    const phase = Number.isFinite(signal.phase) ? signal.phase : 0;
    title = `时钟 · 周期 ${formatNs(period)} ns · 占空比 ${signal.duty}% · 相位 ${formatNs(phase)} ns · 初始 ${signal.initial}`;
  } else if (signal.kind === 'random') {
    const interval = Number.isFinite(signal.interval) ? signal.interval : 10;
    title = `随机 · 种子 ${Number.isFinite(signal.seed) ? signal.seed : 1} · 间隔 ${formatNs(interval)} ns · ${signal.mode === 'toggle' ? '随机翻转' : '均匀随机'}`;
  } else if (signal.kind === 'sequence') {
    const step = Number.isFinite(signal.step) ? signal.step : 10;
    const count = Array.isArray(signal.values) ? signal.values.length : 0;
    title = `序列 · 步长 ${formatNs(step)} ns · ${count} 个值循环`;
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
    || ((signal.kind === 'timeline' || signal.kind === 'random' || signal.kind === 'sequence') && port.width === 1);
  if (showBinaryLevels) {
    parts.push(`<text x="${padL - 6}" y="${topLine + 3}" fill="#6d8199" font-size="9" text-anchor="end" font-family="monospace">1</text>`);
    parts.push(`<text x="${padL - 6}" y="${botLine + 3}" fill="#6d8199" font-size="9" text-anchor="end" font-family="monospace">0</text>`);
  } else if (port.width > 1) {
    parts.push(`<text x="${padL - 6}" y="${waveTop + waveH / 2 + 3}" fill="#6d8199" font-size="8.5" text-anchor="end" font-family="sans-serif">总线</text>`);
  }

  interface Segment { start: number; end: number; value: string; }
  const drawBinarySegments = (segments: Segment[], stroke: string) => {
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
    parts.push(`<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.8" stroke-linejoin="round"/>`);
  };
  const drawBusSegments = (segments: Segment[], stroke: string, fill: string, labelColor: string) => {
    for (const seg of segments) {
      const x1 = xFor(seg.start);
      const x2 = xFor(seg.end);
      const w = Math.max(1, x2 - x1 - 2);
      parts.push(`<rect x="${coord(x1 + 1)}" y="${waveTop + 8}" width="${coord(w)}" height="${waveH - 16}" rx="2" fill="${fill}" stroke="${stroke}" stroke-width="1"/>`);
      if (w >= 16) {
        let label = formatStimulusBits(seg.value, port.width, stimulusSignalRadix(signal, port.width));
        const maxChars = Math.max(1, Math.floor((w - 4) / 5.6));
        if (label.length > maxChars) label = label.slice(0, Math.max(1, maxChars - 1)) + '…';
        parts.push(`<text x="${coord((x1 + x2) / 2)}" y="${waveTop + waveH / 2 + 3}" fill="${labelColor}" font-size="9" text-anchor="middle" font-family="monospace">${xmlEscape(label)}</text>`);
      }
    }
  };

  if (signal.kind === 'timeline') {
    const events = signal.events
      .map((event, index) => ({ index, event }))
      .filter(({ event }) => Number.isFinite(event.time) && event.time >= 0)
      .map(({ index, event }) => ({
        index,
        time: Math.max(0, Math.min(stop, roundTime(event.time))),
        value: typeof event.value === 'string' ? event.value.toLowerCase() : 'x',
      }))
      .sort((a, b) => a.time - b.time || a.index - b.index);
    if (!events.length) {
      parts.push(`<text x="${width / 2}" y="${waveTop + waveH / 2}" fill="#7f93aa" font-size="11" text-anchor="middle" font-family="sans-serif">暂无事件</text>`);
    } else {
      const segments: Segment[] = [];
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
      if (port.width === 1) drawBinarySegments(segments, '#5ae9bd');
      else drawBusSegments(segments, '#3d7f72', 'rgba(90,233,189,0.13)', '#cfe9f4');
      if (interactive) {
        for (const event of events) {
          const x = xFor(event.time);
          const timeText = formatNs(event.time);
          const valueText = event.value;
          const label = `事件 ${timeText} ns，值 ${valueText}；拖动或使用方向键调整时间`;
          parts.push(`<g class="stim-event-marker" data-stim-event-index="${event.index}" data-stim-time="${xmlEscape(timeText)}" data-stim-value="${xmlEscape(valueText)}" tabindex="0" role="button" aria-label="${xmlEscape(label)}">`
            + `<circle cx="${coord(x)}" cy="${waveTop + 3}" r="4" fill="#5ae9bd" stroke="#0d141d" stroke-width="1.5"/>`
            + `<title>${xmlEscape(label)}</title></g>`);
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
  } else if (signal.kind === 'sequence') {
    const step = roundTime(signal.step);
    const values = Array.isArray(signal.values) ? signal.values.filter(value => typeof value === 'string') : [];
    if (!Number.isFinite(step) || step < 0.001 || !values.length) {
      parts.push(`<text x="${width / 2}" y="${waveTop + waveH / 2}" fill="#7f93aa" font-size="11" text-anchor="middle" font-family="sans-serif">序列参数无效</text>`);
    } else {
      const totalSteps = Math.max(1, Math.ceil((stop - 1e-9) / step));
      const drawCount = Math.min(totalSteps, 120);
      const segments: Segment[] = [];
      for (let i = 0; i < drawCount; i += 1) {
        const start = roundTime(i * step);
        if (start >= stop) break;
        const end = roundTime(Math.min(stop, (i + 1) * step));
        if (end <= start) continue;
        segments.push({ start, end, value: values[i % values.length].toLowerCase() });
      }
      if (port.width === 1) drawBinarySegments(segments, '#f3b966');
      else drawBusSegments(segments, '#9c7cda', 'rgba(243,185,102,0.12)', '#f5e6c8');
      if (totalSteps > drawCount) {
        parts.push(`<text x="${width - padR - 4}" y="${waveTop + 11}" fill="#7f93aa" font-size="9" text-anchor="end" font-family="sans-serif">共 ${totalSteps} 步（示意前 ${drawCount} 步）</text>`);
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
  const sequencePorts = inputPorts.filter(p => stimulus.signals[p.name]?.kind === 'sequence');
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
        spec: parseExpectedSpec(raw, port.width, expectedRadixForStimulus(stimulus, port.name, port.width)),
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

  interface AssertEntry { time: number; port: PortInfo; op: '==' | '!='; spec: ParsedExpected; msgWire: string; }
  const assertionEntries: AssertEntry[] = [];
  const portByName = new Map(ports.map(port => [port.name, port] as const));
  for (const assertion of stimulus.assertions ?? []) {
    const port = portByName.get(assertion.signal);
    if (!port || port.direction === 'inout') continue;
    assertionEntries.push({
      time: roundTime(assertion.time),
      port,
      op: assertion.op,
      spec: parseExpectedSpec(assertion.value, port.width, assertion.radix ?? expectedRadixForStimulus(stimulus, port.name, port.width)),
      msgWire: `__stim_assert_msg_${assertionEntries.length}`,
    });
  }
  assertionEntries.sort((a, b) => a.time - b.time);
  if (assertionEntries.length) {
    lines.push('');
    lines.push('  // 断言标记格式：@@STIMASSERT PASS|FAIL <time_ns> <signal> <op> <expected> <actual>');
    for (const entry of assertionEntries) {
      const { port, spec } = entry;
      lines.push(`  wire [31:0] ${entry.msgWire};`);
      if (/^1+$/.test(spec.mask)) {
        const op = entry.op === '==' ? '===' : '!==';
        lines.push(`  assign ${entry.msgWire} = (${port.name} ${op} ${literal(port.width, spec.bits)}) ? "PASS" : "FAIL";`);
      } else {
        const maskLiteral = literal(port.width, spec.mask);
        const bitsLiteral = literal(port.width, spec.bits);
        const equality = `((${port.name} & ${maskLiteral}) === (${bitsLiteral} & ${maskLiteral}))`;
        const condition = entry.op === '==' ? equality : `!${equality}`;
        lines.push(`  assign ${entry.msgWire} = ${condition} ? "PASS" : "FAIL";`);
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

  // Sequence stimulus: cycle explicit values every `step` ns.
  for (const port of sequencePorts) {
    const signal = stimulus.signals[port.name];
    if (!signal || signal.kind !== 'sequence') continue;
    const step = roundTime(signal.step);
    const values = signal.values.map(value => value.toLowerCase());
    lines.push('');
    lines.push(`  // 序列信号 ${port.name}：步长 ${formatNs(step)} ns，${values.length} 个值循环`);
    lines.push('  initial begin');
    lines.push(`    ${port.name} = ${literal(port.width, values[0])};`);
    if (values.length > 1) {
      lines.push('    forever begin');
      for (let i = 1; i < values.length; i += 1) {
        lines.push(`      #${formatNs(step)} ${port.name} = ${literal(port.width, values[i])};`);
      }
      lines.push(`      #${formatNs(step)} ${port.name} = ${literal(port.width, values[0])};`);
      lines.push('    end');
    }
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
  const checksAt = new Map<number, CheckEntry[]>();
  for (const entry of checkpointEntries) {
    const list = checksAt.get(entry.time) ?? [];
    list.push(entry);
    checksAt.set(entry.time, list);
  }
  const assertsAt = new Map<number, AssertEntry[]>();
  for (const entry of assertionEntries) {
    const list = assertsAt.get(entry.time) ?? [];
    list.push(entry);
    assertsAt.set(entry.time, list);
  }
  // Merge timeline stimulus events, output checkpoints and assertions chronologically.
  const mergedTimes = [...new Set<number>([...eventsAt.keys(), ...checksAt.keys(), ...assertsAt.keys()])]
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
  const emitAssertStrobe = (time: number, entry: AssertEntry) => {
    lines.push(`    $strobe("@@STIMASSERT %0s ${formatNs(time)} ${entry.port.name} ${entry.op} ${entry.spec.bits} %b", ${entry.msgWire}, ${entry.port.name});`);
  };
  for (const entry of checksAt.get(0) ?? []) emitCheckStrobe(0, entry);
  for (const entry of assertsAt.get(0) ?? []) emitAssertStrobe(0, entry);
  for (const time of mergedTimes) {
    const delta = roundTime(time - lastTime);
    lines.push(`    #${formatNs(Math.max(delta, 0.001))};`);
    for (const { port, value } of eventsAt.get(time) ?? []) {
      lines.push(`    ${port.name} = ${literal(port.width, value)};`);
    }
    for (const entry of checksAt.get(time) ?? []) emitCheckStrobe(time, entry);
    for (const entry of assertsAt.get(time) ?? []) emitAssertStrobe(time, entry);
    lastTime = time;
  }
  const remaining = roundTime(stop - lastTime);
  const expect = stimulus.expect ?? {};
  const checkedOutputs = ports
    .filter(port => port.direction === 'output' && typeof expect[port.name] === 'string' && expect[port.name].trim() !== '')
    .map(port => ({ port, spec: parseExpectedSpec(expect[port.name], port.width, expectedRadixForStimulus(stimulus, port.name, port.width)) }));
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
