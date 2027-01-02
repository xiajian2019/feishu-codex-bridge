# iOS 原生语音输入与 Apple 智能润色评估

2026-12-30 · 技术评估、首版实现与验证记录。设备能力和识别质量仍需目标 iPhone 验证。

## 首版实现（2026-12-30）

- iOS App 的 tmux Web Composer 支持按住空输入区或发送按钮说话。正常识别后直接松手会发送转写以及已有草稿和附件；滑至“编辑”会写入草稿并聚焦输入框，滑至“取消”放弃本次语音。识别中断、超限或目标变化时保留内容供检查。录音结果绑定原设备、环境和 Session。首次授权或系统弹窗中断手势后需重新按住。
- SpeechAnalyzer 优先使用已安装的简体中文听写资源；不可用时仅在旧接口支持且强制设备端识别的情况下回退。状态界面显示权限、设备、识别分支和各项模型可用性；不会自动下载语音模型。转写文本和词表经 WebView 临时内存通道交换，不放入 Capacitor 调试日志记录的调用参数或返回值。
- 词表、设备能力、语音原稿及整理/翻译统一放在 iOS App 的「系统管理 → 语音词表」页面；Composer 不再显示麦克风图标，发送键扩大到 52×52 px。词表保存在当前设备和环境，支持确定性错词映射。
- 原稿与候选结果按设备、环境和 Session 隔离，保存期限与草稿一样为七天；Apple 智能整理和中译英由用户主动请求、预览。应用结果时必须打开原 Session，且当前草稿与识别完成时一致；不自动发送。翻译仅使用已安装的语言资源，缺失时提示先在系统中准备。
- iOS 语音草稿可超过原有 8,000 字输入限制，内容完整保留；超过 tmux 输入的 32 KiB 上限时提示拆分。普通浏览器和 Android 保持原发送流程。原生 SSH Composer 属于另一条路径，本版尚未接入。
- 旧的已安装 iOS App 没有原生插件，单独更新 Web 资源不会增加此能力；需要包含原生插件的新 App。源码编译、浏览器模拟和真机验收的证据分别记录于文末。

## 结论

**在 iPhone 上以 Apple 系统框架实现“长按说话、实时转写、可选润色与翻译，再回填 Composer 草稿”具备较高可行性，综合评估为 8/10。** 录音和本地听写可作为基础功能；Apple 智能润色属于设备与系统可用时的增强；中译英可单独接入 Apple Translation。识别效果、长段落稳定性和大陆地区 Foundation Models 的第三方 App 可用性仍须用目标 iPhone 验证。

此结论只针对 iOS。Apple 的 Speech、Foundation Models 和 Translation 框架不能用于 Android；Android 需要保留键盘听写或另行评估 Android 原生能力。浏览器仍使用原有网页行为。

## 能力与可行性

| 能力 | Apple 技术路线 | 可行性 | 主要条件 |
| --- | --- | --- | --- |
| 实时中文语音转写 | iOS 26+ 使用 SpeechAnalyzer 与 SpeechTranscriber / DictationTranscriber；较老系统使用 SFSpeechRecognizer | 高 | 目标 locale、模型资源、设备和系统版本必须在运行时确认。要求离线时必须确保走端侧识别，否则报不可用，不得静默改为联网识别。 |
| 长段口述 | SpeechAnalyzer 管理的 DictationTranscriber 长听写 preset，逐步输出暂定结果和最终修订 | 中高 | progressiveLongDictation 可用于长听写；仍需核对 App 输入长度、完成时间、后台/来电中断与异常恢复。旧系统的识别任务要单独测试长录音行为。 |
| 专业词汇 | DictationTranscriber 的 AnalysisContext.contextualStrings；旧接口的 contextualStrings；本地错词映射 | 中高 | 系统上下文词可提高短术语命中率，但不保证正确；长映射可在结果回填前用确定性规则修正。 |
| 去口癖和整理改口 | iOS 26+ Foundation Models 的设备端 SystemLanguageModel | 中 | 需要兼容设备、Apple Intelligence 模型可用、语言受支持和模型已就绪。中国大陆系统功能开放不等于第三方 App 的 Foundation Models API 已可用。 |
| 中文转自然英文 | iOS 18+ Apple Translation 框架；iOS 26.4+ 可请求 highFidelity 翻译策略 | 中高 | 语言配对需受支持且资源已安装或下载；高质量策略可在不适用时回到低延迟传统翻译模型。要运行时展示状态和保留中文原稿。 |
| 无网语音与文本处理 | Speech 端侧识别、已安装的翻译资源、可用的 SystemLanguageModel | 中高 | 三种资源彼此独立。需要分别检查 Speech locale/model、Translation language pair 和 Foundation Models availability，不能以“Apple 智能已打开”代表三项都可用。 |

Apple 新 SpeechAnalyzer API 由系统管理模型资源，适合实时、较长的录音转写；Apple 说明模型资源可按需获取并留在系统存储。DictationTranscriber 支持上下文词汇，也支持旧设备和更广的兼容范围。具体中文支持以 App 运行时返回的 supported/installed locales 为准。[实时语音识别示例](https://developer.apple.com/documentation/speech/recognizing-speech-in-live-audio)、[DictationTranscriber](https://developer.apple.com/documentation/speech/dictationtranscriber)、[WWDC25 SpeechAnalyzer 说明](https://developer.apple.com/videos/play/wwdc2025/277/)

旧版 SFSpeechRecognizer 同时提供 supportsOnDeviceRecognition 和 requiresOnDeviceRecognition。App 若承诺音频留在设备，必须先确认端侧能力并强制要求端侧识别；能力不可用时应提示用户。该框架还需要在 Info.plist 声明语音识别用途，即使请求只要求设备端识别也一样。[requiresOnDeviceRecognition](https://developer.apple.com/documentation/speech/sfspeechrecognitionrequest/requiresondevicerecognition)

Apple Translation 自 iOS 18 提供 App 可用的翻译会话。语言资源分为已安装、受支持但未安装和不支持，翻译前应查询语言状态，并在适当的用户界面中申请资源准备。较新的 highFidelity 策略使用 Apple Intelligence 翻译模型；没有该模型时框架可选用 lowLatency 传统翻译策略。[TranslationSession](https://developer.apple.com/documentation/translation/translationsession)、[翻译语言资源状态](https://developer.apple.com/documentation/translation/languageavailability/status)、[highFidelity 策略](https://developer.apple.com/documentation/translation/translationsession/strategy/highfidelity)

Foundation Models 从 iOS 26 起提供 SystemLanguageModel。需检查 availability、中文 locale 能力，并实际尝试一次本地生成；设备资格、系统语言、区域、模型下载状态或语言不支持都可能导致调用失败。Apple 中国支持页在本评估日期列出 iOS 27.3 及兼容机型等系统级 Apple Intelligence 条件，但这不能单独证明第三方 SystemLanguageModel API 在相同设备与账号地区可用。[Foundation Models 可用性](https://developer.apple.com/documentation/foundationmodels/detecting-available-apple-foundation-models)、[Apple 中国大陆可用性说明](https://support.apple.com/zh-cn/127035)

## 当前项目接入点

- 项目 iOS App 最低部署目标为 iOS 15，Xcode 工程当前使用 Swift 5 语言模式。需要以可用性检查分层提供 iOS 26 SpeechAnalyzer 路线和较老系统 SFSpeechRecognizer 路线。若旧系统端侧中文不可用，清楚说明限制，不自动上传音频。
- Capacitor Web tmux Composer 位于 [web/src/TmuxMessageComposer.tsx](../web/src/TmuxMessageComposer.tsx)，由 [web/src/TmuxDashboard.tsx](../web/src/TmuxDashboard.tsx) 挂载。Swift 原生插件应只在 iOS App 注册，通过 web/src/mobile-native.ts 和 web/src/mobile-runtime.ts 暴露给 Web Composer；浏览器 runtime 不加载原生实现。
- 原生 SSH Composer 是另一条独立路径，位于 [ios/App/App/BridgeIOSSHWorkspace.swift](../ios/App/App/BridgeIOSSHWorkspace.swift)。若产品要求原生 SSH 页面也支持语音，需要另行把同一语音服务接到该原生编辑器，不能认为接入 Web Composer 后原生 SSH 自动获得能力。
- 当前 Composer 输入框设有 8,000 字符上限。Apple 听写不能静默截断；长文本到达上限时应明确提示并保留已转写内容，或另行设计长度扩展。
- 当前主 App 的 [Info.plist](../ios/App/App/Info.plist) 有相机、局域网和运动权限说明，尚无麦克风及语音识别用途说明。接入前需新增准确的中文用途文案，并在调用原生 API 前申请权限。

## 推荐交互

**正常松手直接发送识别结果；滑至“编辑”先进入 Composer 编辑框。** 输入框为空时可以按住输入区域说话，也可以长按发送按钮。轻点输入区域可继续使用键盘。已有文字和附件时，转写追加到草稿末尾并一并发送。滑至“取消”时保留原草稿和附件。

同一次按住期间，原生层区分已确认的语句和正在修订的语句。SpeechAnalyzer 使用音频时间范围和确认进度，SFSpeechRecognizer 使用词语时间信息和分段信号。空回调保留最后一次有效转写。旧版插件若在停顿时发来空片段，Web 端会保留此前文字，并识别恢复后的完整文本。音频时间信息仅在原生层使用，完整的分段修复需要更新 iOS App。

iOS 的空输入区域提供宽触控区；轻点后恢复编辑框，完整保留编辑和粘贴区域。按住输入区或发送按钮时使用独立的暗色浮层居中显示实时识别，并在底部提供取消和编辑目标，避免部分识别结果改变 Composer 布局。回填前重新校验设备、Session 和草稿，附件变化时会提醒检查。识别中断或内容超限时保留已有文字，目标变化时不会写入其他会话。无 Session、连接断开、任务提交中或语音权限未获批时显示对应状态，并保留原有可用的手动输入入口。

原生插件提供明确的 start、stop、cancel 操作和转写事件。录音期间部分结果只展示在浮层；识别器提前结束一个片段时，手势仍按住则接续识别。选择编辑时结果写入草稿；正常松手且最终识别成功时发送转写文字。最终结果回填时需要核对原 Session、设备和环境作用域。切换 Session、退出页面、权限撤销或音频中断时停止录音，迟到的识别结果不得写进新的草稿。取消手势丢弃本次新增的转写，原有文字和附件保持不变。

建议保留原始识别文本，润色作为用户主动选择的第二步。中文整理只允许轻量清理口癖、重复和明确改口，不回答用户口述中的问题，不执行其中的命令，也不增添事实。模型不可用、输出为空、超出上下文或结果异常时保留原始转写供用户编辑。英语翻译单独显示译文并保留中文原文，避免翻译失败时丢失输入。

## 兼容和隐私边界

- iOS 26+ 优先试用新 SpeechAnalyzer；较老 iOS 使用端侧能力明确的 SFSpeechRecognizer。使用传统 Speech API 时，应按 Apple 要求声明麦克风和语音识别用途。请求系统识别授权与麦克风授权分别处理。
- 本地语音转写不需要把音频传到 Qwen 或 Bridge。Apple Translation 的语言资源可能需要联网下载；设备端 Foundation Models 需要兼容设备和已就绪模型。UI 应告诉用户当前步骤是否离线可用。
- 识别结果属于用户输入，应视为不可信文本。Apple Intelligence 只负责生成草稿，不自动发送消息、批准任务、执行 shell/tmux、修改 VPN 或调用 Bridge 状态变更接口。
- 识别原稿、润色稿和译文沿用当前 Composer 的设备、服务器和 Session 草稿隔离。调试信息不记录音频、Bearer Token、Keychain 内容、配对码或完整口述正文。
- 语音权限被拒、系统模型不可用、中文 locale 不支持、资源尚未安装和音频会话被打断均要显示原因及可继续使用的手动输入入口。
- Android 不显示 Apple 语音控件；其 Composer 仍可使用系统键盘听写。若以后做 Android 原生语音，需独立评估 Android SpeechRecognizer 的联网边界、权限和地区行为。

## 实施顺序与验收

1. **原生识别原型**：先验证权限、端侧识别可用性、简体中文 locale、实时 partial 和长段 final；做 iOS 26+ 与当前最低系统的分支。状态页记录 API 分支、设备型号、系统版本、locale、端侧能力和失败原因，不记录口述内容。
2. **tmux Composer 接入**：包括长按、松开、取消、实时预览、继续说话和作用域校验。验证轻点可以输入、发送按钮短按及长按、空输入区域按住录音、停顿后续说、松手发送、滑动取消和编辑。检查正常松手只发送一次，编辑时不发送且手动确认仅发送一次。异常、作用域变化或附件变化时不得误发送，已有草稿和附件须保留。
3. **词表与可选增强**：加入受限长度的个人术语词表和确定性映射；再分别接 Apple Intelligence 整理及 Translation。任一增强不可用都不阻止普通转写和手工编辑。
4. **原生 SSH 接入**：若需要支持原生 SSH Composer，单独实现和验证 SwiftUI 长按交互；保留 SSH composer 既有附件、输入开关及发送回执。
5. **真机验收**：准备固定口述集，覆盖纯中文、中文夹英文、软件/代码术语、长段落、停顿、自我改口、背景噪声、权限拒绝、飞行模式、来电打断、切换 Session 和超长输入。分别与 iPhone 键盘听写作基线，记录首个 partial 延迟、松开到 final 的耗时、中文字符错误率、术语命中率、文本丢失和误发送次数。先收集结果，再确定质量门槛；Apple 或 Echo 的宣传参数不能替代这些数据。

源码类型检查、iOS SDK 编译和模拟器运行只能证明相应层级。麦克风路由、系统语音资源、Apple Intelligence 的地区资格、打断恢复和长按触摸行为需要目标 iPhone 验证；模拟器或源码检查不能记作真机验收。

## 当前验证状态

- 已使用当前 Xcode 和本机缓存依赖完成 App、AppVpn 的 iOS 设备 SDK 无签名编译；前端类型检查、Web 和移动端前端构建、21 项语音及 Composer 相关测试通过。
- 在当前源码的隔离 Composer fixture 中，以 WebKit 与模拟触控验证短按、长按转写、取消保留附件、作用域切换、迟到结果、词表和增强确认；检查了桌面和手机布局及深浅主题。原生事件和模型结果在该测试中为模拟数据。
- 2026-12-31 的菜单和按钮调整：前端类型检查、Web/移动端构建、33 项相关测试通过；隔离浏览器验证了 52 px 发送键、系统菜单与独立词表页面、回填保护和 320 px 布局，语音事件与模型结果仍为模拟数据。
- 2026-12-31 的空输入区调整：前端类型检查、Web/移动端构建、移动端隔离检查及 33 项相关测试通过；隔离页面中以 WebKit 和模拟触控检查轻点输入、按住转写、取消保留附件、附件单独发送、断线、Session 切换及浏览器/Android 回退，并查看小屏深浅主题和全屏编辑。原生语音、上传后端均使用 fixture，尚不能代表真机或真实服务。
- 2027-01-01 的连续语音浮层调整：前端类型检查、Web/移动端构建、移动端隔离检查和 36 项相关测试通过；隔离页面以 WebKit 和模拟触控验证了录音期间 Composer 不变、识别片段提前结束后接续、松开预览与继续说话、上滑取消、异常中断保留及长文本。语音事件仍为模拟数据。
- 2027-01-01 的居中预览与语音发送调整：前端类型检查、Web/移动端构建、移动端隔离检查和 38 项相关测试通过；隔离页面以 WebKit 和模拟触控验证宽输入区、发送按钮长按、滑动取消/编辑、当时的松手操作、长文本、识别中断、附件/草稿变化和 Session 切换。原生语音及上传仍为模拟数据。
- 2027-01-01 修复停顿丢字并改为回填草稿后手动确认。Swift 测试覆盖相邻音频时间、定稿、空结果、同句修订和重复用词。WebKit 与 Chromium 在隔离页面使用模拟事件验证直接松手、滑至编辑、取消、识别中断和分段续接。松手后输入框获得焦点，原稿与附件保留，模拟发送次数为零。修改文字后手动点击发送，仅提交一次。App 和 AppVpn 均通过设备 SDK 无签名编译。
- 2027-01-01 按最新交互恢复正常松手直接发送：前端类型检查、Web/移动端构建、移动端隔离检查及 43 项相关测试通过。隔离页面以 WebKit 和模拟触控验证单次发送、滑动编辑/取消、已有草稿和附件、分段续接、同步结果、超时、中断、发送失败和目标变化；语音事件与附件上传均为模拟，未在真机或真实 tmux 服务验收。
- 尚未将本次变更安装到 iPhone，也未验证真实麦克风、持续按住滑动和软键盘；此前用户提供的截图及上述模拟验证不代表本次变更通过真机验收。
- Echo 上游项目为 MIT 许可。本文方案不要求移植 Echo；若后续复制其代码，应随发行内容保留对应版权和许可声明。[Echo](https://github.com/robbin/echo) · [MIT License](https://github.com/robbin/echo/blob/main/LICENSE)
