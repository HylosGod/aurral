import type { HttpBindings } from "@hono/node-server";

export interface RequestUser {
  id: number;
  username: string;
  role: string;
  permissions: Record<string, unknown>;
  status?: string;
  isProtected?: boolean;
  roleSource?: string;
  /** The person must pick a new password before using the app. */
  mustChangePassword?: boolean;
}

export type AppEnv = {
  Bindings: HttpBindings;
  Variables: {
    user?: RequestUser;
    clientIp: string;
    peerIp: string;
    protocol: string;
    viaConnect?: boolean;
  };
};
