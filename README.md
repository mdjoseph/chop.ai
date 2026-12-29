# chop.ai

Feed it a song, get back drum breaks, melodies, bass lines and vocal phrases, each cut on the
bar line and chopped into pieces for the MPC. There's a command-line tool (`chop`) and a web app
that runs on your own computer (`chop-ui`).

![chop.ai: a song zoomed in, with lanes of found breaks, melody, bass and vocals, a break open in the editor with its chops, effects rack and MPC pads, and kept samples in the tray](docs/screenshot.png)

## Install

From source: Linux, Windows or an Apple Silicon Mac, with [uv](https://docs.astral.sh/uv/). ffmpeg is used if installed,
otherwise a bundled copy.

```
git clone git@github.com:mdjoseph/chop.ai.git && cd chop.ai
uv sync                       # Python 3.12 env with CPU-only torch, about 1.5 GB
uv run chop-ui                # or: uv run chop song.mp3
```

The first song downloads the separation and beat models once (about 150 MB). Analysing a song
takes about 3 minutes on a CPU; after that it's cached and opens instantly.

### Windows

Download `chop.ai.exe` from the [releases](https://github.com/mdjoseph/chop.ai/releases) page
and double-click it. Nothing else to install. It's one big file (about 300 MB) because it carries
its own Python, PyTorch and everything else it needs; it takes a few seconds to start, then opens the app in
the browser. The black window that stays open is the app: close it to quit.

Windows will probably warn "Windows protected your PC", because the file isn't signed: click
**More info**, then **Run anyway**. Songs go in `Music\chop-library`, kits in `Music\chops`, and
an MPC or SD card plugged in over USB shows up as an export destination.

**Updates**: from v0.3.0 the app checks GitHub for a newer release when it starts (one anonymous
request; nothing is sent about you or your songs). If there is one, the sidebar offers it:
**Update** downloads it next to the running app and checks it against the release's SHA-256,
**Restart now** swaps it in and restarts, and the open page reloads itself. If the app sits
somewhere it can't write (e.g. Program Files), download the new one by hand instead.
`chop.ai.exe --no-update-check` (or `CHOP_NO_UPDATE_CHECK=1`) turns the check off; × on the bar
hides it until the next version. v0.2.0 and older can't update themselves: replace them by hand once.

The `.exe` is built by GitHub on Windows (`.github/workflows/windows.yml`, from
`packaging/chop.spec`), which also analyses, chops and exports a test song with it
(`tools/smoke_test.py`) and updates itself from a fake release (`tools/update_test.py`) before
keeping it.

### Mac

For Apple Silicon Macs (M1 or newer) on macOS 14 Sonoma or newer; PyTorch no longer builds for
Intel Macs. Download `chop.ai-mac.zip` from the [releases](https://github.com/mdjoseph/chop.ai/releases)
page, unzip it if Safari hasn't, drag **chop.ai** into **Applications** and open it. It has no
window: it lives in the menu bar as **chop**, opens the app in the browser, and the menu has
**Open chop.ai**, **Show log** and **Quit chop.ai**.

The app isn't signed with an Apple Developer ID, so the first time macOS says it can't check it
for malicious software, or that it "Not Opened". Click **Done**, then go to **System Settings >
Privacy & Security**, scroll down to the message about chop.ai and click **Open Anyway**. You
only do this once. (Or, in Terminal: `xattr -dr com.apple.quarantine /Applications/chop.ai.app`.)

Songs go in `Music/chop-library`, kits in `Music/chops`, and an MPC drive or SD card mounted in
Finder shows up as an export destination. Updates work as on Windows, once chop.ai is in
Applications (macOS runs apps opened straight from Downloads from a locked copy, which can't
replace itself). The Mac app is built by GitHub on a Mac (`.github/workflows/mac.yml`), with the
same test song and update test.

## Command line

```
chop ~/Music/sample-test/song.mp3                 # into ~/Music/chops/, chop count set by length
chop song.mp3 -c 4,8,12,16                        # every chop count
chop song.mp3 -k break -b 2 -n 6                  # only breaks, at most 2 bars, top 6
chop song.mp3 -m hits                             # even chops, each nudged onto the nearest hit
chop *.mp3                                        # a whole folder
```

## Output

```
~/Music/chops/<song>/
  report.txt                    what was found, where in the song, tempo, key
  brk1 2bar 92bpm mix/
    <song>-brk1-loop.wav        the whole loop, starts just ahead of the first hit
    <song>-brk1-8.xpm           MPC drum kit: chops on A01-A08, whole loop on B01
    <song>-brk1-pattern-A.mid   the sequencer's patterns for this kit, if it has any (web app)
    chops/<song>-brk1-01.wav    each chop as its own WAV, if you ask for them (below)
  mel1 2bar 92bpm stem/
  mel2 4bar 92bpm mix fx/       effects printed in (web app)
  bas1 ...
  vox1 ...
```

WAV, 44.1 kHz, 24 bit, which the MPC Live loads directly. Each folder name gives the loop length,
tempo, and whether it was cut:

- **mix**: straight off the record, because that part was playing on its own there (an open
  break, a bare keys intro). This is the clean way.
- **stem**: pulled out of the full mix by source separation. Gives you parts that never play
  alone, but can sound a little watery.

`--source mix` or `--source stem` forces one or the other.

## On the MPC

Copy a sample's folder (or the whole song folder) to the MPC's drive, browse to it and load
the `.xpm`. Every chop is a region of the one loop WAV, set on its own pad from A01, the way
MPC 3.x keeps chops made in Pad mode, so you can still move any chop's start or end on the MPC.
B01 plays the whole loop. With `-c 8,16` you get one `.xpm` per count, all on the same WAV.

The program is built from an empty drum program saved on the author's MPC (software 2.13), so the
pads have the settings the author uses anyway: mono, polyphony 1, one-shot, no stretch. Keep the
`.xpm` next to its WAV; the MPC finds the sample by name in the same folder.

## Chop modes

- `grid` (default): even divisions. They follow the drummer's actual beats, so a live record
  that drifts still lines up. 12 over a bar = 8th-note triplets.
- `hits`: even spacing, each cut moved onto the nearest drum hit or note start.
- `free`: the strongest hits wherever they land.

## Defaults come from the author's own projects

`tools/study_mpc.py` + `tools/study_audio.py` went through 382 regions sampled in 110 of the
author's MPC projects (2019-2025). What they showed, and what the defaults now do:

| | breaks | melody / vocals / music with drums |
|---|---|---|
| usual length | 2 bars (else 1) | 4 bars (else 8) |
| usual chop | 8 even at any length | 1 per beat: 2 bars → 8, 4+ bars → 16 (or left as a loop) |

80% of chops were even, 89% of regions started on a beat, 83% were a whole number of bars, and
only 2% were full-mix chunks: nearly everything was a part playing on its own. Re-run with:

```
uv run python tools/study_mpc.py /run/media/$USER/MPC/Projects --json study.json
uv run python tools/study_audio.py study.json study_audio.json    # ~10 min
uv run python tools/summarise_audio.py study_audio.json
```

## How it works

1. Demucs (`htdemucs_6s`) splits the song into drums, bass, vocals, guitar, piano, other.
2. beat_this finds beats and bar lines; each beat is then snapped onto its actual attack
   (to within about 1 ms).
   Bar lines are cleaned up: double-time (over 150 bpm) is folded to half-time, and stray
   bar lines every 2 beats are dropped so every bar has the song's real length.
3. Every bar is scored per kind: how alone the part is and how loud it is. Neighbouring bars
   that pass (allowing one weaker bar in between, like a fill) form a stretch, and each
   stretch gives whole phrases of the usual length for the kind (above), starting where the
   stretch starts; shorter loops only come from stretches that are themselves short. Bars with an unsteady beat grid break a stretch
   (judged against the bars around them, so a record that changes tempo between loops is fine). Repeats of the same riff
   are dropped, and kinds with nothing good in the song come back empty instead of padded.
   `--max-bars` / `--min-bars` limit the loop length (default 1 to 8).
   Loudness is judged over a wide range, so a soft intro still counts, and loops near the
   start of a record rank higher (up to 1.5x), since that's where most of the author's chops
   come from. Tuned against the author's sample archive: on songs that weren't used for tuning, the
   app now offers 54% of the sections the author actually chopped (24% before tuning)
   (`tools/finder_eval.py`).
   Each section gets a pick before any section gets a second one, and the app shows 6 per
   part plus one for every further section that's good enough, up to 32, so a break record
   full of different loops shows them all. Drum stretches are split where one repeating
   pattern gives way to another (a one-bar fill doesn't count), so each loop is its own section.
4. Each pick is cut "on 0": every pad starts where both channels are at zero (within -54 dB),
   found up to 10 ms before the cut and never after it, so pads can't click and never start late.
   `--no-zero` keeps the older, lighter snap to the nearest zero crossing. Every slice also ends with a 3 ms fade.

Stems and beat grids are cached in `~/.cache/sampler/` (about 50-100 MB per song, 16-bit FLAC),
so re-running a song with different settings takes seconds. Delete the folder to reclaim space.
Separation is seeded, so a song always gives the same stems and picks.

## Web interface

```
chop-ui                                           # opens http://127.0.0.1:8765 in the browser
chop-ui --library ~/Music/digs --out ~/Music/chops
chop-ui --port 8800 --no-browser
chop-ui --phone                                   # a phone on the same Wi-Fi can use it too
```

Runs on this computer only, unless started with `--phone`. The left side is the library (`~/Music/sample-test` by default):
drop songs onto it and press Analyse (about 3 minutes a song, one at a time in the background).
Songs are kept in one folder per day they were added (`2026-12-05/`), shown as dated folders
you can open and close, newest first. A song copied straight into the library folder gets filed
under the day it arrived, and dropping in a song that's already there doesn't make a copy.
A song that's been analysed opens instantly. Hover a song and click × to delete it: that removes
the file and its analysis (exported kits stay).

- **Lanes**: breaks, melody, bass, vocals across the whole song. Bright bars are where that part
  plays alone on the record; dim bars only exist as a stem. Boxes are the samples it found.
  Click a box to open it, drag across a lane to grab your own bars, click the waveform to listen.
  Scroll over them to zoom in (down to 2 seconds), shift+scroll or drag the bar underneath to
  move along, Fit (or `0`) to see the whole song again; `=` and `-` zoom too. While the song
  plays zoomed in, the view turns the page to follow it.
- **Editor**: source (record or a stem), start/end/move a bar at a time, 4/8/12/16 chops,
  even/on hits/free, tune. Drag a chop line to move it (it snaps back to where the audio is at 0). The "on 0" button
  turns that off or on for one sample; new samples always start with it on.
- **Effects**: hi-pass, lo-pass, EQ, transient shaper, compressor, reverb and clipper, each
  sample with its own settings. Click a module's name to turn it on; drag a knob up or down
  (shift for fine, double-click to reset). The modules run in a chain in the order they're
  numbered: drag one by its header to move it. The effects are printed into the exported WAV,
  from the same render the pads play, before tune (the MPC pitches the printed WAV). The loop
  is rendered as if it had been playing round, so a reverb tail runs from its end into its
  start, like resampling a running loop. With "on 0", a cut the effects left on sound gets a
  0.5 ms fade so the pad doesn't click. **dry** plays the sample without them, to compare.
  **stereo | mono**: mono sums left and right after the effects, and the kit gets a mono WAV
  (its folder name ends in "mono").
- **Tempo**: **stretch** changes a sample's tempo and keeps its pitch (it's split at its hits;
  each hit's first 20 ms is kept as it is and lands on its new spot, and only what rings on
  after it is stretched); **speed** plays it faster or slower like the record at another speed,
  so the pitch follows. It goes to the tempo typed on the sample, or, left empty, the project
  tempo at the bottom of the page, so every kit can come out at the same tempo; half to double
  the original. It happens before the chops are found and before the effects, and the kit is
  written at the new tempo (folder name: `brk1 2bar 90bpm mix stretch`). Kept samples that
  follow the project tempo follow it at export too, with their chops in the same places.
- **Loop files**: a file of up to 30 seconds that's a whole number of bars (a loop from a pack,
  a 2- or 4-bar bounce) is taken as one loop: the whole file, start to end to the frame, is
  the sample, chopped as usual, plus anything worth taking from its stems.
- **Loop songs**: a whole song that's one loop played over and over (a beat tape track, a
  library loop record, a rap over a loop) is heard as that loop: its length is measured from
  the sound to a fraction of a millisecond and the song gets an exact grid at the loop's own
  tempo. The loop comes first, at its own length (an 8-bar loop isn't cut into 4s), from where
  it starts after any intro, the first time round with no voice over it, and exactly a whole
  number of times round long so it plays round seamlessly. The song's line says "one 4-bar
  loop, 8 times round". Other times round that differ (a voice over it, a fill) are still offered.
- **Record in**: **● Record in** under Add songs records from a turntable (through a phono
  preamp or a mixer), a mixer or an audio interface plugged into the computer. Pick the input,
  set the level so the CLIP light stays dark (**monitor** plays it through chop.ai if you can't
  hear it already), press **Space** or **●** to start and stop. The silence before the needle
  drops and after it lifts is trimmed (you can see what's kept, and listen); **Add to library
  and analyse** saves it as a 24-bit WAV at the input's own rate in today's folder and analyses
  it, and it opens when it's ready. The audio is taken raw: no noise suppression or automatic
  gain. The browser asks once to use the input. It works on the computer itself, not from a phone.
- **Pads**: laid out like the MPC, A01 bottom left. Keys as in the MPC software: Z X C V,
  A S D F, Q W E R, 1 2 3 4. Space plays the loop, Esc stops, P plays the song; **?** (or the
  ? by the logo) shows every key and how the overview and editor work.
- **Tour**: the first time chop.ai opens it offers a guided tour, a spotlight on each part of
  the page in turn with a note on what it does (→ ← to step, Esc to end). The page keeps
  working under it, so you can try each part as you go. Take it again from the **?** panel.
- **MIDI pads**: **connect** under the tempo box plays the pads from a pad controller (Chrome
  or Edge; the browser asks once). Notes 36–51 are A01–A16 and 52 is the whole loop, which is
  what most pad controllers send on bank A; **MPC classic** is the MPC's note map; **learn**
  takes whatever yours sends: hit A01 to A16, then the whole-loop pad (Esc to stop early).
  **vel** plays harder hits louder; off, every hit is full level. Close other music software
  that has the controller open first: on Windows only one program can use it at a time.
- **Keep** (K) puts the sample in the tray at the bottom; **Export kits** writes every kept
  sample, with your chops, tuning and effects, to `~/Music/chops` or a mounted drive (`<drive>/Chops`).
  Nothing is written to a drive unless you pick it and press Export. The tray is saved in the
  browser, so it survives reloads and restarts; exporting a sample again replaces its old folder.
  Tick **chop WAVs** to also get every chop as its own WAV in a `chops` folder inside the kit,
  numbered like the pads, with Tune printed in: for an SP, a DAW, or anything that doesn't load
  MPC programs. (`chop --chop-wavs` does the same from the command line.)
- The page reopens the last song you had open.

### Sequence

**Sequence** (bottom left, or top right on a phone) turns the kept samples into a sketchpad, like
an SP-303's pattern sequencer, to hear what the chops could become before you take them to the MPC.

- **Kits and patterns**: each kept sample is a kit with its own patterns, A to H, of 1, 2, 4 or 8
  bars. The kit plays as kept: its chops, tune, tempo and effects, one hit at a time (a new hit
  cuts off the last, like the pads).
- **Record** (R, or ●): one bar of clicks, then play the pads from the keys, the screen or a MIDI
  controller. The pattern loops while you add more. Hits snap to **Quantize** (off keeps them
  where you played them); **Swing** moves the off-beat 16ths later (50% straight, 66% a triplet feel).
- **Step grid**: click a step to add a hit, click it again to take it out; click a pad's name to hear it.
  **copy** makes a new pattern from this one for a variation; a longer length repeats what's there.
- **Loop** (Space) plays every kit's current pattern together, so you can layer them while you record.
  **M** and **S** mute and solo a kit; **Level** sets its volume.
- **Song**: click a bar on a kit's row to put its current pattern there, click a block to take it
  out, click the bar numbers to set where it plays from. **P** plays it; **Bounce WAV** renders the
  whole song to a 24-bit WAV.
- **MIDI for the MPC**: **Export kits** also writes each kit's patterns into its folder as MIDI
  files (`…-pattern-A.mid`, exactly the pattern's length so it loops), and **MIDI** downloads the
  song as one file with a track per kit. The notes are the kit programs' pads (A01 is note 36,
  A02 37…), so on the MPC load the kit's program on a track, import the MIDI file into it, and it
  plays the same chops. Swing is in the timing, and the tempo is in the file.
- **Tempo** is the project tempo: kits set to stretch or speed follow it. A kit at another tempo
  still plays its chops, and the sequencer says so.
- Ctrl+Z undoes. Everything is saved in the browser.

### On your phone

Start chop.ai with `--phone` (or `CHOP_PHONE=1`) and a phone on the same Wi-Fi can use it: the
computer still does the analysis, the phone plays and edits. The address and a 6-digit PIN are
printed when it starts and shown in the **?** panel. Open the address in Chrome on the phone and
enter the PIN once; the phone stays signed in, also after chop.ai restarts. Five wrong PINs lock
it for a minute. The computer itself never needs the PIN.

On a phone the page stacks into one column: **☰ Songs** opens the library, the pads come right
under the loop, and everything that's dragged with a mouse (cut lines, knobs, effect modules,
lanes) works with a finger. Swipe up and down to scroll. Export kits offers **This phone (zip)**:
all kept samples come down as one zip, ready to copy to the MPC's card or USB drive. A USB-C pad
controller plugged into the phone works with **connect** as on the computer.

Away from home, a private network such as Tailscale on the computer and the phone reaches it the
same way. Don't forward the port on your router: the PIN keeps out the neighbours, not the internet.

## Dev

```
uv run python tests/make_test_song.py /tmp/test.wav   # synthetic song with known sections
uv run python tools/browser_check.py URL out.png 'js…'  # drive the UI in headless Chrome
```

`tools/` also holds the scripts used to study the author's MPC archive and tune the finder
against it (`inventory_samples.py`, `locate_chops.py`, `finder_test.py`, `finder_eval.py`,
`diagnose_misses.py`).

## License

MIT, see [LICENSE](LICENSE).
