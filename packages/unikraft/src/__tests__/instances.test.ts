import { execFileSync } from 'node:child_process'
import { describe, expect, it, vi } from 'vitest'
import { unikraft } from '../index'

const platform = vi.hoisted(() => ({ client: {} as Record<string, unknown> }))

vi.mock('@unikraft/cloud', () => {
  class UnikraftCloudError extends Error {
    kind: string
    status?: number
    constructor(message: string, opts: { kind: string; status?: number }) {
      super(message)
      this.kind = opts.kind
      this.status = opts.status
    }
  }
  class UnikraftCloud {
    metro() {
      return platform.client
    }
  }
  return { DEFAULT_BOOT_TIMEOUT_S: 30, DEFAULT_METRO: 'fra', UnikraftCloud, UnikraftCloudError }
})

function fakeSandbox(overrides: Record<string, unknown> = {}) {
  return {
    uuid: 'sandbox-uuid',
    exec: vi.fn(async (_command: string) => ({ uuid: 'cmd', stdout: '', stderr: '', exitcode: 0 as number | null })),
    writeFile: vi.fn(async (_path: string, _content: string, _opts: { append: boolean }) => {}),
    command: () => ({ signal: async () => {}, delete: async () => {} }),
    ...overrides,
  }
}

let token = 0
const provider = (client: Record<string, unknown>) => {
  platform.client = client
  return unikraft({ token: `t${++token}`, image: 'img' })
}

const createWith = (sandbox: ReturnType<typeof fakeSandbox>) =>
  provider({ sandboxes: { create: async () => sandbox } }).instances.create()

describe('unikraft runCommand', () => {
  it.each([
    ['a background job', `echo "it's" & wait`, `it's\n`, true],
    ['a list of commands', 'true && echo done 2>&1', 'done\n', false],
  ])('sends %s in a form that the shell runs with the same result', async (_, command, stdout, ownSession) => {
    const sandbox = fakeSandbox()
    await (await createWith(sandbox)).runCommand(command)

    const sent = sandbox.exec.mock.calls[0][0]
    expect(sent.includes('setsid -w')).toBe(ownSession)
    expect(execFileSync('sh', ['-c', sent], { encoding: 'utf8' })).toBe(stdout)
  })

  it('reports a command that runs past its timeout', async () => {
    const sandbox = fakeSandbox({
      exec: async () => ({ uuid: 'cmd', stdout: 'part', stderr: '', exitcode: null }),
    })
    const result = await (await createWith(sandbox)).runCommand('sleep 9', { timeout: 1000 })

    expect(result).toMatchObject({ stdout: 'part', exitCode: 124, timedOut: true })
  })
})

describe('unikraft filesystem.writeFile', () => {
  const pairsAtOddIndexes = `a${'😀'.repeat(600_000)}`

  it.each([
    ['an empty file', '', 1],
    ['a small file', 'hello', 1],
    ['a file larger than one request, with characters of two code units', pairsAtOddIndexes, 2],
  ])('writes %s', async (_, content, requests) => {
    const sandbox = fakeSandbox()
    await (await createWith(sandbox)).filesystem.writeFile('/tmp/f', content)

    const calls = sandbox.writeFile.mock.calls
    expect(calls).toHaveLength(requests)
    expect(calls.map(([, , opts]) => opts.append)).toEqual(calls.map((_call, i) => i > 0))
    expect(Buffer.concat(calls.map(([, part]) => Buffer.from(part))).equals(Buffer.from(content))).toBe(true)
    for (const [, part] of calls) expect(Buffer.byteLength(JSON.stringify(part))).toBeLessThan(2 * 1024 * 1024)
  })
})
