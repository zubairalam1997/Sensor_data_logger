const crypto = require("crypto");
const { connectionKey, safeDatabaseError } = require("./databaseConfig");

class DatabaseLogger {
  constructor(manager, { maxPendingReadings = 2000, batchSize = 100 } = {}) {
    this.manager = manager;
    this.maxPendingReadings = maxPendingReadings;
    this.batchSize = batchSize;
    this.pending = [];
    this.writerPromise = null;
  }

  enqueue(readings, targetConfig) {
    const manager = this.manager;
    const availableSlots = Math.max(0, this.maxPendingReadings - this.pending.length);
    const accepted = readings.slice(0, availableSlots);
    const droppedCount = readings.length - accepted.length;
    const targetKey = connectionKey(targetConfig);
    for (const reading of accepted) {
      this.pending.push({
        id: crypto.randomUUID(),
        sensorId: reading.sensorId,
        timestamp: new Date(reading.timestamp),
        value: reading.value,
        targetKey,
      });
    }
    if (droppedCount) {
      manager.status.failedWriteCount += droppedCount;
      manager.status.droppedRecordCount += droppedCount;
      manager.status.lastError =
        `${droppedCount} reading(s) dropped because the database write queue reached its ` +
        `${this.maxPendingReadings}-record limit.`;
    }
    manager._publish();
    this.flush();
  }

  async waitForIdle() {
    while (this.writerPromise) await this.writerPromise;
  }

  flush() {
    const manager = this.manager;
    if (this.writerPromise || !manager.active || manager.manualDisconnect || !this.pending.length) return;
    const active = manager.active;
    const key = connectionKey(active.config);
    if (this.pending[0].targetKey !== key) return;

    const batch = [];
    for (const reading of this.pending) {
      if (reading.targetKey !== key || batch.length >= this.batchSize) break;
      batch.push(reading);
    }
    this.writerPromise = active.adapter
      .insertSensorReadingsBatch(batch)
      .then(() => {
        this.pending.splice(0, batch.length);
        manager.status.lastSuccessfulWrite = new Date().toISOString();
        manager.status.lastError = null;
      })
      .catch(async (error) => {
        manager.status.failedWriteCount += batch.length;
        manager.status.lastError = safeDatabaseError(error);
        manager.status.state = "Logging Error";
        if (manager.active === active) manager.active = null;
        try {
          await active.adapter.disconnect();
        } catch {
          // The write error is already reported; reconnect will establish a fresh pool.
        }
      })
      .finally(() => {
        this.writerPromise = null;
        manager._publish();
        this.flush();
      });
  }
}

module.exports = DatabaseLogger;
