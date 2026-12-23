import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DesktopClientId } from '@learner/contract'
import { serviceFile } from '../src/install.js'
import { defaultClientId } from '../src/pair.js'

test('a machine name becomes a client id the server takes', () => {
  expect(['Ada\'s MacBook-Pro.local', 'ci-runner', '---', 'box'].map((name) => defaultClientId(name))).toEqual(['ada-s-macbook-pro', 'my-ci-runner', 'my-computer', 'box'])
  for (const name of ['Ada\'s MacBook-Pro.local', 'ci-runner', '---', 'x'.repeat(80)]) expect(DesktopClientId.safeParse(defaultClientId(name)).success).toBe(true)
})

test('the shipped unit and agent get this machine\'s bun and checkout, and no placeholder is left', () => {
  for (const name of ['learner-uploader.service', 'app.learner.uploader.plist']) {
    const made = serviceFile(readFileSync(join(import.meta.dir, '../deploy', name), 'utf8'), '/opt/bun', '/src/learner')
    expect(made).toContain('/src/learner/clients/uploader/src/index.ts')
    expect(made).toContain('/opt/bun')
    expect(made).not.toMatch(/\b(BUN|REPO)\b/)
  }
})
