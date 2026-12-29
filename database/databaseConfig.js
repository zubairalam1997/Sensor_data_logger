const DEFAULT_PORTS = Object.freeze({
  sqlserver: 1433,
  postgres: 5432,
  mysql: 3306,
});

const DATABASE_LABELS = Object.freeze({
  sqlserver: "Microsoft SQL Server",
  postgres: "PostgreSQL",
  mysql: "MySQL",
});

function validateDatabaseConfig(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, error: "Enter a database configuration." };
  }

  const type = input.type;
  if (!Object.prototype.hasOwnProperty.call(DEFAULT_PORTS, type)) {
    return { ok: false, error: "Select a supported database type." };
  }

  const host = typeof input.host === "string" ? input.host.trim() : "";
  const database = typeof input.database === "string" ? input.database.trim() : "";
  const username = typeof input.username === "string" ? input.username.trim() : "";
  const password = typeof input.password === "string" ? input.password : "";
  const port = Number(input.port);

  if (!host) return { ok: false, error: "Server address is required." };
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    return { ok: false, error: "Port must be a number between 1 and 65535." };
  }
  if (!database) return { ok: false, error: "Database name is required." };
  if (!username) return { ok: false, error: "Username is required." };
  if (password.length > 4096) return { ok: false, error: "Password is too long." };
  if (type === "sqlserver" && input.authenticationMode && input.authenticationMode !== "sql") {
    return { ok: false, error: "Only SQL Server username/password authentication is supported." };
  }

  return {
    ok: true,
    config: {
      type,
      host,
      port,
      database,
      username,
      password,
      authenticationMode: type === "sqlserver" ? "sql" : undefined,
      trustServerCertificate: type !== "sqlserver" && Boolean(input.trustServerCertificate),
      sslEnabled: type !== "sqlserver" && Boolean(input.sslEnabled),
    },
  };
}

function publicDatabaseConfig(config) {
  if (!config) return null;
  const { password, ...publicConfig } = config;
  return publicConfig;
}

function connectionKey(config) {
  return JSON.stringify([
    config.type,
    config.host.toLowerCase(),
    config.port,
    config.database,
    config.username,
  ]);
}

function safeDatabaseError(error) {
  const code = String(error?.code || error?.originalError?.code || error?.number || "").toUpperCase();
  const message = String(error?.message || "").toLowerCase();

  if (code.includes("28P01") || code.includes("ER_ACCESS_DENIED") || code === "ELOGIN" ||
      message.includes("login failed") || message.includes("authentication failed")) {
    return "Authentication failed. Check the database username and password.";
  }
  if (code.includes("3D000") || code.includes("ER_BAD_DB") ||
      message.includes("database") && (message.includes("does not exist") || message.includes("unknown"))) {
    return "Database not found. Check the database name and permissions.";
  }
  if (code.includes("42501") || message.includes("permission denied") || message.includes("access denied")) {
    return "Permission denied. The database user may not have the required access.";
  }
  if (["ETIMEOUT", "ETIMEDOUT", "ESOCKETTIMEDOUT"].includes(code) || message.includes("timeout")) {
    return "Connection timed out. Check the server address, port, and network.";
  }
  if (["ENOTFOUND", "EAI_AGAIN", "EINVAL"].includes(code)) {
    return "Invalid or unresolved host. Check the server address.";
  }
  if (["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH"].includes(code)) {
    return "Database server is unreachable. Check that it is running and reachable.";
  }
  if (/CERT|TLS|SSL|SELF_SIGNED/.test(code) ||
      message.includes("certificate") || message.includes("ssl") || message.includes("tls")) {
    return "SSL/TLS connection failed. Review the database SSL settings and certificate.";
  }
  if (code === "4060" || message.includes("cannot open database")) {
    return "Database could not be opened. Check the database name and user permissions.";
  }
  return code ? `Database driver error (${code}).` : "Database operation failed. Check the connection settings.";
}

module.exports = {
  DATABASE_LABELS,
  DEFAULT_PORTS,
  connectionKey,
  publicDatabaseConfig,
  safeDatabaseError,
  validateDatabaseConfig,
};
