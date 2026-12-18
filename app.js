const VAPID_PUBLIC_KEY = "BF-PZWsOp0ourzps0aSmbg1KpuAbUhfj9Qm_UbjBXEB6_idRjN7XeTPbEKig4re-_EcZ-jaPzIoq7jY6jFJwcdM";

const POT_MULTIPLIERS = {
  mini: 0.7,
  small: 0.85,
  medium: 1.0,
  large: 1.25,
  huge: 1.5
};

const POT_LABELS = {
  mini: "Mini",
  small: "Small",
  medium: "Medium",
  large: "Large",
  huge: "Huge"
};

let db = {
  settings: { winter_mode: false, winter_multiplier: 1.4, global_keep_damp: false },
  subscriptions: [],
  plants: []
};
let fileSha = null;
let currentTab = "overdue";
let activeDetailId = null;

// --- Date & Season Helpers ---
function todayStr() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().split("T")[0];
}

function isGrowingSeason(dateStr = todayStr()) {
  const month = parseInt(dateStr.split("-")[1], 10);
  return month >= 3 && month <= 9;
}

function nextSpringDate(dateStr = todayStr()) {
  const [y, m] = dateStr.split("-").map(Number);
  const targetYear = m >= 10 ? y + 1 : y;
  return `${targetYear}-03-01`;
}

function addDays(dateStr, days) {
  const [y, m, d] = dateStr.split("-").map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + Math.round(days));
  return dt.toISOString().split("T")[0];
}

function diffDays(fromStr, toStr) {
  const a = Date.parse(fromStr + "T00:00:00Z");
  const b = Date.parse(toStr + "T00:00:00Z");
  return Math.round((b - a) / 86400000);
}

function isKeptDamp(plant) {
  return !!(db.settings.global_keep_damp || (plant && plant.keep_damp));
}

function effectiveInterval(baseDays, potSize = "medium", plant = null) {
  const potMult = POT_MULTIPLIERS[potSize] || 1.0;
  const winterMult = db.settings.winter_mode ? (db.settings.winter_multiplier || 1.4) : 1.0;
  const dampMult = (plant && isKeptDamp(plant)) ? 0.6 : 1.0;
  return Math.max(1, Math.round(baseDays * potMult * winterMult * dampMult));
}

function recalculateAllDueDates() {
  db.plants.forEach(p => {
    if (p.last_watered && p.watering_interval_days) {
      p.next_water_due = addDays(
        p.last_watered,
        effectiveInterval(p.watering_interval_days, p.pot_size || "medium", p)
      );
    }
  });
}

// --- GitHub Storage & Image Helpers ---
function getConfig() {
  return {
    owner: localStorage.getItem("gh_owner") || "",
    repo: localStorage.getItem("gh_repo") || "",
    token: localStorage.getItem("gh_token") || ""
  };
}

function photoUrl(path) {
  if (!path) return "";
  if (path.startsWith("http") || path.startsWith("data:")) return path;
  const { owner, repo } = getConfig();
  return `https://raw.githubusercontent.com/${owner}/${repo}/main/${path}`;
}

function setStatus(msg) {
  document.getElementById("statusText").textContent = msg;
}

function compressImage(file, maxWidth = 900, quality = 0.78) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        const scale = Math.min(1, maxWidth / img.width);
        const canvas = document.createElement("canvas");
        canvas.width = Math.round(img.width * scale);
        canvas.height = Math.round(img.height * scale);
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        const dataUrl = canvas.toDataURL("image/jpeg", quality);
        resolve(dataUrl.split(",")[1]);
      };
      img.onerror = reject;
      img.src = e.target.result;
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

async function uploadPhotoToGitHub(file, plantId) {
  const { owner, repo, token } = getConfig();
  setStatus("Compressing & uploading photo...");
  const base64Content = await compressImage(file);
  const path = `photos/${plantId}-${Date.now()}.jpg`;

  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${path}`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      message: `Add photo ${path}`,
      content: base64Content
    })
  });

  if (!res.ok) throw new Error("Photo upload failed");
  return path;
}

async function deletePhotoFromGitHub(path) {
  if (!path || path.startsWith("http")) return;
  const { owner, repo, token } = getConfig();
  try {
    const metaRes = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${path}`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json" }
    });
    if (!metaRes.ok) return;
    const meta = await metaRes.json();
    await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/${path}`, {
      method: "DELETE",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ message: `Delete ${path}`, sha: meta.sha })
    });
  } catch (e) {
    console.warn("Could not delete remote image:", e);
  }
}

async function loadPlants() {
  const { owner, repo, token } = getConfig();
  if (!owner || !repo || !token) {
    document.getElementById("setupPanel").classList.remove("hidden");
    setStatus("Tap ⚙️ to connect GitHub");
    return;
  }

  setStatus("Syncing with GitHub...");
  try {
    const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/plants.json?t=${Date.now()}`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json"
      }
    });
    if (!res.ok) throw new Error(`GitHub error (${res.status})`);
    const data = await res.json();
    fileSha = data.sha;
    const decoded = decodeURIComponent(escape(atob(data.content.replace(/\n/g, ""))));
    db = JSON.parse(decoded);
    if (!db.settings) db.settings = { winter_mode: false, winter_multiplier: 1.4, global_keep_damp: false };
    if (typeof db.settings.global_keep_damp === "undefined") db.settings.global_keep_damp = false;
    if (!db.subscriptions) db.subscriptions = [];
    if (!db.plants) db.plants = [];

    setStatus(`Synced • ${db.plants.length} plant${db.plants.length === 1 ? "" : "s"}`);
    render();
    if (activeDetailId) openDetailModal(activeDetailId);
  } catch (err) {
    console.error(err);
    setStatus("Sync failed — check ⚙️ settings");
    document.getElementById("setupPanel").classList.remove("hidden");
  }
}

async function savePlants(commitMessage = "Update plant care") {
  const { owner, repo, token } = getConfig();
  setStatus("Saving...");
  const jsonStr = JSON.stringify(db, null, 2);
  const encoded = btoa(unescape(encodeURIComponent(jsonStr)));

  const res = await fetch(`https://api.github.com/repos/${owner}/${repo}/contents/plants.json`, {
    method: "PUT",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      message: commitMessage,
      content: encoded,
      sha: fileSha
    })
  });

  if (!res.ok) {
    alert("Could not save to GitHub. Check your token permissions.");
    setStatus("Save failed");
    return;
  }
  const result = await res.json();
  fileSha = result.content.sha;
  setStatus(`Saved • ${db.plants.length} plant${db.plants.length === 1 ? "" : "s"}`);
  render();
  if (activeDetailId && !document.getElementById("detailModal").classList.contains("hidden")) {
    openDetailModal(activeDetailId);
  }
}

// --- Core Care Actions ---
async function markWatered(id) {
  const plant = db.plants.find(p => p.id === id);
  if (!plant) return;
  const today = todayStr();
  plant.last_watered = today;
  plant.next_water_due = addDays(today, effectiveInterval(plant.watering_interval_days, plant.pot_size || "medium", plant));
  await savePlants(`Watered ${plant.name}`);
}

async function snoozeDamp(id) {
  const plant = db.plants.find(p => p.id === id);
  if (!plant) return;
  const base = plant.next_water_due < todayStr() ? todayStr() : plant.next_water_due;
  plant.next_water_due = addDays(base, isKeptDamp(plant) ? 1 : 2);
  await savePlants(`Snoozed ${plant.name}`);
}

async function markFertilized(id) {
  const plant = db.plants.find(p => p.id === id);
  if (!plant || !plant.fertilizer) return;
  const today = todayStr();
  plant.fertilizer.last_fed = today;
  const rawNext = addDays(today, plant.fertilizer.interval_days);
  plant.fertilizer.next_due = (!plant.fertilizer.year_round && !isGrowingSeason(rawNext))
    ? nextSpringDate(rawNext)
    : rawNext;
  await savePlants(`Fertilized ${plant.name}`);
}

async function completePestRound(id) {
  const plant = db.plants.find(p => p.id === id);
  if (!plant || !plant.pest_treatment) return;
  const pt = plant.pest_treatment;
  const isOneOff = !!pt.one_off || pt.rounds_total <= 1;
  pt.rounds_completed = (pt.rounds_completed || 0) + 1;

  if (isOneOff || pt.rounds_completed >= pt.rounds_total) {
    pt.active = false;
    const summary = isOneOff
      ? `[${todayStr()}] Completed one-off ${pt.treatment_name}.`
      : `[${todayStr()}] Completed ${pt.rounds_total}x ${pt.treatment_name}.`;
    plant.notes = `${plant.notes ? plant.notes + "\n" : ""}${summary}`;
  } else {
    pt.next_due = addDays(todayStr(), pt.interval_days);
  }
  await savePlants(`Pest treatment logged for ${plant.name}`);
}

// --- Admin Panel (Global Settings + Bulk Treatments) ---
function openAdminModal() {
  document.getElementById("globalWinterToggle").checked = !!db.settings.winter_mode;
  document.getElementById("globalDampToggle").checked = !!db.settings.global_keep_damp;
  document.getElementById("bulkOneOff").checked = false;
  document.getElementById("bulkRepeatFields").classList.remove("hidden");

  const listEl = document.getElementById("bulkPlantList");
  if (db.plants.length === 0) {
    listEl.innerHTML = `<p class="small" style="padding:8px 0;">No plants added yet.</p>`;
  } else {
    listEl.innerHTML = db.plants.map(p => {
      const currTreat = p.pest_treatment?.active ? ` • 🪲 ${p.pest_treatment.treatment_name}` : "";
      return `
        <label class="bulk-item">
          <input type="checkbox" class="bulk-plant-check" value="${p.id}" checked />
          <div>${p.name} <span>(${p.location}${currTreat})</span></div>
        </label>
      `;
    }).join("");
  }
  document.getElementById("adminModal").classList.remove("hidden");
}

document.getElementById("adminBtn").addEventListener("click", openAdminModal);
document.getElementById("closeAdminBtn").addEventListener("click", () => {
  document.getElementById("adminModal").classList.add("hidden");
});

document.getElementById("globalWinterToggle").addEventListener("change", async (e) => {
  db.settings.winter_mode = e.target.checked;
  recalculateAllDueDates();
  await savePlants(`Winter mode ${db.settings.winter_mode ? "ON" : "OFF"}`);
});

document.getElementById("globalDampToggle").addEventListener("change", async (e) => {
  db.settings.global_keep_damp = e.target.checked;
  recalculateAllDueDates();
  await savePlants(`Global keep damp ${db.settings.global_keep_damp ? "ON" : "OFF"}`);
});

document.getElementById("bulkOneOff").addEventListener("change", (e) => {
  document.getElementById("bulkRepeatFields").classList.toggle("hidden", e.target.checked);
});

document.getElementById("bulkSelectAllBtn").addEventListener("click", () => {
  document.querySelectorAll(".bulk-plant-check").forEach(cb => cb.checked = true);
});
document.getElementById("bulkSelectNoneBtn").addEventListener("click", () => {
  document.querySelectorAll(".bulk-plant-check").forEach(cb => cb.checked = false);
});

document.getElementById("applyBulkTreatBtn").addEventListener("click", async () => {
  const selectedIds = [...document.querySelectorAll(".bulk-plant-check:checked")].map(cb => cb.value);
  if (selectedIds.length === 0) {
    alert("Select at least one plant first.");
    return;
  }
  const name = document.getElementById("bulkTreatName").value.trim() || "Fungus gnat treatment";
  const oneOff = document.getElementById("bulkOneOff").checked;
  const interval = oneOff ? 0 : (parseInt(document.getElementById("bulkTreatInterval").value, 10) || 7);
  const total = oneOff ? 1 : (parseInt(document.getElementById("bulkTreatTotal").value, 10) || 2);
  const startToday = document.getElementById("bulkStartToday").checked;
  const nextDue = (startToday || oneOff) ? todayStr() : addDays(todayStr(), interval);

  db.plants.forEach(p => {
    if (selectedIds.includes(p.id)) {
      p.pest_treatment = {
        active: true,
        one_off: oneOff,
        treatment_name: name,
        interval_days: interval,
        rounds_total: total,
        rounds_completed: 0,
        next_due: nextDue
      };
    }
  });

  document.getElementById("adminModal").classList.add("hidden");
  await savePlants(`Applied bulk treatment "${name}" to ${selectedIds.length} plant(s)`);
});

document.getElementById("clearBulkTreatBtn").addEventListener("click", async () => {
  const selectedIds = [...document.querySelectorAll(".bulk-plant-check:checked")].map(cb => cb.value);
  if (selectedIds.length === 0) {
    alert("Select at least one plant to clear.");
    return;
  }
  if (!confirm(`Clear active pest treatments from ${selectedIds.length} plant(s)?`)) return;

  db.plants.forEach(p => {
    if (selectedIds.includes(p.id)) {
      p.pest_treatment = { active: false };
    }
  });

  document.getElementById("adminModal").classList.add("hidden");
  await savePlants(`Cleared pest treatments from ${selectedIds.length} plant(s)`);
});

// --- Compact List Rendering ---
function render() {
  const today = todayStr();
  const inSeason = isGrowingSeason(today);
  const search = document.getElementById("searchInput").value.trim().toLowerCase();
  const room = document.getElementById("roomFilter").value;

  const rooms = [...new Set(db.plants.map(p => p.location).filter(Boolean))].sort();
  const roomSelect = document.getElementById("roomFilter");
  roomSelect.innerHTML = `<option value="ALL">All Rooms (${db.plants.length})</option>` +
    rooms.map(r => `<option value="${r}" ${r === room ? "selected" : ""}>${r}</option>`).join("");

  const matching = db.plants.filter(p => {
    if (room !== "ALL" && p.location !== room) return false;
    if (search) {
      const hay = `${p.name} ${p.location} ${p.light} ${p.care_info} ${p.notes}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  const overdue = [];
  const due = [];
  const watered = [];

  matching.forEach(p => {
    const delta = diffDays(today, p.next_water_due);
    if (delta < 0) overdue.push(p);
    else if (delta === 0) due.push(p);
    else watered.push(p);
  });

  overdue.sort((a, b) => a.next_water_due.localeCompare(b.next_water_due));
  watered.sort((a, b) => a.next_water_due.localeCompare(b.next_water_due));

  document.getElementById("countOverdue").textContent = overdue.length;
  document.getElementById("countDue").textContent = due.length;
  document.getElementById("countWatered").textContent = watered.length;

  const activeList = currentTab === "overdue" ? overdue : currentTab === "due" ? due : watered;
  const listEl = document.getElementById("plantList");

  if (activeList.length === 0) {
    listEl.innerHTML = `<div class="empty-state">No plants in <strong>${currentTab.toUpperCase()}</strong> right now 🌱</div>`;
    return;
  }

  listEl.innerHTML = activeList.map(p => {
    const delta = diffDays(today, p.next_water_due);
    let dueLabel = "";
    let dueClass = "due-ok";
    if (delta < 0) {
      dueLabel = `${Math.abs(delta)}d overdue`;
      dueClass = "due-overdue";
    } else if (delta === 0) {
      dueLabel = "Water today";
      dueClass = "due-today";
    } else {
      dueLabel = `In ${delta}d`;
    }

    const thumbHtml = p.cover_photo
      ? `<img class="thumb" src="${photoUrl(p.cover_photo)}" alt="${p.name}" />`
      : `<div class="thumb">🌿</div>`;

    const fertDue = p.fertilizer?.active && (p.fertilizer.year_round || inSeason) && p.fertilizer.next_due <= today;
    const pestDue = p.pest_treatment?.active && p.pest_treatment.next_due <= today;
    const galleryCount = (p.gallery || []).length;
    const potText = p.pot_size ? POT_LABELS[p.pot_size] : "";
    const dampNow = isKeptDamp(p);

    return `
      <article class="card">
        <div class="compact-row" onclick="openDetailModal('${p.id}')">
          ${thumbHtml}
          <div class="compact-main">
            <div class="plant-title">${p.name}</div>
            <div class="sub-tags">
              <span class="room-tag">📍 ${p.location}</span>
              ${dampNow ? `<span class="mini-pill damp-pill">💦 Keep damp</span>` : ""}
              ${potText ? `<span class="mini-pill">🪴 ${potText}</span>` : ""}
              ${fertDue ? `<span class="mini-pill" style="background:#eafaf1;color:#1e8449;">🧪 Feed due</span>` : ""}
              ${pestDue ? `<span class="mini-pill" style="background:#f5eef8;color:#7d3c98;">🪲 Pest due</span>` : ""}
              ${galleryCount > 0 ? `<span class="mini-pill">📸 ${galleryCount}</span>` : ""}
            </div>
          </div>
          <span class="due-pill ${dueClass}">${dueLabel}</span>
        </div>

        <div class="compact-actions">
          <button class="primary-btn" onclick="markWatered('${p.id}')">💧 Watered</button>
          ${delta <= 0 ? `<button class="secondary-btn" onclick="snoozeDamp('${p.id}')">${dampNow ? "Check +1d" : "Damp +2d"}</button>` : ""}
          <button class="secondary-btn" onclick="openEditModal('${p.id}')">Edit</button>
        </div>
      </article>
    `;
  }).join("");
}

// --- Detail Modal & Growth Gallery ---
function openDetailModal(id) {
  const p = db.plants.find(x => x.id === id);
  if (!p) return;
  activeDetailId = id;

  const today = todayStr();
  const inSeason = isGrowingSeason(today);
  const delta = diffDays(today, p.next_water_due);
  const potSize = p.pot_size || "medium";
  const dampNow = isKeptDamp(p);

  document.getElementById("detailName").textContent = p.name;
  document.getElementById("detailRoom").textContent = `📍 ${p.location}`;

  const heroWrap = document.getElementById("detailHeroWrap");
  const heroImg = document.getElementById("detailHeroImg");
  if (p.cover_photo) {
    heroImg.src = photoUrl(p.cover_photo);
    heroWrap.classList.remove("hidden");
  } else {
    heroWrap.classList.add("hidden");
  }

  const statusText = delta < 0
    ? `${Math.abs(delta)} day(s) overdue (due ${p.next_water_due})`
    : delta === 0
    ? "Due today"
    : `Due in ${delta} day(s) (${p.next_water_due})`;

  document.getElementById("detailInfo").innerHTML = `
    <div><strong>💧 Watering:</strong> ${statusText} • Adjusted every ${effectiveInterval(p.watering_interval_days, potSize, p)}d (Base: ${p.watering_interval_days}d, Last: ${p.last_watered})</div>
    <div><strong>🪴 Pot Size:</strong> ${POT_LABELS[potSize] || "Medium"}${dampNow ? ` • <strong>💦 Keep soil damp${db.settings.global_keep_damp && !p.keep_damp ? " (Global)" : ""}!</strong>` : ""}</div>
    <div><strong>☀️ Light:</strong> ${p.light || "Not set"}</div>
    ${p.care_info ? `<div><strong>🌱 Care:</strong> ${p.care_info}</div>` : ""}
    ${p.notes ? `<div><strong>📝 Notes:</strong> ${p.notes}</div>` : ""}
  `;

  let bannersHtml = "";
  if (p.fertilizer && p.fertilizer.active) {
    const f = p.fertilizer;
    if (!f.year_round && !inSeason) {
      bannersHtml += `
        <div class="fert-banner" style="opacity:0.78;">
          <div><strong>🧪 Fertilizer:</strong> Paused until March (Spring/Summer only)<br/><span>Every ${f.interval_days}d${f.type ? ` • ${f.type}` : ""}</span></div>
        </div>`;
    } else {
      const fDelta = diffDays(today, f.next_due);
      const fStatus = fDelta < 0 ? `${Math.abs(fDelta)}d overdue` : fDelta === 0 ? "Due today" : `In ${fDelta}d`;
      bannersHtml += `
        <div class="fert-banner">
          <div><strong>🧪 Feed (${fStatus})</strong>${f.type ? `: ${f.type}` : ""}<br/><span>Every ${f.interval_days}d • Last: ${f.last_fed}</span></div>
          <button class="fert-btn" onclick="markFertilized('${p.id}')">Fed</button>
        </div>`;
    }
  }

  if (p.pest_treatment && p.pest_treatment.active) {
    const pt = p.pest_treatment;
    const isOneOff = !!pt.one_off || pt.rounds_total <= 1;
    const pDelta = diffDays(today, pt.next_due);
    const pStatus = pDelta < 0 ? `${Math.abs(pDelta)}d overdue` : pDelta === 0 ? "Due today" : `Due in ${pDelta}d`;
    const roundLabel = isOneOff ? "One-off" : `Round ${pt.rounds_completed + 1}/${pt.rounds_total}`;
    const btnLabel = isOneOff ? "Mark Done" : "Done Round";
    bannersHtml += `
      <div class="pest-banner">
        <div><strong>🪲 ${pt.treatment_name}</strong> (${roundLabel})<br/><span>Due: ${pStatus} (${pt.next_due})</span></div>
        <button class="small-btn" onclick="completePestRound('${p.id}')">${btnLabel}</button>
      </div>`;
  }
  document.getElementById("detailBanners").innerHTML = bannersHtml;

  const gallery = p.gallery || [];
  const strip = document.getElementById("galleryStrip");
  if (gallery.length === 0) {
    strip.innerHTML = `<p class="small">No growth photos yet. Tap <strong>+ Add Photo</strong> to start a timeline!</p>`;
  } else {
    strip.innerHTML = [...gallery].reverse().map((item, revIdx) => {
      const realIdx = gallery.length - 1 - revIdx;
      const isCover = p.cover_photo === item.path;
      return `
        <div class="gallery-item">
          <img src="${photoUrl(item.path)}" alt="Growth ${item.date}" />
          <div class="gallery-meta">
            <div class="gallery-date">${item.date} ${isCover ? "⭐" : ""}</div>
            ${item.caption ? `<div class="gallery-cap">${item.caption}</div>` : ""}
            <div class="gallery-btns">
              ${!isCover ? `<button class="cover-chip" onclick="setCoverPhoto('${p.id}', ${realIdx})">Set Cover</button>` : ""}
              <button class="del-chip" onclick="deleteGalleryPhoto('${p.id}', ${realIdx})">Delete</button>
            </div>
          </div>
        </div>
      `;
    }).join("");
  }

  document.getElementById("detailSnoozeBtn").classList.toggle("hidden", delta > 0);
  document.getElementById("detailModal").classList.remove("hidden");
}

document.getElementById("growthFileInput").addEventListener("change", async (e) => {
  const file = e.target.files[0];
  if (!file || !activeDetailId) return;
  const plant = db.plants.find(p => p.id === activeDetailId);
  if (!plant) return;

  try {
    const path = await uploadPhotoToGitHub(file, plant.id);
    if (!plant.gallery) plant.gallery = [];
    const caption = document.getElementById("growthCaptionInput").value.trim();
    plant.gallery.push({ date: todayStr(), path, caption });
    if (!plant.cover_photo) plant.cover_photo = path;
    document.getElementById("growthCaptionInput").value = "";
    e.target.value = "";
    await savePlants(`Add growth photo for ${plant.name}`);
  } catch (err) {
    alert("Could not upload photo. Check your connection.");
    setStatus("Upload failed");
  }
});

async function setCoverPhoto(plantId, idx) {
  const plant = db.plants.find(p => p.id === plantId);
  if (!plant || !plant.gallery?.[idx]) return;
  plant.cover_photo = plant.gallery[idx].path;
  await savePlants(`Update cover photo for ${plant.name}`);
}

async function deleteGalleryPhoto(plantId, idx) {
  const plant = db.plants.find(p => p.id === plantId);
  if (!plant || !plant.gallery?.[idx]) return;
  if (!confirm("Delete this photo?")) return;
  const [removed] = plant.gallery.splice(idx, 1);
  if (plant.cover_photo === removed.path) {
    plant.cover_photo = plant.gallery.length > 0 ? plant.gallery[plant.gallery.length - 1].path : "";
  }
  await deletePhotoFromGitHub(removed.path);
  await savePlants(`Delete photo for ${plant.name}`);
}

// --- Add / Edit Modal & Form Handling ---
function openAddModal() {
  document.getElementById("modalTitle").textContent = "Add New Plant";
  document.getElementById("plantForm").reset();
  document.getElementById("plantId").value = "";
  document.getElementById("plantPotSize").value = "medium";
  document.getElementById("plantKeepDamp").checked = false;
  document.getElementById("plantLastWatered").value = todayStr();
  document.getElementById("fertLastFed").value = todayStr();
  document.getElementById("fertYearRound").checked = false;
  document.getElementById("fertFields").classList.add("hidden");
  document.getElementById("pestFields").classList.add("hidden");
  document.getElementById("pestOneOff").checked = false;
  document.getElementById("pestRepeatFields").classList.remove("hidden");
  document.getElementById("deletePlantBtn").classList.add("hidden");
  document.getElementById("plantModal").classList.remove("hidden");
}

function openEditModal(id) {
  const p = db.plants.find(x => x.id === id);
  if (!p) return;
  document.getElementById("detailModal").classList.add("hidden");
  document.getElementById("modalTitle").textContent = "Edit Plant";
  document.getElementById("plantForm").reset();
  document.getElementById("plantId").value = p.id;
  document.getElementById("plantName").value = p.name;
  document.getElementById("plantLocation").value = p.location;
  document.getElementById("plantInterval").value = p.watering_interval_days;
  document.getElementById("plantPotSize").value = p.pot_size || "medium";
  document.getElementById("plantKeepDamp").checked = !!p.keep_damp;
  document.getElementById("plantLight").value = p.light || "";
  document.getElementById("plantLastWatered").value = p.last_watered;
  document.getElementById("plantCare").value = p.care_info || "";
  document.getElementById("plantNotes").value = p.notes || "";

  const hasFert = p.fertilizer && p.fertilizer.active;
  document.getElementById("fertActive").checked = !!hasFert;
  document.getElementById("fertFields").classList.toggle("hidden", !hasFert);
  document.getElementById("fertInterval").value = p.fertilizer?.interval_days || 28;
  document.getElementById("fertLastFed").value = p.fertilizer?.last_fed || todayStr();
  document.getElementById("fertType").value = p.fertilizer?.type || "";
  document.getElementById("fertYearRound").checked = !!p.fertilizer?.year_round;

  const hasPest = p.pest_treatment && p.pest_treatment.active;
  const isOneOff = !!(p.pest_treatment && (p.pest_treatment.one_off || p.pest_treatment.rounds_total <= 1));
  document.getElementById("pestActive").checked = !!hasPest;
  document.getElementById("pestFields").classList.toggle("hidden", !hasPest);
  document.getElementById("pestOneOff").checked = isOneOff;
  document.getElementById("pestRepeatFields").classList.toggle("hidden", isOneOff);
  if (p.pest_treatment) {
    document.getElementById("pestName").value = p.pest_treatment.treatment_name || "";
    document.getElementById("pestInterval").value = p.pest_treatment.interval_days || 7;
    document.getElementById("pestTotal").value = p.pest_treatment.rounds_total || 2;
    document.getElementById("pestCompleted").value = p.pest_treatment.rounds_completed || 0;
  }

  document.getElementById("deletePlantBtn").classList.remove("hidden");
  document.getElementById("plantModal").classList.remove("hidden");
}

document.getElementById("plantForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const saveBtn = document.getElementById("savePlantSubmitBtn");
  saveBtn.disabled = true;
  saveBtn.textContent = "Saving...";

  try {
    const existingId = document.getElementById("plantId").value;
    const existingPlant = db.plants.find(x => x.id === existingId);
    const plantId = existingId || "plant-" + Date.now();
    const interval = parseInt(document.getElementById("plantInterval").value, 10);
    const potSize = document.getElementById("plantPotSize").value || "medium";
    const keepDamp = document.getElementById("plantKeepDamp").checked;
    const lastWatered = document.getElementById("plantLastWatered").value;

    let coverPhoto = existingPlant?.cover_photo || "";
    let gallery = existingPlant?.gallery ? [...existingPlant.gallery] : [];

    const coverFile = document.getElementById("plantCoverInput").files[0];
    if (coverFile) {
      const uploadedPath = await uploadPhotoToGitHub(coverFile, plantId);
      coverPhoto = uploadedPath;
      gallery.push({ date: todayStr(), path: uploadedPath, caption: "Cover photo" });
    }

    const fertActive = document.getElementById("fertActive").checked;
    let fertObj = { active: false };
    if (fertActive) {
      const fInterval = parseInt(document.getElementById("fertInterval").value, 10) || 28;
      const fLast = document.getElementById("fertLastFed").value || todayStr();
      const yearRound = document.getElementById("fertYearRound").checked;
      const rawNext = addDays(fLast, fInterval);
      fertObj = {
        active: true,
        interval_days: fInterval,
        last_fed: fLast,
        next_due: (!yearRound && !isGrowingSeason(rawNext)) ? nextSpringDate(rawNext) : rawNext,
        type: document.getElementById("fertType").value.trim(),
        year_round: yearRound
      };
    }

    const pestActive = document.getElementById("pestActive").checked;
    let pestObj = { active: false };
    if (pestActive) {
      const oneOff = document.getElementById("pestOneOff").checked;
      const pInterval = oneOff ? 0 : (parseInt(document.getElementById("pestInterval").value, 10) || 7);
      const existingNextDue = existingPlant?.pest_treatment?.active ? existingPlant.pest_treatment.next_due : null;
      pestObj = {
        active: true,
        one_off: oneOff,
        treatment_name: document.getElementById("pestName").value.trim() || "Pest treatment",
        interval_days: pInterval,
        rounds_total: oneOff ? 1 : (parseInt(document.getElementById("pestTotal").value, 10) || 2),
        rounds_completed: oneOff ? 0 : (parseInt(document.getElementById("pestCompleted").value, 10) || 0),
        next_due: existingNextDue || (oneOff ? todayStr() : addDays(todayStr(), pInterval))
      };
    }

    const plantData = {
      id: plantId,
      name: document.getElementById("plantName").value.trim(),
      location: document.getElementById("plantLocation").value.trim(),
      light: document.getElementById("plantLight").value.trim(),
      watering_interval_days: interval,
      pot_size: potSize,
      keep_damp: keepDamp,
      last_watered: lastWatered,
      next_water_due: addDays(lastWatered, effectiveInterval(interval, potSize, { keep_damp: keepDamp })),
      care_info: document.getElementById("plantCare").value.trim(),
      notes: document.getElementById("plantNotes").value.trim(),
      cover_photo: coverPhoto,
      gallery: gallery,
      fertilizer: fertObj,
      pest_treatment: pestObj
    };

    if (existingId) {
      const idx = db.plants.findIndex(x => x.id === existingId);
      db.plants[idx] = plantData;
    } else {
      db.plants.push(plantData);
    }

    document.getElementById("plantModal").classList.add("hidden");
    await savePlants(existingId ? `Updated ${plantData.name}` : `Added ${plantData.name}`);
  } catch (err) {
    alert("Error saving plant: " + err.message);
  } finally {
    saveBtn.disabled = false;
    saveBtn.textContent = "Save Plant";
  }
});

document.getElementById("deletePlantBtn").addEventListener("click", async () => {
  const id = document.getElementById("plantId").value;
  const p = db.plants.find(x => x.id === id);
  if (!p || !confirm(`Remove ${p.name} and its photos?`)) return;

  for (const item of (p.gallery || [])) {
    await deletePhotoFromGitHub(item.path);
  }
  db.plants = db.plants.filter(x => x.id !== id);
  activeDetailId = null;
  document.getElementById("plantModal").classList.add("hidden");
  await savePlants(`Removed ${p.name}`);
});

// --- UI Event Listeners ---
document.querySelectorAll(".tab").forEach(btn => {
  btn.addEventListener("click", () => {
    document.querySelectorAll(".tab").forEach(b => b.classList.remove("active"));
    btn.classList.add("active");
    currentTab = btn.dataset.tab;
    render();
  });
});

document.getElementById("searchInput").addEventListener("input", render);
document.getElementById("roomFilter").addEventListener("change", render);
document.getElementById("addPlantFab").addEventListener("click", openAddModal);

document.getElementById("closeModalBtn").addEventListener("click", () => {
  document.getElementById("plantModal").classList.add("hidden");
});
document.getElementById("closeDetailBtn").addEventListener("click", () => {
  activeDetailId = null;
  document.getElementById("detailModal").classList.add("hidden");
});
document.getElementById("detailEditBtn").addEventListener("click", () => {
  if (activeDetailId) openEditModal(activeDetailId);
});
document.getElementById("detailWaterBtn").addEventListener("click", () => {
  if (activeDetailId) markWatered(activeDetailId);
});
document.getElementById("detailSnoozeBtn").addEventListener("click", () => {
  if (activeDetailId) snoozeDamp(activeDetailId);
});

document.getElementById("fertActive").addEventListener("change", (e) => {
  document.getElementById("fertFields").classList.toggle("hidden", !e.target.checked);
});
document.getElementById("pestActive").addEventListener("change", (e) => {
  document.getElementById("pestFields").classList.toggle("hidden", !e.target.checked);
});
document.getElementById("pestOneOff").addEventListener("change", (e) => {
  document.getElementById("pestRepeatFields").classList.toggle("hidden", e.target.checked);
});

document.getElementById("settingsBtn").addEventListener("click", () => {
  const cfg = getConfig();
  document.getElementById("ghOwner").value = cfg.owner;
  document.getElementById("ghRepo").value = cfg.repo;
  document.getElementById("ghToken").value = cfg.token;
  document.getElementById("setupPanel").classList.toggle("hidden");
});

document.getElementById("saveConfigBtn").addEventListener("click", () => {
  localStorage.setItem("gh_owner", document.getElementById("ghOwner").value.trim());
  localStorage.setItem("gh_repo", document.getElementById("ghRepo").value.trim());
  localStorage.setItem("gh_token", document.getElementById("ghToken").value.trim());
  document.getElementById("setupPanel").classList.add("hidden");
  loadPlants();
});

document.getElementById("enablePushBtn").addEventListener("click", async () => {
  if (!VAPID_PUBLIC_KEY) {
    alert("Add your VAPID_PUBLIC_KEY in app.js first!");
    return;
  }
  if (!("serviceWorker" in navigator) || !("PushManager" in window)) {
    alert("Push notifications aren't supported in this browser.");
    return;
  }
  const perm = await Notification.requestPermission();
  if (perm !== "granted") {
    alert("Notification permission was blocked.");
    return;
  }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.subscribe({
    userVisibleOnly: true,
    applicationServerKey: urlBase64ToUint8Array(VAPID_PUBLIC_KEY)
  });
  const subJson = sub.toJSON();
  const exists = db.subscriptions.some(s => s.endpoint === subJson.endpoint);
  if (!exists) {
    db.subscriptions.push(subJson);
    await savePlants("Register Android push notifications");
  }
  alert("Notifications enabled for this phone! 🔔");
});

function urlBase64ToUint8Array(base64String) {
  const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
  const raw = atob(base64);
  return Uint8Array.from([...raw].map(c => c.charCodeAt(0)));
}

if ("serviceWorker" in navigator) {
  navigator.serviceWorker.register("sw.js").catch(console.error);
}

loadPlants();
