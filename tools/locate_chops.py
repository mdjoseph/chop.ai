"""Find where each chop in an inventory (tools/inventory_samples.py) was cut from its song, and
measure it against the song's beats and bar lines. Read only on the archive; one result file per
song in OUT_DIR, so the run can be stopped and resumed.

usage: python tools/locate_chops.py inventory.json OUT_DIR [--limit N]
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from pathlib import Path

import numpy as np
import soxr
from scipy.signal import fftconvolve

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
os.environ.setdefault("HF_HUB_VERBOSITY", "error")
os.environ.setdefault("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")
from sampler import audio  # noqa: E402
from sampler.analysis import _track_beats, fix_bars, refine_beats  # noqa: E402
from sampler.audio import SR  # noqa: E402

COARSE = 5512          # matching rate for the first pass
MATCH = 0.80           # normalised correlation needed to call it found


def _mono(x: np.ndarray) -> np.ndarray:
    return x.mean(0).astype(np.float64)


def locate(song: np.ndarray, chop: np.ndarray) -> tuple[int, float]:
    """(start frame of chop inside song, normalised correlation 0..1). Level doesn't matter."""
    s = soxr.resample(song, SR, COARSE)
    c = soxr.resample(chop, SR, COARSE)
    if len(c) < 16 or len(c) >= len(s):
        return -1, 0.0
    num = fftconvolve(s, c[::-1], mode="valid")
    cs = np.concatenate([[0.0], np.cumsum(s * s)])
    win = cs[len(c):] - cs[:-len(c)]
    ncc = num / (np.sqrt(np.maximum(win, 1e-12)) * np.linalg.norm(c) + 1e-12)
    k = int(np.argmax(ncc))
    # refine at full rate around the coarse hit
    ratio = SR / COARSE
    centre, reach = int(k * ratio), int(3 * ratio) + 8
    n = len(chop)
    best, best_v = centre, -1.0
    cn = np.linalg.norm(chop) + 1e-12
    for off in range(max(0, centre - reach), min(len(song) - n, centre + reach) + 1):
        seg = song[off:off + n]
        v = float(seg @ chop) / (np.linalg.norm(seg) * cn + 1e-12)
        if v > best_v:
            best, best_v = off, v
    return best, best_v


def beat_pos(beats: np.ndarray, t: float) -> float:
    """Fractional beat index of time t (extrapolating past the ends)."""
    if len(beats) < 2:
        return float("nan")
    return float(np.interp(t, beats, np.arange(len(beats)), left=np.nan, right=np.nan))


def measure(entry: dict) -> dict:
    srcs = entry["sources"]
    src = next((s for s in srcs if s.lower().endswith(".wav")), srcs[0])
    mix = audio.load(Path(src))
    m = _mono(mix)
    beats, downbeats = _track_beats(mix)
    beats = refine_beats(beats, mix)
    beats, didx = fix_bars(beats, downbeats, mix)
    bar_len = int(np.median(np.diff(didx))) if len(didx) > 1 else 4
    out = {"title": entry["title"], "source": src, "duration": mix.shape[1] / SR,
           "tempo": float(60 / np.median(np.diff(beats))) if len(beats) > 1 else None,
           "beats_per_bar": bar_len, "chops": []}
    for c in entry["chops"]:
        row = dict(c)
        try:
            ch = _mono(audio.load(Path(c["path"])))
        except Exception as e:
            row["error"] = str(e)
            out["chops"].append(row)
            continue
        start, score = locate(m, ch)
        row.update(start=start / SR, length=len(ch) / SR, score=round(score, 3))
        if score >= MATCH:
            t0, t1 = start / SR, (start + len(ch)) / SR
            b0, b1 = beat_pos(beats, t0), beat_pos(beats, t1)
            row["beat_start"], row["beat_end"] = b0, b1
            if not np.isnan(b0):
                i = int(round(b0))
                row["start_off_ms"] = (t0 - beats[min(max(i, 0), len(beats) - 1)]) * 1000
                bar_rel = b0 - didx[np.searchsorted(didx, round(b0), side="right") - 1] if len(didx) and round(b0) >= didx[0] else np.nan
                row["beat_in_bar"] = float(bar_rel)
            if not np.isnan(b1):
                i = int(round(b1))
                row["end_off_ms"] = (t1 - beats[min(max(i, 0), len(beats) - 1)]) * 1000
        out["chops"].append(row)
    return out


def main() -> int:
    inv = json.loads(Path(sys.argv[1]).read_text())
    out_dir = Path(sys.argv[2])
    out_dir.mkdir(parents=True, exist_ok=True)
    limit = int(sys.argv[sys.argv.index("--limit") + 1]) if "--limit" in sys.argv else len(inv)
    t_all = time.time()
    for i, entry in enumerate(inv[:limit], 1):
        f = out_dir / (hashlib.sha1(entry["sources"][0].encode()).hexdigest()[:16] + ".json")
        if f.exists():
            continue
        t = time.time()
        try:
            res = measure(entry)
        except Exception as e:
            res = {"title": entry["title"], "error": f"{type(e).__name__}: {e}"}
        f.write_text(json.dumps(res, indent=1, default=float))
        found = sum(1 for c in res.get("chops", []) if c.get("score", 0) >= MATCH)
        print(f"[{i}/{limit}] {time.time() - t:5.1f}s  {found}/{len(entry['chops'])} found  {entry['title'][:60]}"
              + (f"  ERROR {res['error'][:80]}" if "error" in res else ""), flush=True)
    print(f"done in {(time.time() - t_all) / 60:.1f} min")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
