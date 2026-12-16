/**
 * Unread mail: count it, list it, mark it read. The only label change this server can make is
 * removing UNREAD: the label is fixed here and is not a parameter of any tool.
 */

import type { gmail_v1 } from "googleapis";

/** Gmail accepts at most 1000 ids in one batchModify; one call of ours never goes above that. */
export const MAX_MARK = 1000;

type Run = <T>(fn: () => Promise<T>) => Promise<T>;

/** Map with a limited number of calls in flight, keeping the order. */
export async function pooled<A, B>(items: A[], fn: (item: A) => Promise<B>, width = 8): Promise<B[]> {
  const out = new Array<B>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(width, items.length) }, async () => {
      while (next < items.length) {
        const i = next++;
        out[i] = await fn(items[i]);
      }
    }),
  );
  return out;
}

/** Exact numbers kept by Gmail itself. */
export async function countUnread(svc: gmail_v1.Gmail, run: Run) {
  const [all, inbox] = await Promise.all(
    ["UNREAD", "INBOX"].map((id) => run(() => svc.users.labels.get({ userId: "me", id }))),
  );
  return { unread: all.data.messagesUnread ?? 0, unread_inbox: inbox.data.messagesUnread ?? 0 };
}

/** Ids of unread messages that match `query`, newest first, up to `max`. Spam and trash are left out. */
export async function findUnread(svc: gmail_v1.Gmail, run: Run, query: string, max = MAX_MARK) {
  const ids: string[] = [];
  let pageToken: string | undefined;
  do {
    const page = await run(() =>
      svc.users.messages.list({
        userId: "me", q: query, labelIds: ["UNREAD"], maxResults: Math.min(500, max - ids.length), pageToken,
      }),
    );
    for (const m of page.data.messages ?? []) if (m.id) ids.push(m.id);
    pageToken = page.data.nextPageToken ?? undefined;
  } while (pageToken && ids.length < max);
  return { ids, more: Boolean(pageToken) };
}

const status = (err: unknown) => {
  const e = err as { code?: number | string; response?: { status?: number } };
  return String(e.response?.status ?? e.code ?? "");
};

/** Remove UNREAD from ids that findUnread has just returned: one request, no look at each message. */
export async function markFound(svc: gmail_v1.Gmail, run: Run, ids: string[]) {
  const unique = [...new Set(ids)];
  if (unique.length)
    await run(() => svc.users.messages.batchModify({ userId: "me", requestBody: { ids: unique, removeLabelIds: ["UNREAD"] } }));
  return { marked: unique.length, missing: [] as string[] };
}

/** Remove UNREAD from the given messages and from the messages of the given threads. */
export async function markRead(svc: gmail_v1.Gmail, run: Run, messageIds: string[], threadIds: string[]) {
  const missing: string[] = [];
  const found = async <T>(id: string, fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await run(fn);
    } catch (err) {
      // 404: gone. 400: not a Gmail id. One bad id must not stop the others.
      if (!["404", "400"].includes(status(err))) throw err;
      missing.push(id);
      return undefined;
    }
  };
  const messages = await pooled([...new Set(messageIds)], async (id) =>
    (await found(id, () => svc.users.messages.get({ userId: "me", id, format: "minimal" })))?.data);
  const threads = await pooled([...new Set(threadIds)], async (id) =>
    (await found(id, () => svc.users.threads.get({ userId: "me", id, format: "minimal" })))?.data.messages ?? []);
  const unread = [...new Set(
    [...messages, ...threads.flat()].filter((m) => m?.labelIds?.includes("UNREAD")).map((m) => m!.id!),
  )];
  let marked = 0;
  for (let i = 0; i < unread.length; i += MAX_MARK) {
    const ids = unread.slice(i, i + MAX_MARK);
    await run(() => svc.users.messages.batchModify({ userId: "me", requestBody: { ids, removeLabelIds: ["UNREAD"] } }));
    marked += ids.length;
  }
  return { marked, missing };
}
