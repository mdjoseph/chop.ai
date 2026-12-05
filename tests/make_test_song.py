"""Build a synthetic song with known sections, to check that `chop` finds them.

90 bpm, 4/4, starts 0.5 s in. Bar n (1-based) starts at 0.5 + (n-1) * 2.667 s.
  bars 1-2   drums alone            -> should come out as a break cut from the mix
  bars 3-6   drums + bass + keys
  bars 7-8   keys alone             -> should come out as a melody cut from the mix
  bars 9-12  drums + bass + keys + voice
  bars 13-14 drums + bass           -> bass line source
"""

import sys

import numpy as np
import soundfile as sf

SR = 44100
BPM = 90
BEAT = 60 / BPM
BAR = 4 * BEAT
OFFSET = 0.5
N_BARS = 14
rng = np.random.default_rng(7)
total = int((OFFSET + N_BARS * BAR + 1.0) * SR)
tracks = {k: np.zeros(total) for k in ("drums", "bass", "keys", "voice")}


def at(t):
    return int(round((OFFSET + t) * SR))


def add(name, start, sig):
    a = at(start)
    b = min(a + len(sig), total)
    tracks[name][a:b] += sig[: b - a]


def env(n, attack, decay):
    t = np.arange(n) / SR
    return np.minimum(t / attack, 1.0) * np.exp(-t / decay)


def kick():
    n = int(0.4 * SR)
    t = np.arange(n) / SR
    f = 50 + 90 * np.exp(-t / 0.03)
    return 0.9 * np.sin(2 * np.pi * np.cumsum(f) / SR) * env(n, 0.001, 0.12)


def snare():
    n = int(0.25 * SR)
    t = np.arange(n) / SR
    return 0.5 * (rng.normal(0, 1, n) * env(n, 0.001, 0.06) + 0.6 * np.sin(2 * np.pi * 190 * t) * env(n, 0.001, 0.05))


def hat():
    n = int(0.06 * SR)
    x = rng.normal(0, 1, n)
    x = np.diff(x, prepend=0)  # crude high-pass
    return 0.15 * x * env(n, 0.0005, 0.015)


def note(freq, dur, kind):
    n = int(dur * SR)
    t = np.arange(n) / SR
    if kind == "bass":
        return 0.45 * (np.sin(2 * np.pi * freq * t) + 0.3 * np.sin(4 * np.pi * freq * t)) * env(n, 0.005, 0.5)
    if kind == "keys":  # electric-piano-ish
        mod = np.sin(2 * np.pi * freq * t) * 1.5 * np.exp(-t / 0.4)
        return 0.12 * np.sin(2 * np.pi * freq * t + mod) * env(n, 0.003, 1.2)
    # voice: vibrato and a few harmonics, slow attack
    vib = 1 + 0.01 * np.sin(2 * np.pi * 5.5 * t)
    ph = 2 * np.pi * np.cumsum(freq * vib) / SR
    x = sum(a * np.sin(k * ph) for k, a in ((1, 1.0), (2, 0.5), (3, 0.35), (4, 0.2), (5, 0.1)))
    return 0.12 * x * np.minimum(t / 0.05, 1.0) * np.minimum((dur - t) / 0.05, 1.0)


def mtof(m):
    return 440 * 2 ** ((m - 69) / 12)


CHORDS = [[57, 60, 64, 67], [50, 53, 57, 60]]  # Am7, Dm7
BASS = [[45, 45, 52, 43], [38, 38, 45, 40]]
VOICE = [[76, 74, 72, 69], [72, 74, 77, 76]]


def drums_bar(b):
    s = b * BAR
    for beat in range(4):
        if beat in (0, 2):
            add("drums", s + beat * BEAT, kick())
        if beat in (1, 3):
            add("drums", s + beat * BEAT, snare())
        add("drums", s + beat * BEAT, hat())
        add("drums", s + beat * BEAT + BEAT / 2, hat())
    add("drums", s + 2.5 * BEAT, kick())


for b in range(N_BARS):
    bar_no = b + 1
    if bar_no in (1, 2) or 3 <= bar_no <= 6 or 9 <= bar_no <= 14:
        drums_bar(b)
    if 3 <= bar_no <= 14 and not 7 <= bar_no <= 8:
        for i, m in enumerate(BASS[b % 2]):
            add("bass", b * BAR + i * BEAT, note(mtof(m), BEAT * 0.9, "bass"))
    if 3 <= bar_no <= 12:
        for i in range(2):
            for m in CHORDS[b % 2]:
                add("keys", b * BAR + i * 2 * BEAT, note(mtof(m), 2 * BEAT, "keys"))
    if 9 <= bar_no <= 12:
        for i, m in enumerate(VOICE[b % 2]):
            add("voice", b * BAR + i * BEAT, note(mtof(m), BEAT * 0.95, "voice"))

mix = sum(tracks.values())
mix = 0.8 * mix / np.abs(mix).max()
out = sys.argv[1] if len(sys.argv) > 1 else "test_song.wav"
sf.write(out, np.stack([mix, mix], 1), SR, subtype="PCM_16")
print(f"wrote {out} ({len(mix) / SR:.1f} s)")
