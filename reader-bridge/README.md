# 乐恩身份证读卡助手（KT8003(M) / 公安部 USB-SAM 通用）

为乐恩教育网页端提供免插件、低延迟的本地二代身份证读卡服务（监听 `http://127.0.0.1:19196`），同时兼容 Windows 现场办公电脑与 Linux 开发机。

## 接口协议（Windows / Linux 统一）

- `GET /health`：检测助手与读卡器连接状态、SAM 编号、是否支持照片解码
- `GET /read`：主动读取当前感应区身份证（无卡时自动复位射频重试一次）
- `GET /events`：SSE 实时推送（`event: status` 状态变更、`event: card` 放卡即推）
- `POST /reset-debounce`：重置防抖状态

所有接口默认附带 `Access-Control-Allow-Origin: *` 与 `Access-Control-Allow-Private-Network: true`，可在普通 HTTP 局域网/公网地址（如 `http://39.97.161.39/`）直接通信。

## Windows 现场使用（单文件 EXE 一键安装包）

1. 登录乐恩教育系统后，在「学员到校」右上角「读卡助手未启动」弹窗或「系统设置」中，直接点击下载单文件安装包 `乐恩身份证读卡助手-安装包.exe`（约 600 KB）。
2. 双击安装（一路点击「下一步 → 安装 → 完成」），安装程序会自动完成：
   - 静默安装对应 64/32 位公安部官方 `USBDrv3.0` 驱动；
   - 安装无黑框托盘版 `LenenReader.exe` 与 `sdtapi.dll` / `wlt.dll` / `license.dat`；
   - 开启开机自启动并在右下角系统托盘静默运行（支持右键查看状态、开关自启或退出，支持控制面板标准卸载）。

> 说明：本仓库仅包含开源桥接源码与 NSIS 安装脚本，不包含厂商专有闭源二进制文件（`sdtapi.dll` / `wlt.dll` / `license.dat` / 官方驱动 `.msi`）。

## Linux 免驱联调

```bash
# 1. 首次配置 udev 权限（配一次永久生效）
sudo cp reader-bridge/linux/99-kt8003-reader.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules && sudo udevadm trigger

# 2. 启动免驱读卡助手（纯 Python 3，零 pip 依赖）
python3 reader-bridge/linux/lenen-reader.py
```
