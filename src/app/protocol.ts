/*
 * Shared types between the Electron main process, preload bridge and renderer.
 * Keep this file free of Node/DOM specific imports.
 */
import type { StimulusChecksResult } from './checks-overview';
import type { WaveformFormat } from './waveform-format';

export type Standard = '2001' | '2005';

export interface TimingSettings {
  /** Quick-simulation clock period in nanoseconds (minimum 0.05 ns). */
  clockPeriodNs: number;
  /** Quick-simulation end time in nanoseconds. */
  endNs: number;
  /** Optional per-cell-type delay overrides in nanoseconds (50 ps step). */
  delaysNs: Record<string, number>;
}

export interface LintSettings {
  mode: 'full' | 'quick';
  preset: 'default' | 'strict' | 'all';
  /** Extra slang arguments (validated by lint-config.ts). */
  extra: string;
}

export interface StyleLintSettings {
  /** Run Verible style lint together with the normal check. */
  enabled: boolean;
  /** Built-in Verible ruleset when no rules file is configured. */
  preset: 'default' | 'all' | 'none';
  /** Optional project-relative Verible rules configuration file. */
  rulesFile: string;
  /** Extra Verible lint arguments (validated against a safe whitelist). */
  args: string;
}

export interface FormatterSettings {
  /** Extra Verible formatter arguments (validated against a safe whitelist). */
  args: string;
}

export interface SynthesisSettings {
  /** Built-in template id, see SYNTH_TEMPLATES in synthesis.ts. */
  template: string;
  /** Empty means: generate the script from template + current project files. */
  script: string;
  /** Empty means: choose a default non-testbench module. */
  top: string;
}

export interface WatchpointInput {
  /** Full hierarchical signal name, e.g. tb.dut.count. */
  name: string;
  /** Optional condition expression; stop only when true. */
  condition?: string;
}

export interface DebugSettings {
  breakpoints: BreakpointInput[];
  /** Signal observation list (value viewer). */
  watches: string[];
  /** Functional data breakpoints (pause when signal changes). */
  watchpoints?: WatchpointInput[];
}

/** Configurable netlist schematic / QIS palette. All colors are #rrggbb. */
export interface NetlistPalette {
  logic0: string;
  logic1: string;
  logicX: string;
  logicZ: string;
  cellStroke: string;
  cellFill: string;
  inputStroke: string;
  inputFill: string;
  outputStroke: string;
  outputFill: string;
  inoutStroke: string;
  inoutFill: string;
  busOutline: string;
  background: string;
  critical: string;
  waveBackground: string;
}

export interface ProjectConfig {
  name: string;
  standard: Standard;
  /** Top-level module used for simulation (normally the testbench top). */
  top: string;
  /** Optional explicit compile file order; empty means all discovered .v files sorted. */
  files: string[];
  includes: string[];
  defines: string[];
  /** Extra arguments passed to vvp after the compiled file (e.g. +HEX=1). */
  plusargs: string[];
  /** Automatically dump a VCD waveform into the session work directory. */
  autoVcd: boolean;
  /** $dumpvars level: 0 = whole hierarchy. */
  vcdDepth: number;
  synthesis: SynthesisSettings;
  lint: LintSettings;
  styleLint: StyleLintSettings;
  formatter: FormatterSettings;
  timing: TimingSettings;
  debug: DebugSettings;
  /** Netlist schematic and QIS waveform color palette. */
  netlistPalette: NetlistPalette;
  /** Absolute path of the last selected reference/golden VCD, or empty. */
  referenceVcd: string;
}

export interface FileNode {
  name: string;
  relPath: string;
  type: 'dir' | 'file';
  children?: FileNode[];
}

export interface ProjectData {
  root: string;
  name: string;
  config: ProjectConfig;
  files: FileNode[];
  /** All discovered Verilog source files, sorted relative paths. */
  verilogFiles: string[];
  /** Module names found in the project (simple regex scan). */
  modules: string[];
  hasProjectFile: boolean;
}

export interface BufferInput {
  path: string;
  text: string;
}

export interface BreakpointInput {
  file: string;
  line: number;
  /** Optional condition expression evaluated when the line is hit. */
  condition?: string;
  /** Optional log template; when set the breakpoint logs and continues instead of stopping. */
  logMessage?: string;
}

export interface Diagnostic {
  /** Project-relative path with '/', or absolute/external path, or empty for global diagnostics. */
  file: string;
  line: number;
  column?: number;
  severity: 'error' | 'warning' | 'info';
  message: string;
  /** Which tool produced this diagnostic (shown in the problems panel). */
  source?: 'iverilog' | 'yosys' | 'slang' | 'verible';
}

export interface CompileResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  log: string;
}

export interface WaveformConvertersInfo {
  /** fst2vcd executable (or empty when missing). */
  fst: string;
  /** lxt2vcd executable for .lxt input. */
  lxt: string;
  /** lxt2vcd executable for .lxt2 input. */
  lxt2: string;
  /** vzt2vcd executable for .vzt input. */
  vzt: string;
}

export interface ToolchainInfo {
  iverilog: string;
  vvp: string;
  yosys: string;
  slang: string;
  waveformConverters: WaveformConvertersInfo;
  /** Optional Verible formatter executable path. */
  veribleFormat?: string;
  /** Optional Verible style linter executable path. */
  veribleLint?: string;
  patched: boolean;
  source: 'bundled' | 'system' | 'missing';
  prefix?: string;
}

export interface AppInfo {
  version: string;
  platform: string;
  toolchain: ToolchainInfo;
}

export interface DebugTreeRow {
  kind: string;
  name: string;
}

export interface DebugVarRow {
  name: string;
  kind: string;
  width: number;
  msb: number;
  lsb: number;
  signed: boolean;
}

export interface DebugPortRow {
  scope: string;
  name: string;
  direction: string;
  width: number;
}

export interface SimTree {
  scopes: DebugTreeRow[];
  vars: DebugVarRow[];
  ports: DebugPortRow[];
}

export interface PortInfo {
  name: string;
  direction: 'input' | 'output' | 'inout';
  width: number;
  msb: number;
  lsb: number;
}

export interface StartSimRequest {
  buffers: BufferInput[];
  breakpoints: BreakpointInput[];
  /** Functional watchpoints registered before the simulation starts. */
  watchpoints?: WatchpointInput[];
  /** Extra generated sources (e.g. the auto-generated testbench) written into the overlay. */
  extraSources?: { path: string; text: string }[];
  /** Compile/simulate this top instead of project.config.top. */
  topOverride?: string;
}

export interface StartSimResult {
  ok: boolean;
  error?: string;
  diagnostics?: Diagnostic[];
  log?: string;
  note?: string;
}

export interface StopInfo {
  reason: string;
  /** Project-relative file path, or null if unknown/generated. */
  file: string | null;
  line: number;
  /** Simulation time in vvp ticks (precision units). */
  time: number;
  /** Optional detail: watchpoint signal name / clock signal name. */
  detail?: string;
}

export interface CallStackFrame {
  scope: string;
  /** Project-relative source file, or null if unknown/generated. */
  file: string | null;
  line: number;
}

export type SimState = 'idle' | 'compiling' | 'starting' | 'running' | 'stopped' | 'exited' | 'error';

export type SimEvent =
  | { type: 'state'; state: SimState; message?: string }
  | { type: 'output'; stream: 'stdout' | 'stderr'; text: string }
  | { type: 'stop'; stop: StopInfo }
  | { type: 'exit'; code: number | null; time?: number; error?: string };

export interface VcdChunk {
  text: string;
  offset: number;
  eof: boolean;
}

export interface SynthRequest {
  buffers: BufferInput[];
  template: string;
  script: string;
  top: string;
}

export interface SynthCellType {
  type: string;
  count: number;
}

export interface SynthStats {
  top: string;
  /** Number of module definitions in the netlist JSON. */
  modules: number;
  /** Primitive cells after recursively expanding module instances. */
  cells: number;
  /** Sum of net bits in the top module definition. */
  wireBits: number;
  ffCount: number;
  lutCount: number;
  memoryBits: number;
  cellTypes: SynthCellType[];
}

export interface SynthResult {
  ok: boolean;
  log: string;
  diagnostics: Diagnostic[];
  netlistJson?: string;
  /** Optional pre-memory-mapping netlist used to recover memory metadata for QIS. */
  sourceJson?: string;
  top?: string;
  stats?: SynthStats;
  error?: string;
}

export interface LintResult {
  ok: boolean;
  diagnostics: Diagnostic[];
  log: string;
  error?: string;
}

export interface WaveformFile {
  path: string;
  name: string;
  /** Converted/normalized VCD text (FST/LXT/LXT2/VZT files are converted in the main process). */
  text: string;
  /** Original file format. */
  format: WaveformFormat;
}

export type ReferenceVcdFile = WaveformFile;

export interface VeribleFormatRequest {
  text: string;
  /** Optional project-relative file path used for diagnostics/stdin name. */
  file?: string;
  /** Optional 1-based inclusive line range for partial formatting. */
  lineRange?: { start: number; end: number };
  /** Optional extra formatter arguments (validated in the main process). */
  args?: string;
}

export interface VeribleFormatResult {
  ok: boolean;
  text?: string;
  diagnostics?: Diagnostic[];
  error?: string;
  log?: string;
}

export interface OpenTextFileRequest {
  title?: string;
  filters?: { name: string; extensions: string[] }[];
}

export interface TextFile {
  path: string;
  name: string;
  text: string;
}

export interface SaveFileRequest {
  title?: string;
  defaultPath?: string;
  filters?: { name: string; extensions: string[] }[];
  /** Binary payload (e.g. PNG image data without the data: prefix). */
  dataBase64?: string;
  /** Plain text payload. */
  text?: string;
}

export interface RegressionItem {
  file: string;
  top: string;
  ok: boolean;
  status: 'passed' | 'failed';
  summary: string;
  output?: string;
  /** Wall-clock run duration of this stimulus in milliseconds. */
  durationMs: number;
}

export interface RegressionResult {
  ok: boolean;
  items: RegressionItem[];
  passed: number;
  failed: number;
  /** Wall-clock duration of the whole regression run in milliseconds. */
  totalDurationMs: number;
  error?: string;
}

export interface SignalResult {
  ok: boolean;
  error?: string;
}

export interface CreateProjectRequest {
  directory: string;
  name?: string;
  template?: string;
  top?: string;
  force?: boolean;
}

export interface CreateProjectResponse {
  ok: boolean;
  project?: ProjectData;
  /** True when the target directory is non-empty and needs explicit confirmation. */
  needsConfirm?: boolean;
  error?: string;
  existing?: string[];
}

/** API exposed on window.ivstudio by the preload script. */
export interface IpcApi {
  appInfo(): Promise<AppInfo>;
  recentProjects(): Promise<string[]>;
  openProjectDialog(): Promise<ProjectData | null>;
  openProject(path: string): Promise<ProjectData>;
  lastProject(): Promise<ProjectData | null>;
  refreshProject(): Promise<ProjectData>;
  selectProjectDirectory(): Promise<string | null>;
  createProject(req: CreateProjectRequest): Promise<CreateProjectResponse>;
  readFile(relPath: string): Promise<string>;
  readFileOptional(relPath: string): Promise<string | null>;
  writeFile(relPath: string, text: string): Promise<void>;
  saveConfig(config: ProjectConfig): Promise<ProjectData>;
  createFile(relPath: string, text?: string): Promise<ProjectData>;
  renamePath(oldRelPath: string, newRelPath: string): Promise<ProjectData>;
  movePath(relPath: string, targetDir: string): Promise<ProjectData>;
  deletePath(relPath: string): Promise<ProjectData>;
  check(buffers: BufferInput[]): Promise<CompileResult>;
  startSim(req: StartSimRequest): Promise<StartSimResult>;
  stopSim(): Promise<void>;
  pauseSim(): Promise<void>;
  continueSim(): Promise<void>;
  stepSim(mode?: 'over' | 'into' | 'out'): Promise<void>;
  stepCycle(signal: string, edge?: 'posedge' | 'negedge' | 'any', count?: number): Promise<void>;
  getCallStack(): Promise<CallStackFrame[]>;
  setBreakpoints(breakpoints: BreakpointInput[]): Promise<void>;
  setWatchpoints(watchpoints: WatchpointInput[]): Promise<void>;
  getTree(): Promise<SimTree | null>;
  getValues(names: string[]): Promise<Record<string, string | null>>;
  setSignal(mode: 'force' | 'deposit', name: string, bits: string): Promise<SignalResult>;
  releaseSignal(name: string): Promise<SignalResult>;
  readVcd(offset: number): Promise<VcdChunk>;
  inputSim(text: string): Promise<void>;
  runSynth(req: SynthRequest): Promise<SynthResult>;
  runLint(buffers: BufferInput[]): Promise<LintResult>;
  runVeribleLint(buffers: BufferInput[]): Promise<LintResult>;
  formatVerible(req: VeribleFormatRequest): Promise<VeribleFormatResult>;
  extractPorts(req: {
    buffers: BufferInput[];
    top: string;
    params?: Record<string, string>;
    parameterOverrides?: Record<string, string>;
  }): Promise<PortInfo[]>;
  runStimulusRegression(files?: string[]): Promise<RegressionResult>;
  listStimulusChecks(): Promise<StimulusChecksResult>;
  saveFile(req: SaveFileRequest): Promise<string | null>;
  openTextFile(req?: OpenTextFileRequest): Promise<TextFile | null>;
  /** Pick and read an external VCD/FST/LXT/LXT2/VZT waveform into the main viewer. */
  openWaveformFile(): Promise<WaveformFile | null>;
  openReferenceVcd(): Promise<ReferenceVcdFile | null>;
  readReferenceVcd(filePath: string): Promise<ReferenceVcdFile>;
  onSimEvent(callback: (event: SimEvent) => void): () => void;
}

declare global {
  interface Window {
    ivstudio: IpcApi;
  }
}
