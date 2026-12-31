# DSH Local CLI

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）普通会话里选择 **Codex CLI** 或 **Antigravity CLI（Agy）**。插件启动电脑上已有的命令行工具，把流式回复送回 DSH，并在下一轮继续对应的 CLI 线程。

[下载 v1.0.3](https://github.com/Liunian520/dsh-local-cli/releases/tag/v1.0.3) · [安装与排错](docs/guide.md) · [实现与测试](docs/testing.md) · [MIT 许可证](LICENSE)

> **先了解数据会去哪里。** 本机运行的是 CLI。CLI 仍可能读取工作区、使用云端模型并产生费用。只读权限限制写入，不能保证文件内容留在本机。首次使用请选空白测试目录和只读权限。

## 使用效果

| 在 DSH 中操作 | 插件如何响应 |
| --- | --- |
| 新建普通工作区会话 | 直接用原生侧栏、输入框、历史记录和停止按钮 |
| 打开模型选择器 | 已检测到的平台显示带 `CLI` 标记的模型，可选择模型支持的推理档位 |
| 发一条消息 | 把当前步骤的用户文本交给所选 CLI，边收到边显示正文、公开的思考摘要和工具活动 |
| 在同一会话继续追问 | 根据平台、会话、真实工作目录和权限决定是否恢复线程 |
| 从只读切到工作区可写 | 在同一个 CLI 线程里继续，按新权限启动下一轮 |
| 中途切换权限或按停止 | 请求终止本轮 CLI 进程树，已写入的文件不会自动回滚 |

当前接收**文本输入**。文件引用按 DSH 提供的文本路径处理。插件不直接上传图片，不处理子代理会话，也不会在两个平台间复制对话。

## 快速安装

已在 Windows 与 DSH Desktop `0.3.0-rc.2` 组合上验证。需要 **Node.js 22 或更高版本**、npm、已初始化桌面配置的 DSH，以及至少一个已安装并能独立使用的 CLI。插件没有额外 npm 运行依赖。

1. 启动过一次 DSH 桌面端后将其完全退出。确认要用的 CLI 在终端中能独立工作，登录通过各自的客户端完成。
2. 从 [Releases](https://github.com/Liunian520/dsh-local-cli/releases/latest) 下载 `dsh-local-cli-1.0.3.tgz`，在下载目录打开 PowerShell。也可以直接解压同一版本的 Source code (zip)，进入含 `package.json` 的目录，跳过前两行。
3. 运行以下命令。诊断会检查两个 CLI，若只安装了一个，另一个会报告缺失。可继续安装已就绪的平台。

```powershell
tar -xzf .\dsh-local-cli-1.0.3.tgz
cd package
npm run doctor
npm run install:dsh
```

4. 重新启动 DSH，选择一个可信的本机项目目录，新建普通会话。打开模型选择器，选择 **Codex CLI** 或 **Antigravity CLI (Agy)** 的默认模型。Agy 首次加载会先显示默认项，再异步更新模型列表。

安装脚本会备份桌面端的 `cordis.patch.yml`，再加入一个带标记的插件条目。**首次安装请使用 v1.0.3 或更高版本**，支持 DSH 新建的空列表配置。若旧版本提示「桌面配置使用空数组格式」，请直接换新版重新安装，无需手动编辑配置。配置位置、自定义路径和恢复方法见[使用指南](docs/guide.md)。

## 用两轮对话检查续聊

新建一个空白工作区。下面的示例使用虚构代号，测试自己时可以换一个。

**第一轮 · 只读**

> 请记住代号“青色纸船”。只回复“已记住”，不要创建文件。

**第二轮 · 工作区可写**

> 把上一轮的代号写入当前目录的 check.txt。只写代号，不要修改其他文件。

打开 `check.txt` 检查内容。第二轮没有重复代号，文件内容可帮助判断续聊与写入是否都成功。若要检验只读约束、分段输出和实际线程 ID，参见[完整验证方法](docs/testing.md)。

## 两个平台的区别

| 能力 | Codex CLI | Agy |
| --- | --- | --- |
| 供应商 ID | `cli-codex` | `cli-agy` |
| 模型来源 | 本机 Codex 模型缓存 | `agy models`，可能联网 |
| 正文输出 | 默认 `app-server --stdio`，转发正文增量 | `stream-json`，转发 `step_update` |
| 恢复会话 | `thread/resume`，兼容模式使用 `exec resume` | `--conversation` |
| 只读 | `read-only` | `plan` 和 `--sandbox`，设置工具拒绝列表 |
| 工作区可写 | `workspace-write` | `accept-edits` 和 `--sandbox`，限制工作区外访问 |
| 完全访问且无需审批 | `danger-full-access` | `accept-edits`，保留 CLI 自身检查 |

每轮启动时重新读取权限。**降权或进出完全访问模式会开启新的 CLI 线程**。切换平台后，当前平台只能继续它自己的历史。DSH 的逐条审批弹窗不会接管外部 CLI。详细限制请阅读[权限与数据流](docs/guide.md#权限与数据流)。

## 更新和卸载

用新版本的目录重新执行 `npm run install:dsh` 并重启 DSH。要停用脚本安装的插件，在解压目录运行以下命令，然后重启 DSH。

```powershell
npm run uninstall:dsh
```

卸载只移除脚本管理的注册块。备份、历史记录、版本目录以及独立安装的 CLI 都会保留。

## 项目与反馈

- [使用指南](docs/guide.md)介绍安装位置、模型与推理档位、权限、隐私和常见故障。
- [开发与验证](docs/testing.md)介绍适配器、进程通信、测试分层及双轮实测结果。
- [提交问题](https://github.com/Liunian520/dsh-local-cli/issues/new/choose)前请阅读[贡献指南](CONTRIBUTING.md)，使用虚构示例，移除账号、路径、密钥和会话内容。

本项目为独立社区插件，按 [MIT](LICENSE) 开源。DSH、各 CLI、模型及相关服务由各自提供方维护，本仓库不分发这些程序或任何登录信息。
