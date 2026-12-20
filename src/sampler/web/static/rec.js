// ------------------------------------------------------------------ record in
// Record from an input on this computer (a turntable through a phono preamp, a mixer, an audio
// interface) straight into the library, then analyse it like any song. The audio is taken raw:
// no echo cancelling, noise suppression or automatic gain, in stereo at the input's own rate,
// and saved as a 24-bit WAV. Silence before the needle drops and after it lifts can be trimmed.
// Uses app.js's globals; loaded after it.

const REC_MAX_MIN = 30;                         // minutes: about 700 MB of memory at 48 kHz
const REC_JS = `
class Tap extends AudioWorkletProcessor {
  constructor() {
    super();
    this.rec = false; this.buf = null; this.n = 0; this.pk = [0, 0]; this.cnt = 0;
    this.port.onmessage = (e) => { if (!e.data.rec && this.rec) this.stop = true; this.rec = e.data.rec; };
  }
  flush(done) {
    const audio = this.buf ? this.buf.map((b) => b.slice(0, this.n)) : null;
    this.port.postMessage({ audio, done }, audio ? audio.map((a) => a.buffer) : []);
    this.buf = null; this.n = 0;
  }
  process(inputs) {
    const inp = inputs[0];
    if (this.stop) { this.stop = false; this.flush(true); }
    if (!inp || !inp.length) return true;
    const len = inp[0].length;
    for (let c = 0; c < Math.min(2, inp.length); c++) {
      let m = this.pk[c]; const d = inp[c];
      for (let i = 0; i < len; i++) { const a = d[i] < 0 ? -d[i] : d[i]; if (a > m) m = a; }
      this.pk[c] = m;
    }
    if (inp.length === 1) this.pk[1] = this.pk[0];
    if (this.rec) {
      if (this.buf && (this.buf.length !== inp.length || this.n + len > 16384)) this.flush(false);
      if (!this.buf) this.buf = inp.map(() => new Float32Array(16384));
      for (let c = 0; c < inp.length; c++) this.buf[c].set(inp[c], this.n);
      this.n += len;
    }
    this.cnt += len;
    if (this.cnt >= 2048) { this.port.postMessage({ peak: this.pk }); this.pk = [0, 0]; this.cnt = 0; }
    return true;
  }
}
registerProcessor("tap", Tap);`;
const REC_URL = URL.createObjectURL(new Blob([REC_JS], { type: "application/javascript" }));

const R = {
  ctx: null, stream: null, src: null, tap: null, mon: null,
  on: false, chunks: [], frames: 0, t0: 0, timer: 0, done: null,
  take: null,                                   // {chans: Float32Array[], rate, a, b}: the last take, a..b kept
  peak: [0, 0], hold: [0, 0], clip: false, raf: 0,
};

function recStamp() {
  const d = new Date(), p2 = (x) => String(x).padStart(2, "0");
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}${p2(d.getMinutes())}`;
}

async function openRecorder() {
  if (!navigator.mediaDevices || !window.isSecureContext) {
    toast("Recording works on the computer the turntable is plugged into: open chop.ai there", true);
    return;
  }
  const d = $("#recDlg");
  $("#recName").value = `Turntable ${recStamp()}`;
  R.take = null;
  renderRec();
  d.showModal();
  await startInput();
}
$("#recBtn").onclick = openRecorder;

// open the input (the one picked, or the default) and show its level
async function startInput() {
  stopInput();
  const id = $("#recIn").value;
  try {
    R.stream = await navigator.mediaDevices.getUserMedia({ audio: {
      deviceId: id ? { exact: id } : undefined, channelCount: { ideal: 2 },
      echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
  } catch (e) {
    $("#recNote").textContent = e.name === "NotAllowedError"
      ? "The browser wasn't allowed to use the input. Allow it (the icon at the right of the address bar), then try again."
      : `Couldn't open the input: ${e.message}`;
    $("#recNote").classList.add("warn");
    return;
  }
  // the input's own rate: the browser won't take it into a context at another rate
  R.ctx = new AudioContext({ latencyHint: "playback" });
  await R.ctx.audioWorklet.addModule(REC_URL);
  R.src = R.ctx.createMediaStreamSource(R.stream);
  R.tap = new AudioWorkletNode(R.ctx, "tap", { numberOfInputs: 1, numberOfOutputs: 1, channelCount: 2, channelCountMode: "explicit" });
  const sink = R.ctx.createGain();
  sink.gain.value = 0;
  R.src.connect(R.tap).connect(sink).connect(R.ctx.destination);
  R.mon = R.ctx.createGain();
  R.mon.gain.value = $("#recMon").classList.contains("on") ? 1 : 0;
  R.src.connect(R.mon).connect(R.ctx.destination);
  R.tap.port.onmessage = onTap;
  await listInputs();
  const track = R.stream.getAudioTracks()[0], set = track.getSettings();
  $("#recNote").classList.remove("warn");
  $("#recNote").textContent = `${track.label || "Input"} · ${set.channelCount === 1 ? "mono" : "stereo"} · ${(R.ctx.sampleRate / 1000).toFixed(1)} kHz`;
  meter();
}

function stopInput() {
  cancelAnimationFrame(R.raf);
  if (R.stream) R.stream.getTracks().forEach((t) => t.stop());
  if (R.ctx) R.ctx.close();
  R.stream = R.ctx = R.src = R.tap = R.mon = null;
}

async function listInputs() {
  const sel = $("#recIn"), was = sel.value || (R.stream && R.stream.getAudioTracks()[0].getSettings().deviceId);
  const ins = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === "audioinput");
  sel.innerHTML = ins.map((d, i) => `<option value="${escapeHtml(d.deviceId)}">${escapeHtml(d.label || `Input ${i + 1}`)}</option>`).join("");
  if (ins.some((d) => d.deviceId === was)) sel.value = was;
}
$("#recIn").onchange = () => { if (!R.on) startInput(); };
$("#recMon").onclick = (e) => {
  e.currentTarget.classList.toggle("on");
  if (R.mon) R.mon.gain.setTargetAtTime(e.currentTarget.classList.contains("on") ? 1 : 0, R.ctx.currentTime, 0.02);
};

function onTap(e) {
  const m = e.data;
  if (m.peak) {
    for (let c = 0; c < 2; c++) { R.peak[c] = Math.max(R.peak[c], m.peak[c]); if (m.peak[c] >= 0.999) R.clip = true; }
    return;
  }
  if (m.audio) { R.chunks.push(m.audio); R.frames += m.audio[0].length; }
  if (R.frames > REC_MAX_MIN * 60 * R.ctx.sampleRate && R.on) { toast(`Stopped at ${REC_MAX_MIN} minutes`); stopRec(); }
  if (m.done && R.done) { R.done(); R.done = null; }
}

// level meter: peak per channel, with a hold and a clip light
const dbOf = (x) => 20 * Math.log10(Math.max(x, 1e-6));
function meter() {
  cancelAnimationFrame(R.raf);
  const c = $("#recMeter");
  const frame = () => {
    const r = devicePixelRatio || 1, W = c.clientWidth, H = 30;
    if (c.width !== Math.round(W * r)) { c.width = Math.round(W * r); c.height = Math.round(H * r); }
    const g = c.getContext("2d");
    g.setTransform(r, 0, 0, r, 0, 0);
    g.clearRect(0, 0, W, H);
    const x = (db) => Math.max(0, Math.min(1, (db + 60) / 60)) * W;
    for (let ch = 0; ch < 2; ch++) {
      const p = R.peak[ch]; R.peak[ch] = 0;
      R.hold[ch] = Math.max(p, R.hold[ch] * 0.97);
      const y = ch * 15, db = dbOf(R.hold[ch]);
      g.fillStyle = "#26282c"; g.fillRect(0, y, W, 12);
      const grad = g.createLinearGradient(0, 0, W, 0);
      grad.addColorStop(0, "#35d0ba"); grad.addColorStop(x(-12) / W, "#35d0ba"); grad.addColorStop(x(-6) / W, "#f2c14e"); grad.addColorStop(1, "#e5484d");
      g.fillStyle = grad; g.fillRect(0, y, x(db), 12);
    }
    g.fillStyle = "#111";
    for (const db of [-48, -36, -24, -12, -6]) g.fillRect(x(db), 0, 1, H);
    const top = Math.max(R.hold[0], R.hold[1]);
    $("#recDb").textContent = top > 1e-5 ? `${dbOf(top).toFixed(1)} dB` : "–∞";
    $("#recClip").classList.toggle("on", R.clip);
    if (R.on) $("#recTime").textContent = fmtTime(R.frames / R.ctx.sampleRate);
    R.raf = requestAnimationFrame(frame);
  };
  R.raf = requestAnimationFrame(frame);
}
$("#recClip").onclick = () => { R.clip = false; };

function startRec() {
  if (!R.tap || R.on) return;
  R.chunks = []; R.frames = 0; R.take = null; R.clip = false;
  R.on = true;
  R.tap.port.postMessage({ rec: true });
  renderRec();
}

async function stopRec() {
  if (!R.on) return;
  R.on = false;
  await new Promise((res) => { R.done = res; R.tap.port.postMessage({ rec: false }); setTimeout(res, 500); });
  const n = R.frames, nch = R.chunks.length ? R.chunks[0].length : 0;
  if (!n) { renderRec(); return; }
  const chans = [...Array(nch)].map(() => new Float32Array(n));
  let o = 0;
  for (const ch of R.chunks) { ch.forEach((d, c) => chans[c].set(d, o)); o += ch[0].length; }
  R.chunks = [];
  R.take = { chans, rate: R.ctx.sampleRate, a: 0, b: n };
  trimTake();
  renderRec();
}

// where the needle drops and lifts: the first and last stretch clearly above the surface noise
function trimTake() {
  const t = R.take;
  if (!$("#recTrim").checked) { t.a = 0; t.b = t.chans[0].length; return; }
  const win = Math.round(t.rate * 0.05), n = t.chans[0].length, rms = [];
  for (let i = 0; i + win <= n; i += win) {
    let s = 0;
    for (const d of t.chans) for (let j = i; j < i + win; j++) s += d[j] * d[j];
    rms.push(Math.sqrt(s / (win * t.chans.length)));
  }
  if (!rms.length) return;
  const sorted = [...rms].sort((x, y) => x - y);
  const floor = sorted[Math.floor(sorted.length * 0.1)], loud = sorted[Math.floor(sorted.length * 0.95)];
  const thr = Math.max(floor * 4, loud * 0.03, 10 ** (-60 / 20));
  // a bit of sound that lasts (0.3 s), so a click or a crackle doesn't count
  const run = 6;
  let first = rms.findIndex((_, i) => rms.slice(i, i + run).every((x) => x > thr));
  let last = -1;
  for (let i = rms.length - 1; i >= 0; i--) if (rms.slice(Math.max(0, i - run + 1), i + 1).every((x) => x > thr)) { last = i; break; }
  if (first < 0 || last < first) { t.a = 0; t.b = n; return; }
  t.a = Math.max(0, first * win - Math.round(t.rate * 0.25));
  t.b = Math.min(n, (last + 1) * win + Math.round(t.rate * 1.0));
}
$("#recTrim").onchange = () => { if (R.take) { trimTake(); renderRec(); } };

let recPlayer = null;
function listen() {
  if (recPlayer) { try { recPlayer.stop(); } catch {} recPlayer = null; renderRec(); return; }
  const t = R.take, ctx = ac(), len = t.b - t.a;
  const buf = new AudioBuffer({ numberOfChannels: t.chans.length, length: len, sampleRate: t.rate });
  t.chans.forEach((d, c) => buf.copyToChannel(d.subarray(t.a, t.b), c));
  recPlayer = ctx.createBufferSource();
  recPlayer.buffer = buf;
  recPlayer.connect(ctx.destination);
  recPlayer.onended = () => { recPlayer = null; renderRec(); };
  recPlayer.start();
  renderRec();
}

function renderRec() {
  const t = R.take;
  $("#recGo").textContent = R.on ? "■ Stop" : t ? "● Record again" : "● Record";
  $("#recGo").classList.toggle("on", R.on);
  $("#recIn").disabled = R.on;
  $("#recTake").hidden = !t;
  $("#recSave").disabled = !t || R.on;
  if (!R.on && !t) $("#recTime").textContent = "0:00.0";
  if (!t) return;
  const secs = (t.b - t.a) / t.rate;
  $("#recTime").textContent = fmtTime(t.chans[0].length / t.rate);
  $("#recKept").textContent = t.a || t.b < t.chans[0].length
    ? `${fmtTime(secs)} kept: ${(t.a / t.rate).toFixed(1)} s trimmed from the start, ${((t.chans[0].length - t.b) / t.rate).toFixed(1)} s from the end`
    : `${fmtTime(secs)}`;
  $("#recListen").textContent = recPlayer ? "■ stop" : "▶ listen";
  drawTake();
}

function drawTake() {
  const t = R.take, c = $("#recWave");
  const r = devicePixelRatio || 1, W = c.clientWidth, H = 56;
  c.width = Math.round(W * r); c.height = Math.round(H * r);
  const g = c.getContext("2d");
  g.setTransform(r, 0, 0, r, 0, 0);
  const n = t.chans[0].length, step = Math.max(1, Math.floor(n / W));
  for (let x = 0; x < W; x++) {
    const i0 = Math.floor((x / W) * n);
    let m = 0;
    for (const d of t.chans) for (let i = i0; i < Math.min(n, i0 + step); i += 4) { const a = Math.abs(d[i]); if (a > m) m = a; }
    const inside = i0 >= t.a && i0 < t.b;
    g.fillStyle = inside ? "#35d0ba" : "#3a3c42";
    const h = Math.max(1, m * (H - 4));
    g.fillRect(x, (H - h) / 2, 1, h);
  }
}

$("#recGo").onclick = () => (R.on ? stopRec() : startRec());
$("#recListen").onclick = listen;
$("#recDiscard").onclick = () => { if (recPlayer) listen(); R.take = null; renderRec(); };

// 24-bit WAV of the part kept
function takeWav(t) {
  const ch = t.chans.length, n = t.b - t.a, bytes = n * ch * 3;
  const v = new DataView(new ArrayBuffer(44 + bytes));
  const str = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + bytes, true); str(8, "WAVE"); str(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, ch, true); v.setUint32(24, t.rate, true);
  v.setUint32(28, t.rate * ch * 3, true); v.setUint16(32, ch * 3, true); v.setUint16(34, 24, true);
  str(36, "data"); v.setUint32(40, bytes, true);
  let o = 44;
  for (let i = t.a; i < t.b; i++) for (let c = 0; c < ch; c++) {
    const x = Math.round(Math.max(-1, Math.min(0.999999, t.chans[c][i])) * 8388607);
    v.setUint8(o, x & 255); v.setUint8(o + 1, (x >> 8) & 255); v.setUint8(o + 2, (x >> 16) & 255);
    o += 3;
  }
  return new Blob([v.buffer], { type: "audio/wav" });
}

$("#recSave").onclick = async () => {
  const t = R.take;
  if (!t) return;
  const name = ($("#recName").value.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() || `Turntable ${recStamp()}`).slice(0, 120);
  const btn = $("#recSave");
  btn.disabled = true; btn.textContent = "Adding…";
  try {
    const fd = new FormData();
    fd.append("file", new File([takeWav(t)], `${name}.wav`, { type: "audio/wav" }));
    const r = await (await api("/api/songs/upload", { method: "POST", body: fd })).json();
    if (recPlayer) listen();
    R.take = null;
    $("#recDlg").close();
    await loadSongs();
    toast(`Added ${name}; analysing it now, it opens when it's ready`);
    analyse(r.name);
  } catch (e) { toast(`Couldn't add it: ${e.message}`, true); }
  btn.textContent = "Add to library and analyse";
  renderRec();
};

// closing: not halfway through a take
$("#recDlg").addEventListener("cancel", (e) => { if (R.on) { e.preventDefault(); toast("Stop the recording first"); } });
$("#recDlg").addEventListener("close", () => {
  if (recPlayer) listen();
  stopInput();
});
$("#recDlg .x").onclick = () => { if (R.on) toast("Stop the recording first"); else $("#recDlg").close(); };
navigator.mediaDevices && navigator.mediaDevices.addEventListener("devicechange", () => { if ($("#recDlg").open) listInputs(); });
