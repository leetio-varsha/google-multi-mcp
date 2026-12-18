import assert from "node:assert/strict";
import { test } from "node:test";
import { allEvents, createEvent, deleteEvent, describeEvent, moment, updateEvent } from "../src/calendars.js";

const run = <T>(fn: () => Promise<T>) => fn();

function fake(opts: { broken?: string[] } = {}) {
  const calls: any[] = [];
  const svc = {
    calendarList: { list: async () => ({ data: { items: [
      { id: "me@x.io", summary: "me", primary: true, accessRole: "owner" },
      { id: "fam@group.calendar.google.com", summary: "Семья", accessRole: "reader" },
      { id: "en.spain#holiday@group.v.calendar.google.com", summary: "Holidays", accessRole: "reader" },
    ] } }) },
    events: {
      list: async (a: any) => {
        calls.push(["list", a]);
        if (opts.broken?.includes(a.calendarId)) throw Object.assign(new Error("x"), { code: 403 });
        return { data: { items: [{ id: "e-" + a.calendarId, summary: "S", start: { date: "2026-12-18" }, end: { date: "2026-12-19" } }], nextPageToken: a.calendarId === "me@x.io" ? "p" : undefined } };
      },
      get: async () => ({ data: { id: "e", attendees: [{ email: "Old@x.io", responseStatus: "accepted" }] } }),
      insert: async (a: any, o: any) => { calls.push(["insert", a, o]); return { data: { id: "n", ...a.requestBody } }; },
      patch: async (a: any, o: any) => { calls.push(["patch", a, o]); return { data: { id: "e", ...a.requestBody } }; },
      delete: async (a: any, o: any) => { calls.push(["delete", a, o]); return { data: {} }; },
    },
  } as any;
  return { svc, calls };
}

test("all calendars but public holidays; a broken or cut one is named", async () => {
  const ok = await allEvents(fake().svc, run, {});
  assert.deepEqual(ok.events.map((e) => [e.calendar, e.all_day, e.can_write]), [["me", true, true], ["Семья", true, false]]);
  assert.deepEqual(ok.cut, ["me"]);
  const part = await allEvents(fake({ broken: ["fam@group.calendar.google.com"] }).svc, run, {});
  assert.deepEqual([part.events.length, part.failed], [1, ["Семья"]]);
  await assert.rejects(allEvents(fake({ broken: ["me@x.io", "fam@group.calendar.google.com"] }).svc, run, {}), /no calendar/);
});

test("a day stays a day, a time keeps its zone, and a patch can switch between them", () => {
  assert.deepEqual(moment("2026-12-18"), { date: "2026-12-18", dateTime: null, timeZone: null });
  assert.deepEqual(moment("2026-12-18T15:00:00", "Europe/Madrid"), { dateTime: "2026-12-18T15:00:00", date: null, timeZone: "Europe/Madrid" });
});

test("an own popup reminder is told, a default one is not", () => {
  assert.equal(describeEvent({ id: "e", reminders: { useDefault: false, overrides: [{ method: "email", minutes: 5 }, { method: "popup", minutes: 0 }] } }).reminder_minutes, 0);
  assert.equal(describeEvent({ id: "e", reminders: { useDefault: true } }).reminder_minutes, null);
});

test("guests get e-mails only when asked; changes are not retried and can be tied to the version shown", async () => {
  const { svc, calls } = fake();
  await createEvent(svc, "primary", { summary: "A", start: "2026-12-18", end: "2026-12-19" });
  await updateEvent(svc, run, "primary", "e", { summary: "B", add_attendees: ["old@x.io", "new@x.io"] }, true, '"7"');
  await deleteEvent(svc, "primary", "e", false, '"8"');
  const [ins, pat, del] = calls;
  assert.equal(ins[1].sendUpdates, "none");
  assert.equal(ins[1].requestBody.attendees, undefined);
  assert.equal(pat[1].sendUpdates, "all");
  assert.deepEqual(pat[1].requestBody, { summary: "B", attendees: [{ email: "Old@x.io", responseStatus: "accepted" }, { email: "new@x.io" }] });
  assert.deepEqual([pat[2].headers, del[2].headers, del[1].sendUpdates], [{ "If-Match": '"7"' }, { "If-Match": '"8"' }, "none"]);
  assert.ok(calls.every((c) => c[2].retry === false));
});
