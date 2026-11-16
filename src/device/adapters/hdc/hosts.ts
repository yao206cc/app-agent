/**
 * 从 hilog 文本里提取域名（docs/05 §3.6）。
 *
 * 只做文本解析：不认识业务，也不判断环境（环境映射在应用层）。
 * 保留时间顺序与重复项：调用方从尾部往前找「最近一次能识别环境的域名」。
 */
const HOST_PATTERN = /https?:\/\/([A-Za-z0-9._-]+)/g;

/** 上限：只留最近 200 条，避免把整段日志塞进 run.json。 */
const MAX_HOSTS = 200;

export function parseHosts(text: string): string[] {
  const hosts: string[] = [];
  for (const matched of text.matchAll(HOST_PATTERN)) {
    hosts.push(matched[1]);
  }
  return hosts.slice(-MAX_HOSTS);
}
