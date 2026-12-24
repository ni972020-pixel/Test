# WIYOU AFTER

WIYOU AFTER is an early browser-based 3D open-world survival exploration prototype.

## Included in this prototype
- Three.js 3D third-person world with a procedurally arranged 4 km × 4 km region.
- Ruined buildings, roads, forest areas, a lake, vehicles, radio tower, gas station, warehouse and searchable supply caches.
- Keyboard controls (WASD, Shift, E) and touch controls.
- HUD with condition, stamina, water, food and collected resources.
- Searchable caches, simple crafting, shelter upgrades, region map and minimap.
- Firebase anonymous sign-in and live player presence/positions, when Anonymous Authentication is enabled and the database rules below are published.

## Open in GitHub Pages
After GitHub Pages is enabled with **Source: GitHub Actions**, the game will be available at:

`https://ni972020-pixel.github.io/Test/wiyou-after/`

The repository workflow also keeps WIYOU Universe at `/wiyou-universe/`.

## Firebase setup status
The page uses the existing Firebase project `server-c8750`. The Firebase web config is public client configuration, not an admin credential. For online presence:
1. Enable **Authentication → Sign-in method → Anonymous** in Firebase Console.
2. Publish the updated root `database.rules.json` rules from this repository in Realtime Database → Rules.

The rules add a dedicated `afterWorld` branch. Player records can only be written by their own authenticated UID; loot-claim records are likewise scoped to the claiming UID.

## Current prototype limitations
- The environment and map are client-generated; this is not yet a streamed MMO world with server-authoritative physics.
- Player positions are synchronized through Realtime Database and are suitable for a small prototype, not high-frequency competitive gameplay.
- Character progression and inventory are currently local to the browser. Shared persistent inventory, world-state authority, anti-cheat validation, chunk streaming, audio, detailed character models and production-grade multiplayer infrastructure are future development tasks.
- Three.js and Firebase SDKs load from public CDNs, so an internet connection is required.

This is a fictional entertainment prototype. No real-world survival or combat training is provided.
