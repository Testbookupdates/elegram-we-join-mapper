const express = require("express");
const crypto = require("crypto");
const { Firestore } = require("@google-cloud/firestore");

const app = express();
app.use(express.json({ limit: "1mb" }));

/* ================= ENV VARIABLES ================= */
const TELEGRAM_BOT_TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const TELEGRAM_CHANNEL_ID = process.env.TELEGRAM_CHANNEL_ID;
const WEBENGAGE_LICENSE_CODE = process.env.WEBENGAGE_LICENSE_CODE;
const WEBENGAGE_API_KEY = process.env.WEBENGAGE_API_KEY;
const STORE_API_KEY = process.env.STORE_API_KEY;
const FIRE_JOIN_EVENT = (process.env.FIRE_JOIN_EVENT || "true").toLowerCase() === "true";

if (!TELEGRAM_BOT_TOKEN || !TELEGRAM_CHANNEL_ID || !WEBENGAGE_LICENSE_CODE || !WEBENGAGE_API_KEY || !STORE_API_KEY) {
  console.error("❌ Missing required environment variables");
}

const db = new Firestore();

/* ================= COLLECTIONS ================= */
const COL_TXN = "txn_invites";        // transactionId → invite
const COL_INV = "invite_lookup";      // inviteHash → transactionId

/* ================= HELPERS ================= */
function nowIso() {
  return new Date().toISOString();
}

function hashInviteLink(link) {
  return crypto.createHash("sha256").update(String(link)).digest("hex");
}

/* ================= TELEGRAM API ================= */
async function createTelegramInviteLink(channelId, name) {
  const url = `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/createChatInviteLink`;

  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: channelId,
      member_limit: 1,
      name: name.slice(0, 255),
    }),
  });

  const data = await response.json();
  if (!response.ok || !data.ok || !data.result?.invite_link) {
    throw new Error(`Telegram invite creation failed: ${JSON.stringify(data)}`);
  }

  return data.result.invite_link;
}

/* ================= WEBENGAGE API ================= */
async function fireWebEngageEvent({ userId, eventName, eventData }) {
  const url = `https://api.webengage.com/v1/accounts/${WEBENGAGE_LICENSE_CODE}/events`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${WEBENGAGE_API_KEY}`,
    },
    body: JSON.stringify({
      userId,
      eventName,
      eventData,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`WebEngage event failed: ${text}`);
  }
}

/* ================= HEALTH ================= */
app.get("/healthz", (_, res) => res.status(200).send("ok"));

/* ================= CREATE INVITE ================= */
app.post("/create-invite", async (req, res) => {
  try {
    if (req.header("x-api-key") !== STORE_API_KEY) {
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }

    const userId = String(req.body?.userId || "").trim();
    const transactionId = String(req.body?.transactionId || "").trim();

    if (!userId || !transactionId) {
      return res.status(400).json({ ok: false, error: "Missing userId or transactionId" });
    }

    const txnRef = db.collection(COL_TXN).doc(transactionId);
    const txnSnap = await txnRef.get();

    if (txnSnap.exists && txnSnap.data()?.inviteLink) {
      return res.json({ ok: true, inviteLink: txnSnap.data().inviteLink, reused: true });
    }

    const inviteName = `txn:${transactionId}|uid:${userId}|${Date.now()}`;
    const inviteLink = await createTelegramInviteLink(TELEGRAM_CHANNEL_ID, inviteName);
    const inviteHash = hashInviteLink(inviteLink);

    await txnRef.set({
      userId,
      transactionId,
      inviteLink,
      inviteHash,
      createdAt: nowIso(),
      joined: false,
      telegramUserId: "",
      joinedAt: "",
    });

    await db.collection(COL_INV).doc(inviteHash).set({
      inviteLink,
      inviteHash,
      transactionId,
      userId,
      createdAt: nowIso(),
    });

    res.json({ ok: true, inviteLink, reused: false });
  } catch (e) {
    console.error("create-invite error:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

/* ================= TELEGRAM WEBHOOK ================= */
app.post("/telegram-webhook", async (req, res) => {
  try {
    const update =
      req.body?.chat_member ||
      req.body?.my_chat_member ||
      req.body;

    const chatId = String(update?.chat?.id || "");
    const status = String(update?.new_chat_member?.status || "");
    const telegramUserId = String(update?.new_chat_member?.user?.id || "");
    const inviteLink = String(update?.invite_link?.invite_link || "");

    const isJoin =
      status === "member" ||
      status === "administrator" ||
      status === "creator";

    if (chatId !== TELEGRAM_CHANNEL_ID || !isJoin) {
      return res.status(200).send("ignored");
    }

    if (!inviteLink || !telegramUserId) {
      return res.status(200).send("ignored: missing data");
    }

    const inviteHash = hashInviteLink(inviteLink);
    const invRef = db.collection(COL_INV).doc(inviteHash);
    const invSnap = await invRef.get();

    if (!invSnap.exists) {
      await db.collection("orphan_joins").add({
        inviteLink,
        telegramUserId,
        receivedAt: nowIso(),
      });
      return res.status(200).send("orphan stored");
    }

    const { transactionId, userId } = invSnap.data();
    const txnRef = db.collection(COL_TXN).doc(transactionId);

    let shouldFire = false;

    await db.runTransaction(async (t) => {
      const snap = await t.get(txnRef);
      if (snap.exists && snap.data().joined) return;

      t.set(txnRef, {
        joined: true,
        telegramUserId,
        joinedAt: nowIso(),
      }, { merge: true });

      shouldFire = true;
    });

    if (shouldFire && FIRE_JOIN_EVENT) {
      await fireWebEngageEvent({
        userId,
        eventName: "pass_paid_community_telegram_joined",
        eventData: {
          transactionId,
          inviteLink,
          telegramUserId,
        },
      });
    }

    res.status(200).send("ok");
  } catch (e) {
    console.error("telegram-webhook error:", e);
    res.status(200).send("error logged");
  }
});

/* ================= SERVER ================= */
const PORT = process.env.PORT || 8080;
app.listen(PORT, () => console.log(`🚀 Server running on ${PORT}`));