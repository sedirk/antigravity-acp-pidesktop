# antigravity-acp 项目开发与打包规范

## `.piplug` 打包硬性规则（防复发）

PI-Desktop 插件安装器**仅支持纯 ZIP STORE（无压缩）格式的 `.piplug`**。任何 DEFLATE（`method=8`）压缩条目都会在安装时直接失败并报错：

```text
PLUGIN_INVALID: only store-compressed piplug supported
```

### 强制要求

1. **格式规格**：
   - Local File Header 与 Central Directory 的所有条目必须满足：`compression method = 0`（STORE）、`compressedSize === uncompressedSize`、`version = 20`、无 Data Descriptor（`flags & 0x0008 === 0`，ASCII 路径 `flags = 0`）、POSIX `/` 路径分隔符、不含目录条目、CRC-32 与内容一致。
2. **明确禁止的打包方式**：
   - **严禁**使用 PowerShell `Compress-Archive`（默认写入 DEFLATE `method=8`）。
   - **严禁**使用 Windows .NET Framework `System.IO.Compression.ZipArchive`（即使传入 `CompressionLevel::NoCompression`，实测仍会在头中写入 `method=8`）。
   - **严禁**直接上传未经二进制头校验的 `.piplug`。
3. **标准打包与校验方式**：
   - 优先使用 PI-Desktop 内置 `PluginPack` 工具，或使用仓库内置的纯 Node.js ZIP STORE 打包器 `scripts/pack-piplug.js`（打包后自动执行模拟 `host-core` 的 Local Header 顺序扫描 + Central Directory + CRC-32 断言）：
     ```powershell
     # 本机无全局 node 时，使用 ELECTRON_RUN_AS_NODE=1 搭配 PI-Desktop.exe
     $env:ELECTRON_RUN_AS_NODE = "1"
     & "C:\Program Files\PI-Desktop\PI-Desktop.exe" .\scripts\pack-piplug.js --source <stagingDir> --out <out.piplug>
     ```
   - 无论使用 `PluginPack` 还是 `scripts/pack-piplug.js` 产出 `.piplug`，**上传 GitHub Release 前必须执行验包**：
     ```powershell
     $env:ELECTRON_RUN_AS_NODE = "1"
     & "C:\Program Files\PI-Desktop\PI-Desktop.exe" .\scripts\pack-piplug.js --verify <path.piplug>
     ```

## 发布前检查清单（antigravity-acp）

- **严禁**将 `config.json`、`dist/`、`.git/`、`node_modules/`、`.attachments/` 或任何本地日志/凭证打包或提交。
- 发布前必须全部通过：
  1. 全量测试 `test/run-tests.js`
  2. `PluginCheck`
  3. `scripts/pack-piplug.js --verify`（验证 `.piplug` 全部条目为纯 ZIP STORE `method=0` 且通过顺序头与 CRC-32 校验）
