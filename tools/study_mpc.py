"""Read a folder of MPC projects and summarise how the samples in them were cut.

For every sample that was recorded or loaded in to be chopped (not drum-kit one-shots, not
bounces): how long the kept region is in beats at the project tempo, how many slices, whether
slices are evenly spaced, and how the pads pitch it. Reads only; never writes to the projects.

usage: python tools/study_mpc.py /run/media/$USER/MPC/Projects [--json out.json]
"""

from __future__ import annotations

import argparse
import json
import re
import struct
import sys
import xml.etree.ElementTree as ET
import zlib
from collections import defaultdict
from pathlib import Path

ONE_SHOT_HINTS = re.compile(
    r"kick|snare|hat|hh[co]?\b|clap|cym|crash|ride|perc|808|rim|shaker|tom\b|snap|stab|fx|sfx|riser",
    re.I,
)
NOT_A_SOURCE = re.compile(r"^bounce|xpld|resample|^audio \d|^track \d", re.I)


# ------------------------------------------------------------------ WAV metadata

def wav_info(p: Path) -> dict | None:
    out: dict = {}
    try:
        with open(p, "rb") as f:
            if f.read(12)[:4] != b"RIFF":
                return None
            while True:
                h = f.read(8)
                if len(h) < 8:
                    break
                cid, size = h[:4], struct.unpack("<I", h[4:])[0]
                if cid == b"fmt ":
                    fm = f.read(size)
                    out["channels"], out["sr"] = struct.unpack("<HI", fm[2:8])
                    out["bits"] = struct.unpack("<H", fm[14:16])[0]
                elif cid == b"data":
                    out["frames"] = size // max(out.get("channels", 2) * out.get("bits", 16) // 8, 1)
                    f.seek(size, 1)
                elif cid == b"atem":
                    raw = f.read(size).rstrip(b"\x00").decode(errors="replace")
                    try:
                        out["atem"] = json.loads(raw)
                    except json.JSONDecodeError:
                        pass
                else:
                    f.seek(size, 1)
                if size & 1:
                    f.seek(1, 1)
    except OSError:
        return None
    return out if "sr" in out and "frames" in out else None


def regions(info: dict) -> tuple[tuple[int, int], int, list[tuple[int, int]]]:
    """(trim start/end, numBars the user set, slices) from the MPC's atem chunk."""
    v = (info.get("atem") or {}).get("value0", {})
    d = v.get("defaultSlice", {})
    start, end = int(d.get("Start", 0)), int(d.get("End", 0)) or info["frames"]
    n = int(v.get("Num slices", 0) or 0)
    slices = []
    for i in range(n):
        s = v.get(f"Slice {i}")
        if s:
            slices.append((int(s["Start"]), int(s["End"])))
    return (start, end), int(v.get("numBars", 0) or 0), slices


# ------------------------------------------------------------------ projects

def load_xpj(p: Path) -> tuple[float | None, str]:
    raw = p.read_bytes()
    if raw[:2] == b"\x1f\x8b":  # MPC 3.x: gzip members, header then JSON
        parts, rest = [], raw
        while rest:
            o = zlib.decompressobj(31)
            parts.append(o.decompress(rest))
            rest = o.unused_data
        j = json.loads(parts[1])["data"]
        seqs = j.get("sequences") or []
        bpm = seqs[0]["value"].get("bpm") if seqs else None
        return float(bpm or j.get("masterTempo") or 0) or None, "3.x"
    try:
        root = ET.fromstring(raw)
        bpm = root.findtext("BPM")
        return (float(bpm) if bpm else None), "2.x"
    except ET.ParseError:
        return None, "?"


def pad_tunings(project: Path, data_dir: Path) -> dict[str, list[float]]:
    """sample name -> semitone offsets the pads play it at (instrument + layer tuning)."""
    tunes: dict[str, list[float]] = defaultdict(list)
    for x in data_dir.glob("*.xpm"):
        if x.name.startswith("._"):
            continue
        try:
            root = ET.parse(x).getroot()
        except ET.ParseError:
            continue
        for inst in root.iter("Instrument"):
            it = float(inst.findtext("TuneCoarse") or 0) + float(inst.findtext("TuneFine") or 0) / 100
            for layer in inst.iter("Layer"):
                name = layer.findtext("SampleName") or ""
                if not name or layer.findtext("Active") == "False":
                    continue
                lt = float(layer.findtext("TuneCoarse") or 0) + float(layer.findtext("TuneFine") or 0) / 100
                tunes[name].append(it + lt)
    if project.suffix == ".xpj" and project.read_bytes()[:2] == b"\x1f\x8b":
        raw, parts = project.read_bytes(), []
        while raw:
            o = zlib.decompressobj(31)
            parts.append(o.decompress(raw))
            raw = o.unused_data
        j = json.loads(parts[1])["data"]
        for tr in j.get("tracks", []):
            for inst in (tr.get("program", {}).get("drum") or {}).get("instruments", []):
                it = inst.get("coarseTune", 0) + inst.get("fineTune", 0) / 100
                for layer in inst.get("layersv", []):
                    name = layer.get("sampleName")
                    if name:
                        tunes[name].append(it + layer.get("coarseTune", 0) + layer.get("fineTune", 0) / 100)
    return tunes


def family(name: str) -> str:
    """Dabarge-thinkin, Dabarge-thinkin1, Dabarge-thinkin2 are one source cut several ways."""
    return re.sub(r"[\s_-]*\d{1,2}$", "", name).strip().lower()


def even_spacing(slices: list[tuple[int, int]]) -> bool:
    lens = [e - s for s, e in slices if e > s]
    return len(lens) > 1 and (max(lens) - min(lens)) <= 0.02 * max(lens) + 2


def study(root: Path) -> list[dict]:
    rows = []
    for proj in sorted(root.rglob("*.xpj")):
        if proj.name.startswith("._"):
            continue
        data_dir = proj.with_name(proj.stem + "_[ProjectData]")
        if not data_dir.is_dir():
            continue
        bpm, fmt = load_xpj(proj)
        tunes = pad_tunings(proj, data_dir)
        for w in sorted(data_dir.iterdir()):
            if w.name.startswith("._") or w.suffix.lower() != ".wav":
                continue
            info = wav_info(w)
            if not info:
                continue
            dur = info["frames"] / info["sr"]
            (a, b), bars, slices = regions(info)
            kept = (b - a) / info["sr"]
            if NOT_A_SOURCE.search(w.stem) or dur > 150:
                continue
            is_source = len(slices) >= 2 or (kept >= 2.5 and not ONE_SHOT_HINTS.search(w.stem))
            if not is_source:
                continue
            t = tunes.get(w.stem, [])
            tune = max(set(t), key=t.count) if t else 0.0
            speed = 2 ** (tune / 12)  # MPC repitch also changes speed
            rows.append({
                "project": str(proj.relative_to(root)),
                "format": fmt,
                "bpm": bpm,
                "sample": w.name,
                "family": family(w.stem),
                "file_seconds": round(dur, 2),
                "kept_seconds": round(kept, 2),
                "trimmed": a > 0 or b < info["frames"],
                "bars_set": bars,
                "beats_at_project_tempo": round(kept / speed * bpm / 60, 2) if bpm else None,
                "slices": len(slices),
                "even_slices": even_spacing(slices) if len(slices) >= 2 else None,
                "pad_semitones": round(tune, 2),
                "pads_using": len(t),
                "path": str(w),
                "trim": [a, b],
                "slice_starts": [s for s, _ in slices],
                "sr": info["sr"],
            })
    return rows


# ------------------------------------------------------------------ summary

def hist(values, edges, fmt="{:>6}"):
    out = []
    for lo, hi in zip(edges[:-1], edges[1:]):
        n = sum(lo <= v < hi for v in values)
        out.append(f"  {fmt.format(f'{lo:g}-{hi:g}')}  {'#' * n} {n}")
    return "\n".join(out)


def summarise(rows: list[dict]) -> str:
    lines = [f"{len(rows)} source samples in {len({r['project'] for r in rows})} projects", ""]
    beats = [r["beats_at_project_tempo"] for r in rows if r["beats_at_project_tempo"]]
    lines += ["Kept length, in beats at the project tempo (4 = 1 bar):",
              hist(beats, [0, 2, 3.5, 4.5, 7, 9, 12, 17, 24, 33, 64, 1000]), ""]
    secs = [r["kept_seconds"] for r in rows]
    lines += ["Kept length, seconds:", hist(secs, [0, 2, 4, 6, 8, 12, 16, 24, 40, 1000]), ""]
    bars = defaultdict(int)
    for r in rows:
        bars[r["bars_set"]] += 1
    lines += ["'Bars' set on the sample in the MPC: " + ", ".join(f"{k}: {v}" for k, v in sorted(bars.items())), ""]
    sl = defaultdict(int)
    for r in rows:
        sl[r["slices"]] += 1
    lines += ["Slices per sample: " + ", ".join(f"{k}: {v}" for k, v in sorted(sl.items()))]
    chopped = [r for r in rows if r["slices"] >= 2]
    ev = sum(1 for r in chopped if r["even_slices"])
    lines += [f"  of the chopped ones, evenly spaced: {ev}, placed by hand/threshold: {len(chopped) - ev}", ""]
    pitched = [r["pad_semitones"] for r in rows if r["pads_using"]]
    up = sum(1 for p in pitched if p > 0.5)
    down = sum(1 for p in pitched if p < -0.5)
    lines += [f"Pad tuning (samples with pads found: {len(pitched)}): up {up}, down {down}, untouched {len(pitched) - up - down}"]
    if up + down:
        lines += ["  semitones: " + ", ".join(f"{p:+g}" for p in sorted(p for p in pitched if abs(p) > 0.5))]
    lines += ["", f"Trimmed inside a longer recording: {sum(r['trimmed'] for r in rows)} of {len(rows)}",
              f"Project tempos: {sorted(round(r['bpm']) for r in {r['project']: r for r in rows}.values() if r['bpm'])}"]
    return "\n".join(lines)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("root", type=Path)
    ap.add_argument("--json", type=Path)
    args = ap.parse_args()
    rows = study(args.root)
    if args.json:
        args.json.write_text(json.dumps(rows, indent=1))
    print(summarise(rows))
    return 0


if __name__ == "__main__":
    sys.exit(main())
