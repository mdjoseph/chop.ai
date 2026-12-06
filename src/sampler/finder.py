"""Find the stretches of a song where each kind of part plays well, and cut whole phrases out
of them.

Each bar gets a quality score per kind. Neighbouring bars that pass become one stretch, and a
stretch gives a phrase of the usual length for that kind (2 bars for breaks, 4 for the rest),
so a 6-bar keys intro comes out as one 4-bar phrase instead of four separate 1-bar loops.
"""

from __future__ import annotations

from dataclasses import dataclass

import heapq

import numpy as np

from .analysis import Track

KINDS = ["break", "melody", "bass", "vocals"]
GROUP_FOR = {"break": "drums", "melody": "melody", "bass": "bass", "vocals": "vocals"}
TAG = {"break": "brk", "melody": "mel", "bass": "bas", "vocals": "vox"}

# How much of the sound has to be this part before it is cut straight from the record
# instead of from the separated stem.
MIX_EXPOSURE = {"break": 0.75, "melody": 0.70, "bass": 0.70, "vocals": 0.80}

# Learned from the user's own MPC projects (382 sampled regions, Dec 2026): breaks were mostly
# kept at 2 bars (else 1), melodies, vocals and music-with-drums at 4 (else 8).
PREF_BARS = {"break": 2, "melody": 4, "bass": 4, "vocals": 4}


def auto_chops(kind: str, n_beats: int) -> int:
    """How many pieces to cut, from the same projects: breaks got 8 at any length (enough
    for the separate hits); everything else about one piece per beat, 4 at the least and at
    most 16, a full pad bank. So a 1-bar melody gets 4, 2 bars 8, 4 bars or longer 16."""
    if kind == "break":
        return 8
    return min((4, 8, 16), key=lambda n: abs(np.log2(n / max(n_beats, 1))))

BAR_MIN_QUALITY = 0.30   # a bar below this isn't worth sampling for this kind
BRIDGE_QUALITY = 0.18    # ...but one bar this good can join two good stretches
LENGTHS = (1, 2, 4, 8)   # loop lengths in bars
STEADY = 0.12            # a bar whose tempo is off by more than 12% has a bad beat grid
LOCAL_TEMPO = 4          # ...off from the bars around it (this many either side), so a record
                         # that changes tempo between sections (a break record) still counts;
                         # 0 compares with the whole song's tempo instead
# Tuned on the user's own chops from their sample archive (Dec 2026): with these three the
# finder offered 49% of the sections they had chopped, against 24% before, on 40 songs that
# weren't used for tuning (tools/finder_eval.py).
PRESENCE_DB = 30         # a part this many dB under its own loudest counts as not playing:
                         # wide, so a soft intro (often the most sampleable bit) still counts
STEM_ACROSS = True       # a stem stretch may run across bars that are alone on the record
INTRO_BOOST = 0.5        # loops near the start of the song score up to 1.5x (63% of the
RUN_REPEAT = 0.6         # a second pick from a stretch that already gave one scores this much
                         # less, so other sections get a turn first
SPLIT_KINDS = ("break",)  # parts whose stretches split where the pattern changes (see _split)
SPLIT_SAME = 0.8         # neighbouring bars this alike are the same pattern played again...
SPLIT_NEW = 0.6          # ...and a bar this unlike the one before starts a new pattern
INTRO_WIDTH = 0.2        # user's chops start in the first tenth), fading over this share


@dataclass
class Pick:
    kind: str
    start: int          # beat index
    end: int            # beat index (exclusive: the loop ends where this beat starts)
    bars: int
    source: str         # "mix" (straight off the record) or "stem" (separated)
    score: float
    exposure: float     # share of the sound that is this part, 0..1
    repeat: float       # how much the next/previous stretch matches, 0..1
    presence: float     # how loud the part is compared to its loudest parts, 0..1
    rank: int = 0
    fresh: bool = False  # the first pick from its stretch (a section nothing else came from)

    @property
    def n_beats(self) -> int:
        return self.end - self.start


@dataclass
class _Bar:
    s: int
    e: int
    quality: float
    natural: bool
    exposure: float
    presence: float
    steady: bool


def _zscore(F: np.ndarray) -> np.ndarray:
    return (F - F.mean(0)) / (F.std(0) + 1e-9)


def _cos(a: np.ndarray, b: np.ndarray) -> float:
    return float(a @ b / (np.linalg.norm(a) * np.linalg.norm(b) + 1e-9))


def _bar_spans(t: Track) -> list[tuple[int, int]]:
    db = [int(i) for i in t.downbeat_idx]
    last = len(t.beats) - 1
    spans = [(a, b) for a, b in zip(db[:-1], db[1:]) if b - a >= 2]
    if len(db) > 1:  # the bar after the last bar line, if the song runs that long
        bar_len = int(np.median(np.diff(db)))
        if db[-1] + bar_len <= last:
            spans.append((db[-1], db[-1] + bar_len))
    return spans


class _Scorer:
    def __init__(self, t: Track):
        self.t = t
        self.groups = list(t.energy)
        self.E = np.stack([t.energy[g] for g in self.groups])
        self.total = self.E.sum(0) + 1e-12
        self.ref = {
            g: np.percentile(t.energy[g][t.energy[g] > 0], 95) if np.any(t.energy[g] > 0) else 1.0
            for g in self.groups
        }
        self.ref_mix = np.percentile(self.total, 95)
        self.song_beat = float(np.median(np.diff(t.beats)))

    def local_beat(self, s: int, e: int) -> float:
        """The usual beat length around beats s..e: the median over LOCAL_TEMPO bars either side."""
        if not LOCAL_TEMPO:
            return self.song_beat
        reach = 4 * LOCAL_TEMPO
        b = self.t.beats[max(s - reach, 0):min(e + reach, len(self.t.beats) - 1) + 1]
        return float(np.median(np.diff(b)))

    def energy(self, g: str, s: int, e: int) -> np.ndarray:
        return self.E[self.groups.index(g), s:e]

    def exposure(self, g: str, s: int, e: int) -> float:
        return float(self.energy(g, s, e).sum() / self.total[s:e].sum())

    def bar(self, kind: str, s: int, e: int) -> _Bar:
        g = GROUP_FOR[kind]
        eg = self.energy(g, s, e)
        share = eg / self.total[s:e]
        exposure = self.exposure(g, s, e)

        intervals = np.diff(self.t.beats[s:e + 1])
        steady = bool(
            abs(intervals.mean() / self.local_beat(s, e) - 1) < STEADY and intervals.std() / intervals.mean() < STEADY
        )

        # the quieter beats of the bar decide: a part that drops out halfway isn't "there"
        quiet = np.percentile(eg, 25)
        if 10 * np.log10(quiet / self.ref_mix + 1e-12) < -30:
            return _Bar(s, e, 0.0, False, exposure, 0.0, steady)  # stem bleed, not a part
        presence = float(np.clip((10 * np.log10(quiet / self.ref[g] + 1e-12) + PRESENCE_DB) / PRESENCE_DB, 0, 1))

        natural = exposure >= MIX_EXPOSURE[kind] and np.percentile(share, 10) >= MIX_EXPOSURE[kind] - 0.2
        if kind == "break":
            fit = exposure ** 1.5 * (1.0 if natural else 0.7)
        elif kind == "melody":
            vocal_share = self.exposure("vocals", s, e)
            fit = (0.4 + 0.6 * exposure) * (1 - 0.5 * vocal_share) * (1.0 if natural else 0.85)
        elif kind == "bass":
            fit = float(np.clip(self.t.onsets_per_beat[g][s:e].mean(), 0.3, 1.0))  # a moving line
        else:
            fit = 0.4 + 0.6 * exposure
        return _Bar(s, e, presence * fit, natural, exposure, presence, steady)


def _length_fit(kind: str, bars: int) -> float:
    """Best at the usual length for this kind, a little less one step either side."""
    return 1.3 - 0.15 * abs(np.log2(bars / PREF_BARS[kind]))


def _stretches(bars: list[_Bar], kind: str, force_source: str) -> list[tuple[list[int], str]]:
    """Runs of neighbouring bars that are good for this kind and come from the same source."""

    def src(b: _Bar) -> str:
        return force_source if force_source != "auto" else ("mix" if b.natural else "stem")

    def good(b: _Bar) -> bool:
        return b.steady and b.quality >= BAR_MIN_QUALITY

    runs: list[tuple[list[int], str]] = []
    for i, b in enumerate(bars):
        joined = runs and runs[-1][0][-1] == i - 1 and bars[i - 1].e == b.s and runs[-1][1] == src(b)
        if good(b) and joined:
            runs[-1][0].append(i)
        elif good(b):
            runs.append(([i], src(b)))

    # a single weaker bar between two good stretches (a fill, a pickup note) joins them
    merged: list[tuple[list[int], str]] = []
    for run in runs:
        if merged:
            prev, psrc = merged[-1]
            gap = run[0][0] - prev[-1]
            if gap == 2 and psrc == run[1]:
                mid = bars[prev[-1] + 1]
                ok = mid.steady and mid.quality >= BRIDGE_QUALITY
                if psrc == "mix":
                    ok = ok and mid.exposure >= MIX_EXPOSURE[kind] - 0.15
                if ok and bars[prev[-1]].e == mid.s and mid.e == bars[run[0][0]].s:
                    merged[-1] = (prev + [prev[-1] + 1] + run[0], psrc)
                    continue
        merged.append(run)

    if STEM_ACROSS and force_source == "auto":
        # The stem can always be used, so good bars make one stem stretch even where some of
        # them are also alone on the record (the record-only runs above stay as well).
        across: list[list[int]] = []
        for i, b in enumerate(bars):
            if good(b) and across and across[-1][-1] == i - 1 and bars[i - 1].e == b.s:
                across[-1].append(i)
            elif good(b):
                across.append([i])
        have = {tuple(r) for r, s in merged if s == "stem"}
        merged += [(r, "stem") for r in across
                   if tuple(r) not in have and len({src(bars[i]) for i in r}) > 1]
    return merged


def _split(run: list[int], bars: list[_Bar], F: np.ndarray) -> list[list[int]]:
    """Cut a stretch where one repeating pattern gives way to another (a record of different
    breaks, or a groove that changes for the chorus), so each pattern is its own section.
    A cut comes before a bar that repeats in the next bar, sounds unlike the bar before it and
    unlike the last pattern that repeated: a one-bar fill in a groove doesn't cut it, and
    neither does the groove coming back after the fill."""

    def sim(i: int, j: int) -> float:
        a, b = F[bars[i].s:bars[i].e], F[bars[j].s:bars[j].e]
        n = min(len(a), len(b))
        return _cos(a[:n].ravel(), b[:n].ravel())

    out = [[run[0]]]
    known = None   # a bar of the last pattern that repeated
    for k in range(1, len(run)):
        prev, i = run[k - 1], run[k]
        if sim(prev, i) > SPLIT_SAME:
            known = i
        elif (known is not None and k + 1 < len(run) and sim(i, run[k + 1]) > SPLIT_SAME
              and sim(prev, i) < SPLIT_NEW and sim(known, i) < SPLIT_NEW):
            out.append([])
            known = i
        out[-1].append(i)
    return out


def find(t: Track, kinds: list[str], max_bars: int, top: int, force_source: str = "auto",
         min_bars: int = 1) -> list[Pick]:
    sc = _Scorer(t)
    spans = _bar_spans(t)
    feats = {g: _zscore(t.features[g]) for g in sc.groups}
    lengths = [L for L in LENGTHS if min_bars <= L <= max_bars] or [max_bars]

    picks: list[Pick] = []
    for kind in kinds:
        g = GROUP_FOR[kind]
        bars = [sc.bar(kind, s, e) for s, e in spans]

        # every loop that fits inside a stretch, longest and phrase-aligned first
        cands: list[tuple[float, int, Pick]] = []
        runs = _stretches(bars, kind, force_source)
        if kind in SPLIT_KINDS:
            runs = [(part, src) for run, src in runs for part in _split(run, bars, feats[g])]
        for run_id, (run, source) in enumerate(runs):
            fits = [L for L in lengths if L <= len(run)]
            if not fits:
                continue
            # a stretch long enough for a whole phrase only gives whole phrases; shorter
            # loops come only from stretches that are themselves short
            floor = min(PREF_BARS[kind], max(fits))
            for L in fits:
                if L < floor:
                    continue
                for off in range(len(run) - L + 1):
                    idx = run[off:off + L]
                    s, e = bars[idx[0]].s, bars[idx[-1]].e
                    quality = float(np.mean([bars[i].quality for i in idx]))
                    n = e - s
                    here = feats[g][s:e].ravel()
                    sims = []
                    if e + n <= t.n_intervals:
                        sims.append(_cos(here, feats[g][e:e + n].ravel()))
                    if s - n >= 0:
                        sims.append(_cos(here, feats[g][s - n:s].ravel()))
                    repeat = float(np.clip(max(sims), 0, 1)) if sims else 0.3
                    aligned = off % L == 0  # phrases start where the stretch starts, in 2s/4s/8s
                    score = quality * (0.7 + 0.3 * repeat) * _length_fit(kind, L) * (1.0 if aligned else 0.9)
                    if INTRO_BOOST:
                        score *= 1 + INTRO_BOOST * np.exp(-t.beats[s] / (INTRO_WIDTH * t.beats[-1]))
                    p = Pick(kind, s, e, L, source, score, sc.exposure(g, s, e), repeat,
                             float(np.mean([bars[i].presence for i in idx])))
                    cands.append((score, run_id, p))

        # best first; a candidate from a stretch that already gave a pick goes back in the queue
        # once with its score cut by RUN_REPEAT
        heap = [(-score, i, False) for i, (score, _, _) in enumerate(cands)]
        heapq.heapify(heap)
        chosen: list[Pick] = []
        used_runs: set[int] = set()
        while heap:
            neg, i, cut = heapq.heappop(heap)
            _, run_id, c = cands[i]
            if run_id in used_runs and not cut and RUN_REPEAT < 1.0:
                heapq.heappush(heap, (neg * RUN_REPEAT, i, True))
                continue
            if any(c.start < o.end and o.start < c.end for o in chosen):
                continue
            # a stretch can give a second sample, but not a leftover stub shorter than usual
            if run_id in used_runs and c.bars < PREF_BARS[kind]:
                continue

            # the same riff repeated later in the song is not a new sample
            def same(o: Pick) -> bool:
                n = min(o.n_beats, c.n_beats)
                return _cos(feats[g][c.start:c.start + n].ravel(), feats[g][o.start:o.start + n].ravel()) > 0.9

            if any(same(o) for o in chosen):
                continue
            c.rank = len(chosen) + 1
            c.fresh = run_id not in used_runs
            chosen.append(c)
            used_runs.add(run_id)
            if len(chosen) == top:
                break
        picks.extend(chosen)
    if t.loop_file:
        picks = _whole_loop(t, sc, picks, kinds)
    return picks


def _whole_loop(t: Track, sc: _Scorer, picks: list[Pick], kinds: list[str]) -> list[Pick]:
    """A loop file: the whole file is the sample, first in the lane of what it mostly is (drums:
    breaks, a bass line: bass, a voice: vocals, otherwise melody). Loops off the record in the
    same file are the same audio, so they go; loops from a stem stay (the bass of a loop, say)."""
    n = t.n_intervals
    share = {k: sc.exposure(GROUP_FOR[k], 0, n) for k in ("break", "bass", "vocals")}
    kind = max(share, key=share.get)
    if share[kind] < 0.6:
        kind = "melody"
    if kind not in kinds:
        return picks
    whole = Pick(kind, 0, n, max(1, len(t.downbeat_idx) - 1), "mix",
                 max([p.score for p in picks] + [1.0]), sc.exposure(GROUP_FOR[kind], 0, n), 1.0, 1.0,
                 rank=1, fresh=True)
    rest = [p for p in picks if p.kind != kind and p.source != "mix"]
    return [whole] + rest


# how good an extra pick from a new section must be, against the kind's best (see shown()).
# Breaks are lower so a break record shows its loops; on the archive songs this adds about 1.4
# boxes a song and finds a little more of the user's chops (dev 59% -> 61%, hold 52% -> 54%)
SHOWN_FLOOR = {"break": 0.5, "melody": 0.7, "bass": 0.7, "vocals": 0.7}


def shown(picks: list[Pick], top: int, most: int = 32, floor: dict[str, float] | None = None) -> list[Pick]:
    """The picks to show for each kind: the first `top`, then more while each comes from a
    section nothing else came from and scores well enough (SHOWN_FLOOR), up to `most`.
    A record of many different loops (a break record) gets one per loop; a song gets `top`."""
    floor = floor or SHOWN_FLOOR
    out = []
    for kind in dict.fromkeys(p.kind for p in picks):
        ps = [p for p in picks if p.kind == kind]
        best = max(p.score for p in ps)
        keep = ps[:top]
        for p in ps[top:]:
            if len(keep) >= most:
                break
            if p.fresh and p.score >= floor.get(kind, 0.7) * best:
                keep.append(p)
        out += keep
    return out


def bar_map(t: Track) -> list[dict]:
    """Every bar of the song with how good it is for each kind, for drawing the song lanes.
    quality is 0..1 (0.3 is the bar to clear); mix says the part plays on its own there."""
    sc = _Scorer(t)
    rows = []
    for s, e in _bar_spans(t):
        q, mix = {}, {}
        for kind in KINDS:
            b = sc.bar(kind, s, e)
            q[kind] = round(float(b.quality), 3)
            mix[kind] = bool(b.natural and b.steady)
        rows.append({"start": int(s), "end": int(e), "quality": q, "mix": mix})
    return rows
