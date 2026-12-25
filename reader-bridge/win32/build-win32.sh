#!/usr/bin/env bash
# 1) 生成多分辨率品牌图标并交叉编译 32 位 Windows 托盘静默版 LenenReader.exe
# 2) 若传入 KAER_APP_DIR，则自动用 NSIS 3 打包单文件简体中文安装包 LenenIdCardSetup.exe
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
DIST="$DIR/dist"
mkdir -p "$DIST"

python3 "$DIR/gen-icon.py" "$DIR/lenen-reader.ico"
i686-w64-mingw32-windres "$DIR/lenen-reader.rc" -O coff -o "$DIST/lenen-reader.res"

i686-w64-mingw32-gcc \
  -O2 -Wall -Wextra -s -static-libgcc -mwindows \
  -o "$DIST/LenenReader.exe" \
  "$DIR/lenen-reader-win32.c" \
  "$DIST/lenen-reader.res" \
  -lws2_32 -lshell32 -ladvapi32

echo "[OK] 编译托盘主程序: $DIST/LenenReader.exe ($(du -h "$DIST/LenenReader.exe" | awk '{print $1}'))"

if [ -n "${KAER_APP_DIR:-}" ]; then
  OUT_SETUP="${1:-$DIST/LenenIdCardSetup.exe}"
  DRV_X64="$KAER_APP_DIR/居民身份证验证安全模块驱动/64位Windows操作系统驱动/MSI安装包/USBDrv3.0-x64.msi"
  DRV_X86="$KAER_APP_DIR/居民身份证验证安全模块驱动/32位Windows操作系统驱动/MSI安装包/USBDrv3.0-x86.msi"
  makensis -V2 \
    -DBIN_DIR="$DIST" \
    -DKAER_DIR="$KAER_APP_DIR" \
    -DDRV_X64="$DRV_X64" \
    -DDRV_X86="$DRV_X86" \
    -DOUT_FILE="$OUT_SETUP" \
    "$DIR/installer.nsi"
  echo "[OK] 生成单文件安装包: $OUT_SETUP ($(du -h "$OUT_SETUP" | awk '{print $1}'))"
fi
