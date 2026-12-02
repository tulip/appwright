import net from 'net';

import { logger } from '../logger';
import { DeviceEntry, LeasedDevice } from '../types';
import { Availability, DeviceKind, probeAvailability } from './availability';
import {
  avdLeaseKey,
  describeHolder,
  deviceLeaseKey,
  LeaseOwner,
  LeaseRecord,
  LeaseStore,
  portSlotLeaseKey,
} from './leases';
import { MAX_PORT_SLOTS, portsForSlot } from './slots';

/** Pins a run to one device by udid or name. Set by `appwright test --device <udid|name>`. */
export const DEVICE_ENV = 'APPWRIGHT_DEVICE';
/** Seconds to wait for a busy device to be released. Set by `--wait-for-device <seconds>`. */
export const WAIT_FOR_DEVICE_ENV = 'APPWRIGHT_WAIT_FOR_DEVICE';
/** JSON `{ [project]: LeasedDevice[] }` through which globalSetup hands leases to the workers. */
export const LEASED_DEVICES_ENV = 'APPWRIGHT_LEASED_DEVICES';

const WAIT_POLL_MS = 2000;
const PORT_PROBE_TIMEOUT_MS = 500;

/** `true` when something accepts connections on `127.0.0.1:port`. */
export function isPortInUse(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    socket.setTimeout(PORT_PROBE_TIMEOUT_MS);
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', (error: NodeJS.ErrnoException) => {
      resolve(error.code !== 'ECONNREFUSED');
    });
  });
}

/** Port slots with at least one port that another program already listens on. */
export async function findBusyPortSlots(
  inUse: (port: number) => Promise<boolean> = isPortInUse,
): Promise<Set<number>> {
  const slots = Array.from({ length: MAX_PORT_SLOTS }, (_, slot) => slot);
  const busy = await Promise.all(
    slots.map(async (slot) => (await Promise.all(portsForSlot(slot).map(inUse))).some(Boolean)),
  );
  return new Set(slots.filter((slot) => busy[slot]));
}

/** One selected local project, as globalSetup sees it. */
export type PoolProject = {
  name: string;
  kind: DeviceKind;
  /** Configured pool, in config order. Empty for legacy configs with no `udid`/`devices`. */
  pool: DeviceEntry[];
  /** How many devices this run needs from the pool. */
  count: number;
};

export class DeviceSelectionError extends Error {
  /** `true` when the failure is only because other runs hold devices, so waiting can help. */
  readonly retriable: boolean;

  constructor(message: string, retriable = false) {
    super(message);
    this.name = 'DeviceSelectionError';
    this.retriable = retriable;
    // Playwright prints the stack of a failed globalSetup; the message is the whole story.
    this.stack = `${this.name}: ${message}`;
  }
}

function normalizeName(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[_\s]+/g, ' ');
}

function describeEntry(entry: DeviceEntry, availability?: Availability): string {
  const name = entry.name ?? availability?.name ?? entry.avd;
  return name && name !== entry.udid ? `${entry.udid} (${name})` : entry.udid;
}

/**
 * Finds the pool entry `--device` names: an exact udid first, otherwise the entry's `name`, its
 * `avd`, or the name the platform reports for it (case-insensitive, `_` and spaces equivalent).
 */
export function matchPinnedDevice(
  pinned: string,
  pool: DeviceEntry[],
  availability: Map<string, Availability>,
  projectName: string,
): DeviceEntry {
  const byUdid = pool.find((entry) => entry.udid.toLowerCase() === pinned.trim().toLowerCase());
  if (byUdid) {
    return byUdid;
  }
  const wanted = normalizeName(pinned);
  const matches = pool.filter((entry) =>
    [entry.name, entry.avd, availability.get(entry.udid)?.name, availability.get(entry.udid)?.avd]
      .filter((candidate): candidate is string => !!candidate)
      .some((candidate) => normalizeName(candidate) === wanted),
  );
  if (matches.length === 1) {
    return matches[0]!;
  }
  const listing = pool
    .map((entry) => `  - ${describeEntry(entry, availability.get(entry.udid))}`)
    .join('\n');
  if (matches.length > 1) {
    throw new DeviceSelectionError(
      `--device "${pinned}" matches ${matches.length} devices in project "${projectName}": ` +
        `${matches.map((entry) => entry.udid).join(', ')}. Pass the udid instead.`,
    );
  }
  throw new DeviceSelectionError(
    `--device "${pinned}" is not in the device pool of project "${projectName}". ` +
      `Configured devices:\n${listing}`,
  );
}

/** Lease keys an entry needs: its udid, plus its AVD for Android emulators. */
export function leaseKeysFor(
  kind: DeviceKind,
  entry: DeviceEntry,
  availability: Availability | undefined,
): string[] {
  const keys = [deviceLeaseKey(entry.udid)];
  const avd = availability?.avd ?? entry.avd;
  if (kind === 'android-emulator' && avd) {
    keys.push(avdLeaseKey(avd));
  }
  return keys;
}

/** Who holds a lease key: another run (waiting can help), or another project of this run (it can't). */
export type LeaseHolder = { description: string; sameRun: boolean };

/** `project "a"` or `projects "a", "b"`, for messages about a group of projects. */
export function describeProjects(names: readonly string[]): string {
  const quoted = names.map((name) => `"${name}"`).join(', ');
  return names.length === 1 ? `project ${quoted}` : `projects ${quoted}`;
}

function capitalize(text: string): string {
  return `${text.charAt(0).toUpperCase()}${text.slice(1)}`;
}

/**
 * Chooses the entries a project (or a group of projects sharing one pool) leases, given a snapshot
 * of availability and current holders. Pure: `holderOf` returns who holds a lease key.
 */
export function planSelection(options: {
  project: PoolProject;
  availability: Map<string, Availability>;
  holderOf: (key: string) => LeaseHolder | undefined;
  pinned?: string;
  /** Every project that shares this pool, for messages. Defaults to `[project.name]`. */
  projectNames?: readonly string[];
}): DeviceEntry[] {
  const { project, availability, holderOf, pinned } = options;
  const projectNames = options.projectNames ?? [project.name];
  const holderOfEntry = (entry: DeviceEntry) =>
    leaseKeysFor(project.kind, entry, availability.get(entry.udid))
      .map(holderOf)
      .find((holder) => holder !== undefined);

  if (pinned !== undefined) {
    const entry = matchPinnedDevice(pinned, project.pool, availability, project.name);
    const status = availability.get(entry.udid);
    // Busy first: a device another run is booting or using often looks offline too.
    const holder = holderOfEntry(entry);
    if (holder) {
      throw new DeviceSelectionError(
        `--device "${pinned}": ${describeEntry(entry, status)} is in use by ${holder.description}.`,
        !holder.sameRun,
      );
    }
    if (!status?.usable) {
      throw new DeviceSelectionError(
        `--device "${pinned}": ${describeEntry(entry, status)} is not available: ` +
          `${status?.reason ?? 'unknown state'}.`,
      );
    }
    return [entry];
  }

  const selected: DeviceEntry[] = [];
  const problems: string[] = [];
  let busy = false;
  for (const entry of project.pool) {
    const status = availability.get(entry.udid);
    const holder = holderOfEntry(entry);
    if (holder) {
      // Only a device another run holds is worth waiting for; this run never releases its own.
      busy ||= !holder.sameRun;
      problems.push(`  - ${describeEntry(entry, status)}: in use by ${holder.description}`);
    } else if (!status?.usable) {
      problems.push(`  - ${describeEntry(entry, status)}: ${status?.reason ?? 'unknown state'}`);
    } else if (selected.length < project.count) {
      selected.push(entry);
    }
  }
  if (selected.length < project.count) {
    const subject = describeProjects(projectNames);
    throw new DeviceSelectionError(
      `${capitalize(subject)} ${projectNames.length === 1 ? 'needs' : 'need'} ` +
        `${project.count} device(s) but only ${selected.length} ` +
        `of ${project.pool.length} in the pool can be used:\n${problems.join('\n')}\n` +
        'Free a device, add entries to `device.devices`, lower `workers`' +
        (busy ? ', or wait for one with `--wait-for-device <seconds>`.' : '.'),
      busy,
    );
  }
  return selected;
}

/** The leases one `appwright test` run holds. */
export class RunLeases {
  private released = false;

  constructor(
    readonly byProject: Record<string, LeasedDevice[]>,
    readonly keys: string[],
    private readonly store: LeaseStore,
  ) {}

  /** Releases every lease of this run. Idempotent and never throws. */
  release() {
    if (this.released) {
      return;
    }
    this.released = true;
    try {
      this.store.release(this.keys);
    } catch (error: any) {
      logger.error(`Failed to release device leases: ${error?.message ?? error}`);
    }
  }

  toEnv(): string {
    return JSON.stringify(this.byProject);
  }
}

/** Selected projects that draw from the same device pool, and so share one set of leases. */
type PoolGroup = {
  projects: PoolProject[];
  /** The first project's pool and kind, with the largest `count` of the group. */
  pool: PoolProject;
};

/**
 * Groups projects whose pools list the same devices (same kind, same udids in any order).
 *
 * Playwright's worker slots (`parallelIndex`) span the whole run, not one project: two workers
 * running at the same time never share a slot, whatever their projects. So projects that share a
 * pool can share the run's devices too, slot by slot, exactly as they did before leases existed.
 * Projects with overlapping but different pools can't: slot 0 of one and slot 1 of the other might
 * pick the same device and run at once, so they lease separately and never share a device.
 * Projects without a pool (legacy auto-pick) each get their own group.
 */
export function groupByPool(projects: readonly PoolProject[]): PoolGroup[] {
  const groups = new Map<string, PoolGroup>();
  projects.forEach((project, index) => {
    const key =
      project.pool.length === 0
        ? `legacy:${index}`
        : `${project.kind}:${project.pool
            .map((entry) => entry.udid)
            .sort()
            .join('\n')}`;
    const group = groups.get(key);
    if (!group) {
      groups.set(key, { projects: [project], pool: { ...project } });
    } else {
      group.projects.push(project);
      group.pool.count = Math.max(group.pool.count, project.count);
    }
  });
  return [...groups.values()];
}

/**
 * Leases devices and port slots for every selected local project, all or nothing, before anything
 * boots. Projects that share a pool share its leases (see {@link groupByPool}). With `pinned`, the
 * selected projects (which must share one pool) get exactly that device. Retries while every
 * failure is a device another run holds and `waitSeconds` has not run out.
 */
export async function leaseRunDevices(
  projects: PoolProject[],
  options: {
    runName: string;
    workers: number;
    pinned?: string;
    waitSeconds?: number;
    store?: LeaseStore;
    probe?: (kind: DeviceKind, entries: DeviceEntry[]) => Promise<Map<string, Availability>>;
    portInUse?: (port: number) => Promise<boolean>;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<RunLeases> {
  const store = options.store ?? new LeaseStore();
  const probe = options.probe ?? probeAvailability;
  const sleep = options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const { pinned } = options;
  const groups = groupByPool(projects);

  if (pinned !== undefined) {
    const withoutPool = projects.filter((project) => project.pool.length === 0);
    if (withoutPool.length > 0) {
      throw new DeviceSelectionError(
        `--device needs a device pool, but ${describeProjects(
          withoutPool.map((project) => project.name),
        )} configures no \`device.udid\` or \`device.devices\`.`,
      );
    }
    if (groups.length !== 1) {
      throw new DeviceSelectionError(
        `--device pins one device, but the selected local projects use ${groups.length} ` +
          `different device pools (${groups
            .map((group) => group.projects.map((project) => project.name).join(' + '))
            .join('; ')}). Select projects that share one pool with --project.`,
      );
    }
    if (options.workers > 1) {
      throw new DeviceSelectionError(
        `--device pins the run to one device, but \`workers\` is ${options.workers}. ` +
          'Drop --workers (appwright then runs one worker) or pass --workers 1.',
      );
    }
  }

  for (const project of projects) {
    if (project.pool.length === 0) {
      logger.warn(
        `Project "${project.name}" configures no \`device.udid\` or \`device.devices\`, so the ` +
          'device is picked automatically and cannot be reserved. Two concurrent runs of it may ' +
          'drive the same device; configure a device pool to run concurrently.',
      );
    }
  }

  const deadline = Date.now() + Math.max(0, options.waitSeconds ?? 0) * 1000;
  let announcedWait = false;
  for (;;) {
    const availability = new Map<PoolGroup, Map<string, Availability>>();
    for (const group of groups) {
      availability.set(group, await probe(group.pool.kind, group.pool.pool));
    }
    const busyPortSlots = await findBusyPortSlots(options.portInUse);
    try {
      return acquire(store, groups, availability, busyPortSlots, options.runName, pinned);
    } catch (error) {
      if (!(error instanceof DeviceSelectionError) || !error.retriable || Date.now() >= deadline) {
        throw error;
      }
      if (!announcedWait) {
        logger.log(
          `${error.message.split('\n')[0]} Waiting up to ` +
            `${Math.ceil((deadline - Date.now()) / 1000)} s for it to be released...`,
        );
        announcedWait = true;
      }
      await sleep(Math.min(WAIT_POLL_MS, Math.max(1, deadline - Date.now())));
    }
  }
}

function acquire(
  store: LeaseStore,
  groups: PoolGroup[],
  availability: Map<PoolGroup, Map<string, Availability>>,
  busyPortSlots: Set<number>,
  runName: string,
  pinned: string | undefined,
): RunLeases {
  return store.withMutex(() => {
    const takenBy = new Map<string, string>();
    const holderOf = (key: string): LeaseHolder | undefined => {
      const ours = takenBy.get(key);
      if (ours) {
        return { description: ours, sameRun: true };
      }
      const record: LeaseRecord | undefined = store.read(key);
      return record ? { description: describeHolder(record), sameRun: false } : undefined;
    };
    const nextPortSlot = (): number => {
      for (let slot = 0; slot < MAX_PORT_SLOTS; slot++) {
        const key = portSlotLeaseKey(slot);
        if (!busyPortSlots.has(slot) && !takenBy.has(key) && !store.read(key)) {
          return slot;
        }
      }
      throw new DeviceSelectionError(
        `All ${MAX_PORT_SLOTS} Appium port slots on this host are leased by other runs or ` +
          'have ports another program listens on.',
        true,
      );
    };

    const plan: Array<{ projects: string; keys: string[] }> = [];
    const byProject: Record<string, LeasedDevice[]> = {};
    for (const group of groups) {
      const { pool } = group;
      const names = group.projects.map((project) => project.name);
      const groupAvailability = availability.get(group)!;
      const leased: LeasedDevice[] = [];
      const keys: string[] = [];
      const take = (taken: string[]) => {
        for (const key of taken) {
          takenBy.set(key, `${describeProjects(names)} of this run`);
        }
        keys.push(...taken);
      };

      if (pool.pool.length === 0) {
        const portSlot = nextPortSlot();
        take([portSlotLeaseKey(portSlot)]);
        leased.push({ portSlot });
      } else {
        const entries = planSelection({
          project: pool,
          availability: groupAvailability,
          holderOf,
          pinned,
          projectNames: names,
        });
        for (const entry of entries) {
          const status = groupAvailability.get(entry.udid);
          take(leaseKeysFor(pool.kind, entry, status));
          const portSlot = nextPortSlot();
          take([portSlotLeaseKey(portSlot)]);
          leased.push({
            udid: entry.udid,
            ...((status?.avd ?? entry.avd) && { avd: status?.avd ?? entry.avd }),
            ...((entry.name ?? status?.name) && { name: entry.name ?? status?.name }),
            portSlot,
          });
        }
      }
      // Every project of the group drives the same devices; slot n is never busy in two at once.
      for (const name of names) {
        byProject[name] = leased;
      }
      plan.push({ projects: names.join(', '), keys });
    }

    // Write through `tryAcquire`, which re-checks every key under the (re-entrant) mutex. The plan
    // above was made under the same mutex, so this cannot fail unless the plan itself is wrong;
    // if it does, undo what was written so the run holds nothing.
    const startedAt = new Date().toISOString();
    const written: string[] = [];
    for (const { projects, keys } of plan) {
      const owner: LeaseOwner = {
        pid: process.pid,
        runName,
        project: projects,
        cwd: process.cwd(),
        startedAt,
      };
      const result = store.tryAcquire(keys, owner);
      if (!result.ok) {
        store.release(written);
        throw new DeviceSelectionError(
          `Could not lease ${result.held.map((record) => record.key).join(', ')}: held by ` +
            `${result.held.map(describeHolder).join('; ')}.`,
          true,
        );
      }
      written.push(...keys);
    }
    for (const group of groups) {
      const devices = byProject[group.projects[0]!.name]!;
      const described = devices.map((device) =>
        device.udid
          ? `${device.udid}${device.name ? ` (${device.name})` : ''} [port slot ${device.portSlot}]`
          : `auto-picked device [port slot ${device.portSlot}]`,
      );
      const subject = describeProjects(group.projects.map((project) => project.name));
      logger.log(`${capitalize(subject)} leased ${described.join(', ')}.`);
    }
    return new RunLeases(byProject, written, store);
  });
}

/** How long a signal handler waits for `shutdown` before releasing the leases and exiting anyway. */
export const SIGNAL_SHUTDOWN_TIMEOUT_MS = 30_000;

/**
 * Releases the run's leases however the process ends: on `exit`, and on SIGINT/SIGTERM/SIGHUP when
 * nothing else handles the signal (Playwright handles SIGINT itself and runs global teardown, which
 * releases them after shutting devices down; `exit` stays as the backstop). Returns an uninstaller.
 *
 * On a signal it handles, it first runs `shutdown` (stop Appium, shut down the emulators this run
 * booted), for at most `shutdownTimeoutMs`, so nothing this run started outlives it with no owner.
 * A second signal while that runs is ignored; `kill -9` skips everything and leaves stale leases
 * for the next run to reclaim.
 */
export function releaseOnExit(
  leases: RunLeases,
  options: {
    shutdown?: () => Promise<void>;
    shutdownTimeoutMs?: number;
    exit?: (code: number) => void;
  } = {},
): () => void {
  const {
    shutdown,
    shutdownTimeoutMs = SIGNAL_SHUTDOWN_TIMEOUT_MS,
    exit = (code: number) => process.exit(code),
  } = options;
  const onExit = () => leases.release();
  const signals: Array<[NodeJS.Signals, number]> = [
    ['SIGINT', 130],
    ['SIGTERM', 143],
    ['SIGHUP', 129],
  ];
  let exiting = false;
  const handlers = signals.map(([signal, code]) => {
    const handler = async () => {
      if (exiting || process.listenerCount(signal) !== 1) {
        return;
      }
      exiting = true;
      if (shutdown) {
        logger.log(`Received ${signal}; stopping Appium and devices this run booted...`);
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          shutdown().catch((error: any) =>
            logger.error(`Shutdown after ${signal} failed: ${error?.message ?? error}`),
          ),
          new Promise<void>((resolve) => {
            timer = setTimeout(() => {
              logger.error(
                `Shutdown after ${signal} did not finish within ${shutdownTimeoutMs / 1000} s; ` +
                  'exiting anyway.',
              );
              resolve();
            }, shutdownTimeoutMs);
          }),
        ]);
        clearTimeout(timer);
      }
      leases.release();
      exit(code);
    };
    process.on(signal, handler);
    return [signal, handler] as const;
  });
  process.on('exit', onExit);
  return () => {
    process.off('exit', onExit);
    for (const [signal, handler] of handlers) {
      process.off(signal, handler);
    }
  };
}

/** Reads the leases globalSetup published for the workers. */
export function readLeasedDevices(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, LeasedDevice[]> {
  const raw = env[LEASED_DEVICES_ENV];
  if (!raw) {
    throw new Error(
      `Device leases not found in ${LEASED_DEVICES_ENV}. Is the Appwright globalSetup running? ` +
        'Make sure the config is created with `defineConfig` from appwright.',
    );
  }
  return JSON.parse(raw) as Record<string, LeasedDevice[]>;
}

/**
 * The device worker slot `slot` (Playwright `parallelIndex`) of `projectName` drives. A
 * replacement worker started after a failure keeps its `parallelIndex`, so it gets the same device.
 */
export function getLeasedDeviceForSlot(
  projectName: string,
  slot: number,
  env: NodeJS.ProcessEnv = process.env,
): LeasedDevice {
  if (!Number.isInteger(slot) || slot < 0) {
    throw new Error(`Worker slot must be a non-negative integer, got ${slot}.`);
  }
  const leased = readLeasedDevices(env)[projectName];
  if (!leased) {
    throw new Error(`No devices were leased for project "${projectName}" in globalSetup.`);
  }
  const device = leased[slot];
  if (device) {
    return device;
  }
  if (leased.length === 1 && !leased[0]!.udid) {
    throw new Error(
      `Worker slot ${slot} has no device. Running more than one worker requires listing the ` +
        'devices in the config, e.g. `device: { devices: [{ udid: "..." }, { udid: "..." }] }`, ' +
        'or set `workers: 1`.',
    );
  }
  throw new Error(
    `Worker slot ${slot} has no device: this run leased ${leased.length} device(s) for project ` +
      `"${projectName}". Add entries to \`device.devices\` or lower \`workers\`.`,
  );
}
