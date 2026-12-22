"use strict";
const http = require('http');
const https = require('https');
const path = require('path');

const STATIC_FILES = {
    'leaflet.css': 'text/css; charset=utf-8',
    'leaflet.js': 'application/javascript; charset=utf-8',
    'map.css': 'text/css; charset=utf-8',
    'map.js': 'application/javascript; charset=utf-8'
};

const GEO_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const GEO_REQUEST_TIMEOUT_MS = 5000;
const TILE_CACHE_MAX_ENTRIES = 300;
const TILE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const TILE_REQUEST_TIMEOUT_MS = 8000;

function normalizeIp(raw) {
    if (!raw || typeof raw !== 'string') return '';
    let ip = raw.trim();
    // Strip IPv6 brackets and port: [::1]:12345 -> ::1
    const bracketMatch = ip.match(/^\[([^\]]+)\](?::\d+)?$/);
    if (bracketMatch) {
        ip = bracketMatch[1];
    } else if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(ip)) {
        // Strip IPv4 port: 1.2.3.4:12345 -> 1.2.3.4
        ip = ip.replace(/:\d+$/, '');
    }
    // Strip IPv4-mapped IPv6 prefix: ::ffff:1.2.3.4 -> 1.2.3.4
    if (ip.toLowerCase().startsWith('::ffff:')) {
        ip = ip.slice(7);
    }
    return ip;
}

function isPrivateIp(ip) {
    if (!ip) return true;
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === 'localhost') return true;
    if (lower.startsWith('fc') || lower.startsWith('fd') || lower.startsWith('fe80:')) return true;
    const parts = ip.split('.');
    if (parts.length !== 4) return false;
    const a = Number(parts[0]);
    const b = Number(parts[1]);
    if (isNaN(a) || isNaN(b)) return false;
    if (a === 10 || a === 127 || a === 0) return true;
    if (a === 192 && b === 168) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 169 && b === 254) return true;
    return false;
}

function parseDateParam(value, endOfDay) {
    if (!value || typeof value !== 'string') return null;
    const trimmed = value.trim();
    if (!trimmed) return null;
    // Handle YYYY-MM-DD in local time
    const dateOnly = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (dateOnly) {
        const year = Number(dateOnly[1]);
        const month = Number(dateOnly[2]) - 1;
        const day = Number(dateOnly[3]);
        return endOfDay
            ? new Date(year, month, day, 23, 59, 59, 999)
            : new Date(year, month, day, 0, 0, 0, 0);
    }
    const parsed = new Date(trimmed);
    return isNaN(parsed.getTime()) ? null : parsed;
}

function plugin(parent) {
    const obj = {};
    let db = null;
    const geoCache = new Map();
    const tileCache = new Map();
    const activeSessionsByAgent = new WeakMap();

    function fetchTile(z, x, y) {
        const key = `${z}/${x}/${y}`;
        const cached = tileCache.get(key);
        if (cached && (Date.now() - cached.ts) < TILE_CACHE_TTL_MS) {
            return Promise.resolve(cached);
        }

        const subdomain = ['a', 'b', 'c'][(x + y) % 3];
        const url = `https://${subdomain}.tile.openstreetmap.org/${z}/${x}/${y}.png`;

        return new Promise((resolve, reject) => {
            const req = https.get(url, {
                headers: {
                    'User-Agent': 'MeshCentral-IPTrack/2.3.0 (+https://github.com/scpympc/MeshControl-IP-Track)'
                }
            }, (tileRes) => {
                if (tileRes.statusCode !== 200) {
                    tileRes.resume();
                    reject(new Error('Tile HTTP ' + tileRes.statusCode));
                    return;
                }
                const chunks = [];
                tileRes.on('data', (chunk) => chunks.push(chunk));
                tileRes.on('end', () => {
                    const buffer = Buffer.concat(chunks);
                    const contentType = tileRes.headers['content-type'] || 'image/png';
                    const entry = { ts: Date.now(), buffer, contentType };
                    if (tileCache.size >= TILE_CACHE_MAX_ENTRIES) {
                        const oldestKey = tileCache.keys().next().value;
                        if (oldestKey !== undefined) tileCache.delete(oldestKey);
                    }
                    tileCache.set(key, entry);
                    resolve(entry);
                });
            });

            req.setTimeout(TILE_REQUEST_TIMEOUT_MS, () => {
                req.destroy();
                reject(new Error('Tile request timeout'));
            });

            req.on('error', reject);
        });
    }

    console.log('iptrack plugin: loading...');

    function ensureDb() {
        if (!db) {
            db = require(path.join(__dirname, 'db.js')).CreateDB(parent);
        }
        return db;
    }

    function lookupGeo(ip) {
        if (!ip || isPrivateIp(ip)) {
            return Promise.resolve({ isPrivate: true, geo: null });
        }

        const cached = geoCache.get(ip);
        if (cached && (Date.now() - cached.ts) < GEO_CACHE_TTL_MS) {
            return Promise.resolve({ isPrivate: false, geo: cached.geo });
        }

        return new Promise((resolve) => {
            const url = `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,message,country,countryCode,regionName,city,lat,lon,isp,org,query`;
            const req = http.get(url, (res) => {
                let data = '';
                res.on('data', (chunk) => { data += chunk; });
                res.on('end', () => {
                    try {
                        const parsed = JSON.parse(data);
                        if (parsed && parsed.status === 'success' && typeof parsed.lat === 'number' && typeof parsed.lon === 'number') {
                            const geo = {
                                lat: parsed.lat,
                                lon: parsed.lon,
                                city: parsed.city || '',
                                regionName: parsed.regionName || '',
                                country: parsed.country || '',
                                countryCode: parsed.countryCode || '',
                                isp: parsed.isp || parsed.org || ''
                            };
                            geoCache.set(ip, { ts: Date.now(), geo: geo });
                            resolve({ isPrivate: false, geo: geo });
                            return;
                        }
                    } catch (e) {
                        console.error('iptrack plugin: error parsing geolocation response for', ip, e.message);
                    }
                    resolve({ isPrivate: false, geo: null });
                });
            });

            req.setTimeout(GEO_REQUEST_TIMEOUT_MS, () => {
                req.destroy();
                resolve({ isPrivate: false, geo: null });
            });

            req.on('error', (err) => {
                console.error('iptrack plugin: geolocation request failed for', ip, err.message);
                resolve({ isPrivate: false, geo: null });
            });
        });
    }

    obj.server_startup = function () {
        console.log('iptrack plugin: server_startup');
        try {
            const database = ensureDb();
            database.closeAllActiveSessions(new Date()).catch((err) => {
                console.error('iptrack plugin: error closing stale active sessions', err);
            });
        } catch (err) {
            console.error('iptrack plugin: error initializing database', err);
        }
    };

    obj.hook_agentCoreIsStable = function (agent) {
        try {
            if (!agent || !agent.dbNodeKey) return;
            if (activeSessionsByAgent.has(agent)) return;

            const rawIp = agent.remoteaddr
                || (agent.ws && agent.ws._socket && agent.ws._socket.remoteAddress)
                || '';
            const ip = normalizeIp(rawIp);
            if (!ip) return;

            const nodeId = agent.dbNodeKey;
            const connectedAt = new Date();
            const state = { sessionId: null, closed: false, disconnectedAt: null };
            activeSessionsByAgent.set(agent, state);

            // Attach disconnect listener immediately so fast disconnects are never missed
            if (agent.ws && typeof agent.ws.once === 'function') {
                agent.ws.once('close', () => {
                    state.closed = true;
                    state.disconnectedAt = new Date();
                    if (state.sessionId) {
                        ensureDb().closeSession(state.sessionId, state.disconnectedAt).catch((err) => {
                            console.error('iptrack plugin: error closing session on disconnect', err);
                        });
                    }
                });
            }

            const database = ensureDb();
            Promise.all([
                database.closeActiveSessionsForNode(nodeId, connectedAt),
                lookupGeo(ip)
            ]).then(([, geoResult]) => {
                return database.addSession({
                    nodeid: nodeId,
                    ip: ip,
                    isPrivate: geoResult.isPrivate,
                    geo: geoResult.geo,
                    connectedAt: connectedAt,
                    disconnectedAt: state.closed ? (state.disconnectedAt || new Date()) : null,
                    durationMs: state.closed ? Math.max(0, (state.disconnectedAt || new Date()).getTime() - connectedAt.getTime()) : null,
                    active: !state.closed
                });
            }).then((newDoc) => {
                if (newDoc && newDoc._id) {
                    state.sessionId = newDoc._id;
                    if (state.closed) {
                        database.closeSession(newDoc._id, state.disconnectedAt || new Date()).catch(() => {});
                    }
                }
            }).catch((err) => {
                console.error('iptrack plugin: error recording connection for', nodeId, err);
            });
        } catch (err) {
            console.error('iptrack plugin: error in hook_agentCoreIsStable', err);
        }
    };

    obj.handleAdminReq = function (req, res, user) {
        if (!user) {
            res.status(401).send('Unauthorized');
            return;
        }

        if (req.query.include == 1) {
            const requested = String(req.query.path || '');
            const safeName = path.basename(requested);
            const contentType = STATIC_FILES[safeName];
            if (!contentType) {
                res.status(404).send('Not found');
                return;
            }
            res.setHeader('Content-Type', contentType);
            res.sendFile(path.join(__dirname, 'public', safeName));
            return;
        }

        if (req.query.api === 'tile') {
            const z = Number(req.query.z);
            const x = Number(req.query.x);
            const y = Number(req.query.y);
            const maxCoord = (Number.isInteger(z) && z >= 0 && z <= 19) ? Math.pow(2, z) : 0;
            if (!Number.isInteger(z) || !Number.isInteger(x) || !Number.isInteger(y)
                || z < 0 || z > 19 || x < 0 || x >= maxCoord || y < 0 || y >= maxCoord) {
                res.status(400).send('Invalid tile coordinates');
                return;
            }
            fetchTile(z, x, y)
                .then((entry) => {
                    res.setHeader('Content-Type', entry.contentType);
                    res.setHeader('Cache-Control', 'public, max-age=86400');
                    res.send(entry.buffer);
                })
                .catch((err) => {
                    console.error('iptrack plugin: error proxying tile', `${z}/${x}/${y}`, err.message);
                    res.status(502).send('Tile error');
                });
            return;
        }

        if (req.query.api === 'locations') {
            const nodeId = typeof req.query.nodeid === 'string' && req.query.nodeid.trim()
                ? req.query.nodeid.trim()
                : null;
            const fromDate = parseDateParam(req.query.from, false);
            const toDate = parseDateParam(req.query.to, true);

            ensureDb().getLocationHistory(nodeId, fromDate, toDate)
                .then((history) => {
                    res.json(history);
                })
                .catch((err) => {
                    console.error('iptrack plugin: error getting location history for API', err);
                    res.status(500).json({ error: 'Error al obtener el historial de ubicaciones' });
                });
            return;
        }

        res.sendFile(path.join(__dirname, 'public', 'map.html'));
    };

    // Web UI hook: MUST stay completely self-contained (serialized to browser by MeshCentral)
    obj.onDeviceRefreshEnd = function () {
        try {
            var nodeId = null;
            if (typeof currentNode !== 'undefined' && currentNode && currentNode._id) {
                nodeId = currentNode._id;
            } else if (typeof mesh !== 'undefined' && mesh.currentNode) {
                nodeId = (typeof mesh.currentNode === 'object' && mesh.currentNode._id)
                    ? mesh.currentNode._id
                    : (typeof mesh.currentNode === 'string' ? mesh.currentNode : null);
            }

            if (!nodeId) {
                var urlParams = new URLSearchParams(window.location.search);
                nodeId = urlParams.get('gotonode');
            }

            if (!nodeId) return;

            pluginHandler.registerPluginTab({ tabId: 'iptrackmap', tabTitle: 'IP Track' });

            var expectedSrc = '/pluginadmin.ashx?pin=iptrack&nodeid=' + encodeURIComponent(nodeId);
            var existingIframe = document.getElementById('pluginIframeIptrack');
            if (existingIframe && existingIframe.getAttribute('data-nodeid') === nodeId) {
                return;
            }

            var container = document.getElementById('iptrackmap');
            if (container) {
                container.innerHTML = '<iframe id="pluginIframeIptrack" data-nodeid="' + nodeId.replace(/"/g, '&quot;') + '" scrolling="yes" frameBorder="0" style="width:100%;height:720px;border:0;overflow:auto;" src="' + expectedSrc + '"></iframe>';
            } else if (typeof QA === 'function') {
                QA('iptrackmap', '<iframe id="pluginIframeIptrack" data-nodeid="' + nodeId.replace(/"/g, '&quot;') + '" scrolling="yes" frameBorder="0" style="width:100%;height:720px;border:0;overflow:auto;" src="' + expectedSrc + '"></iframe>');
            }

            var iframeElement = document.getElementById('pluginIframeIptrack');
            if (iframeElement) {
                iframeElement.onload = function () {
                    if (iframeElement.contentWindow) {
                        iframeElement.contentWindow.postMessage({ nodeid: nodeId }, '*');
                    }
                };
            }
        } catch (e) {
            console.error('iptrack plugin: error in onDeviceRefreshEnd', e);
        }
    };

    obj.exports = ['onDeviceRefreshEnd'];

    console.log('iptrack plugin: loaded.');
    return obj;
}

module.exports = {
    'iptrack': plugin
};
