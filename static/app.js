let allRooms = [];
let currentDetailRoom = null;

// Recording studio state
let mediaStream = null;
let mediaRecorder = null;
let recordedChunks = [];
let recordedBlob = null;
let recStartTime = null;
let recTimerInterval = null;
let recordedChapters = [];
let lastDurationSec = 0;

// Inspection view state
let currentInspectVideos = { move_in: null, move_out: null };

const STATUS_LABELS = {
  vacant: "空室（内見可）",
  live: "LIVE内見中",
  negotiating: "商談中",
  occupied: "成約済",
};

const CATEGORY_LABELS = {
  entrance: "🚪 玄関",
  kitchen: "🍳 キッチン",
  sunlight: "☀️ 日当たり",
  noise: "🔇 騒音確認",
  damage: "🔍 キズ確認",
};

function showToast(message, isError = false) {
  const el = document.getElementById("toast");
  el.textContent = message;
  el.className = isError ? "toast error" : "toast";
  setTimeout(() => {
    el.className = "toast hidden";
  }, 4200);
}

async function apiFetch(url, options = {}) {
  const res = await fetch(url, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const errMsg = data?.error?.message || "エラーが発生しました。";
    const errCode = data?.error?.code ? `[${data.error.code}] ` : "";
    throw new Error(errCode + errMsg);
  }
  return data;
}

function switchView(viewName) {
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.view === viewName);
  });
  document.querySelectorAll(".view-section").forEach((sec) => {
    sec.classList.toggle("active", sec.id === `view-${viewName}`);
  });
  if (viewName === "list" || viewName === "admin") loadRooms();
  if (viewName === "inspect") loadInspectionView();
}

document.querySelectorAll(".tab-btn").forEach((btn) => {
  btn.addEventListener("click", () => switchView(btn.dataset.view));
});

function formatSec(sec) {
  const m = String(Math.floor(sec / 60)).padStart(2, "0");
  const s = String(sec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

async function loadRooms() {
  const status = document.getElementById("filter-status")?.value || "all";
  const keyword = document.getElementById("search-keyword")?.value || "";
  try {
    const params = new URLSearchParams({ status, keyword });
    const data = await apiFetch(`/api/rooms?${params.toString()}`);
    allRooms = data.rooms || [];
    renderRoomGrid(allRooms);
    populateRoomSelects(allRooms);
    renderAdminTable(allRooms);
  } catch (e) {
    showToast(e.message, true);
  }
}

function renderRoomGrid(rooms) {
  const grid = document.getElementById("room-grid");
  if (!rooms.length) {
    grid.innerHTML = `<p class="fallback-box">条件に一致する物件がありません。</p>`;
    return;
  }
  grid.innerHTML = rooms
    .map((r) => {
      const tourCount = (r.videos || []).filter((v) => v.video_type === "tour").length;
      return `
      <div class="room-card">
        <div>
          <span class="status-pill status-${r.status}">${STATUS_LABELS[r.status] || r.status}</span>
          <h3>${escapeHtml(r.title)}</h3>
          <p class="sub-text">${escapeHtml(r.address)} / 間取り: <strong>${escapeHtml(r.layout)}</strong></p>
          <div class="price">¥${Number(r.rent).toLocaleString()} <span style="font-size:0.8rem;color:#6b7280">/ 月</span></div>
          <p class="sub-text">内見録画: ${tourCount}本登録済み</p>
        </div>
        <div class="card-actions">
          <button class="btn primary" onclick="openRoomDetail(${r.id})">動画視聴・詳細</button>
          <button class="btn secondary" onclick="openStudioForRoom(${r.id})">録画する</button>
        </div>
      </div>`;
    })
    .join("");
}

function populateRoomSelects(rooms) {
  const opts = rooms.map((r) => `<option value="${r.id}">[ID:${r.id}] ${escapeHtml(r.title)}</option>`).join("");
  const recSel = document.getElementById("rec-room-select");
  const insSel = document.getElementById("inspect-room-select");
  if (recSel) recSel.innerHTML = opts;
  if (insSel) insSel.innerHTML = opts;
}

function renderAdminTable(rooms) {
  const tbody = document.getElementById("admin-room-tbody");
  if (!tbody) return;
  tbody.innerHTML = rooms
    .map(
      (r) => `
    <tr>
      <td>${r.id}</td>
      <td>${escapeHtml(r.title)}</td>
      <td>¥${Number(r.rent).toLocaleString()}</td>
      <td>${(r.videos || []).length}本</td>
      <td>
        <select onchange="changeRoomStatus(${r.id}, this.value)">
          <option value="vacant" ${r.status === "vacant" ? "selected" : ""}>空室</option>
          <option value="live" ${r.status === "live" ? "selected" : ""}>LIVE内見中</option>
          <option value="negotiating" ${r.status === "negotiating" ? "selected" : ""}>商談中</option>
          <option value="occupied" ${r.status === "occupied" ? "selected" : ""}>成約済</option>
        </select>
      </td>
    </tr>`
    )
    .join("");
}

async function createRoom(e) {
  e.preventDefault();
  try {
    await apiFetch("/api/rooms", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        title: document.getElementById("new-title").value,
        address: document.getElementById("new-address").value,
        rent: Number(document.getElementById("new-rent").value),
        layout: document.getElementById("new-layout").value,
      }),
    });
    e.target.reset();
    showToast("新しい空き部屋を登録しました！");
    loadRooms();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function changeRoomStatus(roomId, status) {
  try {
    await apiFetch(`/api/rooms/${roomId}/status`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ status }),
    });
    showToast("ステータスを更新しました。");
    loadRooms();
  } catch (err) {
    showToast(err.message, true);
  }
}

async function openRoomDetail(roomId) {
  try {
    const data = await apiFetch(`/api/rooms/${roomId}`);
    currentDetailRoom = data.room;
    document.getElementById("detail-title").textContent = currentDetailRoom.title;
    document.getElementById("detail-meta").innerHTML = `
      <span class="status-pill status-${currentDetailRoom.status}">${STATUS_LABELS[currentDetailRoom.status]}</span>
      <span> 所在地: ${escapeHtml(currentDetailRoom.address)} | 家賃: ¥${Number(currentDetailRoom.rent).toLocaleString()} | 間取り: ${escapeHtml(currentDetailRoom.layout)}</span>
    `;

    const select = document.getElementById("detail-video-select");
    const videos = currentDetailRoom.videos || [];
    if (!videos.length) {
      select.innerHTML = `<option value="">動画未登録</option>`;
      document.getElementById("detail-player").classList.add("hidden");
      document.getElementById("player-fallback").classList.remove("hidden");
      document.getElementById("chapter-buttons").innerHTML = "";
      document.getElementById("chapter-memo-list").innerHTML = "";
    } else {
      select.innerHTML = videos
        .map((v, idx) => `<option value="${idx}">[${v.video_type}] 録画日時: ${v.recorded_at.slice(0, 16).replace("T", " ")}</option>`)
        .join("");
      onSelectDetailVideo();
    }
    switchView("detail");
  } catch (err) {
    showToast(err.message, true);
  }
}

function onSelectDetailVideo() {
  const idx = Number(document.getElementById("detail-video-select").value);
  const video = currentDetailRoom?.videos?.[idx];
  const player = document.getElementById("detail-player");
  const fallback = document.getElementById("player-fallback");

  if (!video) {
    player.classList.add("hidden");
    fallback.classList.remove("hidden");
    return;
  }
  fallback.classList.add("hidden");
  player.classList.remove("hidden");
  player.src = video.video_url;

  const chipsEl = document.getElementById("chapter-buttons");
  const memoListEl = document.getElementById("chapter-memo-list");
  const chapters = video.chapters || [];

  if (!chapters.length) {
    chipsEl.innerHTML = `<span class="sub-text">チャプターは登録されていません。</span>`;
    memoListEl.innerHTML = "";
    return;
  }

  chipsEl.innerHTML = chapters
    .map(
      (c) =>
        `<button type="button" class="chip-btn" onclick="jumpToChapter(${c.timestamp_sec})">${formatSec(c.timestamp_sec)} ${CATEGORY_LABELS[c.category] || c.category}</button>`
    )
    .join("");

  memoListEl.innerHTML = chapters
    .map(
      (c) => `
      <li>
        <span><strong>[${formatSec(c.timestamp_sec)}] ${CATEGORY_LABELS[c.category] || c.category}</strong>：${escapeHtml(c.memo || "メモなし")}</span>
        <button type="button" class="btn secondary" style="padding:3px 8px;font-size:0.78rem" onclick="jumpToChapter(${c.timestamp_sec})">再生</button>
      </li>`
    )
    .join("");
}

function jumpToChapter(sec) {
  const player = document.getElementById("detail-player");
  player.currentTime = sec;
  player.play();
}

async function submitReservation(e) {
  e.preventDefault();
  if (!currentDetailRoom) return;
  try {
    const res = await apiFetch(`/api/rooms/${currentDetailRoom.id}/reservations`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        guest_name: document.getElementById("res-name").value,
        guest_email: document.getElementById("res-email").value,
        preferred_date: document.getElementById("res-date").value,
      }),
    });
    e.target.reset();
    showToast(res.message);
  } catch (err) {
    showToast(err.message, true);
  }
}

function openStudioForRoom(roomId) {
  switchView("record");
  document.getElementById("rec-room-select").value = String(roomId);
}

// SCR-05: Camera & MediaRecorder
async function initCamera() {
  const errGuide = document.getElementById("camera-error-guide");
  try {
    mediaStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
    const preview = document.getElementById("camera-preview");
    preview.srcObject = mediaStream;
    errGuide.classList.add("hidden");
    document.getElementById("btn-rec-start").disabled = false;
    showToast("カメラ・マイクの準備が完了しました。");
  } catch (err) {
    errGuide.classList.remove("hidden");
    showToast("[ERR_VIDEO_001] カメラ・マイクの権限が許可されていません。", true);
  }
}

function startRecording() {
  if (!mediaStream) return;
  recordedChunks = [];
  recordedBlob = null;
  recordedChapters = [];
  renderRecordedChapters();

  const options = MediaRecorder.isTypeSupported("video/webm;codecs=vp8,opus")
    ? { mimeType: "video/webm;codecs=vp8,opus" }
    : {};
  mediaRecorder = new MediaRecorder(mediaStream, options);

  mediaRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) recordedChunks.push(e.data);
  };

  mediaRecorder.onstop = () => {
    recordedBlob = new Blob(recordedChunks, { type: "video/webm" });
    document.getElementById("btn-upload").disabled = false;
    document.getElementById("upload-status").textContent = `録画完了（サイズ: ${(recordedBlob.size / 1024 / 1024).toFixed(2)} MB）。保存ボタンを押して公開できます。`;
  };

  mediaRecorder.start(500);
  recStartTime = Date.now();
  document.getElementById("rec-indicator").classList.remove("hidden");
  document.getElementById("btn-rec-start").disabled = true;
  document.getElementById("btn-rec-stop").disabled = false;
  document.getElementById("btn-upload").disabled = true;

  recTimerInterval = setInterval(() => {
    const elapsed = Math.floor((Date.now() - recStartTime) / 1000);
    lastDurationSec = elapsed;
    document.getElementById("rec-timer").textContent = formatSec(elapsed);
    // Max 10 min (600s) auto stop per ERR_VIDEO_002
    if (elapsed >= 600) {
      stopRecording();
      showToast("[ERR_VIDEO_002] 上限時間に達したため録画を自動停止しました。", true);
    }
  }, 500);
}

function stopRecording() {
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    mediaRecorder.stop();
  }
  clearInterval(recTimerInterval);
  document.getElementById("rec-indicator").classList.add("hidden");
  document.getElementById("btn-rec-start").disabled = false;
  document.getElementById("btn-rec-stop").disabled = true;
}

function addChapter(category, defaultLabel) {
  if (!mediaRecorder || mediaRecorder.state !== "recording") {
    showToast("[ERR_CHAP_002] 録画開始後にチャプターを打刻できます。", true);
    return;
  }
  const sec = Math.floor((Date.now() - recStartTime) / 1000);
  const memoInput = document.getElementById("chap-memo-input");
  const memo = memoInput.value.trim() || defaultLabel;
  recordedChapters.push({ timestamp_sec: sec, category, memo });
  memoInput.value = "";
  renderRecordedChapters();
  showToast(`${formatSec(sec)} に「${defaultLabel}」を打刻しました。`);
}

function renderRecordedChapters() {
  document.getElementById("chap-count").textContent = recordedChapters.length;
  const ul = document.getElementById("recorded-chapters");
  ul.innerHTML = recordedChapters
    .map((c) => `<li><span><strong>[${formatSec(c.timestamp_sec)}] ${CATEGORY_LABELS[c.category]}</strong>：${escapeHtml(c.memo)}</span></li>`)
    .join("");
}

async function uploadRecordedVideo() {
  if (!recordedBlob) return;
  const roomId = document.getElementById("rec-room-select").value;
  const videoType = document.getElementById("rec-video-type").value;
  const btn = document.getElementById("btn-upload");
  btn.disabled = true;
  document.getElementById("upload-status").textContent = "アップロード中...";

  try {
    const fd = new FormData();
    fd.append("video_file", recordedBlob, "capture.webm");
    fd.append("video_type", videoType);
    fd.append("duration_sec", String(lastDurationSec));
    fd.append("chapters_json", JSON.stringify(recordedChapters));

    await apiFetch(`/api/rooms/${roomId}/videos`, {
      method: "POST",
      body: fd,
    });
    showToast("録画動画とチャプターをサーバーに保存しました！");
    document.getElementById("upload-status").textContent = "保存完了！物件詳細画面から視聴できます。";
    await loadRooms();
  } catch (err) {
    // Keep Blob in memory for retry per ERR_VIDEO_004
    btn.disabled = false;
    document.getElementById("upload-status").textContent = "送信失敗：データは保持されています。再度ボタンを押してください。";
    showToast(err.message, true);
  }
}

// SCR-06: Inspection Compare View
async function loadInspectionView() {
  const roomId = document.getElementById("inspect-room-select")?.value;
  if (!roomId) return;
  try {
    const data = await apiFetch(`/api/rooms/${roomId}`);
    const videos = data.room.videos || [];
    const moveIn = videos.find((v) => v.video_type === "move_in") || null;
    const moveOut = videos.find((v) => v.video_type === "move_out") || null;
    currentInspectVideos = { move_in: moveIn, move_out: moveOut };

    setupInspectCard("move-in", moveIn);
    setupInspectCard("move-out", moveOut);
  } catch (err) {
    showToast(err.message, true);
  }
}

function setupInspectCard(prefix, video) {
  const player = document.getElementById(`player-${prefix}`);
  const empty = document.getElementById(`${prefix}-empty`);
  const badge = document.getElementById(`${prefix}-lock-badge`);
  const lockBtn = document.getElementById(`btn-lock-${prefix}`);

  if (!video) {
    player.classList.add("hidden");
    empty.classList.remove("hidden");
    badge.textContent = "未登録";
    lockBtn.classList.add("hidden");
    return;
  }

  empty.classList.add("hidden");
  player.classList.remove("hidden");
  player.src = video.video_url;

  if (video.is_locked) {
    badge.textContent = "双方同意・ロック済";
    lockBtn.classList.add("hidden");
  } else {
    badge.textContent = "未確定（ロック可能）";
    lockBtn.classList.remove("hidden");
  }
}

async function lockVideo(type) {
  const video = currentInspectVideos[type];
  if (!video) return;
  try {
    await apiFetch(`/api/videos/${video.id}/lock`, { method: "POST" });
    showToast("原状回復動画をロック確定しました（以後の改ざん・上書き不可）。");
    loadInspectionView();
  } catch (err) {
    showToast(err.message, true);
  }
}

function escapeHtml(str) {
  return String(str)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Initial boot
loadRooms();
