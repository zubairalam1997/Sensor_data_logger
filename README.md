# Sensor_data_logger

Emission_chamber sensor data logger with aritmetic mean trend

## Database history

Open **Admin → Database Configuration** to configure PostgreSQL, Microsoft SQL
Server, or MySQL. Use **Test Connection** before connecting. On connection, the
app creates the `sensor_readings` table and its sensor/timestamp index if they
are missing. Sensor readings continue to be polled and written to the existing
CSV logs; when a database is connected, valid readings are also queued and
written there in batches.

Database passwords are encrypted with Electron `safeStorage` and saved with
the database configuration in the operating system's per-user application data
directory. Passwords are not returned to renderer code. Historical graph
queries require an active database connection; the Export Data page continues
to export existing CSV logs when no database has been configured and otherwise
exports the selected database's raw readings.

## Export and history

Use **Export Data** on the dashboard to export one sensor or all sensors to an
Excel workbook. Choose an optional start and end date/time; all-sensor exports
create one worksheet per configured sensor. On a chart, choose a date/time
range and select **Load History** to view stored database readings, or **Show
Live** to return to the ongoing Modbus trend.

## Tests

Run `npm test` for the database configuration, adapter, logging, and preload
IPC tests. Provider connections require a reachable database server and valid
credentials; they are not exercised by the automated tests.
