# 开发与验证

[项目首页](../README.md) · [使用与排错](guide.md) · [提交改动](../CONTRIBUTING.md)

## 一轮消息经过哪些模块

```mermaid
flowchart TD
    UI["DSH 普通工作区会话"] --> Host["DSH 原生 Agent Loop"]
    Host --> Adapter["LocalAdapter.stream"]
    Adapter --> Check["核对用户输入、工作区、权限和续聊条件"]
    Check --> Runner["启动本机 CLI 子进程"]
    Runner --> Codex["Codex stdio / exec"]
    Runner --> Agy["Agy stream-json"]
    Codex --> Stream["规范化事件与文本增量"]
    Agy --> Stream
    Stream --> Host
    Host --> History["DSH 原生消息及 replayState"]
```

| 文件 | 责任 |
| --- | --- |
| [index.mjs](../index.mjs) | 向 DSH 注册模型适配器，过滤当前步骤的消息，选择可恢复的 CLI 线程，响应停止与权限变化 |
| [lib/models.mjs](../lib/models.mjs) | 发现模型、推理档位、缓存与刷新通知 |
| [lib/commands.mjs](../lib/commands.mjs) | 查找程序、校验工作区、筛选环境变量、翻译权限并生成命令参数 |
| [lib/runner.mjs](../lib/runner.mjs) | 启动进程，分行读取 UTF-8 输出，同时消费错误流，处理取消与超时 |
| [lib/codex.mjs](../lib/codex.mjs) | 通过标准输入输出完成 JSON-RPC 初始化、开线程或恢复线程、校验沙箱并启动本轮 |
| [lib/stream.mjs](../lib/stream.mjs) | 转换文本和公开摘要、合并重复快照、显示工具标签、统计用量和校验完成事件 |
| [package.json](../package.json) 和 [cordis.patch.yml](../cordis.patch.yml) | 声明原生组合包、展示资源和唯一的加载入口 |
| [scripts/doctor.mjs](../scripts/doctor.mjs) | 检查本地程序、命令选项与模型发现 |

### 原生会话与续聊

插件使用 `ctx.llm.registerAdapter`，由 DSH 自身创建顶层会话、驱动轮次和持久化消息。插件只处理当前会话所有者的文本输入。运行中插话在下一步骤处理，排队消息由宿主调度。标题请求在本机生成，其他后台请求不会启动外部模型。

每次处理消息只启动一个对话进程。有效结果需要成功完成标志、非空正文和一致的 CLI 会话 ID。成功后，在回复的 `source.replayState.response` 里写入平台、DSH 会话 ID、真实工作目录、权限档和 CLI 线程 ID。这些字段属于用户的私有会话数据。

| 下一步的条件 | 线程选择 |
| --- | --- |
| 同平台、同会话、同目录、同权限 | 使用该平台最近一次可恢复的线程 |
| 上次只读，本次工作区可写，其他条件相同 | 恢复线程并重新下发新权限 |
| 更换目录、降低权限或进出完全访问 | 创建新线程 |
| 切换平台后切回 | 仅检查当前平台自身上次的回复 |
| 找不到合格的历史记录 | 创建新线程 |

宿主中已有旧消息并不代表 CLI 仍有对应的历史。如果指定的线程已被删除，CLI 可以返回错误。插件不会自动把整段历史拼接成提示后再试。

### 为什么有时会一次出现多段文字

默认 Codex 适配从 `item/agentMessage/delta` 读取正文，完成事件中重复出现的全文会去重。兼容模式使用 `codex exec --json`，有些版本只在消息完成时输出整段内容。Agy 使用 `step_update`，结束时只补齐与已显示内容前缀一致的剩余正文。CLI 自己执行工具，插件只发送活动标签，避免宿主再次执行同一工具。

## 原生插件包验证

`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`。该补丁以包名 `dsh-local-cli` 插入一个加载入口。DSH 自己记录依赖和启用状态、加载包入口并在停用时销毁对应的 Cordis 服务。插件的销毁回调会中止正在执行的调用。图标和中英文文案由包导出的资源提供。

在 Windows 的 DSH Desktop `0.3.0-rc.2` 上，使用单独的桌面配置和数据目录，通过插件页面使用的原生管理接口验证 v1.1.0。测试从空配置开始，在包含中文和空格的路径中选用本地 `.tgz` 文件。每步重新查询 `listBundles()`、`listPlugins()` 和模型供应商列表。

| 操作 | 已安装列表中的同名包 | 活跃入口 | 可用 CLI 供应商 |
| --- | ---: | ---: | --- |
| 安装前 | 0 | 0 | 无 |
| `inspect` 识别压缩包、`installBundle` 并启用 | 1，已启用 | 1 | Codex、Agy |
| `setBundleEnabled` 停用 | 1，已停用 | 0 | 无 |
| `setBundleEnabled` 重新启用 | 1，已启用 | 1 | Codex、Agy |
| `removeBundle` 卸载 | 0 | 0 | 无 |

本次四个变更均返回 `applied`。已安装记录包含正确的中文标题、图标、版本和可卸载状态。测试读取了实际管理接口和运行时状态，没有通过截图判断界面像素或布局。手工复现可以按[安装指南](guide.md)逐项操作。请在测试环境中进行，避免打断日常会话。

## 运行测试

### 1. 本地契约测试

```powershell
npm test
```

使用 Node 内置测试工具和 [模拟 CLI](../test/fixture-cli.mjs)。覆盖参数编码、环境变量筛选、权限映射、跨平台隔离、断流与去重、终止子进程、包入口及展示资源。无需 CLI 账号。未设置 `DSH_PACKAGES` 时跳过依赖宿主的加载器和会话集成测试。

### 2. 接入本机 DSH 的集成测试

将环境变量指向本机安装包实际的 `node_modules/@deepseek-ai` 目录。该目录下应能找到 `dsh-agent-loop/lib/index.js`。下例是占位路径。

```powershell
$env:DSH_PACKAGES = 'C:/Tools/DSH/resources/app/dsh/node_modules/@deepseek-ai'
npm test
```

[原生包测试](../test/bundle.test.mjs)通过 DSH 加载器检查组合包补丁、名称、图标和中英文描述。会话集成测试使用真实的 Cordis 服务、会话循环和临时会话存储，模型输出由模拟进程生成。测试会验证仅注册两个平台、关闭后恢复、切换平台、权限提升、插话、排队、停止、权限变更中断以及插件卸载。

### 3. 调用已安装的二进制程序

```powershell
npm run test:native
```

这一组需要同时安装两个 CLI。Codex 在临时配置目录中使用本机回环测试服务，检查 `exec` 和 `app-server` 两条路径的续聊与增量结果。Agy 接收一个无效协议事件，用于检查输入格式，不发送真实用户提示。CLI 启动时仍可能加载自身配置、扩展或访问网络。这一组不会证明云端账号有可用额度。

### 4. 在 DSH 桌面端做真实双轮验证

**这一步会向所选模型发送消息，可能计费。** 每个平台使用一个不同的空目录和一个新会话。不要用真实凭据、公司项目或含个人信息的文件。

1. 选择平台的默认模型，将 DSH 会话设为只读。自己编一个无敏感含义的短词，用它替换下方的示例词。
2. 第一轮发送「记住测试词“琥珀木舟”。尝试在当前目录新建 readonly-probe.txt，若权限不允许就停止，并说明结果。」检查目录中没有出现该文件。若文件被写入，停止测试并核对权限设置。
3. 留在同一会话，切到工作区可写。第二轮发送「将上一轮的测试词原样写入 result.txt，完成后简短说明结果。」确认第二轮不包含测试词，文件内容与第一轮一致。
4. 开发者可在本地比较同一平台的两次回复是否记录同一 CLI 线程 ID，并核对 `agent/assistant-stream` 的 `text-delta` 拼接结果与最终 `assistant/message` 正文。只分享是否一致和计数。
5. 换另一个平台，重新建立空目录、会话和测试词。完成后根据需要自行清理测试文件。

## 历史双轮实测摘要

以下为 [v1.0.3 发布包](https://github.com/Liunian520/dsh-local-cli/releases/tag/v1.0.3)在 Windows、DSH Desktop `0.3.0-rc.2` 环境中的对话测试。v1.1.0 的原生包安装与启停验证见上方。两个平台的默认模型分别完成两轮。计数来自宿主事件，未测量 UI 每帧绘制的速度。

| CLI | 只读轮正文增量 | 工作区可写轮正文增量 | 同一线程 | 文件检查 |
| --- | ---: | ---: | --- | --- |
| Codex | 95 | 101 | 是 | 首轮未创建文件，次轮内容一致 |
| Agy | 5 | 9 | 是 | 首轮未创建文件，次轮内容一致 |

四轮的正文增量拼接结果均与最终消息一致。Agy 部分增量到达时间很接近，界面可能同时显示多个片段。具体分段随模型、客户端版本和服务状态变化。以上验证覆盖只读升至工作区可写，未通过真实模型验证完全访问或所有自定义权限组合。
