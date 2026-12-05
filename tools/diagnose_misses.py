"""Why didn't the finder offer a chop the user made? For each chop the finder never offered
(from tools/finder_test.py), walk it through the finder's steps and report where it drops out:
bars outside the song's bar lines, bars too weak or unsteady for every part, no stretch long
enough, or a candidate beaten by an overlapping or repeated pick.

usage: python tools/diagnose_misses.py FINDER_TEST_DIR CACHE_DIR [title substring ...]
"""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path

import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
os.environ.setdefault("HF_HUB_VERBOSITY", "error")
os.environ.setdefault("HF_HUB_DISABLE_IMPLICIT_TOKEN", "1")
from sampler.analysis import analyze  # noqa: E402
from sampler.finder import (BAR_MIN_QUALITY, GROUP_FOR, KINDS, LENGTHS, PREF_BARS,  # noqa: E402
                            _bar_spans, _cos, _Scorer, _stretches, _zscore, find)


def offered(v: dict) -> bool:
    return v["iou"] >= 0.5 or (v["chop_cov"] >= 0.8 and v["pick_cov"] >= 0.3)


def main() -> int:
    test_dir, cache = Path(sys.argv[1]), Path(sys.argv[2])
    wanted = [w.lower() for w in sys.argv[3:]]
    reasons: dict[str, int] = {}
    for f in sorted(test_dir.glob("*.json")):
        d = json.loads(f.read_text())
        if "error" in d or (wanted and not any(w in d["title"].lower() for w in wanted)):
            continue
        missed = [ci for ci in range(len(d["chops"])) if not any(offered(p["vs"][ci]) for p in d["picks"])]
        if not missed:
            continue
        t = analyze(Path(d["source"]), cache)
        sc = _Scorer(t)
        spans = _bar_spans(t)
        starts = np.array([t.beats[s] for s, _ in spans])
        ends = np.array([t.beats[e] for _, e in spans])
        picks = find(t, KINDS, 8, 1000)
        print(f"\n===== {d['title']}  ({len(spans)} bars, first bar line at {starts[0]:.1f}s)")
        for ci in missed:
            c = d["chops"][ci]
            c0, c1 = c["start"], c["start"] + c["length"]
            print(f"  chop {c['name'][len(d['title']):].strip(' -')}: {c0:.1f}-{c1:.1f}s")
            if c0 < starts[0] - 0.3:
                why = "starts before the first bar line"
                print(f"    -> {why} ({starts[0] - c0:.1f}s early)")
                reasons[why] = reasons.get(why, 0) + 1
                continue
            b0 = int(np.argmin(np.abs(starts - c0)))
            b1 = int(np.argmin(np.abs(ends - c1)))
            n = b1 - b0 + 1
            print(f"    bars {b0}-{b1} ({n} bars; nearest bar lines {starts[b0] - c0:+.2f}s / {ends[b1] - c1:+.2f}s)")
            verdicts = []
            for kind in KINDS:
                bars = [sc.bar(kind, s, e) for s, e in spans]
                runs = _stretches(bars, kind, "auto")
                q = [bars[i].quality for i in range(b0, b1 + 1)]
                unsteady = [i for i in range(b0, b1 + 1) if not bars[i].steady]
                run = next(((r, src) for r, src in runs if b0 in r and b1 in r), None)
                line = (f"    {kind:6s} quality {' '.join(f'{x:.2f}' for x in q)}  exposure "
                        f"{np.mean([bars[i].exposure for i in range(b0, b1 + 1)]):.2f}")
                if unsteady:
                    line += f"  unsteady bars {unsteady}"
                if run is None:
                    weak = sum(x < BAR_MIN_QUALITY for x in q)
                    srcs = {('mix' if bars[i].natural else 'stem') for i in range(b0, b1 + 1)}
                    why = ("unsteady tempo" if unsteady else f"{weak} weak bar(s)" if weak else
                           "mixes record/stem bars" if len(srcs) > 1 else "not one stretch")
                    verdicts.append(why)
                    print(line + f"  -> no stretch: {why}")
                    continue
                if n not in LENGTHS:
                    verdicts.append(f"{n} bars isn't a loop length")
                    print(line + f"  -> in a {len(run[0])}-bar stretch, but {n} bars isn't 1/2/4/8")
                    continue
                if n < min(PREF_BARS[kind], max(L for L in LENGTHS if L <= len(run[0]))):
                    verdicts.append("shorter than the stretch's phrase length")
                    print(line + f"  -> stretch of {len(run[0])} only gives longer loops")
                    continue
                s_beat, e_beat = spans[b0][0], spans[b1][1]
                rival = [p for p in picks if p.kind == kind and p.start < e_beat and s_beat < p.end]
                g = GROUP_FOR[kind]
                F = _zscore(t.features[g])
                m = e_beat - s_beat
                twin = [p for p in picks if p.kind == kind and not (p.start < e_beat and s_beat < p.end)
                        and p.start + m <= t.n_intervals and e_beat <= t.n_intervals
                        and _cos(F[s_beat:e_beat].ravel(), F[p.start:p.start + m].ravel()) > 0.9]
                if rival:
                    r = rival[0]
                    msg = f"beaten by overlapping {r.bars}-bar {kind} pick at {t.beats[r.start]:.1f}s (rank {r.rank})"
                elif twin:
                    msg = f"same riff kept at {t.beats[twin[0].start]:.1f}s instead (rank {twin[0].rank})"
                else:
                    msg = "candidate dropped (phrase offset or stub rule)"
                verdicts.append(msg.split(" at ")[0].split(" (")[0])
                print(line + "  -> " + msg)
            key = sorted(set(verdicts), key=verdicts.count)[-1]
            reasons[key] = reasons.get(key, 0) + 1
    print("\nmain reason per chop:", json.dumps(dict(sorted(reasons.items(), key=lambda x: -x[1])), indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
