const DB_NAME = "DoveraDB";
const DB_VERSION = 1;

let db = null;
let currentUser = null;
let activePeerId = null;

// تحويل رقم الهاتف تلقائياً إلى معرّف فريد موحّد
function phoneToId(rawPhone) {
  let cleaned = (rawPhone || "").trim().replace(/[^\d+]/g, "");
  if (!cleaned) return "";
  if (cleaned.startsWith("00")) {
    cleaned = "+" + cleaned.slice(2);
  }
  if (!cleaned.startsWith("+")) {
    cleaned = "+" + cleaned;
  }
  return cleaned;
}

// فتح قاعدة البيانات المحلية IndexedDB
function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (e) => {
      const database = e.target.result;
      if (!database.objectStoreNames.contains("profile")) {
        database.createObjectStore("profile", { keyPath: "key" });
      }
      if (!database.objectStoreNames.contains("contacts")) {
        database.createObjectStore("contacts", { keyPath: "id" });
      }
      if (!database.objectStoreNames.contains("messages")) {
        const msgStore = database.createObjectStore("messages", { keyPath: "msgId" });
        msgStore.createIndex("chatId", "chatId", { unique: false });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function dbPut(storeName, value) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function dbGet(storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function dbGetAll(storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).getAll();
    req.onsuccess = () => resolve(req.result || []);
    req.onerror = () => reject(req.error);
  });
}

function dbClear(storeName) {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(storeName, "readwrite");
    tx.objectStore(storeName).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function formatTime(ts) {
  const d = new Date(ts);
  return d.toLocaleTimeString("ar-EG", { hour: "2-digit", minute: "2-digit" });
}

function getInitials(name) {
  return (name || "؟").trim().charAt(0);
}

// المظهر الليلي والنهاري
function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("dovera_theme", theme);
}

// تهيئة التطبيق
async function init() {
  applyTheme(localStorage.getItem("dovera_theme") || "light");
  db = await openDB();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  const savedProfile = await dbGet("profile", "me");
  if (savedProfile && savedProfile.id) {
    currentUser = savedProfile;
    showMainScreen();
  } else {
    showAuthScreen();
  }

  bindEvents();
}

function showAuthScreen() {
  document.getElementById("auth-screen").classList.add("active");
  document.getElementById("main-screen").classList.remove("active");
}

async function showMainScreen() {
  document.getElementById("auth-screen").classList.remove("active");
  document.getElementById("main-screen").classList.add("active");
  renderProfileInfo();
  await renderChatsList();
  await renderStatuses();
  await updateStorageStats();
  updateNotifStatus();
}

function renderProfileInfo() {
  document.getElementById("settings-name").textContent = currentUser.name;
  document.getElementById("settings-phone").textContent = currentUser.phone;
  document.getElementById("settings-id").textContent = `المعرّف التلقائي: ${currentUser.id}`;
  document.getElementById("settings-avatar").textContent = getInitials(currentUser.name);
  document.getElementById("settings-about").textContent = currentUser.about || "متاح";
  document.getElementById("my-status-text").textContent = currentUser.about || "متاح";
  document.getElementById("my-status-id").textContent = `المعرّف: ${currentUser.id}`;
}

async function renderChatsList(filter = "") {
  const contacts = await dbGetAll("contacts");
  const messages = await dbGetAll("messages");
  const container = document.getElementById("chats-list");

  const q = filter.trim().toLowerCase();
  const filtered = contacts.filter((c) => {
    if (!q) return true;
    return (
      (c.name || "").toLowerCase().includes(q) ||
      (c.id || "").toLowerCase().includes(q)
    );
  });

  if (!filtered.length) {
    container.innerHTML = `<div class="empty-state">لا توجد محادثات بعد في Dovera. اضغط على ➕ لبدء محادثة برقم الهاتف.</div>`;
    return;
  }

  const enriched = filtered.map((c) => {
    const chatMsgs = messages
      .filter((m) => m.chatId === c.id)
      .sort((a, b) => a.timestamp - b.timestamp);
    const lastMsg = chatMsgs[chatMsgs.length - 1];
    return {
      contact: c,
      lastMsg,
      sortTime: lastMsg ? lastMsg.timestamp : c.createdAt || 0,
    };
  });

  enriched.sort((a, b) => b.sortTime - a.sortTime);

  container.innerHTML = enriched
    .map(({ contact, lastMsg }) => {
      const preview = lastMsg ? lastMsg.text : `المعرّف: ${contact.id}`;
      const timeStr = lastMsg ? formatTime(lastMsg.timestamp) : "";
      return `
        <div class="chat-item" data-peer-id="${contact.id}">
          <div class="avatar">${getInitials(contact.name)}</div>
          <div class="chat-meta">
            <div class="chat-row-top">
              <span class="chat-name">${contact.name}</span>
              <span class="chat-time">${timeStr}</span>
            </div>
            <div class="chat-preview">${preview}</div>
          </div>
        </div>
      `;
    })
    .join("");

  container.querySelectorAll(".chat-item").forEach((el) => {
    el.addEventListener("click", () => openChat(el.dataset.peerId));
  });
}

async function renderStatuses() {
  const contacts = await dbGetAll("contacts");
  const listEl = document.getElementById("contacts-status-list");
  if (!contacts.length) {
    listEl.innerHTML = `<p class="muted">أضف جهات اتصال لمتابعة حالتها.</p>`;
    return;
  }
  listEl.innerHTML = contacts
    .map(
      (c) => `
      <div class="my-status-row">
        <div class="avatar small">${getInitials(c.name)}</div>
        <div class="status-info">
          <strong>${c.name}</strong>
          <small class="muted">${c.about || "متاح"} • ${c.id}</small>
        </div>
      </div>
    `
    )
    .join("");
}

async function openChat(peerId) {
  activePeerId = peerId;
  const contact = await dbGet("contacts", peerId);
  const name = contact?.name || peerId;

  document.getElementById("chat-peer-name").textContent = name;
  document.getElementById("chat-peer-id").textContent = peerId;
  document.getElementById("chat-peer-avatar").textContent = getInitials(name);
  document.getElementById("chat-view").classList.add("open");

  await renderMessages(peerId);
}

async function renderMessages(peerId) {
  const allMsgs = await dbGetAll("messages");
  const chatMsgs = allMsgs
    .filter((m) => m.chatId === peerId)
    .sort((a, b) => a.timestamp - b.timestamp);

  const area = document.getElementById("messages-area");
  if (!chatMsgs.length) {
    area.innerHTML = `<div class="empty-state">ابدأ المراسلة على Dovera مع ${peerId}</div>`;
    return;
  }

  area.innerHTML = chatMsgs
    .map((m) => {
      const isOut = m.senderId === currentUser.id;
      const tickClass = isOut && m.status === "read" ? "msg-ticks read" : "msg-ticks";
      const tickSymbol = isOut ? (m.status === "read" ? "✓✓" : "✓") : "";
      return `
        <div class="msg-bubble ${isOut ? "msg-out" : "msg-in"}">
          <div>${escapeHTML(m.text)}</div>
          <div class="msg-meta">
            <span>${formatTime(m.timestamp)}</span>
            <span class="${tickClass}">${tickSymbol}</span>
          </div>
        </div>
      `;
    })
    .join("");

  area.scrollTop = area.scrollHeight;
}

function escapeHTML(str) {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

async function updateStorageStats() {
  const msgs = await dbGetAll("messages");
  const contacts = await dbGetAll("contacts");
  document.getElementById("storage-stats").textContent =
    `${contacts.length} جهة اتصال • ${msgs.length} رسالة محفوظة محلياً`;
}

function updateNotifStatus() {
  const el = document.getElementById("notif-status");
  if (!("Notification" in window)) {
    el.textContent = "غير مدعومة في هذا المتصفح";
    return;
  }
  if (Notification.permission === "granted") {
    el.textContent = "مفعّلة";
  } else if (Notification.permission === "denied") {
    el.textContent = "مرفوضة من إعدادات المتصفح";
  } else {
    el.textContent = "غير مفعّلة بعد";
  }
}

function bindEvents() {
  const phoneInput = document.getElementById("phone-input");
  const phonePreview = document.getElementById("phone-preview");

  phoneInput.addEventListener("input", () => {
    const id = phoneToId(phoneInput.value);
    phonePreview.textContent = `المعرّف التلقائي: ${id || "—"}`;
  });

  document.getElementById("auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const rawPhone = phoneInput.value;
    const autoId = phoneToId(rawPhone);
    if (!autoId || autoId.length < 6) {
      alert("يرجى إدخال رقم هاتف صحيح.");
      return;
    }

    const profile = {
      key: "me",
      id: autoId,
      phone: autoId,
      name: document.getElementById("name-input").value.trim(),
      pin: document.getElementById("pin-input").value.trim(),
      about: "متاح",
      createdAt: Date.now(),
    };

    await dbPut("profile", profile);
    currentUser = profile;
    await showMainScreen();
  });

  // تبديل الثيم
  document.getElementById("theme-toggle").addEventListener("click", () => {
    const current = document.documentElement.getAttribute("data-theme");
    applyTheme(current === "dark" ? "light" : "dark");
  });

  // التبويبات
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
    });
  });

  // البحث
  document.getElementById("search-chats").addEventListener("input", (e) => {
    renderChatsList(e.target.value);
  });

  // نافذة محادثة جديدة
  const modal = document.getElementById("new-chat-modal");
  document.getElementById("new-chat-btn").addEventListener("click", () => {
    modal.classList.add("open");
  });
  document.getElementById("close-modal-btn").addEventListener("click", () => {
    modal.classList.remove("open");
  });

  document.getElementById("new-chat-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const peerId = phoneToId(document.getElementById("peer-phone-input").value);
    if (!peerId || peerId.length < 6) {
      alert("رقم الهاتف غير صالح.");
      return;
    }
    const customName = document.getElementById("peer-name-input").value.trim();
    const existing = await dbGet("contacts", peerId);

    const contact = {
      id: peerId,
      name: customName || existing?.name || peerId,
      about: existing?.about || "متاح",
      createdAt: existing?.createdAt || Date.now(),
    };

    await dbPut("contacts", contact);
    modal.classList.remove("open");
    e.target.reset();
    await renderChatsList();
    await renderStatuses();
    await updateStorageStats();
    openChat(peerId);
  });

  // العودة من المحادثة
  document.getElementById("back-to-chats").addEventListener("click", async () => {
    document.getElementById("chat-view").classList.remove("open");
    activePeerId = null;
    await renderChatsList();
    await updateStorageStats();
  });

  // إرسال رسالة وحفظها محلياً
  document.getElementById("message-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    if (!activePeerId) return;
    const input = document.getElementById("message-input");
    const text = input.value.trim();
    if (!text) return;

    const msg = {
      msgId: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      chatId: activePeerId,
      senderId: currentUser.id,
      text,
      timestamp: Date.now(),
      status: "sent",
    };

    await dbPut("messages", msg);
    input.value = "";
    await renderMessages(activePeerId);
    await renderChatsList();
    await updateStorageStats();
  });

  // تحديث الحالة
  const editStatusHandler = async () => {
    const nextAbout = prompt("أدخل حالتك الجديدة:", currentUser.about || "متاح");
    if (nextAbout !== null && nextAbout.trim()) {
      currentUser.about = nextAbout.trim();
      await dbPut("profile", currentUser);
      renderProfileInfo();
    }
  };
  document.getElementById("edit-status-btn").addEventListener("click", editStatusHandler);
  document.getElementById("change-about-btn").addEventListener("click", editStatusHandler);

  // تفعيل الإشعارات
  document.getElementById("enable-notif-btn").addEventListener("click", async () => {
    if (!("Notification" in window)) return;
    await Notification.requestPermission();
    updateNotifStatus();
  });

  // تسجيل الخروج
  document.getElementById("logout-btn").addEventListener("click", async () => {
    if (!confirm("هل تريد مسح الجلسة المحلية والعودة لشاشة الدخول؟")) return;
    await dbClear("profile");
    currentUser = null;
    showAuthScreen();
  });
}

init();
