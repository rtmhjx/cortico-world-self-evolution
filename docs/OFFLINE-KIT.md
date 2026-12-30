# 组装 Coo 与 Cortico 的离线扩展

源码版宿主使用 Cortico World API 6。只需工作区和算子时，按[组合包指南](../scripts/workspace-profile/README.md)构建即可。整套离线包额外包含副流、手机、电脑和可选命令行工具。安装器默认只装一个合并的工作区 World。

工作区 4.1.0 的 npm 包已经内置可选的 `world_operator`。如果只需工作区和算子，可以安装这一个包并显式启用 `worlds.workspace.operator.enabled`。下面的离线组合仍默认开启算子。

## 从三个工作树构建

使用 Node.js 24 或更新版、npm 和 Python 3.10 或更新版。运行前在自己的构建环境准备以下源码。

- 当前仓库提供工作区、按需算子、副流和命令行工具。三份工作树中参建的包须为 4.1.0。
- `--mobile` 指向手机 World 的包目录，包含 `package.json`、`src` 与扩展声明。
- `--desktop` 指向桌面发行版仓库根目录。它提供 `packages/cortico-world-fast-cua`、`vendor/cortico`、Coo Bot 和已按锁文件安装的工作区依赖（含 `tsx`）。构建器只把电脑 World 放入离线包。
- `--out` 建议指向新的工作目录。它与源码分开，`checks` 和 `artifacts` 应位于同一文件系统，便于原子替换。

在本仓库根目录执行，路径按本机实际位置替换。

```sh
node scripts/public-build.mjs --mobile ../mobile-world --desktop ../desktop --out ../world-build
cd ../world-build/artifacts/public-kit
node install.mjs --verify
node install.mjs --target ../../../coo-extensions
```

如需基线对照，可加 `--baseline ../previous-worlds`，指向包含分立工作区、算子和副流的旧版仓库。`--worlds` 可指定当前原料目录，默认是本仓库。`--combined` 可指定另行组装的工作区组合包目录。

## 核对输出

构建器在临时目录中校验归档文件、合并配置、冲突、安装、重装、破损输入与宿主挂载。Coo 和 Cormini 运行在隔离部署中，手机和电脑采用模拟输入。没有真实设备、真实推理或生产发送的验收结论。

- `checks/public-run.json` 是本机报告，可含耗时与额外诊断。
- `artifacts/public-kit` 是可搬运目录。分发前保存独立的校验和并核实来源。随包 `SHA256SUMS` 用于核对文件一致性。
- 只替换校验仍完整的旧套件，已安装目录不会随构建更新。安装器拒绝已有目标和指向套件内部的目标路径。
- 发行目录内的 `README.md` 说明主流、副流、手机、电脑、独立算子、配置迁移及回退。已经带有同名 World 的宿主应先核对其内置清单。

当前构建不包含模型、客户端安装包、密钥或部署数据。工具使用宿主账户权限，视觉请求可能涉及截图和模型费用。启动真实设备前请核对驱动、授权、模型端点及步数预算。
