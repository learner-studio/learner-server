import { expect, test } from 'bun:test'
import { candidateUrl, nginxRoutes } from './rc-server.js'

test('only the database learner_rc on this machine is accepted: the real one, a look-alike and another host are refused', () => {
  const ours = `postgres://learner_rc:${'ab'.repeat(24)}@127.0.0.1:5432/learner_rc`
  expect(candidateUrl(ours)).toBe(ours)
  for (const other of ['postgres://learner:secret@127.0.0.1:5432/learner', 'postgres://learner_rc:ab@127.0.0.1:5432/learner', 'postgres://learner_rc:ab@127.0.0.1:5432/learner_rc_old',
    'postgres://learner_rc:ab@db.example.test:5432/learner_rc', 'postgres://learner:ab@127.0.0.1:5432/learner_rc', undefined]) expect(() => candidateUrl(other)).toThrow()
  // The refusal names the database, never the password.
  expect(() => candidateUrl('postgres://learner:secret@127.0.0.1:5432/learner')).toThrow(/refused: .* names the database `learner`/)
  expect(() => candidateUrl('postgres://learner:secret@127.0.0.1:5432/learner')).not.toThrow(/secret/)
})

test("nginx's routes for the candidate are the shipped machine routes under its own path and port, and never the real server's", () => {
  const routes = nginxRoutes('https://host.example.test/learner-rc-api', 3012)!
  expect(routes).toContain('location = /learner-rc-api/api/auth/device/code')
  expect(routes).toContain('proxy_pass http://127.0.0.1:3012/rpc/;')
  expect(routes).not.toMatch(/http:\/\/learner_api|\/learner-api\/|:3010/)
  expect(nginxRoutes('http://127.0.0.1:3012', 3012)).toBeUndefined()
  expect(() => nginxRoutes('https://host.example.test/learner-api', 3012)).toThrow()
  expect(() => nginxRoutes('https://host.example.test', 3012)).toThrow()
})
