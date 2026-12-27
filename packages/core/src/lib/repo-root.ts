import { dirname, join, resolve } from 'node:path'
/** The Learner checkout root (helper scripts under scripts/ resolve against it). */
export const repoRoot = resolve(import.meta.dirname, '../../../..')
/**
 * A helper script the server runs, by its path in the repository. A release has it at the same path beside the compiled
 * binary (scripts/components/hindsight.ts, `ships`). A function, because Pikku's codegen evaluates this module's constants.
 */
export const helperScript = (path: string): string => join(import.meta.dirname.startsWith('/$bunfs') ? dirname(process.execPath) : repoRoot, path)
