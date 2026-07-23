# ─── Stage 1: Build ───────────────────────────────────────────────────────────
FROM node:22-alpine AS builder

WORKDIR /app

# Install pnpm
RUN corepack enable && corepack prepare pnpm@10.4.1 --activate

# Copy dependency manifests
COPY package.json pnpm-lock.yaml ./
COPY patches/ ./patches/

# Install all dependencies
RUN pnpm install --frozen-lockfile

# Copy source
COPY . .

# Build frontend (Vite → dist/public) + backend (esbuild → dist/index.js)
RUN pnpm run build

# ─── Stage 2: Production ──────────────────────────────────────────────────────
FROM node:22-alpine AS runner

WORKDIR /app

# Install pnpm
RUN corepack enable && corepack prepare pnpm@10.4.1 --activate

# Copy dependency manifests
COPY package.json pnpm-lock.yaml ./
COPY patches/ ./patches/

# Install ALL dependencies (including devDeps) because the compiled bundle
# references 'vite' via a static top-level import in server/_core/vite.ts.
# Even though setupVite() is never called in production, the ESM import is
# resolved at startup and will throw ERR_MODULE_NOT_FOUND without vite present.
RUN pnpm install --frozen-lockfile

# Copy built artifacts from builder stage
# - dist/index.js  → compiled backend (esbuild)
# - dist/public/   → compiled frontend (vite), served as static files
COPY --from=builder /app/dist ./dist

# Expose port (Railway injects PORT env var automatically)
EXPOSE 3000

ENV NODE_ENV=production

CMD ["node", "dist/index.js"]
