# Codex Fingerprint Check (`codex-fp`)

一个**非侵入式 OpenAI Codex 模型指纹比对与静默路由检测工具**，用于核验 Codex 实际工作时使用的底层模型是否与声明的模型一致，还是被上游、代理或中转服务静默路由/降级为其他模型。

- **零干扰运行**：不安装任何 Codex Hook，不修改 `~/.codex/config.toml` 或会话数据库，不中断、不阻塞正在工作的 Codex 任务。
- **多外部指纹仓库交叉验证**：同一组探针样本可同时调用 [**Ikaleio/dubias (`lmfpd`)**](https://github.com/Ikaleio/dubias)、[**xqy2006/ModelTrace**](https://github.com/xqy2006/ModelTrace)、本地自建基线库以及自定义远程 HTTP 指纹接口进行联合比对。
- **零外部核心依赖**：基于 Node.js 原生 ESM 与标准库实现，开箱即可运行 CLI、被动监控守护进程与本地实时 Web 面板。

---

## 目录

- [功能介绍](#功能介绍)
- [工作原理与零干扰保障](#工作原理与零干扰保障)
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
| **实时 Web 面板 (`dashboard`)** | 本地回环地址 Web UI（SSE 实时推送），支持查看活跃会话、一键核验、同步指纹库、查看概率分布条与离线比对。 |

---

## 工作原理与零干扰保障

### 1. 检测原理

不同大模型家族与版本在**语义无关的第一直觉伪随机整数生成任务**（要求模型直接写出约 300 个 `[1, 355]` 范围内的整数，禁止代码/工具/排序/刻意规律）上存在稳定且独特的统计偏差（值域分布、个位/十位数字偏好、相邻步长分布与高阶序列特征）。本工具采集 1–3 轮样本（默认 `[300, 311, 296]`），同时送入多个指纹参考库计算后验归因，并与 Codex 声明的模型进行比对。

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

### 3. 为什么不会影响 Codex 正常工作？

1. **零 Hook、零配置侵入**：不安装任何 Codex 插件，不注册 `PreToolUse`/`PostToolUse` 钩子，不改动 `~/.codex/config.toml` 或 `~/.codex/auth.json`。所有运行数据独立存储在 `~/.codex-fingerprint/`。
2. **绝不干扰运行中轮次**：只读发现活跃会话，自动跳过进行中（`inProgress` 或 `completedAt === null`）的轮次，选择最近一个已完结轮次作为分叉边界，原会话的消息、目标和上下文完全不变。
3. **纯内存临时分叉**：每次探针均使用 `ephemeral: true` + `sandbox: "read-only"` + `approvalPolicy: "untrusted"`，不向 `~/.codex/sessions/` 写入任何文件，也不会污染侧边栏任务列表。
4. **协议层防副作用锁**：JSON-RPC 传输层会直接拒绝一切服务端发起的工具/权限审批请求（返回 `-32601`）；一旦模型尝试触发任何非文本工具项或额外续轮，立即中止并终止临时子进程。

---

## 环境要求与安装部署

### 环境要求

- **Node.js**：`>= 20.0.0`（核心程序零 npm 依赖）
- **Codex CLI**：已安装并完成登录/配置，且 `codex` 在 `PATH` 中可用（或通过 `CODEX_FP_CODEX_PATH` 指定绝对路径）
- **可选（强烈推荐）**：Python `>= 3.10` 或 npm，用于启用 `Ikaleio/dubias`（`lmfpd`）最新大模型指纹库

### 1. 克隆仓库并配置命令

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

工具在无配置文件时使用内置默认值即可运行；如需自定义行为，可将仓库中的 [`config.example.json`](./config.example.json) 复制到 `~/.codex-fingerprint/config.json` 并按需修改：

```bash
mkdir -p ~/.codex-fingerprint
cp config.example.json ~/.codex-fingerprint/config.json
```

### 配置文件字段说明（`~/.codex-fingerprint/config.json`）

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `codexPath` | `null` | Codex 可执行文件绝对路径；`null` 时从 `PATH` 自动查找 |
| `defaultSamples` | `2` | 默认每次核验采样轮数（推荐 `3`，可激活 Dubias 完整校准概率） |
| `sampleCounts` | `[300, 311, 296]` | 每轮探针请求的随机整数个数 |
| `defaultLanguages` | `["en", "zh"]` | 轮换使用的探针语言（支持 `en`、`zh`、`ja`） |
| `operatingPoint` | `"default"` | 选择性拒绝阈值档位：`relaxed`（宽松）/ `default`（平衡）/ `strict`（严格） |
| `probeTimeoutSeconds` | `180` | 单轮探针最大等待秒数 |
| `confirmRetries` | `1` | 首次检测到 `MISMATCH_ROUTED` 后的自动独立复测次数 |
| `watchIntervalSeconds` | `60` | `watch` 模式只读轮询活跃会话的间隔秒数 |
| `watchMinGapSeconds` | `300` | `watch` 模式对同一会话的最小抽检冷却时间（秒） |
| `dashboardHost` / `dashboardPort` | `"127.0.0.1"` / `4789` | Web 面板监听地址与端口（默认仅绑定本机回环） |
| `backends.dubias` | `{ enabled: true, prefer: "auto", pythonPath: "python3" }` | Dubias 后端设置，`prefer` 可选 `auto` / `node` / `python` |
| `backends.modeltrace` | `{ enabled: true, bankUrl, scorerUrl }` | ModelTrace 远程仓库地址，可替换为自建镜像 |
| `backends.localBaseline` | `{ enabled: true }` | 本地自建基线库开关 |
| `backends.remoteHttp` | `{ enabled: false, url, apiKeyEnv, timeoutMs }` | 自定义远程 HTTP 指纹仓库配置 |

### 环境变量

| 环境变量 | 说明 |
| --- | --- |
| `CODEX_FP_DATA_DIR` | 覆盖默认数据目录（默认 `~/.codex-fingerprint`） |
| `CODEX_FP_CODEX_PATH` | 指定 `codex` 可执行文件路径 |
| `HTTP_PROXY` / `HTTPS_PROXY` / `ALL_PROXY` | 代理设置，同步指纹库和调用 Codex 均会自动继承 |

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

### 7. 启动本地实时 Web 面板

```bash
codex-fp dashboard --port 4789
```

在浏览器访问 `http://127.0.0.1:4789`，支持：
- 实时查看活跃 Codex 会话并点击 **「内存 Fork 核验」**；
- 一键同步远程指纹仓库并查看各后端收录模型数；
- 实时接收路由异常告警并确认归档；
- 展开每次核验的各后端候选概率分布条与耗时/缓存命中遥测；
- 在页面底部直接粘贴任意回复做离线比对。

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
会消耗对应 1–3 次纯文本短回复的推理额度（每次仅输出约 300 个整数，无工具调用）。在 `fork` 模式下通常会命中上下文 Prompt Cache，减少输入 Token 开销。

**Q3：运行 `probe --latest` 时，目标会话刚好正在执行任务会不会失败？**  
不会影响主任务。工具会自动跳过 `inProgress` 及 `completedAt === null` 的进行中轮次，选择最近一个已完结轮次做内存分叉；若会话尚无任何已完成轮次，会自动回退到 `fresh` 独立临时模式继续核验。

**Q4：如何在本地运行自动化测试？**

```bash
npm test
```

---

## 安全与隐私声明

- **不上传你的工作区代码或对话内容**：所有指纹比对计算均在本地完成（仅同步公共指纹参考库文件，或由你显式配置自定义 `remoteHttp` 接口时向该接口发送数字序列）。
- **不读取或泄露凭据**：工具完全复用本机 Codex CLI 自身的认证通道，不读取、不打印、不存储 `~/.codex/auth.json` 或 API Key。
- **不修改 `~/.codex`**：所有配置、历史记录和告警只保存在独立的 `~/.codex-fingerprint/` 目录（文件权限 `0600`/`0700`）。

## License

[MIT](./LICENSE)
