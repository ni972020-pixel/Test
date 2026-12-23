# WIYOU SOCIAL

Responsive social network + messenger prototype connected to Firebase.

## Stack
- Vanilla HTML/CSS/JavaScript
- Firebase Authentication (email/password)
- Firebase Realtime Database
- Firebase Storage

## Setup
1. Open Firebase Console for project `server-c8750`.
2. Enable **Authentication → Email/Password**.
3. Create/enable **Realtime Database** in the project.
4. Enable **Storage** if you want photo/video uploads.
5. Publish the contents of `database.rules.json` in Realtime Database → Rules.
6. Publish `storage.rules` in Storage → Rules.
7. Enable GitHub Pages or connect this repository to Vercel.

Firebase web config is a public client configuration, not an admin secret. Never put service-account keys or private credentials in this repository.

## Current prototype features
- Email/password registration and login
- Unique username reservation
- Profile name, bio, avatar URL, private-profile setting
- Feed, text posts, image/video uploads, likes, comments, reposts
- User search, follows, friend requests and acceptance
- Direct text chats with membership-based database rules
- Notifications area and responsive mobile layout

## Important beta limitations
This is an initial functional prototype, not a production-ready social platform. It does not yet include channel creation, group chat UI, voice messages, full private-profile request enforcement on all queries, moderation dashboards, abuse reporting, rate limits, email verification, or hardened transactional username reservation. Private-profile visibility is currently a UI setting and must not be treated as a complete privacy boundary. The included database rules are a starting point and must be tested in Firebase Emulator before real users are invited.
