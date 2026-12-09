// B站 AI 总结接口探测（wbi 签名版）
import crypto from 'node:crypto';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const MIXIN = [46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52];

async function getJson(url, headers = {}) {
  const r = await fetch(url, { headers: { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', ...headers } });
  const j = await r.json().catch(() => ({}));
  return { status: r.status, json: j, headers: r.headers };
}

function getKey(rawKey) {
  const img = String(rawKey || '').split('/').pop().split('.')[0];
  const s = MIXIN.map((i) => img[i]).join('');
  return s.slice(0, 32);
}

async function wbiKeys() {
  const { json } = await getJson('https://api.bilibili.com/x/web-interface/nav');
  const w = json?.data?.wbi_img || {};
  return { imgKey: getKey(w.img_url), subKey: getKey(w.sub_url), nav: json };
}

function sign(params, imgKey, subKey) {
  const p = { ...params, wts: Math.floor(Date.now() / 1000) };
  const q = Object.keys(p).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(String(p[k]).replace(/[!'()*]/g, ''))}`).join('&');
  const wbi = crypto.createHash('md5').update(imgKey + subKey + q).digest('hex');
  return `${q}&w_rid=${wbi}`;
}

const bvid = process.argv[2] || 'BV1GJ411x7h7';
const cidArg = process.argv[3];

const view = await getJson(`https://api.bilibili.com/x/web-interface/view?bvid=${bvid}`);
const d = view.json?.data || {};
const cid = cidArg || d.cid;
const aid = d.aid;
console.log('view:', view.json?.code, '| title:', d.title, '| cid:', cid, '| aid:', aid);

const keys = await wbiKeys();
console.log('wbi keys len:', keys.imgKey.length, keys.subKey.length);

// 1) AI 总结（conclusion）
for (const path of [
  '/x/web-interface/view/conclusion/get',
  '/x/web-interface/view/conclusion/get/v2'
]) {
  const q = sign({ bvid, cid, up_mid: d.owner?.mid || 0 }, keys.imgKey, keys.subKey);
  const r = await getJson(`https://api.bilibili.com${path}?${q}`);
  const code = r.json?.code;
  const model = r.json?.data?.model_result;
  console.log(`\n[${path}] code=${code} msg=${r.json?.message}`);
  if (model) {
    console.log('  summary:', String(model.summary || '').slice(0, 200));
    console.log('  outline 段数:', (model.outline || []).length, '| subtitle 段数:', (model.subtitle || []).length);
    if ((model.outline || []).length) console.log('  outline[0]:', JSON.stringify(model.outline[0]).slice(0, 300));
    if ((model.subtitle || []).length) console.log('  subtitle[0]:', JSON.stringify(model.subtitle[0]).slice(0, 300));
  }
}

// 2) 字幕轨（wbi 版 player/wbi/v2）
{
  const q = sign({ bvid, cid }, keys.imgKey, keys.subKey);
  const r = await getJson(`https://api.bilibili.com/x/player/wbi/v2?${q}`);
  const sub = r.json?.data?.subtitle;
  console.log(`\n[player/wbi/v2] code=${r.json?.code} need_login=${sub?.need_login_subtitle} tracks=${(sub?.subtitles || []).length}`);
  for (const t of (sub?.subtitles || []).slice(0, 3)) console.log('   track:', t.lan, t.lan_doc, String(t.subtitle_url || '').slice(0, 90));
  const vp = r.json?.data?.view_points || [];
  console.log('   chapters:', vp.length, vp.length ? JSON.stringify(vp[0]).slice(0, 160) : '');
}
