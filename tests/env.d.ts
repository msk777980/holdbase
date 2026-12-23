import type { D1Migration } from "cloudflare:test";

declare global {
  namespace Cloudflare {
    interface Env {
      TEST_MIGRATIONS: D1Migration[];
    }
    interface Exports {
      default: {
        fetch(request: Request | string, init?: RequestInit): Promise<Response>;
      };
    }
  }
}

export {};
