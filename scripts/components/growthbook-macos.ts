/**
 * GrowthBook on a Mac, without Docker: what growthbook.ts runs as containers on Linux, as three launchd agents of the
 * user who installs it (its MongoDB, its API, its app), on loopback only. GrowthBook is JavaScript, so its own image
 * brings it: the image's layers are fetched from Docker's registry by their checksums, with the Mac builds of Node,
 * MongoDB and the two native modules that matter. The owner's account and the read key are as in growthbook.ts.
 *
 * What it owns: Application Support/Learner/growthbook (settings, database, uploads, one build) and the three agents.
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, rmSync, statfsSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { read, sh, type Step, withUndo } from '../steps.js'
import { answers, claim, growthbook, growthbookFiles, growthbookSettings, isOurs, LOOPBACK, makeReader, ours, READER, seedDocs, seeded } from './growthbook.js'
import { ETC, envFile, ownHabits, portFree, text, writeSecret } from './host.js'
import type { Component } from './index.js'
import { type Agent, agentFile, agentPath, buildOnce, built, fetchInto, job, load, MARK, put, startedAt, unload, until } from './launchd.js'
import { psql, sqlOk } from './postgres-macos.js'
import { PYTHON_PIN, pythonEnv } from './python-macos.js'

const HOME = join(ETC, 'growthbook'), GB_ENV = join(HOME, 'growthbook.env'), OWNER_ENV = join(HOME, 'owner.env')
const DB = join(HOME, 'db'), UPLOADS = join(HOME, 'uploads')
/** Not MongoDB's own port: a developer's Mac may have one there. */
const MONGO = '127.0.0.1:27117'
const VERSION = '5.0.1', DISK = 4

/** The layers of growthbook/growthbook@sha256:886760376c… (deploy/growthbook/docker-compose.yml) for arm64 that hold the program; the others are its Linux. */
const LAYERS = ['015381a85f3c0193b1290ba104a0f865a9ade46cb69bb171921eb927507477a5', 'ddcb7ec2fedb61330b1c5fd75d6925e3b9ba3264ed3599fe5529fb09bbf8970c', '4e093b84071217eef8d13b21aad32a15dc5b73d80502742bd9c98107e5757f13']
const IMAGE = 'growthbook/growthbook'
const NATIVE = 'app/node_modules/.pnpm'
const FETCHED = [
  { to: 'node', url: 'https://nodejs.org/dist/v24.24.0/node-v24.24.0-darwin-arm64.tar.gz', sha256: 'a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14' },
  { to: 'mongo', url: 'https://fastdl.mongodb.org/osx/mongodb-macos-arm64-8.0.40.tgz', sha256: 'fce61aed3543cbd0cf1578130742b2df21d384bc7ceae3a310f2109c716bf015' },
  { to: `${NATIVE}/isolated-vm@6.0.2/node_modules/isolated-vm`, strip: 0, url: 'https://github.com/laverdet/isolated-vm/releases/download/v6.0.2/isolated-vm-v6.0.2-node-v137-darwin-arm64.tar.gz', sha256: 'c5d75b42098ba1217a7d5ed921fd8e3fddc381b366ac653ed1c1b6f3e1787a44' },
  { to: `${NATIVE}/kerberos@2.2.2/node_modules/kerberos`, strip: 0, url: 'https://github.com/mongodb-js/kerberos/releases/download/v2.2.2/kerberos-v2.2.2-napi-v4-darwin-arm64.tar.gz', sha256: '3e3371ec0ac72334a8a1fb4e0778cb218eef561645450d023e93bd41334e2d8b' },
]
/** Loaded before the API, which has no setting for its address and would listen on every one the Mac has. */
const GUARD = `// ${MARK}
const { Server } = require('node:net'), listen = Server.prototype.listen
Server.prototype.listen = function (first, ...rest) {
  if (typeof first === 'number') return listen.call(this, { port: first, host: '127.0.0.1' }, ...rest.filter((arg) => typeof arg === 'function'))
  return listen.call(this, first && typeof first === 'object' && 'port' in first ? { ...first, host: '127.0.0.1' } : first, ...rest)
}
`
/** MongoDB lets a program on its own machine make the first user, and nobody anything else: this is that program. */
const FIRST_USER = `const { MongoClient } = require('mongodb'), url = new URL(process.env.MONGODB_URI)
const ask = async (to, command) => { const client = new MongoClient(to, { serverSelectionTimeoutMS: 10000 }); try { await client.db('admin').command(command) } finally { await client.close() } }
ask(url.href, { ping: 1 }).catch((error) => { if (error.code !== 18) throw error; return ask('mongodb://' + url.host, { createUser: url.username, pwd: url.password, roles: ['root'] }) })
  .catch((error) => { console.error(error.message); process.exit(1) })`

/** The same driver writes the seed: the MongoDB download has no shell. A document that is there stays as it is. */
const seedScript = (release: string) => `const { MongoClient } = require('mongodb'), client = new MongoClient(process.env.MONGODB_URI)
;(async () => {
  const gb = client.db('growthbook'), organization = (await gb.collection('organizations').findOne()).id
  ${seedDocs(release, '127.0.0.1')}
  for (const [name, doc] of docs) await gb.collection(name).updateOne({ organization, id: doc.id }, { $setOnInsert: doc }, { upsert: true })
})().catch((error) => { console.error(error.message); process.exitCode = 1 }).finally(() => client.close())`

const BUILD = join(HOME, `build-${createHash('sha256').update([PYTHON_PIN, ...LAYERS, ...FETCHED.map((f) => f.sha256), GUARD].join()).digest('hex').slice(0, 12)}`)
const node = join(BUILD, 'node/bin/node'), pkg = (name: string) => join(BUILD, 'app/packages', name)

const build = () => buildOnce(BUILD, async () => {
  const auth = await fetch(`https://auth.docker.io/token?service=registry.docker.io&scope=repository:${IMAGE}:pull`)
  if (!auth.ok) throw new Error(`Docker's registry gives no access to ${IMAGE}: HTTP ${auth.status}`)
  const headers = { authorization: `Bearer ${((await auth.json()) as { token: string }).token}` }
  for (const sha256 of LAYERS) await fetchInto(join(BUILD, 'app'), { url: `https://registry-1.docker.io/v2/${IMAGE}/blobs/sha256:${sha256}`, sha256, strip: 4, headers })
  for (const { to, ...file } of FETCHED) await fetchInto(join(BUILD, to), file)
  await pythonEnv(BUILD, [['-r', join(pkg('stats'), 'requirements.txt')], [pkg('stats')]])
  writeFileSync(join(BUILD, 'loopback.cjs'), GUARD)
  rmSync(join(pkg('back-end'), 'uploads'), { recursive: true, force: true })
  symlinkSync(UPLOADS, join(pkg('back-end'), 'uploads')) // they outlive the build
})

const PATH = [join(BUILD, 'venv/bin'), join(BUILD, 'node/bin'), '/usr/bin', '/bin'].join(':'), files = ['growthbook/growthbook.env']
/** In the order they start. */
const AGENTS: Record<'growthbook-mongo' | 'growthbook-api' | 'growthbook-app', Agent & { port: number }> = {
  // Its cache is half of the Mac's memory unless told; and it keeps a file open for each collection and index, where launchd allows 256.
  'growthbook-mongo': { port: 27117, command: [join(BUILD, 'mongo/bin/mongod'), '--dbpath', DB, '--bind_ip', '127.0.0.1', '--port', '27117', '--nounixsocket', '--auth', '--quiet', '--wiredTigerCacheSizeGB', '0.25'], files: [], env: {}, openFiles: 64000 },
  'growthbook-api': { port: 3201, command: [node, '--require', join(BUILD, 'loopback.cjs'), 'dist/server.js'], files, env: { PATH, PORT: '3201', BACKEND_PORT: '3201' }, cwd: pkg('back-end') },
  'growthbook-app': { port: 3200, command: [node, 'node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', '3200'], files, env: { PATH, NEXT_TELEMETRY_DISABLED: '1' }, cwd: pkg('front-end') },
}
const NAMES = Object.keys(AGENTS) as (keyof typeof AGENTS)[]
const plist = (name: keyof typeof AGENTS) => agentFile(name, { nice: 5, ...AGENTS[name] })
const app = () => fetch(LOOPBACK.app, { signal: AbortSignal.timeout(5000) }).then((r) => r.ok, () => false)

export const growthbookMac: Component = {
  name: growthbook.name,
  cost: '2.5 GB of disk, 1 to 2 GB of memory while it runs, and a download of 0.6 GB (GrowthBook, Node, MongoDB, Python)',
  without: growthbook.without,
  needs: `macOS 14, and ${DISK} GB of free disk while it is installed`, trace: agentPath('growthbook-api'),
  ships: growthbook.ships!, settings: growthbookSettings,

  async problems() {
    const skip = 'or pass --without-growthbook', found: string[] = []
    for (const name of NAMES) {
      const file = text(agentPath(name)), { port } = AGENTS[name]
      if (file && !file.includes(MARK)) found.push(`${agentPath(name)} was not written by this installer`)
      if (!job(name)?.pid && !(await portFree(port))) found.push(`port ${port} is taken (lsof -nP -iTCP:${port} -sTCP:LISTEN names the program; another GrowthBook, perhaps), and GrowthBook needs it: stop that, ${skip}`)
    }
    if (Number(read(['sw_vers', '-productVersion']).out.split('.')[0]) < 14) found.push(`GrowthBook's MongoDB needs macOS 14 or newer: ${skip.slice(3)}`)
    if (!existsSync(GB_ENV) && existsSync(DB)) found.push(`${DB} holds an earlier GrowthBook, but ${GB_ENV} with its keys is gone: restore that file, or delete the directory if its data can go, ${skip}`)
    const { bavail, bsize } = statfsSync(homedir())
    if (!built(BUILD) && bavail * bsize < DISK * 1e9) found.push(`GrowthBook needs ${DISK} GB free, and there are ${(bavail * bsize / 1e9).toFixed(1)}: make room, ${skip}`)
    return found
  },

  steps({ release, env }): Step[] {
    const wanted = () => growthbookFiles(env, { gb: text(GB_ENV), owner: text(OWNER_ENV) }, MONGO)
    const readKey = env.LEARNER_GROWTHBOOK_READ_KEY
    return [{
      title: `GrowthBook's keys and its owner's sign-in, generated, in ${HOME} (only you can read them)`,
      ok: () => { const { gb, owner } = wanted(); return gb === text(GB_ENV) && owner === text(OWNER_ENV) },
      run: () => {
        const { gb, owner } = wanted()
        mkdirSync(HOME, { recursive: true, mode: 0o700 })
        writeSecret(OWNER_ENV, owner)
        writeSecret(GB_ENV, gb)
      },
    }, {
      title: `GrowthBook ${VERSION} with its own Node, MongoDB and Python, in ${HOME}`,
      ok: () => built(BUILD),
      run: build,
    }, ...(ownHabits(env.LEARNER_HABITS_DATABASE_URL) ? [{
      title: `the role ${READER}, which GrowthBook reads the habit events with`,
      ok: () => psql('SELECT 1 FROM habit_events LIMIT 0', { url: `postgres://${READER}:${envFile(GB_ENV).HABITS_READER_PASSWORD}@127.0.0.1:5432/habits` }).code === 0,
      run: () => makeReader(sqlOk),
    }] : []), {
      title: `GrowthBook on ${LOOPBACK.app} (app) and :3201 (API), now and at each login, the owner account claimed`,
      ok: async () => NAMES.every((name) => text(agentPath(name)) === plist(name) && startedAt(name) >= Math.floor(Math.max(...[agentPath(name), ...(AGENTS[name].files.length ? [GB_ENV] : [])].map((path) => statSync(path).mtimeMs)) / 1000))
        && await ours(readKey) && app(),
      run: () => withUndo(async (signal) => {
        for (const dir of [DB, UPLOADS]) mkdirSync(dir, { recursive: true, mode: 0o700 })
        for (const name of [...NAMES].reverse()) await unload(name)
        for (const name of NAMES) put(agentPath(name), plist(name))
        await load('growthbook-mongo')
        await until('growthbook-mongo', async () => !(await portFree(27117)), signal)
        await sh([node, '-e', FIRST_USER], { cwd: pkg('back-end'), env: { MONGODB_URI: envFile(GB_ENV).MONGODB_URI! } })
        await load('growthbook-api')
        await until('growthbook-api', answers, signal)
        await claim(`delete ${DB}`)
        await ours(readKey)
        await load('growthbook-app')
        await until('growthbook-app', app, signal)
        for (const name of readdirSync(HOME)) if (name.startsWith('build-') && join(HOME, name) !== BUILD) rmSync(join(HOME, name), { recursive: true })
      }, async () => {
        if (isOurs()) return 'Its owner account is claimed already, so its agents are left as they are; the Learner server runs without them.'
        for (const name of [...NAMES].reverse()) { await unload(name); rmSync(agentPath(name), { force: true }) } // or launchd starts them at the next login
        return 'GrowthBook is stopped, so nobody can claim it; the Learner server runs without it. Running this again goes on from there.'
      }),
    }, {
      title: 'the Speaking Coach experiment in GrowthBook, with its metrics and the `habits` data source',
      ok: () => seeded(release, readKey),
      run: () => {
        const r = read([node, '-'], { cwd: pkg('back-end'), env: { MONGODB_URI: envFile(GB_ENV).MONGODB_URI! }, input: seedScript(release) })
        if (r.code !== 0) throw new Error(`its MongoDB did not take it: ${r.err || r.out}`)
      },
    }]
  },

  after: () => [`GrowthBook: ${LOOPBACK.app} on this Mac only. Its owner's email and password are in ${OWNER_ENV}.`],
}
