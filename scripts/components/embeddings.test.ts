import { expect, test } from 'bun:test'
import { embeddings, MODEL, MODEL_DIR } from './embeddings.js'

test('settings: where the server reads the model, and a switch someone turned off stays off', () => {
  const first = embeddings.settings!({})
  expect(first).toMatchObject({ LEARNER_EMBEDDING_MODEL_DIR: MODEL_DIR, LEARNING_SEMANTIC_INDEX_ENABLED: 'true' })
  const off = { ...first, LEARNING_SEMANTIC_INDEX_ENABLED: 'false' }
  expect(embeddings.settings!(off)).toEqual(off)
})

test('every model file is pinned: a path inside the directory and a sha256', () => {
  expect(MODEL.revision).toMatch(/^[0-9a-f]{40}$/)
  for (const file of MODEL.files) expect(file).toEqual({ path: expect.stringMatching(/^[\w.-]+(\/[\w.-]+)*$/), sha256: expect.stringMatching(/^[0-9a-f]{64}$/) })
})
