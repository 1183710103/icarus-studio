/*
 * Automatic recovery store helpers (pure / renderer-independent).
 * Storage format v2 stores `{ text, savedAt }` per file while remaining
 * backward-compatible with v1 entries that were plain strings.
 */

export interface AutosaveRecord {
  text: string;
  savedAt: number;
}

export interface AutosaveStore {
  version: 2;
  files: Record<string, AutosaveRecord>;
}

export interface AutosaveEntry {
  path: string;
  text: string;
  savedAt: number;
}

export const AUTOSAVE_VERSION = 2 as const;

export function createAutosaveStore(): AutosaveStore {
  return { version: AUTOSAVE_VERSION, files: {} };
}

function normalizeRelKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = value.replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (!normalized) return null;
  const parts = normalized.split('/');
  if (parts.some(part => !part || part === '.' || part === '..')) return null;
  return normalized;
}

function normalizeSavedAt(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.round(n);
}

/**
 * Parse a stored autosave payload. Accepts both v2 `{text, savedAt}` records
 * and legacy v1 string values; invalid/corrupt entries are dropped.
 */
export function normalizeAutosaveStore(raw: unknown): AutosaveStore {
  const store = createAutosaveStore();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return store;
  const input = raw as Record<string, unknown>;
  if (input.version !== 1 && input.version !== 2) return store;
  const files = input.files;
  if (!files || typeof files !== 'object' || Array.isArray(files)) return store;
  for (const [key, value] of Object.entries(files as Record<string, unknown>)) {
    const rel = normalizeRelKey(key);
    if (!rel) continue;
    if (typeof value === 'string') {
      store.files[rel] = { text: value, savedAt: 0 };
      continue;
    }
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>;
      if (typeof record.text !== 'string') continue;
      store.files[rel] = { text: record.text, savedAt: normalizeSavedAt(record.savedAt) };
    }
  }
  return store;
}

export function serializeAutosaveStore(store: AutosaveStore): string {
  return JSON.stringify(normalizeAutosaveStore(store));
}

export function withAutosaveRecord(
  store: AutosaveStore,
  relPath: string,
  text: string,
  savedAt: number = Date.now(),
): AutosaveStore {
  const rel = normalizeRelKey(relPath);
  if (!rel) return store;
  return {
    version: AUTOSAVE_VERSION,
    files: {
      ...store.files,
      [rel]: { text, savedAt: normalizeSavedAt(savedAt) || Date.now() },
    },
  };
}

export function withoutAutosaveRecord(store: AutosaveStore, relPath: string): AutosaveStore {
  const rel = normalizeRelKey(relPath);
  if (!rel || !(rel in store.files)) return store;
  const files = { ...store.files };
  delete files[rel];
  return { version: AUTOSAVE_VERSION, files };
}

export function remapAutosaveStore(
  store: AutosaveStore,
  mapPath: (relPath: string) => string | null,
): AutosaveStore {
  const files: Record<string, AutosaveRecord> = {};
  let changed = false;
  for (const [rel, record] of Object.entries(store.files)) {
    const next = mapPath(rel);
    if (next === null) {
      changed = true;
      continue;
    }
    const normalized = normalizeRelKey(next);
    if (!normalized) {
      changed = true;
      continue;
    }
    if (normalized !== rel) changed = true;
    files[normalized] = record;
  }
  return changed ? { version: AUTOSAVE_VERSION, files } : store;
}

/** Entries sorted newest first (legacy entries without time go last). */
export function autosaveEntries(store: AutosaveStore): AutosaveEntry[] {
  return Object.entries(store.files)
    .map(([path, record]) => ({ path, text: record.text, savedAt: record.savedAt }))
    .sort((a, b) => (b.savedAt - a.savedAt) || a.path.localeCompare(b.path, 'en'));
}
