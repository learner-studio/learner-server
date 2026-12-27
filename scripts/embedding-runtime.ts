/**
 * Stages ONNX Runtime's native binding and shared library for the platform being built, where pikku.config.json's
 * `backends.api.deploy.embed` reads them: `build:release` runs this first, and Pikku embeds the two files in the binary
 * (packages/core/src/lib/learning/embedding.ts loads them). PIKKU_COMPILE_TARGET (bun-<os>-<arch>) names a cross-build.
 */
import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const [, os = process.platform, arch = process.arch] = (process.env.PIKKU_COMPILE_TARGET ?? '').split('-')
const from = join(dirname(Bun.resolveSync('onnxruntime-node', join(ROOT, 'packages/core'))), '../bin/napi-v6', os, arch)
const to = join(ROOT, '.deploy/embedding-runtime')
mkdirSync(to, { recursive: true })
copyFileSync(join(from, 'onnxruntime_binding.node'), join(to, 'onnxruntime_binding.node'))
// The binding links to its library by name, and each platform has its own; the other platform's entry is a placeholder nothing loads.
for (const [library, platform] of [['libonnxruntime.so.1', 'linux'], ['libonnxruntime.1.dylib', 'darwin']] as const) {
  if (platform === os) copyFileSync(join(from, library), join(to, library))
  else writeFileSync(join(to, library), `not built for ${os}\n`)
}
console.log(`embedding runtime: ${os}-${arch} staged in ${to}`)
