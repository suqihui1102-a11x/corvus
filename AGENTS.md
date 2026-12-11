# Corvus — Agent Guide

## 项目定位
- **产品**：开源 Orca 插件 `corvus`（`trusted-worker` + 原生 HTML Frame 侧栏 `panel/` + Worker 内嵌本地 HTTP MCP），聚焦 **Orca 内部闭环**。
- **架构与功能参考**：[README.md](README.md) 与 [assets/corvus-architecture.svg](assets/corvus-architecture.svg)。

## 不可妥协的工程红线
1. **零向量 RAG**：不上向量库、不做固定 Chunk 切片；L0 使用 Orca 内置 Node 24 `node:sqlite` + contentless FTS5（`ascii tokenchars '_-./:#@$'` + 混合 n-gram：CJK 2-gram + ASCII 3-gram + 短词前缀 + 内存精确子串复核），不引入外部 npm 依赖或 `better-sqlite3`。
2. **保留前缀禁忌**：插件 `id`（`corvus`）与 MCP server 名（`corvus-memory`）均不得以 `orca-` / `orca` 开头。
3. **Worker 单写者 + 内嵌 HTTP MCP**：所有 SQLite 与 `~/.corvus/events.jsonl` 写操作仅由 `trusted-worker` 执行；本地 HTTP MCP 必须校验 `Host` / `Origin` 防 DNS rebinding。
4. **服务端防回声室**：`memory_commit` 绝不信任 Agent 自报 `authority`，服务端强制钳为 `agent_reported`，经 L0 原文 `QuoteVerify` 才最高升至 `verified_result`；`user_decided` 只能由人在 Panel/CLI 确认产生。
5. **采集去重与解耦**：Codex 丢弃重复的 `event_msg:item_completed`，剥离 `role=user` 里的 `AGENTS.md` / `<environment_context>` / `<SYSTEM_MESSAGE>` 注入块，定位用 `session_id + ordinal`；Antigravity 允许 `project_slug = null` 并按 `conversation_id + step_index` 去重；本地 Markdown 笔记采集仅在显式配置 `notesDir`（插件设置或 `CORVUS_NOTES_DIR`）时启用，严禁硬编码个人目录路径。

## 验证命令
```sh
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```
