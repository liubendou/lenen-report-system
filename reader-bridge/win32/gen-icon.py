#!/usr/bin/env python3
"""生成乐恩身份证读卡助手多分辨率 Windows 图标 (.ico: 16x16, 32x32, 48x48)"""
import struct
import sys


def make_bmp_rgba(size: int) -> bytes:
    # 深松青品牌圆角卡片 + 白色身份证图案 (BGRA, bottom-up)
    pixels = bytearray()
    cx = (size - 1) / 2.0
    cy = (size - 1) / 2.0
    r_corner = size * 0.22

    def inside_rounded_rect(x, y, x0, y0, x1, y1, rad):
        if x < x0 or x > x1 or y < y0 or y > y1:
            return False
        dx = 0.0
        dy = 0.0
        if x < x0 + rad:
            dx = (x0 + rad) - x
        elif x > x1 - rad:
            dx = x - (x1 - rad)
        if y < y0 + rad:
            dy = (y0 + rad) - y
        elif y > y1 - rad:
            dy = y - (y1 - rad)
        return (dx * dx + dy * dy) <= (rad * rad + 0.25)

    for y_bmp in range(size):
        # BMP in ICO is bottom-up
        y = (size - 1) - y_bmp
        ny = y / float(size)
        for x in range(size):
            nx = x / float(size)
            if not inside_rounded_rect(x, y, 0.5, 0.5, size - 1.5, size - 1.5, r_corner):
                pixels.extend((0, 0, 0, 0))
                continue
            # Teal gradient background (#0f5c5c -> #147a72)
            t = (nx + ny) * 0.5
            r = int(13 + t * 8)
            g = int(88 + t * 34)
            b = int(88 + t * 28)
            a = 255

            # Inner white ID card outline
            in_card = inside_rounded_rect(x, y, size * 0.14, size * 0.22, size * 0.86, size * 0.78, size * 0.08)
            if in_card:
                # Card body: crisp white
                r, g, b = 248, 252, 252
                # Left portrait block (teal)
                if 0.22 <= nx <= 0.44 and 0.34 <= ny <= 0.66:
                    r, g, b = 15, 118, 110
                    # Little white head/shoulders silhouette
                    hx = (nx - 0.33) / 0.065
                    hy = (ny - 0.44) / 0.065
                    if hx * hx + hy * hy <= 1.0:
                        r, g, b = 248, 252, 252
                    elif 0.25 <= nx <= 0.41 and 0.54 <= ny <= 0.66:
                        r, g, b = 248, 252, 252
                # Right text lines (teal accent bars)
                elif 0.50 <= nx <= 0.78 and (0.37 <= ny <= 0.43 or 0.50 <= ny <= 0.55 or 0.62 <= ny <= 0.67):
                    r, g, b = 15, 92, 92
            pixels.extend((b, g, r, a))

    # AND mask (1 bit per pixel, padded to 4-byte rows; all 0 since alpha channel is used)
    and_row = ((size + 31) // 32) * 4
    and_mask = b"\x00" * (and_row * size)
    bih = struct.pack(
        "<IiiHHIIiiII",
        40, size, size * 2, 1, 32, 0, len(pixels) + len(and_mask), 0, 0, 0, 0,
    )
    return bih + bytes(pixels) + and_mask


def build_ico(out_path: str):
    sizes = [16, 32, 48]
    images = [make_bmp_rgba(s) for s in sizes]
    header = struct.pack("<HHH", 0, 1, len(sizes))
    offset = 6 + 16 * len(sizes)
    entries = bytearray()
    for s, img in zip(sizes, images):
        entries.extend(struct.pack("<BBBBHHII", s, s, 0, 0, 1, 32, len(img), offset))
        offset += len(img)
    with open(out_path, "wb") as f:
        f.write(header)
        f.write(entries)
        for img in images:
            f.write(img)


if __name__ == "__main__":
    build_ico(sys.argv[1])
    print("Generated ICO:", sys.argv[1])
