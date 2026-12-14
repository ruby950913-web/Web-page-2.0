(() => {
  "use strict";

  const STORAGE_BOOKMARKS_KEY = "medcare_expo_bookmarks_v1";
  const STORAGE_PINNED_LIVE_KEY = "medcare_expo_pinned_live_v1";
  const CATEGORIES = ["輔具", "長照", "遠距醫療", "智慧醫療"];

  const state = {
    meta: {},
    exhibitions: [],
    selectedCategories: new Set(),
    region: "all",
    timeRange: "upcoming",
    month: "all",
    sortOrder: "date-asc",
    searchQuery: "",
    bookmarkOnly: false,
    viewMode: "grid",
    bookmarks: new Set(loadJsonStorage(STORAGE_BOOKMARKS_KEY, [])),
    pinnedLive: loadJsonStorage(STORAGE_PINNED_LIVE_KEY, []),
    liveSearchCache: [],
    selectedTransitId: null,
    routeAId: null,
    routeBId: null,
    activeStudioTab: "transit",
  };

  // Map handles
  let leafletMap = null;
  let activeBaseLayer = null;
  let activeBasemapKey = "openfreemap";
  let userPickedBasemap = false;
  let markersLayer = null;
  let routeLayer = null;
  const markerById = new Map();

  // ---------- Helpers ----------
  function loadJsonStorage(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function saveJsonStorage(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage quota errors
    }
  }

  function escapeHtml(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function tokenizeQuery(query) {
    return String(query || "")
      .trim()
      .split(/\s+/)
      .filter(Boolean);
  }

  function highlightText(text, query) {
    const safe = escapeHtml(text);
    const terms = tokenizeQuery(query);
    if (!terms.length) return safe;
    const pattern = terms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
    const regex = new RegExp(`(${pattern})`, "gi");
    return safe.replace(regex, "<mark>$1</mark>");
  }

  function parseIsoDate(dateStr) {
    if (!dateStr) return null;
    const d = new Date(`${dateStr}T00:00:00`);
    return Number.isNaN(d.getTime()) ? null : d;
  }

  function getTodayStart() {
    const now = new Date();
    return new Date(now.getFullYear(), now.getMonth(), now.getDate());
  }

  function diffDays(fromDate, toDate) {
    return Math.round((toDate - fromDate) / 86400000);
  }

  function getExhibitionStatus(expo) {
    const today = getTodayStart();
    const start = parseIsoDate(expo.startDate);
    const end = parseIsoDate(expo.endDate || expo.startDate);

    if (!start) return { code: "tbd", label: "檔期確認中", daysUntil: 9999, cls: "" };
    if (today >= start && today <= end) return { code: "live", label: "展出中", daysUntil: 0, cls: "live" };
    if (today > end) return { code: "ended", label: "已結束", daysUntil: -1, cls: "ended" };
    const days = diffDays(today, start);
    return {
      code: "upcoming",
      label: days === 0 ? "今日開展" : `還有 ${days} 天`,
      daysUntil: days,
      cls: "",
    };
  }

  function formatDateRange(startDate, endDate) {
    if (!startDate) return "檔期更新中";
    if (!endDate || startDate === endDate) return startDate;
    return `${startDate} ~ ${endDate}`;
  }

  function formatDateTimeTw(isoStr) {
    if (!isoStr) return "尚未記錄";
    const d = new Date(isoStr);
    if (Number.isNaN(d.getTime())) return isoStr;
    return d.toLocaleString("zh-TW", {
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    });
  }

  function computeNextSyncDate(meta) {
    if (meta.nextScheduledUpdate) {
      const next = new Date(meta.nextScheduledUpdate);
      if (!Number.isNaN(next.getTime()) && next > new Date()) return next;
    }
    const interval = Number(meta.intervalDays) || 3;
    const base = meta.lastUpdated ? new Date(meta.lastUpdated) : new Date();
    const next = new Date(base.getTime() + interval * 86400000);
    while (next <= new Date()) {
      next.setTime(next.getTime() + interval * 86400000);
    }
    return next;
  }

  function inferCategoriesFromText(text) {
    const lower = String(text || "").toLowerCase();
    const matched = [];
    if (/輔具|復健|輪椅|義肢|無障礙|assistive|rehab|rehacare|exoskeleton|mobility/i.test(lower)) matched.push("輔具");
    if (/長照|照護|銀髮|高齡|養老|介護|caretex|care show|long-term care|elder/i.test(lower)) matched.push("長照");
    if (/遠距|遠端|telemedicine|telehealth|remote patient|mhealth|虛擬醫療/i.test(lower)) matched.push("遠距醫療");
    if (/智慧醫療|數位醫療|醫療科技|ai醫療|smart health|digital health|himss|medica|health it|whx/i.test(lower)) matched.push("智慧醫療");
    return matched.length ? matched : ["智慧醫療"];
  }

  function isLikelyExhibition(text) {
    const includeRe = /(展覽|博覽會|大展|特展|展會|醫療展|照護展|輔具展|expo|exhibition|trade fair|trade show|medica|rehacare|himss|atlife|caretex|care show)/i;
    const excludeRe = /(股價|盤中|漲停|跌停|財報|營收|招募徵才|判決|車禍)/i;
    return includeRe.test(text) && !excludeRe.test(text);
  }

  function hashCode(str) {
    let h = 0;
    for (let i = 0; i < str.length; i += 1) {
      h = (Math.imul(31, h) + str.charCodeAt(i)) | 0;
    }
    return h;
  }

  // ---------- Geo & Route Math ----------
  function hasCoords(ex) {
    return typeof ex?.lat === "number" && typeof ex?.lng === "number" && !Number.isNaN(ex.lat) && !Number.isNaN(ex.lng);
  }

  function haversineKm(lat1, lng1, lat2, lng2) {
    const R = 6371;
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a =
      Math.sin(dLat / 2) ** 2 +
      Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function timeStrToMins(str, fallbackMins) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(str || "").trim());
    if (!m) return fallbackMins;
    return Number(m[1]) * 60 + Number(m[2]);
  }

  function minsToTimeStr(totalMins) {
    const clamped = Math.max(0, Math.round(totalMins));
    const hh = Math.floor(clamped / 60) % 24;
    const mm = clamped % 60;
    return `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  }

  function getDateOverlap(a, b) {
    const aStart = parseIsoDate(a.startDate);
    const aEnd = parseIsoDate(a.endDate || a.startDate);
    const bStart = parseIsoDate(b.startDate);
    const bEnd = parseIsoDate(b.endDate || b.startDate);
    if (!aStart || !aEnd || !bStart || !bEnd) return { overlaps: false, days: 0 };
    const start = aStart > bStart ? aStart : bStart;
    const end = aEnd < bEnd ? aEnd : bEnd;
    if (start > end) return { overlaps: false, days: 0 };
    const days = diffDays(start, end) + 1;
    return {
      overlaps: true,
      days,
      startStr: start.toISOString().slice(0, 10),
      endStr: end.toISOString().slice(0, 10),
    };
  }

  function estimateTransitBetween(a, b, km) {
    if (km < 0.15) {
      return {
        feasibleOneDay: true,
        minutes: 5,
        mode: "同館區上下樓／步行直達",
        detail: "兩展位於同一展覽館區內，可直接搭手扶梯或電梯換展廳，幾乎零移動成本。",
      };
    }
    if (km < 0.8) {
      return {
        feasibleOneDay: true,
        minutes: 8,
        mode: "地下連通道／平面步行",
        detail: "兩展館緊鄰（例如南港展覽館一館 ↔ 二館），走地下連通道或經貿二路步行約 5–8 分鐘即可抵達，建議中間安排 45 分鐘午餐休息。",
      };
    }
    if (km < 8) {
      return {
        feasibleOneDay: true,
        minutes: 25,
        mode: "市區捷運／計程車",
        detail: `兩展場相距約 ${km.toFixed(1)} 公里，搭地鐵／捷運或計程車約 20–30 分鐘可銜接，一日雙展十分輕鬆。`,
      };
    }
    if (km < 45) {
      return {
        feasibleOneDay: true,
        minutes: 45,
        mode: "都會捷運／通勤鐵路",
        detail: `兩展場位於同都會區（相距約 ${km.toFixed(1)} 公里），建議搭捷運或通勤電車轉乘，預留 45–60 分鐘跨場與用餐時間。`,
      };
    }
    if (a.country === b.country && km < 450) {
      const hsrMins = a.country === "台灣" ? 115 : Math.round(50 + km * 0.35);
      return {
        feasibleOneDay: true,
        minutes: hsrMins,
        mode: a.country === "台灣" ? "高鐵＋捷運跨縣市一日圈" : "高速鐵路跨城接駁",
        detail: `兩地相距約 ${km.toFixed(0)} 公里（${a.city} ↔ ${b.city}），搭高鐵或新幹線搭配市區捷運約 ${(hsrMins / 60).toFixed(1)} 小時可達，需把握上午場提早出發。`,
      };
    }
    return {
      feasibleOneDay: false,
      minutes: Math.round(180 + km / 12),
      mode: "跨國／遠距離航空移動",
      detail: `兩展跨越不同國家或遠距城市（直線約 ${km.toFixed(0)} 公里），無法於同一日內輕鬆往返看展，建議分開兩天或安排跨日行程。`,
    };
  }

  function scoreVisitOrder(first, second, transitMinutes) {
    const firstOpen = timeStrToMins(first.openTime, 600);
    const firstClose = timeStrToMins(first.closeTime, 1080);
    const secondOpen = timeStrToMins(second.openTime, 600);
    const secondClose = timeStrToMins(second.closeTime, 1080);

    const dur1 = Math.round((Number(first.recommendedHours) || 3) * 60);
    const dur2 = Math.round((Number(second.recommendedHours) || 3) * 60);

    const start1 = Math.max(firstOpen, 570); // 09:30 or opening time
    const end1 = Math.min(firstClose, start1 + dur1);
    const actualDur1 = Math.max(90, end1 - start1);

    const lunchBuffer = transitMinutes <= 20 ? 45 : 30;
    const depart1 = start1 + actualDur1;
    const arrive2 = Math.max(secondOpen, depart1 + transitMinutes + lunchBuffer);
    const end2 = Math.min(secondClose, arrive2 + dur2);
    const actualDur2 = end2 - arrive2;

    let score = 0;
    const reasons = [];

    // Favor starting earlier when first venue opens earlier
    if (firstOpen < secondOpen) {
      score += 25;
      reasons.push(`「${first.city}」第 1 場較早開館（${first.openTime || "09:30"}），可搶先入場避開人潮`);
    }
    // Favor placing larger flagship expo in the morning
    if ((Number(first.recommendedHours) || 3) > (Number(second.recommendedHours) || 3)) {
      score += 18;
      reasons.push("將規模較大、需時較長的重點展排在上午，體力最佳且可逛足主要展區");
    }
    // Favor finishing before second venue closes with comfortable margin
    if (actualDur2 >= 120) {
      score += 30;
    } else {
      score -= 40;
      reasons.push("提醒：下午場剩餘可逛時間較緊湊");
    }
    // Slight tie-breaker for domestic/earlier closing first if tight
    if (secondClose > firstClose) {
      score += 12;
      reasons.push(`第 2 場閉館較晚（${second.closeTime || "18:00"}），下午移動後仍有充裕時間`);
    }

    return {
      first,
      second,
      score,
      start1,
      depart1,
      arrive2,
      end2,
      actualDur1,
      actualDur2,
      lunchBuffer,
      reasons,
    };
  }

  // ---------- Data Loading ----------
  async function loadData() {
    let payload = null;
    try {
      const res = await fetch("data/exhibitions.json", { cache: "no-store" });
      if (res.ok) payload = await res.json();
    } catch {
      // Expected when opened directly via file://
    }

    if (!payload && window.__EXHIBITIONS_DATA__) {
      payload = window.__EXHIBITIONS_DATA__;
    }

    if (!payload) {
      payload = { meta: { intervalDays: 3, sources: [] }, exhibitions: [] };
    }

    state.meta = payload.meta || {};
    const baseItems = Array.isArray(payload.exhibitions) ? payload.exhibitions : [];
    const mergedMap = new Map();
    for (const item of [...baseItems, ...state.pinnedLive]) {
      if (item && item.id) mergedMap.set(item.id, item);
    }
    state.exhibitions = Array.from(mergedMap.values());

    // Initialize default transit & route picks
    if (!state.selectedTransitId && state.exhibitions.length) {
      const atlife = state.exhibitions.find((e) => e.id === "atlife-taiwan-2027");
      state.selectedTransitId = (atlife || state.exhibitions[0]).id;
    }
    if (!state.routeAId || !state.routeBId) {
      const hasAtlife = state.exhibitions.some((e) => e.id === "atlife-taiwan-2027");
      const hasTaispo = state.exhibitions.some((e) => e.id === "taispo-2027");
      if (hasAtlife && hasTaispo) {
        state.routeAId = "atlife-taiwan-2027";
        state.routeBId = "taispo-2027";
      } else if (state.exhibitions.length >= 2) {
        state.routeAId = state.exhibitions[0].id;
        state.routeBId = state.exhibitions[1].id;
      }
    }

    populateMonthFilter();
    populateStudioSelects();
    renderSyncBadges();
    initMap();
    renderAll();
    renderTransitDetails();
    renderTwoExpoPlan(false);
  }

  function populateMonthFilter() {
    const select = document.getElementById("monthFilter");
    const months = new Set();
    for (const ex of state.exhibitions) {
      if (ex.startDate && ex.startDate.length >= 7) months.add(ex.startDate.slice(0, 7));
    }
    const sorted = Array.from(months).sort();
    select.innerHTML = `<option value="all">全部月份</option>`;
    for (const m of sorted) {
      const [y, mm] = m.split("-");
      const opt = document.createElement("option");
      opt.value = m;
      opt.textContent = `${y} 年 ${Number(mm)} 月`;
      select.appendChild(opt);
    }
  }

  function populateStudioSelects() {
    const optsHtml = state.exhibitions
      .map(
        (ex) =>
          `<option value="${escapeHtml(ex.id)}">${ex.region === "國內" ? "🇹🇼" : "🌏"} ${escapeHtml(ex.title)} (${escapeHtml(ex.startDate || "待定")})</option>`
      )
      .join("");

    const transitSel = document.getElementById("transitExpoSelect");
    const routeASel = document.getElementById("routeExpoA");
    const routeBSel = document.getElementById("routeExpoB");

    transitSel.innerHTML = optsHtml;
    routeASel.innerHTML = optsHtml;
    routeBSel.innerHTML = optsHtml;

    if (state.selectedTransitId) transitSel.value = state.selectedTransitId;
    if (state.routeAId) routeASel.value = state.routeAId;
    if (state.routeBId) routeBSel.value = state.routeBId;
  }

  function renderSyncBadges() {
    const lastUpdatedEl = document.getElementById("lastUpdatedBadge");
    const nextSyncEl = document.getElementById("nextSyncBadge");
    const shortEl = document.getElementById("syncStatusShort");

    const interval = state.meta.intervalDays || 3;
    lastUpdatedEl.textContent = `上次自動抓取：${formatDateTimeTw(state.meta.lastUpdated)}`;

    const nextDate = computeNextSyncDate(state.meta);
    const hoursLeft = Math.max(1, Math.round((nextDate - new Date()) / 3600000));
    const daysLeft = Math.floor(hoursLeft / 24);
    const remHours = hoursLeft % 24;
    const etaText = daysLeft > 0 ? `${daysLeft} 天 ${remHours} 小時後` : `${hoursLeft} 小時後`;
    nextSyncEl.textContent = `下次自動更新：${etaText}`;
    shortEl.textContent = `每 ${interval} 天自動更新`;
  }

  // ---------- Interactive Map (Leaflet with Zero-403 Tile Fallback) ----------
  function createDreamGridLayer() {
    const DreamGrid = L.GridLayer.extend({
      createTile(coords) {
        const tile = document.createElement("canvas");
        const size = this.getTileSize();
        tile.width = size.x;
        tile.height = size.y;
        const ctx = tile.getContext("2d");

        const grad = ctx.createLinearGradient(0, 0, size.x, size.y);
        grad.addColorStop(0, "#eef4ff");
        grad.addColorStop(1, "#f3edff");
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, size.x, size.y);

        ctx.strokeStyle = "rgba(129, 140, 248, 0.22)";
        ctx.lineWidth = 1;
        ctx.strokeRect(0, 0, size.x, size.y);

        ctx.beginPath();
        ctx.moveTo(size.x / 2, 0);
        ctx.lineTo(size.x / 2, size.y);
        ctx.moveTo(0, size.y / 2);
        ctx.lineTo(size.x, size.y / 2);
        ctx.strokeStyle = "rgba(167, 139, 250, 0.14)";
        ctx.stroke();

        ctx.fillStyle = "rgba(99, 102, 241, 0.35)";
        ctx.font = "10px monospace";
        ctx.fillText(`z${coords.z} (${coords.x},${coords.y})`, 8, 16);
        return tile;
      },
    });
    return new DreamGrid();
  }

  function hasWebGL() {
    try {
      const c = document.createElement("canvas");
      return Boolean(c.getContext("webgl") || c.getContext("webgl2"));
    } catch {
      return false;
    }
  }

  function createBaseLayer(key) {
    if (key === "openfreemap" && typeof L.maplibreGL === "function" && hasWebGL()) {
      return L.maplibreGL({
        style: "https://tiles.openfreemap.org/styles/liberty",
        attribution: '&copy; <a href="https://openfreemap.org">OpenFreeMap</a> &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
      });
    }

    if (key === "nlsc") {
      const nlsc = L.tileLayer("https://wmts.nlsc.gov.tw/wmts/EMAP/default/GoogleMapsCompatible/{z}/{y}/{x}", {
        maxZoom: 19,
        minZoom: 5,
        attribution: '&copy; <a href="https://maps.nlsc.gov.tw/">內政部國土測繪中心</a>',
      });
      let errCount = 0;
      nlsc.on("tileerror", () => {
        errCount += 1;
        if (errCount >= 4 && activeBasemapKey === "nlsc") {
          setBasemap("osmfr", false);
        }
      });
      return nlsc;
    }

    // Keyless OpenStreetMap France raster layer + OpenMaps fallback + offline DreamGrid
    const osmFr = L.tileLayer("https://{s}.tile.openstreetmap.fr/osmfr/{z}/{x}/{y}.png", {
      maxZoom: 20,
      attribution: '&copy; OpenStreetMap France | &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
    });
    let osmFrErr = 0;
    let switchedFallback = false;
    osmFr.on("tileerror", () => {
      osmFrErr += 1;
      if (!switchedFallback && osmFrErr >= 4) {
        switchedFallback = true;
        if (leafletMap && activeBaseLayer === osmFr) {
          leafletMap.removeLayer(osmFr);
          const topo = L.tileLayer("https://tile.openmaps.fr/opentopomap/{z}/{x}/{y}.png", {
            maxZoom: 17,
            attribution: '&copy; OpenTopoMap (CC-BY-SA)',
          });
          let topoErr = 0;
          topo.on("tileerror", () => {
            topoErr += 1;
            if (topoErr >= 4 && leafletMap && activeBaseLayer === topo) {
              leafletMap.removeLayer(topo);
              activeBaseLayer = createDreamGridLayer();
              activeBaseLayer.addTo(leafletMap);
            }
          });
          activeBaseLayer = topo;
          topo.addTo(leafletMap);
        }
      }
    });
    return osmFr;
  }

  function attachBasemapSafety(layer, key) {
    if (key === "openfreemap" && layer && typeof layer.getMaplibreMap === "function") {
      try {
        const ml = layer.getMaplibreMap();
        if (ml) {
          let mlErr = 0;
          ml.on("error", () => {
            mlErr += 1;
            if (mlErr >= 3 && activeBasemapKey === "openfreemap") {
              setBasemap("osmfr", false);
            }
          });
        }
      } catch {
        // Ignore if maplibre map handle unavailable
      }
    }
  }

  function setBasemap(key, isUserAction = true) {
    if (isUserAction) userPickedBasemap = true;
    activeBasemapKey = key;

    document.querySelectorAll(".basemap-btn").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.basemap === key);
    });

    if (!leafletMap) return;
    if (activeBaseLayer && leafletMap.hasLayer(activeBaseLayer)) {
      leafletMap.removeLayer(activeBaseLayer);
    }
    activeBaseLayer = createBaseLayer(key);
    activeBaseLayer.addTo(leafletMap);
    attachBasemapSafety(activeBaseLayer, key);
  }

  function initMap() {
    const mapEl = document.getElementById("expoMap");
    const fallbackEl = document.getElementById("mapFallback");
    if (typeof window.L === "undefined") {
      mapEl.classList.add("hidden");
      fallbackEl.classList.remove("hidden");
      return;
    }

    mapEl.classList.remove("hidden");
    fallbackEl.classList.add("hidden");

    if (leafletMap) return;
    leafletMap = L.map("expoMap", {
      center: [24.2, 121.0],
      zoom: 6,
      scrollWheelZoom: true,
    });

    // Start immediately with OpenFreeMap if ready, else keyless OSM-FR until MapLibre loads
    const initialKey = typeof L.maplibreGL === "function" && hasWebGL() ? "openfreemap" : "osmfr";
    activeBaseLayer = createBaseLayer(initialKey);
    activeBaseLayer.addTo(leafletMap);
    attachBasemapSafety(activeBaseLayer, initialKey);

    markersLayer = L.layerGroup().addTo(leafletMap);
    routeLayer = L.layerGroup().addTo(leafletMap);
  }

  window.__onLeafletReady = () => {
    initMap();
    if (state.exhibitions.length) {
      renderMapMarkers(getFilteredExhibitions());
      if (state.activeStudioTab === "planner") {
        renderTwoExpoPlan(true);
      }
    }
  };

  window.__onMapLibreReady = () => {
    if (leafletMap && !userPickedBasemap && typeof L.maplibreGL === "function" && hasWebGL()) {
      setBasemap("openfreemap", false);
    }
  };

  function renderMapMarkers(list) {
    if (!leafletMap || !markersLayer) return;
    markersLayer.clearLayers();
    markerById.clear();

    const coordItems = list.filter(hasCoords);
    // Offset overlapping coordinates slightly so co-located venues (like TaiNEX 1 at same lat/lng) stay clickable
    const coordCount = new Map();

    for (const ex of coordItems) {
      const key = `${ex.lat.toFixed(4)},${ex.lng.toFixed(4)}`;
      const idx = coordCount.get(key) || 0;
      coordCount.set(key, idx + 1);
      const jitterLat = ex.lat + idx * 0.00045;
      const jitterLng = ex.lng + idx * 0.00055;

      const pinClass = ex.region === "國內" ? "pin-domestic" : "pin-intl";
      const icon = L.divIcon({
        className: "",
        html: `<div class="custom-expo-pin ${pinClass}"><span>${ex.region === "國內" ? "🏥" : "🌐"}</span></div>`,
        iconSize: [30, 30],
        iconAnchor: [15, 30],
        popupAnchor: [0, -28],
      });

      const marker = L.marker([jitterLat, jitterLng], { icon });
      const popupHtml = `
        <div style="min-width:210px;font-family:var(--font-sans);">
          <div style="font-size:0.75rem;font-weight:700;color:#6366f1;margin-bottom:3px;">
            ${ex.region === "國內" ? "🇹🇼 國內" : `🌏 ${escapeHtml(ex.country || "")}`}・${escapeHtml(formatDateRange(ex.startDate, ex.endDate))}
          </div>
          <div style="font-weight:700;font-size:0.92rem;margin-bottom:4px;">${escapeHtml(ex.title)}</div>
          <div style="font-size:0.78rem;color:#4a4575;margin-bottom:8px;">📍 ${escapeHtml(ex.venue)}</div>
          <div style="display:flex;gap:6px;flex-wrap:wrap;">
            <button type="button" class="mini-btn mini-btn-primary" onclick="window.__medcareFocusTransit('${escapeHtml(ex.id)}')">查看抵達方式</button>
            <button type="button" class="mini-btn" onclick="window.__medcareSetRoute('${escapeHtml(ex.id)}')">設為雙展起點</button>
          </div>
        </div>
      `;
      marker.bindPopup(popupHtml);
      marker.on("click", () => {
        state.selectedTransitId = ex.id;
        document.getElementById("transitExpoSelect").value = ex.id;
        renderTransitDetails();
      });
      marker.addTo(markersLayer);
      markerById.set(ex.id, marker);
    }

    if (coordItems.length && (!routeLayer || routeLayer.getLayers().length === 0)) {
      const bounds = L.latLngBounds(coordItems.map((e) => [e.lat, e.lng]));
      leafletMap.fitBounds(bounds.pad(0.22), { maxZoom: 12 });
    }
  }

  function focusExpoOnMap(id, switchToTransit = true) {
    const ex = state.exhibitions.find((e) => e.id === id);
    if (!ex) return;

    state.selectedTransitId = ex.id;
    document.getElementById("transitExpoSelect").value = ex.id;
    renderTransitDetails();

    if (switchToTransit) switchStudioTab("transit");

    document.getElementById("mapRouteStudio").scrollIntoView({ behavior: "smooth", block: "start" });

    if (leafletMap && hasCoords(ex)) {
      leafletMap.flyTo([ex.lat, ex.lng], 15, { duration: 0.9 });
      const marker = markerById.get(ex.id);
      if (marker) {
        setTimeout(() => marker.openPopup(), 450);
      }
    }
  }

  function switchStudioTab(tabName) {
    state.activeStudioTab = tabName;
    document.querySelectorAll(".studio-tab").forEach((btn) => {
      const active = btn.dataset.tab === tabName;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
    });
    document.getElementById("tabTransit").classList.toggle("hidden", tabName !== "transit");
    document.getElementById("tabPlanner").classList.toggle("hidden", tabName !== "planner");
  }

  function renderTransitDetails() {
    const box = document.getElementById("transitDetailsBox");
    const ex = state.exhibitions.find((e) => e.id === state.selectedTransitId);
    if (!ex) {
      box.innerHTML = `<p style="color:var(--ink-muted);">請從上方選擇展覽查看如何抵達。</p>`;
      return;
    }

    const t = ex.transit || {};
    const destQuery = encodeURIComponent(ex.address || `${ex.venue} ${ex.city} ${ex.country}`);
    const gmapDirUrl = hasCoords(ex)
      ? `https://www.google.com/maps/dir/?api=1&destination=${ex.lat},${ex.lng}`
      : `https://www.google.com/maps/search/?api=1&query=${destQuery}`;
    const appleMapUrl = hasCoords(ex)
      ? `https://maps.apple.com/?daddr=${ex.lat},${ex.lng}&q=${encodeURIComponent(ex.venue || ex.title)}`
      : `https://maps.apple.com/?q=${destQuery}`;

    box.innerHTML = `
      <div class="transit-venue-head">
        <h4>${escapeHtml(ex.title)}</h4>
        <div class="transit-venue-addr">
          📍 <strong>${escapeHtml(ex.venue || "")}</strong>（${escapeHtml(ex.address || `${ex.country || ""} ${ex.city || ""}`)}）<br/>
          🕒 展期：${escapeHtml(formatDateRange(ex.startDate, ex.endDate))} ｜ 開放：${escapeHtml(ex.openingHours || "依官網公告")}
        </div>
      </div>

      <div class="transit-grid">
        <div class="transit-item">
          <strong>🚇 捷運 / 地鐵 / 輕軌</strong>
          ${escapeHtml(t.metro || "請參考展館官方最新捷運接駁與出入口公告。")}
        </div>
        <div class="transit-item">
          <strong>🚄 高鐵 / 鐵路轉乘</strong>
          ${escapeHtml(t.rail || "可搭高鐵或幹線鐵路至該城市中央車站後轉乘地鐵前往。")}
        </div>
        <div class="transit-item">
          <strong>✈️ 機場前往方式</strong>
          ${escapeHtml(t.airport || "可利用機場快線或利木津巴士轉乘市區捷運抵達展館。")}
        </div>
        <div class="transit-item">
          <strong>🚗 自行開車與停車</strong>
          ${escapeHtml(t.driving || "展館周邊多設有大型付費停車場，大型展期建議優先搭乘大眾運輸。")}
        </div>
      </div>

      <div class="transit-actions">
        <a class="pill-btn pill-btn-primary" href="${gmapDirUrl}" target="_blank" rel="noopener noreferrer">Google Maps 導航抵達 ↗</a>
        <a class="pill-btn pill-btn-soft" href="${appleMapUrl}" target="_blank" rel="noopener noreferrer">Apple 地圖 ↗</a>
        <button type="button" class="pill-btn pill-btn-glass" id="transitSetAsABtn">🧭 設為雙展規劃起點</button>
      </div>
    `;

    document.getElementById("transitSetAsABtn").onclick = () => {
      state.routeAId = ex.id;
      document.getElementById("routeExpoA").value = ex.id;
      switchStudioTab("planner");
      renderTwoExpoPlan(true);
    };
  }

  // ---------- Two-Expo One-Day Optimal Route Planner ----------
  function clearRouteLayer() {
    if (routeLayer) routeLayer.clearLayers();
  }

  function drawRouteOnMap(first, second) {
    if (!leafletMap || !routeLayer) return;
    routeLayer.clearLayers();
    if (!hasCoords(first) || !hasCoords(second)) return;

    const p1 = [first.lat, first.lng];
    const sameSpot = Math.abs(first.lat - second.lat) < 0.0003 && Math.abs(first.lng - second.lng) < 0.0003;
    const p2 = sameSpot ? [second.lat + 0.0006, second.lng + 0.0007] : [second.lat, second.lng];

    const poly = L.polyline([p1, p2], {
      color: "#6366f1",
      weight: 4,
      opacity: 0.9,
      dashArray: "8, 8",
    });
    poly.addTo(routeLayer);

    const pin1 = L.marker(p1, {
      icon: L.divIcon({
        className: "",
        html: `<div class="route-step-pin">1</div>`,
        iconSize: [34, 34],
        iconAnchor: [17, 17],
      }),
      zIndexOffset: 900,
    }).bindPopup(`<strong>① 上午首站</strong><br/>${escapeHtml(first.title)}`);

    const pin2 = L.marker(p2, {
      icon: L.divIcon({
        className: "",
        html: `<div class="route-step-pin">2</div>`,
        iconSize: [34, 34],
        iconAnchor: [17, 17],
      }),
      zIndexOffset: 900,
    }).bindPopup(`<strong>② 下午次站</strong><br/>${escapeHtml(second.title)}`);

    pin1.addTo(routeLayer);
    pin2.addTo(routeLayer);

    const bounds = L.latLngBounds([p1, p2]);
    leafletMap.fitBounds(bounds.pad(sameSpot ? 0.6 : 0.3), { maxZoom: 16 });
  }

  function renderTwoExpoPlan(drawOnMap = true) {
    const out = document.getElementById("routePlanResult");
    const expoA = state.exhibitions.find((e) => e.id === state.routeAId);
    const expoB = state.exhibitions.find((e) => e.id === state.routeBId);

    if (!expoA || !expoB) {
      out.innerHTML = `<p style="color:var(--ink-muted);">請選擇兩個展覽以規劃一日最佳路程。</p>`;
      return;
    }

    if (expoA.id === expoB.id) {
      clearRouteLayer();
      out.innerHTML = `<div class="route-warning">⚠️ 您選擇了相同的展覽，請選擇兩個不同展覽以規劃一日雙展動線。</div>`;
      return;
    }

    const km = hasCoords(expoA) && hasCoords(expoB)
      ? haversineKm(expoA.lat, expoA.lng, expoB.lat, expoB.lng)
      : 10;

    const transit = estimateTransitBetween(expoA, expoB, km);
    const overlap = getDateOverlap(expoA, expoB);

    const planAB = scoreVisitOrder(expoA, expoB, transit.minutes);
    const planBA = scoreVisitOrder(expoB, expoA, transit.minutes);
    const best = planAB.score >= planBA.score ? planAB : planBA;
    const alt = best === planAB ? planBA : planAB;

    const first = best.first;
    const second = best.second;

    if (drawOnMap) {
      drawRouteOnMap(first, second);
    }

    const gmapTwoStopUrl =
      hasCoords(first) && hasCoords(second)
        ? `https://www.google.com/maps/dir/?api=1&origin=${first.lat},${first.lng}&destination=${second.lat},${second.lng}&travelmode=${km < 1.2 ? "walking" : "transit"}`
        : `https://www.google.com/maps/dir/?api=1&origin=${encodeURIComponent(first.venue)}&destination=${encodeURIComponent(second.venue)}`;

    const dateBadge = overlap.overlaps
      ? `<span class="dream-tag" style="background:#dcfce7;color:#047857;border-color:#6ee7b7;">✅ 展期重疊 ${overlap.days} 天（推薦排在 ${escapeHtml(overlap.startStr)}${overlap.days > 1 ? ` ~ ${escapeHtml(overlap.endStr)}` : ""} 同日參觀）</span>`
      : `<div class="route-warning">📅 注意：這兩檔展期目前沒有重疊（${escapeHtml(expoA.startDate)} vs ${escapeHtml(expoB.startDate)}），以下為您模擬「若同日參觀」的最佳交通動線與時間配置。</div>`;

    const feasibilityWarning = !transit.feasibleOneDay
      ? `<div class="route-warning">✈️ 距離提醒：${escapeHtml(transit.detail)}</div>`
      : "";

    const reasonsHtml = best.reasons.length
      ? best.reasons.map((r) => `<li>${escapeHtml(r)}</li>`).join("")
      : `<li>依開展時間與展區距離評估，此順序可最大化有效看展時數並減少折返。</li>`;

    out.innerHTML = `
      ${dateBadge}
      ${feasibilityWarning}

      <div class="route-verdict-box">
        <h4>🏆 最佳建議順序：① ${escapeHtml(first.city)}・${escapeHtml(first.title)} ➔ ② ${escapeHtml(second.city)}・${escapeHtml(second.title)}</h4>
        <ul style="margin:4px 0 0;padding-left:18px;color:var(--ink-secondary);">
          ${reasonsHtml}
        </ul>
        <div style="margin-top:6px;font-size:0.78rem;color:var(--ink-muted);">
          對比反向方案（先逛「${escapeHtml(alt.first.title)}」）：有效看展時間約 ${Math.round((alt.actualDur1 + alt.actualDur2) / 60 * 10) / 10} 小時，本推薦方案綜合動線與開館時段評分更佳。
        </div>
      </div>

      <div class="route-metrics">
        <div class="route-metric-card">
          <span>兩館直線距離</span>
          <strong>${km < 1 ? `${Math.round(km * 1000)} m` : `${km.toFixed(1)} km`}</strong>
        </div>
        <div class="route-metric-card">
          <span>跨展預估交通</span>
          <strong>約 ${transit.minutes} 分</strong>
        </div>
        <div class="route-metric-card">
          <span>建議轉乘方式</span>
          <strong>${escapeHtml(transit.mode)}</strong>
        </div>
      </div>

      <div class="itinerary-timeline">
        <div class="itinerary-step">
          <div class="itinerary-time">${minsToTimeStr(best.start1 - 30)} - ${minsToTimeStr(best.start1)}</div>
          <div>
            <strong>出發前往第 1 展場：${escapeHtml(first.venue)}</strong><br/>
            <span style="color:var(--ink-secondary);">${escapeHtml(first.transit?.metro || first.transit?.rail || "建議提早 20 分鐘抵達換證入場。")}</span>
          </div>
        </div>
        <div class="itinerary-step">
          <div class="itinerary-time">${minsToTimeStr(best.start1)} - ${minsToTimeStr(best.depart1)}</div>
          <div>
            <strong>① 上午主展：${escapeHtml(first.title)}</strong><br/>
            <span style="color:var(--ink-secondary);">建議停留約 ${(best.actualDur1 / 60).toFixed(1)} 小時（涵蓋 ${(first.categories || []).join("、")} 核心展區）。</span>
          </div>
        </div>
        <div class="itinerary-step">
          <div class="itinerary-time">${minsToTimeStr(best.depart1)} - ${minsToTimeStr(best.arrive2)}</div>
          <div>
            <strong>跨場移動 ＋ 午餐補給（${escapeHtml(transit.mode)}）</strong><br/>
            <span style="color:var(--ink-secondary);">${escapeHtml(transit.detail)}</span>
          </div>
        </div>
        <div class="itinerary-step">
          <div class="itinerary-time">${minsToTimeStr(best.arrive2)} - ${minsToTimeStr(best.end2)}</div>
          <div>
            <strong>② 下午接續：${escapeHtml(second.title)}</strong><br/>
            <span style="color:var(--ink-secondary);">建議停留約 ${Math.max(0.5, best.actualDur2 / 60).toFixed(1)} 小時（閉館時間 ${escapeHtml(second.closeTime || "18:00")}，預留 20 分鐘整理洽談名片）。</span>
          </div>
        </div>
      </div>

      <div class="transit-actions">
        <a class="pill-btn pill-btn-primary" href="${gmapTwoStopUrl}" target="_blank" rel="noopener noreferrer">在 Google Maps 開啟雙展動線 ↗</a>
      </div>
    `;
  }

  function findBestTwoExpoPair() {
    let bestPair = null;
    let bestScore = -Infinity;

    for (let i = 0; i < state.exhibitions.length; i += 1) {
      for (let j = i + 1; j < state.exhibitions.length; j += 1) {
        const a = state.exhibitions[i];
        const b = state.exhibitions[j];
        if (!hasCoords(a) || !hasCoords(b)) continue;

        const km = haversineKm(a.lat, a.lng, b.lat, b.lng);
        const overlap = getDateOverlap(a, b);
        let pairScore = 0;

        if (overlap.overlaps) pairScore += 1000 + overlap.days * 20;
        if (a.region === "國內" && b.region === "國內") pairScore += 120;
        if (a.city === b.city) pairScore += 300;
        if (km < 2) pairScore += 400;
        else if (km < 30) pairScore += 220;
        else if (km < 400 && a.country === b.country) pairScore += 80;
        else pairScore -= km * 0.2;

        if (pairScore > bestScore) {
          bestScore = pairScore;
          bestPair = [a.id, b.id];
        }
      }
    }

    if (bestPair) {
      state.routeAId = bestPair[0];
      state.routeBId = bestPair[1];
      document.getElementById("routeExpoA").value = bestPair[0];
      document.getElementById("routeExpoB").value = bestPair[1];
      switchStudioTab("planner");
      renderTwoExpoPlan(true);
    }
  }

  // ---------- Filtering & Sorting ----------
  function getFilteredExhibitions() {
    const terms = tokenizeQuery(state.searchQuery.toLowerCase());
    const today = getTodayStart();

    const filtered = state.exhibitions.filter((ex) => {
      if (state.bookmarkOnly && !state.bookmarks.has(ex.id)) return false;
      if (state.region !== "all" && ex.region !== state.region) return false;

      if (state.selectedCategories.size > 0) {
        const cats = ex.categories || [];
        if (!cats.some((c) => state.selectedCategories.has(c))) return false;
      }

      if (state.month !== "all") {
        if (!ex.startDate || !ex.startDate.startsWith(state.month)) return false;
      }

      const status = getExhibitionStatus(ex);
      if (state.timeRange === "upcoming" && status.code === "ended") return false;
      if (state.timeRange === "90days") {
        const start = parseIsoDate(ex.startDate);
        if (!start || status.code === "ended" || diffDays(today, start) > 90) return false;
      }
      if (state.timeRange === "180days") {
        const start = parseIsoDate(ex.startDate);
        if (!start || status.code === "ended" || diffDays(today, start) > 180) return false;
      }

      if (terms.length > 0) {
        const haystack = [
          ex.title,
          ex.titleEn,
          ex.region,
          ex.country,
          ex.city,
          ex.venue,
          ex.address,
          ex.organizer,
          ex.highlights,
          ...(ex.categories || []),
          ...(ex.tags || []),
        ]
          .join(" ")
          .toLowerCase();
        for (const t of terms) {
          if (!haystack.includes(t)) return false;
        }
      }

      return true;
    });

    filtered.sort((a, b) => {
      if (state.sortOrder === "date-desc") return (b.startDate || "0000").localeCompare(a.startDate || "0000");
      if (state.sortOrder === "domestic-first") {
        if (a.region !== b.region) return a.region === "國內" ? -1 : 1;
        return (a.startDate || "9999").localeCompare(b.startDate || "9999");
      }
      if (state.sortOrder === "updated-desc") return (b.updatedAt || "").localeCompare(a.updatedAt || "");
      return (a.startDate || "9999").localeCompare(b.startDate || "9999");
    });

    return filtered;
  }

  // ---------- Rendering ----------
  function renderCategoryCounts() {
    const allCountEl = document.querySelector('[data-count="all"]');
    if (allCountEl) allCountEl.textContent = String(state.exhibitions.length);

    for (const cat of CATEGORIES) {
      const count = state.exhibitions.filter((ex) => (ex.categories || []).includes(cat)).length;
      const el = document.querySelector(`[data-count="${cat}"]`);
      if (el) el.textContent = String(count);
    }

    document.getElementById("bookmarkCount").textContent = String(state.bookmarks.size);
  }

  function renderStats(list) {
    const domestic = list.filter((e) => e.region === "國內").length;
    const intl = list.filter((e) => e.region === "國外").length;
    const upcoming90 = list.filter((e) => {
      const st = getExhibitionStatus(e);
      return st.code === "live" || (st.code === "upcoming" && st.daysUntil <= 90);
    }).length;

    document.getElementById("statTotal").textContent = String(list.length);
    document.getElementById("statDomestic").textContent = String(domestic);
    document.getElementById("statIntl").textContent = String(intl);
    document.getElementById("statUpcoming90").textContent = String(upcoming90);
  }

  function renderAll() {
    renderCategoryCounts();
    const list = getFilteredExhibitions();
    renderStats(list);
    renderMapMarkers(list);

    const container = document.getElementById("expoContainer");
    const emptyState = document.getElementById("emptyState");
    const summaryEl = document.getElementById("resultsSummary");

    container.className = state.viewMode === "timeline" ? "expo-grid timeline-view" : "expo-grid";

    const activeDesc = [];
    if (state.selectedCategories.size > 0) activeDesc.push(`領域：${Array.from(state.selectedCategories).join("、")}`);
    if (state.region !== "all") activeDesc.push(`地區：${state.region}`);
    if (state.searchQuery.trim()) activeDesc.push(`關鍵字「${state.searchQuery.trim()}」`);
    if (state.bookmarkOnly) activeDesc.push("僅顯示已收藏");

    summaryEl.textContent =
      `共顯示 ${list.length} 檔展覽公告` +
      (activeDesc.length ? `（篩選條件：${activeDesc.join("｜")}）` : "（國內外完整展覽清單）");

    if (list.length === 0) {
      container.innerHTML = "";
      emptyState.classList.remove("hidden");
      return;
    }

    emptyState.classList.add("hidden");
    const q = state.searchQuery;

    container.innerHTML = list
      .map((ex) => {
        const status = getExhibitionStatus(ex);
        const isSaved = state.bookmarks.has(ex.id);
        const regionCls = ex.region === "國內" ? "region-domestic" : "region-intl";
        const regionLabel = ex.region === "國內" ? "🇹🇼 國內" : `🌏 國外・${escapeHtml(ex.country || "")}`;

        const catsHtml = (ex.categories || [])
          .map((cat) => `<span class="cat-pill cat-${escapeHtml(cat)}">${escapeHtml(cat)}</span>`)
          .join("");

        return `
          <article class="expo-card" data-id="${escapeHtml(ex.id)}">
            <div class="expo-card-top">
              <div class="expo-badges-left">
                <span class="region-badge ${regionCls}">${regionLabel}</span>
                <span class="countdown-badge ${status.cls}">${escapeHtml(status.label)}</span>
              </div>
              <button
                type="button"
                class="bookmark-btn ${isSaved ? "saved" : ""}"
                data-action="bookmark"
                data-id="${escapeHtml(ex.id)}"
                title="${isSaved ? "取消收藏" : "收藏此展覽"}"
                aria-label="${isSaved ? "取消收藏" : "收藏此展覽"}"
              >${isSaved ? "⭐" : "☆"}</button>
            </div>

            <div>
              <h3 class="expo-title">${highlightText(ex.title, q)}</h3>
              ${ex.titleEn ? `<div class="expo-title-en">${highlightText(ex.titleEn, q)}</div>` : ""}
            </div>

            <div class="expo-meta-list">
              <div class="expo-meta-item">
                <span>📅</span>
                <span class="expo-meta-date">${escapeHtml(formatDateRange(ex.startDate, ex.endDate))}</span>
              </div>
              <div class="expo-meta-item">
                <span>📍</span>
                <span>${highlightText(`${ex.city || ""}・${ex.venue || "展館依官網公告"}`, q)}</span>
              </div>
            </div>

            <div class="expo-cat-row">${catsHtml}</div>

            <p class="expo-desc">${highlightText(ex.highlights || "", q)}</p>

            <div class="expo-card-footer">
              <span style="font-size:0.74rem;color:var(--ink-muted)">來源：${escapeHtml(ex.source || "自動抓取")}</span>
              <div class="card-action-group" style="flex-wrap:wrap;justify-content:flex-end;">
                <button type="button" class="mini-btn" data-action="map-transit" data-id="${escapeHtml(ex.id)}" title="在地圖顯示並查看如何抵達">
                  🗺️ 怎麼去
                </button>
                <button type="button" class="mini-btn" data-action="add-route" data-id="${escapeHtml(ex.id)}" title="加入一日雙展路程規劃">
                  🧭 雙展路線
                </button>
                <button type="button" class="mini-btn" data-action="ics" data-id="${escapeHtml(ex.id)}" title="下載 .ics 行事曆">
                  + 行事曆
                </button>
                <button type="button" class="mini-btn mini-btn-primary" data-action="detail" data-id="${escapeHtml(ex.id)}">
                  詳情
                </button>
              </div>
            </div>
          </article>
        `;
      })
      .join("");
  }

  // ---------- ICS Calendar Export ----------
  function downloadIcs(expo) {
    if (!expo || !expo.startDate) return;
    const startCompact = expo.startDate.replace(/-/g, "");
    const endDateObj = parseIsoDate(expo.endDate || expo.startDate);
    endDateObj.setDate(endDateObj.getDate() + 1);
    const endCompact = endDateObj.toISOString().slice(0, 10).replace(/-/g, "");

    const icsContent = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//MedCare Expo Radar//ZH-TW",
      "BEGIN:VEVENT",
      `UID:${expo.id}@medcare-expo-radar`,
      `DTSTART;VALUE=DATE:${startCompact}`,
      `DTEND;VALUE=DATE:${endCompact}`,
      `SUMMARY:${expo.title}`,
      `LOCATION:${expo.country || ""} ${expo.city || ""} ${expo.venue || ""}`.trim(),
      `DESCRIPTION:${(expo.highlights || "").replace(/\r?\n/g, " ")}\\n官網：${expo.url || ""}`,
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const blob = new Blob([icsContent], { type: "text/calendar;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${expo.id}.ics`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  }

  // ---------- Modals ----------
  function openDetailModal(id) {
    const expo = state.exhibitions.find((e) => e.id === id);
    if (!expo) return;

    const status = getExhibitionStatus(expo);
    const isSaved = state.bookmarks.has(expo.id);
    const mapQuery = encodeURIComponent(expo.address || `${expo.venue || ""} ${expo.city || ""} ${expo.country || ""}`.trim());
    const mapUrl = hasCoords(expo)
      ? `https://www.google.com/maps/dir/?api=1&destination=${expo.lat},${expo.lng}`
      : `https://www.google.com/maps/search/?api=1&query=${mapQuery}`;

    const catsHtml = (expo.categories || [])
      .map((c) => `<span class="cat-pill cat-${escapeHtml(c)}">${escapeHtml(c)}</span>`)
      .join("");

    const tagsHtml = (expo.tags || [])
      .map((t) => `<span class="detail-tag">#${escapeHtml(t)}</span>`)
      .join("");

    const transitSummary = expo.transit?.metro || expo.transit?.rail || "可透過當地地鐵與接駁車前往";

    document.getElementById("detailBody").innerHTML = `
      <div class="detail-header">
        <div class="expo-badges-left">
          <span class="region-badge ${expo.region === "國內" ? "region-domestic" : "region-intl"}">
            ${expo.region === "國內" ? "🇹🇼 國內展覽" : `🌏 國外展覽・${escapeHtml(expo.country || "")}`}
          </span>
          <span class="countdown-badge ${status.cls}">${escapeHtml(status.label)}</span>
        </div>
        <h2 id="detailTitle" style="margin:6px 0 2px;font-size:1.35rem;">${escapeHtml(expo.title)}</h2>
        ${expo.titleEn ? `<div style="color:var(--ink-muted);font-size:0.9rem;">${escapeHtml(expo.titleEn)}</div>` : ""}
        <div class="expo-cat-row" style="margin-top:6px;">${catsHtml}</div>
      </div>

      <div class="detail-grid">
        <div class="detail-cell"><span>展覽日期</span><strong>${escapeHtml(formatDateRange(expo.startDate, expo.endDate))}</strong></div>
        <div class="detail-cell"><span>參觀時間</span><strong>${escapeHtml(expo.openingHours || "依官網最新公告")}</strong></div>
        <div class="detail-cell"><span>地點 / 城市</span><strong>${escapeHtml(`${expo.country || ""} ${expo.city || ""}`.trim())}</strong></div>
        <div class="detail-cell"><span>展覽館別</span><strong>${escapeHtml(expo.venue || "待公布")}</strong></div>
        <div class="detail-cell"><span>主辦單位</span><strong>${escapeHtml(expo.organizer || "主辦單位公告")}</strong></div>
        <div class="detail-cell"><span>資料來源與更新</span><strong>${escapeHtml(expo.source || "自動抓取")}・${escapeHtml(formatDateTimeTw(expo.updatedAt))}</strong></div>
      </div>

      <div class="detail-highlights">
        <strong>展覽核心亮點：</strong><br />
        ${escapeHtml(expo.highlights || "暫無詳細說明，請點擊下方官方網站查看最新參展名單。")}
      </div>

      <div class="transit-item" style="margin-bottom:14px;">
        <strong>🚇 如何抵達重點摘要：</strong>
        ${escapeHtml(transitSummary)}
      </div>

      ${tagsHtml ? `<div class="detail-tags">${tagsHtml}</div>` : ""}

      <div class="detail-actions">
        ${expo.url ? `<a class="pill-btn pill-btn-primary" href="${escapeHtml(expo.url)}" target="_blank" rel="noopener noreferrer">前往展覽官網 ↗</a>` : ""}
        <button type="button" class="pill-btn pill-btn-soft" id="modalFocusMapBtn">🗺️ 在互動地圖看交通</button>
        <a class="pill-btn pill-btn-soft" href="${mapUrl}" target="_blank" rel="noopener noreferrer">Google Maps 導航 ↗</a>
        <button type="button" class="pill-btn pill-btn-glass" id="modalIcsBtn">📅 加入行事曆</button>
        <button type="button" class="pill-btn pill-btn-glass" id="modalBookmarkBtn">${isSaved ? "⭐ 已收藏" : "☆ 收藏"}</button>
      </div>
    `;

    document.getElementById("modalFocusMapBtn").onclick = () => {
      document.getElementById("detailModal").classList.add("hidden");
      focusExpoOnMap(expo.id, true);
    };
    document.getElementById("modalIcsBtn").onclick = () => downloadIcs(expo);
    document.getElementById("modalBookmarkBtn").onclick = () => {
      toggleBookmark(expo.id);
      openDetailModal(expo.id);
    };

    document.getElementById("detailModal").classList.remove("hidden");
  }

  function toggleBookmark(id) {
    if (state.bookmarks.has(id)) state.bookmarks.delete(id);
    else state.bookmarks.add(id);
    saveJsonStorage(STORAGE_BOOKMARKS_KEY, Array.from(state.bookmarks));
    renderAll();
  }

  function openAutoSyncModal() {
    const kv = document.getElementById("syncKvList");
    const nextDate = computeNextSyncDate(state.meta);
    const stats = state.meta.lastFetchStats || {};

    kv.innerHTML = `
      <li>🕒 <strong>抓取週期：</strong>每 ${escapeHtml(state.meta.intervalDays || 3)} 天自動執行</li>
      <li>✅ <strong>上次成功更新：</strong>${escapeHtml(formatDateTimeTw(state.meta.lastUpdated))}</li>
      <li>⏭️ <strong>下次預計抓取：</strong>${escapeHtml(formatDateTimeTw(nextDate.toISOString()))}</li>
      <li>📊 <strong>上次掃描統計：</strong>收錄 ${escapeHtml(stats.fetchedCount ?? state.exhibitions.length)} 檔展覽・自動排除 ${escapeHtml(stats.filteredOutNonExpo ?? 0)} 篇非展覽新聞</li>
    `;

    const sources = state.meta.sources || [];
    document.getElementById("sourceCountLabel").textContent = String(sources.length);
    document.getElementById("sourcesList").innerHTML = sources
      .map(
        (s) => `
        <div class="source-item">
          <div style="font-weight:700;color:var(--ink-primary);">${escapeHtml(s.name)}</div>
          <div style="color:var(--ink-muted);margin-top:3px;">範圍：${escapeHtml(s.region)} ｜ 類型：${escapeHtml(s.type)} ｜ 狀態：🟢 運作中</div>
        </div>
      `
      )
      .join("");

    document.getElementById("autoSyncModal").classList.remove("hidden");
  }

  // ---------- Live Self-Search (線上自搜尋展覽) ----------
  async function runLiveExpoSearch(query) {
    const statusEl = document.getElementById("liveSearchStatus");
    const resultsEl = document.getElementById("liveSearchResults");
    const cleanQ = String(query || "").trim();
    if (!cleanQ) return;

    statusEl.textContent = `🔍 正在連線搜尋「${cleanQ}」相關展覽公告...`;
    resultsEl.innerHTML = "";

    const searchQuery = /展|expo|fair|conference|show/i.test(cleanQ) ? cleanQ : `${cleanQ} 展覽 expo`;
    const isZh = /[\u4e00-\u9fff]/.test(searchQuery);
    const rssUrl = isZh
      ? `https://news.google.com/rss/search?q=${encodeURIComponent(searchQuery)}&hl=zh-TW&gl=TW&ceid=TW:zh-Hant`
      : `https://news.google.com/rss/search?q=${encodeURIComponent(searchQuery)}&hl=en-US&gl=US&ceid=US:en`;

    let items = [];
    let usedMethod = "";

    try {
      const api = `https://api.rss2json.com/v1/api.json?rss_url=${encodeURIComponent(rssUrl)}`;
      const res = await fetch(api);
      if (res.ok) {
        const json = await res.json();
        if (json.status === "ok" && Array.isArray(json.items)) {
          items = json.items.map((it) => ({
            title: it.title || "",
            link: it.link || "",
            pubDate: it.pubDate || "",
            description: (it.description || "").replace(/<[^>]+>/g, " ").trim(),
          }));
          usedMethod = "Google News RSS 即時檢索";
        }
      }
    } catch {
      // Fallback below
    }

    if (!items.length) {
      try {
        const proxy = `https://api.allorigins.win/get?url=${encodeURIComponent(rssUrl)}`;
        const res = await fetch(proxy);
        if (res.ok) {
          const json = await res.json();
          if (json.contents) {
            const doc = new DOMParser().parseFromString(json.contents, "text/xml");
            items = Array.from(doc.querySelectorAll("item")).map((n) => ({
              title: n.querySelector("title")?.textContent || "",
              link: n.querySelector("link")?.textContent || "",
              pubDate: n.querySelector("pubDate")?.textContent || "",
              description: (n.querySelector("description")?.textContent || "").replace(/<[^>]+>/g, " ").trim(),
            }));
            usedMethod = "RSS XML 備援檢索";
          }
        }
      } catch {
        // Offline or blocked
      }
    }

    const localMatches = state.exhibitions.filter((ex) => {
      const hay = `${ex.title} ${ex.titleEn || ""} ${ex.city || ""} ${ex.country || ""} ${ex.highlights || ""}`.toLowerCase();
      return tokenizeQuery(cleanQ.toLowerCase()).some((t) => hay.includes(t));
    });

    const filteredLive = items.filter((it) => isLikelyExhibition(`${it.title} ${it.description}`)).slice(0, 10);

    if (!filteredLive.length && !localMatches.length) {
      statusEl.innerHTML =
        `未能取得線上即時結果（可能是離線環境或網路代理暫時忙碌）。您仍可點擊下方直接開啟外部展會搜尋：<br/>` +
        `<a href="https://10times.com/search?q=${encodeURIComponent(cleanQ)}" target="_blank" rel="noopener noreferrer">前往 10times 全球展會庫搜尋「${escapeHtml(cleanQ)}」↗</a>`;
      return;
    }

    statusEl.textContent = `✅ 搜尋完成（${usedMethod || "站內比對"}）：找到 ${filteredLive.length} 筆線上展覽情報與 ${localMatches.length} 筆站內收錄展覽。`;

    state.liveSearchCache = [];
    const htmlParts = [];

    for (const item of filteredLive) {
      const cats = inferCategoriesFromText(`${item.title} ${item.description}`);
      const isDomestic = /台灣|台北|高雄|台中|南港|世貿|taiwan|taipei/i.test(`${item.title} ${item.description}`);
      const region = isDomestic ? "國內" : "國外";
      const safeId = `live-${Math.abs(hashCode(item.link || item.title))}`;
      const alreadyPinned = state.exhibitions.some((e) => e.id === safeId);

      const idx = state.liveSearchCache.length;
      state.liveSearchCache.push({
        id: safeId,
        title: item.title,
        titleEn: "",
        region,
        country: isDomestic ? "台灣" : "國際",
        city: isDomestic ? "台北" : "依官網",
        venue: "請參閱原始展覽連結",
        address: isDomestic ? "台北市南港區經貿二路 1 號" : "",
        lat: isDomestic ? 25.0566 : null,
        lng: isDomestic ? 121.6177 : null,
        startDate: new Date().toISOString().slice(0, 10),
        endDate: new Date().toISOString().slice(0, 10),
        openTime: "10:00",
        closeTime: "18:00",
        recommendedHours: 3.0,
        openingHours: "依主辦單位公告",
        categories: cats,
        organizer: "線上自搜尋探索",
        highlights: item.description || item.title,
        tags: ["線上自搜尋", ...cats],
        transit: {
          metro: "依主辦單位官網公告交通方式。",
          rail: "可查詢鄰近高鐵／幹線車站轉乘。",
          airport: "依展館所在城市機場快線接駁。",
          driving: "依展館周邊停車指引。",
        },
        url: item.link,
        source: "線上即時自搜尋",
        verified: false,
        updatedAt: new Date().toISOString(),
      });

      htmlParts.push(`
        <div class="live-result-item">
          <div class="live-result-meta">
            <span class="region-badge ${isDomestic ? "region-domestic" : "region-intl"}">${region}</span>
            ${cats.map((c) => `<span class="cat-pill cat-${escapeHtml(c)}">${escapeHtml(c)}</span>`).join("")}
            <span>發佈：${escapeHtml(item.pubDate ? item.pubDate.slice(0, 16) : "最新")}</span>
          </div>
          <h4>${escapeHtml(item.title)}</h4>
          <div style="display:flex;gap:8px;flex-wrap:wrap;margin-top:4px;">
            <a class="mini-btn mini-btn-primary" href="${escapeHtml(item.link)}" target="_blank" rel="noopener noreferrer">查看原始展覽公告 ↗</a>
            <button type="button" class="mini-btn" data-pin-idx="${idx}" ${alreadyPinned ? "disabled" : ""}>
              ${alreadyPinned ? "✓ 已加入站內清單" : "+ 加入我的展覽看板"}
            </button>
          </div>
        </div>
      `);
    }

    resultsEl.innerHTML = htmlParts.join("");
  }

  // ---------- Event Wiring ----------
  function resetAllFilters() {
    state.selectedCategories.clear();
    state.region = "all";
    state.timeRange = "upcoming";
    state.month = "all";
    state.sortOrder = "date-asc";
    state.searchQuery = "";
    state.bookmarkOnly = false;

    document.getElementById("searchInput").value = "";
    document.getElementById("clearSearchBtn").classList.add("hidden");
    document.getElementById("timeFilter").value = "upcoming";
    document.getElementById("monthFilter").value = "all";
    document.getElementById("sortOrder").value = "date-asc";
    document.getElementById("bookmarkOnlyBtn").classList.remove("active");

    document.querySelectorAll("#categoryFilters .filter-chip").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.cat === "all");
    });
    document.querySelectorAll("#regionFilters .filter-chip").forEach((btn) => {
      btn.classList.toggle("active", btn.dataset.region === "all");
    });

    clearRouteLayer();
    renderAll();
  }

  function bindEvents() {
    // Expose popup bridge helpers safely
    window.__medcareFocusTransit = (id) => focusExpoOnMap(id, true);
    window.__medcareSetRoute = (id) => {
      state.routeAId = id;
      document.getElementById("routeExpoA").value = id;
      switchStudioTab("planner");
      renderTwoExpoPlan(true);
    };

    document.getElementById("jumpToMapPlannerBtn").addEventListener("click", () => {
      switchStudioTab("planner");
      renderTwoExpoPlan(true);
      document.getElementById("mapRouteStudio").scrollIntoView({ behavior: "smooth", block: "start" });
    });

    const searchInput = document.getElementById("searchInput");
    const clearSearchBtn = document.getElementById("clearSearchBtn");

    searchInput.addEventListener("input", () => {
      state.searchQuery = searchInput.value;
      clearSearchBtn.classList.toggle("hidden", !searchInput.value.trim());
      renderAll();
    });

    clearSearchBtn.addEventListener("click", () => {
      searchInput.value = "";
      state.searchQuery = "";
      clearSearchBtn.classList.add("hidden");
      renderAll();
      searchInput.focus();
    });

    document.querySelectorAll(".quick-chip[data-kw]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const kw = btn.dataset.kw || "";
        searchInput.value = kw;
        state.searchQuery = kw;
        clearSearchBtn.classList.remove("hidden");
        renderAll();
      });
    });

    document.getElementById("categoryFilters").addEventListener("click", (e) => {
      const btn = e.target.closest(".filter-chip");
      if (!btn) return;
      const cat = btn.dataset.cat;
      if (cat === "all") state.selectedCategories.clear();
      else if (state.selectedCategories.has(cat)) state.selectedCategories.delete(cat);
      else state.selectedCategories.add(cat);

      document.querySelectorAll("#categoryFilters .filter-chip").forEach((chip) => {
        chip.classList.toggle(
          "active",
          chip.dataset.cat === "all" ? state.selectedCategories.size === 0 : state.selectedCategories.has(chip.dataset.cat)
        );
      });
      renderAll();
    });

    document.getElementById("regionFilters").addEventListener("click", (e) => {
      const btn = e.target.closest(".filter-chip");
      if (!btn) return;
      state.region = btn.dataset.region;
      document.querySelectorAll("#regionFilters .filter-chip").forEach((chip) => {
        chip.classList.toggle("active", chip.dataset.region === state.region);
      });
      renderAll();
    });

    document.getElementById("timeFilter").addEventListener("change", (e) => {
      state.timeRange = e.target.value;
      renderAll();
    });
    document.getElementById("monthFilter").addEventListener("change", (e) => {
      state.month = e.target.value;
      renderAll();
    });
    document.getElementById("sortOrder").addEventListener("change", (e) => {
      state.sortOrder = e.target.value;
      renderAll();
    });

    document.getElementById("bookmarkOnlyBtn").addEventListener("click", (e) => {
      state.bookmarkOnly = !state.bookmarkOnly;
      e.currentTarget.classList.toggle("active", state.bookmarkOnly);
      renderAll();
    });

    document.querySelectorAll(".view-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.viewMode = btn.dataset.view;
        document.querySelectorAll(".view-btn").forEach((b) => b.classList.toggle("active", b === btn));
        renderAll();
      });
    });

    document.getElementById("resetFiltersBtn").addEventListener("click", resetAllFilters);
    document.getElementById("emptyResetBtn").addEventListener("click", resetAllFilters);

    // Map Region Zoom Presets
    document.querySelectorAll(".map-region-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (!leafletMap) return;
        const z = btn.dataset.zoom;
        if (z === "taiwan") leafletMap.flyTo([23.85, 121.0], 7, { duration: 0.8 });
        else if (z === "japan") leafletMap.flyTo([35.7, 136.5], 5, { duration: 0.8 });
        else if (z === "europe") leafletMap.flyTo([48.5, 6.0], 5, { duration: 0.8 });
        else leafletMap.flyTo([28.0, 45.0], 2, { duration: 0.8 });
      });
    });

    // Basemap Switcher
    document.querySelectorAll(".basemap-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        setBasemap(btn.dataset.basemap || "openfreemap", true);
      });
    });

    // Studio Tabs
    document.querySelectorAll(".studio-tab").forEach((btn) => {
      btn.addEventListener("click", () => {
        switchStudioTab(btn.dataset.tab);
        if (btn.dataset.tab === "planner") renderTwoExpoPlan(true);
      });
    });

    document.getElementById("transitExpoSelect").addEventListener("change", (e) => {
      focusExpoOnMap(e.target.value, false);
    });

    document.getElementById("routeExpoA").addEventListener("change", (e) => {
      state.routeAId = e.target.value;
      renderTwoExpoPlan(true);
    });
    document.getElementById("routeExpoB").addEventListener("change", (e) => {
      state.routeBId = e.target.value;
      renderTwoExpoPlan(true);
    });

    document.getElementById("swapRouteBtn").addEventListener("click", () => {
      const tmp = state.routeAId;
      state.routeAId = state.routeBId;
      state.routeBId = tmp;
      document.getElementById("routeExpoA").value = state.routeAId;
      document.getElementById("routeExpoB").value = state.routeBId;
      renderTwoExpoPlan(true);
    });

    document.getElementById("autoBestPairBtn").addEventListener("click", findBestTwoExpoPair);
    document.getElementById("clearRouteBtn").addEventListener("click", () => {
      clearRouteLayer();
      renderMapMarkers(getFilteredExhibitions());
    });

    document.querySelectorAll(".route-preset").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.routeAId = btn.dataset.a;
        state.routeBId = btn.dataset.b;
        document.getElementById("routeExpoA").value = state.routeAId;
        document.getElementById("routeExpoB").value = state.routeBId;
        switchStudioTab("planner");
        renderTwoExpoPlan(true);
      });
    });

    // Card Actions Delegation
    document.getElementById("expoContainer").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-action]");
      if (!btn) return;
      const action = btn.dataset.action;
      const id = btn.dataset.id;

      if (action === "bookmark") toggleBookmark(id);
      else if (action === "detail") openDetailModal(id);
      else if (action === "ics") {
        const expo = state.exhibitions.find((x) => x.id === id);
        if (expo) downloadIcs(expo);
      } else if (action === "map-transit") {
        focusExpoOnMap(id, true);
      } else if (action === "add-route") {
        if (state.routeAId === id) {
          switchStudioTab("planner");
        } else {
          state.routeBId = state.routeAId && state.routeAId !== id ? id : state.routeBId;
          if (!state.routeAId) state.routeAId = id;
          else state.routeBId = id;
          document.getElementById("routeExpoA").value = state.routeAId;
          document.getElementById("routeExpoB").value = state.routeBId;
          switchStudioTab("planner");
          renderTwoExpoPlan(true);
        }
        document.getElementById("mapRouteStudio").scrollIntoView({ behavior: "smooth", block: "start" });
      }
    });

    // Live Search Modal
    const openLiveModal = (prefill = "") => {
      const modal = document.getElementById("liveSearchModal");
      const input = document.getElementById("liveSearchInput");
      if (prefill) input.value = prefill;
      modal.classList.remove("hidden");
      input.focus();
      if (prefill) runLiveExpoSearch(prefill);
    };

    document.getElementById("openLiveSearchBtn").addEventListener("click", () => openLiveModal());
    document.getElementById("triggerWebSearchBtn").addEventListener("click", () => openLiveModal(searchInput.value.trim()));
    document.getElementById("emptyLiveSearchBtn").addEventListener("click", () => openLiveModal(searchInput.value.trim()));

    document.getElementById("liveSearchForm").addEventListener("submit", (e) => {
      e.preventDefault();
      runLiveExpoSearch(document.getElementById("liveSearchInput").value);
    });

    document.querySelectorAll(".live-preset").forEach((btn) => {
      btn.addEventListener("click", () => {
        const q = btn.dataset.q || "";
        document.getElementById("liveSearchInput").value = q;
        runLiveExpoSearch(q);
      });
    });

    document.getElementById("liveSearchResults").addEventListener("click", (e) => {
      const btn = e.target.closest("[data-pin-idx]");
      if (!btn) return;
      const idx = Number(btn.dataset.pinIdx);
      const expo = state.liveSearchCache[idx];
      if (!expo) return;
      if (!state.exhibitions.some((x) => x.id === expo.id)) {
        state.exhibitions.push(expo);
        state.pinnedLive.push(expo);
        saveJsonStorage(STORAGE_PINNED_LIVE_KEY, state.pinnedLive);
        populateMonthFilter();
        populateStudioSelects();
        renderAll();
      }
      btn.textContent = "✓ 已加入站內清單";
      btn.disabled = true;
    });

    document.getElementById("openAutoSyncBtn").addEventListener("click", openAutoSyncModal);
    document.getElementById("footerAutoSyncLink").addEventListener("click", openAutoSyncModal);

    const closePairs = [
      ["closeDetailModal", "detailModal"],
      ["closeLiveSearchModal", "liveSearchModal"],
      ["closeAutoSyncModal", "autoSyncModal"],
    ];
    for (const [btnId, modalId] of closePairs) {
      const modalEl = document.getElementById(modalId);
      document.getElementById(btnId).addEventListener("click", () => modalEl.classList.add("hidden"));
      modalEl.addEventListener("click", (e) => {
        if (e.target === modalEl) modalEl.classList.add("hidden");
      });
    }

    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        document.querySelectorAll(".modal-backdrop").forEach((m) => m.classList.add("hidden"));
      }
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    bindEvents();
    loadData();
  });
})();
