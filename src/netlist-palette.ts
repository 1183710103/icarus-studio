import type { NetlistPalette } from './app/protocol';

/** Default colors intentionally match the original stylesheet palette. */
export const DEFAULT_NETLIST_PALETTE: NetlistPalette = {
  logic0: '#638ba4',
  logic1: '#5ae9bd',
  logicX: '#f3b966',
  logicZ: '#bd9df7',
  cellStroke: '#445368',
  cellFill: '#1c2633',
  inputStroke: '#5b8fb2',
  inputFill: '#1b374d',
  outputStroke: '#bb8b56',
  outputFill: '#4a3220',
  inoutStroke: '#5c9c90',
  inoutFill: '#203d38',
  busOutline: '#d4dbea',
  background: '#121820',
  critical: '#ff73b5',
  waveBackground: '#101823',
};

export interface PalettePreset {
  id: string;
  label: string;
  palette: NetlistPalette;
}

export const NETLIST_PALETTE_PRESETS: PalettePreset[] = [
  { id: 'default', label: '默认（暗夜青绿）', palette: DEFAULT_NETLIST_PALETTE },
  {
    id: 'high-contrast',
    label: '高对比度',
    palette: {
      logic0: '#86a9c4', logic1: '#6fffe0', logicX: '#ffd166', logicZ: '#d8b4fe',
      cellStroke: '#9fb4cc', cellFill: '#131c28',
      inputStroke: '#7cc4ff', inputFill: '#12314a',
      outputStroke: '#ffb86b', outputFill: '#4a2a10',
      inoutStroke: '#6de0cf', inoutFill: '#123b37',
      busOutline: '#f1f5fb', background: '#080c11', critical: '#ff4fa3', waveBackground: '#0b1118',
    },
  },
  {
    id: 'classic-blue',
    label: '经典蓝调',
    palette: {
      logic0: '#6f9fc8', logic1: '#7ad7ff', logicX: '#ffc857', logicZ: '#c7a6ff',
      cellStroke: '#4f6580', cellFill: '#1a2638',
      inputStroke: '#5794c9', inputFill: '#17324f',
      outputStroke: '#c98a4b', outputFill: '#4b301b',
      inoutStroke: '#5f9eaa', inoutFill: '#1c3a42',
      busOutline: '#cbd9ee', background: '#111a27', critical: '#ff7aa8', waveBackground: '#101a28',
    },
  },
  {
    id: 'warm',
    label: '暖色琥珀',
    palette: {
      logic0: '#b58e63', logic1: '#ffd27a', logicX: '#ff9f6e', logicZ: '#e2a8ff',
      cellStroke: '#6b5542', cellFill: '#2a2119',
      inputStroke: '#d29a5d', inputFill: '#3d2a17',
      outputStroke: '#e2705c', outputFill: '#46201b',
      inoutStroke: '#d0aa71', inoutFill: '#3c2f1c',
      busOutline: '#f0dfca', background: '#1a1511', critical: '#ff5c8a', waveBackground: '#171310',
    },
  },
];

export const NETLIST_PALETTE_FIELDS: { key: keyof NetlistPalette; label: string }[] = [
  { key: 'logic0', label: '导线 / 数值 0' },
  { key: 'logic1', label: '导线 / 数值 1' },
  { key: 'logicX', label: '导线 / 数值 X' },
  { key: 'logicZ', label: '导线 / 数值 Z' },
  { key: 'inputStroke', label: '输入端口描边' },
  { key: 'inputFill', label: '输入端口填充' },
  { key: 'outputStroke', label: '输出端口描边' },
  { key: 'outputFill', label: '输出端口填充' },
  { key: 'inoutStroke', label: '双向端口描边' },
  { key: 'inoutFill', label: '双向端口填充' },
  { key: 'cellStroke', label: '单元描边' },
  { key: 'cellFill', label: '单元填充' },
  { key: 'busOutline', label: '总线外轮廓' },
  { key: 'background', label: '原理图背景' },
  { key: 'critical', label: '关键路径高亮' },
  { key: 'waveBackground', label: 'QIS 波形背景' },
];

function normalizeColor(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const raw = value.trim().toLowerCase();
  if (/^#[0-9a-f]{6}$/.test(raw)) return raw;
  if (/^#[0-9a-f]{3}$/.test(raw)) {
    return '#' + [...raw.slice(1)].map(ch => ch + ch).join('');
  }
  return fallback;
}

/** Merge partial/untrusted project config into a complete valid palette. */
export function normalizeNetlistPalette(raw: unknown): NetlistPalette {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw)
    ? raw as Record<string, unknown> : {};
  const out = { ...DEFAULT_NETLIST_PALETTE };
  for (const field of NETLIST_PALETTE_FIELDS) {
    out[field.key] = normalizeColor(input[field.key], DEFAULT_NETLIST_PALETTE[field.key]);
  }
  return out;
}

export function findPalettePreset(palette: NetlistPalette): string {
  const normalized = normalizeNetlistPalette(palette);
  return NETLIST_PALETTE_PRESETS.find(preset =>
    NETLIST_PALETTE_FIELDS.every(field => normalizeNetlistPalette(preset.palette)[field.key] === normalized[field.key]),
  )?.id ?? 'custom';
}
