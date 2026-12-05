const DB_NAME = "DoveraAppStorage";
const DB_VERSION = 4;

// ضع هنا بيانات مشروعك من Firebase Console -> Project settings
const FIREBASE_CONFIG = {
  apiKey: "ضع_API_KEY_هنا",
  authDomain: "ضع_AUTH_DOMAIN_هنا",
  databaseURL: "ضع_DATABASE_URL_هنا",
  projectId: "ضع_PROJECT_ID_هنا",
  storageBucket: "ضع_STORAGE_BUCKET_هنا",
  messagingSenderId: "ضع_SENDER_ID_هنا",
  appId: "ضع_APP_ID_هنا"
};

let db = null;
let rtdb = null;
let currentUser = null;
let activePeerId = null;
let mediaRecorder = null;
let audioChunks = [];
let callInterval = null;
let activeCallStream = null;
let isMuted = false;
let realtimeSubscribed = false;

function normalizePhone(rawPhone) {
  let cleaned = (rawPhone || "").trim().replace(/[\s().-]/g, "");
  if (cleaned.startsWith("00")) cleaned = "+" + cleaned.slice(2);
  if (!cleaned.startsWith("+")) return "";
  const digits = cleaned.slice(1);
  if (digits.length < 8 || digits.length > 15 || !/^\d+$/.test(digits) || digits.startsWith("0")) return "";
  return "+" + digits;
}

function sanitizeKey(id) {
  return (id || "").replace(/[.#$\[\]]/g, "_");
}

function getDisplayName(contactOrObj) {
  if (!contactOrObj) return "جهة اتصال";
  if (typeof contactOrObj === "string") {
    return contactOrObj.trim() || "جهة اتصال";
  }
  return (contactOrObj.name || "").trim() || "جهة اتصال";
}

function initFirebase() {
  if (!window.firebase || !FIREBASE_CONFIG.apiKey || FIREBASE_CONFIG.apiKey.startsWith("ضع_")) {
    return false;
  }
  if (!firebase.apps.length) {
    firebase.initializeApp(FIREBASE_CONFIG);
  }
  rtdb = firebase.database();
  return true;
}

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
      if (!database.objectStoreNames.contains("calls")) {
        database.createObjectStore("calls", { keyPath: "callId" });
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

function applyTheme(theme) {
  document.documentElement.setAttribute("data-theme", theme);
  localStorage.setItem("dovera_theme", theme);
  const label = document.getElementById("chat-theme-label");
  if (label) {
    label.textContent = theme === "dark" ? "الوضع الليلي" : "الوضع النهاري";
  }
}

async function init() {
  applyTheme(localStorage.getItem("dovera_theme") || "light");
  db = await openDB();
  initFirebase();

  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("sw.js").catch(() => {});
  }

  const savedProfile = await dbGet("profile", "me");
  if (savedProfile && savedProfile.id) {
    if (Object.prototype.hasOwnProperty.call(savedProfile, "pin")) {
      delete savedProfile.pin;
      await dbPut("profile", savedProfile);
    }
    currentUser = {
      privacyRestricted: false,
      ...savedProfile,
    };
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
  await renderCallsHistory();
  await updateDataSummary();
  await renderBlockedContacts();
  updateNotifStatus();
  startRealtimeSync();
}

async function startRealtimeSync() {
  if (!rtdb || !currentUser || !currentUser.id || realtimeSubscribed) return;
  realtimeSubscribed = true;

  const myKey = sanitizeKey(currentUser.id);

  await rtdb.ref(`users/${myKey}`).set({
    id: currentUser.id,
    name: currentUser.name,
    about: currentUser.about || "متاح",
    online: true,
    lastSeen: Date.now()
  }).catch(() => {});

  rtdb.ref(`inbox/${myKey}`).on("child_added", async (snapshot) => {
    const incoming = snapshot.val();
    if (!incoming || !incoming.msgId) return;

    const exists = await dbGet("messages", incoming.msgId);
    if (!exists) {
      const senderId = incoming.senderId;
      const existingContact = await dbGet("contacts", senderId);
      if (existingContact?.blocked) { snapshot.ref.remove().catch(() => {}); return; }
      if (!existingContact) {
        await dbPut("contacts", {
          id: senderId,
          name: incoming.senderName || "جهة اتصال",
          about: "متاح",
          createdAt: Date.now()
        });
      }

      await dbPut("messages", {
        msgId: incoming.msgId,
        chatId: senderId,
        senderId: senderId,
        type: incoming.type || "text",
        text: incoming.text || "",
        mediaData: incoming.mediaData || "",
        fileName: incoming.fileName || "",
        timestamp: incoming.timestamp || Date.now(),
        status: "read"
      });

      if (activePeerId === senderId) {
        await renderMessages(senderId);
      }
      await renderChatsList();
      await renderStatuses();
      await updateDataSummary();

      if (document.hidden && "Notification" in window && Notification.permission === "granted") {
        new Notification(incoming.senderName || "Dovera", {
          body: incoming.type === "text" ? incoming.text : "رسالة جديدة",
          icon: "icon.png"
        });
      }
    }

    snapshot.ref.remove().catch(() => {});
  });
}

function renderProfileInfo() {
  const myName = getDisplayName(currentUser);
  const aboutText = currentUser.about || "متاح";
  document.getElementById("settings-name").textContent = myName;
  document.getElementById("settings-about").textContent = aboutText;
  document.getElementById("settings-status-preview").textContent = aboutText;
  document.getElementById("settings-avatar").textContent = getInitials(myName);
  document.getElementById("my-status-name").textContent = myName;
  document.getElementById("my-status-text").textContent = aboutText;
  document.getElementById("my-status-avatar").textContent = getInitials(myName);
}

async function renderChatsList(filter = "") {
  const contacts = await dbGetAll("contacts");
  const messages = await dbGetAll("messages");
  const container = document.getElementById("chats-list");

  const q = filter.trim().toLowerCase();
  const filtered = contacts.filter((c) => {
    if (!q) return true;
    return getDisplayName(c).toLowerCase().includes(q);
  });

  if (!filtered.length) {
    container.innerHTML = `<div class="empty-state">لا توجد دردشات بعد. اضغط على ➕ لبدء دردشة جديدة.</div>`;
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
      const displayName = getDisplayName(contact);
      let preview = contact.about || "متاح";
      if (lastMsg) {
        if (lastMsg.type === "audio") preview = "🎤 رسالة صوتية";
        else if (lastMsg.type === "image") preview = "🖼️ صورة";
        else if (lastMsg.type === "video") preview = "🎬 فيديو";
        else if (lastMsg.type === "file") preview = `📎 ${lastMsg.fileName || "ملف"}`;
        else preview = lastMsg.text;
      }
      const timeStr = lastMsg ? formatTime(lastMsg.timestamp) : "";
      return `
        <div class="chat-item" data-peer-id="${escapeHTML(contact.id)}">
          <div class="avatar">${getInitials(displayName)}</div>
          <div class="chat-meta">
            <div class="chat-row-top">
              <span class="chat-name">${escapeHTML(displayName)}</span>
              <span class="chat-time">${timeStr}</span>
            </div>
            <div class="chat-preview">${escapeHTML(preview)}</div>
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
    listEl.innerHTML = `<p class="muted">لا توجد جهات اتصال بعد.</p>`;
    return;
  }
  listEl.innerHTML = contacts
    .map((c) => {
      const displayName = getDisplayName(c);
      return `
        <div class="my-status-row" data-peer-id="${escapeHTML(c.id)}">
          <div class="avatar small">${getInitials(displayName)}</div>
          <div class="status-info">
            <strong>${escapeHTML(displayName)}</strong>
            <small class="muted">${escapeHTML(c.about || "متاح")}</small>
          </div>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll(".my-status-row").forEach((row) => {
    row.addEventListener("click", () => openChat(row.dataset.peerId));
  });
}

async function renderCallsHistory() {
  const calls = await dbGetAll("calls");
  const contacts = await dbGetAll("contacts");
  const contactMap = new Map(contacts.map((c) => [c.id, c]));
  const listEl = document.getElementById("calls-history-list");

  if (!calls.length) {
    listEl.innerHTML = `<div class="empty-state">لا يوجد سجل مكالمات بعد.</div>`;
    return;
  }

  calls.sort((a, b) => b.timestamp - a.timestamp);

  listEl.innerHTML = calls
    .map((call) => {
      const matched = contactMap.get(call.peerId);
      const displayName = getDisplayName(matched || call.peerName);
      const icon = call.callType === "video" ? "📹" : "📞";
      const label = call.callType === "video" ? "مكالمة فيديو" : "مكالمة صوتية";
      return `
        <div class="call-item" data-peer-id="${escapeHTML(call.peerId)}" data-call-type="${call.callType}">
          <div class="avatar small">${getInitials(displayName)}</div>
          <div class="chat-meta">
            <div class="chat-row-top">
              <span class="chat-name">${escapeHTML(displayName)}</span>
              <span class="chat-time">${formatTime(call.timestamp)}</span>
            </div>
            <div class="chat-preview">${icon} ${label} • ${call.durationText || "تمت"}</div>
          </div>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll(".call-item").forEach((el) => {
    el.addEventListener("click", () => startCall(el.dataset.peerId, el.dataset.callType));
  });
}

async function openChat(peerId) {
  const selectedContact = await dbGet("contacts", peerId);
  if (selectedContact?.blocked) { alert("جهة الاتصال محظورة على هذا الجهاز. أزل الحظر أولاً."); return; }
  activePeerId = peerId;
  const contact = await dbGet("contacts", peerId);
  const displayName = getDisplayName(contact);

  document.getElementById("chat-peer-name").textContent = displayName;
  document.getElementById("chat-peer-status").textContent = contact?.about || "متاح";
  document.getElementById("chat-peer-avatar").textContent = getInitials(displayName);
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
    area.innerHTML = `<div class="empty-state">ابدأ الدردشة الآن</div>`;
    return;
  }

  area.innerHTML = chatMsgs
    .map((m) => {
      const isOut = m.senderId === currentUser.id;
      const tickClass = isOut && m.status === "read" ? "msg-ticks read" : "msg-ticks";
      const tickSymbol = isOut
        ? (m.status === "read" ? "✓✓" : m.status === "local" ? "محلي" : "✓")
        : "";

      let bodyHtml = "";
      const imageUrl = safeMediaUrl(m.mediaData, "image");
      const audioUrl = safeMediaUrl(m.mediaData, "audio");
      const videoUrl = safeMediaUrl(m.mediaData, "video");
      const fileUrl = safeMediaUrl(m.mediaData, "file");
      if (m.type === "image" && imageUrl) {
        bodyHtml = `<img src="${imageUrl}" alt="صورة" class="msg-media-img" />`;
      } else if (m.type === "audio" && audioUrl) {
        bodyHtml = `<audio controls src="${audioUrl}" class="msg-media-audio"></audio>`;
      } else if (m.type === "video" && videoUrl) {
        bodyHtml = `<video controls src="${videoUrl}" class="msg-media-img"></video>`;
      } else if (m.type === "file") {
        bodyHtml = fileUrl
          ? `<a class="msg-file-chip" href="${fileUrl}" download="${escapeHTML(m.fileName || "ملف")}">📎 تنزيل ${escapeHTML(m.fileName || "ملف")}</a>`
          : `<div class="msg-file-chip">📎 ${escapeHTML(m.fileName || "ملف")} (نوع الملف غير مدعوم أو بياناته غير صالحة)</div>`;
      }
      if (m.text) {
        bodyHtml += `<div>${escapeHTML(m.text)}</div>`;
      }

      return `
        <div class="msg-bubble ${isOut ? "msg-out" : "msg-in"}">
          ${bodyHtml}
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

async function createMessage({ type = "text", text = "", mediaData = "", fileName = "" }) {
  if (!activePeerId) return;
  const peer = await dbGet("contacts", activePeerId);
  if (peer?.blocked) { alert("لا يمكن الإرسال إلى جهة اتصال محظورة."); return; }
  const msg = {
    msgId: `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    chatId: activePeerId,
    senderId: currentUser.id,
    senderName: currentUser.name,
    type,
    text,
    mediaData,
    fileName,
    timestamp: Date.now(),
    status: "local",
  };

  let delivered = false;
  if (rtdb) {
    const peerKey = sanitizeKey(activePeerId);
    try {
      await rtdb.ref(`inbox/${peerKey}/${msg.msgId}`).set(msg);
      delivered = true;
    } catch (_) {
      delivered = false;
    }
  }
  msg.status = delivered ? "sent" : "local";
  await dbPut("messages", msg);
  if (!delivered) {
    alert("حُفظت الرسالة على هذا الجهاز فقط؛ لم تُرسل لأن خدمة الاتصال بالخادم غير مُعدّة أو غير متاحة.");
  }

  await renderMessages(activePeerId);
  await renderChatsList();
  await updateDataSummary();
}

async function startCall(peerId, callType = "voice") {
  const contact = await dbGet("contacts", peerId);
  const displayName = getDisplayName(contact);
  const typeLabel = callType === "video" ? "المرئية" : "الصوتية";
  alert(`المكالمات ${typeLabel} بين جهازين لم تُفعّل بعد. يلزم أولاً إعداد اتصال WebRTC وخادم الإشارة؛ لن نعرض مكالمة وهمية أو نطلب تشغيل الميكروفون قبل ذلك.`);
}

function escapeHTML(str) {
  return String(str || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// لا نعرض روابط وسائط قادمة من نسخة احتياطية أو خادم إلا إذا كانت Data URL
// من نوع معروف؛ هذا يمنع تمرير روابط تنفيذية مثل javascript: داخل عناصر HTML.
function safeMediaUrl(value, kind = "any") {
  if (typeof value !== "string" || value.length > 8 * 1024 * 1024) return "";
  const allowed = {
    image: /^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/]+=*$/i,
    audio: /^data:audio\/(?:webm|mpeg|ogg|wav|mp4);base64,[a-z0-9+/]+=*$/i,
    video: /^data:video\/(?:mp4|webm|ogg);base64,[a-z0-9+/]+=*$/i,
    file: /^data:(?:application\/(?:pdf|octet-stream|msword|vnd\.openxmlformats-officedocument\.wordprocessingml\.document)|text\/plain);base64,[a-z0-9+/]+=*$/i
  };
  if (kind === "any") {
    return Object.values(allowed).some((pattern) => pattern.test(value)) ? value : "";
  }
  return allowed[kind] && allowed[kind].test(value) ? value : "";
}

async function updateDataSummary() {
  const msgs = await dbGetAll("messages");
  const contacts = await dbGetAll("contacts");
  const calls = await dbGetAll("calls");
  document.getElementById("storage-stats").textContent =
    `${contacts.length} جهة اتصال • ${msgs.length} رسالة • ${calls.length} مكالمة`;
}

async function exportLocalBackup() {
  const backup = {
    format: "dovera-local-backup",
    version: 1,
    exportedAt: new Date().toISOString(),
    app: "Dovera",
    stores: {
      profile: await dbGetAll("profile"),
      contacts: await dbGetAll("contacts"),
      messages: await dbGetAll("messages"),
      calls: await dbGetAll("calls")
    }
  };

  const blob = new Blob([JSON.stringify(backup, null, 2)], {
    type: "application/json;charset=utf-8"
  });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = `dovera-backup-${new Date().toISOString().slice(0, 10)}.json`;
  document.body.appendChild(link);
  link.click();
  link.remove();
  // بعض متصفحات الهاتف تبدأ التنزيل بعد عودة التحكم؛ لا نلغِ الرابط فوراً.
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function validateLocalBackup(data) {
  if (!data || data.format !== "dovera-local-backup" || data.version !== 1 || !data.stores) {
    throw new Error("ملف النسخة الاحتياطية غير معروف أو غير مدعوم.");
  }

  const rules = {
    profile: ["key"],
    contacts: ["id"],
    messages: ["msgId", "chatId"],
    calls: ["callId"]
  };

  for (const [store, requiredFields] of Object.entries(rules)) {
    const records = data.stores[store];
    if (!Array.isArray(records) || records.length > 20000) {
      throw new Error("بيانات النسخة الاحتياطية غير مكتملة أو كبيرة بشكل غير متوقع.");
    }
    for (const record of records) {
      if (!record || typeof record !== "object" ||
          requiredFields.some((field) => typeof record[field] !== "string" || !record[field])) {
        throw new Error("تحتوي النسخة الاحتياطية على سجل غير صالح.");
      }
    }
  }

  return data.stores;
}

async function importLocalBackup(file) {
  if (!file || file.size > 50 * 1024 * 1024) {
    alert("الملف غير صالح أو يتجاوز الحد المسموح به (50 ميغابايت).");
    return;
  }

  try {
    const parsed = JSON.parse(await file.text());
    const stores = validateLocalBackup(parsed);
    stores.profile = stores.profile.map((record) => {
      const safeRecord = { ...record };
      delete safeRecord.pin;
      return safeRecord;
    });
    const total = Object.values(stores).reduce((sum, records) => sum + records.length, 0);
    if (!confirm(`سيتم استيراد ${total} سجل إلى هذا الجهاز. السجلات التي تحمل المعرّف نفسه ستُحدّث. هل تريد المتابعة؟`)) {
      return;
    }

    await new Promise((resolve, reject) => {
      const tx = db.transaction(["profile", "contacts", "messages", "calls"], "readwrite");
      for (const storeName of ["profile", "contacts", "messages", "calls"]) {
        for (const record of stores[storeName]) {
          tx.objectStore(storeName).put(record);
        }
      }
      tx.oncomplete = resolve;
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error || new Error("تم إلغاء الاستيراد."));
    });

    const restoredProfile = await dbGet("profile", "me");
    if (restoredProfile && restoredProfile.id) {
      currentUser = { privacyRestricted: false, ...restoredProfile };
      await showMainScreen();
    }
    alert("تم استيراد النسخة الاحتياطية محلياً على هذا الجهاز.");
  } catch (error) {
    alert(error.message || "تعذر استيراد النسخة الاحتياطية.");
  }
}

async function renderBlockedContacts() {
  const contacts = await dbGetAll("contacts");
  const blocked = contacts.filter((contact) => contact.blocked);
  const container = document.getElementById("blocked-list-container");
  const count = document.getElementById("blocked-count-text");
  if (count) count.textContent = blocked.length + " جهة اتصال محظورة على هذا الجهاز";
  if (!blocked.length) { container.innerHTML = '<p class="muted">لا توجد جهات اتصال محظورة.</p>'; return; }
  container.innerHTML = blocked.map((contact) =>
    '<div class="setting-item"><strong>' + escapeHTML(getDisplayName(contact)) +
    '</strong><button class="btn-secondary" type="button" data-unblock-id="' +
    escapeHTML(contact.id) + '">إلغاء الحظر</button></div>'
  ).join("");
  container.querySelectorAll("[data-unblock-id]").forEach((button) => {
    button.addEventListener("click", async () => {
      const contact = await dbGet("contacts", button.dataset.unblockId);
      if (!contact) return;
      delete contact.blocked;
      await dbPut("contacts", contact);
      await renderBlockedContacts(); await renderChatsList();
    });
  });
}

function updateNotifStatus() {
  const el = document.getElementById("notif-status");
  if (!("Notification" in window)) {
    el.textContent = "غير مدعومة";
    return;
  }
  if (Notification.permission === "granted") {
    el.textContent = "الإذن مسموح؛ التنبيه أثناء تشغيل التطبيق فقط";
  } else if (Notification.permission === "denied") {
    el.textContent = "الإذن مرفوض من إعدادات المتصفح";
  } else {
    el.textContent = "لم يُطلب الإذن بعد";
  }
}

function bindEvents() {
  document.getElementById("auth-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const phone = normalizePhone(document.getElementById("phone-input").value);
    const name = document.getElementById("name-input").value.trim();
    if (!phone) {
      alert("أدخل الرقم بالصيغة الدولية، مثل +96170123456. لا نخمن رمز الدولة تلقائياً.");
      return;
    }

    const profile = {
      key: "me",
      id: phone,
      phone,
      name: name || "مستخدم",
      about: "متاح",
      privacyRestricted: false,
      createdAt: Date.now(),
    };

    await dbPut("profile", profile);
    currentUser = profile;
    await showMainScreen();
  });

  const switchTheme = () => {
    const current = document.documentElement.getAttribute("data-theme");
    applyTheme(current === "dark" ? "light" : "dark");
  };
  document.getElementById("theme-toggle").addEventListener("click", switchTheme);
  document.getElementById("settings-theme-btn").addEventListener("click", switchTheme);

  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-content").forEach((c) => c.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(`tab-${btn.dataset.tab}`).classList.add("active");
    });
  });

  document.getElementById("search-chats").addEventListener("input", (e) => {
    renderChatsList(e.target.value);
  });

  const modal = document.getElementById("new-chat-modal");
  document.getElementById("new-chat-btn").addEventListener("click", () => {
    modal.classList.add("open");
  });
  document.getElementById("close-modal-btn").addEventListener("click", () => {
    modal.classList.remove("open");
  });

  document.getElementById("new-chat-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const peerId = normalizePhone(document.getElementById("peer-phone-input").value);
    const customName = document.getElementById("peer-name-input").value.trim();
    if (!peerId) {
      alert("أدخل رقم جهة الاتصال بالصيغة الدولية، مثل +96170123456.");
      return;
    }
    if (peerId === currentUser.id) {
      alert("هذا رقم حسابك الحالي.");
      return;
    }
    const existing = await dbGet("contacts", peerId);

    const contact = {
      id: peerId,
      name: customName || existing?.name || "جهة اتصال",
      about: existing?.about || "متاح",
      createdAt: existing?.createdAt || Date.now(),
    };

    await dbPut("contacts", contact);
    modal.classList.remove("open");
    e.target.reset();
    await renderChatsList();
    await renderStatuses();
    await updateDataSummary();
    openChat(peerId);
  });

  document.getElementById("back-to-chats").addEventListener("click", async () => {
    document.getElementById("chat-view").classList.remove("open");
    activePeerId = null;
    await renderChatsList();
    await updateDataSummary();
  });

  document.getElementById("message-form").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("message-input");
    const text = input.value.trim();
    if (!text) return;
    input.value = "";
    await createMessage({ type: "text", text });
  });

  const fileInput = document.getElementById("media-file-input");
  document.getElementById("attach-btn").addEventListener("click", () => fileInput.click());
  fileInput.addEventListener("change", () => {
    const file = fileInput.files[0];
    if (!file) return;
    let type = "file";
    if (file.type.startsWith("image/")) type = "image";
    else if (file.type.startsWith("video/")) type = "video";
    else if (file.type.startsWith("audio/")) type = "audio";

    if (file.size > 5 * 1024 * 1024) {
      alert("حجم الملف أكبر من 5 ميغابايت. اختر ملفاً أصغر لتقليل فشل الإرسال.");
      fileInput.value = "";
      return;
    }

    const reader = new FileReader();
    reader.onload = async () => {
      await createMessage({
        type,
        mediaData: reader.result,
        fileName: file.name,
      });
      fileInput.value = "";
    };
    reader.onerror = () => {
      alert("تعذرت قراءة الملف من الجهاز.");
      fileInput.value = "";
    };
    reader.readAsDataURL(file);
  });

  const voiceBtn = document.getElementById("voice-note-btn");
  voiceBtn.addEventListener("click", async () => {
    if (!mediaRecorder || mediaRecorder.state === "inactive") {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return;
      try {
        const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        mediaRecorder = new MediaRecorder(stream);
        audioChunks = [];
        mediaRecorder.ondataavailable = (ev) => {
          if (ev.data.size > 0) audioChunks.push(ev.data);
        };
        mediaRecorder.onstop = () => {
          stream.getTracks().forEach((t) => t.stop());
          const blob = new Blob(audioChunks, { type: "audio/webm" });
          const reader = new FileReader();
          reader.onload = async () => {
            await createMessage({ type: "audio", mediaData: reader.result });
          };
          reader.readAsDataURL(blob);
        };
        mediaRecorder.start();
        voiceBtn.classList.add("recording");
        voiceBtn.textContent = "⏹️";
      } catch (_) {}
    } else {
      mediaRecorder.stop();
      voiceBtn.classList.remove("recording");
      voiceBtn.textContent = "🎤";
    }
  });

  document.getElementById("call-voice-btn").addEventListener("click", () => {
    if (activePeerId) startCall(activePeerId, "voice");
  });
  document.getElementById("call-video-btn").addEventListener("click", () => {
    if (activePeerId) startCall(activePeerId, "video");
  });

  const pickContactAndCall = async (callType) => {
    const contacts = await dbGetAll("contacts");
    if (!contacts.length) {
      alert("أضف جهة اتصال أولاً من تبويب الدردشات.");
      return;
    }
    startCall(contacts[0].id, callType);
  };
  document.getElementById("quick-voice-call").addEventListener("click", () => pickContactAndCall("voice"));
  document.getElementById("quick-video-call").addEventListener("click", () => pickContactAndCall("video"));

  document.getElementById("toggle-mute-btn").addEventListener("click", () => {
    isMuted = !isMuted;
    if (activeCallStream) {
      activeCallStream.getAudioTracks().forEach((t) => {
        t.enabled = !isMuted;
      });
    }
    document.getElementById("toggle-mute-btn").textContent = isMuted ? "🔊 إلغاء الكتم" : "🔇 كتم";
  });

  const editStatusHandler = async () => {
    const nextName = prompt("الاسم:", currentUser.name || "");
    if (nextName === null) return;
    if (!nextName.trim()) { alert("الاسم لا يمكن أن يكون فارغاً."); return; }
    const nextAbout = prompt("الحالة:", currentUser.about || "متاح");
    if (nextAbout === null) return;
    currentUser.name = nextName.trim();
    currentUser.about = nextAbout.trim() || "متاح";
    await dbPut("profile", currentUser);
    if (rtdb && currentUser.id) {
      rtdb.ref(`users/${sanitizeKey(currentUser.id)}/about`).set(currentUser.about).catch(() => {});
      rtdb.ref(`users/${sanitizeKey(currentUser.id)}/name`).set(currentUser.name).catch(() => {});
    }
    renderProfileInfo();
  };
  document.getElementById("edit-status-btn").addEventListener("click", editStatusHandler);
  document.getElementById("edit-profile-btn")?.addEventListener("click", editStatusHandler);

  const optionsMenu = document.getElementById("chat-options-menu");
  document.getElementById("chat-options-btn").addEventListener("click", () => {
    if (activePeerId) optionsMenu.classList.toggle("open");
  });
  document.getElementById("opt-rename-contact").addEventListener("click", async () => {
    if (!activePeerId) return;
    const contact = await dbGet("contacts", activePeerId);
    const nextName = prompt("اسم جهة الاتصال:", contact?.name || "");
    if (nextName === null) return;
    if (!nextName.trim()) { alert("الاسم لا يمكن أن يكون فارغاً."); return; }
    await dbPut("contacts", { ...contact, name: nextName.trim() });
    document.getElementById("chat-peer-name").textContent = nextName.trim();
    document.getElementById("chat-peer-avatar").textContent = getInitials(nextName.trim());
    optionsMenu.classList.remove("open");
    await renderChatsList(); await renderStatuses();
  });
  document.getElementById("opt-block-contact").addEventListener("click", async () => {
    if (!activePeerId) return;
    const contact = await dbGet("contacts", activePeerId);
    if (!contact || !confirm("حظر محلي على هذا الجهاز فقط؟ ستُهمل الرسائل الواردة من هذا المعرّف هنا.")) return;
    contact.blocked = true;
    await dbPut("contacts", contact);
    optionsMenu.classList.remove("open");
    document.getElementById("chat-view").classList.remove("open");
    activePeerId = null;
    await renderChatsList(); await renderBlockedContacts();
    alert("تم الحظر محلياً. لا يمنع المرسل من محاولة الإرسال عبر خادم خارجي.");
  });
  document.getElementById("opt-clear-chat").addEventListener("click", async () => {
    if (!activePeerId || !confirm("حذف رسائل هذه الدردشة من هذا الجهاز فقط؟")) return;
    const all = await dbGetAll("messages");
    const tx = db.transaction("messages", "readwrite");
    const store = tx.objectStore("messages");
    all.filter((m) => m.chatId === activePeerId).forEach((m) => store.delete(m.msgId));
    await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); });
    optionsMenu.classList.remove("open");
    await renderMessages(activePeerId); await renderChatsList(); await updateDataSummary();
  });
  document.getElementById("manage-blocked-btn").addEventListener("click", async () => {
    await renderBlockedContacts();
    document.getElementById("blocked-modal").classList.add("open");
  });
  document.getElementById("close-blocked-modal-btn").addEventListener("click", () => {
    document.getElementById("blocked-modal").classList.remove("open");
  });

  document.getElementById("export-backup-btn").addEventListener("click", exportLocalBackup);

  const backupFileInput = document.getElementById("backup-file-input");
  document.getElementById("import-backup-btn").addEventListener("click", () => backupFileInput.click());
  backupFileInput.addEventListener("change", async () => {
    const file = backupFileInput.files && backupFileInput.files[0];
    backupFileInput.value = "";
    if (file) await importLocalBackup(file);
  });

  document.getElementById("enable-notif-btn").addEventListener("click", async () => {
    if (!("Notification" in window)) { alert("الإشعارات غير مدعومة في هذا المتصفح."); return; }
    if (!("serviceWorker" in navigator)) { alert("هذا المتصفح لا يدعم خدمة الإشعارات المطلوبة."); return; }
    await Notification.requestPermission();
    updateNotifStatus();
    if (Notification.permission === "granted") alert("تم منح الإذن. التنبيهات الحالية تعمل أثناء تشغيل التطبيق فقط؛ إشعارات الدفع عند إغلاقه لم تُجهّز بعد.");
  });

  document.getElementById("clear-media-btn").addEventListener("click", async () => {
    if (!confirm("هل تريد مسح سجل الرسائل والمكالمات؟")) return;
    await dbClear("messages");
    await dbClear("calls");
    await renderChatsList();
    await renderCallsHistory();
    await updateDataSummary();
  });

  document.getElementById("logout-btn").addEventListener("click", async () => {
    if (!confirm("هل تريد تسجيل الخروج؟")) return;
    await dbClear("profile");
    currentUser = null;
    realtimeSubscribed = false;
    showAuthScreen();
  });
}

init();
