-- 0002_ux_sections_workspaces.sql
-- Add workspaces, configurable academic sections (Group 1, Group 2, ...),
-- private DM notification tracking, section-scoped schedules/assignments/reminders,
-- and decouple academic data from Telegram group chat IDs so admins can configure privately before group setup.

-- 1. Extend users with private chat DM tracking & preferences
ALTER TABLE users ADD COLUMN private_chat_id INTEGER;
ALTER TABLE users ADD COLUMN dm_started_at TEXT;
ALTER TABLE users ADD COLUMN dm_notifications_enabled INTEGER NOT NULL DEFAULT 1 CHECK(dm_notifications_enabled IN (0, 1));
ALTER TABLE users ADD COLUMN dm_blocked INTEGER NOT NULL DEFAULT 0 CHECK(dm_blocked IN (0, 1));

-- 2. Workspaces (educational environments separate from Telegram chat IDs)
CREATE TABLE IF NOT EXISTS workspaces (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  slug TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  language TEXT NOT NULL DEFAULT 'fa',
  default_reminder_offsets_json TEXT NOT NULL DEFAULT '[4320,1440]',
  class_reminder_minutes INTEGER NOT NULL DEFAULT 0,
  section_change_locked INTEGER NOT NULL DEFAULT 0 CHECK(section_change_locked IN (0, 1)),
  allow_private_registration INTEGER NOT NULL DEFAULT 0 CHECK(allow_private_registration IN (0, 1)),
  primary_telegram_chat_id INTEGER,
  created_by INTEGER REFERENCES users(telegram_user_id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- 3. Configurable academic sections (initially Group 1 and Group 2 per workspace)
CREATE TABLE IF NOT EXISTS academic_sections (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  code TEXT NOT NULL,
  title TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  telegram_chat_id INTEGER,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, code),
  UNIQUE(workspace_id, title)
);

-- 4. Workspace membership (distinct roles & section assignment independent of group chat)
CREATE TABLE IF NOT EXISTS workspace_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(telegram_user_id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'student' CHECK(role IN ('owner', 'admin', 'student', 'banned')),
  section_id INTEGER REFERENCES academic_sections(id) ON DELETE SET NULL,
  is_group_verified INTEGER NOT NULL DEFAULT 0 CHECK(is_group_verified IN (0, 1)),
  section_locked INTEGER NOT NULL DEFAULT 0 CHECK(section_locked IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, user_id)
);

-- 5. Link Telegram groups to workspaces / optional dedicated section
ALTER TABLE groups ADD COLUMN workspace_id INTEGER REFERENCES workspaces(id) ON DELETE SET NULL;
ALTER TABLE groups ADD COLUMN section_id INTEGER REFERENCES academic_sections(id) ON DELETE SET NULL;

-- Backfill workspaces & sections for any existing authorized groups
INSERT INTO workspaces (
  slug, title, timezone, language, default_reminder_offsets_json,
  class_reminder_minutes, section_change_locked, allow_private_registration,
  primary_telegram_chat_id, created_by, created_at, updated_at
)
SELECT
  'tg-' || ABS(g.telegram_chat_id),
  COALESCE(NULLIF(TRIM(g.title), ''), 'کلاس دانشگاه'),
  g.timezone,
  g.language,
  g.default_reminder_offsets_json,
  g.class_reminder_minutes,
  0,
  0,
  g.telegram_chat_id,
  (SELECT gm.user_id FROM group_members gm WHERE gm.chat_id = g.telegram_chat_id AND gm.role = 'admin' ORDER BY gm.id ASC LIMIT 1),
  g.created_at,
  g.updated_at
FROM groups g
WHERE g.chat_type IN ('group', 'supergroup') AND g.is_authorized = 1;

UPDATE groups
SET workspace_id = (
  SELECT w.id FROM workspaces w WHERE w.primary_telegram_chat_id = groups.telegram_chat_id LIMIT 1
)
WHERE workspace_id IS NULL AND chat_type IN ('group', 'supergroup') AND is_authorized = 1;

INSERT OR IGNORE INTO academic_sections (workspace_id, code, title, sort_order, telegram_chat_id, is_active, created_at, updated_at)
SELECT w.id, 'g1', 'گروه ۱', 1, NULL, 1, w.created_at, w.updated_at FROM workspaces w;

INSERT OR IGNORE INTO academic_sections (workspace_id, code, title, sort_order, telegram_chat_id, is_active, created_at, updated_at)
SELECT w.id, 'g2', 'گروه ۲', 2, NULL, 1, w.created_at, w.updated_at FROM workspaces w;

INSERT OR IGNORE INTO workspace_members (workspace_id, user_id, role, section_id, is_group_verified, section_locked, created_at, updated_at)
SELECT
  g.workspace_id,
  gm.user_id,
  CASE
    WHEN gm.role = 'banned' THEN 'banned'
    WHEN gm.role = 'admin' AND CAST(gm.user_id AS TEXT) = (SELECT value FROM bot_config WHERE key = 'owner_user_id' LIMIT 1) THEN 'owner'
    WHEN gm.role = 'admin' THEN 'admin'
    ELSE 'student'
  END,
  NULL,
  1,
  0,
  gm.created_at,
  gm.updated_at
FROM group_members gm
JOIN groups g ON g.telegram_chat_id = gm.chat_id
WHERE g.workspace_id IS NOT NULL;

INSERT OR IGNORE INTO bot_config (key, value, updated_at)
SELECT 'default_workspace_id', CAST(MIN(id) AS TEXT), COALESCE(MAX(updated_at), datetime('now'))
FROM workspaces
WHERE EXISTS (SELECT 1 FROM workspaces);

-- 6. Rebuild academic & scheduling tables so they scope cleanly by workspace_id & section_id
--    while preserving existing rows via temporary snapshot tables.
CREATE TABLE _mig_professors AS SELECT * FROM professors;
CREATE TABLE _mig_courses AS SELECT * FROM courses;
CREATE TABLE _mig_class_schedules AS SELECT * FROM class_schedules;
CREATE TABLE _mig_assignments AS SELECT * FROM assignments;
CREATE TABLE _mig_reminders AS SELECT * FROM reminders;
CREATE TABLE _mig_reminder_deliveries AS SELECT * FROM reminder_deliveries;
CREATE TABLE _mig_materials AS SELECT * FROM materials;
CREATE TABLE _mig_upload_jobs AS SELECT * FROM upload_jobs;

DROP TABLE reminder_deliveries;
DROP TABLE reminders;
DROP TABLE upload_jobs;
DROP TABLE materials;
DROP TABLE assignments;
DROP TABLE class_schedules;
DROP TABLE courses;
DROP TABLE professors;

CREATE TABLE professors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  chat_id INTEGER,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  contact_info TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, normalized_name)
);

CREATE TABLE courses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  chat_id INTEGER,
  section_id INTEGER REFERENCES academic_sections(id) ON DELETE SET NULL,
  code TEXT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  normalized_title TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  professor_id INTEGER REFERENCES professors(id) ON DELETE SET NULL,
  notes TEXT,
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
  created_by INTEGER REFERENCES users(telegram_user_id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, slug),
  UNIQUE(workspace_id, normalized_title)
);

CREATE TABLE class_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  chat_id INTEGER,
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
  section_id INTEGER REFERENCES academic_sections(id) ON DELETE SET NULL,
  professor_id INTEGER REFERENCES professors(id) ON DELETE SET NULL,
  weekday INTEGER NOT NULL CHECK(weekday BETWEEN 0 AND 6),
  start_time TEXT NOT NULL,
  end_time TEXT NOT NULL,
  location TEXT,
  notes TEXT,
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  recurrence TEXT NOT NULL DEFAULT 'weekly' CHECK(recurrence IN ('weekly', 'even_weeks', 'odd_weeks')),
  is_active INTEGER NOT NULL DEFAULT 1 CHECK(is_active IN (0, 1)),
  created_by INTEGER REFERENCES users(telegram_user_id) ON DELETE SET NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  chat_id INTEGER,
  section_id INTEGER REFERENCES academic_sections(id) ON DELETE SET NULL,
  visibility_scope TEXT NOT NULL DEFAULT 'auto' CHECK(visibility_scope IN ('auto', 'shared', 'section', 'personal')),
  course_id INTEGER REFERENCES courses(id) ON DELETE SET NULL,
  professor_id INTEGER REFERENCES professors(id) ON DELETE SET NULL,
  record_type TEXT NOT NULL DEFAULT 'assignment' CHECK(record_type IN ('assignment', 'exam', 'project', 'announcement')),
  title TEXT NOT NULL,
  description TEXT,
  course_name_cache TEXT,
  professor_name_cache TEXT,
  due_at_utc TEXT,
  has_explicit_time INTEGER NOT NULL DEFAULT 0 CHECK(has_explicit_time IN (0, 1)),
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  source_message_id INTEGER,
  source_chat_id INTEGER,
  source_text TEXT,
  reminder_offsets_json TEXT NOT NULL DEFAULT '[4320,1440]',
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'completed', 'canceled', 'expired')),
  created_by INTEGER NOT NULL REFERENCES users(telegram_user_id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  chat_id INTEGER,
  section_id INTEGER REFERENCES academic_sections(id) ON DELETE SET NULL,
  target_scope TEXT NOT NULL DEFAULT 'auto' CHECK(target_scope IN ('auto', 'shared', 'section', 'personal')),
  assignment_id INTEGER REFERENCES assignments(id) ON DELETE CASCADE,
  class_schedule_id INTEGER REFERENCES class_schedules(id) ON DELETE CASCADE,
  reminder_type TEXT NOT NULL CHECK(reminder_type IN ('assignment_offset', 'custom', 'class_advance')),
  title TEXT NOT NULL,
  message_text TEXT,
  offset_minutes INTEGER,
  trigger_at_utc TEXT NOT NULL,
  occurrence_key TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending', 'processing', 'sent', 'failed', 'canceled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 5,
  next_retry_at_utc TEXT,
  last_error TEXT,
  locked_at_utc TEXT,
  sent_at_utc TEXT,
  created_by INTEGER NOT NULL REFERENCES users(telegram_user_id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(assignment_id, offset_minutes),
  UNIQUE(occurrence_key)
);

CREATE TABLE reminder_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reminder_id INTEGER NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  recipient_user_id INTEGER,
  attempt_number INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('sent', 'failed')),
  telegram_message_id INTEGER,
  error_message TEXT,
  delivered_at_utc TEXT NOT NULL
);

CREATE TABLE materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  chat_id INTEGER,
  section_id INTEGER REFERENCES academic_sections(id) ON DELETE SET NULL,
  course_id INTEGER REFERENCES courses(id) ON DELETE SET NULL,
  course_slug TEXT NOT NULL,
  category_slug TEXT NOT NULL,
  category_label TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  original_filename TEXT NOT NULL,
  sanitized_filename TEXT NOT NULL,
  mime_type TEXT,
  file_size INTEGER,
  sha256 TEXT NOT NULL,
  github_path TEXT NOT NULL,
  github_url TEXT NOT NULL,
  commit_sha TEXT,
  telegram_file_id TEXT,
  telegram_file_unique_id TEXT,
  source_message_id INTEGER,
  uploader_id INTEGER NOT NULL REFERENCES users(telegram_user_id) ON DELETE RESTRICT,
  uploader_name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active', 'deleted')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(workspace_id, sha256),
  UNIQUE(github_path)
);

CREATE TABLE upload_jobs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  workspace_id INTEGER NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  section_id INTEGER REFERENCES academic_sections(id) ON DELETE SET NULL,
  uploader_id INTEGER NOT NULL REFERENCES users(telegram_user_id) ON DELETE RESTRICT,
  uploader_name TEXT NOT NULL,
  source_message_id INTEGER NOT NULL,
  status_message_id INTEGER,
  telegram_file_id TEXT NOT NULL,
  telegram_file_unique_id TEXT NOT NULL,
  original_filename TEXT NOT NULL,
  mime_type TEXT,
  file_size INTEGER,
  course_id INTEGER REFERENCES courses(id) ON DELETE SET NULL,
  course_slug TEXT NOT NULL,
  category_slug TEXT NOT NULL,
  title TEXT,
  description TEXT,
  status TEXT NOT NULL CHECK(status IN ('awaiting_category', 'queued', 'dispatched', 'processing', 'completed', 'duplicate', 'failed', 'canceled')),
  attempts INTEGER NOT NULL DEFAULT 0,
  sha256 TEXT,
  github_path TEXT,
  github_url TEXT,
  commit_sha TEXT,
  material_id INTEGER REFERENCES materials(id) ON DELETE SET NULL,
  error_message TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Copy any pre-existing data cleanly
INSERT INTO professors (id, workspace_id, chat_id, name, normalized_name, aliases_json, contact_info, created_at, updated_at)
SELECT p.id, COALESCE(g.workspace_id, 1), p.chat_id, p.name, p.normalized_name, p.aliases_json, p.contact_info, p.created_at, p.updated_at
FROM _mig_professors p
LEFT JOIN groups g ON g.telegram_chat_id = p.chat_id;

INSERT INTO courses (id, workspace_id, chat_id, section_id, code, slug, title, normalized_title, aliases_json, professor_id, notes, is_active, created_by, created_at, updated_at)
SELECT c.id, COALESCE(g.workspace_id, 1), c.chat_id, NULL, c.code, c.slug, c.title, c.normalized_title, c.aliases_json, c.professor_id, c.notes, c.is_active, c.created_by, c.created_at, c.updated_at
FROM _mig_courses c
LEFT JOIN groups g ON g.telegram_chat_id = c.chat_id;

INSERT INTO class_schedules (id, workspace_id, chat_id, course_id, section_id, professor_id, weekday, start_time, end_time, location, notes, timezone, recurrence, is_active, created_by, created_at, updated_at)
SELECT s.id, COALESCE(g.workspace_id, 1), s.chat_id, s.course_id, NULL, s.professor_id, s.weekday, s.start_time, s.end_time, s.location, s.notes, s.timezone, s.recurrence, s.is_active, s.created_by, s.created_at, s.updated_at
FROM _mig_class_schedules s
LEFT JOIN groups g ON g.telegram_chat_id = s.chat_id;

INSERT INTO assignments (id, workspace_id, chat_id, section_id, visibility_scope, course_id, professor_id, record_type, title, description, course_name_cache, professor_name_cache, due_at_utc, has_explicit_time, timezone, source_message_id, source_chat_id, source_text, reminder_offsets_json, status, created_by, created_at, updated_at)
SELECT a.id, COALESCE(g.workspace_id, 1), a.chat_id, NULL, 'shared', a.course_id, a.professor_id, a.record_type, a.title, a.description, a.course_name_cache, a.professor_name_cache, a.due_at_utc, a.has_explicit_time, a.timezone, a.source_message_id, a.source_chat_id, a.source_text, a.reminder_offsets_json, a.status, a.created_by, a.created_at, a.updated_at
FROM _mig_assignments a
LEFT JOIN groups g ON g.telegram_chat_id = a.chat_id;

INSERT INTO reminders (id, workspace_id, chat_id, section_id, target_scope, assignment_id, class_schedule_id, reminder_type, title, message_text, offset_minutes, trigger_at_utc, occurrence_key, status, attempts, max_attempts, next_retry_at_utc, last_error, locked_at_utc, sent_at_utc, created_by, created_at, updated_at)
SELECT r.id, COALESCE(g.workspace_id, 1), r.chat_id, NULL, 'auto', r.assignment_id, r.class_schedule_id, r.reminder_type, r.title, r.message_text, r.offset_minutes, r.trigger_at_utc, r.occurrence_key, r.status, r.attempts, r.max_attempts, r.next_retry_at_utc, r.last_error, r.locked_at_utc, r.sent_at_utc, r.created_by, r.created_at, r.updated_at
FROM _mig_reminders r
LEFT JOIN groups g ON g.telegram_chat_id = r.chat_id;

INSERT INTO reminder_deliveries (id, reminder_id, chat_id, recipient_user_id, attempt_number, status, telegram_message_id, error_message, delivered_at_utc)
SELECT d.id, d.reminder_id, d.chat_id, NULL, d.attempt_number, d.status, d.telegram_message_id, d.error_message, d.delivered_at_utc
FROM _mig_reminder_deliveries d;

INSERT INTO materials (id, workspace_id, chat_id, section_id, course_id, course_slug, category_slug, category_label, title, description, original_filename, sanitized_filename, mime_type, file_size, sha256, github_path, github_url, commit_sha, telegram_file_id, telegram_file_unique_id, source_message_id, uploader_id, uploader_name, status, created_at, updated_at)
SELECT m.id, COALESCE(g.workspace_id, 1), m.chat_id, NULL, m.course_id, m.course_slug, m.category_slug, m.category_label, m.title, m.description, m.original_filename, m.sanitized_filename, m.mime_type, m.file_size, m.sha256, m.github_path, m.github_url, m.commit_sha, m.telegram_file_id, m.telegram_file_unique_id, m.source_message_id, m.uploader_id, m.uploader_name, m.status, m.created_at, m.updated_at
FROM _mig_materials m
LEFT JOIN groups g ON g.telegram_chat_id = m.chat_id;

INSERT INTO upload_jobs (id, idempotency_key, workspace_id, chat_id, section_id, uploader_id, uploader_name, source_message_id, status_message_id, telegram_file_id, telegram_file_unique_id, original_filename, mime_type, file_size, course_id, course_slug, category_slug, title, description, status, attempts, sha256, github_path, github_url, commit_sha, material_id, error_message, created_at, updated_at)
SELECT j.id, j.idempotency_key, COALESCE(g.workspace_id, 1), j.chat_id, NULL, j.uploader_id, j.uploader_name, j.source_message_id, j.status_message_id, j.telegram_file_id, j.telegram_file_unique_id, j.original_filename, j.mime_type, j.file_size, j.course_id, j.course_slug, j.category_slug, j.title, j.description, j.status, j.attempts, j.sha256, j.github_path, j.github_url, j.commit_sha, j.material_id, j.error_message, j.created_at, j.updated_at
FROM _mig_upload_jobs j
LEFT JOIN groups g ON g.telegram_chat_id = j.chat_id;

DROP TABLE _mig_reminder_deliveries;
DROP TABLE _mig_reminders;
DROP TABLE _mig_upload_jobs;
DROP TABLE _mig_materials;
DROP TABLE _mig_assignments;
DROP TABLE _mig_class_schedules;
DROP TABLE _mig_courses;
DROP TABLE _mig_professors;

-- 7. Rebuild indexes & add new multi-section / workspace / DM delivery indexes
CREATE INDEX IF NOT EXISTS idx_sections_workspace ON academic_sections(workspace_id, is_active, sort_order);
CREATE INDEX IF NOT EXISTS idx_workspace_members_user ON workspace_members(user_id, workspace_id, role);
CREATE INDEX IF NOT EXISTS idx_workspace_members_section ON workspace_members(workspace_id, section_id, role);
CREATE INDEX IF NOT EXISTS idx_groups_workspace ON groups(workspace_id, is_authorized);
CREATE INDEX IF NOT EXISTS idx_professors_ws_name ON professors(workspace_id, normalized_name);
CREATE INDEX IF NOT EXISTS idx_courses_ws_active ON courses(workspace_id, is_active, section_id, slug);
CREATE INDEX IF NOT EXISTS idx_schedules_ws_day ON class_schedules(workspace_id, is_active, section_id, weekday, start_time);
CREATE INDEX IF NOT EXISTS idx_assignments_ws_due ON assignments(workspace_id, status, section_id, due_at_utc);
CREATE INDEX IF NOT EXISTS idx_assignments_course ON assignments(workspace_id, course_id, status);
CREATE INDEX IF NOT EXISTS idx_assignments_professor ON assignments(workspace_id, professor_id, status);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(status, trigger_at_utc);
CREATE INDEX IF NOT EXISTS idx_reminders_retry ON reminders(status, next_retry_at_utc);
CREATE INDEX IF NOT EXISTS idx_reminders_ws ON reminders(workspace_id, status, section_id, trigger_at_utc);
CREATE INDEX IF NOT EXISTS idx_reminders_assignment ON reminders(assignment_id, status);
CREATE INDEX IF NOT EXISTS idx_deliveries_reminder ON reminder_deliveries(reminder_id, attempt_number);
CREATE UNIQUE INDEX IF NOT EXISTS idx_deliveries_sent_unique ON reminder_deliveries(reminder_id, chat_id) WHERE status = 'sent';
CREATE INDEX IF NOT EXISTS idx_materials_ws_course ON materials(workspace_id, status, course_id, category_slug);
CREATE INDEX IF NOT EXISTS idx_materials_ws_uploader ON materials(workspace_id, status, uploader_id, created_at);
CREATE INDEX IF NOT EXISTS idx_materials_sha256 ON materials(workspace_id, sha256);
CREATE INDEX IF NOT EXISTS idx_upload_jobs_ws_status ON upload_jobs(workspace_id, status, created_at);
