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
  if (r.status === 401 && !path.startsWith("/api/pin")) { location.replace("/pin.html"); throw new Error("enter the PIN"); }
  if (!r.ok) {
    let msg = r.statusText;
    try { const d = (await r.json()).detail; msg = (Array.isArray(d) ? d.map((x) => x.msg).join("; ") : d) || msg; } catch {}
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
    if (s.state !== "queued" && s.state !== "running") {
      const x = document.createElement("button");
      x.className = "del";
      x.textContent = "×";
      x.title = "Delete this song";
      x.onclick = (ev) => { ev.stopPropagation(); deleteSong(s); };
      row.appendChild(x);
    }
    li.onclick = () => {
      if (s.state === "ready") { closeLibrary(); setMode("chop"); openSong(s.name); }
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

async function deleteSong(s) {
  const kept = [...S.kept.values()].filter((k) => k.song === s.name).length;
  const msg = `Delete "${s.title}" from the library?\n\nThis removes the song file and its analysis.` +
    (kept ? ` ${kept} kept sample${kept > 1 ? "s" : ""} from it will go too.` : "") +
    `\nKits you've already exported stay where they are.`;
  if (!confirm(msg)) return;
  try {
    await api(`/api/songs/${encodeURIComponent(s.name)}`, { method: "DELETE" });
  } catch (e) { toast(e.message, true); return; }
  for (const [key, k] of [...S.kept]) if (k.song === s.name) S.kept.delete(key);
  saveKept();
  renderKept();
  if (S.song && S.song.name === s.name) {
    stopAll();
    songAudio.removeAttribute("src");
    S.song = null;
    S.sample = null;
    $("#song").hidden = true;
    $("#editor").hidden = true;
    $("#empty").hidden = false;
    $("#empty").innerHTML = `<p>Pick a song from the library.</p>`;
    history.replaceState(null, "", location.pathname);
  }
  if (localStorage.getItem("chop.song") === s.name) localStorage.removeItem("chop.song");
  toast(`Deleted ${s.title}`);
  loadSongs();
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
    const looped = d.picks.find((p) => p.repeats);
    const loopNote = looped ? `  ·  one ${looped.bars}-bar loop, ${looped.repeats} times round` : "";
    $("#songMeta").textContent = `${fmtTime(d.duration)}  ·  ${d.tempo} bpm  ·  key ${d.key}  ·  ${d.bars.length} bars${loopNote}  ·  ${d.picks.length} samples found`;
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
           n: p.chops, mode: "grid", tune: 0, found: true, ...(p.repeats ? { theLoop: true } : {}) };
}

// the part of the song the overview shows: all of it, or a zoomed-in stretch (S.view)
const view = () => S.view || { t0: 0, t1: S.song.duration };
const tx = (t, W) => { const v = view(); return LABEL_W + ((t - v.t0) / (v.t1 - v.t0)) * (W - LABEL_W); };
const xt = (x, W) => { const v = view(); return v.t0 + ((x - LABEL_W) / (W - LABEL_W)) * (v.t1 - v.t0); };

function sizeCanvases() {
  for (const id of ["wave", "lanes", "loop", "scroll"]) {
    const c = $("#" + id);
    const w = c.clientWidth || c.parentElement.clientWidth;
    const h = +(c.dataset.h || (c.dataset.h = c.getAttribute("height")));   // CSS height; the attribute becomes pixels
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
  const boxes = laneSamples();
  const nextStart = (s) => Math.min(LW, ...boxes
    .filter((o) => o.kind === s.kind && d.beats[o.start] > d.beats[s.start])
    .map((o) => tx(d.beats[o.start], LW)));
  for (const s of boxes) {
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
    if (lx + 14 < x1) {                            // the name stops where the next box starts
      l.save();
      l.beginPath(); l.rect(lx + 2, y + 3, Math.max(x1, nextStart(s)) - lx - 5, 13); l.clip();
      l.fillRect(lx + 2, y + 3, tw, 13);
      l.fillStyle = kept ? css("--accent") : "#fff";
      l.fillText(label, lx + 5, y + 13);
      l.restore();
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

$("#scroll").addEventListener("pointerdown", (e) => {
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
lanes.addEventListener("pointerdown", (e) => {
  if (!S.song) return;
  const r = lanes.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
  if (x < LABEL_W) return;
  const row = Math.min(KINDS.length - 1, Math.floor((y / r.height) * KINDS.length));
  const i = barAt(x, r.width);
  S.drag = { type: "lane", row, i0: i, i1: i, x0: x, moved: false };
});
window.addEventListener("pointermove", (e) => {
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
// the browser took the touch over (a swipe up or down scrolls the page): drop the drag
window.addEventListener("pointercancel", () => {
  if (!S.drag) return;
  const cut = S.drag.type === "cut";
  S.drag = null;
  if (cut) { renderEditorChrome(); renderPads(); drawLoop(); } else if (S.song) drawSong();
});
window.addEventListener("pointerup", (e) => {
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
  if (S.fxSample !== s) { S.fxSample = s; S.fxDry = false; renderFx(); }
  renderTempo();
  renderEditorChrome();
  renderPads();
  drawSong();
  const req = s.req = (s.req || 0) + 1;
  try {
    const q = `start=${s.start}&end=${s.end}&source=${s.source}&zero=${s.zero ? 1 : 0}${tempoQuery(s)}`;
    s.tempoLoaded = tempoQuery(s);
    const base = `/api/songs/${encodeURIComponent(s.song)}`;
    const [wav, cuts] = await Promise.all([
      api(`${base}/loop.wav?${q}`).then((r) => r.arrayBuffer()),
      api(`${base}/chops?${q}&n=${s.n}&mode=${s.mode}`).then((r) => r.json()),
    ]);
    const buffer = await ac().decodeAudioData(wav);
    if (S.sample !== s || s.req !== req) return;   // another sample or a newer edit took over
    s.buffer = buffer;
    s.mono = monoOf(buffer);
    s.wet = s.wetMono = null;
    updateWet();
    s.offset = cuts.offset; s.loopBeats = cuts.beats;
    if (hand) {
      // same spots in the song, then onto this loop's kind of zero point
      s.length = cuts.length;
      const place = hand.length ? (c) => Math.round((c * s.length) / hand.length) : (c) => c + hand.offset - s.offset;
      const moved = hand.cuts.slice(1).map(place).filter((c) => c > 0 && c < s.length - 1);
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
    const q = `start=${s.start}&end=${s.end}&source=${s.source}&n=${s.n}&mode=${s.mode}&zero=${s.zero ? 1 : 0}${tempoQuery(s)}`;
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
  $("#edMeta").textContent = `${sampleBars(s)} bar${sampleBars(s) > 1 ? "s" : ""}  ·  ${sampleBpm(s).toFixed(1)}${targetBpm(s) ? ` → ${+targetBpm(s).toFixed(1)}` : ""} bpm  ·  starts ${fmtTime(S.song.beats[s.start])}  ·  ${SOURCE_NAME[s.source]}${s.theLoop && s.source === "mix" ? "  ·  the song's loop" : ""}${s.edited ? "  ·  chops moved by hand" : ""}`;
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
  s.theLoop = false;          // moved, it isn't the song's loop any more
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
  const m = (!S.fxDry && s.wetMono) || s.mono, per = m.length / W;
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
  const reach = S.coarse ? 14 : 5;   // a finger needs more room than a mouse
  for (let i = 1; i < s.cuts.length; i++) if (Math.abs(loopX(s.cuts[i], W) - x) <= reach) return i;
  return -1;
}
loopCanvas.addEventListener("pointermove", (e) => {
  if (S.drag || e.pointerType !== "mouse") return;
  const r = loopCanvas.getBoundingClientRect();
  const i = cutAt(e.clientX - r.left, r.width);
  loopCanvas.style.cursor = i > 0 ? "ew-resize" : "pointer";
  if (i !== (S.hover ?? -1)) { S.hover = i > 0 ? i : null; drawLoop(); }
});
loopCanvas.addEventListener("pointerdown", (e) => {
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
      if (on) b.onpointerdown = (e) => { e.preventDefault(); playPad(pad); };
      el.appendChild(b);
    }
  }
  markLearn();
}
$("#loopPad").onpointerdown = (e) => { e.preventDefault(); toggleLoop(); };

function playPad(pad, level = 1) {
  const s = S.sample;
  if (!s || !s.buffer || !s.cuts || pad > s.cuts.length) return;
  stopVoices();                                       // mono, polyphony 1: like the MPC pads
  const a = s.cuts[pad - 1], b = pad < s.cuts.length ? s.cuts[pad] : s.length;
  const src = ac().createBufferSource();
  const rate = 2 ** (s.tune / 12);
  src.buffer = playBuf(s);
  src.playbackRate.value = rate;
  if (level < 1) {
    const g = ac().createGain();
    g.gain.value = level;
    src.connect(g).connect(ac().destination);
  } else src.connect(ac().destination);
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
  const rate = 2 ** (s.tune / 12);
  S.loopVoice = { ...loopSource(playBuf(s), rate, 0, 0), rate, t0: ac().currentTime, loop: true };
  $("#playLoop").textContent = "❚❚";
  $("#playLoop").classList.add("on");
  tick();
}
$("#playLoop").onclick = toggleLoop;

function loopSource(buffer, rate, offset, fade) {
  const src = ac().createBufferSource(), gain = ac().createGain(), now = ac().currentTime;
  src.buffer = buffer;
  src.loop = true;
  src.playbackRate.value = rate;
  src.connect(gain).connect(ac().destination);
  if (fade) { gain.gain.setValueAtTime(0, now); gain.gain.linearRampToValueAtTime(1, now + fade); }
  src.start(0, offset);
  return { src, gain };
}

// the effects changed while the loop plays: carry on from the same spot in the new render
function swapLoopBuffer() {
  const v = S.loopVoice, s = S.sample;
  if (!v || !s || !s.buffer || v.src.buffer === playBuf(s)) return;
  const fade = 0.02, now = ac().currentTime, buf = playBuf(s);
  const offset = (((now - v.t0) * v.rate) % buf.duration + buf.duration) % buf.duration;
  v.gain.gain.setValueAtTime(1, now);
  v.gain.gain.linearRampToValueAtTime(0, now + fade);
  try { v.src.stop(now + fade); } catch {}
  Object.assign(v, loopSource(buf, v.rate, offset, fade));
}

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

// ------------------------------------------------------------------ tempo
// Each sample can be stretched (same pitch) or sped up/slowed down (the pitch follows), to its
// own tempo or, left empty, the project tempo in the tray. The server does it, before the chops
// are found and before the effects, so the kit's loop, chops and effects are all at that tempo.

S.projectBpm = +localStorage.getItem("chop.bpm") || null;
const stretchOf = (s) => s.stretch || (s.stretch = { mode: "off", bpm: null });

// the sample's tempo before stretching: from the song, or as kept
function srcBpm(s) {
  return S.song && S.song.name === s.song && S.song.beats ? sampleBpm(s) : s.srcBpm || null;
}

// the tempo to stretch to, or 0 for none (off, nothing to follow, or further than half/double)
function targetBpm(s) {
  const st = stretchOf(s), to = st.bpm || S.projectBpm, from = srcBpm(s);
  if (st.mode === "off" || !to || !from) return 0;
  const k = from / to;
  return k >= 0.5 && k <= 2 ? to : 0;
}
const tempoQuery = (s) => (targetBpm(s) ? `&bpm=${targetBpm(s)}&smode=${stretchOf(s).mode}` : "");

function renderTempo() {
  const s = S.sample;
  if (!s) return;
  const st = stretchOf(s), from = srcBpm(s), to = st.bpm || S.projectBpm;
  for (const b of document.querySelectorAll("#tmode button")) b.classList.toggle("on", b.dataset.m === st.mode);
  $("#tfrom").textContent = from ? from.toFixed(1) : "–";
  const inp = $("#tbpm");
  if (document.activeElement !== inp) inp.value = st.bpm ?? "";
  inp.placeholder = S.projectBpm ? `${S.projectBpm}` : "—";
  inp.disabled = st.mode === "off";
  const note = $("#tnote");
  note.classList.remove("warn");
  if (st.mode === "off") note.textContent = "";
  else if (!to) note.textContent = "type a tempo, or set the project's (bottom)";
  else if (!targetBpm(s)) { note.textContent = "too far: half to double the tempo"; note.classList.add("warn"); }
  else {
    const follows = st.bpm ? "" : "project tempo · ";
    note.textContent = st.mode === "speed"
      ? `${follows}pitch ${to > from ? "+" : ""}${(12 * Math.log2(to / from)).toFixed(1)} semitones`
      : `${follows}${Math.round((from / to) * 100)}% length, same pitch`;
  }
}

// the loop again at the new tempo; cuts moved by hand go to the same spots in it
function applyTempo() {
  const s = S.sample;
  renderTempo();
  if (!s || !s.cuts || s.tempoLoaded === tempoQuery(s)) return;   // already at this tempo
  openSample(s, false, s.edited ? { cuts: [...s.cuts], length: s.length } : null);
}

$("#tmode").onclick = (e) => {
  const s = S.sample, m = e.target.dataset && e.target.dataset.m;
  if (!s || !m) return;
  stretchOf(s).mode = m;
  applyTempo();
};
$("#tbpm").onchange = (e) => {
  const s = S.sample;
  if (!s) return;
  const v = parseFloat(e.target.value);
  stretchOf(s).bpm = v > 0 ? v : null;
  applyTempo();
};
$("#projBpm").value = S.projectBpm || "";
$("#projBpm").onchange = (e) => {
  const v = parseFloat(e.target.value);
  S.projectBpm = v > 0 ? v : null;
  if (S.projectBpm) localStorage.setItem("chop.bpm", S.projectBpm); else localStorage.removeItem("chop.bpm");
  renderKept();
  const s = S.sample;
  if (s && stretchOf(s).mode !== "off" && !stretchOf(s).bpm) applyTempo(); else renderTempo();
};

// ------------------------------------------------------------------ effects
// Each sample has its own effects. They're rendered in the browser into a "wet" copy of the
// loop; the pads and the loop play that copy, and the export prints that same render into the
// WAV, so the kit sounds like what you heard. They come before tune, as the MPC pitches the
// printed WAV. The loop is rendered as if it had been playing round already, so the reverb tail
// and the compressor carry over from its end into its start, like resampling a running loop.

const LOG = (lo, hi) => ({ to: (v) => lo * (hi / lo) ** v, from: (x) => Math.log(x / lo) / Math.log(hi / lo) });
const LIN = (lo, hi) => ({ to: (v) => lo + (hi - lo) * v, from: (x) => (x - lo) / (hi - lo) });
const fmtHz = (x) => (x >= 1000 ? `${+(x / 1000).toFixed(x < 10000 ? 1 : 0)}k` : `${Math.round(x)}`);
const fmtDb = (x) => `${x > 0.05 ? "+" : ""}${x.toFixed(1)}`;
const fmtPct = (x) => `${Math.round(x)}%`;

const FX = [
  { id: "hp", name: "Hi-pass", knobs: [
    { id: "freq", name: "Freq", scale: LOG(20, 2000), def: 120, fmt: fmtHz },
    { id: "res", name: "Res", scale: LIN(0, 100), def: 0, fmt: fmtPct }] },
  { id: "lp", name: "Lo-pass", knobs: [
    { id: "freq", name: "Freq", scale: LOG(200, 20000), def: 4000, fmt: fmtHz },
    { id: "res", name: "Res", scale: LIN(0, 100), def: 0, fmt: fmtPct }] },
  { id: "eq", name: "EQ", knobs: [
    { id: "low", name: "Low", scale: LIN(-12, 12), def: 0, fmt: fmtDb },
    { id: "mid", name: "Mid", scale: LIN(-12, 12), def: 0, fmt: fmtDb },
    { id: "midf", name: "Mid Hz", scale: LOG(200, 6000), def: 1000, fmt: fmtHz },
    { id: "high", name: "High", scale: LIN(-12, 12), def: 0, fmt: fmtDb }] },
  { id: "trans", name: "Transient", knobs: [
    { id: "attack", name: "Attack", scale: LIN(-100, 100), def: 30, fmt: (x) => `${x > 0.5 ? "+" : ""}${Math.round(x)}%` },
    { id: "sustain", name: "Sustain", scale: LIN(-100, 100), def: 0, fmt: (x) => `${x > 0.5 ? "+" : ""}${Math.round(x)}%` }] },
  { id: "comp", name: "Comp", knobs: [
    { id: "thr", name: "Thresh", scale: LIN(-48, 0), def: -18, fmt: (x) => `${Math.round(x)}dB` },
    { id: "ratio", name: "Ratio", scale: LOG(1, 20), def: 4, fmt: (x) => `${x.toFixed(x < 10 ? 1 : 0)}:1` },
    { id: "att", name: "Attack", scale: LOG(1, 100), def: 10, fmt: (x) => `${x.toFixed(x < 10 ? 1 : 0)}ms` },
    { id: "rel", name: "Release", scale: LOG(30, 1000), def: 150, fmt: (x) => `${Math.round(x)}ms` }] },
  { id: "verb", name: "Reverb", knobs: [
    { id: "size", name: "Size", scale: LOG(0.2, 5), def: 1.5, fmt: (x) => `${x.toFixed(1)}s` },
    { id: "tone", name: "Tone", scale: LOG(1000, 16000), def: 6000, fmt: fmtHz },
    { id: "mix", name: "Mix", scale: LIN(0, 100), def: 20, fmt: fmtPct }] },
  { id: "clip", name: "Clipper", knobs: [
    { id: "drive", name: "Drive", scale: LIN(0, 24), def: 6, fmt: (x) => `+${x.toFixed(1)}` },
    { id: "ceil", name: "Ceiling", scale: LIN(-12, 0), def: -1, fmt: fmtDb },
    { id: "soft", name: "Soft", scale: LIN(0, 100), def: 0, fmt: fmtPct }] },
];

// a sample's effects, filled in with the defaults (older kept samples have none: all off)
function fxOf(s) {
  const fx = s.fx || {};
  for (const m of FX) {
    fx[m.id] = { on: false, ...Object.fromEntries(m.knobs.map((k) => [k.id, k.def])), ...(fx[m.id] || {}) };
  }
  // the chain order, set by dragging the modules: every module once (one added later goes last)
  const ids = FX.map((m) => m.id), order = (fx.order || []).filter((id, i, a) => ids.includes(id) && a.indexOf(id) === i);
  fx.order = [...order, ...ids.filter((id) => !order.includes(id))];
  return (s.fx = fx);
}
const FX_BY_ID = Object.fromEntries(FX.map((m) => [m.id, m]));
const fxActive = (fx) => !!fx && FX.some((m) => fx[m.id] && fx[m.id].on);
const copyFx = (fx) => (fx ? JSON.parse(JSON.stringify(fx)) : undefined);
const resDb = (r) => -3 + r * 0.18;   // filter resonance: 0% flat (Butterworth), 100% a +15 dB peak

// reverb: decaying stereo noise, the same for the same size every time
const irCache = new Map();
function reverbIR(size) {
  const key = size.toFixed(2);
  if (!irCache.has(key)) {
    const n = Math.max(1, Math.round(size * SR)), chans = [];
    for (let c = 0; c < 2; c++) {
      let seed = 0x9e3779b9 + c * 7919;
      const rand = () => {   // mulberry32
        seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const d = new Float32Array(n);
      let energy = 0;
      for (let i = 0; i < n; i++) {
        d[i] = (rand() * 2 - 1) * Math.exp((-6.9 * i) / n) * Math.min(1, i / (0.004 * SR));   // -60 dB at the end
        energy += d[i] * d[i];
      }
      const k = 1 / Math.sqrt(energy || 1);
      for (let i = 0; i < n; i++) d[i] *= k;
      chans.push(d);
    }
    if (irCache.size > 8) irCache.delete(irCache.keys().next().value);
    irCache.set(key, chans);
  }
  return irCache.get(key);
}

// clipper curve over -K..K (scaled into the shaper's -1..1): straight up to the knee, then flat
// at 1 (hard) or bending over into it (soft: the knee starts lower and tanh rounds it off)
const CLIP_K = 4, clipCurves = new Map();
function clipCurve(soft) {
  const key = soft.toFixed(3);
  if (!clipCurves.has(key)) {
    const n = 8193, d = new Float32Array(n), knee = 1 - soft;
    for (let i = 0; i < n; i++) {
      const t = CLIP_K * ((2 * i) / (n - 1) - 1), a = Math.abs(t);
      const y = a <= knee ? a : soft > 0 ? knee + soft * Math.tanh((a - knee) / soft) : 1;
      d[i] = Math.sign(t) * y;
    }
    if (clipCurves.size > 8) clipCurves.delete(clipCurves.keys().next().value);
    clipCurves.set(key, d);
  }
  return clipCurves.get(key);
}

// transient shaper: two envelope pairs on the louder channel (so the stereo image holds still).
// Attack: a fast and a slow envelope, released alike; the fast one runs ahead of the slow one
// only on a hit. Sustain: the same attack, released fast and slow; the slow one stays above
// only in the tail. Their difference in dB, times the knob, is the gain (at most +-24 dB).
const TRANSIENT_JS = `
class Transient extends AudioWorkletProcessor {
  static get parameterDescriptors() { return [{ name: "attack", defaultValue: 0 }, { name: "sustain", defaultValue: 0 }]; }
  constructor() {
    super();
    const k = (ms) => Math.exp(-1000 / (ms * sampleRate));
    this.k = { fast: k(0.5), slow: k(20), rel: k(60), relFast: k(30), relSlow: k(400) };
    this.e = [0, 0, 0, 0];
  }
  process(inputs, outputs, p) {
    const inp = inputs[0], out = outputs[0], k = this.k, e = this.e;
    if (!inp.length) return true;
    const A = p.attack[0] / 100, Su = p.sustain[0] / 100, tiny = 1e-6;
    const follow = (i, x, att, rel) => { const c = x > e[i] ? att : rel; e[i] = c * e[i] + (1 - c) * x; return e[i]; };
    for (let n = 0; n < inp[0].length; n++) {
      let x = 0;
      for (const ch of inp) x = Math.max(x, Math.abs(ch[n]));
      const hit = 20 * Math.log10((follow(0, x, k.fast, k.rel) + tiny) / (follow(1, x, k.slow, k.rel) + tiny));
      const tail = 20 * Math.log10((follow(2, x, k.fast, k.relSlow) + tiny) / (follow(3, x, k.fast, k.relFast) + tiny));
      const g = 10 ** (Math.max(-24, Math.min(24, A * hit + Su * tail)) / 20);
      for (let c = 0; c < out.length; c++) out[c][n] = (inp[c] || inp[0])[n] * g;
    }
    return true;
  }
}
registerProcessor("transient", Transient);`;
const TRANSIENT_URL = URL.createObjectURL(new Blob([TRANSIENT_JS], { type: "application/javascript" }));

async function renderWet(dry, fx) {
  const len = dry.length, nch = dry.numberOfChannels;
  const warm = 0.05 + (fx.verb.on ? fx.verb.size : 0) + (fx.comp.on ? (3 * fx.comp.rel) / 1000 : 0) + (fx.trans.on ? 1.2 : 0);
  const passes = 1 + Math.ceil((warm * SR) / len);
  const ctx = new OfflineAudioContext(nch, len * passes, SR);
  if (fx.trans.on) await ctx.audioWorklet.addModule(TRANSIENT_URL);
  const src = ctx.createBufferSource();
  src.buffer = dry;
  src.loop = true;
  let node = src;
  const add = (n) => { node.connect(n); node = n; };
  const biquad = (type, freq, q, gain) => {
    const b = ctx.createBiquadFilter();
    b.type = type; b.frequency.value = freq;
    if (q != null) b.Q.value = q;
    if (gain != null) b.gain.value = gain;
    add(b);
  };
  const stage = {
    hp: () => biquad("highpass", fx.hp.freq, resDb(fx.hp.res)),
    lp: () => biquad("lowpass", fx.lp.freq, resDb(fx.lp.res)),
    eq: () => {
      biquad("lowshelf", 120, null, fx.eq.low);
      biquad("peaking", fx.eq.midf, 1, fx.eq.mid);
      biquad("highshelf", 8000, null, fx.eq.high);
    },
    trans: () => {
      const t = new AudioWorkletNode(ctx, "transient", { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [nch],
        channelCount: nch, channelCountMode: "explicit", parameterData: { attack: fx.trans.attack, sustain: fx.trans.sustain } });
      add(t);
    },
    comp: () => {
      const c = ctx.createDynamicsCompressor();
      c.threshold.value = fx.comp.thr; c.knee.value = 6; c.ratio.value = fx.comp.ratio;
      c.attack.value = fx.comp.att / 1000; c.release.value = fx.comp.rel / 1000;
      add(c);
    },
    verb: () => {
      const out = ctx.createGain(), dryG = ctx.createGain(), wetG = ctx.createGain();
      const conv = ctx.createConvolver(), tone = ctx.createBiquadFilter();
      const ir = ctx.createBuffer(2, reverbIR(fx.verb.size)[0].length, SR);
      reverbIR(fx.verb.size).forEach((d, c) => ir.copyToChannel(d, c));
      conv.normalize = false; conv.buffer = ir;
      tone.type = "lowpass"; tone.frequency.value = fx.verb.tone;
      dryG.gain.value = 1 - fx.verb.mix / 100;
      wetG.gain.value = fx.verb.mix / 100;
      node.connect(dryG).connect(out);
      node.connect(conv).connect(tone).connect(wetG).connect(out);
      node = out;
    },
    clip: () => {
      const ceil = 10 ** (fx.clip.ceil / 20);
      const pre = ctx.createGain(), shaper = ctx.createWaveShaper(), post = ctx.createGain();
      pre.gain.value = 10 ** (fx.clip.drive / 20) / (ceil * CLIP_K);
      shaper.curve = clipCurve(fx.clip.soft / 100);
      shaper.oversample = "4x";
      post.gain.value = ceil;
      add(pre); add(shaper); add(post);
    },
  };
  const chain = fx.order.filter((id) => fx[id].on);
  for (const id of chain) stage[id]();
  node.connect(ctx.destination);
  src.start();
  const r = await ctx.startRendering();
  // the last time round; scaled down only if it would clip, as the export does
  const out = new AudioBuffer({ numberOfChannels: nch, length: len, sampleRate: SR });
  let peak = 0;
  const parts = [];
  for (let c = 0; c < nch; c++) {
    const d = r.getChannelData(c).slice(len * (passes - 1));
    for (let i = 0; i < len; i++) { const a = Math.abs(d[i]); if (a > peak) peak = a; }
    parts.push(d);
  }
  // with the clipper last, hold its ceiling exactly (oversampling lets peaks overshoot a little)
  const ceil = chain[chain.length - 1] === "clip" ? 10 ** (fx.clip.ceil / 20) : Infinity;
  if (peak > ceil) peak = ceil;
  const k = peak > 0.999 ? 0.999 / peak : 1, fade = Math.min(len, Math.round(0.003 * SR));
  parts.forEach((d, c) => {
    if (ceil < Infinity) for (let i = 0; i < len; i++) d[i] = Math.max(-ceil, Math.min(ceil, d[i]));
    if (k !== 1) for (let i = 0; i < len; i++) d[i] *= k;
    // the same 3 ms fade the dry loop ends with: a reverb tail mustn't click when the last pad stops
    for (let i = 0; i < fade; i++) d[len - fade + i] *= 1 - i / Math.max(1, fade - 1);
    out.copyToChannel(d, c);
  });
  return out;
}

// "on 0" with effects: reverb, comp and clipper can leave audio where a cut was silent, and the
// pad would click. Only at those cuts, a 0.5 ms fade into the cut and out of it (the dry loop's
// cuts, and cuts the effects left quiet, stay as they are).
const CUT_FADE = Math.round(0.0005 * SR);   // "quiet" is QUIET, the same as for "on 0"
function withCutFades(buf, cuts) {
  const out = new AudioBuffer({ numberOfChannels: buf.numberOfChannels, length: buf.length, sampleRate: SR });
  const chans = [];
  for (let c = 0; c < buf.numberOfChannels; c++) chans.push(buf.getChannelData(c).slice());
  for (const cut of cuts) {
    if (cut < 0 || cut >= buf.length || chans.every((d) => Math.abs(d[cut]) <= QUIET)) continue;
    for (const d of chans) {
      for (let i = 0; i < CUT_FADE && cut + i < d.length; i++) d[cut + i] *= i / CUT_FADE;
      for (let i = 1; i <= CUT_FADE && cut - i >= 0 && cut > 0; i++) d[cut - i] *= (i - 1) / CUT_FADE;
    }
  }
  chans.forEach((d, c) => out.copyToChannel(d, c));
  return out;
}

// what the pads and the loop play: the wet render (with its cut fades), unless there's none yet
// or "dry" is on; summed to one channel when the sample is set to mono
function playBuf(s) {
  let b = s.buffer;
  if (!S.fxDry && s.wet) {
    const key = s.zero && s.cuts ? s.cuts.join(",") : "";
    if (!(s.wetPlay && s.wetPlayFrom === s.wet && s.wetPlayKey === key)) {
      s.wetPlay = key ? withCutFades(s.wet, s.cuts) : s.wet;
      s.wetPlayFrom = s.wet; s.wetPlayKey = key;
    }
    b = s.wetPlay;
  }
  if (!s.sumMono || b.numberOfChannels < 2) return b;
  if (s.monoFrom !== b) {   // (L+R)/2, as the export does
    s.monoBuf = new AudioBuffer({ numberOfChannels: 1, length: b.length, sampleRate: SR });
    s.monoBuf.copyToChannel(monoOf(b), 0);
    s.monoFrom = b;
  }
  return s.monoBuf;
}

function renderChans() {
  const mono = !!(S.sample && S.sample.sumMono);
  for (const b of document.querySelectorAll("#chans button")) b.classList.toggle("on", (b.dataset.ch === "1") === mono);
}
$("#chans").onclick = (e) => {
  const s = S.sample, ch = e.target.dataset && e.target.dataset.ch;
  if (!s || !ch) return;
  s.sumMono = ch === "1";
  renderChans();
  swapLoopBuffer();
};

let wetBusy = false, wetAgain = false;
async function updateWet() {
  if (wetBusy) { wetAgain = true; return; }   // one render at a time; the latest settings win
  wetBusy = true;
  try {
    do {
      wetAgain = false;
      const s = S.sample;
      if (!s || !s.buffer) break;
      const dry = s.buffer, fx = copyFx(fxOf(s));
      const wet = fxActive(fx) ? await renderWet(dry, fx) : null;
      if (S.sample !== s || s.buffer !== dry) continue;
      s.wet = wet;
      s.wetMono = wet && monoOf(wet);
      if (!wetAgain) { swapLoopBuffer(); drawLoop(); }
    } while (wetAgain);
  } catch (e) { console.error(e); toast(`Effects: ${e.message}`, true); }
  finally { wetBusy = false; }
}

function renderFx() {
  const s = S.sample, rack = $("#fxRack");
  const fx = fxOf(s);
  rack.innerHTML = "";
  rack.style.setProperty("--kc", COLOR[s.kind]);
  fx.order.forEach((id, pos) => {
    const m = FX_BY_ID[id];
    const mod = document.createElement("div");
    mod.className = "fxmod" + (fx[m.id].on ? " on" : "");
    mod.dataset.id = id;
    const name = document.createElement("div");
    name.className = "fxname";
    name.innerHTML = `<span class="grip">⠿</span><span class="pos">${pos + 1}</span><i></i>${m.name}`;
    name.title = `Click to turn ${m.name.toLowerCase()} on or off; drag to move it in the chain`;
    // press the name: a tap switches the module on or off, a drag moves it along the chain
    let press = null;
    const target = (e) => {
      const over = document.elementFromPoint(e.clientX, e.clientY);
      const to = over && over.closest(".fxmod");
      if (!to || to === mod || !rack.contains(to)) return null;
      const r = to.getBoundingClientRect();
      return { to, after: e.clientX > r.left + r.width / 2 };
    };
    const clearMarks = () => rack.querySelectorAll(".dropbefore, .dropafter").forEach((x) => x.classList.remove("dropbefore", "dropafter"));
    name.onpointerdown = (e) => {
      try { name.setPointerCapture(e.pointerId); } catch {}
      press = { x: e.clientX, y: e.clientY, moved: false };
    };
    name.onpointermove = (e) => {
      if (!press) return;
      if (!press.moved && Math.hypot(e.clientX - press.x, e.clientY - press.y) < 6) return;
      press.moved = true;
      mod.classList.add("dragging");
      clearMarks();
      const t = target(e);
      if (t) t.to.classList.add(t.after ? "dropafter" : "dropbefore");
    };
    name.onpointerup = (e) => {
      if (!press) return;
      const moved = press.moved;
      press = null;
      clearMarks();
      mod.classList.remove("dragging");
      if (!moved) { fx[m.id].on = !fx[m.id].on; mod.classList.toggle("on", fx[m.id].on); updateWet(); return; }
      const t = target(e);
      if (!t) return;
      const order = fx.order.filter((x) => x !== id);
      order.splice(order.indexOf(t.to.dataset.id) + (t.after ? 1 : 0), 0, id);
      fx.order = order;
      renderFx();
      if (fxActive(fx)) updateWet();
    };
    name.onpointercancel = () => { press = null; clearMarks(); mod.classList.remove("dragging"); };
    const knobs = document.createElement("div");
    knobs.className = "knobs";
    for (const k of m.knobs) knobs.appendChild(knobEl(fx, m, k, mod));
    mod.append(name, knobs);
    rack.appendChild(mod);
  });
  $("#fxDry").classList.toggle("on", !!S.fxDry);
  renderChans();
}

function knobEl(fx, m, k, mod) {
  const el = document.createElement("div");
  el.className = "knob";
  el.title = `${m.name} ${k.name.toLowerCase()}: drag up or down (shift for fine), double-click to reset`;
  el.innerHTML = `<div class="dial"><b></b></div><span class="kname">${k.name}</span><span class="kval"></span>`;
  const clamp = (v) => Math.max(0, Math.min(1, v));
  const show = () => {
    el.style.setProperty("--v", clamp(k.scale.from(fx[m.id][k.id])));
    el.querySelector(".kval").textContent = k.fmt(fx[m.id][k.id]);
  };
  const set = (v) => {
    fx[m.id][k.id] = +k.scale.to(clamp(v)).toPrecision(4);
    if (!fx[m.id].on) { fx[m.id].on = true; mod.classList.add("on"); }   // touching a knob turns it on
    show();
    updateWet();
  };
  let drag = null;
  el.onpointerdown = (e) => {
    try { el.setPointerCapture(e.pointerId); } catch {}
    drag = { y: e.clientY, v: clamp(k.scale.from(fx[m.id][k.id])) };
  };
  el.onpointermove = (e) => {
    if (!drag || e.clientY === drag.y) return;
    set(drag.v + (drag.y - e.clientY) / (e.shiftKey ? 800 : 160));
  };
  el.onpointerup = el.onpointercancel = () => { drag = null; };
  el.ondblclick = () => set(k.scale.from(k.def));
  el.addEventListener("wheel", (e) => {
    e.preventDefault();
    set(clamp(k.scale.from(fx[m.id][k.id])) - Math.sign(e.deltaY) * (e.shiftKey ? 0.005 : 0.025));
  }, { passive: false });
  show();
  return el;
}

$("#fxDry").onclick = () => {
  S.fxDry = !S.fxDry;
  $("#fxDry").classList.toggle("on", S.fxDry);
  swapLoopBuffer();
  if (S.sample) drawLoop();
};
$("#fxReset").onclick = () => {
  const s = S.sample;
  if (!s) return;
  s.fx = undefined;
  renderFx();
  updateWet();
};

// ------------------------------------------------------------------ keep & export

function keep() {
  const s = S.sample;
  if (!s || !s.cuts) return;
  const snap = { song: s.song, name: s.name, kind: s.kind, start: s.start, end: s.end, source: s.source,
                 stretch: { ...stretchOf(s) }, srcBpm: sampleBpm(s),
                 n: s.cuts.length, mode: s.mode, tune: s.tune, cuts: [...s.cuts], length: s.length, zero: !!s.zero,
                 loopBeats: s.loopBeats, edited: s.edited, found: s.found, title: S.song.title,
                 bars: sampleBars(s), fx: fxActive(s.fx) ? copyFx(s.fx) : undefined, sumMono: !!s.sumMono };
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
    c.innerHTML = `<i style="background:${COLOR[k.kind]}"></i>${escapeHtml(k.name)} <small>${bars}${k.n} chops${k.tune ? ` · ${k.tune > 0 ? "+" : ""}${k.tune}st` : ""}${targetBpm(k) ? ` · ${k.stretch.mode === "speed" ? "speed" : "→"} ${+targetBpm(k).toFixed(1)}bpm` : ""}${fxActive(k.fx) ? " · fx" : ""}${k.sumMono ? " · mono" : ""}</small><button title="Remove">×</button>`;
    c.title = k.title;
    c.onclick = async (e) => {
      if (e.target.tagName === "BUTTON") { S.kept.delete(key); saveKept(); renderKept(); if (S.song) drawSong(); if (S.sample) renderEditorChrome(); return; }
      if (S.mode === "seq") { seqFocus(key); return; }
      if (!S.song || S.song.name !== k.song) await openSong(k.song);
      openSample({ ...k, cuts: [...k.cuts], fx: copyFx(k.fx) }, true);
    };
    el.appendChild(c);
  }
  $("#export").disabled = !S.kept.size;
  if (typeof seqKeptChanged === "function") seqKeptChanged();
}

// a kept sample's loop with its effects printed, for the export: the same render the pads play
async function printedAudio(k) {
  const q = `start=${k.start}&end=${k.end}&source=${k.source}&zero=${k.zero ? 1 : 0}${tempoQuery(k)}`;
  const wav = await (await api(`/api/songs/${encodeURIComponent(k.song)}/loop.wav?${q}`)).arrayBuffer();
  let wet = await renderWet(await ac().decodeAudioData(wav), fxOf({ fx: copyFx(k.fx) }));
  // kept at another project tempo: the cuts move with the length (the server does the same)
  const cuts = k.length && k.length !== wet.length ? k.cuts.map((c) => Math.round((c * wet.length) / k.length)) : k.cuts;
  if (k.zero) wet = withCutFades(wet, cuts);
  const n = wet.length, all = new Float32Array(n * wet.numberOfChannels);
  for (let c = 0; c < wet.numberOfChannels; c++) all.set(wet.getChannelData(c), c * n);
  const url = await new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(new Blob([all.buffer]));
  });
  return { audio: url.slice(url.indexOf(",") + 1), channels: wet.numberOfChannels };
}

async function loadDestinations() {
  try {
    S.destinations = await (await api("/api/destinations")).json();
    $("#dest").innerHTML = S.destinations.map((d) => `<option value="${escapeHtml(d.path)}">${escapeHtml(d.label)}</option>`).join("");
  } catch (e) { toast(e.message, true); }
}

$("#chopWavs").checked = localStorage.getItem("chop.chopWavs") === "1";
$("#chopWavs").onchange = () => localStorage.setItem("chop.chopWavs", $("#chopWavs").checked ? "1" : "0");

$("#export").onclick = async () => {
  const dest = $("#dest").value;
  const bySong = new Map();
  for (const k of S.kept.values()) {
    if (!bySong.has(k.song)) bySong.set(k.song, []);
    bySong.get(k.song).push(k);
  }
  $("#export").disabled = true;
  $("#export").textContent = "Exporting…";
  // to the phone: every song's kits go in one zip, downloaded at the end
  const bundle = dest === "download" ? [...crypto.getRandomValues(new Uint8Array(12))].map((b) => b.toString(16).padStart(2, "0")).join("") : null;
  try {
    let count = 0, folder = "";
    for (const [song, kept] of bySong) {
      const samples = [];
      for (const k of kept) {
        const one = { name: k.name, kind: k.kind, start: k.start, end: k.end, source: k.source, cuts: k.cuts, tune: k.tune, zero: !!k.zero, mono: !!k.sumMono,
                      bpm: targetBpm(k), smode: stretchOf(k).mode === "speed" ? "speed" : "stretch", length: k.length };
        if (fxActive(k.fx)) Object.assign(one, await printedAudio(k));
        if (typeof seqPatternsFor === "function") one.patterns = seqPatternsFor(keyOf(k));
        samples.push(one);
      }
      const r = await (await api("/api/export", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ song, dest, samples, bundle, chop_wavs: $("#chopWavs").checked, bpm: typeof seqBpm === "function" ? +seqBpm().toFixed(2) : 90 }),
      })).json();
      count += r.written.length;
      folder = r.folder;
    }
    if (bundle) {
      const a = document.createElement("a");
      a.href = `/api/download/${bundle}`;
      a.download = "";
      document.body.appendChild(a); a.click(); a.remove();
      toast(`Downloading ${count} kit${count > 1 ? "s" : ""} as a zip`);
    } else {
      toast(`Exported ${count} kit${count > 1 ? "s" : ""} to ${bySong.size > 1 ? dest : folder}`);
    }
  } catch (e) { toast(`Export failed: ${e.message}`, true); }
  $("#export").textContent = "Export kits";
  $("#export").disabled = !S.kept.size;
};

// ------------------------------------------------------------------ MIDI pads
// A pad controller plays the pads (note on; hits play to the end of the chop, like the MPC's
// one-shot pads). Any input, any channel. Which note is which pad: notes 36-51 in order (what
// most pad controllers send on bank A; 52, bank B's first pad, is the whole loop), the MPC's
// classic note map, or learned by hitting each pad in turn.

const MIDI_MAPS = {
  chromatic: Array.from({ length: 17 }, (_, i) => 36 + i),
  mpc: [37, 36, 42, 82, 40, 38, 46, 44, 48, 47, 45, 43, 49, 55, 51, 53, null],
};
const LOOP_PAD = 17;
const M = {
  access: null,
  map: localStorage.getItem("chop.midi.map") || "chromatic",
  learned: JSON.parse(localStorage.getItem("chop.midi.learned") || "null"),
  vel: localStorage.getItem("chop.midi.vel") !== "0",
  learning: 0,        // the pad being learned, 1-17; 0: not learning
  draft: null,
};
if (M.map === "learned" && !M.learned) M.map = "chromatic";

const padLabel = (p) => (p === LOOP_PAD ? "the whole loop (B01)" : `A${String(p).padStart(2, "0")}`);

function noteToPad(note) {
  const list = M.map === "learned" ? M.learned : MIDI_MAPS[M.map];
  const i = list.indexOf(note);
  return i < 0 ? 0 : i + 1;
}

function midiInputs() {
  return M.access ? [...M.access.inputs.values()].filter((i) => i.state === "connected") : [];
}

function renderMidi() {
  const on = !!M.access, ins = midiInputs();
  $("#midiOn").textContent = on ? "on" : "connect";
  $("#midiOn").classList.toggle("toggle", on);
  $("#midiOn").classList.toggle("on", on);
  $("#midiOn").title = on ? "Listening to MIDI: click to stop" : "Play the pads from a MIDI pad controller";
  $("#midiMore").hidden = !on;
  $("#midiMap").value = M.map;
  $("#midiMap").querySelector('[value="learned"]').disabled = !M.learned;
  $("#midiVel").classList.toggle("on", M.vel);
  $("#midiLearn").classList.toggle("learning", !!M.learning);
  $("#midiLearn").textContent = M.learning ? "stop" : "learn";
  const note = $("#midiNote");
  note.classList.remove("warn");
  if (M.learning) note.textContent = `Hit the pad for ${padLabel(M.learning)}` + (M.learning > 1 ? " · Esc when done" : "");
  else if (!on) note.textContent = "";
  else if (!ins.length) { note.textContent = "No controller plugged in"; note.classList.add("warn"); }
  else note.textContent = ins.map((i) => i.name).join(", ");
  markLearn();
}

function markLearn() {
  document.querySelectorAll(".learn").forEach((el) => el.classList.remove("learn"));
  if (!M.learning) return;
  const el = M.learning === LOOP_PAD ? $("#loopPad") : document.querySelector(`.pad[data-pad="${M.learning}"]`);
  if (el) el.classList.add("learn");
}

function wireMidi() {
  for (const i of midiInputs()) i.onmidimessage = onMidi;
  renderMidi();
}

async function connectMidi(quiet = false) {
  if (!navigator.requestMIDIAccess) {
    if (!quiet) toast("This browser can't use MIDI: open chop.ai in Chrome or Edge", true);
    return;
  }
  try {
    M.access = await navigator.requestMIDIAccess();
  } catch (e) {
    if (!quiet) toast("MIDI wasn't allowed: allow it in the browser's site settings and try again", true);
    return;
  }
  localStorage.setItem("chop.midi", "1");
  M.access.onstatechange = wireMidi;
  wireMidi();
}

function disconnectMidi() {
  for (const i of midiInputs()) i.onmidimessage = null;
  if (M.access) M.access.onstatechange = null;
  M.access = null;
  if (M.learning) endLearn(false);
  localStorage.setItem("chop.midi", "0");
  renderMidi();
}

let warnedSound = false;
function onMidi(e) {
  const [status, note, vel] = e.data;
  if ((status & 0xf0) !== 0x90 || !vel) return;       // note on only; a note on at 0 is a note off
  if (M.learning) { learnNote(note); return; }
  const pad = noteToPad(note);
  if (!pad) return;
  if (navigator.userActivation && !navigator.userActivation.hasBeenActive && !warnedSound) {
    warnedSound = true;          // the browser won't make sound before the page has been clicked
    toast("Click anywhere on the page once, then the pads will sound");
  }
  if (S.mode === "seq") { if (pad === LOOP_PAD) toggleLoopPlay(); else seqHit(pad, M.vel ? vel / 127 : 1); return; }
  if (pad === LOOP_PAD) toggleLoop();
  else playPad(pad, M.vel ? vel / 127 : 1);
}

function learnNote(note) {
  M.draft = M.draft.map((n) => (n === note ? null : n));   // one note, one pad
  M.draft[M.learning - 1] = note;
  if (S.sample && M.learning !== LOOP_PAD) flashPad(M.learning);
  if (M.learning === LOOP_PAD) endLearn();
  else { M.learning++; renderMidi(); }
}

function startLearn() {
  M.learning = 1;
  M.draft = Array(LOOP_PAD).fill(null);
  renderMidi();
}

function endLearn(save = true) {
  if (save && M.draft && M.draft.some((n) => n !== null)) {
    M.learned = M.draft;
    M.map = "learned";
    localStorage.setItem("chop.midi.learned", JSON.stringify(M.learned));
    localStorage.setItem("chop.midi.map", M.map);
    toast(`Learned ${M.draft.filter((n) => n !== null).length} pads`);
  }
  M.learning = 0;
  M.draft = null;
  renderMidi();
}

$("#midiOn").onclick = () => (M.access ? disconnectMidi() : connectMidi());
$("#midiMap").onchange = (e) => { M.map = e.target.value; localStorage.setItem("chop.midi.map", M.map); renderMidi(); };
$("#midiLearn").onclick = () => (M.learning ? endLearn() : startLearn());
$("#midiVel").onclick = () => { M.vel = !M.vel; localStorage.setItem("chop.midi.vel", M.vel ? "1" : "0"); renderMidi(); };

// connected last time and still allowed: listen again without asking
(async () => {
  if (localStorage.getItem("chop.midi") !== "1" || !navigator.permissions) return;
  try {
    const p = await navigator.permissions.query({ name: "midi" });
    if (p.state === "granted") connectMidi(true);
  } catch {}
})();

// ------------------------------------------------------------------ phone

S.coarse = matchMedia("(pointer: coarse)").matches;   // a touch screen: bigger targets
function closeLibrary() { document.body.classList.remove("libopen"); }
$("#libBtn").onclick = () => document.body.classList.toggle("libopen");
$("#libShade").onclick = closeLibrary;

// on the computer, the ? panel says how to open chop.ai on the phone
(async () => {
  try {
    const p = await (await api("/api/phone")).json();
    const el = $("#phoneInfo");
    if (p.remote) return;
    el.innerHTML = p.on
      ? `On a phone on the same Wi-Fi, open <b class="addr">${escapeHtml(p.url)}</b> and enter the PIN <b class="addr">${escapeHtml(p.pin)}</b>.`
      : `Start chop.ai with <code>--phone</code> to use it from a phone on the same Wi-Fi.`;
  } catch {}
})();

// ------------------------------------------------------------------ help

function toggleHelp() {
  const d = $("#helpDlg");
  if (d.open) d.close(); else d.showModal();
}
$("#helpBtn").onclick = $("#helpBtn2").onclick = toggleHelp;
$("#helpDlg").onclick = (e) => { if (e.target === e.currentTarget) e.currentTarget.close(); };   // click outside

// ------------------------------------------------------------------ keyboard

const k0 = (e) => e.key.toLowerCase();
window.addEventListener("keydown", (e) => {
  const el = e.target instanceof Element ? e.target : null;
  if (el && el.closest("select, input, textarea")) return;
  if ($("#recDlg").open) {                     // recording: Space starts and stops it, nothing else
    if (e.key === " ") { e.preventDefault(); if (!e.repeat) $("#recGo").click(); }
    return;
  }
  if (k0(e) === "?") { toggleHelp(); return; }
  if (S.mode === "seq" && seqKey(e)) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === " ") e.preventDefault();          // never scroll the page
  if (e.repeat) return;
  if (k === " ") { toggleLoop(); return; }
  if (k === "escape") { if (M.learning) endLearn(); else stopAll(); return; }
  if (k === "p") { playSong(); return; }
  if (k === "k") { keep(); return; }
  if (k === "l") { toggleLoop(); return; }
  if (S.song && (k === "=" || k === "+")) { zoomBy(0.5); return; }
  if (S.song && (k === "-" || k === "_")) { zoomBy(2); return; }
  if (S.song && k === "0") { setView(0, S.song.duration); return; }
  if (PAD_KEYS[k]) { e.preventDefault(); playPad(PAD_KEYS[k]); }
});

// ------------------------------------------------------------------ updates (the Windows app)
// The server looks for a newer release when it starts. Update downloads it next to the app,
// Restart swaps it in; this page waits for the new app to answer, then reloads.

async function checkUpdate(tries = 0) {
  let u;
  try { u = await (await api("/api/update")).json(); } catch { return; }
  if (!u.enabled) return;
  if (u.state === "checking" && tries < 20) return setTimeout(() => checkUpdate(tries + 1), 1500);
  renderUpdate(u);
  if (u.state === "downloading") setTimeout(() => checkUpdate(), 500);
}

function renderUpdate(u) {
  const el = $("#update");
  const skipped = localStorage.getItem("chop.update.skip") === u.latest;
  const show = u.state === "downloading" || u.state === "ready" || u.state === "restarting" ||
    (u.state === "error" && u.available) || (u.available && !skipped);
  el.hidden = !show;
  if (!show) return;
  const notes = u.page ? `<a href="${escapeHtml(u.page)}" target="_blank" rel="noopener">what's new</a>` : "";
  const head = `<div class="msg"><b>chop.ai ${escapeHtml(u.latest)} is out</b><button class="x" title="Not now (until the next version)">×</button></div>`;
  if (u.state === "downloading") {
    el.innerHTML = `<div class="msg"><b>Downloading ${escapeHtml(u.latest)}… ${Math.round(u.fraction * 100)}%</b></div>
      <div class="bar"><i style="width:${Math.max(2, u.fraction * 100)}%"></i></div>`;
  } else if (u.state === "ready") {
    el.innerHTML = `<div class="msg"><b>${escapeHtml(u.latest)} is ready</b></div>
      <div class="row"><button class="go">Restart now</button><span style="color:var(--dim)">takes a few seconds</span></div>`;
    el.querySelector(".go").onclick = () => restartForUpdate(u);
  } else if (u.state === "restarting") {
    el.innerHTML = `<div class="msg"><b>Restarting…</b></div>`;
  } else {
    el.innerHTML = head + (u.state === "error" ? `<div class="err">${escapeHtml(u.error || "")}</div>` : "") +
      `<div class="row"><button class="go">${u.state === "error" ? "Try again" : "Update"}</button>${notes}</div>`;
    el.querySelector(".go").onclick = async () => {
      try { renderUpdate(await (await api("/api/update/download", { method: "POST" })).json()); checkUpdate(); }
      catch (e) { toast(e.message, true); }
    };
    el.querySelector(".x").onclick = () => { localStorage.setItem("chop.update.skip", u.latest); el.hidden = true; };
  }
}

async function restartForUpdate(u) {
  const busy = S.songs.some((s) => s.state === "queued" || s.state === "running");
  if (busy && !confirm("A song is being analysed. Restarting stops it; you can analyse it again after. Restart now?")) return;
  try {
    await api(`/api/update/restart${busy ? "?force=1" : ""}`, { method: "POST" });
  } catch (e) { toast(e.message, true); return checkUpdate(); }
  stopAll();
  renderUpdate({ ...u, state: "restarting" });
  // the old app quits, the new one starts (it unpacks itself first): reload when it answers
  const t0 = Date.now();
  const wait = async () => {
    try {
      const n = await (await fetch("/api/update")).json();
      if (n.pid !== u.pid) return location.reload();
    } catch { /* not up yet */ }
    if (Date.now() - t0 > 180000) {
      $("#update").innerHTML = `<div class="msg"><b class="err">The new version didn't start. Open chop.ai again.</b></div>`;
      return;
    }
    setTimeout(wait, 1000);
  };
  setTimeout(wait, 1500);
}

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
checkUpdate();
