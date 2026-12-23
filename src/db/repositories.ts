import { CONVERSATION_STATE_TTL_MS, DEFAULT_REMINDER_OFFSETS_MINUTES } from "../config/constants";
import { normalizeLookupKey, normalizePersianText, toSafeSlug } from "../lib/sanitize";
import type {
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
  TelegramChat,
  TelegramUser,
  UploadJobRecord,
  UploadJobStatus,
  UserRecord,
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

export const GroupAndUserRepo = {
  async upsertUser(db: D1Database, user: TelegramUser): Promise<UserRecord> {
    const now = nowIso();
    const displayName = buildDisplayName(user);
    await db
      .prepare(
        `INSERT INTO users (telegram_user_id, username, first_name, last_name, display_name, language, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'fa', ?, ?)
         ON CONFLICT(telegram_user_id) DO UPDATE SET
           username = excluded.username,
           first_name = excluded.first_name,
           last_name = excluded.last_name,
           display_name = excluded.display_name,
           updated_at = excluded.updated_at`,
      )
      .bind(
        user.id,
        user.username ?? null,
        user.first_name ?? null,
        user.last_name ?? null,
        displayName,
        now,
        now,
      )
      .run();

    const record = await db
      .prepare(`SELECT * FROM users WHERE telegram_user_id = ?`)
      .bind(user.id)
      .first<UserRecord>();
    if (!record) throw new Error("Failed to upsert user");
    return record;
  },

  async getGroup(db: D1Database, chatId: number): Promise<GroupRecord | null> {
    return db
      .prepare(`SELECT * FROM groups WHERE telegram_chat_id = ?`)
      .bind(chatId)
      .first<GroupRecord>();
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
    options?: { timezone?: string; isAuthorized?: boolean },
  ): Promise<GroupRecord> {
    const now = nowIso();
    const chatType = chat.type === "channel" ? "supergroup" : chat.type;
    const isAuth = options?.isAuthorized ? 1 : 0;
    const tz = options?.timezone ?? "Asia/Tehran";
    await db
      .prepare(
        `INSERT INTO groups (telegram_chat_id, title, chat_type, timezone, language, is_authorized, default_reminder_offsets_json, class_reminder_minutes, settings_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, 'fa', ?, ?, 30, '{}', ?, ?)
         ON CONFLICT(telegram_chat_id) DO UPDATE SET
           title = COALESCE(excluded.title, groups.title),
           chat_type = excluded.chat_type,
           is_authorized = CASE WHEN excluded.is_authorized = 1 THEN 1 ELSE groups.is_authorized END,
           updated_at = excluded.updated_at`,
      )
      .bind(
        chat.id,
        chat.title ?? null,
        chatType,
        tz,
        isAuth,
        JSON.stringify([...DEFAULT_REMINDER_OFFSETS_MINUTES]),
        now,
        now,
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
    args.push(chatId);
    await db
      .prepare(`UPDATE groups SET ${sets.join(", ")} WHERE telegram_chat_id = ?`)
      .bind(...args)
      .run();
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

  async listMembers(db: D1Database, chatId: number): Promise<Array<GroupMemberRecord & { display_name: string; username: string | null }>> {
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
    chatId: number,
    name: string,
    aliases: string[] = [],
    contactInfo?: string | null,
  ): Promise<ProfessorRecord> {
    const now = nowIso();
    const cleanName = normalizePersianText(name);
    const norm = normalizeLookupKey(cleanName) || cleanName.toLowerCase();
    await db
      .prepare(
        `INSERT INTO professors (chat_id, name, normalized_name, aliases_json, contact_info, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(chat_id, normalized_name) DO UPDATE SET
           name = excluded.name,
           aliases_json = CASE WHEN excluded.aliases_json != '[]' THEN excluded.aliases_json ELSE professors.aliases_json END,
           contact_info = COALESCE(excluded.contact_info, professors.contact_info),
           updated_at = excluded.updated_at`,
      )
      .bind(chatId, cleanName, norm, JSON.stringify(aliases), contactInfo ?? null, now, now)
      .run();

    const row = await db
      .prepare(`SELECT * FROM professors WHERE chat_id = ? AND normalized_name = ?`)
      .bind(chatId, norm)
      .first<ProfessorRecord>();
    if (!row) throw new Error("Failed to upsert professor");
    return row;
  },

  async listProfessors(db: D1Database, chatId: number): Promise<ProfessorRecord[]> {
    const res = await db
      .prepare(`SELECT * FROM professors WHERE chat_id = ? ORDER BY name ASC`)
      .bind(chatId)
      .all<ProfessorRecord>();
    return res.results;
  },

  async findProfessorByQuery(db: D1Database, chatId: number, query: string): Promise<ProfessorRecord | null> {
    const normQ = normalizeLookupKey(query);
    if (!normQ) return null;
    const professors = await this.listProfessors(db, chatId);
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
      chatId: number;
      title: string;
      slug?: string;
      code?: string | null;
      professorId?: number | null;
      notes?: string | null;
      aliases?: string[];
      createdBy?: number | null;
    },
  ): Promise<CourseRecord> {
    const now = nowIso();
    const cleanTitle = normalizePersianText(params.title);
    const normTitle = normalizeLookupKey(cleanTitle) || cleanTitle.toLowerCase();
    const slug = toSafeSlug(params.slug || cleanTitle, "course");
    await db
      .prepare(
        `INSERT INTO courses (chat_id, code, slug, title, normalized_title, aliases_json, professor_id, notes, is_active, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT(chat_id, normalized_title) DO UPDATE SET
           code = COALESCE(excluded.code, courses.code),
           professor_id = COALESCE(excluded.professor_id, courses.professor_id),
           notes = COALESCE(excluded.notes, courses.notes),
           is_active = 1,
           updated_at = excluded.updated_at`,
      )
      .bind(
        params.chatId,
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

    const row = await db
      .prepare(
        `SELECT c.*, p.name AS professor_name
         FROM courses c
         LEFT JOIN professors p ON p.id = c.professor_id
         WHERE c.chat_id = ? AND c.normalized_title = ?`,
      )
      .bind(params.chatId, normTitle)
      .first<CourseRecord>();
    if (!row) throw new Error("Failed to save course");
    return row;
  },

  async listCourses(db: D1Database, chatId: number, activeOnly = true): Promise<CourseRecord[]> {
    const sql = activeOnly
      ? `SELECT c.*, p.name AS professor_name FROM courses c LEFT JOIN professors p ON p.id = c.professor_id WHERE c.chat_id = ? AND c.is_active = 1 ORDER BY c.title ASC`
      : `SELECT c.*, p.name AS professor_name FROM courses c LEFT JOIN professors p ON p.id = c.professor_id WHERE c.chat_id = ? ORDER BY c.title ASC`;
    const res = await db.prepare(sql).bind(chatId).all<CourseRecord>();
    return res.results;
  },

  async getCourseById(db: D1Database, chatId: number, courseId: number): Promise<CourseRecord | null> {
    return db
      .prepare(
        `SELECT c.*, p.name AS professor_name
         FROM courses c
         LEFT JOIN professors p ON p.id = c.professor_id
         WHERE c.chat_id = ? AND c.id = ?`,
      )
      .bind(chatId, courseId)
      .first<CourseRecord>();
  },

  async getCourseBySlug(db: D1Database, chatId: number, slug: string): Promise<CourseRecord | null> {
    return db
      .prepare(
        `SELECT c.*, p.name AS professor_name
         FROM courses c
         LEFT JOIN professors p ON p.id = c.professor_id
         WHERE c.chat_id = ? AND c.slug = ?`,
      )
      .bind(chatId, slug)
      .first<CourseRecord>();
  },

  async findCourseByQuery(db: D1Database, chatId: number, query: string): Promise<CourseRecord | null> {
    const normQ = normalizeLookupKey(query);
    if (!normQ) return null;
    const courses = await this.listCourses(db, chatId, true);
    for (const c of courses) {
      if (c.normalized_title === normQ || c.slug === toSafeSlug(query, "")) return c;
    }
    for (const c of courses) {
      if (c.normalized_title.includes(normQ) || normQ.includes(c.normalized_title)) return c;
      try {
        const aliases = JSON.parse(c.aliases_json) as string[];
        if (aliases.some((a) => {
          const na = normalizeLookupKey(a);
          return na && (na === normQ || normQ.includes(na) || na.includes(normQ));
        })) {
          return c;
        }
      } catch {
        // ignore invalid alias JSON
      }
    }
    return null;
  },

  async deleteCourse(db: D1Database, chatId: number, courseId: number): Promise<boolean> {
    const res = await db
      .prepare(`UPDATE courses SET is_active = 0, updated_at = ? WHERE chat_id = ? AND id = ?`)
      .bind(nowIso(), chatId, courseId)
      .run();
    return (res.meta.changes ?? 0) === 1;
  },
};

export const ScheduleRepo = {
  async create(
    db: D1Database,
    params: {
      chatId: number;
      courseId: number;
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
    const now = nowIso();
    const res = await db
      .prepare(
        `INSERT INTO class_schedules (chat_id, course_id, professor_id, weekday, start_time, end_time, location, notes, timezone, recurrence, is_active, created_by, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`,
      )
      .bind(
        params.chatId,
        params.courseId,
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
    const row = await this.getById(db, params.chatId, id);
    if (!row) throw new Error("Failed to create schedule");
    return row;
  },

  async getById(db: D1Database, chatId: number, id: number): Promise<ClassScheduleRecord | null> {
    return db
      .prepare(
        `SELECT s.*, c.title AS course_title, c.slug AS course_slug, COALESCE(p.name, cp.name) AS professor_name
         FROM class_schedules s
         JOIN courses c ON c.id = s.course_id
         LEFT JOIN professors p ON p.id = s.professor_id
         LEFT JOIN professors cp ON cp.id = c.professor_id
         WHERE s.chat_id = ? AND s.id = ? AND s.is_active = 1`,
      )
      .bind(chatId, id)
      .first<ClassScheduleRecord>();
  },

  async list(db: D1Database, chatId: number, weekday?: number): Promise<ClassScheduleRecord[]> {
    const whereWeekday = weekday !== undefined ? `AND s.weekday = ?` : "";
    const stmt = db.prepare(
      `SELECT s.*, c.title AS course_title, c.slug AS course_slug, COALESCE(p.name, cp.name) AS professor_name
       FROM class_schedules s
       JOIN courses c ON c.id = s.course_id
       LEFT JOIN professors p ON p.id = s.professor_id
       LEFT JOIN professors cp ON cp.id = c.professor_id
       WHERE s.chat_id = ? AND s.is_active = 1 AND c.is_active = 1 ${whereWeekday}
       ORDER BY s.weekday ASC, s.start_time ASC`,
    );
    const bound = weekday !== undefined ? stmt.bind(chatId, weekday) : stmt.bind(chatId);
    const res = await bound.all<ClassScheduleRecord>();
    return res.results;
  },

  async listAllActiveForAdvanceReminders(db: D1Database): Promise<
    Array<ClassScheduleRecord & { group_timezone: string; class_reminder_minutes: number }>
  > {
    const res = await db
      .prepare(
        `SELECT s.*, c.title AS course_title, c.slug AS course_slug, COALESCE(p.name, cp.name) AS professor_name,
                g.timezone AS group_timezone, g.class_reminder_minutes
         FROM class_schedules s
         JOIN groups g ON g.telegram_chat_id = s.chat_id
         JOIN courses c ON c.id = s.course_id
         LEFT JOIN professors p ON p.id = s.professor_id
         LEFT JOIN professors cp ON cp.id = c.professor_id
         WHERE g.is_authorized = 1 AND g.class_reminder_minutes > 0 AND s.is_active = 1 AND c.is_active = 1`,
      )
      .all<ClassScheduleRecord & { group_timezone: string; class_reminder_minutes: number }>();
    return res.results;
  },

  async update(
    db: D1Database,
    chatId: number,
    id: number,
    patch: {
      weekday?: number;
      startTime?: string;
      endTime?: string;
      location?: string | null;
      notes?: string | null;
    },
  ): Promise<boolean> {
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
    if (patch.location !== undefined) {
      sets.push("location = ?");
      args.push(patch.location);
    }
    if (patch.notes !== undefined) {
      sets.push("notes = ?");
      args.push(patch.notes);
    }
    args.push(chatId, id);
    const res = await db
      .prepare(`UPDATE class_schedules SET ${sets.join(", ")} WHERE chat_id = ? AND id = ?`)
      .bind(...args)
      .run();
    return (res.meta.changes ?? 0) === 1;
  },

  async delete(db: D1Database, chatId: number, id: number): Promise<boolean> {
    const res = await db
      .prepare(`UPDATE class_schedules SET is_active = 0, updated_at = ? WHERE chat_id = ? AND id = ?`)
      .bind(nowIso(), chatId, id)
      .run();
    return (res.meta.changes ?? 0) === 1;
  },
};

export const AssignmentRepo = {
  async create(
    db: D1Database,
    params: {
      chatId: number;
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
    const now = nowIso();
    const res = await db
      .prepare(
        `INSERT INTO assignments (
           chat_id, course_id, professor_id, record_type, title, description,
           course_name_cache, professor_name_cache, due_at_utc, has_explicit_time,
           timezone, source_message_id, source_chat_id, source_text,
           reminder_offsets_json, status, created_by, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
      )
      .bind(
        params.chatId,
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

    const row = await this.getById(db, params.chatId, res.meta.last_row_id);
    if (!row) throw new Error("Failed to create assignment");
    return row;
  },

  async getById(db: D1Database, chatId: number, id: number): Promise<AssignmentRecord | null> {
    return db
      .prepare(
        `SELECT a.*, c.title AS course_title, COALESCE(p.name, cp.name) AS professor_name, u.display_name AS creator_name
         FROM assignments a
         LEFT JOIN courses c ON c.id = a.course_id
         LEFT JOIN professors p ON p.id = a.professor_id
         LEFT JOIN professors cp ON cp.id = c.professor_id
         LEFT JOIN users u ON u.telegram_user_id = a.created_by
         WHERE a.chat_id = ? AND a.id = ?`,
      )
      .bind(chatId, id)
      .first<AssignmentRecord>();
  },

  async list(
    db: D1Database,
    chatId: number,
    options?: {
      status?: AssignmentStatus | "all";
      courseId?: number;
      professorId?: number;
      createdBy?: number;
      fromUtc?: string;
      toUtc?: string;
      onlyWithDue?: boolean;
      limit?: number;
    },
  ): Promise<AssignmentRecord[]> {
    const conds: string[] = ["a.chat_id = ?"];
    const args: unknown[] = [chatId];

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
        `SELECT a.*, c.title AS course_title, COALESCE(p.name, cp.name) AS professor_name, u.display_name AS creator_name
         FROM assignments a
         LEFT JOIN courses c ON c.id = a.course_id
         LEFT JOIN professors p ON p.id = a.professor_id
         LEFT JOIN professors cp ON cp.id = c.professor_id
         LEFT JOIN users u ON u.telegram_user_id = a.created_by
         WHERE ${conds.join(" AND ")}
         ORDER BY CASE WHEN a.due_at_utc IS NULL THEN 1 ELSE 0 END, a.due_at_utc ASC, a.created_at DESC
         LIMIT ?`,
      )
      .bind(...args)
      .all<AssignmentRecord>();
    return res.results;
  },

  async search(db: D1Database, chatId: number, query: string, limit = 10): Promise<AssignmentRecord[]> {
    const clean = normalizePersianText(query);
    const pattern = `%${clean}%`;
    const res = await db
      .prepare(
        `SELECT a.*, c.title AS course_title, COALESCE(p.name, cp.name) AS professor_name, u.display_name AS creator_name
         FROM assignments a
         LEFT JOIN courses c ON c.id = a.course_id
         LEFT JOIN professors p ON p.id = a.professor_id
         LEFT JOIN professors cp ON cp.id = c.professor_id
         LEFT JOIN users u ON u.telegram_user_id = a.created_by
         WHERE a.chat_id = ? AND a.status != 'canceled'
           AND (
             a.title LIKE ? OR COALESCE(a.description, '') LIKE ?
             OR COALESCE(a.course_name_cache, '') LIKE ? OR COALESCE(c.title, '') LIKE ?
             OR COALESCE(a.professor_name_cache, '') LIKE ? OR COALESCE(p.name, '') LIKE ?
             OR COALESCE(a.source_text, '') LIKE ?
           )
         ORDER BY a.created_at DESC
         LIMIT ?`,
      )
      .bind(chatId, pattern, pattern, pattern, pattern, pattern, pattern, pattern, limit)
      .all<AssignmentRecord>();
    return res.results;
  },

  async updateStatus(db: D1Database, chatId: number, id: number, status: AssignmentStatus): Promise<boolean> {
    const res = await db
      .prepare(`UPDATE assignments SET status = ?, updated_at = ? WHERE chat_id = ? AND id = ?`)
      .bind(status, nowIso(), chatId, id)
      .run();
    return (res.meta.changes ?? 0) === 1;
  },

  async updateDueAndTitle(
    db: D1Database,
    chatId: number,
    id: number,
    patch: { title?: string; description?: string | null; dueAtUtc?: string | null; reminderOffsets?: number[] },
  ): Promise<boolean> {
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
    if (patch.reminderOffsets !== undefined) {
      sets.push("reminder_offsets_json = ?");
      args.push(JSON.stringify(patch.reminderOffsets));
    }
    args.push(chatId, id);
    const res = await db
      .prepare(`UPDATE assignments SET ${sets.join(", ")} WHERE chat_id = ? AND id = ?`)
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
    const stmts: D1PreparedStatement[] = [];

    for (const offsetMin of uniqueOffsets) {
      const triggerMs = dueMs - offsetMin * 60_000;
      // Only schedule reminders whose trigger time is in the future (or within a 2-minute grace window if deadline is >5 min away)
      if (triggerMs < nowMs - 120_000 || dueMs <= nowMs) continue;
      const effectiveTriggerIso = new Date(Math.max(triggerMs, nowMs)).toISOString();
      stmts.push(
        db
          .prepare(
            `INSERT OR IGNORE INTO reminders (
               chat_id, assignment_id, class_schedule_id, reminder_type, title, message_text,
               offset_minutes, trigger_at_utc, occurrence_key, status, attempts, max_attempts,
               created_by, created_at, updated_at
             ) VALUES (?, ?, NULL, 'assignment_offset', ?, NULL, ?, ?, NULL, 'pending', 0, 5, ?, ?, ?)`,
          )
          .bind(
            assignment.chat_id,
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
      chatId: number;
      title: string;
      messageText?: string | null;
      triggerAtUtc: string;
      createdBy: number;
      assignmentId?: number | null;
    },
  ): Promise<ReminderRecord> {
    const now = nowIso();
    const res = await db
      .prepare(
        `INSERT INTO reminders (
           chat_id, assignment_id, class_schedule_id, reminder_type, title, message_text,
           offset_minutes, trigger_at_utc, occurrence_key, status, attempts, max_attempts,
           created_by, created_at, updated_at
         ) VALUES (?, ?, NULL, 'custom', ?, ?, NULL, ?, NULL, 'pending', 0, 5, ?, ?, ?)`,
      )
      .bind(
        params.chatId,
        params.assignmentId ?? null,
        params.title,
        params.messageText ?? null,
        params.triggerAtUtc,
        params.createdBy,
        now,
        now,
      )
      .run();

    const row = await db
      .prepare(`SELECT * FROM reminders WHERE id = ?`)
      .bind(res.meta.last_row_id)
      .first<ReminderRecord>();
    if (!row) throw new Error("Failed to create reminder");
    return row;
  },

  async tryCreateClassAdvanceReminder(
    db: D1Database,
    params: {
      chatId: number;
      classScheduleId: number;
      title: string;
      messageText: string;
      offsetMinutes: number;
      triggerAtUtc: string;
      occurrenceKey: string;
      createdBy: number;
    },
  ): Promise<boolean> {
    const now = nowIso();
    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO reminders (
           chat_id, assignment_id, class_schedule_id, reminder_type, title, message_text,
           offset_minutes, trigger_at_utc, occurrence_key, status, attempts, max_attempts,
           created_by, created_at, updated_at
         ) VALUES (?, NULL, ?, 'class_advance', ?, ?, ?, ?, ?, 'pending', 0, 3, ?, ?, ?)`,
      )
      .bind(
        params.chatId,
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

  async cancelById(db: D1Database, chatId: number, reminderId: number): Promise<boolean> {
    const res = await db
      .prepare(
        `UPDATE reminders SET status = 'canceled', updated_at = ?
         WHERE chat_id = ? AND id = ? AND status IN ('pending', 'failed')`,
      )
      .bind(nowIso(), chatId, reminderId)
      .run();
    return (res.meta.changes ?? 0) === 1;
  },

  async getById(db: D1Database, chatId: number, reminderId: number): Promise<ReminderRecord | null> {
    return db
      .prepare(`SELECT * FROM reminders WHERE chat_id = ? AND id = ?`)
      .bind(chatId, reminderId)
      .first<ReminderRecord>();
  },

  async listPending(
    db: D1Database,
    chatId: number,
    options?: { createdBy?: number; limit?: number },
  ): Promise<ReminderRecord[]> {
    const whereUser = options?.createdBy !== undefined ? "AND created_by = ?" : "";
    const stmt = db.prepare(
      `SELECT * FROM reminders
       WHERE chat_id = ? AND status IN ('pending', 'failed') ${whereUser}
       ORDER BY trigger_at_utc ASC
       LIMIT ?`,
    );
    const limit = options?.limit ?? 25;
    const bound =
      options?.createdBy !== undefined
        ? stmt.bind(chatId, options.createdBy, limit)
        : stmt.bind(chatId, limit);
    const res = await bound.all<ReminderRecord>();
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

  async markCanceled(db: D1Database, reminderId: number, nowUtc: string): Promise<void> {
    await db
      .prepare(`UPDATE reminders SET status = 'canceled', locked_at_utc = NULL, updated_at = ? WHERE id = ?`)
      .bind(nowUtc, reminderId)
      .run();
  },

  async markSent(
    db: D1Database,
    reminder: ReminderRecord,
    nowUtc: string,
    telegramMessageId: number | null,
    attemptNumber: number,
  ): Promise<void> {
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
          `INSERT INTO reminder_deliveries (reminder_id, chat_id, attempt_number, status, telegram_message_id, error_message, delivered_at_utc)
           VALUES (?, ?, ?, 'sent', ?, NULL, ?)`,
        )
        .bind(reminder.id, reminder.chat_id, attemptNumber, telegramMessageId, nowUtc),
    ]);
  },

  async markFailed(
    db: D1Database,
    reminder: ReminderRecord,
    nowUtc: string,
    nextRetryUtc: string | null,
    errorMsg: string,
    attemptNumber: number,
  ): Promise<void> {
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
          `INSERT INTO reminder_deliveries (reminder_id, chat_id, attempt_number, status, telegram_message_id, error_message, delivered_at_utc)
           VALUES (?, ?, ?, 'failed', NULL, ?, ?)`,
        )
        .bind(reminder.id, reminder.chat_id, attemptNumber, errorMsg.slice(0, 500), nowUtc),
    ]);
  },
};

export const MaterialAndUploadRepo = {
  async findMaterialBySha256(db: D1Database, chatId: number, sha256: string): Promise<MaterialRecord | null> {
    return db
      .prepare(
        `SELECT m.*, c.title AS course_title
         FROM materials m
         LEFT JOIN courses c ON c.id = m.course_id
         WHERE m.chat_id = ? AND m.sha256 = ? AND m.status = 'active'`,
      )
      .bind(chatId, sha256)
      .first<MaterialRecord>();
  },

  async upsertMaterial(
    db: D1Database,
    params: {
      chatId: number;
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
    const now = nowIso();
    await db
      .prepare(
        `INSERT OR IGNORE INTO materials (
           chat_id, course_id, course_slug, category_slug, category_label, title, description,
           original_filename, sanitized_filename, mime_type, file_size, sha256,
           github_path, github_url, commit_sha, telegram_file_id, telegram_file_unique_id,
           source_message_id, uploader_id, uploader_name, status, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      )
      .bind(
        params.chatId,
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

    const row = await this.findMaterialBySha256(db, params.chatId, params.sha256);
    if (!row) throw new Error("Failed to insert or retrieve material");
    return row;
  },

  async searchMaterials(
    db: D1Database,
    chatId: number,
    options?: {
      query?: string;
      courseId?: number;
      categorySlug?: string;
      uploaderId?: number;
      uploaderNameQuery?: string;
      limit?: number;
    },
  ): Promise<MaterialRecord[]> {
    const conds: string[] = ["m.chat_id = ?", "m.status = 'active'"];
    const args: unknown[] = [chatId];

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
      chatId: number;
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
    const now = nowIso();
    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO upload_jobs (
           id, idempotency_key, chat_id, uploader_id, uploader_name, source_message_id, status_message_id,
           telegram_file_id, telegram_file_unique_id, original_filename, mime_type, file_size,
           course_id, course_slug, category_slug, title, description, status, attempts, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
      )
      .bind(
        params.id,
        params.idempotencyKey,
        params.chatId,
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
    await db
      .prepare(`UPDATE upload_jobs SET ${sets.join(", ")} WHERE id = ?`)
      .bind(...args)
      .run();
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
