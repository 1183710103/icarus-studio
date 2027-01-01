/*
 * Main-process vector regression runner: parses vector files, extracts DUT
 * ports, generates a Verilog-2005 harness, runs Icarus once for all vectors
 * and compares actual outputs against the expected values.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  Diagnostic, PortInfo, ProjectData, VectorOutputResult,
  VectorResultRow, VectorRunRequest, VectorRunResult,
} from './protocol';
import { compileFileList, safeResolve } from './project';
import { compileInOverlay, createOverlay } from './iverilog';
import { extractTopPorts } from './ports';
import {
  compareVectorOutput, generateVectorTestbench, parseVectorFile, resolveVectorPlan,
  type PreparedVectorPlan,
} from './vectors';

export interface VectorToolchain {
  iverilog: string;
  vvp: string;
  patched: boolean;
}

async function readVectorSource(projectRoot: string, fileInput: string): Promise<string> {
  const trimmed = (fileInput ?? '').trim();
  if (!trimmed) throw new Error('请先选择向量文件');
  const target = path.isAbsolute(trimmed) ? trimmed : safeResolve(projectRoot, trimmed);
  const st = await fs.stat(target).catch(() => null);
  if (!st || !st.isFile()) throw new Error(`向量文件不存在：${trimmed}`);
  return fs.readFile(target, 'utf8');
}

function uniqueVectorTbName(top: string, existingModules: string[]): string {
  const base = `__ivstudio_vec_tb_${top}`;
  if (!existingModules.includes(base)) return base;
  for (let i = 2; i < 10000; i += 1) {
    const candidate = `${base}_${i}`;
    if (!existingModules.includes(candidate)) return candidate;
  }
  return `${base}_x`;
}

interface VvpRun {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

function runVectorVvp(vvpPath: string, vvpFile: string, cwd: string, timeoutMs = 300_000): Promise<VvpRun> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(vvpPath, [vvpFile], { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill(); } catch { /* ignore */ }
    }, timeoutMs);
    child.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString('utf8');
      if (stdout.length > 8_000_000) stdout = stdout.slice(-6_000_000);
    });
    child.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString('utf8');
      if (stderr.length > 2_000_000) stderr = stderr.slice(-1_500_000);
    });
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr, timedOut });
    });
  });
}

export async function runVectorTest(
  project: ProjectData,
  toolchain: VectorToolchain,
  req: VectorRunRequest,
): Promise<VectorRunResult> {
  const started = Date.now();
  const top = (req.top ?? '').trim();
  const file = (req.file ?? '').trim();
  if (!toolchain.iverilog || !toolchain.vvp) {
    return { ok: false, error: '未找到 Icarus Verilog，无法运行向量比对' };
  }
  if (!toolchain.patched) {
    return { ok: false, error: '需要带调试补丁的 Icarus/vvp（用于读取模块端口），请先构建随附工具链' };
  }
  if (!top) return { ok: false, error: '请先选择顶层模块' };
  if (!file) return { ok: false, error: '请先选择向量文件' };

  let text: string;
  try {
    text = await readVectorSource(project.root, file);
  } catch (error) {
    return { ok: false, error: `读取向量文件失败：${(error as Error).message}` };
  }
  let parsed;
  try {
    parsed = parseVectorFile(text, file);
  } catch (error) {
    return { ok: false, error: `解析向量文件失败：${(error as Error).message}` };
  }
  let ports: PortInfo[];
  try {
    ports = await extractTopPorts({
      iverilogPath: toolchain.iverilog,
      vvpPath: toolchain.vvp,
      projectRoot: project.root,
      config: project.config,
      verilogFiles: project.verilogFiles,
      top,
      buffers: req.buffers ?? [],
    });
  } catch (error) {
    return { ok: false, error: `读取端口失败：${(error as Error).message}` };
  }

  const prepared = resolveVectorPlan(parsed, ports, {
    top,
    radix: req.radix,
    mappingText: req.mapping,
    clockPort: req.clockPort,
    resetPort: req.resetPort,
    resetPolarity: req.resetPolarity,
    clockPeriod: req.clockPeriod,
    resetCycles: req.resetCycles,
    latencyCycles: req.latencyCycles,
    settleNs: req.settleNs,
  });
  if (!prepared.plan) {
    const detail = prepared.errors.join('\n');
    return { ok: false, error: `向量配置错误：\n${detail}`, log: detail };
  }
  const plan: PreparedVectorPlan = prepared.plan;
  const tbName = uniqueVectorTbName(top, project.modules);
  const tb = generateVectorTestbench(plan, tbName);

  let overlay;
  try {
    overlay = await createOverlay(project.root, req.buffers ?? []);
  } catch (error) {
    return { ok: false, error: `无法创建向量仿真快照：${(error as Error).message}` };
  }
  try {
    for (const memory of tb.memoryFiles) {
      await fs.writeFile(path.join(overlay.root, memory.name), memory.text, 'utf8');
    }
    await fs.writeFile(path.join(overlay.root, '.ivstudio_vectors.v'), tb.source, 'utf8');
    const files = [...compileFileList(project.config, project.verilogFiles), '.ivstudio_vectors.v'];
    const outputPath = path.join(overlay.workDir, 'vectors.vvp');
    const compiled = await compileInOverlay({
      iverilogPath: toolchain.iverilog,
      projectRoot: project.root,
      overlay,
      config: project.config,
      files,
      top: tbName,
      outputPath,
    });
    if (!compiled.ok) {
      return {
        ok: false,
        error: '向量 testbench 编译失败',
        diagnostics: compiled.diagnostics as Diagnostic[],
        log: compiled.log,
      };
    }
    let run: VvpRun;
    try {
      run = await runVectorVvp(toolchain.vvp, outputPath, overlay.root);
    } catch (error) {
      return { ok: false, error: `无法启动向量仿真：${(error as Error).message}`, log: compiled.log };
    }
    if (run.timedOut) {
      return { ok: false, error: '向量仿真超时（300 秒）', log: `${run.stdout}\n${run.stderr}`.slice(-12000) };
    }
    if (run.code !== 0) {
      return {
        ok: false,
        error: `向量仿真异常结束（退出码 ${run.code}）`,
        log: `${run.stdout}\n${run.stderr}`.slice(-12000),
      };
    }

    const actualByIndex = new Map<number, string[]>();
    for (const rawLine of run.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      const match = /^@@IVVEC\s+(\d+)(?:\s+(.*))?$/.exec(line);
      if (!match) continue;
      const index = Number.parseInt(match[1], 10);
      const tokens = (match[2] ?? '').trim().split(/\s+/).filter(Boolean);
      actualByIndex.set(index, tokens);
    }

    const rows: VectorResultRow[] = [];
    let passed = 0;
    let failed = 0;
    for (const meta of plan.vectors) {
      const actualTokens = actualByIndex.get(meta.index);
      if (!actualTokens) {
        rows.push({
          index: meta.index,
          name: meta.name,
          status: 'error',
          inputs: meta.inputs,
          outputs: [],
          error: '仿真未输出该向量的结果',
        });
        failed += 1;
        continue;
      }
      if (actualTokens.length !== plan.outputs.length) {
        rows.push({
          index: meta.index,
          name: meta.name,
          status: 'error',
          inputs: meta.inputs,
          outputs: [],
          error: `输出数量不匹配：期望 ${plan.outputs.length} 个输出，实际得到 ${actualTokens.length} 个值`,
        });
        failed += 1;
        continue;
      }
      const outputs: VectorOutputResult[] = plan.outputs.map((binding, outputIndex) => {
        const expected = meta.expected[binding.port.name] ?? '';
        const mask = meta.masks[binding.port.name];
        return compareVectorOutput(binding.port.name, expected, actualTokens[outputIndex], mask);
      });
      const ok = outputs.every(output => output.ok);
      if (ok) passed += 1;
      else failed += 1;
      rows.push({
        index: meta.index,
        name: meta.name,
        status: ok ? 'pass' : 'fail',
        inputs: meta.inputs,
        outputs,
      });
    }
    const warnings = [...plan.warnings, ...prepared.errors];
    return {
      ok: true,
      top,
      file,
      total: rows.length,
      passed,
      failed,
      checkedPorts: plan.outputs.map(output => output.port.name),
      unmappedOutputs: plan.unmappedOutputs,
      warnings,
      vectors: rows,
      durationMs: Date.now() - started,
      log: run.stderr.trim() || undefined,
    };
  } finally {
    await overlay.cleanup();
  }
}

