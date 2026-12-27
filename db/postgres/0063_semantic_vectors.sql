-- Learner's own semantic vectors (ALL-503, ALL-505): one embedding per chunk of learning_semantic_index_chunks, in
-- Learner's database. Derived data: every row can be rebuilt from the chunks and the canonical message text.
--
-- pgvector's `vector` extension is not a trusted extension, so creating it takes a superuser. Where the role that
-- migrates is not one (a server install), the installer creates the extension in this database first and this line
-- is a no-op: IF NOT EXISTS returns before the privilege check. Using an installed extension needs no privilege.
CREATE EXTENSION IF NOT EXISTS vector;
-- db/tables.ts has no word for vector, so the table is declared there for its types only (declareOnly).
-- A chunk's vector goes with its chunk.
CREATE TABLE public.learning_semantic_vectors (
  chunk_id text PRIMARY KEY REFERENCES public.learning_semantic_index_chunks(chunk_id) ON DELETE CASCADE,
  embedding vector(384) NOT NULL,
  model text NOT NULL,
  embedded_at timestamptz NOT NULL DEFAULT now()
);
