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

- **2026-12-02**。合并 Usage Monitor 与 Context Handoff，注册两个 MCP 服务，修复 512k 窗口和内部模型枚举的账本对齐，支持按插件名查找数据目录及 Node.js 18+，停用上游插件程序覆盖更新并保留价格目录同步，新增 Windows、macOS 和 Linux 安装脚本。删除本地 Codex CLI 会话读取模块、遥测字段和配额卡片。
