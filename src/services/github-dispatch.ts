import { logger } from "../lib/logger";

export interface DispatchUploadMetadata {
  job: {
    id: string;
    idempotency_key: string;
    chat_id: number;
    source_message_id: number;
    status_message_id: number | null;
  };
  file: {
    telegram_file_id: string;
    telegram_file_unique_id: string;
    original_filename: string;
    mime_type: string | null;
    expected_size: number | null;
  };
  course: {
    id: number | null;
    slug: string;
    title: string;
    category_slug: string;
    category_label: string;
    material_title: string;
    description: string | null;
  };
  uploader: {
    id: number;
    name: string;
    timezone: string;
  };
  callback: {
    url: string;
  };
}

/**
 * Dispatch a lightweight JSON-only repository_dispatch event to GitHub Actions.
 * Never downloads, buffers, or transmits file bytes or Base64 file contents.
 */
export async function dispatchMaterialUpload(
  env: Env,
  payload: DispatchUploadMetadata,
): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
  const url = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/dispatches`;
  const body = JSON.stringify({
    event_type: "telegram_material_upload",
    client_payload: payload,
  });

  let lastStatus = 500;
  let lastError = "GitHub dispatch failed";

  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${env.GITHUB_DISPATCH_TOKEN}`,
          Accept: "application/vnd.github+json",
          "Content-Type": "application/json",
          "User-Agent": "study-assistant-worker/1.0",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        body,
      });

      if (response.status === 204 || response.ok) {
        return { ok: true };
      }

      lastStatus = response.status;
      lastError = await response.text();
      logger.warn("GitHub repository_dispatch non-2xx response", {
        attempt,
        status: response.status,
        jobId: payload.job.id,
        error: lastError.slice(0, 300),
      });

      if (response.status >= 400 && response.status < 500 && response.status !== 429) {
        break;
      }
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      logger.error("GitHub repository_dispatch network failure", {
        attempt,
        jobId: payload.job.id,
        error: lastError,
      });
    }
  }

  return { ok: false, error: lastError, status: lastStatus };
}
