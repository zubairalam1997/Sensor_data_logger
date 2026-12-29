const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const DatabaseManager = require("../database/databaseManager");
const {
  DATABASE_LABELS,
  DEFAULT_PORTS,
  safeDatabaseError,
  validateDatabaseConfig,
} = require("../database/databaseConfig");

const validConfig = {
  type: "sqlserver",
  host: "localhost",
  port: 1433,
  database: "sensor_history",
  username: "dashboard_user",
  password: "top-secret",
  authenticationMode: "sql",
  encrypt: true,
  trustServerCertificate: false,
  instanceName: "",
};

function createHarness({ failHost } = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "modbus-dashboard-db-"));
  const configPath = path.join(directory, "database-config.json");
  const instances = [];
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (value) => Buffer.from(`encrypted:${value}`),
    decryptString: (value) => value.toString().replace(/^encrypted:/, ""),
  };

  class FakeAdapter {
    constructor() {
      this.writes = [];
      this.writeAttempts = [];
      this.closed = false;
      instances.push(this);
    }

    async connect(config) {
      this.config = config;
      if (config.host === failHost) {
        const error = new Error("host could not be reached");
        error.code = "ECONNREFUSED";
        throw error;
      }
    }

    async initializeDatabase() {
      this.initialized = true;
    }

    async testConnection() {
      this.tested = true;
    }

    async insertSensorReadingsBatch(readings) {
      this.writeAttempts.push(readings.map((reading) => reading.id));
      this.writes.push(...readings);
    }

    async getSensorReadings() {
      return [];
    }

    async getAllSensorReadings() {
      return [];
    }

    async disconnect() {
      this.closed = true;
    }
  }

  const manager = new DatabaseManager({
    configPath,
    safeStorage,
    adapters: {
      sqlserver: () => new FakeAdapter(),
      postgres: () => new FakeAdapter(),
      mysql: () => new FakeAdapter(),
    },
  });

  return {
    directory,
    configPath,
    instances,
    manager,
    async cleanup() {
      await manager.shutdown();
      fs.rmSync(directory, { recursive: true, force: true });
    },
  };
}

test("validates supported database types and rejects invalid ports", () => {
  assert.deepEqual(DEFAULT_PORTS, { sqlserver: 1433, postgres: 5432, mysql: 3306 });
  for (const type of Object.keys(DEFAULT_PORTS)) {
    const result = validateDatabaseConfig({
      ...validConfig,
      type,
      port: DEFAULT_PORTS[type],
    });
    assert.equal(result.ok, true);
  }
  assert.equal(DATABASE_LABELS.sqlserver, "Microsoft SQL Server");
  assert.equal(validateDatabaseConfig({ ...validConfig, port: 70000 }).ok, false);
  assert.equal(
    validateDatabaseConfig({ ...validConfig, authenticationMode: "windows" }).ok,
    false
  );
});

test("SQL Server config uses encrypted TCP defaults and ignores legacy instance options", () => {
  const result = validateDatabaseConfig({
    ...validConfig,
    instanceName: "SQLEXPRESS",
    encrypt: false,
    trustServerCertificate: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.config.instanceName, undefined);
  assert.equal(result.config.encrypt, undefined);
  assert.equal(result.config.trustServerCertificate, false);
});

test("PostgreSQL config retains saved SSL settings", () => {
  const result = validateDatabaseConfig({
    ...validConfig,
    type: "postgres",
    sslEnabled: true,
    trustServerCertificate: true,
  });
  assert.equal(result.ok, true);
  assert.equal(result.config.sslEnabled, true);
  assert.equal(result.config.trustServerCertificate, true);
});

test("connection test verifies the driver without saving or initializing tables", async () => {
  const harness = createHarness();
  try {
    await harness.manager.start();
    const result = await harness.manager.testConnection(validConfig);
    assert.equal(result.ok, true);
    assert.equal(result.type, "Microsoft SQL Server");
    assert.equal(harness.instances[0].tested, true);
    assert.equal(harness.instances[0].initialized, undefined);
    assert.equal(harness.instances[0].closed, true);
    assert.equal(fs.existsSync(harness.configPath), false);
  } finally {
    await harness.cleanup();
  }
});

test("connection activation encrypts the password and never returns it to status", async () => {
  const harness = createHarness();
  try {
    await harness.manager.start();
    const result = await harness.manager.connect(validConfig);
    assert.equal(result.ok, true);
    assert.equal(harness.instances[0].initialized, true);
    assert.equal(harness.manager.getStatus().state, "Connected");
    assert.equal(JSON.stringify(harness.manager.getConfigStatus()).includes(validConfig.password), false);
    const saved = fs.readFileSync(harness.configPath, "utf8");
    assert.equal(saved.includes(validConfig.password), false);
    assert.equal(JSON.parse(saved).encryptedPassword.length > 0, true);
  } finally {
    await harness.cleanup();
  }
});

test("historical reads reuse the active adapter with the selected sensor and range", async () => {
  const harness = createHarness();
  try {
    await harness.manager.start();
    assert.equal((await harness.manager.connect(validConfig)).ok, true);
    const adapter = harness.instances[0];
    const start = new Date("2026-12-29T10:00:00.000Z");
    const end = new Date("2026-12-29T10:05:00.000Z");
    let query;
    adapter.getSensorReadings = async (...args) => {
      query = args;
      return [{ sensorId: args[0], timestamp: start, value: 27 }];
    };

    const result = await harness.manager.getSensorReadings("temperature-1", start, end);

    assert.deepEqual(query, ["temperature-1", start, end]);
    assert.equal(result[0].sensorId, "temperature-1");
    assert.equal(harness.instances.length, 1);
  } finally {
    await harness.cleanup();
  }
});

test("failed database switch leaves the active connection and saved configuration intact", async () => {
  const harness = createHarness({ failHost: "unreachable.example" });
  try {
    await harness.manager.start();
    assert.equal((await harness.manager.connect(validConfig)).ok, true);
    const previousConfig = fs.readFileSync(harness.configPath, "utf8");
    const failed = await harness.manager.connect({
      ...validConfig,
      host: "unreachable.example",
      password: "another-secret",
    });
    assert.equal(failed.ok, false);
    assert.equal(failed.error.includes("another-secret"), false);
    assert.equal(harness.manager.getStatus().activeDatabase.host, "localhost");
    assert.equal(fs.readFileSync(harness.configPath, "utf8"), previousConfig);
  } finally {
    await harness.cleanup();
  }
});

test("readings are batched and pending IDs are reused when writes are retried", async () => {
  const harness = createHarness();
  try {
    await harness.manager.start();
    await harness.manager.connect(validConfig);
    harness.instances[0].insertSensorReadingsBatch = async (readings) => {
      harness.instances[0].writeAttempts.push(readings.map((reading) => reading.id));
      const error = new Error("connection reset");
      error.code = "ECONNRESET";
      throw error;
    };
    harness.manager.logReadingsBatch([
      { sensorId: "sensor-a", timestamp: Date.now(), value: 12.5 },
      { sensorId: "sensor-b", timestamp: Date.now(), value: 9.25 },
    ]);
    await harness.manager.logger.waitForIdle();
    assert.equal(harness.manager.getStatus().pendingRecords, 2);
    assert.equal(harness.manager.getStatus().state, "Logging Error");

    assert.equal((await harness.manager.connect(validConfig)).ok, true);
    await harness.manager.logger.waitForIdle();
    const firstIds = harness.instances[0].writeAttempts[0];
    const retriedIds = harness.instances[1].writeAttempts[0];
    assert.deepEqual(retriedIds, firstIds);
    assert.equal(harness.manager.getStatus().pendingRecords, 0);
  } finally {
    await harness.cleanup();
  }
});

test("database errors are reduced to safe messages without credentials", () => {
  const error = new Error("access denied for password top-secret");
  error.code = "ER_ACCESS_DENIED_ERROR";
  const message = safeDatabaseError(error);
  assert.equal(message, "Authentication failed. Check the database username and password.");
  assert.equal(message.includes("top-secret"), false);
});
