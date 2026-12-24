const { onCall, HttpsError } = require("firebase-functions/v2/https");
const admin = require("firebase-admin");
const crypto = require("node:crypto");

admin.initializeApp();
const db = admin.database();
const ROOT = "market";

function requireUser(request) {
  if (!request.auth) throw new HttpsError("unauthenticated", "Войдите в аккаунт.");
  return request.auth.uid;
}

function cleanText(value, max = 48) {
  return String(value || "").trim().replace(/[<>]/g, "").slice(0, max);
}

function validId(value) {
  return typeof value === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(value);
}

function positiveInt(value, label) {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new HttpsError("invalid-argument", label + " должно быть положительным целым числом.");
  }
  return n;
}

function failIfAborted(result, message) {
  if (!result.committed) throw new HttpsError("failed-precondition", message);
  return result.snapshot.val();
}

exports.createProfile = onCall(async (request) => {
  const uid = requireUser(request);
  const displayName = cleanText(request.data && request.data.displayName, 24) || "Collector";
  const ref = db.ref(`${ROOT}/users/${uid}`);
  const result = await ref.transaction((current) => {
    if (current) return;
    return {
      public: { displayName, reputation: 0, completedTrades: 0, createdAt: Date.now() },
      private: { vcoinBalance: 0 }
    };
  });
  if (!result.committed && !result.snapshot.exists()) {
    throw new HttpsError("aborted", "Не удалось создать профиль.");
  }
  return { created: result.committed, profile: result.snapshot.val() };
});

exports.createListing = onCall(async (request) => {
  const uid = requireUser(request);
  const itemId = request.data && request.data.itemId;
  const price = positiveInt(request.data && request.data.price, "Цена");
  if (!validId(itemId) || price > 1000000000) {
    throw new HttpsError("invalid-argument", "Некорректный предмет или цена.");
  }
  const listingId = crypto.randomUUID();
  const result = await db.ref(ROOT).transaction((market) => {
    if (!market || !market.inventory || !market.inventory[uid] || !market.inventory[uid][itemId]) return;
    const item = market.inventory[uid][itemId];
    if (item.reservedBy) return;
    if (!market.listings) market.listings = {};
    market.listings[listingId] = {
      sellerId: uid,
      itemId,
      name: cleanText(item.name, 60),
      icon: cleanText(item.icon, 8),
      rarity: cleanText(item.rarity, 24),
      price,
      status: "active",
      createdAt: Date.now()
    };
    delete market.inventory[uid][itemId];
    return market;
  });
  failIfAborted(result, "Предмет недоступен или уже зарезервирован.");
  return { listingId };
});

exports.buyListing = onCall(async (request) => {
  const buyerId = requireUser(request);
  const listingId = request.data && request.data.listingId;
  if (!validId(listingId)) throw new HttpsError("invalid-argument", "Некорректный лот.");
  const newItemId = crypto.randomUUID();
  const ledgerId = crypto.randomUUID();
  const result = await db.ref(ROOT).transaction((market) => {
    const listing = market && market.listings && market.listings[listingId];
    if (!listing || listing.status !== "active" || listing.sellerId === buyerId) return;
    const buyer = market.users && market.users[buyerId];
    const seller = market.users && market.users[listing.sellerId];
    if (!buyer || !seller || !buyer.private || !seller.private) return;
    const balance = Number(buyer.private.vcoinBalance || 0);
    if (!Number.isSafeInteger(balance) || balance < listing.price) return;
    const sellerBalance = Number(seller.private.vcoinBalance || 0);
    if (!Number.isSafeInteger(sellerBalance) || sellerBalance + listing.price > Number.MAX_SAFE_INTEGER) return;
    if (!market.inventory) market.inventory = {};
    if (!market.inventory[buyerId]) market.inventory[buyerId] = {};
    if (!market.ledger) market.ledger = {};
    buyer.private.vcoinBalance = balance - listing.price;
    seller.private.vcoinBalance = sellerBalance + listing.price;
    market.inventory[buyerId][newItemId] = {
      name: listing.name, icon: listing.icon, rarity: listing.rarity,
      acquiredAt: Date.now(), sourceListing: listingId
    };
    listing.status = "sold";
    listing.buyerId = buyerId;
    listing.soldAt = Date.now();
    market.ledger[ledgerId] = {
      type: "purchase", buyerId, sellerId: listing.sellerId,
      listingId, amount: listing.price, createdAt: Date.now()
    };
    return market;
  });
  failIfAborted(result, "Лот уже продан, баланс недостаточен или сделка недоступна.");
  return { success: true, itemId: newItemId };
});

exports.createTrade = onCall(async (request) => {
  const uid = requireUser(request);
  const otherId = request.data && request.data.otherUserId;
  if (!validId(otherId) || otherId === uid) {
    throw new HttpsError("invalid-argument", "Укажите другого пользователя.");
  }
  const tradeId = crypto.randomUUID();
  const result = await db.ref(ROOT).transaction((market) => {
    if (!market || !market.users || !market.users[uid] || !market.users[otherId]) return;
    if (!market.trades) market.trades = {};
    market.trades[tradeId] = {
      participants: { [uid]: true, [otherId]: true },
      offers: { [uid]: [], [otherId]: [] },
      accepted: { [uid]: false, [otherId]: false },
      version: 1,
      status: "open",
      createdAt: Date.now()
    };
    return market;
  });
  failIfAborted(result, "Не удалось создать трейд: проверьте пользователя.");
  return { tradeId };
});

exports.updateTradeOffer = onCall(async (request) => {
  const uid = requireUser(request);
  const tradeId = request.data && request.data.tradeId;
  const itemIds = request.data && request.data.itemIds;
  if (!validId(tradeId) || !Array.isArray(itemIds) || itemIds.length > 10 ||
      itemIds.some((id) => !validId(id)) || new Set(itemIds).size !== itemIds.length) {
    throw new HttpsError("invalid-argument", "Некорректный состав обмена.");
  }
  const result = await db.ref(ROOT).transaction((market) => {
    const trade = market && market.trades && market.trades[tradeId];
    if (!trade || !trade.participants || trade.participants[uid] !== true || !["open", "countdown"].includes(trade.status)) return;
    if (!market.inventory || !market.inventory[uid]) return;
    const oldIds = trade.offers[uid] || [];
    for (const id of oldIds) {
      const oldItem = market.inventory[uid][id];
      if (oldItem && oldItem.reservedBy === tradeId) delete oldItem.reservedBy;
    }
    for (const id of itemIds) {
      const item = market.inventory[uid][id];
      if (!item || (item.reservedBy && item.reservedBy !== tradeId)) return;
    }
    for (const id of itemIds) market.inventory[uid][id].reservedBy = tradeId;
    trade.offers[uid] = itemIds;
    trade.offerItems = trade.offerItems || {};
    trade.offerItems[uid] = itemIds.map((id) => {
      const item = market.inventory[uid][id];
      return { id, name: cleanText(item.name, 60), icon: cleanText(item.icon, 8), rarity: cleanText(item.rarity, 24) };
    });
    const participants = Object.keys(trade.participants);
    trade.accepted = { [participants[0]]: false, [participants[1]]: false };
    trade.status = "open";
    delete trade.countdownVersion;
    delete trade.countdownStartedAt;
    trade.version = Number(trade.version || 0) + 1;
    return market;
  });
  failIfAborted(result, "Предметы недоступны или трейд уже закрыт.");
  return { success: true };
});

exports.acceptTrade = onCall({ timeoutSeconds: 30 }, async (request) => {
  const uid = requireUser(request);
  const tradeId = request.data && request.data.tradeId;
  if (!validId(tradeId)) throw new HttpsError("invalid-argument", "Некорректный трейд.");
  const ref = db.ref(ROOT);
  const acceptedResult = await ref.transaction((market) => {
    const trade = market && market.trades && market.trades[tradeId];
    if (!trade || !trade.participants || trade.participants[uid] !== true || trade.status !== "open") return;
    const ids = Object.keys(trade.participants);
    if (ids.length !== 2 || !ids.every((id) => (trade.offers[id] || []).length > 0)) return;
    trade.accepted[uid] = true;
    if (ids.every((id) => trade.accepted[id] === true)) {
      trade.status = "countdown";
      trade.countdownVersion = trade.version;
      trade.countdownStartedAt = Date.now();
    }
    return market;
  });
  failIfAborted(acceptedResult, "Трейд нельзя принять: проверьте состав или статус.");
  const acceptedMarket = acceptedResult.snapshot.val();
  const acceptedTrade = acceptedMarket.trades[tradeId];
  if (acceptedTrade.status !== "countdown") return { status: "waiting" };

  const version = acceptedTrade.countdownVersion;
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const result = await ref.transaction((market) => {
    const trade = market && market.trades && market.trades[tradeId];
    if (!trade || trade.status !== "countdown" || trade.version !== version ||
        trade.countdownVersion !== version) return;
    const ids = Object.keys(trade.participants);
    if (ids.length !== 2 || !ids.every((id) => trade.accepted[id] === true)) return;
    const [a, b] = ids;
    const aItems = trade.offers[a] || [];
    const bItems = trade.offers[b] || [];
    if (!market.inventory || !market.inventory[a] || !market.inventory[b]) return;
    for (const id of aItems) if (!market.inventory[a][id] || market.inventory[a][id].reservedBy !== tradeId) return;
    for (const id of bItems) if (!market.inventory[b][id] || market.inventory[b][id].reservedBy !== tradeId) return;
    const movingA = aItems.map((id) => ({ id, item: market.inventory[a][id] }));
    const movingB = bItems.map((id) => ({ id, item: market.inventory[b][id] }));
    for (const entry of movingA) delete market.inventory[a][entry.id];
    for (const entry of movingB) delete market.inventory[b][entry.id];
    for (const entry of movingA) {
      delete entry.item.reservedBy;
      market.inventory[b][entry.id] = entry.item;
    }
    for (const entry of movingB) {
      delete entry.item.reservedBy;
      market.inventory[a][entry.id] = entry.item;
    }
    trade.status = "completed";
    trade.completedAt = Date.now();
    trade.accepted = { [a]: true, [b]: true };
    if (market.users && market.users[a] && market.users[a].public) {
      market.users[a].public.completedTrades = Number(market.users[a].public.completedTrades || 0) + 1;
    }
    if (market.users && market.users[b] && market.users[b].public) {
      market.users[b].public.completedTrades = Number(market.users[b].public.completedTrades || 0) + 1;
    }
    return market;
  });
  if (!result.committed) throw new HttpsError("aborted", "Обмен отменён: состояние предметов изменилось.");
  return { status: "completed" };
});


exports.unacceptTrade = onCall(async (request) => {
  const uid = requireUser(request);
  const tradeId = request.data && request.data.tradeId;
  if (!validId(tradeId)) throw new HttpsError("invalid-argument", "Некорректный трейд.");
  const result = await db.ref(ROOT).transaction((market) => {
    const trade = market && market.trades && market.trades[tradeId];
    if (!trade || !trade.participants || trade.participants[uid] !== true ||
        !["open", "countdown"].includes(trade.status)) return;
    trade.accepted[uid] = false;
    trade.status = "open";
    delete trade.countdownVersion;
    delete trade.countdownStartedAt;
    trade.version = Number(trade.version || 0) + 1;
    return market;
  });
  failIfAborted(result, "Нельзя отозвать подтверждение: трейд уже завершён.");
  return { success: true };
});

exports.cancelTrade = onCall(async (request) => {
  const uid = requireUser(request);
  const tradeId = request.data && request.data.tradeId;
  if (!validId(tradeId)) throw new HttpsError("invalid-argument", "Некорректный трейд.");
  const result = await db.ref(ROOT).transaction((market) => {
    const trade = market && market.trades && market.trades[tradeId];
    if (!trade || !trade.participants || trade.participants[uid] !== true ||
        !["open", "countdown"].includes(trade.status)) return;
    for (const participantId of Object.keys(trade.participants)) {
      for (const itemId of (trade.offers[participantId] || [])) {
        const item = market.inventory && market.inventory[participantId] && market.inventory[participantId][itemId];
        if (item && item.reservedBy === tradeId) delete item.reservedBy;
      }
    }
    trade.status = "cancelled";
    trade.cancelledAt = Date.now();
    return market;
  });
  failIfAborted(result, "Трейд уже завершён или недоступен.");
  return { success: true };
});


exports.claimDailyItem = onCall(async (request) => {
  const uid = requireUser(request);
  const day = new Date().toISOString().slice(0, 10);
  const pool = [
    { name: "Daily Shard", icon: "✧", rarity: "COMMON" },
    { name: "Carbon Token", icon: "⬡", rarity: "COMMON" },
    { name: "Silver Fragment", icon: "◈", rarity: "RARE" }
  ];
  const reward = pool[Math.floor(Math.random() * pool.length)];
  const itemId = crypto.randomUUID();
  const result = await db.ref(ROOT).transaction((market) => {
    if (!market || !market.users || !market.users[uid]) return;
    if (!market.dailyClaims) market.dailyClaims = {};
    if (!market.dailyClaims[uid]) market.dailyClaims[uid] = {};
    if (market.dailyClaims[uid][day]) return;
    if (!market.inventory) market.inventory = {};
    if (!market.inventory[uid]) market.inventory[uid] = {};
    market.inventory[uid][itemId] = {
      ...reward,
      acquiredAt: Date.now(),
      source: "daily"
    };
    market.dailyClaims[uid][day] = {
      itemId,
      claimedAt: Date.now()
    };
    return market;
  });
  failIfAborted(result, "Ежедневный предмет уже получен или профиль ещё не готов.");
  return { success: true, itemId, reward, day };
});
