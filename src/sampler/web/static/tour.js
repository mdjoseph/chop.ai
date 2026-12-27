// ------------------------------------------------------------------ tour
// A guided walk through the page: a spotlight on one part at a time and a card that says what it
// does. The page stays live under it, so each part can be tried as you go. → / ← step, Esc ends.
// Uses app.js's globals ($, S, openSong, escapeHtml); loaded after it.

const TOUR = [
  { title: "Welcome to chop.ai",
    body: `chop.ai finds the samples in a song, chops them onto pads and exports them as kits for the MPC.
      This tour goes through every part of the page in about two minutes. The page keeps working
      while it runs, so try things as you go.`,
    hint: matchMedia("(pointer: coarse)").matches ? "" : `<kbd>→</kbd> next · <kbd>←</kbd> back · <kbd>Esc</kbd> end` },
  { lib: true, sel: "#drop", title: "Add songs",
    body: `Drop songs here, or click to pick them. Each one is analysed once, about 3 minutes:
      it's split into drums, bass, melody and vocals, its beats and bars are found, and the best loops are picked out.
      After that it opens instantly.` },
  { lib: true, sel: "#recBtn", title: "Record in",
    body: `Sampling from a turntable? Plug it into the computer (through a phono preamp, a mixer or an audio interface)
      and record straight in. Set the level so the CLIP light stays dark, press <b>●</b>, drop the needle, press it again
      to stop. The silence around the record is trimmed, then it's added to the library and analysed like any song.`,
    hint: `In the recorder, <kbd>Space</kbd> starts and stops it. It works on the computer itself, not from a phone.` },
  { lib: true, sel: ["#songs", "#libpath"], title: "Your library",
    body: `Songs are grouped by the day you added them; click a day to fold it. Click a song to open it,
      or <b>Analyse</b> if it's new. Hover a song and click <b>×</b> to delete it with its analysis.
      The folder they live in is shown at the bottom.` },
  { lib: true, sel: "#update", when: () => !$("#update").hidden, title: "Updates",
    body: `A new version is out. <b>Update</b> downloads it in the background, then <b>Restart now</b> swaps it in.
      <b>×</b> hides this until the version after.` },

  { need: true, sel: ".songhead", title: "The song",
    body: `Length, tempo, key, bars and how many samples were found. If the whole song is one loop
      played over and over, it says so here.`,
    hint: `<kbd>P</kbd> or ▶ plays the song.` },
  { need: true, sel: "#wave", title: "The waveform",
    body: `Click anywhere to listen from there. Scroll to zoom in, Shift+scroll to move along,
      or use the bar and buttons underneath.`,
    hint: `<kbd>+</kbd> <kbd>−</kbd> zoom · <kbd>0</kbd> the whole song` },
  { need: true, sel: "#lanes", title: "The samples it found",
    body: `One lane each for breaks, melody, bass and vocals. A box is bright where that part plays alone
      on the record, dim where it's only there as a stem. Click a box to open it.
      Drag across a lane to grab your own bars.` },
  { need: true, sel: ".edhead", title: "The open sample",
    body: `Its name (brk1, mel2…), how long it is and where it comes from.
      <b>Keep</b> adds it to the kits you'll export, with everything you set below. Press it again after a change to update it.`,
    hint: `<kbd>K</kbd> keeps it.` },
  { need: true, sel: [".controls .group:nth-child(1)", ".controls .group:nth-child(2)", ".controls .group:nth-child(3)", ".controls .group:nth-child(4)"],
    title: "Where the loop sits",
    body: `<b>From</b> takes the loop from the record or from one stem, so you can grab the drums
      without the bass under them. <b>Start</b>, <b>End</b> and <b>Move</b> shift its edges, or the whole loop, a bar at a time.` },
  { need: true, sel: [".controls .group:nth-child(5)", ".controls .group:nth-child(6)", ".controls .group:nth-child(7)"],
    title: "How it's chopped",
    body: `<b>Chops</b>: 4, 8, 12 or 16 pads. <b>Cut</b>: <i>even</i> slices on the grid, <i>on hits</i> moves each slice
      to the nearest hit, <i>free</i> cuts on the strongest hits. <b>on 0</b> starts every chop where the
      waveform crosses zero, so pads don't click. <b>Tune</b> shifts the pitch in semitones.` },
  { need: true, sel: ".loopwrap", title: "The chops",
    body: `The loop with its cuts. Click a chop to hear it. Drag a cut line to move it; it settles on
      the nearest quiet point and plays that pad.` },
  { need: true, sel: ".padbank", title: "The pads",
    body: `A01–A16 play the chops, B01 the whole loop, laid out like the MPC.`,
    hint: `Try it: <kbd>Z</kbd><kbd>X</kbd><kbd>C</kbd><kbd>V</kbd> · <kbd>A</kbd><kbd>S</kbd><kbd>D</kbd><kbd>F</kbd> ·
      <kbd>Q</kbd><kbd>W</kbd><kbd>E</kbd><kbd>R</kbd> · <kbd>1</kbd><kbd>2</kbd><kbd>3</kbd><kbd>4</kbd>` },
  { need: true, sel: "#playLoop", title: "Play the loop",
    body: `Plays the loop round and round, with its effects. Everything you change is heard straight away.`,
    hint: `<kbd>Space</kbd> or <kbd>L</kbd> starts and stops it.` },
  { need: true, sel: [".side .srow:nth-child(1)", ".side .srow:nth-child(2)", "#tnote"], title: "Tempo",
    body: `<b>stretch</b> changes the tempo and keeps the pitch. <b>speed</b> works like a record at another speed:
      the pitch follows. Type a bpm for this sample, or leave it empty to follow the <b>Project</b> tempo at the bottom.` },
  { need: true, sel: ["#midiOn", "#midiMore", "#midiNote"], title: "MIDI pads",
    body: `<b>connect</b> plays the pads from a pad controller. Pick the note map your controller uses,
      or <b>learn</b> it by hitting each pad in turn. <b>vel</b>: hit harder, play louder.` },
  { need: true, sel: "#fx", title: "Effects",
    body: `A chain of seven effects, printed into the export. Click a module's name to switch it on,
      drag its knobs up and down (Shift for fine moves, double-click to reset).
      Drag a module by its name to change the order; the numbers show the chain.` },
  { need: true, sel: ".fxhead", title: "Stereo, dry and reset",
    body: `<b>mono</b> sums the sample to one channel; the kit gets a mono WAV. <b>dry</b> lets you hear it without
      effects to compare; the export keeps them. <b>reset</b> turns every effect off.` },

  { sel: "#kept", title: "Kept samples",
    body: `Everything you keep collects here, from any song. Click one to open it again, <b>×</b> to drop it.` },
  { sel: ["#viewSeg", "#viewSeg2"], title: "Sequence",
    body: `<b>Sequence</b> turns the kept samples into a sketchpad, like an SP-303: record each kit's pads into
      patterns, play them layered together, and lay them out bar by bar into a song. <b>Chop</b> brings you back here.` },
  { seq: true, sel: ".seqbar", title: "Play and record",
    body: `▶ plays every kit's current pattern together, round and round, so you can layer them.
      <b>●</b> records into the kit below: one bar of clicks, then play its pads and the pattern keeps looping while you add more.
      Hits snap to <b>Quantize</b> (off keeps them where you played them); <b>Swing</b> pushes the off-beat 16ths later.`,
    hint: `<kbd>Space</kbd> plays · <kbd>R</kbd> records · <kbd>Ctrl</kbd>+<kbd>Z</kbd> undoes` },
  { seq: true, sel: ".seqpat .seqhead", title: "The kit's patterns",
    body: `Each kept sample is a kit with its own patterns, A to H. <b>+</b> adds one, <b>copy</b> makes a variation of this one.
      <b>Bars</b> sets its length (longer repeats what's there), <b>Level</b> the kit's volume.` },
  { seq: true, sel: ["#sqGridWrap", "#sqPads"], title: "Steps and pads",
    body: `Every hit in the pattern, a row per pad. Click a step to add a hit, click it again to take it out;
      click a pad's name to hear it. Play the pads from the keys, the screen or a MIDI controller: while <b>●</b> is on they're recorded.`,
    hint: `<kbd>Z</kbd><kbd>X</kbd><kbd>C</kbd><kbd>V</kbd> · <kbd>A</kbd><kbd>S</kbd><kbd>D</kbd><kbd>F</kbd> ·
      <kbd>Q</kbd><kbd>W</kbd><kbd>E</kbd><kbd>R</kbd> · <kbd>1</kbd><kbd>2</kbd><kbd>3</kbd><kbd>4</kbd>` },
  { seq: true, sel: ".seqsong", title: "The song",
    body: `A row per kit, a column per bar. Click a bar on a kit's row to put its current pattern there, click a block
      to take it out; click the bar numbers to set where it plays from. <b>M</b> and <b>S</b> mute and solo a kit.
      <b>Bounce WAV</b> renders the song; <b>MIDI</b> saves it for the MPC, a track per kit.`,
    hint: `<kbd>P</kbd> plays the song.` },
  { sel: [".projbpm", ".chopwavs", "#dest", "#export"], title: "Export kits",
    body: `<b>Project</b> is the tempo samples set to stretch or speed follow, and the sequencer's tempo. Pick where the kits go, then
      <b>Export kits</b>: each sample gets a folder with its loop WAV and a drum program, chops on A01 onwards and
      the whole loop on the next bank, plus its sequencer patterns as MIDI files on the same pads. Load the folder on the MPC.
      Tick <b>chop WAVs</b> to also get every chop as its own WAV, for other samplers.` },
  { sel: ["#helpBtn", "#helpBtn2"], title: "That's it",
    body: `The <b>?</b> button lists every key, and you can take this tour again from there.` },
];

const NO_KITS = {
  seq: true, title: "Sequencing",
  body: `This is where the kits' patterns and the song go. Nothing is kept yet: keep a sample or two
    (<b>K</b>), then take the tour again from <b>?</b> to see the sequencer.` };

const NO_SONG = {
  title: "The song and the sample",
  body: `The next part of the tour is about a song and its samples, and no song is analysed yet.
    Add one, analyse it, then take the tour again from <b>?</b>.` };

const T = { i: -1, steps: [], hole: null, card: null, raf: 0, last: "", busy: false };

function tourSteps() {
  const haveSong = !!S.sample || S.songs.some((s) => s.state === "ready");
  const out = [];
  for (const st of TOUR) {
    if (st.when && !st.when()) continue;
    if (st.need && !haveSong) { if (!out.includes(NO_SONG)) out.push(NO_SONG); continue; }
    if (st.seq && !S.kept.size) { if (!out.includes(NO_KITS)) out.push(NO_KITS); continue; }
    out.push(st);
  }
  return out;
}

function startTour() {
  if ($("#helpDlg").open) $("#helpDlg").close();
  if (T.i >= 0) return;
  setMode("chop");
  T.steps = tourSteps();
  T.hole = document.createElement("div");
  T.hole.className = "tourhole";
  T.card = document.createElement("div");
  T.card.className = "tourcard";
  T.card.setAttribute("role", "dialog");
  T.card.setAttribute("aria-label", "Tour");
  document.body.append(T.hole, T.card);
  showStep(0);
  T.raf = requestAnimationFrame(placeTour);
}

function endTour() {
  if (T.i < 0) return;
  localStorage.setItem("chop.tour", "1");
  cancelAnimationFrame(T.raf);
  T.hole.remove(); T.card.remove();
  document.body.classList.remove("libopen");
  T.i = -1; T.last = "";
}

async function showStep(i) {
  if (i < 0 || i >= T.steps.length) return endTour();
  const st = T.steps[i];
  T.i = i;
  // on a phone the library is a drawer: open it for the library's stops, shut it for the rest
  if (matchMedia("(max-width: 760px)").matches) document.body.classList.toggle("libopen", !!st.lib);
  // the sequencer's stops show the sequencer; the song's and sample's stops the chop view
  if (st.seq) setMode("seq"); else if (st.need) setMode("chop");
  if (st.need && !S.sample) {
    // the song steps need a sample open: open the song from last time, or the first one ready
    T.busy = true;
    renderCard(st, "Opening a song…");
    const last = localStorage.getItem("chop.song");
    const s = S.songs.find((x) => x.name === last && x.state === "ready") || S.songs.find((x) => x.state === "ready");
    if (s) {
      await openSong(s.name);
      for (let k = 0; k < 50 && !S.sample; k++) await new Promise((r) => setTimeout(r, 100));
    }
    T.busy = false;
    if (T.i !== i) return;   // stepped away meanwhile
  }
  renderCard(st);
  const el = targets(st)[0];
  if (el) el.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function renderCard(st, wait = "") {
  const n = T.steps.length, i = T.i, last = i === n - 1;
  T.card.innerHTML = `
    <div class="tstep">${i + 1} / ${n}</div>
    <h4></h4>
    <p>${wait ? `<span class="twait">${wait}</span>` : st.body}</p>
    ${st.hint && !wait ? `<p class="thint">${st.hint}</p>` : ""}
    <div class="tnav">
      <button class="tend">${i === 0 ? "Not now" : "End tour"}</button>
      <span class="tgap"></span>
      ${i > 0 ? `<button class="tback">Back</button>` : ""}
      <button class="tnext primary">${last ? "Done" : i === 0 ? "Start" : "Next"}</button>
    </div>`;
  T.card.querySelector("h4").textContent = st.title;
  T.card.querySelector(".tend").onclick = endTour;
  T.card.querySelector(".tnext").onclick = () => showStep(i + 1);
  const back = T.card.querySelector(".tback");
  if (back) back.onclick = () => showStep(i - 1);
  T.last = "";
}

function targets(st) {
  if (!st.sel) return [];
  return [].concat(st.sel).flatMap((q) => [...document.querySelectorAll(q)])
    .filter((el) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
}

// follow the target every frame: the page moves under the tour (songs load, panels open)
function placeTour() {
  if (T.i < 0) return;
  T.raf = requestAnimationFrame(placeTour);
  const st = T.steps[T.i];
  const els = T.busy ? [] : targets(st);
  const vw = innerWidth, vh = innerHeight, pad = 6, gap = 14, m = 12;
  let r = null;
  for (const el of els) {
    const b = el.getBoundingClientRect();
    r = r ? { l: Math.min(r.l, b.left), t: Math.min(r.t, b.top), r: Math.max(r.r, b.right), b: Math.max(r.b, b.bottom) }
          : { l: b.left, t: b.top, r: b.right, b: b.bottom };
  }
  if (r) r = { l: Math.max(r.l - pad, 2), t: Math.max(r.t - pad, 2), r: Math.min(r.r + pad, vw - 2), b: Math.min(r.b + pad, vh - 2) };
  const cw = T.card.offsetWidth, ch = T.card.offsetHeight;
  let x, y;
  if (!r) {
    x = (vw - cw) / 2; y = (vh - ch) / 2;
  } else {
    const cx = (r.l + r.r) / 2, cy = (r.t + r.b) / 2;
    const spots = [
      { ok: vh - r.b - gap - m >= ch, x: cx - cw / 2, y: r.b + gap },     // below
      { ok: r.t - gap - m >= ch, x: cx - cw / 2, y: r.t - gap - ch },     // above
      { ok: vw - r.r - gap - m >= cw, x: r.r + gap, y: cy - ch / 2 },     // right
      { ok: r.l - gap - m >= cw, x: r.l - gap - cw, y: cy - ch / 2 },     // left
    ];
    let s = spots.find((p) => p.ok);
    if (!s) {
      // nowhere free: a corner, unless that covers the target (a tall one, like the library in
      // the phone's drawer). Then light up only its top and put the card under that.
      s = { x: vw - cw - m, y: vh - ch - m };
      const covers = s.x < r.r && s.x + cw > r.l && s.y < r.b && s.y + ch > r.t;
      const cut = vh - ch - gap - m;
      if (covers && cut - r.t >= 80) { r.b = cut; s = { x: cx - cw / 2, y: cut + gap }; }
    }
    x = s.x; y = s.y;
  }
  x = Math.max(m, Math.min(vw - cw - m, x));
  y = Math.max(m, Math.min(vh - ch - m, y));
  const key = r ? `${r.l},${r.t},${r.r},${r.b},${x},${y}` : `c,${x},${y}`;
  if (key === T.last) return;
  T.last = key;
  const h = T.hole.style;
  if (r) {
    T.hole.classList.remove("none");
    h.left = `${r.l}px`; h.top = `${r.t}px`; h.width = `${r.r - r.l}px`; h.height = `${r.b - r.t}px`;
  } else {
    T.hole.classList.add("none");
    h.left = `${vw / 2}px`; h.top = `${vh / 2}px`; h.width = h.height = "0px";
  }
  T.card.style.left = `${Math.round(x)}px`;
  T.card.style.top = `${Math.round(y)}px`;
}

// → ← Esc steer the tour; every other key still reaches the page (pads, space, K…)
window.addEventListener("keydown", (e) => {
  if (T.i < 0 || e.metaKey || e.ctrlKey || e.altKey) return;
  const el = e.target instanceof Element ? e.target : null;
  if (el && el.closest("input, textarea, select")) return;
  const go = { ArrowRight: 1, ArrowLeft: -1 }[e.key];
  if (go) { e.preventDefault(); e.stopImmediatePropagation(); if (!e.repeat) showStep(T.i + go); }
  else if (e.key === "Escape") { e.stopImmediatePropagation(); endTour(); }
}, true);

$("#tourBtn").onclick = startTour;

// the first time chop.ai opens: offer the tour (the first card has "Not now")
if (!localStorage.getItem("chop.tour")) {
  const offer = () => ($("#libpath").textContent ? startTour() : setTimeout(offer, 200));   // songs loaded
  setTimeout(offer, 600);
}
