import { ConversationStateRepo } from "../db/repositories";
import { generateRandomTokenHex } from "../lib/crypto";
import type { InlineKeyboardButton } from "../telegram/api";
import type { WizardSession, WizardWorkflow } from "../types";

export function isWizardStateType(stateType: string): boolean {
  return stateType.startsWith("wiz:");
}

export function createWizardSession<TData>(
  workflow: WizardWorkflow,
  step: string,
  workspaceId: number,
  data: TData,
  promptMessageId?: number | null,
): WizardSession<TData> {
  return {
    token: generateRandomTokenHex(4),
    workflow,
    step,
    history: [],
    workspaceId,
    data,
    promptMessageId: promptMessageId ?? null,
    startedAt: new Date().toISOString(),
  };
}

export async function loadWizardSession<TData>(
  db: D1Database,
  chatId: number,
  userId: number,
): Promise<WizardSession<TData> | null> {
  const rec = await ConversationStateRepo.get(db, chatId, userId);
  if (!rec || !isWizardStateType(rec.state_type)) return null;
  try {
    return JSON.parse(rec.payload_json) as WizardSession<TData>;
  } catch {
    return null;
  }
}

export async function saveWizardSession<TData>(
  db: D1Database,
  chatId: number,
  userId: number,
  session: WizardSession<TData>,
  botMessageId?: number | null,
): Promise<void> {
  if (botMessageId !== undefined) {
    session.promptMessageId = botMessageId;
  }
  await ConversationStateRepo.set(
    db,
    chatId,
    userId,
    `wiz:${session.workflow}:${session.step}`,
    session,
    session.promptMessageId ?? null,
  );
}

export async function clearWizardSession(
  db: D1Database,
  chatId: number,
  userId: number,
): Promise<void> {
  await ConversationStateRepo.clear(db, chatId, userId);
}

export function pushWizardStep<TData>(
  session: WizardSession<TData>,
  nextStep: string,
  patchData?: Partial<TData>,
): WizardSession<TData> {
  if (patchData) {
    session.data = { ...session.data, ...patchData };
  }
  if (session.step !== nextStep) {
    session.history.push(session.step);
    session.step = nextStep;
  }
  return session;
}

export function popWizardStep<TData>(session: WizardSession<TData>): string | null {
  const prev = session.history.pop() ?? null;
  if (prev) {
    session.step = prev;
  }
  return prev;
}

export function wizardNavRow(token: string, canGoBack: boolean): InlineKeyboardButton[] {
  const row: InlineKeyboardButton[] = [];
  if (canGoBack) {
    row.push({ text: "🔙 بازگشت", callback_data: `wiz:back:${token}` });
  }
  row.push({ text: "❌ انصراف", callback_data: `wiz:cancel:${token}` });
  return row;
}
