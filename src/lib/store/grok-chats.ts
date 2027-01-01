import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { uniq } from "es-toolkit";
import { z } from "zod";
import { validate } from "../decode.js";
import { writeFileDurable, writeJsonDurable } from "./files.js";
import type { StorePaths } from "./location.js";

/**
 * The account's chats with Grok: one JSON file each in `grok/`, holding the chat's entry in
 * grok.com's list and the answer that gave its messages, both as received. A chat is kept for good,
 * whether or not grok.com still lists it. Chats stay apart from likes and bookmarks: asking Grok
 * about a post saves nothing.
 */

/** A chat's entry in the list. The id names its file, so nothing but a UUID passes. */
const ListedChatSchema = z.looseObject({
  conversationId: z.guid(),
  modifyTime: z.iso.datetime(),
  creationSource: z.string().nullish(),
});
export type ListedChat = z.output<typeof ListedChatSchema>;

const ListPageSchema = z.looseObject({
  conversations: z.array(z.unknown()),
  nextPageToken: z.string().nullish(),
});

const ChatMessagesSchema = z.looseObject({
  responses: z.array(
    z.looseObject({
      sender: z.string(),
      message: z.string().nullish(),
      /** Whether Grok was still writing it. */
      partial: z.boolean().nullish(),
    }),
  ),
  inflightResponses: z.array(z.unknown()).nullish(),
});
export type ChatMessages = z.output<typeof ChatMessagesSchema>;

const StoredChatSchema = z.looseObject({
  readAt: z.iso.datetime(),
  listed: ListedChatSchema,
  response: ChatMessagesSchema,
});

const GrokAccountSchema = z.object({ grokUserId: z.string().min(1) });

function parseAs<T>(text: string, schema: z.ZodType<T, T>): T | undefined {
  try {
    const result = validate(schema, JSON.parse(text));
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}

/** Where a chat was had; every chat had inside X carries this one. */
const HAD_IN_X = "CONVERSATION_CREATION_SOURCE_GROK_IN_X";

export type ListPage = {
  /** The chats had inside X. */
  chats: ListedChat[];
  /** How many of the page's chats were had elsewhere, and how many entries can't be read. */
  elsewhere: number;
  unreadable: number;
  nextPageToken: string | undefined;
};

/** One page of grok.com's list; undefined when the body isn't one. */
export function parseListPage(body: string): ListPage | undefined {
  const page = parseAs(body, ListPageSchema);
  if (!page) {
    return undefined;
  }
  const entries = page.conversations.flatMap((entry) => {
    const chat = validate(ListedChatSchema, entry);
    return chat.success ? [chat.data] : [];
  });
  const chats = entries.filter((chat) => chat.creationSource === HAD_IN_X);
  return {
    chats,
    elsewhere: entries.length - chats.length,
    unreadable: page.conversations.length - entries.length,
    nextPageToken: page.nextPageToken || undefined,
  };
}

export function parseChatMessages(body: string): ChatMessages | undefined {
  return parseAs(body, ChatMessagesSchema);
}

/** A link to a post, with whatever query follows it. */
const POST_LINK =
  /https?:\/\/(?:www\.|mobile\.)?(?:x|twitter)\.com\/(?:i\/web|i|\w{1,15})\/status\/(\d{1,20})(?:[/?#]\S*)?/g;

/** What a chat is about and who said what in it. */
export type ChatWords = {
  /** The post the chat is about; undefined when the chat doesn't make one clear. */
  postId: string | undefined;
  /** What the account's owner typed, a message each, without the links to that post. */
  typed: string[];
  /** What Grok answered. */
  answers: string[];
};

/**
 * Reads a chat. Pressing Grok's button on a post sends a link to the post as the first message, so
 * a first message that links to exactly one post says what the chat is about. A follow-up picked
 * beside the post carries the same link. Those links are X's; the rest of a message is the owner's.
 */
export function readChatWords(chat: ChatMessages): ChatWords {
  const said = (sender: string): string[] =>
    chat.responses
      .filter((message) => message.sender.toLowerCase() === sender)
      .map((message) => message.message ?? "");
  const asked = said("human");
  const linked = uniq([...(asked[0] ?? "").matchAll(POST_LINK)].flatMap(([, id]) => id ?? []));
  const postId = linked.length === 1 ? linked[0] : undefined;
  return {
    postId,
    typed: asked
      .map((text) =>
        text.replaceAll(POST_LINK, (link, id: string) => (id === postId ? "" : link)).trim(),
      )
      .filter((text) => text !== ""),
    answers: said("assistant").filter((text) => text !== ""),
  };
}

/** What a run needs to know of a stored chat. */
export type StoredChat = {
  /** When the chat had last changed, as the list said before the chat was read. */
  modifyTime: string;
  /** Whether the chat was empty, or Grok still answering, when it was read. */
  unfinished: boolean;
  postId: string | undefined;
};

function storedChat(listed: ListedChat, messages: ChatMessages): StoredChat {
  return {
    modifyTime: listed.modifyTime,
    unfinished:
      messages.responses.length === 0 ||
      (messages.inflightResponses ?? []).length > 0 ||
      messages.responses.some((message) => message.partial === true),
    postId: readChatWords(messages).postId,
  };
}

/** Whether grok.com may hold more of a listed chat than its stored copy does. */
export function needsReread(listed: ListedChat, stored: StoredChat): boolean {
  return stored.unfinished || Date.parse(listed.modifyTime) > Date.parse(stored.modifyTime);
}

/**
 * Stores a chat over its earlier copy. `body` goes into the file as grok.com sent it: parsing it
 * and writing it out again would round a long number. `messages` is the same body, parsed.
 */
export function writeChat(
  paths: StorePaths,
  listed: ListedChat,
  body: string,
  messages: ChatMessages,
  readAt: Date,
): StoredChat {
  const head = JSON.stringify({ readAt: readAt.toISOString(), listed }).slice(0, -1);
  writeFileDurable(
    path.join(paths.grokChats, `${listed.conversationId}.json`),
    `${head},"response":${body.trim()}}\n`,
  );
  return storedChat(listed, messages);
}

const CHAT_FILE = /^([0-9a-f-]{36})\.json$/i;

/** The ids of the stored chats, from their file names. */
export function storedChatIds(paths: StorePaths): string[] {
  return existsSync(paths.grokChats)
    ? readdirSync(paths.grokChats).flatMap((file) => CHAT_FILE.exec(file)?.[1] ?? [])
    : [];
}

/** Every stored chat by id. One whose file is damaged is left out, so a run reads it again. */
export function readStoredChats(paths: StorePaths): Map<string, StoredChat> {
  return new Map(
    storedChatIds(paths).flatMap((id): Array<[string, StoredChat]> => {
      const text = readFileSync(path.join(paths.grokChats, `${id}.json`), "utf8");
      const chat = parseAs(text, StoredChatSchema);
      return chat ? [[id, storedChat(chat.listed, chat.response)]] : [];
    }),
  );
}

/** The Grok account the stored chats belong to; undefined before the first run. */
export function readGrokAccount(paths: StorePaths): string | undefined {
  return existsSync(paths.grokAccount)
    ? GrokAccountSchema.parse(JSON.parse(readFileSync(paths.grokAccount, "utf8"))).grokUserId
    : undefined;
}

export function writeGrokAccount(paths: StorePaths, grokUserId: string): void {
  writeJsonDurable(paths.grokAccount, GrokAccountSchema.parse({ grokUserId }));
}
