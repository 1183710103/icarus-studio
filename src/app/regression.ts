/*
 * Batch stimulus regression runner: executes every stimulus/*.ivstim file
 * through port extraction, generated TB compilation/simulation and output
 * expectation checks. Used by the main process IPC handler.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { extractTopPorts } from './ports';
import { SimSession } from './sim-session';
import {
  coerceStimulus, generateTestbench, uniqueTbModuleName, validateStimulus,
} from './stimulus';
import type { ProjectData, RegressionItem, RegressionResult, SimEvent } from './protocol';

function itemErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function parseStimExpLines(output: string): Map<string, 'PASS' | 'FAIL'> {
  const result = new Map<string, 'PASS' | 'FAIL'>();
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    const match = /^@@STIMEXP (PASS|FAIL) (\S+)(?:\s+.*)?$/.exec(line);
    if (match) result.set(match[2], match[1] as 'PASS' | 'FAIL');
  }
  return result;
}

export async function runStimulusRegression(
  project: ProjectData,
  iverilogPath: string,
  vvpPath: string,
): Promise<RegressionResult> {
  const stimulusDir = path.join(project.root, 'stimulus');
  let names: string[];
  try {
    names = (await fs.readdir(stimulusDir)).filter(name => name.toLowerCase().endsWith('.ivstim')).sort();
  } catch {
    return { ok: false, items: [], passed: 0, failed: 0, error: '项目中没有 stimulus 目录或 .ivstim 激励文件' };
  }
  if (!names.length) {
    return { ok: false, items: [], passed: 0, failed: 0, error: 'stimulus 目录中没有 .ivstim 激励文件' };
  }

  const items: RegressionItem[] = [];
  for (const name of names) {
    const file = `stimulus/${name}`;
    let top = path.basename(name, path.extname(name));
    let raw: unknown = null;
    try {
      raw = JSON.parse(await fs.readFile(path.join(stimulusDir, name), 'utf8'));
      if (raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).top === 'string'
          && String((raw as Record<string, unknown>).top).trim()) {
        top = String((raw as Record<string, unknown>).top).trim();
      }
      const ports = await extractTopPorts({
        iverilogPath, vvpPath, projectRoot: project.root, config: project.config,
        verilogFiles: project.verilogFiles, top, buffers: [],
      });
      const stimulus = coerceStimulus(raw, top, ports);
      if (!stimulus.expect) stimulus.expect = {};
      const errors = validateStimulus(stimulus, ports);
      if (errors.length) throw new Error(errors.join('；'));
      const tb = generateTestbench(stimulus, ports, {
        moduleName: uniqueTbModuleName(top, project.modules),
      });
      const expectedPorts = ports.filter(port =>
        port.direction === 'output' && (stimulus.expect?.[port.name] ?? '').trim() !== '');
      let output = '';
      let session: SimSession | undefined;
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        let settled = false;
        let finishRun: (result: { ok: boolean; error?: string }) => void = () => undefined;
        const finished = new Promise<{ ok: boolean; error?: string }>(resolve => {
          finishRun = (result: { ok: boolean; error?: string }) => {
            if (settled) return;
            settled = true;
            if (timer !== undefined) clearTimeout(timer);
            resolve(result);
          };
          timer = setTimeout(() => finishRun({ ok: false, error: '仿真超时（60 秒）' }), 60_000);
        });
        const sim = new SimSession(project, iverilogPath, vvpPath, (event: SimEvent) => {
          if (event.type === 'output' && event.stream === 'stdout') output += event.text;
          else if (event.type === 'exit') {
            finishRun(event.code === 0 ? { ok: true } : { ok: false, error: `仿真退出码 ${event.code}` });
          } else if (event.type === 'state' && event.state === 'error') {
            finishRun({ ok: false, error: event.message ?? '仿真错误' });
          }
        });
        session = sim;
        const start = await sim.start({
          buffers: [], breakpoints: [],
          extraSources: [{ path: '.ivstudio_tb.v', text: tb.source }],
          topOverride: tb.moduleName,
        });
        if (!start.ok) {
          finishRun({ ok: false, error: '编译失败' });
          const details = (start.diagnostics ?? [])
            .map(d => `${d.file || '（全局）'}${d.line ? ':' + d.line : ''} ${d.message}`)
            .join('；');
          throw new Error(`${start.error ?? '编译失败'}${details ? '：' + details : ''}`);
        }
        const run = await finished;
        const logTail = output.trim().slice(-2000);
        if (!run.ok) {
          items.push({
            file, top, ok: false, status: 'failed',
            summary: run.error ?? '仿真失败',
            ...(logTail ? { output: logTail } : {}),
          });
          continue;
        }
        const checks = parseStimExpLines(output);
        const failures: string[] = [];
        for (const port of expectedPorts) {
          const state = checks.get(port.name);
          if (!state) failures.push(`${port.name}：未输出比较结果`);
          else if (state === 'FAIL') failures.push(`${port.name}：输出不匹配`);
        }
        if (failures.length) {
          items.push({
            file, top, ok: false, status: 'failed',
            summary: failures.join('；'),
            ...(logTail ? { output: logTail } : {}),
          });
        } else {
          items.push({
            file, top, ok: true, status: 'passed',
            summary: expectedPorts.length
              ? `${expectedPorts.length} 个输出全部匹配`
              : '运行完成（未设置期望值）',
          });
        }
      } catch (error) {
        items.push({
          file, top, ok: false, status: 'failed',
          summary: itemErrorText(error),
          ...(output.trim() ? { output: output.trim().slice(-2000) } : {}),
        });
      } finally {
        if (session) await session.dispose().catch(() => undefined);
      }
    } catch (error) {
      items.push({
        file, top, ok: false, status: 'failed',
        summary: itemErrorText(error),
      });
    }
  }
  const passed = items.filter(item => item.ok).length;
  const failed = items.length - passed;
  return { ok: failed === 0, items, passed, failed };
}
