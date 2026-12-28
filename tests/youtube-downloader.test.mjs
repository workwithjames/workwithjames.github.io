/** Run offline with node --test tests/youtube-downloader.test.mjs (Node 22.7+). */
import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import worker from '../cloudflare/landing-subdomains-worker.js';

const origin = 'https://digital.jamesrealty.uk';
const endpoint = origin + '/api/youtube-download';
const env = { VIDEO_RATE: { limit: async () => ({ success: true }) } };
const id = 'A_0-1234567';
const payload = JSON.stringify({ id });
const mediaUrl = 'https://rr1---sample.googlevideo.com/videoplayback?itag=18';
const bytes = Buffer.from('000000146674797069736f6d0000000069736f6d','hex');
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

function request(body = payload, site = origin) {
  return new Request(endpoint, { method: 'POST', headers: { origin: site, 'content-type': 'application/json' }, body });
}
function mock({ format = {}, metadata = {}, status = 200, mime = 'video/mp4', file = bytes } = {}) {
  const calls = [];
  globalThis.fetch = async (target, options) => {
    calls.push(target);
    assert.equal(options.redirect, 'manual');
    if (target === mediaUrl) return new Response(file, { status, headers: {
      'content-type': mime, 'content-length': String(file.length),
    } });
    assert.equal(target, 'https://www.youtube.com/watch?v=' + id);
    const data = {
      playabilityStatus: { status: 'OK' },
      videoDetails: { videoId: id, title: 'Private test · مثال' },
      streamingData: { formats: [{ url: mediaUrl, mimeType: 'video/mp4', audioChannels: 2, ...format }] },
      ...metadata,
    };
    const source = '<script>var ytInitialPlayerResponse = ' + JSON.stringify(data) + ';</script>';
    const chunks = [source.slice(0, 20), source.slice(20, -4), source.slice(-4)];
    return new Response(new ReadableStream({ start(c) {
      for (const part of chunks) c.enqueue(new TextEncoder().encode(part));
      c.close();
    } }), { headers: { 'content-type': 'text/html; charset=utf-8' } });
  };
  return calls;
}

test('forwards a complete MP4 with sound without changing a byte', async () => {
  const file = process.env.MP4_TEST_FILE ? readFileSync(process.env.MP4_TEST_FILE) : bytes;
  const calls = mock({ file });
  const result = await worker.fetch(request(), env);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-type'), 'video/mp4');
  assert.equal(result.headers.get('x-video-bytes'), String(file.length));
  assert.equal(decodeURIComponent(result.headers.get('x-video-title')), 'Private test · مثال');
  assert.deepEqual(Buffer.from(await result.arrayBuffer()), file);
  assert.equal(calls.length, 2);
});

test('rejects invalid input, cross-origin and excess requests before contacting YouTube', async () => {
  const calls = mock();
  assert.equal((await worker.fetch(new Request(endpoint), env)).status, 405);
  for (const body of ['{', '{}', 'null', 'x'.repeat(150), '{"id":"https://example.com/"}', '{"id":["A_0-1234567"]}']) {
    assert.equal((await worker.fetch(request(body), env)).status, 400);
  }
  assert.equal((await worker.fetch(request(payload, 'https://example.com'), env)).status, 403);
  const limited = { VIDEO_RATE: { limit: async () => ({ success: false }) } };
  assert.equal((await worker.fetch(request(), limited)).status, 429);
  assert.equal(calls.length, 0);
});

test('only accepts direct, unrestricted, size-bounded MP4s on the expected host', async () => {
  for (const format of [
    { url: 'https://googlevideo.com.evil.test/videoplayback' }, { url: 'file:///tmp/' },
    { url: 'https://x.googlevideo.com/other' }, { url: 'https://user@x.googlevideo.com/videoplayback' },
    { url: 'http://x.googlevideo.com/videoplayback' }, { signatureCipher: 'restricted' },
    { drmFamilies: ['restricted'] }, { mimeType: 'audio/mp4' }, { audioChannels: 0 },
    { contentLength: String(129 * 1024 * 1024) },
  ]) {
    const calls = mock({ format });
    assert.ok([413, 422].includes((await worker.fetch(request(), env)).status));
    assert.equal(calls.length, 1);
  }
  for (const metadata of [
    { playabilityStatus: { status: 'LOGIN_REQUIRED' } }, { videoDetails: { videoId: 'different' } },
    { videoDetails: { videoId: id, isPrivate: true } }, { videoDetails: { videoId: id, isLive: true } },
  ]) {
    const calls = mock({ metadata });
    assert.equal((await worker.fetch(request(), env)).status, 422);
    assert.equal(calls.length, 1);
  }
  for (const opts of [{ status: 302 }, { status: 403 }, { mime: 'text/html' }, { format: {contentLength:'1'} }]) {
    mock(opts);
    assert.equal((await worker.fetch(request(), env)).status, 422);
  }
});

test('routes only the new page, preserving home, other hosts and lead forms', async () => {
  globalThis.fetch = async url => new Response(url, {headers: {'content-type': 'text/html'}});
  for (const [path, file] of [['/', 'index.html'], ['/pricing', 'pricing.html'], ['/youtube-downloader','youtube-downloader.html'], ['/youtube-downloader.js','youtube-downloader.js']]) {
    const result = await worker.fetch(new Request(origin + path), env);
    assert.equal(await result.text(), 'https://jamesrealty.uk/digital/' + file);
    assert.equal(result.headers.get('x-robots-tag'), path === '/youtube-downloader' ? 'noindex, follow' : 'index, follow');
  }
  const redirect = await worker.fetch(new Request(origin + '/youtube-downloader/'), env);
  assert.equal(redirect.headers.get('location'), origin + '/youtube-downloader');
  assert.equal((await worker.fetch(new Request(origin + '/api/digital-lead'), env)).status, 405);
  assert.equal((await worker.fetch(new Request('https://unrelated.test/api/youtube-download'), env)).status, 404);
});

test('the optional desktop companion accepts only local, paired, single-video requests', async () => {
  const token = crypto.randomUUID();
  let handler, command;
  const Deno = {
    serve(options, fn) { assert.equal(options.hostname, '127.0.0.1'); handler = fn; },
    Command: class {
      constructor(name, options) { command = { name, ...options }; }
      spawn() { return { stdout: new Response('JD_PROGRESS   12.5%\nJD_SAVED A_0-1234567\n').body, status: Promise.resolve({success:true}) }; }
    },
  };
  const helper = readFileSync(new URL('../digital/james-video-desktop.js', import.meta.url), 'utf8');
  runInNewContext(helper, { Deno, crypto: {randomUUID: () => token}, Response, URL, ReadableStream, AbortController,
    TextDecoderStream, TextEncoder, setTimeout, clearTimeout });
  const host = '127.0.0.1:51327';
  const base = 'http://' + host + '/save/' + id + '/';
  const req = (changes = {}, path = '1080') => new Request(base + path, { method: 'POST',
    headers: { host, origin, 'x-jd-session': token, ...changes } });
  for (const change of [{ host: 'wrong' }, { origin: 'https://example.com' }, { 'x-jd-session': 'wrong' }]) {
    assert.equal((await handler(req(change))).status, 403);
  }
  assert.equal((await handler(req({}, '1080?more'))).status, 403);
  assert.equal(command, undefined);
  const response = await handler(req());
  assert.equal(await response.text(), 'start\n12.5\nsaved\n');
  assert.equal(command.name, 'yt-dlp');
  assert.ok(command.args.includes('res:1080'));
  assert.ok(command.args.includes('--no-playlist'));
  assert.equal(command.args.at(-1), 'https://www.youtube.com/watch?v=' + id);
});

async function page() {
  const elements = new Map(), downloads = [], objects = new Map();
  function element(key) {
    if (elements.has(key)) return elements.get(key);
    const item = { value: key === 'quality' ? 'best' : '', dataset: {}, hidden: true, style: {},
      focus() {}, appendChild() {}, setAttribute(k,v) { this[k] = v; }, removeAttribute(k) { delete this[k]; },
      addEventListener(name, fn) { this[name] = fn; }, click() { if (key === 'save') downloads.push(this.href); } };
    elements.set(key,item);
    return item;
  }
  class LocalURL extends URL {
    static createObjectURL(blob) { const url = 'blob:' + Math.random(); objects.set(url,blob); return url; }
    static revokeObjectURL(url) { objects.delete(url); }
  }
  const doc = { getElementById: element, createElementNS: () => element('svg'), querySelectorAll: () => [] };
  const code = readFileSync(new URL('../digital/youtube-downloader.js', import.meta.url), 'utf8');
  const scope = { document: doc, location: {hash:''}, navigator:{platform:'Win32'}, URL: LocalURL, Blob, AbortController,
    fetch: (...args) => globalThis.fetch(...args), setTimeout, clearTimeout };
  runInNewContext(code.replace('export function parseVideo', 'function parseVideo'), scope);
  return { parse: scope.parseVideo, element, downloads, objects, submit: () => element('form').submit({ preventDefault() {} }) };
}

test('accepts standard, mobile, shared, Shorts, embed and live replay links only', async () => {
  const {parse} = await page();
  for (const prefix of ['youtube.com/watch?v=', 'https://m.youtube.com/watch?v=', 'https://youtu.be/',
      'https://www.youtube.com/shorts/', 'http://www.youtube-nocookie.com/embed/', 'www.youtube.com/live/']) {
    assert.equal(parse(prefix + id + (prefix.includes('?') ? '&list=extra' : '?si=extra')), id);
  }
  for (const bad of ['youtube.com/playlist?list=' + id, 'youtube.com.co/watch?v=' + id, 'https://youtube.com@evil.com/watch?v=' + id,
    'javascript:alert(0)', 'youtu.be/1234', 'youtu.be/' + id + '/extra', 'youtube.com/watch?v=' + id + '&v=' + id]) {
    assert.equal(parse(bad), null);
  }
});

test('from pasted link to saved Blob, including filename cleanup, retry and release', async () => {
  const {element, downloads, objects, submit} = await page();
  const file = process.env.MP4_TEST_FILE ? readFileSync(process.env.MP4_TEST_FILE) : bytes;
  const calls = mock({file, metadata:{videoDetails:{videoId:id, title:'Example:/?<> video'}}});
  const upstream = globalThis.fetch;
  globalThis.fetch = (url, opts) => url.startsWith('/') ? worker.fetch(request(opts.body), env) : upstream(url, opts);
  element('url').value = 'https://youtu.be/' + id + '?si=ignored';
  await submit();
  assert.equal(calls.length, 2);
  assert.equal(downloads.length, 1);
  assert.doesNotMatch(element('save').download, /[:?<>/]/);
  assert.deepEqual(Buffer.from(await objects.get(downloads[0]).arrayBuffer()), file);
  assert.equal(element('feedback').dataset.state, 'done');
  element('clear').onclick();
  assert.equal(objects.size, 0);
  assert.equal(element('preview').hidden, true);
});

test('abort, truncated data, and unavailable sources never create files', async () => {
  const {element, downloads, submit} = await page();
  element('url').value = 'https://youtu.be/' + id;
  globalThis.fetch = async (_, {signal}) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(new Error('abort')));
  });
  const result = submit();
  element('cancel').onclick();
  await result;
  assert.match(element('message').textContent, /cancelled/);
  assert.equal(element('go').disabled, false);
  globalThis.fetch = async () => new Response(bytes, { headers:{'content-type': 'video/mp4', 'x-video-bytes':'513'} });
  await submit();
  assert.match(element('message').textContent, /complete/);
  globalThis.fetch = async () => Response.json({code:'streaming'}, {status:422});
  await submit();
  assert.equal(element('choices').hidden, false);
  element('switch').onclick();
  assert.match(element('command').textContent, /yt-dlp .*A_0-1234567/);
  assert.equal(downloads.length, 0);
});

import { joinTracks } from '../digital/youtube-mux.js';
import { execFileSync, spawnSync } from 'node:child_process';

test('rejects invalid MP4 box sizes, unknown containers and invalid split points', () => {
  for (const split of [-1, 0, 5, 9, 21, 1000]) {
    assert.throws(() => joinTracks(new Uint8Array(64), split), /incompatible/);
  }
  assert.throws(() => joinTracks(new Uint8Array([...bytes,...bytes]), bytes.length), /incompatible/);
});

test('delivers and joins separate video and audio tracks without changing their samples', async t => {
  if (spawnSync('ffmpeg', ['-version']).status !== 0) return t.skip('requires FFmpeg');
  function ff(args, input) {
    return execFileSync('ffmpeg', ['-v', 'error', ...args, 'pipe:1'], {input});
  }
  const opts = ['-t','1.5','-movflags','+empty_moov+default_base_moof+dash','-frag_duration','500000','-f','mp4'];
  const video = ff(['-f','lavfi','-i','testsrc2=size=480x270:rate=24','-an','-c:v','libx264',...opts]);
  const audio = ff(['-f','lavfi','-i','anullsrc=channel_layout=stereo:sample_rate=44100','-vn','-c:a','aac',...opts]);
  const soundUrl = mediaUrl.replace('18','140');
  const generic = {initRange:{start:'0'},approxDurationMs:'1500'};
  mock({metadata:{streamingData:{adaptiveFormats:[
    {...generic, url:soundUrl, mimeType:'audio/mp4; codecs="mp4a.40.2"',contentLength:String(audio.length)},
    {...generic, url:mediaUrl, mimeType:'video/mp4; codecs="avc1.4d401f"',height:270,contentLength:String(video.length)},
  ]}}, file:video });
  const access = globalThis.fetch;
  globalThis.fetch = async (target, options) => target === soundUrl ?
    new Response(audio, {headers:{'content-type':'audio/mp4','content-length':String(audio.length)}}) : access(target, options);
  const response = await worker.fetch(request(), env);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('x-video-bytes'), String(video.length + audio.length));
  assert.equal(response.headers.get('x-video-split'), String(video.length));
  const file = joinTracks(new Uint8Array(await response.arrayBuffer()), video.length);
  const result = Buffer.from(await file.arrayBuffer());
  const samples = (input, stream) => ff(['-i','pipe:0','-map','0:' + stream,'-c','copy','-f','hash'],input);
  assert.deepEqual(samples(result,'v'),samples(video,'v'));
  assert.deepEqual(samples(result,'a'),samples(audio,'a'));
});
