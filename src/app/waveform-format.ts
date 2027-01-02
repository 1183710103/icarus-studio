/*
 * Waveform file format helpers shared by the main process, renderer and tests.
 * Pure TypeScript with no Node/DOM dependencies.
 */

export type WaveformFormat = 'vcd' | 'fst' | 'lxt' | 'lxt2' | 'vzt';
export type ConvertedWaveformFormat = Exclude<WaveformFormat, 'vcd'>;

export type WaveformConverterTool = 'fst2vcd' | 'lxt2vcd' | 'vzt2vcd';

export interface WaveformConverterSpec {
  /** Converter executable name (without OS suffix). */
  tool: WaveformConverterTool;
  /** Arguments passed to the converter; VCD is emitted to stdout. */
  args(filePath: string): string[];
}

const FORMAT_BY_EXTENSION: Record<string, WaveformFormat> = {
  '.vcd': 'vcd',
  '.fst': 'fst',
  '.lxt': 'lxt',
  '.lxt2': 'lxt2',
  '.vzt': 'vzt',
};

export const SUPPORTED_WAVEFORM_EXTENSIONS = ['vcd', 'fst', 'lxt', 'lxt2', 'vzt'];

export const WAVEFORM_FILE_FILTERS: { name: string; extensions: string[] }[] = [
  { name: '波形文件 (VCD/FST/LXT/LXT2/VZT)', extensions: SUPPORTED_WAVEFORM_EXTENSIONS },
  { name: '所有文件', extensions: ['*'] },
];

export function waveformFormatFromPath(filePath: string): WaveformFormat | null {
  const match = /\.([^./\\]+)$/.exec(filePath.trim());
  if (!match) return null;
  return FORMAT_BY_EXTENSION[`.${match[1].toLowerCase()}`] ?? null;
}

export function detectWaveformFormat(filePath: string): WaveformFormat {
  const format = waveformFormatFromPath(filePath);
  if (!format) {
    throw new Error(
      `不支持的波形文件格式：${filePath}（支持 .vcd/.fst/.lxt/.lxt2/.vzt）`,
    );
  }
  return format;
}

export function waveformFormatLabel(format: WaveformFormat): string {
  return format.toUpperCase();
}

export function waveformConverterTool(format: WaveformFormat): WaveformConverterTool | '' {
  if (format === 'fst') return 'fst2vcd';
  if (format === 'lxt' || format === 'lxt2') return 'lxt2vcd';
  if (format === 'vzt') return 'vzt2vcd';
  return '';
}

/**
 * Return the converter executable and arguments for a waveform format.
 * VCD needs no conversion; all converters emit VCD text to stdout.
 */
export function waveformConverterForFormat(format: WaveformFormat): WaveformConverterSpec | null {
  const tool = waveformConverterTool(format);
  if (!tool) return null;
  return { tool, args: (filePath: string) => [filePath] };
}
