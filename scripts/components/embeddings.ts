/**
 * Embeddings: the files of the model the server embeds text with (packages/core/src/lib/learning/embedding.ts), fetched
 * here at install, each by its checksum, into LEARNER_EMBEDDING_MODEL_DIR. The server computes the vectors itself and
 * keeps them in its own database; it never downloads anything. One part for Linux and a Mac.
 */
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { sh, type Step } from '../steps.js'
import { download, envFile, ETC, text } from './host.js'
import type { Component } from './index.js'

/** The snapshot of the model, and the files of it the server reads (lane embed names them: ALL-503). */
export const MODEL = {
  id: 'BAAI/bge-small-en-v1.5', revision: '5c38ec7c405ec4b44b94cc5a9bb96e735b38267a',
  files: [
    { path: 'onnx/model.onnx', sha256: '828e1496d7fabb79cfa4dcd84fa38625c0d3d21da474a00f08db0f559940cf35' },
    { path: 'tokenizer.json', sha256: 'd241a60d5e8f04cc1b2b3e9ef7a4921b27bf526d9f6050ab90f9267a1f9e5c66' },
    { path: 'tokenizer_config.json', sha256: '9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3' },
    { path: 'config.json', sha256: '094f8e891b932f2000c92cfc663bac4c62069f5d8af5b5278c4306aef3084750' },
  ],
}
/** Beside what else the server keeps: /var/lib/learner is its unit's state directory. */
export const MODEL_DIR = process.platform === 'darwin' ? join(ETC, 'embedding-model') : '/var/lib/learner/embedding-model'
/** Written last: the directory holds exactly these files. */
const COMPLETE = join(MODEL_DIR, 'COMPLETE'), stamp = `${MODEL.revision}\n${MODEL.files.map((f) => `${f.sha256}  ${f.path}\n`).join('')}`

/** One search by meaning through the server that runs: it embeds the query with the model it finds in MODEL_DIR. */
async function serverEmbeds(env: Record<string, string>) {
  const key = envFile(join(ETC, 'agent-key.env')).LEARNER_API_KEY
  if (!env.LEARNER_PORT || !key) throw new Error('no server runs here yet')
  const response = await fetch(`http://127.0.0.1:${env.LEARNER_PORT}/rpc/searchLearningIndex`, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-api-key': key }, body: JSON.stringify({ data: { query: 'a sentence to embed', limit: 1 } }), signal: AbortSignal.timeout(120_000),
  })
  if (!response.ok) throw new Error(`the server cannot embed a sentence: HTTP ${response.status} ${(await response.text()).slice(0, 300)}`)
  return true
}

export const embeddings: Component = {
  name: 'Embeddings',
  cost: '130 MB of disk and of download (the embedding model, from huggingface.co), and 0.3 GB of memory in the server once it has embedded something',
  without: 'Search by meaning in past sessions, and background grading, which finds its evidence with it. Live feedback still works.',
  needs: 'a connection to huggingface.co while it is installed', trace: COMPLETE,

  settings: (current) => ({
    LEARNER_EMBEDDING_MODEL_DIR: MODEL_DIR,
    ...Object.fromEntries(['LEARNING_SEMANTIC_INDEX_ENABLED', 'LEARNING_SEMANTIC_INDEX_SCHEDULE_ENABLED', 'LEARNING_VECTOR_TURNS_READ_VIEW_ENABLED', 'LEARNING_VECTOR_TURNS_ENABLED']
      .map((key) => [key, current[key] ?? 'true'])),
  }),

  steps: ({ env }): Step[] => [{
    title: `the embedding model ${MODEL.id} in ${MODEL_DIR}, and the server embeds with it`,
    ok: () => text(COMPLETE) === stamp && serverEmbeds(env),
    run: async () => {
      if (text(COMPLETE) === stamp) return // the files are whole: `ok` says what the server lacks
      const next = `${MODEL_DIR}.tmp`
      rmSync(next, { recursive: true, force: true })
      for (const file of MODEL.files) {
        mkdirSync(dirname(join(next, file.path)), { recursive: true })
        await download(`https://huggingface.co/${MODEL.id}/resolve/${MODEL.revision}/${file.path}`, join(next, file.path), file.sha256)
      }
      writeFileSync(join(next, 'COMPLETE'), stamp)
      await sh(['chmod', '-R', 'u=rwX,go=rX', next]) // the server's user reads it, whatever this run's umask
      if (existsSync(MODEL_DIR)) rmSync(MODEL_DIR, { recursive: true })
      renameSync(next, MODEL_DIR)
    },
  }],
}
