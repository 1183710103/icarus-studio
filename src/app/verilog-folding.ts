/*
 * Best-effort Verilog-2005 code folding ranges for Monaco.
 * Uses the tolerant project lexer so comments/strings never produce bogus
 * ranges, and ignores tokens on compiler directive lines (`define etc.).
 */
import { lexVerilog } from './verilog-index';

export interface VerilogFoldingRange {
  /** 1-based first line (opening keyword line). */
  start: number;
  /** 1-based last line (matching closing keyword line). */
  end: number;
}

type BlockKind = 'module' | 'begin' | 'case' | 'function' | 'task' | 'generate' | 'fork';

interface OpenBlock {
  kind: BlockKind;
  start: number;
}

const OPEN_KEYWORDS: Record<string, BlockKind> = {
  module: 'module',
  macromodule: 'module',
  begin: 'begin',
  case: 'case',
  casex: 'case',
  casez: 'case',
  function: 'function',
  task: 'task',
  generate: 'generate',
  fork: 'fork',
};

const CLOSE_KEYWORDS: Record<string, BlockKind> = {
  endmodule: 'module',
  end: 'begin',
  endcase: 'case',
  endfunction: 'function',
  endtask: 'task',
  endgenerate: 'generate',
  join: 'fork',
};

function directiveLines(text: string): Set<number> {
  const ignored = new Set<number>();
  const lines = text.split(/\r?\n/);
  let continuing = false;
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1;
    const trimmed = lines[i].trimStart();
    const isDirective = continuing || trimmed.startsWith('`');
    if (isDirective) {
      ignored.add(lineNo);
      continuing = /\\\s*$/.test(lines[i]);
    } else {
      continuing = false;
    }
  }
  return ignored;
}

/**
 * Compute foldable line ranges for module/endmodule, begin/end, case/endcase,
 * function/endfunction, task/endtask, generate/endgenerate (plus fork/join).
 * Returns ranges sorted by start line, outermost first for equal starts.
 */
export function computeVerilogFoldingRanges(text: string): VerilogFoldingRange[] {
  const ranges: VerilogFoldingRange[] = [];
  if (!text) return ranges;
  const tokens = lexVerilog(text);
  const ignored = directiveLines(text);
  const stack: OpenBlock[] = [];
  for (const token of tokens) {
    if (token.kind !== 'keyword') continue;
    if (ignored.has(token.line)) continue;
    const openKind = OPEN_KEYWORDS[token.text];
    if (openKind) {
      stack.push({ kind: openKind, start: token.line });
      continue;
    }
    const closeKind = CLOSE_KEYWORDS[token.text];
    if (!closeKind) continue;
    let matchIndex = -1;
    for (let i = stack.length - 1; i >= 0; i -= 1) {
      if (stack[i].kind === closeKind) { matchIndex = i; break; }
    }
    if (matchIndex < 0) continue;
    const open = stack[matchIndex];
    // Drop the matched opener and any unbalanced inner openers above it.
    stack.length = matchIndex;
    if (token.line > open.start) {
      ranges.push({ start: open.start, end: token.line });
    }
  }
  ranges.sort((a, b) => a.start - b.start || b.end - a.end);
  return ranges;
}
