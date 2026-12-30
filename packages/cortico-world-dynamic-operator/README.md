# 自我进化 · 经验包（cortico-world-dynamic-operator v4.1.0）

## Step 4 · 4.1.0

按已注册的 World 查目录和经验卡。复盘时保留子工具失败和未完成作业的状态。[独立 Step 4 建议](https://github.com/rtmhjx/cortico-world-step4-advisory)可按需安装，读取汇总结果，不修改工作区或执行发布。

**cortico-world-dynamic-operator 4.1.0** · [AGPL-3.0-only](./LICENSE) 允许合规商用。权属完整的新增部分可[另签商业许可](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)。0.1.1 及更早已按 [MIT](./LICENSES/MIT.txt) 发布的内容保留原许可。

整包 World 按需动态加载与空闲卸载桥。Cortico 顶层只需常驻一个 `world_operator` 工具；低频或重型外部 World 平时不占顶层工具表，模型需要时按需拉起独立子进程，用完主动卸载或按空闲时长自动回收。

## 安装

工作区 4.1.0 已内置可选算子。需要保留独立 `world-operator` 配置、或实例只需算子时安装本包，保持 `worlds.workspace.operator.enabled` 为 `false`。若改用内置算子，请迁移现有规则，停用独立入口并重启。

原生支持 Linux / macOS / Windows，要求 Node.js ≥ 24 与 Cortico World API 6。在实例的 `extensions/` 目录执行：

```bash
# Step 1 主实例工作区工具（可选搭配）
npm install --save-exact cortico-world-self-evolution@4.1.0

# Step 1 独立副事件流（可选搭配）
npm install --save-exact cortico-world-peer-stream@4.1.0

# Step 2 动态按需算子桥
npm install --save-exact cortico-world-dynamic-operator@4.1.0
```

## WebUI 可视化立规矩（4.1.0）

启用本扩展后，直接在 Cortico WebUI 打开「自我进化 · 经验包」页面即可配置三条核心规矩，保存后立即热生效，无需重启 Cortico：

1. **哪些 World 留在 System（受保护白名单）**：核心工作区、记忆与消息通道留在 `protectedIds` 中，算子桥不会接管或卸载它们。
2. **哪些 World 移入动态按需池**：自动扫描宿主 `extensions/` 下已安装的 World 扩展，展示工具数量与来源，一键切换为「留在 System / 动态按需池 / 未纳管」三态；也支持用文件选择器手动添加本地 `.mjs` / `.js` 模块入口。
3. **空闲多久自动卸载**：支持全局默认空闲时长（`defaultTtlMs`，默认 120 秒）以及**每个动态 World 独立的空闲时长（`ttlMs`）**。倒计时归零且无在途工具调用时，自动调用 `stop()` 并清理子进程树。

### 与 Cortico 主列表的配合步骤

为遵守纯 World 零侵入边界，本包不会私自改动宿主的 `deployment.json`。将某个已安装 World 移入「动态按需池」后，请到 Cortico 主扩展列表**关闭该 World 原本的常驻开关**，即可释放顶层 System 工具位，交由 `world_operator` 按需挂载。

「实时挂载」页签可随时查看当前活跃子进程、剩余空闲秒数、引用计数与累计调用数，并支持一键测试挂载、卸载或立即清理过期实例。

## 规则持久化与热重读

图形面板保存的规则默认原子写入实例 `dataDir/dynamic-operator-rules.json`（未提供 `dataDir` 时回退至 `registryPath` 同目录或纯内存运行）。每次执行 `world_operator`（`catalog` / `mount` / `exec` / `status`）或操作面板时，都会检测规则文件与外部 `registryPath` 的磁盘时间戳，自动差量同步新增、更新或停用的条目。

## 配置文件与代码接入

除图形界面外，也可在实例配置中直接声明内联 `registry` 或 `registryPath`，并可为单个条目设置独立 `ttlMs`：

```json
{
  "worlds": {
    "world-operator": {
      "enabled": true,
      "transport": "ipc",
      "defaultTtlMs": 120000,
      "registry": [
        {
          "id": "browser-and-network",
          "modulePath": "./worlds/browser-and-network/src/world.mjs",
          "toolNames": ["session_status"],
          "ttlMs": 300000
        }
      ]
    }
  }
}
```

`world_operator` 支持六种动作：

| 动作 | 示例参数 | 说明 |
|---|---|---|
| `catalog` | `{"action":"catalog"}` | 查看动态池目录、挂载状态、生效 `ttlMs` 与经验卡匹配 |
| `mount` | `{"action":"mount","id":"browser-and-network"}` | 启动子进程并返回环境提示、子工具签名与经验卡 |
| `call` | `{"action":"call","id":"browser-and-network","tool":"session_status","args":{}}` | 调用已挂载子工具并按规则续期空闲计时 |
| `exec` | `{"action":"exec","id":"browser-and-network","tool":"session_status"}` | 单次完成挂载、调用并在引用归零后自动卸载 |
| `unmount` | `{"action":"unmount","id":"browser-and-network"}` | 释放挂载引用，归零后停止并回收子进程 |
| `status` | `{"action":"status"}` | 查看活跃挂载列表、剩余时间与运行计数 |

## 源码版回执

- `catalog` 列出的 `catalog[]` 才是已注册 World，`bundledExperienceCards[]` 是指南目录。`{"action":"catalog","id":"workspace-edit"}` 可以读取有长度限制的 `guide.text`，即使没有注册相应 World 也可查阅。主提示只列紧凑的 World ID。
- `call` 和 `exec` 保留 `output`，另附 `phase`、`outcome`。子工具的 `failed: true` 或结构化 `ok: false` 会传播为 API 6 失败。`accepted`、`queued`、`running` 等状态仍待结果。普通字符串成功仅说明工具调用返回，业务效果需结合回读、事件或其他证据。
- `coodock_use`、`cua_*`、`pet_cua_*` 的完整结构化设备回执会区分预演、入队、受理和完成。手机动作需要设备工具自己的 `phase=completed` 与 `outcome=succeeded`。当前桌面接口能确认观察，缺少动作实效的终态协议，桌面动作交付保留未知。嵌套输出、日志或仅含 `ok: true` 的记录不会升级为设备动作已完成。已标记的 `kind=observation` 表示一次观察。

桌宠的 `pet_cua_*` 可返回首行 JSON 加本地化正文。桥只读取符合桌宠协议的首行，正文中的日志和嵌套回执不会改变状态。图像等附件通过 API 6 的 `blobs` 独立转交，文本回执不含附件字节。预演遇到最小化窗口时可同时返回 `planned/pending` 和 `failed: true`，表示预演本身遇阻。

- `exec` 只释放本次取得的引用，`autoUnmounted` 标明是否已卸载。`stopError` 表示清理出错。`world_operator` 会在实例重启后重新绑定当前管理器，原有调用句柄可继续使用。
- 工作区和算子都需要时，仓库 `scripts/pack-workspace.mjs` 提供单包构建。配置组为 `worlds.workspace.operator`，独立版仍使用 `worlds.world-operator`。

## 本地最小试用

```js
import { createWorld } from 'cortico-world-dynamic-operator'

const world = createWorld(null, {
  enabled: true,
  defaultTtlMs: 120_000,
  registry: [{
    id: 'workspace-edit',
    label: 'Edit demo',
    ttlMs: 60_000,
    create: () => ({
      id: 'workspace-edit',
      async start() {},
      async stop() {},
      tools: () => [{
        name: 'demo_read',
        description: 'Read example line',
        parameters: { type: 'object', properties: {} },
        handler: async () => 'Hello'
      }]
    })
  }]
})
await world.start()
try {
  const [op] = world.tools()
  console.log(JSON.parse(await op.handler({ action: 'catalog' })))
  console.log(JSON.parse(await op.handler({ action: 'exec', id: 'workspace-edit', tool: 'demo_read' })))
} finally {
  await world.stop()
}
```

## 经验卡与前缀缓存

包内自带 [6 张经验卡](./experience-cards/index.json)，单卡预算 ≤ 350 tok，挂载回执总预算默认 2,400 字符；顶层常驻环境提示 `ENV_PROMPT.md` 严格控制在 ≤ 260 tok。动态挂载与卸载期间顶层 `tools[]` 与 `system[0]` 保持不变，避免破坏大模型 KV Cache 前缀命中。

## 源码验证

WebUI 使用原生浏览器 ESM 和 CSS，无需安装构建依赖。只编辑 [webui/webui.js](./webui/webui.js) 和 [webui/webui.css](./webui/webui.css)。修改后在包目录运行 `npm run build:webui`，将两份源码逐字节复制到 `dist/`，并将源码与产物一起提交。

在包目录运行以下命令进行验收。`check:webui` 只读比对两份文件。打包前 `prepack` 会检查 WebUI 和 `describe.json`，文件缺失或内容不同会阻止打包。

```bash
npm run check:webui
npm run describe:check
npm test
npm pack --dry-run
```

[许可范围](./LICENSES/LicenseRef-rtmhjx-Commercial.txt)
