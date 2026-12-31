# 安装、配置与故障排查

[返回项目首页](../README.md) · [查看测试与适配原理](testing.md)

## 选择安装方式

### 方式一 · 下载版本包

从 [GitHub Releases](https://github.com/Liunian520/dsh-local-cli/releases/latest) 下载同一版本的 `.tgz` 和 `SHA256SUMS.txt`。在空目录执行以下 PowerShell 命令，核对哈希与发布页记录是否一致，匹配后再解压。

```powershell
Get-FileHash -Algorithm SHA256 .\dsh-local-cli-1.0.2.tgz
Get-Content .\SHA256SUMS.txt
tar -xzf .\dsh-local-cli-1.0.2.tgz
Set-Location .\package
```

如果已下载源码 ZIP，解压并进入含 `package.json`、`index.mjs`、`scripts` 的项目根目录即可。

### 方式二 · 使用 Git 获取指定版本

```powershell
git clone --branch v1.0.2 --depth 1 https://github.com/Liunian520/dsh-local-cli.git
Set-Location .\dsh-local-cli
```

### 检查本机环境

```powershell
node --version
npm --version
codex --version
agy --version
npm run doctor
```

- 使用 Node.js 22 或更新版本。插件为 ESM 模块，无需运行 `npm install`。
- 只需安装你想使用的 CLI。诊断脚本会检查两个程序的版本、命令参数和可用模型。某个程序缺失时脚本会以非零状态退出，仍可单独安装另一个适配器。
- CLI 需在 DSH 所在的操作系统账号下能够独立运行。先在各自终端完成登录。不要把令牌粘进插件配置。
- 诊断可能触发 Agy 的模型查询。输出会显示本机路径和模型，请勿直接贴到公开 Issue。
- 先启动一次 DSH Desktop，等它完成桌面配置初始化。退出时留意系统托盘。建议先结束正在运行的会话。

### 写入配置并重启

```powershell
npm run install:dsh
```

脚本读取 `DSH_HOME`，未设置时默认使用用户主目录下的 `.dsh`。以下路径都以该目录为起点。

| 文件或目录 | 用途 |
| --- | --- |
| `profiles/desktop/package.json` | 只读检查桌面配置结构，不修改原有 bundles |
| `profiles/desktop/cordis.patch.yml` | 加入一段带起止标记的插件注册块 |
| `profiles/desktop/cordis.patch.yml.bak-local-cli-*` | 每次实际变更前创建的原配置备份，可能包含个人信息 |
| `profiles/desktop/dsh-local-cli/<内容摘要>/` | 复制运行文件及包信息，相同内容重复安装会复用 |

修改前脚本会再次核对原配置内容。检测到已有手工注册、同名 bundle 或冲突时会停止。若 DSH 的配置格式不同，请先检查版本，避免用示例覆盖整个配置文件。桌面端重新启动后才会读取变更。

## 模型选择与配置项

### 为什么只显示默认模型

- **Codex** 读取 `CODEX_HOME` 下的 `models_cache.json`，未设置时使用 `~/.codex/models_cache.json`。缓存缺失或没有可见模型时仍可使用 CLI 默认项。
- **Agy** 在后台执行 `agy models`。同系列的多个推理档位会合并，调用时再还原为 CLI 返回的完整模型 ID。部分模型只有一种档位。
- 成功查询后缓存约 10 分钟，失败后约 1 分钟才会在下次请求列表时重试。刷新失败时保留已有条目。若之前选定的模型已从目录移除，请改选可用模型或默认项。
- 默认模型由对应 CLI 的配置决定。平台可用性和额度也由各自账号决定。

### 可选参数

默认自动定位可执行文件。Windows 支持绝对路径的 `.exe` 或 Node.js 脚本入口，不通过 shell 启动 `.cmd` 或 `.ps1`。找不到 CLI 时先检查桌面进程能否看到系统 PATH。

| 配置键 | 默认值 | 用途 |
| --- | --- | --- |
| `paths.codex` | 自动查找 | 指定可信的 Codex 可执行文件或 Node 入口 |
| `paths.agy` | 自动查找 | 指定可信的 Agy 可执行文件或 Node 入口 |
| `timeoutMs` | `1800000` | 每轮进程超时，范围为 1000 到 2147483647 毫秒 |
| `codexTransport` | `app-server` | 可改为 `exec` 兼容不支持当前本地协议的较早版本，输出可能整段出现 |

手工配置时，在原有插件条目的 `name` 同级加入 `config`。下例仅展示该条目的内容，保留安装脚本实际生成的 `name` 值，将示例路径替换为本机路径。可以省略不需要的选项。

```yaml
- insert:
    - id: dsh-local-cli
      name: './dsh-local-cli/<保留原有版本目录>/index.mjs'
      config:
        paths:
          codex: 'C:/Tools/Codex/codex.exe'
          agy: 'C:/Tools/Agy/agy.exe'
        timeoutMs: 900000
        codexTransport: app-server
```

**脚本只管理原样保留的注册块。** 修改前单独保存原块和配置。自定义后要用脚本升级或卸载，先还原原块，再执行命令。升级后可在新版条目中重新加入所需选项。请勿同时添加多个同名条目。

## 权限与数据流

### 每轮如何确定权限

插件通过 DSH 的 `permissionPresets` 读取有效预设，再传入 CLI 自己的参数。不同 DSH 版本的界面名称可能不同。

| DSH 提供的值 | 插件传递的权限 |
| --- | --- |
| `custom` 或未匹配的沙箱组合 | 只读 |
| `workspace-write` | 工作区可写 |
| `danger-full-access` + `ask` | 按工作区可写处理 |
| `danger-full-access` + `never` | 完全访问 |

- **Codex** 使用非交互审批策略 `never`。默认协议会先校验返回的沙箱类型和审批策略，再传递本轮文本。额外的命令或文件审批请求会被拒绝。受限模式下传入禁用 MCP 服务的配置，默认协议还将工具沙箱的网络访问设为关闭。
- **Agy** 在受限模式下传入 `--sandbox` 和本轮 `--settings`，关闭工作区外访问并拒绝 MCP 和 `execute_url`。只读时额外拒绝 `write_file` 和 `command`。完全访问时仍不添加跳过权限检查的标志。
- **正在执行时切换权限** 会中止本轮。检查文件状态后再发消息。只读升至工作区可写可沿用上轮成功的线程，降权和进出完全访问模式会创建新线程。仅改变界面选项但尚未成功发出新一轮时，续聊仍以最后成功记录为准。

CLI 和扩展实际执行哪些操作取决于各自实现。插件没有额外提供操作系统级隔离。只在可信工作区使用，尽量从只读开始。工具沙箱限制不等于禁止客户端连接模型服务。

### 哪些数据可能被保存或传输

| 位置 | 可能处理的内容 |
| --- | --- |
| DSH | 用户输入、回复、标题、公开的思考摘要、工具标签、用量、当前目录、平台和续聊标识 |
| 本机 CLI | 本轮用户文本、指定的工作区、历史线程、项目指令、配置与工具读取的内容 |
| CLI 所连接的服务 | CLI 按自身设置发送的提示、上下文和请求信息，可能产生费用 |

插件通过标准输入传递消息。不会把整段 DSH 历史、系统提示和运行时上下文作为新的用户提示转发。标题由本地逻辑截取首条输入。独立 CLI 仍能按自身设置读取历史和项目文件。

子进程继承经过筛选的系统变量、路径、代理、证书和相应 CLI 配置目录。常见 API 密钥、父进程会话 ID 和 Node 注入变量不在传递列表中。若 CLI 依赖环境变量完成认证，请改用该 CLI 支持的本机登录方式。错误输出只做有限脱敏，**不要公开完整日志、桌面配置、工作区截图、对话导出或模型缓存**。

## 常见问题

| 现象 | 如何处理 |
| --- | --- |
| 提示找不到桌面配置 | 先初始化 DSH Desktop，核对运行脚本与 DSH 是否使用相同的 `DSH_HOME` |
| 终端能用，DSH 不显示平台 | 完全退出托盘应用再打开，检查 PATH 或指定绝对路径。只检测到一个 CLI 时只会注册该平台 |
| 模型列表加载慢 | 先选择默认项。检查 CLI 自身登录、缓存与连接，等待重试时间后重新打开选择器 |
| 恢复线程失败 | 确认本地 CLI 历史仍在、工作区未变，必要时在新 DSH 会话开始。插件不会自动重放原对话 |
| 收到一整段正文 | 上游可能合并增量。Codex 检查 `codexTransport` 是否为默认值，Agy 取决于其事件分段 |
| 权限切换后本轮停止 | 核对已执行操作，在新权限下重新发送。已写入的内容不会自动撤销 |
| 出现空回复或不完整结果 | 在对应终端核对模型、登录和 CLI 版本。缺少完成事件或会话 ID 时插件会报错 |
| 无法写文件 | 核对 DSH 有效预设、工作区位置和 CLI 自身检查。不要为排错直接开启完全访问 |

## 更新、回退与移除

1. 正常更新时先退出 DSH，在新版本目录运行 `npm run install:dsh`，重启并确认模型可用。
2. 如需回退，可从之前的可信版本目录重新安装。也可先比对备份，只恢复本插件对应的注册块，保留其他插件后续变更。
3. 脚本安装的版本可运行 `npm run uninstall:dsh` 后重启停用。手工配置的条目应按前文说明先恢复原块。
4. 已保存的会话、CLI 本身的历史和配置备份不会随卸载清除。请按各自应用的数据管理方式处理。
