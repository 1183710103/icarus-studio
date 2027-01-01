/*
 * Tests for Yosys synthesis script generation, diagnostics, stats and the
 * main-process synthesis runner (requires yosys on PATH or IVSTUDIO_YOSYS).
 */
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  SYNTH_TEMPLATES, buildSynthesisScript, computeNetlistStats, parseYosysDiagnostics,
  pickSynthesisTop, synthesisInputFiles, templateCommands, validateSynthesisScript,
} from '../src/app/synthesis';
import { runSynthesis } from '../src/app/synthesis-run';
import { loadProject } from '../src/app/project';
import { resolveToolchain } from '../src/app/toolchain';
import { compile, formatValue as formatDesignValue, parseValue as parseDesignValue } from '../src/design';
import { Simulation } from '../src/simulation';
import type { Netlist } from '../src/protocol';

const toolchain = resolveToolchain(process.cwd(), undefined);
if (!toolchain.yosys) {
  console.error('yosys not found (PATH or IVSTUDIO_YOSYS); synthesis tests need it.');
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

const COUNTER_V = `module counter (
    input  wire       clk,
    input  wire       rst_n,
    input  wire       en,
    output reg  [7:0] count
);
    always @(posedge clk or negedge rst_n) begin
        if (!rst_n)
            count <= 8'd0;
        else if (en)
            count <= count + 8'd1;
    end
endmodule
`;

const TB_V = `\`timescale 1ns/1ps
module tb_counter;
    reg clk = 0;
    reg rst_n = 0;
    reg en = 0;
    wire [7:0] count;
    counter dut(.clk(clk), .rst_n(rst_n), .en(en), .count(count));
    always #5 clk = ~clk;
    initial begin
        #12 rst_n = 1;
        #100 $finish;
    end
endmodule
`;

async function makeProject(extraFiles: Record<string, string> = {}): Promise<{ dir: string; project: Awaited<ReturnType<typeof loadProject>> }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-synth-'));
  const files: Record<string, string> = {
    'rtl/counter.v': COUNTER_V,
    'tb/tb_counter.v': TB_V,
    ...extraFiles,
  };
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, text);
  }
  const project = await loadProject(dir);
  return { dir, project };
}

async function main(): Promise<void> {
  await test('script generation: read_verilog, include/define options, hierarchy and templates', () => {
    const script = buildSynthesisScript({
      template: 'rtl-debug', top: 'counter',
      files: ['rtl/a.v', 'rtl/b.v'], includes: ['rtl/inc'], defines: ['SIM=1', 'WIDTH=8'],
    });
    assert.match(script, /^read_verilog -defer -I"rtl\/inc" -D"SIM=1" -D"WIDTH=8" "rtl\/a.v" "rtl\/b.v"\n/);
    assert.match(script, /\nhierarchy -check -top counter\n/);
    assert.match(script, /\nproc\nopt -keepdc\nmemory_map\nopt -keepdc\n/);
    assert.match(script, /\nwrite_json design\.json\n$/);
    assert.equal(validateSynthesisScript(script), undefined);
    assert.match(validateSynthesisScript('read_verilog a.v\n') ?? '', /write_json design\.json/);
    for (const tpl of SYNTH_TEMPLATES) {
      const s = buildSynthesisScript({ template: tpl.id, top: 'counter', files: ['a.v'], includes: [], defines: [] });
      assert.match(s, /read_verilog -defer "a\.v"/, tpl.id);
      assert.match(s, /hierarchy -check -top counter/, tpl.id);
      assert.match(s, /write_json design\.json/, tpl.id);
      assert.ok(templateCommands(tpl.id).length > 0, tpl.id);
    }
    assert.ok(templateCommands('gate-std').includes('synth -noabc -nofsm'));
    assert.ok(templateCommands('lut4').includes('abc -lut 4'));
    assert.throws(() => buildSynthesisScript({ template: 'rtl-debug', top: 'bad-name', files: ['a.v'], includes: [], defines: [] }), /顶层模块名无效/);
    assert.throws(() => buildSynthesisScript({ template: 'rtl-debug', top: 'counter', files: [], includes: [], defines: [] }), /没有可综合/);
    assert.throws(() => buildSynthesisScript({ template: 'rtl-debug', top: 'counter', files: ['a"b.v'], includes: [], defines: [] }), /不支持的字符/);
    assert.equal(pickSynthesisTop(['counter', 'tb_counter'], 'tb_counter'), 'counter');
    assert.equal(pickSynthesisTop(['alu', 'regfile', 'tb_alu'], 'tb_alu'), 'alu');
    assert.equal(pickSynthesisTop(['tb'], 'tb'), 'tb');
    assert.deepEqual(synthesisInputFiles([], ['a.v', 'b.vh', 'c.v']), ['a.v', 'c.v']);
    assert.deepEqual(synthesisInputFiles(['c.v', 'a.v', 'x.vh'], ['a.v', 'c.v']), ['c.v', 'a.v']);
    assert.deepEqual(
      synthesisInputFiles([], ['rtl/counter.v', 'rtl/alu.v', 'tb/tb_counter.v', 'tb/iv_tb_counter.v', 'tb_custom.v', 'alu_tb.v', 'sim/top.v']),
      ['rtl/counter.v', 'rtl/alu.v']);
    assert.deepEqual(synthesisInputFiles(['rtl/alu.v', 'tb/tb_design.v'], []), ['rtl/alu.v']);
    // If everything looks like a testbench, keep the inputs rather than failing with an empty list.
    assert.deepEqual(synthesisInputFiles([], ['tb/tb_only.v']), ['tb/tb_only.v']);
  });

  await test('Yosys diagnostic parsing maps files and severities', () => {
    const log = [
      'bad.v:2: ERROR: syntax error, unexpected \';\'',
      'Warning: Latch inferred for signal `\\warn.b\' from process `\\warn.$warn.v:2$proc$1\'',
      "ERROR: Can't open include file `defs.vh'!",
      'ERROR: top.v:7: wire is multiply driven',
      'Warnings: 1 unique messages, 1 total',
      'End of script.',
    ].join('\n');
    const diags = parseYosysDiagnostics(log, '/tmp/overlay');
    assert.deepEqual(diags.map(d => [d.file, d.line, d.severity]), [
      ['bad.v', 2, 'error'],
      ['', 0, 'warning'],
      ['', 0, 'error'],
      ['top.v', 7, 'error'],
    ]);
    assert.match(diags[0].message, /syntax error/);
  });

  await test('computeNetlistStats expands hierarchy and counts cells/FF/LUT', () => {
    const json = JSON.stringify({
      modules: {
        leaf: {
          cells: {
            a: { type: '$add' },
            b: { type: '$adffe' },
          },
          netnames: { x: { bits: [1, 2, 3] } },
        },
        top: {
          cells: {
            u0: { type: 'leaf' },
            u1: { type: 'leaf' },
            g: { type: '$_AND_' },
            l: { type: '$lut', parameters: { WIDTH: '4' } },
          },
          netnames: { a: { bits: [1, 2] }, b: { bits: ['0', '1'] } },
        },
      },
    });
    const stats = computeNetlistStats(json, 'top');
    assert.equal(stats.top, 'top');
    assert.equal(stats.modules, 2);
    assert.equal(stats.cells, 6); // 2 add + 2 adffe + AND + lut
    assert.equal(stats.ffCount, 2);
    assert.equal(stats.lutCount, 1);
    assert.equal(stats.wireBits, 4);
    const types = new Map(stats.cellTypes.map(c => [c.type, c.count]));
    assert.equal(types.get('$add'), 2);
    assert.equal(types.get('$adffe'), 2);
    assert.equal(types.get('$_AND_'), 1);
    assert.equal(types.get('$lut'), 1);
    assert.throws(() => computeNetlistStats(json, 'missing'), /未找到顶层模块/);
    assert.throws(() => computeNetlistStats('not json', 'top'), /无法解析/);
  });

  await test('runSynthesis: rtl-debug netlist, stats, src attributes and QIS compatibility', async () => {
    const { dir, project } = await makeProject();
    try {
      const result = await runSynthesis(project, toolchain.yosys, { buffers: [], template: 'rtl-debug', script: '', top: '' });
      assert.equal(result.ok, true, result.error + '\n' + result.log.slice(-2000));
      assert.equal(result.top, 'counter');
      assert.ok(result.log.includes('Executing JSON backend'));
      assert.ok(result.stats, 'stats expected');
      assert.equal(result.stats!.top, 'counter');
      assert.equal(result.stats!.cells, 2);
      assert.equal(result.stats!.ffCount, 1);
      assert.equal(result.stats!.lutCount, 0);
      const types = new Map(result.stats!.cellTypes.map(c => [c.type, c.count]));
      assert.equal(types.get('$add'), 1);
      assert.equal(types.get('$adffe'), 1);
      const netlist = JSON.parse(result.netlistJson!) as Netlist & { modules: Record<string, any> };
      assert.ok(netlist.modules.counter);
      assert.match(netlist.modules.counter.cells['$auto$ff.cc:338:slice$11']?.attributes?.src ?? '', /rtl\/counter\.v:\d+/);
      assert.match(JSON.stringify(netlist.modules.counter.cells), /rtl\/counter\.v:/);

      // The JSON must be usable by the reference QIS compiler/simulator.
      const design = compile(netlist, 'counter');
      assert.equal(design.scopes.length, 1);
      assert.equal(design.cells.length, 2);
      assert.ok(design.signals.some(s => s.name === 'en' && s.editable));
      const sim = new Simulation(design, { period: 20, end: 200 });
      for (let i = 0; i < 5 && sim.computed < 200; i += 1) sim.advance(200, 1000);
      assert.ok(sim.computed >= 200);
      const count = design.signals.find(s => s.name === 'count')!;
      assert.equal(sim.value(count.bits!, 40).join(''), '00000000');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('runSynthesis: gate-std and lut4 templates produce stats and cells', async () => {
    const { dir, project } = await makeProject();
    try {
      const gate = await runSynthesis(project, toolchain.yosys, { buffers: [], template: 'gate-std', script: '', top: 'counter' });
      assert.equal(gate.ok, true, gate.error + '\n' + gate.log.slice(-1200));
      assert.ok(gate.stats && gate.stats.cells > 2, JSON.stringify(gate.stats));
      assert.ok(gate.stats!.ffCount >= 8, `expected per-bit FFs, got ${gate.stats!.ffCount}`);
      assert.ok(gate.stats!.cellTypes.some(c => /DFF/i.test(c.type)));
      assert.match(gate.log, /Longest topological path/);

      const lut = await runSynthesis(project, toolchain.yosys, { buffers: [], template: 'lut4', script: '', top: 'counter' });
      assert.equal(lut.ok, true, lut.error + '\n' + lut.log.slice(-1200));
      assert.ok(lut.stats && lut.stats.lutCount > 0, JSON.stringify(lut.stats));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('runSynthesis ignores uninstantiated testbench files (including generated TB with forever)', async () => {
    const generatedTb = `\`timescale 1ns/1ps
module iv_tb_counter;
  reg clk = 0;
  counter dut(.clk(clk), .rst_n(1'b1), .en(1'b0), .count());
  initial begin
    clk = 1'b0;
    forever begin
      #5 clk = 1'b1;
      #5 clk = 1'b0;
    end
  end
endmodule
`;
    const { dir, project } = await makeProject({ 'tb/iv_tb_counter.v': generatedTb, 'rtl/extra_tb.v': 'module extra_tb; initial forever #1 $display("x"); endmodule\n' });
    try {
      const result = await runSynthesis(project, toolchain.yosys, { buffers: [], template: 'gate-abc', script: '', top: 'counter' });
      assert.equal(result.ok, true, result.error + '\n' + result.log.slice(-1500));
      assert.ok(result.stats && result.stats.cells > 2, JSON.stringify(result.stats));
      // gate-abc uses ABC; make sure the generated log shows ABC ran.
      assert.match(result.log, /Executing ABC/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('runSynthesis: rtl-mem keeps memory cells and source metadata for QIS memory viewer', async () => {
    const ram = `module ram(input clk, input we, input [1:0] addr, input [7:0] din, output [7:0] dout);
  reg [7:0] mem [0:3];
  initial begin
    mem[0] = 8'h12;
    mem[1] = 8'h34;
    mem[2] = 8'h56;
    mem[3] = 8'h78;
  end
  always @(posedge clk) if (we) mem[addr] <= din;
  assign dout = mem[addr];
endmodule
`;
    const { dir, project } = await makeProject({ 'rtl/ram.v': ram });
    try {
      const result = await runSynthesis(project, toolchain.yosys, { buffers: [], template: 'rtl-mem', script: '', top: 'ram' });
      assert.equal(result.ok, true, result.error + '\n' + result.log.slice(-1200));
      assert.ok(result.sourceJson, 'rtl-mem should emit .ivstudio_source.json');
      const netlist = JSON.parse(result.netlistJson!) as Netlist;
      const source = JSON.parse(result.sourceJson!) as Netlist;
      const design = compile(netlist, 'ram', source);
      const memory = design.memories!.find(m => m.name === 'mem');
      assert.ok(memory, JSON.stringify(design.memories));
      assert.ok(memory!.native);
      assert.equal(memory!.width, 8);
      assert.equal(memory!.initial.length, 4);
      assert.equal(formatDesignValue(memory!.initial[0], 'hex'), '12');
      assert.equal(formatDesignValue(memory!.initial[3], 'hex'), '78');
      assert.ok(memory!.writable[2]);

      const sim = new Simulation(design, { end: 20, period: 10 });
      sim.setDelays(Object.fromEntries(design.cells.map(c => [c.type, 0])));
      sim.replaceDeposits([{ id: memory!.id, index: 2, time: 0, value: parseDesignValue('AA', 8, 'hex') }]);
      sim.advance(20);
      const words = sim.memoryAt(20)!.get(memory!.id)!;
      assert.equal(formatDesignValue(words.get(2)!.value, 'hex'), 'AA');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('runSynthesis: custom script, missing write_json and unsaved buffer errors', async () => {
    const { dir, project } = await makeProject();
    try {
      const custom = 'read_verilog -defer rtl/counter.v\nhierarchy -check -top counter\nproc\nopt\nwrite_json design.json\n';
      const result = await runSynthesis(project, toolchain.yosys, { buffers: [], template: 'rtl-debug', script: custom, top: 'counter' });
      assert.equal(result.ok, true, result.error);
      assert.ok(result.stats && result.stats.cells >= 1);

      const missing = await runSynthesis(project, toolchain.yosys, { buffers: [], template: 'rtl-debug', script: 'read_verilog rtl/counter.v\n', top: 'counter' });
      assert.equal(missing.ok, false);
      assert.match(missing.error ?? '', /write_json design\.json/);

      const broken = await runSynthesis(project, toolchain.yosys, {
        buffers: [{ path: 'rtl/counter.v', text: 'module counter(input clk, output y);\n  assign y = ;\nendmodule\n' }],
        template: 'rtl-debug', script: '', top: 'counter',
      });
      assert.equal(broken.ok, false);
      assert.ok(broken.diagnostics.some(d => d.severity === 'error' && d.file === 'rtl/counter.v' && d.line === 2), JSON.stringify(broken.diagnostics));
      assert.match(broken.error ?? '', /Yosys 综合失败/);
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
