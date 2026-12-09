# Apple 快捷指令（iOS / macOS）

三个轻量快捷指令，直接对接 `clip-worker` 的 `/api/*` 接口（通过 `Authorization: Bearer <密码>` 鉴权，无需额外登录往返）：

| 捷径 | 作用 | 支持内容 |
| :--- | :--- | :--- |
| **Clip-Send-Text** | 发送剪贴板或分享的**文本** | 纯文本、富文本（自动剥 HTML 并规范为 UTF-8） |
| **Clip-Send-File** | 发送剪贴板或分享的**图片 / 文件** | 截图、相册照片、任意文件（保留原文件名与扩展名） |
| **Clip-Receive** | 拉取房间内**最新一条** | 文本直接进剪贴板；图片自动下载进剪贴板；文件保留原名弹出保存 |

## 在 Mac 上编译并签名

需要：
- macOS 12+（且已登录 iCloud）
- Go + Python 3

```bash
# 1. 安装 Cherri 编译器（首次）
go install github.com/electrikmilk/cherri@dc82114f346f

# 2. 编译、修补 plist、校验并官方签名
cd shortcuts/apple
./build.sh
```

签名后的 3 个 `.shortcut` 文件会生成在 `shortcuts/apple/` 目录下，直接隔空投送给 iPhone 或双击导入即可。

导入时会提示填写：
- **服务器地址**：默认 `https://clip.chatflowing.com`
- **房间名**：默认 `default`
- **全局访问密码**：与 Worker `AUTH_PASSWORD` 一致
- **设备名称**（仅发送）：例如 `iPhone` 或 `Mac`

## 在 Linux 上仅编译与校验

```bash
cd shortcuts/apple
./build.sh --no-sign
```
