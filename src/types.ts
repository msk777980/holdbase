export interface TelegramUser {
  id: number;
  is_bot: boolean;
  first_name: string;
  last_name?: string;
  username?: string;
  language_code?: string;
}

export interface TelegramChat {
  id: number;
  type: "private" | "group" | "supergroup" | "channel";
  title?: string;
  username?: string;
}

export interface TelegramDocument {
  file_id: string;
  file_unique_id: string;
  file_name?: string;
  mime_type?: string;
  file_size?: number;
}

export interface TelegramPhotoSize {
  file_id: string;
  file_unique_id: string;
  width: number;
  height: number;
  file_size?: number;
}

export interface TelegramMessageEntity {
  offset: number;
  length: number;
  type: string;
}

export interface TelegramMessage {
  message_id: number;
  from?: TelegramUser;
  chat: TelegramChat;
  date: number;
  text?: string;
  caption?: string;
  entities?: TelegramMessageEntity[];
  caption_entities?: TelegramMessageEntity[];
  reply_to_message?: TelegramMessage;
  document?: TelegramDocument;
  photo?: TelegramPhotoSize[];
  new_chat_members?: TelegramUser[];
}

export interface TelegramCallbackQuery {
  id: string;
  from: TelegramUser;
  message?: TelegramMessage;
  data?: string;
}

export interface TelegramUpdate {
  update_id: number;
  message?: TelegramMessage;
  edited_message?: TelegramMessage;
  callback_query?: TelegramCallbackQuery;
}

export type MemberRole = "admin" | "student" | "banned";
export type WorkspaceRole = "owner" | "admin" | "student" | "banned";
export type ActorTier = "system_admin" | "group_admin" | "student" | "private_user" | "banned";
export type VisibilityScope = "auto" | "shared" | "section" | "personal";
export type ReminderTargetScope = "auto" | "shared" | "section" | "personal";

export type RecordType = "assignment" | "exam" | "project" | "announcement";
export type AssignmentStatus = "active" | "completed" | "canceled" | "expired";
export type ReminderStatus = "pending" | "processing" | "sent" | "failed" | "canceled";
export type UploadJobStatus =
  | "awaiting_category"
  | "queued"
  | "dispatched"
  | "processing"
  | "completed"
  | "duplicate"
  | "failed"
  | "canceled";

export interface WorkspaceRecord {
  id: number;
  slug: string;
  title: string;
  timezone: string;
  language: string;
  default_reminder_offsets_json: string;
  class_reminder_minutes: number;
  section_change_locked: number;
  allow_private_registration: number;
  primary_telegram_chat_id: number | null;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface AcademicSectionRecord {
  id: number;
  workspace_id: number;
  code: string;
  title: string;
  sort_order: number;
  telegram_chat_id: number | null;
  is_active: number;
  created_at: string;
  updated_at: string;
}

export interface WorkspaceMemberRecord {
  id: number;
  workspace_id: number;
  user_id: number;
  role: WorkspaceRole;
  section_id: number | null;
  section_title?: string | null;
  section_code?: string | null;
  is_group_verified: number;
  section_locked: number;
  created_at: string;
  updated_at: string;
}

export interface GroupRecord {
  telegram_chat_id: number;
  title: string | null;
  chat_type: "group" | "supergroup" | "private";
  timezone: string;
  language: string;
  is_authorized: number;
  default_reminder_offsets_json: string;
  class_reminder_minutes: number;
  settings_json: string;
  workspace_id: number | null;
  section_id: number | null;
  created_at: string;
  updated_at: string;
}

export interface UserRecord {
  telegram_user_id: number;
  username: string | null;
  first_name: string | null;
  last_name: string | null;
  display_name: string;
  language: string;
  private_chat_id: number | null;
  dm_started_at: string | null;
  dm_notifications_enabled: number;
  dm_blocked: number;
  created_at: string;
  updated_at: string;
}

export interface GroupMemberRecord {
  id: number;
  chat_id: number;
  user_id: number;
  role: MemberRole;
  is_verified: number;
  added_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface ProfessorRecord {
  id: number;
  workspace_id: number;
  chat_id: number | null;
  name: string;
  normalized_name: string;
  aliases_json: string;
  contact_info: string | null;
  created_at: string;
  updated_at: string;
}

export interface CourseRecord {
  id: number;
  workspace_id: number;
  chat_id: number | null;
  section_id: number | null;
  section_title?: string | null;
  code: string | null;
  slug: string;
  title: string;
  normalized_title: string;
  aliases_json: string;
  professor_id: number | null;
  professor_name?: string | null;
  notes: string | null;
  is_active: number;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface ClassScheduleRecord {
  id: number;
  workspace_id: number;
  chat_id: number | null;
  course_id: number;
  course_title?: string;
  course_slug?: string;
  section_id: number | null;
  section_title?: string | null;
  section_code?: string | null;
  professor_id: number | null;
  professor_name?: string | null;
  weekday: number;
  start_time: string;
  end_time: string;
  location: string | null;
  notes: string | null;
  timezone: string;
  recurrence: "weekly" | "even_weeks" | "odd_weeks";
  is_active: number;
  created_by: number | null;
  created_at: string;
  updated_at: string;
}

export interface AssignmentRecord {
  id: number;
  workspace_id: number;
  chat_id: number | null;
  section_id: number | null;
  section_title?: string | null;
  visibility_scope: VisibilityScope;
  course_id: number | null;
  course_title?: string | null;
  professor_id: number | null;
  professor_name?: string | null;
  record_type: RecordType;
  title: string;
  description: string | null;
  course_name_cache: string | null;
  professor_name_cache: string | null;
  due_at_utc: string | null;
  has_explicit_time: number;
  timezone: string;
  source_message_id: number | null;
  source_chat_id: number | null;
  source_text: string | null;
  reminder_offsets_json: string;
  status: AssignmentStatus;
  created_by: number;
  creator_name?: string | null;
  created_at: string;
  updated_at: string;
}

export interface ReminderRecord {
  id: number;
  workspace_id: number;
  chat_id: number | null;
  section_id: number | null;
  target_scope: ReminderTargetScope;
  assignment_id: number | null;
  class_schedule_id: number | null;
  reminder_type: "assignment_offset" | "custom" | "class_advance";
  title: string;
  message_text: string | null;
  offset_minutes: number | null;
  trigger_at_utc: string;
  occurrence_key: string | null;
  status: ReminderStatus;
  attempts: number;
  max_attempts: number;
  next_retry_at_utc: string | null;
  last_error: string | null;
  locked_at_utc: string | null;
  sent_at_utc: string | null;
  created_by: number;
  created_at: string;
  updated_at: string;
}

export interface MaterialRecord {
  id: number;
  workspace_id: number;
  chat_id: number | null;
  section_id: number | null;
  course_id: number | null;
  course_title?: string | null;
  course_slug: string;
  category_slug: string;
  category_label: string;
  title: string;
  description: string | null;
  original_filename: string;
  sanitized_filename: string;
  mime_type: string | null;
  file_size: number | null;
  sha256: string;
  github_path: string;
  github_url: string;
  commit_sha: string | null;
  telegram_file_id: string | null;
  telegram_file_unique_id: string | null;
  source_message_id: number | null;
  uploader_id: number;
  uploader_name: string;
  status: "active" | "deleted";
  created_at: string;
  updated_at: string;
}

export interface UploadJobRecord {
  id: string;
  idempotency_key: string;
  workspace_id: number;
  chat_id: number;
  section_id: number | null;
  uploader_id: number;
  uploader_name: string;
  source_message_id: number;
  status_message_id: number | null;
  telegram_file_id: string;
  telegram_file_unique_id: string;
  original_filename: string;
  mime_type: string | null;
  file_size: number | null;
  course_id: number | null;
  course_slug: string;
  category_slug: string;
  title: string | null;
  description: string | null;
  status: UploadJobStatus;
  attempts: number;
  sha256: string | null;
  github_path: string | null;
  github_url: string | null;
  commit_sha: string | null;
  material_id: number | null;
  error_message: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConversationStateRecord {
  id: number;
  chat_id: number;
  user_id: number;
  state_type: string;
  payload_json: string;
  bot_message_id: number | null;
  expires_at_utc: string;
  created_at: string;
  updated_at: string;
}

export type WizardWorkflow =
  | "onboarding"
  | "add_course"
  | "edit_schedule"
  | "add_task"
  | "edit_task"
  | "manage_sections"
  | "upload_file";

export interface WizardSession<TData = Record<string, unknown>> {
  token: string;
  workflow: WizardWorkflow;
  step: string;
  history: string[];
  workspaceId: number;
  data: TData;
  promptMessageId?: number | null;
  startedAt: string;
}
