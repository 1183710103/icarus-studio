/*
 * Pure performance benchmark script (no browser/Electron required).
 * Bundles selected pure TypeScript modules with esbuild, runs deterministic
 * synthetic workloads and prints a readable Chinese/English table.
 *
 * Usage: npm run bench
 */
import { build } from 'esbuild';
import { mkdir, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';

const outDir = '.test-output';
const outFile = `${outDir}/bench-bundle.mjs`;
const entry = `
export { VcdParser } from './src/app/vcd';
export { parseVcdText, compareWaveforms } from './src/app/waveform-compare';
export { searchFiles } from './src/app/search';
export { buildProjectIndex } from './src/app/verilog-index';
`;
await mkdir(outDir, { recursive: true });
await build({
  stdin: { contents: entry, resolveDir: process.cwd(), loader: 'ts' },
  outfile: outFile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
});

const { VcdParser, parseVcdText, compareWaveforms, searchFiles, buildProjectIndex } =
  await import(pathToFileURL(resolve(outFile)).href + `?t=${Date.now()}`);

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function makeVcdText({ signals, ticks, seed, mismatchEvery = 0 }) {
  const rng = makeRng(seed);
  const lines = [
    '$date', '\tbench', '$end',
    '$version', '\tbench', '$end',
    '$timescale 1ns $end',
    '$scope module tb $end',
  ];
  const defs = [];
  for (let i = 0; i < signals; i += 1) {
    const id = `s${i}`;
    if (i % 4 === 0) {
      defs.push({ id, width: 1, kind: 'scalar' });
      lines.push(`$var wire 1 ${id} sig${i} $end`);
    } else if (i % 16 === 1) {
      defs.push({ id, width: 64, kind: 'real' });
      lines.push(`$var real 64 ${id} real${i} $end`);
    } else {
      defs.push({ id, width: 8, kind: 'bus' });
      lines.push(`$var reg 8 ${id} bus${i} [7:0] $end`);
    }
  }
  lines.push('$upscope $end', '$enddefinitions $end');
  for (let tick = 0; tick < ticks; tick += 1) {
    lines.push(`#${tick * 10}`);
    for (let i = 0; i < defs.length; i += 1) {
      const def = defs[i];
      const r = rng();
      const mutate = mismatchEvery > 0 && tick > 0 && tick % mismatchEvery === 0 && i === (tick / mismatchEvery) % defs.length;
      if (def.kind === 'scalar') {
        let value = r & 1 ? '1' : '0';
        if (mutate) value = value === '1' ? '0' : '1';
        lines.push(`${value}${def.id}`);
      } else if (def.kind === 'real') {
        let value = ((r >>> 8) % 1000) / 100;
        if (mutate) value += 0.5;
        lines.push(`r${value.toFixed(2)} ${def.id}`);
      } else {
        let value = r & 0xff;
        if (mutate) value ^= 0x5a;
        lines.push(`b${value.toString(2).padStart(8, '0')} ${def.id}`);
      }
    }
  }
  return lines.join('\n') + '\n';
}

function makeVerilogFiles(count, linesPerFile) {
  const files = [];
  for (let f = 0; f < count; f += 1) {
    const lines = [];
    lines.push(`module block_${f}(input wire clk, input wire [7:0] din, output reg [7:0] dout);`);
    for (let i = 0; i < linesPerFile; i += 1) {
      if (i % 20 === 0) {
        lines.push(`  reg [7:0] counter_${f}_${i};`);
        lines.push(`  wire flag_${f}_${i} = counter_${f}_${i} == 8'h${(i & 0xff).toString(16).padStart(2, '0')};`);
      } else {
        lines.push(`  assign wire_${f}_${i} = din[${i % 8}] ^ flag_${f % Math.max(1, Math.floor(i / 20))};`);
      }
    }
    lines.push('  always @(posedge clk) dout <= din;');
    lines.push('endmodule');
    files.push({ path: `rtl/block_${f}.v`, text: lines.join('\n') + '\n' });
  }
  return files;
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

function timeIt(fn) {
  const start = performance.now();
  const value = fn();
  return { value, ms: performance.now() - start };
}

const rows = [];
const totalStart = performance.now();

// 1. Streaming VCD parser throughput.
{
  const signals = 48;
  const ticks = 8000;
  const vcd = makeVcdText({ signals, ticks, seed: 42 });
  const bytes = Buffer.byteLength(vcd);
  const chunkSize = 64 * 1024;
  const run = timeIt(() => {
    const parser = new VcdParser();
    for (let i = 0; i < vcd.length; i += chunkSize) parser.append(vcd.slice(i, i + chunkSize));
    parser.finish();
    return parser.data;
  });
  const data = run.value;
  const changes = [...data.changes.values()].reduce((sum, list) => sum + list.length, 0);
  if (!data.headerDone || changes < signals * ticks * 0.9) throw new Error('VCD parser benchmark sanity check failed');
  rows.push({
    benchmark: 'VCD 流式解析 / VCD parse',
    scale: `${formatBytes(bytes)} · ${signals} 信号 × ${ticks} 步 · ${changes} 变化`,
    time: `${run.ms.toFixed(1)} ms`,
    metric: `${((bytes / (1024 * 1024)) / (run.ms / 1000)).toFixed(1)} MB/s`,
  });
}

// 2. Reference VCD compare on large synthetic waveforms.
{
  const signals = 32;
  const ticks = 3000;
  const currentText = makeVcdText({ signals, ticks, seed: 7 });
  const referenceText = makeVcdText({ signals, ticks, seed: 7, mismatchEvery: 37 });
  const current = parseVcdText(currentText);
  const reference = parseVcdText(referenceText);
  const run = timeIt(() => compareWaveforms(current, reference, current.vars, 'bench-ref.vcd'));
  const result = run.value;
  if (!result.signals.length || result.totalMismatchEpisodes <= 0) {
    throw new Error('VCD compare benchmark sanity check failed');
  }
  rows.push({
    benchmark: '参考 VCD 对比 / VCD compare',
    scale: `${signals} 信号 × ${ticks} 步 · ${formatBytes(Buffer.byteLength(currentText) + Buffer.byteLength(referenceText))}`,
    time: `${run.ms.toFixed(1)} ms`,
    metric: `${result.differentSignals} 差异信号 / ${result.totalMismatchEpisodes} 区间`,
  });
}

// 3. Project search.
{
  const files = makeVerilogFiles(40, 1000);
  const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0);
  const run = timeIt(() => searchFiles(files, 'counter'));
  const result = run.value;
  if (result.filesSearched !== files.length || result.totalMatches <= 0) {
    throw new Error('project search benchmark sanity check failed');
  }
  rows.push({
    benchmark: '项目搜索 / Project search',
    scale: `${files.length} 文件 · ${formatBytes(bytes)}`,
    time: `${run.ms.toFixed(1)} ms`,
    metric: `${result.totalMatches} 匹配 / ${((bytes / (1024 * 1024)) / (run.ms / 1000)).toFixed(1)} MB/s`,
  });
}

// 4. Project index build.
{
  const files = makeVerilogFiles(24, 400);
  const bytes = files.reduce((sum, file) => sum + Buffer.byteLength(file.text), 0);
  const run = timeIt(() => buildProjectIndex(files));
  const index = run.value;
  if (index.modules.size !== files.length) throw new Error('project index benchmark sanity check failed');
  rows.push({
    benchmark: '项目索引 / Project index',
    scale: `${files.length} 文件 · ${formatBytes(bytes)}`,
    time: `${run.ms.toFixed(1)} ms`,
    metric: `${index.modules.size} 模块 / ${index.symbols?.size ?? 0} 符号`,
  });
}

const totalMs = performance.now() - totalStart;

const headers = ['benchmark', 'scale', 'time', 'metric'];
const dataRows = rows.map(row => [row.benchmark, row.scale, row.time, row.metric]);
const widths = headers.map((header, index) =>
  Math.max(header.length, ...dataRows.map(row => row[index].length)));
const separator = widths.map(width => '-'.repeat(width)).join('-+-');
console.log('');
console.log(headers.map((header, index) => header.padEnd(widths[index])).join(' | '));
console.log(separator);
for (const row of dataRows) {
  console.log(row.map((cell, index) => cell.padEnd(widths[index])).join(' | '));
}
console.log('');
console.log(`总计 / Total: ${totalMs.toFixed(1)} ms（纯 Node 基准，非严格性能阈值 / informational only）`);

await rm(outFile, { force: true });
