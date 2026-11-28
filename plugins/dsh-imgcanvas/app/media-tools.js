/* Native SVG/GIF helpers for the legacy canvas. No network work until a user action. */
(() => {
  'use strict';
  const MIME = {
    'image/svg+xml': 'svg', 'image/gif': 'gif', 'image/png': 'png', 'image/jpeg': 'jpg',
    'image/webp': 'webp', 'image/avif': 'avif', 'image/bmp': 'bmp', 'image/x-icon': 'ico',
  };
  const EXTENSIONS = ['svg', 'gif', 'png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp', 'ico'];
  const RASTER_REFS = ['png', 'jpg', 'jpeg', 'webp'];
  const MAX_FRAMES = 16;
  const MAX_NOTES = 32;
  const ASSET_PATH = '/imgcanvas/api/assets/file';
  const query = (root, name) => root.querySelector('[data-media="' + name + '"]');
  const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

  function imageExtension(src, mime) {
    const source = String(src || '');
    if (source.startsWith('data:')) return MIME[source.slice(5).split(/[;,]/, 1)[0].toLowerCase()] || '';
    try {
      const u = new URL(source, 'http://localhost');
      const file = (u.pathname === ASSET_PATH && u.searchParams.get('path')) || decodeURIComponent(u.pathname);
      const ext = /\.([a-z0-9]+)$/i.exec(file)?.[1].toLowerCase();
      if (EXTENSIONS.includes(ext)) return ext;
    } catch { /* fall back to supplied MIME */ }
    return MIME[String(mime || '').toLowerCase().split(';', 1)[0]] || '';
  }

  function verifyOutput(output, format) {
    if (!output?.url || imageExtension(output.url) !== format ||
        (output.mediaType && output.mediaType !== format && MIME[output.mediaType] !== format)) {
      throw new Error('任务未返回原生 ' + format.toUpperCase() + ' 文件；未把其他格式放入画布。');
    }
    return output.url;
  }

  function mediaOptions(format, count, duration) {
    if (format === 'svg') return { output_format: 'svg' };
    if (format !== 'gif') return null;
    const frame_count = Number(count);
    const frame_duration_ms = Number(duration);
    if (!Number.isInteger(frame_count) || frame_count < 2 || frame_count > MAX_FRAMES) {
      throw new Error('GIF 帧数必须是 2–16 的整数。');
    }
    if (!Number.isInteger(frame_duration_ms) || frame_duration_ms < 20 || frame_duration_ms > 2000) {
      throw new Error('每帧时长必须是 20–2000 毫秒的整数。');
    }
    return { output_format: 'gif', frame_count, frame_duration_ms };
  }

  function mediaPayload(prompt, media, { model, modelType, ratio, refs }) {
    if (media.output_format === 'svg' && refs.length) throw new Error('SVG 仅支持文生图。');
    return { prompt, channel: 'yunfei', ...(modelType === 'gpt' && model ? { model } : {}), ratio, count: 1, refs, ...media };
  }

  function selectFrames(total, required) {
    if (!Number.isSafeInteger(total) || total < 2) throw new Error('这张 GIF 不包含足够的动画帧（至少 2 帧）。');
    const n = Math.min(total, MAX_FRAMES);
    const chosen = new Set(required);
    if (chosen.size > n || [...chosen].some(i => !Number.isInteger(i) || i < 0 || i >= total)) {
      throw new Error('拼图最多包含 16 个已标注的不同帧。');
    }
    for (let i = 0; i < n && chosen.size < n; i++) chosen.add(Math.round(i * (total - 1) / (n - 1)));
    return [...chosen].sort((a, b) => a - b);
  }

  function frameAspect(width, height) {
    const gcd = (a, b) => b ? gcd(b, a % b) : a;
    const divisor = gcd(width, height);
    const w = width / divisor, h = height / divisor;
    if (w < 100 && h < 100) return w + ':' + h;
    const choices = [[1, 1], [4, 3], [3, 4], [3, 2], [2, 3], [16, 9], [9, 16], [21, 9], [9, 21]];
    return choices.reduce((best, pair) => Math.abs(Math.log((pair[0] / pair[1]) / (w / h))) <
      Math.abs(Math.log((best[0] / best[1]) / (w / h))) ? pair : best).join(':');
  }

  function normalPoint(rect, x, y) {
    return { x: clamp((x - rect.left) / rect.width, 0, 1), y: clamp((y - rect.top) / rect.height, 0, 1) };
  }

  function editPrompt(notes, frames, total) {
    return [
      '根据唯一参考图中的 PNG 分镜拼图，编辑原 GIF 并生成一段新的 GIF。保持原主体、画幅、未指定的区域和动作连贯性。',
      '拼图从左到右、从上到下排列。原 GIF 共 ' + total + ' 帧，拼图各格对应原 GIF 帧号（从 1 开始）：' + frames.map(i => i + 1).join('、') + '。',
      '以下坐标在各自原始帧内归一化到 0–1：左上为 (0,0)，右下为 (1,1)；x 向右，y 向下。编号、标记圈与拼图边框只供定位，不得出现在结果里。',
      ...notes.map(note => '标注 #' + note.id + '｜第 ' + (note.frame + 1) + ' 帧｜x=' + note.x.toFixed(4) + '，y=' + note.y.toFixed(4) + '｜' + note.text),
    ].join('\n');
  }

  function assetUrl(src) {
    try {
      const u = new URL(src, window.location.href);
      if (u.origin !== window.location.origin) return '';
      if ((u.pathname === ASSET_PATH && u.searchParams.get('path')) || u.pathname.startsWith('/imgcanvas/api/legacy/card-asset/')) {
        return u.pathname + u.search;
      }
    } catch { /* not a stored local asset */ }
    return '';
  }

  async function uploadImage(data, extension, purpose, signal) {
    const suffix = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
    const name = purpose + '-' + suffix + '.' + extension;
    const response = await fetch('/imgcanvas/api/assets', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ op: 'upload', name, data }), signal,
    });
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.ok) throw new Error(result?.error || '参考图上传失败（HTTP ' + response.status + '）');
    const item = Array.isArray(result.items) ? result.items.find(it => it && (it.name === name || it.name?.endsWith('_' + name))) : null;
    const url = item?.url && assetUrl(item.url);
    if (!url || imageExtension(url) !== extension) throw new Error('上传后未找到本次参考图的地址，未提交生成。');
    return url;
  }

  function gifRefSource(ref) { return ref?.url || ref?.dataUrl || ''; }

  function gifRasterRef(ref) { return RASTER_REFS.includes(imageExtension(gifRefSource(ref), ref?.mime)); }

  async function resolveGifRefs(refs, signal) {
    if (!refs.every(gifRasterRef)) throw new Error('GIF 参考图仅支持 PNG、JPEG、WebP；修改已有 GIF 请使用卡片上的「逐帧标注」。');
    const urls = [];
    for (const ref of refs) {
      const src = gifRefSource(ref);
      const url = assetUrl(src);
      if (url) { urls.push(url); continue; }
      if (!src.startsWith('data:')) throw new Error('GIF 参考图必须是本站素材或已上传的图片。');
      urls.push(await uploadImage(src, imageExtension(src), 'gif-ref', signal));
    }
    return urls;
  }

  function renderFrame(surface, image, maxW, maxH = maxW) {
    const scale = Math.min(1, maxW / image.displayWidth, maxH / image.displayHeight);
    surface.width = Math.max(1, Math.round(image.displayWidth * scale));
    surface.height = Math.max(1, Math.round(image.displayHeight * scale));
    const ctx = surface.getContext('2d');
    ctx.drawImage(image, 0, 0, surface.width, surface.height);
  }

  function paintPin(ctx, note, x, y, w, h) {
    const px = x + note.x * w;
    const py = y + note.y * h;
    const bx = x + clamp(note.x * w + 12, 15, w - 15);
    const by = y + clamp(note.y * h - 12, 13, h - 13);
    ctx.beginPath(); ctx.arc(px, py, 6, 0, 2 * Math.PI);
    ctx.lineWidth = 4; ctx.strokeStyle = '#fff'; ctx.stroke();
    ctx.lineWidth = 2; ctx.strokeStyle = '#c81845'; ctx.stroke();
    ctx.beginPath(); ctx.arc(bx, by, 10, 0, 2 * Math.PI);
    ctx.fillStyle = '#a91236'; ctx.fill();
    ctx.fillStyle = '#fff'; ctx.font = 'bold 11px system-ui';
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(String(note.id), bx, by);
  }

  async function makeSheet(decoder, frames, notes, signal) {
    const width = 236, height = 236, gap = 10, header = 27;
    const cols = Math.ceil(Math.sqrt(frames.length));
    const rows = Math.ceil(frames.length / cols);
    const sheet = document.createElement('canvas');
    sheet.width = cols * (width + gap) + gap;
    sheet.height = rows * (height + header + gap) + gap;
    const ctx = sheet.getContext('2d');
    ctx.fillStyle = '#182131'; ctx.fillRect(0, 0, sheet.width, sheet.height);
    for (const [index, frame] of frames.entries()) {
      signal.throwIfAborted();
      const { image } = await decoder.decode({ frameIndex: frame });
      try {
        signal.throwIfAborted();
        const left = gap + (index % cols) * (width + gap);
        const top = gap + Math.floor(index / cols) * (height + header + gap);
        const scale = Math.min(width / image.displayWidth, height / image.displayHeight);
        const w = Math.round(image.displayWidth * scale) || 1;
        const h = Math.round(image.displayHeight * scale) || 1;
        const x = left + Math.round((width - w) / 2), y = top + header + Math.round((height - h) / 2);
        ctx.fillStyle = '#f2f4f7'; ctx.fillRect(left, top, width, height + header);
        ctx.font = '600 15px system-ui'; ctx.fillStyle = '#182131';
        ctx.textAlign = 'left'; ctx.textBaseline = 'middle'; ctx.fillText('FRAME ' + (frame + 1), left + 9, top + header / 2);
        ctx.drawImage(image, x, y, w, h);
        for (const note of notes) if (note.frame === frame) paintPin(ctx, note, x, y, w, h);
      } finally { image.close(); }
    }
    const data = sheet.toDataURL('image/png');
    if (!data.startsWith('data:image/png;base64,')) throw new Error('无法导出 PNG 分镜拼图。');
    return data;
  }

  async function openGifEditor(src, submit) {
    if (typeof ImageDecoder !== 'function' || !await ImageDecoder.isTypeSupported('image/gif')) {
      throw new Error('当前浏览器不支持 GIF 逐帧解码。请在新版 Chromium 中打开画布；GIF 卡片仍可直接播放。');
    }
    const dialog = document.getElementById('gifEditor');
    if (dialog.open) return;
    const pick = query(dialog, 'pick'), info = query(dialog, 'info'), canvas = query(dialog, 'canvas');
    const pins = query(dialog, 'pins'), marker = query(dialog, 'marker'), coord = query(dialog, 'coord');
    const noteInput = query(dialog, 'note'), add = query(dialog, 'add'), list = query(dialog, 'notes');
    const status = query(dialog, 'status'), run = query(dialog, 'submit'), close = query(dialog, 'close');
    const countInput = query(dialog, 'count'), durationInput = query(dialog, 'duration');
    const buttons = [query(dialog, 'prev'), query(dialog, 'next')];
    const control = new AbortController();
    const { signal } = control;
    const on = (element, type, fn) => element.addEventListener(type, fn, { signal });
    let decoder, total = 0, frame = 0, revision = 0, nextId = 1, point = null, painted = false, busy = false, sourceRatio;
    const notes = [];
    function feedback(message, error = false) { status.textContent = message; status.classList.toggle('error', error); }
    function buttonsState() {
      pick.disabled = !total || busy;
      buttons[0].disabled = !total || busy || frame === 0;
      buttons[1].disabled = !total || busy || frame === total - 1;
      noteInput.disabled = busy || !painted;
      add.disabled = busy || !painted || !point || !noteInput.value.trim() || notes.length >= MAX_NOTES;
      run.disabled = busy || !painted || !notes.length;
      countInput.disabled = durationInput.disabled = busy || !total;
      list.querySelectorAll('button').forEach(btn => { btn.disabled = busy; });
    }
    function setPoint(next) {
      point = next;
      marker.hidden = !point;
      if (point) {
        marker.style.left = point.x * 100 + '%';
        marker.style.top = point.y * 100 + '%';
      }
      coord.textContent = point ? '位置 · x ' + point.x.toFixed(3) + ' / y ' + point.y.toFixed(3) : '点击帧画面选择位置';
      buttonsState();
    }
    function renderPins() {
      pins.replaceChildren(...notes.filter(note => note.frame === frame).map(note => {
        const pin = document.createElement('span');
        pin.textContent = note.id;
        pin.style.left = note.x * 100 + '%';
        pin.style.top = note.y * 100 + '%';
        return pin;
      }));
    }
    function renderNotes() {
      list.replaceChildren(...notes.map(note => {
        const row = document.createElement('li');
        const jump = document.createElement('button');
        jump.type = 'button'; jump.className = 'media-note-jump'; jump.textContent = '#' + note.id + ' / 第 ' + (note.frame + 1) + ' 帧';
        jump.onclick = () => { void showFrame(note.frame); };
        const text = document.createElement('span'); text.textContent = note.text;
        const del = document.createElement('button');
        del.type = 'button'; del.className = 'media-note-delete'; del.textContent = '删除'; del.setAttribute('aria-label', '删除标注 ' + note.id);
        del.onclick = () => { notes.splice(notes.indexOf(note), 1); renderNotes(); };
        row.append(jump, text, del);
        return row;
      }));
      renderPins(); buttonsState();
    }
    async function showFrame(index) {
      if (busy || !total || !Number.isInteger(index) || index < 0 || index >= total) return;
      const tag = ++revision;
      frame = index; pick.value = index + 1;
      painted = false; setPoint(null); pins.replaceChildren();
      canvas.parentElement.hidden = true;
      info.textContent = '读取第 ' + (index + 1) + ' / ' + total + ' 帧…';
      try {
        const { image } = await decoder.decode({ frameIndex: index });
        try {
          if (tag !== revision || signal.aborted) return;
          renderFrame(canvas, image, 860, 640);
          const duration = image.duration == null ? null : Math.round(image.duration / 1000);
          if (!sourceRatio) {
            sourceRatio = frameAspect(image.displayWidth, image.displayHeight);
            if (duration >= 20 && duration <= 2000) durationInput.value = duration;
          }
          const ms = duration == null ? '' : ' · ' + duration + ' ms';
          info.textContent = '第 ' + (index + 1) + ' / ' + total + ' 帧' + ms;
          canvas.parentElement.hidden = false; painted = true; renderPins(); buttonsState();
        } finally { image.close(); }
      } catch (error) {
        if (tag !== revision || signal.aborted) return;
        info.textContent = '读取第 ' + (index + 1) + ' 帧失败';
        feedback(error.message || '无法解码该帧。', true);
      }
    }
    function addNote() {
      if (add.disabled) return;
      const frameSet = new Set(notes.map(v => v.frame));
      if (frameSet.size === MAX_FRAMES && !frameSet.has(frame)) { feedback('分镜拼图最多支持 16 个不同的标注帧。', true); return; }
      notes.push({ id: nextId++, frame, ...point, text: noteInput.value.trim() });
      noteInput.value = ''; setPoint(null); renderNotes();
      feedback('已添加 · ' + notes.length + ' 条标注' + (notes.length === MAX_NOTES ? '（已到上限）' : ''));
    }
    on(dialog, 'close', () => { control.abort(); decoder?.close(); });
    on(close, 'click', () => dialog.close());
    on(buttons[0], 'click', () => { void showFrame(frame - 1); });
    on(buttons[1], 'click', () => { void showFrame(frame + 1); });
    on(pick, 'change', () => {
      const n = pick.valueAsNumber;
      if (Number.isInteger(n)) void showFrame(clamp(n - 1, 0, total - 1)); else pick.value = frame + 1;
    });
    on(canvas, 'click', e => {
      if (!busy && painted) setPoint(normalPoint(canvas.getBoundingClientRect(), e.clientX, e.clientY));
    });
    on(dialog, 'keydown', e => {
      if (e.target === canvas && !busy && painted) {
        const move = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] }[e.key];
        if (move || e.key === 'Enter') {
          e.preventDefault();
          const start = point || { x: .5, y: .5 };
          const step = e.shiftKey ? .1 : .02;
          setPoint(move ? { x: clamp(start.x + move[0] * step, 0, 1), y: clamp(start.y + move[1] * step, 0, 1) } : start);
        }
      }
      // The legacy window uses arrow keys, Delete, and Ctrl+Enter as canvas shortcuts.
      e.stopPropagation();
    });
    on(noteInput, 'input', buttonsState);
    on(add, 'click', addNote);
    on(run, 'click', async () => {
      try {
        const options = mediaOptions('gif', countInput.value, durationInput.value);
        if (noteInput.value.trim()) throw new Error('还有未添加的修改说明。请先添加标注，或清空输入。');
        busy = true; buttonsState();
        const frames = selectFrames(total, notes.map(note => note.frame));
        feedback('正在制作 ' + frames.length + ' 帧的 PNG 分镜拼图…');
        const data = await makeSheet(decoder, frames, notes, signal);
        feedback('正在上传分镜拼图…');
        const ref = await uploadImage(data, 'png', 'gif-sheet', signal);
        signal.throwIfAborted();
        submit({ options, ref, ratio: sourceRatio, prompt: editPrompt(notes, frames, total) });
        dialog.close();
      } catch (error) {
        if (signal.aborted) return;
        feedback(error.message || '未能提交 GIF 修改。', true);
        busy = false; buttonsState();
      }
    });
    pick.value = '1'; countInput.value = '8'; durationInput.value = '180'; noteInput.value = '';
    list.replaceChildren(); pins.replaceChildren(); canvas.parentElement.hidden = true;
    setPoint(null);
    info.textContent = '正在读取原 GIF…'; feedback(''); dialog.showModal();
    try {
      const response = await fetch(src, { signal });
      if (!response.ok) throw new Error('读取原 GIF 失败（HTTP ' + response.status + '）');
      const data = await response.arrayBuffer();
      signal.throwIfAborted();
      decoder = new ImageDecoder({ data, type: 'image/gif' });
      await decoder.tracks.ready;
      signal.throwIfAborted();
      total = decoder.tracks.selectedTrack?.frameCount || 0;
      if (total < 2) { total = 0; throw new Error('这张 GIF 不包含足够的动画帧（至少 2 帧）。'); }
      pick.max = total;
      countInput.value = Math.min(total, MAX_FRAMES);
      if (total > MAX_FRAMES) feedback('原 GIF 超过 16 帧：拼图保留全部标注帧，其余位置取样补齐。');
      await showFrame(0);
    } catch (error) {
      if (signal.aborted) return;
      info.textContent = '无法读取 GIF 帧';
      feedback(error.message || 'GIF 解码失败。', true);
    }
  }

  window.imgcanvasMedia = Object.freeze({ imageExtension, verifyOutput, mediaOptions, mediaPayload,
    gifRefSource, gifRasterRef, assetUrl, resolveGifRefs, openGifEditor, selectFrames, frameAspect, normalPoint, editPrompt });
})();
