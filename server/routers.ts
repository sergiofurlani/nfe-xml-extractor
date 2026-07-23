import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, router } from "./_core/trpc";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { SignJWT, jwtVerify } from "jose";
import type { Request } from "express";
import JSZip from "jszip";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "crypto";
import {
  authenticateWithSqlServer,
  countNfeByUf,
  extractNfeXmlByUf,
  checkRateLimitDb,
  recordFailedAttemptDb,
  recordSuccessfulLoginDb,
  getRemainingAttemptsDb,
  cleanupExpiredAttempts,
} from "./sqlserver";
import { ENV } from "./_core/env";

// ─── Brute-force rate limiter ─────────────────────────────────────────────────
// Persisted in SQL Server (dbo.app_login_attempts table) — survives restarts
// and works across multiple instances.
// Limits: 3 failures within a 10-minute window → 2-hour lockout.

function getClientIp(req: Request): string {
  const forwarded = req.headers["x-forwarded-for"];
  if (forwarded) {
    return (Array.isArray(forwarded) ? forwarded[0] : forwarded).split(",")[0].trim();
  }
  return req.socket?.remoteAddress ?? "unknown";
}

// Run cleanup once on startup to remove stale records from previous sessions
cleanupExpiredAttempts().catch(() => {});

// ─── JWT helpers ──────────────────────────────────────────────────────────────

// Fail fast: never fall back to a hardcoded/known secret. If JWT_SECRET is not
// configured, tokens would be forgeable (and would decrypt sqlPasswordEnc, see
// below) by anyone who has read the source code. Refuse to start instead.
if (!ENV.cookieSecret || ENV.cookieSecret.length < 16) {
  throw new Error(
    "JWT_SECRET não configurado (ou muito curto). Defina a variável de ambiente " +
      "JWT_SECRET com uma string aleatória forte (ex: `openssl rand -base64 32`) " +
      "antes de iniciar o servidor. Não existe valor padrão por segurança."
  );
}

const JWT_SECRET_STRING = ENV.cookieSecret;
const JWT_SECRET = new TextEncoder().encode(JWT_SECRET_STRING);
const JWT_ISSUER = "nfe_xml_extractor";
const JWT_EXPIRY = "8h";

// ─── SQL password encryption (at rest inside the JWT) ─────────────────────────
// The JWT needs to carry the user's SQL Server password so subsequent requests
// can reconnect on their behalf. A JWT is only *signed*, not encrypted — its
// payload is plain base64 and readable by anyone holding the token (e.g. via
// browser DevTools, since the token is kept in localStorage). To avoid shipping
// the real SQL Server password to the client in a readable form, we encrypt it
// with AES-256-GCM using a key derived from JWT_SECRET before embedding it, and
// only decrypt it server-side when verifying the token.
const ENC_KEY = createHash("sha256").update(JWT_SECRET_STRING).digest(); // 32 bytes

function encryptSqlPassword(password: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", ENC_KEY, iv);
  const encrypted = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return Buffer.concat([iv, authTag, encrypted]).toString("base64");
}

function decryptSqlPassword(encoded: string): string {
  const buf = Buffer.from(encoded, "base64");
  const iv = buf.subarray(0, 12);
  const authTag = buf.subarray(12, 28);
  const encrypted = buf.subarray(28);
  const decipher = createDecipheriv("aes-256-gcm", ENC_KEY, iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString("utf8");
}

export async function signToken(username: string, sqlPassword: string): Promise<string> {
  const sqlPasswordEnc = encryptSqlPassword(sqlPassword);
  return new SignJWT({ username, sqlPasswordEnc })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer(JWT_ISSUER)
    .setIssuedAt()
    .setExpirationTime(JWT_EXPIRY)
    .sign(JWT_SECRET);
}

async function verifyToken(req: Request): Promise<{ username: string; sqlPassword: string } | null> {
  const authHeader = req.headers["authorization"];
  if (!authHeader?.startsWith("Bearer ")) return null;
  const token = authHeader.slice(7);
  try {
    const { payload } = await jwtVerify(token, JWT_SECRET, { issuer: JWT_ISSUER });
    if (typeof payload.username === "string" && typeof payload.sqlPasswordEnc === "string") {
      const sqlPassword = decryptSqlPassword(payload.sqlPasswordEnc);
      return { username: payload.username, sqlPassword };
    }
    return null;
  } catch {
    return null;
  }
}

// ─── UF list ──────────────────────────────────────────────────────────────────

export const BRAZIL_UFS = [
  "AC","AL","AM","AP","BA","CE","DF","ES","GO","MA",
  "MG","MS","MT","PA","PB","PE","PI","PR","RJ","RN",
  "RO","RR","RS","SC","SE","SP","TO",
];

// ─── Router ───────────────────────────────────────────────────────────────────

export const appRouter = router({
  system: systemRouter,

  nfe: router({
    // ── Login ──────────────────────────────────────────────────────────────
    login: publicProcedure
      .input(z.object({ username: z.string().min(1), password: z.string().min(1) }))
      .mutation(async ({ input, ctx }) => {
        const ip = getClientIp(ctx.req as Request);

        // Check brute-force lockout before validating credentials.
        // This must fail CLOSED: if the rate-limit store is unreachable we
        // deny the login rather than silently letting brute-force attempts
        // through (previous behavior returned "not blocked" on failure).
        let rateCheck: { blocked: boolean; retryAfterSeconds: number };
        try {
          rateCheck = await checkRateLimitDb(ip);
        } catch {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Serviço de proteção contra força bruta indisponível. Tente novamente em instantes.",
          });
        }
        if (rateCheck.blocked) {
          const totalSecs = rateCheck.retryAfterSeconds;
          const hours = Math.floor(totalSecs / 3600);
          const mins = Math.ceil((totalSecs % 3600) / 60);
          const timeLabel = hours > 0
            ? `${hours}h${mins > 0 ? ` ${mins}min` : ""}`
            : `${mins} minuto(s)`;
          throw new TRPCError({
            code: "TOO_MANY_REQUESTS",
            message: `Acesso bloqueado por excesso de tentativas. Tente novamente em ${timeLabel}.`,
            cause: { retryAfterSeconds: rateCheck.retryAfterSeconds },
          });
        }

        // Authenticate against SQL Server with the provided credentials
        let authenticated: boolean;
        try {
          authenticated = await authenticateWithSqlServer(input.username, input.password);
        } catch {
          throw new TRPCError({
            code: "INTERNAL_SERVER_ERROR",
            message: "Não foi possível conectar ao banco de dados. Tente novamente em instantes.",
          });
        }

        if (!authenticated) {
          await recordFailedAttemptDb(ip);
          const afterFail = await checkRateLimitDb(ip);
          const remaining = afterFail.blocked ? 0 : await getRemainingAttemptsDb(ip);
          let suffix = "";
          if (afterFail.blocked) {
            const ts = afterFail.retryAfterSeconds;
            const bh = Math.floor(ts / 3600);
            const bm = Math.ceil((ts % 3600) / 60);
            const bl = bh > 0 ? `${bh}h${bm > 0 ? ` ${bm}min` : ""}` : `${bm} minuto(s)`;
            suffix = ` Acesso bloqueado por ${bl}.`;
          } else if (remaining > 0) {
            suffix = ` ${remaining} tentativa(s) restante(s) antes do bloqueio.`;
          }
          throw new TRPCError({
            code: "UNAUTHORIZED",
            message: `Usuário ou senha incorretos.${suffix}`,
          });
        }

        // Successful login — clear attempt counter
        await recordSuccessfulLoginDb(ip);

        // Set cookie as fallback
        const cookieOptions = getSessionCookieOptions(ctx.req);
        ctx.res.cookie("nfe_session", "authorized", {
          ...cookieOptions,
          maxAge: 8 * 60 * 60 * 1000,
        });

        // Generate JWT token (includes SQL credentials for subsequent queries)
        const token = await signToken(input.username, input.password);
        return { success: true, username: input.username, token };
      }),

    // ── Check session ──────────────────────────────────────────────────────
    checkSession: publicProcedure.query(async ({ ctx }) => {
      const user = await verifyToken(ctx.req as Request);
      if (user) return { authenticated: true, username: user.username };
      return { authenticated: false, username: null };
    }),

    // ── Logout ─────────────────────────────────────────────────────────────
    logoutApp: publicProcedure.mutation(async ({ ctx }) => {
      ctx.res.clearCookie("nfe_session");
      return { success: true };
    }),

    // ── Count NF-es by UF (preview before download) ────────────────────────
    countByUf: publicProcedure
      .input(z.object({
        dataInicio: z.string(), // ISO date string "YYYY-MM-DD"
        dataFim: z.string(),    // ISO date string "YYYY-MM-DD"
        ufs: z.array(z.string().length(2)).min(1).max(27),
      }))
      .query(async ({ input, ctx }) => {
        const user = await verifyToken(ctx.req as Request);
        if (!user) throw new TRPCError({ code: "UNAUTHORIZED", message: "Sessão inválida. Faça login novamente." });

        const inicio = new Date(`${input.dataInicio}T00:00:00`);
        const fim = new Date(`${input.dataFim}T23:59:59`);

        if (isNaN(inicio.getTime()) || isNaN(fim.getTime())) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Datas inválidas." });
        }
        if (fim < inicio) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "A data final deve ser igual ou posterior à data inicial." });
        }

        try {
          const counts = await countNfeByUf(user.username, user.sqlPassword, inicio, fim, input.ufs);
          return { counts };
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : "Erro desconhecido";
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `Erro ao consultar banco: ${msg}` });
        }
      }),

    // ── Download ZIP for a single UF ───────────────────────────────────────
    downloadZip: publicProcedure
      .input(z.object({
        dataInicio: z.string(),
        dataFim: z.string(),
        uf: z.string().length(2),
      }))
      .mutation(async ({ input, ctx }) => {
        const user = await verifyToken(ctx.req as Request);
        if (!user) throw new TRPCError({ code: "UNAUTHORIZED", message: "Sessão inválida. Faça login novamente." });

        const inicio = new Date(`${input.dataInicio}T00:00:00`);
        const fim = new Date(`${input.dataFim}T23:59:59`);

        if (isNaN(inicio.getTime()) || isNaN(fim.getTime())) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Datas inválidas." });
        }

        let rows;
        try {
          rows = await extractNfeXmlByUf(user.username, user.sqlPassword, inicio, fim, input.uf);
        } catch (err: unknown) {
          const msg = err instanceof Error ? err.message : "Erro desconhecido";
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `Erro ao extrair XMLs: ${msg}` });
        }

        if (rows.length === 0) {
          throw new TRPCError({
            code: "NOT_FOUND",
            message: `Nenhuma NF-e encontrada para ${input.uf} no período selecionado.`,
          });
        }

        // Build ZIP in memory
        const zip = new JSZip();
        for (const row of rows) {
          const filename = `${row.chaveAcesso}.xml`;
          zip.file(filename, row.xmlContent, { binary: false });
        }

        const zipBuffer = await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE", compressionOptions: { level: 6 } });
        const zipBase64 = zipBuffer.toString("base64");

        const dateLabel = input.dataInicio === input.dataFim
          ? input.dataInicio
          : `${input.dataInicio}_a_${input.dataFim}`;
        const filename = `NFeXML_${input.uf}_${dateLabel}.zip`;

        return {
          filename,
          base64: zipBase64,
          count: rows.length,
          uf: input.uf,
        };
      }),
  }),
});

export type AppRouter = typeof appRouter;
