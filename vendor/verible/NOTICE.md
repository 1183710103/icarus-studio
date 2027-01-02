# Verible (bundled tooling notice)

Icarus Studio optionally runs and offline distribution packages bundle two
official statically linked Verible release binaries:

- `verible-verilog-format` — Verilog code formatter
- `verible-verilog-lint` — Verilog style linter

Pinned upstream release: `v0.0-4318-g18044dc8` (commit `18044dc8`)
Project: <https://github.com/chipsalliance/verible>
License: Apache License 2.0 (full text in `LICENSE` next to this file and in
the packaged `resources/toolchain/verible/LICENSE`)

Pinned release assets and SHA-256 checksums:

| Platform | Asset | SHA-256 |
| --- | --- | --- |
| Linux x86_64 | `verible-v0.0-4318-g18044dc8-linux-static-x86_64.tar.gz` | `b8a949679a10ee2f469c2966e251ff9e39c738938897691e92cbdedc89f7e88d` |
| Windows x64 | `verible-v0.0-4318-g18044dc8-win64.zip` | `6fcb359b9bfde0c2c0a4ccc5e13a4eb0529cc7aecba70face15f87c16a10e812` |

Asset URLs:

- <https://github.com/chipsalliance/verible/releases/download/v0.0-4318-g18044dc8/verible-v0.0-4318-g18044dc8-linux-static-x86_64.tar.gz>
- <https://github.com/chipsalliance/verible/releases/download/v0.0-4318-g18044dc8/verible-v0.0-4318-g18044dc8-win64.zip>

Corresponding source archive: <https://github.com/chipsalliance/verible/archive/refs/tags/v0.0-4318-g18044dc8.tar.gz>.
No modifications are made to the Verible binaries. Only the two binaries
listed above and this notice/license are included in offline packages.
