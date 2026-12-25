/*
 * 乐恩身份证读卡助手（Windows 原生 32 位绿色版）
 * - 零外部运行时依赖：直接调用同目录下的 sdtapi.dll + wlt.dll (+ license.dat)
 * - 仅监听本机回环 127.0.0.1:19196，提供 HTTP + SSE 接口并带 CORS / Private-Network 响应头
 * - 内存内直接将 WLT 1024B 照片解码并封装为标准 24 位 BMP Base64（不写磁盘临时文件，RGB->BGR 通道修正）
 * - 编译命令 (Linux 交叉编译):
 *     i686-w64-mingw32-gcc -O2 -Wall -Wextra -s -o 乐恩读卡助手.exe lenen-reader-win32.c -lws2_32 -lwinmm
 */
#define _WIN32_WINNT 0x0600
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <mmsystem.h>
#include <process.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <stdint.h>

#define APP_VERSION "1.0.0"
#define LISTEN_PORT 19196
#define MAX_SSE_CLIENTS 32
#define PHOTO_W 102
#define PHOTO_H 126
#define RAW_RGB_BYTES (PHOTO_W * PHOTO_H * 3)         /* 38556 */
#define BMP_STRIDE (((PHOTO_W * 3) + 3) & ~3)         /* 308 */
#define BMP_TOTAL_BYTES (54 + BMP_STRIDE * PHOTO_H)   /* 38862 */

/* ---- sdtapi.dll (__stdcall) ---- */
typedef int (__stdcall *fn_SDT_OpenPort)(int iPort);
typedef int (__stdcall *fn_SDT_ClosePort)(int iPort);
typedef int (__stdcall *fn_SDT_ResetSAM)(int iPort, int iIfOpen);
typedef int (__stdcall *fn_SDT_GetSAMIDToStr)(int iPort, char *pcSAMID, int iIfOpen);
typedef int (__stdcall *fn_SDT_StartFindIDCard)(int iPort, unsigned char *pucIIN, int iIfOpen);
typedef int (__stdcall *fn_SDT_SelectIDCard)(int iPort, unsigned char *pucSN, int iIfOpen);
typedef int (__stdcall *fn_SDT_ReadBaseMsg)(
    int iPort,
    unsigned char *pucCHMsg, unsigned int *puiCHMsgLen,
    unsigned char *pucPHMsg, unsigned int *puiPHMsgLen,
    int iIfOpen
);

/* ---- wlt.dll (__cdecl) ---- */
typedef int (__cdecl *fn_wlt_unpack)(const unsigned char *src, unsigned char *dst, int bmpSave);

static HMODULE g_sdt_mod = NULL;
static HMODULE g_wlt_mod = NULL;
static fn_SDT_OpenPort        pSDT_OpenPort        = NULL;
static fn_SDT_ClosePort       pSDT_ClosePort       = NULL;
static fn_SDT_ResetSAM        pSDT_ResetSAM        = NULL;
static fn_SDT_GetSAMIDToStr   pSDT_GetSAMIDToStr   = NULL;
static fn_SDT_StartFindIDCard pSDT_StartFindIDCard = NULL;
static fn_SDT_SelectIDCard    pSDT_SelectIDCard    = NULL;
static fn_SDT_ReadBaseMsg     pSDT_ReadBaseMsg     = NULL;
static fn_wlt_unpack          pWltUnpack           = NULL;

static volatile LONG g_running = 1;
static SOCKET g_listen_sock = INVALID_SOCKET;

static CRITICAL_SECTION g_sam_cs;
static int  g_port = 0;
static int  g_connected = 0;
static char g_sam_id[96] = "";
static DWORD g_last_connect_try = 0;

static CRITICAL_SECTION g_sse_cs;
static SOCKET g_sse_clients[MAX_SSE_CLIENTS];

static const char *NATIONS[57] = {
    "", "汉族", "蒙古族", "回族", "藏族", "维吾尔族", "苗族",
    "彝族", "壮族", "布依族", "朝鲜族", "满族", "侗族",
    "瑶族", "白族", "土家族", "哈尼族", "哈萨克族", "傣族",
    "黎族", "傈僳族", "佤族", "畲族", "高山族", "拉祜族",
    "水族", "东乡族", "纳西族", "景颇族", "柯尔克孜族", "土族",
    "达斡尔族", "仫佬族", "羌族", "布朗族", "撒拉族", "毛南族",
    "仡佬族", "锡伯族", "阿昌族", "普米族", "塔吉克族", "怒族",
    "乌孜别克族", "俄罗斯族", "鄂温克族", "德昂族", "保安族", "裕固族",
    "京族", "塔塔尔族", "独龙族", "鄂伦春族", "赫哲族", "门巴族",
    "珞巴族", "基诺族"
};

/* ---- 通用工具 ---- */
static int send_all(SOCKET s, const char *buf, int len) {
    int sent = 0;
    while (sent < len) {
        int n = send(s, buf + sent, len - sent, 0);
        if (n <= 0) return -1;
        sent += n;
    }
    return 0;
}

static void json_escape(const char *src, char *dst, size_t dst_sz) {
    size_t o = 0;
    for (const unsigned char *p = (const unsigned char *)src; *p && o + 7 < dst_sz; p++) {
        if (*p == '"') { dst[o++] = '\\'; dst[o++] = '"'; }
        else if (*p == '\\') { dst[o++] = '\\'; dst[o++] = '\\'; }
        else if (*p == '\n') { dst[o++] = '\\'; dst[o++] = 'n'; }
        else if (*p == '\r') { dst[o++] = '\\'; dst[o++] = 'r'; }
        else if (*p == '\t') { dst[o++] = '\\'; dst[o++] = 't'; }
        else if (*p < 0x20) {
            o += (size_t)snprintf(dst + o, dst_sz - o, "\\u%04x", *p);
        } else {
            dst[o++] = (char)*p;
        }
    }
    dst[o] = '\0';
}

static void utf16le_field_to_utf8(const unsigned char *buf, int offset_bytes, int len_bytes, char *out, int out_sz) {
    int wchars = len_bytes / 2;
    wchar_t tmp[128];
    if (wchars >= 127) wchars = 127;
    memcpy(tmp, buf + offset_bytes, (size_t)(wchars * 2));
    tmp[wchars] = 0;
    while (wchars > 0 && (tmp[wchars - 1] == L' ' || tmp[wchars - 1] == L'\0' || tmp[wchars - 1] == 0x3000)) {
        tmp[--wchars] = 0;
    }
    int start = 0;
    while (start < wchars && (tmp[start] == L' ' || tmp[start] == 0x3000)) start++;
    if (start >= wchars) {
        out[0] = '\0';
        return;
    }
    int n = WideCharToMultiByte(CP_UTF8, 0, tmp + start, wchars - start, out, out_sz - 1, NULL, NULL);
    out[n > 0 ? n : 0] = '\0';
}

static void fmt_date8(const char *in, char *out, size_t out_sz) {
    if (strlen(in) == 8) {
        int all_digit = 1;
        for (int i = 0; i < 8; i++) {
            if (in[i] < '0' || in[i] > '9') { all_digit = 0; break; }
        }
        if (all_digit) {
            snprintf(out, out_sz, "%.4s-%.2s-%.2s", in, in + 4, in + 6);
            return;
        }
    }
    snprintf(out, out_sz, "%s", in);
}

static void base64_encode(const unsigned char *in, size_t in_len, char *out) {
    static const char tbl[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    size_t i = 0, o = 0;
    while (i < in_len) {
        uint32_t a = in[i++];
        uint32_t b = (i < in_len) ? in[i++] : 0;
        uint32_t c = (i < in_len) ? in[i++] : 0;
        uint32_t t = (a << 16) | (b << 8) | c;
        out[o++] = tbl[(t >> 18) & 63];
        out[o++] = tbl[(t >> 12) & 63];
        out[o++] = (i > in_len + 1) ? '=' : tbl[(t >> 6) & 63];
        out[o++] = (i > in_len) ? '=' : tbl[t & 63];
    }
    /* Fix padding precisely */
    size_t mod = in_len % 3;
    if (mod == 1) { out[o - 2] = '='; out[o - 1] = '='; }
    else if (mod == 2) { out[o - 1] = '='; }
    out[o] = '\0';
}

/* 将 wlt.dll!unpack 输出的 102x126 底向上 RGB24 (38556B) 封装为标准 24 位 BMP Data URL */
static char *decode_wlt_to_bmp_data_url(const unsigned char *wlt_buf, unsigned int wlt_len) {
    if (!pWltUnpack || !wlt_buf || wlt_len < 1024) return NULL;
    unsigned char *rgb = (unsigned char *)calloc(1, RAW_RGB_BYTES + 256);
    if (!rgb) return NULL;
    int rc = pWltUnpack(wlt_buf, rgb, 0);
    if (rc != 1) {
        free(rgb);
        return NULL;
    }
    unsigned char *bmp = (unsigned char *)calloc(1, BMP_TOTAL_BYTES);
    if (!bmp) {
        free(rgb);
        return NULL;
    }
    /* BITMAPFILEHEADER (14 bytes) */
    bmp[0] = 'B'; bmp[1] = 'M';
    uint32_t fsize = BMP_TOTAL_BYTES;
    uint32_t offbits = 54;
    memcpy(bmp + 2, &fsize, 4);
    memcpy(bmp + 10, &offbits, 4);
    /* BITMAPINFOHEADER (40 bytes) */
    uint32_t bisize = 40;
    int32_t  biw = PHOTO_W;
    int32_t  bih = PHOTO_H;
    uint16_t biplanes = 1;
    uint16_t bibit = 24;
    uint32_t biimg = BMP_STRIDE * PHOTO_H;
    memcpy(bmp + 14, &bisize, 4);
    memcpy(bmp + 18, &biw, 4);
    memcpy(bmp + 22, &bih, 4);
    memcpy(bmp + 26, &biplanes, 2);
    memcpy(bmp + 28, &bibit, 2);
    memcpy(bmp + 34, &biimg, 4);

    /* 逐行写入 BMP（RGB -> BGR 交换，每行末尾自动补 2 字节 0 对齐至 308B） */
    for (int row = 0; row < PHOTO_H; row++) {
        const unsigned char *srow = rgb + (size_t)row * (PHOTO_W * 3);
        unsigned char *drow = bmp + 54 + (size_t)row * BMP_STRIDE;
        for (int col = 0; col < PHOTO_W; col++) {
            drow[col * 3 + 0] = srow[col * 3 + 2]; /* B */
            drow[col * 3 + 1] = srow[col * 3 + 1]; /* G */
            drow[col * 3 + 2] = srow[col * 3 + 0]; /* R */
        }
    }
    free(rgb);

    const char *prefix = "data:image/bmp;base64,";
    size_t prefix_len = strlen(prefix);
    size_t b64_len = ((BMP_TOTAL_BYTES + 2) / 3) * 4;
    char *url = (char *)malloc(prefix_len + b64_len + 1);
    if (!url) {
        free(bmp);
        return NULL;
    }
    memcpy(url, prefix, prefix_len);
    base64_encode(bmp, BMP_TOTAL_BYTES, url + prefix_len);
    free(bmp);
    return url;
}

/* ---- SSE 广播 ---- */
static void sse_init(void) {
    InitializeCriticalSection(&g_sse_cs);
    for (int i = 0; i < MAX_SSE_CLIENTS; i++) g_sse_clients[i] = INVALID_SOCKET;
}

static int sse_add(SOCKET s) {
    int slot = -1;
    EnterCriticalSection(&g_sse_cs);
    for (int i = 0; i < MAX_SSE_CLIENTS; i++) {
        if (g_sse_clients[i] == INVALID_SOCKET) {
            g_sse_clients[i] = s;
            slot = i;
            break;
        }
    }
    LeaveCriticalSection(&g_sse_cs);
    return slot;
}

static void sse_remove(SOCKET s) {
    EnterCriticalSection(&g_sse_cs);
    for (int i = 0; i < MAX_SSE_CLIENTS; i++) {
        if (g_sse_clients[i] == s) g_sse_clients[i] = INVALID_SOCKET;
    }
    LeaveCriticalSection(&g_sse_cs);
}

static void sse_broadcast(const char *event_name, const char *json_payload) {
    size_t need = strlen(event_name) + strlen(json_payload) + 32;
    char *msg = (char *)malloc(need);
    if (!msg) return;
    int len = snprintf(msg, need, "event: %s\ndata: %s\n\n", event_name, json_payload);
    EnterCriticalSection(&g_sse_cs);
    for (int i = 0; i < MAX_SSE_CLIENTS; i++) {
        if (g_sse_clients[i] != INVALID_SOCKET) {
            if (send_all(g_sse_clients[i], msg, len) != 0) {
                closesocket(g_sse_clients[i]);
                g_sse_clients[i] = INVALID_SOCKET;
            }
        }
    }
    LeaveCriticalSection(&g_sse_cs);
    free(msg);
}

/* ---- SAM 读卡器状态与读取 ---- */
static void build_status_json(char *out, size_t out_sz) {
    char esc_sam[200];
    int conn = 0;
    EnterCriticalSection(&g_sam_cs);
    conn = g_connected;
    json_escape(g_sam_id, esc_sam, sizeof(esc_sam));
    LeaveCriticalSection(&g_sam_cs);
    snprintf(out, out_sz,
        "{\"ok\":true,\"service\":\"lenen-idcard-bridge\",\"version\":\"%s\","
        "\"platform\":\"win32\",\"reader_connected\":%s,\"sam_id\":\"%s\",\"photo_decoder\":\"%s\"}",
        APP_VERSION,
        conn ? "true" : "false",
        esc_sam,
        pWltUnpack ? "wlt.dll" : "none"
    );
}

static void sam_close_locked(void) {
    if (g_port > 0 && pSDT_ClosePort) {
        pSDT_ClosePort(g_port);
    }
    g_port = 0;
    g_connected = 0;
    g_sam_id[0] = '\0';
}

static int sam_ensure_connected_locked(int force) {
    if (g_connected && g_port > 0) return 1;
    DWORD now = GetTickCount();
    if (!force && g_last_connect_try != 0 && (now - g_last_connect_try) < 1500) {
        return 0;
    }
    g_last_connect_try = now;
    sam_close_locked();
    if (!pSDT_OpenPort || !pSDT_GetSAMIDToStr) return 0;
    for (int port = 1001; port <= 1016; port++) {
        if (pSDT_OpenPort(port) == 0x90) {
            char sam[96] = {0};
            if (pSDT_GetSAMIDToStr(port, sam, 0) == 0x90) {
                g_port = port;
                g_connected = 1;
                snprintf(g_sam_id, sizeof(g_sam_id), "%s", sam);
                return 1;
            }
            pSDT_ClosePort(port);
        }
    }
    return 0;
}

/* 返回动态分配的 card JSON 字符串（调用方负责 free）；无卡/错误返回 NULL 并设置 out_code */
static char *sam_read_card_locked(int allow_reset_retry, char *out_code, size_t code_sz) {
    if (!sam_ensure_connected_locked(allow_reset_retry)) {
        snprintf(out_code, code_sz, "NO_READER");
        return NULL;
    }
    unsigned char iin[16] = {0};
    unsigned char sn[16] = {0};
    int r1 = pSDT_StartFindIDCard(g_port, iin, 0);
    if (r1 != 0x9F) {
        if (r1 != 0x80) {
            /* 可能是 USB 拔出，核验 SAM 状态 */
            char check_sam[96] = {0};
            if (pSDT_GetSAMIDToStr(g_port, check_sam, 0) != 0x90) {
                sam_close_locked();
                snprintf(out_code, code_sz, "NO_READER");
                return NULL;
            }
        }
        if (allow_reset_retry && pSDT_ResetSAM) {
            pSDT_ResetSAM(g_port, 0);
            Sleep(120);
            r1 = pSDT_StartFindIDCard(g_port, iin, 0);
        }
        if (r1 != 0x9F) {
            snprintf(out_code, code_sz, "NO_CARD");
            return NULL;
        }
    }
    int r2 = pSDT_SelectIDCard(g_port, sn, 0);
    if (r2 != 0x90) {
        snprintf(out_code, code_sz, "SELECT_FAIL");
        return NULL;
    }
    unsigned char ch_msg[512] = {0};
    unsigned int  ch_len = sizeof(ch_msg);
    unsigned char ph_msg[2048] = {0};
    unsigned int  ph_len = sizeof(ph_msg);
    int r3 = pSDT_ReadBaseMsg(g_port, ch_msg, &ch_len, ph_msg, &ph_len, 0);
    if (r3 != 0x90 || ch_len < 256) {
        snprintf(out_code, code_sz, "READ_FAIL");
        return NULL;
    }

    char name[128], sex_code[16], nation_code[16], birth_raw[32], birth[32];
    char addr[256], idcard[64], dept[128], vfrom_raw[32], vfrom[32], vto_raw[32], vto[32];
    utf16le_field_to_utf8(ch_msg, 0,   30, name, sizeof(name));
    utf16le_field_to_utf8(ch_msg, 30,  2,  sex_code, sizeof(sex_code));
    utf16le_field_to_utf8(ch_msg, 32,  4,  nation_code, sizeof(nation_code));
    utf16le_field_to_utf8(ch_msg, 36,  16, birth_raw, sizeof(birth_raw));
    utf16le_field_to_utf8(ch_msg, 52,  70, addr, sizeof(addr));
    utf16le_field_to_utf8(ch_msg, 122, 36, idcard, sizeof(idcard));
    utf16le_field_to_utf8(ch_msg, 158, 30, dept, sizeof(dept));
    utf16le_field_to_utf8(ch_msg, 188, 16, vfrom_raw, sizeof(vfrom_raw));
    utf16le_field_to_utf8(ch_msg, 204, 16, vto_raw, sizeof(vto_raw));

    for (char *p = idcard; *p; p++) {
        if (*p == 'x') *p = 'X';
    }
    const char *sex = (strcmp(sex_code, "1") == 0) ? "男" : ((strcmp(sex_code, "2") == 0) ? "女" : "");
    int ncode = atoi(nation_code);
    const char *eth = (ncode >= 1 && ncode <= 56) ? NATIONS[ncode] : nation_code;
    fmt_date8(birth_raw, birth, sizeof(birth));
    fmt_date8(vfrom_raw, vfrom, sizeof(vfrom));
    fmt_date8(vto_raw, vto, sizeof(vto));

    char *photo_url = decode_wlt_to_bmp_data_url(ph_msg, ph_len);

    char e_name[256], e_eth[64], e_addr[512], e_id[96], e_dept[256], e_vf[64], e_vt[64];
    json_escape(name, e_name, sizeof(e_name));
    json_escape(eth, e_eth, sizeof(e_eth));
    json_escape(addr, e_addr, sizeof(e_addr));
    json_escape(idcard, e_id, sizeof(e_id));
    json_escape(dept, e_dept, sizeof(e_dept));
    json_escape(vfrom, e_vf, sizeof(e_vf));
    json_escape(vto, e_vt, sizeof(e_vt));

    /* 脱敏终端日志（不输出完整身份证号与住址） */
    char masked_id[32] = "***";
    if (strlen(idcard) == 18) {
        snprintf(masked_id, sizeof(masked_id), "%.6s********%.4s", idcard, idcard + 14);
    }
    printf("[乐恩读卡助手] 读卡成功: %s (%s) %s %s\n",
           name[0] ? "已识别" : "未知", sex, masked_id, photo_url ? "[含证件照]" : "[无照片]");
    fflush(stdout);

    /* Unix 毫秒时间戳 */
    FILETIME ft;
    GetSystemTimeAsFileTime(&ft);
    uint64_t ticks = ((uint64_t)ft.dwHighDateTime << 32) | ft.dwLowDateTime;
    uint64_t read_at_ms = (ticks - 116444736000000000ULL) / 10000ULL;

    size_t photo_sz = photo_url ? strlen(photo_url) : 4;
    size_t out_cap = photo_sz + 2048;
    char *json = (char *)malloc(out_cap);
    if (!json) {
        free(photo_url);
        snprintf(out_code, code_sz, "OOM");
        return NULL;
    }
    snprintf(json, out_cap,
        "{\"name\":\"%s\",\"sex\":\"%s\",\"ethnicity\":\"%s\",\"birth\":\"%s\","
        "\"address\":\"%s\",\"idcard\":\"%s\",\"dept\":\"%s\","
        "\"valid_from\":\"%s\",\"valid_to\":\"%s\","
        "\"photo_b64\":%s%s%s,\"has_wlt\":%s,\"read_at\":%llu}",
        e_name, sex, e_eth, birth,
        e_addr, e_id, e_dept,
        e_vf, e_vt,
        photo_url ? "\"" : "", photo_url ? photo_url : "null", photo_url ? "\"" : "",
        ph_len >= 1024 ? "true" : "false",
        (unsigned long long)read_at_ms
    );
    free(photo_url);
    snprintf(out_code, code_sz, "OK");
    return json;
}

static unsigned __stdcall beep_thread(void *arg) {
    (void)arg;
    Beep(1320, 85);
    return 0;
}

static void play_ok_beep(void) {
    uintptr_t h = _beginthreadex(NULL, 0, beep_thread, NULL, 0, NULL);
    if (h) CloseHandle((HANDLE)h);
}

static unsigned __stdcall poller_thread(void *arg) {
    (void)arg;
    int last_conn = -1;
    while (g_running) {
        char code[32] = "";
        int now_conn = 0;
        char *card_json = NULL;

        EnterCriticalSection(&g_sam_cs);
        card_json = sam_read_card_locked(0, code, sizeof(code));
        now_conn = g_connected;
        LeaveCriticalSection(&g_sam_cs);

        if (now_conn != last_conn) {
            last_conn = now_conn;
            char st[512];
            build_status_json(st, sizeof(st));
            if (now_conn) {
                printf("[乐恩读卡助手] 读卡器已连接 (USB端口 %d, SAM: %s)\n", g_port, g_sam_id);
            } else {
                printf("[乐恩读卡助手] 等待读卡器插入 USB...\n");
            }
            fflush(stdout);
            sse_broadcast("status", st);
        }
        if (card_json) {
            play_ok_beep();
            sse_broadcast("card", card_json);
            free(card_json);
        }
        Sleep(250);
    }
    return 0;
}

/* ---- HTTP 服务 ---- */
static const char *CORS_HDRS =
    "Access-Control-Allow-Origin: *\r\n"
    "Access-Control-Allow-Methods: GET, POST, OPTIONS\r\n"
    "Access-Control-Allow-Headers: Content-Type, Cache-Control\r\n"
    "Access-Control-Allow-Private-Network: true\r\n"
    "Cache-Control: no-store\r\n";

static void http_send_response(SOCKET s, const char *status, const char *ctype, const char *body, size_t body_len) {
    char hdr[1024];
    int hlen = snprintf(hdr, sizeof(hdr),
        "HTTP/1.1 %s\r\n"
        "%s"
        "Content-Type: %s\r\n"
        "Content-Length: %u\r\n"
        "Connection: close\r\n\r\n",
        status, CORS_HDRS, ctype, (unsigned)body_len
    );
    send_all(s, hdr, hlen);
    if (body && body_len > 0) send_all(s, body, (int)body_len);
}

static unsigned __stdcall client_thread(void *arg) {
    SOCKET s = (SOCKET)(uintptr_t)arg;
    DWORD timeout = 5000;
    setsockopt(s, SOL_SOCKET, SO_RCVTIMEO, (const char *)&timeout, sizeof(timeout));
    setsockopt(s, SOL_SOCKET, SO_SNDTIMEO, (const char *)&timeout, sizeof(timeout));

    char req[4096];
    int n = recv(s, req, sizeof(req) - 1, 0);
    if (n <= 0) {
        closesocket(s);
        return 0;
    }
    req[n] = '\0';

    char method[16] = "", path[256] = "";
    if (sscanf(req, "%15s %255s", method, path) != 2) {
        closesocket(s);
        return 0;
    }
    char *q = strchr(path, '?');
    if (q) *q = '\0';

    if (strcmp(method, "OPTIONS") == 0) {
        http_send_response(s, "204 No Content", "text/plain", "", 0);
        closesocket(s);
        return 0;
    }

    if (strcmp(method, "GET") == 0 && strcmp(path, "/health") == 0) {
        char st[512];
        build_status_json(st, sizeof(st));
        http_send_response(s, "200 OK", "application/json; charset=utf-8", st, strlen(st));
        closesocket(s);
        return 0;
    }

    if (strcmp(method, "POST") == 0 && strcmp(path, "/reset-debounce") == 0) {
        const char *ok = "{\"ok\":true}";
        http_send_response(s, "200 OK", "application/json; charset=utf-8", ok, strlen(ok));
        closesocket(s);
        return 0;
    }

    if (strcmp(method, "GET") == 0 && strcmp(path, "/read") == 0) {
        char code[32] = "";
        EnterCriticalSection(&g_sam_cs);
        char *card_json = sam_read_card_locked(1, code, sizeof(code));
        LeaveCriticalSection(&g_sam_cs);
        if (card_json) {
            play_ok_beep();
            size_t cap = strlen(card_json) + 64;
            char *resp = (char *)malloc(cap);
            if (resp) {
                int len = snprintf(resp, cap, "{\"ok\":true,\"card\":%s}", card_json);
                http_send_response(s, "200 OK", "application/json; charset=utf-8", resp, (size_t)len);
                free(resp);
            }
            free(card_json);
        } else if (strcmp(code, "NO_READER") == 0) {
            const char *err = "{\"ok\":false,\"code\":\"NO_READER\",\"error\":\"未检测到身份证读卡器，请检查 USB 连接与驱动安装\"}";
            http_send_response(s, "200 OK", "application/json; charset=utf-8", err, strlen(err));
        } else {
            const char *err = "{\"ok\":false,\"code\":\"NO_CARD\",\"error\":\"感应区未检测到身份证，请拿开重放或放卡后重试\"}";
            http_send_response(s, "200 OK", "application/json; charset=utf-8", err, strlen(err));
        }
        closesocket(s);
        return 0;
    }

    if (strcmp(method, "GET") == 0 && strcmp(path, "/events") == 0) {
        char hdr[1024];
        int hlen = snprintf(hdr, sizeof(hdr),
            "HTTP/1.1 200 OK\r\n"
            "%s"
            "Content-Type: text/event-stream; charset=utf-8\r\n"
            "Connection: keep-alive\r\n"
            "X-Accel-Buffering: no\r\n\r\n",
            CORS_HDRS
        );
        if (send_all(s, hdr, hlen) != 0) {
            closesocket(s);
            return 0;
        }
        char st[512], init_evt[640];
        build_status_json(st, sizeof(st));
        int elen = snprintf(init_evt, sizeof(init_evt), "event: status\ndata: %s\n\n", st);
        if (send_all(s, init_evt, elen) != 0) {
            closesocket(s);
            return 0;
        }
        if (sse_add(s) < 0) {
            closesocket(s);
            return 0;
        }
        /* 保持 SSE 长连接并每 15 秒发送保活心跳 */
        int ticks = 0;
        while (g_running) {
            Sleep(500);
            ticks++;
            if (ticks >= 30) {
                ticks = 0;
                if (send_all(s, ": ping\n\n", 8) != 0) break;
            }
            /* 检测客户端是否已断开 */
            fd_set rset;
            FD_ZERO(&rset);
            FD_SET(s, &rset);
            struct timeval tv = {0, 0};
            if (select(0, &rset, NULL, NULL, &tv) > 0) {
                char dummy[16];
                int rn = recv(s, dummy, sizeof(dummy), 0);
                if (rn <= 0) break;
            }
        }
        sse_remove(s);
        closesocket(s);
        return 0;
    }

    if (strcmp(method, "GET") == 0 && strcmp(path, "/") == 0) {
        int conn = 0;
        EnterCriticalSection(&g_sam_cs);
        conn = g_connected;
        LeaveCriticalSection(&g_sam_cs);
        char html[1536];
        snprintf(html, sizeof(html),
            "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
            "<title>乐恩身份证读卡助手</title>"
            "<style>body{font-family:'Microsoft YaHei',sans-serif;max-width:520px;margin:48px auto;padding:0 16px;color:#0f172a}"
            ".card{border:1px solid #e2e8f0;border-radius:12px;padding:20px;background:#f8fafc}"
            ".ok{color:#15803d;font-weight:700}.warn{color:#b45309;font-weight:700}</style></head><body>"
            "<div class='card'><h2>乐恩身份证读卡助手 v%s</h2>"
            "<p>本地服务：<span class='ok'>运行中</span>（127.0.0.1:%d）</p>"
            "<p>读卡器状态：<span class='%s'>%s</span></p>"
            "<p>证件照解码：%s</p>"
            "<p style='color:#475569;font-size:14px'>请保持本程序在后台运行，直接打开乐恩教育网页放身份证即可自动识别。</p></div></body></html>",
            APP_VERSION, LISTEN_PORT,
            conn ? "ok" : "warn",
            conn ? "已连接（放身份证即可自动识别）" : "未检测到 USB 读卡器（请插好 USB 并确认已安装驱动）",
            pWltUnpack ? "已启用（支持自动读取证件照）" : "未找到 wlt.dll（仅文字信息）"
        );
        http_send_response(s, "200 OK", "text/html; charset=utf-8", html, strlen(html));
        closesocket(s);
        return 0;
    }

    const char *nf = "{\"ok\":false,\"error\":\"Not found\"}";
    http_send_response(s, "404 Not Found", "application/json; charset=utf-8", nf, strlen(nf));
    closesocket(s);
    return 0;
}

static BOOL WINAPI ctrl_handler(DWORD type) {
    (void)type;
    InterlockedExchange(&g_running, 0);
    if (g_listen_sock != INVALID_SOCKET) {
        closesocket(g_listen_sock);
        g_listen_sock = INVALID_SOCKET;
    }
    return TRUE;
}

static void switch_to_exe_dir(void) {
    char exe_path[MAX_PATH] = {0};
    DWORD n = GetModuleFileNameA(NULL, exe_path, MAX_PATH);
    if (n > 0 && n < MAX_PATH) {
        char *slash = strrchr(exe_path, '\\');
        if (slash) {
            *slash = '\0';
            SetCurrentDirectoryA(exe_path);
        }
    }
}

int main(void) {
    SetConsoleOutputCP(65001);
    SetConsoleTitleA("乐恩身份证读卡助手 (127.0.0.1:19196)");
    switch_to_exe_dir();

    /* 单实例防重复启动 */
    HANDLE mutex = CreateMutexA(NULL, FALSE, "Local\\LenenIdCardReaderBridge_19196");
    if (mutex && GetLastError() == ERROR_ALREADY_EXISTS) {
        printf("乐恩身份证读卡助手已在运行中（端口 %d），无需重复打开。\n", LISTEN_PORT);
        printf("按回车键关闭本窗口...\n");
        getchar();
        CloseHandle(mutex);
        return 0;
    }

    g_sdt_mod = LoadLibraryA("sdtapi.dll");
    if (!g_sdt_mod) {
        printf("[错误] 找不到 sdtapi.dll！请确认将整个文件夹完整解压后再双击运行。\n");
        printf("按回车键退出...\n");
        getchar();
        if (mutex) CloseHandle(mutex);
        return 1;
    }
    pSDT_OpenPort        = (fn_SDT_OpenPort)(void *)GetProcAddress(g_sdt_mod, "SDT_OpenPort");
    pSDT_ClosePort       = (fn_SDT_ClosePort)(void *)GetProcAddress(g_sdt_mod, "SDT_ClosePort");
    pSDT_ResetSAM        = (fn_SDT_ResetSAM)(void *)GetProcAddress(g_sdt_mod, "SDT_ResetSAM");
    pSDT_GetSAMIDToStr   = (fn_SDT_GetSAMIDToStr)(void *)GetProcAddress(g_sdt_mod, "SDT_GetSAMIDToStr");
    pSDT_StartFindIDCard = (fn_SDT_StartFindIDCard)(void *)GetProcAddress(g_sdt_mod, "SDT_StartFindIDCard");
    pSDT_SelectIDCard    = (fn_SDT_SelectIDCard)(void *)GetProcAddress(g_sdt_mod, "SDT_SelectIDCard");
    pSDT_ReadBaseMsg     = (fn_SDT_ReadBaseMsg)(void *)GetProcAddress(g_sdt_mod, "SDT_ReadBaseMsg");
    if (!pSDT_OpenPort || !pSDT_ClosePort || !pSDT_GetSAMIDToStr ||
        !pSDT_StartFindIDCard || !pSDT_SelectIDCard || !pSDT_ReadBaseMsg) {
        printf("[错误] sdtapi.dll 缺少必要导出函数。\n按回车键退出...\n");
        getchar();
        if (mutex) CloseHandle(mutex);
        return 1;
    }

    g_wlt_mod = LoadLibraryA("wlt.dll");
    if (g_wlt_mod) {
        pWltUnpack = (fn_wlt_unpack)(void *)GetProcAddress(g_wlt_mod, "unpack");
    }

    WSADATA wsa;
    if (WSAStartup(MAKEWORD(2, 2), &wsa) != 0) {
        printf("[错误] Winsock 初始化失败。\n");
        if (mutex) CloseHandle(mutex);
        return 1;
    }

    InitializeCriticalSection(&g_sam_cs);
    sse_init();
    SetConsoleCtrlHandler(ctrl_handler, TRUE);

    g_listen_sock = socket(AF_INET, SOCK_STREAM, IPPROTO_TCP);
    int opt = 1;
    setsockopt(g_listen_sock, SOL_SOCKET, SO_REUSEADDR, (const char *)&opt, sizeof(opt));
    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    addr.sin_port = htons(LISTEN_PORT);
    if (bind(g_listen_sock, (struct sockaddr *)&addr, sizeof(addr)) != 0 || listen(g_listen_sock, 16) != 0) {
        printf("[错误] 无法绑定本机端口 127.0.0.1:%d（可能被占用）。\n按回车键退出...\n", LISTEN_PORT);
        getchar();
        closesocket(g_listen_sock);
        WSACleanup();
        if (mutex) CloseHandle(mutex);
        return 1;
    }

    printf("==================================================\n");
    printf("  乐恩身份证读卡助手 v%s (Windows 原生绿色版)\n", APP_VERSION);
    printf("  本地服务: http://127.0.0.1:%d\n", LISTEN_PORT);
    printf("  照片解码: %s\n", pWltUnpack ? "wlt.dll 已加载（支持自动读证件照）" : "未找到 wlt.dll（仅读文字）");
    printf("  提示: 最小化本窗口即可，回到乐恩教育网页直接刷卡！\n");
    printf("==================================================\n");
    fflush(stdout);

    uintptr_t poll_h = _beginthreadex(NULL, 0, poller_thread, NULL, 0, NULL);
    while (g_running) {
        SOCKET c = accept(g_listen_sock, NULL, NULL);
        if (c == INVALID_SOCKET) {
            if (!g_running) break;
            Sleep(50);
            continue;
        }
        uintptr_t th = _beginthreadex(NULL, 0, client_thread, (void *)(uintptr_t)c, 0, NULL);
        if (th) CloseHandle((HANDLE)th);
        else closesocket(c);
    }

    if (poll_h) {
        WaitForSingleObject((HANDLE)poll_h, 2000);
        CloseHandle((HANDLE)poll_h);
    }
    EnterCriticalSection(&g_sam_cs);
    sam_close_locked();
    LeaveCriticalSection(&g_sam_cs);
    DeleteCriticalSection(&g_sam_cs);
    DeleteCriticalSection(&g_sse_cs);
    if (g_wlt_mod) FreeLibrary(g_wlt_mod);
    if (g_sdt_mod) FreeLibrary(g_sdt_mod);
    WSACleanup();
    if (mutex) CloseHandle(mutex);
    return 0;
}
