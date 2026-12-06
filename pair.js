const express = require('express');
const fs = require('fs');
const path = require('path');
const router = express.Router();
const pino = require('pino');
const logger = pino({ level: 'silent' });
const {
    makeWASocket,
    useMultiFileAuthState,
    delay,
    makeCacheableSignalKeyStore,
    fetchLatestBaileysVersion,
} = require('@whiskeysockets/baileys');
const sessionStore = require('./lib/session-store');

function removeFile(filePath) {
    if (!fs.existsSync(filePath)) return false;
    fs.rmSync(filePath, { recursive: true, force: true });
}

async function persistSession(id, num, tempDir) {
    let snapshot = null;
    for (let attempt = 0; attempt < 4 && !snapshot; attempt++) {
        snapshot = await sessionStore.readAuthSnapshot(tempDir);
        if (!snapshot) await delay(1000);
    }
    if (!snapshot) throw new Error('Auth files are not ready yet');

    const meta = sessionStore.readCredsMeta(tempDir);
    const account = meta.account || String(num).replace(/[^0-9]/g, '');

    await sessionStore.saveSession({
        sessionId: id,
        files: snapshot.files,
        fileCount: snapshot.fileCount,
        bytes: snapshot.bytes,
        hash: snapshot.hash,
        account,
        jid: meta.jid,
        lid: meta.lid,
        name: meta.name,
        status: 'paired'
    });

    return account;
}

async function pair(id, num, res) {
    const { state, saveCreds } = await useMultiFileAuthState(path.join(__dirname, 'temp', id));
    const { version } = await fetchLatestBaileysVersion();
    let finished = false;
    let pairTimeout = null;

    try {
        const sock = makeWASocket({
            auth: {
                creds: state.creds,
                keys: makeCacheableSignalKeyStore(state.keys, logger),
            },
            printQRInTerminal: false,
            generateHighQualityLinkPreview: true,
            logger: logger,
            syncFullHistory: false
        });

        // Abandoned pairing attempts must not keep a socket open forever.
        pairTimeout = setTimeout(() => {
            if (finished) return;
            finished = true;
            console.warn('[pair] Pairing timed out, closing socket');
            try { sock.ws.close(); } catch (_) { }
            removeFile(path.join(__dirname, 'temp', id));
        }, 15 * 60 * 1000);
        pairTimeout.unref?.();

        if (!sock.authState.creds.registered) {
            await delay(1500);
            num = num.replace(/[^0-9]/g, '');
            const code = await sock.requestPairingCode(num, 'DEWMDOFC');
            if (!res.headersSent) {
                res.send({ code });
            }
        }

        sock.ev.on('creds.update', saveCreds);
        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect } = update;

            if (connection === 'open') {
                finished = true;
                clearTimeout(pairTimeout);
                await delay(5000);

                const tempDir = path.join(__dirname, 'temp', id);
                const credsFilePath = path.join(tempDir, 'creds.json');

                try {
                    const credsData = fs.readFileSync(credsFilePath, 'utf-8');

                    let sessionValue;
                    try {
                        const account = await persistSession(id, num, tempDir);
                        sessionValue = 'DEW-MD~' + id;
                        console.log(`[pair] Session ${id} saved to MongoDB for ${account}`);
                    } catch (dbError) {
                        // Never lose a pairing because the database is down.
                        console.warn(`[pair] MongoDB save failed, sending inline session: ${dbError.message}`);
                        sessionValue = 'DEW-MD~' + Buffer.from(credsData).toString('base64');
                    }

                    const codeMessage = await sock.sendMessage(sock.user.id, { text: sessionValue });

                    const cap = `
🔐 *DON'T SHARE THIS CODE!!*

Use this Session ID to create your own *DEW-MD* WhatsApp User Bot. 🤖

📂 *WEBSITE:*  
👉 https://bots.srihub.store/

🛠️ *To add your SESSION_ID:*  
1. Open the \`config.env\` file in your bot.  
2. Add this line:  
\`\`\`env
SESSION_ID=PASTE_YOUR_SESSION_ID_HERE
\`\`\`  
3. Save the file and restart the bot. ✅

💾 Your session is stored in the database and updates automatically.

⚠️ *NEVER SHARE YOUR SESSION ID WITH ANYONE!*
`;
                    await sock.sendMessage(sock.user.id, {
                        text: cap
                    }, { quoted: codeMessage });

                    console.log(`👤 ${sock.user.id} Connected ✅ Session saved`);
                } catch (error) {
                    console.error(`Error in connection update: ${error.message}`);
                    try {
                        const errorMessage = await sock.sendMessage(sock.user.id, { text: error.message });
                        await sock.sendMessage(sock.user.id, {
                            text: '❌ Session could not be saved. Please pair again.'
                        }, { quoted: errorMessage });
                    } catch (_) { }
                } finally {
                    clearTimeout(pairTimeout);
                    try { await sock.ws.close(); } catch (_) { }
                    removeFile(path.join(__dirname, 'temp', id));
                }
            } else if (!finished && connection === 'close' && lastDisconnect?.error?.output?.statusCode !== 401) {
                console.warn('Connection closed. Retrying...');
                clearTimeout(pairTimeout);
                await delay(10000);
                pair(id, num, res);
            }
        });
    } catch (error) {
        console.error(`Error in pair: ${error.message}`);
        clearTimeout(pairTimeout);
        removeFile(path.join(__dirname, 'temp', id));
        if (!res.headersSent) {
            res.send({ code: "❗ Service Unavailable" });
        }
    }
}

router.get('/', async (req, res) => {
    const id = sessionStore.generateSessionId();
    const num = req.query.number;
    if (!num) {
        return res.status(400).send({ error: 'Number is required' });
    }
    await pair(id, num, res);
});

module.exports = router;
