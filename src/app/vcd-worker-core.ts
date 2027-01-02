/*
 * Pure protocol/serialization core for the streaming VCD parser Web Worker.
 * No DOM/WebWorker globals are referenced here so the worker message handling
 * and incremental delta application can be unit tested directly in Node.
 *
 * The worker owns the parser and emits serializable deltas (plain objects and
 * arrays, structured-clone friendly, no JSON stringify/parse). The renderer
 * keeps a lightweight mirror built from those deltas for drawing, statistics,
 * export and reference comparison; when the worker is unavailable or fails,
 * the renderer falls back to synchronous parsing.
 */
import {
  createVcdData, VcdParser,
  type VcdChange, type VcdData, type VcdVar,
} from './vcd';

export const VCD_WORKER_PROTOCOL_VERSION = 1;

export interface VcdWorkerResetRequest {
  type: 'reset';
  version: number;
  generation: number;
}

export interface VcdWorkerAppendRequest {
  type: 'append';
  version: number;
  generation: number;
  requestId: number;
  text: string;
}

export interface VcdWorkerFinishRequest {
  type: 'finish';
  version: number;
  generation: number;
  requestId: number;
}

export type VcdWorkerRequest =
  | VcdWorkerResetRequest
  | VcdWorkerAppendRequest
  | VcdWorkerFinishRequest;

export interface VcdChangeDelta {
  id: string;
  /** New changes, or a same-time replacement of the last change. */
  changes: VcdChange[];
}

/** Incremental serializable update from worker to renderer. */
export interface VcdDelta {
  varsAdded: VcdVar[];
  changesDelta: VcdChangeDelta[];
  realIdsAdded: string[];
  headerDone: boolean;
  timescalePs: number;
  timescaleText: string;
  maxTime: number;
  /** Latest VCD tick time and trailing unterminated line (for fallback hand-off). */
  currentTime: number;
  carry: string;
  finished: boolean;
}

export interface VcdWorkerUpdate {
  type: 'update';
  version: number;
  generation: number;
  requestId: number;
  /** True when the worker started a fresh parser for this update. */
  reset: boolean;
  delta: VcdDelta;
}

export interface VcdWorkerError {
  type: 'error';
  version: number;
  generation: number;
  requestId: number;
  error: string;
}

export type VcdWorkerResponse = VcdWorkerUpdate | VcdWorkerError;

export interface VcdWorkerState {
  tracker: VcdDeltaTracker;
  generation: number;
  started: boolean;
}

export function createVcdWorkerState(): VcdWorkerState {
  return { tracker: new VcdDeltaTracker(), generation: 0, started: false };
}

/**
 * Wraps VcdParser and tracks what has already been emitted so each append or
 * finish only sends newly added vars/changes plus same-time value overwrites.
 */
export class VcdDeltaTracker {
  private parser = new VcdParser();
  private sentVars = 0;
  private readonly sentChanges = new Map<string, number>();
  private readonly sentLast = new Map<string, { time: number; value: string }>();
  private readonly sentRealIds = new Set<string>();

  get data(): VcdData {
    return this.parser.data;
  }

  reset(): void {
    this.parser = new VcdParser();
    this.sentVars = 0;
    this.sentChanges.clear();
    this.sentLast.clear();
    this.sentRealIds.clear();
  }

  append(text: string): VcdDelta {
    this.parser.append(text);
    return this.collect(false);
  }

  finish(): VcdDelta {
    this.parser.finish();
    return this.collect(true);
  }

  private collect(finished: boolean): VcdDelta {
    const data = this.parser.data;
    const varsAdded = data.vars.slice(this.sentVars);
    this.sentVars = data.vars.length;

    const changesDelta: VcdChangeDelta[] = [];
    for (const [id, changes] of data.changes) {
      const sent = this.sentChanges.get(id) ?? 0;
      const slice: VcdChange[] = [];
      if (sent > 0 && changes.length >= sent) {
        // recordChange may overwrite the last already-sent entry when a later
        // chunk/line delivers another value at the same VCD timestamp, even
        // if the same chunk then appends newer timestamps.
        const boundary = changes[sent - 1];
        const previous = this.sentLast.get(id);
        if (boundary && (!previous || previous.time !== boundary.time || previous.value !== boundary.value)) {
          slice.push({ time: boundary.time, value: boundary.value });
        }
      }
      if (changes.length > sent) {
        for (const change of changes.slice(sent)) {
          slice.push({ time: change.time, value: change.value });
        }
      }
      if (!slice.length) continue;
      changesDelta.push({ id, changes: slice });
      this.sentChanges.set(id, changes.length);
      const last = changes[changes.length - 1];
      if (last) this.sentLast.set(id, { time: last.time, value: last.value });
    }

    const realIdsAdded: string[] = [];
    for (const id of data.realIds) {
      if (this.sentRealIds.has(id)) continue;
      this.sentRealIds.add(id);
      realIdsAdded.push(id);
    }

    return {
      varsAdded: varsAdded.map(v => ({ ...v })),
      changesDelta,
      realIdsAdded,
      headerDone: data.headerDone,
      timescalePs: data.timescalePs,
      timescaleText: data.timescaleText,
      maxTime: data.maxTime,
      currentTime: this.parser.currentTimeTicks,
      carry: this.parser.pendingText,
      finished,
    };
  }
}

/** Apply a serializable delta to a renderer-side VcdData mirror. */
export function applyVcdDelta(data: VcdData, delta: VcdDelta, reset = false): void {
  if (reset) {
    data.vars = [];
    data.varByPath.clear();
    data.changes.clear();
    data.timescalePs = 1;
    data.timescaleText = '1ps';
    data.maxTime = 0;
    data.headerDone = false;
    data.realIds.clear();
  }
  for (const v of delta.varsAdded) {
    const copy: VcdVar = { ...v };
    data.vars.push(copy);
    if (!data.varByPath.has(copy.path)) data.varByPath.set(copy.path, copy);
    if (!data.changes.has(copy.id)) data.changes.set(copy.id, []);
  }
  for (const id of delta.realIdsAdded) data.realIds.add(id);
  for (const entry of delta.changesDelta) {
    let changes = data.changes.get(entry.id);
    if (!changes) {
      changes = [];
      data.changes.set(entry.id, changes);
    }
    for (const change of entry.changes) {
      const last = changes[changes.length - 1];
      if (last && last.time === change.time) last.value = change.value;
      else changes.push({ time: change.time, value: change.value });
    }
  }
  data.headerDone = delta.headerDone;
  data.timescalePs = delta.timescalePs;
  data.timescaleText = delta.timescaleText;
  data.maxTime = delta.maxTime;
}

/** Empty mirror snapshot helper. */
export function createVcdMirror(): VcdData {
  return createVcdData();
}

/**
 * Handle one worker request and return the response to post back, or null for
 * requests that do not need a response (reset / unsupported payloads).
 */
export function handleVcdWorkerRequest(
  state: VcdWorkerState,
  raw: unknown,
): VcdWorkerResponse | null {
  if (!raw || typeof raw !== 'object') return null;
  const request = raw as Partial<VcdWorkerRequest> & { type?: unknown };
  const requestId = typeof (request as { requestId?: unknown }).requestId === 'number'
    ? (request as { requestId: number }).requestId : 0;
  const generation = typeof request.generation === 'number' ? request.generation : 0;

  if (request.version !== VCD_WORKER_PROTOCOL_VERSION) {
    return {
      type: 'error',
      version: VCD_WORKER_PROTOCOL_VERSION,
      generation,
      requestId,
      error: 'VCD 解析协议版本不匹配',
    };
  }

  if (request.type === 'reset') {
    state.tracker.reset();
    state.generation = generation;
    state.started = true;
    return null;
  }

  if (request.type !== 'append' && request.type !== 'finish') return null;

  let reset = false;
  if (!state.started || state.generation !== generation) {
    state.tracker.reset();
    state.generation = generation;
    state.started = true;
    reset = true;
  }
  try {
    const delta = request.type === 'append'
      ? state.tracker.append(typeof (request as VcdWorkerAppendRequest).text === 'string'
        ? (request as VcdWorkerAppendRequest).text : '')
      : state.tracker.finish();
    return {
      type: 'update',
      version: VCD_WORKER_PROTOCOL_VERSION,
      generation,
      requestId,
      reset,
      delta,
    };
  } catch (error) {
    return {
      type: 'error',
      version: VCD_WORKER_PROTOCOL_VERSION,
      generation,
      requestId,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
