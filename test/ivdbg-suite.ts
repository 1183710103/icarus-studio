/*
 * Tests for the patched vvp debug server and IvdbgConnection client.
 * Requires a built patched toolchain (npm run ivdbg:build).
 */
import assert from 'node:assert/strict';
import { spawnSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { IvdbgConnection, type StopEvent } from '../src/ivdbg-client';
import { VCD_PROBE_MODULE, vcdProbeArgs, vcdProbeSource } from '../src/icarus-vcd';

const root = process.cwd();
const prefix = process.env.IVSTUDIO_IVL_PREFIX ?? join(root, 'vendor/iverilog/out');
const exe = process.platform === 'win32' ? '.exe' : '';
const iverilog = join(prefix, 'bin/iverilog' + exe);
const vvp = join(prefix, 'bin/vvp' + exe);

if (!existsSync(vvp) || !existsSync(iverilog)) {
  console.error(`Patched Icarus Verilog not found under ${prefix}.\nRun "npm run ivdbg:build" first (needs flex, bison, gperf).`);
  process.exit(1);
}

let passed = 0;
const failures: string[] = [];

async function test(name: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (error) {
    failures.push(name);
    console.error(`FAIL - ${name}`);
    console.error(error);
  }
}

function freePort(): Promise<number> {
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

interface Session {
  conn: IvdbgConnection;
  child: ChildProcess;
  output: () => string;
  exited: Promise<number | null>;
  dispose: () => Promise<void>;
}

async function launch(dir: string, vvpArgs: string[] = []): Promise<Session> {
  const port = await freePort();
  const child = spawn(vvp, ['-d', String(port), ...vvpArgs, 'sim.vvp'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  child.stdout?.on('data', d => { output += d.toString(); });
  child.stderr?.on('data', d => { output += d.toString(); });
  const exited = new Promise<number | null>(resolveExit => {
    child.once('exit', code => resolveExit(code));
  });
  let conn: IvdbgConnection;
  try {
    conn = await IvdbgConnection.connect(port, 5000);
  } catch (error) {
    child.kill();
    throw new Error(`${(error as Error).message}\nvvp output:\n${output}`);
  }
  return {
    conn, child, output: () => output, exited,
    dispose: async () => {
      conn.close();
      if (child.exitCode === null) child.kill();
      await exited.catch(() => undefined);
    },
  };
}

async function compile(dir: string, files: string[], extraArgs: string[] = []): Promise<void> {
  const result = spawnSync(iverilog, ['-g2005', '-pfileline=1', '-o', 'sim.vvp', ...extraArgs, ...files], { cwd: dir, encoding: 'utf8' });
  if (result.status !== 0) {
    throw new Error(`iverilog failed:\n${result.stdout}\n${result.stderr}`);
  }
}

function runToCompletion(dir: string): Promise<{ code: number | null; output: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(vvp, ['sim.vvp'], { cwd: dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', d => { output += d.toString(); });
    child.stderr.on('data', d => { output += d.toString(); });
    child.once('error', reject);
    child.once('exit', code => resolveRun({ code, output }));
  });
}

function lineOf(source: string, needle: string): number {
  const index = source.split('\n').findIndex(line => line.includes(needle));
  assert.ok(index >= 0, `needle not found: ${needle}`);
  return index + 1;
}

const DUT = `module dut(input clk, input [7:0] d, output reg [7:0] q);
  always @(posedge clk) q <= d;
endmodule
`;

const TB = `\`timescale 1ns/1ps
module tb;
  reg clk = 0;
  reg [7:0] d = 0;
  wire [7:0] q;
  integer i;
  dut u(.clk(clk), .d(d), .q(q));
  always #5 clk = ~clk;
  initial begin
    i = 0;
    #1 d = 8'h11;
    #10 d = 8'h22;
    #10 d = 8'h33;
    #10 $finish;
  end
endmodule
`;

const PAUSE_TB = `\`timescale 1ns/1ps
module tb;
  reg clk = 0;
  reg rst_n = 0;
  reg [7:0] d = 0;
  wire [7:0] q;
  integer i;
  dut u(.clk(clk), .d(d), .q(q));
  always #5 clk = ~clk;
  initial begin
    #12 rst_n = 1;
    for (i = 0; i < 10000000; i = i + 1) begin
      @(posedge clk);
      d <= d + 1;
    end
    $finish;
  end
endmodule
`;

const STOP_TB = `\`timescale 1ns/1ps
module tb;
  reg clk = 0;
  reg [7:0] d = 0;
  wire [7:0] q;
  dut u(.clk(clk), .d(d), .q(q));
  always #5 clk = ~clk;
  initial begin
    #3 d = 8'h5a;
    #5 $stop;
    #5 $finish;
  end
endmodule
`;

const STEP_TB = `\`timescale 1ns/1ps
module tb;
  integer x;
  function integer add_one(input integer v);
    begin
      add_one = v + 1;
    end
  endfunction
  task bump;
    begin
      x = x + 1;
    end
  endtask
  initial begin
    x = 0;
    x = add_one(x);
    bump;
    $finish;
  end
endmodule
`;

const LOOP_TB = `\`timescale 1ns/1ps
module tb;
  integer i, x;
  initial begin
    x = 0;
    for (i = 0; i < 3; i = i + 1) x = x + 1;
    $finish;
  end
endmodule
`;

const MULTI_TB = `\`timescale 1ns/1ps
module tb;
  integer a, b, c;
  initial begin
    a = 1; b = 2; c = 3;
    $finish;
  end
endmodule
`;

const WATCH_TB = `\`timescale 1ns/1ps
module tb;
  integer x;
  initial begin
    x = 0;
    #5 x = 1;
    #5 x = 2;
    #5 $finish;
  end
endmodule
`;

const CYCLE_TB = `\`timescale 1ns/1ps
module tb;
  reg clk = 0;
  reg [7:0] d = 0;
  always #5 clk = ~clk;
  initial begin
    #2 d = 8'h55;
    #30 $finish;
  end
endmodule
`;

const dirs: string[] = [];
async function workspace(tb: string): Promise<{ dir: string; tbLine: (needle: string) => number }> {
  const dir = await mkdtemp(join(tmpdir(), 'ivstudio-ivdbg-'));
  dirs.push(dir);
  await writeFile(join(dir, 'dut.v'), DUT);
  await writeFile(join(dir, 'tb.v'), tb);
  await compile(dir, ['tb.v', 'dut.v']);
  return { dir, tbLine: needle => lineOf(tb, needle) };
}

async function main(): Promise<void> {
  const { dir, tbLine } = await workspace(TB);

  await test('files and tree expose hierarchy, ports and signal metadata', async () => {
    const s = await launch(dir);
    try {
      const files = await s.conn.files();
      const tbFile = files.find(f => f.path.endsWith('tb.v'));
      assert.ok(tbFile, `tb.v missing from files: ${JSON.stringify(files)}`);
      const tree = await s.conn.tree();
      const varOf = (name: string) => tree.vars.find(v => v.name === name);
      assert.equal(varOf('tb.clk')?.width, 1);
      assert.equal(varOf('tb.clk')?.kind, 'reg');
      assert.deepEqual(
        { width: varOf('tb.d')?.width, msb: varOf('tb.d')?.msb, lsb: varOf('tb.d')?.lsb },
        { width: 8, msb: 7, lsb: 0 });
      assert.deepEqual(
        { kind: varOf('tb.i')?.kind, signed: varOf('tb.i')?.signed, width: varOf('tb.i')?.width },
        { kind: 'integer', signed: true, width: 32 });
      const port = (name: string) => tree.ports.find(p => p.scope === 'tb.u' && p.name === name);
      assert.equal(port('clk')?.direction, 'input');
      assert.equal(port('q')?.direction, 'output');
      assert.equal(port('q')?.width, 8);
      assert.ok(tree.vars.some(v => v.name === 'tb.u.q' && v.kind === 'reg'));
      assert.ok(tree.vars.some(v => v.name === 'tb.q' && v.kind === 'net'));
      await s.conn.quit();
      assert.equal(await s.exited, 0);
    } finally {
      await s.dispose();
    }
  });

  const bpLine = tbLine("d = 8'h22");

  await test('line breakpoint stops before the statement and reports location/time', async () => {
    const s = await launch(dir);
    try {
      const tbFile = (await s.conn.files()).find(f => f.path.endsWith('tb.v'))!;
      await s.conn.setBreakpoint(tbFile.index, bpLine);
      assert.deepEqual(await s.conn.listBreakpoints(), [{ file: tbFile.index, line: bpLine }]);
      await s.conn.go();
      const stop = await s.conn.nextStop();
      assert.deepEqual(stop, { reason: 'breakpoint', file: tbFile.index, line: bpLine, time: 1000 });
      assert.deepEqual(await s.conn.get('tb.d'), { kind: 'bits', bits: '00010001' });
      assert.equal(await s.conn.time(), 1000);
      // Remove the breakpoint so later continues do not stop again.
      await s.conn.removeBreakpoint(tbFile.index, bpLine);
      assert.deepEqual(await s.conn.listBreakpoints(), []);
      await s.conn.cont();
      await s.conn.quit();
      assert.equal(await s.exited, 0);
    } finally {
      await s.dispose();
    }
  });

  await test('deposit updates a reg and its net aliases; force/release a wire reverts', async () => {
    const s = await launch(dir);
    try {
      const tbFile = (await s.conn.files()).find(f => f.path.endsWith('tb.v'))!;
      await s.conn.setBreakpoint(tbFile.index, bpLine);
      await s.conn.go();
      await s.conn.nextStop();
      await s.conn.set('deposit', '00001111', 'tb.d');
      assert.deepEqual(await s.conn.get('tb.d'), { kind: 'bits', bits: '00001111' });
      assert.deepEqual(await s.conn.get('tb.u.d'), { kind: 'bits', bits: '00001111' });
      // No clock edge has happened yet at t=1ns, so q is still unknown.
      const before = await s.conn.get('tb.q');
      assert.deepEqual(before, { kind: 'bits', bits: 'xxxxxxxx' });
      await s.conn.set('force', '11110000', 'tb.q');
      assert.deepEqual(await s.conn.get('tb.q'), { kind: 'bits', bits: '11110000' });
      await s.conn.release('tb.q');
      // A net reverts to its driven value when released.
      assert.deepEqual(await s.conn.get('tb.q'), before);
      await assert.rejects(s.conn.get('tb.does_not_exist'), /signal not found/);
      await assert.rejects(s.conn.set('force', '1', 'tb.d'), /width mismatch/);
      await s.conn.cont();
      await s.conn.quit();
      assert.equal(await s.exited, 0);
    } finally {
      await s.dispose();
    }
  });

  await test('step advances to the next statement marker and continues to EXIT', async () => {
    const s = await launch(dir);
    try {
      const tbFile = (await s.conn.files()).find(f => f.path.endsWith('tb.v'))!;
      await s.conn.setBreakpoint(tbFile.index, bpLine);
      await s.conn.go();
      assert.equal((await s.conn.nextStop()).reason, 'breakpoint');
      await s.conn.clearBreakpoints();
      await s.conn.step();
      const stop = await s.conn.nextStop();
      // Statement level stepping: the next marker may belong to the clock
      // process (line 9 at t=5ns) or to the blocking assignment on the same
      // line after the #10 delay (t=11ns).
      assert.equal(stop.reason, 'step');
      assert.equal(stop.file, tbFile.index);
      assert.ok(stop.time === 5000 || (stop.line === bpLine && stop.time === 11000), `unexpected step stop: ${JSON.stringify(stop)}`);
      assert.deepEqual(await s.conn.get('tb.d'), { kind: 'bits', bits: '00010001' });
      const exit = new Promise<{ time: number }>(resolveExit => s.conn.on('exit', resolveExit));
      await s.conn.cont();
      assert.deepEqual(await exit, { time: 31000 });
      assert.equal(await s.exited, 0);
    } finally {
      await s.dispose();
    }
  });

  await test('step over/into/out and call stack follow function/task scopes', async () => {
    const { dir: stepDir, tbLine: stepLine } = await workspace(STEP_TB);
    const s = await launch(stepDir);
    try {
      const tbFile = (await s.conn.files()).find(f => f.path.endsWith('tb.v'))!;
      await s.conn.setBreakpoint(tbFile.index, stepLine('x = 0;'));
      await s.conn.go();
      const bp = await s.conn.nextStop();
      assert.equal(bp.reason, 'breakpoint');
      assert.equal(bp.line, stepLine('x = 0;'));
      const topStack = await s.conn.stack();
      assert.ok(topStack.length >= 1, JSON.stringify(topStack));
      assert.equal(topStack[topStack.length - 1].scope, 'tb');
      assert.equal(topStack[topStack.length - 1].file, tbFile.index);
      assert.equal(topStack[topStack.length - 1].line, stepLine('x = 0;'));

      // Step over stays at the caller level across the function call.
      await s.conn.stepOver();
      const overFn = await s.conn.nextStop();
      assert.equal(overFn.reason, 'step');
      assert.equal(overFn.line, stepLine('x = add_one(x);'));
      assert.equal((await s.conn.stack()).length, topStack.length);

      // Step into enters the function body.
      await s.conn.stepInto();
      const inFn = await s.conn.nextStop();
      assert.equal(inFn.reason, 'step');
      assert.equal(inFn.line, stepLine('add_one = v + 1;'));
      const fnStack = await s.conn.stack();
      assert.ok(fnStack.length > topStack.length, JSON.stringify(fnStack));
      assert.ok(fnStack.some(frame => frame.scope.includes('add_one')), JSON.stringify(fnStack));
      assert.equal(fnStack[fnStack.length - 1].file, tbFile.index);
      assert.equal(fnStack[fnStack.length - 1].line, stepLine('add_one = v + 1;'));
      // Parent frame points at the call site line.
      assert.equal(fnStack[fnStack.length - 2].file, tbFile.index);
      assert.equal(fnStack[fnStack.length - 2].line, stepLine('x = add_one(x);'));

      // Step out returns to the caller and stops at the next statement.
      await s.conn.stepOut();
      const outFn = await s.conn.nextStop();
      assert.equal(outFn.reason, 'step');
      assert.equal(outFn.line, stepLine('    bump;'));
      assert.equal((await s.conn.stack()).length, topStack.length);

      // Step into a task, then step out back to $finish.
      await s.conn.stepInto();
      const inTask = await s.conn.nextStop();
      assert.equal(inTask.line, stepLine('x = x + 1;'));
      const taskStack = await s.conn.stack();
      assert.ok(taskStack.length > topStack.length, JSON.stringify(taskStack));
      assert.ok(taskStack.some(frame => frame.scope.includes('bump')), JSON.stringify(taskStack));
      assert.equal(taskStack[taskStack.length - 1].file, tbFile.index);
      assert.equal(taskStack[taskStack.length - 1].line, stepLine('x = x + 1;'));
      assert.equal(taskStack[taskStack.length - 2].line, stepLine('    bump;'));
      await s.conn.stepOut();
      const outTask = await s.conn.nextStop();
      assert.equal(outTask.line, stepLine('$finish;'));
      assert.equal((await s.conn.stack()).length, topStack.length);

      const exit = new Promise<{ time: number }>(resolveExit => s.conn.on('exit', resolveExit));
      await s.conn.cont();
      await exit;
      assert.equal(await s.exited, 0);
    } finally {
      await s.dispose();
    }
  });

  await test('pause while running, inspect and deposit, then quit while running', async () => {
    const { dir: pauseDir } = await workspace(PAUSE_TB);
    const s = await launch(pauseDir);
    try {
      await s.conn.files();
      await s.conn.tree();
      await s.conn.go();
      await s.conn.pause();
      const stop: StopEvent = await s.conn.nextStop(5000);
      assert.equal(stop.reason, 'pause');
      assert.ok(stop.file >= 0 && stop.line > 0 && stop.time > 0, `bad pause stop: ${JSON.stringify(stop)}`);
      const d = await s.conn.get('tb.d');
      assert.equal(d.kind, 'bits');
      await s.conn.set('deposit', '10100101', 'tb.d');
      assert.deepEqual(await s.conn.get('tb.d'), { kind: 'bits', bits: '10100101' });
      await s.conn.quit();
      assert.equal(await s.exited, 0);
    } finally {
      await s.dispose();
    }
  });

  await test('$stop pauses with reason stop and continuing reaches EXIT', async () => {
    const { dir: stopDir, tbLine: stopLine } = await workspace(STOP_TB);
    const s = await launch(stopDir);
    try {
      const tbFile = (await s.conn.files()).find(f => f.path.endsWith('tb.v'))!;
      await s.conn.go();
      const stop = await s.conn.nextStop();
      assert.equal(stop.reason, 'stop');
      assert.equal(stop.file, tbFile.index);
      assert.equal(stop.line, stopLine('$stop'));
      assert.equal(stop.time, 8000);
      assert.deepEqual(await s.conn.get('tb.d'), { kind: 'bits', bits: '01011010' });
      const exit = new Promise<{ time: number }>(resolveExit => s.conn.on('exit', resolveExit));
      await s.conn.cont();
      assert.deepEqual(await exit, { time: 13000 });
      assert.equal(await s.exited, 0);
    } finally {
      await s.dispose();
    }
  });

  await test('one-line loop breakpoint triggers on subsequent iterations', async () => {
    const { dir: loopDir, tbLine: loopLine } = await workspace(LOOP_TB);
    const s = await launch(loopDir);
    try {
      const tbFile = (await s.conn.files()).find(f => f.path.endsWith('tb.v'))!;
      const line = loopLine('for (i = 0; i < 3');
      await s.conn.setBreakpoint(tbFile.index, line);
      await s.conn.go();
      const first = await s.conn.nextStop();
      assert.equal(first.reason, 'breakpoint');
      assert.equal(first.line, line);
      assert.deepEqual(await s.conn.get('tb.x'), { kind: 'bits', bits: '00000000000000000000000000000000' });
      // Subsequent iterations of the single-line loop body must hit again.
      await s.conn.cont();
      const second = await s.conn.nextStop();
      assert.equal(second.reason, 'breakpoint');
      assert.equal(second.line, line);
      assert.deepEqual(await s.conn.get('tb.x'), { kind: 'bits', bits: '00000000000000000000000000000001' });
      await s.conn.cont();
      const third = await s.conn.nextStop();
      assert.equal(third.reason, 'breakpoint');
      assert.equal(third.line, line);
      assert.deepEqual(await s.conn.get('tb.x'), { kind: 'bits', bits: '00000000000000000000000000000010' });
      const exit = new Promise<{ time: number }>(resolveExit => s.conn.on('exit', resolveExit));
      await s.conn.cont();
      assert.deepEqual(await exit, { time: 0 });
      assert.equal(await s.exited, 0);
    } finally {
      await s.dispose();
    }
  });

  await test('multi-statement source line stops once and steps to the next line', async () => {
    const { dir: multiDir, tbLine: multiLine } = await workspace(MULTI_TB);
    const s = await launch(multiDir);
    try {
      const tbFile = (await s.conn.files()).find(f => f.path.endsWith('tb.v'))!;
      const multi = multiLine('a = 1; b = 2; c = 3;');
      const finish = multiLine('$finish');
      await s.conn.setBreakpoint(tbFile.index, multi);
      await s.conn.go();
      assert.equal((await s.conn.nextStop()).line, multi);
      // A breakpoint on a line with three statements must not re-stop at the
      // second/third statement marker on the same line.
      await s.conn.clearBreakpoints();
      const exit = new Promise<{ time: number }>(resolveExit => s.conn.on('exit', resolveExit));
      await s.conn.cont();
      await exit;
      assert.equal(await s.exited, 0);

      // Stepping from the multi-statement line advances to the next line.
      const s2 = await launch(multiDir);
      try {
        const files2 = await s2.conn.files();
        const tbFile2 = files2.find(f => f.path.endsWith('tb.v'))!;
        await s2.conn.setBreakpoint(tbFile2.index, multi);
        await s2.conn.go();
        assert.equal((await s2.conn.nextStop()).line, multi);
        await s2.conn.clearBreakpoints();
        await s2.conn.stepOver();
        const step = await s2.conn.nextStop();
        assert.equal(step.reason, 'step');
        assert.equal(step.line, finish);
        await s2.conn.cont();
        await s2.exited;
      } finally {
        await s2.dispose();
      }
    } finally {
      await s.dispose();
    }
  });

  await test('watchpoints pause when a watched signal changes', async () => {
    const { dir: watchDir, tbLine: watchLine } = await workspace(WATCH_TB);
    const s = await launch(watchDir);
    try {
      const tbFile = (await s.conn.files()).find(f => f.path.endsWith('tb.v'))!;
      await s.conn.setBreakpoint(tbFile.index, watchLine('#5 x = 1;'));
      await s.conn.go();
      const bp = await s.conn.nextStop();
      assert.equal(bp.reason, 'breakpoint');
      assert.equal(bp.time, 0);
      // Register the watchpoint after x=0 has been applied; the next change
      // (x becomes 1 at 5ns) must stop the simulation.
      await s.conn.watch('tb.x');
      assert.deepEqual(await s.conn.listWatchpoints(), ['tb.x']);
      assert.deepEqual(await s.conn.get('tb.x'), { kind: 'bits', bits: '00000000000000000000000000000000' });
      await s.conn.clearBreakpoints();
      await s.conn.cont();
      const stop = await s.conn.nextStop();
      assert.equal(stop.reason, 'watchpoint');
      assert.equal(stop.detail, 'tb.x');
      assert.equal(stop.time, 5000);
      assert.equal(stop.file, tbFile.index);
      assert.deepEqual(await s.conn.get('tb.x'), { kind: 'bits', bits: '00000000000000000000000000000001' });
      // Unwatch: the next change (x=2) must not stop.
      await s.conn.unwatch('tb.x');
      assert.deepEqual(await s.conn.listWatchpoints(), []);
      const exit = new Promise<{ time: number }>(resolveExit => s.conn.on('exit', resolveExit));
      await s.conn.cont();
      assert.deepEqual(await exit, { time: 15000 });
      assert.equal(await s.exited, 0);
    } finally {
      await s.dispose();
    }
  });

  await test('STEPCYCLE stops on matching clock edges', async () => {
    const { dir: cycleDir, tbLine: cycleLine } = await workspace(CYCLE_TB);
    const s = await launch(cycleDir);
    try {
      const tbFile = (await s.conn.files()).find(f => f.path.endsWith('tb.v'))!;
      await s.conn.setBreakpoint(tbFile.index, cycleLine('#2 d = 8\'h55;'));
      await s.conn.go();
      const bp = await s.conn.nextStop();
      assert.equal(bp.reason, 'breakpoint');
      assert.equal(bp.time, 0);
      await s.conn.clearBreakpoints();

      await s.conn.stepCycle('tb.clk', 'posedge', 1);
      const pos = await s.conn.nextStop();
      assert.equal(pos.reason, 'cycle');
      assert.equal(pos.detail, 'tb.clk');
      assert.equal(pos.time, 5000);
      assert.deepEqual(await s.conn.get('tb.clk'), { kind: 'bits', bits: '1' });

      await s.conn.stepCycle('tb.clk', 'negedge', 1);
      const neg = await s.conn.nextStop();
      assert.equal(neg.reason, 'cycle');
      assert.equal(neg.detail, 'tb.clk');
      assert.equal(neg.time, 10000);
      assert.deepEqual(await s.conn.get('tb.clk'), { kind: 'bits', bits: '0' });

      // Two arbitrary edges from clk=0 at 10ns: 15ns (1), 20ns (0).
      await s.conn.stepCycle('tb.clk', 'any', 2);
      const two = await s.conn.nextStop();
      assert.equal(two.reason, 'cycle');
      assert.equal(two.time, 20000);
      assert.deepEqual(await s.conn.get('tb.clk'), { kind: 'bits', bits: '0' });

      await assert.rejects(s.conn.stepCycle('tb.d', 'posedge', 1), /must be 1 bit/);
      const exit = new Promise<{ time: number }>(resolveExit => s.conn.on('exit', resolveExit));
      await s.conn.cont();
      await exit;
      assert.equal(await s.exited, 0);
    } finally {
      await s.dispose();
    }
  });

  await test('automatic VCD probe dumps the testbench hierarchy without editing it', async () => {
    const { dir: vcdDir } = await workspace(TB);
    const probePath = join(vcdDir, 'ivstudio_vcd_probe.v');
    const vcdPath = 'auto.vcd';
    await writeFile(probePath, vcdProbeSource({ top: 'tb', vcdPath }));
    assert.deepEqual(vcdProbeArgs('tb'), ['-s', 'tb', '-s', VCD_PROBE_MODULE]);
    await compile(vcdDir, ['tb.v', 'dut.v', probePath], vcdProbeArgs('tb'));
    const { code, output } = await runToCompletion(vcdDir);
    assert.equal(code, 0, output);
    const { readFile } = await import('node:fs/promises');
    const vcd = await readFile(join(vcdDir, vcdPath), 'utf8');
    assert.match(vcd, /\$scope module tb \$end/);
    assert.match(vcd, /\$scope module u \$end/);
    assert.match(vcd, /\$var reg 8 \S+ d \[7:0\] \$end/);
    assert.match(vcd, /\$var reg 8 \S+ q \[7:0\] \$end/);
    // The testbench's own $dumpfile/$dumpvars calls must not appear in the
    // probe design; vvp reports a warning only if both dump at time 0.
    assert.doesNotMatch(output, /\$dumpvars ignored/);
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error('Failed tests:', failures.join(', '));
    process.exitCode = 1;
  }
}

await main();
for (const dir of dirs) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
