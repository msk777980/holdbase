import {
  RATE_LIMIT_MAX_UPLOAD_REQUESTS,
  RATE_LIMIT_MAX_USER_REQUESTS,
  RATE_LIMIT_WINDOW_MS,
} from "../config/constants";
import {
  BotConfigRepo,
  GroupAndUserRepo,
  RateLimitRepo,
  WorkspaceRepo,
} from "../db/repositories";
import { timingSafeEqualStrings } from "../lib/crypto";
import type { TelegramApiClient } from "../telegram/api";
import type {
  AcademicSectionRecord,
  ActorTier,
  GroupRecord,
  MemberRole,
  TelegramChat,
  TelegramUser,
  UserRecord,
  WorkspaceMemberRecord,
  WorkspaceRecord,
  WorkspaceRole,
} from "../types";

export interface AuthContext {
  authorized: boolean;
  reason?: "unauthorized_group" | "banned";
  tier: ActorTier;
  isSystemAdmin: boolean;
  isAdmin: boolean;
  isGroupVerified: boolean;
  role: MemberRole | null;
  user: UserRecord;
  workspace: WorkspaceRecord;
  sections: AcademicSectionRecord[];
  member: WorkspaceMemberRecord;
  activeGroup: GroupRecord | null;
  telegramSection: AcademicSectionRecord | null;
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
  try {
    const member = await tg.getChatMember(chatId, userId);
    if (!member) return false;
    return member.status === "creator" || member.status === "administrator";
  } catch {
    return false;
  }
}

export function parseAdminIdList(raw: string | undefined): Set<number> {
  const set = new Set<number>();
  if (!raw) return set;
  for (const part of raw.split(",")) {
    const id = Number.parseInt(part.trim(), 10);
    if (Number.isFinite(id) && id > 0) set.add(id);
  }
  return set;
}

export async function isUserSystemAdmin(db: D1Database, userId: number, adminUserIdsEnv?: string): Promise<boolean> {
  const ownerId = await BotConfigRepo.get(db, "owner_user_id");
  if (ownerId !== null && ownerId === String(userId)) return true;
  if (parseAdminIdList(adminUserIdsEnv).has(userId)) return true;
  const extraAdmins = await BotConfigRepo.get(db, "system_admin_ids");
  return parseAdminIdList(extraAdmins ?? undefined).has(userId);
}

function deriveWorkspaceRole(params: {
  isSystemAdmin: boolean;
  isGroupAdmin: boolean;
  existingRole?: WorkspaceRole | null;
}): WorkspaceRole {
  if (params.existingRole === "banned") return "banned";
  if (params.isSystemAdmin) return "owner";
  if (params.isGroupAdmin) return "admin";
  if (params.existingRole === "admin" || params.existingRole === "owner") return params.existingRole;
  return "student";
}

function deriveTier(params: {
  isSystemAdmin: boolean;
  role: WorkspaceRole;
  isGroupVerified: boolean;
}): ActorTier {
  if (params.role === "banned") return "banned";
  if (params.isSystemAdmin) return "system_admin";
  if (params.role === "admin" || params.role === "owner") return "group_admin";
  if (params.isGroupVerified) return "student";
  return "private_user";
}

export async function authorizeAndSyncActor(params: {
  db: D1Database;
  tg: TelegramApiClient;
  chat: TelegramChat;
  fromUser: TelegramUser;
  defaultTimezone: string;
  adminUserIds?: string;
}): Promise<AuthContext> {
  const { db, tg, chat, fromUser, defaultTimezone, adminUserIds } = params;
  const isPrivateChat = chat.type === "private";
  const user = await GroupAndUserRepo.upsertUser(db, fromUser, { isPrivateChat });
  const isSystemAdmin = await isUserSystemAdmin(db, fromUser.id, adminUserIds);

  if (isPrivateChat) {
    const workspace = await WorkspaceRepo.ensureDefault(db, { timezone: defaultTimezone });
    const sections = await WorkspaceRepo.listSections(db, workspace.id, true);
    const allGroups = await GroupAndUserRepo.listAuthorizedGroups(db);
    const existingWsMember = await GroupAndUserRepo.getWorkspaceMember(db, workspace.id, fromUser.id);

    let isGroupVerified = existingWsMember?.is_group_verified === 1;
    let isGroupAdmin = existingWsMember?.role === "admin" || existingWsMember?.role === "owner";
    let isBanned = existingWsMember?.role === "banned";
    let primaryGroup: GroupRecord | null = allGroups[0] ?? null;

    if (!isBanned) {
      for (const grp of allGroups) {
        const gm = await GroupAndUserRepo.getMember(db, grp.telegram_chat_id, fromUser.id);
        if (gm?.role === "banned") {
          isBanned = true;
          primaryGroup = grp;
          break;
        }
        if (gm) {
          isGroupVerified = true;
          if (gm.role === "admin") isGroupAdmin = true;
          primaryGroup = grp;
          continue;
        }
        try {
          const tgMember = await tg.getChatMember(grp.telegram_chat_id, fromUser.id);
          if (
            tgMember &&
            (tgMember.status === "creator" ||
              tgMember.status === "administrator" ||
              tgMember.status === "member" ||
              tgMember.status === "restricted")
          ) {
            const gmRole: MemberRole =
              tgMember.status === "creator" || tgMember.status === "administrator" ? "admin" : "student";
            await GroupAndUserRepo.upsertMember(db, grp.telegram_chat_id, fromUser.id, gmRole, null);
            isGroupVerified = true;
            if (gmRole === "admin") isGroupAdmin = true;
            primaryGroup = grp;
          }
        } catch {
          // Ignore Telegram lookup errors when bot isn't in group or API check isn't available
        }
      }
    }

    const wsRole: WorkspaceRole = isBanned
      ? "banned"
      : deriveWorkspaceRole({ isSystemAdmin, isGroupAdmin, existingRole: existingWsMember?.role });

    const member = await GroupAndUserRepo.upsertWorkspaceMember(db, workspace.id, fromUser.id, {
      role: wsRole,
      isGroupVerified,
    });

    if (wsRole === "banned") {
      return {
        authorized: false,
        reason: "banned",
        tier: "banned",
        isSystemAdmin: false,
        isAdmin: false,
        isGroupVerified,
        role: "banned",
        user,
        workspace,
        sections,
        member,
        activeGroup: primaryGroup,
        telegramSection: null,
        isPrivateChat: true,
      };
    }

    const tier = deriveTier({ isSystemAdmin, role: wsRole, isGroupVerified });
    return {
      authorized: true,
      tier,
      isSystemAdmin,
      isAdmin: isSystemAdmin || wsRole === "admin" || wsRole === "owner",
      isGroupVerified,
      role: isSystemAdmin || wsRole === "admin" || wsRole === "owner" ? "admin" : "student",
      user,
      workspace,
      sections,
      member,
      activeGroup: primaryGroup,
      telegramSection: null,
      isPrivateChat: true,
    };
  }

  // Group or Supergroup
  const group = await GroupAndUserRepo.upsertGroup(db, chat, { timezone: defaultTimezone });
  const workspace = await WorkspaceRepo.resolveForChat(db, group.telegram_chat_id);
  const sections = await WorkspaceRepo.listSections(db, workspace.id, true);
  const telegramSection =
    (group.section_id ? sections.find((s) => s.id === group.section_id) ?? null : null) ??
    (await WorkspaceRepo.getSectionByTelegramChatId(db, group.telegram_chat_id));

  const existingWsMember = await GroupAndUserRepo.getWorkspaceMember(db, workspace.id, fromUser.id);
  let gm = await GroupAndUserRepo.getMember(db, group.telegram_chat_id, fromUser.id);

  if (group.is_authorized !== 1) {
    const placeholderMember =
      existingWsMember ??
      (await GroupAndUserRepo.upsertWorkspaceMember(db, workspace.id, fromUser.id, {
        role: isSystemAdmin ? "owner" : "student",
      }));
    return {
      authorized: false,
      reason: "unauthorized_group",
      tier: isSystemAdmin ? "system_admin" : "private_user",
      isSystemAdmin,
      isAdmin: isSystemAdmin,
      isGroupVerified: false,
      role: null,
      user,
      workspace,
      sections,
      member: placeholderMember,
      activeGroup: group,
      telegramSection,
      isPrivateChat: false,
    };
  }

  if (!gm) {
    const tgAdmin = await isTelegramGroupAdmin(tg, group.telegram_chat_id, fromUser.id);
    const initialRole: MemberRole = tgAdmin || isSystemAdmin ? "admin" : "student";
    gm = await GroupAndUserRepo.upsertMember(db, group.telegram_chat_id, fromUser.id, initialRole, null);
  }

  const isBanned = gm.role === "banned" || existingWsMember?.role === "banned";
  const wsRole: WorkspaceRole = isBanned
    ? "banned"
    : deriveWorkspaceRole({
        isSystemAdmin,
        isGroupAdmin: gm.role === "admin",
        existingRole: existingWsMember?.role,
      });

  const member = await GroupAndUserRepo.upsertWorkspaceMember(db, workspace.id, fromUser.id, {
    role: wsRole,
    isGroupVerified: true,
    sectionId:
      existingWsMember?.section_id === null && telegramSection
        ? telegramSection.id
        : undefined,
  });

  if (isBanned) {
    return {
      authorized: false,
      reason: "banned",
      tier: "banned",
      isSystemAdmin: false,
      isAdmin: false,
      isGroupVerified: false,
      role: "banned",
      user,
      workspace,
      sections,
      member,
      activeGroup: group,
      telegramSection,
      isPrivateChat: false,
    };
  }

  const isAdmin = isSystemAdmin || wsRole === "admin" || wsRole === "owner" || gm.role === "admin";
  return {
    authorized: true,
    tier: deriveTier({ isSystemAdmin, role: wsRole, isGroupVerified: true }),
    isSystemAdmin,
    isAdmin,
    isGroupVerified: true,
    role: isAdmin ? "admin" : "student",
    user,
    workspace,
    sections,
    member,
    activeGroup: group,
    telegramSection,
    isPrivateChat: false,
  };
}

export async function enforceRateLimit(
  db: D1Database,
  scopeId: number,
  userId: number,
  kind: "general" | "upload",
): Promise<boolean> {
  const max = kind === "upload" ? RATE_LIMIT_MAX_UPLOAD_REQUESTS : RATE_LIMIT_MAX_USER_REQUESTS;
  const bucketKey = `${kind}:${scopeId}:${userId}`;
  const res = await RateLimitRepo.checkAndIncrement(db, bucketKey, max, RATE_LIMIT_WINDOW_MS);
  return res.allowed;
}
