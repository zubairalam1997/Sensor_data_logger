const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("api", {
  getSensors: () => ipcRenderer.invoke("get-sensors"),
  getSettings: () => ipcRenderer.invoke("get-settings"),
  getConnectionStatus: () => ipcRenderer.invoke("get-connection-status"),
  listPorts: () => ipcRenderer.invoke("list-ports"),
  reconnect: () => ipcRenderer.invoke("reconnect"),
  exportSensorLog: (payload) => ipcRenderer.invoke("export-sensor-log", payload),
  exportAllLogs: (payload) => ipcRenderer.invoke("export-all-logs", payload),
  openAdminWindow: () => ipcRenderer.invoke("open-admin-window"),

  // Admin auth
  adminLogin: (username, password) => ipcRenderer.invoke("admin-login", { username, password }),
  adminLogout: (token) => ipcRenderer.invoke("admin-logout", { token }),
  adminChangePassword: (token, currentPassword, newPassword) =>
    ipcRenderer.invoke("admin-change-password", { token, currentPassword, newPassword }),

  // Mutating calls: require an admin session token
  addSensor: (token, sensor) => ipcRenderer.invoke("add-sensor", { token, sensor }),
  removeSensor: (token, id) => ipcRenderer.invoke("remove-sensor", { token, id }),
  updateSettings: (token, settings) => ipcRenderer.invoke("update-settings", { token, settings }),

  onSensorData: (callback) => {
    ipcRenderer.on("sensor-data", (_event, payload) => callback(payload));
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
});
