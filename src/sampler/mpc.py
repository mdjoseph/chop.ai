"""Write MPC drum programs (.xpm) so a folder of chops loads straight onto pads.

The template is an empty drum program saved by the user's own MPC (software 2.13), so every
field is one their MPC wrote itself; only pad sample assignments and the program name change.
Pad settings stay at what their MPC saves and what they use on chops anyway: mono,
polyphony 1, one-shot, no time-stretch.

In the program, instrument N is pad N (1 = A01, 17 = B01). A layer names its sample without
the extension; the MPC looks for it next to the .xpm file. Chops are regions of one loop WAV
(SliceIndex 129 + SliceStart/SliceEnd), the way MPC 3.x stores chops made in Pad mode.
"""

from __future__ import annotations

import copy
import xml.etree.ElementTree as ET
from functools import lru_cache
from pathlib import Path

TEMPLATE = Path(__file__).parent / "templates" / "drum_program.xpm"
# SliceIndex values, as the user's MPC writes them: 0..n = a slice marker stored in the WAV,
# 128 = the whole file, 129 = the pad's own region (SliceStart/SliceEnd), also the value an
# empty layer carries.
WHOLE_SAMPLE = "128"
PAD_REGION = "129"
NO_SAMPLE = "129"


@lru_cache(maxsize=1)
def _template() -> ET.Element:
    return ET.parse(TEMPLATE).getroot()


def _set(parent: ET.Element, tag: str, value: str) -> None:
    el = parent.find(tag)
    if el is None:
        raise ValueError(f"template layer has no <{tag}>")
    el.text = value


def write_drum_program(path: Path, name: str, pads: dict[int, tuple[str, tuple[int, int] | None]],
                       tune: float = 0.0) -> None:
    """pads: pad number (1 = A01) -> (sample name without .wav, region).
    region (start, end) in frames makes the pad play just that stretch of the sample, the way
    the MPC stores chops made in Pad mode, so the chop points can still be moved on the MPC.
    region None plays the whole sample. tune: semitones on every used pad (the MPC repitches
    like a turntable: down is slower and lower)."""
    coarse = int(round(tune))
    fine = int(round((tune - coarse) * 100))
    root = copy.deepcopy(_template())
    _set(root.find("Program"), "ProgramName", name)
    for inst in root.iter("Instrument"):
        n = int(inst.get("number"))
        if n in pads:
            _set(inst, "TuneCoarse", str(coarse))
            _set(inst, "TuneFine", str(fine))
        for k, layer in enumerate(inst.findall("Layers/Layer")):
            if k == 0 and n in pads:
                sample, region = pads[n]
                start, end = region if region else (0, 0)  # end 0 = to the end of the file
                _set(layer, "Active", "True")
                _set(layer, "SampleName", sample)
                _set(layer, "SampleFile", "")
                _set(layer, "SliceIndex", PAD_REGION if region else WHOLE_SAMPLE)
                _set(layer, "SliceStart", str(start))
                _set(layer, "SliceEnd", str(end))
                _set(layer, "SliceLoopStart", str(start))
            else:
                _set(layer, "SampleName", "")
                _set(layer, "SampleFile", "")
                _set(layer, "SliceIndex", NO_SAMPLE)
                _set(layer, "SliceStart", "0")
                _set(layer, "SliceEnd", "0")
                _set(layer, "SliceLoopStart", "0")
    body = ET.tostring(root, encoding="unicode", short_empty_elements=False)
    path.write_text('<?xml version="1.0" encoding="UTF-8"?>\n\n' + body + "\n", encoding="utf-8")
