/** A Python for a part of a server on a Mac: uv, fetched by its checksum, brings the interpreter; nothing of the Mac's own is used. */
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { sh } from '../steps.js'
import { fetchInto } from './launchd.js'

const VERSION = '3.11.16'
const UV = { url: 'https://github.com/astral-sh/uv/releases/download/0.13.13/uv-aarch64-apple-darwin.tar.gz', sha256: '9e859ab62a9ad9a37ad8f33bb6982fd1529f1d6cd166355b77eb30fec703a5e5' }
/** What names a build that has this Python in it. */
export const PYTHON_PIN = `${VERSION} ${UV.sha256}`
export const python = (dir: string) => join(dir, 'venv/bin/python')

/** `dir`/venv with what each of `installs` (the arguments of one `uv pip install`) names. */
export async function pythonEnv(dir: string, installs: string[][]) {
  await fetchInto(join(dir, 'uv'), UV)
  const env = { UV_PYTHON_INSTALL_DIR: join(dir, 'python'), UV_CACHE_DIR: join(dir, 'uv-cache'), UV_NO_CONFIG: '1' }
  const uv = (...args: string[]) => sh([join(dir, 'uv/uv'), ...args], { env })
  await uv('venv', '--quiet', '--managed-python', '--python', VERSION, join(dir, 'venv'))
  for (const args of installs) await uv('pip', 'install', '--quiet', '--python', python(dir), '--no-deps', ...args)
  for (const name of ['uv-cache', 'uv']) rmSync(join(dir, name), { recursive: true })
}
