/**
 * Interactive Overview Real Estate Price Map (Leaflet + CartoDB Positron / OSM)
 * Zero API keys required; supports cached coords + live browser geocoding fallback.
 */
(function (global) {
  let mapInstance = null;
  let currentTileLayer = null;
  let tileStyle = 'nlsc'; // 'nlsc' (內政部臺灣通用電子地圖，免Key) | 'osm' (OpenStreetMap，免Key)
  const markerMap = new Map();
  const geocodeAttempted = new Set();

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtSign(v, d = 1) {
    if (v === null || v === undefined || Number.isNaN(v)) return '-';
    const s = Number(v).toFixed(d);
    return v > 0 ? `+${s}` : s;
  }

  function priceTierClass(avgPrice) {
    if (!avgPrice) return 'tier-mid';
    if (avgPrice >= 78) return 'tier-high';
    if (avgPrice >= 62) return 'tier-upper';
    if (avgPrice >= 45) return 'tier-mid';
    return 'tier-low';
  }

  function createTileLayer(style) {
    const L = global.L;
    if (style === 'osm') {
      return L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
        maxZoom: 19,
        attribution: '&copy; OpenStreetMap contributors',
      });
    }
    // 內政部國土測繪中心臺灣通用電子地圖（完全免費、免 API Key、全繁體中文台灣路名最精準）
    return L.tileLayer('https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}', {
      maxZoom: 19,
      attribution: '&copy; <a href="https://maps.nlsc.gov.tw/" target="_blank" rel="noopener">內政部國土測繪中心</a>',
    });
  }

  async function geocodeAddressBrowser(query) {
    if (!query) return null;
    // 1. ArcGIS World Geocoder (free, CORS-enabled, strong Taiwan street accuracy)
    try {
      const url = `https://geocode.arcgis.com/arcgis/rest/services/World/GeocodeServer/findAddressCandidates?SingleLine=${encodeURIComponent(query)}&countryCode=TWN&maxLocations=1&f=json`;
      const resp = await fetch(url);
      if (resp.ok) {
        const data = await resp.json();
        const cand = data.candidates?.[0];
        if (cand && cand.score >= 65 && cand.location) {
          const lat = Number(cand.location.y);
          const lng = Number(cand.location.x);
          if (lat >= 21.5 && lat <= 25.6 && lng >= 119.0 && lng <= 122.3) {
            return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
          }
        }
      }
    } catch {
      // ignore & fallback
    }

    // 2. OpenStreetMap Nominatim fallback
    try {
      const url = `https://nominatim.openstreetmap.org/search?format=json&countrycodes=tw&limit=1&q=${encodeURIComponent(query)}`;
      const resp = await fetch(url, { headers: { Accept: 'application/json' } });
      if (resp.ok) {
        const arr = await resp.json();
        if (arr && arr[0]) {
          const lat = Number(arr[0].lat);
          const lng = Number(arr[0].lon);
          if (lat >= 21.5 && lat <= 25.6 && lng >= 119.0 && lng <= 122.3) {
            return { lat: Number(lat.toFixed(6)), lng: Number(lng.toFixed(6)) };
          }
        }
      }
    } catch {
      // ignore
    }
    return null;
  }

  function renderOverviewMap(container, summaries, rawProjects, opts) {
    const { onSelectProject, serverOnline = false } = opts;
    const L = global.L;

    if (!L) {
      container.innerHTML = `<div class="map-offline-note">地圖圖資元件未能載入（可能處於離線狀態），下方建案總覽卡片仍可正常瀏覽與分析。</div>`;
      return;
    }

    // Ensure map canvas DOM exists
    let canvasEl = container.querySelector('.overview-map-canvas');
    if (!canvasEl) {
      container.innerHTML = `
        <div class="map-toolbar">
          <div class="map-legend">
            <span class="map-dot tier-low"></span> &lt;45萬
            <span class="map-dot tier-mid"></span> 45–62萬
            <span class="map-dot tier-upper"></span> 62–78萬
            <span class="map-dot tier-high"></span> 78萬+
            <span id="map-geocode-status" class="map-status-txt"></span>
          </div>
          <div class="seg-group seg-sm" id="map-tile-seg">
            <button class="seg-btn ${tileStyle === 'nlsc' ? 'active' : ''}" data-tile="nlsc">台灣電子地圖</button>
            <button class="seg-btn ${tileStyle === 'osm' ? 'active' : ''}" data-tile="osm">OpenStreetMap</button>
          </div>
        </div>
        <div class="overview-map-canvas"></div>
      `;
      canvasEl = container.querySelector('.overview-map-canvas');
      mapInstance = L.map(canvasEl, {
        center: [25.05, 121.55],
        zoom: 13,
        scrollWheelZoom: true,
        zoomControl: true,
      });
      currentTileLayer = createTileLayer(tileStyle).addTo(mapInstance);

      container.querySelectorAll('#map-tile-seg .seg-btn').forEach(btn => {
        btn.addEventListener('click', () => {
          tileStyle = btn.dataset.tile;
          container.querySelectorAll('#map-tile-seg .seg-btn').forEach(b => b.classList.toggle('active', b === btn));
          if (currentTileLayer) mapInstance.removeLayer(currentTileLayer);
          currentTileLayer = createTileLayer(tileStyle).addTo(mapInstance);
        });
      });
    }

    // Clear old markers
    for (const m of markerMap.values()) {
      mapInstance.removeLayer(m);
    }
    markerMap.clear();

    const projById = new Map(rawProjects.map(p => [p.id, p]));
    const boundsPts = [];
    const missingGeo = [];

    for (const s of summaries) {
      const rawP = projById.get(s.id);
      if (!rawP) continue;
      if (rawP.coords && rawP.coords.lat != null && rawP.coords.lng != null) {
        const { lat, lng } = rawP.coords;
        boundsPts.push([lat, lng]);
        addProjectMarker(s, rawP, lat, lng, onSelectProject);
      } else {
        missingGeo.push({ s, rawP });
      }
    }

    // Force Leaflet to recalculate size after section becomes visible
    setTimeout(() => {
      if (!mapInstance) return;
      mapInstance.invalidateSize();
      if (boundsPts.length === 1) {
        mapInstance.setView(boundsPts[0], 15, { animate: false });
      } else if (boundsPts.length > 1) {
        mapInstance.fitBounds(boundsPts, { padding: [52, 52], maxZoom: 16, animate: false });
      }
    }, 60);

    // Auto-geocode any uncached projects in background
    const toFetch = missingGeo.filter(item => !geocodeAttempted.has(item.rawP.id));
    if (toFetch.length) {
      const statusEl = container.querySelector('#map-geocode-status');
      if (statusEl) statusEl.textContent = `正在自動定位 ${toFetch.length} 個新建案...`;

      (async () => {
        let added = 0;
        for (const { s, rawP } of toFetch) {
          geocodeAttempted.add(rawP.id);
          const queries = [];
          if (rawP.representative_address) queries.push(rawP.representative_address);
          if (rawP.location && rawP.official_name) queries.push(`${rawP.location} ${rawP.official_name}`);

          let found = null;
          for (const q of queries) {
            found = await geocodeAddressBrowser(q);
            if (found) break;
          }
          if (found) {
            rawP.coords = found;
            added++;
            boundsPts.push([found.lat, found.lng]);
            addProjectMarker(s, rawP, found.lat, found.lng, onSelectProject);

            // Persist automatically to locations.json when running on local server (never for client previews!)
            if (serverOnline && !rawP.is_client_preview) {
              fetch('/api/save-location', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  projectId: rawP.id,
                  isPrivate: Boolean(rawP.is_private),
                  lat: found.lat,
                  lng: found.lng,
                  address: rawP.representative_address || '',
                }),
              }).catch(() => {});
            }
          }
        }
        if (statusEl) statusEl.textContent = '';
        if (added > 0 && mapInstance && boundsPts.length) {
          if (boundsPts.length === 1) mapInstance.setView(boundsPts[0], 15);
          else mapInstance.fitBounds(boundsPts, { padding: [52, 52], maxZoom: 16 });
        }
      })();
    }
  }

  function addProjectMarker(s, rawP, lat, lng, onSelectProject) {
    const L = global.L;
    if (!mapInstance || !L) return;

    const tier = priceTierClass(s.avgAdj);
    const badgeDot = rawP.is_client_preview
      ? '<span class="pin-badge preview">預覽</span>'
      : (rawP.is_private ? '<span class="pin-badge priv">私</span>' : '');

    const icon = L.divIcon({
      className: 'hpt-map-pin-wrap',
      html: `
        <div class="hpt-map-pin ${tier}" data-pid="${esc(s.id)}">
          <div class="pin-name">${esc(s.name)}${badgeDot}</div>
          <div class="pin-price">${s.avgAdj != null ? s.avgAdj.toFixed(1) : '-'} <small>萬/坪</small></div>
        </div>
      `,
      iconSize: [0, 0],
      iconAnchor: [0, 0],
      popupAnchor: [0, -48],
    });

    const marker = L.marker([lat, lng], { icon }).addTo(mapInstance);
    const popupHtml = `
      <div class="map-popup-card">
        <div class="mp-title">${esc(s.name)}</div>
        <div class="mp-sub">${esc(rawP.representative_address || s.location || '')}${s.completion_date ? ` · 完工 ${esc(s.completion_date)}` : ''}</div>
        <div class="mp-grid">
          <div><span>校正均價</span><b>${s.avgAdj ?? '-'} 萬/坪</b></div>
          <div><span>年化漲幅</span><b>${fmtSign(s.annualizedPct, 1)}%</b></div>
          <div><span>相對最低戶</span><b class="txt-neg">${esc(s.cheapestUnit)} (${fmtSign(s.cheapestDelta, 1)})</b></div>
          <div><span>有效戶數</span><b>${s.activeCount} 戶 / ${s.unitCount} 戶別</b></div>
        </div>
        <button class="btn btn-primary btn-mp-open" data-open-pid="${esc(s.id)}">進入深度價差分析 →</button>
      </div>
    `;
    marker.bindPopup(popupHtml, { maxWidth: 270, minWidth: 230 });

    marker.on('popupopen', (e) => {
      const btn = e.popup.getElement()?.querySelector('[data-open-pid]');
      if (btn && onSelectProject) {
        btn.addEventListener('click', () => onSelectProject(s.id));
      }
    });

    markerMap.set(s.id, marker);
  }

  function highlightProject(projectId, panTo = false) {
    for (const [pid, marker] of markerMap.entries()) {
      const el = marker.getElement()?.querySelector('.hpt-map-pin');
      if (el) el.classList.toggle('is-active', pid === projectId);
      if (pid === projectId) {
        marker.setZIndexOffset(800);
        if (panTo && mapInstance) {
          mapInstance.panTo(marker.getLatLng(), { animate: true, duration: 0.35 });
        }
      } else {
        marker.setZIndexOffset(0);
      }
    }
  }

  global.HPTMap = {
    renderOverviewMap,
    highlightProject,
  };
})(typeof window !== 'undefined' ? window : globalThis);
