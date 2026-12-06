"use strict";

// ------------------------------------------------------------------ constants & state

const SR = 44100;                       // the server's sample rate; cut points are in these frames
const KINDS = ["break", "melody", "bass", "vocals"];
const TAG = { break: "brk", melody: "mel", bass: "bas", vocals: "vox" };
const LANE_NAME = { break: "breaks", melody: "melody", bass: "bass", vocals: "vocals" };
const STEM_FOR = { break: "drums", melody: "melody", bass: "bass", vocals: "vocals" };
const SOURCE_NAME = { mix: "the record", drums: "drums stem", bass: "bass stem", vocals: "vocals stem", melody: "melody stem" };
const COUNTS = [4, 8, 12, 16];
const MODES = [["grid", "even"], ["hits", "on hits"], ["free", "free"]];
// MPC software's computer-keyboard pad layout: bottom row of keys = bottom row of pads
const PAD_KEYS = { z: 1, x: 2, c: 3, v: 4, a: 5, s: 6, d: 7, f: 8, q: 9, w: 10, e: 11, r: 12, "1": 13, "2": 14, "3": 15, "4": 16 };
const KEY_FOR_PAD = Object.fromEntries(Object.entries(PAD_KEYS).map(([k, v]) => [v, k.toUpperCase()]));
const LABEL_W = 70;                     // left gutter of the song canvases (lane names)
const css = (v) => getComputedStyle(document.documentElement).getPropertyValue(v).trim();
const COLOR = Object.fromEntries(KINDS.map((k) => [k, css(`--${k}`)]));

const S = {
  songs: [], song: null, sample: null, kept: new Map(), ac: null,
  voice: null, loopVoice: null, openAfterAnalysis: null, polling: false,
  drag: null, hover: null, destinations: [],
};
const songAudio = new Audio();
songAudio.preload = "auto";

const $ = (sel) => document.querySelector(sel);

async function api(path, opts) {
  const r = await fetch(path, opts);
  if (!r.ok) {
    let msg = r.statusText;
    try { msg = (await r.json()).detail || msg; } catch {}
    throw new Error(msg);
  }
  return r;
}

function toast(msg, err = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "show" + (err ? " err" : "");
  clearTimeout(t._h);
  t._h = setTimeout(() => (t.className = ""), err ? 6000 : 3500);
}

function ac() {
  if (!S.ac) S.ac = new AudioContext({ sampleRate: SR });
  if (S.ac.state === "suspended") S.ac.resume();
  return S.ac;
}

function fmtTime(sec) {
  const m = Math.floor(sec / 60), s = sec - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, "0")}`;
}

// ------------------------------------------------------------------ library

async function loadSongs() {
  try {
    const d = await (await api("/api/songs")).json();
    S.songs = d.songs;
    $("#libpath").textContent = d.library;
    renderSongs();
    const busy = S.songs.some((s) => s.state === "queued" || s.state === "running");
    const target = S.songs.find((s) => s.name === S.openAfterAnalysis);
    if (target && target.state === "ready") { S.openAfterAnalysis = null; openSong(target.name); }
    if (target && target.state === "error") { S.openAfterAnalysis = null; toast(`Analysis failed: ${target.stage}`, true); }
    if (busy && !S.polling) {
      S.polling = true;
      setTimeout(() => { S.polling = false; loadSongs(); }, 1000);
    }
  } catch (e) { toast(e.message, true); }
}

function renderSongs() {
  const ul = $("#songs");
  ul.innerHTML = "";
  if (!S.songs.length) {
    ul.innerHTML = `<li class="stage">No songs yet. Drop some in above.</li>`;
    return;
  }
  // one folder per day the songs were added, newest first
  const groups = new Map();
  for (const s of S.songs) {
    if (!groups.has(s.folder)) groups.set(s.folder, []);
    groups.get(s.folder).push(s);
  }
  const folders = [...groups.keys()].sort().reverse();
  const toggled = JSON.parse(localStorage.getItem("chop.folders") || "{}");
  for (const folder of folders) {
    const songs = groups.get(folder);
    const busy = songs.some((s) => s.state === "queued" || s.state === "running");
    const holdsOpen = S.song && songs.some((s) => s.name === S.song.name);
    const open = folder in toggled ? toggled[folder] : folder === folders[0] || holdsOpen || busy;
    const head = document.createElement("li");
    head.className = "folder" + (open ? " open" : "");
    head.innerHTML = `<span class="caret">▸</span><span class="t"></span><span class="count">${songs.length}</span>`;
    head.querySelector(".t").textContent = folderLabel(folder);
    head.title = folder || "not in a date folder";
    head.onclick = () => {
      toggled[folder] = !open;
      localStorage.setItem("chop.folders", JSON.stringify(toggled));
      renderSongs();
    };
    ul.appendChild(head);
    if (open) for (const s of songs) ul.appendChild(songItem(s));
  }
}

function folderLabel(folder) {
  if (!folder) return "Other";
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(folder);
  if (!m) return folder;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const days = Math.round((today - d) / 86400000);
  if (days === 0) return "Today";
  if (days === 1) return "Yesterday";
  return d.toLocaleDateString(undefined, { weekday: "short", month: "short", day: "numeric",
    ...(d.getFullYear() !== today.getFullYear() ? { year: "numeric" } : {}) });
}

function songItem(s) {
    const li = document.createElement("li");
    li.className = "song";
    if (S.song && S.song.name === s.name) li.classList.add("active");
    const row = document.createElement("div");
    row.className = "row";
    row.innerHTML = `<span class="t"></span>`;
    row.querySelector(".t").textContent = s.title;
    li.appendChild(row);
    if (s.state === "new" || s.state === "error") {
      const b = document.createElement("button");
      b.textContent = s.state === "error" ? "Retry" : "Analyse";
      b.onclick = (ev) => { ev.stopPropagation(); analyse(s.name); };
      row.appendChild(b);
      if (s.state === "error") li.insertAdjacentHTML("beforeend", `<span class="stage">failed: ${escapeHtml(s.stage || "")}</span>`);
    } else if (s.state === "queued" || s.state === "running") {
      const pct = Math.round((s.fraction || 0) * 100);
      li.insertAdjacentHTML("beforeend",
        `<div class="bar"><i style="width:${s.state === "queued" ? 0 : Math.max(pct, 3)}%"></i></div>
         <span class="stage">${s.state === "queued" ? "waiting" : escapeHtml(s.stage)}${s.stage === "separating" ? ` ${pct}%` : ""}</span>`);
    }
    li.onclick = () => {
      if (s.state === "ready") openSong(s.name);
      else if (s.state === "new") analyse(s.name);
    };
    return li;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
}

async function analyse(name) {
  try {
    await api(`/api/songs/${encodeURIComponent(name)}/analyze`, { method: "POST" });
    S.openAfterAnalysis = name;
    loadSongs();
  } catch (e) { toast(e.message, true); }
}

async function upload(files) {
  for (const f of files) {
    const fd = new FormData();
    fd.append("file", f);
    try {
      const r = await (await api("/api/songs/upload", { method: "POST", body: fd })).json();
      toast(r.existing ? `${r.name} is already in the library` : `Added ${r.name}`);
    } catch (e) { toast(`${f.name}: ${e.message}`, true); }
  }
  loadSongs();
}

const drop = $("#drop");
drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
drop.addEventListener("dragleave", () => drop.classList.remove("over"));
drop.addEventListener("drop", (e) => { e.preventDefault(); e.stopPropagation(); drop.classList.remove("over"); upload(e.dataTransfer.files); });
$("#file").addEventListener("change", (e) => { upload(e.target.files); e.target.value = ""; });
document.body.addEventListener("dragover", (e) => e.preventDefault());
document.body.addEventListener("drop", (e) => { e.preventDefault(); if (e.dataTransfer.files.length) upload(e.dataTransfer.files); });

// ------------------------------------------------------------------ song

async function openSong(name) {
  stopAll();
  $("#empty").hidden = false;
  $("#empty").innerHTML = `<p>Loading…</p>`;
  $("#song").hidden = true;
  $("#editor").hidden = true;
  try {
    const d = await (await api(`/api/songs/${encodeURIComponent(name)}`)).json();
    d.barEdges = [...new Set(d.bars.flatMap((b) => [b.start, b.end]))].sort((a, b) => a - b);
    S.song = d;
    S.view = null;
    d.wave = overviewPeaks(d.peaks, d.duration);
    loadDetail(d);
    history.replaceState(null, "", "#" + encodeURIComponent(name));
    localStorage.setItem("chop.song", name);
    songAudio.src = `/api/songs/${encodeURIComponent(name)}/audio`;
    $("#empty").hidden = true;
    $("#song").hidden = false;
    $("#songTitle").textContent = d.title;
    $("#songMeta").textContent = `${fmtTime(d.duration)}  ·  ${d.tempo} bpm  ·  key ${d.key}  ·  ${d.bars.length} bars  ·  ${d.picks.length} samples found`;
    renderSongs();
    sizeCanvases();
    const first = d.picks.find((p) => p.kind === "melody") || d.picks[0];
    if (first) openSample(sampleFromPick(first));
    else drawSong();
  } catch (e) {
    $("#empty").innerHTML = `<p>Couldn't open the song.</p><p class="sub">${escapeHtml(e.message)}</p>`;
  }
}

function sampleFromPick(p) {
  return { song: S.song.name, name: p.name, kind: p.kind, start: p.start, end: p.end, source: p.source,
           n: p.chops, mode: "grid", tune: 0, found: true };
}

// the part of the song the overview shows: all of it, or a zoomed-in stretch (S.view)
const view = () => S.view || { t0: 0, t1: S.song.duration };
const tx = (t, W) => { const v = view(); return LABEL_W + ((t - v.t0) / (v.t1 - v.t0)) * (W - LABEL_W); };
const xt = (x, W) => { const v = view(); return v.t0 + ((x - LABEL_W) / (W - LABEL_W)) * (v.t1 - v.t0); };

function sizeCanvases() {
  for (const id of ["wave", "lanes", "loop", "scroll"]) {
    const c = $("#" + id);
    const w = c.clientWidth || c.parentElement.clientWidth;
    const h = +c.getAttribute("height");
    c.width = Math.round(w * devicePixelRatio);
    c.height = Math.round(h * devicePixelRatio);
    c.style.height = h + "px";
  }
  if (S.song) drawSong();
  if (S.sample && S.sample.buffer) drawLoop();
}
window.addEventListener("resize", sizeCanvases);

function laneSamples() {
  // what to draw as boxes: found picks plus kept/open samples of this song that aren't picks
  const out = S.song.picks.map(sampleFromPick);
  const names = new Set(out.map((s) => s.name));
  for (const k of S.kept.values()) if (k.song === S.song.name && !names.has(k.name)) { out.push(k); names.add(k.name); }
  if (S.sample && S.sample.song === S.song.name && !names.has(S.sample.name)) out.push(S.sample);
  return out;
}

function drawSong() {
  const d = S.song, dpr = devicePixelRatio;
  // ---- waveform
  const wc = $("#wave"), w = wc.getContext("2d");
  const W = wc.width / dpr, H = wc.height / dpr;
  w.setTransform(dpr, 0, 0, dpr, 0, 0);
  w.clearRect(0, 0, W, H);
  w.save();
  w.beginPath(); w.rect(LABEL_W, 0, W - LABEL_W, H); w.clip();
  if (S.sample && S.sample.song === d.name) {
    const x0 = tx(d.beats[S.sample.start], W), x1 = tx(d.beats[S.sample.end], W);
    w.fillStyle = COLOR[S.sample.kind] + "33";
    w.fillRect(x0, 0, x1 - x0, H);
  }
  w.strokeStyle = "#ffffff10";
  d.bars.forEach((b, i) => {
    const x = Math.round(tx(d.beats[b.start], W)) + 0.5;
    w.strokeStyle = i % 8 === 0 ? "#ffffff26" : i % 4 === 0 ? "#ffffff14" : "#ffffff08";
    w.beginPath(); w.moveTo(x, 0); w.lineTo(x, H); w.stroke();
  });
  const mid = H / 2, cols = W - LABEL_W;
  w.fillStyle = "#c9c7c1";
  drawPeaks(w, d.detail || d.wave, LABEL_W, cols, mid, mid * 0.95, (px) => xt(LABEL_W + px, W));
  if (songAudio.src && !isNaN(songAudio.duration)) {
    const x = tx(songAudio.currentTime, W);
    w.fillStyle = css("--accent");
    w.fillRect(x - 1, 0, 2, H);
  }
  w.restore();
  w.fillStyle = css("--dim");
  w.font = `11px ${css("--mono")}`;
  w.fillText("song", 6, mid + 4);

  // ---- lanes
  const lc = $("#lanes"), l = lc.getContext("2d");
  const LW = lc.width / dpr, LH = lc.height / dpr, rowH = LH / KINDS.length;
  l.setTransform(dpr, 0, 0, dpr, 0, 0);
  l.clearRect(0, 0, LW, LH);
  l.fillStyle = css("--dim");
  l.font = `12px system-ui`;
  KINDS.forEach((kind, r) => l.fillText(LANE_NAME[kind], 6, r * rowH + rowH / 2 + 4));
  l.save();
  l.beginPath(); l.rect(LABEL_W, 0, LW - LABEL_W, LH); l.clip();
  const { t0, t1 } = view();
  KINDS.forEach((kind, r) => {
    const y = r * rowH;
    l.fillStyle = "#ffffff05";
    l.fillRect(LABEL_W, y + 2, LW - LABEL_W, rowH - 4);
    for (const b of d.bars) {
      if (d.beats[b.end] < t0 || d.beats[b.start] > t1) continue;
      const q = b.quality[kind];
      const x0 = tx(d.beats[b.start], LW), x1 = tx(d.beats[b.end], LW);
      const a = q < 0.3 ? q * 0.18 : (b.mix[kind] ? 0.95 : 0.4) * Math.min(1, 0.35 + q);
      l.globalAlpha = a;
      l.fillStyle = COLOR[kind];
      l.fillRect(x0 + 0.5, y + 5, Math.max(1, x1 - x0 - 1), rowH - 10);
    }
    l.globalAlpha = 1;
  });
  // boxes for samples
  for (const s of laneSamples()) {
    const r = KINDS.indexOf(s.kind), y = r * rowH;
    const x0 = tx(d.beats[s.start], LW), x1 = tx(d.beats[s.end], LW);
    const open = S.sample && S.sample.name === s.name && S.sample.song === s.song;
    const kept = S.kept.has(keyOf(s));
    l.lineWidth = open ? 2.5 : 1.5;
    l.strokeStyle = open ? "#fff" : kept ? css("--accent") : "#ffffffaa";
    l.setLineDash(s.found ? [] : [4, 3]);
    l.strokeRect(x0 + 1, y + 2, x1 - x0 - 2, rowH - 4);
    l.setLineDash([]);
    l.fillStyle = "#000a";
    const label = s.name + (kept ? " ●" : "");
    l.font = `600 10px ${css("--mono")}`;
    const tw = l.measureText(label).width + 6;
    const lx = Math.max(x0, LABEL_W);              // keep the name in view when the box starts off screen
    if (lx + 8 < x1) {
      l.fillRect(lx + 2, y + 3, tw, 13);
      l.fillStyle = kept ? css("--accent") : "#fff";
      l.fillText(label, lx + 5, y + 13);
    }
  }
  // a selection being dragged out
  if (S.drag && S.drag.type === "lane") {
    const { row, i0, i1 } = S.drag;
    const a = Math.min(i0, i1), b = Math.max(i0, i1);
    const x0 = tx(d.beats[d.bars[a].start], LW), x1 = tx(d.beats[d.bars[b].end], LW);
    l.strokeStyle = "#fff";
    l.lineWidth = 2;
    l.setLineDash([5, 3]);
    l.strokeRect(x0, row * rowH + 1, x1 - x0, rowH - 2);
    l.setLineDash([]);
  }
  if (songAudio.src && !songAudio.paused) {
    l.fillStyle = css("--accent");
    l.fillRect(tx(songAudio.currentTime, LW) - 0.5, 0, 1, LH);
  }
  l.restore();
  drawScroll();
}

// ---- waveform data: the coarse peaks that come with the song, then a detailed copy for zooming

function overviewPeaks(pairs, duration) {
  const lo = new Float32Array(pairs.length), hi = new Float32Array(pairs.length);
  pairs.forEach(([a, b], i) => { lo[i] = a; hi[i] = b; });
  return { rate: pairs.length / duration, lo, hi };
}

async function loadDetail(d) {
  try {
    const r = await api(`/api/songs/${encodeURIComponent(d.name)}/peaks`);
    const rate = +r.headers.get("X-Peak-Rate");
    const raw = new Int8Array(await r.arrayBuffer());
    const n = raw.length >> 1, lo = new Float32Array(n), hi = new Float32Array(n);
    for (let i = 0; i < n; i++) { lo[i] = raw[2 * i] / 127; hi[i] = raw[2 * i + 1] / 127; }
    if (S.song !== d) return;
    d.detail = { rate, lo, hi };
    drawSong();
  } catch (e) { console.error(e); }   // the coarse waveform still works
}

function drawPeaks(g, P, x0, cols, mid, amp, timeAt) {
  // one column per pixel: the loudest swing of the peaks that fall in that pixel's time
  const n = P.lo.length;
  for (let px = 0; px < cols; px++) {
    let a = Math.floor(timeAt(px) * P.rate), b = Math.max(a + 1, Math.floor(timeAt(px + 1) * P.rate));
    if (b <= 0 || a >= n) continue;
    a = Math.max(0, a); b = Math.min(n, b);
    let lo = 0, hi = 0;
    for (let k = a; k < b; k++) { if (P.lo[k] < lo) lo = P.lo[k]; if (P.hi[k] > hi) hi = P.hi[k]; }
    g.fillRect(x0 + px, mid - hi * amp, 1, Math.max(1, (hi - lo) * amp));
  }
}

// ---- zoom: scroll over the overview to zoom, shift+scroll (or sideways) to move, or the bar below

const MIN_SPAN = 2;   // seconds: as far in as zoom goes

function setView(t0, t1) {
  const dur = S.song.duration;
  const span = Math.max(MIN_SPAN, Math.min(dur, t1 - t0));
  t0 = Math.max(0, Math.min(dur - span, t0));
  S.view = span >= dur - 1e-6 ? null : { t0, t1: t0 + span };
  drawSong();
}

function zoomBy(factor, t) {
  const v = view(), span = v.t1 - v.t0;
  if (t === undefined) {   // around the playhead when it's in view, otherwise the middle
    const p = songAudio.currentTime;
    t = !songAudio.paused && p >= v.t0 && p <= v.t1 ? p : (v.t0 + v.t1) / 2;
  }
  const f = (t - v.t0) / span, next = Math.max(MIN_SPAN, span * factor);
  setView(t - f * next, t - f * next + next);
}

$(".overview").addEventListener("wheel", (e) => {
  if (!S.song) return;
  e.preventDefault();
  const r = lanes.getBoundingClientRect(), x = e.clientX - r.left;
  const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? r.height : 1;   // lines/pages to pixels
  const sideways = Math.abs(e.deltaX) > Math.abs(e.deltaY);
  if (sideways || e.shiftKey) {
    const v = view(), px = (sideways ? e.deltaX : e.deltaY) * unit;
    const dt = (px / (r.width - LABEL_W)) * (v.t1 - v.t0);
    setView(v.t0 + dt, v.t1 + dt);
  } else {
    zoomBy(Math.exp(e.deltaY * unit * 0.002), x > LABEL_W ? xt(x, r.width) : undefined);
  }
}, { passive: false });

$("#zoomIn").onclick = () => S.song && zoomBy(0.5);
$("#zoomOut").onclick = () => S.song && zoomBy(2);
$("#zoomFit").onclick = () => S.song && setView(0, S.song.duration);

function drawScroll() {
  const c = $("#scroll"), g = c.getContext("2d"), dpr = devicePixelRatio;
  const W = c.width / dpr, H = c.height / dpr, d = S.song;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  g.fillStyle = "#ffffff08";
  g.fillRect(0, 0, W, H);
  g.fillStyle = "#ffffff30";
  drawPeaks(g, d.wave, 0, W, H / 2, H / 2 - 1, (px) => (px / W) * d.duration);
  const v = view(), a = (v.t0 / d.duration) * W, b = (v.t1 / d.duration) * W;
  if (S.view) {
    g.fillStyle = "#ffffff22";
    g.fillRect(a, 0, b - a, H);
    g.strokeStyle = "#ffffffcc";
    g.lineWidth = 1;
    g.strokeRect(a + 0.5, 0.5, Math.max(2, b - a - 1), H - 1);
  }
  if (songAudio.src && !isNaN(songAudio.duration)) {
    g.fillStyle = css("--accent");
    g.fillRect((songAudio.currentTime / d.duration) * W - 0.5, 0, 1, H);
  }
  $("#zoomFit").disabled = !S.view;
}

$("#scroll").addEventListener("mousedown", (e) => {
  if (!S.song) return;
  const r = e.target.getBoundingClientRect(), t = ((e.clientX - r.left) / r.width) * S.song.duration;
  const v = view(), span = v.t1 - v.t0;
  // grab the window where it was clicked; a click outside it centres it there first
  const grab = t >= v.t0 && t <= v.t1 ? t - v.t0 : span / 2;
  S.drag = { type: "scroll", r, grab };
  setView(t - grab, t - grab + span);
});

function moveScroll(e) {
  const { r, grab } = S.drag, v = view(), span = v.t1 - v.t0;
  const t = ((e.clientX - r.left) / r.width) * S.song.duration;
  setView(t - grab, t - grab + span);
}

function followPlayhead() {
  // keep the playhead in view while the song plays zoomed in: turn the page when it reaches the edge
  if (!S.view || songAudio.paused || (S.drag && S.drag.type === "scroll")) return;
  const p = songAudio.currentTime, { t0, t1 } = S.view, span = t1 - t0;
  if (p > t1 || p < t0) setView(p - span * 0.05, p + span * 0.95);
}

function barAt(x, W) {
  const t = xt(x, W), d = S.song;
  let best = 0;
  d.bars.forEach((b, i) => { if (d.beats[b.start] <= t) best = i; });
  return best;
}

$("#wave").addEventListener("click", (e) => {
  if (!S.song) return;
  const r = e.target.getBoundingClientRect();
  const t = xt(e.clientX - r.left, r.width);
  if (t < 0) return;
  songAudio.currentTime = Math.max(0, Math.min(S.song.duration, t));
  if (songAudio.paused) playSong();
  drawSong();
});

const lanes = $("#lanes");
lanes.addEventListener("mousedown", (e) => {
  if (!S.song) return;
  const r = lanes.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  if (x < LABEL_W) return;
  const row = Math.min(KINDS.length - 1, Math.floor((y / r.height) * KINDS.length));
  const i = barAt(x, r.width);
  S.drag = { type: "lane", row, i0: i, i1: i, x0: x, moved: false };
});
window.addEventListener("mousemove", (e) => {
  if (S.drag && S.drag.type === "lane") {
    const r = lanes.getBoundingClientRect(), x = e.clientX - r.left;
    if (Math.abs(x - S.drag.x0) > 4) S.drag.moved = true;
    S.drag.i1 = barAt(Math.max(LABEL_W, x), r.width);
    drawSong();
  } else if (S.drag && S.drag.type === "cut") {
    moveCut(e);
  } else if (S.drag && S.drag.type === "scroll") {
    moveScroll(e);
  }
});
window.addEventListener("mouseup", (e) => {
  if (S.drag && S.drag.type === "lane") {
    const { row, i0, i1, moved, x0 } = S.drag;
    S.drag = null;
    const kind = KINDS[row];
    if (!moved) {
      // a click: open the box under the cursor, if any
      const r = lanes.getBoundingClientRect();
      const t = xt(x0, r.width);
      const hit = laneSamples().find((s) => s.kind === kind && S.song.beats[s.start] <= t && t < S.song.beats[s.end]);
      const k = hit && S.kept.get(keyOf(hit));
      if (k) openSample({ ...k, cuts: [...k.cuts] }, true);
      else if (hit) openSample({ ...hit });
      drawSong();
      return;
    }
    const a = Math.min(i0, i1), b = Math.max(i0, i1);
    const bars = S.song.bars.slice(a, b + 1);
    const allAlone = bars.every((x) => x.mix[kind]);
    const start = bars[0].start, end = bars[bars.length - 1].end;
    openSample({ song: S.song.name, name: nextName(kind), kind, start, end, source: allAlone ? "mix" : STEM_FOR[kind],
                 n: autoChops(kind, end - start), mode: "grid", tune: 0, found: false });
  } else if (S.drag && S.drag.type === "cut") {
    endCut();
  } else if (S.drag && S.drag.type === "scroll") {
    S.drag = null;
  }
});

function nextName(kind) {
  const used = new Set(laneSamples().map((s) => s.name));
  for (const k of S.kept.values()) used.add(k.name);
  let i = 1;
  while (used.has(`${TAG[kind]}${i}`)) i++;
  return `${TAG[kind]}${i}`;
}

function autoChops(kind, beats) {
  // same rule as the CLI: breaks 8; the rest about one per beat, 4 to 16
  if (kind === "break") return 8;
  return [4, 8, 16].reduce((best, n) => Math.abs(Math.log2(n / beats)) < Math.abs(Math.log2(best / beats)) ? n : best, 4);
}

// ------------------------------------------------------------------ song playback

function playSong() {
  if (songAudio.paused) { stopLoopVoice(); songAudio.play(); } else songAudio.pause();
}
songAudio.addEventListener("play", () => { $("#playSong").textContent = "❚❚"; $("#playSong").classList.add("on"); tick(); });
songAudio.addEventListener("pause", () => { $("#playSong").textContent = "▶"; $("#playSong").classList.remove("on"); drawSong(); });
$("#playSong").onclick = playSong;

// ------------------------------------------------------------------ sample editor

const keyOf = (s) => `${s.song}::${s.name}`;

// "on 0": every pad starts where the audio is at 0 so it can't click (moved up to 10 ms earlier).
// Always on for new samples; turning it off only affects that one sample. Kept samples from
// before it existed stay as they were.

async function openSample(s, keepCuts = false, hand = null) {
  // hand: cuts moved by hand on this loop before its edges changed ({cuts, offset}); kept in place
  stopVoices();
  S.sample = s;
  if (s.zero === undefined) s.zero = !keepCuts;
  const wasHidden = $("#editor").hidden;
  $("#editor").hidden = false;
  if (wasHidden) sizeCanvases();             // the loop canvas has no size while hidden
  renderEditorChrome();
  renderPads();
  drawSong();
  const req = s.req = (s.req || 0) + 1;
  try {
    const q = `start=${s.start}&end=${s.end}&source=${s.source}&zero=${s.zero ? 1 : 0}`;
    const base = `/api/songs/${encodeURIComponent(s.song)}`;
    const [wav, cuts] = await Promise.all([
      api(`${base}/loop.wav?${q}`).then((r) => r.arrayBuffer()),
      api(`${base}/chops?${q}&n=${s.n}&mode=${s.mode}`).then((r) => r.json()),
    ]);
    const buffer = await ac().decodeAudioData(wav);
    if (S.sample !== s || s.req !== req) return;   // another sample or a newer edit took over
    s.buffer = buffer;
    s.mono = monoOf(buffer);
    s.offset = cuts.offset; s.loopBeats = cuts.beats;
    if (hand) {
      // same spots in the song, then onto this loop's kind of zero point
      s.length = cuts.length;
      const moved = hand.cuts.slice(1).map((c) => c + hand.offset - s.offset).filter((c) => c > 0 && c < s.length - 1);
      s.cuts = [0];
      for (const c of moved) {
        const z = snapCut(s, c, s.cuts[s.cuts.length - 1] + 1);
        if (z > s.cuts[s.cuts.length - 1]) s.cuts.push(z);
      }
    } else if (!(keepCuts && s.cuts)) { s.cuts = cuts.cuts; s.length = cuts.length; }
    if (!s.length || s.length !== buffer.length) {
      // a kept sample whose loop came out a few frames different (chop was updated since)
      s.length = buffer.length;
      s.cuts = s.cuts.filter((c, i) => i === 0 || c < s.length - 1);
    }
    renderEditorChrome();
    renderPads();
    drawLoop();
  } catch (e) { console.error(e); toast(e.message, true); }
}

async function rechop() {
  const s = S.sample;
  const req = s.req = (s.req || 0) + 1;
  try {
    const q = `start=${s.start}&end=${s.end}&source=${s.source}&n=${s.n}&mode=${s.mode}&zero=${s.zero ? 1 : 0}`;
    const r = await (await api(`/api/songs/${encodeURIComponent(s.song)}/chops?${q}`)).json();
    if (S.sample !== s || s.req !== req) return;
    s.cuts = r.cuts; s.length = r.length; s.loopBeats = r.beats; s.offset = r.offset;
    renderEditorChrome(); renderPads(); drawLoop();
  } catch (e) { toast(e.message, true); }
}

function monoOf(buf) {
  const a = buf.getChannelData(0), b = buf.numberOfChannels > 1 ? buf.getChannelData(1) : a;
  const m = new Float32Array(a.length);
  for (let i = 0; i < a.length; i++) m[i] = (a[i] + b[i]) / 2;
  return m;
}

function sampleBars(s) {
  return S.song.barEdges.filter((e) => e >= s.start && e < s.end).length || 1;
}

function sampleBpm(s) {
  const b = S.song.beats;
  return (60 * (s.end - s.start)) / (b[s.end] - b[s.start]);
}

function renderEditorChrome() {
  const s = S.sample;
  $("#edTag").textContent = LANE_NAME[s.kind];
  $("#edTag").style.background = COLOR[s.kind];
  $("#edName").textContent = s.name;
  $("#edMeta").textContent = `${sampleBars(s)} bar${sampleBars(s) > 1 ? "s" : ""}  ·  ${sampleBpm(s).toFixed(1)} bpm  ·  starts ${fmtTime(S.song.beats[s.start])}  ·  ${SOURCE_NAME[s.source]}${s.edited ? "  ·  chops moved by hand" : ""}`;
  const kept = S.kept.has(keyOf(s));
  $("#keep").innerHTML = `${kept ? "Update" : "Keep"} <kbd>K</kbd>`;
  const sel = $("#source");
  sel.innerHTML = S.song.sources.map((x) => `<option value="${x}">${SOURCE_NAME[x]}</option>`).join("");
  sel.value = s.source;
  $("#counts").innerHTML = COUNTS.map((n) => `<button data-n="${n}" class="${n === s.n ? "on" : ""}">${n}</button>`).join("");
  $("#modes").innerHTML = MODES.map(([m, label]) => `<button data-mode="${m}" class="${m === s.mode ? "on" : ""}">${label}</button>`).join("");
  $("#onZero").classList.toggle("on", !!s.zero);
  $("#tune").textContent = s.tune > 0 ? `+${s.tune}` : `${s.tune}`;
}

$("#source").onchange = (e) => { const s = S.sample; s.source = e.target.value; s.edited = false; openSample(s); };
$("#counts").onclick = (e) => {
  const n = +e.target.dataset.n;
  if (!n || !S.sample) return;
  S.sample.n = n; S.sample.edited = false; rechop();
};
$("#modes").onclick = (e) => {
  const m = e.target.dataset.mode;
  if (!m || !S.sample) return;
  S.sample.mode = m; S.sample.edited = false; rechop();
};
$("#onZero").onclick = () => {
  const s = S.sample;
  if (!s || !s.cuts) return;
  s.zero = !s.zero;   // this sample only: new ones always start on
  // the loop's own edges move too, so fetch it again; cuts moved by hand stay where they were
  openSample(s, false, s.edited && s.offset != null ? { cuts: [...s.cuts], offset: s.offset } : null);
};
$("#tuneDown").onclick = () => setTune(-1);
$("#tuneUp").onclick = () => setTune(1);
function setTune(d) {
  const s = S.sample;
  s.tune = Math.max(-24, Math.min(24, s.tune + d));
  renderEditorChrome(); renderPads();
}

document.querySelectorAll("[data-move]").forEach((b) => (b.onclick = () => {
  const [which, dir] = b.dataset.move.split(","); moveBars(which, +dir);
}));

function moveBars(which, dir) {
  const s = S.sample, E = S.song.barEdges;
  const step = (v) => {
    const i = E.indexOf(v);
    if (i < 0) return E.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));
    return E[Math.max(0, Math.min(E.length - 1, i + dir))];
  };
  let { start, end } = s;
  if (which === "start" || which === "both") start = step(start);
  if (which === "end" || which === "both") end = step(end);
  if (which === "both" && (start === s.start || end === s.end)) return;   // hit the edge of the song
  if (end - start < 2) return toast("A sample needs at least part of a bar");
  if (start === s.start && end === s.end) return;
  s.start = start; s.end = end; s.edited = false;
  openSample(s);
}

// ---- loop waveform with chop lines

function loopX(frame, W) { return (frame / S.sample.length) * W; }

function drawLoop() {
  const s = S.sample, c = $("#loop"), g = c.getContext("2d"), dpr = devicePixelRatio;
  const W = c.width / dpr, H = c.height / dpr, mid = H / 2 + 6;
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  g.clearRect(0, 0, W, H);
  if (!s.buffer || !s.cuts) return;
  const color = COLOR[s.kind], n = s.cuts.length;
  // chop regions, alternating shade; the one playing lights up
  for (let i = 0; i < n; i++) {
    const x0 = loopX(s.cuts[i], W), x1 = loopX(i + 1 < n ? s.cuts[i + 1] : s.length, W);
    const playing = S.voice && S.voice.pad === i + 1;
    g.fillStyle = playing ? color + "55" : i % 2 ? "#ffffff06" : "#ffffff00";
    g.fillRect(x0, 0, x1 - x0, H);
  }
  // beat and bar lines
  if (s.loopBeats) {
    const bars = new Set(S.song.barEdges.filter((e) => e >= s.start && e <= s.end).map((e) => e - s.start));
    s.loopBeats.forEach((b, i) => {
      const x = Math.round(loopX(b, W)) + 0.5;
      g.strokeStyle = bars.has(i) ? "#ffffff30" : "#ffffff12";
      g.beginPath(); g.moveTo(x, 14); g.lineTo(x, H); g.stroke();
    });
  }
  // waveform
  const m = s.mono, per = m.length / W;
  g.fillStyle = "#d9d6cf";
  for (let px = 0; px < W; px++) {
    const a = Math.floor(px * per), b = Math.min(m.length, Math.floor((px + 1) * per) + 1);
    let lo = 0, hi = 0;
    for (let k = a; k < b; k++) { const v = m[k]; if (v < lo) lo = v; else if (v > hi) hi = v; }
    const amp = (H / 2 - 12);
    g.fillRect(px, mid - hi * amp, 1, Math.max(1, (hi - lo) * amp));
  }
  // chop lines with pad numbers
  g.font = `600 10px ${css("--mono")}`;
  for (let i = 0; i < n; i++) {
    const x = Math.round(loopX(s.cuts[i], W)) + 0.5;
    const hot = S.hover === i || (S.drag && S.drag.type === "cut" && S.drag.i === i);
    g.strokeStyle = color;
    g.globalAlpha = hot ? 1 : 0.8;
    g.lineWidth = hot ? 2 : 1;
    g.beginPath(); g.moveTo(x, 14); g.lineTo(x, H); g.stroke();
    g.globalAlpha = 1;
    g.fillStyle = color;
    g.beginPath(); g.moveTo(x, 14); g.lineTo(x + 7, 7); g.lineTo(x, 0); g.closePath();
    if (i > 0) g.fill();
    g.fillText(String(i + 1).padStart(2, "0"), x + 4, 26);
  }
  g.lineWidth = 1;
  // playhead
  const v = S.loopVoice || S.voice;
  if (v) {
    const pos = playheadFrame(v);
    if (pos !== null) { g.fillStyle = "#fff"; g.fillRect(loopX(pos, W) - 1, 0, 2, H); }
  }
}

function playheadFrame(v) {
  const el = (ac().currentTime - v.t0) * v.rate * SR;
  if (v.loop) return el % S.sample.length;
  const f = v.a + el;
  return f < v.b ? f : null;
}

const loopCanvas = $("#loop");
function cutAt(x, W) {
  const s = S.sample;
  if (!s || !s.cuts) return -1;
  for (let i = 1; i < s.cuts.length; i++) if (Math.abs(loopX(s.cuts[i], W) - x) <= 5) return i;
  return -1;
}
loopCanvas.addEventListener("mousemove", (e) => {
  if (S.drag) return;
  const r = loopCanvas.getBoundingClientRect();
  const i = cutAt(e.clientX - r.left, r.width);
  loopCanvas.style.cursor = i > 0 ? "ew-resize" : "pointer";
  if (i !== (S.hover ?? -1)) { S.hover = i > 0 ? i : null; drawLoop(); }
});
loopCanvas.addEventListener("mousedown", (e) => {
  const s = S.sample;
  if (!s || !s.cuts) return;
  const r = loopCanvas.getBoundingClientRect(), x = e.clientX - r.left;
  const i = cutAt(x, r.width);
  if (i > 0) { S.drag = { type: "cut", i, r }; return; }
  // click inside a chop: play it
  const f = (x / r.width) * s.length;
  let pad = 1;
  s.cuts.forEach((c, k) => { if (c <= f) pad = k + 1; });
  playPad(pad);
});
function moveCut(e) {
  const s = S.sample, { i, r } = S.drag;
  const minGap = Math.round(0.01 * SR);
  let f = Math.round(((e.clientX - r.left) / r.width) * s.length);
  const prev = s.cuts[i - 1], next = i + 1 < s.cuts.length ? s.cuts[i + 1] : s.length;
  const gap = Math.min(minGap, Math.floor((next - prev) / 3));   // close neighbours: stay between them
  s.cuts[i] = Math.max(prev + gap, Math.min(next - gap, f));
  drawLoop();
}
function endCut() {
  const s = S.sample, { i } = S.drag;
  S.drag = null;
  const z = snapCut(s, s.cuts[i], s.cuts[i - 1] + 1);
  const next = i + 1 < s.cuts.length ? s.cuts[i + 1] : s.length;
  if (z > s.cuts[i - 1] && z < next) s.cuts[i] = z;
  s.edited = true;
  renderEditorChrome(); renderPads(); drawLoop();
  playPad(i + 1);
}
function snapCut(s, f, lo) {
  return s.zero ? quietPoint(s.buffer, f, lo) : zeroCrossing(s.mono, f);
}

const ZERO_REACH = Math.round(0.010 * SR), QUIET = 10 ** (-54 / 20);
function quietPoint(buf, p, lo) {
  // same as chopper.quiet_point: the nearest frame at or before p where every channel is at 0
  // (within -54 dB), looking back up to 10 ms but not before lo; else the quietest one there
  const ch = Array.from({ length: buf.numberOfChannels }, (_, c) => buf.getChannelData(c));
  const a = Math.max(p - ZERO_REACH, lo, 0);
  if (p <= a || p >= buf.length) return p;
  let best = p, bestLevel = Infinity;
  for (let k = p; k >= a; k--) {
    let level = 0;
    for (const x of ch) level = Math.max(level, Math.abs(x[k]));
    if (level <= QUIET) return k;
    if (level < bestLevel) { bestLevel = level; best = k; }
  }
  return best;
}

function zeroCrossing(m, f) {
  // nearest sign change within 2 ms, so the moved cut doesn't click
  const reach = Math.round(0.002 * SR);
  for (let d = 0; d <= reach; d++) {
    for (const k of [f - d, f + d]) {
      if (k > 0 && k < m.length && (m[k - 1] < 0) !== (m[k] < 0)) return k;
    }
  }
  return f;
}

// ---- pads

function renderPads() {
  const s = S.sample, el = $("#pads");
  el.innerHTML = "";
  for (const row of [13, 9, 5, 1]) {                 // MPC layout: A01 bottom left, A16 top right
    for (let pad = row; pad < row + 4; pad++) {
      const b = document.createElement("button");
      const on = s.cuts && pad <= s.cuts.length;
      b.className = "pad" + (on ? "" : " off");
      b.dataset.pad = pad;
      let len = "";
      if (on) {
        const a = s.cuts[pad - 1], z = pad < s.cuts.length ? s.cuts[pad] : s.length;
        len = `${(((z - a) / SR) * 1000 / 2 ** (s.tune / 12)).toFixed(0)} ms`;
      }
      b.innerHTML = `<span class="padname">A${String(pad).padStart(2, "0")}</span><span class="padlen">${len}</span><span class="padkey">${KEY_FOR_PAD[pad]}</span>`;
      if (on) b.onmousedown = () => playPad(pad);
      el.appendChild(b);
    }
  }
}
$("#loopPad").onmousedown = () => toggleLoop();

function playPad(pad) {
  const s = S.sample;
  if (!s || !s.buffer || !s.cuts || pad > s.cuts.length) return;
  stopVoices();                                       // mono, polyphony 1: like the MPC pads
  const a = s.cuts[pad - 1], b = pad < s.cuts.length ? s.cuts[pad] : s.length;
  const src = ac().createBufferSource();
  const rate = 2 ** (s.tune / 12);
  src.buffer = s.buffer;
  src.playbackRate.value = rate;
  src.connect(ac().destination);
  src.start(0, a / SR, (b - a) / SR);
  const v = { src, pad, a, b, rate, t0: ac().currentTime, loop: false };
  S.voice = v;
  src.onended = () => { if (S.voice === v) { S.voice = null; drawLoop(); } };
  flashPad(pad);
  tick();
}

function flashPad(pad) {
  const b = document.querySelector(`.pad[data-pad="${pad}"]`);
  if (!b) return;
  b.classList.add("hit");
  b.style.background = COLOR[S.sample.kind];
  b.style.boxShadow = `0 0 18px ${COLOR[S.sample.kind]}aa`;
  requestAnimationFrame(() => requestAnimationFrame(() => {
    b.classList.remove("hit");
    b.style.background = "";
    b.style.boxShadow = "";
  }));
}

function toggleLoop() {
  const s = S.sample;
  if (S.loopVoice) { stopLoopVoice(); return; }
  if (!s || !s.buffer) return;
  stopVoices();
  songAudio.pause();
  const src = ac().createBufferSource();
  const rate = 2 ** (s.tune / 12);
  src.buffer = s.buffer;
  src.loop = true;
  src.playbackRate.value = rate;
  src.connect(ac().destination);
  src.start();
  S.loopVoice = { src, rate, t0: ac().currentTime, loop: true };
  $("#playLoop").textContent = "❚❚";
  $("#playLoop").classList.add("on");
  tick();
}
$("#playLoop").onclick = toggleLoop;

function stopLoopVoice() {
  if (S.loopVoice) { try { S.loopVoice.src.stop(); } catch {} S.loopVoice = null; }
  $("#playLoop").textContent = "▶";
  $("#playLoop").classList.remove("on");
  if (S.sample) drawLoop();
}
function stopVoices() {
  if (S.voice) { try { S.voice.src.stop(); } catch {} S.voice = null; }
  stopLoopVoice();
}
function stopAll() { stopVoices(); songAudio.pause(); }

let ticking = false;
function tick() {
  if (ticking) return;
  ticking = true;
  const frame = () => {
    const busy = S.voice || S.loopVoice || !songAudio.paused;
    if (S.sample && S.sample.buffer) drawLoop();
    if (!songAudio.paused && S.song) { followPlayhead(); drawSong(); }
    if (busy) requestAnimationFrame(frame); else ticking = false;
  };
  requestAnimationFrame(frame);
}

// ------------------------------------------------------------------ keep & export

function keep() {
  const s = S.sample;
  if (!s || !s.cuts) return;
  const snap = { song: s.song, name: s.name, kind: s.kind, start: s.start, end: s.end, source: s.source,
                 n: s.cuts.length, mode: s.mode, tune: s.tune, cuts: [...s.cuts], length: s.length, zero: !!s.zero,
                 loopBeats: s.loopBeats, edited: s.edited, found: s.found, title: S.song.title,
                 bars: sampleBars(s) };
  const was = S.kept.has(keyOf(s));
  S.kept.set(keyOf(s), snap);
  saveKept();
  renderKept(); renderEditorChrome(); drawSong();
  toast(`${was ? "Updated" : "Kept"} ${s.name}`);
}
$("#keep").onclick = keep;

// the kept list lives in the browser's storage, so it survives reloads and app restarts
function saveKept() {
  try { localStorage.setItem("chop.kept", JSON.stringify([...S.kept.values()])); }
  catch (e) { toast("Couldn't save the kept list: " + e.message, true); }
}

function loadKept() {
  try {
    for (const k of JSON.parse(localStorage.getItem("chop.kept") || "[]")) S.kept.set(keyOf(k), k);
  } catch { /* a damaged list: start empty */ }
}

function matchKeptToLibrary() {
  // a kept sample's song may have moved (into a date folder) or been deleted since
  let changed = false;
  const base = (n) => n.split("/").pop();
  for (const [key, k] of [...S.kept]) {
    if (S.songs.some((x) => x.name === k.song)) continue;
    const moved = S.songs.find((x) => base(x.name) === base(k.song));
    S.kept.delete(key);
    if (moved) { k.song = moved.name; S.kept.set(keyOf(k), k); }
    changed = true;
  }
  if (changed) { saveKept(); renderKept(); }
}

function renderKept() {
  const el = $("#kept");
  el.innerHTML = "";
  if (!S.kept.size) el.innerHTML = `<span class="none">Nothing kept yet. Open a sample and press K.</span>`;
  for (const [key, k] of S.kept) {
    const c = document.createElement("span");
    c.className = "chip";
    const nb = k.bars || (S.song && S.song.name === k.song ? sampleBars(k) : 0);
    const bars = nb ? `${nb} bar · ` : "";
    c.innerHTML = `<i style="background:${COLOR[k.kind]}"></i>${escapeHtml(k.name)} <small>${bars}${k.n} chops${k.tune ? ` · ${k.tune > 0 ? "+" : ""}${k.tune}st` : ""}</small><button title="Remove">×</button>`;
    c.title = k.title;
    c.onclick = async (e) => {
      if (e.target.tagName === "BUTTON") { S.kept.delete(key); saveKept(); renderKept(); if (S.song) drawSong(); if (S.sample) renderEditorChrome(); return; }
      if (!S.song || S.song.name !== k.song) await openSong(k.song);
      openSample({ ...k, cuts: [...k.cuts] }, true);
    };
    el.appendChild(c);
  }
  $("#export").disabled = !S.kept.size;
}

async function loadDestinations() {
  try {
    S.destinations = await (await api("/api/destinations")).json();
    $("#dest").innerHTML = S.destinations.map((d) => `<option value="${escapeHtml(d.path)}">${escapeHtml(d.label)}</option>`).join("");
  } catch (e) { toast(e.message, true); }
}

$("#export").onclick = async () => {
  const dest = $("#dest").value;
  const bySong = new Map();
  for (const k of S.kept.values()) {
    if (!bySong.has(k.song)) bySong.set(k.song, []);
    bySong.get(k.song).push({ name: k.name, kind: k.kind, start: k.start, end: k.end, source: k.source, cuts: k.cuts, tune: k.tune, zero: !!k.zero });
  }
  $("#export").disabled = true;
  $("#export").textContent = "Exporting…";
  try {
    let count = 0, folder = "";
    for (const [song, samples] of bySong) {
      const r = await (await api("/api/export", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ song, dest, samples }),
      })).json();
      count += r.written.length;
      folder = r.folder;
    }
    toast(`Exported ${count} kit${count > 1 ? "s" : ""} to ${bySong.size > 1 ? dest : folder}`);
  } catch (e) { toast(`Export failed: ${e.message}`, true); }
  $("#export").textContent = "Export kits";
  $("#export").disabled = !S.kept.size;
};

// ------------------------------------------------------------------ keyboard

window.addEventListener("keydown", (e) => {
  const el = e.target instanceof Element ? e.target : null;
  if ((el && el.closest("select, input, textarea")) || e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === " ") e.preventDefault();          // never scroll the page
  if (e.repeat) return;
  if (k === " ") { toggleLoop(); return; }
  if (k === "escape") { stopAll(); return; }
  if (k === "p") { playSong(); return; }
  if (k === "k") { keep(); return; }
  if (k === "l") { toggleLoop(); return; }
  if (S.song && (k === "=" || k === "+")) { zoomBy(0.5); return; }
  if (S.song && (k === "-" || k === "_")) { zoomBy(2); return; }
  if (S.song && k === "0") { setView(0, S.song.duration); return; }
  if (PAD_KEYS[k]) { e.preventDefault(); playPad(PAD_KEYS[k]); }
});

// ------------------------------------------------------------------ start

loadKept();
(async () => {
  await loadSongs();
  matchKeptToLibrary();
  // reopen the song in the address bar, or the one open last time
  const want = decodeURIComponent(location.hash.slice(1)) || localStorage.getItem("chop.song");
  const s = S.songs.find((x) => x.name === want);
  if (s && s.state === "ready") openSong(s.name);
})();
loadDestinations();
renderKept();
