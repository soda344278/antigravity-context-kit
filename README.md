# Antigravity Context Kit

一个 Antigravity 插件，集成用量与速度监控（Usage & Speed Monitor）和上下文交接（Context Handoff）。面板展示生成速度、首 Token 延迟、上下文窗口、配额和历史用量。上下文用量默认达到 **75%** 时提醒，达到 **85%** 时创建续接会话。

插件仅面向 Antigravity，运行无需 GPT、OpenAI 账号或 Codex CLI。配额来自 Antigravity 自身的 Language Server，包括它提供的内置模型池。

## 一键安装

需要 Antigravity 和已加入 `PATH` 的 **Node.js 18 或更高版本**。运行 `node --version` 确认版本。插件没有外部 npm 依赖。若要从 Usage Monitor 的 SQLite 账本读取实际窗口上限，请使用提供内置 `node:sqlite` 的 Node.js，例如 Node.js 24。

下载并解压本仓库，或使用已检出的源码，进入含 `plugin.json` 的目录，运行对应脚本。

**Windows（PowerShell）**

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

**macOS / Linux（Bash）**

```bash
bash ./install.sh
```

脚本会输出安装路径，默认是 `~/.gemini/config/plugins/antigravity-context-kit`。确认其中有 `plugin.json`、`hooks.json` 和 `mcp_config.json`，然后重启 Antigravity，在 Customizations 中启用 **Antigravity Context Kit**。升级时可从新版源码再次运行同一安装脚本。安装脚本只复制插件运行所需文件及随附文档，已有运行数据继续保留。

## 使用

- **用量与速度监控**。启用插件后，在 Antigravity 顶栏的 Usage Monitor 组件中查看用量和速度，并打开监控面板。轻量 MCP 服务 `antigravity-context-kit-host` 托管该组件。
- **自动交接**。达到阈值时，助手会在当前操作安全结束后整理任务摘要，在同一项目中创建新会话，并报告会话 ID 和摘要路径。原会话会保留。
- **查看状态和调整设置**。可对助手说“查看当前上下文用量和交接状态”或“将上下文交接切换为确认模式”。交接服务 `antigravity-context-kit-handoff` 提供 `handoff_status`、`handoff_configure` 和 `handoff_create_continuation`。支持 `auto`、`confirm` 和 `off` 三种模式，默认最多连续交接三次。
- **CLI 续接**。如果 MCP 创建操作返回 `needsCliFallback: true`，在原会话的 agent shell 中执行返回的命令，创建成功后会得到新会话 ID。
- **当前会话没有 MCP 工具时**，交接请求触发后，在原会话的 agent shell 中从插件根目录运行 `node scripts/relay-cli.mjs --summary-file "summary.md"`，或用 `--stdin` 输入 UTF-8 Markdown。可用 `--title`、`--conversation-id` 和 `--data-dir` 指定标题、源会话和数据目录。确认模式下仅在用户同意后加 `--confirmed`。
- 若遇到本地端口拒绝或沙箱拦截（如 `EACCES`、`EPERM`、`ECONNREFUSED` 或 HTTP 403），请求用户允许在沙箱外重跑一次，并重启 Antigravity 加载 MCP 工具。若状态为 `creating`，重试会先查询已有续接。查询失败时请先人工核对项目，避免重复创建。

交接阈值使用交接配置、Usage Monitor 设置或账本中的窗口上限计算。账本可将 `gemini-4-neon-high` 等会话模型名与 `MODEL_PLACEHOLDER_M532` 等内部模型键对应，识别实际的 512k 窗口。SQLite 不可用时，仍可通过 `handoff_configure` 的 `modelLimitOverrides` 指定各模型的窗口上限，或使用 `defaultContextLimit`（默认 256,000 tokens）。

## 本地验证

```text
node --test test/*.test.mjs
```

成功时命令退出码为 `0`。验证 SQLite 窗口映射用例需要内置 `node:sqlite`。

## 许可与致谢

本项目按 **GNU General Public License v3.0 only（GPL-3.0-only）** 授权。完整许可条款见 [LICENSE](LICENSE)。

用量与速度监控代码及价格目录源自 **yuhuan-dev** 的 Usage Monitor。感谢上游作者及贡献者。 [yuhuan-dev/usage-monitor](https://github.com/yuhuan-dev/usage-monitor)

## 修改记录

- **v2.0.0**。修复面板误报上游 Usage Monitor 插件更新的问题，保留模型价格和占位符映射的云端同步，并提高上下文交接的可靠性。

- **2026-12-21**。新增独立 CLI 续接，创建超时延长至 30 秒，保留脱敏后的错误码和 HTTP 详情。明确拒绝时恢复待创建状态，结果未知时重试会先查询会话列表。

- **2026-12-02**。合并 Usage Monitor 与 Context Handoff，注册两个 MCP 服务，修复 512k 窗口和内部模型枚举的账本对齐，支持按插件名查找数据目录及 Node.js 18+，停用上游插件程序覆盖更新并保留价格目录同步，新增 Windows、macOS 和 Linux 安装脚本。删除本地 Codex CLI 会话读取模块、遥测字段和配额卡片。
