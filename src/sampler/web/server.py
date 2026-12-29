"""chop-ui: a local web app for digging through songs, editing chops and exporting MPC kits.

Runs on this computer only (127.0.0.1), or with --phone on the home network too, behind a PIN,
so a phone can use it. Songs live in the library folder; analysis runs one song at a time in the
background; kits are written to ~/Music/chops or a mounted drive, or downloaded to the phone as a zip.
"""

from __future__ import annotations

import argparse
import base64
import binascii
import glob
import io
import json
import os
import queue
import re
import secrets
import shutil
import socket
import sys
import tempfile
import threading
import time
import webbrowser
from collections import OrderedDict
from pathlib import Path

import numpy as np
import soundfile as sf
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi import Request
from fastapi.responses import FileResponse, JSONResponse, RedirectResponse, Response
from starlette.background import BackgroundTask
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field

from .. import chopper
from .. import midi
from .. import stretch as stretcher
from ..analysis import Track, _file_hash, analyze, is_cached
from ..audio import SR
from ..export import SOURCES, loop_edges, render_loop, slug, song_dir, source_of, title, write_sample
from ..finder import KINDS, TAG, auto_chops, bar_map, find, shown
from . import updater

AUDIO_EXT = {".mp3", ".wav", ".flac", ".m4a", ".aac", ".ogg", ".aiff", ".aif"}
STATIC = Path(__file__).parent / "static"


class Config:
    library = Path.home() / "Music" / "sample-test"
    cache = Path.home() / ".cache" / "sampler"
    out = Path.home() / "Music" / "chops"


cfg = Config()
app = FastAPI(title="chop.ai")


# ------------------------------------------------------------------ songs on disk

def _is_audio(p: Path) -> bool:
    return p.is_file() and p.suffix.lower() in AUDIO_EXT and not p.name.startswith(".")


def _song_path(name: str) -> Path:
    """A song's file from its name in the library: "2026-12-05/Song.mp3" (a song inside a date
    folder) or "Song.mp3" (a loose one). Nothing outside the library or deeper is allowed."""
    lib = cfg.library.resolve()
    p = (cfg.library / name).resolve()
    if not (p.parent == lib or p.parent.parent == lib) or not _is_audio(p):
        raise HTTPException(404, f"no song called {name!r} in the library")
    return p


def _name(p: Path) -> str:
    # resolve both: the library folder may be a link (e.g. to another drive)
    return p.resolve().relative_to(cfg.library.resolve()).as_posix()


def _file_loose_songs() -> None:
    """Songs put straight into the library folder go into the folder of the day they arrived,
    so the list stays sorted by date. A file with the same name already in that folder is left
    where it is."""
    for p in list(cfg.library.iterdir()):
        if not _is_audio(p) or any(j["state"] in ("queued", "running") for n, j in jobs.items() if n == p.name):
            continue
        day = time.strftime("%Y-%m-%d", time.localtime(p.stat().st_ctime))
        dest = cfg.library / day / p.name
        if dest.exists():
            continue
        dest.parent.mkdir(exist_ok=True)
        p.rename(dest)


def _songs() -> list[Path]:
    """Every song in the library, in its date folder (or loose), newest folder first."""
    if not cfg.library.is_dir():
        return []
    _file_loose_songs()
    lib = cfg.library.resolve()
    found = [p for p in lib.iterdir() if _is_audio(p)]
    for d in lib.iterdir():
        if d.is_dir() and not d.name.startswith("."):
            found += [p for p in d.iterdir() if _is_audio(p)]
    return sorted(found, key=lambda p: ("" if p.parent == lib else p.parent.name, p.name.lower()))


# ------------------------------------------------------------------ analysis jobs

jobs: dict[str, dict] = {}
job_queue: "queue.Queue[str]" = queue.Queue()
tracks: "OrderedDict[str, Track]" = OrderedDict()   # a couple of analysed songs kept in memory
tracks_lock = threading.Lock()


def _worker() -> None:
    while True:
        name = job_queue.get()
        job = jobs[name]
        job.update(state="running", stage="starting", fraction=0.0)

        def progress(stage: str, fraction: float) -> None:
            job.update(stage=stage, fraction=round(fraction, 3))

        try:
            t = analyze(_song_path(name), cfg.cache, progress)
            _remember(name, t)
            job.update(state="done", stage="done", fraction=1.0)
        except Exception as e:  # report it on the page, keep the worker alive
            job.update(state="error", stage=str(e))
        finally:
            job_queue.task_done()


threading.Thread(target=_worker, daemon=True).start()


def _remember(name: str, t: Track) -> None:
    with tracks_lock:
        tracks[name] = t
        tracks.move_to_end(name)
        while len(tracks) > 2:
            tracks.popitem(last=False)


def _track(name: str) -> Track:
    with tracks_lock:
        if name in tracks:
            tracks.move_to_end(name)
            return tracks[name]
    p = _song_path(name)
    if not is_cached(p, cfg.cache):
        raise HTTPException(409, "this song hasn't been analysed yet")
    t = analyze(p, cfg.cache)  # cached stems: a few seconds
    _remember(name, t)
    return t


# ------------------------------------------------------------------ API

@app.get("/api/songs")
def list_songs():
    out = []
    lib = cfg.library.resolve()
    for p in _songs():
        name = _name(p)
        job = jobs.get(name)
        state = job["state"] if job and job["state"] in ("queued", "running", "error") else (
            "ready" if is_cached(p, cfg.cache) else "new")
        out.append({"name": name, "folder": "" if p.parent == lib else p.parent.name,
                    "title": title(p.stem), "state": state,
                    "stage": job.get("stage") if job else None, "fraction": job.get("fraction") if job else None})
    return {"library": _home_label(cfg.library), "songs": out}


@app.post("/api/songs/upload")
async def upload(file: UploadFile = File(...)):
    name = Path(file.filename or "song").name
    if Path(name).suffix.lower() not in AUDIO_EXT:
        raise HTTPException(400, "that doesn't look like an audio file")
    data = await file.read()
    for p in _songs():   # the same song added on another day: don't keep two
        if p.stat().st_size == len(data) and p.read_bytes() == data:
            return {"name": _name(p), "existing": True}
    day = cfg.library / time.strftime("%Y-%m-%d")
    day.mkdir(parents=True, exist_ok=True)
    dest = day / name
    stem, ext, k = dest.stem, dest.suffix, 1
    while dest.exists():
        k += 1
        dest = day / f"{stem} ({k}){ext}"
    dest.write_bytes(data)
    return {"name": _name(dest)}


@app.post("/api/songs/{name:path}/analyze")
def start_analysis(name: str):
    _song_path(name)
    job = jobs.get(name)
    if job and job["state"] in ("queued", "running"):
        return job
    jobs[name] = {"state": "queued", "stage": "waiting", "fraction": 0.0}
    job_queue.put(name)
    return jobs[name]


@app.delete("/api/songs/{name:path}")
def delete_song(name: str):
    """Remove a song from the library: its file, and its analysis unless another copy of the
    same audio is still in the library. Exported kits are left alone."""
    p = _song_path(name)
    job = jobs.get(name)
    if job and job["state"] in ("queued", "running"):
        raise HTTPException(409, "this song is being analysed; delete it once that's done")
    key = _file_hash(p)
    p.unlink()
    jobs.pop(name, None)
    with tracks_lock:
        tracks.pop(name, None)
    if not any(_file_hash(q) == key for q in _songs()):
        shutil.rmtree(cfg.cache / key, ignore_errors=True)
    lib = cfg.library.resolve()
    if p.parent != lib and not any(p.parent.iterdir()):
        p.parent.rmdir()   # the day's folder is empty now
    return {"deleted": name}


def _peaks(t: Track, buckets: int = 2400) -> list[list[float]]:
    y = t.mix.mean(0)
    edges = np.linspace(0, len(y), buckets + 1).astype(int)
    lo = np.minimum.reduceat(y, edges[:-1])
    hi = np.maximum.reduceat(y, edges[:-1])
    return [[round(float(a), 3), round(float(b), 3)] for a, b in zip(lo, hi)]


PEAK_RATE = 600   # waveform detail for zooming in: min/max pairs per second


@app.get("/api/songs/{name:path}/peaks")
def song_peaks(name: str):
    """The song's waveform in detail, for drawing it zoomed in: PEAK_RATE (min, max) pairs a
    second, as signed bytes (-127..127), interleaved."""
    t = _track(name)
    y = t.mix.mean(0)
    step = SR // PEAK_RATE
    n = len(y) // step
    if n == 0:
        return Response(b"", media_type="application/octet-stream")
    blocks = y[: n * step].reshape(n, step)
    pairs = np.stack([blocks.min(1), blocks.max(1)], 1)
    data = np.clip(np.round(pairs * 127), -127, 127).astype(np.int8).tobytes()
    return Response(data, media_type="application/octet-stream",
                    headers={"Cache-Control": "max-age=3600", "X-Peak-Rate": str(SR / step)})


@app.get("/api/songs/{name:path}/audio")
def song_audio(name: str):
    return FileResponse(_song_path(name))


_stretched: "OrderedDict[tuple, tuple[np.ndarray, np.ndarray]]" = OrderedDict()
_stretched_lock = threading.Lock()


def _loop(t: Track, start: int, end: int, source: str, zero: bool, bpm: float = 0.0,
          smode: str = "stretch") -> tuple[np.ndarray, np.ndarray]:
    """render_loop, then at another tempo if bpm is given (0: as it is). Stretched loops are
    kept for a while: the page asks for the loop and its chops one after the other."""
    loop, beats = render_loop(t, start, end, source, zero)
    if not bpm:
        return loop, beats
    if smode not in ("stretch", "speed"):
        raise HTTPException(400, "smode is stretch or speed")
    k = (60.0 * (end - start) / (t.beats[end] - t.beats[start])) / bpm
    if not stretcher.K_MIN <= k <= stretcher.K_MAX:
        raise HTTPException(400, "a loop can be stretched to between half and twice its length")
    key = (str(t.path), start, end, source, zero, round(bpm, 3), smode)
    with _stretched_lock:
        if key in _stretched:
            _stretched.move_to_end(key)
            return _stretched[key]
    if smode == "speed":
        out = stretcher.speed(loop, k)
    else:
        out = stretcher.stretch(loop, k, chopper.onsets(loop.mean(0))[0])
    out = chopper.fade_tail(out)
    new_beats = np.round(beats * k).astype(int)
    new_beats[0], new_beats[-1] = 0, out.shape[1]
    with _stretched_lock:
        _stretched[key] = (out, new_beats)
        while len(_stretched) > 8:
            _stretched.popitem(last=False)
    return out, new_beats


def _check_span(t: Track, start: int, end: int, source: str) -> None:
    if not (0 <= start < end <= len(t.beats) - 1):
        raise HTTPException(400, "loop is outside the song")
    if source not in SOURCES:
        raise HTTPException(400, f"source must be one of {SOURCES}")


@app.get("/api/songs/{name:path}/loop.wav")
def loop_wav(name: str, start: int, end: int, source: str = "mix", zero: bool = False, bpm: float = 0.0,
             smode: str = "stretch"):
    t = _track(name)
    _check_span(t, start, end, source)
    loop, _ = _loop(t, start, end, source, zero, bpm, smode)
    buf = io.BytesIO()
    peak = float(np.abs(loop).max()) if loop.size else 0.0
    sf.write(buf, (loop * (0.999 / peak) if peak > 0.999 else loop).T, SR, format="WAV", subtype="FLOAT")
    return Response(buf.getvalue(), media_type="audio/wav", headers={"Cache-Control": "max-age=3600"})


@app.get("/api/songs/{name:path}/chops")
def chops(name: str, start: int, end: int, source: str = "mix", n: int = 16, mode: str = "grid",
          zero: bool = False, bpm: float = 0.0, smode: str = "stretch"):
    t = _track(name)
    _check_span(t, start, end, source)
    if not 1 <= n <= 64 or mode not in ("grid", "hits", "free"):
        raise HTTPException(400, "n is 1-64, mode is grid, hits or free")
    loop, beat_samples = _loop(t, start, end, source, zero, bpm, smode)
    regions = chopper.chop(loop, beat_samples, n, mode, zero)
    return {"cuts": [a for a, _ in regions], "length": int(loop.shape[1]),
            "offset": loop_edges(t, start, end, source, zero)[0],   # where the loop starts in the song
            "beats": [int(b) for b in beat_samples]}


@app.get("/api/songs/{name:path}")  # last: it would swallow /audio etc.
def song(name: str, top: int = 6):
    t = _track(name)
    picks = shown(find(t, KINDS, 8, 50), top)
    return {
        "name": name,
        "title": title(t.path.stem),
        "short": slug(t.path.stem),
        "duration": t.mix.shape[1] / SR,
        "key": t.key,
        "tempo": round(60 / float(np.median(np.diff(t.beats))), 1),
        "loop_bars": t.loop_bars,
        "beats": [round(float(b), 4) for b in t.beats],
        "downbeats": [int(i) for i in t.downbeat_idx],
        "bars": bar_map(t),
        "peaks": _peaks(t),
        "picks": [{
            "name": f"{TAG[p.kind]}{p.rank}", "kind": p.kind, "start": p.start, "end": p.end, "bars": p.bars,
            "source": source_of(p), "score": round(p.score, 2), "alone": round(p.exposure, 2),
            "chops": auto_chops(p.kind, p.n_beats), "repeats": p.repeats,
        } for p in picks],
        "sources": SOURCES,
    }


class NoteIn(BaseModel):
    t: float = Field(ge=0, le=1024)      # beats from the start (swing already in)
    pad: int = Field(ge=1, le=64)
    v: float = Field(ge=0, le=1)
    len: float = Field(gt=0, le=64)      # beats

    def hit(self) -> midi.Hit:
        return midi.Hit(self.t, self.pad, self.v, self.len)


class PatternIn(BaseModel):
    name: str = Field(pattern=r"^[A-H]$")
    bars: int = Field(ge=1, le=8)
    notes: list[NoteIn] = Field(max_length=4096)


class SampleIn(BaseModel):
    name: str = Field(pattern=r"^[A-Za-z0-9][A-Za-z0-9_-]{0,23}$")
    kind: str
    start: int
    end: int
    source: str
    cuts: list[int]
    tune: float = 0.0
    zero: bool = False   # "on 0": the loop's edges were moved to silence, so the cuts are relative to that
    bpm: float = 0.0     # the tempo to stretch it to (0: as it is)
    smode: str = "stretch"   # stretch (keeps the pitch) or speed (the pitch follows)
    length: int | None = None   # the loop's length the cuts were made on
    mono: bool = False   # sum left and right into a mono WAV (after the effects)
    audio: str | None = None   # the loop with effects printed, rendered by the page: base64 float32, one channel after another
    channels: int = 2
    patterns: list[PatternIn] = Field(default=[], max_length=8)   # the sequencer's, written as MIDI files


class ExportIn(BaseModel):
    song: str
    dest: str
    samples: list[SampleIn]
    bundle: str | None = None   # dest "download": the kits of one export, zipped for the phone after
    bpm: float = Field(default=90, ge=30, le=300)   # the sequencer's tempo, for the patterns' MIDI files
    chop_wavs: bool = False   # each chop as its own WAV too


def _home_label(p: Path) -> str:
    """A path as shown in the page: under the home folder it starts with ~."""
    try:
        rest = p.relative_to(Path.home())
    except ValueError:
        return str(p)
    return "~" if rest == Path(".") else "~" + os.sep + str(rest)


def _drives() -> list[tuple[str, Path]]:
    """Mounted drives a kit could go to, like the MPC's SD card or USB drive: (name, root)."""
    if os.name == "nt":
        import ctypes
        import string

        k32 = ctypes.windll.kernel32
        out = []
        mask = k32.GetLogicalDrives()
        for i, letter in enumerate(string.ascii_uppercase):
            root = f"{letter}:\\"
            if mask >> i & 1 and k32.GetDriveTypeW(root) == 2:   # DRIVE_REMOVABLE: SD cards, USB sticks
                buf = ctypes.create_unicode_buffer(261)
                k32.GetVolumeInformationW(root, buf, 261, None, None, None, None, 0)
                out.append((f"{buf.value or 'USB'} ({letter}:)", Path(root)))
        return out
    if sys.platform == "darwin":
        # everything mounted in /Volumes except the Mac's own disk (a link to /) and system ones
        vols = Path("/Volumes")
        return [(v.name, v) for v in sorted(vols.iterdir()) if not v.name.startswith(".") and v.resolve() != Path("/")
                and os.path.ismount(v) and not v.name.startswith("com.apple")] if vols.is_dir() else []
    user = os.environ.get("USER", "")
    out = []
    for media in (Path("/run/media") / user, Path("/media") / user):   # Fedora and others; Ubuntu
        if media.is_dir():
            out += [(m.name, m) for m in sorted(media.iterdir()) if os.path.ismount(m)]
    return out


def _destinations() -> list[dict]:
    out = str(cfg.out)
    dests = [{"label": _home_label(cfg.out), "path": out}]
    for name, root in _drives():
        if root.is_dir() and os.access(root, os.W_OK):
            dests.append({"label": f"{name} drive / Chops", "path": str(root / "Chops")})
    return dests


@app.get("/api/destinations")
def destinations(request: Request):
    here = _destinations()
    if not _local(request):   # on the phone: the kits come to it as a zip
        here.insert(0, {"label": "This phone (zip)", "path": DOWNLOAD})
    return here


def _printed(s: SampleIn, loop: np.ndarray) -> np.ndarray:
    """The loop with the page's effects printed in. It must be the same loop, frame for frame,
    or the chops wouldn't line up."""
    try:
        x = np.frombuffer(base64.b64decode(s.audio, validate=True), dtype="<f4")
    except (binascii.Error, ValueError):
        raise HTTPException(400, f"{s.name}: the effects audio is damaged")
    if s.channels != loop.shape[0] or x.size != loop.size:
        raise HTTPException(400, f"{s.name}: the effects audio doesn't match the loop; open the sample and keep it again")
    x = x.reshape(loop.shape).astype(np.float32)
    if not np.isfinite(x).all():
        raise HTTPException(400, f"{s.name}: the effects audio is damaged")
    return x


class TrackIn(BaseModel):
    name: str = Field(max_length=64)
    notes: list[NoteIn] = Field(max_length=20000)


class SongMidiIn(BaseModel):
    bpm: float = Field(ge=30, le=300)
    bars: int = Field(ge=1, le=256)
    tracks: list[TrackIn] = Field(max_length=64)


@app.post("/api/song.mid")
def song_mid(req: SongMidiIn):
    """The sequencer's song as a MIDI file, a track per kit, for the page to download."""
    data = midi.song_midi(req.bpm, req.bars, [(t.name, [n.hit() for n in t.notes]) for t in req.tracks])
    return Response(data, media_type="audio/midi")


@app.post("/api/export")
def export_kits(req: ExportIn):
    if req.dest == DOWNLOAD:
        root = _bundle_dir(req.bundle)
    elif req.dest in {d["path"] for d in _destinations()}:
        root = Path(req.dest)
    else:
        raise HTTPException(400, "unknown destination")
    t = _track(req.song)
    d = song_dir(root, t, fresh=False)
    short = slug(t.path.stem)
    written = []
    for s in req.samples:
        _check_span(t, s.start, s.end, s.source)
        if s.kind not in KINDS:
            raise HTTPException(400, f"kind must be one of {KINDS}")
        loop, _ = _loop(t, s.start, s.end, s.source, s.zero, s.bpm, s.smode)
        cut_frames = loop.shape[1]
        if s.audio is not None:
            loop = _printed(s, loop)
        if s.mono:
            loop = loop.mean(0, keepdims=True)
        n_frames = loop.shape[1]
        given = [int(c) for c in s.cuts]
        if s.length and s.length != cut_frames:
            # kept at another tempo (the project's has changed since): same spots, this length
            given = [round(c * cut_frames / s.length) for c in given]
            if s.zero:
                given = [chopper.quiet_point(loop, c, given[i - 1] + 1 if i else 0) for i, c in enumerate(given)]
        cuts = sorted({c for c in given if 0 <= c < n_frames} | {0})
        regions = list(zip(cuts, cuts[1:] + [n_frames]))
        bars = sum(1 for i in t.downbeat_idx if s.start <= i < s.end) or 1
        bpm = s.bpm or 60.0 * (s.end - s.start) / (t.beats[s.end] - t.beats[s.start])
        label = "mix" if s.source == "mix" else "stem"
        tune = f" {s.tune:+g}st" if s.tune else ""
        fx = (f" {s.smode}" if s.bpm else "") + (" fx" if s.audio is not None else "") + (" mono" if s.mono else "")
        folder = d / f"{s.name} {bars}bar {bpm:.0f}bpm {label}{tune}{fx}"
        for old in d.glob(f"{glob.escape(s.name)} *"):  # an earlier export of the same sample
            if old.is_dir():
                shutil.rmtree(old)
        write_sample(folder, f"{short}-{s.name}", loop, {len(regions): regions}, s.tune, req.chop_wavs)
        for pat in s.patterns:
            if pat.notes:
                data = midi.pattern_midi(f"{s.name} {pat.name}", req.bpm, pat.bars, [n.hit() for n in pat.notes])
                (folder / f"{short}-{s.name}-pattern-{pat.name}.mid").write_bytes(data)
        written.append(str(folder))
    return {"folder": str(d), "written": written}


# ------------------------------------------------------------------ the phone
# With --phone the app listens on the home network as well. This computer gets in as before;
# anything else has to give the PIN once, then carries a cookie. The PIN and the cookie's token
# are kept, so the phone stays signed in when chop.ai restarts.

DOWNLOAD = "download"
PHONE_FILE = Path.home() / ".config" / "chop" / "phone.json"
OPEN_PATHS = {"/pin.html", "/api/pin", "/style.css"}


class Phone:
    on = False
    pin = ""
    token = ""
    url = ""
    fails = 0
    locked_until = 0.0


phone = Phone()


def _local(request: Request) -> bool:
    host = request.client.host if request.client else ""
    return host in ("127.0.0.1", "::1", "::ffff:127.0.0.1", "testclient")


def _same(a: str, b: str) -> bool:
    return bool(b) and secrets.compare_digest(a.encode(), b.encode())


def _lan_ip() -> str:
    """This computer's address on the home network. Connecting a UDP socket sends nothing; it
    only makes the system pick the interface it would use."""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        try:
            s.connect(("10.255.255.255", 1))
            return s.getsockname()[0]
        except OSError:
            return socket.gethostbyname(socket.gethostname())


def phone_setup(port: int) -> None:
    try:
        saved = json.loads(PHONE_FILE.read_text())
    except (OSError, ValueError):
        saved = {}
    phone.pin = saved.get("pin") or f"{secrets.randbelow(10 ** 6):06d}"
    phone.token = saved.get("token") or secrets.token_urlsafe(32)
    if saved.get("pin") != phone.pin or saved.get("token") != phone.token:
        PHONE_FILE.parent.mkdir(parents=True, exist_ok=True)
        PHONE_FILE.write_text(json.dumps({"pin": phone.pin, "token": phone.token}))
        try:
            PHONE_FILE.chmod(0o600)
        except OSError:
            pass
    phone.url = f"http://{_lan_ip()}:{port}/"
    phone.on = True


class PinIn(BaseModel):
    pin: str


@app.post("/api/pin")
def check_pin(req: PinIn):
    now = time.time()
    if not phone.on:
        raise HTTPException(404, "phone access is off")
    if now < phone.locked_until:
        raise HTTPException(429, f"too many tries: wait {int(phone.locked_until - now) + 1} s")
    if not _same(req.pin.strip(), phone.pin):
        phone.fails += 1
        if phone.fails >= 5:
            phone.fails, phone.locked_until = 0, now + 60
        raise HTTPException(401, "wrong PIN")
    phone.fails = 0
    r = JSONResponse({"ok": True})
    r.set_cookie("chop_phone", phone.token, max_age=365 * 86400, httponly=True, samesite="lax")
    return r


@app.get("/api/phone")
def phone_status(request: Request):
    """For the page: is phone access on, and (on this computer only) where and with what PIN."""
    if not _local(request):
        return {"on": phone.on, "remote": True}
    return {"on": phone.on, "remote": False, "url": phone.url, "pin": phone.pin}


def _bundle_dir(bundle: str | None, create: bool = True) -> Path:
    if not bundle or not re.fullmatch(r"[0-9a-f]{16,64}", bundle):
        raise HTTPException(400, "bad download id")
    root = Path(tempfile.gettempdir()) / "chop-downloads"
    if root.is_dir():   # leftovers of downloads that never finished
        for old in root.iterdir():
            if time.time() - old.stat().st_mtime > 3600:
                shutil.rmtree(old, ignore_errors=True)
    d = root / bundle
    if create:
        d.mkdir(parents=True, exist_ok=True)
    return d


@app.get("/api/download/{bundle}")
def download(bundle: str):
    d = _bundle_dir(bundle, create=False)
    if not d.is_dir() or not any(d.iterdir()):
        raise HTTPException(404, "nothing to download")
    z = shutil.make_archive(str(d), "zip", root_dir=d)
    shutil.rmtree(d, ignore_errors=True)
    name = time.strftime("chop kits %Y-%m-%d %H%M.zip")
    return FileResponse(z, media_type="application/zip", filename=name,
                        background=BackgroundTask(lambda: os.remove(z)))


# ------------------------------------------------------------------ updates (the Windows and Mac apps)

@app.get("/api/update")
def update_status():
    return updater.status()


@app.post("/api/update/download")
def update_download():
    try:
        updater.download()
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    return updater.status()


@app.post("/api/update/restart")
def update_restart(force: bool = False):
    if not force and any(j["state"] in ("queued", "running") for j in jobs.values()):
        raise HTTPException(409, "a song is being analysed; restarting now would stop it")
    try:
        updater.restart()
    except RuntimeError as e:
        raise HTTPException(409, str(e))
    return {"restarting": True}


@app.middleware("http")
async def no_stale_pages(request, call_next):
    """The page's own files change whenever chop is updated: make the browser check for a new
    copy on every load instead of running an old one from its cache."""
    response = await call_next(request)
    if not request.url.path.startswith("/api/"):
        response.headers["Cache-Control"] = "no-cache"
    return response


@app.middleware("http")
async def phone_gate(request, call_next):
    """This computer always gets in. Anything else needs phone access on and the PIN's cookie."""
    path = request.url.path
    if _local(request) or (phone.on and (path in OPEN_PATHS or
                                         _same(request.cookies.get("chop_phone", ""), phone.token))):
        return await call_next(request)
    if not phone.on:
        return Response("not allowed", status_code=403)
    if path.startswith("/api/"):
        return JSONResponse({"detail": "enter the PIN"}, status_code=401)
    return RedirectResponse("/pin.html")


app.mount("/", StaticFiles(directory=STATIC, html=True), name="static")


def main() -> None:
    ap = argparse.ArgumentParser(prog="chop-ui", description="Web interface for chop")
    ap.add_argument("--library", type=Path, default=cfg.library, help="folder of songs (default ~/Music/sample-test)")
    ap.add_argument("--out", type=Path, default=cfg.out, help="where kits go (default ~/Music/chops)")
    ap.add_argument("--port", type=int, default=8765)
    ap.add_argument("--no-browser", action="store_true", help="don't open a browser tab")
    ap.add_argument("--no-update-check", action="store_true", help="don't look for a newer chop.ai (the Windows and Mac apps)")
    ap.add_argument("--phone", action="store_true", default=os.environ.get("CHOP_PHONE") == "1",
                    help="let a phone on the home network use it too, with a PIN")
    ap.add_argument("--after-update", type=int, help=argparse.SUPPRESS)   # pid of the app this one replaces
    args = ap.parse_args()
    if args.no_update_check:
        updater.disabled = True
    if args.after_update:
        updater.wait_for_exit(args.after_update)
    cfg.library, cfg.out = args.library.expanduser(), args.out.expanduser()
    os.environ.setdefault("HF_HUB_VERBOSITY", "error")
    os.environ.setdefault("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")

    import uvicorn

    url = f"http://127.0.0.1:{args.port}/"
    with socket.socket() as probe:
        if probe.connect_ex(("127.0.0.1", args.port)) == 0:
            # already running (opened twice): show that one instead of failing
            print(f"chop.ai is already running on {url}")
            if not args.no_browser:
                webbrowser.open(url)
            return
    if not args.no_browser:
        threading.Thread(target=lambda: (time.sleep(1.2), webbrowser.open(url)), daemon=True).start()
    updater.start()
    version = f" {updater.current()}" if updater.current() else ""
    print(f"chop.ai{version} on {url}  (library: {cfg.library})")
    if args.phone:
        phone_setup(args.port)
        print(f"on your phone: {phone.url}  PIN {phone.pin}  (same Wi-Fi)")
    uvicorn.run(app, host="0.0.0.0" if args.phone else "127.0.0.1", port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
