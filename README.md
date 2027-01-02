# Feishu Codex Bridge

一个个人维护的自托管开发工作台，把 Mac 上运行的 Codex 工作流连接到手机浏览器、手机 App 和飞书。

**主要场景：** Codex 在 MacBook 上通过 tmux 工作时，人离开电脑也可以用 iPhone 查看会话、追加提示，并继续检查结果。Codex 仍运行在自己的 Mac 上；Bridge 不提供云端执行环境。

本项目不是飞书或 OpenAI 的官方产品。作者已在自己的 MacBook 和 iPhone 场景中持续自用；其他人的网络、公司策略和安装环境需要自行验证。

## 能做什么

| 功能 | 用途 |
| --- | --- |
| Tmux Dashboard | 从手机或浏览器查看 Bridge 主机上已有的 tmux session，向选中的 Codex session 发送消息，并浏览该 session 工作目录中的文件；可用 `tmux-resurrect` + `tmux-continuum` 按 Session 保存、挂起，并在重启后通过 CLI 手动恢复。 |
| 工作台 | 在 `/personal` 查看最近会话、进入[Session 管理（试用）](doc/session-manager-plan.md)、切换到共享空间或 App 管理。Session 管理可筛选「需要我」，向前台 Codex 发送消息和附件、跟随回复、展开执行记录、处理已识别的提问与审批，并在对话、实时终端输出及概览间切换。手选历史只供查阅，原 Tmux 入口保持不变。工作台也支持处理邮件和个人跟进。可按来源启用 Codex CLI 分析。详见[连接邮箱与使用说明](doc/personal-agent-workbench-assessment-2026-12-20.md)。 |
| 飞书 Direct | 从飞书提交文字、图片或文件任务，查看执行状态、续问或取消任务。 |
| Web Task Desk | 从浏览器为已登记项目创建 Codex 任务，查看运行记录、附加文件、续问和处理支持的重试/审核操作。 |
| 远程桌面 | 使用已配对的浏览器或手机 App 连接 Bridge 主机的屏幕共享；使用前需在 Mac 上启用并配置屏幕共享。详见[远程桌面指南](doc/remote-desktop.md)。 |
| Codex 用量 | 在「系统管理 → Codex 用量」查看账号额度与每日用量，切换到「用量汇总」可查看本机外部模型的累计 Token，展开模型可按 Home 查看会话与子任务。 |
| Codex History | 搜索不同 Codex home 的会话；当前列表优先只读查询 Codex state SQLite，找不到兼容数据表时回退 app-server，详情通过 app-server 读取。普通续聊使用 Codex SDK，交互审批模式使用 app-server。 |
| 本机 Demo | 从统一目录发现并打开 Bridge 主机上运行的本地模型/实验 Demo；入口通过 Bridge 代理，不要求手机直连 Demo 的 Python 端口。 |
| 上传下载 | 系统管理 → 上传下载，支持多选上传、进度、取消和同名自动编号；也可提交链接，由 Mac 通过配置的 VPN/HTTP/SOCKS 代理预览或下载。文件保存到 `~/Downloads`。 |
| 共享空间 | 已配对设备双向共享文字、链接与附件，离线后恢复同步；支持 WebRTC 直连和独立 TURN 中继配置。详见[共享空间说明](doc/shared-space.md)。 |
| 主机进程 | 系统管理 → 主机进程，查看 Bridge 主机的 CPU、内存和进程占用，按 CPU、macOS 系统内存或 RSS 排序并查看进程详情；确认后可向单个进程发送 SIGKILL（kill -9）；仅在页面处于前台时刷新。 |
| 设备与运维 | 配对和撤销浏览器设备，查看运行状态；每天凌晨 1 点自动备份 SQLite，也可手动创建、校验和恢复。 |

Tmux Dashboard 默认通过 Composer 给选中的 Codex session 发送消息；需要执行 Shell 命令或操作全屏终端程序时，可以显式开启“终端输入”模式，让 xterm 按键直接进入当前 tmux session。两种输入入口彼此独立。它连接的是 Bridge 主机上的 tmux，不会进入 pane 里可能通过 SSH 登录的另一台机器。

在 Session 详情顶部点[项目待办](doc/project-todos.md)清单图标，可以记录任务结束后需要跟进的事项。相同工作目录的 Session 共享一份清单，角标显示未完成数量。待办保存在 Bridge 的 SQLite 中，结束 Session 后仍可从同目录的新 Session 查看。

Session 列表顶部的“Codex 进程管理”显示 Bridge 主机当前用户的 Codex 进程、内存、运行时间和可识别的 tmux 归属；打开面板时每 20 秒刷新一次，也可手动刷新。macOS 优先显示系统内存占用，并可按需查看堆分类、压缩或换出及历史峰值；读取失败时显示 RSS，口径不同，不应直接相加。内存分类不能单独证明泄漏或确定具体数据来源。

可定位的前台 tmux Codex 支持确认后向单个 PID 发送 SIGTERM；操作前重新核对进程和 pane 身份，不自动结束其他进程或升级为强制结束。退出不一定代表子进程已停止，也可能关闭直接运行 Codex 的 pane。app-server、Codex App 和无法可靠归属的进程只读展示；忙闲状态未知，系统不会自动结束进程。Session 的“挂起”仍会停止整个 Session，其快照恢复边界与进程结束不同。

tmux 快照安装与进程恢复白名单见 [tmux Session 快照说明](doc/tmux-resurrect.md)。

## 工作方式

```mermaid
flowchart LR
    Phone["iPhone Safari"] -->|"配对后的网页请求"| Web["Bridge Web"]
    Web -->|"读取输出 / 发送消息"| Tmux["Bridge 主机上的 tmux session"]
    Tmux --> CodexCLI["session 中运行的 Codex"]

    Feishu["Feishu"] --> Direct["Direct 运行时"]
    Direct --> DirectState["Direct 独立任务状态"]
    DirectState --> CodexSDK["Codex SDK"]
    CodexSDK --> DirectState
    DirectState --> Outbox["outbox 更新消息或卡片"]
    Outbox --> Feishu

    Browser["Web Task Desk"] --> Dispatcher["Dispatcher 与 worker"]
    Dispatcher --> WebState["Web 独立任务状态"]
    WebState --> CodexSDK
    CodexSDK --> WebState
    WebState --> Browser
```

手机接续 tmux、飞书 Direct 和 Web Task Desk 是不同入口。Direct 与 Web 任务保留各自的状态流程；图中的 Codex SDK 表示它们使用同一 SDK 执行器类型，不表示任务记录合并。Codex History 列表当前优先只读查询 Codex state SQLite，找不到兼容数据表时回退 app-server；详情通过 app-server 读取，普通续聊通过 Codex SDK，交互审批模式通过 app-server 继续会话。

当前 History 列表直查依赖 Codex 内部数据库结构，与项目仅通过 app-server 访问历史的约定存在待解决的实现偏差。

`/system-management/usage?tab=summary` 单独请求 `GET /api/codex/usage-summary`。汇总通过 app-server 分页查找各 Home 的本地外部模型会话（含归档），按 thread ID 去重，按会话记录的服务商和模型分组。适用于启动时指定服务商和模型、同一会话内固定模型的用法。累计值只计输入与输出，缓存命中已包含在输入中。该视图和 `/api/codex/usage` 的账号日统计各自独立，无法据此推算平台套餐余量。

「每日消耗」按北京时间、服务商（`model_provider`）和模型汇总，点击日期可查看当天明细。总量达到 1 万或 1 亿时自动换算单位，勾选「精确值」可查看整数。跨天会话按每轮结束日期归属，使用每日最后一轮的累计值相减。无法核对日期的用量只计入累计，图表仅展示有记录的日期。

打开或刷新汇总时，Bridge 把会话累计与每日计数一并保存到 `bridge.db` 的 `codex_external_usage_snapshots` 和 `codex_external_usage_daily`。未变化的记录在重启后可复用，即使部分用量暂时无法归日；这些用量仍计入累计，等会话文件发生变更时再尝试恢复日期。对于新会话或有变更的会话，仅在私有临时目录内将文件副本交给 Codex 回放。跨天分界通过副本上的 `thread/fork` 读取，完成后删除临时目录。会话被占用、暂时不可读或已不在列表时，已登记 Home 的既有用量会标成历史记录继续计入。分叉会话和没有有效记录的会话不计入。

## 使用前提

- 一台运行 Bridge、Codex 和 tmux 的主机。tmux Dashboard 连接这台主机上已有的 session。
- Codex CLI/App 已登录并可正常使用。
- iPhone 或其他浏览器能够访问 Bridge。主机和服务需要在使用期间保持运行。
- 若要从飞书提交任务，还需要配置自己的飞书应用和 Direct 运行时；手机 Dashboard 本身不要求把飞书任务入口作为同一条流程。

## 安装与首次使用

### 从源码安装

需要 Bun 1.4.2 或更高版本。进入项目目录后运行：

```bash
bun install
bun link --global
feishu-codex-bridge install
```

安装器会检查 Codex CLI 并引导初始化配置。使用飞书 Direct 时，选择原生直连模式（feishu-sqlite-codex），并通过本机环境或安装器配置飞书凭据；不要把 App Secret 提交到仓库。

### 使用 Portable 包

没有单独安装 Bun 时，可使用项目发布的 Portable 包。在 macOS 上运行包内的 `install.command`，并按安装器提示完成配置。请根据发布页中的说明选择适用架构。

### 从 iPhone 打开 Dashboard

1. 在 Mac 上启动 Bridge，并确认 Tmux Dashboard 可用。若手机需要通过局域网访问，先按下方说明显式启用 LAN 监听。
2. 在 Mac 上运行 `feishu-codex-bridge web:pair`，按命令提示完成浏览器配对。
3. 在 iPhone Safari 打开配对时显示的 Bridge 地址，并进入 `/tmux-dashboard`。

配对后可在 `/demos` 启动或打开本机实验页面。页面通过 `/api/local-demos` 获取入口配置，当前包括 AI Infra 学习台、LLaDA 语音通话、食物实体与语义搜索、三餐有谱、食物拍照识别、食量实验室、OpenAI CLIP 食物检索、码良管理后台和 SQLite-vec 索引管理。Bridge 使用固定代理目标，启动按钮只允许执行登记的本机脚本，不接受浏览器传入的任意命令。

[LLaDA 语音通话](doc/llada-live-voice-demo-2027-01-02.md)通过 `/api/local-demos/llada-live/` 访问 Mac 上的语音模型。在手机上可直接试听问答、中途改口和任务预览。使用麦克风请通过设备信任的 HTTPS 打开。推理服务仅监听 `127.0.0.1:18884`，同一时间支持一通电话，任务仅预览。

各 Demo 需要单独安装。食量实验室通过 `/api/local-demos/food-photo-flywheel/` 访问本机 `127.0.0.1:43130`，已运行时可直接打开，未运行时由 Bridge 调用 Demo 根目录下的 `food-photo-flywheel/start.sh`。Demo 根目录默认为同级 `ai_work/demo`，可用 `FEISHU_CODEX_DEMO_ROOT` 指定。AI Infra 默认查找同级 `ai-infra-learning-app` checkout，也可通过 `FEISHU_CODEX_AI_INFRA_ROOT` 指定路径。

码良管理后台的入口为 `/api/local-demos/godspen-go/`。Bridge 检查本机管理台 `127.0.0.1:8567/login.html` 和 Go API `127.0.0.1:7051/healthy/liveness`，两者就绪后可点击「打开 Demo」。如需启动，请在同级 `boohee/godspen-go` 目录手动运行 `make dev`，再点击「检查状态」。该命令会结束占用开发端口的进程，Bridge 不会代为执行。

通过 Demo 访问仍需码良账号。开发环境的 Casdoor 回调指向浏览器所在设备的 `localhost:7051`，通过 Bridge 首次进入时请使用账号、密码和验证码登录。管理台脚本、分包与 API 请求使用同一 Demo 前缀，登录 Cookie 仅发往该前缀下的 `api/`。

配对后进入“系统管理 → 上传下载”（`/system-management/uploads`），可上传本地文件或切换到“链接下载”预览与下载链接；旧 `/link-tools` 地址会跳转到链接下载标签。链接只处理 `http://` 和 `https://`，预览限制为图片、PDF 和文本类内容；HTML 以安全文本显示，不执行远程脚本。下载由 Mac 保存到 `~/Downloads`，优先使用 `codex.env.HTTP_PROXY/HTTPS_PROXY`，未配置时沿用 Bridge 进程的网络环境。

文件上传使用可恢复的分块流：浏览器和 Composer 默认使用最多 3 个并发的 8 MiB 分片，服务端分别写入临时分片并在完成时按序合并；旧客户端仍可使用单 offset 分块协议。客户端会重试已提交但响应丢失的分片，并在完成接口超时后查询结果。Composer 会显示读取、上传、分块确认和保存阶段，上传失败会保留草稿并给出错误；这条链路不使用单请求 35 MiB 缓冲。

“上传下载”页面的上传队列由全局上传管理器持有，切换任务、History 或系统管理页面不会卸载或取消任务；完成后会显示全局提示，并在浏览器已授权通知时发送系统通知。

Bridge 的生产服务默认只监听本机回环地址。若确实需要从局域网访问，必须显式启用 LAN 监听（`FEISHU_CODEX_BRIDGE_LAN_BIND=1`），同时仍需配对认证。不要将服务直接暴露到公网；按所在组织的网络和安全要求配置访问。

### Android / iOS App

App 使用 Capacitor，复用现有 React 工作台，并把页面资源放进安装包。手机配对后远程访问 Mac 上的 Bridge；Codex、tmux 和仓库继续在 Mac 上运行。

```bash
bun run mobile:doctor
bun run mobile:build
bun run mobile:open:ios
# 或 bun run mobile:open:android
```

`mobile:build` 构建手机前端并同步两个原生工程，不会生成 APK 或 IPA。iOS 使用完整 Xcode 26+；模拟器编译、真机安装和 IPA 分发的签名要求不同。Android 要求 JDK 21、compile SDK 37.2，最低支持 Android 8（API 26），target SDK 为 36。`mobile:doctor` 当前检查的是 SDK Platform 36，不能代替 compile SDK 37.2 的构建检查。Android App 检测到可用更新时可提示安装，也可以从连接页手动下载 APK；iOS 另有需要签名和 HTTPS 的 OTA 安装入口。首次连接、文件分享、扫码配对、App 更新、凭据存储和构建步骤见 [手机 App 指南](doc/mobile-app.md)。模拟器编译、已签名安装包、真机安装和真机功能验证是不同阶段，需分别确认。

如果 GitHub 依赖下载需要本机代理，可在当前 shell 中运行 `HTTP_PROXY=http://127.0.0.1:7897 HTTPS_PROXY=http://127.0.0.1:7897 bun run mobile:ios:resolve`。该命令只继承并镜像代理变量，不把本机代理地址写入仓库；解析完成后再运行 `bun run mobile:open:ios`。

Android 原生 SSH 使用 ConnectBot/termlib；iOS 原生 SSH 工作区使用 SwiftTerm + SwiftNIO SSH，支持密码或未加密 Ed25519/ECDSA 私钥认证、主机密钥确认、PTY/resize、主机配置保存和全屏/半屏入口。iOS Composer 将内容写入当前 SSH 终端，附件经 SFTP 上传到该 SSH 主机；多行内容和附件需要终端启用括号粘贴模式。iOS 已有通过 SFTP 读取绑定 Session 根目录列表的入口；完整文件操作及真实设备验收仍需跟进。Web tmux 工作台继续保留。

## 数据与安全边界

- 配对会话保护受保护的网页和 API；设备可以在配对管理页撤销。
- 数据库、任务状态和 Bridge 管理的附件保存在运行 Bridge 的主机上。
- 飞书任务内容会经过飞书服务；Codex 提示和附件会按当前 Codex 配置发送给相应服务处理。因此，自托管不等于离线或所有数据都只在本机流转。
- 处理公司代码前，先确认公司关于 Codex、飞书、网络访问和数据分类的要求。
- Composer 只把消息发给选中的 Codex session；“终端输入”模式会把原始按键直接发给当前 tmux PTY。服务端按 session 工作目录确定文件页根目录，并校验文件路径。

数据备份仅保存 Bridge SQLite 数据库及校验清单，不复制附件或其他文件。服务运行期间按主机时区每天 01:00 创建带时间戳的系统定时备份；备份成功后按日期清理 3 天前的定时备份，始终保留最近 3 个成功副本，手动备份保留。主机休眠或服务停机后，在当日 01:00 之后恢复运行会补做当日备份。新旧备份均只恢复数据库到全新目录，保留库内原有附件路径。命令与使用边界见[备份说明](doc/phase-one-checklist.md#命令与使用边界)。

## 可选运行模式

新安装或首次接入飞书任务时，优先使用原生 Direct 模式（`feishu-sqlite-codex`）。已有 AAMP + Relay 部署仍可继续使用 `aamp-relay`；它是兼容现有环境的可选路径，不是手机 Dashboard、Web Task Desk 或 Codex History 的前置条件。不要让同一个飞书 Bot 同时连接两个运行时。

## 开发与资料

```bash
bun run typecheck
bun run test
bun run build
```

开发环境可用 `bun run dev:start`、`bun run dev:status` 和 `bun run dev:stop` 管理 17310 API 与 5173 Vite。开发 API 保留 Bun `--watch`，由外层监督器统计重载并在默认 100 次后择空轮换；启动前可用 `FEISHU_CODEX_BRIDGE_DEV_MAX_RELOADS=100` 调整次数。阈值在启动监督器时读取，已运行的旧 watcher 需要下一次开发服务重启后才使用新机制。

轮换前会等待 Task Desk、Codex 历史续聊、未完成上传、Demo 和其他受影响的子进程结束，阻止新请求进入短暂关闭窗口；tmux session 不会被结束，但网页连接需要重连。监督器会对 watcher 意外退出做退避重启，并在持续健康检查失败时请求安全轮换；如果 API 无法确认安全关闭，它不会强杀正在运行的进程。共享数据库中存在其他实例或无法确认归属的活动任务时，自动启动会等待，避免把它们误判为中断；需要检查并处理遗留状态后才会继续。上述机制只用于开发 API，不控制安装版 7310 服务。

- [功能路线图](doc/product-review-roadmap.md)
- [独立 Session 管理页试用方案](doc/session-manager-plan.md)
- [阶段交付与验证记录](doc/phase-one-checklist.md)
- [浏览器验收清单](doc/browser-smoke-checklist.md)
- [内部演示资料](doc/internal-pilot/README.md)
- [变更记录](CHANGELOG.md)
