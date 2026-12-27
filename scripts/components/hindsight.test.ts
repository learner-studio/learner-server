import { expect, test } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { LEARNING_BGE_TOKENIZER } from '@learner/core/lib/learning/learning-semantic-index.js'
import { hindsight, MODEL, unit } from './hindsight.js'
import { MARK } from './host.js'

const ROOT = join(import.meta.dir, '../..')

test('the installer fetches the model snapshot the server tokenizes with, and ships files that exist', () => {
  expect(LEARNING_BGE_TOKENIZER).toContain(`models--${MODEL.id.replace('/', '--')}/snapshots/${MODEL.revision}/`)
  for (const path of hindsight.ships!) expect(existsSync(join(ROOT, path))).toBe(true)
})

test('the unit is this installer\'s, on this install\'s data directory', () => {
  const rendered = unit(readFileSync(join(ROOT, 'deploy/systemd/learner-hindsight.service'), 'utf8'))
  expect(rendered.startsWith(`${MARK}\n[Unit]\n`)).toBe(true)
  expect(rendered).toContain('ReadWritePaths=/var/lib/learner-hindsight\n')
  expect(rendered).not.toContain('biztools')
})

test('settings: one password, kept on a rerun, and a switch someone turned off stays off', () => {
  const first = hindsight.settings!({})
  expect(first.LEARNER_HINDSIGHT_DATABASE_URL).toMatch(/^postgres:\/\/learner_vectors:[0-9a-f]{48}@127\.0\.0\.1:5432\/hindsight$/)
  expect(first.LEARNING_SEMANTIC_INDEX_ENABLED).toBe('true')
  const off = { ...first, LEARNING_SEMANTIC_INDEX_ENABLED: 'false' }
  expect(hindsight.settings!(off)).toEqual(off)
})
