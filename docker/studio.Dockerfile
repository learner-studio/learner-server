# studio's web app release image (docker/release.sh builds and pushes it as studio-web). It carries studio/
# plus learner's wire contract (the one learner package a client may import), never learner's server code.
# Until studio is a Pikku project, `vite preview` serves the build and forwards /rpc and /api to LEARNER_URL
# (vite.config.ts): the only way studio reaches learner.
FROM oven/bun:1.4.4
WORKDIR /app
COPY package.json bun.lock bunfig.toml tsconfig.json tsconfig.base.json ./
COPY learner/packages/core/package.json learner/packages/core/
COPY learner/packages/llm/package.json learner/packages/llm/
COPY learner/packages/functions/package.json learner/packages/functions/
COPY learner/packages/functions/package.json learner/packages/functions/
COPY learner/clients/hook/package.json learner/clients/hook/
COPY learner/clients/uploader/package.json learner/clients/uploader/
COPY learner/packages/contract learner/packages/contract
COPY studio/apps/web studio/apps/web
# --ignore-scripts: the functions package's `prepare` (learner's codegen) is not in this image, and studio needs none.
RUN bun install --frozen-lockfile --ignore-scripts && bun run build:web
WORKDIR /app/studio/apps/web
CMD ["../../../node_modules/.bin/vite", "preview", "--host", "0.0.0.0", "--port", "4173", "--strictPort"]
