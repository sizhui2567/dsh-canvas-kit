import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { createGen } from '../server/gen/index.mjs';
import { gifInfo, isSvg, outputFields } from '../server/gen/media.mjs';
import { createImgCanvas } from '../server/service.mjs';

const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"><path d="M0 0h1v1Z"/></svg>');
const GIF_BEGIN = '47494638396101000100800000000000ffffff21ff0b4e45545343415045322e300301000000';
const GIF_FRAME = '21f904000c0000002c0000000001000100000202440100';
const GIF = Buffer.from(GIF_BEGIN + GIF_FRAME + GIF_FRAME.replace('0c', '0d') + '3b', 'hex');
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+j4DcAAAAASUVORK5CYII=', 'base64');

async function fixture(t, handler, yunfei = {}) {
  const dataDir = await mkdtemp(path.join(os.tmpdir(), 'imgcanvas-media-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const request = { url: req.url, type: req.headers['content-type'], body: Buffer.concat(chunks).toString() };
    requests.push(request);
    handler(request, res, `http://127.0.0.1:${server.address().port}`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const gen = createGen({ dataDir, config: { channel: 'jimeng', yunfei: {
    baseUrl: `http://127.0.0.1:${server.address().port}`, key: 'mock-only', model: 'mock-media', ...yunfei,
  } } });
  const { api } = createImgCanvas({ dataDir, gen });
  async function run(params) {
    const submitted = await api.gen({ prompt: 'media sample', ...params });
    assert.equal(submitted.ok, true, submitted.error);
    assert.equal(submitted.channel, 'yunfei');
    for (let i = 0; i < 150; i++) {
      const job = await api.job(submitted.jobId);
      if (job.status === 'done' || job.status === 'error') return job;
      await setTimeout(20);
    }
    assert.fail('mock job did not finish');
  }
  return { api, dataDir, run, requests };
}

function reply(res, data) {
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify({ data }));
}

async function checkAsset(fx, job, ext, type, original) {
  assert.equal(job.status, 'done', job.error);
  assert.equal(job.outputs.length, 1);
  const [out] = job.outputs;
  assert.equal(out.mediaType, type);
  assert.ok(out.path.endsWith(ext), out.path);
  assert.deepEqual(await readFile(path.join(fx.dataDir, 'assets', out.path)), original);
  assert.ok((await fx.api.listAssets({ source: 'output' })).items.some((item) => item.key === out.path));
  const asset = await fx.api.assetFile(out.path);
  const chunks = [];
  for await (const chunk of asset.body) chunks.push(chunk);
  assert.equal(asset.headers['Content-Type'], type);
  assert.deepEqual(Buffer.concat(chunks), original);
  return { out, headers: asset.headers };
}

function sheetRef(api) {
  return api.assetOp({ op: 'upload', name: 'sheet.png', mime: 'image/png', data: PNG.toString('base64') })
    .then(({ items }) => items[0].url);
}

test('output options validate and GIF metadata follows block boundaries', () => {
  assert.deepEqual(outputFields({}), {});
  for (const [args, refs] of [
    [{ output_format: 'png' }], [{ frame_count: 3 }], [{ output_format: 'svg', frame_duration_ms: 20 }],
    [{ output_format: 'svg' }, ['ref.png']], [{ output_format: 'gif', frame_duration_ms: 2001 }],
    [{ output_format: 'gif', frame_count: 1 }], [{ output_format: 'gif', frame_count: 2.5 }],
  ]) assert.throws(() => outputFields(args, refs), { code: 'BAD_OUTPUT_FORMAT' });
  assert.deepEqual(gifInfo(GIF), { width: 1, height: 1, frameCount: 2, frameDurationsMs: [120, 130] });
  assert.equal(gifInfo(GIF.subarray(0, -1)), null);
  assert.equal(gifInfo(PNG), null);
  assert.equal(isSvg(SVG), true);
  assert.equal(isSvg(Buffer.from('<?xml version="1.0"?><!--x--><svg/>')), true);
  assert.equal(isSvg(Buffer.from('<html><svg/></html>')), false);
});

test('SVG skips dimension fields and keeps native bytes with a scriptless asset response', async (t) => {
  const fx = await fixture(t, (_, res) => reply(res, [{ svg: SVG.toString() }]));
  const job = await fx.run({ output_format: 'svg', ratio: '3:4' });
  const { out, headers } = await checkAsset(fx, job, '.svg', 'image/svg+xml', SVG);
  assert.equal(job.output_format, 'svg');
  assert.deepEqual([out.width, out.height], [0, 0]);
  assert.match(headers['Content-Security-Policy'], /^sandbox; default-src 'none';/);
  assert.equal(headers['X-Content-Type-Options'], 'nosniff');
  assert.deepEqual(fx.requests.map(({ url, body }) => [url, JSON.parse(body)]), [
    ['/v1/images/generations', { model: 'mock-media', prompt: 'media sample', n: 1, output_format: 'svg' }],
  ]);
});

test('GIF generation accepts relay file URLs and reports actual frame timing', async (t) => {
  const fx = await fixture(t, (req, res, origin) => {
    if (req.url === '/result.gif') res.end(GIF);
    else reply(res, [{ url: `${origin}/result.gif` }]);
  });
  const job = await fx.run({ output_format: 'gif', frame_count: 2, frame_duration_ms: 120, ratio: '1:1' });
  const { out } = await checkAsset(fx, job, '.gif', 'image/gif', GIF);
  assert.equal(job.frame_count, 2);
  assert.equal(job.frame_duration_ms, 120);
  assert.equal(out.frameCount, 2);
  assert.deepEqual(out.frameDurationsMs, [120, 130]);
  const body = JSON.parse(fx.requests[0].body);
  assert.deepEqual([body.size, body.output_format, body.frame_count, body.frame_duration_ms], ['auto', 'gif', 2, 120]);
  assert.match(body.prompt, /aspect ratio: 1:1/);
  assert.deepEqual(fx.requests.map((r) => r.url), ['/v1/images/generations', '/result.gif']);
});

test('GIF frame comments use the uploaded sheet with the edits endpoint', async (t) => {
  const fx = await fixture(t, (_, res) => reply(res, [{ b64_json: GIF.toString('base64') }]));
  const ref = await sheetRef(fx.api);
  const job = await fx.run({ prompt: 'Frame 2 at x=0.2,y=0.4: move the scarf', refs: [ref], output_format: 'gif', frame_count: 2 });
  await checkAsset(fx, job, '.gif', 'image/gif', GIF);
  assert.equal(fx.requests.length, 1);
  const [req] = fx.requests;
  assert.equal(req.url, '/v1/images/edits');
  const form = await new Response(req.body, { headers: { 'content-type': req.type } }).formData();
  assert.equal(form.get('output_format'), 'gif');
  assert.equal(form.get('frame_count'), '2');
  assert.match(form.get('prompt'), /Frame 2 at x=0.2,y=0.4/);
  assert.match(form.get('image[]').name, /sheet\.png$/);
});

test('an oversized GIF reference fails before an upstream request', async (t) => {
  const fx = await fixture(t, (_, res) => reply(res, []), { maxRefBytes: 16 });
  const job = await fx.run({ refs: [await sheetRef(fx.api)], output_format: 'gif' });
  assert.equal(job.status, 'error');
  assert.match(job.error, /超过中转大小上限/);
  assert.equal(fx.requests.length, 0);
});

test('does not fall back from GIF reference edits or accept a still as SVG/GIF', async (t) => {
  const fx = await fixture(t, (req, res) => {
    if (req.url === '/v1/images/edits') { res.statusCode = 404; reply(res, []); }
    else reply(res, [{ b64_json: PNG.toString('base64') }]);
  });
  for (const params of [{ output_format: 'svg', refs: ['ignored.png'] }, { output_format: 'gif', channel: 'jimeng' }]) {
    assert.equal((await fx.api.gen({ prompt: 'invalid', ...params })).ok, false);
  }
  assert.equal(fx.requests.length, 0);
  const edit = await fx.run({ output_format: 'gif', refs: [await sheetRef(fx.api)] });
  assert.equal(edit.status, 'error');
  assert.match(edit.error, /未丢弃参考图/);
  assert.deepEqual(fx.requests.map((r) => r.url), ['/v1/images/edits']);
  for (const output_format of ['svg', 'gif']) {
    const job = await fx.run({ output_format });
    assert.equal(job.status, 'error');
    assert.deepEqual(job.outputs, []);
    assert.match(job.error, /没有返回/);
  }
});
