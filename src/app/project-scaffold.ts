/*
 * Safe project scaffolding for the new-project wizard (main process / Node).
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { CONFIG_FILE, defaultConfig } from './project';
import type { ProjectConfig } from './protocol';
import {
  projectTemplate, renderTemplateFiles, validateModuleName,
  type ProjectTemplateFile, type ProjectTemplateId, type TemplateRenderOptions,
} from './templates';

export { validateModuleName };
export type { ProjectTemplateFile, ProjectTemplateId };

export function buildTemplateConfig(
  templateId: unknown,
  name: string,
  options: TemplateRenderOptions = {},
): { config: ProjectConfig; files: ProjectTemplateFile[] } {
  const template = projectTemplate(templateId);
  const files = renderTemplateFiles(template.id, options);
  const config = defaultConfig(name.trim());
  const top = validateModuleName(options.top ?? '') || template.defaultTop;
  if (template.supportsTop) {
    config.top = top;
    config.files = files.filter(file => file.path.toLowerCase().endsWith('.v')).map(file => file.path);
    config.includes = ['rtl'];
  }
  return { config, files };
}

export class NonEmptyDirectoryError extends Error {
  readonly entries: string[];
  constructor(directory: string, entries: string[]) {
    super(`目标目录非空：${directory}（包含 ${entries.length} 项）`);
    this.name = 'NonEmptyDirectoryError';
    this.entries = entries;
  }
}

export interface ScaffoldProjectOptions {
  name?: string;
  template?: string;
  top?: string;
  /** Overwrite files in a non-empty directory after explicit confirmation. */
  force?: boolean;
}

export interface ScaffoldResult {
  directory: string;
  name: string;
  template: ProjectTemplateId;
  config: ProjectConfig;
  files: ProjectTemplateFile[];
}

function safeProjectPath(root: string, relPath: string): string {
  const target = path.resolve(root, relPath);
  const rel = path.relative(root, target);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`无效的模板文件路径：${relPath}`);
  return target;
}

/**
 * Create a project directory (if needed), write ivstudio.json and template
 * starter files. Refuses to write into a non-empty directory unless `force`.
 */
export async function scaffoldProject(directoryInput: string, options: ScaffoldProjectOptions = {}): Promise<ScaffoldResult> {
  const raw = typeof directoryInput === 'string' ? directoryInput.trim() : '';
  if (!raw) throw new Error('请选择或输入项目目录');
  const directory = path.resolve(raw);
  const parsedRoot = path.parse(directory).root;
  if (directory === parsedRoot) throw new Error('不能将项目创建在磁盘根目录');

  let stat = await fs.stat(directory).catch(() => null);
  if (stat && !stat.isDirectory()) throw new Error(`目标路径不是目录：${directory}`);
  if (!stat) {
    await fs.mkdir(directory, { recursive: true });
    stat = await fs.stat(directory);
  }
  const entries = await fs.readdir(directory);
  if (entries.length > 0 && !options.force) throw new NonEmptyDirectoryError(directory, entries);

  const template = projectTemplate(options.template);
  const name = (typeof options.name === 'string' && options.name.trim()) || path.basename(directory);
  const { config, files } = buildTemplateConfig(template.id, name, { top: options.top });
  const configPath = path.join(directory, CONFIG_FILE);
  if (!options.force) {
    const existing = await fs.stat(configPath).catch(() => null);
    if (existing) throw new Error(`${CONFIG_FILE} 已存在：${configPath}`);
  }
  for (const file of files) {
    const target = safeProjectPath(directory, file.path);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, file.content, 'utf8');
  }
  await fs.writeFile(configPath, JSON.stringify(config, null, 2) + '\n', 'utf8');
  return { directory, name, template: template.id, config, files };
}
