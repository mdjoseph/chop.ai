"""Standard MIDI files of the sequencer's patterns and song, for the MPC.

Notes are the drum programs' pad notes: A01 is 36, A02 37 and so on (the PadNoteMap in
templates/drum_program.xpm), so a pattern played into a kit's program hits the same chops.
Times are in beats (quarter notes), with any swing already in them: the file plays what was heard.
"""

from __future__ import annotations

from dataclasses import dataclass

PPQ = 960                    # ticks per beat: fine enough for hits played off the grid
FIRST_PAD_NOTE = 36          # A01


@dataclass
class Hit:
    t: float                 # beats from the start
    pad: int                 # 1 = A01
    v: float                 # velocity, 0..1
    len: float               # beats


def _vlq(n: int) -> bytes:
    out = [n & 0x7F]
    n >>= 7
    while n:
        out.append(0x80 | (n & 0x7F))
        n >>= 7
    return bytes(reversed(out))


def _meta(kind: int, data: bytes) -> bytes:
    return bytes([0xFF, kind]) + _vlq(len(data)) + data


def _name(s: str) -> bytes:
    return _meta(0x03, s.encode("ascii", "replace")[:64])


def _tempo(bpm: float) -> bytes:
    return _meta(0x51, round(60_000_000 / bpm).to_bytes(3, "big"))


TIME_SIG = _meta(0x58, bytes([4, 2, 24, 8]))   # 4/4


def _track(head: list[bytes], hits: list[Hit], end_beats: float, channel: int = 0) -> bytes:
    """One MTrk chunk: the head events at tick 0, the hits as note on/off, ending at end_beats."""
    end = round(end_beats * PPQ)
    events: list[tuple[int, int, bytes]] = [(0, 0, e) for e in head]
    by_note: dict[int, list[Hit]] = {}
    for h in hits:
        by_note.setdefault(FIRST_PAD_NOTE + h.pad - 1, []).append(h)
    for note, hs in by_note.items():
        hs.sort(key=lambda h: h.t)
        for i, h in enumerate(hs):
            on = round(h.t * PPQ)
            if on >= end or not 0 <= note <= 127:
                continue
            off = on + max(1, round(h.len * PPQ))
            if i + 1 < len(hs):             # the same pad again: let go before it's hit again
                off = min(off, max(on + 1, round(hs[i + 1].t * PPQ)))
            off = min(off, end)
            vel = max(1, min(127, round(h.v * 127)))
            events.append((on, 2, bytes([0x90 | channel, note, vel])))
            events.append((max(off, on + 1), 1, bytes([0x80 | channel, note, 0])))
    events.sort(key=lambda e: (e[0], e[1]))   # at the same tick: offs before ons
    body, now = bytearray(), 0
    for tick, _, data in events:
        body += _vlq(tick - now) + data
        now = tick
    body += _vlq(max(0, end - now)) + _meta(0x2F, b"")
    return b"MTrk" + len(body).to_bytes(4, "big") + bytes(body)


def _file(fmt: int, tracks: list[bytes]) -> bytes:
    return b"MThd" + (6).to_bytes(4, "big") + fmt.to_bytes(2, "big") + len(tracks).to_bytes(2, "big") \
        + PPQ.to_bytes(2, "big") + b"".join(tracks)


def pattern_midi(name: str, bpm: float, bars: int, hits: list[Hit]) -> bytes:
    """One pattern as a one-track file, exactly bars long so it loops on the MPC."""
    return _file(0, [_track([_name(name), _tempo(bpm), TIME_SIG], hits, bars * 4)])


def song_midi(bpm: float, bars: int, tracks: list[tuple[str, list[Hit]]]) -> bytes:
    """The song: a tempo track, then one track per kit, each on its own channel."""
    end = bars * 4
    out = [_track([_name("chop.ai song"), _tempo(bpm), TIME_SIG], [], end)]
    for i, (name, hits) in enumerate(tracks):
        out.append(_track([_name(name)], hits, end, channel=i % 16))
    return _file(1, out)
