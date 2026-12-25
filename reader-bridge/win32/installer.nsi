; 乐恩身份证读卡助手 · 单文件 Windows 简体中文安装包 (NSIS 3 Unicode)
; 自动完成：关闭旧版 -> 安装托盘版主程序与解码组件 -> 静默安装公安部 64/32位 USB 驱动 -> 开机自启 -> 立即启动
Unicode true
SetCompressor /SOLID lzma

!include "MUI2.nsh"
!include "x64.nsh"
!include "LogicLib.nsh"

!define APP_NAME    "乐恩身份证读卡助手"
!define APP_VER     "1.2.0"
!define APP_PUB     "乐恩教育"
!define APP_EXE     "LenenReader.exe"
!define UNINST_KEY  "Software\Microsoft\Windows\CurrentVersion\Uninstall\LenenIdCardReader"
!define RUN_KEY     "Software\Microsoft\Windows\CurrentVersion\Run"

Name "${APP_NAME} ${APP_VER}"
OutFile "${OUT_FILE}"
InstallDir "$PROGRAMFILES\LenenIdCardReader"
InstallDirRegKey HKLM "${UNINST_KEY}" "InstallLocation"
RequestExecutionLevel admin
BrandingText "${APP_PUB} · 二代身份证读卡服务"

!define MUI_ICON "lenen-reader.ico"
!define MUI_UNICON "lenen-reader.ico"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "欢迎安装 ${APP_NAME}"
!define MUI_WELCOMEPAGE_TEXT "本向导将在您的电脑上安装 ${APP_NAME} ${APP_VER}，自动完成以下配置：$\r$\n$\r$\n  • 安装后台托盘读卡服务（无黑框窗口、自动识别证件照）$\r$\n  • 自动检测并静默安装 KT8003(M) 公安部官方 USB 驱动$\r$\n  • 开启开机自启动，以后开机即可直接刷身份证$\r$\n$\r$\n点击「下一步」继续。"
!define MUI_FINISHPAGE_TITLE "${APP_NAME} 安装完成"
!define MUI_FINISHPAGE_TEXT "程序将自动在右下角系统托盘静默运行（带开机自启）。$\r$\n$\r$\n安装完成后，双击桌面「乐恩身份证读卡助手」图标即可从本机安全入口（http://127.0.0.1:19196）直连乐恩办公系统，自动识别身份证与证件照并支持摄像头拍照！"
!define MUI_FINISHPAGE_RUN "$INSTDIR\${APP_EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "立即启动 ${APP_NAME}"

!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_INSTFILES
!insertmacro MUI_PAGE_FINISH

!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES

!insertmacro MUI_LANGUAGE "SimpChinese"

Function StopRunningHelper
  ; 优雅关闭托盘版旧实例（如存在）
  FindWindow $0 "LenenIdCardReaderTrayWnd" ""
  ${If} $0 != 0
    DetailPrint "正在关闭正在运行的旧版读卡助手..."
    SendMessage $0 0x0010 0 0 /TIMEOUT=2000
    Sleep 600
  ${EndIf}
  ; 兜底：若存在旧版进程未退出，等待释放文件锁
  nsExec::ExecToLog 'taskkill /F /IM ${APP_EXE}'
  Sleep 250
FunctionEnd

Function un.StopRunningHelper
  FindWindow $0 "LenenIdCardReaderTrayWnd" ""
  ${If} $0 != 0
    SendMessage $0 0x0010 0 0 /TIMEOUT=2000
    Sleep 600
  ${EndIf}
  nsExec::ExecToLog 'taskkill /F /IM ${APP_EXE}'
  Sleep 250
FunctionEnd

Section "核心程序与官方驱动" SecMain
  SectionIn RO
  Call StopRunningHelper

  SetOutPath "$INSTDIR"
  File "${BIN_DIR}\${APP_EXE}"
  File "${KAER_DIR}\sdtapi.dll"
  File "${KAER_DIR}\wlt.dll"
  File "${KAER_DIR}\license.dat"

  ; 自动检测是否已安装公安部 USB-SAM 驱动 (USBDrv.sys)，未安装则静默安装对应 64/32 位官方 MSI
  InitPluginsDir
  ${If} ${RunningX64}
    ${DisableX64FSRedirection}
    IfFileExists "$WINDIR\System32\drivers\USBDrv.sys" drv_already_ok 0
    ${EnableX64FSRedirection}
    DetailPrint "正在静默安装公安部 64 位 USB 身份证读卡器驱动..."
    File "/oname=$PLUGINSDIR\USBDrv3.0-x64.msi" "${DRV_X64}"
    ExecWait '"$SYSDIR\msiexec.exe" /i "$PLUGINSDIR\USBDrv3.0-x64.msi" /qn /norestart' $1
    DetailPrint "64 位驱动安装返回码: $1"
    Goto drv_done
  ${Else}
    IfFileExists "$WINDIR\System32\drivers\USBDrv.sys" drv_already_ok 0
    DetailPrint "正在静默安装公安部 32 位 USB 身份证读卡器驱动..."
    File "/oname=$PLUGINSDIR\USBDrv3.0-x86.msi" "${DRV_X86}"
    ExecWait '"$SYSDIR\msiexec.exe" /i "$PLUGINSDIR\USBDrv3.0-x86.msi" /qn /norestart' $1
    DetailPrint "32 位驱动安装返回码: $1"
    Goto drv_done
  ${EndIf}

drv_already_ok:
  ${If} ${RunningX64}
    ${EnableX64FSRedirection}
  ${EndIf}
  DetailPrint "检测到系统已安装公安部 USB-SAM 驱动，跳过重复安装。"

drv_done:
  ; 写入开机自启动（当前用户，支持托盘菜单随时一键勾选关闭）
  WriteRegStr HKCU "${RUN_KEY}" "LenenIdCardReader" '"$INSTDIR\${APP_EXE}"'

  ; 创建桌面与开始菜单快捷方式
  CreateDirectory "$SMPROGRAMS\${APP_NAME}"
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0
  CreateShortCut "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk" "$INSTDIR\Uninstall.exe"
  CreateShortCut "$DESKTOP\${APP_NAME}.lnk" "$INSTDIR\${APP_EXE}" "" "$INSTDIR\${APP_EXE}" 0

  ; 注册控制面板标准卸载信息
  WriteUninstaller "$INSTDIR\Uninstall.exe"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayName" "${APP_NAME}"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayVersion" "${APP_VER}"
  WriteRegStr HKLM "${UNINST_KEY}" "Publisher" "${APP_PUB}"
  WriteRegStr HKLM "${UNINST_KEY}" "DisplayIcon" "$INSTDIR\${APP_EXE}"
  WriteRegStr HKLM "${UNINST_KEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKLM "${UNINST_KEY}" "UninstallString" '"$INSTDIR\Uninstall.exe"'
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoModify" 1
  WriteRegDWORD HKLM "${UNINST_KEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  Call un.StopRunningHelper

  DeleteRegValue HKCU "${RUN_KEY}" "LenenIdCardReader"
  DeleteRegKey HKLM "${UNINST_KEY}"

  Delete "$DESKTOP\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\${APP_NAME}.lnk"
  Delete "$SMPROGRAMS\${APP_NAME}\卸载 ${APP_NAME}.lnk"
  RMDir "$SMPROGRAMS\${APP_NAME}"

  Delete "$INSTDIR\${APP_EXE}"
  Delete "$INSTDIR\sdtapi.dll"
  Delete "$INSTDIR\wlt.dll"
  Delete "$INSTDIR\license.dat"
  Delete "$INSTDIR\Uninstall.exe"
  RMDir "$INSTDIR"
SectionEnd
