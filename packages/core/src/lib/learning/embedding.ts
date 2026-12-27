/**
 * Learner's own embedding module (ALL-503 contract, lane `embed`, ALL-504).
 * The model files are read from LEARNER_EMBEDDING_MODEL_DIR; nothing is downloaded at run time.
 */
export const EMBEDDING_MODEL = 'BAAI/bge-small-en-v1.5'
export const EMBEDDING_DIMENSIONS = 384

const notBuilt = (name: string): never => {
  throw new Error(`${name} is not built yet (ALL-504)`)
}

/** Embeds passages (no instruction prefix); one L2-normalised vector of EMBEDDING_DIMENSIONS per text. */
export const embedPassages = async (texts: string[]): Promise<number[][]> => notBuilt(`embedPassages(${texts.length})`)

/** Embeds search queries (BGE's query instruction applied inside); L2-normalised. */
export const embedQueries = async (texts: string[]): Promise<number[][]> => notBuilt(`embedQueries(${texts.length})`)

/** Token count by the model's tokenizer, special tokens included. */
export const countTokens = (text: string): number => notBuilt(`countTokens(${text.length})`)
