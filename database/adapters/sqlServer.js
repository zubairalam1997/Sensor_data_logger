class SqlServerAdapter {
  constructor(driver = require("mssql")) {
    this.driver = driver;
    this.pool = null;
  }

  async connect(config) {
    const options = {
      server: config.host,
      database: config.database,
      user: config.username,
      password: config.password,
      port: config.port,
      pool: { max: 10, min: 0, idleTimeoutMillis: 30000 },
      options: {
        encrypt: true,
        trustServerCertificate: false,
        enableArithAbort: true,
        connectTimeout: 10000,
        requestTimeout: 15000,
      },
    };

    const pool = new this.driver.ConnectionPool(options);
    try {
      await pool.connect();
      await pool.request().query("SELECT 1 AS result");
      this.pool = pool;
    } catch (error) {
      await pool.close().catch(() => {});
      throw error;
    }
  }

  async testConnection(config) {
    if (config) {
      const candidate = new SqlServerAdapter(this.driver);
      try {
        await candidate.connect(config);
        await candidate.testConnection();
        return true;
      } finally {
        await candidate.disconnect();
      }
    }
    if (!this.pool) throw new Error("Database pool is not connected.");
    await this.pool.request().query("SELECT 1 AS result");
  }

  getConnectionStatus() {
    return { connected: Boolean(this.pool) };
  }

  async initializeDatabase() {
    const request = this.pool.request();
    await request.query(`
      IF OBJECT_ID(N'dbo.sensor_readings', N'U') IS NULL
      BEGIN
        CREATE TABLE dbo.sensor_readings (
          id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
          reading_id UNIQUEIDENTIFIER NOT NULL UNIQUE,
          sensor_id NVARCHAR(255) NOT NULL,
          [timestamp] DATETIME2(3) NOT NULL,
          [value] FLOAT(53) NOT NULL
        );
      END;
      IF NOT EXISTS (
        SELECT 1 FROM sys.indexes
        WHERE name = N'IX_sensor_readings_sensor_timestamp'
          AND object_id = OBJECT_ID(N'dbo.sensor_readings')
      )
      BEGIN
        CREATE INDEX IX_sensor_readings_sensor_timestamp
          ON dbo.sensor_readings(sensor_id, [timestamp]);
      END;
      IF OBJECT_ID(N'dbo.sensor_averages', N'U') IS NULL
      BEGIN
        CREATE TABLE dbo.sensor_averages (
          id BIGINT IDENTITY(1,1) NOT NULL PRIMARY KEY,
          average_id UNIQUEIDENTIFIER NOT NULL UNIQUE,
          sensor_id NVARCHAR(255) NOT NULL,
          window_start DATETIME2(3) NOT NULL,
          window_end DATETIME2(3) NOT NULL,
          average_value FLOAT(53) NOT NULL,
          sample_count INT NOT NULL
        );
        CREATE INDEX IX_sensor_averages_sensor_window
          ON dbo.sensor_averages(sensor_id, window_end);
      END;
    `);
  }

  async insertSensorAveragesBatch(averages) {
    if (!this.pool) throw new Error("Database pool is not connected.");
    const transaction = new this.driver.Transaction(this.pool);
    await transaction.begin();
    try {
      for (const item of averages) {
        const request = new this.driver.Request(transaction);
        request.input("averageId", this.driver.UniqueIdentifier, item.id);
        request.input("sensorId", this.driver.NVarChar(255), item.sensorId);
        request.input("windowStart", this.driver.DateTime2(3), item.windowStart);
        request.input("windowEnd", this.driver.DateTime2(3), item.windowEnd);
        request.input("value", this.driver.Float, item.value);
        request.input("sampleCount", this.driver.Int, item.sampleCount);
        await request.query(`
          IF NOT EXISTS (SELECT 1 FROM dbo.sensor_averages WHERE average_id = @averageId)
            INSERT INTO dbo.sensor_averages
              (average_id, sensor_id, window_start, window_end, average_value, sample_count)
            VALUES (@averageId, @sensorId, @windowStart, @windowEnd, @value, @sampleCount);
        `);
      }
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  async insertSensorReadingsBatch(readings) {
    if (!this.pool) throw new Error("Database pool is not connected.");
    const transaction = new this.driver.Transaction(this.pool);
    await transaction.begin();
    try {
      for (const reading of readings) {
        const request = new this.driver.Request(transaction);
        request.input("readingId", this.driver.UniqueIdentifier, reading.id);
        request.input("sensorId", this.driver.NVarChar(255), reading.sensorId);
        request.input("timestamp", this.driver.DateTime2(3), reading.timestamp);
        request.input("value", this.driver.Float, reading.value);
        await request.query(`
          IF NOT EXISTS (SELECT 1 FROM dbo.sensor_readings WHERE reading_id = @readingId)
            INSERT INTO dbo.sensor_readings (reading_id, sensor_id, [timestamp], [value])
            VALUES (@readingId, @sensorId, @timestamp, @value);
        `);
      }
      await transaction.commit();
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  }

  async getSensorReadings(sensorId, start, end) {
    const request = this.pool.request();
    request.input("sensorId", this.driver.NVarChar(255), sensorId);
    request.input("start", this.driver.DateTime2(3), start);
    request.input("end", this.driver.DateTime2(3), end);
    const result = await request.query(`
      SELECT reading_id AS readingId, sensor_id AS sensorId, [timestamp] AS timestamp, [value] AS value
      FROM dbo.sensor_readings
      WHERE sensor_id = @sensorId AND [timestamp] >= @start AND [timestamp] <= @end
      ORDER BY [timestamp], id;
    `);
    return result.recordset;
  }

  async getAllSensorReadings(start, end) {
    const request = this.pool.request();
    request.input("start", this.driver.DateTime2(3), start);
    request.input("end", this.driver.DateTime2(3), end);
    const result = await request.query(`
      SELECT reading_id AS readingId, sensor_id AS sensorId, [timestamp] AS timestamp, [value] AS value
      FROM dbo.sensor_readings
      WHERE [timestamp] >= @start AND [timestamp] <= @end
      ORDER BY sensor_id, [timestamp], id;
    `);
    return result.recordset;
  }

  async disconnect() {
    const pool = this.pool;
    this.pool = null;
    if (pool) await pool.close();
  }
}

module.exports = SqlServerAdapter;
