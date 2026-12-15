/**
 * Builds RFC 5322 messages for the Gmail API: UTF-8 subjects and names as
 * RFC 2047 encoded words, UTF-8 bodies as base64, no line breaks in headers.
 */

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
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: base64",
  ].filter(Boolean);
  const body = Buffer.from(m.body.replace(/\r?\n/g, "\r\n"), "utf-8").toString("base64");
  return `${headers.join("\r\n")}\r\n\r\n${(body.match(/.{1,76}/g) ?? []).join("\r\n")}`;
}
