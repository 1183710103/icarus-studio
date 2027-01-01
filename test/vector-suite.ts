/*
 * Standard vector parsing, port binding, testbench generation/comparison and
 * end-to-end Icarus vector regression tests.
 */
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  bitsToHex, compareVectorOutput, formatBitsDisplay, generateVectorTestbench,
  parseVectorBits, parseVectorFile, resolveVectorPlan,
} from '../src/app/vectors';
import { runVectorTest } from '../src/app/vectors-run';
import { loadProject } from '../src/app/project';
import type { PortInfo, ProjectData } from '../src/app/protocol';

const root = process.cwd();
const exe = process.platform === 'win32' ? '.exe' : '';
const iverilog = path.join(root, 'vendor/iverilog/out/bin/iverilog' + exe);
const vvp = path.join(root, 'vendor/iverilog/out/bin/vvp' + exe);
if (!existsSync(iverilog) || !existsSync(vvp)) {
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

const DESIGN_V = `module xor_cipher (
    input  wire [7:0] key,
    input  wire [7:0] plaintext,
    output wire [7:0] ciphertext
);
    assign ciphertext = key ^ plaintext;
endmodule

module reg_cipher (
    input  wire       clk,
    input  wire       rst_n,
    input  wire [7:0] key,
    input  wire [7:0] plaintext,
    output reg  [7:0] ciphertext
);
    always @(posedge clk or negedge rst_n)
        if (!rst_n) ciphertext <= 8'h00;
        else ciphertext <= key ^ plaintext;
endmodule
`;

const XOR_PORTS: PortInfo[] = [
  { name: 'key', direction: 'input', width: 8, msb: 7, lsb: 0 },
  { name: 'plaintext', direction: 'input', width: 8, msb: 7, lsb: 0 },
  { name: 'ciphertext', direction: 'output', width: 8, msb: 7, lsb: 0 },
];

const REG_PORTS: PortInfo[] = [
  { name: 'clk', direction: 'input', width: 1, msb: 0, lsb: 0 },
  { name: 'rst_n', direction: 'input', width: 1, msb: 0, lsb: 0 },
  { name: 'key', direction: 'input', width: 8, msb: 7, lsb: 0 },
  { name: 'plaintext', direction: 'input', width: 8, msb: 7, lsb: 0 },
  { name: 'ciphertext', direction: 'output', width: 8, msb: 7, lsb: 0 },
];

async function makeProject(files: Record<string, string>): Promise<{ dir: string; project: ProjectData }> {
  const dir = await mkdtemp(path.join(tmpdir(), 'ivstudio-vector-'));
  for (const [rel, text] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await mkdir(path.dirname(abs), { recursive: true });
    await writeFile(abs, text);
  }
  const project = await loadProject(dir);
  return { dir, project };
}

async function main(): Promise<void> {
  await test('parse CSV/TSV, RSP and JSON vector files', () => {
    const csv = parseVectorFile([
      '# comment',
      'name,key,plaintext,ciphertext',
      'v0,00,00,00',
      'v1,ff,0f,f0',
      '',
    ].join('\n'), 'vectors/xor.csv');
    assert.equal(csv.format, 'csv');
    assert.deepEqual(csv.fields, ['name', 'key', 'plaintext', 'ciphertext'].slice(1));
    assert.equal(csv.vectors.length, 2);
    assert.deepEqual(csv.vectors[1], { name: 'v1', fields: { key: 'ff', plaintext: '0f', ciphertext: 'f0' } });

    const tsv = parseVectorFile('key\tplaintext\tciphertext\n01\t02\t03\n', 'vectors/xor.tsv');
    assert.deepEqual(tsv.vectors[0].fields, { key: '01', plaintext: '02', ciphertext: '03' });

    const rsp = parseVectorFile([
      '[ENCRYPT]',
      '',
      'COUNT = 0',
      'KEY = 00',
      'PT = 00',
      'CT = 00',
      '',
      'COUNT = 1',
      'KEY = ff',
      'PT = 0f',
      'CT = f0',
      '',
    ].join('\n'), 'vectors/aes.rsp');
    assert.equal(rsp.format, 'rsp');
    assert.equal(rsp.vectors.length, 2);
    assert.equal(rsp.vectors[0].section, 'ENCRYPT');
    assert.equal(rsp.vectors[0].name, 'ENCRYPT/0');
    assert.equal(rsp.vectors[1].fields.KEY, 'ff');
    assert.equal(rsp.vectors[1].fields.PT, '0f');

    const json = parseVectorFile(JSON.stringify({
      name: 'aes',
      ports: { plaintext: 'PT', ciphertext: 'CT' },
      consts: { start: '1' },
      vectors: [
        { name: 'v0', KEY: '00', PT: '00', CT: '00' },
        { name: 'v1', in: { KEY: 'ff', PT: '0f' }, out: { CT: 'f0' }, mask: { CT: 'ff' } },
      ],
    }), 'vectors/aes.json');
    assert.equal(json.format, 'json');
    assert.equal(json.vectors.length, 2);
    assert.equal(json.vectors[1].fields.CT, 'f0');
    assert.deepEqual(json.vectors[1].masks, { CT: 'ff' });
    assert.equal(json.portsMap?.plaintext, 'PT');
    assert.equal(json.consts?.start, '1');
  });

  await test('bit parsing, aliases, masks, constants and comparison', () => {
    assert.equal(parseVectorBits('0f', 8, 'hex'), '00001111');
    assert.equal(parseVectorBits('0x0f', 8, 'hex'), '00001111');
    assert.equal(parseVectorBits('0b101', 8, 'hex'), '00000101');
    assert.equal(parseVectorBits('1x', 4, 'bin'), '001x');
    assert.throws(() => parseVectorBits('10000', 4, 'bin'), /超出位宽|非法/);
    assert.throws(() => parseVectorBits('g1', 8, 'hex'), /非法字符/);
    assert.equal(bitsToHex('00001111'), '0F');
    assert.equal(formatBitsDisplay('0000111100001010'), '0F 0A');

    const parsed = parseVectorFile('key,plaintext,ciphertext\nff,0f,f0\n', 'x.csv');
    const planRes = resolveVectorPlan(parsed, XOR_PORTS, { top: 'xor_cipher' });
    assert.deepEqual(planRes.errors, []);
    assert.ok(planRes.plan);
    assert.equal(planRes.plan!.inputs.length, 2);
    assert.equal(planRes.plan!.outputs.length, 1);
    assert.equal(planRes.plan!.clockPort, undefined);
    assert.deepEqual(planRes.plan!.vectors[0].expected, { ciphertext: '11110000' });
    assert.equal(planRes.plan!.vectors[0].expected.ciphertext, '11110000');

    const bad = parseVectorFile('key\n01\n', 'x.csv');
    const badRes = resolveVectorPlan(bad, XOR_PORTS, { top: 'xor_cipher' });
    assert.ok(badRes.errors.some(e => e.includes('plaintext')), badRes.errors.join('\n'));
    assert.ok(badRes.errors.some(e => e.includes('输出端口')), badRes.errors.join('\n'));

    // NIST-style rsp -> design port names via aliases; clock/reset auto; mask from `_mask` column.
    const regParsed = parseVectorFile([
      'COUNT = 0', 'KEY = 00', 'PT = 00', 'CT = 00',
      '', 'COUNT = 1', 'KEY = ff', 'PT = 0f', 'CT = f0',
    ].join('\n'), 'reg.rsp');
    const regPlan = resolveVectorPlan(regParsed, REG_PORTS, {
      top: 'reg_cipher', clockPort: 'auto', resetPort: 'auto', resetPolarity: 'auto',
      clockPeriod: 10, resetCycles: 2, latencyCycles: 1,
    });
    assert.deepEqual(regPlan.errors, []);
    assert.ok(regPlan.plan);
    assert.equal(regPlan.plan!.clockPort?.name, 'clk');
    assert.equal(regPlan.plan!.resetPort?.name, 'rst_n');
    assert.equal(regPlan.plan!.resetActiveLow, true);
    const gen = generateVectorTestbench(regPlan.plan!, 'iv_vec_tb_test');
    assert.match(gen.source, /module iv_vec_tb_test;/);
    assert.match(gen.source, /\$readmemb\("ivvec_key\.mem", vecin_key\);/);
    assert.match(gen.source, /repeat \(1\) begin/);
    assert.match(gen.source, /\$display\("@@IVVEC %0d %b", vec_i, ciphertext\);/);
    assert.equal(gen.memoryFiles.length, 2);
    assert.equal(gen.memoryFiles.find(m => m.name === 'ivvec_key.mem')?.text, '00000000\n11111111\n');

    const maskParsed = parseVectorFile([
      'name,key,plaintext,ciphertext,ciphertext_mask',
      'v0,ff,f0,00,f0',
    ].join('\n'), 'mask.csv');
    const maskPlan = resolveVectorPlan(maskParsed, XOR_PORTS, { top: 'xor_cipher' });
    assert.ok(maskPlan.plan);
    assert.equal(maskPlan.plan!.vectors[0].masks.ciphertext, '11110000');
    const compare = compareVectorOutput('ciphertext', '00000000', '00001111', '11110000');
    assert.equal(compare.ok, true, JSON.stringify(compare));
    const fail = compareVectorOutput('ciphertext', '00000000', '00001111');
    assert.equal(fail.ok, false);
    assert.equal(fail.diff, '00001111');
    assert.equal(fail.mask, '11111111');

    // JSON nested masks + constant input.
    const jsonParsed = parseVectorFile(JSON.stringify({
      ports: { plaintext: 'PT', ciphertext: 'CT' },
      consts: { start: '1' },
      vectors: [{ name: 'v', KEY: 'ff', PT: 'f0', CT: '00', mask: { ciphertext: 'f0' } }],
    }), 'm.json');
    const jsonPlan = resolveVectorPlan(jsonParsed, [
      ...XOR_PORTS,
      { name: 'start', direction: 'input', width: 1, msb: 0, lsb: 0 },
    ], { top: 'xor_cipher' });
    assert.deepEqual(jsonPlan.errors, []);
    assert.ok(jsonPlan.plan);
    assert.deepEqual(jsonPlan.plan!.constants.map(c => [c.port.name, c.bits]), [['start', '1']]);
    assert.match(generateVectorTestbench(jsonPlan.plan!, 'tb_json').source, /start = 1'b1;/);
  });

  await test('runVectorTest: combinational vector pass, mismatch diff and mask', async () => {
    const { dir, project } = await makeProject({
      'rtl/cipher.v': DESIGN_V,
      'vectors/xor.csv': 'name,key,plaintext,ciphertext\nv0,00,00,00\nv1,ff,0f,f0\nv2,aa,55,ff\n',
      'vectors/wrong.csv': 'name,key,plaintext,ciphertext\nbad,ff,0f,ff\n',
      'vectors/masked.csv': 'name,key,plaintext,ciphertext,ciphertext_mask\nm0,ff,f0,00,f0\n',
    });
    try {
      const ok = await runVectorTest(project, { iverilog, vvp, patched: true }, {
        top: 'xor_cipher', file: 'vectors/xor.csv', buffers: [],
      });
      assert.equal(ok.ok, true, ok.error + '\n' + (ok.log ?? ''));
      assert.equal(ok.total, 3);
      assert.equal(ok.passed, 3);
      assert.equal(ok.failed, 0);
      assert.deepEqual(ok.checkedPorts, ['ciphertext']);
      assert.ok(ok.vectors?.every(v => v.status === 'pass'));

      const wrong = await runVectorTest(project, { iverilog, vvp, patched: true }, {
        top: 'xor_cipher', file: 'vectors/wrong.csv', buffers: [],
      });
      assert.equal(wrong.ok, true, wrong.error);
      assert.equal(wrong.failed, 1);
      const row = wrong.vectors![0];
      assert.equal(row.status, 'fail');
      assert.equal(row.outputs[0].actual, '11110000');
      assert.equal(row.outputs[0].expected, '11111111');
      assert.equal(row.outputs[0].diff, '00001111');

      const masked = await runVectorTest(project, { iverilog, vvp, patched: true }, {
        top: 'xor_cipher', file: 'vectors/masked.csv', buffers: [],
      });
      assert.equal(masked.ok, true, masked.error);
      assert.equal(masked.passed, 1);
      assert.equal(masked.failed, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  await test('runVectorTest: clocked RSP vectors with auto clock/reset', async () => {
    const { dir, project } = await makeProject({
      'rtl/cipher.v': DESIGN_V,
      'vectors/reg.rsp': [
        '[ENCRYPT]',
        '',
        'COUNT = 0', 'KEY = 00', 'PT = 00', 'CT = 00',
        '',
        'COUNT = 1', 'KEY = ff', 'PT = 0f', 'CT = f0',
        '',
      ].join('\n'),
    });
    try {
      const res = await runVectorTest(project, { iverilog, vvp, patched: true }, {
        top: 'reg_cipher', file: 'vectors/reg.rsp', radix: 'hex', buffers: [],
        clockPort: 'auto', resetPort: 'auto', resetPolarity: 'auto',
        clockPeriod: 10, resetCycles: 2, latencyCycles: 1,
      });
      assert.equal(res.ok, true, res.error + '\n' + (res.log ?? ''));
      assert.equal(res.total, 2);
      assert.equal(res.passed, 2, JSON.stringify(res.vectors, null, 2));
      assert.equal(res.vectors![0].name, 'ENCRYPT/0');
      assert.equal(res.vectors![1].outputs[0].actual, '11110000');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  console.log(`\n${passed} passed, ${failures.length} failed`);
  if (failures.length) process.exit(1);
}

await main();
