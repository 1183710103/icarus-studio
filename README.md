# Icarus Studio（占位名）

[GitHub 仓库](https://github.com/1183710103/icarus-studio) ·
[GitHub Releases 离线发行包](https://github.com/1183710103/icarus-studio/releases)

基于 Icarus Verilog 与 Yosys 的离线 Verilog-2001/2005 仿真与网表分析桌面 IDE（Electron）。

当前已完成 **M0 技术验证**、**M1 核心工作台**、**M2 Yosys 综合 / 网表原理图**、**M3 无 TB 激励 / 导出 TB**、**M4 语言服务 / slang 实时检查** 与 **离线发行打包**：

- **项目工作台**：打开项目目录（可选的 `ivstudio.json` 配置）、项目文件树、多标签 Monaco 编辑器、
  保存（Ctrl+S）、新建 Verilog 文件、项目设置、未保存内容覆盖编译（不污染磁盘）。
- **Verilog-2005 编辑**：语法高亮、代码片段补全、项目模块与当前模块符号补全、文档符号大纲；
  悬停提示（类型/方向/位宽/所属模块/定义位置、模块端口摘要）、跳转到定义（跨文件）、查找引用、
  重命名（局部符号与跨文件模块/端口，含命名端口标签）；索引在编辑时防抖更新。
- **双轨诊断**：Icarus Verilog 编译诊断 + slang lint（复用参考项目 250+ 规则中文释义），
  问题面板带来源标签（`iverilog` / `yosys` / `slang`），编辑器标记与源码跳转；保存时自动检查。
  项目设置中可切换 slang 检查模式（完整层次展开 / 快速 `--lint-only`）、严格程度（默认/严格/全部）
  与额外 slang 参数（经规则白名单校验）。
- **TB 仿真（Icarus Verilog）**：一键编译运行顶层 testbench、控制台输出、交互式标准输入；
  自动生成 VCD 探针模块（无需手写 `$dumpvars`），也支持 testbench 自己的 `$dumpfile/$dumpvars`；
  当 testbench 没有写 `$dumpvars` 时完全无需改动源码。
- **调试**：基于随仓库补丁版 `vvp` 的调试服务器（`vvp -d <port>`）。支持源码断点（点击行号左侧
  或 F9）、继续/暂停/单步/停止、`$stop` 暂停；暂停时读取层次信号、写入（deposit）、强制（force）、
  释放（release）信号并观察；单步/断点后在编辑器高亮当前执行行。
- **波形查看器**：自研 Canvas 波形引擎，支持 VCD 增量读取与运行中追加、信号树/添加信号对话框、
  从信号面板拖拽信号、光标与数值显示、Shift+点击区间测量、缩放/平移/适应、进制切换
  （二进制/十六进制/十进制/八进制）、总线值显示、x/z 配色、悬停提示；点击信号行选中后可用
  「上一跳变/下一跳变」在变化点之间跳转并自动滚动到可见范围；「导出 PNG」通过保存对话框导出当前波形视图。
- **Yosys 综合与网表**：8 个综合模板（RTL 调试/深度优化、门级多种优化、LUT4 估算）与可编辑的 Yosys 脚本；
  在临时快照中运行，未保存修改可参与综合；Yosys 错误/警告进入问题面板；输出 JSON 网表。
- **原理图视图**：基于参考项目的布局/布线/符号渲染，支持子模块层次导航、缩放平移、适应、导线高亮；
  右侧显示资源统计（单元总数、触发器、LUT、存储器位、线网位、最长逻辑级数、单元类型分布）。
- **快速交互仿真（QIS）**：在原理图上点击单位输入端口翻转电平，多位输入在「选中项」中按二/十六/十进制写入；
  时间滑块（0–100 ns，1 ns 时钟周期）与播放；元件/端口当前值与导线颜色实时更新；关键路径高亮与延时估算。
- **交叉探测**：点击网表元件/端口的「跳转到 RTL 源码」回到编辑器对应行。
- **无 TB 激励（小模块快速测试）**：底部「激励」页自动读取顶层模块端口，按名称生成时钟/复位默认激励；
  可编辑每个输入的时钟参数（周期/占空比/相位/初始电平）或时间线事件（时间 + 二进制值，支持 x/z）；
  实时校验并自动保存到 `stimulus/<顶层>.ivstim`。
- **输出期望值比较**：在「激励」页选择某个输出端口并输入期望值（十六进制或二进制，`0x`/`0b` 前缀，
  不带前缀默认十六进制；留空不比较）；运行到结束时间后自动比较实际输出与期望值，左侧端口列表和详情
  显示通过/不匹配、期望/实际/差异 HEX 与首个差异位，结果随 `ivstim` 保存。适合针对某组输入激励检查
  指定输出端口（如明密文算法的密文输出）。
- **自动生成/预览/导出 TB**：生成标准 Verilog-2005 testbench（命名实例化、时钟发生器、时间线激励、
  `$dumpfile/$dumpvars`、`$finish`），可预览、复制、导出到项目；导出后的 TB 可独立用 iverilog/vvp 运行。
- **无 TB 运行**：不用手写 testbench 即可把生成 TB 交给 Icarus 运行，波形、信号树、暂停/单步、断点
  （可设在 DUT 源码中）与普通 TB 仿真一致。
- **标准向量比对（密码算法回归）**：底部「向量」页支持导入 CSV/TSV、JSON 与 NIST `.rsp` 标准向量
  （如 `KEY`/`PT`/`CT`、`PLAINTEXT`/`CIPHERTEXT` 等字段），按模块端口自动匹配并支持自定义映射
  （`port=field`）、时钟/复位端口自动识别与手动指定、固定等待周期/组合延时；自动生成一次仿真跑完
  全部向量的 Verilog-2005 测试平台，位精确比较期望/实际输出（支持掩码、忽略位与 X/Z 检测）。
  结果表汇总通过/失败数并可筛选失败项；详情显示输入、期望、实际、差异位与首个差异位；支持将本次
  比对报告导出为 CSV。详见 [`docs/vector-testing.md`](docs/vector-testing.md)。
- **完全离线、简体中文单语界面**；不发起网络请求，不包含遥测或自动更新。

- **离线发行包**：`npm run package` 生成本地离线发行目录与压缩包；GitHub Actions 自动构建并提供
  Windows x64 与 Linux x64 发行包（GitHub Releases / Actions 工件）。压缩包自带 Electron、补丁版
  Icarus Verilog、Yosys/ABC、slang、对应源码、许可证与 SHA-256 校验文件，解压即可离线运行，
  不访问网络、不依赖系统安装的工具链。

完整设计见 [`docs/architecture.md`](docs/architecture.md)，验证记录见
[`docs/m0-report.md`](docs/m0-report.md)、`docs/m1-report.md`、`docs/m2-report.md`、
`docs/m3-report.md`、`docs/m4-report.md`、[`docs/vector-testing.md`](docs/vector-testing.md) 与
[`docs/packaging.md`](docs/packaging.md)。

## 目录

| 路径 | 说明 |
| --- | --- |
| `src/app/` | 当前应用源码（主进程、preload、渲染进程、波形、VCD 解析、项目与编译、综合脚本/运行、网表视图控制器、端口提取、激励模型与 TB 生成、语言索引、slang lint） |
| `src/ivdbg-client.ts` | 补丁版 `vvp` 调试服务器的 Node 客户端 |
| `src/icarus-vcd.ts` | 自动 VCD 探针模块生成 |
| `src/*.ts`（其余） | 从参考项目移植并继续使用的网表/QIS/原理图/布线/lint 数据等模块；参考项目旧界面与未使用文件已清理 |
| `vendor/iverilog/` | Icarus Verilog v13_0 源码压缩包、IDE 调试补丁、构建脚本 |
| `test/app-suite.ts` | VCD 解析/格式化、Icarus 诊断解析、项目模型、探针生成单元测试 |
| `test/ivdbg-suite.ts` | 调试协议端到端测试（断点、单步、暂停、读写信号、`$stop`、自动 VCD） |
| `test/session-suite.ts` | 主进程仿真会话集成测试（编译、断点映射、信号、VCD、错误诊断、未保存覆盖、自动 VCD 选择） |
| `test/synthesis-suite.ts` | Yosys 脚本/诊断/统计/运行测试（含 QIS 可读性与门级/LUT4 模板） |
| `test/stimulus-suite.ts` | 无 TB 激励模型、输出期望值解析/校验、校验生成 TB 与独立运行、端口提取、SimSession 集成测试 |
| `test/vector-suite.ts` | 标准向量解析（CSV/TSV/RSP/JSON）、端口映射、掩码、向量 TB 生成与 Icarus 端到端比对测试 |
| `test/language-suite.ts` | Verilog-2005 项目符号索引与 slang lint 中文诊断测试 |
| `test/suite.ts` | 参考项目原有网表/原理图/QIS 测试 |
| `scripts/` | 构建、测试、离线打包脚本（`build.mjs`、`test-*.mjs`、`package.mjs`） |
| `docs/` | 架构决策与阶段报告 |

## 开发环境

- Node.js ≥ 22（当前 22.14）
- 构建补丁版 Icarus Verilog 需要：C/C++ 编译器、make、flex、bison、gperf
  （仅构建时需要；发行包运行时不需要）
- 参考项目单元测试与 M2 综合测试需要 Yosys（`yosys` 在 PATH 或 `IVSTUDIO_YOSYS`），参考项目单元测试另需要 `slang`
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
npm run test:stimulus  # 无 TB 激励、生成/导出 TB、端口提取与集成测试
npm run test:vector    # 标准向量解析、映射、掩码与向量仿真比对测试
npm run test:language  # 项目符号索引 / 语言服务数据与 slang lint 测试（需要 slang）
npm run test:all      # 依次运行以上全部测试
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
- 本地 Electron 压缩包（`runtime/electron-v<版本>-<平台>-x64.zip`、`~/.cache/electron` 缓存，
  或通过 `--electron-zip` 指定；不会自动下载）。

```sh
npm run package:dir    # 只生成 release/Icarus-Studio-<版本>-<平台>-x64 目录
npm run package        # 生成目录 + tar.gz（Linux）/ zip（Windows）+ .sha256
# 或直接指定选项：
node scripts/package.mjs --platform linux --toolchain /opt/oss-cad-suite --electron-zip /path/to/electron.zip
```

Linux x64 发行目录约 494 MB、`.tar.gz` 约 187 MB（含 Electron、补丁版 Icarus、Yosys/ABC/slang
运行库子集、Icarus/Yosys 源码与许可证）。打包产物保存在 `release/`（已 git 忽略）。
已验证在清空工具链环境变量且 `PATH=/usr/bin:/bin` 时，发行包内的补丁版 Icarus、Yosys/ABC、slang
可完成编译检查、综合、LUT4/ABC 映射、仿真与激励端口提取。Windows x64 由 GitHub Actions 在
`windows-latest` 上使用 MSYS2 MinGW64 构建补丁版 Icarus、打包并执行打包后工具链冒烟测试。
详见 [`docs/packaging.md`](docs/packaging.md)。

## 许可证

本项目以 **GPL-3.0-or-later** 发布（见 `LICENSE`）。参考项目代码为 MIT 许可（见
`LICENSE.Verilog-IDE-MIT`），第三方组件声明见 `THIRD_PARTY_NOTICES.md`。
