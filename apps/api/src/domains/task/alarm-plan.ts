type AlarmTime = number | null | undefined;

// 每轮合并前都须剔除零值，否则它会吞掉有效候选，并在换算墙钟时变成一秒后唤醒。
export const earliestAlarmAt = (...times: AlarmTime[]): number | null => {
  const valid = times.filter((value): value is number => value != null && value > 0);
  return valid.length ? Math.min(...valid) : null;
};

interface AlarmInputs {
  now: number;
  isActive: boolean;
  wakeAt: AlarmTime;
  schedulerAt: AlarmTime;
  approvalExpiryAt: AlarmTime;
  momentGcAt: AlarmTime;
  outboundRetryAt: AlarmTime;
  browserHandoffExpiryAt: AlarmTime;
  artifactGcAt: AlarmTime;
  clockOffsetMs: number;
  wallNow: number;
}

/** 候选使用逻辑时钟，只有最终写入 DO 的时间使用墙钟。无有效候选时删除闹钟。 */
export const planAlarm = (input: AlarmInputs): number | null => {
  const earliest = earliestAlarmAt(
    input.isActive ? input.now + 60_000 : undefined,
    input.wakeAt,
    input.schedulerAt,
    input.approvalExpiryAt,
    input.momentGcAt,
    input.outboundRetryAt,
    input.browserHandoffExpiryAt,
    input.artifactGcAt,
  );
  return earliest === null ? null : Math.max(earliest - input.clockOffsetMs, input.wallNow + 1_000);
};
