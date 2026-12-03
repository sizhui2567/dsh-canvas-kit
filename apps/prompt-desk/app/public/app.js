/* Prompt Desk 前端：五屏共用一个脚本，按 body[data-screen] 分流 */
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const api = async (url, opt) => {
    const mutating = opt && opt.method && opt.method !== 'GET';
    let r = await fetch(url, opt).catch(() => null);
    if (!mutating && (!r || !r.ok)) {
      await new Promise((res) => setTimeout(res, 700));
      r = await fetch(url, opt).catch(() => null);
    }
    if (!r) throw new Error('网络错误');
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return r.json();
  };
  const post = (url, body) => api(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const patch = (url, body) => api(url, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

  /* ---------- 全文 / 图片阅读器 ---------- */
  let readerEl = null;
  function injectReaderStyle() {
    if (!document.getElementById('pd-reader-style')) {
      const st = document.createElement('style');
      st.id = 'pd-reader-style';
      st.textContent = `
      .reader-mask{position:fixed;inset:0;background:rgba(15,23,42,.5);display:none;place-items:center;z-index:80;padding:24px}
      .reader-mask.on{display:grid}
      .reader{width:760px;max-width:100%;max-height:86vh;display:flex;flex-direction:column;background:#fff;border-radius:12px;overflow:hidden;box-shadow:0 24px 64px rgba(15,23,42,.3)}
      .reader-hd{padding:16px 18px;border-bottom:1px solid #dfe5ee;display:flex;gap:10px;align-items:flex-start}
      .reader-hd h2{margin:0;font-size:17px;line-height:1.45;flex:1}
      .reader-bd{overflow:auto;padding:16px 18px}
      .reader-text{white-space:pre-wrap;word-break:break-word;font:12.5px/1.85 ui-monospace,Consolas,monospace;color:#283a53;margin:0 0 18px}
      .reader-grid{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
      .reader-grid a{display:block;aspect-ratio:3/4;border-radius:8px;overflow:hidden;border:1px solid #dfe5ee;background:#f2f5fa}
      .reader-grid img{width:100%;height:100%;object-fit:cover;display:block}
      .reader-ft{padding:11px 18px;border-top:1px solid #dfe5ee;display:flex;gap:10px;justify-content:space-between;align-items:center}
      .prompt-extras{margin-top:8px;display:flex;align-items:center;gap:10px;flex-wrap:wrap}
      .media-strip{display:flex;gap:4px;overflow:hidden}
      .media-strip a{display:block;width:38px;height:48px;border-radius:6px;overflow:hidden;border:1px solid #dfe5ee;background:#f2f5fa;flex-shrink:0}
      .media-strip img{width:100%;height:100%;object-fit:cover;display:block}
      .linkbtn{border:0;background:transparent;color:#2457f5;font-size:12px;padding:5px 0;text-align:left;cursor:pointer}
      .linkbtn:hover{text-decoration:underline}
      `;
      document.head.appendChild(st);
    }
  }
  injectReaderStyle();

  function ensureReader() {
    if (readerEl) return readerEl;
    const m = document.createElement('div');
    m.className = 'reader-mask';
    m.innerHTML = `<div class="reader" role="dialog" aria-modal="true" aria-label="帖子全文">
      <div class="reader-hd"><h2 id="rdTitle"></h2><button class="iconbtn" id="rdClose" aria-label="关闭">×</button></div>
      <div class="reader-bd"><p class="reader-text" id="rdText"></p><div class="reader-grid" id="rdGrid"></div></div>
      <div class="reader-ft"><span class="tsub" id="rdMeta"></span><a id="rdLink" class="btn sm" target="_blank" rel="noreferrer">打开原帖 ↗</a></div>
    </div>`;
    document.body.appendChild(m);
    m.addEventListener('click', (e) => { if (e.target === m) m.classList.remove('on'); });
    m.querySelector('#rdClose').onclick = () => m.classList.remove('on');
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && !$('#inboxImageDialog')?.open) m.classList.remove('on');
    });
    readerEl = m;
    return m;
  }

  function inboxImages(it) {
    return (it.images || []).flatMap((image) => {
      if (!image?.url) return [];
      try {
        const url = new URL(image.url, location.href);
        if (url.protocol === 'http:' || url.protocol === 'https:') return [{ ...image, url: url.href }];
      } catch {}
      return [];
    });
  }

  function inboxThumb(image) {
    return `<span class="inbox-thumb-fallback" aria-hidden="true">未加载</span><img loading="lazy" decoding="async" src="${esc(image.url)}" alt="">`;
  }

  function renderInboxImageButtons(container, images, openImage, limit = images.length) {
    container.innerHTML = images.slice(0, limit).map((image, index) => {
      const label = `放大查看第 ${index + 1} 张图${image.alt ? `：${image.alt}` : ''}`;
      return `<button type="button" class="inbox-media-thumb" aria-label="${esc(label)}">${inboxThumb(image)}</button>`;
    }).join('');
    $$('.inbox-media-thumb', container).forEach((button, index) => {
      button.onclick = () => openImage(images, index);
    });
  }

  function openReader(it, openImage) {
    const m = ensureReader();
    m.querySelector('#rdTitle').textContent = it.title;
    m.querySelector('#rdText').textContent = it.prompt || '';
    const grid = $('#rdGrid', m);
    const imgs = openImage ? inboxImages(it) : (it.images || []);
    if (openImage) {
      renderInboxImageButtons(grid, imgs, openImage);
    } else {
      grid.innerHTML = imgs.map((im) => `<a href="${esc(im.url)}" target="_blank" rel="noreferrer"><img loading="lazy" src="${esc(im.url)}" alt="${esc(im.alt || '')}"></a>`).join('');
    }
    m.querySelector('#rdMeta').textContent = [it.authorName || it.author, it.sourceName, it.capturedAt, imgs.length ? imgs.length + ' 张图' : '无配图']
      .filter(Boolean).join(' · ');
    const link = m.querySelector('#rdLink');
    if (it.sourceUrl) { link.style.display = ''; link.href = it.sourceUrl; } else link.style.display = 'none';
    m.classList.add('on');
  }

  function extrasFor(boxId, id) {
    let el = document.getElementById(id);
    if (el) return el;
    const box = document.getElementById(boxId);
    if (!box) return null;
    el = document.createElement('div');
    el.id = id;
    el.className = 'prompt-extras';
    box.insertAdjacentElement('afterend', el);
    return el;
  }

  function renderExtras(boxId, id, it, openImage) {
    const ex = extrasFor(boxId, id);
    if (!ex) return;
    const imgs = openImage ? inboxImages(it) : (it.images || []);
    ex.innerHTML = `<button type="button" class="linkbtn" id="${id}-read">查看全文${imgs.length ? ` 与 ${imgs.length} 张图` : ''}</button>`;
    if (imgs.length) {
      const strip = document.createElement('div');
      strip.className = 'media-strip';
      if (openImage) {
        strip.classList.add('inbox-media-strip');
        renderInboxImageButtons(strip, imgs, openImage, 4);
      } else {
        strip.innerHTML = imgs.slice(0, 4).map((im) => `<a href="${esc(im.url)}" target="_blank" rel="noreferrer"><img loading="lazy" src="${esc(im.url)}" alt="${esc(im.alt || '')}"></a>`).join('');
      }
      ex.prepend(strip);
    }
    $('#' + id + '-read', ex).onclick = () => openReader(it, openImage);
  }

  const notify = (msg) => {
    const el = document.createElement('div');
    el.textContent = msg;
    el.style.cssText = 'position:fixed;left:50%;bottom:24px;transform:translateX(-50%);background:#0f172a;color:#fff;padding:9px 14px;border-radius:8px;font-size:12px;z-index:99;box-shadow:0 8px 24px rgba(15,23,42,.25)';
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 2200);
  };
  const initial = (s) => (String(s || '?').replace(/^@/, '')[0] || '?').toUpperCase();
  const avatarCls = (it) => (it.sourceType === 'site' ? '' : it.sourceType === 'manual' ? 'brown' : ['blue', 'purple', 'green'][it.id.charCodeAt(0) % 3]);
  const shortTitle = (t, n = 34) => {
    const v = String(t || '').replace(/\s+/g, ' ').trim();
    return v.length > n ? v.slice(0, n) + '…' : v;
  };
  const short = (s, n = 74) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n) + '…' : t;
  };
  const fmtTime = (iso) => {
    try {
      return new Date(iso).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' });
    } catch { return '—'; }
  };
  const day = (d) => {
    if (!d) return '';
    const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    return d === today ? '今天' : d.slice(5);
  };

  async function initInbox() {
    const list = $('#list');
    if (!list) return;
    let items = [];
    let cur = null;
    let filter = 'all';
    let selectedRow = null;

    const workspace = $('.workspace');
    const detail = $('#inboxDetail');
    const detailToggle = $('#detailToggle');
    const detailClose = $('#detailClose');
    const singlePane = window.matchMedia('(max-width:820px)');
    const imageDialog = $('#inboxImageDialog');
    const imageStage = $('#inboxImageStage');
    const imageNav = $('#inboxImageNav');
    const imagePrev = $('#inboxImagePrev');
    const imageNext = $('#inboxImageNext');
    const imageCount = $('#inboxImageCount');
    const imageOriginal = $('#inboxImageOriginal');
    let gallery = [];
    let imageIndex = 0;

    function setDetailOpen(open) {
      detail.hidden = !open;
      workspace.classList.toggle('detail-collapsed', !open);
      detailToggle.setAttribute('aria-expanded', String(open));
      detailToggle.textContent = open ? '收起详情' : '展开详情';
    }

    detailToggle.onclick = () => setDetailOpen(detail.hidden);
    detailClose.onclick = () => {
      setDetailOpen(false);
      detailToggle.focus();
    };

    function showGalleryImage(index) {
      const image = gallery[index];
      if (!image) return;
      imageIndex = index;
      imageCount.textContent = `${index + 1} / ${gallery.length}`;
      imagePrev.setAttribute('aria-disabled', String(index === 0));
      imageNext.setAttribute('aria-disabled', String(index === gallery.length - 1));
      imageOriginal.href = image.url;

      const status = document.createElement('span');
      status.setAttribute('role', 'status');
      status.textContent = '正在加载图片…';
      const img = document.createElement('img');
      img.alt = image.alt || `第 ${index + 1} 张配图`;
      img.hidden = true;
      img.onload = () => { status.remove(); img.hidden = false; };
      img.onerror = () => { status.textContent = '图片暂时无法加载，可以尝试在新标签页打开原图。'; };
      imageStage.replaceChildren(status, img);
      img.src = image.url;
    }

    function openImage(images, index) {
      gallery = images;
      imageNav.hidden = images.length < 2;
      imageDialog.classList.toggle('has-gallery', images.length > 1);
      showGalleryImage(index);
      imageDialog.showModal();
    }

    imagePrev.onclick = () => showGalleryImage(imageIndex - 1);
    imageNext.onclick = () => showGalleryImage(imageIndex + 1);
    imageDialog.addEventListener('keydown', (event) => {
      if (gallery.length < 2 || event.altKey || event.ctrlKey || event.metaKey) return;
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      showGalleryImage(imageIndex + (event.key === 'ArrowLeft' ? -1 : 1));
    });
    imageDialog.addEventListener('click', (event) => {
      if (event.target === imageDialog) imageDialog.close();
    });
    imageDialog.addEventListener('close', () => {
      if (imageDialog.open) return;
      gallery = [];
      imageStage.replaceChildren();
    });
    document.addEventListener('error', (event) => {
      if (!event.target.matches?.('.item-thumbnail img, .inbox-media-thumb img')) return;
      event.target.parentElement.classList.add('image-failed');
      event.target.remove();
    }, true);

    const modal = $('#trialModal');
    const slotSel = $('#slotSelect');
    const runBtn = $('#runBtn');

    const paint = () => {
      if (!cur) return;
      $('#dTitle').textContent = shortTitle(cur.title);
      $('#dAuthor').textContent = `${cur.author} · ${cur.sourceName} · ${cur.capturedAt || ''}`;
      const st = $('#dStatus');
      st.textContent = (cur.hasFull ? '正文完整' : '仅目录') + ' · 未试验';
      const full = cur.prompt || '';
      $('#dPrompt').textContent = full.length > 105 ? full.slice(0, 105).trimEnd() + '…' : full;
      renderExtras('dPrompt', 'dExtras', cur, openImage);
      const pb = $('#dPrompt');
      if (pb) { pb.style.cursor = 'pointer'; pb.title = '点击查看全文与配图'; pb.onclick = () => openReader(cur, openImage); }
      $('#dSlots').innerHTML = (cur.slots || []).slice(0, 3).map((s) => `<div class="fieldbox"><small>${esc(s.name)}</small><b>${esc(s.value)}</b></div>`).join('') || '<div class="fieldbox"><small>槽位</small><b>未识别</b></div>';
      $('#dOrigin').innerHTML = esc(cur.origin || cur.sourceName) + (cur.sourceUrl ? ` · <a href="${esc(cur.sourceUrl)}" target="_blank" rel="noreferrer">原帖</a>` : '');
      if (slotSel) slotSel.innerHTML = (cur.slots || []).map((s) => `<option>${esc(s.name)} · ${esc(s.value)}</option>`).join('') || '<option>无槽位</option>';
      if (runBtn && runBtn.dataset.done !== '1') {
        runBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="m8 5 11 7-11 7z"/></svg>一键试验';
        runBtn.style.background = '';
        runBtn.style.borderColor = '';
      }
    };

    const draw = () => {
      const view = items.filter((it) => {
        if (filter === 'x') return it.sourceType === 'x';
        if (filter === 'extracted') return it.hasFull;
        if (filter === 'todo') return !it.hasFull;
        return true;
      });
      list.innerHTML = '';
      selectedRow = null;
      if (!view.length) {
        list.innerHTML = '<div class="empty">这一组暂时没有内容。去「账号监控」添加账号，或到「外接源」同步一次。</div>';
        return;
      }
      view.forEach((it) => {
        const images = inboxImages(it);
        const selected = it.id === cur?.id;
        const el = document.createElement('button');
        el.type = 'button';
        el.className = 'item' + (selected ? ' selected' : '');
        el.setAttribute('aria-pressed', String(selected));
        if (selected) selectedRow = el;
        el.innerHTML = `<span class="avatar ${avatarCls(it)}" aria-hidden="true">${esc(initial(it.author))}</span>
          <span><strong class="item-title">${esc(shortTitle(it.title, 40))}</strong><span class="item-summary">${esc(short(it.prompt))}</span>
          <span class="meta"><span>${esc(it.author)}</span>
          <span class="${it.hasFull ? 'ok-txt' : 'warn-txt'}">${it.hasFull ? '已提取' : '仅目录'}</span>
          <span class="tag">${esc(it.use)}</span>
          ${images.length ? `<span class="tag">${images.length} 图</span>` : ''}</span></span>
          <span class="item-side"><span class="time">${esc(day(it.capturedAt))}</span>
          ${images.length ? `<span class="item-thumbnail">${inboxThumb(images[0])}</span>` : ''}</span>`;
        el.onclick = () => {
          selectedRow?.classList.remove('selected');
          selectedRow?.setAttribute('aria-pressed', 'false');
          selectedRow = el;
          el.classList.add('selected');
          el.setAttribute('aria-pressed', 'true');
          cur = it;
          paint();
          setDetailOpen(true);
          if (singlePane.matches) detailClose.focus();
        };
        list.appendChild(el);
      });
    };

    try {
      const data = await api('/api/items?limit=30');
      items = data.items || [];
      cur = items[0] || null;
      const eyebrow = $('.feedhead .eyebrow');
      if (eyebrow) eyebrow.textContent = '今天 · ' + new Date().toLocaleDateString('zh-CN', { month: 'long', day: 'numeric' });
      const n = $('.feedtitle .new');
      if (n) n.textContent = `${data.total} 条已入库 · 最近 ${items.length} 条`;
      draw(); paint();
      detailToggle.disabled = !cur;
      setDetailOpen(Boolean(cur && !singlePane.matches));
      if (new URLSearchParams(location.search).has('read') && cur) openReader(cur, openImage);
    } catch {
      list.innerHTML = '<div class="empty">没有连上本地服务。先运行 <b class="mono">node server.js</b>，再打开 http://127.0.0.1:8787</div>';
    }

    $$('.filter').forEach((b) => (b.onclick = () => {
      $$('.filter').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
      filter = b.dataset.f || 'all';
      draw();
    }));

    if (runBtn) {
      runBtn.onclick = () => {
        if (!cur) return;
        if (modal) {
          const t = modal.querySelector('.field input');
          if (t) t.value = shortTitle(cur.title, 40);
          const ts = document.getElementById('trialSlot');
          if (ts) ts.innerHTML = (cur.slots || []).map((x) => `<option>${esc(x.name)} · ${esc(x.value)}</option>`).join('') || '<option>无槽位</option>';
          modal.classList.add('open');
        } else {
          createTrial();
        }
      };
    }

    const runCanvas = $('#runCanvas');
    if (runCanvas)
      runCanvas.onclick = () => {
        if (!cur) return notify('先选一条提示词');
        sendToCanvas([cur.id], runCanvas);
      };
    $$('[data-close]').forEach((b) => (b.onclick = () => modal && modal.classList.remove('open')));
    if (modal) modal.onclick = (e) => { if (e.target === modal) modal.classList.remove('open'); };

    async function createTrial() {
      if (!cur) return;
      const ts = document.getElementById('trialSlot');
      const slot = ts ? ts.value : (slotSel ? slotSel.value : '');
      try {
        await post('/api/trials', {
          itemId: cur.id,
          model: 'GPT Image 2.5',
          ratio: '9:16',
          changed: slot ? `只替换槽位：${slot}` : '未改：原文'
        });
        if (runBtn) {
          runBtn.dataset.done = '1';
          runBtn.innerHTML = '<svg viewBox="0 0 24 24"><path d="m5 12 4 4 10-9"/></svg>已加入试验队列';
          runBtn.style.background = 'var(--teal)';
          runBtn.style.borderColor = 'var(--teal)';
        }
        notify('已加入试验队列，去「试验记录」查看');
      } catch {
        notify('加入失败：本地服务没响应');
      }
    }

    const confirm = $('#confirmTrial');
    if (confirm) confirm.onclick = async () => {
      if (modal) modal.classList.remove('open');
      await createTrial();
    };
  }

  // "2026-11-25T00:00:00.000Z" / "2026-11-25" -> "2026-11-25"；「今天」「昨天」原样返回
  function dayStr(v) {
    const t = String(v || '').trim();
    if (!t) return '—';
    return /^\d{4}-\d{2}-\d{2}/.test(t) ? t.slice(0, 10) : t;
  }

  async function initAccounts() {
    const host = $('#accts');
    if (!host) return;
    let data = { accounts: [] };

    const row = (a) => {
      const el = document.createElement('div');
      el.className = 'acct';
      const badge = a.issue ? `<span class="tag warn">${esc(a.issue)}</span>` : `<span class="tag ${a.today ? 'ok' : ''}">${a.today || 0} 条</span>`;
      el.innerHTML = `<div><button class="switch ${a.on ? 'on' : ''}" aria-label="开关 ${esc(a.name)}"></button></div>
        <div class="who"><b>${esc(a.name)}</b><span>${esc(a.handle)}</span></div>
        <div><span class="tag">${esc(a.use)}</span></div>
        <div class="mini"><b>${esc(a.freq)}</b></div>
        <div class="mini"><b>${esc(a.scope)}</b></div>
        <div class="mini"><b>${esc(dayStr(a.lastCheck))}</b></div>
        <div style="text-align:right">${badge}</div>`;
      const sw = el.querySelector('.switch');
      sw.onclick = async () => {
        const next = !a.on;
        try { await patch('/api/accounts/' + a.id, { on: next }); } catch { notify('开关没保存'); return; }
        a.on = next;
        sw.classList.toggle('on', a.on);
        refreshStats();
      };
      return el;
    };

    const draw = () => {
      host.innerHTML = '';
      if (!data.accounts.length) {
        host.innerHTML = '<div class="empty">还没有监控账号。右上角「添加监控账号」开始。</div>';
        return;
      }
      data.accounts.forEach((a) => host.appendChild(row(a)));
    };

    const refreshStats = () => {
      const on = data.accounts.filter((a) => a.on).length;
      const today = data.accounts.reduce((s, a) => s + (a.today || 0), 0);
      const issue = data.accounts.filter((a) => a.issue).length;
      const nums = $$('.stat b');
      if (nums[0]) nums[0].textContent = data.accounts.length;
      if (nums[1]) nums[1].textContent = on;
      if (nums[2]) nums[2].textContent = today;
      if (nums[3]) nums[3].textContent = issue;
      const off = data.accounts.length - on;
      const setCount = (id, n, label) => {
        const el = document.getElementById(id);
        if (el) el.textContent = label + ' ' + n;
      };
      setCount('acctCAll', data.accounts.length, '全部');
      setCount('acctCOn', on, '运行中');
      setCount('acctCOff', off, '已暂停');
      setCount('acctCIssue', issue, '需处理');
    };

    try {
      data = await api('/api/accounts');
      draw(); refreshStats();
    } catch {
      host.innerHTML = '<div class="empty">没有连上本地服务（node server.js）。</div>';
    }

    const modal = $('#addModal');
    const addBtn = $('#addBtn');
    if (addBtn) addBtn.onclick = () => modal && modal.classList.add('open');
    $$('[data-close]').forEach((b) => (b.onclick = () => modal && modal.classList.remove('open')));
    if (modal) modal.onclick = (e) => { if (e.target === modal) modal.classList.remove('open'); };

    const confirm = $('#addConfirm');
    if (confirm) confirm.onclick = async () => {
      const input = $('#handle');
      const handle = (input && input.value || '').trim();
      if (!handle) { input && input.focus(); return; }
      try {
        const acc = await post('/api/accounts', { handle });
        data.accounts.push(acc);
        draw(); refreshStats();
        if (modal) modal.classList.remove('open');
        if (input) input.value = '';
        notify('已添加，先抓最近 20 条做回填预览');
      } catch {
        notify('添加失败：本地服务没响应');
      }
    };

    $$('.toolbar .filter').forEach((b) => (b.onclick = () => {
      $$('.toolbar .filter').forEach((x) => x.classList.remove('active'));
      b.classList.add('active');
    }));

    try {
      const { logs } = await api('/api/logs');
      const last = logs.find((l) => l.source === 'X 监控');
      const el = $('#lastScan');
      if (el) el.textContent = last ? fmtTime(last.time) : '还没采过';
    } catch {}
  }

  async function initSources() {
    const wrap = $('#cards');
    if (!wrap) return;

    const modeChips = (modes) => ['本地缓存', '公开抓取', '登录态读取', '仅预览']
      .map((m) => `<span class="${modes.includes(m) ? 'on' : ''}">${m}</span>`).join('');

    const card = (s) => {
      const tone = s.status === 'ok' ? 'ok' : s.status === 'warn' ? 'warn' : '';

      const label = s.status === 'ok' ? '运行正常' : s.status === 'warn' ? '需登录' : '待适配';
      const dot = s.status === 'ok' ? '' : s.status === 'warn' ? 'warn' : 'idle';
      return `<section class="card" data-source="${esc(s.id)}">
        <div class="cardhd"><i class="dot ${dot}"></i><h3>${esc(s.name)}</h3><span class="tag ${tone}">${label}</span></div>
        <div class="cardbd">
          <p class="desc">${esc(s.desc)}</p>
          <div class="kv"><span>已入库条目</span><b class="mono">${s.count}</b></div>
          <div class="kv"><span>使用方式</span><b>${esc(s.freq)}</b></div>
          <a class="srcurl" href="${esc(s.url || '#')}" target="_blank" rel="noreferrer">${esc(s.url || '')}</a>
          <p class="policy">${esc(s.policy || '')}</p>
          <p class="policy rule">${esc(s.rule || '')}</p>
        </div>
        <div class="cardfoot"><a class="btn primary sm" href="${esc(s.url || '#')}" target="_blank" rel="noreferrer">打开网站 ↗</a></div>
      </section>`;
    };

    try {
      const { sources } = await api('/api/sources');
      wrap.innerHTML = sources.map(card).join('');
      const SITE = {
        promptsref: 'https://promptsref.com/zh/library/gpt-image',
        yooai: 'https://yooai.site/zh-hans/image',
        webtomind: 'https://webtomind.com/zh-CN/prompts'
      };
      $$('[data-open]', wrap).forEach((b) => (b.onclick = () => window.open(SITE[b.dataset.open] || '/', '_blank', 'noopener')));
      const logBody = $('#logBody');
      if (logBody) {
        const { logs } = await api('/api/logs');
        const lastEl = $('#lastSyncAll');
        if (lastEl) lastEl.textContent = logs.length ? fmtTime(logs[0].time) : '还没采过';
        logBody.innerHTML = (logs.length ? logs : []).map((l) => `<tr><td class="t">${esc(new Date(l.time).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }))}</td><td>${esc(l.source)}</td><td><span class="tag">${esc(l.result)}</span></td><td class="mono">+${l.added || 0}</td></tr>`).join('') || '<tr><td colspan="4" class="tsub" style="padding:14px">还没有采集记录。跑一次 <b class="mono">collect.bat</b> 或 <b class="mono">crawl.mjs</b> 就会记在这里。</td></tr>';
      }
    } catch {
      wrap.innerHTML = '<div class="empty" style="grid-column:1/-1">没有连上本地服务（node server.js）。</div>';
    }
  }

  async function initLibrary() {
    const rows = $('#rows');
    if (!rows) return;
    let use = 'all';
    let source = 'all';
    let q = '';
    let cur = null;
    const selected = new Set();

    const bulk = $('#bulkbar');
    const syncBulk = () => {
      if (bulk) bulk.style.display = selected.size ? 'flex' : 'none';
      const c = $('#selCount');
      if (c) c.textContent = selected.size;
      const e1 = $('#expCount');
      if (e1) e1.textContent = selected.size;
      const e2 = $('#expSel');
      if (e2) e2.textContent = selected.size;
    };

    const paint = () => {
      if (!cur) return;
      $('#dTitle').textContent = shortTitle(cur.title);
      const rev = cur.revCount ? `<span class="tag">${cur.revCount} 版</span>` : '';
      $('#dMeta').innerHTML = `<span class="tag">${esc(cur.sourceName)}</span><span class="tag blue">${esc(cur.use)}</span><span>${esc(cur.author)}</span>${rev}`;
      const full = cur.prompt || '';
      $('#dPrompt').textContent = full.length > 105 ? full.slice(0, 105).trimEnd() + '…' : full;
      renderExtras('dPrompt', 'dExtras', cur);
      const pb = $('#dPrompt');
      if (pb) { pb.style.cursor = 'pointer'; pb.title = '点击查看全文与配图'; pb.onclick = () => openReader(cur); }
      $('#dSlots').innerHTML = (cur.slots || []).map((s) => `<div class="fieldbox"><small>${esc(s.name)}</small><b>${esc(s.value)}</b></div>`).join('');
      $('#dOrigin').innerHTML = `${esc(cur.origin || '')}<br>采集于 ${esc(cur.capturedAt || '')} · ${cur.hasFull ? '原文完整' : '仅目录'}` + (cur.sourceUrl ? `<br><a href="${esc(cur.sourceUrl)}" target="_blank" rel="noreferrer">打开原页 ↗</a>` : '');
      const fb = $('#favBtn');
      if (fb) fb.textContent = cur.fav ? '已收藏' : '收藏';
      const vBox = $('#dVerified');
      if (vBox) {
        const vs = cur.verified || [];
        vBox.style.display = vs.length ? '' : 'none';
        const vsh = $('#vshots');
        if (vsh) vsh.innerHTML = vs.map((u) => `<a href="${esc(u)}" target="_blank" rel="noreferrer"><img src="${esc(u)}" alt="已验证版本"></a>`).join('');
      }
    };

    const draw = async () => {
      const params = new URLSearchParams({ limit: '200' });
      if (use !== 'all') params.set('use', use);
      if (source !== 'all') params.set('source', source);
      if (q) params.set('q', q);
      let data;
      try {
        data = await api('/api/items?' + params.toString());
      } catch {
        rows.innerHTML = '<tr><td colspan="7" class="tsub" style="padding:18px">没有连上本地服务（node server.js 8787）。</td></tr>';
        return;
      }
      rows.innerHTML = '';
      $('#empty').style.display = data.items.length ? 'none' : 'block';
      data.items.forEach((it) => {
        const tr = document.createElement('tr');
        if (cur && it.id === cur.id) tr.className = 'sel';
        if (selected.has(it.id)) tr.classList.add('picked');
        tr.innerHTML = `<td><input class="pick" type="checkbox"${selected.has(it.id) ? ' checked' : ''} aria-label="选择"></td>
          <td><button class="fav ${it.fav ? 'on' : ''}" aria-label="收藏">${it.fav ? '★' : '☆'}</button></td>
          <td><div class="tmain">${esc(it.title)}</div><div class="tsub">${esc(it.author)}${it.revCount ? ' · ' + it.revCount + ' 版' : ''}</div></td>
          <td><span class="tag">${esc(it.sourceName)}</span></td>
          <td><span class="tag blue">${esc(it.use)}</span></td>
          <td class="mono">${(it.slots || []).length}</td>
          <td>${it.hasFull ? '<span class="tag ok">有全文</span>' : '<span class="tag warn">仅目录</span>'}</td>`;
        const cb = tr.querySelector('.pick');
        cb.onclick = (e) => {
          e.stopPropagation();
          if (cb.checked) selected.add(it.id); else selected.delete(it.id);
          tr.classList.toggle('picked', cb.checked);
          syncBulk();
        };
        tr.onclick = async (e) => {
          if (e.target.classList.contains('fav')) {
            const next = !it.fav;
            try { await patch('/api/items/' + it.id, { fav: next }); } catch { notify('收藏没保存'); return; }
            it.fav = next;
            draw();
            return;
          }
          cur = it;
          closeEdit();
          draw(); paint();
        };
        rows.appendChild(tr);
      });
      const totalEl = $('.filterspace h2');
      if (totalEl) totalEl.textContent = `${data.total} 条提示词`;
      if (!cur && data.items.length) {
        cur = data.items[0];
        const first = rows.querySelector('tr');
        if (first) first.classList.add('sel');
        paint();
      }
    };

    await draw();
    try {
      const st = await api('/api/stats');
      const sub = $('.filterspace p');
      if (sub) sub.textContent = `X 账号 ${st.bySource.X || 0} 条 · Promptsref ${st.bySource.Promptsref || 0} 条 · 手动 ${st.bySource['手动'] || 0} 条`;
      $$('#useChips .chip').forEach((b) => {
        const n = b.querySelector('.n');
        if (!n) return;
        const u = b.dataset.u;
        n.textContent = u === 'all' ? st.total : (st.byUse[u] || 0);
      });
    } catch {}

    $$('#useChips .chip').forEach((b) => (b.onclick = () => {
      $$('#useChips .chip').forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
      use = b.dataset.u || 'all';
      draw();
    }));
    $$('[data-s]').forEach((b) => (b.onclick = () => {
      $$('[data-s]').forEach((x) => x.classList.remove('on'));
      b.classList.add('on');
      source = b.dataset.s || 'all';
      draw();
    }));
    const qInput = $('#q');
    if (qInput) {
      let timer;
      qInput.oninput = () => {
        clearTimeout(timer);
        timer = setTimeout(() => { q = qInput.value.trim().toLowerCase(); draw(); }, 220);
      };
    }

    /* ---- 批量操作 ---- */
    const doBulk = async (action, extra) => {
      if (!selected.size) return notify('先勾选几条');
      if (action === 'delete' && !confirm(`删除选中的 ${selected.size} 条？会在回收站保留 30 天，可以恢复。`)) return;
      try {
        const r = await post('/api/items/bulk', Object.assign({ action, ids: [...selected] }, extra || {}));
        notify(`已处理 ${r.affected} 条`);
      } catch { return notify('操作失败：本地服务没响应'); }
      selected.clear();
      syncBulk();
      if (action === 'delete') cur = null;
      await draw();
      if (cur) paint();
    };
    $$('[data-bulk]').forEach((b) => (b.onclick = () => doBulk(b.dataset.bulk)));
    const useBtn = $('#useBtn');
    const useMenu = $('#useMenu');
    if (useBtn && useMenu) useBtn.onclick = () => { useMenu.style.display = useMenu.style.display === 'none' ? 'block' : 'none'; };
    $$('#useMenu [data-use]').forEach((b) => (b.onclick = () => {
      if (useMenu) useMenu.style.display = 'none';
      doBulk('use', { use: b.dataset.use });
    }));
    const bulkClear = $('#bulkClear');
    if (bulkClear) bulkClear.onclick = () => { selected.clear(); syncBulk(); draw(); };

    /* ---- 导出 ---- */
    const expModal = $('#exportModal');
    const openExport = () => {
      if (!expModal) return;
      const selLabel = expModal.querySelector('[name=scope][value=sel]');
      if (selLabel) selLabel.disabled = !selected.size;
      const allLabel = expModal.querySelector('[name=scope][value=all]');
      if (allLabel && !selected.size) allLabel.checked = true;
      syncBulk();
      expModal.classList.add('open');
    };
    const expBtn = $('#expBtn');
    if (expBtn) expBtn.onclick = openExport;
    const bulkExport = $('#bulkExport');
    if (bulkExport) bulkExport.onclick = openExport;
    const bulkCanvas = $('#bulkCanvas');
    if (bulkCanvas)
      bulkCanvas.onclick = () => {
        if (!selected.size) return notify('先勾几条提示词');
        // 一批太大就别一张张下配图了，慢；超过 5 条只推提示词
        sendToCanvas([...selected], bulkCanvas, { maxImages: selected.size > 5 ? 0 : 2 });
      };
    if (expModal) {
      expModal.onclick = (e) => { if (e.target === expModal) expModal.classList.remove('open'); };
      $$('[data-expclose]').forEach((b) => (b.onclick = () => expModal.classList.remove('open')));
      const go = $('#expGo');
      if (go) go.onclick = () => {
        const fmt = (expModal.querySelector('input[name=fmt]:checked') || {}).value || 'md';
        const scope = (expModal.querySelector('input[name=scope]:checked') || {}).value || 'sel';
        const p = new URLSearchParams({ format: fmt });
        if (scope === 'sel' && selected.size) p.set('ids', [...selected].join(','));
        else {
          if (use !== 'all') p.set('use', use);
          if (source !== 'all') p.set('source', source);
          if (q) p.set('q', q);
          p.set('limit', '5000');
        }
        window.location.href = '/api/export?' + p.toString();
        expModal.classList.remove('open');
      };
    }

    /* ---- 单条编辑 ---- */
    const dView = $('#dView');
    const dEdit = $('#dEdit');
    const openEdit = () => {
      if (!cur) return;
      $('#eTitle').value = cur.title || '';
      $('#ePrompt').value = cur.prompt || '';
      $('#eUse').value = cur.use || '抓拍写实';
      $('#eTags').value = (cur.tags || []).join(', ');
      $('#eSlots').value = (cur.slots || []).map((s) => s.name + '\uff5c' + s.value).join('\n');
      if (dView) dView.style.display = 'none';
      if (dEdit) dEdit.style.display = 'block';
    };
    const closeEdit = () => {
      if (dEdit) dEdit.style.display = 'none';
      if (dView) dView.style.display = '';
    };
    const editBtn = $('#editBtn');
    if (editBtn) editBtn.onclick = openEdit;
    $$('[data-editclose]').forEach((b) => (b.onclick = closeEdit));
    const editSave = $('#editSave');
    if (editSave) editSave.onclick = async () => {
      if (!cur) return;
      const slots = $('#eSlots').value.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
        const parts = l.split(/\uff5c|\|/);
        return { name: (parts[0] || '').trim(), value: parts.slice(1).join('|').trim() };
      }).filter((x) => x.name);
      const body = {
        title: $('#eTitle').value.trim(),
        prompt: $('#ePrompt').value.trim(),
        use: $('#eUse').value,
        tags: $('#eTags').value.split(/[,，]/).map((t) => t.trim()).filter(Boolean),
        slots
      };
      if (!body.title || !body.prompt) return notify('标题和正文不能空');
      try { cur = await patch('/api/items/' + cur.id, body); } catch { return notify('保存失败：本地服务没响应'); }
      closeEdit(); paint(); draw(); notify('已保存，旧内容进了版本记录');
    };

    const favBtn = $('#favBtn');
    if (favBtn) favBtn.onclick = async () => {
      if (!cur) return;
      const next = !cur.fav;
      try { await patch('/api/items/' + cur.id, { fav: next }); } catch { return notify('收藏没保存'); }
      cur.fav = next;
      paint(); draw();
    };
    const copyBtn = $('#copyBtn');
    if (copyBtn) copyBtn.onclick = () => {
      if (!cur) return;
      navigator.clipboard && navigator.clipboard.writeText(cur.prompt).catch(() => {});
      copyBtn.textContent = '已复制';
      setTimeout(() => (copyBtn.textContent = '复制'), 1400);
    };
    const tryBtn = $('#tryBtn');
    if (tryBtn) tryBtn.onclick = async () => {
      if (!cur) return notify('先选一条提示词');
      try {
        const m = (cur.prompt || '').match(/(\d{1,2}:\d{1,2})/);
        await post('/api/trials', {
          itemId: cur.id,
          model: 'gpt-image-2',
          modelId: 'gpt-image-2',
          ratio: m ? m[1] : '9:16',
          changed: '未改：原文',
          generate: true
        });
        notify('已提交 GPT Image 生成，去「试验记录」看结果');
      } catch { notify('加入失败：本地服务没响应'); }
    };
    const dSend = $('#dSend');
    if (dSend) dSend.onclick = () => {
      if (!cur) return notify('先选一条提示词');
      sendToCanvas([cur.id], dSend);
    };

    const delBtn = $('#delBtn');
    if (delBtn) delBtn.onclick = async () => {
      if (!cur) return;
      if (!confirm('删除这条？会在回收站保留 30 天。')) return;
      try {
        const r = await fetch('/api/items/' + cur.id, { method: 'DELETE' });
        if (!r.ok) throw 0;
      } catch { return notify('删除失败'); }
      selected.delete(cur.id);
      syncBulk();
      cur = null;
      closeEdit();
      await draw();
      notify('已移入回收站');
    };

    /* ---- 导入 / 新建（沿用） ---- */
    const importBtn = $('#importBtn');
    if (importBtn) importBtn.onclick = () => {
      let m = document.getElementById('importModal');
      if (!m) {
        m = document.createElement('div');
        m.id = 'importModal';
        m.className = 'overlay';
        m.innerHTML = `<div class="modal">
          <h2>批量导入提示词</h2>
          <p class="lead">粘贴 JSON 数组，或多条用 <b>---</b> 分隔的纯文本。每条必须有正文，标题取第一行；最多 50 条。</p>
          <div class="grid2">
            <div class="field"><label>来源</label><select id="impSrc"><option>手动</option><option>WebToMind</option><option>YOOAI</option><option>Promptsref</option><option>X</option></select></div>
            <div class="field"><label>用途</label><select id="impUse"><option>抓拍写实</option><option>影棚画报</option><option>二次元 COS</option><option>机制实验</option><option>国风古装</option></select></div>
          </div>
          <div class="field"><label>内容</label><textarea id="impText" rows="7" placeholder='[{"title":"示例","prompt":"……"}]&#10;或：&#10;标题一&#10;正文……&#10;---&#10;标题二&#10;正文……'></textarea></div>
          <div class="modalfoot"><button class="btn" data-impclose>取消</button><button class="btn primary" id="impGo">导入</button></div>
        </div>`;
        document.body.appendChild(m);
        m.addEventListener('click', (e) => { if (e.target === m) m.classList.remove('open'); });
        m.querySelector('[data-impclose]').onclick = () => m.classList.remove('open');
        m.querySelector('#impGo').onclick = async () => {
          const raw = m.querySelector('#impText').value.trim();
          if (!raw) return notify('先粘贴内容');
          const src = m.querySelector('#impSrc').value;
          const useSel = m.querySelector('#impUse').value;
          let list = [];
          if (raw.startsWith('[')) {
            try {
              list = JSON.parse(raw).filter((x) => x && x.prompt).map((x) => ({ title: x.title || String(x.prompt).slice(0, 36), prompt: x.prompt, sourceName: x.sourceName || src, use: x.use || useSel }));
            } catch { return notify('JSON 解析失败，检查格式'); }
          } else {
            list = raw.split(/\n\s*-{3,}\s*\n/).map((part) => {
              const lines = part.trim().split('\n');
              return { title: lines[0].trim().slice(0, 46) || '未命名', prompt: part.trim(), sourceName: src, use: useSel };
            }).filter((x) => x.prompt.length > 20);
          }
          list = list.slice(0, 50);
          if (!list.length) return notify('没识别到有效条目');
          let ok = 0;
          for (const it of list) {
            try { await post('/api/items', it); ok++; } catch {}
          }
          m.classList.remove('open');
          m.querySelector('#impText').value = '';
          await draw();
          notify(`已导入 ${ok} 条`);
        };
      }
      m.classList.add('open');
    };

    const modal = $('#newModal');
    const newBtn = $('#newBtn');
    if (newBtn) newBtn.onclick = () => modal && modal.classList.add('open');
    $$('[data-close]').forEach((b) => (b.onclick = () => modal && modal.classList.remove('open')));
    if (modal) modal.onclick = (e) => { if (e.target === modal) modal.classList.remove('open'); };
    const saveBtn = modal && modal.querySelector('.modalfoot .primary');
    if (saveBtn) saveBtn.onclick = async (e) => {
      const title = modal.querySelector('.field input');
      const text = modal.querySelector('textarea');
      if (!title || !text || !title.value.trim() || !text.value.trim()) return notify('标题和原文都要填');
      try {
        await post('/api/items', { title: title.value.trim(), prompt: text.value.trim(), sourceName: '手动' });
        modal.classList.remove('open');
        title.value = ''; text.value = '';
        await draw();
        notify('已保存到提示词库');
      } catch { notify('保存失败：本地服务没响应'); }
    };
  }

  async function initOverview() {
    const fmt = (n) => Number(n || 0).toLocaleString('en-US');
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    const rows = document.getElementById('ovRows');
    let items = [];
    let cur = null;

    function paint() {
      if (!cur) return;
      const ovt = cur.title || '—'; set('ovTitle', ovt.length > 20 ? ovt.slice(0, 20) + '…' : ovt);
      const src = cur.sourceType === 'x' ? 'X 账号' : (cur.sourceName || '本地');
      const ratio = (cur.slots || []).find((sl) => sl.name === '画幅');
      const dl = document.getElementById('ovInfo');
      if (dl) {
        const info = [
          ['来源', `${src}${cur.author ? ' · ' + cur.author : ''}`],
          ['用途', cur.use || '—'],
          ['槽位', `${(cur.slots || []).length} 个`],
          ['画幅', ratio ? ratio.value : '—'],
          ['采集时间', String(cur.capturedAt || '').slice(0, 10)],
        ];
        dl.innerHTML = info.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('');
      }
      const fullText = cur.prompt || '—'; set('ovFull', fullText.length > 180 ? fullText.slice(0, 180) + '…' : fullText);
      const heroImg = document.getElementById('ovHeroImg');
      const imgs = cur.images || [];
      const heroUrl = imgs[0] && imgs[0].url ? imgs[0].url : '';
      if (heroImg) {
        if (heroUrl) { heroImg.src = heroUrl; heroImg.style.display = 'block'; }
        else { heroImg.removeAttribute('src'); heroImg.style.display = 'none'; }
      }
      set('ovPlus', '+' + Math.max(0, imgs.length - 1));
      if (heroImg) {
        heroImg.onerror = () => { heroImg.style.display = 'none'; };
        if (heroImg.complete && heroImg.naturalWidth === 0) heroImg.style.display = 'none';
      }
      const fav = document.querySelector('.dtitle .star');
      if (fav) fav.textContent = cur.fav ? '★' : '☆';
    }

    function draw() {
      if (!rows) return;
      const grads = ['', 't2', 't3', 't4'];
      rows.innerHTML = items.map((it, i) => {
        const first = (it.images || [])[0];
        const img = first && first.url ? first.url : '';
        const thumb = `<div class="thumb ${grads[i % 4]}">${img ? `<img src="${esc(img)}" alt="" loading="lazy">` : ''}</div>`;
        const tags = (it.tags || []).slice(0, 2).map((t) => `<span class="tag p">${esc(t)}</span>`).join('')
          + `<span class="tag">${(it.slots || []).length} 槽位</span>`;
        const src = it.sourceType === 'x' ? 'X 账号' : (it.sourceName || '本地');
        return `<tr class="${cur && cur.id === it.id ? 'sel' : ''}" data-id="${esc(it.id)}">
          <td><input class="pick" type="checkbox" aria-label="选择"></td>
          <td>${thumb}</td>
          <td><div class="tmain">${esc(it.title || '(无标题)')}</div><div class="tsub">${esc(String(it.prompt || '').replace(/\s+/g, ' ').slice(0, 46))}…</div><div class="tags">${tags}</div></td>
          <td><div class="src"><i>${it.sourceType === 'x' ? 'X' : 'P'}</i>${esc(src)}</div></td>
          <td class="mono" style="font-size:11px">${esc(String(it.capturedAt || '').slice(0, 10))}</td>
          <td><button class="star${it.fav ? ' on' : ''}">${it.fav ? '★' : '☆'}</button></td>
        </tr>`;
      }).join('');

      $$('#ovRows tr').forEach((tr) => {
        tr.addEventListener('click', (e) => {
          if (e.target.closest('.pick') || e.target.closest('.star')) return;
          cur = items.find((x) => x.id === tr.dataset.id) || cur;
          draw(); paint();
        });
      });
      $$('#ovRows .thumb img').forEach((im) => {
        im.addEventListener('error', () => im.remove());
        if (im.complete && im.naturalWidth === 0) im.remove();
      });
      $$('#ovRows .star').forEach((b) => {
        b.addEventListener('click', async (e) => {
          e.stopPropagation();
          const tr = b.closest('tr');
          const it = items.find((x) => x.id === tr.dataset.id);
          if (!it) return;
          await patch('/api/items/' + it.id, { fav: !it.fav });
          it.fav = !it.fav;
          draw();
        });
      });
    }

    try {
      const st = await api('/api/stats');
      const h = await api('/api/health');
      const list = await api('/api/items?limit=8');
      items = list.items || [];
      cur = items[0] || null;

      set('ovTotal', fmt(st.total));
      set('ovX', fmt(st.bySource && st.bySource.X));
      set('ovP', fmt(st.bySource && st.bySource.Promptsref));
      set('ovVerified', fmt(st.verified));
      set('ovIssues', fmt((h.dupGroups || 0) + (h.short || 0) + (h.noImage || 0) + (h.noSource || 0)));
      set('ovToday', `今日新增 ${fmt(st.today)} 条`);
      set('ovAccNote', `来自 ${fmt(st.accounts)} 个账号`);
      set('ovCnt', `（${fmt(st.total)}）`);
      set('ovPageNote', `共 ${fmt(st.total)} 条 · 这里显示最近 ${fmt(items.length)} 条`);
      set('ovSideCount', `${fmt(st.total)} 条`);
      set('ovNavLib', fmt(st.total));
      set('ovNavIssues', fmt(h.dupGroups));
      set('ovNavInbox', fmt(st.today));
      const bar = document.getElementById('ovSideBar');
      if (bar) bar.style.width = Math.min(100, Math.round((st.total / 5000) * 100)) + '%';

      const checks = document.getElementById('ovChecks');
      if (checks) {
        checks.innerHTML = [
          ['重复提示词', h.dupGroups],
          ['过短提示词', h.short],
          ['无图片结果', h.noImage],
          ['无效来源', h.noSource],
        ].map(([k, v]) => `<li><span>${k}</span><b>${fmt(v)} ›</b></li>`).join('');
      }

      draw(); paint();
    } catch (e) {
      const box = document.getElementById('ovChecks');
      if (box) box.innerHTML = `<li><span style="color:#B23A54">加载失败</span><b>${esc(e && e.message ? e.message : String(e))}</b></li>`;
      notify('概览加载失败：' + (e && e.message ? e.message : e));
    }
  }

  async function initHealth() {
    const set = (id, v) => { const el = document.getElementById(id); if (el) el.textContent = v; };
    const fmt = (n) => Number(n || 0).toLocaleString('en-US');
    let health = null;

    async function load() {
      const t0 = performance.now();
      health = await api('/api/health');
      const ms = Math.round(performance.now() - t0);
      set('hTotal', fmt(health.total));
      set('sDup', fmt(health.dupGroups));
      set('sShort', fmt(health.short));
      set('sNoImg', fmt(health.noImage));
      set('sNoSrc', fmt(health.noSource));
      set('iDup', `${fmt(health.dupGroups)} 组`);
      set('iShort', `${fmt(health.short)} 条`);
      set('iNoImg', `${fmt(health.noImage)} 条`);
      set('iNoSrc', `${fmt(health.noSource)} 条`);
      set('btnDup', `合并 ${fmt(health.dupGroups)} 组`);
      set('btnShort', `标记 ${fmt(health.short)} 条为仅目录`);
      set('btnNoSrc', `标记 ${fmt(health.noSource)} 条失效`);
      set('hTrash', `回收站现有 ${fmt(health.trash)} 条，30 天后自动清理。`);
      set('hScan', fmt(health.total));
      set('hWhen', new Date().toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }));
      set('hMs', `${ms} 毫秒`);
      const kinds = [health.dupGroups, health.short, health.noImage, health.noSource].filter((n) => n > 0).length;
      set('hKinds', kinds);
      set('navIssues', kinds);
      $$('[data-apply]').forEach((b) => { b.disabled = false; });
    }

    $$('[data-apply]').forEach((b) => {
      b.addEventListener('click', async () => {
        const action = b.dataset.apply;
        if (action === 'merge-dups' && health) {
          if (!health.dupGroups) return notify('没有重复条目');
          if (!confirm(`把 ${health.dupGroups} 组里的重复条目移入回收站，每组保留最早的一条。继续？`)) return;
        }
        b.disabled = true;
        try {
          const r = await post('/api/health/apply', { action });
          await load();
          notify(action === 'merge-dups' ? `已合并，移入回收站 ${r.affected} 条` : `已处理 ${r.affected} 条`);
        } catch (e) {
          notify('操作失败：' + (e.message || '本地服务没响应'));
          b.disabled = false;
        }
      });
    });

    const re = document.getElementById('recheck');
    if (re) re.addEventListener('click', async () => {
      re.disabled = true;
      try { await load(); notify('已重新检查'); } catch { notify('检查失败'); }
      re.disabled = false;
    });

    try {
      await load();
      const st = await api('/api/stats');
      set('navInbox', st.today ?? 0);
    } catch {
      notify('体检数据加载失败');
    }
  }

  async function initSettings() {
    const $ = (id) => document.getElementById(id);
    const sw = $('swEnabled');
    let cur = null;
    let timer = null;

    function paint() {
      if (!cur) return;
      if (sw) sw.classList.toggle('on', !!cur.enabled);
      $('fInterval').value = cur.intervalMinutes;
      $('fAccounts').value = cur.accounts;
      $('fPer').value = cur.per;
      const tag = $('stTag');
      tag.textContent = cur.enabled ? '已启用' : '未启用';
      tag.className = 'tag ' + (cur.enabled ? 'ok' : '');
      $('lastAt').textContent = cur.lastRunAt
        ? new Date(cur.lastRunAt).toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
        : '—';
      $('lastMsg').textContent = cur.lastMessage || '还没有跑过';
      const st = $('stStatus');
      st.className = 'status' + (cur.running ? ' run' : (cur.enabled ? ' on' : ''));
      $('stText').textContent = cur.running
        ? '正在采集…（完成后会自动刷新）'
        : (cur.enabled ? `已开启 · 每 ${cur.intervalMinutes} 分钟跑一次` : '未启用 · 可在账号页手动采集');
      if (cur.running && !timer) {
        timer = setInterval(load, 3000);
      }
      if (!cur.running && timer) { clearInterval(timer); timer = null; }
    }

    async function load() {
      try {
        const r = await api('/api/settings');
        cur = r.collect;
        paint();
      } catch (e) {
        notify('设置读取失败：' + (e.message || '本地服务没响应'));
      }
    }

    async function save(patchBody) {
      try {
        const r = await patch('/api/settings', { collect: Object.assign({}, cur, patchBody) });
        cur = r.collect;
        paint();
        return true;
      } catch (e) {
        notify('保存失败：' + (e.message || '本地服务没响应'));
        return false;
      }
    }

    if (sw) sw.addEventListener('click', async () => {
      const next = !(cur && cur.enabled);
      sw.classList.toggle('on', next);
      const ok = await save({ enabled: next });
      if (ok) notify(next ? '已开启自动采集' : '已关闭自动采集');
      else paint();
    });

    const saveBtn = $('saveBtn');
    if (saveBtn) saveBtn.addEventListener('click', async () => {
      saveBtn.disabled = true;
      const ok = await save({
        intervalMinutes: Number($('fInterval').value),
        accounts: Number($('fAccounts').value),
        per: Number($('fPer').value),
      });
      saveBtn.disabled = false;
      if (ok) notify(cur.enabled ? `已保存 · 每 ${cur.intervalMinutes} 分钟跑一次` : '已保存（自动采集未启用）');
    });

    const runNow = $('runNow');
    if (runNow) runNow.addEventListener('click', async () => {
      runNow.disabled = true;
      try {
        await post('/api/settings/collect/run', {});
        notify('已开始采集，跑完会写进「最近同步」');
        setTimeout(load, 1200);
      } catch (e) {
        notify('启动采集失败：' + (e.message || '可能正在采集中'));
      }
      runNow.disabled = false;
    });

    await load();
  }

  async function initTrials() {
    const list = $('#list');
    const detail = $('#detail');
    if (!list || !detail) return;
    let trials = [];
    let cur = null;
    let tFilter = 'all';

    const META = { queued: ['排队中', 'blue'], running: ['进行中', 'blue'], done: ['已完成', 'ok'], fail: ['失败', 'bad'] };

    const drawList = () => {
      list.innerHTML = '';
      if (!trials.length) {
        list.innerHTML = '<div class="empty">还没有试验。去「提示词库」选一条，点「去试验」。</div>';
        return;
      }
      const view = tFilter === 'all' ? trials : trials.filter((t) => t.status === tFilter);
      if (!view.length) {
        list.innerHTML = '<div class="empty">这个状态下没有试验。点右上角「筛选」切回全部。</div>';
        return;
      }
      view.forEach((t, i) => {
        const [label, cls] = META[t.status] || ['未知', ''];
        const el = document.createElement('div');
        el.className = 'trial ' + (t.status === 'done' ? 'done ' : t.status === 'fail' ? 'fail ' : '') + (cur && t.id === cur.id ? 'sel' : '');
        el.innerHTML = `<div class="thumb ${'abcd'[i % 4]}">${esc(t.id.slice(-2))}</div>
          <div><h3>${esc(t.name)}</h3><p><span>${esc(t.source)}</span><span>·</span><span>${esc(t.model)}</span><span>·</span><span>${esc(t.size)}</span></p>
          <div class="prog"><i style="width:${t.pct || 0}%"></i></div></div>
          <div style="text-align:right"><span class="tag ${cls}">${label}</span><div class="tsub" style="margin-top:5px">${esc(t.time)}</div></div>`;
        el.onclick = () => { cur = t; drawList(); drawDetail(); };
        list.appendChild(el);
      });
    };

    let polling = null;
    const pollTrial = (id) => {
      if (polling) return;
      polling = setInterval(async () => {
        let d;
        try { d = await api('/api/trials'); } catch { return; }
        const t = (d.trials || []).find((x) => x.id === id);
        if (!t) { clearInterval(polling); polling = null; return; }
        const i = trials.findIndex((x) => x.id === id);
        if (i >= 0) trials[i] = t; else trials.unshift(t);
        if (cur && cur.id === id) cur = t;
        drawList(); drawDetail();
        if (t.status === 'done' || t.status === 'fail') { clearInterval(polling); polling = null; }
      }, 2500);
    };

    const drawDetail = () => {
      if (!cur) {
        detail.innerHTML = '<div class="empty">选一条试验看详情。</div>';
        return;
      }
      const [label, cls] = META[cur.status] || ['未知', ''];
      const fail = cur.status === 'fail';
      detail.innerHTML = `
        <div class="row" style="justify-content:space-between">
          <span class="eyebrow">${esc(cur.id)} · 试验详情</span><span class="tag ${cls}">${label}</span>
        </div>
        <h2 style="font-size:18px;line-height:1.4;margin:10px 0 4px">${esc(cur.name)}</h2>
        <div class="tsub">来源：${esc(cur.source)}</div>
        ${(cur.results && cur.results.length)
          ? `<div class="shots">${cur.results.map((r) => `
              <div class="shotcell">
                <a class="shot" href="${esc(r.url)}" target="_blank" rel="noopener"><img src="${esc(r.url)}" alt="生成结果"></a>
                <div class="shotops">
                  <button class="chip ${r.kept ? 'on' : ''}" data-keep="${r.index}">${r.kept ? '已保留' : '保留'}</button>
                  <button class="chip" data-drop="${r.index}">删除</button>
                </div>
              </div>`).join('')}</div>`
          : `<div class="preview ${fail ? 'fail' : ''}"><span>${fail ? '没生成成功：见日志' : cur.status === 'running' ? '生成中…' : '还没生成 · 点下面「生成」'}</span></div>`}
        <div class="rowmeta">
          <div class="meta"><small>模型</small><b>${esc(cur.model)}</b></div>
          <div class="meta"><small>画幅</small><b>${esc(cur.size)}</b></div>
          <div class="meta"><small>耗时</small><b>${esc(cur.time)}</b></div>
          <div class="meta"><small>费用</small><b>${esc(cur.cost)}</b></div>
        </div>
        <div class="section"><h3>改动记录</h3>
          <div class="diff"><div class="diffhd">只改一处 · 原文其余部分保持不变</div>
          <div class="diffrow"><div><b>原始提示词</b>${esc(short(cur.original, 180))}</div><div><b>本次改动</b>${esc(cur.changed)}</div></div></div>
        </div>
        <div class="section"><h3>执行日志</h3>
          <ul class="log">${(cur.logs || []).map((l) => `<li><time>${esc(l[0])}</time><span>${esc(l[1])}</span></li>`).join('')}</ul>
        </div>
        <div class="actions">
          <button class="btn primary" id="retry">${(cur.results || []).length ? '再生成一组' : '生成'}</button>
          <select id="genCount" style="min-width:86px">${[1,2,3,4].map((n) => `<option value="${n}" ${(cur.count || 1) === n ? 'selected' : ''}>${n} 张</option>`).join('')}</select>
          <button class="btn" id="copyCfg">复制配置</button>
        </div>
        <div class="costline"><span>关联提示词：${esc(cur.name)}</span><a href="library.html" style="display:inline-block;padding:6px 0">在库中查看 →</a></div>`;
      const retry = $('#retry');
      if (retry) retry.onclick = async () => {
        if (!cur) return;
        retry.disabled = true;
        const cnt = Number(($('#genCount') || {}).value) || 1;
        try {
          const r = await fetch('/api/trials/' + cur.id + '/generate', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ count: cnt }) });
          if (!r.ok) {
            const j = await r.json().catch(() => ({}));
            throw new Error(j.error || ('HTTP ' + r.status));
          }
          cur.status = 'running';
          cur.pct = 10;
          cur.time = '生成中';
          drawList(); drawDetail();
          notify('已提交生成，等结果…');
          pollTrial(cur.id);
        } catch (e) {
          notify('提交失败：' + (e.message || e));
          retry.disabled = false;
        }
      };
      $$('[data-keep]').forEach((b) => {
        b.onclick = async () => {
          const idx = Number(b.dataset.keep);
          const r = (cur.results || []).find((x) => x.index === idx);
          const next = !(r && r.kept);
          try {
            const res = await fetch('/api/trials/' + cur.id + '/keep', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ index: idx, kept: next }) });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            r.kept = next;
            drawDetail();
            notify(next ? '已存进这条提示词的已验证版本' : '已取消保留');
          } catch (e) { notify('保存失败：' + (e.message || e)); }
        };
      });
      $$('[data-drop]').forEach((b) => {
        b.onclick = async () => {
          if (!confirm('删掉这张？文件也会删。')) return;
          const idx = Number(b.dataset.drop);
          try {
            const res = await fetch('/api/trials/' + cur.id + '/results/' + idx, { method: 'DELETE' });
            if (!res.ok) throw new Error('HTTP ' + res.status);
            cur.results = (await res.json()).results;
            drawDetail();
            notify('已删除这张');
          } catch (e) { notify('删除失败：' + (e.message || e)); }
        };
      });
      const copy = $('#copyCfg');
      if (copy) copy.onclick = () => {
        navigator.clipboard && navigator.clipboard.writeText(`${cur.name}\n模型：${cur.model}\n画幅：${cur.size}\n改动：${cur.changed}`).catch(() => {});
        copy.textContent = '已复制';
        setTimeout(() => (copy.textContent = '复制配置'), 1400);
      };
    };

    try {
      const data = await api('/api/trials');
      trials = data.trials || [];
      cur = trials[0] || null;
      const numbers = $$('.stats .stat b');
      const n = (st) => trials.filter((t) => t.status === st).length;
      const vals = [trials.length, n('running') + n('queued'), n('done'), n('fail')];
      numbers.forEach((el, i) => { if (vals[i] != null) el.textContent = vals[i]; });
      drawList(); drawDetail();
      const running = trials.find((t) => t.status === 'running');
      if (running) pollTrial(running.id);
    } catch {
      list.innerHTML = '<div class="empty">没有连上本地服务（node server.js）。</div>';
      drawDetail();
    }

    const filterBtn = $('#filterBtn');
    if (filterBtn) filterBtn.onclick = () => {
      const steps = [['all', '全部'], ['queued', '排队'], ['running', '进行中'], ['done', '已完成'], ['fail', '失败']];
      const i = steps.findIndex((x) => x[0] === tFilter);
      const next = steps[(i + 1) % steps.length];
      tFilter = next[0];
      filterBtn.innerHTML = `<svg viewBox="0 0 24 24"><path d="M4 6h16M4 12h16M4 18h10"/></svg>筛选：${next[1]}`;
      drawList();
    };
    const newBtn = $('#newTrial');
    if (newBtn) newBtn.onclick = () => (location.href = 'library.html');
  }


  /* ---------- 画布：接 DSH 的 dsh-imgcanvas 主画布（那张能出图的无限画布） ---------- */
  const canvasPickedName = (data) => (data && data.legacy && data.legacy.picked && data.legacy.picked.name) || '';

  const canvasFrameSrc = (baseUrl, canvasKey) => {
    const base = String(baseUrl || '').replace(/\/+$/, '');
    if (!base) return '';
    // ?theme=paper：让画布换成这个工作台的纸面配色（插件侧只认这个参数，DSH 里打开还是原样）
    // &canvas=<id>：让画布自己切到这一张（带 new 就是新建一张）
    return base + '/imgcanvas/app?theme=paper' + (canvasKey ? '&canvas=' + encodeURIComponent(canvasKey) : '');
  };

  /**
   * 把条目推到主画布。没连上、或者一张画布都没有，就提示并把人送去「画布」页——
   * 那边能改地址，比在弹窗里报错有用。
   */
  async function sendToCanvas(itemIds, btn, opts = {}) {
    const ids = (Array.isArray(itemIds) ? itemIds : [itemIds]).filter(Boolean);
    if (!ids.length) return;
    const html = btn ? btn.innerHTML : '';
    if (btn) { btn.disabled = true; btn.textContent = '发送中…'; }
    try {
      const st = await api('/api/imgcanvas');
      if (!st.ok) throw new Error(st.error || '连不上画布服务（DSH 开着吗？）');
      const canvasId = st.legacyCanvasId || (st.legacy && st.legacy.picked && st.legacy.picked.id) || '';
      if (!canvasId) {
        notify('主画布里还没有画布，先去 DSH 里打开一次生图画布');
        setTimeout(() => (location.href = 'canvas.html'), 900);
        return;
      }
      const body = { itemIds: ids, canvasId };
      if (opts.maxImages != null) body.maxImages = opts.maxImages;
      const out = await post('/api/imgcanvas/push', body);
      const where = out.canvasName || '';
      if (!out.added) notify(out.skipped ? `这 ${out.skipped} 条已经在「${where}」上了` : '没有发送成功');
      else {
        notify(
          `已送到「${where || '画布'}」· ${out.added} 条` +
            (out.images ? ` · 配图 ${out.images} 张` : '') +
            (out.skipped ? `（跳过 ${out.skipped} 条已存在）` : '')
        );
        // 画布页那边看到这个时间戳就自己刷新 iframe，不然新卡片要手动刷新才出现
        try { localStorage.setItem('pd:canvasPushAt', String(Date.now())); } catch {}
      }
    } catch (e) {
      notify('发送失败：' + (e.message || e));
    } finally {
      if (btn) { btn.disabled = false; btn.innerHTML = html; }
    }
  }

  async function initCanvas() {
    const frame = $('#frame');
    const conn = $('#conn');
    const connText = $('#connText');
    const connVer = $('#connVer');
    const sel = $('#projSel');
    const off = $('#offline');
    const frameLoad = $('#frameLoad');
    if (!frame || !sel) return;

    // 画布是跨源 iframe，load 事件只在内容真的到了才触发；万一 DSH 关了，
    // 12 秒后别让人对着转圈发呆，给条出路。
    const SPINNER = '<div class="inner"><i class="spin"></i><span>正在打开画布…</span></div>';
    const SLOW = '<div class="inner"><span>画布一直没打开——DSH 可能没开着。可以先点右上角「新窗口 ↗」看看，再回来刷新。</span></div>';
    let loadTimer = 0;
    let lastReload = 0;
    // creating：正在等画布那边把新画布建出来，这时 iframe 用的是 &canvas=new
    let creating = false;
    // 刚在顶栏下拉里选过画布：这段时间别让「页面当前画布」把选择盖回去
    let muteActiveUntil = 0;
    let syncingActive = false;
    const armFrameTimer = () => {
      clearTimeout(loadTimer);
      loadTimer = setTimeout(() => {
        if (frameLoad && !frameLoad.hidden) frameLoad.innerHTML = SLOW;
      }, 12000);
    };
    if (frameLoad)
      frame.onload = () => {
        clearTimeout(loadTimer);
        frameLoad.hidden = true;
      };

    const showLoading = () => {
      if (!frameLoad) return;
      frameLoad.innerHTML = SPINNER;
      frameLoad.hidden = false;
      armFrameTimer();
    };

    const reloadFrame = () => {
      if (frame.hidden) return;
      showLoading();
      try {
        frame.contentWindow.location.reload(); // 跨源也能 reload，不丢地址
      } catch {
        frame.src = frame.dataset.src || frame.src;
      }
      lastReload = Date.now();
    };

    const paint = (d) => {
      const data = d || { ok: false };
      const ok = !!data.ok;

      conn.classList.toggle('off', !ok);
      conn.classList.remove('busy');
      connText.textContent = ok ? '已连接' : '没连上';
      connVer.textContent = ok ? 'v' + (data.version || '?') : '';

      const pickedName = canvasPickedName(data);
      const footVer = $('#footVer');
      if (footVer) footVer.textContent = ok ? 'v' + (data.version || '?') : '离线';
      const footDot = $('#footDot');
      if (footDot) footDot.className = 'dot' + (pickedName ? '' : ' idle');
      const footProj = $('#footProj');
      if (footProj) {
        const nm = pickedName || (ok ? '未选' : '—');
        footProj.textContent = nm;
        footProj.title = nm;
      }

      const all = (data.legacy && data.legacy.canvases) || [];
      const flat = all.filter((c) => !c.staging);
      let picked = data.legacyCanvasId || (flat[0] && flat[0].id) || '';
      /**
       * 画布页面里自己切了画布（那边的下拉/标签）：以页面为准。
       * 页面已经在那张画布上了，所以只把推送目标改过去、ifrmae 不用重载——
       * 重载反而会闪一下、还可能把用户刚拖的视角重置。
       */
      const pageActive = (data.legacy && data.legacy.active) || '';
      if (!creating && Date.now() > muteActiveUntil && pageActive && pageActive !== picked && flat.some((c) => c.id === pageActive)) {
        picked = pageActive;
        if (!syncingActive) {
          syncingActive = true;
          patch('/api/imgcanvas', { legacyCanvasId: pageActive })
            .catch(() => {})
            .finally(() => { syncingActive = false; });
        }
        frame.dataset.src = canvasFrameSrc(data.baseUrl, picked); // 记账：别再为它重载
      }
      sel.innerHTML = flat.length
        ? flat
            .map(
              (c) =>
                `<option value="${esc(c.id)}"${c.id === picked ? ' selected' : ''}>${esc(c.name)}（${c.cards}）</option>`
            )
            .join('')
        : '<option>还没有画布</option>';

      const openTab = $('#openTab');
      const dshLink = $('#dshLink');
      const baseUrl = data.baseUrl || 'http://127.0.0.1:50104';
      if (dshLink) dshLink.href = baseUrl + '/imgcanvas/app';

      if (ok && picked) {
        const key = creating ? 'new' : picked;
        const src = canvasFrameSrc(data.baseUrl, key);
        if (frame.dataset.src !== src) {
          frame.dataset.src = src;
          showLoading();
          frame.src = src;
          lastReload = Date.now();
        }
        frame.hidden = false;
        off.hidden = true;
        if (openTab) { openTab.href = canvasFrameSrc(data.baseUrl, picked); openTab.hidden = false; }
      } else {
        frame.hidden = true;
        if (frameLoad) frameLoad.hidden = true;
        off.hidden = false;
        if (openTab) openTab.hidden = true;
        const input = $('#baseInput');
        if (input && document.activeElement !== input) input.value = baseUrl;
        $('#offErr').textContent = ok
          ? '画布服务是通的，但主画布读不到里面的画布——去 DSH 里打开一次生图画布再刷新。'
          : data.error || (data.legacy && data.legacy.error) || '';
        $('#offTitle').textContent = ok ? '还差一张画布' : '还没连上画布服务';
        $('#offText').hidden = ok;
        $('#offSteps').hidden = ok;
      }
    };

    const load = async () => {
      let d;
      try {
        d = await api('/api/imgcanvas');
      } catch {
        d = { ok: false, baseUrl: '', error: '本地服务没响应：先确认 node server.js 还在跑' };
      }
      paint(d);
      // 别的页面（提示词库 / 收件箱）刚推过来东西：把 iframe 刷一下就能看到
      let pushAt = 0;
      try { pushAt = Number(localStorage.getItem('pd:canvasPushAt') || 0) || 0; } catch {}
      if (pushAt && pushAt > lastReload && !frame.hidden) reloadFrame();
    };

    sel.onchange = async () => {
      const id = sel.value;
      if (!id) return;
      muteActiveUntil = Date.now() + 8000; // 等 iframe 切过去、页面把 activeId 存下来
      try {
        const r = await patch('/api/imgcanvas', { legacyCanvasId: id });
        if (r.ok === false) throw new Error(r.error || '没保存');
        await load();
      } catch (e) {
        notify('切换画布失败：' + (e.message || e));
      }
    };

    const reloadBtn = $('#reloadBtn');
    if (reloadBtn)
      reloadBtn.onclick = async () => {
        if (frame.hidden) return load();
        reloadFrame();
        await load();
      };

    /**
     * 新建画布：不在服务端直接写存档（画布那边整份存档 + 自动保存，会互相覆盖），
     * 而是让画布页面自己点一次「+ 画布」，建完再把目标切过去。
     */
    const newBtn = $('#newCanvas');
    if (newBtn)
      newBtn.onclick = async () => {
        if (creating) return;
        newBtn.disabled = true;
        try {
          const st = await api('/api/imgcanvas');
          if (!st.ok) throw new Error(st.error || '连不上画布服务（DSH 开着吗？）');
          const base = st.baseUrl || '';
          const before = new Set(((st.legacy && st.legacy.canvases) || []).map((c) => c.id));
          creating = true;
          const src = canvasFrameSrc(base, 'new');
          frame.dataset.src = src;
          showLoading();
          frame.src = src;
          lastReload = Date.now();

          const started = Date.now();
          const timer = setInterval(async () => {
            if (Date.now() - started > 16000) {
              clearInterval(timer);
              creating = false;
              newBtn.disabled = false;
              notify('新建画布没成功：画布那边没回新的画布，先点「刷新」看看');
              await load();
              return;
            }
            let now;
            try {
              now = await api('/api/imgcanvas');
            } catch {
              return;
            }
            const list = ((now.legacy && now.legacy.canvases) || []).filter((c) => !c.staging);
            const fresh = list.find((c) => !before.has(c.id));
            if (!fresh) return;
            clearInterval(timer);
            creating = false;
            newBtn.disabled = false;
            try {
              await patch('/api/imgcanvas', { legacyCanvasId: fresh.id });
            } catch {}
            // 地址换成这张画布：以后自动重载不会再新建一张
            const settled = canvasFrameSrc(base, fresh.id);
            frame.dataset.src = settled;
            showLoading();
            frame.src = settled;
            lastReload = Date.now();
            notify(`新建了「${fresh.name}」，之后的推送都进这一张`);
            await load();
          }, 1200);
        } catch (e) {
          creating = false;
          newBtn.disabled = false;
          notify('新建画布失败：' + (e.message || e));
        }
      };

    const retry = $('#retryBtn');
    if (retry)
      retry.onclick = async () => {
        const input = $('#baseInput');
        const baseUrl = (input && input.value.trim()) || '';
        try {
          await patch('/api/imgcanvas', { baseUrl });
          await load();
        } catch (e) {
          notify('保存地址失败：' + (e.message || e));
        }
      };

    await load();
    // 画布那边（iframe）自己会轮询；这里只同步数量与列表，别动 iframe
    setInterval(load, 12000);
  }

  async function initChrome() {
    const badge = $('.nav a .count');
    const srcStatus = $$('.sidefoot .source');
    try {
      const st = await api('/api/stats');
      if (badge) badge.textContent = st.today ?? 0;
      if (srcStatus[0]) srcStatus[0].querySelector('span').textContent = `${st.accounts} 账号`;
      if (srcStatus[1]) srcStatus[1].querySelector('span').textContent = `${st.bySource.Promptsref || 0} 条`;
    } catch {}
  }

  const screen = document.body.dataset.screen;
  const map = { inbox: initInbox, accounts: initAccounts, sources: initSources, library: initLibrary, canvas: initCanvas, trials: initTrials, health: initHealth, overview: initOverview, settings: initSettings };
  const boot = () => { initChrome(); (map[screen] || (() => {}))(); };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
