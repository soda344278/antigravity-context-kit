---
name: context-handoff
description: 当 Context Handoff 钩子报告当前会话达到交接阈值时，整理可执行的 Markdown 摘要，并在原项目中创建续接会话。
---

# 上下文交接

1. 根据钩子提供的模式行动。自动模式下，在当前操作安全结束时立即交接。确认模式下，先在正常回复中询问用户，并等待明确同意。用户拒绝时继续当前会话。
2. 使用下面的 Markdown 结构准备摘要。保留接手者继续完成任务所需的信息，明确区分已验证的事实、推断与待确认事项。省略凭据、令牌、口令及无关内容。

   - `## 目标与完成条件` 写清用户要的结果和交付物。
   - `## 约束与已确认决定` 记录工作范围、环境、关键选择和原因。
   - `## 已完成的工作与验证` 记录已改文件、关键命令和实际验证结果。
   - `## 当前状态与阻碍` 说明正在进行的工作、工作区状态及还缺什么。
   - `## 下一步` 按顺序写出具体可执行的步骤。

3. 调用 `handoff_create_continuation`，使用钩子提供的 `conversationId` 和摘要 `summary`。确认模式下仅在用户同意后传 `confirmed: true`。
4. 如果返回 `needsCliFallback: true`，在原会话的 agent shell 运行返回的 `command`。如果仅返回 `cliArgs`，把它们作为独立参数传给 `node`。
5. 如果当前会话没有暴露该工具（例如刚安装插件还未重启），在原会话的 agent shell 中从插件根目录运行 `node scripts/relay-cli.mjs --summary-file "<path>"`，也可用 `--stdin` 或 `--summary-file -` 从标准输入读取 UTF-8 Markdown。确认模式下仅在用户同意后追加 `--confirmed`。
6. 若本地端口连接被拒或终端沙箱拦截（`EACCES`、`EPERM`、`ECONNREFUSED`、HTTP 403、`not allowed for HTTP`），请求用户允许在沙箱外重跑一次，并提醒用户重启 Antigravity 以加载 MCP 工具。
7. 若状态停在 `creating`，重试会通过 `ListConversations` 查找已有续接，匹配后直接复用，有效列表无匹配时会重新创建。无法核实时先检查项目，只有确认没有续接后才可清理错误中指定的元数据 `.json`，保留 `.md` 并重新提交相同摘要。
8. 创建成功后，向用户报告续接会话 ID 和摘要路径，由新会话根据注入的摘要继续任务。
