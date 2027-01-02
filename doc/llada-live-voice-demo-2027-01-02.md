# LLaDA3.0-Live 全双工语音体验与 Bridge 接入方案

2027-01-02 · 首版提供单人通话和实时示例。语音模型在 Mac 上运行，网页在手机或桌面浏览器中使用。接入 Codex 的部分仍是设计方案。

## 从手机体验

1. 在已经配对的 Bridge 打开「Demo」，必要时点「刷新列表」。选择「LLaDA 语音通话」，点「打开 Demo」或「启动并打开」。浏览器打开新标签页，App 通过一次性授权打开系统浏览器。
2. 先点「中途改口」。页面会播放一段讲故事的请求，在听到模型回答后插入一道算术题。听它是否停下、改答新问题。示例中只有提问预先录好，回答和停顿都由当前模型实时生成。
3. 点「问答」可单独验证普通应答。点「任务预览」可对照口头答复和拟委派的内容。预览不会查询真实天气、启动其他 Agent 或操作电脑。
4. 想试自己的问题也可以展开「用自己的录音提问」，选择一段短录音。只有点「播放并提问」才会解码并逐段发给 Mac。原文件和文件名不会上传。HTTP 连接下请勿发送敏感内容。
5. 通过手机信任的 HTTPS 访问，点「开始通话」并授予站点麦克风权限。可以自然停顿、说一声“嗯”、中途改口。戴耳机更容易分清真插话与扬声器回声。
6. 「静音」暂停真实语音输入，仍能听到模型回复。「打断」立即清掉本地待播放语音并通知模型停止当前播报。「挂断」释放麦克风和音频上下文。切到后台或断线也会结束通话。刷新页面后回复记录消失。

手机使用浏览器麦克风需要安全上下文。普通局域网 HTTP 可以体验内置示例。HTTPS 证书须覆盖实际访问的主机名或 IP，且证书链须获得手机信任。开发环境可启用[证书自动跟随局域网 IP](mobile-app.md#开发-https-与动态局域网地址)，优先通过手机能解析的 Mac 本地主机名打开。手机无须访问 Python 端口。不要把 Mac 的回环地址填到手机里。

同一模型一次只接一通电话。通话结束时服务会释放上下文，页面会短暂复查状态。「清空」只清理当前页面的回复展示，重置对话上下文请先挂断再开始。

## 值得升级的交互

| 使用场景 | 体验变化 | 所需条件 |
| --- | --- | --- |
| 自然讨论 | 思考时可以停下来，模型边说边听，尝试区分附和、真正的打断和新要求 | 本地通话已接入。静音判定、说话习惯和回声会影响结果 |
| 语音讲解和学习 | 中途要求放慢、缩短、换个例子或切换中英文，边听边追问 | 通话可用。读取私有课程、论文、保存笔记需另外授权接入 |
| 需求澄清 | 讨论目标、约束与验收方式，整理成一份可复核的开发草稿 | 可以口头讨论。生成并回填 Bridge 草稿仍需开发 |
| 多个编程任务 | 戴耳机听进度，追问一个 Session 的测试结果或改变后续方向 | 需要接入只读状态、明确绑定 Session、提交及回执 |
| 电脑操作 | 通过语音修正正在执行的操作 | 官方桌面示例另接 Agent-Venus。本 Demo 没有屏幕、键鼠或终端控制权限 |

保留[现有 iOS 听写](ios-native-voice-composer-assessment-2026-12-30.md)。长按听写适合精确输入、术语纠正、附件与草稿编辑，现有语音通话适合实时交流。两者独立使用。连续听写中前句能否保留还依赖原生分段、时间范围及临时结果的合并逻辑。通话页的文字展示来自助手回复和示例题目，不提供逐字用户转录。

## 模型和延迟

- 编码器每 400 ms 接收一段 16 kHz 单声道输入。Thinker 在持续监听时判断继续听、保持安静、回答或简短附和。其混合专家主干约 79 亿参数，每个 Token 激活约 13 亿。Talker 以 80 ms 为一帧合成 24 kHz 单声道音频。音量、语速、情绪、音调和方言可以通过语音要求调整，效果随内容变化。
- 论文中的自投机解码由同一主干用块扩散并行起草候选，再用自回归路径验证。论文的每次前向计算平均 2.63 个 Token 和 CUDA Graph 下的吞吐数据，都不能直接换算成本机通话速度。[作者对测量方法的说明](https://github.com/inclusionAI/LLaDA3.0-Live/issues/6)
- 本机选择官方 GGUF + llama.cpp + GGML + Metal。该路径提供实时麦克风并采用自回归贪心解码。官方 [MLX 示例](https://github.com/inclusionAI/LLaDA3.0-Live/blob/main/docs/cookbook/llada_live_mlx.md)主要用于离线回放。自投机解码需走原始权重的 Transformers 或 SGLang 路径。
- [论文与评测](https://arxiv.org/html/2612.44721v4)报告普通轮次结束后约 730 ms 开始回应，打断开始后约 600 ms 停止讲话，打断结束后约 990 ms 开始新回复。约 10 ms 是合成首帧耗时。94.3 分来自作者按照四个对话维度做的本地评测，[作者确认未由 Artificial Analysis 独立评测](https://github.com/inclusionAI/LLaDA3.0-Live/issues/7)。完整工具任务首次成功率最高为 53%，还依赖后端模型。
- 社区的 [M1 Max 64 GB 测试](https://github.com/inclusionAI/LLaDA3.0-Live/pull/8)来自另一套未合并的 MLX 实现。该测试采用录音流，进程占用 22～27 GB，不能直接推断本机 32 GB 的延迟或占用。

## 本地运行方式

默认根目录为 `~/models`，可通过 `FEISHU_CODEX_LLADA_RUNTIME` 和 `FEISHU_CODEX_LLADA_WEIGHTS` 分别覆盖运行环境与权重目录。仅在主机端配置。仓库不包含模型、运行依赖、证书或设备凭据。

| 文件或目录 | 用途 |
| --- | --- |
| `LLaDA3.0-Live-GGUF/LLaDA3.0-Live-Thinker-Q4_K_M.gguf` | 5,220,995,296 字节的语言主干 |
| `LLaDA3.0-Live-GGUF/thinker/audio.gguf` | 1,294,632,864 字节的原始音频编码器 |
| `LLaDA3.0-Live-GGUF/talker/talker-Q5_0.gguf` | 2,833,225,920 字节的语音合成权重 |
| `LLaDA3.0-Live-GGUF/{thinker,talker}/` | 同版的 9 个配置、模板和分词文件 |
| `LLaDA3.0-Live-runtime/live-pinned/` | [官方推理源码](https://github.com/inclusionAI/LLaDA3.0-Live/tree/4b77a081c4961773ef9ccb68ee59fcdae41bf46e)，含 gguf、hf、web 和编译好的 liblive.dylib |
| `LLaDA3.0-Live-runtime/llama-sparse/` | [指定的 llama.cpp 版本](https://github.com/ggml-org/llama.cpp/tree/cf8334daa97a30a5ec5bae9c16469afbf5999e58)，保留编译目录和 gguf-py |
| `LLaDA3.0-Live-runtime/.venv/` | 独立的 arm64 Python 3.12 环境和上游依赖 |
| `LLaDA3.0-Live-runtime/{sample,story,interrupt,lookup}.wav` | 可选的中文示例输入，缺少对应文件时不显示该示例 |

模型来源为[魔搭官方仓库](https://modelscope.cn/models/inclusionAI/LLaDA3.0-Live-GUFF)，本次选取的文件版本为 `45b95d81c700f747d4cc01a8558914c1b7849859`。上游仓库名拼作 `GUFF`，权重格式为 `GGUF`。12 个文件合计 9,372,526,883 字节，均核对了官方文件长度与 SHA-256。实际内存还包括模型缓存、计算图和工作区。首次准备可参照[官方 GGUF 配置与构建指南](https://github.com/inclusionAI/LLaDA3.0-Live/blob/main/docs/cookbook/llada_live_gguf.md)，只下载表中这一组，避免下载其他量化版本。

已配置的机器优先从 Demo 卡片启动。下面的命令可在现有运行目录中核对文件和设备。独立启动前先确认端口空闲，避免再加载一份模型。

```bash
RUNTIME="${FEISHU_CODEX_LLADA_RUNTIME:-$HOME/models/LLaDA3.0-Live-runtime}"
WEIGHTS="${FEISHU_CODEX_LLADA_WEIGHTS:-$HOME/models/LLaDA3.0-Live-GGUF}"
(cd "$WEIGHTS" && shasum -a 256 -c "$RUNTIME/SHA256SUMS")
cd "$RUNTIME"
export PYTHONPATH="$RUNTIME/llama-sparse:$RUNTIME/llama-sparse/gguf-py"
export HF_HUB_OFFLINE=1
.venv/bin/python live-pinned/gguf/run.py --list-devices
curl --max-time 3 -fsS http://127.0.0.1:18884/api/status
```

只有在没有运行中的推理服务且需要手工诊断时，才在同一终端运行以下命令。按 Ctrl+C 结束手工启动的服务。

```bash
.venv/bin/python live-pinned/gguf/run.py --web --port 18884 --device metal \
  --model-root "$WEIGHTS" --profile Q4_K_M --audio-profile original \
  --talker-profile Q5_0 --context 32768
```

官方默认上下文为 8192，本次调整为 32768。每个输入块的声音、角色标记、状态及输出都会消耗上下文，包括静音块。上下文耗尽时重新开始通话，长时摘要和跨通话记忆留待后续实现。

## 服务与权限

```text
手机麦克风或示例音频
        ↓ 每次 6400 个 float32 样本
浏览器 → 同源 WebSocket → Bridge 认证与转发 → 127.0.0.1:18884
浏览器 ← 语音、回复、任务预览 ← 本地 Thinker 与 Talker
        ↓ 播放完成后返回进度，插话时丢弃旧音频
```

- [Demo 目录与授权](../src/web.ts)复用现有 `GET /api/local-demos`、`POST .../start`、`GET .../logs` 和 App 浏览器票据。用户选择启动后需等待健康检查，不以子进程启动成功判定模型可用。
- [语音页面](../web/public/llada-live/index.html)和[音频客户端](../web/public/llada-live/call.js)使用 `/api/local-demos/llada-live/` 前缀。仅在用户点击开始通话后请求麦克风。示例直接处理固定录音。导入的录音在浏览器内处理，只通过通话协议发送音频帧。助手文字、示例题目和委派内容仅用于本页显示。
- [语音服务适配](../src/llada-demo.ts)只开放指定资源、`api/status` 和 `api/conversation`。状态探针校验模型名称、量化组合、就绪字段及自动委派开关。已占线时模型仍在运行，页面提示稍后重试。
- [开发代理](../web/vite.config.ts)转发同源 WS/WSS。Bridge 校验来源和设备凭据，允许已配对的网页或仅限此 Demo 的移动端浏览器授权。上游只接收本机来源、固定预览模式、语音及受限播放控制。设备撤权或授权过期会断开通话。浏览器无需持有模型服务的长期凭据。
- 仅在本机与手机间传输音频，不接入云端语音 API。页面不保存用户录音。后续若委派给云端 Codex，任务正文及明确附带的资料将受对应服务的数据边界约束。

## 后续接入顺序

1. **语音查询进度**。复用现有 tmux Session、任务状态、用量和历史摘要。先允许读当前选中的会话，跨项目查询时明确展示来源。模型不直接读取数据库或终端。
2. **讨论并整理需求**。例如先讨论搜索召回，再补充保留现有搜索、不改生产数据等限制。把目标、约束、待确认事项和验收条件整理成候选稿，预览后追加到原草稿。保留附件和原文。
3. **确认后续问**。绑定原设备、服务器、项目、Session ID 与创建时间。发送前重新校验目标、草稿、附件和授权。沿用 Composer、Action Token、去重和回执。切换目标或弱网恢复时不能静默补发。停止播报与取消后台任务须分别操作。
4. **更多外部能力**。可接课程笔记、语音学习和桌面 Agent。先验证具体场景。提交、部署、数据库操作、结束 Session 以及任何外部发送都保留明确确认，不能把一句附和当作批准。

## 本次验证与边界

| 层级 | 观察结果 |
| --- | --- |
| 安装 | Apple M1 Max，32 GB 统一内存，独立 Python 3.12.6。上游 GGML 与启动测试通过，设备识别为 Apple M1 Max，编码与发声使用 MTL0 |
| 启动自检 | 官方预热后 5 次串行合成测试全部超过 400 ms。中位数 466.48 ms，最大 481.57 ms。压力较高时可能出现卡顿 |
| 真实推理 | 在本机 HTTPS/WSS 上按实时速度回放合成语音。一次 22.56 秒故事测试返回 206 个音频包，整段波形峰值约 0.276，55 个输入块处理时间中位数 182.23 ms，最大 352.41 ms |
| 语音改口 | 故事中插入算术题。一次测量从发出第一块插话音频到收到停止播报事件约 0.57 秒。新问题最后一块提交后约 1.42 秒收到新回答首个音频包。36 块中 2 块超过 400 ms。另一次手动打断也收到取消事件 |
| 任务委派 | 询问明天杭州的天气，能生成预览。一次请求遗漏了日期，说明需要复核参数。未执行工具或发送任何 Codex 指令 |
| 浏览器 | Chromium 与 WebKit 使用内置问题验证真实模型回复，WebKit 完成故事改口。Chromium 另用文件选择器验证了提交前保持空闲、确认后接收回复、结束后清空选择。检查了桌面和手机宽度、浅色与深色 |
| 隔离验证 | 两种浏览器均使用虚拟音频流验证采集、静音、打断、恢复和挂断，另测了拒绝麦克风授权。320 和 390 像素宽度下通话按钮高度均为 50 像素。内存数据库测试覆盖配对授权、跨域、跨 Demo、凭据剥离和撤权 |

以上延迟不含真实手机采集、远程网络、扬声器和人耳听到声音的时间。自检组合计时与通话期间单个输入块的处理时间衡量不同阶段。还需用真实手机复核证书信任、麦克风权限、外放回声、蓝牙耳机、弱网、长通话和重新连接。页面不承诺后台通话。
