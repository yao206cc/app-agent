/**
 * 日志出口（AGENTS.md §3 R5：禁止直接 console.*）。
 *
 * 本包零依赖：不读 env、不 import 其他包（docs/04 §4.1）。
 * 日志级别由 cli 通过 setLogLevel 注入；默认 info 属技术默认值（AGENTS.md §3.2）。
 */
import pino from 'pino';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

const DEFAULT_LEVEL: LogLevel = 'info';

const instance = pino({ level: DEFAULT_LEVEL, base: undefined });

export function setLogLevel(level: LogLevel): void {
  instance.level = level;
}

export const logger: Logger = {
  debug: (message, meta) => {
    if (meta === undefined) instance.debug(message);
    else instance.debug(meta, message);
  },
  info: (message, meta) => {
    if (meta === undefined) instance.info(message);
    else instance.info(meta, message);
  },
  warn: (message, meta) => {
    if (meta === undefined) instance.warn(message);
    else instance.warn(meta, message);
  },
  error: (message, meta) => {
    if (meta === undefined) instance.error(message);
    else instance.error(meta, message);
  },
};
