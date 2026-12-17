// ===== Cloudflare WorkerのURL（末尾に / を付けない） =====
const CLOUD_API_BASE = "https://hyakunin-isshu-save.tcg-nekosuzuki.workers.dev";

// ===== DOMキャッシュ（取得は冒頭で1回だけ） =====
const el = {};
for (const id of [
    "remainingCount", "statusText", "intervalNext", "intervalNextVal",
    "playbackSpeed", "playbackSpeedVal", "startButton", "pauseButton",
    "stopButton", "saveButton", "copyIdButton", "loadButton",
    "savedIdInput", "loadIdInput", "loadRemainingInput", "playJokaCheckbox"
]) el[id] = document.getElementById(id);
const modeButtons = document.querySelectorAll(".mode-btn");

// ===== データ =====
let Blue_random = [], Pink_random = [], Green_random = [], Yellow_random = [], Orange_random = [];
let random = [];
let what_do = 0;
let currentPlaylist = [];
let currentIndex = 0;
let isPlaying = false, isPaused = false;
let currentAudio = null, audioResolve = null;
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
function pauseMain() {
    if (!isPlaying) return;
    if (!isPaused) {
        isPaused = true;
        discardPreload();
        if (currentAudio) currentAudio.pause();
        notifyWake(); // sleepの経過計測をここで区切る
        updateStatus("一時停止中");
    } else {
        isPaused = false;
        if (currentAudio) {
            currentAudio.play().catch(error => {
                console.error("音声再開エラー:", error);
                stopMain();
            });
        }
        notifyResumed();
        updateStatus("再生中");
    }
    updateControlButtons();
}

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
        audio.src = audioUrl;
        currentAudio = audio;
        audio.playbackRate = playbackSpeed;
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
        audio.play().catch(finish);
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

// ===== Cloudflare保存データ =====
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

async function saveToCloud() {
    const button = el.saveButton;
    button.disabled = true;
    updateStatus("クラウドに保存中...");
    try {
        const payload = createSaveData();
        validateSaveData(payload);
        const response = await fetch(`${CLOUD_API_BASE}/api/save`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
        const responseText = await response.text();
        let result = {};
        try { result = responseText ? JSON.parse(responseText) : {}; } catch { result = {}; }
        if (!response.ok) {
            console.error("Cloudflare Worker response:", { status: response.status, body: responseText, payload });
            throw new Error(result.error || responseText || `保存に失敗しました (${response.status})`);
        }
        if (!result.id) throw new Error("保存IDが返されませんでした。");
        el.savedIdInput.value = result.id;
        updateStatus("保存が完了しました。");
        alert(`保存が完了しました。\n保存ID: ${result.id}\n有効期限は7日間です。`);
    } catch (error) {
        console.error(error);
        updateStatus("保存に失敗しました。");
        alert("クラウドへの保存に失敗しました。\n通信状態とCloudflare Workerの設定を確認してください。");
    } finally {
        button.disabled = false;
    }
}

async function copySaveId() {
    const input = el.savedIdInput;
    if (!input.value) { alert("先に保存を実行してください。"); return; }
    try {
        await navigator.clipboard.writeText(input.value);
        alert("保存IDをコピーしました。");
    } catch {
        input.select();
        document.execCommand("copy");
        alert("保存IDをコピーしました。");
    }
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

// ===== Cloudflareから読み込み =====
async function loadFromCloud() {
    if (isPlaying) { alert("再生中は読み込みできません。停止してから実行してください。"); return; }
    const id = el.loadIdInput.value.trim();
    if (!id) { alert("保存IDを入力してください。"); return; }
    const button = el.loadButton;
    if (button.disabled) return;
    button.disabled = true;
    updateStatus("クラウドから読み込み中...");
    try {
        const response = await fetch(`${CLOUD_API_BASE}/api/load/${encodeURIComponent(id)}`);
        if (response.status === 404) throw new Error("保存データが見つかりません。期限切れの可能性があります。");
        if (!response.ok) throw new Error(`読み込みに失敗しました (${response.status})`);
        const result = await response.json();
        const data = result.data ?? result;
        validateSaveData(data);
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
        el.savedIdInput.value = id;
        updateStatus("読み込みが完了しました。");
        alert("保存データを読み込みました。");
    } catch (error) {
        console.error(error);
        updateStatus("読み込みに失敗しました。");
        alert(error.message || "読み込みに失敗しました。");
    } finally {
        button.disabled = false;
    }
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
    try {
        if (currentIndex === 0 && el.playJokaCheckbox.checked) {
            updateStatus("序歌を再生中");
            await playAudioPromise("assets/naniwadu.mp3");
            if (!isPlaying) return;
            await waitUntilResumed();
            if (!isPlaying) return;
            updateStatus("次の歌への間合い");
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
            await playAudioPromise(getAudioPath(trackId));
            if (!isPlaying) break;
            await waitUntilResumed();
            if (!isPlaying) break;
            updateStatus("次の歌への間合い");
            startPreload(currentIndex + 1);
            await sleep(getIntervalMs());
            if (!isPlaying) break;
            currentIndex++;
        }
        if (isPlaying) {
            currentIndex = currentPlaylist.length;
            updateCounterDisplay();
            updateStatus("すべての読み上げが完了しました。");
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
    updateControlButtons();
    updateCounterDisplay();
}

function stopMain() {
    isPlaying = false;
    isPaused = false;
    discardPreload();
    if (currentAudio) {
        currentAudio.pause();
        currentAudio.currentTime = 0;
        currentAudio = null;
    }
    if (audioResolve) audioResolve();
    notifyResumed();
    notifyWake();
    currentIndex = 0;
    updateCounterDisplay();
    updateStatus("停止中");
    updateControlButtons();
}

// ===== イベントリスナー =====
el.intervalNext.addEventListener("input", updateIntervalDisplay);
el.playbackSpeed.addEventListener("input", updateSpeedDisplay);
el.saveButton.addEventListener("click", saveToCloud);
el.copyIdButton.addEventListener("click", copySaveId);
el.loadButton.addEventListener("click", loadFromCloud);
el.startButton.addEventListener("click", main);
el.pauseButton.addEventListener("click", pauseMain);
el.stopButton.addEventListener("click", stopMain);

document.addEventListener("keydown", event => {
    if (event.key === "Escape") {
        if (isPlaying) { event.preventDefault(); stopMain(); }
        return;
    }
    const isTyping = event.target instanceof HTMLElement && (
        event.target.isContentEditable ||
        ["INPUT", "TEXTAREA", "SELECT", "BUTTON"].includes(event.target.tagName)
    );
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
        currentIndex = 0;
        updateModeButtons();
        updateCounterDisplay();
    });
});

// ===== 起動 =====
setup();
