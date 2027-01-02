/** Scale limits for the QIS quick simulator and staged schematic rendering. */
export const QIS_MAX_PARTS = 50_000;
export const QIS_MAX_BITS = 400_000;
/** A scope above this many parts is rendered only when requested by the user. */
export const LARGE_SCOPE_RENDER_LIMIT = 1_200;

export interface QisPolicyInput {
  totalParts: number;
  bitCount: number;
}

export interface QisPolicy {
  interactive: boolean;
  reason: string;
  maxParts: number;
  maxBits: number;
}

/** Decide whether QIS should run, with a clear Chinese reason for the UI. */
export function qisInteractivePolicy(input: QisPolicyInput): QisPolicy {
  const parts = Math.max(0, Math.trunc(input.totalParts));
  const bits = Math.max(0, Math.trunc(input.bitCount));
  if (parts > QIS_MAX_PARTS) {
    return {
      interactive: false,
      reason: `图元总数 ${parts} 超过交互仿真上限 ${QIS_MAX_PARTS}`,
      maxParts: QIS_MAX_PARTS,
      maxBits: QIS_MAX_BITS,
    };
  }
  if (bits > QIS_MAX_BITS) {
    return {
      interactive: false,
      reason: `位宽总数 ${bits} 超过交互仿真上限 ${QIS_MAX_BITS}`,
      maxParts: QIS_MAX_PARTS,
      maxBits: QIS_MAX_BITS,
    };
  }
  return {
    interactive: true,
    reason: `图元 ${parts} / 上限 ${QIS_MAX_PARTS}，位 ${bits} / 上限 ${QIS_MAX_BITS}`,
    maxParts: QIS_MAX_PARTS,
    maxBits: QIS_MAX_BITS,
  };
}

export function shouldDeferScopeRender(partCount: number): boolean {
  return Math.max(0, Math.trunc(partCount)) > LARGE_SCOPE_RENDER_LIMIT;
}
