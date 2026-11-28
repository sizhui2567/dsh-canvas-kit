// P44 behavior tests: execute the generated production functions with deterministic IO.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const html = fs.readFileSync(new URL('../app/legacy.html', import.meta.url), 'utf8')
function source(name) {
  const match = new RegExp('^(?:async )?function ' + name + '\\(', 'm').exec(html)
  assert.ok(match, 'production function exists: ' + name)
  const start = match.index
  const lineEnd = html.indexOf('\n', start)
  if (html.slice(start, lineEnd).endsWith('}')) return html.slice(start, lineEnd)
  const end = html.indexOf('\n}', start)
  assert.ok(end > start)
  return html.slice(start, end + 2)
}
const names = ['chatClone', 'chatLiveCard', 'chatJournalKey', 'recoverCardChat', 'saveCardChat', 'completedChatContext', 'sendChat', 'retryChatTurn', 'runChatTurn', 'chatImageData', 'buildChatMessages', 'revisePrompt', 'chatCanvasCards', 'chatAssetImage', 'addChatImages', 'updateChatActions', 'stripFence', 'isPromptRefusal', 'restoredPolishDraft', 'usePolishDraft', 'generate', 'runTask', 'getBatchPrompt', 'callGemini']
function harness() {
  const storage = new Map(), elements = new Map(), messages = []
  const card = { id: 1, imageId: 'img-one', dataUrl: '/one.png', prompt: 'original' }
  const c = vm.createContext({
    console: { warn() {}, error() {} }, AbortController, setTimeout, clearTimeout,
    CHAT_JOURNAL_PREFIX: 'ic_chat_v2:', activeChatRequest: null, chatEpoch: 1, chatBusy: false,
    chatLocalSaved: false, chatImageImports: 0, currentCard: card, chatHistory: [], chatImgs: [], MAX_CHAT_IMGS: 4,
    state: { llmModel: 'vision-test', refs: [{ dataUrl: '/locked.png' }], canvases: [{ id: 'canvas-one', name: '画布一', cards: [card] }] },
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) },
    $: id => { if (!elements.has(id)) elements.set(id, { value: '', style: {}, hidden: false }); return elements.get(id) },
    toast: (...args) => messages.push(args), persist() {}, updateChatBar() {}, renderSavedChat() {}, renderChatThumbs() {},
    markChanged() {}, resizePromptEdit() {}, buildReviseSystem: () => 'system snapshot',
    uid: (() => { let id = 0; return () => 'id-' + ++id })(),
    stripFence: s => s, cardSrc: cd => cd.dataUrl,
  })
  vm.runInContext(names.map(source).join('\n'), c)
  c.$('chatInput').value = '保留主体，融合场景'
  c.$('promptEdit').value = 'draft snapshot'
  return { c, storage, elements, messages, card }
}
const plain = value => JSON.parse(JSON.stringify(value))
function deferred() { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }

test('send persists the user turn, attachments and request snapshot before waiting for model; failure survives reopen', async () => {
  const { c, storage, card } = harness(), response = deferred()
  c.chatImgs = [{ id: 'attachment', dataUrl: '/two.png', prompt: 'source prompt' }]
  c.revisePrompt = () => response.promise
  const refs = JSON.stringify(c.state.refs)
  const pending = c.sendChat()
  assert.equal(c.chatBusy, true)
  const journal = JSON.parse([...storage.values()][0])
  assert.equal(journal.chat[0].status, 'pending')
  assert.equal(journal.chat[0].content, '保留主体，融合场景')
  assert.equal(journal.chat[0].attachments[0].prompt, 'source prompt')
  assert.equal(journal.chat[0].request.model, 'vision-test')
  assert.equal(c.$('chatInput').value, '')
  response.reject(new Error('service disconnected'))
  await pending
  assert.equal(c.chatHistory[0].status, 'failed')
  assert.equal(c.chatHistory[0].error, 'service disconnected')
  card.chat = [] // simulate an older backend project, with the local journal still present
  card.chatUpdatedAt = 0
  const restored = c.recoverCardChat(card)
  assert.equal(restored[0].content, '保留主体，融合场景')
  assert.equal(restored[0].attachments[0].dataUrl, '/two.png')
  assert.equal(restored[0].status, 'failed')
  assert.equal(JSON.stringify(c.state.refs), refs)
})

test('reload while request is pending restores an interrupted round, without resending', async () => {
  const { c, storage, card } = harness()
  c.revisePrompt = () => new Promise(() => {})
  const pending = c.sendChat()
  const saved = [...storage.values()][0]
  const another = harness()
  another.storage.set(another.c.chatJournalKey(another.card), saved)
  const restored = another.c.recoverCardChat(another.card)
  assert.equal(restored[0].status, 'interrupted')
  assert.equal(restored[0].request.draft, 'draft snapshot')
  c.activeChatRequest.controller.abort()
  await pending
  assert.equal(c.chatHistory[0].status, 'interrupted')
  assert.equal(c.chatBusy, false)
  assert.ok(card.chatUpdatedAt > 0)
})

test('stop ignores a late response; retry uses the same saved request and adds exactly one reply', async () => {
  const { c } = harness(), response = deferred()
  c.revisePrompt = () => response.promise
  const pending = c.sendChat(), turn = c.chatHistory[0]
  c.activeChatRequest.controller.abort()
  await pending
  assert.equal(turn.status, 'interrupted')
  response.resolve('late response must not be applied')
  await Promise.resolve()
  assert.equal(c.chatHistory.length, 1)
  assert.equal(c.$('promptEdit').value, 'draft snapshot')
  c.state.llmModel = 'different-model'
  c.$('promptEdit').value = 'different draft'
  c.revisePrompt = async (draft, instruction, imgs, request) => {
    assert.equal(draft, 'draft snapshot')
    assert.equal(request.model, 'vision-test')
    assert.equal(instruction, '保留主体，融合场景')
    return 'fusion output'
  }
  await c.retryChatTurn(turn.id)
  assert.equal(c.chatHistory.length, 2)
  assert.equal(turn.status, 'done')
  assert.equal(c.chatHistory[1].turnId, turn.id)
  assert.equal(c.$('promptEdit').value, 'fusion output')
})

test('old completion cannot write to a different card', async () => {
  const { c } = harness(), response = deferred()
  c.revisePrompt = () => response.promise
  const pending = c.sendChat()
  c.currentCard = { id: 2, prompt: 'other' }; c.chatHistory = []; c.chatEpoch++
  response.resolve('wrong card output')
  await pending
  assert.equal(c.chatHistory.length, 0)
  assert.equal(c.currentCard.chat, undefined)
  assert.equal(c.$('promptEdit').value, 'draft snapshot')
  assert.equal(c.chatBusy, false)
})

test('local quota failure does not send or clear original input and attachments', async () => {
  const { c, messages } = harness(); let calls = 0
  c.localStorage.setItem = () => { throw new Error('QuotaExceededError') }
  c.chatImgs = [{ id: 'keep', dataUrl: 'data:image/png;base64,AA==' }]
  c.revisePrompt = async () => { calls++; return 'unexpected' }
  await c.sendChat()
  assert.equal(calls, 0)
  assert.equal(c.chatHistory[0].status, 'failed')
  assert.equal(c.$('chatInput').value, '保留主体，融合场景')
  assert.equal(c.chatImgs[0].id, 'keep')
  assert.equal(c.chatLocalSaved, false)
  assert.ok(messages.some(([m]) => /本地/.test(m)))
})

test('two images are sent interleaved with their own prompts; upstream receives inline images and request model', async () => {
  const { c } = harness(), reads = [], urls = ['/one.png', '/two.png']
  c.FileReader = class { readAsDataURL(blob) { this.result = blob.inline; this.onload() } }
  c.fetch = async (url, opts) => { reads.push({ url, signal: opts.signal }); return { ok: true, blob: async () => ({ type: 'image/png', size: 1, inline: 'data:image/png;base64,' + (url === urls[0] ? 'AA==' : 'AQ==') }) } }
  const ctrl = new AbortController(), request = { model: 'saved-vision', system: 'rules', draft: 'base', instruction: 'take subject one and scene two', history: [] }
  let submitted
  c.llmProxy = async body => { submitted = body; return { text: 'merged prompt' } }
  assert.equal(await c.revisePrompt(request.draft, request.instruction, [{ dataUrl: urls[0], name: 'one', prompt: 'red coat' }, { dataUrl: urls[1], name: 'two', prompt: 'snow scene' }], request, ctrl.signal), 'merged prompt')
  assert.equal(submitted.model, 'saved-vision')
  assert.equal(submitted.signal, ctrl.signal)
  const content = submitted.messages.at(-1).content
  assert.deepEqual(plain(content.map(p => p.type)), ['text', 'text', 'image_url', 'text', 'image_url'])
  assert.match(content[1].text, /图 1.*one/)
  assert.match(content[1].text, /\n.*\nred coat$/)
  assert.equal(content[2].image_url.url, 'data:image/png;base64,AA==')
  assert.match(content[3].text, /snow scene$/)
  assert.equal(content[4].image_url.url, 'data:image/png;base64,AQ==')
  assert.deepEqual(reads.map(r => r.url), urls)
})

test('missing source prompt is explicit, and image load failure prevents model submission', async () => {
  const { c } = harness()
  const r = { system: 'rules', draft: '', instruction: 'merge', history: [] }
  const messages = await c.buildChatMessages(r, [{ dataUrl: 'data:image/png;base64,AA==' }])
  assert.match(messages.at(-1).content[1].text, /未记录/)
  c.fetch = async () => ({ ok: false, status: 404 })
  let calls = 0; c.llmProxy = async () => { calls++ }
  await assert.rejects(c.revisePrompt('', 'merge', [{ dataUrl: '/gone.png' }], r), /404/)
  assert.equal(calls, 0)
})

test('prior model context includes only completed pairs; current pending and failed rounds are excluded', () => {
  const { c } = harness()
  const actual = c.completedChatContext([
    { role: 'user', content: 'old', status: 'done' }, { role: 'assistant', content: 'answer' },
    { role: 'user', content: 'failed', status: 'failed' }, { role: 'user', content: 'current', status: 'pending' },
  ])
  assert.deepEqual(plain(actual), [{ role: 'user', content: 'old' }, { role: 'assistant', content: 'answer' }])
})

test('canvas selection keeps prompts paired across canvases, filters missing images, and snapshots on apply', async () => {
  const { c } = harness(), events = new Map()
  c.$ = id => { if (!events.has(id)) events.set(id, { value: '', style: {}, addEventListener(type, fn) { this[type] = fn } }); return events.get(id) }
  const a = { id: 9, imageId: 'same-id', prompt: 'scene prompt', dataUrl: '/scene.png' }
  c.state.canvases.push({ id: 'canvas-two', name: '场景库', cards: [a, { id: 10, dataUrl: '/missing.png', missing: true }] })
  const start = html.indexOf('var chatPicked = new Set();'), end = html.indexOf('\nfunction showPromptCard(card)', start)
  vm.runInContext(html.slice(start, end), c)
  c.renderChatThumbs = () => {}
  const rows = c.chatCanvasCards('')
  assert.equal(rows.length, 2)
  rows.reverse().forEach(row => vm.runInContext('chatPicked.add(' + JSON.stringify(row.key) + ')', c))
  await c.$('chatPickApply').click()
  assert.equal(c.chatImgs.length, 2)
  assert.equal(c.chatImgs[0].prompt, 'scene prompt')
  assert.equal(c.chatImgs[1].prompt, 'original')
  a.prompt = 'later changed'
  assert.equal(c.chatImgs[0].prompt, 'scene prompt')
  assert.equal(c.chatCanvasCards('场景库').length, 1)
  assert.match(c.$('chatInput').value, /融合图 1 和图 2/)
})

test('undo replacing card objects rebinds completion to the live card and journal; moving preserves journal identity', async () => {
  const { c, card, storage } = harness(), response = deferred()
  c.revisePrompt = () => response.promise
  const pending = c.sendChat(), key = c.chatJournalKey(card)
  const replacement = plain(card)
  c.state.canvases[0].cards = []
  c.state.canvases.push({ id: 'moved-canvas', cards: [replacement] })
  assert.equal(c.chatJournalKey(replacement), key)
  response.resolve('completed after undo')
  await pending
  assert.equal(c.currentCard, replacement)
  assert.equal(replacement.chat.at(-1).content, 'completed after undo')
  assert.equal(JSON.parse(storage.get(key)).chat.at(-1).content, 'completed after undo')
})

test('earlier unfinished turn can retry as a new round retaining both image prompts and original request', async () => {
  const { c } = harness()
  const old = { id: 'first', role: 'user', status: 'failed', content: 'combine', attachments: [{ dataUrl: '/one.png', prompt: 'coat' }, { dataUrl: '/two.png', prompt: 'snow' }], request: { draft: 'old draft', instruction: 'combine', model: 'old model' } }
  c.chatHistory = [old, { id: 'second', role: 'user', content: 'new', status: 'done' }, { role: 'assistant', content: 'new output' }]
  c.revisePrompt = async (draft, instruction, imgs, request) => {
    assert.equal(draft, 'old draft')
    assert.equal(request.model, 'old model')
    assert.deepEqual(plain(imgs.map(i => i.prompt)), ['coat', 'snow'])
    return 'retried output'
  }
  await c.retryChatTurn('first')
  assert.equal(old.status, 'failed')
  assert.equal(c.chatHistory.length, 5)
  assert.equal(c.chatHistory[3].retryOf, 'first')
  assert.equal(c.chatHistory[3].status, 'done')
  assert.equal(c.chatHistory[4].content, 'retried output')
})

test('generated prompt actions follow current editable text even when original prompt is empty', () => {
  const { c } = harness()
  c.currentPrompt = ''
  c.$('promptEdit').value = ''
  c.updateChatActions()
  for (const id of ['promptCopy', 'promptToBar', 'promptGen']) assert.equal(c.$(id).disabled, true)
  c.$('promptEdit').value = 'new fusion prompt'
  c.updateChatActions()
  for (const id of ['promptCopy', 'promptToBar', 'promptGen']) assert.equal(c.$(id).disabled, false)
})

test('canvas inline image must become a durable asset before it enters attachments or local journal', async () => {
  const { c, card, storage } = harness(), events = new Map(), upload = deferred()
  c.$ = id => { if (!events.has(id)) events.set(id, { value: '', style: {}, addEventListener(type, fn) { this[type] = fn } }); return events.get(id) }
  card.dataUrl = 'data:image/png;base64,AA=='
  c.assetizeRef = () => upload.promise
  const start = html.indexOf('var chatPicked = new Set();'), end = html.indexOf('\nfunction showPromptCard(card)', start)
  vm.runInContext(html.slice(start, end), c)
  c.renderChatThumbs = () => {}
  vm.runInContext('chatPicked.add(chatCanvasCards(\'\')[0].key)', c)
  const importing = c.$('chatPickApply').click()
  c.$('chatInput').value = 'merge'
  c.$('promptEdit').value = 'draft'
  let calls = 0; c.revisePrompt = async () => { calls++; return 'new' }
  await c.sendChat()
  assert.equal(calls, 0)
  upload.resolve({ url: '/stored.png' })
  await importing
  assert.equal(c.chatImgs[0].dataUrl, '/stored.png')
  await c.sendChat()
  assert.equal(calls, 1)
  assert.ok(![...storage.values()].some(s => s.includes('data:image/')))
  assert.equal(c.chatImageImports, 0)
})

test('failed asset upload rejects inline attachment, and oversized data URLs are refused', async () => {
  const { c } = harness()
  c.assetizeRef = async ref => ref
  await assert.rejects(c.chatAssetImage('data:image/png;base64,AA=='), /尚未保存/)
  const oversized = 'data:image/png;base64,' + 'A'.repeat(Math.ceil(40 * 1024 * 1024 * 4 / 3) + 257)
  await assert.rejects(c.chatAssetImage(oversized), /40MB/)
  await assert.rejects(c.chatImageData(oversized), /40MB/)
})

test('async attachment import cannot leak into a newly opened card', async () => {
  const { c } = harness(), image = deferred()
  c.shrinkImage = () => image.promise
  c.assetizeRef = async ref => ({ url: '/asset.png', dataUrl: ref.dataUrl })
  const pending = c.addChatImages([{ type: 'image/png', name: 'upload' }])
  c.currentCard = { id: 2 }; c.chatEpoch++
  image.resolve('data:image/png;base64,AA==')
  await pending
  assert.equal(c.chatImgs.length, 0)
})

const refusal = "Sorry, I can't respond to this question."

function generationHarness(c) {
  const tasks = [], mask = new Set(['open'])
  Object.assign(c.state, {
    model: 'image-model', mode: 'txt2img', group: 'images', batch: 2,
    size: '3:4', quality: '2K', activeId: 'canvas-one', llmOn: true,
  })
  c.$('mediaFormat').value = 'static'
  c.$('promptMask').classList = { remove: cls => mask.delete(cls) }
  Object.assign(c, {
    MODELS: {}, window: {}, QUEUE: { tasks, seq: 0, jobs: new Map(), running: [] }, performance,
    promptEl: { value: 'bottom bar draft' }, autoGrowPrompt() {}, keyFor: () => 'configured',
    openKeyModal() {}, getActiveSkill: () => ({}), pushQueueTask: t => tasks.push(t),
    trimTasks() {}, renderQueue() {}, pump() {}, markPhase() {}, setProgress() {},
    queuePatchItem() {}, stopQueueTimer() {}, dropBatchJob() {}, toastTaskError() {},
  })
  return { tasks, mask }
}

test('polish refusal is saved as a failed round and never replaces the draft or calls image generation', async () => {
  const { c, storage, card } = harness(), response = deferred()
  const { tasks } = generationHarness(c)
  c.chatImgs = [{ dataUrl: 'data:image/png;base64,AA==', prompt: 'source prompt' }]
  c.llmProxy = () => response.promise
  const waiting = c.sendChat()
  c.updateChatActions()
  assert.equal(c.$('promptEdit').readOnly, true)
  assert.equal(c.$('promptGen').disabled, true)
  c.usePolishDraft(true)
  response.resolve({ text: refusal })
  await waiting
  assert.equal(tasks.length, 0)
  assert.equal(c.$('promptEdit').value, 'draft snapshot')
  assert.equal(c.chatHistory.length, 1)
  const [turn] = JSON.parse(storage.get(c.chatJournalKey(card))).chat
  assert.equal(turn.status, 'failed')
  assert.match(turn.error, /文本模型拒绝/)
  assert.equal(turn.attachments[0].prompt, 'source prompt')
})

test('old refusals are skipped in restored drafts and context; ordinary image prompts remain usable', () => {
  const { c } = harness()
  for (const text of [refusal, '```text\n' + refusal + '\n```', 'I’m sorry, but I can’t help with that.', '抱歉，我无法处理这个请求。']) {
    assert.equal(c.isPromptRefusal(text), true, text)
  }
  assert.equal(c.isPromptRefusal('A handwritten letter with the words "I cannot help with this request".'), false)
  const history = [
    { role: 'user', content: 'polish', status: 'done', request: { draft: 'usable prior draft' } },
    { role: 'assistant', content: refusal },
  ]
  assert.equal(c.restoredPolishDraft(history, 'original'), 'usable prior draft')
  assert.deepEqual(plain(c.completedChatContext(history)), [])
  assert.equal(c.restoredPolishDraft([], refusal), '')
  c.$('promptEdit').value = refusal
  c.updateChatActions()
  assert.equal(c.$('promptGen').disabled, true)
})

test('polish updates only the draft; explicit confirmation queues it without re-expansion', async () => {
  const { c } = harness()
  const { tasks, mask } = generationHarness(c)
  c.llmProxy = async () => ({ text: 'polished draft' })
  await c.sendChat()
  assert.equal(c.$('promptEdit').value, 'polished draft')
  assert.equal(tasks.length, 0)
  assert.equal(mask.has('open'), true)
  c.$('promptEdit').value = 'confirmed draft, edited by user'
  c.usePolishDraft(true)
  assert.equal(tasks.length, 2)
  assert.ok(tasks.every(t => !t.llmOn && t.rawPrompt === 'confirmed draft, edited by user' && t.size === '3:4'))
  assert.deepEqual(plain(tasks[0].refs), plain(c.state.refs))
  assert.equal(tasks[0].chat.at(-1).content, 'polished draft')
  assert.equal(tasks[1].chat, null)
  assert.equal(mask.has('open'), false)
  assert.equal(c.state.llmOn, true)
  c.generate()
  assert.equal(tasks[2].llmOn, true)
  assert.equal(tasks[2].chat, null)
})

test('image validation leaves panel and bottom-bar draft unchanged; refusals cannot be submitted manually', () => {
  const { c, messages } = harness()
  const { tasks, mask } = generationHarness(c)
  c.state.mode = 'img2img'
  c.state.refs = []
  c.usePolishDraft(true)
  assert.equal(mask.has('open'), true)
  assert.equal(c.$('promptEdit').value, 'draft snapshot')
  assert.equal(c.promptEl.value, 'bottom bar draft')
  assert.equal(tasks.length, 0)
  assert.ok(messages.some(([m]) => /添加参考图/.test(m)))
  c.state.mode = 'txt2img'
  c.$('promptEdit').value = refusal
  c.usePolishDraft(false)
  c.usePolishDraft(true)
  assert.equal(c.promptEl.value, 'bottom bar draft')
  assert.equal(c.generate({ prompt: refusal }), undefined)
  assert.equal(tasks.length, 0)
})

test('queued expansion refusal stops before image API, including a restored bad prompt with expansion off', async () => {
  const { c } = harness()
  generationHarness(c)
  c.expandPrompt = async () => refusal
  let imageCalls = 0
  c.callImageAPI = async () => { imageCalls++ }
  const auto = { batchId: 'auto', rawPrompt: 'a snowy town', llmOn: true }
  const restored = { batchId: 'restored', rawPrompt: refusal, llmOn: false }
  await c.runTask(auto)
  await c.runTask(restored)
  assert.equal(imageCalls, 0)
  for (const task of [auto, restored]) {
    assert.equal(task.status, 'failed')
    assert.match(task.error, /未提交生图/)
  }
})

test('Gemini separates image refusal, text-only output, empty output and actual image data', async () => {
  const { c } = harness()
  c.taskArgs = () => ({ model: 'image-model', mode: 'txt2img', refs: [] })
  c.keyFor = () => 'test'
  const reply = parts => ({ candidates: [{ content: { parts } }] })
  c.fetchJsonProgress = async () => reply([{ text: refusal }])
  await assert.rejects(c.callGemini('a snowy town', {}), /图像模型拒绝/)
  c.fetchJsonProgress = async () => ({ promptFeedback: { blockReason: 'SAFETY' } })
  await assert.rejects(c.callGemini('a snowy town', {}), /图像模型拒绝/)
  c.fetchJsonProgress = async () => reply([{ text: 'text only' }])
  await assert.rejects(c.callGemini('a snowy town', {}), /只返回了文字/)
  c.fetchJsonProgress = async () => ({})
  await assert.rejects(c.callGemini('a snowy town', {}), /未返回图片/)
  c.fetchJsonProgress = async () => reply([{ inline_data: { mime_type: 'image/png', data: 'AA==' } }])
  assert.equal(await c.callGemini('a snowy town', {}), 'data:image/png;base64,AA==')
})
