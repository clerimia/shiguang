import type { Member } from "@shiguang/shared";
import type { Env } from "../env";
import type { SessionPayload } from "../lib/session";

export interface AppEnv {
  Bindings: Env;
  Variables: {
    caller: Member;
    session: SessionPayload;
    targetHubId: string;
    care: boolean;
  };
}
