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
