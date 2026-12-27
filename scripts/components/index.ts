/**
 * The parts of a server install beside the server itself. Each is one file here and one line in `components`.
 * scripts/server-install.ts runs the list, in order, once the server is healthy: for an install, `--check` and
 * `--dry-run` alike (steps.ts). scripts/release.ts ships what the parts name.
 *
 * A part that fails leaves the server running and does not stop the parts after it; the install then exits non-zero.
 */
import type { Step } from '../steps.js'
import { growthbook } from './growthbook.js'
import { hindsight } from './hindsight.js'

export interface ComponentContext {
  /** The installed release (/opt/learner/<version>); what a component `ships` is in it, at its path in the repository. */
  release: string
  /** /etc/learner/learner.env as the server reads it, the components' own `settings` included. */
  env: Record<string, string>
}

export interface Component {
  /** Names it in a failure; in lower case it is its id, and `--without-<id>` leaves it out. */
  name: string
  /** What it takes (time, disk, memory), to follow "<name> takes"; said before the first change when it is not in place. */
  cost: string
  /** What a server without it does not do, for the person who chooses. */
  without: string
  /** What must be there for it, in one phrase to follow "Needs"; `problems` checks it. */
  needs: string
  /** A file that is there once it is installed, and that anyone may see: its systemd unit. */
  trace: string
  /** Files and directories of the repository it installs from. */
  ships?: readonly string[]
  /** What this machine lacks for it, each with the command that fixes it; empty when it can be installed. Reads only. `release`: the one being installed. */
  problems?: (release: string) => string[] | Promise<string[]>
  /**
   * Keys the server needs in learner.env, given what it will hold: what is there now, under the server's own settings. Written with the server's own settings, before it
   * starts, so it restarts at most once. Return the same values for the same input: a secret already there is kept.
   */
  settings?: (current: Record<string, string>) => Record<string, string>
  /** Making the list must not fail on a machine that has no server yet (`--dry-run`): there `env` is empty. */
  steps: (context: ComponentContext) => Step[]
  /** What a person still has to do. */
  after?: (env: Record<string, string>) => string[]
}

export const components: readonly Component[] = [hindsight, growthbook]
export const partId = (c: Component) => c.name.toLowerCase()
/** The `--without-<id>` and `--with-<id>` flags, for parseArgs. */
export const partOptions = Object.fromEntries(components.flatMap((c) => [`without-${partId(c)}`, `with-${partId(c)}`]).map((name) => [name, { type: 'boolean' }])) as Record<`without-${string}` | `with-${string}`, { type: 'boolean' }>
/** The ids left out: by a flag, or `before` (LEFT_OUT on the server) unless a flag asks for the part now. */
export const leftOut = (flags: Record<string, unknown>, before: readonly string[] = []) => components.map(partId).filter((id) => {
  if (flags[`without-${id}`] && flags[`with-${id}`]) throw new Error(`--with-${id} and --without-${id} exclude each other`)
  return flags[`without-${id}`] || (before.includes(id) && !flags[`with-${id}`])
})
