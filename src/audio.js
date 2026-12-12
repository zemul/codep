const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { execFile, execFileSync, execSync, spawn } = require("child_process");
const { MsEdgeTTS, OUTPUT_FORMAT } = require("msedge-tts");
const { AUDIO_CACHE_DIR, SOUNDS_DIR } = require("./config");

// 英文用儿童声线（萝莉音），中文用女声；所有词条统一音色。
// 音量用系统音量控制，这里不再额外放大，避免叠加上去破音。
const TTS_VOICE_EN = "en-US-AnaNeural";
const TTS_VOICE_ZH = "zh-CN-XiaoyiNeural";

const SOUND_FILES = {
  key: path.join(SOUNDS_DIR, "key.wav"),
  correct: path.join(SOUNDS_DIR, "correct.wav"),
  wrong: path.join(SOUNDS_DIR, "wrong.wav"),
};

function getAudioPath(word) {
  // 词条可能含 / 等路径字符（如自定义词库里的 "contort / distort"），直接拼会指向不存在的子目录。
  // edge- 前缀：旧缓存是词典录音/有道 TTS，换前缀后全部改用统一的 Edge 声线。
  return path.join(AUDIO_CACHE_DIR, `edge-${word.replace(/[^a-zA-Z0-9 _-]/g, "_")}.mp3`);
}

function getMeaningAudioPath(text) {
  return path.join(AUDIO_CACHE_DIR, `edge-zh-${crypto.createHash("md5").update(text).digest("hex")}.mp3`);
}

function escapeXml(text) {
  return text.replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&apos;" }[ch]));
}

const ttsCache = new Map();
function getTts(voice) {
  if (!ttsCache.has(voice)) {
    const tts = new MsEdgeTTS({ connectionTimeoutMs: 8000, synthesisTimeoutMs: 15000 });
    const ready = tts.setMetadata(voice, OUTPUT_FORMAT.AUDIO_24KHZ_48KBITRATE_MONO_MP3)
      .then(() => tts)
      .catch((err) => { ttsCache.delete(voice); throw err; });
    ttsCache.set(voice, ready);
  }
  return ttsCache.get(voice);
}

function synthesize(text, audioPath, voice, callback) {
  if (fs.existsSync(audioPath)) { callback?.(audioPath); return; }
  // 临时文件名带时间戳：同一个词并发请求时不会互相写坏。
  const tmpPath = `${audioPath}.${Date.now()}.part`;
  let done = false;
  const finish = (ok) => {
    if (done) return;
    done = true;
    if (ok) { try { fs.renameSync(tmpPath, audioPath); } catch {} }
    else { try { fs.unlinkSync(tmpPath); } catch {} }
    callback?.(ok ? audioPath : null);
  };
  getTts(voice).then((tts) => {
    const { audioStream } = tts.toStream(escapeXml(text));
    const file = fs.createWriteStream(tmpPath);
    audioStream.pipe(file);
    file.on("finish", () => finish(true));
    file.on("error", () => finish(false));
    audioStream.on("error", () => { ttsCache.delete(voice); finish(false); });
  }).catch(() => { ttsCache.delete(voice); finish(false); });
}

function downloadAudio(word, callback) {
  synthesize(word, getAudioPath(word), TTS_VOICE_EN, callback);
}

function downloadMeaning(text, callback) {
  synthesize(text, getMeaningAudioPath(text), TTS_VOICE_ZH, callback);
}

function firstChinese(meaning) {
  if (!meaning) return "";
  const line = String(meaning).split(/\r?\n/).find((l) => /[一-鿿]/.test(l));
  if (!line) return "";
  const part = line.split(/[，,；;、/／]/).map((s) => s.trim()).find((s) => /[一-鿿]/.test(s));
  if (!part) return "";
  return part
    .replace(/^[a-zA-Z.\s]+/, "")          // 去掉 "n. " 这类词性前缀
    .replace(/[（(][^）)]*[）)]\s*$/, "")   // 去掉结尾的 "(vt.)" 标注
    .trim();
}

const MP3_BITRATES = {
  3: [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320], // MPEG1 Layer III
  2: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],     // MPEG2 Layer III
  0: [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],     // MPEG2.5 Layer III
};

function mp3Duration(filePath) {
  try {
    const fd = fs.openSync(filePath, "r");
    const buf = Buffer.alloc(16384);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    fs.closeSync(fd);
    for (let i = 0; i < n - 4; i++) {
      if (buf[i] !== 0xFF || (buf[i + 1] & 0xE0) !== 0xE0) continue;
      const version = (buf[i + 1] >> 3) & 3;
      const layer = (buf[i + 1] >> 1) & 3;
      const bitrateIdx = (buf[i + 2] >> 4) & 15;
      const sampleIdx = (buf[i + 2] >> 2) & 3;
      if (version === 1 || layer !== 1 || bitrateIdx === 0 || bitrateIdx === 15 || sampleIdx === 3) continue;
      const bitrate = MP3_BITRATES[version][bitrateIdx] * 1000;
      return Math.min(10, Math.max(0.3, (fs.statSync(filePath).size * 8) / bitrate));
    }
  } catch {}
  return 1.2;
}

let winPlayer = null;

function ensureWinPlayer() {
  if (winPlayer) return winPlayer;
  // 常驻一个 PowerShell 当播放器：每次新起进程要 1 秒左右，词出来声音就晚了。
  // 不要用 -WindowStyle Hidden：PowerShell 和游戏共用控制台，会把终端窗口一起隐藏/缩到任务栏。
  const script = `
Add-Type -AssemblyName PresentationCore
$players = New-Object System.Collections.ArrayList
while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if ($line -eq "") { continue }
  $now = Get-Date
  foreach ($e in @($players)) { if ($now -gt $e.End) { $e.P.Close(); $players.Remove($e) | Out-Null } }
  $p = New-Object System.Windows.Media.MediaPlayer
  $p.Open([Uri]$line)
  $p.Play()
  $players.Add(@{ P = $p; End = $now.AddSeconds(8) }) | Out-Null
}
foreach ($e in $players) { $e.P.Close() }`;
  winPlayer = spawn("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    windowsHide: true,
    stdio: ["pipe", "ignore", "ignore"],
  });
  winPlayer.on("error", () => { winPlayer = null; });
  winPlayer.on("exit", () => { winPlayer = null; });
  winPlayer.stdin.on("error", () => {});
  return winPlayer;
}

function playAudioWindows(filePath) {
  const child = ensureWinPlayer();
  try { child.stdin.write(filePath + "\n"); } catch {}
}

function warmUp() {
  if (process.platform === "win32") ensureWinPlayer();
}

process.on("exit", () => { try { winPlayer?.kill(); } catch {} });

function playAudioNow(filePath) {
  if (process.platform === "darwin") execFile("afplay", [filePath], () => {});
  else if (process.platform === "win32") playAudioWindows(filePath);
  else {
    execFile("mpv", ["--no-terminal", filePath], (error) => {
      if (error) execFile("paplay", [filePath], (secondError) => {
        if (secondError) execFile("aplay", [filePath], () => {});
      });
    });
  }
}

function fallbackSpeak(word) {
  if (process.platform === "darwin") execFile("say", ["-v", "Samantha", "-r", "150", word], () => {});
  else if (process.platform === "win32") {
    // Edge TTS 合成失败时，用系统自带的 SAPI 离线朗读。
    const safe = word.replace(/'/g, "''");
    execFile("powershell", ["-NoProfile", "-NonInteractive", "-Command",
      `Add-Type -AssemblyName System.Speech; (New-Object System.Speech.Synthesis.SpeechSynthesizer).Speak('${safe}')`], { windowsHide: true }, () => {});
  }
  else execFile("espeak", [word], () => {});
}

// 所有读音排成一队，上一句播完才播下一句；短时间内的重复请求只保留一次。
const AUDIO_GAP_MS = 50;           // 两句之间留一点空隙
const AUDIO_DEBOUNCE_MS = 900;     // 同一个音频在这段时间内重复请求就跳过
const EDGE_TAIL_SILENCE = 0.82;    // Edge TTS 每段结尾固定约 0.87s 静音，排下一句时扣掉
let audioQueue = [];
let playTimer = null;
let playingUntil = 0;
let speakSeq = 0;
const lastQueuedAt = new Map();

function clearPendingAudio() {
  audioQueue = [];
}

function enqueueAudio(filePath, debounceMs = AUDIO_DEBOUNCE_MS) {
  const now = Date.now();
  const last = lastQueuedAt.get(filePath);
  if (last !== undefined && now - last < debounceMs) return;
  if (audioQueue.some((item) => item.path === filePath)) return;
  lastQueuedAt.set(filePath, now);
  audioQueue.push({ path: filePath, duration: Math.max(0.3, mp3Duration(filePath) - EDGE_TAIL_SILENCE) });
  pumpAudio();
}

function pumpAudio() {
  if (playTimer || audioQueue.length === 0) return;
  const wait = Math.max(0, playingUntil - Date.now());
  playTimer = setTimeout(() => {
    playTimer = null;
    const item = audioQueue.shift();
    if (!item) return;
    playAudioNow(item.path);
    playingUntil = Date.now() + item.duration * 1000 + AUDIO_GAP_MS;
    pumpAudio();
  }, wait);
}

function speak(word, enabled = true) {
  clearPendingAudio();
  const seq = ++speakSeq;
  if (!enabled) return;
  const audioPath = getAudioPath(word);
  if (fs.existsSync(audioPath)) enqueueAudio(audioPath);
  else downloadAudio(word, (file) => {
    if (file && seq === speakSeq) enqueueAudio(file);
    else if (!file && seq === speakSeq) fallbackSpeak(word);
  });
}

// 单词出现时：先读英文，再读第一个中文释义。队列保证两句不会重叠。
function speakWord(word, meaning, enabled = true) {
  speak(word, enabled);
  if (!enabled) return;
  const seq = speakSeq;
  const zh = firstChinese(meaning);
  if (!zh) return;
  const zhPath = getMeaningAudioPath(zh);
  if (fs.existsSync(zhPath)) enqueueAudio(zhPath);
  else downloadMeaning(zh, (f) => { if (f && seq === speakSeq) enqueueAudio(f); });
}

function prefetch(word) {
  if (word) downloadAudio(word, () => {});
}

function prefetchWord(word, meaning) {
  prefetch(word);
  const zh = firstChinese(meaning);
  if (zh) downloadMeaning(zh, () => {});
}

function playSound(type, enabled = true) {
  if (!enabled) return;
  // shortcut: Windows 每次按键起 PowerShell 太重，按键音先跳过；要按键音就改常驻播放器。
  if (process.platform === "win32") return;
  const file = SOUND_FILES[type];
  if (!file || !fs.existsSync(file)) return;
  try {
    const child = process.platform === "darwin"
      ? spawn("afplay", ["-v", "0.3", file], { stdio: "ignore", detached: true })
      : spawn("aplay", ["-q", file], { stdio: "ignore", detached: true });
    child.on("error", () => {});
    child.unref();
  } catch {}
}

function ensureSoundFiles() {
  let enabled = true;
  if (!fs.existsSync(SOUND_FILES.key)) {
    try { execSync(`ffmpeg -y -f lavfi -i "sine=frequency=880:duration=0.01" -ac 1 "${SOUND_FILES.key}" 2>/dev/null`, { stdio: "ignore" }); }
    catch { enabled = false; }
  }
  if (!fs.existsSync(SOUND_FILES.correct)) {
    try { execSync(`ffmpeg -y -f lavfi -i "sine=frequency=1400:duration=0.08" -ac 1 "${SOUND_FILES.correct}" 2>/dev/null`, { stdio: "ignore" }); } catch {}
  }
  if (!fs.existsSync(SOUND_FILES.wrong)) {
    try { execSync(`ffmpeg -y -f lavfi -i "sine=frequency=300:duration=0.08" -ac 1 "${SOUND_FILES.wrong}" 2>/dev/null`, { stdio: "ignore" }); } catch {}
  }
  return enabled;
}

function hasAudioPlayer() {
  if (process.platform === "darwin") return true;
  if (process.platform === "win32") return true; // PowerShell 自带 MediaPlayer/SAPI
  return ["mpv", "paplay", "aplay"].some((player) => {
    try { execFileSync("which", [player], { stdio: "ignore" }); return true; } catch { return false; }
  });
}

module.exports = {
  getAudioPath,
  getMeaningAudioPath,
  firstChinese,
  mp3Duration,
  downloadAudio,
  speak,
  speakWord,
  prefetch,
  prefetchWord,
  playSound,
  ensureSoundFiles,
  hasAudioPlayer,
  warmUp,
};
