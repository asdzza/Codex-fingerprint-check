# Codex Fingerprint Check

用本机 Codex 生成整数样本，对照多个指纹库，检查模型输出特征是否与声明一致。你可以在独立桌面窗口或浏览器里查看会话、候选模型、复测结果和历史告警，也可以沿用 `codex-fp` 命令行。指纹是统计证据，单次异常不足以证明上游换了模型。

**[下载独立桌面版](https://github.com/asdzza/Codex-fingerprint-check/releases/latest)** · [深色主题](./docs/dashboard-dark.png) · [手机布局](./docs/dashboard-mobile.png) · [命令行指南](#使用指南)

![Codex Fingerprint 核验总览，展示模拟的仓库状态、核验记录和会话](./docs/dashboard.png)

截图使用模拟数据。首次启动只显示你自己电脑上的数据。

## 第一次使用

从 [GitHub Releases](https://github.com/asdzza/Codex-fingerprint-check/releases/latest) 的 Assets 下载桌面应用。**不需要安装 Node.js，也不用开终端启动服务。** 请选择对应平台的文件，GitHub 自动提供的 Source code 压缩包用于源码运行。

| 系统 | 文件名末尾 | 使用方法 |
| --- | --- | --- |
| Windows x64 | `windows-x64-setup.exe` | 双击安装，之后从开始菜单或桌面快捷方式打开 |
| macOS，Apple 芯片 | `macos-arm64.dmg` | 打开后拖入「应用程序」 |
| macOS，Intel | `macos-x64.dmg` | 打开后拖入「应用程序」 |
| Linux x86-64 | `linux-x86_64.AppImage` | 在文件属性中允许作为程序执行，双击运行 |
| Debian / Ubuntu x86-64 | `linux-amd64.deb` | 用系统软件安装器安装 |

Mac 可在「关于本机」查看芯片。Windows 包未做发行商签名，macOS 包使用临时签名且未公证，系统可能提示或阻止启动。请核对 Release 中的 `SHA256SUMS.txt`。部分 Linux 发行版需要 FUSE 或对 AppImage 有沙箱限制，Debian / Ubuntu 用户可选用 `.deb`。

桌面版复用 CLI 的指纹目录和本机 Codex 配置，首次启动无需迁移数据。打开「本机环境」查看路径和连接状态。关闭窗口后 Windows 和 Linux 会退出程序，macOS 可用 `⌘Q` 退出。桌面版内置 Dubias SDK，首次加载公共指纹库需要联网。只使用本地基线时请在比对页单独选择它。

### 核验自己的 Codex

- 已经在用 [Codex CLI](https://developers.openai.com/codex/cli/) 的用户可以直接启动应用。新用户可按官方指南选择独立安装程序，再运行 `codex login`。安装后重启应用，让它读取更新后的 `PATH`。登录后可点击「重新检测」。
- 在「指纹仓库」检查可用库。首次使用可以同步 ModelTrace，准备好至少一个可用库后，在「Codex 会话」选择会话，或在「发起核验」中选择独立会话。独立会话不需要历史记录。提交前请查看预计调用次数，实际采样与复测会消耗额度。
- 没有 Codex 也能使用「离线比对」。在「指纹仓库 → 导入本地基线」导入已知来源的 TXT、JSON 或 JSONL 样本，每组至少 80 个 1–355 的整数。同名模型会追加样本。然后在「离线比对」中导入另一份待测样本，只选「本地基线」即可在本机比对。

### 应用如何读取本机信息

应用在**运行客户端的电脑**上调用 `codex app-server`。每位使用者都应在自己的系统账户下启动。只把浏览器链接发给别人，无法读取对方电脑上的 Codex。若平时在 [WSL](https://developers.openai.com/codex/windows/) 内运行 Codex，请在同一 WSL 发行版内用 Linux 脚本启动。

「本机环境」展示实际的 CLI 路径、Codex 目录、应用配置文件和指纹数据目录。通过 [Codex App Server](https://developers.openai.com/codex/app-server/) 的 `thread/list` 和 `config/read` 读取近期会话、工作路径和默认模型等摘要。`account/read` 使用 `refreshToken: false`，前端只收到登录状态。旧版本无法返回登录状态时，可在终端用 `codex login status` 检查。

| 查找对象 | 从左到右按优先级查找 |
| --- | --- |
| Codex 程序 | `--codex-path` → 配置项 `codexPath` → `CODEX_FP_CODEX_PATH` → `CODEX_PATH` → `PATH` → 常用安装目录 |
| Codex 配置及会话 | `--codex-home` → [CODEX_HOME](https://developers.openai.com/codex/config-advanced/) → 配置项 `codexHome` → 系统用户的 `.codex` |
| 本应用的数据 | `--data-dir` → `CODEX_FP_DATA_DIR` → 系统用户的 `.codex-fingerprint` |

找不到程序时，Windows PowerShell 执行 `Get-Command codex | Select-Object -ExpandProperty Source`，macOS 或 Linux 执行 `command -v codex`。如需切换配置，请指向已有的 Codex 目录。带空格的绝对路径请加引号。

```sh
# Windows PowerShell
node ./bin/codex-fp.mjs app --codex-path "C:\Tools\codex.exe" --codex-home "D:\My Codex\.codex"

# macOS / Linux
node ./bin/codex-fp.mjs app --codex-path "/opt/codex/bin/codex" --codex-home "$HOME/.codex"
```

若长期使用自定义路径，可按「本机环境 → 使用其他程序或配置目录」的示例修改应用的 `config.json` 后重启。Windows 的 JSON 路径用双反斜杠，例如 `"C:\\Tools\\codex.exe"`。源码用户还可运行 `npm run doctor` 生成终端诊断。

---

## 目录

- [第一次使用](#第一次使用)
- [功能介绍](#功能介绍)
- [工作原理与会话保护](#工作原理与会话保护)
- [环境要求与安装部署](#环境要求与安装部署)
- [配置教程](#配置教程)
- [使用指南](#使用指南)
- [判定结果说明](#判定结果说明)
- [自定义远程指纹仓库协议](#自定义远程指纹仓库协议)
- [常见问题 FAQ](#常见问题-faq)
- [安全与隐私声明](#安全与隐私声明)

---

## 功能介绍

| 功能模块 | 说明 |
| --- | --- |
| **只读环境自检 (`doctor`)** | 检查 Codex App Server 兼容性、默认配置模型、活跃会话以及各外部指纹仓库就绪状态（零推理消耗）。 |
| **活跃会话发现 (`sessions`)** | 只读列出本地 Codex 会话 ID、标题、工作目录、声明模型与推理强度。 |
| **非侵入式指纹核验 (`probe`)** | 支持 `fork`（内存临时分叉活跃会话）、`fresh`（独立临时会话）和 `exec`（CLI 回退）三种模式；支持异常后自动独立复测（`--confirm-retries`）。 |
| **多指纹仓库后端 (`backends`)** | 内置 `dubias`、`modeltrace`、`local`、`remote` 四类后端适配器，支持一键从 GitHub/远程同步最新指纹库。 |
| **新模型基线录入 (`enroll`)** | 针对刚发布、尚未被公共指纹库收录的新模型，可在可信通道下采集样本并钉住本地基线，用于后续防漂移检测。 |
| **离线样本比对 (`analyze`)** | 不调用 Codex，直接对保存或粘贴的 `[1, 355]` 整数序列文本/JSONL 进行离线指纹归因。 |
| **被动后台监控 (`watch`)** | 定期只读轮询活跃 Codex 会话，检测到新进展且冷却结束后自动发起内存分叉抽检，记录历史与路由异常告警。 |
| **本地客户端 (`app` / `dashboard`)** | 在浏览器中发起核验、跟踪进度、筛选记录、对照各库候选分布、管理告警和导出 JSON。支持深浅主题和手机布局。 |

---

## 工作原理与会话保护

### 1. 检测原理

不同大模型家族与版本在**语义无关的第一直觉伪随机整数生成任务**（要求模型直接写出约 300 个 `[1, 355]` 范围内的整数，禁止代码/工具/排序/刻意规律）上可能表现出不同的统计偏差（值域分布、个位/十位数字偏好、相邻步长分布与高阶序列特征）。本工具采集 1–3 轮样本（默认 `[300, 311, 296]`），同时送入多个指纹参考库计算后验归因，并与 Codex 声明的模型进行比对。

### 2. 架构流程图

```mermaid
flowchart LR
    U[运行中的 Codex 会话] -. 只读读取元数据 & 已完成轮次 .-> C[codex-fp 独立子进程]
    C -->|thread/fork ephemeral=true + read-only| F[一次性内存审计分叉]
    F -->|纯文本 1..355 整数数组| P[严格输出解析器]
    P --> B1["Dubias / lmfpd (80+ 模型)"]
    P --> B2["ModelTrace v6 (GPT/Claude)"]
    P --> B3[本地自建基线库]
    P --> B4[自定义 HTTP 指纹库]
    B1 & B2 & B3 & B4 --> E[集成判定引擎 comparator]
    E --> O[CLI 报告 / history.jsonl / Web SSE 面板]
```

### 3. 如何隔离探针和当前工作？

1. 应用通过独立子进程调用 Codex，无需安装 Hook 或修改 Codex 配置。指纹数据保存在独立目录。
2. 分叉时跳过进行中的轮次，选择最近一个已完成轮次作为边界。核验结果不会追加到原会话。
3. App Server 探针请求临时会话和只读沙箱，拒绝服务端发起的权限审批请求。检测到不支持的工具调用时会终止探针。

---

## 环境要求与安装部署

### 可选的浏览器和 CLI 源码版

1. 安装 [Node.js](https://nodejs.org/zh-cn/download) 20 或更高版本，建议使用 24 LTS。下载并解压[源码 ZIP](https://github.com/asdzza/Codex-fingerprint-check/archive/refs/heads/main.zip)。核心应用无需 Git、`npm install` 或前端构建。
2. 在解压后的项目目录按下表启动。客户端会打开默认浏览器，终端会打印本机访问地址。使用期间请保持终端开启，按 `Ctrl+C` 停止服务。
3. 打开「本机环境」检查程序、登录状态和仓库。无需在页面填写 Codex 密钥。打开页面和重新检测都不会调用模型。

| 系统 | 启动方式 | 默认 Codex 目录 | 默认指纹数据目录 |
| --- | --- | --- | --- |
| Windows | 双击 `start-windows.cmd` 或在 PowerShell 运行 `.\start-windows.cmd` | `%USERPROFILE%\.codex` | `%USERPROFILE%\.codex-fingerprint` |
| macOS | 终端运行 `sh ./start-macos.command`，有执行权限时也可双击 | `~/.codex` | `~/.codex-fingerprint` |
| Linux | 终端运行 `sh ./start-linux.sh` | `~/.codex` | `~/.codex-fingerprint` |

三种系统都可以运行 `node ./bin/codex-fp.mjs app` 或 `npm run app`。默认地址是 [127.0.0.1:4789](http://127.0.0.1:4789)，端口占用时会换用空闲端口，请以终端打印的地址为准。没有图形桌面时可运行 `node ./bin/codex-fp.mjs app --no-open --port 0`。

### 源码环境要求

- **Node.js**：`>= 20.0.0`（核心程序零 npm 依赖）
- **Codex CLI** 仅在读取会话或实际采样时需要。离线比对可以单独使用。
- 可选安装 Python 或 Node 版 [Dubias](https://github.com/Ikaleio/dubias) SDK。使用本地基线或 [ModelTrace](https://github.com/xqy2006/ModelTrace) 时无需安装 Dubias。

### 1. 用 Git 安装命令行工具（使用 ZIP 的用户可以跳过）

```bash
git clone https://github.com/asdzza/Codex-fingerprint-check.git
cd Codex-fingerprint-check

# 可选：全局软链接，之后可在任意目录直接使用 `codex-fp` 命令
npm link
```

> 若不执行 `npm link`，也可以直接用 `node ./bin/codex-fp.mjs <子命令>` 运行。

### 2. 启用外部指纹仓库（推荐同时启用 Dubias + ModelTrace）

```bash
# 方式 A（推荐）：安装 Python 版 Dubias 指纹库（覆盖 80+ 主流及最新旗舰模型）
pip install lmfpd

# 或方式 B：安装 Node.js 版 Dubias SDK
npm install lmfpd-sdk

# 从远程同步最新指纹库缓存（包括 ModelTrace GitHub 库与 Dubias 数据包）
codex-fp backends sync
```

> **网络/代理提示**：如果访问 GitHub 或 OpenAI 需要代理，请先在当前终端导出标准代理环境变量（如 `HTTP_PROXY` / `HTTPS_PROXY`），再执行 `backends sync` 或 `probe`。

### 3. 运行只读自检确认环境就绪

```bash
codex-fp doctor
```

自检会显示 Codex 版本、默认模型、活跃会话数以及每个指纹仓库的可用状态，**不会发起任何模型推理请求**。

---

## 配置教程

无配置文件时使用内置默认值。需要自定义时，可将 [`config.example.json`](./config.example.json) 复制到指纹数据目录并命名为 `config.json`。已有配置请合并修改。以下命令适用于 macOS 和 Linux。

```bash
mkdir -p ~/.codex-fingerprint
cp config.example.json ~/.codex-fingerprint/config.json
```

### 配置文件字段说明（`~/.codex-fingerprint/config.json`）

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `codexPath` | `null` | Codex 可执行文件路径，留空时自动查找 |
| `codexHome` | `null` | 已有的 Codex 配置目录，建议使用绝对路径 |
| `defaultSamples` | `2` | 默认每次核验采样轮数（推荐 `3`，可激活 Dubias 完整校准概率） |
| `sampleCounts` | `[300, 311, 296]` | 每轮探针请求的随机整数个数 |
| `defaultLanguages` | `["en", "zh"]` | 轮换使用的探针语言（支持 `en`、`zh`、`ja`） |
| `operatingPoint` | `"default"` | 选择性拒绝阈值档位：`relaxed`（宽松）/ `default`（平衡）/ `strict`（严格） |
| `probeTimeoutSeconds` | `180` | 单轮探针最大等待秒数 |
| `confirmRetries` | `1` | 首次检测到 `MISMATCH_ROUTED` 后的自动独立复测次数 |
| `watchIntervalSeconds` | `60` | `watch` 模式只读轮询活跃会话的间隔秒数 |
| `watchMinGapSeconds` | `300` | `watch` 模式对同一会话的最小抽检冷却时间（秒） |
| `dashboardHost` / `dashboardPort` | `"127.0.0.1"` / `4789` | Web 面板监听地址与端口（默认仅绑定本机回环） |
| `backends.dubias` | `{ enabled: true, prefer: "auto" }` | `prefer` 可选 `auto` / `node` / `python`，`pythonPath` 在 Windows 默认为 `python`，其他系统默认为 `python3` |
| `backends.modeltrace` | `{ enabled: true, bankUrl, scorerUrl }` | ModelTrace 远程仓库地址，可替换为自建镜像 |
| `backends.localBaseline` | `{ enabled: true }` | 本地自建基线库开关 |
| `backends.remoteHttp` | `{ enabled: false, url, apiKeyEnv, timeoutMs }` | 自定义远程 HTTP 指纹仓库配置 |

### 环境变量

| 环境变量 | 说明 |
| --- | --- |
| `CODEX_FP_DATA_DIR` | 覆盖默认数据目录（默认 `~/.codex-fingerprint`） |
| `CODEX_HOME` | 指定 Codex 读取会话和配置的目录 |
| `CODEX_FP_CODEX_PATH` | 指定 `codex` 可执行文件路径 |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` | 代理设置。ModelTrace 检测到代理时使用 `curl` 下载，请确保 `curl` 可用 |

---

## 使用指南

### 1. 查看当前 Codex 会话

```bash
codex-fp sessions
codex-fp sessions --limit 10 --json
```

### 2. 对正在工作的 Codex 会话发起非侵入式核验（最常用）

```bash
# 自动定位最近活跃会话，发起 3 样本内存 Fork 核验（发现异常自动复测 2 次）
codex-fp probe --latest -k 3 --confirm-retries 2

# 指定特定会话 ID
codex-fp probe --thread <THREAD_ID> -k 3

# 仅使用指定指纹仓库比对
codex-fp probe --latest -k 3 --backends dubias,modeltrace

# 输出完整 JSON（适合脚本/告警联动）
codex-fp probe --latest -k 3 --json
```

> **退出码约定（便于自动化脚本集成）**：`0` = 正常/未确认替换，`2` = 检测到 `MISMATCH_ROUTED`，`1` = 参数或运行错误。

### 3. 独立临时会话核验（不依赖已有会话）

```bash
# 按 Codex 当前默认配置模型核验
codex-fp probe --mode fresh -k 3

# 指定目标模型与推理强度
codex-fp probe --mode fresh -m gpt-6.3-astra -e high -k 3

# 若旧版 Codex 不支持 app-server，可回退到 codex exec 模式
codex-fp probe --mode exec -m gpt-6.3-astra -k 3
```

### 4. 为尚未入库的新模型建立本地基线

当有刚发布的新模型尚未被公共指纹库收录，或你需要监控某个中转站相对“官方直连”是否发生慢性降智时，可先录入本地基线：

```bash
# 在可信通道下自动采集 3 组样本写入本地基线库
codex-fp enroll --label my-official-model -m gpt-6.3-astra -k 3

# 也可以从已有样本文件导入
codex-fp enroll --label my-official-model --file ./verified-sample.txt
```

### 5. 离线比对已有模型输出

```bash
codex-fp analyze ./sample.txt -m gpt-6.3-astra
```

支持单个 JSON 整数数组、JSON 数组列表、JSONL 文件或自由分隔的纯文本数字序列。

### 6. 后台被动持续监控（零干扰守护模式）

```bash
# 每 60 秒只读检查活跃会话，有新进展且距上次抽检满 5 分钟时自动内存 Fork 抽检
codex-fp watch --interval 60 --min-gap 300 -k 3

# 仅盯防单个指定会话
codex-fp watch --thread <THREAD_ID> --interval 60 --min-gap 300
```

### 7. 使用本地 Web 客户端

```bash
codex-fp app
codex-fp app --no-open --port 0
```

详见[第一次使用](#第一次使用)。原有的 `codex-fp dashboard --port 4789` 和 `npm run dashboard` 仍可使用，需手动打开终端显示的地址。

1. **准备仓库**。在「指纹仓库」检查可用状态，必要时点击「同步仓库」。每个仓库分别显示同步结果。
2. **发起核验**。在「Codex 会话」搜索会话并点击「核验」，或在右上角选择独立会话。可调整采样组数、异常复测次数、仓库和判定阈值。提交前会显示推理调用次数上限。
3. **查看报告**。点击核验记录，对照声明模型和指纹候选，查看各库判定、候选分布、未知模型概率、采样明细及复测结果。候选概率高时，后端仍可能因为证据不足而拒判。报告可导出为 JSON。
4. **处理告警**。在「路由告警」查看初次异常和复测结果。确认知晓后，记录可在「已确认」中找到。

已有样本时，进入「离线比对」直接粘贴或导入 TXT、JSON、JSONL 文件。每行一个整数数组的 JSONL 会按多组样本分析。留空声明模型可只做归因。离线比对不调用 Codex，不写入核验历史。若已启用远程 HTTP 仓库并选择它或全部可用仓库，样本和声明模型会发给该接口。

本页面通过 SSE 接收当前服务的核验进度和告警。单独运行的 CLI 或 `watch` 写入同一数据目录后，记录与告警会自动更新。点击顶部刷新按钮可重新读取 Codex 会话。搜索和筛选作用于已加载的记录，列表底部可加载更多。

### 8. 查看历史记录与同步指纹库

```bash
codex-fp history --limit 20
codex-fp backends status
codex-fp backends sync
```

---

## 判定结果说明

| 综合判定 | 含义与建议 |
| --- | --- |
| **`MATCH`** | 激活的指纹库高置信度命中声明模型，未见路由替换或降级迹象。 |
| **`MISMATCH_ROUTED`** | 指纹高置信度归因到了**与声明不同的模型**（或跨家族模型）。建议开启 `-k 3 --confirm-retries 2` 复测确认，并排查上游接口/代理路由配置。 |
| **`UNREGISTERED_MODEL`** | 声明模型尚未收录在当前激活的指纹库中（工具会与真正的偷换严格区分，避免误报；但若输出高置信度指向**跨家族模型**仍会直接触发 `MISMATCH_ROUTED`）。建议运行 `codex-fp backends sync`、启用 `dubias` 或使用 `codex-fp enroll` 钉住本地基线。 |
| **`CONFLICT`** | 多个外部指纹仓库给出的结论存在分歧，建议同步指纹库后用 `-k 3` 复测。 |
| **`INCONCLUSIVE`** | 置信度低于选择性拒绝阈值（常见于 `-k 1` 或 `-k 2` 样本不足），建议增加到 `-k 3` 重新采样。 |

> **方法学说明**：统计指纹反映的是采样请求的输出分布特征，长上下文、不同语言或极近同代模型（如 `gpt-6-astra` 与 `gpt-6.1-sol`）可能导致置信度下降。结合多样本（`-k 3`）、双仓库交叉验证和异常自动复测（`--confirm-retries 2`）可以显著降低单次偶然误判。

---

## 自定义远程指纹仓库协议

如需对接团队自建或第三方 HTTP 指纹比对服务，可在 `config.json` 中启用 `backends.remoteHttp` 或通过 `--remote-url` 临时指定。工具会发送如下 `POST` 请求：

```json
{
  "outputs": [
    { "text": "[42, 187, 93, ...]", "expected_count": 300 }
  ],
  "declared_model": "gpt-6.3-astra",
  "options": { "operating_point": "default" }
}
```

服务端返回以下任意标准 JSON 结构即可自动兼容：

```json
{
  "decision": "accept",
  "prediction": "gpt-6.3-astra",
  "probability": 0.96,
  "unknown_probability": 0.02,
  "results": [
    { "model": "gpt-6.3-astra", "probability": 0.96, "family": "gpt" }
  ]
}
```

---

## 常见问题 FAQ

**Q1：为什么推荐 `-k 3` 而不是 `-k 1`？**  
`Ikaleio/dubias`（`lmfpd`）在 3 个完整样本下才会输出经过参考集校准的概率（`reference_calibrated`），1–2 样本仅返回 `partial` 排序；`ModelTrace` 在 3 样本下的区分精度与抗误报能力也明显高于单样本。

**Q2：工具会额外消耗 Codex 额度吗？**  
每轮核验采集 1–3 组样本，每组会发起一次推理。若采集 3 组并允许 2 次异常复测，最多发起 9 次调用。分叉可能包含较长的历史上下文。打开客户端、读取会话和比对已有样本不会发起 Codex 推理。

**Q3：运行 `probe --latest` 时，目标会话刚好正在执行任务会不会失败？**  
不会影响主任务。工具会自动跳过 `inProgress` 及 `completedAt === null` 的进行中轮次，选择最近一个已完结轮次做内存分叉；若会话尚无任何已完成轮次，会自动回退到 `fresh` 独立临时模式继续核验。

**Q4：如何在本地运行自动化测试？**

```bash
npm test
```

---

## 安全与隐私声明

- **访问范围**　桌面应用在本机随机端口启动私有服务，使用本次启动的随机凭证校验请求。渲染窗口启用沙箱和上下文隔离。源码版 `app` 只监听本机回环地址。服务没有多用户登录保护，请勿对公网或局域网开放端口。其他本机进程也可能访问该端口。
- **登录与采样**　由本机 Codex 管理登录，应用不直接读取 `auth.json`，也无需复制账号文件。Codex 自身可能更新缓存或日志。核验会向已配置的模型服务发起请求，分叉可能携带原会话上下文。如需隔离已有对话，请选择独立会话。
- **指纹库**　同步 ModelTrace 会下载数据和在本机执行的评分代码，请只使用可信来源。外部 SDK 可能联网。自定义远程 HTTP 接口默认关闭，启用并选中它或全部可用库时，会向该接口发送样本文本、声明模型和判定设置。请勿粘贴敏感内容，密钥可通过 `apiKeyEnv` 指定的环境变量提供。
- **本地文件**　配置、基线、历史和告警存放在指纹数据目录。类 Unix 系统上新建私有目录和文件采用 `0700` / `0600` 权限，Windows 由用户目录的访问控制管理。报告可能包含会话名、ID 和工作目录，分享前请检查。分发应用请直接分享 Releases 下载页，无需打包用户数据目录。

## 桌面版开发与发布

构建时使用 Node.js 24，在原生目标系统上从仓库根目录运行以下命令。`desktop` 使用独立的依赖锁文件。

```sh
npm test
cd desktop
npm ci --ignore-scripts
node node_modules/electron/install.js
npm run build
npm run smoke
```

产物写入根目录的 `dist/`。无桌面的 Linux 构建机可用 `xvfb-run -a npm run smoke`。冒烟测试使用临时数据目录和模拟 Codex，验证内置运行环境、访问保护、基线导入、离线核验和 JSON 导出。

[发布工作流](./.github/workflows/release.yml) 在 `main` 收到 `desktop/RELEASE.md` 更新时运行，也可从 Actions 手动触发。发布新版本需同步更新根目录和桌面端的版本号、桌面锁文件及发行说明。工作流验证四种系统与架构组合后发布五份安装包及校验清单，已有同名版本不会被覆盖。

## 字体

客户端内置 [Noto Sans SC](https://github.com/google/fonts/tree/main/ofl/notosanssc) 的界面用字子集和 [IBM Plex Sans、IBM Plex Mono](https://github.com/IBM/plex) 的拉丁字形，无需向外部字体服务请求资源。字体按 SIL Open Font License 1.1 分发，详见 [Noto 许可](./web/fonts/OFL-noto.txt) 与 [IBM Plex 许可](./web/fonts/OFL-plex.txt)。

## License

[MIT](./LICENSE)
