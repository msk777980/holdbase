import path from "node:path";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    cloudflareTest(async () => {
      const migrationsPath = path.join(import.meta.dirname, "migrations");
      const migrations = await readD1Migrations(migrationsPath);

      return {
        remoteBindings: false,
        wrangler: {
          configPath: "./wrangler.jsonc",
        },
        miniflare: {
          bindings: {
            TEST_MIGRATIONS: migrations,
            TELEGRAM_BOT_TOKEN: "test-bot-token",
            TELEGRAM_WEBHOOK_SECRET: "test-webhook-secret",
            GITHUB_DISPATCH_TOKEN: "test-github-token",
            UPLOAD_CALLBACK_SECRET: "test-callback-secret",
            ENABLE_WORKERS_AI: "false",
          },
        },
      };
    }),
  ],
  test: {
    setupFiles: ["./tests/setup/apply-migrations.ts"],
  },
});
