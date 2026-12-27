import { expect, test } from 'bun:test'
import { createDatabase } from './handle.js'

test.skipIf(!process.env.TEST_DATABASE_URL)('close() ends the connections the handle opened, so a script can exit', async () => {
  const url = process.env.TEST_DATABASE_URL!, applicationName = `close-test-${process.pid}`
  const watcher = createDatabase(url, { max: 1 }), handle = createDatabase(url, { max: 1, applicationName })
  const open = async () => (await watcher.query('SELECT 1 FROM pg_stat_activity WHERE application_name = $1', [applicationName])).rowCount
  try {
    await handle.query('SELECT 1')
    expect(await open()).toBe(1)
    await handle.close()
    for (let i = 0; i < 50 && await open(); i++) await Bun.sleep(20) // the server drops a closed session a moment later
    expect(await open()).toBe(0)
  } finally { await handle.close(); await watcher.close() }
})
