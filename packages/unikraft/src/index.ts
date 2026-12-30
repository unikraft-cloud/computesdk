import { defineProvider, escapeShellArg, resolveVolumeRef } from '@computesdk/provider'
import type {
  CommandResult,
  CreateInstanceOptions,
  FileEntry,
  InstanceInfo,
  RunCommandOptions,
  VolumeMount,
} from '@computesdk/provider'
import { randomBytes } from 'node:crypto'
import { DEFAULT_BOOT_TIMEOUT_S, DEFAULT_METRO, UnikraftCloud, UnikraftCloudError } from '@unikraft/cloud'
import type { MetroClient, Sandbox, SandboxSpec } from '@unikraft/cloud'

export interface UnikraftConfig {
  /** API token. If absent, the provider reads the `UKC_TOKEN` environment variable. */
  token?: string
  /**
   * Metro code, for example `was`, or the full API URL of a deployment. If
   * absent, the provider reads `UKC_METRO`, then uses the default metro of
   * `@unikraft/cloud`.
   */
  metro?: string
  /**
   * Image for a sandbox whose create call names none. If absent, the provider
   * reads `UKC_SANDBOX_IMAGE`, then uses the default image of `@unikraft/cloud`.
   */
  image?: string
  /**
   * Snapshot for a sandbox whose create call names no source: an instance
   * template or a checkpoint, by UUID or by name. A sandbox from a snapshot
   * resumes the memory of a running sandbox, so it does not boot. If absent,
   * and `image` is absent too, the provider reads `UKC_SANDBOX_SNAPSHOT`.
   */
  snapshot?: string
  /** Sandbox plugin ROM. If absent, the provider reads `UKC_SANDBOX_ROM`, then uses the default ROM. */
  rom?: string
  /** Memory for each sandbox, in MiB, if the create call names none. */
  memoryMb?: number
  /** vCPUs for each sandbox, if the create call names none. */
  vcpus?: number
  /** Default `runCommand` timeout, in milliseconds. Without it a command runs until it exits. */
  timeout?: number
  /**
   * Send the API requests over one HTTP/2 session of the SDK to the API host.
   * Off by default; `UKC_HTTP2_DIRECT=1` turns it on when the config does not
   * set it. A host that answers only HTTP/1.1 gets the requests as before.
   */
  http2Direct?: boolean
  /**
   * Run that HTTP/2 session in a worker thread of the SDK, so that the main
   * thread only posts each request. It turns `http2Direct` on. Off by
   * default; `UKC_HTTP2_WORKER=1` turns it on when the config does not set it.
   */
  http2Worker?: boolean
}

// `timeout(1)` exits with the same code when it stops a command.
const TIMEOUT_EXIT_CODE = 124

const clients = new Map<string, MetroClient>()

// The sandbox plugin runs each command as root with an empty environment. The
// variables of the image and of the instance do not reach the command.
const BASE_ENV: Record<string, string> = { HOME: '/root' }

interface SandboxState {
  config: UnikraftConfig
  env?: Record<string, string>
  unprobed: boolean
}

const sandboxState = new WeakMap<Sandbox, SandboxState>()

function env(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined || value === '' ? undefined : value
}

function flag(name: string): boolean | undefined {
  const value = env(name)
  if (value === undefined) return undefined
  return !['0', 'false', 'no', 'off'].includes(value.toLowerCase())
}

function getClient(config: UnikraftConfig): MetroClient {
  const token = config.token ?? env('UKC_TOKEN')
  if (!token) {
    throw new Error(
      'Missing Unikraft Cloud token.\n\n' +
        'Get one at https://console.unikraft.cloud\n' +
        'Then pass it: unikraft({ token: "..." })\n' +
        'Or set UKC_TOKEN in your environment.',
    )
  }
  const metro = config.metro ?? env('UKC_METRO') ?? DEFAULT_METRO
  const http2Direct = config.http2Direct ?? flag('UKC_HTTP2_DIRECT') ?? false
  const http2Worker = config.http2Worker ?? flag('UKC_HTTP2_WORKER') ?? false
  const key = JSON.stringify([token, metro, http2Direct, http2Worker])
  let client = clients.get(key)
  if (!client) {
    // If the metro is a URL, the SDK pins the client to that deployment, and
    // `metro()` returns it for any argument.
    client = new UnikraftCloud({ token, metro, http2Direct, http2Worker }).metro(metro)
    clients.set(key, client)
  }
  return client
}

function remember(
  sandbox: Sandbox,
  config: UnikraftConfig,
  envs?: Record<string, string>,
  unprobed = false,
): Sandbox {
  sandboxState.set(sandbox, { config, env: envs && { ...BASE_ENV, ...envs }, unprobed })
  return sandbox
}

async function commandEnv(sandbox: Sandbox): Promise<Record<string, string>> {
  const state = sandboxState.get(sandbox)
  if (!state) return BASE_ENV
  state.env ??= { ...BASE_ENV, ...(await sandbox.instance).env }
  return state.env
}

function isNotFound(err: unknown): boolean {
  return err instanceof UnikraftCloudError && err.status === 404
}

// The gateway sends these when it has no plugin to forward a request to. A 504
// or a dropped connection can come after the plugin got the request, so a second
// request can run a command two times.
const NOT_READY_STATUSES = new Set([404, 502, 503])

function isNotReady(err: unknown): boolean {
  return err instanceof UnikraftCloudError && err.status !== undefined && NOT_READY_STATUSES.has(err.status)
}

// A sandbox from a snapshot skips the readiness probe, because the platform
// holds each plugin request until the plugin in the sandbox listens.
async function whenReady<T>(sandbox: Sandbox, call: () => Promise<T>): Promise<T> {
  const state = sandboxState.get(sandbox)
  if (!state?.unprobed) return call()
  try {
    const result = await call()
    state.unprobed = false
    return result
  } catch (err) {
    if (!isNotReady(err)) throw err
    await sandbox.ready()
    state.unprobed = false
    return call()
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

type PlatformVolume = NonNullable<SandboxSpec['volumes']>[number]

function toVolume(mount: VolumeMount): PlatformVolume {
  const ref = resolveVolumeRef(mount.volume)
  const id = ref.id ?? ref.name
  if (!id) {
    throw new Error(
      `A volume mount at ${mount.mountPath} names no volume. Pass the volume's UUID or name as \`volume\`.`,
    )
  }
  return {
    ...(UUID.test(id) ? { uuid: id } : { name: id }),
    at: mount.mountPath,
    ...(mount.readOnly === undefined ? {} : { readonly: mount.readOnly }),
  }
}

function toRef(id: string): { uuid: string } | { name: string } {
  return UUID.test(id) ? { uuid: id } : { name: id }
}

type SnapshotKind = 'template' | 'checkpoint'

type Source =
  | { snapshot: string; kind?: SnapshotKind }
  | { image: SandboxSpec }

// The platform takes an instance template and a checkpoint in separate fields,
// and a snapshot ID does not say which of the two it names.
const snapshotKinds = new WeakMap<MetroClient, Map<string, SnapshotKind>>()

function kindsOf(client: MetroClient): Map<string, SnapshotKind> {
  let kinds = snapshotKinds.get(client)
  if (!kinds) {
    kinds = new Map()
    snapshotKinds.set(client, kinds)
  }
  return kinds
}

function toSource(config: UnikraftConfig, options: CreateInstanceOptions = {}): Source {
  if (options.snapshotId) return { snapshot: options.snapshotId }
  if (options.templateId) return { snapshot: options.templateId, kind: 'template' }
  if (!options.image) {
    const snapshot = config.snapshot ?? (config.image ? undefined : env('UKC_SANDBOX_SNAPSHOT'))
    if (snapshot) return { snapshot }
  }
  return { image: toSpec(config, options) }
}

// The platform refuses `image`, `memory_mb`, `vcpus`, and `env` in a create from
// a snapshot.
function commonSpec(options: CreateInstanceOptions = {}): SandboxSpec {
  return {
    name: options.name || uniqueName(),
    ...(options.service_group ? { service_group: options.service_group } : {}),
  }
}

// The platform adds a random suffix to the name of an instance that the create
// does not name. Creates that arrive at the same time can get the same suffix,
// and then all but one fail with "An instance with the name ... already exists".
const namePrefix = `sandbox-${randomBytes(4).toString('hex')}-`
let nameCount = 0
function uniqueName(): string {
  return namePrefix + (nameCount++).toString(36)
}

async function createFromSnapshot(
  client: MetroClient,
  source: { snapshot: string; kind?: SnapshotKind },
  options: CreateInstanceOptions = {},
): Promise<Sandbox> {
  const kinds = kindsOf(client)
  const known = source.kind ?? kinds.get(source.snapshot)
  const ref = toRef(source.snapshot)
  const create = (kind: SnapshotKind) =>
    client.sandboxes.create(
      { ...commonSpec(options), [kind]: ref },
      {
        ...(options.signal ? { signal: options.signal } : {}),
        // With `ready: false`, the SDK waits for the instance to run only if
        // the call sets this. The wait makes a snapshot that the platform
        // cannot restore fail here and not on the first command.
        bootTimeoutSeconds: DEFAULT_BOOT_TIMEOUT_S,
        ready: false,
      },
    )
  if (known) return create(known)
  try {
    const sandbox = await create('template')
    kinds.set(source.snapshot, 'template')
    return sandbox
  } catch (err) {
    if (options.signal?.aborted || !(await isCheckpoint(client, source.snapshot))) throw err
    kinds.set(source.snapshot, 'checkpoint')
    return create('checkpoint')
  }
}

async function isCheckpoint(client: MetroClient, id: string): Promise<boolean> {
  try {
    const res = await client.api.platform.instances.getCheckpointInstances(
      UUID.test(id) ? { uuid: [id] } : { name: [id] },
    )
    return res.data?.instances?.[0]?.state === 'checkpoint'
  } catch {
    return false
  }
}

function toSpec(config: UnikraftConfig, options: CreateInstanceOptions = {}): SandboxSpec {
  const image = options.image ?? config.image
  const rom = config.rom ?? env('UKC_SANDBOX_ROM')
  const memory = options.memory_mb ?? options.memoryMb ?? config.memoryMb
  const vcpus = options.vcpus ?? config.vcpus
  return {
    ...commonSpec(options),
    ...(options.envs ? { env: options.envs } : {}),
    ...(image ? { image } : {}),
    ...(rom ? { rom } : {}),
    ...(typeof memory === 'number' ? { memory_mb: memory } : {}),
    ...(typeof vcpus === 'number' ? { vcpus } : {}),
    ...(options.volumes ? { volumes: options.volumes.map(toVolume) } : {}),
  }
}

function mapStatus(state: string): InstanceInfo['status'] {
  switch (state) {
    case 'running':
    case 'starting':
      return 'running'
    case 'stopped':
    case 'stopping':
    case 'draining':
    case 'standby':
      return 'stopped'
    default:
      return 'error'
  }
}

async function runCommand(
  sandbox: Sandbox,
  command: string,
  options: RunCommandOptions = {},
): Promise<CommandResult> {
  const startTime = Date.now()
  const state = sandboxState.get(sandbox)
  const commandOptions = {
    ...(options.cwd ? { cwd: options.cwd } : {}),
    env: { ...(await commandEnv(sandbox)), ...options.env },
  }

  if (options.background) {
    await whenReady(sandbox, () => sandbox.start(command, commandOptions))
    return { stdout: '', stderr: '', exitCode: 0, durationMs: Date.now() - startTime }
  }

  const timeout = options.timeout ?? state?.config.timeout
  const result = await whenReady(sandbox, () =>
    sandbox.exec(command, {
      ...commandOptions,
      ...(timeout === undefined ? {} : { timeoutSeconds: timeout / 1000 }),
      keep: true,
    }),
  )
  const handle = sandbox.command(result.uuid)
  if (result.exitcode === null) {
    // The plugin keeps a command running after a wait times out, so stop it.
    void handle
      .signal('KILL')
      .then(() => handle.delete())
      .catch(() => {})
    return {
      stdout: result.stdout,
      stderr: result.stderr || `Command timed out after ${timeout} ms`,
      exitCode: TIMEOUT_EXIT_CODE,
      durationMs: Date.now() - startTime,
    }
  }
  void handle.delete().catch(() => {})
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitcode,
    durationMs: Date.now() - startTime,
  }
}

type FsRunCommand = (
  sandbox: Sandbox,
  command: string,
  options?: RunCommandOptions,
) => Promise<CommandResult>

export const unikraft = defineProvider<Sandbox, UnikraftConfig>({
  name: 'unikraft',
  methods: {
    instances: {
      create: async (config: UnikraftConfig, options?: CreateInstanceOptions) => {
        const client = getClient(config)
        const source = toSource(config, options)
        if ('snapshot' in source) {
          const sandbox = await createFromSnapshot(client, source, options)
          return { instance: remember(sandbox, config, options?.envs ?? {}, true), instanceId: sandbox.uuid }
        }
        const sandbox = await client.sandboxes.create(
          source.image,
          options?.signal ? { signal: options.signal } : {},
        )
        return { instance: remember(sandbox, config, options?.envs ?? {}), instanceId: sandbox.uuid }
      },

      getById: async (config: UnikraftConfig, sandboxId: string) => {
        try {
          const sandbox = await getClient(config).sandboxes.get({ uuid: sandboxId })
          return { instance: remember(sandbox, config), instanceId: sandboxId }
        } catch (err) {
          if (isNotFound(err)) return null
          throw err
        }
      },

      list: async (config: UnikraftConfig) => {
        const found: Array<{ instance: Sandbox; instanceId: string }> = []
        for await (const sandbox of getClient(config).sandboxes.list()) {
          found.push({ instance: remember(sandbox, config), instanceId: sandbox.uuid })
        }
        return found
      },

      destroy: async (config: UnikraftConfig, sandboxId: string) => {
        try {
          await getClient(config).instances.delete({ uuid: sandboxId })
        } catch (err) {
          if (isNotFound(err)) return
          throw err
        }
      },

      runCommand,

      // A running instance has no time limit. The autokill timer starts only
      // when the instance stops: https://unikraft.com/docs/features/autokill
      lifetime: { unbounded: true },

      // The SDK repeats short wait requests until the command exits:
      // https://unikraft.com/docs/sdks/js/sandboxes/commands
      commandLimit: { unbounded: true },

      getInfo: async (sandbox: Sandbox): Promise<InstanceInfo> => {
        const instance = await sandbox.instance
        return {
          id: sandbox.uuid,
          provider: 'unikraft',
          status: mapStatus(instance.state),
          createdAt: new Date(instance.created_at),
          timeout: sandboxState.get(sandbox)?.config.timeout ?? 0,
          metadata: {
            metro: sandbox.metro,
            name: instance.name,
            image: instance.image,
            memoryMb: instance.memory_mb,
            vcpus: instance.vcpus,
            state: instance.state,
          },
        }
      },

      getUrl: async (sandbox: Sandbox, options: { port: number; protocol?: string }) => {
        const instance = await sandbox.instance
        const fqdn = instance.service_group?.domains?.[0]?.fqdn
        if (!fqdn) {
          throw new Error(
            `Sandbox ${sandbox.uuid} has no public service, so port ${options.port} has no URL. ` +
              'Create the sandbox with a `service_group` that exposes the port.',
          )
        }
        return `${options.protocol ?? 'https'}://${fqdn}`
      },

      getInstance: (sandbox: Sandbox) => sandbox,

      filesystem: {
        readFile: async (sandbox: Sandbox, path: string): Promise<string> => {
          return new TextDecoder().decode(await whenReady(sandbox, () => sandbox.readFile(path)))
        },

        writeFile: async (sandbox: Sandbox, path: string, content: string): Promise<void> => {
          await whenReady(sandbox, () => sandbox.writeFile(path, content))
        },

        mkdir: async (sandbox: Sandbox, path: string): Promise<void> => {
          await whenReady(sandbox, () => sandbox.mkdir(path))
        },

        readdir: async (sandbox: Sandbox, path: string, run: FsRunCommand): Promise<FileEntry[]> => {
          // `ls -la` and not `find -printf`, because BusyBox images have no `-printf`.
          const r = await run(sandbox, `ls -la "${escapeShellArg(path)}"`)
          if (r.exitCode !== 0) throw new Error(r.stderr || `Cannot read directory: ${path}`)
          const entries: FileEntry[] = []
          for (const line of r.stdout.split('\n')) {
            if (!line.trim() || line.startsWith('total ')) continue
            const parts = line.split(/\s+/)
            if (parts.length < 9) continue
            const name = parts.slice(8).join(' ')
            if (name === '.' || name === '..') continue
            entries.push({
              name,
              type: parts[0].startsWith('d') ? 'directory' : 'file',
              size: Number.parseInt(parts[4], 10) || 0,
            })
          }
          return entries
        },

        exists: async (sandbox: Sandbox, path: string, run: FsRunCommand): Promise<boolean> => {
          const r = await run(sandbox, `test -e "${escapeShellArg(path)}"`)
          return r.exitCode === 0
        },

        remove: async (sandbox: Sandbox, path: string, run: FsRunCommand): Promise<void> => {
          const r = await run(sandbox, `rm -rf "${escapeShellArg(path)}"`)
          if (r.exitCode !== 0) throw new Error(r.stderr || `Failed to remove: ${path}`)
        },
      },
    },
  },
})

// The SDK opens its HTTP/2 session when the client is made, so a client made at
// import can have the session open before the first create.
if ((flag('UKC_HTTP2_DIRECT') || flag('UKC_HTTP2_WORKER')) && env('UKC_TOKEN')) {
  try {
    getClient({})
  } catch {
    // The first create makes the client again and throws the error.
  }
}

export default unikraft
