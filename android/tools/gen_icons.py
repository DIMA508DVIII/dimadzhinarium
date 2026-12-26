#!/usr/bin/env python3
"""Генератор иконок лаунчера для Android-приложений «Димаджинариума».

Рисует PNG без внешних библиотек (zlib + struct):
фон-скруглённый квадрат, белая рамка, ромб-раздатка и точка в центре.
Запуск: python3 android/tools/gen_icons.py
"""
import os
import struct
import zlib

HERE = os.path.dirname(os.path.abspath(__file__))
ANDROID = os.path.dirname(HERE)

SIZES = {
    'mipmap-mdpi': 48,
    'mipmap-hdpi': 72,
    'mipmap-xhdpi': 96,
    'mipmap-xxhdpi': 144,
    'mipmap-xxxhdpi': 192,
}

APPS = {
    'app': ((37, 99, 235), (253, 224, 71)),      # синий + жёлтый ромб
    'host': ((15, 118, 110), (153, 246, 228)),   # бирюзовый + светлый ромб
}


def render(size, bg, accent):
    """Рисуем в 3x и усредняем (простое сглаживание)."""
    ss = 3
    n = size * ss
    buf = bytearray(n * n * 4)
    r = n * 0.20            # радиус скругления
    border = max(ss, int(n * 0.045))
    cx = cy = (n - 1) / 2.0
    d_out = n * 0.30
    d_in = n * 0.13
    dot = n * 0.075
    for y in range(n):
        for x in range(n):
            # скруглённый квадрат
            dx = max(r - x, 0) + max(x - (n - 1 - r), 0)
            dy = max(r - y, 0) + max(y - (n - 1 - r), 0)
            if dx * dx + dy * dy > r * r:
                continue
            # рамка
            edge = min(x, y, n - 1 - x, n - 1 - y)
            col = (255, 255, 255) if edge < border else bg
            # ромб
            man = abs(x - cx) + abs(y - cy)
            if man <= d_out:
                col = accent
            if man <= d_in:
                col = bg
            # точка в центре
            if (x - cx) ** 2 + (y - cy) ** 2 <= dot * dot:
                col = (255, 255, 255)
            i = (y * n + x) * 4
            buf[i:i + 4] = bytes((col[0], col[1], col[2], 255))
    # downscale
    out = bytearray(size * size * 4)
    for y in range(size):
        for x in range(size):
            sr = sg = sb = sa = 0
            for j in range(ss):
                for i in range(ss):
                    k = ((y * ss + j) * n + (x * ss + i)) * 4
                    sr += buf[k]; sg += buf[k + 1]; sb += buf[k + 2]; sa += buf[k + 3]
            k = (y * size + x) * 4
            m = ss * ss
            out[k:k + 4] = bytes((sr // m, sg // m, sb // m, sa // m))
    return bytes(out)


def png_bytes(size, rgba):
    raw = bytearray()
    for y in range(size):
        raw.append(0)
        raw.extend(rgba[y * size * 4:(y + 1) * size * 4])

    def chunk(tag, data):
        return struct.pack('>I', len(data)) + tag + data + struct.pack('>I', zlib.crc32(tag + data) & 0xFFFFFFFF)

    return (
        b'\x89PNG\r\n\x1a\n'
        + chunk(b'IHDR', struct.pack('>IIBBBBB', size, size, 8, 6, 0, 0, 0))
        + chunk(b'IDAT', zlib.compress(bytes(raw), 9))
        + chunk(b'IEND', b'')
    )


def main():
    for app, (bg, accent) in APPS.items():
        for folder, size in SIZES.items():
            d = os.path.join(ANDROID, app, 'src', 'main', 'res', folder)
            os.makedirs(d, exist_ok=True)
            data = png_bytes(size, render(size, bg, accent))
            open(os.path.join(d, 'ic_launcher.png'), 'wb').write(data)
        print('иконки', app, 'готовы')


if __name__ == '__main__':
    main()
