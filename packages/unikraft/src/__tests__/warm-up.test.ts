import { afterEach, expect, it, vi } from 'vitest'

const sent = vi.hoisted(() => ({}) as Record<string, string[]>)

vi.mock('@unikraft/cloud', async (importActual) => {
  const actual = await importActual<typeof import('@unikraft/cloud')>()
  type Options = NonNullable<ConstructorParameters<typeof actual.UnikraftCloud>[0]>
  class UnikraftCloud extends actual.UnikraftCloud {
    constructor(options: Options) {
      const answer = options.fetch ?? (async () => new Response('{"status":"success","data":{}}'))
      const requests = (sent[String(options.token)] = [] as string[])
      super({
        ...options,
        fetch: (url, init) => {
          requests.push(`${init?.method ?? 'GET'} ${new URL(String(url)).pathname}`)
          return answer(url, init)
        },
      })
    }
  }
  return { ...actual, UnikraftCloud }
})

afterEach(() => {
  vi.unstubAllEnvs()
})

it('completes the dry run, and sends only health checks to the API host', async () => {
  vi.stubEnv('UKC_TOKEN', 'env-token')
  vi.stubEnv('UKC_METRO', 'https://api.example.invalid')
  vi.stubEnv('UKC_HTTP2_DIRECT', '1')
  vi.stubEnv('UKC_WARM_UP', '1')
  await import('../index')

  const rounds = 3
  const sandboxes = 100
  const dryDeletes = () => (sent['dry-run'] ?? []).filter((request) => request === 'DELETE /v1/instances')
  await vi.waitFor(() => expect(dryDeletes()).toHaveLength(rounds * sandboxes), { timeout: 5_000 })
  expect(new Set(sent['env-token'])).toEqual(new Set(['GET /v1/healthz']))
})
