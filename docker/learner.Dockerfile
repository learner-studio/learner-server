# learner's images (docker/release.sh builds and pushes both).
#   release  the Pikku standalone build (`bun run build:release`): one compiled binary with its migrations and the web app beside it.
#            No source, no Pikku CLI or codegen (CLAUDE.md, "Rules"). The API, the worker (LEARNER_RUNTIME_ROLE) and
#            the migration step (`learner db migrate`) run from it.
#   tools    the build stage: the workspace with its install, for one-shot operator scripts the test stack runs (the
#            seed's key minting). Never a server.
FROM oven/bun:1.4.4 AS tools
WORKDIR /app
COPY package.json bun.lock bunfig.toml tsconfig.json tsconfig.base.json pikku.config.json config.ts ./
COPY patches patches
COPY packages packages
COPY apps/web apps/web
COPY clients clients
COPY scripts scripts
COPY db db
# Installing runs the functions package's `prepare`: Pikku's codegen, red on any CLI diagnostic.
RUN bun install --frozen-lockfile && bun run build:web && bun run build:release

FROM oven/bun:1.4.4-slim AS release
WORKDIR /app
COPY --from=tools /app/.deploy/standalone/project-dist/project /app/learner
COPY --from=tools /app/.deploy/standalone/project-dist/db /app/db
COPY --from=tools /app/apps/web/dist /app/web
ENV HOST=0.0.0.0 NODE_ENV=production LEARNER_WEB_DIST=/app/web
CMD ["/app/learner"]
