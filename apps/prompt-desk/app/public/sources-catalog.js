/* 用户点开才读取公开数据，保存仍走提示词库的手动入库接口。 */
(() => {
  const builtInSources = [
    { name: 'AIART.PICS', url: 'https://aiart.pics/', desc: '多模型画廊，覆盖 Gemini、ChatGPT、Midjourney 和 Stable Diffusion。' },
    { name: 'MeiGen', url: 'https://www.meigen.ai/', desc: '生图与视频案例，含 GPT Image、Nano Banana 和 Seedance。', note: '浏览器可能需要完成站点验证' },
    { name: 'YouMind', url: 'https://youmind.com/zh-TW/prompts', desc: '图像、影片和网页提示词。' },
    { name: 'GPT Image 提示词大全', url: 'https://davidwuw0811-boop.github.io/awesome-gpt-image2-prompts/', desc: '按主题整理的中英双语 GPT Image 案例。', feed: 'prompts.json', format: 'david' },
    { name: 'Banana Pro AI', url: 'https://bananaproai.com/zh/prompts/', desc: '人像、产品、Logo 和社媒图片。', note: '上次检查时连接超时' },
    { name: 'cuty.ai', url: 'https://www.cuty.ai/prompts/gpt-image-2', desc: 'GPT Image 2 参考图和提示词。' },
    { name: 'Leader Prompt Gallery', url: 'https://www.leaderai.top/', desc: 'Midjourney 和 GPT Image 案例，含人像、海报和电商。' },
    { name: 'GPT-Image2 提示画廊', url: 'https://gpt-image2.canghe.ai/', desc: '苍何整理的 GPT Image 案例，含参考图与原帖。', feed: 'cases.json', format: 'canghe' },
    { name: 'Cyberbara', url: 'https://cyberbara.com/zh/gpt-image-2', desc: 'GPT Image 2 多图案例与生成示例。' },
    { name: '2slides', url: 'https://2slides.com/zh-CN/prompts', desc: '演示文稿、海报、界面和信息图提示词。' },
    { name: 'OpenNana 提示词图库', url: 'https://opennana.com/awesome-prompt-gallery', desc: 'GPT Image 和 Nano Banana 中英文案例。' },
    { name: 'prompts.chat', url: 'https://prompts.chat/', desc: '面向 ChatGPT、Claude、Gemini 等模型的通用提示词库。' },
    { name: '丹青画廊', url: 'https://aiartg.github.io/', desc: '个人画廊，含人像、国风等案例及原帖。', feed: 'img/prompts.json', format: 'danqing' },
    { name: 'Alex · Selin', url: 'https://www.alexselin.com/?v=2', desc: '写实人像作品集，部分案例附提示词。' },
    { name: '怪侠一只驴 AI 作品集', url: 'https://muse.ai/s/guai-xia-yi-zhi-lu-aizuo-pin-ji-mc6xbszxalxqxj6/ovZv75RE8SkXs-RXaYTmG1aLICVvJ5HZaktlWhr_ltE', desc: '国风、角色和复古光影作品集。' }
  ];

  const $ = (id) => document.getElementById(id);
  const cards = $('catalogCards');
  if (!cards) return;
  const dialog = $('catalogDialog');
  const manual = $('catalogManual');
  const preview = $('catalogPreview');
  const status = $('catalogStatus');
  const options = $('catalogOptions');
  const importButton = $('catalogImport');
  const sourceDialog = $('catalogSourceDialog');
  const sourceForm = $('catalogSourceForm');
  const sourceStatus = $('catalogSourceStatus');
  const sourceStorageKey = 'pd:customSources';
  const pageSize = 10;
  const cache = new Map();
  const imported = new Set();
  const selected = new Map();
  let current;
  let loading;
  let saving = false;
  let entries = [];
  let page = 0;

  function node(tag, text, className) {
    const el = document.createElement(tag);
    if (text) el.textContent = text;
    if (className) el.className = className;
    return el;
  }

  function urlOf(value, base) {
    if (typeof value !== 'string' || !value.trim()) return '';
    try {
      const url = new URL(value, base);
      return ['https:', 'http:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
    } catch { return ''; }
  }

  function readCustomSources() {
    try {
      const saved = JSON.parse(localStorage.getItem(sourceStorageKey) || '[]');
      if (!Array.isArray(saved)) return [];
      return saved.flatMap((entry) => {
        const name = typeof entry?.name === 'string' ? entry.name.trim().slice(0, 80) : '';
        const url = urlOf(entry?.url);
        if (!name || !url || url.length > 2048) return [];
        const desc = typeof entry.desc === 'string' ? entry.desc.trim().slice(0, 240) : '';
        return [{ name, url, desc }];
      });
    } catch { return []; }
  }

  function link(text, url, className) {
    const el = node('a', text, className);
    el.href = url;
    el.target = '_blank';
    el.rel = 'noreferrer';
    return el;
  }

  function button(text, className, onClick) {
    const el = node('button', text, className);
    el.type = 'button';
    el.onclick = onClick;
    return el;
  }

  function renderCards() {
    const query = $('catalogSearch').value.trim().toLowerCase();
    const customSources = readCustomSources().map((source) => ({ ...source, custom: true }));
    const sources = [...customSources, ...builtInSources];
    const matches = sources.filter((source) => `${source.name} ${source.desc} ${source.url}`.toLowerCase().includes(query));
    $('catalogCount').textContent = query ? `${matches.length} / ${sources.length} 个来源` : `${sources.length} 个来源`;
    cards.replaceChildren(...matches.map((source) => {
      const card = node('article', '', 'card');
      const head = node('div', '', 'cardhd');
      const label = source.custom ? '自定义' : source.feed ? '公开案例' : '手动入库';
      head.append(node('h3', source.name), node('span', label, source.feed ? 'tag ok' : 'tag'));
      const body = node('div', '', 'cardbd');
      if (source.desc) body.append(node('p', source.desc, 'desc'));
      if (source.custom) body.append(node('p', new URL(source.url).hostname, 'desc'));
      if (source.note) body.append(node('p', source.note, 'policy'));
      const foot = node('div', '', 'cardfoot');
      foot.append(link('打开原站 ↗', source.url, 'btn sm'));
      if (source.feed) foot.append(button('预览案例', 'btn primary sm', () => open(source, true)));
      foot.append(button('粘贴入库', 'btn sm', () => open(source, false)));
      card.append(head, body, foot);
      return card;
    }));
    if (!matches.length) cards.append(node('p', '没有匹配的网站。', 'hint'));
  }

  function normalize(source, data) {
    let rows;
    if (source.format === 'danqing' && data && !Array.isArray(data)) {
      rows = Object.entries(data).filter(([id]) => /^\d+$/.test(id)).map(([id, prompt]) => ({
        id, prompt, title: `丹青画廊 · ${id}`, author: '@sandmrk', sourceUrl: `https://x.com/sandmrk/status/${id}`
      })).sort((a, b) => b.id.length - a.id.length || b.id.localeCompare(a.id));
    } else if (source.format === 'canghe') {
      rows = data?.cases;
    } else {
      rows = data;
    }
    if (!Array.isArray(rows)) throw new Error('无法识别公开案例格式');
    return rows.filter((row) => row && typeof row.prompt === 'string' && row.prompt.trim()).map((row, index) => ({
      id: `${source.name}/${row.id ?? index}`,
      title: String(row.title_cn || row.title || row.title_en || `案例 ${index + 1}`).slice(0, 160),
      prompt: row.prompt,
      author: String(row.author || row.sourceLabel || source.name),
      sourceName: source.name,
      sourceUrl: urlOf(row.sourceUrl) || source.url,
      image: urlOf(row.image, source.url),
      tags: [row.category_cn || row.category].filter((value) => typeof value === 'string' && value)
    }));
  }

  function refreshImportButton() {
    importButton.disabled = saving || !selected.size;
    importButton.textContent = selected.size ? `导入勾选（${selected.size}）` : '导入勾选';
  }

  function renderCases() {
    const query = $('catalogPromptSearch').value.trim().toLowerCase();
    const matches = query ? entries.filter((entry) => `${entry.title}\n${entry.prompt}`.toLowerCase().includes(query)) : entries;
    const pages = Math.ceil(matches.length / pageSize);
    page = Math.max(0, Math.min(page, pages - 1));
    options.replaceChildren(...matches.slice(page * pageSize, (page + 1) * pageSize).map((entry) => {
      const card = node('article', '', 'catalog-entry');
      const check = node('input');
      check.type = 'checkbox';
      check.setAttribute('aria-label', `导入 ${entry.title}`);
      check.checked = selected.has(entry.id);
      check.disabled = saving || imported.has(entry.id);
      check.onchange = () => {
        if (check.checked) selected.set(entry.id, entry);
        else selected.delete(entry.id);
        refreshImportButton();
      };
      const detail = node('details');
      detail.append(node('summary', entry.title + (imported.has(entry.id) ? '（已导入）' : '')));
      if (entry.image) {
        const img = node('img');
        img.src = entry.image;
        img.alt = '';
        img.loading = 'lazy';
        img.referrerPolicy = 'no-referrer';
        img.onerror = () => img.remove();
        detail.append(img);
      }
      detail.append(node('pre', entry.prompt), link('查看来源 ↗', entry.sourceUrl));
      card.append(check, detail);
      return card;
    }));
    $('catalogPage').textContent = pages ? `${page + 1} / ${pages} 页 · ${matches.length} 条` : '没有匹配案例';
    $('catalogPrev').disabled = saving || page === 0;
    $('catalogNext').disabled = saving || page + 1 >= pages;
    refreshImportButton();
  }

  async function open(source, useFeed) {
    current = source;
    $('catalogDialogTitle').textContent = source.name;
    manual.reset();
    manual.hidden = useFeed;
    preview.hidden = true;
    loading?.abort();
    selected.clear();
    dialog.showModal();
    if (!useFeed) {
      status.textContent = '粘贴从原站复制的提示词。';
      $('catalogItemTitle').focus();
      return;
    }
    status.textContent = '正在读取公开案例…';
    const request = new AbortController();
    loading = request;
    const timer = setTimeout(() => request.abort(), 10000);
    try {
      if (!cache.has(source.name)) {
        const response = await fetch(new URL(source.feed, source.url), { signal: request.signal, credentials: 'omit' });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const items = normalize(source, await response.json());
        if (!items.length) throw new Error('没有可导入的公开原文');
        cache.set(source.name, items);
      }
      if (!dialog.open || loading !== request) return;
      entries = cache.get(source.name);
      page = 0;
      $('catalogPromptSearch').value = '';
      status.textContent = '展开标题查看原文，勾选后导入提示词和来源。';
      preview.hidden = false;
      renderCases();
    } catch {
      if (!dialog.open || loading !== request) return;
      status.textContent = '暂时无法读取公开案例，可以从原站复制后粘贴入库。';
      manual.hidden = false;
    } finally {
      clearTimeout(timer);
      if (loading === request) loading = undefined;
    }
  }

  async function saveItem(item) {
    const { title, prompt, sourceName, sourceUrl, author, tags } = item;
    const response = await fetch('/api/items', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title, prompt, sourceName, sourceUrl, author, tags })
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
  }

  function setSaving(value) {
    saving = value;
    $('catalogClose').disabled = value;
    manual.querySelector('button[type="submit"]').disabled = value;
    $('catalogPromptSearch').disabled = value;
    refreshImportButton();
  }

  manual.onsubmit = async (event) => {
    event.preventDefault();
    if (saving) return;
    const title = $('catalogItemTitle').value.trim();
    const prompt = $('catalogItemPrompt').value;
    const inputUrl = $('catalogItemUrl').value.trim();
    const sourceUrl = inputUrl ? urlOf(inputUrl) : current.url;
    if (!title || !prompt.trim()) { status.textContent = '请填写标题和提示词原文。'; return; }
    if (!sourceUrl) { status.textContent = '请输入有效的 HTTP 或 HTTPS 案例链接。'; return; }
    setSaving(true);
    try {
      await saveItem({ title, prompt, sourceUrl, sourceName: current.name });
      manual.reset();
      status.textContent = '已保存到提示词库。';
    } catch {
      status.textContent = '保存失败，已保留填写内容。';
    } finally { setSaving(false); }
  };

  importButton.onclick = async () => {
    if (saving || !selected.size) return;
    setSaving(true);
    renderCases();
    status.textContent = '正在导入…';
    let saved = 0;
    for (const [id, entry] of [...selected]) {
      try {
        await saveItem(entry);
        selected.delete(id);
        imported.add(id);
        saved++;
      } catch { /* 保持勾选，可重试失败项。 */ }
    }
    setSaving(false);
    renderCases();
    status.textContent = `已导入 ${saved} 条。${selected.size ? `${selected.size} 条失败，可重试。` : ''}`;
  };

  $('catalogClose').onclick = () => dialog.close();
  dialog.addEventListener('cancel', (event) => { if (saving) event.preventDefault(); });
  dialog.addEventListener('close', () => { if (!dialog.open) loading?.abort(); });
  function sourceFormError(message) {
    sourceStatus.textContent = message;
    sourceStatus.hidden = !message;
  }

  $('catalogAddSource').onclick = () => {
    sourceForm.reset();
    sourceFormError('');
    sourceDialog.showModal();
  };
  $('catalogSourceCancel').onclick = () => sourceDialog.close();
  sourceForm.onsubmit = (event) => {
    event.preventDefault();
    const name = $('catalogSourceName').value.trim();
    const url = urlOf($('catalogSourceUrl').value.trim());
    const desc = $('catalogSourceDesc').value.trim();
    if (!name || name.length > 80) return sourceFormError('请填写网站名称，最多 80 个字符。');
    if (!url || url.length > 2048) return sourceFormError('请输入有效的 HTTP 或 HTTPS 网站地址。');
    if (desc.length > 240) return sourceFormError('备注最多 240 个字符。');
    const customSources = readCustomSources();
    if ([...builtInSources, ...customSources].some((source) => urlOf(source.url) === url)) {
      return sourceFormError('这个网站地址已在列表中。');
    }
    try {
      localStorage.setItem(sourceStorageKey, JSON.stringify([{ name, url, desc }, ...customSources]));
    } catch {
      return sourceFormError('当前浏览器无法保存这个来源，请检查浏览器的站点存储设置。');
    }
    $('catalogSearch').value = '';
    renderCards();
    sourceDialog.close();
  };
  window.addEventListener('storage', (event) => {
    if (event.key === sourceStorageKey || event.key === null) renderCards();
  });
  $('catalogSearch').oninput = renderCards;
  $('catalogPromptSearch').oninput = () => { page = 0; renderCases(); };
  $('catalogPrev').onclick = () => { page--; renderCases(); };
  $('catalogNext').onclick = () => { page++; renderCases(); };
  renderCards();
})();
