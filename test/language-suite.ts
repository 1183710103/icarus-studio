/*
 * Language service tests: Verilog-2005 project index (hover/definition/
 * references/rename data) and slang lint integration.
 */
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildProjectIndex, definitionForTarget, findOccurrenceAt, isValidIdentifier,
  modulePortsInOrder, occurrencesForTarget, type SymbolKind,
} from '../src/app/verilog-index';
import { runSlangLint } from '../src/app/lint';
import { loadProject } from '../src/app/project';
import { resolveToolchain } from '../src/app/toolchain';
import type { ProjectData } from '../src/app/protocol';

const toolchain = resolveToolchain(process.cwd(), undefined);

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

const ADDER_V = `\`timescale 1ns/1ps
module adder #(parameter WIDTH = 8) (
  input wire clk,
  input wire rst_n,
  input wire [WIDTH-1:0] a, b,
  output reg [WIDTH-1:0] sum
);
  wire [WIDTH-1:0] tmp;
  assign tmp = a + b;
  always @(posedge clk or negedge rst_n)
    if (!rst_n) sum <= 0;
    else sum <= tmp;
endmodule
`;

const LEGACY_V = `\`timescale 1ns/1ps
module legacy(clk, d, q);
  input clk;
  input [7:0] d;
  output [7:0] q;
  reg [7:0] q;
  adder #(.WIDTH(8)) u_add (.clk(clk), .rst_n(1'b1), .a(d), .b(d), .sum(q));
  function [7:0] inc;
    input [7:0] v;
    begin inc = v + 1; end
  endfunction
endmodule
`;

function findOcc(index: ReturnType<typeof buildProjectIndex>, file: string, line: number, column: number) {
  return findOccurrenceAt(index, file, line, column);
}

async function main(): Promise<void> {
  await test('index: ANSI/non-ANSI modules, parameters, instances, port labels and functions', () => {
    const index = buildProjectIndex([
      { path: 'rtl/adder.v', text: ADDER_V },
      { path: 'tb/legacy.v', text: LEGACY_V },
    ]);
    assert.deepEqual([...index.modules.keys()].sort(), ['adder', 'legacy']);
    const adder = index.modules.get('adder')!;
    const legacy = index.modules.get('legacy')!;
    assert.deepEqual(modulePortsInOrder(index, 'adder').map(p => p.name), ['clk', 'rst_n', 'a', 'b', 'sum']);
    assert.deepEqual(modulePortsInOrder(index, 'legacy').map(p => p.name), ['clk', 'd', 'q']);

    const sym = (moduleName: string, name: string) => index.symbols.get(`sym:${moduleName}#${name}`);
    const width = sym('adder', 'WIDTH')!;
    assert.equal(width.kind, 'parameter');
    assert.equal(width.line, 2);
    const a = sym('adder', 'a')!;
    assert.equal(a.kind, 'port');
    assert.equal(a.direction, 'input');
    assert.equal(a.rangeText, '[WIDTH-1:0]');
    assert.equal(a.detail, 'wire');
    const b = sym('adder', 'b')!;
    assert.equal(b.kind, 'port');
    assert.equal(b.direction, 'input');
    assert.equal(b.rangeText, '[WIDTH-1:0]');
    const sum = sym('adder', 'sum')!;
    assert.equal(sum.kind, 'port');
    assert.equal(sum.direction, 'output');
    assert.equal(sum.detail, 'reg');
    const tmp = sym('adder', 'tmp')!;
    assert.equal(tmp.kind, 'wire');
    assert.equal(tmp.rangeText, '[WIDTH-1:0]');

    // Non-ANSI body declarations replace the header placeholders as definition locations.
    const legacyClk = sym('legacy', 'clk')!;
    assert.equal(legacyClk.kind, 'port');
    assert.equal(legacyClk.direction, 'input');
    assert.equal(legacyClk.line, 3);
    const legacyQ = sym('legacy', 'q')!;
    assert.equal(legacyQ.kind, 'port');
    assert.equal(legacyQ.direction, 'output');
    assert.equal(legacyQ.detail, 'reg');
    assert.equal(legacyQ.line, 5);
    assert.equal(legacyQ.rangeText, '[7:0]');

    const instance = sym('legacy', 'u_add')!;
    assert.equal(instance.kind, 'instance');
    assert.equal(instance.detail, 'adder');
    const fn = sym('legacy', 'inc')!;
    assert.equal(fn.kind, 'function');
    assert.equal(fn.line, 8);

    // Module name references across files.
    const adderRefs = occurrencesForTarget(index, 'mod:adder');
    assert.equal(adderRefs.filter(o => o.role === 'moduleDecl').length, 1);
    const moduleRef = adderRefs.find(o => o.role === 'moduleRef');
    assert.ok(moduleRef && moduleRef.file === 'tb/legacy.v' && moduleRef.line === 7);
    assert.equal(moduleRef!.targetKey, 'mod:adder');
    assert.equal(definitionForTarget(index, 'mod:adder')?.line, 2);

    // Named port labels resolve to the target module's ports.
    const sumLabel = index.occurrences.find(o => o.role === 'portLabel' && o.name === 'sum')!;
    assert.equal(sumLabel.moduleType, 'adder');
    assert.equal(sumLabel.targetKey, 'sym:adder#sum');
    const clkLabel = index.occurrences.find(o => o.role === 'portLabel' && o.name === 'clk')!;
    assert.equal(clkLabel.targetKey, 'sym:adder#clk');
    // Parameter override label ".WIDTH" is not treated as a project reference.
    assert.equal(index.occurrences.some(o => o.name === 'WIDTH' && o.file === 'tb/legacy.v' && o.role === 'portLabel'), false);

    // References: declaration + usage; port labels count for port rename.
    const aOccs = occurrencesForTarget(index, 'sym:adder#a');
    assert.ok(aOccs.length >= 2, JSON.stringify(aOccs));
    assert.ok(aOccs.some(o => o.role === 'decl') && aOccs.some(o => o.role === 'ref' && o.line === 9));
    const tmpOccs = occurrencesForTarget(index, 'sym:adder#tmp');
    assert.equal(tmpOccs.filter(o => o.role === 'ref').length, 2);
    const sumOccs = occurrencesForTarget(index, 'sym:adder#sum');
    assert.ok(sumOccs.some(o => o.role === 'portLabel' && o.file === 'tb/legacy.v'));
    assert.ok(sumOccs.some(o => o.role === 'ref' && o.file === 'rtl/adder.v'));

    // findOccurrenceAt on a usage token in "assign tmp = a + b;".
    const assignLine = ADDER_V.split('\n').findIndex(l => l.includes('assign tmp')) + 1;
    const colA = ADDER_V.split('\n')[assignLine - 1].indexOf(' a ') + 2;
    const occA = findOcc(index, 'rtl/adder.v', assignLine, colA);
    assert.equal(occA?.name, 'a');
    assert.equal(occA?.targetKey, 'sym:adder#a');
    assert.equal(definitionForTarget(index, occA!.targetKey!)?.line, 5);
    // Cursor inside a name resolves; keyword position does not.
    assert.equal(findOcc(index, 'rtl/adder.v', assignLine, 3), undefined);
    assert.equal(isValidIdentifier('new_name'), true);
    assert.equal(isValidIdentifier('module'), false);
    assert.equal(isValidIdentifier('1abc'), false);
  });

  await test('index: preprocessor conditionals/defines and function/task local scopes', () => {
    const text = `\`timescale 1ns/1ps
\`define LOCAL_FLAG 1
module cond(input wire clk, output wire y);
  wire shared;
\`ifdef FAST
  wire fast_sig;
\`else
  wire slow_sig;
\`endif
\`ifdef LOCAL_FLAG
  wire local_flag_sig;
\`else
  wire local_flag_off;
\`endif
\`ifndef NO_EXTRA
  wire extra_sig;
\`elsif OTHER
  wire other_sig;
\`else
  wire fallback_sig;
\`endif
  function [7:0] f1;
    input [7:0] fn_arg1;
    reg [7:0] fn_local1;
    integer i;
    begin
      fn_local1 = fn_arg1 + shared;
      i = 0;
      f1 = fn_local1;
    end
  endfunction
  function [7:0] f2(input [7:0] fn_arg2, input [3:0] mode);
    reg [7:0] fn_local2;
    integer i;
    begin
      fn_local2 = fn_arg2 + mode;
      i = 1;
      f2 = fn_local2;
    end
  endfunction
  task t1(input [7:0] task_arg);
    reg [7:0] task_local;
    begin
      task_local = task_arg;
    end
  endtask
  assign y = shared;
endmodule
`;
    const withDefines = buildProjectIndex([{ path: 'cond.v', text }], { defines: ['FAST'] });
    const names = new Set([...withDefines.symbols.values()].map(s => s.name));
    assert.ok(names.has('fast_sig'));
    assert.ok(!names.has('slow_sig'));
    assert.ok(names.has('local_flag_sig')); // defined with `define inside the file
    assert.ok(!names.has('local_flag_off'));
    assert.ok(names.has('extra_sig'));
    assert.ok(!names.has('other_sig') && !names.has('fallback_sig'));

    const noFast = buildProjectIndex([{ path: 'cond.v', text }], { defines: ['NO_EXTRA'] });
    const names2 = new Set([...noFast.symbols.values()].map(s => s.name));
    assert.ok(names2.has('slow_sig') && !names2.has('fast_sig'));
    assert.ok(!names2.has('extra_sig'));
    assert.ok(names2.has('fallback_sig'));

    // Function/task declarations and local scoped references.
    const idx = withDefines;
    assert.equal(idx.symbols.get('sym:cond#f1')?.kind, 'function');
    assert.equal(idx.symbols.get('sym:cond#f2')?.kind, 'function');
    assert.equal(idx.symbols.get('sym:cond#t1')?.kind, 'task');
    for (const name of ['fn_arg1', 'fn_local1', 'fn_arg2', 'mode', 'fn_local2', 'task_arg', 'task_local']) {
      const occs = idx.occurrences.filter(o => o.name === name && o.targetKey);
      assert.ok(occs.some(o => o.role === 'decl'), `decl ${name}`);
      assert.ok(occs.some(o => o.role === 'ref'), `ref ${name}`);
      assert.ok(!occs.some(o => o.targetKey === `sym:cond#${name}`), `local should not use module key: ${name}`);
    }
    // Same local name in two functions resolves to distinct scoped symbols.
    const intDecls = idx.occurrences.filter(o => o.name === 'i' && o.role === 'decl');
    assert.equal(intDecls.length, 2);
    assert.notEqual(intDecls[0].targetKey, intDecls[1].targetKey);
    const iRefs = idx.occurrences.filter(o => o.name === 'i' && o.role === 'ref');
    assert.equal(new Set(iRefs.map(o => o.targetKey)).size, 2);
    // Module signals referenced inside a function still resolve to the module symbol.
    const sharedRefs = idx.occurrences.filter(o => o.name === 'shared' && o.role === 'ref' && o.targetKey === 'sym:cond#shared');
    assert.ok(sharedRefs.length >= 2, JSON.stringify(sharedRefs));
    // Cursor lookup inside a function returns the scoped local key.
    const line = text.split('\n').findIndex(l => l.includes('fn_local1 = fn_arg1')) + 1;
    const col = text.split('\n')[line - 1].indexOf('fn_arg1') + 2;
    const occ = findOccurrenceAt(idx, 'cond.v', line, col);
    assert.equal(occ?.name, 'fn_arg1');
    assert.ok(occ?.targetKey?.includes('f1'));
  });

  await test('index: named block/generate local scopes isolate declarations and nested shadowing', () => {
    const text = `module scoped(input wire clk, output wire y);
  wire shared;
  reg tmp;
  initial begin : init_blk
    reg tmp;
    reg [3:0] local_cnt;
    integer i;
    local_cnt = 0;
    for (i = 0; i < 4; i = i + 1)
      local_cnt = local_cnt + 1;
    tmp = local_cnt[0];
  end
  always @(posedge clk) begin : clock_blk
    reg [3:0] local_cnt;
    local_cnt = local_cnt + 1;
    if (local_cnt == 4'd1)
      shared = 1'b1;
  end
  generate
    if (1) begin : gen_blk
      wire gen_wire;
      localparam P = 2;
      assign gen_wire = shared;
      assign y = gen_wire & (P == 2);
    end
  endgenerate
  initial begin : outer_blk
    reg [3:0] nested_x;
    begin : inner_blk
      reg [3:0] nested_x;
      nested_x = 1;
    end
    nested_x = 2;
  end
  assign tmp = shared;
endmodule
`;
    const idx = buildProjectIndex([{ path: 'scoped.v', text }]);
    const lineOf = (needle: string) => text.split('\n').findIndex(l => l.includes(needle)) + 1;
    const occs = (name: string) => idx.occurrences.filter(o => o.name === name);
    const refsOnLine = (name: string, line: number) => occs(name).filter(o => o.line === line && o.role === 'ref');

    // Same local name in two named blocks gets two distinct scoped keys, never the module key.
    const localCntDecls = occs('local_cnt').filter(o => o.role === 'decl');
    assert.equal(localCntDecls.length, 2);
    assert.notEqual(localCntDecls[0].targetKey, localCntDecls[1].targetKey);
    assert.ok(localCntDecls.every(o => o.targetKey?.includes('::block:')));
    assert.ok(!occs('local_cnt').some(o => o.targetKey === 'sym:scoped#local_cnt'));
    const clockLine = lineOf('always @(posedge clk) begin : clock_blk') + 2;
    assert.ok(refsOnLine('local_cnt', clockLine).length >= 2);
    assert.ok(refsOnLine('local_cnt', clockLine).every(o => o.targetKey?.includes('::block:clock_blk:')));

    // Block-local reg shadows module reg only inside that block.
    const initTmp = refsOnLine('tmp', lineOf('tmp = local_cnt[0]'));
    assert.ok(initTmp.length === 1 && initTmp[0].targetKey?.includes('::block:init_blk:'));
    const moduleTmp = refsOnLine('tmp', lineOf('assign tmp = shared'));
    assert.ok(moduleTmp.length === 1 && moduleTmp[0].targetKey === 'sym:scoped#tmp');

    // Loop integer local resolves to the block scope.
    const forLine = lineOf('for (i = 0; i < 4; i = i + 1)');
    const iRefs = refsOnLine('i', forLine);
    assert.equal(iRefs.length, 4);
    assert.ok(iRefs.every(o => o.targetKey?.includes('::block:init_blk:')));

    // Generate block wire/localparam are locally scoped while module signals still resolve.
    const genWireDecl = occs('gen_wire').find(o => o.role === 'decl');
    assert.ok(genWireDecl?.targetKey?.includes('::block:gen_blk:'));
    assert.ok(refsOnLine('gen_wire', lineOf('assign gen_wire = shared')).every(o => o.targetKey === genWireDecl!.targetKey));
    const pDecl = occs('P').find(o => o.role === 'decl');
    assert.ok(pDecl?.targetKey?.includes('::block:gen_blk:'));
    assert.ok(refsOnLine('P', lineOf('assign y = gen_wire & (P == 2)')).every(o => o.targetKey === pDecl!.targetKey));
    assert.equal(refsOnLine('shared', lineOf('assign gen_wire = shared'))[0]?.targetKey, 'sym:scoped#shared');

    // Nested named blocks shadow outer locals innermost-first.
    const innerRef = refsOnLine('nested_x', lineOf('nested_x = 1'));
    const outerRef = refsOnLine('nested_x', lineOf('nested_x = 2'));
    assert.ok(innerRef.length === 1 && innerRef[0].targetKey?.includes('::block:inner_blk:'));
    assert.ok(outerRef.length === 1 && outerRef[0].targetKey?.includes('::block:outer_blk:'));
    assert.notEqual(innerRef[0].targetKey, outerRef[0].targetKey);
    assert.ok(idx.symbols.has(innerRef[0]!.targetKey!));
    assert.ok(idx.symbols.has(outerRef[0]!.targetKey!));

    // findOccurrenceAt resolves a block-local use via its scoped target.
    const col = text.split('\n')[lineOf('tmp = local_cnt[0]') - 1].indexOf('local_cnt') + 2;
    const occ = findOccurrenceAt(idx, 'scoped.v', lineOf('tmp = local_cnt[0]'), col);
    assert.equal(occ?.name, 'local_cnt');
    assert.ok(occ?.targetKey?.includes('::block:init_blk:'));
  });

  await test('index tolerates incomplete/editing code without throwing', () => {
    const bad = buildProjectIndex([
      { path: 'a.v', text: 'module a(input wire clk, output reg [7:0] q);\n  always @(posedge clk) q <= ' },
      { path: 'b.v', text: 'module b; /* unclosed comment\n' },
    ]);
    assert.ok(bad.modules.has('a'));
    assert.ok(bad.modules.has('b'));
  });

  await test('lint: slang clean file, width warning, syntax error and Chinese summaries', async () => {
    if (!toolchain.slang) {
      console.log('  (skipped: slang not found)');
      return;
    }
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-lint-'));
    try {
      const clean = '`timescale 1ns/1ps\nmodule clean(input wire clk, input wire [3:0] a, output reg [3:0] y);\n  always @(posedge clk) y <= a;\nendmodule\n';
      await writeFile(path.join(dir, 'clean.v'), clean);
      const project: ProjectData = await loadProject(dir);
      const cleanResult = await runSlangLint(project, toolchain.slang, []);
      assert.equal(cleanResult.error, undefined, cleanResult.error);
      assert.equal(cleanResult.ok, true, cleanResult.log + '\n' + JSON.stringify(cleanResult.diagnostics));
      assert.equal(cleanResult.diagnostics.length, 0, JSON.stringify(cleanResult.diagnostics));

      const narrow = '`timescale 1ns/1ps\nmodule clean(input wire clk, input wire [3:0] a, output reg [1:0] y);\n  always @(posedge clk) y <= a;\nendmodule\n';
      const warnResult = await runSlangLint(project, toolchain.slang, [{ path: 'clean.v', text: narrow }]);
      assert.ok(warnResult.diagnostics.length > 0, 'expected width warning');
      assert.ok(warnResult.diagnostics.some(d => d.source === 'slang' && d.file === 'clean.v' && /[\u4e00-\u9fff]/.test(d.message)),
        JSON.stringify(warnResult.diagnostics));
      assert.ok(warnResult.diagnostics.some(d => d.severity === 'warning' || d.severity === 'error'), JSON.stringify(warnResult.diagnostics));
      assert.ok(warnResult.diagnostics.every(d => d.line >= 0));

      const broken = '`timescale 1ns/1ps\nmodule clean(input wire clk, output reg [1:0] y);\n  always @(posedge clk) y <= ;\nendmodule\n';
      const brokenResult = await runSlangLint(project, toolchain.slang, [{ path: 'clean.v', text: broken }]);
      assert.equal(brokenResult.ok, false);
      assert.ok(brokenResult.diagnostics.some(d => d.severity === 'error' && d.file === 'clean.v' && d.line >= 2),
        JSON.stringify(brokenResult.diagnostics));
      assert.ok(brokenResult.diagnostics.some(d => /[\u4e00-\u9fff]/.test(d.message)), JSON.stringify(brokenResult.diagnostics));

      // Lint preset/mode settings: strict flags width-trunc, default leaves it off.
      const withLint = (lint: ProjectData['config']['lint']): ProjectData => ({ ...project, config: { ...project.config, lint } });
      const defaultResult = await runSlangLint(withLint({ mode: 'full', preset: 'default', extra: '' }), toolchain.slang, [{ path: 'clean.v', text: narrow }]);
      assert.equal(defaultResult.error, undefined, defaultResult.error);
      assert.ok(defaultResult.diagnostics.length < warnResult.diagnostics.length,
        `default=${JSON.stringify(defaultResult.diagnostics)} strict=${JSON.stringify(warnResult.diagnostics)}`);
      const quickResult = await runSlangLint(withLint({ mode: 'quick', preset: 'strict', extra: '' }), toolchain.slang, [{ path: 'clean.v', text: narrow }]);
      assert.equal(quickResult.error, undefined, quickResult.error);
      assert.ok(quickResult.diagnostics.some(d => d.file === 'clean.v' && d.line === 3), JSON.stringify(quickResult.diagnostics));
      // An unsupported extra argument is rejected with a Chinese error message.
      const badExtra = await runSlangLint(withLint({ mode: 'full', preset: 'strict', extra: '--not-a-real-slang-option' }), toolchain.slang, []);
      assert.ok(badExtra.error && /[\u4e00-\u9fff]/.test(badExtra.error), JSON.stringify(badExtra));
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
