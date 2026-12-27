import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Points LEARNER_EMBEDDING_MODEL_DIR at a throwaway directory whose vocabulary is the model's special tokens (at their real ids) plus `tokens` from id 104. */
export function fixtureVocabulary(tokens: string[]): void {
  const dir = mkdtempSync(join(tmpdir(), 'learner-embedding-'))
  const special: Record<number, string> = { 0: '[PAD]', 100: '[UNK]', 101: '[CLS]', 102: '[SEP]', 103: '[MASK]' }
  writeFileSync(join(dir, 'vocab.txt'), [...Array.from({ length: 104 }, (_, id) => special[id] ?? `[unused${id}]`), ...tokens].join('\n') + '\n')
  process.env.LEARNER_EMBEDDING_MODEL_DIR = dir
}
