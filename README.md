<div align="center">
  <img src="build/icon.png" alt="织芯 VeriLoom 图标" width="112">
  <h1>织芯 VeriLoom</h1>
  <p><strong>离线 Verilog-2001/2005 仿真、验证与网表分析工作台</strong></p>
  <p>
    <a href="https://github.com/1183710103/icarus-studio">GitHub 仓库</a> ·
    <a href="https://github.com/1183710103/icarus-studio/releases">下载离线发行包</a> ·
    <a href="docs/architecture.md">架构文档</a> ·
    <a href="THIRD_PARTY_NOTICES.md">第三方声明</a>
  </p>
  <p><code>GPL-3.0-or-later</code> · <code>Linux x64</code> · <code>Windows x64</code> · <code>100% 离线</code> · <code>简体中文</code></p>
</div>

> **关于名称**：中文名「**织芯**」，英文名「**VeriLoom**」，取「以 Verilog 为经纬，编织数字逻辑」之意。
> 应用采用 Electron 构建，集成补丁版 Icarus Verilog、Yosys/ABC、slang 与 Verible，覆盖从编写、
> 编译、仿真调试、波形分析到综合与网表查看的完整离线流程。仓库地址、项目配置 `ivstudio.json`
> 与 `IVSTUDIO_*` 环境变量为兼容性保留不变。

![织芯 VeriLoom 工作台](docs/assets/workbench.png)

## 核心特性

### 工作台与项目

- 打开现有目录或通过模板向导新建项目（空项目 / 计数器 / 组合逻辑），自动生成 `ivstudio.json` 与示例源码。
- 最近项目、文件树与模块层级树、多标签编辑器、目录/文件重命名、递归删除、拖放移动与新建 Verilog 文件。
- 自动保存未保存内容，重新打开项目时自动恢复；内置恢复数据管理对话框，可逐条恢复、丢弃或清空。
- 项目内搜索与替换：普通文本/正则、区分大小写、全词匹配、跨行正则、替换预览与 `$1` 捕获组。

### 编辑与语言服务

- Monaco 编辑器提供 Verilog-2005 语法高亮、代码片段补全、项目模块/符号补全、悬停提示、文档大纲、
  跳转到定义、查找引用与跨文件重命名。
- 支持宏预处理、`` `include`` 递归解析与跳转、`` `ifdef`` 条件分支、函数/任务/命名块作用域、
  generate-if 常量裁剪，项目索引在后台 Web Worker 中构建。
- 端口/参数内联提示（Inlay Hints）、快速修复（创建缺失头文件、模块骨架或声明 wire）、Verilog 折叠、
  模块实例化助手、模块文档生成与头注释插入。
- 命令面板（`Ctrl+Shift+P` / `F1`）、快速打开（`Ctrl+P`）、编辑器导航历史与状态机/模块依赖图入口。

### 检查、格式化与设计分析

- 多轨诊断：Icarus Verilog 编译诊断 + slang 中文规则 lint + Verible 风格检查，问题面板标注来源并支持源码跳转。
- Verible 格式化：支持整文件/选区格式化与 `Shift+Alt+F`，可在项目设置中配置规则集、规则文件与格式化参数。
- **状态机视图（FSM）**：自动提取状态机并绘制可缩放/平移的 SVG 状态图，支持状态/转移源码跳转。
- **模块依赖图**：展示模块依赖、外部模块、测试平台、未使用模块、扇入/扇出与循环依赖，支持筛选和源码定位。
- **检查与断言总览**：汇总项目内所有激励文件的最终期望、输出检查点与断言，支持筛选、搜索与定位。

### 仿真与调试

- 基于补丁版 Icarus Verilog `vvp` 调试服务器，支持断点、条件断点、日志断点、数据观察点与条件观察。
- 暂停/继续、步过、步入、跳出、调用栈源码位置、单行多语句与循环行级精度、时钟周期步进。
- 暂停时读取层次信号与源码位置，支持 deposit / force / release，并可将当前激励值写入暂停仿真。
- 自动生成 VCD 探针模块，无需手写 `$dumpvars`；支持交互式标准输入与运行控制台。

### 波形查看与分析

- 自研 Canvas 波形引擎，支持 VCD 增量读取、运行中追加、信号搜索/添加/拖拽排序与信号组保存。
- 二进制/十六进制/十进制/有符号十进制/ASCII/八进制切换，支持 x/z 配色、定宽 HEX、光标读数与复制值。
- 时间标记、Shift+点击区间测量、区间统计（跳变次数、电平占比、总线唯一值与加权平均等）。
- 参考 VCD 对比：自动对齐时间精度与重叠范围，报告首个差异、差异区间、期望/实际值并支持差异导航。
- 直接打开 FST / LXT / LXT2 / VZT 波形（自动转换为 VCD），支持 CSV/PNG 导出与源码声明跳转。

### 无 TB 激励与验证

- 底部「激励」面板读取顶层端口，按名称自动生成时钟/复位默认激励；支持参数覆盖并联动端口位宽。
- 激励类型：时钟、时间线（可拖拽编辑事件）、序列循环、确定性随机（固定种子、均匀/翻转模式）。
- 时间线/序列值支持二进制/十六进制/八进制/十进制输入；输出期望、检查点与断言同样可选择进制。
- 输出结束时期望值比较、多时间检查点、轻量断言（`==` / `!=` 与 `x`/`z`/`?` 通配）。
- 批量回归自动运行 `stimulus/*.ivstim`，汇总失败检查点/断言与耗时，支持仅重跑失败项。
- 可预览、复制或导出生成的 Verilog-2005 testbench，也可直接一键生成并运行无 TB 仿真。

### 综合、网表与 QIS

- Yosys 综合模板与可编辑脚本，支持未保存修改、诊断回传、网表 JSON 输出与资源统计。
- 原理图视图支持层级导航、缩放平移、布局布线、配色方案编辑与源码/网表双向交叉探测。
- 快速交互仿真（QIS）：时钟/输入激励、时间轴播放、元件/导线实时值与关键路径高亮。
- QIS 波形支持缩放、平移、载入激励；存储器支持查看、编辑与 HEX/BIN 映像导入/导出。
- 大网表按需渲染，支持单元类型/名称筛选，避免超大层级一次渲染卡顿。

### 离线发行

- 完全离线运行，不发起网络请求，不包含遥测、自动更新或 AI 功能。
- 官方离线包内置 Electron、补丁版 Icarus Verilog、Yosys/ABC、slang、波形转换工具、
  固定版本 Verible 及对应源码、许可证和 SHA-256 校验文件。
- GitHub Actions 自动构建 Linux x64 与 Windows x64 离线包并在推送 `v*` 标签时发布 Release。

## 快速开始

### 下载离线发行包

前往 [GitHub Releases](https://github.com/1183710103/icarus-studio/releases) 下载对应平台压缩包，解压即用：

| 平台 | 压缩包 | 启动方式 |
| --- | --- | --- |
| Linux x64 | `VeriLoom-<版本>-linux-x64.tar.gz` | `./veriloom` |
| Windows x64 | `VeriLoom-<版本>-win32-x64.zip` | `VeriLoom.exe` |

每个压缩包旁附带 `.sha256` 校验文件：

```sh
# Linux
sha256sum -c VeriLoom-<版本>-linux-x64.tar.gz.sha256
```

```powershell
# Windows PowerShell
Get-FileHash .\VeriLoom-<版本>-win32-x64.zip -Algorithm SHA256
```

离线包内已包含完整工具链，无需安装 Icarus Verilog、Yosys、slang 或 Verible，也无需联网。
首次启动后点击「打开项目」或「新建项目」即可开始使用。详细打包结构与验证记录见
[`docs/packaging.md`](docs/packaging.md)。

### 从源码运行

环境要求：Node.js ≥ 22，以及可用的 Linux 图形会话或 Windows 桌面环境。

```sh
npm ci
npm run build
npm start          # 构建并启动 Electron
```

仿真与调试需要补丁版 Icarus Verilog（仓库提供源码与补丁，可用 `npm run ivdbg:build` 构建到
`vendor/iverilog/out`）；综合需要 Yosys；语言检查可选 slang 与 Verible。未安装的工具会自动跳过对应功能。

开发时可直接指定项目目录启动：

```sh
IVSTUDIO_PROJECT=/path/to/project npm start
```

在部分 Linux 容器/无 setuid 沙箱环境中，可追加 `--no-sandbox`：

```sh
node_modules/electron/dist/electron . --no-sandbox
```

## 开发与测试

```sh
npm run typecheck       # TypeScript 类型检查
npm run build           # 构建主进程、渲染进程与 Workers 到 dist/
npm run test:all        # 依次运行全部测试套件
npm run bench           # VCD 解析 / 参考对比 / 搜索 / 索引合成基准
```

| 命令 | 说明 |
| --- | --- |
| `npm test` | 参考项目原有网表/原理图/QIS 基线测试 |
| `npm run test:app` | 应用单元测试（波形格式/Worker、搜索、项目、FSM、依赖图、文档、内联提示、快速修复、Verible 参数等） |
| `npm run test:ivdbg` | 补丁版 `vvp` 调试协议端到端测试 |
| `npm run test:session` | 主进程仿真会话集成测试 |
| `npm run test:synthesis` | Yosys 综合脚本、统计与运行测试（需要 `yosys`） |
| `npm run test:stimulus` | 激励模型、生成/运行 TB、检查点/断言、批量回归与参数覆盖测试 |
| `npm run test:language` | 符号索引、宏预处理、slang 与 Verible 集成测试（工具缺失时跳过） |

外部测试依赖：Yosys 与 slang（来自 OSS CAD Suite 或 PATH）、可选的 `fst2vcd`/`lxt2vcd`/`vzt2vcd`，
以及可选 Verible `v0.0-4318-g18044dc8`（可通过 `IVSTUDIO_VERIBLE_DIR` 指定目录）。

## 本地离线打包

打包过程完全离线，所需输入均取自本机：

- `vendor/iverilog/out`（先运行 `npm run ivdbg:build`）；
- OSS CAD Suite（默认 `/opt/oss-cad-suite`，可用 `--toolchain` 或 `IVSTUDIO_OSS_CAD_SUITE` 指定）；
- Verible 官方发行包解压目录（`vendor/verible`、`/tmp/opencode/verible` 或 `--verible-dir` / `IVSTUDIO_VERIBLE_DIR`）；
- 本地 Electron 压缩包（`runtime/electron-v<版本>-<平台>-x64.zip`、本地缓存或 `--electron-zip`）。

```sh
npm run package:dir    # 生成 release/VeriLoom-<版本>-<平台>-x64 可运行目录
npm run package        # 生成目录 + 压缩包 + .sha256（Linux: tar.gz；Windows: zip）
```

更多选项与校验说明见 [`docs/packaging.md`](docs/packaging.md)。

## 项目结构

| 路径 | 说明 |
| --- | --- |
| `src/app/` | Electron 主进程、preload、渲染进程、工作台界面、编辑器语言服务、调试/仿真会话、激励与回归、Verible/语言检查、波形与 Worker |
| `src/*.ts` | 参考项目移植的网表/QIS/原理图/布线/lint 数据模块，以及配色、存储器映像等纯函数模块 |
| `src/ivdbg-client.ts` | 补丁版 `vvp` 调试服务器 Node 客户端 |
| `src/icarus-vcd.ts` | 自动 VCD 探针模块生成 |
| `vendor/iverilog/` | Icarus Verilog v13_0 源码压缩包、IDE 调试补丁与构建脚本 |
| `vendor/verible/` | Verible 许可证与来源说明 |
| `build/` | 应用图标源文件（`icon.svg`、`icon.png`、`icon.ico`） |
| `test/` | 各子系统单元与端到端测试套件 |
| `scripts/` | 构建、测试、基准与离线打包脚本 |
| `docs/` | 架构、阶段报告、打包说明与界面截图 |

## 文档与许可证

- 架构设计与功能实现细节：[`docs/architecture.md`](docs/architecture.md)
- 离线打包与双平台发行：[`docs/packaging.md`](docs/packaging.md)
- 第三方组件、许可证与来源声明：[`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)
- 参考项目 MIT 许可证：[`LICENSE.Verilog-IDE-MIT`](LICENSE.Verilog-IDE-MIT)

本项目以 **GPL-3.0-or-later** 发布（见 [`LICENSE`](LICENSE)）。特别感谢
[Verilog-IDE](https://github.com/SaraFanzee/Verilog-IDE)、
[Icarus Verilog](https://github.com/steveicarus/iverilog)、
[Yosys](https://github.com/YosysHQ/yosys)、
[ABC](https://github.com/berkeley-abc/abc)、
[slang](https://github.com/MikePopoloski/slang)、
[Verible](https://github.com/chipsalliance/verible) 与
[OSS CAD Suite](https://github.com/YosysHQ/oss-cad-suite-build) 等开源项目的作者与贡献者。

### 项目范围

织芯 VeriLoom 聚焦 **Verilog-2001/2005 的仿真、验证与网表分析**，不包含 FPGA 布线实现与比特流下载；
界面与文档以简体中文为主，所有运行时功能均在离线环境下完成。
