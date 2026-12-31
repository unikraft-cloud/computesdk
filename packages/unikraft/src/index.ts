import { defineProvider, escapeShellArg, resolveVolumeRef } from '@computesdk/provider'
import type {
  CommandResult,
  CreateInstanceOptions,
  CreateSnapshotOptions,
  CreateVolumeOptions,
  FileEntry,
  InstanceInfo,
  ListSnapshotsOptions,
  ListVolumesOptions,
  RunCommandOptions,
  Volume,
  VolumeMount,
} from '@computesdk/provider'
import { randomBytes } from 'node:crypto'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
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
  /** vCPUs for each sandbox from an image, if the create call names none. The default is 4. */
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
  /**
   * Speak HTTP/2 with the client of the SDK in place of `node:http2`. It uses
   * less CPU time for each request, and it turns `http2Direct` on. Off by
   * default; `UKC_HTTP2_WIRE=1` turns it on when the config does not set it.
   */
  http2Wire?: boolean
  /**
   * How many HTTP/2 sessions share the requests. If absent, the provider reads
   * `UKC_HTTP2_SESSIONS`, then uses the default of `@unikraft/cloud`.
   */
  http2Sessions?: number
  /**
   * How many creates start in each millisecond over HTTP/2, `0` for no limit.
   * If absent, the provider reads `UKC_CREATES_PER_MS`, then uses the default
   * of `@unikraft/cloud`.
   */
  createsPerMs?: number
}

// `timeout(1)` exits with the same code when it stops a command.
const TIMEOUT_EXIT_CODE = 124

// The plugin must report the timeout of a command before `timeout(1)` stops the
// command, because only the plugin says that the time was up.
const TIMEOUT_GRACE_S = 1

const CLEANUP_TIMEOUT_MS = 2_000

const clients = new Map<string, MetroClient>()

// The sandbox plugin runs each command as root with an empty environment. The
// variables of the image and of the instance do not reach the command. Without
// `PATH`, a shell uses a default path, but it does not export that path to the
// programs that it starts.
const BASE_ENV: Record<string, string> = {
  HOME: '/root',
  PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
}

interface SandboxState {
  config: UnikraftConfig
  env?: Record<string, string>
  lifetimeMs?: number
  unprobed: boolean
}

const sandboxState = new WeakMap<Sandbox, SandboxState>()

function env(name: string): string | undefined {
  const value = process.env[name]
  return value === undefined || value === '' ? undefined : value
}

function count(name: string): number | undefined {
  const value = Number(env(name) ?? Number.NaN)
  return Number.isFinite(value) ? value : undefined
}

function flag(name: string): boolean | undefined {
  const value = env(name)
  if (value === undefined) return undefined
  return !['0', 'false', 'no', 'off'].includes(value.toLowerCase())
}
function clientOptions(config: UnikraftConfig) {
  return {
    token: config.token ?? env('UKC_TOKEN'),
    metro: config.metro ?? env('UKC_METRO') ?? DEFAULT_METRO,
    http2Direct: config.http2Direct ?? flag('UKC_HTTP2_DIRECT') ?? false,
    http2Worker: config.http2Worker ?? flag('UKC_HTTP2_WORKER') ?? false,
    http2Wire: config.http2Wire ?? flag('UKC_HTTP2_WIRE') ?? false,
    http2Sessions: config.http2Sessions ?? count('UKC_HTTP2_SESSIONS'),
    createsPerMs: config.createsPerMs ?? count('UKC_CREATES_PER_MS'),
  }
}

function getClient(config: UnikraftConfig): MetroClient {
  const options = clientOptions(config)
  if (!options.token) {
    throw new Error(
      'Missing Unikraft Cloud token.\n\n' +
        'Get one at https://console.unikraft.cloud\n' +
        'Then pass it: unikraft({ token: "..." })\n' +
        'Or set UKC_TOKEN in your environment.',
    )
  }
  const key = JSON.stringify(options)
  let client = clients.get(key)
  if (!client) {
    // If the metro is a URL, the SDK pins the client to that deployment, and
    // `metro()` returns it for any argument.
    client = new UnikraftCloud(options).metro(options.metro)
    clients.set(key, client)
  }
  return client
}

function remember(
  sandbox: Sandbox,
  config: UnikraftConfig,
  options?: CreateInstanceOptions,
  unprobed = false,
): Sandbox {
  sandboxState.set(sandbox, {
    config,
    env: options && { ...BASE_ENV, ...options.envs },
    lifetimeMs: options?.timeout,
    unprobed,
  })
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

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function toSetup(value: unknown): string | undefined {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`\`setup\` needs a shell command, such as \`mount -a\`. Got ${JSON.stringify(value)}.`)
  }
  return value
}

const DEFAULT_VCPUS = 4
const DEFAULT_VOLUME_MB = 4096
const VOLUME_POLL_MS = 20
const VOLUME_FREE_DEADLINE_MS = 5_000

// The delete of a sandbox returns before the platform releases its volumes,
// and the platform refuses a create that mounts a volume in that window. Only
// a volume with the access mode `rwo` has one sandbox at a time.
async function waitForFreeVolumes(
  client: MetroClient,
  volumes: Array<{ uuid?: string; name?: string }>,
): Promise<void> {
  const deadline = Date.now() + VOLUME_FREE_DEADLINE_MS
  await Promise.all(
    volumes.map(async (mount) => {
      const ref = mount.uuid ? { uuid: mount.uuid } : { name: mount.name as string }
      for (;;) {
        const volume = await client.volumes.get(ref)
        const users = (volume.attached_to?.length ?? 0) + (volume.mounted_by?.length ?? 0)
        const isShared = (volume.access_mode ?? 'rwo') !== 'rwo'
        if (volume.state !== 'busy' && (users === 0 || isShared)) return
        if (Date.now() >= deadline) {
          // ComputeSDK retries a busy volume unless the error has `volumeHeld`.
          throw Object.assign(
            new Error(
              `Volume ${volume.name} is still attached to a sandbox. Destroy that sandbox, then try again.`,
            ),
            { volumeHeld: true },
          )
        }
        await new Promise((resolve) => setTimeout(resolve, VOLUME_POLL_MS))
      }
    }),
  )
}

const FLUSH_TIMEOUT_S = 30

const createdWithVolumes = new Map<string, Sandbox>()

// The platform stops a sandbox at once when it deletes it. Without `sync`, the
// writes that are still in the memory of the sandbox do not reach the volumes.
async function flushVolumes(sandboxId: string): Promise<void> {
  await createdWithVolumes
    .get(sandboxId)
    ?.exec('sync', { env: BASE_ENV, timeoutSeconds: FLUSH_TIMEOUT_S })
    .catch(() => {})
}

function fromPlatformVolume(volume: { uuid: string; name: string }): Volume {
  return { id: volume.uuid, name: volume.name, native: volume }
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
    ...(options.timeout ? { schedules: [deleteAfter(options.timeout)] } : {}),
    name: options.name || uniqueName(),
    ...(options.service_group ? { service_group: options.service_group } : {}),
  }
}

// The platform has no lifetime field, so a calendar schedule deletes the
// sandbox. A schedule has a resolution of one second, in UTC.
function deleteAfter(timeoutMs: number): NonNullable<SandboxSpec['schedules']>[number] {
  const at = new Date(Math.ceil((Date.now() + timeoutMs) / 1000) * 1000)
  return { name: 'lifetime', when: at.toISOString().slice(0, 19).replace('T', ' '), action: 'delete' }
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
      // Without this list, the sandbox takes the schedules of the snapshot, and
      // one of them can delete the sandbox at the deadline of its source.
      { schedules: [], ...commonSpec(options), [kind]: ref },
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
  return {
    ...commonSpec(options),
    ...(options.envs ? { env: options.envs } : {}),
    ...(image ? { image } : {}),
    ...(rom ? { rom } : {}),
    ...(typeof memory === 'number' ? { memory_mb: memory } : {}),
    vcpus: options.vcpus ?? config.vcpus ?? DEFAULT_VCPUS,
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

// The sandbox plugin refuses a JSON body of more than 2 MiB.
const MAX_BODY_BYTES = 2 * 1024 * 1024 - 64 * 1024

function* requestParts(content: string): Generator<string> {
  let start = 0
  do {
    let end = Math.min(content.length, start + MAX_BODY_BYTES)
    while (Buffer.byteLength(JSON.stringify(content.slice(start, end))) > MAX_BODY_BYTES) {
      end = start + Math.floor((end - start) / 2)
    }
    const splitsSurrogatePair = end < content.length && /[\uD800-\uDBFF]/.test(content[end - 1])
    if (splitsSurrogatePair) end--
    yield content.slice(start, end)
    start = end
  } while (start < content.length)
}

const BACKGROUND_JOB = /(^|[^&<>])&(?![&>])/

// The sandbox plugin kills the process group of a command when the command
// ends, and that includes the background jobs, so a command that starts one
// gets its own session. BusyBox has no `setsid -w`.
function keepBackgroundJobs(command: string, timeoutMs?: number): string {
  if (!BACKGROUND_JOB.test(command)) return command
  const quoted = `'${command.replace(/'/g, `'\\''`)}'`
  // The kill of the plugin does not reach the new session, so `timeout` stops
  // the command there.
  const limit = timeoutMs === undefined ? '' : `timeout -s KILL ${timeoutMs / 1000 + TIMEOUT_GRACE_S} `
  return `if setsid -w true 2>/dev/null; then exec setsid -w ${limit}sh -c ${quoted}; fi\n${command}`
}

// The gateway can leave a request open after the delete of its sandbox, and an
// open socket keeps the Node process alive.
const cleanupOptions = () => ({ signal: AbortSignal.timeout(CLEANUP_TIMEOUT_MS) })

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
    sandbox.exec(keepBackgroundJobs(command, timeout), {
      ...commandOptions,
      ...(timeout === undefined ? {} : { timeoutSeconds: timeout / 1000 }),
      keep: true,
    }),
  )
  const handle = sandbox.command(result.uuid)
  if (result.exitcode === null) {
    // The plugin keeps a command running after a wait times out, so stop it.
    void handle
      .signal('KILL', cleanupOptions())
      .then(() => handle.delete(cleanupOptions()))
      .catch(() => {})
    return {
      stdout: result.stdout,
      stderr: result.stderr || `Command timed out after ${timeout} ms`,
      exitCode: TIMEOUT_EXIT_CODE,
      timedOut: true,
      durationMs: Date.now() - startTime,
    }
  }
  void handle.delete(cleanupOptions()).catch(() => {})
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitcode,
    durationMs: Date.now() - startTime,
  }
}

async function runSetup(client: MetroClient, sandbox: Sandbox, command: string): Promise<void> {
  try {
    const r = await runCommand(sandbox, command)
    if (r.exitCode !== 0) throw new Error(r.stderr.trim() || `exit code ${r.exitCode}`)
  } catch (err) {
    const deleted = await client.instances.delete({ uuid: sandbox.uuid }).then(
      () => true,
      () => false,
    )
    throw Object.assign(
      new Error(
        `The \`setup\` command of sandbox ${sandbox.uuid} failed: ${errorMessage(err).replace(/\.$/, '')}. ` +
          (deleted
            ? 'The provider deleted the sandbox.'
            : 'The provider cannot delete the sandbox. Delete it by its UUID.'),
      ),
      { cause: err },
    )
  }
}

const PAUSE_TIMEOUT_S = 60
const CHECKPOINT_TIMEOUT_S = 60

interface UnikraftSnapshot {
  id: string
  provider: string
  createdAt: Date
  metadata: { name: string }
}

async function createCheckpoint(
  config: UnikraftConfig,
  instanceId: string,
  options?: CreateSnapshotOptions,
): Promise<UnikraftSnapshot> {
  const client = getClient(config)
  const res = await client.api.platform.instances.createCheckpointInstances({
    body: [
      {
        from: { uuid: instanceId },
        ...(options?.name ? { name: options.name } : {}),
        timeout_s: CHECKPOINT_TIMEOUT_S,
        // The platform deletes a checkpoint that no create uses for its
        // autokill time, and 0 turns that off.
        autokill: { time_ms: 0 },
      },
    ],
  })
  const checkpoint = res.data?.instances?.[0]
  if (!checkpoint?.uuid || checkpoint.state !== 'checkpoint') {
    const reason = checkpoint?.message ?? `the state of the checkpoint is "${checkpoint?.state}"`
    throw new Error(`Cannot create a snapshot of sandbox ${instanceId}: ${reason}`)
  }
  kindsOf(client).set(checkpoint.uuid, 'checkpoint')
  return {
    id: checkpoint.uuid,
    provider: 'unikraft',
    createdAt: new Date(),
    metadata: { name: checkpoint.name },
  }
}

async function listCheckpoints(
  config: UnikraftConfig,
  options?: ListSnapshotsOptions,
): Promise<UnikraftSnapshot[]> {
  const client = getClient(config)
  const res = await client.api.platform.instances.getCheckpointInstances({ details: true })
  const source = options?.instanceId ?? options?.sandboxId
  return (res.data?.instances ?? [])
    .filter((checkpoint) => source === undefined || checkpoint.clone_source?.uuid === source)
    .slice(0, options?.limit)
    .map((checkpoint) => ({
      id: checkpoint.uuid,
      provider: 'unikraft',
      createdAt: new Date(checkpoint.created_at),
      metadata: { name: checkpoint.name },
    }))
}

async function deleteCheckpoint(config: UnikraftConfig, snapshotId: string): Promise<void> {
  const client = getClient(config)
  try {
    await client.api.platform.instances.deleteCheckpointInstances({ body: [toRef(snapshotId)] })
  } catch (err) {
    if (!isNotFound(err)) throw err
  }
  kindsOf(client).delete(snapshotId)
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
        const setup = toSetup(options?.setup)
        const source = toSource(config, options)
        if ('snapshot' in source) {
          if (options?.volumes?.length) {
            throw new Error(
              `Cannot mount volumes in a sandbox from the snapshot ${source.snapshot}. ` +
                'To mount volumes, create the sandbox from an `image`.',
            )
          }
          const sandbox = await createFromSnapshot(client, source, options)
          remember(sandbox, config, options ?? {}, true)
          if (setup) await runSetup(client, sandbox, setup)
          return { instance: sandbox, instanceId: sandbox.uuid }
        }
        if (source.image.volumes) await waitForFreeVolumes(client, source.image.volumes)
        const sandbox = await client.sandboxes.create(
          source.image,
          options?.signal ? { signal: options.signal } : {},
        )
        remember(sandbox, config, options ?? {})
        if (setup) await runSetup(client, sandbox, setup)
        if (source.image.volumes) createdWithVolumes.set(sandbox.uuid, sandbox)
        return { instance: sandbox, instanceId: sandbox.uuid }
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
        await flushVolumes(sandboxId)
        createdWithVolumes.delete(sandboxId)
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

      pauseCapabilities: { memory: true },

      pause: async (sandbox: Sandbox): Promise<void> => {
        await flushVolumes(sandbox.uuid)
        // The platform deletes a stopped sandbox after its `autokill` time, and a
        // time of 0 turns that off.
        await Promise.all([
          sandbox.instance.update({ autokill: { time_ms: 0 } }),
          sandbox.instance.suspend().wait({ state: 'stopped', timeoutSeconds: PAUSE_TIMEOUT_S }),
        ])
      },

      resume: async (sandbox: Sandbox): Promise<void> => {
        await sandbox.instance.start()
        const state = sandboxState.get(sandbox)
        if (state) state.unprobed = true
      },

      getInfo: async (sandbox: Sandbox): Promise<InstanceInfo> => {
        const instance = await sandbox.instance
        return {
          id: sandbox.uuid,
          provider: 'unikraft',
          status: mapStatus(instance.state),
          createdAt: new Date(instance.created_at),
          timeout: sandboxState.get(sandbox)?.lifetimeMs ?? 0,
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
          let append = false
          for (const part of requestParts(content)) {
            await whenReady(sandbox, () => sandbox.writeFile(path, part, { append }))
            append = true
          }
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

    snapshot: {
      capabilities: {
        scope: 'rootfs',
        memory: true,
        destroysSource: false,
        source: 'kept',
        fork: true,
        readiness: 'immediate',
      },
      create: createCheckpoint,
      list: listCheckpoints,
      delete: deleteCheckpoint,
    },

    volume: {
      create: async (config: UnikraftConfig, options: CreateVolumeOptions) => {
        const size = options.sizeBytes ? Math.ceil(options.sizeBytes / 1024 ** 2) : DEFAULT_VOLUME_MB
        return fromPlatformVolume(
          await getClient(config).volumes.create({ name: options.name, size_mb: size }),
        )
      },

      get: async (config: UnikraftConfig, idOrName: string) => {
        try {
          return fromPlatformVolume(await getClient(config).volumes.get(toRef(idOrName)))
        } catch (err) {
          if (isNotFound(err)) return null
          throw err
        }
      },

      list: async (config: UnikraftConfig, options?: ListVolumesOptions) => {
        const found: Volume[] = []
        for await (const volume of getClient(config).volumes.list()) found.push(fromPlatformVolume(volume))
        return found.slice(0, options?.limit)
      },

      delete: async (config: UnikraftConfig, idOrName: string) => {
        const client = getClient(config)
        const ref = toRef(idOrName)
        try {
          await waitForFreeVolumes(client, [ref])
          await client.volumes.delete(ref)
        } catch (err) {
          if (!isNotFound(err)) throw err
        }
      },
    },
  },
})

const DRY_CONFIG = {
  token: 'dry-run',
  metro: 'https://dry-run.invalid',
  snapshot: 'dry-run',
}

const DRY_UUID = '00000000-0000-4000-8000-000000000000'
const DRY_COMMAND = {
  status: 'success',
  data: { uuid: DRY_UUID, exitcode: 0, logs: { stdout: 'djI0LjAuMAo=', stderr: '' } },
}
const DRY_INSTANCE = {
  status: 'success',
  data: {
    instances: [
      {
        status: 'success',
        uuid: DRY_UUID,
        name: 'sandbox-dry-run',
        private_fqdn: 'sandbox-dry-run.internal',
        private_ip: '10.0.0.1',
        boot_time_us: 1000,
        state: 'running',
      },
    ],
  },
}

function dryFetch(url: string | URL | Request): Promise<Response> {
  const text = JSON.stringify(String(url).endsWith('/commands') ? DRY_COMMAND : DRY_INSTANCE)
  return Promise.resolve({ ok: true, status: 200, text: () => Promise.resolve(text) } as Response)
}

const CHECK_ROUNDS = 5
const CHECKS = 48
const CHECK_PAUSE_MS = 20
const CHECK_TIMEOUT_MS = 2_000
const DRY_ROUNDS = 3
const DRY_SANDBOXES = 100

async function dryRun(): Promise<void> {
  const { token, metro } = DRY_CONFIG
  const key = JSON.stringify(clientOptions(DRY_CONFIG))
  clients.set(key, new UnikraftCloud({ token, metro, fetch: dryFetch }).metro(metro))
  try {
    const { instances } = unikraft(DRY_CONFIG)
    for (let round = 0; round < DRY_ROUNDS; round++) {
      await Promise.all(
        Array.from({ length: DRY_SANDBOXES }, async () => {
          const sandbox = await instances.create()
          await sandbox.runCommand('node -v')
          await sandbox.destroy()
        }),
      )
    }
  } finally {
    clients.delete(key)
  }
}

// Node compiles a function only after many calls, so the first burst of a
// process runs in the slow interpreter.
async function warmUp(): Promise<void> {
  const { node } = getClient({}).api.platform
  // Open requests keep the process alive, so a host that never answers must not
  // hold them.
  const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS)
  for (let round = 0; round < CHECK_ROUNDS; round++) {
    if (round > 0) await new Promise((resolve) => setTimeout(resolve, CHECK_PAUSE_MS))
    await Promise.all(Array.from({ length: CHECKS }, () => node.healthz({ signal })))
  }
  await dryRun()
  collectYoungObjects()
}

// V8 collects the young objects when their space is almost full. The import
// and the warm-up fill most of it, so without this call the collection often
// stops the main thread in the first burst.
function collectYoungObjects(): void {
  setFlagsFromString('--expose-gc')
  const gc: (options: { type: 'minor' }) => void = runInNewContext('gc')
  setFlagsFromString('--no-expose-gc')
  gc({ type: 'minor' })
}

// The SDK opens its HTTP/2 session when the client is made, so a client made at
// import can have the session open before the first create.
const usesHttp2 = flag('UKC_HTTP2_DIRECT') || flag('UKC_HTTP2_WORKER') || flag('UKC_HTTP2_WIRE')
if (usesHttp2 && env('UKC_TOKEN')) {
  try {
    getClient({})
    if (flag('UKC_WARM_UP')) void warmUp().catch(() => {})
  } catch {
    // The first create makes the client again and throws the error.
  }
}

export default unikraft
