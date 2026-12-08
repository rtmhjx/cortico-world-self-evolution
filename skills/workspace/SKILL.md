---
name: workspace
description: workspace_* 工具操作手册。第一次读改文件或跑命令前读；遇到 WORKSPACE_* 报错、被 workspace.job / workspace.subagent 事件唤醒、或命令结果不符合预期时回查。含最小示例与报错速查表。
---

# workspace 工具手册

## 五条铁律
1. 改文件前先 `workspace_read` 拿 `version`。局部改用 `workspace_edit`，整文件重写用 `workspace_write` 并带上 `version`。不要用 echo / sed / 重定向改代码。
2. `oldString` 必须从 read 结果里**逐字复制**（缩进、Tab、标点都要一致），并带足上下文，保证在文件中只出现一次。
3. 预计超过 1 分钟的命令传 `waitMs: 0`。拿到 job id 就**结束本轮**，等 `workspace.job` 事件唤醒，不要轮询。
4. 每次 `workspace_run` 都是新进程：`cd`、环境变量、shell 变量不会带到下一次。目录用 `cwd` 参数指定，或在同一个 script 里先 cd。
5. 说「完成」之前必须有证据：回读改动、`code` 为 0，或测试输出。

## 最小示例
- 读文件：`workspace_read {"path":"src/app.js"}` → 返回 `text`、`version`、`nextOffset`、`complete`
- 续读：`workspace_read {"path":"src/app.js","offset":65536}`（请传上一页实际的 `nextOffset`；只要 `complete: false`，即使首页因 BOM 返回空 `text` 也按 `nextOffset` 续读）
- 看目录：`workspace_read {"path":"src"}`
- 改一处或多处（都用 edits）：`workspace_edit {"path":"src/app.js","version":"<version>","edits":[{"oldString":"const port = 3000;","newString":"const port = 8080;"}]}`
- 新建：`workspace_write {"path":"notes/todo.md","text":"..."}`（自动建父目录；文件已存在时会失败）
- 整文件覆盖：`workspace_write {"path":"config.json","text":"...","version":"<version>"}`
- 带管道的命令：`workspace_run {"script":"npm test 2>&1 | tail -n 80"}`
- 参数含引号、空格、中文：`workspace_run {"command":"git","args":["commit","-m","修复: \"登录\" 问题"]}`
- 长任务：`workspace_run {"script":"npm run build","waitMs":0,"timeoutMs":1800000}`
- 后台守护进程：先把输出重定向再放后台，如 `workspace_run {"script":"nohup ./server > server.log 2>&1 &","waitMs":0}`；否则继承的管道会让作业一直挂到超时。
- 看后台任务：`workspace_job {"action":"read","id":"<id>"}`；取消：`{"action":"cancel","id":"<id>"}`

## 可选的编码子代理与沙箱支线
仅当当前工具表包含 `workspace_subagent` 时使用；关闭时由主对话处理编码任务。
1. 先执行 `workspace_subagent {"action":"detect"}` 查看已安装且获准的适配器；若使用 `sandbox: true` 跑零凭据隔离沙箱支线（如只跑 `tests`），可省略 `agent`。
2. 派发：`workspace_subagent {"action":"spawn","agent":"codex","prompt":"修复解析错误并添加测试"}`（Git worktree），或加 `"sandbox":true,"sandboxNetwork":"none","tests":"node ..."` 启动隔离沙箱支线（返回 `laneId` / `tier` / `isolation`）。
3. 保存 `subagentId` / `laneId`，结束本轮等 `workspace.subagent` 唤醒，不要轮询；取消可用 `workspace_subagent` 或 `workspace_job {"action":"cancel","laneId":"<laneId>"}`。
4. 唤醒后用 `workspace_subagent {"action":"read","id":"<subagentId>"}` 或 `workspace_job {"action":"status","laneId":"<laneId>"}` 核对 `state`、`code`、`bundleHash` 与输出尾部。沙箱支线**绝不自动合入宿主**，须由人类执行 `cortico-wse lane apply <laneId> --approve-hash <bundleHash> --target <dir>`。
5. 常规 worktree 先提交或迁出改动再 `cleanup`；沙箱支线确认无需保留后用 `workspace_subagent {"action":"cleanup","id":"<id>"}` 或 `workspace_job {"action":"discard","laneId":"<laneId>"}` 清理。
- 常见报错：`SUBAGENT_UNAVAILABLE/NOT_ALLOWED` 先 `detect` 再换 `agent`；`WORKSPACE_SANDBOX_UNAVAILABLE` 检查宿主机 Podman/Docker/bwrap 或弱隔离配置；`WORKTREE_BUSY` / `WORKSPACE_LANE_BUSY` 等终态。

## 报错 → 下一步
| 看到 | 做 |
|---|---|
| `WORKSPACE_REVISION_CONFLICT` | 文件变了。不带 offset 重新 read，基于新内容重做修改 |
| `WORKSPACE_EDIT_NOT_FOUND` | 重新 read，逐字复制原文；检查缩进、Tab、全角/半角标点 |
| `WORKSPACE_EDIT_AMBIGUOUS` | oldString 多带上下 1–2 行 |
| `WORKSPACE_EDIT_OVERLAP` | 两条 edit 改到了同一段，合并成一条 |
| `WORKSPACE_EXISTS` | 文件已存在：先 read 拿 version，再 edit，或带 version 用 write |
| `WORKSPACE_BINARY_FILE` / `WORKSPACE_INVALID_UTF8` | 不是 UTF-8 文本。用 `workspace_run` 处理（如 `iconv`、`Get-Content -Encoding`） |
| `WORKSPACE_COMMAND_NOT_FOUND` | 命令没装或不在 PATH 里。Windows 上 npm/npx/yarn/pnpm 改用 `script` |
| `WORKSPACE_CWD_NOT_FOUND` | cwd 不存在或不是目录，先 read 上级目录确认 |
| `WORKSPACE_PATH_OUTSIDE` / `WORKSPACE_PROTECTED_PATH` | `workspace-write` 模式下越界或命中受保护目录，核对路径与配置 |
| `WORKSPACE_DEPLOYMENT_PATH` | 命中部署/Memory 护栏（默认不可读写）。改用工作区内的文件；确需访问时由用户开启 `allowDeploymentAccess` 并重启 |
| `WORKSPACE_UNBOUND_UNSAFE_ROOT` | `unbound` 模式拒绝以未隔离 `config.json` 或扩展目录为可写 `root` 启动，收敛 `root` 后重启 |
| `WORKSPACE_FILE_TOO_LARGE` | `workspace_edit` 只处理不超过 8 MiB 的文件；分页 `workspace_read` 查看，或用 `workspace_run` 批量改写 |
| `WORKSPACE_JOB_LIMIT` | 并发后台作业已达上限（8）；等一个作业结束或 `cancel` 后再启动 |
| `WORKSPACE_PERMISSION_DENIED` | 当前未启用对应的读/写/执行权限，检查 World 权限配置 |
| `WORKSPACE_SUBAGENT_GIT_REQUIRED` / `GIT_HEAD_REQUIRED` / `CWD_NOT_IN_HEAD` | 隔离 worktree 需已提交的 Git 仓库与 `HEAD` 内目录；可先提交或改传 `"isolateWorktree":false` |
| `WORKSPACE_SUBAGENT_WORKTREE_DIRTY` | worktree 含未提交、未跟踪或忽略文件；先提交、迁出或清理后再 `cleanup` |
| `WORKSPACE_SUBAGENT_LIMIT` | 已达子代理并发上限；等在途任务结束或 `cancel` 后再派发 |
| `WORKSPACE_SANDBOX_UNAVAILABLE` / `RUN_RESTRICTED` | 无可用 Tier A/B 沙箱引擎或 Tier C 禁止 shell/非 Node 命令；由用户排查 `cortico-wse sandbox probe` 或启用配置 |
| `WORKSPACE_LANE_HASH_MISMATCH` / `UNSAFE_PATCH` | 补丁 bundle 哈希不匹配（防 TOCTOU）或触碰 `.git`/越界/symlink/可执行位，禁止合入 |
| job `state: timed-out` | 加大 `timeoutMs`，并用 `waitMs: 0` 重跑 |
| job `state: interrupted` / `unknown-after-restart` | World 重启过。先查产物和日志确认是否生效，再决定要不要重跑 |
| 输出里有 `[… N bytes omitted …]` | 输出只保留了开头和结尾。需要完整日志就重定向到文件，再用 read 分页看 |

## 平台差异
- Linux：`script` 用 bash。Windows：`script` 用 PowerShell（优先 pwsh 7），勿写 `cmd1 && cmd2`，改用 `cmd1; if ($?) { cmd2 }`；JSON 路径写 `C:\\dir\\file` 或 `C:/dir/file`。
- 文件是 CRLF 时，oldString 按 LF 写也能匹配。
- stdin 已关闭：交互式命令会失败或卡到超时，要加 `-y` / `--yes` / `--non-interactive`。
- 不确定位置的文件一律用绝对路径。

## 收尾
- 「已启动」不等于完成：job 最终 `state` 是 `completed` 且 `code` 为 0 才算成功。
- 改关键配置、服务、自身脚本之前先复制备份（如 `cp a.conf a.conf.bak-20261204`），出错立即恢复。
