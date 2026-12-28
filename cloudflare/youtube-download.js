// Only the public watch page can supply the media URL. Never follow a user URL,
// a redirect, a cipher, a manifest, or an account-only playback path.
const ORIGIN = 'https://digital.jamesrealty.uk';
const MAX_BYTES = 128 * 1024 * 1024;
const HEADERS = {
  'Cache-Control': 'private, no-store',
  'X-Content-Type-Options': 'nosniff',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Robots-Tag': 'noindex',
};

function error(code, status, extra = {}, title = '') {
  return Response.json({ code, title }, { status, headers: { ...HEADERS, ...extra } });
}

async function playerData(id) {
  const page = await fetch('https://www.youtube.com/watch?v=' + id, {
    headers: { Accept: 'text/html', 'Accept-Language': 'en' },
    redirect: 'manual', signal: AbortSignal.timeout(10000),
  });
  if (page.status !== 200 || !page.body || !page.headers.get('content-type')?.startsWith('text/html')) {
    await page.body?.cancel();
    return null;
  }

  // Stop as soon as the player JSON is complete. A watch page also includes
  // comments and recommendations which are not needed here.
  const reader = page.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '', total = 0, start = -1;
  try {
    while (total < 3 * 1024 * 1024) {
      const { value, done } = await reader.read();
      if (done) break;
      total += value.byteLength;
      const previous = buffer.length;
      buffer += decoder.decode(value, { stream: true });
      if (start === -1) {
        const match = /(?:var\s+)?ytInitialPlayerResponse\s*=\s*(?=\{)/.exec(buffer);
        if (!match) {
          buffer = buffer.slice(-96);
          continue;
        }
        start = match.index + match[0].length;
      }
      const end = buffer.indexOf('</script>', Math.max(start, previous - 9));
      if (end < 0) continue;
      const data = buffer.slice(start, end).trim().replace(/;\s*$/, '');
      return JSON.parse(data);
    }
    return null;
  } finally {
    await reader.cancel();
  }
}

function approvedMedia(format) {
  if (typeof format?.url !== 'string' || format.cipher || format.signatureCipher ||
      format.drmFamilies || format.drmTrackType || format.type === 'FORMAT_STREAM_TYPE_OTF') return false;
  try {
    const target = new URL(format.url);
    return target.protocol === 'https:' && !target.username && !target.password && !target.port &&
      /^[a-z0-9-]+\.googlevideo\.com$/.test(target.hostname) && target.pathname === '/videoplayback';
  } catch {
    return false;
  }
}

// Prefer one MP4 when available. Otherwise, pair directly accessible
// AVC/AAC fragmented tracks whose combined size fits the browser limit.
function selectFiles(streams) {
  const full = Array.isArray(streams?.formats) ? streams.formats : [];
  const adaptive = Array.isArray(streams?.adaptiveFormats) ? streams.adaptiveFormats : [];
  const ready = full.filter(f => approvedMedia(f) && /^video\/mp4(?:;|$)/i.test(f.mimeType) &&
    (f.audioQuality || f.audioChannels || /mp4a\./i.test(f.mimeType)));
  const single = ready.filter(f => !f.contentLength || Number(f.contentLength) <= MAX_BYTES)
    .sort((a,b) => b.height - a.height)[0];
  if (single) return [single];
  const direct = adaptive.filter(f => approvedMedia(f) && f.initRange && f.contentLength > 0);
  const pictures = direct.filter(f => /^video\/mp4;.*avc1\./i.test(f.mimeType)).sort((a,b) => b.height - a.height);
  const sound = direct.filter(f => /^audio\/mp4;.*mp4a\./i.test(f.mimeType) &&
      (!f.audioTrack || f.audioTrack.audioIsDefault)).sort((a,b) => b.bitrate - a.bitrate);
  for (const video of pictures) {
    const audio = sound.find(a => Number(a.contentLength) + Number(video.contentLength) <= MAX_BYTES &&
      Math.abs(Number(a.approxDurationMs) - Number(video.approxDurationMs)) < 2000);
    if (audio) return [video, audio];
  }
  if (ready.length || (pictures.length && sound.length)) return 'large';
  if (![...full, ...adaptive].some(approvedMedia)) return 'streaming';
  return 'incompatible';
}

async function getMedia(file) {
  const media = await fetch(file.url, { redirect: 'manual', signal: AbortSignal.timeout(180000) });
  const length = Number(media.headers.get('content-length'));
  const mime = media.headers.get('content-type')?.split(';')[0];
  if (media.status !== 200 || !media.body || !Number.isSafeInteger(length) || length < 1 ||
      length > MAX_BYTES || mime !== file.mimeType.split(';')[0] ||
      (file.contentLength && Number(file.contentLength) !== length)) {
    await media.body?.cancel();
    return { error: length > MAX_BYTES ? 'large' : 'transfer' };
  }
  return { length, body: media.body };
}

function concatenate(video, audio) {
  // Pipe both tracks into a single bounded transfer. Only the browser muxes
  // the tracks. No media or signed upstream addresses are saved in storage.
  const stream = new TransformStream();
  video.pipeTo(stream.writable, { preventClose: true })
    .then(() => audio.pipeTo(stream.writable))
    .catch(() => { if (!audio.locked) audio.cancel().catch(() => {}); });
  return stream.readable;
}

export async function downloadVideo(request, env, readJson) {
  if (request.method !== 'POST') return error('method', 405, { Allow: 'POST' });
  if (request.headers.get('origin') !== ORIGIN ||
      !/^application\/json(?:;|$)/i.test(request.headers.get('content-type') || '')) {
    return error('forbidden', 403);
  }
  let payload;
  try {
    payload = await readJson(request, 128);
  } catch {
    return error('invalid', 400);
  }
  const id = payload?.id;
  if (typeof id !== 'string' || !/^[\w-]{11}$/.test(id)) return error('invalid', 400);

  try {
    const rate = await env.VIDEO_RATE.limit({ key: request.headers.get('CF-Connecting-IP') || 'unknown' });
    if (!rate.success) return error('rate', 429, { 'Retry-After': '60' });
    const data = await playerData(id);
    if (data?.playabilityStatus?.status === 'LOGIN_REQUIRED') return error('signin', 422);
    if (!data || data.playabilityStatus?.status !== 'OK' || data.videoDetails?.videoId !== id ||
        data.videoDetails.isPrivate || data.videoDetails.isLive || data.videoDetails.isUpcoming) {
      return error('unavailable', 422);
    }
    const title = String(data.videoDetails.title || '').slice(0, 180).toWellFormed();
    const files = selectFiles(data.streamingData);
    const failed = code => error(code, code === 'large' ? 413 : 422, {}, title);
    if (!Array.isArray(files)) return failed(files);
    const first = await getMedia(files[0]);
    if (first.error) return failed(first.error);
    let second;
    if (files.length === 2) {
      try {
        second = await getMedia(files[1]);
      } catch {
        await first.body.cancel();
        return failed('transfer');
      }
      if (second.error) {
        await first.body.cancel();
        return failed(second.error);
      }
    }
    return new Response(second ? concatenate(first.body, second.body) : first.body, {
      headers: {
        ...HEADERS,
        'Content-Type': second ? 'application/octet-stream' : 'video/mp4',
        'Content-Disposition': 'attachment; filename="YouTube-' + id + (second ? '.bin"' : '.mp4"'),
        'X-Video-Bytes': String(first.length + (second?.length || 0)),
        'X-Video-Title': encodeURIComponent(title),
        ...(second ? { 'X-Video-Split': String(first.length) } : {}),
      },
    });
  } catch {
    return error('service', 503);
  }
}
