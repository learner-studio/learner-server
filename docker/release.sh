#!/bin/sh
# Builds the release images and pushes them to the registry; compose.yml (release mode) runs what is there.
#   docker/release.sh            tag = the commit (+ -dirty for uncommitted changes), and `latest`
#   LEARNER_TAG=v1 docker/release.sh
# Registry: LEARNER_REGISTRY, default the dev box's local Gitea (/root/gitea/compose.yml), where
# `docker login 127.0.0.1:3300` was done once with the token in /root/.config/gitea/admin.env.
set -eu
cd "$(dirname "$0")/.."
REG=${LEARNER_REGISTRY:-127.0.0.1:3300/learner}
TAG=${LEARNER_TAG:-$(git rev-parse --short HEAD)$([ -n "$(git status --porcelain)" ] && echo -dirty || true)}
# name:dockerfile:target. learner is the standalone build (no Pikku CLI); learner-tools only seeds the test stack.
for spec in learner:learner.Dockerfile:release learner-tools:learner.Dockerfile:tools studio-web:studio.Dockerfile:; do
  name=${spec%%:*} rest=${spec#*:}; file=${rest%%:*} target=${rest#*:}
  docker build -f "docker/$file" ${target:+--target "$target"} -t "$REG/$name:$TAG" -t "$REG/$name:latest" .
  docker push -q "$REG/$name:$TAG" && docker push -q "$REG/$name:latest"
done
echo "pushed $REG/{learner,learner-tools,studio-web}:$TAG and :latest"
