# 第三方组件与许可声明

本项目整体以 GPL-3.0-or-later 发布（见 `LICENSE`）。以下组件/代码来源需要保留相应声明。

## Verilog-IDE（参考项目）

- 来源：https://github.com/SaraFanzee/Verilog-IDE
- 许可：MIT（原文见 `LICENSE.Verilog-IDE-MIT`，Copyright (c) 2026 SrarFanzee）
- 使用方式：本项目初始的 `src/`、`scripts/`、`test/` 结构与大量代码从该项目移植并改造，
  保留了网表/QIS 仿真、原理图布局布线、lint 中文诊断映射等模块，并在此基础上重写了现代工作台、
  Icarus 调试/波形、激励与输出期望值比较和离线工具链打包。原项目旧界面与未使用文件已清理。
  原项目的 MIT 许可与 GPL-3.0-or-later 兼容；本项目继续以 GPL 发布，并保留 MIT 声明。

## Icarus Verilog

- 来源：https://github.com/steveicarus/iverilog ，版本 v13_0
- 许可：GPL-2.0-or-later（源码见 `vendor/iverilog/iverilog-13_0.tar.gz` 与 `vendor/iverilog/patches/`）
- 使用方式：以补丁形式修改 `vvp`（调试服务器），源码随仓库提供；发行版将附对应源码与补丁。

## Verible

- 来源：https://github.com/chipsalliance/verible ，固定版本 `v0.0-4318-g18044dc8`（commit `18044dc8`）
- 许可：Apache-2.0（完整原文见 `vendor/verible/LICENSE` 与发行包
  `resources/toolchain/verible/LICENSE`；来源与校验说明见 `vendor/verible/NOTICE.md`
  与发行包 `resources/toolchain/verible/NOTICE.md`）
- 使用方式：主进程通过 `verible-verilog-format` 格式化 Verilog 源码、通过 `verible-verilog-lint`
  做可选的风格检查（`src/app/verible.ts`，IPC `verible:lint` / `verible:format`）。离线发行包仅附带
  官方发布的两个二进制（未修改），位于 `resources/toolchain/verible/bin/`；本地开发/测试可用
  `IVSTUDIO_VERIBLE_DIR` 或解压到 `vendor/verible` / `/tmp/opencode/verible`。
- 固定发布资产与 SHA-256：
  - Linux x86_64：`verible-v0.0-4318-g18044dc8-linux-static-x86_64.tar.gz`
    （`b8a949679a10ee2f469c2966e251ff9e39c738938897691e92cbdedc89f7e88d`）
  - Windows x64：`verible-v0.0-4318-g18044dc8-win64.zip`
    （`6fcb359b9bfde0c2c0a4ccc5e13a4eb0529cc7aecba70face15f87c16a10e812`）
  - 源码：https://github.com/chipsalliance/verible/archive/refs/tags/v0.0-4318-g18044dc8.tar.gz
- 说明：Windows 官方 ZIP 内的二进制依赖 Microsoft Visual C++ 2015–2022 Redistributable
  （`MSVCP140.dll` / `VCRUNTIME140*.dll`，通常由系统或 VC++ 运行库提供），发行包保持官方文件原样未额外附带。

## 开发依赖（当前 `package.json`）

| 组件 | 许可 | 用途 |
| --- | --- | --- |
| Electron | MIT | 桌面应用运行时 |
| Monaco Editor | MIT | 代码编辑器 |
| elkjs | EPL-2.0 | 原理图自动布局 |
| esbuild | MIT | 构建打包（开发期） |
| TypeScript | Apache-2.0 | 类型检查（开发期） |
| @types/node | MIT | 类型声明（开发期） |
| tar-stream | MIT | 打包脚本依赖（开发期） |

## 随离线发行版分发的工具

- **Yosys**（ISC 许可）与 **ABC**（随 Yosys 的 `yosys-abc`，BSD 类许可）：从本机 OSS CAD Suite 选取
  Yosys / ABC / slang 可执行文件、所需共享库、`share/yosys` 数据与 Tcl 运行库，许可证文件位于
  发行包 `resources/toolchain/license/`。
- **slang**（MIT 许可）：同上随发行包分发。
- **GTKWave / libfst / LXT2 / VZT 波形转换工具**（`fst2vcd`、`lxt2vcd`、`vzt2vcd`）：从 OSS CAD Suite 选取，
  用于把外部 FST/LXT/LXT2/VZT 波形转换为 VCD；相关共享库（libfst 等）随包分发，许可证原文见发行包
  `resources/toolchain/license/LICENSE.gtkwave`（GTKWave 及相关组件版权声明）。
- **Verible**（Apache-2.0 许可）：官方固定版本 `v0.0-4318-g18044dc8` 的
  `verible-verilog-format` / `verible-verilog-lint`，随发行包位于
  `resources/toolchain/verible/`（含 `bin/`、`LICENSE`、`NOTICE.md`）。
- **补丁版 Icarus Verilog**（GPL-2.0-or-later）：发行包 `resources/toolchain/iverilog/`，
  对应源码压缩包、补丁与构建脚本随附在 `resources/source/iverilog/`。
- **本项目源码**（GPL-3.0-or-later）：随附在 `resources/source/app/`，便于离线获取对应源码。
- 其他随 Electron 打包的运行时组件以发行包内 Electron 的许可证文件为准。

> 说明：`node_modules/` 中各包的完整许可证文本在最终安装包中随附；上表仅列出直接依赖。
