// Server Resilience Guards (Never let an external socket drop kill the church broadcast)
process.on('uncaughtException', (err) => {
    console.error('[Server Guard] Caught Uncaught Exception:', err.message);
});
process.on('unhandledRejection', (reason, promise) => {
    console.error('[Server Guard] Caught Unhandled Rejection:', reason);
});

﻿const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const express = require('express');
const { WebSocketServer, WebSocket } = require('ws');
const selfsigned = require('selfsigned');
const qrcode = require('qrcode');
const os = require('os');
const multer = require('multer');

// Initialize Express App
const app = express();
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// Smart Local LAN IP & Network Interface Detection
let selectedInterfaceName = null;

function getAvailableNetworkInterfaces() {
    const interfaces = os.networkInterfaces();
    const result = [];
    const virtualKeywords = ['virtual', 'vbox', 'vmnet', 'vethernet', 'wsl', 'docker', 'hyper-v', 'tailscale', 'zerotier', 'hamachi', 'loopback', 'teredo', 'npcap', 'hotspotshield', 'wintun', 'wireguard', 'nordlynx', 'openvpn'];

    for (const name of Object.keys(interfaces)) {
        for (const iface of interfaces[name]) {
            if (iface.family === 'IPv4' && !iface.internal) {
                const lowerName = name.toLowerCase();
                const isVirtual = virtualKeywords.some(kw => lowerName.includes(kw));
                const isWireless = lowerName.includes('wi-fi') || lowerName.includes('wireless') || lowerName.includes('wlan') || lowerName.includes('802.11');
                const isEthernet = lowerName.includes('ethernet') || lowerName.includes('lan') || lowerName.includes('eth');

                result.push({
                    name,
                    address: iface.address,
                    isVirtual,
                    isWireless,
                    isEthernet,
                    displayName: `${name} (${iface.address})${isWireless ? ' [Wi-Fi]' : (isVirtual ? ' [Virtual]' : '')}`,
                    priority: isWireless ? 1 : (isEthernet && !isVirtual ? 2 : (isVirtual ? 9 : 3))
                });
            }
        }
    }

    result.sort((a, b) => a.priority - b.priority);
    return result;
}

function getLocalIP(requestedIp = null) {
    const available = getAvailableNetworkInterfaces();
    if (requestedIp) {
        const found = available.find(i => i.address === requestedIp || i.name === requestedIp);
        if (found) return found.address;
    }
    if (selectedInterfaceName) {
        const found = available.find(i => i.address === selectedInterfaceName || i.name === selectedInterfaceName);
        if (found) return found.address;
    }
    return available.length > 0 ? available[0].address : '127.0.0.1';
}

const LOCAL_IP = getLocalIP();
const HTTP_PORT = process.env.PORT ? parseInt(process.env.PORT, 10) : 3000;
const HTTPS_PORT = process.env.HTTPS_PORT ? parseInt(process.env.HTTPS_PORT, 10) : 3443;

// Ensure SSL Certificate exists for HTTPS
const certDir = path.join(__dirname, '.cert');
const certPath = path.join(certDir, 'cert.pem');
const keyPath = path.join(certDir, 'key.pem');

if (!fs.existsSync(certDir)) {
    fs.mkdirSync(certDir, { recursive: true });
}

let sslOptions;
if (fs.existsSync(certPath) && fs.existsSync(keyPath)) {
    sslOptions = {
        cert: fs.readFileSync(certPath),
        key: fs.readFileSync(keyPath)
    };
} else {
    console.log('[Victorious Hub] Generating self-signed SSL certificate for local HTTPS...');
    const attrs = [{ name: 'commonName', value: LOCAL_IP }];
    const pems = selfsigned.generate(attrs, {
        days: 3650,
        algorithm: 'sha256',
        keySize: 2048,
        extensions: [
            { name: 'basicConstraints', cA: true },
            { name: 'subjectAltName', altNames: [
                { type: 2, value: 'localhost' },
                { type: 7, ip: '127.0.0.1' },
                { type: 7, ip: LOCAL_IP }
            ]}
        ]
    });
    fs.writeFileSync(certPath, pems.cert);
    fs.writeFileSync(keyPath, pems.private);
    sslOptions = { cert: pems.cert, key: pems.private };
}

// Assets Directory for Church Fliers
const assetsDir = path.join(__dirname, 'public', 'assets');
if (!fs.existsSync(assetsDir)) fs.mkdirSync(assetsDir, { recursive: true });

const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, assetsDir),
    filename: (req, file, cb) => {
        const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
        try {
            const existing = fs.readdirSync(assetsDir).filter(f => f.startsWith('church_flier.'));
            existing.forEach(f => {
                try { fs.unlinkSync(path.join(assetsDir, f)); } catch (e) {}
            });
        } catch (e) {}
        cb(null, 'church_flier' + ext);
    }
});
const upload = multer({ storage });

// High-Resolution Church Service Photo Storage
const photosDir = path.join(__dirname, 'photos');
if (!fs.existsSync(photosDir)) fs.mkdirSync(photosDir, { recursive: true });
app.use('/photos', express.static(photosDir));

// High-Definition Church Sermon Highlights & Reels Storage
// 1. Saved directly inside vstreaming/clips/ (self-contained within application folder)
const ROOT_CLIPS_DIR = path.join(__dirname, 'clips');
if (!fs.existsSync(ROOT_CLIPS_DIR)) fs.mkdirSync(ROOT_CLIPS_DIR, { recursive: true });

// 2. Streamed over church Wi-Fi to mobile media teams
const PUBLIC_CLIPS_DIR = path.join(__dirname, 'public', 'clips');
if (!fs.existsSync(PUBLIC_CLIPS_DIR)) fs.mkdirSync(PUBLIC_CLIPS_DIR, { recursive: true });
app.use('/clips', express.static(PUBLIC_CLIPS_DIR));

// 3. Dynamic Windows User Videos folder (works automatically on ANY laptop via %USERPROFILE%)
const userVideosDir = process.env.USERPROFILE ? path.join(process.env.USERPROFILE, 'Videos') : null;
const HIGHLIGHTS_DIR = (userVideosDir && fs.existsSync(userVideosDir))
    ? path.join(userVideosDir, 'Sermon_Highlights')
    : ROOT_CLIPS_DIR;
if (!fs.existsSync(HIGHLIGHTS_DIR)) {
    try { fs.mkdirSync(HIGHLIGHTS_DIR, { recursive: true }); } catch (e) {}
}

let isReplayBufferActive = false;
let isObsRecording = false;

const photoStorage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, photosDir),
    filename: (req, file, cb) => {
        const camId = req.query.camId || req.body.camId || '1';
        const d = new Date();
        const dateStr = d.toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const ext = path.extname(file.originalname).toLowerCase() || '.jpg';
        cb(null, `Sunday_Church_Photo_Cam${camId}_${dateStr}${ext}`);
    }
});
const photoUpload = multer({ storage: photoStorage });

let isEmergencyCut = false;
let currentProgramCamId = null; // Master Program starts safely on Sunday Church Flier until Director cuts live

// Get Active Flier URL (Custom uploaded or Default SVG)
function getActiveFlierUrl() {
    try {
        const files = fs.readdirSync(assetsDir);
        const flierFile = files.find(f => f.startsWith('church_flier.'));
        if (flierFile) {
            return `/assets/${flierFile}?v=${Date.now()}`;
        }
    } catch (e) {}
    return '/assets/default_flier.svg';
}

// Internal Camera Sockets Map (Decoupled from state object to guarantee circular-free JSON)
const cameraSockets = { 1: null, 2: null, 3: null, 4: null, 5: null, 6: null };

// Global Camera State (Pure JSON Telemetry DTO)
const cameras = {
    1: { id: 1, name: 'Pastor / Pulpit', connected: false, suspended: false, tally: 'OFF_AIR', battery: null, charging: null, lastSeen: null, micActive: false, audioMode: 'music' },
    2: { id: 2, name: 'Choir / Altar', connected: false, suspended: false, tally: 'OFF_AIR', battery: null, charging: null, lastSeen: null, micActive: false, audioMode: 'music' },
    3: { id: 3, name: 'Congregation / Wide', connected: false, suspended: false, tally: 'OFF_AIR', battery: null, charging: null, lastSeen: null, micActive: false, audioMode: 'music' },
    4: { id: 4, name: 'Mobile / Roaming 1', connected: false, suspended: false, tally: 'OFF_AIR', battery: null, charging: null, lastSeen: null, micActive: false, audioMode: 'music' },
    5: { id: 5, name: 'Mobile / Roaming 2', connected: false, suspended: false, tally: 'OFF_AIR', battery: null, charging: null, lastSeen: null, micActive: false, audioMode: 'music' },
    6: { id: 6, name: 'Guest / Overflow', connected: false, suspended: false, tally: 'OFF_AIR', battery: null, charging: null, lastSeen: null, micActive: false, audioMode: 'music' }
};

// Safe Projection: Guarantees 100% clean, non-circular JSON payload for Director HUD & APIs
function getSanitizedCameras() {
    const clean = {};
    for (const [id, cam] of Object.entries(cameras)) {
        clean[id] = {
            id: cam.id,
            name: cam.name,
            connected: !!cam.connected,
            suspended: !!cam.suspended,
            tally: cam.tally || 'OFF_AIR',
            battery: cam.battery,
            charging: cam.charging,
            lastSeen: cam.lastSeen,
            micActive: !!cam.micActive,
            audioMode: cam.audioMode || 'music'
        };
    }
    return clean;
}

// Authoritative Audio Master State (Strict Single Live Sound Broadcast Rule)
const audioState = {
    activeCamId: 1, // Currently unmuted live audio camera (1-6)
    routingMode: 'manual', // 'manual' (Locked Sound Anchor) or 'afv' (Audio Follows Video)
    isEmergencyMuted: false, // Master Silence Switch
    globalMode: 'music', // 'music' (Praise & Worship) or 'speech' (Sermon)
    limiterEnabled: true, // Broadcast Brickwall Limiter (-2.0 dB zero-clipping ceiling)
    compressorEnabled: true // Broadcast Dynamic Range Compressor (lifts soft speech, smooths peaks)
};

function getObsAudioInputName(camId) {
    const names = {
        1: 'Pastor / Pulpit',
        2: 'Choir / Altar',
        3: 'Congregation / Wide',
        4: 'Mobile / Roaming 1',
        5: 'Mobile / Roaming 2',
        6: 'Guest / Overflow'
    };
    return `Cam ${camId} Audio (${names[camId] || 'Cam ' + camId})`;
}

// Enforce Strict Single Sound in OBS: Only activeCamId is unmuted, all others 100% muted!
async function syncObsSingleAudioSource() {
    if (!obsClient || !isObsConnected) return;
    const promises = [];
    for (let i = 1; i <= 6; i++) {
        const inputName = getObsAudioInputName(i);
        const shouldMute = audioState.isEmergencyMuted || (i !== audioState.activeCamId);
        promises.push(
            obsClient.call('SetInputMute', { inputName, inputMuted: shouldMute })
                .catch(err => console.warn(`[OBS Audio Mute] Error setting ${inputName}:`, err.message))
        );
    }
    await Promise.allSettled(promises);
    console.log(`[OBS Audio Master] Single Sound -> Cam ${audioState.activeCamId} (Emergency Muted: ${audioState.isEmergencyMuted}, Routing: ${audioState.routingMode})`);
}

// Automatically ensure OBS Audio Inputs have Church Broadcast Limiter & Compressor
async function ensureObsAudioFilters() {
    if (!obsClient || !isObsConnected) return;
    const compressorSettings = {
        threshold: -18.0,
        ratio: 3.5,
        attack_time: 6,
        release_time: 60,
        output_gain: 2.0
    };
    const limiterSettings = {
        threshold: -2.0,
        release_time: 60
    };

    for (let i = 1; i <= 6; i++) {
        const inputName = getObsAudioInputName(i);
        try {
            const listRes = await obsClient.call('GetSourceFilterList', { sourceName: inputName });
            const existingFilters = (listRes && listRes.filters) ? listRes.filters : [];
            const hasComp = existingFilters.some(f => f.filterName === 'Church Broadcast Compressor');
            const hasLimiter = existingFilters.some(f => f.filterName === 'Church Broadcast Limiter');

            // Stage 1: Dynamic Range Compressor (lifts quiet speech, smooths peaks)
            if (!hasComp) {
                await obsClient.call('CreateSourceFilter', {
                    sourceName: inputName,
                    filterName: 'Church Broadcast Compressor',
                    filterKind: 'compressor_filter',
                    filterSettings: compressorSettings
                }).catch(() => {});
            }
            await obsClient.call('SetSourceFilterEnabled', {
                sourceName: inputName,
                filterName: 'Church Broadcast Compressor',
                filterEnabled: audioState.compressorEnabled
            }).catch(() => {});

            // Stage 2: Brickwall Limiter (Safe -2.0 dB ceiling, prevents 0 dB digital clipping)
            if (!hasLimiter) {
                await obsClient.call('CreateSourceFilter', {
                    sourceName: inputName,
                    filterName: 'Church Broadcast Limiter',
                    filterKind: 'limiter_filter',
                    filterSettings: limiterSettings
                }).catch(() => {});
            }
            await obsClient.call('SetSourceFilterEnabled', {
                sourceName: inputName,
                filterName: 'Church Broadcast Limiter',
                filterEnabled: audioState.limiterEnabled
            }).catch(() => {});
        } catch (err) {
            // Source may not exist in OBS yet, continue
        }
    }
    console.log(`[OBS Audio Filters] Guard Active on Cam 1-6: Limiter=${audioState.limiterEnabled} (-2.0 dB Ceiling), Compressor=${audioState.compressorEnabled}`);
}

async function setObsAudioFilters({ limiter, compressor }) {
    if (typeof limiter === 'boolean') audioState.limiterEnabled = limiter;
    if (typeof compressor === 'boolean') audioState.compressorEnabled = compressor;
    await ensureObsAudioFilters();
    broadcastAudioState();
}

function getAudioStatePayload() {
    const camDspModes = {};
    for (let i = 1; i <= 6; i++) {
        camDspModes[i] = cameras[i] ? (cameras[i].audioMode || audioState.globalMode) : audioState.globalMode;
    }
    return {
        ...audioState,
        camDspModes
    };
}

function broadcastAudioState() {
    broadcastToDirectors({
        type: 'audio_state_update',
        audioState: getAudioStatePayload()
    });
}

// Generate Camera URLs & QR Codes for a specific IP
async function generateCameraUrls(ip) {
    const urls = {};
    for (let i = 1; i <= 6; i++) {
        const camUrl = `https://${ip}:${HTTPS_PORT}/cam.html?id=${i}`;
        urls[i] = {
            camUrl,
            obsUrl: `http://localhost:${HTTP_PORT}/obs.html?id=${i}`,
            audioUrl: `http://localhost:${HTTP_PORT}/obs-audio.html?id=${i}`,
            qrCode: await qrcode.toDataURL(camUrl, { width: 220, margin: 1 })
        };
    }
    return urls;
}

// API: Server Info & Status (Dynamic IP detection & Adapter Selector for any Wi-Fi)
app.get('/api/info', async (req, res) => {
    const requestedIp = req.query.ip || null;
    const currentIP = getLocalIP(requestedIp);
    const availableInterfaces = getAvailableNetworkInterfaces();
    const urls = await generateCameraUrls(currentIP);

    res.json({
        name: 'Victorious Streaming Hub',
        localIp: currentIP,
        networkInterfaces: availableInterfaces,
        selectedInterface: selectedInterfaceName || currentIP,
        httpPort: HTTP_PORT,
        httpsPort: HTTPS_PORT,
        cameras: getSanitizedCameras(),
        urls,
        programUrl: `http://localhost:${HTTP_PORT}/obs.html?id=program`,
        flierUrl: getActiveFlierUrl(),
        isEmergencyCut,
        currentProgramCamId,
        audioState: getAudioStatePayload()
    });
});

// API: Select Active Network Adapter for QR Codes
app.post('/api/select-network', express.json(), async (req, res) => {
    const { name, ip } = req.body || {};
    if (name || ip) {
        selectedInterfaceName = ip || name;
        const currentIP = getLocalIP();
        console.log(`[Victorious Hub] Active network adapter changed to: ${selectedInterfaceName} (${currentIP})`);
        const urls = await generateCameraUrls(currentIP);
        res.json({ success: true, localIp: currentIP, selectedInterface: currentIP, urls });
    } else {
        res.status(400).json({ error: 'Missing name or ip' });
    }
});

// API: Upload Sunday Church Flier
app.post('/api/upload-flier', upload.single('flier'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
    const flierUrl = getActiveFlierUrl();
    console.log(`[Victorious Hub] New Church Flier Uploaded: ${req.file.filename}`);
    broadcastToAll({ type: 'flier_updated', url: flierUrl });
    res.json({ success: true, url: flierUrl });
});

// API: Flier Status
app.get('/api/flier-status', (req, res) => {
    res.json({
        url: getActiveFlierUrl(),
        isEmergencyCut
    });
});

// API: Toggle Panic Emergency Cut
// API: Graceful Shutdown Endpoint for Standalone App
app.post('/api/shutdown', (req, res) => {
    res.json({ success: true, message: 'Studio engine shutting down gracefully.' });
    console.log('[Victorious Hub] Studio exit requested. Shutting down gracefully...');
    setTimeout(() => {
        process.exit(0);
    }, 500);
});
app.post('/api/emergency-cut', (req, res) => {
    const { active } = req.body;
    isEmergencyCut = typeof active === 'boolean' ? active : !isEmergencyCut;
    console.log(`[Emergency Slate] Cut state: ${isEmergencyCut ? 'ACTIVE' : 'RESTORED'}`);
    broadcastToAll({ type: 'emergency_cut', active: isEmergencyCut, url: getActiveFlierUrl() });
    res.json({ success: true, isEmergencyCut });
});

// API: Upload Captured Photo from Camera Phone or Director Laptop
app.post('/api/upload-photo', photoUpload.single('photo'), (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No photo uploaded' });
    const camId = parseInt(req.query.camId || req.body.camId || '1', 10);
    const photoUrl = `/photos/${req.file.filename}`;
    console.log(`[Photo Captured] Camera ${camId} saved: ${req.file.filename}`);
    broadcastToAll({
        type: 'photo_captured',
        camId,
        filename: req.file.filename,
        url: photoUrl,
        timestamp: Date.now()
    });
    res.json({ success: true, url: photoUrl, filename: req.file.filename });
});

// API: List All Saved Church Photos
app.get('/api/photos', (req, res) => {
    try {
        const files = fs.readdirSync(photosDir);
        const photos = files.filter(f => f.match(/\.(jpg|jpeg|png)$/i)).map(f => {
            const stat = fs.statSync(path.join(photosDir, f));
            const match = f.match(/Cam(\d+)/i);
            const camId = match ? parseInt(match[1], 10) : 1;
            const camName = cameras[camId] ? `${cameras[camId].name} (Cam ${camId})` : `Camera ${camId}`;
            return {
                filename: f,
                url: `/photos/${f}`,
                time: stat.mtimeMs,
                createdAt: stat.birthtime || stat.mtime,
                size: stat.size,
                sizeFormatted: (stat.size / 1024 / 1024).toFixed(2) + ' MB',
                camId,
                cameraName: camName
            };
        }).sort((a, b) => b.time - a.time);
        res.json(photos);
    } catch (e) {
        res.json([]);
    }
});

// API: Delete a Saved Church Photo
app.delete('/api/photos/:filename', (req, res) => {
    try {
        const filename = path.basename(req.params.filename);
        const filePath = path.join(photosDir, filename);
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
            console.log(`[Photo Deleted] Removed from laptop: ${filename}`);
            broadcastToAll({ type: 'photo_deleted', filename });
            return res.json({ success: true, filename });
        } else {
            return res.status(404).json({ error: 'Photo not found' });
        }
    } catch (e) {
        return res.status(500).json({ error: e.message });
    }
});

// =====================================================================
// SERMON REEL & HIGHLIGHT CLIPPER SYSTEM (SAVED DIRECTLY ON LAPTOP)
// =====================================================================

function handleReplaySaved(originalPath) {
    try {
        if (!originalPath || !fs.existsSync(originalPath)) {
            console.warn('[Replay Buffer] Original file not found:', originalPath);
            return null;
        }
        const timestamp = Date.now();
        const d = new Date(timestamp);
        const dateStr = d.toISOString().replace(/[:.]/g, '-').slice(0, 19);
        const ext = path.extname(originalPath).toLowerCase() || '.mp4';
        const newFilename = `Sermon_Highlight_${dateStr}${ext}`;

        const destRootPath = path.join(ROOT_CLIPS_DIR, newFilename);
        const destPublicPath = path.join(PUBLIC_CLIPS_DIR, newFilename);
        const destLaptopPath = path.join(HIGHLIGHTS_DIR, newFilename);

        fs.copyFileSync(originalPath, destRootPath);
        fs.copyFileSync(originalPath, destPublicPath);
        if (destLaptopPath !== destRootPath) {
            try { fs.copyFileSync(originalPath, destLaptopPath); } catch (e) {}
        }

        const stat = fs.statSync(destRootPath);
        const clipData = {
            id: 'clip_' + timestamp,
            filename: newFilename,
            url: `/clips/${newFilename}`,
            localPath: destLaptopPath,
            time: timestamp,
            createdAt: stat.birthtime || stat.mtime,
            size: stat.size,
            sizeFormatted: (stat.size / 1024 / 1024).toFixed(2) + ' MB',
            title: `Sermon Highlight (${d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })})`
        };

        console.log(`[Reel Saved to Laptop Hard Drive!] File: ${destLaptopPath} (${clipData.sizeFormatted})`);

        broadcastToAll({
            type: 'reel_saved',
            clip: clipData,
            message: `🎉 New Sermon Highlight Saved to Laptop!`
        });
        return clipData;
    } catch (err) {
        console.error('[Reel Process Error]:', err.message);
        return null;
    }
}

// API: Save Instant Sermon Highlight (30s / custom duration)
app.post('/api/clips/save', express.json(), async (req, res) => {
    const { duration = 30 } = req.body || {};
    if (obsClient && isObsConnected) {
        try {
            await obsClient.call('SaveReplayBuffer');
            console.log(`[Reel Station] SaveReplayBuffer requested from Director (${duration}s highlight)`);
            return res.json({ success: true, message: 'Saving highlight from OBS Replay Buffer directly to your laptop...' });
        } catch (e) {
            console.warn('[Replay Buffer Call Error]:', e.message);
            try {
                await obsClient.call('StartReplayBuffer');
                isReplayBufferActive = true;
                broadcastToDirectors({ type: 'replay_buffer_status', active: true });
                return res.json({
                    success: false,
                    needsBuffer: true,
                    message: 'OBS Replay Buffer was just started! Let 15-30s of sermon play, then click Save Highlight again.'
                });
            } catch (startErr) {
                return res.json({
                    success: false,
                    needsConfig: true,
                    message: 'To enable Replay Buffer in OBS: Go to Settings -> Output -> check "Enable Replay Buffer".'
                });
            }
        }
    } else {
        return res.status(503).json({
            error: 'OBS Studio is not connected via WebSocket (Port 4455). Please ensure OBS Studio is running.'
        });
    }
});

// API: List All Saved Sermon Highlights on Laptop
app.get('/api/clips', (req, res) => {
    try {
        const clips = [];
        if (fs.existsSync(PUBLIC_CLIPS_DIR)) {
            const files = fs.readdirSync(PUBLIC_CLIPS_DIR);
            files.filter(f => f.match(/\.(mp4|mkv|mov|webm)$/i)).forEach(f => {
                const fullPath = path.join(PUBLIC_CLIPS_DIR, f);
                const stat = fs.statSync(fullPath);
                clips.push({
                    id: f,
                    filename: f,
                    url: `/clips/${f}`,
                    localPath: path.join(HIGHLIGHTS_DIR, f),
                    time: stat.mtimeMs,
                    createdAt: stat.birthtime || stat.mtime,
                    size: stat.size,
                    sizeFormatted: (stat.size / 1024 / 1024).toFixed(2) + ' MB',
                    title: f.replace(/\.[^/.]+$/, '').replace(/_/g, ' ')
                });
            });
        }
        clips.sort((a, b) => b.time - a.time);
        res.json(clips);
    } catch (e) {
        res.json([]);
    }
});

// API: Open Windows File Explorer to Sermon Highlights Folder (within vstreaming or user Videos)
app.post('/api/clips/open-folder', (req, res) => {
    try {
        const { exec } = require('child_process');
        const targetDir = fs.existsSync(ROOT_CLIPS_DIR) ? ROOT_CLIPS_DIR : HIGHLIGHTS_DIR;
        exec(`explorer.exe "${targetDir}"`);
        console.log(`[Reel Station] Opened Highlights Folder on Laptop: ${targetDir}`);
        res.json({ success: true, path: targetDir, laptopVideosPath: HIGHLIGHTS_DIR });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// API: Delete a Sermon Highlight
app.delete('/api/clips/:filename', (req, res) => {
    try {
        const filename = path.basename(req.params.filename);
        const p1 = path.join(PUBLIC_CLIPS_DIR, filename);
        const p2 = path.join(HIGHLIGHTS_DIR, filename);
        const p3 = path.join(ROOT_CLIPS_DIR, filename);
        if (fs.existsSync(p1)) fs.unlinkSync(p1);
        if (fs.existsSync(p2)) fs.unlinkSync(p2);
        if (fs.existsSync(p3)) fs.unlinkSync(p3);
        console.log(`[Reel Deleted] Removed from laptop: ${filename}`);
        broadcastToAll({ type: 'clip_deleted', filename });
        res.json({ success: true, filename });
    } catch (e) {
        res.status(500).json({ error: e.message });
    }
});

// API: Check Replay Buffer & Recording Status
app.get('/api/clips/status', (req, res) => {
    res.json({
        isObsConnected: !!isObsConnected,
        isReplayBufferActive: !!isReplayBufferActive,
        isObsRecording: !!isObsRecording,
        highlightsFolder: HIGHLIGHTS_DIR
    });
});

// API: Set Tally Manually

// =====================================================================
// OFFLINE BIBLE ENGINE & CANONICAL BOUNDARY GUARD
// =====================================================================
let offlineKjv = null;
try {
    offlineKjv = require('bible-kjv');
    console.log('[Offline Bible] bible-kjv module loaded successfully (31,102 verses ready offline)!');
} catch (e) {
    console.warn('[Offline Bible] bible-kjv failed to load:', e.message);
}

const bibleStructurePath = path.join(__dirname, 'public', 'data', 'bible-structure.json');
let bibleStructure = null;
if (fs.existsSync(bibleStructurePath)) {
    try {
        bibleStructure = JSON.parse(fs.readFileSync(bibleStructurePath, 'utf8'));
    } catch(e) {
        console.warn('[Offline Bible] Failed to parse bible-structure.json:', e.message);
    }
}

app.get('/api/bible/structure', (req, res) => {
    if (bibleStructure) {
        return res.json(bibleStructure);
    }
    res.status(500).json({ error: 'Structure not loaded' });
});

app.get('/api/bible/verse', (req, res) => {
    let { book, chapter, verse, version } = req.query;
    if (!book || !chapter || !verse) {
        return res.status(400).json({ success: false, error: 'Missing book, chapter, or verse' });
    }

    chapter = parseInt(chapter, 10);
    verse = parseInt(verse, 10);
    version = (version || 'KJV').toUpperCase();

    if (!bibleStructure) {
        return res.status(500).json({ success: false, error: 'Bible structure not ready' });
    }

    const cleanBook = book.toLowerCase().replace(/[^a-z0-9]/g, '');
    const bookId = bibleStructure.aliases[cleanBook] || bibleStructure.aliases[book.toLowerCase()];
    if (!bookId) {
        return res.json({ success: false, error: `Unknown book name: "${book}". Please check spelling.` });
    }

    const bookData = bibleStructure.books[bookId];
    if (chapter < 1 || chapter > bookData.totalChapters) {
        return res.json({
            success: false,
            outOfBounds: true,
            maxChapters: bookData.totalChapters,
            error: `${bookData.name} has only ${bookData.totalChapters} chapters.`
        });
    }

    const maxVerses = bookData.versesPerChapter[chapter - 1];
    if (verse < 1 || verse > maxVerses) {
        return res.json({
            success: false,
            outOfBounds: true,
            bookName: bookData.name,
            chapter,
            verse,
            maxVerses,
            error: `${bookData.name} chapter ${chapter} only has ${maxVerses} verses (Verse 1 to ${maxVerses}).`
        });
    }

    const canonicalRef = `${bookData.name.toUpperCase()} ${chapter}:${verse}`;

    // 100% Offline KJV text resolution
    if (offlineKjv && (version === 'KJV' || version === 'OFFLINE')) {
        try {
            let rawText = offlineKjv.getVerse(bookId, chapter, verse);
            if (rawText) {
                let cleanText = rawText.replace(/<RF>[\s\S]*?<Rf>/gi, '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
                return res.json({
                    success: true,
                    ref: canonicalRef,
                    text: cleanText,
                    version: 'KJV',
                    maxVerses,
                    bookId,
                    chapter,
                    verse,
                    isOffline: true
                });
            }
        } catch(e) {
            console.warn('[Offline Bible Read Error]:', e.message);
        }
    }

    // Return structure metadata for other versions
    return res.json({
        success: true,
        ref: canonicalRef,
        bookId,
        bookName: bookData.name,
        chapter,
        verse,
        maxVerses,
        version
    });
});

app.post('/api/tally', (req, res) => {
    const { camId, state } = req.body;
    const targetId = parseInt(camId, 10);
    if (cameras[targetId]) {
        if (state === 'PROGRAM') {
            if (isEmergencyCut) {
                isEmergencyCut = false;
                console.log(`[Emergency Disengaged] Cutting Camera ${targetId} live auto-cleared emergency cut`);
                broadcastToAll({ type: 'emergency_cut', active: false, url: getActiveFlierUrl() });
            }
            currentProgramCamId = targetId;
            for (let id = 1; id <= 6; id++) {
                if (id === targetId) {
                    cameras[id].tally = 'PROGRAM';
                    broadcastTally(id, 'PROGRAM');
                } else {
                    const nextState = cameras[id].connected ? 'STANDBY' : 'OFF_AIR';
                    cameras[id].tally = nextState;
                    broadcastTally(id, nextState);
                }
            }
            broadcastToProgramReceivers(targetId);
            switchOBSScene(targetId, true);
            if (audioState.routingMode === 'afv') {
                audioState.activeCamId = targetId;
                syncObsSingleAudioSource().catch(() => {});
                broadcastAudioState();
            }
        } else {
            cameras[targetId].tally = state;
            broadcastTally(targetId, state);
        }
        res.json({ success: true, camId: targetId, state });
    } else {
        res.status(404).json({ error: 'Camera not found' });
    }
});


// Create HTTP & HTTPS Servers
const httpServer = http.createServer(app);
const httpsServer = https.createServer(sslOptions, app);

// WebSocket Servers for Signaling & Telemetry
const wssHttp = new WebSocketServer({ server: httpServer });
const wssHttps = new WebSocketServer({ server: httpsServer });

function triggerOffersForCamera(camId, broadcasterWs) {
    if (!broadcasterWs || broadcasterWs.readyState !== WebSocket.OPEN) return;
    if (cameras[camId] && cameras[camId].suspended) return;
    [wssHttp, wssHttps].forEach(wss => {
        wss.clients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                // Program OBS: Pre-warm and stream all connected cameras into OBS background stack
                if (client.isProgramReceiver && client.receiverId) {
                    const recId = `${client.receiverId}_c${camId}`;
                    if (!client.receiverIds) client.receiverIds = new Set();
                    client.receiverIds.add(recId);
                    console.log(`[Broadcaster Connect] Pre-warming Camera ${camId} for Program OBS stack (${recId})`);
                    broadcasterWs.send(JSON.stringify({ type: 'receiver_ready', camId, receiverId: recId }));
                } else if (client.role === 'receiver' && client.camId === camId && client.receiverId) {
                    console.log(`[Broadcaster Connect] Prompting Camera ${camId} for OBS receiver (${client.receiverId})`);
                    broadcasterWs.send(JSON.stringify({ type: 'receiver_ready', camId, receiverId: client.receiverId }));
                } else if (client.role === 'director') {
                    if (client.receiverIds) {
                        client.receiverIds.forEach(recId => {
                            if (recId.startsWith(`director_${camId}_`)) {
                                broadcasterWs.send(JSON.stringify({ type: 'receiver_ready', camId, receiverId: recId }));
                            }
                        });
                    }
                }
            }
        });
    });
}

function setupWebSocket(wss) {
    wss.on('connection', (ws, req) => {
        let peerRole = null; // 'broadcaster', 'receiver', 'director'
        let peerCamId = null;

        ws.isAlive = true;
        ws.missedPings = 0;
        ws.on('pong', () => { ws.isAlive = true; ws.missedPings = 0; });

        ws.on('message', async (message) => {
            try {
                const data = JSON.parse(message);
                
                // Registration
                if (data.type === 'register') {
                    peerRole = data.role;
                    peerCamId = data.camId === 'program' ? 'program' : parseInt(data.camId, 10);
                    ws.role = peerRole;
                    ws.camId = peerCamId;
                    ws.receiverId = data.receiverId || null;
                    ws.receiverIds = new Set();
                    if (data.receiverId) ws.receiverIds.add(data.receiverId);
                    ws.isProgramReceiver = (data.camId === 'program' || data.role === 'program_receiver');

                    if (ws.isProgramReceiver) {
                        const isLiveProgramActive = (currentProgramCamId && cameras[currentProgramCamId] && cameras[currentProgramCamId].connected && cameras[currentProgramCamId].tally === 'PROGRAM');
                        console.log(`[Master Program OBS Registered] (ID: ${data.receiverId}), current live is Cam ${isLiveProgramActive ? currentProgramCamId : 'NONE (Flier Active)'}`);
                        ws.send(JSON.stringify({ type: 'program_cut', camId: isLiveProgramActive ? currentProgramCamId : null }));

                        // Pre-warm all currently connected cameras into Program OBS stack
                        for (let id = 1; id <= 6; id++) {
                            if (cameras[id] && cameras[id].connected && cameraSockets[id] && cameraSockets[id].readyState === WebSocket.OPEN) {
                                const recId = `${data.receiverId}_c${id}`;
                                ws.receiverIds.add(recId);
                                console.log(`[Program OBS Registered] Pre-warming connected Camera ${id} (${recId})`);
                                cameraSockets[id].send(JSON.stringify({
                                    type: 'receiver_ready',
                                    camId: id,
                                    receiverId: recId
                                }));
                            }
                        }
                        return;
                    }

                    if (peerRole === 'broadcaster' && cameras[peerCamId]) {
                        // Check if another phone is already connected to this camera channel
                        if (cameras[peerCamId].connected && cameraSockets[peerCamId] && cameraSockets[peerCamId] !== ws && cameraSockets[peerCamId].readyState === WebSocket.OPEN) {
                            console.warn(`[Channel Conflict] A second phone tried to connect to Camera ${peerCamId} which is already active!`);
                            ws.send(JSON.stringify({
                                type: 'channel_busy',
                                camId: peerCamId,
                                camName: cameras[peerCamId].name,
                                message: `Camera ${peerCamId} (${cameras[peerCamId].name}) is already in use by another phone.`
                            }));
                            return;
                        }

                        cameras[peerCamId].connected = true;
                        cameras[peerCamId].suspended = false;
                        cameraSockets[peerCamId] = ws;
                        cameras[peerCamId].lastSeen = Date.now();
                        // DIRECTOR GATEKEEPER RULE: All newly connected/reconnecting phones enter STANDBY
                        cameras[peerCamId].tally = 'STANDBY';
                        console.log(`[Broadcaster Connected] Camera ${peerCamId} (${cameras[peerCamId].name}) -> Standby (Director Preview Only)`);
                        broadcastToDirectors({ type: 'camera_update', cameras });
                        ws.send(JSON.stringify({ type: 'tally', state: 'STANDBY' }));
                        ws.send(JSON.stringify({
                            type: 'remote_set_audio_mode',
                            mode: cameras[peerCamId].audioMode || audioState.globalMode
                        }));

                        // Immediately prompt broadcaster to create offers for Director preview only
                        triggerOffersForCamera(peerCamId, ws);

                        // Notify any waiting OBS receivers or director previews that this camera is online!
                        broadcastToReceivers(peerCamId, { type: 'broadcaster_online', camId: peerCamId });
                    }

                    if (peerRole === 'director') {
                        ws.send(JSON.stringify({
                            type: 'audio_state_update',
                            audioState: getAudioStatePayload()
                        }));
                    }

                    if (peerRole === 'receiver' && peerCamId) {
                        const isCamLive = (cameras[peerCamId] && cameras[peerCamId].connected && cameras[peerCamId].tally === 'PROGRAM');
                        console.log(`[OBS Receiver Registered] For Camera ${peerCamId} (ID: ${data.receiverId}), isLive=${isCamLive}`);

                        // Only prompt broadcaster if camera is actually cut to PROGRAM!
                        if (isCamLive && cameraSockets[peerCamId] && cameraSockets[peerCamId].readyState === WebSocket.OPEN) {
                            cameraSockets[peerCamId].send(JSON.stringify({
                                type: 'receiver_ready',
                                camId: peerCamId,
                                receiverId: data.receiverId
                            }));
                        }
                    }
                    return;
                }

                // Emergency Panic Cut (Hard Cut to Sunday Flier over WebSocket)
                if (data.type === 'emergency_cut') {
                    isEmergencyCut = typeof data.active === 'boolean' ? data.active : (typeof data.enabled === 'boolean' ? data.enabled : !isEmergencyCut);
                    console.log(`[Emergency Slate] WebSocket toggle: Cut state is ${isEmergencyCut ? 'ACTIVE' : 'RESTORED'}`);
                    broadcastToAll({ type: 'emergency_cut', active: isEmergencyCut, url: getActiveFlierUrl() });
                    return;
                }

                // Operator phone screen locked or app minimized
                if (data.type === 'camera_suspended') {
                    const targetId = parseInt(data.camId || peerCamId, 10);
                    if (cameras[targetId]) {
                        cameras[targetId].connected = false;
                        cameras[targetId].suspended = true;
                        // Strip PROGRAM authority if this camera was live
                        if (currentProgramCamId === targetId || cameras[targetId].tally === 'PROGRAM') {
                            console.log(`[Program Authority Stripped] Camera ${targetId} was LIVE but suspended -> Resetting Program to Flier`);
                            currentProgramCamId = null;
                            cameras[targetId].tally = 'OFF_AIR';
                            broadcastToProgramReceivers(null);
                        } else {
                            cameras[targetId].tally = 'OFF_AIR';
                        }
                        console.log(`[Broadcaster Suspended] Camera ${targetId} screen locked or backgrounded -> Instant failover`);
                        broadcastToDirectors({ type: 'camera_update', cameras });
                        broadcastToReceivers(targetId, { type: 'broadcaster_suspended', camId: targetId });
                    }
                    return;
                }

                // Operator phone screen unlocked or app foregrounded
                if (data.type === 'camera_resumed') {
                    const targetId = parseInt(data.camId || peerCamId, 10);
                    if (cameras[targetId]) {
                        cameras[targetId].connected = true;
                        cameras[targetId].suspended = false;
                        cameraSockets[targetId] = ws;
                        cameras[targetId].lastSeen = Date.now();
                        // Waking camera stays in STANDBY until Director explicitly cuts live!
                        cameras[targetId].tally = 'STANDBY';
                        console.log(`[Broadcaster Resumed] Camera ${targetId} restored in STANDBY (Awaiting Director Cut Live)`);
                        broadcastToDirectors({ type: 'camera_update', cameras });
                        ws.send(JSON.stringify({ type: 'tally', state: 'STANDBY' }));
                        broadcastToReceivers(targetId, { type: 'broadcaster_online', camId: targetId });
                        triggerOffersForCamera(targetId, ws);
                    }
                    return;
                }

                // Battery & Telemetry from Phone
                if (data.type === 'telemetry') {
                    if (peerCamId && cameras[peerCamId]) {
                        cameras[peerCamId].battery = data.battery;
                        cameras[peerCamId].charging = data.charging;
                        cameras[peerCamId].lastSeen = Date.now();
                        broadcastToDirectors({ type: 'telemetry_update', camId: peerCamId, battery: data.battery, charging: data.charging });
                    }
                    return;
                }

                // Cameraman Voluntary Handoff to Church Flier Slate
                if (data.type === 'cameraman_handoff') {
                    const targetId = parseInt(data.camId || peerCamId, 10);
                    if (cameras[targetId]) {
                        console.log(`[Cameraman Handoff] Camera ${targetId} (${cameras[targetId].name}) voluntarily yielded live broadcast to Church Flier`);
                        if (currentProgramCamId === targetId || cameras[targetId].tally === 'PROGRAM') {
                            currentProgramCamId = null;
                            cameras[targetId].tally = 'STANDBY';
                            broadcastTally(targetId, 'STANDBY');
                            broadcastToProgramReceivers(null);
                        } else {
                            cameras[targetId].tally = 'STANDBY';
                            broadcastTally(targetId, 'STANDBY');
                        }
                        broadcastToDirectors({
                            type: 'camera_update',
                            cameras,
                            notification: `ðŸ•Šï¸ Camera ${targetId} (${cameras[targetId].name}) handed off live broadcast to Church Flier.`
                        });
                        broadcastToReceivers(targetId, { type: 'tally_update', camId: targetId, state: 'STANDBY' });
                    }
                    return;
                }

                if (data.type === 'receiver_ready' && data.receiverId) {
                    if (!ws.receiverIds) ws.receiverIds = new Set();
                    ws.receiverIds.add(data.receiverId);
                }

                // Camera Microphone Streaming Status (From Phone Broadcaster)
                if (data.type === 'cam_mic_status') {
                    const targetId = parseInt(data.camId || peerCamId, 10);
                    if (cameras[targetId]) {
                        cameras[targetId].micActive = !!data.active;
                        broadcastToDirectors({ type: 'cam_mic_status', camId: targetId, active: !!data.active });
                    }
                    return;
                }

                // Camera Audio DSP Mode (Music vs Speech - status update from phone)
                if (data.type === 'cam_audio_mode') {
                    const targetId = parseInt(data.camId || peerCamId, 10);
                    if (cameras[targetId]) {
                        cameras[targetId].audioMode = data.mode;
                        broadcastToDirectors({ type: 'cam_audio_mode', camId: targetId, mode: data.mode });
                    }
                    return;
                }

                // --- Master Single Audio Control System (Director Remote) ---
                if (data.type === 'set_active_audio') {
                    const targetCamId = parseInt(data.camId, 10);
                    if (targetCamId >= 1 && targetCamId <= 6) {
                        audioState.activeCamId = targetCamId;
                        if (data.routingMode) audioState.routingMode = data.routingMode;
                        await syncObsSingleAudioSource();
                        broadcastAudioState();
                    }
                    return;
                }

                if (data.type === 'set_audio_routing_mode') {
                    audioState.routingMode = data.mode === 'afv' ? 'afv' : 'manual';
                    if (audioState.routingMode === 'afv' && currentProgramCamId) {
                        audioState.activeCamId = currentProgramCamId;
                        await syncObsSingleAudioSource();
                    }
                    broadcastAudioState();
                    return;
                }

                if (data.type === 'set_emergency_audio_mute') {
                    audioState.isEmergencyMuted = !!data.muted;
                    await syncObsSingleAudioSource();
                    broadcastAudioState();
                    return;
                }

                if (data.type === 'set_cam_audio_mode') {
                    const target = data.camId;
                    const mode = (data.mode === 'speech') ? 'speech' : 'music';
                    if (target === 'all') {
                        audioState.globalMode = mode;
                        for (let i = 1; i <= 6; i++) {
                            cameras[i].audioMode = mode;
                        }
                        // Command all phone broadcasters to rebuild hardware DSP
                        [wssHttp, wssHttps].forEach(wss => {
                            wss.clients.forEach(client => {
                                if (client.readyState === WebSocket.OPEN && client.role === 'broadcaster') {
                                    client.send(JSON.stringify({ type: 'remote_set_audio_mode', mode }));
                                }
                            });
                        });
                        broadcastToDirectors({ type: 'global_audio_mode_changed', mode });
                    } else {
                        const targetId = parseInt(target, 10);
                        if (cameras[targetId]) {
                            cameras[targetId].audioMode = mode;
                            // Command specific phone broadcaster to rebuild hardware DSP
                            [wssHttp, wssHttps].forEach(wss => {
                                wss.clients.forEach(client => {
                                    if (client.readyState === WebSocket.OPEN && client.role === 'broadcaster' && client.camId === targetId) {
                                        client.send(JSON.stringify({ type: 'remote_set_audio_mode', mode }));
                                    }
                                });
                            });
                            broadcastToDirectors({ type: 'cam_audio_mode', camId: targetId, mode });
                        }
                    }
                    broadcastAudioState();
                    return;
                }

                if (data.type === 'set_obs_audio_volume') {
                    const camId = parseInt(data.camId, 10);
                    const volMul = Math.max(0, Math.min(1.0, parseFloat(data.volumeMul || 1.0)));
                    if (obsClient && isObsConnected && camId >= 1 && camId <= 6) {
                        const inputName = getObsAudioInputName(camId);
                        obsClient.call('SetInputVolume', { inputName, inputVolumeMul: volMul }).catch(() => {});
                    }
                    return;
                }

                if (data.type === 'set_obs_audio_filters') {
                    await setObsAudioFilters(data);
                    return;
                }

                if (data.type === 'toggle_obs_limiter') {
                    await setObsAudioFilters({ limiter: !audioState.limiterEnabled });
                    return;
                }

                if (data.type === 'audio_level_telemetry') {
                    broadcastToDirectors({
                        type: 'cam_audio_level',
                        camId: data.camId,
                        level: data.level,
                        db: data.db,
                        detected: !!data.detected
                    });
                    return;
                }

                // Intercom Audio Alerts & Crew Pings (Targeted / Isolated to specific Camera or All)
                if (data.type === 'intercom_ping') {
                    const target = data.target || 'all';
                    [wssHttp, wssHttps].forEach(wss => {
                        wss.clients.forEach(client => {
                            if (client.readyState === WebSocket.OPEN && client.role === 'broadcaster') {
                                if (target === 'all' || client.camId === parseInt(target, 10)) {
                                    client.send(JSON.stringify(data));
                                }
                            }
                        });
                    });
                    return;
                }

                // Live Broadcast Graphics & Lower-Thirds Overlay Commands (OBS Layer)
                if (['overlay_show', 'overlay_hide'].includes(data.type)) {
                    broadcastToAll(data);
                    return;
                }

                // Sermon Reel & Instant Highlight Commands (OBS Replay Buffer)
                if (data.type === 'trigger_highlight') {
                    const duration = data.duration || 30;
                    if (obsClient && isObsConnected) {
                        try {
                            await obsClient.call('SaveReplayBuffer');
                            console.log(`[Reel Station] WebSocket triggered SaveReplayBuffer (${duration}s)`);
                            broadcastToDirectors({
                                type: 'highlight_triggered',
                                duration,
                                message: `⏳ Extracting last ${duration}s sermon highlight to laptop...`
                            });
                        } catch (e) {
                            try {
                                await obsClient.call('StartReplayBuffer');
                                isReplayBufferActive = true;
                                broadcastToDirectors({
                                    type: 'replay_buffer_status',
                                    active: true,
                                    message: 'OBS Replay Buffer started! Let 15-30s play, then click Save Highlight again.'
                                });
                            } catch (err2) {
                                broadcastToDirectors({
                                    type: 'highlight_error',
                                    message: 'Please enable Replay Buffer in OBS Studio (Settings -> Output -> Enable Replay Buffer).'
                                });
                            }
                        }
                    } else {
                        broadcastToDirectors({
                            type: 'highlight_error',
                            message: 'OBS Studio is not connected. Please ensure OBS is running.'
                        });
                    }
                    return;
                }

                // Intercom Talkback: Director speaking to all or specific camera phone
                if (data.type === 'intercom_active') {
                    [wssHttp, wssHttps].forEach(wss => {
                        wss.clients.forEach(client => {
                            if (client.readyState === WebSocket.OPEN && client.role === 'broadcaster') {
                                if (data.target === 'all' || client.camId === parseInt(data.target, 10)) {
                                    client.send(JSON.stringify(data));
                                }
                            }
                        });
                    });
                    return;
                }

                // WebRTC Signaling: Forward receiver_ready, offer, answer, ice-candidate
                if (['receiver_ready', 'offer', 'answer', 'ice-candidate', 'intercom_offer', 'intercom_answer', 'intercom_ice'].includes(data.type)) {
                    let targetCamId = parseInt(data.camId || ws.camId, 10);
                    if (isNaN(targetCamId) || data.camId === 'program') {
                        targetCamId = currentProgramCamId;
                    }
                    [wssHttp, wssHttps].forEach(wss => {
                        wss.clients.forEach(client => {
                            if (client !== ws && client.readyState === WebSocket.OPEN) {
                                if (ws.role === 'broadcaster') {
                                    // Broadcaster sending to specific receiver (OBS or specific Director session)
                                    if (data.directorId && client.role === 'director') {
                                        client.send(JSON.stringify(data));
                                    } else if (data.receiverId) {
                                        const matchesDirect = (client.receiverId === data.receiverId);
                                        const matchesSet = (client.receiverIds && client.receiverIds.has(data.receiverId));
                                        if (matchesDirect || matchesSet) {
                                            client.send(JSON.stringify(data));
                                        }
                                    } else if (client.camId === targetCamId || client.isProgramReceiver) {
                                        client.send(JSON.stringify(data));
                                    }
                                } else {
                                    // Receiver or Director sending to Broadcaster
                                    if (client.role === 'broadcaster' && client.camId === targetCamId) {
                                        client.send(JSON.stringify(data));
                                    }
                                }
                            }
                        });
                    });
                    return;
                }

                // Director Tally Change & OBS Live Scene Switching (Exclusive Single Live Rule)
                if (data.type === 'set_tally') {
                    const { camId, state } = data;
                    const targetId = parseInt(camId, 10);
                    if (cameras[targetId]) {
                        if (state === 'PROGRAM') {
                            if (isEmergencyCut) {
                                isEmergencyCut = false;
                                console.log(`[Emergency Disengaged] Cutting Camera ${targetId} live auto-cleared emergency cut`);
                                broadcastToAll({ type: 'emergency_cut', active: false, url: getActiveFlierUrl() });
                            }
                            currentProgramCamId = targetId;
                            // EXCLUSIVE PROGRAM RULE: Only ONE camera can be LIVE on air!
                            for (let id = 1; id <= 6; id++) {
                                if (id === targetId) {
                                    cameras[id].tally = 'PROGRAM';
                                    broadcastTally(id, 'PROGRAM');
                                } else {
                                    const nextState = cameras[id].connected ? 'STANDBY' : 'OFF_AIR';
                                    cameras[id].tally = nextState;
                                    broadcastTally(id, nextState);
                                }
                            }
                            broadcastToProgramReceivers(targetId);
                            switchOBSScene(targetId, true);
                            if (audioState.routingMode === 'afv') {
                                audioState.activeCamId = targetId;
                                syncObsSingleAudioSource().catch(() => {});
                                broadcastAudioState();
                            }
                        } else if (state === 'PREVIEW') {
                            // Set Preview on this camera without cutting Program
                            cameras[targetId].tally = 'PREVIEW';
                            broadcastTally(targetId, 'PREVIEW');
                            switchOBSScene(targetId, false);
                        } else {
                            cameras[targetId].tally = state;
                            broadcastTally(targetId, state);
                        }
                    }
                }

            } catch (err) {
                console.error('[WS Parse Error]:', err);
            }
        });

        ws.on('close', () => {
            if (peerRole === 'broadcaster' && peerCamId && cameras[peerCamId]) {
                if (cameraSockets[peerCamId] === ws) {
                    cameras[peerCamId].connected = false;
                    cameras[peerCamId].suspended = false;
                    cameraSockets[peerCamId] = null;
                    if (currentProgramCamId === peerCamId || cameras[peerCamId].tally === 'PROGRAM') {
                        console.log(`[Program Authority Stripped] Camera ${peerCamId} disconnected -> Resetting Program to Flier`);
                        currentProgramCamId = null;
                        cameras[peerCamId].tally = 'OFF_AIR';
                        broadcastToProgramReceivers(null);
                    } else {
                        cameras[peerCamId].tally = 'OFF_AIR';
                    }
                    console.log(`[Broadcaster Disconnected] Camera ${peerCamId}`);
                    broadcastToDirectors({ type: 'camera_update', cameras });
                    broadcastToReceivers(peerCamId, { type: 'broadcaster_offline', camId: peerCamId });
                }
            }
        });
    });
}

// Reliable WebSocket Heartbeat (Ping every 4000ms; terminates after 3 missed pongs = 12s grace for Wi-Fi jitter)
setInterval(() => {
    [wssHttp, wssHttps].forEach(wss => {
        wss.clients.forEach(ws => {
            if (ws.isAlive === false) {
                ws.missedPings = (ws.missedPings || 0) + 1;
                if (ws.missedPings >= 3) {
                    console.warn(`[Heartbeat Timeout] Terminating inactive socket after 3 missed pongs for role=${ws.role}, camId=${ws.camId}`);
                    return ws.terminate();
                }
            } else {
                ws.missedPings = 0;
            }
            ws.isAlive = false;
            try { ws.ping(); } catch (e) {}
        });
    });
}, 4000);

setupWebSocket(wssHttp);
setupWebSocket(wssHttps);

// Broadcast signaling messages between broadcaster and receiver for a camera
function broadcastSignaling(senderWs, data) {
    const targetCamId = senderWs.camId;
    const targetRole = senderWs.role === 'broadcaster' ? 'receiver' : 'broadcaster';

    [wssHttp, wssHttps].forEach(wss => {
        wss.clients.forEach(client => {
            if (client !== senderWs && client.readyState === WebSocket.OPEN && client.camId === targetCamId) {
                if (client.role === targetRole || client.role === 'director') {
                    client.send(JSON.stringify(data));
                }
            }
        });
    });
}

// Broadcast to Master Program receivers (Cut Live on ?id=program)
function broadcastToProgramReceivers(targetCamId) {
    const msg = JSON.stringify({ type: 'program_cut', camId: targetCamId });
    [wssHttp, wssHttps].forEach(wss => {
        wss.clients.forEach(client => {
            if (client.readyState === WebSocket.OPEN && client.isProgramReceiver) {
                client.send(msg);
                // Fallback: If this camera was not yet connected/warmed up in client's stack, prompt it now
                if (targetCamId && cameras[targetCamId] && cameras[targetCamId].connected && cameraSockets[targetCamId] && cameraSockets[targetCamId].readyState === WebSocket.OPEN) {
                    const recId = `${client.receiverId}_c${targetCamId}`;
                    if (!client.receiverIds || !client.receiverIds.has(recId)) {
                        if (!client.receiverIds) client.receiverIds = new Set();
                        client.receiverIds.add(recId);
                        cameraSockets[targetCamId].send(JSON.stringify({
                            type: 'receiver_ready',
                            camId: targetCamId,
                            receiverId: recId
                        }));
                    }
                }
            }
        });
    });
}

// Broadcast to OBS receivers for a specific camera
function broadcastToReceivers(camId, payload) {
    const msg = JSON.stringify(payload);
    [wssHttp, wssHttps].forEach(wss => {
        wss.clients.forEach(client => {
            if (client.readyState === WebSocket.OPEN && (client.role === 'receiver' || client.role === 'director' || client.isProgramReceiver)) {
                if (client.role === 'director' || client.isProgramReceiver || client.camId === parseInt(camId, 10)) {
                    client.send(msg);
                }
            }
        });
    });
}

// Broadcast Tally State to Phone Broadcaster & Director
function broadcastTally(camId, state) {
    [wssHttp, wssHttps].forEach(wss => {
        wss.clients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                if (client.role === 'broadcaster' && client.camId === parseInt(camId, 10)) {
                    client.send(JSON.stringify({ type: 'tally', state }));
                }
                if (client.role === 'director') {
                    client.send(JSON.stringify({ type: 'tally_update', camId, state }));
                }
            }
        });
    });
}

// Broadcast updates to Director dashboards
function broadcastToDirectors(payload) {
    try {
        const cleanPayload = payload.cameras ? { ...payload, cameras: getSanitizedCameras() } : payload;
        const msg = JSON.stringify(cleanPayload);
        [wssHttp, wssHttps].forEach(wss => {
            wss.clients.forEach(client => {
                if (client.readyState === WebSocket.OPEN && client.role === 'director') {
                    client.send(msg);
                }
            });
        });
    } catch (err) {
        console.error('[broadcastToDirectors Error]', err.message);
    }
}

// Broadcast to all connected clients (Phones, OBS, and Directors)
function broadcastToAll(payload) {
    const msg = JSON.stringify(payload);
    [wssHttp, wssHttps].forEach(wss => {
        wss.clients.forEach(client => {
            if (client.readyState === WebSocket.OPEN) {
                client.send(msg);
            }
        });
    });
}

// Optional: OBS WebSocket Auto-Connect & Scene Switching
let obsClient = null;
let isObsConnected = false;

// Function to switch scene in OBS Studio from Director Dashboard
async function switchOBSScene(camId, isProgram = true) {
    if (!obsClient || !isObsConnected) return;
    try {
        const { scenes } = await obsClient.call('GetSceneList');
        const cam = cameras[camId];
        const camKeywords = [`cam ${camId}`, `cam${camId}`, `camera ${camId}`, `camera${camId}`, cam.name.toLowerCase().split(' ')[0]];
        
        const matching = scenes.find(s => {
            const name = s.sceneName.toLowerCase();
            return camKeywords.some(kw => name.includes(kw));
        });

        if (matching) {
            if (isProgram) {
                await obsClient.call('SetCurrentProgramScene', { sceneName: matching.sceneName });
                console.log(`[OBS Switcher] Switched Live Program to Scene: "${matching.sceneName}"`);
            } else {
                await obsClient.call('SetCurrentPreviewScene', { sceneName: matching.sceneName });
                console.log(`[OBS Switcher] Switched Preview to Scene: "${matching.sceneName}"`);
            }
        }
    } catch (e) {
        console.warn('[OBS Switch Error]:', e.message);
    }
}

try {
    const { OBSWebSocket } = require('obs-websocket-js');
    obsClient = new OBSWebSocket();
    
    async function connectOBS() {
        try {
            await obsClient.connect('ws://localhost:4455');
            isObsConnected = true;
            console.log('[Victorious Hub] Successfully connected to OBS Studio WebSocket (Port 4455)!');
            broadcastToDirectors({ type: 'obs_status', connected: true });
            syncObsSingleAudioSource().catch(() => {});
            ensureObsAudioFilters().catch(err => console.warn('[OBS Filter Setup] Error:', err.message));

            obsClient.on('CurrentProgramSceneChanged', (event) => {
                const sceneName = (event.sceneName || '');
                console.log(`[OBS Scene Sync] Active scene in OBS Studio: "${sceneName}" (Director Command Center remains SSOT for tallies)`);
            });

            // Listen for OBS Native Replay Buffer Saves
            obsClient.on('ReplayBufferSaved', (event) => {
                const originalPath = event.savedReplayPath;
                console.log(`[OBS Replay Buffer Saved] High-definition highlight written: ${originalPath}`);
                handleReplaySaved(originalPath);
            });

            obsClient.on('ReplayBufferStateChanged', (event) => {
                isReplayBufferActive = !!event.outputActive;
                console.log(`[OBS Replay Buffer] State changed: active = ${isReplayBufferActive}`);
                broadcastToDirectors({ type: 'replay_buffer_status', active: isReplayBufferActive });
            });

            obsClient.on('RecordStateChanged', (event) => {
                isObsRecording = !!event.outputActive;
                broadcastToDirectors({ type: 'obs_record_status', active: isObsRecording });
            });

            obsClient.on('ConnectionClosed', () => {
                isObsConnected = false;
                console.log('[OBS WebSocket] Connection closed, will retry in 5s...');
                broadcastToDirectors({ type: 'obs_status', connected: false });
                setTimeout(connectOBS, 5000);
            });

            obsClient.on('ConnectionError', (err) => {
                isObsConnected = false;
                console.warn('[OBS WebSocket] Connection error:', err.message);
            });

            obsClient.on('error', (err) => {
                console.warn('[OBS WebSocket] Error event:', err.message);
            });
        } catch (e) {
            // OBS not running yet, retry in background
            setTimeout(connectOBS, 8000);
        }
    }
    connectOBS();
} catch (e) {
    console.log('[Victorious Hub] OBS WebSocket client module ready for live linking.');
}

// OBS Studio Auto-Provisioning: Automatically create 6 camera audio mixer faders in OBS
async function autoProvisionObsAudioSources() {
    if (!obsClient || !isObsConnected) {
        throw new Error('OBS Studio is not connected via WebSocket (Port 4455). Please ensure OBS Studio is running.');
    }
    const sceneList = await obsClient.call('GetSceneList');
    const targetScene = sceneList.currentProgramSceneName;
    if (!targetScene) {
        throw new Error('Could not find active scene in OBS Studio.');
    }

    const inputList = await obsClient.call('GetInputList');
    const existingNames = new Set(inputList.inputs.map(i => i.inputName));

    const results = [];
    const cameraNames = {
        1: 'Pastor / Pulpit',
        2: 'Choir / Altar',
        3: 'Congregation / Wide',
        4: 'Mobile / Roaming 1',
        5: 'Mobile / Roaming 2',
        6: 'Guest / Overflow'
    };

    for (let i = 1; i <= 6; i++) {
        const inputName = `Cam ${i} Audio (${cameraNames[i] || 'Cam ' + i})`;
        const audioUrl = `http://localhost:${HTTP_PORT}/obs-audio.html?id=${i}`;

        if (!existingNames.has(inputName)) {
            try {
                await obsClient.call('CreateInput', {
                    sceneName: targetScene,
                    inputName: inputName,
                    inputKind: 'browser_source',
                    inputSettings: {
                        url: audioUrl,
                        width: 1,
                        height: 1,
                        reroute_audio: true, // "Control audio via OBS" -> enables OBS Audio Mixer fader!
                        restart_when_active: false,
                        shutdown: false, // keeps audio streaming continuously in background!
                        custom_css: "body { background: transparent !important; margin: 0px auto; overflow: hidden; opacity: 0; display: none; }"
                    }
                });
                results.push({ id: i, inputName, status: 'created' });
            } catch (err) {
                console.warn(`[OBS Auto-Provision] Error creating ${inputName}:`, err.message);
                results.push({ id: i, inputName, status: 'error', error: err.message });
            }
        } else {
            try {
                await obsClient.call('SetInputSettings', {
                    inputName: inputName,
                    inputSettings: {
                        url: audioUrl,
                        width: 1,
                        height: 1,
                        reroute_audio: true,
                        restart_when_active: false,
                        shutdown: false,
                        custom_css: "body { background: transparent !important; margin: 0px auto; overflow: hidden; opacity: 0; display: none; }"
                    }
                });
                results.push({ id: i, inputName, status: 'updated' });
            } catch (err) {
                results.push({ id: i, inputName, status: 'exists' });
            }
        }
    }
    await ensureObsAudioFilters().catch(() => {});
    return { scene: targetScene, results };
}

// API: Auto-Provision OBS Audio Mixer Channels
app.post('/api/obs/sync-audio-mixers', async (req, res) => {
    try {
        const data = await autoProvisionObsAudioSources();
        res.json({ success: true, ...data });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});

// Start Listening
httpServer.listen(HTTP_PORT, () => {
    console.log(`\n=============================================================`);
    console.log(`   VICTORIOUS STREAMING HUB - CHURCH BROADCAST STUDIO       `);
    console.log(`=============================================================`);
    console.log(`[Director Dashboard]  http://localhost:${HTTP_PORT}`);
    console.log(`[Mobile Cameras URL]  https://${LOCAL_IP}:${HTTPS_PORT}/cam.html?id=1`);
    console.log(`[OBS Browser Source]  http://localhost:${HTTP_PORT}/obs.html?id=1`);
    console.log(`=============================================================\n`);
});

httpsServer.listen(HTTPS_PORT);
