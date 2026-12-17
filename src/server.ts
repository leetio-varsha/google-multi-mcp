#!/usr/bin/env node
/**
 * google-multi-mcp — one MCP server fronting several Google accounts.
 *
 * Every tool takes an `account` (email) as its first argument. The server looks
 * up that account's OAuth credentials, refreshes them if needed, and calls the
 * relevant Google API on its behalf. Configure accounts in `config.json` and
 * authorize them with `auth.ts` before use.
 */

import { Transform, type Readable } from "node:stream";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { gmail_v1 } from "googleapis";

import {
  AccountNotAuthorized,
  ConfigError,
  TokenStore,
  getAccounts,
} from "./accounts.js";
import {
  GoogleApiError,
  calendar,
  describeHttpError,
  drive,
  gmail,
  isTransient,
} from "./googleClients.js";
import { allEvents, createEvent, deleteEvent, getEvent, listCalendars, updateEvent } from "./calendars.js";
import { buildMime } from "./mime.js";
import { MAX_MARK, countUnread, findUnread, markFound, markRead, pooled } from "./unread.js";

const server = new McpServer({ name: "google-multi-mcp", version: "1.0.0" });

/** Drive fields reused across search/recent listings. */
const DRIVE_FIELDS =
  "files(id, name, mimeType, modifiedTime, owners(emailAddress), webViewLink, size)";

/** Google Docs editor MIME types and the plain-text export used for each. */
const GOOGLE_EXPORTS: Record<string, string> = {
  "application/vnd.google-apps.document": "text/plain",
  "application/vnd.google-apps.spreadsheet": "text/csv",
  "application/vnd.google-apps.presentation": "text/plain",
};

/** Largest file body we return inline (chars). */
const MAX_INLINE_CHARS = 200_000;

// --------------------------------------------------------------------------- //
// Helpers
// --------------------------------------------------------------------------- //

/** Wrap an object as an MCP text result (pretty JSON). */
function jsonResult(obj: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(obj, null, 2) }] };
}

/** Run an async Google call with exponential backoff on transient failures. */
async function execute<T>(fn: () => Promise<T>, retries = 4): Promise<T> {
  let delay = 1000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (attempt < retries && isTransient(err)) {
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 16_000);
        continue;
      }
      throw err;
    }
  }
}

/** Wrap a tool handler so known failures return `{ error }` instead of throwing. */
function guard(
  handler: (args: any) => Promise<CallToolResult>,
): (args: any) => Promise<CallToolResult> {
  return async (args: any) => {
    try {
      return await handler(args);
    } catch (err) {
      if (err instanceof AccountNotAuthorized || err instanceof GoogleApiError) {
        return jsonResult({ error: err.message });
      }
      if (err instanceof ConfigError) {
        return jsonResult({ error: `Configuration problem: ${err.message}` });
      }
      // Treat anything with an HTTP shape as a Google API error.
      const e = err as { response?: unknown; code?: unknown };
      if (e.response !== undefined || e.code !== undefined) {
        return jsonResult({ error: describeHttpError(err) });
      }
      return jsonResult({
        error: `Unexpected error: ${(err as Error).name}: ${(err as Error).message}`,
      });
    }
  };
}

const clamp = (n: number, lo: number, hi: number) => Math.max(lo, Math.min(n, hi));

// --- Gmail parsing -------------------------------------------------------- //

function headersToDict(headers: gmail_v1.Schema$MessagePartHeader[] = []): Record<string, string> {
  const out: Record<string, string> = {};
  for (const h of headers) {
    if (h.name) out[h.name.toLowerCase()] = h.value ?? "";
  }
  return out;
}

function decodeBody(data: string): string {
  return Buffer.from(data, "base64url").toString("utf-8");
}

/** Walk a Gmail payload and return the best-effort plain-text body. */
function extractPlainText(payload?: gmail_v1.Schema$MessagePart): string {
  if (!payload) return "";
  const body = payload.body;
  if (payload.mimeType === "text/plain" && body?.data) {
    return decodeBody(body.data);
  }
  const parts = payload.parts ?? [];
  for (const part of parts) {
    if (part.mimeType === "text/plain" && part.body?.data) {
      return decodeBody(part.body.data);
    }
  }
  for (const part of parts) {
    const text = extractPlainText(part);
    if (text) return text;
  }
  return body?.data ? decodeBody(body.data) : "";
}

function summarizeMessage(msg: gmail_v1.Schema$Message): Record<string, unknown> {
  const h = headersToDict(msg.payload?.headers ?? []);
  return {
    id: msg.id,
    thread_id: msg.threadId,
    labels: msg.labelIds ?? [],
    // When Gmail received it (ms since epoch); unlike `date`, not set by the sender.
    internal_date: msg.internalDate ?? null,
    from: h["from"] ?? "",
    to: h["to"] ?? "",
    cc: h["cc"] ?? "",
    subject: h["subject"] ?? "",
    date: h["date"] ?? "",
    snippet: msg.snippet ?? "",
  };
}

/** Headers and snippets of the given messages, in the same order. */
function summaries(svc: gmail_v1.Gmail, ids: string[]): Promise<Record<string, unknown>[]> {
  return pooled(ids, async (id) => {
    const full = await execute(() =>
      svc.users.messages.get({
        userId: "me",
        id,
        format: "metadata",
        metadataHeaders: ["From", "To", "Cc", "Subject", "Date"],
      }),
    );
    return summarizeMessage(full.data);
  });
}

// --------------------------------------------------------------------------- //
// Tools
// --------------------------------------------------------------------------- //

server.tool(
  "list_accounts",
  "List configured Google accounts and whether each is authorized (has a stored refresh token).",
  {},
  guard(async () => {
    const store = new TokenStore();
    const authorized = new Set(store.accounts());
    const registry = getAccounts();
    const accounts: Record<string, unknown>[] = registry.map((acct) => ({
      account: acct,
      authorized: authorized.has(acct),
    }));
    for (const acct of [...authorized].filter((a) => !registry.includes(a)).sort()) {
      accounts.push({ account: acct, authorized: true, in_registry: false });
    }
    return jsonResult({
      accounts,
      authorized_count: registry.filter((a) => authorized.has(a)).length,
      total: registry.length,
      hint: "Run `npm run auth -- <account>` for any account that is not authorized.",
    });
  }),
);

server.tool(
  "gmail_search",
  "Search Gmail for an account using Gmail query syntax (e.g. 'from:boss is:unread newer_than:7d').",
  {
    account: z.string().describe("Account email (must be authorized)."),
    query: z.string().describe("Gmail search query."),
    max_results: z.number().int().optional().describe("Max messages to return (1-100, default 10)."),
    page_token: z.string().optional().describe("next_page_token of the previous answer to the same query."),
  },
  guard(async ({ account, query, max_results, page_token }) => {
    const max = clamp(max_results ?? 10, 1, 100);
    const svc = gmail(account);
    const listing = await execute(() =>
      svc.users.messages.list({ userId: "me", q: query, maxResults: max, pageToken: page_token }),
    );
    const ids = (listing.data.messages ?? []).map((m) => m.id!).filter(Boolean);
    const messages = await summaries(svc, ids);
    return jsonResult({ account, query, count: messages.length, next_page_token: listing.data.nextPageToken ?? null, messages });
  }),
);

server.tool(
  "gmail_unread_count",
  "Number of unread messages in a mailbox: all of them, and those in the inbox.",
  { account: z.string().describe("Account email (must be authorized).") },
  guard(async ({ account }) => jsonResult({ account, ...(await countUnread(gmail(account), execute)) })),
);

server.tool(
  "gmail_find_unread",
  "Ids of unread messages that match a Gmail query, without spam and trash, plus a few examples. Changes nothing.",
  {
    account: z.string().describe("Account email (must be authorized)."),
    query: z.string().describe("Gmail search query; only unread messages are returned."),
    examples: z.number().int().min(0).max(20).optional().describe("How many to show with headers (default 8)."),
  },
  guard(async ({ account, query, examples }) => {
    const svc = gmail(account);
    const { ids, more } = await findUnread(svc, execute, query);
    return jsonResult({ account, query, count: ids.length, more, ids, examples: await summaries(svc, ids.slice(0, examples ?? 8)) });
  }),
);

const idList = (what: string) =>
  z.array(z.string().regex(/^[0-9a-zA-Z_-]{1,64}$/)).max(MAX_MARK).optional().describe(what);

server.tool(
  "gmail_mark_read",
  "Mark messages as read: removes the UNREAD label and changes nothing else. Needs the gmail.modify scope.",
  {
    account: z.string().describe("Account email (must be authorized)."),
    message_ids: idList("Message ids."),
    thread_ids: idList("Thread ids: every unread message of the thread."),
    found_unread: z.boolean().optional().describe("message_ids come from gmail_find_unread: mark them without checking each one."),
  },
  guard(async ({ account, message_ids = [], thread_ids = [], found_unread }) => {
    const svc = gmail(account);
    return jsonResult({
      account,
      ...(found_unread && !thread_ids.length
        ? await markFound(svc, execute, message_ids)
        : await markRead(svc, execute, message_ids, thread_ids)),
    });
  }),
);

server.tool(
  "gmail_get_thread",
  "Fetch a full Gmail thread (all messages, headers, and plain-text bodies).",
  {
    account: z.string().describe("Account email (must be authorized)."),
    thread_id: z.string().describe("Gmail thread id (from gmail_search)."),
  },
  guard(async ({ account, thread_id }) => {
    const svc = gmail(account);
    const thread = await execute(() =>
      svc.users.threads.get({ userId: "me", id: thread_id, format: "full" }),
    );
    const messages = (thread.data.messages ?? []).map((msg) => ({
      ...summarizeMessage(msg),
      body: extractPlainText(msg.payload),
    }));
    return jsonResult({ account, thread_id, messages });
  }),
);

server.tool(
  "gmail_create_draft",
  "Create a Gmail draft (does NOT send it).",
  {
    account: z.string().describe("Account email (must be authorized)."),
    to: z.string().describe("Recipient address(es), comma-separated."),
    subject: z.string().describe("Email subject."),
    body: z.string().describe("Plain-text email body."),
  },
  guard(async ({ account, to, subject, body }) => {
    const raw = Buffer.from(buildMime({ from: account, to: [to], subject, body }), "utf-8").toString("base64url");

    const svc = gmail(account);
    const draft = await execute(() =>
      svc.users.drafts.create({ userId: "me", requestBody: { message: { raw } } }),
    );
    return jsonResult({
      account,
      draft_id: draft.data.id,
      message_id: draft.data.message?.id,
      to,
      subject,
      status: "draft created (not sent)",
    });
  }),
);

/** Upper limit on To + Cc + Bcc of one message: this tool is for letters, not mailings. */
const MAX_RECIPIENTS = 20;
const MAX_ATTACHED = 20 * 1024 * 1024;

const addresses = (what: string) => z.array(z.string().email()).describe(`${what}: bare email addresses.`);

server.tool(
  "gmail_send",
  "Send an email right away from one of the accounts. It cannot be undone. Call it only after the user " +
    "approved this exact sender, recipients, subject and text. To answer a message, also pass its id as " +
    "reply_to_message_id; recipients are never added automatically.",
  {
    account: z.string().describe("Sender: account email (must be authorized)."),
    to: addresses("To").min(1),
    cc: addresses("Cc").optional(),
    bcc: addresses("Bcc").optional(),
    subject: z.string().min(1).describe("Subject; for an answer usually 'Re: <original subject>'."),
    body: z.string().min(1).describe("Plain-text body."),
    reply_to_message_id: z.string().optional().describe("Gmail id of the message being answered (from gmail_search or gmail_get_thread)."),
    attachments: z
      .array(z.object({ filename: z.string().min(1).max(255), mime_type: z.string().max(100), data: z.string().min(1).describe("base64") }))
      .max(5)
      .optional()
      .describe("Files, together up to 20 MB."),
  },
  guard(async ({ account, to, cc, bcc, subject, body, reply_to_message_id, attachments }) => {
    const total = to.length + (cc?.length ?? 0) + (bcc?.length ?? 0);
    if (total > MAX_RECIPIENTS) {
      return jsonResult({ error: `Not sent: ${total} recipients, the limit is ${MAX_RECIPIENTS}.` });
    }
    const files = (attachments ?? []) as Array<{ filename: string; mime_type: string; data: string }>;
    const bytes = files.reduce((n, a) => n + Buffer.byteLength(a.data, "base64"), 0);
    if (bytes > MAX_ATTACHED) {
      return jsonResult({ error: "Not sent: the files are larger than 20 MB together." });
    }
    const svc = gmail(account);
    const sendAs = await execute(() => svc.users.settings.sendAs.list({ userId: "me" }));
    const fromName = sendAs.data.sendAs?.find((s) => s.sendAsEmail?.toLowerCase() === account.trim().toLowerCase())?.displayName;

    let threadId: string | undefined;
    let original: Record<string, string> = {};
    if (reply_to_message_id) {
      const msg = await execute(() =>
        svc.users.messages.get({
          userId: "me",
          id: reply_to_message_id,
          format: "metadata",
          metadataHeaders: ["Message-ID", "References"],
        }),
      );
      threadId = msg.data.threadId ?? undefined;
      original = headersToDict(msg.data.payload?.headers ?? []);
    }
    const mime = buildMime({
      from: account.trim().toLowerCase(),
      fromName: fromName ?? undefined,
      to,
      cc,
      bcc,
      subject,
      body,
      inReplyTo: original["message-id"],
      references: original["references"],
      attachments: files.map((a) => ({ filename: a.filename, mimeType: a.mime_type, data: a.data })),
    });
    // Files go through the upload address: the plain one takes only small messages.
    const params = files.length
      ? { userId: "me", requestBody: { threadId }, media: { mimeType: "message/rfc822", body: mime } }
      : { userId: "me", requestBody: { raw: Buffer.from(mime, "utf-8").toString("base64url"), threadId } };
    // No retries: after a timeout or a 5xx the message may already be on its way.
    const sent = await execute(() => svc.users.messages.send(params, { retry: false }), 0);
    return jsonResult({ account, message_id: sent.data.id, thread_id: sent.data.threadId, to, cc, bcc, subject, status: "sent" });
  }),
);

server.tool(
  "drive_search",
  "Search Google Drive for an account by file name / full-text content.",
  {
    account: z.string().describe("Account email (must be authorized)."),
    query: z.string().describe("Free text matched against file name and content."),
    max_results: z.number().int().optional().describe("Max files to return (1-50, default 10)."),
  },
  guard(async ({ account, query, max_results }) => {
    const max = clamp(max_results ?? 10, 1, 50);
    const safe = query.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
    const q = `(name contains '${safe}' or fullText contains '${safe}') and trashed = false`;
    const svc = drive(account);
    const res = await execute(() =>
      svc.files.list({
        q,
        pageSize: max,
        fields: DRIVE_FIELDS,
        orderBy: "modifiedTime desc",
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      }),
    );
    return jsonResult({ account, query, files: res.data.files ?? [] });
  }),
);

server.tool(
  "drive_read_file",
  "Read a Drive file's content (Google Docs/Sheets/Slides are exported to text). Binary or oversized files return metadata only.",
  {
    account: z.string().describe("Account email (must be authorized)."),
    file_id: z.string().describe("Drive file id (from drive_search / drive_list_recent)."),
  },
  guard(async ({ account, file_id }) => {
    const svc = drive(account);
    const metaRes = await execute(() =>
      svc.files.get({
        fileId: file_id,
        fields: "id, name, mimeType, size, modifiedTime, webViewLink",
        supportsAllDrives: true,
      }),
    );
    const meta = metaRes.data;
    const mime = meta.mimeType ?? "";
    const result: Record<string, unknown> = { account, metadata: meta };

    if (mime in GOOGLE_EXPORTS) {
      const exp = await execute(() =>
        svc.files.export(
          { fileId: file_id, mimeType: GOOGLE_EXPORTS[mime] },
          { responseType: "text" },
        ),
      );
      const text = String(exp.data ?? "");
      result.content = text.slice(0, MAX_INLINE_CHARS);
      result.truncated = text.length > MAX_INLINE_CHARS;
      return jsonResult(result);
    }

    if (mime.startsWith("text/") || mime === "application/json" || mime === "application/xml") {
      const size = Number(meta.size ?? 0);
      if (size && size > MAX_INLINE_CHARS) {
        result.note = `File too large to return inline (${size} bytes).`;
        return jsonResult(result);
      }
      const media = await execute(() =>
        svc.files.get({ fileId: file_id, alt: "media" }, { responseType: "text" }),
      );
      result.content = String(media.data ?? "");
      return jsonResult(result);
    }

    result.note = `Binary file (${mime}) not returned inline. Open via webViewLink.`;
    return jsonResult(result);
  }),
);

server.tool(
  "drive_list_recent",
  "List the most recently modified Drive files for an account.",
  {
    account: z.string().describe("Account email (must be authorized)."),
    max_results: z.number().int().optional().describe("Max files to return (1-50, default 20)."),
  },
  guard(async ({ account, max_results }) => {
    const max = clamp(max_results ?? 20, 1, 50);
    const svc = drive(account);
    const res = await execute(() =>
      svc.files.list({
        q: "trashed = false",
        pageSize: max,
        fields: DRIVE_FIELDS,
        orderBy: "modifiedTime desc",
        supportsAllDrives: true,
        includeItemsFromAllDrives: true,
      }),
    );
    return jsonResult({ account, files: res.data.files ?? [] });
  }),
);

const ACCOUNT = z.string().describe("Account email (must be authorized).");
const CALENDAR = z.string().max(300).optional().describe("Calendar id, default: the primary calendar.");
const EVENT = z.string().min(1).max(1100).describe("Event id.");
const NOTIFY = z.boolean().optional().describe("Send Google's e-mails to the guests (default false).");
const ETAG = z.string().max(200).optional().describe("Refuse when the event changed since it was read.");
const WHEN = "RFC3339 date and time, or YYYY-MM-DD for a whole day";
const details = {
  time_zone: z.string().max(60).optional().describe("IANA zone for times without an offset."),
  location: z.string().max(1000).optional(),
  description: z.string().max(8000).optional(),
  attendees: z.array(z.string().email()).max(50).optional().describe("Guests to invite (an update adds them to the present ones)."),
  reminder_minutes: z.number().int().min(0).max(40320).optional().describe("One popup reminder instead of the calendar's default ones."),
};

server.tool(
  "calendar_list_calendars",
  "All calendars in an account's calendar list.",
  { account: ACCOUNT },
  guard(async ({ account }) => jsonResult({ account, calendars: await listCalendars(calendar(account), execute) })),
);

server.tool(
  "calendar_list_events",
  "Events from all calendars of an account (public holidays left out) within an optional time window.",
  {
    account: ACCOUNT,
    time_min: z.string().optional().describe("RFC3339 lower bound, e.g. 2026-05-29T00:00:00Z."),
    time_max: z.string().optional().describe("RFC3339 upper bound."),
    query: z.string().max(300).optional().describe("Free text search."),
  },
  guard(async ({ account, time_min, time_max, query }) =>
    jsonResult({ account, ...(await allEvents(calendar(account), execute, { timeMin: time_min, timeMax: time_max, query })) })),
);

server.tool(
  "calendar_get_event",
  "One event.",
  { account: ACCOUNT, calendar_id: CALENDAR, event_id: EVENT },
  guard(async ({ account, calendar_id, event_id }) =>
    jsonResult({ account, event: await getEvent(calendar(account), execute, calendar_id ?? "primary", event_id) })),
);

server.tool(
  "calendar_create_event",
  "Create an event. Never retried.",
  {
    account: ACCOUNT, calendar_id: CALENDAR,
    summary: z.string().describe("Event title."),
    start: z.string().describe(`Start: ${WHEN}.`),
    end: z.string().describe(`End: ${WHEN}; the end day itself is not included.`),
    ...details, notify: NOTIFY,
  },
  guard(async ({ account, calendar_id, notify, attendees, ...change }) =>
    jsonResult({ account, event: await createEvent(calendar(account), calendar_id ?? "primary", { ...change, add_attendees: attendees }, notify) })),
);

server.tool(
  "calendar_update_event",
  "Change the given fields of one event. Never retried.",
  {
    account: ACCOUNT, calendar_id: CALENDAR, event_id: EVENT,
    summary: z.string().optional(), start: z.string().optional().describe(WHEN), end: z.string().optional().describe(WHEN),
    ...details, notify: NOTIFY, etag: ETAG,
  },
  guard(async ({ account, calendar_id, event_id, notify, etag, attendees, ...change }) =>
    jsonResult({ account, event: await updateEvent(calendar(account), execute, calendar_id ?? "primary", event_id, { ...change, add_attendees: attendees }, notify, etag) })),
);

server.tool(
  "calendar_delete_event",
  "Delete one event. Never retried.",
  { account: ACCOUNT, calendar_id: CALENDAR, event_id: EVENT, notify: NOTIFY, etag: ETAG },
  guard(async ({ account, calendar_id, event_id, notify, etag }) => {
    await deleteEvent(calendar(account), calendar_id ?? "primary", event_id, notify, etag);
    return jsonResult({ account, deleted: event_id });
  }),
);

// --------------------------------------------------------------------------- //
// Entry point
// --------------------------------------------------------------------------- //

async function main(): Promise<void> {
  // The SDK joins its whole buffer on every chunk, half a minute for a letter with large files: give it whole lines.
  let waiting: Buffer[] = [];
  const input = process.stdin.pipe(
    new Transform({
      transform(chunk: Buffer, _encoding, done) {
        waiting.push(chunk);
        if (!chunk.includes(10)) return done();
        const whole = Buffer.concat(waiting);
        waiting = [];
        done(null, whole);
      },
    }),
  );
  const transport = new StdioServerTransport(input as unknown as Readable);
  await server.connect(transport);
  // Logs must go to stderr — stdout is the MCP stdio channel.
  console.error("google-multi-mcp running on stdio");
}

main().catch((err) => {
  console.error("Fatal:", err);
  process.exit(1);
});
