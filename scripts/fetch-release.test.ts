import { afterEach, beforeEach, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fetchRelease, serverAsset } from './fetch-release.js'

const target = 'bun-linux-x64', file = `${serverAsset(target)}.tar.gz`
let root: string, cache: string, server: Server, requests: string[], archive: Buffer, sums: string, cut: boolean

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'fetch-release-'))
  cache = join(root, 'cache')
  const release = join(root, serverAsset(target))
  mkdirSync(join(release, 'web'), { recursive: true })
  writeFileSync(join(release, 'VERSION'), '1.2.3\n')
  writeFileSync(join(release, 'install'), '#!/bin/sh\n')
  chmodSync(join(release, 'install'), 0o755)
  writeFileSync(join(release, 'web/blob'), Buffer.from(crypto.getRandomValues(new Uint8Array(60_000))))
  expect(Bun.spawnSync(['tar', '-czf', join(root, file), '-C', root, serverAsset(target)]).exitCode).toBe(0)
  archive = readFileSync(join(root, file))
  sums = `${'0'.repeat(64)}  learner-setup-linux-x64\n${createHash('sha256').update(archive).digest('hex')}  ${file}\n`
  requests = []
  cut = false
  server = createServer((req, res) => {
    requests.push(req.url!)
    if (req.url === '/SHA256SUMS') return void res.end(sums)
    if (req.url !== `/${file}`) return void res.writeHead(404).end()
    res.writeHead(200, { 'content-length': archive.length })
    if (cut) res.write(archive.subarray(0, 30_000), () => setTimeout(() => res.destroy(), 50))
    else res.end(archive)
  })
  await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready))
  process.env.LEARNER_RELEASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`
})
afterEach(() => {
  delete process.env.LEARNER_RELEASE_URL
  server.closeAllConnections()
  server.close()
  rmSync(root, { recursive: true, force: true })
})

const nothingKept = () => expect(readdirSync(join(cache, '1.2.3'))).toEqual([])

test('downloads, verifies and unpacks a release once', async () => {
  const dir = await fetchRelease(target, '1.2.3', cache)
  expect(readdirSync(dir).sort()).toEqual(['VERSION', 'install', 'web'])
  expect(statSync(join(dir, 'install')).mode & 0o111).toBe(0o111)
  expect(await fetchRelease(target, '1.2.3', cache)).toBe(dir)
  expect(requests).toEqual(['/SHA256SUMS', `/${file}`])
  expect(readdirSync(join(cache, '1.2.3'))).toEqual([target])
})

test('refuses a file whose checksum is not the published one, and keeps nothing', async () => {
  archive = Buffer.concat([archive, Buffer.from('x')])
  await expect(fetchRelease(target, '1.2.3', cache)).rejects.toThrow('not the published file')
  nothingKept()
})

test('a download that is cut short is not used; the next run starts over', async () => {
  cut = true
  await expect(fetchRelease(target, '1.2.3', cache)).rejects.toThrow('cut short')
  nothingKept()
  cut = false
  expect(readFileSync(join(await fetchRelease(target, '1.2.3', cache), 'VERSION'), 'utf8')).toBe('1.2.3\n')
})

test('what a killed run left behind is not taken for a release', async () => {
  mkdirSync(join(cache, '1.2.3', `${target}.partial-abc`), { recursive: true })
  mkdirSync(join(cache, '1.2.3', target)) // no VERSION
  const dir = await fetchRelease(target, '1.2.3', cache)
  expect(readdirSync(dir)).toContain('install')
})

test('says which file is missing, and refuses a release that holds another version', async () => {
  await expect(fetchRelease('bun-linux-arm64', '1.2.3', cache)).rejects.toThrow('does not list learner-server-linux-arm64.tar.gz')
  await expect(fetchRelease(target, '9.9.9', cache)).rejects.toThrow('holds release 1.2.3, not 9.9.9')
})
