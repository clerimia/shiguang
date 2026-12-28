import type { Env } from "../env";

export const isOutboundDeliveryDisabled = (env: Pick<Env, "DISABLE_OUTBOUND_DELIVERY">): boolean =>
  env.DISABLE_OUTBOUND_DELIVERY === "true";

export const isPaidModelsDisabled = (env: Pick<Env, "DISABLE_PAID_MODELS">): boolean =>
  env.DISABLE_PAID_MODELS === "true";

export const isAutoRhythmDisabled = (env: Pick<Env, "DISABLE_AUTO_RHYTHM">): boolean =>
  env.DISABLE_AUTO_RHYTHM === "true";
