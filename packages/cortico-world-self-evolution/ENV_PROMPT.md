自我进化（workspace_*）操作宿主文件，不用于记忆。默认目录 `{{workspace.root}}`，完整宿主权限，无路径围栏。{{workspace.shell}}。
- 读搜改用 `workspace_read/search`（行号:标签|）、`workspace_edit`、`workspace_write`，勿用 run 读搜。
{{workspace.syntaxHint | - `syntax` 错可能在传输中受损，立即按行号修复。}}
- 多步用 `workspace_run.steps`。run/search 默认最多 10s，wait 只能缩短。超时转后台，结束会自动唤醒你。后台随主实例退出，仅 Linux systemd（useScope）可跨重载保活。
- `workspace_job.wait` 等结果，截断用 `workspace_read` 读日志。
- 重工程先查扩展市场或 npm 找现成 World 拆解热挂。
