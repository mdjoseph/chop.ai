"""Pair chops with the songs they were cut from, by file name, across a samples archive.
Read only: nothing under the archive is written.

Chops are named after their source in a few ways, depending on the MPC software of the time:
  Song-[3].wav          older MPC software
  Song - 3.wav          "convert to new samples"
  Song - 1 - 2.wav      a chop of the chop "Song - 1"
The source is looked for in the same folder and in sibling folders (2018-era wav/ and mp3/).

usage: python tools/inventory_samples.py /run/media/$USER/MPC/Samples out.json
"""

from __future__ import annotations

import json
import re
import sys
from collections import defaultdict
from pathlib import Path

AUDIO = {".wav", ".mp3", ".aif", ".aiff", ".flac", ".m4a", ".wma", ".ogg"}
SUFFIX = re.compile(r"^(?P<base>.+?)(?P<tail>(?:-\[\d+\]|(?: - \d+)+))$")


def parent_name(stem: str) -> str | None:
    """'Song - 1 - 2' -> 'Song - 1', 'Song - 1' -> 'Song', 'Song-[3]' -> 'Song'."""
    m = re.match(r"^(.+?)(?:-\[\d+\]| - \d+)$", stem)
    return m.group(1) if m else None


def main() -> int:
    root, out = Path(sys.argv[1]), Path(sys.argv[2])
    by_dir: dict[Path, dict[str, list[Path]]] = defaultdict(lambda: defaultdict(list))
    n_audio = 0
    for p in root.rglob("*"):
        if p.is_file() and p.suffix.lower() in AUDIO and not p.name.startswith("._"):
            by_dir[p.parent][p.stem].append(p)
            n_audio += 1

    songs: dict[str, dict] = {}
    for d, stems in by_dir.items():
        # names visible from this folder: its own plus its siblings' (wav/ next to mp3/)
        near = dict(stems)
        if d != root:
            for sib, s2 in by_dir.items():
                if sib.parent == d.parent and sib != d:
                    for k, v in s2.items():
                        near.setdefault(k, v)
        for stem, files in stems.items():
            if not SUFFIX.match(stem):
                continue
            # walk up the chain to the first ancestor that exists as a file
            chain, cur = [], stem
            while True:
                par = parent_name(cur)
                if par is None:
                    break
                chain.append(par)
                if par in near and not SUFFIX.match(par):
                    break
                cur = par
            src_stem = next((c for c in reversed(chain) if c in near and not SUFFIX.match(c)), None)
            if src_stem is None:
                continue
            src_files = near[src_stem]
            key = str(sorted(src_files)[0].with_suffix(""))
            song = songs.setdefault(key, {"title": src_stem, "sources": sorted(map(str, src_files)), "chops": []})
            wav = next((f for f in files if f.suffix.lower() == ".wav"), files[0])
            direct = parent_name(stem)
            song["chops"].append({"path": str(wav), "name": stem,
                                  "parent": direct if direct != src_stem else None,
                                  "style": "bracket" if stem.endswith("]") else "dash",
                                  "depth": stem[len(src_stem):].count(" - ") or 1})
    # drop duplicated chops (same name found via a sibling folder)
    for s in songs.values():
        seen, keep = set(), []
        for c in s["chops"]:
            if c["path"] not in seen:
                seen.add(c["path"])
                keep.append(c)
        s["chops"] = sorted(keep, key=lambda c: c["name"])
    out.write_text(json.dumps(list(songs.values()), indent=1))
    n_chops = sum(len(s["chops"]) for s in songs.values())
    print(f"{n_audio} audio files, {len(songs)} songs with chops, {n_chops} chops")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
