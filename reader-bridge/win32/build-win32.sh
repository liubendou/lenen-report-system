#!/usr/bin/env bash
# 在 Linux 上使用 MinGW-w64 交叉编译 32 位 Windows 绿色版《乐恩读卡助手.exe》
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
OUT="${1:-$DIR/dist/乐恩读卡助手.exe}"
mkdir -p "$(dirname "$OUT")"

i686-w64-mingw32-gcc \
  -O2 -Wall -Wextra -s -static-libgcc \
  -o "$OUT" \
  "$DIR/lenen-reader-win32.c" \
  -lws2_32 -lwinmm

echo "[OK] 编译完成: $OUT ($(du -h "$OUT" | awk '{print $1}'))"
