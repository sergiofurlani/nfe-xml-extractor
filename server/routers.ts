import { getSessionCookieOptions } from "./_core/cookies";
import { systemRouter } from "./_core/systemRouter";
import { publicProcedure, router } from "./_core/trpc";
import { TRPCError } from "@trpc/server";
import { z } from "zod";
import { SignJWT, jwtVerify } from "jose";
import type { Request } from "express";
import JSZip from "jszip";
import {
  authenticateWithSqlServer,
  countNfeByUf,
  extractNfeXmlByUf,
} from "./sqlserver";
import {
  checkRateLimitDb,
  recordFailedAttemptDb,
  recordSuccessfulLoginDb,
  getRemainingAttemptsDb,
  cleanupExpiredAttempts,
} from "./db";
import { ENV } from "./_core/env";

// ─── Brute-force rate limiter ─────────────────────────────────────────────────
// Persisted in MySQL (login_attempts table) — survives restarts and works
// across multiple autoscale instances.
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

const JWT_SECRET = new TextEncoder().encode(
  ENV.cookieSecret || "nfe_extractor_fallback_secret_change_me"
);
const JWT_ISSUER = "nfe_xml_extractor";
const JWT_EXPIRY = "8h";

async function signToken(username: string, sqlPassword: string): Promise<string> {
  // We encode the SQL password in the JWT so subsequent requests can use it
  // to connect to SQL Server. The JWT is signed and verified server-side only.
  return new SignJWT({ username, sqlPassword })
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
    if (typeof payload.username === "string" && typeof payload.sqlPassword === "string") {
      return { username: payload.username, sqlPassword: payload.sqlPassword };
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

        // Check brute-force lockout before validating credentials
        const rateCheck = await checkRateLimitDb(ip);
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
