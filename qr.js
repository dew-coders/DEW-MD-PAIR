const express = require('express');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
let router = express.Router();
const pino = require("pino");
const {
    default: makeWASocket,
    useMultiFileAuthState,
    delay,
    makeCacheableSignalKeyStore,
} = require("@whiskeysockets/baileys");
const sessionStore = require('./lib/session-store');

function removeFile(FilePath) {
    if (!fs.existsSync(FilePath)) return false;
    fs.rmSync(FilePath, { recursive: true, force: true });
}

async function persistSession(id, tempDir) {
    let snapshot = null;
    for (let attempt = 0; attempt < 4 && !snapshot; attempt++) {
        snapshot = await sessionStore.readAuthSnapshot(tempDir);
        if (!snapshot) await delay(1000);
    }
    if (!snapshot) throw new Error('Auth files are not ready yet');

    const meta = sessionStore.readCredsMeta(tempDir);

    await sessionStore.saveSession({
        sessionId: id,
        files: snapshot.files,
        fileCount: snapshot.fileCount,
        bytes: snapshot.bytes,
        hash: snapshot.hash,
        account: meta.account,
        jid: meta.jid,
        lid: meta.lid,
        name: meta.name,
        status: 'paired'
    });

    return meta.account;
}

router.get('/', async (req, res) => {
    const id = sessionStore.generateSessionId();
    let finished = false;
    let pairTimeout = null;

    async function DEW_MD_QR_SESSION() {
        const tempDir = path.join(__dirname, 'temp', id);
        const { state, saveCreds } = await useMultiFileAuthState(tempDir);

        try {
            let sock = makeWASocket({
                auth: state,
                printQRInTerminal: false,
                logger: pino({ level: "silent" }),
                browser: ['Ubuntu', 'Chrome', '20.00.1']
            });

            // Do not keep an abandoned QR socket open forever.
            pairTimeout = setTimeout(() => {
                if (finished) return;
                finished = true;
                console.warn('[qr] QR pairing timed out, closing socket');
                try { sock.ws.close(); } catch (_) { }
                removeFile(tempDir);
            }, 15 * 60 * 1000);
            pairTimeout.unref?.();

            sock.ev.on('creds.update', saveCreds);
            sock.ev.on("connection.update", async (s) => {
                const { connection, lastDisconnect, qr } = s;

                if (qr && !res.writableEnded) {
                    res.setHeader('Content-Type', 'image/png');
                    res.setHeader('Cache-Control', 'no-store');
                    await res.end(await QRCode.toBuffer(qr));
                }

                if (connection == "open") {
                    finished = true;
                    clearTimeout(pairTimeout);
                    await delay(5000);

                    try {
                        const credsData = fs.readFileSync(path.join(tempDir, 'creds.json'), 'utf8');

                        let sessionValue;
                        try {
                            const account = await persistSession(id, tempDir);
                            sessionValue = 'DEW-MD~' + id;
                            console.log(`[qr] Session ${id} saved to MongoDB for ${account || 'unknown'}`);
                        } catch (dbError) {
                            console.warn(`[qr] MongoDB save failed, sending inline session: ${dbError.message}`);
                            sessionValue = 'DEW-MD~' + Buffer.from(credsData).toString('base64');
                        }

                        const code = await sock.sendMessage(sock.user.id, { text: sessionValue });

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
                            text: cap,
                            contextInfo: {
                                externalAdReply: {
                                    title: "DEW MD",
                                    thumbnailUrl: "https://i.ibb.co/Ndgc0qdm/DEW-MD-V6.jpg",
                                    sourceUrl: "https://whatsapp.com/channel/0029Vb7NcUw2phHR4mDZJ51g",
                                    mediaType: 2,
                                    renderLargerThumbnail: true,
                                    showAdAttribution: true,
                                },
                            },
                        }, { quoted: code });

                        console.log(`👤 ${sock.user.id} Connected ✅ Session saved`);
                    } catch (error) {
                        console.error('[qr] Session save failed:', error.message);
                        try {
                            await sock.sendMessage(sock.user.id, {
                                text: '❌ Session could not be saved. Please scan again.'
                            });
                        } catch (_) { }
                    } finally {
                        clearTimeout(pairTimeout);
                        await delay(10);
                        try { await sock.ws.close(); } catch (_) { }
                        removeFile(tempDir);
                    }
                } else if (!finished && connection === "close" && lastDisconnect && lastDisconnect.error && lastDisconnect.error.output.statusCode != 401) {
                    clearTimeout(pairTimeout);
                    await delay(10);
                    DEW_MD_QR_SESSION();
                }
            });
        } catch (err) {
            console.log("service restarted", err);
            clearTimeout(pairTimeout);
            removeFile(tempDir);
            if (!res.headersSent) {
                await res.send({ code: "❗ Service Unavailable" });
            }
        }
    }

    await DEW_MD_QR_SESSION();
});

module.exports = router;
