/*
 * Integration tests for SimSession (main-process simulation pipeline):
 * compile in overlay, auto VCD probe, debug server, breakpoints, signal
 * access, VCD streaming, user $dumpfile detection and diagnostics.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SimSession } from '../src/app/sim-session';
import { loadProject } from '../src/app/project';
import { resolveToolchain } from '../src/app/toolchain';
import { VcdParser } from '../src/app/vcd';
import type { ProjectData, SimEvent } from '../src/app/protocol';

const root = process.cwd();
const prefix = process.env.IVSTUDIO_IVL_PREFIX ?? path.join(root, 'vendor/iverilog/out');
const toolchain = resolveToolchain(root, undefined);
if (!existsSync(path.join(prefix, 'bin/vvp' + (process.platform === 'win32' ? '.exe' : '')))) {
  console.error(`Patched Icarus Verilog not found under ${prefix}. Run "npm run ivdbg:build" first.`);
  process.exit(1);
}
if (!toolchain.iverilog || !toolchain.vvp) {
  console.error('resolveToolchain did not find iverilog/vvp');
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

interface EventLog {
  events: SimEvent[];
  waitFor(predicate: (event: SimEvent) => boolean, timeoutMs?: number): Promise<SimEvent>;
}

function makeLog(): EventLog {
  const events: SimEvent[] = [];
  const waiters: { predicate: (event: SimEvent) => boolean; resolve: (event: SimEvent) => void }[] = [];
  const log: EventLog = {
    events,
    waitFor(predicate, timeoutMs = 15000) {
      const existing = events.find(predicate);
      if (existing) return Promise.resolve(existing);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          const index = waiters.findIndex(w => w.predicate === predicate);
          if (index >= 0) waiters.splice(index, 1);
          reject(new Error(`timeout waiting for event; got:\n${events.map(e => JSON.stringify(e)).join('\n')}`));
        }, timeoutMs);
        waiters.push({
          predicate,
          resolve: event => { clearTimeout(timer); resolve(event); },
        });
      });
    },
  };
  const originalPush = events.push.bind(events);
  events.push = (...items: SimEvent[]) => {
    const length = originalPush(...items);
    for (const item of items) {
      for (let i = waiters.length - 1; i >= 0; i -= 1) {
        if (waiters[i].predicate(item)) {
          const [waiter] = waiters.splice(i, 1);
          waiter.resolve(item);
        }
      }
    }
    return length;
  };
  return log;
}

async function readAllVcd(session: SimSession): Promise<string> {
  let offset = 0;
  let text = '';
  for (let i = 0; i < 1000; i += 1) {
    const chunk = await session.readVcd(offset);
    text += chunk.text;
    offset = chunk.offset;
    if (chunk.eof) break;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  return text;
}

const COUNTER_V = `module counter(input clk, input rst_n, input en, output reg [7:0] count);
  always @(posedge clk or negedge rst_n)
    if (!rst_n) count <= 8'd0;
    else if (en) count <= count + 8'd1;
endmodule
`;

const TB_V = `\`timescale 1ns/1ps
module tb;
  reg clk = 0;
  reg rst_n = 0;
  reg en = 0;
  wire [7:0] count;
  counter dut(.clk(clk), .rst_n(rst_n), .en(en), .count(count));
  always #5 clk = ~clk;
  initial begin
    #12 rst_n = 1;
    #8 en = 1;
    #100 en = 0;
    #20 $finish;
  end
endmodule
`;

const TB_USER_DUMP = `\`timescale 1ns/1ps
module tb;
  reg clk = 0;
  reg rst_n = 0;
  reg en = 0;
  wire [7:0] count;
  counter dut(.clk(clk), .rst_n(rst_n), .en(en), .count(count));
  always #5 clk = ~clk;
  initial begin
    $dumpfile("custom.vcd");
    $dumpvars(0, tb);
    #12 rst_n = 1;
    #20 $finish;
  end
endmodule
`;

async function makeProject(files: Record<string, string>, config?: Partial<ProjectData['config']>): Promise<{ dir: string; project: ProjectData }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-session-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, text);
  }
  const loaded = await loadProject(dir);
  const project: ProjectData = {
    ...loaded,
    config: { ...loaded.config, ...config },
  };
  return { dir, project };
}

function lineOf(source: string, needle: string): number {
  const index = source.split('\n').findIndex(line => line.includes(needle));
  assert.ok(index >= 0, `needle not found: ${needle}`);
  return index + 1;
}

async function main(): Promise<void> {
  await test('RTL simulation: breakpoint, signal access, auto VCD, exit', async () => {
    const { dir, project } = await makeProject({ 'rtl/counter.v': COUNTER_V, 'tb/tb.v': TB_V });
    const log = makeLog();
    const session = new SimSession(project, toolchain.iverilog, toolchain.vvp, event => { log.events.push(event); });
    try {
      const bpLine = lineOf(TB_V, 'en = 1;');
      const result = await session.start({ buffers: [], breakpoints: [{ file: 'tb/tb.v', line: bpLine }] });
      assert.equal(result.ok, true, result.error + '\n' + (result.log ?? ''));
      assert.equal(result.note, undefined);

      const stopEvent = await log.waitFor(e => e.type === 'stop');
      assert.ok(stopEvent.type === 'stop');
      assert.deepEqual(stopEvent.stop, { reason: 'breakpoint', file: 'tb/tb.v', line: bpLine, time: 12000 });

      const stack = await session.getCallStack();
      assert.ok(stack.length >= 1, JSON.stringify(stack));
      assert.equal(stack[stack.length - 1].scope, 'tb');
      assert.equal(stack[stack.length - 1].file, 'tb/tb.v');
      assert.equal(stack[stack.length - 1].line, bpLine);

      const tree = session.getTree();
      assert.ok(tree, 'tree should be available');
      const varNames = tree!.vars.map(v => v.name);
      assert.ok(varNames.includes('tb.en'));
      assert.ok(varNames.includes('tb.dut.count'));
      assert.ok(tree!.ports.some(p => p.scope === 'tb.dut' && p.name === 'en' && p.direction === 'input'));
      const mappedTree = tree!; // keep TS happy

      const values = await session.getValues(['tb.en', 'tb.rst_n', 'tb.dut.count']);
      assert.equal(values['tb.en'], '0');
      assert.equal(values['tb.rst_n'], '1');
      assert.equal(values['tb.dut.count']!.length, 8);

      const deposit = await session.setSignal('deposit', 'tb.en', '1');
      assert.deepEqual(deposit, { ok: true });
      assert.equal((await session.getValues(['tb.en']))['tb.en'], '1');
      const badWidth = await session.setSignal('deposit', 'tb.en', '11');
      assert.equal(badWidth.ok, false);
      assert.match(badWidth.error ?? '', /width mismatch/);
      const missing = await session.getValues(['tb.no_such_signal']);
      assert.equal(missing['tb.no_such_signal'], null);
      void mappedTree;

      // The breakpoint is on a line with a delay and a blocking assignment;
      // Icarus emits a marker for both. Remove the breakpoint while stopped
      // (this also tests updating breakpoints from the stopped state).
      await session.setBreakpoints([]);
      const resumed = await session.continueRun();
      assert.equal(resumed, true);
      await log.waitFor(e => e.type === 'exit');
      assert.equal(session.state, 'exited');

      const vcd = await readAllVcd(session);
      const parser = new VcdParser();
      parser.append(vcd);
      parser.finish();
      assert.equal(parser.data.timescalePs, 1);
      assert.equal(parser.data.varByPath.has('tb.clk'), true);
      assert.equal(parser.data.varByPath.has('tb.en'), true);
      assert.equal(parser.data.varByPath.has('tb.dut.count'), true);
      assert.ok(parser.data.maxTime >= 12000, `maxTime=${parser.data.maxTime}`);
      // After the breakpoint (t=12ns) the testbench sets en=1 at t=20ns.
      const en = parser.data.varByPath.get('tb.en')!;
      const { valueAtTime } = await import('../src/app/vcd');
      assert.equal(valueAtTime(parser.data, en, 0), '0');
      assert.equal(valueAtTime(parser.data, en, 25000), '1');
    } finally {
      await session.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('conditional breakpoints and logpoints evaluate signals and auto-continue', async () => {
    const { dir, project } = await makeProject({ 'rtl/counter.v': COUNTER_V, 'tb/tb.v': TB_V });
    try {
      const bpLine = lineOf(TB_V, 'en = 1;');
      // True condition stops at the line.
      {
        const log = makeLog();
        const session = new SimSession(project, toolchain.iverilog, toolchain.vvp, event => { log.events.push(event); });
        try {
          const result = await session.start({
            buffers: [],
            breakpoints: [{ file: 'tb/tb.v', line: bpLine, condition: 'tb.en == 0 && tb.rst_n == 1' }],
          });
          assert.equal(result.ok, true, result.error);
          const stop = await log.waitFor(e => e.type === 'stop');
          assert.ok(stop.type === 'stop' && stop.stop.line === bpLine);
          await session.setBreakpoints([]);
          await session.continueRun();
          await log.waitFor(e => e.type === 'exit');
        } finally {
          await session.dispose();
        }
      }
      // False condition auto-continues to exit without a stop event.
      {
        const log = makeLog();
        const session = new SimSession(project, toolchain.iverilog, toolchain.vvp, event => { log.events.push(event); });
        try {
          const result = await session.start({
            buffers: [],
            breakpoints: [{ file: 'tb/tb.v', line: bpLine, condition: 'tb.en == 1' }],
          });
          assert.equal(result.ok, true, result.error);
          await log.waitFor(e => e.type === 'exit');
          assert.equal(log.events.some(e => e.type === 'stop'), false, JSON.stringify(log.events));
        } finally {
          await session.dispose();
        }
      }
      // Logpoint logs placeholders and auto-continues.
      {
        const log = makeLog();
        const session = new SimSession(project, toolchain.iverilog, toolchain.vvp, event => { log.events.push(event); });
        try {
          const result = await session.start({
            buffers: [],
            breakpoints: [{
              file: 'tb/tb.v', line: bpLine,
              condition: 'tb.en == 0',
              logMessage: 'hit en={tb.en:hex} rst={tb.rst_n:dec}',
            }],
          });
          assert.equal(result.ok, true, result.error);
          await log.waitFor(e => e.type === 'exit');
          assert.equal(log.events.some(e => e.type === 'stop'), false, JSON.stringify(log.events));
          const output = log.events.filter(e => e.type === 'output').map(e => (e as Extract<SimEvent, { type: 'output' }>).text).join('');
          assert.match(output, /\[日志点\] tb\/tb\.v:\d+ hit en=0 rst=1/);
        } finally {
          await session.dispose();
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('watchpoints pause on signal change, honor conditions, and auto-continue when false', async () => {
    const { dir, project } = await makeProject({ 'rtl/counter.v': COUNTER_V, 'tb/tb.v': TB_V });
    try {
      // Condition true: stop when count becomes 3.
      {
        const log = makeLog();
        const session = new SimSession(project, toolchain.iverilog, toolchain.vvp, event => { log.events.push(event); });
        try {
          const result = await session.start({
            buffers: [], breakpoints: [],
            watchpoints: [{ name: 'tb.dut.count', condition: 'tb.dut.count == 3' }],
          });
          assert.equal(result.ok, true, result.error + '\n' + (result.log ?? ''));
          const stop = await log.waitFor(e => e.type === 'stop');
          assert.ok(stop.type === 'stop');
          assert.equal(stop.stop.reason, 'watchpoint');
          assert.equal(stop.stop.detail, 'tb.dut.count');
          assert.equal(stop.stop.time, 45000);
          const values = await session.getValues(['tb.dut.count']);
          assert.equal(values['tb.dut.count'], '00000011');
          const output = log.events.filter(e => e.type === 'output').map(e => (e as Extract<SimEvent, { type: 'output' }>).text).join('');
          assert.match(output, /\[观察点\] tb\.dut\.count = 00000011/);
          await session.setWatchpoints([]);
          await session.continueRun();
          await log.waitFor(e => e.type === 'exit');
        } finally {
          await session.dispose();
        }
      }
      // Condition false: the watched signal changes, but no stop event is emitted.
      {
        const log = makeLog();
        const session = new SimSession(project, toolchain.iverilog, toolchain.vvp, event => { log.events.push(event); });
        try {
          const result = await session.start({
            buffers: [], breakpoints: [],
            watchpoints: [{ name: 'tb.dut.count', condition: "tb.dut.count == 8'hFF" }],
          });
          assert.equal(result.ok, true, result.error);
          await log.waitFor(e => e.type === 'exit');
          assert.equal(log.events.some(e => e.type === 'stop'), false, JSON.stringify(log.events));
        } finally {
          await session.dispose();
        }
      }
      // Watchpoint added while paused observes the next change from the current value.
      {
        const log = makeLog();
        const session = new SimSession(project, toolchain.iverilog, toolchain.vvp, event => { log.events.push(event); });
        try {
          const bpLine = lineOf(TB_V, 'en = 1;');
          const result = await session.start({ buffers: [], breakpoints: [{ file: 'tb/tb.v', line: bpLine }] });
          assert.equal(result.ok, true, result.error);
          const bpStop = await log.waitFor(e => e.type === 'stop');
          assert.ok(bpStop.type === 'stop' && bpStop.stop.reason === 'breakpoint');
          await session.setWatchpoints([{ name: 'tb.dut.count' }]);
          await session.setBreakpoints([]);
          await session.continueRun();
          const stop = await log.waitFor(e => e.type === 'stop' && e.stop.reason === 'watchpoint');
          assert.ok(stop.type === 'stop');
          assert.equal(stop.stop.detail, 'tb.dut.count');
          assert.ok(stop.stop.time >= 25000, JSON.stringify(stop.stop));
          const values = await session.getValues(['tb.dut.count']);
          assert.notEqual(values['tb.dut.count'], '00000000');
          await session.setWatchpoints([]);
          await session.continueRun();
          await log.waitFor(e => e.type === 'exit');
        } finally {
          await session.dispose();
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('clock cycle stepping stops at matching posedge/negedge from a paused session', async () => {
    const { dir, project } = await makeProject({ 'rtl/counter.v': COUNTER_V, 'tb/tb.v': TB_V });
    const log = makeLog();
    const session = new SimSession(project, toolchain.iverilog, toolchain.vvp, event => { log.events.push(event); });
    try {
      const bpLine = lineOf(TB_V, 'en = 1;');
      const result = await session.start({ buffers: [], breakpoints: [{ file: 'tb/tb.v', line: bpLine }] });
      assert.equal(result.ok, true, result.error + '\n' + (result.log ?? ''));
      await log.waitFor(e => e.type === 'stop');
      await session.setBreakpoints([]);
      assert.equal(await session.stepCycle('tb.clk', 'posedge', 1), true);
      const pos = await log.waitFor(e => e.type === 'stop' && e.stop.reason === 'cycle');
      assert.ok(pos.type === 'stop');
      assert.equal(pos.stop.detail, 'tb.clk');
      assert.equal(pos.stop.time, 15000);
      const values = await session.getValues(['tb.clk']);
      assert.equal(values['tb.clk'], '1');

      assert.equal(await session.stepCycle('tb.clk', 'negedge', 1), true);
      const neg = await log.waitFor(e => e.type === 'stop' && e.stop.reason === 'cycle' && e.stop.time === 20000);
      assert.ok(neg.type === 'stop');
      assert.equal(neg.stop.detail, 'tb.clk');
      assert.equal((await session.getValues(['tb.clk']))['tb.clk'], '0');

      await session.continueRun();
      await log.waitFor(e => e.type === 'exit');
    } finally {
      await session.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('unrelated testbench files with $dumpvars do not disable automatic VCD for the top TB', async () => {
    const OTHER_TB = `\`timescale 1ns/1ps
module other_tb;
  initial begin
    $dumpfile("other.vcd");
    $dumpvars(0, other_tb);
    #1 $finish;
  end
endmodule
`;
    const { dir, project } = await makeProject(
      { 'rtl/counter.v': COUNTER_V, 'tb/tb.v': TB_V, 'tb/other_tb.v': OTHER_TB },
      { top: 'tb' },
    );
    const log = makeLog();
    const session = new SimSession(project, toolchain.iverilog, toolchain.vvp, event => { log.events.push(event); });
    try {
      const result = await session.start({ buffers: [], breakpoints: [] });
      assert.equal(result.ok, true, result.error + '\n' + (result.log ?? ''));
      // Only tb.v declares the simulation top, and it has no $dumpvars -> probe is used.
      assert.equal(result.note, undefined);
      await log.waitFor(e => e.type === 'exit');
      const vcd = await readAllVcd(session);
      assert.match(vcd, /\$scope module tb \$end/);
      assert.match(vcd, /\$var reg 1 \S+ en \$end/);
    } finally {
      await session.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('simulation uses testbench own $dumpfile and $dumpvars instead of a probe', async () => {
    const { dir, project } = await makeProject({ 'rtl/counter.v': COUNTER_V, 'tb/tb.v': TB_USER_DUMP });
    const log = makeLog();
    const session = new SimSession(project, toolchain.iverilog, toolchain.vvp, event => { log.events.push(event); });
    try {
      const result = await session.start({ buffers: [], breakpoints: [] });
      assert.equal(result.ok, true, result.error + '\n' + (result.log ?? ''));
      assert.match(result.note ?? '', /custom\.vcd/);
      await log.waitFor(e => e.type === 'exit');
      const vcd = await readAllVcd(session);
      assert.match(vcd, /\$scope module tb \$end/);
    } finally {
      await session.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('unsaved buffers override disk content; compile errors map to project files', async () => {
    const { dir, project } = await makeProject({ 'rtl/counter.v': COUNTER_V, 'tb/tb.v': TB_V });
    try {
      const brokenProject: ProjectData = { ...project, config: { ...project.config, autoVcd: false } };
      const log = makeLog();
      const session = new SimSession(brokenProject, toolchain.iverilog, toolchain.vvp, event => { log.events.push(event); });
      try {
        const brokenTb = TB_V.replace('endmodule', '  wire broken = ;\nendmodule');
        const result = await session.start({
          buffers: [{ path: 'tb/tb.v', text: brokenTb }],
          breakpoints: [],
        });
        assert.equal(result.ok, false);
        assert.ok(result.diagnostics && result.diagnostics.length > 0, 'expected diagnostics');
        assert.ok(result.diagnostics!.some(d => d.severity === 'error' && d.file === 'tb/tb.v'), JSON.stringify(result.diagnostics));
        assert.equal(log.events.some(e => e.type === 'exit'), false);
        await log.waitFor(e => e.type === 'state' && e.state === 'error');
      } finally {
        await session.dispose();
      }

      // Fixing the buffer makes the same project compile; unsaved edit is used.
      const log2 = makeLog();
      const session2 = new SimSession({ ...project, config: { ...project.config, autoVcd: false } }, toolchain.iverilog, toolchain.vvp, event => { log2.events.push(event); });
      try {
        const fixedTb = TB_V.replace('#20 $finish;', '#5 $finish;');
        const result2 = await session2.start({ buffers: [{ path: 'tb/tb.v', text: fixedTb }], breakpoints: [] });
        assert.equal(result2.ok, true, result2.error + '\n' + (result2.log ?? ''));
        const exit = await log2.waitFor(e => e.type === 'exit');
        assert.ok(exit.type === 'exit');
        assert.equal(exit.code, 0);
      } finally {
        await session2.dispose();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) {
    console.error('Failed tests:', failures.join(', '));
    process.exitCode = 1;
  }
}

await main();
