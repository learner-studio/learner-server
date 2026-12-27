import { afterAll, beforeAll, describe, expect, test } from 'bun:test'
import { Client } from 'pg'
import { randomUUID } from 'node:crypto'
import type { MetaPgQueryFn } from '../db-metadata/_shared.js'
import { collectTopicLabels, groupTopicLabels, listTopicCandidates, replaceTopicCandidates } from './learning-uncatalogued-topics.js'

const at = '2026-12-01T00:00:00.000Z'
const label = (text: string, mentions: number) => ({ text, label: text, mentions, lastSeenAt: at })

test('labels within the cosine threshold of a group\'s first label join it; the rest stay apart', () => {
  const grouped = groupTopicLabels([label('tide tables', 3), label('knot tying', 2), label('reading tide tables', 1)], [[1, 0], [0, 1], [0.95, 0.31]])
  expect(grouped).toEqual([
    { label: 'tide tables', labels: ['tide tables', 'reading tide tables'], mentions: 4, lastSeenAt: at },
    { label: 'knot tying', labels: ['knot tying'], mentions: 2, lastSeenAt: at },
  ])
})

// Real PostgreSQL semantics in connection-local TEMP tables that shadow the public ones; no shared row is touched.
describe.skipIf(!process.env.TEST_DATABASE_URL)('uncatalogued topics in the database', () => {
  const client = new Client({ connectionString: process.env.TEST_DATABASE_URL })
  const q: MetaPgQueryFn = async (text, params) => { const r = await client.query(text, params ? [...params] : []); return { rows: r.rows, rowCount: r.rowCount ?? 0 } }
  const user = `topics-${randomUUID()}`
  const now = new Date('2026-12-20T00:00:00Z')
  const turn = (submittedAt: string, feedback: object) => q(`INSERT INTO learning_live_feedback_turns(user_id,session_id,turn_id,message,foundation_first,catalog_version,feedback,submitted_at)
    VALUES($1,'s',$2,'m',true,'v',$3::text::jsonb,$4)`, [user, randomUUID(), JSON.stringify(feedback), submittedAt])
  beforeAll(async () => {
    await client.connect()
    await q('CREATE TEMP TABLE learning_live_feedback_turns (LIKE public.learning_live_feedback_turns INCLUDING ALL)')
    // The candidates table from its own migration, so the shared test database need not have it yet.
    await q('CREATE TEMP TABLE learning_user_data_purges(user_id text, status text, created_at timestamptz)')
    await q((await Bun.file(new URL('../../../../../db/postgres/0060_uncatalogued_topics.sql', import.meta.url)).text()).replace('create table', 'create temp table'))
  })
  afterAll(async () => { await client.end() })

  test('spellings of one label count together, old turns are outside the window, and a second write replaces the first', async () => {
    await turn('2026-12-01T00:00:00Z', { matches: [], taughtConceptIds: [], uncatalogued: [{ label: 'Tide tables', quote: 'q' }, { label: 'Knot tying', quote: 'q' }] })
    await turn('2026-12-02T00:00:00Z', { matches: [], taughtConceptIds: [], uncatalogued: [{ label: 'tide-tables', quote: 'q' }] })
    await turn('2026-12-03T00:00:00Z', { matches: [], taughtConceptIds: [], uncatalogued: [{ label: 'Tide tables', quote: 'q' }] })
    await turn('2026-12-04T00:00:00Z', { matches: [{ conceptId: 'c' }], taughtConceptIds: [] })
    await turn('2026-06-01T00:00:00Z', { matches: [], taughtConceptIds: [], uncatalogued: [{ label: 'Sail trim', quote: 'q' }] })
    const { owners, readAt } = await collectTopicLabels(q, user, now)
    expect(owners).toEqual([{ userId: user, labels: [
      { text: 'tide tables', label: 'Tide tables', mentions: 3, lastSeenAt: '2026-12-03T00:00:00.000Z' },
      { text: 'knot tying', label: 'Knot tying', mentions: 1, lastSeenAt: '2026-12-01T00:00:00.000Z' },
    ] }])
    const both = groupTopicLabels(owners[0]!.labels, [[1, 0], [0, 1]])
    await replaceTopicCandidates(q, user, both, readAt)
    await replaceTopicCandidates(q, user, both, readAt)
    expect(await listTopicCandidates(q, user, now)).toEqual({ candidates: both, submittedTurns: 4, zeroMatchTurns: 3 })
    await replaceTopicCandidates(q, user, both.slice(1), readAt)
    expect((await listTopicCandidates(q, user, now)).candidates).toEqual(both.slice(1))
    // No label left in the window: the learner is still listed, so the write clears the candidates.
    expect(await collectTopicLabels(q, null, new Date('2027-12-20T00:00:00Z'))).toMatchObject({ owners: [{ userId: user, labels: [] }] })
    // A purge requested after the labels were read has removed the candidates: a write from that read puts nothing back.
    await q(`INSERT INTO learning_user_data_purges VALUES($1,'completed',clock_timestamp())`, [user])
    await q('DELETE FROM learning_topic_candidates WHERE user_id=$1', [user])
    await replaceTopicCandidates(q, user, both, readAt)
    expect((await listTopicCandidates(q, user, now)).candidates).toEqual([])
  })
})
