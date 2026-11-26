import { afterEach, describe, expect, it, vi } from 'vitest'
import { unikraft } from '../index'

const constructed = vi.hoisted(() => [] as Record<string, unknown>[])

vi.mock('@unikraft/cloud', () => {
  class UnikraftCloudError extends Error {}
  class UnikraftCloud {
    constructor(options: Record<string, unknown>) {
      constructed.push(options)
    }
    metro() {
      return { instances: { delete: async () => {} } }
    }
  }
  return { DEFAULT_BOOT_TIMEOUT_S: 30, DEFAULT_METRO: 'fra', UnikraftCloud, UnikraftCloudError }
})

// Each test names its own token, so it builds its own client.
let token = 0

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('unikraft client options', () => {
  it.each([
    ['no HTTP/2 session and no worker by default', {}, {}, { http2Direct: false, http2Worker: false }],
    ['the config over the defaults', { http2Direct: true }, {}, { http2Direct: true, http2Worker: false }],
    [
      'the environment over the defaults',
      {},
      { UKC_HTTP2_DIRECT: '1', UKC_HTTP2_WORKER: '1' },
      { http2Direct: true, http2Worker: true },
    ],
    ['the config over the environment', { http2Worker: false }, { UKC_HTTP2_WORKER: '1' }, { http2Worker: false }],
  ])('builds the SDK client with %s', async (_, config, envs, expected) => {
    for (const [name, value] of Object.entries(envs)) vi.stubEnv(name, value)
    await unikraft({ token: `t${++token}`, ...config }).sandbox.destroy('sandbox-uuid')

    expect(constructed.at(-1)).toMatchObject(expected)
  })
})

describe('unikraft client at import', () => {
  it.each([
    [
      'makes the client, and the first call gets it, with UKC_HTTP2_DIRECT and UKC_TOKEN',
      { UKC_HTTP2_DIRECT: '1', UKC_TOKEN: 'env-token' },
      { http2Direct: true },
    ],
    [
      'makes the client, and the first call gets it, with UKC_HTTP2_WORKER and UKC_TOKEN',
      { UKC_HTTP2_WORKER: '1', UKC_TOKEN: 'env-token' },
      { http2Worker: true },
    ],
    ['makes no client without an HTTP/2 variable', { UKC_TOKEN: 'env-token' }, undefined],
    ['makes no client without UKC_TOKEN', { UKC_HTTP2_DIRECT: '1', UKC_TOKEN: '' }, undefined],
  ])('%s', async (_, envs, atImport) => {
    for (const [name, value] of Object.entries(envs)) vi.stubEnv(name, value)
    vi.resetModules()
    const before = constructed.length
    const fresh = await import('../index')

    expect(constructed.length - before).toBe(atImport ? 1 : 0)
    if (atImport) {
      expect(constructed.at(-1)).toMatchObject({ token: 'env-token', ...atImport })
      await fresh.unikraft({}).sandbox.destroy('sandbox-uuid')
      expect(constructed.length - before).toBe(1)
    }
  })
})
