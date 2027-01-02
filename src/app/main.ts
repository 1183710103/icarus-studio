/*
 * 织芯 VeriLoom (VeriLoom) — Electron main process.
 * Owns the project model, toolchain discovery, compile checks and the
 * simulation/debug session. Renderer talks to it through typed IPC.
 */
import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol } from 'electron';
import fs from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type {
  AppInfo, BreakpointInput, BufferInput, CallStackFrame, CompileResult, CreateProjectRequest, CreateProjectResponse,
  LintResult, OpenTextFileRequest, PortInfo, ProjectConfig, ProjectData, ReferenceVcdFile, RegressionResult,
  SaveFileRequest, SignalResult, SimEvent, SimTree, StartSimRequest, StartSimResult, SynthRequest, SynthResult,
  TextFile, VcdChunk, VeribleFormatRequest, VeribleFormatResult, WatchpointInput, WaveformFile,
} from './protocol';
import {
  createProjectFile, loadProject, readProjectFile, saveProjectConfig,
  scanProjectTree, discoverModules, writeProjectFile, renameProjectPath, deleteProjectPath,
  moveProjectPath, CONFIG_FILE,
} from './project';
import { NonEmptyDirectoryError, scaffoldProject } from './project-scaffold';
import { checkProject } from './iverilog';
import { runSynthesis } from './synthesis-run';
import { runSlangLint } from './lint';
import { formatVeribleSource, runVeribleLint } from './verible';
import { extractTopPorts } from './ports';
import { runStimulusRegression } from './regression';
import { listStimulusChecks } from './checks-files';
import { applyToolchainEnv, resolveToolchain } from './toolchain';
import {
  WAVEFORM_FILE_FILTERS, detectWaveformFormat, waveformConverterForFormat, type ConvertedWaveformFormat,
} from './waveform-format';
import { WAVEFORM_CONVERT_TIMEOUT_MS, convertWaveformToVcd } from './waveform-convert';
import { SimSession } from './sim-session';

const CHANNEL = 'sim:event';

protocol.registerSchemesAsPrivileged([{
  scheme: 'ivstudio',
  privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
}]);

let mainWindow: BrowserWindow | undefined;
let currentProject: ProjectData | null = null;
let session: SimSession | undefined;

interface AppSettings {
  lastProject?: string;
  recentProjects?: string[];
}

function settingsFile(): string {
  return path.join(app.getPath('userData'), 'settings.json');
}

function readSettings(): AppSettings {
  try {
    const parsed = JSON.parse(fs.readFileSync(settingsFile(), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed as AppSettings : {};
  } catch {
    return {};
  }
}

function writeSettings(settings: AppSettings): void {
  try {
    fs.mkdirSync(path.dirname(settingsFile()), { recursive: true });
    fs.writeFileSync(settingsFile(), JSON.stringify(settings, null, 2) + '\n', 'utf8');
  } catch {
    // Settings persistence is best effort.
  }
}

function sendSimEvent(event: SimEvent): void {
  if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send(CHANNEL, event);
}

function appRoot(): string {
  if (app.isPackaged) return app.getAppPath();
  return path.resolve(__dirname, '..');
}

function toolchain() {
  const info = resolveToolchain(appRoot(), process.resourcesPath);
  applyToolchainEnv(info);
  return info;
}

async function disposeSession(): Promise<void> {
  const old = session;
  session = undefined;
  if (old) await old.dispose();
}

function ensureProject(): ProjectData {
  if (!currentProject) throw new Error('尚未打开项目');
  return currentProject;
}

function ensureProjectIdleForMutation(): void {
  if (session && (session.state === 'compiling' || session.state === 'starting'
    || session.state === 'running' || session.state === 'stopped')) {
    throw new Error('请先停止仿真后再修改项目文件');
  }
}

async function openProjectPath(target: string): Promise<ProjectData> {
  await disposeSession();
  const project = await loadProject(target);
  currentProject = project;
  const settings = readSettings();
  settings.lastProject = project.root;
  settings.recentProjects = [project.root, ...(settings.recentProjects ?? []).filter(item => item !== project.root)].slice(0, 10);
  writeSettings(settings);
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setTitle(`织芯 VeriLoom — ${project.name}`);
  }
  return project;
}

async function reloadCurrentProject(): Promise<ProjectData> {
  const project = ensureProject();
  const { files, verilogFiles } = await scanProjectTree(project.root);
  const modules = await discoverModules(project.root, verilogFiles);
  currentProject = { ...project, files, verilogFiles, modules };
  return currentProject;
}

const MAX_REFERENCE_VCD_BYTES = 200 * 1024 * 1024;
const MAX_WAVEFORM_FILE_BYTES = 500 * 1024 * 1024;
const MAX_TEXT_IMPORT_BYTES = 48 * 1024 * 1024;

function targetTextPath(filePath: string): string {
  return path.resolve(filePath);
}

async function readTextFileForImport(filePath: string): Promise<TextFile> {
  const stat = await fs.promises.stat(filePath).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`文件不存在：${filePath}`);
  if (stat.size > MAX_TEXT_IMPORT_BYTES) throw new Error('文本文件超过 48 MB，无法导入');
  const text = await fs.promises.readFile(filePath, 'utf8');
  return { path: filePath, name: path.basename(filePath), text };
}

async function readWaveformFile(
  filePath: string,
  maxBytes: number,
  purpose: 'waveform' | 'reference',
): Promise<WaveformFile> {
  const resolved = path.resolve(filePath);
  const fileLabel = purpose === 'reference' ? '参考 VCD 文件' : '波形文件';
  const stat = await fs.promises.stat(resolved).catch(() => null);
  if (!stat || !stat.isFile()) throw new Error(`${fileLabel}不存在：${resolved}`);
  const format = detectWaveformFormat(resolved);
  if (stat.size > maxBytes) {
    throw new Error(`${fileLabel}超过 ${Math.round(maxBytes / 1024 / 1024)} MB，无法加载`);
  }
  if (format === 'vcd') {
    const text = await fs.promises.readFile(resolved, 'utf8');
    return { path: resolved, name: path.basename(resolved), text, format };
  }
  const spec = waveformConverterForFormat(format);
  const tc = toolchain();
  const converter = tc.waveformConverters[format as ConvertedWaveformFormat];
  if (!spec || !converter) {
    throw new Error(
      `未找到 ${spec?.tool ?? format} 波形转换工具，无法读取 ${format.toUpperCase()} 文件。` +
      '请确认已安装 OSS CAD Suite 或将该工具加入 PATH',
    );
  }
  let text: string;
  try {
    text = await convertWaveformToVcd(resolved, format, converter, {
      maxOutputBytes: maxBytes,
      timeoutMs: WAVEFORM_CONVERT_TIMEOUT_MS,
    });
  } catch (error) {
    const prefix = purpose === 'reference' ? '参考 VCD 转换失败' : '波形转换失败';
    throw new Error(`${prefix}：${(error as Error).message}`);
  }
  return { path: resolved, name: path.basename(resolved), text, format };
}

async function readReferenceVcdFile(filePath: string): Promise<ReferenceVcdFile> {
  return readWaveformFile(filePath, MAX_REFERENCE_VCD_BYTES, 'reference');
}

function registerIpc(): void {
  const handle = (channel: string, fn: (event: Electron.IpcMainInvokeEvent, ...args: any[]) => any) => {
    ipcMain.handle(channel, (event, ...args) => {
      const url = event.senderFrame?.url ?? '';
      if (!url.startsWith('ivstudio://app/')) throw new Error('未授权的 IPC 调用来源');
      return fn(event, ...args);
    });
  };

  handle('app:info', (): AppInfo => {
    const tc = toolchain();
    return { version: app.getVersion(), platform: process.platform, toolchain: tc };
  });

  handle('app:recentProjects', (): string[] => {
    const settings = readSettings();
    const list = settings.recentProjects ?? [];
    const existing = list.filter(item => {
      try { return fs.statSync(item).isDirectory(); } catch { return false; }
    });
    if (existing.length !== list.length) {
      settings.recentProjects = existing;
      writeSettings(settings);
    }
    return existing;
  });

  handle('project:openDialog', async (): Promise<ProjectData | null> => {
    const result = await dialog.showOpenDialog(mainWindow ?? undefined as any, {
      title: '打开项目目录',
      properties: ['openDirectory'],
    });
    if (result.canceled || !result.filePaths.length) return null;
    return openProjectPath(result.filePaths[0]);
  });

  handle('project:open', (event, target: string): Promise<ProjectData> => openProjectPath(target));

  handle('project:last', async (): Promise<ProjectData | null> => {
    // IVSTUDIO_PROJECT is a development/testing convenience to open a
    // project directory on startup without going through the file dialog.
    const last = process.env.IVSTUDIO_PROJECT || readSettings().lastProject;
    if (!last) return null;
    try {
      return await openProjectPath(last);
    } catch {
      return null;
    }
  });

  handle('project:refresh', (): Promise<ProjectData> => reloadCurrentProject());

  handle('project:selectDirectory', async (): Promise<string | null> => {
    const options: Electron.OpenDialogOptions = {
      title: '选择项目目录',
      properties: ['openDirectory', 'createDirectory'],
    };
    const result = mainWindow
      ? await dialog.showOpenDialog(mainWindow, options)
      : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths.length) return null;
    return path.resolve(result.filePaths[0]);
  });

  handle('project:create', async (event, req: CreateProjectRequest): Promise<CreateProjectResponse> => {
    try {
      const result = await scaffoldProject(req?.directory ?? '', {
        name: req?.name,
        template: req?.template,
        top: req?.top,
        force: req?.force === true,
      });
      const project = await openProjectPath(result.directory);
      return { ok: true, project };
    } catch (error) {
      if (error instanceof NonEmptyDirectoryError) {
        return {
          ok: false,
          needsConfirm: true,
          error: error.message,
          existing: error.entries.slice(0, 12),
        };
      }
      return { ok: false, error: (error as Error).message };
    }
  });

  handle('project:readFile', async (event, relPath: string): Promise<string> => {
    const project = ensureProject();
    return readProjectFile(project.root, relPath);
  });

  handle('project:readFileOptional', async (event, relPath: string): Promise<string | null> => {
    const project = ensureProject();
    try {
      return await readProjectFile(project.root, relPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
  });

  handle('project:writeFile', async (event, relPath: string, text: string): Promise<void> => {
    const project = ensureProject();
    await writeProjectFile(project.root, relPath, text);
  });

  handle('project:saveConfig', async (event, config: ProjectConfig): Promise<ProjectData> => {
    const project = ensureProject();
    const updated = await saveProjectConfig(project.root, config, project.verilogFiles, project.modules);
    currentProject = updated;
    return updated;
  });

  handle('project:createFile', async (event, relPath: string, text?: string): Promise<ProjectData> => {
    const project = ensureProject();
    ensureProjectIdleForMutation();
    await createProjectFile(project.root, relPath, text ?? '');
    return reloadCurrentProject();
  });

  handle('project:renamePath', async (event, oldRelPath: string, newRelPath: string): Promise<ProjectData> => {
    const project = ensureProject();
    ensureProjectIdleForMutation();
    await renameProjectPath(project.root, oldRelPath, newRelPath);
    await disposeSession();
    const updated = await loadProject(project.root);
    currentProject = updated;
    return updated;
  });

  handle('project:movePath', async (event, relPath: string, targetDir: string): Promise<ProjectData> => {
    const project = ensureProject();
    ensureProjectIdleForMutation();
    await moveProjectPath(project.root, relPath, targetDir ?? '');
    await disposeSession();
    const updated = await loadProject(project.root);
    currentProject = updated;
    return updated;
  });

  handle('project:deletePath', async (event, relPath: string): Promise<ProjectData> => {
    const project = ensureProject();
    ensureProjectIdleForMutation();
    await deleteProjectPath(project.root, relPath);
    await disposeSession();
    const updated = await loadProject(project.root);
    currentProject = updated;
    return updated;
  });

  handle('compile:check', async (event, buffers: BufferInput[]): Promise<CompileResult> => {
    const project = ensureProject();
    const tc = toolchain();
    if (!tc.iverilog) {
      return { ok: false, diagnostics: [], log: '未找到 iverilog，请先构建补丁版 Icarus Verilog（npm run ivdbg:build）。' };
    }
    try {
      return await checkProject({
        iverilogPath: tc.iverilog,
        projectRoot: project.root,
        config: project.config,
        verilogFiles: project.verilogFiles,
        buffers: buffers ?? [],
      });
    } catch (error) {
      return { ok: false, diagnostics: [], log: `编译检查失败：${(error as Error).message}\n` };
    }
  });

  handle('sim:start', async (event, req: StartSimRequest): Promise<StartSimResult> => {
    const project = ensureProject();
    const tc = toolchain();
    await disposeSession();
    let created: SimSession;
    created = new SimSession(
      project, tc.iverilog, tc.vvp,
      (ev) => { if (session === created) sendSimEvent(ev); },
      req.breakpoints ?? [],
      req.watchpoints ?? [],
    );
    session = created;
    return created.start({
      buffers: req.buffers ?? [],
      breakpoints: req.breakpoints ?? [],
      watchpoints: req.watchpoints ?? [],
      extraSources: req.extraSources,
      topOverride: req.topOverride,
    });
  });

  handle('sim:stop', async (): Promise<void> => {
    if (session) await session.stop();
  });

  handle('sim:pause', (): void => {
    session?.pause();
  });

  handle('sim:continue', async (): Promise<void> => {
    await session?.continueRun();
  });

  handle('sim:step', async (event, mode?: string): Promise<void> => {
    if (mode === 'over') await session?.stepOver();
    else if (mode === 'out') await session?.stepOut();
    else await session?.step();
  });

  handle('sim:stepCycle', async (event, signal: string, edge?: 'posedge' | 'negedge' | 'any', count?: number): Promise<void> => {
    await session?.stepCycle(signal, edge ?? 'posedge', count ?? 1);
  });

  handle('sim:callStack', async (): Promise<CallStackFrame[]> => {
    return session ? session.getCallStack() : [];
  });

  handle('sim:setBreakpoints', async (event, breakpoints: BreakpointInput[]): Promise<void> => {
    if (session) await session.setBreakpoints(breakpoints ?? []);
  });

  handle('sim:setWatchpoints', async (event, watchpoints: WatchpointInput[]): Promise<void> => {
    if (session) await session.setWatchpoints(watchpoints ?? []);
  });

  handle('sim:getTree', (): SimTree | null => session?.getTree() ?? null);

  handle('sim:getValues', async (event, names: string[]): Promise<Record<string, string | null>> => {
    if (!session) {
      const out: Record<string, string | null> = {};
      for (const name of names ?? []) out[name] = null;
      return out;
    }
    return session.getValues(names ?? []);
  });

  handle('sim:setSignal', async (event, mode: 'force' | 'deposit', name: string, bits: string): Promise<SignalResult> => {
    if (!session) return { ok: false, error: '没有正在进行的仿真' };
    return session.setSignal(mode, name, bits);
  });

  handle('sim:releaseSignal', async (event, name: string): Promise<SignalResult> => {
    if (!session) return { ok: false, error: '没有正在进行的仿真' };
    return session.releaseSignal(name);
  });

  handle('sim:readVcd', async (event, offset: number): Promise<VcdChunk> => {
    if (!session) return { text: '', offset, eof: true };
    return session.readVcd(Number.isFinite(offset) ? offset : 0);
  });

  handle('sim:input', (event, text: string): void => {
    session?.writeInput(typeof text === 'string' ? text : '');
  });

  handle('dialog:saveFile', async (event, req: SaveFileRequest): Promise<string | null> => {
    const options: Electron.SaveDialogOptions = {
      title: req?.title || '保存文件',
      defaultPath: req?.defaultPath,
      filters: Array.isArray(req?.filters) ? req.filters : undefined,
    };
    const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options);
    if (result.canceled || !result.filePath) return null;
    if (typeof req?.dataBase64 === 'string') {
      await writeFile(result.filePath, Buffer.from(req.dataBase64, 'base64'));
    } else if (typeof req?.text === 'string') {
      await writeFile(result.filePath, req.text, 'utf8');
    } else {
      await writeFile(result.filePath, '');
    }
    return result.filePath;
  });

  handle('dialog:openTextFile', async (event, req?: OpenTextFileRequest): Promise<TextFile | null> => {
    const filters = Array.isArray(req?.filters) && req!.filters.length
      ? req!.filters
        .filter(item => item && typeof item.name === 'string' && Array.isArray(item.extensions))
        .map(item => ({ name: item.name, extensions: item.extensions.filter(ext => typeof ext === 'string') }))
      : [{ name: '所有文件', extensions: ['*'] }];
    const options: Electron.OpenDialogOptions = {
      title: typeof req?.title === 'string' && req.title.trim() ? req.title : '选择文本文件',
      properties: ['openFile'],
      filters,
    };
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths.length) return null;
    const filePath = targetTextPath(result.filePaths[0]);
    return readTextFileForImport(filePath);
  });

  handle('dialog:openWaveformFile', async (): Promise<WaveformFile | null> => {
    const options: Electron.OpenDialogOptions = {
      title: '打开波形文件',
      properties: ['openFile'],
      filters: WAVEFORM_FILE_FILTERS,
    };
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths.length) return null;
    return readWaveformFile(result.filePaths[0], MAX_WAVEFORM_FILE_BYTES, 'waveform');
  });

  handle('dialog:openReferenceVcd', async (): Promise<ReferenceVcdFile | null> => {
    const options: Electron.OpenDialogOptions = {
      title: '选择参考波形文件（VCD/FST/LXT/LXT2/VZT）',
      properties: ['openFile'],
      filters: WAVEFORM_FILE_FILTERS,
    };
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options);
    if (result.canceled || !result.filePaths.length) return null;
    return readReferenceVcdFile(result.filePaths[0]);
  });

  handle('reference:readVcd', async (event, filePath: string): Promise<ReferenceVcdFile> => {
    if (typeof filePath !== 'string' || !filePath.trim()) throw new Error('参考 VCD 路径为空');
    return readReferenceVcdFile(filePath.trim());
  });

  handle('stimulus:ports', async (event, req: {
    buffers: BufferInput[]; top: string;
    params?: Record<string, string>; parameterOverrides?: Record<string, string>;
  }): Promise<PortInfo[]> => {
    const project = ensureProject();
    const tc = toolchain();
    if (!tc.iverilog || !tc.vvp) throw new Error('未找到 Icarus Verilog，无法读取模块端口');
    if (!tc.patched) throw new Error('需要带调试补丁的 vvp 才能读取模块端口，请先运行 npm run ivdbg:build');
    return extractTopPorts({
      iverilogPath: tc.iverilog,
      vvpPath: tc.vvp,
      projectRoot: project.root,
      config: project.config,
      verilogFiles: project.verilogFiles,
      top: req?.top ?? '',
      buffers: req?.buffers ?? [],
      params: req?.params ?? req?.parameterOverrides,
    });
  });

  handle('stimulus:regression', async (event, req?: string[] | { files?: string[] }): Promise<RegressionResult> => {
    const project = ensureProject();
    const tc = toolchain();
    if (!tc.iverilog || !tc.vvp) throw new Error('未找到 Icarus Verilog，无法运行激励回归');
    if (!tc.patched) throw new Error('需要带调试补丁的 vvp 才能运行激励回归，请先运行 npm run ivdbg:build');
    const files = Array.isArray(req) ? req : req?.files;
    return runStimulusRegression(project, tc.iverilog, tc.vvp, files);
  });

  handle('stimulus:listChecks', async () => {
    const project = ensureProject();
    return listStimulusChecks(project.root);
  });

  handle('lint:run', async (event, buffers: BufferInput[]): Promise<LintResult> => {
    const project = ensureProject();
    const tc = toolchain();
    try {
      return await runSlangLint(project, tc.slang, buffers ?? []);
    } catch (error) {
      return { ok: false, diagnostics: [], log: '', error: `slang 检查失败：${(error as Error).message}` };
    }
  });

  handle('verible:lint', async (event, buffers: BufferInput[]): Promise<LintResult> => {
    const project = ensureProject();
    const tc = toolchain();
    try {
      return await runVeribleLint(project, tc.veribleLint ?? '', buffers ?? []);
    } catch (error) {
      return { ok: false, diagnostics: [], log: '', error: `Verible 样式检查失败：${(error as Error).message}` };
    }
  });

  handle('verible:format', async (event, req: VeribleFormatRequest): Promise<VeribleFormatResult> => {
    const tc = toolchain();
    const config = currentProject?.config;
    try {
      return await formatVeribleSource(tc.veribleFormat ?? '', {
        text: typeof req?.text === 'string' ? req.text : '',
        file: typeof req?.file === 'string' ? req.file : undefined,
        lineRange: req?.lineRange,
        args: typeof req?.args === 'string' ? req.args : undefined,
      }, { formatConfig: config?.formatter });
    } catch (error) {
      return { ok: false, error: `Verible 格式化失败：${(error as Error).message}` };
    }
  });

  handle('synth:run', async (event, req: SynthRequest): Promise<SynthResult> => {
    const project = ensureProject();
    const tc = toolchain();
    try {
      return await runSynthesis(project, tc.yosys, {
        buffers: req?.buffers ?? [],
        template: req?.template ?? project.config.synthesis.template,
        script: req?.script ?? '',
        top: req?.top ?? '',
      });
    } catch (error) {
      return { ok: false, log: '', diagnostics: [], error: `综合失败：${(error as Error).message}` };
    }
  });
}

app.setName('VeriLoom');
if (process.platform === 'win32') app.setAppUserModelId('com.veriloom.studio');

function openWorkbench(): void {
  Menu.setApplicationMenu(null);
  protocol.handle('ivstudio', (request) => {
    try {
      const url = new URL(request.url);
      if (url.hostname !== 'app') return new Response('Not found', { status: 404 });
      const rel = decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const dist = path.resolve(__dirname);
      const file = path.resolve(dist, rel || 'index.html');
      if (file !== dist && !file.startsWith(dist + path.sep)) return new Response('Not found', { status: 404 });
      return net.fetch(pathToFileURL(file).href);
    } catch {
      return new Response('Bad request', { status: 400 });
    }
  });

  const iconFile = process.platform === 'win32' ? 'icon.ico' : 'icon.png';
  const window = new BrowserWindow({
    width: 1500,
    height: 960,
    minWidth: 1100,
    minHeight: 680,
    backgroundColor: '#0e131a',
    title: '织芯 VeriLoom',
    icon: path.join(__dirname, iconFile),
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
    },
  });
  mainWindow = window;
  window.on('closed', () => { mainWindow = undefined; });
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.on('will-navigate', event => event.preventDefault());
  registerIpc();
  void window.loadURL('ivstudio://app/index.html');
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    openWorkbench();
    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) openWorkbench();
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    // Best effort cleanup; vvp children are killed by dispose().
    if (session) { void session.dispose(); session = undefined; }
  });
}
