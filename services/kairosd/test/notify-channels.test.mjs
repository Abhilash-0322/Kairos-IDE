// KAI-118: the email and iMessage channels against fakes. SMTP talks to a local fake server over
// plain TCP with the TLS upgrade stubbed (the real client always uses TLS); iMessage runs a
// recording script runner, so no test ever sends mail or a message.
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { test } from "node:test";
import { NOTIFY_DEFAULTS } from "@kairos/domain";

const { smtpSender, buildMessage, encodeHeader, imessageSender, imessageArgs, IMESSAGE_SCRIPT } = await import(new URL("../dist/notifications/index.js", import.meta.url).href);

const SECRET = "hunter2-very-secret";

/** A fake SMTP server: replies from `script(line)` and records every line it read. */
async function fakeSmtp({ starttls = true, auth = "PLAIN LOGIN", refuse = null } = {}) {
  const lines = [];
  let data = false;
  const server = createServer((socket) => {
    socket.write("220 fake.example ESMTP\r\n");
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      let at;
      while ((at = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, at);
        buffer = buffer.slice(at + 2);
        lines.push(line);
        if (data) {
          if (line === ".") { data = false; socket.write("250 queued\r\n"); }
          continue;
        }
        const verb = line.split(" ")[0].toUpperCase();
        if (refuse !== null && verb === refuse.verb) { socket.write(`${refuse.reply}\r\n`); continue; }
        if (verb === "EHLO") socket.write(`250-fake.example\r\n${starttls ? "250-STARTTLS\r\n" : ""}250 AUTH ${auth}\r\n`);
        else if (verb === "STARTTLS") socket.write("220 go ahead\r\n");
        else if (verb === "AUTH") socket.write(line.startsWith("AUTH LOGIN") ? "334 VXNlcm5hbWU6\r\n" : "235 ok\r\n");
        else if (verb === "MAIL" || verb === "RCPT") socket.write("250 ok\r\n");
        else if (verb === "DATA") { data = true; socket.write("354 go\r\n"); }
        else if (verb === "QUIT") { socket.write("221 bye\r\n"); socket.end(); }
        else if (lines.at(-2)?.startsWith("AUTH LOGIN") || lines.at(-3)?.startsWith("AUTH LOGIN")) socket.write(lines.at(-2)?.startsWith("AUTH LOGIN") ? "334 UGFzc3dvcmQ6\r\n" : "235 ok\r\n");
        else socket.write("500 what\r\n");
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { lines, port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

const settings = (port, extra = {}) => ({
  ...NOTIFY_DEFAULTS,
  "notify.email.to": "me@example.com",
  "notify.email.from": "kairos@example.com",
  "notify.email.host": "127.0.0.1",
  "notify.email.port": port,
  "notify.email.security": "starttls",
  "notify.email.user": "me@example.com",
  ...extra,
});
const plain = { open: (host, port) => import("node:net").then(({ connect }) => new Promise((resolve, reject) => { const s = connect({ host, port }); s.once("connect", () => resolve(s)); s.once("error", reject); })), upgrade: async (socket) => socket };

test("SMTP: STARTTLS, AUTH PLAIN with the Keychain password, and one base64 message", async () => {
  const server = await fakeSmtp();
  const asked = [];
  const sender = smtpSender({ ...plain, password: async (user) => { asked.push(user); return SECRET; }, now: () => new Date("2026-12-02T21:00:00Z") });
  await sender.send(settings(server.port), { subject: "Fix login · Claude · completed", text: "completed · all tests pass · hook\n\nRaised: now" });
  await server.close();
  assert.deepEqual(asked, ["me@example.com"]);
  const verbs = server.lines.filter((l) => /^[A-Z]{4}/.test(l)).map((l) => l.split(" ")[0]);
  assert.deepEqual(verbs.slice(0, 7), ["EHLO", "STARTTLS", "EHLO", "AUTH", "MAIL", "RCPT", "DATA"]);
  assert.equal(server.lines.find((l) => l.startsWith("AUTH PLAIN")), `AUTH PLAIN ${Buffer.from(`\0me@example.com\0${SECRET}`).toString("base64")}`);
  assert.ok(server.lines.includes("MAIL FROM:<kairos@example.com>"));
  assert.ok(server.lines.includes("RCPT TO:<me@example.com>"));
  assert.ok(server.lines.includes(`Subject: ${encodeHeader("Fix login · Claude · completed")}`));
  const bodyStart = server.lines.indexOf("Auto-Submitted: auto-generated") + 2;
  const body = Buffer.from(server.lines.slice(bodyStart, server.lines.indexOf(".")).join(""), "base64").toString("utf8");
  assert.equal(body, "completed · all tests pass · hook\r\n\r\nRaised: now");
});

test("SMTP: AUTH LOGIN when the server offers only LOGIN", async () => {
  const server = await fakeSmtp({ auth: "LOGIN" });
  await smtpSender({ ...plain, password: async () => SECRET }).send(settings(server.port), { subject: "s", text: "t" });
  await server.close();
  const at = server.lines.indexOf("AUTH LOGIN");
  assert.deepEqual(server.lines.slice(at + 1, at + 3), [Buffer.from("me@example.com").toString("base64"), Buffer.from(SECRET).toString("base64")]);
});

test("SMTP never authenticates in the clear: no STARTTLS offered means no AUTH and an error", async () => {
  const server = await fakeSmtp({ starttls: false });
  await assert.rejects(smtpSender({ ...plain, password: async () => SECRET }).send(settings(server.port), { subject: "s", text: "t" }), /does not offer STARTTLS/);
  await server.close();
  assert.ok(!server.lines.some((l) => l.startsWith("AUTH")));
});

test("SMTP refusals name the step and the code, never the password", async () => {
  const server = await fakeSmtp({ refuse: { verb: "AUTH", reply: "535 5.7.8 bad credentials" } });
  await assert.rejects(smtpSender({ ...plain, password: async () => SECRET }).send(settings(server.port), { subject: "s", text: "t" }), (error) => {
    assert.match(error.message, /^SMTP AUTH refused: 535/);
    assert.ok(!error.message.includes(SECRET) && !error.message.includes(Buffer.from(SECRET).toString("base64")));
    return true;
  });
  await server.close();
});

test("SMTP headers: agent text can never add a header", () => {
  const message = buildMessage("k@example.com", "me@example.com", { subject: "x\r\nBcc: evil@example.com", text: "body" }, new Date(0));
  const headers = message.split("\r\n\r\n")[0].split("\r\n");
  assert.ok(!headers.some((h) => h.startsWith("Bcc:")));
  assert.ok(headers.includes("Subject: x Bcc: evil@example.com"));
  assert.match(encodeHeader("Grüße"), /^=\?UTF-8\?B\?/);
});

test("SMTP is not configured until a recipient and a server are set", async () => {
  await assert.rejects(smtpSender(plain).send({ ...NOTIFY_DEFAULTS }, { subject: "s", text: "t" }), /email is not configured/);
});

test("iMessage: the handle and text travel as argv, never inside the script", async () => {
  const runs = [];
  const sender = imessageSender(async (file, args) => { runs.push({ file, args }); }, "darwin");
  const text = 'Fix login · Claude\nquestion · "end tell" do shell script "rm -rf ~" · hook';
  await sender.send({ ...NOTIFY_DEFAULTS, "notify.imessage.to": "+15555550123" }, { subject: "", text });
  assert.equal(runs.length, 1);
  assert.equal(runs[0].file, "/usr/bin/osascript");
  assert.deepEqual(runs[0].args, ["-e", IMESSAGE_SCRIPT, "+15555550123", text]);
  assert.ok(!IMESSAGE_SCRIPT.includes("+1555"), "the script is a constant");
  const long = imessageArgs("+15555550123", "x".repeat(2_000))[3];
  assert.equal([...long].length, 600);
});

test("iMessage refuses when unconfigured or off macOS, and surfaces the Messages error", async () => {
  const never = async () => { throw new Error("must not run"); };
  await assert.rejects(imessageSender(never, "darwin").send({ ...NOTIFY_DEFAULTS }, { subject: "", text: "t" }), /not configured/);
  await assert.rejects(imessageSender(never, "linux").send({ ...NOTIFY_DEFAULTS, "notify.imessage.to": "+15555550123" }, { subject: "", text: "t" }), /needs macOS/);
  const denied = async () => { throw new Error("Messages did not send: Not authorized to send Apple events to Messages. (-1743)"); };
  await assert.rejects(imessageSender(denied, "darwin").send({ ...NOTIFY_DEFAULTS, "notify.imessage.to": "me@icloud.com" }, { subject: "", text: "t" }), /-1743/);
});
