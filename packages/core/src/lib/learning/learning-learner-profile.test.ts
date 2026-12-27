import { expect, test } from 'bun:test'
import { PROFILE_MAX_CHARS, citableIds, profileInputs, profileInputsHash, validateLearnerProfile } from './learning-learner-profile.js'

const cached = (conceptId: string, percent: number | null, assessedAt = 0, gaps: Array<{ kind: string; description: string; sourceId: string | null }> = []) =>
  ({ conceptId, assessedAt, assessment: { understandingPercent: percent, confidence: percent === null ? 'insufficient' : 'medium', gaps } })
const inputs = profileInputs([cached('c-loops', 80), cached('c-types', 20, 2, [{ kind: 'observed_difficulty', description: 'Mixes up unions.', sourceId: 'm-7' }, { kind: 'untested', description: 'Generics.', sourceId: null }]),
  cached('c-unread', null)], [{ conceptId: 'c-types', from: 5, to: 20 }], new Map([['c-loops', 'Loops']]))

test('the inputs name the strongest and weakest readings, observed difficulties with their source, and changes; row order does not move the hash', () => {
  expect(inputs).toEqual({
    strongest: [{ conceptId: 'c-loops', title: 'Loops', percent: 80, confidence: 'medium' }, { conceptId: 'c-types', title: 'c-types', percent: 20, confidence: 'medium' }], weakest: [],
    difficulties: [{ conceptId: 'c-types', title: 'c-types', description: 'Mixes up unions.', sourceId: 'm-7' }],
    changes: [{ conceptId: 'c-types', title: 'c-types', from: 5, to: 20 }],
  })
  const reordered = profileInputs([cached('c-types', 20, 2, [{ kind: 'observed_difficulty', description: 'Mixes up unions.', sourceId: 'm-7' }]), cached('c-loops', 80)], [{ conceptId: 'c-types', from: 5, to: 20 }], new Map([['c-loops', 'Loops']]))
  expect(profileInputsHash(reordered)).toBe(profileInputsHash(inputs))
})

test('the validator accepts only sentences that each cite an id of the inputs, under the length limit', () => {
  const ids = citableIds(inputs)
  const check = (sentences: unknown) => validateLearnerProfile({ sentences }, ids)
  expect(check([{ text: 'Strong on loops.', cites: ['c-loops'] }, { text: 'Mixes up union types.', cites: ['m-7', 'c-types'] }]))
    .toEqual({ status: 'accepted', profile: { sentences: [{ text: 'Strong on loops.', cites: ['c-loops'] }, { text: 'Mixes up union types.', cites: ['m-7', 'c-types'] }] }, evidenceIds: ['c-loops', 'c-types', 'm-7'] })
  expect(check([{ text: 'Strong on loops.', cites: [] }])).toMatchObject({ status: 'rejected', error: expect.stringContaining('sentences.0.cites') })
  expect(check([{ text: 'Strong on recursion.', cites: ['c-recursion'] }])).toMatchObject({ status: 'rejected', error: expect.stringContaining('c-recursion') })
  expect(check([{ text: 'x'.repeat(PROFILE_MAX_CHARS), cites: ['c-loops'] }])).toMatchObject({ status: 'rejected', error: `${PROFILE_MAX_CHARS} characters, not under ${PROFILE_MAX_CHARS}` })
  expect(check([{ text: 'x'.repeat(PROFILE_MAX_CHARS - 1), cites: ['c-loops'] }])).toMatchObject({ status: 'accepted' })
})
