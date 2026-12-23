import { logger } from "../lib/logger";
import type { CourseRecord, ProfessorRecord } from "../types";

export interface AiParsedFallback {
  intent: "create_assignment" | "retrieval_query" | "material_search" | "schedule_query" | "unknown";
  course_name: string | null;
  professor_name: string | null;
  title: string | null;
  deadline_text: string | null;
  search_query: string | null;
}

/**
 * Modular, optional Workers AI helper.
 * Strictly used only when explicitly directed at the bot and deterministic parsing could not classify.
 * Never creates unconfirmed deadlines or invents database facts.
 */
export async function tryAiExtractIntent(
  env: Env,
  userMessage: string,
  courses: CourseRecord[],
  professors: ProfessorRecord[],
): Promise<AiParsedFallback | null> {
  if (String(env.ENABLE_WORKERS_AI) !== "true" || !env.AI) {
    return null;
  }

  const courseNames = courses.map((c) => c.title).slice(0, 20).join("، ") || "نامشخص";
  const profNames = professors.map((p) => p.name).slice(0, 20).join("، ") || "نامشخص";

  const systemPrompt = [
    "You extract structured educational intent from a Persian university Telegram message.",
    `Registered courses: ${courseNames}.`,
    `Registered professors: ${profNames}.`,
    "Return ONLY valid JSON with keys: intent, course_name, professor_name, title, deadline_text, search_query.",
    "Allowed intent values: create_assignment, retrieval_query, material_search, schedule_query, unknown.",
    "Never invent dates or courses not implied in the message.",
  ].join("\n");

  try {
    const model = env.WORKERS_AI_MODEL || "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
    const result = await env.AI.run(model as keyof AiModels, {
      messages: [
        { role: "system", content: systemPrompt },
        { role: "user", content: userMessage.slice(0, 600) },
      ],
      max_tokens: 220,
      temperature: 0.1,
    });

    const rawText =
      typeof result === "object" && result !== null && "response" in result
        ? String((result as { response?: unknown }).response ?? "")
        : "";
    if (!rawText) return null;

    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) return null;
    const parsed = JSON.parse(jsonMatch[0]) as Partial<AiParsedFallback>;
    if (!parsed.intent) return null;

    return {
      intent: parsed.intent,
      course_name: parsed.course_name ?? null,
      professor_name: parsed.professor_name ?? null,
      title: parsed.title ?? null,
      deadline_text: parsed.deadline_text ?? null,
      search_query: parsed.search_query ?? null,
    };
  } catch (err) {
    logger.warn("Workers AI fallback skipped due to error", {
      error: err instanceof Error ? err.message : String(err),
    });
    return null;
  }
}
