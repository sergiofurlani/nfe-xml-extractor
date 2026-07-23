import { eq, and, lt } from "drizzle-orm";
import { drizzle } from "drizzle-orm/mysql2";
import { InsertUser, users, loginAttempts } from "../drizzle/schema";
import { ENV } from './_core/env';

let _db: ReturnType<typeof drizzle> | null = null;

// Lazily create the drizzle instance so local tooling can run without a DB.
export async function getDb() {
  if (!_db && process.env.DATABASE_URL) {
    try {
      _db = drizzle(process.env.DATABASE_URL);
    } catch (error) {
      console.warn("[Database] Failed to connect:", error);
      _db = null;
    }
  }
  return _db;
}

export async function upsertUser(user: InsertUser): Promise<void> {
  if (!user.openId) {
    throw new Error("User openId is required for upsert");
  }

  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot upsert user: database not available");
    return;
  }

  try {
    const values: InsertUser = {
      openId: user.openId,
    };
    const updateSet: Record<string, unknown> = {};

    const textFields = ["name", "email", "loginMethod"] as const;
    type TextField = (typeof textFields)[number];

    const assignNullable = (field: TextField) => {
      const value = user[field];
      if (value === undefined) return;
      const normalized = value ?? null;
      values[field] = normalized;
      updateSet[field] = normalized;
    };

    textFields.forEach(assignNullable);

    if (user.lastSignedIn !== undefined) {
      values.lastSignedIn = user.lastSignedIn;
      updateSet.lastSignedIn = user.lastSignedIn;
    }
    if (user.role !== undefined) {
      values.role = user.role;
      updateSet.role = user.role;
    } else if (user.openId === ENV.ownerOpenId) {
      values.role = 'admin';
      updateSet.role = 'admin';
    }

    if (!values.lastSignedIn) {
      values.lastSignedIn = new Date();
    }

    if (Object.keys(updateSet).length === 0) {
      updateSet.lastSignedIn = new Date();
    }

    await db.insert(users).values(values).onDuplicateKeyUpdate({
      set: updateSet,
    });
  } catch (error) {
    console.error("[Database] Failed to upsert user:", error);
    throw error;
  }
}

export async function getUserByOpenId(openId: string) {
  const db = await getDb();
  if (!db) {
    console.warn("[Database] Cannot get user: database not available");
    return undefined;
  }

  const result = await db.select().from(users).where(eq(users.openId, openId)).limit(1);

  return result.length > 0 ? result[0] : undefined;
}

// TODO: add feature queries here as your schema grows.

// ─── Rate limiting helpers (brute-force protection) ──────────────────────────

const MAX_ATTEMPTS = 3;
const WINDOW_MS = 10 * 60 * 1000;       // 10-minute window
const LOCKOUT_MS = 2 * 60 * 60 * 1000; // 2-hour lockout

export async function checkRateLimitDb(ip: string): Promise<{ blocked: boolean; retryAfterSeconds: number }> {
  const db = await getDb();
  if (!db) return { blocked: false, retryAfterSeconds: 0 }; // fail open if DB unavailable

  const now = new Date();
  const rows = await db.select().from(loginAttempts).where(eq(loginAttempts.ip, ip)).limit(1);
  const record = rows[0];

  if (!record) return { blocked: false, retryAfterSeconds: 0 };

  // Still locked out?
  if (record.lockedUntil && now < record.lockedUntil) {
    const secs = Math.ceil((record.lockedUntil.getTime() - now.getTime()) / 1000);
    return { blocked: true, retryAfterSeconds: secs };
  }

  // Window expired — clean up stale record
  if (now.getTime() - record.windowStart.getTime() > WINDOW_MS) {
    await db.delete(loginAttempts).where(eq(loginAttempts.ip, ip));
    return { blocked: false, retryAfterSeconds: 0 };
  }

  return { blocked: false, retryAfterSeconds: 0 };
}

export async function recordFailedAttemptDb(ip: string): Promise<void> {
  const db = await getDb();
  if (!db) return;

  const now = new Date();
  const rows = await db.select().from(loginAttempts).where(eq(loginAttempts.ip, ip)).limit(1);
  const record = rows[0];

  if (!record || now.getTime() - record.windowStart.getTime() > WINDOW_MS) {
    // Start fresh window
    await db.delete(loginAttempts).where(eq(loginAttempts.ip, ip));
    await db.insert(loginAttempts).values({ ip, count: 1, windowStart: now, lockedUntil: null });
    return;
  }

  const newCount = record.count + 1;
  const lockedUntil = newCount >= MAX_ATTEMPTS ? new Date(now.getTime() + LOCKOUT_MS) : null;
  await db.update(loginAttempts)
    .set({ count: newCount, lockedUntil })
    .where(eq(loginAttempts.ip, ip));
}

export async function recordSuccessfulLoginDb(ip: string): Promise<void> {
  const db = await getDb();
  if (!db) return;
  await db.delete(loginAttempts).where(eq(loginAttempts.ip, ip));
}

export async function getRemainingAttemptsDb(ip: string): Promise<number> {
  const db = await getDb();
  if (!db) return MAX_ATTEMPTS;

  const rows = await db.select().from(loginAttempts).where(eq(loginAttempts.ip, ip)).limit(1);
  const record = rows[0];
  if (!record) return MAX_ATTEMPTS - 1; // just recorded first failure
  return Math.max(0, MAX_ATTEMPTS - record.count);
}

// Periodic cleanup: remove expired records (called on server startup)
export async function cleanupExpiredAttempts(): Promise<void> {
  const db = await getDb();
  if (!db) return;
  const cutoff = new Date(Date.now() - Math.max(WINDOW_MS, LOCKOUT_MS));
  await db.delete(loginAttempts).where(
    and(lt(loginAttempts.windowStart, cutoff))
  );
}
