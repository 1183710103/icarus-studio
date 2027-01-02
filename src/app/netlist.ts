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
import type { ProjectData, SynthResult, SynthStats, TimingSettings } from './protocol';
import { defaultDelay } from '../simulation';
import { coerceStimulus, parseStimulusBits, validateStimulus } from './stimulus';
import { formatTimePs } from './vcd';

export interface NetlistControllerOptions {
  openSource(file: string, line: number): void;
  notify(message: string, kind?: 'info' | 'success' | 'error'): void;
  setStatus(text: string, kind?: 'ok' | 'error' | ''): void;
  log(text: string, kind?: 'sys' | 'stderr'): void;
  saveTiming(timing: TimingSettings): Promise<void>;
  loadStimulus(top: string): Promise<unknown | null>;
}

const STEP_PS = 50;
const TICKS_PER_NS = 1000 / STEP_PS;
const INTERACTIVE_MAX_PARTS = 20000;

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
  private totalParts = 0;

  private worker: Worker | null = null;
  private version = 0;
  private frame: Frame | undefined;
  private pendingFrame: Frame | undefined;
  private framePaint = 0;
  private simulationError = '';
  private cursor = 0;
  private playing = false;
  private playTimer: ReturnType<typeof setInterval> | undefined;
  private readonly palette = { ...defaultPalette };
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
  }

  hasDesign(): boolean {
    return !!this.design;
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
    byId<HTMLButtonElement>('netlist-stimulus').onclick = () => { void this.loadStimulusIntoQis(); };
  }

  private bindTimingDialog(): void {
    const dialog = byId<HTMLDialogElement>('timing-dialog');
    byId('timing-close').onclick = () => dialog.close();
    byId('timing-cancel').onclick = () => dialog.close();
    byId('timing-reset').onclick = () => this.resetTimingDialog();
    byId<HTMLFormElement>('timing-form').onsubmit = event => { void this.applyTimingDialog(event); };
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
    this.updateTimeLabel();
    if (this.interactive && this.worker) {
      this.sendRequest({
        type: 'config',
        timing: { period: this.periodTicks, end: this.endTicks },
        delays: Object.fromEntries(this.cellDelays),
      });
    }
    this.refreshCriticalPath();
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
    this.criticalEnabled = false;
    this.criticalTicks = undefined;
    this.criticalLevels = undefined;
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
    this.interactive = this.totalParts <= INTERACTIVE_MAX_PARTS;
    this.applyTimingConfig(project.config.timing ?? { clockPeriodNs: 1, endNs: 100, delaysNs: {} });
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
      this.setNetlistStatus(`设计较大（${this.totalParts} 个图元），已关闭交互快速仿真`, '');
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
    this.memoryDeposits = [];
    const timeInput = byId<HTMLInputElement>('netlist-time');
    timeInput.max = String(this.endTicks);
    timeInput.value = '0';
    this.updateTimeLabel();
    this.updateCriticalMetrics();
    this.sendRequest({ type: 'stimulus', timing, clocks, edits });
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

  private showScope(): void {
    if (!this.design) return;
    const scope = this.currentScope();
    if (!scope) return;
    const signals = scope.signalIds.map(id => this.signalsById.get(id)).filter((s): s is Signal => !!s);
    this.schematic.show(scope, signals, this.design.scopes);
    this.renderBreadcrumb();
    this.refreshCriticalPath();
    this.selectedPart = null;
    this.selectedSignal = null;
    this.renderSignalDetailPlaceholder();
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
    if (!this.interactive) addRow('交互仿真', '已关闭（规模较大）');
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
      '显示快速仿真当前时间范围内选中信号的时序波形；点击波形区域可移动时间光标。'));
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
    canvas.addEventListener('click', event => {
      if (!this.interactive) return;
      const rect = canvas.getBoundingClientRect();
      const left = 122;
      const right = Math.max(left + 10, rect.width - 8);
      const x = event.clientX - rect.left;
      if (x < left || x > right) return;
      this.stopPlaying();
      this.setCursor(Math.round(((x - left) / (right - left)) * this.endTicks));
    });
    this.drawQisWavePanel();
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
    ctx.fillStyle = '#101823';
    ctx.fillRect(0, 0, cssWidth, height);
    ctx.font = '10px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif';
    ctx.textBaseline = 'middle';
    const left = 122;
    const right = Math.max(left + 10, cssWidth - 8);
    if (!rows.length) {
      ctx.fillStyle = '#7f93ab';
      ctx.font = '11px "Segoe UI", "Microsoft YaHei", system-ui, sans-serif';
      ctx.fillText(this.interactive ? '添加信号以查看 QIS 波形' : '未选择波形信号', 12, 34);
      return;
    }
    const span = Math.max(1, this.endTicks);
    const xOf = (t: number) => left + (Math.min(span, Math.max(0, t)) / span) * (right - left);
    // Time grid and labels.
    ctx.strokeStyle = 'rgba(126, 150, 180, 0.14)';
    ctx.lineWidth = 1;
    for (const t of [0, span / 2, span]) {
      const x = Math.round(xOf(t)) + 0.5;
      ctx.beginPath();
      ctx.moveTo(x, headerH - 4);
      ctx.lineTo(x, height - 2);
      ctx.stroke();
    }
    ctx.fillStyle = '#8fa3bb';
    ctx.font = '9.5px "Cascadia Code", "Consolas", monospace';
    ctx.textAlign = 'left';
    ctx.fillText('0', left, headerH / 2 + 1);
    ctx.textAlign = 'right';
    ctx.fillText(formatTimePs(this.endTicks * STEP_PS), right, headerH / 2 + 1);
    ctx.textAlign = 'left';

    const colors = ['#5ae9bd', '#7aa2f7', '#f3b966', '#bb9af7', '#f7768e', '#73daca', '#e0af68', '#9ece6a'];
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

      // Segments from the change list.
      let idx = 0;
      for (let j = 0; j < changes.length; j += 1) {
        if (changes[j].time <= 0) idx = j;
        else break;
      }
      let curValue = changes[idx]?.value ?? Array(signal.width).fill('x');
      let curStart = 0;
      const segs: { t0: number; t1: number; value: Vector }[] = [];
      for (let j = idx + 1; j < changes.length; j += 1) {
        const t = changes[j].time;
        if (t > span) break;
        if (t > curStart) segs.push({ t0: curStart, t1: t, value: curValue });
        curStart = t;
        curValue = changes[j].value;
      }
      segs.push({ t0: curStart, t1: span, value: curValue });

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
            ctx.fillStyle = unknown ? 'rgba(243, 185, 102, 0.12)' : 'rgba(90, 233, 189, 0.10)';
            ctx.fill();
          } else {
            ctx.moveTo(x0, midY);
            ctx.lineTo(x1, midY);
          }
          ctx.strokeStyle = unknown ? '#f3b966' : color;
          ctx.lineWidth = 1.1;
          ctx.stroke();
        }
      }
    }
    // Cursor line.
    const cx = Math.round(xOf(this.cursor)) + 0.5;
    ctx.strokeStyle = '#5ae9bd';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, headerH - 4);
    ctx.lineTo(cx, height - 2);
    ctx.stroke();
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
    header.append(makeEl('div', 'memory-title', '存储器查看 / 编辑'));
    header.append(makeEl('div', 'netlist-empty',
      '显示 QIS 快速仿真中存储器的当前字值；修改会在当前光标时刻写入并保持。'));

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
    toolbar.append(select, radix);
    const meta = makeEl('div', 'memory-meta');
    const rangeStart = memory.start;
    const rangeEnd = memory.start + Math.max(0, size - 1);
    const kind = memory.native ? (memory.rom ? 'ROM' : 'RAM') : '已展开/只读';
    meta.textContent = `${memory.label} · 位宽 ${memory.width} · 深度 ${size} · 地址 ${this.memoryAddressText(memory, 0)} ~ ${rangeEnd >= 0 ? '0x' + rangeEnd.toString(16).toUpperCase() : rangeEnd} · ${kind}${this.interactive ? '' : '（交互仿真已关闭）'}`;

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
    if (!container || !this.design || !this.selectedMemoryId) return;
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
    let path: string[];
    try { path = JSON.parse(scope.id) as string[]; } catch { return undefined; }
    const modules = (this.netlist as unknown as { modules: Record<string, any> }).modules;
    if (!modules || !path.length) return undefined;
    let moduleName = path[0];
    let mod = modules[moduleName];
    for (let i = 1; i < path.length && mod; i += 1) {
      const cell = mod.cells?.[path[i]];
      if (!cell) { mod = undefined; break; }
      moduleName = cell.type;
      mod = modules[moduleName];
    }
    if (!mod) return undefined;
    const raw = mod.cells?.[part.name]?.attributes?.src
      ?? mod.netnames?.[part.name]?.attributes?.src
      ?? mod.ports?.[part.name]?.attributes?.src
      ?? (part.signal ? undefined : modules[moduleName]?.attributes?.src);
    if (typeof raw !== 'string') return undefined;
    const first = raw.split('|')[0].trim();
    const match = /^(.*):(\d+)(?:\.\d+)?(?:-\d+(?:\.\d+)?)?$/.exec(first);
    if (!match) return undefined;
    return { file: match[1].replace(/^"|"$/g, '').replace(/\\/g, '/'), line: Number(match[2]) };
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
