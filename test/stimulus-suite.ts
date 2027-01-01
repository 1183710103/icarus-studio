/*
 * Tests for TB-less stimulus model, generated testbench, port extraction via
 * the patched debug server, and SimSession with extra generated sources.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  coerceStimulus, defaultStimulus, defaultTbModuleName, formatNs, generateTestbench,
  isClockPort, resetPolarity, uniqueTbModuleName, validateStimulus, type Stimulus,
} from '../src/app/stimulus';
import { extractTopPorts } from '../src/app/ports';
import { loadProject } from '../src/app/project';
import { SimSession } from '../src/app/sim-session';
import { VcdParser, valueAtTime } from '../src/app/vcd';
import type { PortInfo, ProjectData, SimEvent } from '../src/app/protocol';

const root = process.cwd();
const exe = process.platform === 'win32' ? '.exe' : '';
const vvpPath = path.join(root, 'vendor/iverilog/out/bin/vvp' + exe);
const iverilogPath = path.join(root, 'vendor/iverilog/out/bin/iverilog' + exe);
if (!existsSync(vvpPath) || !existsSync(iverilogPath)) {
  console.error('Patched Icarus Verilog not found under vendor/iverilog/out. Run "npm run ivdbg:build" first.');
  process.exit(1);
}
let passed = 0;
const failures: string[] = [];
async function test(name: string, fn: () => Promise<void> | void): Promise<void> {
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

const ADDER_V = `module adder (
    input  wire       clk,
    input  wire       rst_n,
    input  wire [7:0] a,
    input  wire [7:0] b,
    output reg  [8:0] sum
);
    always @(posedge clk or negedge rst_n) begin
        if (!rst_n) sum <= 9'd0;
        else sum <= a + b;
    end
endmodule
`;

const PORTS: PortInfo[] = [
  { name: 'clk', direction: 'input', width: 1, msb: 0, lsb: 0 },
  { name: 'rst_n', direction: 'input', width: 1, msb: 0, lsb: 0 },
  { name: 'a', direction: 'input', width: 8, msb: 7, lsb: 0 },
  { name: 'b', direction: 'input', width: 8, msb: 7, lsb: 0 },
  { name: 'sum', direction: 'output', width: 9, msb: 8, lsb: 0 },
];

async function makeProject(files: Record<string, string> = { 'adder.v': ADDER_V }): Promise<{ dir: string; project: ProjectData }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-stim-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await import('node:fs/promises').then(fs => fs.mkdir(path.dirname(abs), { recursive: true }));
    await writeFile(abs, text);
  }
  const project = await loadProject(dir);
  return { dir, project };
}

async function main(): Promise<void> {
  await test('default stimulus: clock / reset / bus detection and serialization coercion', () => {
    assert.equal(isClockPort('clk', 1), true);
    assert.equal(isClockPort('sys_clk', 1), true);
    assert.equal(isClockPort('clock_50', 1), true);
    assert.equal(isClockPort('clk', 2), false);
    assert.equal(isClockPort('data', 1), false);
    assert.equal(resetPolarity('rst_n', 1), 'low');
    assert.equal(resetPolarity('reset', 1), 'high');
    assert.equal(resetPolarity('nrst', 1), 'low');
    assert.equal(resetPolarity('data', 1), undefined);

    const s = defaultStimulus('adder', PORTS);
    assert.equal(s.version, 1);
    assert.equal(s.stopTime, 100);
    assert.deepEqual(s.signals.clk, { kind: 'clock', period: 10, duty: 50, phase: 0, initial: '0' });
    assert.deepEqual(s.signals.rst_n, {
      kind: 'timeline', events: [{ time: 0, value: '0' }, { time: 20, value: '1' }],
    });
    assert.deepEqual(s.signals.a, { kind: 'timeline', events: [{ time: 0, value: '00000000' }] });
    assert.equal('sum' in s.signals, false);
    assert.deepEqual(validateStimulus(s, PORTS), []);
    assert.equal(formatNs(5), '5');
    assert.equal(formatNs(0.5), '0.5');
    assert.equal(formatNs(0.0004), '0');
    assert.equal(formatNs(1.23456), '1.235');

    // Coerce an arbitrary file: missing signals get defaults, bad fields replaced.
    const merged = coerceStimulus({
      stopTime: 200,
      signals: { a: { kind: 'timeline', events: [{ time: 0, value: '00000010' }, { time: 30, value: '00000011' }] }, clk: { kind: 'clock', period: 20, duty: 25, phase: 1, initial: '1' } },
    }, 'adder', PORTS);
    assert.equal(merged.stopTime, 200);
    assert.equal(merged.signals.a.kind, 'timeline');
    assert.deepEqual(merged.signals.clk, { kind: 'clock', period: 20, duty: 25, phase: 1, initial: '1' });
    assert.ok(merged.signals.rst_n.kind === 'timeline');
    assert.deepEqual(validateStimulus(merged, PORTS), []);
    assert.equal(uniqueTbModuleName('adder', []), 'iv_tb_adder');
    assert.equal(uniqueTbModuleName('adder', ['iv_tb_adder']), 'iv_tb_adder_2');
  });

  await test('validation reports clock, timeline, width and stop-time problems', () => {
    const base = defaultStimulus('adder', PORTS);
    const bad: Stimulus = JSON.parse(JSON.stringify(base));
    bad.signals.clk = { kind: 'clock', period: 0.001, duty: 50, phase: 0, initial: '0' };
    (bad.signals.a as { events: { time: number; value: string }[] }).events = [
      { time: 0, value: '0000000' },
      { time: 10, value: '00000000' },
      { time: 10, value: '00000001' },
      { time: 200, value: '00000010' },
    ];
    const errors = validateStimulus(bad, PORTS);
    assert.ok(errors.some(e => e.includes('时钟「clk」周期')), errors.join('\n'));
    assert.ok(errors.some(e => e.includes('位数') || e.includes('必须是 8 位') || e.includes('二进制')), errors.join('\n'));
    assert.ok(errors.some(e => e.includes('重复事件')), errors.join('\n'));
    assert.ok(errors.some(e => e.includes('超过结束时间')), errors.join('\n'));
    const noZero = JSON.parse(JSON.stringify(base)) as Stimulus;
    (noZero.signals.b as { events: { time: number; value: string }[] }).events = [{ time: 5, value: '00000000' }];
    assert.ok(validateStimulus(noZero, PORTS).some(e => e.includes('时间 0')));
    const missing: Stimulus = JSON.parse(JSON.stringify(base));
    delete missing.signals.a;
    assert.ok(validateStimulus(missing, PORTS).some(e => e.includes('缺少输入端口')));
  });

  await test('generated testbench compiles and runs standalone with Icarus (Verilog-2005)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-tbgen-'));
    try {
      const stimulus = defaultStimulus('adder', PORTS);
      (stimulus.signals.a as { events: { time: number; value: string }[] }).events = [
        { time: 0, value: '00000001' },
        { time: 30, value: '00000010' },
        { time: 50, value: '00000011' },
      ];
      (stimulus.signals.b as { events: { time: number; value: string }[] }).events = [
        { time: 0, value: '00000001' },
        { time: 40, value: '00000100' },
      ];
      stimulus.stopTime = 80;
      const tb = generateTestbench(stimulus, PORTS);
      assert.equal(tb.moduleName, 'iv_tb_adder');
      assert.equal(tb.vcdFile, 'iv_tb_adder.vcd');
      assert.match(tb.source, /^`timescale 1ns\/1ps/);
      assert.match(tb.source, /module iv_tb_adder;/);
      assert.match(tb.source, /reg \[7:0\] a;/);
      assert.match(tb.source, /wire \[8:0\] sum;/);
      assert.match(tb.source, /adder dut \(/);
      assert.match(tb.source, /\.sum\(sum\)/);
      assert.match(tb.source, /\$dumpfile\("iv_tb_adder\.vcd"\);/);
      assert.match(tb.source, /\$dumpvars\(0, iv_tb_adder\);/);
      assert.match(tb.source, /#20;\n    rst_n = 1'b1;/);
      assert.match(tb.source, /#10;\n    a = 8'b00000010;/);
      assert.match(tb.source, /#10;\n    b = 8'b00000100;/);
      assert.match(tb.source, /#10;\n    a = 8'b00000011;/);
      assert.match(tb.source, /#30 \$finish;/);
      await writeFile(path.join(dir, 'adder.v'), ADDER_V);
      await writeFile(path.join(dir, 'tb.v'), tb.source);
      const compiled = spawnSync(iverilogPath, ['-g2005', '-s', 'iv_tb_adder', '-o', 'sim.vvp', 'adder.v', 'tb.v'], { cwd: dir, encoding: 'utf8' });
      assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
      const run = spawnSync(vvpPath, ['sim.vvp'], { cwd: dir, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      const vcdText = await readFile(path.join(dir, 'iv_tb_adder.vcd'), 'utf8');
      assert.match(vcdText, /\$scope module iv_tb_adder \$end/);
      assert.match(vcdText, /\$scope module dut \$end/);
      const parser = new VcdParser();
      parser.append(vcdText);
      parser.finish();
      const ps = parser.data.timescalePs;
      const ticksAt = (ns: number) => (ns * 1000) / ps;
      const aVar = parser.data.varByPath.get('iv_tb_adder.a');
      const clkVar = parser.data.varByPath.get('iv_tb_adder.clk');
      assert.ok(aVar && clkVar, [...parser.data.varByPath.keys()].join(','));
      assert.equal(valueAtTime(parser.data, aVar!, ticksAt(0)), '00000001');
      assert.equal(valueAtTime(parser.data, aVar!, ticksAt(35)), '00000010');
      assert.equal(valueAtTime(parser.data, aVar!, ticksAt(60)), '00000011');
      // Clock: 10 ns period, rising edges at 5, 15, 25...; high at 10 ns.
      assert.equal(valueAtTime(parser.data, clkVar!, ticksAt(0)), '0');
      assert.equal(valueAtTime(parser.data, clkVar!, ticksAt(6)), '1');
      assert.equal(valueAtTime(parser.data, clkVar!, ticksAt(11)), '0');
      assert.ok(parser.data.maxTime * ps >= 80000, `maxTimePs=${parser.data.maxTime * ps}`);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('extractTopPorts reads ports from unsaved buffers through the debug server', async () => {
    const { dir, project } = await makeProject();
    try {
      const ports = await extractTopPorts({
        iverilogPath, vvpPath, projectRoot: dir, config: project.config,
        verilogFiles: project.verilogFiles, top: 'adder', buffers: [],
      });
      assert.deepEqual(ports.map(p => [p.name, p.direction, p.width, p.msb, p.lsb]), [
        ['clk', 'input', 1, 0, 0],
        ['rst_n', 'input', 1, 0, 0],
        ['a', 'input', 8, 7, 0],
        ['b', 'input', 8, 7, 0],
        ['sum', 'output', 9, 8, 0],
      ]);
      // Unsaved edit: add a new input port and widen b.
      const edited = ADDER_V.replace('input  wire [7:0] b,', 'input  wire [7:0] b,\n    input  wire       en,');
      const ports2 = await extractTopPorts({
        iverilogPath, vvpPath, projectRoot: dir, config: project.config,
        verilogFiles: project.verilogFiles, top: 'adder', buffers: [{ path: 'adder.v', text: edited }],
      });
      assert.deepEqual(ports2.map(p => p.name), ['clk', 'rst_n', 'a', 'b', 'en', 'sum']);
      assert.equal(ports2.find(p => p.name === 'en')?.direction, 'input');
      await assert.rejects(() => extractTopPorts({
        iverilogPath, vvpPath, projectRoot: dir, config: project.config,
        verilogFiles: project.verilogFiles, top: 'missing', buffers: [],
      }), /编译顶层模块/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('SimSession generates an auto testbench via extraSources/topOverride without a TB file', async () => {
    const { dir, project } = await makeProject();
    try {
      const ports = await extractTopPorts({
        iverilogPath, vvpPath, projectRoot: dir, config: project.config,
        verilogFiles: project.verilogFiles, top: 'adder', buffers: [],
      });
      const stimulus = defaultStimulus('adder', ports);
      (stimulus.signals.a as { events: { time: number; value: string }[] }).events = [
        { time: 0, value: '00000001' }, { time: 30, value: '00000010' },
      ];
      stimulus.stopTime = 60;
      const tb = generateTestbench(stimulus, ports);
      let session: SimSession;
      const events: SimEvent[] = [];
      session = new SimSession(project, iverilogPath, vvpPath, event => { events.push(event); });
      try {
        const result = await session.start({
          buffers: [], breakpoints: [],
          extraSources: [{ path: '.ivstudio_tb.v', text: tb.source }],
          topOverride: tb.moduleName,
        });
        assert.equal(result.ok, true, result.error + '\n' + (result.log ?? ''));
        assert.match(result.note ?? '', /iv_tb_adder\.vcd/);
        // Wait for simulation exit.
        const deadline = Date.now() + 10_000;
        while (!events.some(e => e.type === 'exit') && Date.now() < deadline) {
          await new Promise(resolve => setTimeout(resolve, 30));
        }
        const exit = events.find(e => e.type === 'exit');
        assert.ok(exit && exit.type === 'exit', JSON.stringify(events));
        assert.equal(exit.code, 0);
        const tree = session.getTree();
        assert.ok(tree && tree.vars.some(v => v.name === 'iv_tb_adder.a'));
        assert.ok(tree && tree.vars.some(v => v.name === 'iv_tb_adder.dut.sum'));
        let offset = 0;
        let vcd = '';
        for (let i = 0; i < 500; i += 1) {
          const chunk = await session.readVcd(offset);
          vcd += chunk.text;
          offset = chunk.offset;
          if (chunk.eof) break;
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        const parser = new VcdParser();
        parser.append(vcd);
        parser.finish();
        const aVar = parser.data.varByPath.get('iv_tb_adder.a');
        assert.ok(aVar, [...parser.data.varByPath.keys()].join(','));
        const ticksAt = (ns: number) => (ns * 1000) / parser.data.timescalePs;
        assert.equal(valueAtTime(parser.data, aVar!, ticksAt(35)), '00000010');
      } finally {
        await session.dispose();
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
