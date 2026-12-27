import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { EMBEDDING_DIMENSIONS } from './embedding.js'

// Protocol Buffers, as much as an ONNX file needs: varint and length-delimited fields.
const varint = (value: number) => {
  const bytes: number[] = []
  for (; value > 127; value = Math.floor(value / 128)) bytes.push((value % 128) | 128)
  return Buffer.from([...bytes, value])
}
const int = (field: number, value: number) => Buffer.concat([varint(field * 8), varint(value)])
const bytes = (field: number, value: Buffer) => Buffer.concat([varint(field * 8 + 2), varint(value.length), value])
const text = (field: number, value: string) => bytes(field, Buffer.from(value))
const message = (field: number, ...parts: Buffer[]) => bytes(field, Buffer.concat(parts))
const INT64 = 7, FLOAT = 1
const tensorInfo = (field: number, name: string, type: number, shape: (number | string)[]) => message(field, text(1, name),
  message(2, message(1, int(1, type), message(2, ...shape.map(dim => message(1, typeof dim === 'number' ? int(1, dim) : text(2, dim)))))))
const node = (op: string, inputs: string[], output: string, ...attributes: Buffer[]) =>
  message(1, ...inputs.map(input => text(1, input)), text(2, output), text(4, op), ...attributes)

/**
 * A model directory for a server under test (LEARNER_EMBEDDING_MODEL_DIR): the model's special tokens at their real ids
 * plus `tokens` from id 104, as embedding.fixture.ts writes them, and an ONNX model with the real one's inputs and
 * output whose vector is the mean of a fixed pseudo-random row per token. No trained weights: texts that share tokens
 * are near each other, which is all a test of storage and search needs, and the real ONNX Runtime path runs.
 */
export function fixtureModelDirectory(dir: string, tokens: string[]): void {
  const special: Record<number, string> = { 0: '[PAD]', 100: '[UNK]', 101: '[CLS]', 102: '[SEP]', 103: '[MASK]' }
  const vocabulary = [...Array.from({ length: 104 }, (_, id) => special[id] ?? `[unused${id}]`), ...tokens]
  const table = new Float32Array(vocabulary.length * EMBEDDING_DIMENSIONS)
  let seed = 0x9e3779b9
  for (let i = 0; i < table.length; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    table[i] = seed / 2 ** 32 - 0.5
  }
  const ids = ['batch', 'tokens']
  const graph = message(7, text(2, 'learner-fixture-embedding'),
    node('Add', ['input_ids', 'token_type_ids'], 'typed'), node('Mul', ['typed', 'attention_mask'], 'ids'), node('Gather', ['table', 'ids'], 'rows'),
    node('ReduceMean', ['rows'], 'last_hidden_state', message(5, text(1, 'axes'), int(8, 1), int(20, 7)), message(5, text(1, 'keepdims'), int(3, 1), int(20, 2))),
    message(5, int(1, vocabulary.length), int(1, EMBEDDING_DIMENSIONS), int(2, FLOAT), text(8, 'table'), bytes(9, Buffer.from(table.buffer))),
    tensorInfo(11, 'input_ids', INT64, ids), tensorInfo(11, 'attention_mask', INT64, ids), tensorInfo(11, 'token_type_ids', INT64, ids),
    tensorInfo(12, 'last_hidden_state', FLOAT, ['batch', 1, EMBEDDING_DIMENSIONS]))
  mkdirSync(join(dir, 'onnx'), { recursive: true })
  writeFileSync(join(dir, 'vocab.txt'), vocabulary.join('\n') + '\n')
  writeFileSync(join(dir, 'onnx/model.onnx'), Buffer.concat([int(1, 8), message(8, int(2, 13)), graph]))
}
