import type { Env } from "../env";

export interface AppEnv {
  Bindings: Env;
  Variables: {
    authenticated: boolean;
  };
}
