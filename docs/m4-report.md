# M4 阶段报告（一）：语言服务与 slang 实时检查

日期：2027-01-01。在 M1–M3 基础上补齐编辑体验：项目级符号索引、悬停、跳转定义、查找引用、
重命名、文档符号大纲，以及 slang 中文诊断集成。

## 完成的功能

### 1. Verilog-2005 项目符号索引（`src/app/verilog-index.ts`，纯 TypeScript）
- 内置词法分析器：跳过注释/字符串、识别关键字、系统任务、指令、数字（含定宽/进制/实数）、
  普通标识符与转义标识符，保留精确的行列与偏移。
- 容错解析器（面向编辑中的不完整代码，不抛异常）：
  - `module` / `macromodule` 声明，模块名全局索引；
  - ANSI 端口列表（`input/output/inout`、`wire/reg/...`、`signed`、范围），支持多端口逗号续写；
  - 非 ANSI 端口列表占位，随后由模块体 `input/output/inout` 声明补全方向/范围/行位置；
  - `#(...)` 参数列表（`parameter`/`localparam`、范围、逗号续写）与模块体参数声明；
  - 声明解析：`wire/reg/integer/genvar/time/real/realtime/event/tri*/wand/wor/supply*`、
    `signed`、范围、逗号分隔多名字、带初始值的声明（跳过初始化表达式）；
  - `output q; reg q;` 等声明合并：保留端口方向与定义位置，同时附加 `reg` 类型详情；
  - `function`/`task` 名称与范围，函数/任务体跳过模块级符号解析；
  - 模块实例化：`moduleType [#(...)] instName [range] ( ... );`，记录类型引用、实例符号、
    命名端口连接 `.port(...)` 标签；跳过实例化内的表达式（由通用引用扫描处理）；
  - 通用标识符引用：模块范围内排除声明名、实例类型名、实例名与 `.` 后的标签，其余标识符
    解析到同模块最近符号；未解析保持无目标。
  - 跨文件链接：模块声明 ↔ 实例化类型；`.port` 标签 ↔ 目标模块端口；用于跨模块重命名/引用。
- 查询 API：`findOccurrenceAt`（按文件/行/列定位最内层名字出现）、`occurrencesForTarget`、
  `definitionForTarget`、`modulePortsInOrder`、`isValidIdentifier`。
- 测试覆盖 ANSI/非 ANSI、参数、实例、端口标签、函数、模块跨文件引用、不完整代码容错。

### 2. 编辑器语言服务（渲染进程，基于 Monaco）
- 项目索引构建：
  - 打开项目时异步读取所有 `.v/.vh` 文件文本并建立索引；
  - 打开/编辑文件（含未保存修改）时用当前 Monaco 模型文本更新缓存，280ms 防抖重建索引；
  - 新增文件/刷新项目/导出 TB 后也会更新索引；
  - 提供 `ensureDocLoaded`，为引用/重命名按需加载未打开文件为 Monaco 模型（模型 URI 为
    `ivstudio:/<项目相对路径>`）。
- **悬停提示**（HoverProvider）：
  - 标识符：中文类型（端口/线网/寄存器/参数/实例/函数…）、方向、范围、符号性、所属模块、定义位置；
  - 模块名/实例类型：显示 `module 名称`、定义位置和按端口顺序列出的端口摘要；
  - 未定义模块显示「项目内未找到定义」；范围覆盖命中的标识符；与 Monaco 诊断悬停共存；
  - 悬停文本中对未解析标识符给出提示。
- **跳转定义**（DefinitionProvider）：
  - 支持信号/端口/参数/实例/函数/模块类型/命名端口标签；
  - 目标不在当前文件时自动打开对应文件并定位行（`openFile(file,{line})`）；
  - 返回目标 URI 与名字范围。
- **查找引用**（ReferenceProvider）：
  - 基于索引目标键收集项目内所有出现（支持 includeDeclaration 过滤）；
  - 按需加载目标文件模型后返回位置（跨文件端口标签/模块实例化均可找到）。
- **重命名**（RenameProvider）：
  - 支持局部信号/端口/参数/实例/函数与跨文件模块名、端口重命名（含命名端口连接标签）；
  - 校验新名字为合法 Verilog 标识符且非关键字；模块名冲突/同模块符号冲突时报中文错误；
  - 应用前重新构建索引并核对每个位置的原文切片与版本，源码变化时拒绝并提示重试；
  - 返回 WorkspaceEdit（多文件、带 versionId）。
- **文档符号大纲**（DocumentSymbolProvider）：
  - 按文件返回模块（含子符号：端口/线网/寄存器/参数/实例/函数等），供 Monaco 大纲/快速导航使用。
- **补全增强**：
  - 在原有 Verilog 关键字/指令/系统任务/代码片段/项目模块补全基础上，加入当前文件当前模块的
    端口、信号、参数、实例、函数/任务符号（带中文类型详情与合适图标）。
- 说明：语言服务是轻量启发式索引，不替代 Icarus/slang 的语义检查；不解析宏展开、参数覆盖后的
  精确位宽、generate 展开、层次路径引用与 task/function 局部作用域；重命名不会改动字符串/宏拼接。

### 3. slang 实时检查（`src/app/lint.ts`，主进程）
- 复用参考项目的规则数据与中文诊断映射：
  - `lint-config.ts`（严格预设规则开关、`lintArgs` 生成 `-W...` 参数）；
  - `diagnostic-message.ts` + `diagnostic-zh.ts` + `lint-rules.ts`（250+ 规则中文摘要/释义）。
- 流程：项目临时覆盖快照（未保存修改参与）→ 运行
  `slang --std 1364-2005|1364-2001 --top <config.top> ...strict规则... -I <inc> -D <def>
  --diag-json <file> <files>` → 读取 JSON 诊断（含嵌套 notes）→ 映射回项目相对路径 →
  中文化消息并追加 `[-Woption]` → 返回 `{ok, diagnostics, log, error}`。
- 诊断带 `source: 'slang'`；与 Icarus 编译诊断、Yosys 综合诊断合并显示在问题面板：
  每行末尾显示来源标签（`iverilog` / `ysos` / `slang`，实际为对应工具名），编辑器标记共用。
- 编译检查（保存触发或手动点击）现在同时运行 Icarus 检查与 slang lint；
  toast 汇总所有诊断来源的错误/警告数量；slang 缺失时跳过并提示（不影响 Icarus 检查）。
- 工具链解析新增 slang 路径（`IVSTUDIO_SLANG`、随包候选、PATH）。
- 测试覆盖：干净文件 0 诊断、位宽截断警告（中文）、语法错误（错误中文诊断）以及索引解析。

## 验证

自动化测试（新增 `test/language-suite.ts`，`npm run test:language`，3 项全部通过）：

| 测试 | 覆盖内容 |
| --- | --- |
| 索引解析 | ANSI/非 ANSI 端口、参数、端口方向/范围/类型、实例/类型/命名端口标签、函数、跨文件模块引用、引用计数、模块端口顺序、位置查询、标识符校验 |
| 容错 | 截断的 always 赋值、未闭合块注释仍能索引已完成的模块 |
| slang lint | 干净文件无诊断；位宽截断产生中文警告且带 slang 来源；语法错误产生中文错误并定位行；斜杠/文件映射正确 |

图形界面冒烟（Electron + CDP）：

- 在 demo 项目打开 `tb/tb_counter.v` 执行「编译检查」：问题面板显示 2 条 slang 诊断并带 `slang`
  来源标签：`rtl/counter.v:1 设计单元缺少时间尺度`（错误）、
  `tb/tb_counter.v:6 线网有驱动但其值从未使用（count） [-Wunused-but-set-net]`（警告）；
  toast 汇总为「检查发现 1 个错误，1 个警告」。
- 悬停 `count` 声明：出现 Monaco 悬停框，包含 slang 警告 + 索引信息
  「线网 (wire) count / 说明：wire · 范围：[7:0] · 所属模块：tb_counter / 定义：…」。
- 在实例化 `counter dut (` 的 `counter` 上按 F12：活动标签切换到 `rtl/counter.v` 并定位到模块声明，
  编辑区显示 `module counter (` 及其端口。
- 在 `tb_counter.v` 的 `en` 声明上按 F2 重命名为 `enable`：`reg en`、实例连接 `.en(enable)`、
  `#8 enable = 1;`、`#100 enable = 0;` 同步改名，`.en` 端口标签保持为 `counter` 的端口名；
  标签显示未保存圆点，磁盘文件未被修改（测试后未保存）。
- 原有全部测试保持通过（见下）。

## 运行全部测试

```
npm run typecheck
npm run build
npm test              # 参考项目回归
npm run test:app      # 7 项
npm run test:ivdbg    # 7 项
npm run test:session  # 3 项
npm run test:synthesis # 6 项
npm run test:stimulus # 5 项
npm run test:language # 3 项
```

本轮新增后全部通过。

## 已知限制

1. 索引为启发式解析：不支持宏展开/条件编译求值、`generate` 展开、层次引用（`dut.sig`）、参数覆盖后的
   位宽推导、命名块/任务/函数内部作用域；同名局部变量按模块级近似。
2. 悬停/定义/引用/重命名基于最后一次索引（编辑时防抖 280ms）；重命名会做原文校验避免错位，
   但索引与模型不一致时会提示重试而不是自动修正。
3. 查找引用为加载所有相关文件创建 Monaco 模型，可能一次打开多个标签页（关闭即可，不影响磁盘）。
4. slang lint 固定使用严格预设与完整展开（`config.top` 作为顶层）；未提供 UI 调整 lint 预设/自定义规则；
   要求 file 中时间尺度一致等严格检查可能对未写 `` `timescale `` 的设计报错。
5. 大工程（20 万 LUT、很多文件或很长源文件）下索引在渲染进程同步重建可能有卡顿；按需加载/Worker
   化留待后续。
6. 平台仍只验证 Linux x86_64；Windows 未验证。
7. 后续已补充：参考项目旧界面与未使用文件已清理；离线发行打包已实现并验证（Linux x64），
   详见 `docs/packaging.md`（该文档也记录了 `detectUserVcd` 仅检查顶层文件与综合输入过滤 TB 的修复）。
8. 改动未 git 提交。


---

## 后续补充（lint 设置 UI 与波形查看器完善）

### lint 设置持久化与 UI
- `ProjectConfig` 新增 `lint: { mode: 'full' | 'quick'; preset: 'default' | 'strict' | 'all'; extra: string }`，
  默认 `{ mode: 'full', preset: 'strict', extra: '' }`（与原固定行为一致），加载旧 `ivstudio.json` 自动补默认值。
- 项目设置对话框新增：slang 检查模式、检查严格程度、额外参数输入框；保存后写入 `ivstudio.json`，
  下一次编译检查（保存自动触发或手动「编译检查」）生效。
- 主进程 `runSlangLint` 使用项目 lint 配置生成规则参数：完整模式带 `--top <顶层>`，快速模式使用
  `--lint-only` 且不加顶层；额外参数经 `lint-config.ts` 白名单校验，不合法时返回中文错误提示。
- 自动化测试新增：默认预设不报告 `width-trunc` 而严格预设报告；快速模式可用；非法额外参数返回中文错误。

### 波形查看器增强
- 点击波形左侧信号行可选中信号（高亮显示）；工具栏新增「上一跳变」「下一跳变」按钮，
  基于 VCD 变化点数组在选中信号的变化时刻间移动光标，光标超出当前视图时自动平移视图保持可见。
  未选中信号时按钮禁用；重置/移除选中信号时状态清理。
- 工具栏新增「导出 PNG」：通过 `dialog:saveFile` IPC 打开系统保存对话框，将当前 Canvas 波形视图
  （含当前缩放、光标、区间和全部信号行）导出为 PNG；写入失败/取消分别提示。
- 工具栏在窄面板下允许换行，避免按钮被裁剪。
- 图形界面冒烟验证：在 `tb/tb_counter.v` 波形中选中 `clk`，连续点击「下一跳变」光标依次到 5 ns、10 ns，
  点击「上一跳变」回到 5 ns，列表值同步更新（count=0、clk=1、en=0、rst=0）；
  项目设置中将 slang 预设切到「默认」并检查，问题由 2 条（1 错误 1 警告）变为 1 条错误（`width-trunc`/未使用类
  警告不再报告），再切回「严格」恢复。

### 当前测试统计
- `test`（参考项目回归）、`test:app` 7、`test:ivdbg` 7、`test:session` 4、`test:synthesis` 7、
  `test:stimulus` 5、`test:language` 3；`typecheck` 与 `build` 通过；Linux x64 离线发行包（目录 497 MB /
  tar.gz 187 MB）已验证。
