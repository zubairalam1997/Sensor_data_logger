const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  getSensors: () => ipcRenderer.invoke("get-sensors"),
  getSensorAverages: () => ipcRenderer.invoke("get-sensor-averages"),
  getSettings: () => ipcRenderer.invoke("get-settings"),
  getConnectionStatus: () => ipcRenderer.invoke("get-connection-status"),
  getSensorHistory: (payload) => ipcRenderer.invoke("get-sensor-history", payload),
  listPorts: () => ipcRenderer.invoke("list-ports"),
  reconnect: () => ipcRenderer.invoke("reconnect"),
  exportSensorLog: (payload) => ipcRenderer.invoke("export-sensor-log", payload),
  exportAllLogs: (payload) => ipcRenderer.invoke("export-all-logs", payload),
  exportUnlock: (password) => ipcRenderer.invoke("export-unlock", { password }),
  exportLock: (token) => ipcRenderer.invoke("export-lock", { token }),
  openAdminWindow: () => ipcRenderer.invoke("open-admin-window"),
  openExportWindow: () => ipcRenderer.invoke("open-export-window"),

  // Admin auth
  adminLogin: (username, password) => ipcRenderer.invoke("admin-login", { username, password }),
  adminLogout: (token) => ipcRenderer.invoke("admin-logout", { token }),
  adminChangePassword: (token, currentPassword, newPassword) =>
    ipcRenderer.invoke("admin-change-password", { token, currentPassword, newPassword }),
  databaseGetConfigStatus: (token) =>
    ipcRenderer.invoke("database-get-config-status", { token }),
  databaseTestConnection: (token, config) =>
    ipcRenderer.invoke("database-test-connection", { token, config }),
  databaseConnect: (token, config) =>
    ipcRenderer.invoke("database-connect", { token, config }),
  databaseDisconnect: (token) =>
    ipcRenderer.invoke("database-disconnect", { token }),
  databaseGetStatus: (token) =>
    ipcRenderer.invoke("database-get-status", { token }),
  databaseGetLoggingStatus: (token) =>
    ipcRenderer.invoke("database-get-logging-status", { token }),

  // Mutating calls: require an admin session token
  addSensor: (token, sensor) => ipcRenderer.invoke("add-sensor", { token, sensor }),
  removeSensor: (token, id) => ipcRenderer.invoke("remove-sensor", { token, id }),
  updateSettings: (token, settings) => ipcRenderer.invoke("update-settings", { token, settings }),

  onSensorData: (callback) => {
    ipcRenderer.on("sensor-data", (_event, payload) => callback(payload));
  },
  onSensorAverage: (callback) => {
    ipcRenderer.on("sensor-average", (_event, payload) => callback(payload));
  },
  onConnectionStatus: (callback) => {
    ipcRenderer.on("connection-status", (_event, payload) => callback(payload));
  },
  onSensorsUpdated: (callback) => {
    ipcRenderer.on("sensors-updated", (_event, payload) => callback(payload));
  },
  onSettingsUpdated: (callback) => {
    ipcRenderer.on("settings-updated", (_event, payload) => callback(payload));
  },
  onDatabaseStatusUpdated: (callback) => {
    ipcRenderer.on("database-status-updated", (_event, payload) => callback(payload));
  },
});
