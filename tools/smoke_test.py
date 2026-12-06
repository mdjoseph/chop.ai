"""End-to-end check of a built app (packaging/chop.spec): start it, upload a short made-up
song, analyse it, chop a pick and export a kit, all through the web API like the page does.
Standard library only, so it runs with any Python next to the built file.

usage: python tools/smoke_test.py PATH_TO_APP WORK_DIR [--port 8790]
"""

from __future__ import annotations

import json
import math
import random
import struct
import subprocess
import sys
import time
import urllib.parse
import urllib.request
import uuid
import wave
from pathlib import Path

SR = 44100


def make_song(path: Path, bpm: float = 96.0, bars: int = 24) -> None:
    """Kick, snare and hats with a bass line and a few chords: enough for the finder to work on."""
    rng = random.Random(1)
    beat = 60 / bpm
    n = int(bars * 4 * beat * SR)
    left = [0.0] * n

    def add(start: float, dur: float, f) -> None:
        a = int(start * SR)
        for i in range(min(int(dur * SR), n - a)):
            left[a + i] += f(i / SR)

    for b in range(bars * 4):
        t = b * beat
        if b % 2 == 0:
            add(t, 0.25, lambda x: 0.8 * math.sin(2 * math.pi * (50 + 90 * math.exp(-x * 30)) * x) * math.exp(-x * 12))
        else:
            add(t, 0.2, lambda x: 0.4 * (rng.random() * 2 - 1) * math.exp(-x * 25))
        for h in (0, 0.5):
            add(t + h * beat, 0.05, lambda x: 0.12 * (rng.random() * 2 - 1) * math.exp(-x * 80))
        root = [55.0, 55.0, 73.4, 65.4][(b // 4) % 4]
        if b >= 16:  # the bass comes in after four bars of drums alone
            add(t, beat * 0.9, lambda x, f=root: 0.35 * math.sin(2 * math.pi * f * x) * math.exp(-x * 2))
        if b >= 48 and b % 4 == 0:
            for k in (2, 2.5, 3):
                add(t, beat * 3.8, lambda x, f=root * k: 0.08 * math.sin(2 * math.pi * f * x) * math.exp(-x))
    peak = max(abs(v) for v in left) or 1
    with wave.open(str(path), "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(b"".join(struct.pack("<hh", s, s) for s in (int(v / peak * 0.9 * 32767) for v in left)))


def call(base: str, path: str, data: bytes | None = None, headers: dict | None = None, timeout: float = 60):
    req = urllib.request.Request(base + path, data=data, headers=headers or {})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        body = r.read()
        return json.loads(body) if r.headers.get_content_type() == "application/json" else body


def main() -> int:
    app, work = Path(sys.argv[1]).resolve(), Path(sys.argv[2]).resolve()
    port = int(sys.argv[sys.argv.index("--port") + 1]) if "--port" in sys.argv else 8790
    base = f"http://127.0.0.1:{port}"
    lib, out = work / "library", work / "kits"
    lib.mkdir(parents=True, exist_ok=True)
    song = work / "Test Groove.wav"
    make_song(song)
    t0 = time.time()
    proc = subprocess.Popen([str(app), "--no-browser", "--port", str(port), "--library", str(lib), "--out", str(out)])
    try:
        for _ in range(240):   # a one-file app unpacks itself first
            try:
                call(base, "/api/songs")
                break
            except OSError:
                if proc.poll() is not None:
                    raise SystemExit(f"FAIL: the app exited with code {proc.returncode}")
                time.sleep(1)
        else:
            raise SystemExit("FAIL: the app didn't start within 4 minutes")
        print(f"started in {time.time() - t0:.0f}s", flush=True)

        page = call(base, "/")
        assert b"chop" in page, "the page didn't load"
        boundary = uuid.uuid4().hex
        body = (f"--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"{song.name}\"\r\n"
                f"Content-Type: audio/wav\r\n\r\n").encode() + song.read_bytes() + f"\r\n--{boundary}--\r\n".encode()
        name = call(base, "/api/songs/upload", body, {"Content-Type": f"multipart/form-data; boundary={boundary}"})["name"]
        print("uploaded", name, flush=True)
        q = urllib.parse.quote(name)
        call(base, f"/api/songs/{q}/analyze", b"")
        t1 = time.time()
        while True:
            s = next(x for x in call(base, "/api/songs")["songs"] if x["name"] == name)
            if s["state"] == "ready":
                break
            if s["state"] == "error":
                raise SystemExit(f"FAIL: analysis failed: {s}")
            if time.time() - t1 > 1800:
                raise SystemExit("FAIL: analysis took over 30 minutes")
            time.sleep(5)
        print(f"analysed in {time.time() - t1:.0f}s", flush=True)

        d = call(base, f"/api/songs/{q}", timeout=300)
        assert d["picks"], "the finder found nothing"
        print("picks:", " ".join(p["name"] for p in d["picks"]), flush=True)
        p = d["picks"][0]
        args = urllib.parse.urlencode(dict(start=p["start"], end=p["end"], source=p["source"], n=8, mode="hits", zero=1))
        chops = call(base, f"/api/songs/{q}/chops?{args}")
        wav = call(base, f"/api/songs/{q}/loop.wav?{args}")
        assert wav[:4] == b"RIFF" and len(chops["cuts"]) >= 2, "no loop or chops"
        dest = call(base, "/api/destinations")[0]["path"]
        sample = dict(name=p["name"], kind=p["kind"], start=p["start"], end=p["end"], source=p["source"],
                      cuts=chops["cuts"], zero=True)
        r = call(base, "/api/export", json.dumps({"song": name, "dest": dest, "samples": [sample]}).encode(),
                 {"Content-Type": "application/json"})
        folder = Path(r["written"][0])
        files = sorted(f.name for f in folder.iterdir())
        assert any(f.endswith(".wav") for f in files) and any(f.endswith(".xpm") for f in files), files
        print("exported", folder.name, files, flush=True)
        print(f"PASS in {time.time() - t0:.0f}s")
        return 0
    finally:
        proc.terminate()
        try:
            proc.wait(20)
        except subprocess.TimeoutExpired:
            proc.kill()


if __name__ == "__main__":
    raise SystemExit(main())
