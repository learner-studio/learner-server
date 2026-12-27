import { beforeAll, expect, test } from 'bun:test'
import { countTokens, embedWith, EMBEDDING_DIMENSIONS, EMBEDDING_MAX_TOKENS, EMBEDDING_QUERY_INSTRUCTION, tokenize } from './embedding.js'
import { fixtureVocabulary } from './embedding.fixture.js'

const VOCABULARY = ['hello', 'world', ',', '!', 'cafe', 'un', '##believ', '##able', '中', '文', '[', ']', 'sep', 'ab']
const id = (token: string) => 104 + VOCABULARY.indexOf(token)
beforeAll(() => fixtureVocabulary(VOCABULARY))

test('tokenizes as the model does: lowercased, accents stripped, punctuation and CJK alone, word pieces, each with its source offset', () => {
  expect(tokenize('Hello, WORLD!')).toEqual({ ids: ['hello', ',', 'world', '!'].map(id), offsets: [0, 5, 7, 12] })
  expect(tokenize('Café unbelievable 中文')).toEqual({ ids: ['cafe', 'un', '##believ', '##able', '中', '文'].map(id), offsets: [0, 5, 7, 13, 18, 19] })
  // a control character joins its neighbours, a no-break space separates, an emoji is two UTF-16 units and unknown
  expect(tokenize('a\u200bb\u00a0😀 hello')).toEqual({ ids: [id('ab'), 100, id('hello')], offsets: [0, 4, 7] })
  // a word with one piece missing, or longer than 100 characters, is one unknown token
  expect(tokenize(`unbelievablex ${'a'.repeat(101)}`).ids).toEqual([100, 100])
  // the model's special tokens are matched in the raw text, exactly as written
  expect(tokenize('hello [SEP] [sep]')).toEqual({ ids: [id('hello'), 102, id('['), id('sep'), id(']')], offsets: [0, 6, 12, 13, 16] })
  expect(countTokens('Hello, world!')).toBe(6)
  expect(countTokens('')).toBe(2)
})

test('embeds in order: instruction in front, cut at the model limit, between [CLS] and [SEP], L2-normalised', async () => {
  const seen: number[][] = []
  const vectors = await embedWith((ids) => { seen.push(ids); return new Float32Array(EMBEDDING_DIMENSIONS).fill(ids.length) }, ['hello', 'world '.repeat(600)], 'hello, ')
  expect(seen[0]).toEqual([101, id('hello'), id(','), id('hello'), 102])
  expect(seen[1]!.length).toBe(EMBEDDING_MAX_TOKENS)
  expect([seen[1]![0], seen[1]!.at(-1)]).toEqual([101, 102])
  expect(vectors.map(vector => vector.length)).toEqual([EMBEDDING_DIMENSIONS, EMBEDDING_DIMENSIONS])
  for (const vector of vectors) expect(Math.hypot(...vector)).toBeCloseTo(1, 6)
  expect(EMBEDDING_QUERY_INSTRUCTION).toBe('Represent this sentence for searching relevant passages: ')
  await expect(embedWith(() => new Float32Array(EMBEDDING_DIMENSIONS), ['hello'])).rejects.toThrow('zero or non-finite')
})
