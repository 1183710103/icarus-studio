/*
 * Electron preload: exposes the typed IPC API as window.ivstudio.
 * Keep runtime imports limited to electron so it works in a sandboxed preload.
 */
import { contextBridge, ipcRenderer } from 'electron';
import type { IpcApi, SimEvent } from './protocol';

const api: IpcApi = {
  appInfo: () => ipcRenderer.invoke('app:info'),
  recentProjects: () => ipcRenderer.invoke('app:recentProjects'),
  openProjectDialog: () => ipcRenderer.invoke('project:openDialog'),
  openProject: (root) => ipcRenderer.invoke('project:open', root),
  lastProject: () => ipcRenderer.invoke('project:last'),
  refreshProject: () => ipcRenderer.invoke('project:refresh'),
  selectProjectDirectory: () => ipcRenderer.invoke('project:selectDirectory'),
  createProject: (req) => ipcRenderer.invoke('project:create', req),
  readFile: (relPath) => ipcRenderer.invoke('project:readFile', relPath),
  readFileOptional: (relPath) => ipcRenderer.invoke('project:readFileOptional', relPath),
  writeFile: (relPath, text) => ipcRenderer.invoke('project:writeFile', relPath, text),
  saveConfig: (config) => ipcRenderer.invoke('project:saveConfig', config),
  createFile: (relPath, text) => ipcRenderer.invoke('project:createFile', relPath, text),
  renamePath: (oldRelPath, newRelPath) => ipcRenderer.invoke('project:renamePath', oldRelPath, newRelPath),
  movePath: (relPath, targetDir) => ipcRenderer.invoke('project:movePath', relPath, targetDir),
  deletePath: (relPath) => ipcRenderer.invoke('project:deletePath', relPath),
  check: (buffers) => ipcRenderer.invoke('compile:check', buffers),
  startSim: (req) => ipcRenderer.invoke('sim:start', req),
  stopSim: () => ipcRenderer.invoke('sim:stop'),
  pauseSim: () => ipcRenderer.invoke('sim:pause'),
  continueSim: () => ipcRenderer.invoke('sim:continue'),
  stepSim: (mode) => ipcRenderer.invoke('sim:step', mode),
  stepCycle: (signal, edge, count) => ipcRenderer.invoke('sim:stepCycle', signal, edge, count),
  getCallStack: () => ipcRenderer.invoke('sim:callStack'),
  setBreakpoints: (breakpoints) => ipcRenderer.invoke('sim:setBreakpoints', breakpoints),
  setWatchpoints: (watchpoints) => ipcRenderer.invoke('sim:setWatchpoints', watchpoints),
  getTree: () => ipcRenderer.invoke('sim:getTree'),
  getValues: (names) => ipcRenderer.invoke('sim:getValues', names),
  setSignal: (mode, name, bits) => ipcRenderer.invoke('sim:setSignal', mode, name, bits),
  releaseSignal: (name) => ipcRenderer.invoke('sim:releaseSignal', name),
  readVcd: (offset) => ipcRenderer.invoke('sim:readVcd', offset),
  inputSim: (text) => ipcRenderer.invoke('sim:input', text),
  runSynth: (req) => ipcRenderer.invoke('synth:run', req),
  runLint: (buffers) => ipcRenderer.invoke('lint:run', buffers),
  runVeribleLint: (buffers) => ipcRenderer.invoke('verible:lint', buffers),
  formatVerible: (req) => ipcRenderer.invoke('verible:format', req),
  extractPorts: (req) => ipcRenderer.invoke('stimulus:ports', req),
  runStimulusRegression: (files) => ipcRenderer.invoke('stimulus:regression', files ?? []),
  listStimulusChecks: () => ipcRenderer.invoke('stimulus:listChecks'),
  saveFile: (req) => ipcRenderer.invoke('dialog:saveFile', req),
  openTextFile: (req) => ipcRenderer.invoke('dialog:openTextFile', req),
  openWaveformFile: () => ipcRenderer.invoke('dialog:openWaveformFile'),
  openReferenceVcd: () => ipcRenderer.invoke('dialog:openReferenceVcd'),
  readReferenceVcd: (filePath) => ipcRenderer.invoke('reference:readVcd', filePath),
  onSimEvent: (callback: (event: SimEvent) => void) => {
    const listener = (_event: unknown, event: SimEvent) => callback(event);
    ipcRenderer.on('sim:event', listener);
    return () => { ipcRenderer.removeListener('sim:event', listener); };
  },
};

contextBridge.exposeInMainWorld('ivstudio', api);
