import * as catvod from "catvod";

const origin = "https://www.av01.media";
const api = origin + "/api/v1/";
const coverHost = "https://files.iw01.xyz";
const streamOrigin = "https://streaming.av01.media";
const mediaHost = "https://rental168.streamcdn.net";
const siteHeaders = {Origin: origin, Referer: origin + "/"};
const hlsMime = "application/vnd.apple.mpegurl";
const playerHlsMime = "application/x-mpegURL";
const pageSize = 24;
const legacy = typeof req === "function";
const BaseSpider = catvod.Spider || class {};
let geoCache;
let geoPending;
let activePlayback;
let currentAccess;
const pendingAccess = new Map();
const categories = {
    class: [
        {type_id: "hottest", type_name: "熱門"},
        {type_id: "tags", type_name: "分類"},
    ],
};

async function request(net, url, headers) {
    const options = {timeout: 8500, headers};
    const response = legacy ? await req(url, options) : await net.req(url, options);
    const status = Number(response?.code);
    if (!status) throw new Error("無法連線");
    if (status < 200 || status >= 300) throw new Error("HTTP " + status);
    return String(response.content ?? "");
}

async function getJson(net, path) {
    const content = await request(net, api + path, {Accept: "application/json"});
    try {
        return JSON.parse(content);
    } catch {
        throw new Error("伺服器未回傳 JSON");
    }
}

function queryString(values) {
    return Object.entries(values).map(([key, value]) =>
        encodeURIComponent(key) + "=" + encodeURIComponent(value)).join("&");
}

async function getGeo(net) {
    if (geoCache?.until > Date.now()) return geoCache;
    if (!geoPending) {
        geoPending = (async () => {
            const script = await request(net, coverHost + "/edge/geo.js", siteHeaders);
            const wrapper = script.match(/^\s*window\.av01_geo\s*=\s*(\{[\s\S]*\})\s*;?\s*$/);
            if (!wrapper) throw new Error("無法讀取 CDN 授權");
            const {token_v2, expires, ip, ttl, comp} = JSON.parse(wrapper[1]);
            if (!token_v2 || !expires || !ip) throw new Error("CDN 未提供授權");
            const until = Math.min(+expires * 1000, Date.now() + (Number(ttl) || 60) * 1000) - 15000;
            geoCache = {query: queryString({token_v2, expires, ip}), comp: comp === true, until};
            return geoCache;
        })().finally(() => { geoPending = undefined; });
    }
    return geoPending;
}

function numericId(value) {
    const id = String(value ?? "");
    return /^\d{1,20}$/.test(id) ? id : "";
}

function firstText(...values) {
    const value = values.find(item => typeof item === "string" && item.trim());
    return value ? value.trim() : "";
}

function translated(translations) {
    return firstText(translations?.tw, translations?.["zh-TW"], translations?.hk);
}

function cover(video, id, geo) {
    if (geo) return coverHost + "/covers/" + id + "/800.webp?" + geo.query;
    const url = firstText(video.cover_url, video.thumbnail_url, video.image_url, video.cover);
    return url.startsWith("https://") ? url : "";
}

function videoCard(video, geo) {
    const id = numericId(video.id ?? video.video_id);
    if (!id) return null;
    const code = firstText(video.code, video.video_code, video.number);
    const title = firstText(translated(video.title_translations), translated(video.name_translations),
        video.title, video.name, code, "影片 " + id);
    return {
        vod_id: id,
        vod_name: code && !title.toLowerCase().includes(code.toLowerCase()) ? code + " " + title : title,
        vod_pic: cover(video, id, geo),
    };
}

function tagCard(tag) {
    const id = numericId(tag.id ?? tag.tag_id);
    if (!id) return null;
    return {
        vod_id: "tag:" + id,
        vod_name: firstText(translated(tag.name_translations), tag.name, tag.title, "標籤 " + id),
        vod_tag: "folder",
    };
}

function listResult(data, page, key, mapCard) {
    const items = data?.[key];
    if (!Array.isArray(items)) throw new Error("清單欄位缺少 " + key);
    const list = items.filter(item => item && typeof item === "object").map(mapCard).filter(Boolean);
    if (items.length && !list.length) throw new Error("清單項目缺少識別碼");
    const total = Number(data.pagination?.total);
    const reportedPages = Number(data.pagination?.totalPages ?? data.pagination?.total_pages);
    const pagecount = reportedPages > 0 ? reportedPages
        : total > 0 ? Math.ceil(total / pageSize)
        : page + (items.length >= pageSize ? 1 : 0);
    return {page, pagecount, limit: pageSize, list};
}

async function loadCategory(net, typeId, pageValue) {
    const page = Number.parseInt(pageValue, 10) || 1;
    const params = "?page=" + page + "&limit=" + pageSize;
    try {
        if (typeId === "tags") {
            return listResult(await getJson(net, "tags/by-score" + params), page, "tags", tagCard);
        }
        const id = typeId.startsWith("tag:") ? numericId(typeId.slice(4)) : "";
        const path = typeId === "hottest" ? "videos/types/hottest" : id ? "videos/tag/" + id : "";
        if (!path) return {list: []};
        const [data, geo] = await Promise.all([getJson(net, path + params), getGeo(net).catch(() => null)]);
        return listResult(data, page, "videos", video => videoCard(video, geo));
    } catch (error) {
        return {list: [], msg: "AV01 " + error.message};
    }
}

async function loadDetail(net, value) {
    const id = numericId(value);
    if (!id) return {list: []};
    let video = {id};
    try {
        const data = await getJson(net, "videos/" + id);
        video = {...(data.video ?? data), id};
    } catch {
        // Keep the play entry available when the separate detail request fails.
    }
    const geo = await getGeo(net).catch(() => null);
    return {list: [{
        ...videoCard(video, geo),
        vod_content: firstText(translated(video.description_translations), video.description, video.overview),
        vod_play_from: "AV01",
        vod_play_url: "播放$" + id + "#播放檢查$check:" + id,
    }]};
}

function masterUrl(id) {
    return api + "videos/" + id + "/manifest/master.m3u8";
}

async function getManifest(net, url) {
    const manifest = await request(net, url, {...siteHeaders, Accept: hlsMime + ", */*"});
    if (!/^\s*#EXTM3U(?:\r?\n|$)/.test(manifest)) throw new Error("未取得 HLS 清單");
    return manifest.trim();
}

async function requestPlaybackAccess(net, id) {
    const geo = await getGeo(net);
    const url = mediaHost + "/api/v1/videos/" + id + "/cdn-access?" + geo.query +
        "&transport=wss" + (geo.comp ? "&comp=true" : "");
    const data = JSON.parse(await request(net, url, {...siteHeaders, Accept: "application/json"}));
    const expiresAt = Number(data.expires_at) * 1000;
    if (typeof data.access_token !== "string" || !data.access_token || !(expiresAt > Date.now())) {
        throw new Error("影片 CDN 未提供播放授權");
    }
    return {id, token: data.access_token, until: expiresAt - 15000};
}

async function getPlaybackAccess(net, id) {
    if (currentAccess?.id === id && currentAccess.until > Date.now()) return currentAccess;
    if (!pendingAccess.has(id)) {
        const pending = requestPlaybackAccess(net, id).then(access => {
            currentAccess = access;
            return access;
        }).finally(() => pendingAccess.delete(id));
        pendingAccess.set(id, pending);
    }
    return pendingAccess.get(id);
}

function makeProxyUrl(id, url, proxyUrl) {
    const params = {av01: id, playlist: url};
    return proxyUrl(params);
}

function legacyProxyUrl(params) {
    const base = getProxy(true);
    const separator = /[?&]$/.test(base) ? "" : base.includes("?") ? "&" : "?";
    return base + separator + queryString(params);
}

function manifestForVideo(url, id) {
    const prefix = api + "videos/" + id + "/manifest/";
    return url.startsWith(prefix) && /^[\w.-]+\.m3u8(?:\?[^#\r\n]*)?$/.test(url.slice(prefix.length));
}

function resolveMediaUrl(value, base) {
    if (typeof URL === "function") return new URL(value, base).href;
    if (typeof joinUrl === "function") return joinUrl(base, value);
    if (value.startsWith("https://")) return value;
    if (value.startsWith("//")) return "https:" + value;
    if (value.startsWith("/")) return origin + value;
    return base.slice(0, base.lastIndexOf("/") + 1) + value;
}

function mediaAssetUrl(url, id) {
    if (url.startsWith(mediaHost + "/hls/")) return url;
    if (url.startsWith(streamOrigin + "/hls/")) return mediaHost + url.slice(streamOrigin.length);
    if (url.startsWith(origin + "/hls/")) return mediaHost + url.slice(origin.length);

    // The site's player resolves bare HLS asset names against the media CDN.
    const prefix = api + "videos/" + id + "/manifest/";
    if (!url.startsWith(prefix)) return "";
    const name = url.slice(prefix.length);
    const asset = name.match(/^(?:hls\/)?((?:init-|file\d+-)[\w-]+\.(?:mp4|m4s|ts|aac)(?:\?[^#\r\n]*)?)$/);
    return asset ? mediaHost + "/hls/" + asset[1] : "";
}

function appendQuery(url, params) {
    const query = queryString(params);
    return query ? url + (url.includes("?") ? "&" : "?") + query : url;
}

function canRenewAsset(url) {
    const prefix = mediaHost + "/hls/";
    if (!url.startsWith(prefix) || /[#\r\n]/.test(url) || /[?&]access_token=/.test(url)) return false;
    const path = url.slice(prefix.length).split("?", 1)[0];
    return /^[\w./-]+\.(?:mp4|m4s|ts|aac|vtt)$/i.test(path) &&
        path.split("/").every(part => part && part !== "." && part !== "..");
}

function rewriteManifest(manifest, url, access, proxyUrl, renewAssets = false) {
    function rewriteUri(value) {
        const absolute = resolveMediaUrl(value, url);
        if (manifestForVideo(absolute, access.id)) {
            return makeProxyUrl(access.id, absolute, proxyUrl);
        }
        const target = mediaAssetUrl(absolute, access.id);
        if (!target) return absolute;
        const ro = url.match(/[?&]ro=([01])(?:&|$)/)?.[1];
        const asset = ro && !/[?&]ro=/.test(target) ? appendQuery(target, {ro}) : target;
        if (/[?&]access_token=/.test(asset)) return asset;
        if (renewAssets && canRenewAsset(asset)) return proxyUrl({av01: access.id, asset});
        return appendQuery(asset, {access_token: access.token});
    }
    return manifest.split(/\r?\n/).map(line => {
        const text = line.trim();
        if (!text) return line;
        if (!text.startsWith("#")) return rewriteUri(text);
        return line.replace(/\bURI="([^"]+)"/g, (match, value) => 'URI="' + rewriteUri(value) + '"');
    }).join("\n") + "\n";
}

function listVariants(manifest, url) {
    const lines = manifest.split(/\r?\n/);
    return lines.flatMap((line, index) => {
        const next = lines[index + 1]?.trim();
        if (!line.startsWith("#EXT-X-STREAM-INF:") || !next || next.startsWith("#")) return [];
        const bandwidth = Number(line.match(/(?:^|[:,])BANDWIDTH=(\d+)/)?.[1]) || 0;
        return [{index, bandwidth, url: resolveMediaUrl(next, url)}];
    });
}

async function probeMediaFile(net, url) {
    if (!url) return "缺少網址";
    if (!url.startsWith(mediaHost + "/hls/")) {
        const host = url.match(/^https?:\/\/([\w.-]+)(?:[/:?#]|$)/)?.[1];
        const extension = url.split(/[?#]/, 1)[0].match(/\.([a-z\d]{2,5})$/i)?.[1];
        return "媒體路徑不同" + (host ? " " + host : "") + (extension ? " ." + extension : "");
    }
    const options = {method: "HEAD", timeout: 3500, headers: siteHeaders};
    try {
        const reply = legacy ? await req(url, options) : await net.req(url, options);
        const code = Number(reply?.code);
        return code >= 200 && code < 300 ? "OK" : code ? String(code) : "連線失敗";
    } catch {
        return "連線失敗";
    }
}

async function probeVariant(net, manifest, url, access, proxyUrl) {
    const rewritten = rewriteManifest(manifest, url, access, proxyUrl);
    const map = rewritten.match(/^#EXT-X-MAP:.*?\bURI="([^"]+)"/m)?.[1];
    const segment = rewritten.split("\n").find(line => line && !line.startsWith("#"));
    const [init, first] = await Promise.all([
        map ? probeMediaFile(net, map) : "略",
        probeMediaFile(net, segment),
    ]);
    return {ok: (init === "OK" || init === "略") && first === "OK", text: "初始化 " + init + " / 分段 " + first};
}

async function preparePlayback(net, id, url, proxyUrl) {
    const [access, master] = await Promise.all([
        getPlaybackAccess(net, id).catch(error => { throw new Error("CDN 授權 " + error.message); }),
        getManifest(net, url).catch(error => { throw new Error("主清單 " + error.message); }),
    ]);
    const variants = listVariants(master, url);
    if (!variants.length) {
        const check = await probeVariant(net, master, url, access, proxyUrl);
        if (!check.ok) throw new Error(check.text);
        return {id, master, report: check.text};
    }

    const ranked = [...variants].sort((a, b) => b.bandwidth - a.bandwidth);
    const candidates = ranked.length > 3 ? [ranked[0], ranked[1], ranked[ranked.length - 1]] : ranked;
    const results = await Promise.all(candidates.map(async variant => {
        try {
            if (!manifestForVideo(variant.url, id)) return {ok: false, text: "畫質清單路徑不同"};
            const manifest = await getManifest(net, variant.url);
            const check = await probeVariant(net, manifest, variant.url, access, proxyUrl);
            return {...check, variant, manifest};
        } catch (error) {
            return {ok: false, text: "畫質清單 " + error.message};
        }
    }));

    const chosen = results.find(result => result.ok);
    const report = results.map((result, index) => "畫質 " + (index + 1) + " " + result.text).join("；");
    if (!chosen) throw new Error(report);
    const removed = new Set(variants.filter(variant => variant !== chosen.variant)
        .flatMap(variant => [variant.index, variant.index + 1]));
    const filtered = master.split(/\r?\n/).filter((line, index) => !removed.has(index)).join("\n");
    return {id, master: filtered, variant: chosen.variant.url, variantManifest: chosen.manifest, report};
}

async function proxyAsset(net, id, url) {
    if (!canRenewAsset(url)) return [404, "text/plain", "AV01 找不到影片分段"];
    const access = await getPlaybackAccess(net, id);
    return [302, "text/plain", "", {
        Location: appendQuery(url, {access_token: access.token}),
        "Cache-Control": "no-store",
    }];
}

async function proxyPlaylist(net, params, proxyUrl) {
    const id = numericId(params.av01);
    if (!id) return [404, "text/plain", "AV01 找不到影片編號"];
    try {
        if (typeof params.asset === "string") return await proxyAsset(net, id, params.asset);
        const url = typeof params.playlist === "string" ? params.playlist : "";
        if (!manifestForVideo(url, id)) return [404, "text/plain", "AV01 找不到播放清單"];
        const previous = activePlayback?.id === id ? activePlayback : null;
        const saved = url === masterUrl(id) ? previous?.master : url === previous?.variant ? previous.variantManifest : "";
        const manifest = saved || await getManifest(net, url);
        const rewritten = rewriteManifest(manifest, url, await getPlaybackAccess(net, id), proxyUrl, true);
        return [200, hlsMime, rewritten, {"Cache-Control": "no-store"}];
    } catch {
        return [502, "text/plain", "AV01 無法載入已授權的播放清單"];
    }
}

async function play(net, value, proxyUrl) {
    const checking = typeof value === "string" && value.startsWith("check:");
    const id = numericId(checking ? value.slice(6) : value);
    if (!id) return {msg: "AV01 找不到影片編號"};
    const url = masterUrl(id);
    try {
        const playback = await preparePlayback(net, id, url, proxyUrl);
        activePlayback = playback;
        const local = makeProxyUrl(id, url, proxyUrl);
        if (checking) {
            try {
                await getManifest(net, local);
                if (playback.variant) await getManifest(net, makeProxyUrl(id, playback.variant, proxyUrl));
                return {msg: "AV01 檢查｜本機清單 OK｜" + playback.report};
            } catch (error) {
                return {msg: "AV01 檢查｜本機清單 " + error.message};
            }
        }
        return {parse: 0, url: local, format: playerHlsMime, header: siteHeaders};
    } catch (error) {
        return {msg: "AV01 播放失敗：" + error.message};
    }
}

if (legacy) {
    globalThis["__JS" + "_SPIDER__"] = {
        init() {},
        home() { return JSON.stringify(categories); },
        async homeVod() { return JSON.stringify(await loadCategory(null, "hottest", 1)); },
        async category(id, page) { return JSON.stringify(await loadCategory(null, id, page)); },
        async detail(id) { return JSON.stringify(await loadDetail(null, Array.isArray(id) ? id[0] : id)); },
        async play(flag, id) { return JSON.stringify(await play(null, id, legacyProxyUrl)); },
        proxy(params) { return proxyPlaylist(null, params, legacyProxyUrl); },
    };
}

export default class Av01 extends BaseSpider {
    homeContent() { return categories; }
    homeVideoContent() { return loadCategory(this.net || catvod.net, "hottest", 1); }
    categoryContent(id, page) { return loadCategory(this.net || catvod.net, id, page); }
    detailContent(ids) { return loadDetail(this.net || catvod.net, ids[0]); }
    playerContent(flag, id) { return play(this.net || catvod.net, id, params => this.proxyUrl(params)); }
    proxy(params) { return proxyPlaylist(this.net || catvod.net, params, args => this.proxyUrl(args)); }
}
