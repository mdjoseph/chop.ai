"""Listen to the regions found by study_mpc.py: what's in them (drums / bass / vocals / melody),
the record's own tempo, how many of its bars were kept, and whether hand-placed slices sit on
hits. Results are cached per region so the run can be resumed.

usage: python tools/study_audio.py study.json out.json
"""

from __future__ import annotations

import json
import sys
from pathlib import Path

import numpy as np
import soundfile as sf
import soxr
import torch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))
from sampler.analysis import GROUPS  # noqa: E402
from sampler.attacks import AttackFinder  # noqa: E402
from sampler.audio import SR  # noqa: E402


def load_region(r: dict) -> np.ndarray:
    a, b = r["trim"]
    x, sr = sf.read(r["path"], start=a, stop=b, dtype="float32", always_2d=True)
    x = x.T
    if x.shape[0] == 1:
        x = np.repeat(x, 2, 0)
    x = x[:2]
    if sr != SR:
        x = soxr.resample(x.T, sr, SR).T.astype(np.float32)
    return np.ascontiguousarray(x)


def main() -> int:
    rows = json.loads(Path(sys.argv[1]).read_text())
    out_path = Path(sys.argv[2])
    done = {}
    if out_path.exists():
        done = {d["path"] + str(d["trim"]): d for d in json.loads(out_path.read_text())}

    from beat_this.inference import Audio2Beats
    from demucs.api import Separator

    sep = Separator(model="htdemucs_6s", device="cpu", progress=False)
    a2b = Audio2Beats(checkpoint_path="final0", device="cpu", dbn=False)

    results = list(done.values())
    for i, r in enumerate(rows):
        key = r["path"] + str(r["trim"])
        if key in done:
            continue
        try:
            x = load_region(r)
        except Exception as e:  # unreadable file: note it and move on
            print(f"[{i + 1}/{len(rows)}] skip {r['sample']}: {e}", file=sys.stderr)
            continue
        dur = x.shape[1] / SR
        res = dict(r)

        # what's in it
        if dur >= 1.0:
            _, stems = sep.separate_tensor(torch.from_numpy(x), SR)
            e = {s: float((v.numpy() ** 2).mean()) for s, v in stems.items()}
            groups = {g: sum(e[s] for s in parts) for g, parts in GROUPS.items()}
            tot = sum(groups.values()) + 1e-12
            res["share"] = {g: round(v / tot, 3) for g, v in groups.items()}

        # the record's own tempo and how much of it was kept
        if dur >= 2.0:
            beats, downbeats = a2b(x.T, SR)
            if len(beats) >= 3:
                ibi = float(np.median(np.diff(beats)))
                bpm = 60 / ibi
                res["source_bpm"] = round(bpm, 1)
                res["source_beats"] = round(dur / ibi, 2)
                res["first_beat_ms"] = round(float(beats[0]) * 1000, 1)
                res["first_downbeat_ms"] = round(float(downbeats[0]) * 1000, 1) if len(downbeats) else None

        # do slice starts land on attacks?
        if r["slices"] >= 2:
            mono = x.mean(0)
            finder = AttackFinder(mono)
            a0 = r["trim"][0]
            scale = SR / r["sr"]
            hits = 0
            starts = [int((s - a0) * scale) for s in r["slice_starts"]]
            starts = [s for s in starts if 0 < s < len(mono)]
            for s in starts:
                if finder.near(s, int(0.015 * SR)) is not None:
                    hits += 1
            res["slice_on_attack"] = round(hits / len(starts), 2) if starts else None

        results.append(res)
        if len(results) % 10 == 0:
            out_path.write_text(json.dumps(results, indent=1))
            print(f"[{i + 1}/{len(rows)}] {r['sample']}", file=sys.stderr, flush=True)
    out_path.write_text(json.dumps(results, indent=1))
    print(f"done: {len(results)} regions", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
