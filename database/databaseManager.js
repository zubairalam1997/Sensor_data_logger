const fs = require("fs");
const crypto = require("crypto");
const path = require("path");
const SqlServerAdapter = require("./adapters/sqlServer");
const PostgresAdapter = require("./adapters/postgres");
const MySqlAdapter = require("./adapters/mysql");
const DatabaseLogger = require("./databaseLogger");
const {
  DATABASE_LABELS,
  connectionKey,
  publicDatabaseConfig,
  safeDatabaseError,
  validateDatabaseConfig,
} = require("./databaseConfig");

const MAX_PENDING_READINGS = 2000;
const WRITE_BATCH_SIZE = 100;
const RECONNECT_INTERVAL_MS = 15000;
const FLUSH_INTERVAL_MS = 2000;
const MAX_PENDING_AVERAGES = 1000;

class DatabaseManager {
  constructor({ configPath, safeStorage, onStatus = () => {}, adapters = {} }) {
    this.configPath = configPath;
    this.safeStorage = safeStorage;
    this.onStatus = onStatus;
    this.adapters = {
      sqlserver: adapters.sqlserver || (() => new SqlServerAdapter()),
      postgres: adapters.postgres || (() => new PostgresAdapter()),
      mysql: adapters.mysql || (() => new MySqlAdapter()),
    };
    this.active = null;
    this.savedEnvelope = null;
    this.savedConfig = null;
    this.retryTimer = null;
    this.flushTimer = null;
    this.reconnecting = false;
    this.activationPromise = null;
    this.manualDisconnect = false;
    this.status = {
      state: "Disconnected",
      configured: false,
      activeDatabase: null,
      lastSuccessfulConnection: null,
      lastSuccessfulWrite: null,
      failedWriteCount: 0,
      droppedRecordCount: 0,
      pendingRecords: 0,
      lastError: null,
      loggingStatus: "Database not configured; readings are not being stored.",
    };
    this.pendingAverages = [];
    this.averageWriting = false;
    this.logger = new DatabaseLogger(this, {
      maxPendingReadings: MAX_PENDING_READINGS,
      batchSize: WRITE_BATCH_SIZE,
    });
  }

  getConfigStatus() {
    return {
      configured: Boolean(this.savedEnvelope),
      config: this.savedEnvelope ? publicDatabaseConfig(this.savedEnvelope.config) : null,
      hasSavedPassword: Boolean(this.savedEnvelope?.encryptedPassword),
      status: this.getStatus(),
    };
  }

  getStatus() {
    return {
      ...this.status,
      activeDatabase: publicDatabaseConfig(this.active?.config),
      configuredDatabase: this.savedEnvelope
        ? publicDatabaseConfig(this.savedEnvelope.config)
        : null,
      pendingRecords: this.logger.pending.length,
      configured: Boolean(this.savedEnvelope),
    };
  }

  getLoggingStatus() {
    const status = this.getStatus();
    return {
      loggingStatus: status.loggingStatus,
      lastSuccessfulWrite: status.lastSuccessfulWrite,
      failedWriteCount: status.failedWriteCount,
      droppedRecordCount: status.droppedRecordCount,
      pendingRecords: status.pendingRecords,
      lastError: status.lastError,
    };
  }

  _publish() {
    this.status.pendingRecords = this.logger.pending.length;
    this.status.configured = Boolean(this.savedEnvelope);
    if (this.status.droppedRecordCount > 0) {
      this.status.loggingStatus =
        `${this.active ? "Logging is active" : "Database is unavailable"}; ` +
        `${this.status.droppedRecordCount} reading(s) have been dropped.`;
    } else if (this.manualDisconnect) {
      this.status.loggingStatus =
        `Database manually disconnected; historical storage is stopped. ` +
        `${this.logger.pending.length} reading(s) remain pending in memory.`;
    } else if (this.active && this.logger.pending.length === 0) {
      this.status.loggingStatus = "Logging sensor readings.";
    } else if (this.active && this.logger.pending.length > 0) {
      this.status.loggingStatus = `Connected; retrying ${this.logger.pending.length} pending reading(s).`;
    } else if (this.logger.pending.length > 0) {
      this.status.loggingStatus =
        `Database unavailable; ${this.logger.pending.length} reading(s) are held in memory for retry and are not yet stored.`;
    } else if (!this.savedEnvelope) {
      this.status.loggingStatus = "Database not configured; readings are not being stored.";
    } else {
      this.status.loggingStatus = "Database unavailable; readings are not being stored.";
    }
    this.onStatus(this.getStatus());
  }

  _newAdapter(type) {
    const factory = this.adapters[type];
    if (!factory) throw new Error("Unsupported database type.");
    return factory();
  }

  _encryptionAvailable() {
    return Boolean(this.safeStorage?.isEncryptionAvailable?.());
  }

  _encryptPassword(password) {
    if (!this._encryptionAvailable()) {
      throw new Error("OS credential encryption is unavailable; database settings cannot be saved safely.");
    }
    return this.safeStorage.encryptString(password).toString("base64");
  }

  _decryptPassword(encryptedPassword) {
    if (!this._encryptionAvailable()) {
      throw new Error("OS credential encryption is unavailable; saved database credentials cannot be read.");
    }
    return this.safeStorage.decryptString(Buffer.from(encryptedPassword, "base64"));
  }

  _configWithSavedPassword(config) {
    if (config.password || !this.savedEnvelope || !this.savedConfig) return config;
    if (connectionKey(config) !== connectionKey(this.savedConfig)) return config;
    return { ...config, password: this.savedConfig.password };
  }

  async start() {
    if (fs.existsSync(this.configPath)) {
      try {
        const envelope = JSON.parse(fs.readFileSync(this.configPath, "utf8"));
        const validation = validateDatabaseConfig({ ...envelope.config, password: "" });
        if (!validation.ok || envelope.version !== 1 || !envelope.encryptedPassword) {
          throw new Error("Saved database configuration is invalid.");
        }
        this.savedEnvelope = envelope;
        this.savedConfig = {
          ...validation.config,
          password: this._decryptPassword(envelope.encryptedPassword),
        };
        this.status.state = "Reconnecting";
        this._publish();
      } catch (error) {
        this.status.state = "Connection Failed";
        this.status.lastError = error.message;
        this._publish();
      }
    } else {
      this._publish();
    }

    this.retryTimer = setInterval(() => {
      if (!this.active && this.savedConfig && !this.manualDisconnect) {
        this._restoreConnection();
      }
    }, RECONNECT_INTERVAL_MS);
    this.flushTimer = setInterval(() => {
      this.logger.flush();
      this.flushAverages();
    }, FLUSH_INTERVAL_MS);
    this.retryTimer.unref?.();
    this.flushTimer.unref?.();

    if (this.savedConfig) await this._restoreConnection();
  }

  async _restoreConnection() {
    if (
      this.reconnecting ||
      this.activationPromise ||
      this.active ||
      !this.savedConfig ||
      this.manualDisconnect
    ) return;
    this.reconnecting = true;
    this.status.state = "Reconnecting";
    this._publish();
    let adapter;
    try {
      adapter = this._newAdapter(this.savedConfig.type);
      await adapter.connect(this.savedConfig);
      await adapter.initializeDatabase();
      await adapter.testConnection();
      this.active = { adapter, config: this.savedConfig };
      adapter = null;
      this.status.state = "Connected";
      this.status.lastError = null;
      this.status.lastSuccessfulConnection = new Date().toISOString();
      this._publish();
      this.logger.flush();
    } catch (error) {
      this.status.state = "Connection Failed";
      this.status.lastError = safeDatabaseError(error);
      this._publish();
    } finally {
      if (adapter) await adapter.disconnect().catch(() => {});
      this.reconnecting = false;
    }
  }

  async testConnection(input) {
    const validation = validateDatabaseConfig(input);
    if (!validation.ok) return validation;
    const config = this._configWithSavedPassword(validation.config);
    let adapter;
    const startedAt = Date.now();
    try {
      adapter = this._newAdapter(config.type);
      await adapter.connect(config);
      await adapter.testConnection();
      return {
        ok: true,
        type: DATABASE_LABELS[config.type],
        host: config.host,
        port: config.port,
        database: config.database,
        responseTimeMs: Date.now() - startedAt,
      };
    } catch (error) {
      return { ok: false, error: safeDatabaseError(error) };
    } finally {
      if (adapter) await adapter.disconnect().catch(() => {});
    }
  }

  async connect(input) {
    if (this.activationPromise || this.reconnecting) {
      return { ok: false, error: "Another database connection operation is in progress. Try again shortly." };
    }
    const operation = this._connect(input);
    this.activationPromise = operation;
    try {
      return await operation;
    } finally {
      if (this.activationPromise === operation) this.activationPromise = null;
    }
  }

  async _connect(input) {
    const validation = validateDatabaseConfig(input);
    if (!validation.ok) return validation;
    const config = this._configWithSavedPassword(validation.config);
    const key = connectionKey(config);
    if (
      this.logger.pending.length &&
      this.logger.pending.some((reading) => reading.targetKey !== key)
    ) {
      return {
        ok: false,
        error: "Pending readings belong to the previous database. Reconnect it and wait for pending writes to finish before switching.",
      };
    }
    let encryptedPassword;
    try {
      encryptedPassword = this._encryptPassword(config.password);
    } catch (error) {
      return { ok: false, error: error.message };
    }

    const previousStatus = this.status.state;
    if (!this.active) this.status.state = "Connecting";
    this.status.lastError = null;
    this._publish();

    let candidate;
    try {
      candidate = this._newAdapter(config.type);
      await candidate.connect(config);
      await candidate.initializeDatabase();
      await candidate.testConnection();

      await this._waitForWriter();
      const envelope = {
        version: 1,
        config: publicDatabaseConfig(config),
        encryptedPassword,
      };
      this._writeEnvelope(envelope);
      const previous = this.active;
      this.active = { adapter: candidate, config };
      this.savedEnvelope = envelope;
      this.savedConfig = { ...config };
      this.manualDisconnect = false;
      candidate = null;
      this.status.state = "Connected";
      this.status.lastError = null;
      this.status.lastSuccessfulConnection = new Date().toISOString();
      this._publish();
      if (previous) await previous.adapter.disconnect().catch(() => {});
      this.logger.flush();
      return { ok: true, status: this.getStatus() };
    } catch (error) {
      if (candidate) await candidate.disconnect().catch(() => {});
      this.status.state = this.active
        ? previousStatus === "Connecting" ? "Connected" : previousStatus
        : "Connection Failed";
      this.status.lastError = safeDatabaseError(error);
      this._publish();
      return { ok: false, error: safeDatabaseError(error) };
    }
  }

  _writeEnvelope(envelope) {
    const folder = path.dirname(this.configPath);
    fs.mkdirSync(folder, { recursive: true });
    const temporaryPath = `${this.configPath}.${process.pid}.tmp`;
    fs.writeFileSync(temporaryPath, JSON.stringify(envelope, null, 2), { mode: 0o600 });
    try {
      fs.renameSync(temporaryPath, this.configPath);
    } catch (error) {
      try {
        fs.unlinkSync(temporaryPath);
      } catch {
        // Preserve the original filesystem error.
      }
      throw error;
    }
  }

  async _waitForWriter() {
    await this.logger.waitForIdle();
  }

  async disconnect() {
    if (this.activationPromise || this.reconnecting) {
      return { ok: false, error: "A database connection operation is in progress. Try again shortly." };
    }
    this.manualDisconnect = true;
    await this._waitForWriter();
    const active = this.active;
    this.active = null;
    this.status.state = "Disconnected";
    this.status.lastError = null;
    this._publish();
    if (active) {
      try {
        await active.adapter.disconnect();
      } catch (error) {
        this.status.lastError = safeDatabaseError(error);
        this._publish();
        return { ok: false, error: this.status.lastError };
      }
    }
    return { ok: true, status: this.getStatus() };
  }

  logReading(sensorId, timestamp, value) {
    this.logReadingsBatch([{ sensorId, timestamp, value }]);
  }

  logReadingsBatch(readings) {
    if (!Array.isArray(readings) || readings.length === 0) return;
    const targetConfig = this.active?.config || this.savedConfig;
    if (!targetConfig) {
      this.status.failedWriteCount += readings.length;
      this.status.lastError =
        `${readings.length} reading(s) were not stored because no database is configured.`;
      this._publish();
      return;
    }
    this.logger.enqueue(readings, targetConfig);
  }

  // 5-minute averages: queued in memory and written to sensor_averages.
  // A failed write keeps the rows queued and is retried on the next flush.
  logAverages(averages) {
    if (!Array.isArray(averages) || averages.length === 0) return;
    for (const item of averages) {
      this.pendingAverages.push({
        id: crypto.randomUUID(),
        sensorId: item.sensorId,
        windowStart: new Date(item.windowStart),
        windowEnd: new Date(item.windowEnd),
        value: item.value,
        sampleCount: item.sampleCount,
      });
    }
    if (this.pendingAverages.length > MAX_PENDING_AVERAGES) {
      this.pendingAverages.splice(0, this.pendingAverages.length - MAX_PENDING_AVERAGES);
    }
    this.flushAverages();
  }

  async flushAverages() {
    const active = this.active;
    if (
      this.averageWriting ||
      !active ||
      this.manualDisconnect ||
      !this.pendingAverages.length ||
      typeof active.adapter.insertSensorAveragesBatch !== "function"
    ) return;
    this.averageWriting = true;
    const batch = this.pendingAverages.slice(0, WRITE_BATCH_SIZE);
    try {
      await active.adapter.insertSensorAveragesBatch(batch);
      this.pendingAverages.splice(0, batch.length);
    } catch (error) {
      this.status.lastError = `Average write failed: ${safeDatabaseError(error)}`;
    } finally {
      this.averageWriting = false;
    }
    if (this.pendingAverages.length && this.active === active) this.flushAverages();
  }

  async getSensorReadings(sensorId, start, end) {
    if (!this.active) throw new Error("Database is not connected; historical readings cannot be retrieved.");
    return this.active.adapter.getSensorReadings(sensorId, start, end);
  }

  async getAllSensorReadings(start, end) {
    if (!this.active) throw new Error("Database is not connected; historical readings cannot be retrieved.");
    return this.active.adapter.getAllSensorReadings(start, end);
  }

  async shutdown() {
    clearInterval(this.retryTimer);
    clearInterval(this.flushTimer);
    await this._waitForWriter();
    const active = this.active;
    this.active = null;
    if (active) await active.adapter.disconnect();
  }
}

module.exports = DatabaseManager;
