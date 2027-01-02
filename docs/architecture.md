# 架构与设计决策

> 状态：2027-01-02，项目正式命名为「织芯 VeriLoom」并启用新图标与精简 README；M4 语言服务、slang 检查、离线打包、旧文件清理与 GitHub Actions 双平台打包完成后，完成全量功能与 UI 审计增强：激励多时间检查点/随机/序列/图形化时间线/断言/参数覆盖、工作台目录与恢复管理/新建项目模板、VCD Worker 与虚拟化/参考与多协议波形/区间统计、FSM 状态机、模块依赖图、检查/文档与自动化、命令面板与导航、调试观察点/时钟步进/调用栈位置/行级精度、FST/LXT/LXT2/VZT 与 Verible 格式化/风格检查、源码注释文档提取、内联提示与快速修复集成等。仓库名与内部项目配置/环境变量（`ivstudio.json`、`IVSTUDIO_*`）为兼容保留。
> 仓库：<https://github.com/1183710103/icarus-studio>

## 1. 产品定位与固定约束

| 项目 | 结论 |
| --- | --- |
| 形态 | 独立 Electron 桌面应用，TypeScript 全栈；沿用参考项目技术栈（Monaco、esbuild、elkjs、无前端框架） |
| 平台 | Windows + Linux（macOS 暂不承诺；M0 仅验证了 Linux x86_64） |
| 语言/方言 | Verilog-2001 / Verilog-2005（`-g2001` / `-g2005`），不支持 SystemVerilog |
| 界面语言 | 简体中文单语，不做语言切换 |
| 网络 | 完全离线；不请求网络、不做遥测/自动更新；最终发行包随附全部工具链 |
| 范围 | 仿真 IDE：项目管理、编辑与语言服务、TB 仿真调试、无 TB 快速激励、Yosys 网表/原理图/资源统计、FSM 状态机图查看、模块依赖图查看。不做 FPGA 实现/下载、不含 AI |
| 开源许可 | GPL-3.0-or-later；参考项目（MIT）代码保留声明；Icarus 补丁按 GPL-2.0-or-later 发布 |

## 2. 技术决策

1. **核心在主进程**：Electron 主进程承担项目、工具调用、调试会话（Node）；渲染进程与 Web Worker
   负责 UI、布局布线、网表仿真、波形解析等重计算。不另起独立 daemon。
2. **两套仿真引擎，职责分离**：
   - **Icarus Verilog**：RTL/TB 仿真的权威引擎；负责 TB 仿真、无 TB 时自动生成壳 TB 的运行、
     源码调试、波形。
   - **QIS（参考项目的 TS 四态网表仿真器）**：作用于 Yosys `write_json` 网表，用于原理图的
     实时值着色、点击翻转输入、波形里编辑输入、关键路径、存储器编辑、小中规模网表快速验证。
   - 两者不混用结果；同一份 `Stimulus` 模型可作为两边的输入。
3. **Icarus 补丁**：维护一个尽量小的补丁，内置 `vvp` 调试服务器（见 `vendor/iverilog/README.md`）。
   没有单独的外部 VPI 插件进程；信号读写通过 `vvp` 内部 VPI 接口完成，避免跨平台加载与符号导出问题。
   调试服务器在暂停前刷新 MCD 输出与 VCD 转储，保证暂停时波形已落盘。
   后续继续尝试把行级调试钩子整理成可上游的形式。
4. **无 TB 激励**（M3）：统一 `Stimulus` 模型（时钟/复位/输入时间线/序列/随机/等待/检查），
   Icarus 后端生成标准 Verilog-2005 壳 TB 运行并作为权威流程；QIS 后端复用同一模型做即时交互；
   支持一键导出普通 TB（不依赖 IDE 运行时）。MVP 允许“改激励→重新编译运行”（小模块编译很快），
   暂停时通过 `ivdbg` force/deposit 作为增强并记回激励。
5. **语言服务**：自研轻量 TypeScript 语言服务，tree-sitter-verilog 做结构/符号索引；
   slang 仅做 lint（`--std 1364-2005`），复用参考项目的规则配置与中文诊断；
   Icarus 编译诊断作为最终依据。不引入外部 LSP 二进制。
6. **波形查看器**：新写（参考项目 `wave.ts` 不直接复用），VCD 流式解析 + 实时追加；
   Icarus 与 QIS 数据源统一成同一波形模型。实时 VCD 解析放在 `vcd-worker.js` Web Worker 中，
   通过带协议版本/代次/请求 ID 的增量消息（`vcd-worker-core.ts`）向渲染线程发送可序列化增量；
   Worker 不可用或异常时回退同步解析器，参考 VCD 对比解析仍保留在渲染线程。画布只分配视口大小，
   随滚动位置虚拟绘制可见信号行。进制在原有 bin/hex/dec/oct 基础上增加二进制补码有符号十进制（`sdec`）
   与字节 ASCII（`ascii`，不可打印字节转义为 `\xHH`，未知态显示 x/z/X），统一由 `vcd.ts` 的纯函数
   `formatValue` 提供，波形值列表、复制与 CSV 导出共用。信号跳转源码声明由纯解析器
   `wave-signal-reveal.ts` 根据项目索引的模块实例链（`tb.dut.sig` → 模块/实例/信号）解析，配置的顶层名
   作为路径缺省作用域与生成 TB 包装层的回退；渲染进程只负责打开文件与行号，失败时给出中文提示。
   外部波形文件（VCD/FST/LXT/LXT2/VZT）由主进程 `dialog:openWaveformFile` 读取：VCD 直接读取文本，
   FST/LXT/LXT2/VZT 通过 `waveform-format.ts` 的格式/转换器映射调用 `fst2vcd`/`lxt2vcd`/`vzt2vcd`
   （`waveform-convert.ts` 异步 spawn、捕获 stdout、输出上限与超时），转换工具路径在 `toolchain.ts` 的
   `waveformConverters` 中解析并随离线包分发；渲染进程收到 `{path,name,text,format}` 后用
   `WaveformView.loadVcdText()` 重置 Worker/解析器并载入当前波形视图，参考对比与项目 `referenceVcd`
   恢复同样复用该转换读取流程。
7. **网表/原理图**：直接改造复用参考项目的 `design/cells/simulation/native-memory/schematic/symbols/
   routing/optimize-layout/critical-path/memory*` 等模块，补充：配色预设/自定义持久化（`netlist-palette.ts`）、
   存储器文本映像导入导出（`memory-image.ts`）、大层级按需渲染占位与 QIS 阈值策略（`netlist-scale.ts`）、
   双向交叉探测（`cross-probe.ts`）、资源统计、中文单语、Verilog-2005 约束。
8. **界面汉化与离线**：M1 清理参考项目的双语切换与 SystemVerilog 入口；打包时内置补丁版
   Icarus、Yosys、slang、Verible 及数据文件，禁用 Electron 远程内容。
9. **FSM 状态机视图（新增，纯前端启发式）**：不引入额外解析依赖，`src/app/fsm.ts` 以自研容错词法/语句解析器
   从项目全部 Verilog 源（优先使用编辑器未保存模型）提取状态机：候选状态寄存器为时钟 always 块中赋值且位宽 > 1
   的 reg（要求用于 `case/casez/casex`、状态比较或存在多个常量/参数转移目标，算术计数器被排除）；解析
   parameter/localparam 状态名与二/八/十/十六进制编码及简单常量表达式；支持单段式时钟块、两段式
   `state <= next_state` + 组合 next_state 块、简单 if/else 状态机、同步/异步复位分支与 `initial` 回退；
   case 分支/if-else 条件转为边标签（else 条件取反组合，casez/casex 通配标签匹配状态），并尽力记录分支内
   Moore/Mealy 输出赋值；所有失败降级为中文 warnings 并限制 token/模块/状态/转移数量，永不抛出。
   `src/app/fsm-view.ts` 为纯布局/SVG 生成：状态数 ≤ 8 用圆形布局、更多用网格布局，自环用贝塞尔环、互逆边分侧弯曲、
   复位状态用左侧虚线箭头标记；渲染进程对话框提供多个状态机选择、深色 SVG、滚轮锚点缩放/拖动平移/适应、
   右侧状态/转移列表与「行 N」源码跳转；入口包括顶栏、编辑器右键、文件树右键与 Ctrl+Alt+M。
   限制：启发式不覆盖复杂表达式/三目状态赋值、跨模块层次 FSM、输出完整组合逻辑推导；密集图标签可能重叠。
10. **检查总览与自动文档**：项目级检查总览由主进程 IPC `stimulus:listChecks` 读取项目根 `stimulus/*.ivstim`，
   解析归一化/警告逻辑是纯函数 `src/app/checks-overview.ts`（不依赖 Node/DOM，可在渲染进程做标签/搜索筛选），
   目录扫描在 `src/app/checks-files.ts`；模块文档与 Verilog 头注释基于现有 `verilog-index.ts` 符号生成，
   纯函数位于 `src/app/module-docs.ts`，不调用外部工具且不联网。头注释生成对动态文本转义 `*/` 与 `/*` 并折叠换行，
   导出到项目 `docs/modules.md` 前要求用户确认。
11. **模块依赖图（新增，纯前端分析 + SVG）**：不新增依赖，`src/app/dependency-graph.ts` 复用
   `verilog-index.ts` 的模块/实例符号（`kind: 'instance'`，`detail` 为模块类型）与 `module-hierarchy.ts` 的
   TB 分类（新增共享 `classifyTestbenchModules`/`moduleInstanceRefs` 导出），构建有向边「实例化模块 → 被实例化模块」，
   合并同类型实例数量与 `{instance,file,line}` 位置。节点含项目模块与外部/未知类型，字段包含 TB/顶层/根模块/未使用/环标记、
   扇入/扇出（不同模块数）与实例入/出计数、传递依赖闭包与反向依赖闭包；使用 Tarjan 求强连通分量并枚举有界简单环
   （自环 `['m']`，其余按最小模块名规范化起始），可选对 `sources` 做词法扫描报告重复 `module` 定义（索引本身保留首个定义）。
   布局为空图/无匹配安全降级：按 SCC 缩点的最长路径分层（环内节点同层），层内按模块名代码单元序稳定排序，节点固定尺寸，
   向前边底部→顶部三次贝塞尔、同层边向下弧线、回边绕右侧留白、自环贝塞尔环，外部边虚线、环内边/节点高亮，SVG 内置箭头
   marker、计数标签、TB/未知/未用/环徽标与 XML 转义。渲染进程对话框支持模块名筛选、隐藏测试平台/仅显示环内/显示外部开关、
   滚轮锚点缩放/拖动平移/双击适应与放大缩小适应按钮；右侧汇总顶层、根/未使用/外部/环/重复定义中文警告与模块卡片
   （标记与依赖边列表），点击 SVG 节点/边或右侧条目经 `openFile` 跳转到模块声明或实例行（外部模块跳至首个实例位置）。
   入口覆盖顶栏「依赖图」、模块树/文件树右键、编辑器右键、命令面板与 Ctrl+Alt+D。限制：不展开 generate 迭代/
   预处理宏动态生成的模块；重复定义仅诊断；大型稠密图横向较宽，依赖缩放平移；依赖图对话框不改变底部停靠标签。
11. **Verible 风格检查与格式化**：新增主进程模块 `src/app/verible.ts`（IPC `verible:lint` /
   `verible:format`），封装官方 Verible `v0.0-4318-g18044dc8` 的 `verible-verilog-lint` 与
   `verible-verilog-format`：
   - 参数解析不使用 shell（`spawn(..., { shell: false })`），额外参数按白名单校验并拒绝 shell 元字符与
     危险选项（如 `--inplace`、`--flagfile`、`--rules_config` 不能通过额外参数绕过规则文件安全路径）；
   - 风格检查复用 `createOverlay` 把未保存编辑覆盖到临时项目副本，支持内置规则集（default/all/none）或
     项目内相对路径规则文件（`safeResolve` 后传 `--rules_config=<abs>`），解析
     `path:line:col[-col]: message [Style: ...] [rule]` 与语法/词法错误输出为 `Diagnostic[]`
     （`source: 'verible'`，映射回项目相对路径，规则违例为 warning、语法/词法错误为 error）；
   - 格式化通过 stdin/stdout 调用 `verible-verilog-format`（`--failsafe_success=false`），支持全文件与
     `--lines=start-end` 选区行范围、项目级格式化参数白名单校验；失败/超时/缺失工具返回中文错误；
   - `ProjectConfig` 新增 `styleLint`（`enabled/preset/rulesFile/args`，旧配置自动补默认值）与 `formatter.args`，
     项目设置对话框提供对应字段；渲染进程在编译检查/保存时并行运行 slang 与 Verible lint，合并诊断并带
     `verible` 来源标签，禁用时跳过，未安装时在控制台记录一次性中文提示且不阻塞编译；
   - 渲染进程提供命令面板「使用 Verible 格式化当前文件」/「格式化选区（Verible）」、编辑器右键
     「格式化文档（Verible）」与 `Shift+Alt+F`，结果以可撤销的 Monaco 编辑应用并尽量保留光标/选区；
   - 工具链检测优先级：`IVSTUDIO_VERIBLE_FORMAT`/`IVSTUDIO_VERIBLE_LINT` → `IVSTUDIO_VERIBLE_DIR` →
     `vendor/verible/bin` → 发行包 `resources/toolchain/verible/bin` → `resources/toolchain/bin` → `PATH`。
13. **源码注释文档提取、内联提示与快速修复（新增，纯函数 + Monaco 轻量集成）**：
   - 模块文档：`verilog-index.ts` 在索引模块与端口/参数符号时，从预处理后文本中提取声明紧邻上方连续的 `//`/`/* ... */`
     前导注释（支持单行、多行块注释、相邻多行合并；空行或代码行分隔即断开，不关联；保留非活动 `` `ifdef`` 分支裁剪语义），
     存入 `ModuleInfo.docComment`/`SymbolInfo.docComment` 并随 Worker 索引序列化传输；`module-docs.ts` 优先采用提取说明，
     无说明回退 `待补充`，去掉注释标记并规范化 `/*`/`*/`，Markdown 表格单元格转义 `|` 且兼容已有 `\|`；生成的
     Verilog 头注释在参数/端口行附带已有说明并继续转义 `*/`/`/*`。
   - 内联提示：`inlay-hints.ts` 只消费项目索引的 `portLabel`/`paramLabel` 出现记录（`verilog-index.ts` 新增命名参数覆盖标签
     提取与目标 parameter 解析），在可见行范围生成中文提示：命名端口按目标端口方向/范围显示 `输入 8位`、`输出 1位` 等
     （非字面量范围显示原范围文本），命名参数覆盖显示 `参数=8`（优先覆盖表达式，其次参数默认值）；默认跳过未解析端口以降低噪声，
     可通过选项返回 `未找到`。渲染进程注册 Monaco `InlayHintsProvider`，编辑防抖重建索引后触发刷新；默认开启，
     状态存 `localStorage`，命令面板/编辑器右键「切换端口/参数内联提示」可切换，主题中配置了低对比度内联提示配色。
   - 快速修复：`quick-fixes.ts` 纯规划器按选区/光标命中的索引出现记录生成动作：未解析 `` `include`` → 创建缺失头文件并打开
     （解析为项目内相对当前文件的安全路径，拒绝越界与绝对路径，仅 `.v`/`.vh`，含 `..` 时要求确认，已存在则跳过）；
     未解析模块实例类型 → 创建模块定义文件（按同一实例语句内 `portLabel` 生成带 `input wire` 占位端口的模块骨架，
     优先当前目录或 `rtl/`，避开已有文件）；未解析标识符引用 → 在模块内声明 wire（根据同行端口连接目标位宽、标识符后
     `[msb:lsb]` 或定宽字面量推测范围，在最后一个模块级声明语句后或 `endmodule` 前插入，使用已有缩进）。
     渲染进程注册 Monaco `CodeActionProvider`（`quickfix`）与创建文件命令，创建后刷新项目/索引并打开新文件；
     字符串/注释/系统任务不会进入索引引用，因此不会误报。限制：不处理非 `.v`/`.vh` include 文件，不推断跨行连接位宽，
     生成模块骨架端口方向/位宽为占位值，需用户按设计调整；不改变底部停靠标签与顶栏布局。

## 3. 进程与数据流

```
Electron 渲染进程（TS + Monaco + 各面板）
   │  类型化 IPC / Web Worker postMessage
Electron 主进程（Node）
   ├─ 项目文件、运行配置、未保存文件覆盖目录
   ├─ 工具调用：iverilog、vvp（带 -d port）、yosys、slang、verible-verilog-format、verible-verilog-lint
   ├─ 调试会话：IvdbgConnection（src/ivdbg-client.ts）↔ 127.0.0.1 调试端口
   └─ 波形/VCD 数据分发
Web Workers：布局布线、QIS 网表仿真、波形解析（VCD Worker）、语言索引
```

### 调试会话（M0 已实现）

1. 主进程 `iverilog -g2005 -pfileline=1 ... -o sim.vvp` 编译。
2. 选择空闲端口，启动 `vvp -d <port> sim.vvp`；补丁版 `vvp` 在 127.0.0.1 监听。
3. 客户端连接后收到 `READY`，可先 `FILES`/`TREE`/`BP`；发送 `GO` 或 `STEP` 开始仿真。
4. 命中语句标记时，补丁 `vvp` 的 `%file_line` 钩子检查断点/单步/暂停请求（并用指令地址 `cp`
   合并同一源码行内顺序执行的多条语句标记），发送
   `STOP\t<reason>\t<file>\t<line>\t<time>[\t<detail>]` 并进入命令循环。
5. 暂停期间客户端可 `GET`/`SET`/`RELEASE`/`TIME`/`STACK`/`WATCH`/`STEPCYCLE` 等；
   `CONT`/`STEP`/`STEPO`/`STEPU`/`STEPCYCLE` 恢复运行。观察点通过 VPI `cbValueChange` 回调记录变化，
   在调度循环安全点暂停；条件表达式与日志点由主进程读取暂停时的信号求值，条件为假自动继续。
6. 调用栈 `STACK` 返回每帧作用域名与源码文件/行号；正常结束发送 `EXIT\t<time>`。

协议细节、限制与构建方式见 `vendor/iverilog/README.md`。

## 4. 参考项目复用清单

| 参考项目模块 | 处理 |
| --- | --- |
| `design.ts`, `protocol.ts`, `cells.ts`, `simulation.ts`, `sim-worker.ts`, `native-memory.ts` | 已原样移植，M2 改造（Verilog-2005、资源统计、Stimulus 接入） |
| `schematic.ts`, `symbols.ts`, `routing.ts`, `schematic-nets.ts`, `optimize-layout.ts`, `layout-worker.ts`, `critical-path.ts`, `memory*.ts` | 已移植并持续增强（层次导航、搜索、导出、LOD、双向交叉探测、配色、存储器映像、按需渲染） |
| `lint-rules.ts`, `diagnostic-zh.ts`, `lint-config.ts` | 已移植，M4 接入自研语言服务 |
| `backend.ts`, `main.ts`, `preload.ts`, `workspace.ts`, `i18n.ts`, `style.css`, `index.html`, `tabs.ts`, `source-editor.ts` | 作为骨架参考，M1 重写为中文单语项目制工作台 |
| `wave.ts` | 已被 `src/app/vcd.ts` + `src/app/waveform.ts` 新波形引擎取代（旧文件仅保留不参与构建） |
| 旧界面文件（`main.ts`/`renderer.ts`/`workspace.ts`/`index.html`/`style.css` 等） | 已被 `src/app/` 新工作台取代，不参与当前构建；M2 清理 |
| `test/suite.ts` | 已移植并通过（网表/QIS/布线/存储器回归） |
| `synthesis-script.ts`, `synthesis-settings.ts` | 已移植，M2 按 Verilog-2005 / `read_verilog` 改造 |

## 5. 里程碑

- **M0 技术验证（已完成）**：补丁版 `vvp` + 调试服务器 + TS 客户端 + 端到端测试；仓库骨架与参考项目模块移植；`npm test`、`npm run typecheck`、`npm run build` 通过。
- **M1 编辑器 + TB 仿真（核心已交付，见 `docs/m1-report.md`）**：
  - 中文单语离线工作台骨架（项目树、标签页、面板布局、CSP、无远程资源）——已完成；
  - 项目文件与运行配置、`iverilog` 编译诊断、`vvp` 运行、控制台（含标准输入行，非完整 PTY）——已完成；
    文件树支持右键目录/文件新建、重命名、删除（目录递归删除；同步标签/文档路径、断点、自动保存记录与 `files`/`includes` 配置，
    拒绝项目根目录与越界路径，仿真运行/暂停时阻止修改）；支持文件/目录行拖放到目录行或项目根目录移动，
    显示放置目标，未保存修改先确认并保留内容——已完成；
    项目内搜索/替换（普通文本/正则/大小写/全词、跨行正则与起止行列映射、结果跳转、替换预览与应用）——已完成；
    未保存编辑本地自动保存/项目重开恢复（`localStorage` 按项目路径存储，记录 `{text, savedAt}` 并兼容旧版字符串条目，
    保存/关闭后清理，窗口关闭/刷新前刷写待写计时器；「恢复数据」管理器列出保存时间与预览，支持逐条恢复/丢弃与清空全部）——已完成；
    「新建项目」向导（顶栏/欢迎页）由主进程安全创建目标目录、`ivstudio.json` 与模板源文件（空项目/计数器示例/组合逻辑示例，
    可自定义项目名与顶层测试平台名，非空目录需确认覆盖）并自动打开——已完成；
    主要图标按钮与对话框关闭按钮补充 `aria-label`（保留中文 `title` 提示）——已完成；
    最近项目记录（`settings.json` 保存最多 10 个路径，顶栏菜单与欢迎页快速打开，不存在路径自动清理）——已完成；
    自动保存切换项目前刷写待写数据（`flushAutosaveTimers`）——已完成；
    左侧「文件 / 模块」视图可切换并记忆：设计模块层级树（自动识别顶层、实例展开、外部/循环提示）与
    testbench 树（按命名与结构启发式识别 TB）分区展示（`module-hierarchy.ts`）——已完成；
  - 新波形引擎（VCD 流式读取、暂停/结束时刷新追加、光标/Shift 区间测量、进制、添加/拖拽信号、缩放平移）——已完成；
  - 波形显示与导航增强（已完成）：进制新增有符号十进制 `sdec`（二进制补码，如 `11111111` → `-1`）与 ASCII
    （按字节输出可打印字符，非打印字节显示 `\xHH`、反斜杠转义、未知态 `x`/`z`/`X`），信号行进制按钮循环切换、
    右键菜单直接选择；双击信号行或右键「跳转到源码声明」调用 `WaveformView` 的 `onRevealSignal(path)`，
    经 `resolveWaveSignalDeclaration` 沿模块实例层次定位声明并打开源码文件/行，无法定位时中文提示；信号组保存的
    进制元数据兼容新进制；
  - 波形信号组与排序（已完成）：按项目保存/载入/删除命名信号组（保存信号顺序、每信号进制与定宽 HEX
    状态，兼容旧版 `string[]` 信号组），波形列表支持 HTML5 拖放重排，支持按名称排序——已完成；
  - 时间标记与区间统计（已完成）：波形双击/右键添加多个时间标记（M1/M2…），`waveform-analysis.ts`
    提供纯函数区间统计：跳变次数、时长、1-bit 高/低/未知时间占比、总线唯一值数、已知二进制总线
    最小/最大/时间加权平均，并在波形下方以中文面板显示——已完成；
  - 参考 VCD 对比（`waveform-compare.ts`）：按层次路径对比已添加信号，支持「对比全部同名信号」、
    不同 timescale 归一化、重叠区间限定、一致/差异/缺失/位宽不同统计、差异区间起点列表、
    上一处/下一处差异导航（对话框与波形工具栏）、首次差异时间定位（点击行可自动添加信号并跳转）
    与文字报告复制；支持文件选择与拖放 `.vcd` 导入；参考 VCD 绝对路径持久化到项目配置
    `referenceVcd`，重新打开项目经主进程 IPC `reference:readVcd` 自动恢复；加载后可在波形区以虚线
    叠加参考波形、浅红底标记差异区间，光标值列表与悬停提示同步显示参考值/差异，并可用「叠加参考」开关——已完成；
  - 外部波形与多格式参考（已完成）：`src/app/waveform-format.ts` 提供纯格式检测、文件对话框过滤器与
    转换器命令映射；`src/app/waveform-convert.ts` 在主进程异步调用 `fst2vcd` / `lxt2vcd` / `vzt2vcd`，
    VCD 输出从 stdout 捕获（超时 120 秒、主波形 500 MB / 参考 200 MB 上限，转换子进程环境包含工具链目录）；
    IPC `dialog:openWaveformFile` 返回 `{path,name,text,format}`，`dialog:openReferenceVcd` 与
    `reference:readVcd` 同样支持 FST/LXT/LXT2/VZT；波形工具栏新增「打开波形」按钮，经
    `WaveformView.loadVcdText()` 安全重置 Worker/同步解析器后载入外部波形并更新自动信号/空状态/视图，
    参考对比可直接比较转换后的 VCD；`resolveToolchain()` 增加 `waveformConverters` 解析（环境变量覆盖、
    vendor/OSS CAD Suite/resources 平铺布局、PATH，兼容 Windows `.exe`），无新增 npm 依赖或 CSP 放宽——已完成；
  - 大 VCD 性能优化（已完成）：流式 VCD 解析移至 `src/app/vcd-worker.ts` Web Worker（`scripts/build.mjs`
    打包为 `dist/vcd-worker.js`），Worker 持有解析器并仅回传增量可序列化更新（新增变量/变化点、同时间戳
    覆盖、timescale/maxTime、未完成行 carry），渲染线程镜像应用增量并支持 reset/新仿真代次、分块流式追加
    与 finishInput；Worker 不存在/协议不符/运行错误时自动回退同步解析（已过头部时以镜像 + 当前时间 + carry
    续接并重放未确认请求，头部前则重放已缓存原始分块）；参考 VCD 解析仍在渲染线程同步执行（200 MB 上限）；
    画布固定为滚动视口大小（粘性时间标尺），仅绘制可见信号行，Canvas 不再随信号行数增长，列表滚动几何由
    信号行保持，列表行启用 `content-visibility` 与按可视区更新数值；变化点超过阈值的信号/参考叠加/差异区间
    改用像素采样或简化渲染；已知限制：参考 VCD 解析未 Worker 化、列表仍保留每信号 DOM 行（仅 CSS 虚拟化）、
    渲染线程保留 VCD 增量镜像（解析数据在 Worker 与渲染线程各一份内存）；
  - 调试面板接入 `IvdbgConnection`：断点、继续/暂停/单步/停止、信号树与值、force/deposit/release、观察列表、执行行高亮；自动 VCD 探针（无 `$dumpvars` 时生成探针顶层，已有 `$dumpfile` 时复用）——已完成；
  - 条件断点与日志断点（已完成）：主进程在命中时读取层次信号求值条件表达式（支持比较/逻辑/算术/
    位运算/位选切片、Verilog/十六进制/二进制字面量及 `$signed`/`$unsigned`/`$clog2`），日志点用
    `{信号:hex/bin/dec}` 模板输出并自动继续；右侧断点列表支持跳转、设置条件/日志、删除，`Shift+F9`
    打开编辑对话框；断点与观察列表持久化到 `ivstudio.json` 的 `debug` 配置并在打开项目时恢复；
  - 步过/步入/跳出与调用栈（已完成）：补丁 `vvp` 增加 `STEPO`/`STEPU`/`STACK` 命令与线程调用深度统计，
    `STACK` 进一步携带每帧源码文件索引/行号（父帧为调用点、当前帧为当前语句），右侧「调用栈」显示作用域与
    `文件:行` 并支持点击跳转；F10 步过、F11 步入、Shift+F11 跳出——已完成；
  - 观察点与时钟周期步进（已完成，补丁 `0003`）：数据观察点 `WATCH`/`UNWATCH`/`CLEARWATCH`/`LISTWATCH`
    通过 VPI 值变化回调暂停，右侧信号详情「添加观察点」+「观察点」列表支持删除/编辑条件表达式
    （主进程求值，条件为假自动继续），暂停原因显示观察点并输出信号当前值；
    `STEPCYCLE <signal> <posedge|negedge|any> [count]` 按所选 1 位时钟信号步进到下一（N 个）匹配时钟沿，
    右侧「周期步进」/Shift+F10/信号详情「下一时钟沿」可触发；
  - 行级断点/单步精度（已完成，补丁 `0003`）：`%file_line` 钩子接收指令地址 `cp`，同一源码行内顺序前进的
    多语句标记只停靠一次，循环回跳重新触发断点与单步，单行循环体每次迭代仍可命中；——已完成。
- **M2 Yosys 网表（核心已交付，见 `docs/m2-report.md`）**：
  - 综合模板/可编辑脚本/快照内运行/日志/错误诊断（`src/app/synthesis.ts`、`synthesis-run.ts`）——已完成；
  - `write_json` 解析、参考项目 `compile()`、原理图渲染（SVG/正交布线/门符号）、子模块层次导航——已完成；
  - QIS 快速交互仿真（Worker）：实时值着色、点击输入翻转、时间滑块/播放、当前值详情、关键路径高亮与延时——已完成；
    时序设置对话框（单元延时覆盖、时钟周期、结束时间、余量/级数统计，保存到 `ivstudio.json` 并同步 QIS 与关键路径）——已完成；
  - 资源统计（单元/类型分布/FF/LUT/线网位/最长逻辑级数/图元数）——已完成；
  - 大规模保护与惰性渲染（已完成）：`netlist-scale.ts` 明确 QIS 上限为图元 ≤ 50000 且位宽 ≤ 400000，
    超出时在状态栏/资源面板显示原因并关闭 QIS；单个作用域超过 1200 个图元时原理图先显示按需渲染占位页
    （支持筛选、直接进入子模块、点击渲染完整层级），布局完成后再适配视图；统计/存储器侧栏截断或分页并跳过
    隐藏面板刷新。已知限制：Design 编译仍预先展开层次，超大层级完整 SVG 渲染仍受布局/绘制性能限制；
  - 源码交叉探测（已完成）：正向网表 → RTL 文件行沿用 `resolvePartSourceLocation`；反向源码 → 原理图通过
    `cross-probe.ts` 按 `src` 属性（支持范围与多位置、子模块作用域、线网/模块回退）定位，顶栏「定位网表」或
    编辑器右键「在网表中定位当前源码」触发，自动切到网表、进入作用域并高亮/居中元件，多处匹配在「选中项」
    列出并可切换；
  - 存储器查看/编辑器（已完成）：`rtl-mem` 模板保留 `$mem` 单元并输出 `.ivstudio_source.json` 恢复存储器元数据；
    网表侧栏「存储器」页显示并编辑 RAM/ROM 字值，支持分页、进制切换、光标时刻 deposit 写入；支持
    `$readmemh/$readmemb` 风格文本映像导入（主进程 `dialog:openTextFile`，支持注释/@地址/X-Z/位宽与范围校验，
    可选择写入当前光标时刻或初始 0 ns，拒绝 ROM/只读/展开存储器及不可写地址）与导出（`dialog:saveFile`，
    按当前光标时刻或初始值输出 HEX/BIN，非零起始地址写 @ 标记）——已完成；
  - QIS 波形面板（已完成）：Worker 输出被观察信号波形，侧栏「QIS 波形」页内置轻量 Canvas 波形，支持添加/移除
    信号、点击移动时间光标、读取当前值并与写入/播放联动；新增放大/缩小/适应按钮、滚轮锚点缩放、拖动平移、
    可见时间范围与网格标签，缩放/平移纯函数位于 `src/app/qis-wave-view.ts`——已完成；
  - QIS 载入激励（已完成）：网表工具栏「载入激励」读取 `stimulus/<顶层>.ivstim`，通过 Worker 原子 mutation
    重置仿真时钟/输入时间线并同步 QIS 时间轴——已完成；
  - 配色编辑（已完成）：`netlist-palette.ts` 提供默认/高对比度/经典蓝调/暖色琥珀预设与自定义颜色规范化，
    `ProjectConfig.netlistPalette` 保存到 `ivstudio.json`；网表工具栏「配色…」中文对话框支持实时预览、
    取消还原与应用持久化，同时作用于 Schematic 与 QIS 波形——已完成。
- **M3 无 TB 激励 + 导出 TB（核心已交付，见 `docs/m3-report.md`）**：
  - Stimulus 模型（时钟/时间线/随机，JSON 保存为 `stimulus/<top>.ivstim`）——已完成；
  - 顶部输入端口提取（编译 + vvp 调试协议 READY/TREE，无需解析 Verilog）——已完成；
  - 时钟/复位按名称自动识别与默认激励、校验、中文错误提示——已完成；
  - 底部「激励」面板：端口列表、时钟参数编辑、时间线事件表格编辑、选中输入信号的紧凑离线 SVG 时间线预览
    （时间轴、边沿/值标签、随机范围示意）、自动保存、预览 TB、复制、导出 TB——已完成；
  - 随机激励（已完成）：`StimulusSignal` 增加 `{kind:'random'; seed; interval; mode?:'uniform'|'toggle'}`；
    种子为 32 位整数、更新间隔最小 1 ps，校验/coerce/默认设置与 UI 均支持；生成 TB 使用 Verilog-2005
    `$random(seed)`（>32 位按分块抽取）从 0 到 `stopTime` 按间隔确定性驱动，均匀随机直接赋值、随机翻转按随机掩码
    XOR 当前值，相同配置与种子重复运行结果一致；
  - 指定输出端口结束时期望值比较：在激励面板选择输出端口输入期望值（HEX/BIN，支持 `x`/`z`/`?` 忽略位并带掩码
    比较，随 `ivstim` 保存），生成 TB 在结束时间比较并输出 `@@STIMEXP` 标记，渲染进程解析后显示通过/失败、
    期望/实际/掩码/差异 —— 已完成；
  - 多时间输出检查点（已完成）：`Stimulus.checks?: {time; expect}[]` 保存多个检查点，校验时间有限、
    `0 <= time <= stopTime`、无重复时间、输出端口有效且期望值可被 `parseExpectedSpec` 解析；生成 TB 将检查点与
    时间线事件按时间顺序合并，在对应时刻通过 `$strobe` + 预比较 wire 输出
    `@@STIMCHK PASS|FAIL <time_ns> <port> <expected> <actual>`（postponed 区域采样，时序逻辑 NBA 已稳定），
    `@@STIMEXP` 与结束时间 `$finish` 保持不变且只执行一次；渲染进程中「检查点…」对话框可增删改检查点时间与各输出
    期望值，端口摘要/详情汇总全部检查点结果并在失败时显示时间，回归 runner 同样校验 `@@STIMCHK` 失败与缺失结果；
  - 多进制输入/输出期望（已完成）：`StimulusRadix = 'bin'|'hex'|'oct'|'dec'`；输入时间线/序列信号在 `StimulusSignal`
    保存可选 `radix`（默认 ≥16 位为 hex、其它为 bin），解析 `parseStimulusBits`/显示 `formatStimulusBits` 支持四种
    进制且 `0x/0b/0o/0d` 前缀优先、十进制支持 x/z 全未知；输出期望在 `Stimulus.expectRadix` 按端口保存自动/四进制
    选择，断言在 `StimulusAssertion.radix` 保存，`parseExpectedSpec`/`formatExpectedSpec` 支持对应进制与掩码通配，
    校验/coerce/生成 TB/摘要/检查点与断言对话框统一使用；`expectedRadixForStimulus` 解析显式选择并在切换进制时
    转换已有输入值；
  - 序列激励（已完成）：`StimulusSignal` 增加 `{kind:'sequence'; step: number; values: string[]}`，校验步长
    ≥ 0.001 ns 且 ≤ 1e9、至少一个值、每个值为端口位宽的 `0/1/x/z` 二进制串；coerce 保留合法字符串值并回退空列表，
    生成 TB 在时间 0 输出第 1 个值并每步切换、循环输出，支持总线与 `x/z`；UI 增加「序列」类型、步长字段与值列表
    编辑，端口摘要/SVG 预览按步长绘制重复周期（周期很多时示意前 120 步并标注总步数），QIS 载入激励也会展开序列
    为时间线写入（最多 5000 个事件）；
  - 图形化时间线编辑（已完成）：时间线预览 SVG 为每个事件输出可聚焦标记（`tabindex=0`、`role=button`），
    指针拖动按 0.1 ns（Shift 0.5 ns）吸附并限制在 `0..stopTime`、自动避开已有事件时间（`findFreeTimelineTime`），
    拖动时显示时间/值提示并实时更新模型、事件表时间输入、校验、自动保存与 SVG；点击时间线空白处按当前值插入事件
    （1 位信号自动翻转 0/1），标记获得键盘焦点后可用 ←/→ 微调；时间吸附/坐标映射/拖拽目标/碰撞避让/新值选择
    均为 `src/app/stimulus.ts` 纯函数并附单元测试，表格精确输入保持原样；
  - 暂停时实时写入输入（已完成）：新增纯函数 `stimulusValueAtTime`（精确复现生成 TB 的时钟相位/占空比、时间线、
    序列与 Icarus `$random(seed)` 均匀/翻转）及 `simTicksToNs`/`findSimSignalName`；当仿真暂停、当前 `topOverride`
    与当前生成激励 TB 模块名一致且信号树存在时，输入端口编辑器显示「写入暂停仿真」，定位
    `<TB 模块>.<端口>` 并调用现有 `api.setSignal('deposit', ...)`，刷新信号值并显示成功/失败提示；否则按钮禁用并
    显示原因。注意：生成 TB 后续的定时驱动（时钟边沿/时间线事件/序列切换）可能在后续时刻覆盖该 deposit 值，
    需要持续保持时应使用调试面板的强制功能；
  - 激励断言（已完成）：`Stimulus.assertions?: {time; signal; op:'=='|'!='; value}[]` 支持任意顶层输入或输出端口，
    复用 `parseExpectedSpec` 的 HEX/BIN 与 `x/z/?` 通配规则；校验时间范围、信号方向/存在性、操作符、非空期望值与
    重复 `(time, signal)`；生成 TB 声明预比较 wire 并将断言时刻与输入事件/检查点按时间合并，在对应时刻以
    `$strobe` 输出 `@@STIMASSERT PASS|FAIL <time_ns> <signal> <op> <expected> <actual>`；「断言…」对话框支持增删改、
    显示上次运行结果，状态栏/提示汇总通过或失败；批量回归对任一断言 FAIL 或缺失预期结果判为失败并在摘要中计数；
  - 顶层参数覆盖（已完成）：`Stimulus.params` 随 `ivstim` 保存，生成 TB 实例化上写入 `#(.NAME(value))`；
    端口提取通过 `compileInOverlay` 传入 Icarus `-P<top>.<PARAM>=<value>`（`extractTopPorts`/IPC `extractPorts`
    支持 `params`/`parameterOverrides`），激励面板加载文件与保存参数后都按当前参数重新读取端口并修正激励位宽，
    参数导致编译失败时在对话框显示错误；批量回归在端口提取前读取 `.ivstim` 中的参数——已完成；
  - 自动生成标准 Verilog-2005 testbench（时钟发生器、时间线/序列/随机激励、多时间检查点、断言、$dumpfile/$dumpvars、$finish）——已完成；
  - 通过 SimSession `extraSources`/`topOverride` 在 IDE 内运行生成 TB，复用波形/信号树/调试——已完成；
  - 批量激励回归（已完成）：`src/app/regression.ts` 顺序读取 `stimulus/*.ivstim`，执行端口提取（含参数覆盖）、
    TB 生成/仿真与 `@@STIMEXP`/全部 `@@STIMCHK`/`@@STIMASSERT` 结果检查（任一检查点或断言失败、或预期结果缺失即失败），
    汇总通过/失败、失败检查点/断言时间、每项耗时（`durationMs`）与总耗时（`totalDurationMs`）、日志并支持复制报告；
    `runStimulusRegression(..., filter?)` 与 IPC `stimulus:regression` 支持可选文件筛选列表（裸文件名或 `stimulus/...`
    路径）；对话框「仅重跑失败」重新运行失败 `.ivstim` 并按文件合并结果、重新计算统计与总耗时，失败项文件路径可点击
    或通过「在激励页打开」切换到对应顶层模块（命名不一致时提示按 `stimulus/<top>.ivstim` 约定读取）——已完成；
  - 尚未包含（后续增强）：暂停时把输入写入值自动记回 `.ivstim` 模型（当前写入暂停仿真仅做单点 deposit，不改写
    激励文件；后续定时事件仍可能覆盖写入值）、自由拖拽以外的图形化多信号编辑、断言表达式语言（当前仅支持
    `==`/`!=` 与常量/通配期望值）、更复杂的握手协议模板（当前以通用序列循环覆盖）。
- **M2/M3 后续打磨**：配色与源码→原理图反向探测、大层级按需渲染、存储器映像导入导出、QIS 波形缩放、
  图形化时间线编辑、序列激励、暂停态输入写入与激励断言已交付；仍待完善：更彻底的层次惰性编译/虚拟化渲染、
  超大存储器导入导出性能。
- **M4 完善与打包（部分已交付，见 `docs/m4-report.md`）**：
  - 语言服务（已交付）：轻量项目符号索引（模块/端口/参数/信号/实例/函数/命名端口标签、跨文件解析、容错解析）；
    支持项目宏定义与文件内 `` `define``/`` `ifdef`` 等条件编译预处理（保持行列偏移），并索引 function/task
    参数与局部变量（函数/任务作用域解析引用）；支持命名 `begin : name` / `fork : name`、命名 generate 块与
    generate-for 块的局部声明索引（嵌套作用域由内到外遮蔽、块内声明不泄漏到模块作用域）；
    generate-if 支持参数/localparam 简单常量表达式求值并裁剪非活动分支的声明、实例与引用，未知条件保留双分支；
    include 感知预处理：按项目文件表递归解析 `` `include``（环保护、忽略非活动分支中的 include），
    头文件宏定义共享到包含文件的后续条件判断，头文件宏符号只索引一次，包含者悬停/定义/引用正常解析；
    支持宏定义索引（参数宏、多行续行、条件分支）
    与宏名悬停/跳转定义/引用/重命名/补全（含条件指令中的宏引用）；支持 `` `include`` 指令目标解析与悬停/跳转；
    索引在 `src/app/index-worker.ts` Web Worker 中构建（`scripts/build.mjs` 入口 `index-worker`，
    请求/响应携带协议版本与 requestId，Map 数据序列化后回传并在渲染进程还原）；编辑防抖后异步更新，
    Worker 缺失/异常/版本不符时回退同步构建，查找引用/重命名按需同步刷新；
    Monaco 悬停、跳转定义（跨文件）、查找引用、重命名
    （局部 + 跨文件模块/端口）、文档符号大纲、当前模块符号补全；
  - slang 实时检查（已交付）：严格预设 + 250+ 规则中文释义，与 Icarus/Yosys 诊断合并、带来源标签；
  - 离线打包（已交付，Linux x64 与 Windows x64 均已由 GitHub Actions 验证，见 `docs/packaging.md`）：
    `scripts/package.mjs` 生成发行目录与 tar.gz/zip，内含 Electron、补丁版 Icarus（-B 可重定位）、
    Yosys/ABC/slang 依赖闭包、`share/yosys`、Tcl 数据、本项目与 Icarus 对应源码、许可证与 SHA-256；
    完全离线不访问网络；
  - GitHub Actions 双平台发行（已完成，`.github/workflows/offline-packages.yml`）：Linux x64 在 ubuntu-22.04
    构建/测试/打包；Windows x64 在 windows-latest 用 MSYS2 MinGW64 构建补丁版 Icarus、收集 MinGW 运行库
    DLL、打包并做打包后工具链冒烟测试；推送 `v*` 标签时发布 GitHub Release；
  - 清理（已完成）：删除参考项目旧界面与未使用文件（旧 renderer/main/preload、wave/tabs/workspace、
    memory-editor/palette-editor、synthesis-settings/lint-settings 等），仅保留当前应用使用及参考测试依赖的模块；
  - 波形查看器补充（已完成）：信号行选中、上一/下一跳变导航、PNG/CSV 导出（系统保存对话框）、
    信号组保存顺序/进制/定宽状态与行拖放重排、多时间标记与区间统计、参考 VCD 路径持久化与差异导航、
    大 VCD 视口/密集绘制优化、有符号十进制/ASCII 进制、双击信号行/右键跳转到源码声明；
  - FSM 状态机视图（已完成）：`fsm.ts` 纯函数提取参数化状态名/二八十六进制编码、case/casez/casex 与 if/else
    状态机、两段式 next_state、复位分支、条件标签与输出赋值，容忍缺失 endmodule/截断代码/未知状态名并输出警告；
    `fsm-view.ts` 自动布局 SVG（箭头、条件标签、自环、复位标记、XML 转义）；顶栏/编辑器右键/文件树右键/Ctrl+Alt+M
    打开中文对话框，支持多状态机选择、滚轮锚点缩放/拖动平移/适应、右侧状态/转移列表与源码行跳转；`test/app-suite.ts`
    含提取与布局单元测试；已知限制为启发式复杂度、跨模块 FSM 与密集标签重叠；
  - 模块依赖图（已完成）：`dependency-graph.ts` 纯函数构建模块/外部节点与实例依赖边，统计扇入/扇出、实例数、传递闭包、
    根/未使用模块，Tarjan SCC + 简单环枚举与重复定义词法扫描；按 SCC 缩点最长路径确定性分层并生成带箭头、外部虚线、
    环内高亮、计数与 TB/未知/未用/环徽标的 SVG；顶栏「依赖图」/模块树与文件树右键/编辑器右键/命令面板/Ctrl+Alt+D
    打开中文对话框，支持模块名筛选、隐藏测试平台/仅显示环内/显示外部开关、滚轮缩放/拖动平移/适应，右侧汇总中文循环/
    重复/未使用警告与模块依赖卡片，点击节点/边/条目源码跳转；`test/app-suite.ts` 含 DAG 分层、环、外部、TB、未使用根、
    计数、筛选与 SVG 转义/确定性布局单元测试；已知限制为不展开 generate 迭代、重复定义仅诊断、稠密图较宽；
  - lint 预设 UI（已完成）：项目设置中可调检查模式（完整/快速）、严格程度（默认/严格/全部）与额外参数，配置写入 `ivstudio.json`；
  - Verible 风格检查与格式化（已完成）：`src/app/verible.ts` 实现安全参数校验、stdin/stdout 格式化（支持选区 `--lines`）、
    临时覆盖目录风格检查（支持规则文件与未保存缓冲区）、输出解析与中文错误；项目设置新增 `styleLint.*` 与 `formatter.args`；
    工具链检测与离线打包（`resources/toolchain/verible/`）已接入，测试覆盖参数校验/输出解析/禁用缺失场景与真实二进制集成；
    已知限制：警告文本为 Verible 英文原文；Windows 官方二进制需系统提供 MSVC 运行库（见 `THIRD_PARTY_NOTICES.md`）；
  - IDE 效率增强（已完成）：
    - 命令面板（`Ctrl+Shift+P` / `F1`）与快速打开（`Ctrl+P`）：模态浮层列表，中文/English 名称及关键字子序列
      模糊匹配与匹配字符高亮、`↑`/`↓`/`Enter`/`Esc` 键盘导航；命令面板映射项目/编辑/导航/视图/面板/仿真/
      激励/波形/网表现有按钮与函数并显示快捷键提示；快速打开按项目文件路径筛选、空查询时最近打开文件优先、
      非空查询按匹配度排序并以最近打开作为并列决胜；最近打开文件按项目根目录保存在 `localStorage`。
      纯匹配/过滤/排序函数位于 `src/app/command-palette.ts`；
    - 导航历史：`src/app/nav-history.ts` 提供不可变历史栈（记录 `{file, line, column}`、当前项原地更新、
      前进历史截断、历史上限裁剪）；所有 `openFile` 跳转（跳转到定义含同文件/跨文件、搜索/替换结果、
      快速打开、文件树/标签页/模块树、断点/调用栈/诊断等）记录位置，`Alt+Left`/`Alt+Right`、
      鼠标后退/前进侧键及顶栏「保存」旁紧凑 `←`/`→` 按钮后退/前进并恢复位置，按钮禁用态随历史更新；
      顶栏仍沿用 1520/1400/1366/1280/1200 响应式断点，新增按钮使用 20–22px 紧凑图标宽度；
    - 模块实例化助手：命令面板及编辑器右键菜单「插入模块实例…」打开对话框，使用现有 `verilog-index`
      的模块端口顺序（`modulePortsInOrder`）与 `parameter` 默认值（`parameterValue`），展示当前模块与自动匹配
      可用信号数；支持 `named`（`.port()` 留空占位）与 `auto`（同名信号自动连接，否则留空）两种连接方式、
      参数覆盖输入与实时 Verilog-2005 预览；在当前光标处插入片段并推进光标、聚焦编辑器，编辑器模型变更
      自动标记未保存与触发索引/自动保存；纯索引提取与生成函数位于 `src/app/module-instance.ts`；
    - Verilog 代码折叠：`src/app/verilog-folding.ts` 复用容错 `lexVerilog` 词法分析并忽略编译指令行（含反斜杠
      续行）计算 `module/endmodule`、`begin/end`、`case/casex/casez/endcase`、`function/endfunction`、
      `task/endtask`、`generate/endgenerate`、`fork/join` 折叠范围，注释/字符串中的关键字不产生伪范围；
      Monaco 注册 `registerFoldingRangeProvider` 并启用 `folding`/`foldingHighlight`；
  - 未完成：波形协议解码器/虚拟信号/书签、参考 VCD 解析 Worker 化、完全虚拟化信号列表 DOM、Windows 桌面 GUI
    人工交互验证（Windows 构建、打包与打包后工具链已由 CI 冒烟测试验证）；
  - 语言服务后续：宏展开替换（用于展开后语义/补全分析，当前已完成定义索引、条件编译筛选与导航）、
    generate-if 已支持常量裁剪与 generate-for 命名块局部作用域（尚未做 generate-for 迭代展开/跨分支实例重名重写）；
    索引已 Worker 化（同步回退）。
  - 搜索后续：替换预览按匹配行显示修改前后文本，尚未提供逐项勾选/撤销，未保存修改仍通过编辑器模型替换。

## 5.1 性能基准与启动/打包观察

- **基准脚本**：`scripts/bench.mjs`（`npm run bench`）不依赖浏览器/Electron，使用 esbuild 临时打包纯 TS 模块，
  在确定性合成数据上测量：VCD 流式分块解析吞吐、参考 VCD 对比、项目搜索与项目索引构建，输出中英双语表格和
  总耗时（本机约 1 秒，仅供观察，不设置易抖动的硬阈值，也不加入 `test:all` 的通过条件）。
- **测试覆盖**：`test/app-suite.ts` 对 `VcdDeltaTracker`/`applyVcdDelta`/`handleVcdWorkerRequest` 做纯 Node
  单元测试，验证 1 字节起的任意分块流式增量与整文件解析完全等价（含同一时间戳覆盖、真实值/总线、carry），
  同时覆盖 FST/LXT 转换映射与 Verible 参数/输出解析/配置迁移及真实二进制集成（缺失时跳过）。
- **打包**：`vcd-worker.js` 由 `scripts/build.mjs` 与 `renderer.js`/`index-worker.js` 一起输出到 `dist/`，
  `scripts/package.mjs` 递归复制整个 `dist/`，因此离线发行包自动包含该 Worker；CSP 已允许 `worker-src 'self'`，
  加载相对路径 `./vcd-worker.js` 与现有索引/布局 Worker 一致，不需要新增依赖或网络访问。
- **启动观察**：WaveformView 构造时即尝试创建 VCD Worker（很轻量，不启动仿真时无解析负载），失败或打包缺失时
  无感回退同步解析；纯 Node 测试环境没有 `Worker` 全局对象，直接在同步模式下运行。渲染线程仍保留镜像数据，
  因此内存占用约为解析数据的两份；后续若需进一步降内存可把绘制/统计查询也改为 Worker 批处理。参考 VCD 解析
  仍在 UI 线程同步进行，超大参考文件（接近 200 MB 上限）加载时可能出现短暂卡顿；FST/LXT/LXT2/VZT
  转换在主进程完成但转换后的完整 VCD 文本仍会通过 IPC 传入渲染线程并整体解析（主波形上限 500 MB、
  参考 200 MB），属于已知限制。

## 6. 待澄清/待验证

- Windows 构建与打包（MSYS2/MinGW 编译补丁版 Icarus、运行库 DLL 收集、OSS CAD Suite 子集、Electron 打包、
  打包后 iverilog/vvp/Yosys/ABC/slang 冒烟测试）已由 GitHub Actions 验证；Windows 桌面 GUI 的人工交互测试尚未进行。
- 自动 VCD 转储：已采用“生成探针顶层模块”方案（`src/icarus-vcd.ts`，多根编译 `-s <top> -s __ivstudio_vcd_probe`），不修改用户 TB；M1 已接入并处理 TB 自身已有 `$dumpvars` 的情况（有 `$dumpfile` 时复用其文件）。
- 调用栈：已通过线程父子链与各线程保存的源码位置给出作用域 + 文件:行；fork/join 并行线程与自动变量帧的显示
  仍以 vvp 当前运行线程为准（未展示多线程列表）。
- 行级精度：已用指令地址合并同一源码行内的顺序语句并在循环回跳时重新触发；同一时间步内观察点/时钟沿与
  其他事件的安全点暂停顺序可能影响同刻多个事件，但仿真时间与暂停位置一致。
- 最终发行包体积较大（随附 Yosys、slang、Icarus、Verible），M4 处理裁剪与许可证归档。
- Verible 风格诊断保留上游英文消息，仅 UI/错误提示为中文；Windows 官方 Verible 二进制依赖 VC++ 运行库
  （通常系统已安装），未随包额外分发。
