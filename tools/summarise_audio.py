"""Summarise study_audio.py results: what the producer keeps when they sample.

usage: python tools/summarise_audio.py study_audio.json
"""

import json
import sys
from collections import Counter

import numpy as np


def fold(bpm: float) -> float:
    while bpm < 70:
        bpm *= 2
    while bpm >= 140:
        bpm /= 2
    return bpm


def main() -> int:
    rows = json.loads(open(sys.argv[1]).read())
    print(f"{len(rows)} regions\n")

    # --- what's in the kept region
    sh = [r["share"] for r in rows if "share" in r]
    kinds = Counter()
    for s in sh:
        top = max(s, key=s.get)
        if s["drums"] < 0.08 and s["vocals"] < 0.08:
            kinds["no drums, no vocals (clean melody/bass)"] += 1
        elif s["drums"] >= 0.6:
            kinds["mostly drums (a break)"] += 1
        elif s["vocals"] >= 0.5:
            kinds["mostly vocals"] += 1
        elif s["drums"] < 0.08:
            kinds["no drums, with vocals"] += 1
        elif s["vocals"] < 0.08:
            kinds["drums + music, no vocals"] += 1
        else:
            kinds["full mix (drums + music + vocals)"] += 1
    print("What the kept region contains:")
    for k, n in kinds.most_common():
        print(f"  {n:4d}  {100 * n / len(sh):4.0f}%  {k}")
    for g in ("drums", "bass", "vocals", "melody"):
        v = np.array([s[g] for s in sh])
        print(f"  {g:7s} share: median {np.median(v):.2f}, present (>8%) in {np.mean(v > 0.08):.0%}")

    # --- length in the record's own bars
    sb = [(r["source_beats"], r["source_bpm"]) for r in rows if r.get("source_beats")]
    beats = []
    for b, bpm in sb:
        f = fold(bpm) / bpm  # count beats at a 70-140 reading of the record's tempo
        beats.append(b * f)
    beats = np.array(beats)
    print(f"\nKept length in the record's own beats (n={len(beats)}; tempo read at 70-140 bpm):")
    edges = [0, 1.5, 3, 5, 7, 9, 13, 17, 25, 33, 1000]
    labels = ["<1.5", "1.5-3", "~1 bar", "5-7", "~2 bars", "9-13", "~4 bars", "17-25", "~8 bars", ">8 bars"]
    for lab, lo, hi in zip(labels, edges[:-1], edges[1:]):
        n = int(((beats >= lo) & (beats < hi)).sum())
        print(f"  {lab:>8}  {'#' * n} {n}")
    print(f"  median {np.median(beats):.1f} beats")
    near_bar = np.abs(beats / 4 - np.round(beats / 4)) * 4
    print(f"  within half a beat of a whole bar: {np.mean(near_bar < 0.5):.0%}")

    bpms = [fold(r["source_bpm"]) for r in rows if r.get("source_bpm")]
    print(f"\nRecords' tempo (folded 70-140): median {np.median(bpms):.0f}, IQR {np.percentile(bpms, 25):.0f}-{np.percentile(bpms, 75):.0f}")

    fb = np.array([r["first_beat_ms"] for r in rows if r.get("first_beat_ms") is not None])
    print(f"Region starts on a beat (first beat within 30 ms of the start): {np.mean(fb < 30):.0%}")

    # --- chopping
    on = [r["slice_on_attack"] for r in rows if r.get("slice_on_attack") is not None]
    ev = [r["slice_on_attack"] for r in rows if r.get("slice_on_attack") is not None and r["even_slices"]]
    hand = [r["slice_on_attack"] for r in rows if r.get("slice_on_attack") is not None and not r["even_slices"]]
    print(f"\nSlices that start on an attack: all chopped {np.mean(on):.0%}, even chops {np.mean(ev):.0%}, "
          f"hand/threshold chops {np.mean(hand) if hand else float('nan'):.0%}")
    by_n = Counter((r["slices"], "even" if r["even_slices"] else "hand") for r in rows if r["slices"] >= 2)
    print("Slice counts: " + ", ".join(f"{n}/{k}: {c}" for (n, k), c in sorted(by_n.items())))

    # --- by what's in it: length and chopping
    print("\nBy content:")
    for name, test in [
        ("breaks", lambda s: s["drums"] >= 0.6),
        ("no-drum music", lambda s: s["drums"] < 0.08),
        ("music with drums", lambda s: 0.08 <= s["drums"] < 0.6),
    ]:
        sel = [r for r in rows if "share" in r and test(r["share"]) and r.get("source_beats")]
        if not sel:
            continue
        b = [r["source_beats"] * fold(r["source_bpm"]) / r["source_bpm"] for r in sel]
        sl = Counter(r["slices"] for r in sel)
        print(f"  {name:16s} n={len(sel):3d}  median length {np.median(b):4.1f} beats  slices {dict(sorted(sl.items()))}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
