# 乐恩身份证读卡助手（KT8003(M) / 公安部 USB-SAM 通用）

为乐恩教育网页端提供免插件、低延迟的本地二代身份证读卡服务（监听 `http://127.0.0.1:19196`），同时兼容 Windows 现场办公电脑与 Linux 开发机。

## 接口协议（Windows / Linux 统一）

- `GET /health`：检测助手与读卡器连接状态、SAM 编号、是否支持照片解码
- `GET /read`：主动读取当前感应区身份证（无卡时自动复位射频重试一次）
- `GET /events`：SSE 实时推送（`event: status` 状态变更、`event: card` 放卡即推）
- `POST /reset-debounce`：重置防抖状态

所有接口默认附带 `Access-Control-Allow-Origin: *` 与 `Access-Control-Allow-Private-Network: true`，可在普通 HTTP 局域网/公网地址（如 `http://39.97.161.39/`）直接通信。

## Windows 现场使用（零安装绿色版）

1. 在电脑上首次接入 KT8003(M) 读卡器时，先双击运行 `首次使用-安装USB驱动.bat`（安装公安部官方 `USBDrv3.0` 驱动）。
2. 将编译好的 `乐恩读卡助手.exe` 与官方驱动包中的 `sdtapi.dll`、`wlt.dll`、`license.dat` 放在同一目录。
3. 双击 `乐恩读卡助手.exe`，最小化窗口，打开乐恩教育网页即可在「学员到校」「新增学员」「刷卡考勤」放卡自动识别并带入证件照。

> 说明：本仓库仅包含开源桥接源码，不包含厂商专有闭源二进制文件（`sdtapi.dll` / `wlt.dll` / `license.dat` / 官方驱动 `.msi`）。

## Linux 免驱联调

```bash
# 1. 首次配置 udev 权限（配一次永久生效）
sudo cp reader-bridge/linux/99-kt8003-reader.rules /etc/udev/rules.d/
sudo udevadm control --reload-rules && sudo udevadm trigger

# 2. 启动免驱读卡助手（纯 Python 3，零 pip 依赖）
python3 reader-bridge/linux/lenen-reader.py
```
