// Optional local companion for https://digital.jamesrealty.uk/youtube-downloader
// Requires Deno 2, yt-dlp and FFmpeg. Run from a trusted directory with
// deno run --allow-net=127.0.0.1:51327 --allow-run=yt-dlp james-video-desktop.js
// Stop with Ctrl+C. There are no imports or persistent credentials.
const site = 'https://digital.jamesrealty.uk';
const host = '127.0.0.1:51327';
const session = crypto.randomUUID();
const headers = {
  'Access-Control-Allow-Origin': site,
  'Access-Control-Allow-Methods': 'POST',
  'Access-Control-Allow-Headers': 'X-JD-Session',
  'Access-Control-Allow-Private-Network': 'true',
  'Cache-Control': 'no-store',
};
let busy = false;

function run(id, quality, signal) {
  const args = [
    '--ignore-config', '--no-plugin-dirs', '--no-playlist', '--no-overwrites',
    '--match-filters', '!is_live & !is_upcoming',
    '--format', 'bv[ext=mp4]+ba[ext=m4a]/b[ext=mp4]',
    '--merge-output-format', 'mp4', '--paths', '~/Downloads',
    '--output', '%(title).140B [%(id)s].%(ext)s',
    '--print', 'after_move:JD_SAVED %(id)s', '--no-simulate', '--progress', '--newline',
    '--progress-template', 'download:JD_PROGRESS %(progress._percent_str)s',
  ];
  if (quality !== 'best') args.push('--format-sort', 'res:' + quality);
  args.push('--', 'https://www.youtube.com/watch?v=' + id);
  return new Deno.Command('yt-dlp', { args, stdin: 'null', stderr: 'inherit', stdout: 'piped', signal }).spawn();
}

async function handle(request) {
  const url = new URL(request.url);
  if (request.headers.get('host') !== host || request.headers.get('origin') !== site) {
    return new Response(null, { status: 403 });
  }
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  const match = /^\/save\/([\w-]{11})\/(best|2160|1080|720|480|360)$/.exec(url.pathname);
  if (request.method !== 'POST' || request.headers.get('x-jd-session') !== session || !match || url.search) {
    return new Response(null, { status: 403, headers });
  }
  if (busy) return new Response(null, { status: 409, headers });
  const job = new AbortController();
  const stop = () => job.abort();
  const timer = setTimeout(stop, 60 * 60 * 1000);
  request.signal.addEventListener('abort', stop, { once: true });
  busy = true;
  const stream = new ReadableStream({
    async start(controller) {
      const send = msg => {
        if (!job.signal.aborted) controller.enqueue(new TextEncoder().encode(msg + '\n'));
      };
      try {
        const child = run(match[1], match[2], job.signal);
        let saved = false, pending = '';
        send('start');
        for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
          const lines = (pending + chunk).split(/\r?\n/);
          pending = lines.pop().slice(-200);
          for (const line of lines) {
            if (line.trim() === 'JD_SAVED ' + match[1]) saved = true;
            const size = line.match(/^JD_PROGRESS\s+([\d.]+)%/);
            if (size) send(size[1]);
          }
        }
        const result = await child.status;
        send(result.success && saved ? 'saved' : 'error');
      } catch {
        send('error');
      } finally {
        clearTimeout(timer);
        request.signal.removeEventListener('abort', stop);
        busy = false;
        if (!job.signal.aborted) controller.close();
        else { try { controller.error(new Error('Stopped')); } catch {} }
      }
    },
    cancel: stop,
  });
  return new Response(stream, { headers: { ...headers, 'Content-Type': 'text/plain' } });
}

Deno.serve({
  hostname: '127.0.0.1', port: 51327,
  onListen() {
    console.log('Open this private link on this computer. Keep this window open and press Ctrl+C to stop.');
    console.log(site + '/youtube-downloader#desktop=' + session);
  },
}, handle);
