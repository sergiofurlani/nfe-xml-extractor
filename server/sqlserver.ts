import sql from "mssql";

const BASE_CONFIG = {
  server: "opendc2.ddns.net",
  port: 63478,
  database: "clomee",
  options: {
    encrypt: false,
    trustServerCertificate: true,
    connectTimeout: 30000,
    requestTimeout: 120000, // XMLs podem ser grandes — timeout generoso
  },
};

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
