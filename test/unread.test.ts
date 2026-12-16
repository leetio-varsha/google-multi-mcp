import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_MARK, findUnread, markFound, markRead, pooled } from "../src/unread.js";

const run = <T>(fn: () => Promise<T>) => fn();
const gone = Object.assign(new Error("not found"), { code: 404 });

function fake(labels: Record<string, string[]>, threads: Record<string, string[]> = {}) {
  const changes: any[] = [], lists: any[] = [];
  const msg = (id: string) => ({ id, labelIds: labels[id] });
  const svc = { users: {
    messages: {
      get: async ({ id }: any) => { if (!labels[id]) throw gone; return { data: msg(id) }; },
      batchModify: async (a: any) => { changes.push(a); return { data: {} }; },
      list: async (a: any) => {
        lists.push(a);
        const all = Object.keys(labels), from = Number(a.pageToken ?? 0), to = from + a.maxResults;
        return { data: { messages: all.slice(from, to).map((id) => ({ id })), nextPageToken: to < all.length ? String(to) : undefined } };
      },
    },
    threads: { get: async ({ id }: any) => { if (!threads[id]) throw gone; return { data: { messages: threads[id].map(msg) } }; } },
  } } as any;
  return { svc, changes, lists };
}

test("only UNREAD is removed, only from unread messages, each once; bad ids are named", async () => {
  const { svc, changes } = fake({ a: ["UNREAD", "INBOX"], b: ["INBOX"], c: ["UNREAD"] }, { t: ["a", "b", "c"] });
  assert.deepEqual(await markRead(svc, run, ["a", "a", "b", "x"], ["t", "y"]), { marked: 2, missing: ["x", "y"] });
  assert.deepEqual(changes, [{ userId: "me", requestBody: { ids: ["a", "c"], removeLabelIds: ["UNREAD"] } }]);
});

test("ids just found are marked in one request without reading each message", async () => {
  const { svc, changes } = fake({});
  assert.deepEqual(await markFound(svc, run, ["a", "b", "a"]), { marked: 2, missing: [] });
  assert.deepEqual(changes, [{ userId: "me", requestBody: { ids: ["a", "b"], removeLabelIds: ["UNREAD"] } }]);
  await markFound(svc, run, []);
  assert.equal(changes.length, 1);
});

test("nothing unread: Gmail is not asked to change anything", async () => {
  const { svc, changes } = fake({ b: ["INBOX"] });
  assert.deepEqual(await markRead(svc, run, ["b"], []), { marked: 0, missing: [] });
  assert.equal(changes.length, 0);
});

test("a refusal by Google is an error, not a missing message", async () => {
  const { svc } = fake({ a: ["UNREAD"] });
  svc.users.messages.batchModify = async () => { throw Object.assign(new Error("scope"), { code: 403 }); };
  await assert.rejects(markRead(svc, run, ["a"], []), /scope/);
});

test("the search walks the pages, stops at the limit and says that there is more", async () => {
  const labels = Object.fromEntries(Array.from({ length: MAX_MARK + 5 }, (_, i) => [`m${i}`, ["UNREAD"]]));
  const { svc, lists } = fake(labels);
  const r = await findUnread(svc, run, "from:x");
  assert.equal(r.ids.length, MAX_MARK);
  assert.equal(new Set(r.ids).size, MAX_MARK);
  assert.equal(r.more, true);
  assert.ok(lists.every((l) => l.labelIds[0] === "UNREAD" && l.q === "from:x"));
  assert.equal((await findUnread(fake({ a: ["UNREAD"] }).svc, run, "x")).more, false);
});

test("pooled keeps the order and the limit", async () => {
  let now = 0, most = 0;
  const out = await pooled([5, 1, 3, 2, 4], async (n) => { most = Math.max(most, ++now); await new Promise((r) => setTimeout(r, n)); now--; return n * 2; }, 2);
  assert.deepEqual(out, [10, 2, 6, 4, 8]);
  assert.equal(most, 2);
});
