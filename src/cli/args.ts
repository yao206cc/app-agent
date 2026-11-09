/**
 * 极简命令行参数解析（只支持 `--name value` 与 `--name=value`）。
 *
 * 为什么不用第三方库：AGENTS §6 不许新增依赖，这里只需要读几个字符串。
 */
export function readFlag(argv: string[], name: string): string | undefined {
  const inline = '--' + name + '=';
  const spaced = '--' + name;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith(inline)) {
      const value = arg.slice(inline.length).trim();
      return value === '' ? undefined : value;
    }
    if (arg === spaced) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) return undefined;
      const value = next.trim();
      return value === '' ? undefined : value;
    }
  }
  return undefined;
}

/** 布尔开关：`--name` 或 `--name=true` 都算开。 */
export function hasFlag(argv: string[], name: string): boolean {
  const inline = '--' + name + '=';
  const spaced = '--' + name;
  return argv.some((arg) => arg === spaced || (arg.startsWith(inline) && arg.slice(inline.length).trim() !== 'false'));
}

/** 读同名参数的全部取值（可重复），保持出现顺序。 */
export function readFlags(argv: string[], name: string): string[] {
  const inline = '--' + name + '=';
  const spaced = '--' + name;
  const values: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg.startsWith(inline)) {
      const value = arg.slice(inline.length).trim();
      if (value !== '') values.push(value);
      continue;
    }
    if (arg === spaced) {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith('--')) continue;
      const value = next.trim();
      if (value !== '') values.push(value);
      index += 1;
    }
  }
  return values;
}
