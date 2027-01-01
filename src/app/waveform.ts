/*
 * Waveform viewer: canvas based, incremental VCD rendering.
 * Chinese-only labels are part of the UI text.
 */
import {
  VcdParser, formatTicks, formatValue, valueAtTime, firstChangeAfter,
  type Radix, type VcdChange, type VcdData, type VcdVar,
} from './vcd';
import { signalValuesEqual } from './waveform-compare';

export interface WaveSignal {
  var: VcdVar;
  radix: Radix;
  color: string;
}

export interface WaveformOptions {
  onRequestAddSignal: () => void;
  /** Called when the user asks to export the current waveform view as PNG. */
  onExportPng?: () => void;
  /** Called when the user asks to export current signal values as CSV. */
  onExportCsv?: () => void;
  /** Called when the user asks to compare against a reference VCD file. */
  onCompareReference?: () => void;
  /** Called when a VCD file is dropped onto the waveform area. */
  onReferenceVcdFile?: (file: File) => void;
  /** Called when the user opens the saved signal groups manager. */
  onManageSignalGroups?: () => void;
  /** Called when a signal name is dropped from the signal panel. */
  onDropSignal?: (name: string, added: boolean) => void;
  /** Show a transient UI notification (e.g. after copying a value). */
  notify?: (message: string, kind?: 'info' | 'success' | 'error') => void;
}

interface Segment {
  t0: number;
  t1: number;
  value: string;
}

const COLORS = ['#5ae9bd', '#7aa2f7', '#f3b966', '#bb9af7', '#f7768e', '#73daca', '#e0af68', '#9ece6a'];
const RADIX_LABELS: Record<Radix, string> = {
  bin: '二进制', hex: '十六进制', dec: '十进制', oct: '八进制',
};
const RADIX_ORDER: Radix[] = ['bin', 'hex', 'dec', 'oct'];
const ROW_HEIGHT = 30;
const HEADER_HEIGHT = 26;
const PAD_LEFT = 10;
const PAD_RIGHT = 12;
const MARGIN = 6;

function div(className: string, parent?: HTMLElement): HTMLDivElement {
  const el = document.createElement('div');
  el.className = className;
  if (parent) parent.append(el);
  return el;
}

function button(label: string, className: string, parent?: HTMLElement): HTMLButtonElement {
  const el = document.createElement('button');
  el.type = 'button';
  el.className = className;
  el.textContent = label;
  if (parent) parent.append(el);
  return el;
}

function isUnknown(value: string): boolean {
  return /[xz]/i.test(value);
}

function alpha(color: string, a: number): string {
  const hex = color.replace('#', '');
  const value = parseInt(hex, 16);
  const r = (value >> 16) & 0xff;
  const g = (value >> 8) & 0xff;
  const b = value & 0xff;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function segmentsFor(changes: VcdChange[], start: number, end: number, width: number): Segment[] {
  const segs: Segment[] = [];
  if (end <= start) return segs;
  const idx = firstChangeAfter(changes, start) - 1;
  let curValue = idx >= 0 ? changes[idx].value : 'x'.repeat(Math.max(1, width));
  let curStart = start;
  for (let i = Math.max(0, idx + 1); i < changes.length; i += 1) {
    const change = changes[i];
    if (change.time >= end) break;
    if (change.time > curStart) segs.push({ t0: curStart, t1: change.time, value: curValue });
    curStart = change.time;
    curValue = change.value;
  }
  if (curStart < end) segs.push({ t0: curStart, t1: end, value: curValue });
  return segs;
}

export class WaveformView {
  private readonly host: HTMLElement;
  private readonly options: WaveformOptions;
  private parser = new VcdParser();
  private signals: WaveSignal[] = [];
  private canvas!: HTMLCanvasElement;
  private canvasWrap!: HTMLDivElement;
  private listEl!: HTMLDivElement;
  private emptyEl!: HTMLDivElement;
  private tooltipEl!: HTMLDivElement;
  private cursorLabel!: HTMLSpanElement;
  private deltaLabel!: HTMLSpanElement;
  private bodyEl!: HTMLDivElement;

  private viewStart = 0;
  private viewEnd = 10;
  private cursor: number | null = null;
  private rangeAnchor: number | null = null;
  private selected: WaveSignal | null = null;
  private prevBtn!: HTMLButtonElement;
  private nextBtn!: HTMLButtonElement;
  private copyBtn!: HTMLButtonElement;
  private widthBtn!: HTMLButtonElement;
  private rowMenu?: HTMLDivElement;
  private reference: { data: VcdData; name: string } | null = null;
  private referenceChangeCache = new Map<string, { scale: number; changes: VcdChange[] }>();
  private showReference = false;
  private referenceBtn!: HTMLButtonElement;
  private fullWidth = false;
  private dragShift = false;
  private follow = true;
  private autoAdded = false;

  private hoverTime: number | null = null;
  private hoverRow = -1;
  private dragging = false;
  private dragMoved = false;
  private dragStartX = 0;
  private dragStartViewStart = 0;
  private dragStartViewEnd = 10;
  private paintQueued = false;

  constructor(host: HTMLElement, options: WaveformOptions) {
    this.host = host;
    this.options = options;
    this.build();
    new ResizeObserver(() => {
      this.fitListWidth();
      this.paint();
    }).observe(this.canvasWrap);
    this.host.addEventListener('dragover', event => {
      if (!event.dataTransfer) return;
      const types = [...event.dataTransfer.types];
      if (!types.includes('Files') && !types.includes('text/plain')) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'copy';
      this.host.classList.add('drag-over');
    });
    this.host.addEventListener('dragleave', event => {
      if (event.target === this.host || !this.host.contains(event.relatedTarget as Node | null)) {
        this.host.classList.remove('drag-over');
      }
    });
    this.host.addEventListener('drop', event => {
      event.preventDefault();
      this.host.classList.remove('drag-over');
      const files = event.dataTransfer?.files;
      if (files && files.length) {
        const file = [...files].find(item => /\.vcd$/i.test(item.name)) ?? files[0];
        this.options.onReferenceVcdFile?.(file);
        return;
      }
      const name = event.dataTransfer?.getData('text/plain') ?? '';
      if (!name) return;
      const added = this.addSignalByPath(name);
      this.options.onDropSignal?.(name, added);
    });
  }

  private build(): void {
    this.host.innerHTML = '';
    const toolbar = div('wave-toolbar', this.host);
    const fit = button('适应', 'wave-btn', toolbar);
    fit.title = '显示完整时间范围';
    fit.onclick = () => this.fit();
    const zoomIn = button('放大', 'wave-btn', toolbar);
    zoomIn.title = '放大波形';
    zoomIn.onclick = () => this.zoomBy(1 / 1.4);
    const zoomOut = button('缩小', 'wave-btn', toolbar);
    zoomOut.title = '缩小波形';
    zoomOut.onclick = () => this.zoomBy(1.4);
    this.prevBtn = button('上一跳变', 'wave-btn', toolbar);
    this.prevBtn.title = '光标跳到选中信号的上一个变化点';
    this.prevBtn.disabled = true;
    this.prevBtn.onclick = () => this.jumpTransition(-1);
    this.nextBtn = button('下一跳变', 'wave-btn', toolbar);
    this.nextBtn.title = '光标跳到选中信号的下一个变化点';
    this.nextBtn.disabled = true;
    this.nextBtn.onclick = () => this.jumpTransition(1);
    this.copyBtn = button('复制值', 'wave-btn', toolbar);
    this.copyBtn.title = '复制选中信号在当前光标处的完整值（未设置光标时取视图起点）';
    this.copyBtn.disabled = true;
    this.copyBtn.onclick = () => {
      if (this.selected) void this.copySignalValue(this.selected);
    };
    this.widthBtn = button('定宽 HEX', 'wave-btn', toolbar);
    this.widthBtn.title = '十六进制值按端口位宽补前导零，便于对比定宽总线';
    this.widthBtn.setAttribute('aria-pressed', 'false');
    this.widthBtn.onclick = () => {
      this.fullWidth = !this.fullWidth;
      this.widthBtn.classList.toggle('active', this.fullWidth);
      this.widthBtn.setAttribute('aria-pressed', String(this.fullWidth));
      this.updateValues();
      this.paint();
    };
    const refBtn = button('参考 VCD', 'wave-btn', toolbar);
    refBtn.title = '选择参考/黄金 VCD，与当前添加的信号按时间对比';
    refBtn.onclick = () => this.options.onCompareReference?.();
    this.referenceBtn = button('叠加参考', 'wave-btn', toolbar);
    this.referenceBtn.title = '加载参考 VCD 后，可在波形上以虚线叠加参考波形并标出差异区间';
    this.referenceBtn.disabled = true;
    this.referenceBtn.setAttribute('aria-pressed', 'false');
    this.referenceBtn.onclick = () => {
      if (!this.reference) return;
      this.showReference = !this.showReference;
      this.syncReferenceButton();
      this.updateValues();
      this.paint();
    };
    const groupsBtn = button('信号组', 'wave-btn', toolbar);
    groupsBtn.title = '保存、载入或排序当前波形信号组';
    groupsBtn.onclick = () => this.options.onManageSignalGroups?.();
    const csvBtn = button('导出 CSV', 'wave-btn', toolbar);
    csvBtn.title = '导出所有已添加信号的变化时刻与值';
    csvBtn.onclick = () => this.options.onExportCsv?.();
    const exportBtn = button('导出 PNG', 'wave-btn', toolbar);
    exportBtn.title = '把当前波形视图导出为 PNG 图片';
    exportBtn.onclick = () => this.options.onExportPng?.();
    const add = button('添加信号', 'wave-btn', toolbar);
    add.onclick = () => this.options.onRequestAddSignal();
    const spacer = div('spacer', toolbar);
    void spacer;
    this.cursorLabel = document.createElement('span');
    this.cursorLabel.className = 'wave-cursor-label';
    this.cursorLabel.textContent = '光标：—';
    toolbar.append(this.cursorLabel);
    this.deltaLabel = document.createElement('span');
    this.deltaLabel.className = 'wave-delta-label';
    toolbar.append(this.deltaLabel);

    this.bodyEl = div('wave-body', this.host);
    this.listEl = div('wave-list', this.bodyEl);
    this.canvasWrap = div('wave-canvas-wrap', this.bodyEl);
    this.canvas = document.createElement('canvas');
    this.canvas.className = 'wave-canvas';
    this.canvasWrap.append(this.canvas);
    this.tooltipEl = div('wave-tooltip', this.canvasWrap);
    this.emptyEl = div('wave-empty', this.canvasWrap);
    this.emptyEl.textContent = '运行仿真后在此显示波形';
    this.paintEmptyVisibility();

    this.canvas.addEventListener('pointerdown', event => this.onPointerDown(event));
    this.canvas.addEventListener('pointermove', event => this.onPointerMove(event));
    this.canvas.addEventListener('pointerup', event => this.onPointerUp(event));
    this.canvas.addEventListener('pointercancel', event => this.onPointerUp(event));
    this.canvas.addEventListener('pointerleave', () => {
      this.hoverTime = null;
      this.hoverRow = -1;
      this.tooltipEl.style.display = 'none';
      this.schedulePaint();
    });
    this.canvas.addEventListener('wheel', event => this.onWheel(event), { passive: false });
  }

  private get data(): VcdData {
    return this.parser.data;
  }

  reset(): void {
    this.closeRowMenu();
    this.parser = new VcdParser();
    this.signals = [];
    this.viewStart = 0;
    this.viewEnd = 10;
    this.cursor = null;
    this.rangeAnchor = null;
    this.selected = null;
    this.follow = true;
    this.autoAdded = false;
    this.hoverTime = null;
    this.hoverRow = -1;
    this.tooltipEl.style.display = 'none';
    this.renderList();
    this.updateEmptyText();
    this.cursorLabel.textContent = '光标：—';
    this.deltaLabel.textContent = '';
    this.updateNavButtons();
    this.paint();
  }

  append(text: string): void {
    if (!text) return;
    this.parser.append(text);
    this.afterData();
  }

  finishInput(): void {
    this.parser.finish();
    this.afterData();
  }

  private afterData(): void {
    const data = this.data;
    if (!this.autoAdded && data.headerDone) {
      this.autoAdded = true;
      this.autoAddInitial();
    }
    if (this.follow) {
      const max = data.maxTime;
      if (max > 0) {
        this.viewStart = 0;
        this.viewEnd = Math.max(max, 1) * 1.02;
      }
    } else if (this.viewEnd < 1) {
      this.viewEnd = 10;
    }
    this.renderListIfNeeded();
    this.updateCursorLabel();
    this.updateValues();
    this.updateEmptyText();
    this.paint();
  }

  private autoAddInitial(): void {
    const vars = this.data.vars;
    if (!vars.length) return;
    const topLevel = vars.filter(v => v.path.split('.').length === 2);
    const chosen = (topLevel.length ? topLevel : vars).slice(0, topLevel.length ? 24 : 8);
    for (const v of chosen) this.addSignalInternal(v);
  }

  hasData(): boolean {
    return this.data.vars.length > 0;
  }

  availableVars(): VcdVar[] {
    return this.data.vars;
  }

  /** Variables currently shown in the waveform list, in row order. */
  addedVars(): VcdVar[] {
    return this.signals.map(s => s.var);
  }

  /** Current simulation VCD data (for reference comparison). */
  getVcdData(): VcdData {
    return this.data;
  }

  /** Replace the displayed signal list with paths from a saved signal group. */
  setSignalsByPaths(paths: string[]): { added: number; missing: number } {
    this.signals = [];
    this.selected = null;
    let added = 0;
    let missing = 0;
    for (const path of paths) {
      const v = this.data.varByPath.get(path);
      if (!v) { missing += 1; continue; }
      if (this.addSignalInternal(v)) added += 1;
    }
    this.renderList();
    this.updateValues();
    this.updateEmptyText();
    this.updateNavButtons();
    this.paint();
    return { added, missing };
  }

  /** Sort the displayed signals by hierarchical name. */
  sortSignalsByName(): void {
    this.signals.sort((a, b) => a.var.displayPath.localeCompare(b.var.displayPath));
    this.renderList();
    this.updateValues();
    this.paint();
  }

  /** Enable/disable reference waveform overlay; pass null to clear it. */
  setReferenceData(data: VcdData | null, name = ''): void {
    this.reference = data ? { data, name } : null;
    this.referenceChangeCache.clear();
    this.showReference = !!data;
    this.syncReferenceButton();
    this.updateValues();
    this.paint();
  }

  private syncReferenceButton(): void {
    if (!this.referenceBtn) return;
    const active = !!this.reference && this.showReference;
    this.referenceBtn.disabled = !this.reference;
    this.referenceBtn.classList.toggle('active', active);
    this.referenceBtn.setAttribute('aria-pressed', String(active));
    this.referenceBtn.title = this.reference
      ? `参考：${this.reference.name}（点击${active ? '关闭' : '开启'}虚线叠加与差异区间标记）`
      : '加载参考 VCD 后，可在波形上以虚线叠加参考波形并标出差异区间';
  }

  private referenceVarFor(sig: WaveSignal): VcdVar | null {
    if (!this.reference) return null;
    const refData = this.reference.data;
    const refVar = refData.varByPath.get(sig.var.path);
    if (!refVar) return null;
    const curReal = this.data.realIds.has(sig.var.id);
    const refReal = refData.realIds.has(refVar.id);
    if (curReal !== refReal) return null;
    if (!curReal && sig.var.width !== refVar.width) return null;
    return refVar;
  }

  private referenceChangesFor(refVar: VcdVar): VcdChange[] {
    if (!this.reference) return [];
    const refData = this.reference.data;
    const scale = refData.timescalePs / this.data.timescalePs;
    const cached = this.referenceChangeCache.get(refVar.id);
    if (cached && Math.abs(cached.scale - scale) < 1e-12) return cached.changes;
    const changes = (refData.changes.get(refVar.id) ?? [])
      .map(change => ({ time: change.time * scale, value: change.value }));
    this.referenceChangeCache.set(refVar.id, { scale, changes });
    return changes;
  }

  private referenceValueAt(refVar: VcdVar, timeTicks: number): string {
    if (!this.reference) return 'x';
    const refData = this.reference.data;
    const refTicks = timeTicks * (this.data.timescalePs / refData.timescalePs);
    return valueAtTime(refData, refVar, refTicks);
  }

  private referenceMismatchIntervals(sig: WaveSignal, refVar: VcdVar): { t0: number; t1: number }[] {
    const changes = this.data.changes.get(sig.var.id) ?? [];
    const refChanges = this.referenceChangesFor(refVar);
    const times = new Set<number>([this.viewStart, this.viewEnd]);
    for (const change of changes) {
      if (change.time > this.viewStart && change.time < this.viewEnd) times.add(change.time);
    }
    for (const change of refChanges) {
      if (change.time > this.viewStart && change.time < this.viewEnd) times.add(change.time);
    }
    const sorted = [...times].sort((a, b) => a - b);
    const real = this.data.realIds.has(sig.var.id);
    const intervals: { t0: number; t1: number }[] = [];
    for (let i = 0; i + 1 < sorted.length; i += 1) {
      const t0 = sorted[i];
      const t1 = sorted[i + 1];
      if (t1 <= t0) continue;
      const cur = valueAtTime(this.data, sig.var, t0);
      const ref = this.referenceValueAt(refVar, t0);
      if (!signalValuesEqual(cur, ref, real)) intervals.push({ t0, t1 });
    }
    return intervals;
  }

  isAdded(v: VcdVar): boolean {
    return this.signals.some(s => s.var === v);
  }

  addSignalByVar(v: VcdVar): void {
    if (this.addSignalInternal(v)) {
      this.renderList();
      this.updateValues();
      this.updateEmptyText();
      this.paint();
    }
  }

  addSignalByPath(path: string): boolean {
    const v = this.data.varByPath.get(path);
    if (!v) return false;
    this.addSignalByVar(v);
    return true;
  }

  private addSignalInternal(v: VcdVar): boolean {
    if (this.signals.some(s => s.var === v)) return false;
    const color = COLORS[this.signals.length % COLORS.length];
    const radix: Radix = v.width > 1 ? 'hex' : 'bin';
    this.signals.push({ var: v, radix, color });
    if (!this.selected) this.selected = this.signals[this.signals.length - 1];
    this.updateNavButtons();
    return true;
  }

  private renderListIfNeeded(): void {
    // Auto-added signals are the only case where signals change without renderList().
    if (this.listEl.childElementCount !== this.signals.length + 1) this.renderList();
    else this.updateRadixAndNames();
  }

  private updateRadixAndNames(): void {
    const rows = this.listEl.querySelectorAll<HTMLElement>('.wave-row');
    rows.forEach((row, index) => {
      const sig = this.signals[index];
      if (!sig) return;
      const radixBtn = row.querySelector<HTMLButtonElement>('.wave-radix');
      if (radixBtn) radixBtn.textContent = RADIX_LABELS[sig.radix];
      const name = row.querySelector<HTMLElement>('.wave-name');
      if (name) {
        name.textContent = sig.var.displayPath;
        name.title = sig.var.displayPath;
      }
    });
  }

  private fitListWidth(): void {
    if (this.host.clientWidth <= 0) return;
    const rows = [...this.listEl.querySelectorAll<HTMLElement>('.wave-row')];
    if (!rows.length) {
      this.listEl.style.width = '';
      return;
    }
    let desired = 0;
    const range = document.createRange();
    for (const row of rows) {
      const name = row.querySelector<HTMLElement>('.wave-name');
      if (!name || row.clientWidth <= 0 || name.clientWidth <= 0) continue;
      // Measure the text itself: name.scrollWidth equals clientWidth once the
      // flex item is wide enough, which would otherwise grow the column forever.
      range.selectNodeContents(name);
      const textWidth = Math.ceil(range.getBoundingClientRect().width);
      // Include swatch, radix button, value, remove button and gaps so the
      // complete hierarchical signal name is visible without ellipsis.
      const otherWidth = row.clientWidth - name.clientWidth;
      desired = Math.max(desired, otherWidth + textWidth + 2);
    }
    if (!desired) return;
    const hostWidth = this.host.clientWidth;
    const minWidth = 250;
    // Keep at least 180px for the waveform plot; very long names can still be
    // inspected via the row tooltip.
    const maxWidth = Math.max(minWidth, Math.min(720, hostWidth - 180));
    const width = Math.round(Math.min(maxWidth, Math.max(minWidth, desired)));
    const next = `${width}px`;
    if (this.listEl.style.width !== next) this.listEl.style.width = next;
  }

  private renderList(): void {
    this.closeRowMenu();
    this.listEl.innerHTML = '';
    const header = div('wave-list-header', this.listEl);
    header.style.height = `${HEADER_HEIGHT}px`;
    header.textContent = '信号 / 值';
    for (const sig of this.signals) {
      const row = div('wave-row' + (this.selected === sig ? ' selected' : ''), this.listEl);
      row.style.height = `${ROW_HEIGHT}px`;
      row.dataset.path = sig.var.displayPath;
      row.onclick = () => this.selectSignal(sig);
      const swatch = document.createElement('span');
      swatch.className = 'wave-swatch';
      swatch.style.background = sig.color;
      const name = document.createElement('span');
      name.className = 'wave-name';
      name.textContent = sig.var.displayPath;
      name.title = sig.var.displayPath;
      const radixBtn = document.createElement('button');
      radixBtn.type = 'button';
      radixBtn.className = 'wave-radix';
      radixBtn.textContent = RADIX_LABELS[sig.radix];
      radixBtn.title = '点击切换进制';
      radixBtn.onclick = (event) => {
        event.stopPropagation();
        const next = RADIX_ORDER[(RADIX_ORDER.indexOf(sig.radix) + 1) % RADIX_ORDER.length];
        sig.radix = next;
        radixBtn.textContent = RADIX_LABELS[next];
        this.updateValues();
        this.paint();
      };
      const value = document.createElement('span');
      value.className = 'wave-value';
      value.textContent = '—';
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'wave-remove';
      remove.textContent = '×';
      remove.title = '移除信号';
      remove.onclick = () => {
        if (this.selected === sig) this.selected = null;
        this.signals = this.signals.filter(s => s !== sig);
        this.renderList();
        this.updateValues();
        this.updateEmptyText();
        this.paint();
      };
      row.append(swatch, name, radixBtn, value, remove);
      row.addEventListener('dblclick', () => {
        // 双击信号行：切换二进制/十六进制。
        sig.radix = sig.radix === 'bin' ? 'hex' : 'bin';
        radixBtn.textContent = RADIX_LABELS[sig.radix];
        this.updateValues();
        this.paint();
      });
      row.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        this.selectSignal(sig);
        this.showRowMenu(event.clientX, event.clientY, sig);
      });
    }
    this.fitListWidth();
    this.updateNavButtons();
  }

  private closeRowMenu(): void {
    this.rowMenu?.remove();
    this.rowMenu = undefined;
  }

  private async copyText(text: string): Promise<boolean> {
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch { /* fall back below */ }
    const area = document.createElement('textarea');
    area.value = text;
    area.style.position = 'fixed';
    area.style.left = '-9999px';
    area.style.top = '0';
    document.body.append(area);
    area.focus();
    area.select();
    let ok = false;
    try { ok = document.execCommand('copy'); } catch { ok = false; }
    area.remove();
    return ok;
  }

  private valueText(sig: WaveSignal, bits: string): string {
    const text = formatValue(bits, sig.var.width, sig.radix);
    if (!this.fullWidth || sig.radix !== 'hex') return text;
    const digits = Math.max(1, Math.ceil(sig.var.width / 4));
    if (/^[0-9A-F]+$/.test(text)) return text.padStart(digits, '0');
    return text;
  }

  private signalValueAt(sig: WaveSignal, time: number): string {
    const bits = valueAtTime(this.data, sig.var, time);
    return this.valueText(sig, bits);
  }

  /** Export all added signals at every change time as CSV text. */
  exportCsv(): string | null {
    if (!this.signals.length || !this.data.headerDone) return null;
    const max = this.data.maxTime;
    const times = new Set<number>([0]);
    if (max > 0) times.add(max);
    for (const sig of this.signals) {
      for (const change of this.data.changes.get(sig.var.id) ?? []) {
        if (change.time >= 0 && change.time <= max) times.add(change.time);
      }
    }
    const csvField = (value: string) => /[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
    const lines = [['time_ns', ...this.signals.map(sig => sig.var.displayPath)].map(csvField).join(',')];
    for (const time of [...times].sort((a, b) => a - b)) {
      const timeNs = Number(((time * this.data.timescalePs) / 1000).toFixed(6));
      const values = this.signals.map(sig => this.valueText(sig, valueAtTime(this.data, sig.var, time)));
      lines.push([String(timeNs), ...values].map(csvField).join(','));
    }
    return '\uFEFF' + lines.join('\r\n') + '\r\n';
  }

  private async copySignalValue(sig: WaveSignal): Promise<void> {
    const time = this.cursor ?? this.viewStart;
    const text = this.signalValueAt(sig, time);
    const ok = await this.copyText(text);
    if (ok) {
      this.options.notify?.(
        `已复制 ${sig.var.displayPath} @ ${formatTicks(time, this.data.timescalePs)} = ${text}`,
        'success',
      );
    } else {
      this.options.notify?.('复制失败：无法访问剪贴板', 'error');
    }
  }

  private async copySignalAssignment(sig: WaveSignal): Promise<void> {
    const time = this.cursor ?? this.viewStart;
    const text = `${sig.var.displayPath} = ${this.signalValueAt(sig, time)}`;
    const ok = await this.copyText(text);
    if (ok) this.options.notify?.(`已复制：${text}`, 'success');
    else this.options.notify?.('复制失败：无法访问剪贴板', 'error');
  }

  private async copyAllValues(): Promise<void> {
    if (!this.signals.length) return;
    const time = this.cursor ?? this.viewStart;
    const text = this.signals
      .map(sig => `${sig.var.displayPath} = ${this.signalValueAt(sig, time)}`)
      .join('\n');
    const ok = await this.copyText(text);
    if (ok) {
      this.options.notify?.(`已复制 ${this.signals.length} 个信号在 ${formatTicks(time, this.data.timescalePs)} 的值`, 'success');
    } else {
      this.options.notify?.('复制失败：无法访问剪贴板', 'error');
    }
  }

  private showRowMenu(clientX: number, clientY: number, sig: WaveSignal): void {
    this.closeRowMenu();
    const menu = div('wave-context-menu');
    const addItem = (label: string, action: () => void) => {
      const item = document.createElement('button');
      item.type = 'button';
      item.className = 'wave-context-item';
      item.textContent = label;
      item.onclick = (event) => {
        event.stopPropagation();
        this.closeRowMenu();
        action();
      };
      menu.append(item);
    };
    addItem('复制值', () => { void this.copySignalValue(sig); });
    addItem('复制「信号名 = 值」', () => { void this.copySignalAssignment(sig); });
    addItem('复制全部信号值', () => { void this.copyAllValues(); });
    document.body.append(menu);
    this.rowMenu = menu;
    const rect = menu.getBoundingClientRect();
    const left = Math.max(4, Math.min(clientX, window.innerWidth - rect.width - 4));
    const top = Math.max(4, Math.min(clientY, window.innerHeight - rect.height - 4));
    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;
    const close = () => {
      this.closeRowMenu();
      document.removeEventListener('pointerdown', close, true);
    };
    setTimeout(() => {
      if (this.rowMenu === menu) document.addEventListener('pointerdown', close, true);
    }, 0);
  }

  private selectSignal(sig: WaveSignal): void {
    this.selected = sig;
    this.listEl.querySelectorAll<HTMLElement>('.wave-row').forEach(row => {
      row.classList.toggle('selected', row.dataset.path === sig.var.displayPath);
    });
    this.updateNavButtons();
  }

  private updateNavButtons(): void {
    const enabled = !!this.selected && this.signals.length > 0 && this.data.headerDone;
    if (this.prevBtn) this.prevBtn.disabled = !enabled;
    if (this.nextBtn) this.nextBtn.disabled = !enabled;
    if (this.copyBtn) this.copyBtn.disabled = !enabled;
  }

  private jumpTransition(direction: -1 | 1): void {
    const sig = this.selected;
    if (!sig) return;
    const changes = this.data.changes.get(sig.var.id) ?? [];
    if (!changes.length) return;
    let target: number | undefined;
    if (direction > 0) {
      const ref = this.cursor ?? this.viewStart;
      for (const change of changes) {
        if (change.time > ref + 1e-9) { target = change.time; break; }
      }
    } else {
      const ref = this.cursor ?? this.viewEnd;
      for (let i = changes.length - 1; i >= 0; i -= 1) {
        if (changes[i].time < ref - 1e-9) { target = changes[i].time; break; }
      }
    }
    if (target === undefined) return;
    this.ensureTimeVisible(target);
    this.setCursor(target);
  }

  private ensureTimeVisible(time: number): void {
    if (time >= this.viewStart && time <= this.viewEnd) return;
    const span = this.viewEnd - this.viewStart || 10;
    this.follow = false;
    this.viewStart = Math.max(0, time - span * 0.25);
    this.viewEnd = this.viewStart + span;
    this.clampView();
  }

  /** Return the current waveform canvas as a PNG data URL. */
  exportPng(): string | null {
    if (!this.signals.length) return null;
    try {
      return this.canvas.toDataURL('image/png');
    } catch {
      return null;
    }
  }

  private updateEmptyText(): void {
    if (!this.data.vars.length) {
      this.emptyEl.textContent = '运行仿真后在此显示波形';
    } else if (!this.signals.length) {
      this.emptyEl.textContent = '尚未选择波形信号：点击「添加信号」或从右侧信号面板添加';
    }
    this.paintEmptyVisibility();
  }

  private paintEmptyVisibility(): void {
    this.emptyEl.style.display = this.signals.length === 0 ? 'flex' : 'none';
    this.emptyEl.style.visibility = this.signals.length === 0 ? 'visible' : 'hidden';
  }

  private updateCursorLabel(): void {
    const label = this.cursor === null ? '—' : formatTicks(this.cursor, this.data.timescalePs);
    this.cursorLabel.textContent = `光标：${label}`;
    if (this.cursor !== null && this.rangeAnchor !== null) {
      const a = Math.min(this.cursor, this.rangeAnchor);
      const b = Math.max(this.cursor, this.rangeAnchor);
      this.deltaLabel.textContent = `区间：${formatTicks(b - a, this.data.timescalePs)}`;
      this.deltaLabel.title = `${formatTicks(a, this.data.timescalePs)} ~ ${formatTicks(b, this.data.timescalePs)}`;
    } else {
      this.deltaLabel.textContent = '';
      this.deltaLabel.title = '';
    }
  }

  private updateValues(): void {
    const rows = this.listEl.querySelectorAll<HTMLElement>('.wave-row');
    const time = this.cursor ?? this.viewStart;
    rows.forEach((row, index) => {
      const sig = this.signals[index];
      if (!sig) return;
      const valueEl = row.querySelector<HTMLElement>('.wave-value');
      if (!valueEl) return;
      const bits = valueAtTime(this.data, sig.var, time);
      const fullText = this.valueText(sig, bits);
      let text = fullText;
      if (text.length > 24) text = text.slice(0, 23) + '…';
      valueEl.textContent = text;
      valueEl.classList.toggle('unknown', isUnknown(bits));
      const refVar = this.reference && this.showReference ? this.referenceVarFor(sig) : null;
      if (refVar) {
        const refBits = this.referenceValueAt(refVar, time);
        const differs = !signalValuesEqual(bits, refBits, this.data.realIds.has(sig.var.id));
        valueEl.classList.toggle('ref-diff', differs);
        valueEl.title = `${fullText} · 参考 ${this.valueText(sig, refBits)}`;
      } else {
        valueEl.classList.remove('ref-diff');
        valueEl.title = fullText;
      }
    });
  }

  private get plotWidth(): number {
    return Math.max(10, this.canvasWrap.clientWidth - PAD_LEFT - PAD_RIGHT);
  }

  private xOf(time: number): number {
    const span = this.viewEnd - this.viewStart || 1;
    return PAD_LEFT + ((time - this.viewStart) / span) * this.plotWidth;
  }

  private timeAtX(x: number): number {
    const span = this.viewEnd - this.viewStart || 1;
    return this.viewStart + ((x - PAD_LEFT) / this.plotWidth) * span;
  }

  private rangeLimit(): number {
    return Math.max(this.data.maxTime, 1) * 1.05;
  }

  private clampView(): void {
    let span = this.viewEnd - this.viewStart;
    const limit = this.rangeLimit();
    const minSpan = Math.max(0.25, limit / 1e7);
    if (!(span > 0)) span = 10;
    span = Math.min(Math.max(span, minSpan), Math.max(limit * 1.5, minSpan));
    if (this.viewStart < 0) this.viewStart = 0;
    if (this.viewStart + span > Math.max(limit, span)) this.viewStart = Math.max(0, limit - span);
    this.viewEnd = this.viewStart + span;
  }

  private fit(): void {
    this.viewStart = 0;
    this.viewEnd = Math.max(this.data.maxTime, 1) * 1.02;
    this.follow = true;
    this.updateValues();
    this.paint();
  }

  private zoomBy(factor: number, anchor?: number): void {
    const span = this.viewEnd - this.viewStart;
    const anchorTime = anchor ?? (this.viewStart + span / 2);
    const ratio = (anchorTime - this.viewStart) / span;
    let newSpan = span * factor;
    const limit = this.rangeLimit();
    const minSpan = Math.max(0.25, limit / 1e7);
    newSpan = Math.min(Math.max(newSpan, minSpan), Math.max(limit * 1.5, minSpan));
    this.viewStart = anchorTime - ratio * newSpan;
    this.viewEnd = this.viewStart + newSpan;
    this.clampView();
    this.follow = false;
    this.updateValues();
    this.schedulePaint();
  }

  private onWheel(event: WheelEvent): void {
    if (!this.signals.length) return;
    event.preventDefault();
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const span = this.viewEnd - this.viewStart;
    if (event.shiftKey) {
      const dx = event.deltaY !== 0 ? event.deltaY : event.deltaX;
      this.viewStart += (dx / this.plotWidth) * span;
      this.viewEnd = this.viewStart + span;
      this.clampView();
      this.follow = false;
      this.updateValues();
      this.schedulePaint();
      return;
    }
    const anchor = Math.min(this.viewEnd, Math.max(this.viewStart, this.timeAtX(x)));
    this.zoomBy(event.deltaY > 0 ? 1.15 : 1 / 1.15, anchor);
  }

  private onPointerDown(event: PointerEvent): void {
    if (event.button !== 0 || !this.signals.length) return;
    this.canvas.setPointerCapture(event.pointerId);
    const rect = this.canvas.getBoundingClientRect();
    this.dragStartX = event.clientX - rect.left;
    this.dragStartViewStart = this.viewStart;
    this.dragStartViewEnd = this.viewEnd;
    this.dragShift = event.shiftKey;
    this.dragging = true;
    this.dragMoved = false;
  }

  private onPointerMove(event: PointerEvent): void {
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    const y = event.clientY - rect.top;
    if (this.dragging) {
      const dx = x - this.dragStartX;
      if (Math.abs(dx) > 3) {
        this.dragMoved = true;
        const span = this.dragStartViewEnd - this.dragStartViewStart;
        this.viewStart = this.dragStartViewStart - (dx / this.plotWidth) * span;
        this.viewEnd = this.viewStart + span;
        this.follow = false;
        this.clampView();
        this.schedulePaint();
      }
      return;
    }
    this.updateHover(x, y, event.clientX, event.clientY);
  }

  private onPointerUp(event: PointerEvent): void {
    if (!this.dragging) return;
    const rect = this.canvas.getBoundingClientRect();
    const x = event.clientX - rect.left;
    this.dragging = false;
    try { this.canvas.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    if (!this.dragMoved) {
      if (x >= PAD_LEFT && x <= PAD_LEFT + this.plotWidth) {
        const time = this.timeAtX(x);
        if (this.dragShift) {
          if (this.cursor === null) this.setCursor(time);
          this.rangeAnchor = time;
          this.updateCursorLabel();
        } else {
          this.setCursor(time);
        }
      }
    }
    this.updateValues();
    this.schedulePaint();
  }

  private setCursor(time: number): void {
    const limit = Math.max(this.data.maxTime, 0);
    this.cursor = Math.min(Math.max(time, 0), Math.max(limit, 0));
    this.updateCursorLabel();
    this.updateValues();
    this.schedulePaint();
  }

  setCursorByTime(time: number): void {
    this.setCursor(time);
  }

  /** Move the cursor using a time in picoseconds (e.g. from VCD comparison). */
  setCursorByTimePs(timePs: number): void {
    const ticks = timePs / this.data.timescalePs;
    this.ensureTimeVisible(ticks);
    this.setCursor(ticks);
  }

  private updateHover(x: number, y: number, clientX: number, clientY: number): void {
    if (!this.signals.length || y < HEADER_HEIGHT || x < PAD_LEFT || x > PAD_LEFT + this.plotWidth) {
      this.hoverTime = null;
      this.hoverRow = -1;
      this.tooltipEl.style.display = 'none';
      this.schedulePaint();
      return;
    }
    const row = Math.floor((y - HEADER_HEIGHT) / ROW_HEIGHT);
    if (row < 0 || row >= this.signals.length) {
      this.hoverTime = null;
      this.hoverRow = -1;
      this.tooltipEl.style.display = 'none';
      this.schedulePaint();
      return;
    }
    const time = this.timeAtX(x);
    this.hoverTime = time;
    this.hoverRow = row;
    const sig = this.signals[row];
    const bits = valueAtTime(this.data, sig.var, time);
    const text = this.valueText(sig, bits);
    let tooltip = `${formatTicks(time, this.data.timescalePs)}  ${sig.var.displayPath} = ${text}`;
    const refVar = this.reference && this.showReference ? this.referenceVarFor(sig) : null;
    if (refVar) tooltip += `  参考=${this.valueText(sig, this.referenceValueAt(refVar, time))}`;
    this.tooltipEl.textContent = tooltip;
    this.tooltipEl.style.display = 'block';
    const wrapRect = this.canvasWrap.getBoundingClientRect();
    let left = clientX - wrapRect.left + 12;
    let top = clientY - wrapRect.top - 28;
    const tw = this.tooltipEl.offsetWidth;
    if (left + tw > wrapRect.width - 6) left = clientX - wrapRect.left - tw - 12;
    if (top < 4) top = clientY - wrapRect.top + 18;
    this.tooltipEl.style.left = `${Math.max(4, left)}px`;
    this.tooltipEl.style.top = `${Math.max(4, top)}px`;
    this.schedulePaint();
  }

  private schedulePaint(): void {
    if (this.paintQueued) return;
    this.paintQueued = true;
    requestAnimationFrame(() => {
      this.paintQueued = false;
      this.paint();
    });
  }

  private paint(): void {
    const wrapWidth = Math.max(120, this.canvasWrap.clientWidth);
    const contentHeight = HEADER_HEIGHT + this.signals.length * ROW_HEIGHT;
    const dpr = window.devicePixelRatio || 1;
    this.canvas.style.width = `${wrapWidth}px`;
    this.canvas.style.height = `${contentHeight}px`;
    this.canvas.width = Math.max(1, Math.round(wrapWidth * dpr));
    this.canvas.height = Math.max(1, Math.round(contentHeight * dpr));
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, wrapWidth, contentHeight);
    ctx.fillStyle = '#101823';
    ctx.fillRect(0, 0, wrapWidth, contentHeight);

    if (!this.signals.length) return;
    this.clampView();
    const width = wrapWidth;
    const plotLeft = PAD_LEFT;
    const plotRight = PAD_LEFT + this.plotWidth;
    const span = this.viewEnd - this.viewStart || 1;

    // Time grid and labels.
    const targetTicks = Math.max(2, Math.floor(this.plotWidth / 95));
    const rawStep = span / targetTicks;
    const magnitude = Math.pow(10, Math.floor(Math.log10(Math.max(rawStep, 1e-12))));
    const normalized = rawStep / magnitude;
    const nice = normalized <= 1 ? 1 : normalized <= 2 ? 2 : normalized <= 5 ? 5 : 10;
    const step = nice * magnitude;
    const firstTick = Math.ceil(this.viewStart / step) * step;
    ctx.font = '11px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    ctx.textAlign = 'center';
    for (let t = firstTick, guard = 0; t <= this.viewEnd + step * 1e-9 && guard < 200; t += step, guard += 1) {
      const x = this.xOf(t);
      if (x < plotLeft - 0.5 || x > plotRight + 0.5) continue;
      ctx.strokeStyle = 'rgba(126, 150, 180, 0.13)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(x) + 0.5, HEADER_HEIGHT);
      ctx.lineTo(Math.round(x) + 0.5, contentHeight);
      ctx.stroke();
      ctx.fillStyle = '#8fa3bb';
      ctx.fillText(formatTicks(t, this.data.timescalePs), Math.min(plotRight - 18, Math.max(plotLeft + 18, x)), HEADER_HEIGHT / 2);
    }
    ctx.strokeStyle = 'rgba(126, 150, 180, 0.25)';
    ctx.beginPath();
    ctx.moveTo(0, HEADER_HEIGHT - 0.5);
    ctx.lineTo(width, HEADER_HEIGHT - 0.5);
    ctx.stroke();

    // Range measurement between the anchor and the cursor.
    if (this.cursor !== null && this.rangeAnchor !== null) {
      const xa = Math.max(plotLeft, Math.min(plotRight, this.xOf(this.rangeAnchor)));
      const xc = Math.max(plotLeft, Math.min(plotRight, this.xOf(this.cursor)));
      ctx.fillStyle = 'rgba(122, 162, 247, 0.09)';
      ctx.fillRect(Math.min(xa, xc), 0, Math.abs(xc - xa), contentHeight);
      ctx.strokeStyle = 'rgba(243, 185, 102, 0.8)';
      ctx.lineWidth = 1;
      ctx.setLineDash([4, 4]);
      ctx.beginPath();
      ctx.moveTo(Math.round(xa) + 0.5, 0);
      ctx.lineTo(Math.round(xa) + 0.5, contentHeight);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    if (this.reference && this.showReference) {
      for (let i = 0; i < this.signals.length; i += 1) this.drawReferenceMismatchBands(ctx, i);
    }

    // Waveforms.
    for (let i = 0; i < this.signals.length; i += 1) this.drawSignal(ctx, i, width);
    if (this.reference && this.showReference) {
      for (let i = 0; i < this.signals.length; i += 1) this.drawReferenceOverlay(ctx, i);
    }
    if (this.hoverTime !== null && this.hoverRow >= 0) {
      ctx.fillStyle = 'rgba(122, 162, 247, 0.07)';
      ctx.fillRect(0, HEADER_HEIGHT + this.hoverRow * ROW_HEIGHT, width, ROW_HEIGHT);
      const hx = this.xOf(this.hoverTime);
      ctx.strokeStyle = 'rgba(160, 185, 220, 0.35)';
      ctx.lineWidth = 1;
      ctx.setLineDash([3, 3]);
      ctx.beginPath();
      ctx.moveTo(Math.round(hx) + 0.5, HEADER_HEIGHT);
      ctx.lineTo(Math.round(hx) + 0.5, contentHeight);
      ctx.stroke();
      ctx.setLineDash([]);
    }

    // Cursor.
    if (this.cursor !== null && this.cursor >= this.viewStart && this.cursor <= this.viewEnd) {
      const cx = this.xOf(this.cursor);
      ctx.strokeStyle = '#5ae9bd';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(Math.round(cx) + 0.5, 0);
      ctx.lineTo(Math.round(cx) + 0.5, contentHeight);
      ctx.stroke();
      ctx.fillStyle = '#5ae9bd';
      ctx.beginPath();
      ctx.moveTo(cx - 4, 0);
      ctx.lineTo(cx + 4, 0);
      ctx.lineTo(cx, 7);
      ctx.closePath();
      ctx.fill();
    }
  }

  private drawSignal(ctx: CanvasRenderingContext2D, index: number, width: number): void {
    const sig = this.signals[index];
    const v = sig.var;
    const top = HEADER_HEIGHT + index * ROW_HEIGHT;
    const y1 = top + 6;
    const y2 = top + ROW_HEIGHT - 6;
    const mid = (y1 + y2) / 2;
    const plotLeft = PAD_LEFT;
    const plotRight = PAD_LEFT + this.plotWidth;

    ctx.strokeStyle = 'rgba(126, 150, 180, 0.10)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, top + ROW_HEIGHT - 0.5);
    ctx.lineTo(width, top + ROW_HEIGHT - 0.5);
    ctx.stroke();

    const changes = this.data.changes.get(v.id) ?? [];
    const segs = segmentsFor(changes, this.viewStart, this.viewEnd, v.width);
    const dense = segs.length > 1500;

    if (v.width <= 1 && !this.data.realIds.has(v.id)) {
      if (dense) {
        this.drawDenseScalar(ctx, sig, plotLeft, plotRight, y1, y2, mid);
        return;
      }
      let prevY: number | null = null;
      let prevX = -Infinity;
      for (const seg of segs) {
        const x0 = Math.max(plotLeft, this.xOf(seg.t0));
        const x1 = Math.min(plotRight, this.xOf(seg.t1));
        if (x1 < plotLeft || x0 > plotRight || x1 < x0) continue;
        const ch = seg.value[0]?.toLowerCase() ?? 'x';
        let y: number;
        let color: string;
        let dash = false;
        if (ch === '0' || ch === '1') {
          y = ch === '1' ? y1 : y2;
          color = sig.color;
        } else if (ch === 'z') {
          y = mid;
          color = '#bd9df7';
          dash = true;
        } else {
          y = mid;
          color = '#f3b966';
          dash = true;
        }
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        if (prevY !== null && Math.abs(prevY - y) > 0.2 && x0 >= prevX) {
          ctx.moveTo(x0, prevY);
          ctx.lineTo(x0, y);
        }
        ctx.moveTo(x0, y);
        ctx.lineTo(Math.max(x0, x1), y);
        if (dash) ctx.setLineDash([3, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
        prevY = y;
        prevX = x1;
      }
      return;
    }

    // Bus (or real) rendering.
    if (dense) {
      ctx.fillStyle = alpha(sig.color, 0.10);
      ctx.fillRect(plotLeft, y1, plotRight - plotLeft, y2 - y1);
      ctx.strokeStyle = alpha(sig.color, 0.7);
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(plotLeft, y1);
      ctx.lineTo(plotRight, y1);
      ctx.moveTo(plotLeft, y2);
      ctx.lineTo(plotRight, y2);
      ctx.stroke();
      return;
    }
    const inset = 3;
    for (const seg of segs) {
      const x0 = Math.max(plotLeft, this.xOf(seg.t0));
      const x1 = Math.min(plotRight, this.xOf(seg.t1));
      if (x1 < plotLeft || x0 > plotRight) continue;
      const segW = x1 - x0;
      if (segW < 0.5) continue;
      const raw = seg.value;
      const unknown = isUnknown(raw);
      const color = unknown
        ? (/^[z]+$/i.test(raw) ? '#bd9df7' : '#f3b966')
        : sig.color;
      const ins = Math.min(inset, segW / 2);
      if (segW >= 2.5) {
        ctx.beginPath();
        ctx.moveTo(x0, mid);
        ctx.lineTo(x0 + ins, y1);
        ctx.lineTo(x1 - ins, y1);
        ctx.lineTo(x1, mid);
        ctx.lineTo(x1 - ins, y2);
        ctx.lineTo(x0 + ins, y2);
        ctx.closePath();
        ctx.fillStyle = alpha(color, 0.14);
        ctx.fill();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.25;
        ctx.stroke();
      } else {
        ctx.strokeStyle = color;
        ctx.lineWidth = 1.25;
        ctx.beginPath();
        ctx.moveTo(x0, mid);
        ctx.lineTo(x1, mid);
        ctx.stroke();
      }
      if (segW > 34) {
        let text = this.valueText(sig, raw);
        ctx.font = '10px "Cascadia Code", "Consolas", "Liberation Mono", monospace';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const maxWidth = segW - 10;
        if (ctx.measureText(text).width > maxWidth) {
          while (text.length > 1 && ctx.measureText(text + '…').width > maxWidth) text = text.slice(0, -1);
          text += '…';
        }
        if (text) {
          ctx.fillStyle = unknown ? '#f3c98b' : '#dbe6f3';
          ctx.fillText(text, (x0 + x1) / 2, mid + 0.5);
        }
      }
    }
  }

  private drawReferenceMismatchBands(ctx: CanvasRenderingContext2D, index: number): void {
    const sig = this.signals[index];
    const refVar = this.referenceVarFor(sig);
    if (!refVar) return;
    const top = HEADER_HEIGHT + index * ROW_HEIGHT;
    const plotLeft = PAD_LEFT;
    const plotRight = PAD_LEFT + this.plotWidth;
    ctx.fillStyle = 'rgba(255, 92, 108, 0.12)';
    for (const seg of this.referenceMismatchIntervals(sig, refVar)) {
      const x0 = Math.max(plotLeft, this.xOf(seg.t0));
      const x1 = Math.min(plotRight, this.xOf(seg.t1));
      if (x1 > x0) ctx.fillRect(x0, top, x1 - x0, ROW_HEIGHT);
    }
  }

  private drawReferenceOverlay(ctx: CanvasRenderingContext2D, index: number): void {
    if (!this.reference) return;
    const sig = this.signals[index];
    const refVar = this.referenceVarFor(sig);
    if (!refVar) return;
    if (this.reference.data.realIds.has(refVar.id)) return;
    const top = HEADER_HEIGHT + index * ROW_HEIGHT;
    const y1 = top + 6;
    const y2 = top + ROW_HEIGHT - 6;
    const mid = (y1 + y2) / 2;
    const plotLeft = PAD_LEFT;
    const plotRight = PAD_LEFT + this.plotWidth;
    const segs = segmentsFor(this.referenceChangesFor(refVar), this.viewStart, this.viewEnd, refVar.width);
    if (!segs.length || segs.length > 1500) return;
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 143, 179, 0.95)';
    ctx.lineWidth = 1.15;
    ctx.setLineDash([3, 3]);
    if (refVar.width <= 1) {
      let prevY: number | null = null;
      let prevX = -Infinity;
      for (const seg of segs) {
        const x0 = Math.max(plotLeft, this.xOf(seg.t0));
        const x1 = Math.min(plotRight, this.xOf(seg.t1));
        if (x1 < plotLeft || x0 > plotRight || x1 < x0) continue;
        const ch = seg.value[0]?.toLowerCase() ?? 'x';
        const y = ch === '1' ? y1 : ch === '0' ? y2 : mid;
        ctx.beginPath();
        if (prevY !== null && Math.abs(prevY - y) > 0.2 && x0 >= prevX) {
          ctx.moveTo(x0, prevY);
          ctx.lineTo(x0, y);
        }
        ctx.moveTo(x0, y);
        ctx.lineTo(Math.max(x0, x1), y);
        ctx.stroke();
        prevY = y;
        prevX = x1;
      }
    } else {
      const yTop = y1 + 2;
      const yBot = y2 - 2;
      const m = (yTop + yBot) / 2;
      const inset = 3;
      for (const seg of segs) {
        const x0 = Math.max(plotLeft, this.xOf(seg.t0));
        const x1 = Math.min(plotRight, this.xOf(seg.t1));
        if (x1 < plotLeft || x0 > plotRight || x1 < x0) continue;
        const segW = x1 - x0;
        if (segW < 0.5) continue;
        const ins = Math.min(inset, segW / 2);
        ctx.beginPath();
        if (segW >= 4) {
          ctx.moveTo(x0, m);
          ctx.lineTo(x0 + ins, yTop);
          ctx.lineTo(x1 - ins, yTop);
          ctx.lineTo(x1, m);
          ctx.lineTo(x1 - ins, yBot);
          ctx.lineTo(x0 + ins, yBot);
          ctx.closePath();
        } else {
          ctx.moveTo(x0, m);
          ctx.lineTo(x1, m);
        }
        ctx.stroke();
      }
    }
    ctx.restore();
  }

  private drawDenseScalar(ctx: CanvasRenderingContext2D, sig: WaveSignal, left: number, right: number,
    y1: number, y2: number, mid: number): void {
    const span = this.viewEnd - this.viewStart || 1;
    const width = Math.max(1, Math.round(right - left));
    let prevState = '';
    let runStart = 0;
    for (let px = 0; px <= width; px += 1) {
      const t = this.viewStart + (px / width) * span;
      const raw = valueAtTime(this.data, sig.var, t);
      const ch = raw[0]?.toLowerCase() ?? 'x';
      const state = ch === '0' || ch === '1' ? ch : ch === 'z' ? 'z' : 'x';
      if (state !== prevState) {
        if (prevState) this.strokeScalarRun(ctx, sig, left + runStart, left + px, prevState, y1, y2, mid);
        prevState = state;
        runStart = px;
      }
    }
    if (prevState) this.strokeScalarRun(ctx, sig, left + runStart, right, prevState, y1, y2, mid);
  }

  private strokeScalarRun(ctx: CanvasRenderingContext2D, sig: WaveSignal, x0: number, x1: number,
    state: string, y1: number, y2: number, mid: number): void {
    let y: number;
    let color: string;
    let dash = false;
    if (state === '1') { y = y1; color = sig.color; }
    else if (state === '0') { y = y2; color = sig.color; }
    else if (state === 'z') { y = mid; color = '#bd9df7'; dash = true; }
    else { y = mid; color = '#f3b966'; dash = true; }
    ctx.strokeStyle = color;
    ctx.lineWidth = 1.4;
    ctx.beginPath();
    ctx.moveTo(x0, y);
    ctx.lineTo(x1, y);
    if (dash) ctx.setLineDash([3, 3]);
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /** Format simulation ticks using the VCD timescale once the header is known. */
  formatTime(ticks: number): string {
    return this.data.headerDone ? formatTicks(ticks, this.data.timescalePs) : `${ticks} tick`;
  }

  /** Focus the waveform area (used after adding signals). */
  focus(): void {
    this.canvas.focus?.();
  }

  scrollTop(value: number): void {
    this.bodyEl.scrollTop = value;
  }
}

export { div, button, ROW_HEIGHT, HEADER_HEIGHT };
