let token = null;
let sensors = [];
let settings = null;

const TRASH_ICON = `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor"
  stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  <path d="M3 6h18M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2m3 0-1 14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2L4 6h16Z"/>
  <path d="M10 11v6M14 11v6"/>
</svg>`;
const DATABASE_PORTS = { sqlserver: 1433, postgres: 5432, mysql: 3306 };
const DATABASE_LABELS = {
  sqlserver: "Microsoft SQL Server",
  postgres: "PostgreSQL",
  mysql: "MySQL",
};
let databaseStatus = null;
let databaseConfigStatus = null;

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

function formatDatabaseTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

function renderDatabaseStatus(status) {
  databaseStatus = status;
  const state = status?.state || "Disconnected";
  const badge = document.getElementById("databaseStateBadge");
  badge.textContent = state;
  badge.className = "database-state-badge";
  if (state === "Connected") badge.classList.add("connected");
  else if (state === "Connection Failed" || state === "Logging Error") badge.classList.add("failed");
  else if (state === "Connecting" || state === "Reconnecting") badge.classList.add("connecting");

  const displayedConfig = status?.activeDatabase || status?.configuredDatabase;
  document.getElementById("activeDatabaseName").textContent = displayedConfig
    ? `${DATABASE_LABELS[displayedConfig.type] || displayedConfig.type} · ${displayedConfig.database}`
    : "Not connected";
  document.getElementById("activeDatabaseServer").textContent = displayedConfig
    ? `${displayedConfig.host}:${displayedConfig.port}`
    : "—";
  document.getElementById("activeDatabaseState").textContent = state;
  document.getElementById("databaseLastConnection").textContent =
    formatDatabaseTime(status?.lastSuccessfulConnection);
  document.getElementById("databaseLastError").textContent = status?.lastError || "";
  document.getElementById("databaseDisconnectBtn").disabled = !status?.activeDatabase;
}

function loadDatabaseForm(config, hasSavedPassword) {
  const typeInput = document.getElementById("databaseType");
  const previousType = typeInput.value;
  if (config?.type) typeInput.value = config.type;
  const type = typeInput.value;
  document.getElementById("databaseHost").value = config?.host || "";
  document.getElementById("databasePort").value = String(config?.port || DATABASE_PORTS[type]);
  document.getElementById("databaseName").value = config?.database || "";
  document.getElementById("databaseUsername").value = config?.username || "";
  document.getElementById("databasePassword").value = "";
  document.getElementById("databasePassword").placeholder = hasSavedPassword
    ? "Saved securely — leave blank to reuse"
    : "Enter database password";
  document.getElementById("databasePasswordHint").textContent = hasSavedPassword
    ? "Saved password is encrypted and never displayed. Leave blank to reuse it."
    : "Password is encrypted before it is saved.";
  if (!config && previousType !== type) {
    document.getElementById("databasePort").value = String(DATABASE_PORTS[type]);
  }
}

async function loadDatabaseData() {
  try {
    const result = await window.api.databaseGetConfigStatus(token);
    if (!result.ok) throw new Error(result.error);
    databaseConfigStatus = result;
    loadDatabaseForm(result.config, result.hasSavedPassword);
    renderDatabaseStatus(result.status);
  } catch (error) {
    showDatabaseResult("Unable to load database status.", "error", error.message);
    renderDatabaseStatus({ state: "Connection Failed", lastError: error.message });
  }
}

function readDatabaseForm() {
  const type = document.getElementById("databaseType").value;
  const config = {
    type,
    host: document.getElementById("databaseHost").value.trim(),
    port: Number(document.getElementById("databasePort").value),
    database: document.getElementById("databaseName").value.trim(),
    username: document.getElementById("databaseUsername").value.trim(),
    password: document.getElementById("databasePassword").value,
  };
  const savedConfig = databaseConfigStatus?.config;
  if (type !== "sqlserver" && savedConfig?.type === type) {
    config.sslEnabled = Boolean(savedConfig.sslEnabled);
    config.trustServerCertificate = Boolean(savedConfig.trustServerCertificate);
  }
  return config;
}

function showDatabaseResult(message, state, details = "") {
  const result = document.getElementById("databaseTestResult");
  result.className = `database-test-result visible ${state}`;
  result.textContent = details ? `${message} ${details}` : message;
}

function sameDatabaseTarget(first, second) {
  if (!first || !second) return false;
  return ["type", "host", "port", "database", "username"]
    .every((key) => (first[key] || "") === (second[key] || ""));
}

async function testDatabaseConnection() {
  const button = document.getElementById("databaseTestBtn");
  button.disabled = true;
  showDatabaseResult("Testing database connection...", "loading");
  try {
    const result = await window.api.databaseTestConnection(token, readDatabaseForm());
    if (result.ok) {
      showDatabaseResult(
        "Connection Successful.",
        "success",
        `Database: ${result.type}; Host: ${result.host}; Port: ${result.port}; ` +
          `Name: ${result.database}; Response time: ${result.responseTimeMs} ms.`
      );
    } else {
      showDatabaseResult("Connection Failed.", "error", result.error);
    }
  } catch (error) {
    showDatabaseResult("Connection test failed.", "error", error.message);
  } finally {
    button.disabled = false;
  }
}

async function connectDatabase() {
  const button = document.getElementById("databaseConnectBtn");
  const config = readDatabaseForm();
  const active = databaseStatus?.activeDatabase;
  if (active && !sameDatabaseTarget(active, config)) {
    const confirmed = await confirmDialog(
      "Switch active database?",
      `Future sensor readings will be stored in ${DATABASE_LABELS[config.type]} at ${config.host}:${config.port}. ` +
        "Existing data in the current database will not be changed or migrated.",
      "Switch database"
    );
    if (!confirmed) return;
  }

  button.disabled = true;
  showDatabaseResult("Connecting and initializing sensor history storage...", "loading");
  try {
    const result = await window.api.databaseConnect(token, config);
    if (result.ok) {
      document.getElementById("databasePassword").value = "";
      databaseConfigStatus = await window.api.databaseGetConfigStatus(token);
      document.getElementById("databasePassword").placeholder = "Saved securely — leave blank to reuse";
      document.getElementById("databasePasswordHint").textContent =
        "Saved password is encrypted and never displayed. Leave blank to reuse it.";
      showDatabaseResult("Database connected and sensor history table is ready.", "success");
      renderDatabaseStatus(result.status);
    } else {
      showDatabaseResult("Database connection was not changed.", "error", result.error);
      const current = await window.api.databaseGetStatus(token);
      if (current.ok) renderDatabaseStatus(current);
    }
  } catch (error) {
    showDatabaseResult("Unable to connect database.", "error", error.message);
  } finally {
    button.disabled = false;
  }
}

async function disconnectDatabase() {
  const confirmed = await confirmDialog(
    "Disconnect database?",
    "Historical database logging will stop until a database is connected again. The saved configuration and existing database data will be kept.",
    "Disconnect"
  );
  if (!confirmed) return;

  const button = document.getElementById("databaseDisconnectBtn");
  button.disabled = true;
  try {
    const result = await window.api.databaseDisconnect(token);
    if (result.ok) {
      showDatabaseResult(
        "Database disconnected. Sensor monitoring will continue without historical storage.",
        "success"
      );
      renderDatabaseStatus(result.status);
    } else {
      showDatabaseResult("Database disconnect failed.", "error", result.error);
      const current = await window.api.databaseGetStatus(token);
      if (current.ok) renderDatabaseStatus(current);
    }
  } catch (error) {
    showDatabaseResult("Unable to disconnect database.", "error", error.message);
  } finally {
    button.disabled = !databaseStatus?.activeDatabase;
  }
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
      } else {
        alert(result.error);
      }
    });
    list.appendChild(row);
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
  await loadDatabaseData();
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
    document.getElementById("databasePassword").value = "";
    showLogin();
  });

  document.getElementById("backBtn").addEventListener("click", () => {
    window.close();
  });

  document.getElementById("databaseType").addEventListener("change", (event) => {
    document.getElementById("databasePort").value = String(DATABASE_PORTS[event.target.value]);
  });
  document.getElementById("databasePasswordToggle").addEventListener("click", (event) => {
    const passwordInput = document.getElementById("databasePassword");
    const isVisible = passwordInput.type === "text";
    passwordInput.type = isVisible ? "password" : "text";
    event.currentTarget.setAttribute("aria-label", isVisible ? "Show password" : "Hide password");
    event.currentTarget.title = isVisible ? "Show password" : "Hide password";
  });
  document.getElementById("databaseTestBtn").addEventListener("click", testDatabaseConnection);
  document.getElementById("databaseConnectBtn").addEventListener("click", connectDatabase);
  document.getElementById("databaseDisconnectBtn").addEventListener("click", disconnectDatabase);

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

  window.api.onSensorsUpdated((updatedSensors) => {
    sensors = updatedSensors;
    if (token) {
      renderSensorList();
    }
  });
  window.api.onSettingsUpdated((updatedSettings) => {
    settings = updatedSettings;
  });
  window.api.onDatabaseStatusUpdated((updatedStatus) => {
    if (token) renderDatabaseStatus(updatedStatus);
  });

  showLogin();
}

init();
