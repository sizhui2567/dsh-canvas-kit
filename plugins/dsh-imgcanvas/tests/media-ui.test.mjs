import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const script = fs.readFileSync(new URL('../app/media-tools.js', import.meta.url), 'utf8')
const html = fs.readFileSync(new URL('../app/legacy.html', import.meta.url), 'utf8')
const local = 'http://127.0.0.1:1'
const sheetUrl = '/imgcanvas/api/assets/file?path=up_fixture_gif-sheet.png'
const toJSON = value => JSON.parse(JSON.stringify(value))

function harness(extra = {}) {
  const window = { location: { href: local + '/imgcanvas/app', origin: local } }
  const ctx = vm.createContext({ window, URL, AbortController, ...extra })
  new vm.Script(script, { filename: 'media-tools.js' }).runInContext(ctx)
  return { api: window.imgcanvasMedia, ctx }
}

test('media controls are linked by the shipped legacy page and every inline script parses', () => {
  assert.match(html, /<script src="\/imgcanvas\/app\/media-tools\.js"><\/script>/)
  assert.match(html, /href="\/imgcanvas\/app\/media-tools\.css"/)
  assert.match(html, /id="mediaFormat"/)
  assert.match(html, /id="gifEditor"/)
  for (const [i, match] of [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].entries()) {
    if (!/\bsrc=|\btype=/i.test(match[1])) new vm.Script(match[2], { filename: 'legacy-inline-' + i })
  }
})

test('formats, provider parameters and result extensions are strict', () => {
  const { api } = harness()
  const gif = api.mediaOptions('gif', '16', '20')
  assert.deepEqual(toJSON(gif), { output_format: 'gif', frame_count: 16, frame_duration_ms: 20 })
  assert.equal(api.mediaOptions('static', '', ''), null)
  assert.throws(() => api.mediaOptions('gif', '17', '180'), /帧数/)
  assert.throws(() => api.mediaOptions('gif', '2', '2001'), /时长/)
  assert.throws(() => api.mediaOptions('gif', '', '180'), /帧数/)
  assert.throws(() => api.mediaPayload('p', api.mediaOptions('svg'), { refs: [sheetUrl] }), /仅支持文生图/)
  assert.deepEqual(toJSON(api.mediaPayload('p', gif, { model: 'not-gpt', modelType: 'jimeng', ratio: '3:4', refs: [sheetUrl] })), {
    prompt: 'p', channel: 'yunfei', ratio: '3:4', count: 1, refs: [sheetUrl], ...gif,
  })
  assert.equal(api.mediaPayload('p', api.mediaOptions('svg'), { model: 'gpt-image-2', modelType: 'gpt', refs: [] }).model, 'gpt-image-2')
  assert.equal(api.imageExtension('/imgcanvas/api/assets/file?path=a%2Fb.GIF'), 'gif')
  assert.equal(api.imageExtension('/imgcanvas/api/legacy/card-asset/existing.svg?cache=1'), 'svg')
  assert.equal(api.imageExtension('data:image/svg+xml,%3Csvg'), 'svg')
  assert.equal(api.imageExtension('/render', 'image/jpeg'), 'jpg')
  assert.equal(api.verifyOutput({ url: '/x.gif', mediaType: 'image/gif' }, 'gif'), '/x.gif')
  assert.throws(() => api.verifyOutput({ url: '/unexpected.png' }, 'gif'), /原生 GIF/)
  assert.throws(() => api.verifyOutput({ url: '/x.svg', mediaType: 'image/png' }, 'svg'), /原生 SVG/)
})

test('long GIF selection retains every annotated frame with source-relative coordinates', () => {
  const { api } = harness()
  const frames = [...api.selectFrames(90, [3, 12, 72, 89])]
  assert.equal(frames.length, 16)
  assert.deepEqual(frames, [...new Set(frames)].sort((a, b) => a - b))
  for (const i of [3, 12, 72, 89]) assert.ok(frames.includes(i))
  assert.throws(() => api.selectFrames(1, []), /至少 2 帧/)
  assert.throws(() => api.selectFrames(90, Array.from({ length: 17 }, (_, i) => i)), /最多/)
  assert.equal(api.frameAspect(1280, 720), '16:9')
  assert.match(api.frameAspect(721, 1280), /^\d{1,2}:\d{1,2}$/)
  const point = toJSON(api.normalPoint({ left: 10, top: 20, width: 100, height: 50 }, 35, 60))
  assert.deepEqual(point, { x: .25, y: .8 })
  const prompt = api.editPrompt([{ id: 4, frame: 72, ...point, text: '位置说明' }], frames, 90)
  assert.match(prompt, /标注 #4｜第 73 帧｜x=0\.2500，y=0\.8000｜位置说明/)
  assert.match(prompt, /只供定位，不得出现在结果里/)
})

test('GIF raster references stay same-origin; an unrelated upload item cannot silently replace a reference', async () => {
  const { api } = harness({ fetch: async (url, req) => {
    assert.equal(url, '/imgcanvas/api/assets')
    const body = JSON.parse(req.body)
    assert.equal(body.op, 'upload')
    assert.match(body.name, /^gif-ref-.+\.png$/)
    return { ok: true, json: async () => ({ ok: true, items: [{ name: 'unrelated.png', url: sheetUrl }] }) }
  } })
  assert.deepEqual([...await api.resolveGifRefs([{ dataUrl: local + '/imgcanvas/api/assets/file?path=existing.webp' }])],
    ['/imgcanvas/api/assets/file?path=existing.webp'])
  await assert.rejects(api.resolveGifRefs([{ dataUrl: 'data:image/png;base64,AA==' }]), /未找到本次/)
  await assert.rejects(api.resolveGifRefs([{ url: 'https://invalid.test/remote.jpg' }]), /本站素材/)
  await assert.rejects(api.resolveGifRefs([{ dataUrl: '/movie.gif' }]), /逐帧标注/)
})

class Element {
  constructor() { this.listeners = new Map(); this.children = []; this.style = {}; this.classList = { toggle() {} }; this.value = '' }
  addEventListener(type, fn) { this.listeners.set(type, fn) }
  async emit(type, data = {}) { await this.listeners.get(type)?.({ target: this, ...data }) }
  querySelectorAll() { return [] }
  replaceChildren(...children) { this.children = children }
  append(...children) { this.children.push(...children) }
  setAttribute() {}
  get valueAsNumber() { return Number(this.value) }
  showModal() { this.open = true }
  close() { this.open = false; void this.emit('close') }
}

test('GIF editor decodes selected frames, uploads one marked PNG and submits all notes', async () => {
  const canvasCalls = [], framesDecoded = [], requests = [], closed = []
  const pen = {
    drawImage: (image, ...coords) => canvasCalls.push(['frame', image.frame, ...coords]),
    fillRect() {}, beginPath() {}, arc: (...args) => canvasCalls.push(['arc', ...args]), stroke() {}, fill() {},
    fillText: (text, ...coords) => canvasCalls.push(['text', text, ...coords]),
  }
  const fields = Object.fromEntries('pick info canvas pins marker coord note add notes status submit close count duration prev next'.split(' ').map(k => [k, new Element()]))
  fields.canvas.parentElement = new Element()
  fields.canvas.getContext = () => pen
  fields.canvas.getBoundingClientRect = () => ({ left: 10, top: 20, width: 100, height: 100 })
  const dialog = new Element()
  dialog.querySelector = selector => fields[selector.split('"')[1]]
  let submitted
  const { api } = harness({
    document: {
      getElementById: () => dialog,
      createElement: name => name === 'canvas'
        ? { getContext: () => pen, toDataURL: mime => 'data:' + mime + ';base64,UE5H' }
        : new Element(),
    },
    ImageDecoder: class {
      static async isTypeSupported(type) { return type === 'image/gif' }
      constructor() { this.tracks = { ready: Promise.resolve(), selectedTrack: { frameCount: 3 } } }
      async decode({ frameIndex }) {
        framesDecoded.push(frameIndex)
        return { image: { frame: frameIndex, displayWidth: 100, displayHeight: 100, duration: 120_000, close: () => closed.push(frameIndex) } }
      }
      close() { closed.push('decoder') }
    },
    fetch: async (url, req) => {
      requests.push(url)
      if (url === '/movie.gif') return { ok: true, arrayBuffer: async () => new ArrayBuffer(1) }
      assert.equal(url, '/imgcanvas/api/assets')
      const body = JSON.parse(req.body)
      assert.match(body.name, /^gif-sheet-.+\.png$/)
      assert.equal(body.data, 'data:image/png;base64,UE5H')
      return { ok: true, json: async () => ({ ok: true, items: [{ name: 'up_fixture_' + body.name, url: '/imgcanvas/api/assets/file?path=' + body.name }] }) }
    },
  })
  await api.openGifEditor('/movie.gif', result => { submitted = toJSON(result) })
  assert.equal(fields.count.value, 3)
  assert.equal(fields.duration.value, 120)
  await fields.canvas.emit('click', { clientX: 35, clientY: 70 })
  fields.note.value = '第一处'; await fields.note.emit('input'); await fields.add.emit('click')
  fields.pick.value = '3'; await fields.pick.emit('change'); await Promise.resolve()
  await fields.canvas.emit('click', { clientX: 90, clientY: 45 })
  fields.note.value = '第二处'; await fields.note.emit('input'); await fields.add.emit('click')
  assert.equal(fields.notes.children.length, 2)
  await fields.submit.emit('click')
  assert.equal(dialog.open, false)
  assert.deepEqual(requests, ['/movie.gif', '/imgcanvas/api/assets'])
  assert.deepEqual(framesDecoded, [0, 2, 0, 1, 2])
  assert.deepEqual(closed, [0, 2, 0, 1, 2, 'decoder'])
  assert.deepEqual(canvasCalls.filter(v => v[0] === 'text').map(v => v[1]), ['FRAME 1', '1', 'FRAME 2', 'FRAME 3', '2'])
  assert.match(submitted.ref, /\/imgcanvas\/api\/assets\/file\?path=gif-sheet-.+\.png$/)
  assert.equal(submitted.ratio, '1:1')
  assert.deepEqual(submitted.options, { output_format: 'gif', frame_count: 3, frame_duration_ms: 120 })
  assert.match(submitted.prompt, /第 1 帧｜x=0\.2500，y=0\.5000｜第一处/)
  assert.match(submitted.prompt, /第 3 帧｜x=0\.8000，y=0\.2500｜第二处/)
})
