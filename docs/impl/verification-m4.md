# M4 独立客户端与并发验证

测试使用仓库内的服务、临时数据目录和本地测试页面。请在装有 Node.js 22 或更新版本、Chrome 或 Edge 的 Windows 环境执行。现代 HTTP 需要安装项目声明的可选 SDK。使用 `npm ci --ignore-scripts` 安装锁定依赖。

## 离线检查

| 命令 | 检查范围 |
| --- | --- |
| `npm run test:safe` | 包含 Skill 与 Wiki 调用示例、仅使用工具的客户端、管理页双语交互、跨进程工作流、宿主夹具、stdio 和旧版 HTTP 并发及实机入口检查 |
| `node test/m4/host/shared-session.mjs` | 宿主在一条 stdio 连接上分配工作区，校验 4 路和 8 路表单任务的结果归属及单个工作进程退出后的清理 |
| `node test/m4/fanout.mjs --modern-http` | 现代 HTTP 的临时工作区、保留登录、取消、容量和回收 |
| `node test/live/native-ocr.mjs` | 用生成的文字位图比对 Windows PowerShell 5.1 和 PowerShell 7 的已安装简体中文 OCR 引擎，无需桌面截图 |
| `npm run test:m3:strict` | 继承 M2，验证原生组件、传输、性能与打包。未授权的实机项会跳过 |

共享连接示例使用固定任务，无需模型。真实模型宿主测试位于 `test/m4/host/codex.mjs`，另需明确授权和隔离的研究目录。客户端是否支持并行调度、加载 Skill 和传递工作区仍取决于实际宿主。

## 本地打包与恢复

在仓库根目录运行以下 PowerShell 命令。测试将本次生成的包安装到临时目录，替换和回滚操作使用本地夹具。

```powershell
npm run check:pack
$archive = npm pack --silent --ignore-scripts --pack-destination $env:TEMP
$file = Join-Path $env:TEMP $archive
npm run test:smoke -- $file
node test/m4/package-update.mjs $file
```

## 实机证据

自动化的 `M3-LIVE-BIDI` 需要当前版 Firefox，并通过 `WCU_TEST_LEGACY_FIREFOX` 指定独立的 128 以前且支持 WebDriver BiDi 的测试版本。当前版无法自动发现时可设置 `WCU_BROWSER_EXE`。该项使用临时配置和本地页面。

`test/live/native-overlay.mjs` 检查预览与保存。带 `--live` 的 `test/live/native-overlay-input.mjs` 会在独享会话中模拟键鼠输入，检查拖动、点击穿透、快捷键恢复与取消。两者都要求显式开启实机测试，并需将结果附在对应的人工验收记录中。

遵循 [M2 / M3 实机清单](verification-m2m3.md)的授权和清理要求。`M3-LIVE-BIDI` 在独享测试环境执行自动化场景，其余八项各自需要一份人工观测清单。以本机管理页和更新检查为例，先执行以下命令生成空白清单。

```powershell
node test/live/evidence.mjs M3-LIVE-OPS manifest.json
```

使用待验收的提交生成清单并在同一提交验证。填写操作者、环境、UTC 时间和逐项实测值，确认独享会话和清理结果。每项引用同目录内的一个脱敏附件，在 `artifacts` 中记录附件名和 SHA-256。可用 `Get-FileHash -Algorithm SHA256` 计算摘要。每个附件应为非空普通文件，最大 64 MiB。验证器检查提交、数值、文件及摘要，操作员负责核实实际观测。

在已授权且设置 `WCU_RUN_LIVE_DESKTOP=1` 的独享测试会话中运行 `node test/m3-gates.mjs --strict --gate=M3-LIVE-OPS --evidence=manifest.json`。M2 项改用 `test/m2-gates.mjs` 及对应 ID。离线运行 `node test/m4/live-wiring.mjs` 只能确认入口和证据校验可用，不能作为实机通过记录。
