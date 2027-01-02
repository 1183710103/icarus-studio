/*
 * Netlist / schematic view controller (M2).
 * Reuses the reference project's Yosys JSON compiler (design.ts), schematic
 * renderer (schematic.ts) and quick interactive netlist simulator (QIS,
 * simulation.ts via sim-worker.ts).
 */
import {
  compile, formatValue as formatDesignValue, parseValue as parseDesignValue, logicState,
  type Design, type Part, type Radix as DesignRadix, type Scope, type Signal, type Vector,
} from '../design';
import { Schematic, defaultPalette } from '../schematic';
import { criticalPath } from '../critical-path';
import { errorMessage, translate, type Message } from '../i18n';
import type { Frame, Request } from '../sim-worker';
import type { Netlist } from '../protocol';
import type { Deposit, Memory } from '../memory';
import type {
  NetlistPalette, OpenTextFileRequest, ProjectData, SaveFileRequest, SynthResult, SynthStats,
  TextFile, TimingSettings,
} from './protocol';
import { defaultDelay } from '../simulation';
import { coerceStimulus, parseStimulusBits, validateStimulus } from './stimulus';
import { formatTimePs } from './vcd';
import {
  DEFAULT_NETLIST_PALETTE, NETLIST_PALETTE_FIELDS, NETLIST_PALETTE_PRESETS, findPalettePreset,
  normalizeNetlistPalette,
} from '../netlist-palette';
import {
  createMemoryImageDeposits, formatMemoryAddress, parseMemoryImage, serializeMemoryImage,
  type MemoryImageFormat,
} from '../memory-image';
import {
  fullQisWaveView, normalizeQisWaveView, panQisWaveView, qisWaveTickToX, qisWaveXToTick,
  zoomQisWaveView, type QisWaveView,
} from './qis-wave-view';
import {
  findSourceProbeMatches, resolvePartSourceLocation, type SourceProbeMatch,
} from './cross-probe';
import {
  LARGE_SCOPE_RENDER_LIMIT, qisInteractivePolicy, shouldDeferScopeRender,
} from './netlist-scale';

export interface NetlistControllerOptions {
  openSource(file: string, line: number): void;
  showNetlist?(): void;
  notify(message: string, kind?: 'info' | 'success' | 'error'): void;
  setStatus(text: string, kind?: 'ok' | 'error' | ''): void;
  log(text: string, kind?: 'sys' | 'stderr'): void;
  saveTiming(timing: TimingSettings): Promise<void>;
  savePalette(palette: NetlistPalette): Promise<void>;
  loadStimulus(top: string): Promise<unknown | null>;
  openTextFile(req?: OpenTextFileRequest): Promise<TextFile | null>;
  saveFile(req: SaveFileRequest): Promise<string | null>;
}

const STEP_PS = 50;
const TICKS_PER_NS = 1000 / STEP_PS;

function formatDelayNs(ns: number): string {
  return String(Number(ns.toFixed(3)));
}

function byId<T extends HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少界面元素 #${id}`);
  return el as T;
}

function makeEl<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function errorText(error: unknown): string {
  const content = errorMessage(error);
  return typeof content === 'string' ? content : translate(content);
}

function pct(value: number): string {
  return `${Math.round(value * 100)}%`;
}

function colorAlpha(hex: string, alpha: number): string {
  const raw = /^#[0-9a-f]{6}$/i.test(hex) ? hex.slice(1) : '5ae9bd';
  const value = Number.parseInt(raw, 16);
  return `rgba(${(value >> 16) & 0xff}, ${(value >> 8) & 0xff}, ${value & 0xff}, ${alpha})`;
}

function qisTickLabel(ticks: number): string {
  const ps = ticks * STEP_PS;
  return ps === 0 ? '0 ns' : formatTimePs(ps);
}

export class NetlistController {
  private readonly schematic: Schematic;
  private readonly options: NetlistControllerOptions;
  private netlist: Netlist | null = null;
  private design: Design | null = null;
  private top = '';
  private templateLabel = '';
  private stats: SynthStats | null = null;
  private logicDepth: number | undefined;
  private signalsById = new Map<string, Signal>();
  private scopes: string[] = [];
  private interactive = false;
  private interactiveReason = '';
  private totalParts = 0;
  private projectRoot = '';

  private worker: Worker | null = null;
  private version = 0;
  private frame: Frame | undefined;
  private pendingFrame: Frame | undefined;
  private framePaint = 0;
  private simulationError = '';
  private cursor = 0;
  private playing = false;
  private playTimer: ReturnType<typeof setInterval> | undefined;
  private netlistPalette: NetlistPalette = { ...DEFAULT_NETLIST_PALETTE };
  private palette = { ...defaultPalette };
  private scopeDeferred = false;
  private qisWaveView: QisWaveView = { start: 0, end: 1 };
  private cellDelays = new Map<string, number>();
  private timingConfig: TimingSettings = { clockPeriodNs: 1, endNs: 100, delaysNs: {} };
  private periodTicks = 20;
  private endTicks = 2000;
  private criticalTicks: number | undefined;
  private criticalLevels: number | undefined;
  private selectedPart: Part | null = null;
  private selectedSignal: Signal | null = null;
  private memoryDeposits: Deposit[] = [];
  private selectedMemoryId = '';
  private memoryPage = 0;
  private memorySelectedAddress: number | null = null;
  private memoryRadix: DesignRadix = 'hex';
  private readonly memoryPageSize = 32;
  private waveSignalIds: string[] = [];
  private waveSelectedSignalId = '';
  private criticalEnabled = false;
  private needsFitOnShow = false;
  private importingMemoryId = '';
  private exportingMemoryId = '';
  private pendingImportFile: TextFile | null = null;
  private paletteDialogOriginal: NetlistPalette | null = null;
  private probeMatches: SourceProbeMatch[] = [];
  private probeFile = '';
  private probeStartLine = 1;
  private probeEndLine = 1;
  private activeProbeIndex = -1;

  constructor(options: NetlistControllerOptions) {
    this.options = options;
    const host = byId('schematic');
    host.replaceChildren(makeEl('div', 'empty', '尚未综合。点击顶部「综合」或设置综合模板后生成网表原理图。'));
    this.schematic = new Schematic(
      host,
      (part, alternate) => { void this.handlePart(part, alternate); },
      () => { /* wire click is handled by the schematic's own highlight pinning */ },
      () => { /* zoom readout not shown in this workbench */ },
    );
    this.bindToolbar();
    this.bindSideTabs();
    this.bindTimingDialog();
    this.bindMemoryDialogs();
    this.bindPaletteDialog();
    this.applyPalette(DEFAULT_NETLIST_PALETTE);
  }

  hasDesign(): boolean {
    return !!this.design;
  }

  /** Update the project palette immediately (used by project open and live preview). */
  setPalette(palette: NetlistPalette): void {
    this.applyPalette(palette);
  }

  getPalette(): NetlistPalette {
    return { ...this.netlistPalette };
  }

  private bindToolbar(): void {
    byId<HTMLInputElement>('netlist-time').addEventListener('input', event => {
      const input = event.target as HTMLInputElement;
      this.stopPlaying();
      this.setCursor(Number(input.value));
    });
    byId<HTMLButtonElement>('netlist-play').onclick = () => { this.togglePlaying(); };
    byId<HTMLButtonElement>('netlist-fit').onclick = () => { this.schematic.fit(); };
    byId<HTMLButtonElement>('netlist-zoom-in').onclick = () => { this.schematic.scale(1.25); };
    byId<HTMLButtonElement>('netlist-zoom-out').onclick = () => { this.schematic.scale(0.8); };
    const criticalBtn = byId<HTMLButtonElement>('netlist-critical');
    criticalBtn.onclick = () => {
      this.criticalEnabled = !this.criticalEnabled;
      criticalBtn.setAttribute('aria-pressed', String(this.criticalEnabled));
      this.refreshCriticalPath();
    };
    byId<HTMLButtonElement>('netlist-timing').onclick = () => { this.openTimingDialog(); };
    byId<HTMLButtonElement>('netlist-palette').onclick = () => { this.openPaletteDialog(); };
    byId<HTMLButtonElement>('netlist-stimulus').onclick = () => { void this.loadStimulusIntoQis(); };
  }

  private bindTimingDialog(): void {
    const dialog = byId<HTMLDialogElement>('timing-dialog');
    byId('timing-close').onclick = () => dialog.close();
    byId('timing-cancel').onclick = () => dialog.close();
    byId('timing-reset').onclick = () => this.resetTimingDialog();
    byId<HTMLFormElement>('timing-form').onsubmit = event => { void this.applyTimingDialog(event); };
  }

  private applyPalette(raw: NetlistPalette): void {
    const palette = normalizeNetlistPalette(raw);
    this.netlistPalette = palette;
    this.palette = {
      '0': palette.logic0, '1': palette.logic1, x: palette.logicX, z: palette.logicZ,
    };
    const host = byId('schematic');
    const vars: [string, string][] = [
      ['--other-stroke', palette.cellStroke],
      ['--other-fill', palette.cellFill],
      ['--input-stroke', palette.inputStroke],
      ['--input-fill', palette.inputFill],
      ['--output-stroke', palette.outputStroke],
      ['--output-fill', palette.outputFill],
      ['--inout-stroke', palette.inoutStroke],
      ['--inout-fill', palette.inoutFill],
      ['--bus-outline', palette.busOutline],
      ['--diagram-background', palette.background],
      ['--critical-color', palette.critical],
    ];
    for (const [name, value] of vars) host.style.setProperty(name, value);
    if (this.design) {
      this.schematic.update(this.frame?.values ?? [], this.palette, signal => signal.width === 1 ? 'bin' : 'hex', '');
      this.drawQisWavePanel();
    }
  }

  private bindMemoryDialogs(): void {
    const importDialog = byId<HTMLDialogElement>('memory-import-dialog');
    byId('memory-import-close').onclick = () => importDialog.close();
    byId('memory-import-cancel').onclick = () => importDialog.close();
    byId('memory-import-choose').onclick = () => { void this.chooseMemoryImportFile(); };
    byId<HTMLFormElement>('memory-import-form').onsubmit = event => { this.applyMemoryImportDialog(event); };
    byId('memory-import-time').addEventListener('change', () => this.updateMemoryImportTargetText());

    const exportDialog = byId<HTMLDialogElement>('memory-export-dialog');
    byId('memory-export-close').onclick = () => exportDialog.close();
    byId('memory-export-cancel').onclick = () => exportDialog.close();
    byId<HTMLFormElement>('memory-export-form').onsubmit = event => { void this.applyMemoryExportDialog(event); };
  }

  private bindPaletteDialog(): void {
    const dialog = byId<HTMLDialogElement>('palette-dialog');
    const presetSelect = byId<HTMLSelectElement>('palette-preset');
    presetSelect.replaceChildren();
    for (const preset of NETLIST_PALETTE_PRESETS) {
      const opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = preset.label;
      presetSelect.append(opt);
    }
    const custom = document.createElement('option');
    custom.value = 'custom';
    custom.textContent = '自定义';
    presetSelect.append(custom);
    presetSelect.onchange = () => {
      const preset = NETLIST_PALETTE_PRESETS.find(item => item.id === presetSelect.value);
      if (!preset) return;
      this.writePaletteInputs(preset.palette);
      this.previewPaletteDialog();
    };
    const fields = byId('palette-fields');
    fields.replaceChildren();
    for (const field of NETLIST_PALETTE_FIELDS) {
      const label = makeEl('label', 'palette-field');
      const text = makeEl('span', 'palette-field-label', field.label);
      const input = document.createElement('input');
      input.type = 'color';
      input.id = `palette-field-${field.key}`;
      input.className = 'palette-color';
      input.addEventListener('input', () => {
        presetSelect.value = findPalettePreset(this.readPaletteInputs());
        this.previewPaletteDialog();
      });
      label.append(text, input);
      fields.append(label);
    }
    byId('palette-close').onclick = () => this.cancelPaletteDialog();
    byId('palette-cancel').onclick = () => this.cancelPaletteDialog();
    byId('palette-reset').onclick = () => {
      this.writePaletteInputs(DEFAULT_NETLIST_PALETTE);
      this.previewPaletteDialog();
    };
    byId<HTMLFormElement>('palette-form').onsubmit = event => { void this.applyPaletteDialog(event); };
    dialog.addEventListener('cancel', event => {
      event.preventDefault();
      this.cancelPaletteDialog();
    });
  }

  private readPaletteInputs(): NetlistPalette {
    const raw: Record<string, string> = {};
    for (const field of NETLIST_PALETTE_FIELDS) {
      const input = document.getElementById(`palette-field-${field.key}`) as HTMLInputElement | null;
      raw[field.key] = input?.value ?? this.netlistPalette[field.key];
    }
    return normalizeNetlistPalette(raw);
  }

  private writePaletteInputs(palette: NetlistPalette): void {
    const normalized = normalizeNetlistPalette(palette);
    for (const field of NETLIST_PALETTE_FIELDS) {
      const input = document.getElementById(`palette-field-${field.key}`) as HTMLInputElement | null;
      if (input) input.value = normalized[field.key];
    }
  }

  private previewPaletteDialog(): void {
    byId('palette-error').textContent = '';
    this.applyPalette(this.readPaletteInputs());
  }

  private openPaletteDialog(): void {
    const dialog = byId<HTMLDialogElement>('palette-dialog');
    this.paletteDialogOriginal = { ...this.netlistPalette };
    this.writePaletteInputs(this.netlistPalette);
    byId<HTMLSelectElement>('palette-preset').value = findPalettePreset(this.netlistPalette);
    byId('palette-error').textContent = '';
    if (!dialog.open) dialog.showModal();
  }

  private cancelPaletteDialog(): void {
    if (this.paletteDialogOriginal) {
      this.applyPalette(this.paletteDialogOriginal);
      this.paletteDialogOriginal = null;
    }
    const dialog = byId<HTMLDialogElement>('palette-dialog');
    if (dialog.open) dialog.close();
  }

  private async applyPaletteDialog(event: Event): Promise<void> {
    event.preventDefault();
    const palette = this.readPaletteInputs();
    try {
      await this.options.savePalette(palette);
    } catch (error) {
      byId('palette-error').textContent = errorText(error);
      return;
    }
    this.applyPalette(palette);
    this.paletteDialogOriginal = null;
    byId<HTMLDialogElement>('palette-dialog').close();
    this.options.notify('网表配色已保存并应用', 'success');
  }

  private openTimingDialog(): void {
    if (!this.design) return;
    const dialog = byId<HTMLDialogElement>('timing-dialog');
    byId<HTMLInputElement>('timing-period').value = formatDelayNs(this.timingConfig.clockPeriodNs);
    byId<HTMLInputElement>('timing-end').value = formatDelayNs(this.timingConfig.endNs);
    byId('timing-error').textContent = '';
    const list = byId('timing-cell-list');
    list.replaceChildren();
    const counts = new Map<string, number>();
    for (const cell of this.design.cells) counts.set(cell.type, (counts.get(cell.type) ?? 0) + 1);
    const entries = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
    for (const [type, count] of entries) {
      const defNs = defaultDelay(type) * STEP_PS / 1000;
      const curTicks = this.cellDelays.get(type) ?? defaultDelay(type);
      const row = makeEl('div', 'timing-cell-row');
      row.dataset.type = type;
      row.dataset.defaultNs = String(defNs);
      const name = makeEl('span', 'timing-cell-name', type);
      name.title = type;
      const countEl = makeEl('span', 'timing-cell-count', `×${count}`);
      const input = document.createElement('input');
      input.type = 'number';
      input.className = 'text-input mono timing-cell-input';
      input.min = '0';
      input.max = '1000000';
      input.step = '0.05';
      input.value = formatDelayNs(curTicks * STEP_PS / 1000);
      input.title = `默认 ${formatDelayNs(defNs)} ns`;
      const def = makeEl('span', 'timing-cell-default', `默认 ${formatDelayNs(defNs)} ns`);
      row.append(name, countEl, input, def);
      list.append(row);
    }
    if (!entries.length) list.append(makeEl('div', 'netlist-empty', '此网表没有可配置的单元。'));
    byId('timing-summary').textContent = this.timingSummaryText();
    dialog.showModal();
  }

  private timingSummaryText(): string {
    const format = (ticks: number) => formatTimePs(ticks * STEP_PS);
    if (this.criticalTicks === undefined) {
      return `时钟周期 ${format(this.periodTicks)}，结束时间 ${format(this.endTicks)}；当前没有可分析的关键路径。`;
    }
    return `当前估算：关键路径 ${format(this.criticalTicks)} · ${this.criticalLevels ?? '—'} 级，` +
      `时钟周期 ${format(this.periodTicks)}，余量 ${this.slackText(this.criticalTicks)}，` +
      `最长逻辑级数 ${this.logicDepth ?? '—'}。修改后点击「应用」生效。`;
  }

  private resetTimingDialog(): void {
    byId<HTMLInputElement>('timing-period').value = '1';
    byId<HTMLInputElement>('timing-end').value = '100';
    byId('timing-error').textContent = '';
    byId('timing-cell-list').querySelectorAll<HTMLElement>('.timing-cell-row').forEach(row => {
      const input = row.querySelector<HTMLInputElement>('.timing-cell-input');
      if (input) input.value = row.dataset.defaultNs ?? '1';
    });
  }

  private async applyTimingDialog(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.design) return;
    const errorEl = byId('timing-error');
    errorEl.textContent = '';
    const period = Number(byId<HTMLInputElement>('timing-period').value);
    const end = Number(byId<HTMLInputElement>('timing-end').value);
    if (!Number.isFinite(period) || period < 0.05 || period > 1e6) {
      errorEl.textContent = '时钟周期必须在 0.05 ns 到 1000000 ns 之间';
      return;
    }
    if (!Number.isFinite(end) || end < period || end > 1e7) {
      errorEl.textContent = '结束时间必须不小于时钟周期且不超过 10000000 ns';
      return;
    }
    const delaysNs: Record<string, number> = {};
    for (const row of byId('timing-cell-list').querySelectorAll<HTMLElement>('.timing-cell-row')) {
      const type = row.dataset.type;
      if (!type) continue;
      const input = row.querySelector<HTMLInputElement>('.timing-cell-input');
      const raw = input?.value.trim() || row.dataset.defaultNs || '0';
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0 || value > 1e6) {
        errorEl.textContent = `单元 ${type} 的延时必须在 0 到 1000000 ns 之间`;
        return;
      }
      const ticks = Math.round(value * TICKS_PER_NS);
      if (ticks !== defaultDelay(type)) delaysNs[type] = Math.round(ticks * STEP_PS) / 1000;
    }
    const timing: TimingSettings = {
      clockPeriodNs: Math.round(period * 1000) / 1000,
      endNs: Math.round(end * 1000) / 1000,
      delaysNs,
    };
    try {
      await this.options.saveTiming(timing);
    } catch (error) {
      errorEl.textContent = errorText(error);
      return;
    }
    this.applyTimingConfig(timing);
    this.updateCriticalMetrics();
    this.renderStats();
    this.syncRuntimeTiming();
    byId<HTMLDialogElement>('timing-dialog').close();
    this.options.notify('时序设置已保存并应用', 'success');
  }

  private syncRuntimeTiming(): void {
    const input = byId<HTMLInputElement>('netlist-time');
    input.max = String(this.endTicks);
    if (this.cursor > this.endTicks) this.cursor = this.endTicks;
    input.value = String(this.cursor);
    this.qisWaveView = fullQisWaveView(this.endTicks);
    this.updateTimeLabel();
    if (this.interactive && this.worker) {
      this.sendRequest({
        type: 'config',
        timing: { period: this.periodTicks, end: this.endTicks },
        delays: Object.fromEntries(this.cellDelays),
      });
    }
    this.refreshCriticalPath();
    this.drawQisWavePanel();
  }

  private bindSideTabs(): void {
    document.querySelectorAll<HTMLButtonElement>('.netlist-side-tab').forEach(btn => {
      btn.onclick = () => {
        const side = btn.dataset.netSide;
        this.selectSideTab(side === 'signal' ? 'signal' : side === 'memory' ? 'memory' : side === 'wave' ? 'wave' : 'stats');
      };
    });
  }

  private selectSideTab(tab: 'stats' | 'signal' | 'memory' | 'wave'): void {
    document.querySelectorAll<HTMLButtonElement>('.netlist-side-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.netSide === tab);
    });
    byId('netlist-side-stats').hidden = tab !== 'stats';
    byId('netlist-side-signal').hidden = tab !== 'signal';
    byId('netlist-side-memory').hidden = tab !== 'memory';
    byId('netlist-side-wave').hidden = tab !== 'wave';
    if (tab === 'memory') this.renderMemoryPanel();
    if (tab === 'wave') {
      this.renderQisWavePanel();
      this.sendRequest();
    }
  }

  clear(): void {
    this.stopPlaying();
    this.worker?.terminate();
    this.worker = null;
    this.netlist = null;
    this.design = null;
    this.stats = null;
    this.top = '';
    this.frame = undefined;
    this.pendingFrame = undefined;
    this.simulationError = '';
    this.selectedPart = null;
    this.selectedSignal = null;
    this.memoryDeposits = [];
    this.selectedMemoryId = '';
    this.memoryPage = 0;
    this.memorySelectedAddress = null;
    this.waveSignalIds = [];
    this.waveSelectedSignalId = '';
    this.scopes = [];
    this.signalsById.clear();
    this.interactive = false;
    this.interactiveReason = '';
    this.scopeDeferred = false;
    this.qisWaveView = { start: 0, end: 1 };
    this.criticalEnabled = false;
    this.criticalTicks = undefined;
    this.criticalLevels = undefined;
    this.probeMatches = [];
    this.activeProbeIndex = -1;
    const criticalBtn = byId<HTMLButtonElement>('netlist-critical');
    criticalBtn.setAttribute('aria-pressed', 'false');
    criticalBtn.disabled = true;
    byId('netlist-critical-label').textContent = '';
    this.setToolbarEnabled(false);
    byId('netlist-breadcrumb').replaceChildren();
    byId('netlist-side-stats').replaceChildren(makeEl('div', 'netlist-empty', '尚未综合。'));
    byId('netlist-side-signal').replaceChildren(makeEl('div', 'netlist-empty', '尚未综合。'));
    byId('netlist-side-memory').replaceChildren(makeEl('div', 'netlist-empty', '尚未综合。'));
    byId('netlist-side-wave').replaceChildren(makeEl('div', 'netlist-empty', '尚未综合。'));
    byId('netlist-status').textContent = '尚未综合';
    byId('netlist-status').className = 'netlist-status';
    const host = byId('schematic');
    host.replaceChildren(makeEl('div', 'empty', '尚未综合。点击顶部「综合」或设置综合模板后生成网表原理图。'));
    this.options.setStatus('尚未综合');
  }

  private setToolbarEnabled(hasDesign: boolean): void {
    const interactive = hasDesign && this.interactive;
    byId<HTMLInputElement>('netlist-time').disabled = !interactive;
    byId<HTMLButtonElement>('netlist-play').disabled = !interactive;
    byId<HTMLButtonElement>('netlist-timing').disabled = !hasDesign;
    byId<HTMLButtonElement>('netlist-palette').disabled = !hasDesign;
    byId<HTMLButtonElement>('netlist-stimulus').disabled = !hasDesign || !this.interactive;
    byId<HTMLButtonElement>('netlist-fit').disabled = !hasDesign;
    byId<HTMLButtonElement>('netlist-zoom-in').disabled = !hasDesign;
    byId<HTMLButtonElement>('netlist-zoom-out').disabled = !hasDesign;
  }

  /** Called when the netlist view becomes visible. */
  onShown(): void {
    if (this.design && this.needsFitOnShow) {
      this.needsFitOnShow = false;
      requestAnimationFrame(() => { try { this.schematic.fit(); } catch { /* ignore */ } });
    }
  }

  loadResult(result: SynthResult, templateLabel: string, project: ProjectData): boolean {
    if (!result.ok || !result.netlistJson || !result.top) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.netlistJson);
    } catch (error) {
      this.options.notify(`网表 JSON 解析失败：${(error as Error).message}`, 'error');
      return false;
    }
    let source: Netlist | undefined;
    if (result.sourceJson) {
      try {
        source = JSON.parse(result.sourceJson) as Netlist;
      } catch { source = undefined; }
    }
    let design: Design;
    try {
      design = compile(parsed as Netlist, result.top, source ?? parsed as Netlist);
    } catch (error) {
      this.options.notify(`网表编译失败：${errorText(error)}`, 'error');
      this.options.log(`[网表] 编译失败：${errorText(error)}\n`, 'stderr');
      return false;
    }

    this.stopPlaying();
    this.worker?.terminate();
    this.worker = null;
    this.netlist = parsed as Netlist;
    this.design = design;
    this.projectRoot = project.root;
    this.top = result.top;
    this.templateLabel = templateLabel;
    this.stats = result.stats ?? null;
    this.version = 0;
    this.frame = undefined;
    this.pendingFrame = undefined;
    this.framePaint = 0;
    this.simulationError = '';
    this.cursor = 0;
    this.selectedPart = null;
    this.selectedSignal = null;
    this.memoryDeposits = [];
    this.selectedMemoryId = '';
    this.memoryPage = 0;
    this.memorySelectedAddress = null;
    this.memoryRadix = 'hex';
    const defaultWaves = design.signals.filter(s => s.direction && s.bits && !s.name.includes('.')).slice(0, 8);
    const fallbackWaves = design.signals.filter(s => s.bits).slice(0, 4);
    this.waveSignalIds = (defaultWaves.length ? defaultWaves : fallbackWaves).map(s => s.id);
    this.waveSelectedSignalId = design.signals[0]?.id ?? '';
    this.scopes = [design.root];
    this.signalsById.clear();
    for (const signal of design.signals) this.signalsById.set(signal.id, signal);
    this.totalParts = design.scopes.reduce((sum, scope) => sum + scope.parts.length, 0);
    const policy = qisInteractivePolicy({ totalParts: this.totalParts, bitCount: design.bitCount });
    this.interactive = policy.interactive;
    this.interactiveReason = policy.reason;
    this.applyTimingConfig(project.config.timing ?? { clockPeriodNs: 1, endNs: 100, delaysNs: {} });
    this.qisWaveView = fullQisWaveView(this.endTicks);
    this.scopeDeferred = false;
    this.probeMatches = [];
    this.activeProbeIndex = -1;
    this.applyPalette(project.config.netlistPalette ?? DEFAULT_NETLIST_PALETTE);
    this.updateCriticalMetrics();
    this.criticalEnabled = false;
    const criticalBtn = byId<HTMLButtonElement>('netlist-critical');
    criticalBtn.setAttribute('aria-pressed', 'false');
    criticalBtn.disabled = true;
    byId('netlist-critical-label').textContent = '';
    this.needsFitOnShow = true;

    this.setToolbarEnabled(true);
    const timeInput = byId<HTMLInputElement>('netlist-time');
    timeInput.max = String(this.endTicks);
    timeInput.value = '0';
    this.updateTimeLabel();
    byId('netlist-play').textContent = '播放';
    this.renderStats();
    this.renderSignalDetailPlaceholder();
    this.renderMemoryPanel();
    this.renderQisWavePanel();
    this.selectSideTab('stats');
    byId('netlist-side-stats').scrollTop = 0;

    if (this.interactive) {
      this.ensureWorker();
      this.sendRequest({
        type: 'load', design,
        timing: { period: this.periodTicks, end: this.endTicks },
        delays: Object.fromEntries(this.cellDelays),
      });
      this.setNetlistStatus('快速仿真：加载中…');
    } else {
      this.setNetlistStatus(`设计较大（${policy.reason}），已关闭交互快速仿真`, '');
    }
    this.showScope();
    return true;
  }

  private applyTimingConfig(timing: TimingSettings): void {
    this.timingConfig = {
      clockPeriodNs: timing.clockPeriodNs,
      endNs: timing.endNs,
      delaysNs: { ...timing.delaysNs },
    };
    this.periodTicks = Math.max(1, Math.round(timing.clockPeriodNs * TICKS_PER_NS));
    this.endTicks = Math.max(this.periodTicks, Math.round(timing.endNs * TICKS_PER_NS));
    this.cellDelays = new Map();
    for (const [type, ns] of Object.entries(timing.delaysNs)) {
      const ticks = Math.round(ns * TICKS_PER_NS);
      if (ticks !== defaultDelay(type)) this.cellDelays.set(type, Math.max(0, ticks));
    }
  }

  private updateCriticalMetrics(): void {
    this.criticalTicks = undefined;
    this.criticalLevels = undefined;
    this.logicDepth = undefined;
    if (!this.design) return;
    const root = this.design.scopes.find(scope => scope.id === this.design!.root);
    if (!root) return;
    const weighted = criticalPath(this.design, root, this.cellDelays);
    if ('path' in weighted) {
      this.criticalTicks = weighted.path.ticks;
      this.criticalLevels = weighted.path.levels;
    }
    const units = criticalPath(this.design, root, new Map(), { unitDelays: true });
    if ('path' in units) this.logicDepth = units.path.levels;
  }

  private slackText(ticks: number): string {
    const slack = this.periodTicks - ticks;
    return `${slack >= 0 ? '+' : '-'}${formatTimePs(Math.abs(slack) * STEP_PS)}`;
  }

  private setNetlistStatus(text: string, kind: 'ok' | 'error' | '' = ''): void {
    const el = byId('netlist-status');
    el.textContent = text;
    el.className = `netlist-status${kind ? ' ' + kind : ''}`;
    if (!kind) this.options.setStatus(text);
  }

  private ensureWorker(): void {
    if (this.worker) return;
    const worker = new Worker('./sim-worker.js');
    worker.onmessage = ({ data }: MessageEvent<Frame>) => {
      if (data.version !== this.version) return;
      this.pendingFrame = data;
      if (this.framePaint) return;
      this.framePaint = requestAnimationFrame(() => {
        this.framePaint = 0;
        if (!this.pendingFrame || this.pendingFrame.version !== this.version) return;
        this.frame = this.pendingFrame;
        this.pendingFrame = undefined;
        if (this.frame.error) {
          this.stopPlaying();
          this.simulationError = errorText(this.frame.error);
          this.setNetlistStatus(`快速仿真不可用：${this.simulationError}`, 'error');
          this.options.log(`[快速仿真] ${this.simulationError}\n`, 'stderr');
        }
        this.draw();
      });
    };
    worker.onerror = event => {
      this.stopPlaying();
      this.simulationError = event.message || '快速仿真工作线程错误';
      this.setNetlistStatus(`快速仿真不可用：${this.simulationError}`, 'error');
    };
    this.worker = worker;
  }

  private async loadStimulusIntoQis(): Promise<void> {
    if (!this.design || !this.top || !this.interactive) return;
    let raw: unknown | null;
    try {
      raw = await this.options.loadStimulus(this.top);
    } catch (error) {
      this.options.notify(`读取激励失败：${errorText(error)}`, 'error');
      return;
    }
    if (raw === null) {
      this.options.notify(`未找到 stimulus/${this.top}.ivstim，请先在「激励」页生成并保存`, 'error');
      return;
    }
    const ports = this.design.signals
      .filter(s => !!s.direction && !s.name.includes('.'))
      .map(s => ({ name: s.name, direction: s.direction!, width: s.width, msb: s.width - 1, lsb: 0 }));
    const stimulus = coerceStimulus(raw, this.top, ports);
    const errors = validateStimulus(stimulus, ports);
    if (errors.length) {
      this.options.notify(`激励文件无效：${errors[0]}`, 'error');
      return;
    }
    const endTicks = Math.max(TICKS_PER_NS, Math.round(stimulus.stopTime * TICKS_PER_NS));
    const timing = { period: this.periodTicks, end: endTicks };
    const clocks: { id: string; period: number }[] = [];
    const edits: { id: string; time: number; value: Vector; duration: 'end' }[] = [];
    for (const signal of this.design.signals) {
      if (!signal.editable || signal.name.includes('.')) continue;
      const stim = stimulus.signals[signal.name];
      if (!stim || !signal.bits) continue;
      if (stim.kind === 'clock') {
        if (signal.width === 1) {
          clocks.push({ id: signal.id, period: Math.max(1, Math.round(stim.period * TICKS_PER_NS)) });
        }
        continue;
      }
      if (stim.kind === 'sequence') {
        const step = Number.isFinite(stim.step) && stim.step > 0 ? stim.step : 10;
        const values = stim.values.filter(value => typeof value === 'string');
        if (!values.length) continue;
        const maxEdits = 5000;
        let count = 0;
        for (let index = 0; index * step <= stimulus.stopTime + 1e-9 && count < maxEdits; index += 1) {
          const time = index * step;
          const value = values[index % values.length];
          try {
            edits.push({
              id: signal.id,
              time: Math.max(0, Math.min(endTicks, Math.round(time * TICKS_PER_NS))),
              value: parseStimulusBits(value, signal.width, false).split('').reverse() as Vector,
              duration: 'end',
            });
          } catch (error) {
            this.options.notify(`激励值无效：${errorText(error)}`, 'error');
            return;
          }
          count += 1;
        }
        continue;
      }
      if (stim.kind !== 'timeline') continue;
      const events = [...stim.events].sort((a, b) => a.time - b.time);
      for (const event of events) {
        if (event.time > stimulus.stopTime + 1e-9) continue;
        try {
          edits.push({
            id: signal.id,
            time: Math.max(0, Math.min(endTicks, Math.round(event.time * TICKS_PER_NS))),
            value: parseStimulusBits(event.value, signal.width, false).split('').reverse() as Vector,
            duration: 'end',
          });
        } catch (error) {
          this.options.notify(`激励值无效：${errorText(error)}`, 'error');
          return;
        }
      }
    }
    this.stopPlaying();
    this.endTicks = endTicks;
    this.timingConfig = { ...this.timingConfig, endNs: stimulus.stopTime };
    this.cursor = 0;
    this.qisWaveView = fullQisWaveView(this.endTicks);
    this.memoryDeposits = [];
    const timeInput = byId<HTMLInputElement>('netlist-time');
    timeInput.max = String(this.endTicks);
    timeInput.value = '0';
    this.updateTimeLabel();
    this.updateCriticalMetrics();
    this.sendRequest({ type: 'stimulus', timing, clocks, edits });
    this.drawQisWavePanel();
    this.options.notify(`已载入激励 stimulus/${this.top}.ivstim 到快速仿真`, 'success');
  }

  private sendRequest(mutation?: Request['mutation']): void {
    if (!this.design || !this.worker || !this.interactive) return;
    const watched: Request['view']['watched'] = [];
    for (const id of this.waveSignalIds) {
      const signal = this.signalsById.get(id);
      if (signal?.bits) watched.push({ id: signal.id, bits: signal.bits });
    }
    const data: Request = {
      version: ++this.version,
      mutation,
      view: { cursor: this.cursor, start: 0, end: this.endTicks, watched },
    };
    this.worker.postMessage(data);
  }

  private draw(): void {
    if (!this.design) return;
    const values = this.frame?.values ?? [];
    this.schematic.update(values, this.palette, signal => signal.width === 1 ? 'bin' : 'hex', '');
    this.updateSelectedValue();
    this.updateMemoryValues();
    this.drawQisWavePanel();
    if (this.interactive && this.frame && this.frame.computed >= this.endTicks) {
      if (!this.simulationError) this.setNetlistStatus('快速仿真就绪', 'ok');
    }
  }

  private radixFor(signal: Signal): DesignRadix {
    return signal.width === 1 ? 'bin' : 'hex';
  }

  private shownValue(signal: Signal): ('0' | '1' | 'x' | 'z')[] | undefined {
    const frame = this.frame;
    if (!frame || frame.computed < this.cursor || frame.cursor !== this.cursor) return undefined;
    const bits = signal.bits ?? [];
    if (bits.every(bit => typeof bit !== 'number')) return bits;
    if (!frame.values.length) return undefined;
    return bits.map(bit => typeof bit === 'number' ? frame.values[bit] ?? 'x' : bit);
  }

  private currentScope(): Scope | undefined {
    if (!this.design) return undefined;
    const id = this.scopes[this.scopes.length - 1];
    return this.design.scopes.find(scope => scope.id === id);
  }

  private showScope(preserveSide = false, forceRender = false): void {
    if (!this.design) return;
    const scope = this.currentScope();
    if (!scope) return;
    if (!forceRender && shouldDeferScopeRender(scope.parts.length)) {
      this.scopeDeferred = true;
      this.schematic.clear();
      this.renderBreadcrumb();
      if (scope.parts.length <= 5000) this.refreshCriticalPath();
      else {
        byId<HTMLButtonElement>('netlist-critical').disabled = false;
        byId('netlist-critical-label').textContent = '当前层级较大，按需渲染后可分析关键路径';
      }
      this.selectedPart = null;
      this.selectedSignal = null;
      if (!preserveSide) this.renderSignalDetailPlaceholder();
      this.renderDeferredScope(scope);
      return;
    }
    this.scopeDeferred = false;
    if (!preserveSide) this.schematic.clearFocusParts();
    const signals = scope.signalIds.map(id => this.signalsById.get(id)).filter((s): s is Signal => !!s);
    this.schematic.show(scope, signals, this.design.scopes);
    this.renderBreadcrumb();
    this.refreshCriticalPath();
    this.selectedPart = null;
    this.selectedSignal = null;
    if (!preserveSide) this.renderSignalDetailPlaceholder();
  }

  private renderDeferredScope(scope: Scope): void {
    const host = byId('schematic');
    const wrap = makeEl('div', 'scope-deferred');
    wrap.append(makeEl('div', 'scope-deferred-title', `按需渲染：${scope.label}`));
    wrap.append(makeEl('div', 'scope-deferred-note',
      `该层级包含 ${scope.parts.length} 个图元，超过即时布局阈值 ${LARGE_SCOPE_RENDER_LIMIT}。为避免界面卡顿，已暂缓生成原理图；可筛选子模块直接进入，或按需渲染完整层级。`));
    const actions = makeEl('div', 'scope-deferred-actions');
    const render = makeEl('button', 'btn small primary', `渲染此层级（${scope.parts.length} 个图元）`) as HTMLButtonElement;
    render.type = 'button';
    render.onclick = () => {
      this.scopeDeferred = false;
      this.showScope(false, true);
      this.options.notify('已开始渲染当前层级原理图', 'info');
    };
    actions.append(render);
    wrap.append(actions);
    const search = makeEl('input', 'text-input scope-deferred-search') as HTMLInputElement;
    search.placeholder = '筛选图元名称或类型…';
    search.autocomplete = 'off';
    search.spellcheck = false;
    const list = makeEl('div', 'scope-deferred-list');
    const drawList = () => {
      list.replaceChildren();
      const query = search.value.trim().toLowerCase();
      const items = scope.parts.filter(part => !query
        || part.name.toLowerCase().includes(query) || part.type.toLowerCase().includes(query));
      const shown = items.slice(0, 80);
      if (!shown.length) {
        list.append(makeEl('div', 'netlist-empty', '没有匹配的图元。'));
        return;
      }
      for (const part of shown) {
        const row = makeEl('div', 'scope-deferred-item');
        const name = makeEl('span', 'scope-deferred-name', part.name);
        name.title = `${part.name} · ${part.type}`;
        const type = makeEl('span', 'scope-deferred-type', part.type);
        row.append(name, type);
        if (part.child) {
          const enter = makeEl('button', 'btn small', '进入') as HTMLButtonElement;
          enter.type = 'button';
          enter.onclick = () => {
            this.scopes.push(part.child!);
            this.showScope();
          };
          row.append(enter);
        }
        list.append(row);
      }
      if (items.length > shown.length) {
        list.append(makeEl('div', 'netlist-empty', `另有 ${items.length - shown.length} 个图元未列出，请细化筛选条件。`));
      }
    };
    search.addEventListener('input', drawList);
    drawList();
    wrap.append(search, list);
    host.replaceChildren(wrap);
  }

  private renderBreadcrumb(): void {
    const container = byId('netlist-breadcrumb');
    container.replaceChildren();
    const path = this.scopes.map(id => {
      try { return (JSON.parse(id) as string[]).at(-1) ?? id; } catch { return id; }
    });
    path.forEach((label, index) => {
      if (index) container.append(makeEl('span', 'crumb-sep', '/'));
      if (index === path.length - 1) {
        container.append(makeEl('span', 'crumb-current', label));
      } else {
        const btn = makeEl('button', '', label);
        btn.type = 'button';
        btn.title = `返回 ${label}`;
        btn.onclick = () => {
          this.scopes = this.scopes.slice(0, index + 1);
          this.showScope();
        };
        container.append(btn);
      }
    });
  }

  private refreshCriticalPath(): void {
    const button = byId<HTMLButtonElement>('netlist-critical');
    const label = byId('netlist-critical-label');
    const scope = this.currentScope();
    if (!this.design || !scope) {
      button.disabled = true;
      label.textContent = '';
      return;
    }
    button.disabled = !this.design;
    let analysis;
    try {
      analysis = criticalPath(this.design, scope, this.cellDelays);
    } catch (error) {
      this.schematic.setCriticalPath(undefined);
      label.textContent = `关键路径分析失败：${errorText(error)}`;
      label.title = label.textContent;
      return;
    }
    const format = (ticks: number) => formatTimePs(ticks * STEP_PS);
    this.schematic.setArrivals(analysis.arrivals, format);
    if (!this.criticalEnabled) {
      this.schematic.setCriticalPath(undefined);
      label.textContent = '';
      label.title = '';
      return;
    }
    if ('path' in analysis) {
      const { ticks, steps, levels, links } = analysis.path;
      const timingNote = `时钟周期 ${format(this.periodTicks)}，余量 ${this.slackText(ticks)}`;
      if (!links.length) {
        label.textContent = `当前层级不在全局关键路径上（全局 ${format(ticks)} · ${levels} 级）`;
        label.title = `${steps.join(' → ')}\n${timingNote}`;
        this.schematic.setCriticalPath(undefined);
      } else {
        label.textContent = `关键路径 · ${format(ticks)} · ${levels} 级`;
        label.title = `${steps.join(' → ')}\n${timingNote}`;
        this.schematic.setCriticalPath(analysis.path);
      }
    } else {
      const text = typeof analysis.message === 'string' ? analysis.message : translate(analysis.message as Message);
      label.textContent = text;
      label.title = text;
      this.schematic.setCriticalPath(undefined);
    }
  }

  private renderStats(): void {
    const container = byId('netlist-side-stats');
    container.replaceChildren();
    if (!this.stats) {
      container.append(makeEl('div', 'netlist-empty', '没有可用的资源统计数据。'));
      return;
    }
    const stats = this.stats;
    const grid = makeEl('div', 'netlist-stats-grid');
    const addRow = (key: string, value: string) => {
      grid.append(makeEl('span', 'k', key), makeEl('span', 'v', value));
    };
    addRow('顶层模块', stats.top);
    addRow('综合模板', this.templateLabel);
    addRow('模块定义数', String(stats.modules));
    addRow('单元总数', String(stats.cells));
    addRow('触发器', String(stats.ffCount));
    addRow('查找表/LUT', String(stats.lutCount));
    addRow('存储器位', String(stats.memoryBits));
    addRow('顶层线网位', String(stats.wireBits));
    addRow('时钟周期', formatTimePs(this.periodTicks * STEP_PS));
    if (this.criticalTicks !== undefined) {
      addRow('关键路径延时（估算）', formatTimePs(this.criticalTicks * STEP_PS));
      if (this.criticalLevels !== undefined) addRow('关键路径级数', String(this.criticalLevels));
      addRow('时钟余量（估算）', this.slackText(this.criticalTicks));
    }
    if (this.logicDepth !== undefined) addRow('最长逻辑级数', String(this.logicDepth));
    addRow('图元总数', String(this.totalParts));
    addRow('交互仿真', this.interactive ? '已开启' : '已关闭（规模较大）');
    if (this.interactiveReason) addRow('交互仿真上限', this.interactiveReason);
    if (this.scopeDeferred) addRow('原理图渲染', `按需渲染（阈值 ${LARGE_SCOPE_RENDER_LIMIT} 图元）`);
    container.append(grid);

    container.append(makeEl('div', 'netlist-stats-title', '单元类型分布'));
    if (!stats.cellTypes.length) {
      container.append(makeEl('div', 'netlist-empty', '网表中没有基本单元（可能是空设计）。'));
      return;
    }
    const max = stats.cellTypes[0]?.count || 1;
    for (const item of stats.cellTypes.slice(0, 40)) {
      const row = makeEl('div', 'cell-type-row');
      const name = makeEl('span', 'ct-name', item.type);
      name.title = item.type;
      const count = makeEl('span', 'ct-count', String(item.count));
      const bar = makeEl('div', 'cell-type-bar');
      const fill = makeEl('i');
      fill.style.width = pct(item.count / max);
      bar.append(fill);
      row.append(name, count, bar);
      container.append(row);
    }
    if (stats.cellTypes.length > 40) {
      container.append(makeEl('div', 'netlist-empty', `另有 ${stats.cellTypes.length - 40} 种单元类型未列出。`));
    }
    if (this.interactive) {
      container.append(makeEl('div', 'netlist-stats-title', '快速仿真'));
      container.append(makeEl('div', 'netlist-empty',
        '左侧电路图可点击输入端口翻转电平（单位输入左键直接翻转，多位输入在「选中项」中修改）。时间轴按 1 ns 时钟周期、100 ns 窗口计算，点击「播放」自动推进。'));
    }
  }

  private addQisWave(id: string): void {
    if (!this.signalsById.has(id)) return;
    if (!this.waveSignalIds.includes(id)) this.waveSignalIds.push(id);
    this.waveSelectedSignalId = id;
    this.selectSideTab('wave');
    this.drawQisWavePanel();
    if (!this.interactive) this.options.notify('设计规模较大，交互快速仿真已关闭', 'info');
  }

  private renderQisWavePanel(): void {
    const container = byId('netlist-side-wave');
    container.replaceChildren();
    if (!this.design) {
      container.append(makeEl('div', 'netlist-empty', '尚未综合。'));
      return;
    }
    const header = makeEl('div', 'qis-wave-header');
    header.append(makeEl('div', 'qis-wave-title', 'QIS 波形'));
    header.append(makeEl('div', 'netlist-empty',
      '显示快速仿真当前时间范围内选中信号的时序波形；点击波形区域可移动时间光标，滚轮缩放，拖动平移。'));
    container.append(header);

    const signals = [...this.design.signals].filter(s => s.bits).sort((a, b) => {
      const ad = a.direction ? 0 : 1;
      const bd = b.direction ? 0 : 1;
      return ad - bd || a.name.localeCompare(b.name);
    });
    const controls = makeEl('div', 'qis-wave-controls');
    const select = makeEl('select', 'select qis-wave-select') as HTMLSelectElement;
    for (const signal of signals) {
      const opt = document.createElement('option');
      opt.value = signal.id;
      opt.textContent = `${signal.name} · ${signal.width} 位`;
      select.append(opt);
    }
    if (!signals.some(s => s.id === this.waveSelectedSignalId)) {
      this.waveSelectedSignalId = signals[0]?.id ?? '';
    }
    select.value = this.waveSelectedSignalId;
    select.onchange = () => { this.waveSelectedSignalId = select.value; };
    const add = makeEl('button', 'btn small primary', '添加') as HTMLButtonElement;
    add.type = 'button';
    add.disabled = !signals.length || !this.interactive;
    add.onclick = () => { if (select.value) this.addQisWave(select.value); };
    controls.append(select, add);
    container.append(controls);

    const nav = makeEl('div', 'qis-wave-nav');
    const zoomIn = makeEl('button', 'btn small', '放大') as HTMLButtonElement;
    zoomIn.type = 'button';
    zoomIn.title = '放大 QIS 波形时间轴';
    zoomIn.onclick = () => { this.zoomQisWavePanel(0.5); };
    const zoomOut = makeEl('button', 'btn small', '缩小') as HTMLButtonElement;
    zoomOut.type = 'button';
    zoomOut.title = '缩小 QIS 波形时间轴';
    zoomOut.onclick = () => { this.zoomQisWavePanel(2); };
    const fit = makeEl('button', 'btn small', '适应') as HTMLButtonElement;
    fit.type = 'button';
    fit.title = '显示完整时间范围';
    fit.onclick = () => { this.fitQisWavePanel(); };
    const range = makeEl('span', 'qis-wave-range');
    nav.append(zoomIn, zoomOut, fit, range);
    container.append(nav);

    if (this.waveSignalIds.length) {
      const chips = makeEl('div', 'qis-wave-chips');
      for (const id of this.waveSignalIds) {
        const signal = this.signalsById.get(id);
        if (!signal) continue;
        const chip = makeEl('span', 'qis-wave-chip');
        const label = makeEl('span', '', signal.name);
        label.title = signal.name;
        const remove = makeEl('button', '', '×') as HTMLButtonElement;
        remove.type = 'button';
        remove.title = '从 QIS 波形移除';
        remove.onclick = () => {
          this.waveSignalIds = this.waveSignalIds.filter(item => item !== id);
          this.renderQisWavePanel();
          this.sendRequest();
        };
        chip.append(label, remove);
        chips.append(chip);
      }
      container.append(chips);
    }

    const wrap = makeEl('div', 'qis-wave-canvas-wrap');
    const canvas = makeEl('canvas', 'qis-wave-canvas') as HTMLCanvasElement;
    wrap.append(canvas);
    container.append(wrap);
    if (!this.interactive) {
      container.append(makeEl('div', 'netlist-empty', '当前设计规模较大，交互快速仿真已关闭，无法绘制 QIS 波形。'));
    } else if (this.simulationError) {
      container.append(makeEl('div', 'netlist-empty', '快速仿真不可用，无法绘制 QIS 波形。'));
    }
    const plotBounds = () => {
      const rect = canvas.getBoundingClientRect();
      const left = 122;
      const right = Math.max(left + 10, rect.width - 8);
      return { rect, left, right };
    };
    let suppressClick = false;
    canvas.addEventListener('click', event => {
      if (suppressClick) { suppressClick = false; return; }
      if (!this.interactive) return;
      const { rect, left, right } = plotBounds();
      const x = event.clientX - rect.left;
      if (x < left || x > right) return;
      this.stopPlaying();
      this.setCursor(qisWaveXToTick(x, left, right, this.qisWaveView, this.endTicks));
    });
    canvas.addEventListener('wheel', event => {
      if (!this.interactive || event.deltaY === 0) return;
      event.preventDefault();
      const { rect, left, right } = plotBounds();
      const x = event.clientX - rect.left;
      if (x < left || x > right) return;
      const anchor = qisWaveXToTick(x, left, right, this.qisWaveView, this.endTicks);
      const scale = event.deltaY < 0 ? 0.8 : 1.25;
      this.qisWaveView = zoomQisWaveView(this.qisWaveView, scale, anchor, this.endTicks);
      this.drawQisWavePanel();
    }, { passive: false });
    let drag: { id: number; startX: number; view: QisWaveView; moved: boolean } | null = null;
    canvas.addEventListener('pointerdown', event => {
      if (event.button !== 0 || !this.interactive) return;
      suppressClick = false;
      drag = { id: event.pointerId, startX: event.clientX, view: { ...this.qisWaveView }, moved: false };
    });
    canvas.addEventListener('pointermove', event => {
      if (!drag || event.pointerId !== drag.id || !(event.buttons & 1) || !this.interactive) return;
      const dx = event.clientX - drag.startX;
      if (!drag.moved) {
        if (Math.abs(dx) < 4) return;
        drag.moved = true;
        suppressClick = true;
        canvas.setPointerCapture(event.pointerId);
        canvas.classList.add('panning');
      }
      const { left, right } = plotBounds();
      const span = drag.view.end - drag.view.start;
      const deltaTicks = -(dx / Math.max(1, right - left)) * span;
      this.qisWaveView = panQisWaveView(drag.view, deltaTicks, this.endTicks);
      this.drawQisWavePanel();
    });
    const stopDrag = (event: PointerEvent) => {
      if (!drag || event.pointerId !== drag.id) return;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      canvas.classList.remove('panning');
      drag = null;
    };
    canvas.addEventListener('pointerup', stopDrag);
    canvas.addEventListener('pointercancel', stopDrag);
    this.drawQisWavePanel();
  }

  private zoomQisWavePanel(scale: number): void {
    const view = normalizeQisWaveView(this.qisWaveView, this.endTicks);
    const anchor = (view.start + view.end) / 2;
    this.qisWaveView = zoomQisWaveView(view, scale, anchor, this.endTicks);
    this.drawQisWavePanel();
  }

  private fitQisWavePanel(): void {
    this.qisWaveView = fullQisWaveView(this.endTicks);
    this.drawQisWavePanel();
  }

  private updateQisWaveRangeLabel(): void {
    const label = document.querySelector<HTMLElement>('.qis-wave-range');
    if (!label) return;
    const view = normalizeQisWaveView(this.qisWaveView, this.endTicks);
    label.textContent = `可见 ${qisTickLabel(view.start)} ~ ${qisTickLabel(view.end)}`;
  }

  private qisWaveValueAt(changes: { time: number; value: Vector }[], time: number, width: number): Vector {
    if (!changes.length) return Array(width).fill('x');
    let low = 0;
    let high = changes.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (changes[mid].time <= time) low = mid + 1;
      else high = mid;
    }
    return low === 0 ? Array(width).fill('x') : changes[low - 1].value;
  }

  private drawQisWavePanel(): void {
    if (byId('netlist-side-wave').hidden) return;
    const canvas = document.querySelector<HTMLCanvasElement>('.qis-wave-canvas');
    if (!canvas) return;
    const wrap = canvas.parentElement as HTMLElement | null;
    const cssWidth = Math.max(232, wrap?.clientWidth || 242);
    const rows = this.waveSignalIds.map(id => this.signalsById.get(id)).filter((s): s is Signal => !!s);
    const headerH = 18;
    const rowH = 30;
    const height = headerH + Math.max(1, rows.length) * rowH + 4;
    const dpr = window.devicePixelRatio || 1;
    canvas.style.height = `${height}px`;
    canvas.width = Math.max(1, Math.round(cssWidth * dpr));
    canvas.height = Math.max(1, Math.round(height * dpr));
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssWidth, height);
    ctx.fillStyle = this.netlistPalette.waveBackground;
    ctx.fillRect(0, 0, cssWidth, height);
    ctx.font = '10px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const left = 122;
    const right = Math.max(left + 10, cssWidth - 8);
    const view = normalizeQisWaveView(this.qisWaveView, this.endTicks);
    this.qisWaveView = view;
    this.updateQisWaveRangeLabel();
    if (!rows.length) {
      ctx.fillStyle = '#7f93ab';
      ctx.font = '11px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif';
      ctx.fillText(this.interactive ? '添加信号以查看 QIS 波形' : '未选择波形信号', 12, 34);
      return;
    }
    const span = Math.max(1, view.end - view.start);
    const xOf = (t: number) => qisWaveTickToX(t, left, right, view, this.endTicks);
    // Time grid and labels for the visible range.
    ctx.strokeStyle = 'rgba(126, 150, 180, 0.14)';
    ctx.lineWidth = 1;
    const gridTicks = [view.start, (view.start + view.end) / 2, view.end];
    for (const t of gridTicks) {
      const x = Math.round(xOf(t)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, headerH - 4);
      ctx.lineTo(x, height - 2);
      ctx.stroke();
    }
    ctx.fillStyle = '#8fa3bb';
    ctx.font = '9.5px "Cascadia Code", "Consolas", monospace';
    ctx.textAlign = 'left';
    ctx.fillText(qisTickLabel(view.start), left, headerH / 2 + 1);
    ctx.textAlign = 'center';
    ctx.fillText(qisTickLabel(Math.round((view.start + view.end) / 2)), (left + right) / 2, headerH / 2 + 1);
    ctx.textAlign = 'right';
    ctx.fillText(qisTickLabel(view.end), right, headerH / 2 + 1);
    ctx.textAlign = 'left';

    const colors = [this.netlistPalette.logic1, '#7aa2f7', '#f3b966', '#bb9af7', '#f7768e', '#73daca', '#e0af68', '#9ece6a'];
    const frameReady = !!this.frame && this.frame.cursor === this.cursor && this.frame.computed >= this.cursor;
    for (let i = 0; i < rows.length; i += 1) {
      const signal = rows[i];
      const top = headerH + i * rowH;
      const y1 = top + 5;
      const y2 = top + rowH - 5;
      const midY = (y1 + y2) / 2;
      const color = colors[i % colors.length];
      ctx.strokeStyle = 'rgba(126, 150, 180, 0.10)';
      ctx.beginPath();
      ctx.moveTo(0, top + rowH - 0.5);
      ctx.lineTo(cssWidth, top + rowH - 0.5);
      ctx.stroke();
      const changes = frameReady ? this.frame?.waves?.[signal.id] ?? [] : [];
      const radix: DesignRadix = signal.width === 1 ? 'bin' : 'hex';
      // Name and current value text.
      ctx.fillStyle = '#cfe0f5';
      ctx.font = '10.5px "Cascadia Code", "Consolas", monospace';
      let label = signal.name;
      const maxLabelWidth = left - 12;
      if (ctx.measureText(label).width > maxLabelWidth) {
        while (label.length > 1 && ctx.measureText(label + '…').width > maxLabelWidth) label = label.slice(0, -1);
        label += '…';
      }
      ctx.fillText(label, 8, top + 10);
      if (frameReady && changes.length) {
        let valueText = formatDesignValue(this.qisWaveValueAt(changes, this.cursor, signal.width), radix);
        if (valueText.length > 14) valueText = valueText.slice(0, 13) + '…';
        ctx.fillStyle = '#9adfcf';
        ctx.font = '9px "Cascadia Code", "Consolas", monospace';
        ctx.fillText(valueText, 8, top + 22);
      } else {
        ctx.fillStyle = '#7f93ab';
        ctx.font = '9px "Cascadia Code", "Consolas", monospace';
        ctx.fillText(frameReady ? '—' : '计算中…', 8, top + 22);
      }
      if (!changes.length) continue;

      let idx = 0;
      for (let j = 0; j < changes.length; j += 1) {
        if (changes[j].time <= view.start) idx = j;
        else break;
      }
      let curValue = changes[idx]?.value ?? Array(signal.width).fill('x');
      let curStart = view.start;
      const segs: { t0: number; t1: number; value: Vector }[] = [];
      for (let j = idx + 1; j < changes.length; j += 1) {
        const t = changes[j].time;
        if (t > view.end) break;
        if (t > curStart) segs.push({ t0: curStart, t1: t, value: curValue });
        curStart = Math.max(curStart, t);
        curValue = changes[j].value;
      }
      if (curStart < view.end) segs.push({ t0: curStart, t1: view.end, value: curValue });

      if (signal.width <= 1) {
        let prevY: number | null = null;
        let prevX = -Infinity;
        for (const seg of segs) {
          const x0 = xOf(seg.t0);
          const x1 = xOf(seg.t1);
          if (x1 < x0) continue;
          const bit = seg.value[0]?.toLowerCase() ?? 'x';
          const y = bit === '1' ? y1 : bit === '0' ? y2 : midY;
          ctx.strokeStyle = color;
          ctx.lineWidth = 1.4;
          ctx.beginPath();
          if (prevY !== null && Math.abs(prevY - y) > 0.2 && x0 >= prevX) {
            ctx.moveTo(x0, prevY);
            ctx.lineTo(x0, y);
          }
          ctx.moveTo(x0, y);
          ctx.lineTo(Math.max(x0, x1), y);
          if (bit !== '0' && bit !== '1') ctx.setLineDash([3, 3]);
          ctx.stroke();
          ctx.setLineDash([]);
          prevY = y;
          prevX = x1;
        }
      } else {
        for (const seg of segs) {
          const x0 = xOf(seg.t0);
          const x1 = xOf(seg.t1);
          const segW = x1 - x0;
          if (segW < 0.4) continue;
          const bitsText = seg.value.join('');
          const unknown = /[xz]/i.test(bitsText);
          const ins = Math.min(3, segW / 2);
          ctx.beginPath();
          if (segW >= 3) {
            ctx.moveTo(x0, midY);
            ctx.lineTo(x0 + ins, y1 + 1);
            ctx.lineTo(x1 - ins, y1 + 1);
            ctx.lineTo(x1, midY);
            ctx.lineTo(x1 - ins, y2 - 1);
            ctx.lineTo(x0 + ins, y2 - 1);
            ctx.closePath();
            ctx.fillStyle = unknown
              ? colorAlpha(this.netlistPalette.logicX, 0.12)
              : colorAlpha(this.netlistPalette.logic1, 0.10);
            ctx.fill();
          } else {
            ctx.moveTo(x0, midY);
            ctx.lineTo(x1, midY);
          }
          ctx.strokeStyle = unknown ? this.netlistPalette.logicX : color;
          ctx.lineWidth = 1.1;
          ctx.stroke();
        }
      }
    }
    // Cursor line.
    if (this.cursor >= view.start && this.cursor <= view.end) {
      const cx = Math.round(xOf(this.cursor)) + 0.5;
      ctx.strokeStyle = this.netlistPalette.logic1;
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(cx, headerH - 4);
      ctx.lineTo(cx, height - 2);
      ctx.stroke();
    }
  }

  private memorySize(memory: Memory): number {
    return memory.initial.length || memory.words.length || 0;
  }

  private memoryAddressText(memory: Memory, offset: number): string {
    const address = memory.start + offset;
    return address >= 0 ? `0x${address.toString(16).toUpperCase()}` : String(address);
  }

  private memoryWordAt(memory: Memory, offset: number): Vector | null {
    if (!memory.native) return memory.initial[offset] ?? Array(memory.width).fill('x');
    if (!this.frame || this.frame.cursor !== this.cursor || this.frame.computed < this.cursor) return null;
    const change = this.frame.memory?.get(memory.id)?.get(offset);
    if (change) return change.value;
    return memory.initial[offset] ?? Array(memory.width).fill('x');
  }

  private renderMemoryPanel(): void {
    const container = byId('netlist-side-memory');
    container.replaceChildren();
    if (!this.design) {
      container.append(makeEl('div', 'netlist-empty', '尚未综合。'));
      return;
    }
    const memories = this.design.memories ?? [];
    if (!memories.length) {
      container.append(makeEl('div', 'netlist-empty', '当前综合结果中没有存储器。'));
      return;
    }
    if (!this.selectedMemoryId || !memories.some(m => m.id === this.selectedMemoryId)) {
      this.selectedMemoryId = (memories.find(m => m.native) ?? memories[0]).id;
      this.memoryPage = 0;
      this.memorySelectedAddress = null;
    }
    const memory = memories.find(m => m.id === this.selectedMemoryId) ?? memories[0];
    const size = this.memorySize(memory);
    const pageCount = Math.max(1, Math.ceil(size / this.memoryPageSize));
    this.memoryPage = Math.max(0, Math.min(pageCount - 1, this.memoryPage));

    const header = makeEl('div', 'memory-header');
    header.append(makeEl('div', 'memory-title', '存储器查看 / 编辑 / 映像导入导出'));
    header.append(makeEl('div', 'netlist-empty',
      '显示 QIS 快速仿真中存储器的当前字值；单字修改或导入映像会作为存款在当前光标时刻（或导入时选择的初始 0 ns）写入并保持；导出按当前光标时刻读取。'));

    const toolbar = makeEl('div', 'memory-toolbar');
    const select = makeEl('select', 'select memory-select') as HTMLSelectElement;
    for (const item of memories) {
      const opt = document.createElement('option');
      opt.value = item.id;
      const kind = item.native ? (item.rom ? 'ROM' : 'RAM') : '展开/只读';
      opt.textContent = `${item.label} · ${item.width}×${this.memorySize(item)} · ${kind}`;
      select.append(opt);
    }
    select.value = memory.id;
    select.onchange = () => {
      this.selectedMemoryId = select.value;
      this.memoryPage = 0;
      this.memorySelectedAddress = null;
      this.renderMemoryPanel();
    };
    const radix = makeEl('select', 'select memory-radix') as HTMLSelectElement;
    for (const [value, label] of [['hex', 'HEX'], ['bin', 'BIN'], ['uint', 'DEC'], ['int', 'SDEC']]) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      radix.append(opt);
    }
    radix.value = this.memoryRadix;
    radix.onchange = () => {
      this.memoryRadix = radix.value as DesignRadix;
      this.renderMemoryPanel();
    };
    const importBtn = makeEl('button', 'btn small', '导入…') as HTMLButtonElement;
    importBtn.type = 'button';
    const importReason = this.memoryImportDisabledReason(memory, size);
    importBtn.disabled = !!importReason;
    importBtn.title = importReason || '从文本文件导入 $readmemh/$readmemb 风格存储器映像并作为存款写入';
    importBtn.onclick = () => { this.openMemoryImportDialog(memory); };
    const exportBtn = makeEl('button', 'btn small', '导出…') as HTMLButtonElement;
    exportBtn.type = 'button';
    exportBtn.disabled = size <= 0;
    exportBtn.title = '将当前光标时刻的存储器内容导出为 HEX/BIN 文本映像';
    exportBtn.onclick = () => { this.openMemoryExportDialog(memory); };
    toolbar.append(select, radix, importBtn, exportBtn);
    const meta = makeEl('div', 'memory-meta');
    const rangeStart = memory.start;
    const rangeEnd = memory.start + Math.max(0, size - 1);
    const kind = memory.native ? (memory.rom ? 'ROM' : 'RAM') : '已展开/只读';
    const largeNote = size > 4096 ? ' · 大存储器按页显示' : '';
    meta.textContent = `${memory.label} · 位宽 ${memory.width} · 深度 ${size} · 地址 ${this.memoryAddressText(memory, 0)} ~ ${rangeEnd >= 0 ? '0x' + rangeEnd.toString(16).toUpperCase() : rangeEnd} · ${kind}${largeNote}${this.interactive ? '' : '（交互仿真已关闭）'}`;

    const pager = makeEl('div', 'memory-pager');
    const prev = makeEl('button', 'btn small', '上一页') as HTMLButtonElement;
    prev.type = 'button';
    prev.disabled = this.memoryPage <= 0;
    prev.onclick = () => { this.memoryPage -= 1; this.renderMemoryPanel(); };
    const pageLabel = makeEl('span', 'memory-page-label',
      `第 ${this.memoryPage + 1} / ${pageCount} 页 · 地址 ${this.memoryAddressText(memory, this.memoryPage * this.memoryPageSize)} 起`);
    const next = makeEl('button', 'btn small', '下一页') as HTMLButtonElement;
    next.type = 'button';
    next.disabled = this.memoryPage >= pageCount - 1;
    next.onclick = () => { this.memoryPage += 1; this.renderMemoryPanel(); };
    pager.append(prev, pageLabel, next);

    const grid = makeEl('div', 'memory-grid');
    const startOffset = this.memoryPage * this.memoryPageSize;
    const endOffset = Math.min(size, startOffset + this.memoryPageSize);
    for (let offset = startOffset; offset < endOffset; offset += 1) {
      const value = this.memoryWordAt(memory, offset);
      const cell = makeEl('button', 'memory-cell' + (this.memorySelectedAddress === offset ? ' selected' : '')) as HTMLButtonElement;
      cell.type = 'button';
      cell.dataset.address = String(offset);
      cell.dataset.memoryId = memory.id;
      cell.title = `地址 ${this.memoryAddressText(memory, offset)}（十进制 ${memory.start + offset}）`;
      const addr = makeEl('span', 'memory-cell-addr', this.memoryAddressText(memory, offset));
      const val = makeEl('span', 'memory-cell-value', value ? formatDesignValue(value, this.memoryRadix) : '…');
      cell.append(addr, val);
      cell.onclick = () => {
        this.memorySelectedAddress = offset;
        this.renderMemoryPanel();
      };
      grid.append(cell);
    }

    container.append(header, toolbar, meta, pager, grid);
    if (startOffset >= size) {
      container.append(makeEl('div', 'netlist-empty', '该地址范围为空。'));
    }

    const detail = makeEl('div', 'memory-detail');
    const selected = this.memorySelectedAddress;
    if (selected === null || selected < 0 || selected >= size) {
      detail.append(makeEl('div', 'netlist-empty', '点击上方存储字可查看或修改该地址的值。'));
    } else {
      detail.append(makeEl('div', 'memory-detail-title',
        `地址 ${this.memoryAddressText(memory, selected)}（十进制 ${memory.start + selected}）`));
      const current = this.memoryWordAt(memory, selected);
      const currentLine = makeEl('div', 'netlist-detail-meta');
      currentLine.append('当前值：');
      const code = makeEl('code', '', current ? formatDesignValue(current, this.memoryRadix) : '—（计算中）');
      code.id = 'netlist-memory-current';
      currentLine.append(code);
      detail.append(currentLine);
      const writable = !!memory.native && !!memory.writable[selected] && !memory.rom;
      if (writable && this.interactive && !this.simulationError) {
        detail.append(makeEl('div', 'netlist-detail-section', `写入新值（在 ${formatTimePs(this.cursor * STEP_PS)} 写入并保持）`));
        const row = makeEl('div', 'netlist-value-row');
        const input = makeEl('input', 'text-input memory-edit-input') as HTMLInputElement;
        input.spellcheck = false;
        input.autocomplete = 'off';
        input.value = current ? formatDesignValue(current, this.memoryRadix) : '';
        const apply = makeEl('button', 'btn small primary', '写入') as HTMLButtonElement;
        apply.type = 'button';
        const errorLine = makeEl('div', 'detail-error');
        apply.onclick = () => {
          errorLine.textContent = '';
          try {
            const bits = parseDesignValue(input.value.trim(), memory.width, this.memoryRadix);
            this.postMemoryEdit(memory, selected, bits);
            this.options.notify(`已写入存储器 ${memory.label}[${this.memoryAddressText(memory, selected)}]`, 'success');
          } catch (error) {
            errorLine.textContent = errorText(error);
          }
        };
        input.addEventListener('keydown', event => {
          if (event.key === 'Enter') { event.preventDefault(); apply.click(); }
        });
        row.append(input, apply);
        detail.append(row, errorLine);
      } else {
        const reason = !memory.native ? '该存储器在当前网表中已展开/映射，只能查看初始值。'
          : memory.rom ? 'ROM 为只读存储器。'
            : !memory.writable[selected] ? '该地址不可写（可能由多个驱动或非寄存器存储单元组成）。'
              : !this.interactive ? '当前设计规模较大，交互快速仿真已关闭。'
                : '快速仿真不可用，无法写入。';
        detail.append(makeEl('div', 'netlist-detail-meta', reason));
      }
    }
    container.append(detail);
  }

  private updateMemoryValues(): void {
    const container = document.getElementById('netlist-side-memory');
    if (!container || container.hidden || !this.design || !this.selectedMemoryId) return;
    const memory = (this.design.memories ?? []).find(m => m.id === this.selectedMemoryId);
    if (!memory) return;
    const cells = container.querySelectorAll<HTMLElement>('.memory-cell');
    cells.forEach(cell => {
      const offset = Number(cell.dataset.address);
      const value = this.memoryWordAt(memory, offset);
      const valEl = cell.querySelector<HTMLElement>('.memory-cell-value');
      if (valEl) valEl.textContent = value ? formatDesignValue(value, this.memoryRadix) : '…';
    });
    if (this.memorySelectedAddress !== null) {
      const current = this.memoryWordAt(memory, this.memorySelectedAddress);
      const code = document.getElementById('netlist-memory-current');
      if (code && current) code.textContent = formatDesignValue(current, this.memoryRadix);
      const input = container.querySelector<HTMLInputElement>('.memory-edit-input');
      if (input && current && document.activeElement !== input) {
        input.value = formatDesignValue(current, this.memoryRadix);
      }
    }
  }

  private memoryImportDisabledReason(memory: Memory, size: number): string {
    if (!memory.native) return '该存储器在当前网表中已展开/映射，只能查看/导出初始值，不能导入写入。';
    if (memory.rom) return 'ROM 为只读存储器，不能导入写入。';
    if (!this.interactive) return '当前设计规模较大或超过交互仿真上限，交互快速仿真已关闭，不能导入写入。';
    if (this.simulationError) return '快速仿真不可用，不能导入写入。';
    if (size <= 0) return '存储器为空，不能导入。';
    if (!memory.writable.some(Boolean)) return '该存储器没有可写地址（只读或由多个驱动组成），不能导入写入。';
    return '';
  }

  private memoryById(id: string): Memory | undefined {
    return (this.design?.memories ?? []).find(memory => memory.id === id);
  }

  private openMemoryImportDialog(memory: Memory): void {
    const reason = this.memoryImportDisabledReason(memory, this.memorySize(memory));
    if (reason) {
      this.options.notify(reason, 'error');
      return;
    }
    this.importingMemoryId = memory.id;
    this.pendingImportFile = null;
    byId('memory-import-error').textContent = '';
    const format = byId<HTMLSelectElement>('memory-import-format');
    format.value = this.memoryRadix === 'bin' ? 'bin' : 'hex';
    const time = byId<HTMLSelectElement>('memory-import-time');
    time.value = 'cursor';
    byId('memory-import-file').textContent = '尚未选择文件';
    byId<HTMLButtonElement>('memory-import-apply').disabled = true;
    this.updateMemoryImportTargetText();
    const dialog = byId<HTMLDialogElement>('memory-import-dialog');
    if (!dialog.open) dialog.showModal();
  }

  private updateMemoryImportTargetText(): void {
    const memory = this.memoryById(this.importingMemoryId);
    if (!memory) {
      byId('memory-import-target').textContent = '';
      return;
    }
    const mode = byId<HTMLSelectElement>('memory-import-time').value;
    const when = mode === 'initial' ? '初始时刻（0 ns）' : `当前光标时刻（${qisTickLabel(this.cursor)}）`;
    const size = this.memorySize(memory);
    byId('memory-import-target').textContent =
      `目标：${memory.label} · 位宽 ${memory.width} · 深度 ${size} · 地址 ${this.memoryAddressText(memory, 0)} ~ ${formatMemoryAddress(memory.start + Math.max(0, size - 1))} · 写入到${when}`;
  }

  private async chooseMemoryImportFile(): Promise<void> {
    const errorEl = byId('memory-import-error');
    errorEl.textContent = '';
    try {
      const file = await this.options.openTextFile({
        title: '选择存储器映像文本文件',
        filters: [
          { name: '存储器映像（HEX/BIN/MEM）', extensions: ['hex', 'mem', 'memh', 'bin', 'txt'] },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (!file) return;
      this.pendingImportFile = file;
      byId('memory-import-file').textContent = `${file.name} · ${file.text.length} 字符`;
      byId<HTMLButtonElement>('memory-import-apply').disabled = false;
      const select = byId<HTMLSelectElement>('memory-import-format');
      if (/\.bin$/i.test(file.name)) select.value = 'bin';
      else if (/\.(hex|mem|memh|txt)$/i.test(file.name)) select.value = 'hex';
    } catch (error) {
      errorEl.textContent = errorText(error);
    }
  }

  private applyMemoryImportDialog(event: Event): void {
    event.preventDefault();
    const errorEl = byId('memory-import-error');
    errorEl.textContent = '';
    const memory = this.memoryById(this.importingMemoryId);
    if (!memory) {
      errorEl.textContent = '目标存储器已不存在，请关闭对话框后重试。';
      return;
    }
    const reason = this.memoryImportDisabledReason(memory, this.memorySize(memory));
    if (reason) {
      errorEl.textContent = reason;
      return;
    }
    const file = this.pendingImportFile;
    if (!file) {
      errorEl.textContent = '请先选择要导入的文本文件。';
      return;
    }
    const format = byId<HTMLSelectElement>('memory-import-format').value === 'bin' ? 'bin' : 'hex';
    const mode = byId<HTMLSelectElement>('memory-import-time').value === 'initial' ? 'initial' : 'cursor';
    const time = mode === 'initial' ? 0 : this.cursor;
    try {
      const parsed = parseMemoryImage(file.text, {
        width: memory.width,
        format,
        start: memory.start,
        size: this.memorySize(memory),
      });
      const deposits = createMemoryImageDeposits(memory, parsed.words, time);
      const keys = new Set(deposits.map(item => `${item.index}@${item.time}`));
      this.memoryDeposits = this.memoryDeposits.filter(item =>
        !(item.id === memory.id && keys.has(`${item.index}@${item.time}`)));
      this.memoryDeposits.push(...deposits);
      this.sendRequest({ type: 'deposits', events: this.memoryDeposits });
      this.selectedMemoryId = memory.id;
      this.memoryPage = Math.floor(parsed.minOffset / this.memoryPageSize);
      this.memorySelectedAddress = parsed.minOffset;
      byId<HTMLDialogElement>('memory-import-dialog').close();
      this.renderMemoryPanel();
      const when = time === 0 ? '初始时刻（0 ns）' : `当前光标时刻（${qisTickLabel(time)}）`;
      this.options.notify(`已导入 ${parsed.count} 个存储字到 ${memory.label}（${when}）`, 'success');
    } catch (error) {
      errorEl.textContent = errorText(error);
    }
  }

  private memoryExportReady(memory: Memory): boolean {
    return !memory.native || (!!this.frame && this.frame.cursor === this.cursor && this.frame.computed >= this.cursor);
  }

  private openMemoryExportDialog(memory: Memory): void {
    const size = this.memorySize(memory);
    if (size <= 0) {
      this.options.notify('该存储器为空，无法导出。', 'info');
      return;
    }
    this.exportingMemoryId = memory.id;
    byId('memory-export-error').textContent = '';
    const ready = this.memoryExportReady(memory);
    const source = memory.native
      ? ready ? `当前光标时刻（${qisTickLabel(this.cursor)}）的快速仿真存储值` : '初始值（快速仿真尚未计算到当前光标）'
      : '网表初始值（已展开/只读存储器）';
    byId('memory-export-target').textContent =
      `目标：${memory.label} · 位宽 ${memory.width} · 深度 ${size} · 地址 ${this.memoryAddressText(memory, 0)} ~ ${formatMemoryAddress(memory.start + Math.max(0, size - 1))} · 导出${source}`;
    const format = byId<HTMLSelectElement>('memory-export-format');
    format.value = this.memoryRadix === 'bin' ? 'bin' : 'hex';
    const dialog = byId<HTMLDialogElement>('memory-export-dialog');
    if (!dialog.open) dialog.showModal();
  }

  private async applyMemoryExportDialog(event: Event): Promise<void> {
    event.preventDefault();
    const errorEl = byId('memory-export-error');
    errorEl.textContent = '';
    const memory = this.memoryById(this.exportingMemoryId);
    if (!memory) {
      errorEl.textContent = '目标存储器已不存在，请关闭对话框后重试。';
      return;
    }
    const size = this.memorySize(memory);
    if (size <= 0) {
      errorEl.textContent = '该存储器为空，无法导出。';
      return;
    }
    const format = byId<HTMLSelectElement>('memory-export-format').value === 'bin' ? 'bin' : 'hex';
    const ready = this.memoryExportReady(memory);
    const words: Vector[] = [];
    for (let offset = 0; offset < size; offset += 1) {
      let value: Vector | null = null;
      if (memory.native && ready) value = this.memoryWordAt(memory, offset);
      else value = memory.initial[offset] ?? (memory.native ? null : this.memoryWordAt(memory, offset));
      if (!value) {
        errorEl.textContent = '快速仿真尚未计算到当前光标，请等待计算完成或切换到初始值后再导出。';
        return;
      }
      words.push(value);
    }
    let text: string;
    try {
      text = serializeMemoryImage(words, format, memory.start);
    } catch (error) {
      errorEl.textContent = errorText(error);
      return;
    }
    const extension = format === 'bin' ? 'bin' : 'hex';
    let saved: string | null;
    try {
      saved = await this.options.saveFile({
        title: `导出存储器映像：${memory.label}`,
        defaultPath: `${memory.name || 'memory'}.${extension}`,
        filters: [
          { name: format === 'hex' ? 'HEX 存储器映像' : 'BIN 存储器映像', extensions: [extension] },
          { name: '所有文件', extensions: ['*'] },
        ],
        text,
      });
    } catch (error) {
      errorEl.textContent = errorText(error);
      return;
    }
    if (!saved) return;
    byId<HTMLDialogElement>('memory-export-dialog').close();
    this.options.notify(`已导出 ${memory.label}（${words.length} 个存储字，${format === 'hex' ? 'HEX' : 'BIN'}）`, 'success');
  }

  private postMemoryEdit(memory: Memory, offset: number, value: Vector): void {
    if (!this.interactive || this.simulationError) return;
    const event: Deposit = { id: memory.id, index: offset, time: this.cursor, value };
    this.memoryDeposits = this.memoryDeposits.filter(item =>
      !(item.id === event.id && item.index === event.index && item.time === event.time));
    this.memoryDeposits.push(event);
    this.sendRequest({ type: 'deposits', events: this.memoryDeposits });
  }

  private renderSignalDetailPlaceholder(): void {
    const container = byId('netlist-side-signal');
    container.replaceChildren(makeEl('div', 'netlist-empty', '点击电路图中的元件或端口查看详情；单位输入端口可直接点击翻转。'));
  }

  private findPartSource(part: Part): { file: string; line: number } | undefined {
    if (!this.netlist) return undefined;
    const scope = this.currentScope();
    if (!scope) return undefined;
    const source = resolvePartSourceLocation(this.netlist, scope.id, part.name, !!part.signal);
    return source ? { file: source.file, line: source.startLine } : undefined;
  }

  /** Source -> schematic reverse cross-probe. Returns false when nothing matches. */
  locateSource(file: string, startLine: number, endLine = startLine): boolean {
    if (!this.netlist || !this.design) {
      this.options.notify('尚未综合，无法在网表中定位源码。', 'info');
      return false;
    }
    const matches = findSourceProbeMatches(this.netlist, this.design, {
      file,
      startLine,
      endLine,
      root: this.projectRoot,
    });
    if (!matches.length) {
      this.options.notify(`未找到与源码 ${file}:${startLine}${endLine > startLine ? `-${endLine}` : ''} 对应的网表元件`, 'info');
      return false;
    }
    this.probeMatches = matches;
    this.probeFile = file;
    this.probeStartLine = startLine;
    this.probeEndLine = endLine;
    this.activeProbeIndex = -1;
    this.options.showNetlist?.();
    this.focusProbeMatch(0);
    if (matches.length > 1) this.options.notify(`找到 ${matches.length} 处匹配，已定位第 1 处`, 'info');
    return true;
  }

  private scopePathFromId(scopeId: string): string[] {
    let path: string[];
    try { path = JSON.parse(scopeId) as string[]; } catch { return []; }
    if (!Array.isArray(path) || !path.length) return [];
    return path.map((_, index) => JSON.stringify(path.slice(0, index + 1)));
  }

  private focusProbeMatch(index: number): void {
    const match = this.probeMatches[index];
    if (!match) return;
    this.activeProbeIndex = index;
    this.scopes = this.scopePathFromId(match.scopeId);
    if (!this.scopes.length) return;
    this.showScope(true);
    if (match.partId && !this.scopeDeferred) this.schematic.focusParts([match.partId]);
    else this.schematic.clearFocusParts();
    this.renderProbeMatches();
  }

  private renderProbeMatches(): void {
    const container = byId('netlist-side-signal');
    container.replaceChildren();
    const title = makeEl('div', 'netlist-detail-name',
      `源码定位：${this.probeFile}:${this.probeStartLine}${this.probeEndLine > this.probeStartLine ? `-${this.probeEndLine}` : ''}`);
    container.append(title);
    container.append(makeEl('div', 'netlist-detail-meta',
      `共 ${this.probeMatches.length} 处匹配；点击列表项可切换定位（优先高亮原理图元件并居中显示）。`));
    const list = makeEl('div', 'probe-list');
    this.probeMatches.forEach((match, index) => {
      const item = makeEl('button', 'probe-item' + (index === this.activeProbeIndex ? ' active' : '')) as HTMLButtonElement;
      item.type = 'button';
      const kind = match.kind === 'cell' ? '单元'
        : match.kind === 'port' ? '端口'
          : match.kind === 'net' ? '线网' : '模块';
      const label = `${match.scopeLabel} / ${match.partName ?? match.moduleName}`;
      item.append(makeEl('span', 'probe-item-name', `${kind} · ${label}`));
      item.append(makeEl('span', 'probe-item-src', `L${match.startLine}${match.endLine > match.startLine ? `-${match.endLine}` : ''}`));
      item.onclick = () => { this.focusProbeMatch(index); };
      list.append(item);
    });
    container.append(list);
    this.selectSideTab('signal');
  }

  private async handlePart(part: Part, alternate: boolean): Promise<void> {
    if (part.child) {
      this.scopes.push(part.child);
      this.showScope();
      return;
    }
    this.selectedPart = part;
    const signal = part.signal ? this.signalsById.get(part.signal) ?? null : null;
    this.selectedSignal = signal;
    this.selectSideTab('signal');
    this.renderSignalDetail(part, signal);

    if (!signal || !signal.editable || signal.clock || !this.interactive || this.simulationError) return;
    const value = this.shownValue(signal);
    if (signal.width === 1 && !alternate && value) {
      const next = value[0] === '1' ? '0' : '1';
      this.postEdit(signal, [next], 'end');
    }
  }

  private postEdit(signal: Signal, value: ('0' | '1' | 'x' | 'z')[], duration: 'end' | 'period' | 'step'): void {
    if (!this.interactive || this.simulationError) return;
    this.sendRequest({ type: 'edit', id: signal.id, time: this.cursor, value, duration });
  }

  private formatSignalValue(signal: Signal, bits: ('0' | '1' | 'x' | 'z')[] | string): string {
    if (typeof bits === 'string') return bits;
    try {
      return formatDesignValue(bits, this.radixFor(signal));
    } catch {
      return bits.join('');
    }
  }

  private renderSignalDetail(part: Part, signal: Signal | null): void {
    const container = byId('netlist-side-signal');
    container.replaceChildren();

    container.append(makeEl('div', 'netlist-detail-name', part.name));
    const meta: string[] = [`类型：${part.type || '端口'}`];
    if (signal) {
      if (signal.direction) meta.push(`方向：${signal.direction === 'input' ? '输入' : signal.direction === 'output' ? '输出' : '双向'}`);
      meta.push(`位宽：${signal.width}`);
      if (signal.width > 1) meta.push(signal.signed ? '有符号' : '无符号');
    }
    if (part.child) meta.push('子模块实例');
    container.append(makeEl('div', 'netlist-detail-meta', meta.join(' · ')));

    if (signal) {
      const current = makeEl('div', 'netlist-detail-meta');
      current.append('当前值：');
      const code = makeEl('code', '', this.currentValueText(signal));
      code.id = 'netlist-selected-current';
      current.append(code);
      container.append(current);
      if (signal.bits) {
        const waveRow = makeEl('div', 'netlist-btn-row');
        const waveBtn = makeEl('button', 'btn small ghost', '加入 QIS 波形') as HTMLButtonElement;
        waveBtn.type = 'button';
        waveBtn.onclick = () => { this.addQisWave(signal.id); };
        waveRow.append(waveBtn);
        container.append(waveRow);
      }

      if (signal.editable && !signal.clock && this.interactive && !this.simulationError) {
        container.append(makeEl('div', 'netlist-detail-section', '修改输入值（在当前时间点写入并保持）'));
        const row = makeEl('div', 'netlist-value-row');
        const radix = makeEl('select', 'select');
        for (const [value, label] of [['bin', '二进制'], ['hex', '十六进制'], ['uint', '无符号十进制'], ['int', '有符号十进制']]) {
          const opt = makeEl('option', '', label);
          opt.value = value;
          radix.append(opt);
        }
        const input = makeEl('input', 'text-input') as HTMLInputElement;
        input.id = 'netlist-value-input';
        input.spellcheck = false;
        input.autocomplete = 'off';
        const value = this.shownValue(signal);
        const defaultRadix: DesignRadix = value && value.some(b => b === 'x' || b === 'z') ? 'bin' : this.radixFor(signal);
        radix.value = defaultRadix;
        input.value = value ? formatDesignValue(value, defaultRadix) : signal.width > 1 ? '0'.repeat(signal.width) : '0';
        row.append(radix, input);
        container.append(row);
        const buttons = makeEl('div', 'netlist-btn-row');
        const apply = makeEl('button', 'btn small primary', '写入输入值') as HTMLButtonElement;
        apply.type = 'button';
        const errorLine = makeEl('div', 'detail-error');
        apply.onclick = () => {
          errorLine.textContent = '';
          try {
            const bits = parseDesignValue(input.value.trim(), signal.width, radix.value as DesignRadix);
            this.postEdit(signal, bits, 'end');
            this.options.notify(`已写入 ${signal.name}`, 'success');
          } catch (error) {
            errorLine.textContent = errorText(error);
          }
        };
        input.addEventListener('keydown', event => {
          if (event.key === 'Enter') { event.preventDefault(); apply.click(); }
        });
        buttons.append(apply);
        container.append(buttons, errorLine);
        if (signal.width === 1) {
          container.append(makeEl('div', 'netlist-detail-meta', '提示：在电路图中左键点击该输入端口可直接翻转 0/1。'));
        }
      } else if (signal.clock) {
        container.append(makeEl('div', 'netlist-detail-meta', `时钟信号由快速仿真自动产生（周期 ${formatDelayNs(this.timingConfig.clockPeriodNs)} ns）。`));
      } else if (signal.editable && !this.interactive) {
        container.append(makeEl('div', 'netlist-detail-meta', '设计规模较大，交互修改输入已关闭。'));
      } else if (signal.editable && this.simulationError) {
        container.append(makeEl('div', 'netlist-detail-meta', '快速仿真不可用，无法修改输入。'));
      }
    } else {
      // non-port cell: show pins and current values when available
      const pins = makeEl('div', 'netlist-detail-section', '引脚');
      container.append(pins);
      for (const pin of part.pins) {
        const value = this.frame && this.frame.values.length
          ? pin.bits.map(bit => typeof bit === 'number' ? this.frame!.values[bit] ?? 'x' : bit)
          : null;
        const bitsText = value ? value.join('') : '—';
        const line = makeEl('div', 'netlist-detail-code', `${pin.name} (${pin.direction}) · ${pin.bits.length} 位 · ${bitsText.slice(0, 80)}`);
        container.append(line);
      }
      if (part.parameters && Object.keys(part.parameters).length) {
        const paramText = Object.entries(part.parameters).slice(0, 8)
          .map(([k, v]) => `${k}=${String(v).slice(0, 40)}`).join(', ');
        container.append(makeEl('div', 'netlist-detail-meta', `参数：${paramText}`));
      }
    }

    const source = this.findPartSource(part);
    if (source) {
      const row = makeEl('div', 'netlist-btn-row');
      const btn = makeEl('button', 'btn small ghost', '跳转到 RTL 源码') as HTMLButtonElement;
      btn.type = 'button';
      btn.title = `${source.file}:${source.line}`;
      btn.onclick = () => { this.options.openSource(source.file, source.line); };
      row.append(btn);
      container.append(row);
    }
  }

  private currentValueText(signal: Signal): string {
    const value = this.shownValue(signal);
    if (!value) return '—（计算中）';
    return this.formatSignalValue(signal, value);
  }

  private updateSelectedValue(): void {
    const code = document.getElementById('netlist-selected-current');
    if (!code || !this.selectedSignal) return;
    const value = this.shownValue(this.selectedSignal);
    if (value) code.textContent = this.formatSignalValue(this.selectedSignal, value);
    if (this.selectedPart && this.frame) this.updateNonSignalPartValues();
  }

  private updateNonSignalPartValues(): void {
    if (!this.selectedPart || this.selectedSignal) return;
    // Pin values are only rendered when selecting a non-port part; update code lines in place.
    const lines = byId('netlist-side-signal').querySelectorAll<HTMLElement>('.netlist-detail-code');
    if (!lines.length) return;
    const part = this.selectedPart;
    const frame = this.frame;
    if (!frame || !frame.values.length) return;
    lines.forEach((line, index) => {
      const pin = part.pins[index];
      if (!pin) return;
      const value = pin.bits.map(bit => typeof bit === 'number' ? frame.values[bit] ?? 'x' : bit).join('');
      line.textContent = `${pin.name} (${pin.direction}) · ${pin.bits.length} 位 · ${value.slice(0, 80)}`;
    });
  }

  private updateTimeLabel(): void {
    const ns = Math.round(this.cursor * STEP_PS) / 1000;
    byId('netlist-time-label').textContent = `${Number.isInteger(ns) ? ns : ns.toFixed(3)} ns`;
  }

  private setCursor(cursor: number): void {
    const next = Math.max(0, Math.min(this.endTicks, Math.round(cursor)));
    if (next === this.cursor && this.frame) return;
    this.cursor = next;
    byId<HTMLInputElement>('netlist-time').value = String(next);
    this.updateTimeLabel();
    this.drawQisWavePanel();
    if (this.interactive) this.sendRequest();
  }

  private togglePlaying(): void {
    if (this.playing) { this.stopPlaying(); return; }
    if (!this.interactive || this.simulationError) return;
    if (this.cursor >= this.endTicks) this.setCursor(0);
    this.playing = true;
    byId('netlist-play').textContent = '暂停';
    this.playTimer = setInterval(() => {
      if (!this.playing) return;
      const next = this.cursor + 10; // 10 ticks * 50 ps = 0.5 ns per 50 ms = 10 ns/s
      if (next >= this.endTicks) {
        this.setCursor(this.endTicks);
        this.stopPlaying();
        return;
      }
      this.setCursor(next);
    }, 50);
  }

  private stopPlaying(): void {
    this.playing = false;
    if (this.playTimer !== undefined) {
      clearInterval(this.playTimer);
      this.playTimer = undefined;
    }
    const btn = document.getElementById('netlist-play');
    if (btn) btn.textContent = '播放';
  }
}
