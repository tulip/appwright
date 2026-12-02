import { ChildProcess, spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';

import { Availability, DeviceKind } from '../providers/availability';
import {
  DeviceSelectionError,
  getLeasedDeviceForSlot,
  LEASED_DEVICES_ENV,
  leaseRunDevices,
  matchPinnedDevice,
  PoolProject,
  releaseOnExit,
} from '../providers/device-pool';
import { avdLeaseKey, deviceLeaseKey, LeaseStore, portSlotLeaseKey } from '../providers/leases';
import { DeviceEntry } from '../types';

const online = (name?: string, avd?: string): Availability => ({
  usable: true,
  state: 'online',
  ...(name && { name }),
  ...(avd && { avd }),
});
const bootable = (name?: string, avd?: string): Availability => ({
  usable: true,
  state: 'bootable',
  ...(name && { name }),
  ...(avd && { avd }),
});
const unavailable = (reason: string): Availability => ({
  usable: false,
  state: 'unavailable',
  reason,
});

let dir: string;
let store: LeaseStore;
const children: ChildProcess[] = [];

/** Leases `keys` for a live process other than this one, standing in for a concurrent run. */
function heldByOtherRun(keys: string[], runName = 'other-run') {
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)']);
  children.push(child);
  const result = store.tryAcquire(keys, {
    pid: child.pid!,
    runName,
    project: 'android',
    cwd: '/elsewhere',
    startedAt: new Date().toISOString(),
  });
  expect(result.ok).toBe(true);
  return child;
}

function project(overrides: Partial<PoolProject> & { pool: DeviceEntry[] }): PoolProject {
  return { name: 'android', kind: 'android-emulator', count: 1, ...overrides };
}

function probeFrom(statuses: Record<string, Availability>) {
  return async (_kind: DeviceKind, entries: DeviceEntry[]) =>
    new Map(entries.map((entry) => [entry.udid, statuses[entry.udid] ?? unavailable('unknown')]));
}

const noPortInUse = async () => false;

const twoEmulators: DeviceEntry[] = [
  { udid: 'emulator-5554', avd: 'Pixel_A' },
  { udid: 'emulator-5556', avd: 'Pixel_B' },
];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'appwright-pool-test-'));
  store = new LeaseStore(dir);
});

afterEach(() => {
  for (const child of children.splice(0)) {
    child.kill('SIGKILL');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('leaseRunDevices without --device', () => {
  test('takes the first free device, its AVD and a port slot', async () => {
    const leases = await leaseRunDevices([project({ pool: twoEmulators })], {
      runName: 'run-a',
      workers: 1,
      store,
      portInUse: noPortInUse,
      probe: probeFrom({
        'emulator-5554': bootable('Pixel_A', 'Pixel_A'),
        'emulator-5556': bootable('Pixel_B', 'Pixel_B'),
      }),
    });
    expect(leases.byProject.android).toEqual([
      { udid: 'emulator-5554', avd: 'Pixel_A', name: 'Pixel_A', portSlot: 0 },
    ]);
    expect(leases.keys.sort()).toEqual(
      [deviceLeaseKey('emulator-5554'), avdLeaseKey('Pixel_A'), portSlotLeaseKey(0)].sort(),
    );
    expect(store.read(deviceLeaseKey('emulator-5554'))).toMatchObject({
      pid: process.pid,
      runName: 'run-a',
      project: 'android',
    });

    leases.release();
    expect(store.list()).toEqual([]);
  });

  test('skips a device another run holds and does not reuse its port slot', async () => {
    heldByOtherRun([deviceLeaseKey('emulator-5554'), avdLeaseKey('Pixel_A'), portSlotLeaseKey(0)]);
    const leases = await leaseRunDevices([project({ pool: twoEmulators })], {
      runName: 'run-b',
      workers: 1,
      store,
      portInUse: noPortInUse,
      probe: probeFrom({
        'emulator-5554': online('Pixel_A', 'Pixel_A'),
        'emulator-5556': bootable('Pixel_B', 'Pixel_B'),
      }),
    });
    expect(leases.byProject.android).toMatchObject([{ udid: 'emulator-5556', portSlot: 1 }]);
  });

  test('a busy AVD makes its entry busy even under another udid', async () => {
    heldByOtherRun([deviceLeaseKey('emulator-5580'), avdLeaseKey('Pixel_A')]);
    const leases = await leaseRunDevices([project({ pool: twoEmulators })], {
      runName: 'run-b',
      workers: 1,
      store,
      portInUse: noPortInUse,
      probe: probeFrom({
        'emulator-5554': bootable('Pixel_A', 'Pixel_A'),
        'emulator-5556': bootable('Pixel_B', 'Pixel_B'),
      }),
    });
    expect(leases.byProject.android![0]!.udid).toBe('emulator-5556');
  });

  test('two runs in a row get different devices and port slots', async () => {
    const probe = probeFrom({
      'emulator-5554': online('Pixel_A', 'Pixel_A'),
      'emulator-5556': online('Pixel_B', 'Pixel_B'),
    });
    const first = await leaseRunDevices([project({ pool: twoEmulators })], {
      runName: 'a',
      workers: 1,
      store,
      portInUse: noPortInUse,
      probe,
    });
    // A second run in the same process would count as the same owner, so hand the first run's
    // leases to another live pid.
    const keys = first.keys;
    first.release();
    heldByOtherRun(keys, 'a');
    const second = await leaseRunDevices([project({ pool: twoEmulators })], {
      runName: 'b',
      workers: 1,
      store,
      portInUse: noPortInUse,
      probe,
    });
    expect(first.byProject.android![0]).toMatchObject({ udid: 'emulator-5554', portSlot: 0 });
    expect(second.byProject.android![0]).toMatchObject({ udid: 'emulator-5556', portSlot: 1 });
  });

  test('leases one device per worker', async () => {
    const leases = await leaseRunDevices([project({ pool: twoEmulators, count: 2 })], {
      runName: 'a',
      workers: 2,
      store,
      portInUse: noPortInUse,
      probe: probeFrom({ 'emulator-5554': online(), 'emulator-5556': online() }),
    });
    expect(leases.byProject.android!.map((device) => [device.udid, device.portSlot])).toEqual([
      ['emulator-5554', 0],
      ['emulator-5556', 1],
    ]);
  });

  test('a busy pool fails fast and says who holds each device', async () => {
    heldByOtherRun([deviceLeaseKey('emulator-5554')], 'nightly');
    const error = await leaseRunDevices([project({ pool: twoEmulators })], {
      runName: 'b',
      workers: 1,
      store,
      portInUse: noPortInUse,
      probe: probeFrom({
        'emulator-5554': online(),
        'emulator-5556': unavailable('not running, and AVD "Pixel_B" is not installed'),
      }),
    }).catch((e) => e);
    expect(error).toBeInstanceOf(DeviceSelectionError);
    expect(error.retriable).toBe(true);
    expect(error.message).toContain('needs 1 device(s) but only 0 of 2');
    expect(error.message).toContain('emulator-5554');
    expect(error.message).toContain('run "nightly"');
    expect(error.message).toContain('AVD "Pixel_B" is not installed');
    expect(error.message).toContain('--wait-for-device');
    expect(store.list().map((lease) => lease.runName)).toEqual(['nightly']);
  });

  test('a pool that is only unavailable is not worth waiting for', async () => {
    const error = await leaseRunDevices([project({ pool: twoEmulators })], {
      runName: 'b',
      workers: 1,
      waitSeconds: 60,
      store,
      portInUse: noPortInUse,
      probe: probeFrom({}),
      sleep: async () => {
        throw new Error('should not wait');
      },
    }).catch((e) => e);
    expect(error.retriable).toBe(false);
    expect(error.message).not.toContain('--wait-for-device');
  });

  test('--wait-for-device retries until the holder releases the device', async () => {
    const holder = heldByOtherRun([deviceLeaseKey('emulator-5554')]);
    let sleeps = 0;
    const leases = await leaseRunDevices([project({ pool: [twoEmulators[0]!] })], {
      runName: 'b',
      workers: 1,
      waitSeconds: 60,
      store,
      portInUse: noPortInUse,
      probe: probeFrom({ 'emulator-5554': online() }),
      sleep: async () => {
        sleeps++;
        holder.kill('SIGKILL');
        await new Promise((resolve) => holder.once('exit', resolve));
      },
    });
    expect(sleeps).toBe(1);
    expect(leases.byProject.android![0]!.udid).toBe('emulator-5554');
  });

  test('all or nothing: when one project fails, the other leases nothing', async () => {
    const error = await leaseRunDevices(
      [
        project({ pool: twoEmulators }),
        project({ name: 'ios', kind: 'ios-simulator', pool: [{ udid: 'SIM-1' }] }),
      ],
      {
        runName: 'a',
        workers: 1,
        store,
        portInUse: noPortInUse,
        probe: probeFrom({ 'emulator-5554': online(), 'SIM-1': unavailable('no simulator') }),
      },
    ).catch((e) => e);
    expect(error).toBeInstanceOf(DeviceSelectionError);
    expect(store.list()).toEqual([]);
  });

  test("projects that share a pool share the run's devices and port slots, slot by slot", async () => {
    // Playwright's worker slots span the run, so slot n of `one` and of `two` never run at once.
    const pool = [{ udid: 'first' }, { udid: 'second' }];
    let probes = 0;
    const leases = await leaseRunDevices(
      [
        project({ name: 'one', kind: 'android-device', pool, count: 2 }),
        // Same devices listed in another order still count as the same pool.
        project({ name: 'two', kind: 'android-device', pool: [...pool].reverse(), count: 2 }),
      ],
      {
        runName: 'a',
        workers: 2,
        store,
        portInUse: noPortInUse,
        probe: async (kind, entries) => {
          probes++;
          return probeFrom({ first: online(), second: online() })(kind, entries);
        },
      },
    );
    const expected = [
      { udid: 'first', portSlot: 0 },
      { udid: 'second', portSlot: 1 },
    ];
    expect(leases.byProject.one).toEqual(expected);
    expect(leases.byProject.two).toEqual(expected);
    expect(probes).toBe(1);
    expect(leases.keys.sort()).toEqual(
      [
        deviceLeaseKey('first'),
        deviceLeaseKey('second'),
        portSlotLeaseKey(0),
        portSlotLeaseKey(1),
      ].sort(),
    );
    expect(store.read(deviceLeaseKey('first'))?.project).toBe('one, two');
  });

  test('projects with overlapping but different pools never share a device', async () => {
    const leases = await leaseRunDevices(
      [
        project({ name: 'one', kind: 'android-device', pool: [{ udid: 'shared' }] }),
        project({
          name: 'two',
          kind: 'android-device',
          pool: [{ udid: 'shared' }, { udid: 'second' }],
        }),
      ],
      {
        runName: 'a',
        workers: 1,
        store,
        portInUse: noPortInUse,
        probe: probeFrom({ shared: online(), second: online() }),
      },
    );
    expect(leases.byProject.one![0]!.udid).toBe('shared');
    expect(leases.byProject.two![0]!.udid).toBe('second');
    expect(leases.byProject.one![0]!.portSlot).not.toBe(leases.byProject.two![0]!.portSlot);
  });

  test('a device only this run holds is not worth waiting for', async () => {
    const error = await leaseRunDevices(
      [
        project({ name: 'one', kind: 'android-device', pool: [{ udid: 'shared' }] }),
        project({
          name: 'two',
          kind: 'android-device',
          pool: [{ udid: 'shared' }, { udid: 'gone' }],
        }),
      ],
      {
        runName: 'a',
        workers: 1,
        waitSeconds: 60,
        store,
        portInUse: noPortInUse,
        probe: probeFrom({ shared: online(), gone: unavailable('not connected') }),
        sleep: async () => {
          throw new Error('should not wait');
        },
      },
    ).catch((e) => e);
    expect(error).toBeInstanceOf(DeviceSelectionError);
    expect(error.retriable).toBe(false);
    expect(error.message).toContain('in use by project "one" of this run');
    expect(error.message).not.toContain('--wait-for-device');
    expect(store.list()).toEqual([]);
  });

  test('skips port slots whose ports another program already listens on', async () => {
    const taken = new Set([8100, 9101]);
    const leases = await leaseRunDevices([project({ kind: 'android-device', pool: [] })], {
      runName: 'a',
      workers: 1,
      store,
      probe: probeFrom({}),
      portInUse: async (port) => taken.has(port),
    });
    expect(leases.byProject.android).toEqual([{ portSlot: 2 }]);
  });

  test('a legacy config without a pool still leases a port slot', async () => {
    const leases = await leaseRunDevices([project({ kind: 'android-device', pool: [] })], {
      runName: 'a',
      workers: 1,
      store,
      portInUse: noPortInUse,
      probe: probeFrom({}),
    });
    expect(leases.byProject.android).toEqual([{ portSlot: 0 }]);
  });
});

describe('leaseRunDevices with --device', () => {
  const pool: DeviceEntry[] = [
    { udid: 'emulator-5554', avd: 'Pixel_A' },
    { udid: 'emulator-5556', avd: 'Pixel_B', name: 'big phone' },
  ];
  const probe = probeFrom({
    'emulator-5554': online('Pixel_A', 'Pixel_A'),
    'emulator-5556': bootable('Pixel_B', 'Pixel_B'),
  });

  test('pins the run to the device named by udid', async () => {
    const leases = await leaseRunDevices([project({ pool })], {
      runName: 'a',
      workers: 1,
      pinned: 'emulator-5556',
      store,
      portInUse: noPortInUse,
      probe,
    });
    expect(leases.byProject.android!.map((device) => device.udid)).toEqual(['emulator-5556']);
  });

  test('matches the configured name, the AVD, case and _ vs space', async () => {
    for (const pinned of ['big phone', 'BIG_PHONE', 'pixel b']) {
      const leases = await leaseRunDevices([project({ pool })], {
        runName: 'a',
        workers: 1,
        pinned,
        store,
        portInUse: noPortInUse,
        probe,
      });
      expect(leases.byProject.android![0]!.udid).toBe('emulator-5556');
      leases.release();
    }
  });

  test('a device not in the pool fails and lists the pool', async () => {
    const error = await leaseRunDevices([project({ pool })], {
      runName: 'a',
      workers: 1,
      pinned: 'emulator-5560',
      store,
      portInUse: noPortInUse,
      probe,
    }).catch((e) => e);
    expect(error).toBeInstanceOf(DeviceSelectionError);
    expect(error.message).toContain('not in the device pool of project "android"');
    expect(error.message).toContain('emulator-5556 (big phone)');
    expect(store.list()).toEqual([]);
  });

  test('an unavailable device fails with the platform reason, even with a wait', async () => {
    const error = await leaseRunDevices([project({ kind: 'android-device', pool })], {
      runName: 'a',
      workers: 1,
      pinned: 'emulator-5554',
      waitSeconds: 60,
      store,
      portInUse: noPortInUse,
      probe: probeFrom({
        'emulator-5554': unavailable('unauthorized: accept the USB debugging prompt'),
      }),
    }).catch((e) => e);
    expect(error.message).toContain('is not available: unauthorized');
    expect(error.retriable).toBe(false);
  });

  test('a held device is reported as busy even while it looks offline (still booting)', async () => {
    heldByOtherRun([deviceLeaseKey('emulator-5554')], 'nightly');
    const error = await leaseRunDevices([project({ pool })], {
      runName: 'a',
      workers: 1,
      pinned: 'emulator-5554',
      store,
      portInUse: noPortInUse,
      probe: probeFrom({ 'emulator-5554': unavailable('adb reports it as "offline"') }),
    }).catch((e) => e);
    expect(error.message).toContain('is in use by run "nightly"');
    expect(error.retriable).toBe(true);
  });

  test('a device another run holds fails without falling back to a free one', async () => {
    heldByOtherRun([deviceLeaseKey('emulator-5554')], 'nightly');
    const error = await leaseRunDevices([project({ pool })], {
      runName: 'a',
      workers: 1,
      pinned: 'emulator-5554',
      store,
      portInUse: noPortInUse,
      probe,
    }).catch((e) => e);
    expect(error.message).toContain('is in use by run "nightly"');
    expect(error.retriable).toBe(true);
    expect(store.read(deviceLeaseKey('emulator-5556'))).toBeUndefined();
  });

  test('more than one worker, more than one project, or no pool are rejected up front', async () => {
    const probeNever = async () => {
      throw new Error('should fail before probing');
    };
    await expect(
      leaseRunDevices([project({ pool })], {
        runName: 'a',
        workers: 2,
        pinned: 'emulator-5554',
        store,
        portInUse: noPortInUse,
        probe: probeNever,
      }),
    ).rejects.toThrow(/pass --workers 1/);
    await expect(
      leaseRunDevices(
        [project({ pool }), project({ name: 'ios', kind: 'ios-simulator', pool: [{ udid: 'S' }] })],
        {
          runName: 'a',
          workers: 1,
          pinned: 'emulator-5554',
          store,
          portInUse: noPortInUse,
          probe: probeNever,
        },
      ),
    ).rejects.toThrow(/use 2 different device pools \(android; ios\)/);
    await expect(
      leaseRunDevices([project({ pool: [] })], {
        runName: 'a',
        workers: 1,
        pinned: 'emulator-5554',
        store,
        portInUse: noPortInUse,
        probe: probeNever,
      }),
    ).rejects.toThrow(/needs a device pool/);
  });

  test('projects that share one pool can be pinned together and drive the same device', async () => {
    const leases = await leaseRunDevices(
      [project({ pool }), project({ name: 'android-webview', pool })],
      {
        runName: 'a',
        workers: 1,
        pinned: 'big phone',
        store,
        portInUse: noPortInUse,
        probe,
      },
    );
    expect(leases.byProject.android).toEqual(leases.byProject['android-webview']);
    expect(leases.byProject.android!.map((device) => device.udid)).toEqual(['emulator-5556']);
  });
});

describe('releaseOnExit', () => {
  // The handler only acts when it is the signal's sole listener (Playwright owns SIGINT).
  const sighupFree = process.listenerCount('SIGHUP') === 0;

  async function leased() {
    return leaseRunDevices([project({ kind: 'android-device', pool: [{ udid: 'd' }] })], {
      runName: 'a',
      workers: 1,
      store,
      portInUse: noPortInUse,
      probe: probeFrom({ d: online() }),
    });
  }

  test.runIf(sighupFree)('on a signal, shuts down first, then releases, then exits', async () => {
    const leases = await leased();
    const events: string[] = [];
    let exited!: () => void;
    const done = new Promise<void>((resolve) => (exited = resolve));
    const uninstall = releaseOnExit(leases, {
      shutdown: async () => {
        events.push(`shutdown, lease held: ${!!store.read(deviceLeaseKey('d'))}`);
      },
      exit: (code) => {
        events.push(`exit ${code}, lease held: ${!!store.read(deviceLeaseKey('d'))}`);
        exited();
      },
    });
    try {
      process.emit('SIGHUP');
      await done;
    } finally {
      uninstall();
    }
    expect(events).toEqual(['shutdown, lease held: true', 'exit 129, lease held: false']);
  });

  test.runIf(sighupFree)('a shutdown that hangs is cut off and the run still exits', async () => {
    const leases = await leased();
    let exitCode: number | undefined;
    let exited!: () => void;
    const done = new Promise<void>((resolve) => (exited = resolve));
    const uninstall = releaseOnExit(leases, {
      shutdown: () => new Promise(() => {}),
      shutdownTimeoutMs: 20,
      exit: (code) => {
        exitCode = code;
        exited();
      },
    });
    try {
      process.emit('SIGHUP');
      await done;
    } finally {
      uninstall();
    }
    expect(exitCode).toBe(129);
    expect(store.read(deviceLeaseKey('d'))).toBeUndefined();
  });
});

describe('matchPinnedDevice', () => {
  test('a name matching two entries is ambiguous', () => {
    const pool = [{ udid: 'A' }, { udid: 'B' }];
    const availability = new Map([
      ['A', online('iPhone 17 Pro')],
      ['B', online('iPhone 17 Pro')],
    ]);
    expect(() => matchPinnedDevice('iPhone 17 Pro', pool, availability, 'ios')).toThrow(
      /matches 2 devices.*A, B.*Pass the udid/,
    );
  });

  test('matches the name the platform reports', () => {
    const pool = [{ udid: 'A' }, { udid: 'B' }];
    const availability = new Map([
      ['A', online('iPhone 17')],
      ['B', online('Tulip’s iPad')],
    ]);
    expect(matchPinnedDevice('tulip’s ipad', pool, availability, 'ios').udid).toBe('B');
  });

  test('an exact udid wins over a name', () => {
    const pool = [{ udid: 'A', name: 'B' }, { udid: 'B' }];
    expect(matchPinnedDevice('B', pool, new Map(), 'ios').udid).toBe('B');
  });
});

describe('getLeasedDeviceForSlot', () => {
  const env = {
    [LEASED_DEVICES_ENV]: JSON.stringify({
      android: [
        { udid: 'emulator-5556', portSlot: 3 },
        { udid: 'emulator-5554', portSlot: 4 },
      ],
      legacy: [{ portSlot: 0 }],
    }),
  };

  test('maps worker slot n to the n-th leased device, not the n-th pool entry', () => {
    expect(getLeasedDeviceForSlot('android', 0, env)).toEqual({
      udid: 'emulator-5556',
      portSlot: 3,
    });
    expect(getLeasedDeviceForSlot('android', 1, env)).toEqual({
      udid: 'emulator-5554',
      portSlot: 4,
    });
  });

  test('a slot beyond the leased devices throws', () => {
    expect(() => getLeasedDeviceForSlot('android', 2, env)).toThrow(/leased 2 device\(s\)/);
  });

  test('legacy: slot 0 has no udid, slot 1 points at `devices`', () => {
    expect(getLeasedDeviceForSlot('legacy', 0, env)).toEqual({ portSlot: 0 });
    expect(() => getLeasedDeviceForSlot('legacy', 1, env)).toThrow(/requires listing the devices/);
  });

  test('missing leases or an unknown project throw', () => {
    expect(() => getLeasedDeviceForSlot('android', 0, {})).toThrow(/globalSetup running/);
    expect(() => getLeasedDeviceForSlot('ios', 0, env)).toThrow(/No devices were leased/);
    expect(() => getLeasedDeviceForSlot('android', -1, env)).toThrow(/non-negative/);
  });
});
