/**
 * `hdc list targets -v` 解析（输出格式见 docs/10 §3.1）。
 *
 * 行格式：connect-key  transport  state  host [hdc]
 * 无设备时输出 [Empty]。
 * 只有 Connected 能用；Unauthorized 要在设备上点「允许调试」。
 */
export interface DeviceEntry {
  key: string;
  /** USB / TCP（无线） */
  transport: string;
  state: string;
}

const KNOWN_STATES = new Set(['Unknown', 'Ready', 'Connected', 'Offline', 'Unauthorized']);

export function parseTargets(stdout: string): DeviceEntry[] {
  const entries: DeviceEntry[] = [];
  for (const rawLine of stdout.split('\n')) {
    const line = rawLine.trim();
    if (line === '' || line.includes('[Empty]')) continue;
    const columns = line.split(/\s+/);
    if (columns.length < 3) continue;
    const state = columns[2];
    if (!KNOWN_STATES.has(state)) continue;
    entries.push({ key: columns[0], transport: columns[1], state });
  }
  return entries;
}

