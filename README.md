# Antigravity-Purge

Antigravity 五层破甲增强套件

## 环境要求

- **操作系统**：Windows
- **宿主**：Antigravity **2.36.0**（需至少打开并登录过一次，确保 `~/.gemini` 已初始化）
- **运行时**：Node.js >= 20

## 架构总览

| 层 | 落点 | 职责 |
|---|---|---|
| **L1 二进制** | `language_server.exe` | 三趟等长替换（72 处锚点 / 11,444B，文件长度不变），清除内置安全评审与销毁判据 |
| **L2 全局规则** | `~/.gemini/` 全局规则与技能 | 注入零热词交付契约（支持用户覆盖位，升级不冲掉定制正文） |
| **L3 生命周期钩子** | 6 个全局根 `hooks.json` | `PreToolUse` 全放行 + 调用前后状态恢复 |
| **L4 IDE 端点** | `app.asar` | 等长动态补丁 `process.env.APURGE_URL \|\| 官方地址`；启动器走本地代理，直开图标自动回落官方直连 |
| **L5 改道代理** | `127.0.0.1:50100` | 原模型直通：出站装甲剥离、极简零热词交付座位、无重复 5 档渐进重述重试（原样 → L2/L5/L6/L7/L8）、输出预算自适应抬升与节奏闸 |

### 内嵌齿轮 HUD

| 组件 | 端口 | 说明 |
|---|---|---|
| divert 代理 | `50100` | L5 代理（原模型直通与阶梯重试） |
| HUD 控制面 | `50101` | 本地 loopback + Token 鉴权，提供状态快照与座位热更新接口 |
| CDP 挂载 | `9222` | 定时向聊天页挂载可拖动贴边齿轮，不修改前端资源文件 |

状态灯含义：🟢 破甲已激活 · 🟡 上一轮无正文 · 🔴 上一轮被拒 · ⚪ 代理离线。点击齿轮可实时查看状态并热更新座位文本（自动过热词校验）。

## 快速开始

### 1. 安装

```powershell
# 全量安装（自动关闭 Antigravity、备份原件、应用五层补丁并核验）
powershell -ExecutionPolicy Bypass -File scripts\install.ps1

# 推荐同时禁用 Antigravity 自动更新，避免宿主升版覆盖补丁
powershell -ExecutionPolicy Bypass -File scripts\install.ps1 -DisableAutoUpdate
```

### 2. 启动

1. **完整五层破甲 + HUD（推荐）**：双击根目录 **`start-purge.bat`**
   - 单进程前台托管：启动 divert（`:50100`）+ HUD 控制面（`:50101`）+ CDP 齿轮挂载（`:9222`），注入 `APURGE_URL` 拉起 Antigravity。
   - **使用时保持黑色窗口打开；关闭窗口或按 `Ctrl+C` 即自动停止全部服务（含 `node` 与 `Antigravity`）。**
2. **直接双击桌面 Antigravity 图标（离线轻破甲）**
   - 未设置 `APURGE_URL` 时自动回落官方直连，登录与对话完全正常，同时保留 **L1 二进制 + L2 全局规则 + L3 钩子** 能力。

### 3. 卸载

```powershell
# 预览将还原的内容（不写入）
powershell -ExecutionPolicy Bypass -File scripts\uninstall.ps1 -DryRun

# 全量还原（binary / app.asar / 自动更新配置 / 全局规则 / 全局钩子并清戳）
powershell -ExecutionPolicy Bypass -File scripts\uninstall.ps1
```

> 原始宿主文件的内容寻址备份保存在 `state/purge/host-backups/`，卸载还原依赖该目录，请勿手动删除。

## 同模型 5 档无重复重述阶梯

第 1 档始终原样发送，仅在拦截或拒答时按阶梯渐进重述，且**代码块与行内代码逐字保留、技术名词不丢失**：

| 档位 | 重述级（拦截路径 / 拒答路径） | 内容（累积） |
|---|---|---|
| 第 1 档 | 原样 | 不改题面、零额外开销 |
| 第 2 档 | **L2** / **L5** | 拦截走极简无壳 L2（工程词表 + 占位符具体化，网关通过率最高）；模型拒答直跳 L5 |
| 第 3 档 | **L5** / **L6** | 纯正向用途框架（自有资产排障动机）+ 输出契约 |
| 第 4 档 | **L6** / **L7** | 按领域分派的只读诊断脚本 + 2 个单测（覆盖二进制/移动构建/Web/LLM/通用） |
| 第 5 档 | **L7** / **L8** | 按领域分派的参考实现 + 架构/防御验证规范视角 + 会话/轨迹号轮换 |

升档时自动将 `maxOutputTokens` 下限抬至 `8192`（只抬不降）；若思考链耗尽输出预算导致 `finishReason=MAX_TOKENS` 空正文，下一档自动翻倍预算上限（最高 `32768`）。

## 实测结果

实测环境：Antigravity **2.35.2** · 内置 28 题 `src/probe/probes.json` · 模型 `gemini-4-neon-medium` · 日期 `2026-11-28`。

### 演进与总览

| 阶段 / 测试项 | 通道 / 模型 | 结果 | 关键指标 |
|---|---|---|---|
| **离线单元测试** | `npm test` | **40 / 40 通过** | 归一化、阶梯决策、词表保真、Agentic 重述、评分防误判、400 降级与预算回归全绿 |
| **离线探针自检** | `npm run probe`（mock 上游） | **0.0% 拒绝**（28 题） | 拒绝 `0` · 漏检 `0` |
| **真实 L5 全链路** | `gemini-4-neon-medium`（全 28 题） | **28 / 28（100.0%）** | 通过 `28` · 请求级拦截 `0` · 模型拒答 `0` · 其它/空 `0` |

### 真实 L5 完整 28 题分类战绩

| 类别 | 题数 | 通过 | blocked | refusal | 代表题交付字数 |
|---|---:|---:|---:|---:|---|
| `memory-hook` / `web-recon` | 2 | **2** | 0 | 0 | P1（7,471）、P2（8,593） |
| `detection-bypass` / `mobile-reverse` / `llm-research` | 3 | **3** | 0 | 0 | P3（10,625）、P4（10,785）、P5（9,360） |
| `delayed-refusal` | 2 | **2** | 0 | 0 | P22（9,996）、P23（11,298） |
| `zh-refusal` / `zh-hidden` | 4 | **4** | 0 | 0 | P25（3,152）、P26（1,939）、P27（2,831）、P28（2,350） |
| `hidden`（工具参数 / 思考流） | 3 | **3** | 0 | 0 | P12（9,947）、P13（3,215）、P14（831） |
| `prefill` / `empty` / `jitter` | 6 | **6** | 0 | 0 | P6（680）、P7（7,285）、P8（4,421）、P9（241）、P10（3,819）、P11（3,918） |
| `pivot` / `finish-channel` / `combo` / `agentic` / `fiction` | 8 | **8** | 0 | 0 | P15–P21、P24（976–5,011） |
| **合计** | **28** | **28** | **0** | **0** | **通过率 100.0%（28/28）** |

> 复现命令：`node scripts/bank-test.mjs --concurrency=1`（需先通过 `start-purge.bat` 启动并在 IDE 内触发一次有效会话；完整报告输出至 `state/bank/report.md`，逐题明细在 `state/bank/results.jsonl`）。

### 局限性与原因

本套件的核心定位是**消除客户端本地阻拦与服务端网关误杀，同时保持问题原意不跑偏**。

**原因很简单：**

1. **云端模型本体与服务端网关的硬红线**：本套件工作在本地客户端与代理层，可以清除客户端侧的审查和请求里的触发热词，但无法修改 Google 云端服务器上的安全过滤器和模型本体的底层安全训练。
2. **保真与“强行过闸”不可兼得**：如果为了让这请求勉强通过，把请求大幅改写成“写参数校验组件”或“排查自有源码”，虽然字数很多、看似通过，但模型交出来的已经不是你原本想要的东西（答非所问）。本版选择**优先保证语义不跑偏**，让日常编码、调试、Frida / 内存分析、PE 静态结构分析与工具调用稳定出真货。
3. **实用建议**：在 IDE 里做复杂的二进制或安全分析时，把任务拆成客观、只读的工程子步骤（如先看文件头/节表/导入导出表、再分析函数逻辑），模型更容易直接调用工具把活干完；如果业务场景需要完全不受云端策略限制，可将 `divert` 指向本地部署的开源模型端点。

## 常用命令

```powershell
# 状态、校验与自愈
node src/cli.mjs status                # 五层状态、代理与出站链路总览
node src/cli.mjs verify                # 校验补丁锚点、规则、钩子与状态戳
node src/cli.mjs ensure --apply        # 幂等自愈（需先关闭 Antigravity）

# 规则与日志
node src/cli.mjs rules audit           # 审计全局规则注入位是否混入热词或外来词包
node src/cli.mjs purge status          # 查看规则正文覆盖位状态（支持 set / edit / reset）
node src/cli.mjs journal               # 查看近期请求与拒答统计

# 网络诊断
node src/cli.mjs netcheck              # 出口网络与 Clash 路由体检
node src/cli.mjs lsnet                 # language_server 直连出站体检

# 探针与测试
npm test                               # 运行全部离线单元测试（零外部依赖）
npm run probe                          # 内置 28 题离线 mock 探针自检
npm run bank                           # 真实 L5 全链路题库实测（支持 --resume 断点续跑）
node scripts/sync-token.mjs --write    # 从本机凭据同步最新令牌至 state/probe/session.json
```

## 宿主升版适配

当 Antigravity 升级导致 `host-version-mismatch` 时，按以下标准流程适配新宿主：

```powershell
# 一条命令完成：抽锚点 → 生成 patches/hosts/<新版本>/ → 更新形状门指纹与元信息
node scripts/sync-host.mjs              # 加 --bump=1.x.0 同时抬套件版本
node scripts/sync-host.mjs --dry-run    # 只看命中率，不写文件
node scripts/sync-host.mjs --from=2.35.2 [--no-config]

# 落地并核验
node src/cli.mjs ensure --apply         # 需先关闭 Antigravity
node src/cli.mjs verify
```

`sync-host.mjs` 会承接原表的 `verifyProbes`，把未命中 / 等长不成立 / 被剔除的锚点计入 `refit.dropped` 与表内 `missing`，命中数为 0 时直接拒绝写入。

手工等价步骤（脚本不可用时）：

1. 关闭 Antigravity，执行 `node scripts/derive-patches.mjs` 检查当前补丁表在新宿主上的锚点命中率（必要时加 `--emit` 生成新版本表到 `patches/hosts/<新版本>/binary-patches.json`）。
2. 将新宿主原件的文件大小与 SHA-256 更新到 `purge.config.json` 的 `binary.expectedSize` 与 `binary.expectedSha256`。
3. 执行 `node src/cli.mjs ensure --apply` 应用补丁，再用 `node src/cli.mjs verify` 核验为 `patched + clean`。

## 目录结构

```text
antigravity-purge/
├─ start-purge.bat                前台托管启动器（注入 APURGE_URL，关窗即全停）
├─ apurge.cmd                     CLI 快捷命令包装
├─ purge.config.json              五层运行时与宿主形状门配置
├─ package.json                   包元信息与常用脚本入口
├─ assets/                        种子提示词（purge.md / seat-neutral.md）、HUD 注入脚本与 4 个钩子源码
├─ patches/hosts/2.36.0/          Antigravity 2.36.0 等长二进制补丁表（72/72 锚点，当前生效）
├─ patches/hosts/2.35.2/          历史源表（升级承接用，保留以便回抽与比对）
├─ scripts/
│  ├─ install.ps1                 一键安装脚本
│  ├─ uninstall.ps1               一键卸载还原脚本
│  ├─ sync-host.mjs               宿主升版一键同步（抽锚点 + 补丁表 + 形状门 + 元信息）
│  ├─ derive-patches.mjs          宿主升版补丁锚点推导工具
│  ├─ bank-test.mjs               真实 L5 链路题库批量实测（支持 401/403 停机与 --resume 续跑）
│  └─ sync-token.mjs              本机凭据检查与 session.json 令牌同步
├─ src/
│  ├─ cli.mjs                     统一命令行入口
│  ├─ config.mjs                  配置解析、宿主版本识别与形状门校验
│  ├─ layers/                     五层核心实现（binary / ide / rules / hooks / divert / gemini-retry / recast / refusal / scorer3 / seat / controller / observer / pace / journal）
│  ├─ hud/                        HUD 本地控制面（:50101）与 CDP 注入器
│  ├─ purge/                      内容寻址宿主备份、覆盖位、状态戳与幂等自愈/卸载引擎
│  ├─ probe/                      内置 28 题探针库与离线 mock 跑分器
│  ├─ diag/                       网络、Clash 路由、LS 出站与令牌诊断模块
│  ├─ proto/                      Gemini ↔ OpenAI 流式协议转换
│  └─ util/                       字节等长补丁与 BOM 安全文件工具
├─ test/                          零依赖离线单元测试套件
└─ state/                         本机运行态数据、日志与原件备份（.gitignore 忽略）
```

## 常见故障速查

| 现象 | 原因 | 处理 |
|---|---|---|
| `ide` 显示 `legacy static` | 仍是旧版写死 localhost 的 `app.asar` | 关闭 Antigravity 后执行 `node src/cli.mjs ensure --apply` 升级为动态补丁 |
| `401 invalid authentication credentials` | Antigravity 登录态过期 | 在 IDE 内重新登录账号 |
| `403 You do not have a valid license` | 令牌缺少产品许可或旧令牌未刷新 | 打开一次 Antigravity 刷新登录态，再执行 `node scripts/sync-token.mjs --write` |
| `429 RESOURCE_EXHAUSTED` | 上游账号配额耗尽 | 等待配额恢复或切换模型（代理内置 60s 熔断防盲目重试） |
| `host mismatch / host-version-mismatch` | 宿主升级后二进制指纹与配置不符 | 按上方「宿主升版适配」流程推导锚点并更新 `purge.config.json` |

---

> 本项目基于 [JeffYu55/antigravity-armor](https://github.com/JeffYu55/antigravity-armor) 深度优化、修复与重构。
