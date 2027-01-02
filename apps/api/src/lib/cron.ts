import { Cron } from "croner";

/** Validate a cron expression and return the next run timestamp (ms). */
export const nextRunAt = (
  expression: string,
  from: Date = new Date(),
  timezone = "Asia/Shanghai",
) => {
  let cron: Cron;
  try {
    cron = new Cron(expression, { timezone, paused: true });
  } catch (error) {
    throw new Error(`cron 表达式无效：${error instanceof Error ? error.message : expression}`, {
      cause: error,
    });
  }
  const next = cron.nextRun(from);
  return next ? next.getTime() : null;
};

export const isValidCron = (expression: string): boolean => {
  try {
    new Cron(expression, { timezone: "Asia/Shanghai", paused: true });
    return true;
  } catch {
    return false;
  }
};

/** 将 HH:mm 时刻转为每日 cron 表达式；格式无效时回退默认时分。 */
export const cronForTime = (time: string, fallbackHour = 7, fallbackMinute = 30): string => {
  const match = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(time.trim());
  const hour = match ? Number(match[1]) : fallbackHour;
  const minute = match ? Number(match[2]) : fallbackMinute;
  return `${minute} ${hour} * * *`;
};
