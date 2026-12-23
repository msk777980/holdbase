import {
  RATE_LIMIT_MAX_UPLOAD_REQUESTS,
  RATE_LIMIT_MAX_USER_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
} from "../config/constants";
import {
  BotConfigRepo,
  GroupAndUserRepo,
  RateLimitRepo,
} from "../db/repositories";
import { timingSafeEqualStrings } from "../lib/crypto";
import type { TelegramApiClient } from "../telegram/api";
import type { GroupRecord, MemberRole, TelegramChat, TelegramUser, UserRecord } from "../types";

export interface AuthContext {
  authorized: boolean;
  reason?: "unauthorized_group" | "banned" | "not_group_member" | "setup_required";
  isAdmin: boolean;
  role: MemberRole | null;
  user: UserRecord;
  activeGroup: GroupRecord | null;
  isPrivateChat: boolean;
}

export async function verifyTelegramWebhookSecret(request: Request, env: Env): Promise<boolean> {
  const expected = env.TELEGRAM_WEBHOOK_SECRET;
  if (!expected) return false;
  const provided = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
  if (!provided) return false;
  return timingSafeEqualStrings(provided, expected);
}

export async function isTelegramGroupAdmin(
  tg: TelegramApiClient,
  chatId: number,
  userId: number,
): Promise<boolean> {
  const member = await tg.getChatMember(chatId, userId);
  if (!member) return false;
  return member.status === "creator" || member.status === "administrator";
}

export async function authorizeAndSyncActor(params: {
  db: D1Database;
  tg: TelegramApiClient;
  chat: TelegramChat;
  fromUser: TelegramUser;
  defaultTimezone: string;
}): Promise<AuthContext> {
  const { db, tg, chat, fromUser, defaultTimezone } = params;
  const user = await GroupAndUserRepo.upsertUser(db, fromUser);
  const ownerId = await BotConfigRepo.get(db, "owner_user_id");
  const isOwner = ownerId !== null && ownerId === String(fromUser.id);

  if (chat.type === "private") {
    const authGroups = await GroupAndUserRepo.findUserAuthorizedGroups(db, fromUser.id);
    if (authGroups.length > 0) {
      const primary = authGroups[0];
      return {
        authorized: true,
        isAdmin: isOwner || primary.member_role === "admin",
        role: primary.member_role,
        user,
        activeGroup: primary,
        isPrivateChat: true,
      };
    }

    // Check if user is a member of an authorized group even before interacting there
    const allGroups = await GroupAndUserRepo.listAuthorizedGroups(db);
    for (const grp of allGroups) {
      const existingMember = await GroupAndUserRepo.getMember(db, grp.telegram_chat_id, fromUser.id);
      if (existingMember?.role === "banned") {
        return {
          authorized: false,
          reason: "banned",
          isAdmin: false,
          role: "banned",
          user,
          activeGroup: null,
          isPrivateChat: true,
        };
      }
      const tgMember = await tg.getChatMember(grp.telegram_chat_id, fromUser.id);
      if (tgMember && (tgMember.status === "creator" || tgMember.status === "administrator" || tgMember.status === "member" || tgMember.status === "restricted")) {
        const role: MemberRole =
          tgMember.status === "creator" || tgMember.status === "administrator" ? "admin" : "student";
        await GroupAndUserRepo.upsertMember(db, grp.telegram_chat_id, fromUser.id, role, null);
        return {
          authorized: true,
          isAdmin: isOwner || role === "admin",
          role,
          user,
          activeGroup: grp,
          isPrivateChat: true,
        };
      }
    }

    return {
      authorized: false,
      reason: allGroups.length === 0 ? "setup_required" : "not_group_member",
      isAdmin: isOwner,
      role: null,
      user,
      activeGroup: null,
      isPrivateChat: true,
    };
  }

  // Group or Supergroup
  const group = await GroupAndUserRepo.upsertGroup(db, chat, { timezone: defaultTimezone });
  if (group.is_authorized !== 1) {
    return {
      authorized: false,
      reason: "unauthorized_group",
      isAdmin: isOwner,
      role: null,
      user,
      activeGroup: group,
      isPrivateChat: false,
    };
  }

  let member = await GroupAndUserRepo.getMember(db, group.telegram_chat_id, fromUser.id);
  if (!member) {
    // First interaction in an authorized group: check Telegram role via getChatMember
    const tgAdmin = await isTelegramGroupAdmin(tg, group.telegram_chat_id, fromUser.id);
    const initialRole: MemberRole = tgAdmin || isOwner ? "admin" : "student";
    member = await GroupAndUserRepo.upsertMember(db, group.telegram_chat_id, fromUser.id, initialRole, null);
  }

  if (member.role === "banned") {
    return {
      authorized: false,
      reason: "banned",
      isAdmin: false,
      role: "banned",
      user,
      activeGroup: group,
      isPrivateChat: false,
    };
  }

  return {
    authorized: true,
    isAdmin: isOwner || member.role === "admin",
    role: member.role,
    user,
    activeGroup: group,
    isPrivateChat: false,
  };
}

export async function enforceRateLimit(
  db: D1Database,
  chatId: number,
  userId: number,
  kind: "general" | "upload",
): Promise<boolean> {
  const max = kind === "upload" ? RATE_LIMIT_MAX_UPLOAD_REQUESTS : RATE_LIMIT_MAX_USER_REQUESTS;
  const bucketKey = `${kind}:${chatId}:${userId}`;
  const res = await RateLimitRepo.checkAndIncrement(db, bucketKey, max, RATE_LIMIT_WINDOW_MS);
  return res.allowed;
}
