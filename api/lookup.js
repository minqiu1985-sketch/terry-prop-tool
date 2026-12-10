// api/lookup.js - 全维州深度尽调云端检索接口（0绑卡纯免费现役模型 · 8秒超时熔断 · 30天缓存）
const MEMORY_CACHE = new Map();
const RATE_LIMIT_MAP = new Map();

const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 同一地址缓存 30 天，节省每日免费额度
const RATE_WINDOW_MS = 60 * 1000; // 1 分钟窗口
const MAX_REQ_PER_MIN = 12; // 单 IP 每分钟最多查 12 次

// 2026年12月 Google AI Studio 0绑卡纯免费层级现役开放模型（优先使用 gemini-3-flash-preview，备用 gemini-2.0-flash）
const FREE_TIER_MODELS = [
  'gemini-3-flash-preview',
  'gemini-2.0-flash'
];

const ALLOWED_ORIGINS = [
  'https://terry-prop-tool-czy4.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:5500'
];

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
    const { address } = bodyObj;

    if (!address || typeof address !== 'string') {
      return res.status(400).json({ error: '请输入有效的维州房屋地址' });
    }
    const cleanAddress = address.replace(/[\r\n\t`]/g, ' ').replace(/\s+/g, ' ').trim();
    if (cleanAddress.length < 4 || cleanAddress.length > 100) {
      return res.status(400).json({ error: '地址长度需在 4 至 100 个字符之间' });
    }

    const cacheKey = cleanAddress.toLowerCase();

    // 1. 优先命中 30 天云端缓存（0 消耗秒出结果）
    const cached = MEMORY_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return res.status(200).json({ ...cached.data, cached: true });
    }

    // 2. 基础防刷频控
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
      return res.status(200).json(
        buildQuotaFallback(cleanAddress, '查询过于频繁，请 1 分钟后再试；或直接添加过户师 Terry 微信（Terryatau）人工免费代查。')
      );
    }

    const GEMINI_KEY = process.env.GEMINI_API_KEY;
    if (!GEMINI_KEY) {
      return res.status(200).json(
        buildQuotaFallback(cleanAddress, 'Vercel 环境变量 GEMINI_API_KEY 未配置，当前为基准参考模式。')
      );
    }

    // 3. 精简高效 Prompt + 8秒超时熔断，确保在 Vercel 10秒限制内极速返回
    const prompt = `你是维多利亚州（Victoria, Australia）房产尽调分析引擎。请针对地址 "${cleanAddress}" 及其所属 Suburb 的真实地理、学区、规划、犯罪统计（CSA）、社会住房及近十年独立屋中位价（2016-2026），直接输出纯 JSON（严禁包含 \`\`\`json 标记或多余文字）。

要求：
1. 严格保留真实门牌、Suburb 与 4 位维州邮编（严禁将具体 Suburb 写成 Melbourne）。
2. 第08项 valuations 的 mid/low/high/rent 统一填 null（不编造单套门牌未公开实时挂牌价）。
3. 严格按以下字段输出：
{
  "isLiveVerified": true,
  "fullAddress": "${cleanAddress}",
  "suburb": "Suburb名",
  "postcode": "4位邮编",
  "lga": "所属市政厅",
  "specs": "维州住宅物业（具体户型面积请核对 Section 32）",
  "landSqm": 560,
  "doubleZone": false,
  "schools": ["对应公立小学 (对应公校小学 · 约X.Xkm)", "对应公立中学 (对应公校中学 · 约X.Xkm)"],
  "zoneCode": "GRZ1",
  "overlays": [],
  "stations": ["最近火车站及距离"],
  "markets": ["最近购物中心及华人超市距离"],
  "chineseRatio": "8.5%",
  "ownerRatio": "75%",
  "medianIncome": "$2,050/周",
  "crime": {
    "totalRate": 5200,
    "melbAvg": 6500,
    "burglaryRate": 510,
    "melbBurglaryAvg": 580,
    "motorTheftRate": 350,
    "propertyDamageRate": 750,
    "riskLevel": "green",
    "badge": "对比大墨尔本均值评级",
    "trend": "近期趋势",
    "note": "该区域治安与入室盗窃简评"
  },
  "socialHousing": {
    "ratio": "2.0%",
    "melbAvg": "2.9%",
    "riskLevel": "green",
    "badge": "低于大墨尔本均值",
    "dist500m": "500m内情况",
    "dist1km": "1km内情况",
    "estates": ["周边社会住房参考点位"],
    "note": "社会住房占比简评"
  },
  "devProjects": {
    "statusBadge": "周边开发动态",
    "projects": [
      { "permit": "区域规划", "name": "周边典型开发或基建项目", "dist": "周边区域", "status": "推进中", "impact": "对本物业影响" }
    ]
  },
  "areaStats10y": [
    { "year": "2016", "median": 520000, "volume": 320 },
    { "year": "2017", "median": 580000, "volume": 350 },
    { "year": "2018", "median": 610000, "volume": 310 },
    { "year": "2019", "median": 605000, "volume": 295 },
    { "year": "2020", "median": 635000, "volume": 280 },
    { "year": "2021", "median": 730000, "volume": 390 },
    { "year": "2022", "median": 760000, "volume": 330 },
    { "year": "2023", "median": 745000, "volume": 300 },
    { "year": "2024", "median": 765000, "volume": 315 },
    { "year": "2025", "median": 782000, "volume": 325 },
    { "year": "2026", "median": 800000, "volume": 340 }
  ],
  "valuations": [
    { "source": "realestate.com.au (realEstimate™ / PropTrack)", "mid": null, "low": null, "high": null, "rent": null, "updated": "官方原档", "note": "点击按钮直达官网查看" },
    { "source": "property.com.au (PropTrack 独立地块模型)", "mid": null, "low": null, "high": null, "rent": null, "updated": "官方原档", "note": "点击按钮直达官网查看" },
    { "source": "Domain (Domain Property Profile)", "mid": null, "low": null, "high": null, "rent": null, "updated": "官方原档", "note": "点击按钮直达官网查看" }
  ],
  "avmLow": null,
  "avmMid": null,
  "avmHigh": null,
  "weeklyRent": 550
}`;

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 8000); // 8秒超时熔断

    let geminiJson = null;
    let lastErrorStatus = 0;
    let lastErrorSnippet = '';
    let usedModel = '';

    try {
      for (const modelName of FREE_TIER_MODELS) {
        const geminiResp = await fetch(
          `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${GEMINI_KEY}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            signal: controller.signal,
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }] }],
              generationConfig: {
                temperature: 0.1,
                maxOutputTokens: 8192,
                responseMimeType: 'application/json',
                thinkingConfig: {
                  thinkingBudget: 0
                }
              }
            })
          }
        );

        if (geminiResp.ok) {
          geminiJson = await geminiResp.json();
          usedModel = modelName;
          break;
        }

        lastErrorStatus = geminiResp.status;
        const errBody = await geminiResp.text();
        lastErrorSnippet = errBody.slice(0, 80);

        if (geminiResp.status === 404 || geminiResp.status === 429) {
          continue; // 尝试备用现役免费模型
        }
        break;
      }
    } finally {
      clearTimeout(timeoutId);
    }

    if (!geminiJson) {
      return res.status(200).json(
        buildQuotaFallback(
          cleanAddress,
          `AI 接口返回 HTTP ${lastErrorStatus || 503}（${lastErrorSnippet || '暂不可用'}），已自动切换至本地基准参考。`
        )
      );
    }

    let rawText = geminiJson?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
    rawText = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) {
      throw new Error('模型返回格式解析失败');
    }

    const parsedData = JSON.parse(jsonMatch[0]);
    parsedData.isLiveVerified = true;
    parsedData.modelUsed = usedModel;
    parsedData.avmLow = null;
    parsedData.avmMid = null;
    parsedData.avmHigh = null;

    MEMORY_CACHE.set(cacheKey, { ts: Date.now(), data: parsedData });
    return res.status(200).json({ ...parsedData, cached: false });
  } catch (err) {
    const addrText = (req.body && typeof req.body.address === 'string') ? req.body.address.trim() : 'Victoria Property';
    const isAbort = err?.name === 'AbortError';
    return res.status(200).json(
      buildQuotaFallback(
        addrText,
        isAbort
          ? 'AI 响应超过 8 秒已自动超时切换至本地基准参考，请点击下方官网链接直达核验。'
          : `AI 检索暂时繁忙（${err?.message || '请稍候再试'}），已为您切换至基准参考模式。`
      )
    );
  }
}

function buildQuotaFallback(rawAddress, reasonNote) {
  const formatted = /vic/i.test(rawAddress) ? rawAddress : `${rawAddress}, VIC`;
  const parts = rawAddress.split(',');
  const suburbGuess = parts.length > 1 ? parts[1].replace(/\bvic\b.*$/i, '').trim() : rawAddress;

  return {
    isLiveVerified: false,
    fallbackReason: reasonNote,
    fullAddress: formatted,
    suburb: suburbGuess,
    postcode: (rawAddress.match(/\b3\d{3}\b/)?.[0]) || '',
    lga: 'Victoria Local Government Area',
    specs: '维州住宅物业',
    landSqm: 560,
    doubleZone: false,
    schools: [
      '对应公立小学：请核查 findmyschool.vic.gov.au',
      '对应公立中学：请核查 findmyschool.vic.gov.au'
    ],
    zoneCode: 'GRZ1',
    overlays: [],
    stations: ['周边火车站与公交接驳（详见左侧实时地图）'],
    markets: ['周边大型购物中心及华人超市（详见左侧实时地图）'],
    chineseRatio: '-',
    ownerRatio: '-',
    medianIncome: '-',
    crime: {
      totalRate: 6500,
      melbAvg: 6500,
      burglaryRate: 580,
      melbBurglaryAvg: 580,
      motorTheftRate: 390,
      propertyDamageRate: 850,
      riskLevel: 'yellow',
      badge: '参考大墨尔本均值',
      trend: '常规水平',
      note: '大墨尔本犯罪率基准约 6,500 宗/10万人，看房时建议重点检查前后门门锁、窗户防盗插销及外围感应灯。'
    },
    socialHousing: {
      ratio: '2.9%',
      melbAvg: '2.9%',
      riskLevel: 'green',
      badge: '参考大墨尔本均值',
      dist500m: '建议结合地图核查周边 500m 街区',
      dist1km: '建议结合地图核查周边 1km 街区',
      estates: ['大墨尔本社会住房平均占比约 2.9%'],
      note: reasonNote
    },
    devProjects: {
      statusBadge: '请核查市政厅规划登记册',
      projects: [
        {
          permit: 'Council Register',
          name: '周边近期公开规划许可（Planning Permit）查询',
          dist: '周边区域',
          status: '公开公示',
          impact: '可通过所属市政厅（Council）官网 Planning Register 查询周边最新开发许可。'
        }
      ]
    },
    areaStats10y: [],
    valuations: [
      { source: 'realestate.com.au (realEstimate™ / PropTrack)', mid: null, low: null, high: null, rent: null, updated: '官方原档', note: '点击按钮直达官网查看' },
      { source: 'property.com.au (PropTrack 独立地块模型)', mid: null, low: null, high: null, rent: null, updated: '官方原档', note: '点击按钮直达官网查看' },
      { source: 'Domain (Domain Property Profile)', mid: null, low: null, high: null, rent: null, updated: '官方原档', note: '点击按钮直达官网查看' }
    ],
    avmLow: null,
    avmMid: null,
    avmHigh: null,
    weeklyRent: 460
  };
}
