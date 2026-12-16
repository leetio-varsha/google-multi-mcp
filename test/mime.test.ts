import assert from "node:assert/strict";
import { test } from "node:test";
import { buildMime, encodeHeader } from "../src/mime.js";

const decode = (h: string) =>
  h.split("\r\n ").map((w) => Buffer.from(w.slice(10, -2), "base64").toString("utf-8")).join("");

test("ASCII headers stay as they are, others become encoded words of legal length", () => {
  assert.equal(encodeHeader("Re: invoice 12"), "Re: invoice 12");
  const subject = "Договір і рахунок за листопад, версія 2 🙂 ".repeat(4).trim();
  const encoded = encodeHeader(subject);
  assert.ok(encoded.split("\r\n ").every((w) => w.length <= 75));
  assert.equal(decode(encoded), subject);
});

test("a line break cannot add a header", () => {
  const mime = buildMime({
    from: "a@x.io", fromName: "A\r\nBcc: evil@x.io", to: ["b@x.io"], subject: "Hi\r\nBcc: evil@x.io", body: "t",
    inReplyTo: "<1@x>\r\nBcc: evil@x.io",
  });
  assert.ok(!/^Bcc:/m.test(mime.split("\r\n\r\n")[0]));
});

test("an answer carries the thread headers and the body survives", () => {
  const body = "Привет!\nВторая строка " + "x".repeat(200);
  const mime = buildMime({
    from: "a@x.io", fromName: "Юрий", to: ["b@x.io", "c@x.io"], cc: ["d@x.io"], subject: "Re: x", body,
    inReplyTo: "<2@x>", references: "<1@x>",
  });
  const [head, encoded] = mime.split("\r\n\r\n");
  assert.match(head, /^From: =\?UTF-8\?B\?.+\?= <a@x\.io>\r\nTo: b@x\.io, c@x\.io\r\nCc: d@x\.io\r\n/);
  assert.match(head, /In-Reply-To: <2@x>\r\nReferences: <1@x> <2@x>/);
  assert.ok(encoded.split("\r\n").every((l) => l.length <= 76));
  assert.equal(Buffer.from(encoded, "base64").toString("utf-8"), body.replace("\n", "\r\n"));
});

test("files travel whole, with a name in any alphabet that cannot add a header", () => {
  const data = Buffer.from(Array.from({ length: 5000 }, (_, i) => i % 256));
  const mime = buildMime({
    from: "a@x.io", to: ["b@x.io"], subject: "x", body: "Привет",
    attachments: [{ filename: 'Договір "1"\r\nBcc: evil@x.io.pdf', mimeType: "application/pdf\r\nX: 1", data: data.toString("base64") }],
  });
  const boundary = /boundary="([^"]+)"/.exec(mime)![1];
  const parts = mime.split(`--${boundary}`);
  assert.equal(parts.length, 4);
  assert.equal(parts[3], "--\r\n");
  assert.ok(!/^(Bcc|X):/m.test(mime));
  const [head, body] = parts[2].trim().split("\r\n\r\n");
  assert.match(head, /^Content-Type: application\/octet-stream\r\n/);
  assert.equal(decodeURIComponent(/filename\*=UTF-8''(\S+)/.exec(head)![1]), 'Договір "1" Bcc: evil@x.io.pdf');
  assert.deepEqual(Buffer.from(body, "base64"), data);
  assert.ok(mime.split("\r\n").every((l) => l.length <= 998));
  assert.equal(Buffer.from(parts[1].trim().split("\r\n\r\n")[1], "base64").toString("utf-8"), "Привет");
});
