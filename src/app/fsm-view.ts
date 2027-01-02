/*
 * Pure layout and SVG markup generation for FSM state diagrams.
 * No DOM dependency so layout can be unit-tested under Node.
 */
import type { FsmMachine, FsmState, FsmTransition } from './fsm';

export interface FsmDiagramNode {
  name: string;
  encoding: string;
  reset: boolean;
  cx: number;
  cy: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface FsmDiagramEdge {
  from: string;
  to: string;
  condition: string;
  sourceLine: number;
  path: string;
  labelX: number;
  labelY: number;
  selfLoop: boolean;
}

export interface FsmDiagramLayout {
  width: number;
  height: number;
  nodes: FsmDiagramNode[];
  edges: FsmDiagramEdge[];
}

export interface FsmDiagramRender {
  inner: string;
  width: number;
  height: number;
  layout: FsmDiagramLayout;
}

export const FSM_NODE_WIDTH = 152;
export const FSM_NODE_HEIGHT = 54;
const FSM_PADDING = 96;

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(1, max - 1))}…`;
}

function edgeDisplayCondition(condition: string): string {
  if (!condition) return '无条件';
  if (condition === 'default') return '默认';
  return condition;
}

function orderedStates(machine: FsmMachine): FsmState[] {
  const reset = machine.states.filter(s => s.reset);
  const rest = machine.states.filter(s => !s.reset);
  return [...reset, ...rest];
}

export function layoutFsmDiagram(machine: FsmMachine): FsmDiagramLayout {
  const states = orderedStates(machine);
  const n = states.length;
  const nodeW = FSM_NODE_WIDTH;
  const nodeH = FSM_NODE_HEIGHT;
  const nodes: FsmDiagramNode[] = [];
  let width = 420;
  let height = 300;

  if (n === 1) {
    width = 420;
    height = 300;
    nodes.push({
      name: states[0].name,
      encoding: states[0].encoding,
      reset: states[0].reset,
      cx: width / 2,
      cy: height / 2 + 12,
      x: width / 2 - nodeW / 2,
      y: height / 2 + 12 - nodeH / 2,
      width: nodeW,
      height: nodeH,
    });
  } else if (n > 1 && n <= 8) {
    const radius = n === 2 ? 130 : Math.min(330, 118 + n * 24);
    width = 2 * (FSM_PADDING + radius + nodeW / 2);
    height = 2 * (FSM_PADDING + radius + nodeH / 2);
    const cx0 = width / 2;
    const cy0 = height / 2 + 6;
    for (let i = 0; i < n; i++) {
      const angle = -Math.PI / 2 + (i * Math.PI * 2) / n;
      const cx = cx0 + Math.cos(angle) * radius;
      const cy = cy0 + Math.sin(angle) * radius;
      nodes.push({
        name: states[i].name,
        encoding: states[i].encoding,
        reset: states[i].reset,
        cx,
        cy,
        x: cx - nodeW / 2,
        y: cy - nodeH / 2,
        width: nodeW,
        height: nodeH,
      });
    }
  } else if (n > 8) {
    const cols = Math.ceil(Math.sqrt(n * 1.5));
    const rows = Math.ceil(n / cols);
    const gapX = 84;
    const gapY = 108;
    const contentW = cols * nodeW + (cols - 1) * gapX;
    const contentH = rows * nodeH + (rows - 1) * gapY;
    width = contentW + FSM_PADDING * 2;
    height = contentH + FSM_PADDING * 2;
    for (let i = 0; i < n; i++) {
      const row = Math.floor(i / cols);
      const col = i % cols;
      const inRow = Math.min(cols, n - row * cols);
      const rowWidth = inRow * nodeW + (inRow - 1) * gapX;
      const startX = (width - rowWidth) / 2;
      const cx = startX + col * (nodeW + gapX) + nodeW / 2;
      const cy = FSM_PADDING + nodeH / 2 + row * (nodeH + gapY);
      nodes.push({
        name: states[i].name,
        encoding: states[i].encoding,
        reset: states[i].reset,
        cx,
        cy,
        x: cx - nodeW / 2,
        y: cy - nodeH / 2,
        width: nodeW,
        height: nodeH,
      });
    }
  }

  const nodeByName = new Map<string, FsmDiagramNode>();
  for (const node of nodes) nodeByName.set(node.name, node);

  // Group transitions per ordered (from, to) pair.
  type Pair = { from: string; to: string; list: FsmTransition[] };
  const pairs = new Map<string, Pair>();
  for (const state of states) {
    for (const tr of state.transitions) {
      if (!nodeByName.has(tr.to)) continue;
      const key = `${state.name}\u0000${tr.to}`;
      let pair = pairs.get(key);
      if (!pair) {
        pair = { from: state.name, to: tr.to, list: [] };
        pairs.set(key, pair);
      }
      pair.list.push(tr);
    }
  }

  const edges: FsmDiagramEdge[] = [];
  for (const pair of pairs.values()) {
    const a = nodeByName.get(pair.from)!;
    const b = nodeByName.get(pair.to)!;
    const selfLoop = pair.from === pair.to;
    if (selfLoop) {
      const count = pair.list.length;
      pair.list.forEach((tr, k) => {
        const spread = (k - (count - 1) / 2) * 26;
        const baseLift = 42 + k * 26;
        const x1 = a.x + a.width * 0.35 + spread * 0.35;
        const x2 = a.x + a.width * 0.65 + spread * 0.35;
        const top = a.y;
        const c1x = x1 - 26 - k * 8;
        const c2x = x2 + 26 + k * 8;
        const ctrlY = top - baseLift * 1.35;
        const path = `M ${x1.toFixed(1)} ${top.toFixed(1)} C ${c1x.toFixed(1)} ${ctrlY.toFixed(1)}, ${c2x.toFixed(1)} ${ctrlY.toFixed(1)}, ${x2.toFixed(1)} ${top.toFixed(1)}`;
        edges.push({
          from: pair.from,
          to: pair.to,
          condition: tr.condition,
          sourceLine: tr.sourceLine,
          path,
          labelX: a.cx + spread * 0.4,
          labelY: top - baseLift - 12,
          selfLoop: true,
        });
      });
      continue;
    }
    const reverseKey = `${pair.to}\u0000${pair.from}`;
    const reverseExists = pairs.has(reverseKey);
    const count = pair.list.length;
    const dx = b.cx - a.cx;
    const dy = b.cy - a.cy;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;
    pair.list.forEach((tr, k) => {
      const baseOffset = reverseExists ? 32 : 0;
      const offset = baseOffset + (k - (count - 1) / 2) * 30;
      const mx = (a.cx + b.cx) / 2;
      const my = (a.cy + b.cy) / 2;
      const ctrlX = mx + nx * offset;
      const ctrlY = my + ny * offset;
      const start = rectBoundary(a, ctrlX, ctrlY);
      const end = rectBoundary(b, ctrlX, ctrlY);
      const path = `M ${start.x.toFixed(1)} ${start.y.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${end.x.toFixed(1)} ${end.y.toFixed(1)}`;
      // Quadratic midpoint.
      const labelX = 0.25 * start.x + 0.5 * ctrlX + 0.25 * end.x;
      const labelY = 0.25 * start.y + 0.5 * ctrlY + 0.25 * end.y;
      edges.push({
        from: pair.from,
        to: pair.to,
        condition: tr.condition,
        sourceLine: tr.sourceLine,
        path,
        labelX,
        labelY,
        selfLoop: false,
      });
    });
  }

  return { width: Math.ceil(width), height: Math.ceil(height), nodes, edges };
}

function rectBoundary(node: FsmDiagramNode, towardX: number, towardY: number): { x: number; y: number } {
  const dx = towardX - node.cx;
  const dy = towardY - node.cy;
  if (!dx && !dy) return { x: node.cx, y: node.cy };
  const hw = node.width / 2;
  const hh = node.height / 2;
  const scaleX = dx !== 0 ? hw / Math.abs(dx) : Infinity;
  const scaleY = dy !== 0 ? hh / Math.abs(dy) : Infinity;
  const t = Math.min(scaleX, scaleY);
  return { x: node.cx + dx * t, y: node.cy + dy * t };
}

export function fsmDiagramInnerSvg(machine: FsmMachine, layout: FsmDiagramLayout): string {
  const parts: string[] = [];
  parts.push(
    '<defs>'
    + '<marker id="fsm-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto-start-reverse">'
    + '<path d="M 0 0 L 10 5 L 0 10 z" fill="#8fd0ff"></path></marker>'
    + '<marker id="fsm-reset-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7.5" markerHeight="7.5" orient="auto-start-reverse">'
    + '<path d="M 0 0 L 10 5 L 0 10 z" fill="#5ae9bd"></path></marker>'
    + '</defs>',
  );

  // Edge labels are drawn after edges but before nodes so nodes stay readable.
  const edgeParts: string[] = [];
  const labelParts: string[] = [];
  for (const edge of layout.edges) {
    const title = `${edge.from} → ${edge.to} · ${edgeDisplayCondition(edge.condition)} · 行 ${edge.sourceLine}`;
    edgeParts.push(
      `<path class="fsm-edge${edge.selfLoop ? ' self' : ''}" d="${edge.path}" fill="none" marker-end="url(#fsm-arrow)"><title>${escapeXml(title)}</title></path>`,
    );
    const label = truncate(edgeDisplayCondition(edge.condition), 28);
    const fullLabel = edgeDisplayCondition(edge.condition);
    const labelW = Math.max(34, Math.min(220, label.length * 6.6 + 12));
    const lx = edge.labelX;
    const ly = edge.labelY;
    labelParts.push(
      `<g class="fsm-edge-label-group"><title>${escapeXml(fullLabel)}（行 ${edge.sourceLine}）</title>`
      + `<rect class="fsm-edge-label-bg" x="${(lx - labelW / 2).toFixed(1)}" y="${(ly - 9).toFixed(1)}" width="${labelW.toFixed(1)}" height="18" rx="4"></rect>`
      + `<text class="fsm-edge-label" x="${lx.toFixed(1)}" y="${(ly + 4).toFixed(1)}" text-anchor="middle">${escapeXml(label)}</text></g>`,
    );
  }

  const nodeParts: string[] = [];
  for (const node of layout.nodes) {
    const state = machine.states.find(s => s.name === node.name);
    const title = `${node.name}${node.encoding && node.encoding !== '?' ? ` (${node.encoding})` : ''}${node.reset ? ' · 复位状态' : ''}${state?.outputs?.length ? ` · 输出：${state.outputs.join('; ')}` : ''}`;
    const nameText = truncate(node.name, 21);
    const encText = truncate(node.encoding || '?', 24);
    nodeParts.push(
      `<g class="fsm-node${node.reset ? ' reset' : ''}"><title>${escapeXml(title)}</title>`
      + `<rect x="${node.x.toFixed(1)}" y="${node.y.toFixed(1)}" width="${node.width}" height="${node.height}" rx="10"></rect>`
      + `<text class="fsm-node-name" x="${node.cx.toFixed(1)}" y="${(node.cy - 3).toFixed(1)}" text-anchor="middle">${escapeXml(nameText)}</text>`
      + `<text class="fsm-node-enc" x="${node.cx.toFixed(1)}" y="${(node.cy + 15).toFixed(1)}" text-anchor="middle">${escapeXml(encText)}</text>`
      + (node.reset ? `<text class="fsm-node-reset-badge" x="${(node.cx + node.width / 2 - 10).toFixed(1)}" y="${(node.y + 14).toFixed(1)}" text-anchor="end">复位</text>` : '')
      + '</g>',
    );
  }

  // Reset entry marker (arrow from the left into the reset state).
  const resetNodes = layout.nodes.filter(n => n.reset);
  const resetParts: string[] = [];
  for (const node of resetNodes) {
    const y = node.cy;
    const startX = node.x - 46;
    const endX = node.x - 3;
    resetParts.push(
      `<g class="fsm-reset-marker"><title>复位/初始状态 ${escapeXml(node.name)}</title>`
      + `<path class="fsm-reset-path" d="M ${startX.toFixed(1)} ${y.toFixed(1)} L ${endX.toFixed(1)} ${y.toFixed(1)}" fill="none" marker-end="url(#fsm-reset-arrow)"></path>`
      + `<text class="fsm-reset-label" x="${(startX - 4).toFixed(1)}" y="${(y + 4).toFixed(1)}" text-anchor="end">复位</text></g>`,
    );
  }

  if (!layout.nodes.length) {
    parts.push('<text class="fsm-empty-text" x="24" y="44">未解析到状态节点</text>');
  }
  parts.push(...edgeParts, ...labelParts, ...resetParts, ...nodeParts);
  return parts.join('');
}

export function renderFsmDiagram(machine: FsmMachine): FsmDiagramRender {
  const layout = layoutFsmDiagram(machine);
  return {
    inner: fsmDiagramInnerSvg(machine, layout),
    width: layout.width,
    height: layout.height,
    layout,
  };
}
