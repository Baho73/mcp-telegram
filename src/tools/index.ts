// FILE: src/tools/index.ts
// VERSION: 1.0.0
// START_MODULE_CONTRACT
//   PURPOSE: Barrel that registers every Telegram tool category on an MCP Server registry, each delegating to the shared TelegramService.
//   SCOPE: Aggregate registration only — no tool logic here; the registry doubles as the IPC dispatch table for owner modes.
//   DEPENDS: M-TELEGRAM, M-TOOLS-SHARED
//   LINKS: M-TOOLS
//   ROLE: BARREL
//   MAP_MODE: SUMMARY
// END_MODULE_CONTRACT
//
// START_MODULE_MAP
//   registerTools - register all tool categories (auth, messages, chats, media, send-media, contacts, reactions, transcribe, fact-check, extras, account, business, folders, stickers, stories, boosts, group-calls, stars, quick-replies) on the server
// END_MODULE_MAP
//
// START_CHANGE_SUMMARY
//   LAST_CHANGE: v1.0.0 - GRACE markup added (Phase 1 graph adoption); no behaviour change.
// END_CHANGE_SUMMARY

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TelegramService } from "../telegram-client.js";
import { registerAccountTools } from "./account.js";
import { registerAuthTools } from "./auth.js";
import { registerBoostTools } from "./boosts.js";
import { registerBusinessTools } from "./business.js";
import { registerChatTools } from "./chats.js";
import { registerContactTools } from "./contacts.js";
import { registerExtraTools } from "./extras.js";
import { registerFactCheckTools } from "./fact-check.js";
import { registerFolderTools } from "./folders.js";
import { registerGroupCallTools } from "./group-calls.js";
import { registerMediaTools } from "./media.js";
import { registerMessageTools } from "./messages.js";
import { registerQuickRepliesTools } from "./quick-replies.js";
import { registerReactionTools } from "./reactions.js";
import { registerSendMediaTools } from "./send-media.js";
import { registerStarsTools } from "./stars.js";
import { registerStickerTools } from "./stickers.js";
import { registerStoryTools } from "./stories.js";
import { registerTranscribeTools } from "./transcribe.js";

export function registerTools(server: McpServer, telegram: TelegramService) {
  registerAuthTools(server, telegram);
  registerMessageTools(server, telegram);
  registerChatTools(server, telegram);
  registerMediaTools(server, telegram);
  registerSendMediaTools(server, telegram);
  registerContactTools(server, telegram);
  registerReactionTools(server, telegram);
  registerTranscribeTools(server, telegram);
  registerFactCheckTools(server, telegram);
  registerExtraTools(server, telegram);
  registerAccountTools(server, telegram);
  registerBusinessTools(server, telegram);
  registerFolderTools(server, telegram);
  registerStickerTools(server, telegram);
  registerStoryTools(server, telegram);
  registerBoostTools(server, telegram);
  registerGroupCallTools(server, telegram);
  registerStarsTools(server, telegram);
  registerQuickRepliesTools(server, telegram);
}
