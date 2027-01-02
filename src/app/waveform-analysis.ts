/*
 * Pure helpers shared by the waveform viewer and unit tests:
 * saved signal-group metadata, row reordering, dense-drawing change counting
 * and cursor-range statistics.
 */
import {
  normalizeBits, valueAtTime,
  type Radix, type VcdChange, type VcdData, type VcdVar,
} from './vcd';

export interface WaveGroupEntry {
  /** Hierarchical base signal path (without range suffix). */
  path: string;
  radix?: Radix;
  fullWidth?: boolean;
}

const RADIX_VALUES: Radix[] = ['bin', 'hex', 'dec', 'sdec', 'oct', 'ascii'];

export function isRadix(value: unknown): value is Radix {
  return typeof value === 'string' && (RADIX_VALUES as string[]).includes(value);
}

/**
 * Normalize a saved signal group entry list.
 * Accepts both the legacy string[] format and the metadata object format;
 * order is preserved and duplicate/missing paths are ignored.
 */
export function normalizeWaveGroupEntries(value: unknown): WaveGroupEntry[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: WaveGroupEntry[] = [];
  for (const item of value) {
    let path = '';
    let radix: Radix | undefined;
    let fullWidth: boolean | undefined;
    if (typeof item === 'string') {
      path = item.trim();
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const raw = item as Record<string, unknown>;
      path = typeof raw.path === 'string' ? raw.path.trim() : '';
      if (isRadix(raw.radix)) radix = raw.radix;
      if (typeof raw.fullWidth === 'boolean') fullWidth = raw.fullWidth;
    } else {
      continue;
    }
    if (!path || seen.has(path)) continue;
    seen.add(path);
    const entry: WaveGroupEntry = { path };
    if (radix) entry.radix = radix;
    if (fullWidth !== undefined) entry.fullWidth = fullWidth;
    out.push(entry);
  }
  return out;
}

/** Normalize the whole per-project saved-group map from localStorage JSON. */
export function normalizeWaveGroups(raw: unknown): Record<string, WaveGroupEntry[]> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, WaveGroupEntry[]> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    const key = name.trim();
    if (!key) continue;
    const entries = normalizeWaveGroupEntries(value);
    if (entries.length) out[key] = entries;
  }
  return out;
}

/**
 * Move one item to an insertion point expressed in the pre-removal array.
 * Drop-before row i uses insertionIndex=i; drop-after row i uses i+1.
 * Returns the new array and the moved item's final index.
 */
export function reorderByInsertion<T>(
  items: readonly T[],
  from: number,
  insertionIndex: number,
): { items: T[]; index: number } {
  const copy = [...items];
  if (from < 0 || from >= copy.length) return { items: copy, index: -1 };
  const clamped = Math.max(0, Math.min(copy.length, Math.trunc(insertionIndex)));
  const [moved] = copy.splice(from, 1);
  let target = clamped;
  if (from < target) target -= 1;
  target = Math.max(0, Math.min(copy.length, target));
  copy.splice(target, 0, moved);
  return { items: copy, index: target };
}

/** Number of changes strictly inside (start, end), used to pick dense drawing. */
export function countChangesInRange(changes: readonly VcdChange[], start: number, end: number): number {
  if (!changes.length || end <= start) return 0;
  let low = 0;
  let high = changes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (changes[mid].time <= start) low = mid + 1;
    else high = mid;
  }
  let count = 0;
  for (let i = low; i < changes.length; i += 1) {
    if (changes[i].time >= end) break;
    count += 1;
  }
  return count;
}

export interface RangeStatistics {
  startTicks: number;
  endTicks: number;
  durationTicks: number;
  durationPs: number;
  /** Actual value changes within (start, end]. */
  transitions: number;
  startValue: string;
  endValue: string;
  uniqueValues: number;
  scalar: boolean;
  highTicks: number;
  lowTicks: number;
  unknownTicks: number;
  numeric: boolean;
  minBits?: string;
  maxBits?: string;
  averageDecimal?: string;
  realMin?: string;
  realMax?: string;
  realAverage?: string;
}

interface ValueSegment {
  value: string;
  duration: number;
}

function formatDecimal(value: number): string {
  const rounded = Math.round(value * 1e6) / 1e6;
  return String(rounded);
}

function weightedAverageDecimal(sum: bigint, weight: bigint): string {
  if (weight <= 0n) return '0';
  const quotient = sum / weight;
  const remainder = sum % weight;
  if (remainder === 0n) return quotient.toString();
  const fraction = (remainder * 100n) / weight;
  if (fraction === 0n) return quotient.toString();
  return `${quotient}.${fraction.toString().padStart(2, '0').replace(/0+$/, '')}`;
}

/**
 * Compute statistics for one signal over [startTicks, endTicks].
 * 1-bit signals report high/low/unknown durations; known binary buses report
 * unique value count plus min/max/time-weighted average.
 */
export function computeRangeStats(
  data: VcdData,
  v: VcdVar,
  startInput: number,
  endInput: number,
): RangeStatistics {
  const real = data.realIds.has(v.id);
  const changes = data.changes.get(v.id) ?? [];
  const a = Number.isFinite(startInput) ? startInput : 0;
  const b = Number.isFinite(endInput) ? endInput : a;
  const start = Math.max(0, Math.min(a, b));
  const end = Math.max(start, Math.max(a, b));
  const durationTicks = end - start;
  const startValue = valueAtTime(data, v, start);
  const endValue = valueAtTime(data, v, end);

  const normalizeValue = (raw: string): string => {
    if (real || !/^[01xz]+$/i.test(raw)) return raw;
    return normalizeBits(raw.toLowerCase(), v.width);
  };

  const segments: ValueSegment[] = [];
  let transitions = 0;
  let currentValue = startValue;
  let currentStart = start;
  let previousValue = startValue;

  let low = 0;
  let high = changes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (changes[mid].time <= start) low = mid + 1;
    else high = mid;
  }
  for (let i = low; i < changes.length; i += 1) {
    const change = changes[i];
    if (change.time > end) break;
    const nextValue = normalizeValue(change.value);
    if (change.time > currentStart) {
      segments.push({ value: currentValue, duration: change.time - currentStart });
      currentStart = change.time;
    }
    if (nextValue !== previousValue) {
      transitions += 1;
      previousValue = nextValue;
    }
    currentValue = nextValue;
  }
  if (currentStart < end) segments.push({ value: currentValue, duration: end - currentStart });

  const unique = new Set<string>([startValue, endValue]);
  for (const seg of segments) unique.add(seg.value);

  const scalar = !real && v.width <= 1;
  let highTicks = 0;
  let lowTicks = 0;
  let unknownTicks = 0;
  if (scalar) {
    for (const seg of segments) {
      const state = seg.value[0]?.toLowerCase() ?? 'x';
      if (state === '1') highTicks += seg.duration;
      else if (state === '0') lowTicks += seg.duration;
      else unknownTicks += seg.duration;
    }
  }

  const stats: RangeStatistics = {
    startTicks: start,
    endTicks: end,
    durationTicks,
    durationPs: durationTicks * data.timescalePs,
    transitions,
    startValue,
    endValue,
    uniqueValues: unique.size,
    scalar,
    highTicks,
    lowTicks,
    unknownTicks,
    numeric: false,
  };

  if (real) {
    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    let weight = 0;
    let ok = true;
    for (const seg of segments) {
      if (seg.duration <= 0) continue;
      const value = Number(seg.value);
      if (!Number.isFinite(value)) { ok = false; break; }
      min = Math.min(min, value);
      max = Math.max(max, value);
      sum += value * seg.duration;
      weight += seg.duration;
    }
    const endNumber = Number(endValue);
    if (ok && Number.isFinite(endNumber)) {
      min = Math.min(min, endNumber);
      max = Math.max(max, endNumber);
    }
    if (ok && min !== Infinity && max !== -Infinity) {
      stats.numeric = true;
      stats.realMin = formatDecimal(min);
      stats.realMax = formatDecimal(max);
      if (weight > 0) stats.realAverage = formatDecimal(sum / weight);
    }
    return stats;
  }

  if (v.width > 1) {
    let allKnown = /^[01]+$/.test(endValue);
    if (!allKnown) return stats;
    let min: bigint | null = null;
    let max: bigint | null = null;
    let sum = 0n;
    let weight = 0n;
    let averageValid = true;
    for (const seg of segments) {
      if (!/^[01]+$/.test(seg.value)) { allKnown = false; break; }
      if (seg.duration <= 0) continue;
      const value = BigInt('0b' + seg.value);
      if (min === null || value < min) min = value;
      if (max === null || value > max) max = value;
      const scaled = BigInt(Math.max(1, Math.round(seg.duration * 1e6)));
      sum += value * scaled;
      weight += scaled;
    }
    if (!allKnown) return stats;
    const endBig = BigInt('0b' + endValue);
    if (min === null || endBig < min) min = endBig;
    if (max === null || endBig > max) max = endBig;
    if (min === null || max === null || weight <= 0n) averageValid = false;
    if (min !== null && max !== null) {
      const pad = (value: bigint) => value.toString(2).padStart(v.width, '0').slice(-v.width);
      stats.numeric = true;
      stats.minBits = pad(min);
      stats.maxBits = pad(max);
      if (averageValid && weight > 0n) stats.averageDecimal = weightedAverageDecimal(sum, weight);
    }
  }

  return stats;
}
