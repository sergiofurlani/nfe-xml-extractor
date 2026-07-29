import sql from "mssql";

const BASE_CONFIG = {
  server: "opendc2.ddns.net",
  port: 63478,
  database: "clomee",
  options: {
    // Encrypt the connection (TLS). The server is reachable over the public
    // internet (DDNS host), so credentials and NF-e XML data must not travel
    // in plaintext. trustServerCertificate stays true because this instance
    // does not present a certificate from a public CA — this still encrypts
    // the channel, though it does not validate server identity. Prefer
    // installing a proper certificate on the SQL Server and setting this to
    // false when possible.
    encrypt: true,
    trustServerCertificate: true,
    connectTimeout: 30000,
    requestTimeout: 120000, // XMLs podem ser grandes — timeout generoso
  },
};

// ─── Admin pool (for rate limiting — uses a dedicated service account) ────────
// Rate limiting needs a stable connection that does not depend on user credentials.
// Uses SQLSERVER_USER / SQLSERVER_PASSWORD env vars (a service account with
// INSERT/UPDATE/DELETE/SELECT on dbo.app_login_attempts only).

let _adminPool: sql.ConnectionPool | null = null;

async function getAdminPool(): Promise<sql.ConnectionPool | null> {
  if (_adminPool && _adminPool.connected) return _adminPool;

  const user = process.env.SQLSERVER_USER;
  const password = process.env.SQLSERVER_PASSWORD;

  if (!user || !password) {
    console.warn("[RateLimit] SQLSERVER_USER/SQLSERVER_PASSWORD not set — rate limiting disabled");
    return null;
  }

  try {
    _adminPool = new sql.ConnectionPool({ ...BASE_CONFIG, user, password });
    await _adminPool.connect();
    return _adminPool;
  } catch (err) {
    console.warn("[RateLimit] Could not connect admin pool:", err);
    _adminPool = null;
    return null;
  }
}

// ─── Per-user connection pool ─────────────────────────────────────────────────
// Each request creates its own pool using the authenticated user's credentials.
// This ensures that SQL Server permissions are respected per user.

export async function createUserPool(
  username: string,
  password: string
): Promise<sql.ConnectionPool> {
  const pool = new sql.ConnectionPool({ ...BASE_CONFIG, user: username, password });
  await pool.connect();
  return pool;
}

// ─── Authentication ───────────────────────────────────────────────────────────

/**
 * Attempts to connect to SQL Server with the provided credentials.
 * Returns true if successful, false if authentication fails.
 * Throws for unexpected errors (network, timeout, etc.).
 */
export async function authenticateWithSqlServer(
  username: string,
  password: string
): Promise<boolean> {
  let authPool: sql.ConnectionPool | null = null;
  try {
    authPool = new sql.ConnectionPool({
      ...BASE_CONFIG,
      user: username,
      password,
      options: { ...BASE_CONFIG.options, connectTimeout: 15000, requestTimeout: 10000 },
    });
    await authPool.connect();
    await authPool.request().query("SELECT 1 AS ok");
    return true;
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    const isAuthError =
      message.includes("Login failed") ||
      message.includes("18456") ||
      message.includes("password") ||
      message.includes("ELOGIN");
    if (isAuthError) return false;
    throw err;
  } finally {
    if (authPool) {
      try { await authPool.close(); } catch { /* ignore */ }
    }
  }
}

// ─── Rate limiting (brute-force protection) ───────────────────────────────────
// Uses the dbo.app_login_attempts table in the clomee database.
// Create it once with the SQL in DEPLOY.md before first use.

const MAX_ATTEMPTS = 3;
const WINDOW_MS = 10 * 60 * 1000;       // 10-minute window
const LOCKOUT_MS = 2 * 60 * 60 * 1000; // 2-hour lockout

export async function checkRateLimitDb(
  ip: string
): Promise<{ blocked: boolean; retryAfterSeconds: number }> {
  const pool = await getAdminPool();
  // Fail CLOSED: if the rate-limit store can't be reached (missing
  // SQLSERVER_USER/PASSWORD or connection failure), the brute-force
  // protection must not be silently disabled. The caller (routers.ts)
  // turns this into a denied login attempt.
  if (!pool) {
    throw new Error(
      "Rate limiting indisponível: SQLSERVER_USER/SQLSERVER_PASSWORD não configurados ou falha ao conectar."
    );
  }

  const now = new Date();
  const req = pool.request();
  req.input("ip", sql.VarChar(64), ip);

  const result = await req.query<{
    ip: string;
    attempt_count: number;
    window_start: Date;
    locked_until: Date | null;
  }>("SELECT TOP 1 ip, attempt_count, window_start, locked_until FROM dbo.app_login_attempts WHERE ip = @ip");

  const record = result.recordset[0];
  if (!record) return { blocked: false, retryAfterSeconds: 0 };

  if (record.locked_until && now < record.locked_until) {
    const secs = Math.ceil((record.locked_until.getTime() - now.getTime()) / 1000);
    return { blocked: true, retryAfterSeconds: secs };
  }

  if (now.getTime() - record.window_start.getTime() > WINDOW_MS) {
    const del = pool.request();
    del.input("ip", sql.VarChar(64), ip);
    await del.query("DELETE FROM dbo.app_login_attempts WHERE ip = @ip");
    return { blocked: false, retryAfterSeconds: 0 };
  }

  return { blocked: false, retryAfterSeconds: 0 };
}

export async function recordFailedAttemptDb(ip: string): Promise<void> {
  const pool = await getAdminPool();
  if (!pool) return;

  const now = new Date();
  const req = pool.request();
  req.input("ip", sql.VarChar(64), ip);

  const result = await req.query<{
    attempt_count: number;
    window_start: Date;
  }>("SELECT TOP 1 attempt_count, window_start FROM dbo.app_login_attempts WHERE ip = @ip");

  const record = result.recordset[0];

  if (!record || now.getTime() - record.window_start.getTime() > WINDOW_MS) {
    const del = pool.request();
    del.input("ip", sql.VarChar(64), ip);
    await del.query("DELETE FROM dbo.app_login_attempts WHERE ip = @ip");

    const ins = pool.request();
    ins.input("ip", sql.VarChar(64), ip);
    ins.input("count", sql.Int, 1);
    ins.input("windowStart", sql.DateTime, now);
    ins.input("lockedUntil", sql.DateTime, null);
    await ins.query(`
      INSERT INTO dbo.app_login_attempts (ip, attempt_count, window_start, locked_until)
      VALUES (@ip, @count, @windowStart, @lockedUntil)
    `);
    return;
  }

  const newCount = record.attempt_count + 1;
  const lockedUntil = newCount >= MAX_ATTEMPTS ? new Date(now.getTime() + LOCKOUT_MS) : null;

  const upd = pool.request();
  upd.input("ip", sql.VarChar(64), ip);
  upd.input("count", sql.Int, newCount);
  upd.input("lockedUntil", sql.DateTime, lockedUntil);
  await upd.query(`
    UPDATE dbo.app_login_attempts
    SET attempt_count = @count, locked_until = @lockedUntil
    WHERE ip = @ip
  `);
}

export async function recordSuccessfulLoginDb(ip: string): Promise<void> {
  const pool = await getAdminPool();
  if (!pool) return;
  const req = pool.request();
  req.input("ip", sql.VarChar(64), ip);
  await req.query("DELETE FROM dbo.app_login_attempts WHERE ip = @ip");
}

export async function getRemainingAttemptsDb(ip: string): Promise<number> {
  const pool = await getAdminPool();
  if (!pool) return MAX_ATTEMPTS;

  const req = pool.request();
  req.input("ip", sql.VarChar(64), ip);
  const result = await req.query<{ attempt_count: number }>(
    "SELECT TOP 1 attempt_count FROM dbo.app_login_attempts WHERE ip = @ip"
  );
  const record = result.recordset[0];
  if (!record) return MAX_ATTEMPTS - 1;
  return Math.max(0, MAX_ATTEMPTS - record.attempt_count);
}

export async function cleanupExpiredAttempts(): Promise<void> {
  const pool = await getAdminPool();
  if (!pool) return;
  const cutoff = new Date(Date.now() - Math.max(WINDOW_MS, LOCKOUT_MS));
  const req = pool.request();
  req.input("cutoff", sql.DateTime, cutoff);
  await req.query("DELETE FROM dbo.app_login_attempts WHERE window_start < @cutoff");
}

// ─── NF-e extraction ──────────────────────────────────────────────────────────

export interface NfeCountRow {
  destUf: string;
  count: number;
}

export interface NfeXmlRow {
  chaveAcesso: string;
  destUf: string;
  xmlContent: string;
}

/**
 * Counts NF-es matching the filters, grouped by DEST_UF.
 * IDE_SERIE is always fixed to 4 (server-enforced, not user-controllable).
 */
export async function countNfeByUf(
  username: string,
  password: string,
  dataInicio: Date,
  dataFim: Date,
  ufs: string[]
): Promise<NfeCountRow[]> {
  const pool = await createUserPool(username, password);
  try {
    const ufParams = ufs.map((_, i) => `@uf${i}`).join(", ");
    const request = pool.request();
    request.input("dataInicio", sql.DateTime, dataInicio);
    request.input("dataFim", sql.DateTime, dataFim);
    ufs.forEach((uf, i) => request.input(`uf${i}`, sql.VarChar(2), uf.trim().toUpperCase()));

    const result = await request.query<{ DEST_UF: string; total: number }>(`
      SELECT DEST_UF, COUNT(*) AS total
      FROM dbo.Nfe_cab
      WHERE IDE_SERIE = 4
        AND IDE_DEMI >= @dataInicio
        AND IDE_DEMI < @dataFim
        AND DEST_UF IN (${ufParams})
        AND nfeXML IS NOT NULL
        AND CHAVEACESSO IS NOT NULL
        AND ide_natop <> 'Devolucao de mercadoria'
      GROUP BY DEST_UF
      ORDER BY DEST_UF
    `);

    return result.recordset.map(r => ({ destUf: r.DEST_UF.trim(), count: r.total }));
  } finally {
    try { await pool.close(); } catch { /* ignore */ }
  }
}

/**
 * Extracts NF-e XMLs for a single UF within the date range.
 * IDE_SERIE is always fixed to 4 (server-enforced).
 */
export async function extractNfeXmlByUf(
  username: string,
  password: string,
  dataInicio: Date,
  dataFim: Date,
  uf: string
): Promise<NfeXmlRow[]> {
  const pool = await createUserPool(username, password);
  try {
    const request = pool.request();
    request.input("dataInicio", sql.DateTime, dataInicio);
    request.input("dataFim", sql.DateTime, dataFim);
    request.input("uf", sql.VarChar(2), uf.trim().toUpperCase());

    // CAST nfeXML to NVARCHAR(MAX) to retrieve as string
    const result = await request.query<{ CHAVEACESSO: string; DEST_UF: string; xmlStr: string }>(`
      SELECT
        CHAVEACESSO,
        DEST_UF,
        CAST(nfeXML AS NVARCHAR(MAX)) AS xmlStr
      FROM dbo.Nfe_cab
      WHERE IDE_SERIE = 4
        AND IDE_DEMI >= @dataInicio
        AND IDE_DEMI < @dataFim
        AND DEST_UF = @uf
        AND nfeXML IS NOT NULL
        AND CHAVEACESSO IS NOT NULL
        AND ide_natop <> 'Devolucao de mercadoria'
      ORDER BY IDE_DEMI
    `);

    return result.recordset.map(r => ({
      chaveAcesso: r.CHAVEACESSO.trim(),
      destUf: r.DEST_UF.trim(),
      xmlContent: r.xmlStr,
    }));
  } finally {
    try { await pool.close(); } catch { /* ignore */ }
  }
}
