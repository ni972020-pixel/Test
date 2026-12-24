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
  await db.ref(ROOT + "/publicUsers/" + uid).set(result.snapshot.val().public);
  return { created: result.committed, profile: result.snapshot.val() };
});

exports.createListing = onCall(async (request) => {
  const uid = requireUser(request);
  const itemId = request.data && request.data.itemId;
  const price = positiveInt(request.data && request.data.price, "Цена");
  const name = cleanText(request.data && request.data.name, 60);
  const description = cleanText(request.data && request.data.description, 400);
  const category = cleanText(request.data && request.data.category, 32);
  const icon = cleanText(request.data && request.data.icon, 8) || "◈";
  const allowedCategories = ["Игровые предметы", "Коллекционные предметы", "Виртуальная валюта", "Другое"];
  const customListing = !itemId;
  if (price > 1000000000 || (itemId && !validId(itemId)) ||
      (customListing && (name.length < 3 || !allowedCategories.includes(category)))) {
    throw new HttpsError("invalid-argument", "Проверьте название, категорию и цену объявления.");
  }
  const listingId = crypto.randomUUID();
  const result = await db.ref(ROOT).transaction((market) => {
    const user = market && market.users && market.users[uid];
    if (!user || !user.private) return;
    let item;
    if (customListing) {
      item = { name, description, category, icon, rarity: "USER LISTING" };
    } else {
      const owned = market.inventory && market.inventory[uid] && market.inventory[uid][itemId];
      if (!owned || owned.reservedBy) return;
      item = {
        name: cleanText(owned.name, 60),
        description: cleanText(owned.description, 400),
        category: cleanText(owned.category, 32) || "Коллекционные предметы",
        icon: cleanText(owned.icon, 8) || "◈",
        rarity: cleanText(owned.rarity, 24)
      };
      delete market.inventory[uid][itemId];
    }
    if (!market.listings) market.listings = {};
    market.listings[listingId] = {
      sellerId: uid,
      sellerName: cleanText(user.public && user.public.displayName, 24) || "Collector",
      itemId: itemId || null,
      ...item,
      price,
      status: "active",
      createdAt: Date.now()
    };
    return market;
  });
  failIfAborted(result, "Профиль не готов или предмет недоступен.");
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
      name: listing.name, description: listing.description || '', category: listing.category || 'Коллекционные предметы', icon: listing.icon, rarity: listing.rarity,
      acquiredAt: Date.now(), sourceListing: listingId
    };
    listing.status = "sold";
    listing.buyerId = buyerId;
    listing.soldAt = Date.now();
    const entry = { type: "purchase", buyerId, sellerId: listing.sellerId, listingId, amount: listing.price, createdAt: Date.now() };
    market.ledger[ledgerId] = entry;
    market.userLedger = market.userLedger || {};
    for (const owner of [buyerId, listing.sellerId]) { market.userLedger[owner] = market.userLedger[owner] || {}; market.userLedger[owner][ledgerId] = entry; }
    notify(market, buyerId, "purchase", "Покупка завершена", "Предмет добавлен в инвентарь.", { listingId });
    notify(market, listing.sellerId, "sale", "Продажа завершена", "Ваш предмет продан.", { listingId });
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
    notify(market, otherId, "trade", "Новое приглашение в трейд", "Вас пригласили обменяться предметами.", { tradeId });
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

exports.acceptTrade = onCall(async (request) => {
  const uid = requireUser(request);
  const tradeId = request.data && request.data.tradeId;
  if (!validId(tradeId)) throw new HttpsError("invalid-argument", "Некорректный трейд.");
  const result = await db.ref(ROOT).transaction((market) => {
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
  failIfAborted(result, "Трейд нельзя принять: проверьте состав или статус.");
  const trade = result.snapshot.val().trades[tradeId];
  return { status: trade.status === "countdown" ? "countdown" : "waiting", countdownStartedAt: trade.countdownStartedAt || null };
});

exports.finalizeTrade = onCall(async (request) => {
  const uid = requireUser(request);
  const tradeId = request.data && request.data.tradeId;
  if (!validId(tradeId)) throw new HttpsError("invalid-argument", "Некорректный трейд.");
  const result = await db.ref(ROOT).transaction((market) => {
    const trade = market && market.trades && market.trades[tradeId];
    if (!trade || !trade.participants || trade.participants[uid] !== true ||
        trade.status !== "countdown" || Date.now() - Number(trade.countdownStartedAt || 0) < 3000 ||
        trade.countdownVersion !== trade.version) return;
    const ids = Object.keys(trade.participants);
    if (ids.length !== 2 || !ids.every((id) => trade.accepted[id] === true)) return;
    const [a, b] = ids;
    const aItems = trade.offers[a] || [], bItems = trade.offers[b] || [];
    if (!market.inventory || !market.inventory[a] || !market.inventory[b]) return;
    for (const id of aItems) if (!market.inventory[a][id] || market.inventory[a][id].reservedBy !== tradeId) return;
    for (const id of bItems) if (!market.inventory[b][id] || market.inventory[b][id].reservedBy !== tradeId) return;
    const movingA = aItems.map((id) => ({ id, item: market.inventory[a][id] }));
    const movingB = bItems.map((id) => ({ id, item: market.inventory[b][id] }));
    for (const entry of movingA) delete market.inventory[a][entry.id];
    for (const entry of movingB) delete market.inventory[b][entry.id];
    for (const entry of movingA) { delete entry.item.reservedBy; market.inventory[b][entry.id] = entry.item; }
    for (const entry of movingB) { delete entry.item.reservedBy; market.inventory[a][entry.id] = entry.item; }
    trade.status = "completed";
    trade.completedAt = Date.now();
    trade.accepted = { [a]: true, [b]: true };
    const ledgerId = crypto.randomUUID(), entry = { type: "trade", buyerId: a, sellerId: b, amount: 0, tradeId, createdAt: Date.now() };
    market.ledger = market.ledger || {}; market.ledger[ledgerId] = entry;
    market.userLedger = market.userLedger || {};
    for (const owner of [a, b]) { market.userLedger[owner] = market.userLedger[owner] || {}; market.userLedger[owner][ledgerId] = entry; }
    for (const [owner, partner] of [[a,b],[b,a]]) {
      const notificationId = crypto.randomUUID();
      market.notifications = market.notifications || {};
      market.notifications[owner] = market.notifications[owner] || {};
      market.notifications[owner][notificationId] = { type: "trade", title: "Трейд завершён", body: "Предметы обменены.", tradeId, createdAt: Date.now(), read: false };
      if (market.users && market.users[owner] && market.users[owner].public) {
        market.users[owner].public.completedTrades = Number(market.users[owner].public.completedTrades || 0) + 1;
        market.publicUsers = market.publicUsers || {}; market.publicUsers[owner] = { ...market.users[owner].public };
      }
    }
    return market;
  });
  if (!result.committed) {
    const current = await db.ref(ROOT + "/trades/" + tradeId).get();
    if (current.exists() && current.val().status === "completed") return { status: "completed" };
    throw new HttpsError("failed-precondition", "Отсчёт истёк или трейд изменился. Обмен не выполнен.");
  }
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


function notify(market, uid, type, title, body, extra = {}) {
  market.notifications = market.notifications || {};
  market.notifications[uid] = market.notifications[uid] || {};
  const id = crypto.randomUUID();
  market.notifications[uid][id] = { type, title, body, createdAt: Date.now(), read: false, ...extra };
}
exports.updateProfile = onCall(async (request) => {
  const uid = requireUser(request);
  const displayName = cleanText(request.data && request.data.displayName, 24);
  if (displayName.length < 2) throw new HttpsError("invalid-argument", "Имя должно содержать от 2 до 24 символов.");
  const result = await db.ref(ROOT).transaction((market) => {
    if (!market || !market.users || !market.users[uid] || !market.users[uid].public) return;
    market.users[uid].public.displayName = displayName;
    market.users[uid].public.updatedAt = Date.now();
    return market;
  });
  failIfAborted(result, "Профиль не найден.");
  await db.ref(ROOT + "/publicUsers/" + uid).update({ displayName, updatedAt: Date.now() });
  return { success: true };
});
exports.claimDailyCoins = onCall(async (request) => {
  const uid = requireUser(request);
  const day = new Date().toISOString().slice(0, 10);
  const amount = 10;
  const result = await db.ref(ROOT).transaction((market) => {
    const user = market && market.users && market.users[uid];
    if (!user || !user.private) return;
    market.dailyCoinClaims = market.dailyCoinClaims || {};
    market.dailyCoinClaims[uid] = market.dailyCoinClaims[uid] || {};
    if (market.dailyCoinClaims[uid][day]) return;
    const balance = Number(user.private.vcoinBalance || 0);
    if (!Number.isSafeInteger(balance) || balance + amount > Number.MAX_SAFE_INTEGER) return;
    user.private.vcoinBalance = balance + amount;
    market.dailyCoinClaims[uid][day] = { amount, claimedAt: Date.now() };
    market.ledger = market.ledger || {};
    const ledgerId = crypto.randomUUID(), entry = { type: "daily_reward", buyerId: uid, sellerId: uid, amount, createdAt: Date.now() };
    market.ledger[ledgerId] = entry; market.userLedger = market.userLedger || {}; market.userLedger[uid] = market.userLedger[uid] || {}; market.userLedger[uid][ledgerId] = entry;
    notify(market, uid, "reward", "Ежедневная награда", "Начислено 10 VCoin.", { amount });
    return market;
  });
  failIfAborted(result, "Награда уже получена сегодня или профиль ещё не готов.");
  return { success: true, amount, day };
});
exports.createAuction = onCall(async (request) => {
  const uid = requireUser(request);
  const itemId = request.data && request.data.itemId;
  const startPrice = positiveInt(request.data && request.data.startPrice, "Начальная ставка");
  const durationHours = Number(request.data && request.data.durationHours);
  if (!validId(itemId) || startPrice > 1000000000 || ![1, 6, 12, 24, 48].includes(durationHours)) throw new HttpsError("invalid-argument", "Проверьте предмет, цену и срок аукциона.");
  const auctionId = crypto.randomUUID();
  const result = await db.ref(ROOT).transaction((market) => {
    const item = market && market.inventory && market.inventory[uid] && market.inventory[uid][itemId];
    if (!item || item.reservedBy) return;
    market.auctions = market.auctions || {};
    market.auctions[auctionId] = { id: auctionId, sellerId: uid, itemId, item: { name: cleanText(item.name,60), icon: cleanText(item.icon,8), rarity: cleanText(item.rarity,24) }, startPrice, currentBid: startPrice, highestBidderId: null, endAt: Date.now() + durationHours*3600000, status: "active", createdAt: Date.now() };
    delete market.inventory[uid][itemId];
    return market;
  });
  failIfAborted(result, "Предмет недоступен или зарезервирован.");
  return { auctionId };
});
exports.placeBid = onCall(async (request) => {
  const uid = requireUser(request);
  const auctionId = request.data && request.data.auctionId;
  const amount = positiveInt(request.data && request.data.amount, "Ставка");
  if (!validId(auctionId) || amount > 1000000000) throw new HttpsError("invalid-argument", "Некорректная ставка.");
  const result = await db.ref(ROOT).transaction((market) => {
    const auction = market && market.auctions && market.auctions[auctionId];
    if (!auction || auction.status !== "active" || Date.now() >= auction.endAt || auction.sellerId === uid || amount <= Number(auction.currentBid || 0)) return;
    const bidder = market.users && market.users[uid], previousId = auction.highestBidderId;
    if (!bidder || !bidder.private) return;
    const balance = Number(bidder.private.vcoinBalance || 0);
    const previous = previousId && market.users && market.users[previousId];
    if (previousId && (!previous || !previous.private)) return;
    const previousBid = Number(auction.currentBid || 0);
    const available = balance + (previousId === uid ? previousBid : 0);
    if (!Number.isSafeInteger(available) || available < amount) return;
    if (previousId) {
      const refunded = Number(previous.private.vcoinBalance || 0) + previousBid;
      if (!Number.isSafeInteger(refunded)) return;
      previous.private.vcoinBalance = refunded;
    }
    bidder.private.vcoinBalance = available - amount;
    auction.currentBid = amount;
    auction.highestBidderId = uid;
    auction.updatedAt = Date.now();
    if (previousId && previousId !== uid) notify(market, previousId, "auction", "Вашу ставку перебили", "Поступила более высокая ставка.", { auctionId });
    notify(market, uid, "auction", "Ставка принята", "Вы лидируете в аукционе.", { auctionId, amount });
    return market;
  });
  failIfAborted(result, "Ставка отклонена: проверьте баланс, текущую цену и время аукциона.");
  return { success: true };
});
exports.closeAuction = onCall(async (request) => {
  const uid = requireUser(request);
  const auctionId = request.data && request.data.auctionId;
  if (!validId(auctionId)) throw new HttpsError("invalid-argument", "Некорректный аукцион.");
  const result = await db.ref(ROOT).transaction((market) => {
    const auction = market && market.auctions && market.auctions[auctionId];
    if (!auction || auction.status !== "active" || Date.now() < auction.endAt) return;
    const winnerId = auction.highestBidderId;
    if (winnerId) {
      const seller = market.users && market.users[auction.sellerId];
      if (!seller || !seller.private || !Number.isSafeInteger(Number(seller.private.vcoinBalance || 0) + Number(auction.currentBid || 0))) return;
      seller.private.vcoinBalance = Number(seller.private.vcoinBalance || 0) + Number(auction.currentBid || 0);
      market.inventory = market.inventory || {};
      market.inventory[winnerId] = market.inventory[winnerId] || {};
      market.inventory[winnerId][auction.itemId] = { ...auction.item, acquiredAt: Date.now(), sourceAuction: auctionId };
      market.ledger = market.ledger || {};
      const ledgerId = crypto.randomUUID();
      const entry = { type: "auction_sale", buyerId: winnerId, sellerId: auction.sellerId, auctionId, amount: auction.currentBid, createdAt: Date.now() };
      market.ledger[ledgerId] = entry; market.userLedger = market.userLedger || {};
      for (const owner of [winnerId, auction.sellerId]) { market.userLedger[owner] = market.userLedger[owner] || {}; market.userLedger[owner][ledgerId] = entry; }
      notify(market, winnerId, "auction", "Вы выиграли аукцион", "Предмет добавлен в инвентарь.", { auctionId });
      notify(market, auction.sellerId, "auction", "Аукцион завершён", "Предмет продан.", { auctionId });
      auction.winnerId = winnerId;
    } else {
      market.inventory = market.inventory || {};
      market.inventory[auction.sellerId] = market.inventory[auction.sellerId] || {};
      market.inventory[auction.sellerId][auction.itemId] = { ...auction.item, acquiredAt: Date.now() };
      notify(market, auction.sellerId, "auction", "Аукцион завершён", "Ставок не было, предмет возвращён.", { auctionId });
    }
    auction.status = "completed";
    auction.completedAt = Date.now();
    return market;
  });
  failIfAborted(result, "Аукцион ещё идёт или уже закрыт.");
  return { success: true };
});
exports.settleExpiredAuctions = require("firebase-functions/v2/scheduler").onSchedule("every 1 minutes", async () => {
  await db.ref(ROOT).transaction((market) => {
    if (!market || !market.auctions) return;
    let changed = false;
    for (const auction of Object.values(market.auctions)) {
      if (!auction || auction.status !== "active" || Date.now() < auction.endAt) continue;
      const winnerId = auction.highestBidderId;
      if (winnerId) {
        const seller = market.users && market.users[auction.sellerId];
        if (!seller || !seller.private || !Number.isSafeInteger(Number(seller.private.vcoinBalance || 0) + Number(auction.currentBid || 0))) continue;
        seller.private.vcoinBalance = Number(seller.private.vcoinBalance || 0) + Number(auction.currentBid || 0);
        market.inventory = market.inventory || {};
        market.inventory[winnerId] = market.inventory[winnerId] || {};
        market.inventory[winnerId][auction.itemId] = { ...auction.item, acquiredAt: Date.now(), sourceAuction: auction.id || null };
        market.ledger = market.ledger || {};
        const ledgerId = crypto.randomUUID(), entry = { type: "auction_sale", buyerId: winnerId, sellerId: auction.sellerId, auctionId: auction.id || null, amount: auction.currentBid, createdAt: Date.now() };
        market.ledger[ledgerId] = entry; market.userLedger = market.userLedger || {};
        for (const owner of [winnerId, auction.sellerId]) { market.userLedger[owner] = market.userLedger[owner] || {}; market.userLedger[owner][ledgerId] = entry; }
        notify(market, winnerId, "auction", "Вы выиграли аукцион", "Предмет добавлен в инвентарь.");
        notify(market, auction.sellerId, "auction", "Аукцион завершён", "Предмет продан.");
        auction.winnerId = winnerId;
      } else {
        market.inventory = market.inventory || {};
        market.inventory[auction.sellerId] = market.inventory[auction.sellerId] || {};
        market.inventory[auction.sellerId][auction.itemId] = { ...auction.item, acquiredAt: Date.now() };
        notify(market, auction.sellerId, "auction", "Аукцион завершён", "Ставок не было, предмет возвращён.");
      }
      auction.status = "completed"; auction.completedAt = Date.now(); changed = true;
    }
    return changed ? market : undefined;
  });
});
exports.createOffer = onCall(async (request) => {
  const uid = requireUser(request);
  const listingId = request.data && request.data.listingId;
  const amount = positiveInt(request.data && request.data.amount, "Предложение");
  if (!validId(listingId) || amount > 1000000000) throw new HttpsError("invalid-argument", "Некорректное предложение.");
  const offerId = crypto.randomUUID();
  const result = await db.ref(ROOT).transaction((market) => {
    const listing = market && market.listings && market.listings[listingId];
    if (!listing || listing.status !== "active" || listing.sellerId === uid) return;
    market.offers = market.offers || {};
    const offer = { listingId, buyerId: uid, sellerId: listing.sellerId, amount, status: "pending", createdAt: Date.now() };
    market.offers[offerId] = offer;
    market.userOffers = market.userOffers || {}; market.userOffers[listing.sellerId] = market.userOffers[listing.sellerId] || {}; market.userOffers[listing.sellerId][offerId] = offer;
    market.userOffers[uid] = market.userOffers[uid] || {}; market.userOffers[uid][offerId] = offer;
    notify(market, listing.sellerId, "offer", "Новое предложение цены", "Покупатель предложил свою цену.", { offerId, listingId, amount });
    return market;
  });
  failIfAborted(result, "Нельзя предложить цену для этого лота.");
  return { offerId };
});
exports.respondOffer = onCall(async (request) => {
  const uid = requireUser(request);
  const offerId = request.data && request.data.offerId;
  const accept = request.data && request.data.accept === true;
  if (!validId(offerId)) throw new HttpsError("invalid-argument", "Некорректное предложение.");
  const result = await db.ref(ROOT).transaction((market) => {
    const offer = market && market.offers && market.offers[offerId];
    const listing = offer && market.listings && market.listings[offer.listingId];
    if (!offer || offer.sellerId !== uid || offer.status !== "pending" || !listing || listing.status !== "active") return;
    offer.status = accept ? "accepted" : "declined";
    offer.respondedAt = Date.now();
    if (market.userOffers && market.userOffers[uid] && market.userOffers[uid][offerId]) market.userOffers[uid][offerId] = { ...offer };
    market.userOffers = market.userOffers || {}; market.userOffers[offer.buyerId] = market.userOffers[offer.buyerId] || {}; market.userOffers[offer.buyerId][offerId] = { ...offer };
    notify(market, offer.buyerId, "offer", accept ? "Предложение принято" : "Предложение отклонено", "Ответ продавца получен.", { offerId });
    return market;
  });
  failIfAborted(result, "Предложение уже обработано или недоступно.");
  return { success: true };
});
exports.buyAcceptedOffer = onCall(async (request) => {
  const uid = requireUser(request);
  const offerId = request.data && request.data.offerId;
  if (!validId(offerId)) throw new HttpsError("invalid-argument", "Некорректное предложение.");
  const result = await db.ref(ROOT).transaction((market) => {
    const offer = market && market.offers && market.offers[offerId];
    const listing = offer && market.listings && market.listings[offer.listingId];
    if (!offer || offer.buyerId !== uid || offer.status !== "accepted" || !listing || listing.status !== "active") return;
    const buyer = market.users && market.users[uid], seller = market.users && market.users[offer.sellerId];
    if (!buyer || !seller || !buyer.private || !seller.private) return;
    const price = Number(offer.amount), balance = Number(buyer.private.vcoinBalance || 0), sellerBalance = Number(seller.private.vcoinBalance || 0);
    if (!Number.isSafeInteger(price) || balance < price || !Number.isSafeInteger(sellerBalance + price)) return;
    buyer.private.vcoinBalance = balance - price;
    seller.private.vcoinBalance = sellerBalance + price;
    market.inventory = market.inventory || {}; market.inventory[uid] = market.inventory[uid] || {};
    market.inventory[uid][listing.itemId] = { name: listing.name, icon: listing.icon, rarity: listing.rarity, acquiredAt: Date.now(), sourceListing: offer.listingId };
    listing.status = "sold"; listing.buyerId = uid; listing.soldAt = Date.now();
    offer.status = "completed"; offer.completedAt = Date.now();
    if (market.userOffers && market.userOffers[offer.sellerId] && market.userOffers[offer.sellerId][offerId]) market.userOffers[offer.sellerId][offerId] = { ...offer };
    if (market.userOffers && market.userOffers[uid] && market.userOffers[uid][offerId]) market.userOffers[uid][offerId] = { ...offer };
    market.ledger = market.ledger || {};
    const ledgerId = crypto.randomUUID();
    const entry = { type: "offer_purchase", buyerId: uid, sellerId: offer.sellerId, listingId: offer.listingId, amount: price, createdAt: Date.now() };
    market.ledger[ledgerId] = entry; market.userLedger = market.userLedger || {};
    for (const owner of [uid, offer.sellerId]) { market.userLedger[owner] = market.userLedger[owner] || {}; market.userLedger[owner][ledgerId] = entry; }
    notify(market, offer.sellerId, "sale", "Продажа завершена", "Предмет куплен по предложенной цене.");
    notify(market, uid, "purchase", "Покупка завершена", "Предмет добавлен в инвентарь.");
    return market;
  });
  failIfAborted(result, "Покупка по предложению невозможна: проверьте баланс и статус.");
  return { success: true };
});
exports.createReview = onCall(async (request) => {
  const uid = requireUser(request);
  const ledgerId = request.data && request.data.ledgerId;
  const rating = Number(request.data && request.data.rating);
  const comment = cleanText(request.data && request.data.comment, 280);
  if (!validId(ledgerId) || !Number.isInteger(rating) || rating < 1 || rating > 5) throw new HttpsError("invalid-argument", "Оценка должна быть от 1 до 5.");
  const reviewId = crypto.randomUUID();
  const result = await db.ref(ROOT).transaction((market) => {
    const ledger = market && market.ledger && market.ledger[ledgerId];
    if (!ledger || ledger.buyerId !== uid || !ledger.sellerId || ledger.sellerId === uid || !["purchase","offer_purchase","auction_sale"].includes(ledger.type)) return;
    market.reviews = market.reviews || {};
    if (Object.values(market.reviews).some(r => r && r.ledgerId === ledgerId)) return;
    const sellerPublic = market.users && market.users[ledger.sellerId] && market.users[ledger.sellerId].public;
    market.reviews[reviewId] = { ledgerId, buyerId: uid, sellerId: ledger.sellerId, sellerName: cleanText(sellerPublic && sellerPublic.displayName, 24) || "Collector", rating, comment, createdAt: Date.now() };
    const seller = market.users && market.users[ledger.sellerId] && market.users[ledger.sellerId].public;
    if (seller) {
      const count = Number(seller.reviewCount || 0), average = Number(seller.reputation || 0);
      seller.reputation = Number(((average * count + rating) / (count + 1)).toFixed(2));
      seller.reviewCount = count + 1;
      market.publicUsers = market.publicUsers || {}; market.publicUsers[ledger.sellerId] = { ...seller };
    }
    notify(market, ledger.sellerId, "review", "Новый отзыв", "Покупатель оставил отзыв о сделке.");
    return market;
  });
  failIfAborted(result, "Отзыв возможен только один раз после завершённой покупки.");
  return { success: true, reviewId };
});
exports.markNotificationsRead = onCall(async (request) => {
  const uid = requireUser(request);
  const ids = request.data && request.data.notificationIds;
  if (!Array.isArray(ids) || ids.length > 100 || ids.some(id => !validId(id))) throw new HttpsError("invalid-argument", "Некорректный список уведомлений.");
  const result = await db.ref(ROOT).transaction((market) => {
    if (!market || !market.notifications || !market.notifications[uid]) return;
    for (const id of ids) if (market.notifications[uid][id]) market.notifications[uid][id].read = true;
    return market;
  });
  return { success: true };
});


exports.toggleWishlist = onCall(async (request) => {
  const uid = requireUser(request);
  const listingId = request.data && request.data.listingId;
  if (!validId(listingId)) throw new HttpsError("invalid-argument", "Некорректный лот.");
  const result = await db.ref(ROOT).transaction((market) => {
    const listing = market && market.listings && market.listings[listingId];
    if (!listing) return;
    market.wishlists = market.wishlists || {}; market.wishlists[uid] = market.wishlists[uid] || {};
    if (market.wishlists[uid][listingId]) delete market.wishlists[uid][listingId];
    else market.wishlists[uid][listingId] = { listingId, name: listing.name, icon: listing.icon, price: listing.price, sellerName: listing.sellerName || "Collector", createdAt: Date.now() };
    return market;
  });
  failIfAborted(result, "Лот не найден.");
  return { saved: !!(result.snapshot.val().wishlists && result.snapshot.val().wishlists[uid] && result.snapshot.val().wishlists[uid][listingId]) };
});


exports.settleExpiredTrades = require("firebase-functions/v2/scheduler").onSchedule("every 1 minutes", async () => {
  await db.ref(ROOT).transaction((market) => {
    if (!market || !market.trades) return;
    let changed = false;
    for (const [tradeId, trade] of Object.entries(market.trades)) {
      if (!trade || trade.status !== "countdown" || Date.now() - Number(trade.countdownStartedAt || 0) < 3000 ||
          trade.countdownVersion !== trade.version) continue;
      const ids = Object.keys(trade.participants || {});
      if (ids.length !== 2 || !ids.every(id => trade.accepted && trade.accepted[id] === true)) continue;
      const [a,b] = ids, aItems = trade.offers[a] || [], bItems = trade.offers[b] || [];
      if (!market.inventory || !market.inventory[a] || !market.inventory[b] ||
          !aItems.every(id => market.inventory[a][id] && market.inventory[a][id].reservedBy === tradeId) ||
          !bItems.every(id => market.inventory[b][id] && market.inventory[b][id].reservedBy === tradeId)) {
        for (const owner of ids) for (const itemId of (trade.offers[owner] || [])) {
          const item = market.inventory && market.inventory[owner] && market.inventory[owner][itemId];
          if (item && item.reservedBy === tradeId) delete item.reservedBy;
        }
        trade.status = "cancelled"; trade.cancelledAt = Date.now(); trade.cancelReason = "validation";
        changed = true; continue;
      }
      const movingA = aItems.map(id => ({ id, item: market.inventory[a][id] }));
      const movingB = bItems.map(id => ({ id, item: market.inventory[b][id] }));
      for (const x of movingA) delete market.inventory[a][x.id];
      for (const x of movingB) delete market.inventory[b][x.id];
      for (const x of movingA) { delete x.item.reservedBy; market.inventory[b][x.id] = x.item; }
      for (const x of movingB) { delete x.item.reservedBy; market.inventory[a][x.id] = x.item; }
      trade.status = "completed"; trade.completedAt = Date.now();
      const ledgerId = crypto.randomUUID(), entry = { type: "trade", buyerId: a, sellerId: b, amount: 0, tradeId, createdAt: Date.now() };
      market.ledger = market.ledger || {}; market.ledger[ledgerId] = entry; market.userLedger = market.userLedger || {};
      for (const owner of [a,b]) {
        market.userLedger[owner] = market.userLedger[owner] || {}; market.userLedger[owner][ledgerId] = entry;
        if (market.users && market.users[owner] && market.users[owner].public) {
          market.users[owner].public.completedTrades = Number(market.users[owner].public.completedTrades || 0) + 1;
          market.publicUsers = market.publicUsers || {}; market.publicUsers[owner] = { ...market.users[owner].public };
        }
        notify(market, owner, "trade", "Трейд завершён", "Предметы обменены.", { tradeId });
      }
      changed = true;
    }
    return changed ? market : undefined;
  });
});
