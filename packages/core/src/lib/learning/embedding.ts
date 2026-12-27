/**
 * Learner's own embedding: BAAI/bge-small-en-v1.5 on CPU, in this process (ALL-503 contract, ALL-504).
 *
 * The model is read from LEARNER_EMBEDDING_MODEL_DIR (`onnx/model.onnx`, `vocab.txt`); nothing is downloaded at run
 * time. The tokenizer is the model's own (BERT normaliser, pre-tokeniser and WordPiece) written out here, because
 * chunking needs every token's offset into the unchanged source. Inference is ONNX Runtime's native N-API binding,
 * called directly: from `node_modules` under `pikku dev`/`serve`, and from the two files the release binary carries
 * (pikku.config.json `backends.api.deploy.embed`, staged by scripts/embedding-runtime.ts), written out once beside the model
 * because `dlopen` cannot read the binary's embedded filesystem.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'

export const EMBEDDING_MODEL = 'BAAI/bge-small-en-v1.5'
export const EMBEDDING_DIMENSIONS = 384
/** The instruction BGE v1.5 expects in front of a short query that searches passages. */
export const EMBEDDING_QUERY_INSTRUCTION = 'Represent this sentence for searching relevant passages: '
/** The model's position limit, special tokens included; longer input is cut here. */
export const EMBEDDING_MAX_TOKENS = 512

const modelFile = (name: string): string => {
  const dir = process.env.LEARNER_EMBEDDING_MODEL_DIR
  if (!dir) throw new Error('LEARNER_EMBEDDING_MODEL_DIR is not set: the embedding model is installed, never downloaded at run time')
  const path = join(dir, name)
  if (!existsSync(path)) throw new Error(`The embedding model file ${path} is missing (LEARNER_EMBEDDING_MODEL_DIR)`)
  return path
}

// ── Tokenizer ────────────────────────────────────────────────────────────────────────────────────────────────────────

const CLS = 101, SEP = 102, UNK = 100, MAX_WORD_CHARS = 100
const SPECIAL_TOKENS = /\[PAD\]|\[UNK\]|\[CLS\]|\[SEP\]|\[MASK\]/g
const CONTROL = /\p{C}/u, SPACE = /[\t\n\r\p{Z}]/u, MARK = /\p{Mn}/u, PUNCTUATION = /[!-/:-@[-`{-~]|\p{P}/u
const isCjk = (cp: number) => (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x20000 && cp <= 0x2a6df)
  || (cp >= 0x2a700 && cp <= 0x2b73f) || (cp >= 0x2b740 && cp <= 0x2b81f) || (cp >= 0x2b920 && cp <= 0x2ceaf)
  || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x2f800 && cp <= 0x2fa1f)

type Vocabulary = { dir: string; ids: Map<string, number>; sha256: string }
let vocabulary: Vocabulary | undefined
const loadVocabulary = (): Vocabulary => {
  if (vocabulary && vocabulary.dir === process.env.LEARNER_EMBEDDING_MODEL_DIR) return vocabulary
  const bytes = readFileSync(modelFile('vocab.txt'))
  const ids = new Map(bytes.toString('utf8').trimEnd().split('\n').map((token, id) => [token, id] as const))
  return vocabulary = { dir: process.env.LEARNER_EMBEDDING_MODEL_DIR!, ids, sha256: createHash('sha256').update(bytes).digest('hex') }
}
/** The identity of the tokenizer in use: the SHA-256 of the model's vocabulary file. */
export const embeddingTokenizerSha256 = (): string => loadVocabulary().sha256

/** One word of normalised characters, each with the UTF-16 offset of the source character it came from. */
type Word = { chars: string[]; at: number[] }

/**
 * The model's tokens for `text`, without [CLS] and [SEP]: ids, and for each the UTF-16 offset in `text` where it starts.
 * Same steps as the model's tokenizer.json: its five special tokens are matched in the raw text; the rest is cleaned
 * (control characters dropped), CJK characters stand alone, accents are stripped (NFD, marks removed), lowercased,
 * split on whitespace and around each punctuation character, then WordPiece (greedy longest match, a word over 100
 * characters or with no match is [UNK]).
 */
export function tokenize(text: string): { ids: number[]; offsets: number[] } {
  const vocab = loadVocabulary().ids
  const ids: number[] = [], offsets: number[] = []
  const wordPiece = ({ chars, at }: Word) => {
    if (chars.length === 0) return
    const first = ids.length
    const unknown = () => { ids.length = offsets.length = first; ids.push(UNK); offsets.push(at[0]!) }
    if (chars.length > MAX_WORD_CHARS) return unknown()
    for (let start = 0; start < chars.length;) {
      let end = chars.length, id: number | undefined
      for (; end > start; end--) {
        id = vocab.get((start > 0 ? '##' : '') + chars.slice(start, end).join(''))
        if (id !== undefined) break
      }
      if (id === undefined) return unknown()
      ids.push(id); offsets.push(at[start]!)
      start = end
    }
  }
  const plain = (from: number, to: number) => {
    let word: Word = { chars: [], at: [] }
    const flush = () => { wordPiece(word); word = { chars: [], at: [] } }
    for (let index = from; index < to;) {
      const cp = text.codePointAt(index)!, char = String.fromCodePoint(cp), at = index
      index += char.length
      if (SPACE.test(char)) { flush(); continue }
      if (cp === 0 || cp === 0xfffd || CONTROL.test(char)) continue
      if (isCjk(cp)) { flush(); wordPiece({ chars: [char], at: [at] }); continue }
      for (const decomposed of char.normalize('NFD')) {
        if (MARK.test(decomposed)) continue
        for (const lower of decomposed.toLowerCase()) {
          if (PUNCTUATION.test(lower)) { flush(); wordPiece({ chars: [lower], at: [at] }) }
          else { word.chars.push(lower); word.at.push(at) }
        }
      }
    }
    flush()
  }
  let from = 0
  for (const special of text.matchAll(SPECIAL_TOKENS)) {
    plain(from, special.index)
    ids.push(vocab.get(special[0])!); offsets.push(special.index)
    from = special.index + special[0].length
  }
  plain(from, text.length)
  return { ids, offsets }
}

/** Token count by the model's tokenizer, special tokens included. */
export const countTokens = (text: string): number => tokenize(text).ids.length + 2

// ── Inference ────────────────────────────────────────────────────────────────────────────────────────────────────────

/** Runs the model on one sequence of token ids (specials included) and returns its [CLS] vector, not normalised. */
export type EmbeddingModel = (ids: number[]) => Float32Array

/**
 * Embeds `texts` in order with `model`: instruction + text, cut at the model's limit, [CLS] vector, L2-normalised.
 * One sequence per run: on CPU that is faster than a padded batch, and the event loop gets a turn between runs.
 */
export async function embedWith(model: EmbeddingModel, texts: string[], instruction = ''): Promise<number[][]> {
  const vectors: number[][] = []
  for (const text of texts) {
    const ids = [CLS, ...tokenize(instruction + text).ids.slice(0, EMBEDDING_MAX_TOKENS - 2), SEP]
    const vector = model(ids)
    if (vector.length !== EMBEDDING_DIMENSIONS) throw new Error(`The embedding model returned ${vector.length} dimensions, not ${EMBEDDING_DIMENSIONS}`)
    const norm = Math.hypot(...vector)
    if (!(norm > 0)) throw new Error('The embedding model returned a zero or non-finite vector')
    vectors.push(Array.from(vector, value => value / norm))
    await new Promise<void>(resolve => setImmediate(resolve))
  }
  return vectors
}

const nodeRequire = createRequire(import.meta.url)
const RUNTIME_LIBRARY = process.platform === 'darwin' ? 'libonnxruntime.1.dylib' : 'libonnxruntime.so.1'

/** Where ONNX Runtime's binding is on disk, its shared library beside it under the name the binding links to. */
function runtimeBinding(): string {
  const { PIKKU_EMBEDDED_ORT_BINDING: binding, PIKKU_EMBEDDED_ORT_LIBRARY: library } = process.env
  if (!binding || !library) {
    return join(dirname(nodeRequire.resolve('onnxruntime-node')), '../bin/napi-v6', process.platform, process.arch, 'onnxruntime_binding.node')
  }
  // The release binary: a directory named for the content, so a new release never rewrites a library an old one has mapped.
  const files = [['onnxruntime_binding.node', readFileSync(binding)], [RUNTIME_LIBRARY, readFileSync(library)]] as const
  const hash = createHash('sha256')
  for (const [, bytes] of files) hash.update(bytes)
  const dir = join(dirname(dirname(modelFile('onnx/model.onnx'))), 'runtime', hash.digest('hex').slice(0, 16))
  mkdirSync(dir, { recursive: true })
  for (const [name, bytes] of files) {
    const target = join(dir, name)
    if (existsSync(target) && readFileSync(target).equals(bytes)) continue
    const partial = `${target}.${process.pid}.partial`
    writeFileSync(partial, bytes, { mode: 0o755 })
    renameSync(partial, target) // atomic: a killed or concurrent start never leaves half a library
  }
  return join(dir, 'onnxruntime_binding.node')
}

class Tensor {
  readonly location = 'cpu'
  constructor(readonly type: string, readonly data: BigInt64Array | Float32Array, readonly dims: number[]) {}
}

let nativeModel: EmbeddingModel | undefined
function loadModel(): EmbeddingModel {
  if (nativeModel) return nativeModel
  const model = modelFile('onnx/model.onnx')
  const binding = nodeRequire(runtimeBinding())
  binding.initOrtOnce(2 /* warnings */, Tensor, true)
  const session = new binding.InferenceSession()
  // Four threads: past that this model gains nothing, and the default (every core) collapses on a busy machine.
  session.loadModel(model, { intraOpNumThreads: 4 })
  return nativeModel = (ids) => {
    const dims = [1, ids.length]
    const output = session.run({
      input_ids: new Tensor('int64', BigInt64Array.from(ids, BigInt), dims),
      attention_mask: new Tensor('int64', new BigInt64Array(ids.length).fill(1n), dims),
      token_type_ids: new Tensor('int64', new BigInt64Array(ids.length), dims),
    }, { last_hidden_state: null }, {}).last_hidden_state as Tensor
    return (output.data as Float32Array).subarray(0, output.dims[2])
  }
}

/** Embeds passages (no instruction); one L2-normalised vector of EMBEDDING_DIMENSIONS per text, in order. */
export const embedPassages = (texts: string[]): Promise<number[][]> => embedWith(loadModel(), texts)

/** Embeds search queries (BGE's query instruction applied here); L2-normalised, in order. */
export const embedQueries = (texts: string[]): Promise<number[][]> => embedWith(loadModel(), texts, EMBEDDING_QUERY_INSTRUCTION)
