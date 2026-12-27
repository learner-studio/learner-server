/**
 * Stages ONNX Runtime's native binding and shared library for the platform being built, where pikku.config.json's
 * `backends.api.deploy.embed` reads them: `build:release` runs this first, and Pikku embeds the two files in the binary
 * (packages/core/src/lib/learning/embedding.ts loads them). PIKKU_COMPILE_TARGET (bun-<os>-<arch>) names a cross-build.
 */
import { copyFileSync, mkdirSync } from 'node:fs'
import { dirname, join } from 'node:path'

const ROOT = join(import.meta.dir, '..')
const [, os = process.platform, arch = process.arch] = (process.env.PIKKU_COMPILE_TARGET ?? '').split('-')
const from = join(dirname(Bun.resolveSync('onnxruntime-node', join(ROOT, 'packages/core'))), '../bin/napi-v6', os, arch)
const to = join(ROOT, '.deploy/embedding-runtime')
mkdirSync(to, { recursive: true })
copyFileSync(join(from, 'onnxruntime_binding.node'), join(to, 'onnxruntime_binding.node'))
copyFileSync(join(from, os === 'darwin' ? 'libonnxruntime.1.dylib' : 'libonnxruntime.so.1'), join(to, 'libonnxruntime'))
console.log(`embedding runtime: ${os}-${arch} staged in ${to}`)
