/** Visible time window of the compact QIS waveform (50 ps ticks). */
export interface QisWaveView {
  start: number;
  end: number;
}

export function fullQisWaveView(totalTicks: number): QisWaveView {
  const total = Math.max(1, Math.round(totalTicks));
  return { start: 0, end: total };
}

export function normalizeQisWaveView(view: QisWaveView, totalTicks: number): QisWaveView {
  const total = Math.max(1, Math.round(totalTicks));
  let start = Number.isFinite(view.start) ? Math.round(view.start) : 0;
  let end = Number.isFinite(view.end) ? Math.round(view.end) : total;
  let span = end - start;
  if (!Number.isFinite(span) || span < 1) {
    span = total;
    start = 0;
  }
  span = Math.min(total, Math.max(1, span));
  if (start < 0) start = 0;
  if (start + span > total) start = total - span;
  end = start + span;
  return { start, end };
}

/** scale < 1 zooms in (shows fewer ticks), scale > 1 zooms out. */
export function zoomQisWaveView(view: QisWaveView, scale: number, anchorTick: number, totalTicks: number): QisWaveView {
  const total = Math.max(1, Math.round(totalTicks));
  const current = normalizeQisWaveView(view, total);
  const oldSpan = current.end - current.start;
  const factor = Number.isFinite(scale) ? Math.min(16, Math.max(1 / 16, scale)) : 1;
  const span = Math.min(total, Math.max(1, Math.round(oldSpan * factor)));
  const clampedAnchor = Math.min(current.end, Math.max(current.start, anchorTick));
  const fraction = oldSpan ? (clampedAnchor - current.start) / oldSpan : 0.5;
  let start = Math.round(clampedAnchor - fraction * span);
  if (start < 0) start = 0;
  if (start + span > total) start = total - span;
  return normalizeQisWaveView({ start, end: start + span }, total);
}

export function panQisWaveView(view: QisWaveView, deltaTicks: number, totalTicks: number): QisWaveView {
  const total = Math.max(1, Math.round(totalTicks));
  const current = normalizeQisWaveView(view, total);
  const span = current.end - current.start;
  let start = Math.round(current.start + (Number.isFinite(deltaTicks) ? deltaTicks : 0));
  if (start < 0) start = 0;
  if (start + span > total) start = total - span;
  return { start, end: start + span };
}

export function qisWaveXToTick(x: number, left: number, right: number, view: QisWaveView, totalTicks: number): number {
  const total = Math.max(1, Math.round(totalTicks));
  const current = normalizeQisWaveView(view, total);
  const span = Math.max(1, right - left);
  const ratio = Math.min(1, Math.max(0, (x - left) / span));
  return Math.round(current.start + ratio * (current.end - current.start));
}

export function qisWaveTickToX(tick: number, left: number, right: number, view: QisWaveView, totalTicks: number): number {
  const total = Math.max(1, Math.round(totalTicks));
  const current = normalizeQisWaveView(view, total);
  const span = Math.max(1, current.end - current.start);
  return left + ((tick - current.start) / span) * (right - left);
}
