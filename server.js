/* ===========================
 *  Imports & App Setup
 * =========================== */
const express = require("express");
const crypto = require("crypto");
const { Firestore } = require("@google-cloud/firestore");

const app = express();
app.use(express.json({ limit: "1mb" }));

/* ===========================
 *  ENV VARIABLES
 * =========================== */
const {
  TELEGRAM_BOT_TOKEN,
  TELEGRAM_CHANNEL_ID,
  WEBENGAGE_LICENSE_CODE,
  WEBENGAGE_API_KEY,
  STORE_API_KEY,
  FIRE_JOIN_EVENT = "true",
  PORT = 8080,
} = process.env;

const SHOULD_FIRE_JOIN_EVENT = FIRE_JOIN_EVENT.toLowerCase() === "true";

/* ===========================
 *  STARTUP VALIDATION
 * =========================== */
console.log("🚀 Service starting…");

[
  ["TELEGRAM_BOT_TOKEN", TELEGRAM_BOT_TOKEN],
  ["TELEGRAM_CHANNEL_ID", TELEGRAM_CHANNEL_ID],
  ["WEBENGAGE_LICENSE_CODE", WEBENGAGE_LICENSE_CODE],
  ["WEBENGAGE_API_KEY", WEBENGAGE_API_KEY],
  ["STORE_API_KEY", STORE_API_KEY],
].forEach(([key, value]) => {
  if (!value) console.error(`❌ Missing env var: ${key}`);
  else console.log(`✅ Env var loaded: ${key}`);
});

/* ===========================
 *  FIRESTORE
 * =========================== */
const db = new Firestore();

const COL_TXN = "txn_invites";
const COL_INV = "invite_lookup";
const COL_ORPHAN = "orphan_joins";

/* ===========================
 *  HELPERS
 * =========================== */
const nowIso = () => new Date().toISOString();

const hashInviteLink = (link) =>
  crypto.createHash("sha256").update(String(link)).digest("hex");

/* ===========================
 *  TELEGRAM API
 * =========================== */
async function createTelegramInviteLink(channelId, name) {
  console.log("📨 Creating Telegram invite…", { channelId });

  const res = await fetch(
    `https://api.telegram.org/bot${TELEGRAM_BOT_TOKEN}/createChatInviteLink`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: channelId,
        member_limit: 1,
        name: name.slice(0, 255),
      }),
    }
  );

  const data = await res.json();

  if (!res.ok || !data.ok || !data.result?.invite_link) {
    console.error("❌ Telegram invite error:", data);
    throw new Error("Telegram invite creation failed");
  }

  console.log("✅ Telegram invite created");
  return data.result.invite_link;
}

/* ===========================
 *  WEBENGAGE
 * =========================== */
async function fireWebEngageEvent({ userId, eventName, eventData }) {
  console.log("📊 Firing WebEngage event:", eventName, userId);

  const res = await fetch(
    `https://api.webengage.com/v1/accounts/${WEBENGAGE_LICENSE_CODE}/events`,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${WEBENGAGE_API_KEY}`,
      },
      body: JSON.stringify({ userId, eventName, eventData }),
    }
  );

  if (!res.ok) {
    const text = await res.text();
    console.error("❌ WebEngage error:", text);
    throw new Error("WebEngage event failed");
  }

  console.log("✅ WebEngage event fired");
}

/* ===========================
 *  HEALTH
 * =========================== */
app.get("/healthz", (_, res) => res.status(200).send("ok"));

/* ===========================
 *  WEBHOOK VISIBILITY CHECK
 * =========================== */
app.get("/telegram-webhook", (_, res) => {
  res.status(200).send("telegram webhook alive");
});

/* ===========================
 *  CREATE INVITE
 * =========================== */
app.post("/create-invite", async (req, res) => {
  console.log("➡️ /create-invite called");

  try {
    if (req.header("x-api-key") !== STORE_API_KEY) {
      console.warn("⛔ Unauthorized create-invite");
      return res.status(401).json({ ok: false, error: "Unauthorized" });
    }

    const userId = String(req.body?.userId || "").trim();
    const transactionId = String(req.body?.transactionId || "").trim();

    if (!userId || !transactionId) {
      return res.status(400).json({
        ok: false,
        error: "Missing userId or transactionId",
      });
    }

    const txnRef = db.collection(COL_TXN).doc(transactionId);
    const txnSnap = await txnRef.get();

    if (txnSnap.exists && txnSnap.data()?.inviteLink) {
      console.log("♻️ Reusing existing invite");
      return res.json({
        ok: true,
        inviteLink: txnSnap.data().inviteLink,
        reused: true,
      });
    }

    const inviteName = `txn:${transactionId}|uid:${userId}|${Date.now()}`;
    const inviteLink = await createTelegramInviteLink(
      TELEGRAM_CHANNEL_ID,
      inviteName
    );
    const inviteHash = hashInviteLink(inviteLink);

    await txnRef.set({
      userId,
      transactionId,
      inviteLink,
      inviteHash,
      createdAt: nowIso(),
      joined: false,
    });

    await db.collection(COL_INV).doc(inviteHash).set({
      inviteHash,
      inviteLink,
      transactionId,
      userId,
      createdAt: nowIso(),
    });

    console.log("✅ Invite stored in Firestore");
    res.json({ ok: true, inviteLink, reused: false });
  } catch (e) {
    console.error("❌ create-invite failed:", e);
    res.status(500).json({ ok: false, error: e.message });
  }
});

/* ===========================
 *  TELEGRAM WEBHOOK
 * =========================== */
app.post("/telegram-webhook", async (req, res) => {
  console.log("📥 Telegram webhook received");

  try {
    const payload =
      req.body?.chat_member ||
      req.body?.my_chat_member ||
      req.body;

    const chatId = String(payload?.chat?.id || "");
    const status = payload?.new_chat_member?.status;
    const telegramUserId = String(payload?.new_chat_member?.user?.id || "");
    const inviteLink = payload?.invite_link?.invite_link;

    console.log("🔍 Parsed webhook data:", {
      chatId,
      status,
      telegramUserId,
      inviteLink,
    });

    const isJoin =
      ["member", "administrator", "creator"].includes(status);

    if (chatId !== TELEGRAM_CHANNEL_ID || !isJoin) {
      console.log("ℹ️ Ignored non-join or wrong channel");
      return res.send("ignored");
    }

    if (!inviteLink || !telegramUserId) {
      console.log("⚠️ Missing invite or user id");
      return res.send("ignored");
    }

    const inviteHash = hashInviteLink(inviteLink);
    const invRef = db.collection(COL_INV).doc(inviteHash);
    const invSnap = await invRef.get();

    if (!invSnap.exists) {
      console.warn("⚠️ Orphan join detected");
      await db.collection(COL_ORPHAN).add({
        inviteLink,
        telegramUserId,
        receivedAt: nowIso(),
      });
      return res.send("orphan stored");
    }

    const { transactionId, userId } = invSnap.data();
    const txnRef = db.collection(COL_TXN).doc(transactionId);

    let shouldFire = false;

    await db.runTransaction(async (t) => {
      const snap = await t.get(txnRef);
      if (snap.exists && snap.data().joined) return;

      t.set(
        txnRef,
        {
          joined: true,
          telegramUserId,
          joinedAt: nowIso(),
        },
        { merge: true }
      );

      shouldFire = true;
    });

    if (shouldFire && SHOULD_FIRE_JOIN_EVENT) {
      await fireWebEngageEvent({
        userId,
        eventName: "pass_paid_community_telegram_joined",
        eventData: {
          transactionId,
          telegramUserId,
        },
      });
    }

    console.log("✅ Join processed successfully");
    res.send("ok");
  } catch (e) {
    console.error("❌ Telegram webhook error:", e);
    res.send("error logged");
  }
});

/* ===========================
 *  SERVER
 * =========================== */
app.listen(PORT, () =>
  console.log(`🚀 Server running on port ${PORT}`)
);
