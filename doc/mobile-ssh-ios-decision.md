# 移动端 SSH：iOS 技术决策记录

状态：iOS App 采用 SwiftTerm 和 SwiftNIO SSH 原生直连。当前版本已接入主机管理、tmux 切换与历史回看，真机验收和发布独立进行。操作入口见 [手机 App 指南](mobile-app.md#ios-原生-ssh-工作区)。

记录日期：2026-10-30

## 2026-12-27 主机管理与终端会话

- 主机配置沿用原有 UserDefaults 记录。编辑和删除只按配置 ID 定位，地址相同的两条记录可以绑定不同密钥。删除主机不访问 Keychain，也不清除 Host Key。只有在私钥管理区单独确认删除私钥时，才解除各主机对它的引用。
- 登录时通过一次性的 OSC 标记获取该 PTY 的设备名，随后启动用户的登录 Shell。服务器拒绝 exec 请求时尝试原有 Shell 请求。tmux 管理需要 SSH 服务允许同一连接上创建额外的 session 通道，并能执行目标机上的 tmux 命令。
- 从普通 Shell 选择会话时，另开 PTY 运行 attach，保留原 Shell 的前台程序和本地历史。启动命令已经进入 tmux 时用原 PTY。只在确认终端设备、客户端 PID、tmux 服务端 PID、Session ID、创建时间和窗格后，才指定客户端切换或脱离。切换前等输入队列完成，切换后读取实际客户端状态。未确认时暂停输入并保留草稿。
- 列表和历史来自当前 SSH 主机的默认 tmux 服务。已绑定的 Bridge Session 仍通过独立的 API 校验。切换后重查新目标，丢弃旧的目录响应。文本和本地附件按会话分别保留在本次工作区内。
- SSH 的非交互命令可能没有 UTF-8 环境。列出客户端和校验客户端时均使用 `tmux -u`，避免制表符被转成下划线。读取历史前后都要核对客户端和窗格，目标发生变化就丢弃快照。
- 普通终端使用 SwiftTerm 的本地回滚。tmux 备用屏幕按需读取当前窗格的 `capture-pane` 输出，在独立的只读终端显示文本和 SGR 颜色。上滑进入后继续上滑向前翻行，下拉或点时钟进入时保留 SwiftTerm 的原生滚动。滚动只作用于本次快照，返回实时即释放快照。半屏中，终端内的手势优先于关闭工作区。

可从仓库根目录运行下面两组独立测试。测试使用临时偏好域和模拟输入队列，无需登录主机。

~~~sh
check_dir=$(mktemp -d)
swiftc ios/App/App/BridgeIOSSHProfileStore.swift ios/App/App/BridgeIOSSHTmuxClient.swift tests/ios-ssh-workspace.test.swift -o "$check_dir/workspace" && "$check_dir/workspace"
swiftc ios/App/App/BridgeIOSSHComposerSupport.swift tests/ios-ssh-composer.test.swift -o "$check_dir/composer" && "$check_dir/composer"
~~~

真机检查包括全屏和半屏手势、软键盘、持续输出、两台主机共享密钥、两个客户端共用会话，以及外部切换后发送前的目标核对。用独立测试主机和会话验证，不向实际任务窗格发送验收文字。

回看历史时可用连续输出的行号核对位置。

1. 让 SSH 非交互命令分别使用 `LC_ALL=C` 和 UTF-8 环境，在两个客户端连接同一测试会话。分别通过登录后自动连接和会话列表进入 tmux。
2. 在全屏和半屏内连续上滑，确认首行行号逐次减小。停手后新输出不应改变位置。下滑到底或点「返回实时」，确认看到了新的行号，未发送草稿仍在。
3. 下拉或点时钟进入时检查原生滚动。普通 Shell 的滚动和其他全屏程序的上滑都不应打开 tmux 历史。真正切换客户端或窗格后，用旧目标发起的读取必须失败。

## 2026-11-07/08 实施更新

原先“Android 优先、iOS 只记录决策”的结论已由用户最新需求覆盖。当前 iOS 工程新增 `BridgeConnectBotSSH` Capacitor 插件和 SwiftUI/UIKit 工作区，使用 SwiftTerm 渲染终端、SwiftNIO SSH 建立密码或未加密 Ed25519/ECDSA 私钥 SSH/PTY 连接，并与 Android 共用 React 入口、`openWorkspace`/`openTerminal`/`listOptions`/工作区可见性和关闭事件的接口形状。

已实现：

- 密码 SSH、交互式 PTY、终端输入输出、窗口 resize、连接后启动命令；
- 首次主机密钥确认，拒绝时不会继续 SSH 握手；显示稳定的 OpenSSH `SHA256:` 指纹，并按主机和端口持久保存已确认的主机密钥；
- 全屏与 `pageSheet` 半屏 presentation、关闭/恢复工作台、深浅主题同步；
- 主机非敏感配置保存，并保持 Android 兼容的列表响应形状。
- 从 Tmux 选中 Session 打开原生工作区时传递 `bridgeOrigin`、`sessionId`、`createdAt` 和预期 SSH 主机/端口；iOS 在实际 SSH 登录后补齐用户名，形成完整 `BridgeSshSessionContext`。目标变化会拒绝绑定，不自动切换或重试。
- 完整 context 可读取 Keychain 中的 Bridge token，调用 Session 列表与 `identity` API，并通过 `X-Bridge-Session-Created-At` 校验 `id/createdAt`；API 不可用时保留独立 SSH，但不会声称 API-first 已绑定。
- iOS 原生工作区支持从系统文件选择器导入未加密的 Ed25519/ECDSA 私钥，私钥材料与元数据分离保存到 `WhenUnlockedThisDeviceOnly` Keychain；已有 Web `keyId` 选择会复用原生公钥认证。RSA、加密私钥和私钥材料进入 WebView 仍明确拒绝。
- Composer 文本已增加 API-first 入口：服务端校验 `createdAt`、SSH 上下文和 Action Token，按 Session record + `idempotencyKey` 持久重放；iOS 原生 Composer 在 API 未绑定时才回退 SSH PTY，网络写入不确定时保留“结果未知”。
- SFTP transport layer 已固定到 `swift-nio-sftp` revision `748e88568638463370816dbaaaf9684237258501` 并通过当前 Xcode target 编译；当前已接入只读的一层 Session 文件列表，仍未接入预览、上传、下载、API/SFTP fallback 或真实主机验收。

当前明确未实现：加密/RSA 私钥、SFTP 预览/上传/下载/API fallback、Session API 的完整读写操作、Composer 附件删除/断点恢复和后台常驻 SSH 重连。它们不能从 Android 实现或本次源码检查推断为已完成。

`swift-nio-sftp` 当前没有正式 release/tag，因此工程锁定 commit 而不是 branch；后续发布前仍需评估受控 fork、许可证和上游维护状态。Composer 的文本 HTTP endpoint 和 iOS 附件选择/分块上传链路已接入；服务端附件记录现在可绑定设备、Session、createdAt 和 SSH 上下文，但断点恢复、删除和真实附件验收仍待完成。

上述 Session context 和 identity 校验是 API adapter 的第二阶段基础；后续 API 请求必须继续携带并校验完整上下文，不能只凭 Session ID 查询或写入。

当前 Xcode App target 锁定的依赖入口为 SwiftTerm `1.15.0`、swift-nio-ssh `0.13.0` 和 swift-nio `2.81.0`；依赖解析受网络和本机 SwiftPM 缓存影响，版本锁定不等于已经完成编译或真机验收。

## 原始结论（2026-10-30）

当前首版当时明确采用 Android 优先。Android 采用 ConnectBot `cbssh + termlib` 的原生 SSH/终端页面；React 只负责独立入口和连接配置；iOS 当时只记录候选方案、兼容性风险和跨平台协议边界。

本节是历史决策，不是当前实现状态的唯一依据。当前实现和验证状态以本文件顶部更新、源码、Xcode 工程和实际验收结果为准。

Android SSH 与现有 Web tmux Dashboard 是两条独立链路：

```text
现有 Web 路径：React/xterm → Bridge WebSocket/API → Bridge 主机上的 tmux
SSH 路径：     React 配置入口 → ConnectBot cbssh/termlib → Mac sshd → PTY → tmux attach
```

两条路径的终端传输不同：Web 通过 Bridge WebSocket 访问 Bridge 主机的 tmux；Android 原生通过 SSH 连接目标机的 `sshd` 和 PTY。Android 原生的账号/用量、Git、Session 管理、Session 文件和技能、Composer 附件优先使用当前配对 Bridge 的 Bearer/Action Token，符合安全回退条件时使用 SSH CLI 或 SFTP。原生终端输入和 Composer 消息仍走 SSH PTY；普通 SSH shell 没有 Session 时的文件、附件和技能使用 SSH/SFTP。SSH CLI 与 Web 也可能使用同一数据库。是否为同一主机及数据库取决于配置，不能从终端传输方式推断。Web 工作台和 Android 原生都长期保留，也都可以独立迭代。

## 历史决策：为什么 iOS 当时只记录决策

1. 用户已经确定首版 Android 优先。把 iOS 同时纳入实现会扩大原生传输、终端渲染、键盘、生命周期和真机验证范围，不能为 Android 首版提供必要收益。
2. 当前工程的 iOS 最低平台是 iOS 15；`ios/App/CapApp-SPM/Package.swift` 由 Capacitor CLI 管理，并明确标注不要手工修改。新增 Swift SSH 依赖前，必须先验证它与当前 Capacitor SPM 结构、Swift/Xcode 工具链和 iOS 15 的组合，而不是直接改受管理文件。
3. 候选库的主线平台声明并不稳定地对应当前工程：Citadel `0.9.2` 的包声明为 iOS 14，但当前主线 `Package.swift` 已声明 iOS 17。两者不能仅凭项目名称或旧版本经验互换，必须在目标工程中做实际解析、编译和真机验证。
4. iOS 还需要单独验证 Host Key 确认、Keychain 可用性、PTY/全屏终端、前后台切换、网络恢复和软键盘行为。当前没有这些验证结果，因此本轮只固化决策边界，不生成“兼容”或“可发布”的结论。

## 当前工程基线

- App 是 Capacitor + React/Vite，现有移动端页面复用 Web 工作台。
- 当前 tmux 页面在 `web/src/TmuxDashboard.tsx`，终端渲染使用 `@xterm/xterm`，传输逻辑在 `web/src/tmux-terminal-runtime.ts`。
- iOS 工程的 SPM 容器是 `ios/App/CapApp-SPM/Package.swift`，平台声明为 `.iOS(.v15)`，文件注释说明由 Capacitor CLI 管理。
- 现有 `BridgeCredentials` 是 Bridge 配对凭据能力；文档已规定 iOS Bridge 凭据使用 `WhenUnlockedThisDeviceOnly` Keychain。这个现有能力不等于 SSH 私钥、密码或 Host Key 已经接入，SSH 应使用独立命名空间和独立生命周期设计。
- 本轮不修改上述代码、依赖和受 Capacitor 管理的 SPM 文件。

相关源码与约定：

- [CapApp-SPM/Package.swift](../ios/App/CapApp-SPM/Package.swift#L4-L8)
- [手机 App 指南](mobile-app.md#L47-L71)
- [TmuxDashboard.tsx](../web/src/TmuxDashboard.tsx#L126-L126)
- [tmux-terminal-runtime.ts](../web/src/tmux-terminal-runtime.ts#L42-L44)

## iOS 候选方案

以下项目是后续评估候选，不代表已选型、已集成或已经通过当前工程验证。

| 候选 | 可参考内容 | 当前已知风险或待验证项 |
| --- | --- | --- |
| [SwiftTerm + Citadel 0.9.2](https://github.com/migueldeicaza/SwiftTerm) + [Citadel 0.9.2](https://github.com/orlandos-nl/Citadel/tree/0.9.2) | SwiftTerm 提供 Swift 侧 VT100/xterm 终端模拟器和 iOS 视图；Citadel 提供较高层的 Swift SSH API。 | `0.9.2` 的 `Package.swift` 声明 iOS 14，理论上与 iOS 15 平台下限不冲突，但仍需在当前 Xcode/Capacitor 工程中解析、编译并验证 SSH 交互、Host Key 和 PTY。它依赖的 SwiftNIO SSH 版本、Swift Crypto、C 目标和构建设置也不能从平台声明推断为可用。 |
| [SwiftTerm + swift-nio-ssh](https://github.com/apple/swift-nio-ssh) | SwiftTerm 官方资料说明其 iOS SSH 示例使用 SwiftNIO SSH；可以直接观察终端视图与 SSH channel 的连接方式。 | SwiftNIO SSH 官方定位是程序化 SSH 实现和构建块，不是开箱即用的生产客户端。认证、Host Key 策略、交互式 shell、PTY resize、错误映射和生命周期需要自行组合并测试；尚未验证与 iOS 15 及本工程 SPM 容器的组合。 |
| [SwiftTerm + libssh2](https://github.com/libssh2/libssh2) | libssh2 是 BSD-3-Clause 的 C SSH2 库，可作为跨语言协议层候选；SwiftTerm 负责终端模拟。 | 需要额外的 C/Swift 包装、构建和内存/线程边界；Host Key、认证、PTY、SFTP 和错误模型不能由“有 SSH2 库”这一事实直接推出。许可证、构建产物和 iOS 15 集成也需单独审查。 |

候选项目的上述描述仅依据其公开仓库、`README` 和包清单中的可见信息。候选库版本、平台声明和依赖关系会变化，真正实现前必须锁定版本并在本工程中复核。

## 未来必须保持的跨平台协议边界

Android 首版通过 native 页面实现这些边界，未来 iOS 只需选择自己的 native 页面或 React/xterm 页面，不应重新定义网络语义：

- SSH 连接输入包含主机、端口、用户名、认证方式和 Host Key 策略；Bridge API origin 可作为单独的业务上下文，不能替代 SSH 主机身份，也不应把 Bearer token、私钥或任意本地仓库路径混入 SSH 连接参数。
- 生命周期事件：连接中、需要确认 Host Key、需要认证、已认证、PTY 已建立、收到输出、连接关闭、连接错误。事件名称可以在 Android 实现时落成具体接口，但 iOS 不应依赖 Android 私有字段。
- 终端操作：发送字节、调整列数/行数、关闭连接。输出应保持字节/分块语义，不能把 ANSI 控制序列先转成 Web 文本再让另一端猜测终端状态。
- 远端目标：通过 SSH 登录 Mac 后，在明确的交互式 PTY 中执行或附加 tmux session。tmux session 的发现、选择和 attach 命令属于 SSH 端的交互流程，不等于 Bridge 的 Session API。
- 认证失败、Host Key 拒绝、网络中断、PTY 退出和用户主动断开必须是可区分的状态；不能用“WebSocket 断开”或“Bridge 离线”文案替代 SSH 状态。

这是一份接口边界，不是当前已存在的原生插件 API。实现时若需要调整事件名称或字段，应先更新此记录或对应设计，再分别验证 Android 和未来 iOS 的映射。

## 两条可选 UI 路线

### 路线 A：原生 SSH 页面

未来 iOS 可使用 SwiftUI/UIKit 页面、SwiftTerm 原生终端视图和原生 SSH 传输；Android 也可以采用原生终端组件。React 只负责入口、导航交接或完全不参与终端字节流。

优点是终端渲染、PTY 输出、输入法、滚动和平台生命周期在同一侧处理；代价是 Android/iOS 需要维护两套 Host 管理、键盘工具栏、状态和视觉适配。该路线不能因为候选库存在就视为已验证。

### 路线 B：React/xterm 页面

Android 原生 SSH 的终端输入、输出、滚动、选择和快捷键目前由 termlib 处理。Web tmux Dashboard 的 React/xterm 路径独立保留并继续面向 iPhone 等平台演进，不是 Android 原生的附属回退。旧的 React/xterm 直连 SSH 页面和 `BridgeSSH` 传输插件已移除；iOS 若未来实现直接 SSH 并复用 React/xterm，仍须单独验证 Native → Capacitor → WebView → xterm 的吞吐、背压、中文/宽字符、alternate screen、选择、滚动、软键盘和前后台恢复。

这两条路线共享的是 SSH 的逻辑状态和数据边界，不代表共用实现。现有 Web tmux Dashboard 继续保留，不因新增 SSH 页面而移除、替换或削弱。

## 安全和生命周期边界

### Host Key

- 首次连接必须有明确的 Host Key 展示和确认流程；不能默认“接受任何 Host Key”，也不能把指纹校验失败伪装成普通网络重试。
- 已按规范化主机和端口将已确认的 Host Key 保存在独立的 iOS `UserDefaults` 命名空间；相同密钥自动通过，密钥变化时阻断握手并显示差异提示，用户明确重新信任后才替换记录。
- Host Key 的确认记录与 Bridge 设备授权、Bridge Cookie、WebSocket 票据分离。

### Keychain

- iOS 未来的 SSH 密码、私钥和必要的私钥口令必须进入 Keychain，不得写入 `localStorage`、URL、日志或普通配置文件。
- 可参考当前 Bridge 凭据的 `WhenUnlockedThisDeviceOnly` 策略，但不能直接宣称它已经覆盖 SSH；SSH 凭据的账户、主机、设备迁移和锁屏行为需要单独验证。
- 私钥导入、删除、备份/迁移、Keychain 锁定期间的失败表现和日志脱敏都属于 iOS 实现验收项。

### PTY 与 tmux

- 交互式 SSH 必须以 PTY 语义承载终端，并支持列数/行数变化；`TERM`、颜色、全屏程序、中文宽字符和控制序列要以实测结果为准。
- tmux 用于承载断线后的工作状态；SSH 连接断开不应杀死 tmux session 或其中的 Codex/终端程序。
- SSH PTY 与现有 Bridge WebSocket 终端不是同一连接。不能将一条链路的重连、滚动或鉴权状态推断到另一条链路。

### 后台与重连

- iOS 后台不承诺维持一个长期交互式 SSH/PTY。进入后台时可暂停或关闭连接，回到前台后重新建立 SSH 并重新确认当前 session 状态。
- “后台重连”只表示前台恢复时的恢复策略，不表示后台持续执行、不表示系统推送，也不表示手机一直持有一个可写的远程终端。
- 重连后要重新处理网络、认证、Host Key 和 PTY 尺寸；tmux 负责保存远端工作状态，客户端负责恢复观察和输入。

### Mosh 与 SFTP

- Mosh 不在 Android 首版或本 iOS 决策的实现范围内。它涉及不同的传输、UDP/网络策略和服务器能力，不能作为 SSH 重连的简单替换。
- Android 原生 SSH 已实现完整 SFTP 文件和附件能力；iOS 当前已有 SFTP transport、只读一层文件列表和 Composer 附件分块上传，仍需补齐预览/下载/上传 UI、API/SFTP fallback、断点/失败行为和与现有 Session 文件页、App 附件流的边界。
- iOS 侧如引入 Mosh/SFTP，须单独验证 SSH、PTY、tmux 和文件操作；不能以候选库支持或 Android 现有实现作为 iOS 功能完成依据。

## iOS 开始实现前的验证门槛

后续要把第一阶段更新为可发布能力，至少需要形成以下证据：

1. 锁定候选库版本，并在当前 iOS 15 工程和实际 Xcode 工具链中完成依赖解析、编译和链接；不能直接修改由 Capacitor 管理的 `CapApp-SPM/Package.swift` 作为未经验证的接入手段。
2. 使用真实 Mac `sshd` 和 tmux 验证密码/密钥认证、首次/已知/变化 Host Key、PTY attach、resize、中文和全屏终端输出。
3. 验证网络切换、断线、前后台、锁屏/解锁和重新连接；确认 tmux 与 Codex 进程不会被客户端连接关闭误杀。
4. 验证私钥/密码/Host Key 的 Keychain 行为、删除和日志脱敏；检查没有凭据进入 URL、Bridge Web API 或普通 WebView 存储。
5. 若选择 React/xterm，补充 Native → Capacitor → WebView → xterm 的高吞吐、背压、alternate screen、触摸滚动、复制和软键盘证据；若选择原生页面，则补充原生终端渲染和交互证据。
6. 单独检查候选库许可证、传递依赖、平台下限、维护状态和发布包体影响。

在这些门槛完成前，iOS 原生直接 SSH 状态保持“已接入第一阶段、待编译/真机/安全验收”；现有 Web tmux 工作台继续维护和迭代。

## 参考资料

- 当前工程：[CapApp-SPM/Package.swift](../ios/App/CapApp-SPM/Package.swift)、[手机 App 指南](mobile-app.md)、[TmuxDashboard.tsx](../web/src/TmuxDashboard.tsx)、[tmux-terminal-runtime.ts](../web/src/tmux-terminal-runtime.ts)。
- [SwiftTerm](https://github.com/migueldeicaza/SwiftTerm)：Swift 终端模拟器；其公开说明包含 iOS 终端视图和 SSH 集成示例，但不因此证明已适配本工程。
- [Citadel 0.9.2 Package.swift](https://github.com/orlandos-nl/Citadel/blob/0.9.2/Package.swift)：记录版本的平台声明和依赖关系。
- [Citadel 当前主线 Package.swift](https://github.com/orlandos-nl/Citadel/blob/main/Package.swift)：记录主线 iOS 版本变化风险。
- [SwiftNIO SSH](https://github.com/apple/swift-nio-ssh)：程序化 SSH 构建块，不能直接当作完整移动端 SSH 客户端。
- [libssh2](https://github.com/libssh2/libssh2)：C 语言 SSH2 库候选；接入 iOS 需要单独处理包装、构建和安全边界。
