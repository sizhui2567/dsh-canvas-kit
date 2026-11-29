"""生成 README 用的三张示意卡（纯色块 + 几何装饰，不含任何真实数据）。"""

from PIL import Image, ImageDraw, ImageFont
import os

OUT = os.path.join(os.environ['TEMP'], 'demo-cards')
os.makedirs(OUT, exist_ok=True)

SPECS = [
    ('card1.png', (253, 236, 228), (255, 90, 45), (27, 42, 74), 'A', 'Snapshot / cool light'),
    ('card2.png', (232, 240, 235), (63, 107, 92), (27, 42, 74), 'B', 'Studio / satin slip'),
    ('card3.png', (251, 240, 219), (138, 94, 37), (27, 42, 74), 'C', 'Anime / rainy street'),
]


def font(size, bold=False):
    for name in (['seguisb.ttf', 'segoeuib.ttf'] if bold else ['segoeui.ttf', 'arial.ttf']):
        for base in (os.path.join(os.environ.get('WINDIR', 'C:/Windows'), 'Fonts'), '.'):
            p = os.path.join(base, name)
            if os.path.exists(p):
                try:
                    return ImageFont.truetype(p, size)
                except Exception:
                    pass
    return ImageFont.load_default()


W, H = 680, 900
for name, bg, accent, ink, letter, caption in SPECS:
    im = Image.new('RGB', (W, H), (255, 253, 247))
    d = ImageDraw.Draw(im)

    # 上半：浅色渐变块
    top_h = 620
    for y in range(top_h):
        t = y / top_h
        col = tuple(int(bg[i] * (1 - t * 0.35) + 255 * (t * 0.35)) for i in range(3))
        d.line([(0, y), (W, y)], fill=col)

    # 装饰：两个半透明圆 + 一条斜线
    d.ellipse([-90, 60, 190, 340], outline=accent, width=3)
    d.ellipse([430, 300, 760, 630], outline=accent, width=3)
    d.line([(70, 520), (610, 180)], fill=accent, width=2)

    # 大字母
    d.text((70, 120), letter, fill=accent, font=font(220, bold=True))

    # 卡片标题 + 一行说明
    d.text((70, 470), 'DEMO', fill=ink, font=font(20, bold=True))
    d.text((70, 500), caption, fill=ink, font=font(26))
    d.text((70, 545), 'Prompt Desk sample card', fill=(95, 100, 120), font=font(18))

    # 下半：白底面板，模拟提示词区
    d.rectangle([0, top_h, W, H], fill=(255, 253, 247))
    d.line([(0, top_h), (W, top_h)], fill=(27, 42, 74), width=3)
    d.text((36, top_h + 28), 'PROMPT', fill=(95, 100, 120), font=font(16, bold=True))
    lines = ['Sample card for the README screenshots.', 'No personal data.']
    for i, line in enumerate(lines):
        d.text((36, top_h + 58 + i * 30), line, fill=ink, font=font(19))
    d.rounded_rectangle([36, top_h + 150, 268, top_h + 196], radius=10, outline=(27, 42, 74), width=2)
    d.text((58, top_h + 161), 'sample / snapshot', fill=ink, font=font(17))

    d.rectangle([0, 0, W - 1, H - 1], outline=(27, 42, 74), width=2)
    im.save(os.path.join(OUT, name))

print('written', sorted(os.listdir(OUT)))
