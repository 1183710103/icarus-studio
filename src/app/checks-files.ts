/*
 * Node-side collection of stimulus checks & assertions summaries.
 * Reads `stimulus/*.ivstim` directly under the project root safely with fs.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  summarizeStimulusReadResults,
  type StimulusChecksResult,
  type StimulusReadEntry,
} from './checks-overview';

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read and summarize every regular `stimulus/*.ivstim` file (symlinks skipped). */
export async function listStimulusChecks(projectRoot: string): Promise<StimulusChecksResult> {
  const root = path.resolve(projectRoot);
  const stimulusDir = path.join(root, 'stimulus');
  let names: string[];
  try {
    const dirStat = await fs.lstat(stimulusDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, summaries: [], error: '项目中的 stimulus 不是普通目录，拒绝读取' };
    }
    const entries = await fs.readdir(stimulusDir);
    names = entries.filter(name => name.toLowerCase().endsWith('.ivstim')).sort((a, b) => a.localeCompare(b));
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { ok: true, summaries: [] };
    return { ok: false, summaries: [], error: `读取 stimulus 目录失败：${errorText(error)}` };
  }
  const readEntries: StimulusReadEntry[] = [];
  for (const name of names) {
    const file = `stimulus/${name}`;
    const abs = path.join(stimulusDir, name);
    try {
      const stat = await fs.lstat(abs);
      if (stat.isSymbolicLink() || !stat.isFile()) continue;
      if (stat.size > 16 * 1024 * 1024) {
        readEntries.push({ file, error: '文件超过 16 MB，已跳过解析' });
        continue;
      }
      const text = await fs.readFile(abs, 'utf8');
      readEntries.push({ file, text });
    } catch (error) {
      readEntries.push({ file, error: errorText(error) });
    }
  }
  return { ok: true, summaries: summarizeStimulusReadResults(readEntries) };
}
