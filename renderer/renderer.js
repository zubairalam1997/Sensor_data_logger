let settings = null;
let sensors = [];
const charts = new Map(); // id -> Chart instance

const valueBar = document.getElementById("valueBar");
const chartsGrid = document.getElementById("chartsGrid");
const emptyState = document.getElementById("emptyState");
const connectionStatus = document.getElementById("connectionStatus");
const connectionText = document.getElementById("connectionText");

function fmtTime(ts) {
  return new Date(ts).toLocaleTimeString([], { hour12: false });
}

function renderEmptyState() {
  emptyState.style.display = sensors.length === 0 ? "block" : "none";
}

function setSensorOnline(id, online) {
  const dot = document.getElementById(`status-${id}`);
  if (!dot) return;
  dot.classList.toggle("online", online === true);
  dot.classList.toggle("offline", online === false);
  dot.title = online === false ? "Not responding" : online === true ? "Responding" : "Waiting for first reading…";
}

function createSensorUI(sensor) {
  // value tile
  const tile = document.createElement("div");
  tile.className = "value-tile";
  tile.id = `tile-${sensor.id}`;
  tile.innerHTML = `
    <div class="label"><span class="sensor-status" id="status-${sensor.id}" title="Waiting for first reading…"></span>${sensor.label}</div>
    <div class="value" id="value-${sensor.id}">--</div>
    <div class="error-detail" id="error-${sensor.id}"></div>
  `;
  valueBar.appendChild(tile);

  // chart card (view only — add/remove sensors happens on the Admin page)
  const card = document.createElement("div");
  card.className = "chart-card";
  card.id = `card-${sensor.id}`;
  card.innerHTML = `<h3>${sensor.label} (${sensor.unit || ""})</h3><canvas id="chart-${sensor.id}"></canvas>`;
  chartsGrid.appendChild(card);

  const ctx = card.querySelector("canvas").getContext("2d");
  const chart = new Chart(ctx, {
    type: "line",
    data: {
      labels: [],
      datasets: [
        {
          label: sensor.label,
          data: [],
          borderColor: sensor.color || "#2f6fed",
          backgroundColor: "transparent",
          borderWidth: 1.6,
          pointRadius: 0,
          tension: 0.15,
          spanGaps: true,
        },
      ],
    },
    options: {
      animation: false,
      responsive: true,
      maintainAspectRatio: false,
      scales: {
        x: { ticks: { maxRotation: 0, autoSkip: true, maxTicksLimit: 8 } },
        y: { beginAtZero: false },
      },
      plugins: { legend: { display: false } },
    },
  });
  charts.set(sensor.id, chart);
  renderEmptyState();
}

function removeSensorUI(id) {
  document.getElementById(`tile-${id}`)?.remove();
  document.getElementById(`card-${id}`)?.remove();
  const chart = charts.get(id);
  if (chart) {
    chart.destroy();
    charts.delete(id);
  }
  renderEmptyState();
}

// Applied when the Admin page adds/removes a sensor elsewhere, so the
// dashboard's graphs stay in sync without a manual refresh.
function syncSensors(updatedSensors) {
  const updatedIds = new Set(updatedSensors.map((s) => s.id));
  for (const sensor of sensors) {
    if (!updatedIds.has(sensor.id)) removeSensorUI(sensor.id);
  }
  const existingIds = new Set(sensors.map((s) => s.id));
  for (const sensor of updatedSensors) {
    if (!existingIds.has(sensor.id)) createSensorUI(sensor);
  }
  sensors = updatedSensors;
  renderEmptyState();
}

function handleSensorData({ id, value, timestamp, error }) {
  const valueEl = document.getElementById(`value-${id}`);
  const sensor = sensors.find((s) => s.id === id);
  if (!valueEl || !sensor) return;

  const errorEl = document.getElementById(`error-${id}`);
  if (error) {
    valueEl.textContent = "ERROR";
    valueEl.classList.add("error");
    if (errorEl) errorEl.textContent = error;
    setSensorOnline(id, false);
  } else {
    valueEl.textContent = `${value.toFixed(2)} ${sensor.unit || ""}`;
    valueEl.classList.remove("error");
    if (errorEl) errorEl.textContent = "";
    setSensorOnline(id, true);
  }

  const chart = charts.get(id);
  if (!chart) return;
  const historyLength = settings?.historyLength || 120;
  chart.data.labels.push(fmtTime(timestamp));
  chart.data.datasets[0].data.push(error ? null : value);
  if (chart.data.labels.length > historyLength) {
    chart.data.labels.shift();
    chart.data.datasets[0].data.shift();
  }
  chart.update("none");
}

function handleConnectionStatus({ connected, error, port }) {
  connectionStatus.classList.toggle("connected", !!connected);
  connectionText.textContent = connected
    ? `Connected (${port})`
    : `Disconnected${error ? " — " + error : ""}`;

  // While the serial port itself is down, no per-sensor reads happen at
  // all, so mark every sensor offline instead of leaving a stale status.
  if (!connected) {
    for (const sensor of sensors) {
      setSensorOnline(sensor.id, false);
      const valueEl = document.getElementById(`value-${sensor.id}`);
      const errorEl = document.getElementById(`error-${sensor.id}`);
      if (valueEl) {
        valueEl.textContent = "ERROR";
        valueEl.classList.add("error");
      }
      if (errorEl) errorEl.textContent = error || "Serial port disconnected";
    }
  } else {
    // Connection just came back up — clear the forced "disconnected" state
    // right away instead of waiting for each sensor's next reading to land.
    for (const sensor of sensors) {
      setSensorOnline(sensor.id, null);
      const valueEl = document.getElementById(`value-${sensor.id}`);
      const errorEl = document.getElementById(`error-${sensor.id}`);
      if (valueEl && valueEl.textContent === "ERROR") {
        valueEl.textContent = "--";
        valueEl.classList.remove("error");
      }
      if (errorEl && errorEl.textContent === "Serial port disconnected") {
        errorEl.textContent = "";
      }
    }
  }
}

async function init() {
  settings = await window.api.getSettings();
  sensors = await window.api.getSensors();

  for (const sensor of sensors) createSensorUI(sensor);
  renderEmptyState();

  window.api.onSensorData(handleSensorData);
  window.api.onConnectionStatus(handleConnectionStatus);
  window.api.onSensorsUpdated(syncSensors);
  handleConnectionStatus(await window.api.getConnectionStatus());
  window.api.onSettingsUpdated((updatedSettings) => {
    settings = updatedSettings;
  });

  document.getElementById("adminBtn").addEventListener("click", () => {
    window.api.openAdminWindow();
  });
}

init();
