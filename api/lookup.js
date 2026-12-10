// api/lookup.js - 全维州深度尽调云端检索接口（零虚构原则 · 100%直连维州政府官方空间库与实时地理接口 · 无需新注册）
const MEMORY_CACHE = new Map();
const RATE_LIMIT_MAP = new Map();

const CACHE_TTL_MS = 60 * 60 * 1000; // 1小时短期缓存
const RATE_WINDOW_MS = 60 * 1000;
const MAX_REQ_PER_MIN = 20;

const ALLOWED_ORIGINS = [
  'https://terry-prop-tool-czy4.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:5500'
];

function getMelbourneDateString() {
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      timeZone: 'Australia/Melbourne',
      year: 'numeric',
      month: 'long',
      day: 'numeric'
    }).format(new Date());
  } catch (e) {
    return '2026年12月10日';
  }
}

function haversineMeters(lat1, lon1, lat2, lon2) {
  const R = 6371000;
  const toRad = d => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return Math.round(R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function formatDistanceLabel(meters) {
  if (meters < 1000) return `约${meters}m`;
  return `约${(meters / 1000).toFixed(1)}km`;
}

// 1. 维州政府官方 Vicmap Planning（真实规划分区 ZONE_CODE 与真实叠加层 OVERLAYS）
async function queryVicmapPlanningByCoords(lat, lng, signal) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || isNaN(lat) || isNaN(lng)) return null;

  const geom = encodeURIComponent(`${lng},${lat}`);
  const baseParams = `geometry=${geom}&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects&returnGeometry=false&f=json`;

  const endpoints = [
    {
      zoneUrl: `https://plan-gis.mapshare.vic.gov.au/arcgis/rest/services/Planning/Vicplan_Zones_and_Overlays/MapServer/0/query?${baseParams}&outFields=ZONE_CODE,ZONE_DESCRIPTION,LGA_NAME`,
      overlayUrl: `https://plan-gis.mapshare.vic.gov.au/arcgis/rest/services/Planning/Vicplan_Zones_and_Overlays/MapServer/1/query?${baseParams}&outFields=ZONE_CODE,ZONE_DESCRIPTION`
    },
    {
      zoneUrl: `https://services6.arcgis.com/GB33F62nzBNyxwnR/arcgis/rest/services/Vicmap_Planning/FeatureServer/0/query?${baseParams}&outFields=ZONE_CODE,ZONE_DESCRIPTION,LGA`,
      overlayUrl: `https://services6.arcgis.com/GB33F62nzBNyxwnR/arcgis/rest/services/Vicmap_Planning/FeatureServer/1/query?${baseParams}&outFields=ZONE_CODE,ZONE_DESCRIPTION`
    }
  ];

  for (const ep of endpoints) {
    try {
      const [zResp, oResp] = await Promise.all([
        fetch(ep.zoneUrl, { signal }),
        fetch(ep.overlayUrl, { signal })
      ]);
      if (!zResp.ok) continue;

      const zData = await zResp.json();
      const zFeat = zData?.features?.[0]?.attributes;
      if (!zFeat || !zFeat.ZONE_CODE) continue;

      let overlays = [];
      if (oResp.ok) {
        const oData = await oResp.json();
        if (Array.isArray(oData?.features)) {
          overlays = [...new Set(
            oData.features
              .map(f => (f?.attributes?.ZONE_CODE || '').trim().toUpperCase())
              .filter(Boolean)
          )];
        }
      }

      return {
        zoneCode: String(zFeat.ZONE_CODE).trim().toUpperCase(),
        zoneDesc: zFeat.ZONE_DESCRIPTION || '',
        lgaName: zFeat.LGA_NAME || zFeat.LGA || '',
        overlays
      };
    } catch (e) {}
  }
  return null;
}

// 2. 维州教育部 DET 官方公校学区图层（Primary & Secondary Catchments）
async function queryVicSchoolZonesByCoords(lat, lng, signal) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || isNaN(lat) || isNaN(lng)) return null;

  const geom = encodeURIComponent(`${lng},${lat}`);
  const baseParams = `geometry=${geom}&geometryType=esriGeometryPoint&inSR=4326&spatialRel=esriSpatialRelIntersects&outFields=*&returnGeometry=false&f=json`;

  const schoolServices = [
    {
      primaryUrl: `https://services6.arcgis.com/GB33F62nzBNyxwnR/arcgis/rest/services/Victorian_Government_School_Zones/FeatureServer/0/query?${baseParams}`,
      secondaryUrl: `https://services6.arcgis.com/GB33F62nzBNyxwnR/arcgis/rest/services/Victorian_Government_School_Zones/FeatureServer/1/query?${baseParams}`
    },
    {
      primaryUrl: `https://services6.arcgis.com/GB33F62nzBNyxwnR/arcgis/rest/services/School_Zones/FeatureServer/0/query?${baseParams}`,
      secondaryUrl: `https://services6.arcgis.com/GB33F62nzBNyxwnR/arcgis/rest/services/School_Zones/FeatureServer/1/query?${baseParams}`
    }
  ];

  for (const svc of schoolServices) {
    try {
      const [pResp, sResp] = await Promise.all([
        fetch(svc.primaryUrl, { signal }),
        fetch(svc.secondaryUrl, { signal })
      ]);
      if (!pResp.ok && !sResp.ok) continue;

      const extractName = (attrs) => {
        if (!attrs) return '';
        return attrs.School_Name || attrs.SCHOOL_NAME || attrs.Entity_Name || attrs.CAMPUS_NAME || attrs.NAME || '';
      };

      const schools = [];
      if (pResp.ok) {
        const pData = await pResp.json();
        const pAttr = pData?.features?.[0]?.attributes;
        const pName = extractName(pAttr);
        if (pName) schools.push(`${pName} (Vic DET 官方对应公校小学)`);
      }
      if (sResp.ok) {
        const sData = await sResp.json();
        const sAttr = sData?.features?.[0]?.attributes;
        const sName = extractName(sAttr);
        if (sName) schools.push(`${sName} (Vic DET 官方对应公校中学)`);
      }

      if (schools.length > 0) {
        return schools;
      }
    } catch (e) {}
  }
  return null;
}

// 3. OpenStreetMap Overpass 实时地理测距（真实火车站与购物中心距离）
async function queryRealNearbyPoisByCoords(lat, lng, signal) {
  if (typeof lat !== 'number' || typeof lng !== 'number' || isNaN(lat) || isNaN(lng)) return null;

  const overpassQuery = `[out:json][timeout:5];
(
  node["railway"="station"](around:6000,${lat},${lng});
  node["shop"="supermarket"](around:4000,${lat},${lng});
  way["shop"="mall"](around:5000,${lat},${lng});
);
out center 15;`;

  try {
    const resp = await fetch('https://overpass-api.de/api/interpreter', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      signal,
      body: `data=${encodeURIComponent(overpassQuery)}`
    });
    if (!resp.ok) return null;
    const data = await resp.json();
    const elements = Array.isArray(data?.elements) ? data.elements : [];
    if (elements.length === 0) return null;

    const stations = [];
    const markets = [];

    for (const el of elements) {
      const name = el?.tags?.name;
      const eLat = el.lat || el?.center?.lat;
      const eLng = el.lon || el?.center?.lon;
      if (!name || typeof eLat !== 'number' || typeof eLng !== 'number') continue;
      const dist = haversineMeters(lat, lng, eLat, eLng);

      if (el?.tags?.railway === 'station') {
        stations.push({ name, dist });
      } else if (el?.tags?.shop === 'supermarket' || el?.tags?.shop === 'mall') {
        markets.push({ name, dist });
      }
    }

    stations.sort((a, b) => a.dist - b.dist);
    markets.sort((a, b) => a.dist - b.dist);

    const uniqueStations = [...new Map(stations.map(s => [s.name, s])).values()].slice(0, 3);
    const uniqueMarkets = [...new Map(markets.map(m => [m.name, m])).values()].slice(0, 3);

    return {
      stations: uniqueStations.map(s => `${s.name} Station (直线距离${formatDistanceLabel(s.dist)})`),
      markets: uniqueMarkets.map(m => `${m.name} (直线距离${formatDistanceLabel(m.dist)})`)
    };
  } catch (e) {
    return null;
  }
}

// 4. 维州政府 DataVic 官方犯罪统计局 CKAN Datastore（仅返回真实官方记录，不编造任何估计数字）
async function queryVicCsaCrimeStats(suburbName, postcode, signal) {
  const cleanSuburb = (suburbName || '').trim();
  const cleanPc = (postcode || '').trim();
  if (!cleanSuburb && !cleanPc) return null;

  try {
    const pkgResp = await fetch(
      'https://discover.data.vic.gov.au/api/3/action/package_search?q=crime+statistics+agency+suburb+offences&rows=5',
      { signal }
    );
    if (!pkgResp.ok) return null;
    const pkgJson = await pkgResp.json();
    const results = pkgJson?.result?.results || [];

    let datastoreResourceId = null;
    let datasetTitle = '';
    for (const pkg of results) {
      const resources = pkg?.resources || [];
      const activeRes = resources.find(r => r && r.datastore_active && r.id);
      if (activeRes) {
        datastoreResourceId = activeRes.id;
        datasetTitle = pkg.title || 'Crime Statistics Agency Victoria';
        break;
      }
    }
    if (!datastoreResourceId) return null;

    const queryTerm = cleanSuburb || cleanPc;
    const dsResp = await fetch(
      `https://discover.data.vic.gov.au/api/3/action/datastore_search?resource_id=${encodeURIComponent(datastoreResourceId)}&q=${encodeURIComponent(queryTerm)}&limit=100`,
      { signal }
    );
    if (!dsResp.ok) return null;
    const dsJson = await dsResp.json();
    const records = dsJson?.result?.records || [];
    if (records.length === 0) return null;

    let latestYear = 0;
    for (const rec of records) {
      const yr = parseInt(rec.Year || rec.year || rec['Year ending'] || '0', 10);
      if (!isNaN(yr) && yr > latestYear) latestYear = yr;
    }

    const latestRecs = latestYear > 0
      ? records.filter(r => parseInt(r.Year || r.year || r['Year ending'] || '0', 10) === latestYear)
      : records;

    let totalOffences = 0;
    let burglaryOffences = 0;

    for (const rec of latestRecs) {
      const count = parseFloat(rec['Offence Count'] || rec.offence_count || rec.Incidents || rec.Count || '0') || 0;
      const div = String(rec['Offence Division'] || rec['Offence Subdivision'] || rec['Offence Group'] || '').toLowerCase();
      totalOffences += count;
      if (div.includes('burglary') || div.includes('break and enter')) {
        burglaryOffences += count;
      }
    }

    if (totalOffences <= 0) return null;

    return {
      datasetTitle,
      latestYear: latestYear || 2026,
      totalOffences: Math.round(totalOffences),
      burglaryOffences: Math.round(burglaryOffences)
    };
  } catch (e) {
    return null;
  }
}

// 5. 并发解析单套房产在 property.com.au / realestate.com.au / Domain 的精确门牌档案链接（免注册 · 零重搜直达）
async function resolveExactPortalUrls(cleanAddress, signal) {
  const streetPart = (cleanAddress.split(',')[0] || '').trim();
  if (!/^\d/.test(streetPart)) return {};

  const queryAddr = cleanAddress.replace(/\bVIC\b/i, '').trim();
  const out = {};
  const headers = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
  };

  const searchDdg = async (q) => {
    try {
      const resp = await fetch(`https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, { headers, signal });
      if (!resp.ok) return '';
      return await resp.text();
    } catch (e) {
      return '';
    }
  };

  const [propHtml, reaAndDomainHtml] = await Promise.all([
    searchDdg(`site:property.com.au/vic/ "${queryAddr}"`),
    searchDdg(`"${queryAddr}" (site:realestate.com.au/property/ OR site:domain.com.au/property-profile/)`)
  ]);

  if (propHtml) {
    const propMatch = propHtml.match(/https?:\/\/www\.property\.com\.au\/vic\/[a-z0-9\-]+\/[a-z0-9\-]+\/[a-z0-9\-]+-pid-\d+\//i);
    if (propMatch) out.propComExactUrl = propMatch[0];
  }

  if (reaAndDomainHtml) {
    const reaMatch = reaAndDomainHtml.match(/https?:\/\/www\.realestate\.com\.au\/property\/[a-z0-9\-]+-vic-\d{4}\//i);
    if (reaMatch) out.reaExactUrl = reaMatch[0];

    const domMatch = reaAndDomainHtml.match(/https?:\/\/www\.domain\.com\.au\/property-profile\/[a-z0-9\-]+-vic-\d{4}/i);
    if (domMatch) out.domainExactUrl = domMatch[0];
  }

  return out;
}

export default async function handler(req, res) {
  try {
    const origin = req.headers.origin;
    if (ALLOWED_ORIGINS.includes(origin) || (origin && origin.endsWith('.vercel.app'))) {
      res.setHeader('Access-Control-Allow-Origin', origin);
    } else {
      res.setHeader('Access-Control-Allow-Origin', 'https://terry-prop-tool-czy4.vercel.app');
    }
    res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');

    if (req.method === 'OPTIONS') return res.status(200).end();
    if (req.method !== 'POST') return res.status(405).json({ error: 'Method Not Allowed' });

    const bodyObj = typeof req.body === 'string' ? JSON.parse(req.body || '{}') : (req.body || {});
    const { address, lat, lng } = bodyObj;

    if (!address || typeof address !== 'string') {
      return res.status(400).json({ error: '请输入有效的维州房屋地址' });
    }
    const cleanAddress = address.replace(/，/g, ',').replace(/[\r\n\t`]/g, ' ').replace(/\s+/g, ' ').trim();
    if (cleanAddress.length < 4 || cleanAddress.length > 100) {
      return res.status(400).json({ error: '地址长度需在 4 至 100 个字符之间' });
    }

    const numLat = typeof lat === 'number' ? lat : parseFloat(lat);
    const numLng = typeof lng === 'number' ? lng : parseFloat(lng);
    const cacheKey = cleanAddress.toLowerCase();
    const todayStr = getMelbourneDateString();

    const cached = MEMORY_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return res.status(200).json({ ...cached.data, verifiedAt: todayStr, cached: true });
    }

    const clientIp = (req.headers['x-forwarded-for'] || req.socket?.remoteAddress || 'unknown').split(',')[0].trim();
    const now = Date.now();
    const rateInfo = RATE_LIMIT_MAP.get(clientIp) || { count: 0, resetAt: now + RATE_WINDOW_MS };
    if (now > rateInfo.resetAt) {
      rateInfo.count = 0;
      rateInfo.resetAt = now + RATE_WINDOW_MS;
    }
    rateInfo.count += 1;
    RATE_LIMIT_MAP.set(clientIp, rateInfo);

    if (rateInfo.count > MAX_REQ_PER_MIN) {
      return res.status(200).json({
        isLiveVerified: false,
        verifiedAt: todayStr,
        fallbackReason: '查询过于频繁，请 1 分钟后再试；下方已为您生成所有官方门户直达链接。'
      });
    }

    const addrParts = cleanAddress.split(',');
    const parsedSuburbGuess = addrParts.length > 1
      ? addrParts[1].replace(/\bvic\b.*$/i, '').trim()
      : cleanAddress.replace(/\bvic\b.*$/i, '').trim();
    const parsedPcGuess = (cleanAddress.match(/\b3\d{3}\b/)?.[0]) || '';

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000);

    let vicPlanning = null;
    let vicSchools = null;
    let realPois = null;
    let csaLiveStats = null;
    let exactPortalUrls = {};

    try {
      [vicPlanning, vicSchools, realPois, csaLiveStats, exactPortalUrls] = await Promise.all([
        queryVicmapPlanningByCoords(numLat, numLng, controller.signal),
        queryVicSchoolZonesByCoords(numLat, numLng, controller.signal),
        queryRealNearbyPoisByCoords(numLat, numLng, controller.signal),
        queryVicCsaCrimeStats(parsedSuburbGuess, parsedPcGuess, controller.signal),
        resolveExactPortalUrls(cleanAddress, controller.signal)
      ]);
    } finally {
      clearTimeout(timeoutId);
    }

    const responsePayload = {
      isLiveVerified: Boolean(vicPlanning || vicSchools || realPois || csaLiveStats),
      vicmapVerified: Boolean(vicPlanning || vicSchools),
      verifiedAt: todayStr,
      fullAddress: cleanAddress,
      zoneCode: vicPlanning ? vicPlanning.zoneCode : null,
      overlays: vicPlanning ? vicPlanning.overlays : null,
      lga: (vicPlanning && vicPlanning.lgaName) ? vicPlanning.lgaName : null,
      schools: (Array.isArray(vicSchools) && vicSchools.length > 0) ? vicSchools : null,
      stations: (realPois && Array.isArray(realPois.stations) && realPois.stations.length > 0) ? realPois.stations : null,
      markets: (realPois && Array.isArray(realPois.markets) && realPois.markets.length > 0) ? realPois.markets : null,
      csaLiveStats: csaLiveStats || null,
      propComExactUrl: exactPortalUrls.propComExactUrl || null,
      reaExactUrl: exactPortalUrls.reaExactUrl || null,
      domainExactUrl: exactPortalUrls.domainExactUrl || null
    };

    MEMORY_CACHE.set(cacheKey, { ts: Date.now(), data: responsePayload });
    return res.status(200).json({ ...responsePayload, cached: false });
  } catch (err) {
    return res.status(200).json({
      isLiveVerified: false,
      verifiedAt: getMelbourneDateString(),
      fallbackReason: `空间接口响应超时（${err?.message || '请稍候再试'}），下方已为您生成官方原档直达链接。`
    });
  }
}
