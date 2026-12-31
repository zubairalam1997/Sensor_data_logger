function toUtcDateTime(date) {
  return date.toISOString().slice(0, 23).replace("T", " ");
}

class MySqlAdapter {
  constructor(mysql = require("mysql2/promise")) {
    this.mysql = mysql;
    this.pool = null;
  }

  async connect(config) {
    const pool = this.mysql.createPool({
      host: config.host,
      port: config.port,
      database: config.database,
      user: config.username,
      password: config.password,
      waitForConnections: true,
      connectionLimit: 10,
      queueLimit: 100,
      connectTimeout: 10000,
      timezone: "Z",
      ssl: config.sslEnabled
        ? { rejectUnauthorized: !config.trustServerCertificate }
        : undefined,
    });
    try {
      const connection = await pool.getConnection();
      try {
        await connection.query("SELECT 1 AS result");
      } finally {
        connection.release();
      }
      this.pool = pool;
    } catch (error) {
      await pool.end().catch(() => {});
      throw error;
    }
  }

  async testConnection(config) {
    if (config) {
      const candidate = new MySqlAdapter(this.mysql);
      try {
        await candidate.connect(config);
        await candidate.testConnection();
        return true;
      } finally {
        await candidate.disconnect();
      }
    }
    if (!this.pool) throw new Error("Database pool is not connected.");
    await this.pool.query("SELECT 1 AS result");
  }

  getConnectionStatus() {
    return { connected: Boolean(this.pool) };
  }

  async initializeDatabase() {
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS sensor_readings (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        reading_id CHAR(36) NOT NULL UNIQUE,
        sensor_id VARCHAR(255) NOT NULL,
        timestamp DATETIME(3) NOT NULL,
        value DOUBLE NOT NULL,
        INDEX IX_sensor_readings_sensor_timestamp (sensor_id, timestamp)
      ) ENGINE=InnoDB;
    `);
    const [indexes] = await this.pool.query(
      `SELECT COUNT(*) AS indexCount
       FROM information_schema.statistics
       WHERE table_schema = DATABASE()
         AND table_name = 'sensor_readings'
         AND index_name = 'IX_sensor_readings_sensor_timestamp';`
    );
    if (Number(indexes[0].indexCount) === 0) {
      await this.pool.query(
        `CREATE INDEX IX_sensor_readings_sensor_timestamp
         ON sensor_readings(sensor_id, timestamp);`
      );
    }
    await this.pool.query(`
      CREATE TABLE IF NOT EXISTS sensor_averages (
        id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
        average_id CHAR(36) NOT NULL UNIQUE,
        sensor_id VARCHAR(255) NOT NULL,
        window_start DATETIME(3) NOT NULL,
        window_end DATETIME(3) NOT NULL,
        average_value DOUBLE NOT NULL,
        sample_count INT NOT NULL,
        INDEX IX_sensor_averages_sensor_window (sensor_id, window_end)
      ) ENGINE=InnoDB;
    `);
  }

  async insertSensorReadingsBatch(readings) {
    if (!this.pool) throw new Error("Database pool is not connected.");
    const batchSize = 100;
    for (let offset = 0; offset < readings.length; offset += batchSize) {
      const batch = readings.slice(offset, offset + batchSize);
      const values = [];
      const placeholders = batch.map((reading) => {
        values.push(reading.id, reading.sensorId, toUtcDateTime(reading.timestamp), reading.value);
        return "(?, ?, ?, ?)";
      });
      await this.pool.query(
        `INSERT INTO sensor_readings (reading_id, sensor_id, timestamp, value)
         VALUES ${placeholders.join(",")}
         ON DUPLICATE KEY UPDATE reading_id = sensor_readings.reading_id;`,
        values
      );
    }
  }

  async insertSensorAveragesBatch(averages) {
    if (!this.pool) throw new Error("Database pool is not connected.");
    for (const item of averages) {
      await this.pool.query(
        `INSERT INTO sensor_averages
           (average_id, sensor_id, window_start, window_end, average_value, sample_count)
         VALUES (?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE average_id = sensor_averages.average_id;`,
        [
          item.id,
          item.sensorId,
          toUtcDateTime(item.windowStart),
          toUtcDateTime(item.windowEnd),
          item.value,
          item.sampleCount,
        ]
      );
    }
  }

  async getSensorReadings(sensorId, start, end) {
    const [rows] = await this.pool.query(
      `SELECT reading_id AS readingId, sensor_id AS sensorId, timestamp, value
       FROM sensor_readings
       WHERE sensor_id = ? AND timestamp >= ? AND timestamp <= ?
       ORDER BY timestamp, id;`,
      [sensorId, toUtcDateTime(start), toUtcDateTime(end)]
    );
    return rows;
  }

  async getAllSensorReadings(start, end) {
    const [rows] = await this.pool.query(
      `SELECT reading_id AS readingId, sensor_id AS sensorId, timestamp, value
       FROM sensor_readings
       WHERE timestamp >= ? AND timestamp <= ?
       ORDER BY sensor_id, timestamp, id;`,
      [toUtcDateTime(start), toUtcDateTime(end)]
    );
    return rows;
  }

  async disconnect() {
    const pool = this.pool;
    this.pool = null;
    if (pool) await pool.end();
  }
}

module.exports = MySqlAdapter;
