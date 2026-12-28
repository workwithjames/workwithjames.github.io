"""Use generated tracks by default. --live checks a public downloader test clip."""
import functools
import http.server
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import urllib.request

helper = Path(__file__).resolve().parents[1] / "digital" / "james-video-desktop.js"
live = sys.argv[1:] == ["--live"]
test_id = "DTi8wZ1a1TA" if live else "A_0-1234567"

with tempfile.TemporaryDirectory() as work:
    root = Path(work)
    if live:
        print("Checking the 10-second youtube-dl sample without credentials or stored cookies.", flush=True)
        env = dict(os.environ, HOME=work)
    else:
        handler = functools.partial(http.server.SimpleHTTPRequestHandler, directory=work)
        server = http.server.ThreadingHTTPServer(("127.0.0.1", 0), handler)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        origin = "http://127.0.0.1:" + str(server.server_port)
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=480x270:rate=24",
                        "-t", "1.5", "-c:v", "libx264", str(root / "v.mp4")], check=True)
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=44100",
                        "-t", "1.5", "-c:a", "aac", str(root / "a.m4a")], check=True)
        source = {
            "id": test_id, "title": "Local fixture", "extractor": "generic", "extractor_key": "Generic",
            "webpage_url": origin, "live_status": "not_live", "is_live": False,
            "formats": [
                {"format_id": "v", "url": origin + "/v.mp4", "ext": "mp4", "height": 270,
                 "acodec": "none", "vcodec": "avc1"},
                {"format_id": "a", "url": origin + "/a.m4a", "ext": "m4a", "acodec": "mp4a", "vcodec": "none"},
            ],
        }
        (root / "media.json").write_text(json.dumps(source))
        # Verify the exact watch URL and replace only the remote metadata lookup.
        # All other arguments, downloads and merging go through real yt-dlp.
        shim = root / "yt-dlp"
        shim.write_text("""#!/usr/bin/env python3
import os, sys
assert sys.argv[-2:] == ['--', 'https://www.youtube.com/watch?v=A_0-1234567']
binary = os.environ['REAL_YT']
os.execv(binary, [binary, *sys.argv[1:-2], '--load-info-json', 'media.json'])
""")
        shim.chmod(0o700)
        env = dict(os.environ, HOME=work, REAL_YT=shutil.which("yt-dlp"), PATH=work + os.pathsep + os.environ["PATH"])
    process = subprocess.Popen(
        ["deno", "run", "--allow-net=127.0.0.1:51327", "--allow-run=yt-dlp", str(helper)],
        env=env, cwd=work, stdout=subprocess.PIPE, text=True,
    )
    try:
        process.stdout.readline()
        token = process.stdout.readline().strip().split("#desktop=")[1]
        request = urllib.request.Request(
            "http://127.0.0.1:51327/save/" + test_id + "/1080", method="POST",
            headers={"Origin": "https://digital.jamesrealty.uk", "X-JD-Session": token},
        )
        with urllib.request.urlopen(request, timeout=60) as response:
            events = response.read().decode().splitlines()
        assert events[0] == "start" and events[-1] == "saved", events
        output, = (root / "Downloads").glob("*.mp4")
        streams = subprocess.check_output(["ffprobe", "-v", "error", "-show_entries", "stream=codec_type",
                                           "-of", "csv=p=0", str(output)], text=True)
        assert sorted(streams.splitlines()) == ["audio", "video"]
        print("Desktop download passed with real audio and video tracks.")
    finally:
        process.terminate()
        process.wait(timeout=10)
        if not live:
            server.shutdown()
