# learner's release image: the API, the worker and the seed step run from it (docker/release.sh builds and
# pushes it). It carries learner/ only; studio's package.json comes along so the workspace lockfile matches.
FROM oven/bun:1.4.4
WORKDIR /app
COPY package.json bun.lock bunfig.toml tsconfig.json tsconfig.base.json ./
COPY studio/apps/web/package.json studio/apps/web/
COPY learner learner
# Installing runs the functions package's `prepare`, the codegen. The start still runs it again (the gap in CLAUDE.md, "Rules").
RUN bun install --frozen-lockfile
CMD ["bun", "learner/scripts/runtime.ts", "api"]
