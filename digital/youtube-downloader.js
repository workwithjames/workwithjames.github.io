const $ = id => document.getElementById(id);
const input = $('url');
const session = /^#desktop=([a-f0-9-]{36})$/i.exec(location.hash)?.[1];
if (session) history.replaceState(null, '', location.pathname);
let desktop = Boolean(session);
let active, currentId, fileUrl;

// Reconstruct the watch link from the ID. Tracking parameters and playlist
// settings are never sent to the download endpoint or the local application.
export function parseVideo(value) {
  const text = value.trim();
  if (!text || text.length > 2048 || /[\s\\]/.test(text)) return null;
  try {
    const url = new URL(/^https?:\/\//i.test(text) ? text : 'https://' + text);
    if (url.username || url.password || url.port || !/^https?:$/.test(url.protocol)) return null;
    const host = url.hostname.toLowerCase().replace(/^www\./, '');
    const path = url.pathname.replace(/\/$/, '');
    let id;
    if (host === 'youtu.be') id = path.slice(1);
    if (['youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(host)) {
      if (path === '/watch' && url.searchParams.getAll('v').length === 1) id = url.searchParams.get('v');
      else id = /^\/(?:shorts|embed|live|v)\/([\w-]{11})$/.exec(path)?.[1];
    }
    if (host === 'youtube-nocookie.com') id = /^\/embed\/([\w-]{11})$/.exec(path)?.[1];
    return typeof id === 'string' && /^[\w-]{11}$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

function message(text = '', state = '') {
  $('message').textContent = text;
  $('feedback').hidden = !text;
  $('feedback').dataset.state = state;
  $('choices').hidden = state !== 'blocked';
  if (state === 'blocked') $('feedback').dataset.state = 'error';
  $('save').hidden = !fileUrl;
}

function reset() {
  if (fileUrl) URL.revokeObjectURL(fileUrl);
  fileUrl = undefined;
  $('save').removeAttribute('href');
  input.removeAttribute('aria-invalid');
  message();
}

function updateLink() {
  reset();
  $('paste').hidden = Boolean(input.value);
  $('clear').hidden = !input.value;
  const id = parseVideo(input.value);
  if (id !== currentId) {
    currentId = id;
    $('preview').hidden = !id;
    $('thumb').hidden = true;
    $('thumb').removeAttribute('src');
    if (id) {
      $('video-title').textContent = 'YouTube · ' + id;
      $('thumb').src = 'https://i.ytimg.com/vi/' + id + '/mqdefault.jpg';
      $('watch').href = 'https://www.youtube.com/watch?v=' + id;
    }
  }
  $('one').hidden = !id;
  if (id) {
    const resolution = $('quality').value;
    const sort = resolution === 'best' ? '' : ' -S "res:' + resolution + '"';
    $('command').textContent = 'yt-dlp --ignore-config --no-plugin-dirs --no-playlist --no-overwrites --match-filters \'!is_live & !is_upcoming\' -P "~/Downloads" -f "bv[ext=mp4]+ba[ext=m4a]/b[ext=mp4]" --merge-output-format mp4' + sort + ' -- "https://www.youtube.com/watch?v=' + id + '"';
  }
}

function mode(useDesktop) {
  desktop = useDesktop;
  $('web').setAttribute('aria-pressed', String(!desktop));
  $('desktop').setAttribute('aria-pressed', String(desktop));
  $('quality-wrap').hidden = !desktop;
  $('setup').hidden = !desktop || Boolean(session);
  $('action').textContent = desktop && !session ? 'Show command' : 'Download MP4';
  $('hint').textContent = !desktop ? 'Browser downloads support compatible MP4 files up to 128 MB.' :
    session ? 'Using the desktop helper. Keep its terminal open until the download finishes.' :
    'Desktop uses yt-dlp on your computer to join video and sound at the closest available quality.';
  updateLink();
}

function busy(value) {
  input.readOnly = value;
  for (const id of ['go','paste','clear','web','desktop','quality']) $(id).disabled = value;
  $('form').setAttribute('aria-busy', String(value));
  $('cancel').hidden = $('progress').hidden = !value;
  $('progress').removeAttribute('value');
  if (value) $('action').textContent = 'Preparing…';
  else $('action').textContent = desktop && !session ? 'Show command' : 'Download MP4';
}

const errors = {
  rate: 'Too many requests. Wait one minute and try again.',
  large: 'This video exceeds the browser size limit. Use Desktop for larger files.',
  streaming: 'YouTube offered streaming only for this video. Try Desktop for authorized downloads.',
  incompatible: 'This video’s tracks aren’t compatible with the browser. Try Desktop to save an MP4.',
  signin: 'YouTube requires sign-in for this request. For your own uploads, use YouTube Studio.',
  transfer: 'YouTube declined the file transfer. Try Desktop or use YouTube Studio for your own uploads.',
  service: 'The video service didn’t respond. Try again or use Desktop.',
  unavailable: 'YouTube didn’t provide a downloadable MP4 here. Check that the video is public or use Desktop.',
  interrupted: 'The transfer stopped before the file was complete. Try again or use Desktop.',
  connection: 'The desktop helper did not respond. Open the private link from its terminal and allow local access, or run the download command.',
  local: 'The desktop download failed. Check the terminal for details and confirm that yt-dlp and FFmpeg are installed.',
  occupied: 'The desktop helper is busy. Wait for the current video to finish.',
  expired: 'This desktop link has expired. Use the link from the current terminal session.',
  timeout: 'The request timed out. Try again or use Desktop.',
  network: 'Couldn’t reach the download service. Check your connection or use Desktop.',
};

async function browserSave(id, signal) {
  const response = await fetch('/api/youtube-download', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id }), signal, credentials: 'omit', redirect: 'error',
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    if (data.title) $('video-title').textContent = data.title;
    throw new Error(Object.hasOwn(errors, data.code) ? data.code : 'network');
  }
  const bytes = Number(response.headers.get('x-video-bytes'));
  const split = Number(response.headers.get('x-video-split'));
  const mime = split ? 'application/octet-stream' : 'video/mp4';
  if (!response.body || response.headers.get('content-type') !== mime ||
      !Number.isSafeInteger(split) || split < 0 || split >= bytes ||
      !Number.isSafeInteger(bytes) || bytes < 1 || bytes > 128 * 1024 * 1024) {
    await response.body?.cancel();
    throw new Error('unavailable');
  }
  const title = decodeURIComponent(response.headers.get('x-video-title') || '') || 'YouTube';
  $('video-title').textContent = title;
  $('action').textContent = 'Downloading…';
  const reader = response.body.getReader();
  const parts = split ? new Uint8Array(bytes) : [];
  let total = 0, last = -1;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > bytes) {
      await reader.cancel();
      throw new Error('interrupted');
    }
    if (split) parts.set(value, total - value.byteLength);
    else parts.push(value);
    const pct = Math.floor(total * 100 / bytes);
    if (last !== pct) {
      last = $('progress').value = pct;
      message('Downloading ' + (bytes / 1048576).toFixed(1) + ' MB · ' + pct + '%');
    }
  }
  signal.throwIfAborted();
  if (total !== bytes) throw new Error('interrupted');
  let file;
  if (split) {
    message('Joining video and audio…');
    try {
      const { joinTracks } = await import('./youtube-mux.js');
      file = joinTracks(parts, split);
    } catch {
      throw new Error('incompatible');
    }
  } else {
    file = new Blob(parts, { type: 'video/mp4' });
  }
  if (await file.slice(4, 8).text() !== 'ftyp') throw new Error('interrupted');
  signal.throwIfAborted();
  const safe = title.replace(/[\\/:*?"<>|\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, ' ').trim().slice(0, 100);
  fileUrl = URL.createObjectURL(file);
  $('save').download = (safe || 'YouTube') + ' [' + id + '].mp4';
  $('save').href = fileUrl;
  $('save').click();
  message('MP4 ready. Check your browser’s downloads.', 'done');
}

async function desktopSave(id, signal) {
  const url = 'http://127.0.0.1:51327/save/' + id + '/' + $('quality').value;
  const response = await fetch(url, {
    method: 'POST', headers: { 'X-JD-Session': session }, signal, credentials: 'omit', redirect: 'error',
  });
  if (response.status === 403) throw new Error('expired');
  if (response.status === 409) throw new Error('occupied');
  if (!response.ok || !response.body) throw new Error('connection');
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let pending = '', saved = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    const lines = (pending + value).split('\n');
    pending = lines.pop();
    for (const line of lines) {
      if (line === 'error') throw new Error('local');
      if (line === 'saved') saved = true;
      if (line === 'start') message('Checking available formats on your computer…');
      if (/^[\d.]+$/.test(line)) {
        const pct = Math.floor(Number(line));
        $('progress').value = pct;
        $('action').textContent = 'Downloading…';
        message('Downloading the current track · ' + pct + '%');
      }
    }
  }
  if (!saved) throw new Error('local');
  message('MP4 saved. Check your Downloads folder.', 'done');
}

$('form').addEventListener('submit', async event => {
  event.preventDefault();
  if (active) return;
  updateLink();
  if (!currentId) {
    input.setAttribute('aria-invalid', 'true');
    message('Paste a link to one YouTube video or Short, such as youtube.com/watch?v=…', 'error');
    input.focus();
    return;
  }
  if (desktop && !session) {
    $('one').scrollIntoView({ block: 'center' });
    $('one').querySelector('button').focus({ preventScroll: true });
    return;
  }
  busy(true);
  active = new AbortController();
  const timer = setTimeout(() => active?.abort('timeout'), desktop ? 3600000 : 210000);
  message(desktop ? 'Connecting to the desktop helper…' : 'Checking for an MP4 with sound…');
  try {
    await (desktop ? desktopSave : browserSave)(currentId, active.signal);
  } catch (e) {
    if (active.signal.reason === 'cancel') message('Download cancelled.');
    else {
      const code = active.signal.reason === 'timeout' ? 'timeout' : e.message;
      message(Object.hasOwn(errors, code) ? errors[code] : errors[desktop ? 'connection' : 'network'],
        desktop || code === 'rate' ? 'error' : 'blocked');
      if (desktop) $('setup').hidden = false;
    }
  } finally {
    clearTimeout(timer);
    active = null;
    busy(false);
    if (!$('feedback').hidden && $('feedback').getBoundingClientRect && $('feedback').getBoundingClientRect().bottom > window.innerHeight) {
      $('feedback').scrollIntoView({ block: 'nearest' });
    }
  }
});

$('thumb').onload = () => { $('thumb').hidden = $('thumb').naturalWidth <= 120; };
$('thumb').onerror = () => { $('thumb').hidden = true; };
input.addEventListener('input', updateLink);
$('quality').onchange = updateLink;
$('cancel').onclick = () => active?.abort('cancel');
$('clear').onclick = () => { input.value = ''; updateLink(); input.focus(); };
$('paste').onclick = async () => {
  try {
    const clipboard = await navigator.clipboard.readText();
    if (active || input.value) return;
    if (!parseVideo(clipboard)) throw new Error();
    input.value = clipboard.trim();
    updateLink();
  } catch {
    message('Paste a YouTube link directly into the field.', 'error');
  }
  input.focus();
};
$('web').onclick = () => mode(false);
$('desktop').onclick = $('switch').onclick = () => mode(true);
$('help').onclick = () => $('guide').showModal();
$('dismiss').onclick = () => $('guide').close();
$('platform').onchange = () => {
  const system = $('platform').value;
  $('linux').hidden = system !== 'linux';
  $('install-box').hidden = system === 'linux';
  $('install').textContent = system === 'windows'
    ? 'winget install -e --source winget --id yt-dlp.yt-dlp\nwinget install -e --source winget --id Gyan.FFmpeg\nwinget install -e --source winget --id DenoLand.Deno'
    : 'brew install yt-dlp ffmpeg deno';
};
for (const button of document.querySelectorAll('[data-copy]')) {
  button.onclick = async () => {
    const code = $(button.dataset.copy);
    try {
      await navigator.clipboard.writeText(code.textContent);
      button.textContent = 'Copied';
    } catch {
      const selection = window.getSelection();
      selection.selectAllChildren(code);
      button.textContent = 'Selected';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 1800);
  };
}
$('platform').value = /Mac/.test(navigator.platform) ? 'mac' : /Linux/.test(navigator.platform) ? 'linux' : 'windows';
$('platform').onchange();
mode(desktop);

// A pair of fine waveforms behind the play symbol.
for (let i = 0; i < 32; i++) {
  const t = i / 31;
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', 'M-10 ' + (65+125*t) + ' C210 ' + (300-250*t) + ' 335 ' + (-90+350*t) +
    ' 580 ' + (106+30*t) + ' S850 ' + (161-77*t) + ' 1040 ' + (83+67*t) +
    ' S1270 ' + (259-302*t) + ' 1450 ' + (98+99*t));
  path.setAttribute('opacity', String(.52 + .4 * Math.cos(t * 7)));
  $('threads').appendChild(path);
}
