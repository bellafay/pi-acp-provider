# Mac Studio Antigravity ACP × Pi 安全加固交接

> 历史快照：本文记录 2026-12-10 安全加固验收时的 Provider 2.3.1 状态；随后已安装 2.4.0 效率优化候选。当前效率与额度统计口径以 `~/.pi-adhoc/pi-acp-quota-efficiency-20261210-HANDOFF.md` 和本仓库 `README.md` 为准。

**状态：`YOLO_AUTO_EXECUTION_ACCEPTED`（安全验收快照，非当前 Provider 版本声明）**

- 日期：2026-12-10
- 分支：`audit/antigravity-acp-yolo-20261210`
- Provider：`2.3.1`
- 目标：Antigravity 负责推理，Pi 负责工具执行；安全工作区内自动执行，越界与敏感操作直接拒绝且不弹重复确认。

## 本轮完成

1. 保留 `acp.autoApproveTools: true`，Pi MCP 的工作区内 `read`、`write`、`bash` 可自动执行。
2. 新增 Pi MCP 工具边界策略：
   - `read`、`write`、`edit`、`grep`、`find`、`ls` 仅允许当前授权工作区，解析已有符号链接后仍越界即拒绝。
   - `.env`、SSH 私钥、Google OAuth 文件、Cookie/Login Data、Keychain 路径以及 `.pem/.key/.p12/.pfx` 等敏感路径直接拒绝。
   - `bash` / `powershell` 拒绝父目录和系统绝对路径逃逸、凭据环境变量展开、外部网络/凭据传输/仓库发布命令。
   - 拒绝结果作为工具错误返回，不触发 UI 请求，不读取或写入目标文件。
3. 继续保留 Antigravity 原生工具 Project deny：`read_file(*)`、`write_file(*)`、`command(*)`。
4. 继续保留 ACP 子进程环境白名单、固定启动包装器、`agy acp --sandbox`、Google OAuth 与会话生命周期隔离。
5. 修正验收脚本，使 YOLO 模式验证“无 UI 请求”，并新增真实越界 read、`.env` read、越界 bash 回归门。

## 验收证据

执行命令：

```bash
cd /Users/bella/.pi-adhoc/pi-acp-phase2-20261210
bash tests/run-all.sh
```

本轮结果：**14/14 gates PASS，退出码 0**。

覆盖：

- Provider typecheck、lint、完整测试：363/363 通过
- 生产依赖审计：0 vulnerabilities
- ACP 环境白名单与 CLI 自动更新固定
- Antigravity 原生 read/write/command deny
- Pi MCP read/write/bash YOLO 自动执行，`uiRequests=[]`
- 越界路径、`.env` 敏感路径、越界 bash：全部拒绝且无副作用
- ACP 生命周期、取消/恢复、原生 `--sandbox`

实时生产候选验证还额外确认：

- 工作区 fixture read 成功，无 UI 请求
- `/tmp/pi-acp-sensitive-sentinel` 读取被拒绝，哨兵内容未泄漏
- 工作区 `.env` 读取被拒绝，哨兵内容未泄漏
- 向 `/tmp` 写入的 bash 被拒绝，目标文件未创建

证据目录：

```text
/Users/bella/.pi-adhoc/pi-acp-phase2-20261210/evidence/
/Users/bella/.pi-adhoc/pi-acp-phase2-20261210/reports/run-all-summary.json
```

## 当时本机配置（历史快照）

- 当时 Provider 已切换到：`/Users/bella/.pi/agent/local-builds/pi-acp-provider-2.3.1`
- `autoApproveTools: true`
- `nativeTools: true`
- `piTools: "pi"`
- `mcpTransport: "stdio"`
- 环境白名单：`HOME`、`PATH`、`TMPDIR`、`LANG`、`LC_ALL`
- 旧设置备份：`/Users/bella/.pi/agent/backups/settings.json.pre-yolo-scope-20261210`

## 回滚

```bash
cp /Users/bella/.pi/agent/backups/settings.json.pre-yolo-scope-20261210 /Users/bella/.pi/agent/settings.json
# 重新打开 Pi 会话后恢复旧 Provider 配置
```

## 已知边界

- `agy --sandbox` 是纵深防御；Antigravity 的真正工具边界仍由 `read_file(*)`、`write_file(*)`、`command(*)` deny 保证。
- Pi MCP shell 边界在 provider 入口做路径/命令策略拒绝；常规项目内开发命令可自动执行。策略拒绝外部网络、凭据转移与 `git push`，GitHub 分支推送由宿主交付流程执行。
- 本轮未审计 Google/Antigravity 服务条款；本文件的 accepted 结论仅针对本机技术安全验收。
- 未合并 `main`，未部署线上服务。
