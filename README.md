# 自我进化 · Self Evolution (`cortico-world-self-evolution`)

> **收起多余的零碎扩展，把注意力还给模型。**
>
> **一句话定位**：让普通桌宠长出手脚、走向 **Super Agent** 的自我进化底座 World —— 面向 **Cortico / Coopanion**（兼容 World API 6 宿主，支持 Linux 与 Windows），提供宿主全权限文件/命令执行、版本校验原子批改、SQLite 锁持久化异步后台作业与完工自动唤醒，并内置专为中等与小参数模型打磨的按需实战 `SKILL.md`。

`cortico-world-self-evolution@1.0.0` 正式接棒早期的 `0.1.0-preview.3` 探索分支，将工程内核全面升级为自包含、零外部桥接服务、跨 Linux / Windows 原生运行的 Super Agent 进化底座。

---

## 为什么是「自我进化底座」，而不只是文件/Shell 插件？

| 维度 | 常见轻量文件 / Shell 插件 | `cortico-world-self-evolution` v1.0.0 |
| --- | --- | --- |
| **定位边界** | 单点读写几行文件、跑一条短命令，容易被弹窗审批或目录沙箱卡死 | 默认 `danger-full-access` 放开宿主账户读写/执行/网络（也可选 `workspace-write` 沙箱收敛），让 Bot 像真实工程师一样接管环境 |
| **任务模型** | 同步阻塞等待超时，长任务要么直接中断，要么靠模型写循环空轮询烧光上下文 | `workspace_run` 超时或 `waitMs: 0` 自动转持久化后台作业（SQLite 锁 + 落盘回执），完工由 `workspace.job` 唤醒原会话，重启不重跑 |
| **并发协同** | 主对话线程亲力亲为，干重活时聊天完全卡死 | 主对话专注陪聊、拆解与验收，重活通过 `workspace_run` 异步拉起本机专业编码/CLI 子代理并发执行 |
| **编辑安全** | 靠 `sed`/shell 重定向拼接极易转义炸裂或并发覆盖写脏 | `workspace_read` 返回文件 `version`，`workspace_edit` 支持单次多处原子批改，版本冲突或匹配重叠直接整批拒写 |
| **中小模型适配** | 只丢出一堆工具 Schema，小模型高频踩引号、空轮询、盲猜覆写坑 | 随包内置极简硬规则 [`skills/workspace/SKILL.md`](skills/workspace/SKILL.md)，零常驻 token 占用，按需读取即可稳健干重活 |

---

## 六大真实实战场景

以下场景均源自真实生产环境连续跑通后的脱敏复盘，完整展示了普通桌面伴侣在挂载本底座后如何进化为全自动 Super Agent：

### 1. 唤起专业子代理后台并发干重活
主对话只负责陪伴沟通、拆解需求与最终验收，把耗时长的代码重构、构建打包或批量文档生成通过 `workspace_run(waitMs: 0)` 异步派给本机已安装的专业编码代理或 CLI 工作流并发跑。主会话立刻归还给用户继续日常对话，子代理完工后由 `workspace.job` 事件自动唤醒主路验收产出。

### 2. 底层接管电脑与跨端干活
通过脚本直连本地浏览器自动化、系统计划任务（cron / systemd / 任务计划程序）以及局域网移动设备调试桥（ADB 等）：
- 自动登录并核对电子税务报表申报流程与回执；
- 串联多平台短视频自动发布、定时检查与评论区维护；
- 远程配置备用机上的行情监测软件、自启守护与屏幕保活策略。

### 3. 自我排障与热更新迭代
当服务异常或运行受阻时，Bot 可自主翻阅系统日志与进程状态定位根因：
- 修复本机驱动权限或后台守护服务异常；
- 先备份关键配置与旧版本，为自身扩展或脚本打补丁并完成灰度热切、验证回读；
- 遇到上游模型网关限流或异常时，自动检测状态并按配置切换到备用端点，保障长流程不断档。

### 4. 无人值守批量资产生产线
将本地脚本、无头浏览器实测、TTS 配音混音、真公式电子表格生成以及合规脱敏门禁串成流水线：
- 无人值守批量产出并自动打开无头浏览器逐页点击验证离线交互小工具；
- 批量合成带配音与字幕的短视频成片与配套交付工具/表格；
- 在交付前自动执行宿主机路径、隐私密钥与内部代号扫描门禁，不通过绝不放行。

### 5. 实时情报聚合与多模型盲测
借助后台脚本聚合免费实时行情与财经电报流，按预设时间点唤醒任务流：
- 并发调度多个不同模型在隔离上下文中独立输出研判结论（盲测去偏）；
- 自动将预测结果、时间戳与后续实盘表现写入本地账本，形成可追溯复盘闭环。

### 6. 面向中小模型的防呆实战底座
普通中小参数模型接入本机权限后最怕“乱改写脏、引号炸裂、死循环轮询、重启重复执行”。本扩展随包附带按需读取的 [`skills/workspace/SKILL.md`](skills/workspace/SKILL.md)：
- **零常驻前缀开销**：不强行占用每轮系统提示词，`workspace_read` 描述中已指引路径，模型需要干重活时按需读取；
- **内置硬防线**：强制先读拿 `version` 再原子批改、复杂参数用数组或落盘脚本避开引号、异步作业拿到 `id` 即结束等待、异常重启看到 `unknown-after-restart` 先核对产物再决定是否重跑。

---

## 权限边界声明（请务必阅读）

- **默认完全放开（`danger-full-access`）**：本扩展启用后默认运行在 `danger-full-access` 模式，Bot 可以直接读取、创建、修改**宿主操作系统账户有权访问的任意路径文件**，启动本机进程（包括浏览器、CLI 子代理、本地工具链）并使用该账户的网络，**无 World 层审批弹窗**。
- **适用前提**：面向希望让 Bot 像真实开发者与个人助理一样独立完成编码、排障、构建与跨端自动化的受信任个人环境。操作系统账户、容器、防火墙与设备本身的权限隔离仍然有效。
- **可选收敛（`workspace-write`）**：如果你希望将文件与执行严格限制在指定工作目录内，可在部署配置中显式切换为 `"mode": "workspace-write"` 并配置 `root` 与 `permissions`（可选 `"read"`、`"write"`、`"execute"`、`"network"`）。

---

## 安装与配置指南

### 环境要求
- **宿主版本**：Cortico World API 6（兼容 **Coopanion** 与标准 **Cortico** 宿主）
- **Node.js**：`>= 24`
- **支持平台**：`linux`、`win32`

### 安装方式
1. **扩展市场安装**：在 Cortico / Coopanion WebUI 的「扩展 → 扩展市场」中搜索 `cortico-world-self-evolution`（或中文名「自我进化」/ 英文名 `Self Evolution`），点击安装并启用。
2. **命令行安装**（在宿主 `extensions/` 目录下执行）：

```sh
pnpm add cortico-world-self-evolution
```

> **pnpm 11 提示**：在自行管理的 pnpm 11 工作区中，若遇到 `ERR_PNPM_IGNORED_BUILDS` 提示并列出 `koffi`，可在 `pnpm-workspace.yaml` 中设置 `allowBuilds.koffi: false` 后重新运行 `pnpm install`（使用预构建二进制）。Cortico 自带扩展安装器会自动处理。

### `config.json` 部署配置示例

本 World 的导出 ID 为 `workspace`（保持与既有工作区配置 100% 平滑兼容），在部署 `config.json` 中启用 `worlds.workspace` 即可：

```json
{
  "worlds": {
    "workspace": {
      "enabled": true
    }
  }
}
```

可选配置项：
- `mode`：默认 `"danger-full-access"`；如需收敛到单一目录沙箱，设为 `"workspace-write"`。
- `root`：默认起始目录（宿主机绝对路径；留空时默认使用 Bot 部署目录）。
- `jobsDir`：后台作业持久化目录（宿主机绝对路径；留空时默认使用 `<dataDir>/workspace-jobs`）。
- `maxWaitMs`：单次同步等待上限（毫秒，`0` ~ `3600000`，默认 `600000`）。
- `search`：设为 `true` 时额外暴露 `workspace_search` 字面量分页检索工具（默认 `false`）。
- `permissions`：在 `"workspace-write"` 模式下生效，默认 `["read", "write", "execute", "network"]`。
- `download`：`{ "enabled": false, "allowedOrigins": [], "allowedAddresses": [] }`，开启后额外暴露受白名单约束的 `workspace_download` 工具。

---

## 工具与事件一览

| 工具 / 事件 | 说明 |
| --- | --- |
| `workspace_read` | 按 UTF-8 分段读取文件并返回 `version`；大文件续读传 `nextOffset` + `version` |
| `workspace_create` | 创建新的 UTF-8 文件（最大 1 MiB）；目标文件已存在时拒绝覆盖 |
| `workspace_edit` | 按 `version` 执行单处替换或 `edits` 多处原子批改；版本冲突或区间重叠自动整批拒写 |
| `workspace_run` | 执行宿主脚本（Linux Bash / Windows PowerShell 7 / Windows PowerShell）或 `command` + `args` 数组；超时或 `waitMs: 0` 自动转持久化后台作业并返回 `id` |
| `workspace_job` | 对后台作业执行 `list` / `read`（支持 `sinceOutputBytes` 增量查看新增输出字节）/ `cancel` |
| `workspace_search` | （可选，开启 `search: true`）在目录内按字面量分页检索 UTF-8 文件 |
| `workspace_download` | （可选，开启 `download.enabled: true`）按源站与 IP 白名单安全下载文件到工作区 |
| `workspace.job` 事件 | 后台作业结束后以 `flush` 触发主动唤醒原会话，投递失败指数退避重试；进程崩溃重启后未确认任务标为 `unknown-after-restart` 防重复副作用 |

---

## 远端客户端说明

当你通过手机端（iOS / Android）或其他远端聊天入口与 Bot 对话时，所有文件读写、脚本执行与子代理调度均在**运行本 World 的宿主电脑**上执行；跨目录操作关键文件时建议优先使用明确的路径约定并留存备份。

---

## 开源许可

本项目遵循 **GNU Affero General Public License v3.0 or later（AGPL-3.0-or-later）** 开源，详见 [LICENSE](LICENSE)。
