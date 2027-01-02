/*
 * Icarus Studio renderer: project workbench, Monaco editor, simulation
 * control, waveform viewer, signal debug panel. Chinese-only UI.
 */
import * as monaco from 'monaco-editor/esm/vs/editor/editor.main.js';
import './style.css';
import type {
  AppInfo, BreakpointInput, BufferInput, CallStackFrame, Diagnostic, FileNode, PortInfo, ProjectConfig,
  ProjectData, RegressionResult, SimEvent, SimState, SimTree, StopInfo, SynthResult, TimingSettings,
  WatchpointInput,
} from './protocol';
import { WaveformView } from './waveform';
import { resolveWaveSignalDeclaration } from './wave-signal-reveal';
import { evaluateBreakpointCondition } from './breakpoints';
import { buildModuleHierarchy, type ModuleTreeNode } from './module-hierarchy';
import { buildReplacePreview, replaceText, searchFiles, searchText, type ReplacePreview, type SearchMatch, type SearchOptions } from './search';
import { extractFsmsFromFiles, type FsmMachine } from './fsm';
import { escapeXml, renderFsmDiagram } from './fsm-view';
import {
  analyzeModuleDependencies, filterDependencyGraph, renderDependencyDiagram,
  type DependencyEdge, type DependencyGraphAnalysis,
  type DependencyGraphFilter, type DependencyNode,
} from './dependency-graph';
import { formatTimePs, formatValue, type VcdData } from './vcd';
import {
  compareWaveforms, comparisonReportText, formatCompareValue, parseVcdText, selectComparisonVars,
  type ReferenceComparison,
} from './waveform-compare';
import { normalizeWaveGroups, type WaveGroupEntry } from './waveform-analysis';
import { waveformFormatFromPath } from './waveform-format';
import { NetlistController } from './netlist';
import {
  SYNTH_TEMPLATES, buildSynthesisScript, pickSynthesisTop, synthTemplate,
  synthesisInputFiles,
} from './synthesis';
import {
  coerceStimulus, compareOutputBits, defaultRandomSignal, defaultSequenceSignal, defaultStimulus,
  expectedRadixForStimulus, findFreeTimelineTime, findSimSignalName, formatBitsDisplay,
  formatExpectedSpec, formatNs, formatStimulusBits, generateTestbench, parseExpectedSpec,
  parseStimulusBits, parseStimulusMarker, renderStimulusTimelineSvg, roundTime,
  sanitizeParameterOverrides, simTicksToNs, snapTimelineTime, stimulusSignalRadix,
  stimulusValueAtTime, timelineDragTargetTime, timelineNewEventValue, timelineSvgTimeFromClientX,
  TIMELINE_DRAG_COARSE_SNAP_NS, TIMELINE_DRAG_SNAP_NS, uniqueTbModuleName, validateStimulus,
  type ExpectedRadix, type Stimulus, type StimulusAssertion, type StimulusCheckpoint,
  type StimulusRadix,
} from './stimulus';
import {
  autosaveEntries, createAutosaveStore, normalizeAutosaveStore, remapAutosaveStore,
  serializeAutosaveStore, withAutosaveRecord, withoutAutosaveRecord,
  type AutosaveEntry, type AutosaveStore,
} from './autosave';
import { PROJECT_TEMPLATES, isProjectTemplateId, projectTemplate, validateModuleName } from './templates';
import {
  INDEX_WORKER_PROTOCOL_VERSION, buildProjectIndex, definitionForTarget, deserializeProjectIndex, findOccurrenceAt,
  isValidIdentifier, modulePortsInOrder, occurrencesForTarget, type BuildIndexOptions,
  type IndexWorkerRequest, type IndexWorkerResponse, type ModuleInfo, type ProjectIndex, type SymbolInfo, type SymbolKind,
} from './verilog-index';
import {
  filterQuickOpenFiles, fuzzyFilter, type PaletteCommand, type QuickOpenFile,
} from './command-palette';
import {
  canGoBack, canGoForward, createNavHistory, goBackNav, goForwardNav, recordNavLocation,
  updateCurrentNavLocation, type NavLocation,
} from './nav-history';
import {
  generateModuleInstance, moduleAtPosition, moduleSignalNames, moduleSignatureFromIndex,
  type InstanceConnectionStyle, type ModuleSignature,
} from './module-instance';
import { computeVerilogFoldingRanges } from './verilog-folding';
import {
  checksOverviewCounts, filterStimulusSummaries,
  type ChecksOverviewCategory, type StimulusFileSummary,
} from './checks-overview';
import {
  collectModuleDoc, generateModuleHeaderComment, renderModuleMarkdown, renderProjectMarkdown,
  type ModuleDoc,
} from './module-docs';
import { inlayHintsForFile } from './inlay-hints';
import { planQuickFixes, type CreateFileQuickFix } from './quick-fixes';

Object.assign(globalThis, { MonacoEnvironment: { getWorker: () => new Worker('./editor-worker.js') } });

const api = window.ivstudio;

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少界面元素 #${id}`);
  return el;
}
function $input(id: string): HTMLInputElement { return $(id) as HTMLInputElement; }
function $select(id: string): HTMLSelectElement { return $(id) as HTMLSelectElement; }
function $textarea(id: string): HTMLTextAreaElement { return $(id) as HTMLTextAreaElement; }
function $button(id: string): HTMLButtonElement { return $(id) as HTMLButtonElement; }
function $dialog(id: string): HTMLDialogElement { return $(id) as HTMLDialogElement; }

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function delay(ms: number): Promise<void> { return new Promise(resolve => setTimeout(resolve, ms)); }
function clamp(v: number, min: number, max: number): number { return Math.min(max, Math.max(min, v)); }
function basename(p: string): string { return p.split('/').pop() ?? p; }
function errorText(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return raw
    .replace(/^Error invoking remote method '[^']+':\s*/, '')
    .replace(/^Error:\s*/, '');
}
function linesOf(value: string): string[] {
  return value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
}

/* ------------------------------------------------------------------ */
/* Monaco language and editor                                          */
/* ------------------------------------------------------------------ */

const VERILOG_KEYWORDS = [
  'always', 'and', 'assign', 'automatic', 'begin', 'buf', 'bufif0', 'bufif1', 'case', 'casex', 'casez',
  'cell', 'cmos', 'config', 'deassign', 'default', 'defparam', 'design', 'disable', 'edge', 'else', 'end',
  'endcase', 'endconfig', 'endfunction', 'endgenerate', 'endmodule', 'endprimitive', 'endspecify', 'endtable',
  'endtask', 'event', 'for', 'force', 'forever', 'fork', 'function', 'generate', 'genvar', 'highz0', 'highz1',
  'if', 'ifnone', 'incdir', 'include', 'initial', 'inout', 'input', 'instance', 'integer', 'join', 'large',
  'liblist', 'library', 'localparam', 'macromodule', 'medium', 'module', 'nand', 'negedge', 'nmos', 'nor',
  'noshowcancelled', 'not', 'notif0', 'notif1', 'or', 'output', 'parameter', 'pmos', 'posedge', 'primitive',
  'pull0', 'pull1', 'pulldown', 'pullup', 'pulsestyle_onevent', 'pulsestyle_ondetect', 'rcmos', 'real',
  'realtime', 'reg', 'release', 'repeat', 'rnmos', 'rpmos', 'rtran', 'rtranif0', 'rtranif1', 'scalared',
  'showcancelled', 'signed', 'small', 'specify', 'specparam', 'strong0', 'strong1', 'supply0', 'supply1',
  'table', 'task', 'time', 'tran', 'tranif0', 'tranif1', 'tri', 'tri0', 'tri1', 'triand', 'trior', 'trireg',
  'unsigned', 'use', 'uwire', 'vectored', 'wait', 'wand', 'weak0', 'weak1', 'while', 'wire', 'wor', 'xnor', 'xor',
];
const VERILOG_TYPE_KEYWORDS = [
  'input', 'output', 'inout', 'wire', 'reg', 'integer', 'real', 'realtime', 'time', 'tri', 'tri0', 'tri1',
  'triand', 'trior', 'trireg', 'wand', 'wor', 'supply0', 'supply1', 'signed', 'unsigned', 'genvar', 'event',
  'parameter', 'localparam', 'defparam',
];
const VERILOG_DIRECTIVES = [
  '`define', '`undef', '`include', '`ifdef', '`ifndef', '`else', '`elsif', '`endif', '`timescale',
  '`default_nettype', '`resetall', '`celldefine', '`endcelldefine', '`unconnected_drive', '`nounconnected_drive',
  '`line', '`pragma', '`begin_keywords', '`end_keywords',
];
const VERILOG_SYSTEM_TASKS = [
  '$display', '$write', '$strobe', '$monitor', '$finish', '$stop', '$dumpfile', '$dumpvars', '$dumpflush',
  '$dumpon', '$dumpoff', '$readmemh', '$readmemb', '$time', '$realtime', '$fopen', '$fclose', '$fdisplay',
  '$fwrite', '$fgets', '$fscanf', '$sscanf', '$random', '$clog2', '$signed', '$unsigned', '$itor', '$rtoi',
];

const SNIPPETS: { label: string; detail: string; body: string }[] = [
  { label: 'module', detail: '模块骨架', body: 'module ${1:name} (\n\t${2:// ports}\n);\n\t$0\nendmodule' },
  { label: 'always_ff', detail: '时序逻辑块', body: 'always @(posedge ${1:clk} or negedge ${2:rst_n}) begin\n\tif (!${2:rst_n}) ${3:q} <= ${4:0};\n\telse ${3:q} <= ${5:d};\nend' },
  { label: 'always_comb', detail: '组合逻辑块', body: 'always @(*) begin\n\t$0\nend' },
  { label: 'initial', detail: 'initial 块', body: 'initial begin\n\t$0\nend' },
  { label: 'case', detail: 'case 语句', body: 'case (${1:expr})\n\t${2:value}: ${3:statement};\n\tdefault: ${4:statement};\nendcase' },
  { label: 'for', detail: 'for 循环', body: 'for (${1:i} = 0; ${1:i} < ${2:N}; ${1:i} = ${1:i} + 1) begin\n\t$0\nend' },
  { label: 'assign', detail: '连续赋值', body: 'assign ${1:y} = ${2:expr};' },
  { label: 'tb_clock', detail: '测试时钟产生', body: 'always #(${1:5}) ${2:clk} = ~${2:clk};' },
  { label: 'tb_dump', detail: 'VCD 转储', body: '$dumpfile("${1:wave.vcd}");\n$dumpvars(0, ${2:tb});' },
  { label: 'tb_finish', detail: '延时结束', body: '#${1:100} $finish;' },
];

function setupMonaco(): void {
  monaco.languages.register({ id: 'verilog2005', extensions: ['.v', '.vh'] });
  monaco.languages.setLanguageConfiguration('verilog2005', {
    comments: { lineComment: '//', blockComment: ['/*', '*/'] },
    brackets: [['{', '}'], ['[', ']'], ['(', ')']],
    autoClosingPairs: [
      { open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' },
      { open: '"', close: '"', notIn: ['string'] },
    ],
    surroundingPairs: [{ open: '{', close: '}' }, { open: '[', close: ']' }, { open: '(', close: ')' }, { open: '"', close: '"' }],
    indentationRules: {
      increaseIndentPattern: /^\s*(module|begin|case|casex|casez|function|task|generate|fork|if|else|for|while|repeat|always|initial)\b.*(\b(begin|case|casex|casez|module|function|task|generate|fork)\s*$|[({]\s*$)/,
      decreaseIndentPattern: /^\s*(end|endmodule|endcase|endfunction|endtask|endgenerate|join|else\b).*/,
    },
  });
  monaco.languages.setMonarchTokensProvider('verilog2005', {
    defaultToken: '',
    tokenPostfix: '',
    keywords: VERILOG_KEYWORDS,
    typeKeywords: VERILOG_TYPE_KEYWORDS,
    tokenizer: {
      root: [
        [/\/\/.*$/, 'comment'],
        [/\/\*/, 'comment', '@comment'],
        [/`[a-zA-Z_][\w$]*/, 'directive'],
        [/\$[a-zA-Z_][\w$]*/, 'system'],
        [/[0-9]*'[sS]?[bBdDhHoO][0-9a-fA-FxXzZ_?]+/, 'number'],
        [/[0-9]*'[sS]?[bBdDhHoO][0-9a-fA-FxXzZ_?]+/, 'number'],
        [/\d+\.\d+([eE][+-]?\d+)?/, 'number'],
        [/\d+/, 'number'],
        [/[a-zA-Z_][\w$]*/, { cases: { '@typeKeywords': 'type', '@keywords': 'keyword', '@default': 'identifier' } }],
        [/"/, 'string', '@string'],
        [/[{}()\[\]]/, '@brackets'],
        [/[;,.]/, 'delimiter'],
        [/[<>=!+\-*/%&|^~?:]/, 'operator'],
      ],
      comment: [
        [/[^*/]+/, 'comment'],
        [/\*\//, 'comment', '@pop'],
        [/[*/]/, 'comment'],
      ],
      string: [
        [/[^"\\]+/, 'string'],
        [/\\./, 'string.escape'],
        [/"/, 'string', '@pop'],
      ],
    },
  } as any);

  monaco.languages.registerCompletionItemProvider('verilog2005', {
    triggerCharacters: ['`', '$', '.'],
    provideCompletionItems(model, position) {
      const word = model.getWordUntilPosition(position);
      const range = new monaco.Range(position.lineNumber, word.startColumn, position.lineNumber, word.endColumn);
      const suggestions: monaco.languages.CompletionItem[] = [];
      for (const keyword of VERILOG_KEYWORDS) {
        suggestions.push({ label: keyword, kind: monaco.languages.CompletionItemKind.Keyword, insertText: keyword, range });
      }
      for (const directive of VERILOG_DIRECTIVES) {
        suggestions.push({ label: directive, kind: monaco.languages.CompletionItemKind.Keyword, insertText: directive, range, detail: '编译指令' });
      }
      for (const task of VERILOG_SYSTEM_TASKS) {
        suggestions.push({ label: task, kind: monaco.languages.CompletionItemKind.Function, insertText: task, range, detail: '系统任务/函数' });
      }
      for (const snippet of SNIPPETS) {
        suggestions.push({
          label: snippet.label, kind: monaco.languages.CompletionItemKind.Snippet,
          insertText: snippet.body, insertTextRules: monaco.languages.CompletionItemInsertTextRule.InsertAsSnippet,
          detail: snippet.detail, range,
        });
      }
      for (const moduleName of projectModules) {
        suggestions.push({
          label: moduleName, kind: monaco.languages.CompletionItemKind.Module, insertText: moduleName,
          detail: '项目模块', range,
        });
      }
      for (const symbol of verilogIndex.symbols.values()) {
        if (symbol.kind !== 'macro') continue;
        suggestions.push({
          label: '`' + symbol.name, kind: monaco.languages.CompletionItemKind.Constant,
          insertText: '`' + symbol.name,
          detail: symbol.macroParams !== undefined ? `宏(${symbol.macroParams})` : '项目宏',
          range,
        });
      }
      const rel = model.uri.path.replace(/^\//, '');
      for (const symbol of fileSymbolsForCompletion(rel, position.lineNumber)) {
        suggestions.push({
          label: symbol.name, kind: completionKindForSymbol(symbol), insertText: symbol.name,
          detail: symbolHoverLabel(symbol), range,
        });
      }
      return { suggestions };
    },
  });

  monaco.languages.registerFoldingRangeProvider('verilog2005', {
    provideFoldingRanges(model) {
      return computeVerilogFoldingRanges(model.getValue()).map(range => ({
        start: range.start,
        end: range.end,
        kind: monaco.languages.FoldingRangeKind.Region,
      }));
    },
  });

  monaco.editor.defineTheme('ivstudio-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [
      { token: 'keyword', foreground: 'C4A2FF' },
      { token: 'type', foreground: '89BCFF' },
      { token: 'directive', foreground: 'E5A3FF' },
      { token: 'system', foreground: '7DD3FC' },
      { token: 'number', foreground: 'F7BD83' },
      { token: 'identifier', foreground: 'E6EDF6' },
      { token: 'comment', foreground: '7F9A91', fontStyle: 'italic' },
      { token: 'string', foreground: 'E9C28F' },
      { token: 'operator', foreground: 'A5B8CC' },
      { token: 'delimiter', foreground: 'A5B8CC' },
    ],
    colors: {
      'editor.background': '#10161f',
      'editor.foreground': '#e6edf6',
      'editorLineNumber.foreground': '#66788e',
      'editorLineNumber.activeForeground': '#dbe6f3',
      'editor.lineHighlightBackground': '#162231',
      'editor.lineHighlightBorder': '#00000000',
      'editorCursor.foreground': '#54e0be',
      'editor.selectionBackground': '#274664',
      'editor.inactiveSelectionBackground': '#1d354d',
      'editorBracketMatch.background': '#283b5166',
      'editorBracketMatch.border': '#57708a',
      'editorGutter.background': '#10161f',
      'editorGlyphMargin.background': '#10161f',
      'editorIndentGuide.background1': '#1c2a3a',
      'editorWhitespace.foreground': '#2c3c4f',
      'editorInlayHint.foreground': '#8aa4c0',
      'editorInlayHint.background': '#1b2a3a99',
      'editorInlayHint.parameterForeground': '#8fc7ff',
      'editorInlayHint.parameterBackground': '#1b2a3a99',
      'editorInlayHint.typeForeground': '#8fd8c2',
      'editorInlayHint.typeBackground': '#1b2a3a99',
    },
  });
}

/* ------------------------------------------------------------------ */
/* Application state                                                   */
/* ------------------------------------------------------------------ */

interface OpenDoc {
  relPath: string;
  model: monaco.editor.ITextModel;
  savedText: string;
  dirty: boolean;
  viewState: monaco.editor.ICodeEditorViewState | null;
}

interface ScopeNode {
  type: 'scope';
  name: string;
  fullName: string;
  kind: string;
  children: TreeNode[];
  expanded: boolean;
}

interface VarNode {
  type: 'var';
  name: string;
  fullName: string;
  kind: string;
  width: number;
  msb: number;
  lsb: number;
  signed: boolean;
  direction?: string;
}

type TreeNode = ScopeNode | VarNode;

let appInfo: AppInfo | null = null;
let project: ProjectData | null = null;
let projectModules: string[] = [];
let editor!: monaco.editor.IStandaloneCodeEditor;
let bpDecorations!: monaco.editor.IEditorDecorationsCollection;
let execDecorations!: monaco.editor.IEditorDecorationsCollection;
let waveView!: WaveformView;
let referenceVcd: { data: VcdData; name: string; path?: string } | null = null;
let referenceComparison: ReferenceComparison | null = null;
let referenceCompareAll = false;
let searchMatches: SearchMatch[] = [];
let recentProjects: string[] = [];
let navHistory = createNavHistory(120);
let recentOpenedFiles: string[] = [];
let cmdMode: 'command' | 'quick' = 'command';
let cmdItems: Array<{ id: string; title: string; detail: string; shortcut?: string; positions: number[]; run: () => void }> = [];
let cmdSelected = 0;
interface ModuleInstanceTarget {
  file: string;
  line: number;
  column: number;
  moduleName: string;
  signature: ModuleSignature | null;
  signals: string[];
}
let moduleInstanceTarget: ModuleInstanceTarget | null = null;
let fsmMachines: FsmMachine[] = [];
let fsmGlobalWarnings: string[] = [];
let fsmSelectedIndex = 0;
let fsmViewBox = { x: 0, y: 0, width: 1, height: 1 };
let fsmBaseViewBox = { x: 0, y: 0, width: 1, height: 1 };
let fsmOpenSeq = 0;
let depAnalysis: DependencyGraphAnalysis | null = null;
let depViewBox = { x: 0, y: 0, width: 1, height: 1 };
let depBaseViewBox = { x: 0, y: 0, width: 1, height: 1 };
let depOpenSeq = 0;
let depFocusModule: string | null = null;

const docs = new Map<string, OpenDoc>();
let activePath: string | null = null;
let diagnostics: Diagnostic[] = [];
interface BreakpointMeta {
  condition?: string;
  logMessage?: string;
}
let breakpoints = new Map<string, Map<number, BreakpointMeta>>();
let editingBreakpoint: { file: string; line: number } | null = null;
let watchpointList: WatchpointInput[] = [];
let editingWatchpoint: string | null = null;
const collapsedDirs = new Set<string>();
const collapsedModules = new Set<string>();
let sidebarMode: 'files' | 'modules' = 'files';
const INLAY_HINTS_STORAGE_KEY = 'ivstudio.inlayHints';
function loadInlayHintsEnabled(): boolean {
  try {
    return localStorage.getItem(INLAY_HINTS_STORAGE_KEY) !== 'off';
  } catch {
    return true;
  }
}
let inlayHintsEnabled = loadInlayHintsEnabled();
let inlayHintsChangeEmitter: monaco.Emitter<void> | null = null;

let simState: SimState = 'idle';
let simTopOverride: string | null = null;
let simTreeRoots: ScopeNode[] = [];
const varByName = new Map<string, VarNode>();
let treeLoaded = false;
let signalValues = new Map<string, string | null>();
let signalFilter = '';
let selectedVar: VarNode | null = null;
let watchNames: string[] = [];
let clockSignal = '';
let clockEdge: 'posedge' | 'negedge' | 'any' = 'posedge';
let currentStop: StopInfo | null = null;
let synthBusy = false;
let synthDiagnostics: Diagnostic[] = [];
let lintDiagnostics: Diagnostic[] = [];
let veribleNoticeShown = '';
let veribleFormatBusy = false;
let viewMode: 'code' | 'netlist' = 'code';
let netlistController: NetlistController | null = null;
let synthScriptDirty = false;

let stimTop = '';
let stimPorts: PortInfo[] = [];
let stimModel: Stimulus | null = null;
let stimSelected: string | null = null;
let stimLoadedTop = '';
let stimBusy = false;
let stimSaveTimer: ReturnType<typeof setTimeout> | undefined;
interface StimCheckSample {
  kind: 'final' | 'checkpoint';
  time?: number;
  ok: boolean;
  expectedBits: string;
  actualBits: string;
  maskBits: string;
  diffBits: string;
  error?: string;
}
interface StimCheckResult {
  ok: boolean;
  expectedBits: string;
  actualBits: string;
  maskBits: string;
  diffBits: string;
  error?: string;
  /** Failure checkpoint time in ns, when the first failure is a checkpoint. */
  time?: number;
  samples: StimCheckSample[];
}
interface StimAssertionResult {
  time: number;
  signal: string;
  op: '==' | '!=';
  ok: boolean;
  expected?: string;
  actual?: string;
  error?: string;
}
const stimCheckResults = new Map<string, StimCheckResult>();
const stimAssertionResults = new Map<string, StimAssertionResult>();
let stimCheckpointDraft: StimulusCheckpoint[] = [];
let stimCheckpointRadixDraft: Record<string, StimulusRadix> = {};
let stimAssertionDraft: StimulusAssertion[] = [];
let regressionResult: RegressionResult | null = null;
let regressionBusy = false;
let stimCheckRunning = false;
let stimCheckBuffer = '';
let stimInputError = '';
interface StimTimelineDrag {
  portName: string;
  eventIndex: number;
  startTime: number;
  startClientX: number;
  rectLeft: number;
  rectWidth: number;
  moved: boolean;
}
let stimTimelineDrag: StimTimelineDrag | null = null;
let stimSuppressTimelineClickUntil = 0;
let stimPendingFocus: string | null = null;
let checksOverviews: StimulusFileSummary[] = [];
let checksOverviewCategory: ChecksOverviewCategory = 'all';
let checksOverviewQuery = '';
let checksOverviewLoading = false;
let checksOverviewError = '';

let verilogIndex: ProjectIndex = buildProjectIndex([]);
let indexTexts = new Map<string, string>();
let indexBuildSeq = 0;
let indexTimer: ReturnType<typeof setTimeout> | undefined;
let indexWorker: Worker | null = null;
let indexWorkerDisabled = false;
let indexWorkerRequestSeq = 0;
const pendingIndexRequests = new Map<number, { resolve: (index: ProjectIndex) => void; fallback: () => ProjectIndex }>();
let lastSimTime: number | undefined;
let vcdGeneration = 0;
let vcdOffset = 0;
let refreshSeq = 0;
let checkSeq = 0;
let activePanel = 'wave';
let toastTimer: ReturnType<typeof setTimeout> | undefined;

/* ------------------------------------------------------------------ */
/* Toast, panels, status                                              */
/* ------------------------------------------------------------------ */

function showToast(message: string, kind: 'info' | 'success' | 'error' = 'info'): void {
  const toast = $('toast');
  toast.textContent = message;
  toast.className = `toast show ${kind === 'info' ? '' : kind}`;
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { toast.className = 'toast'; }, kind === 'error' ? 4200 : 2400);
}

function setActivePanel(panel: string): void {
  activePanel = panel;
  document.querySelectorAll<HTMLButtonElement>('.panel-tab').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.panel === panel);
  });
  for (const name of ['wave', 'stimulus', 'console', 'problems']) {
    const elPanel = $(`panel-${name}`);
    elPanel.hidden = name !== panel;
  }
  if (panel === 'stimulus') onStimulusPanelShown();
}

function appendConsole(text: string, kind: 'stdout' | 'stderr' | 'sys' = 'stdout'): void {
  if (!text) return;
  const consoleEl = $('console');
  const nearBottom = consoleEl.scrollHeight - consoleEl.scrollTop - consoleEl.clientHeight < 40;
  const span = el('span', kind === 'stdout' ? '' : kind, text);
  consoleEl.append(span);
  if (nearBottom || consoleEl.childElementCount === 1) consoleEl.scrollTop = consoleEl.scrollHeight;
}

function clearConsole(): void {
  $('console').textContent = '';
}

function renderToolchainInfo(): void {
  const info = $('status-toolchain');
  if (!appInfo) return;
  const tc = appInfo.toolchain;
  const veribleLine = tc.veribleFormat || tc.veribleLint
    ? `Verible: ${tc.veribleFormat || '未找到格式化工具'} / ${tc.veribleLint || '未找到样式检查工具'}`
    : 'Verible: 未找到（可配置 IVSTUDIO_VERIBLE_DIR，或使用包含 Verible 的离线发行包）';
  if (!tc.iverilog || tc.source === 'missing') {
    info.textContent = '工具链：未找到 Icarus Verilog（请先构建 vendor/iverilog）';
    info.className = 'status-item bad';
    info.title = `运行 npm run ivdbg:build 构建补丁版 Icarus Verilog\n${veribleLine}`;
  } else if (!tc.patched) {
    info.textContent = '工具链：系统 Icarus Verilog（未打调试补丁）';
    info.className = 'status-item bad';
    info.title = `iverilog: ${tc.iverilog}\nvvp: ${tc.vvp}\n可执行编译检查，但仿真需要带 -d 调试服务器的补丁版 vvp。\n${veribleLine}`;
  } else {
    info.textContent = tc.source === 'bundled' ? '工具链：随附补丁版 Icarus Verilog' : '工具链：系统 Icarus Verilog（含调试补丁）';
    info.className = 'status-item ok';
    info.title = `iverilog: ${tc.iverilog}\nvvp: ${tc.vvp}\n${veribleLine}`;
  }
  const converters = tc.waveformConverters;
  if (converters) {
    const missing = [converters.fst, converters.lxt, converters.vzt].filter(item => !item).length;
    info.title += missing
      ? `\n波形转换工具：部分缺失（fst2vcd=${converters.fst || '未找到'}，lxt2vcd=${converters.lxt || '未找到'}，vzt2vcd=${converters.vzt || '未找到'}）`
      : `\n波形转换工具：fst2vcd / lxt2vcd / vzt2vcd 就绪`;
  }
}

function updateCursorStatus(): void {
  const pos = editor?.getPosition();
  const status = $('status-cursor');
  if (!pos) { status.textContent = ''; return; }
  status.textContent = `行 ${pos.lineNumber}，列 ${pos.column}`;
}

/* ------------------------------------------------------------------ */
/* File tree                                                           */
/* ------------------------------------------------------------------ */

let treeMenu: HTMLDivElement | undefined;
let renamingEntry: { relPath: string; type: 'file' | 'dir' } | null = null;
let dragTreeEntry: { relPath: string; type: 'file' | 'dir'; name: string } | null = null;

function closeTreeMenu(): void {
  treeMenu?.remove();
  treeMenu = undefined;
}

function showTreeMenu(clientX: number, clientY: number, items: { label: string; action: () => void }[], separatorBefore = -1): void {
  closeTreeMenu();
  const menu = el('div', 'tree-context-menu');
  items.forEach((item, index) => {
    if (index === separatorBefore) menu.append(el('div', 'tree-context-sep'));
    const btn = el('button', 'tree-context-item', item.label) as HTMLButtonElement;
    btn.type = 'button';
    btn.onclick = (event) => {
      event.stopPropagation();
      closeTreeMenu();
      item.action();
    };
    menu.append(btn);
  });
  document.body.append(menu);
  treeMenu = menu;
  const rect = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(clientX, window.innerWidth - rect.width - 4))}px`;
  menu.style.top = `${Math.max(4, Math.min(clientY, window.innerHeight - rect.height - 4))}px`;
  const close = () => {
    closeTreeMenu();
    document.removeEventListener('pointerdown', close, true);
  };
  setTimeout(() => {
    if (treeMenu === menu) document.addEventListener('pointerdown', close, true);
  }, 0);
}

function renderModuleTree(): void {
  const container = $('module-tree');
  container.replaceChildren();
  if (!project) {
    container.append(el('div', 'mod-hint', '尚未打开项目。打开项目后将自动识别模块层级与 testbench。'));
    return;
  }
  const modules = verilogIndex.modules;
  if (!modules.size) {
    container.append(el('div', 'mod-hint', project.modules.length ? '正在解析模块层级…' : '项目中尚未发现 module。'));
    return;
  }
  const hierarchy = buildModuleHierarchy(modules.values(), [project.config.top, project.config.synthesis.top]);
  const { topName, designRoots: rootModules, tbRoots, tbCount } = hierarchy;

  const renderNodes = (nodes: ModuleTreeNode[], parent: HTMLElement, depth: number, kind: 'design' | 'tb'): void => {
    for (const node of nodes) {
      const hasChildren = node.children.length > 0;
      const collapsed = collapsedModules.has(node.key);
      const row = el('div', 'mod-row' + (!node.known ? ' external' : '') + (node.cycle ? ' cycle' : ''));
      row.style.paddingLeft = `${6 + depth * 12}px`;
      const caret = el('span', 'mod-caret', hasChildren ? (collapsed ? '▸' : '▾') : ' ');
      if (hasChildren) {
        caret.title = collapsed ? '展开' : '折叠';
        caret.onclick = (event) => {
          event.stopPropagation();
          if (collapsed) collapsedModules.delete(node.key);
          else collapsedModules.add(node.key);
          renderModuleTree();
        };
      }
      row.append(caret);
      if (node.instanceName) row.append(el('span', 'mod-inst', `${node.instanceName}:`));
      const suffix = !node.known ? '（未找到）' : node.cycle ? ' ↺' : '';
      row.append(el('span', 'mod-name', node.moduleName + suffix));
      if (kind === 'design' && depth === 0 && node.moduleName === topName) {
        row.append(el('span', 'mod-badge top', '顶层'));
      }
      if (kind === 'tb' && depth === 0) row.append(el('span', 'mod-badge tb', 'TB'));
      row.title = node.known
        ? `${node.moduleName}${node.instanceName ? ` · 实例 ${node.instanceName}` : ''}\n${node.file ?? ''}:${node.line ?? ''}`
        : `${node.moduleName}（项目索引中未找到定义）`;
      row.onclick = () => {
        if (!node.known || !node.file) return;
        if (viewMode === 'netlist') setView('code');
        void openFile(node.file, { line: node.line && node.line > 0 ? node.line : 1 });
      };
      row.addEventListener('contextmenu', event => {
        event.preventDefault();
        event.stopPropagation();
        showTreeMenu(event.clientX, event.clientY, [
          { label: '查看模块依赖图', action: () => { void openDependencyDialog({ module: node.moduleName }); } },
          { label: '刷新模块树', action: () => { void refreshProjectIndex(); } },
        ]);
      });
      parent.append(row);
      if (hasChildren && !collapsed) renderNodes(node.children, parent, depth + 1, kind);
    }
  };

  const designTitle = el('div', 'mod-section-title');
  designTitle.append(el('span', '', '设计模块'));
  designTitle.append(el('span', 'mod-top-hint', topName ? `顶层：${topName}` : '未识别到顶层'));
  container.append(designTitle);
  if (rootModules.length) {
    renderNodes(rootModules, container, 0, 'design');
  } else {
    container.append(el('div', 'mod-hint', '未识别到设计模块。'));
  }
  container.append(el('div', 'mod-divider'));
  const tbTitle = el('div', 'mod-section-title');
  tbTitle.append(el('span', '', '测试平台 (TB)'));
  tbTitle.append(el('span', 'mod-top-hint', tbCount ? `${tbCount} 个` : ''));
  container.append(tbTitle);
  if (tbRoots.length) {
    renderNodes(tbRoots, container, 0, 'tb');
  } else {
    container.append(el('div', 'mod-hint', '未识别到 testbench 模块（通常命名为 tb、tb_* 或 *_tb）。'));
  }
}

function setSidebarMode(mode: 'files' | 'modules'): void {
  sidebarMode = mode;
  try { localStorage.setItem('ivstudio.sidebarMode', mode); } catch { /* ignore */ }
  $button('btn-tree-files').classList.toggle('active', mode === 'files');
  $button('btn-tree-modules').classList.toggle('active', mode === 'modules');
  $('file-tree').hidden = mode !== 'files';
  $('module-tree').hidden = mode !== 'modules';
  $button('btn-new-file').hidden = mode !== 'files';
  if (mode === 'modules') renderModuleTree();
  else renderFileTree();
}

function bindSidebarTree(): void {
  $button('btn-tree-files').onclick = () => setSidebarMode('files');
  $button('btn-tree-modules').onclick = () => setSidebarMode('modules');
  let saved: string | null = null;
  try { saved = localStorage.getItem('ivstudio.sidebarMode'); } catch { /* ignore */ }
  setSidebarMode(saved === 'modules' ? 'modules' : 'files');
}

function pathIsUnder(relPath: string, prefix: string): boolean {
  return relPath === prefix || relPath.startsWith(`${prefix}/`);
}

function mapPathPrefix(relPath: string, oldPrefix: string, newPrefix: string): string {
  if (relPath === oldPrefix) return newPrefix;
  if (relPath.startsWith(`${oldPrefix}/`)) return newPrefix + relPath.slice(oldPrefix.length);
  return relPath;
}

function sourceParentDir(relPath: string): string {
  return relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
}

function clearDropTargets(): void {
  document.querySelectorAll('.drop-target').forEach(node => node.classList.remove('drop-target'));
}

function canDropOnDir(
  targetDir: string,
  source: { relPath: string; type: 'file' | 'dir' } | null = dragTreeEntry,
): boolean {
  if (!project || !source) return false;
  if (source.type === 'dir' && (targetDir === source.relPath || targetDir.startsWith(`${source.relPath}/`))) return false;
  return sourceParentDir(source.relPath) !== targetDir;
}

function bindDropTarget(element: HTMLElement, targetDir: string, rootBackground = false): void {
  element.addEventListener('dragover', event => {
    if (rootBackground && event.target !== element) return;
    if (!canDropOnDir(targetDir)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    if (!element.classList.contains('drop-target')) {
      clearDropTargets();
      element.classList.add('drop-target');
    }
  });
  element.addEventListener('dragleave', event => {
    const related = event.relatedTarget as Node | null;
    if (!related || !element.contains(related)) element.classList.remove('drop-target');
  });
  element.addEventListener('drop', event => {
    if (rootBackground && event.target !== element) return;
    const source = dragTreeEntry;
    if (!canDropOnDir(targetDir, source)) return;
    event.preventDefault();
    event.stopPropagation();
    const entry = source!;
    dragTreeEntry = null;
    clearDropTargets();
    void moveTreeEntry(entry.relPath, entry.type, targetDir);
  });
}

function makeTreeRowDraggable(
  row: HTMLElement,
  entry: { relPath: string; type: 'file' | 'dir'; name: string },
): void {
  row.draggable = true;
  row.addEventListener('dragstart', event => {
    if (!project) { event.preventDefault(); return; }
    dragTreeEntry = entry;
    if (event.dataTransfer) {
      event.dataTransfer.effectAllowed = 'move';
      event.dataTransfer.setData('text/plain', entry.relPath);
    }
    row.classList.add('dragging');
  });
  row.addEventListener('dragend', () => {
    dragTreeEntry = null;
    row.classList.remove('dragging');
    clearDropTargets();
  });
}

function renderFileTree(): void {
  closeTreeMenu();
  const treeEl = $('file-tree');
  treeEl.innerHTML = '';
  $('btn-new-file').toggleAttribute('disabled', !project);
  $('btn-refresh').toggleAttribute('disabled', !project);
  $('btn-recovery').toggleAttribute('disabled', !project);
  $('project-root-label').textContent = project ? project.root : '';
  $('project-root-label').title = project ? project.root : '';
  if (!project) {
    treeEl.append(el('div', 'panel-hint', '尚未打开项目。点击「打开项目」选择一个目录。'));
    return;
  }
  if (!project.files.length) {
    treeEl.append(el('div', 'panel-hint', '项目中没有找到 .v / .vh 文件。点击右上角 ＋ 新建文件，或把文件/目录拖到项目根目录移动。'));
  }

  const build = (nodes: FileNode[], parent: HTMLElement, depth: number) => {
    for (const node of nodes) {
      if (node.type === 'dir') {
        const collapsed = collapsedDirs.has(node.relPath);
        const row = el('div', 'tree-row dir');
        row.style.paddingLeft = `${6 + depth * 12}px`;
        const caret = el('span', 'caret', collapsed ? '▸' : '▾');
        const name = el('span', 'file-name', node.name);
        name.title = node.relPath;
        row.append(caret, name);
        makeTreeRowDraggable(row, { relPath: node.relPath, type: 'dir', name: node.name });
        bindDropTarget(row, node.relPath);
        row.onclick = () => {
          if (collapsedDirs.has(node.relPath)) collapsedDirs.delete(node.relPath);
          else collapsedDirs.add(node.relPath);
          renderFileTree();
        };
        row.addEventListener('contextmenu', event => {
          event.preventDefault();
          event.stopPropagation();
          showTreeMenu(event.clientX, event.clientY, [
            { label: '在此新建 Verilog 文件…', action: () => openNewFileDialog(node.relPath) },
            { label: '查看模块依赖图', action: () => { void openDependencyDialog(); } },
            { label: '重命名目录…', action: () => openRenameDialog(node.relPath, 'dir') },
            { label: '删除目录', action: () => { void deleteTreeEntry(node.relPath, 'dir'); } },
            { label: '刷新文件树', action: () => { void refreshProject(); } },
          ], 4);
        });
        parent.append(row);
        if (!collapsed && node.children) build(node.children, parent, depth + 1);
      } else {
        const doc = docs.get(node.relPath);
        const row = el('div', 'tree-row file' + (activePath === node.relPath ? ' active' : ''));
        row.style.paddingLeft = `${6 + depth * 12 + 14}px`;
        const isHeader = node.name.toLowerCase().endsWith('.vh');
        const badge = el('span', 'file-badge' + (isHeader ? ' hdr' : ''), isHeader ? 'VH' : 'V');
        const name = el('span', 'file-name', node.name);
        name.title = node.relPath;
        row.append(badge, name);
        if (doc?.dirty) row.append(el('span', 'dirty-mark'));
        makeTreeRowDraggable(row, { relPath: node.relPath, type: 'file', name: node.name });
        row.onclick = () => { void openFile(node.relPath); };
        row.addEventListener('contextmenu', event => {
          event.preventDefault();
          event.stopPropagation();
          const parentDir = sourceParentDir(node.relPath);
          showTreeMenu(event.clientX, event.clientY, [
            { label: '在同目录新建 Verilog 文件…', action: () => openNewFileDialog(parentDir) },
            { label: '查看状态机（FSM）', action: () => { void openFsmDialog({ file: node.relPath }); } },
            { label: '查看模块依赖图', action: () => { void openDependencyDialog({ file: node.relPath }); } },
            { label: '重命名…', action: () => openRenameDialog(node.relPath, 'file') },
            { label: '删除文件', action: () => { void deleteTreeEntry(node.relPath, 'file'); } },
            { label: '刷新文件树', action: () => { void refreshProject(); } },
          ], 4);
        });
        parent.append(row);
      }
    }
  };
  build(project.files, treeEl, 0);
}

function renderProject(): void {
  const nameEl = $('project-name');
  nameEl.textContent = project ? project.name : '未打开项目';
  nameEl.classList.toggle('has-project', !!project);
  nameEl.title = project ? project.root : '';
  $('status-project').textContent = project ? project.root : '';
  $('status-project').title = project ? project.root : '';
  const topSelect = $select('top-select');
  topSelect.innerHTML = '';
  if (project) {
    if (!project.modules.length) {
      const opt = el('option', '', '（无模块）');
      opt.value = '';
      topSelect.append(opt);
    } else {
      const empty = el('option', '', '（未选择）');
      empty.value = '';
      topSelect.append(empty);
      for (const moduleName of project.modules) {
        const opt = el('option', '', moduleName);
        opt.value = moduleName;
        topSelect.append(opt);
      }
      if (project.config.top && !project.modules.includes(project.config.top)) {
        const opt = el('option', '', `${project.config.top}（未在项目文件中找到）`);
        opt.value = project.config.top;
        topSelect.append(opt);
      }
      topSelect.value = project.config.top;
    }
  }
  renderFileTree();
  syncStimTopOptions();
  updateControls();
}

function toggleDir(): void { /* handled in renderFileTree */ }

/* ------------------------------------------------------------------ */
/* Editor, tabs, diagnostics                                           */
/* ------------------------------------------------------------------ */

const autosaveTimers = new Map<string, number>();

function autosaveKey(root: string): string {
  return `ivstudio.autosave.${root}`;
}

function readAutosaveStore(root: string): AutosaveStore {
  try {
    return normalizeAutosaveStore(JSON.parse(localStorage.getItem(autosaveKey(root)) ?? 'null'));
  } catch {
    return createAutosaveStore();
  }
}

function writeAutosaveStore(root: string, store: AutosaveStore): void {
  try {
    const normalized = normalizeAutosaveStore(store);
    if (!Object.keys(normalized.files).length) localStorage.removeItem(autosaveKey(root));
    else localStorage.setItem(autosaveKey(root), serializeAutosaveStore(normalized));
  } catch { /* localStorage quota or disabled: autosave is best effort */ }
}

function scheduleAutosave(relPath: string, text: string): void {
  if (!project) return;
  const root = project.root;
  const existing = autosaveTimers.get(relPath);
  if (existing !== undefined) window.clearTimeout(existing);
  const timer = window.setTimeout(() => {
    autosaveTimers.delete(relPath);
    if (!project || project.root !== root) return;
    const store = readAutosaveStore(root);
    const next = withAutosaveRecord(store, relPath, text, Date.now());
    writeAutosaveStore(root, next);
  }, 500);
  autosaveTimers.set(relPath, timer);
}

function clearAutosave(relPath: string): void {
  const existing = autosaveTimers.get(relPath);
  if (existing !== undefined) {
    window.clearTimeout(existing);
    autosaveTimers.delete(relPath);
  }
  if (!project) return;
  const root = project.root;
  const store = readAutosaveStore(root);
  if (relPath in store.files) writeAutosaveStore(root, withoutAutosaveRecord(store, relPath));
}

function flushAutosaveTimers(): void {
  if (!project || !autosaveTimers.size) {
    autosaveTimers.clear();
    return;
  }
  const root = project.root;
  let store = readAutosaveStore(root);
  let changed = false;
  for (const [rel, timer] of autosaveTimers) {
    window.clearTimeout(timer);
    const doc = docs.get(rel);
    if (!doc || !doc.dirty) continue;
    store = withAutosaveRecord(store, rel, doc.model.getValue(), Date.now());
    changed = true;
  }
  if (changed) writeAutosaveStore(root, store);
  autosaveTimers.clear();
}

function remapAutosavePaths(oldPrefix: string, newPrefix: string, isDir: boolean): void {
  if (!project) return;
  const root = project.root;
  const affected = (rel: string) => isDir ? pathIsUnder(rel, oldPrefix) : rel === oldPrefix;
  for (const [rel, timer] of [...autosaveTimers]) {
    if (!affected(rel)) continue;
    window.clearTimeout(timer);
    autosaveTimers.delete(rel);
    const newRel = mapPathPrefix(rel, oldPrefix, newPrefix);
    const doc = docs.get(newRel);
    if (doc?.dirty) scheduleAutosave(newRel, doc.model.getValue());
  }
  const store = readAutosaveStore(root);
  const remapped = remapAutosaveStore(store, rel => affected(rel) ? mapPathPrefix(rel, oldPrefix, newPrefix) : rel);
  writeAutosaveStore(root, remapped);
}

function removeAutosavePaths(targetRel: string, isDir: boolean): void {
  if (!project) return;
  const root = project.root;
  const affected = (rel: string) => isDir ? pathIsUnder(rel, targetRel) : rel === targetRel;
  for (const [rel, timer] of [...autosaveTimers]) {
    if (!affected(rel)) continue;
    window.clearTimeout(timer);
    autosaveTimers.delete(rel);
  }
  const store = readAutosaveStore(root);
  const remapped = remapAutosaveStore(store, rel => affected(rel) ? null : rel);
  writeAutosaveStore(root, remapped);
}

async function restoreAutosave(root: string): Promise<void> {
  if (!project || project.root !== root) return;
  const store = readAutosaveStore(root);
  const entries = Object.entries(store.files);
  if (!entries.length) return;
  let restored = 0;
  let changed = false;
  for (const [rel, record] of entries) {
    const text = record.text;
    if (!project || project.root !== root) return;
    if (!project.verilogFiles.includes(rel) || text.length > 4_000_000) {
      delete store.files[rel];
      changed = true;
      continue;
    }
    if (!await ensureDocLoaded(rel)) {
      delete store.files[rel];
      changed = true;
      continue;
    }
    const doc = docs.get(rel);
    if (!doc) continue;
    if (doc.model.getValue() === text) {
      delete store.files[rel];
      changed = true;
      continue;
    }
    doc.model.setValue(text);
    if (doc.dirty) restored += 1;
  }
  writeAutosaveStore(root, store);
  if (restored > 0) showToast(`已恢复 ${restored} 个自动保存的未保存文件`, 'info');
}

function formatAutosaveTime(savedAt: number): string {
  if (!savedAt) return '旧版记录（无保存时间）';
  const date = new Date(savedAt);
  if (Number.isNaN(date.getTime())) return '未知时间';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
    + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function autosavePreview(text: string): string {
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  let excerpt = lines.slice(0, 10).join('\n');
  let truncated = lines.length > 10;
  if (excerpt.length > 480) {
    excerpt = excerpt.slice(0, 480);
    truncated = true;
  }
  return excerpt + (truncated ? '\n…' : '');
}

function renderRecoveryDialog(): void {
  const list = $('recovery-list');
  const summary = $('recovery-summary');
  const clearAll = $button('recovery-clear-all');
  list.replaceChildren();
  if (!project) {
    summary.textContent = '尚未打开项目。打开项目后可查看该项目的自动保存恢复数据。';
    clearAll.disabled = true;
    list.append(el('div', 'panel-hint', '尚未打开项目。'));
    return;
  }
  const entries = autosaveEntries(readAutosaveStore(project.root));
  summary.textContent = entries.length
    ? `项目「${project.name}」有 ${entries.length} 个自动保存的未保存文件，按保存时间从新到旧排列。`
    : `项目「${project.name}」暂无自动保存的恢复数据。`;
  clearAll.disabled = entries.length === 0;
  if (!entries.length) {
    list.append(el('div', 'panel-hint', '当前没有可恢复的数据。编辑文件后未保存内容会自动记录在这里。'));
    return;
  }
  for (const entry of entries) {
    const exists = project.verilogFiles.includes(entry.path);
    const row = el('div', 'recovery-row');
    const head = el('div', 'recovery-head');
    const pathEl = el('span', 'recovery-path', entry.path);
    pathEl.title = entry.path;
    const timeEl = el('span', 'recovery-time', formatAutosaveTime(entry.savedAt));
    head.append(pathEl, timeEl);
    if (!exists) head.append(el('span', 'recovery-stale', '文件已不在项目中'));
    const preview = el('pre', 'recovery-preview', autosavePreview(entry.text));
    preview.title = '自动保存内容预览（前 10 行）';
    const actions = el('div', 'recovery-actions');
    const restore = el('button', 'btn small primary', '恢复') as HTMLButtonElement;
    restore.type = 'button';
    restore.disabled = !exists;
    restore.title = exists ? `将 ${entry.path} 的自动保存内容载入编辑器` : '磁盘上已找不到该文件';
    restore.setAttribute('aria-label', `恢复 ${entry.path}`);
    restore.onclick = () => { void restoreAutosaveEntry(entry.path); };
    const discard = el('button', 'btn small ghost', '丢弃') as HTMLButtonElement;
    discard.type = 'button';
    discard.title = `丢弃 ${entry.path} 的恢复数据`;
    discard.setAttribute('aria-label', `丢弃 ${entry.path}`);
    discard.onclick = () => discardAutosaveEntry(entry.path);
    actions.append(restore, discard);
    row.append(head, preview, actions);
    list.append(row);
  }
}

function openRecoveryDialog(): void {
  if (!project) {
    showToast('请先打开项目', 'error');
    return;
  }
  renderRecoveryDialog();
  const dialog = $dialog('recovery-dialog');
  if (!dialog.open) dialog.showModal();
}

async function restoreAutosaveEntry(relPath: string): Promise<void> {
  if (!project) return;
  const root = project.root;
  const store = readAutosaveStore(root);
  const record = store.files[relPath];
  if (!record) {
    showToast('恢复数据已不存在', 'error');
    renderRecoveryDialog();
    return;
  }
  if (!project.verilogFiles.includes(relPath)) {
    showToast(`文件已不在项目中：${relPath}`, 'error');
    renderRecoveryDialog();
    return;
  }
  const existing = docs.get(relPath);
  if (existing && existing.model.getValue() !== record.text) {
    if (!window.confirm(`文件 ${relPath} 已在编辑器中打开，恢复将覆盖当前编辑内容，确定继续吗？`)) return;
  }
  if (!existing && !await ensureDocLoaded(relPath)) {
    showToast(`无法打开文件：${relPath}`, 'error');
    return;
  }
  const doc = docs.get(relPath);
  if (!doc) return;
  if (doc.model.getValue() !== record.text) doc.model.setValue(record.text);
  writeAutosaveStore(root, withAutosaveRecord(readAutosaveStore(root), relPath, record.text, Date.now()));
  await openFile(relPath);
  renderRecoveryDialog();
  showToast(`已恢复 ${relPath} 的自动保存内容`, 'success');
}

function discardAutosaveEntry(relPath: string): void {
  if (!project) return;
  clearAutosave(relPath);
  renderRecoveryDialog();
  showToast(`已丢弃 ${relPath} 的恢复数据`, 'success');
}

function clearAllAutosave(): void {
  if (!project) return;
  const root = project.root;
  const store = readAutosaveStore(root);
  const count = Object.keys(store.files).length;
  if (!count) {
    renderRecoveryDialog();
    return;
  }
  if (!window.confirm(`确定丢弃全部 ${count} 个文件的自动保存恢复数据吗？此操作不可撤销。`)) return;
  for (const timer of autosaveTimers.values()) window.clearTimeout(timer);
  autosaveTimers.clear();
  writeAutosaveStore(root, createAutosaveStore());
  renderRecoveryDialog();
  showToast(`已清空 ${count} 条恢复数据`, 'success');
}

function renderTabs(): void {
  const tabsEl = $('tabs');
  tabsEl.innerHTML = '';
  for (const doc of docs.values()) {
    const tab = el('div', 'tab' + (activePath === doc.relPath ? ' active' : ''));
    tab.setAttribute('role', 'tab');
    tab.title = doc.relPath;
    const name = el('span', 'tab-name', basename(doc.relPath));
    tab.append(name);
    if (doc.dirty) tab.append(el('span', 'tab-dirty'));
    const close = el('button', 'tab-close', '×');
    close.type = 'button';
    close.title = '关闭文件';
    close.setAttribute('aria-label', `关闭 ${doc.relPath}`);
    close.onclick = (event) => { event.stopPropagation(); void closeFile(doc.relPath); };
    tab.append(close);
    tab.onclick = () => { void openFile(doc.relPath); };
    tabsEl.append(tab);
  }
  updateControls();
}

function allDiagnostics(): Diagnostic[] {
  return [...diagnostics, ...lintDiagnostics, ...synthDiagnostics];
}

function applyDiagnostics(): void {
  const all = allDiagnostics();
  const byFile = new Map<string, Diagnostic[]>();
  for (const d of all) {
    if (!d.file) continue;
    const list = byFile.get(d.file) ?? [];
    list.push(d);
    byFile.set(d.file, list);
  }
  for (const doc of docs.values()) {
    const list = byFile.get(doc.relPath) ?? [];
    const markers: monaco.editor.IMarkerData[] = list.map(d => {
      const line = clamp(d.line || 1, 1, doc.model.getLineCount());
      const endColumn = Math.max(1, doc.model.getLineMaxColumn(line));
      return {
        startLineNumber: line, startColumn: 1, endLineNumber: line, endColumn,
        severity: d.severity === 'error' ? monaco.MarkerSeverity.Error
          : d.severity === 'warning' ? monaco.MarkerSeverity.Warning : monaco.MarkerSeverity.Info,
        message: d.message,
        source: d.source ?? 'iverilog',
      };
    });
    monaco.editor.setModelMarkers(doc.model, 'iverilog', markers);
  }
  renderProblems();
}

function renderProblems(): void {
  const listEl = $('problem-list');
  listEl.innerHTML = '';
  const all = allDiagnostics();
  const errors = all.filter(d => d.severity === 'error').length;
  const warnings = all.filter(d => d.severity === 'warning').length;
  const badge = $('problem-count');
  badge.textContent = String(all.length);
  badge.className = 'badge' + (errors ? ' has-errors' : warnings ? ' has-warnings' : '');
  if (!all.length) {
    listEl.append(el('div', 'problems-empty', '暂无问题。保存文件或点击「编译检查」运行 Icarus Verilog 检查。'));
    return;
  }
  for (const d of all) {
    const row = el('div', `problem-row ${d.severity}`);
    const sev = el('span', 'sev', d.severity === 'error' ? '错' : d.severity === 'warning' ? '警' : '注');
    const loc = el('span', 'loc', d.line > 0 ? `${d.file || '（全局）'}:${d.line}` : (d.file || '（全局）'));
    loc.title = loc.textContent ?? '';
    const msg = el('span', 'msg', d.message);
    row.append(sev, loc, msg);
    if (d.source) row.append(el('span', 'src-tag', d.source));
    if (d.file) {
      row.title = '点击跳转到对应位置';
      row.onclick = () => { setView('code'); void openFile(d.file, { line: d.line || 1 }); };
    } else {
      row.classList.add('no-file');
    }
    listEl.append(row);
  }
}

async function runCheck(notify = false): Promise<void> {
  if (!project) return;
  const seq = ++checkSeq;
  const buffers = collectBuffers();
  let res;
  let lint;
  let verible;
  try {
    [res, lint, verible] = await Promise.all([
      api.check(buffers),
      api.runLint(buffers).catch(error => ({ ok: false, diagnostics: [], log: '', error: errorText(error) })),
      api.runVeribleLint(buffers).catch(error => ({ ok: false, diagnostics: [], log: '', error: errorText(error) })),
    ]);
  } catch (error) {
    if (notify) showToast(`编译检查失败：${errorText(error)}`, 'error');
    return;
  }
  if (seq !== checkSeq) return;
  diagnostics = res.diagnostics;
  lintDiagnostics = [...(lint.diagnostics ?? []), ...(verible?.diagnostics ?? [])];
  if (verible?.error) {
    const message = verible.error;
    if (veribleNoticeShown !== message) {
      veribleNoticeShown = message;
      appendConsole(`[Verible] ${message}\n`, 'sys');
    }
    if (notify) showToast(message, /未找到 Verible/.test(message) ? 'info' : 'error');
  }
  if (lint.error && notify) showToast(lint.error, 'error');
  applyDiagnostics();
  if (!res.ok && !res.diagnostics.length && res.log) {
    appendConsole(`── 编译检查失败 ──\n${res.log}\n`, 'stderr');
    if (notify) showToast('编译检查失败：没有可解析的诊断信息，详情见控制台', 'error');
    setActivePanel('console');
  } else if (notify) {
    const all = allDiagnostics();
    const errors = all.filter(d => d.severity === 'error').length;
    const warnings = all.filter(d => d.severity === 'warning').length;
    if (errors) showToast(`检查发现 ${errors} 个错误，${warnings} 个警告`, 'error');
    else if (warnings) showToast(`检查完成：${warnings} 条警告`, 'info');
    else showToast('编译检查通过', 'success');
  }
}

async function formatActiveWithVerible(selectionOnly: boolean): Promise<void> {
  if (!activePath) {
    showToast('请先打开一个 Verilog 文件', 'info');
    return;
  }
  const doc = docs.get(activePath);
  if (!doc || !editor || editor.getModel() !== doc.model) {
    showToast('请先打开一个 Verilog 文件', 'info');
    return;
  }
  if (veribleFormatBusy) return;
  const savedSel = editor.getSelection();
  const savedPos = editor.getPosition();
  let lineRange: { start: number; end: number } | undefined;
  if (selectionOnly) {
    if (!savedSel || savedSel.isEmpty()) {
      showToast('请先选择要格式化的代码', 'info');
      return;
    }
    const start = savedSel.startLineNumber;
    let end = savedSel.endLineNumber;
    if (savedSel.endColumn === 1 && end > start) end -= 1;
    lineRange = { start, end: Math.max(start, end) };
  }
  const before = doc.model.getValue();
  if (!before.trim()) {
    showToast('当前文件为空，无需格式化', 'info');
    return;
  }
  veribleFormatBusy = true;
  try {
    const result = await api.formatVerible({
      text: before,
      file: doc.relPath,
      ...(lineRange ? { lineRange } : {}),
    });
    if (!result.ok || typeof result.text !== 'string') {
      showToast(result.error || 'Verible 格式化失败', 'error');
      return;
    }
    if (editor.getModel() !== doc.model) return;
    if (doc.model.getValue() !== before) {
      showToast('文件在格式化期间已修改，未应用格式化结果', 'error');
      return;
    }
    const formatted = result.text;
    if (formatted === before) {
      showToast('文件已符合 Verible 格式，无需更改', 'info');
      return;
    }
    editor.pushUndoStop();
    editor.executeEdits('verible-format', [{
      range: doc.model.getFullModelRange(),
      text: formatted,
      forceMoveMarkers: true,
    }]);
    editor.pushUndoStop();
    const clampPosition = (line: number, column: number) => {
      const lineNumber = clamp(line, 1, doc.model.getLineCount());
      return { lineNumber, column: clamp(column, 1, doc.model.getLineMaxColumn(lineNumber)) };
    };
    if (savedSel) {
      const start = clampPosition(savedSel.selectionStartLineNumber, savedSel.selectionStartColumn);
      const end = clampPosition(savedSel.endLineNumber, savedSel.endColumn);
      editor.setSelection(new monaco.Selection(start.lineNumber, start.column, end.lineNumber, end.column));
    } else if (savedPos) {
      const pos = clampPosition(savedPos.lineNumber, savedPos.column);
      editor.setPosition(pos);
    }
    editor.focus();
    showToast(selectionOnly ? '已使用 Verible 格式化选区' : '已使用 Verible 格式化当前文件', 'success');
  } catch (error) {
    showToast(`Verible 格式化失败：${errorText(error)}`, 'error');
  } finally {
    veribleFormatBusy = false;
  }
}

function collectBuffers(): BufferInput[] {
  return [...docs.values()].map(doc => ({ path: doc.relPath, text: doc.model.getValue() }));
}

function allBreakpoints(): BreakpointInput[] {
  const list: BreakpointInput[] = [];
  for (const [file, lines] of breakpoints) {
    for (const [line, meta] of lines) {
      list.push({
        file, line,
        ...(meta.condition ? { condition: meta.condition } : {}),
        ...(meta.logMessage ? { logMessage: meta.logMessage } : {}),
      });
    }
  }
  return list;
}

function refreshBpDecorations(): void {
  if (!bpDecorations) return;
  if (!activePath) { bpDecorations.clear(); return; }
  const lines = breakpoints.get(activePath);
  if (!lines || !lines.size) { bpDecorations.clear(); return; }
  const decorations: monaco.editor.IModelDeltaDecoration[] = [];
  for (const [line, meta] of lines) {
    const detail: string[] = [];
    if (meta.condition) detail.push(`条件：${meta.condition}`);
    if (meta.logMessage) detail.push(`日志：${meta.logMessage}`);
    decorations.push({
      range: new monaco.Range(line, 1, line, 1),
      options: {
        glyphMarginClassName: 'bp-glyph',
        hoverMessage: detail.length ? { value: `断点\n\n${detail.join('\n\n')}` } : undefined,
        stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
      },
    });
  }
  bpDecorations.set(decorations);
}

function renderBreakpointList(): void {
  const section = $('bp-section');
  const entries: { file: string; line: number; meta: BreakpointMeta }[] = [];
  for (const [file, lines] of breakpoints) {
    for (const [line, meta] of lines) entries.push({ file, line, meta });
  }
  entries.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line);
  section.replaceChildren();
  if (!entries.length) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  section.append(el('div', 'watch-title', `断点 (${entries.length})`));
  for (const { file, line, meta } of entries) {
    const row = el('div', 'bp-row');
    const label = el('span', 'bp-file', `${basename(file)}:${line}`);
    label.title = `${file}:${line}`;
    label.onclick = () => { void openFile(file, { line }); };
    row.append(label);
    if (meta.condition) {
      const badge = el('span', 'bp-badge cond', '条件');
      badge.title = meta.condition;
      row.append(badge);
    }
    if (meta.logMessage) {
      const badge = el('span', 'bp-badge log', '日志');
      badge.title = meta.logMessage;
      row.append(badge);
    }
    const edit = el('button', 'bp-icon', '✎') as HTMLButtonElement;
    edit.type = 'button';
    edit.title = '编辑断点条件/日志';
    edit.setAttribute('aria-label', `编辑断点 ${file}:${line}`);
    edit.onclick = (event) => { event.stopPropagation(); openBreakpointDialog(file, line); };
    const remove = el('button', 'bp-icon', '×') as HTMLButtonElement;
    remove.type = 'button';
    remove.title = '删除断点';
    remove.setAttribute('aria-label', `删除断点 ${file}:${line}`);
    remove.onclick = (event) => { event.stopPropagation(); removeBreakpoint(file, line); };
    row.append(edit, remove);
    section.append(row);
  }
}

let debugSaveTimer: number | undefined;

function scheduleDebugPersist(): void {
  if (!project) return;
  if (debugSaveTimer !== undefined) window.clearTimeout(debugSaveTimer);
  const root = project.root;
  debugSaveTimer = window.setTimeout(() => {
    debugSaveTimer = undefined;
    if (!project || project.root !== root) return;
    void api.saveConfig({
      ...project.config,
      debug: {
        breakpoints: allBreakpoints(),
        watches: [...watchNames],
        watchpoints: watchpointList.map(wp => ({ name: wp.name, ...(wp.condition ? { condition: wp.condition } : {}) })),
      },
    }).catch(() => undefined);
  }, 180);
}

function persistBreakpoints(): void {
  refreshBpDecorations();
  renderBreakpointList();
  void api.setBreakpoints(allBreakpoints()).catch(() => undefined);
  scheduleDebugPersist();
}

function openBreakpointDialog(file: string, line: number): void {
  editingBreakpoint = { file, line };
  const meta = breakpoints.get(file)?.get(line) ?? {};
  $('bp-location').textContent = `${file}:${line}`;
  $input('bp-condition').value = meta.condition ?? '';
  $input('bp-log').value = meta.logMessage ?? '';
  $('bp-error').textContent = '';
  $dialog('bp-dialog').showModal();
  $input('bp-condition').focus();
}

function removeBreakpoint(file: string, line: number): void {
  const lines = breakpoints.get(file);
  if (lines) {
    lines.delete(line);
    if (!lines.size) breakpoints.delete(file);
  }
  if (editingBreakpoint?.file === file && editingBreakpoint.line === line && $dialog('bp-dialog').open) {
    $dialog('bp-dialog').close();
  }
  editingBreakpoint = null;
  persistBreakpoints();
}

async function submitBreakpointDialog(event: Event): Promise<void> {
  event.preventDefault();
  if (!editingBreakpoint) return;
  const err = $('bp-error');
  err.textContent = '';
  const condition = $input('bp-condition').value.trim();
  const logMessage = $input('bp-log').value.trim();
  if (condition) {
    const check = evaluateBreakpointCondition(condition, () => ({ bits: '0'.repeat(256), width: 256 }));
    if (!check.ok) {
      err.textContent = `条件表达式错误：${check.error ?? '语法无效'}`;
      return;
    }
  }
  const { file, line } = editingBreakpoint;
  let lines = breakpoints.get(file);
  if (!lines) { lines = new Map<number, BreakpointMeta>(); breakpoints.set(file, lines); }
  const meta: BreakpointMeta = {};
  if (condition) meta.condition = condition;
  if (logMessage) meta.logMessage = logMessage;
  lines.set(line, meta);
  editingBreakpoint = null;
  $dialog('bp-dialog').close();
  persistBreakpoints();
  showToast(condition || logMessage ? '断点已更新' : '已恢复为普通断点', 'success');
}

function renderWatchpointList(): void {
  const section = $('wp-section');
  section.replaceChildren();
  if (!watchpointList.length) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  section.append(el('div', 'watch-title', `观察点 (${watchpointList.length})`));
  for (const wp of watchpointList) {
    const row = el('div', 'wp-row');
    const label = el('span', 'wp-name', wp.name);
    label.title = `${wp.name}（信号值变化时暂停）`;
    row.append(label);
    if (wp.condition) {
      const badge = el('span', 'bp-badge cond', '条件');
      badge.title = wp.condition;
      row.append(badge);
    }
    const edit = el('button', 'bp-icon', '✎') as HTMLButtonElement;
    edit.type = 'button';
    edit.title = '编辑观察点条件';
    edit.onclick = (event) => { event.stopPropagation(); openWatchpointDialog(wp.name); };
    const remove = el('button', 'bp-icon', '×') as HTMLButtonElement;
    remove.type = 'button';
    remove.title = '删除观察点';
    remove.onclick = (event) => { event.stopPropagation(); removeWatchpoint(wp.name); };
    row.append(edit, remove);
    section.append(row);
  }
}

function persistWatchpoints(): void {
  renderWatchpointList();
  updateDetailButtons();
  void api.setWatchpoints(watchpointList.map(wp => ({
    name: wp.name,
    ...(wp.condition ? { condition: wp.condition } : {}),
  }))).catch(() => undefined);
  scheduleDebugPersist();
}

function toggleWatchpoint(name: string): void {
  const index = watchpointList.findIndex(wp => wp.name === name);
  if (index >= 0) {
    watchpointList.splice(index, 1);
    if (editingWatchpoint === name && $dialog('wp-dialog').open) {
      $dialog('wp-dialog').close();
      editingWatchpoint = null;
    }
    persistWatchpoints();
    showToast(`已删除观察点 ${name}`, 'success');
  } else {
    watchpointList.push({ name });
    persistWatchpoints();
    showToast(`已添加观察点 ${name}`, 'success');
  }
}

function openWatchpointDialog(name: string): void {
  if (!watchpointList.some(wp => wp.name === name)) return;
  editingWatchpoint = name;
  const wp = watchpointList.find(item => item.name === name);
  $('wp-name').textContent = name;
  $input('wp-condition').value = wp?.condition ?? '';
  $('wp-error').textContent = '';
  $dialog('wp-dialog').showModal();
  $input('wp-condition').focus();
}

function removeWatchpoint(name: string): void {
  const index = watchpointList.findIndex(wp => wp.name === name);
  if (index >= 0) watchpointList.splice(index, 1);
  if (editingWatchpoint === name && $dialog('wp-dialog').open) {
    $dialog('wp-dialog').close();
    editingWatchpoint = null;
  }
  persistWatchpoints();
}

async function submitWatchpointDialog(event: Event): Promise<void> {
  event.preventDefault();
  if (!editingWatchpoint) return;
  const err = $('wp-error');
  err.textContent = '';
  const condition = $input('wp-condition').value.trim();
  if (condition) {
    const check = evaluateBreakpointCondition(condition, () => ({ bits: '0'.repeat(256), width: 256 }));
    if (!check.ok) {
      err.textContent = `条件表达式错误：${check.error ?? '语法无效'}`;
      return;
    }
  }
  const wp = watchpointList.find(item => item.name === editingWatchpoint);
  if (wp) {
    if (condition) wp.condition = condition;
    else delete wp.condition;
  }
  editingWatchpoint = null;
  $dialog('wp-dialog').close();
  persistWatchpoints();
  showToast(condition ? '观察点条件已更新' : '已恢复为普通观察点', 'success');
}

function refreshExecDecoration(): void {
  if (!execDecorations) return;
  if (!currentStop || !currentStop.file || currentStop.file !== activePath || currentStop.line <= 0) {
    execDecorations.clear();
    return;
  }
  const doc = activePath ? docs.get(activePath) : undefined;
  if (!doc) { execDecorations.clear(); return; }
  const line = clamp(currentStop.line, 1, doc.model.getLineCount());
  execDecorations.set([{
    range: new monaco.Range(line, 1, line, 1),
    options: {
      isWholeLine: true,
      className: 'exec-line',
      glyphMarginClassName: 'exec-glyph',
      stickiness: monaco.editor.TrackedRangeStickiness.NeverGrowsWhenTypingAtEdges,
    },
  }]);
}

function toggleBreakpoint(file: string, line: number): void {
  if (line <= 0) return;
  let lines = breakpoints.get(file);
  if (!lines) { lines = new Map<number, BreakpointMeta>(); breakpoints.set(file, lines); }
  if (lines.has(line)) lines.delete(line);
  else lines.set(line, {});
  if (!lines.size) breakpoints.delete(file);
  persistBreakpoints();
}

function updateNavButtons(): void {
  const back = document.getElementById('btn-nav-back') as HTMLButtonElement | null;
  const forward = document.getElementById('btn-nav-forward') as HTMLButtonElement | null;
  if (back) {
    back.disabled = !canGoBack(navHistory);
    back.title = `后退 (Alt+Left)${canGoBack(navHistory) ? '' : '：没有更早的位置'}`;
  }
  if (forward) {
    forward.disabled = !canGoForward(navHistory);
    forward.title = `前进 (Alt+Right)${canGoForward(navHistory) ? '' : '：没有更晚的位置'}`;
  }
}

function captureNavLocation(): NavLocation | null {
  if (!activePath || !editor) return null;
  const position = editor.getPosition();
  return {
    file: activePath,
    line: position?.lineNumber ?? 1,
    column: position?.column ?? 1,
  };
}

function recentFilesStorageKey(root: string): string {
  return `ivstudio.recentFiles:${root}`;
}

function loadRecentOpenedFiles(root: string): string[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(recentFilesStorageKey(root)) ?? '[]');
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function persistRecentOpenedFiles(): void {
  if (!project) return;
  try {
    localStorage.setItem(recentFilesStorageKey(project.root), JSON.stringify(recentOpenedFiles.slice(0, 24)));
  } catch { /* ignore storage errors */ }
}

function rememberRecentFile(relPath: string): void {
  recentOpenedFiles = [relPath, ...recentOpenedFiles.filter(file => file !== relPath)].slice(0, 24);
  persistRecentOpenedFiles();
}

async function navigateNavHistory(direction: -1 | 1): Promise<void> {
  if (!project) return;
  const current = captureNavLocation();
  if (current) navHistory = updateCurrentNavLocation(navHistory, current);
  const step = direction < 0 ? goBackNav(navHistory) : goForwardNav(navHistory);
  if (!step.location) {
    updateNavButtons();
    return;
  }
  const target = step.location;
  if (!project.verilogFiles.includes(target.file)) {
    showToast(`历史记录中的文件已不在项目中：${target.file}`, 'error');
    updateNavButtons();
    return;
  }
  navHistory = step.history;
  updateNavButtons();
  if (viewMode === 'netlist') setView('code');
  await openFile(target.file, {
    line: target.line,
    column: target.column ?? 1,
    history: false,
  });
  updateNavButtons();
}

function showDoc(relPath: string): void {
  const doc = docs.get(relPath);
  if (!doc) return;
  if (activePath && activePath !== relPath) {
    const prev = docs.get(activePath);
    if (prev && editor.getModel() === prev.model) prev.viewState = editor.saveViewState();
  }
  activePath = relPath;
  if (editor.getModel() !== doc.model) {
    editor.setModel(doc.model);
    if (doc.viewState) editor.restoreViewState(doc.viewState);
  }
  $('welcome').hidden = true;
  renderTabs();
  renderFileTree();
  refreshBpDecorations();
  refreshExecDecoration();
  updateCursorStatus();
  updateControls();
}

function createTrackedDoc(
  relPath: string,
  text: string,
  savedText: string = text,
  viewState: monaco.editor.ICodeEditorViewState | null = null,
): OpenDoc {
  const uri = monaco.Uri.from({ scheme: 'ivstudio', path: '/' + relPath });
  const model = monaco.editor.createModel(text, 'verilog2005', uri);
  const created: OpenDoc = { relPath, model, savedText, dirty: text !== savedText, viewState };
  docs.set(relPath, created);
  indexTexts.set(relPath, text);
  model.onDidChangeContent(() => {
    const dirty = model.getValue() !== created.savedText;
    if (dirty !== created.dirty) {
      created.dirty = dirty;
      renderTabs();
      renderFileTree();
    }
    indexTexts.set(created.relPath, model.getValue());
    scheduleIndexRebuild();
    if (dirty) scheduleAutosave(created.relPath, model.getValue());
    else clearAutosave(created.relPath);
  });
  return created;
}

async function openFile(
  relPathInput: string,
  opts: { line?: number; column?: number; history?: boolean } = {},
): Promise<boolean> {
  if (!project) return false;
  const relPath = relPathInput.replace(/\\/g, '/');
  if (!project.verilogFiles.includes(relPath)) {
    showToast(`文件不在项目中：${relPath}`, 'error');
    return false;
  }
  const fromLocation = captureNavLocation();
  let doc = docs.get(relPath);
  if (!doc) {
    let text: string;
    try {
      text = await api.readFile(relPath);
    } catch (error) {
      showToast(`无法读取文件：${errorText(error)}`, 'error');
      return false;
    }
    doc = docs.get(relPath);
    if (!doc) doc = createTrackedDoc(relPath, text);
  }
  showDoc(relPath);
  applyDiagnostics();
  refreshExecDecoration();
  if (opts.line && opts.line > 0) {
    const line = clamp(opts.line, 1, doc.model.getLineCount());
    const column = clamp(opts.column ?? 1, 1, doc.model.getLineMaxColumn(line));
    editor.setPosition({ lineNumber: line, column });
    editor.revealLineInCenterIfOutsideViewport(line, monaco.editor.ScrollType.Smooth);
    if (currentStop && currentStop.file === relPath) refreshExecDecoration();
  }
  rememberRecentFile(relPath);
  if (opts.history !== false) {
    if (fromLocation) navHistory = updateCurrentNavLocation(navHistory, fromLocation);
    const position = editor.getPosition();
    navHistory = recordNavLocation(navHistory, {
      file: relPath,
      line: position?.lineNumber ?? 1,
      column: position?.column ?? 1,
    });
    updateNavButtons();
  }
  return true;
}

async function closeFile(relPath: string): Promise<void> {
  const doc = docs.get(relPath);
  if (!doc) return;
  if (doc.dirty) {
    if (!window.confirm(`文件 ${relPath} 有未保存的修改，确定关闭吗？`)) return;
  }
  clearAutosave(relPath);
  docs.delete(relPath);
  if (editor.getModel() === doc.model) editor.setModel(null);
  doc.model.dispose();
  if (activePath === relPath) {
    activePath = null;
    const next = docs.keys().next();
    if (!next.done) showDoc(next.value);
    else {
      $('welcome').hidden = false;
      renderTabs();
      renderFileTree();
      refreshBpDecorations();
      refreshExecDecoration();
      updateCursorStatus();
    }
  } else {
    renderTabs();
  }
}

async function saveActive(): Promise<void> {
  if (!activePath) return;
  const doc = docs.get(activePath);
  if (!doc) return;
  const text = doc.model.getValue();
  try {
    await api.writeFile(doc.relPath, text);
    doc.savedText = text;
    doc.dirty = false;
    clearAutosave(doc.relPath);
    renderTabs();
    renderFileTree();
    showToast(`已保存 ${doc.relPath}`, 'success');
    void runCheck(false);
  } catch (error) {
    showToast(`保存失败：${errorText(error)}`, 'error');
  }
}

/* ------------------------------------------------------------------ */
/* Project-wide search and replace                                     */
/* ------------------------------------------------------------------ */

function searchOptionsFromUi(): SearchOptions {
  return {
    caseSensitive: $input('search-case').checked,
    wholeWord: $input('search-word').checked,
    regex: $input('search-regex').checked,
  };
}

async function collectSearchFiles(): Promise<{ path: string; text: string }[]> {
  if (!project) return [];
  const projectRef = project;
  return Promise.all(projectRef.verilogFiles.map(async rel => {
    const doc = docs.get(rel);
    if (doc) return { path: rel, text: doc.model.getValue() };
    const cached = indexTexts.get(rel);
    if (cached !== undefined) return { path: rel, text: cached };
    try {
      return { path: rel, text: await api.readFile(rel) };
    } catch {
      return { path: rel, text: '' };
    }
  }));
}

function setSearchStatus(text: string, error = false): void {
  const status = $('search-status');
  status.textContent = text;
  status.classList.toggle('error', error);
}

function renderSearchResults(result: { matches: SearchMatch[]; totalMatches: number; filesSearched: number; truncated: boolean }): void {
  const results = $('search-results');
  results.replaceChildren();
  if (!result.totalMatches) {
    setSearchStatus(`在 ${result.filesSearched} 个文件中未找到匹配项。`);
    results.append(el('div', 'search-empty', '没有匹配结果'));
    return;
  }
  const displayLimit = 500;
  const shown = result.matches.slice(0, displayLimit);
  const truncated = result.truncated || result.totalMatches > shown.length;
  setSearchStatus(`共 ${result.totalMatches} 处匹配，${result.filesSearched} 个文件` +
    (truncated ? `（仅显示前 ${shown.length} 处，可增加关键字缩小范围）` : ''));
  for (const match of shown) {
    const row = el('button', 'search-hit') as HTMLButtonElement;
    row.type = 'button';
    row.title = '点击跳转到匹配位置';
    const multiLine = match.endLine !== undefined && match.endLine !== match.line;
    const loc = el('span', 'search-hit-loc', multiLine
      ? `${match.file}:${match.line}:${match.column} → ${match.endLine}:${match.endColumn}`
      : `${match.file}:${match.line}:${match.column}`);
    const text = el('span', 'search-hit-text');
    if (multiLine) {
      const firstLine = match.matchText.split(/\r?\n/, 1)[0];
      const start = Math.max(0, match.column - 1);
      const end = Math.min(match.lineText.length, start + firstLine.length);
      text.append(
        match.lineText.slice(0, start),
        el('mark', '', match.lineText.slice(start, end) || firstLine),
        match.lineText.slice(end),
        el('span', 'search-hit-multiline', ` …（跨 ${match.endLine! - match.line + 1} 行）`),
      );
    } else {
      const start = Math.max(0, match.column - 1);
      const end = Math.min(match.lineText.length, start + match.matchText.length);
      if (start <= match.lineText.length && end >= start) {
        text.append(
          match.lineText.slice(0, start),
          el('mark', '', match.lineText.slice(start, end) || match.matchText),
          match.lineText.slice(end),
        );
      } else {
        text.textContent = match.lineText;
      }
    }
    row.append(loc, text);
    row.onclick = () => {
      $dialog('search-dialog').close();
      void revealSearchMatch(match);
    };
    results.append(row);
  }
}

async function revealSearchMatch(match: SearchMatch): Promise<void> {
  await openFile(match.file, { line: match.line });
  const doc = docs.get(match.file);
  if (!doc) return;
  const line = clamp(match.line, 1, doc.model.getLineCount());
  const endLine = clamp(match.endLine ?? line, line, doc.model.getLineCount());
  const lineLength = doc.model.getLineContent(line).length;
  const endLineLength = doc.model.getLineContent(endLine).length;
  const start = clamp(match.column, 1, lineLength + 1);
  const end = clamp(match.endColumn, 1, endLineLength + 1);
  editor.setSelection(new monaco.Range(line, start, endLine, end));
  editor.revealLineInCenterIfOutsideViewport(line, monaco.editor.ScrollType.Smooth);
  editor.focus();
}

/* ------------------------------------------------------------------ */
/* FSM viewer                                                          */
/* ------------------------------------------------------------------ */

function setFsmStatus(text: string, title = ''): void {
  const status = $('fsm-status');
  status.textContent = text;
  status.title = title;
}

function fsmLineButton(file: string, line: number | undefined): HTMLButtonElement | null {
  if (!line || line <= 0) return null;
  const btn = el('button', 'fsm-line-btn', `行 ${line}`) as HTMLButtonElement;
  btn.type = 'button';
  btn.title = `跳转到源码 ${file}:${line}`;
  btn.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    jumpFsmSource(file, line);
  });
  return btn;
}

function jumpFsmSource(file: string, line: number): void {
  const dialog = $dialog('fsm-dialog');
  if (dialog.open) dialog.close();
  setView('code');
  void openFile(file, { line: line > 0 ? line : 1 });
}

async function collectProjectSources(): Promise<{ file: string; text: string }[]> {
  if (!project) return [];
  const projectRef = project;
  return Promise.all(projectRef.verilogFiles.map(async file => {
    const doc = docs.get(file);
    if (doc) return { file, text: doc.model.getValue() };
    const cached = indexTexts.get(file);
    if (cached !== undefined) return { file, text: cached };
    try {
      return { file, text: await api.readFile(file) };
    } catch {
      return { file, text: '' };
    }
  }));
}

function fsmSvgElement(): SVGSVGElement | null {
  const wrap = $('fsm-canvas-wrap');
  return wrap.querySelector('svg');
}

function applyFsmViewBox(): void {
  const svg = fsmSvgElement();
  if (!svg) return;
  svg.setAttribute('viewBox', `${fsmViewBox.x} ${fsmViewBox.y} ${fsmViewBox.width} ${fsmViewBox.height}`);
}

function fitFsmView(): void {
  if (!fsmSvgElement()) return;
  fsmViewBox = { ...fsmBaseViewBox };
  applyFsmViewBox();
}

function zoomFsmView(factor: number, clientX?: number, clientY?: number): void {
  if (!fsmSvgElement() || fsmViewBox.width <= 0 || fsmViewBox.height <= 0) return;
  const minW = fsmBaseViewBox.width * 0.2;
  const maxW = fsmBaseViewBox.width * 5;
  const newW = clamp(fsmViewBox.width * factor, minW, maxW);
  const applied = newW / fsmViewBox.width;
  if (Math.abs(applied - 1) < 0.0001) return;
  const newH = fsmViewBox.height * applied;
  const wrap = $('fsm-canvas-wrap');
  const rect = wrap.getBoundingClientRect();
  let anchorX = fsmViewBox.x + fsmViewBox.width / 2;
  let anchorY = fsmViewBox.y + fsmViewBox.height / 2;
  if (clientX !== undefined && clientY !== undefined && rect.width > 0 && rect.height > 0) {
    const scale = Math.min(rect.width / fsmViewBox.width, rect.height / fsmViewBox.height);
    if (scale > 0) {
      const offsetX = (rect.width - fsmViewBox.width * scale) / 2;
      const offsetY = (rect.height - fsmViewBox.height * scale) / 2;
      anchorX = fsmViewBox.x + (clientX - rect.left - offsetX) / scale;
      anchorY = fsmViewBox.y + (clientY - rect.top - offsetY) / scale;
    }
  }
  fsmViewBox = {
    x: anchorX - (anchorX - fsmViewBox.x) * applied,
    y: anchorY - (anchorY - fsmViewBox.y) * applied,
    width: newW,
    height: newH,
  };
  applyFsmViewBox();
}

function renderFsmSummary(machine: FsmMachine): void {
  const summary = $('fsm-summary');
  summary.replaceChildren();
  summary.append(el('div', 'fsm-summary-title', machine.name));
  const fileRow = el('div', 'fsm-summary-row');
  fileRow.append('文件：', machine.file, ' ');
  const fileBtn = fsmLineButton(machine.file, machine.line);
  if (fileBtn) fileRow.append(fileBtn);
  summary.append(fileRow);
  const addRow = (label: string, value: string): void => {
    const row = el('div', 'fsm-summary-row');
    row.append(`${label}：`, el('strong', '', value));
    summary.append(row);
  };
  addRow('模块', machine.moduleName);
  addRow('状态寄存器', machine.stateRegister);
  addRow('位宽', machine.stateWidth ? `${machine.stateWidth} bit` : '未识别');
  addRow('复位状态', machine.resetState ?? '未识别');
  const transitionCount = machine.states.reduce((sum, st) => sum + st.transitions.length, 0);
  addRow('状态 / 转移', `${machine.states.length} / ${transitionCount}`);
  if (machine.warnings.length) {
    const warn = el('div', 'fsm-summary-warnings');
    warn.append('解析提示：');
    for (const w of machine.warnings.slice(0, 10)) warn.append(el('div', '', `· ${w}`));
    if (machine.warnings.length > 10) warn.append(el('div', '', `… 其余 ${machine.warnings.length - 10} 条见状态栏提示`));
    summary.append(warn);
  }
}

function renderFsmSide(machine: FsmMachine): void {
  renderFsmSummary(machine);
  const list = $('fsm-side-list');
  list.replaceChildren();
  if (!machine.states.length) {
    list.append(el('div', 'fsm-side-empty', '未能从该模块解析出状态编码。\n请检查 case/if 分支或 parameter/localparam 状态声明。'));
  }
  for (const state of machine.states) {
    const card = el('div', 'fsm-state-card' + (state.reset ? ' reset' : ''));
    const head = el('div', 'fsm-state-head');
    const name = el('span', 'fsm-state-name', state.name);
    name.title = state.name;
    head.append(name);
    if (state.reset) head.append(el('span', 'fsm-badge reset', '复位'));
    if (state.encoding) {
      const enc = el('span', 'fsm-state-enc', state.encoding);
      enc.title = `编码：${state.encoding}${state.value ? `（${state.value}）` : ''}`;
      head.append(enc);
    }
    const stateLineBtn = fsmLineButton(machine.file, state.sourceLine);
    if (stateLineBtn) head.append(stateLineBtn);
    card.append(head);
    if (state.outputs?.length) {
      card.append(el('div', 'fsm-state-outputs', `输出：${state.outputs.join('；')}`));
    }
    if (state.transitions.length) {
      const transList = el('div', 'fsm-trans-list');
      for (const tr of state.transitions) {
        const row = el('div', 'fsm-trans-row');
        row.append(el('span', 'fsm-trans-arrow', '→'));
        const main = el('span', 'fsm-trans-main');
        main.append(el('span', 'fsm-trans-to', tr.to));
        const condText = tr.condition === '' ? '无条件' : tr.condition === 'default' ? '默认' : tr.condition;
        main.append(' ', el('span', 'fsm-trans-cond', `[${condText}]`));
        if (tr.outputs?.length) {
          main.append(el('span', 'fsm-trans-outputs', `输出：${tr.outputs.join('；')}`));
        }
        row.append(main);
        const lineBtn = fsmLineButton(machine.file, tr.sourceLine);
        if (lineBtn) row.append(lineBtn);
        transList.append(row);
      }
      card.append(transList);
    } else {
      const none = el('div', 'fsm-trans-row');
      none.append(el('span', 'fsm-trans-arrow', '·'), el('span', 'fsm-trans-main', '未解析到显式转移'));
      card.append(none);
    }
    list.append(card);
  }
  const remainingWarnings = fsmGlobalWarnings.filter(w => !machine.warnings.some(mw => w.endsWith(mw)));
  if (remainingWarnings.length) {
    const warnCard = el('div', 'fsm-state-card');
    warnCard.append(el('div', 'fsm-summary-warnings', `其他解析提示（${remainingWarnings.length} 条）：`));
    for (const w of remainingWarnings.slice(0, 8)) warnCard.append(el('div', 'fsm-summary-row', `· ${w}`));
    if (remainingWarnings.length > 8) warnCard.append(el('div', 'fsm-summary-row', `… 其余 ${remainingWarnings.length - 8} 条见状态栏提示`));
    list.append(warnCard);
  }
}

function renderFsmEmpty(message: string): void {
  const wrap = $('fsm-canvas-wrap');
  wrap.replaceChildren(el('div', 'fsm-canvas-empty', message));
  $('fsm-meta').textContent = '';
  const summary = $('fsm-summary');
  summary.replaceChildren();
  const list = $('fsm-side-list');
  list.replaceChildren();
  list.append(el('div', 'fsm-side-empty', message));
  if (fsmGlobalWarnings.length) {
    const warnCard = el('div', 'fsm-state-card');
    warnCard.append(el('div', 'fsm-summary-warnings', `解析提示（${fsmGlobalWarnings.length} 条）：`));
    for (const w of fsmGlobalWarnings.slice(0, 16)) warnCard.append(el('div', 'fsm-summary-row', `· ${w}`));
    list.append(warnCard);
  }
  setFsmStatus(
    `未发现状态机 · 解析提示 ${fsmGlobalWarnings.length} 条`,
    fsmGlobalWarnings.join('\n'),
  );
}

function renderFsmMachine(index: number): void {
  if (!fsmMachines.length) {
    renderFsmEmpty('未在当前项目中识别到有限状态机。\n请确认源码包含带有时钟 always 块与状态转移的 reg 状态寄存器。');
    return;
  }
  const idx = clamp(Math.trunc(index), 0, fsmMachines.length - 1);
  fsmSelectedIndex = idx;
  const machine = fsmMachines[idx];
  const select = $select('fsm-select');
  select.value = String(idx);
  const render = renderFsmDiagram(machine);
  fsmBaseViewBox = { x: 0, y: 0, width: Math.max(1, render.width), height: Math.max(1, render.height) };
  fsmViewBox = { ...fsmBaseViewBox };
  const wrap = $('fsm-canvas-wrap');
  wrap.innerHTML = `<svg id="fsm-svg" class="fsm-svg" viewBox="0 0 ${render.width} ${render.height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="状态机 ${escapeXml(machine.name)} 状态图">${render.inner}</svg>`;
  const transitionCount = machine.states.reduce((sum, st) => sum + st.transitions.length, 0);
  $('fsm-meta').textContent = `${machine.moduleName}.${machine.stateRegister} · ${machine.states.length} 个状态 · ${transitionCount} 条转移`;
  renderFsmSide(machine);
  setFsmStatus(
    `共 ${fsmMachines.length} 个状态机 · 解析提示 ${fsmGlobalWarnings.length} 条 · 点击右侧「行 N」跳转到源码`,
    fsmGlobalWarnings.join('\n'),
  );
}

async function openFsmDialog(opts: { file?: string } = {}): Promise<void> {
  if (!project) {
    showToast('请先打开项目', 'error');
    return;
  }
  const root = project.root;
  const seq = ++fsmOpenSeq;
  const dialog = $dialog('fsm-dialog');
  if (!dialog.open) dialog.showModal();
  setFsmStatus('正在解析项目中的状态机…');
  $('fsm-canvas-wrap').replaceChildren(el('div', 'fsm-canvas-empty', '正在解析项目中的状态机…'));
  $('fsm-meta').textContent = '';
  $('fsm-summary').replaceChildren();
  $('fsm-side-list').replaceChildren();
  const files = await collectProjectSources();
  if (seq !== fsmOpenSeq || !project || project.root !== root) return;
  const result = extractFsmsFromFiles(files);
  fsmMachines = result.machines;
  fsmGlobalWarnings = result.warnings;
  const select = $select('fsm-select');
  select.replaceChildren();
  if (!fsmMachines.length) {
    const opt = document.createElement('option');
    opt.value = '';
    opt.textContent = '（未发现状态机）';
    select.append(opt);
    select.disabled = true;
    fsmSelectedIndex = 0;
    renderFsmEmpty('未在当前项目中识别到有限状态机。\n支持 case(state) / casez / casex 与简单 if/else 状态机，需有带时钟 always 块和位宽大于 1 的状态寄存器。');
    return;
  }
  select.disabled = false;
  fsmMachines.forEach((machine, i) => {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = `${machine.file} — ${machine.moduleName}.${machine.stateRegister}（${machine.states.length} 个状态）`;
    select.append(opt);
  });
  let wanted = 0;
  const preferred = opts.file ?? activePath ?? undefined;
  if (preferred) {
    const found = fsmMachines.findIndex(m => m.file === preferred);
    if (found >= 0) wanted = found;
  }
  renderFsmMachine(wanted);
}

function bindFsmDialog(): void {
  const close = () => $dialog('fsm-dialog').close();
  $('fsm-close').addEventListener('click', close);
  $('fsm-ok').addEventListener('click', close);
  $select('fsm-select').addEventListener('change', () => {
    renderFsmMachine(Number($select('fsm-select').value));
  });
  $('fsm-zoom-in').addEventListener('click', () => zoomFsmView(0.8));
  $('fsm-zoom-out').addEventListener('click', () => zoomFsmView(1.25));
  $('fsm-fit').addEventListener('click', fitFsmView);

  const wrap = $('fsm-canvas-wrap');
  let pan: { pointerId: number; startX: number; startY: number; viewX: number; viewY: number; scale: number } | null = null;
  wrap.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !fsmSvgElement()) return;
    const rect = wrap.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || fsmViewBox.width <= 0 || fsmViewBox.height <= 0) return;
    const scale = Math.min(rect.width / fsmViewBox.width, rect.height / fsmViewBox.height);
    if (!(scale > 0)) return;
    pan = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      viewX: fsmViewBox.x,
      viewY: fsmViewBox.y,
      scale,
    };
    wrap.setPointerCapture(event.pointerId);
    wrap.classList.add('dragging');
    event.preventDefault();
  });
  wrap.addEventListener('pointermove', event => {
    if (!pan || pan.pointerId !== event.pointerId) return;
    const dx = (event.clientX - pan.startX) / pan.scale;
    const dy = (event.clientY - pan.startY) / pan.scale;
    fsmViewBox = { ...fsmViewBox, x: pan.viewX - dx, y: pan.viewY - dy };
    applyFsmViewBox();
  });
  const endPan = (event: PointerEvent): void => {
    if (!pan || pan.pointerId !== event.pointerId) return;
    pan = null;
    wrap.classList.remove('dragging');
    try { wrap.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
  };
  wrap.addEventListener('pointerup', endPan);
  wrap.addEventListener('pointercancel', endPan);
  wrap.addEventListener('wheel', event => {
    if (!fsmSvgElement()) return;
    event.preventDefault();
    const factor = Math.exp(clamp(event.deltaY, -600, 600) * 0.0012);
    zoomFsmView(factor, event.clientX, event.clientY);
  }, { passive: false });
  wrap.addEventListener('dblclick', () => { if (fsmSvgElement()) fitFsmView(); });
}

/* ------------------------------------------------------------------ */
/* Module dependency graph dialog                                      */
/* ------------------------------------------------------------------ */

function setDepStatus(text: string, title = ''): void {
  const status = $('dep-status');
  status.textContent = text;
  status.title = title;
}

function depLineButton(file: string, line: number | undefined, label?: string): HTMLButtonElement | null {
  if (!line || line <= 0) return null;
  const btn = el('button', 'fsm-line-btn', label ?? `行 ${line}`) as HTMLButtonElement;
  btn.type = 'button';
  btn.title = `跳转到源码 ${file}:${line}`;
  btn.addEventListener('click', event => {
    event.preventDefault();
    event.stopPropagation();
    depJumpSource(file, line);
  });
  return btn;
}

function depJumpSource(file: string, line: number): void {
  const dialog = $dialog('dependency-dialog');
  if (dialog.open) dialog.close();
  setView('code');
  void openFile(file, { line: line > 0 ? line : 1 });
}

function jumpDependencyNode(node: DependencyNode): void {
  if (node.file) {
    depJumpSource(node.file, node.line && node.line > 0 ? node.line : 1);
    return;
  }
  const incoming = depAnalysis?.edges.find(edge => edge.to === node.name && edge.instances.length);
  if (incoming) {
    const loc = incoming.instances[0];
    depJumpSource(loc.file, loc.line > 0 ? loc.line : 1);
    return;
  }
  showToast(`模块 ${node.name} 未在项目中定义，也没有实例位置`, 'info');
}

function jumpDependencyEdge(edge: DependencyEdge): void {
  if (edge.instances.length) {
    const loc = edge.instances[0];
    depJumpSource(loc.file, loc.line > 0 ? loc.line : 1);
    return;
  }
  const fromNode = depAnalysis?.nodes.find(node => node.name === edge.from);
  if (fromNode?.file) {
    depJumpSource(fromNode.file, fromNode.line && fromNode.line > 0 ? fromNode.line : 1);
    return;
  }
  const toNode = depAnalysis?.nodes.find(node => node.name === edge.to);
  if (toNode?.file) depJumpSource(toNode.file, toNode.line && toNode.line > 0 ? toNode.line : 1);
}

function currentDependencyFilters(): DependencyGraphFilter {
  return {
    search: $input('dep-search').value,
    hideTestbench: $input('dep-hide-tb').checked,
    onlyCycles: $input('dep-only-cycles').checked,
    showExternal: $input('dep-show-external').checked,
  };
}

function depSvgElement(): SVGSVGElement | null {
  const wrap = $('dep-canvas-wrap');
  return wrap.querySelector('svg');
}

function applyDepViewBox(): void {
  const svg = depSvgElement();
  if (!svg) return;
  svg.setAttribute('viewBox', `${depViewBox.x} ${depViewBox.y} ${depViewBox.width} ${depViewBox.height}`);
}

function fitDepView(): void {
  if (!depSvgElement()) return;
  depViewBox = { ...depBaseViewBox };
  applyDepViewBox();
}

function zoomDepView(factor: number, clientX?: number, clientY?: number): void {
  if (!depSvgElement() || depViewBox.width <= 0 || depViewBox.height <= 0) return;
  const minW = depBaseViewBox.width * 0.2;
  const maxW = depBaseViewBox.width * 5;
  const newW = clamp(depViewBox.width * factor, minW, maxW);
  const applied = newW / depViewBox.width;
  if (Math.abs(applied - 1) < 0.0001) return;
  const newH = depViewBox.height * applied;
  const wrap = $('dep-canvas-wrap');
  const rect = wrap.getBoundingClientRect();
  let anchorX = depViewBox.x + depViewBox.width / 2;
  let anchorY = depViewBox.y + depViewBox.height / 2;
  if (clientX !== undefined && clientY !== undefined && rect.width > 0 && rect.height > 0) {
    const scale = Math.min(rect.width / depViewBox.width, rect.height / depViewBox.height);
    if (scale > 0) {
      const offsetX = (rect.width - depViewBox.width * scale) / 2;
      const offsetY = (rect.height - depViewBox.height * scale) / 2;
      anchorX = depViewBox.x + (clientX - rect.left - offsetX) / scale;
      anchorY = depViewBox.y + (clientY - rect.top - offsetY) / scale;
    }
  }
  depViewBox = {
    x: anchorX - (anchorX - depViewBox.x) * applied,
    y: anchorY - (anchorY - depViewBox.y) * applied,
    width: newW,
    height: newH,
  };
  applyDepViewBox();
}

function renderDepSummary(analysis: DependencyGraphAnalysis): void {
  const summary = $('dep-summary');
  summary.replaceChildren();
  summary.append(el('div', 'dep-summary-title', '项目模块依赖'));
  const addRow = (label: string, value: string): void => {
    const row = el('div', 'dep-summary-row');
    row.append(`${label}：`, el('strong', '', value));
    summary.append(row);
  };
  addRow('顶层模块', analysis.topName || '未识别');
  addRow('模块 / 外部', `${analysis.counts.modules} / ${analysis.counts.external}`);
  addRow('依赖边', String(analysis.counts.edges));
  addRow('根模块 / 未使用', `${analysis.roots.length} / ${analysis.unused.length}`);
  addRow('测试平台', String(analysis.tbModules.length));
  if (analysis.roots.length) {
    const shown = analysis.roots.slice(0, 8).join('、');
    addRow('根模块列表', analysis.roots.length > 8 ? `${shown} 等 ${analysis.roots.length} 个` : shown);
  }

  let hasWarnings = false;
  const warnings = el('div', 'dep-summary-warnings');
  if (analysis.cycles.length) {
    hasWarnings = true;
    warnings.append(el('div', 'dep-summary-warning', `检测到 ${analysis.cycles.length} 组循环依赖：`));
    for (const cycle of analysis.cycles.slice(0, 12)) {
      const row = el('div', 'dep-cycle-row');
      const path = [...cycle, cycle[0]].join(' → ');
      const btn = el('button', 'dep-cycle-link', path) as HTMLButtonElement;
      btn.type = 'button';
      btn.title = '跳转到循环中第一个模块的定义';
      btn.addEventListener('click', () => {
        const node = analysis.nodes.find(item => item.name === cycle[0]);
        if (node) jumpDependencyNode(node);
      });
      row.append('· ', btn);
      warnings.append(row);
    }
    if (analysis.cyclesTruncated) warnings.append(el('div', 'dep-summary-warning', '（循环列表已截断，仅列出前部分）'));
    if (analysis.cycles.length > 12) warnings.append(el('div', 'dep-summary-warning', `… 其余 ${analysis.cycles.length - 12} 组未列出`));
  }
  if (analysis.duplicates.length) {
    hasWarnings = true;
    warnings.append(el('div', 'dep-summary-warning', `发现 ${analysis.duplicates.length} 个重复定义模块：`));
    for (const duplicate of analysis.duplicates.slice(0, 8)) {
      const defs = duplicate.definitions.map(def => `${def.file}:${def.line}`).join('，');
      warnings.append(el('div', 'dep-summary-warning', `· ${duplicate.name}：${defs}`));
    }
    if (analysis.duplicates.length > 8) warnings.append(el('div', 'dep-summary-warning', `… 其余 ${analysis.duplicates.length - 8} 个未列出`));
  }
  if (analysis.unused.length) {
    hasWarnings = true;
    const shown = analysis.unused.slice(0, 12).join('、');
    warnings.append(el('div', 'dep-summary-warning', `未使用/未接入顶层的模块（${analysis.unused.length}）：${shown}${analysis.unused.length > 12 ? ' 等' : ''}`));
  }
  if (hasWarnings) summary.append(warnings);
}

function renderDepSideList(
  analysis: DependencyGraphAnalysis,
  subset: { nodes: DependencyNode[]; edges: DependencyEdge[] },
): void {
  const list = $('dep-side-list');
  list.replaceChildren();
  if (!subset.nodes.length) {
    const message = analysis.nodes.length
      ? '没有匹配当前筛选条件的模块。'
      : '未在项目中解析到模块。\n请确认项目文件包含 module 定义。';
    list.append(el('div', 'dep-side-empty', message));
    return;
  }
  const outgoing = new Map<string, DependencyEdge[]>();
  for (const edge of subset.edges) {
    const edges = outgoing.get(edge.from) ?? [];
    edges.push(edge);
    outgoing.set(edge.from, edges);
  }
  for (const node of subset.nodes) {
    const cardClass = 'dep-module-card'
      + (node.external ? ' external' : '')
      + (node.cycle ? ' cycle' : '')
      + (node.unused ? ' unused' : '')
      + (depFocusModule === node.name ? ' selected' : '');
    const card = el('div', cardClass);
    card.dataset.module = node.name;
    const head = el('div', 'dep-module-head');
    const nameBtn = el('button', 'dep-module-name', node.name) as HTMLButtonElement;
    nameBtn.type = 'button';
    nameBtn.title = node.file
      ? `${node.name} · ${node.file}:${node.line ?? 1}（点击跳转到模块定义）`
      : `${node.name} · 外部/未知模块（点击跳转到实例位置）`;
    nameBtn.addEventListener('click', () => jumpDependencyNode(node));
    head.append(nameBtn);
    if (node.top) head.append(el('span', 'fsm-badge', '顶层'));
    if (node.tb) head.append(el('span', 'fsm-badge', 'TB'));
    if (node.external) head.append(el('span', 'fsm-badge', '外部'));
    if (node.unused) head.append(el('span', 'fsm-badge', '未用'));
    if (node.cycle) head.append(el('span', 'fsm-badge', '环内'));
    if (node.file) {
      const lineBtn = depLineButton(node.file, node.line);
      if (lineBtn) head.append(lineBtn);
    }
    card.append(head);
    card.append(el(
      'div',
      'dep-module-meta',
      `扇入 ${node.fanIn}（${node.instanceIn} 实例） · 扇出 ${node.fanOut}（${node.instanceOut} 实例）`,
    ));
    if (node.external) card.append(el('div', 'dep-module-sub', '未在项目中定义（外部/未知模块）'));
    else if (node.tb) card.append(el('div', 'dep-module-sub', '测试平台模块'));
    const edges = outgoing.get(node.name) ?? [];
    if (edges.length) {
      const deps = el('div', 'dep-deps');
      for (const edge of edges) {
        const row = el(
          'button',
          'dep-dep-row' + (edge.external ? ' external' : '') + (edge.cycle ? ' cycle' : ''),
        ) as HTMLButtonElement;
        row.type = 'button';
        const loc = edge.instances[0];
        row.title = `${node.name} → ${edge.to} · ${edge.count} 个实例${loc ? ` · ${loc.file}:${loc.line}` : ''}（点击跳转到实例位置）`;
        row.append(el('span', 'dep-dep-arrow', '→'));
        const main = el('span', 'dep-dep-main');
        main.append(el('span', 'dep-dep-target', edge.to));
        if (edge.external) main.append(el('span', 'dep-dep-loc', '（外部）'));
        if (edge.count > 1) main.append(' ', el('span', 'dep-dep-count', `×${edge.count}`));
        if (loc) main.append(el('span', 'dep-dep-loc', ` · ${loc.file}:${loc.line}`));
        row.append(main);
        row.addEventListener('click', () => jumpDependencyEdge(edge));
        deps.append(row);
      }
      card.append(deps);
    }
    list.append(card);
  }
}

function renderDependencyView(): void {
  if (!depAnalysis) return;
  const subset = filterDependencyGraph(depAnalysis, currentDependencyFilters());
  const render = renderDependencyDiagram(subset);
  depBaseViewBox = { x: 0, y: 0, width: Math.max(1, render.width), height: Math.max(1, render.height) };
  depViewBox = { ...depBaseViewBox };
  const wrap = $('dep-canvas-wrap');
  wrap.classList.remove('dragging');
  if (!depAnalysis.nodes.length) {
    wrap.replaceChildren(el('div', 'dep-canvas-empty', '未在项目中解析到模块。\n请确认项目文件包含 module 定义。'));
  } else if (!subset.nodes.length) {
    wrap.replaceChildren(el('div', 'dep-canvas-empty', '没有匹配当前筛选条件的模块。'));
  } else {
    wrap.innerHTML = `<svg id="dep-svg" class="dep-svg" viewBox="0 0 ${render.width} ${render.height}" preserveAspectRatio="xMidYMid meet" role="img" aria-label="模块依赖图">${render.inner}</svg>`;
    if (depFocusModule) {
      for (const node of wrap.querySelectorAll<SVGGElement>('.dep-node')) {
        if (node.getAttribute('data-module') === depFocusModule) node.classList.add('selected');
      }
    }
  }
  $('dep-meta').textContent = `显示 ${subset.nodes.length}/${depAnalysis.nodes.length} 个模块 · ${subset.edges.length} 条依赖边 · 循环 ${depAnalysis.cycles.length} 组`;
  renderDepSummary(depAnalysis);
  renderDepSideList(depAnalysis, subset);
  setDepStatus(
    `共 ${depAnalysis.counts.modules} 个模块 · ${depAnalysis.counts.external} 个外部模块 · ${depAnalysis.counts.edges} 条依赖边 · 点击节点/边或右侧条目跳转源码`,
    depAnalysis.cycles.length
      ? `循环依赖：${depAnalysis.cycles.map(cycle => [...cycle, cycle[0]].join(' → ')).join('；')}`
      : '',
  );
}

function openDependencyDialogAtCursor(): void {
  const line = editor?.getPosition()?.lineNumber ?? 1;
  const mod = activePath ? moduleAtPosition(verilogIndex, activePath, line) : undefined;
  void openDependencyDialog({ module: mod?.name, file: activePath ?? undefined });
}

async function openDependencyDialog(opts: { module?: string; file?: string } = {}): Promise<void> {
  if (!project) {
    showToast('请先打开项目', 'error');
    return;
  }
  const root = project.root;
  const seq = ++depOpenSeq;
  const dialog = $dialog('dependency-dialog');
  $input('dep-search').value = '';
  $input('dep-hide-tb').checked = false;
  $input('dep-only-cycles').checked = false;
  $input('dep-show-external').checked = true;
  depFocusModule = opts.module ?? null;
  if (!dialog.open) dialog.showModal();
  setDepStatus('正在分析项目模块依赖…');
  $('dep-meta').textContent = '';
  $('dep-canvas-wrap').replaceChildren(el('div', 'dep-canvas-empty', '正在分析项目模块依赖…'));
  $('dep-summary').replaceChildren();
  $('dep-side-list').replaceChildren();
  const files = await collectProjectSources();
  if (seq !== depOpenSeq || !project || project.root !== root) return;
  const sources = files.map(item => ({ path: item.file, text: item.text }));
  const freshIndex = buildProjectIndex(sources, indexOptions());
  depAnalysis = analyzeModuleDependencies(freshIndex, {
    topHints: [project.config.top, project.config.synthesis.top],
    sources,
  });
  if (depFocusModule && !depAnalysis.nodes.some(node => node.name === depFocusModule)) {
    depFocusModule = null;
  }
  if (!depFocusModule && opts.file) {
    const inFile = depAnalysis.nodes.find(node => !node.external && node.file === opts.file);
    if (inFile) depFocusModule = inFile.name;
  }
  renderDependencyView();
}

function bindDependencyDialog(): void {
  const close = () => $dialog('dependency-dialog').close();
  $('dep-close').addEventListener('click', close);
  $('dep-ok').addEventListener('click', close);
  const refresh = (): void => { if (depAnalysis) renderDependencyView(); };
  $input('dep-search').addEventListener('input', refresh);
  $input('dep-hide-tb').addEventListener('change', refresh);
  $input('dep-only-cycles').addEventListener('change', refresh);
  $input('dep-show-external').addEventListener('change', refresh);
  $('dep-zoom-in').addEventListener('click', () => zoomDepView(0.8));
  $('dep-zoom-out').addEventListener('click', () => zoomDepView(1.25));
  $('dep-fit').addEventListener('click', fitDepView);

  const wrap = $('dep-canvas-wrap');
  let dragMoved = false;
  let pan: {
    pointerId: number;
    startX: number;
    startY: number;
    viewX: number;
    viewY: number;
    scale: number;
    captured: boolean;
  } | null = null;
  wrap.addEventListener('pointerdown', event => {
    if (event.button !== 0 || !depSvgElement()) return;
    const rect = wrap.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0 || depViewBox.width <= 0 || depViewBox.height <= 0) return;
    const scale = Math.min(rect.width / depViewBox.width, rect.height / depViewBox.height);
    if (!(scale > 0)) return;
    dragMoved = false;
    pan = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      viewX: depViewBox.x,
      viewY: depViewBox.y,
      scale,
      captured: false,
    };
  });
  wrap.addEventListener('pointermove', event => {
    if (!pan || pan.pointerId !== event.pointerId) return;
    const px = event.clientX - pan.startX;
    const py = event.clientY - pan.startY;
    if (!dragMoved && Math.hypot(px, py) <= 3) return;
    if (!dragMoved) {
      dragMoved = true;
      try { wrap.setPointerCapture(event.pointerId); pan.captured = true; } catch { /* ignore */ }
      wrap.classList.add('dragging');
    }
    depViewBox = { ...depViewBox, x: pan.viewX - px / pan.scale, y: pan.viewY - py / pan.scale };
    applyDepViewBox();
    event.preventDefault();
  });
  const endPan = (event: PointerEvent): void => {
    if (!pan || pan.pointerId !== event.pointerId) return;
    const captured = pan.captured;
    pan = null;
    wrap.classList.remove('dragging');
    if (captured) {
      try { wrap.releasePointerCapture(event.pointerId); } catch { /* ignore */ }
    }
  };
  wrap.addEventListener('pointerup', endPan);
  wrap.addEventListener('pointercancel', endPan);
  wrap.addEventListener('wheel', event => {
    if (!depSvgElement()) return;
    event.preventDefault();
    const factor = Math.exp(clamp(event.deltaY, -600, 600) * 0.0012);
    zoomDepView(factor, event.clientX, event.clientY);
  }, { passive: false });
  wrap.addEventListener('dblclick', () => { if (depSvgElement()) fitDepView(); });
  wrap.addEventListener('click', event => {
    if (dragMoved) { dragMoved = false; return; }
    if (!depAnalysis) return;
    const target = event.target as Element | null;
    const nodeEl = target?.closest?.('.dep-node') as SVGGElement | null;
    if (nodeEl) {
      const name = nodeEl.getAttribute('data-module') ?? '';
      const node = depAnalysis.nodes.find(item => item.name === name);
      if (node) jumpDependencyNode(node);
      return;
    }
    const edgeEl = target?.closest?.('.dep-edge-hit, .dep-edge-label-group') as Element | null;
    if (edgeEl) {
      const from = edgeEl.getAttribute('data-from') ?? '';
      const to = edgeEl.getAttribute('data-to') ?? '';
      const edge = depAnalysis.edges.find(item => item.from === from && item.to === to);
      if (edge) jumpDependencyEdge(edge);
    }
  });
}

async function runProjectSearch(): Promise<void> {
  if (!project) return;
  const query = $input('search-query').value;
  const options = searchOptionsFromUi();
  try {
    const files = await collectSearchFiles();
    const result = searchFiles(files, query, options);
    searchMatches = result.matches;
    renderSearchResults(result);
  } catch (error) {
    searchMatches = [];
    $('search-results').replaceChildren(el('div', 'search-empty', '搜索表达式无效'));
    setSearchStatus(errorText(error), true);
  }
}

async function replaceAllInProject(skipConfirm = false): Promise<void> {
  if (!project) return;
  if (projectMutationBlocked()) return;
  const query = $input('search-query').value;
  const replacement = $input('search-replace').value;
  const options = searchOptionsFromUi();
  try {
    const files = await collectSearchFiles();
    // Validate the expression even when no match exists.
    searchFiles(files, query, options);
    const affected = files
      .map(file => ({ file: file.path, matches: searchText(file.path, file.text, query, options) }))
      .filter(item => item.matches.length > 0);
    const total = affected.reduce((sum, item) => sum + item.matches.length, 0);
    if (!total) {
      setSearchStatus('未找到可替换的匹配项。');
      return;
    }
    if (!skipConfirm && !window.confirm(`确定在 ${affected.length} 个文件中替换 ${total} 处匹配吗？`)) return;
    let changedFiles = 0;
    let changedMatches = 0;
    for (const item of affected) {
      if (!await ensureDocLoaded(item.file)) continue;
      const doc = docs.get(item.file);
      if (!doc) continue;
      const result = replaceText(doc.model.getValue(), query, options, replacement);
      if (!result.count) continue;
      doc.model.setValue(result.text);
      changedFiles += 1;
      changedMatches += result.count;
    }
    showToast(`已替换 ${changedMatches} 处匹配（${changedFiles} 个文件）`, 'success');
    clearReplacePreview();
    void refreshProjectIndex();
    await runProjectSearch();
  } catch (error) {
    setSearchStatus(errorText(error), true);
  }
}

function clearReplacePreview(): void {
  const panel = document.getElementById('search-preview');
  if (!panel) return;
  panel.hidden = true;
  const summary = document.getElementById('search-preview-summary');
  if (summary) summary.textContent = '';
  const list = document.getElementById('search-preview-list');
  if (list) list.replaceChildren();
}

function renderReplacePreview(preview: ReplacePreview): void {
  const panel = $('search-preview');
  const summary = $('search-preview-summary');
  const list = $('search-preview-list');
  list.replaceChildren();
  if (!preview.totalMatches) {
    summary.textContent = '未找到可替换的匹配项。';
    panel.hidden = false;
    return;
  }
  summary.textContent = `替换预览：${preview.changedFiles} 个文件共 ${preview.totalMatches} 处匹配`;
  panel.hidden = false;
  for (const file of preview.files) {
    const group = el('div', 'search-preview-file');
    const head = el('div', 'search-preview-file-head', `${file.file}（${file.matches} 处）`);
    group.append(head);
    for (const change of file.changes) {
      const row = el('div', 'search-preview-change');
      const loc = el('div', 'search-preview-loc',
        change.endLine !== undefined && change.endLine !== change.line
          ? `${file.file}:${change.line}-${change.endLine}`
          : `${file.file}:${change.line}`);
      const before = el('pre', 'search-preview-before');
      before.append(el('span', 'search-preview-tag', '原'), document.createTextNode(change.before));
      const after = el('pre', 'search-preview-after');
      after.append(el('span', 'search-preview-tag', '新'), document.createTextNode(change.after));
      row.append(loc, before, after);
      group.append(row);
    }
    list.append(group);
  }
}

async function previewReplaceInProject(): Promise<void> {
  if (!project) return;
  const query = $input('search-query').value;
  const replacement = $input('search-replace').value;
  const options = searchOptionsFromUi();
  try {
    const files = await collectSearchFiles();
    // Validate the expression even when no match exists.
    searchFiles(files, query, options);
    const preview = buildReplacePreview(files, query, options, replacement);
    renderReplacePreview(preview);
    if (preview.totalMatches) {
      setSearchStatus(`预览完成：${preview.changedFiles} 个文件共 ${preview.totalMatches} 处将被替换。`);
    } else {
      setSearchStatus('未找到可替换的匹配项。');
    }
  } catch (error) {
    clearReplacePreview();
    setSearchStatus(errorText(error), true);
  }
}

function openSearchDialog(): void {
  if (!project) {
    showToast('请先打开项目', 'error');
    return;
  }
  const selection = editor?.getSelection();
  if (selection && !selection.isEmpty() && activePath) {
    const selected = editor.getModel()?.getValueInRange(selection) ?? '';
    if (selected && !/[\r\n]/.test(selected) && selected.length <= 240) {
      $input('search-query').value = selected;
    }
  }
  const dialog = $dialog('search-dialog');
  if (!dialog.open) dialog.showModal();
  const query = $input('search-query');
  query.focus();
  query.select();
}

/* ------------------------------------------------------------------ */
/* Project open / settings / new file                                  */
/* ------------------------------------------------------------------ */

function resetRuntimeUi(): void {
  vcdGeneration += 1;
  vcdOffset = 0;
  currentStop = null;
  simTopOverride = null;
  refreshExecDecoration();
  waveView.reset();
  simTreeRoots = [];
  varByName.clear();
  treeLoaded = false;
  signalValues.clear();
  selectedVar = null;
  const stackSection = document.getElementById('stack-section');
  if (stackSection) { stackSection.replaceChildren(); stackSection.hidden = true; }
  updateDetail();
  renderWatches();
  renderSignalTree();
  $input('signal-filter').value = '';
  $input('signal-filter').disabled = true;
  $button('btn-signal-refresh').disabled = true;
  signalFilter = '';
  lastSimTime = undefined;
  $('sim-time').textContent = '仿真时间：—';
  clearConsole();
  setSimState('idle');
  updateStimLiveEditControls();
}

function applyProject(next: ProjectData): void {
  project = next;
  projectModules = [...next.modules];
  navHistory = createNavHistory(120);
  recentOpenedFiles = loadRecentOpenedFiles(next.root);
  updateNavButtons();
  synthBusy = false;
  synthDiagnostics = [];
  lintDiagnostics = [];
  veribleNoticeShown = '';
  veribleFormatBusy = false;
  netlistController?.clear();
  netlistController?.setPalette(next.config.netlistPalette);
  if (indexTimer) { clearTimeout(indexTimer); indexTimer = undefined; }
  indexTexts = new Map();
  verilogIndex = buildProjectIndex([]);
  void refreshProjectIndex();
  resetStimulusState();
  setView('code');
  for (const timer of autosaveTimers.values()) window.clearTimeout(timer);
  autosaveTimers.clear();
  for (const doc of docs.values()) doc.model.dispose();
  docs.clear();
  activePath = null;
  editor.setModel(null);
  diagnostics = [];
  breakpoints = new Map();
  for (const bp of next.config.debug?.breakpoints ?? []) {
    const lines = breakpoints.get(bp.file) ?? new Map<number, BreakpointMeta>();
    const meta: BreakpointMeta = {};
    if (bp.condition) meta.condition = bp.condition;
    if (bp.logMessage) meta.logMessage = bp.logMessage;
    lines.set(bp.line, meta);
    breakpoints.set(bp.file, lines);
  }
  editingBreakpoint = null;
  renderBreakpointList();
  renderWatchpointList();
  referenceVcd = null;
  referenceComparison = null;
  waveView?.setReferenceData(null);
  waveView?.setMismatchNavigation(0);
  searchMatches = [];
  regressionResult = null;
  const regressionDialog = document.getElementById('regression-dialog') as HTMLDialogElement | null;
  if (regressionDialog?.open) regressionDialog.close();
  const searchDialog = document.getElementById('search-dialog') as HTMLDialogElement | null;
  if (searchDialog?.open) searchDialog.close();
  const fsmDialog = document.getElementById('fsm-dialog') as HTMLDialogElement | null;
  if (fsmDialog?.open) fsmDialog.close();
  const dependencyDialog = document.getElementById('dependency-dialog') as HTMLDialogElement | null;
  if (dependencyDialog?.open) dependencyDialog.close();
  const waveGroupsDialog = document.getElementById('wave-groups-dialog') as HTMLDialogElement | null;
  if (waveGroupsDialog?.open) waveGroupsDialog.close();
  const checksOverviewDialog = document.getElementById('checks-overview-dialog') as HTMLDialogElement | null;
  if (checksOverviewDialog?.open) checksOverviewDialog.close();
  const moduleDocsDialog = document.getElementById('module-docs-dialog') as HTMLDialogElement | null;
  if (moduleDocsDialog?.open) moduleDocsDialog.close();
  const recoveryDialog = document.getElementById('recovery-dialog') as HTMLDialogElement | null;
  if (recoveryDialog?.open) recoveryDialog.close();
  const cmdDialog = document.getElementById('cmd-dialog') as HTMLDialogElement | null;
  if (cmdDialog?.open) cmdDialog.close();
  const moduleInstDialog = document.getElementById('module-inst-dialog') as HTMLDialogElement | null;
  if (moduleInstDialog?.open) moduleInstDialog.close();
  moduleInstanceTarget = null;
  const searchResultsEl = document.getElementById('search-results');
  if (searchResultsEl) searchResultsEl.replaceChildren();
  const searchStatusEl = document.getElementById('search-status');
  if (searchStatusEl) searchStatusEl.textContent = '输入查找内容后点击「搜索」或按回车。';
  clearReplacePreview();
  watchNames = [...(next.config.debug?.watches ?? [])];
  watchpointList = (next.config.debug?.watchpoints ?? []).map(wp => ({
    name: wp.name,
    ...(wp.condition ? { condition: wp.condition } : {}),
  }));
  editingWatchpoint = null;
  clockSignal = '';
  collapsedDirs.clear();
  $('welcome').hidden = false;
  resetRuntimeUi();
  const restoreRefPath = next.config.referenceVcd;
  if (restoreRefPath) void restoreReferenceVcd(next.root, restoreRefPath);
  renderProblems();
  renderTabs();
  renderProject();
  if (sidebarMode === 'modules') renderModuleTree();
  $('project-name').textContent = next.name;
  // Open the first Verilog source file for convenience.
  const first = next.verilogFiles.find(f => f.toLowerCase().endsWith('.v'));
  const root = next.root;
  void (async () => {
    if (first) await openFile(first);
    if (project && project.root === root) await restoreAutosave(root);
  })();
  void refreshRecentProjects();
}

async function openProjectFlow(): Promise<void> {
  flushAutosaveTimers();
  try {
    const next = await api.openProjectDialog();
    if (next) applyProject(next);
  } catch (error) {
    showToast(`打开项目失败：${errorText(error)}`, 'error');
  }
}

async function refreshProject(): Promise<void> {
  if (!project) return;
  try {
    const next = await api.refreshProject();
    project = next;
    projectModules = [...next.modules];
    collapsedDirs.clear();
    renderProject();
    void refreshProjectIndex();
    // Drop open docs whose files disappeared.
    for (const rel of [...docs.keys()]) {
      if (!next.verilogFiles.includes(rel)) await closeFileForce(rel);
    }
  } catch (error) {
    showToast(`刷新失败：${errorText(error)}`, 'error');
  }
}

async function closeFileForce(relPath: string): Promise<void> {
  const doc = docs.get(relPath);
  if (!doc) return;
  docs.delete(relPath);
  if (editor.getModel() === doc.model) editor.setModel(null);
  doc.model.dispose();
  if (activePath === relPath) {
    activePath = null;
    $('welcome').hidden = docs.size > 0;
  }
  renderTabs();
  renderFileTree();
}

async function changeTop(value: string): Promise<void> {
  if (!project) return;
  try {
    const updated = await api.saveConfig({ ...project.config, top: value });
    project = updated;
    projectModules = [...updated.modules];
    renderProject();
    if (sidebarMode === 'modules') renderModuleTree();
    showToast(value ? `顶层模块已设为 ${value}` : '已清除顶层模块', 'success');
  } catch (error) {
    showToast(`保存设置失败：${errorText(error)}`, 'error');
  }
}

function openSettingsDialog(): void {
  if (!project) return;
  const config = project.config;
  $input('set-name').value = config.name;
  $select('set-standard').value = config.standard;
  $input('set-top').value = config.top;
  $textarea('set-files').value = config.files.join('\n');
  $textarea('set-includes').value = config.includes.join('\n');
  $textarea('set-defines').value = config.defines.join('\n');
  $textarea('set-plusargs').value = config.plusargs.join('\n');
  $input('set-autovcd').checked = config.autoVcd;
  $input('set-vcddepth').value = String(config.vcdDepth);
  $select('set-lint-mode').value = config.lint.mode;
  $select('set-lint-preset').value = config.lint.preset;
  $input('set-lint-extra').value = config.lint.extra;
  const styleLint = config.styleLint ?? { enabled: true, preset: 'default', rulesFile: '', args: '' };
  $input('set-stylelint-enabled').checked = styleLint.enabled !== false;
  $select('set-stylelint-preset').value = styleLint.preset;
  $input('set-stylelint-rules').value = styleLint.rulesFile;
  $input('set-stylelint-args').value = styleLint.args;
  $input('set-format-args').value = config.formatter?.args ?? '';
  const datalist = $('module-list');
  datalist.innerHTML = '';
  for (const moduleName of project.modules) {
    const opt = document.createElement('option');
    opt.value = moduleName;
    datalist.append(opt);
  }
  $dialog('settings-dialog').showModal();
}

async function saveSettingsDialog(event: Event): Promise<void> {
  event.preventDefault();
  if (!project) return;
  const config: ProjectConfig = {
    name: $input('set-name').value.trim() || project.name,
    standard: $select('set-standard').value === '2001' ? '2001' : '2005',
    top: $input('set-top').value.trim(),
    files: linesOf($textarea('set-files').value).map(f => f.replace(/\\/g, '/').replace(/^\.\//, '')),
    includes: linesOf($textarea('set-includes').value).map(f => f.replace(/\\/g, '/').replace(/^\.\//, '')),
    defines: linesOf($textarea('set-defines').value),
    plusargs: linesOf($textarea('set-plusargs').value),
    autoVcd: $input('set-autovcd').checked,
    vcdDepth: clamp(Number.parseInt($input('set-vcddepth').value, 10) || 0, 0, 32),
    synthesis: project.config.synthesis,
    timing: project.config.timing,
    lint: {
      mode: $select('set-lint-mode').value === 'quick' ? 'quick' : 'full',
      preset: $select('set-lint-preset').value === 'default' ? 'default'
        : $select('set-lint-preset').value === 'all' ? 'all' : 'strict',
      extra: $input('set-lint-extra').value.trim(),
    },
    styleLint: {
      enabled: $input('set-stylelint-enabled').checked,
      preset: $select('set-stylelint-preset').value === 'all' ? 'all'
        : $select('set-stylelint-preset').value === 'none' ? 'none' : 'default',
      rulesFile: $input('set-stylelint-rules').value.trim().replace(/\\/g, '/').replace(/^\.\//, ''),
      args: $input('set-stylelint-args').value.trim(),
    },
    formatter: {
      args: $input('set-format-args').value.trim(),
    },
    debug: project.config.debug,
    netlistPalette: project.config.netlistPalette,
    referenceVcd: project.config.referenceVcd ?? '',
  };
  try {
    const updated = await api.saveConfig(config);
    project = updated;
    projectModules = [...updated.modules];
    renderProject();
    $dialog('settings-dialog').close();
    showToast('项目设置已保存', 'success');
    void refreshProjectIndex();
    void runCheck(false);
  } catch (error) {
    showToast(`保存设置失败：${errorText(error)}`, 'error');
  }
}

function openNewFileDialog(dir = ''): void {
  if (!project) return;
  const normalized = dir.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  const prefix = normalized ? `${normalized}/` : '';
  const input = $input('newfile-path');
  input.value = prefix;
  input.placeholder = prefix ? `${prefix}new_file.v` : 'rtl/alu.v';
  $('newfile-hint').textContent = normalized ? `将在目录「${normalized}」下创建文件` : '将在项目根目录下创建文件';
  $('newfile-error').textContent = '';
  $dialog('newfile-dialog').showModal();
  input.focus();
  input.setSelectionRange(prefix.length, prefix.length);
}

async function createNewFile(event: Event): Promise<void> {
  event.preventDefault();
  if (!project) return;
  const rel = $input('newfile-path').value.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  const errEl = $('newfile-error');
  if (!rel) { errEl.textContent = '请输入文件路径'; return; }
  if (!/\.(v|vh)$/i.test(rel)) { errEl.textContent = '文件必须以 .v 或 .vh 结尾'; return; }
  try {
    const next = await api.createFile(rel);
    project = next;
    projectModules = [...next.modules];
    collapsedDirs.clear();
    renderProject();
    void refreshProjectIndex();
    $dialog('newfile-dialog').close();
    await openFile(rel);
    showToast(`已创建 ${rel}`, 'success');
  } catch (error) {
    errEl.textContent = errorText(error);
  }
}

function openRenameDialog(relPath: string, type: 'file' | 'dir' = 'file'): void {
  if (!project) return;
  renamingEntry = { relPath, type };
  $('rename-title').textContent = type === 'dir' ? '重命名目录' : '重命名文件';
  $('rename-from').textContent = `原路径：${relPath}`;
  $('rename-label').textContent = type === 'dir'
    ? '新路径（相对项目根目录，可同时移动到其他目录）'
    : '新路径（相对项目根目录，以 .v 或 .vh 结尾）';
  $input('rename-path').placeholder = type === 'dir' ? 'rtl/newname' : 'rtl/alu.v';
  $input('rename-path').value = relPath;
  $('rename-error').textContent = '';
  $dialog('rename-dialog').showModal();
  $input('rename-path').focus();
  $input('rename-path').select();
}

function closeDocForRemovedPath(relPath: string): void {
  clearAutosave(relPath);
  const doc = docs.get(relPath);
  if (!doc) return;
  docs.delete(relPath);
  indexTexts.delete(relPath);
  if (editor.getModel() === doc.model) editor.setModel(null);
  doc.model.dispose();
  if (activePath === relPath) activePath = null;
}

function projectMutationBlocked(): boolean {
  if (simState === 'running' || simState === 'stopped' || simState === 'compiling' || simState === 'starting') {
    showToast('请先停止仿真后再修改项目文件', 'error');
    return true;
  }
  return false;
}

function rekeyOpenDoc(oldRel: string, newRel: string): void {
  const oldDoc = docs.get(oldRel);
  if (!oldDoc) return;
  const text = oldDoc.model.getValue();
  const savedText = oldDoc.savedText;
  const dirty = oldDoc.dirty;
  const wasActive = activePath === oldRel;
  if (editor.getModel() === oldDoc.model) oldDoc.viewState = editor.saveViewState();
  const viewState = oldDoc.viewState;
  docs.delete(oldRel);
  indexTexts.delete(oldRel);
  if (editor.getModel() === oldDoc.model) editor.setModel(null);
  oldDoc.model.dispose();
  if (wasActive) activePath = newRel;
  const created = createTrackedDoc(newRel, text, savedText, viewState);
  created.dirty = dirty;
  if (wasActive) {
    editor.setModel(created.model);
    if (created.viewState) editor.restoreViewState(created.viewState);
  }
}

function remapDiagnosticsForPath(oldPrefix: string, newPrefix: string, isDir: boolean): void {
  const remap = (list: Diagnostic[]): Diagnostic[] => list.map(item => {
    if (!item.file) return item;
    const affected = isDir ? pathIsUnder(item.file, oldPrefix) : item.file === oldPrefix;
    return affected ? { ...item, file: mapPathPrefix(item.file, oldPrefix, newPrefix) } : item;
  });
  diagnostics = remap(diagnostics);
  lintDiagnostics = remap(lintDiagnostics);
  synthDiagnostics = remap(synthDiagnostics);
}

function applyPathMoved(oldRel: string, newRel: string, isDir: boolean, updated: ProjectData): void {
  const affected = (rel: string) => isDir ? pathIsUnder(rel, oldRel) : rel === oldRel;
  for (const rel of [...docs.keys()]) {
    if (affected(rel)) rekeyOpenDoc(rel, mapPathPrefix(rel, oldRel, newRel));
  }
  const nextBreakpoints = new Map<string, Map<number, BreakpointMeta>>();
  for (const [file, lines] of breakpoints) {
    const nextFile = affected(file) ? mapPathPrefix(file, oldRel, newRel) : file;
    nextBreakpoints.set(nextFile, lines);
  }
  breakpoints = nextBreakpoints;
  remapDiagnosticsForPath(oldRel, newRel, isDir);
  project = updated;
  projectModules = [...updated.modules];
  collapsedDirs.clear();
  renderProject();
  remapAutosavePaths(oldRel, newRel, isDir);
  persistBreakpoints();
  refreshExecDecoration();
  applyDiagnostics();
  renderTabs();
  if (activePath && docs.has(activePath)) showDoc(activePath);
  else {
    const next = docs.keys().next();
    if (!next.done) showDoc(next.value);
    else {
      $('welcome').hidden = false;
      refreshBpDecorations();
      updateCursorStatus();
    }
  }
  void refreshProjectIndex();
}

async function moveTreeEntry(sourceRel: string, sourceType: 'file' | 'dir', targetDir: string): Promise<void> {
  if (!project) return;
  if (projectMutationBlocked()) return;
  if (!canDropOnDir(targetDir, { relPath: sourceRel, type: sourceType })) return;
  const isDir = sourceType === 'dir';
  const newRel = targetDir ? `${targetDir}/${basename(sourceRel)}` : basename(sourceRel);
  if (newRel === sourceRel) return;
  const affected = (rel: string) => isDir ? pathIsUnder(rel, sourceRel) : rel === sourceRel;
  const dirtyDocs = [...docs.values()].filter(doc => affected(doc.relPath) && doc.dirty);
  if (dirtyDocs.length) {
    const list = dirtyDocs.map(doc => doc.relPath).join('、');
    if (!window.confirm(`以下文件有未保存修改：${list}。移动后将保留未保存内容并更新路径，确定继续吗？`)) return;
  }
  try {
    const updated = await api.movePath(sourceRel, targetDir);
    applyPathMoved(sourceRel, newRel, isDir, updated);
    showToast(`已移动：${sourceRel} → ${newRel}`, 'success');
  } catch (error) {
    showToast(`移动失败：${errorText(error)}`, 'error');
  }
}

async function submitRenameDialog(event: Event): Promise<void> {
  event.preventDefault();
  if (!project || !renamingEntry) return;
  if (projectMutationBlocked()) return;
  const { relPath: oldRel, type } = renamingEntry;
  const isDir = type === 'dir';
  const newRel = $input('rename-path').value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const errEl = $('rename-error');
  if (!newRel) { errEl.textContent = '请输入新路径'; return; }
  if (!isDir && !/\.(v|vh)$/i.test(newRel)) { errEl.textContent = '路径必须以 .v 或 .vh 结尾'; return; }
  if (newRel === oldRel) { $dialog('rename-dialog').close(); renamingEntry = null; return; }
  const affected = (rel: string) => isDir ? pathIsUnder(rel, oldRel) : rel === oldRel;
  const dirtyDocs = [...docs.values()].filter(doc => affected(doc.relPath) && doc.dirty);
  if (dirtyDocs.length) {
    const list = dirtyDocs.map(doc => doc.relPath).join('、');
    if (!window.confirm(`以下文件有未保存修改：${list}。重命名后将保留未保存内容并更新路径，确定继续吗？`)) return;
  }
  try {
    const updated = await api.renamePath(oldRel, newRel);
    $dialog('rename-dialog').close();
    renamingEntry = null;
    applyPathMoved(oldRel, newRel, isDir, updated);
    showToast(`已重命名：${oldRel} → ${newRel}`, 'success');
  } catch (error) {
    errEl.textContent = errorText(error);
  }
}

function removePathState(targetRel: string, isDir: boolean): void {
  const affected = (rel: string) => isDir ? pathIsUnder(rel, targetRel) : rel === targetRel;
  for (const rel of [...docs.keys()]) {
    if (affected(rel)) closeDocForRemovedPath(rel);
  }
  removeAutosavePaths(targetRel, isDir);
  const nextBreakpoints = new Map<string, Map<number, BreakpointMeta>>();
  for (const [file, lines] of breakpoints) {
    if (!affected(file)) nextBreakpoints.set(file, lines);
  }
  breakpoints = nextBreakpoints;
  const filterDiagnostics = (list: Diagnostic[]): Diagnostic[] => list.filter(item => !item.file || !affected(item.file));
  diagnostics = filterDiagnostics(diagnostics);
  lintDiagnostics = filterDiagnostics(lintDiagnostics);
  synthDiagnostics = filterDiagnostics(synthDiagnostics);
}

async function deleteTreeEntry(relPath: string, type: 'file' | 'dir'): Promise<void> {
  if (!project) return;
  if (projectMutationBlocked()) return;
  const isDir = type === 'dir';
  const affected = (rel: string) => isDir ? pathIsUnder(rel, relPath) : rel === relPath;
  const dirtyDocs = [...docs.values()].filter(doc => affected(doc.relPath) && doc.dirty);
  const what = isDir ? `目录 ${relPath} 及其中的所有文件` : `文件 ${relPath}`;
  let message = `确定删除${what}吗？此操作不可撤销。`;
  if (dirtyDocs.length) {
    message += `\n有 ${dirtyDocs.length} 个文件存在未保存修改（${dirtyDocs.map(doc => doc.relPath).join('、')}），修改也会丢失。`;
  }
  if (!window.confirm(message)) return;
  try {
    const updated = await api.deletePath(relPath);
    removePathState(relPath, isDir);
    project = updated;
    projectModules = [...updated.modules];
    collapsedDirs.clear();
    renderProject();
    persistBreakpoints();
    refreshExecDecoration();
    applyDiagnostics();
    renderTabs();
    if (!activePath) {
      const next = docs.keys().next();
      if (!next.done) showDoc(next.value);
      else {
        $('welcome').hidden = false;
        renderTabs();
        renderFileTree();
        refreshBpDecorations();
        refreshExecDecoration();
        updateCursorStatus();
      }
    }
    void refreshProjectIndex();
    showToast(isDir ? `已删除目录 ${relPath}` : `已删除 ${relPath}`, 'success');
  } catch (error) {
    showToast(`删除失败：${errorText(error)}`, 'error');
  }
}

function deleteTreeFile(relPath: string): Promise<void> {
  return deleteTreeEntry(relPath, 'file');
}

let newProjectTemplateDefaultTop = '';

function populateNewProjectTemplates(): void {
  const select = $select('new-project-template');
  if (select.options.length) return;
  for (const template of PROJECT_TEMPLATES) {
    const option = document.createElement('option');
    option.value = template.id;
    option.textContent = template.label;
    select.append(option);
  }
  select.value = 'empty';
}

function syncNewProjectTemplate(): void {
  const select = $select('new-project-template');
  const template = projectTemplate(select.value);
  const desc = $('new-project-template-desc');
  desc.textContent = template.description;
  const topInput = $input('new-project-top');
  topInput.disabled = !template.supportsTop;
  topInput.placeholder = template.supportsTop ? template.defaultTop : '空项目没有默认顶层模块';
  if (template.supportsTop) {
    if (!topInput.value.trim() || topInput.value.trim() === newProjectTemplateDefaultTop) {
      topInput.value = template.defaultTop;
    }
  } else {
    topInput.value = '';
  }
  newProjectTemplateDefaultTop = template.defaultTop;
}

function openNewProjectDialog(): void {
  populateNewProjectTemplates();
  const dirInput = $input('new-project-dir');
  const nameInput = $input('new-project-name');
  if (!dirInput.value.trim()) {
    // Keep any previously typed directory; otherwise start empty.
    dirInput.value = '';
  }
  $('new-project-error').textContent = '';
  $select('new-project-template').value = 'empty';
  newProjectTemplateDefaultTop = '';
  $input('new-project-top').value = '';
  nameInput.value = '';
  syncNewProjectTemplate();
  $dialog('new-project-dialog').showModal();
  dirInput.focus();
}

async function browseNewProjectDirectory(): Promise<void> {
  try {
    const selected = await api.selectProjectDirectory();
    if (!selected) return;
    const dirInput = $input('new-project-dir');
    dirInput.value = selected;
    const nameInput = $input('new-project-name');
    if (!nameInput.value.trim()) {
      const parts = selected.replace(/\\/g, '/').split('/').filter(Boolean);
      nameInput.value = parts[parts.length - 1] ?? '';
    }
  } catch (error) {
    $('new-project-error').textContent = `选择目录失败：${errorText(error)}`;
  }
}

async function submitNewProjectDialog(event: Event): Promise<void> {
  event.preventDefault();
  const errEl = $('new-project-error');
  errEl.textContent = '';
  const directory = $input('new-project-dir').value.trim();
  const name = $input('new-project-name').value.trim();
  const templateValue = $select('new-project-template').value;
  if (!directory) { errEl.textContent = '请选择或输入目标目录'; return; }
  if (!isProjectTemplateId(templateValue)) { errEl.textContent = '请选择项目模板'; return; }
  const template = projectTemplate(templateValue);
  let top = '';
  if (template.supportsTop) {
    try {
      top = validateModuleName($input('new-project-top').value) || template.defaultTop;
    } catch (error) {
      errEl.textContent = errorText(error);
      return;
    }
  }
  const submit = $button('new-project-submit');
  submit.disabled = true;
  try {
    flushAutosaveTimers();
    let res = await api.createProject({ directory, name, template: template.id, top, force: false });
    if (!res.ok && res.needsConfirm) {
      const existing = res.existing?.length
        ? `\n目录中已有：${res.existing.join('、')}${res.existing.length >= 12 ? '…' : ''}`
        : '';
      const ok = window.confirm(`${res.error ?? '目标目录非空'}${existing}\n\n继续将在该目录中写入模板文件与 ivstudio.json（可能覆盖同名文件），确定继续吗？`);
      if (!ok) return;
      res = await api.createProject({ directory, name, template: template.id, top, force: true });
    }
    if (!res.ok || !res.project) {
      errEl.textContent = res.error ?? '创建项目失败';
      return;
    }
    $dialog('new-project-dialog').close();
    applyProject(res.project);
    showToast(`已创建并打开项目：${res.project.name}`, 'success');
  } catch (error) {
    errEl.textContent = errorText(error);
  } finally {
    submit.disabled = false;
  }
}

/* ------------------------------------------------------------------ */
/* Simulation control                                                  */
/* ------------------------------------------------------------------ */

const STATE_LABELS: Record<SimState, string> = {
  idle: '未运行', compiling: '编译中', starting: '启动中', running: '运行中',
  stopped: '已暂停', exited: '已结束', error: '错误',
};

function stopReasonLabel(reason: string, detail?: string): string {
  switch (reason) {
    case 'breakpoint': return '断点';
    case 'step': return '单步';
    case 'pause': return '暂停';
    case 'stop': return '$stop';
    case 'watchpoint': return detail ? `观察点 ${detail}` : '观察点';
    case 'cycle': return detail ? `时钟沿 ${detail}` : '时钟沿';
    default: return detail ? `${reason} ${detail}` : reason;
  }
}

function refreshClockOptions(): void {
  const select = $select('clock-select');
  const vars = collectAllVars(simTreeRoots)
    .filter(v => v.width === 1)
    .slice()
    .sort((a, b) => a.fullName.localeCompare(b.fullName));
  select.replaceChildren();
  for (const v of vars) {
    const option = document.createElement('option');
    option.value = v.fullName;
    option.textContent = v.fullName;
    select.append(option);
  }
  if (clockSignal && !vars.some(v => v.fullName === clockSignal)) clockSignal = '';
  if (!clockSignal && vars.length) {
    const preferred = vars.find(v => /(^|\.)(clk|clock)$/i.test(v.fullName))
      ?? vars.find(v => /clk|clock/i.test(v.fullName))
      ?? vars[0];
    if (preferred) clockSignal = preferred.fullName;
  }
  if (clockSignal) select.value = clockSignal;
  select.disabled = !treeLoaded || !vars.length;
  $select('clock-edge').value = clockEdge;
  $select('clock-edge').disabled = !treeLoaded || !vars.length;
}

function updateControls(): void {
  const hasProject = !!project;
  const busy = simState === 'compiling' || simState === 'starting';
  const active = simState === 'running' || simState === 'stopped';
  $button('btn-settings').disabled = !hasProject;
  $button('btn-save').disabled = !activePath;
  updateNavButtons();
  $button('btn-check').disabled = !hasProject || busy || active;
  $button('btn-search').disabled = !hasProject;
  $button('btn-synth').disabled = !hasProject || synthBusy || busy;
  $button('btn-synth-settings').disabled = !hasProject || synthBusy || busy;
  $button('btn-view-netlist').disabled = !netlistController?.hasDesign();
  $button('btn-locate-netlist').disabled = !hasProject || !netlistController?.hasDesign() || !activePath;
  $button('btn-fsm').disabled = !hasProject;
  $button('btn-depgraph').disabled = !hasProject;
  $button('btn-run').disabled = !hasProject || busy || active;
  $button('btn-pause').disabled = simState !== 'running';
  $button('btn-continue').disabled = simState !== 'stopped';
  $button('btn-step').disabled = simState !== 'stopped';
  $button('btn-step-into').disabled = simState !== 'stopped';
  $button('btn-step-out').disabled = simState !== 'stopped';
  $button('btn-step-cycle').disabled = simState !== 'stopped' || !clockSignal;
  $select('clock-select').disabled = !treeLoaded || !clockSignal;
  $select('clock-edge').disabled = !treeLoaded || !clockSignal;
  $button('btn-stop').disabled = !active;
  $button('btn-new-file').disabled = !hasProject;
  $button('btn-refresh').disabled = !hasProject;
  $button('btn-recovery').disabled = !hasProject;
  $select('top-select').disabled = !hasProject || busy || active;
  $button('btn-signal-refresh').disabled = !(hasProject && treeLoaded && simState === 'stopped');
  $input('signal-filter').disabled = !(hasProject && treeLoaded);
  $input('console-input').disabled = !(simState === 'running' || simState === 'stopped');
  updateDetailButtons();
}

function updateSimTimeLabel(): void {
  $('sim-time').textContent = lastSimTime === undefined ? '仿真时间：—' : `仿真时间：${waveView.formatTime(lastSimTime)}`;
}

function updateSimStatus(overrideText?: string): void {
  const statusEl = $('sim-status');
  const label = STATE_LABELS[simState] ?? simState;
  statusEl.textContent = label;
  const cls = simState === 'idle' ? 'idle'
    : simState === 'running' || simState === 'compiling' || simState === 'starting' ? 'running'
      : simState === 'stopped' ? 'stopped'
        : simState === 'error' ? 'error' : 'exited';
  statusEl.className = `sim-status ${cls}`;
  $('status-sim').textContent = overrideText ?? `仿真：${label}`;
}

function setSimState(state: SimState): void {
  simState = state;
  updateSimStatus();
  updateControls();
  updateStimLiveEditControls();
}

function resetRunUi(): void {
  vcdGeneration += 1;
  vcdOffset = 0;
  currentStop = null;
  simTopOverride = null;
  refreshExecDecoration();
  waveView.reset();
  referenceComparison = null;
  waveView.setMismatchNavigation(0);
  simTreeRoots = [];
  varByName.clear();
  treeLoaded = false;
  signalValues.clear();
  selectedVar = null;
  updateDetail();
  renderWatches();
  renderSignalTree();
  $input('signal-filter').value = '';
  $input('signal-filter').disabled = true;
  signalFilter = '';
  lastSimTime = undefined;
  $('sim-time').textContent = '仿真时间：—';
  clearConsole();
  setActivePanel('console');
}

async function launchSimulation(
  overrides: { topOverride?: string; extraSources?: { path: string; text: string }[] } = {},
  options: { requireConfigTop?: boolean; banner?: string } = {},
): Promise<boolean> {
  if (!project) return false;
  if (!appInfo?.toolchain.iverilog || !appInfo.toolchain.patched) {
    showToast('未找到带调试补丁的 vvp。请先运行 npm run ivdbg:build 构建随附工具链。', 'error');
    return false;
  }
  if (options.requireConfigTop !== false && !project.config.top) {
    showToast('请先在项目设置中指定顶层模块', 'error');
    openSettingsDialog();
    return false;
  }
  resetRunUi();
  simTopOverride = overrides.topOverride ?? null;
  simState = 'compiling';
  updateSimStatus('正在编译…');
  updateControls();
  if (options.banner) appendConsole(options.banner, 'sys');
  let res;
  try {
    res = await api.startSim({
      buffers: collectBuffers(), breakpoints: allBreakpoints(),
      watchpoints: watchpointList.map(wp => ({
        name: wp.name,
        ...(wp.condition ? { condition: wp.condition } : {}),
      })),
      topOverride: overrides.topOverride, extraSources: overrides.extraSources,
    });
  } catch (error) {
    showToast(`启动仿真失败：${errorText(error)}`, 'error');
    simState = 'error';
    updateSimStatus();
    updateControls();
    return false;
  }
  if (!res) return false;
  if (!res.ok) {
    if (res.diagnostics?.length) {
      diagnostics = res.diagnostics;
      applyDiagnostics();
      setActivePanel('problems');
    }
    if (res.log) appendConsole(res.log, 'stderr');
    if (res.error) appendConsole(`[错误] ${res.error}\n`, 'stderr');
    if (res.error) showToast(res.error, 'error');
    simState = 'error';
    updateSimStatus();
    updateControls();
    return false;
  }
  if (res.log && res.log.trim()) appendConsole(`── 编译输出 ──\n${res.log}\n`, 'sys');
  if (res.note) appendConsole(`[提示] ${res.note}\n`, 'sys');
  void startVcdPolling(vcdGeneration);
  void ensureTree().then(() => { updateStimLiveEditControls(); return refreshSignalValues(); });
  return true;
}

async function runSim(): Promise<void> {
  await launchSimulation({}, { requireConfigTop: true });
}

async function startVcdPolling(generation: number): Promise<void> {
  while (generation === vcdGeneration) {
    let chunk;
    try {
      chunk = await api.readVcd(vcdOffset);
    } catch {
      break;
    }
    if (generation !== vcdGeneration) return;
    if (chunk.text) {
      vcdOffset = chunk.offset;
      await waveView.append(chunk.text);
      if (generation !== vcdGeneration) return;
      updateSimTimeLabel();
    } else {
      vcdOffset = chunk.offset;
    }
    if (chunk.eof) {
      await waveView.finishInput();
      if (generation !== vcdGeneration) return;
      updateSimTimeLabel();
      if (waveView.hasData() && activePanel === 'console') setActivePanel('wave');
      break;
    }
    await delay(simState === 'running' || simState === 'compiling' || simState === 'starting' ? 260 : 140);
  }
}

async function pauseSim(): Promise<void> {
  if (simState !== 'running') return;
  try { await api.pauseSim(); } catch (error) { showToast(`暂停失败：${errorText(error)}`, 'error'); }
}

async function continueSim(): Promise<void> {
  if (simState !== 'stopped') return;
  try { await api.continueSim(); } catch (error) { showToast(`继续失败：${errorText(error)}`, 'error'); }
}

async function stepSim(mode: 'over' | 'into' | 'out' = 'into'): Promise<void> {
  if (simState !== 'stopped') return;
  try { await api.stepSim(mode); } catch (error) { showToast(`单步失败：${errorText(error)}`, 'error'); }
}

async function stepCycle(signalOverride?: string): Promise<void> {
  if (simState !== 'stopped') {
    showToast('请先暂停仿真再按时钟周期步进', 'error');
    return;
  }
  const signal = (signalOverride ?? clockSignal).trim();
  if (!signal) {
    showToast('请先选择 1 位时钟信号（右侧信号树或顶部周期步进下拉框）', 'error');
    return;
  }
  clockSignal = signal;
  const select = $select('clock-select');
  if ([...select.options].some(option => option.value === signal)) select.value = signal;
  try {
    await api.stepCycle(signal, clockEdge, 1);
  } catch (error) {
    showToast(`周期步进失败：${errorText(error)}`, 'error');
  }
}

async function refreshCallStack(): Promise<void> {
  const section = $('stack-section');
  if (simState !== 'stopped') {
    section.replaceChildren();
    section.hidden = true;
    return;
  }
  let frames: CallStackFrame[] = [];
  try { frames = await api.getCallStack(); } catch { frames = []; }
  if (simState !== 'stopped') return;
  section.replaceChildren();
  if (!frames.length) {
    section.hidden = true;
    return;
  }
  section.hidden = false;
  section.append(el('div', 'watch-title', '调用栈'));
  frames.forEach((frame, index) => {
    const row = el('div', 'stack-row' + (index === frames.length - 1 ? ' current' : ''));
    const location = frame.file && frame.line > 0 ? `${basename(frame.file)}:${frame.line}` : '';
    row.title = frame.file ? `${frame.file}:${frame.line}（点击跳转）` : '当前位置';
    row.append(el('span', 'stack-index', `#${index}`));
    row.append(el('span', 'stack-name', frame.scope || '（模块/语句块）'));
    if (location) row.append(el('span', 'stack-loc', location));
    if (frame.file && frame.line > 0) {
      const file = frame.file;
      const line = frame.line;
      row.classList.add('clickable');
      row.onclick = () => { void openFile(file, { line }); };
    }
    section.append(row);
  });
}

async function stopSim(): Promise<void> {
  if (simState !== 'running' && simState !== 'stopped') return;
  try { await api.stopSim(); } catch (error) { showToast(`停止失败：${errorText(error)}`, 'error'); }
}

async function handleStopEvent(stop: StopInfo): Promise<void> {
  currentStop = stop;
  simState = 'stopped';
  const where = stop.file ? `${stop.file}:${stop.line}` : '';
  lastSimTime = stop.time;
  updateSimStatus(`仿真已暂停（${stopReasonLabel(stop.reason, stop.detail)}）${where ? ' ' + where : ''}`);
  updateControls();
  updateSimTimeLabel();
  if (stop.file) {
    await openFile(stop.file, { line: stop.line });
  }
  refreshExecDecoration();
  await ensureTree();
  await refreshCallStack();
  await refreshSignalValues();
  updateStimLiveEditControls();
}

async function handleExitEvent(ev: Extract<SimEvent, { type: 'exit' }>): Promise<void> {
  if (ev.error) appendConsole(`[错误] ${ev.error}\n`, 'stderr');
  if (ev.time !== undefined) lastSimTime = ev.time;
  const timeText = ev.time !== undefined ? `，仿真时间：${waveView.formatTime(ev.time)}` : '';
  appendConsole(`[仿真结束] 退出码：${ev.code ?? '—'}${timeText}\n`, 'sys');
  updateSimTimeLabel();
  if (simState !== 'error') simState = 'exited';
  currentStop = null;
  refreshExecDecoration();
  updateSimStatus();
  updateControls();
  await refreshCallStack();
  await refreshSignalValues();
  updateStimLiveEditControls();
}

function handleSimEvent(event: SimEvent): void {
  switch (event.type) {
    case 'state': {
      simState = event.state;
      if (event.state === 'exited' || event.state === 'error') {
        currentStop = null;
        refreshExecDecoration();
      }
      if (event.state !== 'stopped') void refreshCallStack();
      updateSimStatus(event.message && (event.state === 'error' || event.state === 'compiling') ? `仿真：${event.message}` : undefined);
      updateControls();
      updateStimLiveEditControls();
      break;
    }
    case 'output':
      if (stimCheckRunning && event.stream === 'stdout') consumeStimCheckOutput(event.text);
      appendConsole(event.text, event.stream === 'stderr' ? 'stderr' : 'stdout');
      break;
    case 'stop':
      void handleStopEvent(event.stop);
      break;
    case 'exit':
      void handleExitEvent(event).finally(() => finishStimulusChecks());
      break;
  }
}

/* ------------------------------------------------------------------ */
/* Signal tree, watches and detail panel                               */
/* ------------------------------------------------------------------ */

function scopeKindLabel(kind: string): string {
  switch (kind) {
    case 'module': return '模块';
    case 'generate': return '生成块';
    case 'begin': return '语句块';
    case 'fork': return '并行块';
    case 'task': return '任务';
    case 'function': return '函数';
    default: return '作用域';
  }
}

function varKindLabel(kind: string): string {
  switch (kind) {
    case 'net': return 'wire';
    case 'reg': return 'reg';
    case 'integer': return 'integer';
    case 'int': return 'int';
    case 'time': return 'time';
    case 'real': return 'real';
    case 'bit': return 'bit';
    case 'byte': return 'byte';
    case 'shortint': return 'shortint';
    case 'longint': return 'longint';
    default: return kind;
  }
}

function directionLabel(direction: string | undefined): string {
  switch (direction) {
    case 'input': return '入';
    case 'output': return '出';
    case 'inout': return '双';
    default: return '';
  }
}

function directionTitle(direction: string | undefined): string {
  switch (direction) {
    case 'input': return '输入端口';
    case 'output': return '输出端口';
    case 'inout': return '双向端口';
    default: return '';
  }
}

function buildSignalTree(raw: SimTree): void {
  const scopeMap = new Map<string, ScopeNode>();
  const roots: ScopeNode[] = [];
  const depthOf = (name: string) => name.split('.').length;
  const scopes = raw.scopes
    .filter(s => s.name !== '__ivstudio_vcd_probe' && !s.name.startsWith('__ivstudio_vcd_probe.'))
    .sort((a, b) => depthOf(a.name) - depthOf(b.name) || a.name.localeCompare(b.name));
  for (const s of scopes) {
    const node: ScopeNode = {
      type: 'scope', name: s.name.split('.').pop() ?? s.name, fullName: s.name, kind: s.kind,
      children: [], expanded: depthOf(s.name) === 1,
    };
    scopeMap.set(s.name, node);
    const parentName = s.name.includes('.') ? s.name.slice(0, s.name.lastIndexOf('.')) : '';
    const parent = parentName ? scopeMap.get(parentName) : undefined;
    if (parent) parent.children.push(node);
    else roots.push(node);
  }
  const dirMap = new Map<string, string>();
  for (const p of raw.ports) dirMap.set(`${p.scope}.${p.name}`, p.direction);
  for (const v of raw.vars) {
    if (v.name === '__ivstudio_vcd_probe' || v.name.startsWith('__ivstudio_vcd_probe.')) continue;
    const idx = v.name.lastIndexOf('.');
    const scopeName = idx > 0 ? v.name.slice(0, idx) : '';
    const localName = idx > 0 ? v.name.slice(idx + 1) : v.name;
    let host = scopeName ? scopeMap.get(scopeName) : undefined;
    if (!host) {
      host = {
        type: 'scope', name: scopeName || '（顶层）', fullName: scopeName, kind: 'scope',
        children: [], expanded: true,
      };
      if (scopeName) scopeMap.set(scopeName, host);
      roots.push(host);
    }
    const node: VarNode = {
      type: 'var', name: localName, fullName: v.name, kind: v.kind,
      width: v.width, msb: v.msb, lsb: v.lsb, signed: v.signed,
      direction: dirMap.get(v.name),
    };
    host.children.push(node);
    varByName.set(v.name, node);
  }
  simTreeRoots = roots;
}

async function ensureTree(): Promise<void> {
  if (treeLoaded || !project) return;
  let raw: SimTree | null = null;
  try { raw = await api.getTree(); } catch { raw = null; }
  if (!raw) return;
  buildSignalTree(raw);
  treeLoaded = true;
  $input('signal-filter').disabled = false;
  refreshClockOptions();
  renderSignalTree();
  updateControls();
  updateStimLiveEditControls();
}

function collectAllVars(nodes: TreeNode[], out: VarNode[] = []): VarNode[] {
  for (const node of nodes) {
    if (node.type === 'scope') collectAllVars(node.children, out);
    else out.push(node);
  }
  return out;
}

function displayForVar(node: VarNode): { text: string; unknown: boolean; empty: boolean } {
  const bits = signalValues.get(node.fullName);
  if (bits === undefined || bits === null) return { text: '—', unknown: false, empty: true };
  if (!/^[01xzXZ]+$/.test(bits)) return { text: bits, unknown: false, empty: false };
  const text = node.width > 1 ? formatValue(bits, node.width, 'hex') : bits.toLowerCase();
  return { text, unknown: /[xz]/i.test(bits), empty: false };
}

function renderSignalTree(): void {
  const treeEl = $('signal-tree');
  treeEl.innerHTML = '';
  if (!project) {
    treeEl.append(el('div', 'panel-hint', '尚未打开项目。'));
    return;
  }
  if (!treeLoaded || !simTreeRoots.length) {
    treeEl.append(el('div', 'panel-hint', '运行仿真后可在此查看层次信号、读取/强制/写入信号值。'));
    return;
  }
  const filter = signalFilter.trim().toLowerCase();
  if (filter) {
    const matches = collectAllVars(simTreeRoots).filter(v => v.fullName.toLowerCase().includes(filter));
    if (!matches.length) {
      treeEl.append(el('div', 'panel-hint', '没有匹配的信号。'));
      return;
    }
    for (const v of matches) treeEl.append(createVarRow(v, 0, true));
    return;
  }
  const renderScope = (scope: ScopeNode, depth: number): HTMLElement => {
    const fragment = document.createDocumentFragment();
    const row = el('div', 'scope-row');
    row.style.paddingLeft = `${4 + depth * 12}px`;
    const caret = el('span', 'caret', scope.expanded ? '▾' : '▸');
    const name = el('span', 'scope-name', scope.name);
    name.title = scope.fullName;
    const kind = el('span', 'scope-kind', scopeKindLabel(scope.kind));
    row.append(caret, name, kind);
    row.onclick = () => {
      scope.expanded = !scope.expanded;
      renderSignalTree();
    };
    fragment.append(row);
    if (scope.expanded) {
      for (const child of scope.children) {
        if (child.type === 'scope') fragment.append(renderScope(child, depth + 1));
        else fragment.append(createVarRow(child, depth + 1, false));
      }
    }
    const wrapper = document.createElement('div');
    wrapper.append(fragment);
    return wrapper;
  };
  for (const root of simTreeRoots) treeEl.append(renderScope(root, 0));
}

function createVarRow(node: VarNode, depth: number, flat: boolean): HTMLElement {
  const row = el('div', 'var-row' + (flat ? ' flat' : '') + (selectedVar?.fullName === node.fullName ? ' selected' : ''));
  row.style.paddingLeft = `${4 + depth * 12}px`;
  row.dataset.name = node.fullName;
  row.title = `${node.fullName} · ${varKindLabel(node.kind)} · 位宽 ${node.width}`;
  if (node.direction) {
    const dir = el('span', `var-dir ${node.direction}`, directionLabel(node.direction));
    dir.title = directionTitle(node.direction);
    row.append(dir);
  } else if (!flat) {
    const spacer = el('span', 'var-dir');
    spacer.style.visibility = 'hidden';
    spacer.textContent = '入';
    row.append(spacer);
  }
  const name = el('span', 'var-name', flat ? node.fullName : node.name);
  const width = el('span', 'var-width', node.width > 1 ? `[${node.msb}:${node.lsb}]` : '');
  const value = el('span', 'var-value');
  value.dataset.name = node.fullName;
  const display = displayForVar(node);
  value.textContent = display.text;
  value.title = display.text;
  value.classList.toggle('unknown', display.unknown);
  value.classList.toggle('empty', display.empty);
  row.append(name, width, value);
  row.draggable = true;
  row.ondragstart = (event) => {
    if (!event.dataTransfer) return;
    event.dataTransfer.setData('text/plain', node.fullName);
    event.dataTransfer.effectAllowed = 'copy';
  };
  row.onclick = () => selectSignal(node);
  row.ondblclick = () => { addSignalToWave(node.fullName); };
  return row;
}

function applyValuesToDom(): void {
  for (const valueEl of document.querySelectorAll<HTMLElement>('.var-row .var-value')) {
    const name = valueEl.dataset.name;
    if (!name) continue;
    const node = varByName.get(name);
    if (!node) continue;
    const display = displayForVar(node);
    valueEl.textContent = display.text;
    valueEl.title = display.text;
    valueEl.classList.toggle('unknown', display.unknown);
    valueEl.classList.toggle('empty', display.empty);
  }
  renderWatches();
  updateDetailValue();
}

async function refreshSignalValues(): Promise<void> {
  if (simState !== 'stopped') { applyValuesToDom(); return; }
  const names = new Set<string>();
  for (const row of document.querySelectorAll<HTMLElement>('.var-row')) {
    if (row.dataset.name) names.add(row.dataset.name);
  }
  for (const name of watchNames) names.add(name);
  if (selectedVar) names.add(selectedVar.fullName);
  if (!names.size) return;
  const seq = ++refreshSeq;
  let values: Record<string, string | null>;
  try {
    values = await api.getValues([...names]);
  } catch {
    return;
  }
  if (seq !== refreshSeq) return;
  for (const [name, value] of Object.entries(values)) signalValues.set(name, value);
  applyValuesToDom();
}

function renderWatches(): void {
  const section = $('watch-section');
  section.innerHTML = '';
  if (!watchNames.length) { section.hidden = true; return; }
  section.hidden = false;
  section.append(el('div', 'watch-title', '观察列表'));
  for (const name of watchNames) {
    const row = el('div', 'watch-row');
    const label = el('span', 'watch-name', name);
    label.title = name;
    const value = el('span', 'watch-value');
    value.dataset.watchName = name;
    const node = varByName.get(name);
    if (node && signalValues.has(name)) {
      const display = displayForVar(node);
      value.textContent = display.text;
    } else {
      value.textContent = signalValues.get(name) ?? '—';
    }
    const remove = el('button', 'watch-remove', '×');
    remove.type = 'button';
    remove.title = '取消观察';
    remove.onclick = () => toggleWatch(name);
    row.append(label, value, remove);
    section.append(row);
  }
}

function toggleWatch(name: string): void {
  const index = watchNames.indexOf(name);
  if (index >= 0) watchNames.splice(index, 1);
  else watchNames.push(name);
  renderWatches();
  if (simState === 'stopped') void refreshSignalValues();
  updateDetailButtons();
  scheduleDebugPersist();
}

function selectSignal(node: VarNode): void {
  selectedVar = node;
  for (const row of document.querySelectorAll<HTMLElement>('.var-row')) {
    row.classList.toggle('selected', row.dataset.name === node.fullName);
  }
  $('signal-detail-empty').hidden = true;
  const body = $('signal-detail-body');
  body.hidden = false;
  $('detail-name').textContent = node.fullName;
  const metaParts = [`类型 ${varKindLabel(node.kind)}`, `位宽 ${node.width}`];
  if (node.width > 1) metaParts.push(`范围 [${node.msb}:${node.lsb}]`);
  metaParts.push(node.signed ? '有符号' : '无符号');
  if (node.direction) metaParts.push(directionTitle(node.direction));
  $('detail-meta').textContent = metaParts.join(' · ');
  $('detail-error').textContent = '';
  const bits = signalValues.get(node.fullName);
  const input = $input('detail-input');
  if (bits && /^[01xzXZ]+$/.test(bits)) input.value = bits.toLowerCase();
  else input.value = 'x'.repeat(Math.min(node.width, 64));
  updateDetailValue();
  updateDetailButtons();
}

function updateDetail(): void {
  if (!selectedVar) {
    $('signal-detail-empty').hidden = false;
    $('signal-detail-body').hidden = true;
  } else {
    $('signal-detail-empty').hidden = true;
    $('signal-detail-body').hidden = false;
    updateDetailValue();
    updateDetailButtons();
  }
}

function updateDetailValue(): void {
  if (!selectedVar) return;
  const bits = signalValues.get(selectedVar.fullName);
  $('detail-current').textContent = bits ?? '—';
}

function updateDetailButtons(): void {
  if (!selectedVar) return;
  const stopped = simState === 'stopped';
  $button('btn-deposit').disabled = !stopped;
  $button('btn-force').disabled = !stopped;
  $button('btn-release').disabled = !stopped;
  $button('btn-watch').textContent = watchNames.includes(selectedVar.fullName) ? '取消观察' : '观察';
  const watched = watchpointList.some(wp => wp.name === selectedVar!.fullName);
  $button('btn-watchpoint').textContent = watched ? '移除观察点' : '添加观察点';
  $button('btn-watchpoint').title = '信号值变化时暂停仿真（可在观察点列表中编辑条件）';
  const isClock = selectedVar.width === 1;
  $button('btn-edge-step').disabled = !stopped || !isClock;
  $button('btn-edge-step').title = isClock
    ? `以 ${selectedVar.fullName} 作为时钟，运行到下一个所选跳变沿`
    : '只有 1 位信号可以作为时钟周期步进';
  $button('btn-wave').disabled = !waveView?.hasData();
}

function editedBits(): string | null {
  if (!selectedVar) return null;
  const raw = $input('detail-input').value.trim().toLowerCase().replace(/[\s_]+/g, '');
  if (!raw) { $('detail-error').textContent = '请输入要写入的值'; return null; }
  if (!/^[01xz]+$/.test(raw)) { $('detail-error').textContent = '值只能包含 0、1、x、z'; return null; }
  if (raw.length !== selectedVar.width) {
    $('detail-error').textContent = `位宽不匹配：${selectedVar.fullName} 需要 ${selectedVar.width} 位，当前输入 ${raw.length} 位`;
    return null;
  }
  $('detail-error').textContent = '';
  return raw;
}

async function doSetSignal(mode: 'force' | 'deposit'): Promise<void> {
  if (!selectedVar) return;
  if (simState !== 'stopped') { showToast('请先暂停仿真再修改信号', 'error'); return; }
  const bits = editedBits();
  if (bits === null) return;
  const result = await api.setSignal(mode, selectedVar.fullName, bits);
  if (!result.ok) {
    $('detail-error').textContent = result.error ?? '操作失败';
    return;
  }
  showToast(mode === 'force' ? `已强制 ${selectedVar.fullName} = ${bits}` : `已写入 ${selectedVar.fullName} = ${bits}`, 'success');
  await refreshSignalValues();
}

async function doReleaseSignal(): Promise<void> {
  if (!selectedVar) return;
  if (simState !== 'stopped') { showToast('请先暂停仿真再释放信号', 'error'); return; }
  const result = await api.releaseSignal(selectedVar.fullName);
  if (!result.ok) {
    $('detail-error').textContent = result.error ?? '操作失败';
    return;
  }
  showToast(`已释放 ${selectedVar.fullName}`, 'success');
  await refreshSignalValues();
}

function addSignalToWave(name: string): void {
  if (!waveView.hasData()) {
    showToast('当前没有波形数据：请确认顶层模块并开启自动波形后运行仿真', 'error');
    return;
  }
  if (waveView.addSignalByPath(name)) {
    setActivePanel('wave');
    waveView.scrollTop(0);
  } else {
    showToast(`波形中没有信号 ${name}`, 'error');
  }
}

/* ------------------------------------------------------------------ */
/* Wave add dialog                                                     */
/* ------------------------------------------------------------------ */

function renderWaveAddList(): void {
  const listEl = $('wave-add-list');
  listEl.innerHTML = '';
  const query = $input('wave-add-search').value.trim().toLowerCase();
  const vars = waveView.availableVars();
  const filtered = vars.filter(v => !query || v.displayPath.toLowerCase().includes(query));
  if (!filtered.length) {
    listEl.append(el('div', 'wave-add-empty', vars.length ? '没有匹配的信号' : '当前没有波形信号'));
    return;
  }
  for (const v of filtered) {
    const added = waveView.isAdded(v);
    const row = el('div', 'wave-add-row' + (added ? ' added' : ''));
    const name = el('span', 'add-name', v.displayPath);
    name.title = v.displayPath;
    const meta = el('span', 'add-meta', `${v.type} · ${v.width} 位`);
    const state = el('span', 'add-state', added ? '已添加' : '添加');
    row.append(name, meta, state);
    if (!added) {
      row.onclick = () => {
        waveView.addSignalByVar(v);
        setActivePanel('wave');
        renderWaveAddList();
      };
    }
    listEl.append(row);
  }
}

function revealWaveSignal(path: string): void {
  if (!project) {
    showToast('请先打开项目，再跳转到信号源码声明', 'error');
    return;
  }
  if (!path) {
    showToast('信号路径为空，无法跳转到源码声明', 'error');
    return;
  }
  rebuildIndexNow();
  const hints = [project.config.top, project.config.synthesis.top].filter(Boolean);
  const resolved = resolveWaveSignalDeclaration(verilogIndex, path, { topHints: hints });
  if (!resolved || !project.verilogFiles.includes(resolved.symbol.file)) {
    showToast(`无法在项目索引中定位信号「${path}」的源码声明`, 'error');
    return;
  }
  if (viewMode === 'netlist') setView('code');
  void openFile(resolved.symbol.file, { line: resolved.symbol.line });
  showToast(`已定位源码：${resolved.symbol.file}:${resolved.symbol.line}（${resolved.moduleName}.${resolved.symbol.name}）`, 'success');
}

async function exportWaveformPng(): Promise<void> {
  const dataUrl = waveView.exportPng();
  if (!dataUrl) { showToast('当前没有可导出的波形信号', 'error'); return; }
  const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
  const defaultName = `${project?.name ?? 'waveform'}-waveform.png`;
  try {
    const saved = await api.saveFile({
      title: '导出波形图片',
      defaultPath: defaultName,
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
      dataBase64: base64,
    });
    if (saved) showToast(`已导出波形图片：${saved}`, 'success');
  } catch (error) {
    showToast(`导出波形图片失败：${errorText(error)}`, 'error');
  }
}

async function exportWaveformCsv(): Promise<void> {
  const text = waveView.exportCsv();
  if (!text) { showToast('当前没有可导出的波形信号', 'error'); return; }
  try {
    const saved = await api.saveFile({
      title: '导出波形 CSV',
      defaultPath: `${project?.name ?? 'waveform'}-waveform.csv`,
      filters: [{ name: 'CSV 文件', extensions: ['csv'] }],
      text,
    });
    if (saved) showToast(`已导出波形 CSV：${saved}`, 'success');
  } catch (error) {
    showToast(`导出波形 CSV 失败：${errorText(error)}`, 'error');
  }
}

async function copyToClipboard(text: string): Promise<boolean> {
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

function renderReferenceDialog(result: ReferenceComparison): void {
  const summary = $('wave-ref-summary');
  const issues = result.differentSignals + result.missingSignals + result.widthMismatchSignals;
  summary.className = `ref-summary ${issues ? 'bad' : 'ok'}`;
  summary.textContent = issues
    ? `发现差异：一致 ${result.matchedSignals}，差异 ${result.differentSignals}，缺失 ${result.missingSignals}，位宽不同 ${result.widthMismatchSignals}（共 ${result.totalMismatchEpisodes} 个差异区间）`
    : `对比通过：${result.matchedSignals} 个信号全部一致`;
  $('wave-ref-range').textContent =
    `参考文件：${result.fileName} · 对比区间 ${formatTimePs(result.startTimePs)} ~ ${formatTimePs(result.endTimePs)}`
    + ` · 当前结束 ${formatTimePs(result.currentEndTimePs)}，参考结束 ${formatTimePs(result.referenceEndTimePs)}`
    + (result.rangeLimited ? '（结束时间不同，仅比较重叠区间）' : '');
  const allToggle = $input('wave-ref-all') as HTMLInputElement;
  allToggle.checked = referenceCompareAll;
  renderReferenceNavStatus(result);

  const tbody = $('wave-ref-rows');
  tbody.replaceChildren();
  for (const item of result.signals) {
    const tr = el('tr', `ref-row ${item.status}`);
    const pathTd = el('td');
    pathTd.append(el('div', 'ref-path', item.displayPath));
    if (item.message) pathTd.append(el('div', 'ref-note', item.message));
    const statusTd = el('td');
    const statusText = item.status === 'match' ? '一致'
      : item.status === 'mismatch' ? '差异'
        : item.status === 'missing' ? '缺失' : '位宽不同';
    statusTd.append(el('span', `ref-badge ${item.status}`, statusText));
    const timeTd = el('td', 'ref-time', item.firstMismatchTimePs !== undefined ? formatTimePs(item.firstMismatchTimePs) : '—');
    const refTd = el('td', 'ref-value', item.status === 'mismatch'
      ? formatCompareValue(item.referenceValue, item.referenceWidth ?? item.currentWidth, item.real) : '—');
    const curTd = el('td', 'ref-value', item.status === 'mismatch'
      ? formatCompareValue(item.currentValue, item.currentWidth, item.real) : '—');
    const countTd = el('td', 'ref-time', item.status === 'mismatch' ? String(item.mismatchCount)
      : item.status === 'match' ? '0' : '—');
    if (item.status === 'mismatch' && item.firstMismatchTimePs !== undefined) {
      const mismatchTime = item.firstMismatchTimePs;
      tr.classList.add('clickable');
      tr.title = '点击将波形光标跳到首次差异时间（必要时自动添加该信号）';
      tr.onclick = () => {
        if (!waveView.addedVars().some(v => v.path === item.path)) waveView.addSignalByPath(item.path);
        waveView.setCursorByTimePs(mismatchTime);
        $dialog('wave-ref-dialog').close();
        showToast(`波形光标已跳到首次差异时间 ${formatTimePs(mismatchTime)}：${item.displayPath}`, 'info');
      };
    }
    tr.append(pathTd, statusTd, timeTd, refTd, curTd, countTd);
    tbody.append(tr);
  }
}

function renderReferenceNavStatus(result: ReferenceComparison | null): void {
  const status = $('wave-ref-nav-status');
  const prev = $button('wave-ref-prev');
  const next = $button('wave-ref-next');
  const count = result?.mismatchEpisodes.length ?? 0;
  prev.disabled = count === 0;
  next.disabled = count === 0;
  status.textContent = result
    ? (count ? `共 ${count} 个差异区间起点，可按时间顺序跳转` : '没有差异区间可跳转')
    : '';
}

function jumpReferenceMismatch(direction: -1 | 1): void {
  if (!referenceVcd || !referenceComparison) {
    showToast('请先加载参考 VCD 并完成对比', 'info');
    return;
  }
  const episodes = referenceComparison.mismatchEpisodes;
  if (!episodes.length) {
    showToast('参考对比没有差异区间可跳转', 'info');
    return;
  }
  const cursorPs = waveView.getCursorTimePs();
  const eps = 1e-6;
  let target = episodes[0];
  if (direction > 0) {
    if (cursorPs !== null) {
      target = episodes.find(item => item.startTimePs > cursorPs + eps) ?? episodes[0];
    }
  } else if (cursorPs === null) {
    target = episodes[episodes.length - 1];
  } else {
    target = [...episodes].reverse().find(item => item.startTimePs < cursorPs - eps) ?? episodes[episodes.length - 1];
  }
  if (!waveView.addedVars().some(v => v.path === target.path)) waveView.addSignalByPath(target.path);
  waveView.setCursorByTimePs(target.startTimePs);
  const index = episodes.indexOf(target) + 1;
  const status = $('wave-ref-nav-status');
  status.textContent = `差异 ${index} / ${episodes.length}：${target.displayPath} @ ${formatTimePs(target.startTimePs)}`;
  showToast(`差异 ${index}/${episodes.length}：${target.displayPath} @ ${formatTimePs(target.startTimePs)}`, 'info');
}

async function persistReferenceVcdPath(filePath: string | null): Promise<void> {
  if (!project) return;
  const nextPath = filePath ?? '';
  if ((project.config.referenceVcd ?? '') === nextPath) return;
  const root = project.root;
  try {
    const updated = await api.saveConfig({ ...project.config, referenceVcd: nextPath });
    if (project && project.root === root) project = updated;
  } catch (error) {
    showToast(`保存参考 VCD 路径失败：${errorText(error)}`, 'error');
  }
}

function showReferenceComparison(options: { openDialog?: boolean; silent?: boolean } = {}): void {
  if (!referenceVcd) return;
  const data = waveView.getVcdData();
  const vars = selectComparisonVars(data, referenceVcd.data, waveView.addedVars(), referenceCompareAll);
  if (!data.vars.length || !vars.length) {
    referenceComparison = null;
    waveView.setMismatchNavigation(0);
    renderReferenceNavStatus(null);
    if (!options.silent) {
      showToast(referenceCompareAll
        ? '当前波形与参考 VCD 中没有可对比的同名信号'
        : '请先向波形区添加至少一个信号，再与参考 VCD 对比', 'error');
    }
    return;
  }
  referenceComparison = compareWaveforms(data, referenceVcd.data, vars, referenceVcd.name);
  renderReferenceDialog(referenceComparison);
  waveView.setMismatchNavigation(referenceComparison.mismatchEpisodes.length);
  const dialog = $dialog('wave-ref-dialog');
  if (options.openDialog !== false && !dialog.open) dialog.showModal();
}

function applyReferenceVcdText(
  name: string,
  text: string,
  filePath?: string,
  options: { persist?: boolean; openDialog?: boolean; notify?: boolean } = {},
): void {
  const data = parseVcdText(text);
  if (!data.headerDone || !data.vars.length) throw new Error('文件中没有有效的 VCD 信号定义');
  referenceVcd = { data, name, ...(filePath ? { path: filePath } : {}) };
  waveView.setReferenceData(data, name);
  if (options.persist !== false) void persistReferenceVcdPath(filePath ?? null);
  if (waveView.hasData()) {
    showReferenceComparison({ openDialog: options.openDialog !== false });
  } else {
    referenceComparison = null;
    waveView.setMismatchNavigation(0);
    renderReferenceNavStatus(null);
  }
  if (options.notify !== false) showToast(`已加载参考 VCD：${name}`, 'success');
}

async function restoreReferenceVcd(root: string, filePath: string): Promise<void> {
  try {
    const file = await api.readReferenceVcd(filePath);
    if (!project || project.root !== root) return;
    applyReferenceVcdText(file.name, file.text, file.path || filePath, {
      persist: false, openDialog: false, notify: false,
    });
    showToast(`已按项目记录恢复参考 VCD：${file.name}`, 'success');
  } catch (error) {
    if (!project || project.root !== root) return;
    showToast(`无法恢复参考 VCD（${filePath}）：${errorText(error)}`, 'error');
  }
}

async function pickWaveformFile(): Promise<void> {
  if (simState === 'compiling' || simState === 'starting' || simState === 'running' || simState === 'stopped') {
    showToast('请先停止仿真，再打开外部波形文件', 'error');
    return;
  }
  let file;
  try {
    file = await api.openWaveformFile();
  } catch (error) {
    showToast(`打开波形文件失败：${errorText(error)}`, 'error');
    return;
  }
  if (!file) return;
  try {
    vcdGeneration += 1;
    vcdOffset = 0;
    referenceComparison = null;
    waveView.setMismatchNavigation(0);
    renderReferenceNavStatus(null);
    await waveView.loadVcdText(file.text);
    if (!waveView.hasData()) throw new Error('文件中没有有效的 VCD 信号定义');
    lastSimTime = waveView.getVcdData().maxTime;
    updateSimTimeLabel();
    setActivePanel('wave');
    if (referenceVcd) showReferenceComparison({ openDialog: false, silent: true });
    showToast(`已打开波形：${file.name}（${file.format.toUpperCase()}）`, 'success');
  } catch (error) {
    lastSimTime = undefined;
    updateSimTimeLabel();
    showToast(`加载波形失败：${errorText(error)}`, 'error');
  }
}

async function pickReferenceVcd(): Promise<void> {
  if (!waveView.hasData()) {
    showToast('请先运行仿真或打开波形文件，再选择参考 VCD', 'error');
    return;
  }
  let file;
  try {
    file = await api.openReferenceVcd();
  } catch (error) {
    showToast(`读取参考波形失败：${errorText(error)}`, 'error');
    return;
  }
  if (!file) return;
  try {
    applyReferenceVcdText(file.name, file.text, file.path);
  } catch (error) {
    showToast(`解析参考波形失败：${errorText(error)}`, 'error');
  }
}

async function loadReferenceVcdFile(file: File): Promise<void> {
  if (!waveView.hasData()) {
    showToast('请先运行仿真或打开波形文件，再导入参考波形', 'error');
    return;
  }
  const format = waveformFormatFromPath(file.name);
  if (!format) {
    showToast(`不支持的波形文件格式：${file.name}（支持 .vcd/.fst/.lxt/.lxt2/.vzt）`, 'error');
    return;
  }
  const rawPath = (file as File & { path?: string }).path;
  const filePath = typeof rawPath === 'string' && (rawPath.startsWith('/') || /^[A-Za-z]:[\\/]/.test(rawPath))
    ? rawPath : undefined;
  try {
    if (format !== 'vcd') {
      if (!filePath) {
        showToast('拖放的 FST/LXT/LXT2/VZT 文件需要通过「参考 VCD」按钮选择（无法获取文件路径进行转换）', 'error');
        return;
      }
      const converted = await api.readReferenceVcd(filePath);
      applyReferenceVcdText(converted.name, converted.text, converted.path || filePath, { persist: true, notify: true });
      return;
    }
    const text = await file.text();
    applyReferenceVcdText(file.name, text, filePath, { persist: true, notify: !!filePath });
    if (!filePath) {
      showToast(`已加载参考 VCD：${file.name}（拖放文件未提供路径，未记录到项目）`, 'info');
    }
  } catch (error) {
    showToast(`加载参考波形失败：${errorText(error)}`, 'error');
  }
}

function waveGroupsKey(): string {
  return `ivstudio.wavegroups.${project?.root ?? ''}`;
}

function readWaveGroups(): Record<string, WaveGroupEntry[]> {
  try {
    const parsed = JSON.parse(localStorage.getItem(waveGroupsKey()) ?? '{}') as unknown;
    return normalizeWaveGroups(parsed);
  } catch {
    return {};
  }
}

function writeWaveGroups(groups: Record<string, WaveGroupEntry[]>): void {
  try { localStorage.setItem(waveGroupsKey(), JSON.stringify(groups)); } catch { /* ignore quota */ }
}

function setWaveGroupStatus(text: string, error = true): void {
  const status = $('wave-group-status');
  status.textContent = text;
  status.style.color = error ? '#ffb3bd' : '#9adfcf';
}

function renderWaveGroupList(): void {
  const list = $('wave-group-list');
  list.replaceChildren();
  const groups = readWaveGroups();
  const sortedEntries = Object.entries(groups).sort(([a], [b]) => a.localeCompare(b));
  if (!sortedEntries.length) {
    list.append(el('div', 'search-empty', '尚未保存信号组'));
    return;
  }
  for (const [name, entries] of sortedEntries) {
    const row = el('div', 'wave-group-row');
    const label = el('span', 'wave-group-name', name);
    label.title = name;
    const meta = el('span', 'wave-group-meta', `${entries.length} 个信号`);
    meta.title = '保存了信号顺序、进制与定宽 HEX 状态';
    const load = el('button', 'btn small', '载入') as HTMLButtonElement;
    load.type = 'button';
    load.onclick = () => {
      const result = waveView.restoreSignals(entries);
      $dialog('wave-groups-dialog').close();
      if (result.added > 0) {
        showToast(`已载入信号组「${name}」：${result.added} 个信号（恢复顺序与进制）` +
          (result.missing ? `，${result.missing} 个在本次波形中未找到` : ''), result.missing ? 'info' : 'success');
      } else {
        showToast(`信号组「${name}」中的信号在当前波形中未找到`, 'error');
      }
    };
    const del = el('button', 'btn small ghost', '删除') as HTMLButtonElement;
    del.type = 'button';
    del.onclick = () => {
      const next = readWaveGroups();
      delete next[name];
      writeWaveGroups(next);
      renderWaveGroupList();
      showToast(`已删除信号组「${name}」`, 'success');
    };
    row.append(label, meta, load, del);
    list.append(row);
  }
}

function saveWaveGroup(): void {
  if (!project) return;
  const input = $input('wave-group-name');
  const name = input.value.trim();
  if (!name) { setWaveGroupStatus('请输入信号组名称'); return; }
  const entries = waveView.signalGroupEntries();
  if (!entries.length) { setWaveGroupStatus('当前波形区没有已添加的信号，无法保存信号组'); return; }
  const groups = readWaveGroups();
  groups[name] = entries;
  writeWaveGroups(groups);
  input.value = '';
  setWaveGroupStatus('', false);
  renderWaveGroupList();
  showToast(`已保存信号组「${name}」（${entries.length} 个信号，含顺序与进制）`, 'success');
}

function openWaveGroupsDialog(): void {
  if (!project) { showToast('请先打开项目', 'error'); return; }
  $input('wave-group-name').value = '';
  setWaveGroupStatus('', false);
  renderWaveGroupList();
  const dialog = $dialog('wave-groups-dialog');
  if (!dialog.open) dialog.showModal();
  $input('wave-group-name').focus();
}

function openWaveAddDialog(): void {
  $input('wave-add-search').value = '';
  renderWaveAddList();
  const dialog = $dialog('wave-add-dialog');
  if (!dialog.open) dialog.showModal();
  $input('wave-add-search').focus();
}

/* ------------------------------------------------------------------ */
/* Command palette / quick open                                        */
/* ------------------------------------------------------------------ */

function runEditorAction(id: string): void {
  if (!editor?.getModel()) {
    showToast('请先打开一个源文件', 'info');
    return;
  }
  const action = editor.getAction(id);
  if (!action) {
    showToast('当前编辑器不支持该操作', 'info');
    return;
  }
  void action.run();
}

function toggleInlayHints(): void {
  inlayHintsEnabled = !inlayHintsEnabled;
  try { localStorage.setItem(INLAY_HINTS_STORAGE_KEY, inlayHintsEnabled ? 'on' : 'off'); } catch { /* ignore */ }
  editor?.updateOptions({
    inlayHints: { enabled: inlayHintsEnabled ? 'on' : 'off', fontSize: 11, padding: true },
  });
  inlayHintsChangeEmitter?.fire();
  showToast(inlayHintsEnabled ? '已开启端口/参数内联提示' : '已关闭端口/参数内联提示', 'success');
}

async function applyCreateFileQuickFix(plan: CreateFileQuickFix): Promise<void> {
  if (!project) {
    showToast('请先打开项目', 'error');
    return;
  }
  if (plan.requiresConfirm) {
    const message = plan.confirmMessage ?? `将在项目中创建 ${plan.targetPath}，是否继续？`;
    if (!window.confirm(message)) return;
  }
  try {
    const next = await api.createFile(plan.targetPath, plan.content);
    project = next;
    projectModules = [...next.modules];
    collapsedDirs.clear();
    renderProject();
    void refreshProjectIndex();
    const opened = await openFile(plan.targetPath, { line: 1 });
    if (opened) showToast(`已创建 ${plan.targetPath}`, 'success');
  } catch (error) {
    showToast(`创建文件失败：${errorText(error)}`, 'error');
  }
}

function runNetlistUiButton(id: string): void {
  if (!netlistController?.hasDesign()) {
    showToast('请先综合生成网表', 'info');
    return;
  }
  const button = document.getElementById(id) as HTMLButtonElement | null;
  if (!button || button.disabled) {
    showToast('当前网表命令不可用', 'info');
    return;
  }
  button.click();
}

function workbenchCommands(): PaletteCommand[] {
  const closeActive = () => {
    if (!activePath) {
      showToast('没有打开的文件标签', 'info');
      return;
    }
    void closeFile(activePath);
  };
  return [
    // 项目与工作台
    {
      id: 'open-project', title: '打开项目目录', category: '项目', shortcut: 'Ctrl+O',
      keywords: ['open project', 'folder', 'workspace'], run: () => { void openProjectFlow(); },
    },
    {
      id: 'new-project', title: '新建项目…', category: '项目', keywords: ['new project', 'template'],
      run: openNewProjectDialog,
    },
    {
      id: 'project-settings', title: '项目设置…', category: '项目', keywords: ['settings', 'config', 'preferences'],
      run: openSettingsDialog,
    },
    {
      id: 'new-verilog-file', title: '新建 Verilog 文件…', category: '项目', keywords: ['new file', 'create file'],
      run: () => openNewFileDialog(),
    },
    {
      id: 'refresh-project', title: '刷新项目与文件树', category: '项目', keywords: ['refresh', 'reload'],
      run: () => { void refreshProject(); },
    },
    {
      id: 'recovery', title: '恢复数据…', category: '项目', keywords: ['recovery', 'autosave', 'restore'],
      run: openRecoveryDialog,
    },
    {
      id: 'search-project', title: '项目内搜索与替换…', category: '项目', shortcut: 'Ctrl+Shift+F',
      keywords: ['search', 'replace', 'find'], run: openSearchDialog,
    },
    {
      id: 'save-file', title: '保存当前文件', category: '项目', shortcut: 'Ctrl+S',
      keywords: ['save', 'write'], run: () => { void saveActive(); },
    },
    {
      id: 'check-project', title: '编译检查', category: '项目', keywords: ['compile', 'check', 'lint', 'build'],
      run: () => { void runCheck(true); },
    },
    {
      id: 'close-tab', title: '关闭当前标签', category: '项目', keywords: ['close file', 'tab'],
      run: closeActive,
    },
    {
      id: 'quick-open', title: '快速打开文件…', category: '导航', shortcut: 'Ctrl+P',
      keywords: ['quick open', 'go to file', 'file'], run: openQuickOpen,
    },
    {
      id: 'command-palette', title: '命令面板', category: '导航', shortcut: 'Ctrl+Shift+P / F1',
      keywords: ['command palette', 'commands'], run: openCommandPalette,
    },
    {
      id: 'nav-back', title: '后退到上一个位置', category: '导航', shortcut: 'Alt+Left',
      keywords: ['back', 'history', 'previous'], run: () => { void navigateNavHistory(-1); },
    },
    {
      id: 'nav-forward', title: '前进到下一个位置', category: '导航', shortcut: 'Alt+Right',
      keywords: ['forward', 'history', 'next'], run: () => { void navigateNavHistory(1); },
    },
    {
      id: 'insert-module-instance', title: '插入模块实例…', category: '编辑',
      keywords: ['module', 'instance', 'instantiate', 'insert module'], run: openModuleInstanceDialog,
    },
    {
      id: 'verible-format-document', title: '使用 Verible 格式化当前文件', category: '编辑',
      shortcut: 'Shift+Alt+F', keywords: ['format', 'formatter', 'verible', '格式化'],
      run: () => { void formatActiveWithVerible(false); },
    },
    {
      id: 'verible-format-selection', title: '格式化选区（Verible）', category: '编辑',
      keywords: ['format', 'selection', 'verible', '格式化', '选区'],
      run: () => { void formatActiveWithVerible(true); },
    },
    {
            id: 'toggle-inlay-hints', title: '切换端口/参数内联提示', category: '编辑',
      keywords: ['inlay hints', 'inline hints', 'port', 'parameter', '内联提示', '参数', '端口'],
      run: toggleInlayHints,
    },
    {
      id: 'docs-copy-current-module', title: '复制当前模块文档(Markdown)', category: '文档',
      keywords: ['docs', 'documentation', 'markdown', 'module', '文档', '模块'],
      run: () => { void copyCurrentModuleDocumentation(); },
    },
    {
      id: 'docs-project', title: '生成项目模块文档…', category: '文档',
      keywords: ['docs', 'documentation', 'markdown', 'project', '文档', '模块'],
      run: () => { void openProjectModuleDocsDialog(); },
    },
    {
      id: 'goto-definition', title: '转到定义', category: '编辑', shortcut: 'F12',
      keywords: ['go to definition', 'definition', 'symbol'], run: () => runEditorAction('editor.action.revealDefinition'),
    },
    {
      id: 'fold-all', title: '折叠全部代码', category: '编辑', keywords: ['fold', 'collapse'],
      run: () => runEditorAction('editor.foldAll'),
    },
    {
      id: 'unfold-all', title: '展开全部代码', category: '编辑', keywords: ['unfold', 'expand'],
      run: () => runEditorAction('editor.unfoldAll'),
    },
    {
      id: 'view-code', title: '切换到代码视图', category: '视图', keywords: ['code', 'editor', 'source'],
      run: () => setView('code'),
    },
    {
      id: 'dependency-graph', title: '查看模块依赖图…', category: '视图', shortcut: 'Ctrl+Alt+D',
      keywords: ['dependency graph', 'dependencies', 'modules', 'imports', '依赖图', '模块依赖图', '循环依赖'],
      run: () => { void openDependencyDialog({ file: activePath ?? undefined }); },
    },
    {
      id: 'view-netlist', title: '切换到网表视图', category: '视图', keywords: ['netlist', 'schematic', 'synthesis'],
      run: () => {
        if (!netlistController?.hasDesign()) { showToast('请先综合生成网表', 'info'); return; }
        setView('netlist');
      },
    },
    {
      id: 'locate-netlist', title: '在网表中定位当前源码', category: '视图',
      keywords: ['netlist', 'locate', 'cross probe', 'source'], run: locateCurrentSourceInNetlist,
    },
    {
      id: 'panel-wave', title: '显示波形面板', category: '面板', keywords: ['wave', 'waveform', 'panel'],
      run: () => setActivePanel('wave'),
    },
    {
      id: 'panel-stimulus', title: '显示激励面板', category: '面板', keywords: ['stimulus', 'testbench', 'panel'],
      run: () => setActivePanel('stimulus'),
    },
    {
      id: 'panel-console', title: '显示控制台', category: '面板', keywords: ['console', 'log', 'output', 'panel'],
      run: () => setActivePanel('console'),
    },
    {
      id: 'panel-problems', title: '显示问题面板', category: '面板', keywords: ['problems', 'diagnostics', 'errors', 'panel'],
      run: () => setActivePanel('problems'),
    },
    // 仿真
    {
      id: 'sim-run', title: '运行仿真', category: '仿真', shortcut: 'F5', keywords: ['run', 'simulate', 'iverilog'],
      run: () => { void runSim(); },
    },
    {
      id: 'sim-pause', title: '暂停仿真', category: '仿真', shortcut: 'F6', keywords: ['pause', 'break', 'debug'],
      run: () => { void pauseSim(); },
    },
    {
      id: 'sim-continue', title: '继续仿真', category: '仿真', shortcut: 'F6', keywords: ['continue', 'resume', 'debug'],
      run: () => { void continueSim(); },
    },
    {
      id: 'sim-step-over', title: '步过', category: '仿真', shortcut: 'F10', keywords: ['step over', 'debug'],
      run: () => { void stepSim('over'); },
    },
    {
      id: 'sim-step-into', title: '步入', category: '仿真', shortcut: 'F11', keywords: ['step into', 'debug'],
      run: () => { void stepSim('into'); },
    },
    {
      id: 'sim-step-out', title: '跳出', category: '仿真', shortcut: 'Shift+F11', keywords: ['step out', 'debug'],
      run: () => { void stepSim('out'); },
    },
    {
      id: 'sim-step-cycle', title: '等待下一时钟沿', category: '仿真', shortcut: 'Shift+F10',
      keywords: ['clock', 'cycle', 'edge', 'debug'], run: () => { void stepCycle(); },
    },
    {
      id: 'sim-stop', title: '停止仿真', category: '仿真', shortcut: 'Shift+F5', keywords: ['stop', 'halt', 'kill'],
      run: () => { void stopSim(); },
    },
    // 激励
    {
      id: 'stim-refresh', title: '激励：读取顶层端口', category: '激励', keywords: ['stimulus', 'ports', 'top'],
      run: () => { setActivePanel('stimulus'); void loadStimulusPorts(); },
    },
    {
      id: 'stim-params', title: '激励：顶层参数覆盖…', category: '激励', keywords: ['stimulus', 'parameter', 'override'],
      run: () => { setActivePanel('stimulus'); openStimParamsDialog(); },
    },
    {
      id: 'stim-checkpoints', title: '激励：输出检查点…', category: '激励', keywords: ['stimulus', 'checkpoint', 'expect', 'output'],
      run: () => { setActivePanel('stimulus'); openStimCheckpointsDialog(); },
    },
    {
      id: 'stim-assertions', title: '激励：断言…', category: '激励', keywords: ['stimulus', 'assertion', 'assert'],
      run: () => { setActivePanel('stimulus'); openStimAssertionsDialog(); },
    },
    {
      id: 'checks-overview', title: '检查与断言总览…', category: '激励',
      keywords: ['checks', 'assertions', 'overview', 'stimulus', '检查', '断言', '总览'],
      run: () => { openChecksOverviewDialog(); },
    },
    {
      id: 'stim-preview', title: '激励：预览生成的 testbench', category: '激励',
      keywords: ['stimulus', 'preview', 'testbench', 'tb'], run: () => { setActivePanel('stimulus'); openTbPreviewDialog(); },
    },
    {
      id: 'stim-export', title: '激励：导出 testbench…', category: '激励',
      keywords: ['stimulus', 'export', 'testbench', 'tb'], run: () => { setActivePanel('stimulus'); openStimulusExportDialog(); },
    },
    {
      id: 'stim-run', title: '激励：生成并运行', category: '激励', keywords: ['stimulus', 'run', 'generate', 'testbench'],
      run: () => { setActivePanel('stimulus'); void runStimulus(); },
    },
    {
      id: 'stim-regression', title: '激励：批量回归', category: '激励', keywords: ['stimulus', 'regression', 'batch'],
      run: () => { setActivePanel('stimulus'); void runRegressionSuite(); },
    },
    // 波形
    {
      id: 'wave-fit', title: '波形：适应视图', category: '波形', keywords: ['wave', 'waveform', 'fit', 'zoom'],
      run: () => waveView.fitView(),
    },
    {
      id: 'wave-zoom-in', title: '波形：放大', category: '波形', keywords: ['wave', 'waveform', 'zoom in'],
      run: () => waveView.zoomIn(),
    },
    {
      id: 'wave-zoom-out', title: '波形：缩小', category: '波形', keywords: ['wave', 'waveform', 'zoom out'],
      run: () => waveView.zoomOut(),
    },
    {
      id: 'wave-prev-transition', title: '波形：上一跳变', category: '波形', keywords: ['wave', 'transition', 'previous'],
      run: () => { setActivePanel('wave'); waveView.jumpPrevTransition(); },
    },
    {
      id: 'wave-next-transition', title: '波形：下一跳变', category: '波形', keywords: ['wave', 'transition', 'next'],
      run: () => { setActivePanel('wave'); waveView.jumpNextTransition(); },
    },
    {
      id: 'wave-full-width', title: '波形：切换定宽 HEX', category: '波形', keywords: ['wave', 'hex', 'full width', 'padding'],
      run: () => waveView.toggleFullWidth(),
    },
    {
      id: 'wave-clear-markers', title: '波形：清除时间标记', category: '波形', keywords: ['wave', 'marker', 'clear'],
      run: () => waveView.clearAllMarkers(),
    },
    {
      id: 'wave-add-signal', title: '波形：添加信号…', category: '波形', keywords: ['wave', 'add signal', 'signal'],
      run: () => { setActivePanel('wave'); openWaveAddDialog(); },
    },
    {
      id: 'wave-groups', title: '波形：信号组…', category: '波形', keywords: ['wave', 'groups', 'signals'],
      run: openWaveGroupsDialog,
    },
    {
      id: 'wave-open', title: '波形：打开外部波形文件…', category: '波形', keywords: ['wave', 'open', 'file', 'fst', 'lxt', 'lxt2', 'vzt', 'vcd'],
      run: () => { setActivePanel('wave'); void pickWaveformFile(); },
    },
    {
      id: 'wave-reference', title: '波形：参考 VCD 对比…', category: '波形', keywords: ['wave', 'reference', 'compare', 'vcd', 'fst', 'lxt', 'lxt2', 'vzt'],
      run: () => {
        setActivePanel('wave');
        if (referenceVcd) showReferenceComparison();
        else void pickReferenceVcd();
      },
    },
    {
      id: 'wave-prev-mismatch', title: '波形：上一处参考差异', category: '波形', keywords: ['wave', 'mismatch', 'previous', 'diff'],
      run: () => jumpReferenceMismatch(-1),
    },
    {
      id: 'wave-next-mismatch', title: '波形：下一处参考差异', category: '波形', keywords: ['wave', 'mismatch', 'next', 'diff'],
      run: () => jumpReferenceMismatch(1),
    },
    {
      id: 'wave-export-csv', title: '波形：导出 CSV', category: '波形', keywords: ['wave', 'export', 'csv'],
      run: () => { void exportWaveformCsv(); },
    },
    {
      id: 'wave-export-png', title: '波形：导出 PNG', category: '波形', keywords: ['wave', 'export', 'png', 'image'],
      run: () => { void exportWaveformPng(); },
    },
    // 网表
    {
      id: 'netlist-fit', title: '网表：适应视图', category: '网表', keywords: ['netlist', 'fit', 'zoom'],
      run: () => runNetlistUiButton('netlist-fit'),
    },
    {
      id: 'netlist-zoom-in', title: '网表：放大', category: '网表', keywords: ['netlist', 'zoom in'],
      run: () => runNetlistUiButton('netlist-zoom-in'),
    },
    {
      id: 'netlist-zoom-out', title: '网表：缩小', category: '网表', keywords: ['netlist', 'zoom out'],
      run: () => runNetlistUiButton('netlist-zoom-out'),
    },
    {
      id: 'netlist-critical', title: '网表：切换关键路径高亮', category: '网表',
      keywords: ['netlist', 'critical path', 'timing'], run: () => runNetlistUiButton('netlist-critical'),
    },
    {
      id: 'netlist-timing', title: '网表：时序与关键路径设置…', category: '网表',
      keywords: ['netlist', 'timing', 'delay', 'clock'], run: () => runNetlistUiButton('netlist-timing'),
    },
    {
      id: 'netlist-palette', title: '网表：配色…', category: '网表', keywords: ['netlist', 'palette', 'colors'],
      run: () => runNetlistUiButton('netlist-palette'),
    },
    {
      id: 'netlist-stimulus', title: '网表：载入激励到 QIS', category: '网表',
      keywords: ['netlist', 'qis', 'stimulus', 'load'], run: () => runNetlistUiButton('netlist-stimulus'),
    },
  ];
}

function appendHighlighted(parent: HTMLElement, text: string, positions: number[]): void {
  if (!positions.length) {
    parent.append(document.createTextNode(text));
    return;
  }
  const set = new Set(positions);
  let cursor = 0;
  while (cursor < text.length) {
    const start = cursor;
    const matched = set.has(cursor);
    while (cursor < text.length && set.has(cursor) === matched) cursor += 1;
    const chunk = text.slice(start, cursor);
    if (matched) parent.append(el('mark', 'cmd-mark', chunk));
    else parent.append(document.createTextNode(chunk));
  }
}

function currentCmdQuery(): string {
  return $input('cmd-input').value;
}

function refreshCmdItems(): void {
  const query = currentCmdQuery();
  if (cmdMode === 'command') {
    const commands = workbenchCommands();
    const filtered = fuzzyFilter(commands, query, item => [item.title, item.category, ...(item.keywords ?? [])]);
    cmdItems = filtered.map(({ item, positions }) => ({
      id: item.id,
      title: item.title,
      detail: item.category,
      shortcut: item.shortcut,
      positions,
      run: item.run,
    }));
  } else {
    const files = project?.verilogFiles ?? [];
    const ranked = filterQuickOpenFiles(files, query, recentOpenedFiles);
    cmdItems = ranked.map(file => ({
      id: `file:${file.path}`,
      title: file.path,
      detail: file.recent ? '最近打开' : '',
      positions: file.positions,
      run: () => { openQuickFile(file); },
    }));
  }
  cmdSelected = cmdItems.length ? clamp(cmdSelected, 0, cmdItems.length - 1) : 0;
  renderCmdList();
}

function renderCmdList(): void {
  const list = $('cmd-list');
  list.replaceChildren();
  const status = $('cmd-status');
  if (!cmdItems.length) {
    list.append(el('div', 'command-empty', cmdMode === 'command' ? '没有匹配的命令' : '没有匹配的项目文件'));
    status.textContent = '0 项';
    return;
  }
  status.textContent = cmdMode === 'command'
    ? `${cmdItems.length} 个命令`
    : `项目文件 ${project?.verilogFiles.length ?? 0} 个 · 按匹配与最近打开排序`;
  cmdItems.forEach((item, index) => {
    const row = el('button', 'command-row' + (index === cmdSelected ? ' selected' : '')) as HTMLButtonElement;
    row.type = 'button';
    row.setAttribute('role', 'option');
    row.setAttribute('aria-selected', String(index === cmdSelected));
    row.title = item.title;
    const main = el('span', 'command-row-title');
    appendHighlighted(main, item.title, item.positions);
    row.append(main);
    if (item.detail) row.append(el('span', 'command-row-detail', item.detail));
    if (item.shortcut) row.append(el('kbd', 'command-row-shortcut', item.shortcut));
    row.onmouseenter = () => {
      if (cmdSelected === index) return;
      cmdSelected = index;
      updateCmdSelection(false);
    };
    row.onclick = () => executeCmdItem(index);
    list.append(row);
  });
}

function updateCmdSelection(scroll = true): void {
  const rows = [...$('cmd-list').querySelectorAll<HTMLButtonElement>('.command-row')];
  rows.forEach((row, index) => {
    const selected = index === cmdSelected;
    row.classList.toggle('selected', selected);
    row.setAttribute('aria-selected', String(selected));
    if (selected && scroll) row.scrollIntoView({ block: 'nearest' });
  });
}

function executeCmdItem(index: number): void {
  const item = cmdItems[index];
  if (!item) return;
  const dialog = $dialog('cmd-dialog');
  if (dialog.open) dialog.close();
  try {
    item.run();
  } catch (error) {
    showToast(`执行命令失败：${errorText(error)}`, 'error');
  }
}

function openCmdOverlay(mode: 'command' | 'quick'): void {
  cmdMode = mode;
  const dialog = $dialog('cmd-dialog');
  const input = $input('cmd-input');
  $('cmd-title').textContent = mode === 'command' ? '命令面板' : '快速打开文件';
  $('cmd-mode-hint').textContent = mode === 'command' ? 'Ctrl+Shift+P / F1' : 'Ctrl+P';
  input.placeholder = mode === 'command'
    ? '输入命令名称（中文/English）…'
    : '输入文件名或路径筛选项目文件…';
  input.value = '';
  cmdSelected = 0;
  if (!dialog.open) dialog.showModal();
  refreshCmdItems();
  input.focus();
}

function openCommandPalette(): void {
  openCmdOverlay('command');
}

function openQuickOpen(): void {
  if (!project) {
    showToast('请先打开项目', 'error');
    return;
  }
  openCmdOverlay('quick');
}

function openQuickFile(file: QuickOpenFile): void {
  if (!project || !project.verilogFiles.includes(file.path)) {
    showToast(`文件不在项目中：${file.path}`, 'error');
    return;
  }
  if (viewMode === 'netlist') setView('code');
  void openFile(file.path);
}

function bindCommandPalette(): void {
  const dialog = $dialog('cmd-dialog');
  const input = $input('cmd-input');
  $('cmd-close').onclick = () => dialog.close();
  dialog.addEventListener('click', event => {
    if (event.target === dialog) dialog.close();
  });
  input.addEventListener('input', () => {
    cmdSelected = 0;
    refreshCmdItems();
  });
  input.addEventListener('keydown', event => {
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      if (!cmdItems.length) return;
      cmdSelected = (cmdSelected + 1) % cmdItems.length;
      updateCmdSelection(true);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      if (!cmdItems.length) return;
      cmdSelected = (cmdSelected - 1 + cmdItems.length) % cmdItems.length;
      updateCmdSelection(true);
    } else if (event.key === 'Enter') {
      event.preventDefault();
      if (cmdItems.length) executeCmdItem(cmdSelected);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      dialog.close();
    }
  });
}

/* ------------------------------------------------------------------ */
/* Checks & assertions overview                                        */
/* ------------------------------------------------------------------ */

function updateChecksOverviewTabs(): void {
  document.querySelectorAll<HTMLButtonElement>('#checks-tabs .checks-tab').forEach(tab => {
    const active = tab.dataset.checksCat === checksOverviewCategory;
    tab.classList.toggle('active', active);
    tab.setAttribute('aria-selected', String(active));
  });
}

function renderChecksOverview(): void {
  const list = document.getElementById('checks-overview-list');
  const summaryBox = document.getElementById('checks-overview-summary');
  if (!list || !summaryBox) return;
  updateChecksOverviewTabs();
  list.replaceChildren();
  if (checksOverviewLoading) {
    summaryBox.className = 'ref-summary';
    summaryBox.textContent = '正在扫描项目 stimulus/*.ivstim 检查与断言…';
    list.append(el('div', 'netlist-empty', '正在读取激励文件…'));
    return;
  }
  if (checksOverviewError) {
    summaryBox.className = 'ref-summary bad';
    summaryBox.textContent = checksOverviewError;
    list.append(el('div', 'netlist-empty', checksOverviewError));
    return;
  }
  const counts = checksOverviewCounts(checksOverviews);
  const filtered = filterStimulusSummaries(checksOverviews, {
    query: checksOverviewQuery,
    category: checksOverviewCategory,
  });
  const filtersActive = checksOverviewQuery.trim() !== '' || checksOverviewCategory !== 'all';
  summaryBox.className = `ref-summary${checksOverviews.length && !counts.warnings ? ' ok' : ''}`;
  const summaryParts = [
    `共 ${counts.files} 个激励文件`,
    `${counts.tops} 个顶层`,
    `最终期望 ${counts.expect} 项`,
    `检查点 ${counts.checkpoints} 项`,
    `断言 ${counts.assertions} 项`,
  ];
  if (counts.warnings) summaryParts.push(`解析警告 ${counts.warnings} 条`);
  if (filtersActive) summaryParts.push(`当前显示 ${filtered.length}/${counts.files} 个文件`);
  summaryBox.textContent = summaryParts.join(' · ');
  if (!checksOverviews.length) {
    list.append(el('div', 'netlist-empty', '项目 stimulus 目录中没有 .ivstim 激励文件'));
    return;
  }
  if (!filtered.length) {
    list.append(el('div', 'netlist-empty', '没有匹配的检查或断言'));
    return;
  }
  const originals = new Map(checksOverviews.map(item => [item.file, item] as const));
  for (const summary of filtered) {
    const original = originals.get(summary.file) ?? summary;
    const group = el('div', 'checks-group');
    const head = el('div', 'checks-group-head');
    const fileButton = el('button', 'checks-file-link', original.file) as HTMLButtonElement;
    fileButton.type = 'button';
    fileButton.title = `在激励页打开顶层 ${original.top}`;
    fileButton.onclick = () => { void openChecksOverviewStimulus(original); };
    head.append(fileButton);
    head.append(el('span', 'checks-top', `顶层 ${original.top}`));
    head.append(el('span', 'checks-stop', `结束 ${formatNs(original.stopTime)} ns`));
    head.append(el('span', 'checks-counts', `期望 ${original.expect.length} · 检查点 ${original.checks.length} · 断言 ${original.assertions.length}`));
    const openButton = el('button', 'regression-open checks-open', '在激励页打开') as HTMLButtonElement;
    openButton.type = 'button';
    openButton.title = `切换到激励页并载入顶层 ${original.top}`;
    openButton.onclick = () => { void openChecksOverviewStimulus(original); };
    head.append(openButton);
    group.append(head);
    if (summary.warnings.length) {
      const warningBox = el('div', 'checks-warnings');
      for (const warning of summary.warnings) warningBox.append(el('div', 'checks-warning', `⚠ ${warning}`));
      group.append(warningBox);
    }
    let rowCount = 0;
    for (const entry of summary.expect) {
      rowCount += 1;
      const row = el('button', 'checks-row check-expect') as HTMLButtonElement;
      row.type = 'button';
      row.title = `在激励页打开顶层 ${original.top} 并定位端口 ${entry.port}`;
      row.append(el('span', 'checks-kind expect', '最终期望'));
      row.append(el('span', 'checks-name mono', entry.port));
      row.append(el('span', 'checks-value mono', entry.value));
      row.onclick = () => { void openChecksOverviewStimulus(original, entry.port); };
      group.append(row);
    }
    for (const entry of summary.checks) {
      rowCount += 1;
      const row = el('button', 'checks-row check-checkpoint') as HTMLButtonElement;
      row.type = 'button';
      row.title = `在激励页打开顶层 ${original.top} 并定位端口 ${entry.port}`;
      row.append(el('span', 'checks-kind checkpoint', '检查点'));
      row.append(el('span', 'checks-time mono', `${formatNs(entry.time)} ns`));
      row.append(el('span', 'checks-name mono', entry.port));
      row.append(el('span', 'checks-value mono', entry.expected));
      row.onclick = () => { void openChecksOverviewStimulus(original, entry.port); };
      group.append(row);
    }
    for (const entry of summary.assertions) {
      rowCount += 1;
      const row = el('button', 'checks-row check-assertion') as HTMLButtonElement;
      row.type = 'button';
      row.title = `在激励页打开顶层 ${original.top} 并定位信号 ${entry.signal}`;
      row.append(el('span', 'checks-kind assertion', '断言'));
      row.append(el('span', 'checks-time mono', `${formatNs(entry.time)} ns`));
      row.append(el('span', 'checks-name mono', entry.signal));
      row.append(el('span', 'checks-value mono', `${entry.op} ${entry.value}`));
      row.onclick = () => { void openChecksOverviewStimulus(original, entry.signal); };
      group.append(row);
    }
    if (!rowCount) group.append(el('div', 'checks-empty-row', '当前筛选下该文件没有匹配条目'));
    list.append(group);
  }
}

async function refreshChecksOverview(): Promise<void> {
  if (!project) {
    checksOverviews = [];
    checksOverviewError = '请先打开项目';
    checksOverviewLoading = false;
    renderChecksOverview();
    return;
  }
  checksOverviewLoading = true;
  checksOverviewError = '';
  renderChecksOverview();
  try {
    const result = await api.listStimulusChecks();
    if (!result.ok) {
      checksOverviews = [];
      checksOverviewError = result.error ?? '读取检查与断言失败';
    } else {
      checksOverviews = result.summaries ?? [];
    }
  } catch (error) {
    checksOverviews = [];
    checksOverviewError = `读取检查与断言失败：${errorText(error)}`;
  } finally {
    checksOverviewLoading = false;
    renderChecksOverview();
  }
}

function openChecksOverviewDialog(): void {
  if (!project) {
    showToast('请先打开项目', 'error');
    return;
  }
  checksOverviewCategory = 'all';
  checksOverviewQuery = '';
  const input = document.getElementById('checks-search') as HTMLInputElement | null;
  if (input) input.value = '';
  const dialog = $dialog('checks-overview-dialog');
  if (!dialog.open) dialog.showModal();
  void refreshChecksOverview();
}

async function openChecksOverviewStimulus(summary: StimulusFileSummary, focusName?: string): Promise<void> {
  if (!project) return;
  if (!project.modules.includes(summary.top)) {
    showToast(`顶层模块 ${summary.top} 不在当前项目中，无法在激励页打开`, 'error');
    return;
  }
  const dialog = $dialog('checks-overview-dialog');
  if (dialog.open) dialog.close();
  const select = $select('stim-top');
  if (![...select.options].some(opt => opt.value === summary.top)) syncStimTopOptions();
  const sameTop = select.value === summary.top;
  stimPendingFocus = focusName ?? null;
  if (!sameTop) {
    select.value = summary.top;
    select.dispatchEvent(new Event('change'));
  }
  setActivePanel('stimulus');
  // Selecting the top or showing the stimulus panel may already have started
  // an async port load; keep stimPendingFocus so that load can consume it.
  if (stimBusy) return;
  if (stimLoadedTop !== summary.top || !stimModel || !stimPorts.length) {
    await loadStimulusPorts();
  } else if (focusName) {
    if (stimPorts.some(port => port.name === focusName)) {
      stimSelected = focusName;
      renderStimSignals();
      renderStimEditor();
    }
    stimPendingFocus = null;
  }
}

function bindChecksOverviewDialog(): void {
  const dialog = $dialog('checks-overview-dialog');
  const close = () => dialog.close();
  $('checks-overview-close').addEventListener('click', close);
  $('checks-overview-ok').addEventListener('click', close);
  $('checks-refresh').addEventListener('click', () => { void refreshChecksOverview(); });
  const search = document.getElementById('checks-search') as HTMLInputElement | null;
  search?.addEventListener('input', () => {
    checksOverviewQuery = search.value;
    renderChecksOverview();
  });
  $('checks-tabs').addEventListener('click', event => {
    const target = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('.checks-tab');
    if (!target) return;
    const category = target.dataset.checksCat;
    if (category !== 'all' && category !== 'expect' && category !== 'checkpoint' && category !== 'assertion') return;
    checksOverviewCategory = category;
    renderChecksOverview();
  });
}

/* ------------------------------------------------------------------ */
/* Module documentation (Markdown + header comment)                    */
/* ------------------------------------------------------------------ */

function moduleAtEditorForDocs(): ModuleInfo | null {
  if (!activePath || !editor?.getModel() || !docs.has(activePath)) return null;
  rebuildIndexNow();
  const modules = [...verilogIndex.modules.values()]
    .filter(mod => mod.file === activePath)
    .sort((a, b) => a.line - b.line);
  if (!modules.length) return null;
  const position = editor.getPosition();
  if (position) {
    const hit = moduleAtPosition(verilogIndex, activePath, position.lineNumber);
    if (hit) return hit;
    const next = modules.find(mod => mod.line >= position.lineNumber);
    if (next) return next;
  }
  return modules[0] ?? null;
}

async function ensureProjectIndexForDocs(): Promise<void> {
  if (project && project.verilogFiles.length && indexTexts.size === 0) {
    await refreshProjectIndex();
  }
  rebuildIndexNow();
}

function showModuleDocsDialog(title: string, text: string, note: string): void {
  $('module-docs-title').textContent = title;
  $('module-docs-note').textContent = note;
  const textarea = $textarea('module-docs-text');
  textarea.value = text;
  const dialog = $dialog('module-docs-dialog');
  if (!dialog.open) dialog.showModal();
  textarea.focus();
  textarea.setSelectionRange(0, 0);
  textarea.scrollTop = 0;
}

async function copyCurrentModuleDocumentation(): Promise<void> {
  if (!project) {
    showToast('请先打开项目', 'error');
    return;
  }
  if (!activePath || !editor?.getModel()) {
    showToast('请先打开一个 Verilog 源文件', 'info');
    return;
  }
  await ensureProjectIndexForDocs();
  const mod = moduleAtEditorForDocs();
  if (!mod) {
    showToast('当前文件中没有已索引的模块', 'error');
    return;
  }
  const doc = collectModuleDoc(verilogIndex, mod.name);
  if (!doc) {
    showToast(`未能在索引中找到模块 ${mod.name}`, 'error');
    return;
  }
  const ok = await copyToClipboard(renderModuleMarkdown(doc));
  showToast(ok ? `已复制模块 ${mod.name} 的 Markdown 文档` : '复制失败：无法访问剪贴板', ok ? 'success' : 'error');
}

async function openProjectModuleDocsDialog(): Promise<void> {
  if (!project) {
    showToast('请先打开项目', 'error');
    return;
  }
  await ensureProjectIndexForDocs();
  const count = verilogIndex.modules.size;
  if (!count) {
    showToast('项目中没有已索引的模块', 'info');
    return;
  }
  const markdown = renderProjectMarkdown(verilogIndex);
  showModuleDocsDialog(
    '项目模块文档',
    markdown,
    `已根据项目索引生成 ${count} 个模块的 Markdown 文档（端口、参数与实例）。可直接编辑、复制或导出。`,
  );
}

async function insertModuleHeaderCommentAction(): Promise<void> {
  if (!activePath || !editor?.getModel()) {
    showToast('请先打开一个 Verilog 源文件', 'info');
    return;
  }
  await ensureProjectIndexForDocs();
  const mod = moduleAtEditorForDocs();
  if (!mod) {
    showToast('光标所在文件中没有已索引的模块', 'error');
    return;
  }
  const doc = collectModuleDoc(verilogIndex, mod.name);
  const model = editor.getModel();
  if (!doc || !model) return;
  const header = generateModuleHeaderComment(doc);
  const lineNumber = clamp(mod.line, 1, model.getLineCount());
  editor.pushUndoStop();
  editor.executeEdits('ivstudio.insertModuleHeaderComment', [{
    range: new monaco.Range(lineNumber, 1, lineNumber, 1),
    text: header + '\n',
    forceMoveMarkers: true,
  }]);
  editor.pushUndoStop();
  const insertedLines = header.split('\n').length;
  editor.setPosition({ lineNumber: Math.min(model.getLineCount(), lineNumber + insertedLines), column: 1 });
  showToast(`已在模块 ${mod.name} 前插入头注释`, 'success');
}

function bindModuleDocsDialog(): void {
  const dialog = $dialog('module-docs-dialog');
  const close = () => dialog.close();
  $('module-docs-close').addEventListener('click', close);
  $('module-docs-ok').addEventListener('click', close);
  $('module-docs-copy').addEventListener('click', () => {
    const text = $textarea('module-docs-text').value;
    if (!text.trim()) {
      showToast('没有可复制的文档内容', 'info');
      return;
    }
    void copyToClipboard(text).then(ok => {
      showToast(ok ? '已复制模块文档 Markdown' : '复制失败：无法访问剪贴板', ok ? 'success' : 'error');
    });
  });
  $('module-docs-save-as').addEventListener('click', () => {
    const text = $textarea('module-docs-text').value;
    if (!text.trim()) {
      showToast('没有可导出的文档内容', 'info');
      return;
    }
    void api.saveFile({
      title: '导出模块文档',
      defaultPath: 'modules.md',
      filters: [{ name: 'Markdown 文件', extensions: ['md'] }],
      text,
    }).then(saved => {
      if (saved) showToast(`已导出模块文档：${saved}`, 'success');
    }).catch(error => {
      showToast(`导出模块文档失败：${errorText(error)}`, 'error');
    });
  });
  $('module-docs-export-project').addEventListener('click', () => {
    if (!project) {
      showToast('请先打开项目', 'error');
      return;
    }
    const text = $textarea('module-docs-text').value;
    if (!text.trim()) {
      showToast('没有可导出的文档内容', 'info');
      return;
    }
    if (!window.confirm('将模块文档写入项目文件 docs/modules.md？\n若文件已存在将被覆盖。')) return;
    const payload = text.endsWith('\n') ? text : text + '\n';
    void api.writeFile('docs/modules.md', payload).then(() => {
      showToast('已写入项目文件 docs/modules.md', 'success');
    }).catch(error => {
      showToast(`写入 docs/modules.md 失败：${errorText(error)}`, 'error');
    });
  });
}

/* ------------------------------------------------------------------ */
/* Module instantiation assistant                                      */
/* ------------------------------------------------------------------ */

function renderModuleInstanceParameters(): void {
  const host = $('inst-params');
  host.replaceChildren();
  const params = moduleInstanceTarget?.signature?.parameters ?? [];
  if (!params.length) {
    host.append(el('div', 'dialog-note', '该模块没有可覆盖的 parameter。'));
    return;
  }
  for (const param of params) {
    const row = el('label', 'inst-param-row');
    row.append(el('span', 'inst-param-name mono', param.name));
    row.append(el('span', 'inst-param-default', `默认：${param.defaultValue ?? '（未索引到默认值）'}`));
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'text-input mono inst-param-input';
    input.dataset.param = param.name;
    input.autocomplete = 'off';
    input.spellcheck = false;
    input.placeholder = param.defaultValue ? `覆盖值（默认 ${param.defaultValue}）` : '覆盖值';
    input.addEventListener('input', updateModuleInstancePreview);
    row.append(input);
    host.append(row);
  }
}

function collectInstanceParameterOverrides(): Record<string, string> {
  const overrides: Record<string, string> = {};
  document.querySelectorAll<HTMLInputElement>('#inst-params input[data-param]').forEach(input => {
    const name = input.dataset.param ?? '';
    const value = input.value.trim();
    if (name && value) overrides[name] = value;
  });
  return overrides;
}

function moduleInstanceIndent(line: number): string {
  const model = editor?.getModel();
  if (!model) return '';
  const safeLine = clamp(line, 1, model.getLineCount());
  return /^\s*/.exec(model.getLineContent(safeLine))?.[0] ?? '';
}

function updateModuleInstancePreview(): void {
  if (!moduleInstanceTarget) return;
  const signature = moduleInstanceTarget.signature;
  const preview = $('inst-preview');
  const error = $('inst-error');
  const submit = $button('module-inst-insert');
  if (!signature) {
    preview.textContent = '';
    error.textContent = '未在项目索引中找到所选模块的端口/参数信息';
    submit.disabled = true;
    return;
  }
  const instanceName = $input('inst-name').value.trim();
  let message = '';
  if (!instanceName) message = '请输入实例名';
  else if (!isValidIdentifier(instanceName)) message = '实例名必须是合法的 Verilog 标识符（字母/下划线开头，不能是关键字）';
  error.textContent = message;
  submit.disabled = Boolean(message);
  const style: InstanceConnectionStyle = $select('inst-style').value === 'auto' ? 'auto' : 'named';
  preview.textContent = generateModuleInstance(signature, {
    instanceName: instanceName || `u_${signature.name}`,
    style,
    availableSignals: moduleInstanceTarget.signals,
    parameterOverrides: collectInstanceParameterOverrides(),
    indent: moduleInstanceIndent(moduleInstanceTarget.line),
  });
}

function resetModuleInstanceForSelectedModule(): void {
  if (!moduleInstanceTarget) return;
  const moduleName = $select('inst-module').value;
  moduleInstanceTarget.signature = moduleSignatureFromIndex(verilogIndex, moduleName);
  $input('inst-name').value = moduleName ? `u_${moduleName}` : '';
  renderModuleInstanceParameters();
  updateModuleInstancePreview();
}

function openModuleInstanceDialog(): void {
  if (!project) {
    showToast('请先打开项目', 'error');
    return;
  }
  if (!activePath || !editor?.getModel()) {
    showToast('请先在编辑器中打开一个源文件', 'error');
    return;
  }
  rebuildIndexNow();
  const position = editor.getPosition() ?? { lineNumber: 1, column: 1 };
  const currentModule = moduleAtPosition(verilogIndex, activePath, position.lineNumber);
  const currentName = currentModule?.name ?? '';
  const candidates = [...new Set(project.modules)]
    .filter(name => name !== currentName)
    .sort((a, b) => a.localeCompare(b));
  if (!candidates.length) {
    showToast('项目中没有其他可实例化的模块', 'error');
    return;
  }
  moduleInstanceTarget = {
    file: activePath,
    line: position.lineNumber,
    column: position.column,
    moduleName: currentName,
    signature: null,
    signals: currentName ? moduleSignalNames(verilogIndex, currentName) : [],
  };
  const select = $select('inst-module');
  select.replaceChildren();
  for (const name of candidates) {
    const option = document.createElement('option');
    option.value = name;
    option.textContent = name;
    select.append(option);
  }
  select.value = candidates[0];
  $select('inst-style').value = 'named';
  $input('inst-name').value = '';
  $('inst-error').textContent = '';
  $('inst-context').textContent = currentName
    ? `当前模块：${currentName} · 自动匹配可用信号 ${moduleInstanceTarget.signals.length} 个；插入位置：第 ${position.lineNumber} 行`
    : `未识别到当前模块；自动匹配将全部留空。插入位置：第 ${position.lineNumber} 行`;
  resetModuleInstanceForSelectedModule();
  const dialog = $dialog('module-inst-dialog');
  if (!dialog.open) dialog.showModal();
  select.focus();
}

function submitModuleInstanceDialog(event: Event): void {
  event.preventDefault();
  if (!moduleInstanceTarget || !activePath) return;
  const target = moduleInstanceTarget;
  if (target.file !== activePath) {
    $('inst-error').textContent = '当前编辑文件已变化，请关闭对话框后重新打开';
    return;
  }
  const model = editor.getModel();
  const signature = target.signature;
  if (!model || !signature) return;
  const instanceName = $input('inst-name').value.trim();
  if (!instanceName || !isValidIdentifier(instanceName)) {
    updateModuleInstancePreview();
    return;
  }
  const style: InstanceConnectionStyle = $select('inst-style').value === 'auto' ? 'auto' : 'named';
  const line = clamp(target.line, 1, model.getLineCount());
  const column = clamp(target.column, 1, model.getLineMaxColumn(line));
  const snippet = generateModuleInstance(signature, {
    instanceName,
    style,
    availableSignals: target.signals,
    parameterOverrides: collectInstanceParameterOverrides(),
    indent: moduleInstanceIndent(line),
  }).replace(/\n/g, model.getEOL());
  const range = new monaco.Range(line, column, line, column);
  editor.executeEdits('ivstudio.insertModuleInstance', [{ range, text: snippet, forceMoveMarkers: true }]);
  $dialog('module-inst-dialog').close();
  moduleInstanceTarget = null;
  setView('code');
  const endLine = line + snippet.split(/\r?\n/).length - 1;
  editor.revealLineInCenterIfOutsideViewport(endLine, monaco.editor.ScrollType.Smooth);
  editor.focus();
  showToast(`已插入模块 ${signature.name} 实例 ${instanceName}`, 'success');
}

function bindModuleInstanceDialog(): void {
  const close = () => {
    $dialog('module-inst-dialog').close();
    moduleInstanceTarget = null;
  };
  $('module-inst-close').onclick = close;
  $('module-inst-cancel').onclick = close;
  $select('inst-module').addEventListener('change', resetModuleInstanceForSelectedModule);
  $select('inst-style').addEventListener('change', updateModuleInstancePreview);
  $input('inst-name').addEventListener('input', updateModuleInstancePreview);
  $('module-inst-form').addEventListener('submit', submitModuleInstanceDialog);
}

/* ------------------------------------------------------------------ */
/* DOM bindings                                                        */
/* ------------------------------------------------------------------ */

function bindDialogs(): void {
  $('param-close').addEventListener('click', () => $dialog('param-dialog').close());
  $('param-cancel').addEventListener('click', () => $dialog('param-dialog').close());
  $('param-form').addEventListener('submit', event => { void saveStimParamsDialog(event); });
  $('checkpoint-close').addEventListener('click', () => $dialog('checkpoint-dialog').close());
  $('checkpoint-cancel').addEventListener('click', () => $dialog('checkpoint-dialog').close());
  $('checkpoint-add').addEventListener('click', () => addCheckpointRow());
  $('checkpoint-form').addEventListener('submit', event => saveStimCheckpointsDialog(event));
  $('regression-close').addEventListener('click', () => $dialog('regression-dialog').close());
  $('regression-ok').addEventListener('click', () => $dialog('regression-dialog').close());
  $('regression-copy').addEventListener('click', () => {
    if (!regressionResult) return;
    void copyToClipboard(regressionReportText(regressionResult)).then(ok => {
      showToast(ok ? '已复制回归报告' : '复制失败：无法访问剪贴板', ok ? 'success' : 'error');
    });
  });
  $('search-close').addEventListener('click', () => $dialog('search-dialog').close());
  $('search-cancel').addEventListener('click', () => $dialog('search-dialog').close());
  $('search-run').addEventListener('click', () => { void runProjectSearch(); });
  $('search-replace-all').addEventListener('click', () => { void replaceAllInProject(); });
  $('search-preview-btn').addEventListener('click', () => { void previewReplaceInProject(); });
  $('search-preview-apply').addEventListener('click', () => { void replaceAllInProject(true); });
  $('search-preview-clear').addEventListener('click', () => { clearReplacePreview(); });
  $('search-query').addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); void runProjectSearch(); }
  });
  $('search-replace').addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); void replaceAllInProject(); }
  });
  $('settings-close').addEventListener('click', () => $dialog('settings-dialog').close());
  $('settings-cancel').addEventListener('click', () => $dialog('settings-dialog').close());
  $('settings-form').addEventListener('submit', event => { void saveSettingsDialog(event); });

  $('newfile-close').addEventListener('click', () => $dialog('newfile-dialog').close());
  $('newfile-cancel').addEventListener('click', () => $dialog('newfile-dialog').close());
  $('newfile-form').addEventListener('submit', event => { void createNewFile(event); });

  $('wave-add-close').addEventListener('click', () => $dialog('wave-add-dialog').close());
  $('wave-groups-close').addEventListener('click', () => $dialog('wave-groups-dialog').close());
  $('wave-groups-ok').addEventListener('click', () => $dialog('wave-groups-dialog').close());
  $('wave-group-save').addEventListener('click', saveWaveGroup);
  $('wave-group-name').addEventListener('keydown', event => {
    if (event.key === 'Enter') { event.preventDefault(); saveWaveGroup(); }
  });
  $('wave-group-sort').addEventListener('click', () => {
    if (!waveView.addedVars().length) {
      setWaveGroupStatus('当前波形区没有已添加的信号');
      return;
    }
    waveView.sortSignalsByName();
    setWaveGroupStatus('', false);
    showToast('已按信号名排序当前波形信号', 'success');
  });
  $input('wave-add-search').addEventListener('input', renderWaveAddList);

  $('wave-ref-close').addEventListener('click', () => $dialog('wave-ref-dialog').close());
  $('wave-ref-ok').addEventListener('click', () => $dialog('wave-ref-dialog').close());
  $('wave-ref-pick').addEventListener('click', () => {
    $dialog('wave-ref-dialog').close();
    void pickReferenceVcd();
  });
  $('wave-ref-copy').addEventListener('click', () => {
    if (!referenceComparison) return;
    void copyToClipboard(comparisonReportText(referenceComparison)).then(ok => {
      showToast(ok ? '已复制参考 VCD 对比报告' : '复制失败：无法访问剪贴板', ok ? 'success' : 'error');
    });
  });
  $('wave-ref-prev').addEventListener('click', () => jumpReferenceMismatch(-1));
  $('wave-ref-next').addEventListener('click', () => jumpReferenceMismatch(1));
  $input('wave-ref-all').addEventListener('change', () => {
    referenceCompareAll = ($input('wave-ref-all') as HTMLInputElement).checked;
    if (referenceVcd && waveView.hasData()) showReferenceComparison();
  });

  $('bp-close').addEventListener('click', () => $dialog('bp-dialog').close());
  $('bp-cancel').addEventListener('click', () => $dialog('bp-dialog').close());
  $('bp-form').addEventListener('submit', event => { void submitBreakpointDialog(event); });
  $('bp-delete').addEventListener('click', () => {
    if (!editingBreakpoint) return;
    removeBreakpoint(editingBreakpoint.file, editingBreakpoint.line);
    $dialog('bp-dialog').close();
    showToast('已删除断点', 'success');
  });

  $('wp-close').addEventListener('click', () => $dialog('wp-dialog').close());
  $('wp-cancel').addEventListener('click', () => $dialog('wp-dialog').close());
  $('wp-form').addEventListener('submit', event => { void submitWatchpointDialog(event); });
  $('wp-delete').addEventListener('click', () => {
    if (!editingWatchpoint) return;
    removeWatchpoint(editingWatchpoint);
    $dialog('wp-dialog').close();
    showToast('已删除观察点', 'success');
  });

  $('rename-close').addEventListener('click', () => $dialog('rename-dialog').close());
  $('rename-cancel').addEventListener('click', () => $dialog('rename-dialog').close());
  $('rename-form').addEventListener('submit', event => { void submitRenameDialog(event); });

  $('new-project-close').addEventListener('click', () => $dialog('new-project-dialog').close());
  $('new-project-cancel').addEventListener('click', () => $dialog('new-project-dialog').close());
  $('new-project-browse').addEventListener('click', () => { void browseNewProjectDirectory(); });
  $('new-project-template').addEventListener('change', syncNewProjectTemplate);
  $('new-project-form').addEventListener('submit', event => { void submitNewProjectDialog(event); });

  $('recovery-close').addEventListener('click', () => $dialog('recovery-dialog').close());
  $('recovery-ok').addEventListener('click', () => $dialog('recovery-dialog').close());
  $('recovery-clear-all').addEventListener('click', clearAllAutosave);
  bindFsmDialog();
  bindDependencyDialog();
}

function renderRecentProjects(): void {
  const box = $('welcome-recent');
  box.replaceChildren();
  if (!recentProjects.length) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  box.append(el('div', 'welcome-recent-title', '最近项目'));
  for (const root of recentProjects.slice(0, 8)) {
    const item = el('button', 'welcome-recent-item', root) as HTMLButtonElement;
    item.type = 'button';
    item.title = `打开 ${root}`;
    item.onclick = () => { void openRecentProject(root); };
    box.append(item);
  }
}

async function refreshRecentProjects(): Promise<void> {
  try {
    recentProjects = await api.recentProjects();
  } catch {
    recentProjects = [];
  }
  $button('btn-open-recent').disabled = recentProjects.length === 0;
  renderRecentProjects();
}

async function openRecentProject(root: string): Promise<void> {
  flushAutosaveTimers();
  try {
    const next = await api.openProject(root);
    applyProject(next);
  } catch (error) {
    showToast(`打开最近项目失败：${errorText(error)}`, 'error');
    void refreshRecentProjects();
  }
}

function openRecentMenu(): void {
  if (!recentProjects.length) {
    showToast('暂无最近项目', 'info');
    return;
  }
  const rect = $button('btn-open-recent').getBoundingClientRect();
  showTreeMenu(rect.left, rect.bottom + 2, recentProjects.map(root => ({
    label: root,
    action: () => { void openRecentProject(root); },
  })));
}

function bindToolbar(): void {
  $button('btn-open').onclick = () => { void openProjectFlow(); };
  $button('btn-new-project').onclick = openNewProjectDialog;
  $button('btn-open-recent').onclick = openRecentMenu;
  $button('welcome-open').onclick = () => { void openProjectFlow(); };
  $button('welcome-new').onclick = openNewProjectDialog;
  $button('btn-recovery').onclick = openRecoveryDialog;
  $button('btn-settings').onclick = openSettingsDialog;
  $button('btn-nav-back').onclick = () => { void navigateNavHistory(-1); };
  $button('btn-nav-forward').onclick = () => { void navigateNavHistory(1); };
  $button('btn-save').onclick = () => { void saveActive(); };
  $button('btn-check').onclick = () => { void runCheck(true); };
  $button('btn-search').onclick = openSearchDialog;
  $button('btn-synth').onclick = () => { void runSynthesisFlow(); };
  $button('btn-synth-settings').onclick = openSynthDialog;
  $button('btn-view-code').onclick = () => setView('code');
  $button('btn-view-netlist').onclick = () => { if (netlistController?.hasDesign()) setView('netlist'); };
  $button('btn-locate-netlist').onclick = () => { locateCurrentSourceInNetlist(); };
  $button('btn-fsm').onclick = () => { void openFsmDialog({ file: activePath ?? undefined }); };
  $button('btn-depgraph').onclick = () => { void openDependencyDialog({ file: activePath ?? undefined }); };
  $button('btn-run').onclick = () => { void runSim(); };
  $button('btn-pause').onclick = () => { void pauseSim(); };
  $button('btn-continue').onclick = () => { void continueSim(); };
  $button('btn-step').onclick = () => { void stepSim('over'); };
  $button('btn-step-into').onclick = () => { void stepSim('into'); };
  $button('btn-step-out').onclick = () => { void stepSim('out'); };
  $button('btn-step-cycle').onclick = () => { void stepCycle(); };
  $select('clock-select').onchange = () => {
    clockSignal = $select('clock-select').value;
    updateControls();
  };
  $select('clock-edge').onchange = () => {
    const value = $select('clock-edge').value;
    clockEdge = value === 'negedge' || value === 'any' ? value : 'posedge';
  };
  $button('btn-stop').onclick = () => { void stopSim(); };
  $select('top-select').onchange = () => { void changeTop($select('top-select').value); };
  $button('btn-new-file').onclick = () => openNewFileDialog();
  $('project-root-label').addEventListener('contextmenu', event => {
    if (!project) return;
    event.preventDefault();
    showTreeMenu(event.clientX, event.clientY, [
      { label: '在项目根目录新建 Verilog 文件…', action: () => openNewFileDialog('') },
      { label: '刷新文件树', action: () => { void refreshProject(); } },
    ], 1);
  });
  $('file-tree').addEventListener('contextmenu', event => {
    if (!project || event.target !== $('file-tree')) return;
    event.preventDefault();
    showTreeMenu(event.clientX, event.clientY, [
      { label: '在项目根目录新建 Verilog 文件…', action: () => openNewFileDialog('') },
      { label: '刷新文件树', action: () => { void refreshProject(); } },
    ], 1);
  });
  $button('btn-refresh').onclick = () => { void refreshProject(); };
  bindDropTarget($('project-root-label'), '');
  bindDropTarget($('file-tree'), '', true);
  $button('btn-console-clear').onclick = clearConsole;
  $input('console-input').addEventListener('keydown', event => {
    if (event.key !== 'Enter') return;
    event.preventDefault();
    const input = $input('console-input');
    const text = input.value;
    if (!text) return;
    input.value = '';
    appendConsole(`› ${text}\n`, 'sys');
    void api.inputSim(text + '\n').catch(() => undefined);
  });

  document.querySelectorAll<HTMLButtonElement>('.panel-tab').forEach(btn => {
    btn.onclick = () => setActivePanel(btn.dataset.panel ?? 'wave');
  });

  $input('signal-filter').addEventListener('input', () => {
    signalFilter = $input('signal-filter').value;
    renderSignalTree();
    if (simState === 'stopped') void refreshSignalValues();
  });
  $button('btn-signal-refresh').onclick = () => {
    if (simState === 'stopped') void refreshSignalValues();
    else showToast('仿真暂停时才能读取信号值');
  };
  $button('btn-deposit').onclick = () => { void doSetSignal('deposit'); };
  $button('btn-force').onclick = () => { void doSetSignal('force'); };
  $button('btn-release').onclick = () => { void doReleaseSignal(); };
  $button('btn-watch').onclick = () => { if (selectedVar) toggleWatch(selectedVar.fullName); };
  $button('btn-watchpoint').onclick = () => { if (selectedVar) toggleWatchpoint(selectedVar.fullName); };
  $button('btn-edge-step').onclick = () => { if (selectedVar) void stepCycle(selectedVar.fullName); };
  $button('btn-wave').onclick = () => { if (selectedVar) addSignalToWave(selectedVar.fullName); };
}

function bindEditor(): void {
  editor = monaco.editor.create($('editor'), {
    model: null,
    theme: 'ivstudio-dark',
    automaticLayout: true,
    fontSize: 13,
    lineHeight: 22,
    minimap: { enabled: false },
    glyphMargin: true,
    lineNumbersMinChars: 3,
    renderLineHighlight: 'all',
    matchBrackets: 'near',
    guides: { indentation: false },
    fontFamily: '"Cascadia Code", "Consolas", "Liberation Mono", "Noto Sans Mono CJK SC", monospace',
    padding: { top: 8, bottom: 8 },
    scrollBeyondLastLine: false,
    smoothScrolling: true,
    tabSize: 2,
    insertSpaces: true,
    wordWrap: 'off',
    folding: true,
    foldingHighlight: true,
    showFoldingControls: 'mouseover',
    inlayHints: {
      enabled: inlayHintsEnabled ? 'on' : 'off',
      fontSize: 11,
      padding: true,
    },
  });
  bpDecorations = editor.createDecorationsCollection();
  execDecorations = editor.createDecorationsCollection();
  editor.addAction({
    id: 'ivstudio.veribleFormatDocument',
    label: '格式化文档（Verible）',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 1.35,
    precondition: 'editorTextFocus',
    run: () => { void formatActiveWithVerible(false); },
  });
  editor.addAction({
        id: 'ivstudio.toggleInlayHints',
    label: '切换端口/参数内联提示',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 1.28,
    precondition: 'editorTextFocus',
    run: () => { toggleInlayHints(); },
  });
  editor.addAction({
    id: 'ivstudio.locateSourceInNetlist',
    label: '在网表中定位当前源码',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 1.5,
    precondition: 'editorTextFocus',
    run: () => { locateCurrentSourceInNetlist(); },
  });
  editor.addAction({
    id: 'ivstudio.insertModuleInstance',
    label: '插入模块实例…',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 1.4,
    precondition: 'editorTextFocus',
    run: () => { openModuleInstanceDialog(); },
  });
  editor.addAction({
    id: 'ivstudio.openFsmViewer',
    label: '查看状态机（FSM）',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 1.45,
    precondition: 'editorTextFocus',
    run: () => { void openFsmDialog({ file: activePath ?? undefined }); },
  });
  editor.addAction({
    id: 'ivstudio.openDependencyGraph',
    label: '查看模块依赖图',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 1.42,
    precondition: 'editorTextFocus',
    run: () => { openDependencyDialogAtCursor(); },
  });
  editor.addAction({
    id: 'ivstudio.insertModuleHeaderComment',
    label: '插入模块头注释',
    contextMenuGroupId: 'navigation',
    contextMenuOrder: 1.3,
    precondition: 'editorTextFocus',
    run: () => { insertModuleHeaderCommentAction(); },
  });
  editor.onDidChangeCursorPosition(() => updateCursorStatus());
  editor.onMouseDown(event => {
    const type = event.target.type;
    if (type === monaco.editor.MouseTargetType.GUTTER_GLYPH_MARGIN
      || type === monaco.editor.MouseTargetType.GUTTER_LINE_DECORATIONS) {
      const line = event.target.position?.lineNumber;
      if (line && activePath) toggleBreakpoint(activePath, line);
    }
  });
}

function bindKeyboard(): void {
  // Capture palette/quick-open navigation shortcuts before Monaco or dialogs see them.
  window.addEventListener('keydown', event => {
    const target = event.target as HTMLElement | null;
    if (target?.closest?.('dialog[open]')) return;
    const ctrl = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    if (!ctrl && event.shiftKey && event.altKey && key === 'f') {
      if (!activePath) return;
      event.preventDefault();
      event.stopPropagation();
      if (!event.repeat) void formatActiveWithVerible(false);
      return;
    }
    if (event.key === 'F1' && !ctrl && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      event.stopPropagation();
      openCommandPalette();
      return;
    }
    if (ctrl && event.shiftKey && !event.altKey && key === 'p') {
      event.preventDefault();
      event.stopPropagation();
      openCommandPalette();
      return;
    }
    if (ctrl && !event.shiftKey && !event.altKey && key === 'p') {
      event.preventDefault();
      event.stopPropagation();
      openQuickOpen();
      return;
    }
    if (event.altKey && !ctrl && !event.shiftKey && event.key === 'ArrowLeft') {
      if (canGoBack(navHistory)) {
        event.preventDefault();
        event.stopPropagation();
        void navigateNavHistory(-1);
      }
      return;
    }
    if (event.altKey && !ctrl && !event.shiftKey && event.key === 'ArrowRight') {
      if (canGoForward(navHistory)) {
        event.preventDefault();
        event.stopPropagation();
        void navigateNavHistory(1);
      }
    }
  }, true);
  window.addEventListener('mouseup', event => {
    if (event.button === 3) {
      event.preventDefault();
      void navigateNavHistory(-1);
    } else if (event.button === 4) {
      event.preventDefault();
      void navigateNavHistory(1);
    }
  });
  window.addEventListener('keydown', event => {
    if (event.defaultPrevented) return;
    if (event.key === 'Escape') closeTreeMenu();
    const ctrl = event.ctrlKey || event.metaKey;
    if (ctrl && event.shiftKey && !event.altKey && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      openSearchDialog();
      return;
    }
    if (ctrl && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      void saveActive();
      return;
    }
    if (ctrl && !event.shiftKey && !event.altKey && event.key.toLowerCase() === 'o') {
      event.preventDefault();
      void openProjectFlow();
      return;
    }
    if (ctrl && event.altKey && !event.shiftKey && event.key.toLowerCase() === 'm') {
      event.preventDefault();
      if (!event.repeat) void openFsmDialog({ file: activePath ?? undefined });
      return;
    }
    if (ctrl && event.altKey && !event.shiftKey && event.key.toLowerCase() === 'd') {
      event.preventDefault();
      if (!event.repeat) openDependencyDialogAtCursor();
      return;
    }
    if (event.key === 'F5' && !event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) void runSim();
      return;
    }
    if (event.key === 'F5' && event.shiftKey) {
      event.preventDefault();
      if (!event.repeat) void stopSim();
      return;
    }
    if (event.key === 'F6') {
      event.preventDefault();
      if (event.repeat) return;
      if (simState === 'running') void pauseSim();
      else if (simState === 'stopped') void continueSim();
      return;
    }
    if (event.key === 'F10') {
      event.preventDefault();
      if (event.repeat || simState !== 'stopped') return;
      if (event.shiftKey) void stepCycle();
      else void stepSim('over');
      return;
    }
    if (event.key === 'F11') {
      event.preventDefault();
      if (!event.repeat && simState === 'stopped') void stepSim(event.shiftKey ? 'out' : 'into');
      return;
    }
    if (event.key === 'F9') {
      event.preventDefault();
      if (!event.repeat && activePath) {
        const line = editor.getPosition()?.lineNumber;
        if (line) {
          if (event.shiftKey) {
            if (!breakpoints.get(activePath)?.has(line)) toggleBreakpoint(activePath, line);
            openBreakpointDialog(activePath, line);
          } else {
            toggleBreakpoint(activePath, line);
          }
        }
      }
    }
  });
}

function bindResizers(): void {
  const app = $('app');
  const saved = (() => {
    try { return JSON.parse(localStorage.getItem('ivstudio.layout') ?? '{}'); } catch { return {}; }
  })() as Record<string, number>;
  if (typeof saved.sidebar === 'number') app.style.setProperty('--sidebar-w', `${clamp(saved.sidebar, 170, 520)}px`);
  if (typeof saved.right === 'number') app.style.setProperty('--right-w', `${clamp(saved.right, 240, 600)}px`);
  if (typeof saved.bottom === 'number') app.style.setProperty('--bottom-h', `${clamp(saved.bottom, 120, Math.max(160, window.innerHeight - 280))}px`);

  const persist = () => {
    const sidebar = $('sidebar').getBoundingClientRect().width;
    const right = $('rightbar').getBoundingClientRect().width;
    const bottom = $('bottom').getBoundingClientRect().height;
    try { localStorage.setItem('ivstudio.layout', JSON.stringify({ sidebar, right, bottom })); } catch { /* ignore */ }
  };

  document.querySelectorAll<HTMLElement>('.resizer').forEach(resizer => {
    resizer.addEventListener('pointerdown', event => {
      if (event.button !== 0) return;
      event.preventDefault();
      resizer.setPointerCapture(event.pointerId);
      resizer.classList.add('dragging');
      const kind = resizer.dataset.resize;
      const startX = event.clientX;
      const startY = event.clientY;
      const startSidebar = $('sidebar').getBoundingClientRect().width;
      const startRight = $('rightbar').getBoundingClientRect().width;
      const startBottom = $('bottom').getBoundingClientRect().height;
      const move = (ev: PointerEvent) => {
        if (kind === 'sidebar') {
          app.style.setProperty('--sidebar-w', `${clamp(startSidebar + ev.clientX - startX, 170, 520)}px`);
        } else if (kind === 'right') {
          app.style.setProperty('--right-w', `${clamp(startRight - (ev.clientX - startX), 240, 600)}px`);
        } else {
          app.style.setProperty('--bottom-h', `${clamp(startBottom - (ev.clientY - startY), 120, Math.max(160, window.innerHeight - 280))}px`);
        }
        editor.layout();
      };
      const up = () => {
        resizer.classList.remove('dragging');
        resizer.removeEventListener('pointermove', move);
        persist();
      };
      resizer.addEventListener('pointermove', move);
      resizer.addEventListener('pointerup', up, { once: true });
      resizer.addEventListener('pointercancel', up, { once: true });
    });
  });
}

/* ------------------------------------------------------------------ */
/* View switch and synthesis (Yosys)                                   */
/* ------------------------------------------------------------------ */

function setView(mode: 'code' | 'netlist'): void {
  viewMode = mode;
  const codeView = $('code-view');
  const netView = $('netlist-view');
  codeView.hidden = mode !== 'code';
  netView.hidden = mode !== 'netlist';
  $button('btn-view-code').classList.toggle('active', mode === 'code');
  $button('btn-view-netlist').classList.toggle('active', mode === 'netlist');
  if (mode === 'netlist') {
    netlistController?.onShown();
  } else if (editor) {
    editor.layout();
  }
  updateControls();
}

function fillModuleList(): void {
  const datalist = $('module-list');
  datalist.innerHTML = '';
  if (!project) return;
  for (const moduleName of project.modules) {
    const opt = document.createElement('option');
    opt.value = moduleName;
    datalist.append(opt);
  }
}

function effectiveSynthTop(): string {
  if (!project) return '';
  return $input('synth-top').value.trim() || pickSynthesisTop(project.modules, project.config.top);
}

function generateSynthScriptFromDialog(): string {
  if (!project) return '';
  return buildSynthesisScript({
    template: $select('synth-template').value,
    top: effectiveSynthTop(),
    files: synthesisInputFiles(project.config.files, project.verilogFiles),
    includes: project.config.includes,
    defines: project.config.defines,
  });
}

function regenerateSynthScript(): void {
  try {
    $textarea('synth-script').value = generateSynthScriptFromDialog();
    $('synth-error').textContent = '';
  } catch (error) {
    $('synth-error').textContent = errorText(error);
  }
}

function updateSynthHint(): void {
  $('synth-hint').textContent = synthTemplate($select('synth-template').value).description;
}

function openSynthDialog(): void {
  if (!project) return;
  const select = $select('synth-template');
  select.innerHTML = '';
  for (const tpl of SYNTH_TEMPLATES) {
    const opt = document.createElement('option');
    opt.value = tpl.id;
    opt.textContent = tpl.label;
    select.append(opt);
  }
  const settings = project.config.synthesis;
  select.value = SYNTH_TEMPLATES.some(t => t.id === settings.template) ? settings.template : SYNTH_TEMPLATES[0].id;
  $input('synth-top').value = settings.top;
  fillModuleList();
  $('synth-error').textContent = '';
  updateSynthHint();
  synthScriptDirty = !!settings.script;
  if (settings.script) $textarea('synth-script').value = settings.script;
  else regenerateSynthScript();
  $dialog('synth-dialog').showModal();
}

async function saveSynthDialog(runAfter: boolean): Promise<void> {
  if (!project) return;
  const template = $select('synth-template').value;
  const top = $input('synth-top').value.trim();
  const scriptText = $textarea('synth-script').value;
  let generated = '';
  try { generated = generateSynthScriptFromDialog(); } catch { generated = ''; }
  const script = generated && scriptText.trim() === generated.trim() ? '' : scriptText;
  try {
    const updated = await api.saveConfig({ ...project.config, synthesis: { template, script, top } });
    project = updated;
    projectModules = [...updated.modules];
    renderProject();
    $dialog('synth-dialog').close();
    showToast('综合设置已保存', 'success');
    if (runAfter) await runSynthesisFlow();
  } catch (error) {
    $('synth-error').textContent = errorText(error);
  }
}

function bindSynthDialog(): void {
  $('synth-close').onclick = () => $dialog('synth-dialog').close();
  $('synth-cancel').onclick = () => $dialog('synth-dialog').close();
  $select('synth-template').onchange = () => {
    synthScriptDirty = false;
    updateSynthHint();
    regenerateSynthScript();
  };
  $input('synth-top').addEventListener('input', () => {
    if (!synthScriptDirty) regenerateSynthScript();
  });
  $textarea('synth-script').addEventListener('input', () => { synthScriptDirty = true; });
  $button('synth-restore').onclick = () => { synthScriptDirty = false; regenerateSynthScript(); };
  $('synth-form').addEventListener('submit', event => { event.preventDefault(); void saveSynthDialog(false); });
  $button('synth-save-run').onclick = () => { void saveSynthDialog(true); };
}

function normalizeSynthSource(file: string): string | null {
  if (!project) return null;
  let cleaned = file.trim().replace(/\\/g, '/').replace(/^"|"$/g, '');
  if (/^[A-Za-z]:\//.test(cleaned) || cleaned.startsWith('/')) {
    const root = project.root.replace(/\\/g, '/').replace(/\/+$/, '');
    if (cleaned.startsWith(root + '/')) cleaned = cleaned.slice(root.length + 1);
    else return null;
  }
  cleaned = cleaned.replace(/^\.\//, '');
  return cleaned;
}

function locateCurrentSourceInNetlist(): void {
  if (!project) return;
  if (!activePath) {
    showToast('请先打开一个源文件，再在网表中定位当前源码', 'info');
    return;
  }
  if (!netlistController?.hasDesign()) {
    showToast('请先综合生成网表，再在网表中定位当前源码', 'info');
    return;
  }
  if (!editor) return;
  let startLine = editor.getPosition()?.lineNumber ?? 1;
  let endLine = startLine;
  const selection = editor.getSelection();
  if (selection && !selection.isEmpty()) {
    startLine = selection.getStartPosition().lineNumber;
    endLine = selection.getEndPosition().lineNumber;
    if (endLine > startLine && selection.getEndPosition().column === 1) endLine -= 1;
    if (endLine < startLine) endLine = startLine;
  }
  netlistController.locateSource(activePath, startLine, endLine);
}

async function runSynthesisFlow(): Promise<void> {
  if (!project || synthBusy) return;
  if (!appInfo?.toolchain.yosys) {
    showToast('未找到 Yosys：请安装 yosys（PATH）或通过 IVSTUDIO_YOSYS 指定可执行文件', 'error');
    return;
  }
  if (!project.config.synthesis.top && !pickSynthesisTop(project.modules, project.config.top)) {
    showToast('请先在综合设置中指定顶层模块', 'error');
    openSynthDialog();
    return;
  }
  synthBusy = true;
  updateControls();
  $button('btn-synth').textContent = '综合中…';
  const settings = project.config.synthesis;
  const templateLabel = synthTemplate(settings.template).label;
  let res: SynthResult;
  try {
    res = await api.runSynth({
      buffers: collectBuffers(), template: settings.template, script: settings.script, top: settings.top,
    });
  } catch (error) {
    res = { ok: false, log: '', diagnostics: [], error: `综合请求失败：${errorText(error)}` };
  }
  synthBusy = false;
  updateControls();
  $button('btn-synth').textContent = '综合';
  synthDiagnostics = res.diagnostics ?? [];
  if (res.log) appendConsole(`── Yosys 综合（${templateLabel}）──\n${res.log}${res.log.endsWith('\n') ? '' : '\n'}`, 'sys');
  applyDiagnostics();
  if (!res.ok) {
    if (res.error) showToast(res.error, 'error');
    setActivePanel(synthDiagnostics.length ? 'problems' : 'console');
    return;
  }
  const loaded = netlistController?.loadResult(res, templateLabel, project) ?? false;
  if (!loaded) {
    setActivePanel('console');
    showToast('网表加载失败，详情见控制台', 'error');
    return;
  }
  setView('netlist');
  if (res.stats) {
    const depth = res.stats ? '' : '';
    void depth;
    showToast(`综合完成：${res.stats.cells} 个单元，${res.stats.ffCount} 个触发器`, 'success');
  }
}

/* ------------------------------------------------------------------ */
/* TB-less stimulus panel                                              */
/* ------------------------------------------------------------------ */

function setStimulusStatus(text: string, kind: '' | 'ok' | 'error' = ''): void {
  const el = $('stim-status');
  el.textContent = text;
  el.className = `stim-status${kind ? ' ' + kind : ''}`;
}

function syncStimTopOptions(): void {
  const select = $select('stim-top');
  const modules = project?.modules ?? [];
  const previous = stimTop || select.value;
  select.innerHTML = '';
  if (!project || !modules.length) {
    const opt = el('option', '', '（无模块）');
    opt.value = '';
    select.append(opt);
    select.disabled = true;
    stimTop = '';
    return;
  }
  select.disabled = false;
  for (const name of modules) {
    const opt = el('option', '', name);
    opt.value = name;
    select.append(opt);
  }
  if (modules.includes(previous)) select.value = previous;
  else select.value = pickSynthesisTop(modules, project.config.top) || modules[0];
  stimTop = select.value;
}

function resetStimulusState(): void {
  if (stimSaveTimer) { clearTimeout(stimSaveTimer); stimSaveTimer = undefined; }
  stimCheckResults.clear();
  stimAssertionResults.clear();
  stimCheckpointDraft = [];
  stimCheckpointRadixDraft = {};
  stimAssertionDraft = [];
  stimTimelineDrag = null;
  stimCheckRunning = false;
  stimCheckBuffer = '';
  stimInputError = '';
  stimTop = '';
  stimPorts = [];
  stimModel = null;
  stimSelected = null;
  stimLoadedTop = '';
  stimBusy = false;
  stimPendingFocus = null;
  $input('stim-stop').value = '100';
  setStimulusStatus('');
  const signals = $('stim-signals');
  signals.replaceChildren(el('div', 'panel-hint', '选择顶层模块并读取端口后，可在此为无 testbench 的模块配置时钟、复位与输入激励。'));
  const editor = $('stim-editor');
  editor.replaceChildren(el('div', 'panel-hint', '选择左侧输入端口编辑激励；输出端口仅观测，双向端口暂不支持自动激励。'));
  updateStimControls();
}

function updateStimControls(): void {
  const hasProject = !!project;
  const hasModules = hasProject && !!project!.modules.length;
  const busy = stimBusy || regressionBusy;
  const ready = !!stimModel && !!stimPorts.length;
  $select('stim-top').disabled = !hasModules || busy;
  $button('stim-refresh').disabled = !hasModules || busy || !stimTop;
  $button('stim-auto').disabled = !ready || busy;
  $input('stim-stop').disabled = !ready || busy;
  $button('stim-preview').disabled = !ready || busy;
  $button('stim-export').disabled = !ready || busy;
  $button('stim-run').disabled = !ready || busy;
  $button('stim-params').disabled = !ready || busy;
  $button('stim-checkpoints').disabled = !ready || busy;
  $button('stim-assertions').disabled = !ready || busy;
  $button('stim-checks-overview').disabled = !hasProject || busy;
  const paramCount = Object.keys(stimModel?.params ?? {}).filter(name => (stimModel?.params?.[name] ?? '').trim()).length;
  $button('stim-params').textContent = paramCount ? `参数(${paramCount})…` : '参数…';
  const checkpointCount = stimModel?.checks?.length ?? 0;
  $button('stim-checkpoints').textContent = checkpointCount ? `检查点(${checkpointCount})…` : '检查点…';
  const assertionCount = stimModel?.assertions?.length ?? 0;
  $button('stim-assertions').textContent = assertionCount ? `断言(${assertionCount})…` : '断言…';
  $button('stim-regression').disabled = !project || !project.modules.length || busy;
  updateStimLiveEditControls();
}

function onStimulusPanelShown(): void {
  if (!project || !project.modules.length || stimBusy) return;
  if (!stimTop) syncStimTopOptions();
  if (!stimModel && !stimPorts.length) void loadStimulusPorts();
}

async function loadStimulusPorts(): Promise<void> {
  if (!project || stimBusy) return;
  const top = $select('stim-top').value || stimTop;
  if (!top) { showToast('请先选择顶层模块', 'error'); return; }
  stimBusy = true;
  stimTop = top;
  updateStimControls();
  $('stim-signals').replaceChildren(el('div', 'panel-hint', '正在读取端口…'));
  $('stim-editor').replaceChildren(el('div', 'panel-hint', '正在读取端口…'));
  setStimulusStatus('正在读取端口…');
  try {
    let raw: unknown = null;
    let loadedFromFile = false;
    try {
      const text = await api.readFileOptional(`stimulus/${top}.ivstim`);
      if (text !== null) {
        raw = JSON.parse(text);
        loadedFromFile = true;
      }
    } catch { raw = null; }
    const rawRecord = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
    const params = sanitizeParameterOverrides(rawRecord.params);
    const ports = await api.extractPorts({ buffers: collectBuffers(), top, params });
    if (!project || $select('stim-top').value !== top) return;
    stimPorts = ports;
    stimLoadedTop = top;
    stimModel = raw ? coerceStimulus(raw, top, ports) : defaultStimulus(top, ports);
    if (!stimModel.expect) stimModel.expect = {};
    if (!stimModel.params) stimModel.params = {};
    stimCheckResults.clear();
    stimAssertionResults.clear();
    stimCheckRunning = false;
    stimCheckBuffer = '';
    stimInputError = '';
    stimSelected = ports.find(p => p.direction === 'input' && stimModel!.signals[p.name]?.kind === 'clock')?.name
      ?? ports.find(p => p.direction === 'input')?.name
      ?? ports[0]?.name
      ?? null;
    if (stimPendingFocus) {
      if (ports.some(p => p.name === stimPendingFocus)) stimSelected = stimPendingFocus;
      stimPendingFocus = null;
    }
    $input('stim-stop').value = String(stimModel.stopTime);
    renderStimSignals();
    renderStimEditor();
    setStimulusStatus(loadedFromFile ? `已载入 stimulus/${top}.ivstim` : '已生成默认激励，可编辑后保存', loadedFromFile ? 'ok' : '');
  } catch (error) {
    const message = errorText(error);
    stimPorts = [];
    stimModel = null;
    stimLoadedTop = '';
    stimSelected = null;
    stimPendingFocus = null;
    renderStimSignals();
    renderStimEditor();
    setStimulusStatus('读取端口失败', 'error');
    appendConsole(`[激励] 读取端口失败：\n${message}\n`, 'stderr');
    showToast(`读取端口失败：${message.split('\n')[0]}`, 'error');
  } finally {
    stimBusy = false;
    updateStimControls();
  }
}

function stimCheckpointCountForPort(name: string): number {
  let count = 0;
  for (const check of stimModel?.checks ?? []) {
    if ((check.expect?.[name] ?? '').trim()) count += 1;
  }
  return count;
}

function stimCheckedPorts(): PortInfo[] {
  if (!stimModel || !stimPorts.length) return [];
  const expect = stimModel.expect ?? {};
  return stimPorts.filter(port => {
    if (port.direction !== 'output') return false;
    if ((expect[port.name] ?? '').trim()) return true;
    return (stimModel!.checks ?? []).some(check => (check.expect?.[port.name] ?? '').trim() !== '');
  });
}

function stimExpectedCheckCount(): number {
  if (!stimModel || !stimPorts.length) return 0;
  const expect = stimModel.expect ?? {};
  let count = stimModel.assertions?.length ?? 0;
  for (const port of stimPorts) {
    if (port.direction !== 'output') continue;
    if ((expect[port.name] ?? '').trim()) count += 1;
    count += stimCheckpointCountForPort(port.name);
  }
  return count;
}

function stimAssertionKey(time: number, signal: string): string {
  return `${formatNs(roundTime(time))}:${signal}`;
}

function stimSummaryForPort(port: PortInfo): string {
  if (port.direction === 'output') {
    const raw = stimModel?.expect?.[port.name]?.trim();
    const checkpointCount = stimCheckpointCountForPort(port.name);
    const assertionCount = (stimModel?.assertions ?? []).filter(assertion => assertion.signal === port.name).length;
    if (!raw && !checkpointCount && !assertionCount) return '输出观测';
    const check = stimCheckResults.get(port.name);
    if (check) {
      if (check.ok) return check.samples.length > 1 || checkpointCount ? `通过(${check.samples.length})` : '通过';
      if (check.time !== undefined) return `不匹配 @${formatNs(check.time)}ns`;
      return '不匹配';
    }
    if (!raw && !checkpointCount) return `断言 ${assertionCount} 个`;
    if (!raw) return `检查点 ${checkpointCount} 个`;
    try {
      const spec = parseExpectedSpec(raw, port.width, expectedRadixForStimulus(stimModel!, port.name, port.width));
      const chosen = stimModel?.expectRadix?.[port.name];
      if (chosen) return `期望 ${formatExpectedSpec(spec, port.width, chosen)}`;
      return `期望 ${formatBitsDisplay(spec.bits)}`;
    } catch {
      return '期望值无效';
    }
  }
  if (port.direction === 'inout') return '双向（不支持）';
  const signal = stimModel?.signals[port.name];
  if (!signal) return '—';
  if (signal.kind === 'clock') return `时钟 ${formatNs(signal.period)}ns`;
  if (signal.kind === 'random') return `随机 ${formatNs(signal.interval)}ns`;
  if (signal.kind === 'sequence') return `序列 ${signal.values.length}值/${formatNs(signal.step)}ns`;
  if (signal.events.length <= 1) {
    const value = signal.events[0]?.value ?? '';
    return `常量 ${value ? formatStimulusBits(value, port.width, stimulusSignalRadix(signal, port.width)) : '—'}`;
  }
  return `时间线 ${signal.events.length} 个事件`;
}

function renderStimSignals(): void {
  const container = $('stim-signals');
  container.innerHTML = '';
  if (!project) {
    container.append(el('div', 'panel-hint', '尚未打开项目。'));
    return;
  }
  if (!stimPorts.length) {
    container.append(el('div', 'panel-hint', stimBusy ? '正在读取端口…' : '选择顶层模块并点击「读取端口」后，可在此配置激励。'));
    return;
  }
  for (const port of stimPorts) {
    const check = port.direction === 'output' ? stimCheckResults.get(port.name) : undefined;
    const checkClass = check ? (check.ok ? ' check-pass' : ' check-fail') : '';
    const row = el('div', 'stim-row' + (port.direction !== 'input' ? ' output' : '') + checkClass + (stimSelected === port.name ? ' selected' : ''));
    row.title = `${port.name} · ${directionTitle(port.direction)} · 位宽 ${port.width}`;
    const badge = el('span', `var-dir ${port.direction}`, directionLabel(port.direction));
    const name = el('span', 'stim-name', port.name);
    const width = el('span', 'stim-width', port.width > 1 ? `[${port.msb}:${port.lsb}]` : '');
    const summary = el('span', 'stim-summary', stimSummaryForPort(port));
    summary.title = summary.textContent ?? '';
    row.append(badge, name, width, summary);
    row.onclick = () => {
      stimSelected = port.name;
      stimInputError = '';
      renderStimSignals();
      renderStimEditor();
    };
    container.append(row);
  }
}

function stimValidationErrors(): string[] {
  if (!stimModel || !stimPorts.length) return ['尚未读取端口或没有激励配置'];
  return validateStimulus(stimModel, stimPorts);
}

function refreshStimValidation(): void {
  const validation = document.getElementById('stim-validation');
  if (!validation) return;
  const errors = stimValidationErrors();
  const all = stimInputError ? [stimInputError, ...errors] : errors;
  validation.textContent = all.slice(0, 8).join('\n') + (all.length > 8 ? `\n…共 ${all.length} 个问题` : '');
  validation.hidden = all.length === 0;
}

function setStimEditorError(message: string): void {
  stimInputError = message;
  refreshStimValidation();
}

function clearStimEditorError(): void {
  stimInputError = '';
}

function markStimChanged(): void {
  stimDirtyChanged();
}

function refreshStimPreview(): void {
  const box = document.getElementById('stim-preview');
  if (!box || !stimModel) return;
  const port = stimPorts.find(p => p.name === stimSelected);
  if (!port || port.direction !== 'input') {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  const signal = stimModel.signals[port.name];
  if (!signal) {
    box.hidden = true;
    box.replaceChildren();
    return;
  }
  box.hidden = false;
  box.innerHTML = renderStimulusTimelineSvg(signal, port, stimModel.stopTime)
    + '<div class="stim-drag-tooltip" hidden></div>';
  if (signal.kind === 'timeline') bindStimTimelineInteractions(port, box);
}

function syncStimTimelineEventRow(eventIndex: number, time: number): void {
  const row = document.querySelector<HTMLElement>(`#stim-editor .stim-event-row[data-event-index="${eventIndex}"]`);
  const input = row?.querySelector<HTMLInputElement>('input.c-time');
  if (input && document.activeElement !== input) input.value = String(time);
}

function showStimDragTip(
  tip: HTMLElement | null | undefined,
  box: HTMLElement,
  clientX: number,
  clientY: number,
  time: number,
  value: string,
): void {
  if (!tip) return;
  tip.hidden = false;
  tip.textContent = `时间 ${formatNs(time)} ns · 值 ${value}（Shift 0.5ns 吸附）`;
  const rect = box.getBoundingClientRect();
  const left = Math.max(4, Math.min(rect.width - 170, clientX - rect.left + 10));
  const top = Math.max(4, clientY - rect.top - 26);
  tip.style.left = `${left}px`;
  tip.style.top = `${top}px`;
}

function bindStimTimelineInteractions(port: PortInfo, box: HTMLElement): void {
  const svg = box.querySelector<SVGSVGElement>('svg.stim-timeline-svg');
  if (!svg) return;
  const markerToPort = () => {
    if (!stimModel) return null;
    const signal = stimModel.signals[port.name];
    return signal && signal.kind === 'timeline' ? signal : null;
  };
  svg.querySelectorAll<SVGGElement>('.stim-event-marker').forEach(marker => {
    const eventIndex = Number(marker.dataset.stimEventIndex);
    if (!Number.isInteger(eventIndex)) return;
    marker.addEventListener('pointerdown', ev => {
      const signal = markerToPort();
      const model = stimModel;
      if (!signal || !model) return;
      const target = signal.events[eventIndex];
      if (!target) return;
      ev.preventDefault();
      ev.stopPropagation();
      const rect = svg.getBoundingClientRect();
      const drag: StimTimelineDrag = {
        portName: port.name,
        eventIndex,
        startTime: target.time,
        startClientX: ev.clientX,
        rectLeft: rect.left,
        rectWidth: rect.width,
        moved: false,
      };
      stimTimelineDrag = drag;
      showStimDragTip(box.querySelector<HTMLElement>('.stim-drag-tooltip'), box, ev.clientX, ev.clientY, target.time, target.value);
      const onMove = (moveEv: PointerEvent) => {
        if (stimTimelineDrag !== drag) return;
        const currentModel = stimModel;
        if (!currentModel) return;
        const currentSignal = currentModel.signals[drag.portName];
        if (!currentSignal || currentSignal.kind !== 'timeline') return;
        const currentEvent = currentSignal.events[drag.eventIndex];
        if (!currentEvent) return;
        const snap = moveEv.shiftKey ? TIMELINE_DRAG_COARSE_SNAP_NS : TIMELINE_DRAG_SNAP_NS;
        const requested = timelineDragTargetTime(
          drag.startTime, drag.startClientX, moveEv.clientX, drag.rectLeft, drag.rectWidth,
          currentModel.stopTime, snap,
        );
        const free = findFreeTimelineTime(currentSignal.events, requested, currentModel.stopTime, snap, drag.eventIndex);
        if (free === null) return;
        if (free !== currentEvent.time) {
          drag.moved = true;
          currentEvent.time = free;
          syncStimTimelineEventRow(drag.eventIndex, free);
          clearStimEditorError();
          markStimChanged();
        }
        const liveBox = document.getElementById('stim-preview') ?? box;
        const liveTip = liveBox.querySelector<HTMLElement>('.stim-drag-tooltip');
        showStimDragTip(liveTip, liveBox, moveEv.clientX, moveEv.clientY, currentEvent.time, currentEvent.value);
      };
      const cleanup = () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onUp);
      };
      const onUp = () => {
        cleanup();
        if (stimTimelineDrag !== drag) return;
        stimTimelineDrag = null;
        if (drag.moved) {
          stimSuppressTimelineClickUntil = performance.now() + 250;
          renderStimEditor();
        } else {
          refreshStimPreview();
        }
      };
      window.addEventListener('pointermove', onMove);
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onUp);
    });
    marker.addEventListener('keydown', ev => {
      if (ev.key !== 'ArrowLeft' && ev.key !== 'ArrowRight') return;
      const signal = markerToPort();
      const model = stimModel;
      if (!signal || !model) return;
      const target = signal.events[eventIndex];
      if (!target) return;
      ev.preventDefault();
      ev.stopPropagation();
      const snap = ev.shiftKey ? TIMELINE_DRAG_COARSE_SNAP_NS : TIMELINE_DRAG_SNAP_NS;
      const requested = target.time + (ev.key === 'ArrowRight' ? snap : -snap);
      const free = findFreeTimelineTime(signal.events, requested, model.stopTime, snap, eventIndex);
      if (free === null || free === target.time) return;
      target.time = free;
      clearStimEditorError();
      renderStimEditor();
      markStimChanged();
      const next = document.querySelector<SVGGElement>(`#stim-preview .stim-event-marker[data-stim-event-index="${eventIndex}"]`);
      next?.focus();
    });
    marker.addEventListener('click', ev => ev.stopPropagation());
    marker.addEventListener('dblclick', ev => ev.stopPropagation());
  });
  svg.addEventListener('click', ev => {
    if (performance.now() < stimSuppressTimelineClickUntil) return;
    const targetEl = ev.target as Element | null;
    if (targetEl?.closest('.stim-event-marker')) return;
    const signal = markerToPort();
    const model = stimModel;
    if (!signal || !model) return;
    const rect = svg.getBoundingClientRect();
    const rawTime = timelineSvgTimeFromClientX(ev.clientX, rect.left, rect.width, model.stopTime);
    const snap = ev.shiftKey ? TIMELINE_DRAG_COARSE_SNAP_NS : TIMELINE_DRAG_SNAP_NS;
    const snapped = snapTimelineTime(rawTime, model.stopTime, snap);
    if (signal.events.some(event => roundTime(event.time) === snapped)) return;
    const free = findFreeTimelineTime(signal.events, rawTime, model.stopTime, snap, -1);
    if (free === null) {
      showToast('时间线已没有可用的插入时间点', 'error');
      return;
    }
    const value = timelineNewEventValue(signal.events, port.width, free);
    signal.events.push({ time: free, value });
    clearStimEditorError();
    renderStimEditor();
    markStimChanged();
    showToast(`已在 ${formatNs(free)} ns 添加事件（值 ${value}）`, 'success');
  });
}

function stimDirtyChanged(): void {
  refreshStimValidation();
  renderStimSignals();
  refreshStimPreview();
  setStimulusStatus('正在保存…');
  if (stimSaveTimer) clearTimeout(stimSaveTimer);
  stimSaveTimer = setTimeout(() => { stimSaveTimer = undefined; void saveStimulusNow(); }, 500);
}

async function saveStimulusNow(): Promise<boolean> {
  if (!project || !stimModel || !stimTop) return false;
  if (stimSaveTimer) { clearTimeout(stimSaveTimer); stimSaveTimer = undefined; }
  try {
    await api.writeFile(`stimulus/${stimTop}.ivstim`, JSON.stringify(stimModel, null, 2) + '\n');
    if (stimTop === $select('stim-top').value) setStimulusStatus(`已保存 stimulus/${stimTop}.ivstim`, 'ok');
    return true;
  } catch (error) {
    setStimulusStatus('保存激励失败', 'error');
    appendConsole(`[激励] 保存失败：${errorText(error)}\n`, 'stderr');
    return false;
  }
}

function stimNumberField(labelText: string, value: number, step: number, min: number, onValid: (value: number) => void, wide = false): HTMLElement {
  const field = el('label', 'stim-field');
  field.append(el('span', '', labelText));
  const input = document.createElement('input');
  input.type = 'number';
  input.className = 'text-input' + (wide ? ' wide' : '');
  input.step = String(step);
  input.min = String(min);
  input.value = String(value);
  input.addEventListener('input', () => {
    const parsed = Number(input.value);
    if (!Number.isFinite(parsed)) { setStimEditorError('请输入有效数字'); return; }
    onValid(parsed);
  });
  field.append(input);
  return field;
}

interface StimLiveDepositInfo {
  ok: boolean;
  reason?: string;
  signalName?: string;
  bits?: string;
  timeNs?: number;
}

function stimLiveDepositInfo(port: PortInfo): StimLiveDepositInfo {
  if (port.direction !== 'input') return { ok: false, reason: '仅输入端口支持写入暂停仿真' };
  if (simState !== 'stopped') {
    return { ok: false, reason: simState === 'running' ? '请先暂停仿真，再写入输入值' : '仿真未暂停，无法写入输入值' };
  }
  if (lastSimTime === undefined) return { ok: false, reason: '缺少当前仿真时间' };
  if (!stimModel || !stimPorts.length) return { ok: false, reason: '尚未加载激励配置' };
  const signal = stimModel.signals[port.name];
  if (!signal) return { ok: false, reason: '该输入端口没有激励配置' };
  let tbModule = '';
  try {
    tbModule = buildStimulusTestbench().moduleName;
  } catch (error) {
    return { ok: false, reason: `无法生成当前激励 TB：${errorText(error)}` };
  }
  if (!simTopOverride) return { ok: false, reason: '当前仿真不是由激励页生成的 TB' };
  if (simTopOverride !== tbModule) {
    return { ok: false, reason: `当前仿真顶层 ${simTopOverride} 与激励 TB ${tbModule} 不一致` };
  }
  if (!treeLoaded) return { ok: false, reason: '尚未读取仿真信号树' };
  const signalName = findSimSignalName(tbModule, port.name, varByName.keys());
  if (!signalName) return { ok: false, reason: `仿真树中未找到 ${tbModule}.${port.name}` };
  const node = varByName.get(signalName);
  if (!node) return { ok: false, reason: `仿真树中未找到 ${signalName}` };
  if (node.width !== port.width) {
    return { ok: false, reason: `端口位宽 ${port.width} 与仿真信号位宽 ${node.width} 不一致` };
  }
  const timeNs = simTicksToNs(lastSimTime);
  const bits = stimulusValueAtTime(signal, port, timeNs);
  if (bits === null) return { ok: false, reason: '无法计算当前时刻的激励值' };
  return { ok: true, signalName, bits, timeNs };
}

function updateStimLiveEditControls(): void {
  const button = document.getElementById('stim-deposit-live') as HTMLButtonElement | null;
  const status = document.getElementById('stim-live-status');
  if (!button) return;
  const port = stimPorts.find(p => p.name === stimSelected && p.direction === 'input');
  if (!port) {
    button.disabled = true;
    button.title = '选择一个输入端口';
    if (status) status.textContent = '';
    return;
  }
  const info = stimLiveDepositInfo(port);
  button.disabled = !info.ok;
  if (info.ok && info.signalName && info.bits && info.timeNs !== undefined) {
    const detail = `暂停于 ${formatNs(info.timeNs)} ns：将写入 ${info.signalName} = ${info.bits}（后续 TB 事件可能覆盖）`;
    button.title = detail;
    if (status) status.textContent = detail;
  } else {
    button.title = info.reason ?? '';
    if (status) status.textContent = info.reason ?? '';
  }
}

async function depositStimulusToPausedSim(): Promise<void> {
  const port = stimPorts.find(p => p.name === stimSelected && p.direction === 'input');
  if (!port) return;
  const info = stimLiveDepositInfo(port);
  if (!info.ok || !info.signalName || !info.bits) {
    showToast(info.reason ?? '当前无法写入暂停仿真', 'error');
    return;
  }
  try {
    const result = await api.setSignal('deposit', info.signalName, info.bits);
    if (!result.ok) {
      const message = result.error ?? '写入失败';
      showToast(`写入暂停仿真失败：${message}`, 'error');
      appendConsole(`[激励] 写入暂停仿真失败：${message}\n`, 'stderr');
      return;
    }
    showToast(`已写入暂停仿真 ${info.signalName} = ${info.bits} @ ${formatNs(info.timeNs ?? 0)} ns`, 'success');
    await refreshSignalValues();
    updateStimLiveEditControls();
  } catch (error) {
    const message = errorText(error);
    showToast(`写入暂停仿真失败：${message}`, 'error');
    appendConsole(`[激励] 写入暂停仿真失败：${message}\n`, 'stderr');
  }
}

type RadixChoice = 'auto' | StimulusRadix;
const STIM_RADIX_LABELS: Record<StimulusRadix, string> = {
  bin: '二进制', hex: '十六进制', oct: '八进制', dec: '十进制',
};

function stimRadixLabel(radix: RadixChoice): string {
  return radix === 'auto' ? '自动解析' : STIM_RADIX_LABELS[radix];
}

function stimRadixPlaceholder(radix: RadixChoice): string {
  if (radix === 'bin') return '例如 0101…（0/1/x/z）';
  if (radix === 'hex') return '例如 0x69c4…（可省 0x）';
  if (radix === 'oct') return '例如 0o1234…（可省 0o）';
  if (radix === 'dec') return '例如 1234（或 0d1234）';
  return '例如 0x69c4… / 0b1010… / 1234';
}

function createStimRadixSelect(
  choices: RadixChoice[],
  value: RadixChoice,
  onChange: (next: RadixChoice) => void,
): HTMLSelectElement {
  const select = document.createElement('select');
  select.className = 'select stim-radix-select';
  for (const choice of choices) {
    const opt = document.createElement('option');
    opt.value = choice;
    opt.textContent = stimRadixLabel(choice);
    select.append(opt);
  }
  select.value = value;
  select.onchange = () => onChange(select.value as RadixChoice);
  return select;
}

function renderStimEditor(): void {
  const container = $('stim-editor');
  container.innerHTML = '';
  if (!stimModel || !stimPorts.length) {
    container.append(el('div', 'panel-hint', '读取端口后选择左侧输入端口，可配置时钟或时间线激励。'));
    return;
  }
  const port = stimPorts.find(p => p.name === stimSelected);
  if (!port) {
    container.append(el('div', 'panel-hint', '选择左侧输入端口编辑激励。'));
    return;
  }
  const title = el('div', 'stim-editor-title', port.name + (port.width > 1 ? ` [${port.msb}:${port.lsb}]` : ''));
  const meta = el('div', 'stim-editor-meta', `${directionTitle(port.direction)} · 位宽 ${port.width}`);
  container.append(title, meta);

  if (port.direction === 'inout') {
    container.append(el('div', 'stim-hint', '双向端口暂不支持自动激励；生成的 testbench 中仅连接为 wire，不主动驱动。'));
    return;
  }
  if (port.direction === 'output') {
    const checkpointCount = stimCheckpointCountForPort(port.name);
    const assertionCount = (stimModel.assertions ?? []).filter(assertion => assertion.signal === port.name).length;
    container.append(el('div', 'stim-hint', `为此输出端口指定结束时间期望值，或使用顶部「检查点…」设置指定时刻的输出期望值，也可用「断言…」在任意时刻对输入/输出信号做 == / != 断言；均留空则仅观测波形。${checkpointCount ? `当前有 ${checkpointCount} 个检查点使用此输出。` : ''}${assertionCount ? `当前有 ${assertionCount} 个断言检查此信号。` : ''}`));
    const validation = el('div', 'stim-validation');
    validation.id = 'stim-validation';
    validation.hidden = true;
    container.append(validation);
    const row = el('div', 'stim-form-row');
    const effectiveRadix: RadixChoice = stimModel.expectRadix?.[port.name] ?? 'auto';
    const field = el('label', 'stim-field');
    field.append(el('span', '', '结束时间期望值（可空）'));
    const input = document.createElement('input');
    input.type = 'text';
    input.className = 'text-input mono stim-expect-input';
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.placeholder = stimRadixPlaceholder(effectiveRadix);
    input.value = stimModel.expect?.[port.name] ?? '';
    input.addEventListener('input', () => {
      if (!stimModel) return;
      if (!stimModel.expect) stimModel.expect = {};
      const value = input.value.trim();
      if (value) stimModel.expect[port.name] = value;
      else delete stimModel.expect[port.name];
      stimCheckResults.delete(port.name);
      markStimChanged();
    });
    field.append(input);
    row.append(field);
    const radixField = el('label', 'stim-field');
    radixField.append(el('span', '', '输出进制'));
    const radixSelect = createStimRadixSelect(['auto', 'bin', 'hex', 'oct', 'dec'], effectiveRadix, next => {
      if (!stimModel) return;
      const model = stimModel;
      const rawBefore = model.expect?.[port.name]?.trim() ?? '';
      const oldRadix = expectedRadixForStimulus(model, port.name, port.width) as ExpectedRadix;
      if (next === 'auto') {
        if (model.expectRadix) {
          delete model.expectRadix[port.name];
          if (!Object.keys(model.expectRadix).length) delete model.expectRadix;
        }
      } else {
        if (!model.expectRadix) model.expectRadix = {};
        model.expectRadix[port.name] = next;
        if (rawBefore) {
          try {
            const spec = parseExpectedSpec(rawBefore, port.width, oldRadix);
            const formatted = formatExpectedSpec(spec, port.width, next);
            if (!model.expect) model.expect = {};
            model.expect[port.name] = formatted;
          } catch { /* keep raw so the user can fix it */ }
        }
      }
      stimCheckResults.delete(port.name);
      markStimChanged();
      renderStimEditor();
    });
    radixSelect.id = 'stim-output-radix';
    radixField.append(radixSelect);
    row.append(radixField);
    container.append(row);
    container.append(el('div', 'stim-hint', `当前按「${stimRadixLabel(stimModel.expectRadix?.[port.name] ?? 'auto')}」解析输入；0x / 0b / 0o / 0d 前缀始终优先于所选进制。二进制 x/z/?、十六进制或八进制 x/? 表示忽略对应位，十进制可输入 x 表示全部忽略；切换进制会转换已填写的值。左侧摘要、下方结果与批量回归会汇总结束时间和全部检查点的比较结果。`));
    const check = stimCheckResults.get(port.name);
    if (check) {
      const box = el('div', `stim-check-result ${check.ok ? 'ok' : 'fail'}`);
      box.append(el('div', 'stim-check-title', check.ok ? '输出比较通过' : '输出比较不匹配'));
      if (check.time !== undefined) box.append(el('div', 'stim-check-line', `失败检查点时间：${formatNs(check.time)} ns`));
      if (check.error) box.append(el('div', 'stim-check-line', check.error));
      if (check.expectedBits) box.append(el('div', 'stim-check-line', `期望 HEX：${formatBitsDisplay(check.expectedBits)}`));
      if (check.maskBits && !/^1+$/.test(check.maskBits)) box.append(el('div', 'stim-check-line', `比较掩码 HEX：${formatBitsDisplay(check.maskBits)}`));
      if (check.actualBits) box.append(el('div', 'stim-check-line', `实际 HEX：${formatBitsDisplay(check.actualBits)}`));
      if (!check.ok && check.diffBits) {
        box.append(el('div', 'stim-check-line', `差异 HEX：${formatBitsDisplay(check.diffBits)}`));
        const diffIndex = check.diffBits.indexOf('1');
        if (diffIndex >= 0) {
          const bitFromLsb = check.expectedBits.length - 1 - diffIndex;
          box.append(el('div', 'stim-check-line', `首个差异位：bit ${bitFromLsb}（从 LSB=0 计）`));
        }
      }
      if (check.samples.length) {
        box.append(el('div', 'stim-check-line', '全部检查结果：'));
        for (const sample of check.samples) {
          const when = sample.kind === 'checkpoint' ? `检查点 ${formatNs(sample.time ?? 0)} ns` : '结束时间';
          const detail = sample.ok
            ? '通过'
            : `不匹配${sample.expectedBits ? `，期望 ${formatBitsDisplay(sample.expectedBits)}` : ''}${sample.actualBits ? `，实际 ${formatBitsDisplay(sample.actualBits)}` : ''}${sample.error ? `（${sample.error}）` : ''}`;
          box.append(el('div', 'stim-check-line', `${when}：${detail}`));
        }
      }
      container.append(box);
    }
    refreshStimValidation();
    return;
  }
  let signal = stimModel.signals[port.name];
  if (!signal) {
    signal = { kind: 'timeline', events: [{ time: 0, value: '0'.repeat(Math.max(1, port.width)) }] };
    stimModel.signals[port.name] = signal;
  }

  const typeRow = el('div', 'stim-form-row');
  const typeField = el('label', 'stim-field');
  typeField.append(el('span', '', '激励类型'));
  const typeSelect = document.createElement('select');
  typeSelect.className = 'select';
  const typeChoices: [string, string][] = [];
  if (port.width === 1) typeChoices.push(['clock', '时钟']);
  typeChoices.push(['timeline', '电平/时间线'], ['sequence', '序列'], ['random', '随机']);
  if (!typeChoices.some(([value]) => value === signal.kind)) {
    typeChoices.push([signal.kind, signal.kind === 'clock' ? '时钟（需 1 位端口）' : signal.kind]);
  }
  for (const [value, label] of typeChoices) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    typeSelect.append(opt);
  }
  typeSelect.value = signal.kind;
  typeSelect.onchange = () => {
    if (!stimModel) return;
    const previous = stimModel.signals[port.name];
    const priorRadix = previous && (previous.kind === 'timeline' || previous.kind === 'sequence') ? previous.radix : undefined;
    if (typeSelect.value === 'clock') {
      stimModel.signals[port.name] = { kind: 'clock', period: 10, duty: 50, phase: 0, initial: '0' };
    } else if (typeSelect.value === 'random') {
      stimModel.signals[port.name] = defaultRandomSignal();
    } else if (typeSelect.value === 'sequence') {
      const next = defaultSequenceSignal(port.width);
      if (priorRadix) next.radix = priorRadix;
      stimModel.signals[port.name] = next;
    } else {
      stimModel.signals[port.name] = {
        kind: 'timeline',
        events: [{ time: 0, value: '0'.repeat(Math.max(1, port.width)) }],
        ...(priorRadix ? { radix: priorRadix } : {}),
      };
    }
    renderStimEditor();
    markStimChanged();
  };
  typeField.append(typeSelect);
  typeRow.append(typeField);
  if (signal.kind === 'timeline' || signal.kind === 'sequence') {
    const radixField = el('label', 'stim-field');
    radixField.append(el('span', '', '数值进制'));
    const radixSelect = createStimRadixSelect(['bin', 'hex', 'oct', 'dec'], stimulusSignalRadix(signal, port.width), next => {
      if (!stimModel || next === 'auto') return;
      const s = stimModel.signals[port.name];
      if (!s || (s.kind !== 'timeline' && s.kind !== 'sequence')) return;
      s.radix = next;
      renderStimEditor();
      markStimChanged();
    });
    radixSelect.id = 'stim-input-radix';
    radixField.append(radixSelect);
    typeRow.append(radixField);
  }
  container.append(typeRow);

  const validation = el('div', 'stim-validation');
  validation.id = 'stim-validation';
  validation.hidden = true;
  container.append(validation);

  const preview = el('div', 'stim-preview');
  preview.id = 'stim-preview';
  container.append(preview);

  const liveRow = el('div', 'stim-live-row');
  const liveButton = el('button', 'btn small', '写入暂停仿真') as HTMLButtonElement;
  liveButton.type = 'button';
  liveButton.id = 'stim-deposit-live';
  liveButton.onclick = () => { void depositStimulusToPausedSim(); };
  const liveStatus = el('span', 'stim-live-status');
  liveStatus.id = 'stim-live-status';
  liveRow.append(liveButton, liveStatus);
  container.append(liveRow);

  if (signal.kind === 'clock') {
    const row = el('div', 'stim-form-row');
    const periodField = stimNumberField('周期 (ns)', signal.period, 0.001, 0.002, value => {
      if (!stimModel) return;
      const s = stimModel.signals[port.name];
      if (s?.kind !== 'clock') return;
      s.period = value;
      markStimChanged();
    });
    row.append(periodField);
    const dutyField = stimNumberField('占空比 (%)', signal.duty, 1, 1, value => {
      if (!stimModel) return;
      const s = stimModel.signals[port.name];
      if (s?.kind !== 'clock') return;
      s.duty = value;
      markStimChanged();
    });
    row.append(dutyField);
    const phaseField = stimNumberField('初相位 (ns)', signal.phase, 0.001, 0, value => {
      if (!stimModel) return;
      const s = stimModel.signals[port.name];
      if (s?.kind !== 'clock') return;
      s.phase = value;
      markStimChanged();
    });
    row.append(phaseField);
    const initField = el('label', 'stim-field');
    initField.append(el('span', '', '初始电平'));
    const initSelect = document.createElement('select');
    initSelect.className = 'select';
    for (const value of ['0', '1']) {
      const opt = el('option', '', value);
      opt.value = value;
      initSelect.append(opt);
    }
    initSelect.value = signal.initial;
    initSelect.onchange = () => {
      if (!stimModel) return;
      const s = stimModel.signals[port.name];
      if (s?.kind !== 'clock') return;
      s.initial = initSelect.value === '1' ? '1' : '0';
      markStimChanged();
    };
    initField.append(initSelect);
    row.append(initField);
    container.append(row);
    container.append(el('div', 'stim-hint', '时钟由生成的 testbench 用 initial/forever 延时产生；周期、占空比和初相位精度为 1 ps。'));
  } else if (signal.kind === 'random') {
    const row = el('div', 'stim-form-row');
    row.append(stimNumberField('种子（整数）', signal.seed, 1, -2147483648, value => {
      if (!stimModel) return;
      const s = stimModel.signals[port.name];
      if (s?.kind !== 'random') return;
      s.seed = value;
      markStimChanged();
    }, true));
    row.append(stimNumberField('更新间隔 (ns)', signal.interval, 0.001, 0.001, value => {
      if (!stimModel) return;
      const s = stimModel.signals[port.name];
      if (s?.kind !== 'random') return;
      s.interval = value;
      markStimChanged();
    }));
    const modeField = el('label', 'stim-field');
    modeField.append(el('span', '', '随机模式'));
    const modeSelect = document.createElement('select');
    modeSelect.className = 'select';
    for (const [value, label] of [['uniform', '均匀随机'], ['toggle', '随机翻转']]) {
      const opt = document.createElement('option');
      opt.value = value;
      opt.textContent = label;
      modeSelect.append(opt);
    }
    modeSelect.value = signal.mode === 'toggle' ? 'toggle' : 'uniform';
    modeSelect.onchange = () => {
      if (!stimModel) return;
      const s = stimModel.signals[port.name];
      if (s?.kind !== 'random') return;
      s.mode = modeSelect.value === 'toggle' ? 'toggle' : 'uniform';
      markStimChanged();
    };
    modeField.append(modeSelect);
    row.append(modeField);
    container.append(row);
    container.append(el('div', 'stim-hint', '随机信号由生成的 testbench 用 Verilog-2005 $random(seed) 按固定种子与更新间隔产生确定性伪随机值（可复现）：均匀随机每步产生新值，随机翻转每步按随机掩码翻转当前值；仿真在结束时间停止。'));
  } else if (signal.kind === 'sequence') {
    const radix = stimulusSignalRadix(signal, port.width);
    const row = el('div', 'stim-form-row');
    row.append(stimNumberField('步长 (ns)', signal.step, 0.001, 0.001, value => {
      if (!stimModel) return;
      const s = stimModel.signals[port.name];
      if (s?.kind !== 'sequence') return;
      s.step = value;
      markStimChanged();
    }));
    container.append(row);
    const toolbar = el('div', 'stim-timeline-toolbar');
    const addValueBtn = el('button', 'btn small', '＋ 添加值') as HTMLButtonElement;
    addValueBtn.type = 'button';
    addValueBtn.onclick = () => {
      if (!stimModel) return;
      const s = stimModel.signals[port.name];
      if (s?.kind !== 'sequence') return;
      const last = s.values[s.values.length - 1];
      s.values.push(last && last.length === port.width ? last : '0'.repeat(port.width));
      renderStimEditor();
      markStimChanged();
    };
    toolbar.append(addValueBtn);
    toolbar.append(el('span', 'stim-hint', `按步长 ${formatNs(signal.step)} ns 循环输出以下值；当前按${stimRadixLabel(radix)}输入（${port.width} 位），0x/0b/0o/0d 前缀始终优先，支持 x/z`));
    container.append(toolbar);
    const table = el('div', 'stim-events');
    const header = el('div', 'stim-events-header');
    header.append(el('span', 'c-time', '序号'), el('span', 'c-value', `值（${stimRadixLabel(radix)}）`), el('span', 'c-act', ''));
    table.append(header);
    signal.values.forEach((value, index) => {
      const valueRow = el('div', 'stim-event-row');
      valueRow.dataset.valueIndex = String(index);
      const order = el('span', 'mono c-time', `#${index + 1}`);
      const valueInput = document.createElement('input');
      valueInput.type = 'text';
      valueInput.className = 'text-input mono c-value';
      valueInput.spellcheck = false;
      valueInput.autocomplete = 'off';
      valueInput.value = formatStimulusBits(value, port.width, radix);
      valueInput.placeholder = stimRadixPlaceholder(radix);
      valueInput.addEventListener('input', () => {
        if (!stimModel) return;
        const s = stimModel.signals[port.name];
        if (s?.kind !== 'sequence') return;
        try {
          s.values[index] = parseStimulusBits(valueInput.value, port.width, radix);
          clearStimEditorError();
          markStimChanged();
        } catch (error) {
          setStimEditorError(`端口「${port.name}」序列值无效：${errorText(error)}`);
        }
      });
      const remove = el('button', 'stim-remove', '×') as HTMLButtonElement;
      remove.type = 'button';
      remove.title = '删除该值';
      remove.onclick = () => {
        if (!stimModel) return;
        const s = stimModel.signals[port.name];
        if (s?.kind !== 'sequence') return;
        s.values.splice(index, 1);
        renderStimEditor();
        markStimChanged();
      };
      valueRow.append(order, valueInput, remove);
      table.append(valueRow);
    });
    container.append(table);
    container.append(el('div', 'stim-hint', '序列由生成的 testbench 在时间 0 输出第 1 个值，此后每经过一个步长切换到下一个值并循环；仿真在结束时间停止，适合固定序列/握手控制与数据模式。'));
  } else {
    const toolbar = el('div', 'stim-timeline-toolbar');
    const addBtn = el('button', 'btn small', '＋ 添加事件') as HTMLButtonElement;
    addBtn.type = 'button';
    addBtn.onclick = () => {
      if (!stimModel) return;
      const s = stimModel.signals[port.name];
      if (s?.kind !== 'timeline') return;
      const maxTime = s.events.reduce((max, e) => Number.isFinite(e.time) ? Math.max(max, e.time) : max, 0);
      const lastValue = s.events[s.events.length - 1]?.value ?? '0'.repeat(port.width);
      s.events.push({ time: Math.round((maxTime + 10) * 1000) / 1000, value: lastValue.length === port.width ? lastValue : '0'.repeat(port.width) });
      renderStimEditor();
      markStimChanged();
    };
    toolbar.append(addBtn);
    const sortBtn = el('button', 'btn small', '按时间排序') as HTMLButtonElement;
    sortBtn.type = 'button';
    sortBtn.onclick = () => {
      if (!stimModel) return;
      const s = stimModel.signals[port.name];
      if (s?.kind !== 'timeline') return;
      s.events.sort((a, b) => a.time - b.time);
      renderStimEditor();
      markStimChanged();
    };
    toolbar.append(sortBtn);
    const radix = stimulusSignalRadix(signal, port.width);
    toolbar.append(el('span', 'stim-hint', `必须包含时间 0 的初始事件；当前按${stimRadixLabel(radix)}输入（${port.width} 位），0x/0b/0o/0d 前缀始终优先，支持 x/z`));
    container.append(toolbar);

    const table = el('div', 'stim-events');
    const header = el('div', 'stim-events-header');
    header.append(el('span', 'c-time', '时间 (ns)'), el('span', 'c-value', `值（${stimRadixLabel(radix)}）`), el('span', 'c-act', ''));
    table.append(header);
    signal.events.forEach((event, index) => {
      const row = el('div', 'stim-event-row');
      row.dataset.eventIndex = String(index);
      const timeInput = document.createElement('input');
      timeInput.type = 'number';
      timeInput.className = 'text-input mono c-time';
      timeInput.step = '0.001';
      timeInput.min = '0';
      timeInput.value = String(event.time);
      timeInput.addEventListener('input', () => {
        if (!stimModel) return;
        const s = stimModel.signals[port.name];
        if (s?.kind !== 'timeline') return;
        const parsed = Number(timeInput.value);
        if (!Number.isFinite(parsed)) { setStimEditorError('请输入有效的事件时间'); return; }
        const target = s.events[index];
        if (!target) return;
        target.time = parsed;
        clearStimEditorError();
        markStimChanged();
      });
      const valueInput = document.createElement('input');
      valueInput.type = 'text';
      valueInput.className = 'text-input mono c-value';
      valueInput.spellcheck = false;
      valueInput.autocomplete = 'off';
      valueInput.value = formatStimulusBits(event.value, port.width, radix);
      valueInput.placeholder = stimRadixPlaceholder(radix);
      valueInput.addEventListener('input', () => {
        if (!stimModel) return;
        const s = stimModel.signals[port.name];
        if (s?.kind !== 'timeline') return;
        const target = s.events[index];
        if (!target) return;
        try {
          target.value = parseStimulusBits(valueInput.value, port.width, radix);
          clearStimEditorError();
          markStimChanged();
        } catch (error) {
          setStimEditorError(`端口「${port.name}」值无效：${errorText(error)}`);
        }
      });
      const remove = el('button', 'stim-remove', '×') as HTMLButtonElement;
      remove.type = 'button';
      remove.title = '删除该事件';
      remove.onclick = () => {
        if (!stimModel) return;
        const s = stimModel.signals[port.name];
        if (s?.kind !== 'timeline') return;
        s.events.splice(index, 1);
        renderStimEditor();
        markStimChanged();
      };
      row.append(timeInput, valueInput, remove);
      table.append(row);
    });
    container.append(table);
    container.append(el('div', 'stim-hint', '在预览中拖动事件标记可调整时间（默认 0.1 ns 吸附，按住 Shift 为 0.5 ns，自动限制在 0 到结束时间并避开重复时间；标记可聚焦后用 ←/→ 调整）；点击时间线空白处会按当前值添加事件（1 位信号自动翻转 0/1）。表格仍可直接编辑精确时间与值；修改后会在 0.5 秒内自动保存到 stimulus/<顶层>.ivstim。'));
  }
  refreshStimPreview();
  refreshStimValidation();
  updateStimLiveEditControls();
}

function ensureValidStimulus(): boolean {
  if (!stimModel || !stimPorts.length) {
    showToast('请先读取端口并配置激励', 'error');
    return false;
  }
  const errors = [...(stimInputError ? [stimInputError] : []), ...stimValidationErrors()];
  if (errors.length) {
    showToast(errors[0], 'error');
    appendConsole(`[激励] 校验失败：\n${errors.join('\n')}\n`, 'stderr');
    const validation = document.getElementById('stim-validation');
    if (!validation) { /* editor may not show a validation element for output ports */ }
    return false;
  }
  return true;
}

function buildStimulusTestbench(): { moduleName: string; vcdFile: string; source: string } {
  if (!project || !stimModel || !stimPorts.length) throw new Error('尚未读取端口');
  const moduleName = uniqueTbModuleName(stimModel.top, project.modules);
  return generateTestbench(stimModel, stimPorts, { moduleName });
}

function openTbPreviewDialog(): void {
  if (!ensureValidStimulus() || !stimModel) return;
  let tb;
  try { tb = buildStimulusTestbench(); } catch (error) { showToast(errorText(error), 'error'); return; }
  $textarea('tb-preview-text').value = tb.source;
  $('tb-preview-info').textContent = `模块名：${tb.moduleName} · 波形文件：${tb.vcdFile} · 结束时间：${formatNs(stimModel.stopTime)} ns`;
  $dialog('tb-preview-dialog').showModal();
}

function defaultTbExportPath(moduleName: string): string {
  const hasTbDir = !!project?.files.some(node => node.type === 'dir' && node.name === 'tb');
  return `${hasTbDir ? 'tb/' : ''}${moduleName}.v`;
}

function openStimulusExportDialog(): void {
  if (!ensureValidStimulus() || !stimModel) return;
  let tb;
  try { tb = buildStimulusTestbench(); } catch (error) { showToast(errorText(error), 'error'); return; }
  $input('export-tb-path').value = defaultTbExportPath(tb.moduleName);
  $('export-tb-note').textContent = `模块 ${tb.moduleName}，波形文件 ${tb.vcdFile}；导出后可直接用 iverilog/vvp 独立运行。`;
  $('export-tb-error').textContent = '';
  $dialog('export-tb-dialog').showModal();
  $input('export-tb-path').focus();
  $input('export-tb-path').select();
}

async function submitStimulusExport(event: Event): Promise<void> {
  event.preventDefault();
  if (!project || !stimModel) return;
  if (!ensureValidStimulus()) return;
  const rel = $input('export-tb-path').value.trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '');
  const err = $('export-tb-error');
  if (!rel) { err.textContent = '请输入保存路径'; return; }
  if (!/\.v$/i.test(rel)) { err.textContent = '保存路径必须以 .v 结尾'; return; }
  let tb;
  try { tb = buildStimulusTestbench(); } catch (error) { err.textContent = errorText(error); return; }
  if (project.verilogFiles.includes(rel)) {
    if (!window.confirm(`文件 ${rel} 已存在，确定覆盖吗？`)) return;
  }
  await saveStimulusNow();
  try {
    await api.writeFile(rel, tb.source);
    const updated = await api.refreshProject();
    project = updated;
    projectModules = [...updated.modules];
    renderProject();
    $dialog('export-tb-dialog').close();
    showToast(`已导出 testbench：${rel}`, 'success');
    setView('code');
    await openFile(rel, { line: 1 });
  } catch (error) {
    err.textContent = errorText(error);
  }
}

function consumeStimCheckOutput(text: string): void {
  if (!stimCheckRunning) return;
  stimCheckBuffer += text;
  for (;;) {
    const nl = stimCheckBuffer.indexOf('\n');
    if (nl < 0) break;
    const line = stimCheckBuffer.slice(0, nl).trim();
    stimCheckBuffer = stimCheckBuffer.slice(nl + 1);
    handleStimCheckLine(line);
  }
}

function recordStimCheckSample(port: PortInfo, sample: StimCheckSample): void {
  const existing = stimCheckResults.get(port.name);
  const samples: StimCheckSample[] = existing ? [...existing.samples] : [];
  const keyOf = (s: StimCheckSample) => `${s.kind}:${s.kind === 'checkpoint' ? s.time ?? '' : ''}`;
  const key = keyOf(sample);
  const index = samples.findIndex(s => keyOf(s) === key);
  if (index >= 0) samples[index] = sample;
  else samples.push(sample);
  samples.sort((a, b) => {
    if (a.kind === 'final' && b.kind === 'final') return 0;
    if (a.kind === 'final') return 1;
    if (b.kind === 'final') return -1;
    return (a.time ?? 0) - (b.time ?? 0);
  });
  const failed = samples.find(s => !s.ok);
  const primary = failed ?? samples[samples.length - 1];
  if (!primary) return;
  stimCheckResults.set(port.name, {
    ok: !failed,
    expectedBits: primary.expectedBits,
    actualBits: primary.actualBits,
    maskBits: primary.maskBits,
    diffBits: primary.diffBits,
    error: primary.error,
    time: primary.kind === 'checkpoint' ? primary.time : undefined,
    samples,
  });
}

function handleStimCheckLine(line: string): void {
  if (!stimCheckRunning || !stimPorts.length) return;
  const marker = parseStimulusMarker(line);
  if (!marker) return;
  if (marker.kind === 'assert') {
    const time = roundTime(marker.time ?? 0);
    const modelAssertion = (stimModel?.assertions ?? []).find(assertion =>
      assertion.signal === marker.port && roundTime(assertion.time) === time);
    const op = marker.op ?? modelAssertion?.op ?? '==';
    stimAssertionResults.set(stimAssertionKey(time, marker.port), {
      time,
      signal: marker.port,
      op,
      ok: marker.status === 'PASS',
      expected: marker.expected,
      actual: marker.actual,
      error: marker.status === 'PASS' ? undefined : '断言条件不满足',
    });
    return;
  }
  const port = stimPorts.find(p => p.name === marker.port && p.direction === 'output');
  if (!port) return;
  if (marker.kind === 'exp') {
    const raw = stimModel?.expect?.[marker.port]?.trim() ?? '';
    let spec: { bits: string; mask: string } | null = null;
    try { spec = parseExpectedSpec(raw, port.width, expectedRadixForStimulus(stimModel!, port.name, port.width)); } catch { spec = null; }
    const actualRaw = marker.actual ?? '';
    if (marker.status === 'PASS') {
      if (spec) {
        const cmp = compareOutputBits(spec.bits, actualRaw, spec.mask);
        recordStimCheckSample(port, {
          kind: 'final',
          ok: cmp.ok,
          expectedBits: spec.bits,
          actualBits: cmp.actual,
          maskBits: spec.mask,
          diffBits: cmp.diff,
          error: cmp.error,
        });
      } else {
        recordStimCheckSample(port, {
          kind: 'final',
          ok: true,
          expectedBits: '',
          actualBits: actualRaw.toLowerCase(),
          maskBits: '1'.repeat(port.width),
          diffBits: '',
        });
      }
    } else {
      const expectedBits = marker.expected ?? spec?.bits ?? '';
      const maskBits = spec?.mask ?? '1'.repeat(port.width);
      const cmp = compareOutputBits(expectedBits || '0'.repeat(port.width), actualRaw, maskBits);
      recordStimCheckSample(port, {
        kind: 'final',
        ok: false,
        expectedBits,
        actualBits: cmp.actual,
        maskBits: cmp.mask,
        diffBits: cmp.diff,
        error: cmp.error,
      });
    }
    return;
  }
  const time = roundTime(marker.time ?? 0);
  const checkpoint = (stimModel?.checks ?? []).find(check => roundTime(check.time) === time);
  const raw = checkpoint?.expect?.[marker.port]?.trim() ?? '';
  let spec: { bits: string; mask: string } | null = null;
  try { if (raw) spec = parseExpectedSpec(raw, port.width, stimModel ? expectedRadixForStimulus(stimModel, port.name, port.width) : 'auto'); } catch { spec = null; }
  const expectedBits = spec?.bits ?? marker.expected ?? '';
  const maskBits = spec?.mask ?? '1'.repeat(port.width);
  const actualRaw = marker.actual ?? '';
  let ok = marker.status === 'PASS';
  let actualBits = '';
  let diffBits = '';
  let error: string | undefined;
  if (actualRaw) {
    const cmp = compareOutputBits(expectedBits || '0'.repeat(port.width), actualRaw, maskBits);
    actualBits = cmp.actual;
    diffBits = cmp.diff;
    error = cmp.error;
    if (marker.status === 'PASS' && spec) ok = cmp.ok;
  }
  recordStimCheckSample(port, {
    kind: 'checkpoint',
    time,
    ok: marker.status === 'FAIL' ? false : ok,
    expectedBits: spec?.bits ?? marker.expected ?? '',
    actualBits,
    maskBits: spec?.mask ?? maskBits,
    diffBits,
    error,
  });
}

function finishStimulusChecks(): void {
  if (!stimCheckRunning) return;
  const tail = stimCheckBuffer.trim();
  stimCheckBuffer = '';
  if (tail) handleStimCheckLine(tail);
  stimCheckRunning = false;
  if (!stimModel || !stimPorts.length) return;
  const expect = stimModel.expect ?? {};
  const allCheckedPorts = stimCheckedPorts();
  const assertions = stimModel.assertions ?? [];
  if (!allCheckedPorts.length && !assertions.length) return;
  for (const port of allCheckedPorts) {
    const rawFinal = expect[port.name]?.trim() ?? '';
    if (rawFinal) {
      const existing = stimCheckResults.get(port.name);
      if (!existing?.samples.some(sample => sample.kind === 'final')) {
        let expectedBits = '';
        let maskBits = '1'.repeat(port.width);
        try {
          const spec = parseExpectedSpec(rawFinal, port.width, expectedRadixForStimulus(stimModel, port.name, port.width));
          expectedBits = spec.bits;
          maskBits = spec.mask;
        } catch { /* validation handles */ }
        recordStimCheckSample(port, {
          kind: 'final',
          ok: false,
          expectedBits,
          actualBits: '',
          maskBits,
          diffBits: '',
          error: '仿真未输出结束时间比较结果（可能编译失败或未运行到结束时间）',
        });
      }
    }
    for (const checkpoint of stimModel.checks ?? []) {
      const rawCheck = checkpoint.expect?.[port.name]?.trim() ?? '';
      if (!rawCheck) continue;
      const time = roundTime(checkpoint.time);
      const existing = stimCheckResults.get(port.name);
      if (existing?.samples.some(sample => sample.kind === 'checkpoint' && sample.time === time)) continue;
      let expectedBits = '';
      let maskBits = '1'.repeat(port.width);
      try {
        const spec = parseExpectedSpec(rawCheck, port.width, expectedRadixForStimulus(stimModel, port.name, port.width));
        expectedBits = spec.bits;
        maskBits = spec.mask;
      } catch { /* validation handles */ }
      recordStimCheckSample(port, {
        kind: 'checkpoint',
        time,
        ok: false,
        expectedBits,
        actualBits: '',
        maskBits,
        diffBits: '',
        error: '仿真未输出该检查点的比较结果（可能编译失败或未运行到检查点时间）',
      });
    }
  }
  for (const assertion of assertions) {
    const time = roundTime(assertion.time);
    const key = stimAssertionKey(time, assertion.signal);
    if (stimAssertionResults.has(key)) continue;
    const port = stimPorts.find(p => p.name === assertion.signal);
    let expectedBits = '';
    if (port) {
      try { expectedBits = parseExpectedSpec(assertion.value, port.width, assertion.radix ?? expectedRadixForStimulus(stimModel, port.name, port.width)).bits; } catch { expectedBits = ''; }
    }
    stimAssertionResults.set(key, {
      time,
      signal: assertion.signal,
      op: assertion.op,
      ok: false,
      expected: expectedBits,
      actual: '',
      error: '仿真未输出该断言的比较结果（可能编译失败或未运行到断言时间）',
    });
  }
  const failures = allCheckedPorts.filter(port => !(stimCheckResults.get(port.name)?.ok ?? false)).length;
  const total = allCheckedPorts.length;
  const assertionFailures = assertions.filter(assertion =>
    !(stimAssertionResults.get(stimAssertionKey(roundTime(assertion.time), assertion.signal))?.ok ?? false)).length;
  const totalChecks = stimExpectedCheckCount();
  renderStimSignals();
  renderStimEditor();
  const assertionDialog = document.getElementById('assertion-dialog') as HTMLDialogElement | null;
  if (assertionDialog?.open) renderAssertionDialogRows();
  if (failures || assertionFailures) {
    const parts: string[] = [];
    if (failures) parts.push(`输出比较失败：${failures}/${total} 个输出不匹配`);
    if (assertionFailures) parts.push(`断言失败：${assertionFailures}/${assertions.length} 个断言不通过`);
    const message = parts.join('；');
    setStimulusStatus(message, 'error');
    showToast(message, 'error');
  } else if (total) {
    const suffix = totalChecks > total ? `（共 ${totalChecks} 项检查）` : '';
    setStimulusStatus(`输出比较通过：${total} 个输出全部匹配${suffix}`, 'ok');
    showToast(`输出比较通过：${total} 个输出全部匹配${suffix}`, 'success');
  } else {
    setStimulusStatus(`断言通过：${assertions.length} 个断言全部通过`, 'ok');
    showToast(`断言通过：${assertions.length} 个断言全部通过`, 'success');
  }
  if (activePanel !== 'stimulus') setActivePanel('stimulus');
}

async function runStimulus(): Promise<void> {
  if (!project || stimBusy) return;
  if (!appInfo?.toolchain.iverilog || !appInfo.toolchain.patched) {
    showToast('未找到带调试补丁的 vvp，请先构建随附工具链（npm run ivdbg:build）', 'error');
    return;
  }
  if (!ensureValidStimulus() || !stimModel) return;
  let tb;
  try { tb = buildStimulusTestbench(); } catch (error) { showToast(errorText(error), 'error'); return; }
  await saveStimulusNow();
  const expect = stimModel.expect ?? {};
  const expectedCount = stimPorts.filter(p => p.direction === 'output' && (expect[p.name] ?? '').trim()).length;
  const checkpointCount = (stimModel.checks ?? []).reduce((sum, check) => {
    let count = 0;
    for (const port of stimPorts) {
      if (port.direction === 'output' && (check.expect?.[port.name] ?? '').trim()) count += 1;
    }
    return sum + count;
  }, 0);
  const assertionCount = stimModel.assertions?.length ?? 0;
  const totalChecks = expectedCount + checkpointCount + assertionCount;
  stimCheckResults.clear();
  stimAssertionResults.clear();
  stimCheckBuffer = '';
  stimCheckRunning = totalChecks > 0;
  const compareParts: string[] = [];
  if (expectedCount) compareParts.push(`${expectedCount} 个输出期望值`);
  if (checkpointCount) compareParts.push(`${checkpointCount} 个检查点`);
  if (assertionCount) compareParts.push(`${assertionCount} 个断言`);
  const compareNote = totalChecks > 0
    ? `，比较 ${compareParts.join('、')}\n`
    : '\n';
  const banner = `[激励] 顶层 ${stimModel.top}，生成临时 testbench ${tb.moduleName}，运行到 ${formatNs(stimModel.stopTime)} ns${compareNote}`;
  const launched = await launchSimulation({
    topOverride: tb.moduleName,
    extraSources: [{ path: '.ivstudio_tb.v', text: tb.source }],
  }, { requireConfigTop: false, banner });
  if (!launched) {
    stimCheckRunning = false;
    stimCheckBuffer = '';
    stimAssertionResults.clear();
    renderStimSignals();
    renderStimEditor();
    return;
  }
  if (totalChecks > 0) setStimulusStatus('正在仿真并比较输出…');
}

function formatRegressionDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  return `${Math.round(ms)} ms`;
}

function regressionReportText(result: RegressionResult): string {
  const lines: string[] = [];
  lines.push('批量激励回归报告');
  if (result.items.length) {
    lines.push(`通过 ${result.passed}，失败 ${result.failed}，共 ${result.items.length} 个激励，总耗时 ${formatRegressionDuration(result.totalDurationMs)}`);
  } else if (result.error) {
    lines.push(result.error);
  }
  for (const item of result.items) {
    lines.push(`${item.ok ? '[通过]' : '[失败]'} ${item.file}（顶层 ${item.top}，耗时 ${formatRegressionDuration(item.durationMs)}）：${item.summary}`);
    if (!item.ok && item.output) {
      lines.push('  日志尾部：');
      for (const line of item.output.split(/\r?\n/)) lines.push(`    ${line}`);
    }
  }
  return lines.join('\n') + '\n';
}

function updateRegressionButtons(): void {
  const btn = document.getElementById('regression-rerun-failed') as HTMLButtonElement | null;
  if (!btn) return;
  btn.disabled = regressionBusy || !regressionResult || regressionResult.items.length === 0 || regressionResult.failed === 0;
}

function mergeRegressionResult(previous: RegressionResult | null, next: RegressionResult): RegressionResult {
  if (!previous || !previous.items.length) return next;
  if (next.error && !next.items.length) return next;
  const replacements = new Map(next.items.map(item => [item.file, item]));
  const merged: RegressionResult['items'] = [];
  const seen = new Set<string>();
  let unchangedDuration = 0;
  for (const item of previous.items) {
    const replacement = replacements.get(item.file);
    if (replacement) {
      merged.push(replacement);
      seen.add(item.file);
    } else {
      merged.push(item);
      unchangedDuration += Number.isFinite(item.durationMs) ? Math.max(0, item.durationMs) : 0;
    }
  }
  for (const item of next.items) {
    if (!seen.has(item.file)) merged.push(item);
  }
  const passed = merged.filter(item => item.ok).length;
  const failed = merged.length - passed;
  return {
    ok: failed === 0,
    items: merged,
    passed,
    failed,
    totalDurationMs: Math.round(unchangedDuration + (Number.isFinite(next.totalDurationMs) ? next.totalDurationMs : 0)),
  };
}

function openRegressionItemStimulus(item: { file: string; top: string }): void {
  if (!project) return;
  if (!project.modules.includes(item.top)) {
    showToast(`顶层模块 ${item.top} 不在当前项目中，无法在激励页打开`, 'error');
    return;
  }
  $dialog('regression-dialog').close();
  const select = $select('stim-top');
  if (select.value !== item.top) {
    select.value = item.top;
    select.dispatchEvent(new Event('change'));
  }
  setActivePanel('stimulus');
  if (!stimBusy && (stimLoadedTop !== item.top || !stimModel)) void loadStimulusPorts();
  const expected = `stimulus/${item.top}.ivstim`;
  if (item.file !== expected) {
    showToast(`已切换顶层 ${item.top}；激励页按约定读取 ${expected}（回归项为 ${item.file}）`, 'info');
  } else {
    showToast(`已在激励页打开 ${item.file}`, 'success');
  }
}

function renderRegressionDialog(result: RegressionResult, note?: string): void {
  regressionResult = result;
  const summary = $('regression-summary');
  const hasError = !!result.error && !result.items.length;
  const ok = result.ok && !hasError;
  summary.className = `ref-summary ${ok ? 'ok' : 'bad'}`;
  const durationText = `总耗时 ${formatRegressionDuration(result.totalDurationMs)}`;
  summary.textContent = result.items.length
    ? `回归完成：通过 ${result.passed}，失败 ${result.failed}（共 ${result.items.length} 个激励，${durationText}）${note ? ` · ${note}` : ''}`
    : (result.error ?? '没有可运行的激励文件');
  const list = $('regression-list');
  list.replaceChildren();
  if (!result.items.length) {
    list.append(el('div', 'netlist-empty', result.error ?? '没有可运行的激励文件'));
    updateRegressionButtons();
    return;
  }
  for (const item of result.items) {
    const row = el('div', `regression-item ${item.ok ? 'passed' : 'failed'}`);
    const head = el('div', 'regression-head');
    head.append(el('span', `regression-badge ${item.ok ? 'ok' : 'fail'}`, item.ok ? '通过' : '失败'));
    const fileLabel = el('span', 'regression-file', item.file);
    fileLabel.title = `顶层 ${item.top}，耗时 ${formatRegressionDuration(item.durationMs)}`;
    head.append(fileLabel);
    head.append(el('span', 'regression-top', `顶层 ${item.top}`));
    head.append(el('span', 'regression-duration', `耗时 ${formatRegressionDuration(item.durationMs)}`));
    if (project?.modules.includes(item.top)) {
      const openBtn = el('button', 'regression-open', '在激励页打开') as HTMLButtonElement;
      openBtn.type = 'button';
      openBtn.title = `切换到激励页并载入顶层 ${item.top}`;
      openBtn.onclick = (event) => {
        event.stopPropagation();
        openRegressionItemStimulus(item);
      };
      head.append(openBtn);
    }
    row.append(head);
    row.append(el('div', 'regression-summary-text', item.summary));
    if (!item.ok && item.output) row.append(el('pre', 'regression-log', item.output));
    if (!item.ok) {
      fileLabel.classList.add('clickable');
      fileLabel.title = `点击在激励页打开顶层 ${item.top}`;
      fileLabel.onclick = (event) => {
        event.stopPropagation();
        openRegressionItemStimulus(item);
      };
    }
    list.append(row);
  }
  $button('regression-copy').disabled = false;
  updateRegressionButtons();
}

async function runRegressionSuite(files?: string[]): Promise<void> {
  if (!project || regressionBusy) return;
  const filterFiles = files && files.length ? [...new Set(files)] : undefined;
  const previousResult = regressionResult;
  regressionBusy = true;
  updateStimControls();
  updateRegressionButtons();
  const dialog = $dialog('regression-dialog');
  const summary = $('regression-summary');
  summary.className = 'ref-summary';
  summary.textContent = filterFiles ? `正在仅重跑 ${filterFiles.length} 个失败激励…` : '正在批量运行激励回归…';
  const list = $('regression-list');
  list.replaceChildren(el('div', 'netlist-empty', filterFiles
    ? '正在重新读取端口、编译并运行所选失败激励，请稍候…'
    : '正在读取端口、编译并运行 stimulus/*.ivstim，请稍候…'));
  $button('regression-copy').disabled = true;
  if (!dialog.open) dialog.showModal();
  try {
    const raw = await api.runStimulusRegression(filterFiles);
    const result = filterFiles ? mergeRegressionResult(previousResult, raw) : raw;
    renderRegressionDialog(result, filterFiles ? `本次仅重跑 ${filterFiles.length} 个失败激励` : undefined);
    if (result.ok) showToast(`回归通过：${result.passed} 个激励全部通过`, 'success');
    else showToast(`回归完成：${result.passed} 通过 / ${result.failed} 失败`, 'error');
  } catch (error) {
    renderRegressionDialog({
      ok: false, items: [], passed: 0, failed: 0, totalDurationMs: 0, error: errorText(error),
    });
    showToast(`批量回归失败：${errorText(error)}`, 'error');
  } finally {
    regressionBusy = false;
    updateStimControls();
    updateRegressionButtons();
  }
}

function moduleParametersForTop(top: string): SymbolInfo[] {
  const mod = verilogIndex.modules.get(top);
  if (!mod) return [];
  return [...mod.symbols.values()]
    .filter(symbol => symbol.kind === 'parameter')
    .sort((a, b) => a.line - b.line || a.column - b.column);
}

function openStimParamsDialog(): void {
  if (!project || !stimModel || !stimTop) return;
  const params = moduleParametersForTop(stimTop);
  if (!params.length) {
    showToast(`顶层模块 ${stimTop} 没有可覆盖的 parameter 参数`, 'info');
    return;
  }
  const list = $('param-list');
  list.replaceChildren();
  for (const param of params) {
    const row = el('div', 'param-row');
    row.append(el('span', 'param-name', param.name));
    row.append(el('span', 'param-default', `默认 ${param.parameterValue ?? '—'}`));
    const input = document.createElement('input');
    input.className = 'text-input mono param-input';
    input.dataset.param = param.name;
    input.spellcheck = false;
    input.autocomplete = 'off';
    input.placeholder = param.parameterValue ? `默认 ${param.parameterValue}` : '使用默认值';
    input.value = stimModel?.params?.[param.name] ?? '';
    row.append(input);
    list.append(row);
  }
  $('param-note').textContent = `参数覆盖写入生成 TB 的 ${stimTop} #(.参数(值)) 实例，留空使用模块默认值。保存后会按新参数重新读取端口，使参数化端口位宽与激励配置一致。`;
  $('param-error').textContent = '';
  $dialog('param-dialog').showModal();
  list.querySelector<HTMLInputElement>('.param-input')?.focus();
}

async function saveStimParamsDialog(event: Event): Promise<void> {
  event.preventDefault();
  if (!stimModel || !stimTop) return;
  const params: Record<string, string> = {};
  $('param-list').querySelectorAll<HTMLInputElement>('.param-input').forEach(input => {
    const name = input.dataset.param ?? '';
    const value = input.value.trim();
    if (name && value) params[name] = value;
  });
  const paramErrors = validateStimulus({ ...stimModel, params }, stimPorts).filter(error => error.startsWith('参数'));
  if (paramErrors.length) {
    $('param-error').textContent = paramErrors.join('；');
    return;
  }
  const errorEl = $('param-error');
  errorEl.textContent = '';
  stimBusy = true;
  updateStimControls();
  try {
    const ports = await api.extractPorts({ buffers: collectBuffers(), top: stimTop, params });
    if (!stimModel) return;
    const previousModel: Stimulus = { ...stimModel, params };
    const nextModel = coerceStimulus(previousModel, stimTop, ports);
    for (const port of ports) {
      if (port.direction !== 'input') continue;
      const signal = nextModel.signals[port.name];
      if (!signal || signal.kind !== 'timeline') continue;
      for (const timelineEvent of signal.events) {
        if (timelineEvent.value.length === port.width) continue;
        try {
          timelineEvent.value = parseStimulusBits(timelineEvent.value, port.width, port.width >= 16);
        } catch {
          timelineEvent.value = '0'.repeat(Math.max(1, port.width));
        }
      }
    }
    nextModel.params = params;
    if (!nextModel.expect) nextModel.expect = {};
    stimPorts = ports;
    stimModel = nextModel;
    stimCheckResults.clear();
    stimAssertionResults.clear();
    stimCheckRunning = false;
    stimCheckBuffer = '';
    stimInputError = '';
    if (!stimSelected || !ports.some(p => p.name === stimSelected)) {
      stimSelected = ports.find(p => p.direction === 'input' && stimModel!.signals[p.name]?.kind === 'clock')?.name
        ?? ports.find(p => p.direction === 'input')?.name
        ?? ports[0]?.name
        ?? null;
    }
    $input('stim-stop').value = String(stimModel.stopTime);
    $dialog('param-dialog').close();
    renderStimSignals();
    renderStimEditor();
    markStimChanged();
    updateStimControls();
    showToast(Object.keys(params).length ? `已应用 ${Object.keys(params).length} 个参数覆盖并更新端口位宽` : '已恢复默认参数并更新端口', 'success');
  } catch (error) {
    errorEl.textContent = `参数覆盖后读取端口失败：${errorText(error)}`;
  } finally {
    stimBusy = false;
    updateStimControls();
  }
}

function renderCheckpointDialogRows(): void {
  const list = $('checkpoint-list');
  list.replaceChildren();
  const outputs = stimPorts.filter(port => port.direction === 'output');
  if (!stimCheckpointDraft.length) {
    list.append(el('div', 'panel-hint', '尚未添加检查点。点击下方「添加检查点」设置时间与输出期望值。'));
    return;
  }
  stimCheckpointDraft.forEach((checkpoint, index) => {
    const row = el('div', 'checkpoint-row');
    const head = el('div', 'checkpoint-head');
    head.append(el('span', 'checkpoint-index', `检查点 ${index + 1}`));
    const timeLabel = el('label', 'checkpoint-time');
    timeLabel.append(el('span', '', '时间 (ns)'));
    const timeInput = document.createElement('input');
    timeInput.type = 'number';
    timeInput.className = 'text-input mono';
    timeInput.step = '0.001';
    timeInput.min = '0';
    timeInput.value = Number.isFinite(checkpoint.time) ? String(checkpoint.time) : '';
    timeInput.addEventListener('input', () => {
      const parsed = Number(timeInput.value);
      checkpoint.time = Number.isFinite(parsed) ? parsed : Number.NaN;
    });
    timeLabel.append(timeInput);
    head.append(timeLabel);
    const remove = el('button', 'stim-remove', '×') as HTMLButtonElement;
    remove.type = 'button';
    remove.title = '删除该检查点';
    remove.onclick = () => {
      stimCheckpointDraft.splice(index, 1);
      renderCheckpointDialogRows();
    };
    head.append(remove);
    row.append(head);
    const portsBox = el('div', 'checkpoint-ports');
    if (!outputs.length) portsBox.append(el('span', 'panel-hint', '当前顶层没有输出端口'));
    for (const port of outputs) {
      const cell = el('div', 'checkpoint-port');
      const caption = port.width > 1 ? `${port.name} [${port.msb}:${port.lsb}]` : port.name;
      const portHead = el('div', 'checkpoint-port-head');
      portHead.append(el('span', 'checkpoint-port-name', caption));
      const currentRadix: RadixChoice = stimCheckpointRadixDraft[port.name] ?? 'auto';
      const radixSelect = createStimRadixSelect(['auto', 'bin', 'hex', 'oct', 'dec'], currentRadix, next => {
        if (!stimModel) return;
        for (const check of stimCheckpointDraft) {
          const raw = check.expect[port.name];
          if (!raw) continue;
          try {
            const spec = parseExpectedSpec(raw, port.width, currentRadix);
            if (next === 'auto') check.expect[port.name] = raw;
            else check.expect[port.name] = formatExpectedSpec(spec, port.width, next);
          } catch { /* keep raw */ }
        }
        if (next === 'auto') delete stimCheckpointRadixDraft[port.name];
        else stimCheckpointRadixDraft[port.name] = next;
        renderCheckpointDialogRows();
      });
      portHead.append(radixSelect);
      cell.append(portHead);
      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'text-input mono';
      input.spellcheck = false;
      input.autocomplete = 'off';
      input.placeholder = `留空不检查 · ${stimRadixLabel(currentRadix)}`;
      input.value = checkpoint.expect[port.name] ?? '';
      input.addEventListener('input', () => {
        const value = input.value.trim();
        if (value) checkpoint.expect[port.name] = value;
        else delete checkpoint.expect[port.name];
      });
      cell.append(input);
      portsBox.append(cell);
    }
    row.append(portsBox);
    list.append(row);
  });
}

function openStimCheckpointsDialog(): void {
  if (!stimModel || !stimPorts.length) return;
  if (!stimPorts.some(port => port.direction === 'output')) {
    showToast('当前顶层没有输出端口，无法设置输出检查点', 'info');
    return;
  }
  stimCheckpointDraft = (stimModel.checks ?? []).map(checkpoint => ({
    time: checkpoint.time,
    expect: { ...checkpoint.expect },
  }));
  stimCheckpointRadixDraft = { ...(stimModel.expectRadix ?? {}) };
  $('checkpoint-error').textContent = '';
  renderCheckpointDialogRows();
  $dialog('checkpoint-dialog').showModal();
}

function addCheckpointRow(): void {
  if (!stimModel) return;
  const stop = Number.isFinite(stimModel.stopTime) && stimModel.stopTime > 0 ? stimModel.stopTime : 100;
  let lastTime = -1;
  for (const checkpoint of stimCheckpointDraft) {
    if (Number.isFinite(checkpoint.time)) lastTime = Math.max(lastTime, checkpoint.time);
  }
  const nextTime = lastTime < 0
    ? Math.min(10, stop)
    : Math.min(stop, Math.round((lastTime + 10) * 1000) / 1000);
  stimCheckpointDraft.push({ time: Number.isFinite(nextTime) ? nextTime : 0, expect: {} });
  stimCheckpointDraft.sort((a, b) => (Number.isFinite(a.time) ? a.time : Infinity) - (Number.isFinite(b.time) ? b.time : Infinity));
  renderCheckpointDialogRows();
}

function saveStimCheckpointsDialog(event: Event): void {
  event.preventDefault();
  if (!stimModel) return;
  const checks: StimulusCheckpoint[] = stimCheckpointDraft.map(checkpoint => ({
    time: checkpoint.time,
    expect: { ...checkpoint.expect },
  }));
  const candidate: Stimulus = { ...stimModel, checks };
  const radixEntries = Object.entries(stimCheckpointRadixDraft);
  if (radixEntries.length) candidate.expectRadix = { ...stimCheckpointRadixDraft };
  else delete candidate.expectRadix;
  const errors = validateStimulus(candidate, stimPorts).filter(error => error.includes('检查点'));
  if (errors.length) {
    $('checkpoint-error').textContent = errors.join('；');
    return;
  }
  if (checks.length) stimModel.checks = checks;
  else delete stimModel.checks;
  if (radixEntries.length) stimModel.expectRadix = { ...stimCheckpointRadixDraft };
  else delete stimModel.expectRadix;
  $dialog('checkpoint-dialog').close();
  markStimChanged();
  updateStimControls();
  showToast(checks.length ? `已保存 ${checks.length} 个输出检查点` : '已清除全部输出检查点', 'success');
}

function renderAssertionDialogRows(): void {
  const list = $('assertion-list');
  list.replaceChildren();
  const ports = stimPorts.filter(port => port.direction === 'input' || port.direction === 'output');
  if (!stimAssertionDraft.length) {
    list.append(el('div', 'panel-hint', '尚未添加断言。点击下方「添加断言」指定时间、信号与比较条件。'));
    return;
  }
  stimAssertionDraft.forEach((assertion, index) => {
    const row = el('div', 'assertion-row');
    const head = el('div', 'checkpoint-head');
    head.append(el('span', 'checkpoint-index', `断言 ${index + 1}`));
    const timeLabel = el('label', 'checkpoint-time');
    timeLabel.append(el('span', '', '时间 (ns)'));
    const timeInput = document.createElement('input');
    timeInput.type = 'number';
    timeInput.className = 'text-input mono';
    timeInput.step = '0.001';
    timeInput.min = '0';
    timeInput.value = Number.isFinite(assertion.time) ? String(assertion.time) : '';
    timeInput.addEventListener('input', () => {
      const parsed = Number(timeInput.value);
      assertion.time = Number.isFinite(parsed) ? parsed : Number.NaN;
    });
    timeLabel.append(timeInput);
    head.append(timeLabel);
    const signalLabel = el('label', 'checkpoint-time');
    signalLabel.append(el('span', '', '信号'));
    const signalSelect = document.createElement('select');
    signalSelect.className = 'select';
    for (const port of ports) {
      const opt = document.createElement('option');
      opt.value = port.name;
      opt.textContent = port.width > 1 ? `${port.name} [${port.msb}:${port.lsb}]` : port.name;
      signalSelect.append(opt);
    }
    if (!ports.some(port => port.name === assertion.signal) && ports[0]) assertion.signal = ports[0].name;
    signalSelect.value = assertion.signal;
    signalSelect.onchange = () => { assertion.signal = signalSelect.value; };
    signalLabel.append(signalSelect);
    head.append(signalLabel);
    const opLabel = el('label', 'checkpoint-time');
    opLabel.append(el('span', '', '比较'));
    const opSelect = document.createElement('select');
    opSelect.className = 'select';
    for (const op of ['==', '!=']) {
      const opt = document.createElement('option');
      opt.value = op;
      opt.textContent = op === '==' ? '等于 (==)' : '不等于 (!=)';
      opSelect.append(opt);
    }
    opSelect.value = assertion.op === '!=' ? '!=' : '==';
    opSelect.onchange = () => { assertion.op = opSelect.value === '!=' ? '!=' : '=='; };
    opLabel.append(opSelect);
    head.append(opLabel);
    const remove = el('button', 'stim-remove', '×') as HTMLButtonElement;
    remove.type = 'button';
    remove.title = '删除该断言';
    remove.onclick = () => {
      stimAssertionDraft.splice(index, 1);
      renderAssertionDialogRows();
    };
    head.append(remove);
    row.append(head);
    const valueLabel = el('div', 'assertion-value');
    const valueHead = el('div', 'assertion-value-head');
    valueHead.append(el('span', '', '期望值（可含 x/z/? 通配）'));
    const currentRadix: RadixChoice = assertion.radix ?? 'auto';
    const radixSelect = createStimRadixSelect(['auto', 'bin', 'hex', 'oct', 'dec'], currentRadix, next => {
      const targetPort = ports.find(port => port.name === assertion.signal);
      const oldRadix: ExpectedRadix = assertion.radix
        ?? (stimModel && targetPort ? expectedRadixForStimulus(stimModel, assertion.signal, targetPort.width) : 'auto');
      if (next === 'auto') {
        delete assertion.radix;
      } else {
        if (targetPort && assertion.value.trim()) {
          try {
            const spec = parseExpectedSpec(assertion.value, targetPort.width, oldRadix);
            assertion.value = formatExpectedSpec(spec, targetPort.width, next);
          } catch { /* keep raw */ }
        }
        assertion.radix = next;
      }
      renderAssertionDialogRows();
    });
    valueHead.append(radixSelect);
    valueLabel.append(valueHead);
    const valueInput = document.createElement('input');
    valueInput.type = 'text';
    valueInput.className = 'text-input mono';
    valueInput.spellcheck = false;
    valueInput.autocomplete = 'off';
    valueInput.placeholder = stimRadixPlaceholder(currentRadix);
    valueInput.value = assertion.value;
    valueInput.addEventListener('input', () => { assertion.value = valueInput.value; });
    valueLabel.append(valueInput);
    row.append(valueLabel);
    const result = stimAssertionResults.get(stimAssertionKey(assertion.time, assertion.signal));
    if (result) {
      const line = el('div', `assertion-result ${result.ok ? 'ok' : 'fail'}`);
      const parts = [result.ok ? '上次运行结果：通过' : '上次运行结果：失败'];
      if (result.expected) parts.push(`期望 ${result.expected}`);
      if (result.actual) parts.push(`实际 ${result.actual}`);
      if (result.error) parts.push(result.error);
      line.textContent = parts.join(' · ');
      row.append(line);
    }
    list.append(row);
  });
}

function openStimAssertionsDialog(): void {
  if (!stimModel || !stimPorts.length) return;
  if (!stimPorts.some(port => port.direction === 'input' || port.direction === 'output')) {
    showToast('当前顶层没有可断言的输入/输出端口', 'info');
    return;
  }
  stimAssertionDraft = (stimModel.assertions ?? []).map(assertion => ({ ...assertion }));
  $('assertion-error').textContent = '';
  renderAssertionDialogRows();
  $dialog('assertion-dialog').showModal();
}

function addAssertionRow(): void {
  if (!stimModel) return;
  const stop = Number.isFinite(stimModel.stopTime) && stimModel.stopTime > 0 ? stimModel.stopTime : 100;
  let lastTime = -1;
  for (const assertion of stimAssertionDraft) {
    if (Number.isFinite(assertion.time)) lastTime = Math.max(lastTime, assertion.time);
  }
  const nextTime = lastTime < 0
    ? Math.min(10, stop)
    : Math.min(stop, roundTime(lastTime + 10));
  const firstPort = stimPorts.find(port => port.direction === 'output')
    ?? stimPorts.find(port => port.direction === 'input');
  stimAssertionDraft.push({
    time: Number.isFinite(nextTime) ? nextTime : 0,
    signal: firstPort?.name ?? '',
    op: '==',
    value: '',
  });
  stimAssertionDraft.sort((a, b) => (Number.isFinite(a.time) ? a.time : Infinity) - (Number.isFinite(b.time) ? b.time : Infinity));
  renderAssertionDialogRows();
}

function saveStimAssertionsDialog(event: Event): void {
  event.preventDefault();
  if (!stimModel) return;
  const assertions: StimulusAssertion[] = stimAssertionDraft.map(assertion => ({
    time: assertion.time,
    signal: assertion.signal,
    op: assertion.op,
    value: assertion.value.trim(),
    ...(assertion.radix ? { radix: assertion.radix } : {}),
  }));
  const candidate: Stimulus = { ...stimModel, assertions };
  const errors = validateStimulus(candidate, stimPorts).filter(error => error.includes('断言'));
  if (errors.length) {
    $('assertion-error').textContent = errors.join('；');
    return;
  }
  if (assertions.length) stimModel.assertions = assertions;
  else delete stimModel.assertions;
  $dialog('assertion-dialog').close();
  markStimChanged();
  updateStimControls();
  showToast(assertions.length ? `已保存 ${assertions.length} 个断言` : '已清除全部断言', 'success');
}

function bindStimulusPanel(): void {
  $select('stim-top').addEventListener('change', () => {
    if (stimBusy) return;
    if (stimSaveTimer) { clearTimeout(stimSaveTimer); stimSaveTimer = undefined; }
    stimTop = $select('stim-top').value;
    stimPorts = [];
    stimModel = null;
    stimSelected = null;
    stimLoadedTop = '';
    stimCheckResults.clear();
    stimAssertionResults.clear();
    stimCheckpointDraft = [];
    stimAssertionDraft = [];
    $input('stim-stop').value = '100';
    setStimulusStatus('');
    renderStimSignals();
    renderStimEditor();
    updateStimControls();
    if (activePanel === 'stimulus') void loadStimulusPorts();
  });
  $button('stim-refresh').onclick = () => { void loadStimulusPorts(); };
  $button('stim-params').onclick = openStimParamsDialog;
  $button('stim-checkpoints').onclick = openStimCheckpointsDialog;
  $button('stim-assertions').onclick = openStimAssertionsDialog;
  $button('stim-checks-overview').onclick = openChecksOverviewDialog;
  $button('stim-regression').onclick = () => { void runRegressionSuite(); };
  $button('regression-rerun-failed').onclick = () => {
    if (!regressionResult || regressionBusy) return;
    const failedFiles = [...new Set(regressionResult.items.filter(item => !item.ok).map(item => item.file))];
    if (!failedFiles.length) {
      showToast('当前没有失败激励可重跑', 'info');
      return;
    }
    void runRegressionSuite(failedFiles);
  };
  $button('stim-auto').onclick = () => {
    if (!project || !stimPorts.length || !stimTop) { showToast('请先读取端口', 'error'); return; }
    const previousExpect = stimModel?.expect ? { ...stimModel.expect } : {};
    const previousParams = stimModel?.params ? { ...stimModel.params } : {};
    const previousChecks = stimModel?.checks ? stimModel.checks.map(check => ({ time: check.time, expect: { ...check.expect } })) : [];
    const previousAssertions = stimModel?.assertions ? stimModel.assertions.map(assertion => ({ ...assertion })) : [];
    stimModel = defaultStimulus(stimTop, stimPorts);
    stimModel.expect = previousExpect;
    stimModel.params = previousParams;
    if (previousChecks.length) stimModel.checks = previousChecks;
    if (previousAssertions.length) stimModel.assertions = previousAssertions;
    stimCheckResults.clear();
    stimAssertionResults.clear();
    if (!stimSelected || !stimPorts.some(p => p.name === stimSelected && p.direction === 'input')) {
      stimSelected = stimPorts.find(p => p.direction === 'input' && stimModel!.signals[p.name]?.kind === 'clock')?.name
        ?? stimPorts.find(p => p.direction === 'input')?.name ?? stimSelected;
    }
    $input('stim-stop').value = String(stimModel.stopTime);
    renderStimSignals();
    renderStimEditor();
    markStimChanged();
    showToast('已按端口名生成默认激励', 'success');
  };
  $input('stim-stop').addEventListener('input', () => {
    if (!stimModel) return;
    const value = Number($input('stim-stop').value);
    if (!Number.isFinite(value)) { setStimEditorError('请输入有效的结束时间'); return; }
    stimModel.stopTime = value;
    markStimChanged();
  });
  $button('stim-preview').onclick = openTbPreviewDialog;
  $button('stim-export').onclick = openStimulusExportDialog;
  $button('stim-run').onclick = () => { void runStimulus(); };

  $('tb-preview-close').onclick = () => $dialog('tb-preview-dialog').close();
  $('tb-preview-close2').onclick = () => $dialog('tb-preview-dialog').close();
  $button('tb-preview-copy').onclick = () => {
    const textarea = $textarea('tb-preview-text');
    const text = textarea.value;
    const fallback = () => {
      textarea.focus();
      textarea.select();
      try {
        const ok = document.execCommand('copy');
        if (ok) showToast('已复制到剪贴板', 'success');
        else showToast('复制失败，请手动全选复制', 'error');
      } catch { showToast('复制失败，请手动全选复制', 'error'); }
    };
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(text).then(() => showToast('已复制到剪贴板', 'success')).catch(fallback);
    } else fallback();
  };
  $('export-tb-close').onclick = () => $dialog('export-tb-dialog').close();
  $('export-tb-cancel').onclick = () => $dialog('export-tb-dialog').close();
  $('export-tb-form').addEventListener('submit', event => { void submitStimulusExport(event); });

  $('assertion-close').onclick = () => $dialog('assertion-dialog').close();
  $('assertion-cancel').onclick = () => $dialog('assertion-dialog').close();
  $('assertion-add').onclick = addAssertionRow;
  $('assertion-form').addEventListener('submit', saveStimAssertionsDialog);
}

/* ------------------------------------------------------------------ */
/* Language services: project index, hover, definition, refs, rename   */
/* ------------------------------------------------------------------ */

const KIND_LABELS: Record<SymbolKind, string> = {
  module: '模块', port: '端口', wire: '线网 (wire)', reg: '寄存器 (reg)', integer: '整数',
  genvar: '生成变量 (genvar)', time: '时间变量', real: '实数', event: '事件',
  parameter: '参数', localparam: '局部参数', instance: '实例', function: '函数', task: '任务',
  macro: '预处理器宏', other: '符号',
};

function directionZh(direction: string | undefined): string {
  switch (direction) {
    case 'input': return '输入';
    case 'output': return '输出';
    case 'inout': return '双向';
    default: return '';
  }
}

function symbolHoverLabel(symbol: SymbolInfo): string {
  if (symbol.kind === 'port') {
    const parts = ['端口', directionZh(symbol.direction)];
    if (symbol.detail) parts.push(symbol.detail);
    if (symbol.rangeText) parts.push(symbol.rangeText);
    if (symbol.signed) parts.push('有符号');
    return parts.filter(Boolean).join(' · ');
  }
  const parts = [KIND_LABELS[symbol.kind] ?? symbol.kind];
  if (symbol.kind === 'instance' && symbol.detail) parts.push(`类型 ${symbol.detail}`);
  if (symbol.rangeText) parts.push(symbol.rangeText);
  if (symbol.signed) parts.push('有符号');
  return parts.join(' · ');
}

function completionKindForSymbol(symbol: SymbolInfo): monaco.languages.CompletionItemKind {
  switch (symbol.kind) {
    case 'module': return monaco.languages.CompletionItemKind.Module;
    case 'instance': return monaco.languages.CompletionItemKind.Variable;
    case 'function': case 'task': return monaco.languages.CompletionItemKind.Function;
    case 'parameter': case 'localparam': case 'macro': return monaco.languages.CompletionItemKind.Constant;
    default: return monaco.languages.CompletionItemKind.Variable;
  }
}

function documentSymbolKind(kind: SymbolKind): monaco.languages.SymbolKind {
  switch (kind) {
    case 'module': return monaco.languages.SymbolKind.Module;
    case 'function': case 'task': return monaco.languages.SymbolKind.Function;
    case 'parameter': case 'localparam': return monaco.languages.SymbolKind.Constant;
    case 'instance': return monaco.languages.SymbolKind.Object;
    case 'reg': case 'integer': return monaco.languages.SymbolKind.Variable;
    default: return monaco.languages.SymbolKind.Field;
  }
}

function relPathForModel(model: monaco.editor.ITextModel): string | undefined {
  for (const doc of docs.values()) if (doc.model === model) return doc.relPath;
  return undefined;
}

function fileSymbolsForCompletion(relPath: string, line: number): SymbolInfo[] {
  const modules = [...verilogIndex.modules.values()].filter(m => m.file === relPath);
  if (!modules.length) return [];
  let chosen = modules[0];
  for (const mod of modules) if (mod.line <= line) chosen = mod;
  const symbols: SymbolInfo[] = [];
  const seen = new Set<string>();
  for (const symbol of chosen.symbols.values()) {
    if (symbol.kind === 'module' || seen.has(symbol.name)) continue;
    seen.add(symbol.name);
    symbols.push(symbol);
  }
  return symbols;
}

function scheduleIndexRebuild(): void {
  if (indexTimer) clearTimeout(indexTimer);
  indexTimer = setTimeout(() => {
    indexTimer = undefined;
    void rebuildIndexAsync();
  }, 280);
}

function indexOptions(): BuildIndexOptions {
  return {
    defines: project?.config.defines ?? [],
    includeDirs: project?.config.includes ?? [],
  };
}

function applyProjectIndex(next: ProjectIndex): void {
  verilogIndex = next;
  if (sidebarMode === 'modules') renderModuleTree();
  inlayHintsChangeEmitter?.fire();
}

function disableIndexWorker(): void {
  indexWorkerDisabled = true;
  if (indexWorker) {
    try { indexWorker.terminate(); } catch { /* ignore */ }
    indexWorker = null;
  }
  for (const [requestId, pending] of pendingIndexRequests) {
    pendingIndexRequests.delete(requestId);
    pending.resolve(pending.fallback());
  }
}

function ensureIndexWorker(): Worker | null {
  if (indexWorkerDisabled) return null;
  if (indexWorker) return indexWorker;
  if (typeof Worker === 'undefined') {
    indexWorkerDisabled = true;
    return null;
  }
  try {
    const worker = new Worker('./index-worker.js');
    worker.onmessage = (event: MessageEvent<IndexWorkerResponse>) => {
      const response = event.data;
      if (!response || response.version !== INDEX_WORKER_PROTOCOL_VERSION || typeof response.requestId !== 'number') {
        // Invalid or incompatible response: disable the worker and fall back synchronously.
        disableIndexWorker();
        return;
      }
      const pending = pendingIndexRequests.get(response.requestId);
      if (!pending) return;
      pendingIndexRequests.delete(response.requestId);
      if (response.type === 'result' && response.index) {
        try {
          pending.resolve(deserializeProjectIndex(response.index));
          return;
        } catch {
          pending.resolve(pending.fallback());
          return;
        }
      }
      pending.resolve(pending.fallback());
    };
    worker.onerror = () => { disableIndexWorker(); };
    worker.onmessageerror = () => { disableIndexWorker(); };
    indexWorker = worker;
    return worker;
  } catch {
    indexWorkerDisabled = true;
    return null;
  }
}

function buildIndexOffThread(files: { path: string; text: string }[], options: BuildIndexOptions): Promise<ProjectIndex> {
  const fallback = () => buildProjectIndex(files, options);
  const worker = ensureIndexWorker();
  if (!worker) return Promise.resolve(fallback());
  const requestId = ++indexWorkerRequestSeq;
  return new Promise(resolve => {
    pendingIndexRequests.set(requestId, { resolve, fallback });
    const request: IndexWorkerRequest = {
      type: 'build', version: INDEX_WORKER_PROTOCOL_VERSION, requestId, files, options,
    };
    try {
      worker.postMessage(request);
    } catch {
      pendingIndexRequests.delete(requestId);
      resolve(fallback());
    }
  });
}

/** Synchronous fallback used by language providers that need the latest index immediately. */
function rebuildIndexNow(): void {
  for (const doc of docs.values()) indexTexts.set(doc.relPath, doc.model.getValue());
  const seq = ++indexBuildSeq;
  if (!indexTexts.size) {
    if (seq === indexBuildSeq) applyProjectIndex(buildProjectIndex([]));
    return;
  }
  applyProjectIndex(buildProjectIndex([...indexTexts].map(([path, text]) => ({ path, text })), indexOptions()));
}

async function rebuildIndexAsync(): Promise<void> {
  for (const doc of docs.values()) indexTexts.set(doc.relPath, doc.model.getValue());
  const seq = ++indexBuildSeq;
  if (!indexTexts.size) {
    if (seq === indexBuildSeq) applyProjectIndex(buildProjectIndex([]));
    return;
  }
  const files = [...indexTexts].map(([path, text]) => ({ path, text }));
  const options = indexOptions();
  try {
    const index = await buildIndexOffThread(files, options);
    if (seq !== indexBuildSeq) return;
    applyProjectIndex(index);
  } catch {
    if (seq !== indexBuildSeq) return;
    applyProjectIndex(buildProjectIndex(files, options));
  }
}

async function refreshProjectIndex(): Promise<void> {
  if (!project) {
    indexBuildSeq += 1;
    applyProjectIndex(buildProjectIndex([]));
    return;
  }
  const projectRef = project;
  const seq = ++indexBuildSeq;
  const entries = await Promise.all(projectRef.verilogFiles.map(async rel => {
    const openDoc = docs.get(rel);
    if (openDoc) return { path: rel, text: openDoc.model.getValue() };
    try {
      const text = await api.readFile(rel);
      return { path: rel, text };
    } catch {
      return null;
    }
  }));
  if (seq !== indexBuildSeq || project !== projectRef) return;
  const map = new Map<string, string>();
  for (const entry of entries) if (entry) map.set(entry.path, entry.text);
  for (const doc of docs.values()) map.set(doc.relPath, doc.model.getValue());
  indexTexts = map;
  const files = [...map].map(([path, text]) => ({ path, text }));
  const options: BuildIndexOptions = { defines: project.config.defines, includeDirs: project.config.includes };
  try {
    const index = await buildIndexOffThread(files, options);
    if (seq !== indexBuildSeq || project !== projectRef) return;
    applyProjectIndex(index);
  } catch {
    if (seq !== indexBuildSeq || project !== projectRef) return;
    applyProjectIndex(buildProjectIndex(files, options));
  }
}

async function ensureDocLoaded(relPath: string): Promise<boolean> {
  if (docs.has(relPath)) return true;
  if (!project || !project.verilogFiles.includes(relPath)) return false;
  let text: string;
  try { text = await api.readFile(relPath); } catch { return false; }
  if (docs.has(relPath)) return true;
  createTrackedDoc(relPath, text);
  renderTabs();
  applyDiagnostics();
  return true;
}

function locationUri(file: string): monaco.Uri {
  return monaco.Uri.from({ scheme: 'ivstudio', path: '/' + file });
}

function registerLanguageProviders(): void {
  monaco.languages.registerHoverProvider('verilog2005', {
    provideHover(model, position) {
      const rel = relPathForModel(model);
      if (!rel) return null;
      const occ = findOccurrenceAt(verilogIndex, rel, position.lineNumber, position.column);
      if (!occ) return null;
      const range = new monaco.Range(occ.line, occ.column, occ.line, occ.endColumn);
      const lines: string[] = [];
      if (occ.role === 'include') {
        const target = occ.targetKey?.startsWith('file:') ? occ.targetKey.slice(5) : undefined;
        lines.push(`**包含文件** \`${occ.name}\``);
        lines.push('');
        lines.push(target ? `项目内文件：${target}` : '未在项目文件中找到该 include 目标');
      } else if (occ.role === 'moduleRef' || occ.role === 'moduleDecl') {
        const moduleName = occ.moduleType ?? occ.name;
        const mod = verilogIndex.modules.get(moduleName);
        if (!mod) {
          lines.push(`**模块** \`${moduleName}\`（项目内未找到定义）`);
        } else {
          lines.push(`**module** \`${mod.name}\``);
          lines.push('');
          lines.push(`定义：${mod.file}:${mod.line}`);
          const ports = modulePortsInOrder(verilogIndex, mod.name);
          if (ports.length) {
            lines.push('');
            lines.push('端口：');
            for (const port of ports) {
              lines.push(`- \`${port.name}\`：${symbolHoverLabel(port)}`);
            }
          } else {
            lines.push('');
            lines.push('（没有端口或尚未解析到端口）');
          }
        }
      } else if (occ.targetKey) {
        const symbol = verilogIndex.symbols.get(occ.targetKey);
        if (!symbol) return null;
        if (symbol.kind === 'macro') {
          lines.push(`**预处理器宏** \`${symbol.name}\``);
          lines.push('');
          if (symbol.macroParams !== undefined) lines.push(`参数：\`(${symbol.macroParams})\``);
          lines.push('替换为：');
          lines.push('```verilog');
          lines.push(symbol.macroBody || '（空）');
          lines.push('```');
          lines.push(`定义：${symbol.file}:${symbol.line}`);
        } else {
          lines.push(`**${KIND_LABELS[symbol.kind] ?? symbol.kind}** \`${symbol.name}\``);
          lines.push('');
          const details: string[] = [];
          if (symbol.kind === 'port' || symbol.direction) {
            details.push(`方向：${directionZh(symbol.direction) || '—'}`);
            if (symbol.detail) details.push(`类型：${symbol.detail}`);
          } else if (symbol.detail) {
            details.push(`说明：${symbol.detail}`);
          }
          if (symbol.rangeText) details.push(`范围：\`${symbol.rangeText}\``);
          if (symbol.signed !== undefined) details.push(symbol.signed ? '有符号' : '无符号');
          if (symbol.kind !== 'module') details.push(`所属模块：\`${symbol.moduleName}\``);
          if (details.length) { lines.push(details.join(' · ')); lines.push(''); }
          lines.push(`定义：${symbol.file}:${symbol.line}`);
        }
      } else {
        lines.push(`未在项目索引中找到 \`${occ.name}\` 的声明`);
      }
      return { contents: [{ value: lines.join('\n') }], range };
    },
  });

  monaco.languages.registerDefinitionProvider('verilog2005', {
    async provideDefinition(model, position) {
      const rel = relPathForModel(model);
      if (!rel) return null;
      const occ = findOccurrenceAt(verilogIndex, rel, position.lineNumber, position.column);
      if (occ?.role === 'include') {
        const file = occ.targetKey?.startsWith('file:') ? occ.targetKey.slice(5) : undefined;
        if (!file || !project?.verilogFiles.includes(file)) return null;
        await openFile(file, { line: 1, column: 1 });
        return { uri: locationUri(file), range: new monaco.Range(1, 1, 1, 1) };
      }
      if (!occ?.targetKey) return null;
      const def = definitionForTarget(verilogIndex, occ.targetKey);
      if (!def) return null;
      if (!project?.verilogFiles.includes(def.file)) return null;
      await openFile(def.file, { line: def.line, column: def.column });
      return {
        uri: locationUri(def.file),
        range: new monaco.Range(def.line, def.column, def.line, def.endColumn),
      };
    },
  });

  monaco.languages.registerReferenceProvider('verilog2005', {
    async provideReferences(model, position, context) {
      rebuildIndexNow();
      const rel = relPathForModel(model);
      if (!rel) return [];
      const occ = findOccurrenceAt(verilogIndex, rel, position.lineNumber, position.column);
      if (!occ?.targetKey) return [];
      let list = occurrencesForTarget(verilogIndex, occ.targetKey);
      if (!context.includeDeclaration) list = list.filter(item => item.role !== 'decl' && item.role !== 'moduleDecl');
      const files = [...new Set(list.map(item => item.file))];
      await Promise.all(files.map(ensureDocLoaded));
      return list
        .filter(item => docs.has(item.file))
        .sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.column - b.column)
        .map(item => ({
          uri: locationUri(item.file),
          range: new monaco.Range(item.line, item.column, item.line, item.endColumn),
        }));
    },
  });

  monaco.languages.registerRenameProvider('verilog2005', {
    resolveRenameLocation(model: monaco.editor.ITextModel, position: monaco.Position) {
      rebuildIndexNow();
      const rel = relPathForModel(model);
      if (!rel) return null;
      const occ = findOccurrenceAt(verilogIndex, rel, position.lineNumber, position.column);
      if (!occ?.targetKey || occ.role === 'include') return null;
      return { range: new monaco.Range(occ.line, occ.column, occ.line, occ.endColumn), text: occ.name };
    },
    async provideRenameEdits(model, position, newName) {
      rebuildIndexNow();
      if (!isValidIdentifier(newName)) throw new Error(`“${newName}”不是有效的 Verilog 标识符`);
      const rel = relPathForModel(model);
      if (!rel) return null;
      const occ = findOccurrenceAt(verilogIndex, rel, position.lineNumber, position.column);
      if (!occ?.targetKey || occ.role === 'include') return null;
      const targetKey = occ.targetKey;
      const oldSymbol = verilogIndex.symbols.get(targetKey);
      if (oldSymbol && oldSymbol.name === newName) return { edits: [] };
      if (targetKey.startsWith('mod:') && verilogIndex.modules.has(newName)) {
        throw new Error(`模块名“${newName}”已存在`);
      }
      if (targetKey.startsWith('macro:')) {
        const newKey = `macro:${newName}`;
        if (newKey !== targetKey && verilogIndex.symbols.has(newKey)) {
          throw new Error(`宏“${newName}”已存在`);
        }
      } else if (oldSymbol && oldSymbol.kind !== 'module') {
        const targetModule = verilogIndex.modules.get(oldSymbol.moduleName);
        if (targetModule && targetModule.symbols.has(`sym:${oldSymbol.moduleName}#${newName}`)) {
          throw new Error(`模块“${oldSymbol.moduleName}”中已存在符号“${newName}”`);
        }
      }
      const refs = occurrencesForTarget(verilogIndex, targetKey);
      if (!refs.length) return null;
      const files = [...new Set(refs.map(item => item.file))];
      for (const file of files) await ensureDocLoaded(file);
      const edits: { resource: monaco.Uri; versionId: number; textEdit: { range: monaco.Range; text: string } }[] = [];
      for (const item of refs) {
        const doc = docs.get(item.file);
        if (!doc) continue;
        // Guard against stale positions if the model changed since indexing.
        const lineText = doc.model.getLineContent(Math.min(item.line, doc.model.getLineCount()));
        const slice = lineText.slice(item.column - 1, item.endColumn - 1);
        if (slice !== item.name) throw new Error(`源码已变化，请保存或稍后重试重命名（${item.file}:${item.line}）`);
        edits.push({
          resource: locationUri(item.file),
          versionId: doc.model.getVersionId(),
          textEdit: { range: new monaco.Range(item.line, item.column, item.line, item.endColumn), text: newName },
        });
      }
      return { edits } as monaco.languages.WorkspaceEdit;
    },
  });

  monaco.languages.registerDocumentSymbolProvider('verilog2005', {
    provideDocumentSymbols(model) {
      const rel = relPathForModel(model);
      if (!rel) return [];
      const modules = [...verilogIndex.modules.values()].filter(m => m.file === rel);
      const result: monaco.languages.DocumentSymbol[] = [];
      for (const mod of modules) {
        const children: monaco.languages.DocumentSymbol[] = [];
        let maxLine = mod.line;
        for (const symbol of mod.symbols.values()) {
          maxLine = Math.max(maxLine, symbol.line);
          const detailParts = [symbolHoverLabel(symbol)];
          if (symbol.detail && symbol.kind !== 'instance') detailParts.push(symbol.detail);
          children.push({
            name: symbol.name,
            detail: symbolHoverLabel(symbol),
            kind: documentSymbolKind(symbol.kind),
            tags: [],
            range: new monaco.Range(symbol.line, 1, symbol.line, Math.max(symbol.endColumn, 2)),
            selectionRange: new monaco.Range(symbol.line, symbol.column, symbol.line, symbol.endColumn),
            children: [],
          });
        }
        children.sort((a, b) => a.selectionRange.startLineNumber - b.selectionRange.startLineNumber
          || a.selectionRange.startColumn - b.selectionRange.startColumn);
        result.push({
          name: mod.name,
          detail: 'module',
          kind: monaco.languages.SymbolKind.Module,
          tags: [],
          range: new monaco.Range(mod.line, 1, Math.max(maxLine, mod.line), 1),
          selectionRange: new monaco.Range(mod.line, mod.column, mod.line, mod.endColumn),
          children,
        });
      }
      return result;
    },
  });

  inlayHintsChangeEmitter = new monaco.Emitter<void>();
  monaco.languages.registerInlayHintsProvider('verilog2005', {
    onDidChangeInlayHints: inlayHintsChangeEmitter.event,
    provideInlayHints(model, range) {
      if (!inlayHintsEnabled) return { hints: [], dispose() { /* noop */ } };
      const rel = relPathForModel(model);
      if (!rel) return { hints: [], dispose() { /* noop */ } };
      const specs = inlayHintsForFile(verilogIndex, rel, {
        startLineNumber: range.startLineNumber,
        endLineNumber: range.endLineNumber,
      });
      const kindFor = (kind: 'port' | 'parameter'): monaco.languages.InlayHintKind =>
        kind === 'parameter' ? monaco.languages.InlayHintKind.Parameter : monaco.languages.InlayHintKind.Type;
      return {
        hints: specs.map(spec => ({
          position: { lineNumber: spec.line, column: spec.column },
          label: spec.label,
          kind: kindFor(spec.kind),
          tooltip: spec.tooltip,
          paddingLeft: spec.paddingLeft,
          paddingRight: spec.paddingRight,
        })),
        dispose() { /* noop */ },
      };
    },
  });

  monaco.editor.registerCommand('ivstudio.quickfix.createFile', (_accessor, plan: CreateFileQuickFix) => {
    void applyCreateFileQuickFix(plan);
  });
  monaco.languages.registerCodeActionProvider('verilog2005', {
    provideCodeActions(model, range) {
      const rel = relPathForModel(model);
      if (!rel || !project) return { actions: [], dispose() { /* noop */ } };
      rebuildIndexNow();
      const existingFiles = new Set<string>([
        ...project.verilogFiles,
        ...docs.keys(),
        ...indexTexts.keys(),
      ]);
      const plans = planQuickFixes({
        index: verilogIndex,
        file: rel,
        source: model.getValue(),
        existingFiles,
        range: {
          startLineNumber: range.startLineNumber,
          startColumn: range.startColumn,
          endLineNumber: range.endLineNumber,
          endColumn: range.endColumn,
        },
      });
      const actions: monaco.languages.CodeAction[] = plans.map(plan => {
        if (plan.kind === 'declare-wire') {
          const edit: monaco.languages.WorkspaceEdit = {
            edits: [{
              resource: model.uri,
              versionId: model.getVersionId(),
              textEdit: {
                range: new monaco.Range(plan.insertLine, plan.insertColumn, plan.insertLine, plan.insertColumn),
                text: plan.text,
              },
            }],
          };
          return {
            title: plan.title,
            kind: 'quickfix',
            isPreferred: true,
            edit,
          };
        }
        return {
          title: plan.title,
          kind: 'quickfix',
          command: {
            id: 'ivstudio.quickfix.createFile',
            title: plan.title,
            arguments: [plan],
          },
        };
      });
      return { actions, dispose() { /* noop */ } };
    },
  }, { providedCodeActionKinds: ['quickfix'] });
}



async function init(): Promise<void> {
  window.addEventListener('beforeunload', () => { flushAutosaveTimers(); });
  window.addEventListener('pagehide', () => { flushAutosaveTimers(); });
  setupMonaco();
  waveView = new WaveformView($('wave-view'), {
    onRequestAddSignal: openWaveAddDialog,
    onExportPng: () => { void exportWaveformPng(); },
    onExportCsv: () => { void exportWaveformCsv(); },
    onOpenWaveformFile: () => { void pickWaveformFile(); },
    onCompareReference: () => {
      if (referenceVcd) showReferenceComparison();
      else void pickReferenceVcd();
    },
    onPreviousMismatch: () => jumpReferenceMismatch(-1),
    onNextMismatch: () => jumpReferenceMismatch(1),
    onReferenceVcdFile: file => { void loadReferenceVcdFile(file); },
    onManageSignalGroups: openWaveGroupsDialog,
    onRevealSignal: path => revealWaveSignal(path),
    notify: (message, kind) => showToast(message, kind ?? 'success'),
    onDropSignal: (name, added) => {
      if (!added) showToast(`无法添加波形信号：${name}（当前没有波形数据）`, 'error');
      else setActivePanel('wave');
    },
  });
  netlistController = new NetlistController({
    openSource: (file, line) => {
      const rel = normalizeSynthSource(file);
      if (!rel) { showToast(`源码不在项目内：${file}`, 'error'); return; }
      setView('code');
      void openFile(rel, { line });
    },
    showNetlist: () => { setView('netlist'); },
    notify: (message, kind) => showToast(message, kind),
    setStatus: () => { /* netlist toolbar shows its own status */ },
    log: (text, kind) => appendConsole(text, kind === 'stderr' ? 'stderr' : 'sys'),
    saveTiming: async (timing: TimingSettings) => {
      if (!project) throw new Error('尚未打开项目');
      const updated = await api.saveConfig({ ...project.config, timing });
      project = updated;
      projectModules = [...updated.modules];
    },
    savePalette: async palette => {
      if (!project) throw new Error('尚未打开项目');
      const updated = await api.saveConfig({ ...project.config, netlistPalette: palette });
      project = updated;
      projectModules = [...updated.modules];
    },
    loadStimulus: async top => {
      const text = await api.readFileOptional(`stimulus/${top}.ivstim`);
      if (text === null) return null;
      return JSON.parse(text);
    },
    openTextFile: req => api.openTextFile(req),
    saveFile: req => api.saveFile(req),
  });
  bindEditor();
  registerLanguageProviders();
  bindSynthDialog();
  bindStimulusPanel();
  resetStimulusState();
  bindToolbar();
  bindDialogs();
  bindCommandPalette();
  bindChecksOverviewDialog();
  bindModuleDocsDialog();
  bindModuleInstanceDialog();
  bindSidebarTree();
  bindKeyboard();
  bindResizers();
  updateSimStatus();
  updateControls();
  api.onSimEvent(handleSimEvent);
  try {
    appInfo = await api.appInfo();
  } catch (error) {
    showToast(`初始化失败：${errorText(error)}`, 'error');
  }
  renderToolchainInfo();
  try {
    const last = await api.lastProject();
    if (last) applyProject(last);
  } catch {
    // Ignore missing/unreadable last project.
  }
  await refreshRecentProjects();
}

void init();
