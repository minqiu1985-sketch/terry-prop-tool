// api/lookup.js - 全维州深度尽调云端检索接口（ES Module export default 版 · 自动适配现役 Gemini 联网模型）
const MEMORY_CACHE = new Map();
const RATE_LIMIT_MAP = new Map();

const CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 同一地址缓存 30 天，节省每日免费额度
const RATE_WINDOW_MS = 60 * 1000; // 1 分钟窗口
const MAX_REQ_PER_MIN = 8; // 单 IP 每分钟最多查 8 次

// 按优先级自动尝试现役支持 Google Search Grounding 的免费层级模型
const GEMINI_MODELS = [
  'gemini-2.5-flash-lite',
  'gemini-3-flash-preview',
  'gemini-2.5-pro'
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

    // 1. 输入校验与防 Prompt Injection 长度限制
    if (!address || typeof address !== 'string') {
      return res.status(400).json({ error: '请输入有效的维州房屋地址' });
    }
    const cleanAddress = address.replace(/[\r\n\t`]/g, ' ').replace(/\s+/g, ' ').trim();
    if (cleanAddress.length < 4 || cleanAddress.length > 100) {
      return res.status(400).json({ error: '地址长度需在 4 至 100 个字符之间' });
    }

    const cacheKey = cleanAddress.toLowerCase();

    // 2. 优先命中 30 天云端缓存（0 消耗秒出结果）
    const cached = MEMORY_CACHE.get(cacheKey);
    if (cached && Date.now() - cached.ts < CACHE_TTL_MS) {
      return res.status(200).json({ ...cached.data, cached: true });
    }

    // 3. 基础防刷频控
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
        buildQuotaFallback(
          cleanAddress,
          '查询过于频繁，请 1 分钟后再试；或直接添加过户师 Terry 微信（Terryatau）人工免费代查。'
        )
      );
    }

    const GEMINI_KEY = process.env.GEMINI_API_KEY;
    if (!GEMINI_KEY) {
      return res.status(200).json(
        buildQuotaFallback(
          cleanAddress,
          'Vercel 环境变量 GEMINI_API_KEY 未配置或未重新部署（Redeploy），当前为基准参考模式。'
        )
      );
    }

    // 4. 调用现役 Gemini 模型 + Google Search Grounding 检索该房产及其区域的全部 1–8 项真实数据
    const prompt = `你现在是「Terry的房产检索工具」的数据引擎。请使用 Google 搜索检索维多利亚州（Victoria, Australia）具体房产地址 "${cleanAddress}" 及其所属 Suburb 在 realestate.com.au、property.com.au、Domain、VicPlan、Find My School、Crime Statistics Agency Victoria (CSA) 及 ABS 的真实公开数据。

请严格输出纯 JSON 格式（严禁包含 \`\`\`json 等 Markdown 代码块标记，严禁输出任何多余解释文字）：

【核心准确性要求】
1. 必须严格保留真实门牌号、真实 Suburb 名称与 4 位维州邮编（严禁将具体 Suburb 错误写成 Melbourne）。
2. 第 01–06 项必须针对 "${cleanAddress}" 所在具体位置检索：
   - schools：该门牌对应的维州公立小学与公立中学学区（Find My School）。
   - zoneCode 与 overlays：该地块的维州规划分区（如 GRZ1、NRZ1、RGZ1、UGZ 等）及叠加层代码数组（如 ["HO"]、["LSIO"]、["DDO8"] 或 []）。
   - stations 与 markets：距离该具体门牌最近的火车站/电车站与购物中心/华人超市及实际距离。
   - crime：该 Suburb / LGA 在维州犯罪统计局（CSA）的真实总体犯罪率、入室盗窃率（每10万人）及趋势。
   - socialHousing：该 Suburb 的社会住房/公屋占比（对比大墨尔本均值 2.9%）及周边 500m/1km 邻近情况。
   - devProjects：该地块周边近期公开的市政规划许可（Planning Permit）或基建开发项目。
3. 第 07 项「areaStats10y」为【该区域过去 10 年交易统计 (2016–2026)】：请检索该门牌所属 Suburb 的独立屋（House）在 2016 至 2026 年间的年度中位价走势（median）与年度成交套数（volume），输出 2016 到 2026 共 11 个年份的数据点。
4. 第 08 项「valuations」与「avmLow / avmMid / avmHigh / weeklyRent」必须严格针对当前查询的【这一套具体门牌房产 "${cleanAddress}"】的独立估价（Property-specific AVM），严禁拿所属 Suburb 区域中位价冒充单套房产估价！
   - 请分别检索 "${cleanAddress}" 在 realestate.com.au (realEstimate™ / PropTrack)、property.com.au (PropTrack 独立地块模型)、Domain (Domain Property Profile) 三大平台针对该门牌的独立估价中位值（mid）、低值（low）、高值（high）、预估周租（rent）以及该门牌在对应网站的真实网页链接（url）。
   - 若某平台未公开该具体门牌的估价，mid 必须填 null，并在 note 中标注“该平台暂未公开此门牌具体估价”，严禁编造或用区域均价替代。

【必须严格遵守的 JSON 输出结构】
{
  "isLiveVerified": true,
  "fullAddress": "标准完整地址，如 8 Bligh Place, Wyndham Vale VIC 3024",
  "suburb": "真实Suburb名",
  "postcode": "4位邮编",
  "lga": "所属市政厅，如 Wyndham City Council",
  "specs": "户型与占地面积（如 3 房 · 2 卫 · 2 车位 · 土地 869㎡ · 1994年建；未搜到填 维州住宅物业）",
  "landSqm": 560,
  "doubleZone": false,
  "schools": [
    "对应公立小学名称 (对应公校小学 · 约X.Xkm)",
    "对应公立中学名称 (对应公校中学 · 约X.Xkm)"
  ],
  "zoneCode": "GRZ1",
  "overlays": [],
  "stations": [
    "最近火车站名称及距离"
  ],
  "markets": [
    "最近大型购物中心及华人超市距离"
  ],
  "chineseRatio": "8.5%",
  "ownerRatio": "76%",
  "medianIncome": "$1,980/周",
  "crime": {
    "totalRate": 5739,
    "melbAvg": 6500,
    "burglaryRate": 579,
    "melbBurglaryAvg": 580,
    "motorTheftRate": 412,
    "propertyDamageRate": 920,
    "riskLevel": "green",
    "badge": "对比大墨尔本均值评级",
    "trend": "近期趋势",
    "note": "对比所属 LGA 与大墨尔本均值（约 6,500 宗/10万人），说明入室盗窃与车辆盗窃风险及看房安防检查要点"
  },
  "socialHousing": {
    "ratio": "2.1%",
    "melbAvg": "2.9%",
    "riskLevel": "green",
    "badge": "低于大墨尔本均值",
    "dist500m": "500m 核心步行圈公屋邻近情况",
    "dist1km": "1km 延伸生活圈社会住房分布情况",
    "estates": ["周边社会住房参考点位"],
    "note": "说明所在 Suburb 社会住房占比（对比大墨尔本均值约 2.9%）及周边 500m/1km 邻近情况"
  },
  "devProjects": {
    "statusBadge": "周边开发动态概览",
    "projects": [
      {
        "permit": "规划许可编号或项目代号",
        "name": "周边近期公开规划许可或大型基建/商业开发名称",
        "dist": "距离本物业距离",
        "status": "当前审批或施工状态",
        "impact": "对本套房产采光、交通及升值的潜在影响"
      }
    ]
  },
  "areaStats10y": [
    { "year": "2016", "median": 415000, "volume": 440 },
    { "year": "2017", "median": 465000, "volume": 470 },
    { "year": "2018", "median": 485000, "volume": 410 },
    { "year": "2019", "median": 480000, "volume": 395 },
    { "year": "2020", "median": 505000, "volume": 370 },
    { "year": "2021", "median": 575000, "volume": 510 },
    { "year": "2022", "median": 595000, "volume": 430 },
    { "year": "2023", "median": 585000, "volume": 385 },
    { "year": "2024", "median": 598000, "volume": 405 },
    { "year": "2025", "median": 608000, "volume": 420 },
    { "year": "2026", "median": 618000, "volume": 435 }
  ],
  "valuations": [
    {
      "source": "realestate.com.au (realEstimate™ / PropTrack)",
      "mid": 620000,
      "low": 580000,
      "high": 660000,
      "rent": 425,
      "url": "https://www.realestate.com.au/property/...",
      "updated": "2026年12月",
      "note": "波动区间与置信度说明"
    },
    {
      "source": "property.com.au (PropTrack 独立地块模型)",
      "mid": 633000,
      "low": 590000,
      "high": 680000,
      "rent": 425,
      "url": "https://www.property.com.au/vic/...",
      "updated": "2026年12月",
      "note": "折合地价（$/㎡）与地块评估"
    },
    {
      "source": "Domain (Domain Property Profile)",
      "mid": null,
      "low": null,
      "high": null,
      "rent": null,
      "url": "https://www.domain.com.au/property-profile/...",
      "updated": "2026年12月",
      "note": "该平台暂未公开此门牌具体估价"
    }
  ],
  "avmLow": 590000,
  "avmMid": 633000,
  "avmHigh": 680000,
  "weeklyRent": 425
}`;

    let geminiJson = null;
    let lastErrorMsg = '';
    let usedModel = '';

    for (const modelName of GEMINI_MODELS) {
      const geminiResp = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${modelName}:generateContent?key=${GEMINI_KEY}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            tools: [{ google_search: {} }],
            generationConfig: {
              temperature: 0.1
            }
          })
        }
      );

      if (geminiResp.status === 429) {
        return res.status(200).json(
          buildQuotaFallback(
            cleanAddress,
            '今日免费 AI 实时检索通道已满（明日自动恢复）。您可点击下方链接直达官方原档，或直接添加过户师 Terry 微信（Terryatau）免费人工代查！'
          )
        );
      }

      if (geminiResp.ok) {
        geminiJson = await geminiResp.json();
        usedModel = modelName;
        break;
      }

      const errBody = await geminiResp.text();
      lastErrorMsg = `${modelName} HTTP ${geminiResp.status}: ${errBody.slice(0, 120)}`;
      if (geminiResp.status === 404 || geminiResp.status === 400) {
        continue;
      }
      throw new Error(lastErrorMsg);
    }

    if (!geminiJson) {
      throw new Error(lastErrorMsg || '所有备选模型均暂不可用');
    }

    let rawText = geminiJson?.candidates?.[0]?.content?.parts?.map(p => p.text || '').join('') || '';
    rawText = rawText.replace(/^```json\s*/i, '').replace(/```\s*$/i, '').trim();
    const jsonMatch = rawText.match(/\{[\s\S]*\}/);
    if (!jsonMatch) throw new Error('Invalid JSON structure from Gemini');

    const parsedData = JSON.parse(jsonMatch[0]);
    parsedData.isLiveVerified = true;
    parsedData.modelUsed = usedModel;

    // 严格校准第 08 项单套房产估价汇总字段，防止模型误填区域均价
    if (Array.isArray(parsedData.valuations)) {
      const validVals = parsedData.valuations.filter(v => v && typeof v.mid === 'number' && v.mid > 0);
      if (validVals.length > 0) {
        parsedData.avmMid = Math.round(validVals.reduce((s, v) => s + v.mid, 0) / validVals.length);
        parsedData.avmLow = Math.min(...validVals.map(v => (typeof v.low === 'number' && v.low > 0) ? v.low : v.mid));
        parsedData.avmHigh = Math.max(...validVals.map(v => (typeof v.high === 'number' && v.high > 0) ? v.high : v.mid));
        const validRents = validVals.filter(v => typeof v.rent === 'number' && v.rent > 0);
        if (validRents.length > 0) {
          parsedData.weeklyRent = Math.round(validRents.reduce((s, v) => s + v.rent, 0) / validRents.length);
        }
      } else {
        parsedData.avmLow = null;
        parsedData.avmMid = null;
        parsedData.avmHigh = null;
      }
    }

    MEMORY_CACHE.set(cacheKey, { ts: Date.now(), data: parsedData });

    return res.status(200).json({ ...parsedData, cached: false });
  } catch (err) {
    console.error('Lookup fallback triggered:', err);
    const addrText = (req.body && typeof req.body.address === 'string') ? req.body.address.trim() : 'Victoria Property';
    return res.status(200).json(
      buildQuotaFallback(
        addrText,
        `实时联网检索暂时繁忙（${err?.message || '网络波动'}），已为您切换至基准参考模式。`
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
      note: '大墨尔本犯罪率基准约 6,500 宗/10万人，看房时建议重点检查前后门门锁（Deadlock）、窗户防盗插销及外围感应灯。'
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
      { source: 'realestate.com.au (realEstimate™ / PropTrack)', mid: null, low: null, high: null, rent: null, updated: '官方原档', note: '该平台暂未公开此门牌具体估价' },
      { source: 'property.com.au (PropTrack 独立地块模型)', mid: null, low: null, high: null, rent: null, updated: '官方原档', note: '该平台暂未公开此门牌具体估价' },
      { source: 'Domain (Domain Property Profile)', mid: null, low: null, high: null, rent: null, updated: '官方原档', note: '该平台暂未公开此门牌具体估价' }
    ],
    avmLow: null,
    avmMid: null,
    avmHigh: null,
    weeklyRent: 460
  };
}