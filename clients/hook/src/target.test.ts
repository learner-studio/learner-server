import { afterAll, expect, test } from 'bun:test'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'learner-hook-target-'))
afterAll(() => rmSync(dir, { recursive: true, force: true }))
process.env.LEARNER_HOOK_CONFIG = join(dir, 'hook.json')
for (const name of ['LEARNER_HOOK_TARGET', 'CLAUDE_CODE_SESSION_ID', 'LEARNER_HOOK_KEY_FILE']) delete process.env[name]
process.env.LEARNER_URL = 'http://dev.test'
process.env.LEARNER_API_KEY = 'dev-key'
const { chooseTarget, connection, inChat, paths, targetOf } = await import('./config.js')
const thread = '11111111-1111-4111-8111-111111111111', other = '22222222-2222-4222-8222-222222222222'
const cli = (...args: string[]) => {
  const { exitCode, stdout, stderr } = Bun.spawnSync(['bun', join(import.meta.dir, 'target.ts'), ...args], { env: { ...process.env, LEARNER_HOOK_TARGET: 'rc' } })
  return { exitCode, out: stdout.toString() + stderr.toString() }
}

test('a chat’s own choice comes before the one for every chat, and the environment before both', () => {
  expect(targetOf([thread])).toBe('dev')
  chooseTarget('rc', other)
  expect([targetOf([thread]), targetOf([other])]).toEqual(['dev', 'rc'])
  expect(targetOf([thread, other])).toBe('rc')
  chooseTarget('rc')
  chooseTarget('dev', other)
  expect([targetOf([thread]), targetOf([other])]).toEqual(['rc', 'dev'])
  expect(targetOf([thread], { LEARNER_HOOK_TARGET: 'dev' })).toBe('dev')
  expect(() => targetOf([thread], { LEARNER_HOOK_TARGET: 'real' })).toThrow(/neither dev nor rc/)
})

test('a choice that cannot be read never falls back to dev', () => {
  for (const damaged of ['', '{"target":"real"}']) {
    writeFileSync(join(paths.targets, thread + '.json'), damaged)
    expect(() => targetOf([thread])).toThrow(/does not name a Learner/)
  }
  rmSync(join(paths.targets, thread + '.json'))
  expect(() => chooseTarget('rc', '../escape')).toThrow(/not a chat ID/)
})

test('the release candidate has only its own configuration: without one the call stops, and dev’s environment never applies', async () => {
  inChat(thread)
  await expect(connection()).rejects.toThrow(/does not say where it is/)
  writeFileSync(paths.rcConfig, JSON.stringify({ serverUrl: 'http://rc.test' }))
  await expect(connection()).rejects.toThrow(/does not say where it is/)
  writeFileSync(paths.rcConfig, JSON.stringify({ serverUrl: 'http://rc.test', keyFile: join(dir, 'rc-key.env') }))
  expect(await connection()).toEqual({ serverUrl: 'http://rc.test', keyFile: join(dir, 'rc-key.env') })
  inChat(other)
  expect(await connection()).toMatchObject({ serverUrl: 'http://dev.test', key: 'dev-key' })
})

test('the newest 200 chats keep their choice', () => {
  for (let i = 0; i < 205; i++) chooseTarget('rc', `chat-${i}`)
  expect(readdirSync(paths.targets).length).toBe(200)
})

test('the command chooses for one chat or for every chat, and lists what is written', () => {
  expect(cli('dev').out).toStartWith('Every other chat: dev (http://dev.test)\n')
  expect(cli('rc', '--session', thread).out).toBe(`Chat ${thread}: rc (http://rc.test)\n`)
  expect(cli('status').out).toContain(`Chat ${thread}: rc\n`)
  expect(cli('rc', '--session').exitCode).toBe(1)
  expect(cli('real').out).toContain('Use: bun run hook:target')
})
