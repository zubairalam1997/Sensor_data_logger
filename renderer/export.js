let sensors = [];
let exportToken = null;

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (character) => {
    const entities = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
    return entities[character];
  });
}

function validateRange(startInput, endInput, statusEl) {
  const start = startInput.value;
  const end = endInput.value;
  if (start && end && new Date(start).getTime() > new Date(end).getTime()) {
    statusEl.textContent = "From date/time cannot be later than To date/time";
    statusEl.className = "export-status error";
    return null;
  }
  statusEl.textContent = "";
  statusEl.className = "export-status";
  return { start: start || null, end: end || null };
}

function renderSensors() {
  const container = document.getElementById("sensorExports");
  const noSensors = document.getElementById("noSensors");
  container.innerHTML = "";
  noSensors.style.display = sensors.length === 0 ? "block" : "none";

  for (const [index, sensor] of sensors.entries()) {
    const safeColor = /^#[0-9a-f]{6}$/i.test(sensor.color || "") ? sensor.color : "#2f6fed";
    const card = document.createElement("article");
    card.className = "export-card sensor-export-card";
    card.innerHTML = `
      <div class="sensor-export-heading">
        <span class="sensor-export-icon" style="--sensor-color:${safeColor}" aria-hidden="true">↗</span>
        <div>
          <h3>${escapeHtml(sensor.label)}</h3>
          <p>${escapeHtml(sensor.unit || "No unit")}</p>
        </div>
      </div>
      <div class="individual-range">
        <div class="field">
          <label for="sensorStart${index}">From Date &amp; Time</label>
          <input id="sensorStart${index}" type="datetime-local" class="log-start" />
        </div>
        <div class="field">
          <label for="sensorEnd${index}">To Date &amp; Time</label>
          <input id="sensorEnd${index}" type="datetime-local" class="log-end" />
        </div>
        <button type="button" class="export-btn sensor-export-btn">Download Excel</button>
      </div>
      <div class="export-status" role="status"></div>
    `;

    const startInput = card.querySelector(".log-start");
    const endInput = card.querySelector(".log-end");
    const statusEl = card.querySelector(".export-status");
    const button = card.querySelector(".sensor-export-btn");
    button.addEventListener("click", async () => {
      const range = validateRange(startInput, endInput, statusEl);
      if (!range) return;
      statusEl.textContent = "Preparing Excel file...";
      statusEl.className = "export-status loading";
      button.disabled = true;
      button.setAttribute("aria-busy", "true");
      try {
        const result = await window.api.exportSensorLog({ sensorId: sensor.id, ...range, token: exportToken });
        if (result.ok) {
          statusEl.textContent = `Export complete — ${result.count} raw row(s) saved`;
          statusEl.className = "export-status success";
        } else {
          statusEl.textContent = result.error;
          statusEl.className = "export-status error";
        }
      } catch (error) {
        statusEl.textContent = `Export failed: ${error.message || "Unexpected error"}`;
        statusEl.className = "export-status error";
      } finally {
        button.disabled = false;
        button.removeAttribute("aria-busy");
      }
    });
    container.appendChild(card);
  }
}

function setupLock() {
  const form = document.getElementById("lockForm");
  const input = document.getElementById("lockPassword");
  const status = document.getElementById("lockStatus");
  input.focus();
  document.getElementById("lockCancel").addEventListener("click", () => window.close());
  window.addEventListener("beforeunload", () => {
    if (exportToken) window.api.exportLock(exportToken);
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    status.textContent = "";
    const result = await window.api.exportUnlock(input.value);
    if (result.ok) {
      exportToken = result.token;
      input.value = "";
      document.body.classList.remove("locked");
      document.getElementById("exportLock").remove();
    } else {
      status.textContent = result.error;
      status.className = "export-status error";
      input.select();
    }
  });
}

async function init() {
  setupLock();
  try {
    sensors = await window.api.getSensors();
    renderSensors();
  } catch (error) {
    const noSensors = document.getElementById("noSensors");
    noSensors.textContent = `Unable to load sensors: ${error.message || "Unexpected error"}`;
    noSensors.style.display = "block";
    return;
  }

  window.api.onSensorsUpdated((updatedSensors) => {
    sensors = updatedSensors;
    renderSensors();
  });
  document.getElementById("backBtn").addEventListener("click", () => window.close());

  const allButton = document.getElementById("exportAllBtn");
  allButton.addEventListener("click", async () => {
    const statusEl = document.getElementById("exportAllStatus");
    const range = validateRange(
      document.getElementById("allLogStart"),
      document.getElementById("allLogEnd"),
      statusEl
    );
    if (!range) return;
    statusEl.textContent = "Preparing Excel file...";
    statusEl.className = "export-status loading";
    allButton.disabled = true;
    allButton.setAttribute("aria-busy", "true");
    try {
      const result = await window.api.exportAllLogs({ ...range, token: exportToken });
      if (result.ok) {
        statusEl.textContent =
          `Export complete — ${result.count} raw row(s) across ${result.sensors} sensor(s) saved`;
        statusEl.className = "export-status success";
      } else {
        statusEl.textContent = result.error;
        statusEl.className = "export-status error";
      }
    } catch (error) {
      statusEl.textContent = `Export failed: ${error.message || "Unexpected error"}`;
      statusEl.className = "export-status error";
    } finally {
      allButton.disabled = false;
      allButton.removeAttribute("aria-busy");
    }
  });
}

init();
