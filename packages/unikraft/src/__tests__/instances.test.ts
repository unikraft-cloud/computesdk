import { execFileSync } from 'node:child_process'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UnikraftCloudError } from '@unikraft/cloud'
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

describe('unikraft setup of a create', () => {
  it.each([
    ['an image', { image: 'img' }],
    ['a snapshot', { snapshotId: 'ck' }],
  ])('runs before the create of a sandbox from %s returns', async (_, source) => {
    const sandbox = fakeSandbox()
    await provider({ sandboxes: { create: async () => sandbox } }).instances.create({
      ...source,
      setup: 'mount -a',
      envs: { STAGE: 'test' },
    })

    expect(sandbox.exec.mock.calls).toEqual([
      ['mount -a', expect.objectContaining({ env: expect.objectContaining({ STAGE: 'test' }) })],
    ])
  })

  const failed = { uuid: 'cmd', stdout: '', stderr: 'mount: bad option\n', exitcode: 1 }
  const refused = new UnikraftCloudError('The plugin refused it.', { kind: 'http', status: 500 })

  it.each([
    ['the command fails', async () => failed, async () => {}, 'mount: bad option. The provider deleted the sandbox.'],
    [
      'the request fails',
      async () => Promise.reject(refused),
      async () => {},
      'The plugin refused it. The provider deleted the sandbox.',
    ],
    [
      'the provider cannot delete the sandbox',
      async () => failed,
      async () => Promise.reject(refused),
      'mount: bad option. The provider cannot delete the sandbox. Delete it by its UUID.',
    ],
  ])('rejects and deletes the sandbox when %s', async (_, exec, remove, message) => {
    const deleted = vi.fn(async (_ref: unknown) => remove())
    const created = provider({
      sandboxes: { create: async () => fakeSandbox({ exec }) },
      instances: { delete: deleted },
    }).instances.create({ setup: 'mount -a' })

    await expect(created).rejects.toThrow(`The \`setup\` command of sandbox sandbox-uuid failed: ${message}`)
    expect(deleted.mock.calls).toEqual([[{ uuid: 'sandbox-uuid' }]])
  })

  it('refuses a setup that is not a command, before it creates a sandbox', async () => {
    const create = vi.fn(async () => fakeSandbox())

    await expect(provider({ sandboxes: { create } }).instances.create({ setup: ['mount'] })).rejects.toThrow(
      'Got ["mount"].',
    )
    expect(create).not.toHaveBeenCalled()
  })
})

describe('unikraft timeout of a create', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  const deadline = [{ name: 'lifetime', when: '2026-01-01 00:01:31', action: 'delete' }]

  it.each([
    ['deletes a sandbox from an image at the deadline', { timeout: 90_500 }, deadline],
    ['deletes a sandbox from a snapshot at the deadline', { timeout: 90_500, snapshotId: 'ck' }, deadline],
    ['gives no deadline to a sandbox from an image', {}, undefined],
    ['drops the deadline that a snapshot has from its source', { snapshotId: 'ck' }, []],
  ])('%s', async (_, options, schedules) => {
    vi.useFakeTimers({ now: new Date('2026-01-01T00:00:00Z') })
    const create = vi.fn(async (_spec: { schedules?: unknown }) => fakeSandbox())
    await provider({ sandboxes: { create } }).instances.create(options)

    expect(create.mock.calls[0][0].schedules).toEqual(schedules)
  })
})

describe('unikraft pause and resume', () => {
  it('keeps a paused sandbox, and waits for the plugin after the resume', async () => {
    const update = vi.fn(async (_changes: unknown) => {})
    const ready = vi.fn(async () => {})
    const sandbox = fakeSandbox({
      ready,
      instance: { update, suspend: () => ({ wait: async () => {} }), start: async () => {} },
    })
    const instance = await createWith(sandbox)
    await instance.pause!()
    await instance.resume!()
    sandbox.exec.mockRejectedValueOnce(new UnikraftCloudError('No plugin', { kind: 'http', status: 502 }))

    await expect(instance.runCommand('true')).resolves.toMatchObject({ exitCode: 0 })
    expect(update).toHaveBeenCalledWith({ autokill: { time_ms: 0 } })
    expect(ready).toHaveBeenCalledTimes(1)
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

describe('unikraft snapshots', () => {
  const checkpoint = (uuid: string, source: string) => ({
    uuid,
    name: `name-${uuid}`,
    state: 'checkpoint',
    created_at: '2026-01-01T00:00:00Z',
    clone_source: { uuid: source },
  })

  it('makes a checkpoint that stays, and creates from it as a checkpoint', async () => {
    const createCheckpointInstances = vi.fn(async (_params: unknown) => ({
      data: { instances: [checkpoint('ck', 'source')] },
    }))
    const create = vi.fn(async (_spec: unknown) => fakeSandbox())
    const compute = provider({
      sandboxes: { create },
      api: { platform: { instances: { createCheckpointInstances } } },
    })
    const snapshot = await compute.snapshot!.create('source', { name: 'ready' })
    await compute.instances.create({ snapshotId: snapshot.id })

    expect(createCheckpointInstances.mock.calls[0][0]).toMatchObject({
      body: [{ from: { uuid: 'source' }, name: 'ready', autokill: { time_ms: 0 } }],
    })
    expect(create.mock.calls.map(([spec]) => spec)).toEqual([
      expect.objectContaining({ checkpoint: { name: 'ck' } }),
    ])
  })

  it('names the sandbox and the reason when the platform makes no checkpoint', async () => {
    const compute = provider({
      api: {
        platform: {
          instances: {
            createCheckpointInstances: async () => ({
              data: { instances: [{ status: 'error', message: 'Instance is not running' }] },
            }),
          },
        },
      },
    })

    await expect(compute.snapshot!.create('source')).rejects.toThrow(
      'Cannot create a snapshot of sandbox source: Instance is not running',
    )
  })

  it.each([
    ['every snapshot', undefined, ['a', 'b', 'c']],
    ['the snapshots of one sandbox', { instanceId: 'source-1' }, ['a', 'c']],
    ['a limited number of the snapshots of one sandbox', { instanceId: 'source-1', limit: 1 }, ['a']],
  ])('lists %s', async (_, options, ids) => {
    const instances = [checkpoint('a', 'source-1'), checkpoint('b', 'source-2'), checkpoint('c', 'source-1')]
    const compute = provider({
      api: { platform: { instances: { getCheckpointInstances: async () => ({ data: { instances } }) } } },
    })

    expect((await compute.snapshot!.list(options)).map((snapshot) => snapshot.id)).toEqual(ids)
  })
})

describe('unikraft volumes', () => {
  const mounts = { volumes: [{ volume: 'data', mountPath: '/data' }] }
  const attached = { name: 'data', state: 'mounted', attached_to: [{ uuid: 'other' }] }
  const free = { name: 'data', state: 'available' }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it.each([
    ['after the last sandbox releases the volume', [attached, attached, free]],
    ['with a volume that several sandboxes can mount', [{ ...attached, access_mode: 'rox' }]],
  ])('creates a sandbox %s', async (_, states) => {
    const left = [...states]
    const get = vi.fn(async () => (left.length > 1 ? left.shift() : left[0]))
    const create = vi.fn(async (_spec: unknown) => fakeSandbox())
    const created = provider({ sandboxes: { create }, volumes: { get } }).instances.create(mounts)
    await vi.advanceTimersByTimeAsync(1_000)
    await created

    expect(get).toHaveBeenCalledTimes(states.length)
    expect(create.mock.calls[0][0]).toMatchObject({ volumes: [{ name: 'data', at: '/data' }] })
  })

  it('stops after a few seconds when another sandbox keeps the volume', async () => {
    const create = vi.fn(async () => fakeSandbox())
    const created = provider({ sandboxes: { create }, volumes: { get: async () => attached } }).instances.create(mounts)
    const refused = expect(created).rejects.toThrow('Volume data is still attached to a sandbox')
    await vi.advanceTimersByTimeAsync(6_000)
    await refused

    expect(create).not.toHaveBeenCalled()
  })

  it.each([
    ['writes the volumes before it deletes a sandbox', mounts, async () => {}, ['sync', 'delete']],
    [
      'deletes a sandbox that cannot write its volumes',
      mounts,
      async () => Promise.reject(new Error('No plugin')),
      ['delete'],
    ],
    ['deletes a sandbox without volumes at once', {}, async () => {}, ['delete']],
  ])('%s', async (_, options, sync, expected) => {
    const calls: string[] = []
    const exec = async (command: string) => {
      await sync()
      calls.push(command)
    }
    const instance = await provider({
      sandboxes: { create: async () => fakeSandbox({ exec }) },
      volumes: { get: async () => free },
      instances: { delete: async () => void calls.push('delete') },
    }).instances.create(options)
    await instance.destroy()

    expect(calls).toEqual(expected)
  })

  it('refuses volumes for a sandbox from a snapshot', async () => {
    const create = vi.fn(async () => fakeSandbox())
    const created = provider({ sandboxes: { create } }).instances.create({ ...mounts, snapshotId: 'ck' })

    await expect(created).rejects.toThrow('Cannot mount volumes in a sandbox from the snapshot ck')
    expect(create).not.toHaveBeenCalled()
  })

  it.each([
    [undefined, 4096],
    [1024 ** 3 + 1, 1025],
  ])('makes a volume for a size of %s bytes with %s MiB', async (sizeBytes, size_mb) => {
    const create = vi.fn(async () => ({ uuid: 'volume-uuid', name: 'data' }))
    const volume = await provider({ volumes: { create } }).volume!.create({ name: 'data', sizeBytes })

    expect(volume).toMatchObject({ id: 'volume-uuid', name: 'data' })
    expect(create).toHaveBeenCalledWith({ name: 'data', size_mb })
  })
})
