/*
 * Compare the current simulation VCD against a reference/golden VCD.
 * Pure TypeScript (no DOM/Node dependencies) so it can be unit tested.
 *
 * Signals are matched by hierarchical base path (without range suffix).
 * Times are normalized to picoseconds so files with different VCD timescales
 * can still be compared. The compared interval is the intersection of both
 * files' time ranges.
 */
import {
  VcdParser, formatTimePs, formatValue, normalizeBits, unknownBits,
  type VcdData, type VcdVar,
} from './vcd';

const EPS_PS = 1e-6;

export type SignalCompareStatus = 'match' | 'mismatch' | 'missing' | 'width';

export interface MismatchEpisode {
  /** Time where this mismatch episode starts. */
  startTimePs: number;
  /** Time where the values match again (or the comparison end time). */
  endTimePs: number;
  referenceValue: string;
  currentValue: string;
}

export interface ReferenceMismatchEpisode extends MismatchEpisode {
  path: string;
  displayPath: string;
  real: boolean;
}

export interface SignalComparison {
  path: string;
  displayPath: string;
  referenceDisplayPath?: string;
  status: SignalCompareStatus;
  currentWidth: number;
  referenceWidth?: number;
  real: boolean;
  /** Number of separate intervals where values differ. */
  mismatchCount: number;
  comparedPoints: number;
  firstMismatchTimePs?: number;
  lastMismatchTimePs?: number;
  referenceValue?: string;
  currentValue?: string;
  mismatchEpisodes?: MismatchEpisode[];
  message?: string;
}

export interface ReferenceComparison {
  fileName: string;
  signals: SignalComparison[];
  matchedSignals: number;
  differentSignals: number;
  missingSignals: number;
  widthMismatchSignals: number;
  totalMismatchEpisodes: number;
  /** All mismatch episode starts across signals, sorted by time then path. */
  mismatchEpisodes: ReferenceMismatchEpisode[];
  startTimePs: number;
  endTimePs: number;
  currentEndTimePs: number;
  referenceEndTimePs: number;
  /** True when the two files cover different end times. */
  rangeLimited: boolean;
}

export function parseVcdText(text: string): VcdData {
  const parser = new VcdParser();
  parser.append(text);
  parser.finish();
  return parser.data;
}

function valueAtPs(data: VcdData, v: VcdVar, timePs: number): string {
  const changes = data.changes.get(v.id);
  const real = data.realIds.has(v.id);
  if (!changes || !changes.length) return real ? 'x' : unknownBits(v.width);
  let low = 0;
  let high = changes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (changes[mid].time * data.timescalePs <= timePs + EPS_PS) low = mid + 1;
    else high = mid;
  }
  if (low === 0) return real ? 'x' : unknownBits(v.width);
  const raw = changes[low - 1].value;
  if (real || !/^[01xz]+$/i.test(raw)) return raw;
  return normalizeBits(raw.toLowerCase(), v.width);
}

/** Compare two signal values; real values use numeric tolerance. */
export function signalValuesEqual(a: string, b: string, real: boolean): boolean {
  if (!real) return a === b;
  const na = Number(a);
  const nb = Number(b);
  if (Number.isFinite(na) && Number.isFinite(nb)) {
    return Math.abs(na - nb) <= 1e-12 * Math.max(1, Math.abs(na), Math.abs(nb));
  }
  return a === b;
}

function changeTimesPs(data: VcdData, v: VcdVar, endPs: number): number[] {
  const out: number[] = [];
  for (const change of data.changes.get(v.id) ?? []) {
    const t = change.time * data.timescalePs;
    if (t <= endPs + EPS_PS) out.push(Math.max(0, t));
  }
  return out;
}

function uniqueSortedTimes(times: number[]): number[] {
  const sorted = [...times].sort((a, b) => a - b);
  const out: number[] = [];
  for (const t of sorted) {
    if (!out.length || Math.abs(t - out[out.length - 1]) > EPS_PS) out.push(t);
  }
  return out;
}

/** Format a comparison value compactly (hex for buses, binary for 1-bit signals). */
export function formatCompareValue(value: string | undefined, width: number, real: boolean): string {
  if (value === undefined) return '—';
  if (real) return value;
  return formatValue(value, width, width > 1 ? 'hex' : 'bin');
}

/**
 * Compare the supplied current waveform variables with a reference VCD.
 * Signals only in the current list are reported as missing in the reference.
 */
/**
 * Choose which current variables to compare. By default only added waveform
 * signals are compared; with compareAll enabled, all current variables that
 * also exist in the reference VCD are included (added signals stay included
 * first so missing/width diagnostics are preserved).
 */
export function selectComparisonVars(
  current: VcdData,
  reference: VcdData,
  addedVars: VcdVar[],
  compareAll: boolean,
): VcdVar[] {
  if (!compareAll) return [...addedVars];
  const out: VcdVar[] = [];
  const seen = new Set<string>();
  for (const v of addedVars) {
    if (seen.has(v.path)) continue;
    seen.add(v.path);
    out.push(v);
  }
  for (const v of current.vars) {
    if (seen.has(v.path)) continue;
    if (!reference.varByPath.has(v.path)) continue;
    seen.add(v.path);
    out.push(v);
  }
  return out;
}

export function compareWaveforms(
  current: VcdData,
  reference: VcdData,
  currentVars: VcdVar[],
  fileName = 'reference.vcd',
): ReferenceComparison {
  const currentEndTimePs = Math.max(0, current.maxTime * current.timescalePs);
  const referenceEndTimePs = Math.max(0, reference.maxTime * reference.timescalePs);
  const endTimePs = Math.min(currentEndTimePs, referenceEndTimePs);
  const signals: SignalComparison[] = [];

  for (const curVar of currentVars) {
    const base: SignalComparison = {
      path: curVar.path,
      displayPath: curVar.displayPath,
      status: 'match',
      currentWidth: curVar.width,
      real: current.realIds.has(curVar.id),
      mismatchCount: 0,
      comparedPoints: 0,
    };
    const refVar = reference.varByPath.get(curVar.path);
    if (!refVar) {
      signals.push({ ...base, status: 'missing', message: '参考 VCD 中未找到同名信号' });
      continue;
    }
    base.referenceDisplayPath = refVar.displayPath;
    base.referenceWidth = refVar.width;
    const refReal = reference.realIds.has(refVar.id);
    if (refReal !== base.real || (!base.real && curVar.width !== refVar.width)) {
      signals.push({
        ...base,
        status: 'width',
        message: base.real
          ? '当前为实数信号，参考为位向量'
          : refReal
            ? '当前为位向量，参考为实数信号'
            : `位宽不同（当前 ${curVar.width} 位，参考 ${refVar.width} 位）`,
      });
      continue;
    }

    const times = uniqueSortedTimes([
      0,
      endTimePs,
      ...changeTimesPs(current, curVar, endTimePs),
      ...changeTimesPs(reference, refVar, endTimePs),
    ]);
    let mismatchActive = false;
    let mismatchCount = 0;
    let firstTime: number | undefined;
    let lastTime: number | undefined;
    let firstReference: string | undefined;
    let firstCurrent: string | undefined;
    let activeEpisode: MismatchEpisode | null = null;
    const episodes: MismatchEpisode[] = [];
    for (const t of times) {
      const curValue = valueAtPs(current, curVar, t);
      const refValue = valueAtPs(reference, refVar, t);
      const differs = !signalValuesEqual(curValue, refValue, base.real);
      if (differs) {
        if (!mismatchActive) {
          mismatchCount += 1;
          if (firstTime === undefined) {
            firstTime = t;
            firstReference = refValue;
            firstCurrent = curValue;
          }
          mismatchActive = true;
          activeEpisode = {
            startTimePs: t,
            endTimePs: t,
            referenceValue: refValue,
            currentValue: curValue,
          };
          episodes.push(activeEpisode);
        }
        if (activeEpisode) activeEpisode.endTimePs = t;
        lastTime = t;
      } else {
        if (mismatchActive && activeEpisode) activeEpisode.endTimePs = t;
        mismatchActive = false;
        activeEpisode = null;
      }
    }
    signals.push({
      ...base,
      status: mismatchCount > 0 ? 'mismatch' : 'match',
      mismatchCount,
      comparedPoints: times.length,
      ...(firstTime !== undefined ? { firstMismatchTimePs: firstTime } : {}),
      ...(lastTime !== undefined ? { lastMismatchTimePs: lastTime } : {}),
      ...(firstReference !== undefined ? { referenceValue: firstReference } : {}),
      ...(firstCurrent !== undefined ? { currentValue: firstCurrent } : {}),
      ...(episodes.length ? { mismatchEpisodes: episodes } : {}),
    });
  }

  const matchedSignals = signals.filter(s => s.status === 'match').length;
  const differentSignals = signals.filter(s => s.status === 'mismatch').length;
  const missingSignals = signals.filter(s => s.status === 'missing').length;
  const widthMismatchSignals = signals.filter(s => s.status === 'width').length;
  const totalMismatchEpisodes = signals.reduce((sum, s) => sum + s.mismatchCount, 0);
  const mismatchEpisodes: ReferenceMismatchEpisode[] = [];
  for (const signal of signals) {
    for (const episode of signal.mismatchEpisodes ?? []) {
      mismatchEpisodes.push({
        path: signal.path,
        displayPath: signal.displayPath,
        real: signal.real,
        ...episode,
      });
    }
  }
  mismatchEpisodes.sort((a, b) => a.startTimePs - b.startTimePs
    || a.path.localeCompare(b.path)
    || a.endTimePs - b.endTimePs);
  return {
    fileName,
    signals,
    matchedSignals,
    differentSignals,
    missingSignals,
    widthMismatchSignals,
    totalMismatchEpisodes,
    mismatchEpisodes,
    startTimePs: 0,
    endTimePs,
    currentEndTimePs,
    referenceEndTimePs,
    rangeLimited: Math.abs(currentEndTimePs - referenceEndTimePs) > EPS_PS,
  };
}

/** Plain-text report suitable for the clipboard. */
export function comparisonReportText(result: ReferenceComparison): string {
  const lines: string[] = [];
  lines.push('参考 VCD 对比报告');
  lines.push(`参考文件：${result.fileName}`);
  lines.push(`对比区间：${formatTimePs(result.startTimePs)} ~ ${formatTimePs(result.endTimePs)}`);
  lines.push(`当前波形结束：${formatTimePs(result.currentEndTimePs)}；参考波形结束：${formatTimePs(result.referenceEndTimePs)}`);
  if (result.rangeLimited) lines.push('注意：两份 VCD 结束时间不同，仅比较重叠区间。');
  lines.push(`信号统计：一致 ${result.matchedSignals}，差异 ${result.differentSignals}，缺失 ${result.missingSignals}，位宽不同 ${result.widthMismatchSignals}`);
  lines.push(`差异区间总数：${result.totalMismatchEpisodes}`);
  lines.push('');
  for (const item of result.signals) {
    if (item.status === 'match') {
      lines.push(`[一致] ${item.displayPath}`);
    } else if (item.status === 'mismatch') {
      const refValue = formatCompareValue(item.referenceValue, item.referenceWidth ?? item.currentWidth, item.real);
      const curValue = formatCompareValue(item.currentValue, item.currentWidth, item.real);
      lines.push(`[差异] ${item.displayPath}  首次差异 @ ${formatTimePs(item.firstMismatchTimePs ?? 0)}  差异区间 ${item.mismatchCount}  参考=${refValue} 当前=${curValue}`);
    } else if (item.status === 'missing') {
      lines.push(`[缺失] ${item.displayPath}  ${item.message ?? '参考 VCD 中未找到同名信号'}`);
    } else {
      lines.push(`[位宽不同] ${item.displayPath}  ${item.message ?? '位宽或类型不一致'}`);
    }
  }
  return lines.join('\n') + '\n';
}
