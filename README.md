# ![插件图标](icon.svg) DSH Local CLI

在 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）普通会话里选择 **Codex CLI** 或 **Antigravity CLI（Agy）**。插件启动电脑上已有的命令行工具，把流式回复送回 DSH，并在下一轮继续对应的 CLI 线程。

[下载原生插件包 v1.1.0](https://github.com/Liunian520/dsh-local-cli/releases/download/v1.1.0/dsh-local-cli-1.1.0.tgz) · [发布与校验](https://github.com/Liunian520/dsh-local-cli/releases/tag/v1.1.0) · [安装与排错](docs/guide.md) · [实现与测试](docs/testing.md) · [MIT 许可证](LICENSE)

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

## 在 DSH 中安装

**v1.1.0 通过 DSH 原生插件管理器安装。** Windows 上已验证 DSH Desktop `0.3.0-rc.2`。先在本机安装并登录至少一个 CLI。插件包使用 DSH 自带的运行环境，安装时无需手工执行 npm 命令。

> 以前运行过 `npm run install:dsh` 的用户，请先[移除旧版脚本注册项](docs/guide.md#从旧版迁移)。如果已经能在「已安装」里找到旧版，则直接在 DSH 中卸载旧版后再安装。

1. [下载 dsh-local-cli-1.1.0.tgz](https://github.com/Liunian520/dsh-local-cli/releases/download/v1.1.0/dsh-local-cli-1.1.0.tgz)，保存在固定目录，**无需解压**。核对[发布页](https://github.com/Liunian520/dsh-local-cli/releases/tag/v1.1.0)的 SHA-256。
2. 在 DSH 打开 **插件 → 添加插件 → 安装第三方插件**。
3. 在 **包名或地址** 粘贴压缩包的完整路径，例如 `C:\Tools\DSH\dsh-local-cli-1.1.0.tgz`。粘贴时去掉路径两端的引号。
4. 点击 **安装**，核对来源，勾选 **立即启用** 并确认。若 DSH 提示重启，按提示操作。
5. 打开 **插件 → 已安装**，查找 **DSH Local CLI · 本机命令行**，包名为 `dsh-local-cli`。在普通工作区会话里打开模型选择器，选择带有 `CLI` 标记的模型。

插件列表中的一张卡片同时管理两个平台。只检测到一个 CLI 时，模型列表只显示该平台。Agy 首次加载会先显示默认项，再异步更新目录。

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

## 启停、更新和卸载

在 **插件 → 已安装** 中找到 **DSH Local CLI · 本机命令行**。先让正在运行的对话结束，再操作卡片上的开关或卸载按钮。

| 操作 | 插件列表 | 模型选择器 |
| --- | --- | --- |
| 停用 | 保留卡片，开关关闭 | 移除本插件提供的模型 |
| 启用 | 开关打开 | 恢复可用的 CLI 平台 |
| 卸载并确认 | 删除卡片 | 移除本插件提供的模型 |

更新本地压缩包版本时，在 DSH 卸载旧版后再安装新版。独立安装的 CLI 和它们的登录信息由各自的客户端管理。详见[版本管理与卸载](docs/guide.md#版本管理与卸载)。

## 项目与反馈

- [使用指南](docs/guide.md)介绍安装位置、模型与推理档位、权限、隐私和常见故障。
- [开发与验证](docs/testing.md)介绍适配器、进程通信、测试分层及双轮实测结果。
- [提交问题](https://github.com/Liunian520/dsh-local-cli/issues/new/choose)前请阅读[贡献指南](CONTRIBUTING.md)，使用虚构示例，移除账号、路径、密钥和会话内容。

本项目为独立社区插件，按 [MIT](LICENSE) 开源。DSH、各 CLI、模型及相关服务由各自提供方维护，本仓库不分发这些程序或任何登录信息。
