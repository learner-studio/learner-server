/**
 * Docker, for the components that run in it: the distribution's own packages, which its updates then keep current.
 * One script, run by setup.ts as a step of the plan a person agrees to, and by `install server` when that runs alone.
 */
import { parseEnv, text } from './host.js'

/** The packages, for `ID` and `VERSION_ID` of an os-release file; undefined where this installer does not know them. */
export function dockerPackages(id = '', version = ''): string[] | undefined {
  if (id === 'debian' && Number(version) >= 13) return ['docker.io', 'docker-cli', 'docker-compose'] // Debian 12's compose is the old program, no plugin
  if (id === 'ubuntu' && Number(version) >= 22.04) return ['docker.io', 'docker-compose-v2']
  return undefined
}
export const packagesHere = () => { const { ID, VERSION_ID } = parseEnv(text('/etc/os-release')); return dockerPackages(ID, VERSION_ID) }

export const dockerDetail = (packages: string[]) =>
  `GrowthBook runs in it, and it is missing: the distribution's packages ${packages.join(', ')} (about 90 MB to download, 350 MB of disk), started now and at each boot. Docker makes the firewall drop traffic that this machine forwards between networks. --without-growthbook leaves out both`
export const DOCKER_ELSEWHERE = 'install it (https://docs.docker.com/engine/install/), or pass --without-growthbook'

/**
 * Root's. `--no-remove`: these packages conflict with Docker's own (docker-ce, containerd.io), and apt would take those
 * away. In a session of its own, so that Ctrl-C or a lost connection does not stop dpkg halfway. No other service is restarted.
 */
export const installDocker = (packages: string[]) => ['setsid', '--wait', 'sh', '-c', [
  'export DEBIAN_FRONTEND=noninteractive NEEDRESTART_SUSPEND=1',
  'apt-get -o DPkg::Lock::Timeout=300 update -q',
  `apt-get -o DPkg::Lock::Timeout=300 install -y -q --no-remove --no-install-recommends ${packages.join(' ')}`,
  'systemctl enable --quiet --now docker', 'docker info >/dev/null', 'docker compose version',
].join(' && ')]
