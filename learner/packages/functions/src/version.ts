// Imported, not read from disk at run time: the standalone build bundles it, and its binary has no package.json beside it.
import workspace from '../../../../package.json' with { type: 'json' }

/** The workspace version (root package.json), reported to authenticated clients only. */
export const SERVER_VERSION: string = workspace.version ?? '0.0.0'
