#!/usr/bin/env python3
"""
乐恩身份证读卡助手（Linux 免驱 USB-SAM 版）
- 零第三方依赖：纯 Python 3 标准库 + 系统 libusb-1.0.so.0
- 支持山东卡尔 KT8003(M) 及标准公安部 USB-SAM（VID=0400, PID=C35A）二代身份证读卡器
- 仅监听本机回环 127.0.0.1:19196，提供 HTTP + SSE 接口并附带 CORS / Private-Network 响应头
- 默认日志严格脱敏，不在终端/日志中打印完整身份证号与住址
"""
import ctypes
import http.server
import json
import os
import queue
import select
import signal
import socket
import socketserver
import struct
import sys
import threading
import time

VERSION = "1.2.0"
HOST = "127.0.0.1"
PORT = int(os.environ.get("LENEN_READER_PORT", "19196"))
UPSTREAM_HOST = os.environ.get("LENEN_UPSTREAM_HOST", "39.97.161.39")
UPSTREAM_PORT = int(os.environ.get("LENEN_UPSTREAM_PORT", "80"))

VID_SAM = 0x0400
PID_SAM = 0xC35A
EP_OUT = 0x01
EP_IN = 0x81

NATIONS = {
    "01": "汉族", "02": "蒙古族", "03": "回族", "04": "藏族", "05": "维吾尔族", "06": "苗族",
    "07": "彝族", "08": "壮族", "09": "布依族", "10": "朝鲜族", "11": "满族", "12": "侗族",
    "13": "瑶族", "14": "白族", "15": "土家族", "16": "哈尼族", "17": "哈萨克族", "18": "傣族",
    "19": "黎族", "20": "傈僳族", "21": "佤族", "22": "畲族", "23": "高山族", "24": "拉祜族",
    "25": "水族", "26": "东乡族", "27": "纳西族", "28": "景颇族", "29": "柯尔克孜族", "30": "土族",
    "31": "达斡尔族", "32": "仫佬族", "33": "羌族", "34": "布朗族", "35": "撒拉族", "36": "毛南族",
    "37": "仡佬族", "38": "锡伯族", "39": "阿昌族", "40": "普米族", "41": "塔吉克族", "42": "怒族",
    "43": "乌孜别克族", "44": "俄罗斯族", "45": "鄂温克族", "46": "德昂族", "47": "保安族", "48": "裕固族",
    "49": "京族", "50": "塔塔尔族", "51": "独龙族", "52": "鄂伦春族", "53": "赫哲族", "54": "门巴族",
    "55": "珞巴族", "56": "基诺族",
}


def fmt_date8(raw: str) -> str:
    s = (raw or "").strip()
    if len(s) == 8 and s.isdigit():
        return f"{s[:4]}-{s[4:6]}-{s[6:8]}"
    return s


def mask_name(name: str) -> str:
    if not name:
        return ""
    return name[0] + "*" * max(1, len(name) - 1)


def mask_id(idcard: str) -> str:
    if len(idcard) == 18:
        return idcard[:6] + "********" + idcard[-4:]
    return "***"


def load_libusb():
    for candidate in ("libusb-1.0.so.0", "libusb-1.0.so"):
        try:
            lib = ctypes.CDLL(candidate)
            break
        except OSError:
            lib = None
    if lib is None:
        raise RuntimeError("未找到 libusb-1.0.so.0，请先安装 libusb-1.0-0")
    lib.libusb_init.argtypes = [ctypes.POINTER(ctypes.c_void_p)]
    lib.libusb_init.restype = ctypes.c_int
    lib.libusb_exit.argtypes = [ctypes.c_void_p]
    lib.libusb_open_device_with_vid_pid.argtypes = [ctypes.c_void_p, ctypes.c_uint16, ctypes.c_uint16]
    lib.libusb_open_device_with_vid_pid.restype = ctypes.c_void_p
    lib.libusb_close.argtypes = [ctypes.c_void_p]
    lib.libusb_kernel_driver_active.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.libusb_kernel_driver_active.restype = ctypes.c_int
    lib.libusb_detach_kernel_driver.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.libusb_detach_kernel_driver.restype = ctypes.c_int
    lib.libusb_claim_interface.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.libusb_claim_interface.restype = ctypes.c_int
    lib.libusb_release_interface.argtypes = [ctypes.c_void_p, ctypes.c_int]
    lib.libusb_release_interface.restype = ctypes.c_int
    lib.libusb_bulk_transfer.argtypes = [
        ctypes.c_void_p, ctypes.c_uint8, ctypes.c_char_p,
        ctypes.c_int, ctypes.POINTER(ctypes.c_int), ctypes.c_uint,
    ]
    lib.libusb_bulk_transfer.restype = ctypes.c_int
    lib.libusb_strerror.argtypes = [ctypes.c_int]
    lib.libusb_strerror.restype = ctypes.c_char_p
    return lib


def build_sam_frame(cmd: int, para: int, data: bytes = b"", with_preamble: bool = True) -> bytes:
    body = bytes([cmd, para]) + data
    len_bytes = struct.pack(">H", len(body) + 1)
    chk = 0
    for b in len_bytes + body:
        chk ^= b
    frame = len_bytes + body + bytes([chk])
    return (b"\xAA\xAA\xAA\x96\x69" + frame) if with_preamble else frame


def parse_sw(resp: bytes):
    idx = resp.find(b"\xAA\xAA\xAA\x96\x69")
    if idx != -1 and len(resp) >= idx + 11:
        flen = (resp[idx + 5] << 8) | resp[idx + 6]
        sw = (resp[idx + 7], resp[idx + 8], resp[idx + 9])
        data = resp[idx + 10 : idx + 7 + flen - 1]
        return sw, data
    if len(resp) >= 6:
        flen = (resp[0] << 8) | resp[1]
        sw = (resp[2], resp[3], resp[4])
        data = resp[5 : 2 + flen - 1]
        return sw, data
    return None, b""


def parse_idcard_text(txt256: bytes) -> dict:
    def dec(a, b):
        return txt256[a:b].decode("utf-16le", errors="ignore").strip()

    name = dec(0, 30)
    sex_code = dec(30, 32)
    sex = {"1": "男", "2": "女"}.get(sex_code, "")
    nation_code = dec(32, 36)
    ethnicity = NATIONS.get(nation_code, nation_code)
    birth = fmt_date8(dec(36, 52))
    address = dec(52, 122)
    idcard = dec(122, 158).upper()
    dept = dec(158, 188)
    valid_from = fmt_date8(dec(188, 204))
    valid_to = fmt_date8(dec(204, 220))
    return {
        "name": name,
        "sex": sex,
        "ethnicity": ethnicity,
        "birth": birth,
        "address": address,
        "idcard": idcard,
        "dept": dept,
        "valid_from": valid_from,
        "valid_to": valid_to,
    }


class SamReader:
    def __init__(self):
        self.lib = load_libusb()
        self.ctx = ctypes.c_void_p()
        rc = self.lib.libusb_init(ctypes.byref(self.ctx))
        if rc != 0:
            raise RuntimeError(f"libusb_init failed: {rc}")
        self.lock = threading.Lock()
        self.handle = None
        self.preamble_mode = True
        self.sam_id = ""
        self.connected = False
        self.last_connect_try = 0.0
        self.last_idcard = ""
        self.last_read_ts = 0.0

    def close_device(self):
        if self.handle:
            try:
                self.lib.libusb_release_interface(self.handle, 0)
            except Exception:
                pass
            try:
                self.lib.libusb_close(self.handle)
            except Exception:
                pass
            self.handle = None
        self.connected = False
        self.sam_id = ""

    def shutdown(self):
        with self.lock:
            self.close_device()
            if self.ctx:
                self.lib.libusb_exit(self.ctx)
                self.ctx = None

    def _xfer(self, payload: bytes, timeout_ms: int = 1200) -> bytes:
        out_buf = ctypes.create_string_buffer(payload, len(payload))
        actual = ctypes.c_int(0)
        r = self.lib.libusb_bulk_transfer(self.handle, EP_OUT, out_buf, len(payload), ctypes.byref(actual), timeout_ms)
        if r != 0:
            raise OSError(r, f"Bulk OUT failed: {self.lib.libusb_strerror(r).decode()}")
        in_buf = ctypes.create_string_buffer(4096)
        recvd = bytearray()
        while True:
            r = self.lib.libusb_bulk_transfer(self.handle, EP_IN, in_buf, 4096, ctypes.byref(actual), timeout_ms)
            if r == 0 and actual.value > 0:
                recvd.extend(in_buf.raw[: actual.value])
                idx = recvd.find(b"\xAA\xAA\xAA\x96\x69")
                if idx != -1 and len(recvd) >= idx + 7:
                    flen = (recvd[idx + 5] << 8) | recvd[idx + 6]
                    if len(recvd) >= idx + 7 + flen:
                        break
                elif idx == -1 and len(recvd) >= 2:
                    flen = (recvd[0] << 8) | recvd[1]
                    if 3 <= flen <= 2048 and len(recvd) >= 2 + flen:
                        break
                if actual.value < 64:
                    break
            elif r == -7:
                break
            else:
                raise OSError(r, f"Bulk IN failed: {self.lib.libusb_strerror(r).decode()}")
        return bytes(recvd)

    def ensure_connected(self, force: bool = False) -> bool:
        if self.connected and self.handle:
            return True
        now = time.monotonic()
        if not force and (now - self.last_connect_try) < 1.5:
            return False
        self.last_connect_try = now
        self.close_device()
        h = self.lib.libusb_open_device_with_vid_pid(self.ctx, VID_SAM, PID_SAM)
        if not h:
            return False
        self.handle = h
        try:
            if self.lib.libusb_kernel_driver_active(h, 0) == 1:
                self.lib.libusb_detach_kernel_driver(h, 0)
            r = self.lib.libusb_claim_interface(h, 0)
            if r != 0:
                self.close_device()
                return False
            for mode in (True, False):
                try:
                    resp = self._xfer(build_sam_frame(0x12, 0xFF, with_preamble=mode), timeout_ms=700)
                    sw, data = parse_sw(resp)
                    if sw == (0x00, 0x00, 0x90):
                        self.preamble_mode = mode
                        self.sam_id = data.hex().upper()
                        self.connected = True
                        return True
                except Exception:
                    pass
            self.close_device()
            return False
        except Exception:
            self.close_device()
            return False

    def _read_once_locked(self, allow_reset_retry: bool = False):
        if not self.ensure_connected(force=allow_reset_retry):
            return None, "NO_READER"
        try:
            r1 = self._xfer(build_sam_frame(0x20, 0x01, with_preamble=self.preamble_mode), timeout_ms=600)
            sw1, _ = parse_sw(r1)
            if sw1 != (0x00, 0x00, 0x9F):
                if allow_reset_retry:
                    # 复位 SAM 射频场，尝试唤醒仍停留在感应区的卡片
                    try:
                        self._xfer(build_sam_frame(0x10, 0xFF, with_preamble=self.preamble_mode), timeout_ms=800)
                        time.sleep(0.12)
                        r1b = self._xfer(build_sam_frame(0x20, 0x01, with_preamble=self.preamble_mode), timeout_ms=600)
                        sw1, _ = parse_sw(r1b)
                    except Exception:
                        pass
                if sw1 != (0x00, 0x00, 0x9F):
                    return None, "NO_CARD"
            r2 = self._xfer(build_sam_frame(0x20, 0x02, with_preamble=self.preamble_mode), timeout_ms=600)
            sw2, _ = parse_sw(r2)
            if sw2 != (0x00, 0x00, 0x90):
                return None, "SELECT_FAIL"
            r3 = self._xfer(build_sam_frame(0x30, 0x01, with_preamble=self.preamble_mode), timeout_ms=2500)
            sw3, d3 = parse_sw(r3)
            if sw3 != (0x00, 0x00, 0x90) or len(d3) < 4 + 256:
                return None, "READ_FAIL"
            txt_len = (d3[0] << 8) | d3[1]
            wlt_len = (d3[2] << 8) | d3[3]
            txt = d3[4 : 4 + txt_len]
            info = parse_idcard_text(txt)
            info["photo_b64"] = None
            info["has_wlt"] = wlt_len > 0
            info["read_at"] = int(time.time() * 1000)
            self.last_idcard = info["idcard"]
            self.last_read_ts = time.monotonic()
            return info, "OK"
        except OSError:
            self.close_device()
            return None, "NO_READER"

    def poll(self):
        with self.lock:
            prev_conn = self.connected
            card, code = self._read_once_locked(allow_reset_retry=False)
            conn_changed = prev_conn != self.connected
            return card, code, conn_changed

    def read_now(self):
        with self.lock:
            return self._read_once_locked(allow_reset_retry=True)

    def reset_debounce(self):
        with self.lock:
            self.last_idcard = ""
            self.last_read_ts = 0.0

    def status_dict(self) -> dict:
        return {
            "ok": True,
            "service": "lenen-idcard-bridge",
            "version": VERSION,
            "platform": "linux",
            "reader_connected": self.connected,
            "sam_id": self.sam_id,
            "photo_decoder": "none",
        }


class EventHub:
    def __init__(self):
        self.lock = threading.Lock()
        self.subs = set()

    def subscribe(self) -> queue.Queue:
        q = queue.Queue(maxsize=32)
        with self.lock:
            self.subs.add(q)
        return q

    def unsubscribe(self, q: queue.Queue):
        with self.lock:
            self.subs.discard(q)

    def broadcast(self, event_name: str, payload: dict):
        msg = f"event: {event_name}\ndata: {json.dumps(payload, ensure_ascii=False)}\n\n".encode("utf-8")
        with self.lock:
            dead = []
            for q in self.subs:
                try:
                    q.put_nowait(msg)
                except queue.Full:
                    dead.append(q)
            for q in dead:
                self.subs.discard(q)


READER = None
HUB = EventHub()
STOP_EVT = threading.Event()


def poll_loop():
    last_status_conn = None
    while not STOP_EVT.is_set():
        card, code, conn_changed = READER.poll()
        if conn_changed or last_status_conn is None:
            last_status_conn = READER.connected
            st = READER.status_dict()
            if st["reader_connected"]:
                print(f"[乐恩读卡助手] 读卡器已连接 (SAM: {st['sam_id'][:12]}...)", flush=True)
            else:
                print("[乐恩读卡助手] 等待读卡器插入 USB...", flush=True)
            HUB.broadcast("status", st)
        if card:
            print(f"[乐恩读卡助手] 读卡成功: {mask_name(card['name'])} ({card['sex']}) {mask_id(card['idcard'])}", flush=True)
            HUB.broadcast("card", card)
        STOP_EVT.wait(0.25)


class ThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


class Handler(http.server.BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, format, *args):
        return

    def _send_cors(self):
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Cache-Control")
        self.send_header("Access-Control-Allow-Private-Network", "true")
        self.send_header("Cache-Control", "no-store")

    def _send_json(self, status: int, data: dict):
        body = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self._send_cors()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _proxy_upstream(self):
        try:
            up = socket.create_connection((UPSTREAM_HOST, UPSTREAM_PORT), timeout=8)
        except OSError as e:
            self._send_json(502, {"ok": False, "error": f"连接上游乐恩服务器失败: {e}"})
            return
        try:
            lines = [f"{self.command} {self.path} HTTP/1.1"]
            for k, v in self.headers.items():
                lk = k.lower()
                if lk in ("host", "connection", "origin", "referer"):
                    continue
                lines.append(f"{k}: {v}")
            lines.append(f"Host: {UPSTREAM_HOST}")
            lines.append(f"Origin: http://{UPSTREAM_HOST}")
            lines.append("Connection: close")
            head = ("\r\n".join(lines) + "\r\n\r\n").encode("latin1")
            up.sendall(head)
            cl = int(self.headers.get("Content-Length") or "0")
            if cl > 0:
                rem = cl
                while rem > 0:
                    chunk = self.rfile.read(min(16384, rem))
                    if not chunk:
                        break
                    up.sendall(chunk)
                    rem -= len(chunk)
            up.settimeout(None)
            self.connection.settimeout(None)
            while not STOP_EVT.is_set():
                r, _, _ = select.select([up], [], [], 15.0)
                if not r:
                    continue
                data = up.recv(16384)
                if not data:
                    break
                self.connection.sendall(data)
        except OSError:
            pass
        finally:
            try:
                up.close()
            except OSError:
                pass
            self.close_connection = True

    def _strip_reader_prefix(self, raw_path: str):
        p = raw_path.split("?", 1)[0]
        if p.startswith("/__reader/"):
            return True, p[len("/__reader"):]
        if p in ("/health", "/read", "/events", "/reset-debounce", "/reader-status"):
            return True, p
        return False, p

    def do_OPTIONS(self):
        is_r, _ = self._strip_reader_prefix(self.path)
        if not is_r:
            self._proxy_upstream()
            return
        self.send_response(204)
        self._send_cors()
        self.send_header("Content-Length", "0")
        self.end_headers()

    def do_POST(self):
        is_r, path = self._strip_reader_prefix(self.path)
        if not is_r:
            self._proxy_upstream()
            return
        if path == "/reset-debounce":
            READER.reset_debounce()
            self._send_json(200, {"ok": True})
            return
        self._send_json(404, {"ok": False, "error": "Not found"})

    def do_GET(self):
        is_r, path = self._strip_reader_prefix(self.path)
        if not is_r:
            self._proxy_upstream()
            return
        if path == "/health":
            self._send_json(200, READER.status_dict())
            return
        if path == "/read":
            card, code = READER.read_now()
            if card:
                print(f"[乐恩读卡助手] 手动读卡成功: {mask_name(card['name'])} ({card['sex']}) {mask_id(card['idcard'])}", flush=True)
                self._send_json(200, {"ok": True, "card": card})
            elif code == "NO_READER":
                self._send_json(200, {"ok": False, "code": "NO_READER", "error": "未检测到身份证读卡器，请检查 USB 连接与 udev 权限"})
            else:
                self._send_json(200, {"ok": False, "code": "NO_CARD", "error": "感应区未检测到身份证，请拿开重放或放卡后重试"})
            return
        if path == "/events":
            self.send_response(200)
            self._send_cors()
            self.send_header("Content-Type", "text/event-stream; charset=utf-8")
            self.send_header("Connection", "keep-alive")
            self.send_header("X-Accel-Buffering", "no")
            self.end_headers()
            q = HUB.subscribe()
            try:
                init_msg = f"event: status\ndata: {json.dumps(READER.status_dict(), ensure_ascii=False)}\n\n".encode("utf-8")
                self.wfile.write(init_msg)
                self.wfile.flush()
                while not STOP_EVT.is_set():
                    try:
                        chunk = q.get(timeout=15.0)
                        self.wfile.write(chunk)
                        self.wfile.flush()
                    except queue.Empty:
                        self.wfile.write(b": ping\n\n")
                        self.wfile.flush()
            except (BrokenPipeError, ConnectionResetError, OSError):
                pass
            finally:
                HUB.unsubscribe(q)
            return
        if path in ("/status", "/reader-status"):
            st = READER.status_dict()
            state_txt = "已连接（放身份证即可自动识别）" if st["reader_connected"] else "未检测到 USB 读卡器"
            html = (
                "<!doctype html><html lang='zh-CN'><head><meta charset='utf-8'>"
                "<title>乐恩身份证读卡助手</title>"
                "<style>body{font-family:system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 16px;color:#0f172a}"
                ".card{border:1px solid #e2e8f0;border-radius:12px;padding:20px;background:#f8fafc}"
                ".ok{color:#15803d;font-weight:700}.warn{color:#b45309;font-weight:700}</style></head><body>"
                "<div class='card'><h2>乐恩身份证读卡助手（Linux 版）</h2>"
                f"<p>服务状态：<span class='ok'>运行中</span>（127.0.0.1:{PORT} → {UPSTREAM_HOST}:{UPSTREAM_PORT}）</p>"
                f"<p>读卡器状态：<span class='{'ok' if st['reader_connected'] else 'warn'}'>{state_txt}</span></p>"
                f"<p><a href='http://127.0.0.1:{PORT}/'>进入乐恩教育办公系统（同源本机读卡入口）→</a></p></div></body></html>"
            ).encode("utf-8")
            self.send_response(200)
            self._send_cors()
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(html)))
            self.end_headers()
            self.wfile.write(html)
            return
        self._send_json(404, {"ok": False, "error": "Not found"})


def main():
    global READER
    READER = SamReader()
    server = ThreadingHTTPServer((HOST, PORT), Handler)

    def _stop(*_):
        STOP_EVT.set()
        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGINT, _stop)
    signal.signal(signal.SIGTERM, _stop)

    t = threading.Thread(target=poll_loop, daemon=True)
    t.start()
    print(f"==============================================", flush=True)
    print(f"  乐恩身份证读卡助手 v{VERSION} (Linux 免驱版)", flush=True)
    print(f"  本地接口: http://{HOST}:{PORT}", flush=True)
    print(f"  按 Ctrl+C 退出", flush=True)
    print(f"==============================================", flush=True)
    try:
        server.serve_forever(poll_interval=0.4)
    finally:
        STOP_EVT.set()
        server.server_close()
        READER.shutdown()


if __name__ == "__main__":
    main()
