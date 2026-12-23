import { CONVERSATION_STATE_TTL_MS, DEFAULT_REMINDER_OFFSETS_MINUTES } from "../config/constants";
import { normalizeLookupKey, normalizePersianText, toSafeSlug } from "../lib/sanitize";
import type {
  AcademicSectionRecord,
  AssignmentRecord,
  AssignmentStatus,
  ClassScheduleRecord,
  ConversationStateRecord,
  CourseRecord,
  GroupMemberRecord,
  GroupRecord,
  MaterialRecord,
  MemberRole,
  ProfessorRecord,
  RecordType,
  ReminderRecord,
  ReminderTargetScope,
  TelegramChat,
  TelegramUser,
  UploadJobRecord,
  UploadJobStatus,
  UserRecord,
  VisibilityScope,
  WorkspaceMemberRecord,
  WorkspaceRecord,
  WorkspaceRole,
} from "../types";

export function nowIso(): string {
  return new Date().toISOString();
}

export function buildDisplayName(user: Pick<TelegramUser, "first_name" | "last_name" | "username">): string {
  const full = [user.first_name, user.last_name].filter(Boolean).join(" ").trim();
  if (full) return full;
  if (user.username) return `@${user.username}`;
  return "کاربر";
}

export const ProcessedUpdatesRepo = {
  async tryClaim(
    db: D1Database,
    updateId: number,
    chatId: number | null,
    userId: number | null,
    updateType: string,
  ): Promise<boolean> {
    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO processed_updates (update_id, chat_id, user_id, update_type, processed_at_utc)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .bind(updateId, chatId, userId, updateType, nowIso())
      .run();
    return (res.meta.changes ?? 0) === 1;
  },

  async cleanupOlderThan(db: D1Database, cutoffIso: string): Promise<number> {
    const res = await db
      .prepare(`DELETE FROM processed_updates WHERE processed_at_utc < ?`)
      .bind(cutoffIso)
      .run();
    return res.meta.changes ?? 0;
  },
};

export const BotConfigRepo = {
  async get(db: D1Database, key: string): Promise<string | null> {
    const row = await db
      .prepare(`SELECT value FROM bot_config WHERE key = ?`)
      .bind(key)
      .first<{ value: string }>();
    return row?.value ?? null;
  },

  async set(db: D1Database, key: string, value: string): Promise<void> {
    await db
      .prepare(
        `INSERT INTO bot_config (key, value, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      )
      .bind(key, value, nowIso())
      .run();
  },

  async setIfAbsent(db: D1Database, key: string, value: string): Promise<boolean> {
    const res = await db
      .prepare(`INSERT OR IGNORE INTO bot_config (key, value, updated_at) VALUES (?, ?, ?)`)
      .bind(key, value, nowIso())
      .run();
    return (res.meta.changes ?? 0) === 1;
  },
};

export const RateLimitRepo = {
  async checkAndIncrement(
    db: D1Database,
    bucketKey: string,
    maxRequests: number,
    windowMs: number,
    nowMs = Date.now(),
  ): Promise<{ allowed: boolean; count: number }> {
    const row = await db
      .prepare(
        `INSERT INTO rate_limits (bucket_key, count, window_start_ms)
         VALUES (?, 1, ?)
         ON CONFLICT(bucket_key) DO UPDATE SET
           count = CASE
             WHEN (? - rate_limits.window_start_ms) >= ? THEN 1
             ELSE rate_limits.count + 1
           END,
           window_start_ms = CASE
             WHEN (? - rate_limits.window_start_ms) >= ? THEN ?
             ELSE rate_limits.window_start_ms
           END
         RETURNING count`,
      )
      .bind(bucketKey, nowMs, nowMs, windowMs, nowMs, windowMs, nowMs)
      .first<{ count: number }>();

    const count = row?.count ?? 1;
    return { allowed: count <= maxRequests, count };
  },
};

export const WorkspaceRepo = {
  async getById(db: D1Database, workspaceId: number): Promise<WorkspaceRecord | null> {
    return db.prepare(`SELECT * FROM workspaces WHERE id = ?`).bind(workspaceId).first<WorkspaceRecord>();
  },

  async getDefault(db: D1Database): Promise<WorkspaceRecord | null> {
    const defaultIdRaw = await BotConfigRepo.get(db, "default_workspace_id");
    if (defaultIdRaw) {
      const id = Number.parseInt(defaultIdRaw, 10);
      if (Number.isFinite(id)) {
        const ws = await this.getById(db, id);
        if (ws) return ws;
      }
    }
    return db
      .prepare(`SELECT * FROM workspaces ORDER BY CASE WHEN primary_telegram_chat_id IS NOT NULL THEN 0 ELSE 1 END, id ASC LIMIT 1`)
      .first<WorkspaceRecord>();
  },

  async ensureDefault(
    db: D1Database,
    options?: {
      title?: string;
      timezone?: string;
      createdBy?: number | null;
      primaryTelegramChatId?: number | null;
      classReminderMinutes?: number;
      defaultReminderOffsets?: number[];
      slug?: string;
    },
  ): Promise<WorkspaceRecord> {
    const existing = await this.getDefault(db);
    if (existing) {
      await this.ensureDefaultSections(db, existing.id);
      return existing;
    }

    const now = nowIso();
    const slug = options?.slug ?? "default-study";
    const tz = options?.timezone ?? "Asia/Tehran";
    const offsets = options?.defaultReminderOffsets ?? [...DEFAULT_REMINDER_OFFSETS_MINUTES];
    await db
      .prepare(
        `INSERT OR IGNORE INTO workspaces (
           slug, title, timezone, language, default_reminder_offsets_json,
           class_reminder_minutes, section_change_locked, allow_private_registration,
           primary_telegram_chat_id, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, 'fa', ?, ?, 0, 0, ?, ?, ?, ?)`,
      )
      .bind(
        slug,
        options?.title ?? "دستیار درسی کلاس",
        tz,
        JSON.stringify(offsets),
        options?.classReminderMinutes ?? 0,
        options?.primaryTelegramChatId ?? null,
        options?.createdBy ?? null,
        now,
        now,
      )
      .run();

    const ws = await db.prepare(`SELECT * FROM workspaces WHERE slug = ?`).bind(slug).first<WorkspaceRecord>();
    const resolved = ws ?? (await this.getDefault(db));
    if (!resolved) throw new Error("Failed to ensure default workspace");

    await BotConfigRepo.setIfAbsent(db, "default_workspace_id", String(resolved.id));
    await this.ensureDefaultSections(db, resolved.id);
    return resolved;
  },

  async ensureDefaultSections(db: D1Database, workspaceId: number): Promise<AcademicSectionRecord[]> {
    const existing = await this.listSections(db, workspaceId, false);
    if (existing.length === 0) {
      const now = nowIso();
      await db.batch([
        db
          .prepare(
            `INSERT OR IGNORE INTO academic_sections (workspace_id, code, title, sort_order, telegram_chat_id, is_active, created_at, updated_at)
             VALUES (?, 'g1', 'گروه ۱', 1, NULL, 1, ?, ?)`,
          )
          .bind(workspaceId, now, now),
        db
          .prepare(
            `INSERT OR IGNORE INTO academic_sections (workspace_id, code, title, sort_order, telegram_chat_id, is_active, created_at, updated_at)
             VALUES (?, 'g2', 'گروه ۲', 2, NULL, 1, ?, ?)`,
          )
          .bind(workspaceId, now, now),
      ]);
    }
    return this.listSections(db, workspaceId, true);
  },

  async listSections(db: D1Database, workspaceId: number, activeOnly = true): Promise<AcademicSectionRecord[]> {
    const sql = activeOnly
      ? `SELECT * FROM academic_sections WHERE workspace_id = ? AND is_active = 1 ORDER BY sort_order ASC, id ASC`
      : `SELECT * FROM academic_sections WHERE workspace_id = ? ORDER BY sort_order ASC, id ASC`;
    const res = await db.prepare(sql).bind(workspaceId).all<AcademicSectionRecord>();
    return res.results;
  },

  async getSectionById(db: D1Database, workspaceId: number, sectionId: number): Promise<AcademicSectionRecord | null> {
    return db
      .prepare(`SELECT * FROM academic_sections WHERE workspace_id = ? AND id = ?`)
      .bind(workspaceId, sectionId)
      .first<AcademicSectionRecord>();
  },

  async getSectionByTelegramChatId(db: D1Database, telegramChatId: number): Promise<AcademicSectionRecord | null> {
    return db
      .prepare(`SELECT * FROM academic_sections WHERE telegram_chat_id = ? AND is_active = 1 LIMIT 1`)
      .bind(telegramChatId)
      .first<AcademicSectionRecord>();
  },

  async createSection(db: D1Database, workspaceId: number, title: string, customCode?: string): Promise<AcademicSectionRecord> {
    const cleanTitle = normalizePersianText(title);
    const existing = await this.listSections(db, workspaceId, false);
    const nextOrder = existing.reduce((max, s) => Math.max(max, s.sort_order), 0) + 1;
    const baseCode = customCode ? toSafeSlug(customCode, `g${nextOrder}`) : `g${nextOrder}`;
    let code = baseCode;
    let suffix = 2;
    while (existing.some((s) => s.code === code && normalizeLookupKey(s.title) !== normalizeLookupKey(cleanTitle))) {
      code = `${baseCode}-${suffix++}`;
    }

    const now = nowIso();
    await db
      .prepare(
        `INSERT INTO academic_sections (workspace_id, code, title, sort_order, telegram_chat_id, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, 1, ?, ?)
         ON CONFLICT(workspace_id, title) DO UPDATE SET
           is_active = 1,
           updated_at = excluded.updated_at`,
      )
      .bind(workspaceId, code, cleanTitle, nextOrder, now, now)
      .run();

    const row = await db
      .prepare(`SELECT * FROM academic_sections WHERE workspace_id = ? AND title = ?`)
      .bind(workspaceId, cleanTitle)
      .first<AcademicSectionRecord>();
    if (!row) throw new Error("Failed to verify created academic section");
    return row;
  },

  async updateSectionGroupLink(
    db: D1Database,
    workspaceId: number,
    sectionId: number,
    telegramChatId: number | null,
  ): Promise<AcademicSectionRecord | null> {
    const now = nowIso();
    if (telegramChatId !== null) {
      await db
        .prepare(`UPDATE academic_sections SET telegram_chat_id = NULL, updated_at = ? WHERE workspace_id = ? AND telegram_chat_id = ?`)
        .bind(now, workspaceId, telegramChatId)
        .run();
    }
    await db
      .prepare(`UPDATE academic_sections SET telegram_chat_id = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`)
      .bind(telegramChatId, now, workspaceId, sectionId)
      .run();
    return this.getSectionById(db, workspaceId, sectionId);
  },

  async updateSettings(
    db: D1Database,
    workspaceId: number,
    patch: {
      title?: string;
      timezone?: string;
      defaultReminderOffsets?: number[];
      classReminderMinutes?: number;
      sectionChangeLocked?: boolean;
      allowPrivateRegistration?: boolean;
      primaryTelegramChatId?: number | null;
    },
  ): Promise<WorkspaceRecord> {
    const sets: string[] = ["updated_at = ?"];
    const args: unknown[] = [nowIso()];
    if (patch.title !== undefined) {
      sets.push("title = ?");
      args.push(patch.title);
    }
    if (patch.timezone !== undefined) {
      sets.push("timezone = ?");
      args.push(patch.timezone);
    }
    if (patch.defaultReminderOffsets !== undefined) {
      sets.push("default_reminder_offsets_json = ?");
      args.push(JSON.stringify(patch.defaultReminderOffsets));
    }
    if (patch.classReminderMinutes !== undefined) {
      sets.push("class_reminder_minutes = ?");
      args.push(patch.classReminderMinutes);
    }
    if (patch.sectionChangeLocked !== undefined) {
      sets.push("section_change_locked = ?");
      args.push(patch.sectionChangeLocked ? 1 : 0);
    }
    if (patch.allowPrivateRegistration !== undefined) {
      sets.push("allow_private_registration = ?");
      args.push(patch.allowPrivateRegistration ? 1 : 0);
    }
    if (patch.primaryTelegramChatId !== undefined) {
      sets.push("primary_telegram_chat_id = ?");
      args.push(patch.primaryTelegramChatId);
    }
    args.push(workspaceId);
    await db.prepare(`UPDATE workspaces SET ${sets.join(", ")} WHERE id = ?`).bind(...args).run();

    const updated = await this.getById(db, workspaceId);
    if (!updated) throw new Error("Failed to read back updated workspace");
    return updated;
  },

  async resolveForChat(db: D1Database, chatId?: number | null, explicitWorkspaceId?: number | null): Promise<WorkspaceRecord> {
    if (explicitWorkspaceId) {
      const ws = await this.getById(db, explicitWorkspaceId);
      if (ws) {
        await this.ensureDefaultSections(db, ws.id);
        return ws;
      }
    }
    if (chatId) {
      const grp = await db.prepare(`SELECT * FROM groups WHERE telegram_chat_id = ?`).bind(chatId).first<GroupRecord>();
      if (grp?.workspace_id) {
        const ws = await this.getById(db, grp.workspace_id);
        if (ws) {
          await this.ensureDefaultSections(db, ws.id);
          return ws;
        }
      }
      if (grp && grp.chat_type !== "private") {
        let offsets: number[] = [...DEFAULT_REMINDER_OFFSETS_MINUTES];
        try {
          const parsed = JSON.parse(grp.default_reminder_offsets_json) as number[];
          if (Array.isArray(parsed) && parsed.length > 0) offsets = parsed;
        } catch {
          // keep default
        }
        const ws = await this.ensureDefault(db, {
          slug: `tg-${Math.abs(grp.telegram_chat_id)}`,
          title: grp.title || "کلاس دانشگاه",
          timezone: grp.timezone || "Asia/Tehran",
          primaryTelegramChatId: grp.is_authorized === 1 ? grp.telegram_chat_id : null,
          classReminderMinutes: grp.class_reminder_minutes ?? 30,
          defaultReminderOffsets: offsets,
        });
        await db
          .prepare(`UPDATE groups SET workspace_id = ?, updated_at = ? WHERE telegram_chat_id = ?`)
          .bind(ws.id, nowIso(), grp.telegram_chat_id)
          .run();
        return ws;
      }
    }
    return this.ensureDefault(db);
  },
};

export const GroupAndUserRepo = {
  async upsertUser(db: D1Database, user: TelegramUser, options?: { isPrivateChat?: boolean }): Promise<UserRecord> {
    const now = nowIso();
    const displayName = buildDisplayName(user);
    const privateChatId = options?.isPrivateChat ? user.id : null;
    const dmStartedAt = options?.isPrivateChat ? now : null;
    const resetBlocked = options?.isPrivateChat ? 0 : null;

    await db
      .prepare(
        `INSERT INTO users (
           telegram_user_id, username, first_name, last_name, display_name, language,
           private_chat_id, dm_started_at, dm_notifications_enabled, dm_blocked, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, 'fa', ?, ?, 1, 0, ?, ?)
         ON CONFLICT(telegram_user_id) DO UPDATE SET
           username = excluded.username,
           first_name = excluded.first_name,
           last_name = excluded.last_name,
           display_name = excluded.display_name,
           private_chat_id = COALESCE(excluded.private_chat_id, users.private_chat_id),
           dm_started_at = COALESCE(users.dm_started_at, excluded.dm_started_at),
           dm_blocked = CASE WHEN ? IS NOT NULL THEN ? ELSE users.dm_blocked END,
           updated_at = excluded.updated_at`,
      )
      .bind(
        user.id,
        user.username ?? null,
        user.first_name ?? null,
        user.last_name ?? null,
        displayName,
        privateChatId,
        dmStartedAt,
        now,
        now,
        resetBlocked,
        resetBlocked,
      )
      .run();

    const record = await this.getUser(db, user.id);
    if (!record) throw new Error("Failed to upsert user");
    return record;
  },

  async getUser(db: D1Database, userId: number): Promise<UserRecord | null> {
    return db.prepare(`SELECT * FROM users WHERE telegram_user_id = ?`).bind(userId).first<UserRecord>();
  },

  async updateUserDmSettings(
    db: D1Database,
    userId: number,
    patch: { dmNotificationsEnabled?: boolean; dmBlocked?: boolean; privateChatId?: number | null },
  ): Promise<UserRecord> {
    const sets: string[] = ["updated_at = ?"];
    const args: unknown[] = [nowIso()];
    if (patch.dmNotificationsEnabled !== undefined) {
      sets.push("dm_notifications_enabled = ?");
      args.push(patch.dmNotificationsEnabled ? 1 : 0);
    }
    if (patch.dmBlocked !== undefined) {
      sets.push("dm_blocked = ?");
      args.push(patch.dmBlocked ? 1 : 0);
    }
    if (patch.privateChatId !== undefined) {
      sets.push("private_chat_id = ?");
      args.push(patch.privateChatId);
    }
    args.push(userId);
    await db.prepare(`UPDATE users SET ${sets.join(", ")} WHERE telegram_user_id = ?`).bind(...args).run();
    const row = await this.getUser(db, userId);
    if (!row) throw new Error("Failed to read back user DM settings");
    return row;
  },

  async getWorkspaceMember(db: D1Database, workspaceId: number, userId: number): Promise<WorkspaceMemberRecord | null> {
    return db
      .prepare(
        `SELECT wm.*, s.title AS section_title, s.code AS section_code
         FROM workspace_members wm
         LEFT JOIN academic_sections s ON s.id = wm.section_id
         WHERE wm.workspace_id = ? AND wm.user_id = ?`,
      )
      .bind(workspaceId, userId)
      .first<WorkspaceMemberRecord>();
  },

  async upsertWorkspaceMember(
    db: D1Database,
    workspaceId: number,
    userId: number,
    patch: {
      role?: WorkspaceRole;
      sectionId?: number | null;
      isGroupVerified?: boolean;
      sectionLocked?: boolean;
    },
  ): Promise<WorkspaceMemberRecord> {
    const existing = await this.getWorkspaceMember(db, workspaceId, userId);
    const now = nowIso();
    const role = patch.role ?? existing?.role ?? "student";
    const sectionId = patch.sectionId !== undefined ? patch.sectionId : (existing?.section_id ?? null);
    const isGroupVerified =
      patch.isGroupVerified !== undefined
        ? patch.isGroupVerified
          ? 1
          : 0
        : (existing?.is_group_verified ?? 0);
    const sectionLocked =
      patch.sectionLocked !== undefined
        ? patch.sectionLocked
          ? 1
          : 0
        : (existing?.section_locked ?? 0);

    await db
      .prepare(
        `INSERT INTO workspace_members (workspace_id, user_id, role, section_id, is_group_verified, section_locked, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, user_id) DO UPDATE SET
           role = excluded.role,
           section_id = excluded.section_id,
           is_group_verified = excluded.is_group_verified,
           section_locked = excluded.section_locked,
           updated_at = excluded.updated_at`,
      )
      .bind(workspaceId, userId, role, sectionId, isGroupVerified, sectionLocked, now, now)
      .run();

    const verified = await this.getWorkspaceMember(db, workspaceId, userId);
    if (!verified) throw new Error("Failed to read back workspace member");
    return verified;
  },

  async listWorkspaceMembers(
    db: D1Database,
    workspaceId: number,
  ): Promise<Array<WorkspaceMemberRecord & { display_name: string; username: string | null; private_chat_id: number | null; dm_notifications_enabled: number; dm_blocked: number }>> {
    const res = await db
      .prepare(
        `SELECT wm.*, s.title AS section_title, s.code AS section_code,
                u.display_name, u.username, u.private_chat_id, u.dm_notifications_enabled, u.dm_blocked
         FROM workspace_members wm
         JOIN users u ON u.telegram_user_id = wm.user_id
         LEFT JOIN academic_sections s ON s.id = wm.section_id
         WHERE wm.workspace_id = ?
         ORDER BY CASE wm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'student' THEN 2 ELSE 3 END, wm.updated_at DESC`,
      )
      .bind(workspaceId)
      .all<WorkspaceMemberRecord & { display_name: string; username: string | null; private_chat_id: number | null; dm_notifications_enabled: number; dm_blocked: number }>();
    return res.results;
  },

  async listSectionDmRecipients(
    db: D1Database,
    workspaceId: number,
    sectionId: number | null,
  ): Promise<Array<{ user_id: number; private_chat_id: number; display_name: string }>> {
    const sectionFilter = sectionId !== null ? `AND wm.section_id = ?` : "";
    const stmt = db.prepare(
      `SELECT wm.user_id, u.private_chat_id, u.display_name
       FROM workspace_members wm
       JOIN users u ON u.telegram_user_id = wm.user_id
       WHERE wm.workspace_id = ?
         AND wm.role != 'banned'
         ${sectionFilter}
         AND u.private_chat_id IS NOT NULL
         AND u.dm_notifications_enabled = 1
         AND u.dm_blocked = 0`,
    );
    const bound = sectionId !== null ? stmt.bind(workspaceId, sectionId) : stmt.bind(workspaceId);
    const res = await bound.all<{ user_id: number; private_chat_id: number; display_name: string }>();
    return res.results;
  },

  async getGroup(db: D1Database, chatId: number): Promise<GroupRecord | null> {
    return db.prepare(`SELECT * FROM groups WHERE telegram_chat_id = ?`).bind(chatId).first<GroupRecord>();
  },

  async listAuthorizedGroups(db: D1Database): Promise<GroupRecord[]> {
    const res = await db
      .prepare(`SELECT * FROM groups WHERE is_authorized = 1 AND chat_type IN ('group', 'supergroup') ORDER BY created_at ASC`)
      .all<GroupRecord>();
    return res.results;
  },

  async countAuthorizedGroups(db: D1Database): Promise<number> {
    const row = await db
      .prepare(`SELECT COUNT(*) as cnt FROM groups WHERE is_authorized = 1 AND chat_type IN ('group', 'supergroup')`)
      .first<{ cnt: number }>();
    return row?.cnt ?? 0;
  },

  async upsertGroup(
    db: D1Database,
    chat: Pick<TelegramChat, "id" | "title" | "type">,
    options?: { timezone?: string; isAuthorized?: boolean; workspaceId?: number | null; sectionId?: number | null },
  ): Promise<GroupRecord> {
    const now = nowIso();
    const chatType = chat.type === "channel" ? "supergroup" : chat.type;
    const isAuth = options?.isAuthorized ? 1 : 0;
    const tz = options?.timezone ?? "Asia/Tehran";
    await db
      .prepare(
        `INSERT INTO groups (
           telegram_chat_id, title, chat_type, timezone, language, is_authorized,
           default_reminder_offsets_json, class_reminder_minutes, settings_json,
           workspace_id, section_id, created_at, updated_at
         ) VALUES (?, ?, ?, ?, 'fa', ?, ?, 30, '{}', ?, ?, ?, ?)
         ON CONFLICT(telegram_chat_id) DO UPDATE SET
           title = COALESCE(excluded.title, groups.title),
           chat_type = excluded.chat_type,
           is_authorized = CASE WHEN excluded.is_authorized = 1 THEN 1 ELSE groups.is_authorized END,
           workspace_id = COALESCE(excluded.workspace_id, groups.workspace_id),
           section_id = CASE WHEN ? THEN excluded.section_id ELSE groups.section_id END,
           updated_at = excluded.updated_at`,
      )
      .bind(
        chat.id,
        chat.title ?? null,
        chatType,
        tz,
        isAuth,
        JSON.stringify([...DEFAULT_REMINDER_OFFSETS_MINUTES]),
        options?.workspaceId ?? null,
        options?.sectionId ?? null,
        now,
        now,
        options?.sectionId !== undefined ? 1 : 0,
      )
      .run();

    const row = await this.getGroup(db, chat.id);
    if (!row) throw new Error("Failed to upsert group");
    return row;
  },

  async updateGroupSettings(
    db: D1Database,
    chatId: number,
    patch: {
      timezone?: string;
      defaultReminderOffsets?: number[];
      classReminderMinutes?: number;
      isAuthorized?: boolean;
      workspaceId?: number | null;
      sectionId?: number | null;
    },
  ): Promise<void> {
    const sets: string[] = ["updated_at = ?"];
    const args: unknown[] = [nowIso()];
    if (patch.timezone !== undefined) {
      sets.push("timezone = ?");
      args.push(patch.timezone);
    }
    if (patch.defaultReminderOffsets !== undefined) {
      sets.push("default_reminder_offsets_json = ?");
      args.push(JSON.stringify(patch.defaultReminderOffsets));
    }
    if (patch.classReminderMinutes !== undefined) {
      sets.push("class_reminder_minutes = ?");
      args.push(patch.classReminderMinutes);
    }
    if (patch.isAuthorized !== undefined) {
      sets.push("is_authorized = ?");
      args.push(patch.isAuthorized ? 1 : 0);
    }
    if (patch.workspaceId !== undefined) {
      sets.push("workspace_id = ?");
      args.push(patch.workspaceId);
    }
    if (patch.sectionId !== undefined) {
      sets.push("section_id = ?");
      args.push(patch.sectionId);
    }
    args.push(chatId);
    await db.prepare(`UPDATE groups SET ${sets.join(", ")} WHERE telegram_chat_id = ?`).bind(...args).run();

    const grp = await this.getGroup(db, chatId);
    if (grp?.workspace_id) {
      await WorkspaceRepo.updateSettings(db, grp.workspace_id, {
        timezone: patch.timezone,
        defaultReminderOffsets: patch.defaultReminderOffsets,
        classReminderMinutes: patch.classReminderMinutes,
      });
    }
  },

  async getMember(db: D1Database, chatId: number, userId: number): Promise<GroupMemberRecord | null> {
    return db
      .prepare(`SELECT * FROM group_members WHERE chat_id = ? AND user_id = ?`)
      .bind(chatId, userId)
      .first<GroupMemberRecord>();
  },

  async upsertMember(
    db: D1Database,
    chatId: number,
    userId: number,
    role: MemberRole,
    addedBy: number | null,
  ): Promise<GroupMemberRecord> {
    const now = nowIso();
    await db
      .prepare(
        `INSERT INTO group_members (chat_id, user_id, role, is_verified, added_by, created_at, updated_at)
         VALUES (?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT(chat_id, user_id) DO UPDATE SET
           role = excluded.role,
           is_verified = 1,
           added_by = COALESCE(excluded.added_by, group_members.added_by),
           updated_at = excluded.updated_at`,
      )
      .bind(chatId, userId, role, addedBy, now, now)
      .run();

    const member = await this.getMember(db, chatId, userId);
    if (!member) throw new Error("Failed to upsert member");
    return member;
  },

  async listMembers(
    db: D1Database,
    chatId: number,
  ): Promise<Array<GroupMemberRecord & { display_name: string; username: string | null }>> {
    const res = await db
      .prepare(
        `SELECT gm.*, u.display_name, u.username
         FROM group_members gm
         JOIN users u ON u.telegram_user_id = gm.user_id
         WHERE gm.chat_id = ?
         ORDER BY CASE gm.role WHEN 'admin' THEN 0 WHEN 'student' THEN 1 ELSE 2 END, gm.updated_at DESC`,
      )
      .bind(chatId)
      .all<GroupMemberRecord & { display_name: string; username: string | null }>();
    return res.results;
  },

  async findUserAuthorizedGroups(
    db: D1Database,
    userId: number,
  ): Promise<Array<GroupRecord & { member_role: MemberRole }>> {
    const res = await db
      .prepare(
        `SELECT g.*, gm.role AS member_role
         FROM groups g
         JOIN group_members gm ON gm.chat_id = g.telegram_chat_id
         WHERE gm.user_id = ? AND gm.role != 'banned' AND g.is_authorized = 1
         ORDER BY g.updated_at DESC`,
      )
      .bind(userId)
      .all<GroupRecord & { member_role: MemberRole }>();
    return res.results;
  },
};

export const CourseAndProfessorRepo = {
  async upsertProfessor(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    name: string,
    aliases: string[] = [],
    contactInfo?: string | null,
    isWorkspaceId = false,
  ): Promise<ProfessorRecord> {
    const ws = isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    const now = nowIso();
    const cleanName = normalizePersianText(name);
    const norm = normalizeLookupKey(cleanName) || cleanName.toLowerCase();
    await db
      .prepare(
        `INSERT INTO professors (workspace_id, chat_id, name, normalized_name, aliases_json, contact_info, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(workspace_id, normalized_name) DO UPDATE SET
           name = excluded.name,
           aliases_json = CASE WHEN excluded.aliases_json != '[]' THEN excluded.aliases_json ELSE professors.aliases_json END,
           contact_info = COALESCE(excluded.contact_info, professors.contact_info),
           updated_at = excluded.updated_at`,
      )
      .bind(ws.id, isWorkspaceId ? ws.primary_telegram_chat_id : scopeIdOrWorkspaceId, cleanName, norm, JSON.stringify(aliases), contactInfo ?? null, now, now)
      .run();

    const row = await db
      .prepare(`SELECT * FROM professors WHERE workspace_id = ? AND normalized_name = ?`)
      .bind(ws.id, norm)
      .first<ProfessorRecord>();
    if (!row) throw new Error("Failed to read back saved professor");
    return row;
  },

  async listProfessors(db: D1Database, scopeIdOrWorkspaceId: number, isWorkspaceId = false): Promise<ProfessorRecord[]> {
    const ws = isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    const res = await db
      .prepare(`SELECT * FROM professors WHERE workspace_id = ? ORDER BY name ASC`)
      .bind(ws.id)
      .all<ProfessorRecord>();
    return res.results;
  },

  async findProfessorByQuery(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    query: string,
    isWorkspaceId = false,
  ): Promise<ProfessorRecord | null> {
    const normQ = normalizeLookupKey(query);
    if (!normQ) return null;
    const professors = await this.listProfessors(db, scopeIdOrWorkspaceId, isWorkspaceId);
    for (const prof of professors) {
      if (prof.normalized_name === normQ) return prof;
    }
    for (const prof of professors) {
      if (prof.normalized_name.includes(normQ) || normQ.includes(prof.normalized_name)) return prof;
      try {
        const aliases = JSON.parse(prof.aliases_json) as string[];
        if (aliases.some((a) => normalizeLookupKey(a) === normQ || normQ.includes(normalizeLookupKey(a)))) {
          return prof;
        }
      } catch {
        // ignore invalid alias JSON
      }
    }
    return null;
  },

  async createOrUpdateCourse(
    db: D1Database,
    params: {
      workspaceId?: number;
      chatId?: number | null;
      sectionId?: number | null;
      title: string;
      slug?: string;
      code?: string | null;
      professorId?: number | null;
      notes?: string | null;
      aliases?: string[];
      createdBy?: number | null;
    },
  ): Promise<CourseRecord> {
    const ws = await WorkspaceRepo.resolveForChat(db, params.chatId, params.workspaceId);
    const now = nowIso();
    const cleanTitle = normalizePersianText(params.title);
    const normTitle = normalizeLookupKey(cleanTitle) || cleanTitle.toLowerCase();

    const existing = await db
      .prepare(`SELECT * FROM courses WHERE workspace_id = ? AND normalized_title = ?`)
      .bind(ws.id, normTitle)
      .first<CourseRecord>();

    if (existing) {
      // If a course previously belonged to one section and is now registered for another section (or all sections),
      // keep it shared (section_id = NULL) while its schedules stay isolated per section.
      let nextSectionId = existing.section_id;
      if (params.sectionId === null) {
        nextSectionId = null;
      } else if (params.sectionId !== undefined && existing.section_id !== null && existing.section_id !== params.sectionId) {
        nextSectionId = null;
      }

      await db
        .prepare(
          `UPDATE courses
           SET code = COALESCE(?, code),
               professor_id = COALESCE(?, professor_id),
               notes = COALESCE(?, notes),
               section_id = ?,
               is_active = 1,
               updated_at = ?
           WHERE id = ? AND workspace_id = ?`,
        )
        .bind(params.code ?? null, params.professorId ?? null, params.notes ?? null, nextSectionId, now, existing.id, ws.id)
        .run();

      const updated = await this.getCourseById(db, ws.id, existing.id, true);
      if (!updated || updated.is_active !== 1 || updated.normalized_title !== normTitle) {
        throw new Error("Failed to verify updated course persistence");
      }
      return updated;
    }

    // Generate collision-safe slug inside workspace
    const baseSlug = toSafeSlug(params.slug || cleanTitle, "course");
    let slug = baseSlug;
    let suffix = 2;
    while (true) {
      const conflict = await db
        .prepare(`SELECT id FROM courses WHERE workspace_id = ? AND slug = ?`)
        .bind(ws.id, slug)
        .first<{ id: number }>();
      if (!conflict) break;
      slug = `${baseSlug.slice(0, 42)}-${suffix++}`;
    }

    const res = await db
      .prepare(
        `INSERT INTO courses (
           workspace_id, chat_id, section_id, code, slug, title, normalized_title,
           aliases_json, professor_id, notes, is_active, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .bind(
        ws.id,
        params.chatId ?? ws.primary_telegram_chat_id ?? null,
        params.sectionId ?? null,
        params.code ?? null,
        slug,
        cleanTitle,
        normTitle,
        JSON.stringify(params.aliases ?? []),
        params.professorId ?? null,
        params.notes ?? null,
        params.createdBy ?? null,
        now,
        now,
      )
      .run();

    const row = await this.getCourseById(db, ws.id, res.meta.last_row_id, true);
    if (!row || row.normalized_title !== normTitle || row.workspace_id !== ws.id) {
      throw new Error("Failed to verify newly inserted course persistence");
    }
    return row;
  },

  async listCourses(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    options?: boolean | { activeOnly?: boolean; sectionId?: number | null; isWorkspaceId?: boolean },
  ): Promise<CourseRecord[]> {
    const opts = typeof options === "boolean" ? { activeOnly: options } : (options ?? {});
    const activeOnly = opts.activeOnly ?? true;
    const ws = opts.isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);

    const conds: string[] = ["c.workspace_id = ?"];
    const args: unknown[] = [ws.id];
    if (activeOnly) conds.push("c.is_active = 1");
    if (opts.sectionId !== undefined && opts.sectionId !== null) {
      conds.push("(c.section_id IS NULL OR c.section_id = ?)");
      args.push(opts.sectionId);
    }

    const res = await db
      .prepare(
        `SELECT c.*, p.name AS professor_name, s.title AS section_title
         FROM courses c
         LEFT JOIN professors p ON p.id = c.professor_id
         LEFT JOIN academic_sections s ON s.id = c.section_id
         WHERE ${conds.join(" AND ")}
         ORDER BY c.title ASC`,
      )
      .bind(...args)
      .all<CourseRecord>();
    return res.results;
  },

  async getCourseById(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    courseId: number,
    isWorkspaceId = false,
  ): Promise<CourseRecord | null> {
    const ws = isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    return db
      .prepare(
        `SELECT c.*, p.name AS professor_name, s.title AS section_title
         FROM courses c
         LEFT JOIN professors p ON p.id = c.professor_id
         LEFT JOIN academic_sections s ON s.id = c.section_id
         WHERE c.workspace_id = ? AND c.id = ?`,
      )
      .bind(ws.id, courseId)
      .first<CourseRecord>();
  },

  async findCourseByQuery(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    query: string,
    isWorkspaceId = false,
  ): Promise<CourseRecord | null> {
    const normQ = normalizeLookupKey(query);
    if (!normQ) return null;
    const courses = await this.listCourses(db, scopeIdOrWorkspaceId, { activeOnly: true, isWorkspaceId });
    for (const c of courses) {
      if (c.normalized_title === normQ || c.slug === toSafeSlug(query, "")) return c;
    }
    for (const c of courses) {
      if (c.normalized_title.includes(normQ) || normQ.includes(c.normalized_title)) return c;
      try {
        const aliases = JSON.parse(c.aliases_json) as string[];
        if (
          aliases.some((a) => {
            const na = normalizeLookupKey(a);
            return na && (na === normQ || normQ.includes(na) || na.includes(normQ));
          })
        ) {
          return c;
        }
      } catch {
        // ignore invalid alias JSON
      }
    }
    return null;
  },

  async deleteCourse(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    courseId: number,
    isWorkspaceId = false,
  ): Promise<boolean> {
    const ws = isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    const res = await db
      .prepare(`UPDATE courses SET is_active = 0, updated_at = ? WHERE workspace_id = ? AND id = ?`)
      .bind(nowIso(), ws.id, courseId)
      .run();
    return (res.meta.changes ?? 0) === 1;
  },
};

export const ScheduleRepo = {
  async create(
    db: D1Database,
    params: {
      workspaceId?: number;
      chatId?: number | null;
      courseId: number;
      sectionId?: number | null;
      professorId?: number | null;
      weekday: number;
      startTime: string;
      endTime: string;
      location?: string | null;
      notes?: string | null;
      timezone: string;
      recurrence?: "weekly" | "even_weeks" | "odd_weeks";
      createdBy?: number | null;
    },
  ): Promise<ClassScheduleRecord> {
    const ws = await WorkspaceRepo.resolveForChat(db, params.chatId, params.workspaceId);
    const now = nowIso();
    const res = await db
      .prepare(
        `INSERT INTO class_schedules (
           workspace_id, chat_id, course_id, section_id, professor_id, weekday,
           start_time, end_time, location, notes, timezone, recurrence, is_active,
           created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .bind(
        ws.id,
        params.chatId ?? ws.primary_telegram_chat_id ?? null,
        params.courseId,
        params.sectionId ?? null,
        params.professorId ?? null,
        params.weekday,
        params.startTime,
        params.endTime,
        params.location ?? null,
        params.notes ?? null,
        params.timezone,
        params.recurrence ?? "weekly",
        params.createdBy ?? null,
        now,
        now,
      )
      .run();

    const id = res.meta.last_row_id;
    const row = await this.getById(db, ws.id, id, true);
    if (
      !row ||
      row.course_id !== params.courseId ||
      row.weekday !== params.weekday ||
      row.start_time !== params.startTime ||
      row.end_time !== params.endTime ||
      (params.sectionId ?? null) !== row.section_id
    ) {
      throw new Error("Failed to verify persisted class schedule");
    }
    return row;
  },

  async getById(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    id: number,
    isWorkspaceId = false,
  ): Promise<ClassScheduleRecord | null> {
    const ws = isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    return db
      .prepare(
        `SELECT s.*, c.title AS course_title, c.slug AS course_slug,
                COALESCE(p.name, cp.name) AS professor_name,
                sec.title AS section_title, sec.code AS section_code
         FROM class_schedules s
         JOIN courses c ON c.id = s.course_id
         LEFT JOIN professors p ON p.id = s.professor_id
         LEFT JOIN professors cp ON cp.id = c.professor_id
         LEFT JOIN academic_sections sec ON sec.id = s.section_id
         WHERE s.workspace_id = ? AND s.id = ? AND s.is_active = 1`,
      )
      .bind(ws.id, id)
      .first<ClassScheduleRecord>();
  },

  async list(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    options?: number | { weekday?: number; sectionId?: number | null; exactSectionOnly?: boolean; isWorkspaceId?: boolean },
  ): Promise<ClassScheduleRecord[]> {
    const opts = typeof options === "number" ? { weekday: options } : (options ?? {});
    const ws = opts.isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);

    const conds: string[] = ["s.workspace_id = ?", "s.is_active = 1", "c.is_active = 1"];
    const args: unknown[] = [ws.id];

    if (opts.weekday !== undefined) {
      conds.push("s.weekday = ?");
      args.push(opts.weekday);
    }
    if (opts.sectionId !== undefined && opts.sectionId !== null) {
      if (opts.exactSectionOnly) {
        conds.push("s.section_id = ?");
        args.push(opts.sectionId);
      } else {
        conds.push("(s.section_id IS NULL OR s.section_id = ?)");
        args.push(opts.sectionId);
      }
    }

    const res = await db
      .prepare(
        `SELECT s.*, c.title AS course_title, c.slug AS course_slug,
                COALESCE(p.name, cp.name) AS professor_name,
                sec.title AS section_title, sec.code AS section_code
         FROM class_schedules s
         JOIN courses c ON c.id = s.course_id
         LEFT JOIN professors p ON p.id = s.professor_id
         LEFT JOIN professors cp ON cp.id = c.professor_id
         LEFT JOIN academic_sections sec ON sec.id = s.section_id
         WHERE ${conds.join(" AND ")}
         ORDER BY s.weekday ASC, s.start_time ASC, s.section_id ASC`,
      )
      .bind(...args)
      .all<ClassScheduleRecord>();
    return res.results;
  },

  async listAllActiveForAdvanceReminders(db: D1Database): Promise<
    Array<
      ClassScheduleRecord & {
        workspace_timezone: string;
        class_reminder_minutes: number;
        primary_telegram_chat_id: number | null;
        section_telegram_chat_id: number | null;
      }
    >
  > {
    const res = await db
      .prepare(
        `SELECT s.*, c.title AS course_title, c.slug AS course_slug,
                COALESCE(p.name, cp.name) AS professor_name,
                sec.title AS section_title, sec.code AS section_code,
                sec.telegram_chat_id AS section_telegram_chat_id,
                w.timezone AS workspace_timezone, w.class_reminder_minutes, w.primary_telegram_chat_id
         FROM class_schedules s
         JOIN workspaces w ON w.id = s.workspace_id
         JOIN courses c ON c.id = s.course_id
         LEFT JOIN professors p ON p.id = s.professor_id
         LEFT JOIN professors cp ON cp.id = c.professor_id
         LEFT JOIN academic_sections sec ON sec.id = s.section_id
         WHERE w.class_reminder_minutes > 0 AND s.is_active = 1 AND c.is_active = 1`,
      )
      .all<
        ClassScheduleRecord & {
          workspace_timezone: string;
          class_reminder_minutes: number;
          primary_telegram_chat_id: number | null;
          section_telegram_chat_id: number | null;
        }
      >();
    return res.results;
  },

  async update(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    id: number,
    patch: {
      weekday?: number;
      startTime?: string;
      endTime?: string;
      sectionId?: number | null;
      location?: string | null;
      notes?: string | null;
      isWorkspaceId?: boolean;
    },
  ): Promise<boolean> {
    const ws = patch.isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    const sets: string[] = ["updated_at = ?"];
    const args: unknown[] = [nowIso()];
    if (patch.weekday !== undefined) {
      sets.push("weekday = ?");
      args.push(patch.weekday);
    }
    if (patch.startTime !== undefined) {
      sets.push("start_time = ?");
      args.push(patch.startTime);
    }
    if (patch.endTime !== undefined) {
      sets.push("end_time = ?");
      args.push(patch.endTime);
    }
    if (patch.sectionId !== undefined) {
      sets.push("section_id = ?");
      args.push(patch.sectionId);
    }
    if (patch.location !== undefined) {
      sets.push("location = ?");
      args.push(patch.location);
    }
    if (patch.notes !== undefined) {
      sets.push("notes = ?");
      args.push(patch.notes);
    }
    args.push(ws.id, id);
    const res = await db
      .prepare(`UPDATE class_schedules SET ${sets.join(", ")} WHERE workspace_id = ? AND id = ?`)
      .bind(...args)
      .run();
    if ((res.meta.changes ?? 0) !== 1) return false;
    const verified = await this.getById(db, ws.id, id, true);
    return Boolean(verified);
  },

  async delete(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    id: number,
    isWorkspaceId = false,
  ): Promise<boolean> {
    const ws = isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    const res = await db
      .prepare(`UPDATE class_schedules SET is_active = 0, updated_at = ? WHERE workspace_id = ? AND id = ?`)
      .bind(nowIso(), ws.id, id)
      .run();
    return (res.meta.changes ?? 0) === 1;
  },
};

export const AssignmentRepo = {
  async create(
    db: D1Database,
    params: {
      workspaceId?: number;
      chatId?: number | null;
      sectionId?: number | null;
      visibilityScope?: VisibilityScope;
      courseId?: number | null;
      professorId?: number | null;
      recordType: RecordType;
      title: string;
      description?: string | null;
      courseNameCache?: string | null;
      professorNameCache?: string | null;
      dueAtUtc?: string | null;
      hasExplicitTime?: boolean;
      timezone: string;
      sourceMessageId?: number | null;
      sourceChatId?: number | null;
      sourceText?: string | null;
      reminderOffsets: number[];
      createdBy: number;
    },
  ): Promise<AssignmentRecord> {
    const ws = await WorkspaceRepo.resolveForChat(db, params.chatId, params.workspaceId);
    const now = nowIso();
    const visibilityScope: VisibilityScope =
      params.visibilityScope ?? (params.sectionId ? "section" : "shared");

    const res = await db
      .prepare(
        `INSERT INTO assignments (
           workspace_id, chat_id, section_id, visibility_scope, course_id, professor_id, record_type, title, description,
           course_name_cache, professor_name_cache, due_at_utc, has_explicit_time,
           timezone, source_message_id, source_chat_id, source_text,
           reminder_offsets_json, status, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .bind(
        ws.id,
        params.chatId ?? ws.primary_telegram_chat_id ?? null,
        params.sectionId ?? null,
        visibilityScope,
        params.courseId ?? null,
        params.professorId ?? null,
        params.recordType,
        params.title,
        params.description ?? null,
        params.courseNameCache ?? null,
        params.professorNameCache ?? null,
        params.dueAtUtc ?? null,
        params.hasExplicitTime ? 1 : 0,
        params.timezone,
        params.sourceMessageId ?? null,
        params.sourceChatId ?? null,
        params.sourceText ?? null,
        JSON.stringify(params.reminderOffsets),
        params.createdBy,
        now,
        now,
      )
      .run();

    const row = await this.getById(db, ws.id, res.meta.last_row_id, true);
    if (!row || row.title !== params.title || row.workspace_id !== ws.id || (params.sectionId ?? null) !== row.section_id) {
      throw new Error("Failed to verify persisted assignment");
    }
    return row;
  },

  async getById(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    id: number,
    isWorkspaceId = false,
  ): Promise<AssignmentRecord | null> {
    const ws = isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    return db
      .prepare(
        `SELECT a.*, c.title AS course_title, COALESCE(p.name, cp.name) AS professor_name,
                u.display_name AS creator_name, sec.title AS section_title
         FROM assignments a
         LEFT JOIN courses c ON c.id = a.course_id
         LEFT JOIN professors p ON p.id = a.professor_id
         LEFT JOIN professors cp ON cp.id = c.professor_id
         LEFT JOIN users u ON u.telegram_user_id = a.created_by
         LEFT JOIN academic_sections sec ON sec.id = a.section_id
         WHERE a.workspace_id = ? AND a.id = ?`,
      )
      .bind(ws.id, id)
      .first<AssignmentRecord>();
  },

  async list(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    options?: {
      isWorkspaceId?: boolean;
      status?: AssignmentStatus | "all";
      courseId?: number;
      professorId?: number;
      createdBy?: number;
      sectionId?: number | null;
      viewerUserId?: number;
      fromUtc?: string;
      toUtc?: string;
      onlyWithDue?: boolean;
      limit?: number;
    },
  ): Promise<AssignmentRecord[]> {
    const ws = options?.isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);

    const conds: string[] = ["a.workspace_id = ?"];
    const args: unknown[] = [ws.id];

    if (options?.status && options.status !== "all") {
      conds.push("a.status = ?");
      args.push(options.status);
    } else if (!options?.status) {
      conds.push("a.status = 'active'");
    }
    if (options?.courseId !== undefined) {
      conds.push("a.course_id = ?");
      args.push(options.courseId);
    }
    if (options?.professorId !== undefined) {
      conds.push("a.professor_id = ?");
      args.push(options.professorId);
    }
    if (options?.createdBy !== undefined) {
      conds.push("a.created_by = ?");
      args.push(options.createdBy);
    }
    if (options?.sectionId !== undefined && options.sectionId !== null) {
      conds.push("(a.section_id IS NULL OR a.section_id = ?)");
      args.push(options.sectionId);
    }
    if (options?.viewerUserId !== undefined) {
      conds.push("(a.visibility_scope != 'personal' OR a.created_by = ?)");
      args.push(options.viewerUserId);
    }
    if (options?.onlyWithDue) {
      conds.push("a.due_at_utc IS NOT NULL");
    }
    if (options?.fromUtc) {
      conds.push("a.due_at_utc >= ?");
      args.push(options.fromUtc);
    }
    if (options?.toUtc) {
      conds.push("a.due_at_utc <= ?");
      args.push(options.toUtc);
    }

    const limit = Math.min(options?.limit ?? 30, 100);
    args.push(limit);

    const res = await db
      .prepare(
        `SELECT a.*, c.title AS course_title, COALESCE(p.name, cp.name) AS professor_name,
                u.display_name AS creator_name, sec.title AS section_title
         FROM assignments a
         LEFT JOIN courses c ON c.id = a.course_id
         LEFT JOIN professors p ON p.id = a.professor_id
         LEFT JOIN professors cp ON cp.id = c.professor_id
         LEFT JOIN users u ON u.telegram_user_id = a.created_by
         LEFT JOIN academic_sections sec ON sec.id = a.section_id
         WHERE ${conds.join(" AND ")}
         ORDER BY CASE WHEN a.due_at_utc IS NULL THEN 1 ELSE 0 END, a.due_at_utc ASC, a.created_at DESC
         LIMIT ?`,
      )
      .bind(...args)
      .all<AssignmentRecord>();
    return res.results;
  },

  async search(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    query: string,
    limit = 10,
    options?: { isWorkspaceId?: boolean; sectionId?: number | null; viewerUserId?: number },
  ): Promise<AssignmentRecord[]> {
    const ws = options?.isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    const clean = normalizePersianText(query);
    const pattern = `%${clean}%`;

    const conds: string[] = [
      "a.workspace_id = ?",
      "a.status != 'canceled'",
      `(a.title LIKE ? OR COALESCE(a.description, '') LIKE ?
        OR COALESCE(a.course_name_cache, '') LIKE ? OR COALESCE(c.title, '') LIKE ?
        OR COALESCE(a.professor_name_cache, '') LIKE ? OR COALESCE(p.name, '') LIKE ?
        OR COALESCE(a.source_text, '') LIKE ?)`,
    ];
    const args: unknown[] = [ws.id, pattern, pattern, pattern, pattern, pattern, pattern, pattern];

    if (options?.sectionId !== undefined && options.sectionId !== null) {
      conds.push("(a.section_id IS NULL OR a.section_id = ?)");
      args.push(options.sectionId);
    }
    if (options?.viewerUserId !== undefined) {
      conds.push("(a.visibility_scope != 'personal' OR a.created_by = ?)");
      args.push(options.viewerUserId);
    }
    args.push(limit);

    const res = await db
      .prepare(
        `SELECT a.*, c.title AS course_title, COALESCE(p.name, cp.name) AS professor_name,
                u.display_name AS creator_name, sec.title AS section_title
         FROM assignments a
         LEFT JOIN courses c ON c.id = a.course_id
         LEFT JOIN professors p ON p.id = a.professor_id
         LEFT JOIN professors cp ON cp.id = c.professor_id
         LEFT JOIN users u ON u.telegram_user_id = a.created_by
         LEFT JOIN academic_sections sec ON sec.id = a.section_id
         WHERE ${conds.join(" AND ")}
         ORDER BY a.created_at DESC
         LIMIT ?`,
      )
      .bind(...args)
      .all<AssignmentRecord>();
    return res.results;
  },

  async updateStatus(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    id: number,
    status: AssignmentStatus,
    isWorkspaceId = false,
  ): Promise<boolean> {
    const ws = isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    const res = await db
      .prepare(`UPDATE assignments SET status = ?, updated_at = ? WHERE workspace_id = ? AND id = ?`)
      .bind(status, nowIso(), ws.id, id)
      .run();
    return (res.meta.changes ?? 0) === 1;
  },

  async updateDueAndTitle(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    id: number,
    patch: {
      title?: string;
      description?: string | null;
      dueAtUtc?: string | null;
      hasExplicitTime?: boolean;
      sectionId?: number | null;
      visibilityScope?: VisibilityScope;
      reminderOffsets?: number[];
      isWorkspaceId?: boolean;
    },
  ): Promise<boolean> {
    const ws = patch.isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    const sets: string[] = ["updated_at = ?"];
    const args: unknown[] = [nowIso()];
    if (patch.title !== undefined) {
      sets.push("title = ?");
      args.push(patch.title);
    }
    if (patch.description !== undefined) {
      sets.push("description = ?");
      args.push(patch.description);
    }
    if (patch.dueAtUtc !== undefined) {
      sets.push("due_at_utc = ?");
      args.push(patch.dueAtUtc);
    }
    if (patch.hasExplicitTime !== undefined) {
      sets.push("has_explicit_time = ?");
      args.push(patch.hasExplicitTime ? 1 : 0);
    }
    if (patch.sectionId !== undefined) {
      sets.push("section_id = ?");
      args.push(patch.sectionId);
    }
    if (patch.visibilityScope !== undefined) {
      sets.push("visibility_scope = ?");
      args.push(patch.visibilityScope);
    }
    if (patch.reminderOffsets !== undefined) {
      sets.push("reminder_offsets_json = ?");
      args.push(JSON.stringify(patch.reminderOffsets));
    }
    args.push(ws.id, id);
    const res = await db
      .prepare(`UPDATE assignments SET ${sets.join(", ")} WHERE workspace_id = ? AND id = ?`)
      .bind(...args)
      .run();
    return (res.meta.changes ?? 0) === 1;
  },

  async expirePastDue(db: D1Database, nowUtc: string): Promise<number> {
    const res = await db
      .prepare(
        `UPDATE assignments
         SET status = 'expired', updated_at = ?
         WHERE status = 'active' AND due_at_utc IS NOT NULL AND due_at_utc < ?`,
      )
      .bind(nowUtc, nowUtc)
      .run();
    return res.meta.changes ?? 0;
  },
};

export const ReminderRepo = {
  async createAssignmentOffsetReminders(
    db: D1Database,
    assignment: AssignmentRecord,
    offsetsMinutes: number[],
    nowUtc = nowIso(),
  ): Promise<number> {
    if (!assignment.due_at_utc) return 0;
    const dueMs = new Date(assignment.due_at_utc).getTime();
    const nowMs = new Date(nowUtc).getTime();
    const uniqueOffsets = Array.from(new Set(offsetsMinutes.filter((m) => Number.isFinite(m) && m > 0)));
    const targetScope: ReminderTargetScope =
      assignment.visibility_scope === "personal"
        ? "personal"
        : assignment.section_id
          ? "section"
          : "shared";
    const stmts: D1PreparedStatement[] = [];

    for (const offsetMin of uniqueOffsets) {
      const triggerMs = dueMs - offsetMin * 60_000;
      if (triggerMs < nowMs - 120_000 || dueMs <= nowMs) continue;
      const effectiveTriggerIso = new Date(Math.max(triggerMs, nowMs)).toISOString();
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO reminders (
               workspace_id, chat_id, section_id, target_scope,
               assignment_id, class_schedule_id, reminder_type, title, message_text,
               offset_minutes, trigger_at_utc, occurrence_key, status, attempts, max_attempts,
               created_by, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, NULL, 'assignment_offset', ?, NULL, ?, ?, NULL, 'pending', 0, 5, ?, ?, ?)`,
          )
          .bind(
            assignment.workspace_id,
            assignment.chat_id,
            assignment.section_id,
            targetScope,
            assignment.id,
            assignment.title,
            offsetMin,
            effectiveTriggerIso,
            assignment.created_by,
            nowUtc,
            nowUtc,
          ),
      );
    }

    if (stmts.length === 0) return 0;
    const results = await db.batch(stmts);
    return results.reduce((sum, r) => sum + (r.meta.changes ?? 0), 0);
  },

  async createCustomReminder(
    db: D1Database,
    params: {
      workspaceId?: number;
      chatId?: number | null;
      sectionId?: number | null;
      targetScope?: ReminderTargetScope;
      title: string;
      messageText?: string | null;
      triggerAtUtc: string;
      createdBy: number;
      assignmentId?: number | null;
    },
  ): Promise<ReminderRecord> {
    const ws = await WorkspaceRepo.resolveForChat(db, params.chatId, params.workspaceId);
    const now = nowIso();
    const res = await db
      .prepare(
        `INSERT INTO reminders (
           workspace_id, chat_id, section_id, target_scope,
           assignment_id, class_schedule_id, reminder_type, title, message_text,
           offset_minutes, trigger_at_utc, occurrence_key, status, attempts, max_attempts,
           created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, NULL, 'custom', ?, ?, NULL, ?, NULL, 'pending', 0, 5, ?, ?, ?)`,
      )
      .bind(
        ws.id,
        params.chatId ?? ws.primary_telegram_chat_id ?? null,
        params.sectionId ?? null,
        params.targetScope ?? (params.sectionId ? "section" : "auto"),
        params.assignmentId ?? null,
        params.title,
        params.messageText ?? null,
        params.triggerAtUtc,
        params.createdBy,
        now,
        now,
      )
      .run();

    const row = await db.prepare(`SELECT * FROM reminders WHERE id = ?`).bind(res.meta.last_row_id).first<ReminderRecord>();
    if (!row) throw new Error("Failed to create reminder");
    return row;
  },

  async tryCreateClassAdvanceReminder(
    db: D1Database,
    params: {
      workspaceId?: number;
      chatId?: number | null;
      sectionId?: number | null;
      targetScope?: ReminderTargetScope;
      classScheduleId: number;
      title: string;
      messageText: string;
      offsetMinutes: number;
      triggerAtUtc: string;
      occurrenceKey: string;
      createdBy: number;
    },
  ): Promise<boolean> {
    const ws = await WorkspaceRepo.resolveForChat(db, params.chatId, params.workspaceId);
    const now = nowIso();
    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO reminders (
           workspace_id, chat_id, section_id, target_scope,
           assignment_id, class_schedule_id, reminder_type, title, message_text,
           offset_minutes, trigger_at_utc, occurrence_key, status, attempts, max_attempts,
           created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, NULL, ?, 'class_advance', ?, ?, ?, ?, ?, 'pending', 0, 3, ?, ?, ?)`,
      )
      .bind(
        ws.id,
        params.chatId ?? ws.primary_telegram_chat_id ?? null,
        params.sectionId ?? null,
        params.targetScope ?? (params.sectionId ? "section" : "shared"),
        params.classScheduleId,
        params.title,
        params.messageText,
        params.offsetMinutes,
        params.triggerAtUtc,
        params.occurrenceKey,
        params.createdBy,
        now,
        now,
      )
      .run();
    return (res.meta.changes ?? 0) === 1;
  },

  async cancelPendingForAssignment(db: D1Database, assignmentId: number): Promise<number> {
    const res = await db
      .prepare(
        `UPDATE reminders SET status = 'canceled', updated_at = ?
         WHERE assignment_id = ? AND status IN ('pending', 'failed', 'processing')`,
      )
      .bind(nowIso(), assignmentId)
      .run();
    return res.meta.changes ?? 0;
  },

  async resetForEditedAssignment(
    db: D1Database,
    assignment: AssignmentRecord,
    offsetsMinutes: number[],
  ): Promise<number> {
    await db.prepare(`DELETE FROM reminders WHERE assignment_id = ? AND status != 'sent'`).bind(assignment.id).run();
    return this.createAssignmentOffsetReminders(db, assignment, offsetsMinutes);
  },

  async cancelById(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    reminderId: number,
    isWorkspaceId = false,
  ): Promise<boolean> {
    const ws = isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    const res = await db
      .prepare(
        `UPDATE reminders SET status = 'canceled', updated_at = ?
         WHERE workspace_id = ? AND id = ? AND status IN ('pending', 'failed')`,
      )
      .bind(nowIso(), ws.id, reminderId)
      .run();
    return (res.meta.changes ?? 0) === 1;
  },

  async getById(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    reminderId: number,
    isWorkspaceId = false,
  ): Promise<ReminderRecord | null> {
    const ws = isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    return db
      .prepare(`SELECT * FROM reminders WHERE workspace_id = ? AND id = ?`)
      .bind(ws.id, reminderId)
      .first<ReminderRecord>();
  },

  async listPending(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    options?: { isWorkspaceId?: boolean; createdBy?: number; sectionId?: number | null; viewerUserId?: number; limit?: number },
  ): Promise<ReminderRecord[]> {
    const ws = options?.isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);

    const conds: string[] = ["workspace_id = ?", "status IN ('pending', 'failed')"];
    const args: unknown[] = [ws.id];

    if (options?.createdBy !== undefined) {
      conds.push("created_by = ?");
      args.push(options.createdBy);
    }
    if (options?.sectionId !== undefined && options.sectionId !== null) {
      conds.push("(section_id IS NULL OR section_id = ?)");
      args.push(options.sectionId);
    }
    if (options?.viewerUserId !== undefined) {
      conds.push("(target_scope != 'personal' OR created_by = ?)");
      args.push(options.viewerUserId);
    }
    args.push(options?.limit ?? 25);

    const res = await db
      .prepare(
        `SELECT * FROM reminders
         WHERE ${conds.join(" AND ")}
         ORDER BY trigger_at_utc ASC
         LIMIT ?`,
      )
      .bind(...args)
      .all<ReminderRecord>();
    return res.results;
  },

  async findDue(db: D1Database, nowUtc: string, staleLockBeforeUtc: string, limit = 25): Promise<ReminderRecord[]> {
    const res = await db
      .prepare(
        `SELECT * FROM reminders
         WHERE (status = 'pending' AND trigger_at_utc <= ?)
            OR (status = 'failed' AND attempts < max_attempts AND next_retry_at_utc IS NOT NULL AND next_retry_at_utc <= ?)
            OR (status = 'processing' AND locked_at_utc IS NOT NULL AND locked_at_utc <= ?)
         ORDER BY trigger_at_utc ASC
         LIMIT ?`,
      )
      .bind(nowUtc, nowUtc, staleLockBeforeUtc, limit)
      .all<ReminderRecord>();
    return res.results;
  },

  async claim(db: D1Database, reminderId: number, nowUtc: string, staleLockBeforeUtc: string): Promise<boolean> {
    const res = await db
      .prepare(
        `UPDATE reminders
         SET status = 'processing',
             locked_at_utc = ?,
             attempts = attempts + 1,
             updated_at = ?
         WHERE id = ?
           AND (
             status = 'pending'
             OR (status = 'failed' AND attempts < max_attempts)
             OR (status = 'processing' AND locked_at_utc IS NOT NULL AND locked_at_utc <= ?)
           )`,
      )
      .bind(nowUtc, nowUtc, reminderId, staleLockBeforeUtc)
      .run();
    return (res.meta.changes ?? 0) === 1;
  },

  async hasDeliveredToChat(db: D1Database, reminderId: number, targetChatId: number): Promise<boolean> {
    const row = await db
      .prepare(`SELECT 1 AS ok FROM reminder_deliveries WHERE reminder_id = ? AND chat_id = ? AND status = 'sent' LIMIT 1`)
      .bind(reminderId, targetChatId)
      .first<{ ok: number }>();
    return Boolean(row?.ok);
  },

  async recordRecipientDelivery(
    db: D1Database,
    params: {
      reminderId: number;
      targetChatId: number;
      recipientUserId?: number | null;
      attemptNumber: number;
      status: "sent" | "failed";
      telegramMessageId?: number | null;
      errorMessage?: string | null;
      deliveredAtUtc: string;
    },
  ): Promise<void> {
    await db
      .prepare(
        `INSERT OR IGNORE INTO reminder_deliveries (
           reminder_id, chat_id, recipient_user_id, attempt_number, status,
           telegram_message_id, error_message, delivered_at_utc
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        params.reminderId,
        params.targetChatId,
        params.recipientUserId ?? null,
        params.attemptNumber,
        params.status,
        params.telegramMessageId ?? null,
        params.errorMessage ? params.errorMessage.slice(0, 500) : null,
        params.deliveredAtUtc,
      )
      .run();
  },

  async markCanceled(db: D1Database, reminderId: number, nowUtc: string): Promise<void> {
    await db
      .prepare(`UPDATE reminders SET status = 'canceled', locked_at_utc = NULL, updated_at = ? WHERE id = ?`)
      .bind(nowUtc, reminderId)
      .run();
  },

  async markSentOnly(db: D1Database, reminderId: number, nowUtc: string, noteError?: string | null): Promise<void> {
    await db
      .prepare(
        `UPDATE reminders
         SET status = 'sent', sent_at_utc = ?, locked_at_utc = NULL, last_error = ?, updated_at = ?
         WHERE id = ?`,
      )
      .bind(nowUtc, noteError ? noteError.slice(0, 500) : null, nowUtc, reminderId)
      .run();
  },

  async markSent(
    db: D1Database,
    reminder: ReminderRecord,
    nowUtc: string,
    telegramMessageId: number | null,
    attemptNumber: number,
    targetChatId?: number,
    recipientUserId?: number | null,
  ): Promise<void> {
    const destChatId = targetChatId ?? reminder.chat_id ?? 0;
    await db.batch([
      db
        .prepare(
          `UPDATE reminders
           SET status = 'sent', sent_at_utc = ?, locked_at_utc = NULL, last_error = NULL, updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowUtc, nowUtc, reminder.id),
      db
        .prepare(
          `INSERT OR IGNORE INTO reminder_deliveries (reminder_id, chat_id, recipient_user_id, attempt_number, status, telegram_message_id, error_message, delivered_at_utc)
           VALUES (?, ?, ?, ?, 'sent', ?, NULL, ?)`,
        )
        .bind(reminder.id, destChatId, recipientUserId ?? null, attemptNumber, telegramMessageId, nowUtc),
    ]);
  },

  async markFailed(
    db: D1Database,
    reminder: ReminderRecord,
    nowUtc: string,
    nextRetryUtc: string | null,
    errorMsg: string,
    attemptNumber: number,
    targetChatId?: number,
    recipientUserId?: number | null,
  ): Promise<void> {
    const destChatId = targetChatId ?? reminder.chat_id ?? 0;
    await db.batch([
      db
        .prepare(
          `UPDATE reminders
           SET status = 'failed', next_retry_at_utc = ?, locked_at_utc = NULL, last_error = ?, updated_at = ?
           WHERE id = ?`,
        )
        .bind(nextRetryUtc, errorMsg.slice(0, 500), nowUtc, reminder.id),
      db
        .prepare(
          `INSERT INTO reminder_deliveries (reminder_id, chat_id, recipient_user_id, attempt_number, status, telegram_message_id, error_message, delivered_at_utc)
           VALUES (?, ?, ?, ?, 'failed', NULL, ?, ?)`,
        )
        .bind(reminder.id, destChatId, recipientUserId ?? null, attemptNumber, errorMsg.slice(0, 500), nowUtc),
    ]);
  },
};

export const MaterialAndUploadRepo = {
  async findMaterialBySha256(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    sha256: string,
    isWorkspaceId = false,
  ): Promise<MaterialRecord | null> {
    const ws = isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);
    return db
      .prepare(
        `SELECT m.*, c.title AS course_title
         FROM materials m
         LEFT JOIN courses c ON c.id = m.course_id
         WHERE m.workspace_id = ? AND m.sha256 = ? AND m.status = 'active'`,
      )
      .bind(ws.id, sha256)
      .first<MaterialRecord>();
  },

  async upsertMaterial(
    db: D1Database,
    params: {
      workspaceId?: number;
      chatId?: number | null;
      sectionId?: number | null;
      courseId?: number | null;
      courseSlug: string;
      categorySlug: string;
      categoryLabel: string;
      title: string;
      description?: string | null;
      originalFilename: string;
      sanitizedFilename: string;
      mimeType?: string | null;
      fileSize?: number | null;
      sha256: string;
      githubPath: string;
      githubUrl: string;
      commitSha?: string | null;
      telegramFileId?: string | null;
      telegramFileUniqueId?: string | null;
      sourceMessageId?: number | null;
      uploaderId: number;
      uploaderName: string;
    },
  ): Promise<MaterialRecord> {
    const ws = await WorkspaceRepo.resolveForChat(db, params.chatId, params.workspaceId);
    const now = nowIso();
    await db
      .prepare(
        `INSERT OR IGNORE INTO materials (
           workspace_id, chat_id, section_id, course_id, course_slug, category_slug, category_label, title, description,
           original_filename, sanitized_filename, mime_type, file_size, sha256,
           github_path, github_url, commit_sha, telegram_file_id, telegram_file_unique_id,
           source_message_id, uploader_id, uploader_name, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .bind(
        ws.id,
        params.chatId ?? ws.primary_telegram_chat_id ?? null,
        params.sectionId ?? null,
        params.courseId ?? null,
        params.courseSlug,
        params.categorySlug,
        params.categoryLabel,
        params.title,
        params.description ?? null,
        params.originalFilename,
        params.sanitizedFilename,
        params.mimeType ?? null,
        params.fileSize ?? null,
        params.sha256,
        params.githubPath,
        params.githubUrl,
        params.commitSha ?? null,
        params.telegramFileId ?? null,
        params.telegramFileUniqueId ?? null,
        params.sourceMessageId ?? null,
        params.uploaderId,
        params.uploaderName,
        now,
        now,
      )
      .run();

    const row = await this.findMaterialBySha256(db, ws.id, params.sha256, true);
    if (!row) throw new Error("Failed to insert or retrieve material");
    return row;
  },

  async searchMaterials(
    db: D1Database,
    scopeIdOrWorkspaceId: number,
    options?: {
      isWorkspaceId?: boolean;
      query?: string;
      courseId?: number;
      categorySlug?: string;
      uploaderId?: number;
      uploaderNameQuery?: string;
      limit?: number;
    },
  ): Promise<MaterialRecord[]> {
    const ws = options?.isWorkspaceId
      ? await WorkspaceRepo.resolveForChat(db, null, scopeIdOrWorkspaceId)
      : await WorkspaceRepo.resolveForChat(db, scopeIdOrWorkspaceId);

    const conds: string[] = ["m.workspace_id = ?", "m.status = 'active'"];
    const args: unknown[] = [ws.id];

    if (options?.courseId !== undefined) {
      conds.push("m.course_id = ?");
      args.push(options.courseId);
    }
    if (options?.categorySlug) {
      conds.push("m.category_slug = ?");
      args.push(options.categorySlug);
    }
    if (options?.uploaderId !== undefined) {
      conds.push("m.uploader_id = ?");
      args.push(options.uploaderId);
    }
    if (options?.uploaderNameQuery) {
      conds.push("m.uploader_name LIKE ?");
      args.push(`%${normalizePersianText(options.uploaderNameQuery)}%`);
    }
    if (options?.query) {
      const clean = normalizePersianText(options.query);
      const pattern = `%${clean}%`;
      conds.push(
        "(m.title LIKE ? OR COALESCE(m.description, '') LIKE ? OR m.original_filename LIKE ? OR m.category_label LIKE ? OR COALESCE(c.title, '') LIKE ? OR m.uploader_name LIKE ?)",
      );
      args.push(pattern, pattern, pattern, pattern, pattern, pattern);
    }

    args.push(Math.min(options?.limit ?? 15, 50));

    const res = await db
      .prepare(
        `SELECT m.*, c.title AS course_title
         FROM materials m
         LEFT JOIN courses c ON c.id = m.course_id
         WHERE ${conds.join(" AND ")}
         ORDER BY m.created_at DESC
         LIMIT ?`,
      )
      .bind(...args)
      .all<MaterialRecord>();
    return res.results;
  },

  async createOrGetUploadJob(
    db: D1Database,
    params: {
      id: string;
      idempotencyKey: string;
      workspaceId?: number;
      chatId: number;
      sectionId?: number | null;
      uploaderId: number;
      uploaderName: string;
      sourceMessageId: number;
      statusMessageId?: number | null;
      telegramFileId: string;
      telegramFileUniqueId: string;
      originalFilename: string;
      mimeType?: string | null;
      fileSize?: number | null;
      courseId?: number | null;
      courseSlug: string;
      categorySlug: string;
      title?: string | null;
      description?: string | null;
      status: UploadJobStatus;
    },
  ): Promise<{ job: UploadJobRecord; created: boolean }> {
    const ws = await WorkspaceRepo.resolveForChat(db, params.chatId, params.workspaceId);
    const now = nowIso();
    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO upload_jobs (
           id, idempotency_key, workspace_id, chat_id, section_id, uploader_id, uploader_name, source_message_id, status_message_id,
           telegram_file_id, telegram_file_unique_id, original_filename, mime_type, file_size,
           course_id, course_slug, category_slug, title, description, status, attempts, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .bind(
        params.id,
        params.idempotencyKey,
        ws.id,
        params.chatId,
        params.sectionId ?? null,
        params.uploaderId,
        params.uploaderName,
        params.sourceMessageId,
        params.statusMessageId ?? null,
        params.telegramFileId,
        params.telegramFileUniqueId,
        params.originalFilename,
        params.mimeType ?? null,
        params.fileSize ?? null,
        params.courseId ?? null,
        params.courseSlug,
        params.categorySlug,
        params.title ?? null,
        params.description ?? null,
        params.status,
        now,
        now,
      )
      .run();

    const created = (res.meta.changes ?? 0) === 1;
    const job = await db
      .prepare(`SELECT * FROM upload_jobs WHERE idempotency_key = ?`)
      .bind(params.idempotencyKey)
      .first<UploadJobRecord>();
    if (!job) throw new Error("Failed to create or fetch upload job");
    return { job, created };
  },

  async getUploadJobById(db: D1Database, jobId: string): Promise<UploadJobRecord | null> {
    return db.prepare(`SELECT * FROM upload_jobs WHERE id = ?`).bind(jobId).first<UploadJobRecord>();
  },

  async updateUploadJob(
    db: D1Database,
    jobId: string,
    patch: {
      status?: UploadJobStatus;
      statusMessageId?: number | null;
      courseId?: number | null;
      courseSlug?: string;
      categorySlug?: string;
      title?: string | null;
      attemptsDelta?: number;
      sha256?: string | null;
      githubPath?: string | null;
      githubUrl?: string | null;
      commitSha?: string | null;
      materialId?: number | null;
      errorMessage?: string | null;
    },
  ): Promise<void> {
    const sets: string[] = ["updated_at = ?"];
    const args: unknown[] = [nowIso()];
    if (patch.status !== undefined) {
      sets.push("status = ?");
      args.push(patch.status);
    }
    if (patch.statusMessageId !== undefined) {
      sets.push("status_message_id = ?");
      args.push(patch.statusMessageId);
    }
    if (patch.courseId !== undefined) {
      sets.push("course_id = ?");
      args.push(patch.courseId);
    }
    if (patch.courseSlug !== undefined) {
      sets.push("course_slug = ?");
      args.push(patch.courseSlug);
    }
    if (patch.categorySlug !== undefined) {
      sets.push("category_slug = ?");
      args.push(patch.categorySlug);
    }
    if (patch.title !== undefined) {
      sets.push("title = ?");
      args.push(patch.title);
    }
    if (patch.attemptsDelta) {
      sets.push("attempts = attempts + ?");
      args.push(patch.attemptsDelta);
    }
    if (patch.sha256 !== undefined) {
      sets.push("sha256 = ?");
      args.push(patch.sha256);
    }
    if (patch.githubPath !== undefined) {
      sets.push("github_path = ?");
      args.push(patch.githubPath);
    }
    if (patch.githubUrl !== undefined) {
      sets.push("github_url = ?");
      args.push(patch.githubUrl);
    }
    if (patch.commitSha !== undefined) {
      sets.push("commit_sha = ?");
      args.push(patch.commitSha);
    }
    if (patch.materialId !== undefined) {
      sets.push("material_id = ?");
      args.push(patch.materialId);
    }
    if (patch.errorMessage !== undefined) {
      sets.push("error_message = ?");
      args.push(patch.errorMessage);
    }
    args.push(jobId);
    await db.prepare(`UPDATE upload_jobs SET ${sets.join(", ")} WHERE id = ?`).bind(...args).run();
  },
};

export const ConversationStateRepo = {
  async get(db: D1Database, chatId: number, userId: number, nowUtc = nowIso()): Promise<ConversationStateRecord | null> {
    return db
      .prepare(
        `SELECT * FROM conversation_states
         WHERE chat_id = ? AND user_id = ? AND expires_at_utc > ?`,
      )
      .bind(chatId, userId, nowUtc)
      .first<ConversationStateRecord>();
  },

  async set(
    db: D1Database,
    chatId: number,
    userId: number,
    stateType: string,
    payload: unknown,
    botMessageId: number | null = null,
    ttlMs = CONVERSATION_STATE_TTL_MS,
  ): Promise<void> {
    const now = new Date();
    const nowStr = now.toISOString();
    const expiresStr = new Date(now.getTime() + ttlMs).toISOString();
    await db
      .prepare(
        `INSERT INTO conversation_states (chat_id, user_id, state_type, payload_json, bot_message_id, expires_at_utc, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, user_id) DO UPDATE SET
           state_type = excluded.state_type,
           payload_json = excluded.payload_json,
           bot_message_id = excluded.bot_message_id,
           expires_at_utc = excluded.expires_at_utc,
           updated_at = excluded.updated_at`,
      )
      .bind(chatId, userId, stateType, JSON.stringify(payload), botMessageId, expiresStr, nowStr, nowStr)
      .run();
  },

  async clear(db: D1Database, chatId: number, userId: number): Promise<void> {
    await db
      .prepare(`DELETE FROM conversation_states WHERE chat_id = ? AND user_id = ?`)
      .bind(chatId, userId)
      .run();
  },

  async cleanupExpired(db: D1Database, nowUtc = nowIso()): Promise<number> {
    const res = await db
      .prepare(`DELETE FROM conversation_states WHERE expires_at_utc <= ?`)
      .bind(nowUtc)
      .run();
    return res.meta.changes ?? 0;
  },
};
