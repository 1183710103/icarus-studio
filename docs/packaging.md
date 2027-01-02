# 离线发行包（Linux x64 / Windows x64）

日期：2027-01-02。`scripts/package.mjs` 把 Electron 应用、补丁版 Icarus Verilog、Yosys/ABC、slang、
波形转换工具（fst2vcd / lxt2vcd / vzt2vcd）、Verible（格式化与风格检查）以及对应源码和许可证打包成
一个完全离线运行的发行目录/压缩包；打包过程本身也不访问网络。
仓库：<https://github.com/1183710103/icarus-studio>。Linux x64 与 Windows x64 均已通过
GitHub Actions 实际构建、打包和打包后工具链冒烟测试（见下文）。

## 打包前提

1. 应用已构建：`dist/main.cjs`、`preload.cjs`、`renderer.js`、`index.html`、workers 等存在
   （`npm run build`）。
2. 补丁版 Icarus 已构建到 `vendor/iverilog/out`（`npm run ivdbg:build`，产物含 `bin/iverilog`、
   `bin/vvp`、`lib/ivl`）。
3. 本机有一份 OSS CAD Suite（默认 `/opt/oss-cad-suite`；`--toolchain <dir>` 或环境变量
   `IVSTUDIO_OSS_CAD_SUITE` / `VERILOG_IDE_TOOLCHAIN` 可指定）：
   - Linux 提供 `bin/yosys`、`bin/yosys-abc`、`bin/slang`、`bin/fst2vcd`、`bin/lxt2vcd`、`bin/vzt2vcd`
     （包装脚本）、`libexec/*`、`share/yosys`、`lib/*`；
   - Windows 提供 `bin/yosys.exe`、`bin/yosys-abc.exe`、`bin/slang.exe`、`bin/fst2vcd.exe`、`bin/lxt2vcd.exe`、
     `bin/vzt2vcd.exe`、`bin`/`lib` 中的 MinGW 运行库 DLL、`share/yosys`、`lib/tcl*` 等。
4. 本机有固定版本的 Verible 发行包解压目录（默认依次检查 `vendor/verible` 与 `/tmp/opencode/verible`；
   `--verible-dir <dir>` 或环境变量 `IVSTUDIO_VERIBLE_DIR` 可显式指定；显式指定的目录缺少二进制会直接报中文错误）：
   - 固定版本 `v0.0-4318-g18044dc8`（Apache-2.0，来源 https://github.com/chipsalliance/verible ）；
   - Linux x86_64 资产 `verible-v0.0-4318-g18044dc8-linux-static-x86_64.tar.gz`
     （解压后 `bin/verible-verilog-format`、`bin/verible-verilog-lint`），SHA-256
     `b8a949679a10ee2f469c2966e251ff9e39c738938897691e92cbdedc89f7e88d`；
   - Windows x64 资产 `verible-v0.0-4318-g18044dc8-win64.zip`
     （含 `verible-verilog-format.exe`、`verible-verilog-lint.exe`），SHA-256
     `6fcb359b9bfde0c2c0a4ccc5e13a4eb0529cc7aecba70face15f87c16a10e812`；
   - 仅打包这两个二进制与 `vendor/verible/LICENSE` / `NOTICE.md`（Apache-2.0 原文与来源/校验说明），
     不打包其他 Verible 工具；缺少工具或许可证时打包失败并给出中文错误。
5. 本机有 Electron 压缩包 `electron-v<版本>-<平台>-x64.zip`：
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
node scripts/package.mjs --platform linux --toolchain /opt/oss-cad-suite --verible-dir /tmp/opencode/verible --electron-zip /path/electron.zip
# Windows（在 Windows 环境中运行，需先构建 Windows 版补丁 Icarus）：
node scripts/package.mjs --platform win32 --toolchain <OSS CAD Suite 解压目录> --verible-dir <Verible 解压目录> --electron-zip runtime/electron-v<VERSION>-win32-x64.zip
# 其它选项：--output-dir <dir>  --skip-archive  --keep-staging
```

产物位于 `release/`（已加入 `.gitignore`）：

- `release/Icarus-Studio-<version>-linux-x64/`：可运行目录（约 494 MB）
- `release/Icarus-Studio-<version>-linux-x64.tar.gz`：压缩包（约 187 MB；GitHub Actions 实测 186.7 MB）
- `release/Icarus-Studio-<version>-linux-x64.tar.gz.sha256`：SHA-256 校验文件
- `release/Icarus-Studio-<version>-win32-x64/`：Windows 可运行目录
- `release/Icarus-Studio-<version>-win32-x64.zip`：Windows 压缩包（GitHub Actions 实测 224.6 MB）
- `release/Icarus-Studio-<version>-win32-x64.zip.sha256`：SHA-256 校验文件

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
      iverilog/                       补丁版 Icarus Verilog（Linux: bin/iverilog、bin/vvp；
                                      Windows: bin/iverilog.exe、bin/vvp.exe；均含 lib/ivl、include…）
      verible/
        bin/                          verible-verilog-format、verible-verilog-lint
                                      （Windows 带 .exe；仅这两个官方二进制）
        LICENSE                       Verible Apache-2.0 许可证原文
        NOTICE.md                     固定版本、来源与 SHA-256 校验说明
      bin/                            Linux: yosys / yosys-abc / slang / fst2vcd / lxt2vcd / vzt2vcd 启动包装脚本；
                                      Windows: 同名 .exe + 运行库 DLL
      libexec/                        Linux: yosys / yosys-abc / slang / fst2vcd / lxt2vcd / vzt2vcd 实际二进制
      lib/                            Linux: 共享库闭包（含 libfst/libz/libbz2）、内嵌动态加载器 ld-linux-x86-64.so.2、Tcl 运行库；
                                      Windows: Tcl 运行库数据
      share/yosys/                     Yosys 技术映射/仿真等数据文件
      license/                         OSS CAD Suite 随附许可证（含 LICENSE.gtkwave 等）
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
    `<resources>/toolchain/oss-cad-suite` → `<resources>/toolchain`（发行包平铺布局）→ 系统 PATH；
  - 波形转换工具（fst2vcd / lxt2vcd / vzt2vcd）：`IVSTUDIO_FST2VCD` / `IVSTUDIO_LXT2VCD` /
    `IVSTUDIO_VZT2VCD`（或 `IVSTUDIO_OSS_CAD_SUITE`）→ 开发目录 `vendor/oss-cad-suite/bin` →
    `<resources>/toolchain/oss-cad-suite/bin` → `<resources>/toolchain/bin` → 系统 PATH；
    Windows 自动查找 `.exe`，转换子进程环境会补上工具链 bin/lib 目录；
  - Verible 格式化/风格检查：`IVSTUDIO_VERIBLE_FORMAT` / `IVSTUDIO_VERIBLE_LINT` → `IVSTUDIO_VERIBLE_DIR` →
    开发目录 `vendor/verible/bin` → 打包资源 `<resources>/toolchain/verible/bin` →
    `<resources>/toolchain/bin` → 系统 PATH。
- **OSS CAD Suite 只取必要子集（Linux）**：复制 Yosys/ABC/slang 与 fst2vcd/lxt2vcd/vzt2vcd 的包装脚本、
  `libexec` 二进制、`share/yosys`、许可证与 Tcl 数据；共享库不整目录复制，而是使用套件自带的
  `lib/ld-linux-x86-64.so.2 --library-path <lib> --list <binary>` 查询全部 `libexec` 二进制
  （含波形转换器，新增 libfst/libz/libbz2 依赖闭包）的依赖，因此旧 glibc 构建主机也能准确收集所需库
  并连同动态加载器一起复制。`lib/yosys-abc` 创建指向 `../bin/yosys-abc` 的符号链接，保证 Yosys 的 ABC
  调用在发行包里可用。
- **Windows 打包差异**：
  - 补丁版 Icarus 在 `windows-latest` 的 MSYS2 MinGW64 中通过 `vendor/iverilog/build.sh` 从源码构建
    （安装 `gcc`、`make`、`flex`、`bison`、`gperf`、`patch`、`zlib`、`bzip2`）；`build.sh` 兼容 `vvp.exe`
    并用文件捕获版本输出，避免 Windows/MSYS2 下管道 SIGPIPE 导致误报失败。
  - 构建后对 `out/bin/*.exe`、`out/lib/ivl/*.exe|*.vpi|*.vpl|*.dll` 执行 `ldd`，把依赖的 MinGW
    运行库 DLL 复制到 `out/bin/` 与 `out/lib/ivl/`，随发行包一起分发。
  - Yosys/ABC/slang 与 fst2vcd/lxt2vcd/vzt2vcd 的 DLL 闭包由 `scripts/windows-libraries.mjs` 直接解析
    PE 导入表得到，并复制到 `resources/toolchain/bin/` 让可执行文件同目录加载；Tcl 数据复制到
    `resources/toolchain/lib/`。
  - `src/app/toolchain.ts` 的 `applyToolchainEnv()` 在打包运行时把工具链 `bin`（及 Windows 的 `lib`）
    加入子进程 `PATH`，并把 `TCL_LIBRARY`/`TK_LIBRARY` 指向发行包里的 Tcl 数据，保证 Yosys 的 Tcl
    解释器在离线 Windows 环境可初始化。
  - Windows 压缩包使用 PowerShell `Expand-Archive` / `Compress-Archive`；目录大小在 Node 中递归统计，
    不依赖 `du`。
- **Verible 打包**：`scripts/package.mjs` 校验并从 `--verible-dir` / `IVSTUDIO_VERIBLE_DIR` 或默认
  `vendor/verible`、`/tmp/opencode/verible` 中选择包含两个二进制的目录，只复制
  `verible-verilog-format` 与 `verible-verilog-lint` 到 `resources/toolchain/verible/bin/`，
  同时复制 `LICENSE`（优先取自 Verible 目录，否则取 `vendor/verible/LICENSE`）与 `NOTICE.md`；
  缺失时抛出带固定版本下载链接与校验值的中文错误。Linux 二进制为官方静态链接（`ldd` 显示非动态可执行文件），
  Windows 官方 ZIP 二进制依赖系统 VC++ 运行库（保持原样，不额外附带 DLL）。
- **源码合规**：发行包附带 `resources/source/app`（本项目源码）与 `resources/source/iverilog`
  （上游压缩包 + 补丁 + 构建脚本），满足 GPL 源码可获取要求；工具许可证（含 Verible Apache-2.0）一并保留。
- **完全离线**：脚本不调用 curl/wget；Electron 仅使用本地校验过的压缩包；生成运行时 `package.json`
  去掉开发依赖与脚本字段。外部波形转换由主进程直接调用随包 `fst2vcd` / `lxt2vcd` / `vzt2vcd`，
  VCD 从 stdout 捕获（不写临时文件），主波形输出上限 500 MB/超时 120 秒，参考波形上限 200 MB。

## 验证结果（Linux x64）

对打包后的 `release/Icarus-Studio-0.1.0-linux-x64/`：

1. **工具链来源**：在清除 `IVSTUDIO_IVL_PREFIX` / `IVSTUDIO_YOSYS` / `IVSTUDIO_SLANG` 且
   `PATH=/usr/bin:/bin` 的干净环境中启动打包应用，`window.ivstudio.appInfo()` 报告：
   - `source: "bundled"`, `patched: true`；
   - iverilog / vvp 指向 `resources/toolchain/iverilog/bin/*`；
   - yosys / slang 指向 `resources/toolchain/bin/*`；
   - veribleFormat / veribleLint 指向 `resources/toolchain/verible/bin/*`。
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
7. **Verible 打包校验（本地验证）**：使用 `--verible-dir /tmp/opencode/verible` 打包后，
   `resources/toolchain/verible/bin/` 仅包含 `verible-verilog-format` 与 `verible-verilog-lint`，
   `LICENSE`/`NOTICE.md` 已随包；在 `PATH=/usr/bin:/bin` 干净环境中 `--version` 输出
   `v0.0-4318-g18044dc8`，stdin 格式化与 `--rules=+signal-name-style` 风格检查冒烟均通过；
   缺少 Verible 目录时打包脚本按预期以中文错误失败。

同时修正/补充的测试：

- `test/session-suite.ts` 新增「无关 testbench 文件自带 `$dumpvars` 不影响顶层 TB 使用自动 VCD 探针」；
- `test/synthesis-suite.ts` 新增「忽略未被实例化的 testbench 文件（含带 `forever` 的生成 TB）」，
  且综合输入文件过滤规则单测；实际用 `gate-abc` 验证 ABC 正常；
- 清理参考项目旧界面/未使用文件后，全部测试（`test`、`app`、`ivdbg`、`session`、`synthesis`、
  `stimulus`、`language`）与 typecheck/build 均保持通过。

## 性能基准与启动/打包观察

- **性能基准**：`npm run bench` 运行 `scripts/bench.mjs`，用合成数据测量 VCD 流式解析吞吐、参考 VCD 对比、
  项目搜索与项目索引构建，输出中英双语表格（约 1 秒，仅供参考，不作严格时间阈值）。需要 Node.js ≥ 22 与
  已安装的 esbuild（devDependencies），不需要 Electron、图形会话或外部工具链；临时打包产物写入
  `.test-output/` 并在结束时删除。
- **Worker 资产**：构建产物新增 `dist/vcd-worker.js`（与 `index-worker.js`、`layout-worker.js`、
  `sim-worker.js`、`editor-worker.js`、`elk-worker.js` 并列）。打包脚本递归复制 `dist/`，发行包
  `resources/app/dist/` 自动包含 VCD Worker；页面 CSP 的 `worker-src 'self'` 允许相对路径加载，渲染进程
  用 `new Worker('./vcd-worker.js')`，在 file:// 打包环境与开发环境路径一致。
- **回退与兼容**：旧发行包或打包遗漏 Worker 文件时，渲染进程捕获 Worker 构造/加载错误并自动改用同步 VCD
  解析，不影响仿真、波形显示、参考对比、CSV/PNG 导出与信号组功能；因此打包前置检查无需强制新增文件，
  但仍建议打包后确认 `dist/vcd-worker.js` 存在（`npm run build` 会重新生成）。
- **启动观察**：VCD Worker 在创建波形视图时建立，空闲时无解析负载；主线程启动流程与索引 Worker 类似不发
  网络请求、不新增 npm 依赖。波形画布改为固定视口大小，极大信号数量下不再分配超高 Canvas；渲染线程仍
  保留增量解析镜像，内存约为解析结果的两份，参考 VCD 解析仍在 UI 线程同步执行（200 MB 上限）。

## 后续更新

- 打包脚本补充跨平台工作（Windows 下不再依赖 `du` 统计大小、按平台检查 Icarus `.exe` 后缀），
  并修复 Linux 构建主机 glibc 版本较旧时依赖库收集失败的问题；`README.md`、`docs/` 与对应源码一并更新进发行包。
- 新增的 lint 设置（项目 `ivstudio.json` 中 `lint` 字段）与波形跳变导航/PNG 导出已包含在最新 `dist` 中；
  PNG 保存通过 Electron 原生保存对话框完成，权限与普通桌面应用一致。

## GitHub Actions 自动打包（`.github/workflows/offline-packages.yml`）

推送到 `main`、手动 `workflow_dispatch` 或推送 `v*` 标签时自动构建双平台离线包：

- **Linux x64（ubuntu-22.04）**：安装 build-essential/flex/bison/gperf/unzip/zip → `npm ci` →
  `npm run ivdbg:build` 构建补丁版 Icarus → `typecheck` + `build` → 下载固定版本 OSS CAD Suite
  （`2027-01-01`）、固定版本 Verible（校验 SHA-256 并解压到 `tools/verible`）与 Electron ZIP →
  设置 `PATH` 与 `IVSTUDIO_VERIBLE_DIR` 运行 `npm run test:all` → `scripts/package.mjs --platform linux --verible-dir tools/verible`
  → 在干净环境中冒烟测试打包后的 `iverilog`、`vvp -d`、`yosys`、`slang`、`fst2vcd`/`lxt2vcd`/`vzt2vcd`
  （包括用套件 `vcd2fst` 生成小 FST 后由打包 `fst2vcd` 转回 VCD）、`verible-verilog-format`/`verible-verilog-lint`
  版本与格式化/风格检查，并实际编译运行 smoke TB、用 Yosys 做一次 `synth` 生成 JSON
  → 上传 `Icarus-Studio-*-linux-x64.tar.gz(.sha256)` 工件。
- **Windows x64（windows-latest）**：`msys2/setup-msys2` 安装 MinGW64 GCC、make、flex、bison、gperf、
  diffutils、patch、zlib、bzip2 → 在 MSYS2 中运行 `vendor/iverilog/build.sh` 构建补丁版 Icarus，
  收集 `.exe/.vpi/.vpl/.dll` 的 MinGW 运行库 DLL 到 `bin` 与 `lib/ivl` → `npm ci` / `typecheck` / `build`
  → 下载 OSS CAD Suite、固定版本 Verible（校验 SHA-256 并用 PowerShell `Expand-Archive` 解压）与 Electron ZIP
  → `scripts/package.mjs --platform win32 --verible-dir tools/verible`（PowerShell 解压/压缩）
  → 冒烟测试打包后的 `iverilog.exe`、`vvp.exe -h`（含 `-d port`）、`yosys.exe`、`slang.exe`、
  `fst2vcd.exe`/`lxt2vcd.exe`/`vzt2vcd.exe`、`verible-verilog-format.exe`/`verible-verilog-lint.exe` 版本及
  格式化/风格检查，实际编译运行 Windows smoke TB（输出 `SMOKE_OK 2`），用打包 Yosys 完成一次 `synth` 并生成 JSON
  → 上传 `Icarus-Studio-*-win32-x64.zip(.sha256)` 工件。
- **Release**：推送 `v*` 标签时，release job 下载两个平台的工件并通过 `softprops/action-gh-release`
  生成 GitHub Release（含自动发布说明、两个平台压缩包及 `.sha256`）。
- 工具链版本通过 workflow 顶部环境变量固定：`OSS_CAD_SUITE_VERSION=2027-01-01`（Yosys/ABC/slang 与波形转换工具）、
  `VERIBLE_VERSION=v0.0-4318-g18044dc8` 及两平台 Verible 资产 SHA-256；Electron 版本由
  `node_modules/electron/package.json` 动态读取并按 `checksums.json` 校验。

### 已验证结果（Actions run 53151438060，提交 54f9703）

- Linux x64 job 成功：`npm run test:all` 全部通过；打包产物 `Icarus-Studio-linux-x64` 工件
  186.7 MB；打包后工具链冒烟测试通过。
- Windows x64 job 成功：MSYS2 构建补丁版 Icarus 成功；打包产物 `Icarus-Studio-windows-x64` 工件
  224.6 MB；打包后 `iverilog.exe -V`、`vvp.exe -h`（含 `-d port`）、`yosys.exe -V`、`slang.exe --version`、
  smoke TB 编译运行（`SMOKE_OK 2`）、Yosys `synth` 写 JSON 全部通过。
- 推送 `v0.1.0` 标签后 Release job 使用上述两个平台工件生成 GitHub Release。

## 已知限制

1. **Windows 验证范围**：Windows x64 的构建、打包与打包后命令行工具链已由 GitHub Actions 实测通过
   （见上）；尚未在 Windows 桌面环境人工操作 Electron GUI，Windows 界面交互与 Linux 同样需要实际桌面
   会话验证。
2. **Linux 运行环境依赖**：Electron 自身仍需要图形桌面会话及系统图形/X11 库（与一般 Electron 应用相同）；
   `chrome-sandbox` 的 setuid 权限依赖解压方式，容器/受限环境下仍需 `--no-sandbox`（开发/测试用）。
3. **发行包体积**：Linux 目录约 494 MB（压缩约 187 MB），Windows 压缩包约 225 MB；主要来自 Electron、
   Icarus 与 Yosys/ABC/slang 二进制及源码包（新增 Verible 两个静态二进制约 9 MB），未做进一步裁剪或拆分。
4. **架构**：仅 x64；不支持 arm64 或其他架构的交叉打包。
5. **自动更新/安装器**：未提供；仅提供便携目录与压缩包，首次运行需手动指定项目目录。
6. 参考项目旧界面/未使用文件已清理；`src/` 只保留当前应用实际使用或参考项目测试继续依赖的模块。
7. 外部 FST/LXT/LXT2/VZT 波形转换需要随包或 PATH 中的 `fst2vcd` / `lxt2vcd` / `vzt2vcd`；转换后的完整
   VCD 文本通过主进程 IPC 传给渲染线程，超大文件受主波形 500 MB（参考 200 MB）与 120 秒超时限制。
8. **Verible 限制**：诊断消息保留上游英文原文（UI 提示与错误为中文）；Windows 官方 Verible 二进制需要
   Microsoft Visual C++ 2015–2022 Redistributable（通常系统已有），发行包未附带 VC 运行库 DLL。
