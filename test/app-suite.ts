/*
 * Unit tests for renderer-independent application modules:
 * VCD parser/formatting, Icarus diagnostic parser, project model helpers.
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  VcdParser, formatTicks, formatTimePs, formatValue, valueAtTime, normalizeBits,
  type VcdData,
} from '../src/app/vcd';
import {
  VCD_WORKER_PROTOCOL_VERSION, VcdDeltaTracker, applyVcdDelta, createVcdMirror,
  createVcdWorkerState, handleVcdWorkerRequest,
} from '../src/app/vcd-worker-core';
import { parseIcarusDiagnostics } from '../src/app/iverilog';
import {
  compileFileList, createProjectFile, defaultConfig, deleteProjectDirectory, deleteProjectFile,
  deleteProjectPath, loadProject, moveProjectPath, normalizeConfig, normalizeTiming,
  pickDefaultTop, renameProjectFile, renameProjectPath, safeResolve, saveProjectConfig,
} from '../src/app/project';
import {
  autosaveEntries, createAutosaveStore, normalizeAutosaveStore, remapAutosaveStore,
  serializeAutosaveStore, withAutosaveRecord, withoutAutosaveRecord,
} from '../src/app/autosave';
import {
  PROJECT_TEMPLATES, renderTemplateFiles,
} from '../src/app/templates';
import {
  NonEmptyDirectoryError, buildTemplateConfig, scaffoldProject,
} from '../src/app/project-scaffold';
import { VCD_PROBE_MODULE, vcdProbeArgs, vcdProbeSource, verilogStringLiteral } from '../src/icarus-vcd';
import { conditionSignals, evaluateBreakpointCondition, formatBreakpointLog } from '../src/app/breakpoints';
import { buildModuleHierarchy, isTbModuleName } from '../src/app/module-hierarchy';
import {
  analyzeModuleDependencies, filterDependencyGraph, findDuplicateModuleDefinitions,
  renderDependencyDiagram, type DependencyEdge, type DependencyNode,
} from '../src/app/dependency-graph';
import { resolveWaveSignalDeclaration } from '../src/app/wave-signal-reveal';
import { buildProjectIndex, deserializeProjectIndex, serializeProjectIndex } from '../src/app/verilog-index';
import { inlayHintsForFile } from '../src/app/inlay-hints';
import {
  generateModuleSkeleton, planQuickFixes, resolveIncludeTargetPath, suggestModuleFilePath,
} from '../src/app/quick-fixes';
import {
  compareWaveforms, comparisonReportText, formatCompareValue, parseVcdText, selectComparisonVars,
} from '../src/app/waveform-compare';
import {
  computeRangeStats, countChangesInRange, normalizeWaveGroupEntries, normalizeWaveGroups, reorderByInsertion,
} from '../src/app/waveform-analysis';
import { buildReplacePreview, replaceText, searchFiles, searchText } from '../src/app/search';
import {
  DEFAULT_NETLIST_PALETTE, NETLIST_PALETTE_PRESETS, findPalettePreset, normalizeNetlistPalette,
} from '../src/netlist-palette';
import {
  fullQisWaveView, normalizeQisWaveView, panQisWaveView, qisWaveTickToX, qisWaveXToTick, zoomQisWaveView,
} from '../src/app/qis-wave-view';
import {
  LARGE_SCOPE_RENDER_LIMIT, QIS_MAX_BITS, QIS_MAX_PARTS, qisInteractivePolicy, shouldDeferScopeRender,
} from '../src/app/netlist-scale';
import type { PortInfo } from '../src/app/protocol';
import { extractFsms, extractFsmsFromFiles } from '../src/app/fsm';
import { renderFsmDiagram } from '../src/app/fsm-view';
import {
  findFreeTimelineTime, findSimSignalName, simTicksToNs, snapTimelineTime, stimulusValueAtTime,
  timelineNewEventValue, timelineSvgTimeFromClientX, timelineSvgXForTime,
} from '../src/app/stimulus';
import { filterQuickOpenFiles, fuzzyFilter, fuzzyMatch } from '../src/app/command-palette';
import {
  canGoBack, canGoForward, createNavHistory, currentNavLocation, goBackNav, goForwardNav,
  recordNavLocation, updateCurrentNavLocation,
} from '../src/app/nav-history';
import {
  generateModuleInstance, moduleAtPosition, moduleSignalNames, moduleSignatureFromIndex,
} from '../src/app/module-instance';
import { computeVerilogFoldingRanges } from '../src/app/verilog-folding';
import {
  checksOverviewCounts, filterStimulusSummaries, summarizeStimulusReadResults, summarizeStimulusText,
} from '../src/app/checks-overview';
import { listStimulusChecks } from '../src/app/checks-files';
import { resolveToolchain } from '../src/app/toolchain';
import {
  collectModuleDoc, generateModuleHeaderComment, insertCommentBeforeLine, rangeWidthFromText,
  renderModuleMarkdown, renderProjectMarkdown,
} from '../src/app/module-docs';
import {
  WAVEFORM_FILE_FILTERS, detectWaveformFormat, waveformConverterForFormat, waveformConverterTool,
  waveformFormatFromPath, type WaveformFormat,
} from '../src/app/waveform-format';
import { convertWaveformToVcd, converterEnv } from '../src/app/waveform-convert';
import { resolveToolchain, resolveWaveformConverters } from '../src/app/toolchain';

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

const SAMPLE_VCD = `$date
\tFri Jan  1 00:00:00 2027
$end
$version
\tIcarus Verilog
$end
$comment
multi-line comment
$end
$timescale
\t1ns
$end
$scope module tb $end
$var wire 1 ! clk $end
$var reg 8 " d [7:0] $end
$var wire 1 # y $end
$var real 64 r re $end
$scope module u $end
$var reg 8 $ q [7:0] $end
$upscope $end
$upscope $end
$enddefinitions $end
$dumpvars
0!
b00000000 "
x#
r0 r
b0 $
$end
#5
1!
#10
0!
b10100011 "
b10100011 $
r1.5 r
#15
1!
#20
0!
b1 "
`;

function parseVcd(source: string, chunkSize = 0): VcdParser {
  const parser = new VcdParser();
  if (chunkSize > 0) {
    for (let i = 0; i < source.length; i += chunkSize) parser.append(source.slice(i, i + chunkSize));
  } else {
    parser.append(source);
  }
  parser.finish();
  return parser;
}

async function main(): Promise<void> {
  await test('VCD header: scopes, vars, ranges, timescale and real declarations', () => {
    const parser = parseVcd(SAMPLE_VCD);
    const data = parser.data;
    assert.equal(data.headerDone, true);
    assert.equal(data.timescalePs, 1000);
    assert.equal(data.timescaleText, '1ns');
    const names = data.vars.map(v => `${v.path}|${v.range ?? ''}|${v.width}|${v.type}`);
    assert.deepEqual(names, [
      'tb.clk||1|wire',
      'tb.d|[7:0]|8|reg',
      'tb.y||1|wire',
      'tb.re||64|real',
      'tb.u.q|[7:0]|8|reg',
    ]);
    assert.equal(data.varByPath.get('tb.d')?.displayPath, 'tb.d[7:0]');
    assert.equal(data.varByPath.get('tb.u.q')?.displayPath, 'tb.u.q[7:0]');
    assert.equal(data.maxTime, 20);
    assert.equal(data.realIds.has('r'), true);
  });

  await test('VCD value changes, incremental chunk boundaries and initial values', () => {
    const whole = parseVcd(SAMPLE_VCD).data;
    for (const chunkSize of [1, 3, 7, 16, 64]) {
      const data = parseVcd(SAMPLE_VCD, chunkSize).data;
      assert.deepEqual(data.vars.map(v => v.path), whole.vars.map(v => v.path), `vars @${chunkSize}`);
      assert.equal(data.maxTime, 20, `maxTime @${chunkSize}`);
      const clk = data.varByPath.get('tb.clk')!;
      assert.equal(valueAtTime(data, clk, 0), '0');
      assert.equal(valueAtTime(data, clk, 4), '0');
      assert.equal(valueAtTime(data, clk, 5), '1');
      assert.equal(valueAtTime(data, clk, 10), '0');
      assert.equal(valueAtTime(data, clk, 14), '0');
      assert.equal(valueAtTime(data, clk, 15), '1');
      assert.equal(valueAtTime(data, clk, 20), '0');
      const d = data.varByPath.get('tb.d')!;
      assert.equal(valueAtTime(data, d, 0), '00000000');
      assert.equal(valueAtTime(data, d, 9), '00000000');
      assert.equal(valueAtTime(data, d, 10), '10100011');
      assert.equal(valueAtTime(data, d, 19), '10100011');
      assert.equal(valueAtTime(data, d, 20), '00000001');
      const y = data.varByPath.get('tb.y')!;
      assert.equal(valueAtTime(data, y, 0), 'x');
      const q = data.varByPath.get('tb.u.q')!;
      assert.equal(valueAtTime(data, q, 0), '00000000');
      assert.equal(valueAtTime(data, q, 10), '10100011');
      const re = data.varByPath.get('tb.re')!;
      assert.equal(valueAtTime(data, re, 0), '0');
      assert.equal(valueAtTime(data, re, 10), '1.5');
    }
  });

  await test('value formatting: radix, unknown states, width normalization', () => {
    assert.equal(formatValue('10100011', 8, 'hex'), 'A3');
    assert.equal(formatValue('10100011', 8, 'dec'), '163');
    assert.equal(formatValue('10100011', 8, 'oct'), '243');
    assert.equal(formatValue('10100011', 8, 'bin'), '10100011');
    assert.equal(formatValue('00001111', 8, 'hex'), 'F');
    assert.equal(formatValue('xxxxxxxx', 8, 'hex'), 'xx');
    assert.equal(formatValue('zzzzzzzz', 8, 'bin'), 'zzzzzzzz');
    assert.equal(formatValue('0000xxxx', 8, 'hex'), '0x');
    assert.equal(formatValue('1010', 8, 'hex'), 'A');
    assert.equal(formatValue('1010', 8, 'bin'), '00001010');
    assert.equal(formatValue('1x', 4, 'dec'), 'X');
    // Signed decimal two's-complement formatting.
    assert.equal(formatValue('01111111', 8, 'sdec'), '127');
    assert.equal(formatValue('11111111', 8, 'sdec'), '-1');
    assert.equal(formatValue('10000000', 8, 'sdec'), '-128');
    assert.equal(formatValue('1', 1, 'sdec'), '-1');
    assert.equal(formatValue('0', 1, 'sdec'), '0');
    assert.equal(formatValue('xxxxxxxx', 8, 'sdec'), 'x');
    assert.equal(formatValue('zzzzzzzz', 8, 'sdec'), 'z');
    assert.equal(formatValue('0000xxxx', 8, 'sdec'), 'X');
    // ASCII byte formatting: printable characters direct, non-printable escaped.
    assert.equal(formatValue('01000001', 8, 'ascii'), 'A');
    assert.equal(formatValue('0100000101000010', 16, 'ascii'), 'AB');
    assert.equal(formatValue('00100000', 8, 'ascii'), ' ');
    assert.equal(formatValue('00000000', 8, 'ascii'), '\\x00');
    assert.equal(formatValue('00001010', 8, 'ascii'), '\\x0A');
    assert.equal(formatValue('11111111', 8, 'ascii'), '\\xFF');
    assert.equal(formatValue('01011100', 8, 'ascii'), '\\\\');
    assert.equal(formatValue('0000110001000001', 16, 'ascii'), '\\x0CA');
    assert.equal(formatValue('0101', 4, 'ascii'), '\\x05');
    assert.equal(formatValue('xxxxxxxx', 8, 'ascii'), 'x');
    assert.equal(formatValue('zzzzzzzz', 8, 'ascii'), 'z');
    assert.equal(formatValue('0000xxxx', 8, 'ascii'), 'X');
    assert.equal(normalizeBits('1', 4), '0001');
    assert.equal(normalizeBits('x1', 4), 'xxx1');
    assert.equal(normalizeBits('101010', 4), '1010');
    assert.equal(formatTimePs(31000), '31 ns');
    assert.equal(formatTimePs(1500), '1.5 ns');
    assert.equal(formatTimePs(1_000_000), '1 µs');
    assert.equal(formatTimePs(500), '500 ps');
    assert.equal(formatTicks(31000, 1), '31 ns');
    assert.equal(formatTicks(20, 1000), '20 ns');
  });

  await test('VCD parser handles trailing line without newline and missing timescale default', () => {
    const src = '$scope module t $end\n$var wire 1 ! a $end\n$upscope $end\n$enddefinitions $end\n#1\n1!';
    const parser = new VcdParser();
    parser.append(src);
    parser.finish();
    assert.equal(parser.data.timescalePs, 1);
    assert.equal(parser.data.maxTime, 1);
    assert.equal(valueAtTime(parser.data, parser.data.vars[0], 1), '1');
  });

  await test('Icarus diagnostics parser maps overlay paths and severities', () => {
    const overlay = '/tmp/ivstudio-overlay-test';
    const log = [
      'tb.v:7: error: Unable to bind wire/reg/memory `foo\' in `tb\'',
      'tb.v:2: syntax error',
      "tb.v:1:      : 'b' is declared here as a wire.",
      'warning: implicit definition of wire `w\'',
      `${overlay}/rtl/dut.v:14: warning: Port 1 (a) of dut expects 8 bits`,
      'missing.v: No such file or directory',
      'error: Unable to find the root module "tb"',
      '1 error(s) during elaboration.',
      '',
    ].join('\n');
    const diags = parseIcarusDiagnostics(log, overlay, '/tmp/proj');
    assert.deepEqual(diags.map(d => [d.file, d.line, d.severity]), [
      ['tb.v', 7, 'error'],
      ['tb.v', 2, 'error'],
      ['tb.v', 1, 'info'],
      ['', 0, 'warning'],
      ['rtl/dut.v', 14, 'warning'],
      ['missing.v', 0, 'error'],
      ['', 0, 'error'],
    ]);
    assert.equal(diags[0].message, "Unable to bind wire/reg/memory `foo' in `tb'");
    assert.equal(diags[2].message, "'b' is declared here as a wire.");
    const generated = parseIcarusDiagnostics(`${overlay}/.ivstudio_vcd_probe.v:2: error: bad`, overlay, '/tmp/proj');
    assert.equal(generated[0].file, '');
  });

  await test('VCD probe source generation and escaping', () => {
    const source = vcdProbeSource({ top: 'tb', vcdPath: 'wave "x".vcd', depth: 2 });
    assert.match(source, new RegExp(`module ${VCD_PROBE_MODULE};`));
    assert.match(source, /\$dumpfile\("wave \\"x\\"\.vcd"\);/);
    assert.match(source, /\$dumpvars\(2, tb\);/);
    assert.deepEqual(vcdProbeArgs('tb'), ['-s', 'tb', '-s', VCD_PROBE_MODULE]);
    assert.equal(verilogStringLiteral('a\\b'), '"a\\\\b"');
    assert.throws(() => vcdProbeSource({ top: 'bad-name', vcdPath: 'x' }), /unsupported top/);
    assert.throws(() => vcdProbeSource({ top: 'tb', vcdPath: 'x', depth: -1 }), /invalid depth/);
  });

  await test('breakpoint condition expressions and log templates', () => {
    const values: Record<string, { bits: string; width: number }> = {
      count: { bits: '11111111', width: 8 },
      state: { bits: '0010', width: 4 },
      valid: { bits: '1', width: 1 },
      xval: { bits: '0000000x', width: 8 },
    };
    const lookup = (name: string) => values[name] ?? null;
    assert.deepEqual(evaluateBreakpointCondition("count == 8'hFF", lookup), { ok: true, value: true });
    assert.deepEqual(evaluateBreakpointCondition('count == 0xff && valid', lookup), { ok: true, value: true });
    assert.deepEqual(evaluateBreakpointCondition('state != 2 || !valid', lookup), { ok: true, value: false });
    assert.deepEqual(evaluateBreakpointCondition('(state == 2 || count < 10) && valid', lookup), { ok: true, value: true });
    assert.deepEqual(evaluateBreakpointCondition('count >= 255 && state <= 2', lookup), { ok: true, value: true });
    assert.deepEqual(evaluateBreakpointCondition('xval == 0', lookup), { ok: true, value: false });
    assert.deepEqual(evaluateBreakpointCondition('xval !== 0', lookup), { ok: true, value: true });
    assert.deepEqual(evaluateBreakpointCondition('count', lookup), { ok: true, value: true });
    const missing = evaluateBreakpointCondition('missing == 1', lookup);
    assert.equal(missing.ok, false);
    assert.match(missing.error ?? '', /未找到信号/);
    assert.equal(evaluateBreakpointCondition('count ==', lookup).ok, false);

    const log = formatBreakpointLog('count={count:hex} state={state:bin} dec={count:dec} {missing}', lookup);
    assert.match(log.text, /count=FF state=0010 dec=255/);
    assert.ok(log.errors.some(e => e.includes('missing')));
  });

  await test('breakpoint conditions: bit selects, arithmetic, shifts, bitwise ops and system functions', () => {
    const values: Record<string, { bits: string; width: number; signed?: boolean }> = {
      count: { bits: '11111111', width: 8 },
      word: { bits: '0001001000110100', width: 16 }, // 0x1234
      neg: { bits: '11111100', width: 8, signed: true }, // -4
      valid: { bits: '1', width: 1 },
      xval: { bits: '0000000x', width: 8 },
    };
    const lookup = (name: string) => values[name] ?? null;
    const yes = [
      "count[3:0] == 4'hF",
      "count[7:4] == 4'hF",
      "word[11:4] == 8'h23",
      'word[0] == 0 && word[2] == 1',
      "(word + 16'h0001) == 16'h1235",
      "(word >> 4) == 16'h0123",
      "(word << 4) == 16'h2340",
      "(word & 16'h00FF) == 8'h34",
      "(word | 16'h0001) == 16'h1235",
      "(word ^ 16'h1234) == 0",
      '(count - 1) / 2 == 127',
      'word % 16 == 4',
      '1 + 2 * 3 == 7',
      '(1 + 2) * 3 == 9',
      'word ** 2 == 21715600',
      '$clog2(word) == 13',
      '$signed(neg) == -4',
      'neg < 0 && neg + 1 == -3',
      '$unsigned(neg) == 252',
      '~4\'h0 == 4\'hF',
      '!valid || (word ^ 16\'h1234) == 0',
      "(word[15:12] + word[7:4]) == 4",
    ];
    for (const expr of yes) {
      const result = evaluateBreakpointCondition(expr, lookup);
      assert.deepEqual(result, { ok: true, value: true }, `${expr}: ${JSON.stringify(result)}`);
    }
    assert.deepEqual(evaluateBreakpointCondition('valid && xval[0] == 1', lookup), { ok: true, value: false });
    assert.deepEqual(evaluateBreakpointCondition('xval[0:0] == 0', lookup), { ok: true, value: false });
    assert.equal(evaluateBreakpointCondition('count &', lookup).ok, false);
    assert.equal(evaluateBreakpointCondition('count / 0 == 1', lookup).ok, false);
    assert.equal(evaluateBreakpointCondition('$unknown(1)', lookup).ok, false);
    assert.deepEqual(conditionSignals("count[3:0] == 4'hF && $clog2(word) > 2"), ['count', 'word']);
  });

  await test('netlist palette: defaults, presets and project config normalization', () => {
    assert.deepEqual(normalizeNetlistPalette(null), DEFAULT_NETLIST_PALETTE);
    assert.deepEqual(normalizeNetlistPalette({ logic1: ' #ABC ', background: '#12', critical: 'red', unknown: '#fff' }), {
      ...DEFAULT_NETLIST_PALETTE,
      logic1: '#aabbcc',
    });
    for (const preset of NETLIST_PALETTE_PRESETS) {
      assert.deepEqual(normalizeNetlistPalette(preset.palette), preset.palette);
      assert.equal(findPalettePreset(preset.palette), preset.id);
    }
    assert.equal(findPalettePreset({ ...DEFAULT_NETLIST_PALETTE, logic0: '#010203' }), 'custom');
    const config = normalizeConfig({ name: 'demo', netlistPalette: { logic1: '#F0A', cellFill: '#112233' } }, 'fallback');
    assert.equal(config.name, 'demo');
    assert.equal(config.netlistPalette.logic1, '#ff00aa');
    assert.equal(config.netlistPalette.cellFill, '#112233');
    assert.equal(config.netlistPalette.logic0, DEFAULT_NETLIST_PALETTE.logic0);
    assert.deepEqual(defaultConfig('x').netlistPalette, DEFAULT_NETLIST_PALETTE);
  });

  await test('QIS waveform view: zoom/pan clamping and coordinate mapping', () => {
    assert.deepEqual(fullQisWaveView(2000), { start: 0, end: 2000 });
    assert.deepEqual(fullQisWaveView(0), { start: 0, end: 1 });
    assert.deepEqual(normalizeQisWaveView({ start: 3000, end: 4000 }, 2000), { start: 1000, end: 2000 });
    assert.deepEqual(normalizeQisWaveView({ start: 10, end: 5 }, 2000), { start: 0, end: 2000 });
    assert.deepEqual(zoomQisWaveView({ start: 0, end: 1000 }, 0.5, 500, 1000), { start: 250, end: 750 });
    assert.deepEqual(zoomQisWaveView({ start: 0, end: 1000 }, 0.5, 0, 1000), { start: 0, end: 500 });
    assert.deepEqual(zoomQisWaveView({ start: 100, end: 200 }, 100, 150, 1000), { start: 0, end: 1000 });
    const tiny = zoomQisWaveView({ start: 0, end: 1000 }, 0.0001, 500, 1000);
    assert.ok(tiny.end - tiny.start < 100 && tiny.start <= 500 && tiny.end >= 500);
    assert.deepEqual(panQisWaveView({ start: 200, end: 400 }, -500, 1000), { start: 0, end: 200 });
    assert.deepEqual(panQisWaveView({ start: 200, end: 400 }, 900, 1000), { start: 800, end: 1000 });
    const view = { start: 200, end: 600 };
    assert.equal(qisWaveXToTick(122, 122, 500, view, 1000), 200);
    assert.equal(qisWaveXToTick(500, 122, 500, view, 1000), 600);
    assert.equal(qisWaveXToTick(311, 122, 500, view, 1000), 400);
    assert.ok(Math.abs(qisWaveTickToX(400, 122, 500, view, 1000) - 311) < 0.01);
    assert.equal(qisWaveXToTick(-100, 122, 500, view, 1000), 200);
    assert.equal(qisWaveXToTick(9999, 122, 500, view, 1000), 600);
  });

  await test('large netlist policy: QIS thresholds and deferred scope rendering', () => {
    assert.equal(QIS_MAX_PARTS, 50000);
    assert.equal(QIS_MAX_BITS, 400000);
    assert.equal(qisInteractivePolicy({ totalParts: QIS_MAX_PARTS, bitCount: QIS_MAX_BITS }).interactive, true);
    const tooManyParts = qisInteractivePolicy({ totalParts: QIS_MAX_PARTS + 1, bitCount: 100 });
    assert.equal(tooManyParts.interactive, false);
    assert.match(tooManyParts.reason, /50001/);
    const tooManyBits = qisInteractivePolicy({ totalParts: 10, bitCount: QIS_MAX_BITS + 1 });
    assert.equal(tooManyBits.interactive, false);
    assert.match(tooManyBits.reason, /400001/);
    assert.equal(shouldDeferScopeRender(LARGE_SCOPE_RENDER_LIMIT), false);
    assert.equal(shouldDeferScopeRender(LARGE_SCOPE_RENDER_LIMIT + 1), true);
  });

  await test('project model: discovery, top detection, config save/load, path safety', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-project-'));
    try {
      await mkdir(path.join(dir, 'rtl'), { recursive: true });
      await mkdir(path.join(dir, 'tb'), { recursive: true });
      await mkdir(path.join(dir, 'node_modules'), { recursive: true });
      await writeFile(path.join(dir, 'rtl', 'alu.v'), 'module alu(input a, output y); assign y = a; endmodule\n');
      await writeFile(path.join(dir, 'rtl', 'defs.vh'), '`define WIDTH 8\n');
      await writeFile(path.join(dir, 'tb', 'tb_alu.v'), 'module tb_alu;\n  // module commented_out;\n  alu u();\nendmodule\n');
      await writeFile(path.join(dir, 'node_modules', 'ignored.v'), 'module ignored; endmodule\n');
      await writeFile(path.join(dir, 'README.md'), '# demo\n');

      const project = await loadProject(dir);
      assert.equal(project.hasProjectFile, false);
      assert.deepEqual(project.verilogFiles, ['rtl/alu.v', 'rtl/defs.vh', 'tb/tb_alu.v']);
      assert.deepEqual(project.modules, ['alu', 'tb_alu']);
      assert.equal(project.config.top, 'tb_alu');
      assert.equal(project.config.standard, '2005');
      assert.deepEqual(project.config.timing, { clockPeriodNs: 1, endNs: 100, delaysNs: {} });
      assert.equal(pickDefaultTop(['a', 'b']), '');
      assert.equal(pickDefaultTop(['foo', 'tb_foo']), 'tb_foo');
      assert.equal(pickDefaultTop(['tb', 'tb2']), 'tb');

      const files = compileFileList(project.config, project.verilogFiles);
      assert.deepEqual(files, ['rtl/alu.v', 'tb/tb_alu.v']);
      const treeNames = project.files.map(f => f.name);
      assert.deepEqual(treeNames, ['rtl', 'tb']);

      assert.throws(() => safeResolve(dir, '../outside.v'), /超出项目目录/);
      assert.throws(() => safeResolve(dir, '/etc/passwd'), /无效的项目内路径/);
      assert.equal(safeResolve(dir, 'rtl/alu.v'), path.join(dir, 'rtl', 'alu.v'));

      const updated = await saveProjectConfig(dir, {
        ...project.config, standard: '2001', top: 'alu',
        includes: ['rtl'], defines: ['SIM=1'], plusargs: ['+HEX=1'], files: ['rtl/alu.v'], autoVcd: false, vcdDepth: 2,
        referenceVcd: ' /tmp/golden-waves.vcd ',
        timing: { clockPeriodNs: 10, endNs: 250, delaysNs: { '$_XOR_': 0.5 } },
        debug: {
          breakpoints: [
            { file: 'tb/tb_alu.v', line: 3, condition: ' count == 1 ', logMessage: ' c={count} ' },
            { file: './tb/tb_alu.v', line: 3 },
            { file: '', line: 1 },
            { file: 'rtl/alu.v', line: 0 },
          ],
          watches: ['tb.dut.a', 'tb.dut.a', ' tb.dut.a ', ''],
        },
      }, project.verilogFiles, project.modules);
      assert.equal(updated.hasProjectFile, true);
      assert.equal(updated.config.top, 'alu');
      assert.deepEqual(updated.config.timing, { clockPeriodNs: 10, endNs: 250, delaysNs: { '$_XOR_': 0.5 } });
      assert.deepEqual(updated.config.debug, {
        breakpoints: [{ file: 'tb/tb_alu.v', line: 3, condition: 'count == 1', logMessage: 'c={count}' }],
        watches: ['tb.dut.a'],
      });
      assert.deepEqual(normalizeTiming({ clockPeriodNs: 0, endNs: -5, delaysNs: { ok: 1.25, bad: -1, nan: 'x' } }),
        { clockPeriodNs: 0.05, endNs: 0.05, delaysNs: { ok: 1.25 } });
      const raw = JSON.parse(await readFile(path.join(dir, 'ivstudio.json'), 'utf8'));
      assert.equal(raw.standard, '2001');
      assert.deepEqual(raw.plusargs, ['+HEX=1']);
      assert.equal(raw.autoVcd, false);
      const reloaded = await loadProject(dir);
      assert.equal(reloaded.config.top, 'alu');
      assert.equal(reloaded.config.referenceVcd, '/tmp/golden-waves.vcd');
      assert.deepEqual(compileFileList(reloaded.config, reloaded.verilogFiles), ['rtl/alu.v']);

      await createProjectFile(dir, 'rtl/new.v', 'module new; endmodule\n');
      await assert.rejects(createProjectFile(dir, 'rtl/new.v'), /文件已存在/);
      await assert.rejects(createProjectFile(dir, 'rtl/new.txt'), /只能新建/);
      await assert.rejects(createProjectFile(dir, '../escape.v'), /超出项目目录/);
      const after = await loadProject(dir);
      assert.ok(after.verilogFiles.includes('rtl/new.v'));
      assert.ok(after.modules.includes('new'));
      assert.equal(defaultConfig('x').standard, '2005');
      assert.equal(defaultConfig('x').referenceVcd, '');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('waveform signal groups: legacy paths and metadata entries preserve order/radix', () => {
    assert.deepEqual(normalizeWaveGroupEntries(['tb.clk', ' tb.d ', '', 'tb.clk', 42]), [
      { path: 'tb.clk' },
      { path: 'tb.d' },
    ]);
    assert.deepEqual(normalizeWaveGroupEntries([
      { path: 'tb.d', radix: 'dec', fullWidth: true },
      { path: 'tb.clk', radix: 'invalid', fullWidth: false },
      { path: 'tb.d', radix: 'bin' },
      null,
    ]), [
      { path: 'tb.d', radix: 'dec', fullWidth: true },
      { path: 'tb.clk', fullWidth: false },
    ]);
    const groups = normalizeWaveGroups({
      legacy: ['tb.clk', 'tb.d'],
      modern: [{ path: 'tb.d', radix: 'oct' }, { path: 'tb.clk' }],
      empty: [],
      bad: 'x',
    });
    assert.deepEqual(groups, {
      legacy: [{ path: 'tb.clk' }, { path: 'tb.d' }],
      modern: [{ path: 'tb.d', radix: 'oct' }, { path: 'tb.clk' }],
    });
    assert.deepEqual(normalizeWaveGroups(null), {});
    assert.deepEqual(normalizeWaveGroups('bad'), {});
    // New radices are accepted in saved groups.
    assert.deepEqual(normalizeWaveGroupEntries([
      { path: 'tb.signed', radix: 'sdec' },
      { path: 'tb.text', radix: 'ascii' },
    ]), [
      { path: 'tb.signed', radix: 'sdec' },
      { path: 'tb.text', radix: 'ascii' },
    ]);
  });

  await test('waveform row reorder uses pre-removal insertion points', () => {
    assert.deepEqual(reorderByInsertion(['a', 'b', 'c', 'd'], 0, 3), { items: ['b', 'c', 'a', 'd'], index: 2 });
    assert.deepEqual(reorderByInsertion(['a', 'b', 'c', 'd'], 3, 1), { items: ['a', 'd', 'b', 'c'], index: 1 });
    assert.deepEqual(reorderByInsertion(['a', 'b', 'c', 'd'], 1, 3), { items: ['a', 'c', 'b', 'd'], index: 2 });
    assert.deepEqual(reorderByInsertion(['a', 'b', 'c', 'd'], 2, 2), { items: ['a', 'b', 'c', 'd'], index: 2 });
    assert.deepEqual(reorderByInsertion(['a'], 5, 0), { items: ['a'], index: -1 });
  });

  await test('waveform range statistics: 1-bit high/low and binary bus min/max/average', () => {
    const statsVcd = `$timescale 1ns $end
$scope module tb $end
$var wire 1 ! clk $end
$var reg 8 " bus [7:0] $end
$var wire 4 # unk [3:0] $end
$var real 64 $ re $end
$upscope $end
$enddefinitions $end
#0
0!
b0 "
bx #
r0 $
#5
1!
b00001010 "
b0000 #
r2 $
#10
b00010100 "
b0001 #
#15
0!
b00001010 "
#20
b00000010 "
`;
    const data = parseVcdText(statsVcd);
    const clk = data.varByPath.get('tb.clk')!;
    const bus = data.varByPath.get('tb.bus')!;
    const unk = data.varByPath.get('tb.unk')!;
    const re = data.varByPath.get('tb.re')!;
    assert.equal(countChangesInRange(data.changes.get(clk.id)!, 0, 20), 2);
    assert.equal(countChangesInRange(data.changes.get(clk.id)!, 5, 15), 0);
    assert.equal(countChangesInRange(data.changes.get(clk.id)!, 0, 16), 2);

    const clkStats = computeRangeStats(data, clk, 0, 20);
    assert.equal(clkStats.durationTicks, 20);
    assert.equal(clkStats.durationPs, 20_000);
    assert.equal(clkStats.transitions, 2);
    assert.equal(clkStats.highTicks, 10);
    assert.equal(clkStats.lowTicks, 10);
    assert.equal(clkStats.unknownTicks, 0);
    assert.equal(clkStats.uniqueValues, 2);
    assert.equal(clkStats.startValue, '0');
    assert.equal(clkStats.endValue, '0');
    assert.equal(clkStats.scalar, true);

    const clkMid = computeRangeStats(data, clk, 5, 15);
    assert.equal(clkMid.startValue, '1');
    assert.equal(clkMid.endValue, '0');
    assert.equal(clkMid.transitions, 1);
    assert.equal(clkMid.highTicks, 10);
    assert.equal(clkMid.lowTicks, 0);

    const busStats = computeRangeStats(data, bus, 0, 20);
    assert.equal(busStats.scalar, false);
    assert.equal(busStats.transitions, 4);
    assert.equal(busStats.uniqueValues, 4);
    assert.equal(busStats.numeric, true);
    assert.equal(busStats.minBits, '00000000');
    assert.equal(busStats.maxBits, '00010100');
    assert.equal(busStats.averageDecimal, '10');

    const unkStats = computeRangeStats(data, unk, 0, 20);
    assert.equal(unkStats.numeric, false);
    assert.equal(unkStats.transitions, 2);
    assert.equal(unkStats.uniqueValues, 3);

    const realStats = computeRangeStats(data, re, 0, 10);
    assert.equal(realStats.numeric, true);
    assert.equal(realStats.realMin, '0');
    assert.equal(realStats.realMax, '2');
    assert.equal(realStats.realAverage, '1');
  });

  await test('reference VCD comparison matches paths, normalizes timescales, reports diffs/missing/width', () => {
    const currentVcd = `$timescale 1ns $end
$scope module tb $end
$var wire 1 ! clk $end
$var reg 8 " count [7:0] $end
$var wire 1 # valid $end
$var reg 4 $ bus [3:0] $end
$var wire 1 % onlycur $end
$var real 64 & ratio $end
$upscope $end
$enddefinitions $end
#0
0!
b0 "
0#
b0 $
0%
r1.5 &
#10
1!
b00001010 "
1#
#20
0!
b00001010 "
#30
1!
b11111111 "
0#
#40
0!
b11111111 "
`;
    const referenceVcd = `$timescale 100ps $end
$scope module tb $end
$var wire 1 ! clk $end
$var reg 8 " count [7:0] $end
$var wire 1 # valid $end
$var reg 8 $ bus [7:0] $end
$var real 64 & ratio $end
$upscope $end
$enddefinitions $end
#0
0!
b0 "
0#
b0 $
r1.50 &
#100
1!
b00001011 "
1#
#200
0!
b00001010 "
#300
1!
b11111111 "
0#
`;
    const current = parseVcdText(currentVcd);
    const reference = parseVcdText(referenceVcd);
    const result = compareWaveforms(current, reference, current.vars, 'golden.vcd');
    assert.equal(result.currentEndTimePs, 40_000);
    assert.equal(result.referenceEndTimePs, 30_000);
    assert.equal(result.endTimePs, 30_000);
    assert.equal(result.rangeLimited, true);
    assert.equal(result.matchedSignals, 3);
    assert.equal(result.differentSignals, 1);
    assert.equal(result.missingSignals, 1);
    assert.equal(result.widthMismatchSignals, 1);
    assert.equal(result.totalMismatchEpisodes, 1);

    const byPath = new Map(result.signals.map(item => [item.path, item]));
    assert.equal(byPath.get('tb.clk')!.status, 'match');
    assert.equal(byPath.get('tb.valid')!.status, 'match');
    const ratio = byPath.get('tb.ratio')!;
    assert.equal(ratio.real, true);
    assert.equal(ratio.status, 'match');
    const count = byPath.get('tb.count')!;
    assert.equal(count.status, 'mismatch');
    assert.equal(count.firstMismatchTimePs, 10_000);
    assert.equal(count.mismatchCount, 1);
    assert.equal(count.referenceValue, '00001011');
    assert.equal(count.currentValue, '00001010');
    assert.equal(formatCompareValue(count.referenceValue, 8, false), 'B');
    assert.equal(formatCompareValue(count.currentValue, 8, false), 'A');
    assert.equal(byPath.get('tb.bus')!.status, 'width');
    assert.match(byPath.get('tb.bus')!.message ?? '', /位宽不同/);
    assert.equal(byPath.get('tb.onlycur')!.status, 'missing');
    assert.deepEqual(count.mismatchEpisodes, [{
      startTimePs: 10_000,
      endTimePs: 20_000,
      referenceValue: '00001011',
      currentValue: '00001010',
    }]);
    assert.equal(result.mismatchEpisodes.length, 1);
    assert.equal(result.mismatchEpisodes[0].path, 'tb.count');
    assert.equal(result.mismatchEpisodes[0].displayPath, 'tb.count[7:0]');
    assert.equal(result.mismatchEpisodes[0].startTimePs, 10_000);
    assert.equal(result.mismatchEpisodes[0].endTimePs, 20_000);
    assert.equal(result.mismatchEpisodes[0].referenceValue, '00001011');

    const addedClk = [current.varByPath.get('tb.clk')!];
    assert.deepEqual(selectComparisonVars(current, reference, addedClk, false).map(v => v.path), ['tb.clk']);
    assert.deepEqual(selectComparisonVars(current, reference, addedClk, true).map(v => v.path), [
      'tb.clk', 'tb.count', 'tb.valid', 'tb.bus', 'tb.ratio',
    ]);
    const addedOnly = current.varByPath.get('tb.onlycur')!;
    assert.deepEqual(selectComparisonVars(current, reference, [addedOnly], true).map(v => v.path), [
      'tb.onlycur', 'tb.clk', 'tb.count', 'tb.valid', 'tb.bus', 'tb.ratio',
    ]);

    const report = comparisonReportText(result);
    assert.match(report, /参考 VCD 对比报告/);
    assert.match(report, /仅比较重叠区间/);
    assert.match(report, /\[差异\] tb\.count\[7:0\]\s+首次差异 @ 10 ns\s+差异区间 1\s+参考=B 当前=A/);
    assert.match(report, /\[缺失\] tb\.onlycur/);
    assert.match(report, /\[位宽不同\] tb\.bus/);
    assert.match(report, /\[一致\] tb\.clk/);
  });

  await test('project search and replace: literal, case, whole-word, regex, captures and truncation', () => {
    const text = 'module Counter;\n  wire counter = 1;\n  wire my_counter = Counter;\nendmodule\n';
    assert.equal(searchText('a.v', text, 'counter').length, 4);
    assert.equal(searchText('a.v', text, 'counter', { caseSensitive: true }).length, 2);
    assert.equal(searchText('a.v', text, 'counter', { wholeWord: true }).length, 3);
    assert.equal(searchText('a.v', text, 'counter', { wholeWord: true, caseSensitive: true }).length, 1);
    const hit = searchText('a.v', text, 'wire', { caseSensitive: true })[1];
    assert.deepEqual(hit, {
      file: 'a.v', line: 3, column: 3, endColumn: 7,
      lineText: '  wire my_counter = Counter;', matchText: 'wire',
    });
    const regexHits = searchText('a.v', text, 'wire\\s+(my_)?(\\w+)', { regex: true });
    assert.equal(regexHits.length, 2);
    assert.equal(regexHits[0].matchText, 'wire counter');
    assert.equal(searchText('a.v', text, 'x*').length, 0);
    assert.throws(() => searchText('a.v', text, '(', { regex: true }), /正则表达式无效/);
    assert.throws(() => searchText('a.v', text, ''), /请输入查找内容/);

    const replaced = replaceText(text, 'counter', {}, 'count');
    assert.equal(replaced.count, 4);
    assert.equal(replaced.text, 'module count;\n  wire count = 1;\n  wire my_count = count;\nendmodule\n');
    const literalDollar = replaceText('a a', 'a', {}, '$1');
    assert.equal(literalDollar.text, '$1 $1');
    const regexReplace = replaceText(text, '(my_)?(counter)', { regex: true, caseSensitive: false }, '$1$2_x');
    assert.equal(regexReplace.count, 4);
    assert.match(regexReplace.text, /module Counter_x/);
    assert.match(regexReplace.text, /wire counter_x/);
    assert.match(regexReplace.text, /my_counter_x/);
    const groupRef = replaceText('abc123', '(\\d+)', { regex: true }, '<$1>');
    assert.equal(groupRef.text, 'abc<123>');
    const dollar = replaceText('abc', 'b', {}, '$$');
    assert.equal(dollar.text, 'a$$c');

    const files = [
      { path: 'a.v', text: 'x\nx\n' },
      { path: 'b.v', text: 'x\n' },
    ];
    const result = searchFiles(files, 'x');
    assert.equal(result.filesSearched, 2);
    assert.equal(result.totalMatches, 3);
    assert.equal(result.truncated, false);
    const many = [{ path: 'big.v', text: 'x\n'.repeat(2100) }];
    const capped = searchFiles(many, 'x');
    assert.equal(capped.totalMatches, 2100);
    assert.equal(capped.matches.length, 2000);
    assert.equal(capped.truncated, true);
  });

  await test('project search: multi-line regex mapping and replace preview', () => {
    const text = 'line one\nline two\nline three\n';
    const multi = searchText('m.v', text, 'line one\\nline two', { regex: true });
    assert.equal(multi.length, 1);
    assert.equal(multi[0].line, 1);
    assert.equal(multi[0].column, 1);
    assert.equal(multi[0].endLine, 2);
    assert.equal(multi[0].endColumn, 9);
    assert.equal(multi[0].matchText, 'line one\nline two');
    assert.equal(multi[0].lineText, 'line one');
    // Regex ^/$ stay line-anchored with the m flag.
    const anchored = searchText('m.v', text, '^line (one|three)', { regex: true });
    assert.deepEqual(anchored.map(m => m.line), [1, 3]);
    // Non-regex literal searches remain line-based.
    const literal = searchText('m.v', text, 'line two');
    assert.equal(literal[0].line, 2);
    assert.equal(literal[0].endLine, undefined);

    const crossReplace = replaceText(text, '(line one)\\n(line two)', { regex: true }, '$2 / $1');
    assert.equal(crossReplace.count, 1);
    assert.equal(crossReplace.text, 'line two / line one\nline three\n');

    const files = [
      {
        path: 'a.v',
        text: 'module a;\n  wire x = 1;\n  wire y = 2;\nendmodule\n',
      },
      {
        path: 'b.v',
        text: 'start\nA\nB\nend\n',
      },
    ];
    const singlePreview = buildReplacePreview(files, 'wire (\\w+)', { regex: true }, 'logic $1');
    assert.equal(singlePreview.totalMatches, 2);
    assert.equal(singlePreview.changedFiles, 1);
    assert.equal(singlePreview.files[0].file, 'a.v');
    assert.deepEqual(singlePreview.files[0].changes, [
      { line: 2, before: '  wire x = 1;', after: '  logic x = 1;' },
      { line: 3, before: '  wire y = 2;', after: '  logic y = 2;' },
    ]);
    // Multiple matches on one line are combined into a single changed line preview.
    const sameLine = buildReplacePreview(
      [{ path: 'c.v', text: 'a + a\n' }], 'a', {}, 'b',
    );
    assert.equal(sameLine.files[0].changes.length, 1);
    assert.equal(sameLine.files[0].changes[0].after, 'b + b');

    const multiPreview = buildReplacePreview(files, 'A\\nB', { regex: true }, 'AB');
    assert.equal(multiPreview.totalMatches, 1);
    assert.equal(multiPreview.changedFiles, 1);
    assert.equal(multiPreview.files[0].file, 'b.v');
    assert.deepEqual(multiPreview.files[0].changes, [
      { line: 2, endLine: 3, before: 'A\nB', after: 'AB' },
    ]);
    assert.throws(() => buildReplacePreview(files, '(', { regex: true }, 'x'), /正则表达式无效/);
  });

  await test('module hierarchy separates testbenches, auto-detects top and expands instances', () => {
    const index = buildProjectIndex([
      { path: 'rtl/leaf.v', text: `module leaf(input wire a, output wire y);\n  assign y = a;\nendmodule\n` },
      { path: 'rtl/mid.v', text: `module mid(input wire a, output wire y);\n  leaf u_leaf(.a(a), .y(y));\nendmodule\n` },
      { path: 'rtl/top.v', text: `module top(input wire clk, output wire y);\n  mid u_mid(.a(clk), .y(y));\n  ext_cell u_ext(.clk(clk));\nendmodule\n` },
      { path: 'tb/tb_top.v', text: `module tb_top;\n  reg clk;\n  top dut(.clk(clk));\nendmodule\n` },
      { path: 'tb/auto_check.v', text: `module auto_check;\n  top dut(.clk(1'b0));\nendmodule\n` },
    ]);
    assert.equal(isTbModuleName('tb_uart'), true);
    assert.equal(isTbModuleName('uart_testbench'), true);
    assert.equal(isTbModuleName('top'), false);

    const hierarchy = buildModuleHierarchy(index.modules.values(), ['', 'top']);
    assert.equal(hierarchy.topName, 'top');
    assert.equal(hierarchy.tbCount, 2);
    assert.deepEqual(hierarchy.designRoots.map(node => node.moduleName), ['top']);
    const top = hierarchy.designRoots[0];
    assert.deepEqual(top.children.map(node => [node.instanceName, node.moduleName, node.known]), [
      ['u_mid', 'mid', true],
      ['u_ext', 'ext_cell', false],
    ]);
    assert.equal(top.children[0].children[0].moduleName, 'leaf');
    assert.equal(top.children[0].children[0].instanceName, 'u_leaf');
    assert.deepEqual(hierarchy.tbRoots.map(node => node.moduleName).sort(), ['auto_check', 'tb_top']);
    const tbTop = hierarchy.tbRoots.find(node => node.moduleName === 'tb_top')!;
    assert.equal(tbTop.children[0].moduleName, 'top');
    assert.equal(tbTop.children[0].instanceName, 'dut');

    // A configured top that is not a root (or is a TB) is ignored.
    assert.equal(buildModuleHierarchy(index.modules.values(), ['mid']).topName, 'top');
    assert.equal(buildModuleHierarchy(index.modules.values(), ['tb_top']).topName, 'top');

    // With multiple design roots, the configured root wins; otherwise first root.
    const multi = buildProjectIndex([
      { path: 'a.v', text: `module alpha(input a, output y); assign y = a; endmodule\n` },
      { path: 'b.v', text: `module beta(input a, output y); assign y = a; endmodule\n` },
    ]);
    assert.equal(buildModuleHierarchy(multi.modules.values(), []).topName, 'alpha');
    assert.equal(buildModuleHierarchy(multi.modules.values(), ['beta']).topName, 'beta');
    assert.deepEqual(buildModuleHierarchy(multi.modules.values(), ['beta']).designRoots.map(node => node.moduleName), ['alpha', 'beta']);
  });


  await test('dependency graph: DAG layers, external modules, TB distinction, unused roots and counts', () => {
    const sources = [
      { path: 'rtl/leaf.v', text: `module leaf(input wire a, output wire y);\n  assign y = a;\nendmodule\n` },
      { path: 'rtl/mid.v', text: `module mid(input wire a, output wire y);\n  leaf u_leaf0(.a(a), .y(y));\n  leaf u_leaf1(.a(a), .y(y));\nendmodule\n` },
      { path: 'rtl/top.v', text: `module top(input wire clk, output wire y);\n  mid u_mid(.a(clk), .y(y));\n  ext_cell u_ext0(.clk(clk));\n  ext_cell u_ext1(.clk(clk));\nendmodule\n` },
      { path: 'rtl/orphan.v', text: `module orphan(input wire a, output wire y);\n  assign y = a;\nendmodule\n` },
      { path: 'tb/tb_top.v', text: `module tb_top;\n  reg clk;\n  top dut(.clk(clk));\nendmodule\n` },
      { path: 'tb/auto_check.v', text: `module auto_check;\n  top dut(.clk(1'b0));\nendmodule\n` },
    ];
    const index = buildProjectIndex(sources);
    const analysis = analyzeModuleDependencies(index, { topHints: ['', 'top'] });
    assert.deepEqual(analysis.nodes.map(n => n.name), [
      'auto_check', 'ext_cell', 'leaf', 'mid', 'orphan', 'tb_top', 'top',
    ]);
    assert.equal(analysis.topName, 'top');
    assert.deepEqual(analysis.tbModules, ['auto_check', 'tb_top']);
    assert.deepEqual(analysis.external, ['ext_cell']);
    assert.deepEqual(analysis.roots, ['auto_check', 'orphan', 'tb_top']);
    assert.deepEqual(analysis.unused, ['orphan']);
    assert.deepEqual(analysis.cycles, []);
    assert.equal(analysis.stronglyConnected.length, 0);

    const byName = new Map(analysis.nodes.map(node => [node.name, node]));
    const top = byName.get('top')!;
    assert.equal(top.top, true);
    assert.equal(top.tb, false);
    assert.equal(top.root, false);
    assert.equal(top.fanIn, 2);
    assert.equal(top.fanOut, 2);
    assert.equal(top.instanceIn, 2);
    assert.equal(top.instanceOut, 3);
    assert.deepEqual(top.dependencies, ['ext_cell', 'leaf', 'mid']);
    const leaf = byName.get('leaf')!;
    assert.equal(leaf.fanIn, 1);
    assert.equal(leaf.instanceIn, 2);
    assert.deepEqual(leaf.dependents, ['auto_check', 'mid', 'tb_top', 'top']);
    const ext = byName.get('ext_cell')!;
    assert.equal(ext.external, true);
    assert.equal(ext.root, false);
    assert.deepEqual(ext.dependents, ['auto_check', 'tb_top', 'top']);
    assert.equal(byName.get('auto_check')!.tb, true);
    assert.equal(byName.get('auto_check')!.root, true);
    assert.equal(byName.get('tb_top')!.tb, true);
    const orphan = byName.get('orphan')!;
    assert.equal(orphan.root, true);
    assert.equal(orphan.unused, true);

    const midLeaf = analysis.edges.find(e => e.from === 'mid' && e.to === 'leaf')!;
    assert.equal(midLeaf.count, 2);
    assert.equal(midLeaf.external, false);
    assert.deepEqual(midLeaf.instances.map(i => [i.instance, i.file, i.line]), [
      ['u_leaf0', 'rtl/mid.v', 2],
      ['u_leaf1', 'rtl/mid.v', 3],
    ]);
    const topExt = analysis.edges.find(e => e.from === 'top' && e.to === 'ext_cell')!;
    assert.equal(topExt.count, 2);
    assert.equal(topExt.external, true);
    assert.deepEqual(analysis.counts, {
      modules: 6, external: 1, edges: 5, roots: 3, unused: 1, cycles: 0, testbenches: 2, duplicates: 0,
    });

    // Layered layout puts root testbenches above top, then mid/external, then leaf.
    const rendered = renderDependencyDiagram(analysis);
    const layoutNode = new Map(rendered.layout.nodes.map(node => [node.name, node]));
    assert.equal(layoutNode.get('tb_top')!.layer, 0);
    assert.equal(layoutNode.get('auto_check')!.layer, 0);
    assert.equal(layoutNode.get('orphan')!.layer, 0);
    assert.equal(layoutNode.get('top')!.layer, 1);
    assert.equal(layoutNode.get('mid')!.layer, 2);
    assert.equal(layoutNode.get('ext_cell')!.layer, 2);
    assert.equal(layoutNode.get('leaf')!.layer, 3);
    assert.ok(layoutNode.get('leaf')!.y > layoutNode.get('mid')!.y);
    assert.ok(layoutNode.get('mid')!.y > layoutNode.get('top')!.y);
    assert.ok(rendered.inner.includes('marker-end="url(#dep-arrow-external)"'));
    assert.ok(rendered.inner.includes('stroke-dasharray="5 4"'));
    assert.ok(rendered.inner.includes('>TB<'));
    assert.ok(rendered.inner.includes('>未知<'));
    assert.ok(rendered.inner.includes('>未用<'));
    assert.ok(rendered.inner.includes('×2'));
    const renderedAgain = renderDependencyDiagram(analysis);
    assert.equal(renderedAgain.inner, rendered.inner);
    assert.deepEqual(renderedAgain.layout, rendered.layout);
  });

  await test('dependency graph: cycles, self loops, filtering and graceful cyclic layout', () => {
    const index = buildProjectIndex([
      { path: 'a.v', text: `module a(input wire x, output wire y);\n  b u_b(.x(x));\nendmodule\n` },
      { path: 'b.v', text: `module b(input wire x, output wire y);\n  c u_c(.x(x));\nendmodule\n` },
      { path: 'c.v', text: `module c(input wire x, output wire y);\n  a u_a(.x(x));\nendmodule\n` },
      { path: 's.v', text: `module self(input wire x, output wire y);\n  self u_self(.x(x));\nendmodule\n` },
      { path: 'd.v', text: `module driver(input wire x, output wire y);\n  a u_a(.x(x));\nendmodule\n` },
      { path: 't.v', text: `module tb_cycle;\n  reg x;\n  driver dut(.x(x));\nendmodule\n` },
    ]);
    const analysis = analyzeModuleDependencies(index, { topHints: ['driver'] });
    assert.deepEqual(analysis.stronglyConnected, [['a', 'b', 'c'], ['self']]);
    assert.deepEqual(analysis.cycles, [['a', 'b', 'c'], ['self']]);
    assert.equal(analysis.cyclesTruncated, false);
    assert.deepEqual(analysis.unused, []);
    const byName = new Map(analysis.nodes.map(node => [node.name, node]));
    for (const name of ['a', 'b', 'c', 'self']) assert.equal(byName.get(name)!.cycle, true);
    assert.equal(byName.get('driver')!.cycle, false);
    assert.equal(byName.get('tb_cycle')!.tb, true);
    assert.equal(analysis.edges.find(e => e.from === 'a' && e.to === 'b')!.cycle, true);
    assert.equal(analysis.edges.find(e => e.from === 'self' && e.to === 'self')!.cycle, true);
    assert.equal(analysis.edges.find(e => e.from === 'driver' && e.to === 'a')!.cycle, false);
    assert.equal(analysis.edges.find(e => e.from === 'tb_cycle' && e.to === 'driver')!.external, false);

    const rendered = renderDependencyDiagram(analysis);
    assert.ok(rendered.inner.includes('marker-end="url(#dep-arrow-cycle)"'));
    assert.ok(rendered.inner.includes('>环<'));
    for (const node of rendered.layout.nodes) {
      assert.ok(Number.isFinite(node.x) && Number.isFinite(node.y));
      assert.ok(node.x >= 0 && node.y >= 0);
    }
    for (const edge of rendered.layout.edges) {
      assert.ok(edge.path.startsWith('M '));
      assert.ok(Number.isFinite(edge.labelX) && Number.isFinite(edge.labelY));
    }
    const layoutNode = new Map(rendered.layout.nodes.map(node => [node.name, node]));
    assert.equal(layoutNode.get('a')!.layer, layoutNode.get('b')!.layer);
    assert.equal(layoutNode.get('b')!.layer, layoutNode.get('c')!.layer);
    assert.ok(layoutNode.get('a')!.layer > layoutNode.get('driver')!.layer);

    // Filters: only cycles, hide TB, hide external, name search.
    const onlyCycles = filterDependencyGraph(analysis, { onlyCycles: true });
    assert.deepEqual(onlyCycles.nodes.map(n => n.name), ['a', 'b', 'c', 'self']);
    assert.deepEqual(onlyCycles.edges.map(e => `${e.from}->${e.to}`), ['a->b', 'b->c', 'c->a', 'self->self']);

    const noTb = filterDependencyGraph(analysis, { hideTestbench: true });
    assert.equal(noTb.nodes.some(n => n.tb), false);
    assert.equal(noTb.edges.some(e => e.from === 'tb_cycle'), false);
    assert.ok(noTb.nodes.some(n => n.name === 'driver'));

    const searched = filterDependencyGraph(analysis, { search: 'DRIV' });
    assert.deepEqual(searched.nodes.map(n => n.name), ['driver']);
    assert.equal(searched.edges.length, 0);

    const noExternal = filterDependencyGraph(analysis, { showExternal: false });
    assert.equal(noExternal.nodes.some(n => n.external), false);

    // Capped cycle enumeration marks truncation without hanging.
    const capped = analyzeModuleDependencies(index, { maxCycles: 1 });
    assert.equal(capped.cycles.length, 1);
    assert.equal(capped.cyclesTruncated, true);
    assert.equal(capped.counts.cycles, 1);
  });

  await test('dependency graph: duplicate module scan, SVG escaping, XML safety and empty graph', () => {
    const sources = [
      { path: 'a.v', text: `module dup;\nendmodule\nmodule helper;\n  ext u_ext();\nendmodule\n` },
      { path: 'b.v', text: `module dup;\nendmodule\nmodule tb_x;\n  helper h();\nendmodule\n` },
    ];
    const duplicates = findDuplicateModuleDefinitions(sources);
    assert.equal(duplicates.length, 1);
    assert.equal(duplicates[0].name, 'dup');
    assert.deepEqual(duplicates[0].definitions.map(d => [d.file, d.line]), [['a.v', 1], ['b.v', 1]]);
    const analysis = analyzeModuleDependencies(buildProjectIndex(sources), {
      topHints: ['helper'], sources,
    });
    assert.equal(analysis.duplicates.length, 1);
    assert.equal(analysis.counts.duplicates, 1);
    assert.equal(analysis.topName, 'helper');

    const weirdName = `m<&>"'`;
    const targetName = `t<&>"'`;
    const sourceNode: DependencyNode = {
      name: weirdName, external: false, tb: true, root: false, top: false, unused: true, cycle: true,
      file: 'src<&>.v', line: 3, column: 1, fanIn: 1, fanOut: 1, instanceIn: 1, instanceOut: 2,
      dependencies: [targetName], dependents: [],
    };
    const targetNode: DependencyNode = {
      ...sourceNode,
      name: targetName, external: true, tb: false, unused: false, cycle: false,
      file: undefined, line: undefined, column: undefined, fanIn: 1, fanOut: 0, instanceIn: 2, instanceOut: 0,
      dependencies: [], dependents: [weirdName],
    };
    const edge: DependencyEdge = {
      from: weirdName, to: targetName, count: 2, external: true, cycle: true,
      instances: [{ instance: `u<&>"'`, file: `f<&>.v`, line: 7 }],
    };
    const render = renderDependencyDiagram({ nodes: [sourceNode, targetNode], edges: [edge] });
    assert.ok(!render.inner.includes('<&>'));
    assert.ok(render.inner.includes('m&lt;&amp;&gt;&quot;&apos;'));
    assert.ok(render.inner.includes('t&lt;&amp;&gt;&quot;&apos;'));
    assert.ok(render.inner.includes('f&lt;&amp;&gt;.v:7'));
    assert.ok(render.inner.includes('data-from="m&lt;&amp;&gt;&quot;&apos;"'));
    assert.ok(render.inner.includes('stroke-dasharray="5 4"'));
    assert.ok(render.inner.includes('>TB<'));
    assert.ok(render.inner.includes('>未知<'));
    assert.ok(render.inner.includes('>未用<'));
    assert.ok(render.inner.includes('>环<'));

    const empty = renderDependencyDiagram({ nodes: [], edges: [] });
    assert.ok(empty.width > 0 && empty.height > 0);
    assert.ok(empty.inner.includes('dep-empty-text'));
    assert.ok(empty.inner.includes('没有可显示的模块依赖'));
  });


  await test('wave signal reveal resolver maps hierarchical paths to declarations', () => {
    const index = buildProjectIndex([
      { path: 'rtl/leaf.v', text: `module leaf(input wire a, output wire [7:0] data);\n  assign data = {8{a}};\nendmodule\n` },
      { path: 'rtl/top.v', text: `module top(input wire clk, output wire [7:0] data);\n  wire [3:0] count;\n  leaf u_leaf(.a(clk), .data(data));\nendmodule\n` },
      { path: 'tb/tb_top.v', text: `module tb_top;\n  reg clk;\n  top dut(.clk(clk));\nendmodule\n` },
    ]);
    const local = resolveWaveSignalDeclaration(index, 'tb_top.clk');
    assert.equal(local?.moduleName, 'tb_top');
    assert.equal(local?.symbol.file, 'tb/tb_top.v');
    assert.equal(local?.symbol.line, 2);
    assert.equal(local?.instances.length, 0);
    assert.equal(local?.viaFallback, false);

    const deep = resolveWaveSignalDeclaration(index, 'tb_top.dut.u_leaf.data');
    assert.equal(deep?.moduleName, 'leaf');
    assert.equal(deep?.symbol.file, 'rtl/leaf.v');
    assert.equal(deep?.symbol.line, 1);
    assert.deepEqual(deep?.instances.map(inst => [inst.name, inst.moduleName]), [['dut', 'top'], ['u_leaf', 'leaf']]);
    assert.equal(deep?.viaFallback, false);

    const mid = resolveWaveSignalDeclaration(index, 'tb_top.dut.count[3:0]');
    assert.equal(mid?.moduleName, 'top');
    assert.equal(mid?.symbol.name, 'count');
    assert.equal(mid?.symbol.file, 'rtl/top.v');

    // Path starting at an instance needs top hints.
    const hinted = resolveWaveSignalDeclaration(index, 'dut.u_leaf.a', { topHints: ['top'] });
    assert.equal(hinted?.moduleName, 'leaf');
    assert.equal(hinted?.symbol.name, 'a');
    assert.equal(hinted?.viaFallback, true);

    // Generated testbench wrapper scope is ignored via a top hint.
    const wrapped = resolveWaveSignalDeclaration(index, 'iv_tb_top.dut.count', { topHints: ['top'] });
    assert.equal(wrapped?.moduleName, 'top');
    assert.equal(wrapped?.symbol.name, 'count');
    assert.equal(wrapped?.viaFallback, true);

    // Module-only path resolves to the module declaration.
    const modOnly = resolveWaveSignalDeclaration(index, 'tb_top');
    assert.equal(modOnly?.symbol.kind, 'module');
    assert.equal(modOnly?.symbol.name, 'tb_top');

    // Unknown paths fail cleanly.
    assert.equal(resolveWaveSignalDeclaration(index, 'tb_top.missing'), undefined);
    assert.equal(resolveWaveSignalDeclaration(index, 'tb_top.dut.missing'), undefined);
    assert.equal(resolveWaveSignalDeclaration(index, ''), undefined);
    assert.equal(resolveWaveSignalDeclaration(index, 'unknown.signal'), undefined);
  });

  await test('project debug config normalizes watchpoints and keeps legacy string watches', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-wp-'));
    try {
      await writeFile(path.join(dir, 'a.v'), 'module a; reg x; endmodule\n');
      await writeFile(path.join(dir, 'ivstudio.json'), JSON.stringify({
        debug: {
          watches: ['a.x', ' a.x ', ''],
          watchpoints: [
            'tb.a',
            { name: ' tb.b ', condition: ' x == 1 ' },
            { name: 'tb.a', condition: 'ignored duplicate' },
            { name: '', condition: 'x' },
            null,
          ],
        },
      }));
      const project = await loadProject(dir);
      assert.deepEqual(project.config.debug.watches, ['a.x']);
      assert.deepEqual(project.config.debug.watchpoints, [
        { name: 'tb.a' },
        { name: 'tb.b', condition: 'x == 1' },
      ]);
      await saveProjectConfig(dir, {
        ...project.config,
        debug: { ...project.config.debug, watchpoints: [{ name: 'tb.b', condition: 'y == 2' }] },
      }, project.verilogFiles, project.modules);
      const reloaded = await loadProject(dir);
      assert.deepEqual(reloaded.config.debug.watchpoints, [{ name: 'tb.b', condition: 'y == 2' }]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('project rename/delete files update disk, config file order and guard paths', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-fs-'));
    try {
      await mkdir(path.join(dir, 'rtl'), { recursive: true });
      await writeFile(path.join(dir, 'rtl', 'a.v'), 'module a; endmodule\n');
      await writeFile(path.join(dir, 'rtl', 'b.v'), 'module b; endmodule\n');
      await writeFile(path.join(dir, 'ivstudio.json'), JSON.stringify({
        files: ['rtl/a.v', 'rtl/b.v'],
        debug: {
          breakpoints: [
            { file: 'rtl/a.v', line: 1, condition: 'x == 1' },
            { file: 'rtl/b.v', line: 2 },
          ],
          watches: ['a.x'],
        },
      }));
      assert.equal((await loadProject(dir)).config.files.length, 2);

      await renameProjectFile(dir, 'rtl/a.v', 'rtl/c.v');
      const afterRename = await loadProject(dir);
      assert.ok(afterRename.verilogFiles.includes('rtl/c.v'));
      assert.ok(!afterRename.verilogFiles.includes('rtl/a.v'));
      assert.deepEqual(afterRename.config.files, ['rtl/c.v', 'rtl/b.v']);
      assert.deepEqual(afterRename.config.debug.breakpoints.map(b => b.file), ['rtl/c.v', 'rtl/b.v']);
      await assert.rejects(() => renameProjectFile(dir, 'rtl/c.v', 'rtl/b.v'), /目标文件已存在/);
      await assert.rejects(() => renameProjectFile(dir, 'rtl/missing.v', 'rtl/x.v'), /文件不存在/);
      await assert.rejects(() => renameProjectFile(dir, 'rtl/c.v', 'rtl/c.txt'), /只能重命名/);
      await assert.rejects(() => renameProjectFile(dir, 'rtl/c.v', '../escape.v'), /超出项目目录/);

      await deleteProjectFile(dir, 'rtl/c.v');
      const afterDelete = await loadProject(dir);
      assert.deepEqual(afterDelete.verilogFiles, ['rtl/b.v']);
      assert.deepEqual(afterDelete.config.debug.breakpoints.map(b => b.file), ['rtl/b.v']);
      await assert.rejects(() => deleteProjectFile(dir, 'rtl/c.v'), /文件不存在/);
      await assert.rejects(() => deleteProjectFile(dir, '../outside.v'), /超出项目目录/);
      await assert.rejects(() => deleteProjectFile(dir, 'README.md'), /只能删除/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('project path move/rename/delete for directories updates config and guards paths', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-dir-ops-'));
    try {
      await mkdir(path.join(dir, 'rtl', 'sub'), { recursive: true });
      await mkdir(path.join(dir, 'tb'), { recursive: true });
      await writeFile(path.join(dir, 'rtl', 'a.v'), 'module a; endmodule\n');
      await writeFile(path.join(dir, 'rtl', 'sub', 'b.v'), 'module b; endmodule\n');
      await writeFile(path.join(dir, 'rtl', 'sub', 'notes.txt'), 'not verilog\n');
      await writeFile(path.join(dir, 'tb', 'tb_a.v'), 'module tb_a; a u(); endmodule\n');
      await writeFile(path.join(dir, 'ivstudio.json'), JSON.stringify({
        files: ['rtl/a.v', 'rtl/sub/b.v', 'tb/tb_a.v'],
        includes: ['rtl', 'rtl/sub', 'other'],
        debug: {
          breakpoints: [
            { file: 'rtl/a.v', line: 1 },
            { file: 'rtl/sub/b.v', line: 2 },
            { file: 'tb/tb_a.v', line: 1 },
          ],
          watches: ['a.x'],
        },
      }));

      // Rename directory: files, includes and breakpoints move by prefix.
      await renameProjectPath(dir, 'rtl', 'src');
      let project = await loadProject(dir);
      assert.deepEqual(project.verilogFiles, ['src/a.v', 'src/sub/b.v', 'tb/tb_a.v']);
      assert.deepEqual(project.config.files, ['src/a.v', 'src/sub/b.v', 'tb/tb_a.v']);
      assert.deepEqual(project.config.includes, ['src', 'src/sub', 'other']);
      assert.deepEqual(project.config.debug.breakpoints.map(b => b.file), ['src/a.v', 'src/sub/b.v', 'tb/tb_a.v']);
      await assert.rejects(() => renameProjectPath(dir, 'src', 'src/inner'), /自身内部/);
      await assert.rejects(() => renameProjectPath(dir, 'src', 'tb/tb_a.v'), /目标文件已存在|目标目录已存在/);
      await assert.rejects(() => renameProjectPath(dir, 'src', '../escape'), /超出项目目录/);

      // Move a file into another directory.
      const movedFile = await moveProjectPath(dir, 'src/a.v', 'tb');
      assert.equal(movedFile, 'tb/a.v');
      project = await loadProject(dir);
      assert.deepEqual(project.verilogFiles, ['src/sub/b.v', 'tb/a.v', 'tb/tb_a.v']);
      assert.deepEqual(project.config.files, ['tb/a.v', 'src/sub/b.v', 'tb/tb_a.v']);
      assert.deepEqual(project.config.debug.breakpoints.map(b => b.file), ['tb/a.v', 'src/sub/b.v', 'tb/tb_a.v']);
      await assert.rejects(() => moveProjectPath(dir, 'tb/a.v', 'missing'), /目标目录不存在/);
      await assert.rejects(() => moveProjectPath(dir, 'src/sub', 'src/sub/inner'), /自身内部|目标目录不存在/);
      await assert.rejects(() => moveProjectPath(dir, 'src/sub', '../escape'), /超出项目目录/);
      // Moving to the same parent is a no-op.
      assert.equal(await moveProjectPath(dir, 'tb/a.v', 'tb'), 'tb/a.v');

      // Move a directory including includes and breakpoints entries.
      const movedDir = await moveProjectPath(dir, 'src/sub', 'tb');
      assert.equal(movedDir, 'tb/sub');
      project = await loadProject(dir);
      assert.ok(project.verilogFiles.includes('tb/sub/b.v'));
      assert.ok(!project.verilogFiles.includes('src/sub/b.v'));
      assert.deepEqual(project.config.files, ['tb/a.v', 'tb/sub/b.v', 'tb/tb_a.v']);
      assert.deepEqual(project.config.includes, ['src', 'tb/sub', 'other']);
      assert.deepEqual(project.config.debug.breakpoints.map(b => b.file), ['tb/a.v', 'tb/sub/b.v', 'tb/tb_a.v']);

      // Delete a directory recursively: config references and non-Verilog files are removed.
      await deleteProjectDirectory(dir, 'tb');
      project = await loadProject(dir);
      assert.deepEqual(project.verilogFiles, []);
      assert.deepEqual(project.config.files, []);
      assert.deepEqual(project.config.includes, ['src', 'other']);
      assert.deepEqual(project.config.debug.breakpoints, []);
      await assert.rejects(() => readFile(path.join(dir, 'tb', 'sub', 'notes.txt')), /ENOENT/);
      await assert.rejects(() => deleteProjectDirectory(dir, 'tb'), /目录不存在/);
      await assert.rejects(() => deleteProjectPath(dir, '.'), /超出项目目录/);
      await assert.rejects(() => deleteProjectPath(dir, '../outside'), /超出项目目录/);
      await assert.rejects(() => deleteProjectPath(dir, 'ivstudio.json'), /只能删除/);
      await mkdir(path.join(dir, 'node_modules'), { recursive: true });
      await assert.rejects(() => deleteProjectPath(dir, 'node_modules'), /受保护/);
      // File deletion wrappers keep their Verilog-only behaviour.
      await writeFile(path.join(dir, 'src', 'c.v'), 'module c; endmodule\n');
      await deleteProjectFile(dir, 'src/c.v');
      await assert.rejects(() => deleteProjectFile(dir, 'src/c.v'), /文件不存在/);
      await assert.rejects(() => deleteProjectFile(dir, 'README.md'), /只能删除/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('autosave store: legacy string entries migrate to timestamped records', () => {
    const legacy = {
      version: 1,
      files: {
        'rtl/a.v': 'module a; endmodule\n',
        './rtl/b.v': 'module b;\n',
        '../escape.v': 'bad',
        'empty/../x.v': 'bad',
        'bad.v': 42,
      },
    };
    const store = normalizeAutosaveStore(legacy);
    assert.equal(store.version, 2);
    assert.deepEqual(store.files['rtl/a.v'], { text: 'module a; endmodule\n', savedAt: 0 });
    assert.deepEqual(store.files['rtl/b.v'], { text: 'module b;\n', savedAt: 0 });
    assert.equal(store.files['../escape.v'], undefined);
    assert.equal(store.files['x.v'], undefined);
    assert.equal(store.files['bad.v'], undefined);

    const withTime = withAutosaveRecord(store, 'rtl/a.v', 'module a; // edited\n', 1700000000123);
    assert.deepEqual(withTime.files['rtl/a.v'], { text: 'module a; // edited\n', savedAt: 1700000000123 });
    const added = withAutosaveRecord(withTime, 'tb/tb.v', 'module tb;\n', 1800000000000);
    const entries = autosaveEntries(added);
    assert.deepEqual(entries.map(entry => entry.path), ['tb/tb.v', 'rtl/a.v', 'rtl/b.v']);
    assert.equal(entries[0].savedAt, 1800000000000);

    const removed = withoutAutosaveRecord(added, 'rtl/b.v');
    assert.equal(removed.files['rtl/b.v'], undefined);
    assert.equal(withoutAutosaveRecord(removed, 'missing.v'), removed);
    const remapped = remapAutosaveStore(added, rel => rel.startsWith('rtl/') ? `src/${rel.slice(4)}` : rel);
    assert.deepEqual(Object.keys(remapped.files).sort(), ['src/a.v', 'src/b.v', 'tb/tb.v']);
    // Round-trip through serialization accepts both versions.
    const serialized = JSON.parse(serializeAutosaveStore(added));
    assert.equal(serialized.version, 2);
    assert.deepEqual(normalizeAutosaveStore(serialized), added);
    assert.deepEqual(normalizeAutosaveStore(null), createAutosaveStore());
    assert.deepEqual(normalizeAutosaveStore({ version: 99, files: { 'a.v': 'x' } }), createAutosaveStore());
    // Malformed object records are dropped; missing/negative timestamps normalize to 0.
    const mixed = normalizeAutosaveStore({
      version: 2,
      files: {
        'ok.v': { text: 'ok', savedAt: 123 },
        'legacy.v': 'legacy',
        'bad-time.v': { text: 'x', savedAt: -5 },
        'no-text.v': { savedAt: 10 },
      },
    });
    assert.deepEqual(mixed.files['ok.v'], { text: 'ok', savedAt: 123 });
    assert.deepEqual(mixed.files['legacy.v'], { text: 'legacy', savedAt: 0 });
    assert.deepEqual(mixed.files['bad-time.v'], { text: 'x', savedAt: 0 });
    assert.equal(mixed.files['no-text.v'], undefined);
  });

  await test('project templates and safe scaffolding', async () => {
    assert.deepEqual(PROJECT_TEMPLATES.map(t => t.id), ['empty', 'counter', 'combinational']);
    assert.deepEqual(renderTemplateFiles('empty'), []);
    const counterFiles = renderTemplateFiles('counter');
    assert.deepEqual(counterFiles.map(f => f.path), ['rtl/counter.v', 'tb/tb_counter.v']);
    assert.ok(counterFiles[0].content.includes('module counter'));
    assert.ok(counterFiles[1].content.includes('module tb_counter'));
    const customCounter = renderTemplateFiles('counter', { top: 'tb_my_counter' });
    assert.deepEqual(customCounter.map(f => f.path), ['rtl/counter.v', 'tb/tb_my_counter.v']);
    assert.ok(customCounter[1].content.includes('module tb_my_counter'));
    assert.throws(() => renderTemplateFiles('counter', { top: '1bad-name' }), /合法的 Verilog 标识符/);
    const combFiles = renderTemplateFiles('combinational');
    assert.deepEqual(combFiles.map(f => f.path), ['rtl/comb_logic.v', 'tb/tb_comb_logic.v']);
    assert.ok(combFiles[0].content.includes('module comb_logic'));
    const cfg = buildTemplateConfig('counter', 'demo', { top: 'tb_custom' });
    assert.equal(cfg.config.name, 'demo');
    assert.equal(cfg.config.top, 'tb_custom');
    assert.deepEqual(cfg.config.files, ['rtl/counter.v', 'tb/tb_custom.v']);
    assert.deepEqual(cfg.config.includes, ['rtl']);
    assert.equal(buildTemplateConfig('empty', 'blank').config.top, '');

    const parent = await mkdtemp(path.join(tmpdir(), 'ivstudio-newproj-'));
    try {
      const emptyDir = path.join(parent, 'empty-proj');
      const emptyResult = await scaffoldProject(emptyDir, { template: 'empty', name: '空项目' });
      assert.equal(emptyResult.template, 'empty');
      const emptyProject = await loadProject(emptyDir);
      assert.equal(emptyProject.hasProjectFile, true);
      assert.equal(emptyProject.name, '空项目');
      assert.deepEqual(emptyProject.verilogFiles, []);
      assert.deepEqual(emptyProject.config.files, []);

      const counterDir = path.join(parent, 'counter-proj');
      const counterResult = await scaffoldProject(counterDir, { template: 'counter', top: 'tb_demo' });
      assert.equal(counterResult.name, 'counter-proj');
      const counterProject = await loadProject(counterDir);
      assert.deepEqual(counterProject.verilogFiles, ['rtl/counter.v', 'tb/tb_demo.v']);
      assert.deepEqual(counterProject.modules, ['counter', 'tb_demo']);
      assert.equal(counterProject.config.top, 'tb_demo');
      assert.equal(counterProject.config.standard, '2005');
      assert.deepEqual(counterProject.config.files, ['rtl/counter.v', 'tb/tb_demo.v']);

      const combDir = path.join(parent, 'comb-proj');
      await scaffoldProject(combDir, { template: 'combinational' });
      const combProject = await loadProject(combDir);
      assert.deepEqual(combProject.modules, ['comb_logic', 'tb_comb_logic']);
      assert.equal(combProject.config.top, 'tb_comb_logic');

      // Non-empty directories require explicit confirmation (force).
      await assert.rejects(
        () => scaffoldProject(counterDir, { template: 'empty' }),
        (error: unknown) => error instanceof NonEmptyDirectoryError && Array.isArray((error as NonEmptyDirectoryError).entries),
      );
      await writeFile(path.join(counterDir, 'keep.txt'), 'keep me\n');
      await scaffoldProject(counterDir, { template: 'empty', name: '重写项目', force: true });
      const rewritten = await loadProject(counterDir);
      assert.equal(rewritten.name, '重写项目');
      assert.deepEqual(rewritten.config.files, []);
      assert.equal(rewritten.config.top, '');
      assert.equal(await readFile(path.join(counterDir, 'keep.txt'), 'utf8'), 'keep me\n');
      await assert.rejects(() => scaffoldProject('', { template: 'empty' }), /请选择或输入项目目录/);
      await assert.rejects(() => scaffoldProject(path.parse(parent).root, { template: 'empty' }), /磁盘根目录/);
    } finally {
      await rm(parent, { recursive: true, force: true });
    }
  });

  await test('stimulus timeline mapping and paused-simulation value helpers', () => {
    assert.equal(snapTimelineTime(12.36, 100), 12.4);
    assert.equal(snapTimelineTime(12.34, 100), 12.3);
    assert.equal(snapTimelineTime(120, 100), 100);
    assert.equal(snapTimelineTime(7.3, 100, 0.5), 7.5);
    assert.equal(timelineSvgXForTime(0, 100), 26);
    assert.equal(timelineSvgXForTime(100, 100), 708);
    assert.equal(timelineSvgTimeFromClientX(timelineSvgXForTime(25, 100), 0, 720, 100), 25);
    assert.equal(findFreeTimelineTime([{ time: 0 }, { time: 10 }], 10, 100, 0.1, -1), 10.1);
    assert.equal(findFreeTimelineTime([{ time: 0 }, { time: 10 }], 10, 100, 0.1, 1), 10);
    assert.equal(timelineNewEventValue([{ time: 0, value: '0' }], 1, 5), '1');
    assert.equal(timelineNewEventValue([{ time: 0, value: '00000001' }], 8, 5), '00000001');

    const clockPort: PortInfo = { name: 'clk', direction: 'input', width: 1, msb: 0, lsb: 0 };
    const busPort: PortInfo = { name: 'a', direction: 'input', width: 4, msb: 3, lsb: 0 };
    assert.equal(stimulusValueAtTime({ kind: 'clock', period: 10, duty: 50, phase: 0, initial: '0' }, clockPort, 5), '1');
    assert.equal(stimulusValueAtTime({ kind: 'clock', period: 10, duty: 50, phase: 0, initial: '0' }, clockPort, 10), '0');
    assert.equal(stimulusValueAtTime({ kind: 'timeline', events: [{ time: 0, value: '0000' }, { time: 10, value: '1010' }] }, busPort, 10), '1010');
    assert.equal(stimulusValueAtTime({ kind: 'sequence', step: 5, values: ['0001', '0010'] }, busPort, 4.9), '0001');
    assert.equal(stimulusValueAtTime({ kind: 'sequence', step: 5, values: ['0001', '0010'] }, busPort, 5), '0010');
    assert.equal(stimulusValueAtTime({ kind: 'sequence', step: 5, values: ['0001', '0010'] }, busPort, 10.1), '0001');
    assert.equal(simTicksToNs(12500), 12.5);
    assert.equal(findSimSignalName('iv_tb_top', 'a', new Set(['iv_tb_top.a', 'iv_tb_top.clk'])), 'iv_tb_top.a');
    assert.equal(findSimSignalName('iv_tb_top', 'a', ['iv_tb_top.clk']), null);
  });

  await test('VCD worker delta streaming equals full parse across chunk boundaries', () => {
    const source = `$timescale
\t1ns
$end
$scope module tb $end
$var reg 8 ! bus [7:0] $end
$var wire 1 " clk $end
$var real 64 # ratio $end
$upscope $end
$enddefinitions $end
#0
b0 !
0"
r1.25 #
#5
b1 !
b10 !
1"
#5
b11 !
#10
b00100001 !
0"
#5
`;
    const reference = new VcdParser();
    reference.append(source);
    reference.finish();
    const expected = reference.data;
    const probeTimes = [0, 4, 5, 9, 10, 20];
    for (const chunkSize of [1, 2, 3, 7, 13, 29, 64, source.length]) {
      const tracker = new VcdDeltaTracker();
      const mirror = createVcdMirror();
      for (let i = 0; i < source.length; i += chunkSize) {
        const delta = structuredClone(tracker.append(source.slice(i, i + chunkSize)));
        applyVcdDelta(mirror, delta);
      }
      const last = structuredClone(tracker.finish());
      applyVcdDelta(mirror, last);
      assert.equal(last.finished, true, `finished @${chunkSize}`);
      assert.equal(mirror.headerDone, true, `headerDone @${chunkSize}`);
      assert.equal(mirror.timescalePs, expected.timescalePs, `timescale @${chunkSize}`);
      assert.equal(mirror.timescaleText, expected.timescaleText, `timescaleText @${chunkSize}`);
      assert.equal(mirror.maxTime, expected.maxTime, `maxTime @${chunkSize}`);
      assert.deepEqual([...mirror.realIds].sort(), [...expected.realIds].sort(), `realIds @${chunkSize}`);
      assert.deepEqual(
        mirror.vars.map(v => [v.id, v.name, v.range, v.path, v.displayPath, v.width, v.type]),
        expected.vars.map(v => [v.id, v.name, v.range, v.path, v.displayPath, v.width, v.type]),
        `vars @${chunkSize}`,
      );
      const ids = [...new Set(expected.vars.map(v => v.id))];
      for (const id of ids) {
        assert.deepEqual(mirror.changes.get(id) ?? [], expected.changes.get(id) ?? [], `changes ${id} @${chunkSize}`);
      }
      for (const v of expected.vars) {
        for (const time of probeTimes) {
          assert.equal(valueAtTime(mirror, v, time), valueAtTime(expected, v, time), `${v.path} @${time} @${chunkSize}`);
        }
      }
      // Same-time overwrite (b10 then b11 at #5) must resolve to the last value.
      const bus = mirror.varByPath.get('tb.bus')!;
      assert.equal(valueAtTime(mirror, bus, 5), '00000011', `same-time replacement @${chunkSize}`);
    }
  });

  await test('VCD worker protocol: reset, generation changes, invalid version and error replies', () => {
    const state = createVcdWorkerState();
    const header = `$timescale 1ns $end
$scope module t $end
$var wire 1 ! a $end
$upscope $end
$enddefinitions $end
`;
    assert.equal(handleVcdWorkerRequest(state, {
      type: 'reset', version: VCD_WORKER_PROTOCOL_VERSION, generation: 1,
    }), null);
    const first = handleVcdWorkerRequest(state, structuredClone({
      type: 'append', version: VCD_WORKER_PROTOCOL_VERSION, generation: 1, requestId: 7, text: `${header}#1\n1!\n`,
    }));
    assert.ok(first && first.type === 'update');
    assert.equal(first.requestId, 7);
    assert.equal(first.generation, 1);
    assert.equal(first.reset, false);
    assert.equal(first.delta.headerDone, true);
    assert.equal(first.delta.varsAdded.length, 1);
    const mirror = createVcdMirror();
    applyVcdDelta(mirror, first.delta, true);
    const finished = handleVcdWorkerRequest(state, structuredClone({
      type: 'finish', version: VCD_WORKER_PROTOCOL_VERSION, generation: 1, requestId: 8,
    }));
    assert.ok(finished && finished.type === 'update');
    assert.equal(finished.delta.finished, true);
    applyVcdDelta(mirror, finished.delta);
    assert.equal(valueAtTime(mirror, mirror.vars[0], 1), '1');

    // Switching generation starts a fresh parser and marks the update as reset.
    const nextGen = handleVcdWorkerRequest(state, structuredClone({
      type: 'append', version: VCD_WORKER_PROTOCOL_VERSION, generation: 2, requestId: 1,
      text: `${header}#2\n0!\n`,
    }));
    assert.ok(nextGen && nextGen.type === 'update');
    assert.equal(nextGen.reset, true);
    assert.equal(nextGen.delta.varsAdded.length, 1);
    assert.equal(nextGen.delta.maxTime, 2);

    const badVersion = handleVcdWorkerRequest(state, {
      type: 'append', version: VCD_WORKER_PROTOCOL_VERSION + 1, generation: 2, requestId: 3, text: '',
    });
    assert.ok(badVersion && badVersion.type === 'error');
    assert.equal(badVersion.requestId, 3);
    assert.match(badVersion.error, /协议版本/);
  });

  await test('VCD parser adopt() continues from mirrored snapshot after worker fallback', () => {
    const head = `$timescale 10ps $end
$scope module tb $end
$var reg 4 ! nib [3:0] $end
$var wire 1 " clk $end
$upscope $end
$enddefinitions $end
#0
b1010 !
0"
#3
b0110`;
    const tracker = new VcdDeltaTracker();
    const mirror = createVcdMirror();
    const delta = structuredClone(tracker.append(head));
    applyVcdDelta(mirror, delta);
    assert.equal(delta.currentTime, 3);
    assert.equal(delta.carry, 'b0110');
    const parser = new VcdParser();
    parser.adopt(mirror, delta.currentTime, delta.carry);
    parser.append(' !\n1"\n#5\n');
    parser.finish();
    assert.equal(valueAtTime(parser.data, parser.data.varByPath.get('tb.nib')!, 3), '0110');
    assert.equal(valueAtTime(parser.data, parser.data.varByPath.get('tb.clk')!, 3), '1');
    assert.equal(parser.data.maxTime, 5);
  });

  await test('command palette fuzzy matching: Chinese/English subsequence and ranking', () => {
    const zh = fuzzyMatch('保存', '保存当前文件');
    assert.ok(zh);
    assert.deepEqual(zh!.positions, [0, 1]);
    const en = fuzzyMatch('save', '保存当前文件 Save');
    assert.ok(en);
    assert.deepEqual(en!.positions, [7, 8, 9, 10]);
    assert.equal(fuzzyMatch('xyz', '保存当前文件'), null);
    assert.deepEqual(fuzzyMatch('   ', 'anything'), { score: 0, positions: [] });
    assert.ok(fuzzyMatch('openproj', '打开项目 Open Project'));
    const exact = fuzzyMatch('save', 'save')!.score;
    const prefix = fuzzyMatch('save', 'save file')!.score;
    const sub = fuzzyMatch('save', 'auto save file')!.score;
    assert.ok(exact > prefix);
    assert.ok(prefix > sub);
    const commands = [
      { id: 'save', title: '保存当前文件', keywords: ['save', 'write'] },
      { id: 'search', title: '项目内搜索与替换', keywords: ['search', 'find'] },
      { id: 'run', title: '运行仿真', keywords: ['run', 'simulate'] },
    ];
    const byEnglish = fuzzyFilter(commands, 'find', item => [item.title, ...item.keywords]);
    assert.deepEqual(byEnglish.map(r => r.item.id), ['search']);
    const byChinese = fuzzyFilter(commands, '仿真', item => [item.title, ...item.keywords]);
    assert.deepEqual(byChinese.map(r => r.item.id), ['run']);
    const empty = fuzzyFilter(commands, '', item => item.title);
    assert.deepEqual(empty.map(r => r.item.id), ['save', 'search', 'run']);
    const ranked = fuzzyFilter(commands, 'save', item => [item.title, ...item.keywords]);
    assert.equal(ranked[0].item.id, 'save');
  });

  await test('quick open file ranking: recent first, path fuzzy filter and limits', () => {
    const files = ['rtl/alu.v', 'rtl/top.v', 'tb/tb_top.v', 'tb/tb_alu.v'];
    const recent = ['tb/tb_top.v', 'rtl/alu.v', 'missing/old.v'];
    const empty = filterQuickOpenFiles(files, '', recent);
    assert.deepEqual(empty.map(f => f.path), ['tb/tb_top.v', 'rtl/alu.v', 'rtl/top.v', 'tb/tb_alu.v']);
    assert.equal(empty[0].recent, true);
    assert.equal(empty[2].recent, false);
    const limited = filterQuickOpenFiles(files, '', recent, 2);
    assert.deepEqual(limited.map(f => f.path), ['tb/tb_top.v', 'rtl/alu.v']);
    const query = filterQuickOpenFiles(files, 'tba', recent);
    assert.deepEqual(query.map(f => f.path), ['tb/tb_alu.v']);
    assert.equal(query[0].recent, false);
    assert.deepEqual(query[0].positions, [0, 1, 6]);
    const top = filterQuickOpenFiles(files, 'top', recent);
    assert.equal(top[0].path, 'tb/tb_top.v');
    assert.equal(top[0].recent, true);
    assert.ok(top.some(f => f.path === 'rtl/top.v'));
    const names = filterQuickOpenFiles(files, 'alu', recent);
    assert.deepEqual(new Set(names.map(f => f.path)), new Set(['rtl/alu.v', 'tb/tb_alu.v']));
    assert.equal(filterQuickOpenFiles(files, 'zzz', recent).length, 0);
  });

  await test('navigation history stack: positions, back/forward, truncation and limit', () => {
    let history = createNavHistory(3);
    assert.equal(history.index, -1);
    assert.equal(canGoBack(history), false);
    assert.equal(canGoForward(history), false);
    assert.equal(goBackNav(history).location, null);
    history = recordNavLocation(history, { file: 'a.v', line: 1 });
    assert.deepEqual(currentNavLocation(history), { file: 'a.v', line: 1, column: 1 });
    assert.equal(canGoBack(history), false);
    history = recordNavLocation(history, { file: 'a.v', line: 1, column: 1 });
    assert.equal(history.entries.length, 1);
    history = recordNavLocation(history, { file: 'b.v', line: 12, column: 4 });
    history = recordNavLocation(history, { file: 'c.v', line: 3, column: 2 });
    assert.equal(history.entries.length, 3);
    assert.equal(canGoBack(history), true);
    const back1 = goBackNav(history);
    assert.deepEqual(back1.location, { file: 'b.v', line: 12, column: 4 });
    history = back1.history;
    assert.equal(canGoForward(history), true);
    assert.deepEqual(goBackNav(history).location, { file: 'a.v', line: 1, column: 1 });
    const back2 = goBackNav(history);
    history = back2.history;
    assert.equal(canGoBack(history), false);
    const forward1 = goForwardNav(history);
    assert.deepEqual(forward1.location, { file: 'b.v', line: 12, column: 4 });
    history = forward1.history;
    // New navigation truncates forward entries.
    history = recordNavLocation(history, { file: 'd.v', line: 9, column: 7 });
    assert.deepEqual(history.entries.map(e => e.file), ['a.v', 'b.v', 'd.v']);
    assert.deepEqual(history.entries[2], { file: 'd.v', line: 9, column: 7 });
    assert.equal(canGoForward(history), false);
    // Exceeding limit drops oldest entries; update changes current entry only.
    history = recordNavLocation(history, { file: 'e.v', line: 2 });
    assert.deepEqual(history.entries.map(e => e.file), ['b.v', 'd.v', 'e.v']);
    assert.equal(history.index, 2);
    const updated = updateCurrentNavLocation(history, { file: 'e.v', line: 5, column: 9 });
    assert.deepEqual(currentNavLocation(updated), { file: 'e.v', line: 5, column: 9 });
    assert.deepEqual(history.entries[2], { file: 'e.v', line: 2, column: 1 });
    const backBefore = goBackNav(updated);
    assert.deepEqual(backBefore.location, { file: 'd.v', line: 9, column: 7 });
  });

  await test('module instance assistant: index signature, auto match and Verilog generation', () => {
    const source = `module fifo #(
  parameter WIDTH = 8,
  parameter DEPTH = 16
) (
  input wire clk,
  input wire rst_n,
  input wire [WIDTH-1:0] din,
  output wire [WIDTH-1:0] dout
);
  localparam PTR_W = 4;
  wire empty;
endmodule
module top (
  input wire clk,
  input wire rst_n
);
  wire [7:0] din;
  wire [7:0] dout;
  fifo #(.WIDTH(8)) u_fifo (.clk(clk), .rst_n(rst_n), .din(din), .dout(dout));
endmodule
`;
    const index = buildProjectIndex([{ path: 'design.v', text: source }]);
    const sig = moduleSignatureFromIndex(index, 'fifo');
    assert.ok(sig);
    assert.deepEqual(sig!.ports.map(p => [p.name, p.direction, p.rangeText ?? '']), [
      ['clk', 'input', ''],
      ['rst_n', 'input', ''],
      ['din', 'input', '[WIDTH-1:0]'],
      ['dout', 'output', '[WIDTH-1:0]'],
    ]);
    assert.deepEqual(sig!.parameters, [
      { name: 'WIDTH', defaultValue: '8' },
      { name: 'DEPTH', defaultValue: '16' },
    ]);
    assert.equal(moduleSignatureFromIndex(index, 'missing'), null);
    assert.equal(moduleAtPosition(index, 'design.v', 1)?.name, 'fifo');
    assert.equal(moduleAtPosition(index, 'design.v', 15)?.name, 'top');
    assert.equal(moduleAtPosition(index, 'other.v', 1), undefined);
    const topSignals = moduleSignalNames(index, 'top');
    assert.ok(topSignals.includes('clk'));
    assert.ok(topSignals.includes('din'));
    assert.ok(!topSignals.includes('empty'));
    const named = generateModuleInstance(sig!, { instanceName: 'u_fifo', style: 'named', indent: '  ' });
    assert.equal(named, [
      '  fifo u_fifo (',
      '    .clk(),',
      '    .rst_n(),',
      '    .din(),',
      '    .dout()',
      '  );',
    ].join('\n'));
    const auto = generateModuleInstance(sig!, {
      instanceName: 'u_fifo2', style: 'auto', availableSignals: topSignals, indent: '  ',
    });
    assert.match(auto, /\.clk\(clk\)/);
    assert.match(auto, /\.rst_n\(rst_n\)/);
    assert.match(auto, /\.din\(din\)/);
    assert.match(auto, /\.dout\(dout\)/);
    const withOverrides = generateModuleInstance(sig!, {
      instanceName: 'u_fifo3', style: 'named', indent: '',
      parameterOverrides: { WIDTH: '16', DEPTH: '  ', UNKNOWN: '1' },
    });
    assert.equal(withOverrides, [
      'fifo #(',
      '  .WIDTH(16)',
      ') u_fifo3 (',
      '  .clk(),',
      '  .rst_n(),',
      '  .din(),',
      '  .dout()',
      ');',
    ].join('\n'));
    const noPorts = generateModuleInstance({ name: 'leaf', ports: [], parameters: [] }, { instanceName: 'u_leaf' });
    assert.equal(noPorts, 'leaf u_leaf (\n);');
    const bare = generateModuleInstance({ name: 'leaf', ports: [], parameters: [] }, { instanceName: '' });
    assert.match(bare, /^leaf u_leaf \(/);
  });

  await test('Verilog folding ranges: modules, blocks, tasks and comments/directives', () => {
    const source = `\`timescale 1ns/1ps
// module fake ( begin should be ignored
\`define MACRO(x) begin \\
  if (x) begin
module alu #(parameter W = 8) (
  input wire clk,
  input wire [W-1:0] a,
  output reg [W-1:0] y
);
  /* begin
     case (a) */
  always @(posedge clk) begin
    case (a)
      0: y <= 1;
      default: begin
        y <= a + 1;
      end
    endcase
  end
  function [W-1:0] inc;
    input [W-1:0] x;
    begin
      inc = x + 1;
    end
  endfunction
  task reset;
    begin
      y <= 0;
    end
  endtask
  generate
    if (W > 4) begin : wide
      wire extra;
    end
  endgenerate
endmodule
module single;
endmodule
`;
    const ranges = computeVerilogFoldingRanges(source);
    const has = (start: number, end: number) => assert.ok(
      ranges.some(r => r.start === start && r.end === end),
      `missing folding range ${start}-${end}; got ${JSON.stringify(ranges)}`,
    );
    // module alu starts line 5 and ends line 36.
    has(5, 36);
    // always begin at line 12 closes at line 19.
    has(12, 19);
    // case at line 13 closes at line 18.
    has(13, 18);
    // default begin at line 15 closes at line 17.
    has(15, 17);
    // function line 20 closes line 25; inner begin line 22 closes line 24.
    has(20, 25);
    has(22, 24);
    // task line 26 closes line 30; inner begin line 27 closes line 29.
    has(26, 30);
    has(27, 29);
    // generate line 31 closes line 35.
    has(31, 35);
    // if begin line 32 closes line 34.
    has(32, 34);
    // Second module spans lines 37-38.
    has(37, 38);
    // Comment/directive lines never open blocks.
    for (const line of [1, 2, 3, 4, 10, 11]) {
      assert.equal(ranges.some(r => r.start === line), false, `line ${line}`);
    }
  });

  await test('FSM extraction: parameterized states, two-process case, hex/bin encodings, outputs and self-loops', () => {
    const source = `module traffic #(parameter W = 2) (
  input clk,
  input rst_n,
  input go,
  input [1:0] mode,
  output reg [1:0] lamp
);
  localparam [1:0] IDLE = 2'd0,
                   GREEN = 2'b01,
                   YELLOW = 2'h2,
                   RED = 2'd3;
  reg [1:0] state, next_state;
  reg [7:0] count;

  always @(posedge clk or negedge rst_n) begin
    if (!rst_n) state <= IDLE;
    else state <= next_state;
  end

  always @(posedge clk) begin
    if (!rst_n) count <= 8'd0;
    else count <= count + 1;
  end

  always @(*) begin
    next_state = state;
    lamp = 2'b00;
    case (state)
      IDLE: begin
        lamp = 2'b01;
        if (go) next_state = GREEN;
        else next_state = IDLE;
      end
      GREEN: begin
        lamp = 2'b10;
        case (mode)
          2'b00: next_state = GREEN;
          2'b01: next_state = YELLOW;
          default: next_state = RED;
        endcase
      end
      YELLOW: next_state = RED;
      RED: next_state = IDLE;
      default: next_state = IDLE;
    endcase
  end
endmodule`;
    const lineOf = (needle: string) => source.slice(0, source.indexOf(needle)).split('\n').length;
    const result = extractFsms(source, 'traffic.v');
    assert.equal(result.machines.length, 1);
    const machine = result.machines[0];
    assert.equal(machine.name, 'traffic.state');
    assert.equal(machine.moduleName, 'traffic');
    assert.equal(machine.file, 'traffic.v');
    assert.equal(machine.stateRegister, 'state');
    assert.equal(machine.stateWidth, 2);
    assert.equal(machine.resetState, 'IDLE');
    assert.equal(machine.line, lineOf('reg [1:0] state'));
    assert.deepEqual(machine.states.map(s => s.name), ['IDLE', 'GREEN', 'YELLOW', 'RED']);
    assert.deepEqual(machine.states.map(s => s.encoding), ["2'd0", "2'b01", "2'h2", "2'd3"]);
    assert.deepEqual(machine.states.map(s => s.value), ['00', '01', '10', '11']);
    assert.deepEqual(machine.states.map(s => s.reset), [true, false, false, false]);
    assert.equal(machine.warnings.length, 0);

    const idle = machine.states[0];
    assert.deepEqual(idle.outputs, ["lamp = 2'b01"]);
    const idleGo = idle.transitions.find(t => t.to === 'GREEN')!;
    assert.equal(idleGo.condition, 'go');
    assert.equal(idleGo.sourceLine, lineOf('if (go) next_state = GREEN'));
    assert.deepEqual(idleGo.outputs, ["lamp = 2'b01"]);
    const idleHold = idle.transitions.find(t => t.to === 'IDLE')!;
    assert.equal(idleHold.condition, '!go');

    const green = machine.states[1];
    assert.ok(green.transitions.some(t => t.to === 'GREEN' && t.condition === "mode == 2'b00"));
    assert.ok(green.transitions.some(t => t.to === 'YELLOW' && t.condition === "mode == 2'b01"));
    assert.ok(green.transitions.some(t => t.to === 'RED' && t.condition === 'default'));
    assert.deepEqual(green.outputs, ["lamp = 2'b10"]);
    const yellow = machine.states[2];
    assert.deepEqual(yellow.transitions.map(t => [t.to, t.condition]), [['RED', '']]);
    const red = machine.states[3];
    assert.deepEqual(red.transitions.map(t => [t.to, t.condition]), [['IDLE', '']]);
  });

  await test('FSM extraction: if/else style machine, reset branch and multiple FSMs per file/project', () => {
    const source = `module lock #(parameter WIDTH = 2) (
  input clk, reset, code_ok, ack,
  input [1:0] tries
);
  localparam S_LOCKED = 2'b00;
  localparam S_OPEN = 2'h1;
  localparam S_ALARM = 2'd2;
  reg [1:0] st;
  always @(posedge clk or posedge reset) begin
    if (reset) st <= S_LOCKED;
    else if (st == S_LOCKED) begin
      if (code_ok) st <= S_OPEN;
      else if (tries == 2'd3) st <= S_ALARM;
    end else if (st == S_OPEN) begin
      st <= S_LOCKED;
    end else if (st == S_ALARM) begin
      if (ack) st <= S_LOCKED;
    end
  end
endmodule
module blink(input clk, input rst, output reg [1:0] light);
  localparam [1:0] OFF = 2'b00, ON = 2'b01;
  reg [1:0] cur;
  always @(posedge clk) begin
    if (rst) cur <= OFF;
    else if (cur == OFF) cur <= ON;
    else cur <= OFF;
  end
  always @(*) light = (cur == ON) ? 2'b11 : 2'b00;
endmodule`;
    const lineOf = (needle: string) => source.slice(0, source.indexOf(needle)).split('\n').length;
    const result = extractFsms(source, 'locks.v');
    assert.deepEqual(result.machines.map(m => m.name), ['lock.st', 'blink.cur']);
    const lock = result.machines[0];
    assert.equal(lock.stateWidth, 2);
    assert.equal(lock.resetState, 'S_LOCKED');
    assert.deepEqual(lock.states.map(s => s.name), ['S_LOCKED', 'S_OPEN', 'S_ALARM']);
    assert.deepEqual(lock.states.map(s => s.encoding), ["2'b00", "2'h1", "2'd2"]);
    const locked = lock.states[0];
    const toOpen = locked.transitions.find(t => t.to === 'S_OPEN')!;
    assert.equal(toOpen.condition, 'code_ok');
    assert.equal(toOpen.sourceLine, lineOf('if (code_ok) st <= S_OPEN'));
    const toAlarm = locked.transitions.find(t => t.to === 'S_ALARM')!;
    assert.equal(toAlarm.condition, "!code_ok && tries == 2'd3");
    assert.equal(lock.states[1].transitions.length, 1);
    assert.equal(lock.states[1].transitions[0].to, 'S_LOCKED');
    assert.equal(lock.states[1].transitions[0].condition, '');
    assert.ok(lock.states[2].transitions.some(t => t.to === 'S_LOCKED' && t.condition === 'ack'));

    const blink = result.machines[1];
    assert.equal(blink.resetState, 'OFF');
    assert.deepEqual(blink.states.map(s => s.name), ['OFF', 'ON']);
    assert.deepEqual(blink.states[0].transitions.map(t => [t.to, t.condition]), [['ON', '']]);
    assert.deepEqual(blink.states[1].transitions.map(t => [t.to, t.condition]), [['OFF', '']]);

    const files = extractFsmsFromFiles([
      { file: 'a.v', text: source.split('\nmodule blink')[0] },
      { file: 'b.v', text: 'module blink' + source.split('\nmodule blink')[1] },
    ]);
    assert.deepEqual(files.machines.map(m => `${m.file}:${m.name}`), ['a.v:lock.st', 'b.v:blink.cur']);
  });

  await test('FSM extraction: wildcard casez, unknown state names and incomplete/malformed source tolerance', () => {
    const casezSource = `module z(input clk, rst, input [1:0] sel);
  localparam [1:0] A = 2'b00, B = 2'b01, C = 2'b10;
  reg [1:0] state;
  always @(posedge clk) begin
    if (!rst) state <= A;
    else casez (state)
      2'b0?: state <= B;
      C: state <= A;
      default: state <= A;
    endcase
  end
endmodule`;
    const zr = extractFsms(casezSource, 'z.v');
    assert.equal(zr.machines.length, 1);
    const zm = zr.machines[0];
    assert.deepEqual(zm.states.map(s => s.name), ['A', 'B', 'C']);
    assert.ok(zm.states[0].transitions.some(t => t.to === 'B'), 'A matches 2\'b0?');
    assert.ok(zm.states[1].transitions.some(t => t.to === 'B'), 'B matches 2\'b0?');
    assert.ok(zm.states[2].transitions.some(t => t.to === 'A'), 'C explicit');

    const unknownSource = `module u(input clk, rst); reg [1:0] state;
  always @(posedge clk) begin
    if (!rst) state <= S_IDLE;
    else if (state == S_IDLE) state <= S_RUN;
    else state <= S_IDLE;
  end
endmodule`;
    const ur = extractFsms(unknownSource, 'u.v');
    assert.equal(ur.machines.length, 1);
    assert.deepEqual(ur.machines[0].states.map(s => s.name), ['S_IDLE', 'S_RUN']);
    assert.ok(ur.machines[0].states.every(s => s.encoding === '?'));
    assert.ok(ur.warnings.some(w => /未找到参数/.test(w)));

    const broken = `\`timescale 1ns/1ps
// comment with module fake endmodule
module broken(input clk, rst);
  localparam S0 = 2'b00;
  reg [1:0] state;
  always @(posedge clk) begin
    if (!rst) state <= S0;
    else begin
      case (state)
        2'b00: state <= 2'b01;
        2'b01: state <= ???;
        default: state <= state;
`;
    const br = extractFsms(broken, 'broken.v');
    assert.equal(br.machines.length, 1);
    assert.ok(br.machines[0].states.some(s => s.name === 'S0' && s.reset));
    assert.ok(br.machines[0].states.some(s => s.name === '2\'b01'));
    assert.ok(br.warnings.length > 0);
    assert.deepEqual(extractFsms('', 'empty.v'), { machines: [], warnings: [] });
    assert.doesNotThrow(() => extractFsms('module ; always @(posedge clk) if (', 'bad.v'));
    assert.doesNotThrow(() => extractFsms('not verilog at all {{{ ))) endcase state <=', 'junk.v'));
    assert.doesNotThrow(() => extractFsms('/* unterminated', 'comment.v'));
  });

  await test('FSM diagram rendering: auto layout, arrows, labels, reset marker and XML escaping', () => {
    const source = `module d(input clk, rst, input [1:0] op);
  localparam [1:0] S0 = 2'b00, S1 = 2'b01;
  reg [1:0] state;
  always @(posedge clk) begin
    if (rst) state <= S0;
    else case (state)
      S0: if (op < 2'b10) state <= S1; else state <= S0;
      S1: state <= S0;
    endcase
  end
endmodule`;
    const machine = extractFsms(source, 'd.v').machines[0];
    const render = renderFsmDiagram(machine);
    assert.equal(render.layout.nodes.length, 2);
    assert.ok(render.layout.edges.length >= 3);
    assert.ok(render.layout.edges.some(e => e.from === 'S0' && e.to === 'S1'));
    assert.ok(render.layout.edges.some(e => e.selfLoop && e.from === 'S0'));
    assert.ok(render.inner.includes('marker-end="url(#fsm-arrow)"'));
    assert.ok(render.inner.includes('marker-end="url(#fsm-reset-arrow)"'));
    assert.ok(render.inner.includes('fsm-node reset'));
    assert.ok(render.inner.includes('>S0<'));
    assert.ok(render.inner.includes('>S1<'));
    assert.ok(render.inner.includes('复位'));
    assert.ok(render.inner.includes('op &lt; 2&apos;b10') || render.inner.includes('op &lt; 2\'b10'));
    assert.ok(render.width > 0 && render.height > 0);
    for (const edge of render.layout.edges) {
      assert.ok(Number.isFinite(edge.labelX) && Number.isFinite(edge.labelY));
      assert.ok(edge.path.startsWith('M '));
    }
  });

  await test('checks overview scanner: tolerant parsing, counts, filters and directory scan', async () => {
    const good = summarizeStimulusText('stimulus/adder.ivstim', JSON.stringify({
      version: 1,
      top: 'adder',
      stopTime: 250.12345,
      expect: { sum: '0x1f', bad: 4, empty: '  ' },
      checks: [
        { time: 10, expect: { sum: '0b1?', skip: '' } },
        { time: 'oops', expect: { sum: '1' } },
        { time: 20, expect: { sum: 5 } },
      ],
      assertions: [
        { time: 5, signal: 'a', op: '==', value: '0b001? ' },
        { time: 6, signal: 'a', op: '===', value: '1' },
        { time: -1, signal: 'a', op: '!=', value: '1' },
        { time: 7, signal: ' ', op: '==', value: '1' },
        { time: 8, signal: 'y', op: '!=', value: ' ' },
      ],
    }));
    assert.equal(good.top, 'adder');
    assert.equal(good.stopTime, 250.123);
    assert.deepEqual(good.expect, [{ port: 'sum', value: '0x1f' }]);
    assert.deepEqual(good.checks, [{ time: 10, port: 'sum', expected: '0b1?' }]);
    assert.deepEqual(good.assertions, [{ time: 5, signal: 'a', op: '==', value: '0b001?' }]);
    assert.ok(good.warnings.some(w => w.includes('最终期望 bad')));
    assert.ok(good.warnings.some(w => w.includes('检查点 #2')));
    assert.ok(good.warnings.some(w => w.includes('检查点 #3')));
    assert.ok(good.warnings.some(w => w.includes('断言 #2')));
    assert.ok(good.warnings.some(w => w.includes('断言 #3')));
    assert.ok(good.warnings.some(w => w.includes('断言 #4')));
    assert.ok(good.warnings.some(w => w.includes('断言 #5')));

    const broken = summarizeStimulusText('stimulus/broken.ivstim', '{ not json');
    assert.equal(broken.top, 'broken');
    assert.equal(broken.stopTime, 100);
    assert.deepEqual(broken.expect, []);
    assert.deepEqual(broken.checks, []);
    assert.deepEqual(broken.assertions, []);
    assert.equal(broken.warnings.length, 1);
    assert.match(broken.warnings[0], /JSON 解析失败/);

    const nonObject = summarizeStimulusText('stimulus/list.ivstim', '[]');
    assert.equal(nonObject.top, 'list');
    assert.match(nonObject.warnings[0], /根节点必须是 JSON 对象/);

    const badTypes = summarizeStimulusText('stimulus/types.ivstim', JSON.stringify({
      top: 123,
      stopTime: -1,
      expect: [],
      checks: 'x',
      assertions: [{ time: 1, signal: 's', op: '==', value: '1' }, null],
    }));
    assert.equal(badTypes.top, 'types');
    assert.equal(badTypes.stopTime, 100);
    assert.equal(badTypes.assertions.length, 1);
    assert.ok(badTypes.warnings.some(w => w.includes('top 字段无效')));
    assert.ok(badTypes.warnings.some(w => w.includes('stopTime 无效')));
    assert.ok(badTypes.warnings.some(w => w.includes('expect 字段必须是对象')));
    assert.ok(badTypes.warnings.some(w => w.includes('checks 字段必须是数组')));
    assert.ok(badTypes.warnings.some(w => w.includes('断言 #2 不是对象')));

    const readErrors = summarizeStimulusReadResults([
      { file: 'stimulus/ok.ivstim', text: JSON.stringify({ top: 'ok', stopTime: 50 }) },
      { file: 'stimulus/missing.ivstim', error: 'EACCES' },
    ]);
    assert.equal(readErrors.length, 2);
    assert.equal(readErrors[1].top, 'missing');
    assert.deepEqual(readErrors[1].warnings, ['读取文件失败：EACCES']);

    const counts = checksOverviewCounts([good, broken]);
    assert.deepEqual(counts, {
      files: 2, tops: 2, expect: 1, checkpoints: 1, assertions: 1,
      warnings: good.warnings.length + 1,
    });
    const byPort = filterStimulusSummaries([good, broken], { query: 'sum' });
    assert.equal(byPort.length, 1);
    assert.equal(byPort[0].file, 'stimulus/adder.ivstim');
    assert.equal(byPort[0].expect.length, 1);
    assert.equal(byPort[0].checks.length, 1);
    assert.equal(byPort[0].assertions.length, 0);
    const byMeta = filterStimulusSummaries([good, broken], { query: 'adder' });
    assert.equal(byMeta[0].assertions.length, 1);
    const checkpointOnly = filterStimulusSummaries([good, broken], { category: 'checkpoint' });
    assert.deepEqual(checkpointOnly.map(s => s.file), ['stimulus/adder.ivstim']);
    assert.equal(checkpointOnly[0].expect.length, 0);
    assert.equal(checkpointOnly[0].checks.length, 1);
    assert.equal(checkpointOnly[0].assertions.length, 0);
    assert.equal(filterStimulusSummaries([good, broken], { category: 'checkpoint', query: 'zzz' }).length, 0);
    // Malformed files without entries still appear in the unfiltered overview.
    assert.equal(filterStimulusSummaries([good, broken], {}).length, 2);

    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-checks-'));
    try {
      assert.deepEqual(await listStimulusChecks(dir), { ok: true, summaries: [] });
      await mkdir(path.join(dir, 'stimulus'));
      assert.deepEqual(await listStimulusChecks(dir), { ok: true, summaries: [] });
      await writeFile(path.join(dir, 'stimulus', 'b_bad.ivstim'), '{ broken');
      await writeFile(path.join(dir, 'stimulus', 'a_good.ivstim'), JSON.stringify({
        top: 'adder', stopTime: 20, expect: { sum: '1' },
        checks: [{ time: 10, expect: { sum: '0' } }],
        assertions: [{ time: 5, signal: 'a', op: '==', value: '1' }],
      }));
      await writeFile(path.join(dir, 'stimulus', 'ignore.txt'), 'not a stimulus');
      const res = await listStimulusChecks(dir);
      assert.equal(res.ok, true);
      assert.deepEqual(res.summaries.map(s => s.file), ['stimulus/a_good.ivstim', 'stimulus/b_bad.ivstim']);
      assert.equal(res.summaries[0].top, 'adder');
      assert.equal(res.summaries[0].expect[0].port, 'sum');
      assert.equal(res.summaries[1].top, 'b_bad');
      assert.match(res.summaries[1].warnings[0], /JSON 解析失败/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('module docs: Markdown generation, project docs, header comment and escaping', () => {
    const source = `module leaf (
  input wire [3:0] a,
  output wire y
);
  assign y = ~^a;
endmodule
module fifo #(
  parameter WIDTH = 8,
  parameter DEPTH = 16
) (
  input wire clk,
  input wire rst_n,
  input wire [WIDTH-1:0] din,
  output wire [WIDTH-1:0] dout
);
  localparam PTR_W = 4;
  wire empty;
  leaf u_leaf (.a(din[3:0]), .y(empty));
  assign dout = din;
endmodule
`;
    const index = buildProjectIndex([{ path: 'design.v', text: source }]);
    assert.equal(rangeWidthFromText('[7:0]'), 8);
    assert.equal(rangeWidthFromText('[3:0]'), 4);
    assert.equal(rangeWidthFromText('[WIDTH-1:0]'), undefined);
    assert.equal(rangeWidthFromText(undefined), undefined);

    const leaf = collectModuleDoc(index, 'leaf');
    assert.ok(leaf);
    assert.equal(leaf!.name, 'leaf');
    assert.equal(leaf!.file, 'design.v');
    assert.equal(leaf!.line, 1);
    assert.deepEqual(leaf!.ports.map(p => [p.name, p.direction, p.rangeText ?? '', p.width]), [
      ['a', 'input', '[3:0]', 4],
      ['y', 'output', '', undefined],
    ]);
    assert.match(leaf!.ports[0].type, /wire/);
    assert.equal(leaf!.ports[0].description, '待补充');

    const fifo = collectModuleDoc(index, 'fifo', { description: 'FIFO */ buffer\nnext', portDescriptions: { clk: '主时钟 */' } });
    assert.ok(fifo);
    assert.equal(fifo!.line, 7);
    assert.deepEqual(fifo!.parameters.map(p => [p.name, p.kind, p.defaultValue]), [
      ['WIDTH', 'parameter', '8'],
      ['DEPTH', 'parameter', '16'],
    ]);
    assert.deepEqual(fifo!.localparams.map(p => [p.name, p.kind, p.defaultValue]), [['PTR_W', 'localparam', '4']]);
    assert.deepEqual(fifo!.ports.map(p => [p.name, p.direction, p.rangeText ?? '']), [
      ['clk', 'input', ''],
      ['rst_n', 'input', ''],
      ['din', 'input', '[WIDTH-1:0]'],
      ['dout', 'output', '[WIDTH-1:0]'],
    ]);
    assert.deepEqual(fifo!.instances, [{ name: 'u_leaf', moduleType: 'leaf' }]);
    assert.equal(fifo!.description, 'FIFO */ buffer\nnext');
    assert.equal(fifo!.ports[0].description, '主时钟 */');

    const md = renderModuleMarkdown(fifo!);
    assert.match(md, /^# 模块 `fifo`/);
    assert.match(md, /- 文件：`design\.v:7`/);
    assert.match(md, /\| `WIDTH` \| parameter \| — \| `8` \| 待补充 \|/);
    assert.match(md, /\| `PTR_W` \| localparam \| — \| `4` \| 待补充 \|/);
    assert.match(md, /\| `din` \| input \| \[WIDTH-1:0\] \| wire \| 待补充 \|/);
    assert.match(md, /\| `clk` \| input \| 1 位 \| wire \| 主时钟 \*\/ \|/);
    assert.match(md, /\| `u_leaf` \| `leaf` \|/);
    assert.match(md, /## 说明\n\nFIFO \*\/ buffer next/);
    const leafMd = renderModuleMarkdown(leaf!);
    assert.match(leafMd, /\[3:0\]（4 位）/);

    const projectMd = renderProjectMarkdown(index);
    assert.match(projectMd, /^# 项目模块文档/);
    assert.match(projectMd, /共 2 个模块/);
    assert.match(projectMd, /- `leaf` — `design\.v:1`/);
    assert.match(projectMd, /- `fifo` — `design\.v:7`/);
    assert.ok(projectMd.indexOf('# 模块 `leaf`') < projectMd.indexOf('# 模块 `fifo`'));
    assert.equal(collectModuleDoc(index, 'missing'), null);
    assert.match(renderProjectMarkdown(buildProjectIndex([])), /> 暂无模块。/);

    const header = generateModuleHeaderComment(fifo!);
    assert.ok(header.startsWith('/*\n'));
    assert.ok(header.endsWith(' */'));
    assert.equal(header.indexOf('*/'), header.length - 2);
    assert.ok(!header.slice(2, -2).includes('*/'));
    assert.match(header, /\* 模块：fifo/);
    assert.match(header, /\* 文件：design\.v:7/);
    assert.match(header, /\* FIFO \* \/ buffer next/);
    assert.match(header, /\*   - input wire clk/);
    assert.match(header, /\*   - WIDTH \(parameter\) = 8/);
    assert.match(header, /\*   - input wire \[WIDTH-1:0\] din/);
    assert.match(header, /\*   - leaf u_leaf/);
    assert.match(generateModuleHeaderComment(leaf!), /\*   - input wire \[3:0\] a/);

    const sourceText = 'module leaf;\nendmodule\n';
    assert.equal(
      insertCommentBeforeLine(sourceText, 1, header),
      `${header}\nmodule leaf;\nendmodule\n`,
    );
    const crlf = 'module x;\r\nendmodule\r\n';
    assert.equal(insertCommentBeforeLine(crlf, 1, '/* a */'), '/* a */\r\nmodule x;\r\nendmodule\r\n');
  });


  await test('module docs: leading comment extraction, markdown escaping and header preservation', () => {
    const source = `// 顶层模块描述 | 含管道
// 第二行说明 */ 与 /*
module fifo #(
  // 位宽参数
  parameter WIDTH = 8,
  // 深度参数
  parameter DEPTH = 16
) (
  // 时钟输入
  input wire clk,
  // 数据 | 输入
  input wire [WIDTH-1:0] din,
  // 备用 | 转义 \\| 数据
  output wire [WIDTH-1:0] dout
);
  // 指针位宽
  localparam PTR_W = 4;
  wire empty;
  assign dout = din;
endmodule

/*
 * 多行块注释
 * 第二行
 */
module legacy(clk, q);
  // 时钟
  input wire clk;
  // 输出
  output wire q;
  assign q = clk;
endmodule

// 与模块隔开空行

module blank_sep(a);
  // 与端口隔开空行

  input wire a;
endmodule
`;
    const index = buildProjectIndex([{ path: 'docs.v', text: source }]);
    const fifo = collectModuleDoc(index, 'fifo')!;
    assert.equal(fifo.description, '顶层模块描述 | 含管道 第二行说明 * / 与 / *');
    assert.equal(fifo.parameters.find(p => p.name === 'WIDTH')!.description, '位宽参数');
    assert.equal(fifo.parameters.find(p => p.name === 'DEPTH')!.description, '深度参数');
    assert.equal(fifo.localparams.find(p => p.name === 'PTR_W')!.description, '指针位宽');
    assert.equal(fifo.ports.find(p => p.name === 'clk')!.description, '时钟输入');
    assert.equal(fifo.ports.find(p => p.name === 'din')!.description, '数据 | 输入');
    assert.equal(fifo.ports.find(p => p.name === 'dout')!.description, '备用 | 转义 \\| 数据');

    const md = renderModuleMarkdown(fifo);
    assert.ok(md.includes('| `din` | input | [WIDTH-1:0] | wire | 数据 \\| 输入 |'));
    assert.ok(md.includes('| `dout` | output | [WIDTH-1:0] | wire | 备用 \\| 转义 \\| 数据 |'));
    assert.ok(md.includes('| `WIDTH` | parameter | — | `8` | 位宽参数 |'));

    const legacy = collectModuleDoc(index, 'legacy')!;
    assert.equal(legacy.description, '多行块注释 第二行');
    assert.equal(legacy.ports.find(p => p.name === 'clk')!.description, '时钟');
    assert.equal(legacy.ports.find(p => p.name === 'q')!.description, '输出');

    const blank = collectModuleDoc(index, 'blank_sep')!;
    assert.equal(blank.description, '待补充');
    assert.equal(blank.ports.find(p => p.name === 'a')!.description, '待补充');

    // Generated header comments keep extracted descriptions when available.
    const header = generateModuleHeaderComment(fifo);
    assert.ok(header.includes('* 顶层模块描述 | 含管道 第二行说明 * / 与 / *'));
    assert.match(header, /\*   - WIDTH \(parameter\) = 8 — 位宽参数/);
    assert.match(header, /\*   - input wire clk — 时钟输入/);
    assert.match(header, /\*   - input wire \[WIDTH-1:0\] din — 数据 \| 输入/);
    const inserted = insertCommentBeforeLine(source, 2, header);
    assert.ok(inserted.includes(header));

    // Comments survive worker/index serialization.
    const roundTrip = deserializeProjectIndex(serializeProjectIndex(index));
    assert.equal(roundTrip.modules.get('fifo')?.docComment, '顶层模块描述 | 含管道 第二行说明 * / 与 / *');
    assert.equal(roundTrip.symbols.get('sym:fifo#WIDTH')?.docComment, '位宽参数');
    assert.equal(collectModuleDoc(roundTrip, 'fifo')!.ports[0].description, '时钟输入');
  });

  await test('inlay hints: named port direction/width and parameter override labels', () => {
    const source = `module sink #(parameter WIDTH = 8, parameter DEPTH = 16) (
  input wire clk,
  input wire [7:0] data,
  input wire [WIDTH-1:0] bus,
  output wire valid,
  output reg [3:0] count
);
endmodule
module top(input wire clk, input wire [7:0] d, output wire v);
  wire [3:0] c;
  wire unknown_sig;
  sink #(.WIDTH(16), .DEPTH(32), .NOPE(5)) u0 (
    .clk(clk),
    .data(d),
    .bus(d),
    .valid(v),
    .count(c),
    .missing(unknown_sig)
  );
endmodule
`;
    const index = buildProjectIndex([{ path: 'top.v', text: source }]);
    const lines = source.split('\n');
    const lineOf = (needle: string) => lines.findIndex(line => line.includes(needle)) + 1;
    const all = inlayHintsForFile(index, 'top.v', { startLineNumber: 1, endLineNumber: lines.length });
    const hintAt = (name: string, role: 'portLabel' | 'paramLabel') => {
      const occ = index.occurrences.find(o => o.role === role && o.name === name && o.file === 'top.v')!;
      return all.find(h => h.line === occ.line && h.column === occ.endColumn);
    };
    assert.equal(hintAt('clk', 'portLabel')?.label, '输入 1位');
    assert.equal(hintAt('data', 'portLabel')?.label, '输入 8位');
    assert.equal(hintAt('bus', 'portLabel')?.label, '输入 [WIDTH-1:0]');
    assert.equal(hintAt('valid', 'portLabel')?.label, '输出 1位');
    assert.equal(hintAt('count', 'portLabel')?.label, '输出 4位');
    assert.equal(hintAt('WIDTH', 'paramLabel')?.label, '参数=16');
    assert.equal(hintAt('DEPTH', 'paramLabel')?.label, '参数=32');
    assert.equal(hintAt('NOPE', 'paramLabel')?.label, '参数=5');
    assert.equal(hintAt('missing', 'portLabel'), undefined);

    const withUnresolved = inlayHintsForFile(index, 'top.v', {
      startLineNumber: 1, endLineNumber: lines.length,
    }, { includeUnresolved: true });
    const missingOcc = index.occurrences.find(o => o.role === 'portLabel' && o.name === 'missing')!;
    assert.equal(withUnresolved.find(h => h.line === missingOcc.line && h.column === missingOcc.endColumn)?.label, '未找到');

    // Only occurrences in the visible range produce hints.
    const dataLine = lineOf('.data(d)');
    const visible = inlayHintsForFile(index, 'top.v', { startLineNumber: dataLine, endLineNumber: dataLine });
    assert.ok(visible.length >= 1);
    assert.ok(visible.every(h => h.line === dataLine));
    assert.ok(visible.some(h => h.label === '输入 8位'));

    // Editing the source and re-indexing refreshes hint data (unsaved model flow).
    const edited = source.replace('output reg [3:0] count', 'output reg [7:0] count');
    const editedIndex = buildProjectIndex([{ path: 'top.v', text: edited }]);
    const editedHints = inlayHintsForFile(editedIndex, 'top.v', { startLineNumber: 1, endLineNumber: lines.length });
    const countOcc = editedIndex.occurrences.find(o => o.role === 'portLabel' && o.name === 'count')!;
    assert.equal(editedHints.find(h => h.line === countOcc.line && h.column === countOcc.endColumn)?.label, '输出 8位');
  });

  await test('quick fixes: missing include, missing module skeleton and unresolved wire declaration', () => {
    assert.equal(resolveIncludeTargetPath('rtl/top.v', 'missing.vh'), 'rtl/missing.vh');
    assert.equal(resolveIncludeTargetPath('top.v', 'defs/inc.vh'), 'defs/inc.vh');
    assert.equal(resolveIncludeTargetPath('rtl/top.v', '../inc/defs.vh'), 'inc/defs.vh');
    assert.equal(resolveIncludeTargetPath('rtl/top.v', '../../escape.vh'), undefined);
    assert.equal(resolveIncludeTargetPath('rtl/top.v', 'missing.h'), undefined);
    assert.equal(suggestModuleFilePath('rtl/top.v', 'foo', []), 'rtl/foo.v');
    assert.equal(suggestModuleFilePath('tb/tb_top.v', 'foo', ['rtl/existing.v']), 'rtl/foo.v');
    assert.match(generateModuleSkeleton('foo', ['clk', 'data']), /module foo \(/);

    const source = `\`include "missing.vh"
\`include "../../escape.vh"
module top(input wire clk, input wire [7:0] din, output wire [7:0] dout);
  wire existing;
  assign existing = din[0];
  missing_mod #(.WIDTH(4)) u_missing (
    .clk(clk),
    .data(din),
    .out(dout)
  );
  assign result = din;
  // ghost_comment should never become an occurrence
  initial $display("ghost_string");
endmodule
`;
    const index = buildProjectIndex([{ path: 'rtl/top.v', text: source }]);
    const lines = source.split('\n');
    const lineOf = (needle: string) => lines.findIndex(line => line.includes(needle)) + 1;
    const rangeAt = (line: number, column: number) => ({
      startLineNumber: line, startColumn: column, endLineNumber: line, endColumn: column,
    });
    const missingIncludeOcc = index.occurrences.find(o => o.role === 'include' && o.name === 'missing.vh')!;
    const includeFixes = planQuickFixes({
      index, file: 'rtl/top.v', source, existingFiles: [],
      range: rangeAt(missingIncludeOcc.line, missingIncludeOcc.column + 1),
    });
    const includeFix = includeFixes.find(fix => fix.kind === 'create-file' && fix.action === 'create-include');
    assert.ok(includeFix && includeFix.kind === 'create-file');
    assert.equal(includeFix.title, '创建缺失头文件并打开');
    assert.equal(includeFix.targetPath, 'rtl/missing.vh');
    assert.equal(includeFix.requiresConfirm, false);
    assert.match(includeFix.content, /缺失头文件/);

    const escapeOcc = index.occurrences.find(o => o.role === 'include' && o.name.includes('escape'))!;
    assert.equal(planQuickFixes({
      index, file: 'rtl/top.v', source, existingFiles: [],
      range: rangeAt(escapeOcc.line, escapeOcc.column + 1),
    }).length, 0);

    const existingInclude = planQuickFixes({
      index, file: 'rtl/top.v', source, existingFiles: ['rtl/missing.vh'],
      range: rangeAt(missingIncludeOcc.line, missingIncludeOcc.column + 1),
    });
    assert.equal(existingInclude.length, 0);

    const moduleRefOcc = index.occurrences.find(o => o.role === 'moduleRef' && o.name === 'missing_mod')!;
    const moduleFixes = planQuickFixes({
      index, file: 'rtl/top.v', source, existingFiles: [],
      range: rangeAt(moduleRefOcc.line, moduleRefOcc.column + 1),
    });
    const moduleFix = moduleFixes.find(fix => fix.kind === 'create-file' && fix.action === 'create-module');
    assert.ok(moduleFix && moduleFix.kind === 'create-file');
    assert.equal(moduleFix.title, '创建模块定义文件');
    assert.equal(moduleFix.targetPath, 'rtl/missing_mod.v');
    assert.match(moduleFix.content, /module missing_mod \(/);
    assert.match(moduleFix.content, /input wire clk/);
    assert.match(moduleFix.content, /input wire data/);
    assert.match(moduleFix.content, /input wire out/);
    assert.match(moduleFix.content, /endmodule/);
    assert.equal(planQuickFixes({
      index, file: 'rtl/top.v', source, existingFiles: ['rtl/missing_mod.v'],
      range: rangeAt(moduleRefOcc.line, moduleRefOcc.column + 1),
    }).length, 0);

    const resultOcc = index.occurrences.find(o => o.role === 'ref' && o.name === 'result')!;
    const wireFixes = planQuickFixes({
      index, file: 'rtl/top.v', source, existingFiles: [],
      range: rangeAt(resultOcc.line, resultOcc.column + 1),
    });
    assert.equal(wireFixes.length, 1);
    const wireFix = wireFixes[0];
    assert.ok(wireFix.kind === 'declare-wire');
    assert.equal(wireFix.title, '在模块中声明 wire result');
    assert.equal(wireFix.declaration, 'wire result;');
    assert.equal(wireFix.insertLine, lineOf('wire existing;') + 1);
    assert.equal(wireFix.insertColumn, 1);
    assert.equal(wireFix.text, '  wire result;\n');

    // Strings/comments/system tasks are not identifier reference occurrences.
    const ghostLine = lineOf('ghost_string');
    assert.equal(planQuickFixes({
      index, file: 'rtl/top.v', source, existingFiles: [],
      range: rangeAt(ghostLine, source.split('\n')[ghostLine - 1].indexOf('ghost_string') + 2),
    }).length, 0);
  });

  await test('quick fixes: width inference from port connection, part select and sized literal', () => {
    const source = `module sink (
  input wire [7:0] data,
  output wire [3:0] count
);
endmodule
module top(input wire clk);
  wire [3:0] existing;
  sink u0 (.data(from_port), .count(to_port));
  assign from_literal = 8'hAA;
  assign sliced = existing[3:0];
  assign literal_ok = 4'b1010;
endmodule
`;
    const index = buildProjectIndex([{ path: 'rtl/width.v', text: source }]);
    const lines = source.split('\n');
    const rangeFor = (name: string) => {
      const occ = index.occurrences.find(o => o.role === 'ref' && o.name === name)!;
      return { startLineNumber: occ.line, startColumn: occ.column + 1, endLineNumber: occ.line, endColumn: occ.column + 1 };
    };
    const planFor = (name: string) => planQuickFixes({
      index, file: 'rtl/width.v', source, existingFiles: [], range: rangeFor(name),
    })[0];
    const fromPort = planFor('from_port');
    assert.ok(fromPort && fromPort.kind === 'declare-wire');
    assert.equal(fromPort.declaration, 'wire [7:0] from_port;');
    assert.equal(fromPort.title, '在模块中声明 wire [7:0] from_port');
    const toPort = planFor('to_port');
    assert.ok(toPort && toPort.kind === 'declare-wire');
    assert.equal(toPort.declaration, 'wire [3:0] to_port;');
    const fromLiteral = planFor('from_literal');
    assert.ok(fromLiteral && fromLiteral.kind === 'declare-wire');
    assert.equal(fromLiteral.declaration, 'wire [7:0] from_literal;');
    const sliced = planFor('sliced');
    assert.ok(sliced && sliced.kind === 'declare-wire');
    assert.equal(sliced.declaration, 'wire sliced;');
    assert.equal(sliced.insertLine, lines.findIndex(line => line.includes('wire [3:0] existing;')) + 2);
  });

  await test('waveform format detection, converter mapping and child environment', async () => {
    assert.equal(waveformFormatFromPath('/tmp/a.vcd'), 'vcd');
    assert.equal(waveformFormatFromPath('/tmp/a.FST'), 'fst');
    assert.equal(waveformFormatFromPath('C:\\waves\\run.LXT'), 'lxt');
    assert.equal(waveformFormatFromPath('/tmp/a.lxt2'), 'lxt2');
    assert.equal(waveformFormatFromPath('/tmp/a.VZT'), 'vzt');
    assert.equal(waveformFormatFromPath('/tmp/a.ghw'), null);
    assert.equal(waveformFormatFromPath('waveform'), null);
    assert.equal(detectWaveformFormat('/tmp/a.fst'), 'fst');
    assert.throws(() => detectWaveformFormat('/tmp/a.ghw'), /不支持的波形文件格式/);
    assert.throws(() => detectWaveformFormat('/tmp/a.ghw'), /支持 \.vcd\/\.fst\/\.lxt\/\.lxt2\/\.vzt/);
    assert.deepEqual(WAVEFORM_FILE_FILTERS[0].extensions, ['vcd', 'fst', 'lxt', 'lxt2', 'vzt']);
    assert.equal(waveformConverterForFormat('vcd'), null);
    assert.equal(waveformConverterTool('vcd'), '');
    const fst = waveformConverterForFormat('fst');
    assert.equal(fst?.tool, 'fst2vcd');
    assert.deepEqual(fst?.args('/tmp/a.fst'), ['/tmp/a.fst']);
    const lxt = waveformConverterForFormat('lxt');
    assert.equal(lxt?.tool, 'lxt2vcd');
    assert.deepEqual(lxt?.args('/tmp/a.lxt'), ['/tmp/a.lxt']);
    const lxt2 = waveformConverterForFormat('lxt2');
    assert.equal(lxt2?.tool, 'lxt2vcd');
    assert.deepEqual(lxt2?.args('/tmp/a.lxt2'), ['/tmp/a.lxt2']);
    const vzt = waveformConverterForFormat('vzt');
    assert.equal(vzt?.tool, 'vzt2vcd');
    assert.deepEqual(vzt?.args('/tmp/a.vzt'), ['/tmp/a.vzt']);
    const env = converterEnv('/fake/tool/bin/fst2vcd', { PATH: '/usr/bin' });
    const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
    const entries = (env[pathKey] ?? '').split(path.delimiter);
    assert.ok(entries.includes('/fake/tool/bin'));
    assert.ok(entries.includes('/usr/bin'));

    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-wf-env-'));
    try {
      const fake = path.join(dir, process.platform === 'win32' ? 'fst2vcd.exe' : 'fst2vcd');
      await writeFile(fake, '');
      if (process.platform !== 'win32') await chmod(fake, 0o755);
      const previous = process.env.IVSTUDIO_FST2VCD;
      process.env.IVSTUDIO_FST2VCD = fake;
      try {
        const resolved = resolveWaveformConverters(process.cwd(), undefined);
        assert.equal(resolved.fst, fake);
        assert.equal(resolved.lxt, resolved.lxt2);
        const tc = resolveToolchain(process.cwd(), undefined);
        assert.equal(tc.waveformConverters.fst, fake);
      } finally {
        if (previous === undefined) delete process.env.IVSTUDIO_FST2VCD;
        else process.env.IVSTUDIO_FST2VCD = previous;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('waveform converter errors: missing tool, bad input and output cap', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-wf-err-'));
    const findTool = (name: string): string => {
      const exe = process.platform === 'win32' ? `${name}.exe` : name;
      const dirs = [...(process.env.PATH ?? '').split(path.delimiter), '/opt/oss-cad-suite/bin'].filter(Boolean);
      for (const candidateDir of dirs) {
        const candidate = path.join(candidateDir, exe);
        if (existsSync(candidate)) return candidate;
      }
      return '';
    };
    try {
      const missing = path.join(dir, 'no-such-fst2vcd');
      const dummyFst = path.join(dir, 'dummy.fst');
      await writeFile(dummyFst, 'not fst');
      await assert.rejects(
        () => convertWaveformToVcd(dummyFst, 'fst', missing),
        /无法运行波形转换工具 fst2vcd/,
      );
      await assert.rejects(
        () => convertWaveformToVcd(path.join(dir, 'plain.vcd'), 'vcd', 'unused'),
        /VCD 文件无需转换/,
      );
      const fst2vcd = findTool('fst2vcd');
      const vcd2fst = findTool('vcd2fst');
      if (fst2vcd) {
        await assert.rejects(
          () => convertWaveformToVcd(dummyFst, 'fst', fst2vcd, { timeoutMs: 10000 }),
          /fst2vcd 转换失败/,
        );
        if (vcd2fst) {
          const vcdPath = path.join(dir, 'in.vcd');
          const fstPath = path.join(dir, 'in.fst');
          await writeFile(vcdPath, SAMPLE_VCD);
          const enc = spawnSync(vcd2fst, [vcdPath, fstPath], { encoding: 'utf8', timeout: 30000 });
          assert.equal(enc.status, 0, `vcd2fst failed: ${enc.stderr}`);
          await assert.rejects(
            () => convertWaveformToVcd(fstPath, 'fst', fst2vcd, { maxOutputBytes: 32, timeoutMs: 10000 }),
            /转换输出超过.*上限/,
          );
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('waveform converter round-trip FST/LXT2/VZT to VCD (skipped if tools unavailable)', async () => {
    const findTool = (name: string): string => {
      const exe = process.platform === 'win32' ? `${name}.exe` : name;
      const dirs = [...(process.env.PATH ?? '').split(path.delimiter), '/opt/oss-cad-suite/bin'].filter(Boolean);
      for (const candidateDir of dirs) {
        const candidate = path.join(candidateDir, exe);
        if (existsSync(candidate)) return candidate;
      }
      return '';
    };
    const cases: { format: WaveformFormat; encoder: string }[] = [
      { format: 'fst', encoder: 'vcd2fst' },
      { format: 'lxt2', encoder: 'vcd2lxt2' },
      { format: 'vzt', encoder: 'vcd2vzt' },
    ];
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-wf-roundtrip-'));
    let tested = 0;
    try {
      const vcdPath = path.join(dir, 'sample.vcd');
      await writeFile(vcdPath, SAMPLE_VCD);
      for (const item of cases) {
        const encoder = findTool(item.encoder);
        const decoder = findTool(waveformConverterForFormat(item.format)?.tool ?? '');
        if (!encoder || !decoder) continue;
        const encoded = path.join(dir, `sample.${item.format}`);
        const result = spawnSync(encoder, [vcdPath, encoded], { encoding: 'utf8', timeout: 30000 });
        assert.equal(result.status, 0, `${item.encoder} failed: ${result.stderr}`);
        const text = await convertWaveformToVcd(encoded, item.format, decoder, { timeoutMs: 30000 });
        const parser = new VcdParser();
        parser.append(text);
        parser.finish();
        assert.equal(parser.data.headerDone, true, item.format);
        assert.ok(parser.data.varByPath.has('tb.clk'), item.format);
        assert.ok(parser.data.varByPath.has('tb.d'), item.format);
        assert.ok(parser.data.varByPath.has('tb.u.q'), item.format);
        const clk = parser.data.varByPath.get('tb.clk')!;
        assert.equal(valueAtTime(parser.data, clk, 5), '1', `${item.format} clk@5`);
        assert.equal(valueAtTime(parser.data, clk, 10), '0', `${item.format} clk@10`);
        const d = parser.data.varByPath.get('tb.d')!;
        assert.equal(valueAtTime(parser.data, d, 10), '10100011', `${item.format} d@10`);
        assert.equal(valueAtTime(parser.data, d, 20), '00000001', `${item.format} d@20`);
        tested += 1;
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
    if (!tested) console.log('  (waveform converter tools unavailable; round-trip test skipped)');
  });

  await test('project config: Verible style lint and formatter settings normalize/migrate', async () => {
    const defaults = normalizeConfig({}, 'fallback');
    assert.deepEqual(defaults.styleLint, { enabled: true, preset: 'default', rulesFile: '', args: '' });
    assert.deepEqual(defaults.formatter, { args: '' });
    assert.deepEqual(defaultConfig('x').styleLint, { enabled: true, preset: 'default', rulesFile: '', args: '' });
    assert.deepEqual(defaultConfig('x').formatter, { args: '' });

    const normalized = normalizeConfig({
      styleLint: { enabled: false, preset: 'bogus', rulesFile: ' ./.rules.verible_lint ', args: ' --rules=+signal-name-style ' },
      formatter: { args: ' --column_limit=120 ' },
    }, 'fallback');
    assert.deepEqual(normalized.styleLint, {
      enabled: false, preset: 'default', rulesFile: '.rules.verible_lint', args: '--rules=+signal-name-style',
    });
    assert.deepEqual(normalized.formatter, { args: '--column_limit=120' });

    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-verible-config-'));
    try {
      await writeFile(path.join(dir, 'rtl.v'), 'module rtl; endmodule\n');
      await writeFile(path.join(dir, 'ivstudio.json'), JSON.stringify({
        name: 'legacy', standard: '2005', top: 'rtl', lint: { mode: 'full', preset: 'strict', extra: '' },
      }));
      const legacy = await loadProject(dir);
      assert.deepEqual(legacy.config.styleLint, { enabled: true, preset: 'default', rulesFile: '', args: '' });
      assert.deepEqual(legacy.config.formatter, { args: '' });
      const saved = await saveProjectConfig(dir, {
        ...legacy.config,
        styleLint: { enabled: true, preset: 'all', rulesFile: './verible.rules', args: '--ruleset=all' },
        formatter: { args: '--indentation_spaces=4' },
      }, legacy.verilogFiles, legacy.modules);
      assert.deepEqual(saved.config.styleLint, {
        enabled: true, preset: 'all', rulesFile: 'verible.rules', args: '--ruleset=all',
      });
      assert.deepEqual(saved.config.formatter, { args: '--indentation_spaces=4' });
      const raw = JSON.parse(await readFile(path.join(dir, 'ivstudio.json'), 'utf8'));
      assert.equal(raw.styleLint.preset, 'all');
      assert.equal(raw.formatter.args, '--indentation_spaces=4');
      const reloaded = await loadProject(dir);
      assert.deepEqual(reloaded.config.styleLint, saved.config.styleLint);
      assert.deepEqual(reloaded.config.formatter, saved.config.formatter);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('toolchain: resolves Verible binaries from bundled/resources/env and PATH-style overrides', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-toolchain-'));
    const suffix = process.platform === 'win32' ? '.exe' : '';
    const keys = ['IVSTUDIO_VERIBLE_DIR', 'IVSTUDIO_VERIBLE_FORMAT', 'IVSTUDIO_VERIBLE_LINT'] as const;
    const saved: Partial<Record<typeof keys[number], string>> = {};
    for (const key of keys) {
      if (process.env[key] !== undefined) saved[key] = process.env[key];
      delete process.env[key];
    }
    const makeExecutable = async (file: string) => {
      await writeFile(file, '');
      if (process.platform !== 'win32') await chmod(file, 0o755);
    };
    try {
      const appRoot = path.join(dir, 'app');
      const vendorBin = path.join(appRoot, 'vendor/verible/bin');
      await mkdir(vendorBin, { recursive: true });
      await makeExecutable(path.join(vendorBin, `verible-verilog-format${suffix}`));
      await makeExecutable(path.join(vendorBin, `verible-verilog-lint${suffix}`));
      const dev = resolveToolchain(appRoot, undefined);
      assert.equal(dev.veribleFormat, path.join(vendorBin, `verible-verilog-format${suffix}`));
      assert.equal(dev.veribleLint, path.join(vendorBin, `verible-verilog-lint${suffix}`));

      const resources = path.join(dir, 'resources');
      const resourceBin = path.join(resources, 'toolchain/verible/bin');
      await mkdir(resourceBin, { recursive: true });
      await makeExecutable(path.join(resourceBin, `verible-verilog-format${suffix}`));
      await makeExecutable(path.join(resourceBin, `verible-verilog-lint${suffix}`));
      const packaged = resolveToolchain(path.join(dir, 'empty-app'), resources);
      assert.equal(packaged.veribleFormat, path.join(resourceBin, `verible-verilog-format${suffix}`));
      assert.equal(packaged.veribleLint, path.join(resourceBin, `verible-verilog-lint${suffix}`));

      const envDir = path.join(dir, 'env-verible');
      const envBin = path.join(envDir, 'bin');
      await mkdir(envBin, { recursive: true });
      await makeExecutable(path.join(envBin, `verible-verilog-format${suffix}`));
      await makeExecutable(path.join(envBin, `verible-verilog-lint${suffix}`));
      process.env.IVSTUDIO_VERIBLE_DIR = envDir;
      const envResolved = resolveToolchain(path.join(dir, 'empty-app'), resources);
      assert.equal(envResolved.veribleFormat, path.join(envBin, `verible-verilog-format${suffix}`));
      assert.equal(envResolved.veribleLint, path.join(envBin, `verible-verilog-lint${suffix}`));

      const customFormat = path.join(dir, `custom-format${suffix}`);
      await makeExecutable(customFormat);
      process.env.IVSTUDIO_VERIBLE_FORMAT = customFormat;
      const explicit = resolveToolchain(path.join(dir, 'empty-app'), resources);
      assert.equal(explicit.veribleFormat, customFormat);
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key]!;
      }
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
