---
name: workspace
description: workspace_* 工具操作手册。第一次读改文件或跑命令前读；遇到 WORKSPACE_* 报错、被 workspace.job 事件唤醒、或命令结果不符合预期时回查。含最小调用示例和报错处理表。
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
- 续读：`workspace_read {"path":"src/app.js","offset":65536}`（示例假定上一页的 `nextOffset` 为 65536。请传实际返回值，`complete: true` 表示已读完）
- 看目录：`workspace_read {"path":"src"}`
- 改一处或多处（都用 edits）：
  `workspace_edit {"path":"src/app.js","version":"<read 返回的 version>","edits":[{"oldString":"const port = 3000;","newString":"const port = 8080;"}]}`
- 新建：`workspace_write {"path":"notes/todo.md","text":"..."}`（自动创建父目录；文件已存在时会失败）
- 整文件覆盖：`workspace_write {"path":"config.json","text":"...","version":"<version>"}`
- 带管道的命令：`workspace_run {"script":"npm test 2>&1 | tail -n 80"}`
- 参数里有引号、空格、中文：`workspace_run {"command":"git","args":["commit","-m","修复: \"登录\" 问题"]}`
- 长任务：`workspace_run {"script":"npm run build","waitMs":0,"timeoutMs":1800000}`
- 看后台任务：`workspace_job {"action":"read","id":"<id>"}`；取消：`{"action":"cancel","id":"<id>"}`

## 可选的编码子代理
仅当当前工具表包含 `workspace_subagent` 时使用。关闭时由主对话处理编码任务。
1. 用 `{"action":"detect"}` 查看已安装且获准的适配器。
2. 例如 `{"action":"spawn","agent":"codex","prompt":"修复解析错误并添加测试","isolateWorktree":true}`。Git 仓库默认从 HEAD 隔离，显式要求隔离时必须有仓库和提交。
3. 保存返回的 `subagentId`，结束本轮，等 `workspace.subagent` 唤醒。不要轮询。需要取消时用 `{"action":"cancel","id":"<subagentId>"}`。
4. 唤醒后用 `{"action":"read","id":"<subagentId>"}` 核对状态、退出码、分支、文件变更与输出尾部。在交接的工作目录验收并保存成果。
5. 仅在成果已保存后调用 `{"action":"cleanup","id":"<subagentId>"}`。若提示 `WORKTREE_DIRTY`，先检查未提交、未跟踪和忽略文件。不要强制清理。

## 报错 → 下一步
| 看到 | 做 |
|---|---|
| `WORKSPACE_REVISION_CONFLICT` | 文件变了。不带 offset 重新 read，基于新内容重做修改 |
| `WORKSPACE_EDIT_NOT_FOUND` | 重新 read，逐字复制原文；检查缩进、Tab、全角/半角标点 |
| `WORKSPACE_EDIT_AMBIGUOUS` | oldString 多带上下 1–2 行 |
| `WORKSPACE_EDIT_OVERLAP` | 两条 edit 改到了同一段，合并成一条 |
| `WORKSPACE_EXISTS` | 文件已存在：先 read 拿 version，再 edit，或带 version 用 write |
| `WORKSPACE_BINARY_FILE` / `WORKSPACE_INVALID_UTF8` | 不是 UTF-8 文本。用 workspace_run 处理（如 `iconv -f gbk -t utf-8`、`Get-Content -Encoding`） |
| `WORKSPACE_COMMAND_NOT_FOUND` | 命令没装或不在 PATH 里。Windows 上 npm/npx/yarn/pnpm 改用 `script` |
| `WORKSPACE_CWD_NOT_FOUND` | cwd 写错了，先 read 上级目录确认 |
| `WORKSPACE_PATH_OUTSIDE` / `WORKSPACE_PROTECTED_PATH` | `workspace-write` 模式下越界或命中受保护目录，核对路径与配置 |
| `WORKSPACE_PERMISSION_DENIED` | 当前未启用对应的读/写/执行权限，检查 World 权限配置 |
| job `state: timed-out` | 加大 `timeoutMs`，并用 `waitMs: 0` 重跑 |
| job `state: interrupted` / `unknown-after-restart` | World 重启过。先查产物和日志确认是否已经生效，再决定要不要重跑 |
| 输出里有 `[… N bytes omitted …]` | 输出只保留了开头和结尾。需要完整日志就重定向到文件，再用 read 分页看 |

## 平台差异
- Linux：`script` 用 bash。Windows：`script` 用 PowerShell（优先 pwsh 7）。不要写 `cmd1 && cmd2`（PowerShell 5 不支持），改用 `cmd1; if ($?) { cmd2 }`；JSON 路径写 `C:\\dir\\file` 或 `C:/dir/file`。
- 文件是 CRLF 时，oldString 按 LF 写也能匹配。
- stdin 已关闭：交互式命令会失败或卡到超时，要加 `-y` / `--yes` / `--non-interactive`。
- 不确定位置的文件一律用绝对路径。

## 收尾
- 「已启动」不等于完成：job 最终 `state` 是 `completed` 且 `code` 为 0 才算成功。
- 改关键配置、服务、自身脚本之前先复制备份（如 `cp a.conf a.conf.bak-20261204`），出错立即恢复。
- 普通长命令使用 `waitMs: 0` 后台运行，主对话不要阻塞等待。
