// ------------------------------------------------------------------ sequencer
// A sketchpad for the kept kits, like the SP-303's pattern sequencer. Each kit (a kept sample)
// gets patterns A, B, C… of 1–8 bars, recorded live from the pads (with a count-in, quantised
// as you play) or tapped into the step grid. Loop plays every kit's current pattern together, so
// you can layer them while you record; the Song lays patterns out bar by bar into a whole track,
// and Bounce renders it to a WAV. Kits play with their chops, tune, tempo and effects, as kept.
// Uses app.js's globals; loaded after it. Everything is saved in the browser (chop.seq).

const BEATS = 4;                                   // 4/4
const PAT_LETTERS = "ABCDEFGH";
const QUANTS = [["off", 0], ["1/8", 2], ["1/8T", 3], ["1/16", 4], ["1/16T", 6], ["1/32", 8]];
const LOOKAHEAD = 0.12;                            // seconds scheduled ahead of the clock

const SQ = loadSeq();
const Q = {                                        // the transport
  mode: null, rec: false, t0: 0, b0: 0, sched: 0, end: 0, timer: 0, raf: 0,
  voices: new Set(), last: new Map(), buses: new Map(), skip: new WeakMap(), audio: new Map(),
  undo: [],
};

function loadSeq() {
  let d = {};
  try { d = JSON.parse(localStorage.getItem("chop.seq") || "{}"); } catch {}
  return { swing: 50, quant: 4, click: true, bars: 16, from: 0, focus: null, kits: {}, song: [], ...d };
}
let saveTimer = 0;
function saveSeq() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { localStorage.setItem("chop.seq", JSON.stringify(SQ)); }
    catch (e) { toast("Couldn't save the sequencer: " + e.message, true); }
  }, 200);
}
function snapshot() {                              // before every change, for undo
  Q.undo.push(JSON.stringify({ kits: SQ.kits, song: SQ.song, bars: SQ.bars }));
  if (Q.undo.length > 60) Q.undo.shift();
  $("#sqUndo").disabled = false;
}
function undo() {
  const u = Q.undo.pop();
  if (!u) return;
  Object.assign(SQ, JSON.parse(u));
  $("#sqUndo").disabled = !Q.undo.length;
  saveSeq(); renderSeq();
}

// ---------------------------------------------------------------- kits and patterns

const kits = () => [...S.kept.entries()].map(([key, k]) => ({ key, k }));
function kitData(key) {
  return SQ.kits[key] || (SQ.kits[key] = { cur: 0, vol: 0.8, mute: false, solo: false, pats: [{ bars: 2, notes: [] }] });
}
const curPat = (key) => { const d = kitData(key); return d.pats[Math.min(d.cur, d.pats.length - 1)]; };
const focusKey = () => (S.kept.has(SQ.focus) ? SQ.focus : (S.kept.keys().next().value || null));
const anySolo = () => kits().some(({ key }) => kitData(key).solo);
const audible = (key) => { const d = kitData(key); return !d.mute && (!anySolo() || d.solo); };

// the tempo the sequencer runs at: the project tempo, or else the first kit's own
function seqBpm() {
  if (S.projectBpm) return S.projectBpm;
  const first = kits()[0];
  return first ? +(targetBpm(first.k) || srcBpm(first.k) || 90).toFixed(1) : 90;
}

// a kit's audio as the pads play it: its loop at its tempo, effects printed, cut fades, mono
async function kitAudio(key) {
  const k = S.kept.get(key);
  if (!k) return null;
  const sig = JSON.stringify([k.song, k.start, k.end, k.source, k.zero, tempoQuery(k), k.fx, k.sumMono, k.cuts, k.length]);
  const have = Q.audio.get(key);
  if (have && have.sig === sig) return have.ready;
  const entry = { sig, buf: null, cuts: null, ready: null };
  entry.ready = (async () => {
    const q = `start=${k.start}&end=${k.end}&source=${k.source}&zero=${k.zero ? 1 : 0}${tempoQuery(k)}`;
    const wav = await (await api(`/api/songs/${encodeURIComponent(k.song)}/loop.wav?${q}`)).arrayBuffer();
    let buf = await ac().decodeAudioData(wav);
    const cuts = k.length && k.length !== buf.length ? k.cuts.map((c) => Math.round((c * buf.length) / k.length)) : k.cuts;
    if (fxActive(k.fx)) {
      buf = await renderWet(buf, fxOf({ fx: copyFx(k.fx) }));
      if (k.zero) buf = withCutFades(buf, cuts);
    }
    if (k.sumMono && buf.numberOfChannels > 1) {
      const m = new AudioBuffer({ numberOfChannels: 1, length: buf.length, sampleRate: SR });
      m.copyToChannel(monoOf(buf), 0);
      buf = m;
    }
    entry.buf = buf; entry.cuts = cuts;
    if (S.mode === "seq") renderSeq();
    return entry;
  })().catch((e) => { entry.error = e.message; if (S.mode === "seq") renderSeq(); return null; });
  Q.audio.set(key, entry);
  return entry.ready;
}
const loaded = (key) => { const a = Q.audio.get(key); return a && a.buf ? a : null; };
function loadAll() { for (const { key } of kits()) kitAudio(key); }

// ---------------------------------------------------------------- sound

function bus(ctx, key, cache) {
  let b = cache.get(key);
  if (!b) { b = ctx.createGain(); b.connect(ctx.destination); cache.set(key, b); }
  b.gain.value = audible(key) ? kitData(key).vol : 0;
  return b;
}
function setBuses() {
  for (const [key, b] of Q.buses) b.gain.setTargetAtTime(S.kept.has(key) && audible(key) ? kitData(key).vol : 0, ac().currentTime, 0.01);
}

// one hit: the chop to its end, cutting off the kit's last hit (one voice per kit, like the pads)
function hit(ctx, key, pad, v, t, buses, last, voices) {
  const a = loaded(key), k = S.kept.get(key);
  if (!a || !k || pad > a.cuts.length) return;
  const from = a.cuts[pad - 1], to = pad < a.cuts.length ? a.cuts[pad] : a.buf.length;
  const prev = last.get(key);
  if (prev && prev.end > t) {
    prev.g.gain.setTargetAtTime(0, t, 0.003);
    try { prev.src.stop(t + 0.03); } catch {}
  }
  const src = ctx.createBufferSource(), g = ctx.createGain();
  src.buffer = a.buf;
  src.playbackRate.value = 2 ** ((k.tune || 0) / 12);
  g.gain.value = v;
  src.connect(g).connect(bus(ctx, key, buses));
  src.start(t, from / SR, (to - from) / SR);
  const voice = { src, g, end: t + (to - from) / SR / src.playbackRate.value };
  last.set(key, voice);
  if (voices) { voices.add(voice); src.onended = () => voices.delete(voice); }
}

function click(ctx, t, down) {
  const o = ctx.createOscillator(), g = ctx.createGain();
  o.frequency.value = down ? 1760 : 1175;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(down ? 0.35 : 0.2, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.0001, t + 0.05);
  o.connect(g).connect(ctx.destination);
  o.start(t); o.stop(t + 0.06);
}

// swing moves the off-beat 16ths later: 50% is straight, 66% is a triplet feel
function swung(t) {
  const s = t * 4, r = Math.round(s);
  if (SQ.swing === 50 || Math.abs(s - r) > 1e-6 || r % 2 === 0) return t;
  return t + (SQ.swing / 100 - 0.5) * 0.5;
}

// every hit between beats b0 and b1: "loop" plays each kit's current pattern round and round,
// "song" plays the patterns laid out in the song
function eventsIn(mode, b0, b1) {
  const out = [];
  if (mode === "loop") {
    for (const { key } of kits()) {
      const p = curPat(key), L = p.bars * BEATS;
      for (const n of p.notes) {
        const t = swung(n.t);
        if (t >= L) continue;
        const skip = Q.skip.get(n) ?? -Infinity;
        for (let b = t + Math.max(0, Math.ceil((b0 - t) / L)) * L; b < b1; b += L)
          if (b >= 0 && b > skip) out.push({ b, key, pad: n.pad, v: n.v });
      }
    }
  } else {
    for (const pl of SQ.song) {
      if (!S.kept.has(pl.kit)) continue;
      const p = kitData(pl.kit).pats[pl.pat];
      if (!p) continue;
      const start = pl.bar * BEATS, end = start + p.bars * BEATS;
      if (end <= b0 || start >= b1) continue;
      for (const n of p.notes) {
        const b = start + swung(n.t);
        if (b >= b0 && b < b1 && b < end) out.push({ b, key: pl.kit, pad: n.pad, v: n.v });
      }
    }
  }
  return out.sort((x, y) => x.b - y.b);
}

const songEnd = () => Math.max(SQ.bars, ...SQ.song.filter((pl) => S.kept.has(pl.kit))
  .map((pl) => pl.bar + ((kitData(pl.kit).pats[pl.pat] || {}).bars || 0)));

// ---------------------------------------------------------------- transport

const spb = () => 60 / seqBpm();
const beatAt = (t) => Q.b0 + (t - Q.t0) / spb();
const timeAt = (b) => Q.t0 + (b - Q.b0) * spb();

function schedule() {
  if (!Q.mode) return;
  const ctx = ac(), now = ctx.currentTime;
  if (Q.mode === "song" && beatAt(now) >= Q.end) { seqStop(); return; }
  const to = beatAt(now + (document.hidden ? 1.5 : LOOKAHEAD));
  if (to <= Q.sched) return;
  for (const e of eventsIn(Q.mode, Q.sched, Q.mode === "song" ? Math.min(to, Q.end) : to))
    hit(ctx, e.key, e.pad, e.v, timeAt(e.b), Q.buses, Q.last, Q.voices);
  for (let b = Math.ceil(Q.sched - 1e-9); b < to; b++)
    if (b < 0 || (SQ.click && (Q.rec || Q.mode === "loop"))) click(ctx, timeAt(b), ((b % BEATS) + BEATS) % BEATS === 0);
  Q.sched = to;
}

function start(mode, countIn = false) {
  seqStop(false);
  stopAll();                                       // the chop view's loop and the song
  const ctx = ac();
  Q.mode = mode;
  Q.t0 = ctx.currentTime + 0.06;
  Q.b0 = mode === "song" ? SQ.from * BEATS : countIn ? -BEATS : 0;
  Q.sched = Q.b0;
  Q.end = songEnd() * BEATS;
  setBuses();
  schedule();
  Q.timer = setInterval(schedule, 25);
  animate();
  renderTransport();
}

function seqStop(render = true) {
  clearInterval(Q.timer);
  const now = S.ac ? S.ac.currentTime : 0;
  for (const v of Q.voices) { v.g.gain.setTargetAtTime(0, now, 0.005); try { v.src.stop(now + 0.05); } catch {} }
  Q.voices.clear(); Q.last.clear();
  Q.mode = null; Q.rec = false;
  cancelAnimationFrame(Q.raf);
  if (render) { renderTransport(); drawSongGrid(); drawPatGrid(); }
}

function toggleLoopPlay() { if (Q.mode === "loop") seqStop(); else start("loop"); }
function toggleSongPlay() {
  if (Q.mode === "song") return seqStop();
  if (!SQ.song.some((pl) => S.kept.has(pl.kit))) { toast("Put some patterns in the song first: click a bar on a kit's row"); return; }
  start("song");
}
function toggleRec() {
  if (Q.rec) { Q.rec = false; renderTransport(); return; }
  if (!focusKey()) return;
  snapshot();
  if (Q.mode !== "loop") start("loop", true);
  Q.rec = true;
  renderTransport();
}

// tempo changed while playing: carry on from the same beat
function retime() {
  if (!Q.mode) return;
  const now = ac().currentTime, b = beatAt(now);
  Q.b0 = b; Q.t0 = now;
}

// a pad hit from the screen, the keys or MIDI: sound it now, and record it if recording
function seqHit(pad, v = 1) {
  const key = focusKey();
  const a = key && loaded(key);
  if (!a || pad > a.cuts.length) return;
  const ctx = ac();
  hit(ctx, key, pad, v, ctx.currentTime, Q.buses, Q.last, Q.voices);
  flashSeqPad(pad, key);
  if (!Q.rec || Q.mode !== "loop") return;
  // where in the pattern it was heard: the speakers are a little behind the clock
  const lag = Math.min(0.2, (ctx.outputLatency || 0) + (ctx.baseLatency || 0));
  const heard = beatAt(ctx.currentTime - lag);
  if (heard < -0.25) return;                       // still counting in
  const p = curPat(key), L = p.bars * BEATS;
  const raw = ((heard % L) + L) % L;
  let t = SQ.quant ? Math.round(raw * SQ.quant) / SQ.quant : raw;
  if (t >= L - 1e-6) t = 0;
  t = +t.toFixed(4);
  p.notes = p.notes.filter((n) => !(n.pad === pad && Math.abs(n.t - t) < 1e-3));
  const n = { t, pad, v: +v.toFixed(3) };
  p.notes.push(n);
  // quantised forward onto a beat that hasn't been scheduled yet: don't play it twice
  const occ = heard + (t === 0 && raw > L / 2 ? L - raw : t - raw);
  if (occ >= Q.sched - 1e-6) Q.skip.set(n, occ + 1e-6);
  saveSeq();
  drawPatGrid(); drawSongGrid();
}

function flashSeqPad(pad, key) {
  const b = document.querySelector(`#sqPads .pad[data-pad="${pad}"]`), k = S.kept.get(key);
  if (!b || !k) return;
  b.classList.add("hit");
  b.style.background = COLOR[k.kind];
  b.style.boxShadow = `0 0 18px ${COLOR[k.kind]}aa`;
  requestAnimationFrame(() => requestAnimationFrame(() => { b.classList.remove("hit"); b.style.background = ""; b.style.boxShadow = ""; }));
}

function animate() {
  cancelAnimationFrame(Q.raf);
  const frame = () => { if (!Q.mode) return; drawPatGrid(); drawSongGrid(); Q.raf = requestAnimationFrame(frame); };
  Q.raf = requestAnimationFrame(frame);
}

// ---------------------------------------------------------------- view

function setMode(mode) {
  if (S.mode === mode) return;
  S.mode = mode;
  localStorage.setItem("chop.mode", mode);
  document.body.classList.toggle("seqmode", mode === "seq");
  $("#seq").hidden = mode !== "seq";
  for (const b of document.querySelectorAll(".viewseg button")) b.classList.toggle("on", b.dataset.v === mode);
  if (mode === "seq") { stopAll(); closeLibrary(); loadAll(); renderSeq(); }
  else { seqStop(); if (S.song) requestAnimationFrame(() => { sizeCanvases(); drawSong(); if (S.sample && S.sample.buffer) drawLoop(); }); }
  renderKept();
}
for (const b of document.querySelectorAll(".viewseg button")) b.onclick = () => setMode(b.dataset.v);

function renderSeq() {
  if (S.mode !== "seq") return;
  const has = S.kept.size > 0;
  $("#sqEmpty").hidden = has;
  for (const el of document.querySelectorAll("#seq .seqpanel")) el.hidden = !has;
  renderTransport();
  if (!has) return;
  const key = focusKey(), k = S.kept.get(key), d = kitData(key), p = curPat(key);
  SQ.focus = key;
  $("#sqTag").textContent = TAG[k.kind];
  $("#sqTag").style.background = COLOR[k.kind];
  $("#sqKit").textContent = k.name;
  const a = Q.audio.get(key);
  const own = targetBpm(k) || srcBpm(k), bpm = seqBpm();
  let meta = `${k.title || ""} · ${k.n} chops`;
  if (a && a.error) meta = `Couldn't load: ${a.error}`;
  else if (!loaded(key)) meta = "loading…";
  else if (own && Math.abs(own - bpm) > 0.5) meta += ` · at ${+own.toFixed(1)} bpm, not ${+bpm.toFixed(1)}: set its Tempo to stretch to follow`;
  $("#sqMeta").textContent = meta;
  $("#sqPats").innerHTML = d.pats.map((q, i) =>
    `<button data-p="${i}" class="${i === d.cur ? "on" : ""}" title="Pattern ${PAT_LETTERS[i]}: ${q.bars} bar${q.bars > 1 ? "s" : ""}, ${q.notes.length} hits">${PAT_LETTERS[i]}</button>`).join("")
    + (d.pats.length < PAT_LETTERS.length ? `<button data-p="new" title="A new empty pattern">+</button>` : "");
  for (const b of document.querySelectorAll("#sqLen button")) b.classList.toggle("on", +b.dataset.b === p.bars);
  $("#sqVol").value = Math.round(d.vol * 100);
  $("#sqCopy").disabled = d.pats.length >= PAT_LETTERS.length;
  $("#sqDel").disabled = d.pats.length < 2;
  renderSeqPads(key);
  drawSongGrid(); drawPatGrid();
}

function renderTransport() {
  const play = $("#sqPlay"), rec = $("#sqRec"), song = $("#sqPlaySong");
  play.textContent = Q.mode === "loop" ? "❚❚" : "▶";
  play.classList.toggle("on", Q.mode === "loop");
  song.textContent = Q.mode === "song" ? "❚❚" : "▶";
  song.classList.toggle("on", Q.mode === "song");
  rec.classList.toggle("on", Q.rec);
  $("#sqBpm").value = S.projectBpm || "";
  $("#sqBpm").placeholder = seqBpm();
  $("#sqSwing").value = SQ.swing;
  $("#sqQuant").value = SQ.quant;
  $("#sqClick").classList.toggle("on", SQ.click);
  $("#sqBars").textContent = SQ.bars;
  $("#sqBounce").disabled = $("#sqMidi").disabled = !SQ.song.some((pl) => S.kept.has(pl.kit));
  $("#sqUndo").disabled = !Q.undo.length;
}

function renderSeqPads(key) {
  const el = $("#sqPads"), a = loaded(key), k = S.kept.get(key), n = a ? a.cuts.length : k.n;
  el.innerHTML = "";
  for (const row of [13, 9, 5, 1]) {
    for (let pad = row; pad < row + 4; pad++) {
      const b = document.createElement("button");
      b.className = "pad" + (pad <= n ? "" : " off");
      b.dataset.pad = pad;
      b.innerHTML = `<span class="padname">A${String(pad).padStart(2, "0")}</span><span class="padlen"></span><span class="padkey">${KEY_FOR_PAD[pad]}</span>`;
      if (pad <= n) b.onpointerdown = (e) => { e.preventDefault(); seqHit(pad); };
      el.appendChild(b);
    }
  }
}

// ---------------------------------------------------------------- canvases

function fit(c, w, h) {
  const r = devicePixelRatio || 1;
  c.style.width = `${w}px`; c.style.height = `${h}px`;
  if (c.width !== Math.round(w * r) || c.height !== Math.round(h * r)) { c.width = Math.round(w * r); c.height = Math.round(h * r); }
  const g = c.getContext("2d");
  g.setTransform(r, 0, 0, r, 0, 0);
  g.clearRect(0, 0, w, h);
  return g;
}

// the song: a row per kit, a column per bar
const SG = { gutter: 150, ruler: 18, row: 30 };
function songLayout() {
  const box = $("#sqSongWrap"), bars = songEnd();
  const gutter = S.coarse ? 112 : SG.gutter;
  const bw = Math.max(S.coarse ? 34 : 22, (box.clientWidth - gutter) / bars);
  return { bars, gutter, bw, W: gutter + bw * bars, H: SG.ruler + SG.row * Math.max(1, S.kept.size) };
}
function drawSongGrid() {
  if (S.mode !== "seq" || !S.kept.size) return;
  const c = $("#sqSong"), L = songLayout(), g = fit(c, L.W, L.H), list = kits();
  g.font = "11px ui-monospace, monospace";
  g.textBaseline = "middle";
  // ruler, with the start marker
  for (let i = 0; i < L.bars; i++) {
    const x = L.gutter + i * L.bw;
    g.fillStyle = i % 4 === 0 ? "#8b8d93" : "#55585f";
    if (i % (L.bw < 28 ? 2 : 1) === 0) g.fillText(String(i + 1), x + 3, SG.ruler / 2);
  }
  const fx = L.gutter + SQ.from * L.bw;
  g.fillStyle = css("--accent");
  g.beginPath(); g.moveTo(fx, SG.ruler - 7); g.lineTo(fx + 8, SG.ruler - 7); g.lineTo(fx, SG.ruler); g.fill();
  list.forEach(({ key, k }, r) => {
    const y = SG.ruler + r * SG.row, d = kitData(key), focus = key === focusKey();
    g.fillStyle = focus ? "#26272c" : r % 2 ? "#141518" : "#17181b";
    g.fillRect(0, y, L.W, SG.row - 1);
    for (let i = 0; i <= L.bars; i++) {
      g.fillStyle = i % 4 === 0 ? "#2c2e33" : "#1f2024";
      g.fillRect(L.gutter + i * L.bw, y, 1, SG.row - 1);
    }
    // gutter: name, mute, solo
    g.fillStyle = COLOR[k.kind];
    g.fillRect(0, y, 3, SG.row - 1);
    g.fillStyle = audible(key) ? (focus ? "#e9e7e2" : "#cfcdc8") : "#55585f";
    g.font = `${focus ? 700 : 400} 12px system-ui, sans-serif`;
    g.fillText(clipText(g, k.name, L.gutter - 62), 10, y + SG.row / 2);
    g.font = "700 10px ui-monospace, monospace";
    for (const [i, lab, on, col] of [[0, "M", d.mute, "#e5484d"], [1, "S", d.solo, css("--accent")]]) {
      const bx = L.gutter - 50 + i * 24;
      g.fillStyle = on ? col : "#26282c";
      roundRect(g, bx, y + 6, 20, SG.row - 13, 4); g.fill();
      g.fillStyle = on ? "#111" : "#8b8d93";
      g.fillText(lab, bx + 7, y + SG.row / 2);
    }
    // the patterns placed in this row
    for (const pl of SQ.song) {
      if (pl.kit !== key) continue;
      const p = d.pats[pl.pat];
      if (!p) continue;
      const x = L.gutter + pl.bar * L.bw + 1, w = p.bars * L.bw - 2;
      g.fillStyle = COLOR[k.kind] + (audible(key) ? "cc" : "44");
      roundRect(g, x, y + 3, w, SG.row - 7, 5); g.fill();
      g.fillStyle = "#111";
      g.font = "700 11px ui-monospace, monospace";
      g.fillText(PAT_LETTERS[pl.pat], x + 6, y + SG.row / 2);
      // a sketch of its hits
      g.fillStyle = "#0006";
      for (const n of p.notes) g.fillRect(x + 16 + (n.t / (p.bars * BEATS)) * (w - 18), y + SG.row - 9, 1.5, 3);
    }
  });
  g.font = "11px ui-monospace, monospace";
  if (Q.mode === "song") {
    const b = beatAt(ac().currentTime) / BEATS;
    const x = L.gutter + b * L.bw;
    g.fillStyle = "#fff";
    g.fillRect(x, 0, 1.5, L.H);
  }
}
function clipText(g, s, w) {
  if (g.measureText(s).width <= w) return s;
  while (s.length > 1 && g.measureText(s + "…").width > w) s = s.slice(0, -1);
  return s + "…";
}
function roundRect(g, x, y, w, h, r) {
  g.beginPath();
  if (g.roundRect) g.roundRect(x, y, w, h, r); else g.rect(x, y, w, h);
}

$("#sqSong").onclick = (e) => {
  const c = e.currentTarget, rect = c.getBoundingClientRect(), L = songLayout();
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  if (y < SG.ruler) {                               // the ruler: where the song starts playing
    if (x >= L.gutter) { SQ.from = Math.max(0, Math.min(L.bars - 1, Math.floor((x - L.gutter) / L.bw))); saveSeq(); drawSongGrid(); }
    return;
  }
  const row = kits()[Math.floor((y - SG.ruler) / SG.row)];
  if (!row) return;
  const { key } = row, d = kitData(key);
  if (x < L.gutter) {
    if (x >= L.gutter - 50 && x < L.gutter - 30) { d.mute = !d.mute; }
    else if (x >= L.gutter - 26 && x < L.gutter - 6) { d.solo = !d.solo; }
    else SQ.focus = key;
    setBuses(); saveSeq(); renderSeq();
    return;
  }
  const bar = Math.floor((x - L.gutter) / L.bw);
  snapshot();
  const at = SQ.song.findIndex((pl) => pl.kit === key && bar >= pl.bar && bar < pl.bar + ((d.pats[pl.pat] || {}).bars || 1));
  if (at >= 0) SQ.song.splice(at, 1);              // a block: take it out
  else {                                            // an empty bar: this kit's current pattern, over anything there
    const len = curPat(key).bars;
    SQ.song = SQ.song.filter((pl) => pl.kit !== key || pl.bar + ((d.pats[pl.pat] || {}).bars || 1) <= bar || pl.bar >= bar + len);
    SQ.song.push({ kit: key, pat: Math.min(d.cur, d.pats.length - 1), bar });
    SQ.bars = Math.max(SQ.bars, bar + len);
  }
  SQ.focus = key;
  saveSeq(); renderSeq();
};

// the pattern: a row per pad, a column per step
const PG = { gutter: 46 };
function patLayout() {
  const key = focusKey(), p = curPat(key), a = loaded(key);
  const rows = a ? a.cuts.length : S.kept.get(key).n;
  const box = $("#sqGridWrap"), q = SQ.quant || 4, steps = p.bars * BEATS * q;
  const rh = S.coarse ? 26 : rows > 8 ? 17 : 24;
  const sw = Math.max(S.coarse ? 22 : 9, (box.clientWidth - PG.gutter) / steps);
  return { key, p, rows, q, steps, rh, sw, W: PG.gutter + sw * steps, H: rh * rows };
}
function drawPatGrid() {
  if (S.mode !== "seq" || !S.kept.size) return;
  const c = $("#sqGrid"), L = patLayout(), g = fit(c, L.W, L.H), k = S.kept.get(L.key);
  const col = COLOR[k.kind], beat = L.q, bar = L.q * BEATS;
  g.font = "700 10px ui-monospace, monospace";
  g.textBaseline = "middle";
  for (let r = 0; r < L.rows; r++) {
    const y = r * L.rh;
    g.fillStyle = r % 2 ? "#131417" : "#17181b";
    g.fillRect(PG.gutter, y, L.W - PG.gutter, L.rh - 1);
    g.fillStyle = "#8b8d93";
    g.fillText(`A${String(r + 1).padStart(2, "0")}`, 6, y + L.rh / 2);
  }
  for (let i = 0; i <= L.steps; i++) {
    const x = PG.gutter + i * L.sw;
    g.fillStyle = i % bar === 0 ? "#55585f" : i % beat === 0 ? "#2c2e33" : "#1d1e22";
    g.fillRect(x, 0, 1, L.H);
  }
  const len = L.p.bars * BEATS;
  for (const n of L.p.notes) {
    if (n.pad > L.rows || n.t >= len) continue;
    const x = PG.gutter + swung(n.t) * L.q * L.sw, y = (n.pad - 1) * L.rh;
    g.globalAlpha = 0.35 + 0.65 * n.v;
    g.fillStyle = col;
    roundRect(g, x + 1, y + 2, Math.max(4, L.sw - 2), L.rh - 5, 3); g.fill();
    g.globalAlpha = 1;
  }
  if (Q.mode === "loop") {
    const b = beatAt(ac().currentTime);
    if (b >= 0) {
      const x = PG.gutter + ((b % len) + len) % len * L.q * L.sw;
      g.fillStyle = Q.rec ? "#ff5a52" : "#fff";
      g.fillRect(x, 0, 1.5, L.H);
    }
  }
}

$("#sqGrid").onclick = (e) => {
  const L = patLayout(), rect = e.currentTarget.getBoundingClientRect();
  const x = e.clientX - rect.left, y = e.clientY - rect.top;
  const pad = Math.floor(y / L.rh) + 1;
  if (pad < 1 || pad > L.rows) return;
  if (x < PG.gutter) { seqHit(pad); return; }       // the pad's name: hear it
  const step = Math.floor((x - PG.gutter) / L.sw), t0 = step / L.q, t1 = (step + 1) / L.q;
  snapshot();
  const there = L.p.notes.filter((n) => n.pad === pad && n.t >= t0 - 1e-6 && n.t < t1 - 1e-6);
  if (there.length) L.p.notes = L.p.notes.filter((n) => !there.includes(n));
  else { L.p.notes.push({ t: +t0.toFixed(4), pad, v: 1 }); if (!Q.mode) seqHit(pad); }
  saveSeq(); drawPatGrid(); drawSongGrid();
};

// ---------------------------------------------------------------- controls

$("#sqPlay").onclick = toggleLoopPlay;
$("#sqPlaySong").onclick = toggleSongPlay;
$("#sqRec").onclick = toggleRec;
$("#sqUndo").onclick = undo;
$("#sqClick").onclick = () => { SQ.click = !SQ.click; saveSeq(); renderTransport(); };
$("#sqQuant").innerHTML = QUANTS.map(([n, q]) => `<option value="${q}">${n}</option>`).join("");
$("#sqQuant").onchange = (e) => { SQ.quant = +e.target.value; saveSeq(); drawPatGrid(); };
$("#sqSwing").onchange = (e) => {
  const v = Math.round(+e.target.value);
  SQ.swing = v >= 50 && v <= 75 ? v : 50;
  saveSeq(); renderTransport(); drawPatGrid();
};
$("#sqBpm").onchange = (e) => {
  retime();
  const p = $("#projBpm");
  p.value = e.target.value;
  p.onchange({ target: p });                       // the same as the tray's project tempo
  loadAll(); retime(); renderTransport();
};
$("#sqBarsLess").onclick = () => { snapshot(); SQ.bars = Math.max(1, SQ.bars - 4); SQ.from = Math.min(SQ.from, songEnd() - 1); saveSeq(); renderSeq(); };
$("#sqBarsMore").onclick = () => { snapshot(); SQ.bars = Math.min(256, songEnd() + 4); saveSeq(); renderSeq(); };
$("#sqVol").oninput = (e) => { kitData(focusKey()).vol = e.target.value / 100; setBuses(); saveSeq(); };
$("#sqPats").onclick = (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const d = kitData(focusKey());
  if (b.dataset.p === "new") { snapshot(); d.pats.push({ bars: curPat(focusKey()).bars, notes: [] }); d.cur = d.pats.length - 1; }
  else d.cur = +b.dataset.p;
  saveSeq(); renderSeq();
};
$("#sqCopy").onclick = () => {
  const key = focusKey(), d = kitData(key), p = curPat(key);
  if (d.pats.length >= PAT_LETTERS.length) return;
  snapshot();
  d.pats.push({ bars: p.bars, notes: p.notes.map((n) => ({ ...n })) });
  d.cur = d.pats.length - 1;
  toast(`Copied ${PAT_LETTERS[d.pats.indexOf(p)]} to ${PAT_LETTERS[d.cur]}`);
  saveSeq(); renderSeq();
};
$("#sqDel").onclick = () => {
  const key = focusKey(), d = kitData(key);
  if (d.pats.length < 2) return;
  const i = d.cur, used = SQ.song.filter((pl) => pl.kit === key && pl.pat === i).length;
  if (!confirm(`Delete pattern ${PAT_LETTERS[i]}${used ? ` and its ${used} place${used > 1 ? "s" : ""} in the song` : ""}?`)) return;
  snapshot();
  d.pats.splice(i, 1);
  SQ.song = SQ.song.filter((pl) => !(pl.kit === key && pl.pat === i));
  for (const pl of SQ.song) if (pl.kit === key && pl.pat > i) pl.pat--;
  d.cur = Math.max(0, i - 1);
  saveSeq(); renderSeq();
};
$("#sqClear").onclick = () => {
  const p = curPat(focusKey());
  if (!p.notes.length) return;
  snapshot(); p.notes = []; saveSeq(); renderSeq();
};
// longer: what's there repeats to fill it; shorter: hits past the end go (undo brings them back)
$("#sqLen").onclick = (e) => {
  const b = e.target.closest("button");
  if (!b) return;
  const p = curPat(focusKey()), bars = +b.dataset.b;
  if (bars === p.bars) return;
  snapshot();
  const L = p.bars * BEATS, M = bars * BEATS;
  if (bars > p.bars) { const one = p.notes.filter((n) => n.t < L); p.notes = []; for (let o = 0; o < M; o += L) for (const n of one) if (n.t + o < M) p.notes.push({ ...n, t: n.t + o }); }
  else p.notes = p.notes.filter((n) => n.t < M);
  p.bars = bars;
  saveSeq(); renderSeq();
};

// keys while the sequencer is showing; returns true when it used the key
function seqKey(e) {
  const k = e.key.toLowerCase();
  if ((e.ctrlKey || e.metaKey) && k === "z") { e.preventDefault(); undo(); return true; }
  if (e.ctrlKey || e.metaKey || e.altKey) return false;
  if (k === " ") { e.preventDefault(); if (!e.repeat) toggleLoopPlay(); return true; }
  if (e.repeat) return true;
  if (k === "p") { toggleSongPlay(); return true; }
  if (k === "r") { toggleRec(); return true; }
  if (k === "escape") { seqStop(); return true; }
  if (PAD_KEYS[k]) { e.preventDefault(); seqHit(PAD_KEYS[k]); return true; }
  return false;
}

// ---------------------------------------------------------------- MIDI
// The patterns go into each kit's export folder as MIDI files and the song downloads as one, a
// track per kit; notes are the kit programs' pad notes (A01 = 36). Swing is in the times, and
// each hit lasts as long as its chop, or until the kit's next hit (one voice per kit).

function chopBeats(key, pad) {
  const k = S.kept.get(key), a = loaded(key);
  const cuts = a ? a.cuts : k.cuts, len = a ? a.buf.length : k.length;
  if (!cuts || pad > cuts.length) return 0.25;
  const frames = (pad < cuts.length ? cuts[pad] : len) - cuts[pad - 1];
  return frames / SR / 2 ** ((k.tune || 0) / 12) / spb();
}

// hits {t (beats, swing in), pad, v} -> the same with len, inside span beats
function midiHits(key, hits, span) {
  const hs = hits.filter((h) => h.t >= 0 && h.t < span).sort((x, y) => x.t - y.t);
  return hs.map((h, i) => {
    const next = i + 1 < hs.length ? hs[i + 1].t : span;
    const len = Math.max(1 / 64, Math.min(chopBeats(key, h.pad), next - h.t));
    return { t: +h.t.toFixed(5), pad: h.pad, v: +Math.max(0, Math.min(1, h.v)).toFixed(3), len: +len.toFixed(5) };
  });
}

// a kit's patterns with hits in them, for the export
function seqPatternsFor(key) {
  const d = SQ.kits[key];
  if (!d) return [];
  return d.pats.map((p, i) => ({ name: PAT_LETTERS[i], bars: p.bars,
    notes: midiHits(key, p.notes.map((n) => ({ ...n, t: swung(n.t) })), p.bars * BEATS) }))
    .filter((p) => p.notes.length);
}

async function songMidi() {
  try {
    const end = songEnd() * BEATS, tracks = [];
    for (const { key, k } of kits()) {
      const hits = [];
      for (const pl of SQ.song) {
        if (pl.kit !== key) continue;
        const p = kitData(key).pats[pl.pat];
        if (!p) continue;
        const start = pl.bar * BEATS, stop = start + p.bars * BEATS;
        for (const n of p.notes) { const t = start + swung(n.t); if (t < stop) hits.push({ ...n, t }); }
      }
      if (hits.length) tracks.push({ name: `${k.name} ${k.title || ""}`.trim().slice(0, 64), notes: midiHits(key, hits, end) });
    }
    if (!tracks.length) { toast("Put some patterns in the song first"); return; }
    const r = await api("/api/song.mid", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bpm: +seqBpm().toFixed(2), bars: songEnd(), tracks }) });
    download(await r.blob(), `chop song ${stamp()}.mid`);
    toast(`MIDI: ${tracks.length} track${tracks.length > 1 ? "s" : ""}, ${songEnd()} bars. Notes are the kits' pads, A01 = 36`);
  } catch (e) { toast(`MIDI: ${e.message}`, true); }
}
$("#sqMidi").onclick = songMidi;

function stamp() {
  const d = new Date(), p2 = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}${p2(d.getMinutes())}`;
}
function download(blob, name) {
  const a = document.createElement("a");
  a.download = name;
  a.href = URL.createObjectURL(blob);
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 60000);
}

// ---------------------------------------------------------------- bounce

async function bounce() {
  const btn = $("#sqBounce");
  btn.disabled = true;
  btn.textContent = "Bouncing…";
  try {
    const used = [...new Set(SQ.song.map((pl) => pl.kit))].filter((key) => S.kept.has(key));
    await Promise.all(used.map(kitAudio));
    const end = songEnd() * BEATS, secs = end * spb() + 2;      // and 2 s for the last hits to ring out
    const ctx = new OfflineAudioContext(2, Math.ceil(secs * SR), SR);
    const buses = new Map(), last = new Map(), t0 = 0;
    for (const e of eventsIn("song", 0, end)) hit(ctx, e.key, e.pad, e.v, t0 + e.b * spb(), buses, last, null);
    const out = await ctx.startRendering();
    download(wav24(out), `chop sketch ${stamp()}.wav`);
    toast(`Bounced ${songEnd()} bars at ${+seqBpm().toFixed(1)} bpm`);
  } catch (e) { console.error(e); toast(`Bounce: ${e.message}`, true); }
  finally { btn.textContent = "Bounce WAV"; renderTransport(); }
}
$("#sqBounce").onclick = bounce;

function wav24(buf) {
  const ch = buf.numberOfChannels, n = buf.length, bytes = n * ch * 3;
  const v = new DataView(new ArrayBuffer(44 + bytes));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + bytes, true); str(8, "WAVE"); str(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, SR, true);
  v.setUint32(28, SR * ch * 3, true); v.setUint16(32, ch * 3, true); v.setUint16(34, 24, true);
  str(36, "data"); v.setUint32(40, bytes, true);
  const data = [...Array(ch)].map((_, c) => buf.getChannelData(c));
  let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) {
    const x = Math.round(Math.max(-1, Math.min(0.999999, data[c][i])) * 8388607);
    v.setUint8(o, x & 255); v.setUint8(o + 1, (x >> 8) & 255); v.setUint8(o + 2, (x >> 16) & 255);
    o += 3;
  }
  return new Blob([v.buffer], { type: "audio/wav" });
}

// ---------------------------------------------------------------- hooks from app.js

// the kept list changed: new kits get rows, changed kits reload
function seqKeptChanged() {
  if (S.mode !== "seq") return;
  loadAll(); renderSeq();
}
function seqFocus(key) { SQ.focus = key; saveSeq(); renderSeq(); }

window.addEventListener("resize", () => { if (S.mode === "seq") { drawSongGrid(); drawPatGrid(); } });
if (localStorage.getItem("chop.mode") === "seq") setMode("seq"); else setMode("chop");
