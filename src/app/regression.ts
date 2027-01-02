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
  coerceStimulus, formatNs, generateTestbench, parseStimulusMarker, roundTime,
  sanitizeParameterOverrides, uniqueTbModuleName, validateStimulus,
} from './stimulus';
import type { ProjectData, RegressionItem, RegressionResult, SimEvent } from './protocol';

function itemErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

interface StimulusMarkerResults {
  exp: Map<string, 'PASS' | 'FAIL'>;
  chk: Map<string, 'PASS' | 'FAIL'>;
  chkFailures: { key: string; time: number; port: string }[];
  assert: Map<string, 'PASS' | 'FAIL'>;
  assertFailures: { key: string; time: number; port: string; op?: string }[];
}

function parseStimulusMarkers(output: string): StimulusMarkerResults {
  const exp = new Map<string, 'PASS' | 'FAIL'>();
  const chk = new Map<string, 'PASS' | 'FAIL'>();
  const chkFailures: { key: string; time: number; port: string }[] = [];
  const assertion = new Map<string, 'PASS' | 'FAIL'>();
  const assertFailures: { key: string; time: number; port: string; op?: string }[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const marker = parseStimulusMarker(rawLine);
    if (!marker) continue;
    if (marker.kind === 'exp') {
      const previous = exp.get(marker.port);
      if (previous === 'FAIL' || marker.status === 'FAIL') exp.set(marker.port, 'FAIL');
      else exp.set(marker.port, 'PASS');
      continue;
    }
    const time = roundTime(marker.time ?? 0);
    const key = `${formatNs(time)}:${marker.port}`;
    if (marker.kind === 'assert') {
      const previous = assertion.get(key);
      if (previous === 'FAIL' || marker.status === 'FAIL') assertion.set(key, 'FAIL');
      else assertion.set(key, 'PASS');
      if (marker.status === 'FAIL') assertFailures.push({ key, time, port: marker.port, op: marker.op });
      continue;
    }
    const previous = chk.get(key);
    if (previous === 'FAIL' || marker.status === 'FAIL') chk.set(key, 'FAIL');
    else chk.set(key, 'PASS');
    if (marker.status === 'FAIL') chkFailures.push({ key, time, port: marker.port });
  }
  return { exp, chk, chkFailures, assert: assertion, assertFailures };
}

export type RegressionFilter = string[] | { files?: string[] };

function normalizeRegressionFilter(filter: string[]): Set<string> {
  const wanted = new Set<string>();
  for (const entry of filter) {
    if (typeof entry !== 'string') continue;
    let value = entry.trim().replace(/\\/g, '/').replace(/^\.\//, '');
    if (!value) continue;
    if (!value.includes('/')) value = `stimulus/${value}`;
    wanted.add(value);
  }
  return wanted;
}

export async function runStimulusRegression(
  project: ProjectData,
  iverilogPath: string,
  vvpPath: string,
  filter?: RegressionFilter,
): Promise<RegressionResult> {
  const runStart = performance.now();
  const elapsed = () => Math.max(0, Math.round(performance.now() - runStart));
  const stimulusDir = path.join(project.root, 'stimulus');
  let names: string[];
  try {
    names = (await fs.readdir(stimulusDir)).filter(name => name.toLowerCase().endsWith('.ivstim')).sort();
  } catch {
    return { ok: false, items: [], passed: 0, failed: 0, totalDurationMs: elapsed(), error: '项目中没有 stimulus 目录或 .ivstim 激励文件' };
  }
  if (!names.length) {
    return { ok: false, items: [], passed: 0, failed: 0, totalDurationMs: elapsed(), error: 'stimulus 目录中没有 .ivstim 激励文件' };
  }
  const filterList = Array.isArray(filter) ? filter : filter?.files;
  if (filterList !== undefined) {
    const wanted = normalizeRegressionFilter(filterList);
    names = names.filter(name => wanted.has(`stimulus/${name}`) || wanted.has(name));
    if (!names.length) {
      return {
        ok: false, items: [], passed: 0, failed: 0, totalDurationMs: elapsed(),
        error: '指定的激励筛选列表为空或没有匹配的 .ivstim 文件',
      };
    }
  }

  const items: RegressionItem[] = [];
  for (const name of names) {
    const itemStart = performance.now();
    const itemElapsed = () => Math.max(0, Math.round(performance.now() - itemStart));
    const file = `stimulus/${name}`;
    let top = path.basename(name, path.extname(name));
    let raw: unknown = null;
    try {
      raw = JSON.parse(await fs.readFile(path.join(stimulusDir, name), 'utf8'));
      if (raw && typeof raw === 'object' && typeof (raw as Record<string, unknown>).top === 'string'
          && String((raw as Record<string, unknown>).top).trim()) {
        top = String((raw as Record<string, unknown>).top).trim();
      }
      const rawRecord = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
      const params = sanitizeParameterOverrides(rawRecord.params);
      const ports = await extractTopPorts({
        iverilogPath, vvpPath, projectRoot: project.root, config: project.config,
        verilogFiles: project.verilogFiles, top, buffers: [], params,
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
      const checkpointChecks: { time: number; port: typeof ports[number] }[] = [];
      for (const check of stimulus.checks ?? []) {
        const time = roundTime(check.time);
        for (const port of ports) {
          if (port.direction !== 'output') continue;
          const rawExpect = check.expect?.[port.name];
          if (typeof rawExpect === 'string' && rawExpect.trim() !== '') {
            checkpointChecks.push({ time, port });
          }
        }
      }
      const assertionChecks = (stimulus.assertions ?? []).map(assertion => ({
        time: roundTime(assertion.time),
        signal: assertion.signal,
        op: assertion.op,
      }));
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
            durationMs: itemElapsed(),
            summary: run.error ?? '仿真失败',
            ...(logTail ? { output: logTail } : {}),
          });
          continue;
        }
        const markers = parseStimulusMarkers(output);
        const failures: string[] = [];
        for (const port of expectedPorts) {
          const state = markers.exp.get(port.name);
          if (!state) failures.push(`${port.name}：未输出比较结果`);
          else if (state === 'FAIL') failures.push(`${port.name}：输出不匹配`);
        }
        const expectedCheckKeys = new Set<string>();
        for (const { time, port } of checkpointChecks) {
          const key = `${formatNs(time)}:${port.name}`;
          expectedCheckKeys.add(key);
          const state = markers.chk.get(key);
          if (!state) {
            failures.push(`检查点 ${port.name} @ ${formatNs(time)} ns：未输出比较结果`);
          } else if (state === 'FAIL') {
            failures.push(`检查点 ${port.name} @ ${formatNs(time)} ns：输出不匹配`);
          }
        }
        for (const fail of markers.chkFailures) {
          if (expectedCheckKeys.has(fail.key)) continue;
          const message = `检查点 ${fail.port} @ ${formatNs(fail.time)} ns：输出不匹配`;
          if (!failures.includes(message)) failures.push(message);
        }
        const expectedAssertKeys = new Set<string>();
        for (const check of assertionChecks) {
          const key = `${formatNs(check.time)}:${check.signal}`;
          expectedAssertKeys.add(key);
          const state = markers.assert.get(key);
          if (!state) {
            failures.push(`断言 ${check.signal} @ ${formatNs(check.time)} ns：未输出比较结果`);
          } else if (state === 'FAIL') {
            failures.push(`断言 ${check.signal} @ ${formatNs(check.time)} ns（${check.op}）：断言失败`);
          }
        }
        for (const fail of markers.assertFailures) {
          if (expectedAssertKeys.has(fail.key)) continue;
          const message = `断言 ${fail.port} @ ${formatNs(fail.time)} ns${fail.op ? `（${fail.op}）` : ''}：断言失败`;
          if (!failures.includes(message)) failures.push(message);
        }
        if (failures.length) {
          items.push({
            file, top, ok: false, status: 'failed',
            durationMs: itemElapsed(),
            summary: failures.join('；'),
            ...(logTail ? { output: logTail } : {}),
          });
        } else {
          const finalCount = expectedPorts.length;
          const checkCount = checkpointChecks.length;
          const assertCount = assertionChecks.length;
          let summary: string;
          if (finalCount && (checkCount || assertCount)) {
            const parts: string[] = [];
            if (checkCount) parts.push(`${checkCount} 个检查点`);
            if (assertCount) parts.push(`${assertCount} 个断言`);
            summary = `${finalCount} 个输出全部匹配（含 ${parts.join('、')}）`;
          } else if (finalCount) summary = `${finalCount} 个输出全部匹配`;
          else if (checkCount && assertCount) summary = `${checkCount} 个检查点、${assertCount} 个断言全部匹配`;
          else if (checkCount) summary = `${checkCount} 个检查点全部匹配`;
          else if (assertCount) summary = `${assertCount} 个断言全部通过`;
          else summary = '运行完成（未设置期望值）';
          items.push({
            file, top, ok: true, status: 'passed',
            durationMs: itemElapsed(),
            summary,
          });
        }
      } catch (error) {
        items.push({
          file, top, ok: false, status: 'failed',
          durationMs: itemElapsed(),
          summary: itemErrorText(error),
          ...(output.trim() ? { output: output.trim().slice(-2000) } : {}),
        });
      } finally {
        if (session) await session.dispose().catch(() => undefined);
      }
    } catch (error) {
      items.push({
        file, top, ok: false, status: 'failed',
        durationMs: itemElapsed(),
        summary: itemErrorText(error),
      });
    }
  }
  const passed = items.filter(item => item.ok).length;
  const failed = items.length - passed;
  return { ok: failed === 0, items, passed, failed, totalDurationMs: elapsed() };
}
