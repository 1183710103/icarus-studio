/*
 * Pure helpers for the project-wide stimulus checks & assertions overview.
 * Parses `stimulus/*.ivstim` JSON tolerantly into compact, serializable
 * summaries used by the main-process IPC and the renderer dialog.
 * No Node/DOM imports so it can be unit tested and bundled in the renderer.
 */

export type ChecksOverviewCategory = 'all' | 'expect' | 'checkpoint' | 'assertion';

export interface ChecksExpectEntry {
  port: string;
  value: string;
}

export interface ChecksCheckpointEntry {
  time: number;
  port: string;
  expected: string;
}

export interface ChecksAssertionEntry {
  time: number;
  signal: string;
  op: '==' | '!=';
  value: string;
}

export interface StimulusFileSummary {
  /** Project-relative path, e.g. `stimulus/adder.ivstim`. */
  file: string;
  /** Top-level module name, falling back to the file basename when missing. */
  top: string;
  /** Simulation stop time in ns (defaults to 100 when missing/invalid). */
  stopTime: number;
  expect: ChecksExpectEntry[];
  checks: ChecksCheckpointEntry[];
  assertions: ChecksAssertionEntry[];
  /** Tolerant-parser warnings (bad JSON, malformed entries, read errors...). */
  warnings: string[];
}

export interface StimulusReadEntry {
  file: string;
  text?: string;
  /** Read error message when the file could not be loaded. */
  error?: string;
}

export interface StimulusChecksResult {
  ok: boolean;
  summaries: StimulusFileSummary[];
  error?: string;
}

export interface ChecksOverviewCounts {
  files: number;
  tops: number;
  expect: number;
  checkpoints: number;
  assertions: number;
  warnings: number;
}

export interface ChecksOverviewFilterOptions {
  query?: string;
  category?: ChecksOverviewCategory;
}

const DEFAULT_STOP_TIME = 100;

function roundTime(ns: number): number {
  return Math.round(ns * 1000) / 1000;
}

/** Derive the conventional top name from a stimulus path (`stimulus/x.ivstim` -> `x`). */
export function fallbackTopFromStimulusFile(file: string): string {
  const normalized = file.replace(/\\/g, '/');
  const slash = normalized.lastIndexOf('/');
  const base = slash >= 0 ? normalized.slice(slash + 1) : normalized;
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(0, dot) : base;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function normalizeTime(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  return roundTime(value);
}

/** Parse one `.ivstim` text into a tolerant summary. Never throws. */
export function summarizeStimulusText(file: string, text: string): StimulusFileSummary {
  const normalizedFile = file.replace(/\\/g, '/');
  const fallbackTop = fallbackTopFromStimulusFile(normalizedFile);
  const warnings: string[] = [];
  const summary: StimulusFileSummary = {
    file: normalizedFile,
    top: fallbackTop,
    stopTime: DEFAULT_STOP_TIME,
    expect: [],
    checks: [],
    assertions: [],
    warnings,
  };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    warnings.push(`JSON 解析失败：${error instanceof Error ? error.message : String(error)}`);
    return summary;
  }
  const input = asRecord(raw);
  if (!input) {
    warnings.push('激励文件根节点必须是 JSON 对象');
    return summary;
  }
  if (typeof input.top === 'string' && input.top.trim()) {
    summary.top = input.top.trim();
  } else if (input.top !== undefined) {
    warnings.push('top 字段无效，已使用文件名作为顶层');
  }
  if (input.stopTime !== undefined) {
    if (typeof input.stopTime === 'number' && Number.isFinite(input.stopTime) && input.stopTime > 0) {
      summary.stopTime = roundTime(input.stopTime);
    } else {
      warnings.push(`stopTime 无效，已按默认 ${DEFAULT_STOP_TIME} ns 处理`);
    }
  }
  if (input.expect !== undefined) {
    const rawExpect = asRecord(input.expect);
    if (!rawExpect) {
      warnings.push('expect 字段必须是对象');
    } else {
      for (const [port, value] of Object.entries(rawExpect)) {
        const name = port.trim();
        if (!name) continue;
        if (typeof value !== 'string') {
          warnings.push(`最终期望 ${name} 的值不是字符串，已跳过`);
          continue;
        }
        const trimmed = value.trim();
        if (!trimmed) continue;
        summary.expect.push({ port: name, value: trimmed });
      }
    }
  }
  if (input.checks !== undefined) {
    if (!Array.isArray(input.checks)) {
      warnings.push('checks 字段必须是数组');
    } else {
      input.checks.forEach((item, index) => {
        const check = asRecord(item);
        if (!check) {
          warnings.push(`检查点 #${index + 1} 不是对象，已跳过`);
          return;
        }
        const time = normalizeTime(check.time);
        if (time === null) {
          warnings.push(`检查点 #${index + 1} 的时间无效，已跳过`);
          return;
        }
        const rawExpect = asRecord(check.expect);
        if (!rawExpect) {
          warnings.push(`检查点 #${index + 1}（${time} ns）缺少有效 expect，已跳过`);
          return;
        }
        let added = 0;
        for (const [port, value] of Object.entries(rawExpect)) {
          const name = port.trim();
          if (!name) continue;
          if (typeof value !== 'string') {
            warnings.push(`检查点 #${index + 1} 的端口 ${name} 值不是字符串，已跳过`);
            continue;
          }
          const trimmed = value.trim();
          if (!trimmed) continue;
          summary.checks.push({ time, port: name, expected: trimmed });
          added += 1;
        }
        if (!added) warnings.push(`检查点 #${index + 1}（${time} ns）没有有效端口期望值`);
      });
    }
  }
  if (input.assertions !== undefined) {
    if (!Array.isArray(input.assertions)) {
      warnings.push('assertions 字段必须是数组');
    } else {
      input.assertions.forEach((item, index) => {
        const assertion = asRecord(item);
        if (!assertion) {
          warnings.push(`断言 #${index + 1} 不是对象，已跳过`);
          return;
        }
        const time = normalizeTime(assertion.time);
        if (time === null) {
          warnings.push(`断言 #${index + 1} 的时间无效，已跳过`);
          return;
        }
        const signal = typeof assertion.signal === 'string' ? assertion.signal.trim() : '';
        if (!signal) {
          warnings.push(`断言 #${index + 1}（${time} ns）缺少信号名，已跳过`);
          return;
        }
        if (assertion.op !== '==' && assertion.op !== '!=') {
          warnings.push(`断言 #${index + 1}（${signal} @ ${time} ns）比较符无效，已跳过`);
          return;
        }
        const value = typeof assertion.value === 'string' ? assertion.value.trim() : '';
        if (!value) {
          warnings.push(`断言 #${index + 1}（${signal} @ ${time} ns）缺少期望值，已跳过`);
          return;
        }
        summary.assertions.push({ time, signal, op: assertion.op, value });
      });
    }
  }
  return summary;
}

/** Summarize already-read stimulus texts. */
export function summarizeStimulusFiles(files: { file: string; text: string }[]): StimulusFileSummary[] {
  return files.map(entry => summarizeStimulusText(entry.file, entry.text));
}

/** Summarize directory read results, turning per-file read errors into warnings. */
export function summarizeStimulusReadResults(entries: StimulusReadEntry[]): StimulusFileSummary[] {
  return entries.map(entry => {
    if (typeof entry.text === 'string') return summarizeStimulusText(entry.file, entry.text);
    const summary = summarizeStimulusText(entry.file, '');
    summary.warnings = [`读取文件失败：${entry.error ?? '未知错误'}`];
    return summary;
  });
}

/** Total counts across summaries; `tops` counts distinct top module names. */
export function checksOverviewCounts(summaries: readonly StimulusFileSummary[]): ChecksOverviewCounts {
  const tops = new Set<string>();
  let expect = 0;
  let checkpoints = 0;
  let assertions = 0;
  let warnings = 0;
  for (const summary of summaries) {
    if (summary.top) tops.add(summary.top);
    expect += summary.expect.length;
    checkpoints += summary.checks.length;
    assertions += summary.assertions.length;
    warnings += summary.warnings.length;
  }
  return {
    files: summaries.length,
    tops: tops.size,
    expect,
    checkpoints,
    assertions,
    warnings,
  };
}

function includesQuery(query: string, values: (string | number)[]): boolean {
  if (!query) return true;
  return values.some(value => String(value).toLowerCase().includes(query));
}

/**
 * Filter summaries by category tab and a case-insensitive name/path query.
 * Query matching is applied to file/top as a group match, otherwise
 * individual entries are filtered by port/signal/value/time.
 */
export function filterStimulusSummaries(
  summaries: readonly StimulusFileSummary[],
  options: ChecksOverviewFilterOptions = {},
): StimulusFileSummary[] {
  const category: ChecksOverviewCategory = options.category ?? 'all';
  const query = (options.query ?? '').trim().toLowerCase();
  const out: StimulusFileSummary[] = [];
  for (const summary of summaries) {
    const metaMatch = !query || includesQuery(query, [summary.file, summary.top]);
    const matchesEntry = (values: (string | number)[]) => !query || metaMatch || includesQuery(query, values);
    const expect = category === 'all' || category === 'expect'
      ? summary.expect.filter(entry => matchesEntry([entry.port, entry.value]))
      : [];
    const checks = category === 'all' || category === 'checkpoint'
      ? summary.checks.filter(entry => matchesEntry([entry.port, entry.expected, entry.time]))
      : [];
    const assertions = category === 'all' || category === 'assertion'
      ? summary.assertions.filter(entry => matchesEntry([entry.signal, entry.op, entry.value, entry.time]))
      : [];
    const hasCategoryEntries = category === 'all'
      ? !!(summary.expect.length || summary.checks.length || summary.assertions.length)
      : category === 'expect'
        ? summary.expect.length > 0
        : category === 'checkpoint'
          ? summary.checks.length > 0
          : summary.assertions.length > 0;
    if (query) {
      const matched = metaMatch || expect.length > 0 || checks.length > 0 || assertions.length > 0;
      if (!matched) continue;
    } else if (category !== 'all' && !hasCategoryEntries) {
      continue;
    }
    out.push({
      ...summary,
      expect,
      checks,
      assertions,
      warnings: [...summary.warnings],
    });
  }
  return out;
}
