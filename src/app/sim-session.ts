/*
 * One simulation/debug session in the main process.
 * Compiles with Icarus Verilog, launches the patched vvp with its debug
 * server, maps files/breakpoints and exposes debug operations over IPC.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { IvdbgConnection, type ClockEdge, type DebugFile, type StopEvent } from '../ivdbg-client';
import type {
  BreakpointInput, BufferInput, CallStackFrame, ProjectData, SignalResult, SimEvent, SimState,
  SimTree, StartSimRequest, StartSimResult, StopInfo, VcdChunk, WatchpointInput,
} from './protocol';
import {
  conditionSignals, evaluateBreakpointCondition, formatBreakpointLog, logTemplateFields,
  type BreakpointSignalValue,
} from './breakpoints';
import { compileFileList, toPosix } from './project';
import { compileInOverlay, createOverlay, detectUserVcd, type Overlay } from './iverilog';

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(error => error ? reject(error) : resolvePort(port));
    });
  });
}

function delay(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeWatchpoints(list: WatchpointInput[]): WatchpointInput[] {
  const seen = new Set<string>();
  const out: WatchpointInput[] = [];
  for (const wp of list ?? []) {
    if (!wp || typeof wp.name !== 'string') continue;
    const name = wp.name.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const condition = typeof wp.condition === 'string' && wp.condition.trim() ? wp.condition.trim() : undefined;
    out.push({ name, ...(condition ? { condition } : {}) });
  }
  return out;
}

function normalizeBreakpoints(list: BreakpointInput[]): BreakpointInput[] {
  const seen = new Set<string>();
  const out: BreakpointInput[] = [];
  for (const bp of list ?? []) {
    if (!bp || typeof bp.file !== 'string' || !Number.isInteger(bp.line) || bp.line <= 0) continue;
    const file = toPosix(bp.file).replace(/^\.\//, '');
    const key = `${file}:${bp.line}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const condition = typeof bp.condition === 'string' && bp.condition.trim() ? bp.condition.trim() : undefined;
    const logMessage = typeof bp.logMessage === 'string' && bp.logMessage.trim() ? bp.logMessage.trim() : undefined;
    out.push({ file, line: bp.line, ...(condition ? { condition } : {}), ...(logMessage ? { logMessage } : {}) });
  }
  return out;
}

export class SimSession {
  state: SimState = 'idle';
  private overlay?: Overlay;
  private child?: ChildProcess;
  private childClosed = false;
  private disposed = false;
  private exitEmitted = false;
  private exitTime?: number;
  private conn?: IvdbgConnection;
  private tree: SimTree | null = null;
  private vcdPath: string | null = null;
  private files: DebugFile[] = [];
  private fileIndexToRel = new Map<number, string>();
  private relToFileIndex = new Map<string, number>();
  private breakpoints: BreakpointInput[];
  private bpChain: Promise<void> = Promise.resolve();
  private watchpoints: WatchpointInput[];
  private watchpointsDirty = true;
  private wpChain: Promise<void> = Promise.resolve();
  private ignoredFiles = new Set<string>();

  constructor(
    private readonly project: ProjectData,
    private readonly iverilogPath: string,
    private readonly vvpPath: string,
    private readonly emit: (event: SimEvent) => void,
    initialBreakpoints: BreakpointInput[] = [],
    initialWatchpoints: WatchpointInput[] = [],
  ) {
    this.breakpoints = normalizeBreakpoints(initialBreakpoints);
    this.watchpoints = normalizeWatchpoints(initialWatchpoints);
  }

  private emitSafe(event: SimEvent): void {
    if (this.disposed) return;
    this.emit(event);
  }

  private setState(state: SimState, message?: string): void {
    this.state = state;
    this.emitSafe({ type: 'state', state, message });
  }

  private fail(message: string, extra?: Partial<StartSimResult>): StartSimResult {
    this.setState('error', message);
    this.emitSafe({ type: 'output', stream: 'stderr', text: message + '\n' });
    return { ok: false, error: message, ...extra };
  }

  async start(req: StartSimRequest): Promise<StartSimResult> {
    if (req.breakpoints && req.breakpoints.length) {
      this.breakpoints = normalizeBreakpoints(req.breakpoints);
    }
    if (req.watchpoints) {
      this.watchpoints = normalizeWatchpoints(req.watchpoints);
    }
    const config = this.project.config;
    if (!this.vvpPath || !this.iverilogPath) {
      return this.fail('未找到 iverilog / vvp，请先构建随仓库的补丁版 Icarus Verilog（npm run ivdbg:build）');
    }
    const effectiveTop = (req.topOverride ?? '').trim() || config.top;
    if (!effectiveTop) {
      return this.fail('请先在项目设置中指定顶层模块');
    }
    const inputFiles = compileFileList(config, this.project.verilogFiles);
    if (!inputFiles.length) {
      return this.fail('项目中没有可编译的 .v 文件');
    }

    this.setState('compiling', '正在准备编译');
    let overlay: Overlay;
    try {
      overlay = await createOverlay(this.project.root, req.buffers ?? []);
    } catch (error) {
      return this.fail(`无法创建编译快照：${(error as Error).message}`);
    }
    if (this.disposed) {
      await overlay.cleanup();
      return { ok: false, error: '已取消' };
    }
    this.overlay = overlay;

    // Write extra generated sources (e.g. an auto-generated testbench) into
    // the overlay so they participate in compilation without touching disk.
    this.ignoredFiles = new Set();
    for (const extra of req.extraSources ?? []) {
      if (!extra || typeof extra.path !== 'string' || typeof extra.text !== 'string') continue;
      const rel = extra.path.replace(/\\/g, '/').replace(/^\.\//, '');
      const abs = path.resolve(overlay.root, rel);
      const relCheck = path.relative(overlay.root, abs);
      if (!rel || relCheck.startsWith('..') || path.isAbsolute(relCheck)) continue;
      await fs.mkdir(path.dirname(abs), { recursive: true });
      await fs.writeFile(abs, extra.text, 'utf8');
      if (!inputFiles.includes(rel)) inputFiles.push(rel);
      this.ignoredFiles.add(rel);
    }

    // Decide how the waveform is produced.
    let note: string | undefined;
    let probe: { vcdPath: string; depth: number } | undefined;
    if (config.autoVcd) {
      const userVcd = await detectUserVcd(overlay.root, inputFiles, effectiveTop);
      if (userVcd.hasDumpvars) {
        if (userVcd.dumpfile) {
          this.vcdPath = path.isAbsolute(userVcd.dumpfile)
            ? userVcd.dumpfile
            : path.resolve(overlay.root, userVcd.dumpfile);
          note = `使用测试平台自己的 $dumpfile("${userVcd.dumpfile}") 生成波形`;
        } else {
          this.vcdPath = null;
          note = '测试平台已自行调用 $dumpvars 但未找到 $dumpfile，自动波形已关闭';
        }
      } else {
        this.vcdPath = path.join(overlay.workDir, 'wave.vcd');
        probe = { vcdPath: this.vcdPath, depth: config.vcdDepth };
      }
    }

    const outputPath = path.join(overlay.workDir, 'sim.vvp');
    let compiled;
    try {
      compiled = await compileInOverlay({
        iverilogPath: this.iverilogPath,
        projectRoot: this.project.root,
        overlay,
        config,
        files: inputFiles,
        top: effectiveTop,
        outputPath,
        probe,
      });
    } catch (error) {
      return this.fail(`编译失败：${(error as Error).message}`);
    }
    if (this.disposed) return { ok: false, error: '已取消' };
    if (!compiled.ok) {
      this.setState('error', '编译失败');
      return { ok: false, error: '编译失败', diagnostics: compiled.diagnostics, log: compiled.log };
    }

    this.setState('starting', '正在启动仿真');
    let port: number;
    try {
      port = await getFreePort();
    } catch (error) {
      return this.fail(`无法分配调试端口：${(error as Error).message}`, { log: compiled.log });
    }

    const args = ['-d', String(port), outputPath, ...config.plusargs];
    let child: ChildProcess;
    try {
      child = spawn(this.vvpPath, args, { cwd: overlay.root, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (error) {
      return this.fail(`无法启动 vvp：${(error as Error).message}`, { log: compiled.log });
    }
    this.child = child;
    child.stdout?.on('data', (data: Buffer) => {
      this.emitSafe({ type: 'output', stream: 'stdout', text: data.toString('utf8') });
    });
    child.stderr?.on('data', (data: Buffer) => {
      this.emitSafe({ type: 'output', stream: 'stderr', text: data.toString('utf8') });
    });
    child.once('error', (error) => {
      this.emitSafe({ type: 'output', stream: 'stderr', text: `vvp 启动失败：${error.message}\n` });
    });
    child.once('close', (code) => this.handleChildClose(code));

    let conn: IvdbgConnection;
    try {
      conn = await IvdbgConnection.connect(port, 15000);
    } catch (error) {
      const message = `无法连接调试服务器：${(error as Error).message}`;
      try { child.kill(); } catch { /* ignore */ }
      return this.fail(message, { log: compiled.log });
    }
    if (this.disposed) {
      conn.close();
      try { child.kill(); } catch { /* ignore */ }
      return { ok: false, error: '已取消' };
    }
    this.conn = conn;
    conn.on('stop', (event: StopEvent) => { void this.handleStop(event); });
    conn.on('exit', (info: { time: number }) => { this.exitTime = info.time; });

    try {
      this.files = await conn.files();
      this.mapFiles();
      this.tree = await conn.tree();
      await this.pushAllBreakpoints();
      await this.pushAllWatchpoints();
    } catch (error) {
      const message = `初始化调试会话失败：${(error as Error).message}`;
      try { conn.close(); } catch { /* ignore */ }
      try { child.kill(); } catch { /* ignore */ }
      return this.fail(message, { log: compiled.log });
    }
    if (this.disposed) return { ok: false, error: '已取消' };

    // Emit running before sending GO so a stop at time 0 (breakpoint) is
    // always delivered after the running state.
    this.setState('running');
    try {
      await conn.go();
    } catch (error) {
      return this.fail(`启动仿真失败：${(error as Error).message}`, { log: compiled.log });
    }
    return { ok: true, log: compiled.log, note };
  }

  private mapFiles(): void {
    const overlayRoot = this.overlay?.root;
    if (!overlayRoot) return;
    this.fileIndexToRel.clear();
    this.relToFileIndex.clear();
    for (const file of this.files) {
      const p = file.path;
      if (!p || p === 'N/A' || p === '<interactive>') continue;
      const abs = path.isAbsolute(p) ? p : path.resolve(overlayRoot, p);
      const rel = toPosix(path.relative(overlayRoot, abs));
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      if (rel === '.ivstudio_vcd_probe.v') continue;
      if (this.ignoredFiles.has(rel)) continue;
      this.fileIndexToRel.set(file.index, rel);
      if (!this.relToFileIndex.has(rel)) this.relToFileIndex.set(rel, file.index);
    }
  }

  private mappedBreakpoints(): { file: number; line: number }[] {
    const seen = new Set<string>();
    const out: { file: number; line: number }[] = [];
    for (const bp of this.breakpoints) {
      const index = this.relToFileIndex.get(bp.file);
      if (index === undefined) continue;
      const key = `${index}:${bp.line}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ file: index, line: bp.line });
    }
    return out;
  }

  private pushAllBreakpoints(): Promise<void> {
    this.bpChain = this.bpChain.then(async () => {
      const conn = this.conn;
      // Commands are only accepted by the debug server in READY/STOPPED states.
      // While the simulation is running, breakpoint edits are stored and sent
      // when the next stop occurs.
      if (!conn || this.state === 'running') return;
      try {
        await conn.clearBreakpoints();
        for (const bp of this.mappedBreakpoints()) {
          await conn.setBreakpoint(bp.file, bp.line);
        }
      } catch {
        // A closing session may reject commands; ignore.
      }
    });
    return this.bpChain;
  }

  private pushAllWatchpoints(): Promise<void> {
    this.wpChain = this.wpChain.then(async () => {
      if (!this.watchpointsDirty) return;
      const conn = this.conn;
      if (!conn || this.state === 'running') return;
      this.watchpointsDirty = false;
      try {
        await conn.clearWatchpoints();
        for (const wp of this.watchpoints) {
          try {
            await conn.watch(wp.name);
          } catch (error) {
            this.emitSafe({
              type: 'output', stream: 'stderr',
              text: `[观察点] 无法设置观察点 ${wp.name}：${(error as Error).message}\n`,
            });
          }
        }
      } catch {
        // A closing session may reject commands; ignore.
      }
    });
    return this.wpChain;
  }

  private async lookupStopSignals(names: string[]): Promise<Map<string, BreakpointSignalValue | null>> {
    const out = new Map<string, BreakpointSignalValue | null>();
    const vars = this.tree?.vars ?? [];
    for (const name of [...new Set(names)]) {
      let row = vars.find(v => v.name === name);
      if (!row && !name.includes('.')) {
        const matches = vars.filter(v => v.name === name || v.name.endsWith('.' + name));
        if (matches.length === 1) row = matches[0];
      }
      if (!row || !this.conn) { out.set(name, null); continue; }
      try {
        const value = await this.conn.get(row.name);
        if (value.kind !== 'bits') { out.set(name, null); continue; }
        out.set(name, { bits: value.bits, width: row.width, signed: row.signed });
      } catch {
        out.set(name, null);
      }
    }
    return out;
  }

  private async breakpointCondition(expr: string, cache: Map<string, BreakpointSignalValue | null>) {
    let tokens: string[];
    try {
      tokens = conditionSignals(expr);
    } catch (error) {
      return { ok: false, value: false, error: (error as Error).message };
    }
    const missing = tokens.filter(name => !cache.has(name));
    if (missing.length) {
      const values = await this.lookupStopSignals(missing);
      for (const [name, value] of values) cache.set(name, value);
    }
    return evaluateBreakpointCondition(expr, name => cache.get(name) ?? null);
  }

  private async breakpointLog(template: string, cache: Map<string, BreakpointSignalValue | null>) {
    let fields;
    try {
      fields = logTemplateFields(template);
    } catch (error) {
      return { text: template, errors: [(error as Error).message] };
    }
    const missing = [...new Set(fields.map(f => f.name))].filter(name => !cache.has(name));
    if (missing.length) {
      const values = await this.lookupStopSignals(missing);
      for (const [name, value] of values) cache.set(name, value);
    }
    return formatBreakpointLog(template, name => cache.get(name) ?? null);
  }

  private async handleStop(event: StopEvent): Promise<void> {
    if (this.disposed || !this.conn) return;
    this.state = 'stopped';
    // Apply any breakpoint/watchpoint edits made while the simulation was running.
    await this.pushAllBreakpoints();
    await this.pushAllWatchpoints();
    if (this.disposed || this.state !== 'stopped') return;
    let rel: string | null = null;
    if (event.file >= 0) rel = this.fileIndexToRel.get(event.file) ?? null;
    // Conditional watchpoints are evaluated in the main process; when the
    // condition is false the simulation auto-continues without a stop event.
    if (event.reason === 'watchpoint') {
      const name = event.detail ?? '';
      const wp = this.watchpoints.find(item => item.name === name);
      if (wp?.condition) {
        const cache = new Map<string, BreakpointSignalValue | null>();
        const result = await this.breakpointCondition(wp.condition, cache);
        if (this.disposed || this.state !== 'stopped') return;
        if (!result.ok) {
          this.emitSafe({ type: 'output', stream: 'stderr', text: `[观察点] ${name} 条件错误：${result.error ?? '未知错误'}\n` });
        } else if (!result.value) {
          await this.continueRun();
          return;
        }
      }
      const values = await this.lookupStopSignals([name]);
      if (this.disposed || this.state !== 'stopped') return;
      const changed = values.get(name);
      this.emitSafe({
        type: 'output', stream: 'stdout',
        text: changed ? `[观察点] ${name} = ${changed.bits}\n` : `[观察点] ${name} 发生变化\n`,
      });
    }
    // Conditional breakpoints and logpoints are evaluated in the main process.
    if (rel && event.reason === 'breakpoint') {
      const bp = this.breakpoints.find(item => item.file === rel && item.line === event.line);
      if (bp && (bp.condition || bp.logMessage)) {
        const cache = new Map<string, BreakpointSignalValue | null>();
        let error = false;
        if (bp.condition) {
          const result = await this.breakpointCondition(bp.condition, cache);
          if (this.disposed || this.state !== 'stopped') return;
          if (!result.ok) {
            this.emitSafe({ type: 'output', stream: 'stderr', text: `[断点] ${rel}:${event.line} 条件错误：${result.error ?? '未知错误'}\n` });
            error = true;
          } else if (!result.value) {
            await this.continueRun();
            return;
          }
        }
        if (!error && bp.logMessage) {
          const log = await this.breakpointLog(bp.logMessage, cache);
          if (this.disposed || this.state !== 'stopped') return;
          const suffix = log.errors.length ? `（${log.errors.join('；')}）` : '';
          this.emitSafe({ type: 'output', stream: 'stdout', text: `[日志点] ${rel}:${event.line} ${log.text}${suffix}\n` });
          await this.continueRun();
          return;
        }
      }
    }
    const stop: StopInfo = {
      reason: event.reason, file: rel, line: event.line, time: event.time,
      ...(event.detail ? { detail: event.detail } : {}),
    };
    this.emitSafe({ type: 'stop', stop });
  }

  private handleChildClose(code: number | null): void {
    this.childClosed = true;
    const conn = this.conn;
    this.conn = undefined;
    try { conn?.close(); } catch { /* ignore */ }
    if (this.disposed) return;
    if (this.state !== 'error') this.state = 'exited';
    this.emitSafe({ type: 'state', state: this.state });
    if (!this.exitEmitted) {
      this.exitEmitted = true;
      this.emitSafe({ type: 'exit', code, time: this.exitTime });
    }
  }

  pause(): void {
    if (this.state === 'running' && this.conn) {
      try { void this.conn.pause(); } catch { /* ignore */ }
    }
  }

  private async resume(kind: 'cont' | 'step' | 'over' | 'out'): Promise<boolean> {
    const conn = this.conn;
    if (!conn || this.state !== 'stopped') return false;
    this.state = 'running';
    this.emitSafe({ type: 'state', state: 'running' });
    try {
      if (kind === 'cont') await conn.cont();
      else if (kind === 'over') await conn.stepOver();
      else if (kind === 'out') await conn.stepOut();
      else await conn.step();
      return true;
    } catch (error) {
      this.fail(`继续仿真失败：${(error as Error).message}`);
      return false;
    }
  }

  continueRun(): Promise<boolean> { return this.resume('cont'); }
  step(): Promise<boolean> { return this.resume('step'); }
  stepOver(): Promise<boolean> { return this.resume('over'); }
  stepOut(): Promise<boolean> { return this.resume('out'); }

  async stepCycle(signal: string, edge: ClockEdge = 'posedge', count = 1): Promise<boolean> {
    const conn = this.conn;
    if (!conn || this.state !== 'stopped') return false;
    const name = (signal ?? '').trim();
    if (!name) return false;
    this.state = 'running';
    this.emitSafe({ type: 'state', state: 'running' });
    try {
      await conn.stepCycle(name, edge, count);
      return true;
    } catch (error) {
      this.fail(`周期步进失败：${(error as Error).message}`);
      return false;
    }
  }

  async getCallStack(): Promise<CallStackFrame[]> {
    const conn = this.conn;
    if (!conn || this.state !== 'stopped') return [];
    try {
      const frames = await conn.stack();
      return frames.map(frame => ({
        scope: frame.scope,
        file: frame.file >= 0 ? this.fileIndexToRel.get(frame.file) ?? null : null,
        line: frame.line,
      }));
    } catch {
      return [];
    }
  }

  setBreakpoints(list: BreakpointInput[]): Promise<void> {
    this.breakpoints = normalizeBreakpoints(list);
    if (this.conn && this.state === 'stopped') return this.pushAllBreakpoints();
    return Promise.resolve();
  }

  setWatchpoints(list: WatchpointInput[]): Promise<void> {
    this.watchpoints = normalizeWatchpoints(list);
    this.watchpointsDirty = true;
    if (this.conn && this.state === 'stopped') return this.pushAllWatchpoints();
    return Promise.resolve();
  }

  getTree(): SimTree | null {
    return this.tree;
  }

  async getValues(names: string[]): Promise<Record<string, string | null>> {
    const out: Record<string, string | null> = {};
    const conn = this.conn;
    const unique = [...new Set(names ?? [])];
    if (!conn || this.state !== 'stopped') {
      for (const name of unique) out[name] = null;
      return out;
    }
    for (const name of unique) {
      try {
        const value = await conn.get(name);
        out[name] = value.kind === 'bits' ? value.bits : String(value.value);
      } catch {
        out[name] = null;
      }
    }
    return out;
  }

  async setSignal(mode: 'force' | 'deposit', name: string, bits: string): Promise<SignalResult> {
    if (!this.conn || this.state !== 'stopped') return { ok: false, error: '仿真未暂停，无法修改信号' };
    try {
      await this.conn.set(mode, bits, name);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }

  async releaseSignal(name: string): Promise<SignalResult> {
    if (!this.conn || this.state !== 'stopped') return { ok: false, error: '仿真未暂停，无法释放信号' };
    try {
      await this.conn.release(name);
      return { ok: true };
    } catch (error) {
      return { ok: false, error: (error as Error).message };
    }
  }

  async readVcd(offset: number): Promise<VcdChunk> {
    const ended = this.childClosed || this.state === 'exited' || this.state === 'error';
    const vcdPath = this.vcdPath;
    if (!vcdPath) return { text: '', offset, eof: true };
    let size: number;
    try {
      size = (await fs.stat(vcdPath)).size;
    } catch {
      return { text: '', offset, eof: ended };
    }
    if (size <= offset) return { text: '', offset, eof: ended };
    const length = Math.min(size - offset, 1024 * 1024);
    let buf: Buffer;
    try {
      const handle = await fs.open(vcdPath, 'r');
      try {
        const raw = Buffer.alloc(length);
        const { bytesRead } = await handle.read(raw, 0, length, offset);
        buf = raw.subarray(0, bytesRead);
      } finally {
        await handle.close();
      }
    } catch {
      return { text: '', offset, eof: ended };
    }
    if (buf.length === 0) return { text: '', offset, eof: ended && offset >= size };
    let cut = buf.length;
    // When more data may follow, stop at a line boundary so a partial line is
    // re-read next time. If the session ended, take everything available.
    if (!(ended && offset + buf.length >= size)) {
      const nl = buf.lastIndexOf(0x0a);
      if (nl >= 0 && nl + 1 < buf.length) cut = nl + 1;
    }
    const text = buf.subarray(0, cut).toString('utf8');
    const newOffset = offset + cut;
    return { text, offset: newOffset, eof: ended && newOffset >= size };
  }

  writeInput(text: string): void {
    if (!text || !this.child || this.childClosed) return;
    try { this.child.stdin?.write(text); } catch { /* ignore */ }
  }

  async stop(): Promise<void> {
    if (!this.child || this.childClosed) return;
    const conn = this.conn;
    if (conn) {
      try {
        await Promise.race([conn.quit(), delay(600)]);
      } catch { /* ignore */ }
    }
    if (!this.childClosed) {
      await delay(50);
    }
    if (this.child && !this.childClosed) {
      try { this.child.kill(); } catch { /* ignore */ }
    }
  }

  async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    const conn = this.conn;
    this.conn = undefined;
    try { conn?.close(); } catch { /* ignore */ }
    const child = this.child;
    if (child && !this.childClosed) {
      try { child.kill(); } catch { /* ignore */ }
    }
    const overlay = this.overlay;
    this.overlay = undefined;
    if (overlay) {
      // Give the process a moment to release its working directory on Windows.
      await delay(30);
      await overlay.cleanup();
    }
  }
}
