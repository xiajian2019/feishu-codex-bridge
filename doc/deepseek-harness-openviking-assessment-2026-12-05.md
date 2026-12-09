# DeepSeek Harness、Bot 插件与 OpenViking 接入评估

评估日期：2026-12-05。本文记录适用于当前 Feishu Codex Bridge 的架构评估及验证边界。上游版本和插件能力可能变化；实施时应按实际版本复核。本文中的目标架构不代表全部功能已经实现。

## 结论

可让 Bridge 继续承担飞书、Web、手机接入、项目路由与任务状态，在本机将 DeepSeek Harness（`dsh`）作为可选运行时，通过 DSH 的 Bot 插件管理持久角色和协作，并以独立运行的 OpenViking 服务提供按权限访问的长期上下文。

优先验证一个只读项目场景和一条可核对的记忆，再决定是否扩大集成。现有 Codex、tmux Dashboard、Direct 和 AAMP 均保留各自的执行与恢复路径；任何新执行器不能把共享工作目录全部变更归因于同一任务。

```text
飞书 / Bridge Web / 手机
          |
     Bridge：认证、项目与任务
       /              \
现有 Codex / tmux    DSH + Bot 插件
       \              /
        OpenViking 本地服务
          |
   本地或显式配置的模型
```

上图表示建议的关系，不表示 DSH、Bot 会话、OpenViking 和 Bridge 当前已经完成联调。

## 各组件职责

| 组件 | 职责 | 集成注意事项 |
| --- | --- | --- |
| Bridge | 配对、鉴权、项目白名单、消息路由、任务与进度展示 | 现有 Codex、tmux 与 Direct 行为不能被替换或削弱 |
| DSH | Agent 运行时、模型、工具和会话 | 普通 SDK 会话与 Bot 插件管理的会话需分别确认 |
| Bot 插件 | 持久角色、工作目录、会话、Bot 间委派 | 具体插件版本及可调用接口需要实际验证 |
| OpenViking | 资源、检索、记忆与会话上下文 | 单独保存数据；按账户、用户和资源权限控制范围 |

以社区 [DS Bot](https://github.com/Fei-Craft/DS-Bot/blob/main/ds-bot/README.md) 为例，其文档描述了长期 Bot、本地 Codex CLI、飞书和本地 External API/MCP。但这只是具体插件示例，不代表所有 DSH Bot 插件具有相同接口，也不保证插件启动的 Codex 就是已有 tmux pane 中的 Codex。

[DSH SDK 协议](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/sdk/protocol/README.md)提供程序化会话、事件及恢复能力。是否能够通过 SDK 或插件的 External API 操作同一个 Bot 会话、接收审批、附件和持续进度，要以选定版本的真实测试为准。

## OpenViking 的接入层次

1. 安装独立服务与本地存储；先确认健康、版本、实际绑定地址和数据目录。
2. 使用 MCP 对接 Codex，先按需检索，不自动导入已有会话或文件。
3. 在隔离 fixture 中验证写入、检索、重启与不同项目范围；检索结果应能追溯来源。
4. 如有明确需要，再评估自动召回、会话采集、Bot 和 DSH 插件；逐一确认重复写入、删除和修正的行为。

[OpenViking DSH 插件](https://docs.openviking.ai/en/agent-integrations/17-dsh)支持上下文召回和会话采集；[Codex 插件](https://docs.openviking.ai/en/agent-integrations/04-codex)可提供 MCP 和生命周期 hooks。两种插件是否在 Bridge 各条执行链上生效，需要分别验证。Codex 的 MCP 可用并不等于 hooks 已信任或自动记忆已开启。

Bot 插件可能已有自身长期记忆。初期保留其原有记忆机制，OpenViking 作为可显式查询的项目知识来源；不自动同步所有历史，也不声称两套记忆的修改或删除会互相同步。

## 数据和运行边界

- OpenViking 数据、索引、配置、进程与 Bridge 主库分开；不能清空或覆盖 `runtime/bridge.db`、Codex 历史或现有 Bot 数据。
- 服务优先绑定 loopback，状态修改遵守服务端鉴权；不要把 API Key、会话内容或本地绝对路径写进公开日志。
- OpenViking 的 Account、User、资源 ACL 和 Peer 需按实际权限设计。Peer 用于组织检索，不应当作独立用户间的安全隔离。
- 相同飞书 Bot 不能由 Bridge 与 DSH 插件同时消费同一事件。需要通过 Bridge 路由，或显式使用不同 Bot。
- 本地服务不等于本地推理。模型、Embedding、摘要和资源解析若使用远端服务，内容会发往对应提供方；应显式选择并说明费用和数据范围。
- OpenViking 内置本地 embedding 需对应推理依赖与模型文件；自动摘要和长期记忆提取还需可用的语言模型。仅安装软件包或 `/health` 成功不代表自动记忆可用。
- OpenViking 服务不可用时，原有 Bridge/Codex 任务仍可运行；不应悄悄重复任务或从不确定状态自动重试有副作用的操作。
- [OpenViking 上游采用 AGPL-3.0](https://github.com/volcengine/OpenViking)；若将其随 Bridge 分发或对外提供服务，需先核查许可证和实际使用方式。本轮只在本机独立安装。

## Bridge 实施范围

当前 Web Task Desk 在 `src/codex-worker.ts` 中运行 Codex SDK；Direct 在 `src/feishu-sqlite-codex.ts` 中运行 Codex SDK；tmux Dashboard 连接的是主机已有 tmux，而非两者的执行后端。

OpenViking 的初始接入应可选、默认关闭，明确覆盖哪些 Codex 入口；不能推断一个入口配置后其他入口也生效。是否在已有 tmux Codex 进程内生效，取决于该进程本身的配置和生命周期。避免直接读取或改写 Codex 认证文件、SQLite 和 JSONL。

后续若新增 DSH 执行器，需要单独记录执行器类型、会话身份和取消语义，处理断线、重启、幂等、附件、审批、状态映射和工作区校验。仅有本地 API 或一次 HTTP 200 不证明上述能力已实现。

## 当前 checkout 的本机试用

2026-12-05 在当前机器安装并验证了 OpenViking `0.5.7`。软件环境、配置、凭据和数据放在 Git 忽略的 `runtime/openviking/`，与 Bridge 主库分开；它属于当前 checkout，不会自动随其他 checkout 或发布包迁移。不要清理该目录，除非已经确认数据是否需要备份。

- OpenViking 监听 `127.0.0.1:1933`，使用 API Key 认证。模型接口监听 `127.0.0.1:1934`，同样要求本机凭据；二者不监听局域网。
- 语义模型复用本机已有的 Llama 2 GGUF 缓存，限制为两个线程、无 GPU 模型层。这是旧的文本模型，适合初步链路验证，不能视为多模态模型或可靠的记忆质量评估。
- Embedding 使用 OpenViking 默认的 `bge-small-zh-v1.5-f16` 本地模型；本机下载的文件按上游发布的大小和 SHA-256 校验。模型与索引都在独立目录。
- 已创建独立的 `bridge-pilot` 账户并开启该账户的 ACL；`bridge-reader` 是普通用户，测试共享目录和测试文件显式授予其读取权限。OpenViking 的账户 ACL 默认关闭，只写入 ACL 条目并不等于权限已经生效。账户共享资源根目录的默认继承权限仍需单独审查，其他未受限资源不能视为只读或项目隔离。
- 私有 API Key 保存在仅当前用户可访问的本机文件中，不进入仓库或启动参数。首次验证没有导入已有 Codex 对话、飞书消息或项目文件。

本机控制命令：

```bash
python3 runtime/openviking/control.py status
python3 runtime/openviking/control.py start
python3 runtime/openviking/control.py stop
python3 runtime/openviking/control.py ov health
python3 runtime/openviking/control.py ov find "segmented measurements" -u viking://resources/bridge-pilot
```

控制脚本只接管自己启动且通过 PID、启动时间、命令、工作目录和监听端口核对的进程；遇到端口被其他进程占用时拒绝接管。启动后服务可在启动命令退出后继续运行，但没有配置开机自启。`stop` 同时停止本试用的 OpenViking 与模型进程，不删除数据。

Bridge 增加了默认关闭的 MCP 选项，可分别控制 Web Task Desk 与 Direct。每个已启用的 Codex 进程只发现 `health`、`find`、`search`、`read`、`list`、`tree`、`grep`、`glob`，不会通过该 MCP 配置自动采集会话。可用示例配置：

```json
{
  "codex": {
    "openViking": {
      "taskDesk": true,
      "direct": false,
      "mcpUrl": "http://127.0.0.1:1933/mcp",
      "bearerTokenEnvVar": "BRIDGE_OPENVIKING_API_KEY"
    }
  }
}
```

以上是应合并到现有配置的片段，不是完整 Bridge 配置。也可以使用 `python3 runtime/openviking/control.py exec -- <已确认的 Bridge 启动命令>` 启动新的 Bridge 进程：此命令只为其进程树注入读取用户凭据，并对 Web Task Desk 显式启用本地试用的 `127.0.0.1:1933` 地址；该试用地址优先于 Task Desk 的其他 OpenViking 配置，不会因该命令启用 Direct。它不会改变已运行进程或安装版配置。启动前核对进程、端口和数据库；开发脚本默认可能连接生产主库，不应为试用并行启动第二个恢复执行器。

Codex MCP 工具允许列表只限制暴露给 Codex 的工具集合，不构成网络或进程级访问控制。读取用户的凭据位于启动进程环境中，可能被该进程及其子进程读取；仅用于可信的本机任务。用户在自己的私有空间仍可能具备写入权限，不能把这一试用称作全局只读账户或项目级隔离。

当前已验证：本地模型返回实际结果；隔离测试知识写入、向量化和语义查找成功；服务重启后可再次查找；低权限用户可读授权文件、不可读取另一用户的私有文件、不可改写共享测试文件或在受限目录创建文件；真实 Codex app-server 使用 Bridge 生成的配置发现限定工具并读取测试内容；另以临时 SQLite 数据库和模拟 Codex 可执行文件运行了真实 Bridge worker，由模拟进程通过相同凭据读取真实 OpenViking 测试知识。模拟 MCP 端点不可达时，隔离的 Codex 线程仍可启动。后者只验证线程启动，没有执行真实模型任务。未验证 DSH/Bot 插件、自动记忆、既有 tmux 会话或手机真机；没有手动重启开发服务，也没有部署安装版。当前开发 API 以 `--watch` 运行，源码变更可能已触发自动热重载；其进程未携带试用开关和读取凭据，因此没有启用本次 OpenViking 试用。

## 建议验收

在隔离数据目录、fixture 项目和测试任务上完成：

1. 启动服务并检查绑定、进程、版本、健康和重启后的数据；确认没有连接用户生产数据库。
2. 写入包含明确来源的测试知识，使用实际 MCP 客户端检索和读取；测试服务不可用时的行为。
3. 用两个项目或不同身份检查权限和负向检索；不能仅按文件夹命名断言隔离。
4. 验证仅用户选择的入口启用；检查原有任务、Direct 和 tmux 行为。
5. 若接入自动记忆，验证模型提供方、写入范围、敏感数据处理、撤销及删除；无模型时明确报告能力受限。
6. 如更改 Web 页面，按项目约定使用当前 checkout 的页面进行 Playwright 交互、页面状态读取与受影响视口的截图验收；构建和单元测试不能代替浏览器或真机验证。

## 参考

- [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)
- [OpenViking MCP 协议和配置](https://docs.openviking.ai/en/guides/06-mcp-integration)
- [OpenViking 模型与本地 Embedding 配置](https://docs.openviking.ai/en/guides/01-configuration)
- [OpenViking Account 和 User](https://docs.openviking.ai/en/getting-started/18-accounts)
- [Codex hooks](https://learn.chatgpt.com/docs/hooks)
