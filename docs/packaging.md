# 离线发行包（Linux x64 已验证）

日期：2027-01-01。`scripts/package.mjs` 把 Electron 应用、补丁版 Icarus Verilog、Yosys/ABC、slang
以及对应源码和许可证打包成一个完全离线运行的发行目录/压缩包；打包过程本身也不访问网络。

## 打包前提

1. 应用已构建：`dist/main.cjs`、`preload.cjs`、`renderer.js`、`index.html`、workers 等存在
   （`npm run build`）。
2. 补丁版 Icarus 已构建到 `vendor/iverilog/out`（`npm run ivdbg:build`，产物含 `bin/iverilog`、
   `bin/vvp`、`lib/ivl`）。
3. 本机有一份 OSS CAD Suite（默认 `/opt/oss-cad-suite`；`--toolchain <dir>` 或环境变量
   `IVSTUDIO_OSS_CAD_SUITE` / `VERILOG_IDE_TOOLCHAIN` 可指定），提供 `bin/yosys`、`bin/yosys-abc`、
   `bin/slang`、`share/yosys`、`libexec/*`、`lib/*` 等。
4. 本机有 Electron 压缩包 `electron-v<版本>-<平台>-x64.zip`：
   - `--electron-zip <path>` 显式指定；或
   - 放到 `runtime/` 目录；或
   - 已存在于 `~/.cache/electron` 缓存（脚本会递归查找）。
   脚本不会下载 Electron；找到后会用 `node_modules/electron/checksums.json` 校验 SHA-256。

## 命令

```sh
npm run package:dir    # 生成解包目录，不压缩（调试打包内容用）
npm run package        # 生成目录 + 压缩包 + .sha256
npm run package:linux  # 显式指定 Linux x64
# 等价直接调用：
node scripts/package.mjs --platform linux --toolchain /opt/oss-cad-suite --electron-zip /path/electron.zip
# 其它选项：--output-dir <dir>  --skip-archive
```

产物位于 `release/`（已加入 `.gitignore`）：

- `release/Icarus-Studio-<version>-linux-x64/`：可运行目录（约 494 MB）
- `release/Icarus-Studio-<version>-linux-x64.tar.gz`：压缩包（约 187 MB，最新实测 186.5 MB）
- `release/Icarus-Studio-<version>-linux-x64.tar.gz.sha256`：SHA-256 校验文件

## 发行目录结构

```
Icarus-Studio-0.1.0-linux-x64/
  icarus-studio                       Electron 可执行文件（重命名）
  README.md  LICENSE  THIRD_PARTY_NOTICES.md  LICENSE.Verilog-IDE-MIT
  docs/                               设计/验证/打包文档
  resources/
    app/
      package.json                    仅保留运行时字段（main: dist/main.cjs）
      dist/                           应用构建产物（含 workers、Monaco、ELK worker）
    toolchain/
      iverilog/                       补丁版 Icarus Verilog（bin/iverilog、bin/vvp、lib/ivl、include…）
      bin/                            yosys / yosys-abc / slang 启动包装脚本
      libexec/                        yosys / yosys-abc / slang 实际二进制
      lib/                            二进制依赖的共享库闭包（含 LibreOffice 无关项全部剔除）、
                                      内嵌动态加载器 ld-linux-x86-64.so.2、Tcl 运行库、yosys-abc 符号链接
      share/yosys/                     Yosys 技术映射/仿真等数据文件
      license/                         OSS CAD Suite 随附许可证
    source/
      app/                            本项目源码（src、scripts、test、docs、package*.json 等）
      iverilog/                       iverilog-13_0.tar.gz、patches/、build.sh、README.md
```

## 关键实现点

- **Icarus 可重定位**：`iverilog` 位于 `<资源>/toolchain/iverilog/bin`，其库位于
  `<...>/lib/ivl`。`src/app/iverilog.ts` 在编译时自动检测同级 `lib/ivl` 并追加 `-B <lib/ivl>`，
  因此生成的 `.vvp` 中 `.vpi_module` 指向发行包内路径，不依赖构建时的绝对前缀；复制目录后可直接运行。
- **工具链解析优先级**（`src/app/toolchain.ts`）：
  - 补丁版 Icarus：`IVSTUDIO_IVL_PREFIX` → `<appRoot>/vendor/iverilog/out`（开发）→
    `<resources>/toolchain/iverilog`（发行包）→ 系统 PATH；
  - Yosys / slang：`IVSTUDIO_YOSYS` / `IVSTUDIO_SLANG` → 开发目录 `vendor/oss-cad-suite` →
    `<resources>/toolchain/oss-cad-suite` → `<resources>/toolchain`（发行包平铺布局）→ 系统 PATH。
- **OSS CAD Suite 只取必要子集**：复制 Yosys/ABC/slang 的包装脚本与 `libexec` 二进制、`share/yosys`、
  许可证与 Tcl 数据；共享库不整目录复制，而是对三个 `libexec` 二进制运行 `ldd`（带套件 `lib` 的
  `LD_LIBRARY_PATH`），收集依赖闭包并连同套件自带动态加载器一起复制。`lib/yosys-abc` 创建指向
  `../bin/yosys-abc` 的符号链接，保证 Yosys 的 ABC 调用在发行包里可用。
- **源码合规**：发行包附带 `resources/source/app`（本项目源码）与 `resources/source/iverilog`
  （上游压缩包 + 补丁 + 构建脚本），满足 GPL 源码可获取要求；工具许可证一并保留。
- **完全离线**：脚本不调用 curl/wget；Electron 仅使用本地校验过的压缩包；生成运行时 `package.json`
  去掉开发依赖与脚本字段。

## 验证结果（Linux x64）

对打包后的 `release/Icarus-Studio-0.1.0-linux-x64/`：

1. **工具链来源**：在清除 `IVSTUDIO_IVL_PREFIX` / `IVSTUDIO_YOSYS` / `IVSTUDIO_SLANG` 且
   `PATH=/usr/bin:/bin` 的干净环境中启动打包应用，`window.ivstudio.appInfo()` 报告：
   - `source: "bundled"`, `patched: true`；
   - iverilog / vvp 指向 `resources/toolchain/iverilog/bin/*`；
   - yosys / slang 指向 `resources/toolchain/bin/*`。
2. **编译检查**：打开项目 `tb/tb_counter.v` 点击编译检查，返回 2 条 slang 中文诊断
   （`rtl/counter.v:1 设计单元缺少时间尺度` 错误、`tb/tb_counter.v:6 未使用线网` 警告），
   toast「检查发现 1 个错误，1 个警告」——补丁版 Icarus 与打包 slang 均工作。
3. **综合**：通过 IPC 直接运行打包 Yosys：
   - `gate-abc` 模板：`ok: true`，22 个单元、8 个触发器，日志显示 ABC 执行成功；
   - `lut4` 模板：`ok: true`，18 个单元、8 个触发器、10 个 LUT；
   - UI 点击「综合」（demo 配置为 `gate-std`）：自动切到网表视图，统计 24 单元/8 触发器/最长逻辑级数 5，
     SVG 原理图渲染出 29 个图元，快速仿真就绪。
4. **仿真**：点击「运行」普通 testbench，命中 `$stop` 暂停在 `tb/tb_counter.v:21`、时间显示 `140 ns`
   并读取信号 `clk=1, en=0, rst_n=1, count=A`；继续后结束于 `160 ns`，自动生成波形并显示
   `tb_counter.count[7:0]`、`clk`、`en`、`rst_n`（VCD 探针与波形解析正常）。
5. **无 TB 激励**：打开「激励」页自动读取 `counter` 端口（`clk/rst_n/en` 输入、`count` 输出），
   载入已保存的 `stimulus/counter.ivstim`。
6. **打包校验**：压缩包 `.sha256` 已生成；`tar.gz` 解压后目录结构完整。

同时修正/补充的测试：

- `test/session-suite.ts` 新增「无关 testbench 文件自带 `$dumpvars` 不影响顶层 TB 使用自动 VCD 探针」；
- `test/synthesis-suite.ts` 新增「忽略未被实例化的 testbench 文件（含带 `forever` 的生成 TB）」，
  且综合输入文件过滤规则单测；实际用 `gate-abc` 验证 ABC 正常；
- 清理参考项目旧界面/未使用文件后，全部测试（`test`、`app`、`ivdbg`、`session`、`synthesis`、
  `stimulus`、`language`）与 typecheck/build 均保持通过。

## 后续更新

- 打包脚本补充跨平台工作（Windows 下不再依赖 `du` 统计大小、按平台检查 Icarus `.exe` 后缀），
  重新打包验证仍在 Linux x64 通过；`README.md`、`docs/` 与对应源码一并更新进发行包。
- 新增的 lint 设置（项目 `ivstudio.json` 中 `lint` 字段）与波形跳变导航/PNG 导出已包含在最新 `dist` 中；
  PNG 保存通过 Electron 原生保存对话框完成，权限与普通桌面应用一致。

## GitHub Actions 自动打包（`.github/workflows/offline-packages.yml`）

推送到 `main`、手动 `workflow_dispatch` 或推送 `v*` 标签时自动构建双平台离线包：

- **Linux x64（ubuntu-22.04）**：安装 flex/bison/gperf/zip/unzip → `npm ci` → 构建补丁版 Icarus →
  `typecheck` + `build` → 下载固定版本 OSS CAD Suite 与 Electron ZIP → 运行应用测试套件 →
  `scripts/package.mjs --platform linux` → 上传 `Icarus-Studio-*-linux-x64.tar.gz(.sha256)` 工件。
- **Windows x64（windows-latest）**：`msys2/setup-msys2` 安装 MinGW64 GCC、make、flex、bison、gperf →
  MSYS2 中运行 `vendor/iverilog/build.sh` 构建补丁版 Icarus 并复制 MinGW 运行库 DLL（`ldd` 检测）到
  `bin` 与 `lib/ivl` → `npm ci` / `typecheck` / `build` → 下载 OSS CAD Suite 与 Electron ZIP →
  `scripts/package.mjs --platform win32`（PowerShell 解压/压缩）→ 上传
  `Icarus-Studio-*-win32-x64.zip(.sha256)` 工件。
- **Release**：推送 `v*` 标签时，release job 下载两个平台的工件并通过 `softprops/action-gh-release`
  生成 GitHub Release（含自动发布说明和全部压缩包/哈希）。
- 工具链版本通过 workflow 顶部环境变量固定：`OSS_CAD_SUITE_VERSION=2027-01-01`（Yosys/ABC/slang），
  Electron 版本由 `node_modules/electron/package.json` 动态读取并按 `checksums.json` 校验。

## 已知限制

1. **Windows 打包**：`scripts/package.mjs --platform win32` 分支已编写（复制窗口工具链二进制与 DLL、
   PowerShell/zip 归档），但未在 Windows 环境验证；需使用 Windows 版 OSS CAD Suite 与 Windows 版
   补丁版 Icarus 构建产物。
2. **Linux 运行环境依赖**：Electron 自身仍需要图形桌面会话及系统图形/X11 库（与一般 Electron 应用相同）；
   `chrome-sandbox` 的 setuid 权限依赖解压方式，容器/受限环境下仍需 `--no-sandbox`（开发/测试用）。
3. **发行包体积**：约 494 MB（压缩 187 MB），主要来自 Electron、Icarus lib/ivl、Yosys/ABC 二进制与源码包；
   未做进一步裁剪或拆分。
4. **架构**：仅 x64；不支持 arm64 或其他架构的交叉打包。
5. **自动更新/安装器**：未提供；仅提供便携目录与压缩包，首次运行需手动指定项目目录。
6. 参考项目旧界面/未使用文件已清理；`src/` 只保留当前应用实际使用或参考项目测试继续依赖的模块。
