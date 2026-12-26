# 个人微信桥接（Nexus 渠道）

把个人微信接入 Nexus 群聊：微信扫码登录一个微信号（原生平板/iPad 协议，**不需要 PC 微信客户端或 Hook**），把微信私聊（文件传输助手或任意好友）或微信群绑定到 Nexus 群聊，智能体回复以纯文本发回微信。

> 非官方协议，有账号被限制的风险；建议使用专用小号。

## 组成

- `bridge.py`：桥接 HTTP 服务（默认 `0.0.0.0:18090`，令牌鉴权）。后端是 [kevmo314/wechat-cli](https://github.com/kevmo314/wechat-cli)（Go，`tablet` 配置），提供扫码登录、登录状态/退出、群列表、发送消息、绑定管理；收到的微信消息 POST 到 Nexus 渠道 Webhook。
- `run-wechat-bridge.ps1`：守护脚本（计划任务每 2 分钟检查，未运行则启动）。
- `wechat-cli.patch`：对 wechat-cli 的两个小改动（新增 `directory` 命令输出联系人与群资料；联系人同步同时解码命令 ID 4）。
- 运行时数据（不提交仓库）：`data/wechat-bridge/`（`bridge-token.txt`、`state.json`、日志、`wechat-cli/` 源码与编译产物、`wechat-cli-state/` 登录会话）。

## 安装步骤（Windows）

1. 安装 Go 1.25+，克隆并编译 wechat-cli：
   ```powershell
   git clone --depth 1 https://github.com/kevmo314/wechat-cli.git data\wechat-bridge\wechat-cli
   cd data\wechat-bridge\wechat-cli
   git apply ..\..\..\tools\wechat-bridge\wechat-cli.patch
   go build -o bin\wechat.exe .
   ```
2. 注册计划任务（用户 `pc`、交互式）运行 `run-wechat-bridge.ps1`：`NexusWeChatBridgeLogon`（登录时）与 `NexusWeChatBridgeWatch`（每 2 分钟）。
3. Nexus「设置 → 渠道」新建类型为「个人微信」的渠道，填写桥接地址 `http://10.144.144.3:18090` 和桥接令牌（`data\wechat-bridge\bridge-token.txt`）；8 号服务器部署时把「回调地址」填 `http://10.144.144.8:8091`。
4. 渠道卡片显示微信登录二维码，扫码确认登录（平板设备登录，通常不影响手机微信）。
5. 登录后两种用法：
   - **直接进入 Nexus 群**（不选微信群）：在卡片下方选择 Nexus 群聊点「直接进入」，之后在微信私聊（文件传输助手或任意好友私聊，含手机端发出的消息）里发消息即进入该 Nexus 群，智能体回复发回同一微信会话。
   - **绑定微信群**：从下拉框选择微信群绑定到 Nexus 群聊（微信协议不直接列出群列表时，可先在该微信群发一条消息让桥接收到群 ID）。

## 行为约定

- 微信私聊（直接进入模式）：所有文字消息都触发智能体（无需 @），回复发回同一会话；桥接自己发出的回复会被去重，不会回环。
- 微信群：原生 @ 登录的微信号触发群聊模式下的所有智能体；纯文本 `@智能体名` 只触发该智能体；其他消息只记录不触发；图片/语音/视频/文件记录为 `[图片]` 等占位文字。
- Nexus → 微信：只转发智能体已完成的文字回复（去掉 Markdown 标记；群内多个智能体时加 `[智能体名] ` 前缀；超过约 1500 字拆成多条）；人类消息、错误提示和文件不转发。
