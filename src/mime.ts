/**
 * Builds RFC 5322 messages for the Gmail API: UTF-8 subjects and names as
 * RFC 2047 encoded words, UTF-8 bodies as base64, no line breaks in headers.
 */
import { randomUUID } from "node:crypto";

export interface Attachment {
  filename: string;
  mimeType: string;
  /** base64 */
  data: string;
}

export interface OutgoingMessage {
  from: string;
  fromName?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  /** Message-ID header of the message being answered, with its References chain. */
  inReplyTo?: string;
  references?: string;
  attachments?: Attachment[];
}

const oneLine = (s: string) => s.replace(/[\r\n\0]+/g, " ").trim();

/** RFC 2047: encoded words of at most 75 characters, never splitting a character. */
export function encodeHeader(value: string): string {
  const text = oneLine(value);
  if (/^[\x20-\x7e]*$/.test(text)) return text;
  const words: string[] = [];
  let chunk = "";
  for (const char of text) {
    if (Buffer.byteLength(chunk + char, "utf-8") > 45) {
      words.push(chunk);
      chunk = "";
    }
    chunk += char;
  }
  words.push(chunk);
  return words.map((w) => `=?UTF-8?B?${Buffer.from(w, "utf-8").toString("base64")}?=`).join("\r\n ");
}

function sender(address: string, name?: string): string {
  const clean = oneLine(name ?? "");
  if (!clean) return address;
  const encoded = encodeHeader(clean);
  return `${encoded === clean ? `"${clean.replace(/(["\\])/g, "\\$1")}"` : encoded} <${address}>`;
}

const lines = (base64: string) => (base64.match(/.{1,76}/g) ?? []).join("\r\n");

/** RFC 2231 name for every reader, plus a plain ASCII one for old readers. */
function filePart(a: Attachment): string {
  const name = oneLine(a.filename).replace(/[/\\]/g, "_") || "file";
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(/['()*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  const type = /^[\w.+-]+\/[\w.+-]+$/.test(a.mimeType) ? a.mimeType : "application/octet-stream";
  return [
    `Content-Type: ${type}`,
    `Content-Disposition: attachment; filename="${ascii}"; filename*=UTF-8''${encoded}`,
    "Content-Transfer-Encoding: base64",
    "",
    lines(a.data),
  ].join("\r\n");
}

export function buildMime(m: OutgoingMessage): string {
  const headers = [
    `From: ${sender(oneLine(m.from), m.fromName)}`,
    `To: ${m.to.map(oneLine).join(", ")}`,
    m.cc?.length ? `Cc: ${m.cc.map(oneLine).join(", ")}` : "",
    m.bcc?.length ? `Bcc: ${m.bcc.map(oneLine).join(", ")}` : "",
    `Subject: ${encodeHeader(m.subject)}`,
    m.inReplyTo ? `In-Reply-To: ${oneLine(m.inReplyTo)}` : "",
    m.inReplyTo ? `References: ${oneLine(`${m.references ?? ""} ${m.inReplyTo}`)}` : "",
    "MIME-Version: 1.0",
  ].filter(Boolean);
  const body = Buffer.from(m.body.replace(/\r?\n/g, "\r\n"), "utf-8").toString("base64");
  const textPart = `Content-Type: text/plain; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${lines(body)}`;
  if (!m.attachments?.length) return `${headers.join("\r\n")}\r\n${textPart}`;
  const boundary = `=_${randomUUID()}`;
  const parts = [textPart, ...m.attachments.map(filePart)].map((p) => `--${boundary}\r\n${p}\r\n`).join("");
  return `${headers.join("\r\n")}\r\nContent-Type: multipart/mixed; boundary="${boundary}"\r\n\r\n${parts}--${boundary}--\r\n`;
}
