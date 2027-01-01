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
  formatStimulusBits, isClockPort, parseExpectedBits, parseExpectedSpec, parseStimulusBits, resetPolarity, uniqueTbModuleName, validateStimulus, type Stimulus,
} from '../src/app/stimulus';
import { extractTopPorts } from '../src/app/ports';
import { runStimulusRegression } from '../src/app/regression';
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

  await test('expected output values: parsing, validation and generated TB checks', async () => {
    assert.equal(parseExpectedBits('0x0f', 8), '00001111');
    assert.equal(parseExpectedBits('0b101', 8), '00000101');
    assert.equal(parseExpectedBits('00001111', 8), '00001111');
    assert.equal(parseExpectedBits('0f', 8), '00001111');
    assert.equal(parseExpectedBits('1', 8), '00000001');
    assert.throws(() => parseExpectedBits('0xzz', 8), /期望值/);
    assert.throws(() => parseExpectedBits('0x1ff', 8), /超出端口位宽/);
    assert.throws(() => parseExpectedBits('0b102', 8), /只能包含 0\/1/);
    assert.deepEqual(parseExpectedSpec('0b100?', 4), { bits: '1000', mask: '1110' });
    assert.deepEqual(parseExpectedSpec('0b1x0z', 4), { bits: '1000', mask: '1010' });
    assert.deepEqual(parseExpectedSpec('0x?f', 8), { bits: '00001111', mask: '00001111' });
    assert.deepEqual(parseExpectedSpec('0f', 8), { bits: '00001111', mask: '11111111' });

    // Stimulus bus values: hex default for long widths, with 0x/0b prefixes.
    assert.equal(parseStimulusBits('0x0f', 8, true), '00001111');
    assert.equal(parseStimulusBits('0f', 8, true), '00001111');
    assert.equal(parseStimulusBits('0b101', 8, true), '00000101');
    assert.equal(parseStimulusBits('00112233445566778899aabbccddeeff', 128, true), '00000000000100010010001000110011010001000101010101100110011101111000100010011001101010101011101111001100110111011110111011111111');
    assert.throws(() => parseStimulusBits('ff', 8, false), /二进制/);
    assert.throws(() => parseStimulusBits('0x1ff', 8, true), /超出端口位宽/);
    assert.equal(formatStimulusBits('00001111', 8, true), '0x0F');
    assert.equal(formatStimulusBits('1'.repeat(128), 128, true), '0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF');
    assert.equal(formatStimulusBits('00001111', 8, false), '00001111');

    const base = defaultStimulus('adder', PORTS);
    assert.deepEqual(base.expect, {});
    const bad = defaultStimulus('adder', PORTS);
    bad.expect = { sum: '0xgg' };
    assert.ok(validateStimulus(bad, PORTS).some(e => e.includes('输出端口「sum」期望值无效')), validateStimulus(bad, PORTS).join('\n'));
    const merged = coerceStimulus({
      stopTime: 50,
      signals: {},
      expect: { sum: '0x1ff', clk: '0x1' },
    }, 'adder', PORTS);
    assert.deepEqual(merged.expect, { sum: '0x1ff' });

    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-expect-'));
    try {
      await writeFile(path.join(dir, 'adder.v'), ADDER_V);
      const stimulus = defaultStimulus('adder', PORTS);
      stimulus.stopTime = 40;
      stimulus.expect = { sum: '0x0' };
      const tb = generateTestbench(stimulus, PORTS);
      assert.match(tb.source, /if \(sum === 9'b000000000\)/);
      assert.match(tb.source, /@@STIMEXP PASS sum/);
      await writeFile(path.join(dir, 'tb.v'), tb.source);
      const compiled = spawnSync(iverilogPath, ['-g2005', '-s', 'iv_tb_adder', '-o', 'sim.vvp', 'adder.v', 'tb.v'], { cwd: dir, encoding: 'utf8' });
      assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
      const pass = spawnSync(vvpPath, ['sim.vvp'], { cwd: dir, encoding: 'utf8' });
      assert.equal(pass.status, 0, pass.stdout + pass.stderr);
      assert.match(pass.stdout, /@@STIMEXP PASS sum 000000000/);

      stimulus.expect = { sum: '0x1ff' };
      const tbFail = generateTestbench(stimulus, PORTS);
      await writeFile(path.join(dir, 'tb.v'), tbFail.source);
      const compiledFail = spawnSync(iverilogPath, ['-g2005', '-s', 'iv_tb_adder', '-o', 'sim.vvp', 'adder.v', 'tb.v'], { cwd: dir, encoding: 'utf8' });
      assert.equal(compiledFail.status, 0, compiledFail.stdout + compiledFail.stderr);
      const fail = spawnSync(vvpPath, ['sim.vvp'], { cwd: dir, encoding: 'utf8' });
      assert.equal(fail.status, 0, fail.stdout + fail.stderr);
      assert.match(fail.stdout, /@@STIMEXP FAIL sum 111111111 000000000/);

      // Wildcard bits (x/z/?) are ignored in the generated comparison.
      stimulus.expect = { sum: '0b00000000x' };
      const tbMaskPass = generateTestbench(stimulus, PORTS);
      assert.match(tbMaskPass.source, /if \(\(sum & 9'b111111110\) === \(9'b000000000 & 9'b111111110\)\)/);
      await writeFile(path.join(dir, 'tb.v'), tbMaskPass.source);
      const compiledMaskPass = spawnSync(iverilogPath, ['-g2005', '-s', 'iv_tb_adder', '-o', 'sim.vvp', 'adder.v', 'tb.v'], { cwd: dir, encoding: 'utf8' });
      assert.equal(compiledMaskPass.status, 0, compiledMaskPass.stdout + compiledMaskPass.stderr);
      const maskPass = spawnSync(vvpPath, ['sim.vvp'], { cwd: dir, encoding: 'utf8' });
      assert.equal(maskPass.status, 0, maskPass.stdout + maskPass.stderr);
      assert.match(maskPass.stdout, /@@STIMEXP PASS sum 000000000/);

      stimulus.expect = { sum: '0b00000001x' };
      const tbMaskFail = generateTestbench(stimulus, PORTS);
      await writeFile(path.join(dir, 'tb.v'), tbMaskFail.source);
      const compiledMaskFail = spawnSync(iverilogPath, ['-g2005', '-s', 'iv_tb_adder', '-o', 'sim.vvp', 'adder.v', 'tb.v'], { cwd: dir, encoding: 'utf8' });
      assert.equal(compiledMaskFail.status, 0, compiledMaskFail.stdout + compiledMaskFail.stderr);
      const maskFail = spawnSync(vvpPath, ['sim.vvp'], { cwd: dir, encoding: 'utf8' });
      assert.equal(maskFail.status, 0, maskFail.stdout + maskFail.stderr);
      assert.match(maskFail.stdout, /@@STIMEXP FAIL sum 000000010 000000000/);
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

  await test('parameter overrides: validation, coercion, TB generation and runtime effect', async () => {
    const paramV = `module sel #(parameter INVERT = 0) (
  input wire a,
  output wire y
);
  assign y = INVERT ? ~a : a;
endmodule
`;
    const portList: PortInfo[] = [
      { name: 'a', direction: 'input', width: 1, msb: 0, lsb: 0 },
      { name: 'y', direction: 'output', width: 1, msb: 0, lsb: 0 },
    ];
    const stimulus = defaultStimulus('sel', portList);
    (stimulus.signals.a as { events: { time: number; value: string }[] }).events = [{ time: 0, value: '0' }];
    stimulus.stopTime = 10;
    stimulus.expect = { y: '1' };
    // Default INVERT=0 produces y=0, so the expectation fails without override.
    const defaultTb = generateTestbench(stimulus, portList);
    assert.doesNotMatch(defaultTb.source, /sel #\(/);
    // With override, generated TB uses #(.INVERT(1)) and passes.
    stimulus.params = { INVERT: '1' };
    assert.deepEqual(validateStimulus(stimulus, portList), []);
    const tb = generateTestbench(stimulus, portList);
    assert.match(tb.source, /sel #\(\n    \.INVERT\(1\)\n  \) dut \(/);
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-param-'));
    try {
      await writeFile(path.join(dir, 'sel.v'), paramV);
      await writeFile(path.join(dir, 'tb.v'), tb.source);
      const compiled = spawnSync(iverilogPath, ['-g2005', '-s', 'iv_tb_sel', '-o', 'sim.vvp', 'sel.v', 'tb.v'], { cwd: dir, encoding: 'utf8' });
      assert.equal(compiled.status, 0, compiled.stdout + compiled.stderr);
      const run = spawnSync(vvpPath, ['sim.vvp'], { cwd: dir, encoding: 'utf8' });
      assert.equal(run.status, 0, run.stdout + run.stderr);
      assert.match(run.stdout, /@@STIMEXP PASS y 1/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }

    const bad = defaultStimulus('sel', portList);
    bad.params = { 'bad-name': '1', INVERT: '1); $display("bad")' };
    const errors = validateStimulus(bad, portList);
    assert.ok(errors.some(e => e.includes('参数名「bad-name」无效')), errors.join('\n'));
    assert.ok(errors.some(e => e.includes('参数「INVERT」的值包含不支持的字符')), errors.join('\n'));

    const coerced = coerceStimulus({
      params: { WIDTH: ' 16 ', 'bad key': '1', EMPTY: '  ' },
      expect: { y: '1' },
    }, 'sel', portList);
    assert.deepEqual(coerced.params, { WIDTH: '16' });
    assert.deepEqual(generateTestbench(coerced, portList).source.match(/\.WIDTH\(16\)/) !== null, true);
  });

  await test('batch regression runs stimulus/*.ivstim files and summarizes expectation pass/fail', async () => {
    const inv = 'module inv(input wire a, output wire y);\n  assign y = ~a;\nendmodule\n';
    const { dir, project } = await makeProject({ 'inv.v': inv });
    try {
      await import('node:fs/promises').then(fs => fs.mkdir(path.join(dir, 'stimulus'), { recursive: true }));
      const base = {
        version: 1, top: 'inv', stopTime: 10,
        signals: { a: { kind: 'timeline', events: [{ time: 0, value: '0' }] } },
      };
      await writeFile(path.join(dir, 'stimulus', 'a_pass.ivstim'), JSON.stringify({ ...base, expect: { y: '1' } }));
      await writeFile(path.join(dir, 'stimulus', 'b_fail.ivstim'), JSON.stringify({ ...base, expect: { y: '0' } }));
      await writeFile(path.join(dir, 'stimulus', 'c_bad.ivstim'), '{ not json');
      const result = await runStimulusRegression(project, iverilogPath, vvpPath);
      assert.equal(result.passed, 1, JSON.stringify(result));
      assert.equal(result.failed, 2, JSON.stringify(result));
      assert.equal(result.ok, false);
      assert.equal(result.items.length, 3);
      const pass = result.items[0];
      assert.equal(pass.file, 'stimulus/a_pass.ivstim');
      assert.equal(pass.top, 'inv');
      assert.equal(pass.ok, true);
      assert.match(pass.summary, /1 个输出全部匹配/);
      const fail = result.items[1];
      assert.equal(fail.file, 'stimulus/b_fail.ivstim');
      assert.equal(fail.ok, false);
      assert.match(fail.summary, /y：输出不匹配/);
      assert.match(fail.output ?? '', /@@STIMEXP FAIL y/);
      const bad = result.items[2];
      assert.equal(bad.ok, false);
      assert.ok(bad.summary.length > 0);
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
