# -*- coding: utf-8 -*-
"""生成 AgentHub 的应用图标（闭环控制框图），输出多尺寸 ico + png。

用法：python make-icon.py
"""
from pathlib import Path
from PIL import Image, ImageDraw

HERE = Path(__file__).resolve().parent
OUT_DIR = HERE.parent
BUILD = OUT_DIR / "build"
BUILD.mkdir(exist_ok=True)

S = 1024          # 超采样画布
SS = 4            # 画的时候放大倍数


def lerp(a, b, t):
    return tuple(int(round(a[i] + (b[i] - a[i]) * t)) for i in range(3))


def draw_mark(size):
    """在 size×size 的画布上画闭环控制框图（白描线 + 圆角方块）。"""
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    d = ImageDraw.Draw(img)
    u = size / 24.0          # 24 视框的单位
    lw = max(1, int(round(u * 1.7)))

    # 被控对象（方块）
    x0, y0 = 9.2 * u, 7.6 * u
    x1, y1 = 15.6 * u, 14.6 * u
    r = 1.6 * u
    d.rounded_rectangle([x0, y0, x1, y1], radius=r, outline=(255, 255, 255, 255), width=lw)

    # 参考输入（左）→ 方块
    d.line([2.6 * u, 11.1 * u, 9.2 * u, 11.1 * u], fill=(255, 255, 255, 255), width=lw)
    # 方块 → 输出（右）
    d.line([15.6 * u, 11.1 * u, 21.4 * u, 11.1 * u], fill=(255, 255, 255, 255), width=lw)

    # 反馈回路：右 → 下 → 左 → 上（回到输入线）
    d.line([17.6 * u, 11.1 * u, 17.6 * u, 16.7 * u], fill=(255, 255, 255, 255), width=lw)
    d.line([17.6 * u, 16.7 * u, 6.2 * u, 16.7 * u], fill=(255, 255, 255, 255), width=lw)
    d.line([6.2 * u, 16.7 * u, 6.2 * u, 11.1 * u], fill=(255, 255, 255, 255), width=lw)

    # 反馈箭头（指向输入线）
    d.line([4.8 * u, 12.9 * u, 6.2 * u, 11.1 * u, 7.6 * u, 12.9 * u],
           fill=(255, 255, 255, 255), width=lw, joint="curve")

    return img


def make_icon(size, rounded=True):
    """渐变圆角底 + 白色闭环标记。"""
    big = size * SS
    bg = Image.new("RGBA", (big, big), (0, 0, 0, 0))
    grad = Image.new("RGBA", (big, big))
    px = grad.load()
    c1, c2 = (79, 140, 255), (124, 92, 255)      # --accent → #7c5cff
    for y in range(big):
        for x in range(0, big, 8):
            t = (x / big * 0.45 + y / big * 0.55)
            c = lerp(c1, c2, t)
            for k in range(8):
                if x + k < big:
                    px[x + k, y] = (c[0], c[1], c[2], 255)
    mask = Image.new("L", (big, big), 0)
    md = ImageDraw.Draw(mask)
    rad = int(big * 0.22)
    md.rounded_rectangle([0, 0, big - 1, big - 1], radius=rad, fill=255)
    bg.paste(grad, (0, 0), mask)

    mark = draw_mark(big).resize((big, big), Image.LANCZOS)
    bg.alpha_composite(mark)
    return bg.resize((size, size), Image.LANCZOS)


def main():
    sizes = [256, 128, 64, 48, 32, 16]
    images = [make_icon(s) for s in sizes]

    ico_path = BUILD / "icon.ico"
    images[0].save(ico_path, format="ICO", sizes=[(s, s) for s in sizes])
    print("ico ->", ico_path)

    png_path = BUILD / "icon.png"
    images[0].save(png_path)
    print("png ->", png_path)

    # 侧栏/托盘用的小图也放一份到 input/
    (OUT_DIR / "input").mkdir(exist_ok=True)
    images[2].save(OUT_DIR / "input" / "icon-64.png")
    print("done")


if __name__ == "__main__":
    main()
