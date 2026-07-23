import { describe, it, expect, vi, beforeEach } from "vitest";
import { appRouter, signToken } from "./routers";
import type { TrpcContext } from "./_core/context";

// ─── Mocks ────────────────────────────────────────────────────────────────────

vi.mock("./_core/env", () => ({
  ENV: {
    cookieSecret: "test_jwt_secret_for_vitest_only_nfe",
    databaseUrl: "",
    oAuthServerUrl: "",
    ownerOpenId: "",
    isProduction: false,
    forgeApiUrl: "",
    forgeApiKey: "",
    appId: "",
    appUsername: "",
    appPassword: "",
    sqlServerPassword: "",
  },
}));

// In-memory rate-limit state per test run
const rateLimitState = new Map<string, { count: number; windowStart: number; lockedUntil: number | null }>();
const RL_MAX = 3;
const RL_WINDOW = 10 * 60 * 1000;
const RL_LOCKOUT = 2 * 60 * 60 * 1000;

// Mock sqlserver — this is the actual module routers.ts imports both the
// rate-limiting helpers AND the NF-e/auth helpers from, so all of it lives
// in a single vi.mock("./sqlserver", ...) block (previously these were split
// across a "./db" mock that nothing in routers.ts ever imported from, which
// left the test suite broken — cleanupExpiredAttempts() at module load threw
// because the mock it actually resolved against didn't define it).
const MOCK_ROWS = [
  { chaveAcesso: "35260712345678000195550040000000011234567890", destUf: "SP", xmlContent: "<nfeProc><NFe><infNFe Id=\"35260712345678000195550040000000011234567890\"/></NFe></nfeProc>" },
  { chaveAcesso: "35260712345678000195550040000000021234567891", destUf: "SP", xmlContent: "<nfeProc><NFe><infNFe Id=\"35260712345678000195550040000000021234567891\"/></NFe></nfeProc>" },
];

vi.mock("./sqlserver", () => ({
  authenticateWithSqlServer: vi.fn().mockImplementation(
    async (username: string, password: string) =>
      username === "testuser" && password === "testpass123"
  ),
  countNfeByUf: vi.fn().mockResolvedValue([
    { destUf: "SP", count: 2 },
    { destUf: "RJ", count: 1 },
  ]),
  extractNfeXmlByUf: vi.fn().mockImplementation(
    async (_u: string, _p: string, _di: Date, _df: Date, uf: string) =>
      uf === "SP" ? MOCK_ROWS : []
  ),
  checkRateLimitDb: vi.fn().mockImplementation(async (ip: string) => {
    const now = Date.now();
    const r = rateLimitState.get(ip);
    if (!r) return { blocked: false, retryAfterSeconds: 0 };
    if (r.lockedUntil && now < r.lockedUntil) {
      return { blocked: true, retryAfterSeconds: Math.ceil((r.lockedUntil - now) / 1000) };
    }
    if (now - r.windowStart > RL_WINDOW) {
      rateLimitState.delete(ip);
      return { blocked: false, retryAfterSeconds: 0 };
    }
    return { blocked: false, retryAfterSeconds: 0 };
  }),
  recordFailedAttemptDb: vi.fn().mockImplementation(async (ip: string) => {
    const now = Date.now();
    const r = rateLimitState.get(ip);
    if (!r || now - r.windowStart > RL_WINDOW) {
      rateLimitState.set(ip, { count: 1, windowStart: now, lockedUntil: null });
      return;
    }
    r.count += 1;
    if (r.count >= RL_MAX) r.lockedUntil = now + RL_LOCKOUT;
  }),
  recordSuccessfulLoginDb: vi.fn().mockImplementation(async (ip: string) => {
    rateLimitState.delete(ip);
  }),
  getRemainingAttemptsDb: vi.fn().mockImplementation(async (ip: string) => {
    const r = rateLimitState.get(ip);
    if (!r) return RL_MAX - 1;
    return Math.max(0, RL_MAX - r.count);
  }),
  cleanupExpiredAttempts: vi.fn().mockResolvedValue(undefined),
}));

// ─── Helpers ──────────────────────────────────────────────────────────────────

// Uses the real signToken() from routers.ts so tests exercise the same
// AES-256-GCM encryption path used in production (sqlPassword is never
// stored in plaintext inside the JWT — see routers.ts).
async function generateTestToken(username = "testuser", sqlPassword = "testpass123"): Promise<string> {
  return signToken(username, sqlPassword);
}

function createCtx(options?: { authToken?: string; ip?: string }): TrpcContext {
  const headers: Record<string, string> = {};
  if (options?.authToken) headers["authorization"] = `Bearer ${options.authToken}`;
  if (options?.ip) headers["x-forwarded-for"] = options.ip;

  return {
    user: null,
    req: {
      protocol: "https",
      headers,
      cookies: {},
      socket: { remoteAddress: options?.ip ?? "127.0.0.1" },
    } as unknown as TrpcContext["req"],
    res: {
      cookie: vi.fn(),
      clearCookie: vi.fn(),
    } as unknown as TrpcContext["res"],
  };
}

// ─── Tests ────────────────────────────────────────────────────────────────────

describe("nfe.login", () => {
  it("deve retornar sucesso com credenciais válidas e token JWT", async () => {
    const ctx = createCtx({ ip: "10.1.0.1" });
    const result = await appRouter.createCaller(ctx).nfe.login({ username: "testuser", password: "testpass123" });
    expect(result.success).toBe(true);
    expect(result.username).toBe("testuser");
    expect(result.token).toBeDefined();
    expect(result.token.split(".")).toHaveLength(3);
  });

  it("deve lançar UNAUTHORIZED com credenciais inválidas", async () => {
    const ctx = createCtx({ ip: "10.1.0.2" });
    await expect(
      appRouter.createCaller(ctx).nfe.login({ username: "wrong", password: "wrong" })
    ).rejects.toThrow(/Usuário ou senha incorretos/);
  });
});

describe("nfe.checkSession", () => {
  it("deve retornar authenticated=true com JWT válido", async () => {
    const token = await generateTestToken();
    const ctx = createCtx({ authToken: token });
    const result = await appRouter.createCaller(ctx).nfe.checkSession();
    expect(result.authenticated).toBe(true);
    expect(result.username).toBe("testuser");
  });

  it("deve retornar authenticated=false sem token", async () => {
    const ctx = createCtx();
    const result = await appRouter.createCaller(ctx).nfe.checkSession();
    expect(result.authenticated).toBe(false);
  });
});

describe("nfe.countByUf", () => {
  it("deve retornar contagem de NF-es por UF", async () => {
    const token = await generateTestToken();
    const ctx = createCtx({ authToken: token });
    const result = await appRouter.createCaller(ctx).nfe.countByUf({
      dataInicio: "2026-07-01",
      dataFim: "2026-07-10",
      ufs: ["SP", "RJ"],
    });
    expect(result.counts).toHaveLength(2);
    expect(result.counts[0].destUf).toBe("SP");
    expect(result.counts[0].count).toBe(2);
  });

  it("deve lançar UNAUTHORIZED sem token", async () => {
    const ctx = createCtx();
    await expect(
      appRouter.createCaller(ctx).nfe.countByUf({ dataInicio: "2026-07-01", dataFim: "2026-07-10", ufs: ["SP"] })
    ).rejects.toThrow(/Sessão inválida/);
  });

  it("deve lançar BAD_REQUEST se data fim for anterior à data início", async () => {
    const token = await generateTestToken();
    const ctx = createCtx({ authToken: token });
    await expect(
      appRouter.createCaller(ctx).nfe.countByUf({ dataInicio: "2026-07-10", dataFim: "2026-07-01", ufs: ["SP"] })
    ).rejects.toThrow(/data final/);
  });
});

describe("nfe.downloadZip", () => {
  it("deve retornar ZIP em base64 com XMLs de SP", async () => {
    const token = await generateTestToken();
    const ctx = createCtx({ authToken: token });
    const result = await appRouter.createCaller(ctx).nfe.downloadZip({
      dataInicio: "2026-07-01",
      dataFim: "2026-07-10",
      uf: "SP",
    });
    expect(result.uf).toBe("SP");
    expect(result.count).toBe(2);
    expect(result.filename).toMatch(/NFeXML_SP_/);
    expect(result.base64).toBeTruthy();
    // Verify it's a valid base64 string
    expect(() => atob(result.base64)).not.toThrow();
  });

  it("deve lançar NOT_FOUND para UF sem NF-es no período", async () => {
    const token = await generateTestToken();
    const ctx = createCtx({ authToken: token });
    await expect(
      appRouter.createCaller(ctx).nfe.downloadZip({ dataInicio: "2026-07-01", dataFim: "2026-07-10", uf: "AM" })
    ).rejects.toThrow(/Nenhuma NF-e encontrada/);
  });

  it("deve lançar UNAUTHORIZED sem token", async () => {
    const ctx = createCtx();
    await expect(
      appRouter.createCaller(ctx).nfe.downloadZip({ dataInicio: "2026-07-01", dataFim: "2026-07-10", uf: "SP" })
    ).rejects.toThrow(/Sessão inválida/);
  });
});

describe("nfe.login — brute force protection", () => {
  beforeEach(() => {
    // Clear rate limit state before each brute force test
    rateLimitState.clear();
  });

  it("deve informar tentativas restantes após cada falha", async () => {
    const ip = "10.2.0.1";

    await expect(
      appRouter.createCaller(createCtx({ ip })).nfe.login({ username: "wrong", password: "wrong" })
    ).rejects.toThrow(/2 tentativa/);

    await expect(
      appRouter.createCaller(createCtx({ ip })).nfe.login({ username: "wrong", password: "wrong" })
    ).rejects.toThrow(/1 tentativa/);
  });

  it("deve bloquear o IP após 3 tentativas falhas", async () => {
    const ip = "10.2.0.2";

    for (let i = 0; i < 3; i++) {
      await expect(
        appRouter.createCaller(createCtx({ ip })).nfe.login({ username: "wrong", password: "wrong" })
      ).rejects.toThrow();
    }

    await expect(
      appRouter.createCaller(createCtx({ ip })).nfe.login({ username: "testuser", password: "testpass123" })
    ).rejects.toThrow(/bloqueado/);
  });

  it("deve limpar o contador após login bem-sucedido", async () => {
    const ip = "10.2.0.3";

    for (let i = 0; i < 2; i++) {
      await expect(
        appRouter.createCaller(createCtx({ ip })).nfe.login({ username: "wrong", password: "wrong" })
      ).rejects.toThrow();
    }

    const result = await appRouter.createCaller(createCtx({ ip })).nfe.login({ username: "testuser", password: "testpass123" });
    expect(result.success).toBe(true);

    await expect(
      appRouter.createCaller(createCtx({ ip })).nfe.login({ username: "wrong", password: "wrong" })
    ).rejects.toThrow(/2 tentativa/);
  });
});
