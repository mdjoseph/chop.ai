"""Score tools/finder_test.py results: how many of the user's own chops the finder offers, and
what re-weighting picks near the start of the song would change.

usage: python tools/eval_finder.py OUT_DIR
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np

SHOWN = 6  # picks per kind the app shows


def match(v: dict) -> str | None:
    """How a pick relates to a chop, best first, or None."""
    if v["iou"] >= 0.5:
        return "same span"
    if v["chop_cov"] >= 0.8 and v["pick_cov"] >= 0.3:
        return "contains it"
    if v["pick_cov"] >= 0.8 and v["chop_cov"] >= 0.4:
        return "part of it"
    if v["same"]:
        return "same riff elsewhere"
    return None


ORDER = ["same span", "contains it", "part of it", "same riff elsewhere"]


def ranked(song: dict, boost: float, width: float) -> list[dict]:
    """Top picks per kind after multiplying scores by an intro weight:
    1 + boost * exp(-start / (width * duration))."""
    out = []
    for kind in {p["kind"] for p in song["picks"]}:
        ps = [p for p in song["picks"] if p["kind"] == kind]
        w = lambda p: p["score"] * (1 + boost * np.exp(-p["start"] / (width * song["duration"])))
        out += sorted(ps, key=w, reverse=True)[:SHOWN]
    return out


def best(picks: list[dict], ci: int) -> str | None:
    found = [m for m in (match(p["vs"][ci]) for p in picks) if m]
    return min(found, key=ORDER.index) if found else None


def main() -> int:
    songs = [json.loads(f.read_text()) for f in sorted(Path(sys.argv[1]).glob("*.json"))]
    bad = [s for s in songs if "error" in s]
    songs = [s for s in songs if "error" not in s]
    n_chops = sum(len(s["chops"]) for s in songs)
    print(f"{len(songs)} songs ({len(bad)} failed), {n_chops} chops of yours\n")

    shown, anywhere, ranks, intro_flags = [], [], [], []
    for s in songs:
        top = [p for p in s["picks"] if p["rank"] <= SHOWN]
        for ci, c in enumerate(s["chops"]):
            shown.append(best(top, ci))
            anywhere.append(best(s["picks"], ci))
            rs = [p["rank"] for p in s["picks"] if match(p["vs"][ci]) in ("same span", "contains it")]
            ranks.append(min(rs) if rs else None)
            intro_flags.append(c["start"] < 0.1 * s["duration"])

    def table(results: list) -> str:
        n = len(results)
        parts = [f"{k}: {sum(r == k for r in results)}" for k in ORDER]
        hit = sum(r in ("same span", "contains it") for r in results)
        return f"{hit}/{n} ({100 * hit / n:.0f}%) found as a sample   [" + ", ".join(parts) + f", missed: {sum(r is None for r in results)}]"

    print("in the app's view (top 6 per part):\n  " + table(shown))
    print("anywhere in the finder's candidates (top 50 per part):\n  " + table(anywhere))
    got = [r for r in ranks if r]
    print(f"rank of the best matching candidate when found: {dict(sorted({r: got.count(r) for r in set(got)}.items()))}")

    intro = np.array(intro_flags)
    hit = np.array([r in ("same span", "contains it") for r in shown])
    print(f"\nyour chops in the first 10% of the song: {intro.sum()}/{len(intro)}; found in the app's view: "
          f"{hit[intro].sum()}/{intro.sum()} intro vs {hit[~intro].sum()}/{(~intro).sum()} later")

    print("\nre-ranking with an intro weight (1 + boost * exp(-start / (width * song length))):")
    for width in (0.1, 0.2):
        for boost in (0.0, 0.1, 0.2, 0.3, 0.5, 1.0):
            res = []
            for s in songs:
                top = ranked(s, boost, width)
                res += [best(top, ci) for ci in range(len(s["chops"]))]
            h = sum(r in ("same span", "contains it") for r in res)
            print(f"  width {width:.1f} boost {boost:.1f}: {h}/{len(res)} ({100 * h / len(res):.0f}%)")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
