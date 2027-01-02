/*
 * Pure editor navigation history stack (back/forward with per-file positions).
 * State is immutable: every operation returns a fresh object so callers can
 * render buttons from snapshots and unit tests can verify behavior directly.
 */

export interface NavLocation {
  file: string;
  line: number;
  /** 1-based column; defaults to 1 when omitted. */
  column?: number;
}

export interface NavHistory {
  entries: NavLocation[];
  /** Index of the current entry, or -1 when empty. */
  index: number;
  limit: number;
}

export interface NavStepResult {
  history: NavHistory;
  location: NavLocation | null;
}

export function createNavHistory(limit = 100): NavHistory {
  return { entries: [], index: -1, limit: Math.max(1, Math.floor(limit)) };
}

export function normalizeNavLocation(location: NavLocation): NavLocation {
  return {
    file: location.file.replace(/\\/g, '/'),
    line: Math.max(1, Math.floor(Number.isFinite(location.line) ? location.line : 1)),
    column: Math.max(1, Math.floor(Number.isFinite(location.column ?? 1) ? (location.column ?? 1) : 1)),
  };
}

export function sameNavLocation(a: NavLocation | null | undefined, b: NavLocation | null | undefined): boolean {
  if (!a || !b) return !a && !b;
  const na = normalizeNavLocation(a);
  const nb = normalizeNavLocation(b);
  return na.file === nb.file && na.line === nb.line && na.column === nb.column;
}

export function currentNavLocation(history: NavHistory): NavLocation | null {
  if (history.index < 0 || history.index >= history.entries.length) return null;
  return history.entries[history.index];
}

export function canGoBack(history: NavHistory): boolean {
  return history.index > 0;
}

export function canGoForward(history: NavHistory): boolean {
  return history.index >= 0 && history.index < history.entries.length - 1;
}

/**
 * Push a navigation target. Forward entries are truncated; consecutive
 * duplicates are ignored; exceeding the limit drops the oldest entries.
 */
export function recordNavLocation(history: NavHistory, location: NavLocation): NavHistory {
  const next = normalizeNavLocation(location);
  if (!next.file) return history;
  const current = currentNavLocation(history);
  if (sameNavLocation(current, next)) return history;
  const kept = history.index < 0 ? [] : history.entries.slice(0, history.index + 1);
  kept.push(next);
  const limit = Math.max(1, history.limit || 1);
  const trimmed = kept.length > limit ? kept.slice(kept.length - limit) : kept;
  return { entries: trimmed, index: trimmed.length - 1, limit };
}

/**
 * Update the current entry in place (e.g. the cursor moved within the file
 * before jumping away) without truncating forward history.
 */
export function updateCurrentNavLocation(history: NavHistory, location: NavLocation): NavHistory {
  if (history.index < 0 || history.index >= history.entries.length) return history;
  const next = normalizeNavLocation(location);
  if (!next.file) return history;
  if (sameNavLocation(history.entries[history.index], next)) return history;
  const entries = history.entries.slice();
  entries[history.index] = next;
  return { entries, index: history.index, limit: history.limit };
}

export function goBackNav(history: NavHistory): NavStepResult {
  if (!canGoBack(history)) return { history, location: null };
  const index = history.index - 1;
  const next: NavHistory = { entries: history.entries.slice(), index, limit: history.limit };
  return { history: next, location: next.entries[index] };
}

export function goForwardNav(history: NavHistory): NavStepResult {
  if (!canGoForward(history)) return { history, location: null };
  const index = history.index + 1;
  const next: NavHistory = { entries: history.entries.slice(), index, limit: history.limit };
  return { history: next, location: next.entries[index] };
}
