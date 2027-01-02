/*
 * Language service tests: Verilog-2005 project index (hover/definition/
 * references/rename data) and slang lint integration.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  buildProjectIndex, definitionForTarget, deserializeProjectIndex, findOccurrenceAt, isValidIdentifier,
  modulePortsInOrder, occurrencesForTarget, preprocessVerilog, serializeProjectIndex, type SymbolKind,
} from '../src/app/verilog-index';
import { runSlangLint } from '../src/app/lint';
import {
  formatVeribleSource, normalizeFormatLineRange, parseVeribleLintOutput, runVeribleLint,
  validateFormatArgs, validateLintArgs,
} from '../src/app/verible';
import { loadProject } from '../src/app/project';
import { resolveToolchain } from '../src/app/toolchain';
import type { ProjectData, StyleLintSettings } from '../src/app/protocol';

const toolchain = resolveToolchain(process.cwd(), undefined);

function findVeribleBinary(kind: 'format' | 'lint'): string {
  const exe = `verible-verilog-${kind}${process.platform === 'win32' ? '.exe' : ''}`;
  const envFile = process.env[kind === 'format' ? 'IVSTUDIO_VERIBLE_FORMAT' : 'IVSTUDIO_VERIBLE_LINT'];
  if (envFile && existsSync(envFile)) return envFile;
  const dirs: string[] = [];
  if (process.env.IVSTUDIO_VERIBLE_DIR) dirs.push(process.env.IVSTUDIO_VERIBLE_DIR);
  dirs.push(path.join(process.cwd(), 'vendor/verible'));
  dirs.push('/tmp/opencode/verible');
  for (const dir of dirs) {
    for (const candidate of [path.join(dir, 'bin', exe), path.join(dir, exe)]) {
      if (existsSync(candidate)) return candidate;
    }
  }
  return '';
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
    assert.equal(width.parameterValue, '8');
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

  await test('index: preprocessor macros (parameters, continuations, conditionals, directives)', () => {
    const text = `\`define WIDTH 8
\`define ADD(a, b) ((a) + (b))
\`define MULTI(x) \\
  ((x) + \\
   1)
module macro_top(input [\`WIDTH-1:0] a, output [\`WIDTH-1:0] y);
  assign y = \`ADD(a, 1);
\`ifdef WIDTH
  wire enabled;
\`else
  wire disabled;
\`endif
\`ifdef MISSING_FLAG
\`define HIDDEN 1
\`else
\`define FALLBACK 2
\`endif
  wire [3:0] f = \`MULTI(\`FALLBACK);
\`undef FALLBACK
endmodule
`;
    // Continuation lines are blanked while offsets and line count stay intact.
    const preprocessed = preprocessVerilog(text, new Set());
    assert.equal(preprocessed.length, text.length);
    assert.equal(preprocessed.split('\n').length, text.split('\n').length);
    assert.ok(!preprocessed.includes('MISSING_FLAG'));
    assert.ok(preprocessed.includes('macro_top'));

    const idx = buildProjectIndex([{ path: 'macro.v', text }]);
    const lines = text.split('\n');
    const lineOf = (needle: string) => lines.findIndex(l => l.includes(needle)) + 1;
    const macro = (name: string) => idx.symbols.get(`macro:${name}`)!;
    const width = macro('WIDTH');
    assert.equal(width.kind, 'macro');
    assert.equal(width.file, 'macro.v');
    assert.equal(width.line, lineOf('`define WIDTH 8'));
    assert.equal(width.macroBody, '8');
    assert.equal(width.macroParams, undefined);
    const add = macro('ADD');
    assert.equal(add.macroParams, 'a, b');
    assert.equal(add.macroBody, '((a) + (b))');
    const multi = macro('MULTI');
    assert.equal(multi.line, lineOf('`define MULTI'));
    assert.equal(multi.macroParams, 'x');
    assert.match(multi.macroBody, /\(\(x\) \+/);
    assert.match(multi.macroBody, /1\)/);

    // Inactive branches do not define macros; active else/defined branches do.
    assert.equal(idx.symbols.has('macro:HIDDEN'), false);
    assert.ok(idx.symbols.has('macro:FALLBACK'));
    const fallbackDefs = idx.occurrences.filter(o => o.name === 'FALLBACK' && o.role === 'decl');
    assert.equal(fallbackDefs.length, 1);

    // Macro usages in active code and names in `ifdef/`undef resolve to the macro symbol.
    const widthOcc = occurrencesForTarget(idx, 'macro:WIDTH');
    assert.equal(widthOcc.filter(o => o.role === 'decl').length, 1);
    assert.equal(widthOcc.filter(o => o.role === 'ref').length, 3); // two ranges + `ifdef WIDTH
    assert.ok(widthOcc.every(o => o.file === 'macro.v'));
    const addOcc = occurrencesForTarget(idx, 'macro:ADD');
    assert.equal(addOcc.filter(o => o.role === 'decl').length, 1);
    assert.equal(addOcc.filter(o => o.role === 'ref').length, 1);
    const multiOcc = occurrencesForTarget(idx, 'macro:MULTI');
    assert.equal(multiOcc.filter(o => o.role === 'ref').length, 1);
    const fallbackOcc = occurrencesForTarget(idx, 'macro:FALLBACK');
    assert.equal(fallbackOcc.filter(o => o.role === 'ref').length, 2); // usage + `undef FALLBACK

    // findOccurrenceAt resolves macro name text (not the backtick) and definitions.
    const assignLine = lineOf('assign y = `ADD(a, 1)');
    const assignCol = lines[assignLine - 1].indexOf('`ADD') + 2;
    const addUse = findOccurrenceAt(idx, 'macro.v', assignLine, assignCol);
    assert.equal(addUse?.name, 'ADD');
    assert.equal(addUse?.targetKey, 'macro:ADD');
    const defLine = lineOf('`define WIDTH 8');
    const defCol = lines[defLine - 1].indexOf('WIDTH') + 1;
    const widthDef = findOccurrenceAt(idx, 'macro.v', defLine, defCol);
    assert.equal(widthDef?.role, 'decl');
    assert.equal(widthDef?.targetKey, 'macro:WIDTH');
    assert.equal(definitionForTarget(idx, 'macro:WIDTH')?.line, defLine);

    // Project defines select macro definitions in conditional branches.
    const cfgText = `\`ifdef FEATURE
\`define FEATURE_MACRO 1
\`else
\`define OTHER_MACRO 2
\`endif
module cfg; endmodule
`;
    const cfg = buildProjectIndex([{ path: 'cfg.v', text: cfgText }], { defines: ['FEATURE'] });
    assert.ok(cfg.symbols.has('macro:FEATURE_MACRO'));
    assert.equal(cfg.symbols.has('macro:OTHER_MACRO'), false);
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
  initial fork : fork_blk
    reg [3:0] fork_x;
    begin
      fork_x = 3;
    end
  join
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

    // Named fork/join block locals are scoped too.
    const forkDecl = occs('fork_x').find(o => o.role === 'decl');
    assert.ok(forkDecl?.targetKey?.includes('::block:fork_blk:'));
    assert.ok(refsOnLine('fork_x', lineOf('fork_x = 3')).every(o => o.targetKey === forkDecl!.targetKey));

    // findOccurrenceAt resolves a block-local use via its scoped target.
    const col = text.split('\n')[lineOf('tmp = local_cnt[0]') - 1].indexOf('local_cnt') + 2;
    const occ = findOccurrenceAt(idx, 'scoped.v', lineOf('tmp = local_cnt[0]'), col);
    assert.equal(occ?.name, 'local_cnt');
    assert.ok(occ?.targetKey?.includes('::block:init_blk:'));
  });

  await test('index: `include directives resolve relative and include-dir targets for navigation', () => {
    const userText = `\`include "../inc/defs.vh"
\`include "extra.vh"
module inc_user(input wire a, output wire y);
  assign y = a;
endmodule
`;
    const missingText = `\`include "missing.vh"
module inc_missing; endmodule
`;
    const idx = buildProjectIndex([
      { path: 'rtl/user.v', text: userText },
      { path: 'inc/defs.vh', text: '`define WIDTH 8\n' },
      { path: 'inc/extra.vh', text: '`define EXTRA 1\n' },
      { path: 'rtl/missing.v', text: missingText },
    ], { includeDirs: ['inc'] });
    const includes = idx.occurrences.filter(o => o.role === 'include');
    assert.equal(includes.length, 3);
    const defs = includes.find(o => o.name === '../inc/defs.vh')!;
    assert.equal(defs.file, 'rtl/user.v');
    assert.equal(defs.line, 1);
    assert.equal(defs.targetKey, 'file:inc/defs.vh');
    const extra = includes.find(o => o.name === 'extra.vh')!;
    assert.equal(extra.targetKey, 'file:inc/extra.vh');
    const missing = includes.find(o => o.name === 'missing.vh')!;
    assert.equal(missing.targetKey, undefined);

    const line = userText.split('\n')[0];
    const col = line.indexOf('../inc/defs.vh') + 2;
    const occ = findOccurrenceAt(idx, 'rtl/user.v', 1, col);
    assert.equal(occ?.role, 'include');
    assert.equal(occ?.targetKey, 'file:inc/defs.vh');
    // Included files still index normally as project files.
    assert.ok(idx.modules.has('inc_user'));
  });

  await test('index: include-aware preprocessing activates header defines, resolves cycles and ignores inactive includes', () => {
    const topText = `\`include "defs.vh"
\`include "sub/nested.vh"
module inc_top(input wire clk, output wire y);
\`ifdef HEADER_FLAG
  wire from_header;
\`else
  wire no_header;
\`endif
\`ifdef NESTED_FLAG
  wire nested_on;
\`endif
\`ifdef TEMP_DEF
  wire temp_still_defined;
\`endif
\`ifdef AFTER_UNDEF
  wire after_undef;
\`endif
  assign y = \`HEADER_WIDTH;
endmodule
`;
    const defsText = `\`ifndef DEFS_VH
\`define DEFS_VH
\`define HEADER_FLAG 1
\`define HEADER_WIDTH 8
\`define TEMP_DEF 1
\`include "sub/nested.vh"
\`undef TEMP_DEF
\`endif
`;
    const nestedText = `\`define NESTED_FLAG 1
\`include "defs.vh"
\`define AFTER_UNDEF 1
`;
    const otherText = `\`include "defs.vh"
module inc_other;
\`ifdef HEADER_FLAG
  wire other_header;
\`endif
endmodule
`;
    const disabledText = `\`ifdef NEVER_ENABLED
\`include "defs.vh"
\`endif
module inc_disabled;
\`ifdef HEADER_FLAG
  wire disabled_bad;
\`else
  wire disabled_good;
\`endif
endmodule
`;
    const idx = buildProjectIndex([
      { path: 'rtl/top.v', text: topText },
      { path: 'rtl/defs.vh', text: defsText },
      { path: 'rtl/sub/nested.vh', text: nestedText },
      { path: 'rtl/other.v', text: otherText },
      { path: 'rtl/disabled.v', text: disabledText },
    ]);
    const names = new Set([...idx.symbols.values()].map(symbol => symbol.name));
    assert.ok(names.has('from_header'));
    assert.ok(!names.has('no_header'));
    assert.ok(names.has('nested_on'));
    assert.ok(!names.has('temp_still_defined'));
    assert.ok(names.has('after_undef'));
    assert.ok(names.has('other_header'));
    assert.ok(names.has('disabled_good'));
    assert.ok(!names.has('disabled_bad'));

    // Header macros are indexed once at their definition file and resolve from users.
    const headerMacro = idx.symbols.get('macro:HEADER_FLAG')!;
    assert.equal(headerMacro.kind, 'macro');
    assert.equal(headerMacro.file, 'rtl/defs.vh');
    const headerDecls = occurrencesForTarget(idx, 'macro:HEADER_FLAG').filter(o => o.role === 'decl');
    assert.equal(headerDecls.length, 1);
    assert.equal(headerDecls[0].file, 'rtl/defs.vh');
    const topRefs = occurrencesForTarget(idx, 'macro:HEADER_FLAG').filter(o => o.file === 'rtl/top.v');
    assert.ok(topRefs.some(o => o.role === 'ref'));
    const widthUse = idx.occurrences.find(o => o.file === 'rtl/top.v' && o.name === 'HEADER_WIDTH' && o.role === 'ref');
    assert.equal(widthUse?.targetKey, 'macro:HEADER_WIDTH');
    assert.equal(definitionForTarget(idx, 'macro:HEADER_WIDTH')?.file, 'rtl/defs.vh');

    // `include navigation still resolves inside cyclic/nested headers.
    const includeRefs = idx.occurrences.filter(o => o.role === 'include' && o.file === 'rtl/defs.vh');
    assert.ok(includeRefs.some(o => o.name === 'sub/nested.vh' && o.targetKey === 'file:rtl/sub/nested.vh'));

    // Worker transport round-trip keeps maps and occurrences intact.
    const roundTrip = deserializeProjectIndex(serializeProjectIndex(idx));
    assert.deepEqual([...roundTrip.modules.keys()].sort(), [...idx.modules.keys()].sort());
    assert.equal(roundTrip.symbols.get('macro:HEADER_FLAG')?.file, 'rtl/defs.vh');
    assert.equal(roundTrip.occurrences.length, idx.occurrences.length);
    assert.equal(findOccurrenceAt(roundTrip, 'rtl/top.v', 5, 14)?.targetKey, 'sym:inc_top#from_header');
  });

  await test('index: generate-if constant pruning and generate-for named block scopes', () => {
    const text = `module gen_scope #(parameter USE_A = 1, parameter WIDTH = 4) (
  input wire clk,
  output wire y
);
  localparam ZERO = 0;
  generate
    if (USE_A) begin : gen_a
      wire a_wire;
      sub u_a(.clk(clk));
      assign y = a_wire;
    end else begin : gen_b
      wire b_wire;
      sub u_b(.clk(clk));
      assign y = b_wire;
    end
    if (ZERO) begin : gen_dead
      wire dead_wire;
      sub u_dead(.clk(clk));
    end
    if (WIDTH == 4 && USE_A) begin : gen_expr
      wire expr_wire;
    end
    genvar i;
    for (i = 0; i < 2; i = i + 1) begin : gen_loop
      wire loop_wire;
      sub u_loop(.clk(clk));
    end
  endgenerate
  sub u_top(.clk(clk));
endmodule
`;
    const enabled = buildProjectIndex([{ path: 'gen.v', text }], { defines: [] });
    const enabledNames = new Set([...enabled.symbols.values()].map(symbol => symbol.name));
    assert.ok(enabledNames.has('a_wire'));
    assert.ok(!enabledNames.has('b_wire'));
    assert.ok(!enabledNames.has('dead_wire'));
    assert.ok(enabledNames.has('expr_wire'));
    assert.ok(enabledNames.has('loop_wire'));
    assert.ok(enabledNames.has('u_a'));
    assert.ok(!enabledNames.has('u_b'));
    assert.ok(!enabledNames.has('u_dead'));
    assert.ok(enabledNames.has('u_loop'));
    assert.ok(enabledNames.has('u_top'));
    assert.equal(enabled.symbols.get('sym:gen_scope#u_a')?.kind, 'instance');
    assert.equal(enabled.symbols.get('sym:gen_scope#u_a')?.detail, 'sub');

    // Named generate block declarations stay scoped; active instance hierarchy remains visible.
    const genA = [...enabled.symbols.values()].find(symbol => symbol.name === 'a_wire');
    assert.ok(genA?.key.includes('::block:gen_a:'));
    const loopWire = [...enabled.symbols.values()].find(symbol => symbol.name === 'loop_wire');
    assert.ok(loopWire?.key.includes('::block:gen_loop:'));
    const aRef = enabled.occurrences.find(o => o.name === 'a_wire' && o.role === 'ref');
    assert.ok(aRef?.targetKey?.includes('::block:gen_a:'));
    assert.equal(enabled.occurrences.some(o => o.file === 'gen.v' && o.name === 'u_b'), false);
    assert.equal(enabled.occurrences.some(o => o.file === 'gen.v' && o.name === 'dead_wire'), false);
    assert.ok(enabled.occurrences.some(o => o.name === 'gen_a' || o.name === 'a_wire'));

    // Flipping the parameter prunes the other branch and nested expression.
    const disabledText = text.replace('parameter USE_A = 1', 'parameter USE_A = 0');
    const disabled = buildProjectIndex([{ path: 'gen.v', text: disabledText }]);
    const disabledNames = new Set([...disabled.symbols.values()].map(symbol => symbol.name));
    assert.ok(disabledNames.has('b_wire'));
    assert.ok(!disabledNames.has('a_wire'));
    assert.ok(disabledNames.has('u_b'));
    assert.ok(!disabledNames.has('u_a'));
    assert.ok(!disabledNames.has('expr_wire'));
    assert.ok(!disabledNames.has('dead_wire'));
    assert.ok(disabledNames.has('loop_wire'));
    assert.equal(disabled.symbols.get('sym:gen_scope#u_b')?.kind, 'instance');

    // Unknown conditions include both branches rather than pruning unsafely.
    const unknownText = text.replace('if (USE_A) begin : gen_a', 'if (UNKNOWN_PARAM) begin : gen_a');
    const unknown = buildProjectIndex([{ path: 'gen.v', text: unknownText }]);
    const unknownNames = new Set([...unknown.symbols.values()].map(symbol => symbol.name));
    assert.ok(unknownNames.has('a_wire'));
    assert.ok(unknownNames.has('b_wire'));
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

  await test('verible: argument validation, line ranges and output parsing', () => {
    assert.deepEqual(
      validateLintArgs('--ruleset=all --rules=+signal-name-style --check_syntax=true'),
      ['--ruleset=all', '--rules=+signal-name-style', '--check_syntax=true'],
    );
    for (const bad of [
      '; rm -rf /', '--rules=$(whoami)', '--ruleset=oops', '--autofix=inplace',
      '--rules_config=/etc/passwd', '--rules', 'foo', '--check_syntax=maybe',
    ]) {
      assert.throws(() => validateLintArgs(bad), /[\u4e00-\u9fff]/, `lint arg should be rejected: ${bad}`);
    }
    assert.deepEqual(
      validateFormatArgs('--column_limit=100 --indentation_spaces=2 --port_declarations_alignment=align --try_wrap_long_lines=false --line_terminator=CRLF'),
      ['--column_limit=100', '--indentation_spaces=2', '--port_declarations_alignment=align', '--try_wrap_long_lines=false', '--line_terminator=CRLF'],
    );
    for (const bad of [
      '--inplace=true', '--lines=1-2', '--column_limit=0', '--column_limit=-1', '--column_limit=99999',
      '--indentation_spaces=100', '--assignment_statement_alignment=weird', '--flagfile=/tmp/x',
      '; echo x', '--stdin_name=x', '--lines=1', '--failsafe_success=true',
    ]) {
      assert.throws(() => validateFormatArgs(bad), /[\u4e00-\u9fff]/, `format arg should be rejected: ${bad}`);
    }
    assert.equal(normalizeFormatLineRange(undefined), undefined);
    assert.deepEqual(normalizeFormatLineRange({ start: 2, end: 3 }), { start: 2, end: 3 });
    assert.throws(() => normalizeFormatLineRange({ start: 0, end: 2 }), /[\u4e00-\u9fff]/);
    assert.throws(() => normalizeFormatLineRange({ start: 4, end: 2 }), /[\u4e00-\u9fff]/);

    const output = [
      '/tmp/work/src/rtl/top.v:2:6-12: Signal name does not match the naming convention defined by regex pattern: [a-z_0-9]+ [Style: signal-conventions] [signal-name-style]',
      '/tmp/work/src/rtl/top.v:2:6-12: Signal name does not match the naming convention defined by regex pattern: [a-z_0-9]+ [Style: signal-conventions] [signal-name-style]',
      'rtl/top.v:4:1: Declared module does not match the first dot-delimited component of file name: "top" [Style: file-names] [module-filename]',
      '/tmp/work/src/rtl/top.v:6:10: syntax error at token ";"',
      '-:3:1-9: syntax error at token "endmodule"',
      '/tmp/work/src/rtl/top.v: /tmp/work/src/rtl/top.v:8:3: lexical error at token "x"',
      '/tmp/work/src/not_a_diag.txt: No such file or directory',
    ].join('\n');
    const diags = parseVeribleLintOutput(output, '/tmp/work/src', '/tmp/work/src');
    assert.equal(diags.length, 5, JSON.stringify(diags));
    assert.ok(diags.every(d => d.source === 'verible'));
    const signal = diags.find(d => d.line === 2)!;
    assert.equal(signal.file, 'rtl/top.v');
    assert.equal(signal.column, 6);
    assert.equal(signal.severity, 'warning');
    assert.match(signal.message, /Signal name does not match/);
    assert.match(signal.message, /\[signal-name-style\]$/);
    assert.doesNotMatch(signal.message, /Style:/);
    const filename = diags.find(d => d.line === 4)!;
    assert.equal(filename.file, 'rtl/top.v');
    assert.equal(filename.severity, 'warning');
    assert.match(filename.message, /\[module-filename\]$/);
    const syntax = diags.find(d => d.line === 6)!;
    assert.equal(syntax.severity, 'error');
    assert.equal(syntax.file, 'rtl/top.v');
    const stdinSyntax = diags.find(d => d.line === 3)!;
    assert.equal(stdinSyntax.file, '');
    assert.equal(stdinSyntax.severity, 'error');
    const lexical = diags.find(d => d.line === 8)!;
    assert.equal(lexical.severity, 'error');
    assert.equal(lexical.file, 'rtl/top.v');
  });

  await test('verible: disabled and missing-tool lint cases return safely', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-verible-off-'));
    try {
      await writeFile(path.join(dir, 'sample.v'), 'module sample;\n  wire A;\nendmodule\n');
      const project = await loadProject(dir);
      const withStyle = (styleLint: StyleLintSettings): ProjectData => ({
        ...project, config: { ...project.config, styleLint },
      });
      const disabled = await runVeribleLint(withStyle({ enabled: false, preset: 'all', rulesFile: '', args: '' }), '', []);
      assert.equal(disabled.ok, true);
      assert.deepEqual(disabled.diagnostics, []);
      assert.equal(disabled.error, undefined);

      const missing = await runVeribleLint(withStyle({ enabled: true, preset: 'default', rulesFile: '', args: '' }), '', []);
      assert.equal(missing.ok, false);
      assert.ok(missing.error && /未找到 Verible 样式检查工具/.test(missing.error), missing.error);

      const badArg = await runVeribleLint(
        withStyle({ enabled: true, preset: 'default', rulesFile: '', args: '--autofix=inplace' }),
        process.execPath, [],
      );
      assert.ok(badArg.error && /不支持的 Verible 样式检查参数/.test(badArg.error), badArg.error);

      const badPath = await runVeribleLint(
        withStyle({ enabled: true, preset: 'default', rulesFile: '../escape.rules', args: '' }),
        process.execPath, [],
      );
      assert.ok(badPath.error && /路径/.test(badPath.error), badPath.error);

      const missingRules = await runVeribleLint(
        withStyle({ enabled: true, preset: 'default', rulesFile: 'missing.rules', args: '' }),
        process.execPath, [],
      );
      assert.ok(missingRules.error && /规则配置文件不存在/.test(missingRules.error), missingRules.error);

      const missingFormat = await formatVeribleSource('', { text: 'module x;\nendmodule\n' });
      assert.equal(missingFormat.ok, false);
      assert.match(missingFormat.error ?? '', /未找到 Verible 格式化工具/);
      const emptyFormat = await formatVeribleSource('', { text: '' });
      assert.equal(emptyFormat.ok, true);
      assert.equal(emptyFormat.text, '');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('verible: formatter/linter integration with official release binaries', async () => {
    const formatBin = findVeribleBinary('format');
    const lintBin = findVeribleBinary('lint');
    if (!formatBin || !lintBin) {
      console.log('  (skipped: Verible binaries not found; set IVSTUDIO_VERIBLE_DIR or extract to /tmp/opencode/verible)');
      return;
    }
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-verible-int-'));
    try {
      const source = 'module style_test;\n  wire BadName = 1\'b0;\nendmodule\n';
      await writeFile(path.join(dir, 'style_test.v'), source);
      await writeFile(path.join(dir, 'custom.rules'), '+signal-name-style\n');
      const project = await loadProject(dir);
      const withStyle = (styleLint: StyleLintSettings): ProjectData => ({
        ...project, config: { ...project.config, styleLint },
      });
      const allResult = await runVeribleLint(
        withStyle({ enabled: true, preset: 'all', rulesFile: '', args: '' }), lintBin, [],
      );
      assert.equal(allResult.error, undefined, allResult.error);
      assert.equal(allResult.ok, false, allResult.log);
      const signalDiag = allResult.diagnostics.find(d =>
        d.source === 'verible' && d.file === 'style_test.v' && d.line === 2 && /signal-name-style/.test(d.message));
      assert.ok(signalDiag, JSON.stringify(allResult.diagnostics));
      assert.equal(signalDiag!.severity, 'warning');

      const overlayResult = await runVeribleLint(
        withStyle({ enabled: true, preset: 'all', rulesFile: '', args: '' }), lintBin,
        [{ path: 'style_test.v', text: 'module style_test;\n  wire ok_name = 1\'b0;\n  wire BadBuffer = 1\'b0;\nendmodule\n' }],
      );
      assert.equal(overlayResult.error, undefined, overlayResult.error);
      assert.ok(overlayResult.diagnostics.some(d =>
        d.source === 'verible' && d.file === 'style_test.v' && d.line === 3 && /signal-name-style/.test(d.message)),
      JSON.stringify(overlayResult.diagnostics));

      const rulesResult = await runVeribleLint(
        withStyle({ enabled: true, preset: 'default', rulesFile: 'custom.rules', args: '' }), lintBin, [],
      );
      assert.equal(rulesResult.error, undefined, rulesResult.error);
      assert.ok(rulesResult.diagnostics.some(d => d.file === 'style_test.v' && /signal-name-style/.test(d.message)),
        JSON.stringify(rulesResult.diagnostics));

      const src = 'module m(input wire clk,output reg [3:0] q);\nalways @(posedge clk) q<=q+1;\nendmodule\n';
      const fmt = await formatVeribleSource(formatBin, { text: src, file: 'm.v' });
      assert.equal(fmt.ok, true, fmt.error);
      assert.match(fmt.text!, /input wire clk,[\s\S]*output reg \[3:0\] q/);
      assert.match(fmt.text!, /q <= q \+ 1;/);

      const partial = await formatVeribleSource(formatBin, { text: src, file: 'm.v', lineRange: { start: 2, end: 2 } });
      assert.equal(partial.ok, true, partial.error);
      assert.match(partial.text!, /^module m\(input wire clk,output reg \[3:0\] q\);$/m);
      assert.match(partial.text!, /q <= q \+ 1;/);

      const broken = await formatVeribleSource(formatBin, { text: 'module m;\nwire a = ;\nendmodule\n', file: 'm.v' });
      assert.equal(broken.ok, false);
      assert.ok(broken.error && /[\u4e00-\u9fff]/.test(broken.error), broken.error);
      assert.ok((broken.diagnostics ?? []).some(d => d.line === 2 && d.severity === 'error'), JSON.stringify(broken.diagnostics));

      const badArg = await formatVeribleSource(formatBin, { text: src, args: '--inplace=true' });
      assert.equal(badArg.ok, false);
      assert.ok(badArg.error && /不支持的 Verible 格式化参数/.test(badArg.error), badArg.error);

      const missing = await formatVeribleSource('', { text: src });
      assert.equal(missing.ok, false);
      assert.ok(missing.error && /未找到 Verible 格式化工具/.test(missing.error), missing.error);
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
