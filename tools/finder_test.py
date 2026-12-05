"""How well does the finder pick what the user actually chopped? For archive songs whose chops
were located (tools/locate_chops.py), run the full analysis and the finder, and record every
candidate (top 50 per kind) with how it overlaps each of the user's chops. Re-ranking
experiments then run on the saved candidates without separating stems again.

The songs are only read. Stems go to CACHE_DIR, and each song's stems are deleted when it's
done unless --keep is given.

usage: python tools/finder_test.py LOCATED_DIR CACHE_DIR OUT_DIR [--n 20] [--keep]
"""

from __future__ import annotations

import json
import os
import random
import shutil
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
os.environ.setdefault("HF_HUB_VERBOSITY", "error")
os.environ.setdefault("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")
from sampler.analysis import _file_hash, analyze  # noqa: E402
from sampler.finder import GROUP_FOR, KINDS, _cos, _zscore, find  # noqa: E402

MATCH = 0.80
MAX_MINUTES = 7.0


def eligible(located: Path) -> list[dict]:
    out = []
    for f in sorted(located.glob("*.json")):
        s = json.loads(f.read_text())
        if "error" in s or s["duration"] > MAX_MINUTES * 60:
            continue
        chops = [c for c in s["chops"] if c.get("score", 0) >= MATCH and c["length"] <= 0.8 * s["duration"]
                 and c.get("beat_start") is not None and not np.isnan(c["beat_start"])
                 and c.get("beat_end") is not None and not np.isnan(c["beat_end"])]
        if chops:
            out.append({"title": s["title"], "source": s["source"], "duration": s["duration"], "chops": chops})
    return out


def overlap(a0: float, a1: float, b0: float, b1: float) -> tuple[float, float, float]:
    """(IoU, share of a covered by b, share of b covered by a)."""
    inter = max(0.0, min(a1, b1) - max(a0, b0))
    union = max(a1, b1) - min(a0, b0)
    return inter / union, inter / (a1 - a0), inter / (b1 - b0)


def run_song(song: dict, cache: Path) -> dict:
    t = analyze(Path(song["source"]), cache)
    picks = find(t, KINDS, 8, 50)
    beats = t.beats
    feats = {g: _zscore(t.features[g]) for g in set(GROUP_FOR.values())}
    rows = []
    for p in picks:
        p0, p1 = float(beats[p.start]), float(beats[p.end])
        g = GROUP_FOR[p.kind]
        vs = []
        for c in song["chops"]:
            c0, c1 = c["start"], c["start"] + c["length"]
            iou, chop_cov, pick_cov = overlap(c0, c1, p0, p1)
            # the same riff somewhere else in the song counts as finding it
            cs = int(round(np.interp(c0, beats, np.arange(len(beats)))))
            n = min(p.end - p.start, max(1, int(round(c["beat_end"] - c["beat_start"]))))
            same = False
            if 0 <= cs and cs + n <= t.n_intervals and p.start + n <= t.n_intervals:
                same = _cos(feats[g][cs:cs + n].ravel(), feats[g][p.start:p.start + n].ravel()) > 0.9
            vs.append({"iou": round(iou, 3), "chop_cov": round(chop_cov, 3), "pick_cov": round(pick_cov, 3),
                       "same": bool(same)})
        rows.append({"kind": p.kind, "rank": p.rank, "start": p0, "end": p1, "bars": p.bars, "source": p.source,
                     "score": p.score, "exposure": p.exposure, "vs": vs})
    return {"title": song["title"], "source": song["source"], "duration": song["duration"],
            "chops": [{"start": c["start"], "length": c["length"], "name": c["name"]} for c in song["chops"]],
            "picks": rows}


def main() -> int:
    located, cache, out = Path(sys.argv[1]), Path(sys.argv[2]), Path(sys.argv[3])
    n = int(sys.argv[sys.argv.index("--n") + 1]) if "--n" in sys.argv else 20
    keep = "--keep" in sys.argv
    out.mkdir(parents=True, exist_ok=True)
    pool = eligible(located)
    random.Random(7).shuffle(pool)
    songs = pool[:n]
    print(f"{len(pool)} eligible songs, testing {len(songs)}", flush=True)
    for i, song in enumerate(songs, 1):
        f = out / f"{i:02d}.json"
        if f.exists():
            continue
        t0 = time.time()
        try:
            res = run_song(song, cache)
        except Exception as e:
            res = {"title": song["title"], "error": f"{type(e).__name__}: {e}"}
        f.write_text(json.dumps(res, indent=1))
        if not keep:
            shutil.rmtree(cache / _file_hash(Path(song["source"])), ignore_errors=True)
        print(f"[{i}/{len(songs)}] {time.time() - t0:5.0f}s  {song['title'][:60]}"
              + (f"  ERROR {res['error'][:80]}" if "error" in res else ""), flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
