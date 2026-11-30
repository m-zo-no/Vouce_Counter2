"use strict";

const $ = (id) => document.getElementById(id);
const clamp = (x, min = 0, max = 1) => Math.max(min, Math.min(max, x));
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const config = {
  questionCount: 5,
  sampleMs: 40,
  quietMs: 3000,
  calibrationQuietMs: 1400,
  feedbackMs: 2000,
  maxAttemptMs: 45000,
  bodyTrimMs: 520,
  baseScore: 50,
  expressionMax: 30,
  brightnessMax: 20
};

const prompts = [
  ["失礼します。配布物を取りに来ました。入ってもいいですか", "入室のお願い"],
  ["おはようございます。今日もいい天気ですね", "朝のあいさつ"],
  ["お先に失礼します。お疲れ様でした", "帰りのあいさつ"],
  ["少し難しいです。もう一度教えていただけないでしょうか", "もう一度教えてほしいとき"],
  ["斎藤先生。出来ました。確認してください", "先生への報告"],
  ["少し頭が痛いです。休んでもいいですか", "体調が悪いとき"]
].map(([text, scene]) => ({ text, scene }));

let game = null;

function show(id) {
  for (const name of ["home", "game", "results"]) {
    $(name).hidden = name !== id;
  }
}

function banner(title, hint = "", countdown = false) {
  $("stage-title").textContent = title;
  $("stage-hint").textContent = hint;
  $("stage").classList.toggle("countdown", countdown);
}

function shuffle(list) {
  const copy = [...list];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

function quantile(values, p) {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const index = (sorted.length - 1) * p;
  const lo = Math.floor(index);
  const hi = Math.ceil(index);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (index - lo);
}

function rating(score) {
  if (score >= 90) return "最高！";
  if (score >= 78) return "とてもいいね！";
  if (score >= 63) return "いいね！";
  return "ふつう";
}

function timeout(promise, ms, message) {
  let timer;
  const deadline = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
  });
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function tone(g, frequency, delay = 0, duration = 0.14) {
  if (g.audio?.state !== "running") return;

  const osc = g.audio.createOscillator();
  const gain = g.audio.createGain();
  const t = g.audio.currentTime + delay;

  osc.frequency.value = frequency;
  gain.gain.setValueAtTime(0.0001, t);
  gain.gain.exponentialRampToValueAtTime(0.065, t + 0.02);
  gain.gain.exponentialRampToValueAtTime(0.0001, t + duration);
  osc.connect(gain);
  gain.connect(g.audio.destination);
  osc.onended = () => {
    osc.disconnect();
    gain.disconnect();
  };
  osc.start(t);
  osc.stop(t + duration + 0.01);
}

function playRoundEnd(g) {
  // 読み上げ開始音と区別しやすい、下がる2音。
  tone(g, 880, 0, 0.12);
  tone(g, 587, 0.12, 0.20);
}

function confetti(count) {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  const colors = ["#ff7097", "#ffca47", "#39b99b", "#9369e9", "#51aaf6"];
  const fragment = document.createDocumentFragment();
  for (let i = 0; i < count; i++) {
    const piece = document.createElement("i");
    piece.className = "piece";
    piece.style.left = `${Math.random() * 100}%`;
    piece.style.backgroundColor = colors[i % colors.length];
    piece.style.setProperty("--time", `${1 + Math.random() * 1.4}s`);
    piece.style.setProperty("--drift", `${Math.random() * 160 - 80}px`);
    piece.style.setProperty("--spin", `${Math.random() * 800 - 400}deg`);
    fragment.append(piece);
    setTimeout(() => piece.remove(), 2500);
  }
  $("confetti").append(fragment);
}

function stopTracks(stream) {
  stream?.getTracks().forEach((track) => track.stop());
}

function stopMic(g) {
  clearInterval(g.timer);
  clearTimeout(g.feedbackTimer);
  if (g.track && g.onTrackEnded) {
    g.track.removeEventListener("ended", g.onTrackEnded);
  }
  g.source?.disconnect();
  g.analyser?.disconnect();
  g.silent?.disconnect();
  stopTracks(g.stream);
  g.stream = g.track = g.source = g.analyser = g.silent = null;
  g.wave = g.corr = null;
}

function dispose() {
  const g = game;
  game = null;
  if (!g) return;

  stopMic(g);
  if (g.audio && g.audio.state !== "closed") {
    g.audio.close().catch(() => {});
  }
}

function setBusy(busy) {
  $("start").disabled = $("retry").disabled = busy;
  $("start").textContent = busy ? "マイクを準備中…" : "スタート";
  $("retry").textContent = busy ? "マイクを準備中…" : "もう一度チャレンジ";
}

function goHome() {
  dispose();
  show("home");
  setBusy(false);
}

function fail(g, error) {
  if (game !== g) return;
  goHome();

  const messages = {
    NotAllowedError: "マイクが許可されていません。ブラウザーと端末のマイク設定を確認してください。",
    NotFoundError: "使用できるマイクが見つかりませんでした。",
    NotReadableError: "マイクを開けませんでした。他のアプリで使っていないか確認してください。"
  };
  $("error").textContent = messages[error.name] || error.message ||
    "マイクを開始できませんでした。";
  $("error").hidden = false;
  $("error").scrollIntoView({ block: "nearest" });
}

function levelDb(g) {
  g.analyser.getFloatTimeDomainData(g.wave);
  let sum = 0;
  let energy = 0;
  for (const x of g.wave) {
    sum += x;
    energy += x * x;
  }
  const n = g.wave.length;
  const power = Math.max(0, energy / n - (sum / n) ** 2);
  return 20 * Math.log10(Math.max(0.00001, Math.sqrt(power)));
}

// 波形の周期から声の高さを推定する。戻り値は半音単位。
function pitchNote(g) {
  const { wave, corr } = g;
  const rate = g.audio.sampleRate;
  const lo = Math.max(2, Math.floor(rate / 650));
  const hi = Math.min(Math.ceil(rate / 60), wave.length >> 1);
  const n = wave.length - hi;
  let best = 0;

  for (let lag = lo; lag <= hi; lag++) {
    let xy = 0, xx = 0, yy = 0;
    for (let i = 0; i < n; i += 4) {
      const x = wave[i];
      const y = wave[i + lag];
      xy += x * y;
      xx += x * x;
      yy += y * y;
    }
    corr[lag] = xy / (Math.sqrt(xx * yy) + 1e-10);
    best = Math.max(best, corr[lag]);
  }

  const minimum = Math.max(0.74, best * 0.90);
  for (let lag = lo + 1; lag < hi; lag++) {
    if (corr[lag] >= minimum &&
        corr[lag] > corr[lag - 1] &&
        corr[lag] >= corr[lag + 1]) {
      return 12 * Math.log2(rate / lag);
    }
  }
  return null;
}

function cleanPitch(frames) {
  return frames.filter((frame, i) => {
    const a = frames[i - 1];
    const b = frames[i + 1];
    if (!a || !b || b.time - a.time > 125) return true;
    // 前後の値は近いのに、この点だけ大きく飛ぶ場合は除く。
    return !(Math.abs(a.note - b.note) < 3 &&
      Math.abs(frame.note - a.note) > 8 &&
      Math.abs(frame.note - b.note) > 8);
  });
}

function newAttempt() {
  return { first: null, last: null, pending: null, pitch: [] };
}

function startCapture(g, phase) {
  clearInterval(g.timer);
  g.phase = phase;
  g.attempt = newAttempt();
  g.timer = setInterval(() => measure(g), config.sampleMs);
}

function enoughVoice(pitch, calibrating) {
  if (pitch.length < (calibrating ? 20 : 18)) return false;
  const duration = pitch[pitch.length - 1].time - pitch[0].time;
  return duration >= (calibrating ? 1100 : 950);
}

function measure(g) {
  if (game !== g) return;
  const calibrating = g.phase === "calibration";
  if (!calibrating && g.phase !== "listening") return;

  if (g.audio.state !== "running") {
    fail(g, new Error("音声機能が中断されました。もう一度スタートしてください。"));
    return;
  }

  const r = g.attempt;
  const time = performance.now();
  const note = levelDb(g) > g.threshold ? pitchNote(g) : null;

  if (note !== null) {
    const frame = { time, note };
    if (r.first === null) {
      if (r.pending && time - r.pending.time <= 100) {
        r.first = r.pending.time;
        r.last = time;
        r.pitch.push(r.pending, frame);
        r.pending = null;
        $("status").textContent = "聞いているよ。最後まで読んでね。";
      } else {
        r.pending = frame;
      }
    } else {
      r.last = time;
      r.pitch.push(frame);
    }
  } else if (r.first === null) {
    r.pending = null;
  }

  if (r.first === null) return;

  const quietMs = calibrating ? config.calibrationQuietMs : config.quietMs;
  if (time - r.last >= quietMs) {
    const pitch = cleanPitch(r.pitch);
    if (enoughVoice(pitch, calibrating)) {
      if (calibrating) {
        g.baseline = quantile(pitch.map((f) => f.note), 0.5);
        countdown(g).catch((error) => fail(g, error));
      } else {
        finishRound(g, pitch);
      }
    } else {
      g.attempt = newAttempt();
      $("status").textContent = calibrating
        ? "声の高さを十分に測れませんでした。普段の声でもう一度読んでね。"
        : "声を十分に測れませんでした。もう一度読むか、ボタンで進めます。";
    }
  } else if (time - r.first >= config.maxAttemptMs) {
    g.attempt = newAttempt();
    $("status").textContent = "測定時間を超えました。もう一度、最初から読んでね。";
  }
}

function analyzeRound(g, pitch) {
  if (!enoughVoice(pitch, false)) return { score: null };

  // 最後に高さを測れた位置から約0.5秒を除く。
  // 語尾の上げ下げは採点せず、本文の声だけで加点する。
  const cutoff = pitch[pitch.length - 1].time - config.bodyTrimMs;
  const body = pitch.filter((f) => f.time < cutoff).map((f) => f.note);

  if (body.length < 10 || !Number.isFinite(g.baseline)) {
    return { score: null };
  }

  const spread = quantile(body, 0.85) - quantile(body, 0.15);
  const lift = quantile(body, 0.5) - g.baseline;

  // 抑揚は約2半音から加点し、約6半音で満点。
  const expression = Math.round(
    config.expressionMax * clamp((spread - 2) / 4)
  );

  // 普段の声との差が約0.5半音を超えると加点し、約3半音で満点。
  const brightness = Math.round(
    config.brightnessMax * clamp((lift - 0.5) / 2.5)
  );

  return {
    score: config.baseScore + expression + brightness,
    expression,
    brightness
  };
}

async function countdown(g) {
  if (game !== g || g.phase !== "calibration") return;

  clearInterval(g.timer);
  g.phase = "countdown";
  $("prompt-content").hidden = true;
  $("controls").hidden = true;
  $("progress").textContent = `全 ${g.deck.length} 問`;

  for (const digit of ["３", "２", "１"]) {
    banner(digit, "", true);
    tone(g, 520);
    await wait(1000);
    if (game !== g) return;
  }

  // 開始音がマイクに入り込まないよう、鳴り終わってからお題を表示。
  tone(g, 850, 0, 0.12);
  await wait(220);
  if (game === g) nextRound(g);
}

function nextRound(g) {
  if (game !== g) return;
  clearTimeout(g.feedbackTimer);

  const index = g.scores.length;
  if (index >= g.deck.length) {
    showResults(g);
    return;
  }

  const item = g.deck[index];
  $("progress").textContent = `第 ${index + 1} 問 ／ ${g.deck.length} 問`;
  $("prompt").textContent = item.text;
  $("prompt-content").hidden = false;
  $("controls").hidden = false;
  $("status").classList.remove("blink");
  $("status").textContent = "読み終わったら、約3秒静かに待ってね。";
  $("next").disabled = false;
  $("next").textContent = "測定を終える";
  banner(item.scene, "声にメリハリをつけて、明るく元気に伝えてみよう。");

  startCapture(g, "listening");
  $("prompt").focus({ preventScroll: true });
}

function finishRound(g, measuredPitch) {
  if (game !== g || g.phase !== "listening") return;

  // 自動終了とボタン操作が重なっても、音と採点は1回だけ。
  g.phase = "feedback";
  clearInterval(g.timer);
  playRoundEnd(g);

  const item = g.deck[g.scores.length];
  const pitch = measuredPitch ?? cleanPitch(g.attempt.pitch);
  const result = analyzeRound(g, pitch);
  g.scores.push({ item, ...result });
  g.attempt = null;

  const last = g.scores.length === g.deck.length;
  $("status").textContent = result.score === null
    ? "未採点：採点に必要な声が十分に取れませんでした。"
    : `${result.score}点｜抑揚 +${result.expression}点・明るさ +${result.brightness}点`;
  $("status").classList.add("blink");
  $("next").disabled = true;
  $("next").textContent = last ? "結果を表示します" : "次のお題に進みます";
  banner("測定終了！",
    last ? "まもなく結果を表示します。" : "まもなく次のお題に進みます。");

  if (result.score !== null && result.score >= 78) confetti(28);
  g.feedbackTimer = setTimeout(() => {
    if (game === g && g.phase === "feedback") nextRound(g);
  }, config.feedbackMs);
}

function appendNote(li, text) {
  const line = document.createElement("span");
  line.className = "note";
  line.textContent = text;
  li.append(line);
}

function showResults(g) {
  stopMic(g);
  g.phase = "results";

  const scored = g.scores.filter((r) => r.score !== null);
  const average = scored.length
    ? Math.round(scored.reduce((sum, r) => sum + r.score, 0) / scored.length)
    : null;

  $("total").textContent = average === null
    ? `採点できたお題：0／${g.deck.length}問`
    : `全体の参考スコア：${average}点 ・ ${rating(average)}（${scored.length}／${g.deck.length}問）`;

  $("score-list").replaceChildren(...g.scores.map((r) => {
    const li = document.createElement("li");
    const mark = document.createElement("strong");
    mark.textContent = r.score === null ? "未採点" : `${r.score}点 ・ ${rating(r.score)}`;
    li.append(r.item.text, mark);

    if (r.score === null) {
      appendNote(li, "本文の声の高さを十分に測れませんでした。平均には含めません。");
    } else {
      appendNote(li, `基準：${config.baseScore}点`);
      appendNote(li, `抑揚：+${r.expression}／${config.expressionMax}点`);
      appendNote(li, `明るさ：+${r.brightness}／${config.brightnessMax}点`);
    }
    return li;
  }));

  show("results");
  $("results-title").focus();
  confetti(75);
  [523, 659, 784, 1047].forEach((hz, i) => {
    tone(g, hz, i * 0.13, i === 3 ? 0.42 : 0.20);
  });
}

async function startGame() {
  if (game && game.phase !== "results") return;
  dispose();

  const g = {
    phase: "setup",
    deck: shuffle(prompts).slice(0, config.questionCount),
    scores: []
  };
  game = g;
  $("error").hidden = true;
  $("confetti").replaceChildren();
  setBusy(true);

  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("マイクを使うには、HTTPSで公開したページを開いてください。");
    }
    const Audio = window.AudioContext || window.webkitAudioContext;
    if (!Audio) {
      throw new Error("このブラウザーでは音声を分析できません。");
    }

    // iPad向け：スタート操作の中で、音声の起動とマイク許可を要求。
    g.audio = new Audio();
    const audioReady = g.audio.resume().then(() => true, () => false);
    const micReady = navigator.mediaDevices.getUserMedia({
      audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false
      }
    }).then((stream) => {
      if (game !== g) {
        stopTracks(stream);
        return null;
      }
      g.stream = stream;
      return stream;
    });

    const stream = await timeout(micReady, 25000,
      "マイクを取得できませんでした。サイトのマイク許可を確認してください。");
    if (game !== g || !stream) return;

    const ready = await timeout(audioReady, 5000,
      "音声機能の起動が完了しませんでした。ページを開き直してください。");
    if (game !== g) return;
    if (!ready || g.audio.state !== "running") {
      throw new Error("音声機能を起動できませんでした。ページを開き直してください。");
    }

    g.track = stream.getAudioTracks()[0];
    if (!g.track || g.track.readyState !== "live") {
      throw new Error("使えるマイクが見つかりませんでした。");
    }
    g.onTrackEnded = () => fail(g, new Error("マイクが切断されました。"));
    g.track.addEventListener("ended", g.onTrackEnded);

    g.analyser = g.audio.createAnalyser();
    g.analyser.fftSize = 2048;
    g.wave = new Float32Array(g.analyser.fftSize);
    g.corr = new Float32Array((g.wave.length >> 1) + 1);
    g.source = g.audio.createMediaStreamSource(stream);
    g.silent = g.audio.createGain();
    g.silent.gain.value = 0;
    g.source.connect(g.analyser);
    g.analyser.connect(g.silent);
    g.silent.connect(g.audio.destination);

    $("progress").textContent = "準備";
    $("prompt").textContent = "";
    $("prompt-content").hidden = true;
    $("controls").hidden = true;
    $("status").classList.remove("blink");
    banner("周りの音を確認しています", "約3秒、静かに待ってね。");
    show("game");
    window.scrollTo(0, 0);

    const noise = [];
    const began = performance.now();
    while (game === g && performance.now() - began < 3000) {
      noise.push(levelDb(g));
      await wait(60);
    }
    if (game !== g) return;
    g.threshold = clamp((quantile(noise, 0.5) ?? -65) + 9, -62, -28);

    $("progress").textContent = "普段の声の確認（採点なし）";
    $("prompt").textContent = "こんにちは。今日は声の練習をします。";
    $("prompt-content").hidden = false;
    $("controls").hidden = false;
    $("status").textContent = "読み終わったら、少し静かに待ってね。";
    $("next").disabled = false;
    $("next").textContent = "ホームに戻る";
    banner("いつもの声で読んでね", "わざと高くしたり低くしたりしなくて大丈夫。");
    startCapture(g, "calibration");
    $("prompt").focus({ preventScroll: true });
  } catch (error) {
    fail(g, error);
  } finally {
    if (game === g) setBusy(false);
  }
}

// 元のHTMLにある「語尾」への案内も、採点ルールに合わせる。
const homeDescription = document.querySelector("#home .drawing + p");
if (homeDescription) {
  homeDescription.textContent = "声にメリハリをつけて、明るく元気に伝えよう！";
}
const resultsDescription = document.querySelector("#results > .note");
if (resultsDescription) {
  resultsDescription.textContent =
    "点数は、本文の抑揚と普段の声からの高さの変化を使った練習用の目安です。語尾の上げ下げは採点しません。";
}

$("start").addEventListener("click", startGame);
$("retry").addEventListener("click", startGame);
$("next").addEventListener("click", () => {
  const g = game;
  if (!g) return;
  if (g.phase === "calibration") {
    goHome();
    $("start").focus();
  } else if (g.phase === "listening") {
    finishRound(g);
  }
});

window.addEventListener("pagehide", goHome);
