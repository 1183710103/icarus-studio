/*
 * Main-process Verible integration:
 *  - safe argument validation (spawn without a shell);
 *  - verible-verilog-lint runner with unsaved-buffer overlay and overlay
 *    path mapping into project-relative Diagnostic[];
 *  - verible-verilog-format runner over stdin/stdout with optional line range.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import type {
  BufferInput, Diagnostic, FormatterSettings, LintResult, ProjectConfig, ProjectData,
  StyleLintSettings, VeribleFormatRequest, VeribleFormatResult,
} from './protocol';
import { compileFileList, safeResolve, toPosix } from './project';
import { createOverlay } from './iverilog';

const VERIBLE_LINT_TIMEOUT_MS = 30_000;
const VERIBLE_FORMAT_TIMEOUT_MS = 20_000;

const SHELL_UNSAFE = /[\0\r\n`$;&|<>"'\\]/;
const STYLE_LINT_PRESETS = new Set(['default', 'all', 'none']);

const ALIGNMENT_FLAGS = new Set([
  'assignment_statement_alignment', 'case_items_alignment', 'class_member_variable_alignment',
  'distribution_items_alignment', 'enum_assignment_statement_alignment', 'formal_parameters_alignment',
  'module_net_variable_alignment', 'named_parameter_alignment', 'named_port_alignment',
  'parameter_declaration_alignment', 'port_declarations_alignment', 'struct_union_members_alignment',
]);
const INDENTATION_FLAGS = new Set([
  'formal_parameters_indentation', 'named_parameter_indentation', 'named_port_indentation',
  'port_declarations_indentation',
]);
const INTEGER_FLAGS: Record<string, [number, number]> = {
  column_limit: [1, 1000],
  indentation_spaces: [0, 16],
  line_break_penalty: [0, 1000],
  over_column_limit_penalty: [0, 10_000],
  wrap_spaces: [0, 16],
  max_search_states: [0, 100_000],
};
const BOOLEAN_FLAGS = new Set([
  'class_parameter_space', 'compact_indexing_and_selections', 'expand_coverpoints',
  'port_declarations_right_align_packed_dimensions', 'port_declarations_right_align_unpacked_dimensions',
  'try_wrap_long_lines', 'wrap_end_else_clauses',
]);
const ALIGNMENT_VALUES = new Set(['align', 'flush-left', 'preserve', 'infer']);
const LINE_TERMINATOR_VALUES = new Set(['auto', 'LF', 'CRLF']);
const ALIGNMENT_GROUP_BOUNDARY_VALUES = new Set([
  'none', 'blank-lines', 'separator-comments', 'blank-lines-and-separator-comments',
]);

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function splitArgs(text: unknown, label: string): string[] {
  if (text === undefined || text === null) return [];
  if (typeof text !== 'string') throw new Error(`${label}参数必须是字符串`);
  if (text.length > 4096) throw new Error(`${label}参数过长`);
  if (/[\0\r\n]/.test(text)) throw new Error(`${label}参数包含非法控制字符`);
  const trimmed = text.trim();
  if (!trimmed) return [];
  const tokens = trimmed.split(/\s+/);
  for (const token of tokens) {
    if (SHELL_UNSAFE.test(token)) throw new Error(`${label}参数包含不安全的字符（禁止 shell 语法）：${token}`);
  }
  return tokens;
}

/** Validate extra verible-verilog-lint arguments; throws Chinese Error on rejection. */
export function validateLintArgs(text: unknown): string[] {
  const tokens = splitArgs(text, 'Verible 样式检查');
  for (const token of tokens) {
    if (!token.startsWith('--') || !token.includes('=')) {
      throw new Error(`不支持的 Verible 样式检查参数：${token}（请使用 --参数=值 形式）`);
    }
    const eq = token.indexOf('=');
    const key = token.slice(2, eq);
    const value = token.slice(eq + 1);
    if (key === 'ruleset') {
      if (!STYLE_LINT_PRESETS.has(value)) {
        throw new Error(`无效的 Verible 规则集：${value}（可选 default / all / none）`);
      }
    } else if (key === 'rules') {
      if (!value || value.length > 1024) throw new Error('无效的 Verible 规则参数（--rules=...）');
    } else if (key === 'check_syntax') {
      if (value !== 'true' && value !== 'false') {
        throw new Error(`无效的 Verible check_syntax 值：${value}（可选 true / false）`);
      }
    } else {
      throw new Error(`不支持的 Verible 样式检查参数：--${key}`);
    }
  }
  return tokens;
}

/** Validate extra verible-verilog-format arguments; throws Chinese Error on rejection. */
export function validateFormatArgs(text: unknown): string[] {
  const tokens = splitArgs(text, 'Verible 格式化');
  for (const token of tokens) {
    if (!token.startsWith('--') || !token.includes('=')) {
      throw new Error(`不支持的 Verible 格式化参数：${token}（请使用 --参数=值 形式）`);
    }
    const eq = token.indexOf('=');
    const key = token.slice(2, eq);
    const value = token.slice(eq + 1);
    if (key in INTEGER_FLAGS) {
      if (!/^\d+$/.test(value)) throw new Error(`无效的 Verible 格式化参数值：--${key}=${value}`);
      const number = Number(value);
      const [min, max] = INTEGER_FLAGS[key];
      if (!Number.isSafeInteger(number) || number < min || number > max) {
        throw new Error(`Verible 格式化参数 --${key} 超出范围（${min}..${max}）：${value}`);
      }
    } else if (ALIGNMENT_FLAGS.has(key)) {
      if (!ALIGNMENT_VALUES.has(value)) {
        throw new Error(`无效的 Verible 对齐方式：--${key}=${value}（可选 align / flush-left / preserve / infer）`);
      }
    } else if (INDENTATION_FLAGS.has(key)) {
      if (value !== 'indent' && value !== 'wrap') {
        throw new Error(`无效的 Verible 缩进方式：--${key}=${value}（可选 indent / wrap）`);
      }
    } else if (BOOLEAN_FLAGS.has(key)) {
      if (value !== 'true' && value !== 'false') {
        throw new Error(`无效的 Verible 布尔参数：--${key}=${value}（可选 true / false）`);
      }
    } else if (key === 'line_terminator') {
      if (!LINE_TERMINATOR_VALUES.has(value)) {
        throw new Error(`无效的 Verible 行结束符：${value}（可选 auto / LF / CRLF）`);
      }
    } else if (key === 'alignment_group_boundary') {
      if (!ALIGNMENT_GROUP_BOUNDARY_VALUES.has(value)) {
        throw new Error(`无效的 Verible 对齐分组边界：${value}`);
      }
    } else {
      throw new Error(`不支持的 Verible 格式化参数：--${key}`);
    }
  }
  return tokens;
}

export function normalizeFormatLineRange(range: unknown): { start: number; end: number } | undefined {
  if (range === undefined || range === null) return undefined;
  if (typeof range !== 'object') throw new Error('无效的格式化行范围');
  const input = range as Record<string, unknown>;
  const start = Number(input.start);
  const end = Number(input.end);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > 10_000_000) {
    throw new Error(`无效的格式化行范围：${String(input.start)}-${String(input.end)}`);
  }
  return { start, end };
}

function normalizeRulesFile(raw: string): string {
  return toPosix(raw.trim().replace(/\\/g, '/')).replace(/^\.\//, '');
}

export function normalizeStyleLintConfig(config: Partial<ProjectConfig> | undefined): StyleLintSettings {
  const raw = config?.styleLint;
  if (!raw || typeof raw !== 'object') {
    return { enabled: true, preset: 'default', rulesFile: '', args: '' };
  }
  return {
    enabled: raw.enabled !== false,
    preset: STYLE_LINT_PRESETS.has(raw.preset) ? raw.preset : 'default',
    rulesFile: typeof raw.rulesFile === 'string' ? normalizeRulesFile(raw.rulesFile) : '',
    args: typeof raw.args === 'string' ? raw.args.trim() : '',
  };
}

export function normalizeFormatterConfig(config: Partial<ProjectConfig> | undefined): FormatterSettings {
  const raw = config?.formatter;
  return { args: raw && typeof raw.args === 'string' ? raw.args.trim() : '' };
}

/** Resolve a project-relative rules file inside an overlay root. */
export async function resolveRulesFile(projectRoot: string, overlayRoot: string, rulesFile: string): Promise<{ rel: string; path: string } | { error: string }> {
  const rel = normalizeRulesFile(rulesFile);
  if (!rel) return { error: 'Verible 规则配置文件路径为空' };
  try {
    safeResolve(projectRoot, rel);
  } catch (error) {
    return { error: `Verible 规则配置文件路径无效：${errorMessage(error)}` };
  }
  let abs: string;
  try {
    abs = safeResolve(overlayRoot, rel);
  } catch (error) {
    return { error: `Verible 规则配置文件路径无效：${errorMessage(error)}` };
  }
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) return { error: `Verible 规则配置文件不存在：${rel}` };
  return { rel, path: abs };
}

export function mapVeribleFile(raw: string, overlayRoot: string, projectRoot = overlayRoot): string {
  let file = raw.trim().replace(/\\/g, '/');
  if (!file || file === '-' || file === '<stdin>') return '';
  for (const base of [overlayRoot, projectRoot]) {
    if (!base) continue;
    const normBase = base.replace(/\\/g, '/').replace(/\/+$/, '');
    if (normBase && file.startsWith(normBase + '/')) {
      file = file.slice(normBase.length + 1);
      break;
    }
    try {
      const rel = path.relative(base, raw.trim());
      if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
        file = toPosix(rel);
        break;
      }
    } catch { /* ignore invalid absolute path */ }
  }
  return file.replace(/^\.\//, '');
}

function parseVeribleOutput(output: string, mapFile: (raw: string) => string): Diagnostic[] {
  const diagnostics: Diagnostic[] = [];
  const seen = new Set<string>();
  for (const rawLine of output.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line) continue;
    // verible-verilog-format prints "<arg>: <file>:line:col: message".
    const prefixed = /^.+?:\s+(.+:\d+:\d+(?:-\d+)?:\s+.*)$/.exec(line);
    if (prefixed) line = prefixed[1].trim();
    const match = /^(.*):(\d+):(\d+)(?:-(\d+))?:\s*(.*)$/.exec(line);
    if (!match) continue;
    const rawFile = match[1].trim();
    const lineNumber = Number(match[2]);
    const column = Number(match[3]);
    let messageText = match[5].trim();
    if (!lineNumber || !messageText) continue;
    let rule: string | undefined;
    const ruleMatch = /\[([A-Za-z0-9_.-]+)\]\s*$/.exec(messageText);
    if (ruleMatch) {
      rule = ruleMatch[1];
      messageText = messageText.slice(0, ruleMatch.index).trimEnd();
    }
    const categoryMatch = /\[[A-Za-z][A-Za-z0-9_-]*:[^\]]*\]\s*$/.exec(messageText);
    if (categoryMatch) messageText = messageText.slice(0, categoryMatch.index).trimEnd();
    if (!messageText) continue;
    const syntaxOrLexical = /^(syntax|lexical|syntax tree|internal)\s+error\b/i.test(messageText)
      || /^(syntax|lexical)\s+error\b/i.test(messageText);
    const severity: Diagnostic['severity'] = (!rule || syntaxOrLexical) && /error\b/i.test(messageText) ? 'error'
      : /error\b/i.test(messageText) && !/warning\b/i.test(messageText) && !rule ? 'error' : 'warning';
    const message = rule ? `${messageText} [${rule}]` : messageText;
    const file = mapFile(rawFile);
    const key = `${file}\0${lineNumber}\0${column}\0${severity}\0${message}`;
    if (seen.has(key)) continue;
    seen.add(key);
    diagnostics.push({ file, line: lineNumber, column, severity, message, source: 'verible' });
  }
  return diagnostics;
}

/** Parse verible-verilog-lint (and formatter) diagnostic lines into Diagnostics. */
export function parseVeribleLintOutput(output: string, overlayRoot: string, projectRoot = overlayRoot): Diagnostic[] {
  return parseVeribleOutput(output, raw => mapVeribleFile(raw, overlayRoot, projectRoot));
}

function firstUsefulLine(log: string): string {
  for (const raw of log.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (/^ERROR:|^FATAL:/i.test(line)) return line;
    return line;
  }
  return '';
}

interface ProcessResult {
  code: number | null;
  log: string;
}

function runNoInput(executable: string, args: string[], cwd: string, timeoutMs: number, label: string): Promise<ProcessResult> {
  return new Promise((resolveRun, reject) => {
    let child;
    try {
      child = spawn(executable, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false });
    } catch (error) {
      reject(new Error(`无法启动 Verible ${label}：${errorMessage(error)}`));
      return;
    }
    let log = '';
    const append = (data: Buffer) => {
      log += data.toString('utf8');
      if (log.length > 1_500_000) log = log.slice(-1_000_000);
    };
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      settled = true;
      reject(new Error(`Verible ${label}超时（${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
    child.stdout?.on('data', append);
    child.stderr?.on('data', append);
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error.code === 'ENOENT') reject(new Error(`未找到 Verible ${label}工具：${path.basename(executable)}`));
      else reject(new Error(`无法运行 Verible ${label}：${error.message}`));
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ code, log });
    });
  });
}

export async function runVeribleLint(project: ProjectData, veribleLintPath: string, buffers: BufferInput[] = []): Promise<LintResult> {
  const settings = normalizeStyleLintConfig(project.config);
  if (!settings.enabled) return { ok: true, diagnostics: [], log: '' };
  if (!veribleLintPath) {
    return {
      ok: false, diagnostics: [], log: '',
      error: '未找到 Verible 样式检查工具（verible-verilog-lint），已跳过样式检查',
    };
  }
  const files = compileFileList(project.config, project.verilogFiles);
  if (!files.length) return { ok: true, diagnostics: [], log: '' };
  let extraArgs: string[];
  try {
    extraArgs = validateLintArgs(settings.args);
  } catch (error) {
    return { ok: false, diagnostics: [], log: '', error: errorMessage(error) };
  }
  if (!STYLE_LINT_PRESETS.has(settings.preset)) {
    return { ok: false, diagnostics: [], log: '', error: `无效的 Verible 规则集：${String(settings.preset)}` };
  }
  if (settings.rulesFile) {
    try {
      safeResolve(project.root, normalizeRulesFile(settings.rulesFile));
    } catch (error) {
      return { ok: false, diagnostics: [], log: '', error: `Verible 规则配置文件路径无效：${errorMessage(error)}` };
    }
  }
  const overlay = await createOverlay(project.root, buffers ?? []);
  try {
    const args: string[] = [];
    if (settings.rulesFile) {
      const resolved = await resolveRulesFile(project.root, overlay.root, settings.rulesFile);
      if ('error' in resolved) return { ok: false, diagnostics: [], log: '', error: resolved.error };
      args.push(`--rules_config=${resolved.path}`);
    } else {
      args.push(`--ruleset=${settings.preset}`);
    }
    args.push(...extraArgs);
    for (const file of files) args.push(file.startsWith('-') ? `./${file}` : file);
    let result: ProcessResult;
    try {
      result = await runNoInput(veribleLintPath, args, overlay.root, VERIBLE_LINT_TIMEOUT_MS, '样式检查');
    } catch (error) {
      return { ok: false, diagnostics: [], log: '', error: errorMessage(error) };
    }
    const diagnostics = parseVeribleLintOutput(result.log, overlay.root, project.root);
    if (result.code !== 0) {
      if (!diagnostics.length) {
        const detail = firstUsefulLine(result.log);
        return {
          ok: false, diagnostics: [], log: result.log,
          error: detail ? `Verible 样式检查失败：${detail}` : `Verible 样式检查失败（退出码 ${result.code ?? '未知'}）`,
        };
      }
      return { ok: false, diagnostics, log: result.log };
    }
    return { ok: true, diagnostics, log: result.log };
  } finally {
    await overlay.cleanup();
  }
}

interface StdinProcessResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runWithInput(
  executable: string,
  args: string[],
  input: string,
  timeoutMs: number,
  label: string,
): Promise<StdinProcessResult> {
  return new Promise((resolveRun, reject) => {
    let child;
    try {
      child = spawn(executable, args, { stdio: ['pipe', 'pipe', 'pipe'], shell: false });
    } catch (error) {
      reject(new Error(`无法启动 Verible ${label}：${errorMessage(error)}`));
      return;
    }
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      settled = true;
      reject(new Error(`Verible ${label}超时（${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);
    child.stdout?.on('data', (data: Buffer) => {
      stdout += data.toString('utf8');
      if (stdout.length > 8_000_000) stdout = stdout.slice(-6_000_000);
    });
    child.stderr?.on('data', (data: Buffer) => {
      stderr += data.toString('utf8');
      if (stderr.length > 1_000_000) stderr = stderr.slice(-700_000);
    });
    child.stdin?.on('error', () => { /* ignore EPIPE when the tool rejects input early */ });
    child.stdin?.end(input, 'utf8');
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (error.code === 'ENOENT') reject(new Error(`未找到 Verible ${label}工具：${path.basename(executable)}`));
      else reject(new Error(`无法运行 Verible ${label}：${error.message}`));
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
}

export async function formatVeribleSource(
  veribleFormatPath: string,
  request: VeribleFormatRequest,
  options: { formatConfig?: FormatterSettings; timeoutMs?: number } = {},
): Promise<VeribleFormatResult> {
  const text = typeof request?.text === 'string' ? request.text : '';
  if (!text.trim()) return { ok: true, text };
  if (!veribleFormatPath) {
    return {
      ok: false,
      error: '未找到 Verible 格式化工具（verible-verilog-format），请安装 Verible 或配置 IVSTUDIO_VERIBLE_DIR',
    };
  }
  let extraArgs: string[];
  let lineRange: { start: number; end: number } | undefined;
  try {
    const combined = [
      options.formatConfig?.args ?? '',
      typeof request.args === 'string' ? request.args : '',
    ].filter(part => part.trim()).join(' ');
    extraArgs = validateFormatArgs(combined);
    lineRange = normalizeFormatLineRange(request.lineRange);
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
  const fileLabel = typeof request.file === 'string' && request.file.trim()
    ? toPosix(request.file.trim())
    : '<stdin>';
  const args = ['--failsafe_success=false', ...extraArgs];
  if (lineRange) args.push(`--lines=${lineRange.start}-${lineRange.end}`);
  args.push(`--stdin_name=${fileLabel}`, '-');
  let result: StdinProcessResult;
  try {
    result = await runWithInput(
      veribleFormatPath, args, text,
      options.timeoutMs ?? VERIBLE_FORMAT_TIMEOUT_MS, '格式化',
    );
  } catch (error) {
    return { ok: false, error: errorMessage(error) };
  }
  const log = result.stderr;
  if (result.code === 0) {
    return { ok: true, text: result.stdout, log };
  }
  const diagnostics = parseVeribleOutput(log, raw => {
    const mapped = mapVeribleFile(raw, '', '');
    return mapped || fileLabel;
  });
  const detail = firstUsefulLine(log);
  const syntaxIssue = diagnostics.some(d => d.severity === 'error') || /syntax error|lexical error/i.test(log);
  let message: string;
  if (syntaxIssue) message = 'Verible 格式化失败：源码存在语法或词法错误';
  else if (detail) message = `Verible 格式化失败：${detail}`;
  else message = `Verible 格式化失败（退出码 ${result.code ?? '未知'}）`;
  return { ok: false, error: message, diagnostics, log };
}
