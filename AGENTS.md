# Agent Instructions

## 项目定位

`pi-acp-provider` 是 Pi 的 ACP Provider 扩展，把 Pi 会话接到支持 Agent Client Protocol 的 CLI Agent（当前包含 Antigravity/Gemini 场景）。

## 开发与验证

- Node.js 要求：`>=22.19.0`；项目使用 TypeScript ESM。
- 安装依赖后运行：`npm run typecheck`、`npm run lint`、`npm test`。
- 发布前必须三项全部通过；不要用降低阈值或跳过测试掩盖失败。

## 目录与约定

- `src/`：Provider、ACP 客户端、模型发现、Pi MCP 桥接与运行时逻辑。
- `test/`：Node 内置测试；新增行为必须补回归覆盖。
- `scripts/`：只读诊断与统计脚本；不记录 prompt、回复、凭据或工具参数。
- `README.md`：使用与配置合同；`CHANGELOG.md`：版本历史；安全审计证据保留在交接文档。

## 当前状态

当前 2.4.0 优化分支已加入模型目录 TTL、发现进程释放、ACP usage ledger 与 `thoughtTokens` 统计；默认不重试、不重复发送 prompt。Pi 本机候选安装在 `~/.pi/agent/local-builds/pi-acp-provider-2.4.0`，但该路径不属于本仓库。

改动应保持 ACP Session 复用、取消传播、Pi 工具权限边界与 YOLO 配置不变；不要把本地 usage ledger 当成 Google 服务端额度账单。上游合并状态以远端 PR/merge 证据为准，当前分支推送到 `bellafay` fork 不等于已合并上游。
