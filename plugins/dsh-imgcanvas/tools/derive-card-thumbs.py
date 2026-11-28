# -*- coding: utf-8 -*-
"""derive-card-thumbs — 把每张角色卡的来源图（aigc 老画布里的 base64）
抽出来、压成 ≤240px 宽的 PNG，写进 ~/.dsh-imgcanvas/assets/cards/<id>.png，
并给卡片 JSON 补一个 thumb 字段（页面直接 <img src=thumb>）。

跑一次就够：aigc workspace.json 258MB，只在沉淀时读一次，不进运行时。

用法：python tools/derive-card-thumbs.py
"""
import io
import json
import os
import re
import sys
from pathlib import Path

from PIL import Image

CARDS_DIR = Path(os.path.expanduser('~/.dsh-imgcanvas/cards'))
OUT_DIR = Path(os.path.expanduser('~/.dsh-imgcanvas/assets/cards'))
AIGC_WS = Path('D:/AI code/aigc/data/workspace.json')
THUMB_WIDTH = 240

# sourceRef 形如「canvases[0](画布 1).cards[33]」或「MASTER_PROMPT.txt」
REF_RE = re.compile(r'canvases\[(\d+)\].*?cards\[(\d+)\]')


def load_workspace():
    if not AIGC_WS.exists():
        print(f'❌ aigc workspace 不存在: {AIGC_WS}', file=sys.stderr)
        sys.exit(1)
    with open(AIGC_WS, 'r', encoding='utf-8') as f:
        return json.load(f)


def source_image_data(ws, source_ref):
    """按 sourceRef 从老画布里取出 base64 dataURL，取不到返回 None。"""
    if not source_ref:
        return None
    m = REF_RE.search(source_ref)
    if not m:
        return None
    ci, ki = int(m.group(1)), int(m.group(2))
    try:
        return ws['canvases'][ci]['cards'][ki]['dataUrl']
    except (KeyError, IndexError, TypeError):
        return None


def make_thumb(data_url, out_path):
    """把 base64 dataURL 压成 ≤THUMB_WIDTH 宽的 PNG 落盘。返回是否成功。"""
    if not data_url or not data_url.startswith('data:'):
        return False
    try:
        header, b64 = data_url.split(',', 1)
        import base64
        raw = base64.b64decode(b64)
        im = Image.open(io.BytesIO(raw))
        if im.width > THUMB_WIDTH:
            h = round(im.height * THUMB_WIDTH / im.width)
            im = im.resize((THUMB_WIDTH, h), Image.LANCZOS)
        # 统一转 RGB（PNG 里 RGBA/P 模式都常见）
        if im.mode not in ('RGB', 'RGBA'):
            im = im.convert('RGB')
        im.save(out_path, 'PNG', optimize=True)
        return True
    except Exception as e:
        print(f'  ⚠️ 压图失败: {e}', file=sys.stderr)
        return False


def main():
    if not CARDS_DIR.exists():
        print(f'❌ 卡片目录不存在: {CARDS_DIR}', file=sys.stderr)
        sys.exit(1)

    OUT_DIR.mkdir(parents=True, exist_ok=True)
    ws = load_workspace()
    print(f'aigc workspace 已读入: {len(ws.get("canvases", []))} 个画布')

    files = sorted(CARDS_DIR.glob('*.json'))
    print(f'卡片总数: {len(files)}')

    done, no_src, no_img = 0, 0, 0
    for f in files:
        with open(f, 'r', encoding='utf-8') as fp:
            card = json.load(fp)

        data_url = source_image_data(ws, card.get('sourceRef', ''))
        if not card.get('sourceRef'):
            no_src += 1
            continue
        if not data_url:
            no_img += 1
            continue

        out = OUT_DIR / f'{card["id"]}.png'
        if make_thumb(data_url, out):
            # 写回 thumb 字段：走 assets/file 路由（相对 assets 目录）
            card['thumb'] = f'/imgcanvas/api/assets/file?path=cards/{card["id"]}.png'
            with open(f, 'w', encoding='utf-8') as fp:
                json.dump(card, fp, ensure_ascii=False, indent=2)
            done += 1
            if done % 10 == 0:
                print(f'  已抽 {done} 张...')
        else:
            no_img += 1

    print(f'\n完成：抽出缩略图 {done} 张；无 sourceRef {no_src} 张；来源图缺失 {no_img} 张')
    print(f'缩略图目录: {OUT_DIR}')


if __name__ == '__main__':
    main()
