/*
 * Extract top-level module ports using Icarus Verilog and the patched vvp
 * debug server (READY state -> TREE -> QUIT). Used by the TB-less stimulus
 * editor to discover port names, directions and widths without parsing
 * Verilog in the renderer.
 */
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { IvdbgConnection } from '../ivdbg-client';
import type { BufferInput, PortInfo, ProjectConfig } from './protocol';
import { compileFileList } from './project';
import { compileInOverlay, createOverlay } from './iverilog';

function getFreePort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(error => error ? reject(error) : resolvePort(port));
    });
  });
}

export interface ExtractPortsOptions {
  iverilogPath: string;
  vvpPath: string;
  projectRoot: string;
  config: ProjectConfig;
  verilogFiles: string[];
  top: string;
  buffers: BufferInput[];
  /** Optional top-module parameter overrides (used to resolve parameterized port widths). */
  params?: Record<string, string>;
  /** Alias for params. */
  parameterOverrides?: Record<string, string>;
}

export async function extractTopPorts(options: ExtractPortsOptions): Promise<PortInfo[]> {
  const top = options.top.trim();
  if (!top) throw new Error('请先选择顶层模块');
  if (!/^[A-Za-z_][A-Za-z0-9_$]*$/.test(top)) throw new Error(`顶层模块名不受支持：${top}`);
  const files = compileFileList(options.config, options.verilogFiles);
  if (!files.length) throw new Error('项目中没有可编译的 .v 文件');
  const overlay = await createOverlay(options.projectRoot, options.buffers);
  let child: ReturnType<typeof spawn> | undefined;
  try {
    const outputPath = path.join(overlay.workDir, 'ports.vvp');
    const compiled = await compileInOverlay({
      iverilogPath: options.iverilogPath,
      projectRoot: options.projectRoot,
      overlay,
      config: options.config,
      files,
      top,
      outputPath,
      parameterOverrides: options.params ?? options.parameterOverrides,
    });
    if (!compiled.ok) {
      const detail = compiled.diagnostics.map(d => `${d.file || '（全局）'}${d.line ? ':' + d.line : ''} ${d.message}`).join('\n');
      throw new Error(`编译顶层模块「${top}」失败${detail ? '：\n' + detail : ''}`);
    }
    const port = await getFreePort();
    const process = spawn(options.vvpPath, ['-d', String(port), outputPath], {
      cwd: overlay.root, stdio: ['ignore', 'ignore', 'pipe'],
    });
    child = process;
    let stderr = '';
    process.stderr?.on('data', (data: Buffer) => { stderr += data.toString('utf8'); });
    let conn: IvdbgConnection;
    try {
      conn = await IvdbgConnection.connect(port, 10_000);
    } catch (error) {
      throw new Error(`无法连接调试服务器以读取端口：${(error as Error).message}${stderr ? '\n' + stderr : ''}`);
    }
    try {
      const tree = await conn.tree();
      const vars = new Map(tree.vars.map(v => [v.name, v]));
      const topName = tree.scopes[0]?.name ?? top;
      let ports = tree.ports.filter(p => p.scope === topName);
      if (!ports.length) ports = tree.ports.filter(p => p.scope === top);
      if (!ports.length) {
        throw new Error(`顶层模块「${top}」没有端口，无法配置激励`);
      }
      return ports.map(p => {
        const variable = vars.get(`${p.scope}.${p.name}`) ?? vars.get(`${topName}.${p.name}`);
        return {
          name: p.name,
          direction: p.direction === 'output' ? 'output' : p.direction === 'inout' ? 'inout' : 'input',
          width: p.width,
          msb: variable?.msb ?? p.width - 1,
          lsb: variable?.lsb ?? 0,
        };
      });
    } finally {
      try { await Promise.race([conn.quit(), new Promise(resolve => setTimeout(resolve, 300))]); } catch { /* ignore */ }
      try { conn.close(); } catch { /* ignore */ }
    }
  } finally {
    if (child && child.exitCode === null) {
      try { child.kill(); } catch { /* ignore */ }
    }
    await overlay.cleanup();
  }
}
