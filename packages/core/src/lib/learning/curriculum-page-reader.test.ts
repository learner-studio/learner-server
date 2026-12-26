import { describe, expect, test } from 'bun:test'
import { createCurriculumJsonReader, createCurriculumPageReader } from './curriculum-page-reader.js'

describe('the curriculum page reader', () => {
  test('it returns the rendered page', async () => {
    const read = createCurriculumPageReader(async (url) => `body of ${url}`)
    expect(await read('https://x.test/')).toEqual({ ok: true, status: 200, body: 'body of https://x.test/' })
  })

  test('an empty body is not a success, so nothing can be grounded in a blank page', async () => {
    const read = createCurriculumPageReader(async () => '   \n  ')
    expect((await read('https://x.test/')).ok).toBe(false)
  })

  test('a renderer that throws becomes a failed read, not a thrown run', async () => {
    // One unreachable provider page must not fail the whole run: the sourcing
    // step walks candidates in order and moves to the next.
    const read = createCurriculumPageReader(async () => { throw new Error('render timeout') })
    const result = await read('https://x.test/')
    expect(result).toEqual({ ok: false, status: 0, body: '' })
  })
})

describe('the JSON reader talks to provider APIs directly', () => {
  test('it returns the body and status without a renderer', async () => {
    const read = createCurriculumJsonReader(async () => ({ ok: true, status: 200, text: async () => '{"results":[]}' }))
    expect(await read('https://api.learn.mit.edu/x')).toEqual({ ok: true, status: 200, body: '{"results":[]}' })
  })

  test('a non-200 is reported rather than thrown', async () => {
    const read = createCurriculumJsonReader(async () => ({ ok: false, status: 503, text: async () => 'nope' }))
    expect(await read('https://api.learn.mit.edu/x')).toMatchObject({ ok: false, status: 503 })
  })

  test('a network failure is a failed read', async () => {
    const read = createCurriculumJsonReader(async () => { throw new Error('ECONNREFUSED') })
    expect(await read('https://api.learn.mit.edu/x')).toEqual({ ok: false, status: 0, body: '' })
  })
})
