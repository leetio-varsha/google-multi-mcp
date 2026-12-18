/**
 * Calendar logic on top of the Google client: every calendar of an account in one list, and changes of
 * single events. Changes are never retried: a lost answer must not lead to a second event or invitation.
 */

import type { calendar_v3 } from "googleapis";
import { pooled } from "./unread.js";

type Run = <T>(fn: () => Promise<T>) => Promise<T>;
type Svc = calendar_v3.Calendar;
type Ev = calendar_v3.Schema$Event;

const MAX_PER_CALENDAR = 250;
const ALL_DAY = /^\d{4}-\d\d-\d\d$/;

/** `2026-12-18` = all day; anything else is a date and time, read in `zone` unless it carries an offset. */
export function moment(value: string, zone?: string): calendar_v3.Schema$EventDateTime {
  // the explicit nulls let a patch turn an all-day event into a timed one and back
  return ALL_DAY.test(value)
    ? { date: value, dateTime: null, timeZone: null }
    : { dateTime: value, date: null, timeZone: zone ?? null };
}

export function describeEvent(ev: Ev) {
  const guests = (ev.attendees ?? []).filter((a) => !a.resource);
  return {
    id: ev.id,
    ical_uid: ev.iCalUID ?? ev.id,
    etag: ev.etag ?? null,
    summary: ev.summary ?? "",
    start: ev.start?.dateTime ?? ev.start?.date ?? null,
    end: ev.end?.dateTime ?? ev.end?.date ?? null,
    all_day: Boolean(ev.start?.date),
    location: ev.location ?? "",
    description: ev.description ?? "",
    organizer: ev.organizer?.email ?? "",
    organizer_self: ev.organizer?.self ?? false,
    guests: guests.filter((a) => !a.self).map((a) => a.email ?? ""),
    my_answer: guests.find((a) => a.self)?.responseStatus ?? null,
    free: ev.transparency === "transparent",
    recurring_event_id: ev.recurringEventId ?? null,
    recurring: Boolean(ev.recurringEventId || ev.recurrence?.length),
    meeting_link: ev.hangoutLink ?? ev.conferenceData?.entryPoints?.find((p) => p.entryPointType === "video")?.uri ?? "",
    reminder_minutes: ev.reminders?.useDefault ? null : ev.reminders?.overrides?.find((r) => r.method === "popup")?.minutes ?? null,
    type: ev.eventType ?? "default",
    html_link: ev.htmlLink ?? "",
  };
}

export async function listCalendars(svc: Svc, run: Run) {
  const out: calendar_v3.Schema$CalendarListEntry[] = [];
  let pageToken: string | undefined;
  do {
    const page = await run(() => svc.calendarList.list({ maxResults: 250, pageToken }));
    out.push(...(page.data.items ?? []));
    pageToken = page.data.nextPageToken ?? undefined;
  } while (pageToken);
  return out.map((c) => ({
    id: c.id!, name: c.summaryOverride ?? c.summary ?? "", primary: c.primary ?? false, role: c.accessRole ?? "",
    can_write: c.accessRole === "owner" || c.accessRole === "writer", time_zone: c.timeZone ?? "",
  }));
}

export interface Window { timeMin?: string; timeMax?: string; query?: string }

async function eventsOf(svc: Svc, run: Run, calendarId: string, w: Window) {
  const res = await run(() => svc.events.list({
    calendarId, singleEvents: true, orderBy: "startTime", maxResults: MAX_PER_CALENDAR,
    timeMin: w.timeMin, timeMax: w.timeMax, q: w.query,
  }));
  return { events: res.data.items ?? [], more: Boolean(res.data.nextPageToken) };
}

/** Events of every calendar of the account except public holidays. One unreadable calendar does not hide the others. */
export async function allEvents(svc: Svc, run: Run, w: Window) {
  const calendars = (await listCalendars(svc, run)).filter((c) => !c.id.includes("#holiday@"));
  const failed: string[] = [], cut: string[] = [];
  const parts = await pooled(calendars, async (c) => {
    try {
      const { events, more } = await eventsOf(svc, run, c.id, w);
      if (more) cut.push(c.name);
      return events.map((e) => ({ ...describeEvent(e), calendar_id: c.id, calendar: c.name, primary: c.primary, can_write: c.can_write }));
    } catch {
      failed.push(c.name);
      return [];
    }
  }, 4);
  if (calendars.length && failed.length === calendars.length) throw new Error("no calendar of this account could be read");
  return { events: parts.flat(), failed, cut };
}

export async function getEvent(svc: Svc, run: Run, calendarId: string, eventId: string) {
  return describeEvent((await run(() => svc.events.get({ calendarId, eventId }))).data);
}

export interface Change {
  summary?: string; start?: string; end?: string; time_zone?: string; location?: string; description?: string;
  add_attendees?: string[]; reminder_minutes?: number;
}

function body(c: Change): Ev {
  return {
    ...(c.summary !== undefined ? { summary: c.summary } : {}),
    ...(c.start !== undefined ? { start: moment(c.start, c.time_zone) } : {}),
    ...(c.end !== undefined ? { end: moment(c.end, c.time_zone) } : {}),
    ...(c.location !== undefined ? { location: c.location } : {}),
    ...(c.description !== undefined ? { description: c.description } : {}),
    ...(c.reminder_minutes !== undefined
      ? { reminders: { useDefault: false, overrides: [{ method: "popup", minutes: c.reminder_minutes }] } } : {}),
  };
}

const updates = (notify?: boolean) => (notify ? "all" : "none");

export async function createEvent(svc: Svc, calendarId: string, c: Change, notify?: boolean) {
  const res = await svc.events.insert({
    calendarId, sendUpdates: updates(notify),
    requestBody: { ...body(c), ...(c.add_attendees?.length ? { attendees: c.add_attendees.map((email) => ({ email })) } : {}) },
  }, { retry: false });
  return describeEvent(res.data);
}

/** With `etag` the change is refused (HTTP 412) when the event is no longer the one that was shown. */
export async function updateEvent(svc: Svc, run: Run, calendarId: string, eventId: string, c: Change, notify?: boolean, etag?: string) {
  let attendees: Ev["attendees"];
  if (c.add_attendees?.length) { // a patch replaces the whole list, so the old guests and their answers go in too
    const now = (await run(() => svc.events.get({ calendarId, eventId }))).data.attendees ?? [];
    const known = new Set(now.map((a) => a.email?.toLowerCase()));
    attendees = [...now, ...c.add_attendees.filter((e) => !known.has(e.toLowerCase())).map((email) => ({ email }))];
  }
  const res = await svc.events.patch(
    { calendarId, eventId, sendUpdates: updates(notify), requestBody: { ...body(c), ...(attendees ? { attendees } : {}) } },
    { retry: false, headers: etag ? { "If-Match": etag } : {} },
  );
  return describeEvent(res.data);
}

export async function deleteEvent(svc: Svc, calendarId: string, eventId: string, notify?: boolean, etag?: string) {
  await svc.events.delete({ calendarId, eventId, sendUpdates: updates(notify) }, { retry: false, headers: etag ? { "If-Match": etag } : {} });
}
