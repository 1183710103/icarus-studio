# M3 阶段报告：无 TB 激励、自动生成/导出 testbench

日期：2027-01-01。在小模块没有手写 testbench 时，用统一激励模型配置时钟/复位/输入信号，
自动生成标准 Verilog-2005 testbench 并由 Icarus 仿真；支持预览和导出为普通 TB 文件。

## 完成的功能

### 1. 激励模型与 testbench 生成（`src/app/stimulus.ts`，纯 TypeScript）
- `Stimulus` 模型（JSON，保存为 `stimulus/<顶层>.ivstim`）：
  - `top`、`stopTime`（ns）、`signals`（按输入端口名索引）；
  - 信号类型：
    - `clock`：周期、占空比（%）、初相位、初始电平（0/1）；
    - `timeline`：`{time, value}[]` 事件，时间单位 ns（支持 1 ps 精度，即 3 位小数），
      值为定宽二进制字符串，支持 `0/1/x/z`。
- 默认激励生成 `defaultStimulus`：
  - 位宽 1 且名称像时钟（`clk/clock/...`）→ 10 ns、50% 占空比时钟；
  - 名称像复位（`rst/reset/rst_n/nrst/...`）→ 低有效：0 到 20 ns 释放为 1；高有效相反；
  - 其他输入 → 时间 0 置 0；
  - 默认结束时间 100 ns。
- 读取/合并已有 `.ivstim`：`coerceStimulus` 补全缺失端口、校正字段类型。
- 校验 `validateStimulus`：顶层/版本/结束时间、时钟参数（周期/占空比/相位/高低电平最小 0.001 ns）、
  时间线事件（非空、时间非负且不超过结束时间、无重复时间、包含时间 0 初始事件）、
  值位宽与字符集（只允许 0/1/x/z）、缺少输入端口配置等；返回中文错误列表。
- `generateTestbench`（Verilog-2005，固定 `` `timescale 1ns/1ps ``）：
  - 模块名默认 `iv_tb_<top>`，可用 `uniqueTbModuleName` 避免与项目已有模块冲突；
  - 按顶层端口方向声明 `reg`（输入）/`wire`（输出、双向），使用提取到的位宽/位序范围；
  - 命名端口连接实例化 `dut`；
  - 时钟用 `initial begin clk = 1'bX; [相位延时] forever begin #低/高 ... end end` 产生，
    支持任意占空比与初相位，不依赖 `~` 对称时钟；
  - 时间线事件合并排序后生成一个 `initial` 块：时间 0 初始赋值 → 逐时间点 `#delta` + 赋值 →
    剩余时间 `$finish`；
  - 包含 `$dumpfile("<module>.vcd")` 与 `$dumpvars(0, <module>)`，导出的 TB 可独立运行产生波形。
- 导出的 TB 是标准 Verilog-2005 文件，不依赖 IDE 任何运行时；在 IDE 内运行时则作为临时源
  `.ivstudio_tb.v` 写入编译覆盖目录。

### 2. 端口提取（`src/app/ports.ts`，主进程）
- 新增 `stimulus:ports` IPC：在临时快照中用 `iverilog -s <top>` 编译，再以 `vvp -d <port>`
  启动到 READY 状态，通过调试协议 `TREE` 读取顶层模块的 PORT 行（方向、位宽、名称）与 VAR 行
  （msb/lsb），然后 `QUIT`；不运行仿真、不改磁盘。
- 未保存的编辑内容通过覆盖快照参与端口提取（测试覆盖新增端口的情况）。
- 顶层模块不存在/编译失败返回中文错误（含编译诊断）。

### 3. 主进程仿真会话扩展（`src/app/sim-session.ts`）
- `StartSimRequest` 新增 `extraSources`（写入覆盖目录的额外生成源文件）与 `topOverride`
  （用生成 TB 的模块名替代项目配置的仿真顶层）。
- 覆盖目录中写入 `.ivstudio_tb.v`，编译文件列表加入该文件，`-s` 使用 `topOverride`。
- 生成 TB 自带的 `$dumpfile/$dumpvars` 被自动 VCD 检测识别并直接采用；
  `.ivstudio_tb.v` 不映射到项目源码（避免调试停止事件指向不存在的项目文件）。
- 其余能力完全复用：暂停/继续/单步/断点（可设在 DUT 源码中）、信号树读取与 force/deposit、
  VCD 流式解析、波形显示。

### 4. 激励面板 UI（底部「激励」页）
- 顶栏：顶层模块选择（默认自动选择非 testbench 模块）、读取端口、默认激励、结束时间（ns）、
  状态文字、预览 TB、导出 TB…、生成并运行。
- 左侧端口列表：方向标记（入/出/双）、名称、范围、激励摘要（如「时钟 10ns」「时间线 2 个事件」
  「常量 1」「输出观测」）。
- 右侧编辑区：
  - 输入端口：
    - 1 位输入可选「时钟」或「电平/时间线」；
    - 时钟编辑：周期 (ns)、占空比 (%)、初相位 (ns)、初始电平；
    - 时间线编辑：事件表（时间 ns + 定宽二进制值 + 删除）、添加事件（默认时间 = 最后时间 + 10 ns，
      值沿用上一个）、按时间排序；实时校验错误显示在编辑区；
    - 修改后 0.5 秒防抖自动保存到 `stimulus/<顶层>.ivstim`，并实时刷新左侧摘要与校验结果。
  - 输出端口：显示仅观测说明；双向端口：说明暂不支持自动激励且不主动驱动。
- 切换顶层模块或点击「读取端口」重新提取端口；若存在 `stimulus/<顶层>.ivstim` 自动载入，
  否则生成默认激励。
- 「预览 TB」对话框：显示生成的完整 Verilog 源码、模块名、VCD 文件名、结束时间，并支持复制到剪贴板。
- 「导出 TB…」对话框：默认路径 `tb/iv_tb_<top>.v`（若项目已有 `tb` 目录）或根目录 `iv_tb_<top>.v`；
  写盘前校验扩展名 `.v`，已存在则确认覆盖；导出后刷新项目并把导出的 TB 在编辑器中打开。
- 「生成并运行」：校验并通过后生成临时测试平台，保存 `.ivstim`，调用 Icarus 仿真会话运行到结束时间；
  自动切到控制台显示生成信息与 `$finish`，结束后波形自动显示生成的顶层信号
  （时钟、复位、输入、DUT 输出等）；之后可在波形/信号面板中正常使用光标、区间、缩放、信号读写。

## 验证

自动化测试（新增 `test/stimulus-suite.ts`，`npm run test:stimulus`，5 项全部通过）：

| 测试 | 覆盖内容 |
| --- | --- |
| 默认激励与名称识别 | 时钟/复位名称识别与极性、默认时钟/复位/总线激励、时间格式化、`coerceStimulus` 合并、唯一模块名生成 |
| 校验 | 时钟周期/占空比/最小脉宽、值位宽与字符、重复事件、事件超结束时间、缺少时间 0、缺少端口配置 |
| 生成 TB 独立编译运行 | 生成源码内容断言；真实 `iverilog -g2005` 编译 + `vvp` 运行；解析 VCD 验证时钟翻转与 a/b 时间线变化、`$finish` 时刻 |
| 端口提取 | 通过调试协议读取 `adder` 端口方向/位宽/msb/lsb；未保存缓冲区新增端口；不存在顶层报错 |
| SimSession 集成 | `extraSources` + `topOverride` 在无 TB 项目中运行生成 TB，信号树包含生成 TB 与 `dut`，VCD 流式读取并验证时间线变化 |

原有测试保持通过：`npm test`、`test:app`（7）、`test:ivdbg`（7）、`test:session`（3）、
`test:synthesis`（6）；`npm run typecheck`、`npm run build` 通过。

图形界面冒烟（Electron + CDP）：

- 打开 demo 项目（`counter` 模块）并点击「激励」页：自动读取端口并生成默认激励
  （clk 时钟 10ns、rst_n 时间线 2 个事件、en 常量 0、count 输出观测）；状态「已生成默认激励」。
- 选择 `en`，把初始事件值从 0 改为 1：左侧摘要变为「常量 1」，0.5 秒后状态变为
  「已保存 stimulus/counter.ivstim」，磁盘生成合法 JSON 文件。
- 预览 TB：模块 `iv_tb_counter`，含端口声明、命名实例化、时钟 `initial/forever`、
  `rst_n`/`en` 赋值时间线、`#20 $finish`、`$dumpfile("iv_tb_counter.vcd")`，确认 `en = 1'b1;` 存在。
- 点击「生成并运行」：控制台显示 `[激励] 顶层 counter，生成临时 testbench iv_tb_counter，运行到 100 ns`，
  仿真结束退出码 0；波形自动显示 `iv_tb_counter.count[7:0]`、`iv_tb_counter.clk`、`iv_tb_counter.en`、
  `iv_tb_counter.rst_n`，时间轴 0–100 ns；观察计数器从 0 计数到 8，rst_n 在 20 ns 释放，en 保持 1。
- 点击「导出 TB…」：默认路径 `tb/iv_tb_counter.v`，提交后文件写入项目并出现在文件树、
  在编辑器中打开；内容为标准 Verilog-2005（`module iv_tb_counter;` 等 35 行）。
- 重新打开「激励」页：自动载入已保存的 `stimulus/counter.ivstim`，状态「已载入」。

## 已知限制与后续

1. **激励编辑形式**：当前为表格/事件列表编辑，不是拖拽式波形绘制；没有图形时间线。
2. **信号范围**：只驱动顶层 `input` 端口；`inout` 不驱动（仅连接 wire）；未支持参数覆盖（parameter override）、
   多顶层、层次内部信号激励、存储器初始化文件（`$readmemh` 等）。
3. **激励能力**：支持时钟与确定性时间线；随机/伪随机、周期向量/文件回放、握手序列、
   期望值/断言检查、超时与失败判定、回归/批量参数扫描尚未实现。
4. **时间**：固定 ns 单位与 1 ps 精度（`timescale 1ns/1ps`）；时间线按线性时间而非时钟周期数描述。
5. **QIS 联动**：激励模型目前只驱动 Icarus 生成的 TB；M2 的网表快速仿真（QIS）尚未读取该模型，
   两套引擎各自独立。
6. **生成 TB 导出命名**：导出会刷新项目模块列表，之后再次导出/预览时若同名模块已存在，
   `uniqueTbModuleName` 可能给出 `_2` 后缀；导出路径已存在时会要求确认覆盖。
7. **断点/调试**：生成的临时 TB 不在项目文件映射中，停在其内部语句时不会打开源码文件；
   DUT 源码内的断点与信号读写仍正常。
8. **旧参考模块与平台**：旧参考界面/双语文件仍在 `src/`（不参与构建）；仍只验证 Linux x86_64，
   Windows 未验证；发行包内置工具链未完成。
