# Icarus Verilog（带 IDE 调试服务器的分支）

本目录保存我们维护的 Icarus Verilog 补丁。上游版本：**v13_0**（`iverilog-13_0.tar.gz`，GPL-2.0-or-later）。

## 补丁内容

`patches/0001-vvp-ide-debug-server.patch` 与 `patches/0002-vvp-debug-stepping.patch` 对上游 `vvp` 做以下最小改动：

- 新增 `vvp/debug.cc`、`vvp/debug.h`：内置 IDE 调试服务器，通过 `vvp -d <port>` 启用，只监听 `127.0.0.1`。提供：
  - 源码语句级断点（利用 `-pfileline=1` 生成的 `%file_line` 信息）、单步、继续、暂停、`$stop` 暂停；
  - 作用域与信号枚举（`TREE`），信号读取（`GET`），force/deposit（`SET`）、release（`RELEASE`）；
  - 时间查询（`TIME`），文件表（`FILES`）；
  - 文件行协议，见 `vvp/debug.cc` 文件头注释。
- `vvp/vthread.cc`：`of_FILE_LINE` 在启用调试服务器时调用行钩子。
- `vvp/schedule.cc`：事件调度循环里轮询异步 `PAUSE`。
- `vvp/stop.cc`：新增 `vvp_flush_output()`（`$fflush` + `$dumpflush`）；连接调试器时 `$stop` 改为通知 IDE 暂停，而不是进入 readline 交互。调试服务器在每次暂停（断点/单步/暂停/`$stop`）前调用该函数，确保暂停时 VCD 波形已刷新到文件。
- `vvp/lib_main.cc`：设计编译完成后启动调试服务器，仿真结束后通知退出。
- `vvp/main.cc`：新增 `-d port` 选项。
- `vvp/Makefile.in`：加入 `debug.o`，Windows 下链接 `-lws2_32`。
- `vvp/file_line.cc`、`vvp/vpi_priv.h`：提供读取 `%file_line` 句柄中文件索引和行号的辅助函数。
- `patches/0002-vvp-debug-stepping.patch`：在调试服务器中增加 `STEP`/`STEPI`（步入）、`STEPO`（步过）、
  `STEPU`（跳出）、`STACK`（作用域调用栈）命令，并在 `vthread` 中增加线程调用深度/作用域栈辅助函数。

文件/行信息由编译选项 `-pfileline=1` 产生（IDE 调用 `iverilog` 时会始终带上）。

## 构建

```sh
npm run ivdbg:build
# 或：bash vendor/iverilog/build.sh
```

构建机需要：C/C++ 编译器、make、flex、bison、gperf（运行时不需要）。脚本会：

1. 把 `iverilog-13_0.tar.gz` 解压到 `.build/`；
2. 应用补丁（只应用一次）；
3. `./configure --prefix=vendor/iverilog/out && make -j && make install`。

产物位于 `vendor/iverilog/out`（被 `.gitignore` 忽略）：

- `out/bin/iverilog`、`out/bin/vvp`、`out/bin/iverilog-vpi`
- `out/lib/ivl/`（`vvp.tgt`、`system.vpi` 等 VPI 模块与目标）

## 协议概览

连接后 `vvp` 发送 `READY\t1\t<time>`，并等待命令；此时可以设置断点、查询作用域/信号。发送 `GO` 或 `STEP` 后仿真开始。

主要命令（请求/应答均为一行，字段以 TAB 分隔）：

| 命令 | 应答 |
| --- | --- |
| `FILES` | `FILES` → `FILE\t<idx>\t<path>` … `END` |
| `TREE` | `TREE` → `SCOPE/VAR/PORT` 行 … `END` |
| `BP <file> <line>` / `UNBP <file> <line>` / `CLEARBP` / `LISTBP` | `OK` / `BPS` … `END` |
| `GET <fullName>` | `VAL\t<name>\t<bits>` 或 `VALREAL\t<name>\t<value>` |
| `SET <force\|deposit> <bits> <fullName>` | `OK` 或 `ERR ...` |
| `RELEASE <fullName>` | `OK` |
| `TIME` | `TIME\t<ticks>` |
| `GO` / `CONT` / `STEP` / `STEPO` / `STEPU` / `STACK` / `PAUSE` / `QUIT` | `OK`；`STACK` 返回 `STACK\t<root scope>\t...\t<current scope>`；异步事件 `STOP\t<reason>\t<file>\t<line>\t<time>`，正常结束 `EXIT\t<time>` |

`bits` 是高位在前的二进制字符串（`0/1/x/z`），宽度必须与信号一致。时间单位是 `vvp` 的仿真精度 tick。

## 已知限制（M0 阶段）

- `STEP` / `STEPI` 是**语句级步入**；`STEPO` 按线程调用深度步过、`STEPU` 跳出当前函数/任务；`STACK` 返回当前线程的调用作用域栈。
- 单步仍以 `%file_line` 语句标记为单位：同一行多个语句会逐个停下；调用栈显示作用域名称。
- 断点命中后继续运行，同一源码位置的紧邻语句标记会被跳过，避免在同一行反复停住；循环体全部写在同一行时可能不会再次触发断点，后续用程序计数器信息改进。
- 暂停在语句标记和事件调度点检查；单个很长的 `#delay` 期间不能立即暂停，要等该延时结束。
- 自动 VCD 转储由 IDE 生成的探针顶层模块实现（`src/icarus-vcd.ts`，编译时追加 `-s <top> -s __ivstudio_vcd_probe`），不修改用户 TB、也不改动 `vvp`；M1 已处理 TB 自身已调用 `$dumpvars` 的情况（有 `$dumpfile` 时复用其文件）。
- 运行中 VCD 只在缓冲写满、暂停（flush）或仿真结束时可见；没有做每时间步强制刷新。
- 仅验证了 Linux x86_64 构建；Windows（MSYS2/MinGW）构建脚本和 Winsock 分支已预留但尚未在 CI 验证。
