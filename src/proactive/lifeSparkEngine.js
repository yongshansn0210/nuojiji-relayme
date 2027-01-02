// 云端动态日常 & 职业抽签引擎（含每日动态关键词、Tracery 组合日常池、角色专属职业池、多天长期大事件）
// - 每日根据「日期/季节/星期 + 角色当地真实天气 + 最近聊天语境 + 进行中长期事件」自动刷新关键词
// - 每轮主动消息用当日关键词粗筛 + 去重抽 4 条简短灵感火花，交给 4h 自行决定用哪条（不贴合可直接不用）
// - 长期大事件（如新单曲筹备上线、个人社团新抓制作等）持续逗留多天，直到过了目标日期或模型明确标完结才撤下
// - 零额外付费 API 调用，数据存在 D1 kv_store (key: spark:<charId>)

const SPARK_KEY_PREFIX = 'spark:';
const SPARK_TTL_SEC = 90 * 24 * 3600;
const USED_COOLDOWN_MS = 14 * 24 * 3600_000;   // 被采用过的灵感：14 天内不重复
const DRAWN_COOLDOWN_MS = 3 * 24 * 3600_000;   // 仅抽到但未采用的灵感：3 天内不重复
const ARC_COOLDOWN_MS = 45 * 24 * 3600_000;    // 完结过的长期事件：45 天内不重复
const ARC_REST_BETWEEN_MS = 2 * 24 * 3600_000; // 上一个长期事件结束后隔 2 天再自然开启下一个
const WEATHER_CACHE_MS = 6 * 3600_000;
const KEYWORD_REFRESH_MS = 2 * 3600_000;

// 角色元配置（可扩展；其他新角色自动落入通用池）
const CHAR_PROFILES = {
    'b5ebb425-28ec-4333-80ce-c9c79dade073': {
        key: 'asakura',
        name: '浅仓琉',
        city: '东京高圆寺',
        lat: 35.705,
        lon: 139.649,
        utcOffsetSec: 9 * 3600,
        baseKeywords: ['声优', '宅录', '台本', '社团', '高圆寺', '7-11', '推理小说', '深夜', '护嗓'],
    },
    '082967a8-684f-41f3-872b-567afb652b06': {
        key: 'cenxia',
        name: '岑夏',
        city: '上海',
        lat: 31.230,
        lon: 121.473,
        utcOffsetSec: 8 * 3600,
        baseKeywords: ['歌手', '练歌', 'demo', '棚录', '阮瑜', '上海', '音乐', '护嗓', '追番'],
    },
};

function detectProfile(charId, charName = '') {
    if (CHAR_PROFILES[charId]) return CHAR_PROFILES[charId];
    const n = String(charName || '');
    if (n.includes('浅仓') || n.includes('夜凪')) return CHAR_PROFILES['b5ebb425-28ec-4333-80ce-c9c79dade073'];
    if (n.includes('岑夏')) return CHAR_PROFILES['082967a8-684f-41f3-872b-567afb652b06'];
    return { key: 'generic', name: n || '角色', city: '', lat: null, lon: null, utcOffsetSec: 8 * 3600, baseKeywords: ['日常', '工作', '美食'] };
}

// ===== 1. 浅仓琉专属池（DLsite 乙女抓声优 + 个人社团 yonagi room + 游戏动画配音 + 东京高圆寺日常） =====
const POOL_ASAKURA_CAREER = [
    { id: 'as_c01', kind: 'career', tags: ['声优', '台本', '深夜', '宅录'], text: '刚收到新台本翻了两页，有句台词的语气转折挺微妙，自己在房间试读了好几遍' },
    { id: 'as_c02', kind: 'career', tags: ['社团', '宅录', '深夜'], text: '深夜给 yonagi room 的新轨配环境音 SE，拿水杯和布料捣鼓半天感觉像在做手工' },
    { id: 'as_c03', kind: 'career', tags: ['社团', '台本', '工作'], text: '画师发来新抓封面的线稿草图，构图比预想的更有氛围感' },
    { id: 'as_c04', kind: 'career', tags: ['声优', '护嗓', '深夜', '冷'], text: '连续录了两小时压低声线的戏份，嗓子有点干，含着润喉糖喝温蜂蜜水缓一缓' },
    { id: 'as_c05', kind: 'career', tags: ['声优', '宅录', '小乌龙'], text: '回听刚才录完的一轨发现把一句气声录太重了，自己听着都忍不住笑场重录' },
    { id: 'as_c06', kind: 'career', tags: ['声优', '外出', '工作', '电车'], text: '去录音棚录一款独立游戏的角色台词，比宅录久违地见到其他工作人员有点不习惯' },
    { id: 'as_c07', kind: 'career', tags: ['社团', '工作', '深夜'], text: '剪完一段 DLsite 用的免费试听版，卡点卡到耳朵发木' },
    { id: 'as_c08', kind: 'career', tags: ['声优', '台本', '小乌龙'], text: '看台本看到一处搞笑错字，差点一本正经照着念出来，给剧本老师发了确认消息' },
    { id: 'as_c09', kind: 'career', tags: ['声优', '宅录', '居家'], text: '清理宅录角落时发现麦克风防喷罩歪了，顺手把缠在一起的监听耳机线理直' },
    { id: 'as_c10', kind: 'career', tags: ['社团', '工作', '深夜'], text: '在看新企划的进度表，跟后期对完降噪细节，总算能喘口气' },
    { id: 'as_c11', kind: 'career', tags: ['声优', '工作', '日常'], text: '偶遇熟人问起最近忙不忙，又顺口拿“自由编辑赶稿”的借口糊弄过去了' },
    { id: 'as_c12', kind: 'career', tags: ['声优', '护嗓', '居家', '干燥'], text: '冬天房间开了暖气太干，赶紧把加湿器灌满水怕明天录正片嗓子哑掉' },
    { id: 'as_c13', kind: 'career', tags: ['声优', '工作', '外出'], text: '刚试完一个动画/乙女游戏新角色的音，性格跟平时接的类型不太一样还挺新鲜' },
    { id: 'as_c14', kind: 'career', tags: ['社团', '深夜', '情绪'], text: '翻到以前社团早期作品的评论，看到有人夸台词节奏细节，悄悄有点开心' },
];

const POOL_ASAKURA_LIFE = [
    { id: 'as_l01', kind: 'life', tags: ['7-11', '深夜', '饮食', '冷'], text: '半夜去 7-11 买热饮，顺手盯上了冬季限定的甜点/肉包' },
    { id: 'as_l02', kind: 'life', tags: ['高圆寺', '推理小说', '外出', '周末'], text: '路过高圆寺一家旧书店，在推理小说角淘到一本冷门旧版书' },
    { id: 'as_l03', kind: 'life', tags: ['冷', '电车', '外出'], text: '在站台等电车风吹得耳朵发凉，把手缩进卫衣口袋里发呆' },
    { id: 'as_l04', kind: 'life', tags: ['居家', '老家', '冷', '饮食'], text: '钻在暖和的地方懒得起身，泡了杯热茶结果刷手机放到温掉' },
    { id: 'as_l05', kind: 'life', tags: ['居家', '推理小说', '深夜'], text: '看推理小说看到诡计揭晓前卡住，忍不住先把后面翻了一页又赶紧合上' },
    { id: 'as_l06', kind: 'life', tags: ['雨', '外出', '7-11'], text: '出门前看着阴天没带伞，结果刚走到路口就飘雨，又在便利店买了一把透明伞' },
    { id: 'as_l07', kind: 'life', tags: ['高圆寺', '外出', '小动物'], text: '巷口围墙上蹲着一只圆滚滚的流浪猫，对视了三秒它扭头走了' },
    { id: 'as_l08', kind: 'life', tags: ['居家', '怀旧', '小乌龙'], text: '穿去年的旧针织衫/外套时从口袋摸出一张旧票根和几枚硬币' },
    { id: 'as_l09', kind: 'life', tags: ['居家', '饮食', '深夜'], text: '凌晨饿了懒得做大菜，随便煮了碗简单的热汤面/泡面加个蛋' },
    { id: 'as_l10', kind: 'life', tags: ['晴', '周末', '居家'], text: '难得白天醒得早看见太阳不错，把被子顺手晒了晒' },
];

// ===== 2. 岑夏专属池（签约纯 Vocal 新人歌手；懂编曲乐理会参与 demo 修改建议 + 乐器略有涉猎想以后正经学 + 室友搭档阮瑜 + 上海日常） =====
const POOL_CENXIA_CAREER = [
    { id: 'cx_c01', kind: 'career', tags: ['歌手', 'demo', '练歌', '工作'], text: '公司刚发来一首新 demo，试唱完觉得副歌前两小节配器太挤，正在记时间轴准备提修改建议，让进歌更贴自己声线' },
    { id: 'cx_c02', kind: 'career', tags: ['歌手', '阮瑜', '练歌', '音乐'], text: '在客厅跟阮瑜对着新编曲初稿拉扯了半小时，提议把桥段鼓点收掉换留白，顺手清唱了一遍证明这样更有张力' },
    { id: 'cx_c03', kind: 'career', tags: ['歌手', '棚录', '工作', '外出'], text: '进录音棚录了一下午人声干声，最后一句情绪终于一条过，出棚腿都是软的' },
    { id: 'cx_c04', kind: 'career', tags: ['歌手', '护嗓', '冷', '干燥'], text: '最近练歌用嗓有点猛，老老实实泡了胖大海/温蜂蜜水，盯着冰奶茶不敢下单' },
    { id: 'cx_c05', kind: 'career', tags: ['歌手', '工作', '音乐'], text: '混音师把初版人声混音发回来了，戴上耳机反复挑刺纠结人声要不要再靠前一点、混响收干净些' },
    { id: 'cx_c06', kind: 'career', tags: ['歌手', '外出', '穿搭', '工作'], text: '去公司试宣传照的造型衣服，造型师盯着他那撮银色挑染和狼尾研究半天' },
    { id: 'cx_c07', kind: 'career', tags: ['歌手', '练歌', '小乌龙'], text: '在家哼歌做开嗓唇颤音，被路过客厅的阮瑜吐槽像家里摩托发动了' },
    { id: 'cx_c08', kind: 'career', tags: ['歌手', '音乐', '深夜'], text: '半夜在网易云翻到自己以前歌底下的搞笑评论，笑完又有点莫名感动' },
    { id: 'cx_c09', kind: 'career', tags: ['歌手', '工作', '外出'], text: '跟经纪人对接完接下来的宣发和发歌排期，顺便被叮嘱别熬夜乱吃辣' },
    { id: 'cx_c10', kind: 'career', tags: ['歌手', '练歌', '音乐'], text: '扒了一首冷门老歌的唱法与编曲层次，顺手把觉得巧妙的段落截出来记进备忘录' },
    { id: 'cx_c11', kind: 'career', tags: ['歌手', '棚录', '护嗓'], text: '录完试唱 demo 嗓子微微发紧，决定今晚闭麦当哑巴休养一下' },
    { id: 'cx_c12', kind: 'career', tags: ['歌手', '阮瑜', '工作'], text: '拍了一段随手清唱的十几秒小视频给阮瑜审，结果两人光顾着挑滤镜拍了半小时' },
    { id: 'cx_c13', kind: 'career', tags: ['歌手', '音乐', '情绪'], text: '单曲循环了一首特别戳人的冷门歌，脑子里突然开始想“要是把主歌配器抽空一点换我来唱会是什么味道”' },
    { id: 'cx_c14', kind: 'career', tags: ['歌手', '外出', '周末'], text: '路过一家 livehouse 门口听见里面在调音试鼓，脚痒得差点想买票钻进去看现场' },
    { id: 'cx_c15', kind: 'career', tags: ['歌手', '音乐', '居家', '阮瑜'], text: '突然手痒借了阮瑜的吉他/键盘试着按了几个基础和弦，虽然生疏但又冒出以后抽空正经学门乐器的念头' },
    { id: 'cx_c16', kind: 'career', tags: ['歌手', 'demo', '工作', '音乐'], text: '跟制作人语音沟通新歌 demo 改版，提了降半个调和副歌前加一拍停顿的建议，对方听完居然秒采纳' },
];

const POOL_CENXIA_LIFE = [
    { id: 'cx_l01', kind: 'life', tags: ['阮瑜', '饮食', '居家', '晚'], text: '晚上跟阮瑜猜拳决定点哪家外卖，结果两人纠结了四十分钟差点错过配送时间' },
    { id: 'cx_l02', kind: 'life', tags: ['上海', '外出', '冷'], text: '在上海街头吹了阵冷风，钻进街角便利店买了杯热饮暖手' },
    { id: 'cx_l03', kind: 'life', tags: ['发型', '居家', '小乌龙'], text: '起床发现狼尾后面翘得像天线，顺手扎了个小揪揪结果照镜子越看越呆' },
    { id: 'cx_l04', kind: 'life', tags: ['健身', '居家', '日常'], text: '在家做完一组核心和俯卧撑，手抖得连矿泉水瓶盖都拧得费劲' },
    { id: 'cx_l05', kind: 'life', tags: ['追番', '深夜', '居家'], text: '刷到一个离谱二次元鬼畜/搞笑二创切片，笑得差点把耳机甩飞' },
    { id: 'cx_l06', kind: 'life', tags: ['雨', '上海', '外出'], text: '上海突然飘起小雨，出门没看天气预报差点把刚打理好的刘海淋塌' },
    { id: 'cx_l07', kind: 'life', tags: ['饮食', '深夜', '小乌龙'], text: '半夜嘴馋想吃广式夜宵/烧烤，刷了半小时外卖图最后含泪啃了片面包' },
    { id: 'cx_l08', kind: 'life', tags: ['上海', '外出', '小动物'], text: '在小区楼下撞见一只极其嚣张的胖橘猫，试图撸它被嫌弃地一巴掌拍开' },
    { id: 'cx_l09', kind: 'life', tags: ['居家', '晴', '周末'], text: '周末睡到自然醒发现太阳晒到床尾，赖在被窝里刷手机不想动弹' },
    { id: 'cx_l10', kind: 'life', tags: ['饮食', '外出', '日常'], text: '本来只是下楼拿个快递，路过奶茶/烤肠摊没忍住顺手拎了吃的回来' },
];

// ===== 3. Tracery 风格正交组合池（每次动态拼装，几百种不重样的鲜活日常切片） =====
const TRACERY_SLOTS = {
    drink: ['热茶', '美式', '热牛奶', '温蜂蜜水', '热可可'],
    mishap: ['泡好后顾着看手机忘喝，端起来已经变凉了', '刚准备喝就手滑差点洒键盘上', '喝到一半发现杯底没化开'],
    pocketItem: ['一张早就过期的电影/车票根', '一枚不知道哪天塞进去的硬币', '一颗皱巴巴的润喉糖'],
    techGlitch: ['蓝牙耳机只连上了一边，折腾半天发现另一边没电', '手机只剩 3% 才发现充电线松了没充进去', '刚想拍个好笑的瞬间镜头糊成一团'],
    weatherFeelCold: ['风刮过来冷得缩脖子', '屋里暖气/空调吹久了嘴唇有点干', '刚洗完手凉得像冰块'],
    weatherFeelRain: ['窗外雨点敲玻璃的声音听着莫名犯困', '地上湿漉漉的反光还挺好看', '空气湿冷湿冷的只想窝在屋里'],
    weatherFeelSunny: ['难得太阳晒进窗户暖洋洋的', '傍晚天边泛着一点淡粉色', '吹着微风居然心情变好了点'],
};

function buildTracerySparks(dateKey, weatherTags) {
    // 用日期做确定性散列，保证同一天内稳定、跨天自然轮换
    let h = 2166136261;
    for (let i = 0; i < dateKey.length; i++) {
        h ^= dateKey.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    const pick = (arr, salt) => arr[Math.abs((h + salt * 7919) | 0) % arr.length];

    const out = [
        {
            id: `tr_drink_${dateKey.slice(5)}`,
            kind: 'life',
            tags: ['居家', '饮食', '小乌龙'],
            text: `刚弄了杯${pick(TRACERY_SLOTS.drink, 1)}，结果${pick(TRACERY_SLOTS.mishap, 2)}`,
        },
        {
            id: `tr_pocket_${dateKey.slice(5)}`,
            kind: 'life',
            tags: ['外出', '怀旧', '小乌龙'],
            text: `翻外套口袋时意外摸出${pick(TRACERY_SLOTS.pocketItem, 3)}`,
        },
        {
            id: `tr_tech_${dateKey.slice(5)}`,
            kind: 'life',
            tags: ['居家', '深夜', '小乌龙'],
            text: pick(TRACERY_SLOTS.techGlitch, 4),
        },
    ];

    if (weatherTags.includes('雨')) {
        out.push({ id: `tr_wx_rain_${dateKey.slice(5)}`, kind: 'life', tags: ['雨', '天气'], text: pick(TRACERY_SLOTS.weatherFeelRain, 5) });
    } else if (weatherTags.includes('冷')) {
        out.push({ id: `tr_wx_cold_${dateKey.slice(5)}`, kind: 'life', tags: ['冷', '天气'], text: pick(TRACERY_SLOTS.weatherFeelCold, 6) });
    } else {
        out.push({ id: `tr_wx_sun_${dateKey.slice(5)}`, kind: 'life', tags: ['晴', '天气'], text: pick(TRACERY_SLOTS.weatherFeelSunny, 7) });
    }
    return out;
}

// ===== 4. 长期大事件池（持续 5~10 天，直到过期或明确提到完结才撤下） =====
const ARC_POOL_ASAKURA = [
    {
        id: 'arc_as_yonagi_cd',
        title: '个人社团「yonagi room」新作乙女抓制作与上架筹备',
        stages: ['前期啃新台本、试声线与语速节奏', '深夜宅录正片台词与自配环境音 SE', '后期修底噪、剪试听版并等封面完稿', '提交 DLsite 审核、准备上架发布'],
        days: 9,
        tags: ['社团', '声优', '宅录', '台本', '深夜'],
    },
    {
        id: 'arc_as_indie_game',
        title: '受邀独立乙女/剧情游戏角色配音项目',
        stages: ['研读游戏角色设定集与人设关系', '进棚集中录制主线语音与情绪爆发戏', '补录分支剧情彩蛋台词，准备杀青'],
        days: 8,
        tags: ['声优', '工作', '外出', '台本'],
    },
    {
        id: 'arc_as_anime_guest',
        title: '新动画/广播剧客串角色试音与棚录',
        stages: ['练习角色试音片段、抓人物反差感', '去录音棚与制作组对戏合录', '收尾补录与核对返修'],
        days: 6,
        tags: ['声优', '工作', '外出'],
    },
    {
        id: 'arc_as_bonus_track',
        title: '社团纪念特典音轨加录企划',
        stages: ['构思轻松贴耳的小彩蛋台词桥段', '深夜宅录与修音', '打包上线送给听众'],
        days: 5,
        tags: ['社团', '宅录', '深夜'],
    },
    {
        id: 'arc_as_mic_setup',
        title: '宅录麦克风/声卡参数调优与房间吸音整理',
        stages: ['对比新防喷罩与底噪表现', '深夜实测贴耳气声与近讲效果', '收尾整理线材定型'],
        days: 5,
        tags: ['宅录', '居家', '深夜'],
    },
];

const ARC_POOL_CENXIA = [
    {
        id: 'arc_cx_new_single',
        title: '个人新单曲筹备与上线（试唱打磨 + 参与编曲修改建议 + 棚录）',
        stages: ['拿公司或制作人给的新 demo 试唱定调，结合声线提编曲与段落修改建议', '进录音棚录主唱干声与和声叠录', '等混音母带微调人声与配器平衡、拍单曲宣传照', '预热倒计时、准备上线发歌'],
        days: 10,
        tags: ['歌手', 'demo', '棚录', '练歌', '工作'],
    },
    {
        id: 'arc_cx_livehouse',
        title: '上海小型 Livehouse 拼盘演出筹备',
        stages: ['和搭档阮瑜顺歌单、磨现场气息分配', '排练室带麦合排、找现场互动状态', '试演出造型与走台彩排', '正式登台演出'],
        days: 7,
        tags: ['歌手', '阮瑜', '上海', '外出', '练歌'],
    },
    {
        id: 'arc_cx_cover_project',
        title: '特别翻唱单曲录制企划',
        stages: ['挑歌并研究副歌情绪层次与咬字', '进棚录清亮人声版本', '等后期修音混音与拍简短花絮发布'],
        days: 6,
        tags: ['歌手', '练歌', '音乐', '棚录'],
    },
    {
        id: 'arc_cx_ost_audition',
        title: '剧集/游戏插曲试唱邀约',
        stages: ['拆解歌词意境，练两种不同情绪版本', '录完试唱 demo 交给制作方', '等待反馈与可能的正式进棚'],
        days: 6,
        tags: ['歌手', 'demo', '工作', '护嗓'],
    },
    {
        id: 'arc_cx_promo_shoot',
        title: '新单曲/艺人视觉定妆与物料拍摄周',
        stages: ['和团队敲定妆发与服装风格（保住狼尾挑染）', '棚拍宣传硬照与短视频花絮', '挑精修图定稿准备宣发'],
        days: 5,
        tags: ['歌手', '穿搭', '发型', '外出'],
    },
];

// ===== 5. 工具函数：日期、真实天气、最近聊天关键词提取 =====
function localDateInfo(now, utcOffsetSec) {
    const d = new Date(now + utcOffsetSec * 1000);
    const y = d.getUTCFullYear();
    const m = d.getUTCMonth() + 1;
    const day = d.getUTCDate();
    const hour = d.getUTCHours();
    const dow = d.getUTCDay(); // 0=Sun..6=Sat
    const dateKey = `${y}-${String(m).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    const tags = [];
    if (dow === 0 || dow === 6) tags.push('周末'); else tags.push('工作日');
    if (m === 12 || m <= 2) tags.push('冬', '冷');
    else if (m >= 3 && m <= 5) tags.push('春');
    else if (m >= 6 && m <= 8) tags.push('夏', '热');
    else tags.push('秋');
    if (hour >= 22 || hour < 5) tags.push('深夜');
    else if (hour >= 18) tags.push('晚');
    else if (hour < 11) tags.push('早');
    return { dateKey, month: m, day, hour, dow, tags };
}

async function fetchLocalWeatherTags(profile) {
    if (profile.lat == null || profile.lon == null) return { tags: [], desc: '' };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 2500);
    try {
        const url = `https://api.open-meteo.com/v1/forecast?latitude=${profile.lat}&longitude=${profile.lon}&current=temperature_2m,weather_code,relative_humidity_2m&timezone=auto`;
        const resp = await fetch(url, { signal: ctrl.signal });
        if (!resp.ok) return { tags: [], desc: '' };
        const data = await resp.json();
        const cur = data?.current || {};
        const temp = Number(cur.temperature_2m);
        const code = Number(cur.weather_code);
        const hum = Number(cur.relative_humidity_2m);
        const tags = [];
        if (Number.isFinite(temp)) {
            if (temp <= 10) tags.push('冷');
            else if (temp >= 28) tags.push('热');
        }
        if (Number.isFinite(hum) && hum <= 40) tags.push('干燥');
        if ((code >= 51 && code <= 67) || (code >= 80 && code <= 99)) tags.push('雨');
        else if (code >= 71 && code <= 77) tags.push('雪', '冷');
        else if (code <= 1) tags.push('晴');
        else tags.push('阴');

        const cond = tags.includes('雨') ? '有雨' : tags.includes('雪') ? '降雪' : tags.includes('晴') ? '晴' : '多云';
        const desc = Number.isFinite(temp) ? `${profile.city}${cond} ${Math.round(temp)}°C` : '';
        return { tags, desc };
    } catch {
        return { tags: [], desc: '' };
    } finally {
        clearTimeout(timer);
    }
}

const CHAT_TOPIC_RULES = [
    { tag: '老家', re: /老家|実家|親父|爸妈|こたつ|暖桌|年糕|餅/i },
    { tag: '宅录', re: /宅录|录音|収録|マイク|底噪|SE|台本|脚本/i },
    { tag: '棚录', re: /棚录|录音棚|demo|混音|干声|母带|试唱|练歌|声乐/i },
    { tag: '歌手', re: /新歌|单曲|发歌|演出|livehouse|乐队|主唱|专辑|吉他|网易云/i },
    { tag: '阮瑜', re: /阮瑜|室友|合租/i },
    { tag: '护嗓', re: /嗓子|喉|润喉|蜂蜜|哑|干/i },
    { tag: '推理小说', re: /小说|推理|书店|方舟|白井|孤島|本屋/i },
    { tag: '追番', re: /动画|番|孤独摇滚|漫画|二次元|游戏/i },
    { tag: '饮食', re: /吃|外卖|奶茶|便利店|7-11|牛扒|烤|拉面|饭|饿|零食/i },
    { tag: '冷', re: /冷|さむ|冻|暖气|暖房|外套|羽绒|ジャージ/i },
    { tag: '发型', re: /理发|刘海|狼尾|头发|挑染|辫子/i },
    { tag: '外出', re: /出门|駅|电车|逛|街|店|买/i },
    { tag: '深夜', re: /熬夜|困|眠い|睡|晚安|おやすみ/i },
];

function extractChatKeywords(recentMessages) {
    const tail = (Array.isArray(recentMessages) ? recentMessages : []).slice(-25);
    const text = tail.map(m => String(m?.text || m?.content || '')).join('\n');
    const hit = [];
    for (const r of CHAT_TOPIC_RULES) {
        if (r.re.test(text)) hit.push(r.tag);
    }
    return hit;
}

function getArcStageHint(arc, now) {
    const stages = Array.isArray(arc?.stages) ? arc.stages : [];
    if (!stages.length) return arc?.stageHint || '';
    const start = Number(arc.startedAt) || now;
    const end = Number(arc.endAt) || (start + 7 * 86400_000);
    const progress = Math.max(0, Math.min(0.999, (now - start) / Math.max(1, end - start)));
    const idx = Math.min(stages.length - 1, Math.floor(progress * stages.length));
    return stages[idx];
}

function formatMonthDay(ms, utcOffsetSec) {
    const d = new Date(ms + utcOffsetSec * 1000);
    return `${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

async function loadSparkState(env, charId) {
    if (!env?.OUTBOX) return {};
    try {
        const raw = await env.OUTBOX.get(`${SPARK_KEY_PREFIX}${charId}`);
        return raw ? JSON.parse(raw) : {};
    } catch {
        return {};
    }
}

async function saveSparkState(env, charId, state) {
    if (!env?.OUTBOX) return;
    try {
        await env.OUTBOX.put(`${SPARK_KEY_PREFIX}${charId}`, JSON.stringify(state), { expirationTtl: SPARK_TTL_SEC });
    } catch (e) {
        console.warn('[lifeSpark] save failed:', e?.message);
    }
}

function pruneMap(mapObj, cutoff) {
    const out = {};
    if (!mapObj || typeof mapObj !== 'object') return out;
    for (const [k, v] of Object.entries(mapObj)) {
        if (Number(v) > cutoff) out[k] = Number(v);
    }
    return out;
}

function ensureArcLifecycle(state, profile, now) {
    const activeArcs = [];
    const doneHistory = pruneMap(state.doneArcs, now - ARC_COOLDOWN_MS);
    let lastArcEndedAt = Number(state.lastArcEndedAt) || 0;

    for (const arc of (Array.isArray(state.activeArcs) ? state.activeArcs : [])) {
        if (!arc || arc.status === 'done') continue;
        if (Number(arc.endAt) > 0 && now > Number(arc.endAt)) {
            doneHistory[arc.id] = now;
            lastArcEndedAt = Math.max(lastArcEndedAt, now);
            continue;
        }
        activeArcs.push(arc);
    }

    // 若当前没有进行中的长期事件，且距离上次完结已过休息期 → 自然抽取 1 个未在 45 天内用过的职业/长期事件
    if (activeArcs.length === 0 && (now - lastArcEndedAt) >= ARC_REST_BETWEEN_MS) {
        const arcPool = profile.key === 'asakura'
            ? ARC_POOL_ASAKURA
            : (profile.key === 'cenxia' ? ARC_POOL_CENXIA : []);
        const eligible = arcPool.filter(a => !doneHistory[a.id]);
        if (eligible.length) {
            const picked = eligible[Math.floor(Math.random() * eligible.length)];
            const days = Math.max(4, Number(picked.days) || 7);
            activeArcs.push({
                id: picked.id,
                title: picked.title,
                stages: picked.stages,
                tags: picked.tags || [],
                startedAt: now,
                endAt: now + days * 86400_000,
                status: 'active',
            });
        }
    }

    return { activeArcs, doneArcs: doneHistory, lastArcEndedAt };
}

/**
 * 准备当轮动态关键词、长期进行中事件与 4 条候选灵感火花。
 * - mode === 'proactive'：完整输出「长期进行中事项 + 4 条粗筛随机灵感火花（职业+日常+惊喜）」
 * - mode === 'delay'：仅输出极简 1 行「长期进行中事项」背景，不抢用户刚聊的话题
 */
export async function prepareLifeSparks(env, rec, { mode = 'proactive', now = Date.now() } = {}) {
    const charId = String(rec?.charId || '');
    if (!charId) return { promptBlock: '', drawnIds: [], state: null };

    const profile = detectProfile(charId, rec?.timeSpec?.charName);
    const utcOff = (typeof rec?.charUtcOffsetSeconds === 'number') ? rec.charUtcOffsetSeconds : profile.utcOffsetSec;
    const dateInfo = localDateInfo(now, utcOff);
    const state = await loadSparkState(env, charId);

    // 1. 维护长期事件生命周期（过期自动撤下，空档期自动开启新企划）
    const { activeArcs, doneArcs, lastArcEndedAt } = ensureArcLifecycle(state, profile, now);

    // 2. 每日天气缓存（6 小时刷一次）
    let weather = state.weather || { tags: [], desc: '', fetchedAt: 0 };
    if (!weather.fetchedAt || (now - Number(weather.fetchedAt)) > WEATHER_CACHE_MS) {
        const freshW = await fetchLocalWeatherTags(profile);
        if (freshW.tags.length || freshW.desc) {
            weather = { ...freshW, fetchedAt: now };
        }
    }

    // 3. 每日动态关键词（跨天或超过 2 小时刷新，融合日期+天气+近期聊天+长期事件+角色职业锚点）
    const needKwRefresh = state.keywordDate !== dateInfo.dateKey || !Array.isArray(state.dailyKeywords)
        || (now - (Number(state.keywordsUpdatedAt) || 0)) > KEYWORD_REFRESH_MS;
    let dailyKeywords = Array.isArray(state.dailyKeywords) ? state.dailyKeywords : [];
    if (needKwRefresh) {
        const chatKws = extractChatKeywords(rec?.recentMessages);
        const arcKws = activeArcs.flatMap(a => a.tags || []);
        const basePick = profile.baseKeywords.slice().sort(() => Math.random() - 0.5).slice(0, 4);
        dailyKeywords = [...new Set([...chatKws, ...arcKws, ...weather.tags, ...dateInfo.tags, ...basePick])].slice(0, 14);
    }

    const usedSparks = pruneMap(state.usedSparks, now - USED_COOLDOWN_MS);
    const drawnSparks = pruneMap(state.drawnSparks, now - DRAWN_COOLDOWN_MS);

    // 延迟回复模式：只带 1 行长期进行中背景（如果有），不塞 4 条随机抽签干扰接话
    if (mode === 'delay') {
        const nextState = {
            ...state,
            keywordDate: dateInfo.dateKey,
            keywordsUpdatedAt: needKwRefresh ? now : (state.keywordsUpdatedAt || now),
            dailyKeywords,
            weather,
            activeArcs,
            doneArcs,
            lastArcEndedAt,
            usedSparks,
            drawnSparks,
        };
        await saveSparkState(env, charId, nextState);
        if (!activeArcs.length) return { promptBlock: '', drawnIds: [], state: nextState };
        const arcLines = activeArcs.map(a => {
            const stage = getArcStageHint(a, now);
            const endStr = formatMonthDay(a.endAt, utcOff);
            return `- [${a.id}] ${a.title}（当前阶段：${stage}，预计至 ${endStr}）`;
        });
        return {
            promptBlock: `\n\n【近期长期进行中事项（背景参考，不必强提；若你在对话里明确表示已完结，可在末尾 relay_pace 填 "doneArc":"对应id"）】\n${arcLines.join('\n')}`,
            drawnIds: [],
            state: nextState,
        };
    }

    // 主动消息模式：组装基底池 → 14天/3天去重 → 动态关键词粗筛 → 抽 4 条（职业1-2 + 日常1-2 + 随机惊喜1）
    const tracery = buildTracerySparks(dateInfo.dateKey, weather.tags);
    const careerPool = profile.key === 'asakura'
        ? POOL_ASAKURA_CAREER
        : (profile.key === 'cenxia' ? POOL_CENXIA_CAREER : []);
    const lifePool = profile.key === 'asakura'
        ? [...POOL_ASAKURA_LIFE, ...tracery]
        : (profile.key === 'cenxia' ? [...POOL_CENXIA_LIFE, ...tracery] : tracery);

    const kwSet = new Set(dailyKeywords);
    const scoreItem = (item) => {
        const hits = (item.tags || []).reduce((acc, t) => acc + (kwSet.has(t) ? 1 : 0), 0);
        return hits * 2 + Math.random() * 1.8;
    };

    const filterFresh = (pool) => {
        const strict = pool.filter(x => !usedSparks[x.id] && !drawnSparks[x.id]);
        if (strict.length >= 2) return strict;
        const loose = pool.filter(x => !usedSparks[x.id]);
        return loose.length ? loose : pool;
    };

    const freshCareer = filterFresh(careerPool).map(x => ({ x, s: scoreItem(x) })).sort((a, b) => b.s - a.s);
    const freshLife = filterFresh(lifePool).map(x => ({ x, s: scoreItem(x) })).sort((a, b) => b.s - a.s);

    const picked = [];
    const pickedIds = new Set();
    const take = (item) => {
        if (!item || pickedIds.has(item.id)) return;
        pickedIds.add(item.id);
        picked.push(item);
    };

    // 1~2 条贴合职业的灵感
    if (freshCareer.length) take(freshCareer[0].x);
    if (freshCareer.length > 1 && Math.random() < 0.65) take(freshCareer[1].x);
    // 1~2 条贴合当日关键词的日常灵感
    if (freshLife.length) take(freshLife[0].x);
    if (picked.length < 3 && freshLife.length > 1) take(freshLife[1].x);
    // 补满 4 条：最后 1 条做纯随机惊喜探索位（避免永远围着同一圈关键词打转）
    const remaining = [...careerPool, ...lifePool].filter(x => !pickedIds.has(x.id) && !usedSparks[x.id]);
    while (picked.length < 4 && remaining.length) {
        const idx = Math.floor(Math.random() * remaining.length);
        take(remaining.splice(idx, 1)[0]);
    }

    const drawnIds = picked.map(p => p.id);
    for (const id of drawnIds) drawnSparks[id] = now;

    const nextState = {
        ...state,
        keywordDate: dateInfo.dateKey,
        keywordsUpdatedAt: needKwRefresh ? now : (state.keywordsUpdatedAt || now),
        dailyKeywords,
        weather,
        activeArcs,
        doneArcs,
        lastArcEndedAt,
        usedSparks,
        drawnSparks,
        lastDrawn: picked.map(p => ({ id: p.id, kind: p.kind, text: p.text })),
        lastDrawnAt: now,
    };
    await saveSparkState(env, charId, nextState);

    const lines = [];
    if (activeArcs.length) {
        lines.push('【近期长期进行中事项（持续背景，自然保持连贯；不必每次都提，若剧情中已明确结束请在末尾 relay_pace 填 "doneArc":"对应id"）】');
        for (const a of activeArcs) {
            const stage = getArcStageHint(a, now);
            const endStr = formatMonthDay(a.endAt, utcOff);
            lines.push(`- [${a.id}] ${a.title}（当前阶段：${stage}，预计至 ${endStr}）`);
        }
    }
    if (picked.length) {
        const wxHint = weather.desc ? `｜当地天气：${weather.desc}` : '';
        lines.push(`【本轮随机生活/职业灵感签（今日关键词：${dailyKeywords.slice(0, 8).join('、')}${wxHint}）】`);
        lines.push('以下 4 条仅为备选灵感，请你自行判断：只挑选 0~1 条完全贴合你此刻人设、地点与心境的自然化用（绝不照抄原句）；若当前有更想接着聊的正题或都不贴合，直接忽略即可。若采用了某条，可在末尾 relay_pace 里顺带填上 "usedSpark":"对应id"：');
        for (const p of picked) {
            lines.push(`- [${p.id}] ${p.text}`);
        }
    }

    return {
        promptBlock: lines.length ? `\n\n${lines.join('\n')}` : '',
        drawnIds,
        state: nextState,
    };
}

/** 回写 4h 在 relay_pace 中反馈的 usedSpark（14 天去重）与 doneArc（提前完结长期事件） */
export async function recordSparkFeedback(env, charId, feedback, now = Date.now()) {
    if (!env?.OUTBOX || !charId || !feedback) return;
    const usedSpark = String(feedback.usedSpark || '').trim();
    const doneArc = String(feedback.doneArc || '').trim();
    if (!usedSpark && !doneArc) return;

    const state = await loadSparkState(env, charId);
    let changed = false;

    if (usedSpark) {
        state.usedSparks = pruneMap(state.usedSparks, now - USED_COOLDOWN_MS);
        state.usedSparks[usedSpark] = now;
        changed = true;
    }

    if (doneArc && Array.isArray(state.activeArcs)) {
        const before = state.activeArcs.length;
        state.activeArcs = state.activeArcs.filter(a => a && a.id !== doneArc);
        if (state.activeArcs.length < before) {
            state.doneArcs = pruneMap(state.doneArcs, now - ARC_COOLDOWN_MS);
            state.doneArcs[doneArc] = now;
            state.lastArcEndedAt = now;
            changed = true;
        }
    }

    if (changed) await saveSparkState(env, charId, state);
}

/** 管理接口：查看两个角色当前的动态关键词、天气、长期进行中事件与最近抽签 */
export async function getSparksStatus(env, pairs = []) {
    const now = Date.now();
    const items = [];
    for (const r of pairs) {
        const charId = String(r.charId);
        const profile = detectProfile(charId, r.timeSpec?.charName);
        const state = await loadSparkState(env, charId);
        items.push({
            charId,
            charName: r.timeSpec?.charName || profile.name,
            city: profile.city,
            keywordDate: state.keywordDate || null,
            dailyKeywords: state.dailyKeywords || [],
            weather: state.weather || null,
            activeArcs: (state.activeArcs || []).map(a => ({
                id: a.id,
                title: a.title,
                stage: getArcStageHint(a, now),
                endDate: formatMonthDay(a.endAt, profile.utcOffsetSec),
            })),
            lastDrawn: state.lastDrawn || [],
            usedCount14d: Object.keys(pruneMap(state.usedSparks, now - USED_COOLDOWN_MS)).length,
        });
    }
    return { ok: true, items };
}

/** 管理接口：手动新增/替换/完结某个角色的长期大事件 */
export async function manageSparkArc(env, body) {
    const charId = String(body?.charId || '').trim();
    const action = String(body?.action || 'add').trim();
    if (!charId) return { ok: false, error: 'charId required' };
    const now = Date.now();
    const state = await loadSparkState(env, charId);
    state.activeArcs = Array.isArray(state.activeArcs) ? state.activeArcs : [];

    if (action === 'done' || action === 'remove') {
        const arcId = String(body?.arcId || '').trim();
        state.activeArcs = arcId ? state.activeArcs.filter(a => a.id !== arcId) : [];
        if (arcId) {
            state.doneArcs = pruneMap(state.doneArcs, now - ARC_COOLDOWN_MS);
            state.doneArcs[arcId] = now;
            state.lastArcEndedAt = now;
        }
        await saveSparkState(env, charId, state);
        return { ok: true, activeArcs: state.activeArcs };
    }

    const title = String(body?.title || '').trim();
    if (!title) return { ok: false, error: 'title required' };
    const days = Math.max(1, Math.min(60, Number(body?.days) || 7));
    const arc = {
        id: String(body?.id || `arc_custom_${now}`),
        title,
        stages: Array.isArray(body?.stages) && body.stages.length ? body.stages : [String(body?.stageHint || '正在推进中')],
        tags: Array.isArray(body?.tags) ? body.tags : [],
        startedAt: now,
        endAt: now + days * 86400_000,
        status: 'active',
    };
    state.activeArcs = [arc, ...state.activeArcs.filter(a => a.id !== arc.id)].slice(0, 2);
    await saveSparkState(env, charId, state);
    return { ok: true, activeArcs: state.activeArcs };
}
