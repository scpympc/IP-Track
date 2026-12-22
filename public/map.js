(function () {
    'use strict';

    let map = null;
    let markerLayer = null;
    let routeLayer = null;
    let nodeId = null;
    let markersById = {};
    let currentHistory = [];
    let currentBoundsPoints = [];
    let selectedRowEl = null;

    function escapeHtml(value) {
        return String(value == null ? '' : value)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;')
            .replace(/'/g, '&#39;');
    }

    function formatDateInput(date) {
        const y = date.getFullYear();
        const m = String(date.getMonth() + 1).padStart(2, '0');
        const d = String(date.getDate()).padStart(2, '0');
        return `${y}-${m}-${d}`;
    }

    function formatDateTime(iso) {
        if (!iso) return '—';
        const d = new Date(iso);
        if (isNaN(d.getTime())) return '—';
        return d.toLocaleString('es-ES', {
            year: 'numeric',
            month: '2-digit',
            day: '2-digit',
            hour: '2-digit',
            minute: '2-digit',
            second: '2-digit'
        });
    }

    function formatDuration(ms) {
        const totalSec = Math.max(0, Math.floor((ms || 0) / 1000));
        const days = Math.floor(totalSec / 86400);
        const hours = Math.floor((totalSec % 86400) / 3600);
        const minutes = Math.floor((totalSec % 3600) / 60);
        const seconds = totalSec % 60;

        if (days > 0) return `${days}d ${hours}h ${minutes}m`;
        if (hours > 0) return `${hours}h ${minutes}m`;
        if (minutes > 0) return `${minutes}m ${seconds}s`;
        return `${seconds}s`;
    }

    function formatLocation(record) {
        if (record.isPrivate && !record.geo) return 'Red local / Privada';
        if (!record.geo) return 'Sin geolocalización';
        const parts = [record.geo.city, record.geo.regionName, record.geo.country].filter(Boolean);
        if (parts.length > 0) return parts.join(', ');
        if (typeof record.geo.lat === 'number' && typeof record.geo.lon === 'number') {
            return `${record.geo.lat.toFixed(5)}, ${record.geo.lon.toFixed(5)}`;
        }
        return 'Ubicación desconocida';
    }

    function formatAccuracy(meters) {
        if (typeof meters !== 'number' || !isFinite(meters) || meters <= 0) return '';
        if (meters >= 1000) return `±${(meters / 1000).toFixed(1)} km`;
        return `±${Math.round(meters)} m`;
    }

    function formatSourceBadge(source) {
        if (source === 'os') return '<span class="badge badge-src-os">GPS/SO</span>';
        if (source === 'wifi') return '<span class="badge badge-src-wifi">Wi-Fi</span>';
        return '<span class="badge badge-src-ip">IP</span>';
    }

    function formatSourceText(source) {
        if (source === 'os') return 'GPS / Ubicación Windows';
        if (source === 'wifi') return 'Wi-Fi (BeaconDB)';
        return 'IP pública';
    }

    function setStatus(message, isError) {
        const el = document.getElementById('statusMessage');
        if (!message) {
            el.classList.add('hidden');
            el.classList.remove('error');
            el.textContent = '';
            return;
        }
        el.textContent = message;
        el.classList.remove('hidden');
        el.classList.toggle('error', Boolean(isError));
    }

    function initMap() {
        map = L.map('map').setView([40.4168, -3.7038], 5);
        L.tileLayer('/pluginadmin.ashx?pin=iptrack&api=tile&z={z}&x={x}&y={y}', {
            maxZoom: 18,
            attribution: '&copy; OpenStreetMap'
        }).addTo(map);
        routeLayer = L.layerGroup().addTo(map);
        markerLayer = L.layerGroup().addTo(map);
    }

    function updateStats(history) {
        const uniqueIps = new Set();
        let mappedCount = 0;
        let totalDurationMs = 0;

        history.forEach((rec) => {
            if (rec.ip) uniqueIps.add(rec.ip);
            if (rec.geo && typeof rec.geo.lat === 'number' && typeof rec.geo.lon === 'number') {
                mappedCount += 1;
            }
            totalDurationMs += Number(rec.durationMs) || 0;
        });

        document.getElementById('statTotal').textContent = String(history.length);
        document.getElementById('statUniqueIps').textContent = String(uniqueIps.size);
        document.getElementById('statMapped').textContent = String(mappedCount);
        document.getElementById('statDuration').textContent = formatDuration(totalDurationMs);
    }

    function renderMapAndTable(history) {
        currentHistory = history;
        markersById = {};
        selectedRowEl = null;
        markerLayer.clearLayers();
        routeLayer.clearLayers();
        updateStats(history);

        const tbody = document.getElementById('historyBody');
        tbody.innerHTML = '';

        if (!history || history.length === 0) {
            const tr = document.createElement('tr');
            tr.innerHTML = '<td colspan="7" class="empty-cell">No hay registros de conexión para este filtro.</td>';
            tbody.appendChild(tr);
            return;
        }

        // Build chronological coordinates (oldest -> newest) for route polyline
        const routeCoords = [];
        for (let i = history.length - 1; i >= 0; i--) {
            const rec = history[i];
            if (rec.geo && typeof rec.geo.lat === 'number' && typeof rec.geo.lon === 'number') {
                routeCoords.push([rec.geo.lat, rec.geo.lon]);
            }
        }

        if (routeCoords.length > 1) {
            L.polyline(routeCoords, {
                color: '#2563eb',
                weight: 2,
                opacity: 0.7,
                dashArray: '6, 6'
            }).addTo(routeLayer);
        }

        const boundsPoints = [];

        history.forEach((rec, index) => {
            const hasCoords = Boolean(rec.geo && typeof rec.geo.lat === 'number' && typeof rec.geo.lon === 'number');
            const isLatest = index === 0;
            const locText = formatLocation(rec);
            const accText = (rec.geo && rec.geo.accuracy) ? formatAccuracy(rec.geo.accuracy) : '';
            const sourceBadge = formatSourceBadge(rec.source);
            const sourceText = formatSourceText(rec.source);
            const ispText = (rec.geo && rec.geo.isp) ? rec.geo.isp : '—';
            const durationText = formatDuration(rec.durationMs) + (rec.active ? ' (en curso)' : '');
            const statusBadge = rec.active
                ? '<span class="badge badge-online">Conectado</span>'
                : '<span class="badge badge-offline">Desconectado</span>';

            if (hasCoords) {
                const latLng = [rec.geo.lat, rec.geo.lon];
                boundsPoints.push(latLng);

                // Draw accuracy radius circle when available (OS / Wi-Fi)
                if (typeof rec.geo.accuracy === 'number' && isFinite(rec.geo.accuracy) && rec.geo.accuracy > 0) {
                    L.circle(latLng, {
                        radius: rec.geo.accuracy,
                        color: isLatest ? '#16a34a' : (rec.source === 'wifi' ? '#7c3aed' : '#2563eb'),
                        weight: 1,
                        fillColor: isLatest ? '#22c55e' : (rec.source === 'wifi' ? '#8b5cf6' : '#3b82f6'),
                        fillOpacity: 0.14
                    }).addTo(markerLayer);
                }

                const marker = L.circleMarker(latLng, {
                    radius: isLatest ? 9 : 6,
                    color: isLatest ? '#14532d' : (rec.source === 'wifi' ? '#5b21b6' : '#1e3a8a'),
                    weight: 2,
                    fillColor: isLatest ? '#16a34a' : (rec.source === 'wifi' ? '#7c3aed' : '#2563eb'),
                    fillOpacity: isLatest ? 0.9 : 0.75
                });

                const popupHtml = [
                    `<div><strong>IP:</strong> <span class="mono">${escapeHtml(rec.ip)}</span></div>`,
                    `<div><strong>Fuente:</strong> ${escapeHtml(sourceText)}${accText ? ' (' + escapeHtml(accText) + ')' : ''}</div>`,
                    `<div><strong>Ubicación:</strong> ${escapeHtml(locText)}</div>`,
                    `<div><strong>ISP:</strong> ${escapeHtml(ispText)}</div>`,
                    `<div><strong>Conectado:</strong> ${escapeHtml(formatDateTime(rec.connectedAt))}</div>`,
                    rec.disconnectedAt
                        ? `<div><strong>Desconectado:</strong> ${escapeHtml(formatDateTime(rec.disconnectedAt))}</div>`
                        : '<div><strong>Estado:</strong> Conectado actualmente</div>',
                    `<div><strong>Duración:</strong> ${escapeHtml(durationText)}</div>`
                ].join('');

                marker.bindPopup(popupHtml);
                marker.addTo(markerLayer);
                markersById[rec._id || String(index)] = marker;
            }

            const tr = document.createElement('tr');
            if (hasCoords) tr.className = 'clickable';

            const locHtml = (rec.isPrivate && !rec.geo) || !rec.geo
                ? `<span class="muted">${escapeHtml(locText)}</span>`
                : `${escapeHtml(locText)}${accText ? `<span class="acc-label">(${escapeHtml(accText)})</span>` : ''}`;

            tr.innerHTML = [
                `<td>${statusBadge}</td>`,
                `<td class="mono">${escapeHtml(rec.ip || '—')}</td>`,
                `<td>${sourceBadge}</td>`,
                `<td>${locHtml}</td>`,
                `<td>${escapeHtml(ispText)}</td>`,
                `<td>${escapeHtml(formatDateTime(rec.connectedAt))}</td>`,
                `<td>${escapeHtml(durationText)}</td>`
            ].join('');

            if (hasCoords) {
                const markerKey = rec._id || String(index);
                tr.addEventListener('click', function () {
                    if (selectedRowEl) selectedRowEl.classList.remove('selected');
                    tr.classList.add('selected');
                    selectedRowEl = tr;

                    const m = markersById[markerKey];
                    if (m) {
                        map.setView(m.getLatLng(), Math.max(map.getZoom(), 11));
                        m.openPopup();
                    }
                });
            }

            tbody.appendChild(tr);
        });

        if (boundsPoints.length > 0) {
            // Focus by default on the most recent geolocated position
            const latestGeo = history.find((rec) => rec.geo && typeof rec.geo.lat === 'number' && typeof rec.geo.lon === 'number');
            let defaultZoom = 12;
            if (latestGeo) {
                const acc = (typeof latestGeo.geo.accuracy === 'number' && isFinite(latestGeo.geo.accuracy)) ? latestGeo.geo.accuracy : null;
                if (latestGeo.source === 'os' || (acc !== null && acc <= 250)) {
                    defaultZoom = 16;
                } else if (latestGeo.source === 'wifi' || (acc !== null && acc <= 1500)) {
                    defaultZoom = 15;
                }
            }
            map.setView(boundsPoints[0], defaultZoom);
        }

        // Save bounds so the "Ver ruta" button can fit all points on demand
        currentBoundsPoints = boundsPoints;

        setTimeout(() => map.invalidateSize(), 100);
    }

    function fetchHistory() {
        if (!nodeId) {
            setStatus('Selecciona un equipo para ver su historial de IPs y mapa.', false);
            return;
        }

        const fromVal = document.getElementById('dateFrom').value;
        const toVal = document.getElementById('dateTo').value;

        const params = new URLSearchParams({
            pin: 'iptrack',
            api: 'locations',
            nodeid: nodeId
        });
        if (fromVal) params.set('from', fromVal);
        if (toVal) params.set('to', toVal);

        setStatus('', false);
        fetch('/pluginadmin.ashx?' + params.toString(), { credentials: 'same-origin' })
            .then((res) => {
                if (!res.ok) throw new Error('HTTP ' + res.status);
                return res.json();
            })
            .then((history) => {
                renderMapAndTable(Array.isArray(history) ? history : []);
            })
            .catch((err) => {
                console.error('Error fetching location history:', err);
                setStatus('Error al cargar el historial de ubicaciones (' + err.message + ').', true);
            });
    }

    function clearActiveChip() {
        document.querySelectorAll('.btn-chip').forEach((btn) => btn.classList.remove('active'));
    }

    function bindEvents() {
        document.getElementById('btnFilter').addEventListener('click', () => {
            clearActiveChip();
            fetchHistory();
        });

        document.getElementById('btnReset').addEventListener('click', () => {
            document.getElementById('dateFrom').value = '';
            document.getElementById('dateTo').value = '';
            clearActiveChip();
            const allBtn = document.querySelector('.btn-chip[data-days="all"]');
            if (allBtn) allBtn.classList.add('active');
            fetchHistory();
        });

        document.getElementById('btnRefresh').addEventListener('click', () => {
            fetchHistory();
        });

        const btnFitAll = document.getElementById('btnFitAll');
        if (btnFitAll) {
            btnFitAll.addEventListener('click', () => {
                if (currentBoundsPoints.length === 1) {
                    map.setView(currentBoundsPoints[0], 13);
                } else if (currentBoundsPoints.length > 1) {
                    map.fitBounds(L.latLngBounds(currentBoundsPoints).pad(0.25), { maxZoom: 15 });
                }
            });
        }

        const btnBeepMenu = document.getElementById('btnBeepMenu');
        const beepMenu = document.getElementById('beepMenu');
        const btnBeepBuzzer = document.getElementById('btnBeepBuzzer');
        const btnBeepSound = document.getElementById('btnBeepSound');

        function sendBeep(mode) {
            if (!nodeId) return;
            beepMenu.classList.add('hidden');
            const label = mode === 'sound' ? 'sonido al máximo volumen' : 'buzzer de la placa';
            setStatus(`Enviando 5 pitidos (${label})...`, false);
            const params = new URLSearchParams({
                pin: 'iptrack',
                api: 'beep',
                nodeid: nodeId,
                mode: mode
            });
            fetch('/pluginadmin.ashx?' + params.toString(), { credentials: 'same-origin' })
                .then((res) => res.json().then((data) => ({ ok: res.ok, data })))
                .then(({ ok, data }) => {
                    if (!ok || !data || !data.ok) {
                        setStatus((data && data.error) ? data.error : 'No se pudo enviar la alarma al equipo.', true);
                        return;
                    }
                    setStatus(`Alarma enviada (${label}).`, false);
                    setTimeout(() => setStatus('', false), 4000);
                })
                .catch((err) => {
                    setStatus('Error al contactar con el servidor (' + err.message + ').', true);
                });
        }

        if (btnBeepMenu && beepMenu) {
            btnBeepMenu.addEventListener('click', (e) => {
                e.stopPropagation();
                beepMenu.classList.toggle('hidden');
            });
            document.addEventListener('click', (e) => {
                if (!beepMenu.contains(e.target) && e.target !== btnBeepMenu) {
                    beepMenu.classList.add('hidden');
                }
            });
        }
        if (btnBeepBuzzer) btnBeepBuzzer.addEventListener('click', () => sendBeep('buzzer'));
        if (btnBeepSound) btnBeepSound.addEventListener('click', () => sendBeep('sound'));

        document.getElementById('btnRelocate').addEventListener('click', () => {
            if (!nodeId) return;
            const btn = document.getElementById('btnRelocate');
            btn.disabled = true;
            setStatus('Activando ubicación en Windows y solicitando coordenadas precisas...', false);
            const params = new URLSearchParams({
                pin: 'iptrack',
                api: 'relocate',
                nodeid: nodeId
            });
            fetch('/pluginadmin.ashx?' + params.toString(), { credentials: 'same-origin' })
                .then((res) => res.json().then((data) => ({ ok: res.ok, data })))
                .then(({ ok, data }) => {
                    if (!ok || !data || !data.ok) {
                        setStatus((data && data.error) ? data.error : 'No se pudo solicitar la ubicación al equipo.', true);
                        btn.disabled = false;
                        return;
                    }
                    setTimeout(() => {
                        setStatus('', false);
                        btn.disabled = false;
                        fetchHistory();
                    }, 8000);
                })
                .catch((err) => {
                    setStatus('Error al contactar con el servidor (' + err.message + ').', true);
                    btn.disabled = false;
                });
        });

        document.querySelectorAll('.btn-chip').forEach((btn) => {
            btn.addEventListener('click', () => {
                clearActiveChip();
                btn.classList.add('active');
                const days = btn.getAttribute('data-days');
                const fromInput = document.getElementById('dateFrom');
                const toInput = document.getElementById('dateTo');

                if (days === 'all') {
                    fromInput.value = '';
                    toInput.value = '';
                } else {
                    const n = Number(days);
                    const end = new Date();
                    const start = new Date();
                    if (n > 0) {
                        start.setDate(end.getDate() - (n - 1));
                    }
                    fromInput.value = formatDateInput(start);
                    toInput.value = formatDateInput(end);
                }
                fetchHistory();
            });
        });

        window.addEventListener('message', (event) => {
            if (event.data && event.data.nodeid && event.data.nodeid !== nodeId) {
                nodeId = event.data.nodeid;
                fetchHistory();
            }
        });
    }

    document.addEventListener('DOMContentLoaded', () => {
        initMap();
        bindEvents();

        const params = new URLSearchParams(window.location.search);
        const queryNodeId = params.get('nodeid');
        const allBtn = document.querySelector('.btn-chip[data-days="all"]');
        if (allBtn) allBtn.classList.add('active');

        if (queryNodeId) {
            nodeId = queryNodeId;
            fetchHistory();
        } else {
            setStatus('Esperando identificador del equipo...', false);
        }
    });
})();
