/*
 * Netlist / schematic view controller (M2).
 * Reuses the reference project's Yosys JSON compiler (design.ts), schematic
 * renderer (schematic.ts) and quick interactive netlist simulator (QIS,
 * simulation.ts via sim-worker.ts).
 */
import {
  compile, formatValue as formatDesignValue, parseValue as parseDesignValue, logicState,
  type Design, type Part, type Radix as DesignRadix, type Scope, type Signal,
} from '../design';
import { Schematic, defaultPalette } from '../schematic';
import { criticalPath } from '../critical-path';
import { errorMessage, translate, type Message } from '../i18n';
import type { Frame, Request } from '../sim-worker';
import type { Netlist } from '../protocol';
import type { ProjectData, SynthResult, SynthStats } from './protocol';
import { formatTimePs } from './vcd';

export interface NetlistControllerOptions {
  openSource(file: string, line: number): void;
  notify(message: string, kind?: 'info' | 'success' | 'error'): void;
  setStatus(text: string, kind?: 'ok' | 'error' | ''): void;
  log(text: string, kind?: 'sys' | 'stderr'): void;
}

const STEP_PS = 50;
const PERIOD = 20;
const END = 2000;
const INTERACTIVE_MAX_PARTS = 20000;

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
  private selectedPart: Part | null = null;
  private selectedSignal: Signal | null = null;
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
  }

  private bindSideTabs(): void {
    document.querySelectorAll<HTMLButtonElement>('.netlist-side-tab').forEach(btn => {
      btn.onclick = () => this.selectSideTab(btn.dataset.netSide === 'signal' ? 'signal' : 'stats');
    });
  }

  private selectSideTab(tab: 'stats' | 'signal'): void {
    document.querySelectorAll<HTMLButtonElement>('.netlist-side-tab').forEach(btn => {
      btn.classList.toggle('active', btn.dataset.netSide === tab);
    });
    byId('netlist-side-stats').hidden = tab !== 'stats';
    byId('netlist-side-signal').hidden = tab !== 'signal';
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
    this.scopes = [];
    this.signalsById.clear();
    this.interactive = false;
    this.criticalEnabled = false;
    const criticalBtn = byId<HTMLButtonElement>('netlist-critical');
    criticalBtn.setAttribute('aria-pressed', 'false');
    criticalBtn.disabled = true;
    byId('netlist-critical-label').textContent = '';
    this.setToolbarEnabled(false);
    byId('netlist-breadcrumb').replaceChildren();
    byId('netlist-side-stats').replaceChildren(makeEl('div', 'netlist-empty', '尚未综合。'));
    byId('netlist-side-signal').replaceChildren(makeEl('div', 'netlist-empty', '尚未综合。'));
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

  loadResult(result: SynthResult, templateLabel: string, _project: ProjectData): boolean {
    if (!result.ok || !result.netlistJson || !result.top) return false;
    let parsed: unknown;
    try {
      parsed = JSON.parse(result.netlistJson);
    } catch (error) {
      this.options.notify(`网表 JSON 解析失败：${(error as Error).message}`, 'error');
      return false;
    }
    let design: Design;
    try {
      design = compile(parsed as Netlist, result.top);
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
    this.logicDepth = this.computeLogicDepth(design);
    this.version = 0;
    this.frame = undefined;
    this.pendingFrame = undefined;
    this.framePaint = 0;
    this.simulationError = '';
    this.cursor = 0;
    this.selectedPart = null;
    this.selectedSignal = null;
    this.scopes = [design.root];
    this.signalsById.clear();
    for (const signal of design.signals) this.signalsById.set(signal.id, signal);
    this.totalParts = design.scopes.reduce((sum, scope) => sum + scope.parts.length, 0);
    this.interactive = this.totalParts <= INTERACTIVE_MAX_PARTS;
    this.cellDelays = new Map();
    this.criticalEnabled = false;
    const criticalBtn = byId<HTMLButtonElement>('netlist-critical');
    criticalBtn.setAttribute('aria-pressed', 'false');
    criticalBtn.disabled = true;
    byId('netlist-critical-label').textContent = '';
    this.needsFitOnShow = true;

    this.setToolbarEnabled(true);
    const timeInput = byId<HTMLInputElement>('netlist-time');
    timeInput.max = String(END);
    timeInput.value = '0';
    this.updateTimeLabel();
    byId('netlist-play').textContent = '播放';
    this.renderStats();
    this.renderSignalDetailPlaceholder();
    this.selectSideTab('stats');
    byId('netlist-side-stats').scrollTop = 0;

    if (this.interactive) {
      this.ensureWorker();
      this.sendRequest({ type: 'load', design, timing: { period: PERIOD, end: END } });
      this.setNetlistStatus('快速仿真：加载中…');
    } else {
      this.setNetlistStatus(`设计较大（${this.totalParts} 个图元），已关闭交互快速仿真`, '');
    }
    this.showScope();
    return true;
  }

  private computeLogicDepth(design: Design): number | undefined {
    const root = design.scopes.find(scope => scope.id === design.root);
    if (!root) return undefined;
    const analysis = criticalPath(design, root, new Map(), { unitDelays: true });
    return 'path' in analysis ? analysis.path.levels : undefined;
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

  private sendRequest(mutation?: Request['mutation']): void {
    if (!this.design || !this.worker || !this.interactive) return;
    const data: Request = {
      version: ++this.version,
      mutation,
      view: { cursor: this.cursor, start: 0, end: END, watched: [] },
    };
    this.worker.postMessage(data);
  }

  private draw(): void {
    if (!this.design) return;
    const values = this.frame?.values ?? [];
    this.schematic.update(values, this.palette, signal => signal.width === 1 ? 'bin' : 'hex', '');
    this.updateSelectedValue();
    if (this.interactive && this.frame && this.frame.computed >= END) {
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
    button.disabled = !this.interactive && !this.design ? true : false;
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
      if (!links.length) {
        label.textContent = `当前层级不在全局关键路径上（全局 ${format(ticks)} · ${levels} 级）`;
        label.title = steps.join(' → ');
        this.schematic.setCriticalPath(undefined);
      } else {
        label.textContent = `关键路径 · ${format(ticks)} · ${levels} 级`;
        label.title = steps.join(' → ');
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
        container.append(makeEl('div', 'netlist-detail-meta', '时钟信号由快速仿真自动产生（周期 1 ns）。'));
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
    const next = Math.max(0, Math.min(END, Math.round(cursor)));
    if (next === this.cursor && this.frame) return;
    this.cursor = next;
    byId<HTMLInputElement>('netlist-time').value = String(next);
    this.updateTimeLabel();
    if (this.interactive) this.sendRequest();
  }

  private togglePlaying(): void {
    if (this.playing) { this.stopPlaying(); return; }
    if (!this.interactive || this.simulationError) return;
    if (this.cursor >= END) this.setCursor(0);
    this.playing = true;
    byId('netlist-play').textContent = '暂停';
    this.playTimer = setInterval(() => {
      if (!this.playing) return;
      const next = this.cursor + 10; // 10 ticks * 50 ps = 0.5 ns per 50 ms = 10 ns/s
      if (next >= END) {
        this.setCursor(END);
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
