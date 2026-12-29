let settings = null;
let sensors = [];
const charts = new Map(); // id -> Chart instance
const liveHistory = new Map();
const historicalView = new Set();
const historyRequestVersion = new Map();

const valueBar = document.getElementById("valueBar");
const chartsGrid = document.getElementById("chartsGrid");
const emptyState = document.getElementById("emptyState");
const connectionStatus = document.getElementById("connectionStatus");
const connectionText = document.getElementById("connectionText");

function formatDateTimeLocal(date) {
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
}

function formatChartTime(timestamp) {
  return new Date(Number(timestamp)).toLocaleString([], {
    month: "short",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZoneName: "short",
    hour12: false,
  });
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => {
    const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return entities[character];
  });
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
    <div class="label"><span class="sensor-status" id="status-${sensor.id}" title="Waiting for first reading…"></span>${escapeHtml(sensor.label)}</div>
    <div class="value" id="value-${sensor.id}">--</div>
    <div class="error-detail" id="error-${sensor.id}"></div>
  `;
  valueBar.appendChild(tile);

  // chart card (view only — add/remove sensors happens on the Admin page)
  const card = document.createElement("div");
  card.className = "chart-card";
  card.id = `card-${sensor.id}`;
  card.innerHTML = `
    <h3>${escapeHtml(sensor.label)} (${escapeHtml(sensor.unit || "")})</h3>
    <div class="chart-history-controls">
      <label class="field">From date/time<input type="datetime-local" class="history-start" /></label>
      <label class="field">To date/time<input type="datetime-local" class="history-end" /></label>
      <button type="button" class="history-load">Load History</button>
      <button type="button" class="history-live secondary">Show Live</button>
      <span class="history-status" role="status"></span>
    </div>
    <canvas id="chart-${sensor.id}"></canvas>
  `;
  chartsGrid.appendChild(card);

  const ctx = card.querySelector("canvas").getContext("2d");
  const chart = new Chart(ctx, {
    type: "line",
    data: {
      datasets: [
        {
          label: "Actual Sensor Readings",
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
        x: {
          type: "linear",
          ticks: {
            maxRotation: 0,
            autoSkip: true,
            maxTicksLimit: 8,
            callback: (value) => formatChartTime(value),
          },
        },
        y: {
          beginAtZero: false,
          ticks: {
            callback: (value) => `${value}${sensor.unit ? ` ${sensor.unit}` : ""}`,
          },
        },
      },
      plugins: {
        legend: { display: false },
        tooltip: {
          callbacks: {
            title: (items) =>
              items.length
                ? new Date(items[0].parsed.x).toLocaleString([], { timeZoneName: "short" })
                : "",
            label: (context) => {
              const unit = sensor.unit ? ` ${sensor.unit}` : "";
              return `${context.dataset.label}: ${context.parsed.y}${unit}`;
            },
          },
        },
      },
    },
  });
  charts.set(sensor.id, chart);
  liveHistory.set(sensor.id, []);

  const startInput = card.querySelector(".history-start");
  const endInput = card.querySelector(".history-end");
  const loadButton = card.querySelector(".history-load");
  const liveButton = card.querySelector(".history-live");
  const status = card.querySelector(".history-status");
  const now = new Date();
  startInput.value = formatDateTimeLocal(new Date(now.getTime() - 24 * 60 * 60 * 1000));
  endInput.value = formatDateTimeLocal(now);

  const invalidateHistoryRequest = () => {
    historyRequestVersion.set(sensor.id, (historyRequestVersion.get(sensor.id) || 0) + 1);
    status.classList.remove("error");
    status.textContent = historicalView.has(sensor.id)
      ? "Displayed history is unchanged; load to apply the selected range."
      : "";
  };
  startInput.addEventListener("input", invalidateHistoryRequest);
  endInput.addEventListener("input", invalidateHistoryRequest);
  liveButton.addEventListener("click", () => {
    historyRequestVersion.set(sensor.id, (historyRequestVersion.get(sensor.id) || 0) + 1);
    historicalView.delete(sensor.id);
    chart.data.datasets[0].data = liveHistory.get(sensor.id) || [];
    status.classList.remove("error");
    status.textContent = "";
    chart.update("none");
  });
  loadButton.addEventListener("click", async () => {
    const start = new Date(startInput.value);
    const end = new Date(endInput.value);
    if (
      !startInput.value ||
      !endInput.value ||
      !Number.isFinite(start.getTime()) ||
      !Number.isFinite(end.getTime()) ||
      start > end
    ) {
      status.textContent = "Select a valid start and end date/time.";
      status.classList.add("error");
      return;
    }

    const requestVersion = (historyRequestVersion.get(sensor.id) || 0) + 1;
    historyRequestVersion.set(sensor.id, requestVersion);
    loadButton.disabled = true;
    status.classList.remove("error");
    status.textContent = "Loading historical readings...";
    try {
      const result = await window.api.getSensorHistory({
        sensorId: sensor.id,
        start: start.toISOString(),
        end: end.toISOString(),
      });
      if (historyRequestVersion.get(sensor.id) !== requestVersion) return;
      if (!result.ok) {
        status.textContent = result.error;
        status.classList.add("error");
        return;
      }
      chart.data.datasets[0].data = result.readings.map((row) => ({
        x: new Date(row.timestamp).getTime(),
        y: row.value,
        readingId: row.readingId || row.reading_id,
      }));
      chart.data.datasets[0].data.sort((left, right) => left.x - right.x);
      historicalView.add(sensor.id);
      status.textContent = result.readings.length
        ? `${result.readings.length} reading(s) loaded.`
        : "No readings in this date range.";
      chart.update("none");
    } catch (error) {
      if (historyRequestVersion.get(sensor.id) === requestVersion) {
        status.textContent = `Unable to load history: ${error.message || "Unexpected error"}`;
        status.classList.add("error");
      }
    } finally {
      loadButton.disabled = false;
    }
  });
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
  liveHistory.delete(id);
  historicalView.delete(id);
  historyRequestVersion.delete(id);
  renderEmptyState();
}

// Applied when the Admin page adds/removes a sensor elsewhere, so the
// dashboard's graphs stay in sync without a manual refresh.
function syncSensors(updatedSensors) {
  for (const sensor of sensors) {
    const updated = updatedSensors.find((item) => item.id === sensor.id);
    if (!updated || JSON.stringify(updated) !== JSON.stringify(sensor)) removeSensorUI(sensor.id);
  }
  for (const sensor of updatedSensors) {
    if (!document.getElementById(`tile-${sensor.id}`)) createSensorUI(sensor);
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
  const points = liveHistory.get(id) || [];
  points.push({ x: Number(timestamp), y: error ? null : value });
  if (points.length > historyLength) {
    points.shift();
  }
  liveHistory.set(id, points);
  if (!historicalView.has(id)) {
    chart.data.datasets[0].data = points;
    chart.update("none");
  }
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
  document.getElementById("exportBtn").addEventListener("click", () => {
    window.api.openExportWindow();
  });
}

init();
