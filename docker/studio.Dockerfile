# studio's web app release image (docker/release.sh builds and pushes it as studio-web). It carries studio/
# plus learner's wire contract (the one learner package a client may import), never learner's server code.
# Until studio is a Pikku project, `vite preview` serves the build and forwards /rpc and /api to LEARNER_URL
# (vite.config.ts): the only way studio reaches learner.
FROM oven/bun:1.4.4
WORKDIR /app
COPY package.json bun.lock bunfig.toml tsconfig.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/llm/package.json packages/llm/
COPY patches patches
COPY packages/functions/package.json packages/functions/
COPY clients/hook/package.json clients/hook/
COPY clients/uploader/package.json clients/uploader/
COPY packages/contract packages/contract
COPY apps/web apps/web
# --ignore-scripts: the functions package's `prepare` (learner's codegen) is not in this image, and studio needs none.
RUN bun install --frozen-lockfile --ignore-scripts && bun run build:web
WORKDIR /app/apps/web
CMD ["../../../node_modules/.bin/vite", "preview", "--host", "0.0.0.0", "--port", "4173", "--strictPort"]
