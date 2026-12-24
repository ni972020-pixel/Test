# WIYOU MARKET — Firebase backend

This folder contains the market-specific Realtime Database security rules. The Cloud Functions source is in ../functions.

## Included server operations

- `createProfile`: creates a profile with **0 VCoin**; there is no starter balance.
- `createListing`: removes an unreserved item from the seller inventory and publishes it as a listing in one server transaction.
- `buyListing`: transfers VCoin and the collectible in one server-side Realtime Database transaction.
- `createTrade`, `updateTradeOffer`, `acceptTrade`, `cancelTrade`: two-sided trade workflow. Offered items are reserved, both participants must accept, and the server waits three seconds before rechecking the same trade version and atomically transferring both sides.

The browser must never write wallet balances, inventory ownership, listing status, trade acceptance, or the transaction ledger directly. Call the callable Cloud Functions instead.

## Firebase Console prerequisites

1. Confirm the existing Firebase project is the intended project.
2. Enable **Authentication → Sign-in method → Email/Password** (or another sign-in method you choose).
3. Confirm the Realtime Database instance is active.
4. Deploy the database rules and Cloud Functions from the repository root with Firebase CLI:
   - `firebase deploy --only database`
   - `firebase deploy --only functions:wiyou-market`

Cloud Functions deployment may require the Blaze billing plan and a linked billing account. Do not enable billing without the account owner's approval. GitHub Pages only hosts the static frontend; it does not deploy Firebase backend code.

## Data layout

- `market/users/{uid}/public`: display name and public reputation.
- `market/users/{uid}/private/vcoinBalance`: private VCoin balance.
- `market/inventory/{uid}/{itemId}`: items owned by a user.
- `market/listings/{listingId}`: active and completed listings.
- `market/trades/{tradeId}`: participants, offers, acceptances, version and status.
- `market/ledger/{entryId}`: server-generated transaction records.

## Important status

The code is a backend implementation draft committed to GitHub. It is **not deployed** to Firebase yet, and no claim is made that authentication or server operations are live. Before launch, run Firebase Emulator tests, add rate limits/abuse controls, and verify all flows with two separate test accounts.
