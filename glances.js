// Shared Glances REST helpers.
//
// homedash talks to Glances 3, 4 and 5. Glances 5.0 (2026-12-05) moved the API
// to /api/5 and rewrote the payload: collections are wrapped in {data:[...]},
// network rates are the plain bytes_* fields, and uptime/version became objects.
// The monitor poller (monitor.js) and the Server stats proxy (server.js) both
// normalize through this module so the two surfaces cannot drift apart.

export const GLANCES_API_MAJORS = [5, 4, 3];

// Docker bridges and veth pairs double-count traffic; skip them when summing.
const VIRTUAL_IFACE = /^(lo$|veth|br-|docker|virbr)/i;
// Glances v5 sensors carry sentinel thresholds (e.g. 65261); ignore them.
const MAX_PLAUSIBLE_TEMP_THRESHOLD = 200;

export const round1 = (n) => (typeof n === 'number' ? Math.round(n * 10) / 10 : null);
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Snapshot path for a major, e.g. 5 -> /api/5/all. */
export const glancesApiPath = (major) => `/api/${major}/all`;

/** Last known-good major first, then the rest newest-first. */
export function glancesProbeOrder(preferred) {
  if (!GLANCES_API_MAJORS.includes(preferred)) return [...GLANCES_API_MAJORS];
  return [preferred, ...GLANCES_API_MAJORS.filter((m) => m !== preferred)];
}

/** v5 wraps collections in {data:[...]}; v3/v4 return a bare array. */
export const asGlancesList = (value) =>
  Array.isArray(value) ? value : (Array.isArray(value?.data) ? value.data : []);

/** Version string from a v3/v4 string or a v5 {version} object. */
export function glancesVersion(raw) {
  if (typeof raw === 'string') return raw;
  if (raw && typeof raw.version === 'string') return raw.version;
  return undefined;
}

/** Seconds -> "8 days, 5:44:30" (the v4 uptime string format). */
export function formatUptime(seconds) {
  if (!Number.isFinite(seconds)) return null;
  const total = Math.max(0, Math.floor(seconds));
  const days = Math.floor(total / 86400);
  const h = Math.floor((total % 86400) / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const clock = `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return days > 0 ? `${days} ${days === 1 ? 'day' : 'days'}, ${clock}` : clock;
}

/** Uptime as {seconds, formatted} from a v4 string or a v5 {seconds}. */
export function parseGlancesUptime(raw) {
  if (raw && typeof raw === 'object' && Number.isFinite(Number(raw.seconds))) {
    const seconds = Math.max(0, Math.floor(Number(raw.seconds)));
    return { seconds, formatted: formatUptime(seconds) };
  }
  if (typeof raw !== 'string') return { seconds: null, formatted: null };
  const m = raw.match(/(?:(\d+)\s*days?,\s*)?(\d+):(\d+):(\d+)/);
  if (!m) return { seconds: null, formatted: raw };
  const seconds = parseInt(m[1] || '0', 10) * 86400 + parseInt(m[2], 10) * 3600
    + parseInt(m[3], 10) * 60 + parseInt(m[4], 10);
  return { seconds, formatted: raw };
}

export function pickRootFs(rawFs) {
  const fsList = asGlancesList(rawFs);
  if (fsList.length === 0) return {};
  const root = fsList.find((f) => f && f.mnt_point === '/');
  if (root) return root;
  return fsList.slice().sort((a, b) => (b.size || 0) - (a.size || 0))[0] || {};
}

export function parseContainerHealth(statusStr) {
  if (!statusStr || typeof statusStr !== 'string') return { state: 'other', health: 'none' };
  const s = statusStr.toLowerCase().trim();
  // Simple single-word statuses (Glances default format)
  if (s === 'running') return { state: 'running', health: 'none' };
  if (s === 'healthy') return { state: 'running', health: 'healthy' };
  if (s === 'unhealthy') return { state: 'running', health: 'unhealthy' };
  if (s === 'restarting') return { state: 'restarting', health: 'none' };
  if (s === 'paused') return { state: 'paused', health: 'none' };
  if (s === 'exited' || s === 'dead') return { state: s, health: 'none' };
  if (s === 'removing') return { state: 'other', health: 'none' };
  // Docker CLI format: "Up 2 hours (healthy)" etc.
  if (s.includes('restarting')) return { state: 'restarting', health: 'none' };
  if (s.includes('paused')) return { state: 'paused', health: 'none' };
  if (s.includes('exited') || s.includes('dead')) return { state: s.includes('dead') ? 'dead' : 'exited', health: 'none' };
  if (s.startsWith('up ') || s.includes('(healthy)') || s.includes('(unhealthy)') || s.includes('(health: starting)')) {
    return {
      state: 'running',
      health: s.includes('(healthy)') ? 'healthy' : s.includes('(unhealthy)') ? 'unhealthy' : s.includes('(health: starting)') ? 'starting' : 'none',
    };
  }
  return { state: 'other', health: 'none' };
}

export function pickHostTemp(rawSensors) {
  const isTemp = (s) => s && Number.isFinite(Number(s.value)) && (
    /^°?[CF]$/i.test(String(s.unit)) || String(s.type || '').toLowerCase().startsWith('temperature'));
  const temps = [];
  const direct = asGlancesList(rawSensors);
  if (direct.length) {
    for (const s of direct) if (isTemp(s)) temps.push(s);
  } else if (rawSensors && typeof rawSensors === 'object') {
    for (const group of Object.values(rawSensors)) {
      if (Array.isArray(group)) for (const s of group) if (isTemp(s)) temps.push(s);
    }
  }
  if (temps.length === 0) return null;

  const plausible = (t) => Number.isFinite(Number(t)) && Number(t) > 0 && Number(t) < MAX_PLAUSIBLE_TEMP_THRESHOLD;
  const withThreshold = temps.filter((s) => plausible(s.warning) || plausible(s.critical));
  const isMain = (s) => /package|composite|cpu|tctl|soc|\bpkg\b/i.test(String(s.label || ''));
  const pool = withThreshold.length ? withThreshold : temps;
  const chosen = pool.find(isMain) || pool.reduce((mx, s) => (Number(s.value) > Number(mx.value) ? s : mx), pool[0]);
  return {
    value: round1(Number(chosen.value)),
    label: String(chosen.label || ''),
    warning: plausible(chosen.warning) ? round1(Number(chosen.warning)) : null,
    critical: plausible(chosen.critical) ? round1(Number(chosen.critical)) : null,
    max: round1(Math.max(...temps.map((s) => Number(s.value)))),
  };
}

export function glancesNetworkRates(rawNetwork) {
  // v3 exposes one {rx, tx} object instead of a per-interface list.
  if (rawNetwork && !Array.isArray(rawNetwork) && !Array.isArray(rawNetwork.data)
      && (typeof rawNetwork.rx === 'number' || typeof rawNetwork.tx === 'number')) {
    return { rxBps: num(rawNetwork.rx), txBps: num(rawNetwork.tx) };
  }
  const list = asGlancesList(rawNetwork);
  if (list.length === 0) return { rxBps: null, txBps: null };

  const physical = list.filter((i) => {
    if (!i || i.hidden === true) return false;
    const name = String(i.interface_name || i.name || '');
    return name ? !VIRTUAL_IFACE.test(name) : true;
  });
  const pool = physical.length ? physical : list;

  // v4: bytes_*_rate_per_sec is the rate. v5: bytes_recv/bytes_sent ARE the
  // per-second rate, marked by the presence of the *_cumul counters. v3: rx/tx.
  // Never read a cumulative counter (*_gauge / *_cumul) as a rate.
  const rate = (iface, dir) => {
    const v4 = num(iface[`bytes_${dir}_rate_per_sec`]);
    if (v4 !== null) return v4;
    if (num(iface[`bytes_${dir}_cumul`]) !== null) {
      const v5 = num(iface[`bytes_${dir}`]);
      if (v5 !== null) return v5;
    }
    const legacy = num(dir === 'recv' ? iface.rx : iface.tx);
    if (legacy !== null) return legacy;
    return num(iface[`bytes_${dir}`]);
  };
  const rx = pool.reduce((s, i) => s + (rate(i, 'recv') ?? 0), 0);
  const tx = pool.reduce((s, i) => s + (rate(i, 'sent') ?? 0), 0);
  return { rxBps: rx > 0 ? rx : null, txBps: tx > 0 ? tx : null };
}

/** One normalized shape for monitor.js and server.js. */
export function normalizeGlancesAll(all, { now = Date.now() } = {}) {
  const cpu = all?.cpu || {};
  const core = all?.core || {};
  const mem = all?.mem || {};
  const load = all?.load || {};
  const sys = all?.system || {};
  const quick = all?.quicklook || {};
  const fs = pickRootFs(all?.fs);
  // v5 wraps the list in {data:[...]}; v4 returns it flat; v3 nests it under
  // {version, version_podman, containers:[...]}.
  const flatContainers = asGlancesList(all?.containers);
  const v3Containers = Array.isArray(all?.containers?.containers) ? all.containers.containers : [];
  const containers = flatContainers.length ? flatContainers : v3Containers;

  return {
    cpu: {
      percent: round1(cpu.total),
      cores: cpu.cpucore ?? core.log ?? null,
      model: quick.cpu_name || null,
      load: { '1m': num(load.min1), '5m': num(load.min5), '15m': num(load.min15) },
    },
    memory: {
      total: num(mem.total), used: num(mem.used), free: num(mem.free), percent: round1(mem.percent),
    },
    disk: {
      total: num(fs.size), used: num(fs.used), free: num(fs.free), percent: round1(fs.percent),
    },
    network: glancesNetworkRates(all?.network),
    uptime: parseGlancesUptime(all?.uptime),
    system: {
      hostname: sys.hostname || 'unknown',
      platform: sys.os_name || 'unknown',
      arch: sys.platform || '',
      release: sys.os_version || '',
      type: sys.os_name || '',
      distro: sys.linux_distro || sys.hr_name || '',
      glancesVersion: glancesVersion(all?.version),
    },
    temperature: pickHostTemp(all?.sensors),
    containers: containers.map((c) => {
      const statusStr = c.status || c.Status || '';
      const h = parseContainerHealth(statusStr);
      const started = Number(c.started_at);
      const derived = Number.isFinite(started) && started > 0
        ? Math.max(0, Math.floor(now / 1000 - started)) : null;
      const uptime = c.uptime || c.Uptime || (derived != null ? formatUptime(derived) : null);
      return {
        name: c.name || '—',
        image: Array.isArray(c.image) ? c.image.join(', ') : (c.image || c.Image || ''),
        statusStr,
        state: h.state,
        health: h.health,
        uptime,
        uptimeSeconds: derived,
        cpuPercent: round1(typeof c.cpu_percent === 'number' ? c.cpu_percent : c.cpu?.total),
        memoryUsage: num(c.memory_usage) ?? num(c.memory?.usage),
        memoryLimit: num(c.memory_limit) ?? num(c.memory?.limit),
        engine: c.engine || null,
      };
    }),
  };
}
