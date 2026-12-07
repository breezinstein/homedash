import test from 'node:test';
import assert from 'node:assert/strict';
import {
  GLANCES_API_MAJORS,
  glancesApiPath,
  glancesProbeOrder,
  asGlancesList,
  glancesVersion,
  parseGlancesUptime,
  pickRootFs,
  pickHostTemp,
  glancesNetworkRates,
  normalizeGlancesAll,
} from './glances.js';

const NOW_MS = 1_800_000_000_000; // fixed clock: 2027-01-15T08:00:00Z

const v4 = {
  version: '4.3.3',
  cpu: { total: 12.34, cpucore: 8 },
  core: { log: 8 },
  quicklook: { cpu_name: 'Test CPU' },
  mem: { total: 16_000_000_000, used: 8_000_000_000, free: 8_000_000_000, percent: 50 },
  load: { min1: 0.5, min5: 0.4, min15: 0.3 },
  fs: [{ device_name: '/dev/sda1', mnt_point: '/', size: 1000, used: 400, free: 600, percent: 40 }],
  network: [
    { interface_name: 'eth0', bytes_recv: 900, bytes_sent: 450, bytes_recv_rate_per_sec: 300, bytes_sent_rate_per_sec: 150 },
    { interface_name: 'lo', bytes_recv: 5000, bytes_sent: 5000, bytes_recv_rate_per_sec: 5000, bytes_sent_rate_per_sec: 5000 },
  ],
  sensors: [{ label: 'Composite', unit: 'C', value: 55, warning: 85, critical: 90, type: 'temperature_core' }],
  uptime: '1 day, 1:00:00',
  system: { hostname: 'test', os_name: 'Linux', platform: 'linux', os_version: '6.1', linux_distro: 'Debian', hr_name: 'Debian 12' },
  containers: [
    { name: 'web', image: ['nginx:latest'], status: 'running', cpu_percent: 1.2, memory_usage: 1000, memory_limit: 2000, uptime: 'Up 2 hours', engine: 'docker' },
  ],
};

const v5 = {
  version: { version: '5.0.0' },
  cpu: { total: 12.34, cpucore: 8 },
  core: { log: 8 },
  quicklook: { cpu_name: 'Test CPU' },
  mem: { total: 16_000_000_000, used: 8_000_000_000, free: 8_000_000_000, percent: 50 },
  load: { min1: 0.5, min5: 0.4, min15: 0.3 },
  fs: { data: [{ device_name: '/dev/sda1', mnt_point: '/', size: 1000, used: 400, free: 600, percent: 40 }], _key: 'mnt_point' },
  network: { data: [
    { interface_name: 'eth0', bytes_recv: 300, bytes_sent: 150, bytes_recv_cumul: 1, bytes_sent_cumul: 1, is_up: true, hidden: false },
    { interface_name: 'lo', bytes_recv: 5000, bytes_sent: 5000, is_up: true, hidden: false },
    { interface_name: 'veth123', bytes_recv: 9000, bytes_sent: 9000, is_up: true, hidden: false },
    { interface_name: 'br-abc', bytes_recv: 9000, bytes_sent: 9000, is_up: true, hidden: false },
  ], _key: 'interface_name' },
  sensors: { data: [
    { label: 'Composite', unit: 'C', value: 55, warning: 85, critical: 90, type: 'temperature_core' },
    { label: 'Sensor (mean)', unit: 'C', value: 50, warning: 65261, critical: 65261, type: 'temperature_core' },
  ] },
  uptime: { seconds: 90000 },
  system: { hostname: 'test', os_name: 'Linux', platform: 'linux', os_version: '6.1', linux_distro: 'Debian', hr_name: 'Debian 12' },
  containers: { data: [
    { name: 'web', image: ['nginx:latest'], status: 'running', cpu_percent: 1.2, memory_usage: 1000, memory_limit: 2000, started_at: NOW_MS / 1000 - 7200, engine: 'docker' },
  ], _key: 'name' },
};

test('probes /api/5 first and falls back newest-first', () => {
  assert.deepEqual(GLANCES_API_MAJORS, [5, 4, 3]);
  assert.equal(glancesApiPath(5), '/api/5/all');
  assert.deepEqual(glancesProbeOrder(undefined), [5, 4, 3]);
  assert.deepEqual(glancesProbeOrder(4), [4, 5, 3]);
  assert.deepEqual(glancesProbeOrder(3), [3, 5, 4]);
});

test('unwraps v5 envelopes and tolerates bare arrays', () => {
  assert.deepEqual(asGlancesList(v4.fs), v4.fs);
  assert.deepEqual(asGlancesList(v5.fs), v5.fs.data);
  assert.deepEqual(asGlancesList(undefined), []);
});

test('reads version and uptime from both API generations', () => {
  assert.equal(glancesVersion(v4.version), '4.3.3');
  assert.equal(glancesVersion(v5.version), '5.0.0');
  assert.deepEqual(parseGlancesUptime(v4.uptime), { seconds: 90000, formatted: '1 day, 1:00:00' });
  assert.deepEqual(parseGlancesUptime(v5.uptime), { seconds: 90000, formatted: '1 day, 1:00:00' });
});

test('picks the root filesystem from either shape', () => {
  assert.equal(pickRootFs(v4.fs).mnt_point, '/');
  assert.equal(pickRootFs(v5.fs).mnt_point, '/');
  assert.deepEqual(pickRootFs({ data: [] }), {});
});

test('sums physical interfaces only, using the per-version rate field', () => {
  assert.deepEqual(glancesNetworkRates(v4.network), { rxBps: 300, txBps: 150 });
  assert.deepEqual(glancesNetworkRates(v5.network), { rxBps: 300, txBps: 150 });
});

test('ignores implausible sensor thresholds', () => {
  const t = pickHostTemp(v5.sensors);
  assert.equal(t.value, 55);
  assert.equal(t.warning, 85);
  assert.equal(t.critical, 90);
});

test('normalizes v4 and v5 to the identical core contract', () => {
  const a = normalizeGlancesAll(v4, { now: NOW_MS });
  const b = normalizeGlancesAll(v5, { now: NOW_MS });
  assert.deepEqual(a.cpu, b.cpu);
  assert.deepEqual(a.memory, b.memory);
  assert.deepEqual(a.disk, b.disk);
  assert.deepEqual(a.network, b.network);
  assert.deepEqual(a.uptime, b.uptime);
  assert.deepEqual(a.temperature, b.temperature);
  const strip = ({ uptime, uptimeSeconds, ...rest }) => rest;
  assert.deepEqual(a.containers.map(strip), b.containers.map(strip));
  assert.equal(a.system.glancesVersion, '4.3.3');
  assert.equal(b.system.glancesVersion, '5.0.0');
  assert.equal(a.containers[0].uptime, 'Up 2 hours');
  assert.equal(a.containers[0].uptimeSeconds, null);
});

test('derives container uptime from started_at in v5', () => {
  const b = normalizeGlancesAll(v5, { now: NOW_MS });
  assert.equal(b.containers[0].uptimeSeconds, 7200);
  assert.equal(b.containers[0].uptime, '2:00:00');
});

const v3 = {
  cpu: { total: 12.34, cpucore: 8 },
  quicklook: { cpu_name: 'Test CPU' },
  mem: { total: 16_000_000_000, used: 8_000_000_000, percent: 50 },
  load: { min1: 0.5, min5: 0.4, min15: 0.3 },
  fs: [{ device_name: '/dev/sda1', mnt_point: '/', size: 1000, used: 400, percent: 40 }],
  network: [
    { interface_name: 'eth0', rx: 300, tx: 150, cumulative_rx: 1, cumulative_tx: 1 },
    { interface_name: 'lo', rx: 5000, tx: 5000 },
  ],
  sensors: [{ label: 'soc_thermal 0', unit: 'C', value: 55, warning: 115, critical: 115, type: 'temperature_core' }],
  uptime: '1 day, 1:00:00',
  containers: { version: '1.5', containers: [
    { name: 'web', Image: 'nginx:latest', Status: 'running', cpu_percent: 1.2, memory_usage: 1000, memory_limit: 2000, Uptime: 'Up 2 hours', engine: 'docker' },
  ] },
};

test('normalizes the v3 shape (rx/tx network, nested containers)', () => {
  const n = normalizeGlancesAll(v3, { now: NOW_MS });
  assert.deepEqual(n.network, { rxBps: 300, txBps: 150 });
  assert.equal(n.cpu.percent, 12.3);
  assert.equal(n.uptime.seconds, 90000);
  assert.equal(n.containers.length, 1);
  assert.equal(n.containers[0].name, 'web');
  assert.equal(n.containers[0].image, 'nginx:latest');
  assert.equal(n.containers[0].uptime, 'Up 2 hours');
});
