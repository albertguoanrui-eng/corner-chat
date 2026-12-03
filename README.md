# 角聊

GNOME 50 桌面上的内网单聊工具。两边都运行角聊，填对方的内网 IPv4 地址后即可发起配对。

## 安装

需要 GNOME Shell 50、系统 Python 3、PyGObject、OpenSSL、iproute2 和 `glib-compile-schemas`。在项目目录中运行以下命令。

```bash
/usr/bin/python3 install.py
gnome-extensions enable corner-chat@local
```

如果 GNOME 提示没有这个扩展，重新登录桌面后再运行启用命令。安装使用当前用户的数据目录。

## 使用

1. 双方启用角聊。点击屏幕角落的聊天图标，在「添加联系人」中查看本机地址并设置昵称。
2. 一方输入另一方的内网 IP 并发送邀请。双方通过已有渠道核对显示的配对码，接收方点「码一致，接受」。
3. 点联系人开始聊天。`Enter` 发送，`Shift+Enter` 换行，`Esc` 收回角标。发送失败后可以点击该条消息下面的「发送失败 · 重发」。
4. `Ctrl+Alt+J` 完全隐藏浮窗和角标，再按一次恢复。点右上角的齿轮可切换角落，也可以输入新的组合键，例如 `Ctrl+Alt+U`，然后点「保存」。

默认连接使用 TCP `42177`。两台电脑的内网 IP 需要能够互访。使用自定义端口时，联系人地址填 `IP:端口`。

聊天服务通过当前用户的 D-Bus 会话启动。传输使用 TLS，配对后校验对方的设备证书。联系人和历史保存在 `$XDG_DATA_HOME/corner-chat`，常规路径为 `~/.local/share/corner-chat`。草稿随浮窗一起保留在当前桌面会话中。
