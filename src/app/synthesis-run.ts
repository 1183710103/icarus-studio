/*
 * Main-process Yosys synthesis runner: writes the script into the overlay
 * snapshot, runs yosys, parses diagnostics, reads design.json and stats.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { ProjectData, SynthRequest, SynthResult } from './protocol';
import { createOverlay } from './iverilog';
import {
  buildSynthesisScript, computeNetlistStats, parseYosysDiagnostics,
  pickSynthesisTop, synthesisInputFiles, validateSynthesisScript,
} from './synthesis';

interface YosysRun {
  code: number | null;
  log: string;
}

function runYosys(yosysPath: string, args: string[], cwd: string, timeoutMs = 300_000): Promise<YosysRun> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(yosysPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    const receive = (data: Buffer) => {
      log += data.toString('utf8');
      // Keep logs bounded for very large designs.
      if (log.length > 4_000_000) log = log.slice(-3_000_000);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error('Yosys 综合超时（300 秒）'));
    }, timeoutMs);
    child.stdout.on('data', receive);
    child.stderr.on('data', receive);
    child.once('error', error => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', code => {
      clearTimeout(timer);
      resolveRun({ code, log });
    });
  });
}

export async function runSynthesis(project: ProjectData, yosysPath: string, req: SynthRequest): Promise<SynthResult> {
  if (!yosysPath) {
    return { ok: false, error: '未找到 Yosys，请在 PATH 中安装 yosys 或通过 IVSTUDIO_YOSYS 指定路径', log: '', diagnostics: [] };
  }
  const config = project.config;
  const top = (req.top || config.synthesis.top || pickSynthesisTop(project.modules, config.top) || '').trim();
  if (!top) {
    return { ok: false, error: '请先在综合设置中指定顶层模块', log: '', diagnostics: [] };
  }
  const files = synthesisInputFiles(config.files, project.verilogFiles);
  if (!files.length) {
    return { ok: false, error: '项目中没有可综合的 .v 文件', log: '', diagnostics: [] };
  }

  let overlay;
  try {
    overlay = await createOverlay(project.root, req.buffers ?? []);
  } catch (error) {
    return { ok: false, error: `无法创建综合快照：${(error as Error).message}`, log: '', diagnostics: [] };
  }

  try {
    let script: string;
    if (req.script && req.script.trim()) {
      script = req.script.endsWith('\n') ? req.script : req.script + '\n';
    } else {
      try {
        script = buildSynthesisScript({
          template: req.template || config.synthesis.template,
          top, files, includes: config.includes, defines: config.defines,
        });
      } catch (error) {
        return { ok: false, error: (error as Error).message, log: '', diagnostics: [], top };
      }
    }
    const problem = validateSynthesisScript(script);
    if (problem) return { ok: false, error: problem, log: script, diagnostics: [], top };

    await fs.writeFile(path.join(overlay.root, 'synth.ys'), script, 'utf8');
    let result: YosysRun;
    try {
      result = await runYosys(yosysPath, ['-s', 'synth.ys'], overlay.root);
    } catch (error) {
      return { ok: false, error: `无法运行 Yosys：${(error as Error).message}`, log: '', diagnostics: [], top };
    }
    const diagnostics = parseYosysDiagnostics(result.log, overlay.root);
    if (result.code !== 0) {
      return {
        ok: false, log: result.log, diagnostics, top,
        error: `Yosys 综合失败（退出码 ${result.code}）`,
      };
    }
    let netlistJson: string;
    try {
      netlistJson = await fs.readFile(path.join(overlay.root, 'design.json'), 'utf8');
    } catch {
      return {
        ok: false, log: result.log, diagnostics, top,
        error: '综合脚本没有生成 design.json（需要 write_json design.json）',
      };
    }
    let sourceJson: string | undefined;
    try {
      sourceJson = await fs.readFile(path.join(overlay.root, '.ivstudio_source.json'), 'utf8');
    } catch { /* optional: only templates that retain memories emit this file */ }
    let stats;
    let log = result.log;
    try {
      stats = computeNetlistStats(netlistJson, top);
    } catch (error) {
      log += `\n[提示] 无法计算资源统计：${(error as Error).message}\n`;
    }
    return { ok: true, log, diagnostics, netlistJson, top, stats, ...(sourceJson ? { sourceJson } : {}) };
  } finally {
    await overlay.cleanup();
  }
}
