/*
 * Main-process slang lint runner (Verilog-2005). Reuses the reference
 * project's rule table (lint-config.ts) and Chinese diagnostic summaries
 * (diagnostic-zh.ts via diagnostic-message.ts).
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { BufferInput, Diagnostic, LintResult, ProjectData } from './protocol';
import { compileFileList } from './project';
import { createOverlay } from './iverilog';
import { lintArgs, validConfig } from '../lint-config';
import { diagnosticMessage } from '../diagnostic-message';

interface SlangDiagnostic {
  severity?: string;
  code?: string;
  message?: string;
  location?: string;
  optionName?: string;
  notes?: SlangDiagnostic[];
}

function mapSlangFile(raw: string, overlayRoot: string): string {
  let file = raw.trim().replace(/\\/g, '/');
  const root = overlayRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (file.startsWith(root + '/')) file = file.slice(root.length + 1);
  else if (path.isAbsolute(raw)) {
    const rel = path.relative(overlayRoot, raw).replace(/\\/g, '/');
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) file = rel;
  }
  return file.replace(/^\.\//, '');
}

function runSlang(slangPath: string, args: string[], cwd: string): Promise<{ code: number | null; log: string }> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(slangPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let log = '';
    const onData = (data: Buffer) => {
      log += data.toString('utf8');
      if (log.length > 1_500_000) log = log.slice(-1_000_000);
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* ignore */ }
      reject(new Error('slang 实时检查超时'));
    }, 60_000);
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.once('error', error => { clearTimeout(timer); reject(error); });
    child.once('close', code => { clearTimeout(timer); resolveRun({ code, log }); });
  });
}

function convertDiagnostic(item: SlangDiagnostic, overlayRoot: string, out: Diagnostic[], depth = 0): void {
  if (!item || depth > 4) return;
  let file = '';
  let line = 0;
  let column: number | undefined;
  const match = /^(.*):(\d+):(\d+)$/.exec((item.location ?? '').trim());
  if (match) {
    file = mapSlangFile(match[1], overlayRoot);
    line = Number(match[2]);
    column = Number(match[3]);
  }
  const rawSeverity = (item.severity ?? 'warning').toLowerCase();
  const severity: Diagnostic['severity'] = rawSeverity === 'error' || rawSeverity === 'fatal error' ? 'error'
    : rawSeverity === 'warning' ? 'warning' : 'info';
  let message = item.message ?? '';
  try {
    message = diagnosticMessage({
      id: '', line, column: column ?? 1, severity, message,
      code: item.code, option: item.optionName,
    } as never, 'zh-CN');
  } catch {
    // Fall back to the raw slang message if translation data is missing.
  }
  if (message) out.push({ file, line, column, severity, message, source: 'slang' });
  for (const note of item.notes ?? []) convertDiagnostic(note, overlayRoot, out, depth + 1);
}

export async function runSlangLint(project: ProjectData, slangPath: string, buffers: BufferInput[]): Promise<LintResult> {
  if (!slangPath) {
    return { ok: true, diagnostics: [], log: '', error: '未找到 slang，已跳过实时语法/语义检查' };
  }
  const files = compileFileList(project.config, project.verilogFiles);
  if (!files.length) return { ok: true, diagnostics: [], log: '' };
  const config = project.config;
  const lintSettings = config.lint ?? { mode: 'full', preset: 'strict', extra: '' };
  const lintConfig = {
    mode: lintSettings.mode,
    preset: lintSettings.preset,
    custom: {},
    extra: lintSettings.extra,
  };
  if (!validConfig(lintConfig)) {
    return { ok: false, diagnostics: [], log: '', error: 'lint 设置无效' };
  }
  const overlay = await createOverlay(project.root, buffers ?? []);
  try {
    const diagPath = path.join(overlay.workDir, 'slang-diagnostics.json');
    let ruleArgs: string[];
    try {
      ruleArgs = lintArgs(lintConfig);
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { ok: false, diagnostics: [], log: '', error: detail };
    }
    const standard = config.standard === '2001' ? '1364-2001' : '1364-2005';
    const args = ['--std', standard, ...ruleArgs];
    if (config.top && lintSettings.mode !== 'quick') args.push('--top', config.top);
    for (const include of config.includes) args.push('-I', include);
    for (const define of config.defines) args.push('-D', define);
    args.push('--diag-json', diagPath, ...files);

    let result;
    try {
      result = await runSlang(slangPath, args, overlay.root);
    } catch (error) {
      return { ok: false, diagnostics: [], log: '', error: `无法运行 slang：${(error as Error).message}` };
    }
    const diagnostics: Diagnostic[] = [];
    try {
      const parsed = JSON.parse(await fs.readFile(diagPath, 'utf8')) as SlangDiagnostic[];
      if (Array.isArray(parsed)) {
        for (const item of parsed) convertDiagnostic(item, overlay.root, diagnostics);
      }
    } catch {
      // Fall back to parsing the plain text log.
      for (const line of result.log.split(/\r?\n/)) {
        const m = /^(.*):(\d+):(\d+):\s*(error|warning|note):\s*(.*)$/i.exec(line.trim());
        if (!m) continue;
        const kind = m[4].toLowerCase();
        diagnostics.push({
          file: mapSlangFile(m[1], overlay.root), line: Number(m[2]), column: Number(m[3]),
          severity: kind === 'error' ? 'error' : kind === 'warning' ? 'warning' : 'info',
          message: m[5], source: 'slang',
        });
      }
    }
    return { ok: result.code === 0, diagnostics, log: result.log };
  } finally {
    await overlay.cleanup();
  }
}
