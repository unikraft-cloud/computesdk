# @computesdk/unikraft

Unikraft Cloud provider for ComputeSDK. Each sandbox is a microVM on [Unikraft Cloud](https://unikraft.cloud) with the sandbox plugin attached. A sandbox boots from a container image in milliseconds.

## Installation

```bash
npm install @computesdk/unikraft
```

## Setup

1. Create an account at [console.unikraft.cloud](https://console.unikraft.cloud) and copy an API token.
2. Set the environment variables:

```bash
export UKC_TOKEN=your_unikraft_cloud_token
export UKC_METRO=fra
```

`UKC_METRO` is optional. It names the metro, which is the data center that runs your sandboxes. Without it, the provider uses the default metro of the Unikraft Cloud SDK.

## Quick start

Configure `compute` with the Unikraft Cloud provider and create a sandbox:

```typescript
import { compute } from 'computesdk';
import { unikraft } from '@computesdk/unikraft';

compute.setConfig({
  provider: unikraft({ token: process.env.UKC_TOKEN }),
});

const sandbox = await compute.instances.create();

const result = await sandbox.runCommand('echo "Hello from Unikraft Cloud"');
console.log(result.stdout);

await sandbox.destroy();
```

You can also call the provider directly when you need only one provider:

```typescript
import { unikraft } from '@computesdk/unikraft';

const sdk = unikraft({ token: process.env.UKC_TOKEN, metro: 'fra' });
const sandbox = await sdk.instances.create({ image: 'my-org/sandbox-base:latest' });
```

## Configuration

### Environment variables

| Variable | Meaning |
|---|---|
| `UKC_TOKEN` | API token. Required unless you pass `token`. |
| `UKC_METRO` | Metro code, for example `fra`, or the full API URL of a deployment. |
| `UKC_SANDBOX_IMAGE` | Image for a sandbox whose create call names none. |
| `UKC_SANDBOX_SNAPSHOT` | Instance template or checkpoint, by UUID or by name, for a sandbox whose create call names no source. The provider uses it only when the config sets neither `snapshot` nor `image`, and it comes before `UKC_SANDBOX_IMAGE`. |
| `UKC_SANDBOX_ROM` | Sandbox plugin ROM, for example `plugins/sandbox:1.2.0`. The default is `plugins/sandbox:latest`, the default of the Unikraft Cloud SDK. |
| `UKC_HTTP2_DIRECT` | Send the API requests over one HTTP/2 session to the API host. Off by default; `1` turns it on. A host that answers only HTTP/1.1 gets the requests as before. With `UKC_TOKEN` also in the environment, the provider makes its client, and the client opens the session, when the module loads. |
| `UKC_HTTP2_WORKER` | Run that HTTP/2 session in a worker thread, so that the main thread only posts each request. Off by default; `1` turns it on, and `UKC_HTTP2_DIRECT` with it. |
| `UKC_HTTP2_WIRE` | Speak HTTP/2 with the client of the Unikraft Cloud SDK in place of `node:http2`. It uses less CPU time for each request. Off by default; `1` turns it on, and `UKC_HTTP2_DIRECT` with it. |
| `UKC_HTTP2_SESSIONS` | How many HTTP/2 sessions share the requests. The default is 1. |
| `UKC_CREATES_PER_MS` | How many creates start in each millisecond over HTTP/2. `0` removes the limit. The default is 4. |
| `UKC_WARM_UP` | Prepare the process for its first burst of sandboxes when the module loads: send some health checks to the API host, then run the code of a create and a command with fixed answers. It makes no sandbox. Off by default; `1` turns it on. It needs `UKC_TOKEN` and one of the variables that turn HTTP/2 on. |

The config options `http2Direct`, `http2Worker`, `http2Wire`, `http2Sessions`, and `createsPerMs` set the same values. An option in the config comes before its environment variable.

### Configuration options

```typescript
interface UnikraftConfig {
  /** API token. If absent, the provider reads `UKC_TOKEN`. */
  token?: string;
  /** Metro code, for example `fra`, or the full API URL of a deployment. If absent, the provider reads `UKC_METRO`. */
  metro?: string;
  /** Image for a sandbox whose create call names none. If absent, the provider reads `UKC_SANDBOX_IMAGE`. */
  image?: string;
  /**
   * Instance template or checkpoint, by UUID or by name, for a sandbox whose create call names no source.
   * If absent, and `image` is absent too, the provider reads `UKC_SANDBOX_SNAPSHOT`.
   */
  snapshot?: string;
  /** Sandbox plugin ROM. If absent, the provider reads `UKC_SANDBOX_ROM`. */
  rom?: string;
  /** Memory for each sandbox, in MiB, if the create call names none. */
  memoryMb?: number;
  /** vCPUs for each sandbox from an image, if the create call names none. The default is 4. */
  vcpus?: number;
  /** Default `runCommand` timeout, in milliseconds. Without it, a command runs until it exits. */
  timeout?: number;
}
```

### Create options

```typescript
const sandbox = await sdk.instances.create({
  image: 'my-org/sandbox-base:latest', // The default is `debian-slim:latest`.
  memoryMb: 1024,
  vcpus: 2, // The default is 4.
  envs: { NODE_ENV: 'production' },
  name: 'build-42',
  timeout: 30 * 60_000, // The platform deletes the sandbox after 30 minutes.
});

// Resume a snapshot instead of booting an image.
const clone = await sdk.instances.create({ snapshotId: 'my-template' });
```

Without `memoryMb`, a sandbox from an image has 2048 MiB of memory. Without `vcpus`, it has 4 vCPUs.

Without a `timeout`, a sandbox runs until you destroy it.

Without a `name`, the provider names the sandbox `sandbox-<random>-<count>`, so creates that start at the same time do not get the same name.

`snapshotId` names an instance template or a checkpoint, by UUID or by name. `templateId` names an instance template. A sandbox from a snapshot takes the image, the size, and the plugin of the snapshot, so do not pass `image`, `memoryMb`, or `vcpus` with it.

With a snapshot, the provider sends the `envs` of the create call only with each command, because the platform refuses them in such a create. If you get the sandbox again through `getById` or `list`, its commands do not get these `envs`. They get the `envs` of the sandbox that the snapshot was made from.

The provider tries `snapshotId` as an instance template first. If the platform refuses it, the provider asks the platform if the ID names a checkpoint, and if it does, creates the sandbox from the checkpoint. The provider remembers which kind each ID is, so these extra requests occur only once for each ID.

### Snapshots

A sandbox from a snapshot resumes the memory of a running sandbox, so it does not boot, and its first command runs from memory. This is the fastest way to create a sandbox. The provider does not wait for the sandbox plugin before it returns such a sandbox, because the platform holds the first plugin request until the plugin is ready.

`snapshot.create` saves a running sandbox as a checkpoint. The sandbox keeps running, and a sandbox from the snapshot starts with its files, its memory, and its processes:

```typescript
const snapshot = await sdk.snapshot.create(sandbox.instanceId, { name: 'after-install' });
const clone = await sdk.instances.create({ snapshotId: snapshot.id });

await sdk.snapshot.delete(snapshot.id);
```

A snapshot stays until you delete it, also after its sandbox is gone. `snapshot.list()` returns the checkpoints in the metro. `snapshot.list({ instanceId })` returns the checkpoints of one sandbox, as long as that sandbox exists.

To make a snapshot from an image, run the script in this package once on each metro. It creates a sandbox from an image, runs one command in it, saves the sandbox as an instance template, and prints its UUID:

```bash
UKC_TOKEN=... UKC_METRO=fra \
  node --experimental-strip-types scripts/make-snapshot.mts \
  --image my-org/sandbox-base:latest --memory 512
```

Pass `--kind checkpoint` to save a checkpoint instead. The snapshot has no autokill, so delete it when you no longer need it. Then set `UKC_SANDBOX_SNAPSHOT` to the UUID, or pass it as `snapshot` or `snapshotId`.

### Setup command

Pass `setup` to run a shell command in the new sandbox before `create` returns. Use it for a step that needs the running system, such as a mount or a kernel setting:

```typescript
const sandbox = await sdk.instances.create({
  image: 'my-org/build:latest',
  setup: 'mount -t tmpfs -o size=1g,mode=1777 tmpfs /tmp',
});
```

The command runs as `root`, with the `envs` of the create call, in each new sandbox, also in a sandbox from a snapshot. If the command does not exit with 0, the provider deletes the sandbox and throws an error that contains the error output of the command.

### Pause and resume

`sandbox.pause()` suspends a sandbox with its memory and its processes, and `sandbox.resume()` starts it again from that point. A paused sandbox stays until you destroy it or its `timeout` ends.

### Volumes

A volume keeps its files after the sandbox is gone. Create it once, then mount it in a sandbox from an image:

```typescript
const volume = await sdk.volume.create({ name: 'data', sizeBytes: 10 * 1024 ** 3 });

const sandbox = await sdk.instances.create({
  image: 'my-org/sandbox-base:latest',
  volumes: [{ volume, mountPath: '/data' }],
});
```

Without `sizeBytes`, a volume has 4 GiB. A volume can be in one sandbox at a time, unless it has an access mode that lets several sandboxes mount it. After you destroy a sandbox, the platform needs a moment to release its volumes, so `instances.create` and `volume.delete` wait up to 5 seconds for that. A sandbox from a snapshot cannot mount volumes.

The platform stops a sandbox at once when it deletes it. So `sandbox.destroy()` runs `sync` first, which writes all changes to the volumes. The provider does this only in the process that created the sandbox. Before another process destroys the sandbox, or before its `timeout` ends, run `sync` in it yourself.

## Features

- Command execution with `cwd`, `env`, `timeout`, and `background`
- Filesystem access: `readFile`, `writeFile`, and `mkdir` use the file API of the sandbox plugin; `readdir`, `exists`, and `remove` run shell commands
- Snapshots of a running sandbox through `snapshot.create`, `snapshot.list`, and `snapshot.delete`
- `pause` and `resume`, which keep the memory and the processes
- Volumes through `volume.create`, `volume.get`, `volume.list`, `volume.delete`, and the `volumes` option of `instances.create`
- Instance templates and checkpoints through `snapshotId`, `templateId`, `snapshot`, and `UKC_SANDBOX_SNAPSHOT`
- `getInstance()` returns the `Sandbox` object of `@unikraft/cloud`, which gives you the full platform API

## Limitations

- The sandbox plugin runs each command as `root` with an empty environment. The provider adds `HOME=/root`, a default `PATH`, and the `envs` of the create call to every command.
- A background job that a command starts with `&` keeps running after the command ends only if the image has the `setsid` of util-linux. BusyBox images do not have it.
- A command that runs past its `timeout` returns exit code 124. The provider then stops it with `SIGKILL`.
- `getUrl` needs a sandbox that was created with a `service_group` that publishes the port. Without one, it throws.
- Live output callbacks (`onStdout`, `onStderr`) are not supported.
- The writable layer of a sandbox is memory. Files that a command writes count against `memoryMb`, except files on a volume.

## Links

- [Unikraft Cloud documentation](https://unikraft.com/docs)
- [ComputeSDK documentation](https://www.computesdk.com)
