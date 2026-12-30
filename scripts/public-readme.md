# Coo / Cortico 离线 World 套件 · Step 4 · 4.1.0

工作区、算子、副流、手机、桌面、工作区与算子合包及可选工具链统一为 4.1.0。独立的只读顾问 `cortico-world-step4-advisory@4.1.0` 另行分发。它的 `step4_advise` 只分析传入的材料，无法授权执行、写入实验账本或上线变更。离线组合无需安装顾问。

面向已有的 API 6 扩展宿主。默认的 `--profile minimal` 只安装 **工作区与按需算子合包**。新部署从一个工作区开始，可以读写、编辑、搜索、执行命令、查看作业，并用 `world_operator` 按需装载其他 World。只有选中并在宿主启用的组件才会把工具交给模型。

本目录不含宿主、模型、桌宠、独立记忆与反思服务、个人数据、客户端安装包、密钥或预注册的远程服务。安装过程离线。启用联网、设备、视觉或用户注册的扩展后，数据流向由那些组件的配置决定。

## 1　先核对宿主

- 已验证的内核、Bot 版本和操作系统见 `verification.json`。需要 Node.js 24 或更新版本和 npm。安装器使用 Node 内置库、本地归档、空 npm 缓存、离线安装和关闭生命周期脚本的选项。无需全局安装这些 World。
- Cortico 可从 `CORTICO_EXTENSIONS_DIR` 指向的目录读取直接依赖。Coo 需要允许加载本地 API 6 World。当前验证覆盖 Cortico 的 Cormini 和 Coo Bot 的装配与主会话。桌面应用可能另有自带包和启动器设置。
- 先查看扩展列表。每个 World ID 和每个工具名只注册一次。如果宿主内置 `workspace`，先沿用内置工作区。缺少 `world_operator` 时可以单选 `operator`。也要核对 `peer-stream`、`<!--MOBILE-->` 和 `fast-cua`。本次对照分支中内置且会拒绝重复注册的 ID 见 `verification.json` 的 `forkReserved`。
- `root` 是宿主文件的默认目录。启用工作区的默认设置可以读、写、执行命令，访问范围取决于宿主进程权限。算子子进程也以宿主权限运行。只装入信任的本地代码。

## 2　校验和新装

把整个发行目录复制到目标机。先从可信交付方核对 `SHA256SUMS` 的 SHA-256。目录内的摘要可检查文件是否变化，不能独自证明来源。进入发行目录，保持里面的文件不变，在外面新建扩展目录。

```sh
node --version
npm --version
node install.mjs --verify
node install.mjs --target ../coo-extensions
```

父目录必须存在，目标目录必须尚未创建。路径中有空格时加引号。校验通过后才会创建目录，安装期间再次校验每个解包文件。安装器不写部署配置、不启停服务。`packages/` 保存离线重装需要的归档，保留在该扩展目录中。

以下命令是分别给不同部署的选择。每次指定自己的目录。

```sh
node install.mjs --target ../operator-extensions --profile operator
node install.mjs --target ../worker-extensions --profile workspace --with peer --toolkit
node install.mjs --target ../device-extensions --with mobile,desktop
node install.mjs --target ../legacy-extensions --profile split
```

| 选项 | 安装内容 |
| --- | --- |
| `--profile minimal` | 默认组合 |
| `--profile split` | 两个独立包，保留两段配置 |
| `--profile workspace` | 默认六个工作区工具，可启用内置算子 |
| `--profile operator` | 独立算子入口 |
| `--profile worker` | 仅副流回报桥 |
| `--profile mobile` 或 `--profile desktop` | 仅对应设备组件 |
| `--with peer,mobile,desktop` | 按需追加，逗号分隔，不要重复 |
| `--toolkit` | 另复制离线 Python 工具链，不增加模型工具或后台进程 |

使用 `--toolkit` 后可在安装目录下执行 `python3 toolkit/bin/evo --help`、`python3 toolkit/bin/kit ls --json`。建议使用 Python 3.11 或更新版本。用 `python3 toolkit/bin/evo stats --data-dir <本地副本目录> --json` 读取该目录内的 `runs/<流>/<运行>/toolcalls.jsonl`。工具链自带 `evo_trials.py` 和离线经验提取脚本。多流派单需要另行配置目标与授权。只在安装副本运行工具，保持发行目录不变。

在安装目录检查版本和离线工具，用自己的副本目录替换示例路径。磁盘检查只读，传入 `--root` 可将扫描限定在指定目录。

```sh
python3 toolkit/bin/evo --version
python3 toolkit/bin/kit disk-audit --root ./toolkit --json
python3 toolkit/bin/kit test
python3 -B -m unittest discover -s toolkit/tests
```

`evo ledger evaluate` 依据本地日志重算指标，只有显式加 `--record` 才会尝试记录测量结果。测量、人工裁决与部署彼此独立。实验窗口、跨流口径及命令参数见 `toolkit/README.md`。

验收样本分别记录工具失败和设备结果。即使工具失败，派发结果也可能仍然未知。通过算子转发的设备调用按顶层工具名、阶段和结果统计，嵌套正文不能证明设备成功。

## 3　接入宿主

1. 对全新部署，在启动该进程的环境中把 `CORTICO_EXTENSIONS_DIR` 设为新扩展目录的绝对路径。POSIX shell 可用 `export CORTICO_EXTENSIONS_DIR="$(cd ../coo-extensions && pwd)"`。PowerShell 可用 `$env:CORTICO_EXTENSIONS_DIR = (Resolve-Path ../coo-extensions).Path`。若桌面启动器自行管理扩展目录，按其本地扩展管理方式接入。原目录中的其他扩展不会自动迁移。
2. 已有扩展的实例可先在副本里准备完整扩展集。支持本机目录链接的管理界面可逐项选择新目录下 `node_modules/<包名>`，保留链接源并按宿主要求重启。避免把整个发行目录当作一个扩展。多实例共用扩展目录时一起核对。
3. 对照新扩展目录里的 `worlds.example.json`，只合并需要的 `worlds` 项。保留宿主原有模型、通道、其他 World 和个人设置。可在 WebUI 中按 ID 启用。最简配置示例如下。

```json
{
  "worlds": {
    "workspace": {
      "enabled": true,
      "operator": { "enabled": true, "registry": [] }
    }
  }
}
```

4. 启用后核对工作区和算子两段环境说明、七个工具，以及 `world_operator` 的 `{"action":"catalog"}` 返回结果。空注册表里可以有参考经验卡。经验卡不提供调用能力。为已审查的本地 World 配置 `registry` 或 `registryPath` 后，按需使用 `mount`、`call`、`unmount`，或用 `exec` 调用一次并释放本次引用。
5. 如果只需要工作区，可在合包设置 `operator.enabled` 为 `false`。只需要算子可使用独立版，或在合包中设置 `permissions` 为空数组并启用算子。

## 4　从独立版迁移与回退

`--profile workspace` 与 npm 工作区包都包含可选算子。将 `worlds.workspace.operator.enabled` 设为 `true` 并重启，才会加入 `world_operator`。`--profile minimal` 使用兼容的组合包，默认启用算子。`--profile split` 仍使用独立算子，保持内置算子关闭。只选一个 `workspace` 和一个算子入口。顾问按需注册示例见工作区包的 README。

在切换前备份扩展目录、完整配置、提示词覆盖、动态规则文件及对应部署数据。停止相关实例，在副本上演练。核对开启状态和存储路径。旧工作区设置仍在 `worlds.workspace`。把 `worlds.world-operator` 移入 `worlds.workspace.operator`。如果旧部署只有工作区且希望保持原能力，显式设置 `operator.enabled` 为 `false`。

随合包附带配置转换脚本。以下命令用于支持输入重定向的 shell。输入输出必须是不同的本地副本。文件可能包含敏感设置，应留在本机。

```sh
node merge-workspace-config.mjs < ../config.backup.json > ../config.candidate.json
```

新装合包默认带算子。转换旧配置时，只有工作区一节会显式保留关闭的算子入口，仍为六个工具。原来有两个旧节则合并，遇到冲突停止。可加 `--deployment <部署目录> --bot <Bot 包目录>` 检查覆盖，标准错误只列出命中组件及其来源层，不打印路径和正文。核对两节的新值后再使用。**部署目录和 Bot 包中 `worlds/workspace/ENV_PROMPT.md` 的覆盖会替换整份组合提示。** 备份并整合旧的工作区和算子覆盖，或在副本中移开覆盖文件以恢复包内默认提示。旧的 `worlds/world-operator/ENV_PROMPT.md` 不会自动拼接。合包和旧独立包不要同装。

回退时停用新组件并停机，恢复旧扩展目录或链接以及原配置、提示覆盖和规则文件。重启后复查原有工具、目录和状态。仅做过隔离安装时，确认没有宿主引用新目录即可移走它。不要把部署数据和新扩展目录一起清理。

## 5　可选组件及实际边界

- **副流**　`peer-stream` 放在接单实例，默认使用本机回环。配置各自的入站令牌与回调令牌以及可用的派单端。新派单的 `maxHops` 缺省或为 0 时不设总跳数。等待决定或异步结果时原任务暂停，收到答案用 `steer`，交付后退回用 `revise`。读取最新状态中的版本和回报序号，冲突后先复核。`accepted` 只代表受理，`done` 是副流自报，仍需主流验收。
- **手机**　`<!--MOBILE-->` 向模型提供 `coodock_use`。用 `{"action":"help","argsJson":"{}"}` 查看动作。启用前核对监听地址与认证，当前源包默认监听 `0.0.0.0:7801`。需要另备兼容客户端、配对和设备权限。离线版保留服务端和文本网页，未含 APK、IPA、截图、签名或打包模板。使用手机前先查看页面实际提供的下载或直连方式。`screen` 和 `camera` 读取共享帧，`capture` 申请新帧。`queued` 仅表示排队，按 `operation_id` 用 `device_result` 查结果。
- **隐藏消息**　跨重启保持隐藏依赖宿主。旧版 Core 在更早的消息还没处理时，重启可能把已隐藏的正文补投给模型。单独安装此扩展不会更换宿主。需要隔离内容时，先在临时部署中测试「暂停投递、来信、隐藏通道、再来信、重新显示、重启」的顺序，检查模型请求中只有第一条来信；未确认前可停用通道。旧档缺少终态标记的部分仍沿用原恢复规则。
- **电脑**　`fast-cua` 需要目标桌面。Linux X11 需要 `scrot`、`xdotool`、`xwininfo`、`ffmpeg`，剪贴板可选 `xclip`。本地文字识别另需 OCR 与语言数据。Windows 需要独立的 `win_http` 回环桥、Python、Pillow 和本机配置的认证。先核对 `cua_status`、当前驱动、窗口、可用工具、视觉端点和实际 `dryRunDefault`。默认配置下 `dryRunDefault=false`，实际输入会作用于目标桌面。新配置的 `maxSteps`、`qqStickerMaxSteps` 均为 0，由模型结束或宿主中止，连续视觉请求可能产生费用。设置正整数可限制步数。预演也可能将画面送往配置的视觉端点。`planned` 代表预演，`accepted` 代表已经派发，目标效果另行验收。桌宠坐标和权限不与这里共用。

## 6　清单和证据

| 选择 | 包名 | 版本 | World ID | 工具 |
| --- | --- | --- | --- | --- |
<!--PACKAGES-->

`manifest.json` 记录归档 SHA-256、版本、引擎、组合与工具。`inventory/` 提供逐包文件摘要。`verification.json` 的 `workspaceOptIn` 对照了工作区单包显式启用算子与兼容组合包的工具和环境段。该文件来自本次离线安装和 API 6 验收，记录测试所用 Core 的源码摘要，并包含宿主主会话、实际环境段字符数和工具参数表 UTF-8 字节数。实测环境段同时提供原始和根目录归一后的计数，归一时以 `/data/workspace` 替换临时工作区路径，字节数取名称、描述、参数的紧凑 JSON，不能直接换算成模型 token 或实测费用。

验证采用临时空部署、合成手机事件和模拟桌面驱动。未连接手机、桌面、模型、真实派单端或线上服务。Fast-CUA 的静态目录覆盖多种驱动，运行实例会填入配置默认值，按平台省去部分字段，详见 `instanceSchemaDifferences` 和 `warnings`。运行能力以实际宿主、注册情况、设备权限及回执为准。

`audit.json` 记录逐文件审计、规则数和已复核的跨产品标识命中。各包保留上游许可和第三方声明。仓库中的图标、内嵌指南插图和安装程序均未随包分发。离线快照标记为 `private` 以避免误发布。上游说明中的联网安装、旧版本和额外组件清单不适用于本套离线组合。
