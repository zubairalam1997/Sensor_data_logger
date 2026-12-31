const { app, BrowserWindow, ipcMain, dialog, safeStorage } = require("electron");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const ModbusRTU = require("modbus-serial");
const { SerialPort } = require("serialport");
const ExcelJS = require("exceljs");
const DatabaseManager = require("./database/databaseManager");
const { safeDatabaseError } = require("./database/databaseConfig");

// Config/logs live in the per-user data folder (writable even when the app
// is packaged read-only), not next to the app's own files.
const DATA_DIR = app.getPath("userData");
const SENSORS_FILE = path.join(DATA_DIR, "sensors.json");
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
const ADMIN_AUTH_FILE = path.join(DATA_DIR, "admin-auth.json");
const DATABASE_CONFIG_FILE = path.join(DATA_DIR, "database-config.json");
const LOG_DIR = path.join(DATA_DIR, "logs");
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
if (!fs.existsSync(LOG_DIR)) fs.mkdirSync(LOG_DIR, { recursive: true });

// First run: seed from the defaults bundled with the app, if present.
function seedFromBundledDefault(target, bundledName) {
  if (fs.existsSync(target)) return;
  const bundled = path.join(__dirname, bundledName);
  if (fs.existsSync(bundled)) fs.copyFileSync(bundled, target);
}
seedFromBundledDefault(SENSORS_FILE, "sensors.json");
seedFromBundledDefault(SETTINGS_FILE, "settings.json");

let mainWindow = null; // the dashboard window
let adminWindow = null;
let exportWindow = null;
let windows = [];
const databaseManager = new DatabaseManager({
  configPath: DATABASE_CONFIG_FILE,
  safeStorage,
  onStatus: (status) => send("database-status-updated", status),
});
let client = new ModbusRTU();
let sensors = loadJson(SENSORS_FILE, []);
let settings = loadJson(SETTINGS_FILE, {
  port: "COM13",
  baudRate: 9600,
  parity: "even",
  pollIntervalMs: 2000,
  historyLength: 120,
});

let pollTimer = null;
let connected = false;
let polling = false; // guards against overlapping poll cycles

function loadJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf-8"));
  } catch {
    return fallback;
  }
}

function saveJson(file, data) {
  fs.writeFileSync(file, JSON.stringify(data, null, 2));
}

// ---- Admin auth ----
// Sessions are purely in-memory: tokens are issued on login and forgotten on
// app restart, so every launch requires logging in again.
const DEFAULT_ADMIN_PASSWORD = "admin123";
const validTokens = new Set();

function hashPassword(password, salt) {
  return crypto.scryptSync(password, salt, 64).toString("hex");
}

function loadOrCreateAdminAuth() {
  const existing = loadJson(ADMIN_AUTH_FILE, null);
  if (existing) return existing;
  const salt = crypto.randomBytes(16).toString("hex");
  const auth = { username: "admin", salt, hash: hashPassword(DEFAULT_ADMIN_PASSWORD, salt) };
  saveJson(ADMIN_AUTH_FILE, auth);
  console.log(
    `Created default admin login -> username: admin, password: ${DEFAULT_ADMIN_PASSWORD} ` +
      `(change this from the Admin page once logged in)`
  );
  return auth;
}

let adminAuth = loadOrCreateAdminAuth();

function verifyCredentials(username, password) {
  if (!adminAuth || username !== adminAuth.username) return false;
  return hashPassword(password, adminAuth.salt) === adminAuth.hash;
}

// Excel exports are gated by the admin password. A successful unlock hands
// the export window a separate token (it grants no admin rights).
const exportTokens = new Set();
let exportFailures = 0;
let exportLockedUntil = 0;

function requireExportAuth(token) {
  return typeof token === "string" && exportTokens.has(token);
}

function requireAuth(token) {
  return typeof token === "string" && validTokens.has(token);
}

function logFilePath(sensorId) {
  return path.join(LOG_DIR, `${sensorId}.csv`);
}

function appendLog(sensorId, timestamp, value) {
  const line = `${new Date(timestamp).toISOString()},${value}\n`;
  fs.appendFile(logFilePath(sensorId), line, () => {});
}

function send(channel, payload) {
  for (const win of windows) {
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  }
}

function registerWindow(win) {
  windows.push(win);
  win.on("closed", () => {
    windows = windows.filter((w) => w !== win);
  });
}

let lastConnectionStatus = { connected: false, port: settings.port };

async function connectModbus() {
  try {
    if (client.isOpen) client.close(() => {});
  } catch {
    // ignore close errors
  }
  client = new ModbusRTU();
  try {
    await client.connectRTUBuffered(settings.port, {
      baudRate: settings.baudRate,
      parity: settings.parity,
      dataBits: 8,
      stopBits: 1,
    });
    client.setTimeout(300);
    connected = true;
    lastConnectionStatus = { connected: true, port: settings.port };
    send("connection-status", lastConnectionStatus);
  } catch (err) {
    connected = false;
    lastConnectionStatus = { connected: false, error: err.message, port: settings.port };
    send("connection-status", lastConnectionStatus);
  }
}

// ---- 5-minute averages ----
// From app start, every 5 minutes: average all readings taken in that window
// (per sensor), log it to the database and push it to the charts.
const AVERAGE_INTERVAL_MS = 5 * 60 * 1000;
const MAX_RECENT_AVERAGES = 288; // 24 h of 5-minute points per sensor
let averageWindowStart = Date.now();
const averageAccumulators = new Map(); // sensorId -> { sum, count }
const recentAverages = new Map(); // sensorId -> [{ x, y }]

function addToAverage(sensorId, value) {
  const acc = averageAccumulators.get(sensorId) || { sum: 0, count: 0 };
  acc.sum += value;
  acc.count += 1;
  averageAccumulators.set(sensorId, acc);
}

function closeAverageWindow() {
  const windowStart = averageWindowStart;
  const windowEnd = Date.now();
  averageWindowStart = windowEnd;
  const averages = [];
  for (const [sensorId, acc] of averageAccumulators) {
    if (acc.count === 0) continue;
    const value = acc.sum / acc.count;
    averages.push({ sensorId, windowStart, windowEnd, value, sampleCount: acc.count });
    const list = recentAverages.get(sensorId) || [];
    list.push({ x: windowEnd, y: value });
    if (list.length > MAX_RECENT_AVERAGES) list.shift();
    recentAverages.set(sensorId, list);
    send("sensor-average", { id: sensorId, value, timestamp: windowEnd });
  }
  averageAccumulators.clear();
  if (averages.length) databaseManager.logAverages(averages);
}

let averageTimer = null;

function restartPolling() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(pollSensors, settings.pollIntervalMs);
}

async function pollSensors() {
  if (polling) return;
  polling = true;
  // The serial connection is otherwise only opened once at startup — retry
  // it here on every tick so a port that failed to open (or dropped) comes
  // back on its own once the sensor/adapter is available again.
  if (!connected) {
    await connectModbus();
    if (!connected) {
      polling = false;
      return;
    }
  }
  const timestamp = Date.now();
  const readings = [];
  for (const sensor of sensors) {
    try {
      client.setID(sensor.slaveId);
      const result =
        sensor.registerType === "input"
          ? await client.readInputRegisters(sensor.address, 1)
          : await client.readHoldingRegisters(sensor.address, 1);
      const raw = result.data[0];
      const value = raw / sensor.scale;
      appendLog(sensor.id, timestamp, value);
      addToAverage(sensor.id, value);
      readings.push({ sensorId: sensor.id, timestamp, value });
      send("sensor-data", { id: sensor.id, value, timestamp, error: null });
    } catch (err) {
      send("sensor-data", { id: sensor.id, value: null, timestamp, error: err.message });
    }
  }
  databaseManager.logReadingsBatch(readings);
  polling = false;
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    backgroundColor: "#0d1b2a",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  registerWindow(mainWindow);
  mainWindow.loadFile(path.join(__dirname, "renderer", "index.html"));
}

function createAdminWindow() {
  if (adminWindow && !adminWindow.isDestroyed()) {
    adminWindow.focus();
    return;
  }
  adminWindow = new BrowserWindow({
    width: 760,
    height: 820,
    backgroundColor: "#0d1b2a",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  registerWindow(adminWindow);
  adminWindow.loadFile(path.join(__dirname, "renderer", "admin.html"));
}

function createExportWindow() {
  if (exportWindow && !exportWindow.isDestroyed()) {
    exportWindow.focus();
    return;
  }
  exportWindow = new BrowserWindow({
    width: 980,
    height: 760,
    backgroundColor: "#0d1b2a",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  registerWindow(exportWindow);
  exportWindow.loadFile(path.join(__dirname, "renderer", "export.html"));
}

app.whenReady().then(async () => {
  createWindow();
  databaseManager.start().catch((error) => {
    console.error("Database startup failed:", safeDatabaseError(error));
  });
  await connectModbus();
  restartPolling();
  averageWindowStart = Date.now();
  averageTimer = setInterval(closeAverageWindow, AVERAGE_INTERVAL_MS);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (pollTimer) clearInterval(pollTimer);
  if (averageTimer) clearInterval(averageTimer);
  try {
    if (client.isOpen) client.close(() => {});
  } catch {
    // ignore
  }
  if (process.platform !== "darwin") {
    databaseManager.shutdown().then(() => app.quit()).catch((error) => {
      console.error("Database shutdown failed:", safeDatabaseError(error));
      app.quit();
    });
  }
});

// ---- IPC ----

ipcMain.handle("get-sensors", () => sensors);

ipcMain.handle("get-sensor-averages", () =>
  Object.fromEntries(recentAverages)
);

ipcMain.handle("get-settings", () => settings);

ipcMain.handle("get-connection-status", () => lastConnectionStatus);

ipcMain.handle("list-ports", async () => {
  try {
    const ports = await SerialPort.list();
    return ports.map((p) => p.path);
  } catch {
    return [];
  }
});

ipcMain.handle("open-admin-window", () => {
  createAdminWindow();
});

ipcMain.handle("open-export-window", () => {
  createExportWindow();
});

ipcMain.handle("database-get-config-status", (_event, { token }) => {
  if (!requireAuth(token)) return { ok: false, error: "Unauthorized" };
  return { ok: true, ...databaseManager.getConfigStatus() };
});

ipcMain.handle("database-test-connection", (_event, { token, config }) => {
  if (!requireAuth(token)) return { ok: false, error: "Unauthorized" };
  return databaseManager.testConnection(config);
});

ipcMain.handle("database-connect", (_event, { token, config }) => {
  if (!requireAuth(token)) return { ok: false, error: "Unauthorized" };
  return databaseManager.connect(config);
});

ipcMain.handle("database-disconnect", (_event, { token }) => {
  if (!requireAuth(token)) return { ok: false, error: "Unauthorized" };
  return databaseManager.disconnect();
});

ipcMain.handle("database-get-status", (_event, { token }) => {
  if (!requireAuth(token)) return { ok: false, error: "Unauthorized" };
  return { ok: true, ...databaseManager.getStatus() };
});

ipcMain.handle("database-get-logging-status", (_event, { token }) => {
  if (!requireAuth(token)) return { ok: false, error: "Unauthorized" };
  return { ok: true, ...databaseManager.getLoggingStatus() };
});

ipcMain.handle("export-unlock", (_event, { password }) => {
  const now = Date.now();
  if (now < exportLockedUntil) {
    const seconds = Math.ceil((exportLockedUntil - now) / 1000);
    return { ok: false, error: `Too many attempts. Try again in ${seconds}s.` };
  }
  if (typeof password === "string" && verifyCredentials(adminAuth.username, password)) {
    exportFailures = 0;
    const token = crypto.randomBytes(24).toString("hex");
    exportTokens.add(token);
    return { ok: true, token };
  }
  exportFailures += 1;
  if (exportFailures >= 5) {
    exportFailures = 0;
    exportLockedUntil = now + 30000;
  }
  return { ok: false, error: "Incorrect password" };
});

ipcMain.handle("export-lock", (_event, { token }) => {
  exportTokens.delete(token);
  return { ok: true };
});

ipcMain.handle("admin-login", (_event, { username, password }) => {
  if (verifyCredentials(username, password)) {
    const token = crypto.randomBytes(24).toString("hex");
    validTokens.add(token);
    return { ok: true, token };
  }
  return { ok: false, error: "Invalid username or password" };
});

ipcMain.handle("admin-logout", (_event, { token }) => {
  validTokens.delete(token);
  return { ok: true };
});

ipcMain.handle("admin-change-password", (_event, { token, currentPassword, newPassword }) => {
  if (!requireAuth(token)) return { ok: false, error: "Unauthorized" };
  if (!verifyCredentials(adminAuth.username, currentPassword)) {
    return { ok: false, error: "Current password is incorrect" };
  }
  if (!newPassword || newPassword.length < 6) {
    return { ok: false, error: "New password must be at least 6 characters" };
  }
  const salt = crypto.randomBytes(16).toString("hex");
  adminAuth = { username: adminAuth.username, salt, hash: hashPassword(newPassword, salt) };
  saveJson(ADMIN_AUTH_FILE, adminAuth);
  return { ok: true };
});

ipcMain.handle("add-sensor", (_event, { token, sensor }) => {
  if (!requireAuth(token)) return { ok: false, error: "Unauthorized" };
  sensors.push(sensor);
  saveJson(SENSORS_FILE, sensors);
  send("sensors-updated", sensors);
  return { ok: true, sensors };
});

ipcMain.handle("remove-sensor", (_event, { token, id }) => {
  if (!requireAuth(token)) return { ok: false, error: "Unauthorized" };
  sensors = sensors.filter((s) => s.id !== id);
  saveJson(SENSORS_FILE, sensors);
  send("sensors-updated", sensors);
  return { ok: true, sensors };
});

ipcMain.handle("update-settings", async (_event, { token, settings: newSettings }) => {
  if (!requireAuth(token)) return { ok: false, error: "Unauthorized" };
  settings = { ...settings, ...newSettings };
  saveJson(SETTINGS_FILE, settings);
  await connectModbus();
  restartPolling();
  send("settings-updated", settings);
  return { ok: true, settings };
});

ipcMain.handle("reconnect", async () => {
  await connectModbus();
  return { connected };
});

function resolveRange(start, end) {
  let startTime, endTime, rangeLabel;
  if (start || end) {
    startTime = start ? new Date(start).getTime() : 0;
    endTime = end ? new Date(end).getTime() : Date.now();
    rangeLabel = `${start ? start.slice(0, 10) : "beginning"}_to_${end ? end.slice(0, 10) : "now"}`;
  } else {
    const now = new Date();
    startTime = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    endTime = now.getTime();
    rangeLabel = now.toISOString().slice(0, 10);
  }
  return { startTime, endTime, rangeLabel };
}

function readSensorRows(sensorId, startTime, endTime) {
  const file = logFilePath(sensorId);
  if (!fs.existsSync(file)) return [];
  const rows = [];
  const raw = fs.readFileSync(file, "utf-8");
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const [isoTs, rawValue] = line.split(",");
    const timestamp = new Date(isoTs);
    const time = timestamp.getTime();
    if (Number.isFinite(time) && time >= startTime && time <= endTime) {
      rows.push({ sensorId, timestamp, value: Number(rawValue) });
    }
  }
  return rows;
}

ipcMain.handle("get-sensor-history", async (_event, { sensorId, start, end }) => {
  if (!sensors.some((sensor) => sensor.id === sensorId)) {
    return { ok: false, error: "Sensor not found" };
  }
  if (!start || !end) return { ok: false, error: "Select both a start and end date/time." };
  const startTime = new Date(start);
  const endTime = new Date(end);
  if (
    !Number.isFinite(startTime.getTime()) ||
    !Number.isFinite(endTime.getTime()) ||
    startTime > endTime
  ) {
    return { ok: false, error: "Invalid date range" };
  }
  if (!databaseManager.getStatus().activeDatabase) {
    return { ok: false, error: "Connect a database to load historical readings." };
  }
  try {
    const rows = await databaseManager.getSensorReadings(sensorId, startTime, endTime);
    return { ok: true, readings: rows.filter((row) => row.sensorId === sensorId) };
  } catch (error) {
    const message = safeDatabaseError(error);
    console.error("Historical sensor query failed:", message);
    return { ok: false, error: message };
  }
});

async function readExportRows(sensorId, startTime, endTime) {
  if (databaseManager.getStatus().configured) {
    return databaseManager.getSensorReadings(sensorId, new Date(startTime), new Date(endTime));
  }
  return readSensorRows(sensorId, startTime, endTime);
}

function buildSensorSheet(workbook, sensor, rows, sheetNameOverride) {
  const sheetName =
    sheetNameOverride || (sensor.label || "Sensor").replace(/[\\/*?:[\]]/g, "").slice(0, 31);
  const sheet = workbook.addWorksheet(sheetName || "Sensor");
  sheet.columns = [{ key: "date", width: 14 }, { key: "time", width: 12 }, { key: "value", width: 18 }];

  const titleRow = sheet.addRow([`Sensor: ${sensor.label}`, `ID: ${sensor.id}`]);
  titleRow.font = { bold: true, size: 12 };
  sheet.addRow([]);
  const headerRow = sheet.addRow(["Date", "Time", `Value (${sensor.unit || ""})`]);
  headerRow.font = { bold: true };
  for (const row of rows) {
    const timestamp = row.timestamp instanceof Date ? row.timestamp : new Date(row.timestamp);
    sheet.addRow([
      timestamp.toLocaleDateString(),
      timestamp.toLocaleTimeString([], { hour12: false }),
      row.value,
    ]);
  }
  return sheet;
}

function uniqueWorksheetName(label, usedNames) {
  const base = (label || "Sensor").replace(/[\\/*?:[\]]/g, "").slice(0, 31) || "Sensor";
  let name = base;
  let suffix = 1;
  while (usedNames.has(name.toLowerCase())) {
    const ending = `_${suffix}`;
    name = `${base.slice(0, 31 - ending.length)}${ending}`;
    suffix += 1;
  }
  usedNames.add(name.toLowerCase());
  return name;
}

ipcMain.handle("export-sensor-log", async (_event, { sensorId, start, end, token }) => {
  if (!requireExportAuth(token)) return { ok: false, error: "Password required to export data." };
  const sensor = sensors.find((item) => item.id === sensorId);
  if (!sensor) return { ok: false, error: "Sensor not found" };
  const { startTime, endTime, rangeLabel } = resolveRange(start, end);
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || startTime > endTime) {
    return { ok: false, error: "Invalid date range" };
  }
  try {
    const rows = (await readExportRows(sensorId, startTime, endTime))
      .filter((row) => row.sensorId === sensorId);
    if (!rows.length) return { ok: false, error: "No data logged in the selected range" };

    const safeLabel = sensor.label.replace(/[^a-z0-9]+/gi, "_");
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: `Export ${sensor.label} log`,
      defaultPath: `${safeLabel}_${rangeLabel}.xlsx`,
      filters: [{ name: "Excel Workbook", extensions: ["xlsx"] }],
    });
    if (canceled || !filePath) return { ok: false, error: "Export cancelled" };

    const workbook = new ExcelJS.Workbook();
    buildSensorSheet(workbook, sensor, rows);
    await workbook.xlsx.writeFile(filePath);
    return { ok: true, path: filePath, count: rows.length };
  } catch (error) {
    const message = safeDatabaseError(error);
    console.error("Sensor export failed:", message);
    return { ok: false, error: message };
  }
});

ipcMain.handle("export-all-logs", async (_event, { start, end, token }) => {
  if (!requireExportAuth(token)) return { ok: false, error: "Password required to export data." };
  if (sensors.length === 0) return { ok: false, error: "No sensors configured" };
  const { startTime, endTime, rangeLabel } = resolveRange(start, end);
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || startTime > endTime) {
    return { ok: false, error: "Invalid date range" };
  }
  try {
    const perSensor = await Promise.all(sensors.map(async (sensor) => ({
      sensor,
      rows: (await readExportRows(sensor.id, startTime, endTime))
        .filter((row) => row.sensorId === sensor.id),
    })));
    const totalRows = perSensor.reduce((sum, entry) => sum + entry.rows.length, 0);
    if (!totalRows) {
      return { ok: false, error: "No data logged in the selected range for any sensor" };
    }

    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: "Export all sensor logs",
      defaultPath: `all_sensors_${rangeLabel}.xlsx`,
      filters: [{ name: "Excel Workbook", extensions: ["xlsx"] }],
    });
    if (canceled || !filePath) return { ok: false, error: "Export cancelled" };

    const workbook = new ExcelJS.Workbook();
    const usedNames = new Set();
    for (const { sensor, rows } of perSensor) {
      buildSensorSheet(workbook, sensor, rows, uniqueWorksheetName(sensor.label, usedNames));
    }
    await workbook.xlsx.writeFile(filePath);
    return { ok: true, path: filePath, count: totalRows, sensors: perSensor.length };
  } catch (error) {
    const message = safeDatabaseError(error);
    console.error("All-sensor export failed:", message);
    return { ok: false, error: message };
  }
});
