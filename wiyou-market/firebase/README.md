# WIYOU MARKET — Firebase backend

The static client lives in `../index.html`. Trusted operations live in `../functions/index.js`. VCoin and collectibles are virtual in-app items only; they have no cash value and cannot be withdrawn.

## Implemented callable operations

- Accounts: `createProfile` (new profiles start at **0 VCoin**) and `updateProfile`.
- Marketplace: `createListing`, `buyListing`.
- Price offers: `createOffer`, `respondOffer`, `buyAcceptedOffer`.
- Trades: `createTrade`, `updateTradeOffer`, `acceptTrade`, `unacceptTrade`, `cancelTrade`, `finalizeTrade`. Items are reserved; both users accept; after three seconds the server validates and transfers both sides atomically. A scheduled fallback completes a valid countdown if both browsers close.
- Auctions: `createAuction`, `placeBid`, `closeAuction`. Bids escrow VCoin; a higher bid refunds the previous leader. Scheduled settlement closes expired auctions.
- Daily rewards: `claimDailyItem` and `claimDailyCoins` (10 virtual VCoin once per UTC day).
- Reputation: `createReview` accepts one review per completed purchase/auction ledger entry and updates seller reputation.
- User data: `toggleWishlist`, `markNotificationsRead`.

The browser does not write wallet balances, inventory ownership, listing/auction status, trade acceptance, offers, reviews, notifications, or transaction history directly. Those mutations are performed by callable Cloud Functions.

## Data layout

- `market/users/{uid}/public`: display name, reputation and completed trades.
- `market/users/{uid}/private/vcoinBalance`: private VCoin balance.
- `market/publicUsers/{uid}`: read-only public seller profile.
- `market/inventory/{uid}/{itemId}`: items owned by a user.
- `market/listings/{listingId}`, `market/auctions/{auctionId}`: marketplace listings and auctions.
- `market/trades/{tradeId}`: participant-scoped trade state.
- `market/offers/{offerId}`, `market/userOffers/{uid}/{offerId}`: price offers and private inbox copies.
- `market/ledger/{entryId}`, `market/userLedger/{uid}/{entryId}`: central and per-user transaction history.
- `market/reviews/{reviewId}`: completed-purchase reviews.
- `market/notifications/{uid}/{notificationId}`: private notifications.
- `market/wishlists/{uid}`, `market/dailyClaims/{uid}`, `market/dailyCoinClaims/{uid}`: private user data.

## Firebase Console prerequisites

1. Confirm that the existing Firebase project is the intended project.
2. Enable **Authentication → Sign-in method → Email/Password**.
3. Confirm that the Realtime Database instance is active.
4. From the repository root, deploy:
   - `firebase deploy --only database`
   - `firebase deploy --only functions:wiyou-market`

Cloud Functions and scheduled functions may require the Blaze billing plan and a linked billing account. Scheduled auction/trade settlement uses Cloud Scheduler and may incur Google Cloud charges. Do not enable billing or deploy paid infrastructure without the account owner's approval.

GitHub Pages hosts only the static frontend; it does not deploy Firebase rules or Cloud Functions.

## Verification and launch status

The frontend and Functions source have been syntax-checked, and the database rules have been parsed as JSON. This is not an end-to-end Firebase test. The backend has **not** been deployed or verified against live Firebase accounts in this session. Before public launch, deploy the rules/functions, run Emulator Suite tests, test with two separate accounts, add operational monitoring/rate limits, and verify scheduler execution and billing.
