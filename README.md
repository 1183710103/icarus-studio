# Icarus Studio（占位名）

[GitHub 仓库](https://github.com/1183710103/icarus-studio) ·
[GitHub Releases 离线发行包](https://github.com/1183710103/icarus-studio/releases)

基于 Icarus Verilog 与 Yosys 的离线 Verilog-2001/2005 仿真与网表分析桌面 IDE（Electron）。
本项目建立在多个优秀开源项目之上，**特别感谢 Verilog-IDE、Icarus Verilog、Yosys、ABC、slang、Verible、OSS CAD Suite 等项目的作者与贡献者**；详细说明见 [致谢与借鉴项目](#致谢与借鉴项目)。

当前已完成 **M0 技术验证**、**M1 核心工作台**、**M2 Yosys 综合 / 网表原理图**、**M3 无 TB 激励 / 导出 TB**、**M4 语言服务 / slang 实时检查** 与 **离线发行打包**：

- **项目工作台**：打开项目目录（可选的 `ivstudio.json` 配置）、**新建项目**向导（顶栏与欢迎页入口，可选择目标目录、
  项目名称、顶层模块及「空项目 / 计数器示例 / 组合逻辑示例」模板，由主进程安全创建 `ivstudio.json` 与示例源文件，
  非空目录先确认，创建后自动打开）、最近项目列表（顶栏 ▾ 与欢迎页，失效路径自动清理）、项目文件树 / **模块层级树**自由切换、
  多标签 Monaco 编辑器、保存（Ctrl+S）、新建 Verilog 文件（右上角＋，或**右键目录/文件**在该目录或同目录新建）、
  右键文件重命名/删除、右键目录重命名/删除（递归删除目录内文件，删除前确认，自动同步打开的标签/文档路径、断点、自动保存记录、
  显式 `files`/`includes` 配置与语言索引），以及**拖放移动**（拖动文件或目录行到目录行/项目根目录即移动，显示放置目标，
  有未保存修改时先确认并保留未保存内容；重命名/移动/删除在仿真运行或暂停时会被阻止，路径解析拒绝越出项目根目录）。
  项目设置、未保存内容覆盖编译（不污染磁盘）。编辑内容自动保存到本地恢复存储（记录文本与保存时间，兼容旧版字符串条目），
  重新打开项目时自动恢复未保存文件（恢复为未保存标签，保存后清除；关闭文件或保存时清理恢复数据），窗口关闭/刷新前会刷写待写计时器；
  侧栏「恢复数据」按钮打开的对话框列出自动保存文件、保存时间与内容预览，可逐条「恢复」「丢弃」或「清空全部」。
  支持 **项目内搜索与替换**（Ctrl+Shift+F 或顶栏「搜索」，普通文本/正则、
  区分大小写/全词匹配、正则跨行匹配与起止行列映射、结果列表点击跳转并选中匹配文本、「预览替换」列出每个文件的修改前后行并可直接应用、
  全部替换写入编辑器未保存修改，正则替换支持 `$1` 捕获组）。
- **模块层级树**：左侧「文件 / 模块」标签切换并记忆上次选择；上半区为设计模块树（自动识别顶层模块，
  支持配置顶层优先、展开实例层次、外部模块与循环引用提示），下半区为 testbench 树（按命名规则及
  “无端口且实例化设计模块”启发式识别 TB，展示其被测设计层次）；点击模块/实例跳转到声明位置，
  支持折叠展开，索引更新后自动刷新。
- **状态机视图（FSM）**：顶栏「状态机」按钮、编辑器右键「查看状态机（FSM）」、文件树右键「查看状态机（FSM）」或
  快捷键 Ctrl+Alt+M 打开简体中文状态机对话框；可从项目全部 `.v`/`.vh` 文件（含未保存编辑内容）中枚举多个状态机，
  在顶部下拉框按文件 / `模块.状态寄存器` 切换。对话框自动布局并绘制深色主题 SVG 状态图：状态节点显示状态名与编码、
  复位状态以「复位」虚线箭头与高亮节点标记，转移边带箭头、条件标签（含无条件/默认分支）与自环；支持滚轮以鼠标位置
  为锚点缩放、拖动平移、放大/缩小/适应按钮及双击适应。右侧显示状态寄存器、位宽、复位状态、解析提示与状态/转移列表
  （含 Moore/Mealy 输出赋值标签），点击任意状态或转移的「行 N」通过现有 `openFile` 跳转到源码对应行。
  提取器 `src/app/fsm.ts` 为纯 TypeScript 启发式解析：识别带时钟 always 块中位宽大于 1 的状态寄存器（`case/casez/casex`
  与简单 `if/else` 状态机），解析 parameter/localparam 状态名与十进制/十六进制/二进制/八进制编码、复位分支与
  `initial` 回退、两段式 `next_state` 组合逻辑、条件标签（else-if 取反组合）及分支内输出赋值；支持同文件/项目多个状态机，
  对缺失 `endmodule`、截断代码、未知状态名等不完整输入保持容错并给出中文警告，不抛异常且限制解析规模。
  已知限制：启发式而非完整 Verilog 语法分析，复杂表达式状态转移（如三目/位拼接/算术）、跨模块分层 FSM、casez 通配
  状态命名、输出方程的完整组合逻辑推导未覆盖；状态图对大量状态/密集转移可能出现标签重叠（可缩放平移查看）。
- **模块依赖图**：顶栏「依赖图」按钮、模块树/文件树右键「查看模块依赖图」、编辑器右键或命令面板「查看模块依赖图…」
  以及快捷键 Ctrl+Alt+D 打开简体中文依赖图对话框。基于项目符号索引（优先使用未保存编辑器内容）构建有向图：
  节点包含项目模块与外部/未知模块类型（复用模块层级树的 TB 识别启发式），边为「模块 → 实例化模块」并合并实例数量与
  源码位置；检测顶层/根模块、未使用模块、外部依赖、重复模块定义（源码词法扫描）、强连通分量与简单环，以及传递依赖闭包、
  扇入/扇出和实例数统计。纯分析与 SVG 生成位于 `src/app/dependency-graph.ts`：按 SCC 缩点后的最长路径分层、层内按名称
  稳定排序，箭头曲线/外部虚线/环内高亮与 TB/未知/未用/环徽标，XML 转义且无 DOM 依赖。对话框支持模块名筛选、
  「隐藏测试平台 / 仅显示环内 / 显示外部」开关、滚轮锚点缩放、拖动平移、放大/缩小/适应与双击适应；右侧列出顶层/根模块/
  未使用/外部/环数量、中文循环依赖/重复定义/未使用警告，以及各模块扇入/扇出、环/未用/TB/外部标记与依赖边列表。
  点击图中节点或右侧模块名跳转到模块声明（外部模块跳转到首个实例位置），点击边或依赖条目跳转到实例行，均通过现有
  `openFile` 打开源码；底部停靠面板标签保持不变。已知限制：依赖分析基于容错词法索引，不展开 generate 迭代/预处理宏生成
  的动态模块；重复定义仅作诊断提示（索引仍保留首个定义）；大型稠密图分层会较宽，需要缩放平移查看。
- **Verilog-2005 编辑**：语法高亮、代码片段补全、项目模块与当前模块符号补全、文档符号大纲；
  悬停提示（类型/方向/位宽/所属模块/定义位置、模块端口摘要）、跳转到定义（跨文件）、查找引用、
  重命名（局部符号与跨文件模块/端口，含命名端口标签）；索引在编辑时防抖更新。
  支持项目宏定义与文件内 `` `define``/`` `undef``/`` `ifdef``/`` `ifndef``/`` `elsif``/`` `else``/`` `endif``
  条件编译（保持行列位置），并索引 function/task 的参数与局部变量、按函数/任务作用域解析引用与重命名；
  同时支持命名 `begin : name`、`fork : name` 块、命名 generate 块与 generate-for 块内的局部声明（reg/integer/localparam/wire 等），
  嵌套命名块按由内到外遮蔽、同名局部互不干扰，块外引用仍解析到模块级信号；generate-if 支持参数/localparam 简单常量表达式求值
  （算术/比较/逻辑/位运算/条件表达式与 `$clog2`），确定条件时裁剪非活动分支的声明、实例与引用，无法求值时安全保留两个分支。
  支持 `` `include`` 指令悬停/跳转到项目内目标文件（相对当前文件目录及项目 include 目录解析），并在预处理时递归解析项目内
  被包含文件（带包含环保护、忽略非活动分支中的 include）：头文件中的 `` `define`` 会对后续 `` `ifdef``/`` `ifndef``/`` `elsif``
  生效，`` `undef`` 同步传播；头文件宏符号只在定义文件索引一次，包含它的文件可正常悬停/跳转定义/查找引用/重命名。
  支持预处理宏语言服务：索引 `` `define`` 定义（含参数宏与反斜杠多行续行、条件分支生效判定），
  悬停显示宏参数与替换文本、跳转定义、查找引用/重命名、项目宏补全，并将
  `` `ifdef``/`` `ifndef``/`` `elsif``/`` `undef`` 中的宏名解析到对应定义。项目索引在后台 Web Worker
  （`src/app/index-worker.ts`，带协议版本与请求 ID 校验）中构建，编辑防抖后异步替换索引；Worker 不可用或响应异常时
  自动回退同步构建，需要即时结果的查找引用/重命名仍同步刷新当前索引。
  支持 **端口/参数内联提示（Inlay Hints）**：在模块实例命名端口连接处显示简洁中文方向与位宽（如 `.data` → `输入 8位`、
  `.valid` → `输出 1位`、参数化范围显示原范围），在命名参数覆盖处显示 `参数=8` 等值（来自实例覆盖表达式或目标参数默认值）；
  仅对当前可见范围生效、默认只显示可解析目标（可选包含 `未找到` 提示），纯数据生成位于 `src/app/inlay-hints.ts`。
  命令面板/编辑器右键「切换端口/参数内联提示」可开关并保存到本机 `localStorage`（默认开启），索引更新后自动刷新。
  支持 **快速修复（Quick Fix / Code Actions）**：光标处未解析的 `` `include`` 提供「创建缺失头文件并打开」
  （安全解析相对当前文件的项目内路径，拒绝越出项目根目录，允许 `.vh`/`.v`，异常上级路径先确认）；
  未解析的模块实例类型提供「创建模块定义文件」（按实例中的命名端口生成 `module ... endmodule` 骨架，避开已有文件）；
  未解析的标识符引用提供「在模块中声明 wire ...」（结合端口连接目标位宽、部分选择或定宽字面量推测位宽，
  在最后一个声明后或 `endmodule` 前插入）；字符串/注释/关键字/系统任务不产生提示。纯规划位于 `src/app/quick-fixes.ts`。
- **工作台效率与导航**：
  - **命令面板 / 快速打开**：`Ctrl+Shift+P` 或 `F1` 打开中文命令面板，`Ctrl+P` 快速打开项目文件；
    模态浮层支持中文/English 子序列模糊匹配与高亮、`↑`/`↓`/`Enter`/`Esc` 键盘操作，命令面板覆盖项目、编辑、
    视图（含模块依赖图）、仿真、激励、波形与网表主要操作并显示快捷键提示；快速打开按路径筛选并优先显示最近打开的文件。
    纯匹配与排序逻辑位于 `src/app/command-palette.ts` 并有单元测试。
  - **编辑器导航历史**：跳转到定义（含同文件与跨文件）、项目搜索/替换结果跳转、快速打开、文件树/标签页/模块树点击等
    都会记录文件与行列位置；`Alt+Left` / `Alt+Right`（以及鼠标后退/前进侧键）或顶栏「保存」旁的紧凑 `←`/`→` 按钮
    可后退/前进并恢复每个历史位置，前进历史在产生新跳转时截断；纯历史栈位于 `src/app/nav-history.ts`。
  - **模块实例化助手**：命令面板/编辑器右键「插入模块实例…」打开对话框，列出项目模块（排除当前模块），
    默认实例名 `u_<module>`，可选「命名端口留空占位 `.port()`」或「自动匹配当前模块同名信号 `.port(sig)`」，
    参数列表显示索引中的 `parameter` 默认值并允许覆盖生成 `#(.PARAM(value))`，实时预览并在当前光标处插入
    Verilog-2005 实例片段、自动标记文件未保存；纯生成器位于 `src/app/module-instance.ts`。
  - **Verilog 代码折叠**：Monaco 折叠服务按 `module/endmodule`、`begin/end`、`case/casex/casez/endcase`、
    `function/endfunction`、`task/endtask`、`generate/endgenerate`（并兼容 `fork/join`）计算折叠范围，
    跳过注释/字符串与 `` `define`` 等编译指令行（含续行）；纯范围计算位于 `src/app/verilog-folding.ts`。
  - **检查与断言总览**：命令面板「检查与断言总览…」或激励工具栏「检查总览…」打开项目级只读总览，
    主进程安全扫描 `stimulus/*.ivstim`（跳过符号链接，限制单文件 16 MB），容忍 JSON 损坏与字段缺失并给出中文解析警告；
    对话框按顶层/文件分组显示最终输出期望、多时间检查点与激励断言数量，支持「全部 / 最终期望 / 检查点 / 断言」标签筛选与
    端口/信号/文件搜索，点击条目或「在激励页打开」切换到对应顶层并定位端口/信号。纯解析/汇总/筛选逻辑位于
    `src/app/checks-overview.ts`，目录读取位于 `src/app/checks-files.ts`（IPC `stimulus:listChecks`）。
  - **自动模块文档**：命令面板「复制当前模块文档(Markdown)」基于项目符号索引复制当前模块的 Markdown 文档；
    「生成项目模块文档…」按文件/行顺序生成全部模块的 Markdown（模块文件行号、参数/局部参数默认值、端口方向/位宽范围/类型/
    说明占位、子模块实例），在可编辑预览文本框中复制、通过保存对话框导出或确认后写入项目 `docs/modules.md`；
    编辑器右键「插入模块头注释」在模块声明前插入根据端口/参数/实例生成的 Verilog 块注释头（自动转义 `*/` 与 `/*`、
    折叠换行），并标记文件未保存。纯生成与安全转义位于 `src/app/module-docs.ts`。
- **多轨诊断**：Icarus Verilog 编译诊断 + slang lint（复用参考项目 250+ 规则中文释义）+ 可选 Verible 风格检查，
  问题面板带来源标签（`iverilog` / `yosys` / `slang` / `verible`），编辑器标记与源码跳转；保存时自动检查。
    说明、子模块实例），在可编辑预览文本框中复制、通过保存对话框导出或确认后写入项目 `docs/modules.md`；
    索引会提取模块声明以及端口/参数声明紧邻上方的 `//` 行注释或 `/* ... */` 块注释（含多行注释与相邻多行合并，
    空行分隔不关联）作为说明，去除注释标记并转义 Markdown 表格管道符，无注释时保留 `待补充` 占位；
    编辑器右键「插入模块头注释」在模块声明前插入根据端口/参数/实例及其说明生成的 Verilog 块注释头（自动转义 `*/` 与 `/*`、
    折叠换行并保留已有说明），并标记文件未保存。纯生成与安全转义位于 `src/app/module-docs.ts`。
- **双轨诊断**：Icarus Verilog 编译诊断 + slang lint（复用参考项目 250+ 规则中文释义），
  问题面板带来源标签（`iverilog` / `yosys` / `slang`），编辑器标记与源码跳转；保存时自动检查。
  项目设置中可切换 slang 检查模式（完整层次展开 / 快速 `--lint-only`）、严格程度（默认/严格/全部）
  与额外 slang 参数（经规则白名单校验）。
- **Verible 风格检查与格式化**：离线发行包内置官方 Verible `v0.0-4318-g18044dc8`（Apache-2.0）的
  `verible-verilog-lint` 与 `verible-verilog-format` 官方二进制（Linux x86_64 为静态链接；Windows x64 需系统 VC++ 运行库）。
  - **风格检查**：随编译检查/保存自动运行，使用含未保存编辑内容的临时覆盖目录，诊断映射为项目相对路径并带
    `verible` 来源标签；项目设置可开关、选择规则集（`default` / `all` / `none`）、指定项目内规则文件
    （`--rules_config=<file>`，经 `safeResolve` 路径校验）与额外 lint 参数（白名单校验、不经过 shell）。
    Verible 未安装时在控制台记录一次性中文提示并跳过，不阻塞编译与仿真。
  - **格式化**：命令面板「使用 Verible 格式化当前文件」/「格式化选区（Verible）」、编辑器右键
    「格式化文档（Verible）」、快捷键 `Shift+Alt+F`；选区命令按所选行范围调用 Verible `--lines` 仅格式化选中行。
    结果作为单次可撤销的 Monaco 编辑应用，尽量保留光标/选区位置并自动标记文件未保存；语法/语法错误、
    参数非法或工具缺失时显示中文提示。项目设置可配置格式化参数（如 `--column_limit=100`，
    同样经白名单校验）。
  - **工具链检测顺序**：`IVSTUDIO_VERIBLE_FORMAT` / `IVSTUDIO_VERIBLE_LINT`（直接指定二进制）或
    `IVSTUDIO_VERIBLE_DIR` → 开发目录 `vendor/verible/bin` → 发行包 `resources/toolchain/verible/bin` →
    `resources/toolchain/bin` → `PATH`。许可证、来源与 SHA-256 校验值见 `vendor/verible/` 与
    `THIRD_PARTY_NOTICES.md`。
- **TB 仿真（Icarus Verilog）**：一键编译运行顶层 testbench、控制台输出、交互式标准输入；
  自动生成 VCD 探针模块（无需手写 `$dumpvars`），也支持 testbench 自己的 `$dumpfile/$dumpvars`；
  当 testbench 没有写 `$dumpvars` 时完全无需改动源码。
- **调试**：基于随仓库补丁版 `vvp` 的调试服务器（`vvp -d <port>`）。支持源码断点（点击行号左侧
  或 F9；Shift+F9 编辑断点条件/日志）、继续/暂停/步过（F10）/步入（F11）/跳出（Shift+F11）/停止、`$stop` 暂停；
  右侧显示调用栈及每个帧的源码位置（作用域 + `文件:行`，可点击跳转）；暂停时读取层次信号、
  写入（deposit）、强制（force）、释放（release）信号并观察；单步/断点后在编辑器高亮当前执行行。
  支持**条件断点**（如 `count[3:0] == 4'hA && (data >> 8) + 1 > limit`，支持比较/逻辑/算术/位运算/
  位选切片与 `$signed`/`$unsigned`/`$clog2`）与**日志断点**（如 `count={count:hex}`，命中时输出
  日志并自动继续），右侧「断点」列表可跳转、编辑或删除断点；断点、观察列表与观察点自动保存到 `ivstudio.json`
  并在重新打开项目时恢复。
  - **观察点（数据断点）**：在信号详情点击「添加观察点」，信号值变化时自动暂停；右侧「观察点」列表可删除或编辑
    条件表达式（与断点同一套语法，条件为假时自动继续），暂停原因显示为观察点并高亮当前源码位置，
    同时在控制台输出 `[观察点] 信号 = 值`。
  - **时钟周期步进**：右侧「周期步进」/快捷键 Shift+F10（或信号详情「下一时钟沿」）按所选 1 位时钟信号与
    上升沿/下降沿/任意沿运行到下一个匹配时钟沿后暂停，可选时钟信号从当前仿真层次自动列出；暂停原因显示为
    「时钟沿 <信号>」。
  - **行级精度**：同一条源码行上的多条语句（如 `a=1; b=2;` 或 `#delay d=value;`）断点只停一次、单步跳过该行
    其余语句；单行循环体每次迭代仍会重新命中断点/单步停靠，避免多语句行重复停靠或循环体跳过。
- **波形查看器**：自研 Canvas 波形引擎，支持 VCD 增量读取与运行中追加、信号树/添加信号对话框、
  从信号面板拖拽信号、光标与数值显示、Shift+点击区间测量、缩放/平移/适应、进制切换
  （二进制/十六进制/十进制/**有符号十进制 sdec**/**ASCII**/八进制，点击行内进制按钮循环切换，右键菜单可直接选择）、
  总线值显示、x/z 配色、悬停提示；有符号十进制按二进制补码解释（如 8 位 `11111111` 显示 `-1`），ASCII 按字节显示
  可打印字符（`0x20..0x7E`，反斜杠转义为 `\\`），其余字节显示 `\xHH`，未知态清晰显示 `x`/`z`/`X`；
  复制值、复制「信号名 = 值」、复制全部信号值与 CSV 导出都遵循当前信号进制。信号行可**拖动调整顺序**（画布、CSV、
  选中等同步更新）；点击信号行选中后可用「上一跳变/下一跳变」在变化点之间跳转并自动滚动到可见范围；
  **双击信号行**或右键「跳转到源码声明」按仿真层次路径（如 `tb.dut.sig`）经项目索引与模块实例层级解析到信号声明，
  在编辑器中打开对应文件/行；无法定位时显示中文提示；「复制值」与右键菜单可复制当前光标处的完整信号值/「信号名 = 值」/
  全部信号值；「定宽 HEX」按端口位宽补零显示总线；「导出 CSV」导出所有已添加信号在变化时刻的取值；「导出 PNG」
  通过保存对话框导出当前波形视图；「信号组」可把当前信号**顺序、每个信号的进制与定宽 HEX 状态**一起保存为命名组
  （按项目保存在本机，兼容旧版仅保存路径的字符串数组格式）、按原顺序载入/删除并按信号名排序。
- **时间标记与区间统计**：在波形区**双击**添加多个时间标记（`M1`、`M2`…，右键菜单可添加/清除/用最近两个
  标记作为统计区间，工具栏也可清除标记）；按选中信号与统计区间（Shift+点击光标区间，或最近两个标记）
  在波形下方显示中文区间统计：跳变次数、时长、1-bit 信号的高/低/未知电平时间与占比、总线唯一值数，
  以及已知二进制总线的位宽最小值/最大值/时间加权平均值（十进制）与起止值。
- **外部波形文件（VCD/FST/LXT/LXT2/VZT）**：波形工具栏「打开波形」可直接选择外部波形文件载入当前波形视图，
  无需运行仿真；主进程对 FST/LXT/LXT2/VZT 调用 OSS CAD Suite 的 `fst2vcd` / `lxt2vcd` / `vzt2vcd`
  （stdout 捕获 VCD 文本，默认 120 秒超时、输出上限 500 MB；VCD 直接读取、上限 500 MB），转换工具依次从
  `IVSTUDIO_FST2VCD` 等环境变量、`vendor/oss-cad-suite/bin`、`resources/toolchain/oss-cad-suite/bin`、
  `resources/toolchain/bin`（平铺发行布局）与 PATH 解析（兼容 Windows `.exe`）；工具缺失或转换失败时显示中文错误。
  载入后自动添加首层信号，可继续使用信号组、标记统计、CSV/PNG 导出与参考对比（`WaveformView.loadVcdText`
  会安全重置 VCD Worker/同步解析器与视图）。
- **参考 VCD 对比**：波形工具栏「参考 VCD」选择黄金/参考波形文件（VCD/FST/LXT/LXT2/VZT，或直接把 `.vcd`
  文件拖到波形区；非 VCD 文件在波形区拖放时若可取得路径则经主进程转换），按层次信号名对比当前波形中已添加的
  信号（可勾选「对比全部同名信号」扩大到当前与参考 VCD 中所有同名信号），自动换算不同 VCD 时间精度并取两者
  重叠时间范围；报告显示一致/差异/缺失/位宽不同、首次差异时间、参考值/当前值及差异区间数，可复制文字报告，
  点击差异行可将波形光标跳到首次差异时刻并自动添加对应信号；「上一处差异 / 下一处差异」（对话框与波形工具栏）
  按差异区间起点循环跳转。通过文件对话框选择的参考波形绝对路径保存到项目 `ivstudio.json` 的 `referenceVcd`
  字段，重新打开项目时通过主进程 IPC 自动恢复参考内容（FST/LXT/LXT2/VZT 路径在恢复时同样会转换）；拖放文件
  若拿不到真实路径仅本次会话生效并在提示中说明。加载参考 VCD 后，波形上会以粉色虚线叠加参考曲线、浅红底标出
  差异区间，光标处信号值列表用红色标记不一致并在悬停提示中同时显示参考值；工具栏「叠加参考」可随时开关叠加显示。
- **大 VCD 性能**：流式 VCD 解析已移至后台 Web Worker（`src/app/vcd-worker.ts`，`scripts/build.mjs` 输出
  `vcd-worker.js`）：Worker 持有解析器并只回传增量可序列化更新（新增变量/变化点、同时间戳覆盖、timescale、
  maxTime 与当前解析时间），渲染线程维护轻量镜像供绘制、区间统计、CSV 导出与参考对比；Worker 不可用、
  返回错误或协议版本不符时自动回退同步解析（完成头部后通过已解析镜像与未处理行缓冲续接，无需整文件重读）。
  参考/黄金 VCD 仍在渲染线程同步解析（上限 200 MB，属于已知限制）。波形画布固定为滚动视口大小、仅绘制
  可见信号行并保持粘性时间标尺，列表滚动几何由信号行维持，超大信号数不再创建随行数增长的巨大 Canvas；
  信号列表行启用 `content-visibility` 与按可视区更新数值（DOM 行仍按信号数保留，属于已知限制）；
  变化点极其密集的信号在缩放后改用按像素采样绘制（参考叠加与差异区间同样有阈值降采样），避免一次
  创建/绘制数万段。运行 `npm run bench` 可查看 VCD 解析、参考对比、项目搜索与索引的合成基准表。
- **Yosys 综合与网表**：9 个综合模板（RTL 调试/保留存储器/深度优化、门级多种优化、LUT4 估算）与可编辑的
  Yosys 脚本；在临时快照中运行，未保存修改可参与综合；Yosys 错误/警告进入问题面板；输出 JSON 网表。
- **QIS 存储器查看/编辑**：网表侧栏「存储器」页显示 RAM/ROM 位宽、深度、地址范围与存储字网格，支持分页、
  HEX/BIN/DEC/SDEC 显示与在光标时刻写入并保持；「RTL · 保留存储器」模板保留 `$mem` 单元并附带源码存储
  元数据，适合查看/修改存储器初值及调试读写。支持**存储器映像导入/导出**：通过主进程文本文件对话框（`openTextFile`）
  选择 `$readmemh/$readmemb` 风格 HEX/BIN 文本（空白/逗号/分号分隔、`//` 与块注释、`@十六进制地址`、允许 X/Z、
  高位补零与位宽/地址范围校验），导入时明确选择写入**当前光标时刻**或**初始时刻 0 ns**，作为存储器存款批量写入
  并保持，只读/展开存储器与 ROM 会拒绝导入并给出中文错误；导出经系统保存对话框（`saveFile`）按当前光标时刻
  （或未就绪/只读时的初始值）生成 HEX/BIN 文本映像，非零起始地址自动写出 `@地址`，含 X/Z 混合位时提示改用 BIN。
- **原理图视图**：基于参考项目的布局/布线/符号渲染，支持子模块层次导航、缩放平移、适应、导线高亮；
  右侧显示资源统计（单元总数、触发器、LUT、存储器位、线网位、最长逻辑级数、单元类型分布）。
- **网表配色**：网表工具栏「配色…」打开简体中文配色对话框，提供默认/高对比度/经典蓝调/暖色琥珀 4 套连贯预设与
  自定义颜色（导线/数值 0/1/X/Z、输入/输出/双向端口描边与填充、单元描边/填充、总线轮廓、原理图背景、关键路径高亮、
  QIS 波形背景）；修改实时预览到原理图与 QIS 波形，取消恢复原配色，应用后持久化到 `ivstudio.json` 的
  `netlistPalette` 字段并在项目重新打开时自动恢复。
- **快速交互仿真（QIS）**：在原理图上点击单位输入端口翻转电平，多位输入在「选中项」中按二/十六/十进制写入；
  时间滑块与播放；元件/端口当前值与导线颜色实时更新；关键路径高亮与延时估算。
  侧栏「QIS 波形」页可添加信号并显示当前输入/输出波形，支持**放大/缩小/适应**按钮、**滚轮缩放**（以鼠标位置为锚点）、
  **拖动平移**和可见时间范围标签（顶部显示缩放后的起止/中点时间）；点击波形区域仍可移动时间光标，与写入/播放联动；
  默认加载/切换时序或激励后自动显示完整时间范围。「载入激励」按钮可读取 `stimulus/<顶层>.ivstim` 的时钟/输入时间线
  并应用到快速仿真（同步时间轴范围）。
- **交叉探测**：点击网表元件/端口的「跳转到 RTL 源码」回到编辑器对应行；反向支持源码 → 原理图——
  在代码编辑器顶栏「定位网表」或编辑器右键菜单「在网表中定位当前源码」（当前行或选中多行）按 Yosys `src`
  属性构建反向映射，自动切换到网表视图、进入对应子模块作用域并高亮/居中匹配元件；多处匹配时在「选中项」侧栏
  列出全部匹配并可逐项切换，仅匹配到线网时定位到所属作用域并给出提示。
- **大网表与按需渲染**：QIS 交互仿真上限提高并明确显示为图元 ≤ 50000 且位宽 ≤ 400000（超出时在状态栏和资源面板
  给出中文原因）；单个层级超过 1200 个图元时，原理图默认显示按需渲染占位页，可按名称/类型筛选图元、直接进入
  子模块或点击「渲染此层级」再生成完整布局，避免大层级打开即卡顿；资源统计与存储器侧栏按页/截断显示并跳过隐藏
  面板刷新。已知限制：Yosys JSON → Design 的层级编译仍是预先展开，超大层级完整渲染仍受 SVG/ELK 性能限制。
- **时序与关键路径**：关键路径按单元延时模型跨层级识别（已处理寄存器边界、进位链、宽单元 lane 依赖、
  存储器/FSM），资源面板显示估算关键路径延时、级数、最长逻辑级数、时钟周期与余量；「时序…」对话框可
  配置时钟周期、快速仿真结束时间及各单元类型延时（50 ps 步进，支持 0 延时），保存到 `ivstudio.json`，
  快速仿真与关键路径/余量随之更新；在子模块层级可按同一全局关键路径查看对应分段。
- **无 TB 激励（小模块快速测试）**：底部「激励」页自动读取顶层模块端口，按名称生成时钟/复位默认激励；
  可编辑每个输入的时钟参数（周期/占空比/相位/初始电平）、时间线事件（时间 + 值；可为每个输入信号选择
  二进制 / 十六进制 / 八进制 / 十进制输入并随 `ivstim` 保存，长位宽默认十六进制；`0x`/`0b`/`0o`/`0d`
  前缀始终优先，支持 `x`/`z`）、**序列**激励（`{kind:'sequence'; step; values[]}`，
  按固定步长循环输出显式二进制值列表，支持总线与 `x`/`z`，适合握手控制/数据模式），或为任意位宽输入选择确定性的
  「随机」激励（固定整数种子、更新间隔及均匀随机/随机翻转模式，由生成 TB 使用 Verilog-2005 `$random(seed)`
  产生可复现序列）；实时校验并自动保存到 `stimulus/<顶层>.ivstim`。编辑选中输入信号时显示紧凑的离线 SVG 时间线预览
  （时间轴、时钟/事件边沿与值标签、序列周期、随机范围示意）。
- **图形化时间线编辑**：时间线预览可直接交互——拖动事件标记水平调整事件时间（默认 0.1 ns 吸附，按住 Shift 为
  0.5 ns，自动限制在 `0..stopTime` 并避开已有重复时间，标记获得焦点后可用 ←/→ 调整）；点击时间线空白处按当前值
  添加事件（1 位信号自动翻转 0/1）；拖动时显示时间/值提示，事件表、校验、自动保存与 SVG 实时同步，原有表格精确
  输入保持可用。时间吸附/拖拽映射/碰撞避让/新值选择为 `src/app/stimulus.ts` 中的纯函数并有单元测试。
- **暂停时实时写入输入**：在「激励」页暂停仿真且当前调试顶层与当前生成的激励 TB 模块名一致时，输入端口编辑器提供
  「写入暂停仿真」按钮：按当前暂停时间从激励模型计算端口值（时钟/时间线/序列/随机均确定性求值），在仿真信号树中
  定位 `<TB 模块>.<端口>` 并用现有 `deposit` IPC 写入，随后刷新信号值并提示成功/失败；未暂停、仿真不是由激励页
  生成的 TB、信号树不可用或位宽不一致时按钮禁用并显示原因。限制：生成 TB 的后续定时驱动（如时钟边沿或时间线
  事件）可能在之后的仿真时刻覆盖该写入值，需要保持时请使用调试面板的「强制」。
- **输出期望值比较**：在「激励」页选择某个输出端口并输入结束时间期望值，可为该输出选择自动解析或
  二进制 / 十六进制 / 八进制 / 十进制输入（切换进制时自动转换已填写值并随 `ivstim` 保存；自动解析下不带
  前缀默认十六进制，纯 0/1 且长度等于位宽按二进制；`0x`/`0b`/`0o`/`0d` 前缀始终优先；留空不比较；
  `x`/`z`/`?` 表示忽略位）；运行到结束时间后自动比较实际输出与期望值，左侧端口列表和详情显示通过/不匹配、
  期望/实际/差异 HEX 与首个差异位，结果随 `ivstim` 保存。适合针对某组输入激励检查指定输出端口（如明密文
  算法的密文输出）。
- **多时间检查点**：顶部「检查点…」对话框可添加/删除多个检查点时间，并为每个输出端口分别填写期望值
  （每个输出端口可选择二进制 / 十六进制 / 八进制 / 十进制输入并复用 `parseExpectedSpec` 的通配符忽略位规则）；
  生成 TB 将检查点与时间线事件按时间顺序合并，
  在对应仿真时刻用 `@@STIMCHK PASS|FAIL <time_ns> <port> ...` 输出比较结果，结束时间仍使用 `@@STIMEXP`
  且 `$finish` 仅在结束时间执行一次。左侧端口摘要与详情汇总结束时间及全部检查点结果，失败时显示检查点时间。
- **激励断言**：顶部「断言…」对话框可添加 `{time; signal; op:'=='|'!='; value; radix?}` 断言，支持任意顶层输入
  或输出信号（每条断言可选择二进制 / 十六进制 / 八进制 / 十进制输入并复用 `parseExpectedSpec` 的 `x`/`z`/`?`
  通配规则）；生成 TB 将断言时刻与输入事件/检查点按时间
  合并，在对应时刻通过 `$strobe` 输出 `@@STIMASSERT PASS|FAIL <time_ns> <signal> <op> <expected> <actual>`；
  渲染进程在断言对话框/状态栏汇总结果，批量回归对任一断言失败或缺失结果判为失败。与输出检查点互补：断言可检查
  输入激励本身，也能在任意时刻检查输出响应而不只在结束时间。
- **顶层参数覆盖与端口位宽联动**：「激励」页「参数…」读写 `Stimulus.params`；读取/重新读取端口时通过
  Icarus `-P<top>.<PARAM>=<value>` 应用参数覆盖，修改参数后自动重新提取端口，使参数化端口位宽与激励配置一致
  （参数覆盖导致编译/端口提取失败时在对话框中显示错误）。
- **批量激励回归**：「激励」页「批量回归」按顺序运行 `stimulus/*.ivstim`：自动读取顶层端口（含参数覆盖）、
  生成并运行 TB、检查结束时期望值、全部输出检查点与断言；任一 `@@STIMCHK FAIL`、`@@STIMASSERT FAIL` 或缺失预期
  检查点/断言结果均判为失败，在对话框中汇总通过/失败、失败检查点/断言时间、每项耗时与总耗时及日志尾部，支持复制文字报告。
  回归完成后「仅重跑失败」按钮只重新运行失败项（IPC/runner 支持可选文件筛选列表，包含裸文件名或 `stimulus/...` 路径），
  新结果按文件合并回原结果并重新计算通过/失败与总耗时；失败项文件路径可点击，或使用「在激励页打开」按钮切换到对应
  顶层模块与激励页（若激励文件命名与顶层不一致会提示按约定读取 `stimulus/<top>.ivstim`）。
- **自动生成/预览/导出 TB**：生成标准 Verilog-2005 testbench（命名实例化与参数覆盖、时钟发生器、时间线/序列/
  随机激励、多时间检查点、断言、`$dumpfile/$dumpvars`、`$finish`），可预览、复制、导出到项目；导出后的 TB 可独立用
  iverilog/vvp 运行。暂停时可通过输入端口编辑器的「写入暂停仿真」做单点 deposit；完整的手写激励改动回写模型仍为
  后续增强（当前主要流程仍是修改激励后重新生成运行）。
- **无 TB 运行**：不用手写 testbench 即可把生成 TB 交给 Icarus 运行，波形、信号树、暂停/单步、断点
  （可设在 DUT 源码中）与普通 TB 仿真一致。
- **完全离线、简体中文单语界面**；不发起网络请求，不包含遥测或自动更新。

- **离线发行包**：`npm run package` 生成本地离线发行目录与压缩包；GitHub Actions 自动构建并提供
  Windows x64 与 Linux x64 发行包（GitHub Releases / Actions 工件）。压缩包自带 Electron、补丁版
  Icarus Verilog、Yosys/ABC、slang、对应源码、许可证与 SHA-256 校验文件，解压即可离线运行，
  不访问网络、不依赖系统安装的工具链。

完整设计见 [`docs/architecture.md`](docs/architecture.md)，验证记录见
[`docs/m0-report.md`](docs/m0-report.md)、`docs/m1-report.md`、`docs/m2-report.md`、
`docs/m3-report.md`、`docs/m4-report.md` 与 [`docs/packaging.md`](docs/packaging.md)。

## 目录

| 路径 | 说明 |
| --- | --- |
| `src/app/` | 当前应用源码（主进程、preload、渲染进程、波形、外部波形格式检测与转换 `waveform-format.ts`/`waveform-convert.ts`、VCD 解析与解析 Worker/增量协议、项目与编译、综合脚本/运行、网表视图控制器、反向交叉探测/坐标与缩放纯函数、端口提取、激励模型与 TB 生成、语言索引与索引 Worker、slang lint、Verible 风格检查与格式化 `verible.ts`、命令面板模糊匹配/快速打开、导航历史、模块实例生成、Verilog 折叠范围纯函数、FSM 状态机提取与状态图布局 `fsm.ts`/`fsm-view.ts`、模块依赖分析/分层布局/SVG 生成 `dependency-graph.ts`、检查与断言总览解析/扫描、模块文档与头注释生成纯函数、端口/参数内联提示纯数据生成 `inlay-hints.ts`、快速修复规划 `quick-fixes.ts`） |
| `src/ivdbg-client.ts` | 补丁版 `vvp` 调试服务器的 Node 客户端 |
| `src/icarus-vcd.ts` | 自动 VCD 探针模块生成 |
| `src/*.ts`（其余） | 从参考项目移植并继续使用的网表/QIS/原理图/布线/lint 数据等模块，以及新增纯模块 `netlist-palette.ts`（配色预设与规范化）、`memory-image.ts`（存储器文本映像解析/导出/存款校验）；参考项目旧界面与未使用文件已清理 |
| `vendor/iverilog/` | Icarus Verilog v13_0 源码压缩包、IDE 调试补丁、构建脚本 |
| `test/app-suite.ts` | 波形格式扩展名检测/转换器命令映射/转换器错误与输出上限/FST·LXT2·VZT→VCD 条件往返测试、VCD 解析/格式化（含 sdec/ASCII 进制）、波形仿真路径→源码声明解析器、VCD Worker 增量协议与分块等价性/同步回退续接、参考 VCD 对比与差异区间导航/全同名选择、波形信号组元数据/行重排/区间统计纯函数、项目搜索/替换（含跨行正则与替换预览）、Icarus 诊断解析、项目模型与配色/Verible 配置规范化、目录/文件路径移动删除、自动保存存储迁移、项目模板与安全创建、QIS 波形缩放/平移纯函数、大网表阈值策略、模块层级树、模块依赖图（DAG 分层、外部依赖、TB 区分、未使用根、扇入/扇出、环/SCC、筛选与确定性布局/SVG 转义）、FSM 状态机提取与状态图 SVG 布局、探针生成、激励时间吸附/暂停仿真值计算、命令面板模糊匹配/快速打开排序、导航历史栈、模块实例签名与生成、Verilog 折叠范围纯函数、检查与断言总览解析/筛选/目录扫描、模块 Markdown 文档与注释头生成/转义、源码注释提取（行/块/多行/空行分隔/Markdown 转义/插入头注释保留说明）、端口/参数内联提示数据、快速修复规划（缺失 include、模块骨架、wire 声明与位宽推测）、Verible 参数校验/输出解析单元测试 |
| `test/ivdbg-suite.ts` | 调试协议端到端测试（断点、单步/步过/步入/跳出、调用栈源码位置、单行循环与多语句行精度、观察点、时钟沿步进、暂停、读写信号、`$stop`、自动 VCD） |
| `test/session-suite.ts` | 主进程仿真会话集成测试（编译、断点映射、条件断点/日志点、观察点及条件自动继续、时钟周期步进、调用栈位置、信号、VCD、错误诊断、未保存覆盖、自动 VCD 选择） |
| `test/synthesis-suite.ts` | Yosys 脚本/诊断/统计/运行测试（含 QIS 可读性与门级/LUT4 模板） |
| `test/stimulus-suite.ts` | 无 TB 激励模型、二/十/十六/八进制输入与输出期望/断言解析格式化、序列激励与生成 TB 循环、图形化时间线吸附/拖拽/插入/碰撞纯函数、暂停仿真值（时钟/时间线/序列/随机）与信号名解析、输出期望值/多时间检查点/断言解析与校验、SVG 时间线/序列预览、随机激励确定性、生成 TB 与独立运行、参数覆盖端口提取、批量回归（含检查点与断言失败/缺失、失败筛选重跑与耗时）与 SimSession 集成测试 |
| `test/language-suite.ts` | Verilog-2005 项目符号索引（include 感知宏预处理与环保护、宏定义/条件、generate-if 常量裁剪、函数/任务与命名块作用域、索引序列化）、slang lint 中文诊断测试，以及 Verible 参数校验/输出解析/缺失与禁用场景/真实二进制定位格式化与风格检查集成测试（工具缺失时跳过集成） |
| `test/suite.ts` | 参考项目原有网表/原理图/QIS 测试，以及存储器映像解析/导出/只读与错误校验、反向交叉探测映射纯函数测试 |
| `scripts/` | 构建、测试、性能基准、离线打包脚本（`build.mjs`、`test-*.mjs`、`bench.mjs`、`package.mjs`） |
| `docs/` | 架构决策与阶段报告 |

## 开发环境

- Node.js ≥ 22（当前 22.14）
- 构建补丁版 Icarus Verilog 需要：C/C++ 编译器、make、flex、bison、gperf
  （仅构建时需要；发行包运行时不需要）
- 参考项目单元测试与 M2 综合测试需要 Yosys（`yosys` 在 PATH 或 `IVSTUDIO_YOSYS`），参考项目单元测试另需要 `slang`
- 外部波形转换测试与运行时功能需要 OSS CAD Suite 的 `fst2vcd` / `lxt2vcd` / `vzt2vcd`
  （`vcd2fst` 等仅用于生成测试样本）；缺少时相关往返测试自动跳过，打包脚本会随包复制转换工具
- 可选：Verible 官方固定版本（`v0.0-4318-g18044dc8`，解压到 `/tmp/opencode/verible`、`vendor/verible` 或设置
  `IVSTUDIO_VERIBLE_DIR`）用于本地风格检查/格式化与集成测试；未安装时相关集成测试自动跳过
- Windows 构建补丁版 Icarus 需要 MSYS2 MinGW64（`gcc`、`make`、`flex`、`bison`、`gperf`、`patch`），
  并由 GitHub Actions 自动完成

```sh
npm ci
npm run typecheck
npm test              # 参考项目单元测试（参考基线）
npm run test:app      # 应用单元测试
npm run ivdbg:build   # 构建补丁版 Icarus Verilog 到 vendor/iverilog/out
npm run test:ivdbg    # 调试服务器端到端测试
npm run test:session  # 仿真会话集成测试
npm run test:synthesis # Yosys 综合脚本、统计与运行测试（需要 yosys）
npm run test:stimulus  # 无 TB 激励、序列/断言/图形化时间线纯函数、生成/导出 TB、期望值/检查点/断言比较、随机/预览、参数端口提取与集成测试
npm run test:language  # 项目符号索引 / 语言服务数据、slang lint 与 Verible 检查/格式化测试（slang/Verible 缺失时跳过对应集成）
npm run test:all      # 依次运行以上全部测试
npm run bench         # 纯 Node 性能基准（VCD 解析/参考对比/项目搜索/索引，约 1 秒，仅供观察，不设严格阈值）
npm run build         # esbuild 打包到 dist/
npm start             # 构建并启动 Electron（需要图形会话）
```

启动时默认打开上次的项目；开发调试时可用环境变量直接指定项目目录：

```sh
IVSTUDIO_PROJECT=/path/to/project npm start
```

在部分 Linux 环境（如容器/无 setuid 沙箱）下开发运行可能需要：

```sh
node_modules/electron/dist/electron . --no-sandbox
```

## 获取离线发行包

推荐直接从 GitHub Releases 下载对应平台压缩包（解压即用，无需安装或联网）：

- Linux x64：`Icarus-Studio-<版本>-linux-x64.tar.gz`，解压后运行 `./icarus-studio`；
- Windows x64：`Icarus-Studio-<版本>-win32-x64.zip`，解压后运行 `Icarus Studio.exe`。

每个压缩包旁附带 `.sha256` 校验文件。压缩包内 `resources/toolchain/` 已包含全部运行时工具链，
`resources/source/` 包含本项目与 Icarus Verilog 对应源码。在无网络环境中解压后可直接使用；
Linux 下如需校验：`sha256sum -c Icarus-Studio-<版本>-linux-x64.tar.gz.sha256`，
Windows 下可用 `Get-FileHash <文件> -Algorithm SHA256` 对照 `.sha256` 中的值。

如未发布 Release，可在 GitHub Actions 的 `Offline packages` 工作流运行记录中下载
`Icarus-Studio-linux-x64` 或 `Icarus-Studio-windows-x64` 工件。工作流在推送到 `main`、
手动 `workflow_dispatch` 或推送 `v*` 标签时自动构建双平台发行包；推送版本标签还会自动创建
GitHub Release。详见 [`docs/packaging.md`](docs/packaging.md)。

## 本地离线打包

打包过程完全离线，不访问网络。需要本机已有：

- `vendor/iverilog/out`（先运行 `npm run ivdbg:build`）；
- 一份 OSS CAD Suite（默认 `/opt/oss-cad-suite`，或用 `--toolchain` / `IVSTUDIO_OSS_CAD_SUITE` 指定）；
- 官方 Verible `v0.0-4318-g18044dc8` 发行包解压目录（默认检查 `vendor/verible` 与 `/tmp/opencode/verible`，
  或用 `--verible-dir` / `IVSTUDIO_VERIBLE_DIR` 指定；需包含 `verible-verilog-format` 与
  `verible-verilog-lint`，打包只复制这两个二进制、许可证与来源说明）；
- 本地 Electron 压缩包（`runtime/electron-v<版本>-<平台>-x64.zip`、`~/.cache/electron` 缓存，
  或通过 `--electron-zip` 指定；不会自动下载）。

```sh
npm run package:dir    # 只生成 release/Icarus-Studio-<版本>-<平台>-x64 目录
npm run package        # 生成目录 + tar.gz（Linux）/ zip（Windows）+ .sha256
# 或直接指定选项：
node scripts/package.mjs --platform linux --toolchain /opt/oss-cad-suite --verible-dir /tmp/opencode/verible --electron-zip /path/to/electron.zip
```

Linux x64 发行目录约 494 MB、`.tar.gz` 约 187 MB（含 Electron、补丁版 Icarus、Yosys/ABC/slang
运行库子集、Icarus/Yosys 源码与许可证；另含 Verible 格式化/风格检查二进制与许可证/来源说明）。打包产物保存在 `release/`（已 git 忽略）。
已验证在清空工具链环境变量且 `PATH=/usr/bin:/bin` 时，发行包内的补丁版 Icarus、Yosys/ABC、slang
可完成编译检查、综合、LUT4/ABC 映射、仿真与激励端口提取。Windows x64 由 GitHub Actions 在
`windows-latest` 上使用 MSYS2 MinGW64 构建补丁版 Icarus、打包并执行打包后工具链冒烟测试。
详见 [`docs/packaging.md`](docs/packaging.md)。

## 致谢与借鉴项目

本项目的界面、工具链集成、语言服务与验证流程借鉴、复用了以下开源项目，在此向原作者、维护者与贡献者致以感谢。

### 直接借鉴、修改或内置源码的项目

- **[Verilog-IDE](https://github.com/SaraFanzee/Verilog-IDE)**（MIT，Copyright (c) 2026 SrarFanzee）
  - 本项目初始的 `src/`、`scripts/`、`test/` 结构与大量代码从该项目移植并改造；保留了其网表/QIS 快速仿真
    （`design.ts`、`simulation.ts`、`critical-path.ts` 等）、原理图与符号/布局/布线
    （`schematic.ts`、`schematic-nets.ts`、`symbols.ts`、`routing.ts`、`optimize-layout.ts` 等）、
    lint 规则中文释义与诊断映射（`lint-config.ts`、`lint-rules.ts`、`diagnostic-zh.ts`、
    `diagnostic-message.ts` 等）以及原有测试基线；并在此基础上重写了工作台界面、Icarus 编译/仿真/调试、
    波形查看器、激励与输出期望值比较、综合及离线打包流程。
  - 参考项目的旧界面与未使用文件已清理，但 MIT 许可证原文与版权声明完整保留在
    [`LICENSE.Verilog-IDE-MIT`](LICENSE.Verilog-IDE-MIT)。**特别感谢 SaraFanzee 及 Verilog-IDE 贡献者。**

- **[Icarus Verilog](https://github.com/steveicarus/iverilog)**（GPL-2.0-or-later）
  - 使用上游 **v13_0** 源码（`vendor/iverilog/iverilog-13_0.tar.gz`），并修改 `vvp` 增加 IDE 调试服务器
    补丁（`vendor/iverilog/patches/0001-vvp-ide-debug-server.patch`），作为编译、仿真与源码级调试后端。
  - 感谢 **Stephen Williams** 与 Icarus Verilog 全体贡献者；对应源码、补丁与构建脚本随仓库及离线发行包提供。

- **[Yosys](https://github.com/YosysHQ/yosys)**（ISC）
  - 作为综合、网表 JSON 导出（`write_json`）、资源统计与离线工具链的核心组件；感谢 **YosysHQ** 与贡献者。

- **[ABC](https://github.com/berkeley-abc/abc)**（BSD 类许可；随 Yosys 以 `yosys-abc` 形式分发）
  - Yosys 调用的逻辑优化与工艺映射（门级/LUT）引擎；感谢 **Berkeley Logic Synthesis and Verification Group**。

- **[slang](https://github.com/MikePopoloski/slang)**（MIT）
  - 作为严格 Verilog 语法/语义检查（lint）与诊断后端，并复用参考项目的中文诊断规则映射；
    感谢 **Michael Popoloski** 与 slang 贡献者。

- **[Verible](https://github.com/chipsalliance/verible)**（Apache-2.0）
  - 使用官方固定版本 `v0.0-4318-g18044dc8` 的 `verible-verilog-format` 与 `verible-verilog-lint` 二进制，
    作为 Verilog 风格检查与代码格式化后端；离线发行包仅在 `resources/toolchain/verible/` 中附带这两个二进制
    及许可证/来源说明（见 `vendor/verible/` 与 `THIRD_PARTY_NOTICES.md`），未修改二进制本身。
    感谢 **Chips Alliance** 与 Verible 贡献者。

- **[OSS CAD Suite](https://github.com/YosysHQ/oss-cad-suite-build)**（YosysHQ 维护的开源 EDA 工具集合）
  - 离线发行包中的 Yosys、ABC（`yosys-abc`）、slang 二进制、共享库闭包、`share/yosys` 数据与许可证取自
    该工具集发布包（仅保留必要子集）；感谢 YosysHQ 以及其中所有上游项目的作者。

### 运行时与开发依赖

- **[Electron](https://github.com/electron/electron)**（MIT）— 桌面应用运行时；
- **[Monaco Editor](https://github.com/microsoft/monaco-editor)**（MIT）— 代码编辑器；
- **[elkjs](https://github.com/kieler/elkjs)**（EPL-2.0）— 原理图自动布局；
- **[esbuild](https://github.com/evanw/esbuild)**（MIT）、**[TypeScript](https://github.com/microsoft/TypeScript)**（Apache-2.0）、
  **[Node.js](https://nodejs.org/)**（MIT）— 构建、类型检查与运行环境；
- **[tar-stream](https://github.com/mafintosh/tar-stream)**（MIT）— 打包脚本依赖；
- 以及 npm 间接依赖，其版权与许可证归各自作者所有。

完整第三方声明、许可证与随发行包分发组件的来源说明见
[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)、[`LICENSE.Verilog-IDE-MIT`](LICENSE.Verilog-IDE-MIT)
以及离线发行包内的许可证文件。

## 许可证

本项目以 **GPL-3.0-or-later** 发布（见 `LICENSE`）。参考项目 Verilog-IDE 代码为 MIT 许可（见
`LICENSE.Verilog-IDE-MIT`），其 MIT 许可与 GPL-3.0-or-later 兼容；Icarus Verilog 补丁与源码遵循
GPL-2.0-or-later；Verible 二进制为 Apache-2.0 许可；第三方组件声明见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)。
