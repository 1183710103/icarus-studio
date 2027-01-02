/*
 * Main-process waveform conversion helper: FST/LXT/LXT2/VZT -> VCD via the
 * OSS CAD Suite converters (fst2vcd / lxt2vcd / vzt2vcd). The converters emit
 * VCD on stdout, so the converted text is captured with a size cap and timeout.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import type { WaveformFormat } from './waveform-format';
import { waveformConverterForFormat, waveformConverterTool } from './waveform-format';

export const MAX_WAVEFORM_OUTPUT_BYTES = 500 * 1024 * 1024;
export const WAVEFORM_CONVERT_TIMEOUT_MS = 120_000;
const MAX_STDERR_BYTES = 16 * 1024;

/** Ensure converter processes inherit the toolchain directories on PATH. */
export function converterEnv(converterPath: string, baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  const pathKey = Object.keys(env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH';
  const entries = (env[pathKey] ?? '').split(path.delimiter).filter(Boolean);
  const converterDir = path.dirname(converterPath);
  const extra: string[] = [converterDir];
  if (process.platform === 'win32') {
    // Native Windows binaries load DLLs from adjacent bin/lib directories.
    const toolRoot = path.dirname(converterDir);
    extra.push(path.join(toolRoot, 'bin'), path.join(toolRoot, 'lib'));
  }
  for (const dir of extra) {
    if (dir && !entries.includes(dir)) entries.unshift(dir);
  }
  env[pathKey] = entries.join(path.delimiter);
  return env;
}

export interface ConvertWaveformOptions {
  /** Maximum converted VCD bytes; conversion is aborted when exceeded. */
  maxOutputBytes?: number;
  /** Converter wall-clock timeout in milliseconds. */
  timeoutMs?: number;
  /** Environment for the converter child process (defaults to process.env). */
  env?: NodeJS.ProcessEnv;
}

/**
 * Convert an FST/LXT/LXT2/VZT waveform file to VCD text using the supplied
 * converter executable. VCD is emitted on stdout (no temporary files needed).
 */
export function convertWaveformToVcd(
  filePath: string,
  format: WaveformFormat,
  converterPath: string,
  options: ConvertWaveformOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const spec = waveformConverterForFormat(format);
    if (!spec) {
      reject(new Error('VCD 文件无需转换'));
      return;
    }
    if (!converterPath) {
      reject(new Error(`未找到 ${spec.tool} 波形转换工具，无法读取 ${format.toUpperCase()} 文件`));
      return;
    }
    const maxOutputBytes = options.maxOutputBytes && options.maxOutputBytes > 0
      ? options.maxOutputBytes : MAX_WAVEFORM_OUTPUT_BYTES;
    const timeoutMs = options.timeoutMs && options.timeoutMs > 0
      ? options.timeoutMs : WAVEFORM_CONVERT_TIMEOUT_MS;
    const tool = waveformConverterTool(format);
    let child;
    try {
      child = spawn(converterPath, spec.args(filePath), {
        env: converterEnv(converterPath, options.env),
        windowsHide: true,
      });
    } catch (error) {
      reject(new Error(`无法运行波形转换工具 ${spec.tool}：${(error as Error).message}`));
      return;
    }
    const chunks: Buffer[] = [];
    let outputBytes = 0;
    let stderr = '';
    let settled = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (error?: Error, text?: string) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (error) {
        try { child.kill(); } catch { /* ignore */ }
        reject(error);
      } else {
        resolve(text ?? '');
      }
    };

    timer = setTimeout(() => {
      finish(new Error(`${spec.tool} 转换超时（${Math.round(timeoutMs / 1000)} 秒）`));
    }, timeoutMs);

    child.on('error', error => {
      finish(new Error(`无法运行波形转换工具 ${spec.tool}：${error.message}`));
    });
    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      outputBytes += buffer.length;
      if (outputBytes > maxOutputBytes) {
        finish(new Error(
          `${spec.tool} 转换输出超过 ${Math.round(maxOutputBytes / 1024 / 1024)} MB 上限`,
        ));
        return;
      }
      chunks.push(buffer);
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length >= MAX_STDERR_BYTES) return;
      const text = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
      stderr += text.slice(0, MAX_STDERR_BYTES - stderr.length);
    });
    child.on('close', (code, signal) => {
      if (settled) return;
      if (code !== 0) {
        const detail = stderr.trim().split(/\r?\n/).filter(Boolean).slice(-3).join(' ');
        const reason = code === null
          ? `被信号 ${signal ?? '未知'} 终止`
          : `退出码 ${code}`;
        finish(new Error(`${spec.tool} 转换失败（${reason}）${detail ? `：${detail}` : ''}`));
        return;
      }
      finish(undefined, Buffer.concat(chunks).toString('utf8'));
    });
  });
}
