"""Summarise tools/locate_chops.py results: how long the chops are, where they start, where in
the song they come from.

usage: python tools/summarise_chops.py OUT_DIR
"""

from __future__ import annotations

import json
import sys
from collections import Counter
from pathlib import Path

import numpy as np

MATCH = 0.80


def pct(x) -> str:
    return f"{100 * float(np.mean(x)):.0f}%" if len(x) else "-"


def main() -> int:
    songs = [json.loads(f.read_text()) for f in sorted(Path(sys.argv[1]).glob("*.json"))]
    errors = [s for s in songs if "error" in s]
    songs = [s for s in songs if "error" not in s]
    chops = [(s, c) for s in songs for c in s["chops"] if "score" in c]
    found = [(s, c) for s, c in chops if c["score"] >= MATCH]
    # whole-song "chops" (a copy of the song) aren't choices
    whole = [(s, c) for s, c in found if c["length"] > 0.8 * s["duration"]]
    found = [(s, c) for s, c in found if c["length"] <= 0.8 * s["duration"]]
    print(f"{len(songs)} songs ({len(errors)} failed to load), {len(chops)} chops, "
          f"{len(found)} located ({len(whole)} more were whole-song copies), "
          f"{len(chops) - len(found) - len(whole)} not found (re-pitched, stretched, or from another file)")

    timed = [(s, c) for s, c in found if "beat_end" in c and c.get("beat_start") is not None
             and not np.isnan(c["beat_start"]) and not np.isnan(c["beat_end"])]
    beats = np.array([c["beat_end"] - c["beat_start"] for _, c in timed])
    bpb = np.array([s["beats_per_bar"] for s, _ in timed])
    bars = beats / bpb
    print(f"\nlength ({len(timed)} chops on a beat grid)")
    print(f"  seconds: median {np.median([c['length'] for _, c in found]):.1f}  "
          f"(10%-90%: {np.percentile([c['length'] for _, c in found], 10):.1f}-{np.percentile([c['length'] for _, c in found], 90):.1f})")
    whole_beats = np.abs(beats - np.round(beats)) < 0.15
    print(f"  a whole number of beats: {pct(whole_beats)}")
    rb = Counter(int(round(b)) for b in beats)
    print("  beats:", ", ".join(f"{k}: {v}" for k, v in sorted(rb.items()) if v >= 3))
    whole_bars = np.abs(bars - np.round(bars)) < 0.06
    print(f"  a whole number of bars: {pct(whole_bars)}")
    rbar = Counter(round(b * 2) / 2 for b in bars)
    print("  bars (to the half):", ", ".join(f"{k:g}: {v}" for k, v in sorted(rbar.items()) if v >= 3))

    off = np.array([c["start_off_ms"] for _, c in timed if "start_off_ms" in c])
    eoff = np.array([c["end_off_ms"] for _, c in timed if "end_off_ms" in c])
    print(f"\nstarts")
    print(f"  within 30 ms of a beat: {pct(np.abs(off) < 30)}   median distance {np.median(np.abs(off)):.0f} ms")
    print(f"  start ahead of the beat: {pct(off < -2)}, after it: {pct(off > 2)} "
          f"(median when off but within 30 ms: {np.median(off[(np.abs(off) < 30) & (np.abs(off) > 2)]):+.1f} ms)")
    bib = np.array([c["beat_in_bar"] for _, c in timed if c.get("beat_in_bar") is not None and not np.isnan(c["beat_in_bar"])])
    on_beat = np.abs(bib - np.round(bib)) < 0.1
    print(f"  on the bar line (beat 1): {pct(np.abs(bib) < 0.1)}   "
          f"beat in bar when on a beat: {dict(Counter(int(round(b)) + 1 for b in bib[on_beat]))}")
    print(f"  ends within 30 ms of a beat: {pct(np.abs(eoff) < 30)}")

    pos = np.array([c["start"] / s["duration"] for s, c in found])
    print(f"\nwhere in the song (start, as a share of the song)")
    hist = np.histogram(pos, bins=[0, .1, .25, .5, .75, .9, 1.0])[0]
    print("  " + "  ".join(f"{a:.0%}-{b:.0%}: {n}" for a, b, n in zip([0, .1, .25, .5, .75, .9], [.1, .25, .5, .75, .9, 1], hist)))
    print(f"  first 10 seconds: {pct(np.array([c['start'] for _, c in found]) < 10)}")

    # several chops per song: back to back, overlapping, or spread out?
    rel = Counter()
    per_song = Counter()
    for s in songs:
        cs = sorted([c for c in s["chops"] if c.get("score", 0) >= MATCH and c["length"] <= 0.8 * s["duration"]],
                    key=lambda c: c["start"])
        per_song[min(len(cs), 6)] += 1
        for a, b in zip(cs, cs[1:]):
            gap = b["start"] - (a["start"] + a["length"])
            rel["back to back (<0.1 s)" if abs(gap) < 0.1 else "overlapping" if gap < 0 else
                "gap < 10 s" if gap < 10 else "far apart"] += 1
    print(f"\nchops per song: {dict(sorted(per_song.items()))}  (6 = 6 or more)")
    print(f"next chop in the same song: {dict(rel)}")
    tempos = np.array([s["tempo"] for s in songs if s.get("tempo")])
    print(f"\nrecord tempos: median {np.median(tempos):.0f}, 10%-90% {np.percentile(tempos, 10):.0f}-{np.percentile(tempos, 90):.0f}")
    print(f"naming: {dict(Counter(c['style'] for _, c in found))}")
    for style in ("bracket", "dash"):
        b = np.array([c["beat_end"] - c["beat_start"] for _, c in timed if c["style"] == style])
        if len(b):
            print(f"  {style}: median {np.median(b):.1f} beats, whole beats {pct(np.abs(b - np.round(b)) < 0.15)}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
