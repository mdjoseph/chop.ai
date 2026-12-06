"""Score finder variants against the user's own chops from the archive.

Songs come from tools/locate_chops.py results, shuffled with a fixed seed: the first 40 are the
tuning set ("dev"), the next 40 the check set ("hold"), scored only to confirm a chosen variant.

  python tools/finder_eval.py LOCATED_DIR CACHE_DIR prepare dev|hold   # separate stems (kept)
  python tools/finder_eval.py LOCATED_DIR CACHE_DIR eval dev|hold [variant ...]

The archive is only read. A chop counts as offered when one of the top 6 picks of any part
covers the same span (overlap at least half of both together) or contains most of it.
"""

from __future__ import annotations

import os
import random
import sys
import time
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
sys.path.insert(0, str(Path(__file__).resolve().parent))
os.environ.setdefault("HF_HUB_VERBOSITY", "error")
os.environ.setdefault("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")
from finder_test import eligible, overlap  # noqa: E402
from sampler import finder  # noqa: E402
from sampler.analysis import analyze  # noqa: E402

SHOWN = 6
SET_SIZE = 40

# the finder as it was before the archive tuning; variants change it from there
BASE = dict(PRESENCE_DB=18, STEM_ACROSS=False, STEADY=0.12, INTRO_BOOST=0.0, INTRO_WIDTH=0.2, lead_in=False,
            LOCAL_TEMPO=0, RUN_REPEAT=1.0, SPLIT_KINDS=(), SPLIT_SAME=0.8, SPLIT_NEW=0.6)
NOW = dict(PRESENCE_DB=30, STEM_ACROSS=True, INTRO_BOOST=0.5)
VARIANTS = {
    "before tuning": {},
    "song tempo (v0.1.0)": NOW,
    "local tempo 2": {**NOW, "LOCAL_TEMPO": 2},
    "local tempo 4": {**NOW, "LOCAL_TEMPO": 4},
    "local tempo 8": {**NOW, "LOCAL_TEMPO": 8},
    "local 4 + spread 0.9": {**NOW, "LOCAL_TEMPO": 4, "RUN_REPEAT": 0.9},
    "local 4 + spread 0.8": {**NOW, "LOCAL_TEMPO": 4, "RUN_REPEAT": 0.8},
    "local 4 + spread 0.6": {**NOW, "LOCAL_TEMPO": 4, "RUN_REPEAT": 0.6},
    "v0.1.1 + split breaks": {**NOW, "LOCAL_TEMPO": 4, "RUN_REPEAT": 0.6, "SPLIT_KINDS": ("break",)},
    "v0.1.1 + split all": {**NOW, "LOCAL_TEMPO": 4, "RUN_REPEAT": 0.6, "SPLIT_KINDS": tuple(finder.KINDS)},
    "split breaks 0.7/0.5": {**NOW, "LOCAL_TEMPO": 4, "RUN_REPEAT": 0.6, "SPLIT_KINDS": ("break",),
                             "SPLIT_SAME": 0.7, "SPLIT_NEW": 0.5},
    "quiet intros 24dB": dict(PRESENCE_DB=24),
    "quiet intros 30dB": dict(PRESENCE_DB=30),
    "stem across": dict(STEM_ACROSS=True),
    "lead-in bars": dict(lead_in=True),
    "tempo 20%": dict(STEADY=0.20),
    "intro 0.5": dict(INTRO_BOOST=0.5),
    "intro 1.0": dict(INTRO_BOOST=1.0),
    "fixes": dict(PRESENCE_DB=30, STEM_ACROSS=True, lead_in=True),
    "fixes+tempo": dict(PRESENCE_DB=30, STEM_ACROSS=True, lead_in=True, STEADY=0.20),
    "fixes+intro 0.5": dict(PRESENCE_DB=30, STEM_ACROSS=True, lead_in=True, INTRO_BOOST=0.5),
    "fixes+intro 1.0": dict(PRESENCE_DB=30, STEM_ACROSS=True, lead_in=True, INTRO_BOOST=1.0),
    "fixes+tempo+intro 0.5": dict(PRESENCE_DB=30, STEM_ACROSS=True, lead_in=True, STEADY=0.20, INTRO_BOOST=0.5),
    "intro 0.3": dict(INTRO_BOOST=0.3),
    "q30+stem": dict(PRESENCE_DB=30, STEM_ACROSS=True),
    "q30+stem+intro 0.3": dict(PRESENCE_DB=30, STEM_ACROSS=True, INTRO_BOOST=0.3),
    "q30+stem+intro 0.5": dict(PRESENCE_DB=30, STEM_ACROSS=True, INTRO_BOOST=0.5),
    "q36+stem+intro 0.5": dict(PRESENCE_DB=36, STEM_ACROSS=True, INTRO_BOOST=0.5),
    "q30+stem+intro 0.5 w0.1": dict(PRESENCE_DB=30, STEM_ACROSS=True, INTRO_BOOST=0.5, INTRO_WIDTH=0.1),
    "q30+stem+intro 0.5 w0.3": dict(PRESENCE_DB=30, STEM_ACROSS=True, INTRO_BOOST=0.5, INTRO_WIDTH=0.3),
}


def songs_for(located: Path, which: str) -> list[dict]:
    pool = eligible(located)
    random.Random(7).shuffle(pool)
    return pool[:SET_SIZE] if which == "dev" else pool[SET_SIZE:2 * SET_SIZE]


def lead_in(db: np.ndarray) -> np.ndarray:
    """Same as analysis.LEAD_IN_BARS: whole bars before the first bar line."""
    out = list(int(i) for i in db)
    if len(out) > 1:
        m = int(np.median(np.diff(out)))
        while out[0] - m >= 0:
            out.insert(0, out[0] - m)
    return np.array(out)


def score(tracks: list, songs: list[dict], v: dict) -> tuple[int, int]:
    cfg = {**BASE, **v}
    for k in ("PRESENCE_DB", "STEM_ACROSS", "STEADY", "INTRO_BOOST", "INTRO_WIDTH", "LOCAL_TEMPO", "RUN_REPEAT", "SPLIT_KINDS", "SPLIT_SAME", "SPLIT_NEW"):
        setattr(finder, k, cfg[k])
    hit = total = 0
    for t, song in zip(tracks, songs):
        saved = t.downbeat_idx
        if cfg["lead_in"]:
            t.downbeat_idx = lead_in(saved)
        try:
            picks = finder.find(t, finder.KINDS, 8, SHOWN)
        finally:
            t.downbeat_idx = saved
        spans = [(float(t.beats[p.start]), float(t.beats[p.end])) for p in picks]
        for c in song["chops"]:
            c0, c1 = c["start"], c["start"] + c["length"]
            total += 1
            for p0, p1 in spans:
                iou, chop_cov, pick_cov = overlap(c0, c1, p0, p1)
                if iou >= 0.5 or (chop_cov >= 0.8 and pick_cov >= 0.3):
                    hit += 1
                    break
    return hit, total


def main() -> int:
    located, cache, action, which = Path(sys.argv[1]), Path(sys.argv[2]), sys.argv[3], sys.argv[4]
    songs = songs_for(located, which)
    if action == "prepare":
        for i, s in enumerate(songs, 1):
            t0 = time.time()
            try:
                analyze(Path(s["source"]), cache)
                print(f"[{i}/{len(songs)}] {time.time() - t0:4.0f}s {s['title'][:60]}", flush=True)
            except Exception as e:
                print(f"[{i}/{len(songs)}] ERROR {s['title'][:40]}: {e}", flush=True)
        return 0

    tracks, kept = [], []
    for s in songs:
        try:
            t = analyze(Path(s["source"]), cache)
        except Exception as e:
            print(f"skip {s['title'][:40]}: {e}")
            continue
        t.mix, t.stems = None, {}   # the finder doesn't need the audio; keeps memory down
        tracks.append(t)
        kept.append(s)
    names = sys.argv[5:] or list(VARIANTS)
    print(f"{which}: {len(kept)} songs, {sum(len(s['chops']) for s in kept)} chops")
    for name in names:
        h, n = score(tracks, kept, VARIANTS[name])
        print(f"  {name:24s} {h:3d}/{n} ({100 * h / n:.0f}%)", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
