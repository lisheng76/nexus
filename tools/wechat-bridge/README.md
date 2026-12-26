# 个人微信桥接（Nexus 渠道）

把个人微信（扫码登录）接入 Nexus 群聊：绑定一个已有微信群 ↔ Nexus 群聊，微信群消息进入 Nexus 群（作为渠道联系人成员），智能体的回复转成纯文本发回微信群。

> 非官方协议（WeChatFerry，PC Hook），有账号被限制的风险；建议使用专用小号。

## 组成

- `bridge.py`：桥接 HTTP 服务（默认 `0.0.0.0:18090`，令牌鉴权）。启动微信、注入 WeChatFerry SDK、接收群消息并 POST 到 Nexus 渠道 Webhook、提供发消息/群列表/绑定管理接口。
- `capture_login_window.ps1`：截取微信登录窗口（含二维码）返回给设置页显示（WeChatFerry 的 `get_qrcode` 在 3.9.12.51 上返回空）。
- `run-wechat-bridge.ps1`：守护脚本（计划任务每 2 分钟检查，未运行则启动；同时是退出登录后的快速重启入口）。
- 运行时数据（不提交仓库）：`data/wechat-bridge/`（venv、`bridge-token.txt`、`state.json`、日志）。

## 本机安装步骤（Windows）

1. 安装固定版本微信 **3.9.12.51**：从 [WeChatFerry v39.5.2 Release](https://github.com/lich0821/WeChatFerry/releases/tag/v39.5.2) 下载 `WeChatSetup-3.9.12.51.exe`，解包/安装到 `C:\Program Files (x86)\Tencent\WeChat`，并在用户 `HKCU\Software\Tencent\WeChat` 写入 `InstallPath`。
2. 创建虚拟环境并安装 Python 客户端：
   ```powershell
   python -m venv data\wechat-bridge\venv
   data\wechat-bridge\venv\Scripts\python.exe -m pip install wcferry==39.5.2.0
   ```
3. 用 Release 的 `sdk.dll` / `spy.dll` / `spy_debug.dll` 覆盖 `venv\Lib\site-packages\wcferry\` 里的同名文件（wheel 里的 DLL 与 3.9.12.51 不匹配，注入会让微信崩溃），并在该目录创建 `.license_accepted.flag`（内容任意，跳过 SDK 的免责声明弹窗）。
4. 注册计划任务（用户 `pc`、交互式、最高权限——注入微信需要管理员权限）：
   - `NexusWeChatBridgeLogon`：登录时运行 `run-wechat-bridge.ps1`
   - `NexusWeChatBridgeWatch`：每 2 分钟运行 `run-wechat-bridge.ps1`
5. 在 Nexus「设置 → 渠道」新建类型为「个人微信」的渠道，填写桥接地址 `http://10.144.144.3:18090` 和桥接令牌（`data\wechat-bridge\bridge-token.txt`）；8 号服务器部署时把「回调地址」填 `http://10.144.144.8:8091`。
6. 渠道卡片会显示微信登录二维码，用微信扫码登录；登录后从群列表选择微信群并绑定到 Nexus 群聊。

## 行为约定

- 微信消息 → Nexus 群聊（`channel_contact` 成员，显示群昵称）：
  - 微信里原生 @ 登录的微信号：按群聊模式所有智能体回复（内容去掉 @ 提及文本）。
  - 纯文本 `@智能体名` / `@别名`：只回复被 @ 的智能体。
  - 其他消息（没 @）：只记录到 Nexus 群聊，不触发智能体。
  - 图片/语音/视频/表情/文件：记录为 `[图片]` 等占位文字，不触发。
- Nexus → 微信群：只转发智能体**已完成**的文字回复；去掉 Markdown 标记转纯文本；群里多于一个智能体时加 `[智能体名] ` 前缀；超过 1500 字自动拆分多条；不转发人类消息、错误提示和文件。
- 登录会话保存在本机微信；桥接重启会自动重连。退出登录会清理本机登录数据并重启桥接，重新显示二维码。
