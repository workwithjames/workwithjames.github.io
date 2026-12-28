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

function error(code, status, extra = {}) {
  return Response.json({ code }, { status, headers: { ...HEADERS, ...extra } });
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

function approvedMp4(format) {
  if (typeof format?.url !== 'string' || format.cipher || format.signatureCipher ||
      format.drmFamilies || format.drmTrackType || format.type === 'FORMAT_STREAM_TYPE_OTF') return false;
  if (!/^video\/mp4(?:;|$)/i.test(format.mimeType) ||
      !(format.audioQuality || format.audioChannels || /mp4a\./i.test(format.mimeType))) return false;
  try {
    const target = new URL(format.url);
    return target.protocol === 'https:' && !target.username && !target.password && !target.port &&
      /^[a-z0-9-]+\.googlevideo\.com$/.test(target.hostname) && target.pathname === '/videoplayback';
  } catch {
    return false;
  }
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
    if (!data || data.playabilityStatus?.status !== 'OK' || data.videoDetails?.videoId !== id ||
        data.videoDetails.isPrivate || data.videoDetails.isLive || data.videoDetails.isUpcoming) {
      return error('unavailable', 422);
    }
    const formats = data.streamingData?.formats;
    const files = Array.isArray(formats) ? formats.filter(approvedMp4) : [];
    if (!files.length) return error('separate', 422);
    const file = files.filter(f => !f.contentLength || Number(f.contentLength) <= MAX_BYTES)
      .sort((a, b) => b.height - a.height)[0];
    if (!file) return error('large', 413);

    // Stream the original bytes. Require a known, bounded size so the page
    // can report progress and reject incomplete transfers.
    const media = await fetch(file.url, { redirect: 'manual', signal: AbortSignal.timeout(180000) });
    const length = Number(media.headers.get('content-length'));
    if (media.status !== 200 || !media.body || !Number.isSafeInteger(length) || length < 1 ||
        length > MAX_BYTES || !/^video\/mp4(?:;|$)/i.test(media.headers.get('content-type') || '') ||
        (file.contentLength && Number(file.contentLength) !== length)) {
      await media.body?.cancel();
      return length > MAX_BYTES ? error('large', 413) : error('unavailable', 422);
    }
    return new Response(media.body, {
      headers: {
        ...HEADERS,
        'Content-Type': 'video/mp4',
        'Content-Disposition': 'attachment; filename="YouTube-' + id + '.mp4"',
        'X-Video-Bytes': String(length),
        'X-Video-Title': encodeURIComponent(String(data.videoDetails.title || '').slice(0, 180).toWellFormed()),
      },
    });
  } catch {
    return error('unavailable', 503);
  }
}
