const $ = (id) => document.getElementById(id);
const Audio = window.AudioContext || window.webkitAudioContext;
const micAvailable = window.isSecureContext && !!navigator.mediaDevices?.getUserMedia && !!window.AudioWorkletNode;
const silent = new Uint8Array([0]);
const questions = {
  sample: "你好，请问三加五等于几？",
  story: "你好，请给我讲一个小白兔在森林里冒险的故事。",
  interrupt: "等一下，不讲故事了。请告诉我，三加五等于几？",
  lookup: "帮我查一下明天杭州的天气。",
};
let active = null;
let checkVersion = 0;

function status(text, state) {
  $("status").textContent = text;
  $("status").dataset.state = state;
}

function phase(title, hint) {
  if ($("phase").textContent !== title) $("phase").textContent = title;
  $("hint").textContent = hint;
}

function notice(message = "") {
  $("notice").hidden = !message;
  $("notice").textContent = message;
}

if (!window.isSecureContext && location.protocol === "http:") {
  const url = new URL(location.pathname, location.href);
  url.protocol = "https:";
  $("secure").href = url.href;
  $("secure").hidden = false;
  $("transport").hidden = false;
}

async function check(releasing = false) {
  const version = ++checkVersion;
  status(releasing ? "正在结束" : "连接中", "checking");
  $("check").disabled = true;
  try {
    // Closing the WebSocket starts an asynchronous model teardown. A response
    // during that window still belongs to this caller, not another device.
    let result;
    for (let attempt = 0; ; attempt++) {
      if (attempt) await new Promise(resolve => setTimeout(resolve, 300));
      if (version !== checkVersion || active) return;
      const response = await fetch("./api/status", { cache: "no-store", signal: AbortSignal.timeout(5000) });
      if (!response.ok) {
        throw new Error(response.status === 401 ? "授权已失效，请从 Bridge 重新打开。" : "请返回 Demo 列表，点击「启动并打开」。");
      }
      result = await response.json();
      if (version !== checkVersion || active) return;
      if (result.ready) break;
      if (!releasing || attempt === 10) throw new Error("另一路通话正在进行，请稍后重试。");
    }
    if (!Audio) throw new Error("浏览器无法播放语音，请使用系统浏览器打开。");
    $("check").hidden = true;
    $("start").hidden = false;
    $("start").disabled = !micAvailable;
    $("recording").hidden = false;
    for (const id of ["sample", "story", "lookup"]) {
      $(id).hidden = !result.samples.includes(id) || (id === "story" && !result.samples.includes("interrupt"));
    }
    $("examples").hidden = !$("examples").querySelector("button:not([hidden])");
    status("本地模型在线", "online");
    if (micAvailable) phase("随时可以开口", "说话时不必按住，听到回复也能直接插话");
    else phase("先试听一段对话", window.isSecureContext
      ? "当前浏览器无法开麦，请使用支持音频采集的系统浏览器"
      : "实时通话需要可信的 HTTPS 连接，试听无需麦克风");
  } catch (error) {
    if (version !== checkVersion || active) return;
    status("暂不可用", "error");
    phase("暂时无法通话", error.message);
    $("start").hidden = $("examples").hidden = $("recording").hidden = true;
    $("check").hidden = false;
  } finally {
    $("check").disabled = false;
  }
}

function message(kind, title, value) {
  const item = document.createElement("div");
  item.className = "message";
  item.dataset.kind = kind;
  const label = document.createElement("small");
  label.textContent = title;
  const body = document.createElement("p");
  body.textContent = value;
  item.append(label, body);
  $("empty").hidden = true;
  $("history").append(item);
  $("clear").disabled = false;
  $("history").scrollTop = $("history").scrollHeight;
  return body;
}

function send(call, data) {
  if (call !== active || call.ws?.readyState !== WebSocket.OPEN) return;
  if (call.ws.bufferedAmount > 256 * 1024) {
    end(call, "网络延迟过高，已结束通话。请检查连接后再试。");
    return;
  }
  call.ws.send(data instanceof ArrayBuffer || ArrayBuffer.isView(data) ? data : JSON.stringify(data));
}

function cancelAudio(call) {
  for (const source of call.playing) {
    source.onended = null;
    source.stop();
    source.disconnect();
  }
  call.playing.clear();
  call.next = 0;
  call.output = 0;
  call.line = null;
}

function end(call, reason) {
  if (call !== active) return;
  active = null;
  clearTimeout(call.timeout);
  clearInterval(call.timer);
  clearInterval(call.sampleTimer);
  call.controller.abort();
  call.stream?.getTracks().forEach(track => track.stop());
  call.input?.disconnect();
  if (call.capture) {
    call.capture.port.onmessage = null;
    call.capture.port.close();
    call.capture.disconnect();
  }
  if (call.ws) {
    if (call.ws.readyState === WebSocket.OPEN) {
      call.ws.send(JSON.stringify({ type: "stop" }));
      // Let the server close after releasing the single-caller session.
      setTimeout(() => { if (call.ws.readyState === WebSocket.OPEN) call.ws.close(); }, 1500);
    } else if (call.ws.readyState === WebSocket.CONNECTING) call.ws.close();
  }
  cancelAudio(call);
  void call.audio.close().catch(() => {});
  $("active").hidden = $("timer").hidden = true;
  $("idle").hidden = false;
  $("start").disabled = $("examples").hidden = $("recording").hidden = true;
  if (call.sample === "file") {
    $("file").value = "";
    $("ask-file").disabled = true;
    $("recording").open = Boolean(reason);
  }
  notice(reason);
  phase("通话已结束", "正在确认模型状态");
  if (!document.hidden) void check(true);
}

function updateCall(call) {
  if (active !== call) return;
  const talking = call.playing.size > 0;
  $("interrupt").disabled = call.interrupting || !talking && !call.responding;
  let title = "正在听";
  if (call.asking && call.followup) title = "正在插话";
  else if (talking) title = "正在回答";
  else if (call.muted) title = "麦克风已静音";
  else if (call.asking) title = call.sample === "file" ? "正在播放录音" : "正在播放示例";
  else if (call.sample) title = "等待模型回复";
  else if (call.responding) title = "正在准备回答";
  const hint = call.sample === "file" ? "正在使用所选录音，麦克风已关闭" : call.sample ? "示例不会打开麦克风" :
    call.muted ? "点击取消静音，继续说话" :
    talking ? "直接说「等一下」，或轻点打断" : "可以随时停顿，也可以中途改口";
  phase(title, hint);
}

function finishSample(call) {
  if (call.sample === "lookup" && !call.preview) return;
  if (call.sample && !call.asking && call.done && !call.playing.size) end(call);
}

function play(call, packet) {
  if (packet.epoch < call.epoch || call.interrupting) return;
  if (packet.epoch > call.epoch) {
    cancelAudio(call);
    call.epoch = packet.epoch;
  }
  if (call.sample === "story" && !call.storyId) {
    call.storyId = packet.speech_id;
    call.interjectAt = call.audio.currentTime + 1.5;
  }
  if (packet.type === "done") {
    if (call.storyId === packet.speech_id) return;
    call.done = true;
    call.responding = false;
    finishSample(call);
    return;
  }
  const raw = atob(packet.pcm_f32_base64);
  const pcm = new Float32Array(Uint8Array.from(raw, c => c.charCodeAt(0)).buffer);
  const buffer = call.audio.createBuffer(1, pcm.length, packet.sample_rate);
  buffer.copyToChannel(pcm, 0);
  const source = call.audio.createBufferSource();
  source.buffer = buffer;
  source.connect(call.audio.destination);
  const start = Math.max(call.audio.currentTime + 0.01, call.next);
  call.next = start + buffer.duration;
  call.playing.add(source);
  call.output = Math.min(1, Math.sqrt(pcm.reduce((a, x) => a + x * x, 0) / pcm.length) * 9);
  source.onended = () => {
    source.disconnect();
    if (!call.playing.delete(source) || active !== call || call.epoch !== packet.epoch) return;
    // The server's 400 ms playback window advances only after this audio was rendered.
    send(call, { type: "playback", epoch: packet.epoch, speech_id: packet.speech_id, played_samples: packet.audio_samples_end });
    if (!call.playing.size) {
      call.output = 0;
      updateCall(call);
      finishSample(call);
    }
  };
  source.start(start);
  updateCall(call);
}

async function loadQuestion(call, name) {
  // A local file is decoded on this device. Only the selected audio samples
  // enter the call, never its filename, metadata or original file bytes.
  const inputFile = name === "file" ? $("file").files[0] :
    await fetch("./" + name + ".wav", { signal: call.controller.signal });
  if (!inputFile || inputFile.ok === false) throw new Error("录音暂不可用。");
  const decoded = await call.audio.decodeAudioData(await inputFile.arrayBuffer());
  if (active !== call) return;
  const offline = new OfflineAudioContext(1, Math.ceil(decoded.duration * 16000), 16000);
  const input = offline.createBufferSource();
  input.buffer = decoded;
  input.connect(offline.destination);
  input.start();
  call.clips[name] = await offline.startRendering();
}

// Each question plays on the phone while its PCM is fed at real-time pace.
// For the story, the follow-up is actual input speech, never a scripted stop.
function runSample(call) {
  let offset, samples;
  function ask(name) {
    const source = call.audio.createBufferSource();
    source.buffer = call.clips[name];
    source.connect(call.audio.destination);
    call.asking = true;
    if (name === "file") message("example", "录音提问", "已选录音 · " + source.buffer.duration.toFixed(1) + " 秒");
    else message("example", name === "interrupt" ? "示例插话" : "示例提问", questions[name]);
    offset = 0;
    samples = source.buffer.getChannelData(0);
    source.start();
  }
  ask(call.sample);
  call.sampleTimer = setInterval(() => {
    if (call !== active) return;
    if (offset < samples.length) {
      const frame = new Float32Array(6400);
      frame.set(samples.subarray(offset, offset + 6400));
      send(call, frame);
      offset += 6400;
      call.asking = offset < samples.length;
      updateCall(call);
      finishSample(call);
    } else {
      send(call, silent);
      if (call.storyId && !call.followup && call.audio.currentTime >= call.interjectAt) {
        call.followup = true;
        ask("interrupt");
        updateCall(call);
      }
    }
  }, 400);
  const inputSeconds = Object.values(call.clips).reduce((total, clip) => total + clip.duration, 0);
  call.timeout = setTimeout(() => end(call, "等待回复超时，请重新尝试。"), (inputSeconds + 35) * 1000);
}

function captureMic(call) {
  call.input = call.audio.createMediaStreamSource(call.stream);
  call.capture = new AudioWorkletNode(call.audio, "duplex-capture", { processorOptions: { chunkSamples: 6400 } });
  call.capture.port.onmessage = ({ data }) => {
    if (active !== call) return;
    call.inputLevel = call.muted ? 0 : Math.min(1, data.rms * 9);
    if (data.samples) {
      send(call, call.muted || call.skipFrame ? silent : data.samples);
      call.skipFrame = false;
    }
  };
  call.capture.onprocessorerror = () => end(call, "麦克风处理异常，请重新开始。");
  call.input.connect(call.capture);
  // The capture worklet outputs silence so the microphone isn't played back.
  call.capture.connect(call.audio.destination);
}

function onEvent(call, event) {
  if (active !== call) return;
  switch (event.type) {
    case "ready": {
      clearTimeout(call.timeout);
      const start = Date.now();
      $("timer").hidden = false;
      $("timer").textContent = "00:00";
      call.timer = setInterval(() => {
        const t = Math.floor((Date.now() - start) / 1000);
        $("timer").textContent = [Math.floor(t / 60), t % 60].map(n => String(n).padStart(2, "0")).join(":");
      }, 1000);
      status(call.sample === "file" ? "录音提问" : call.sample ? "示例通话" : "通话中", "online");
      if (call.sample) runSample(call);
      else captureMic(call);
      $("mute").disabled = false;
      updateCall(call);
      break;
    }
    case "chunk":
      $("timing").textContent = "本帧 " + Math.round(event.latency_ms) + " ms";
      call.responding = ["response", "backchannel"].includes(event.state) && !call.interrupting;
      if (!call.responding) call.line = null;
      updateCall(call);
      break;
    case "text":
      if (call.interrupting) break;
      if (!call.line) call.line = message("assistant", "LLaDA", "");
      call.line.textContent += event.text;
      if (event.turn_eos) call.line = null;
      $("history").scrollTop = $("history").scrollHeight;
      break;
    case "task":
      message("preview", "任务预览 · 未执行", event.task.goal);
      call.preview = true;
      finishSample(call);
      break;
    case "audio_packet":
      play(call, event.packet);
      break;
    case "cancel_audio":
      if (event.epoch <= call.epoch) break;
      call.epoch = event.epoch;
      cancelAudio(call);
      if (event.reason === "manual") {
        call.interrupting = false;
        if (call.sample) { end(call); return; }
      }
      call.responding = false;
      updateCall(call);
      break;
    case "error":
      end(call, event.message || "通话中断，请重新开始。");
      break;
  }
}

async function start(sample) {
  if (active || !Audio) return;
  ++checkVersion;
  notice();
  let audio;
  try { audio = new Audio({ latencyHint: "interactive" }); }
  catch { notice("音频初始化失败，请使用系统浏览器打开。"); return; }
  const call = active = {
    audio, sample, controller: new AbortController(), playing: new Set(),
    muted: false, next: 0, epoch: 0, inputLevel: 0, output: 0,
  };
  $("idle").hidden = true;
  $("active").hidden = false;
  $("timing").textContent = "";
  $("mute").hidden = Boolean(sample);
  $("mute").disabled = $("interrupt").disabled = true;
  $("mute").setAttribute("aria-pressed", "false");
  $("mute").querySelector("use").setAttribute("href", "#mic");
  $("mute").querySelector("span").textContent = "静音";
  $("stop").querySelector("span").textContent = sample ? "结束" : "挂断";
  if (sample === "file") phase("正在读取录音", "在此设备上解码音频");
  else phase(sample ? "正在加载示例" : "正在连接", sample ? "使用本机中文示例录音" : "请允许浏览器访问麦克风");
  call.timeout = setTimeout(() => end(call, "等待通话连接超时，请重新开始。"), 25000);
  try {
    // Resume in the user's tap before awaiting microphone permission on iOS.
    await audio.resume();
    if (call !== active) return;
    if (sample) {
      call.clips = {};
      await loadQuestion(call, sample);
      if (call === active && sample === "story") await loadQuestion(call, "interrupt");
    } else {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: false, audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      });
      if (active !== call) { stream.getTracks().forEach(track => track.stop()); return; }
      call.stream = stream;
      stream.getAudioTracks()[0].onended = () => end(call, "麦克风已断开，请重新开始。");
      await audio.audioWorklet.addModule("./capture.js", { credentials: "same-origin" });
    }
    if (call !== active) return;
    phase("正在连接模型", "通话建立后即可收听");
    const url = new URL("./api/conversation", location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const ws = call.ws = new WebSocket(url);
    ws.onmessage = e => {
      try { onEvent(call, JSON.parse(e.data)); }
      catch { end(call, "音频处理失败，请重新开始。"); }
    };
    ws.onclose = e => end(call, e.code === 1008 ? "授权已失效，请从 Bridge 重新打开。" :
      e.code === 1013 ? "模型正在使用或网络较慢，请稍后重试。" : "通话已断开，请重新开始。");
    ws.onerror = () => end(call, "连接失败，请检查网络，或从 Bridge 重新打开。");
  } catch (error) {
    const denied = error.name === "NotAllowedError";
    end(call, denied ? "未获得麦克风权限。请在网站设置里允许访问，或先试听示例。" :
      sample === "file" ? "无法读取这段录音，请选择浏览器支持的短音频。" :
      sample ? "无法播放示例，请重新尝试。" : "麦克风不可用，请检查权限和音频设备，或先试听示例。");
  }
}

$("file").onchange = () => { $("ask-file").disabled = !$("file").files.length; };
$("ask-file").onclick = () => start("file");
$("start").onclick = () => start(null);
for (const id of ["sample", "story", "lookup"]) $(id).onclick = () => start(id);
$("check").onclick = () => { notice(); void check(); };
$("stop").onclick = () => { if (active) end(active); };
$("interrupt").onclick = () => {
  if (!active) return;
  active.interrupting = true;
  cancelAudio(active);
  $("interrupt").disabled = true;
  send(active, { type: "interrupt" });
};
$("mute").onclick = () => {
  const call = active;
  if (!call?.stream) return;
  call.muted = !call.muted;
  call.skipFrame = true;
  for (const track of call.stream.getAudioTracks()) track.enabled = !call.muted;
  $("mute").setAttribute("aria-pressed", String(call.muted));
  $("mute").querySelector("use").setAttribute("href", call.muted ? "#mic-off" : "#mic");
  $("mute").querySelector("span").textContent = call.muted ? "取消静音" : "静音";
  updateCall(call);
};
$("clear").onclick = () => {
  if (active) active.line = null;
  document.querySelectorAll(".message").forEach(item => item.remove());
  $("empty").hidden = false;
  $("clear").disabled = true;
  $("timing").textContent = "";
};
window.addEventListener("pagehide", () => { if (active) end(active); });
window.addEventListener("pageshow", e => { if (e.persisted) void check(); });
window.addEventListener("offline", () => { if (active) end(active, "网络已断开，已关闭麦克风。"); });
document.addEventListener("visibilitychange", () => {
  if (document.hidden && active) end(active, "页面进入后台，已结束通话。");
  if (!document.hidden && !active) void check(true);
});

const canvas = document.querySelector("canvas");
const ctx = canvas.getContext("2d");
const reduced = matchMedia("(prefers-reduced-motion: reduce)");
let level = 0;
function wave(time) {
  const w = canvas.clientWidth, h = canvas.clientHeight;
  const dpr = Math.min(2, devicePixelRatio || 1);
  if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
    canvas.width = Math.round(w * dpr);
    canvas.height = Math.round(h * dpr);
  }
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const t = reduced.matches ? 1 : time / (active ? 640 : 2400);
  level += ((active ? Math.max(active.inputLevel, active.output) : 0) - level) * .18;
  const span = Math.min(w * .94, 540);
  const ink = ctx.createLinearGradient((w - span) / 2, 0, (w + span) / 2, 0);
  ink.addColorStop(0, "#42cfcc");
  ink.addColorStop(.36, "#437df7");
  ink.addColorStop(.65, "#7355ed");
  ink.addColorStop(1, "#ce70e8");
  ctx.strokeStyle = ink;
  ctx.lineCap = "round";
  for (let j = 0; j < 26; j++) {
    const f = j / 25;
    ctx.globalAlpha = j % 5 === 0 ? .64 : .29;
    ctx.lineWidth = j % 5 === 0 ? 1.5 : 1;
    ctx.beginPath();
    for (let i = 0; i <= 160; i++) {
      const x = i / 160;
      const scale = Math.sin(x * Math.PI) ** 1.7 * h * (.235 + level * .16);
      const y = Math.sin(x * 11 + t + f * 3.8) * .78 + Math.sin(x * 19 - t + f * 2) * .32;
      ctx.lineTo(w / 2 + (x - .5) * span, h * .54 + y * scale);
    }
    ctx.stroke();
  }
  setTimeout(() => requestAnimationFrame(wave), reduced.matches ? 500 : active ? 24 : 80);
}
requestAnimationFrame(wave);
void check();
