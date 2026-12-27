import base from '../../apps/web/src-tauri/tauri.conf.json' with { type: 'json' }
import rc from '../../apps/web/src-tauri/tauri.rc.conf.json' with { type: 'json' }

/**
 * What a build is called. `LEARNER_CHANNEL=rc` makes the release candidate, a separate app with
 * its own key-store entry and its own files. Without it every value here is the release's, and
 * Tauri gets no extra config.
 */
export const channels = {
  release: {
    name: base.productName,
    identifier: base.identifier,
    file: 'Learner',
    artifact: 'learner-mac',
    // As in apps/web/src-tauri/src: platform.rs `config_dir` (on a Mac, from the home folder) and pairing.rs.
    dataFolder: 'Library/Application Support/Learner',
    keyServices: ['learner-server', 'learner-server-pairing'],
    config: [] as string[],
  },
  rc: {
    name: rc.productName,
    identifier: rc.identifier,
    file: 'Learner-RC',
    artifact: 'learner-mac-rc',
    dataFolder: 'Library/Application Support/Learner RC',
    keyServices: ['learner-server-rc', 'learner-server-pairing-rc'],
    // From apps/web/src-tauri, where bundle.sh starts Tauri.
    config: ['--config', 'tauri.rc.conf.json'],
  },
}
export type ChannelName = keyof typeof channels

export function channelName(value = process.env.LEARNER_CHANNEL): ChannelName {
  if (!value) return 'release'
  if (value !== 'rc') throw new Error(`LEARNER_CHANNEL can only be rc, not ${value}.`)
  return value
}
export const channel = channels[channelName()]

/** For the build workflow and bundle.sh: one value, a list as one word per line. */
if (import.meta.main) {
  const key = process.argv[2]
  if (key !== 'name' && key !== 'artifact' && key !== 'file' && key !== 'config') throw new Error('Use `name`, `artifact`, `file` or `config`.')
  console.log([channel[key]].flat().join('\n'))
}
