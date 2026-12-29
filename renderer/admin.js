let token = null;
let sensors = [];
let settings = null;

const TRASH_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
  stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2L4 6h16Z"/>
  <path d="M10 11v6M14 11v6"/>
</svg>`;

// Accepts either a 0-based offset (0, 2, 3...) or standard Modbus register
// notation (40001, 400001, 30001, 300001...) and returns the 0-based offset
// the serial protocol actually needs.
function normalizeAddress(entered) {
  if (entered >= 400001) return entered - 400001;
  if (entered >= 300001) return entered - 300001;
  if (entered >= 40001) return entered - 40001;
  if (entered >= 30001) return entered - 30001;
  return entered;
}

function makeSensorId(label) {
  return (
    label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") +
    "-" +
    Date.now().toString(36)
  );
}

function confirmDialog(title, body) {
  return new Promise((resolve) => {
    const overlay = document.getElementById("confirmModal");
    document.getElementById("confirmModalTitle").textContent = title;
    document.getElementById("confirmModalBody").textContent = body;
    const cancelBtn = document.getElementById("confirmModalCancel");
    const confirmBtn = document.getElementById("confirmModalConfirm");

    function cleanup(result) {
      overlay.classList.remove("visible");
      cancelBtn.removeEventListener("click", onCancel);
      confirmBtn.removeEventListener("click", onConfirm);
      resolve(result);
    }
    function onCancel() {
      cleanup(false);
    }
    function onConfirm() {
      cleanup(true);
    }
    cancelBtn.addEventListener("click", onCancel);
    confirmBtn.addEventListener("click", onConfirm);
    overlay.classList.add("visible");
  });
}

function setStatus(elId, message, isError) {
  const el = document.getElementById(elId);
  el.textContent = message;
  el.classList.toggle("error", !!isError);
  el.classList.toggle("ok", !isError && !!message);
}

function renderSensorList() {
  const list = document.getElementById("sensorList");
  list.innerHTML = "";
  if (sensors.length === 0) {
    list.innerHTML = '<div class="status-msg">No sensors configured yet.</div>';
    return;
  }
  for (const sensor of sensors) {
    const row = document.createElement("div");
    row.className = "sensor-row";
    row.innerHTML = `
      <div class="meta">
        <div class="name"><span class="swatch" style="background:${sensor.color || "#2f6fed"}"></span>${sensor.label}</div>
        <div class="detail">Slave ${sensor.slaveId} · ${sensor.registerType} register ${sensor.address} · scale ÷${sensor.scale} · unit ${sensor.unit || "—"}</div>
      </div>
      <button type="button" class="remove-btn" title="Remove sensor" aria-label="Remove ${sensor.label}">${TRASH_ICON}</button>
    `;
    row.querySelector(".remove-btn").addEventListener("click", async () => {
      const ok = await confirmDialog(
        "Remove sensor?",
        `Delete "${sensor.label}" and its trend graph on the dashboard? Logged data on disk is kept.`
      );
      if (!ok) return;
      const result = await window.api.removeSensor(token, sensor.id);
      if (result.ok) {
        sensors = result.sensors;
        renderSensorList();
        renderSensorExports();
      } else {
        alert(result.error);
      }
    });
    list.appendChild(row);
  }
}

function renderSensorExports() {
  const container = document.getElementById("sensorExports");
  container.innerHTML = "";
  for (const sensor of sensors) {
    const row = document.createElement("div");
    row.className = "sensor-export-row";
    row.innerHTML = `
      <div class="sensor-export-name">${sensor.label} (${sensor.unit || ""})</div>
      <div class="log-export">
        <div class="field">
          <label>From</label>
          <input type="datetime-local" class="log-start" />
        </div>
        <div class="field">
          <label>To</label>
          <input type="datetime-local" class="log-end" />
        </div>
        <button type="button" class="export-btn">Download Excel</button>
        <span class="export-status"></span>
      </div>
    `;
    const startInput = row.querySelector(".log-start");
    const endInput = row.querySelector(".log-end");
    const statusEl = row.querySelector(".export-status");
    row.querySelector(".export-btn").addEventListener("click", async () => {
      statusEl.textContent = "Exporting…";
      statusEl.classList.remove("error");
      const result = await window.api.exportSensorLog({
        sensorId: sensor.id,
        start: startInput.value || null,
        end: endInput.value || null,
      });
      if (result.ok) {
        statusEl.textContent = `Saved ${result.count} rows`;
      } else {
        statusEl.textContent = result.error;
        statusEl.classList.add("error");
      }
    });
    container.appendChild(row);
  }
}

async function populatePortOptions() {
  const portInput = document.getElementById("port");
  const portList = document.getElementById("portOptions");
  const ports = await window.api.listPorts();
  portList.innerHTML = "";
  for (const p of ports) {
    const opt = document.createElement("option");
    opt.value = p;
    portList.appendChild(opt);
  }
  if (!portInput.value) portInput.value = settings.port || "";
}

function populateSettingsForm() {
  document.getElementById("baudRate").value = String(settings.baudRate);
  document.getElementById("parity").value = settings.parity;
  document.getElementById("pollIntervalMs").value = settings.pollIntervalMs;
}

async function loadAdminData() {
  settings = await window.api.getSettings();
  sensors = await window.api.getSensors();
  await populatePortOptions();
  populateSettingsForm();
  renderSensorList();
  renderSensorExports();
}

function showAdmin() {
  document.getElementById("loginWrap").style.display = "none";
  document.getElementById("adminContent").classList.add("visible");
}

function showLogin() {
  document.getElementById("adminContent").classList.remove("visible");
  document.getElementById("loginWrap").style.display = "flex";
  document.getElementById("loginPassword").value = "";
}

async function init() {
  document.getElementById("loginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const username = document.getElementById("loginUsername").value.trim();
    const password = document.getElementById("loginPassword").value;
    const result = await window.api.adminLogin(username, password);
    if (result.ok) {
      token = result.token;
      document.getElementById("loginError").textContent = "";
      await loadAdminData();
      showAdmin();
    } else {
      document.getElementById("loginError").textContent = result.error;
    }
  });

  document.getElementById("logoutBtn").addEventListener("click", async () => {
    if (token) await window.api.adminLogout(token);
    token = null;
    showLogin();
  });

  document.getElementById("backBtn").addEventListener("click", () => {
    window.close();
  });

  document.getElementById("refreshPortsBtn").addEventListener("click", async () => {
    const ports = await window.api.listPorts();
    const portList = document.getElementById("portOptions");
    portList.innerHTML = "";
    for (const p of ports) {
      const opt = document.createElement("option");
      opt.value = p;
      portList.appendChild(opt);
    }
  });

  document.getElementById("settingsForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const newSettings = {
      port: document.getElementById("port").value,
      baudRate: Number(document.getElementById("baudRate").value),
      parity: document.getElementById("parity").value,
      pollIntervalMs: Number(document.getElementById("pollIntervalMs").value),
    };
    const result = await window.api.updateSettings(token, newSettings);
    if (result.ok) {
      settings = result.settings;
      setStatus("settingsStatus", "Settings applied — reconnecting…", false);
    } else {
      setStatus("settingsStatus", result.error, true);
    }
  });

  document.getElementById("addSensorForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const label = document.getElementById("s-label").value.trim();
    if (!label) return;
    const sensor = {
      id: makeSensorId(label),
      label,
      unit: document.getElementById("s-unit").value.trim(),
      slaveId: Number(document.getElementById("s-slaveId").value),
      registerType: document.getElementById("s-registerType").value,
      address: normalizeAddress(Number(document.getElementById("s-address").value)),
      scale: Number(document.getElementById("s-scale").value) || 1,
      color: document.getElementById("s-color").value,
    };
    const result = await window.api.addSensor(token, sensor);
    if (result.ok) {
      sensors = result.sensors;
      renderSensorList();
      renderSensorExports();
      setStatus("addSensorStatus", `Added "${sensor.label}"`, false);
      e.target.reset();
      document.getElementById("s-slaveId").value = 1;
      document.getElementById("s-address").value = 0;
      document.getElementById("s-scale").value = 1;
    } else {
      setStatus("addSensorStatus", result.error, true);
    }
  });

  document.getElementById("changePasswordForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const currentPassword = document.getElementById("currentPassword").value;
    const newPassword = document.getElementById("newPassword").value;
    const result = await window.api.adminChangePassword(token, currentPassword, newPassword);
    if (result.ok) {
      setStatus("passwordStatus", "Password updated", false);
      e.target.reset();
    } else {
      setStatus("passwordStatus", result.error, true);
    }
  });

  document.getElementById("exportAllBtn").addEventListener("click", async () => {
    const statusEl = document.getElementById("exportAllStatus");
    statusEl.textContent = "Exporting…";
    statusEl.classList.remove("error");
    const result = await window.api.exportAllLogs({
      start: document.getElementById("allLogStart").value || null,
      end: document.getElementById("allLogEnd").value || null,
    });
    if (result.ok) {
      statusEl.textContent = `Saved ${result.count} rows across ${result.sensors} sensor(s)`;
    } else {
      statusEl.textContent = result.error;
      statusEl.classList.add("error");
    }
  });

  window.api.onSensorsUpdated((updatedSensors) => {
    sensors = updatedSensors;
    if (token) {
      renderSensorList();
      renderSensorExports();
    }
  });
  window.api.onSettingsUpdated((updatedSettings) => {
    settings = updatedSettings;
  });

  showLogin();
}

init();
