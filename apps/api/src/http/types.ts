import type { Env } from "../env";
import type { SessionPayload } from "../lib/session";

export interface AppEnv {
  Bindings: Env;
  Variables: {
    session: SessionPayload;
    sessionAuth: "cookie" | "bearer";
    renewSession: "yes" | "no";
  };
}
