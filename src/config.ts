import dotenv from 'dotenv';

dotenv.config();

/**
 * 读取必需的环境变量，缺失时抛出明确错误。
 */
function requireEnv(key: string): string {
  const value = process.env[key];
  if (value === undefined || value.trim() === '') {
    throw new Error(
      `Missing required environment variable: ${key}. Please configure it in your .env file (see .env.example).`,
    );
  }
  return value.trim();
}

/**
 * 读取整型环境变量，缺失或为空时使用默认值。
 */
function getIntEnv(key: string, defaultValue: number): number {
  const raw = process.env[key];
  if (raw === undefined || raw.trim() === '') {
    return defaultValue;
  }
  const parsed = Number.parseInt(raw, 10);
  if (Number.isNaN(parsed)) {
    throw new Error(
      `Environment variable ${key} must be a valid integer, got: ${raw}`,
    );
  }
  return parsed;
}

export const config = {
  appium: {
    serverUrl: requireEnv('APPIUM_SERVER_URL'),
    deviceName: requireEnv('DEVICE_NAME'),
    appPackage: requireEnv('APP_PACKAGE'),
    appActivity: requireEnv('APP_ACTIVITY'),
  },
  visionModel: {
    baseUrl: requireEnv('VISION_MODEL_BASE_URL'),
    modelName: requireEnv('VISION_MODEL_NAME'),
    apiKey: requireEnv('VISION_MODEL_API_KEY'),
  },
  reasoningModel: {
    baseUrl: requireEnv('REASONING_MODEL_BASE_URL'),
    modelName: requireEnv('REASONING_MODEL_NAME'),
    apiKey: requireEnv('REASONING_MODEL_API_KEY'),
  },
  explore: {
    maxSteps: getIntEnv('MAX_STEPS', 50),
    maxDepth: getIntEnv('MAX_DEPTH', 5),
  },
};

export type Config = typeof config;
