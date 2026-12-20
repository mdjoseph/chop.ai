"""Turn a song into stems, a beat grid, and per-beat measurements the finder can score."""

from __future__ import annotations

import hashlib
import json
import sys
from dataclasses import dataclass, field
from pathlib import Path

import librosa
import numpy as np
import soxr

from . import audio
from .attacks import AttackFinder
from .audio import SR

DEMUCS_MODEL = "htdemucs_6s"
RAW_STEMS = ["drums", "bass", "other", "vocals", "guitar", "piano"]
# What the finder works with. "melody" is every pitched instrument that isn't bass or voice.
GROUPS = {
    "drums": ["drums"],
    "bass": ["bass"],
    "vocals": ["vocals"],
    "melody": ["other", "guitar", "piano"],
}

ASR = 22050  # analysis sample rate
HOP = 512    # analysis hop (~23 ms)


def log(msg: str) -> None:
    print(msg, file=sys.stderr, flush=True)


@dataclass
class Track:
    path: Path
    mix: np.ndarray                      # (2, n) at SR
    stems: dict[str, np.ndarray]         # group -> (2, n) at SR
    beats: np.ndarray                    # refined beat times, seconds
    downbeat_idx: np.ndarray             # indices into beats that are bar starts
    # per-beat measurements, one row per beat interval (len(beats) - 1 rows)
    energy: dict[str, np.ndarray] = field(default_factory=dict)
    features: dict[str, np.ndarray] = field(default_factory=dict)
    onsets_per_beat: dict[str, np.ndarray] = field(default_factory=dict)
    key: str = "?"
    loop_file: bool = False              # the whole file is one loop (see loop_grid)
    loop_bars: int = 0                   # the whole song is one loop this many bars long, played
    loop_start: int = 0                  # over and over, first from this beat (see song_loop_grid)

    @property
    def n_intervals(self) -> int:
        return len(self.beats) - 1


# ---------------------------------------------------------------- caching

_hash_memo: dict[tuple[str, int, int], str] = {}


def _file_hash(path: Path) -> str:
    """Content hash, the cache key for a song. Remembered per (path, size, modified time) so a
    library listing doesn't re-read every file."""
    st = path.stat()
    key = (str(path.resolve()), st.st_size, st.st_mtime_ns)
    if key not in _hash_memo:
        _hash_memo[key] = _compute_hash(path)
    return _hash_memo[key]


def _compute_hash(path: Path) -> str:
    h = hashlib.sha1()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()[:16]


def _separate(mix: np.ndarray, progress=None) -> dict[str, np.ndarray]:
    import torch
    from demucs.api import Separator

    log(f"  separating stems with {DEMUCS_MODEL} (CPU, ~1-3 min per song)...")

    def report(d: dict) -> None:
        if progress and d.get("state") == "end" and d.get("audio_length"):
            done = d["model_idx_in_bag"] + (d["segment_offset"] + 1) / d["audio_length"]
            progress("separating", min(done / max(d.get("models", 1), 1), 1.0))

    sep = Separator(model=DEMUCS_MODEL, device="cpu", progress=progress is None, callback=report)
    # Demucs shifts the audio by a random amount before separating (it sounds a little better).
    # A fixed seed makes that shift the same every time, so a song always gives the same stems
    # and the same picks; without it, borderline bars can come out differently on each run.
    import random

    state = random.getstate()
    random.seed(0)
    try:
        _, out = sep.separate_tensor(torch.from_numpy(mix), SR)
    finally:
        random.setstate(state)
    return {name: t.numpy().astype(np.float32) for name, t in out.items()}


def _track_beats(mix: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    from beat_this.inference import Audio2Beats

    log("  finding beats and bar lines...")
    a2b = Audio2Beats(checkpoint_path="final0", device="cpu", dbn=False)
    beats, downbeats = a2b(mix.T, SR)
    return np.asarray(beats, dtype=float), np.asarray(downbeats, dtype=float)


def is_cached(path: Path, cache_root: Path) -> bool:
    cdir = cache_root / _file_hash(path)
    return all((cdir / f"{s}.flac").exists() for s in RAW_STEMS) and (cdir / "beats.json").exists()


def _load_or_compute(path: Path, cache_root: Path, progress=None) -> tuple[np.ndarray, dict, np.ndarray, np.ndarray]:
    if progress:
        progress("loading", 0.0)
    mix = audio.load(path)
    cdir = cache_root / _file_hash(path)
    cdir.mkdir(parents=True, exist_ok=True)

    stem_files = {s: cdir / f"{s}.flac" for s in RAW_STEMS}
    gain_file = cdir / "stem_gains.json"
    if all(f.exists() for f in stem_files.values()):
        log("  stems: cached")
        raw = {s: audio.read_cached(f) for s, f in stem_files.items()}
        # a stem that peaked over full scale was stored turned down: put it back where it was,
        # so a cached run measures the same levels as the first run
        if gain_file.exists():
            gains = json.loads(gain_file.read_text())
            raw = {s: x / gains.get(s, 1.0) for s, x in raw.items()}
    else:
        raw = _separate(mix, progress)
        gains = {}
        for s, f in stem_files.items():
            peak = float(np.abs(raw[s]).max()) if raw[s].size else 0.0
            gains[s] = 0.999 / peak if peak > 0.999 else 1.0
            audio.write(f, raw[s] * gains[s], subtype="PCM_16")
        gain_file.write_text(json.dumps(gains))

    beat_file = cdir / "beats.json"
    if beat_file.exists():
        d = json.loads(beat_file.read_text())
        beats, downbeats = np.array(d["beats"]), np.array(d["downbeats"])
    else:
        if progress:
            progress("finding beats", 0.0)
        beats, downbeats = _track_beats(mix)
        beat_file.write_text(json.dumps({"beats": beats.tolist(), "downbeats": downbeats.tolist()}))

    # cached stems were written at 16 bit; lengths can differ by a few samples
    n = mix.shape[1]
    raw = {s: _fit(x, n) for s, x in raw.items()}
    return mix, raw, beats, downbeats


def _fit(x: np.ndarray, n: int) -> np.ndarray:
    if x.shape[1] >= n:
        return x[:, :n]
    return np.pad(x, ((0, 0), (0, n - x.shape[1])))


# ---------------------------------------------------------------- beat refinement

def refine_beats(beats: np.ndarray, mix: np.ndarray) -> np.ndarray:
    """beat_this reports beats on a 20 ms grid. Move each one onto the attack it belongs to,
    so loops start exactly on the hit instead of up to 10 ms early or late."""
    finder = AttackFinder(mix.mean(0))
    reach = int(0.025 * SR)  # the model is within one 20 ms frame
    out = beats.copy()
    snapped = np.zeros(len(beats), bool)
    for i, t in enumerate(beats):
        a = finder.near(int(round(t * SR)), reach)
        if a is None:
            continue  # no clear attack (pad, soft swell, rest)
        out[i] = a / SR
        snapped[i] = True
    # A beat with nothing on it sits between its neighbours: tempo is steady over a couple of
    # beats, so interpolating from snapped neighbours beats the model's 20 ms guess.
    idx = np.where(snapped)[0]
    for i in np.where(~snapped)[0]:
        left, right = idx[idx < i], idx[idx > i]
        if len(left) and len(right) and i - left[-1] <= 2 and right[0] - i <= 2:
            j, k = left[-1], right[0]
            out[i] = out[j] + (out[k] - out[j]) * (i - j) / (k - j)
    return out


# ---------------------------------------------------------------- bar lines

FOLD_ABOVE_BPM = 150  # boom-bap counts 75-110: anything faster is read at half-time
LEAD_IN_BARS = False  # count whole bars before the first bar line the beat model found


def _kick_strength(drums: np.ndarray, beats: np.ndarray) -> np.ndarray:
    from scipy.signal import butter, sosfiltfilt

    sos = butter(4, 120, btype="lowpass", fs=SR, output="sos")
    y = sosfiltfilt(sos, drums.mean(0).astype(np.float64)) ** 2
    cs = np.concatenate([[0.0], np.cumsum(y)])
    a = np.clip((beats * SR).astype(int), 0, len(y))
    b = np.clip(a + int(0.08 * SR), 0, len(y))
    return cs[b] - cs[a]


def _mode(x: np.ndarray, default: int) -> int:
    return int(np.bincount(x).argmax()) if len(x) else default


def fix_bars(beats: np.ndarray, downbeats: np.ndarray, drums: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
    """Clean up the beat model's bar lines: fold double-time down to half-time, and drop the
    extra bar lines it sometimes puts every 2 beats, so every bar has the song's real length.
    Returns (beats, downbeat indices into beats)."""
    idx = np.unique([int(np.argmin(np.abs(beats - d))) for d in downbeats]).astype(int)

    if 60 / np.median(np.diff(beats)) > FOLD_ABOVE_BPM:
        phase = _mode(idx % 2, 0)
        beats = beats[phase::2]
        idx = np.unique((idx[idx % 2 == phase] - phase) // 2)

    if len(idx) < 2:
        return beats, np.arange(0, len(beats), 4)

    lens = np.diff(idx)
    m = _mode(lens[lens >= 3], 4)  # beats per bar, from the bars that look like whole bars
    anchors = idx[:-1][lens == m]
    if len(anchors):
        # keep the bar lines that sit a whole number of bars from the nearest trusted one
        near = anchors[np.abs(anchors[None, :] - idx[:, None]).argmin(1)]
        kept = idx[(idx - near) % m == 0]
    else:
        # no bar is trusted: take the m-beat grid that matches the most bar lines, and on a
        # tie the one that lands on the hardest kicks
        kick = _kick_strength(drums, beats)
        scores = [(np.sum(idx % m == p), kick[p::m].mean()) for p in range(m)]
        p = max(range(m), key=lambda q: scores[q])
        kept = idx[idx % m == p]
    if not len(kept):
        return beats, np.arange(0, len(beats), m)

    # fill bar lines the model missed
    out = [int(kept[0])]
    for b in kept[1:]:
        while b - out[-1] >= m + max(m // 2, 1):
            out.append(out[-1] + m)
        if b - out[-1] >= max(m - 1, 2):
            out.append(int(b))
    while out[-1] + m < len(beats):
        out.append(out[-1] + m)
    if LEAD_IN_BARS:
        # an intro the model didn't put bar lines on: whole bars of beats before the first one
        while out[0] - m >= 0:
            out.insert(0, out[0] - m)
    return beats, np.array(out)


LOOP_FILE_MAX = 30.0   # seconds: a file this short that's a whole number of bars is one loop
LOOP_BARS_FIT = 0.06   # ...within this much of a whole number of bars at its tempo


def loop_grid(mix: np.ndarray, beats: np.ndarray, cdir: Path) -> np.ndarray | None:
    """A short file bounced to whole bars (a loop from a pack, a bounce of 2 or 4 bars): an
    exact beat grid over the whole file, so the loop is the file, start to end. None if the
    file is longer, or isn't a whole number of bars at any tempo near the one it has.
    The beat model needs a few bars to go on; for a loop shorter than that, it hears the loop
    played round a few times (kept in loop.json)."""
    dur = mix.shape[1] / SR
    if dur > LOOP_FILE_MAX:
        return None
    if len(beats) >= 6:
        beat = float(np.median(np.diff(beats)))
    else:
        f = cdir / "loop.json"
        if f.exists():
            beat = json.loads(f.read_text())["beat"]
        else:
            reps = int(np.ceil(16.0 / dur)) + 1
            round_beats, _ = _track_beats(np.tile(mix, (1, reps)))
            if len(round_beats) < 6:
                return None
            beat = float(np.median(np.diff(round_beats)))
            f.write_text(json.dumps({"beat": beat}))
    best = None
    for k in (1.0, 2.0, 0.5):   # the tempo the model heard first, then double and half time
        bpm = 60 / (beat * k)
        if not 55 <= bpm <= FOLD_ABOVE_BPM:
            continue
        bars = dur / (4 * beat * k)
        n = int(round(bars))
        off = abs(bars / n - 1) if n >= 1 else 1.0
        if off <= LOOP_BARS_FIT and (best is None or off < best[0] - 0.01):
            best = (off, n)
    if best is None:
        return None
    return np.linspace(0.0, dur, 4 * best[1] + 1)


LOOP_BED = ("drums", "bass", "melody")   # what a loop is made of; a voice rides over it
LOOP_SONG_MAX = 8        # bars
LOOP_SONG_REPEATS = 3    # it has to come round at least this many times
LOOP_SONG_SAME = 0.80    # the sound one loop later this alike (0..1, frame by frame)...
LOOP_SONG_COVER = 0.70   # ...over this share of the song, and the song is one loop
LOOP_HOP = 256


def _bed_frames(stems: dict) -> np.ndarray:
    """What the music under any voice does, frame by frame (~12 ms): its notes (chroma) and
    its hits in three bands, each normalised, as unit vectors (d, T)."""
    y = soxr.resample(sum(stems[g] for g in LOOP_BED).mean(0), SR, ASR).astype(np.float32)
    chroma = librosa.feature.chroma_stft(y=y, sr=ASR, hop_length=LOOP_HOP, tuning=0.0)
    hits = librosa.onset.onset_strength_multi(y=y, sr=ASR, hop_length=LOOP_HOP, channels=[0, 8, 40, 128])
    n = min(chroma.shape[1], hits.shape[1])
    X = np.vstack([chroma[:, :n], 2.0 * np.log1p(hits[:, :n])])
    X = (X - X.mean(1, keepdims=True)) / (X.std(1, keepdims=True) + 1e-9)
    return X / (np.linalg.norm(X, axis=0, keepdims=True) + 1e-9)


def song_loop_grid(stems: dict, beats: np.ndarray, db_idx: np.ndarray, dur: float):
    """A song that's one loop played over and over (a beat tape track, a library loop record):
    (an exact beat grid, its bar lines, the loop's length in bars), else None.
    The loop is heard straight from the sound: the music under any voice sounds the same one
    loop later through most of the song. Its period is measured to the millisecond, and the grid
    is laid at the loop's own steady tempo, so every bar lines up with the loop and the loop
    plays round seamlessly. A band that drifts, or a song of different sections, fails."""
    if len(beats) < 9:
        return None
    U = _bed_frames(stems)
    T = U.shape[1]
    fps = ASR / LOOP_HOP
    bar_f = 4 * float(np.median(np.diff(beats))) * fps

    def sim(lag: int) -> float:
        return float(np.mean(np.sum(U[:, :-lag] * U[:, lag:], 0)))

    found = []
    for L in range(1, LOOP_SONG_MAX + 1):
        if T < LOOP_SONG_REPEATS * L * bar_f:
            break
        lags = np.arange(int(L * bar_f * 0.94), int(L * bar_f * 1.06) + 2)
        c = np.array([sim(int(g)) for g in lags])
        i = int(np.argmax(c))
        found.append((L, c[i], lags, c, i))
    if not found:
        return None
    best = max(f[1] for f in found)
    if best < LOOP_SONG_SAME:
        return None
    # the shortest that's nearly as good: an 8-bar loop that's a 4-bar one twice is the 4. (Not
    # closer: a loop that isn't a whole number of frames long loses a little at one length.)
    L, _, lags, c, i = next(f for f in found if f[1] >= best - 0.08)

    def peak(lag0: float) -> float:
        """The best lag near lag0, to a fraction of a frame (the peak's parabola)."""
        gs = np.arange(int(lag0) - 3, int(lag0) + 5)
        cs = np.array([sim(int(g)) for g in gs])
        j = int(np.argmax(cs))
        out = float(gs[j])
        if 0 < j < len(cs) - 1:
            a, b, d = cs[j - 1], cs[j], cs[j + 1]
            if a - 2 * b + d < 0:
                out += 0.5 * (a - d) / (a - 2 * b + d)
        return out

    # measured once round, then over as many times round as half the song: the error of a
    # fraction of a frame is shared out over them all
    lag = peak(float(lags[i]))
    m = max(1, int(T / lag) // 2)
    if m > 1:
        lag = peak(m * lag) / m
    # how much of the song is the loop: frames like the same moment one loop before or after
    g = int(round(lag))
    fwd = np.sum(U[:, :-g] * U[:, g:], 0)
    s = np.full(T, -1.0)
    s[:-g] = fwd
    s[g:] = np.maximum(s[g:], fwd)
    k = max(1, int(bar_f))
    smooth = np.convolve(s, np.ones(k) / k, mode="same")
    there = smooth >= LOOP_SONG_SAME - 0.1
    if there.mean() < LOOP_SONG_COVER:
        return None

    period = lag / fps
    beat = period / (4 * L)
    # the grid's phase from every beat the model heard (their circular mean), its first bar
    # line on the model's bar line nearest where the loop first plays
    ang = np.angle(np.mean(np.exp(2j * np.pi * beats / beat)))
    phase = (ang / (2 * np.pi)) % 1.0 * beat
    first = int(np.argmax(there)) / fps
    downs = beats[np.asarray(db_idx)]
    d0 = float(downs[np.argmin(np.abs(downs - first))]) if abs(downs - first).min() < 2 * beat else first
    n0 = int(round((d0 - phase) / beat))
    # beats a little past either end of the file are the file's ends (the model hears a hit a
    # few ms after the loop starts, so the last bar of a song that ends on its loop runs over)
    n_lo = int(np.ceil((-0.1 * beat - phase) / beat))
    n_hi = int(np.floor((dur + 0.1 * beat - phase) / beat))
    ns = np.arange(n_lo, n_hi + 1)
    grid = np.clip(phase + ns * beat, 0.0, dur)
    bar_lines = np.flatnonzero((ns - n0) % 4 == 0)
    return grid, bar_lines, L, int(n0 - n_lo)


# ---------------------------------------------------------------- per-beat measurements

def _beat_samples(beats: np.ndarray, sr: int, n: int) -> np.ndarray:
    return np.clip(np.round(beats * sr).astype(int), 0, n)


def _per_beat_energy(y: np.ndarray, bs: np.ndarray) -> np.ndarray:
    cs = np.concatenate([[0.0], np.cumsum(y.astype(np.float64) ** 2)])
    a, b = bs[:-1], bs[1:]
    return (cs[b] - cs[a]) / np.maximum(b - a, 1)


def _per_beat_mean(frames: np.ndarray, bf: np.ndarray) -> np.ndarray:
    """frames: (d, T). Mean of the frames inside each beat interval -> (n_beats, d)."""
    out = np.zeros((len(bf) - 1, frames.shape[0]))
    for i in range(len(bf) - 1):
        a, b = bf[i], max(bf[i + 1], bf[i] + 1)
        out[i] = frames[:, a:b].mean(1) if b <= frames.shape[1] else frames[:, -1]
    return out


def _drum_pattern(y: np.ndarray, bs: np.ndarray) -> np.ndarray:
    """Low/mid/high energy in each quarter of each beat: a fingerprint of the groove."""
    S = np.abs(librosa.stft(y, n_fft=1024, hop_length=128)) ** 2
    freqs = librosa.fft_frequencies(sr=ASR, n_fft=1024)
    bands = [freqs < 150, (freqs >= 150) & (freqs < 2000), freqs >= 2000]
    B = np.log1p(1e3 * np.stack([S[m].sum(0) for m in bands]))  # (3, T)
    bf = bs / 128.0
    rows = []
    for i in range(len(bs) - 1):
        edges = np.linspace(bf[i], bf[i + 1], 5).astype(int)
        cells = []
        for q in range(4):
            a, b = edges[q], max(edges[q + 1], edges[q] + 1)
            cells.append(B[:, a:b].mean(1) if b <= B.shape[1] else np.zeros(3))
        rows.append(np.concatenate(cells))
    return np.array(rows)


KS_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
KS_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])
NOTES = ["C", "Db", "D", "Eb", "E", "F", "Gb", "G", "Ab", "A", "Bb", "B"]


def estimate_key(chroma_mean: np.ndarray) -> str:
    best, name = -2.0, "?"
    for tonic in range(12):
        for prof, suffix in ((KS_MAJOR, ""), (KS_MINOR, "m")):
            r = np.corrcoef(chroma_mean, np.roll(prof, tonic))[0, 1]
            if r > best:
                best, name = r, NOTES[tonic] + suffix
    return name


def analyze(path: Path, cache_root: Path, progress=None) -> Track:
    """progress, if given, is called with (stage, fraction 0..1) as the work goes."""
    mix, raw, beats, downbeats = _load_or_compute(path, cache_root, progress)
    if progress:
        progress("measuring", 0.0)
    stems = {g: sum(raw[s] for s in parts) for g, parts in GROUPS.items()}

    grid = loop_grid(mix, beats, cache_root / _file_hash(path))
    loop_bars = loop_start = 0
    if grid is not None:
        beats, db_idx = grid, np.arange(0, len(grid), 4)   # exact already: no refining
    elif len(beats) < 9:
        raise RuntimeError("found fewer than 9 beats; is this a song with a pulse?")
    else:
        beats, db_idx = fix_bars(beats, downbeats, stems["drums"])
        beats = refine_beats(beats, mix)
        looped = song_loop_grid(stems, beats, db_idx, mix.shape[1] / SR)
        if looped:
            beats, db_idx, loop_bars, loop_start = looped
            log(f"  one {loop_bars}-bar loop, played over and over")
    t = Track(path=path, mix=mix, stems=stems, beats=beats, downbeat_idx=db_idx, loop_file=grid is not None,
              loop_bars=loop_bars, loop_start=loop_start)

    log("  measuring each beat...")
    n_ana = None
    chroma_all = np.zeros(12)
    for g, x in stems.items():
        y = soxr.resample(x.mean(0), SR, ASR).astype(np.float32)
        n_ana = len(y)
        bs = _beat_samples(beats, ASR, n_ana)
        t.energy[g] = _per_beat_energy(y, bs)
        if g == "drums":
            t.features[g] = _drum_pattern(y, bs)
        else:
            chroma = librosa.feature.chroma_stft(y=y, sr=ASR, hop_length=HOP, tuning=0.0)
            # weight chroma by loudness so silence doesn't count as a pitch
            loud = librosa.feature.rms(y=y, hop_length=HOP)[0][: chroma.shape[1]]
            t.features[g] = _per_beat_mean(chroma * loud, bs // HOP)
            if g in ("melody", "bass"):
                chroma_all += (chroma * loud).sum(1)
        on = librosa.onset.onset_detect(y=y, sr=ASR, hop_length=HOP, units="samples")
        counts, _ = np.histogram(on, bins=bs)
        t.onsets_per_beat[g] = counts.astype(float)
    t.key = estimate_key(chroma_all)
    return t
