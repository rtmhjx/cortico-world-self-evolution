---
name: workspace
description: 按需查阅 workspace_* 的调用示例、后台任务、WORKSPACE_* 排错和项目经验复用方法。
---

# workspace 工具手册

## 操作要点
1. 改文件前先 `workspace_read` 拿 `version`。局部改用 `workspace_edit`，整文件重写用 `workspace_write` 并带上 `version`。不要用 echo / sed / 重定向改代码。
2. `oldString` 必须从 read 结果里**逐字复制**（缩进、Tab、标点都要一致），并带足上下文，保证在文件中只出现一次。
3. 长任务用 `waitMs: 0`，按需设运行时限 `timeoutMs`。拿到作业 ID 后继续独立工作。回执中 `notifyOnCompletion` 为真时，由 `workspace.job` 唤醒后按 ID 取结果，无需反复轮询。
4. 每次 `workspace_run` 都是新进程，`cd`、环境变量、shell 变量不会带到下一次。目录用 `cwd` 参数指定，或在同一个 script 里先 cd。
5. 作业 `state` 为 `completed` 且 `code` 为 0 表示命令成功。根据任务目标回读产物、检查测试输出或观察实际行为。

## 最小示例
- 读文件 `workspace_read {"path":"src/app.js"}` → 返回 `text`、`version`、`nextOffset`、`complete`
- 续读 `workspace_read {"path":"src/app.js","offset":65536}`（`complete: true` 表示已读完）
- 看目录 `workspace_read {"path":"src"}`
- 改一处或多处（都用 edits）
  `workspace_edit {"path":"src/app.js","version":"<read 返回的 version>","edits":[{"oldString":"const port = 3000;","newString":"const port = 8080;"}]}`
- 新建 `workspace_write {"path":"notes/todo.md","text":"..."}`（自动创建父目录。文件已存在时会失败）
- 整文件覆盖 `workspace_write {"path":"config.json","text":"...","version":"<version>"}`
- 带管道的命令 `workspace_run {"script":"git ls-files | sort"}`
- 参数里有引号、空格、中文 `workspace_run {"command":"git","args":["commit","-m","修复: \"登录\" 问题"]}`
- 长任务 `workspace_run {"script":"npm run build","waitMs":0,"timeoutMs":1800000}`
- `offset`、`limit` 和 `nextOffset` 都按 UTF-8 字节计数。只看当前位置可省略版本，从字符边界跳读。分页读取可设字节上限 `limit`，续页传上次的 `nextOffset` 作 `offset`，沿用同一 `version`。
- 需要查看进度时，传同一作业上次的 `outputBytes` 作 `sinceOutputBytes`。`newOutputBytes` 是增量字节数。运行中无新增输出时尾部为空，有新增时返回最近的尾部快照。没有输出也可能在工作。通知关闭时按需回读。
- 看后台任务 `workspace_job {"action":"read","id":"<id>"}`。取消 `{"action":"cancel","id":"<id>"}`

## 报错 → 下一步
| 看到 | 做 |
|---|---|
| `WORKSPACE_REVISION_CONFLICT` | 文件变了。不带 offset 重新 read，基于新内容重做修改 |
| `WORKSPACE_EDIT_NOT_FOUND` | 重新 read，逐字复制原文。检查缩进、Tab、全角/半角标点 |
| `WORKSPACE_EDIT_AMBIGUOUS` | oldString 多带上下 1–2 行 |
| `WORKSPACE_EDIT_OVERLAP` | 两条 edit 改到了同一段，合并成一条 |
| `WORKSPACE_EXISTS` | 文件已存在，先 read 拿 version，再 edit，或带 version 用 write |
| `WORKSPACE_BINARY_FILE` / `WORKSPACE_INVALID_UTF8` | 不是 UTF-8 文本。用 workspace_run 处理（如 `iconv -f gbk -t utf-8`、`Get-Content -Encoding`） |
| `WORKSPACE_COMMAND_NOT_FOUND` | 命令没装或不在 PATH 里。Windows 上 npm/npx/yarn/pnpm 改用 `script` |
| `WORKSPACE_CWD_NOT_FOUND` | cwd 写错了，先 read 上级目录确认 |
| `WORKSPACE_PATH_OUTSIDE` / `WORKSPACE_PROTECTED_PATH` | `workspace-write` 模式下越界或命中受保护目录，核对路径与配置 |
| `WORKSPACE_PERMISSION_DENIED` | 当前未启用对应的读/写/执行权限，检查 World 权限配置 |
| job `state: timed-out` | 先查是否已有部分改动。可安全重跑时增大 `timeoutMs`，用 `waitMs: 0` |
| job `state: interrupted` / `unknown-after-restart` | World 重启过。先查产物和日志确认是否已经生效，再决定要不要重跑 |
| 输出里有 `[… N bytes omitted …]` | 输出只保留了开头和结尾。需要完整日志就重定向到文件，再用 read 分页看 |

## 平台差异
- Linux 上 `script` 优先用 bash，缺失时用 sh。Windows 上用 PowerShell（优先 pwsh 7）。不要写 `cmd1 && cmd2`（PowerShell 5 不支持），改用 `cmd1; if ($?) { cmd2 }`。JSON 路径写 `C:\\dir\\file` 或 `C:/dir/file`。
- 文件是 CRLF 时，oldString 按 LF 写也能匹配。
- stdin 已关闭，交互式命令会失败或卡到超时，优先用 `--non-interactive`，已确认操作范围时可用 `-y` / `--yes`。
- 不确定位置的文件一律用绝对路径。

## 尝试与复用

- 改关键配置、服务或自身脚本前，保存可恢复的旧版。尝试新方法时，可用同一输入对比新旧结果。退化就撤回本次改动，核验恢复效果。
- 预计还会用到时，在当前项目更新已有技能，或新建短实验记录。写明适用条件、步骤、结果和可回查的证据，区分猜测与实测，省去密钥和私人内容。
- 同一项目、条件相符就可直接复用。环境、版本或目标变化时重验受影响的步骤。遇到反例就修正记录、缩小适用范围或回退旧版。
