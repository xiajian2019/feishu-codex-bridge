# 设备共享空间

共享空间位于 `/shared-space`，Web、Android 和 iOS App 复用同一页面。已配对同一 Bridge 的设备可以共享文字、链接和附件，也可以多选消息后加入指定 tmux Session 草稿；加入草稿需要用户明确操作，不会自动发送。共享附件在草稿中保留为 Bridge 引用，发送前重新验证权限、文件完整性及 Session 身份，复用原始文件，不经过手机重新上传。连接不支持该能力的旧版 Bridge 时，文字仍可加入草稿，附件保留在共享空间并提示升级 Bridge。

## 使用与数据边界

1. 启动 Mac 上的 Bridge，并让每台设备使用自己的授权完成配对。不要用“复用已有设备授权”的二维码当作新增设备：该操作会轮换原设备的凭据。
2. 从顶部导航打开“共享空间”。设备打开该页面且实时连接可用时显示在线；离开页面、切换后台或断网后不能保证维持在线。这里不提供后台推送。
3. 默认发给所有设备，也可以选择一个已配对设备。发给所有设备的历史对之后新配对的设备也可见；定向消息只有发送设备和目标设备可见。
4. 发送时先将内容加入本机待发送队列，再保存到 Bridge。接收方离线时消息仍保存在 Bridge，重新打开空间后同步；Bridge 无法访问时，本机队列会保留并在页面恢复连接后重试。浏览器或系统可能清理本机存储，不能将本机队列视作备份。
5. 消息初次显示最近 100 条；点击“加载更早消息”查看历史。可以在发送输入框中粘贴剪贴板图片（Mac 使用 Command+V，Windows 使用 Ctrl+V），也可以通过附件按钮选择文件。图片会显示缩略预览与大小并隐藏文件名，发送前可预览或移除，消息支持单条或多选加入草稿。手机仅显示在线设备，圆点后有闪电代表直连；电脑同时显示离线设备。
6. 消息上的图标支持复制、加入草稿和隐藏；含文字的消息可以编辑，包括其他设备发来的消息。编辑会同步到有权查看该消息的设备；同时修改时会提示冲突，保留输入供重新处理。隐藏只影响当前设备，消息和附件仍保存在 Bridge；可通过消息栏的“显示已隐藏消息”查看并恢复。
7. “已保存到 Bridge”表示服务端已持久化；“已送达 n/m”表示相应设备打开空间并完成接收确认，不代表用户已经阅读。设备撤销后实时连接关闭；已交付或已复制的内容无法从其他设备强制收回。

单条文字最多 64 KiB，文字和链接保存在 Bridge SQLite 中；附件按 1 MiB 分块上传，完整附件保存在数据库真实路径同级的 `shared-space/` 目录。附件没有应用层总大小限制；本机存储、浏览器配额、网络和 Mac 磁盘容量仍会影响可用性。发送中断后保留上传进度，重试时从服务端确认的位置继续。当前 Bridge 的内置备份**只包含 SQLite，不包含该目录中的附件**，需要单独备份附件目录。

消息及附件在 Mac 上按本机文件和数据库权限保存，当前没有额外的端到端存储加密；所有已授权设备可读取空间广播历史。Bridge 请求仍受现有设备配对、Action Token 和同源校验保护。请使用受信任的 HTTPS 或现有受信任网络，避免把 Bridge 直接暴露到公网。

## WebRTC 和 TURN

在线设备通过 Bridge WebSocket 交换 WebRTC 信令；可连通时通过可靠、有序的 DataChannel 实时传送消息，连接失败时仍从 Bridge 同步。消息始终先保存到 Bridge；接收设备将直连文字的摘要与 Bridge 授权记录核对后再显示和确认。附件通过 Bridge 分块上传及下载，不标记为文件直传。页面仅在实际 ICE 候选对为直连时显示闪电，设备的提示和无障碍标签会标明直连、中继或已建立连接；WebView 不提供足够统计时不会猜测路径。

所有设备仍必须能够访问 Bridge 的 HTTP/WebSocket 服务，例如使用同一局域网、现有 VPN 或其他已配置的受保护入口。TURN 不会为不可访问的 Bridge 自动创建公网入口，Mac 或 Bridge 停止时空间不可用。

默认不配置公共 STUN/TURN。要使用独立服务，在启动 Bridge 的进程环境中设置以下变量；示例域名和密钥需要替换，**不要把真实密钥提交到仓库**：

```sh
export BRIDGE_SHARED_SPACE_STUN_URLS='stun:turn.example.com:3478'
export BRIDGE_SHARED_SPACE_TURN_URLS='turn:turn.example.com:3478?transport=udp,turns:turn.example.com:5349?transport=tcp'
export BRIDGE_SHARED_SPACE_TURN_SECRET='替换为独立 TURN 服务的共享密钥'
```

`BRIDGE_SHARED_SPACE_TURN_SECRET` 兼容 coturn 的 `use-auth-secret` 模式。Bridge 为已配对设备生成有效期一小时的临时 TURN 用户名和 HMAC 凭据，不把共享密钥发给设备。也可使用独立服务提供的固定凭据：设置 `BRIDGE_SHARED_SPACE_TURN_USERNAME` 和 `BRIDGE_SHARED_SPACE_TURN_PASSWORD`，并省略 `BRIDGE_SHARED_SPACE_TURN_SECRET`。固定凭据会发送给已配对客户端，应按服务提供方策略轮换。

TURN 的公网地址、UDP/TCP 监听和中继端口、TLS 证书、身份认证与配额需要在独立 TURN 服务上配置。服务需禁止未授权中继并限制滥用；`turns:` 需要匹配的有效证书。可参考 [coturn 文档](https://github.com/coturn/coturn/blob/master/README.turnserver)。配置变更由目标 Bridge 进程读取，需按实际运行方式重新启动或重新加载该进程；仅修改当前 shell 不会改变已经运行的安装版服务。

## 验证边界

自动化使用临时数据库、附件目录和模拟 Session。浏览器验证、TURN 服务器验证、Android/iPhone 真机前后台与跨网络验证分别记录；浏览器或构建通过不代表已安装的 App 包含此功能，也不代表手机锁屏后仍实时在线。
