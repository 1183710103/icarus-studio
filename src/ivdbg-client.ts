/*
 * Client for the patched vvp debug server (see vendor/iverilog/README.md).
 * Runs in the Electron main process / Node tests; not used by the renderer.
 */
import net from 'node:net';

export interface ReadyInfo {
  version: number;
  time: number;
}

export interface StopEvent {
  reason: string;
  file: number;
  line: number;
  time: number;
  /** Optional detail for watchpoint (signal name) / cycle (clock signal). */
  detail?: string;
}

export interface StackFrame {
  scope: string;
  /** Debug file table index, or -1 if unknown. */
  file: number;
  line: number;
}

export type ClockEdge = 'posedge' | 'negedge' | 'any';

export interface DebugFile {
  index: number;
  path: string;
}

export interface DebugScope {
  kind: string;
  name: string;
}

export interface DebugVar {
  name: string;
  kind: string;
  width: number;
  msb: number;
  lsb: number;
  signed: boolean;
}

export interface DebugPort {
  scope: string;
  name: string;
  direction: string;
  width: number;
}

export interface DebugTree {
  scopes: DebugScope[];
  vars: DebugVar[];
  ports: DebugPort[];
}

export type SignalValue =
  | { kind: 'bits'; bits: string }
  | { kind: 'real'; value: number };

interface Pending {
  parse(line: string): { done: boolean; value?: unknown };
  resolve(value: unknown): void;
  reject(error: Error): void;
}

function parseError(line: string): Error | undefined {
  if (line === 'ERR' || line.startsWith('ERR\t') || line.startsWith('ERR ')) {
    return new Error(line.slice(3).trim() || 'ivdbg error');
  }
  return undefined;
}

export class IvdbgConnection {
  readonly ready: ReadyInfo;
  private readonly socket: net.Socket;
  private buffer = '';
  private pending: Pending[] = [];
  private stopQueue: StopEvent[] = [];
  private stopWaiters: { resolve(event: StopEvent): void; reject(error: Error): void }[] = [];
  private exitInfo: { time: number } | undefined;
  private closed = false;
  private listeners = new Map<string, ((payload: any) => void)[]>();

  private constructor(socket: net.Socket, ready: ReadyInfo) {
    this.socket = socket;
    this.ready = ready;
    socket.on('data', chunk => this.onData(chunk));
    socket.on('close', () => this.onClose());
    socket.on('error', error => this.onSocketError(error));
  }

  /** Connects to 127.0.0.1:port, retrying until the deadline (ms). */
  static connect(port: number, timeoutMs = 10_000): Promise<IvdbgConnection> {
    const start = Date.now();
    return new Promise((resolve, reject) => {
      const attempt = () => {
        const socket = net.createConnection({ host: '127.0.0.1', port });
        let settled = false;
        let buffer = '';
        const onData = (chunk: Buffer) => {
          buffer += chunk.toString('utf8');
          const nl = buffer.indexOf('\n');
          if (nl < 0) return;
          const line = buffer.slice(0, nl).replace(/\r$/, '');
          if (!line.startsWith('READY\t')) return;
          const [, ver, time] = line.split('\t');
          socket.off('data', onData);
          socket.off('error', onError);
          socket.off('close', onClose);
          settled = true;
          resolve(new IvdbgConnection(socket, { version: Number(ver), time: Number(time) }));
        };
        const onError = () => retry();
        const onClose = () => retry();
        const retry = () => {
          if (settled) return;
          settled = true;
          socket.destroy();
          if (Date.now() - start > timeoutMs) {
            reject(new Error(`ivdbg: cannot connect to 127.0.0.1:${port} within ${timeoutMs} ms`));
          } else {
            setTimeout(attempt, 30);
          }
        };
        socket.on('data', onData);
        socket.on('error', onError);
        socket.on('close', onClose);
      };
      attempt();
    });
  }

  on(event: 'stop', listener: (event: StopEvent) => void): this;
  on(event: 'exit', listener: (info: { time: number }) => void): this;
  on(event: 'disconnect', listener: () => void): this;
  on(event: string, listener: (payload: any) => void): this;
  on(event: string, listener: (payload: any) => void): this {
    const list = this.listeners.get(event) ?? [];
    list.push(listener);
    this.listeners.set(event, list);
    return this;
  }

  private emit(event: string, payload?: any): void {
    for (const listener of [...(this.listeners.get(event) ?? [])]) listener(payload);
  }

  private onData(chunk: Buffer): void {
    this.buffer += chunk.toString('utf8');
    for (;;) {
      const nl = this.buffer.indexOf('\n');
      if (nl < 0) break;
      const line = this.buffer.slice(0, nl).replace(/\r$/, '');
      this.buffer = this.buffer.slice(nl + 1);
      this.onLine(line);
    }
  }

  private onLine(line: string): void {
    if (line.startsWith('STOP\t')) {
      const [, reason, file, stopLine, time, ...detailParts] = line.split('\t');
      const detail = detailParts.join('\t');
      const event: StopEvent = {
        reason, file: Number(file), line: Number(stopLine), time: Number(time),
        ...(detail ? { detail } : {}),
      };
      const waiter = this.stopWaiters.shift();
      if (waiter) waiter.resolve(event);
      else this.stopQueue.push(event);
      this.emit('stop', event);
      return;
    }
    if (line.startsWith('EXIT\t')) {
      const time = Number(line.split('\t')[1]);
      this.exitInfo = { time };
      for (const waiter of this.stopWaiters.splice(0)) waiter.reject(new Error('ivdbg: simulation exited'));
      this.emit('exit', this.exitInfo);
      return;
    }
    const pending = this.pending[0];
    if (!pending) return;
    const parsed = pending.parse(line);
    if (!parsed.done) return;
    this.pending.shift();
    pending.resolve(parsed.value);
  }

  private onSocketError(error: Error): void {
    const failure = new Error(`ivdbg socket error: ${error.message}`);
    for (const p of this.pending.splice(0)) p.reject(failure);
  }

  private onClose(): void {
    if (this.closed) return;
    this.closed = true;
    const failure = new Error('ivdbg connection closed');
    for (const p of this.pending.splice(0)) p.reject(failure);
    for (const waiter of this.stopWaiters.splice(0)) waiter.reject(new Error('ivdbg: connection closed'));
    this.emit('disconnect');
  }

  private write(line: string): void {
    if (this.closed) throw new Error('ivdbg connection is closed');
    this.socket.write(line + '\n');
  }

  private requestSingle(command: string): Promise<string> {
    return new Promise((resolve, reject) => {
      this.pending.push({
        parse: line => {
          const error = parseError(line);
          if (error) { reject(error); return { done: true }; }
          return { done: true, value: line };
        },
        resolve: value => resolve(value as string),
        reject,
      });
      this.write(command);
    });
  }

  private requestBlock(command: string, header: string): Promise<string[]> {
    return new Promise((resolve, reject) => {
      const rows: string[] = [];
      let sawHeader = false;
      this.pending.push({
        parse: line => {
          if (!sawHeader) {
            const error = parseError(line);
            if (error) { reject(error); return { done: true }; }
            if (line !== header) {
              reject(new Error(`ivdbg: expected ${header}, got ${line}`));
              return { done: true };
            }
            sawHeader = true;
            return { done: false };
          }
          if (line === 'END') return { done: true, value: rows };
          rows.push(line);
          return { done: false };
        },
        resolve: value => resolve(value as string[]),
        reject,
      });
      this.write(command);
    });
  }

  async files(): Promise<DebugFile[]> {
    const rows = await this.requestBlock('FILES', 'FILES');
    return rows.map(row => {
      const [tag, index, ...path] = row.split('\t');
      if (tag !== 'FILE') throw new Error(`ivdbg: bad FILE row: ${row}`);
      return { index: Number(index), path: path.join('\t') };
    });
  }

  async tree(): Promise<DebugTree> {
    const rows = await this.requestBlock('TREE', 'TREE');
    const tree: DebugTree = { scopes: [], vars: [], ports: [] };
    for (const row of rows) {
      const fields = row.split('\t');
      if (fields[0] === 'SCOPE' && fields.length >= 3) {
        tree.scopes.push({ kind: fields[1], name: fields.slice(2).join('\t') });
      } else if (fields[0] === 'VAR' && fields.length >= 7) {
        const name = fields.slice(6).join('\t');
        tree.vars.push({
          kind: fields[1], width: Number(fields[2]), msb: Number(fields[3]),
          lsb: Number(fields[4]), signed: fields[5] === '1', name,
        });
      } else if (fields[0] === 'PORT' && fields.length >= 5) {
        tree.ports.push({
          direction: fields[1], width: Number(fields[2]), scope: fields[3],
          name: fields.slice(4).join('\t'),
        });
      }
    }
    return tree;
  }

  async get(name: string): Promise<SignalValue> {
    const line = await this.requestSingle(`GET ${name}`);
    const fields = line.split('\t');
    if (fields[0] === 'VAL' && fields.length >= 3) {
      return { kind: 'bits', bits: fields[2] };
    }
    if (fields[0] === 'VALREAL' && fields.length >= 3) {
      return { kind: 'real', value: Number(fields[2]) };
    }
    throw new Error(`ivdbg: unexpected GET reply: ${line}`);
  }

  async set(mode: 'force' | 'deposit', bits: string, name: string): Promise<void> {
    await this.requestSingle(`SET ${mode} ${bits} ${name}`);
  }

  async release(name: string): Promise<void> {
    await this.requestSingle(`RELEASE ${name}`);
  }

  async time(): Promise<number> {
    const line = await this.requestSingle('TIME');
    const [, ticks] = line.split('\t');
    return Number(ticks);
  }

  async setBreakpoint(file: number, line: number): Promise<void> {
    await this.requestSingle(`BP ${file} ${line}`);
  }

  async removeBreakpoint(file: number, line: number): Promise<void> {
    await this.requestSingle(`UNBP ${file} ${line}`);
  }

  async clearBreakpoints(): Promise<void> {
    await this.requestSingle('CLEARBP');
  }

  async listBreakpoints(): Promise<{ file: number; line: number }[]> {
    const rows = await this.requestBlock('LISTBP', 'BPS');
    return rows.map(row => {
      const [tag, file, line] = row.split('\t');
      if (tag !== 'BP') throw new Error(`ivdbg: bad BP row: ${row}`);
      return { file: Number(file), line: Number(line) };
    });
  }

  async go(): Promise<void> {
    await this.requestSingle('GO');
  }

  async cont(): Promise<void> {
    await this.requestSingle('CONT');
  }

  async step(): Promise<void> {
    await this.requestSingle('STEP');
  }

  async stepInto(): Promise<void> {
    await this.requestSingle('STEP');
  }

  async stepOver(): Promise<void> {
    await this.requestSingle('STEPO');
  }

  async stepOut(): Promise<void> {
    await this.requestSingle('STEPU');
  }

  async stack(): Promise<StackFrame[]> {
    const line = await this.requestSingle('STACK');
    const parts = line.split('\t');
    if (parts[0] !== 'STACK') throw new Error(`ivdbg: unexpected STACK reply: ${line}`);
    const frames: StackFrame[] = [];
    for (let i = 1; i + 2 < parts.length; i += 3) {
      frames.push({
        scope: parts[i],
        file: Number(parts[i + 1]),
        line: Number(parts[i + 2]),
      });
    }
    return frames;
  }

  async watch(name: string): Promise<void> {
    await this.requestSingle(`WATCH ${name}`);
  }

  async unwatch(name: string): Promise<void> {
    await this.requestSingle(`UNWATCH ${name}`);
  }

  async clearWatchpoints(): Promise<void> {
    await this.requestSingle('CLEARWATCH');
  }

  async listWatchpoints(): Promise<string[]> {
    const rows = await this.requestBlock('LISTWATCH', 'WATCHES');
    return rows.map(row => {
      const [tag, ...name] = row.split('\t');
      if (tag !== 'WATCH') throw new Error(`ivdbg: bad WATCH row: ${row}`);
      return name.join('\t');
    });
  }

  async stepCycle(signal: string, edge: ClockEdge = 'posedge', count = 1): Promise<void> {
    await this.requestSingle(`STEPCYCLE ${signal} ${edge} ${Math.max(1, Math.trunc(count))}`);
  }

  async pause(): Promise<void> {
    this.write('PAUSE');
  }

  /** Resolves with the next STOP event (queued or future). */
  nextStop(timeoutMs = 10_000): Promise<StopEvent> {
    const queued = this.stopQueue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.exitInfo) return Promise.reject(new Error('ivdbg: simulation already exited'));
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const waiter = {
        resolve: (event: StopEvent) => { if (timer) clearTimeout(timer); resolve(event); },
        reject: (error: Error) => { if (timer) clearTimeout(timer); reject(error); },
      };
      timer = setTimeout(() => {
        const index = this.stopWaiters.indexOf(waiter);
        if (index >= 0) this.stopWaiters.splice(index, 1);
        reject(new Error('ivdbg: timed out waiting for STOP'));
      }, timeoutMs);
      this.stopWaiters.push(waiter);
    });
  }

  async quit(): Promise<void> {
    try {
      await this.requestSingle('QUIT');
    } catch {
      // The server may close the socket immediately after replying.
    }
    this.socket.end();
  }

  close(): void {
    this.socket.destroy();
  }
}
