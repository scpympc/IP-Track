"use strict";
const path = require('path');

function loadDatastore() {
    const candidates = ['@seald-io/nedb', '@yetzt/nedb', 'nedb'];
    for (const pkg of candidates) {
        try {
            return require(pkg);
        } catch (ex) {
            // Try next fallback
        }
    }
    throw new Error('iptrack plugin: no compatible NeDB package found (@seald-io/nedb, @yetzt/nedb, or nedb)');
}

module.exports.CreateDB = function () {
    const obj = {};
    const Datastore = loadDatastore();
    const dbPath = path.join(__dirname, 'plugin-ip-track.db');

    obj.dbx = new Datastore({ filename: dbPath, autoload: true });
    if (obj.dbx.persistence && typeof obj.dbx.persistence.setAutocompactionInterval === 'function') {
        obj.dbx.persistence.setAutocompactionInterval(40000);
    }
    obj.dbx.ensureIndex({ fieldName: 'nodeid' });
    obj.dbx.ensureIndex({ fieldName: 'connectedAt' });

    obj.addSession = function (session) {
        const now = session.connectedAt instanceof Date ? session.connectedAt : new Date(session.connectedAt || Date.now());
        const doc = {
            type: 'location',
            nodeid: session.nodeid,
            ip: session.ip,
            isPrivate: Boolean(session.isPrivate),
            source: session.source || 'ip',
            geo: session.geo || null,
            connectedAt: now,
            disconnectedAt: session.disconnectedAt ? new Date(session.disconnectedAt) : null,
            durationMs: typeof session.durationMs === 'number' ? session.durationMs : null,
            active: session.active !== undefined ? Boolean(session.active) : true
        };
        return new Promise((resolve, reject) => {
            obj.dbx.insert(doc, (err, newDoc) => {
                if (err) return reject(err);
                resolve(newDoc);
            });
        });
    };

    obj.updateSessionGeo = function (sessionId, geoPatch, source) {
        if (!sessionId || !geoPatch) return Promise.resolve(0);
        return new Promise((resolve, reject) => {
            obj.dbx.findOne({ _id: sessionId }, (findErr, doc) => {
                if (findErr) return reject(findErr);
                if (!doc) return resolve(0);
                const mergedGeo = Object.assign({}, doc.geo || {}, geoPatch);
                obj.dbx.update(
                    { _id: sessionId },
                    { $set: { geo: mergedGeo, source: source || doc.source || 'ip' } },
                    { multi: false },
                    (err, numAffected) => {
                        if (err) return reject(err);
                        resolve(numAffected);
                    }
                );
            });
        });
    };

    obj.closeSession = function (sessionId, disconnectedAt) {
        if (!sessionId) return Promise.resolve(0);
        const end = disconnectedAt instanceof Date ? disconnectedAt : new Date(disconnectedAt || Date.now());
        return new Promise((resolve, reject) => {
            obj.dbx.findOne({ _id: sessionId }, (findErr, doc) => {
                if (findErr) return reject(findErr);
                if (!doc) return resolve(0);
                const start = doc.connectedAt ? new Date(doc.connectedAt) : end;
                const durationMs = Math.max(0, end.getTime() - start.getTime());
                obj.dbx.update(
                    { _id: sessionId },
                    { $set: { disconnectedAt: end, durationMs: durationMs, active: false } },
                    { multi: false },
                    (err, numAffected) => {
                        if (err) return reject(err);
                        resolve(numAffected);
                    }
                );
            });
        });
    };

    obj.closeActiveSessionsForNode = function (nodeid, disconnectedAt) {
        if (!nodeid) return Promise.resolve(0);
        const end = disconnectedAt instanceof Date ? disconnectedAt : new Date(disconnectedAt || Date.now());
        return new Promise((resolve, reject) => {
            obj.dbx.find({ type: 'location', nodeid: nodeid, active: true }, (findErr, docs) => {
                if (findErr) return reject(findErr);
                if (!docs || docs.length === 0) return resolve(0);
                Promise.all(docs.map((doc) => obj.closeSession(doc._id, end)))
                    .then((counts) => resolve(counts.reduce((a, b) => a + b, 0)))
                    .catch(reject);
            });
        });
    };

    obj.closeAllActiveSessions = function (disconnectedAt) {
        const end = disconnectedAt instanceof Date ? disconnectedAt : new Date(disconnectedAt || Date.now());
        return new Promise((resolve, reject) => {
            obj.dbx.find({ type: 'location', active: true }, (findErr, docs) => {
                if (findErr) return reject(findErr);
                if (!docs || docs.length === 0) return resolve(0);
                Promise.all(docs.map((doc) => obj.closeSession(doc._id, end)))
                    .then((counts) => resolve(counts.reduce((a, b) => a + b, 0)))
                    .catch(reject);
            });
        });
    };

    obj.getLocationHistory = function (nodeid, fromDate, toDate) {
        const query = { type: 'location' };
        if (nodeid) {
            query.nodeid = nodeid;
        }
        return new Promise((resolve, reject) => {
            obj.dbx.find(query).sort({ connectedAt: -1, timestamp: -1 }).exec((err, docs) => {
                if (err) return reject(err);
                const nowMs = Date.now();
                const fromMs = fromDate instanceof Date && !isNaN(fromDate.getTime()) ? fromDate.getTime() : null;
                const toMs = toDate instanceof Date && !isNaN(toDate.getTime()) ? toDate.getTime() : null;

                const normalized = (docs || []).map((doc) => {
                    const start = doc.connectedAt || doc.timestamp || null;
                    const startMs = start ? new Date(start).getTime() : 0;
                    const end = doc.disconnectedAt || null;
                    const endMs = end ? new Date(end).getTime() : (doc.active ? nowMs : startMs);
                    const durationMs = typeof doc.durationMs === 'number'
                        ? doc.durationMs
                        : (doc.active ? Math.max(0, nowMs - startMs) : 0);

                    return {
                        _id: doc._id,
                        nodeid: doc.nodeid,
                        ip: doc.ip,
                        isPrivate: Boolean(doc.isPrivate),
                        source: doc.source || 'ip',
                        geo: doc.geo || null,
                        connectedAt: start ? new Date(start).toISOString() : null,
                        disconnectedAt: end ? new Date(end).toISOString() : null,
                        durationMs: durationMs,
                        active: Boolean(doc.active),
                        _startMs: startMs,
                        _endMs: endMs
                    };
                }).filter((doc) => {
                    if (fromMs !== null && doc._endMs < fromMs) return false;
                    if (toMs !== null && doc._startMs > toMs) return false;
                    return true;
                }).map(({ _startMs, _endMs, ...rest }) => rest);

                resolve(normalized);
            });
        });
    };

    return obj;
};
