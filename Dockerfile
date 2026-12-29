# Stage 1: Build the standalone Linux binary
FROM oven/bun:latest AS builder

WORKDIR /app

# Copy dependency files and install workspace dependencies
COPY package.json bun.lock ./
COPY web/package.json ./web/
RUN bun install --frozen-lockfile

# Copy the rest of the application
COPY . .

# Build frontend web assets
RUN cd web && bun run build

# Compile the Bun app to a standalone Linux binary and stage sqlite-vec extension
RUN bun build --compile --minify src/index.ts --outfile ket && \
    VEC_SO=$(find /app/node_modules -name "vec0.so" -type f | head -n 1) && \
    test -n "$VEC_SO" && \
    cp "$VEC_SO" /app/vec0.so

# Stage 2: Distroless runner
FROM gcr.io/distroless/cc-debian12

WORKDIR /app

# Set timezone
ENV TZ=Europe/Istanbul

# Copy the compiled standalone binary, static assets, and sqlite-vec native extension
COPY --from=builder --chown=1000:1000 /app/ket /app/ket
COPY --from=builder --chown=1000:1000 /app/public /app/public
COPY --from=builder --chown=1000:1000 /app/vec0.so /app/vec0.so

# Align numeric UID/GID with sandboxuser (1000:1000) for the shared workspace volume
USER 1000:1000

# The bot expects config.json, system.txt, bot.db, and logs directory in /app (mapped via volumes)
CMD ["/app/ket"]
