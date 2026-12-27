/**
 * GrowthBook (experiments and flags) beside the server: its app and its MongoDB as Docker containers, on loopback only.
 *
 * A fresh GrowthBook gives its owner account to the first visitor, so this installer is that visitor: it claims the
 * account in the step that starts the containers, and stops them again if it cannot. The server's read key is
 * GrowthBook's own SECRET_API_KEY (role `readonly`, valid once an owner exists): learner.env has it before the server
 * starts, and nothing has to be read back out of GrowthBook.
 *
 * Ports bound to loopback are not enough: before Docker 28 (Debian 13 has 26) a neighbour on the network can route
 * straight to a container's own address. A firewall rule of ours, on the bridge the compose file names, closes that.
 *
 * What it owns: the units learner-growthbook-guard (that rule) and learner-growthbook-postgres (its way to the `habits` database), /etc/learner/growthbook (compose file, growthbook.env, owner.env: the owner's sign-in), its keys in
 * learner.env, and the compose project `learner-growthbook`. No secret is printed or put in an argument list.
 */
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, statfsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { read, sh, withUndo } from '../steps.js'
import { active, alone, envFile, ETC, MARK, mergeEnv, ownHabits, parseEnv, portFree, sqlOk, systemctl, text, unitPath, writeSecret } from './host.js'
import { DOCKER_ELSEWHERE, dockerDetail, installDocker, packagesHere } from './docker.js'
import type { Component } from './index.js'

export const LOOPBACK = { app: 'http://127.0.0.1:3200', api: 'http://127.0.0.1:3201' }
const DIR = `${ETC}/growthbook`
/** Where a server whose GrowthBook somebody set up by hand keeps the read key (deploy/systemd). */
const OTHER_KEY = `${ETC}/growthbook-read.env`
const COMPOSE = join(DIR, 'docker-compose.yml'), GB_ENV = join(DIR, 'growthbook.env'), OWNER_ENV = join(DIR, 'owner.env')
const FILE = 'deploy/growthbook/docker-compose.yml'
const PROJECT = 'learner-growthbook', VOLUME = `${PROJECT}_mongo_data`
const SERVICES = ['growthbook', 'mongo']
const GUARD = 'learner-growthbook-guard'
/** New connections forwarded into the bridge from anywhere else; this machine's own go through OUTPUT. Docker leaves `mangle` alone. */
const BRIDGE = 'br-learner-gb'
const RULE = `FORWARD ! -i ${BRIDGE} -o ${BRIDGE} -m conntrack --ctstate NEW -j DROP`
const GUARD_UNIT = `${MARK}
[Unit]
Description=Keep other machines out of GrowthBook's containers
Before=docker.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/bin/sh -c 'iptables -t mangle -C ${RULE} 2>/dev/null || iptables -t mangle -A ${RULE}'
ExecStop=/bin/sh -c 'iptables -t mangle -D ${RULE}'

[Install]
WantedBy=multi-user.target
`
/**
 * GrowthBook reads the `habits` database as a role that can only read habit_events. Its container cannot reach a Postgres
 * that listens on loopback, and nothing about that Postgres is changed for it: this socket, in a directory the compose
 * file mounts, leads to 127.0.0.1:5432, where the role's password is asked for as from any local program.
 */
export const READER = 'learner_habits_reader'
const PROXY = 'learner-growthbook-postgres', PROXY_DIR = '/run/learner-growthbook'
const PROXY_UNITS = {
  [unitPath(PROXY).replace(/service$/, 'socket')]: `${MARK}
[Unit]
Description=Postgres on this machine, for GrowthBook's container
Before=docker.service

[Socket]
ListenStream=${PROXY_DIR}/.s.PGSQL.5432

[Install]
WantedBy=sockets.target
`,
  [unitPath(PROXY)]: `${MARK}
[Unit]
Description=Postgres on this machine, for GrowthBook's container
Requires=${PROXY}.socket
After=${PROXY}.socket

[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:5432
DynamicUser=yes
`,
}
/** What the Speaking Coach needs in GrowthBook, as its own documents by collection; getSpeakingCoachDesign reads the experiment. */
const SEED = 'deploy/growthbook/speaking-coach.json'
const COMPANY = 'Learner'
const NEEDS_BYTES = 6e9

type Env = Record<string, string>
const secret = () => randomBytes(32).toString('hex')
const isLoopback = (url: string) => /^https?:\/\/(localhost|127(\.\d+){3}|\[::1\])(:\d+)?(\/|$)/.test(url)

/**
 * Its keys in learner.env: the read key, made once, and the URLs the server advertises. On a same-machine install those
 * are loopback. On a remote one there are none, until the operator puts GrowthBook on origins of its own behind a login
 * gate and names both in learner.env; GrowthBook is then told the same two.
 */
export function growthbookSettings(server: Env): Env {
  const { LEARNER_GROWTHBOOK_URL: app = '', LEARNER_GROWTHBOOK_API_URL: api = '' } = server
  if (Boolean(app) !== Boolean(api)) throw new Error('LEARNER_GROWTHBOOK_URL and LEARNER_GROWTHBOOK_API_URL in learner.env must be set together')
  const published = app && !(isLoopback(app) && isLoopback(api))
  const own = published ? { app, api } : isLoopback(server.LEARNER_PUBLIC_API_URL!) ? LOOPBACK : { app: '', api: '' }
  return {
    LEARNER_GROWTHBOOK_READ_KEY: server.LEARNER_GROWTHBOOK_READ_KEY || `secret_readonly_${secret()}`, LEARNER_GROWTHBOOK_READ_URL: LOOPBACK.api,
    ...(own.app || app ? { LEARNER_GROWTHBOOK_URL: own.app, LEARNER_GROWTHBOOK_API_URL: own.api } : {}),
  }
}

/** GrowthBook's own two files, from the server's settings and what is there already: a secret is made once and then kept. */
export function growthbookFiles(server: Env, was: { gb: string; owner: string }, mongoHost = 'mongo:27017') {
  const gb = parseEnv(was.gb), owner = parseEnv(was.owner), mongo = gb.MONGO_INITDB_ROOT_PASSWORD ?? secret()
  return {
    gb: mergeEnv(was.gb, {
      NODE_ENV: 'production', APP_ORIGIN: server.LEARNER_GROWTHBOOK_URL || LOOPBACK.app, API_HOST: server.LEARNER_GROWTHBOOK_API_URL || LOOPBACK.api,
      MONGO_INITDB_ROOT_USERNAME: 'root', MONGO_INITDB_ROOT_PASSWORD: mongo, MONGODB_URI: `mongodb://root:${mongo}@${mongoHost}/growthbook?authSource=admin`,
      JWT_SECRET: gb.JWT_SECRET ?? secret(), ENCRYPTION_KEY: gb.ENCRYPTION_KEY ?? secret(),
      SECRET_API_KEY: server.LEARNER_GROWTHBOOK_READ_KEY ?? '', SECRET_API_KEY_ROLE: 'readonly',
      HABITS_READER_PASSWORD: gb.HABITS_READER_PASSWORD ?? secret(),
    }),
    owner: mergeEnv(was.owner, {
      GROWTHBOOK_OWNER_EMAIL: owner.GROWTHBOOK_OWNER_EMAIL ?? (server.LEARNER_ADMIN_EMAILS ?? '').split(',')[0]!, GROWTHBOOK_OWNER_PASSWORD: owner.GROWTHBOOK_OWNER_PASSWORD ?? secret(),
    }),
  }
}

const call = (path: string, init: RequestInit = {}, seconds = 10) => fetch(`${LOOPBACK.api}${path}`, { ...init, signal: AbortSignal.timeout(seconds * 1000) })
  .catch((error: Error) => { throw new Error(`GrowthBook did not answer ${path}: ${error.message}`) })
// The first writes build every index: more than 10 s on a slow or busy machine.
const post = (path: string, body: unknown, token?: string) => call(path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) }, 120)
const owner = () => { const env = envFile(OWNER_ENV); return { email: env.GROWTHBOOK_OWNER_EMAIL ?? '', password: env.GROWTHBOOK_OWNER_PASSWORD ?? '' } }
export const isOurs = () => envFile(OWNER_ENV).GROWTHBOOK_OWNER_CLAIMED === 'true'
/** Its API is up. */
export const answers = () => call('/auth/hasorgs').then((r) => r.ok, () => false)
const claimed = async () => ((await (await call('/auth/hasorgs')).json()) as { hasOrganizations: boolean }).hasOrganizations

/** The server can read a GrowthBook that is ours. Being claimed is not enough: the read key works in a stranger's organization too. */
export async function ours(readKey: string | undefined) {
  if (!(await claimed())) throw new Error('its owner account is not claimed')
  if (!isOurs()) throw new Error('somebody else claimed its owner account')
  const listed = await call('/api/v1/experiments?limit=1', { headers: { authorization: `Bearer ${readKey}` } })
  if (!listed.ok) throw new Error(`the server's read key is refused (HTTP ${listed.status})`)
  return true
}
/** Take the owner account, and record it: from then on its password is the owner's to change. `reset`: how to delete a GrowthBook that somebody else claimed. */
export async function claim(reset: string) {
  if (isOurs() && await claimed()) return
  const first = await claimed() || await post('/auth/firsttime', { ...owner(), name: 'Learner owner', companyname: COMPANY })
  if (first === true || !first.ok) { // claimed, or half: a run cut short may have left our user, with or without its organization
    const login = await post('/auth/login', owner())
    if (!login.ok) throw new Error(`somebody else claimed its owner account first. If nothing in it is worth keeping, ${reset} and run this again`)
    if (!(await claimed())) await post('/organization', { company: COMPANY }, ((await login.json()) as { token: string }).token)
  }
  writeSecret(OWNER_ENV, mergeEnv(text(OWNER_ENV), { GROWTHBOOK_OWNER_CLAIMED: 'true' }))
}

/** GrowthBook's own encryption of a data source's connection (crypto-js AES with a passphrase, which is OpenSSL's `enc -aes-256-cbc -md md5`). */
export function encryptParams(params: object, passphrase: string, salt = randomBytes(8)): string {
  let key = Buffer.alloc(0)
  for (let block = Buffer.alloc(0); key.length < 48; key = Buffer.concat([key, block])) block = createHash('md5').update(Buffer.concat([block, Buffer.from(passphrase), salt])).digest()
  const cipher = createCipheriv('aes-256-cbc', key.subarray(0, 32), key.subarray(32, 48))
  return Buffer.concat([Buffer.from('Salted__'), salt, cipher.update(JSON.stringify(params)), cipher.final()]).toString('base64')
}
/** JavaScript that makes `docs` of the seed: [collection, document] pairs for an `organization`. `habitsHost`: where GrowthBook finds the `habits` database. */
export function seedDocs(release: string, habitsHost: string): string {
  const { ENCRYPTION_KEY, HABITS_READER_PASSWORD } = envFile(GB_ENV)
  const params = encryptParams({ host: habitsHost, port: 5432, user: READER, password: HABITS_READER_PASSWORD, database: 'habits', defaultSchema: 'public', ssl: false }, ENCRYPTION_KEY!)
  return `const seed = ${readFileSync(join(release, SEED), 'utf8')}, params = ${JSON.stringify(params)}, phaseSeed = ${JSON.stringify(randomUUID())}, now = new Date(), dates = { dateCreated: now, dateUpdated: now }
for (const d of seed.datasources) d.params = params
for (const t of seed.facttables) t.columns = t.columns.map((c) => ({ ...c, ...dates }))
for (const e of seed.experiments) { e.uid = phaseSeed.replaceAll('-', ''); e.phases = e.phases.map((p) => ({ ...p, dateStarted: now, seed: phaseSeed })) }
// The experiment last: where it is, so is what it refers to.
const docs = ['datasources', 'facttables', 'metrics', 'factmetrics', 'experiments'].flatMap((name) => seed[name].map((doc) => [name, { ...doc, ...dates, organization }]))
`
}
/** Runs in the MongoDB container, which has its password in its environment. A document that is there stays as it is. */
const seedScript = (release: string) => `db.getSiblingDB('admin').auth(process.env.MONGO_INITDB_ROOT_USERNAME, process.env.MONGO_INITDB_ROOT_PASSWORD)
const gb = db.getSiblingDB('growthbook'), organization = gb.organizations.findOne().id
${seedDocs(release, PROXY_DIR)}
for (const [name, doc] of docs) gb[name].updateOne({ organization, id: doc.id }, { $setOnInsert: doc }, { upsert: true })
`
export async function seeded(release: string, readKey: string | undefined) {
  const id = (JSON.parse(readFileSync(join(release, SEED), 'utf8')) as { experiments: { id: string }[] }).experiments[0]!.id
  return (await call(`/api/v1/experiments/${id}`, { headers: { authorization: `Bearer ${readKey}` } })).ok
}
/** The role GrowthBook reads the habit events with. */
export function makeReader(sqlOk: (sql: string, database?: string) => string) {
  if (!sqlOk(`SELECT 1 FROM pg_roles WHERE rolname = '${READER}'`)) sqlOk(`CREATE ROLE ${READER}`)
  sqlOk(`ALTER ROLE ${READER} LOGIN PASSWORD '${envFile(GB_ENV).HABITS_READER_PASSWORD}'; ALTER ROLE ${READER} SET default_transaction_read_only = on`)
  sqlOk(`GRANT SELECT ON habit_events TO ${READER}`, 'habits')
}

const compose = (...args: string[]) => ['docker', 'compose', '-p', PROJECT, '-f', COMPOSE, ...args]
/** Both containers run, from the files as they are now: `up` would change nothing. (`config --hash` disagrees with `up` in Compose 2.26, Debian 13's.) */
function current(): boolean {
  const running = read(compose('ps', '--status', 'running', '--services')).out.split('\n').sort().join(), up = read(compose('up', '-d', '--dry-run'))
  if (running !== SERVICES.join()) throw new Error('its containers do not run')
  if (!existsSync(`/sys/class/net/${BRIDGE}`)) throw new Error(`its network is not on the bridge ${BRIDGE}, which the firewall rule guards: sudo docker compose -p ${PROJECT} down, then run this again`)
  if (up.code !== 0 || /\b(Creat|Recreat|Start)/.test(up.out + up.err)) throw new Error('its containers run on older settings')
  return true
}
/** What this machine lacks for it (index.ts). */
async function problems(): Promise<string[]> {
  const skip = 'or pass --without-growthbook'
  const docker = Boolean(Bun.which('docker'))
  if (!docker && !packagesHere()) return [`GrowthBook runs in Docker, which is not installed: ${DOCKER_ELSEWHERE}`] // elsewhere it is the first step
  if (docker && read(['docker', 'info']).code !== 0) return [`GrowthBook runs in Docker, which does not answer: start it (systemctl enable --now docker), ${skip}`]
  if (docker && read(['docker', 'compose', 'version']).code !== 0) return [`GrowthBook needs Docker's compose plugin: install it (Debian 13: apt install docker-compose; Ubuntu: apt install docker-compose-v2), ${skip}`]
  const found: string[] = [], installed = existsSync(GB_ENV)
  if (!installed && envFile(OTHER_KEY).LEARNER_GROWTHBOOK_READ_KEY) found.push(`this server already reads a GrowthBook (${OTHER_KEY}), which this installer did not set up: pass --without-growthbook to keep it`)
  if (docker && !installed && read(['docker', 'volume', 'inspect', VOLUME]).code === 0) found.push(`Docker volume ${VOLUME} holds an earlier GrowthBook, but ${GB_ENV} with its keys is gone: restore that file, or delete the volume if its data can go, ${skip}`)
  const up = docker && read(['docker', 'ps', '-q', '--filter', `label=com.docker.compose.project=${PROJECT}`, '--filter', 'label=com.docker.compose.service=growthbook']).out
  if (!up) for (const port of [3200, 3201]) if (!(await portFree(port))) found.push(`port ${port} is taken (ss -ltnp 'sport = :${port}' names the program; another GrowthBook, perhaps), and GrowthBook needs it: stop that, ${skip}`)
  if (process.arch === 'x64' && !/^flags\s*:.*\bavx\b/m.test(text('/proc/cpuinfo'))) found.push(`GrowthBook's MongoDB needs a CPU with AVX, and this one (or its virtual machine's CPU type) has none: ${skip.slice(3)}`)
  if (!installed) { const { bavail, bsize } = statfsSync('/var/lib'); if (bavail * bsize < NEEDS_BYTES) found.push(`GrowthBook's images need about ${NEEDS_BYTES / 1e9} GB in /var/lib, and ${(bavail * bsize / 1e9).toFixed(1)} GB is free: make room, ${skip}`) }
  return found
}

const steps: Component['steps'] = ({ release, env }) => {
  const files = () => growthbookFiles(env, { gb: text(GB_ENV), owner: text(OWNER_ENV) })
  const shipped = () => readFileSync(join(release, FILE), 'utf8')
  const packages = Bun.which('docker') ? undefined : packagesHere()
  return [{
    title: 'Docker, with its compose plugin', detail: packages && dockerDetail(packages),
    ok: () => Boolean(Bun.which('docker')) && read(['docker', 'info']).code === 0 && read(['docker', 'compose', 'version']).code === 0,
    run: () => { if (!packages) throw new Error('it does not work here: `docker info` and `docker compose version` say why'); return sh(installDocker(packages)) },
  }, {
    title: `GrowthBook's keys and its owner's sign-in, generated, in ${DIR} (root only)`,
    ok: () => { const { gb, owner } = files(); return gb === text(GB_ENV) && owner === text(OWNER_ENV) },
    run: () => {
      const { gb, owner } = files()
      mkdirSync(DIR, { recursive: true, mode: 0o700 })
      writeSecret(OWNER_ENV, owner)
      writeSecret(GB_ENV, gb) // last: `problems` takes it for the sign that this installer was here
    },
  }, {
    title: `a firewall rule that keeps other machines out of GrowthBook's containers (${GUARD})`,
    ok: () => text(unitPath(GUARD)) === GUARD_UNIT && active(GUARD) && read(['iptables', '-t', 'mangle', '-C', ...RULE.split(' ')]).code === 0,
    run: async () => {
      writeFileSync(unitPath(GUARD), GUARD_UNIT, { mode: 0o644 })
      await systemctl('daemon-reload')
      await systemctl('enable', '--quiet', GUARD)
      await systemctl('restart', GUARD)
    },
  }, ...(ownHabits(env.LEARNER_HABITS_DATABASE_URL) ? [{
    title: `the role ${READER}, which GrowthBook reads the habit events with, through the socket of ${PROXY}`,
    ok: () => Object.entries(PROXY_UNITS).every(([path, content]) => text(path) === content) && read(['psql', '-X', '-Atqc', 'SELECT 1 FROM habit_events LIMIT 0'], {
      cwd: '/', env: { PGHOST: PROXY_DIR, PGUSER: READER, PGDATABASE: 'habits', PGPASSWORD: envFile(GB_ENV).HABITS_READER_PASSWORD },
    }).code === 0,
    run: async () => {
      makeReader(sqlOk)
      for (const [path, content] of Object.entries(PROXY_UNITS)) writeFileSync(path, content, { mode: 0o644 })
      await systemctl('daemon-reload')
      await systemctl('enable', '--quiet', `${PROXY}.socket`)
      await systemctl('stop', PROXY, `${PROXY}.socket`)
      await systemctl('start', `${PROXY}.socket`)
    },
  }] : []), {
    title: `GrowthBook and its MongoDB, as Docker containers on ${LOOPBACK.app} (app) and :3201 (API), the owner account claimed`,
    ok: async () => text(COMPOSE) === shipped() && current() && ours(env.LEARNER_GROWTHBOOK_READ_KEY),
    run: async () => {
      writeFileSync(COMPOSE, shipped(), { mode: 0o644 })
      await sh(compose('pull', '--quiet', '--policy', 'missing'))
      await withUndo(async (signal) => {
        await sh(alone(...compose('up', '-d', '--remove-orphans')))
        for (const deadline = Date.now() + 180_000; !(await answers()); await Bun.sleep(1000)) {
          signal.throwIfAborted()
          if (Date.now() > deadline) throw new Error(`GrowthBook does not answer after 180 s: sudo docker compose -p ${PROJECT} logs`)
        }
        await claim(`delete it (sudo docker compose -p ${PROJECT} down -v)`)
        await ours(env.LEARNER_GROWTHBOOK_READ_KEY)
      }, async () => {
        if (isOurs()) return 'It is claimed already, so its containers are left as they are; the Learner server runs without them.'
        await sh(alone(...compose('stop')))
        return 'GrowthBook is stopped, so nobody can claim it; the Learner server runs without it. Running this again goes on from there.'
      })
    },
  }, {
    title: 'the Speaking Coach experiment in GrowthBook, with its metrics and the `habits` data source',
    ok: () => seeded(release, env.LEARNER_GROWTHBOOK_READ_KEY),
    run: () => {
      const r = read(compose('exec', '-T', 'mongo', 'mongosh', '--quiet', '--file', '/dev/stdin'), { input: seedScript(release) })
      if (r.code !== 0) throw new Error(`its MongoDB did not take it: ${r.err || r.out}`)
    },
  }]
}

/** How a person reaches it. */
export function growthbookNotes(server: Env): string[] {
  const signIn = `Its owner's email and password are in ${OWNER_ENV} (sudo cat it).`
  if (server.LEARNER_GROWTHBOOK_URL && !isLoopback(server.LEARNER_GROWTHBOOK_URL)) return [`GrowthBook: ${server.LEARNER_GROWTHBOOK_URL}, through your own login gate to 127.0.0.1:3200 (app) and :3201 (API). ${signIn}`]
  const local = `GrowthBook: ${LOOPBACK.app} on this machine only. ${signIn}`
  if (isLoopback(server.LEARNER_PUBLIC_API_URL!)) return [local]
  return [`${local} From your own machine: ssh -L 3200:127.0.0.1:3200 -L 3201:127.0.0.1:3201 <this server>, then open the same address there. To publish it, give the app and the API an origin each behind your own login gate, set LEARNER_GROWTHBOOK_URL and LEARNER_GROWTHBOOK_API_URL in /etc/learner/learner.env, and run this again.`]
}

export const growthbook: Component = {
  name: 'GrowthBook', cost: '4.3 GB of disk, 2 GB of memory while it runs, and a download of 0.8 GB of Docker images', without: 'Experiments: A/B tests of habit nudges, and their results.', ships: ['deploy/growthbook'],
  needs: 'Docker (setup installs it on Debian 13 and on Ubuntu from 22.04 where it is missing)', trace: unitPath(GUARD),
  problems, settings: growthbookSettings, steps, after: growthbookNotes,
}
