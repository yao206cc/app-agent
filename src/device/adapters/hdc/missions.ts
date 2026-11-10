/**
 * `aa dump -l` 输出解析（docs/10 §4.5）。
 *
 * 输出是一串 mission 块：
 *   Mission ID #75  mission name #[#com.yhd.hm.mall:entry:EntryAbility]  lockedState #0 ...
 *     main name [EntryAbility]
 *     bundle name [com.yhd.hm.mall]
 *     ability type [PAGE]
 *     state #FOREGROUND  start time [71177259]
 *     app state #FOREGROUND
 *
 * 只认「有 Mission ID 的块 + ability type [PAGE] + state #FOREGROUND」：
 * 输出后半段还有 service / UIEXTENSION 段，那里也有 `state #FOREGROUND`，但没有 Mission ID，
 * 不排除就会把 `com.ohos.sceneboard` 当成前台（2026-11-10 真机实测）。
 */
const MISSION = /^\s*Mission ID #\d+/;
const BUNDLE = /^\s*bundle name \[([^\]]+)\]/;
const MAIN = /^\s*main name \[([^\]]+)\]/;
const TYPE = /^\s*ability type \[([^\]]+)\]/;
/** `app state #FOREGROUND` 不会命中：正则要求行首就是 state。 */
const STATE = /^\s*state #(\w+)/;

interface MissionBlock {
  bundle?: string;
  main?: string;
  type?: string;
  state?: string;
}

export interface ForegroundApp {
  bundleId: string;
  ability?: string;
}

/** 解析不到就返回 null（不猜）：调用方据此跳过出界检查，而不是误判「已经出界」。 */
export function parseForeground(stdout: string): ForegroundApp | null {
  const blocks: MissionBlock[] = [];
  let current: MissionBlock | null = null;
  for (const line of stdout.split('\n')) {
    if (MISSION.test(line)) {
      current = {};
      blocks.push(current);
      continue;
    }
    if (current === null) continue;
    const bundle = BUNDLE.exec(line);
    if (bundle !== null) {
      current.bundle = bundle[1];
      continue;
    }
    const main = MAIN.exec(line);
    if (main !== null) {
      current.main = main[1];
      continue;
    }
    const type = TYPE.exec(line);
    if (type !== null) {
      current.type = type[1];
      continue;
    }
    const state = STATE.exec(line);
    if (state !== null) current.state = state[1];
  }
  const hit = blocks.find(
    (block) => block.type === 'PAGE' && block.state === 'FOREGROUND' && block.bundle !== undefined,
  );
  if (hit === undefined || hit.bundle === undefined) return null;
  const result: ForegroundApp = { bundleId: hit.bundle };
  if (hit.main !== undefined) result.ability = hit.main;
  return result;
}

