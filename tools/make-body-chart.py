"""把按摩/经络人体图处理成「选哪里不舒服」的柔和分区图。

用法（在 胃安_用户端 目录下）：
    python tools/make-body-chart.py

输入：assets/body-chart-src.webp（原始图）
输出：assets/body-chart.jpg（柔和 + 分区线 + 标签），以及一张放大预览
"""
from __future__ import annotations

from pathlib import Path

from PIL import Image, ImageDraw, ImageEnhance, ImageFilter, ImageFont

BASE = Path(__file__).resolve().parent.parent
SRC = BASE / "assets" / "body-chart-src.webp"
OUT = BASE / "assets" / "body-chart.jpg"
PREVIEW = BASE.parent / "body-chart-preview.jpg"

# 裁到上半身：头、肩、胸、腹、骨盆上缘（去掉旁边的口鼻/会阴小图与腿部）
CROP = (160, 170, 480, 660)
SCALE = 2

CREAM = (247, 242, 230)
LINE = (47, 90, 74, 200)          # 深绿，半透明
LINE_SOFT = (47, 90, 74, 120)
LABEL_BG = (255, 252, 245, 225)
LABEL_FG = (38, 70, 58)

# 分区横线（源图坐标，对应 292×695 的裁切）
Y_NECK = 55         # 颈 / 肩 上缘
Y_SHOULDER = 90     # 肩线（肩颈 vs 胸）
Y_COSTAL = 200      # 肋弓（胸 vs 上腹）
Y_UMBILICUS = 325   # 脐线（上腹 vs 下腹）
Y_PELVIS = 455      # 下腹下缘
X_MID = 160         # 正中线


def soft(image: Image.Image) -> Image.Image:
    image = ImageEnhance.Color(image).enhance(0.52)      # 降饱和，去掉艳红/艳蓝
    image = ImageEnhance.Brightness(image).enhance(1.10)  # 提亮
    image = ImageEnhance.Contrast(image).enhance(0.88)    # 降对比
    image = image.filter(ImageFilter.GaussianBlur(0.8))   # 轻微柔化
    veil = Image.new("RGB", image.size, CREAM)
    image = Image.blend(image, veil, 0.16)                # 和米色底融合
    return image


def dashed(draw: ImageDraw.ImageDraw, xy, fill, width=3, dash=14, gap=10) -> None:
    x1, y1, x2, y2 = xy
    if x1 == x2:
        y = y1
        while y < y2:
            draw.line([(x1, y), (x2, min(y + dash, y2))], fill=fill, width=width)
            y += dash + gap
    else:
        x = x1
        while x < x2:
            draw.line([(x, y1), (min(x + dash, x2), y2)], fill=fill, width=width)
            x += dash + gap


def pill(draw, xy, text, font) -> None:
    x, y = xy
    box = draw.textbbox((0, 0), text, font=font)
    w, h = box[2] - box[0], box[3] - box[1]
    pad = 6
    draw.rounded_rectangle([x - pad, y - pad, x + w + pad, y + h + pad], radius=(h + pad * 2) // 2,
                           fill=LABEL_BG, outline=LINE_SOFT, width=1)
    draw.text((x, y - box[1] // 2), text, font=font, fill=LABEL_FG)


def main() -> None:
    im = Image.open(SRC).convert("RGB").crop(CROP)
    im = soft(im).resize((im.width * SCALE, im.height * SCALE), Image.LANCZOS)
    d = ImageDraw.Draw(im, "RGBA")

    font_path = r"C:\Windows\Fonts\msyh.ttc"
    try:
        f_big = ImageFont.truetype(font_path, 20 * SCALE)
        f_small = ImageFont.truetype(font_path, 14 * SCALE)
    except OSError:
        f_big = f_small = ImageFont.load_default()

    # 一条柔和的背光带，让线条更清楚
    for y0, y1 in ((Y_NECK, Y_SHOULDER), (Y_COSTAL, Y_UMBILICUS)):
        d.rectangle([0, y0 * SCALE, im.width, y1 * SCALE], fill=(255, 250, 238, 26))

    # 横向分区线
    for y, strong in ((Y_NECK, False), (Y_SHOULDER, True), (Y_COSTAL, True), (Y_UMBILICUS, True), (Y_PELVIS, False)):
        dashed(d, (0, y * SCALE, im.width, y * SCALE), LINE if strong else LINE_SOFT, width=3 * SCALE)
    # 正中线（左右）
    dashed(d, (X_MID * SCALE, Y_NECK * SCALE, X_MID * SCALE, Y_PELVIS * SCALE), LINE_SOFT, width=2 * SCALE)

    # 器官区：淡淡的椭圆轮廓（帮助辨识，不抢主体）
    organ = [
        ((106, 205), (162, 257), "肝"),
        ((168, 245), (216, 306), "胃"),
        ((114, 305), (204, 400), "肠"),
    ]
    label_pos = {"肝": (76, 214), "胃": (222, 270), "肠": (84, 352)}
    for (x0, y0), (x1, y1), name in organ:
        d.ellipse([x0 * SCALE, y0 * SCALE, x1 * SCALE, y1 * SCALE], fill=(255, 248, 232, 30),
                  outline=LINE_SOFT, width=2 * SCALE)
        lx, ly = label_pos.get(name, (x0 + 6, y0 + 8))
        pill(d, (lx * SCALE, ly * SCALE), name, f_small)

    # 分区标签（放在左侧空白，避开人体）
    pill(d, (8 * SCALE, (Y_SHOULDER + 4) * SCALE), "肩颈", f_big)
    pill(d, (8 * SCALE, (Y_COSTAL + 8) * SCALE), "上腹", f_big)
    pill(d, (8 * SCALE, (Y_UMBILICUS + 28) * SCALE), "下腹", f_big)


    im = im.resize((im.width // 2, im.height // 2), Image.LANCZOS)
    im.save(OUT, "JPEG", quality=88, optimize=True)
    im.save(PREVIEW, "JPEG", quality=90)
    print("saved", OUT, im.size)


if __name__ == "__main__":
    main()
