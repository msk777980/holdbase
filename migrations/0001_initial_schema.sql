-- 0001_initial_schema.sql
-- Production schema for Persian Study Assistant on Cloudflare D1

CREATE TABLE IF NOT EXISTS groups (
  telegram_chat_id INTEGER PRIMARY KEY,
  title TEXT,
  chat_type TEXT NOT NULL CHECK(chat_type IN ('group', 'supergroup', 'private')),
  timezone TEXT NOT NULL DEFAULT 'Asia/Tehran',
  language TEXT NOT NULL DEFAULT 'fa',
  is_authorized INTEGER NOT NULL DEFAULT 0 CHECK(is_authorized IN (0, 1)),
  default_reminder_offsets_json TEXT NOT NULL DEFAULT '[4320,1440]',
  class_reminder_minutes INTEGER NOT NULL DEFAULT 30,
  settings_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  telegram_user_id INTEGER PRIMARY KEY,
  username TEXT,
  first_name TEXT,
  last_name TEXT,
  display_name TEXT NOT NULL,
  language TEXT NOT NULL DEFAULT 'fa',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS group_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES groups(telegram_chat_id) ON DELETE CASCADE,
  user_id INTEGER NOT NULL REFERENCES users(telegram_user_id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'student' CHECK(role IN ('admin', 'student', 'banned')),
  is_verified INTEGER NOT NULL DEFAULT 1 CHECK(is_verified IN (0, 1)),
  added_by INTEGER,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(chat_id, user_id)
);

CREATE TABLE IF NOT EXISTS professors (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES groups(telegram_chat_id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  normalized_name TEXT NOT NULL,
  aliases_json TEXT NOT NULL DEFAULT '[]',
  contact_info TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(chat_id, normalized_name)
);

CREATE TABLE IF NOT EXISTS courses (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES groups(telegram_chat_id) ON DELETE CASCADE,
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
  UNIQUE(chat_id, slug),
  UNIQUE(chat_id, normalized_title)
);

CREATE TABLE IF NOT EXISTS class_schedules (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES groups(telegram_chat_id) ON DELETE CASCADE,
  course_id INTEGER NOT NULL REFERENCES courses(id) ON DELETE CASCADE,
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

CREATE TABLE IF NOT EXISTS assignments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES groups(telegram_chat_id) ON DELETE CASCADE,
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

CREATE TABLE IF NOT EXISTS reminders (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES groups(telegram_chat_id) ON DELETE CASCADE,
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

CREATE TABLE IF NOT EXISTS reminder_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  reminder_id INTEGER NOT NULL REFERENCES reminders(id) ON DELETE CASCADE,
  chat_id INTEGER NOT NULL,
  attempt_number INTEGER NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('sent', 'failed')),
  telegram_message_id INTEGER,
  error_message TEXT,
  delivered_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS materials (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL REFERENCES groups(telegram_chat_id) ON DELETE CASCADE,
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
  UNIQUE(chat_id, sha256),
  UNIQUE(github_path)
);

CREATE TABLE IF NOT EXISTS upload_jobs (
  id TEXT PRIMARY KEY,
  idempotency_key TEXT NOT NULL UNIQUE,
  chat_id INTEGER NOT NULL REFERENCES groups(telegram_chat_id) ON DELETE CASCADE,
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

CREATE TABLE IF NOT EXISTS processed_updates (
  update_id INTEGER PRIMARY KEY,
  chat_id INTEGER,
  user_id INTEGER,
  update_type TEXT,
  processed_at_utc TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS conversation_states (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  chat_id INTEGER NOT NULL,
  user_id INTEGER NOT NULL,
  state_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  bot_message_id INTEGER,
  expires_at_utc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE(chat_id, user_id)
);

CREATE TABLE IF NOT EXISTS rate_limits (
  bucket_key TEXT PRIMARY KEY,
  count INTEGER NOT NULL,
  window_start_ms INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

-- Indexes
CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(user_id, role);
CREATE INDEX IF NOT EXISTS idx_professors_chat_name ON professors(chat_id, normalized_name);
CREATE INDEX IF NOT EXISTS idx_courses_chat_active ON courses(chat_id, is_active, slug);
CREATE INDEX IF NOT EXISTS idx_schedules_chat_day ON class_schedules(chat_id, is_active, weekday, start_time);
CREATE INDEX IF NOT EXISTS idx_assignments_chat_due ON assignments(chat_id, status, due_at_utc);
CREATE INDEX IF NOT EXISTS idx_assignments_course ON assignments(chat_id, course_id, status);
CREATE INDEX IF NOT EXISTS idx_assignments_professor ON assignments(chat_id, professor_id, status);
CREATE INDEX IF NOT EXISTS idx_reminders_due ON reminders(status, trigger_at_utc);
CREATE INDEX IF NOT EXISTS idx_reminders_retry ON reminders(status, next_retry_at_utc);
CREATE INDEX IF NOT EXISTS idx_reminders_assignment ON reminders(assignment_id, status);
CREATE INDEX IF NOT EXISTS idx_deliveries_reminder ON reminder_deliveries(reminder_id, attempt_number);
CREATE INDEX IF NOT EXISTS idx_materials_chat_course ON materials(chat_id, status, course_id, category_slug);
CREATE INDEX IF NOT EXISTS idx_materials_chat_uploader ON materials(chat_id, status, uploader_id, created_at);
CREATE INDEX IF NOT EXISTS idx_materials_sha256 ON materials(chat_id, sha256);
CREATE INDEX IF NOT EXISTS idx_upload_jobs_chat_status ON upload_jobs(chat_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_states_expires ON conversation_states(expires_at_utc);
CREATE INDEX IF NOT EXISTS idx_processed_updates_time ON processed_updates(processed_at_utc);
