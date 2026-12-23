import { logger } from "../lib/logger";
import type { TelegramMessage, TelegramUser } from "../types";

export interface InlineKeyboardButton {
  text: string;
  callback_data?: string;
  url?: string;
}

export interface InlineKeyboardMarkup {
  inline_keyboard: InlineKeyboardButton[][];
}

export interface TelegramChatMember {
  status: "creator" | "administrator" | "member" | "restricted" | "left" | "kicked";
  user: TelegramUser;
}

export interface TelegramBotUser extends TelegramUser {
  can_join_groups?: boolean;
  can_read_all_group_messages?: boolean;
  supports_inline_queries?: boolean;
}

export interface TelegramApiResult<T> {
  ok: boolean;
  result?: T;
  description?: string;
  error_code?: number;
}

export class TelegramApiClient {
  private readonly baseUrl: string;

  constructor(token: string) {
    this.baseUrl = `https://api.telegram.org/bot${token}`;
  }

  private async call<T>(method: string, payload?: Record<string, unknown>): Promise<TelegramApiResult<T>> {
    const response = await fetch(`${this.baseUrl}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload ?? {}),
    });

    const data = (await response.json()) as TelegramApiResult<T>;
    if (!data.ok) {
      logger.warn("Telegram API error", {
        method,
        error_code: data.error_code ?? response.status,
        description: data.description ?? "Unknown error",
      });
    }
    return data;
  }

  async getMe(): Promise<TelegramBotUser | null> {
    const res = await this.call<TelegramBotUser>("getMe");
    return res.ok ? (res.result ?? null) : null;
  }

  async sendMessage(params: {
    chat_id: number;
    text: string;
    parse_mode?: "HTML";
    reply_to_message_id?: number;
    reply_markup?: InlineKeyboardMarkup;
    disable_web_page_preview?: boolean;
  }): Promise<TelegramMessage | null> {
    const res = await this.call<TelegramMessage>("sendMessage", {
      ...params,
      link_preview_options: params.disable_web_page_preview ? { is_disabled: true } : undefined,
    });
    if (!res.ok) return null;
    return res.result ?? null;
  }

  async sendMessageStrict(params: {
    chat_id: number;
    text: string;
    parse_mode?: "HTML";
    reply_to_message_id?: number;
    reply_markup?: InlineKeyboardMarkup;
    disable_web_page_preview?: boolean;
  }): Promise<{ ok: true; message: TelegramMessage } | { ok: false; error: string }> {
    const res = await this.call<TelegramMessage>("sendMessage", {
      ...params,
      link_preview_options: params.disable_web_page_preview ? { is_disabled: true } : undefined,
    });
    if (!res.ok || !res.result) {
      return {
        ok: false,
        error: `${res.error_code ?? 500}: ${res.description ?? "Telegram sendMessage failed"}`,
      };
    }
    return { ok: true, message: res.result };
  }

  async editMessageText(params: {
    chat_id: number;
    message_id: number;
    text: string;
    parse_mode?: "HTML";
    reply_markup?: InlineKeyboardMarkup;
    disable_web_page_preview?: boolean;
  }): Promise<boolean> {
    const res = await this.call<TelegramMessage | boolean>("editMessageText", {
      ...params,
      link_preview_options: params.disable_web_page_preview ? { is_disabled: true } : undefined,
    });
    return res.ok;
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string, showAlert = false): Promise<boolean> {
    const res = await this.call<boolean>("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text,
      show_alert: showAlert,
    });
    return res.ok;
  }

  async getChatMember(chatId: number, userId: number): Promise<TelegramChatMember | null> {
    const res = await this.call<TelegramChatMember>("getChatMember", {
      chat_id: chatId,
      user_id: userId,
    });
    return res.ok ? (res.result ?? null) : null;
  }

  async setMyCommands(commands: Array<{ command: string; description: string }>): Promise<boolean> {
    const res = await this.call<boolean>("setMyCommands", { commands });
    return res.ok;
  }
}
