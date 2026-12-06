import assert from "node:assert/strict";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const mime = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png"
};

const server = http.createServer((req, res) => {
  const pathname = decodeURIComponent(new URL(req.url, "http://localhost").pathname);
  const target = path.resolve(root, "." + pathname);
  if (target !== root && !target.startsWith(root + path.sep)) {
    res.writeHead(403).end();
    return;
  }
  const file = pathname === "/" ? path.join(root, "index.html") : target;
  fs.readFile(file, (error, data) => {
    if (error) {
      res.writeHead(404).end("Not found");
      return;
    }
    res.writeHead(200, { "Content-Type": mime[path.extname(file)] || "application/octet-stream" });
    res.end(data);
  });
});

let browser;
try {
  await new Promise((resolve) => server.listen(4173, "127.0.0.1", resolve));
  browser = await chromium.launch({ headless: true });
  const context = await browser.newContext();
  const page = await context.newPage();
  const dialogs = [];
  let resolveNextDialog = null;
  page.on("dialog", async (dialog) => {
    dialogs.push(dialog.message());
    if (resolveNextDialog) {
      resolveNextDialog(dialog.message());
      resolveNextDialog = null;
    }
    await dialog.accept();
  });

  await page.goto("http://127.0.0.1:4173/");
  await page.locator("#phone-input").fill("+96170123456");
  await page.locator("#name-input").fill("مستخدم الاختبار");
  await page.getByRole("button", { name: "متابعة" }).click();
  await page.locator("#main-screen.active").waitFor();

  assert.match(await page.locator(".preview-notice").innerText(), /على هذا الجهاز فقط/);
  assert.equal(await page.evaluate(() => safeMediaUrl("data:audio/webm;codecs=opus;base64,AAAA", "audio")), "data:audio/webm;codecs=opus;base64,AAAA");

  await page.locator("#new-chat-btn").click();
  await page.locator("#peer-name-input").fill("جهة تجريبية");
  await page.locator("#peer-phone-input").fill("+96171111222");
  await page.locator("#new-chat-form button[type=submit]").click();
  await page.locator("#chat-view.open").waitFor();

  await page.locator("#message-input").fill("اختبار حفظ محلي");
  await page.locator("#message-form button[type=submit]").click();
  await page.locator("#messages-area").getByText("اختبار حفظ محلي").waitFor();

  const saved = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("DoveraAppStorage", 4);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const result = await new Promise((resolve, reject) => {
      const tx = db.transaction(["profile", "contacts", "messages"], "readonly");
      const profile = tx.objectStore("profile").get("me");
      const contacts = tx.objectStore("contacts").getAll();
      const messages = tx.objectStore("messages").getAll();
      tx.oncomplete = () => resolve({
        profile: profile.result,
        contacts: contacts.result,
        messages: messages.result
      });
      tx.onerror = () => reject(tx.error);
    });
    db.close();
    return result;
  });
  assert.equal(saved.profile.phone, "+96170123456");
  assert.equal(saved.contacts.length, 1);
  assert.equal(saved.messages.length, 1);
  assert.equal(saved.messages[0].status, "local");
  assert.equal(saved.messages[0].text, "اختبار حفظ محلي");

  const callDialog = new Promise((resolve) => { resolveNextDialog = resolve; });
  await page.locator("#call-voice-btn").click();
  assert.match(await callDialog, /لم تُفعّل بعد/);

  await page.evaluate(() => navigator.serviceWorker.ready);
  await context.setOffline(true);
  await page.reload();
  await page.locator("#main-screen.active").waitFor({ timeout: 10000 });
  await page.locator("#chats-list .chat-item").click();
  await page.locator("#chat-view.open").waitFor({ timeout: 10000 });
  await page.locator("#messages-area").getByText("اختبار حفظ محلي").waitFor({ timeout: 10000 });
  await context.setOffline(false);

  console.log("PASS: local account, contact, message persistence, honest call status, and offline reload.");
} catch (error) {
  console.error(error);
  process.exitCode = 1;
} finally {
  if (browser) await browser.close();
  await new Promise((resolve) => server.close(resolve));
}
