import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { UnikraftCloudError } from '@unikraft/cloud'
import { unikraft } from '../index'

const platform = vi.hoisted(() => ({
  create: undefined as unknown as (spec: Record<string, unknown>, opts: Record<string, unknown>) => Promise<unknown>,
  checkpoints: undefined as unknown as (query: unknown) => Promise<unknown>,
  existing: undefined as unknown,
}))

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
      return {
        sandboxes: {
          create: (spec: Record<string, unknown>, opts: Record<string, unknown>) => platform.create(spec, opts),
          get: async () => platform.existing,
          list: async function* () {
            yield platform.existing
          },
        },
        api: { platform: { instances: { getCheckpointInstances: (query: unknown) => platform.checkpoints(query) } } },
      }
    }
  }
  return { DEFAULT_BOOT_TIMEOUT_S: 30, DEFAULT_METRO: 'fra', UnikraftCloud, UnikraftCloudError }
})

function fakeSandbox(exec = vi.fn(async () => ({ uuid: 'cmd', stdout: 'v24\n', stderr: '', exitcode: 0 }))) {
  return {
    uuid: 'sandbox-uuid',
    exec,
    ready: vi.fn(async () => {}),
    command: () => ({ delete: async () => {} }),
  }
}

let token = 0
const config = (extra: Record<string, unknown> = {}) => ({ token: `t${++token}`, ...extra })

beforeEach(() => {
  vi.stubEnv('UKC_SANDBOX_SNAPSHOT', '')
  vi.stubEnv('UKC_SANDBOX_IMAGE', '')
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('unikraft sandbox.create source', () => {
  it.each([
    ['a snapshotId as a template', {}, {}, { snapshotId: 'tpl' }, { template: { name: 'tpl' } }],
    ['a templateId as a template', {}, {}, { templateId: 'tpl' }, { template: { name: 'tpl' } }],
    [
      'a snapshot, with the service group of the call',
      {},
      {},
      { snapshotId: 'tpl', service_group: { name: 'web' } },
      { template: { name: 'tpl' }, service_group: { name: 'web' } },
    ],
    [
      'a snapshot UUID by UUID',
      {},
      {},
      { snapshotId: '8d5da69a-4393-40ab-afef-789af091eb6c' },
      { template: { uuid: '8d5da69a-4393-40ab-afef-789af091eb6c' } },
    ],
    ['the config snapshot when the call names none', { snapshot: 'cfg' }, {}, {}, { template: { name: 'cfg' } }],
    ['UKC_SANDBOX_SNAPSHOT when the call names none', {}, { UKC_SANDBOX_SNAPSHOT: 'envsnap' }, {}, { template: { name: 'envsnap' } }],
    [
      'an image of the call over the default snapshot, with 4 vCPUs',
      { snapshot: 'cfg' },
      {},
      { image: 'img' },
      { image: 'img', vcpus: 4 },
    ],
    [
      'the config image over UKC_SANDBOX_SNAPSHOT, with the vCPUs of the config',
      { image: 'img', vcpus: 2 },
      { UKC_SANDBOX_SNAPSHOT: 'envsnap' },
      {},
      { image: 'img', vcpus: 2 },
    ],
    ['an image with the vCPUs of the call', { vcpus: 2 }, {}, { image: 'img', vcpus: 1 }, { image: 'img', vcpus: 1 }],
  ])('creates from %s', async (_, extra, envs, options, expected) => {
    for (const [name, value] of Object.entries(envs)) vi.stubEnv(name, value)
    const create = vi.fn(async () => fakeSandbox())
    platform.create = create
    await unikraft(config(extra)).sandbox.create(options)

    expect(create).toHaveBeenCalledTimes(1)
    const [spec, opts] = create.mock.calls[0] as unknown as [Record<string, unknown>, Record<string, unknown>]
    expect(spec).toMatchObject(expected)
    const fromSnapshot = !('image' in expected)
    expect(spec).not.toHaveProperty(fromSnapshot ? 'image' : 'template')
    expect('vcpus' in spec).toBe(!fromSnapshot)
    expect(opts.ready).toBe(fromSnapshot ? false : undefined)
  })

  it('names each sandbox that the call does not name', async () => {
    const create = vi.fn(async (_spec: Record<string, unknown>) => fakeSandbox())
    platform.create = create
    const provider = unikraft(config({ snapshot: 'tpl' }))
    await provider.sandbox.create()
    await provider.sandbox.create()
    await provider.sandbox.create({ name: 'build-42' })

    const names = create.mock.calls.map(([spec]) => spec.name)
    expect(names[0]).toMatch(/^sandbox-[0-9a-f]{8}-/)
    expect(names[1]).not.toBe(names[0])
    expect(names[2]).toBe('build-42')
  })

  it('creates from a checkpoint after the platform refuses it as a template, and remembers the kind', async () => {
    const create = vi.fn(async (spec: Record<string, unknown>) => {
      if ('template' in spec) throw new UnikraftCloudError('No instance template', { kind: 'http', status: 400 })
      return fakeSandbox()
    })
    const checkpoints = vi.fn(async () => ({ data: { instances: [{ state: 'checkpoint' }] } }))

    Object.assign(platform, { create, checkpoints })
    const provider = unikraft(config())
    await provider.sandbox.create({ snapshotId: 'ck' })
    await provider.sandbox.create({ snapshotId: 'ck' })

    expect(create.mock.calls.map(([spec]) => Object.keys(spec).find((k) => k === 'template' || k === 'checkpoint')))
      .toEqual(['template', 'checkpoint', 'checkpoint'])
    expect(checkpoints).toHaveBeenCalledWith({ name: ['ck'] })
    expect(checkpoints).toHaveBeenCalledTimes(1)
  })

  it('keeps the error of the platform when the snapshot ID is neither a template nor a checkpoint', async () => {
    const refused = new UnikraftCloudError('No instance template', { kind: 'http', status: 400 })
    platform.create = async () => {
      throw refused
    }
    platform.checkpoints = async () => ({ data: { instances: [{ status: 'error' }] } })

    await expect(unikraft(config()).sandbox.create({ snapshotId: 'nothing' })).rejects.toBe(refused)
  })
})

describe('unikraft runCommand on a sandbox from a snapshot', () => {
  it.each([
    ['waits for the plugin and runs again after a 502', { kind: 'http', status: 502 }, 2, 1],
    ['does not run again after a 500', { kind: 'http', status: 500 }, 1, 0],
    ['does not run again after a 504', { kind: 'http', status: 504 }, 1, 0],
    ['does not run again after the connection drops', { kind: 'network' }, 1, 0],
  ] as const)('%s', async (_, failure, execs, readies) => {
    const exec = vi.fn(async () => ({ uuid: 'cmd', stdout: 'v24\n', stderr: '', exitcode: 0 }))
    exec.mockRejectedValueOnce(new UnikraftCloudError('The request failed', failure))
    const sandbox = fakeSandbox(exec)
    platform.create = async () => sandbox
    const instance = await unikraft(config({ snapshot: 'tpl' })).sandbox.create()

    const run = instance.runCommand('node -v')
    if (execs === 2) await expect(run).resolves.toMatchObject({ exitCode: 0, stdout: 'v24\n' })
    else await expect(run).rejects.toThrow(UnikraftCloudError)
    expect(exec).toHaveBeenCalledTimes(execs)
    expect(sandbox.ready).toHaveBeenCalledTimes(readies)
  })
})

describe('unikraft envs of a create', () => {
  type Provider = ReturnType<typeof unikraft>

  it.each([
    [
      'a snapshot',
      'clone',
      (provider: Provider) => provider.sandbox.create({ snapshotId: 'tpl', envs: { STAGE: 'clone' } }),
    ],
    ['getById', 'stored', (provider: Provider) => provider.sandbox.getById('sandbox-uuid')],
    ['list', 'stored', async (provider: Provider) => (await provider.sandbox.list())[0]],
  ])('go with each command of a sandbox from %s', async (_, stage, find) => {
    const exec = vi.fn(async () => ({ uuid: 'cmd', stdout: '', stderr: '', exitcode: 0 }))
    platform.existing = { ...fakeSandbox(exec), instance: Promise.resolve({ env: { STAGE: 'stored' } }) }
    platform.create = async (spec) => {
      if (spec.env) throw new UnikraftCloudError("Cannot specify 'env'", { kind: 'http', status: 400 })
      return platform.existing
    }
    platform.checkpoints = async () => ({ data: { instances: [{ status: 'error' }] } })

    const sandbox = await find(unikraft(config()))
    await sandbox?.runCommand('env')

    expect(exec).toHaveBeenCalledWith('env', expect.objectContaining({ env: expect.objectContaining({ STAGE: stage }) }))
  })
})
