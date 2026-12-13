# ToastBridge

ToastBridge is the server-side publication bridge for Toast Pack Manager. It keeps GitHub credentials and the GitHub App private key out of Toast Flipper and performs all publication ownership checks on the server.

## Routes

- `GET /marketplace` returns the official catalog.
- `GET /publish/mine` returns publications owned by the verified Steam identity supplied in `x-toast-credentials`.
- `POST /publish` validates and publishes a new `.toast` archive.
- `PUT /publish/:packageId` validates and updates an owned publication.
- `DELETE /publish/:packageId` retracts an owned publication from the catalog.

The archive is validated server-side. The manifest must contain a safe package ID and semantic version. Mod packages must contain `Mod/main.js`; texture packages must contain files below `Textures/`. Unknown mod classifications remain restricted by Fair Play in the game client.

## Deployment

Deploy `worker.js` with Wrangler or the Cloudflare dashboard. Configure these values as protected deployment variables/secrets:

- Preferred for a quick deployment: `GITHUB_TOKEN` as a Cloudflare secret, using a fine-grained GitHub token limited to this repository with Contents read/write.
- Or use the GitHub App pair: `GITHUB_APP_ID`, `GITHUB_INSTALLATION_ID`, and `GITHUB_APP_PRIVATE_KEY` (secret; never commit it). The Worker uses `GITHUB_TOKEN` when present and otherwise uses the App flow.
- `IDENTITY_VERIFY_URL` — normally `https://api.lonosgames.com/account/me`; it receives the existing `{ playerId, token }` credentials and must return the account identity. The Worker accepts either `{ playerId, name }` or `{ platform: "steam", steamId: "steam:...", name: "..." }`.
- `ALLOWED_ORIGINS` — the exact renderer origin(s) allowed to call the Worker.

The GitHub App installation should have repository Contents read/write and Metadata read permission only for this repository. Do not use a personal access token in the game or Worker configuration.

The identity verifier must validate the existing Toast Flipper session/token with the authoritative Toast Flipper account service. The Steam ID received from the client is never treated as authoritative by ToastBridge.

Before enabling publishing in the game, set the renderer's ToastBridge endpoint to the deployed Worker URL. If the endpoint is absent, the game keeps publication actions disabled and does not simulate uploads.
