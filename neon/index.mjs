import { neon } from "./neon-driver.mjs";
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

let sqlClient=null;
function getSqlClient() {
  if (sqlClient) return sqlClient;
  const databaseUrl=String(process.env.DATABASE_URL || "").trim();
  if (!databaseUrl) throw new Error("DATABASE_URL is not available in the Neon Function environment");
  sqlClient=neon(databaseUrl);
  return sqlClient;
}
const APP_NAME = "RBN Agency";
const DEFAULT_MODEL = "openrouter/free";
const MAX_AI_BATCH = 12;
const KYRUNE_AI_BATCH = 6;
const OPENROUTER_DAILY_LIMIT = 45;
// Adaptive ceiling for the six-key shared ERO pool; provider-side exhaustion still stops requests.
const KYRUNE_POOL_DAILY_LIMIT = 600;
const KYRUNE_BASE_MODEL_DAILY_LIMIT = 60;
// Soft ceiling for the shared base-model pool; Kyrune's gateway remains authoritative.
const DAILY_AI_LIMIT = OPENROUTER_DAILY_LIMIT + KYRUNE_POOL_DAILY_LIMIT + KYRUNE_BASE_MODEL_DAILY_LIMIT;
const KYRUNE_PUBLIC_CHAT_URL = "https://br-divine-mud-bg4yk8bu-eroapi.compute.c-9.eu-central-1.aws.neon.tech/api/ero/public-chat";
const CLOUDFLARE_IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const CLOUDFLARE_IMAGE_DAILY_LIMIT = 20;
const query = (text, params = []) => getSqlClient().query(text, params);
const json = (data, status = 200, headers = {}) => new Response(JSON.stringify(data), {status, headers: {"content-type":"application/json; charset=utf-8","cache-control":"no-store",...headers}});
const log = (event, data = {}) => console.log("[RBN]", event, JSON.stringify(data));

function parseCookies(header) {
  const out = {};
  for (const part of (header || "").split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && aa.length > 0 && timingSafeEqual(aa, bb);
}
function sessionCookie() {
  const expires = String(Math.floor(Date.now() / 1000) + 86400);
  const mac = createHmac("sha256", process.env.SESSION_SECRET || "").update(expires).digest("hex");
  return expires + "." + mac;
}
function sessionValid(request) {
  const parts = (parseCookies(request.headers.get("cookie")).rbn_session || "").split(".");
  if (parts.length !== 2 || !/^\d+$/.test(parts[0]) || Number(parts[0]) < Math.floor(Date.now()/1000)) return false;
  const expected = createHmac("sha256", process.env.SESSION_SECRET || "").update(parts[0]).digest("hex");
  return safeEqual(parts[1], expected);
}
async function requestBody(request) {
  const text = await request.text();
  if (!text) return {};
  if ((request.headers.get("content-type") || "").includes("application/json")) return JSON.parse(text);
  return Object.fromEntries(new URLSearchParams(text));
}
async function getConfig() {
  const rows = await query("SELECT public_config, encrypted_secrets, updated_at FROM public.news_app_config WHERE id=true");
  if (!rows.length) throw new Error("news_app_config row is missing");
  return rows[0];
}
async function internalRouteToken() {
  const rows = await query("SELECT value FROM public.news_runtime_state WHERE key=$1", ["rbn_internal_route"]);
  return rows.length ? String(rows[0].value) : "";
}
function keyCandidates(raw) {
  const out = [];
  if (!raw) return out;
  const value = String(raw).trim();
  const add = (b) => { if (b && b.length === 32 && !out.some((x) => x.equals(b))) out.push(b); };
  if (/^[0-9a-fA-F]{64}$/.test(value)) add(Buffer.from(value, "hex"));
  try { add(Buffer.from(value, "base64")); } catch {}
  try { add(Buffer.from(value, "base64url")); } catch {}
  add(Buffer.from(value, "utf8"));
  add(createHash("sha256").update(value, "utf8").digest());
  return out;
}
function decryptSecrets(encrypted) {
  if (!encrypted) return {};
  const parts = String(encrypted).split(".");
  if (parts.length !== 3) throw new Error("Encrypted secret format is invalid");
  const iv = Buffer.from(parts[0], "base64");
  const tag = Buffer.from(parts[1], "base64");
  const ciphertext = Buffer.from(parts[2], "base64");
  if (iv.length !== 12 || tag.length !== 16) throw new Error("Encrypted secret dimensions are invalid");
  for (const key of keyCandidates(process.env.CONFIG_ENCRYPTION_KEY)) {
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, iv);
      decipher.setAuthTag(tag);
      const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
      const parsed = JSON.parse(plain);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {}
  }
  throw new Error("Unable to decrypt saved credentials with configured encryption key");
}
function encryptSecrets(secrets) {
  const candidates=keyCandidates(process.env.CONFIG_ENCRYPTION_KEY);
  if(!candidates.length) throw new Error("CONFIG_ENCRYPTION_KEY is not configured");
  const iv=randomBytes(12);
  const cipher=createCipheriv("aes-256-gcm",candidates[0],iv);
  const ciphertext=Buffer.concat([cipher.update(JSON.stringify(secrets||{}),"utf8"),cipher.final()]);
  return [iv.toString("base64"),cipher.getAuthTag().toString("base64"),ciphertext.toString("base64")].join(".");
}
function normalizeKey(key) { return String(key).toLowerCase().replace(/[^a-z0-9]/g, ""); }
function pickSecret(secrets, names) {
  const normalized = new Map(Object.entries(secrets || {}).map(([k,v]) => [normalizeKey(k),v]));
  for (const name of names) {
    const value = normalized.get(normalizeKey(name));
    if (value !== undefined && value !== null && String(value).trim() !== "") return String(value).trim();
  }
  return "";
}
function getCredentials(secrets) {
  return {
    botToken: pickSecret(secrets, ["telegram_bot_token","telegramBotToken","bot_token","botToken","TELEGRAM_BOT_TOKEN","BOT_TOKEN","telegram_token"]),
    openRouterKey: pickSecret(secrets, ["openrouter_api_key","openRouterApiKey","openrouter_key","openRouterKey","OPENROUTER_API_KEY","openai_key","openaiApiKey","openaiKey","openaikey","ai_api_key","model_api_key"]),
    telegramApiId: pickSecret(secrets, ["telegram_api_id","telegramApiId","TELEGRAM_API_ID"]),
    telegramApiHash: pickSecret(secrets, ["telegram_api_hash","telegramApiHash","TELEGRAM_API_HASH"]),
    cloudflareApiToken: pickSecret(secrets, ["cloudflare_api_token","CLOUDFLARE_API_TOKEN","cloudflareApiToken"]),
    cloudflareAccountId: pickSecret(secrets, ["cloudflare_account_id","CLOUDFLARE_ACCOUNT_ID","cloudflareAccountId"]),
  };
}
function htmlEscape(value) { return String(value ?? "").replace(/&/g,"&amp;").replace(/</g,"&lt;").replace(/>/g,"&gt;").replace(/"/g,"&quot;").replace(/'/g,"&#39;"); }
function decodeEntities(value) {
  return String(value || "").replace(/&nbsp;/gi," ").replace(/&amp;/gi,"&").replace(/&quot;/gi,'"').replace(/&#39;|&apos;/gi,"'").replace(/&lt;/gi,"<").replace(/&gt;/gi,">")
    .replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi,(_,n)=>String.fromCodePoint(parseInt(n,16)));
}
function stripHtml(value) {
  return decodeEntities(String(value||"").replace(/<br\s*\/?>/gi,"\n").replace(/<\/(?:p|div|li)>/gi,"\n").replace(/<[^>]*>/g,""))
    .replace(/\u00a0/g," ").replace(/[ \t]+\n/g,"\n").replace(/\n{3,}/g,"\n\n").trim();
}
function extractTelegramMedia(block,hasVideoPreview=false) {
  const source=String(block||"");
  const patterns = [
    /class="[^"]*tgme_widget_message_photo_wrap[^"]*"[^>]*style="[^"]*background-image:[ ]*url[(][ ]*['"]?(https?:[/][/][^)'"]+)/i,
    ...(!hasVideoPreview?[/class="[^"]*tgme_widget_message_link_preview[^"]*"[^>]*style="[^"]*background-image:[ ]*url[(][ ]*['"]?(https?:[/][/][^)'"]+)/i]:[])
  ];
  for(const pattern of patterns) {
    const match=source.match(pattern);if(!match)continue;
    const candidate=decodeEntities(match[1]).trim();
    try{const parsed=new URL(candidate);if(parsed.protocol==="https:"&&candidate.length<1800)return candidate;}catch{}
  }
  for(const match of source.matchAll(/<img\b[^>]*>/gi)) {
    const tag=match[0],classes=htmlAttribute(tag,"class");
    if(/video_thumb|link_preview|video/i.test(classes))continue;
    const raw=htmlAttribute(tag,"src")||htmlAttribute(tag,"data-src")||htmlAttribute(tag,"data-original")||htmlAttribute(tag,"srcset").split(",")[0].trim().split(/\s+/)[0];
    if(!raw||/\.(?:mp4|m4v|m3u8|webm)(?:[?#]|$)/i.test(raw))continue;
    try{const candidate=new URL(decodeEntities(raw),"https://t.me").toString(),parsed=new URL(candidate);if(parsed.protocol==="https:"&&candidate.length<1800&&!/(?:avatar|emoji|sticker|logo|favicon)/i.test(parsed.pathname))return candidate;}catch{}
  }
  return null;
}
function extractTelegramVideos(block) {
  const source=String(block||"");
  const videos=[];
  const add=(raw,type="video/mp4")=>{
    const value=decodeEntities(String(raw||"").trim()).replace(/&amp;/gi,"&");
    const safe=safeArticleVideoUrl(value,"https://t.me",type);
    if(safe&&!videos.includes(safe)&&videos.length<10)videos.push(safe);
  };
  for(const match of source.matchAll(/<(?:video|source|a)\b[^>]*>/gi)) {
    const tag=match[0],tagName=(tag.match(/^<\s*([a-z0-9]+)/i)||[])[1]?.toLowerCase()||"";
    const declared=htmlAttribute(tag,"type")||((tagName==="video"||tagName==="source")?"video/mp4":"");
    for(const attr of ["src","data-src","data-video-url","href"]) {
      const raw=htmlAttribute(tag,attr);
      if(!raw)continue;
      if(attr==="href"&&!declared&&!/\.(?:mp4|m4v)(?:[?#]|$)/i.test(raw))continue;
      add(raw,declared);
    }
  }
  const patterns=[
    /\bdata-video-url\s*=\s*["']([^"']+)["']/gi,
    /\bdata-src\s*=\s*["']([^"']+\.mp4(?:\?[^"']*)?)["']/gi,
    /https?:\/\/[^\s"'<>]+\.mp4(?:\?[^\s"'<>]*)?/gi,
    /https?:\/\/[^\s"'<>]+\.m4v(?:\?[^\s"'<>]*)?/gi
  ];
  for(const pattern of patterns) for(const match of source.matchAll(pattern))add(match[1]||match[0]);
  return videos;
}
function extractTelegramVideo(block) { return extractTelegramVideos(block)[0]||null; }

function normalizeVideoUrlList(values,legacy=null,articleUrl="https://t.me") {
  let candidates=[];
  if(Array.isArray(values))candidates.push(...values);
  else if(typeof values==="string"&&values.trim()) {
    try {const parsed=JSON.parse(values);if(Array.isArray(parsed))candidates.push(...parsed);else candidates.push(values);}
    catch {candidates.push(values);}
  }
  if(legacy)candidates.push(legacy);
  const out=[];
  for(const candidate of candidates) {
    if(!candidate)continue;
    const safe=safeArticleVideoUrl(candidate,articleUrl,"video/mp4");
    if(safe&&!out.includes(safe)&&out.length<20)out.push(safe);
  }
  return out;
}
function sourceTitle(username) {
  return ({rian_ru:"РИА Новости",tass_agency:"ТАСС",ukrinform_news:"Укрінформ",TheTimesOfIsrael2022:"The Times of Israel",AJENews_Official:"Al Jazeera English",toporlive:"Топор Live",france24_fr:"France 24",france24_en:"France 24 English"})[username] || username;
}
function safeTelegraphPageUrl(candidate) {
  try {
    const url=new URL(String(candidate||"").trim());
    if(url.protocol!=="https:"||url.username||url.password)return null;
    let host=url.hostname.toLowerCase();
    if(host.startsWith("www.")){host=host.slice(4);url.hostname=host;}
    if(host!=="telegra.ph"&&host!=="graph.org")return null;
    const segments=url.pathname.split("/").filter(Boolean);
    if(segments.length!==1||!/^\/[A-Za-z0-9._~%+-]+\/?$/.test(url.pathname))return null;
    url.search="";url.hash="";
    return url.origin+url.pathname.replace(/\/$/,"");
  }catch{return null;}
}
function extractTelegraphArticleUrl(block) {
  const source=String(block||"").replace(/\\u003a/gi,":").replace(/\\u002f/gi,"/").replace(/\\\//g,"/").replace(/&amp;/gi,"&").replace(/&#x2f;/gi,"/");
  const candidates=[];
  for(const match of source.matchAll(/<(?:a|link|iframe)\b[^>]*>/gi)) {
    for(const attr of ["href","data-href","data-url","src"]) {
      const value=htmlAttribute(match[0],attr);if(value)candidates.push(value);
    }
  }
  for(const match of source.matchAll(/https?:\/\/(?:www\.)?(?:telegra\.ph|graph\.org)\/[^\s"'<>()[\]]+/gi))candidates.push(match[0]);
  for(const match of source.matchAll(/(?:www\.)?(?:telegra\.ph|graph\.org)\/[A-Za-z0-9._~%+-]+/gi))candidates.push("https://"+match[0]);
  for(const candidate of candidates) {
    const safe=safeTelegraphPageUrl(String(candidate).replace(/[),.;!?]+$/,""));
    if(safe)return safe;
  }
  return null;
}
function parseTelegramPosts(username, html) {
  const matches = [...html.matchAll(/data-post="([^"\/]+)\/(\d+)"/g)];
  const seen = new Set(), posts = [];
  for (let i=0;i<matches.length;i++) {
    const channelPart = matches[i][1], id = Number(matches[i][2]);
    if (!Number.isSafeInteger(id) || seen.has(id)) continue;
    seen.add(id);
    const previous = html.lastIndexOf('class="tgme_widget_message_wrap', matches[i].index);
    const start = previous >= 0 ? html.lastIndexOf("<div", previous) : matches[i].index;
    const next = i+1<matches.length ? html.lastIndexOf('class="tgme_widget_message_wrap', matches[i+1].index) : -1;
    const end = next>start ? html.lastIndexOf("<div",next) : html.length;
    const block = html.slice(Math.max(0,start),end>start?end:html.length);
    const tm = block.match(/<div\b[^>]*class="[^"]*\btgme_widget_message_text\b[^"]*"[^>]*>([\s\S]*?)<\/div>/i);
    const text = stripHtml(tm ? tm[1] : "").replace(/https?:\/\/(?:telegra\.ph|graph\.org)\/[^\s]+/gi,"").replace(/(?:telegra\.ph|graph\.org)\/[^\s]+/gi,"").replace(/[ \t]+/g," ").trim();
    if (text.length<20) continue;
    const dm = block.match(/<time\b[^>]*datetime="([^"]+)"/i);
    const date = dm ? new Date(dm[1]) : new Date();
    const telegraphUrl=extractTelegraphArticleUrl(block);
    if(telegraphUrl) log("telegraph_article_link_detected",{source:username,messageId:id,articleUrl:telegraphUrl});
    const videoUrls=extractTelegramVideos(block);
    const hasVideoPreview=/class=["'][^"']*tgme_widget_message_video_thumb/i.test(block);
    if(hasVideoPreview&&!videoUrls.length)log("telegram_video_preview_without_file",{source:username,messageId:id,action:"discard_preview"});
    posts.push({source:username,source_title:sourceTitle(username),message_id:id,text:text.slice(0,12000),posted_at:Number.isNaN(date.getTime())?new Date().toISOString():date.toISOString(),url:"https://t.me/"+channelPart+"/"+id,media_url:extractTelegramMedia(block,hasVideoPreview),video_url:videoUrls[0]||null,video_urls:videoUrls,telegraph_url:telegraphUrl});
  }
  return posts.sort((a,b)=>a.message_id-b.message_id);
}
function xmlField(item, tag) {
  const pattern = new RegExp("<"+tag+"(?:\\s[^>]*)?>([\\s\\S]*?)</"+tag+">","i");
  const match = item.match(pattern);
  if (!match) return "";
  const raw = match[1].replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1");
  return decodeEntities(raw.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim());
}
function htmlAttribute(tag,name) {
  const pattern=new RegExp("\\b"+name+"\\s*=\\s*(['\"])([\\s\\S]*?)\\1","i");
  const match=String(tag||"").match(pattern);
  return match?decodeEntities(match[2]).trim():"";
}
function safeArticleImageUrl(candidate,articleUrl) {
  try {
    const source=new URL(articleUrl);
    const parsed=new URL(String(candidate||"").trim(),source);
    if(parsed.protocol!=="https:"||parsed.username||parsed.password) return null;
    const host=parsed.hostname.toLowerCase(),sourceHost=source.hostname.toLowerCase();
    const sameHost=host===sourceHost||host.endsWith("."+sourceHost);
    const riaCdn=(sourceHost==="ria.ru"||sourceHost.endsWith(".ria.ru"))&&(host==="ria.ru"||host.endsWith(".ria.ru"));
    const telegramCdn=host==="telesco.pe"||host.endsWith(".telesco.pe");
    const sourceTelegraph=sourceHost==="telegra.ph"||sourceHost==="graph.org";
    const telegraphCdn=sourceTelegraph&&(host==="telegra.ph"||host.endsWith(".telegra.ph")||host==="graph.org"||host.endsWith(".graph.org"));
    if(!sameHost&&!riaCdn&&!telegramCdn&&!telegraphCdn) return null;
    const path=parsed.pathname.toLowerCase();
    if(/(?:logo|avatar|favicon|sprite|pixel|tracking)/i.test(path)) return null;
    if(/\.(?:html?|php|aspx?)$/i.test(path)) return null;
    const imageExtension=/\.(?:jpe?g|png|webp|avif|gif|tiff?)$/i.test(path);
    const imageDirectory=/\/(?:images?|uploads?|media|photos?)\//i.test(path);
    const imageHost=/(?:^|[.-])(?:img|image|cdn)(?:[.-]|$)/i.test(host);
    if(!imageExtension&&!(imageDirectory&&imageHost)) return null;
    parsed.hash="";
    return parsed.toString();
  } catch { return null; }
}
function safeTelegraphImageUrl(candidate,articleUrl) {
  const strict=safeArticleImageUrl(candidate,articleUrl);
  if(strict) return strict;
  try {
    const page=new URL(articleUrl),image=new URL(String(candidate||"").trim(),page);
    const pageHost=page.hostname.toLowerCase(),imageHost=image.hostname.toLowerCase();
    const isTelegraphPage=pageHost==="telegra.ph"||pageHost.endsWith(".telegra.ph")||pageHost==="graph.org"||pageHost.endsWith(".graph.org");
    const isTelegraphFile=imageHost==="telegra.ph"||imageHost.endsWith(".telegra.ph")||imageHost==="graph.org"||imageHost.endsWith(".graph.org");
    if(!isTelegraphPage||!isTelegraphFile||image.protocol!=="https:"||image.username||image.password) return null;
    if(!/^\/file\/[A-Za-z0-9._-]+\/?$/i.test(image.pathname)) return null;
    image.hash="";
    return image.toString();
  } catch { return null; }
}
function extractRssImage(item,articleUrl) {
  for(const match of String(item||"").matchAll(/<(?:enclosure|media:content|media:thumbnail)\b[^>]*>/gi)) {
    const raw=htmlAttribute(match[0],"url");
    const safe=safeArticleImageUrl(raw,articleUrl);
    if(safe) return safe;
  }
  return null;
}
function safeArticleVideoUrl(candidate,articleUrl,declaredType="") {
  try {
    const source=new URL(articleUrl),parsed=new URL(String(candidate||"").trim(),source);
    if(parsed.protocol!=="https:"||parsed.username||parsed.password) return null;
    const host=parsed.hostname.toLowerCase(),sourceHost=source.hostname.toLowerCase();
    const sameHost=host===sourceHost||host.endsWith("."+sourceHost);
    const telegramCdn=host==="telesco.pe"||host.endsWith(".telesco.pe");
    if(!sameHost&&!telegramCdn) return null;
    const path=parsed.pathname.toLowerCase();
    if(/(?:logo|avatar|favicon|sprite|tracking)/i.test(path)||/\.m3u8$/i.test(path)) return null;
    if(!/\.(?:mp4|m4v)$/i.test(path)&&!/video\/(?:mp4|x-m4v)/i.test(String(declaredType||""))) return null;
    parsed.hash="";
    return parsed.toString();
  } catch { return null; }
}
function parseArticlePage(html,articleUrl) {
  const source=String(html||"").slice(0,2500000),meta={};
  for(const match of source.matchAll(/<meta\b[^>]*>/gi)) {
    const tag=match[0],key=(htmlAttribute(tag,"property")||htmlAttribute(tag,"name")||htmlAttribute(tag,"itemprop")).toLowerCase();
    const value=htmlAttribute(tag,"content");
    if(key&&value&&!meta[key]) meta[key]=value;
  }
  let jsonBody="",jsonImage="";
  const jsonVideos=[];
  function visitJson(value,depth=0) {
    if(depth>8||value==null) return;
    if(Array.isArray(value)){for(const item of value.slice(0,40))visitJson(item,depth+1);return;}
    if(typeof value!=="object") return;
    if(!jsonBody&&typeof value.articleBody==="string")jsonBody=value.articleBody;
    if(!jsonBody&&typeof value.description==="string"&&value.description.length>100)jsonBody=value.description;
    if(!jsonImage) {
      const image=value.image||value.thumbnailUrl;
      const candidate=typeof image==="string"?image:Array.isArray(image)?(typeof image[0]==="string"?image[0]:image[0]?.url):(image?.url||image?.contentUrl);
      if(candidate)jsonImage=String(candidate);
    }
    const type=Array.isArray(value["@type"])?value["@type"].join(" "):String(value["@type"]||"");
    if(/VideoObject/i.test(type)){const candidate=value.contentUrl||value.url||"";if(candidate)jsonVideos.push(String(candidate));}
    for(const [key,child] of Object.entries(value))if(["@graph","mainEntity","itemListElement","mainEntityOfPage","hasPart","video"].includes(key))visitJson(child,depth+1);
  }
  for(const match of source.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if(!/application\/ld\+json/i.test(match[1]))continue;
    try{visitJson(JSON.parse(match[2].trim()));}catch{}
  }
  const mainMatch=source.match(/<article\b[^>]*>([\s\S]*?)<\/article>/i)||source.match(/<main\b[^>]*>([\s\S]*?)<\/main>/i);
  const contentHtml=mainMatch?mainMatch[1]:source,paragraphTexts=[];
  for(const match of contentHtml.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const value=stripHtml(match[1]).replace(/\s+/g," ").trim();
    if(value.length<45||/подписывайтесь|читайте также|читайте в|реклама|на правах рекламы|возможно, вам будет интересно|все права защищены/i.test(value))continue;
    if(!paragraphTexts.includes(value))paragraphTexts.push(value);
    if(paragraphTexts.join(" ").length>=6500)break;
  }
  const articleBody=String(jsonBody||paragraphTexts.join("\n\n")||"").replace(/\s+/g," ").trim();
  const description=String(meta["og:description"]||meta.description||meta["twitter:description"]||"").replace(/\s+/g," ").trim();
  const body=articleBody.length>=70?articleBody:(description.length>=70?description:"");
  const imageCandidates=[meta["og:image:secure_url"],meta["og:image"],meta["twitter:image"],meta["twitter:image:src"],jsonImage];
  for(const match of source.matchAll(/<img\b[^>]*>/gi)) {
    const tag=match[0],raw=htmlAttribute(tag,"data-src")||htmlAttribute(tag,"data-original")||htmlAttribute(tag,"data-lazy-src")||htmlAttribute(tag,"src")||htmlAttribute(tag,"srcset").split(",")[0].trim().split(/\s+/)[0];
    if(raw)imageCandidates.push(raw);
  }
  let image=null;
  for(const candidate of imageCandidates) {
    image=isTelegraphPageUrl(articleUrl)?safeTelegraphImageUrl(candidate,articleUrl):safeArticleImageUrl(candidate,articleUrl);
    if(image)break;
  }
  const videoCandidates=[meta["og:video:secure_url"],meta["og:video"],meta["og:video:url"],meta["twitter:player:stream"],...jsonVideos].filter(Boolean);
  for(const match of source.matchAll(/<(?:video|source|a)\b[^>]*>/gi)) {
    const tag=match[0],tagName=(tag.match(/^<\s*([a-z0-9]+)/i)||[])[1]?.toLowerCase()||"",type=htmlAttribute(tag,"type");
    const declared=type||((tagName==="video"||tagName==="source")?"video/mp4":"");
    for(const attr of ["src","data-src","data-video-url","href"]) {
      const candidate=htmlAttribute(tag,attr);
      if(!candidate)continue;
      if(attr==="href"&&!declared&&!/\.(?:mp4|m4v)(?:[?#]|$)/i.test(candidate))continue;
      videoCandidates.push({url:candidate,type:declared});
    }
  }
  const videos=[];
  for(const candidate of videoCandidates) {
    const url=typeof candidate==="string"?candidate:candidate?.url;
    if(!url)continue;
    const type=typeof candidate==="string"?(meta["og:video:type"]||""):candidate?.type;
    const safe=safeArticleVideoUrl(url,articleUrl,type||"");
    if(safe&&!videos.includes(safe)&&videos.length<20)videos.push(safe);
  }
  return {body:body.slice(0,6500),image,video:videos[0]||null,videos};
}

async function enrichTelegraphArticle(post) {
  const articleUrl=safeTelegraphPageUrl(post.telegraph_url);
  if(!articleUrl)return post;
  const existingVideos=normalizeVideoUrlList(post.video_urls,post.video_url,articleUrl);
  if(post.telegraph_image_url&&existingVideos.length)return post;
  let page=null,lastError=null;
  try {
    const pageUrl=new URL(articleUrl),path=pageUrl.pathname.replace(/^\//,"");
    const apiHosts=pageUrl.hostname==="graph.org"?["https://api.graph.org","https://api.telegra.ph"]:["https://api.telegra.ph","https://api.graph.org"];
    for(const apiHost of apiHosts) {
      try {
        const response=await fetch(apiHost+"/getPage/"+encodeURIComponent(decodeURIComponent(path))+"?return_content=true",{
          headers:{"user-agent":"Mozilla/5.0 (compatible; RBNAgency/2.8; Telegraph media preview)","accept":"application/json"},
          signal:AbortSignal.timeout(6500)
        });
        if(!response.ok)throw new Error("Telegraph API HTTP "+response.status);
        const data=await response.json();
        if(!data?.ok||!data?.result)throw new Error("Telegraph API returned "+String(data?.error||"no page data"));
        page=data.result;break;
      }catch(error){lastError=error;}
    }
    const candidates=[],videoCandidates=[];
    if(page) {
      if(page.image_url)candidates.push(page.image_url);
      function walk(nodes,depth=0) {
        if(depth>14||!Array.isArray(nodes))return;
        for(const node of nodes.slice(0,350)) {
          if(typeof node==="string"||!node||typeof node!=="object")continue;
          const tag=String(node.tag||"").toLowerCase(),attrs=node.attrs||{};
          if(tag==="img")for(const key of ["src","href","data-src","srcset"])if(attrs[key])candidates.push(String(attrs[key]).split(",")[0].trim().split(/\s+/)[0]);
          if(tag==="video"||tag==="source")for(const key of ["src","data-src","data-video-url"])if(attrs[key])videoCandidates.push({url:attrs[key],type:attrs.type||"video/mp4"});
          if(Array.isArray(node.children))walk(node.children,depth+1);
        }
      }
      walk(page.content||[]);
    }
    let media=null;
    for(const candidate of candidates){media=safeTelegraphImageUrl(candidate,articleUrl);if(media)break;}
    let videos=normalizeVideoUrlList(videoCandidates.map(item=>item.url),null,articleUrl);
    if(!media||!videos.length) {
      try {
        const response=await fetch(articleUrl,{
          headers:{"user-agent":"Mozilla/5.0 (compatible; RBNAgency/2.9; Telegraph HTML video extraction)","accept":"text/html,application/xhtml+xml"},
          redirect:"follow",signal:AbortSignal.timeout(7000)
        });
        if(response.ok) {
          const html=await response.text(),parsed=parseArticlePage(html,articleUrl);
          if(!media&&parsed.image)media=safeTelegraphImageUrl(parsed.image,articleUrl);
          if(!media)for(const match of html.matchAll(/<(?:img|source)\b[^>]*>/gi)) {
            const tag=match[0],raw=htmlAttribute(tag,"data-src")||htmlAttribute(tag,"src")||htmlAttribute(tag,"srcset").split(",")[0].trim().split(/\s+/)[0];
            media=safeTelegraphImageUrl(raw,articleUrl);if(media)break;
          }
          videos=normalizeVideoUrlList([...videos,...(parsed.videos||[])],null,articleUrl);
        }
      }catch(error){lastError=lastError||error;}
    }
    const mergedVideos=normalizeVideoUrlList([...existingVideos,...videos],null,articleUrl);
    if(media||mergedVideos.length) {
      log("telegraph_article_media_found",{postId:Number(post.id),articleHost:new URL(articleUrl).hostname,title:String(page?.title||"").slice(0,120),imageFound:Boolean(media),videoCount:mergedVideos.length,candidateCount:candidates.length+videoCandidates.length,method:page?"api_or_html":"html_fallback"});
      return {...post,telegraph_image_url:media||post.telegraph_image_url||null,video_urls:mergedVideos,video_url:mergedVideos[0]||post.video_url||null};
    }
    log("telegraph_article_media_not_found",{postId:Number(post.id),articleHost:new URL(articleUrl).hostname,title:String(page?.title||"").slice(0,120),candidateCount:candidates.length+videoCandidates.length,apiError:lastError?String(lastError.message||lastError).slice(0,100):null});
    return post;
  }catch(error){log("telegraph_article_fetch_failed",{postId:Number(post.id),error:String(error.message||error).slice(0,180)});return post;}
}

async function enrichRiaArticle(post) {
  if(String(post.source||"")!=="rian_ru"||!post.url)return post;
  const currentText=String(post.text||"").trim(),needsBody=currentText.length<650,needsImage=!post.media_url;
  const existingVideos=normalizeVideoUrlList(post.video_urls,post.video_url,post.url);
  const needsVideo=!existingVideos.length;
  if(!needsBody&&!needsImage&&!needsVideo)return post;
  try {
    const articleUrl=new URL(post.url);
    if(articleUrl.protocol!=="https:"||!(articleUrl.hostname==="ria.ru"||articleUrl.hostname.endsWith(".ria.ru")))return post;
    const response=await fetch(articleUrl.toString(),{
      headers:{"user-agent":"Mozilla/5.0 (compatible; RBNAgency/2.5; news article media preview)","accept":"text/html,application/xhtml+xml"},
      signal:AbortSignal.timeout(9000)
    });
    if(!response.ok)throw new Error("RIA article HTTP "+response.status);
    const parsed=parseArticlePage(await response.text(),articleUrl.toString());
    let text=currentText,media=post.media_url||null;
    let videos=existingVideos;
    if(needsBody&&parsed.body) {
      const normalizedBody=parsed.body.toLowerCase().replace(/\s+/g," "),normalizedText=text.toLowerCase().replace(/\s+/g," ");
      if(!normalizedText.includes(normalizedBody.slice(0,Math.min(100,normalizedBody.length))))text=[text,parsed.body].filter(Boolean).join("\n\n").slice(0,12000);
    }
    if(needsImage&&parsed.image)media=parsed.image;
    if(needsVideo&&(parsed.videos||parsed.video))videos=normalizeVideoUrlList([...(parsed.videos||[]),parsed.video],null,articleUrl);
    if(text!==currentText||media!==post.media_url||JSON.stringify(videos)!==JSON.stringify(existingVideos))log("ria_article_enriched",{postId:Number(post.id),addedBody:text.length>currentText.length,foundImage:Boolean(media),videoCount:videos.length,textLength:text.length});
    else log("ria_article_no_extra_content",{postId:Number(post.id),bodyLength:parsed.body.length,foundImage:Boolean(parsed.image),videoCount:videos.length});
    return {...post,text,media_url:media,video_urls:videos,video_url:videos[0]||null};
  } catch(error) {
    log("ria_article_enrichment_failed",{postId:Number(post.id),error:String(error.message||error).slice(0,180)});
    return post;
  }
}

function extractRssVideos(item,articleUrl) {
  const videos=[];
  for(const match of String(item||"").matchAll(/<(?:enclosure|media:content|media:group)\b[^>]*>/gi)) {
    const tag=match[0],raw=htmlAttribute(tag,"url"),type=htmlAttribute(tag,"type"),medium=htmlAttribute(tag,"medium");
    if(!raw||(!/video/i.test(type+" "+medium)&&! /\.(?:mp4|m4v)(?:\?|$)/i.test(raw)))continue;
    const safe=safeArticleVideoUrl(raw,articleUrl,type||"video/mp4");
    if(safe&&!videos.includes(safe))videos.push(safe);
  }
  return videos.slice(0,20);
}
function extractRssVideo(item,articleUrl) { return extractRssVideos(item,articleUrl)[0]||null; }
function rssSourceDescriptor(feedUrl) {
  const url=new URL(String(feedUrl||"").trim());
  if(url.protocol!=="https:"||url.username||url.password)throw new Error("RSS feed must be a public HTTPS URL");
  const host=url.hostname.toLowerCase();
  let provider="rss",sourceTitle="RSS · "+host,allowedHosts=[host];
  if(host==="feeds.bbci.co.uk"||host.endsWith(".bbci.co.uk")) {
    provider="bbc";sourceTitle=/russian/i.test(url.pathname)?"BBC Русская служба":"BBC News";
    allowedHosts=["bbc.com","bbc.co.uk","bbci.co.uk"];
  } else if(host==="aljazeera.com"||host.endsWith(".aljazeera.com")) {
    provider="aljazeera";sourceTitle="Al Jazeera English";allowedHosts=["aljazeera.com"];
  } else if(host==="theguardian.com"||host.endsWith(".theguardian.com")) {
    provider="guardian";sourceTitle="The Guardian";allowedHosts=["theguardian.com"];
  } else if(host==="flipboard.com"||host.endsWith(".flipboard.com")) {
    provider="ap";sourceTitle="Associated Press";allowedHosts=["flipboard.com","apnews.com"];
  }
  const path=url.pathname.split("/").filter(Boolean).join("_").replace(/[^a-z0-9_]+/gi,"_").replace(/^_+|_+$/g,"").slice(0,40)||"main";
  const source=("rss_"+provider+"_"+path).toLowerCase().slice(0,64);
  return {url:url.toString(),source,source_title:sourceTitle,allowedHosts};
}
function safeRssArticleUrl(candidate,descriptor) {
  try {
    const url=new URL(String(candidate||"").trim(),descriptor.url);
    if(url.protocol!=="https:"||url.username||url.password)return null;
    const host=url.hostname.toLowerCase();
    if(!descriptor.allowedHosts.some(domain=>host===domain||host.endsWith("."+domain)))return null;
    url.hash="";
    return url.toString();
  } catch { return null; }
}
function parseRssFeed(xml,feedUrl) {
  const descriptor=rssSourceDescriptor(feedUrl);
  const entries=[...String(xml||"").matchAll(/<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi)].slice(0,120);
  const posts=[],seen=new Set();
  for(const entry of entries) {
    const item=entry[2];
    const title=xmlField(item,"title");
    const description=stripHtml(xmlField(item,"description")||xmlField(item,"summary"));
    const encoded=stripHtml(xmlField(item,"content:encoded")||xmlField(item,"content"));
    let link=xmlField(item,"link");
    if(!link) {
      const links=[...item.matchAll(/<link\b[^>]*>/gi)].map(match=>match[0]);
      const preferred=links.find(tag=>!htmlAttribute(tag,"rel")||htmlAttribute(tag,"rel")==="alternate")||links[0];
      if(preferred)link=htmlAttribute(preferred,"href");
    }
    const url=safeRssArticleUrl(link,descriptor);
    const dateRaw=xmlField(item,"pubDate")||xmlField(item,"dc:date")||xmlField(item,"published")||xmlField(item,"updated")||xmlField(item,"date");
    const date=dateRaw?new Date(dateRaw):null;
    if(!title||!url||!date||Number.isNaN(date.getTime())||seen.has(url))continue;
    seen.add(url);
    const text=[title,description,encoded].filter(Boolean).join("\n\n").slice(0,12000);
    if(text.length<20)continue;
    const digest=createHash("sha256").update(url).digest("hex").slice(0,6);
    const messageId=Number(BigInt(Math.floor(date.getTime()/1000))*1000000n+BigInt(parseInt(digest,16)%1000000));
    if(!Number.isSafeInteger(messageId))continue;
    posts.push({source:descriptor.source,source_title:descriptor.source_title,message_id:messageId,text,posted_at:date.toISOString(),url,media_url:null,video_url:null,video_urls:[]});
  }
  return posts.sort((a,b)=>a.message_id-b.message_id);
}
async function fetchRssSource(feedUrl) {
  const descriptor=rssSourceDescriptor(feedUrl);
  const response=await fetch(descriptor.url,{
    headers:{"user-agent":"Mozilla/5.0 (compatible; RBNAgency/3.0; RSS monitor)","accept":"application/rss+xml, application/atom+xml, application/xml, text/xml;q=0.9, */*;q=0.8"},
    signal:AbortSignal.timeout(10000)
  });
  if(!response.ok)throw new Error("RSS HTTP "+response.status+" from "+new URL(descriptor.url).hostname);
  const posts=parseRssFeed(await response.text(),descriptor.url);
  return {descriptor,posts};
}
async function collectRssSource(feedUrl) {
  const {descriptor,posts}=await fetchRssSource(feedUrl);
  const summary={source:descriptor.source,fetched:posts.length,inserted:0,baselined:0};
  if(!posts.length)return summary;
  const state=await query("SELECT last_message_id FROM public.news_source_state WHERE source=$1",[descriptor.source]);
  const cutoff=Date.now()-6*60*60*1000;
  const eligible=posts.filter(post=>new Date(post.posted_at).getTime()>=cutoff);
  for(const post of eligible) {
    const inserted=await query(
      "INSERT INTO public.news_posts(source,source_title,message_id,text,posted_at,url,status) SELECT $1,$2,$3,$4,$5,$6,'new' WHERE NOT EXISTS (SELECT 1 FROM public.news_posts WHERE source=$1 AND url=$6) ON CONFLICT(source,message_id) DO NOTHING RETURNING id",
      [post.source,post.source_title,post.message_id,post.text,post.posted_at,post.url]
    );
    summary.inserted+=inserted.length;
  }
  const newest=Math.max(...posts.map(post=>post.message_id));
  await query("INSERT INTO public.news_source_state(source,last_message_id,updated_at) VALUES($1,$2,now()) ON CONFLICT(source) DO UPDATE SET last_message_id=GREATEST(public.news_source_state.last_message_id,EXCLUDED.last_message_id),updated_at=now()",[descriptor.source,newest]);
  if(!state.length)summary.baselined=1;
  log("rss_source_scanned",{source:descriptor.source,fetched:summary.fetched,eligible:eligible.length,inserted:summary.inserted,lastMessageId:newest});
  return summary;
}

function parseRiaRss(xml) {
  const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)].slice(0, 30);
  const posts = [];
  for (const match of items) {
    const item = match[1];
    const title = xmlField(item, "title");
    const description = stripHtml(xmlField(item, "description"));
    const encodedContent = stripHtml(xmlField(item, "content:encoded"));
    const link = xmlField(item, "link");
    const rawDate = xmlField(item, "pubDate");
    const date = rawDate ? new Date(rawDate) : new Date();
    if (!title || !link || Number.isNaN(date.getTime())) continue;
    const text = [title, description, encodedContent].filter(Boolean).join("\n\n").slice(0, 12000);
    if (text.length < 20) continue;
    const digest = createHash("sha256").update(link).digest("hex").slice(0, 3);
    const timePart = BigInt(Math.floor(date.getTime() / 1000)) * 1000n;
    const messageId = Number(timePart + BigInt(parseInt(digest, 16) % 1000));
    posts.push({
      source: "rian_ru",
      source_title: "РИА Новости",
      message_id: messageId,
      text,
      posted_at: date.toISOString(),
      url: link,
      media_url: extractRssImage(item,link),
      video_url: extractRssVideo(item,link),
      video_urls: extractRssVideos(item,link)
    });
  }
  return posts.sort((a, b) => a.message_id - b.message_id);
}
async function fetchSource(username, afterId = 0) {
  const gathered = new Map();
  let before = null;
  const maxPages = 6;
  for (let page = 0; page < maxPages; page++) {
    const url = "https://t.me/s/" + encodeURIComponent(username) + (before ? "?before=" + encodeURIComponent(before) : "");
    const response = await fetch(url, {
      headers: { "user-agent": "Mozilla/5.0 (compatible; RBNAgency/2.0)" },
      signal: AbortSignal.timeout(10000)
    });
    if (!response.ok) throw new Error("Telegram HTTP " + response.status);
    const html = await response.text();
    const pagePosts = parseTelegramPosts(username, html);
    if (!pagePosts.length) {
      if (page === 0 && username === "rian_ru") {
        const rssResponse = await fetch("https://ria.ru/export/rss2/archive/index.xml", {
          headers: { "user-agent": "Mozilla/5.0 (compatible; RBNAgency/2.0)" },
          signal: AbortSignal.timeout(10000)
        });
        if (!rssResponse.ok) throw new Error("Telegram preview empty; RIA RSS HTTP " + rssResponse.status);
        const fallback = parseRiaRss(await rssResponse.text());
        log("source_rss_fallback", { source: username, items: fallback.length });
        return fallback;
      }
      break;
    }
    for (const post of pagePosts) gathered.set(post.message_id, post);
    const oldest = Math.min(...pagePosts.map(post => post.message_id));
    if ((Number(afterId) > 0 && oldest <= Number(afterId)) || !Number.isSafeInteger(oldest)) break;
    if (before && oldest >= Number(before)) break;
    before = oldest;
  }
  const result=[...gathered.values()].sort((a,b)=>a.message_id-b.message_id);
  const telegraphPosts=result.filter(post=>Number(post.message_id)>Number(afterId||0)&&post.telegraph_url&&!post.telegraph_image_url).slice(-8);
  if(telegraphPosts.length) {
    const enriched=await Promise.all(telegraphPosts.map(post=>enrichTelegraphArticle(post)));
    const byId=new Map(enriched.map(post=>[post.message_id,post]));
    for(let i=0;i<result.length;i++) if(byId.has(result[i].message_id)) result[i]=byId.get(result[i].message_id);
  }
  return result;
}
async function collectSources(config) {
  const sources=Array.isArray(config.sources)?config.sources:[];
  const summary={checked:0,failed:[],inserted:0,baselined:0,pages:0,postsFetched:0};
  for (const raw of sources) {
    const username=String(raw).replace(/^@/,"").trim();
    if (!/^[A-Za-z0-9_]{4,64}$/.test(username)) continue;
    summary.checked++;
    try {
      const state=await query("SELECT last_message_id FROM public.news_source_state WHERE source=$1",[username]);
      const lastId=state.length?Number(state[0].last_message_id||0):0;
      const posts=await fetchSource(username,lastId);
      summary.postsFetched+=posts.length;
      if (!posts.length) continue;
      summary.pages+=Math.max(1,Math.ceil(posts.length/20));
      const newest=Math.max(...posts.map(p=>p.message_id));
      if (!state.length) {
        const cutoff=Date.now()-24*60*60*1000;
        const seedPosts=posts.filter(p=>new Date(p.posted_at).getTime()>=cutoff);
        for (const post of seedPosts) {
          const inserted=await query("INSERT INTO public.news_posts(source,source_title,message_id,text,posted_at,url,media_url,video_url,video_urls,telegraph_url,telegraph_image_url,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,'new') ON CONFLICT(source,message_id) DO NOTHING RETURNING id",
            [post.source,post.source_title,post.message_id,post.text,post.posted_at,post.url,post.media_url||null,post.video_url||null,JSON.stringify(normalizeVideoUrlList(post.video_urls,post.video_url,post.telegraph_url||post.url||"https://t.me")),post.telegraph_url||null,post.telegraph_image_url||null]);
          summary.inserted+=inserted.length;
        }
        await query("INSERT INTO public.news_source_state(source,last_message_id,updated_at) VALUES($1,$2,now()) ON CONFLICT(source) DO UPDATE SET last_message_id=GREATEST(public.news_source_state.last_message_id,EXCLUDED.last_message_id),updated_at=now()",[username,newest]);
        summary.baselined++;
        log("source_seeded",{source:username,last_message_id:newest,recentPosts:seedPosts.length});
        continue;
      }
      for (const post of posts) {
        if(post.telegraph_url) {
          const backfilled=await query("UPDATE public.news_posts SET telegraph_url=COALESCE(telegraph_url,$3),telegraph_image_url=COALESCE(telegraph_image_url,$4),video_urls=CASE WHEN jsonb_array_length(COALESCE(video_urls,'[]'::jsonb))=0 AND $5::jsonb<>'[]'::jsonb THEN $5::jsonb ELSE video_urls END,video_url=COALESCE(video_url,$6) WHERE source=$1 AND message_id=$2 AND status IN ('new','queued','scheduled','urgent_pending') AND (telegraph_url IS NULL OR ($4::text IS NOT NULL AND telegraph_image_url IS NULL) OR (jsonb_array_length(COALESCE(video_urls,'[]'::jsonb))=0 AND $5::jsonb<>'[]'::jsonb) OR (video_url IS NULL AND $6::text IS NOT NULL)) RETURNING id",
            [username,post.message_id,post.telegraph_url,post.telegraph_image_url||null,JSON.stringify(normalizeVideoUrlList(post.video_urls,post.video_url,post.telegraph_url||post.url||"https://t.me")),post.video_url||null]);
          summary.telegraphBackfilled=(summary.telegraphBackfilled||0)+backfilled.length;
        }
        if(post.message_id>lastId) {
          const inserted=await query("INSERT INTO public.news_posts(source,source_title,message_id,text,posted_at,url,media_url,video_url,video_urls,telegraph_url,telegraph_image_url,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,'new') ON CONFLICT(source,message_id) DO NOTHING RETURNING id",
            [post.source,post.source_title,post.message_id,post.text,post.posted_at,post.url,post.media_url||null,post.video_url||null,JSON.stringify(normalizeVideoUrlList(post.video_urls,post.video_url,post.telegraph_url||post.url||"https://t.me")),post.telegraph_url||null,post.telegraph_image_url||null]);
          summary.inserted+=inserted.length;
        }
      }
      await query("UPDATE public.news_source_state SET last_message_id=GREATEST(last_message_id,$2),updated_at=now() WHERE source=$1",[username,newest]);
    } catch(error) {
      summary.failed.push({source:username,error:String(error.message||error).slice(0,180)});
      log("source_fetch_failed",{source:username,error:String(error.message||error).slice(0,180)});
    }
  }
  return summary;
}
async function openRouterChat(apiKey,model,messages,maxTokens=2400) {
  const response=await fetch("https://openrouter.ai/api/v1/chat/completions",{
    method:"POST",
    headers:{"authorization":"Bearer "+apiKey,"content-type":"application/json","http-referer":"https://rbn-agency.neon.tech","x-title":APP_NAME},
    body:JSON.stringify({model:model||DEFAULT_MODEL,messages,temperature:0.3,max_tokens:maxTokens,reasoning:{effort:"none"}}),
    signal:AbortSignal.timeout(90000),
  });
  const body=await response.text();
  if (!response.ok) throw new Error("OpenRouter HTTP "+response.status+": "+body.slice(0,300));
  const parsed=JSON.parse(body);
  const choice=parsed?.choices?.[0] || {};
  const message=choice.message || {};
  let content=message.content;
  if (Array.isArray(content)) content=content.map((part)=>typeof part==="string"?part:(part?.text || part?.content || "")).join("\\n");
  if (typeof content!=="string" || !content.trim()) {
    const details={
      responseId:parsed?.id || null,
      model:parsed?.model || null,
      provider:parsed?.provider || null,
      error:parsed?.error ? {code:parsed.error.code || null,message:String(parsed.error.message || "").slice(0,200)} : null,
      choiceError:choice?.error ? {code:choice.error.code || null,message:String(choice.error.message || "").slice(0,200)} : null,
      finishReason:choice?.finish_reason || null,
      messageKeys:Object.keys(message),
      reasoningLength:typeof message.reasoning==="string" ? message.reasoning.length : 0,
      usage:parsed?.usage || null
    };
    throw new Error("OpenRouter empty completion: "+JSON.stringify(details));
  }
  return content;
}
async function kyrunePoolChat(messages,model="kyrune-mini-1.0-free") {
  const response=await fetch(KYRUNE_PUBLIC_CHAT_URL,{
    method:"POST",
    headers:{"origin":"https://merekwi.github.io","content-type":"application/json","accept":"application/json"},
    body:JSON.stringify({kind:"chat",payload:{model,messages,stream:false,temperature:0.1,max_tokens:5200,response_format:{type:"json_object"}}}),
    signal:AbortSignal.timeout(90000),
  });
  const raw=await response.text();
  let parsed={};
  try { parsed=JSON.parse(raw); } catch {}
  if (!response.ok) {
    const detail=parsed?.error?.message || parsed?.error?.code || parsed?.message || raw.slice(0,220);
    const code=parsed?.error?.code || parsed?.code || "";
    throw new Error("Kyrune pool HTTP "+response.status+(code?" ["+code+"]":"")+": "+String(detail).slice(0,220));
  }
  const choice=parsed?.choices?.[0] || {};
  const message=choice.message || {};
  let content=message.content;
  if (Array.isArray(content)) content=content.map(part=>typeof part==="string"?part:(part?.text || part?.content || "")).join("\\n");
  if (typeof content!=="string" || !content.trim()) throw new Error("Kyrune pool returned an empty completion");
  return content;
}

function parseAiJson(value) {
  const source=String(value||"").replace(/^\uFEFF/,"").trim();
  try { return JSON.parse(source); } catch {}
  let repaired="",inString=false,escaped=false;
  const slash=String.fromCharCode(92),validEscapes='"'+slash+'/bfnrtu';
  for(const ch of source) {
    if(!inString) { if(ch==='"') inString=true; repaired+=ch; continue; }
    if(escaped) {
      if(!validEscapes.includes(ch)) repaired+=slash;
      repaired+=ch; escaped=false; continue;
    }
    if(ch===slash) { repaired+=ch; escaped=true; continue; }
    if(ch==='"') { inString=false; repaired+=ch; continue; }
    if(ch==="\n") { repaired+=slash+"n"; continue; }
    if(ch==="\r") { repaired+=slash+"r"; continue; }
    if(ch==="\t") { repaired+=slash+"t"; continue; }
    if(ch.charCodeAt(0)<32) continue;
    repaired+=ch;
  }
  for(const candidate of [repaired,repaired.replace(/,\s*([}\]])/g,"$1")]) {
    try { return JSON.parse(candidate); } catch {}
  }
  throw new Error("Kyrune returned malformed JSON");
}
function extractJson(content) {
  const source=String(content||"").replace(/^\uFEFF/,"").trim();
  try {
    const direct=parseAiJson(source);
    if(direct&&typeof direct==="object") return direct;
  } catch {}
  for(let start=0;start<source.length;start++) {
    if(source[start]!=="{"&&source[start]!=="[") continue;
    const stack=[];
    let inString=false,escaped=false;
    for(let i=start;i<source.length;i++) {
      const ch=source[i];
      if(inString) {
        if(escaped) { escaped=false; continue; }
        if(ch==="\\") { escaped=true; continue; }
        if(ch==='"') inString=false;
        continue;
      }
      if(ch==='"') { inString=true; continue; }
      if(ch==="{"||ch==="[") { stack.push(ch); continue; }
      if(ch==="}"||ch==="]") {
        const open=stack.pop();
        if((open==="{"&&ch!=="}")||(open==="["&&ch!=="]")) break;
        if(!stack.length) {
          try {
            const parsed=parseAiJson(source.slice(start,i+1));
            if(parsed&&typeof parsed==="object") return parsed;
          } catch {}
          break;
        }
      }
    }
  }
  throw new Error("AI response did not contain a valid JSON object or array");
}
function normalizeAiResult(content,posts,allowPartial=false) {
  const parsed=extractJson(content);
  let items=Array.isArray(parsed)?parsed:null;
  if(!items&&parsed&&typeof parsed==="object") {
    const containers=["items","news_items","newsItems","news_feed","newsFeed","news_feed_analysis","newsFeedAnalysis","processed_entries","processedEntries","processed_articles","processedArticles","analysis_results","analysisResults","articles","results","news","stories","posts","data","output"];
    for(const key of containers) {
      const value=parsed[key];
      if(Array.isArray(value)) { items=value; break; }
      if(value&&typeof value==="object"&&Array.isArray(value.items)) { items=value.items; break; }
      if(value&&typeof value==="object"&&Array.isArray(value.news_items)) { items=value.news_items; break; }
      if(value&&typeof value==="object"&&Array.isArray(value.processed_entries)) { items=value.processed_entries; break; }
      if(value&&typeof value==="object"&&Array.isArray(value.processedEntries)) { items=value.processedEntries; break; }
      if(value&&typeof value==="object"&&Array.isArray(value.articles)) { items=value.articles; break; }
      if(value&&typeof value==="object"&&Array.isArray(value.results)) { items=value.results; break; }
    }
    if(!items&&(parsed.headline||parsed.title||parsed.summary||parsed.description||parsed.is_news!==undefined)) items=[parsed];
  }
  if(!items) throw new Error("AI response has no recognized article array; keys: "+Object.keys(parsed||{}).slice(0,12).join(", "));
  const postById=new Map(posts.map(post=>[Number(post.id),post]));
  let normalized=[];
  if(items.length===posts.length) {
    normalized=items.map((item,index)=>{
      const value=item&&typeof item==="object"?{...item}:{};
      const numericId=Number(value.id??value.post_id??value.news_id);
      value.id=Number.isFinite(numericId)&&postById.has(numericId)?numericId:Number(posts[index].id);
      return value;
    });
  } else if(allowPartial) {
    const returned=new Map();
    for(const item of items) {
      if(!item||typeof item!=="object")continue;
      const numericId=Number(item.id??item.post_id??item.news_id);
      if(!Number.isFinite(numericId)||!postById.has(numericId)||returned.has(numericId))continue;
      returned.set(numericId,{...item,id:numericId});
    }
    normalized=[...returned.values()];
  } else {
    const returnedIds=new Set(items.map(item=>Number(item?.id??item?.post_id??item?.news_id)).filter(Number.isFinite));
    const missingIds=posts.filter(post=>!returnedIds.has(Number(post.id))).map(post=>Number(post.id));
    throw new Error("AI response item count mismatch: expected "+posts.length+", got "+items.length+"; missing ids: "+missingIds.join(", "));
  }
  const ids=normalized.map(item=>Number(item.id));
  if(!normalized.length)throw new Error("AI response did not contain a usable result for any input article");
  if(new Set(ids).size!==ids.length||ids.some(id=>!postById.has(id)))
    throw new Error("AI response ids could not be mapped one-to-one to input articles");
  const missingIds=posts.filter(post=>!ids.includes(Number(post.id))).map(post=>Number(post.id));
  if(missingIds.length&&!allowPartial)
    throw new Error("AI response item count mismatch: expected "+posts.length+", got "+items.length+"; missing ids: "+missingIds.join(", "));
  return {...(Array.isArray(parsed)?{}:parsed),items:normalized,missingIds};
}

function normalizeImageSearchQueries(value) {
  const raw=Array.isArray(value)?value:(typeof value==="string"?value.split(/[\n;|]+/):[]);
  const output=[];
  for(const entry of raw) {
    const phrase=String(entry||"").replace(/[\u0000-\u001f]/g," ").replace(/\s+/g," ").trim().slice(0,110);
    if(phrase.length<8||containsCjkContamination(phrase))continue;
    const tokens=phrase.match(/[a-zа-яё0-9]{3,}/giu)||[];
    if(new Set(tokens.map(token=>token.toLowerCase())).size<2)continue;
    if(output.some(existing=>existing.toLowerCase()===phrase.toLowerCase()))continue;
    output.push(phrase);
    if(output.length>=7)break;
  }
  return output;
}

async function getQuota(provider="openrouter") {
  const prefix=provider==="kyrune"?"kyrune_pool_daily_":provider==="kyrune_base"?"kyrune_base_pool_daily_":"openrouter_daily_";
  const key=prefix+new Date().toISOString().slice(0,10);
  const rows=await query("SELECT value FROM public.news_runtime_state WHERE key=$1",[key]);
  return {key,used:rows.length?Number(rows[0].value)||0:0};
}
async function setQuota(key,value) {
  await query("INSERT INTO public.news_runtime_state(key,value,updated_at) VALUES($1,$2,now()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()",[key,String(value)]);
}
function kyruneModelOrder(task="news_analysis_editorial",preferredModel="") {
  const profiles={
    news_analysis_editorial:["kyrune-mini-1.0-free","glm-5.3-flash","glm-5.3","euryale-70b-v2.3","magnum-v4-70b-se"],
    event_verification:["glm-5.3","glm-5.3-flash","euryale-70b-v2.3","magnum-v4-70b-se","kyrune-mini-1.0-free"]
  };
  const base=profiles[task]||profiles.news_analysis_editorial;
  const preferred=String(preferredModel||"").trim();
  if(!preferred||!base.includes(preferred))return [...base];
  return [base[0],preferred,...base.slice(1).filter(model=>model!==preferred)];
}

function kyruneQuotaBucket(model) {
  return String(model||"")==="kyrune-mini-1.0-free"?"kyrune":"kyrune_base";
}
function nextUtcQuotaReset(now=Date.now()) {
  const date=new Date(now);
  return new Date(Date.UTC(date.getUTCFullYear(),date.getUTCMonth(),date.getUTCDate()+1,0,5,0)).toISOString();
}
function meaningfulWords(value) {
  return String(value||"").toLowerCase().replace(/ё/g,"е").match(/[a-zа-я]{3,}/giu)||[];
}
function repeatsSourceHeadline(headline,summary) {
  const a=[...new Set(meaningfulWords(headline))],b=[...new Set(meaningfulWords(summary))];
  if(a.length<5||b.length<5) return false;
  const bSet=new Set(b);
  const overlap=a.filter(token=>bSet.has(token)).length/a.length;
  const newWords=b.filter(token=>!a.includes(token));
  return overlap>=0.72&&newWords.length<=2;
}
function hasSubstantiveRiaBody(text) {
  const lines=String(text||"").split(/\r?\n/).map(x=>x.trim()).filter(Boolean);
  if(lines.length<2) return false;
  const first=lines[0],rest=lines.slice(1).join(" ");
  return rest.length>=65&&!repeatsSourceHeadline(first,rest);
}
function containsCjkContamination(value) {
  return /[\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF\u3040-\u30FF\uAC00-\uD7AF]/u.test(String(value||""));
}
function isNonRussianEditorialItem(item) {
  const fields=[
    {value:item?.headline,min:18},{value:item?.summary,min:35},{value:item?.why_it_matters,min:25},
    {value:item?.topic,min:7},{value:Array.isArray(item?.regions)?item.regions.join(" "):item?.regions,min:7},
    {value:item?.claims,min:30},{value:item?.uncertainties,min:30},
    {value:item?.event_title,min:12},{value:item?.event_type,min:4},
    {value:item?.event_action,min:16},{value:item?.event_place,min:4}
  ];
  return fields.some(field=>{
    const value=String(field.value||"");
    if(containsCjkContamination(value))return true;
    const letters=value.match(/\p{L}/gu)||[];
    if(letters.length<field.min)return false;
    const cyrillic=value.match(/\p{Script=Cyrillic}/gu)||[];
    const latin=value.match(/\p{Script=Latin}/gu)||[];
    return latin.length>=field.min&&latin.length/Math.max(1,latin.length+cyrillic.length)>=0.58;
  });
}


function normalizeNewsTopic(value,headline="",summary="",sourceBody="") {
  const aliases=[
    ["Происшествия",/происшеств|incident|emergency|crime|катастроф|пожар/i],
    ["Политика",/полит|politic|government|правительств|выбор|election|парламент|президент|дипломат|военн|армия|оборона|войн|конфликт|санкц/i],
    ["Экономика и бизнес",/эконом|econom|business|бизнес|рынок|market|инфляц|инвестиц|компани|предприним|налог|финанс|банк|бирж/i],
    ["Спорт",/спорт|sport|football|soccer|hockey|basketball|tennis|волейбол|хоккей|футбол|турнир|чемпионат/i],
    ["Культура",/культур|culture|music|музык|кино|film|театр|искусств|литератур|концерт|выставк/i],
    ["Наука и технологии",/наук|science|технолог|technolog|исследован|космос|astronomy|искусственн.{0,8}интеллект|нейросет|кибер|хакер/i],
    ["Транспорт",/транспорт|transport|авиац|airport|аэропорт|железнодорож|railway|поезд|автобус|трамвай|метро|вокзал|перевоз|проезд|маршрут/i],
    ["Погода",/погод|weather|климат|температур|шторм|ураган|снегопад|наводнен|ливен/i],
    ["Образование",/образован|education|школ|университет|студент|экзамен|егэ|учебн/i],
    ["Здоровье",/здоров|health|медицин|hospital|врач|лекарств|болезн|заболеван|эпидем|вакцин/i],
    ["Право и суды",/право|law|court|суд|закон|законопроект|прокуратур|следств|арест|приговор|обвинен/i],
    ["Общество",/общество|society|обществен|жител|миграц|мигрант|пенси|труд|работник|жкх|коммунал|социал/i]
  ];
  const canonical=value=>{
    const raw=String(value||"").trim().toLocaleLowerCase("ru-RU").replace(/ё/g,"е");
    if(!raw)return "";
    const exact={
      "incident":"Происшествия","incidents":"Происшествия","происшествия":"Происшествия",
      "politics":"Политика","political":"Политика","политика":"Политика",
      "economy":"Экономика и бизнес","business":"Экономика и бизнес","экономика":"Экономика и бизнес","экономика и бизнес":"Экономика и бизнес",
      "sport":"Спорт","sports":"Спорт","спорт":"Спорт","culture":"Культура","культура":"Культура",
      "science":"Наука и технологии","technology":"Наука и технологии","наука":"Наука и технологии","наука и технологии":"Наука и технологии",
      "transport":"Транспорт","транспорт":"Транспорт","weather":"Погода","погода":"Погода",
      "education":"Образование","образование":"Образование","health":"Здоровье","здоровье":"Здоровье",
      "law":"Право и суды","justice":"Право и суды","право и суды":"Право и суды","society":"Общество","общество":"Общество"
    };
    if(exact[raw])return exact[raw];
    return aliases.find(([topic,pattern])=>pattern.test(raw))?.[0]||"";
  };
  const proposed=canonical(value);
  const fields=[
    {text:String(headline||""),weight:4},
    {text:String(summary||""),weight:2},
    {text:String(sourceBody||"").slice(0,2400),weight:0.5}
  ].map(field=>({...field,text:field.text.toLocaleLowerCase("ru-RU").replace(/ё/g,"е")}));
  const scores=aliases.map(([topic,pattern])=>({
    topic,score:fields.reduce((total,field)=>{
      const matches=field.text.match(new RegExp(pattern.source,"giu"))||[];
      return total+Math.min(3,matches.length)*field.weight;
    },0)
  })).sort((a,b)=>b.score-a.score);
  const best=scores[0],proposedScore=scores.find(item=>item.topic===proposed)?.score||0;
  if(proposed&&(!best||best.topic===proposed||best.score<proposedScore+2.5))return proposed;
  if(best&&best.score>=3)return best.topic;
  return proposed||"Новости";
}

function confidenceValue(value,fallback=0.65) {
  let number=Number(value);
  if(!Number.isFinite(number))number=fallback;
  if(number>1&&number<=100)number/=100;
  return Math.max(0,Math.min(1,number));
}
function normalizeEventEntities(raw) {
  const source=raw&&typeof raw==="object"&&!Array.isArray(raw)?raw:{};
  const normalizeList=value=>{
    const values=Array.isArray(value)?value:typeof value==="string"?value.split(/[,;|]/):[];
    return [...new Set(values.map(item=>String(item||"").replace(/\s+/g," ").trim()).filter(item=>item.length>=2&&item.length<=100))].slice(0,12);
  };
  return {
    people:normalizeList(source.people||source.persons),
    organizations:normalizeList(source.organizations||source.orgs),
    locations:normalizeList(source.locations||source.places),
    objects:normalizeList(source.objects||source.subjects)
  };
}
function normalizeEventDate(value) {
  const raw=String(value||"").trim();
  if(!/^\d{4}-\d{2}-\d{2}$/.test(raw))return null;
  const date=new Date(raw+"T00:00:00.000Z");
  return Number.isNaN(date.getTime())||date.toISOString().slice(0,10)!==raw?null:raw;
}
const RBN_SOURCE_TYPES=new Set(["official_primary","news_agency","media_report","social_media","repost_or_screenshot","unknown"]);
const RBN_CLAIM_STATUSES=new Set(["reported_fact","attributed_claim","single_source_unverified","unclear"]);
function hasAttributionMarker(value) {
  return /(?<![\p{L}\p{N}_])(?:по данным|по информации|по словам|согласно|заявил(?:а|о|и)?|утверждает|утверждают|сообщил(?:а|о|и)?|отметил(?:а|о|и)?|пояснил(?:а|о|и)?|в заявлении|в публикации утверждается|как следует из заявления)(?![\p{L}\p{N}_])/iu.test(String(value||""));
}
function hasEditorialSourceAssessment(item={}) {
  const sourceType=String(item.source_type||"").trim();
  const claimStatus=String(item.claim_status||"").trim();
  const attribution=String(item.source_attribution||"").trim();
  if(!RBN_SOURCE_TYPES.has(sourceType)||!RBN_CLAIM_STATUSES.has(claimStatus))return false;
  if(sourceType==="unknown"||["single_source_unverified","unclear"].includes(claimStatus)||!attribution||/^(?:unknown|неизвестно|не установлен|нет данных)$/i.test(attribution))return false;
  const attributedText=String(item.headline||"")+" "+String(item.summary||"");
  if(claimStatus==="attributed_claim"&&!hasAttributionMarker(attributedText))return false;
  if(["social_media","repost_or_screenshot"].includes(sourceType)&&
    (claimStatus!=="attributed_claim"||!hasAttributionMarker(attributedText)))return false;
  return true;
}
function isAdministrativeTestContent(value) {
  const text=String(value||"").replace(/\s+/g," ").trim();
  if(!text)return false;
  return /(?<![\p{L}\p{N}_])(?:тест(?:овый|овая|овое|овые|ирование)?|проверка)(?![\p{L}\p{N}_]).{0,70}(?<![\p{L}\p{N}_])(?:закреп(?:ления|ить)?|публикац(?:ии|ию|ия)|отправк(?:и|а)|бота|канала|сообщения|работы|функции)(?![\p{L}\p{N}_])/iu.test(text)||
    /(?<![\p{L}\p{N}_])(?:черновик|draft|test post|demo post|sample post|не публиковать|не для публикации)(?![\p{L}\p{N}_])/iu.test(text);
}
function hasStructuredEventData(item={}) {
  const entities=normalizeEventEntities(item.event_entities||item.entities);
  return Boolean(
    String(item.event_title||"").trim()&&
    String(item.event_type||"").trim()&&
    String(item.event_action||item.main_action||"").trim()&&
    (entities.people.length+entities.organizations.length+entities.locations.length+entities.objects.length>0||
      String(item.event_place||item.place||"").trim()||normalizeEventDate(item.event_date))
  );
}
function completeEventStructure(item={},headline="",summary="",regions="") {
  const entities=normalizeEventEntities(item.event_entities||item.entities);
  const regionValues=(Array.isArray(regions)?regions:String(regions||item.regions||"").split(/[,;|]/))
    .map(value=>String(value||"").replace(/\s+/g," ").trim())
    .filter(value=>value.length>=2&&!/^(?:global|worldwide|international|мир|международн(?:ый|ая|ое|ые))$/i.test(value));
  const recoveredLocations=!entities.locations.length&&regionValues.length>0;
  if(recoveredLocations)entities.locations=regionValues.slice(0,8);
  const result={
    ...item,
    event_title:String(item.event_title||item.title||headline||"").trim(),
    event_type:String(item.event_type||item.type||item.topic||"").trim(),
    event_action:String(item.event_action||item.main_action||summary||"").trim(),
    event_place:String(item.event_place||item.place||"").trim(),
    event_entities:entities
  };
  return {
    item:result,
    recovered:!String(item.event_title||"").trim()||
      !String(item.event_type||item.type||"").trim()||
      !String(item.event_action||item.main_action||"").trim()||recoveredLocations,
    recoveredLocations
  };
}
function buildEventFingerprint(event) {
  const confidence=confidenceValue(event?.event_confidence,0);
  const title=String(event?.event_title||"").trim();
  const action=String(event?.event_action||"").trim();
  const type=String(event?.event_type||"").trim().toLowerCase();
  const place=String(event?.event_place||"").trim().toLowerCase();
  const entities=normalizeEventEntities(event?.event_entities);
  const named=[...entities.people,...entities.organizations,...entities.locations].map(value=>value.toLowerCase().replace(/[^\p{L}\p{N}]+/gu," ").trim()).filter(Boolean).sort();
  const meaningful=[...new Set([...meaningfulWords(title),...meaningfulWords(action)].filter(word=>word.length>=4))].sort();
  if(confidence<0.58||meaningful.length<3||(!named.length&&!place))return null;
  const date=normalizeEventDate(event?.event_date)||"";
  const parts=[type,place,date,named.join(","),meaningful.slice(0,14).join(",")].filter(Boolean);
  if(parts.length<3)return null;
  return createHash("sha256").update(parts.join("|")).digest("hex").slice(0,48);
}

function analysisPrompt(posts) {
  return [
    "Ты выпускающий редактор новостного Telegram-агентства. Выпускай короткие, содержательные и живые новостные карточки, а не статьи, аналитические доклады или пересказ всего исходного поста.",
    "ЯЗЫК ПУБЛИКАЦИИ — ТОЛЬКО РУССКИЙ: независимо от языка источника все редакционные поля headline, summary, why_it_matters, topic, regions, claims и uncertainties пиши естественным русским языком. Англоязычные сообщения переводи и пересказывай по-русски. Не оставляй английские заголовки или абзацы. Не допускай случайных китайских, японских, корейских и других иероглифов в русской фразе. Имена, бренды и официальные названия передавай принятым русским написанием или транслитерацией, а не вставкой исходных иероглифов. Не добавляй и не меняй факты.",
    "Верни строго один валидный JSON-объект без Markdown, пояснений и текста до или после него. Внутри — массив items. Для каждого входного id верни ровно один объект с полями: id (число), is_news (boolean), importance (0..10), urgency (normal|urgent), topic (короткая строка), regions (массив строк), headline, summary, why_it_matters, certainty (high|medium|low), claims, uncertainties, corroborating_sources (число), duplicate_of (id или null), should_publish (boolean), event_title, event_type, event_action, event_place, event_date (YYYY-MM-DD или null), event_entities (объект с массивами people, organizations, locations, objects), image_search_queries (массив из 3-5 коротких поисковых фраз для подходящего изображения), event_confidence (0..1), classification_confidence (0..1), editorial_confidence (0..1), source_type (official_primary|news_agency|media_report|social_media|repost_or_screenshot|unknown), claim_status (reported_fact|attributed_claim|single_source_unverified|unclear), source_attribution (название источника или организации, если оно прямо указано), is_test_content (boolean). Не пропускай id.",
    "РЕДАКЦИОННЫЙ СТИЛЬ: пиши естественно, как редакция крупного современного информационного агентства. Меняй ритм, порядок деталей и формулировки. Не используй один и тот же шаблон вступления. Иногда начинай с главного события, иногда с решения, цифры или последствия — только если они есть в источнике. Заголовок ясный и цепкий, без кликбейта, обычно 6-14 слов и не длиннее 100 символов. headline и summary обязательны для каждой публикуемой новости: не оставляй их пустыми и не используй заглушки «Новостное сообщение» или «Без заголовка». Если из источника нельзя составить конкретный заголовок и содержательную сводку, выставь should_publish=false и is_news=false.",
    "ДЛИНА: summary — обычно одно короткое предложение на 110-220 символов, максимум 280. Для сложного события допустимы два предложения, но не ради объёма. Сразу сообщай суть и 1-2 важные детали. Убирай предысторию, повторы заголовка и общие фразы. why_it_matters — необязательная дополнительная мысль до 95 символов; оставляй пустым, если она ничего нового не добавляет.",
    "САМОЕ ВАЖНОЕ: заголовок не является содержанием новости. summary обязан раскрыть сам факт и ответить на главный вопрос заголовка. Если заголовок спрашивает «сохранится ли», «что произошло», «почему» или «когда», в summary дай конкретный ответ из текста сообщения: прогноз, решение, результат, цифры, сроки, место, участников или последствия — если они есть в источнике. Не пиши «синоптик рассказал/прокомментировал», когда в источнике есть сам прогноз.",
    "ПРОВЕРКА ПОЛНОТЫ: summary не должен повторять заголовок другими словами. Он должен добавлять минимум две конкретные детали из исходного текста. Если исходник содержит только заголовок или не даёт ответа на главный вопрос, не додумывай: выставь should_publish=false и is_news=false, чтобы не публиковать пустую карточку. Не заполняй пробелы общими фразами.",
    "why_it_matters оставляй пустым, если нет реального конкретного последствия. Запрещены автоматические выводы вроде «помогает планировать безопасность», «свидетельствует о напряжённости» и «может повлиять на ситуацию», если источник прямо не даёт основания для такого вывода.",
    "НЕ ПИШИ: «В этой статье», «Что известно», «Почему это важно» как повторяющиеся рубрики, длинные лиды, выводы от себя, риторические вопросы, канцелярит и клише вроде «ситуация продолжает развиваться», если источник этого не сообщает. Не превращай каждую новость в одинаковую карточку с одинаковыми оборотами.",
    "ТОЧНОСТЬ И ПЕРВОИСТОЧНИКИ: используй только факты из переданных сообщений. Не выдумывай имена, цифры, даты, мотивы, последствия или детали. Отделяй факт публикации заявления от истинности заявления. source_type определяй по происхождению входного материала: официальный документ или первичное заявление, новостное агентство, СМИ, социальная публикация, перепост/скриншот без исходного контекста либо неизвестный источник. claim_status=reported_fact означает только, что событие описано данным источником, но не независимо подтверждено. claim_status=attributed_claim используй для утверждений конкретного лица или организации и обязательно назови их в headline/summary словами «заявил», «утверждает», «по данным» или аналогично. Если это неподтверждённое утверждение одного источника, выставляй single_source_unverified и не превращай его в установленный факт. Не называй заявление подтверждённым, если независимые источники или первичные документы не представлены во входных материалах. Для скриншотов и перепостов без ссылки на исходное заявление выставляй repost_or_screenshot и unclear. Если материал является тестом, черновиком, проверкой закрепления/бота/публикации или демонстрационным сообщением, выставляй is_test_content=true, is_news=false, should_publish=false.",
    "Это широкая лента новостей, а не лента внешней политики. Равномерно замечай локальные и общенациональные события: происшествия, транспорт, погоду, экономику, бизнес, рынок, общество, суды, образование, здоровье, науку, технологии, культуру и спорт, а также международные события. Не отдавай международной политике автоматический приоритет. Поле topic всегда пиши по-русски и выбирай одну короткую категорию: Происшествия, Политика, Экономика и бизнес, Спорт, Культура, Наука и технологии, Транспорт, Погода, Образование, Здоровье, Право и суды или Общество. Не делай topic равным стране или общему слову «Международные события», если есть конкретная тема. Не понижай значимость локального события только из-за масштаба. Отсекай рекламу, розыгрыши, промо, обычные авторские мнения, развлекательные анонсы и повторы.",
    "ПРАВИЛО РУБРИКАЦИИ: выбирай рубрику по главному действию и предмету события. Сначала учитывай заголовок и первые содержательные предложения, затем контекст. Второстепенное упоминание праздника, профессии, страны, организации или отрасли не должно перетягивать классификацию. Не используй одно слово как достаточное основание. При неоднозначности снижай classification_confidence.",
    "АНАЛИЗ СОБЫТИЯ И ИЗОБРАЖЕНИЯ: выделяй одно главное событие. event_title — короткая нейтральная формулировка; event_type — тип события; event_action — что конкретно произошло; event_place — место, только если оно известно; event_date — дата события, только если она есть в источнике. event_entities разделяй на people, organizations, locations и objects. В objects заноси конкретные самолёты, суда, модели техники, здания, произведения и другие объекты, если они являются главным предметом заметки. Не подменяй объект страной, отраслью или общей темой. Не подменяй участников источником публикации и не выводи неизвестную дату из времени публикации. Все event_title, event_type, event_action и event_place формулируй естественным русским языком; не используй английские заглушки вроде Global, Technology Advancement или Rapid AI Evolution. Если значение нельзя установить, оставь поле пустым или понизь уверенность. Укажи три оценки от 0 до 1: event_confidence, classification_confidence и editorial_confidence. Низкая уверенность допустима, выдуманная уверенность — нет.",
    "СЕМАНТИЧЕСКИЙ ПОИСК ИЗОБРАЖЕНИЯ: image_search_queries — 3-5 коротких фраз для поиска подходящей фотографии в открытых фотобанках. Не копируй заголовок дословно и не ищи только точную формулировку новости. Определи, что визуально изображает тему, затем предложи запросы разного масштаба: конкретный объект/персона или событие, его понятный класс/синоним и широкую визуальную тему с географией. Например, для сообщения о дополнительном выходном на Новый год в России подойдут public holidays in Russia, New Year holidays calendar Russia, Russian public holiday calendar, а не только точная фраза объявления. Для технического объекта добавляй общеупотребительный класс объекта и контекст, а не только модельный индекс. Поисковые фразы можно писать на английском для фотобанков. Не выдавай общую картинку за фото самого события и не придумывай сцену. Если визуально подходящую фотографию подобрать нельзя, верни пустой массив.",
    "Никогда не добавляй в headline, summary, why_it_matters или другие редакционные поля URL, адреса telegra.ph или graph.org и фразы со ссылками на Telegraph. Ссылку на исходную публикацию добавляет сам бот.",
    "Если несколько сообщений описывают одно событие, пометь повтор через duplicate_of, а у основного сообщения укажи число corroborating_sources. Перепечатки одного заявления не считай независимым подтверждением.",
    "importance 9-10 — исключительное событие для немедленного уведомления; не злоупотребляй срочностью. Важные локальные события обычно 3-7, крупные происшествия 5-9, мелкие бытовые происшествия 1-3.",
    "Технические поля claims, uncertainties и source_attribution заполняй кратко, не более 180 символов каждое. source_attribution должен называть источник заявления, а не пересказывать его. Ответ должен быть компактным и машинно-читаемым JSON.",
    "Входные сообщения: "+JSON.stringify(posts),
  ].join("\n\n");
}


const STORY_DUPLICATE_STOPWORDS=new Set(["это","как","что","для","при","после","перед","через","около","более","менее","между","также","уже","еще","если","когда","где","который","которая","которые","которое","его","ее","они","она","этот","эта","эти","быть","будет","были","был","была","есть","нет","может","могут","стали","стал","стала","сегодня","вчера","завтра","сейчас","сообщил","сообщила","сообщили","заявил","заявила","заявили","рассказал","рассказала","отметил","отметила","назвал","назвала","объявил","объявила","принял","приняла","решил","решила","начал","начала","планирует","новый","новая","новое","новые","первый","первая","первые","один","одна","одно","несколько","такой","такая","такие","будут","которых","которому","которой","которым","которыми","the","and","for","with","from","this","that","these","those","into","onto","over","under","after","before","about","have","has","had","will","would","could","should","their","there","they","them","been","being","was","were","are","is","not","but","than","then","when","where","what","which","who","why","how","says","said","saying","announced","reports","report","according","latest","new","more","most","some","many","one","two","first","last","today","yesterday","tomorrow"]);
const STORY_DUPLICATE_GENERIC=new Set(["житель","человек","групп","сообщ","стран","город","област","источ","расслед","дел","заяв","government","official","report","investigation","resident","civilian"]);
function storyTokenSet(value) {
  const text=String(value||"").toLowerCase().replace(/ё/g,"е"),result=new Set();
  const russianSuffixes=[
    "ировавшими","ировавшего","ировавшему","ировавшая","ировавшие","ировавший",
    "овавшими","овавшего","овавшему","овавшая","овавшие","овавший",
    "ского","скому","скими","ских","ским","ская","скую","ское","ские","ской","ский",
    "иями","ями","ами","ого","его","ому","ему","ыми","ими","ая","яя","ое","ее","ые","ие","ых","их","ым","им","ую","юю","ом","ем","ой","ей","ов","ев","ам","ям","ах","ях","ия","ий","ый","ой",
    "овала","евала","ивали","ывали","овали","евали","ивали","ывали","ировали","ировать",
    "авшей","авшие","авший","авшего","авшему","авшим","авших","али","или","ало","ило","ала","ила","яли","яли","ает","яет","ует","уют","ают","яют","яли","ят","ют","ут","ит","ет","ат","ал","ил","ла","ли","ло",
    "ами","ями","ах","ях","ом","ем","ой","ей","ов","ев","ам","ям","а","я","ы","и","е","у","ю","ь"
  ];
  for(let token of text.match(/[a-zа-я0-9]{2,}/g)||[]) {
    if(/^[а-я]+$/u.test(token)) {
      const suffix=russianSuffixes.find(item=>token.endsWith(item)&&token.length-item.length>=4);
      if(suffix)token=token.slice(0,-suffix.length);
    } else token=token.replace(/(?:ing|ed|es|s)$/i,"");
    if(token.length>=3&&!STORY_DUPLICATE_STOPWORDS.has(token))result.add(token);
  }
  return result;
}

function storyLocationSet(value) {
  const parts=String(value||"").toLowerCase().replace(/ё/g,"е").split(/[,;|/]+/).map(part=>part.trim()).filter(Boolean);
  const out=new Set();
  for(const part of parts) {
    const words=meaningfulWords(part).filter(word=>word.length>=4&&!STORY_DUPLICATE_GENERIC.has(word));
    if(words.length)out.add(words.slice(0,4).join("_"));
  }
  return out;
}

function storyOutcome(value) {
  const text=String(value||"").toLowerCase().replace(/ё/g,"е");
  const death=/погиб|погибш|убит|скончал|умер|killed|dead|fatalit/i.test(text);
  const injury=/ранен|пострадал|травм|injur|wounded/i.test(text);
  if(death&&!injury)return "fatal_only";
  if(injury&&!death)return "injury_only";
  if(death&&injury)return "fatal_and_injuries";
  return "unspecified";
}
function storyOverlap(a,b) {
  if(!a.size||!b.size)return {count:0,coverage:0,shared:[]};
  const shared=[...a].filter(token=>b.has(token));
  return {count:shared.length,coverage:shared.length/Math.min(a.size,b.size),shared};
}
function normalizedStoryUrl(value) {
  try{const url=new URL(String(value||""));url.hash="";url.search="";return url.toString().replace(/\/$/,"").toLowerCase();}catch{return "";}
}
function storyMetricTypes(value) {
  const text=String(value||"").toLowerCase().replace(/ё/g,"е");
  const types=new Set();
  if(/задержан|задержал|арестован|арестовал|detain|arrest/.test(text)) types.add("detentions");
  if(/участник|участвовал|принял.{0,12}участие|вышл.{0,18}человек|собрал.{0,18}человек|participants?|attendance|crowd of/.test(text)) types.add("attendance");
  if(/погиб|убит|скончал|умер|killed|dead|fatalit/.test(text)) types.add("deaths");
  if(/ранен|пострадал|травм|injur|wounded/.test(text)) types.add("injuries");
  if(/выезд.{0,20}(?:скор|машин)|callouts?|dispatches/.test(text)) types.add("callouts");
  if(/гол|забит|счет|сч[её]т|очк|победил|проиграл|goals?|score|points/.test(text)) types.add("sport_result");
  if(/доход|заработ|прибыл|выручк|бюджет|евро|доллар|рубл|income|revenue|profit/.test(text)) types.add("financial");
  return types;
}
function storyEventProfile(post={}) {
  const entities=normalizeEventEntities(post.event_entities);
  const title=String(post.headline||String(post.text||"").split(/\r?\n/)[0]||"").trim();
  const eventTitle=String(post.event_title||"").trim(),action=String(post.event_action||"").trim();
  const place=String(post.event_place||"").trim(),type=String(post.event_type||"").trim();
  const body=String(post.summary||post.text||"").slice(0,2500);
  const locations=storyTokenSet([place,...entities.locations].join(" "));
  const entitiesSet=storyTokenSet([...entities.people,...entities.organizations,...entities.objects].join(" "));
  const eventTokens=storyTokenSet([eventTitle,type,action,place,...entities.people,...entities.organizations,...entities.locations,...entities.objects].join(" "));
  const fullText=[title,eventTitle,type,action,place,body,String(post.regions||""),...entities.people,...entities.organizations,...entities.locations,...entities.objects].join(" ");
  return {title,body,tokens:storyTokenSet(fullText),titleTokens:storyTokenSet(title+" "+eventTitle),
    actionTokens:storyTokenSet(action+" "+eventTitle),eventTokens,locations,entities:entitiesSet,
    outcome:storyOutcome(fullText),metricTypes:storyMetricTypes(fullText),eventDate:normalizeEventDate(post.event_date),
    url:normalizedStoryUrl(post.url),postedAt:new Date(post.posted_at||0).getTime()};
}
function findDuplicateStory(post,candidates) {
  const current=storyEventProfile(post);let best=null;
  for(const candidate of candidates) {
    if(String(candidate.id)===String(post.id))continue;
    const other=storyEventProfile(candidate);
    if(post.event_key&&candidate.event_key&&String(post.event_key)===String(candidate.event_key))return {id:candidate.id,score:100,reason:"same_event_fingerprint"};
    if(current.url&&other.url&&current.url===other.url)return {id:candidate.id,score:100,reason:"same_url"};
    if(Number.isFinite(current.postedAt)&&Number.isFinite(other.postedAt)&&Math.abs(current.postedAt-other.postedAt)>5*24*60*60*1000)continue;
    if(current.eventDate&&other.eventDate) {
      const days=Math.abs(Date.parse(current.eventDate+"T00:00:00Z")-Date.parse(other.eventDate+"T00:00:00Z"))/86400000;
      if(days>1)continue;
    }
    if(current.metricTypes.size&&other.metricTypes.size&&![...current.metricTypes].some(type=>other.metricTypes.has(type)))continue;
    if((current.outcome==="fatal_only"&&other.outcome==="injury_only")||(current.outcome==="injury_only"&&other.outcome==="fatal_only"))continue;
    const shared=storyOverlap(current.tokens,other.tokens),titleOverlap=storyOverlap(current.titleTokens,other.titleTokens);
    const actionOverlap=storyOverlap(current.actionTokens,other.actionTokens),eventOverlap=storyOverlap(current.eventTokens,other.eventTokens);
    const locationOverlap=storyOverlap(current.locations,other.locations),entityOverlap=storyOverlap(current.entities,other.entities);
    const hasSharedPlace=locationOverlap.count>=1;
    const dateMatch=current.eventDate&&other.eventDate?current.eventDate===other.eventDate:
      Number.isFinite(current.postedAt)&&Number.isFinite(other.postedAt)&&Math.abs(current.postedAt-other.postedAt)<=48*60*60*1000;
    const structured=hasSharedPlace&&dateMatch&&(
      (actionOverlap.count>=2&&actionOverlap.coverage>=0.38)||
      (eventOverlap.count>=3&&eventOverlap.coverage>=0.38)||
      (entityOverlap.count>=1&&titleOverlap.count>=2&&titleOverlap.coverage>=0.42)
    );
    const sameStory=shared.count>=4&&(
      (hasSharedPlace&&titleOverlap.count>=2&&titleOverlap.coverage>=0.42)||
      (titleOverlap.coverage>=0.68&&titleOverlap.count>=3)||
      (eventOverlap.coverage>=0.62&&eventOverlap.count>=3)||
      (actionOverlap.coverage>=0.72&&actionOverlap.count>=3&&hasSharedPlace)
    );
    if(structured||sameStory) {
      const score=Math.round(Math.max(titleOverlap.coverage,actionOverlap.coverage,eventOverlap.coverage,shared.coverage)*100);
      if(!best||score>best.score)best={id:candidate.id,score,reason:structured?"structured_event_similarity":"cross_source_content_similarity"};
    }
  }
  return best;
}
async function pruneRecentDuplicates() {
  const rows=await query("SELECT id,source,message_id,posted_at,status,headline,summary,text,url,regions,event_key,event_title,event_type,event_place,event_date,event_action,event_entities FROM public.news_posts WHERE status IN ('new','queued','scheduled','urgent_pending','publishing','published') AND posted_at>=now()-interval '5 days' ORDER BY posted_at ASC,id ASC LIMIT 900");
  const canonical=rows.filter(row=>row.status==="published"||row.status==="publishing");
  const pending=rows.filter(row=>row.status!=="published"&&row.status!=="publishing");
  let skipped=0;
  for(const post of pending) {
    const duplicate=findDuplicateStory(post,canonical);
    if(duplicate) {
      const reason="Повтор уже опубликованной или запланированной истории (между источниками и разными пачками).";
      const changed=await query("UPDATE public.news_posts SET status='skipped',verification_status='duplicate',verification_summary=$2 WHERE id=$1 AND status=$3 RETURNING id",[post.id,reason,post.status]);
      if(changed.length) {
        skipped++;
        log("cross_batch_duplicate_skipped",{postId:Number(post.id),duplicateOf:Number(duplicate.id),score:duplicate.score,reason:duplicate.reason,headline:String(post.headline||"").slice(0,140)});
      }
    } else canonical.push(post);
  }
  if(skipped)log("cross_batch_dedup_sweep",{checked:rows.length,skipped});
  return {checked:rows.length,skipped};
}

function deriveSourceEditorialFallback(post) {
  const raw=String(post?.text||"").replace(/\r/g,"").trim();
  const lines=raw.split("\n").map(line=>stripHtml(line).replace(/\s+/g," ").trim()).filter(Boolean);
  let titleRaw="",summary="";
  const titleIndex=lines.findIndex(line=>{
    const clean=line.replace(/^[^\p{L}\p{N}]+/u,"").trim();
    return clean.length>=18&&!/^https?:\/\//i.test(clean);
  });
  if(titleIndex>=0) {
    titleRaw=lines[titleIndex];
    const remainder=lines.filter((line,index)=>index!==titleIndex).join(" ").trim();
    summary=remainder.startsWith(titleRaw)?remainder.slice(titleRaw.length).trim():remainder;
  } else {
    titleRaw=lines[0]||"";
    summary=lines.slice(1).join(" ").trim();
  }
  if(summary.length<65&&raw.length>=150) {
    const sentences=(raw.match(/[^.!?]+(?:[.!?]+|$)/g)||[]).map(part=>part.trim()).filter(Boolean);
    if(sentences.length>=2) {
      const first=sentences[0].replace(/^[^\p{L}\p{N}]+/u,"").trim();
      const rest=sentences.slice(1).join(" ").trim();
      if(first.length>=18&&first.length<=190&&rest.length>=65) {
        titleRaw=first;
        summary=rest;
      }
    }
  }
  const headlineText=String(titleRaw||"").replace(/^[^\p{L}\p{N}]+/u,"").replace(/\s+/g," ").trim();
  const headline=headlineText.length<=140?headlineText:headlineText.slice(0,141).replace(/\s+\S*$/,"").trim()+"…";
  return {headline,summary:String(summary||"").replace(/\s+/g," ").trim().slice(0,560)};
}
function removeRepeatedLeadHeadline(summary,headline) {
  let value=String(summary||"").trim();
  const title=String(headline||"").trim();
  if(!value||!title) return value;
  const first=value.slice(0,title.length);
  if(first.toLocaleLowerCase("ru-RU")===title.toLocaleLowerCase("ru-RU")) {
    value=value.slice(title.length).replace(/^\s*[:;,.—–-]*\s*/,"").trim();
  }
  return value;
}
function isPlaceholderEditorialHeadline(value) {
  const text=String(value||"").replace(/\s+/g," ").trim();
  return text.length<18||/^(?:новостное сообщение|новость|без заголовка|news update|untitled|headline)$/i.test(text);
}
function sourceFallbackIsRussian(value) {
  const letters=String(value||"").match(/\p{L}/gu)||[];
  const cyrillic=String(value||"").match(/\p{Script=Cyrillic}/gu)||[];
  return letters.length>=50&&cyrillic.length/Math.max(1,letters.length)>=0.58;
}
async function analyzeBatch(apiKey,config,provider="openrouter",modelOverride=null) {
  const model=provider==="kyrune"?(modelOverride||"kyrune-mini-1.0-free"):(config.model||DEFAULT_MODEL);
  const quotaProvider=provider==="kyrune"?kyruneQuotaBucket(model):provider;
  const startedAt=Date.now();
  const quota=await getQuota(quotaProvider);
  const providerLimit=quotaProvider==="kyrune"?KYRUNE_POOL_DAILY_LIMIT:quotaProvider==="kyrune_base"?KYRUNE_BASE_MODEL_DAILY_LIMIT:OPENROUTER_DAILY_LIMIT;
  if (quota.used>=providerLimit) {log("ai_provider_quota_reached",{provider,quotaProvider,model,used:quota.used,limit:providerLimit});return {analyzed:0,quota:quota.used,provider,model,reason:"daily_limit"};}
  const batchLimit=provider==="kyrune"?KYRUNE_AI_BATCH:MAX_AI_BATCH;
  await pruneRecentDuplicates();
  const posts=await query("SELECT id,source,source_title,text,posted_at,url,media_url,video_url,video_urls,telegraph_url,telegraph_image_url FROM public.news_posts WHERE status='new' ORDER BY posted_at DESC,id DESC LIMIT "+batchLimit);
  if (!posts.length) return {analyzed:0,quota:quota.used,provider};
  const enrichedPosts=await Promise.all(posts.map(async post=>{
    const withRia=await enrichRiaArticle(post);
    return enrichTelegraphArticle(withRia);
  }));
  for(let i=0;i<posts.length;i++) {
    const before=posts[i],after=enrichedPosts[i];
    if(String(before.text||"")!==String(after.text||"")||String(before.media_url||"")!==String(after.media_url||"")||String(before.video_url||"")!==String(after.video_url||"")||JSON.stringify(normalizeVideoUrlList(before.video_urls,before.video_url,before.telegraph_url||before.url))!==JSON.stringify(normalizeVideoUrlList(after.video_urls,after.video_url,after.telegraph_url||after.url))||String(before.telegraph_url||"")!==String(after.telegraph_url||"")||String(before.telegraph_image_url||"")!==String(after.telegraph_image_url||"")) {
      await query("UPDATE public.news_posts SET text=$2,media_url=$3,video_url=$4,video_urls=$5::jsonb,telegraph_url=$6,telegraph_image_url=$7 WHERE id=$1",[before.id,String(after.text||""),after.media_url||null,after.video_url||null,JSON.stringify(normalizeVideoUrlList(after.video_urls,after.video_url,after.telegraph_url||after.url)),after.telegraph_url||null,after.telegraph_image_url||null]);
    }
  }
  const textLimit=provider==="kyrune"?2600:5000;
  const safePosts=enrichedPosts.map(p=>({...p,id:Number(p.id),text:String(p.text||"").slice(0,textLimit)}));
  // Reserve quota before calling the provider: failed, timed-out, and malformed replies also consume provider quota.
  await setQuota(quota.key,quota.used+1);
  await setRuntime("last_ai_request_at",new Date().toISOString());
  const messages=[
    {role:"system",content:"Ты аккуратный аналитик новостей. Никаких выдуманных фактов. Ответ строго JSON."},
    {role:"user",content:analysisPrompt(safePosts)},
  ];
  const content=provider==="kyrune"
    ? await kyrunePoolChat(messages,model)
    : await openRouterChat(apiKey,model,messages,9000);
  let result;
  try {
    result=normalizeAiResult(content,safePosts,true);
  } catch(parseError) {
    if(provider!=="kyrune") throw parseError;
    const retryQuota=await getQuota(quotaProvider);
    if(retryQuota.used>=providerLimit) throw parseError;
    log("kyrune_invalid_output_retry",{error:String(parseError.message||parseError).slice(0,180),responsePreview:String(content||"").slice(0,180)});
    await setQuota(retryQuota.key,retryQuota.used+1);
    const retryMessages=[
      ...messages,
      {role:"user",content:"Предыдущий ответ не прошёл проверку структуры: "+String(parseError.message||parseError).slice(0,180)+". Исправь его. Верни только один валидный JSON-объект с единственным верхнеуровневым ключом items и массивом объектов. Для каждого входного id верни ровно один объект со всеми полями схемы: id, is_news, importance, urgency, topic, regions, headline, summary, why_it_matters, certainty, claims, uncertainties, corroborating_sources, duplicate_of, should_publish, event_title, event_type, event_action, event_place, event_date, event_entities (people, organizations, locations, objects), event_confidence, classification_confidence, editorial_confidence, source_type, claim_status, source_attribution, is_test_content. event_title, event_type, event_action, source_type, claim_status и source_attribution обязательны, если публикация остаётся should_publish=true. Не пропускай id. Только JSON, без Markdown, пояснений и текста до или после него."}
    ];
    const retryContent=await kyrunePoolChat(retryMessages,model);
    result=normalizeAiResult(retryContent,safePosts,true);
    log("kyrune_output_retry_succeeded",{responseLength:String(retryContent||"").length,itemCount:result.items.length});
  }
  let missingPosts=safePosts.filter(post=>!result.items.some(item=>Number(item.id)===Number(post.id)));
  if(missingPosts.length) {
    const retryQuota=await getQuota(quotaProvider);
    if(retryQuota.used<providerLimit) {
      try {
        await setQuota(retryQuota.key,retryQuota.used+1);
        await setRuntime("last_ai_request_at",new Date().toISOString());
        const repairMessages=[
          {role:"system",content:"Ты аккуратный аналитик новостей. Никаких выдуманных фактов. Ответ строго JSON."},
          {role:"user",content:analysisPrompt(missingPosts)+"\n\nПРЕДЫДУЩИЙ ОТВЕТ ПРОПУСТИЛ ЧАСТЬ МАТЕРИАЛОВ. Обработай ТОЛЬКО перечисленные выше id. Для каждого id верни ровно один полноценный объект в items. Не повторяй уже обработанные id. Не пропускай ни одного id. Верни только JSON."}
        ];
        const retryContent=provider==="kyrune"
          ? await kyrunePoolChat(repairMessages,model)
          : await openRouterChat(apiKey,model,repairMessages,6000);
        const repaired=normalizeAiResult(retryContent,missingPosts,true);
        const existingIds=new Set(result.items.map(item=>Number(item.id)));
        result={...result,items:[...result.items,...repaired.items.filter(item=>!existingIds.has(Number(item.id)))]};
        missingPosts=safePosts.filter(post=>!result.items.some(item=>Number(item.id)===Number(post.id)));
        log("ai_partial_batch_repaired",{provider,model,repaired:repaired.items.length,stillMissing:missingPosts.map(post=>Number(post.id))});
      } catch(repairError) {
        log("ai_partial_batch_repair_failed",{provider,model,missingIds:missingPosts.map(post=>Number(post.id)),error:String(repairError.message||repairError).slice(0,220)});
      }
    } else {
      log("ai_partial_batch_repair_skipped_quota",{provider,model,missingIds:missingPosts.map(post=>Number(post.id)),used:retryQuota.used,limit:providerLimit});
    }
  }
  const languageIssues=result.items.filter(isNonRussianEditorialItem);
  if(languageIssues.length) {
    const latestQuota=await getQuota(quotaProvider);
    if(latestQuota.used<providerLimit) {
      await setQuota(latestQuota.key,latestQuota.used+1);
      const correctionMessages=[
        ...messages,
        {role:"assistant",content:JSON.stringify(result)},
        {role:"user",content:"Исправь язык публикации. В перечисленных выше объектах items переведи на естественный русский язык все редакционные текстовые поля: headline, summary, why_it_matters, topic, regions, claims, uncertainties, source_attribution, event_title, event_type, event_action и event_place. Удали случайные иероглифы и не оставляй необъяснённые фрагменты на другом языке; имена и бренды передай по-русски. Сохрани смысл и все факты. Не меняй id, is_news, importance, urgency, certainty, corroborating_sources, duplicate_of, should_publish, is_test_content, image_search_queries, source_type, claim_status, event_title, event_type, event_action, event_place, event_date, event_entities, event_confidence, classification_confidence и editorial_confidence. Верни полный JSON-объект со всеми исходными id, только JSON без Markdown и пояснений."}
      ];
      try {
        const correctedContent=provider==="kyrune"
          ? await kyrunePoolChat(correctionMessages,model)
          : await openRouterChat(apiKey,model,correctionMessages,9000);
        const correctedResult=normalizeAiResult(correctedContent,safePosts,true);
        const correctedById=new Map(correctedResult.items.map(item=>[Number(item.id),item]));
        result={...result,items:result.items.map(item=>{
          const corrected=correctedById.get(Number(item.id));
          return corrected?{...item,...corrected,
            event_title:corrected.event_title||item.event_title,
            event_type:corrected.event_type||item.event_type,
            event_action:corrected.event_action||item.event_action,
            event_place:corrected.event_place||item.event_place,
            event_date:corrected.event_date||item.event_date,
            event_entities:corrected.event_entities||item.event_entities,
            event_confidence:corrected.event_confidence??item.event_confidence,
            classification_confidence:corrected.classification_confidence??item.classification_confidence,
            editorial_confidence:corrected.editorial_confidence??item.editorial_confidence
          }:item;
        })};
        log("ai_russian_language_retry_completed",{provider,requested:languageIssues.length});
      } catch(languageError) {
        log("ai_russian_language_retry_failed",{provider,error:String(languageError.message||languageError).slice(0,200)});
      }
    } else {
      log("ai_russian_language_retry_skipped_quota",{provider,requested:languageIssues.length,used:latestQuota.used,limit:providerLimit});
    }
  }
  // Low-confidence stories receive one independent second-model review before the final publication gate.
  let secondaryReview={attempted:0,accepted:0,model:null};
  if(provider==="kyrune") {
    const currentById=new Map(result.items.map(item=>[Number(item.id),item]));
    const fallbackByCertainty=item=>String(item?.certainty||"").toLowerCase()==="high"?0.86:
      String(item?.certainty||"").toLowerCase()==="medium"?0.68:0.38;
    const uncertain=safePosts.filter(post=>{
      const item=currentById.get(Number(post.id))||{};
      const complete=hasStructuredEventData(item);
      const sourceComplete=hasEditorialSourceAssessment(item);
      return !complete||!sourceComplete||Math.min(
        confidenceValue(item.event_confidence,fallbackByCertainty(item)),
        confidenceValue(item.classification_confidence,fallbackByCertainty(item)),
        confidenceValue(item.editorial_confidence,fallbackByCertainty(item))
      )<0.55;
    }).slice(0,4);
    if(uncertain.length) {
      const verifier=kyruneModelOrder("event_verification",model).find(candidate=>candidate!==model);
      const reviewQuotaType=kyruneQuotaBucket(verifier);
      const reviewQuota=await getQuota(reviewQuotaType);
      const reviewLimit=reviewQuotaType==="kyrune"?KYRUNE_POOL_DAILY_LIMIT:KYRUNE_BASE_MODEL_DAILY_LIMIT;
      if(verifier&&reviewQuota.used<reviewLimit) {
        const ids=new Set(uncertain.map(post=>Number(post.id)));
        const preliminary=result.items.filter(item=>ids.has(Number(item.id)));
        const reviewMessages=[
          {role:"system",content:"Ты независимый выпускающий редактор и проверяющий событий. Не доверяй автоматически первому анализу. Сверяй все выводы только с исходным текстом. Если данных недостаточно, снижай уверенность и запрещай публикацию. Верни строго JSON."},
          {role:"user",content:analysisPrompt(uncertain)},
          {role:"assistant",content:JSON.stringify({items:preliminary})},
          {role:"user",content:"Проведи независимую повторную проверку каждого материала. Проверь главное событие, участников, организацию, географию, дату, действие, source_type, claim_status и source_attribution. Установи, есть ли в исходнике первоисточник, официальное заявление или только скриншот/перепост. Найди противоречия и ошибки в первом анализе. Не соглашайся с ним без проверки. Верни для каждого id полный объект по исходной схеме, включая event_title, event_type, event_action, event_place, event_date, event_entities, event_confidence, classification_confidence, editorial_confidence, source_type, claim_status, source_attribution и is_test_content. Для атрибутированных утверждений проверь, что автор заявления назван в headline/summary. Повышай уверенность только при прямой опоре на исходный текст. Если событие неоднозначно, первоисточник не найден или фактов недостаточно, выставь should_publish=false и certainty=low. Только JSON."}
        ];
        try {
          await setQuota(reviewQuota.key,reviewQuota.used+1);
          const reviewContent=await kyrunePoolChat(reviewMessages,verifier);
          const reviewResult=normalizeAiResult(reviewContent,uncertain);
          const reviewedById=new Map(reviewResult.items.map(item=>[Number(item.id),item]));
          const merged=result.items.map(original=>{
            const reviewed=reviewedById.get(Number(original.id));
            if(!reviewed)return original;
            const score=item=>{
              const complete=hasStructuredEventData(item);
              const sourceComplete=hasEditorialSourceAssessment(item);
              return (
                confidenceValue(item.event_confidence,fallbackByCertainty(item))+
                confidenceValue(item.classification_confidence,fallbackByCertainty(item))+
                confidenceValue(item.editorial_confidence,fallbackByCertainty(item))
              )/3+(complete?0.25:-0.25)+(sourceComplete?0.3:-0.3);
            };
            const improved=score(reviewed)>=score(original)+0.04;
            if(improved)secondaryReview.accepted++;
            return improved?reviewed:original;
          });
          result={...result,items:merged};
          secondaryReview={...secondaryReview,attempted:uncertain.length,model:verifier};
          log("ai_secondary_event_review_completed",{provider,model:verifier,attempted:uncertain.length,accepted:secondaryReview.accepted});
        } catch(reviewError) {
          secondaryReview={...secondaryReview,attempted:uncertain.length,model:verifier,error:String(reviewError.message||reviewError).slice(0,180)};
          log("ai_secondary_event_review_failed",{provider,model:verifier,attempted:uncertain.length,error:String(reviewError.message||reviewError).slice(0,180)});
        }
      } else {
        secondaryReview={attempted:uncertain.length,model:verifier||null,skipped:"no_alternate_model_quota"};
        log("ai_secondary_event_review_skipped",{attempted:uncertain.length,verifier:verifier||null,quotaType:reviewQuotaType,used:reviewQuota.used,limit:reviewLimit});
      }
    }
  }
  await recordPipelineMetric("secondary_event_review",{provider,model:secondaryReview.model,details:secondaryReview});
  let analyzed=0;
  const byId=new Map(result.items.map(item=>[Number(item.id),item]));
  let confidenceTotal=0;
  for (const post of safePosts) {
    const item=byId.get(post.id); if (!item) continue;
    const importance=Math.max(0,Math.min(10,Math.round(Number(item.importance)||0)));
    const sourceFallback=deriveSourceEditorialFallback(post);
    const rawLanguageRejected=isNonRussianEditorialItem(item);
    const sourceFallbackText=sourceFallback.headline+" "+sourceFallback.summary;
    const sourceIsRussian=sourceFallbackIsRussian(sourceFallbackText)&&!containsCjkContamination(sourceFallbackText);
    const languageFallback=rawLanguageRejected&&sourceIsRussian&&sourceFallback.headline.length>=18&&sourceFallback.summary.length>=65;
    const languageRejected=rawLanguageRejected&&!languageFallback;
    const isNews=item.is_news===true&&item.should_publish!==false&&!languageRejected;
    const regions=languageFallback?"":(Array.isArray(item.regions)?item.regions.map(String).slice(0,8).join(", "):"");
    const modelHeadline=String(item.headline||"").trim();
    const headlineFallback=languageFallback||isPlaceholderEditorialHeadline(modelHeadline);
    const editorialHeadline=(headlineFallback?sourceFallback.headline:modelHeadline).slice(0,400);
    const modelSummary=languageFallback?"":removeRepeatedLeadHeadline(item.summary,sourceFallback.headline);
    const summaryFallback=languageFallback||!modelSummary||modelSummary.length<80;
    const editorialSummary=(summaryFallback?sourceFallback.summary:modelSummary).slice(0,560);
    const headlineMissing=isPlaceholderEditorialHeadline(editorialHeadline);
    const summaryWeak=editorialSummary.length<80;
    const headlineEcho=repeatsSourceHeadline(sourceFallback.headline,editorialSummary);
    const insufficientRiaSource=post.source==="rian_ru"&&!hasSubstantiveRiaBody(post.text);
    const certainty=["high","medium","low"].includes(String(item.certainty))?String(item.certainty):"low";
    const fallbackConfidence=certainty==="high"?0.86:certainty==="medium"?0.68:0.38;
    const sourceType=RBN_SOURCE_TYPES.has(String(item.source_type||""))?String(item.source_type):"unknown";
    const claimStatus=RBN_CLAIM_STATUSES.has(String(item.claim_status||""))?String(item.claim_status):"unclear";
    const sourceAttribution=String(item.source_attribution||"").replace(/\s+/g," ").trim().slice(0,180);
    const sourceAssessmentComplete=hasEditorialSourceAssessment(item);
    const testContent=item.is_test_content===true||isAdministrativeTestContent(String(post.source_title||"")+" "+String(post.text||""));
    const claimAttributionMissing=claimStatus==="attributed_claim"&&
      (!sourceAttribution||!hasAttributionMarker(editorialHeadline+" "+editorialSummary));
    const unverifiedClaim=claimStatus==="single_source_unverified"||claimStatus==="unclear"||
      sourceType==="unknown"||(["social_media","repost_or_screenshot"].includes(sourceType)&&!sourceAttribution);
    const eventCompletion=completeEventStructure(item,editorialHeadline,editorialSummary,regions);
    const eventItem=eventCompletion.item;
    const rawEventEntities=normalizeEventEntities(eventItem.event_entities);
    const hasEventStructure=hasStructuredEventData(eventItem);
    const eventConfidence=hasEventStructure
      ? confidenceValue(item.event_confidence,fallbackConfidence)
      : Math.min(confidenceValue(item.event_confidence,fallbackConfidence),0.42);
    if(eventCompletion.recovered)log("event_structure_completed_from_editorial_fields",{
      postId:Number(post.id),recoveredLocations:eventCompletion.recoveredLocations,
      eventConfidenceProvided:item.event_confidence!==undefined&&item.event_confidence!==null&&item.event_confidence!=="",
      hasEventStructure,eventConfidence
    });
    const classificationConfidence=confidenceValue(item.classification_confidence,fallbackConfidence);
    const editorialConfidence=confidenceValue(item.editorial_confidence,fallbackConfidence);
    const lowConfidence=!hasEventStructure||!sourceAssessmentComplete||eventConfidence<0.55||classificationConfidence<0.55||editorialConfidence<0.55;
    const editorialRejected=headlineEcho||insufficientRiaSource||languageRejected||headlineMissing||summaryWeak||
      lowConfidence||testContent||unverifiedClaim||claimAttributionMissing;
    const status=editorialRejected||!isNews||importance<Number(config.min_importance||2)?"skipped":
      (String(item.urgency).toLowerCase()==="urgent"&&importance>=Number(config.urgent_importance||9)?"urgent_pending":"queued");
    if(headlineFallback||summaryFallback||languageFallback)log("ai_source_text_fallback_used",{postId:post.id,headlineFallback,summaryFallback,languageFallback,headlineLength:editorialHeadline.length,summaryLength:editorialSummary.length});
    if(editorialRejected)log("editorial_quality_rejected",{postId:post.id,headlineEcho,insufficientRiaSource,languageRejected,headlineMissing,summaryWeak,lowConfidence,eventConfidence,classificationConfidence,editorialConfidence,sourceType,claimStatus,sourceAssessmentComplete,testContent,unverifiedClaim,claimAttributionMissing,summaryLength:editorialSummary.length});
    const verificationStatus=lowConfidence?"needs_review":Number(item.corroborating_sources)>1?"multi_source":"single_source";
    const eventEntities=rawEventEntities;
    const eventTitle=String(eventItem.event_title||editorialHeadline).trim().slice(0,240);
    const eventType=String(eventItem.event_type||item.topic||"").trim().slice(0,80);
    const eventAction=String(eventItem.event_action||editorialSummary).trim().slice(0,300);
    const eventPlace=String(eventItem.event_place||"").trim().slice(0,180);
    const eventDate=normalizeEventDate(item.event_date);
    const eventOutcome=String(item.event_outcome||item.primary_outcome||"").trim().slice(0,240);
    const eventKey=buildEventFingerprint({
      event_title:eventTitle,event_type:eventType,event_action:eventAction,event_place:eventPlace,event_date:eventDate,
      event_entities:eventEntities,event_confidence:eventConfidence
    });
    const fields={
      topic:normalizeNewsTopic(item.topic,editorialHeadline,editorialSummary,post.text),
      headline:editorialHeadline,summary:editorialSummary,
      why:languageFallback?"":String(item.why_it_matters||"").slice(0,220),
      claims:String(item.claims||"").slice(0,1200),
      uncertainties:String(item.uncertainties||"").slice(0,1200),
      count:Math.max(1,Number(item.corroborating_sources)||1)
    };
    confidenceTotal+=eventConfidence;
    const sharedValues=[
      eventKey,eventTitle,eventType,eventPlace,eventDate,eventAction,eventOutcome,JSON.stringify(eventEntities),
      eventConfidence,classificationConfidence,editorialConfidence,sourceType,claimStatus,sourceAttribution,testContent
    ];
    if(item.duplicate_of) {
      await query(
        "UPDATE public.news_posts SET importance=$2,topic=$3,regions=$4,headline=$5,summary=$6,claims=$7,uncertainties=$8,corroborating_sources=$9,verification_status='duplicate',verification_summary='Повтор события из другого сообщения.',status='skipped',event_key=$10,event_title=$11,event_type=$12,event_place=$13,event_date=$14::date,event_action=$15,event_outcome=$16,event_entities=$17::jsonb,event_confidence=$18,classification_confidence=$19,editorial_confidence=$20,source_type=$21,claim_status=$22,source_attribution=$23,is_test_content=$24 WHERE id=$1",
        [post.id,importance,fields.topic,regions,fields.headline,fields.summary,fields.claims,fields.uncertainties,fields.count,...sharedValues]
      );
    } else {
      await query(
        "UPDATE public.news_posts SET importance=$2,topic=$3,regions=$4,urgency=$5,headline=$6,summary=$7,why_it_matters=$8,certainty=$9,corroborating_sources=$10,claims=$11,uncertainties=$12,verification_status=$13,verification_summary=$14,status=$15,event_key=$16,event_title=$17,event_type=$18,event_place=$19,event_date=$20::date,event_action=$21,event_outcome=$22,event_entities=$23::jsonb,event_confidence=$24,classification_confidence=$25,editorial_confidence=$26,source_type=$27,claim_status=$28,source_attribution=$29,is_test_content=$30 WHERE id=$1",
        [post.id,importance,fields.topic,regions,status==="urgent_pending"?"urgent":"normal",fields.headline,fields.summary,fields.why,certainty,fields.count,fields.claims,fields.uncertainties,verificationStatus,
          testContent?"Обнаружен тестовый, черновой или демонстрационный материал; не публикуется.":unverifiedClaim||claimAttributionMissing?"Происхождение или подтверждение утверждения не установлено; материал требует проверки первичного источника и атрибуции.":lowConfidence?"Уверенность модели ниже порога автоматической публикации; материал сохранён для дополнительной проверки.":
          fields.count>1?"Совпадения найдены в нескольких отслеживаемых каналах; независимость первоисточников автоматически не гарантируется.":"Один отслеживаемый источник; независимая внешняя проверка не выполнена.",status,...sharedValues]
      );
    }
    await query("UPDATE public.news_posts SET image_search_queries=$2::jsonb WHERE id=$1",[post.id,JSON.stringify(normalizeImageSearchQueries(item.image_search_queries))]);
    await recordPipelineMetric("event_analysis",{postId:post.id,provider,model,score:eventConfidence,details:{topic:fields.topic,classificationConfidence,editorialConfidence,eventKey:Boolean(eventKey),status}});
    analyzed++;
  }
  const usedNow=Number((await getQuota(quotaProvider)).used);
  if(provider==="kyrune") await setRuntime("kyrune_last_good_model",model);
  log("ai_batch_processed",{analyzed,quota:usedNow,quotaProvider,provider,model,elapsedMs:Date.now()-startedAt});
  await recordPipelineMetric("ai_batch",{provider,model,elapsedMs:Date.now()-startedAt,score:analyzed?confidenceTotal/analyzed:null,details:{analyzed,batchSize:safePosts.length,quota:usedNow,quotaProvider}});
  return {analyzed,quota:usedNow,provider,model,quotaProvider};
}
async function sendTelegram(botToken,chatId,text,replyToMessageId=null) {
  if(!botToken)throw new Error("Telegram bot token missing");
  if(!chatId)throw new Error("Target channel missing");
  const messageText=String(text);
  if(messageText.length>4096)throw new Error("Telegram text exceeds 4096 characters; refusing to cut the article");
  const payload={chat_id:chatId,text:messageText,parse_mode:"HTML",link_preview_options:{is_disabled:true}};
  if(Number(replyToMessageId)>0)payload.reply_parameters={message_id:Number(replyToMessageId),allow_sending_without_reply:true};
  const response=await fetch("https://api.telegram.org/bot"+botToken+"/sendMessage",{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(payload),signal:AbortSignal.timeout(30000)
  });
  const data=await response.json();
  if(!response.ok||!data.ok)throw new Error("Telegram sendMessage failed: "+String(data.description||response.status).slice(0,200));
  return data.result;
}
async function sendTelegramLong(botToken,chatId,text,replyToMessageId=null) {
  const source=String(text||"");
  if(source.length<=3900)return sendTelegram(botToken,chatId,source,replyToMessageId);
  const lines=source.split("\n"),chunks=[];
  let current="";
  for(const line of lines) {
    if(line.length>3900)throw new Error("A single formatted line exceeds Telegram message limit; refusing to split HTML markup");
    const candidate=current?current+"\n"+line:line;
    if(candidate.length>3900){if(current)chunks.push(current);current=line;}
    else current=candidate;
  }
  if(current)chunks.push(current);
  let reply=replyToMessageId,result=null;
  for(let i=0;i<chunks.length;i++) {
    result=await sendTelegram(botToken,chatId,chunks[i],reply);
    reply=result?.message_id||null;
  }
  log("telegram_long_message_split",{chunks:chunks.length,totalLength:source.length});
  return result;
}
async function telegramMethod(botToken,method,payload) {
  const response=await fetch("https://api.telegram.org/bot"+botToken+"/"+method,{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify(payload),signal:AbortSignal.timeout(30000),
  });
  const data=await response.json().catch(()=>({}));
  if(!response.ok||!data.ok) throw new Error("Telegram "+method+" failed: "+String(data.description||response.status).slice(0,220));
  return data.result;
}
async function pinTelegramMessage(botToken,chatId,messageId) {
  return telegramMethod(botToken,"pinChatMessage",{chat_id:chatId,message_id:Number(messageId),disable_notification:true});
}
async function unpinTelegramMessage(botToken,chatId,messageId) {
  return telegramMethod(botToken,"unpinChatMessage",{chat_id:chatId,message_id:Number(messageId)});
}
function isTelegraphPageUrl(value) {
  try {
    const host=new URL(String(value||"")).hostname.toLowerCase();
    return host==="telegra.ph"||host.endsWith(".telegra.ph")||host==="graph.org"||host.endsWith(".graph.org");
  } catch { return false; }
}
function stripTelegraphLinks(value) {
  return String(value||"")
    .replace(/https?:\/\/(?:www\.)?(?:telegra\.ph|graph\.org)\/[^\s<>"']*/gi,"")
    .replace(/(?:www\.)?(?:telegra\.ph|graph\.org)\/[^\s<>"']*/gi,"")
    .replace(/\s+([,.;!?])/g,"$1").replace(/\s{2,}/g," ").trim();
}
function editorialTopicStyle(topic,headline="",summary="") {
  const normalized=normalizeNewsTopic(topic,headline,summary);
  const icons={
    "Происшествия":"⚠️","Политика":"🏛️","Экономика и бизнес":"📊","Спорт":"🏅",
    "Культура":"🎭","Наука и технологии":"🔬","Транспорт":"🚆","Погода":"🌦️",
    "Образование":"🎓","Здоровье":"🩺","Право и суды":"⚖️","Общество":"👥"
  };
  return {topic:normalized,label:normalized.toLocaleUpperCase("ru-RU"),icon:icons[normalized]||"📰"};
}
function compactEditorialText(value,maxLength) {
  const text=stripTelegraphLinks(value).replace(/\s+/g," ").trim();
  if(text.length<=maxLength) return text;
  const candidate=text.slice(0,maxLength+1);
  const boundary=candidate.lastIndexOf(" ");
  const cut=boundary>=Math.floor(maxLength*0.68)?candidate.slice(0,boundary):text.slice(0,maxLength-1);
  return cut.replace(/[\s,;:—-]+$/,"")+"…";
}
function editorialContextIsDistinct(context,headline,summary) {
  const contextWords=[...new Set(meaningfulWords(context).filter(word=>word.length>3))];
  if(contextWords.length<3) return false;
  const mainWords=new Set(meaningfulWords(headline+" "+summary).filter(word=>word.length>3));
  const overlap=contextWords.filter(word=>mainWords.has(word)).length/contextWords.length;
  return overlap<0.62;
}
function formatEditorialArticle(post,urgent=false) {
  const source=htmlEscape(post.source_title||post.source||"Источник");
  const sourceUrl=String(post.source||"")==="rian_ru"?"https://t.me/rian_ru":(isTelegraphPageUrl(post.url)?"":htmlEscape(post.url||""));
  const headlineText=compactEditorialText(post.headline||"Новость",400);
  const summaryText=compactEditorialText(post.summary||post.text||"",900);
  const contextText=compactEditorialText(post.why_it_matters||"",260);
  const headline=htmlEscape(headlineText);
  const summary=htmlEscape(summaryText);
  const context=htmlEscape(contextText);
  const style=editorialTopicStyle(post.topic,headlineText,summaryText);
  const mainText=(headlineText+" "+summaryText).toLocaleLowerCase("ru-RU");
  const region=compactEditorialText(post.regions||"",75);
  const regionParts=region.split(/[,;|]/).map(part=>part.trim().toLocaleLowerCase("ru-RU")).filter(part=>part.length>2);
  const regionAlreadyNamed=regionParts.some(part=>mainText.includes(part));
  const showRegion=region&&!regionAlreadyNamed;
  const showContext=context&&editorialContextIsDistinct(contextText,headlineText,summaryText);
  const header=urgent
    ? "🚨 <b>RBN · СРОЧНО</b>  /  "+style.icon+" <i>"+htmlEscape(style.label)+"</i>"
    : style.icon+" <b>RBN AGENCY</b>  /  <i>"+htmlEscape(style.label)+"</i>";
  const sourceLine=sourceUrl?"↗ <a href='"+sourceUrl+"'>"+source+"</a>":"↗ "+source;
  const lines=[
    header,
    "<b>"+headline+"</b>",
    summary,
    showContext?"💡 <i>"+context+"</i>":"",
    showRegion?"📍 "+htmlEscape(region):"",
    sourceLine
  ];
  return lines.filter(Boolean).join("\n\n");
}
function formatNews(post,urgent=false) {
  return formatEditorialArticle(post,urgent);
}
function formatSingleMediaArticleCaption(post,urgent=false) {
  const headline=String(post.headline||"Новость").replace(/\s+/g," ").trim();
  const summary=String(post.summary||post.text||"").replace(/\s+/g," ").trim();
  const why=String(post.why_it_matters||"").replace(/\s+/g," ").trim();
  const regions=String(post.regions||"").replace(/\s+/g," ").trim();
  if(headline.length>180||summary.length>320)throw new Error("Editorial media caption is too long; use one complete text-only post");
  const candidate={...post,headline,summary,why_it_matters:why.length<=95?why:"",regions:regions.length<=55?regions:""};
  const caption=formatNews(candidate,urgent);
  if(caption.length>1024)throw new Error("Complete editorial caption exceeds Telegram's media limit; use one complete text-only post");
  return caption;
}

function formatPhotoCaption(post,urgent=false) {
  const source=htmlEscape(post.source_title||post.source||"Источник");
  const headline=htmlEscape(compactEditorialText(post.headline||"Новость",400));
  const style=editorialTopicStyle(post.topic,post.headline||"",post.summary||"");
  const header=urgent?"🚨 <b>RBN · СРОЧНО</b>":"📰 <b>RBN AGENCY</b>";
  return header+"  /  <i>"+htmlEscape(style.label)+"</i>\n\n<b>"+headline+"</b>\n📷 Фото к материалу · "+source+"\n<i>Полный текст в сообщении ниже.</i>";
}


function detectPhotoMime(bytes,header="") {
  if(!(bytes instanceof Uint8Array)||bytes.length<8000) return null;
  if(bytes[0]===0xff&&bytes[1]===0xd8&&bytes[2]===0xff) return "image/jpeg";
  if(bytes.length>8&&bytes[0]===0x89&&bytes[1]===0x50&&bytes[2]===0x4e&&bytes[3]===0x47&&bytes[4]===0x0d&&bytes[5]===0x0a&&bytes[6]===0x1a&&bytes[7]===0x0a) return "image/png";
  const declared=String(header||"").split(";")[0].trim().toLowerCase();
  if(declared==="image/jpeg"||declared==="image/png") return declared;
  return null;
}

function isSafePublicHttpsImageUrl(candidate) {
  try {
    const url=new URL(String(candidate||""));
    if(url.protocol!=="https:"||url.username||url.password) return false;
    const host=url.hostname.toLowerCase().replace(/^\[|\]$/g,"");
    if(!host||host.includes(":")||host==="localhost"||host.endsWith(".localhost")||host.endsWith(".local")||host.endsWith(".internal")) return false;
    if(/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
      const parts=host.split(".").map(Number);
      if(parts.some(n=>n<0||n>255)) return false;
      const [a,b]=parts;
      if(a===0||a===10||a===127||a>=224||
         (a===169&&b===254)||(a===172&&b>=16&&b<=31)||
         (a===192&&b===168)||(a===100&&b>=64&&b<=127)||
         (a===192&&b===0)||(a===198&&(b===18||b===19))||
         (a===203&&b===0)) return false;
      return true;
    }
    return host.includes(".");
  } catch { return false; }
}

async function sendTelegramPhoto(botToken,chatId,photo,caption) {
  let parsed;
  try{parsed=new URL(String(photo||""));}catch{throw new Error("Invalid photo URL");}
  if(!isSafePublicHttpsImageUrl(parsed.toString())) throw new Error("Photo URL must be a public HTTPS image URL");
  let currentUrl=parsed.toString(),response=null;
  for(let hop=0;hop<4;hop++) {
    response=await fetch(currentUrl,{
      headers:{"user-agent":"Mozilla/5.0 (compatible; RBNAgency/2.6; source image fetch)","accept":"image/jpeg,image/png,image/*;q=0.9,*/*;q=0.5"},
      redirect:"manual",
      signal:AbortSignal.timeout(25000)
    });
    if(response.status>=300&&response.status<400) {
      const location=response.headers.get("location");
      if(!location) throw new Error("Photo redirect has no Location header");
      const next=new URL(location,currentUrl).toString();
      if(!isSafePublicHttpsImageUrl(next)) throw new Error("Photo redirected to an unsafe or non-public host");
      currentUrl=next;
      continue;
    }
    break;
  }
  if(!response||response.status>=300&&response.status<400) throw new Error("Photo exceeded the redirect limit");
  if(!response.ok) throw new Error("Source image download HTTP "+response.status);
  const finalUrl=new URL(currentUrl);
  const declared=String(response.headers.get("content-type")||"").toLowerCase();
  const bytes=new Uint8Array(await response.arrayBuffer());
  if(bytes.byteLength>10*1024*1024) throw new Error("Source photo is larger than Telegram's 10 MB photo limit");
  const mime=detectPhotoMime(bytes,declared);
  if(!mime) throw new Error("Source URL did not return a valid JPEG or PNG image (content-type: "+declared.slice(0,60)+")");
  const filename=mime==="image/png"?"rbn-source-photo.png":"rbn-source-photo.jpg";
  log("source_image_downloaded",{host:finalUrl.hostname,bytes:bytes.byteLength,mime});
  return sendTelegramPhotoBytes(botToken,chatId,bytes,caption,mime,filename);
}

async function downloadArticleVideoBytes(videoUrl,articleUrl) {
  const safe=safeArticleVideoUrl(videoUrl,articleUrl,"video/mp4");
  if(!safe)throw new Error("Video URL is not an approved HTTPS MP4 source");
  const response=await fetch(safe,{headers:{"user-agent":"Mozilla/5.0 (compatible; RBNAgency/2.9; source video fetch)","accept":"video/mp4,video/*;q=0.9,*/*;q=0.5"},redirect:"follow",signal:AbortSignal.timeout(35000)});
  if(!response.ok)throw new Error("Source video download HTTP "+response.status);
  const finalUrl=new URL(response.url||safe);
  if(!safeArticleVideoUrl(finalUrl.toString(),articleUrl,"video/mp4"))throw new Error("Video redirected to an unapproved host");
  const declared=String(response.headers.get("content-type")||"").toLowerCase(),bytes=new Uint8Array(await response.arrayBuffer());
  if(bytes.byteLength>50*1024*1024)throw new Error("Source video exceeds Telegram's 50 MB bot upload limit");
  if(bytes.byteLength<12000)throw new Error("Source video is too small to be a valid clip");
  const signature=bytes.length>=12&&String.fromCharCode(...bytes.slice(4,8))==="ftyp";
  if(!declared.includes("video/mp4")&&!signature)throw new Error("Source URL did not return an MP4 video (content-type: "+declared.slice(0,70)+")");
  log("source_video_downloaded",{host:finalUrl.hostname,bytes:bytes.byteLength,mime:declared||"video/mp4"});
  return bytes;
}
async function sendTelegramVideo(botToken,chatId,videoUrl,caption,articleUrl="https://t.me") {
  const bytes=await downloadArticleVideoBytes(videoUrl,articleUrl);
  return sendTelegramVideoBytes(botToken,chatId,bytes,caption);
}
async function sendTelegramVideoMediaGroup(botToken,chatId,items,caption) {
  if(!Array.isArray(items)||items.length<2||items.length>10)throw new Error("Telegram video album must contain 2-10 files");
  if(String(caption||"").length>1024)throw new Error("Video caption exceeds Telegram's 1024-character limit");
  const media=items.map((item,index)=>{
    const entry={type:"video",media:"attach://video"+index,supports_streaming:true};
    if(index===0&&caption){entry.caption=String(caption);entry.parse_mode="HTML";}
    return entry;
  });
  const endpoint="https://api.telegram.org/bot"+botToken+"/sendMediaGroup";
  for(let attempt=1;attempt<=3;attempt++) {
    const form=new FormData();
    form.set("chat_id",String(chatId));
    form.set("media",JSON.stringify(media));
    items.forEach((item,index)=>form.set("video"+index,new Blob([item.bytes],{type:"video/mp4"}),"rbn-source-video-"+(item.index+1)+".mp4"));
    let response,data={};
    try {response=await fetch(endpoint,{method:"POST",body:form,signal:AbortSignal.timeout(120000)});data=await response.json().catch(()=>({}));}
    catch(error) {
      if(attempt>=3)throw new Error("Telegram sendMediaGroup network error after 3 attempts: "+String(error.message||error).slice(0,160));
      log("telegram_video_album_retry",{attempt,error:String(error.message||error).slice(0,140)});
      await new Promise(resolve=>setTimeout(resolve,1200*attempt));continue;
    }
    if(response.ok&&data.ok&&Array.isArray(data.result))return data.result;
    const description=String(data.description||response.status),retryable=response.status===429||response.status>=500||/temporar|timeout|fetch failed|bad gateway/i.test(description);
    if(!retryable||attempt>=3)throw new Error("Telegram sendMediaGroup failed: "+description.slice(0,180));
    const retryAfter=Number(data?.parameters?.retry_after)||0;
    log("telegram_video_album_retry",{attempt,status:response.status,error:description.slice(0,140)});
    await new Promise(resolve=>setTimeout(resolve,retryAfter>0?Math.min(7000,retryAfter*1000):1200*attempt));
  }
  throw new Error("Telegram sendMediaGroup failed after retries");
}
async function sendTelegramVideoGroup(botToken,chatId,videoUrls,caption,articleUrl="https://t.me") {
  const urls=normalizeVideoUrlList(videoUrls,null,articleUrl);
  if(!urls.length)throw new Error("No valid source videos found");
  if(urls.length>10)throw new Error("A single Telegram article supports at most 10 videos; refusing to split the article into separate albums");
  const messages=[];
  let batch=[],batchBytes=0,firstBatch=true;
  let skipped=0,albumGroups=0;
  const sendBatch=async()=>{
    if(!batch.length)return;
    const batchCaption=firstBatch?caption:"";
    let sent;
    if(batch.length===1)sent=[await sendTelegramVideoBytes(botToken,chatId,batch[0].bytes,batchCaption)];
    else {
      try {sent=await sendTelegramVideoMediaGroup(botToken,chatId,batch,batchCaption);albumGroups++;}
      catch(albumError) {
        log("telegram_video_album_rejected",{count:batch.length,error:String(albumError.message||albumError).slice(0,180),action:"use_single_article_fallback"});
        throw albumError;
      }
    }
    messages.push(...sent);
    firstBatch=false;batch=[];batchBytes=0;
  };
  for(let index=0;index<urls.length;index++) {
    let bytes;
    try {bytes=await downloadArticleVideoBytes(urls[index],articleUrl);}
    catch(error){skipped++;log("source_video_skipped",{index,error:String(error.message||error).slice(0,160)});continue;}
    if(batchBytes+bytes.byteLength>150*1024*1024)throw new Error("Video album exceeds the 150 MB article media budget; refusing to split into separate posts");
    batch.push({bytes,index});
    batchBytes+=bytes.byteLength;
  }
  await sendBatch();
  if(!messages.length)throw new Error("No source videos could be downloaded and published");
  log("source_videos_published",{requested:urls.length,videoCount:messages.length,skipped,albumGroups});
  return messages;
}
async function sendTelegramVideoBytes(botToken,chatId,bytes,caption) {
  if(!(bytes instanceof Uint8Array)||bytes.byteLength<12000||bytes.byteLength>50*1024*1024)throw new Error("Video payload is invalid or too large");
  if(String(caption||"").length>1024)throw new Error("Video caption exceeds Telegram's 1024-character limit; refusing to cut it");
  const endpoint="https://api.telegram.org/bot"+botToken+"/sendVideo";
  for(let attempt=1;attempt<=3;attempt++){
    const form=new FormData();form.set("chat_id",String(chatId));form.set("caption",String(caption||""));form.set("parse_mode","HTML");form.set("supports_streaming","true");
    form.set("video",new Blob([bytes],{type:"video/mp4"}),"rbn-source-video.mp4");
    let response,data={};
    try{response=await fetch(endpoint,{method:"POST",body:form,signal:AbortSignal.timeout(70000)});data=await response.json().catch(()=>({}));}
    catch(error){if(attempt>=3)throw new Error("Telegram sendVideo network error after 3 attempts: "+String(error.message||error).slice(0,160));log("telegram_video_upload_retry",{attempt,error:String(error.message||error).slice(0,140)});await new Promise(resolve=>setTimeout(resolve,900*attempt));continue;}
    if(response.ok&&data.ok)return data.result;
    const description=String(data.description||response.status),retryable=response.status===429||response.status>=500||/temporar|timeout|fetch failed|bad gateway/i.test(description);
    if(!retryable||attempt>=3)throw new Error("Telegram sendVideo upload failed: "+description.slice(0,180));
    const retryAfter=Number(data?.parameters?.retry_after)||0;log("telegram_video_upload_retry",{attempt,status:response.status,error:description.slice(0,140)});
    await new Promise(resolve=>setTimeout(resolve,retryAfter>0?Math.min(5000,retryAfter*1000):900*attempt));
  }
  throw new Error("Telegram sendVideo upload failed after retries");
}

async function sendTelegramPhotoBytes(botToken,chatId,bytes,caption,mimeType="image/jpeg",filename="rbn-photo.jpg") {
  if(String(caption||"").length>1024)throw new Error("Photo caption exceeds Telegram's 1024-character limit; refusing to cut it");
  const mime=detectPhotoMime(bytes,mimeType);
  if(!mime||bytes.byteLength>10*1024*1024) throw new Error("Image payload is invalid or too large");
  const ext=mime==="image/png"?"png":"jpg";
  const safeName=/^[a-z0-9._-]{1,80}$/i.test(filename)?filename:"rbn-photo."+ext;
  const endpoint="https://api.telegram.org/bot"+botToken+"/sendPhoto";
  for(let attempt=1;attempt<=3;attempt++) {
    const form=new FormData();
    form.set("chat_id",String(chatId));
    form.set("caption",String(caption||""));
    form.set("parse_mode","HTML");
    form.set("photo",new Blob([bytes],{type:mime}),safeName);
    let response,data={};
    try {
      response=await fetch(endpoint,{method:"POST",body:form,signal:AbortSignal.timeout(45000)});
      data=await response.json().catch(()=>({}));
    } catch(error) {
      if(attempt>=3) throw new Error("Telegram sendPhoto network error after 3 attempts: "+String(error.message||error).slice(0,160));
      log("telegram_photo_upload_retry",{attempt,error:String(error.message||error).slice(0,140)});
      await new Promise(resolve=>setTimeout(resolve,700*attempt));
      continue;
    }
    if(response.ok&&data.ok) return data.result;
    const description=String(data.description||response.status);
    const retryable=response.status===429||response.status>=500||/temporar|timeout|fetch failed|bad gateway/i.test(description);
    if(!retryable||attempt>=3) throw new Error("Telegram sendPhoto upload failed: "+description.slice(0,180));
    const retryAfter=Number(data?.parameters?.retry_after)||0;
    log("telegram_photo_upload_retry",{attempt,status:response.status,error:description.slice(0,140)});
    await new Promise(resolve=>setTimeout(resolve,retryAfter>0?Math.min(5000,retryAfter*1000):700*attempt));
  }
  throw new Error("Telegram sendPhoto upload failed after retries");
}
function buildNewsImagePrompt(post) {
  const styles=[
    "cinematic documentary-style editorial scene, wide environmental framing, natural directional light, layered depth, restrained color grading",
    "premium 3D editorial miniature diorama, tilt-shift macro photography, tactile materials, dramatic but believable lighting",
    "layered paper-cut collage, bold asymmetrical composition, subtle paper grain, sophisticated print-editorial art direction",
    "architectural editorial illustration, three-quarter isometric perspective, precise geometry, detailed real-world materials",
    "high-end photo-realistic conceptual still life, symbolic objects, close foreground detail, generous negative space",
    "expressive screen-print and linocut editorial artwork, textured ink, strong silhouette, limited but vivid color palette",
    "atmospheric aerial perspective, expansive cinematic composition, weather and light conveying the mood without exaggeration",
    "minimal geometric editorial illustration, large clear shapes, refined texture, unusual crop and strong visual hierarchy",
    "cinematic close-up with shallow depth of field, unexpected camera angle, subtle reflections and natural imperfections",
    "realistic editorial concept art with a human-scale environment, candid visual storytelling, soft ambient light"
  ];
  const hash=createHash("sha256").update(String(post.id)+"|"+String(post.headline||post.text||"")).digest();
  const style=styles[hash[0]%styles.length];
  const subject=String(post.headline||post.topic||"").slice(0,260);
  const context=String(post.summary||post.text||"").replace(/\s+/g," ").slice(0,460);
  const topic=String(post.topic||"").slice(0,100);
  const region=String(post.regions||"").slice(0,100);
  const caution=/войн|военн|арм|удар|обстрел|взрыв|теракт|погиб|ранен|катастроф|пожар|авари|протест|суд|обвин|криминал/i.test(topic+" "+subject);
  const safety=caution
    ? "For conflict, crime, accident or disaster coverage, use a non-graphic symbolic or environmental editorial visualization. Do not invent a specific scene, identifiable victim, perpetrator, casualty, weapon detail or unverified action. No gore, bodies, visible injuries or sensational explosions."
    : "Do not invent people, events, locations or factual details that are absent from the source text.";
  return [
    "Create one original illustration for a serious international news agency article.",
    "News subject: "+subject,
    "Context from the source: "+context,
    topic?"Topic: "+topic:"",
    region?"Region: "+region:"",
    "Visual direction: "+style+".",
    safety,
    "The image must be visually distinct from generic stock photography and from a flat news template. Make the subject immediately readable at phone-screen size. No words, letters, captions, logos, watermarks, borders, UI, charts or fake newspaper text. Do not imitate a known artist or publication brand."
  ].filter(Boolean).join(" ");
}
async function reserveCloudflareImageQuota() {
  const key="cloudflare_images_daily_"+new Date().toISOString().slice(0,10);
  const rows=await query(
    "INSERT INTO public.news_runtime_state(key,value,updated_at) VALUES($1,'1',now()) " +
    "ON CONFLICT(key) DO UPDATE SET value=(CASE WHEN public.news_runtime_state.value ~ '^[0-9]+$' THEN public.news_runtime_state.value::integer ELSE 0 END + 1)::text,updated_at=now() " +
    "WHERE (CASE WHEN public.news_runtime_state.value ~ '^[0-9]+$' THEN public.news_runtime_state.value::integer ELSE 0 END) < $2 " +
    "RETURNING value",
    [key,CLOUDFLARE_IMAGE_DAILY_LIMIT]
  );
  return rows.length?Number(rows[0].value):0;
}
async function generateCloudflareNewsImage(credentials,post) {
  if(!credentials?.cloudflareApiToken||!credentials?.cloudflareAccountId) return null;
  const quota=await reserveCloudflareImageQuota();
  if(!quota) {
    log("cloudflare_image_quota_reached",{limit:CLOUDFLARE_IMAGE_DAILY_LIMIT,postId:Number(post.id)});
    return null;
  }
  const url="https://api.cloudflare.com/client/v4/accounts/"+encodeURIComponent(credentials.cloudflareAccountId)+"/ai/run/"+CLOUDFLARE_IMAGE_MODEL;
  const response=await fetch(url,{
    method:"POST",
    headers:{"authorization":"Bearer "+credentials.cloudflareApiToken,"content-type":"application/json","accept":"application/json"},
    body:JSON.stringify({prompt:buildNewsImagePrompt(post),steps:4}),
    signal:AbortSignal.timeout(90000),
  });
  const contentType=String(response.headers.get("content-type")||"").toLowerCase();
  let bytes=null;
  if(!response.ok) {
    const body=await response.text();
    throw new Error("Cloudflare Workers AI HTTP "+response.status+": "+body.slice(0,260));
  }
  if(contentType.includes("image/")) {
    bytes=new Uint8Array(await response.arrayBuffer());
  } else {
    const data=await response.json().catch(()=>({}));
    if(data?.success===false||data?.errors?.length) throw new Error("Cloudflare Workers AI: "+JSON.stringify(data.errors||data).slice(0,260));
    const encoded=data?.result?.image||data?.image||data?.result?.data?.image;
    if(typeof encoded!=="string"||!encoded) throw new Error("Cloudflare Workers AI returned no image data");
    bytes=Buffer.from(encoded,"base64");
  }
  if(!bytes||bytes.byteLength<8000||bytes.byteLength>10*1024*1024) throw new Error("Cloudflare Workers AI returned an image with an invalid size");
  log("cloudflare_news_image_generated",{postId:Number(post.id),bytes:bytes.byteLength,quota,model:CLOUDFLARE_IMAGE_MODEL});
  return {bytes,quota};
}
function generatedImageCaption(post,urgent=false) {
  return formatPhotoCaption(post,urgent)+"\n🖼️ <i>Иллюстрация создана ИИ</i>";
}
const COMMONS_API="https://commons.wikimedia.org/w/api.php";
const COMMONS_STOPWORDS=new Set([
  "это","как","что","для","при","после","перед","через","около","более","менее","между","также","уже","еще","ещё","только","если","когда","где","который","которая","которые","которое","его","ее","её","они","она","они","этот","эта","эти","этого","этом","быть","будет","были","был","была","есть","нет","может","могут","стали","стал","стала","своей","свой","свои","своего","сегодня","вчера","завтра","сейчас","сообщил","сообщила","сообщили","заявил","заявила","заявили","рассказал","рассказала","отметил","отметила","назвал","назвала","объявил","объявила","принял","приняла","решил","решила","начал","начала","планирует","новый","новая","новое","новые","первый","первая","первые","один","одна","одно","несколько","такой","такая","такие","будут","которых","которому","которой","которым","которыми",
  "the","and","for","with","from","this","that","these","those","into","onto","over","under","after","before","about","have","has","had","will","would","could","should","their","there","they","them","been","being","was","were","are","is","not","but","than","then","when","where","what","which","who","why","how","says","said","saying","announced","reports","report","according","latest","new","more","most","some","many","one","two","first","last","today","yesterday","tomorrow"
]);
function stemImageToken(token) {
  if(/^[а-яё]+$/i.test(token)) return token.replace(/(?:иями|ями|ами|ого|ему|ому|ыми|ими|ая|яя|ое|ее|ые|ие|ых|их|ым|им|ую|юю|ом|ем|ой|ей|а|я|ы|и|е|у|ю|ь)$/iu,"");
  if(/^[a-z]+$/i.test(token)) return token.replace(/(?:ing|ed|es|s)$/i,"");
  return token;
}
function imageSearchTokens(value,limit=16) {
  const tokens=String(value||"").toLowerCase().match(/[a-zа-яё0-9]{3,}/giu)||[];
  const result=[];
  for(const raw of tokens) {
    const token=stemImageToken(raw);
    if(token.length<3||COMMONS_STOPWORDS.has(raw)||COMMONS_STOPWORDS.has(token)||/^\d+$/.test(token)||result.includes(token)) continue;
    result.push(token);
    if(result.length>=limit) break;
  }
  return result;
}
function rawImageNameTokens(value) {
  const tokens=String(value||"").toLowerCase().replace(/ё/g,"е").match(/[a-zа-яё]{3,}/giu)||[];
  return [...new Set(tokens.filter(token=>!COMMONS_STOPWORDS.has(token)))];
}
function eventImageSubjectAnchors(post) {
  const entities=normalizeEventEntities(post?.event_entities);
  const values=[...entities.people,...entities.organizations,...entities.objects];
  if(!values.length) {
    const headline=String(post?.headline||"");
    const latinNames=headline.match(/\b[A-Z][A-Za-z0-9-]{2,}(?:\s+[A-Z][A-Za-z0-9-]{2,}){0,3}\b/g)||[];
    values.push(...latinNames.slice(0,4));
  }
  const generic=new Set([
    "aircraft","airplane","plane","vehicle","ship","vessel","train","building","object","system","machine",
    "military","aviation","airborne","warning","control","air","force","forces","army","navy",
    "самолет","самолёт","авиация","техника","военный","военная","военное","система","объект","машина",
    "транспорт","государство","страна","город","область","регион","граница","район","служба","ведомство"
  ]);
  const anchors=[];
  for(const value of values) {
    for(const token of rawImageNameTokens(value)) {
      if(token.length>=4&&!generic.has(token)&&!anchors.includes(token))anchors.push(token);
    }
  }
  return anchors.slice(0,12);
}

function commonsField(metadata,key) {
  const value=metadata?.[key]?.value??metadata?.[key]??"";
  return stripHtml(String(value).replace(/<br\s*\/?>/gi," ")).replace(/\s+/g," ").trim().slice(0,700);
}
function commonsAllowedLicense(metadata) {
  const name=commonsField(metadata,"LicenseShortName")||commonsField(metadata,"UsageTerms");
  const url=commonsField(metadata,"LicenseUrl");
  const combined=(name+" "+url+" "+commonsField(metadata,"Copyrighted")).toLowerCase();
  if(/non[- ]commercial|\bNC\b|no derivatives|\bND\b|all rights reserved|fair use|nonfree/i.test(combined)) return null;
  const publicDomain=/public domain|public-domain|\bcc0\b|\bpd[-\s]/i.test(combined);
  const creativeCommons=/\bcc[-\s]?by(?:[-\s]?sa)?\b|creativecommons\.org\/licenses\/by(?:-sa)?\//i.test(combined);
  if(!publicDomain||creativeCommons) return null;
  const label=/\bcc0\b/i.test(combined)?"CC0":"PD";
  let licenseUrl=/^https:\/\//i.test(url)?url:"";
  if(!licenseUrl&&publicDomain) licenseUrl=/\bcc0\b/i.test(combined)?"https://creativecommons.org/publicdomain/zero/1.0/":"https://creativecommons.org/publicdomain/mark/1.0/";
  if(!licenseUrl&&creativeCommons) {
    const version=(name.match(/\b(?:[1-4]\.0|2\.5|2\.0|3\.0)\b/)||[])[0];
    if(version) licenseUrl="https://creativecommons.org/licenses/"+(/sa\b/i.test(name)?"by-sa":"by")+"/"+version+"/";
  }
  return {label,url:licenseUrl,requiresAttribution:creativeCommons&&!publicDomain};
}
function commonsCaptureDate(metadata) {
  const raw=commonsField(metadata,"DateTimeOriginal");
  const match=raw.match(/^(\d{4})[:\-](\d{2})[:\-](\d{2})/);
  return match?match[1]+"-"+match[2]+"-"+match[3]:null;
}
function commonsSemanticTokens(value) {
  const text=String(value||"").toLowerCase().replace(/ё/g,"е");
  const rules=[
    [/праздн|нерабоч|выходн|каникул|новогод|holiday|christmas|new year/,"holiday holidays public holiday calendar New Year Christmas celebration festive winter"],
    [/лжемед|фальшив.*мед|поддельн.*скор|мошен|аферш|обман/,"fraud scam fake ambulance paramedic emergency medical services"],
    [/врач|медик|медици|здравоохран|скорая|фельдшер|больниц|пациент|клиник/,"ambulance paramedic doctor hospital medical emergency services healthcare"],
    [/вакцин|эпидем|вирус|грипп|ковид|инфекц|заболеван/,"public health vaccine disease hospital"],
    [/гололед|ледян|снег|мороз|метел|погод|синоптик/,"ice winter snow weather road freezing"],
    [/наводнен|ливен|ураган|шторм|тайфун|смерч|землетряс|цунами|лавин|снежн.*бур/,"flood storm hurricane earthquake tsunami avalanche"],
    [/пожар|возгоран|горел|дым|лесн.*пожар/,"fire wildfire smoke building firefighters"],
    [/пво|противовоздуш|ракет|дрон|бпла|беспилот|квадрокоптер/,"missile rocket drone unmanned air defense aircraft"],
    [/дтп|авари|дорожн|наезд|сбил.{0,24}(?:пешеход|человек|велосипедист)|(?:столкнов|сбил).{0,30}(?:автомобил|машин|грузовик|автобус|поезд|мотоцикл)|(?:автомобил|машин|грузовик|автобус|поезд|мотоцикл).{0,30}столкнов|поезд|железнодорож|самолет|авиац|метро|аэропорт|паром|корабл|судно/,"traffic accident railway train airplane airport metro ship ferry"],
    [/взрыв|обстрел|удар|ракет|атак|бомбард|войн|военн|фронт|боев/,"military conflict missile strike army"],
    [/протест|митинг|демонстрац|забастов|столкнов.{0,35}(?:сторонник|силовик|участник|митинг|демонстр)|сторонник.{0,35}силовик|силовик.{0,35}сторонник|схватк|стычк/,"protest demonstration clash riot police crowd security forces"],
    [/выбор|голосован|избирател/,"election ballot voting campaign"],
    [/саммит|переговор|дипломат|встреч.*лидер|внешн.*политик/,"summit diplomacy leaders meeting foreign policy"],
    [/санкц|пошлин|тариф|торгов.*огранич/,"economic sanctions trade tariffs"],
    [/закон|законопроект|реформ|регуляц|постановлен|указ|запрет|разрешен/,"law legislation policy reform regulation"],
    [/премьер|министр|президент|губернатор|чиновник|правительств|кабинет министров/,"president prime minister minister government official parliament"],
    [/парт|оппозици|коалиц|парламент|депутат/,"political party parliament opposition"],
    [/суд|обвин|прокурат|следств|приговор|арест|полици|подозреваем/,"court trial judge police arrest crime"],
    [/краж|грабеж|убийств|мошеннич|преступлен|уголовн|криминал/,"crime police investigation"],
    [/хакер|троян|вирус|уязвим|кибер|сбой|мессенджер|приложен|утечк.*данных/,"cybersecurity hacker data breach computer smartphone"],
    [/искусственн.*интеллект|нейросет|машинн.*обучен|ии\b|ai\b/,"artificial intelligence AI machine learning computer"],
    [/футбол|хоккей|баскетбол|теннис|матч|(?:^|[^а-яё])спорт(?:смен|ив|а|е|у|ом|ы)?(?=$|[^а-яё])|гол|клуб|команд|турнир|чемпионат/,"football soccer hockey basketball tennis sport stadium tournament"],
    [/школ|университет|студент|ученик|образован|экзамен/,"school university students education classroom"],
    [/(?:^|[^а-яё])(?:строитель[а-яё]*|здани[а-яё]*|дом(?:а|у|ом|е|ов|ам|ами|ах)?|недвижим[а-яё]*|архитектур[а-яё]*|инфраструктур[а-яё]*)(?=$|[^а-яё])|\b(?:construction|building|real estate|architecture|infrastructure)\b/,"building construction architecture infrastructure"],
    [/свин|свини|мяс|животновод|скотовод|pig|pork|livestock|meat|poultry|beef/,"pig farming livestock meat processing animal husbandry pork production"],
    [/грузовик|тягач|фур|truck|lorry|heavy vehicle/,"commercial truck freight transport heavy goods vehicle logistics"],
    [/импорт|экспорт|торгов|тамож|контейнер|поставк|логист|фрахт|trade|cargo|freight|import|export/,"international trade cargo containers shipping customs logistics freight"],
    [/экономик|банк|бирж|акци|рубл|евро|доллар|инфляц|рынок|компани|сделк|прибыл|убыток|бюджет/,"economy bank stock exchange finance business company market"],
    [/электроэнерг|электричеств|энергет|нефт|газ|уголь|атомн.*станц|электростанц/,"energy power plant oil gas nuclear energy electricity"],
    [/актер|певиц|певец|музыкант|концерт|фильм|кино|сериал|преми|выставк/,"actor singer musician concert film cinema exhibition"],
    [/миграц|беженц|границ|визов|гражданств/,"migration refugees border immigration passport"],
    [/москв/,"Moscow"],[/петербург|санкт.?петербург/,"Saint Petersburg"],[/брянск/,"Bryansk"],[/запорож/,"Zaporizhzhia"],
    [/париж/,"Paris"],[/берлин/,"Berlin"],[/франц/,"France"],[/герман|фрг|немец/,"Germany"],
    [/чех/,"Czech Republic"],[/эстон/,"Estonia"],[/украин/,"Ukraine"],[/росси/,"Russia"],
    [/америк|сша|соединенн.?штат/,"United States"],[/израил/,"Israel"],[/иран/,"Iran"],
    [/китай|пекин/,"China Beijing"],[/турци|стамбул/,"Turkey Istanbul"],[/япон|токио/,"Japan Tokyo"],
    [/итал|рим|милан/,"Italy Rome Milan"],[/испан|мадрид|барселон/,"Spain Madrid Barcelona"],
    [/британ|лондон|великобритан|англи/,"United Kingdom London"],[/индия|дели/,"India Delhi"],
    [/египет|каир/,"Egypt Cairo"],[/саудов.*арав|эр.?рияд/,"Saudi Arabia Riyadh"],
    [/оаэ|дубай|абу.?даби/,"United Arab Emirates Dubai"],[/канада|торонто|оттава/,"Canada Toronto Ottawa"],
    [/бразил|сан.?паулу/,"Brazil Sao Paulo"],[/австрал|сидней/,"Australia Sydney"],
    [/куб|кубин|havana|cuba/,"Cuba Havana"],[/буркин|уагадугу|burkina|ouagadougou/,"Burkina Faso Ouagadougou"],
    [/коре[яй]|пхеньян|сеул|pyongyang|seoul/,"North Korea Pyongyang South Korea Seoul"],
    [/польш|варшав|poland|warsaw/,"Poland Warsaw"],[/серби|белград|serbia|belgrade/,"Serbia Belgrade"],
    [/нидерланд|амстердам|netherlands|amsterdam/,"Netherlands Amsterdam"],[/бельги|брюссел|belgium|brussels/,"Belgium Brussels"],
    [/швед|стокгольм|sweden|stockholm/,"Sweden Stockholm"],[/норвег|осло|norway|oslo/,"Norway Oslo"],
    [/финлянд|хельсинки|finland|helsinki/,"Finland Helsinki"],[/латви|рига|latvia|riga/,"Latvia Riga"],
    [/литв|вильнюс|lithuania|vilnius/,"Lithuania Vilnius"],[/португал|лиссабон|portugal|lisbon/,"Portugal Lisbon"],
    [/мексик|мехико|mexico|mexico city/,"Mexico Mexico City"],[/аргентин|буэнос.?айрес|argentina/,"Argentina Buenos Aires"],
    [/чили|сантьяго|chile|santiago/,"Chile Santiago"],[/колумби|богот|colombia|bogota/,"Colombia Bogota"],
    [/нигери|абудж|лагос|nigeria|abuja|lagos/,"Nigeria Abuja Lagos"],[/кени|найроб|kenya|nairobi/,"Kenya Nairobi"],
    [/эфиоп|аддис|ethiopia|addis ababa/,"Ethiopia Addis Ababa"],[/пакистан|исламабад|pakistan|islamabad|karachi/,"Pakistan Islamabad Karachi"],
    [/бангладеш|дака|bangladesh|dhaka/,"Bangladesh Dhaka"],[/вьетнам|ханой|хошимин|vietnam|hanoi/,"Vietnam Hanoi Ho Chi Minh"],
    [/таиланд|бангкок|thailand|bangkok/,"Thailand Bangkok"],[/индонез|джакарт|indonesia|jakarta/,"Indonesia Jakarta"],
    [/малайз|куала.?лумпур|malaysia/,"Malaysia Kuala Lumpur"],[/филиппин|манил|philippines|manila/,"Philippines Manila"]
  ];
  const out=[];
  for(const [pattern,terms] of rules) if(pattern.test(text)) {
    for(const token of terms.split(" ")) if(!out.includes(token.toLowerCase())) out.push(token.toLowerCase());
  }
  return out;
}
const IMAGE_GEO_ALIASES=[
  ["cuba",["cuba","cuban","havana","santiago de cuba"]],
  ["burkina faso",["burkina faso","burkina","ouagadougou"]],
  ["russia",["russia","russian","moscow","saint petersburg","st petersburg","novosibirsk","sochi","crimea","sevastopol","москв","росси","крым","севастопол","санкт петербург"]],
  ["ukraine",["ukraine","ukrainian","kyiv","kiev","kharkiv","odessa","odesa","lviv","zaporizhzhia","киев","київ","украин","львов","харьков","одесс","запорож"]],
  ["united states",["united states","usa","washington","new york","los angeles","chicago","miami","houston","san francisco","америк","сша"]],
  ["israel",["israel","israeli","tel aviv","jerusalem","haifa","израил","тель авив","иерусалим"]],
  ["palestine",["palestine","gaza","west bank","ramallah","палестин","газа","рамалла"]],
  ["iran",["iran","iranian","tehran","иран","тегеран"]],
  ["china",["china","chinese","beijing","shanghai","hong kong","guangzhou","китай","пекин","шанхай"]],
  ["france",["france","french","paris","lyon","marseille","франц","париж"]],
  ["germany",["germany","german","berlin","munich","hamburg","герман","берлин","мюнхен"]],
  ["united kingdom",["united kingdom","britain","british","london","manchester","edinburgh","великобритан","лондон"]],
  ["estonia",["estonia","estonian","tallinn","эстон","таллин"]],
  ["turkey",["turkey","turkish","istanbul","ankara","турци","стамбул","анкара"]],
  ["japan",["japan","japanese","tokyo","osaka","япон","токио"]],
  ["italy",["italy","italian","rome","milan","naples","итал","рим","милан"]],
  ["spain",["spain","spanish","madrid","barcelona","испан","мадрид","барселон"]],
  ["india",["india","indian","new delhi","mumbai","индия","дели"]],
  ["egypt",["egypt","cairo","египет","каир"]],
  ["saudi arabia",["saudi arabia","riyadh","jeddah","саудов","рияд"]],
  ["uae",["united arab emirates","uae","dubai","abu dhabi","оаэ","дубай"]],
  ["canada",["canada","toronto","ottawa","montreal","vancouver","канада","торонто"]],
  ["brazil",["brazil","sao paulo","rio de janeiro","бразил","сан паулу"]],
  ["australia",["australia","sydney","canberra","melbourne","австрал","сидней"]],
  ["north korea",["north korea","pyongyang","северная корея","пхеньян"]],
  ["south korea",["south korea","seoul","южная корея","сеул"]],
  ["poland",["poland","warsaw","польш","варшав"]],
  ["serbia",["serbia","belgrade","серби","белград"]],
  ["czech republic",["czech republic","prague","чех","праг"]],
  ["netherlands",["netherlands","amsterdam","нидерланд","амстердам"]],
  ["belgium",["belgium","brussels","бельги","брюссел"]],
  ["sweden",["sweden","stockholm","швед","стокгольм"]],
  ["norway",["norway","oslo","норвег","осло"]],
  ["finland",["finland","helsinki","финлянд","хельсинки"]],
  ["latvia",["latvia","riga","латви","рига"]],
  ["lithuania",["lithuania","vilnius","литв","вильнюс"]],
  ["portugal",["portugal","lisbon","португал","лиссабон"]],
  ["mexico",["mexico","mexico city","мексик","мехико"]],
  ["argentina",["argentina","buenos aires","аргентин","буэнос айрес"]],
  ["chile",["chile","santiago","чили","сантьяго"]],
  ["colombia",["colombia","bogota","колумби","богот"]],
  ["nigeria",["nigeria","abuja","lagos","нигери","абудж","лагос"]],
  ["kenya",["kenya","nairobi","кени","найроб"]],
  ["ethiopia",["ethiopia","addis ababa","эфиоп","аддис"]],
  ["pakistan",["pakistan","islamabad","karachi","пакистан","исламабад"]],
  ["bangladesh",["bangladesh","dhaka","бангладеш","дака"]],
  ["vietnam",["vietnam","hanoi","ho chi minh","вьетнам","ханой"]],
  ["thailand",["thailand","bangkok","таиланд","бангкок"]],
  ["indonesia",["indonesia","jakarta","индонез","джакарт"]],
  ["malaysia",["malaysia","kuala lumpur","малайз","куала лумпур"]],
  ["philippines",["philippines","manila","филиппин","манил"]]
];
function imageGeoCountrySet(value) {
  const expanded=[String(value||""),...commonsSemanticTokens(value)].join(" ").toLowerCase().replace(/ё/g,"е");
  const normalized=" "+expanded.replace(/[^a-zа-яё0-9]+/giu," ")+" ";
  const countries=new Set();
  for(const [country,aliases] of IMAGE_GEO_ALIASES) {
    if(aliases.some(alias=>{
      const token=" "+alias.toLowerCase().replace(/[^a-zа-яё0-9]+/giu," ")+" ";
      return normalized.includes(token);
    }))countries.add(country);
  }
  return countries;
}
function imageHasGeographicConflict(post,candidateText) {
  const entities=normalizeEventEntities(post?.event_entities);
  const regions=Array.isArray(post?.regions)?post.regions.join(" "):String(post?.regions||"");
  const storyLocation=[post?.event_place,regions,...entities.locations].filter(Boolean).join(" ");
  const storyCountries=imageGeoCountrySet(storyLocation);
  if(!storyCountries.size)return false;
  const candidateCountries=imageGeoCountrySet(candidateText);
  return candidateCountries.size>0&&![...candidateCountries].some(country=>storyCountries.has(country));
}
const IMAGE_PERSON_ENTITIES=[
  {key:"macron",pattern:/макрон\w*|macron\b/i,query:"Emmanuel Macron",aliases:["macron","makron"]},
  {key:"aliyev",pattern:/али[её]в\w*|aliyev\b|aliev\b/i,query:"Ilham Aliyev",aliases:["aliyev","aliev"]},
  {key:"putin",pattern:/путин\w*|putin\b/i,query:"Vladimir Putin",aliases:["putin"]},
  {key:"trump",pattern:/трамп\w*|trump\b/i,query:"Donald Trump",aliases:["trump"]},
  {key:"netanyahu",pattern:/нетаньяху|netanyahu\b/i,query:"Benjamin Netanyahu",aliases:["netanyahu","netaniahu"]},
  {key:"zelensky",pattern:/зеленск\w*|zelensky\b|zelenski\b/i,query:"Volodymyr Zelensky",aliases:["zelensky","zelenski"]},
  {key:"zaluzhny",pattern:/залужн\w*|zaluzhny\b/i,query:"Valerii Zaluzhnyi",aliases:["zaluzhny","zaluzhnyi"]},
  {key:"lavrov",pattern:/лавров\w*|lavrov\b/i,query:"Sergey Lavrov",aliases:["lavrov"]},
  {key:"vance",pattern:/вэнс\w*|vance\b/i,query:"JD Vance",aliases:["vance"]},
  {key:"rubio",pattern:/рубио\w*|rubio\b/i,query:"Marco Rubio",aliases:["rubio"]},
  {key:"musk",pattern:/маск\w*|musk\b/i,query:"Elon Musk",aliases:["musk"]},
  {key:"gates",pattern:/гейтс\w*|gates\b/i,query:"Bill Gates",aliases:["gates"]},
  {key:"fico",pattern:/фицо\w*|fico\b/i,query:"Robert Fico",aliases:["fico"]},
  {key:"orban",pattern:/орбан\w*|orban\b/i,query:"Viktor Orban",aliases:["orban"]},
  {key:"erdogan",pattern:/эрдоган\w*|erdogan\b/i,query:"Recep Tayyip Erdogan",aliases:["erdogan"]},
  {key:"lukashenko",pattern:/лукашенк\w*|lukashenko\b/i,query:"Alexander Lukashenko",aliases:["lukashenko"]},
  {key:"ben-gvir",pattern:/бен.?гвир\w*|ben.?gvir\b/i,query:"Itamar Ben-Gvir",aliases:["ben gvir","ben-gvir"]},
  {key:"mironov",pattern:/миронов\w*|mironov\b/i,query:"Sergey Mironov",aliases:["mironov"]},
  {key:"antony",pattern:/антони\w*|antony\b/i,query:"Antony footballer",aliases:["antony"]},
  {key:"trusova",pattern:/трусов\w*|trusova\b/i,query:"Alexandra Trusova",aliases:["trusova"]},
  {key:"safonov",pattern:/сафонов\w*|safonov\b/i,query:"Matvey Safonov",aliases:["safonov"]},
  {key:"dorofeyev",pattern:/дорофеев\w*|dorofeyev\b|dorofeev\b/i,query:"Pavel Dorofeyev",aliases:["dorofeyev","dorofeev"]},
  {key:"kolomuani",pattern:/коло.?муани|kolo.?muani\b/i,query:"Randal Kolo Muani",aliases:["kolo muani","kolomuani"]}
];
function primaryNamedImageSubject(post) {
  const headline=String(post?.headline||"");
  let best=null;
  for(const person of IMAGE_PERSON_ENTITIES) {
    const match=person.pattern.exec(headline);
    if(match&&(!best||match.index<best.index)) best={...person,index:match.index};
  }
  return best;
}
function imageMetadataNamesPerson(value,person) {
  if(!person) return true;
  const normalized=" "+transliterateImageText(String(value||"")).replace(/\s+/g," ")+" ";
  return person.aliases.some(alias=>{
    const needle=" "+transliterateImageText(alias).replace(/\s+/g," ")+" ";
    return needle.length>2&&normalized.includes(needle);
  });
}
function transliterateImageText(value) {
  const map={а:"a",б:"b",в:"v",г:"g",д:"d",е:"e",ё:"yo",ж:"zh",з:"z",и:"i",й:"y",к:"k",л:"l",м:"m",н:"n",о:"o",п:"p",р:"r",с:"s",т:"t",у:"u",ф:"f",х:"kh",ц:"ts",ч:"ch",ш:"sh",щ:"shch",ъ:"",ы:"y",ь:"",э:"e",ю:"yu",я:"ya"};
  return String(value||"").toLowerCase().replace(/[а-яё]/g,letter=>map[letter]??letter).replace(/[^a-z0-9 -]/g," ").replace(/\s+/g," ").trim();
}
function buildExpandedImageQueries(post,limit=8) {
  const headline=String(post.headline||""),topicText=String(post.regions||"");
  const entities=normalizeEventEntities(post.event_entities);
  const entityText=[...entities.people,...entities.organizations,...entities.locations,...entities.objects].join(" ");
  const eventText=[post.event_title,post.event_action,post.event_place,entityText].filter(Boolean).join(" ");
  const secondaryText=String(post.summary||post.text||"");
  const sourceText=headline+" "+eventText+" "+secondaryText+" "+topicText;
  const primarySemanticText=headline+" "+eventText;
  const primarySemantic=commonsSemanticTokens(primarySemanticText);
  const semantic=primarySemantic.length?primarySemantic:commonsSemanticTokens(secondaryText);
  const eventTerms=new Set(["ice","fire","wildfire","firefighters","traffic","accident","train","railway","airplane","airport","metro","ship","ferry","drone","missile","rocket","military","protest","election","ballot","parliament","government","president","minister","summit","diplomacy","sanctions","court","crime","cybersecurity","artificial","football","soccer","hockey","basketball","tennis","earthquake","flood","storm","hurricane","meteor","shower","astronomy","stars","telescope","medical","ambulance","paramedic","doctor","hospital","fraud","scam","construction","school","university","economy","bank","energy","oil","gas","nuclear","actor","singer","concert","film","migration","holiday","holidays","calendar"]);
  const placeTerms=new Set(["moscow","saint","petersburg","bryansk","zaporizhzhia","paris","berlin","france","germany","ukraine","russia","estonia","china","beijing","turkey","istanbul","israel","iran","united","states","japan","tokyo","italy","rome","milan","spain","madrid","barcelona","kingdom","london","india","delhi","egypt","cairo","saudi","arabia","riyadh","emirates","dubai","canada","toronto","ottawa","brazil","australia","sydney"]);
  const events=[...new Set(semantic.filter(token=>eventTerms.has(token)))],places=[...new Set(semantic.filter(token=>placeTerms.has(token)))];
  const concepts=semantic.filter(token=>!eventTerms.has(token)&&!placeTerms.has(token)),person=primaryNamedImageSubject(post);
  const capitalized=[...new Set((headline.match(/[А-ЯЁ][а-яё-]{2,}/g)||[]).map(x=>transliterateImageText(x)))].filter(x=>x.length>2).slice(1,4);
  const latinNames=[...new Set((primarySemanticText.match(/[A-Za-z][A-Za-z0-9-]{2,}/g)||[]).map(x=>x.toLowerCase()))].filter(x=>!COMMONS_STOPWORDS.has(x)).slice(0,4);
  const transliteratedHeadline=transliterateImageText(headline).split(" ").filter(x=>x.length>3&&!COMMONS_STOPWORDS.has(x)).slice(0,5).join(" ");
  const queries=[],add=parts=>{const value=(Array.isArray(parts)?parts:[parts]).filter(Boolean).join(" ").replace(/\s+/g," ").trim();if(value&&value.length>=4&&!queries.includes(value))queries.push(value);};
  for(const q of normalizeImageSearchQueries(post.image_search_queries))add(q);
  for(const q of topicImageFallbackSpec(post).queries.slice(0,3))add(q);
  if(person){add([person.query,"portrait"]);add(person.query);}
  if(events.length&&places.length)add([events[0],places[0]]);
  if(entityText&&events.length)add([entityText.split(" ").slice(0,3).join(" "),events[0],places[0]]);
  if(events.length&&concepts.length)add([events[0],concepts[0],places[0]]);
  if(events.length>1&&places.length)add([events[1],places[0]]);
  if(capitalized.length&&events.length)add([capitalized[0],events[0],places[0]]);
  if(latinNames.length&&events.length)add([latinNames.slice(0,2).join(" "),events[0],places[0]]);
  if(places.length&&concepts.length)add([concepts[0],places[0]]);
  if(post.event_title)add([post.event_title,post.event_place||places[0]]);
  if(post.event_action&&post.event_place)add([post.event_action,post.event_place]);
  if(transliteratedHeadline&&!person)add([transliteratedHeadline,places[0]]);
  if(!queries.length)add(imageSearchTokens(sourceText,7));
  if(queries.length<3)add([...imageSearchTokens(headline,5),...imageSearchTokens(topicText,3)]);
  return queries.slice(0,limit);
}
function imageCandidateScore(post,page,metadata) {
  const headlineTokens=[...new Set([...imageSearchTokens(post.headline||"",12),...commonsSemanticTokens(post.headline||"")])].slice(0,20);
  const entities=normalizeEventEntities(post.event_entities);
  const eventText=[post.event_title,post.event_action,post.event_place,...entities.people,...entities.organizations,...entities.locations,...entities.objects].filter(Boolean).join(" ");
  const eventTokens=[...new Set([...imageSearchTokens(eventText,18),...commonsSemanticTokens(eventText)])].slice(0,22);
  const topicText=String(post.regions||"");
  const topicTokens=[...new Set([...imageSearchTokens(topicText,8),...commonsSemanticTokens(topicText)])].slice(0,12);
  const contextText=String(post.summary||post.text||"");
  const contextTokens=[...new Set([...imageSearchTokens(contextText,10),...commonsSemanticTokens(contextText)])].slice(0,14);
  const core=[...new Set([...headlineTokens,...eventTokens,...contextTokens,...topicTokens])].slice(0,36);
  const description=commonsField(metadata,"ImageDescription"),title=String(page.title||"").replace(/^File:/i,"");
  const categories=(page.categories||[]).map(item=>String(item.title||"").replace(/^Category:/i,"")).join(" ");
  const subjectText=title+" "+description,metaText=subjectText+" "+categories;
  const subjectTokens=new Set([...imageSearchTokens(subjectText,180),...commonsSemanticTokens(subjectText),...rawImageNameTokens(subjectText)]);
  const candidateTokens=new Set([...imageSearchTokens(metaText,180),...commonsSemanticTokens(metaText),...rawImageNameTokens(metaText)]);
  if(imageHasGeographicConflict(post,metaText))return null;
  const matched=core.filter(token=>candidateTokens.has(token)),headlineMatched=headlineTokens.filter(token=>subjectTokens.has(token));
  const eventMatched=eventTokens.filter(token=>subjectTokens.has(token)),anchors=eventImageSubjectAnchors(post);
  const subjectMatched=anchors.filter(token=>candidateTokens.has(token)),namedPerson=primaryNamedImageSubject(post);
  if(namedPerson&&!imageMetadataNamesPerson(metaText,namedPerson))return null;
  const queryMatch=imageQueryMatch(post,metaText),strongQueryMatch=queryMatch.matched>=2&&queryMatch.coverage>=0.28;
  if(matched.length<2&&!strongQueryMatch)return null;
  if(headlineTokens.length>=3&&!anchors.length&&headlineMatched.length<2&&eventMatched.length<2&&!strongQueryMatch)return null;
  if(headlineTokens.length>=2&&headlineMatched.length===0&&eventMatched.length===0&&!strongQueryMatch)return null;
  if(anchors.length&&subjectMatched.length===0&&!strongQueryMatch)return null;
  const denominator=Math.max(2,Math.min(core.length,10)),coverage=matched.length/denominator;
  const headlineCoverage=headlineMatched.length/Math.max(1,headlineTokens.length),eventCoverage=eventMatched.length/Math.max(1,eventTokens.length);
  const score=matched.length*2.7+headlineMatched.length*5+eventMatched.length*4+subjectMatched.length*7+
    Math.round(coverage*16)+Math.round(headlineCoverage*8)+Math.round(eventCoverage*8)+queryMatch.matched*6+Math.round(queryMatch.coverage*12);
  return {score,title,description,headlineMatched:eventMatched.length+headlineMatched.length,matchedTerms:matched.slice(0,12),matchedSubjects:subjectMatched,query:queryMatch.query,queryMatches:queryMatch.matched,topicalFallback:false};
}

function imageFallbackCandidateScore(post,page,metadata) {
  const spec=topicImageFallbackSpec(post);
  if(!spec.terms.length&&!normalizeImageSearchQueries(post.image_search_queries).length)return null;
  const title=String(page.title||"").replace(/^File:/i,""),description=commonsField(metadata,"ImageDescription");
  const categories=(page.categories||[]).map(item=>String(item.title||"").replace(/^Category:/i,"")).join(" ");
  const subjectText=(title+" "+description).toLowerCase().replace(/[_-]+/g," "),metaText=subjectText+" "+categories.toLowerCase().replace(/[_-]+/g," ");
  if(imageHasGeographicConflict(post,metaText))return null;
  if(/\b(?:logo|icon|flag|map|diagram|chart|screenshot|poster|drawing|painting|watermark|watermarked|vector|cover|banner|coat of arms|symbol)\b|карта|логотип|водяной знак|скриншот|плакат|рисунок|герб|флаг/i.test(metaText))return null;
  const story=[post.headline,post.event_title,post.event_action,post.event_place,post.summary,post.text].filter(Boolean).join(" ");
  const storyTokens=new Set([...imageSearchTokens(story,30),...commonsSemanticTokens(story)]);
  const subjectTokens=new Set([...imageSearchTokens(subjectText,140),...commonsSemanticTokens(subjectText)]);
  const storyMatches=[...storyTokens].filter(token=>subjectTokens.has(token));
  const headlineTokens=imageSearchTokens(post.headline||"",14),headlineMatches=headlineTokens.filter(token=>subjectTokens.has(token));
  const queryMatch=imageQueryMatch(post,metaText),strongQueryMatch=queryMatch.matched>=2&&queryMatch.coverage>=0.28;
  const namedPerson=primaryNamedImageSubject(post);
  if(namedPerson&&!imageMetadataNamesPerson(metaText,namedPerson))return null;
  if(!strongQueryMatch&&storyMatches.length<3)return null;
  if(headlineTokens.length>=3&&headlineMatches.length<1&&!strongQueryMatch)return null;
  return {score:12+storyMatches.length*4+queryMatch.matched*7+Math.round(queryMatch.coverage*10),title,description,topicalFallback:true,matchedTerms:storyMatches.slice(0,12),query:queryMatch.query,queryMatches:queryMatch.matched};
}

function topicImageFallbackSpec(post={}) {
  const primaryText=[post.headline,post.event_title,post.event_type,post.event_action].filter(Boolean).join(" ").toLowerCase().replace(/ё/g,"е");
  const secondaryText=[post.summary,post.text].filter(Boolean).join(" ").toLowerCase().replace(/ё/g,"е");
  const placeText=[post.event_place,post.regions,normalizeEventEntities(post.event_entities).locations.join(" ")].filter(Boolean).join(" ");
  const place=[...imageGeoCountrySet(placeText)].slice(0,2).join(" ")||"";
  const rules=[
    [/свин|свини|мяс|животновод|скотовод|ферм.*живот|pig|pork|livestock|meat|poultry|beef/,{terms:["livestock","pig farming","pork production","meat processing"],queries:["pig farming livestock production "+place,"pork meat production processing "+place,"livestock farms animal husbandry "+place]}],
    [/грузовик|тягач|фур|дальнобой|truck|lorry|heavy vehicle|commercial vehicle/,{terms:["truck","trucks","freight transport","commercial vehicles"],queries:["commercial trucks "+place,"freight trucks logistics transport "+place,"heavy goods vehicles road freight"]}],
    [/импорт|экспорт|торгов|поставк|логист|фрахт|перевозк|тамож|trade|cargo|freight|import|export|logistics/,{terms:["international trade","cargo","shipping","customs","containers"],queries:["international trade cargo containers "+place,"cargo port shipping logistics "+place,"customs freight import export"]}],
    [/метеор|звездопад|астроном|meteor|shooting star|meteor shower|astronomy/,{terms:["meteor","meteor shower","astronomy","stars","night sky"],queries:["meteor shower night sky photography","shooting stars astronomy photography","astronomy observatory telescope night sky"]}],
    [/праздн|нерабоч|выходн|каникул|новогод|holiday|new year|public day off/,{terms:["holiday","holidays","calendar","celebration","new year"],queries:["public holidays "+place,"New Year holidays calendar "+place,"public holiday calendar "+place]}],
    [/погод|снег|мороз|жар|температур|шторм|weather|storm|snow|heatwave/,{terms:["weather","forecast","snow","storm","temperature"],queries:["weather conditions "+place,"seasonal weather "+place,"weather forecast photography "+place]}],
    [/транспорт|авиац|аэропорт|самолет|самолёт|поезд|железнодорож|автобус|метро|дорожн|traffic|railway|airport|aircraft/,{terms:["transport","railway","airport","aircraft","traffic"],queries:["public transport "+place,"transport infrastructure "+place,"railway aviation transport photography"]}],
    [/пожар|возгоран|дым|fire|wildfire/,{terms:["fire","firefighters","smoke","wildfire"],queries:["firefighters emergency response "+place,"wildfire landscape "+place,"fire safety emergency services"]}],
    [/дтп|авари|столкнов|крушен|катастроф|accident|crash|derailment/,{terms:["accident","crash","emergency","rescue"],queries:["road safety emergency services "+place,"traffic accident response photography","transport rescue services"]}],
    [/(?:^|[^а-яё])(?:штраф[а-яё]*|оштраф[а-яё]*|приговор[а-яё]*|арест[а-яё]*|суд[а-яё]*|закон[а-яё]*|прокуратур[а-яё]*|следств[а-яё]*|обвин[а-яё]*|правонаруш[а-яё]*)(?=$|[^а-яё])|\b(?:court|trial|law|justice|judge)\b/,{terms:["court","justice","law","judge"],queries:["courthouse exterior "+place,"courtroom legal system photography","justice law enforcement building"]}],
    [/выбор|голосован|избирател|ballot|election|polling station/,{terms:["election","ballot","voting","polling station"],queries:["election polling station "+place,"ballot counting election "+place,"voting station election photography "+place]}],
    [/(?:^|[^а-яё])(?:президент|премьер|министр|правительств|парламент)[а-яё]*(?=$|[^а-яё])|\b(?:government|president|minister|parliament)\b/,{terms:["government","president","parliament","politics"],queries:["government building "+place,"government press conference "+place,"president official portrait "+place]}],
    [/дрон|беспилот|бпла|ракет|обстрел|удар|военн|арм|military|drone|missile|war/,{terms:["military","aircraft","drone","defence","defense"],queries:["military equipment photography "+place,"aircraft radar surveillance systems","military infrastructure news photography"]}],
    [/импорт|экспорт|торгов|грузовик|автомобил|поставк|логист|фрахт|перевозк|trade|cargo|freight|truck|import|export/,{terms:["trade","cargo","freight","truck","logistics","transport"],queries:["freight trucks logistics transport","commercial trucks road freight","international trade cargo logistics"]}],
    [/банк|рынок|компани|бизнес|эконом|акци|инфляц|business|economy|finance|bank/,{terms:["business","economy","finance","bank","market"],queries:["business district "+place,"financial market economy photography","banking business office"]}],
    [/врач|медицин|больниц|здравоохран|пациент|health|hospital|medical/,{terms:["hospital","healthcare","medical","doctor"],queries:["hospital healthcare photography "+place,"medical clinic doctors","public health services photography"]}],
    [/школ|университет|студент|образован|экзамен|school|university|education/,{terms:["school","university","education","classroom"],queries:["school classroom photography "+place,"university campus students","education school building"]}],
    [/спорт|матч|турнир|чемпионат|футбол|хоккей|теннис|sport|football|hockey|tennis/,{terms:["sport","stadium","football","athlete","competition"],queries:["sports stadium photography "+place,"professional athletes competition","sports training field photography"]}],
    [/наук|исследован|космос|технолог|нейросет|искусственн.*интеллект|science|research|technology|space/,{terms:["science","research","technology","laboratory"],queries:["science research laboratory photography","technology innovation research centre","space observatory research photography"]}],
    [/музык|пев|концерт|фильм|кино|театр|выставк|music|concert|film|cinema|theatre/,{terms:["music","concert","cinema","theatre","exhibition"],queries:["concert stage photography "+place,"cinema film production photography","museum theatre cultural venue"]}],
    [/миграц|беженц|границ|визов|гражданств|migration|refugee|border/,{terms:["migration","border","immigration","refugee"],queries:["border crossing photography "+place,"migration immigration services","airport passport control photography"]}]
  ];
  for(const candidateText of [primaryText,secondaryText]) {
    if(!candidateText)continue;
    for(const [pattern,spec] of rules)if(pattern.test(candidateText))
      return {terms:spec.terms,queries:[...new Set(spec.queries.map(q=>q.replace(/\s+/g," ").trim()).filter(q=>q.length>8))]};
  }
  return {terms:[],queries:[]};
}
function imageQueryMatch(post,searchableText) {
  const queries=[...normalizeImageSearchQueries(post?.image_search_queries),...topicImageFallbackSpec(post).queries].slice(0,10);
  const tokens=new Set([...imageSearchTokens(searchableText,180),...commonsSemanticTokens(searchableText),...rawImageNameTokens(searchableText)]);
  let best={matched:0,coverage:0,query:"",matchedTerms:[]};
  for(const queryText of queries) {
    const phrase=new Set([...imageSearchTokens(queryText,20),...commonsSemanticTokens(queryText),...rawImageNameTokens(queryText)]);
    if(phrase.size<2)continue;
    const shared=[...phrase].filter(token=>tokens.has(token)),coverage=shared.length/phrase.size;
    if(shared.length>best.matched||(shared.length===best.matched&&coverage>best.coverage))best={matched:shared.length,coverage,query:queryText,matchedTerms:shared};
  }
  return best;
}

async function findWikimediaNewsPhoto(post) {
  const fallbackSpec=topicImageFallbackSpec(post);
  const queries=[...new Set([...buildExpandedImageQueries(post,8),...fallbackSpec.queries])].slice(0,9);
  if(!queries.length)return null;
  const uniquePages=new Map();
  try {
    const searches=[];
    for(let offset=0;offset<queries.length;offset+=3) {
      const batch=queries.slice(offset,offset+3);
      const results=await Promise.all(batch.map(async queryText=>{
        try {
          const url=COMMONS_API+"?action=query&generator=search&gsrsearch="+encodeURIComponent(queryText)+"&gsrnamespace=6&gsrlimit=25&prop=imageinfo%7Ccategories%7Cinfo&inprop=url&iiprop=url%7Cextmetadata%7Csize%7Cmime&iiurlwidth=1600&cllimit=18&format=json&formatversion=2";
          const response=await fetch(url,{headers:{"user-agent":"RBNAgency/2.7 (editorial news image discovery)","accept":"application/json"},signal:AbortSignal.timeout(11000)});
          if(!response.ok) throw new Error("Wikimedia Commons HTTP "+response.status);
          const data=await response.json();
          return {query:queryText,pages:Array.isArray(data?.query?.pages)?data.query.pages:[]};
        } catch(error) {
          log("wikimedia_query_failed",{postId:Number(post.id),query:queryText,error:String(error.message||error).slice(0,150)});
          return {query:queryText,pages:[]};
        }
      }));
      searches.push(...results);
    }
    for(const result of searches) for(const page of result.pages) uniquePages.set(page.pageid||page.title,page);
    const candidates=[];
    for(const page of uniquePages.values()) {
      const info=page?.imageinfo?.[0];
      if(!info||!["image/jpeg","image/png"].includes(String(info.mime||"").toLowerCase())) continue;
      if(Number(info.width||0)<600||Number(info.height||0)<340) continue;
      const metadata=info.extmetadata||{},license=commonsAllowedLicense(metadata);
      if(!license) continue;
      const author=commonsField(metadata,"Artist")||commonsField(metadata,"Credit");
      if(license.requiresAttribution&&!author) continue;
      const description=commonsField(metadata,"ImageDescription"),searchable=String(page.title||"")+" "+description;
      if(/\b(?:logo|icon|flag|map|diagram|chart|screenshot|poster|drawing|painting|watermark|watermarked|vector|cover|banner|coat of arms)\b|карта|логотип|водяной знак|скриншот|плакат|рисунок|герб|флаг/i.test(searchable)) continue;
      const imageUrl=String(info.thumburl||info.url||"");
      let parsedUrl;
      try { parsedUrl=new URL(imageUrl); } catch { continue; }
      if(parsedUrl.protocol!=="https:"||parsedUrl.hostname!=="upload.wikimedia.org") continue;
      let scored=imageCandidateScore(post,page,metadata);
      if(!scored)scored=imageFallbackCandidateScore(post,page,metadata);
      if(!scored)continue;
      const captureDate=commonsCaptureDate(metadata);
      const pageUrl=String(page.fullurl||page.canonicalurl||("https://commons.wikimedia.org/wiki/"+encodeURIComponent(String(page.title||"").replace(/ /g,"_"))));
      let score=scored.score;
      if(captureDate&&post.posted_at) {
        const ageDays=Math.abs(new Date(post.posted_at).getTime()-new Date(captureDate).getTime())/86400000;
        const historicalStory=/истор|архив|годовщин|юбиле|вторая миров|первая миров|двадцатилет|тридцатилет/i.test(String(post.headline||"")+" "+String(post.summary||""));
        if(ageDays<365) score+=3;
        else if(ageDays>3650) score-=10;
        if(ageDays>7300&&!historicalStory) score-=12;
      }
      candidates.push({url:imageUrl,pageUrl,author,license:license.label,licenseUrl:license.url,captureDate,score,title:scored.title,topicalFallback:Boolean(scored.topicalFallback),query:scored.query||null});
    }
    candidates.sort((a,b)=>b.score-a.score);
    const selected=candidates[0]||null;
    if(selected) log("wikimedia_photo_selected",{postId:Number(post.id),title:selected.title,score:selected.score,license:selected.license,captureDate:selected.captureDate,topicalFallback:selected.topicalFallback,queries});
    else log("wikimedia_photo_not_found",{postId:Number(post.id),queries,candidateCount:uniquePages.size});
    return selected;
  } catch(error) {
    log("wikimedia_photo_search_failed",{postId:Number(post.id),error:String(error.message||error).slice(0,180),queries});
    return null;
  }
}

async function findOpenverseNewsPhoto(post) {
  const cooldownKey="openverse_rate_limit_until";
  try {
    const cooldownUntil=Number(await getRuntime(cooldownKey))||0;
    if(cooldownUntil>Date.now()) {
      log("openverse_search_paused",{postId:Number(post.id),resumeAt:new Date(cooldownUntil).toISOString()});
      return null;
    }
  } catch {}
  const fallbackSpec=topicImageFallbackSpec(post);
  const queries=[...new Set([...buildExpandedImageQueries(post,6),...fallbackSpec.queries])].slice(0,7);
  if(!queries.length)return null;
  const byId=new Map();
  try {
    for(const queryText of queries) {
      const params=new URLSearchParams({
        q:queryText,
        license:"cc0,pdm",
        category:"photograph",
        size:"large",
        aspect_ratio:"wide",
        mature:"false",
        page_size:"20",
        page:"1"
      });
      const endpoint="https://api.openverse.org/v1/images/?"+params.toString();
      const response=await fetch(endpoint,{
        headers:{"user-agent":"RBNAgency/2.7 (editorial news image discovery)","accept":"application/json"},
        signal:AbortSignal.timeout(12000)
      });
      if(response.status===429) {
        let delayMs=10*60*1000;
        const retryAfter=String(response.headers.get("retry-after")||"").trim();
        if(retryAfter) {
          const seconds=Number(retryAfter);
          const parsed=Number.isFinite(seconds)?seconds*1000:Date.parse(retryAfter)-Date.now();
          if(Number.isFinite(parsed)&&parsed>0) delayMs=Math.min(24*60*60*1000,Math.max(60*1000,parsed));
        }
        const until=Date.now()+delayMs;
        try {await setRuntime(cooldownKey,String(until));} catch {}
        log("openverse_rate_limited",{postId:Number(post.id),query:queryText,resumeAt:new Date(until).toISOString(),retryAfter:retryAfter||null});
        return null;
      }
      if(!response.ok) {
        log("openverse_query_failed",{postId:Number(post.id),query:queryText,status:response.status});
        continue;
      }
      const data=await response.json();
      for(const item of Array.isArray(data?.results)?data.results:[]) if(item?.id&&!byId.has(item.id)) byId.set(item.id,item);
    }
    const candidates=[];
    for(const item of byId.values()) {
      const license=String(item.license||"").toLowerCase();
      if(!["cc0","pdm"].includes(license)||item.mature===true) continue;
      if(!["jpg","jpeg","png"].includes(String(item.filetype||"").toLowerCase())) continue;
      if(Number(item.width||0)<700||Number(item.height||0)<390) continue;
      if(!isSafePublicHttpsImageUrl(item.url)) continue;
      const tags=Array.isArray(item.tags)?item.tags.map(tag=>String(tag?.name||"")).join(" "):"";
      const metadata={ImageDescription:{value:String(item.title||"")+" "+tags}};
      let scored=imageCandidateScore(post,{title:String(item.title||""),categories:[]},metadata);
      if(!scored)scored=imageFallbackCandidateScore(post,{title:String(item.title||""),categories:[]},metadata);
      if(!scored)continue;
      const licenseUrl=String(item.license_url||"");
      if(!/^https:\/\//i.test(licenseUrl)) continue;
      const landingUrl=String(item.foreign_landing_url||item.detail_url||"");
      const safeLanding=isSafePublicHttpsImageUrl(landingUrl)?landingUrl:"";
      candidates.push({
        url:String(item.url),
        landingUrl:safeLanding,
        title:String(item.title||"").slice(0,160),
        creator:String(item.creator||"").slice(0,140),
        provider:String(item.provider||item.source||"Openverse").slice(0,80),
        license,
        licenseVersion:String(item.license_version||""),
        licenseUrl,
        score:scored.score,
        topicalFallback:Boolean(scored.topicalFallback)
      });
    }
    candidates.sort((a,b)=>b.score-a.score);
    const selected=candidates[0]||null;
    if(selected) log("openverse_photo_selected",{postId:Number(post.id),title:selected.title,provider:selected.provider,license:selected.license,score:selected.score,queries,candidateCount:byId.size});
    else log("openverse_photo_not_found",{postId:Number(post.id),queries,candidateCount:byId.size});
    return selected;
  } catch(error) {
    log("openverse_photo_search_failed",{postId:Number(post.id),queries,error:String(error.message||error).slice(0,180)});
    return null;
  }
}

function appendPhotoCredit(caption,provider,licenseCode,landingUrl,licenseUrl) {
  const sourceLabel=provider==="Wikimedia Commons"?"WIKI":"OPENVERSE";
  const sourceLink=landingUrl?"<a href='"+htmlEscape(landingUrl)+"'>"+sourceLabel+"</a>":sourceLabel;
  const licenceLink=licenseUrl?"<a href='"+htmlEscape(licenseUrl)+"'>"+htmlEscape(licenseCode)+"</a>":htmlEscape(licenseCode);
  const line=sourceLink+" · "+licenceLink;
  const result=String(caption||"").trim()+"\n\n"+line;
  return result.length<=1024?result:null;
}

function openversePhotoCaption(post,photo,urgent=false) {
  const code=photo.license==="cc0"?"CC0":"PD";
  return appendPhotoCredit(formatPhotoCaption(post,urgent),"Openverse",code,photo.landingUrl,photo.licenseUrl)||formatPhotoCaption(post,urgent);
}

function commonsPhotoCaption(post,photo,urgent=false) {
  const code=String(photo.license||"PD").toUpperCase()==="CC0"?"CC0":"PD";
  return appendPhotoCredit(formatPhotoCaption(post,urgent),"Wikimedia Commons",code,photo.pageUrl,photo.licenseUrl)||formatPhotoCaption(post,urgent);
}

async function publishNewsCard(botToken,targetChannel,post,urgent=false,cloudflareCredentials=null) {
  const fullText=formatNews(post,urgent);
  if(fullText.length>4096)throw new Error("Article exceeds Telegram's 4096-character text limit; refusing to truncate it");
  let mediaCaption;
  try {mediaCaption=formatSingleMediaArticleCaption(post,urgent);}
  catch(error) {
    const message=await sendTelegram(botToken,targetChannel,fullText);
    await safeSaveTelegramReceipt(post.id,message,"text_only_caption_limit");
    await safeSetArticleMediaMetadata(post.id,{kind:"text_only"});
    log("article_published_as_single_text_post",{postId:Number(post.id),reason:String(error.message||error).slice(0,160),messageId:message?.message_id||null});
    await recordPipelineMetric("publication_text_only",{postId:post.id,details:{reason:"media_caption_limit"}});
    return true;
  }
  const videoArticleUrl=post.telegraph_url||post.url||"https://t.me";
  const sourceVideos=normalizeVideoUrlList(post.video_urls,post.video_url,videoArticleUrl);
  if(sourceVideos.length) {
    try {
      const mediaMessages=await sendTelegramVideoGroup(botToken,targetChannel,sourceVideos,mediaCaption,videoArticleUrl);
      await safeSaveTelegramReceipt(post.id,mediaMessages,"video_album");
      await safeSetArticleMediaMetadata(post.id,{source:post.telegraph_url?"Telegraph":"Source article",kind:"video",relevance:1});
      log("source_videos_published_as_single_article",{source:post.source,postId:Number(post.id),videoCount:mediaMessages.length,captionLength:mediaCaption.length});
      await recordPipelineMetric("media_selected",{postId:post.id,score:1,details:{kind:"video",source:post.telegraph_url?"Telegraph":"Source article",videoCount:mediaMessages.length}});
      return true;
    } catch(error){log("source_video_group_failed",{source:post.source,postId:Number(post.id),videoCount:sourceVideos.length,error:String(error.message||error).slice(0,180)});}
  }
  // Raw article thumbnails are not trusted as relevant news photography; only scored search results may be attached.
  const openversePhoto=await findOpenverseNewsPhoto(post);
  if(openversePhoto) {
    try {
      const creditedCaption=appendPhotoCredit(mediaCaption,"Openverse",openversePhoto.license==="cc0"?"CC0":"PD",openversePhoto.landingUrl,openversePhoto.licenseUrl);
      if(!creditedCaption) {
        const textMessage=await sendTelegram(botToken,targetChannel,fullText);
        await safeSaveTelegramReceipt(post.id,textMessage,"text_only_credit_limit");
        await safeSetArticleMediaMetadata(post.id,{kind:"text_only"});
        return true;
      }
      const openverseMessage=await sendTelegramPhoto(botToken,targetChannel,openversePhoto.url,creditedCaption);
      await safeSaveTelegramReceipt(post.id,openverseMessage,"openverse_photo");
      await safeSetArticleMediaMetadata(post.id,{source:openversePhoto.provider,kind:"licensed_photo",relevance:openversePhoto.score});
      log("openverse_photo_published_as_single_article",{source:post.source,postId:Number(post.id),provider:openversePhoto.provider,license:openversePhoto.license,score:openversePhoto.score,topicalFallback:openversePhoto.topicalFallback,captionLength:mediaCaption.length});
      await recordPipelineMetric("media_selected",{postId:post.id,score:openversePhoto.score,details:{kind:"openverse_photo",provider:openversePhoto.provider,license:openversePhoto.license}});
      return true;
    }catch(error){log("openverse_photo_upload_failed",{postId:Number(post.id),error:String(error.message||error).slice(0,160)});}
  }
  const commonsPhoto=await findWikimediaNewsPhoto(post);
  if(commonsPhoto) {
    try {
      const creditedCaption=appendPhotoCredit(mediaCaption,"Wikimedia Commons",String(commonsPhoto.license||"PD").toUpperCase()==="CC0"?"CC0":"PD",commonsPhoto.pageUrl,commonsPhoto.licenseUrl);
      if(!creditedCaption) {
        const textMessage=await sendTelegram(botToken,targetChannel,fullText);
        await safeSaveTelegramReceipt(post.id,textMessage,"text_only_credit_limit");
        await safeSetArticleMediaMetadata(post.id,{kind:"text_only"});
        return true;
      }
      const commonsMessage=await sendTelegramPhoto(botToken,targetChannel,commonsPhoto.url,creditedCaption);
      await safeSaveTelegramReceipt(post.id,commonsMessage,"wikimedia_photo");
      await safeSetArticleMediaMetadata(post.id,{source:"Wikimedia Commons",kind:"licensed_photo",relevance:commonsPhoto.score});
      log("wikimedia_photo_published_as_single_article",{source:post.source,postId:Number(post.id),license:commonsPhoto.license,captureDate:commonsPhoto.captureDate,topicalFallback:commonsPhoto.topicalFallback,captionLength:mediaCaption.length});
      await recordPipelineMetric("media_selected",{postId:post.id,score:commonsPhoto.score,details:{kind:"wikimedia_photo",license:commonsPhoto.license,captureDate:commonsPhoto.captureDate}});
      return true;
    }catch(error){log("wikimedia_photo_upload_failed",{postId:Number(post.id),error:String(error.message||error).slice(0,160)});}
  }
  if(cloudflareCredentials?.cloudflareApiToken&&cloudflareCredentials?.cloudflareAccountId) {
    const quotaKey="cloudflare_ai_quota_exhausted_"+new Date().toISOString().slice(0,10);
    if(await getRuntime(quotaKey))log("cloudflare_news_image_paused",{postId:Number(post.id),reason:"daily_neuron_quota_exhausted"});
    else try {
      const generated=await generateCloudflareNewsImage(cloudflareCredentials,post);
      if(generated?.bytes) {
        const mime=detectPhotoMime(generated.bytes,"image/png")||"image/png";
        const filename=mime==="image/jpeg"?"rbn-ai-illustration.jpg":"rbn-ai-illustration.png";
        const generatedCaption=mediaCaption+"\n\n🎨 <i>Иллюстрация создана ИИ</i>";
        if(generatedCaption.length>1024) {
          const textMessage=await sendTelegram(botToken,targetChannel,fullText);
          await safeSaveTelegramReceipt(post.id,textMessage,"text_only_ai_caption_limit");
          await safeSetArticleMediaMetadata(post.id,{kind:"text_only"});
          log("ai_illustration_skipped_caption_limit",{postId:Number(post.id),captionLength:generatedCaption.length});
          return true;
        }
        const generatedMessage=await sendTelegramPhotoBytes(botToken,targetChannel,generated.bytes,generatedCaption,mime,filename);
        await safeSaveTelegramReceipt(post.id,generatedMessage,"ai_illustration");
        await safeSetArticleMediaMetadata(post.id,{source:"Cloudflare AI",kind:"illustration",relevance:0.6});
        log("cloudflare_news_image_published_as_single_article",{source:post.source,postId:Number(post.id),bytes:generated.bytes.byteLength,quota:generated.quota,captionLength:mediaCaption.length,kind:"illustration_not_documentary_photo"});
        await recordPipelineMetric("media_selected",{postId:post.id,score:0.6,details:{kind:"ai_illustration",provider:"Cloudflare AI",documentary:false}});
        return true;
      }
    }catch(error) {
      const message=String(error.message||error).slice(0,200);
      if(/HTTP 429|daily free allocation of [\d,]+ neurons/i.test(message)){try{await setRuntime(quotaKey,"1");}catch{}log("cloudflare_news_image_quota_exhausted",{postId:Number(post.id),date:new Date().toISOString().slice(0,10),reason:"provider_daily_limit_or_rate_limit"});}
      else log("cloudflare_news_image_failed",{postId:Number(post.id),error:message});
    }
  }else log("cloudflare_news_image_unavailable",{postId:Number(post.id),reason:"credentials_not_configured"});
  const message=await sendTelegram(botToken,targetChannel,fullText);
  await safeSaveTelegramReceipt(post.id,message,"text_only_no_media");
  await safeSetArticleMediaMetadata(post.id,{kind:"text_only"});
  log("article_published_without_media",{source:post.source,postId:Number(post.id),topic:post.topic||null,messageId:message?.message_id||null,reason:"no_relevant_accessible_media"});
  await recordPipelineMetric("publication_text_only",{postId:post.id,details:{reason:"no_relevant_accessible_media"}});
  return true;
}
async function claimPublicationSlot() {
  const rows=await query(`
    INSERT INTO public.news_runtime_state(key,value,updated_at)
    VALUES('publication_global_slot','1',now())
    ON CONFLICT(key) DO UPDATE SET value='1',updated_at=now()
    WHERE public.news_runtime_state.updated_at<=now()-interval '50 seconds'
    RETURNING updated_at
  `);
  return rows.length>0;
}
async function publishUrgent(botToken,targetChannel,cloudflareCredentials=null) {
  await reconcileTelegramPublicationReceipts();
  await pruneRecentDuplicates();
  const exists=await query("SELECT id FROM public.news_posts WHERE status='urgent_pending' ORDER BY importance DESC,posted_at ASC LIMIT 1");
  if(!exists.length)return 0;
  if(!await claimPublicationSlot()) {
    log("publication_slot_busy",{kind:"urgent"});
    return 0;
  }
  const pending=await query(`
    WITH candidate AS (
      SELECT id FROM public.news_posts
      WHERE status='urgent_pending'
      ORDER BY importance DESC,posted_at ASC
      FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE public.news_posts p SET status='publishing'
    FROM candidate c WHERE p.id=c.id AND p.status='urgent_pending'
    RETURNING p.id,p.source,p.source_title,p.text,p.posted_at,p.url,p.media_url,p.video_url,p.video_urls,
      p.telegraph_url,p.telegraph_image_url,p.headline,p.summary,p.why_it_matters,p.certainty,
      p.corroborating_sources,p.importance,p.regions,p.topic,
      p.event_key,p.event_title,p.event_type,p.event_place,p.event_date,p.event_action,p.event_outcome,
      p.event_entities,p.event_confidence,p.classification_confidence,p.editorial_confidence,p.source_type,p.claim_status,p.source_attribution,p.is_test_content,p.image_search_queries
  `);
  if(!pending.length) return 0;
  const post=pending[0];
  if(!await ensurePublicationSourceClearance(post))return 0;
  try {
    await publishNewsCard(botToken,targetChannel,post,true,cloudflareCredentials);
    await query("UPDATE public.news_posts SET status='published',published_at=now() WHERE id=$1 AND status='publishing'",[post.id]);
    log("urgent_article_published",{postId:Number(post.id),headline:post.headline});
    return 1;
  } catch(error) {
    if(await hasTelegramPublicationReceipt(post.id)) {
      await reconcileTelegramPublicationReceipts();
      await query("UPDATE public.news_posts SET status='published',published_at=COALESCE(published_at,published_message_at,now()) WHERE id=$1 AND status='publishing'",[post.id]);
      log("urgent_publication_recovered_from_receipt",{postId:Number(post.id)});
      return 1;
    }
    await query("UPDATE public.news_posts SET status='urgent_pending' WHERE id=$1 AND status='publishing'",[post.id]);
    if(error.code==="NEWS_IMAGE_UNAVAILABLE") {
      log("urgent_article_waiting_for_image",{postId:Number(post.id),retryMinutes:Number(error.retryMinutes)||5});
      return 0;
    }
    log("urgent_article_requeued",{postId:Number(post.id),error:String(error.message||error).slice(0,200)});
    throw error;
  }
}
function extractTelegramMessageIds(result) {
  const values=Array.isArray(result)?result:[result];
  return [...new Set(values.map(value=>Number(value?.message_id)).filter(value=>Number.isSafeInteger(value)&&value>0))];
}
async function safeSaveTelegramReceipt(postId,result,kind="unknown") {
  const ids=extractTelegramMessageIds(result);
  if(!ids.length)return [];
  try {
    await query(
      "UPDATE public.news_posts SET telegram_message_ids=COALESCE(telegram_message_ids,'[]'::jsonb)||$2::jsonb,published_message_at=now() WHERE id=$1",
      [postId,JSON.stringify(ids)]
    );
  } catch(error) {
    log("telegram_publication_receipt_write_failed",{postId:Number(postId),kind,ids,error:String(error.message||error).slice(0,160)});
  }
  return ids;
}
async function hasTelegramPublicationReceipt(postId) {
  try {
    const rows=await query("SELECT COALESCE(jsonb_array_length(telegram_message_ids),0)::int AS message_count FROM public.news_posts WHERE id=$1",[postId]);
    return Number(rows[0]?.message_count||0)>0;
  } catch(error) {
    log("telegram_publication_receipt_read_failed",{postId:Number(postId),error:String(error.message||error).slice(0,140)});
    return false;
  }
}
async function reconcileTelegramPublicationReceipts() {
  const rows=await query(`
    UPDATE public.news_posts
    SET status='published',published_at=COALESCE(published_at,published_message_at,now())
    WHERE status='publishing' AND COALESCE(jsonb_array_length(telegram_message_ids),0)>0
    RETURNING id,telegram_message_ids
  `);
  if(rows.length)log("telegram_publication_receipts_reconciled",{count:rows.length,postIds:rows.map(row=>Number(row.id))});
  return rows.length;
}
async function ensurePublicationSourceClearance(post) {
  const testContent=post?.is_test_content===true||
    isAdministrativeTestContent(String(post?.source_title||"")+" "+String(post?.text||""));
  if(testContent) {
    await query(
      "UPDATE public.news_posts SET status='skipped',verification_status='test_content',verification_summary='Тестовый или демонстрационный материал не публикуется.',is_test_content=true WHERE id=$1 AND status='publishing'",
      [post.id]
    );
    log("publication_blocked_test_content",{postId:Number(post.id)});
    return false;
  }
  if(isNonRussianEditorialItem(post)) {
    await query(
      "UPDATE public.news_posts SET status='new',scheduled_at=NULL,importance=NULL,topic=NULL,regions=NULL,urgency='normal',headline=NULL,summary=NULL,why_it_matters=NULL,certainty=NULL,corroborating_sources=NULL,claims=NULL,uncertainties=NULL,verification_status=NULL,verification_summary='Материал возвращён на повторный анализ: редакционные поля содержат посторонний язык.',event_key=NULL,event_title=NULL,event_type=NULL,event_place=NULL,event_date=NULL,event_action=NULL,event_outcome=NULL,event_entities='{}'::jsonb,event_confidence=NULL,classification_confidence=NULL,editorial_confidence=NULL,image_search_queries='[]'::jsonb,image_source=NULL,image_kind=NULL,image_relevance=NULL WHERE id=$1 AND status='publishing'",
      [post.id]
    );
    log("publication_blocked_non_russian_editorial_fields",{postId:Number(post.id)});
    return false;
  }
  if(!hasEditorialSourceAssessment(post)) {
    await query(
      "UPDATE public.news_posts SET status='new',scheduled_at=NULL,importance=NULL,topic=NULL,regions=NULL,urgency='normal',headline=NULL,summary=NULL,why_it_matters=NULL,certainty=NULL,corroborating_sources=NULL,claims=NULL,uncertainties=NULL,verification_status=NULL,verification_summary='Материал возвращён на повторный анализ: отсутствуют надёжная классификация источника или атрибуция утверждения.',event_key=NULL,event_title=NULL,event_type=NULL,event_place=NULL,event_date=NULL,event_action=NULL,event_outcome=NULL,event_entities='{}'::jsonb,event_confidence=NULL,classification_confidence=NULL,editorial_confidence=NULL,source_type=NULL,claim_status=NULL,source_attribution=NULL,is_test_content=false,image_source=NULL,image_kind=NULL,image_relevance=NULL WHERE id=$1 AND status='publishing'",
      [post.id]
    );
    log("publication_blocked_missing_source_clearance",{postId:Number(post.id),sourceType:post.source_type||null,claimStatus:post.claim_status||null});
    return false;
  }
  return true;
}
async function safeSetArticleMediaMetadata(postId,{source=null,kind="text_only",relevance=null}={}) {
  try {
    await query("UPDATE public.news_posts SET image_source=$2,image_kind=$3,image_relevance=$4 WHERE id=$1",
      [postId,source,kind,relevance==null?null:Number(relevance)]);
  } catch(error) {
    log("article_media_metadata_write_failed",{postId:Number(postId),kind,error:String(error.message||error).slice(0,160)});
  }
}
async function recordPipelineMetric(stage,{postId=null,provider=null,model=null,elapsedMs=null,score=null,details={}}={}) {
  try {
    await query(
      "INSERT INTO public.news_pipeline_metrics(post_id,stage,provider,model,elapsed_ms,score,details) VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)",
      [postId==null?null:Number(postId),String(stage||"unknown"),provider,model,elapsedMs==null?null:Math.max(0,Math.round(Number(elapsedMs)||0)),score==null?null:Number(score),JSON.stringify(details||{})]
    );
  } catch(error) {
    log("pipeline_metric_write_failed",{stage,error:String(error.message||error).slice(0,140)});
  }
}

async function getRuntime(key) {
  const rows=await query("SELECT value FROM public.news_runtime_state WHERE key=$1",[key]);
  return rows.length?rows[0].value:null;
}
async function setRuntime(key,value) {
  await query("INSERT INTO public.news_runtime_state(key,value,updated_at) VALUES($1,$2,now()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=now()",[key,String(value)]);
}
function formatDigest(posts) {
  const lines=["📰 <b>RBN Agency | Главные события</b>",""];
  for (let i=0;i<posts.length;i++) {
    const post=posts[i];
    lines.push("<b>"+(i+1)+". "+htmlEscape(post.headline||"Новость")+"</b>");
    lines.push(htmlEscape(post.summary||""));
    if (post.why_it_matters) lines.push("<i>Важно:</i> "+htmlEscape(post.why_it_matters));
    lines.push("<a href=\""+htmlEscape(post.url||"")+"\">Источник: "+htmlEscape(post.source_title||post.source)+"</a>","");
  }
  lines.push("<i>Сводка основана на публикациях отслеживаемых источников. Заявления сторон не считаются независимо подтверждёнными без отдельной проверки.</i>");
  return lines.join("\n");
}
async function publishDigestIfDue(config,credentials) {
  const key="last_digest_at",last=await getRuntime(key),now=Date.now();
  const intervalMinutes=Number(config.digest_interval_minutes || (Number(config.digest_interval_hours||4)*60));
  if (last&&now-new Date(last).getTime()<intervalMinutes*60000) return 0;
  const posts=await query("SELECT id,source,source_title,text,url,media_url,video_url,telegraph_url,telegraph_image_url,posted_at,headline,summary,why_it_matters,certainty,corroborating_sources FROM public.news_posts WHERE status='queued' ORDER BY importance DESC,posted_at ASC LIMIT 8");
  if (!posts.length) return 0;
  let sent=0;
  for (const post of posts) {
    await publishNewsCard(credentials.botToken,config.target_channel,post,false,credentials);
    await query("UPDATE public.news_posts SET status='published',published_at=now() WHERE id=$1",[post.id]);
    sent++;
  }
  await setRuntime(key,new Date().toISOString());
  log("digest_cards_published",{count:sent,withMedia:posts.filter(p=>p.media_url).length,intervalMinutes});
  return sent;
}
function moscowParts(date=new Date()) {
  const parts=new Intl.DateTimeFormat("en-GB",{
    timeZone:"Europe/Moscow",year:"numeric",month:"2-digit",day:"2-digit",
    hour:"2-digit",minute:"2-digit",second:"2-digit",hourCycle:"h23"
  }).formatToParts(date);
  const values=Object.fromEntries(parts.filter(part=>part.type!=="literal").map(part=>[part.type,Number(part.value)]));
  return values;
}
function moscowLocalToUtc(dateKey,hour=0,minute=0) {
  const [year,month,day]=String(dateKey).split("-").map(Number);
  const target=Date.UTC(year,month-1,day,hour,minute,0);
  let guess=target;
  for(let i=0;i<4;i++) {
    const parts=moscowParts(new Date(guess));
    const represented=Date.UTC(parts.year,parts.month-1,parts.day,parts.hour,parts.minute,parts.second);
    guess+=target-represented;
  }
  return new Date(guess);
}

function formatDailyRoundup(posts,dateKey) {
  const start=moscowLocalToUtc(dateKey,0,0);
  const dateLabel=new Intl.DateTimeFormat("ru-RU",{
    timeZone:"Europe/Moscow",day:"numeric",month:"long",year:"numeric"
  }).format(start);
  const lines=[
    "🌙 <b>RBN · ИТОГИ ДНЯ</b>",
    "<i>"+htmlEscape(dateLabel)+" · Москва</i>",
    "──────────────"
  ];
  for(let i=0;i<posts.length;i++) {
    const post=posts[i];
    const headlineText=compactEditorialText(post.headline||"Новость",130);
    const summaryText=compactEditorialText(post.summary||post.text||"",175);
    const style=editorialTopicStyle(post.topic,headlineText,summaryText);
    const source=isTelegraphPageUrl(post.url)?"":(post.url?"<a href='"+htmlEscape(post.url)+"'>"+htmlEscape(post.source_title||post.source||"Источник")+"</a>":"");
    lines.push("");
    lines.push(style.icon+" <i>"+htmlEscape(style.label)+"</i>");
    lines.push("<b>"+(i+1)+". "+htmlEscape(headlineText)+"</b>");
    if(summaryText) lines.push(htmlEscape(summaryText));
    if(source) lines.push("↗ "+source);
  }
  lines.push("");
  lines.push("──────────────");
  lines.push("<i>RBN Agency · коротко о главном</i>");
  return lines.join("\n");
}
async function runPinnedTest() {
  const already=await getRuntime("manual_pin_test_at");
  if(already) return {ok:true,alreadyPublished:true,messageId:Number(await getRuntime("manual_pin_test_message_id"))||null};
  const row=await getConfig(),config=row.public_config||{},credentials=getCredentials(decryptSecrets(row.encrypted_secrets));
  if(!credentials.botToken||!config.target_channel) throw new Error("Pin test requires a Telegram bot and target channel");
  const now=new Date(),parts=moscowParts(now);
  const dateKey=[parts.year,String(parts.month).padStart(2,"0"),String(parts.day).padStart(2,"0")].join("-");
  const timeLabel=new Intl.DateTimeFormat("ru-RU",{timeZone:"Europe/Moscow",hour:"2-digit",minute:"2-digit",hourCycle:"h23"}).format(now);
  const text=[
    "🧪 <b>RBN AGENCY · ТЕСТ ЗАКРЕПЛЕНИЯ</b>",
    "<i>"+dateKey+" · Москва, "+timeLabel+"</i>",
    "",
    "<b>Проверка редакционного оформления</b>",
    "Это техническая тестовая публикация. Проверяем отправку сообщения в канал, новый визуальный формат и автоматическое закрепление.",
    "",
    "━━━━━━━━━━━━━━━━━━",
    "📌 <b>Статус:</b> публикация отправлена и закреплена",
    "🕒 <b>Время:</b> московское",
    "",
    "<i>RBN Agency · автоматическая редакция</i>"
  ].join("\n");
  const chatId=String(config.target_channel);
  let pending=null;
  try {pending=JSON.parse(await getRuntime("manual_pin_test_pending")||"null");} catch {}
  let message=null;
  if(pending&&pending.date===dateKey&&String(pending.chatId)===chatId&&Number(pending.messageId)>0) {
    message={message_id:Number(pending.messageId)};
  } else {
    message=await sendTelegramLong(credentials.botToken,chatId,text);
    await setRuntime("manual_pin_test_pending",JSON.stringify({date:dateKey,chatId,messageId:message.message_id}));
  }
  await pinTelegramMessage(credentials.botToken,chatId,message.message_id);
  const oldMessageId=await getRuntime("daily_digest_pinned_message_id");
  const oldChatId=await getRuntime("daily_digest_pinned_chat_id");
  if(oldMessageId&&oldChatId&&String(oldChatId)===chatId&&Number(oldMessageId)!==Number(message.message_id)) {
    try {await unpinTelegramMessage(credentials.botToken,chatId,oldMessageId);}
    catch(error) {log("pin_test_previous_unpin_failed",{messageId:Number(oldMessageId),error:String(error.message||error).slice(0,160)});}
  }
  await setRuntime("daily_digest_pinned_message_id",String(message.message_id));
  await setRuntime("daily_digest_pinned_chat_id",chatId);
  await setRuntime("manual_pin_test_at",now.toISOString());
  await setRuntime("manual_pin_test_message_id",String(message.message_id));
  await setRuntime("manual_pin_test_pending","");
  log("manual_pin_test_published_and_pinned",{date:dateKey,timezone:"Europe/Moscow",messageId:Number(message.message_id)});
  return {ok:true,published:true,pinned:true,date:dateKey,timezone:"Europe/Moscow",messageId:Number(message.message_id)};
}

async function runDailyDigest() {
  const now=new Date(),local=moscowParts(now);
  if(local.hour!==22) return {ok:true,skipped:"outside_moscow_22",localHour:local.hour};
  const dateKey=[local.year,String(local.month).padStart(2,"0"),String(local.day).padStart(2,"0")].join("-");
  if(await getRuntime("daily_digest_date")===dateKey) return {ok:true,alreadyPublished:true,date:dateKey};
  const row=await getConfig(),config=row.public_config||{},credentials=getCredentials(decryptSecrets(row.encrypted_secrets));
  if(!credentials.botToken||!config.target_channel) throw new Error("Daily digest requires a Telegram bot and target channel");
  const chatId=String(config.target_channel);
  let pending=null;
  try {pending=JSON.parse(await getRuntime("daily_digest_pending")||"null");} catch {}
  let message=null;
  if(pending?.date===dateKey&&String(pending.chatId)===chatId&&Number(pending.messageId)>0) {
    message={message_id:Number(pending.messageId)};
  } else {
    const dayStart=moscowLocalToUtc(dateKey,0,0);
    const posts=await query(
      "SELECT id,source,source_title,url,posted_at,headline,summary,why_it_matters,importance,corroborating_sources,topic,regions " +
      "FROM public.news_posts WHERE status='published' AND published_at IS NOT NULL AND posted_at >= $1 AND posted_at < $2 " +
      "AND headline IS NOT NULL AND COALESCE(importance,0)>=2 " +
      "ORDER BY importance DESC NULLS LAST,corroborating_sources DESC,posted_at DESC LIMIT 8",
      [dayStart.toISOString(),now.toISOString()]
    );
    if(!posts.length) {
      log("daily_digest_no_stories",{date:dateKey,dayStart:dayStart.toISOString()});
      return {ok:true,waitingForStories:true,date:dateKey};
    }
    const text=formatDailyRoundup(posts,dateKey);
    message=await sendTelegramLong(credentials.botToken,chatId,text);
    await setRuntime("daily_digest_pending",JSON.stringify({date:dateKey,chatId,messageId:message.message_id,storyCount:posts.length}));
    log("daily_digest_message_sent",{date:dateKey,messageId:message.message_id,stories:posts.length});
  }
  try {
    await pinTelegramMessage(credentials.botToken,chatId,message.message_id);
  } catch(error) {
    log("daily_digest_pin_failed",{date:dateKey,messageId:message.message_id,error:String(error.message||error).slice(0,200)});
    return {ok:false,published:true,pinned:false,date:dateKey,messageId:message.message_id,error:String(error.message||error).slice(0,200)};
  }
  const oldMessageId=await getRuntime("daily_digest_pinned_message_id");
  const oldChatId=await getRuntime("daily_digest_pinned_chat_id");
  if(oldMessageId&&oldChatId&&String(oldChatId)===chatId&&Number(oldMessageId)!==Number(message.message_id)) {
    try {await unpinTelegramMessage(credentials.botToken,chatId,oldMessageId);}
    catch(error) {log("daily_digest_previous_unpin_failed",{messageId:Number(oldMessageId),error:String(error.message||error).slice(0,160)});}
  }
  await setRuntime("daily_digest_pinned_message_id",String(message.message_id));
  await setRuntime("daily_digest_pinned_chat_id",chatId);
  await setRuntime("daily_digest_date",dateKey);
  await setRuntime("daily_digest_pending","");
  log("daily_digest_published_and_pinned",{date:dateKey,timezone:"Europe/Moscow",messageId:Number(message.message_id)});
  return {ok:true,published:true,pinned:true,date:dateKey,messageId:Number(message.message_id)};
}

function adaptivePublicationGapSeconds(queueCount,arrivals15,arrivals60,oldestAgeSeconds=0) {
  const count=Math.max(0,Number(queueCount)||0);
  if(count<=1)return 60;
  const rate15=Math.max(0,Number(arrivals15)||0)/15;
  const rate60=Math.max(0,Number(arrivals60)||0)/60;
  const arrivalRate=rate15*0.65+rate60*0.35;
  const estimatedNextMinutes=arrivalRate>0.015?1/arrivalRate:7;
  let windowMinutes=Math.max(5,Math.min(25,estimatedNextMinutes*2.2));
  const oldest=Math.max(0,Number(oldestAgeSeconds)||0);
  if(oldest>2*60*60)windowMinutes=Math.min(windowMinutes,4);
  else if(oldest>60*60)windowMinutes=Math.min(windowMinutes,7);
  else if(oldest>30*60)windowMinutes=Math.min(windowMinutes,11);
  return Math.max(60,Math.min(15*60,Math.round(windowMinutes*60/Math.max(1,count-1))));
}
async function scheduleQueuedPosts() {
  await pruneRecentDuplicates();
  const statsRows=await query(`
    SELECT
      (SELECT count(*)::int FROM public.news_posts WHERE status IN ('queued','scheduled')) AS queue_count,
      (SELECT count(*)::int FROM public.news_posts WHERE status='queued') AS queued_count,
      (SELECT count(*)::int FROM public.news_posts WHERE status='scheduled') AS scheduled_count,
      (SELECT count(*)::int FROM public.news_posts WHERE created_at>=now()-interval '15 minutes' AND status IN ('new','queued','scheduled','urgent_pending','published')) AS arrivals_15m,
      (SELECT count(*)::int FROM public.news_posts WHERE created_at>=now()-interval '60 minutes' AND status IN ('new','queued','scheduled','urgent_pending','published')) AS arrivals_60m,
      (SELECT EXTRACT(EPOCH FROM (now()-MIN(posted_at)))::int FROM public.news_posts WHERE status IN ('queued','scheduled')) AS oldest_age_seconds
  `);
  const stats=statsRows[0]||{};
  const queueCount=Number(stats.queue_count||0),queuedCount=Number(stats.queued_count||0),scheduledCount=Number(stats.scheduled_count||0);
  if(!queueCount)return 0;
  const arrivals15=Number(stats.arrivals_15m||0),arrivals60=Number(stats.arrivals_60m||0),oldestAge=Number(stats.oldest_age_seconds||0);
  const gapSeconds=adaptivePublicationGapSeconds(queueCount,arrivals15,arrivals60,oldestAge);
  const lastRebalanceRaw=await getRuntime("publication_schedule_rebalanced_at");
  const lastRebalance=lastRebalanceRaw?Date.parse(lastRebalanceRaw):0;
  const shouldRebalance=!Number.isFinite(lastRebalance)||Date.now()-lastRebalance>=5*60*1000;
  let rows=[];
  const categoryCase=`
    CASE
      WHEN lower(coalesce(topic,'')) ~ '(спорт|sport|football|hockey|basketball|tennis)' THEN 'sport'
      WHEN lower(coalesce(topic,'')) ~ '(эконом|econom|business|бизнес|market|рынок|цены)' THEN 'economy'
      WHEN lower(coalesce(topic,'')) ~ '(наук|science|технолог|technolog|astronomy|космос)' THEN 'science'
      WHEN lower(coalesce(topic,'')) ~ '(культур|culture|music|музык|кино|театр)' THEN 'culture'
      WHEN lower(coalesce(topic,'')) ~ '(образован|education|школ|университет)' THEN 'education'
      WHEN lower(coalesce(topic,'')) ~ '(здоров|health|медицин)' THEN 'health'
      WHEN lower(coalesce(topic,'')) ~ '(транспорт|transport|авиац|airport|railway)' THEN 'transport'
      WHEN lower(coalesce(topic,'')) ~ '(погод|weather|климат|шторм)' THEN 'weather'
      WHEN lower(coalesce(topic,'')) ~ '(происшеств|incident|пожар|fire|авари|accident|дтп|crime)' THEN 'incidents'
      WHEN lower(coalesce(topic,'')) ~ '(право|law|court|суд|закон|прокуратур)' THEN 'law'
      WHEN lower(coalesce(topic,'')) ~ '(общество|society|миграц|труд|социал)' THEN 'society'
      WHEN lower(coalesce(topic,'')) ~ '(полит|politic|military|военн|оборона|security|дипломат|войн)' THEN 'politics'
      ELSE 'other'
    END`;
  if(shouldRebalance) {
    rows=await query(`
      WITH pending AS (
        SELECT id,importance,posted_at,topic,status FROM public.news_posts WHERE status IN ('queued','scheduled')
      ), grouped AS (
        SELECT id,importance,posted_at,status,${categoryCase} AS topic_group FROM pending
      ), category_ranked AS (
        SELECT id,importance,posted_at,status,
          row_number() OVER (PARTITION BY topic_group ORDER BY importance DESC NULLS LAST,posted_at ASC,id ASC) AS category_position
        FROM grouped
      ), ranked AS (
        SELECT id,row_number() OVER (ORDER BY category_position ASC,importance DESC NULLS LAST,posted_at ASC,id ASC) AS rn
        FROM category_ranked
      ), base AS (
        SELECT GREATEST(
          now()+interval '10 seconds',
          COALESCE(
            MIN(scheduled_at) FILTER (WHERE status='scheduled' AND scheduled_at<=now()+interval '60 seconds'),
            MIN(scheduled_at) FILTER (WHERE status='scheduled' AND scheduled_at>now()+interval '60 seconds'),
            now()+interval '10 seconds'
          )
        ) AS first_at
        FROM public.news_posts
      )
      UPDATE public.news_posts p
      SET status='scheduled',
          scheduled_at=base.first_at+make_interval(secs=>((ranked.rn-1)*$1::double precision))
      FROM ranked,base
      WHERE p.id=ranked.id AND p.status IN ('queued','scheduled')
      RETURNING p.id,p.scheduled_at
    `,[gapSeconds]);
    await setRuntime("publication_schedule_rebalanced_at",new Date().toISOString());
  } else if(queuedCount>0) {
    rows=await query(`
      WITH pending AS (
        SELECT id,importance,posted_at,topic FROM public.news_posts WHERE status='queued'
      ), grouped AS (
        SELECT id,importance,posted_at,${categoryCase} AS topic_group FROM pending
      ), category_ranked AS (
        SELECT id,importance,posted_at,
          row_number() OVER (PARTITION BY topic_group ORDER BY importance DESC NULLS LAST,posted_at ASC,id ASC) AS category_position
        FROM grouped
      ), ranked AS (
        SELECT id,row_number() OVER (ORDER BY category_position ASC,importance DESC NULLS LAST,posted_at ASC,id ASC) AS rn
        FROM category_ranked
      ), base AS (
        SELECT GREATEST(now()+interval '10 seconds',
          COALESCE(MAX(scheduled_at) FILTER (WHERE status='scheduled')+make_interval(secs=>$1::double precision),now()+interval '10 seconds')) AS first_at
        FROM public.news_posts
      )
      UPDATE public.news_posts p
      SET status='scheduled',scheduled_at=base.first_at+make_interval(secs=>((ranked.rn-1)*$1::double precision))
      FROM ranked,base
      WHERE p.id=ranked.id AND p.status='queued'
      RETURNING p.id,p.scheduled_at
    `,[gapSeconds]);
  }
  if(rows.length) {
    log("publication_adaptive_schedule_updated",{count:rows.length,queueCount,queuedCount,scheduledCount,arrivals15,arrivals60,oldestAgeSeconds:oldestAge,gapSeconds,rebalance:shouldRebalance});
    await recordPipelineMetric("adaptive_scheduler",{details:{count:rows.length,queueCount,queuedCount,scheduledCount,arrivals15,arrivals60,oldestAgeSeconds:oldestAge,gapSeconds,rebalance:shouldRebalance}});
  }
  return rows.length;
}

async function runPublicationTick() {
  const workerRunAt=new Date().toISOString();
  await setRuntime("worker_publisher_last_run_at",workerRunAt);
  await reconcileTelegramPublicationReceipts();
  const row=await getConfig(),config=row.public_config||{},secrets=decryptSecrets(row.encrypted_secrets),credentials=getCredentials(secrets);
  if(!credentials.botToken) throw new Error("Saved Telegram bot token field not recognized");
  const urgentPublished=await publishUrgent(credentials.botToken,config.target_channel,credentials);
  if(urgentPublished) {
    await setRuntime("worker_publisher_last_success_at",new Date().toISOString());
    return {published:0,urgentPublished,waiting:"urgent_priority"};
  }
  const scheduledAssigned=await scheduleQueuedPosts();
  const dueRows=await query("SELECT count(*)::int AS count FROM public.news_posts WHERE status='scheduled' AND scheduled_at<=now()");
  const dueCount=Number(dueRows[0]?.count||0);
  if(!dueCount) {
    await setRuntime("worker_publisher_last_success_at",new Date().toISOString());
    return {published:0,urgentPublished:0,scheduledAssigned,waiting:true,dueCount};
  }
  if(!await claimPublicationSlot()) {
    log("publication_slot_busy",{kind:"regular",dueCount});
    await setRuntime("worker_publisher_last_success_at",new Date().toISOString());
    return {published:0,urgentPublished:0,scheduledAssigned,waiting:true,rateLimited:true,dueCount};
  }
  const claimed=await query(`
    WITH candidate AS (
      SELECT id FROM public.news_posts
      WHERE status='scheduled' AND scheduled_at<=now()
      ORDER BY scheduled_at ASC,importance DESC NULLS LAST,id ASC
      FOR UPDATE SKIP LOCKED LIMIT 1
    )
    UPDATE public.news_posts p SET status='publishing'
    FROM candidate c WHERE p.id=c.id AND p.status='scheduled'
    RETURNING p.id,p.source,p.source_title,p.text,p.posted_at,p.url,p.media_url,p.video_url,p.video_urls,
      p.telegraph_url,p.telegraph_image_url,p.headline,p.summary,p.why_it_matters,p.certainty,
      p.corroborating_sources,p.importance,p.regions,p.topic,
      p.event_key,p.event_title,p.event_type,p.event_place,p.event_date,p.event_action,p.event_outcome,
      p.event_entities,p.event_confidence,p.classification_confidence,p.editorial_confidence,p.source_type,p.claim_status,p.source_attribution,p.is_test_content,p.image_search_queries
  `);
  if(!claimed.length) {
    await setRuntime("worker_publisher_last_success_at",new Date().toISOString());
    return {published:0,urgentPublished:0,scheduledAssigned,waiting:true,dueCount};
  }
  const post=claimed[0];
  if(!await ensurePublicationSourceClearance(post)) {
    await setRuntime("worker_publisher_last_success_at",new Date().toISOString());
    return {published:0,urgentPublished:0,scheduledAssigned,waiting:"source_review",dueCount};
  }
  try {
    await publishNewsCard(credentials.botToken,config.target_channel,post,false,credentials);
    await query("UPDATE public.news_posts SET status='published',published_at=now() WHERE id=$1 AND status='publishing'",[post.id]);
    await setRuntime("worker_publisher_last_success_at",new Date().toISOString());
    log("scheduled_article_published",{postId:Number(post.id),source:post.source,headline:post.headline,batchPosition:1,batchSize:1,dueCount});
    return {published:1,urgentPublished:0,scheduledAssigned,waiting:false,dueCount,claimed:1};
  } catch(error) {
    if(await hasTelegramPublicationReceipt(post.id)) {
      await reconcileTelegramPublicationReceipts();
      await query("UPDATE public.news_posts SET status='published',published_at=COALESCE(published_at,published_message_at,now()) WHERE id=$1 AND status='publishing'",[post.id]);
      log("scheduled_publication_recovered_from_receipt",{postId:Number(post.id)});
      return {published:1,urgentPublished:0,scheduledAssigned,waiting:false,dueCount,recoveredFromReceipt:true};
    }
    const retryMinutes=error.code==="NEWS_IMAGE_UNAVAILABLE"?(Number(error.retryMinutes)||5):1;
    await query("UPDATE public.news_posts SET status='scheduled',scheduled_at=now()+make_interval(secs=>$2::double precision*60) WHERE id=$1 AND status='publishing'",[post.id,retryMinutes]);
    if(error.code==="NEWS_IMAGE_UNAVAILABLE") {
      log("scheduled_article_waiting_for_image",{postId:Number(post.id),retryMinutes,requeued:1});
      return {published:0,urgentPublished:0,scheduledAssigned,waiting:"image_retry",retryMinutes,dueCount};
    }
    log("scheduled_article_failed",{postId:Number(post.id),error:String(error.message||error).slice(0,200),requeued:1});
    throw error;
  }
}
async function acquireLock() {
  const rows=await query("UPDATE public.news_worker_lock SET locked_until=now()+interval '3 minutes' WHERE id=true AND locked_until<now() RETURNING id");
  return rows.length>0;
}
async function releaseLock() { await query("UPDATE public.news_worker_lock SET locked_until='-infinity' WHERE id=true"); }
async function runTick() {
  log("tick_started");
  const lockAcquired=await acquireLock();
  if (!lockAcquired) {
    log("tick_lock_skipped");
    return {skipped:"worker_locked"};
  }
  log("tick_lock_acquired");
  try {
    const row=await getConfig(),config=row.public_config||{},secrets=decryptSecrets(row.encrypted_secrets),credentials=getCredentials(secrets);
    if (!credentials.botToken) throw new Error("Saved Telegram bot token field not recognized; encrypted secrets preserved");
    const collection=await collectSources(config);
    let ai={analyzed:0,quota:0};
    if (credentials.openRouterKey) {
      const lastAi=await getRuntime("last_ai_request_at");
      const aiWindowElapsed=!lastAi || Date.now()-new Date(lastAi).getTime()>=45*1000;
      if(aiWindowElapsed) ai=await analyzeBatch(credentials.openRouterKey,config);
      else log("ai_pacing_wait",{nextEligibleAt:new Date(new Date(lastAi).getTime()+45*1000).toISOString()});
    } else log("openrouter_key_missing",{secret_fields:Object.keys(secrets).map(normalizeKey)});
    const urgentPublished=await publishUrgent(credentials.botToken,config.target_channel,credentials);
    const scheduledAssigned=await scheduleQueuedPosts();
    const result={ok:true,collection,ai,urgentPublished,scheduledAssigned};
    log("tick_complete",result);
    return result;
  } finally { await releaseLock(); }
}
async function acquireAiLock() {
  const rows=await query("UPDATE public.news_ai_worker_lock SET locked_until=now()+interval '8 minutes' WHERE id=true AND locked_until<now() RETURNING id");
  return rows.length>0;
}
async function releaseAiLock() {
  await query("UPDATE public.news_ai_worker_lock SET locked_until='-infinity' WHERE id=true");
}
async function runCollectionTick() {
  const workerRunAt=new Date().toISOString();
  await setRuntime("worker_collector_last_run_at",workerRunAt);
  const lockAcquired=await acquireLock();
  if(!lockAcquired) {
    log("collector_lock_skipped");
    return {skipped:"collector_locked"};
  }
  try {
    const row=await getConfig(),config=row.public_config||{};
    const telegramSources=Array.isArray(config.sources)?config.sources.map(v=>String(v).replace(/^@/,"").trim()).filter(Boolean):[];
    const rssSources=Array.isArray(config.rss_sources)?config.rss_sources.map(v=>String(v).trim()).filter(Boolean):[];
    const allSources=[];
    for(const value of telegramSources)allSources.push({type:"telegram",value,key:value});
    const failures=[];
    for(const value of rssSources) {
      try { allSources.push({type:"rss",value,key:rssSourceDescriptor(value).source}); }
      catch(error) { failures.push({source:value,error:String(error.message||error).slice(0,180)}); }
    }
    if(!allSources.length) {
      await setRuntime("worker_collector_last_success_at",new Date().toISOString());
      return {ok:true,checked:0,fetched:0,reason:"no_sources"};
    }
    const cursorRaw=await getRuntime("source_collection_cursor");
    let cursor=((Number(cursorRaw)||0)%allSources.length+allSources.length)%allSources.length;
    const sourceBudget=allSources.length;
    const scanned=[];
    let inserted=0,checked=0,pages=0,fetched=0;
    const startedAt=Date.now();
    for(let offset=0;offset<sourceBudget;offset++) {
      const entry=allSources[cursor],source=entry.key;
      try {
        if(entry.type==="rss") {
          const result=await collectRssSource(entry.value);
          scanned.push(source);checked++;inserted+=Number(result.inserted||0);fetched+=Number(result.fetched||0);pages++;
          log("collector_source_scanned",{source,type:"rss",fetched:Number(result.fetched||0),inserted:Number(result.inserted||0),checked:1,pages:1});
        } else {
          const result=await collectSources({...config,sources:[entry.value]});
          scanned.push(source);checked+=Number(result?.checked||0);inserted+=Number(result?.inserted||0);
          fetched+=Number(result?.postsFetched||0);pages+=Number(result?.pages||0);
          if(Array.isArray(result?.failed))failures.push(...result.failed.map(item=>({source,...item})));
          log("collector_source_scanned",{source,type:"telegram",fetched:Number(result?.postsFetched||0),inserted:Number(result?.inserted||0),checked:Number(result?.checked||0),pages:Number(result?.pages||0)});
        }
      } catch(error) {
        const message=String(error.message||error).slice(0,180);
        failures.push({source,error:message});
        log("collector_source_failed",{source,error:message});
      }
      cursor=(cursor+1)%allSources.length;
      await setRuntime("source_collection_cursor",String(cursor));
      if(Date.now()-startedAt>50_000) {
        log("collector_time_budget_reached",{elapsedMs:Date.now()-startedAt,scanned:scanned.length,sourceBudget});
        break;
      }
    }
    const result={ok:true,scanned,sourceBudget,inserted,checked,fetched,pages,failed:failures,nextSource:allSources[cursor]?.key||null,elapsedMs:Date.now()-startedAt};
    log("collector_adaptive_sweep_complete",result);
    await recordPipelineMetric("source_collection",{elapsedMs:result.elapsedMs,details:{sourceBudget,scanned:scanned.length,inserted,checked,fetched,pages,failed:failures.length}});
    await setRuntime("worker_collector_last_success_at",new Date().toISOString());
    return result;
  } finally { await releaseLock(); }
}
function adaptiveAiPassBudget(backlog,oldestAgeSeconds) {
  const depth=Math.max(0,Number(backlog)||0),age=Math.max(0,Number(oldestAgeSeconds)||0);
  const pressure=depth+Math.min(24,Math.floor(age/60)*2);
  if(pressure>=36) return 4;
  if(pressure>=18) return 3;
  if(depth>=7||age>=5*60) return 2;
  return 1;
}
function isKyruneDailyQuotaError(message) {
  return /pool_quota_exhausted|pool_empty|quota_exhausted|daily_limit_reached|daily free allocation|daily request cap|free requests? (?:are )?(?:used|exhausted)|HTTP 403|all.{0,20}keys.{0,20}exhausted/i.test(String(message||""));
}
function isKyruneTimeoutError(message) {
  return /timed? ?out|operation was aborted|aborterror/i.test(String(message||""));
}
function kyruneModelCooldownKey(model) {
  return "kyrune_model_cooldown_"+String(model||"").toLowerCase().replace(/[^a-z0-9._-]/g,"_");
}
function isKyruneTransientError(message) {
  return /HTTP 429|rate.?limit|too many requests|fetch failed|ECONN|HTTP 5\d\d|network error/i.test(String(message||""));
}
async function runAiBacklogTick() {
  const workerRunAt=new Date().toISOString();
  await setRuntime("worker_ai_last_run_at",workerRunAt);
  const before=await query("SELECT count(*)::int AS count,EXTRACT(EPOCH FROM (now()-MIN(posted_at)))::int AS oldest_age_seconds FROM public.news_posts WHERE status='new'");
  const remainingBefore=Number(before[0]?.count||0);
  const oldestBefore=Number(before[0]?.oldest_age_seconds||0);
  if(!remainingBefore) {
    await setRuntime("worker_ai_last_success_at",new Date().toISOString());
    log("ai_worker_queue_empty",{scheduledMaintenance:true});
    return {ok:true,complete:true,remaining:0};
  }
  const lockAcquired=await acquireAiLock();
  if(!lockAcquired) {
    log("ai_worker_lock_skipped",{remaining:remainingBefore});
    return {skipped:"ai_worker_locked",remaining:remainingBefore};
  }
  try {
    const row=await getConfig(),config=row.public_config||{},secrets=decryptSecrets(row.encrypted_secrets),credentials=getCredentials(secrets);
    const initialOpenQuota=await getQuota("openrouter"),initialKyruneQuota=await getQuota("kyrune"),initialBaseQuota=await getQuota("kyrune_base");
    const totalQuota=initialOpenQuota.used+initialKyruneQuota.used+initialBaseQuota.used;
    if(totalQuota>=DAILY_AI_LIMIT) {
      log("ai_combined_quota_reached",{used:totalQuota,limit:DAILY_AI_LIMIT,openrouter:initialOpenQuota.used,kyruneMini:initialKyruneQuota.used,kyruneBase:initialBaseQuota.used,remaining:remainingBefore});
      return {ok:true,waitingForDailyReset:true,remaining:remainingBefore,quota:totalQuota,limit:DAILY_AI_LIMIT};
    }
    const now=Date.now(),dayStart=Date.UTC(new Date(now).getUTCFullYear(),new Date(now).getUTCMonth(),new Date(now).getUTCDate());
    const allowedByNow=Math.min(DAILY_AI_LIMIT,Math.floor((now-dayStart)/86400000*DAILY_AI_LIMIT)+1);
    const backlogOverride=remainingBefore>=3||oldestBefore>=2*60;
    if(totalQuota>=allowedByNow&&!backlogOverride) {
      const nextEligibleAt=new Date(dayStart+(totalQuota/DAILY_AI_LIMIT)*86400000).toISOString();
      log("ai_combined_quota_pacing_wait",{used:totalQuota,allowedByNow,remaining:remainingBefore,nextEligibleAt});
      return {ok:true,pacing:true,remaining:remainingBefore,quota:totalQuota,nextEligibleAt};
    }
    const maxPasses=adaptiveAiPassBudget(remainingBefore,oldestBefore);
    let preferredModel=String(await getRuntime("kyrune_last_good_model")||"kyrune-mini-1.0-free");
    const modelOrder=kyruneModelOrder("news_analysis_editorial",preferredModel);
    const miniPauseRaw=await getRuntime("kyrune_pool_paused_until");
    const basePauseRaw=await getRuntime("kyrune_base_pool_paused_until");
    const providerPauseRaw=await getRuntime("kyrune_provider_paused_until");
    let miniPauseUntil=miniPauseRaw?Date.parse(miniPauseRaw):0;
    let basePauseUntil=basePauseRaw?Date.parse(basePauseRaw):0;
    let miniBlocked=Number.isFinite(miniPauseUntil)&&miniPauseUntil>Date.now();
    let baseBlocked=Number.isFinite(basePauseUntil)&&basePauseUntil>Date.now();
    let providerBlocked=Boolean(providerPauseRaw&&Date.parse(providerPauseRaw)>Date.now());
    let passes=0,totalAnalyzed=0,providerUsed="none";
    const batches=[];
    let lastFailure="";
    let timedOutModels=0;
    for(let pass=0;pass<maxPasses;pass++) {
      const countRows=await query("SELECT count(*)::int AS count FROM public.news_posts WHERE status='new'");
      const remaining=Number(countRows[0]?.count||0);
      if(!remaining)break;
      let batchResult=null,batchProvider="";
      for(const model of modelOrder) {
        if(providerBlocked)break;
        const isMini=kyruneQuotaBucket(model)==="kyrune";
        if((isMini&&miniBlocked)||(!isMini&&baseBlocked))continue;
        const quotaType=isMini?"kyrune":"kyrune_base";
        const modelLimit=isMini?KYRUNE_POOL_DAILY_LIMIT:KYRUNE_BASE_MODEL_DAILY_LIMIT;
        const latest=await getQuota(quotaType);
        if(latest.used>=modelLimit) {
          if(isMini)miniBlocked=true;else baseBlocked=true;
          log("kyrune_model_pool_limit_reached",{model,quotaType,used:latest.used,limit:modelLimit});
          continue;
        }
        const modelPauseRaw=await getRuntime(kyruneModelCooldownKey(model));
        const modelPause=modelPauseRaw?Date.parse(modelPauseRaw):0;
        if(Number.isFinite(modelPause)&&modelPause>Date.now()) {
          log("kyrune_model_temporarily_skipped",{model,cooldownUntil:new Date(modelPause).toISOString()});
          continue;
        }
        try {
          const result=await analyzeBatch(null,config,"kyrune",model);
          if(result?.analyzed>0) {
            batchResult=result;batchProvider="kyrune";preferredModel=model;
            await setRuntime("kyrune_last_good_model",model);
            await setRuntime(kyruneModelCooldownKey(model),"");
            if(isMini)await setRuntime("kyrune_pool_paused_until","");
            else await setRuntime("kyrune_base_pool_paused_until","");
            break;
          }
          if(result?.reason==="daily_limit") {
            if(isMini)miniBlocked=true;else baseBlocked=true;
            continue;
          }
          if(result?.analyzed===0) {
            batchResult=result;batchProvider="kyrune";
            break;
          }
        } catch(error) {
          lastFailure=String(error.message||error).slice(0,260);
          if(isKyruneDailyQuotaError(lastFailure)) {
            const resetAt=nextUtcQuotaReset();
            if(isMini) {
              miniBlocked=true;miniPauseUntil=Date.parse(resetAt);
              await setRuntime("kyrune_pool_paused_until",resetAt);
              log("kyrune_mini_pool_daily_quota_reached",{model,error:lastFailure,pauseUntil:resetAt});
            } else {
              baseBlocked=true;basePauseUntil=Date.parse(resetAt);
              await setRuntime("kyrune_base_pool_paused_until",resetAt);
              log("kyrune_base_model_pool_daily_quota_reached",{model,error:lastFailure,pauseUntil:resetAt});
            }
            continue;
          }
          if(isKyruneTimeoutError(lastFailure)) {
            timedOutModels++;
            const modelCooldownUntil=Date.now()+3*60*1000;
            await setRuntime(kyruneModelCooldownKey(model),new Date(modelCooldownUntil).toISOString());
            log("kyrune_model_timeout_cooldown",{model,error:lastFailure,cooldownUntil:new Date(modelCooldownUntil).toISOString(),tryingNextModel:true});
            continue;
          }
          if(isKyruneTransientError(lastFailure)) {
            providerBlocked=true;
            const cooldownUntil=new Date(Date.now()+90_000).toISOString();
            await setRuntime("kyrune_provider_paused_until",cooldownUntil);
            log("kyrune_provider_short_cooldown",{model,error:lastFailure,pauseUntil:cooldownUntil});
            break;
          }
          log("kyrune_model_output_rejected",{model,error:lastFailure,tryingNextModel:true});
        }
      }
      const latestOpen=await getQuota("openrouter");
      if(!batchResult&&credentials.openRouterKey&&latestOpen.used<OPENROUTER_DAILY_LIMIT) {
        try {
          batchResult=await analyzeBatch(credentials.openRouterKey,config,"openrouter");
          batchProvider="openrouter";
        } catch(error) {
          lastFailure=String(error.message||error).slice(0,260);
          log("openrouter_fallback_failed",{error:lastFailure,remaining});
        }
      }
      if(!batchResult||Number(batchResult.analyzed||0)<=0) {
        log("ai_adaptive_pass_stopped",{pass:pass+1,maxPasses,remaining,lastFailure,miniBlocked,baseBlocked,providerBlocked,preferredModel,timedOutModels});
        break;
      }
      passes++;
      totalAnalyzed+=Number(batchResult.analyzed||0);
      providerUsed=batchProvider;
      batches.push({pass:passes,provider:batchProvider,model:batchResult.model||null,quotaProvider:batchResult.quotaProvider||null,analyzed:Number(batchResult.analyzed||0),quota:Number(batchResult.quota||0)});
      const afterRows=await query("SELECT count(*)::int AS count FROM public.news_posts WHERE status='new'");
      const afterRemaining=Number(afterRows[0]?.count||0);
      log("ai_adaptive_pass_complete",{pass:passes,maxPasses,initialBacklog:remainingBefore,processed:Number(batchResult.analyzed||0),remaining:afterRemaining,provider:batchProvider,model:batchResult.model||null});
      if(afterRemaining===0)break;
    }
    const urgentPublished=credentials.botToken?await publishUrgent(credentials.botToken,config.target_channel,credentials):0;
    const scheduledAssigned=await scheduleQueuedPosts();
    const after=await query("SELECT count(*)::int AS count,EXTRACT(EPOCH FROM (now()-MIN(posted_at)))::int AS oldest_age_seconds FROM public.news_posts WHERE status='new'");
    const remaining=Number(after[0]?.count||0),oldestAgeSeconds=Number(after[0]?.oldest_age_seconds||0);
    const latestOpen=await getQuota("openrouter"),latestKyrune=await getQuota("kyrune"),latestBase=await getQuota("kyrune_base");
    const result={
      ok:true,passes,maxPasses,analyzed:totalAnalyzed,batches,provider:providerUsed,
      urgentPublished,scheduledAssigned,remaining,oldestAgeSeconds,complete:remaining===0,
      quota:{
        kyruneMiniUsed:latestKyrune.used,kyruneMiniLimit:KYRUNE_POOL_DAILY_LIMIT,
        kyruneBaseUsed:latestBase.used,kyruneBaseLimit:KYRUNE_BASE_MODEL_DAILY_LIMIT,
        openrouterUsed:latestOpen.used,openrouterLimit:OPENROUTER_DAILY_LIMIT
      },
      miniPoolPausedUntil:miniBlocked&&miniPauseUntil?new Date(miniPauseUntil).toISOString():null,
      basePoolPausedUntil:baseBlocked&&basePauseUntil?new Date(basePauseUntil).toISOString():null,
      providerBlocked
    };
    if(remaining>0)log("ai_adaptive_backlog_remains",{remaining,oldestAgeSeconds,passes,maxPasses,quota:result.quota});
    log("ai_worker_tick_complete",result);
    await recordPipelineMetric("ai_worker_tick",{provider:providerUsed,details:{remaining,passes,maxPasses,quota:result.quota}});
    await setRuntime("worker_ai_last_success_at",new Date().toISOString());
    return result;
  } catch(error) {
    const message=String(error.message||error).slice(0,300);
    log("ai_worker_tick_failed",{error:message});
    return {ok:false,error:message,remaining:remainingBefore};
  } finally { await releaseAiLock(); }
}

async function diagnostic() {
  const report={database:false,decrypt:false,telegram:false,openrouter:false,sources:{}};
  await query("SELECT 1 AS ok");report.database=true;
  const row=await getConfig(),secrets=decryptSecrets(row.encrypted_secrets),credentials=getCredentials(secrets);
  report.decrypt=true;
  report.config={model:row.public_config?.model||DEFAULT_MODEL,channelConfigured:Boolean(row.public_config?.target_channel),
    sourceCount:Array.isArray(row.public_config?.sources)?row.public_config.sources.length:0,
    secretFields:Object.keys(secrets).map(normalizeKey),botTokenFound:Boolean(credentials.botToken),openRouterKeyFound:Boolean(credentials.openRouterKey),
    telegramApiIdFound:Boolean(credentials.telegramApiId),telegramApiHashFound:Boolean(credentials.telegramApiHash)};
  let botIdentity=null;
  if (credentials.botToken) {
    try {
      const response=await fetch("https://api.telegram.org/bot"+credentials.botToken+"/getMe",{signal:AbortSignal.timeout(15000)});
      const data=await response.json();
      report.telegram=Boolean(data.ok);
      report.telegramBot=data.ok?data.result.username:"getMe failed";
      if (data.ok) botIdentity=data.result;
    } catch(error) { report.telegramError=String(error.message||error).slice(0,180); }
    if (botIdentity && row.public_config?.target_channel) {
      try {
        const base="https://api.telegram.org/bot"+credentials.botToken+"/";
        const chatResponse=await fetch(base+"getChat",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:row.public_config.target_channel}),signal:AbortSignal.timeout(15000)});
        const chatData=await chatResponse.json();
        if (!chatData.ok) report.channel={ok:false,error:String(chatData.description||"getChat failed").slice(0,160)};
        else {
          const memberResponse=await fetch(base+"getChatMember",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({chat_id:row.public_config.target_channel,user_id:botIdentity.id}),signal:AbortSignal.timeout(15000)});
          const memberData=await memberResponse.json();
          report.channel={
            ok:Boolean(memberData.ok),
            title:chatData.result.title||chatData.result.username||row.public_config.target_channel,
            type:chatData.result.type,
            status:memberData.ok?memberData.result.status:"unknown",
            canPostMessages:memberData.ok?(memberData.result.status==="creator" || memberData.result.status==="administrator" && memberData.result.can_post_messages!==false):false,
            error:memberData.ok?null:String(memberData.description||"getChatMember failed").slice(0,160)
          };
        }
      } catch(error) { report.channel={ok:false,error:String(error.message||error).slice(0,160)}; }
    }
  }
  if (credentials.openRouterKey) {
    try {const content=await openRouterChat(credentials.openRouterKey,row.public_config?.model||DEFAULT_MODEL,[{role:"user",content:"Ответь ровно одним словом: OK"}],128);report.openrouter=Boolean(content);}
    catch(error){report.openrouterError=String(error.message||error).slice(0,240);}
  }
  for (const source of (Array.isArray(row.public_config?.sources)?row.public_config.sources:[])) {
    try {
      const clean=String(source).replace(/^@/,"");
      const posts=await fetchSource(clean);
      const item={ok:true,recentPosts:posts.length,postsWithMedia:posts.filter(p=>p.media_url).length};
      if (!posts.length) {
        const response=await fetch("https://t.me/s/"+encodeURIComponent(clean),{headers:{"user-agent":"Mozilla/5.0 (compatible; RBNAgency/2.0)"},signal:AbortSignal.timeout(15000)});
        const html=await response.text();
        item.postReferences=(html.match(/data-post="/g)||[]).length;
        item.textBlocks=(html.match(/tgme_widget_message_text/g)||[]).length;
      }
      report.sources[source]=item;
    } catch(error) { report.sources[source]={ok:false,error:String(error.message||error).slice(0,160)}; }
  }
  log("diagnostic_complete",report);return report;
}
function setupHtml() { return "<!doctype html>\n<html lang=\"ru\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width,initial-scale=1\"><title>RBN Agency · Панель</title>\n<style>\n:root{color-scheme:dark;font-family:Inter,system-ui,Arial,sans-serif;background:#0a1018;color:#edf2f7}*{box-sizing:border-box}body{margin:0;background:radial-gradient(circle at 75% 0,#17314a 0,transparent 35%),#0a1018;min-height:100vh;padding:32px 16px}.wrap{max-width:860px;margin:0 auto}.brand{display:flex;align-items:center;gap:14px;margin-bottom:26px}.logo{width:46px;height:46px;border-radius:14px;background:#d7e9f9;color:#10243a;display:grid;place-items:center;font-weight:900;font-size:19px}.muted{color:#92a5b8}.panel{background:#111c29;border:1px solid #25384a;border-radius:18px;padding:24px;box-shadow:0 20px 70px #0005}h1{font-size:23px;margin:0 0 6px}h2{font-size:17px;margin:0 0 16px}label{display:block;color:#aabaca;font-size:13px;margin:15px 0 7px}input,textarea{width:100%;background:#0b1520;border:1px solid #2b4054;color:#edf2f7;border-radius:10px;padding:12px;font:inherit}textarea{min-height:95px;resize:vertical}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:14px}.btn{border:0;border-radius:10px;padding:12px 17px;background:#d7e9f9;color:#10243a;font-weight:750;cursor:pointer;margin-top:18px}.btn.alt{background:#22384b;color:#edf2f7}.status{border:1px solid #2b4054;background:#0c1722;padding:12px;border-radius:12px;margin:14px 0;line-height:1.55}.ok{color:#86e3ae}.bad{color:#ff9b9b}.hidden{display:none}.row{display:flex;gap:10px;justify-content:space-between;align-items:center;flex-wrap:wrap}.hint{font-size:12px;color:#8298ac;line-height:1.5}.msg{font-size:13px;margin-top:12px;min-height:20px}@media(max-width:600px){.grid{grid-template-columns:1fr}.panel{padding:18px}}\n</style></head><body><main class=\"wrap\"><div class=\"brand\"><div class=\"logo\">RBN</div><div><h1>RBN Agency</h1><div class=\"muted\">Автоматическая редакция новостей</div></div></div>\n<section id=\"login\" class=\"panel\"><h2>Вход в панель</h2><form id=\"loginForm\"><label for=\"password\">Пароль администратора</label><input id=\"password\" type=\"password\" autocomplete=\"current-password\" required><button class=\"btn\" type=\"submit\">Войти</button></form><div id=\"loginMsg\" class=\"msg\"></div></section>\n<section id=\"dashboard\" class=\"panel hidden\"><div class=\"row\"><div><h2>Настройки мониторинга</h2><div class=\"muted\" id=\"statusLine\">Загрузка...</div></div><button id=\"logout\" class=\"btn alt\" type=\"button\">Выйти</button></div><div class=\"status\" id=\"health\">Проверка состояния...</div>\n<form id=\"settings\"><label>Канал публикации</label><input id=\"target_channel\" required><label>Публичные Telegram-источники, по одному на строку</label><textarea id=\"sources\"></textarea><div class=\"grid\"><div><label>Резервная модель OpenRouter</label><input id=\"model\"></div><div><label>Интервал новостных карточек, минуты</label><input id=\"digest_interval_minutes\" type=\"number\" min=\"1\" max=\"24\"></div><div><label>Порог важности (0-10)</label><input id=\"min_importance\" type=\"number\" min=\"0\" max=\"10\"></div><div><label>Порог срочности (0-10)</label><input id=\"urgent_importance\" type=\"number\" min=\"1\" max=\"10\"></div><div><label>Проверка источников, минуты</label><input id=\"poll_interval_minutes\" type=\"number\" min=\"5\" max=\"60\"></div></div><p class=\"hint\">API-ключи и токен бота хранятся отдельно в зашифрованном виде и не отображаются в браузере. Бесплатная модель не гарантирует постоянную доступность. Сопоставление выполняется по новым сообщениям отслеживаемых каналов; полноценная внешняя веб-проверка не включена.</p><button class=\"btn\" type=\"submit\">Сохранить настройки</button><button class=\"btn alt\" id=\"refresh\" type=\"button\">Обновить статус</button></form><div id=\"saveMsg\" class=\"msg\"></div><form id=\"cloudflareSettings\"><h2 style=\"margin-top:24px\">Фотографии и ИИ-иллюстрации</h2><label>Cloudflare Account ID</label><input id=\"cfAccountId\" autocomplete=\"off\" placeholder=\"32 символа\"><label>Cloudflare Workers AI API Token</label><input id=\"cfApiToken\" type=\"password\" autocomplete=\"off\" placeholder=\"Вставь API Token\"><p class=\"hint\">Приоритет: фото исходной публикации → подходящее фото Wikimedia Commons со свободной лицензией → оригинальная ИИ-иллюстрация с явной пометкой. Все фото загружаются сервером RBN в Telegram файлом. Если подходящее реальное фото не найдено, при настроенном Cloudflare Workers AI создаётся иллюстрация; случайные стоковые изображения не используются.</p><button class=\"btn\" type=\"submit\">Сохранить доступ Cloudflare</button><div id=\"cloudflareMsg\" class=\"msg\"></div></form></section>\n</main><script>\nconst el=id=>document.getElementById(id);\nasync function api(url,body){const r=await fetch(url,{method:body?'POST':'GET',headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined,credentials:'same-origin'});let d={};try{d=await r.json()}catch{}if(!r.ok)throw new Error(d.error||('HTTP '+r.status));return d}\nasync function status(){const d=await api('/api/status');el('health').innerHTML='База данных: <b class=\"'+(d.database?'ok':'bad')+'\">'+(d.database?'подключена':'ошибка')+'</b><br>Ключи: '+(d.botToken?'Telegram ✓':'Telegram не найден')+' · '+(d.openRouterKey?'OpenRouter ✓':'OpenRouter не найден')+'<br>Сборщик: '+d.posts.new+' новых · '+d.posts.scheduled+' запланировано · '+d.posts.publishing+' отправляется · '+d.posts.published+' опубликовано<br>Источников: '+d.sources.length+'<br>ИИ сегодня: '+d.aiRequests+' / '+d.aiLimit+' · Kyrune Mini '+d.kyruneRequests+'/'+d.kyruneLimit+' (осталось '+d.kyruneRemaining+') · другие Kyrune '+d.kyruneBaseRequests+'/'+d.kyruneBaseLimit+' (осталось '+d.kyruneBaseRemaining+') · OpenRouter '+d.openRouterRequests+'/'+d.openRouterLimit+'<br>Очередь: '+d.posts.new+' новых · '+d.posts.queued+' в очереди · '+d.posts.scheduled+' по расписанию · старейшая готовая новость '+Math.floor((d.pipeline.oldestQueuedAgeSeconds||0)/60)+' мин<br>Следующая публикация: '+(d.pipeline.nextScheduledAt||'не назначена')+'<br>Метрик пайплайна за час: '+d.pipeline.metricsLastHour+'<br>Рабочие процессы: сбор '+(d.pipeline.workers.collectorLastSuccess||'ещё не запускался')+' · AI '+(d.pipeline.workers.aiLastSuccess||'ещё не запускался')+' · публикация '+(d.pipeline.workers.publisherLastSuccess||'ещё не запускалась')+'<br>Изображения: '+d.cloudflareImagesUsed+' / '+d.cloudflareImagesLimit+' за сегодня'+(d.cloudflareConfigured?' · Cloudflare Images ✓':' · Cloudflare не настроен');el('statusLine').textContent='Модель: '+d.model+' · канал: '+d.channel}\nasync function load(){try{const d=await api('/api/config');el('target_channel').value=d.target_channel||'';el('sources').value=(d.sources||[]).join('\\n');el('model').value=d.model||'openrouter/free';for(const k of ['digest_interval_minutes','min_importance','urgent_importance','poll_interval_minutes'])el(k).value=d[k]??'';await status()}catch(e){el('saveMsg').textContent=e.message}}\nel('loginForm').addEventListener('submit',async e=>{e.preventDefault();try{await api('/api/login',{password:el('password').value});el('login').classList.add('hidden');el('dashboard').classList.remove('hidden');await load()}catch(e){el('loginMsg').textContent=e.message;el('password').value=''}});\nel('settings').addEventListener('submit',async e=>{e.preventDefault();try{await api('/api/config',{target_channel:el('target_channel').value.trim(),sources:el('sources').value.split(/\\n|,/).map(x=>x.trim().replace(/^@/,'')).filter(Boolean),model:el('model').value.trim(),digest_interval_minutes:Number(el('digest_interval_minutes').value),min_importance:Number(el('min_importance').value),urgent_importance:Number(el('urgent_importance').value),poll_interval_minutes:Number(el('poll_interval_minutes').value)});el('saveMsg').textContent='Настройки сохранены';await status()}catch(e){el('saveMsg').textContent=e.message}});\nel('cloudflareSettings').addEventListener('submit',async e=>{e.preventDefault();try{await api('/api/cloudflare-settings',{account_id:el('cfAccountId').value.trim(),api_token:el('cfApiToken').value.trim()});el('cfApiToken').value='';el('cloudflareMsg').textContent='Доступ Cloudflare сохранён. ИИ будет использоваться только если подходящих фотографий не найдено.';await status()}catch(e){el('cloudflareMsg').textContent=e.message}});\nel('refresh').addEventListener('click',()=>load().catch(e=>el('saveMsg').textContent=e.message));\nel('logout').addEventListener('click',async()=>{await api('/api/logout',{});location.reload()});\n(async()=>{try{const d=await api('/api/status');if(d.authenticated){el('login').classList.add('hidden');el('dashboard').classList.remove('hidden');await load()}}catch{}})();\n</script></body></html>"; }

async function apiStatus(request) {
  if (!sessionValid(request)) return json({authenticated:false},401);
  const rows=await query("SELECT status,count(*)::int AS count FROM public.news_posts GROUP BY status");
  const counts={new:0,queued:0,scheduled:0,publishing:0,published:0,skipped:0,urgent_pending:0};
  for (const row of rows) counts[row.status]=Number(row.count);
  const configRow=await getConfig(),secrets=decryptSecrets(configRow.encrypted_secrets),creds=getCredentials(secrets);
  const openRouterQuota=await getQuota("openrouter");
  const kyruneQuota=await getQuota("kyrune");
  const kyruneBaseQuota=await getQuota("kyrune_base");
  const imageQuota=await getRuntime("cloudflare_images_daily_"+new Date().toISOString().slice(0,10));
  const pipelineRows=await query(`
    SELECT
      (SELECT EXTRACT(EPOCH FROM (now()-MIN(posted_at)))::int FROM public.news_posts WHERE status='new') AS oldest_new_age_seconds,
      (SELECT EXTRACT(EPOCH FROM (now()-MIN(posted_at)))::int FROM public.news_posts WHERE status IN ('queued','scheduled')) AS oldest_queued_age_seconds,
      (SELECT MIN(scheduled_at) FROM public.news_posts WHERE status='scheduled') AS next_scheduled_at,
      (SELECT count(*)::int FROM public.news_pipeline_metrics WHERE created_at>=now()-interval '1 hour') AS metrics_last_hour,
      (SELECT MAX(created_at) FROM public.news_pipeline_metrics WHERE stage='adaptive_scheduler') AS scheduler_last_run
  `);
  const pipeline=pipelineRows[0]||{};
  const workers={
    collectorLastRun:await getRuntime("worker_collector_last_run_at"),
    collectorLastSuccess:await getRuntime("worker_collector_last_success_at"),
    aiLastRun:await getRuntime("worker_ai_last_run_at"),
    aiLastSuccess:await getRuntime("worker_ai_last_success_at"),
    publisherLastRun:await getRuntime("worker_publisher_last_run_at"),
    publisherLastSuccess:await getRuntime("worker_publisher_last_success_at")
  };
  const aiRequests=openRouterQuota.used+kyruneQuota.used+kyruneBaseQuota.used;
  return json({authenticated:true,database:true,botToken:Boolean(creds.botToken),openRouterKey:Boolean(creds.openRouterKey),
    cloudflareConfigured:Boolean(creds.cloudflareApiToken&&creds.cloudflareAccountId),
    cloudflareImagesUsed:Number(imageQuota)||0,cloudflareImagesLimit:CLOUDFLARE_IMAGE_DAILY_LIMIT,
    model:configRow.public_config?.model||DEFAULT_MODEL,channel:configRow.public_config?.target_channel||"",posts:counts,
    aiRequests,aiLimit:DAILY_AI_LIMIT,
    openRouterRequests:openRouterQuota.used,openRouterLimit:OPENROUTER_DAILY_LIMIT,
    kyruneRequests:kyruneQuota.used,kyruneLimit:KYRUNE_POOL_DAILY_LIMIT,
    kyruneRemaining:Math.max(0,KYRUNE_POOL_DAILY_LIMIT-kyruneQuota.used),
    kyruneBaseRequests:kyruneBaseQuota.used,kyruneBaseLimit:KYRUNE_BASE_MODEL_DAILY_LIMIT,
    kyruneBaseRemaining:Math.max(0,KYRUNE_BASE_MODEL_DAILY_LIMIT-kyruneBaseQuota.used),
    pipeline:{
      oldestNewAgeSeconds:Number(pipeline.oldest_new_age_seconds||0),
      oldestQueuedAgeSeconds:Number(pipeline.oldest_queued_age_seconds||0),
      nextScheduledAt:pipeline.next_scheduled_at||null,
      metricsLastHour:Number(pipeline.metrics_last_hour||0),
      schedulerLastRun:pipeline.scheduler_last_run||null,
      workers
    },
    sources:Array.isArray(configRow.public_config?.sources)?configRow.public_config.sources:[]});
}
async function handle(request) {
  const url=new URL(request.url);
  let path=String(url.pathname||"/");
  while (path.length>1 && path.endsWith("/")) path=path.slice(0,-1);
  const neonInvocationId=request.headers.get("x-neon-trigger-invocation-id") || "";
  const loggedPath=path.startsWith("/internal/")?"/internal/[redacted]":path;
  log("request_received",{method:request.method,path:loggedPath,triggerHeaderPresent:Boolean(neonInvocationId),contentType:request.headers.get("content-type")||null});
  if (request.method==="POST" && neonInvocationId) {
    let envelope={};
    try { envelope=await request.clone().json(); } catch {}
    if (!envelope || envelope.invocation_id!==neonInvocationId || envelope.trigger?.type!=="schedule") {
      log("trigger_delivery_rejected",{headerPresent:true,bodyMatches:Boolean(envelope && envelope.invocation_id===neonInvocationId),triggerType:envelope?.trigger?.type || null});
      return json({ok:false,error:"Invalid Neon trigger delivery"},401);
    }
    const triggerName=String(envelope.trigger?.name||"");
    const scheduledAtValue=String(envelope.data?.scheduled_at||"");
    const scheduledAtMs=Date.parse(scheduledAtValue);
    log("trigger_delivery_verified",{triggerId:envelope.trigger?.id || null,triggerName,scheduledAt:scheduledAtValue||null});
    const minuteWorkerNames=["news-ai-worker-1m","news-ai-worker-5m","news-publisher-1m","news-collector-1m"];
    const triggerAgeMs=Number.isFinite(scheduledAtMs)?Date.now()-scheduledAtMs:0;
    if(minuteWorkerNames.includes(triggerName)&&triggerAgeMs>90_000) {
      log("stale_scheduled_trigger_skipped",{triggerName,scheduledAt:scheduledAtValue,ageSeconds:Math.round(triggerAgeMs/1000)});
      return json({ok:true,invocationId:neonInvocationId,skipped:"stale_scheduled_trigger",ageSeconds:Math.round(triggerAgeMs/1000)});
    }
    try {
      const token=await internalRouteToken();
      const result=triggerName==="news-daily-digest-test-pin"
        ? await runPinnedTest()
        : triggerName.startsWith("news-daily-digest-22-")
          ? await runDailyDigest()
        : triggerName==="news-publisher-1m"
          ? await runPublicationTick()
          : triggerName==="news-collector-1m"
            ? await runCollectionTick()
            : (triggerName==="news-ai-worker-1m"||triggerName==="news-ai-worker-5m")
              ? await runAiBacklogTick()
              : token && path==="/internal/publish/"+token
                ? await runPublicationTick()
                : token && path==="/internal/collect/"+token
                  ? await runCollectionTick()
                  : token && path==="/internal/ai-boost/"+token
                    ? await runAiBacklogTick()
                    : await runTick();
      return json({ok:true,invocationId:neonInvocationId,result});
    } catch (error) {
      log("trigger_tick_failed",{path:loggedPath,error:String(error.message||error).slice(0,300)});
      return json({ok:false,error:String(error.message||error).slice(0,300)},500);
    }
  }
  if (path==="/__trigger_ping") {
    let envelope={};
    try { envelope=await request.clone().json(); } catch {}
    const invocationHeader=request.headers.get("x-neon-trigger-invocation-id") || "";
    log("trigger_ping",{
      method:request.method,
      headerPresent:Boolean(invocationHeader),
      bodyIdMatches:Boolean(invocationHeader && envelope?.invocation_id===invocationHeader),
      triggerId:envelope?.trigger?.id || null,
      triggerType:envelope?.trigger?.type || null,
      scheduledAt:envelope?.data?.scheduled_at || null
    });
    return json({ok:true,service:APP_NAME,probe:"no-db"});
  }
  if (path==="/"||path==="/setup") return new Response(setupHtml(),{headers:{"content-type":"text/html; charset=utf-8","cache-control":"no-store"}});
  if (path==="/health") {
    try {await query("SELECT 1 AS ok");const rows=await query("SELECT status,count(*)::int AS count FROM public.news_posts GROUP BY status");
      return json({ok:true,database:true,service:APP_NAME,version:"2.3.0",counts:Object.fromEntries(rows.map(r=>[r.status,Number(r.count)]))});}
    catch(error){return json({ok:false,error:String(error.message||error).slice(0,180)},503);}
  }
  if (path==="/api/login"&&request.method==="POST") {
    const body=await requestBody(request);
    if (!safeEqual(body.password,process.env.SETUP_PASSWORD)) return json({error:"Неверный пароль"},401);
    return json({ok:true},200,{"set-cookie":"rbn_session="+encodeURIComponent(sessionCookie())+"; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=86400"});
  }
  if (path==="/api/logout"&&request.method==="POST") return json({ok:true},200,{"set-cookie":"rbn_session=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0"});
  if (path==="/api/status") return apiStatus(request);
  if (path==="/api/config"&&request.method==="GET") {
    if (!sessionValid(request)) return json({error:"Требуется вход"},401);
    const row=await getConfig();return json(row.public_config||{});
  }
  if (path==="/api/cloudflare-settings"&&request.method==="GET") {
    if (!sessionValid(request)) return json({error:"Требуется вход"},401);
    const row=await getConfig(),credentials=getCredentials(decryptSecrets(row.encrypted_secrets));
    return json({configured:Boolean(credentials.cloudflareApiToken&&credentials.cloudflareAccountId)});
  }
  if (path==="/api/cloudflare-settings"&&request.method==="POST") {
    if (!sessionValid(request)) return json({error:"Требуется вход"},401);
    const body=await requestBody(request),row=await getConfig(),secrets=decryptSecrets(row.encrypted_secrets);
    const apiToken=typeof body.api_token==="string"?body.api_token.trim():"";
    const accountId=typeof body.account_id==="string"?body.account_id.trim():"";
    if(apiToken&&!/^[A-Za-z0-9_=-]{20,512}$/.test(apiToken))
      return json({error:"Проверь Cloudflare API Token: формат выглядит некорректным."},400);
    if(accountId&&!/^[a-f0-9]{32}$/i.test(accountId))
      return json({error:"Cloudflare Account ID должен состоять из 32 шестнадцатеричных символов."},400);
    if(apiToken) secrets.cloudflare_api_token=apiToken;
    if(accountId) secrets.cloudflare_account_id=accountId;
    if(!secrets.cloudflare_api_token||!secrets.cloudflare_account_id)
      return json({error:"Для включения изображений нужны и Cloudflare API Token, и Account ID."},400);
    await query("UPDATE public.news_app_config SET encrypted_secrets=$1,updated_at=now() WHERE id=true",[encryptSecrets(secrets)]);
    return json({ok:true,configured:true});
  }
  if (path==="/api/config"&&request.method==="POST") {
    if (!sessionValid(request)) return json({error:"Требуется вход"},401);
    const body=await requestBody(request),row=await getConfig(),cfg={...(row.public_config||{})};
    if (typeof body.target_channel==="string") cfg.target_channel=body.target_channel.trim();
    if (Array.isArray(body.sources)) cfg.sources=body.sources.map(v=>String(v).replace(/^@/,"").trim()).filter(Boolean).slice(0,40);
    if (typeof body.model==="string"&&body.model.trim()) cfg.model=body.model.trim();
    for (const key of ["digest_interval_minutes","min_importance","urgent_importance","poll_interval_minutes"]) if (body[key]!==undefined) cfg[key]=Number(body[key]);
    cfg.model=cfg.model||DEFAULT_MODEL;
    await query("UPDATE public.news_app_config SET public_config=$1::jsonb,updated_at=now() WHERE id=true",[JSON.stringify(cfg)]);
    return json({ok:true,config:cfg});
  }
  const routeToken = await internalRouteToken();
  const internalMethod = request.method==="POST" || request.method==="GET";
  const diagnosticMatch = Boolean(routeToken && path==="/internal/diagnostic/"+routeToken);
  const tickMatch = Boolean(routeToken && path==="/internal/tick/"+routeToken);
  const publishMatch = Boolean(routeToken && path==="/internal/publish/"+routeToken);
  const collectMatch = Boolean(routeToken && path==="/internal/collect/"+routeToken);
  const aiBoostMatch = Boolean(routeToken && path==="/internal/ai-boost/"+routeToken);
  if (path.startsWith("/internal/")) log("internal_route_probe",{method:request.method,tokenAvailable:Boolean(routeToken),diagnosticMatch,tickMatch,publishMatch,collectMatch,aiBoostMatch,pathLength:path.length});
  if (internalMethod && diagnosticMatch) {
    try {return json(await diagnostic());}
    catch(error){log("diagnostic_failed",{error:String(error.message||error).slice(0,240)});return json({ok:false,error:String(error.message||error).slice(0,240)},500);}
  }
  if (internalMethod && tickMatch) {
    log("internal_tick_route_matched",{method:request.method});
    try {return json(await runTick());}
    catch(error){log("tick_failed",{error:String(error.message||error).slice(0,300)});return json({ok:false,error:String(error.message||error).slice(0,300)},500);}
  }
  if (internalMethod && publishMatch) {
    try {return json(await runPublicationTick());}
    catch(error){log("publication_tick_failed",{error:String(error.message||error).slice(0,300)});return json({ok:false,error:String(error.message||error).slice(0,300)},500);}
  }
  if (internalMethod && collectMatch) {
    try {return json(await runCollectionTick());}
    catch(error){log("collector_tick_failed",{error:String(error.message||error).slice(0,300)});return json({ok:false,error:String(error.message||error).slice(0,300)},500);}
  }
  if (internalMethod && aiBoostMatch) {
    try {return json(await runAiBacklogTick());}
    catch(error){log("ai_boost_tick_failed",{error:String(error.message||error).slice(0,300)});return json({ok:false,error:String(error.message||error).slice(0,300)},500);}
  }
  return json({error:"Not found"},404);
}
export { normalizeAiResult, parseRssFeed, rssSourceDescriptor, normalizeNewsTopic, confidenceValue, normalizeEventEntities, normalizeEventDate, hasStructuredEventData, completeEventStructure, hasEditorialSourceAssessment, isAdministrativeTestContent, containsCjkContamination, isNonRussianEditorialItem, normalizeImageSearchQueries, storyTokenSet, storyEventProfile, findDuplicateStory, eventImageSubjectAnchors, imageCandidateScore, imageFallbackCandidateScore, topicImageFallbackSpec, imageQueryMatch, imageGeoCountrySet, imageHasGeographicConflict, buildExpandedImageQueries, appendPhotoCredit, buildEventFingerprint, adaptivePublicationGapSeconds, kyruneModelOrder, kyruneQuotaBucket, formatSingleMediaArticleCaption };
export default {fetch:handle};
