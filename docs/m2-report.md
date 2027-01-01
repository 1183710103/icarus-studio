# M2 阶段报告：Yosys 综合、原理图与快速交互仿真

日期：2027-01-01。在 M1 工作台基础上接入 Yosys 网表流程。

## 完成的功能

### 1. Yosys 综合服务（主进程）
- 新增 `src/app/synthesis.ts`（纯逻辑，主进程与渲染进程共用）：
  - 8 个综合模板：
    - `RTL · 信号调试`（`proc; opt -keepdc; memory_map; opt -keepdc; setattr -keep w:*; check; stat`）
    - `RTL · 深度优化`（`proc; memory_map; opt -full`）
    - `门级 · 标准综合（无 ABC）`（`synth -noabc -nofsm; opt_clean; check; stat; ltp -noff`）
    - `门级 · ABC 映射`（`synth -nofsm`）
    - `门级 · 面积优先`（share -aggressive、alumacc、techmap、abc）
    - `门级 · 时序优先`（ABC balance/rewrite/refactor + ltp）
    - `门级 · 算术优化`（alumacc、maccmap、abc）
    - `LUT4 估算`（`synth -noabc -nofsm; abc -lut 4`）
  - 脚本生成：`read_verilog -defer -I"..." -D"..." "file.v" ...` + `hierarchy -check -top <top>` + 模板命令 + `write_json design.json`；
    支持用户完全自定义脚本（校验必须包含 `write_json design.json`）。
  - 默认综合顶层：优先选择非 testbench 模块（`pickSynthesisTop`）。
  - 诊断解析：`bad.v:2: ERROR: ...`、`ERROR: ...`、`Warning: ...` 映射为项目问题。
  - 资源统计 `computeNetlistStats`：递归展开模块实例，统计单元总数、按类型分布、触发器数、LUT 数、
    存储器位、顶层线网位、模块定义数。
- 新增 `src/app/synthesis-run.ts`：在项目临时覆盖快照中写入 `synth.ys` 并运行 `yosys -s synth.ys`
  （cwd = 快照目录，超时 300 秒，日志上限 4MB），读取 `design.json`，返回
  `{ok, log, diagnostics, netlistJson, top, stats}`；未保存编辑同样参与综合；不污染项目目录。
- 主进程新增 `synth:run` IPC，工具链检测新增 Yosys 路径（`IVSTUDIO_YOSYS`、随包候选、PATH）。

### 2. 综合设置对话框与工作流
- 顶栏新增「综合」按钮、综合设置（⚙）按钮，以及「代码 / 网表」视图切换。
- 综合设置对话框：模板下拉、综合顶层（可留空自动选择）、根据模板与当前项目文件生成的完整 Yosys 脚本
  （可编辑；修改模板/顶层后可「按模板重新生成」）、保存、以及「保存并综合」。
  - 若脚本与按当前模板/顶层生成的脚本一致，配置中保存空脚本（随模板自动更新）；否则保存为自定义脚本。
  - 配置持久化到 `ivstudio.json` 的 `synthesis: { template, script, top }` 字段。
- 综合结果处理：
  - 成功：解析 Yosys JSON → 用参考项目的 `compile()` 生成 `Design`；自动切换到「网表」视图并显示
    原理图与资源统计；日志追加到控制台；提示单元数与触发器数。
  - 失败：Yosys 诊断进入问题面板与编辑器标记（可与 Icarus 诊断共存）；错误通过提示与控制台展示。
  - 综合期间禁用「综合」「编译检查」「运行」等按钮。
- 打开/切换项目或重新打开时清空网表状态并回到代码视图。

### 3. 网表原理图与资源统计（网表视图）
- 复用参考项目（MIT）的 `design.ts`、`schematic.ts`、`symbols.ts`、`routing.ts`、
  `schematic-nets.ts`、`optimize-layout.ts`、`layout-worker.ts`、`critical-path.ts` 等模块，
  并补充对应 CSS（ANSI 门符号、正交布线、总线、三态、触发器、时钟标记、x/z/0/1 配色、导线高亮）。
- 顶部工具栏：作用域面包屑、快速仿真状态、时间滑块（0–100 ns，步进 50 ps）、播放/暂停（10 ns/s）、
  关键路径开关与延时标签、适应、放大、缩小。
- 右侧「资源统计」页：顶层模块、模板、模块数、单元总数、触发器、查找表/LUT、存储器位、顶层线网位、
  最长逻辑级数（解析 Yosys `ltp -noff` 的 `Longest topological path ... (length=N)`）、图元总数、
  单元类型分布（数量 + 条形图）。
- 右侧「选中项」页：点击元件/端口显示名称、类型、方向、位宽、当前值；可编辑输入信号；
  显示非端口元件的引脚与当前值、参数摘要；**跳转到 RTL 源码** 按钮通过 Yosys `src` 属性
  （如 `rtl/counter.v:11.22-11.34`）跳回代码视图并定位到文件行。
- 原理图支持：滚轮缩放、拖拽平移、适应视图、点击导线锁定高亮、点元件或端口查看详情、
  点击子模块实例进入下一层、面包屑返回上层。

### 4. 快速交互仿真（QIS）集成
- 复用参考项目的 `simulation.ts` / `sim-worker.ts`（Web Worker），在渲染进程与主线程之外计算。
- 设计加载后以 `timing = { period: 20 ticks (1 ns), end: 2000 ticks (100 ns) }` 计算；
  原理图按帧实时着色（0/1/x/z），导线与端口标注当前值。
- 输入交互：
  - 点击单位非时钟输入端口：直接翻转 0/1（在当前时间点写入并保持到结束）；
  - 多位输入或通过「选中项」：支持二进制/十六进制/无符号十进制/有符号十进制输入并写入；
  - 时钟输入由仿真自动产生（1 ns 周期），界面注明。
- 时间推进：拖动滑块定位任意 50 ps 刻度；点击「播放」按 10 ns/s 自动推进，到 100 ns 自动停止；
  任意时刻都可翻转输入并观察组合/时序结果。
- 关键路径：解析关键路径分析结果并调用 `setCriticalPath` 高亮经过的元件与连线，显示总延时
  （按参考项目的相对单元延迟估算：如反相器 1、与非门 1、触发器 2、加法器 4 等）。
- QIS 出错（缺少单元仿真模型、组合环不稳定等）时停止播放，在工具栏状态与控制台显示原因；
  原理图与资源统计仍可查看。
- 大规模设计保护：图元总数超过 20000 时关闭交互快速仿真（原理图与统计仍可用），
  避免在超大网表上运行浏览器内仿真器。
- 参考项目的 `layout-worker.js`、`sim-worker.js`、`elk-worker.js` 均随应用本地打包（离线可用）。

## 验证

自动化测试（新增 `test/synthesis-suite.ts`，`npm run test:synthesis`，6 项全部通过）：

| 测试 | 覆盖内容 |
| --- | --- |
| 脚本生成 | read_verilog 选项、包含/宏、hierarchy、8 个模板命令、write_json 校验、非法参数/顶层/空文件报错、默认综合顶层 |
| Yosys 诊断解析 | 文件:行 ERROR、Warning、无位置 ERROR、消息内带位置、汇总行忽略 |
| 资源统计 | 层级展开计数、FF/LUT/单元类型/线网位统计、顶层不存在/非法 JSON 报错 |
| rtl-debug 实际运行 | 真实 Yosys 综合 `counter`，统计 2 单元/1 触发器/$add/$adffe，JSON 保留 `src` 属性；参考 `compile()` + `Simulation` 可正常运行 |
| gate-std 与 lut4 | 门级 24 单元/8 触发器、含 DFF 类型、日志含 Longest topological path；LUT4 模板产生 `$lut` 且 `lutCount > 0` |
| 自定义脚本与错误路径 | 自定义脚本成功；缺少 `write_json design.json` 报错；未保存缓冲区语法错误诊断映射到 `rtl/counter.v:2` |

原有测试同步保持通过：`npm test`（参考项目网表/QIS 测试）、`test:app`（7）、`test:ivdbg`（7）、
`test:session`（3）；`npm run typecheck`、`npm run build` 通过。

图形界面冒烟（Electron + CDP）：

- 点击「综合」：生成 `rtl-debug` 网表，自动切到网表视图，统计显示 2 个单元/1 个触发器/19 线网位，
  SVG 原理图渲染出 3 个输入端口、`ADDFE` 寄存器、`ADD` 加法器与输出 `count`；
  工具栏状态由加载转为「快速仿真就绪」；控制台含完整 Yosys 日志。
- 点击 `rst_n`、`en` 输入端口：值翻转，选中项面板显示类型/方向/当前值/编辑控件/源码跳转按钮；
  点击「播放」约 1.2 秒后时间到 12 ns，count 显示 `00`，时钟/寄存器值随帧更新。
- 点击「关键路径」：高亮 2 个元件，标签显示「关键路径 · 350 ps」，提示包含
  `ADFFE.Q → $add.Y → ADFFE.D` 路径。
- 点击元件/端口的「跳转到 RTL 源码」：自动切回代码视图、打开 `rtl/counter.v` 并定位到对应行。
- 打开综合设置切换到「门级 · 标准综合（无 ABC）」并「保存并综合」：
  统计显示 24 个单元（`$_AND_` 8、`$_DFFE_PN0P_` 8、`$_XOR_` 7、`$_NOT_` 1）、8 个触发器、
  最长逻辑级数 5、图元总数 28；门级原理图成功渲染；`ivstudio.json` 保存
  `synthesis: {template:"gate-std", script:"", top:""}`。

## 已知限制与后续

1. **未集成的参考功能**：存储器/数组编辑器（memory editor）、QIS 波形面板（本项目的波形查看器只解析
   Icarus VCD，不显示 QIS 帧）、单元延迟单独调整、配色编辑面板、QIS 输入值对话框（当前用右侧选中项面板替代）。
2. **快速仿真时序参数固定**：时钟周期 1 ns、窗口 100 ns、步长 50 ps；未在 UI 中提供修改（可后续加入）。
3. **交叉探测**：目前支持原理图 → RTL 源码；源码/信号面板 → 原理图高亮、波形 ↔ 原理图尚未实现；
   Yosys 优化后部分单元的 `src` 可能丢失或只指向优化后位置。
4. **关键路径**：使用参考项目的相对单元延迟默认值，非真实工艺时序；仅高亮当前作用域内路径。
5. **资源统计**：“顶层线网位”为顶层模块 netnames 位数之和（含别名，非去重后的精确线网数）；
   存储器位仅统计未映射的 `$mem*` 单元，多数模板已执行 `memory_map`，显示为 0；
   未做 LUT/FF 目标器件映射（如 iCE40/Xilinx 原语），`LUT4 估算` 通过 `abc -lut 4` 提供通用估算。
6. **自定义脚本**：必须输出 `design.json`；脚本内文件/宏/包含路径需要自己维护（从模板修改时自动带入）。
7. **大规模设计**：超过 20000 个图元时关闭 QIS；原理图仍按参考项目布局器的降级路径运行，但超大网表
   （接近 20 万 LUT）的布局/渲染性能尚未在真实大设计上验证。网表 JSON 通过 IPC 一次性传给渲染进程，
   超大 JSON 的内存/延迟需要后续改为按需加载。
8. **平台与打包**：仍只验证 Linux x86_64；Yosys 目前使用系统 PATH 中的可执行文件，
   发行包随附 Yosys / OSS CAD Suite 尚未完成（M4）。Yosys 只使用 `read_verilog`（Verilog-2005），
   不支持 SystemVerilog 前端。
9. **旧参考模块**：参考项目旧界面/双语文件仍留在 `src/` 但不参与构建；M4 清理。
