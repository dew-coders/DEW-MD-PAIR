# DEW-MD Pair Server

Hosted pairing service for DEW-MD. Users pair their WhatsApp number here and
receive a session ID that they paste into their own bot deployment.

## How it works

1. A user opens `/pair.html` (pairing code) or `/qr.html` (QR code).
2. The server creates a random session id and pairs the WhatsApp account.
3. Every Baileys auth file is saved to MongoDB in the `sessions` collection.
4. The user receives a short session ID in this format:

   ```
   DEW-MD~f94ce38c2ebeab9db396cbe5aa83aaea
   ```

5. The user puts that value in `SESSION_ID` on their own bot server. The bot
   loads the auth files from MongoDB and keeps them updated automatically.

One bot deployment = one WhatsApp account. The pair server is shared, but every
session is isolated by its own random id.

## MongoDB configuration

The connection string is read from `MONGODB_URI` (or `config.env`). If it is not
set, the default database in `lib/session-store.js` is used.

```env
MONGODB_URI=mongodb+srv://user:password@cluster.mongodb.net/DEW_MD
MONGODB_DB=DEW_MD
SESSION_COLLECTION=sessions
DB_CONNECT_TIMEOUT_MS=8000
```

`SESSION_COLLECTION` must be the same on the pair server and the bot.

## Session document

```json
{
  "sessionId": "f94ce38c2ebeab9db396cbe5aa83aaea",
  "account": "94701515609",
  "jid": "94701515609@s.whatsapp.net",
  "name": "Hansa Dewmina",
  "files": {
    "creds.json": "<base64>",
    "pre-key-1.json": "<base64>"
  },
  "fileCount": 42,
  "bytes": 123456,
  "hash": "sha256...",
  "status": "paired",
  "version": 1,
  "createdAt": "2026-12-05T10:00:00.000Z",
  "updatedAt": "2026-12-05T10:00:00.000Z"
}
```

The bot changes `status` to `connected` and bumps `version` whenever it writes
an updated session back.

## Run

```bash
npm install
npm start
```

The service listens on `PORT` (default `7860`).

## Notes

- The session id is the only secret. Anyone who has it can use the session, so
  it is never logged in full and is only sent to the paired account itself.
- If MongoDB is temporarily unavailable, pairing still completes and the user
  receives the legacy inline session instead of a database id.
- Old `sessions.json` files are no longer used; MongoDB is the source of truth.
