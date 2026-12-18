// ===== 保存方式（サーバーなし） =====
// (1) localStorage への自動保存: 同一端末で開き直すと続きから再開できる
// (2) 保存コード / URL: 別端末への引き継ぎ用。有効期限なし、通信なし
const AUTO_SAVE_KEY = "hyakunin-isshu-save-v1";

// ===== DOMキャッシュ（取得は冒頭で1回だけ） =====
const REQUIRED_IDS = [
    "remainingCount", "statusText", "intervalNext", "intervalNextVal",
    "playbackSpeed", "playbackSpeedVal", "startButton", "pauseButton",
    "stopButton", "copyCodeButton", "copyUrlButton", "resetButton", "loadButton",
    "loadCodeInput", "loadRemainingInput", "playJokaCheckbox"
];
const el = {};
for (const id of REQUIRED_IDS) el[id] = document.getElementById(id);
// キャッシュ不整合 (新しい index.html + 古い script.js、その逆) では要素が欠ける。
// 例外で全体が無反応になる前に検出し、起動末尾で再読み込みを促す表示に切り替える。
const missingIds = REQUIRED_IDS.filter(id => !el[id]);
const modeButtons = document.querySelectorAll(".mode-btn");

// ===== データ =====
let Blue_random = [], Pink_random = [], Green_random = [], Yellow_random = [], Orange_random = [];
let random = [];
let what_do = 0;
let currentPlaylist = [];
let currentIndex = 0;
let isPlaying = false, isPaused = false;
let currentAudio = null, audioResolve = null;
// 競合対策の世代トークン: playGeneration は再生試行ごと、intentGeneration は
// 一時停止/再開の操作 (外部割り込み含む) ごとに進む。遅れて届いた play() の
// 拒否が、ユーザーの最後の意図を上書きしないよう突き合わせに使う。
let playGeneration = 0, intentGeneration = 0;
let currentTrackStarted = false; // 現在のトラックの play() が解決済みか
// 再生用Audioは1要素を使い回す。iPadOS Safari はタップの文脈外での play() を
// 拒否しやすく、歌ごとに new Audio() すると2首目以降が NotAllowedError で
// 止まる。開始タップで再生成功した同一要素なら、src差し替え後の再生も通る。
const playerAudio = new Audio();
let preloadAudio = null; // 次トラック先読み用（再生には使わない使い捨て）
let playbackSpeed = 1.0; // 1.0～2.0倍

// 色別リスト定義表（key は保存形式、mode はモード番号）
const LIST_DEFS = [
    { key: "b", mode: 1, min: 1,  max: 20,  get: () => Blue_random,   set: v => { Blue_random = v; } },
    { key: "p", mode: 2, min: 21, max: 40,  get: () => Pink_random,   set: v => { Pink_random = v; } },
    { key: "y", mode: 3, min: 41, max: 60,  get: () => Yellow_random, set: v => { Yellow_random = v; } },
    { key: "g", mode: 4, min: 61, max: 80,  get: () => Green_random,  set: v => { Green_random = v; } },
    { key: "o", mode: 5, min: 81, max: 100, get: () => Orange_random, set: v => { Orange_random = v; } }
];
const ALL_LIST_DEFS = [{ key: "r", mode: 0, min: 1, max: 100 }, ...LIST_DEFS];
for (const d of ALL_LIST_DEFS) d.length = d.max - d.min + 1;

// 間合い（ms）の取得を共通化
const getIntervalMs = () => Number(el.intervalNext.value) * 1000;

// ===== 初期化 =====
function makeRandomList(min, max) {
    const result = Array.from({ length: max - min + 1 }, (_, i) => min + i);
    for (let i = result.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [result[i], result[j]] = [result[j], result[i]];
    }
    return result;
}
function setup() {
    random = makeRandomList(1, 100);
    F_Reset();
    updateCounterDisplay();
    updateIntervalDisplay();
    restoreInitialState(); // 優先順位: URLのコード > 自動保存 > 新規シャッフル
}
function F_Reset() {
    for (const d of LIST_DEFS) d.set(makeRandomList(d.min, d.max));
}

// ===== 読み上げ対象の取得 =====
function getTargetList() {
    if (what_do === 0) return random;
    const def = LIST_DEFS.find(d => d.mode === what_do);
    return def ? def.get() : [];
}

// ===== 表示更新 =====
function updateCounterDisplay() {
    el.remainingCount.textContent = Math.max(0, getTargetList().length - currentIndex);
}
function updateStatus(text) { el.statusText.textContent = text; }
function updateIntervalDisplay() {
    el.intervalNextVal.textContent = `${Number(el.intervalNext.value).toFixed(1)} 秒`;
}
function updateSpeedDisplay() {
    playbackSpeed = Number(el.playbackSpeed.value);
    el.playbackSpeedVal.textContent = `${playbackSpeed.toFixed(1)} 倍`;
    if (currentAudio) currentAudio.playbackRate = playbackSpeed;
}
function boundedNumber(value, fallback, min, max) {
    const n = Number(value);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}
function updateModeButtons() {
    modeButtons.forEach(button => {
        const active = Number(button.dataset.mode) === what_do;
        button.classList.toggle("active", active);
        button.setAttribute("aria-pressed", String(active));
    });
}
function updateControlButtons() {
    el.startButton.disabled = isPlaying;
    el.pauseButton.disabled = !isPlaying;
    el.stopButton.disabled = !isPlaying;
    el.pauseButton.textContent = isPaused ? "再開" : "一時停止";
}

// ===== 一時停止・再開の管理（ポーリングなし: resolver方式） =====
let resumeWaiters = [];
let wakeWaiters = new Set(); // sleep中のタイマーを一時停止/停止で起こす
function waitUntilResumed() {
    if (!isPaused) return Promise.resolve();
    return new Promise(resolve => resumeWaiters.push(resolve));
}
function notifyResumed() {
    const waiters = resumeWaiters; resumeWaiters = [];
    for (const r of waiters) r();
}
function notifyWake() {
    const waiters = [...wakeWaiters]; wakeWaiters.clear();
    for (const r of waiters) r();
}
// 一時停止状態への同期を1箇所に集約 (手動・外部割り込み・再開失敗で共通)
function syncPausedUi(status) {
    isPaused = true;
    discardPreload();
    updateStatus(status);
    updateControlButtons();
    autoSave();
}
function pauseMain() {
    if (!isPlaying) return;
    intentGeneration++;
    if (!isPaused) {
        isPaused = true;
        discardPreload();
        if (currentAudio) currentAudio.pause();
        notifyWake(); // sleepの経過計測をここで区切る
        updateStatus("一時停止中");
    } else {
        isPaused = false;
        // 再生開始待ち中 (play() 未解決) のトラックは playAudioPromise 側の
        // 再試行が notifyResumed を受けて開始するので、ここでは再生し直さない
        if (currentAudio && currentTrackStarted) {
            const gen = intentGeneration;
            currentAudio.play().then(
                () => { currentTrackStarted = true; },
                error => {
                    // 再開直後に再度一時停止された場合の AbortError 等、
                    // ユーザーの最後の意図より古い拒否は無視する (位置も消さない)
                    if (!isPlaying || gen !== intentGeneration) return;
                    console.error("音声再開エラー:", error);
                    syncPausedUi(error && error.name === "AbortError"
                        ? "割り込みで一時停止中"
                        : "再生を再開できませんでした。一時停止中");
                });
        }
        notifyResumed();
        updateStatus("再生中");
    }
    autoSave();
    updateControlButtons();
}
// 外部割り込み (着信・他アプリ再生・出力先変更等) でOSが再生を止めた場合、
// 表示を一時停止状態に同期し、再開ボタン1回で続きから再開できるようにする。
// 自動再開はしない (割り込み理由が不明なため)。
// 自分の一時停止/停止操作では isPaused / isPlaying が先に変わっているので無視される。
// playerAudio.paused の確認は、再開直後に遅れて届いた pause イベントの誤検知防止。
playerAudio.onpause = () => {
    if (isPlaying && !isPaused && currentAudio === playerAudio &&
        playerAudio.paused && !playerAudio.ended) {
        intentGeneration++;
        syncPausedUi("割り込みで一時停止中");
    }
};

// ===== 待機処理（一時停止中は時間を進めない） =====
// ms待つが、一時停止/停止で目覚めて経過時間だけを返す
function waitWithWake(ms) {
    return new Promise(resolve => {
        const start = Date.now();
        const done = () => { clearTimeout(timer); wakeWaiters.delete(done); resolve(Date.now() - start); };
        const timer = setTimeout(done, ms);
        wakeWaiters.add(done);
    });
}
async function sleep(ms) {
    let remaining = ms;
    while (remaining > 0 && isPlaying) {
        await waitUntilResumed();
        if (!isPlaying) return;
        remaining -= await waitWithWake(remaining);
    }
}

// ===== 音声再生 =====
function playAudioPromise(audioUrl) {
    return new Promise((resolve, reject) => {
        if (!isPlaying) { resolve(); return; }
        const audio = playerAudio; // 同一要素の src 差し替えで次の歌へ
        const gen = ++playGeneration;
        audio.src = audioUrl;
        currentAudio = audio;
        audio.playbackRate = playbackSpeed;
        currentTrackStarted = false;
        let completed = false;
        // クリーンアップを1箇所に集約
        const finish = error => {
            if (completed) return;
            completed = true;
            if (currentAudio === audio) currentAudio = null;
            if (audioResolve === finish) audioResolve = null;
            error ? reject(error) : resolve();
        };
        audioResolve = finish;
        audio.onended = () => finish();
        audio.onerror = () => finish(new Error(`音声ファイルを読み込めません: ${audioUrl}`));
        const attempt = () => {
            if (completed) return;
            if (!isPlaying || gen !== playGeneration) { finish(); return; }
            // 一時停止中は再開を待ってから同じトラックを再生し直す
            if (isPaused) { waitUntilResumed().then(attempt); return; }
            const intentAtPlay = intentGeneration;
            audio.play().then(
                () => { currentTrackStarted = true; },
                error => {
                    if (completed) return;
                    // 再生開始待ち中の一時停止では play() が AbortError で拒否される。
                    // これは正常な中断なので、エラー扱いにせず再開後に再試行する。
                    if (error && error.name === "AbortError") {
                        if (!isPlaying || gen !== playGeneration) { finish(); return; }
                        if (intentAtPlay === intentGeneration && !isPaused) {
                            // ユーザー操作でない中断 = 外部割り込みとして一時停止に同期
                            intentGeneration++;
                            syncPausedUi("割り込みで一時停止中");
                        }
                        attempt(); // 一時停止中なら冒頭で再開待ち、再開済みなら即再試行
                        return;
                    }
                    finish(error);
                });
        };
        attempt();
    });
}
function getAudioPath(number) {
    return `assets/a${String(number).padStart(3, "0")}.mp3`;
}

// 次トラックの先読み（間合いの間にキャッシュを温める。再生用Audioとは別物）
// play() は呼ばないので再生許可エラーにはならない。iPadOS Safari では
// 先読み自体が無効化されることがあるが、その場合も再生には影響しない。
// 停止・一時停止・モード変更・終了時は discardPreload() で必ず破棄する
function startPreload(index) {
    discardPreload();
    if (index >= currentPlaylist.length) return;
    const audio = new Audio(getAudioPath(currentPlaylist[index]));
    audio.preload = "auto";
    audio.load(); // HTMLAudioElement の標準メソッドで読み込みを開始
    preloadAudio = audio;
}
function discardPreload() {
    if (!preloadAudio) return;
    preloadAudio.pause();
    preloadAudio.removeAttribute("src"); // ダウンロードを打ち切る
    preloadAudio.load();
    preloadAudio = null;
}

// ===== 保存データ =====
function createSaveData() {
    const data = { w: what_do, r: [...random] };
    for (const d of LIST_DEFS) data[d.key] = [...d.get()];
    data.position = currentIndex;
    data.settings = {
        playJoka: el.playJokaCheckbox.checked,
        intervalNext: Number(el.intervalNext.value),
        playbackSpeed
    };
    return data;
}

// ===== 保存データの検証（従来と等価） =====
function validateSaveData(data) {
    if (!Number.isInteger(data.w) || data.w < 0 || data.w > 5) {
        throw new Error("モード情報が不正です。");
    }
    for (const { key, min, max, length } of ALL_LIST_DEFS) {
        const list = data[key];
        if (!Array.isArray(list) || list.length !== length) {
            throw new Error(`保存データの配列 ${key} が不正です。`);
        }
        if (new Set(list).size !== length ||
            !list.every(n => Number.isInteger(n) && n >= min && n <= max)) {
            throw new Error(`保存データの配列 ${key} に不正な値があります。`);
        }
    }
    const maxPosition = data.w === 0 ? 100 : 20;
    if (!Number.isInteger(data.position) || data.position < 0 || data.position > maxPosition) {
        throw new Error("再生位置が不正です。");
    }
}

function applySaveData(data, restoredIndex) {
    what_do = data.w;
    random = [...data.r];
    for (const d of LIST_DEFS) d.set([...data[d.key]]);
    currentIndex = restoredIndex;
    if (data.settings) {
        el.playJokaCheckbox.checked = typeof data.settings.playJoka === "boolean" ? data.settings.playJoka : true;
        el.intervalNext.value = boundedNumber(data.settings.intervalNext, 4.0, 1.0, 10.0);
        el.playbackSpeed.value = boundedNumber(data.settings.playbackSpeed, 1.0, 1.0, 2.0);
    }
    updateIntervalDisplay();
    updateSpeedDisplay();
    updateModeButtons();
    updateCounterDisplay();
}

// ===== localStorage 自動保存 =====
// 状態が変わるたびに呼ぶ。書き込み失敗（プライベートモード等）は無視し、
// 再生を止めない（その場合は自動保存なしで従来通り動く）。
function autoSave() {
    try {
        localStorage.setItem(AUTO_SAVE_KEY, JSON.stringify(createSaveData()));
    } catch { /* 自動保存できない環境では何もしない */ }
}

function clearHash() {
    // 復元後に #コード を残すと、再読み込みで古い位置に戻ってしまうため消す
    try { history.replaceState(null, "", location.pathname + location.search); } catch { /* file:// 等 */ }
}

function restoreInitialState() {
    const hash = (location.hash || "").replace(/^#/, "");
    let hashError = false;
    if (hash.startsWith("H1")) {
        try {
            const data = decodeSaveCode(decodeURIComponent(hash));
            applySaveData(data, data.position);
            autoSave(); // 引き継いだ状態をこの端末の自動保存にも反映する
            clearHash();
            updateStatus("引き継ぎコードから復元しました");
            return;
        } catch {
            hashError = true;
            clearHash();
        }
    }
    try {
        const raw = localStorage.getItem(AUTO_SAVE_KEY);
        if (raw) {
            const data = JSON.parse(raw);
            validateSaveData(data);
            applySaveData(data, data.position);
            updateStatus(hashError
                ? "コードが不正のため、前回の続きを復元しました"
                : "前回の続きを復元しました");
            return;
        }
    } catch { /* 壊れた自動保存は無視して新規シャッフルで起動する */ }
    if (hashError) updateStatus("引き継ぎコードが正しくないため、新しく開始します");
}

// ===== 保存コード（順列圧縮 + チェックサム） =====
// 6リストはすべて順列なので階乗進数 (Lehmer code) で詰められ、
// モード・位置・設定と合わせても全体で約850bit に収まる。
// 形式: "H1.<base64url>.<CRC16をbase64url 3文字>" で約150文字。
// BigInt は Safari 14 以降で利用可能。
const CODE_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
const FACTORIALS = [1n];
for (let i = 1; i <= 100; i++) FACTORIALS.push(FACTORIALS[i - 1] * BigInt(i));
// 詰める順序と各項目の取りうる値の数（混合基数）
const CODE_RADICES = [6n, 101n, 2n, 19n, 11n,
    FACTORIALS[100], FACTORIALS[20], FACTORIALS[20], FACTORIALS[20], FACTORIALS[20], FACTORIALS[20]];
const CODE_TOTAL = CODE_RADICES.reduce((a, b) => a * b, 1n);
let CODE_BYTES = 0;
for (let t = CODE_TOTAL; t > 0n; t >>= 8n) CODE_BYTES++;

function permRank(list, min) {
    const rest = Array.from({ length: list.length }, (_, i) => min + i);
    let rank = 0n;
    for (let i = 0; i < list.length; i++) {
        const idx = rest.indexOf(list[i]);
        rank += BigInt(idx) * FACTORIALS[list.length - 1 - i];
        rest.splice(idx, 1);
    }
    return rank;
}
function permUnrank(rank, min, length) {
    const rest = Array.from({ length }, (_, i) => min + i);
    const out = [];
    for (let i = length - 1; i >= 0; i--) {
        const idx = Number(rank / FACTORIALS[i]);
        rank %= FACTORIALS[i];
        out.push(rest.splice(idx, 1)[0]);
    }
    return out;
}
function crc16(bytes) {
    let crc = 0xFFFF;
    for (const byte of bytes) {
        crc ^= byte << 8;
        for (let i = 0; i < 8; i++) crc = (crc & 0x8000) ? ((crc << 1) ^ 0x1021) & 0xFFFF : (crc << 1) & 0xFFFF;
    }
    return crc;
}
function bytesToBase64Url(bytes) {
    let out = "";
    for (let i = 0; i < bytes.length; i += 3) {
        const a = bytes[i], b = bytes[i + 1], c = bytes[i + 2];
        out += CODE_ALPHABET[a >> 2];
        out += CODE_ALPHABET[((a & 3) << 4) | ((b ?? 0) >> 4)];
        if (b !== undefined) out += CODE_ALPHABET[((b & 15) << 2) | ((c ?? 0) >> 6)];
        if (c !== undefined) out += CODE_ALPHABET[c & 63];
    }
    return out;
}
function base64UrlToBytes(text, expectedLength) {
    // 正規の長さでなければ弾く（末尾の余りビット改変もここで検出する）
    if (text.length !== Math.ceil(expectedLength * 8 / 6)) return null;
    const bytes = [];
    let buffer = 0, bits = 0;
    for (const ch of text) {
        const v = CODE_ALPHABET.indexOf(ch);
        if (v < 0) return null;
        buffer = (buffer << 6) | v;
        bits += 6;
        if (bits >= 8) { bits -= 8; bytes.push((buffer >> bits) & 0xFF); }
    }
    if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) return null; // 余りビットは0のはず
    return bytes.length === expectedLength ? bytes : null;
}
const clampIndex = (value, max) => Math.min(max, Math.max(0, Math.round(value)));

function encodeSaveCode(data) {
    validateSaveData(data);
    const s = data.settings || {};
    // 設定はスライダーの刻みに量子化して詰める（間合い0.5秒刻み19通り、速度0.1倍刻み11通り）
    const values = [
        BigInt(data.w),
        BigInt(data.position),
        s.playJoka === false ? 0n : 1n,
        BigInt(clampIndex(((s.intervalNext ?? 4.0) - 1.0) / 0.5, 18)),
        BigInt(clampIndex(((s.playbackSpeed ?? 1.0) - 1.0) / 0.1, 10)),
        permRank(data.r, 1),
        ...LIST_DEFS.map(d => permRank(data[d.key], d.min))
    ];
    let packed = 0n;
    for (let i = 0; i < values.length; i++) packed = packed * CODE_RADICES[i] + values[i];
    const bytes = new Array(CODE_BYTES);
    for (let i = CODE_BYTES - 1; i >= 0; i--) { bytes[i] = Number(packed & 0xFFn); packed >>= 8n; }
    const crc = crc16(bytes);
    const crcText = [12, 6, 0].map(shift => CODE_ALPHABET[(crc << 2 >> shift) & 63]).join("");
    return `H1.${bytesToBase64Url(bytes)}.${crcText}`;
}

function decodeSaveCode(input) {
    const invalid = new Error("保存コードが正しくありません。コピーが途中で切れていないか確認してください。");
    // URLごと貼られても受け付ける（# 以降を取り出し、空白・改行は除去）
    let text = String(input).trim();
    if (text.includes("#")) text = text.slice(text.lastIndexOf("#") + 1);
    text = text.replace(/\s+/g, "");
    const parts = text.split(".");
    if (parts.length !== 3 || parts[0] !== "H1") {
        if (/^H\d/.test(text)) throw new Error("この保存コードの形式には対応していません。");
        throw invalid;
    }
    const bytes = base64UrlToBytes(parts[1], CODE_BYTES);
    if (!bytes || parts[2].length !== 3) throw invalid;
    let crcValue = 0;
    for (const ch of parts[2]) {
        const v = CODE_ALPHABET.indexOf(ch);
        if (v < 0) throw invalid;
        crcValue = (crcValue << 6) | v;
    }
    if ((crcValue & 3) !== 0 || (crcValue >> 2) !== crc16(bytes)) throw invalid;
    let packed = 0n;
    for (const byte of bytes) packed = (packed << 8n) | BigInt(byte);
    if (packed >= CODE_TOTAL) throw invalid;
    const values = new Array(CODE_RADICES.length);
    for (let i = CODE_RADICES.length - 1; i >= 0; i--) {
        values[i] = packed % CODE_RADICES[i];
        packed /= CODE_RADICES[i];
    }
    const data = {
        w: Number(values[0]),
        r: permUnrank(values[5], 1, 100),
        position: Number(values[1]),
        settings: {
            playJoka: values[2] === 1n,
            intervalNext: 1.0 + Number(values[3]) * 0.5,
            playbackSpeed: (10 + Number(values[4])) / 10
        }
    };
    // 保存形式のキー順 (w,r,b,p,y,g,o,position,settings) に並べ直す
    const ordered = { w: data.w, r: data.r };
    LIST_DEFS.forEach((d, i) => { ordered[d.key] = permUnrank(values[6 + i], d.min, d.length); });
    ordered.position = data.position;
    ordered.settings = data.settings;
    validateSaveData(ordered);
    return ordered;
}

// ===== コード / URL のコピー =====
async function copyText(text, message) {
    try {
        await navigator.clipboard.writeText(text);
        alert(message);
    } catch {
        // iPad Safari 等でクリップボードAPIが使えない場合のフォールバック
        el.loadCodeInput.value = text;
        el.loadCodeInput.select();
        document.execCommand("copy");
        alert(message);
    }
}
async function copySaveCode() {
    const code = encodeSaveCode(createSaveData());
    el.loadCodeInput.value = code; // 何をコピーしたか画面でも確認できるようにする
    await copyText(code, "保存コードをコピーしました。");
}
async function copySaveUrl() {
    const code = encodeSaveCode(createSaveData());
    const url = `${location.href.split("#")[0]}#${code}`;
    await copyText(url, "引き継ぎURLをコピーしました。");
}

// ===== コードから読み込み =====
function loadFromCode() {
    if (isPlaying) { alert("再生中は読み込みできません。停止してから実行してください。"); return; }
    const input = el.loadCodeInput.value.trim();
    if (!input) { alert("保存コードを入力してください。"); return; }
    try {
        const data = decodeSaveCode(input);
        const remainingInput = el.loadRemainingInput.value.trim();
        const targetLength = data.w === 0 ? data.r.length : 20;
        let restoredIndex = data.position;
        if (remainingInput !== "") {
            const requestedRemaining = Number(remainingInput);
            if (!Number.isInteger(requestedRemaining) || requestedRemaining < 1 || requestedRemaining > targetLength) {
                throw new Error(`残り枚数は1～${targetLength}の整数で入力してください。`);
            }
            restoredIndex = targetLength - requestedRemaining;
        }
        applySaveData(data, restoredIndex);
        autoSave();
        updateStatus("読み込みが完了しました。");
        alert("保存データを読み込みました。");
    } catch (error) {
        console.error(error);
        updateStatus("読み込みに失敗しました。");
        alert(error.message || "読み込みに失敗しました。");
    }
}

// ===== 最初からやり直す =====
// 自動復元があるため、新規シャッフルし直す導線を用意する。
// モードと設定は維持し、順番と再生位置だけをリセットする。
function resetAll() {
    if (isPlaying) { alert("再生中はリセットできません。停止してから実行してください。"); return; }
    if (!confirm("新しくシャッフルして最初からやり直しますか？\n今の続きは自動保存からも消えます。")) return;
    discardPreload();
    random = makeRandomList(1, 100);
    F_Reset();
    currentIndex = 0;
    updateCounterDisplay();
    autoSave();
    updateStatus("新しくシャッフルしました");
}

// ===== 読み上げメイン処理 =====
async function main() {
    if (isPlaying) return;
    isPlaying = true;
    isPaused = false;
    currentPlaylist = [...getTargetList()];
    if (currentIndex >= currentPlaylist.length) currentIndex = 0;
    updateControlButtons();
    updateCounterDisplay();
    autoSave();
    let skippedCount = 0;
    try {
        if (currentIndex === 0 && el.playJokaCheckbox.checked) {
            updateStatus("序歌を再生中");
            let jokaError = null;
            try {
                await playAudioPromise("assets/naniwadu.mp3");
            } catch (error) {
                // 再生許可の拒否はスキップで誤魔化さず、従来通り停止して知らせる
                if (error && error.name === "NotAllowedError") throw error;
                jokaError = error;
            }
            if (!isPlaying) return;
            await waitUntilResumed();
            if (!isPlaying) return;
            if (jokaError) {
                console.error(jokaError);
                updateStatus("序歌を読み込めなかったため、本編へ進みます");
            } else {
                updateStatus("次の歌への間合い");
            }
            startPreload(currentIndex);
            await sleep(getIntervalMs());
        }
        while (currentIndex < currentPlaylist.length) {
            if (!isPlaying) break;
            // 一時停止中でなければ await しない。序歌なしの1首目は開始タップの
            // 同期文脈のまま play() に到達させる必要がある (iPadOS Safari 対策)。
            // await を挟むとジェスチャ文脈が切れて最初の再生まで拒否されうる。
            if (isPaused) await waitUntilResumed();
            if (!isPlaying) break;
            const trackId = currentPlaylist[currentIndex];
            updateCounterDisplay();
            updateStatus(`読み上げ中 (${currentIndex + 1}/${currentPlaylist.length})`);
            let trackError = null;
            try {
                await playAudioPromise(getAudioPath(trackId));
            } catch (error) {
                if (error && error.name === "NotAllowedError") throw error;
                trackError = error; // 1首の読み込み失敗で全体を止めずスキップする
            }
            if (!isPlaying) break;
            await waitUntilResumed();
            if (!isPlaying) break;
            if (trackError) {
                console.error(trackError);
                skippedCount++;
                updateStatus(`音声を読み込めなかったためスキップしました (${currentIndex + 1}/${currentPlaylist.length})`);
            } else {
                updateStatus("次の歌への間合い");
            }
            startPreload(currentIndex + 1);
            await sleep(getIntervalMs());
            if (!isPlaying) break;
            currentIndex++;
            autoSave(); // 歌が進むたびに保存（途中で閉じても続きから再開できる）
        }
        if (isPlaying) {
            currentIndex = currentPlaylist.length;
            updateCounterDisplay();
            autoSave();
            updateStatus(skippedCount > 0
                ? `すべての読み上げが完了しました。（${skippedCount}首をスキップしました）`
                : "すべての読み上げが完了しました。");
        }
    } catch (error) {
        console.error(error);
        updateStatus("音声の再生に失敗しました。");
        // 再生許可の拒否 (iPadOS Safari 等) はファイル欠落と区別できる文言にする
        if (error && error.name === "NotAllowedError") {
            alert("音声の再生がブラウザに許可されませんでした。\n画面をタップしてから、もう一度「読み上げ開始」を押してください。\n\n" + error.message);
        } else {
            alert("音声ファイルの再生に失敗しました。\nファイル名と配置を確認してください。\n\n" + error.message);
        }
    } finally {
        if (isPlaying) finishMain();
    }
}

function finishMain() {
    isPlaying = false;
    isPaused = false;
    discardPreload();
    currentAudio = null;
    audioResolve = null;
    notifyResumed();
    notifyWake();
    autoSave();
    updateControlButtons();
    updateCounterDisplay();
}

// 停止は再生を止めるだけ。位置と自動保存は保持し、開始ボタンで続きから再開できる。
// 最初からやり直す場合は「最初から」ボタン (確認付きリセット) を使う。
function stopMain() {
    isPlaying = false;
    isPaused = false;
    playGeneration++;
    discardPreload();
    if (currentAudio) {
        currentAudio.pause();
        currentAudio.currentTime = 0;
        currentAudio = null;
    }
    if (audioResolve) audioResolve();
    notifyResumed();
    notifyWake();
    updateCounterDisplay();
    autoSave();
    updateStatus("停止中");
    updateControlButtons();
}

// ===== イベントリスナーと起動 =====
function init() {
    el.intervalNext.addEventListener("input", () => { updateIntervalDisplay(); autoSave(); });
    el.playbackSpeed.addEventListener("input", () => { updateSpeedDisplay(); autoSave(); });
    el.playJokaCheckbox.addEventListener("change", autoSave);
    el.copyCodeButton.addEventListener("click", copySaveCode);
    el.copyUrlButton.addEventListener("click", copySaveUrl);
    el.resetButton.addEventListener("click", resetAll);
    el.loadButton.addEventListener("click", loadFromCode);
    el.startButton.addEventListener("click", main);
    el.pauseButton.addEventListener("click", pauseMain);
    el.stopButton.addEventListener("click", stopMain);

    document.addEventListener("keydown", event => {
        // 入力欄フォーカス中の Esc は停止に使わない (入力の取り消しを優先)
        const isTypingTarget = event.target instanceof HTMLElement && (
            event.target.isContentEditable ||
            ["INPUT", "TEXTAREA", "SELECT"].includes(event.target.tagName)
        );
        if (event.key === "Escape") {
            if (isPlaying && !isTypingTarget) { event.preventDefault(); stopMain(); }
            return;
        }
        const isTyping = isTypingTarget ||
            (event.target instanceof HTMLElement && event.target.tagName === "BUTTON");
        if (event.code === "Space" && isPlaying && !isTyping) {
            event.preventDefault();
            pauseMain();
        }
    });

    modeButtons.forEach(button => {
        button.addEventListener("click", function () {
            if (isPlaying) return;
            discardPreload();
            what_do = Number(this.dataset.mode);
            // モード切替でも位置を失わない。新しいリストの範囲外だけクランプする
            currentIndex = Math.min(currentIndex, getTargetList().length);
            updateModeButtons();
            updateCounterDisplay();
            autoSave();
        });
    });

    setup();
}

// キャッシュ不整合で要素が欠けている場合は、例外で無反応にせず再読み込みを促す
if (missingIds.length > 0 || modeButtons.length === 0) {
    console.error("必要な画面要素が見つかりません (キャッシュ不整合の可能性):", missingIds.join(", "));
    const notice = el.statusText || el.remainingCount;
    if (notice) notice.textContent = "ページの更新が反映されていません。再読み込みしてください。";
} else {
    init();
}
