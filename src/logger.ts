import pino from 'pino';

/**
 * 全局 pino logger 实例。
 * - level: info
 * - 输出结构化 JSON 日志（pino 默认输出到 stdout 的 JSON 格式）
 */
export const logger = pino({
  level: 'info',
});

export default logger;
