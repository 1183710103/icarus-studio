# M0 技术验证记录

日期：2027-01-01。环境：Linux x86_64（Ubuntu，gcc 15.3），Node 22.14。

## 完成内容

1. **仓库骨架**
   - Electron + TypeScript + esbuild + Monaco + elkjs，`package.json` / `tsconfig.json` / `scripts/` 就绪。
   - 从参考项目 `SaraFanzee/Verilog-IDE`（MIT）移植 `src/`、`scripts/`、`test/`，保留 MIT 许可证文件；
     `npm test`（参考项目回归测试）、`npm run typecheck`、`npm run build` 均通过。
2. **Icarus Verilog 补丁（v13_0，`vendor/iverilog/`）**
   - `vendor/iverilog/iverilog-13_0.tar.gz` 为上游源码；`patches/0001-vvp-ide-debug-server.patch`
     为唯一补丁；`build.sh` 从压缩包干净构建并安装到 `vendor/iverilog/out`。
   - 已在干净目录上验证：解压 → 应用补丁 → configure → make → install 全部成功。
   - 补丁内容：`vvp` 新增 `-d <port>`，内置调试服务器（只监听 127.0.0.1）；
     `of_FILE_LINE` 行钩子；调度循环轮询暂停；`$stop` 接管；设计编译完成后启动服务器。
3. **调试协议客户端（`src/ivdbg-client.ts`）**
   - 连接重试、READY 握手、单行/分块响应解析、异步 STOP/EXIT 事件、等待下一个 STOP。
   - API：`files/tree/get/set/release/time/setBreakpoint/removeBreakpoint/clearBreakpoints/
     listBreakpoints/go/cont/step/pause/nextStop/quit`。
4. **自动 VCD 探针（`src/icarus-vcd.ts`）**
   - 生成独立探针模块 `__ivstudio_vcd_probe`（`$dumpfile` + `$dumpvars(depth, top)`），
     编译时追加 `-s <top> -s __ivstudio_vcd_probe`，无需修改用户 TB。
   - 安装版 `vvp` 下验证可自动生成 VCD，包含完整层次与 `$var` 声明。
5. **端到端测试（`test/ivdbg-suite.ts`，`npm run test:ivdbg`）——7 项全部通过**
   - 作用域/信号/端口元数据枚举（reg/net/integer、位宽、符号、方向）。
   - 源码行断点停在语句执行前，报告文件索引、行号、时间；继续运行。
   - deposit 修改 reg 并同步到连接网络；force/release 作用于 wire 后恢复原驱动值；
     错误名称与位宽不匹配返回错误。
   - STEP 到达下一个语句标记；CONT 后正常收到 EXIT 与仿真结束时间。
   - 运行中异步 PAUSE：停在合法位置，可读值、deposit、QUIT 退出运行中的仿真。
   - `$stop` 转为 STOP(stop) 事件，继续后到达 EXIT。
   - 自动 VCD 探针：不改 TB 即生成包含层次与信号的 VCD。
   - 测试期间使用 `npm run ivdbg:build` 产出的 `vendor/iverilog/out/bin/{iverilog,vvp}`，
     经 `IVSTUDIO_IVL_PREFIX` 可覆盖路径。

## 验证中得到的行为/约束

- Icarus 只有在 `iverilog -pfileline=1` 时才生成 `%file_line` 语句标记；标记以**语句**为单位，
  一行多个语句会有多个同位置标记（例如延迟语句和其后的赋值）。
- 断点命中后继续时，会跳过同一（文件, 行）紧邻的标记；因此同一行内的多语句不会重复触发断点，
  但整段循环写在同一行时也可能不再触发（后续可用程序计数器/基本块信息改进）。
- `STEP` 当前是**语句级**单步（下一个标记），可能停在同一行的另一个语句，也可能先停在时钟进程；
  `step over/into/out` 尚未实现。
- PAUSE 在语句标记和事件调度循环（每个时间槽）检查；单个长 `#delay` 执行期间无法中途暂停，
  要等延时结束后的下一个语句/时间槽。
- `RELEASE` 对 reg 保留当前值（IEEE 语义），对 wire 恢复驱动值；`deposit` 在 force 生效期间不改变可见值。
- 在 `%file_line` 钩子/主循环中直接调用 VPI 会触发 `vpi_mode_flag` 断言，调试命令执行期间临时设为
  `VPI_MODE_RWSYNC` 解决。
- 未被设计使用的 integer 变量会被 Icarus 优化掉，不会出现在信号树中。
- 补丁的 Winsock 分支与 `-lws2_32` 已写入，但 Windows/MSYS2 构建尚未实测。

## 尚未完成（属于 M1+）

- 波形流式读取、实时信号值推送（watch/波形订阅）尚未实现；当前交互调试只按需 `GET`。
  自动 VCD 探针已有生成与验证函数，待 M1 接入项目编译流程（包括检测 TB 是否已自行 `$dumpvars`）。
- 条件断点、命中次数、logpoint、watchpoint、时钟边沿步进、`step over/into/out`、调用栈待做。
- 数组/存储器（vpiMemory）、task/function 局部变量、实数的完整枚举与读写未覆盖（实数读取已有协议分支）。
- 参考项目骨架仍保留双语切换与 SystemVerilog 支持，M1 清理为中文单语 / Verilog-2005。
- 离线打包（随附 Yosys、slang、补丁版 Icarus）尚未开始。
