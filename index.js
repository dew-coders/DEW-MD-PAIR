const express = require('express');
const fs = require('fs');
const path = require('path');
const app = express();
__path = process.cwd()
const bodyParser = require("body-parser");
const PORT = process.env.PORT || 7860;
let server = require('./qr'),
    code = require('./pair');
require('events').EventEmitter.defaultMaxListeners = 500;

// Allow the DEW-MD web frontend (or any host) to call this API from a browser.
app.use((req, res, next) => {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Max-Age', '86400');
    if (req.method === 'OPTIONS') {
        return res.sendStatus(204);
    }
    next();
});

// Pairing folders are removed after a successful pair. This clears folders left
// behind by a crashed or abandoned request so a busy server does not fill disk.
const TEMP_DIR = path.join(__dirname, 'temp');
const TEMP_MAX_AGE_MS = 60 * 60 * 1000;

function cleanupTempDirs() {
    if (!fs.existsSync(TEMP_DIR)) return;

    for (const name of fs.readdirSync(TEMP_DIR)) {
        const dir = path.join(TEMP_DIR, name);
        try {
            const stat = fs.statSync(dir);
            if (Date.now() - stat.mtimeMs > TEMP_MAX_AGE_MS) {
                fs.rmSync(dir, { recursive: true, force: true });
            }
        } catch (_) { }
    }
}

cleanupTempDirs();
const tempCleanupTimer = setInterval(cleanupTempDirs, 15 * 60 * 1000);
tempCleanupTimer.unref?.();

app.use((req, res, next) => {
    console.log(`📥 ${req.method} ${req.url} - ${new Date().toISOString()}`);
    if (req.query.number) {
        console.log(`   📱 Number: ${req.query.number}`);
    }
    next();
});

// Serve frontend static files
app.use(express.static(__dirname + '/frontend'));

app.use('/server', server);
app.use('/qr', server);
app.use('/code', code);
app.use(bodyParser.json());
app.use(bodyParser.urlencoded({ extended: true }));
app.listen(PORT, () => {
    console.log(`
 Server running on http://localhost:` + PORT)
})

module.exports = app
