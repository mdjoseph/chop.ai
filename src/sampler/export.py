"""Write picks to disk as WAVs laid out for loading into the MPC."""

from __future__ import annotations

import hashlib
import re
import shutil
from pathlib import Path

import numpy as np

from . import attacks, audio, chopper
from .analysis import Track
from .audio import SR
from .finder import GROUP_FOR, TAG, Pick, auto_chops
from .mpc import write_drum_program

MARKER = ".made-by-sampler"


def slug(name: str, limit: int = 10) -> str:
    """Short name for the song in sample and program names: its first letters plus a 3-letter
    tag from the full name. The MPC tells samples apart by name, so two songs that start the
    same ("Harold Melvin... - A", "Harold Melvin... - B") must still get different names."""
    s = re.sub(r"[^a-z0-9]+", "", name.lower()) or "song"
    tag = hashlib.sha1(name.encode()).hexdigest()[:3]
    return s[:limit - 3] + tag


# bracketed bits that are download/upload noise, not part of the title
_JUNK = re.compile(r"\s*[(\[][^)\]]*(kbps|mp3|converter|official|audio|video|lyric|remaster|\bhq\b|\bhd\b)[^)\]]*[)\]]", re.I)


def unmangle(name: str) -> str:
    """A name whose UTF-8 was read as Latin-1 somewhere on its way here (WÃ¼rzburger), put back
    (Würzburger). Anything else is left as it is."""
    if not re.search("Ã[^\x00-\x7f]|Â[\x80-\xbf]", name):
        return name
    for enc in ("cp1252", "latin-1"):
        try:
            return name.encode(enc).decode("utf-8")
        except UnicodeError:
            pass
    return name


def title(name: str) -> str:
    """Folder name for a song: its real title, minus junk, safe on the MPC's FAT32/exFAT drives."""
    s = _JUNK.sub("", unmangle(name))
    s = re.sub(r'[\\/:*?"<>|]+', " ", s)
    s = re.sub(r"\s+", " ", s).strip(" .")
    return s[:60].rstrip(" .") or "song"


def _ts(sec: float) -> str:
    return f"{int(sec // 60)}:{sec % 60:05.2f}"


def pick_bpm(t: Track, p: Pick) -> float:
    return 60.0 * p.n_beats / (t.beats[p.end] - t.beats[p.start])


SOURCES = ["mix", "drums", "bass", "vocals", "melody"]  # mix = off the record, the rest are stems


def source_of(p: Pick) -> str:
    return "mix" if p.source == "mix" else GROUP_FOR[p.kind]


def song_dir(out_root: Path, t: Track, fresh: bool = True) -> Path:
    """The song's output folder. fresh: clear out an earlier run first (only ever a folder this
    tool made); otherwise keep what's there and add to it."""
    base, k = title(t.path.stem), 1
    src = str(t.path.resolve())
    while True:
        d = out_root / (base if k == 1 else f"{base} ({k})")
        if not d.exists():
            break
        if not (d / MARKER).exists():
            raise RuntimeError(f"{d} exists and wasn't made by this tool; pick another --out")
        made_from = (d / MARKER).read_text().strip()
        if made_from in ("", src):   # ours (older runs left the marker empty)
            break
        k += 1                       # another song with the same title: use the next name
    if d.exists() and fresh:
        shutil.rmtree(d)
    d.mkdir(parents=True, exist_ok=True)
    (d / MARKER).write_text(src)
    return d


def _edge(mono: np.ndarray, x: int) -> int:
    h = attacks.hit_start(mono, x, x - attacks.TIDY_BACK, x + attacks.TIDY_AHEAD)
    return x if h is None else h - attacks.PREROLL


def loop_edges(t: Track, start: int, end: int, source: str, zero: bool = False) -> tuple[int, int]:
    """The frames of the song where the loop from beat `start` to beat `end` starts and stops.
    zero ("on 0"): both edges where every channel is at 0 (see chopper.quiet_point)."""
    src = t.mix if source == "mix" else t.stems[source]
    mono = src.mean(0)
    a = int(round(t.beats[start] * SR))
    b = int(round(t.beats[end] * SR))
    # start just ahead of the first hit and stop just ahead of the next bar's, so pad 1 and
    # the whole-loop pad don't start late or end with a sliver of the next downbeat
    a, b = (_edge(mono, x) for x in (a, b))
    # a loop file was bounced to its loop: its own start and end are the loop's, to the frame,
    # so it plays round in time on the MPC
    whole_a, whole_b = t.loop_file and start == 0, t.loop_file and end == len(t.beats) - 1
    if whole_a:
        a = 0
    if whole_b:
        b = len(mono)
    a, b = max(a, 0), min(b, len(mono))
    if zero:
        a, b = chopper.quiet_point(src, a), chopper.quiet_point(src, b, a + 1)
    else:
        if not whole_a:
            a = int(chopper.snap_to_zero(mono, np.array([a]))[0])
        if not whole_b:
            b = int(chopper.snap_to_zero(mono, np.array([b]))[0])
    # a song that's one loop: a whole number of times round is exactly that long, to the frame,
    # so it plays round seamlessly (the end is the same moment of the loop as the start)
    if t.loop_bars and (end - start) % (4 * t.loop_bars) == 0:
        # from the grid's steady beat: its first and last beats are clamped to the file's ends
        length = int(round((end - start) * float(np.median(np.diff(t.beats))) * SR))
        if a + length <= len(mono):
            b = a + length
    return a, b


def render_loop(t: Track, start: int, end: int, source: str, zero: bool = False) -> tuple[np.ndarray, np.ndarray]:
    """Audio from beat `start` up to beat `end`, off the record (source "mix") or from a stem.
    Returns (loop, beat positions inside it: first 0, last the loop length)."""
    src = t.mix if source == "mix" else t.stems[source]
    a, b = loop_edges(t, start, end, source, zero)
    loop = chopper.fade_tail(src[:, a:b])
    beat_samples = np.round(t.beats[start:end + 1] * SR).astype(int) - a
    beat_samples[0], beat_samples[-1] = 0, loop.shape[1]
    return loop, beat_samples


def tuned(x: np.ndarray, tune: float) -> np.ndarray:
    """x repitched like a turntable: up is faster and higher, down slower and lower."""
    if not tune:
        return x
    import soxr
    y = soxr.resample(np.ascontiguousarray(x.T), SR, SR / 2 ** (tune / 12), quality="VHQ")
    return np.ascontiguousarray(y.T if y.ndim > 1 else y[None], dtype=np.float32)


def write_sample(folder: Path, base: str, loop: np.ndarray, chop_sets: dict[int, list[tuple[int, int]]],
                 tune: float = 0.0, chop_wavs: bool = False) -> None:
    """One sample folder: the loop WAV and a drum kit per chop count, all on that WAV.
    Pads A01.. play the chops as regions of it, the first pad of the next bank (B01 for up to
    16 chops) plays the whole loop. tune: semitones, set as pad tune on the MPC.
    chop_wavs: also each chop as its own WAV, in chops/ (chops 8/, chops 16/ for several
    counts), with the tune printed in, for samplers that don't read MPC programs."""
    if folder.exists():
        shutil.rmtree(folder)
    folder.mkdir(parents=True)
    loop_name = f"{base}-loop"
    # the chop files at the loop's level: if anything would clip, everything is turned down by
    # the same amount (audio.write alone would scale each file by its own peak)
    pieces = {n: [tuned(loop[:, a:b], tune) for a, b in regions] for n, regions in chop_sets.items()} if chop_wavs else {}
    peak = max([float(np.abs(loop).max()) if loop.size else 0.0]
               + [float(np.abs(c).max()) for cs in pieces.values() for c in cs if c.size])
    if peak > 0.999:
        loop = loop * (0.999 / peak)
        pieces = {n: [c * (0.999 / peak) for c in cs] for n, cs in pieces.items()}
    audio.write(folder / f"{loop_name}.wav", loop)
    for n, regions in chop_sets.items():
        pads: dict[int, tuple[str, tuple[int, int] | None]] = {i: (loop_name, r) for i, r in enumerate(regions, 1)}
        pads[(len(regions) - 1) // 16 * 16 + 17] = (loop_name, None)
        write_drum_program(folder / f"{base}-{n}.xpm", f"{base}-{n}", pads, tune)
        if chop_wavs:
            sub = folder / ("chops" if len(chop_sets) == 1 else f"chops {n}")
            sub.mkdir()
            for i, c in enumerate(pieces[n], 1):
                audio.write(sub / f"{base}-{i:02d}.wav", c)


def export(t: Track, picks: list[Pick], out_root: Path, chop_counts: list[int] | None, mode: str,
           zero: bool = True, chop_wavs: bool = False) -> Path:
    d = song_dir(out_root, t)
    short = slug(t.path.stem)
    lines = [
        f"Song:  {t.path.name}",
        f"Key:   {t.key} (estimate)",
        f"Tempo: {60 / np.median(np.diff(t.beats)):.1f} bpm (median)",
        f"Chops: {', '.join(map(str, chop_counts)) if chop_counts else 'by length (breaks 8; others 1 per beat, 4-16)'} pieces, cut "
        + {"hits": "on the hit nearest each even division", "grid": "on an even grid", "free": "on the strongest hits"}[mode]
        + (", each on 0 (silence)" if zero else ""),
        "",
        f"{'sample':<8}{'bars':>5}{'bpm':>7}  {'starts at':<10}{'from':<6}{'score':>6}{'alone':>7}{'repeats':>9}",
    ]
    for p in picks:
        name = f"{TAG[p.kind]}{p.rank}"
        bpm = pick_bpm(t, p)
        loop, beat_samples = render_loop(t, p.start, p.end, source_of(p), zero)
        chop_sets = {n: chopper.chop(loop, beat_samples, n, mode, zero) for n in chop_counts or [auto_chops(p.kind, p.n_beats)]}
        write_sample(d / f"{name} {p.bars}bar {bpm:.0f}bpm {p.source}", f"{short}-{name}", loop, chop_sets, chop_wavs=chop_wavs)

        lines.append(
            f"{name:<8}{p.bars:>5}{bpm:>7.1f}  {_ts(t.beats[p.start]):<10}{p.source:<6}"
            f"{p.score:>6.2f}{p.exposure:>7.0%}{p.repeat:>9.2f}"
        )
    lines += [
        "",
        "from:    mix = cut straight from the record (the element was playing on its own)",
        "         stem = pulled out of the full mix by source separation (may sound a bit watery)",
        "alone:   how much of the sound in that stretch is this element",
        "repeats: how closely the bars before/after match (1.00 = loops seamlessly in the song)",
    ]
    (d / "report.txt").write_text("\n".join(lines) + "\n")
    return d
