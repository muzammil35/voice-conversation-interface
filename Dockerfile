# One image serves both the WS/API server and the built static web app from
# a single origin (see packages/server/src/staticFiles.ts and README's
# Deployment section) — one Cloud Run service, one HTTPS URL, no
# cross-origin mic-permission complications. Deployed via
# `gcloud run deploy --source .`, which builds this Dockerfile with Cloud
# Build; no separate registry push step needed.
#
# Single-stage, not multi-stage: packages/core and packages/server run
# straight from TypeScript source via tsx at runtime (see server's "start"
# script — matches local dev, no separate compile step), so devDependencies
# like tsx/typescript must stay installed in the final image. A leaner
# multi-stage build (compile server to JS, copy only runtime deps + the web
# dist into a fresh slim stage) is a reasonable later optimization, not
# needed for this PoC's deploy.
FROM node:20-slim

WORKDIR /app

# Install from lockfiles only first, so this layer caches across
# source-only changes and doesn't reinstall on every edit. scripts/ must be
# copied in too, ahead of everything else: root package.json's postinstall
# (node scripts/copy-vad-assets.js) fires automatically as part of `npm ci`
# below, before `COPY . .` on the next line ever runs — without this, `npm
# ci` fails outright with "Cannot find module '/app/scripts/copy-vad-assets.js'"
# (found via an actual failed Cloud Build, not caught by local testing,
# which never exercised this exact two-stage COPY ordering).
COPY package.json package-lock.json ./
COPY scripts/ scripts/
COPY packages/core/package.json packages/core/
COPY packages/server/package.json packages/server/
COPY packages/web/package.json packages/web/
RUN npm ci

COPY . .

# Only the web package needs an actual build step.
RUN npm run build --workspace=packages/web

# Documents the default; Cloud Run actually injects the real PORT env var at
# runtime (currently 8080, but this is what makes it not hardcoded either
# way) — the server already reads process.env.PORT with this same 8080
# fallback, so no code change was needed to be Cloud-Run-compatible.
EXPOSE 8080

CMD ["npm", "run", "start", "--workspace=packages/server"]
