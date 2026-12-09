// Replace this in Step 4 when we generate your free VAPID keys
const VAPID_PUBLIC_KEY = "BF-PZWsOp0ourzps0aSmbg1KpuAbUhfj9Qm_UbjBXEB6_idRjN7XeTPbEKig4re-_EcZ-jaPzIoq7jY6jFJwcdM";

let db = {
  settings: { winter_mode: false, winter_multiplier: 1.4 },
  subscriptions: [],
  plants: []
};
let fileSha = null;
let currentTab = "overdue";

// --- Date Helpers (Local YYYY-MM-DD) ---
function todayStr() {
  const d = new Date();
  d.setMinutes(d.getMinutes() - d.getTimezoneOffset());
  return d.toISOString().split("T")[0];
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

// --- GitHub Storage Helpers ---
function getConfig() {
  return {
    owner: localStorage.getItem("gh_owner") || "",
    repo: localStorage.getItem("gh_repo") || "",
    token: localStorage.getItem("gh_token") || ""
  };
}

function setStatus(msg) {
  document.getElementById("statusText").textContent = msg;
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
    if (!db.settings) db.settings = { winter_mode: false, winter_multiplier: 1.4 };
    if (!db.subscriptions) db.subscriptions = [];
    if (!db.plants) db.plants = [];

    setStatus(`Synced • ${db.plants.length} plant${db.plants.length === 1 ? "" : "s"}`);
    render();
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
}

// --- Core Care Actions ---
function effectiveInterval(baseDays) {
  return db.settings.winter_mode
    ? Math.round(baseDays * (db.settings.winter_multiplier || 1.4))
    : baseDays;
}

async function markWatered(id) {
  const plant = db.plants.find(p => p.id === id);
  if (!plant) return;
  const today = todayStr();
  plant.last_watered = today;
  plant.next_water_due = addDays(today, effectiveInterval(plant.watering_interval_days));
  await savePlants(`Watered ${plant.name}`);
}

async function snoozeDamp(id) {
  const plant = db.plants.find(p => p.id === id);
  if (!plant) return;
  const base = plant.next_water_due < todayStr() ? todayStr() : plant.next_water_due;
  plant.next_water_due = addDays(base, 2);
  await savePlants(`Snoozed ${plant.name} (+2d damp soil)`);
}

async function completePestRound(id) {
  const plant = db.plants.find(p => p.id === id);
  if (!plant || !plant.pest_treatment) return;
  const pt = plant.pest_treatment;
  pt.rounds_completed = (pt.rounds_completed || 0) + 1;

  if (pt.rounds_completed >= pt.rounds_total) {
    pt.active = false;
    plant.notes = `${plant.notes ? plant.notes + "\n" : ""}[${todayStr()}] Completed ${pt.rounds_total}x ${pt.treatment_name}.`;
  } else {
    pt.next_due = addDays(todayStr(), pt.interval_days);
  }
  await savePlants(`Pest treatment logged for ${plant.name}`);
}

// --- Rendering ---
function render() {
  const today = todayStr();
  const search = document.getElementById("searchInput").value.trim().toLowerCase();
  const room = document.getElementById("roomFilter").value;

  // Update Winter button
  const wBtn = document.getElementById("winterToggleBtn");
  wBtn.textContent = db.settings.winter_mode ? "❄️ Winter: ON" : "❄️ Winter: OFF";
  wBtn.classList.toggle("active", !!db.settings.winter_mode);

  // Populate room filter
  const rooms = [...new Set(db.plants.map(p => p.location).filter(Boolean))].sort();
  const roomSelect = document.getElementById("roomFilter");
  roomSelect.innerHTML = `<option value="ALL">All Rooms (${db.plants.length})</option>` +
    rooms.map(r => `<option value="${r}" ${r === room ? "selected" : ""}>${r}</option>`).join("");

  // Filter by search & room first
  const matching = db.plants.filter(p => {
    if (room !== "ALL" && p.location !== room) return false;
    if (search) {
      const hay = `${p.name} ${p.location} ${p.light} ${p.care_info} ${p.notes}`.toLowerCase();
      if (!hay.includes(search)) return false;
    }
    return true;
  });

  // Bucket into tabs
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
      dueLabel = `In ${delta} day${delta === 1 ? "" : "s"}`;
    }

    let pestHtml = "";
    if (p.pest_treatment && p.pest_treatment.active) {
      const pt = p.pest_treatment;
      const pDelta = diffDays(today, pt.next_due);
      const pStatus = pDelta < 0 ? `${Math.abs(pDelta)}d overdue` : pDelta === 0 ? "Due today" : `Due in ${pDelta}d`;
      pestHtml = `
        <div class="pest-banner">
          <div>
            <strong>🪲 ${pt.treatment_name}</strong> (Round ${pt.rounds_completed + 1}/${pt.rounds_total})<br/>
            <span>Next treatment: ${pStatus} (${pt.next_due})</span>
          </div>
          <button class="small-btn" onclick="completePestRound('${p.id}')">Done Round</button>
        </div>
      `;
    }

    return `
      <article class="card">
        <div class="plant-header">
          <div>
            <div class="plant-title">${p.name}</div>
            <span class="room-tag">📍 ${p.location}</span>
          </div>
          <span class="due-pill ${dueClass}">${dueLabel}</span>
        </div>

        <div class="meta-grid">
          <div><strong>☀️ Light:</strong> ${p.light || "Not set"}</div>
          <div><strong>💧 Schedule:</strong> Every ${effectiveInterval(p.watering_interval_days)}d (Last: ${p.last_watered})</div>
          ${p.care_info ? `<div><strong>🌱 Care:</strong> ${p.care_info}</div>` : ""}
          ${p.notes ? `<div><strong>📝 Notes:</strong> ${p.notes}</div>` : ""}
        </div>

        ${pestHtml}

        <div class="card-actions">
          <button class="primary-btn" onclick="markWatered('${p.id}')">💧 Watered</button>
          ${delta <= 0 ? `<button class="secondary-btn" onclick="snoozeDamp('${p.id}')">Still Damp (+2d)</button>` : ""}
          <button class="secondary-btn" onclick="openEditModal('${p.id}')">Edit</button>
        </div>
      </article>
    `;
  }).join("");
}

// --- Modal & Form Handling ---
function openAddModal() {
  document.getElementById("modalTitle").textContent = "Add New Plant";
  document.getElementById("plantForm").reset();
  document.getElementById("plantId").value = "";
  document.getElementById("plantLastWatered").value = todayStr();
  document.getElementById("pestFields").classList.add("hidden");
  document.getElementById("deletePlantBtn").classList.add("hidden");
  document.getElementById("plantModal").classList.remove("hidden");
}

function openEditModal(id) {
  const p = db.plants.find(x => x.id === id);
  if (!p) return;
  document.getElementById("modalTitle").textContent = "Edit Plant";
  document.getElementById("plantId").value = p.id;
  document.getElementById("plantName").value = p.name;
  document.getElementById("plantLocation").value = p.location;
  document.getElementById("plantInterval").value = p.watering_interval_days;
  document.getElementById("plantLight").value = p.light || "";
  document.getElementById("plantLastWatered").value = p.last_watered;
  document.getElementById("plantCare").value = p.care_info || "";
  document.getElementById("plantNotes").value = p.notes || "";

  const hasPest = p.pest_treatment && p.pest_treatment.active;
  document.getElementById("pestActive").checked = !!hasPest;
  document.getElementById("pestFields").classList.toggle("hidden", !hasPest);
  if (p.pest_treatment) {
    document.getElementById("pestName").value = p.pest_treatment.treatment_name || "";
    document.getElementById("pestInterval").value = p.pest_treatment.interval_days || 5;
    document.getElementById("pestTotal").value = p.pest_treatment.rounds_total || 3;
    document.getElementById("pestCompleted").value = p.pest_treatment.rounds_completed || 0;
  }

  document.getElementById("deletePlantBtn").classList.remove("hidden");
  document.getElementById("plantModal").classList.remove("hidden");
}

document.getElementById("plantForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const existingId = document.getElementById("plantId").value;
  const interval = parseInt(document.getElementById("plantInterval").value, 10);
  const lastWatered = document.getElementById("plantLastWatered").value;
  const pestActive = document.getElementById("pestActive").checked;

  let pestObj = { active: false };
  if (pestActive) {
    const pInterval = parseInt(document.getElementById("pestInterval").value, 10) || 5;
    const existingPlant = db.plants.find(x => x.id === existingId);
    const existingNextDue = existingPlant?.pest_treatment?.active ? existingPlant.pest_treatment.next_due : null;
    pestObj = {
      active: true,
      treatment_name: document.getElementById("pestName").value.trim() || "Pest treatment",
      interval_days: pInterval,
      rounds_total: parseInt(document.getElementById("pestTotal").value, 10) || 3,
      rounds_completed: parseInt(document.getElementById("pestCompleted").value, 10) || 0,
      next_due: existingNextDue || addDays(todayStr(), pInterval)
    };
  }

  const plantData = {
    id: existingId || "plant-" + Date.now(),
    name: document.getElementById("plantName").value.trim(),
    location: document.getElementById("plantLocation").value.trim(),
    light: document.getElementById("plantLight").value.trim(),
    watering_interval_days: interval,
    last_watered: lastWatered,
    next_water_due: addDays(lastWatered, effectiveInterval(interval)),
    care_info: document.getElementById("plantCare").value.trim(),
    notes: document.getElementById("plantNotes").value.trim(),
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
});

document.getElementById("deletePlantBtn").addEventListener("click", async () => {
  const id = document.getElementById("plantId").value;
  const p = db.plants.find(x => x.id === id);
  if (!p || !confirm(`Remove ${p.name}?`)) return;
  db.plants = db.plants.filter(x => x.id !== id);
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
document.getElementById("pestActive").addEventListener("change", (e) => {
  document.getElementById("pestFields").classList.toggle("hidden", !e.target.checked);
});

document.getElementById("winterToggleBtn").addEventListener("click", async () => {
  db.settings.winter_mode = !db.settings.winter_mode;
  await savePlants(`Winter mode ${db.settings.winter_mode ? "ON" : "OFF"}`);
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

// Push subscription (wired up in Step 4)
document.getElementById("enablePushBtn").addEventListener("click", async () => {
  if (!VAPID_PUBLIC_KEY) {
    alert("We'll activate notifications in Step 4 right after adding sw.js!");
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
