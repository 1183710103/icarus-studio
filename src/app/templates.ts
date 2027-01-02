/*
 * New-project templates (pure, safe to bundle into the renderer).
 * Main-process scaffolding lives in project-scaffold.ts.
 */

export type ProjectTemplateId = 'empty' | 'counter' | 'combinational';

export interface ProjectTemplateInfo {
  id: ProjectTemplateId;
  label: string;
  description: string;
  defaultTop: string;
  supportsTop: boolean;
}

export interface ProjectTemplateFile {
  /** Project-relative POSIX path. */
  path: string;
  content: string;
}

export interface TemplateRenderOptions {
  /** Override the default top-level testbench module for templates that support it. */
  top?: string;
}

export const PROJECT_TEMPLATES: ProjectTemplateInfo[] = [
  {
    id: 'empty',
    label: '空项目',
    description: '仅生成 ivstudio.json，不包含 Verilog 源文件，适合从零开始搭建。',
    defaultTop: '',
    supportsTop: false,
  },
  {
    id: 'counter',
    label: '计数器示例',
    description: '8 位可使能计数器 RTL 与测试平台，可直接运行仿真并观察波形。',
    defaultTop: 'tb_counter',
    supportsTop: true,
  },
  {
    id: 'combinational',
    label: '组合逻辑示例',
    description: '4 位选择与/或运算的组合逻辑与测试平台，适合练习综合与原理图查看。',
    defaultTop: 'tb_comb_logic',
    supportsTop: true,
  },
];

const IDENTIFIER_RE = /^[A-Za-z_][A-Za-z0-9_$]*$/;

export function isProjectTemplateId(value: unknown): value is ProjectTemplateId {
  return value === 'empty' || value === 'counter' || value === 'combinational';
}

export function projectTemplate(id: unknown): ProjectTemplateInfo {
  const found = PROJECT_TEMPLATES.find(item => item.id === id);
  return found ?? PROJECT_TEMPLATES[0];
}

export function validateModuleName(value: string): string {
  const trimmed = value.trim();
  if (!trimmed) return '';
  if (!IDENTIFIER_RE.test(trimmed)) throw new Error('顶层模块名必须是合法的 Verilog 标识符（字母/下划线开头，仅含字母、数字、下划线或 $）');
  return trimmed;
}

const COUNTER_RTL = `\`timescale 1ns/1ps
module counter #(
  parameter WIDTH = 8
) (
  input  wire             clk,
  input  wire             rst_n,
  input  wire             en,
  output reg  [WIDTH-1:0] count
);
  always @(posedge clk or negedge rst_n) begin
    if (!rst_n) count <= {WIDTH{1'b0}};
    else if (en) count <= count + 1'b1;
  end
endmodule
`;

function counterTb(top: string): string {
  return `\`timescale 1ns/1ps
module ${top};
  reg clk;
  reg rst_n;
  reg en;
  wire [7:0] count;

  counter dut (
    .clk(clk),
    .rst_n(rst_n),
    .en(en),
    .count(count)
  );

  always #5 clk = ~clk;

  initial begin
    clk = 1'b0;
    rst_n = 1'b0;
    en = 1'b0;
    #12 rst_n = 1'b1;
    #8 en = 1'b1;
    #100 en = 1'b0;
    #20 $finish;
  end
endmodule
`;
}

const COMB_RTL = `\`timescale 1ns/1ps
module comb_logic (
  input  wire [3:0] a,
  input  wire [3:0] b,
  input  wire       sel,
  output wire [3:0] y
);
  assign y = sel ? (a & b) : (a | b);
endmodule
`;

function combinationalTb(top: string): string {
  return `\`timescale 1ns/1ps
module ${top};
  reg  [3:0] a;
  reg  [3:0] b;
  reg        sel;
  wire [3:0] y;

  comb_logic dut (
    .a(a),
    .b(b),
    .sel(sel),
    .y(y)
  );

  initial begin
    a = 4'b1010;
    b = 4'b0110;
    sel = 1'b1;
    #10 $display("AND y=%b", y);
    sel = 1'b0;
    #10 $display("OR  y=%b", y);
    #10 $finish;
  end
endmodule
`;
}

export function renderTemplateFiles(templateId: unknown, options: TemplateRenderOptions = {}): ProjectTemplateFile[] {
  const template = projectTemplate(templateId);
  if (!template.supportsTop) return [];
  const top = validateModuleName(options.top ?? '') || template.defaultTop;
  if (template.id === 'counter') {
    return [
      { path: 'rtl/counter.v', content: COUNTER_RTL },
      { path: `tb/${top}.v`, content: counterTb(top) },
    ];
  }
  if (template.id === 'combinational') {
    return [
      { path: 'rtl/comb_logic.v', content: COMB_RTL },
      { path: `tb/${top}.v`, content: combinationalTb(top) },
    ];
  }
  return [];
}

