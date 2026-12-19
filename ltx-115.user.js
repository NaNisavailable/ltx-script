// ==UserScript==
// @name         LTX 破解资源库 · 一键下载
// @namespace    ltx-115
// @version      2.7
// @description  在 Jasna-LTX 资源库将下载任务直接提交到 115 云下载、aria2、qBittorrent 或 CloudDrive2（可在「下载设置」配置）
// @match        https://ltxlib.dpdns.org/*
// @run-at       document-end
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @connect      115.com
// @connect      localhost
// @connect      127.0.0.1
// @connect      *
// @updateURL    https://raw.githubusercontent.com/NaNisavailable/ltx-script/main/ltx-115.user.js
// @downloadURL  https://raw.githubusercontent.com/NaNisavailable/ltx-script/main/ltx-115.user.js
// ==/UserScript==

(function () {
  'use strict';

  const API = 'https://clouddownload.115.com/web/';
  const TIMEOUT = 20000;

  // 与 2.4 保持一致的激活方式（2.4 实测可被网站检测到）：
  // document-end 时确认 meta 标记后打 dataset 标记。
  // 若标记尚未渲染，用 MutationObserver 等它出现再激活，
  // 避免偶发自动加载不生效。
  const activate = () => { document.documentElement.dataset.ltx115 = '4'; };
  if (document.querySelector('meta[name="ltx-app"]')) {
    activate();
  } else {
    const mo = new MutationObserver(() => {
      if (document.querySelector('meta[name="ltx-app"]')) { mo.disconnect(); activate(); }
    });
    mo.observe(document.documentElement, { childList: true, subtree: true });
    setTimeout(() => mo.disconnect(), 30000);
  }

  const http = (opts, netMsg) => new Promise((resolve, reject) => {
    let expectedOrigin = '';
    try { expectedOrigin = new URL(opts.url).origin; } catch { }
    GM_xmlhttpRequest({
      timeout: TIMEOUT,
      redirect: 'error',
      ...opts,
      onload: r => {
        if (expectedOrigin && r.finalUrl) {
          try {
            if (new URL(r.finalUrl).origin !== expectedOrigin) {
              return reject(new Error('目标服务发生了跨源重定向，已拦截'));
            }
          } catch { return reject(new Error('目标服务返回了无效重定向地址')); }
        }
        resolve({ status: r.status, text: r.responseText ?? '', headers: r.responseHeaders ?? '' });
      },
      onerror: () => reject(new Error(netMsg)),
      ontimeout: () => reject(new Error('请求超时')),
    });
  });

  const LINK = /^(?:ed2k:\/\/\|file\|[^|\r\n]+\|\d+\|[0-9a-f]{32}\|(?:h=[a-z2-7]{32}\|)?(?:s=[^\s|]+\|)?\/?|magnet:\?[^\s\u0000-\u001f\u007f]+)$/i;
  function checkLinks(urls) {
    if (!Array.isArray(urls) || !urls.length || urls.length > 500 || !urls.every(u => typeof u === 'string' && !/[\u0000-\u001f\u007f]/.test(u) && LINK.test(u))) {
      throw new Error('仅支持 ed2k 或磁力链接');
    }
    return urls;
  }

  const isLoopback = host => host === 'localhost' || host === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(host);
  const ALLOWED = 'allowedHosts';
  function allowHost(u, name) {
    if (isLoopback(u.hostname)) return;
    const allowed = GM_getValue(ALLOWED, []);
    if (allowed.includes(u.origin) || (u.protocol === 'https:' && allowed.includes(u.host))) return;
    const ok = window.confirm(`确认将下载任务发送至 ${u.origin}（${name}）？\n\n仅当该服务由你控制时点击「确定」。`);
    if (!ok) throw new Error(`用户未授权连接 ${u.origin}`);
    GM_setValue(ALLOWED, [...allowed, u.origin]);
  }

  function checkUrl(url, name) {
    const raw = String(url ?? '').trim();
    if (!raw || /[\u0000-\u001f\u007f]/.test(raw)) throw new Error(`${name} 地址格式无效`);
    let u;
    try { u = new URL(raw); } catch { throw new Error(`${name} 地址需以 http:// 或 https:// 开头`); }
    if (!/^https?:$/.test(u.protocol)) throw new Error(`${name} 地址需以 http:// 或 https:// 开头`);
    if (u.username || u.password || /[?#]/.test(raw)) throw new Error(`${name} 地址不能含账号密码、? 或 #`);
    allowHost(u, name);
    return (u.origin + u.pathname).replace(/\/+$/, '');
  }

  const safeVersion = v => {
    const s = String(v ?? '').trim();
    return /^v?\d[\w.+-]{0,30}$/.test(s) ? s : '';
  };
  const short = s => String(s ?? '').replace(/\s+/g, ' ').slice(0, 80);

  const DUP_MSG_RE = /无法重复|任务已存在|重复(?:下载|添加)|请勿重复|无需重复|already exists/i;
  const isDup115 = j => {
    const code = Number(j?.errcode ?? j?.errno ?? j?.code);
    if (code === 10008) return true;
    const msg = String(j?.error_msg || j?.error || j?.msg || '');
    return DUP_MSG_RE.test(msg);
  };

  const errMsg = j => {
    const code = j.errcode ?? j.errno ?? j.code;
    const msg = j.error_msg || j.error || j.msg || `错误码 ${code}`;
    return code === 911 ? `${msg}（请先登录 115.com，或前往 115 云下载手动添加一次任务完成验证）` : msg;
  };

  async function add115(urls, target) {
    const form = new URLSearchParams({ ac: 'add_task_urls' });
    urls.forEach((u, i) => form.set(`url[${i}]`, u));
    if (target?.dir) form.set('wp_path_id', target.dir);
    const r = await http({
      method: 'POST',
      url: API,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      data: form.toString(),
    }, '网络异常，请检查 115.com 连通性');
    let j;
    try { j = JSON.parse(r.text); }
    catch { return { ok: false, stop: true, msg: `HTTP ${r.status}，可能未登录 115` }; }
    if (!j.state) {
      if (isDup115(j)) return { ok: true, existed: true, msg: errMsg(j) };
      return { ok: false, stop: (j.errcode ?? j.errno ?? j.code) === 911, msg: errMsg(j) };
    }
    const results = Array.isArray(j.result) ? j.result : [];
    const failed = results.filter(x => !x.state);
    const dup = failed.filter(isDup115);
    const realFailed = failed.filter(x => !isDup115(x));
    const addedOk = results.length - failed.length;
    if (!results.length || !realFailed.length) {
      if (dup.length && !addedOk) return { ok: true, existed: true, msg: errMsg(dup[0]) };
      if (dup.length) return { ok: true, msg: `成功 ${addedOk} 个，存量 ${dup.length} 个` };
      return { ok: true, msg: `${urls.length} 个链接` };
    }
    const ok = addedOk + dup.length;
    const parts = [`成功 ${addedOk} 个`];
    if (dup.length) parts.push(`存量 ${dup.length} 个`);
    parts.push(`失败 ${realFailed.length} 个：${errMsg(realFailed[0])}`);
    return { ok: ok > 0, msg: parts.join('，') };
  }

  async function aria2(target, method, params = []) {
    const url = checkUrl(target.rpc, 'aria2 RPC');
    const token = target.secret ? [`token:${target.secret}`] : [];
    const r = await http({
      method: 'POST',
      url,
      headers: { 'Content-Type': 'application/json' },
      data: JSON.stringify({ jsonrpc: '2.0', id: 'ltx', method, params: [...token, ...params] }),
    }, '无法连接 aria2：请检查 RPC 地址、运行状态及 --enable-rpc');
    let j;
    try { j = JSON.parse(r.text); } catch { throw new Error(`aria2 返回 HTTP ${r.status}，请检查 RPC 地址`); }
    if (j.error) throw new Error(j.error.message === 'Unauthorized' ? 'aria2 密钥错误' : `aria2 错误：${short(j.error.message)}`);
    return j.result;
  }

  async function addAria2(urls, target) {
    const dir = cleanField(target.dir, '下载目录');
    const options = dir ? { dir } : {};
    let ok = 0, error = '';
    for (const u of urls) {
      try { await aria2(target, 'aria2.addUri', [[u], options]); ok++; }
      catch (e) { error = e.message; }
    }
    if (ok === urls.length) return { ok: true, msg: `${ok} 个链接` };
    return { ok: ok > 0, msg: `成功 ${ok} 个，失败 ${urls.length - ok} 个：${error}` };
  }

  const qbitHeaders = base => ({ Referer: `${base}/`, Origin: base });
  const qbitNet = '无法连接 qBittorrent：请检查 Web UI 地址、运行状态及是否开启 Web UI';

  async function qbitLogin(target, base) {
    const r = await http({
      method: 'POST',
      url: `${base}/api/v2/auth/login`,
      headers: { ...qbitHeaders(base), 'Content-Type': 'application/x-www-form-urlencoded' },
      data: new URLSearchParams({ username: target.username ?? '', password: target.password ?? '' }).toString(),
    }, qbitNet);
    if (r.status === 403) throw new Error('qBittorrent 登录失败过多，IP 已被临时封禁');
    if (r.status !== 200 || r.text.trim() === 'Fails.') throw new Error('qBittorrent 用户名或密码错误');
  }

  async function qbit(target, opts) {
    const base = checkUrl(target.url, 'qBittorrent Web UI');
    const send = () => http({ ...opts, url: base + opts.path, headers: { ...qbitHeaders(base), ...opts.headers } }, qbitNet);
    const r = await send();
    if (r.status !== 403) return r;
    await qbitLogin(target, base);
    return send();
  }

  function randomBoundary() {
    const buf = new Uint8Array(12);
    crypto.getRandomValues(buf);
    return '----ltx' + Array.from(buf, b => b.toString(16).padStart(2, '0')).join('');
  }

  function cleanField(value, name) {
    if (value == null || value === '') return '';
    if (typeof value !== 'string' || /[\r\n\u0000]/.test(value)) {
      throw new Error(`${name} 包含无效控制字符`);
    }
    return value;
  }

  async function addQbit(urls, target) {
    const boundary = randomBoundary();
    const fields = {
      urls: urls.join('\n'),
      savepath: cleanField(target.dir, '保存目录'),
      category: cleanField(target.category, '分类'),
    };
    const data = Object.entries(fields).filter(([, v]) => v)
      .map(([k, v]) => `--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`).join('') + `--${boundary}--\r\n`;
    const r = await qbit(target, {
      method: 'POST',
      path: '/api/v2/torrents/add',
      headers: { 'Content-Type': `multipart/form-data; boundary=${boundary}` },
      data,
    });
    if (r.status === 200 && r.text.trim() !== 'Fails.') return { ok: true, msg: `${urls.length} 个链接` };
    return { ok: false, msg: `qBittorrent 添加失败（HTTP ${r.status}）` };
  }

  const te = new TextEncoder();
  const td = new TextDecoder();
  const cd2Net = '无法连接 CloudDrive2：请检查服务地址、运行状态及跨域授权';
  const cd2Cache = new Map();

  function bytesToB64(bytes) {
    let bin = '';
    for (let i = 0; i < bytes.length; i += 8192) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 8192));
    }
    return btoa(bin);
  }

  function b64ToBytes(text) {
    const compact = String(text ?? '').replace(/\s+/g, '');
    if (!compact) return new Uint8Array(0);
    const chunks = compact.match(/[A-Za-z0-9+/]+={0,2}/g);
    if (!chunks || chunks.join('') !== compact) throw new Error('CloudDrive2 响应格式无效');
    const parts = chunks.map(c => {
      const bin = atob(c);
      const u8 = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
      return u8;
    });
    if (parts.length === 1) return parts[0];
    const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let off = 0;
    for (const p of parts) { out.set(p, off); off += p.length; }
    return out;
  }

  function pbVarint(n, out) {
    let v = n >>> 0;
    while (v >= 0x80) { out.push((v & 0x7f) | 0x80); v >>>= 7; }
    out.push(v);
  }

  function pbStrings(entries) {
    const out = [];
    for (const [field, value] of entries) {
      if (!value) continue;
      const b = te.encode(String(value));
      pbVarint((field << 3) | 2, out);
      pbVarint(b.length, out);
      for (let i = 0; i < b.length; i++) out.push(b[i]);
    }
    return new Uint8Array(out);
  }

  function pbReadVarint(buf, pos) {
    let val = 0n, shift = 0n;
    while (pos < buf.length && shift <= 63n) {
      const b = buf[pos++];
      val |= BigInt(b & 0x7f) << shift;
      if (!(b & 0x80)) return [val, pos];
      shift += 7n;
    }
    throw new Error('CloudDrive2 响应解析失败');
  }

  function pbDecode(buf) {
    const fields = new Map();
    const push = (k, v) => { const a = fields.get(k); if (a) a.push(v); else fields.set(k, [v]); };
    let pos = 0;
    while (pos < buf.length) {
      const [tag, p1] = pbReadVarint(buf, pos);
      pos = p1;
      const field = Number(tag >> 3n);
      const wire = Number(tag & 7n);
      if (wire === 0) {
        const [v, p2] = pbReadVarint(buf, pos);
        pos = p2;
        push(field, v);
      } else if (wire === 1) {
        if (pos + 8 > buf.length) throw new Error('CloudDrive2 响应解析失败');
        pos += 8;
      } else if (wire === 2) {
        const [lenBig, p2] = pbReadVarint(buf, pos);
        const len = Number(lenBig);
        if (len < 0 || p2 + len > buf.length) throw new Error('CloudDrive2 响应解析失败');
        push(field, buf.subarray(p2, p2 + len));
        pos = p2 + len;
      } else if (wire === 5) {
        if (pos + 4 > buf.length) throw new Error('CloudDrive2 响应解析失败');
        pos += 4;
      } else {
        throw new Error('CloudDrive2 响应解析失败');
      }
    }
    return fields;
  }

  const pbBool = (m, f) => { const a = m.get(f); return Boolean(a?.length && a[a.length - 1] !== 0n); };
  const pbNum = (m, f) => { const a = m.get(f); return a?.length ? Number(a[a.length - 1]) : 0; };
  const pbBytes = (m, f) => { const a = m.get(f); const v = a?.[a.length - 1]; return v instanceof Uint8Array ? v : null; };
  const pbStr = (m, f) => { const b = pbBytes(m, f); return b ? td.decode(b) : ''; };

  function parseHeaders(raw) {
    const out = {};
    for (const line of String(raw ?? '').split(/\r?\n/)) {
      const i = line.indexOf(':');
      if (i > 0) out[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
    }
    return out;
  }

  function decodeGrpcMsg(s) {
    if (!s) return '';
    try { return decodeURIComponent(s); } catch { return s; }
  }

  function cd2Error(msg, stop = false) {
    const e = new Error(msg);
    if (stop) e.stop = true;
    return e;
  }

  function cd2GrpcMessage(code, detail) {
    const d = short(detail);
    if (code === 16) return 'CloudDrive2 认证失败，请检查 API 令牌或账号密码';
    if (code === 7) {
      if (/invalid user plan/i.test(detail)) return 'CloudDrive2 当前会员计划不支持该操作';
      return d ? `CloudDrive2 权限不足：${d}` : 'CloudDrive2 权限不足，请检查 API 令牌权限';
    }
    if (code === 5) return d ? `CloudDrive2 路径不存在：${d}` : 'CloudDrive2 路径不存在，请检查保存目录';
    if (code === 3) return d ? `CloudDrive2 参数无效：${d}` : 'CloudDrive2 参数无效';
    if (code === 4) return 'CloudDrive2 请求超时';
    if (code === 12) return 'CloudDrive2 版本过低或不支持该接口';
    if (code === 14) return 'CloudDrive2 服务暂不可用';
    return d ? `CloudDrive2 错误：${d}` : `CloudDrive2 gRPC 错误（${code}）`;
  }

  class Cd2GrpcError extends Error {
    constructor(code, detail) {
      super(cd2GrpcMessage(code, detail));
      this.grpcCode = code;
      this.detail = detail;
      this.stop = code === 16 || code === 7 || code === 5 || code === 12;
    }
  }

  async function grpcWebCall(base, method, bodyBytes = new Uint8Array(0), token = '') {
    const frame = new Uint8Array(5 + bodyBytes.length);
    new DataView(frame.buffer).setUint32(1, bodyBytes.length, false);
    frame.set(bodyBytes, 5);
    const headers = {
      'Content-Type': 'application/grpc-web-text',
      Accept: 'application/grpc-web-text',
      'X-Grpc-Web': '1',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    };
    const r = await http({
      method: 'POST',
      url: `${base}/clouddrive.CloudDriveFileSrv/${method}`,
      headers,
      data: bytesToB64(frame),
    }, cd2Net);
    if (r.status === 401) throw new Cd2GrpcError(16, '');
    if (r.status === 403) throw new Cd2GrpcError(7, '');
    if (r.status !== 200) throw new Error(`CloudDrive2 返回 HTTP ${r.status}，请检查服务地址`);
    const respHeaders = parseHeaders(r.headers);
    let grpcStatus = respHeaders['grpc-status'] !== undefined ? Number(respHeaders['grpc-status']) : undefined;
    let grpcMsg = decodeGrpcMsg(respHeaders['grpc-message'] ?? '');
    const ct = respHeaders['content-type'] ?? '';
    if (grpcStatus === undefined && ct && !/grpc-web/i.test(ct)) {
      throw new Error('CloudDrive2 返回非 gRPC 响应，请检查服务地址');
    }
    const raw = b64ToBytes(r.text);
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength);
    let dataPayload = null;
    let off = 0;
    while (off + 5 <= raw.length) {
      const flag = raw[off];
      const len = view.getUint32(off + 1, false);
      off += 5;
      if (off + len > raw.length) throw new Error('CloudDrive2 响应帧不完整');
      const payload = raw.subarray(off, off + len);
      off += len;
      if (flag & 0x80) {
        const trailers = parseHeaders(td.decode(payload));
        if (trailers['grpc-status'] !== undefined) grpcStatus = Number(trailers['grpc-status']);
        if (trailers['grpc-message']) grpcMsg = decodeGrpcMsg(trailers['grpc-message']);
      } else {
        if (flag & 0x01) throw new Error('不支持压缩的 gRPC-Web 响应');
        dataPayload = payload;
      }
    }
    if (grpcStatus !== undefined && grpcStatus !== 0) throw new Cd2GrpcError(grpcStatus, grpcMsg);
    if (grpcStatus === undefined && dataPayload === null) {
      throw new Error('CloudDrive2 响应异常，请检查服务地址或反向代理配置');
    }
    return dataPayload ?? new Uint8Array(0);
  }

  function cleanCd2Token(raw) {
    const cleaned = cleanField(raw, 'API 令牌').trim().replace(/^Bearer\s+/i, '');
    if (!cleaned) return '';
    if (/[\u0000-\u001f\u007f\s]/.test(cleaned)) throw cd2Error('API 令牌包含无效空白或控制字符', true);
    return cleaned;
  }

  function normalizeCd2Dir(raw, allowEmpty = false) {
    const cleaned = cleanField(raw, '保存目录').trim();
    if (!cleaned) {
      if (allowEmpty) return '';
      throw cd2Error('请先在下载设置填写 CloudDrive2 保存目录（如 /115/云下载）', true);
    }
    const withSlash = cleaned.startsWith('/') ? cleaned : `/${cleaned}`;
    return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') || '/' : '/';
  }

  async function cd2Login(base, username, password, useCache = true) {
    const key = `${base}\0${username}`;
    const cached = useCache ? cd2Cache.get(key) : null;
    if (cached && cached.password === password && (!cached.expMs || Date.now() < cached.expMs - 60000)) {
      return cached.token;
    }
    const resp = pbDecode(await grpcWebCall(base, 'GetToken', pbStrings([[1, username], [2, password]])));
    const ok = pbBool(resp, 1);
    const errText = pbStr(resp, 2);
    const token = pbStr(resp, 3);
    if (!ok || !token) {
      cd2Cache.delete(key);
      throw cd2Error(errText ? `CloudDrive2 登录失败：${short(errText)}` : 'CloudDrive2 用户名或密码错误（启用 2FA 请改用 API 令牌）', true);
    }
    const expBytes = pbBytes(resp, 4);
    const expSecs = expBytes ? pbNum(pbDecode(expBytes), 1) : 0;
    cd2Cache.set(key, { password, token, expMs: expSecs > 0 ? expSecs * 1000 : 0 });
    return token;
  }

  async function cd2Auth(base, target, forceRefresh = false) {
    const apiToken = cleanCd2Token(target.token);
    if (apiToken) return { token: apiToken, mode: 'token' };
    const username = cleanField(target.username, '用户名').trim();
    const password = cleanField(target.password, '密码');
    if (!username || !password) throw cd2Error('请先填写 CloudDrive2 API 令牌，或填写用户名和密码', true);
    return { token: await cd2Login(base, username, password, !forceRefresh), mode: 'login' };
  }

  async function cd2Call(base, target, method, bodyBytes) {
    const auth = await cd2Auth(base, target, false);
    try {
      return await grpcWebCall(base, method, bodyBytes, auth.token);
    } catch (err) {
      if (err instanceof Cd2GrpcError && err.grpcCode === 16 && auth.mode === 'login') {
        const refreshed = await cd2Auth(base, target, true);
        return grpcWebCall(base, method, bodyBytes, refreshed.token);
      }
      throw err;
    }
  }

  async function addCd2(urls, target) {
    const base = checkUrl(target.url, 'CloudDrive2');
    const dir = normalizeCd2Dir(target.dir, false);
    const resp = pbDecode(await cd2Call(base, target, 'AddOfflineFiles', pbStrings([[1, urls.join('\n')], [2, dir]])));
    const ok = pbBool(resp, 1);
    const errText = pbStr(resp, 2);
    if (ok) return { ok: true, msg: `${urls.length} 个链接` };
    if (DUP_MSG_RE.test(errText)) return { ok: true, existed: true, msg: short(errText) };
    return { ok: false, msg: errText ? `CloudDrive2 离线失败：${short(errText)}` : 'CloudDrive2 添加离线下载失败' };
  }

  async function testCd2(target) {
    const base = checkUrl(target.url, 'CloudDrive2');
    const sys = pbDecode(await grpcWebCall(base, 'GetSystemInfo'));
    if (!pbBool(sys, 1)) return { ok: false, msg: 'CloudDrive2 服务端尚未登录账号' };

    const apiToken = cleanCd2Token(target.token);
    let bearer = '';
    let canList = true;
    let canRuntime = true;
    let tokenVerified = false;
    if (apiToken) {
      bearer = apiToken;
      try {
        const info = pbDecode(await grpcWebCall(base, 'GetApiTokenInfo', pbStrings([[1, apiToken]])));
        const permBytes = pbBytes(info, 3);
        if (pbStr(info, 1) || permBytes) {
          tokenVerified = true;
          if (permBytes) {
            const perms = pbDecode(permBytes);
            if (!pbBool(perms, 16)) return { ok: false, msg: 'API 令牌未开启「添加离线下载」权限' };
            canList = pbBool(perms, 1);
            canRuntime = pbBool(perms, 22);
          }
        }
      } catch { /* session JWT or older server: verify via authorized call below */ }
    } else {
      const username = cleanField(target.username, '用户名').trim();
      const password = cleanField(target.password, '密码');
      if (!username || !password) return { ok: false, msg: '请填写 API 令牌，或填写用户名和密码' };
      bearer = await cd2Login(base, username, password, false);
      tokenVerified = true;
    }

    let version = '';
    if (canRuntime || !tokenVerified) {
      try {
        const rt = pbDecode(await grpcWebCall(base, 'GetRuntimeInfo', new Uint8Array(0), bearer));
        tokenVerified = true;
        version = safeVersion(pbStr(rt, 2));
      } catch (err) {
        if (err instanceof Cd2GrpcError && err.grpcCode === 16) return { ok: false, msg: 'CloudDrive2 令牌无效或已过期' };
        if (err instanceof Cd2GrpcError && err.grpcCode === 7) tokenVerified = true;
      }
    }

    const dir = normalizeCd2Dir(target.dir, true);
    if (!dir) return { ok: false, msg: '连接成功，但请先填写保存目录（如 /115/云下载）' };

    if (canList || !tokenVerified) {
      try {
        const file = pbDecode(await grpcWebCall(base, 'FindFileByPath', pbStrings([[2, dir]]), bearer));
        tokenVerified = true;
        const id = pbStr(file, 1);
        const fullPath = pbStr(file, 3);
        if (!id && !fullPath) return { ok: false, msg: `保存目录不存在：${dir}` };
        if (!pbBool(file, 30) && pbNum(file, 5) !== 0) return { ok: false, msg: `保存路径不是文件夹：${dir}` };
        if (!pbBool(file, 66)) return { ok: false, msg: `该目录不支持离线下载：${dir}` };
      } catch (err) {
        if (err instanceof Cd2GrpcError && err.grpcCode === 16) return { ok: false, msg: 'CloudDrive2 令牌无效或已过期' };
        if (err instanceof Cd2GrpcError && err.grpcCode === 5) return { ok: false, msg: `保存目录不存在：${dir}` };
        if (err instanceof Cd2GrpcError && err.grpcCode === 7) tokenVerified = true;
        else if (!(err instanceof Cd2GrpcError)) throw err;
      }
    }

    if (!tokenVerified) {
      try {
        await grpcWebCall(base, 'GetAccountStatus', new Uint8Array(0), bearer);
      } catch (err) {
        if (err instanceof Cd2GrpcError && err.grpcCode === 16) return { ok: false, msg: 'CloudDrive2 令牌无效或已过期' };
      }
    }

    return { ok: true, msg: version ? `CloudDrive2 ${version}` : 'CloudDrive2 已连接' };
  }

  const ADD = { 115: add115, aria2: addAria2, qbit: addQbit, cd2: addCd2 };

  async function test(target) {
    if (target.type === 'aria2') return { ok: true, msg: `aria2 ${safeVersion((await aria2(target, 'aria2.getVersion'))?.version) || '已连接'}` };
    if (target.type === 'qbit') {
      const r = await qbit(target, { method: 'GET', path: '/api/v2/app/version' });
      if (r.status === 200) return { ok: true, msg: `qBittorrent ${safeVersion(r.text) || '已连接'}` };
      return { ok: false, msg: `qBittorrent 返回 HTTP ${r.status}` };
    }
    if (target.type === 'cd2') return testCd2(target);
    return { ok: false, msg: '该方式无需测试' };
  }

  function on(event, handle) {
    document.addEventListener(event, async e => {
      let req;
      try { req = JSON.parse(e.detail); } catch { return; }
      if (!req || typeof req !== 'object') return;
      let r;
      try { r = await handle(req); } catch (err) { r = { ok: false, msg: err.message, ...(err.stop ? { stop: true } : {}) }; }
      document.dispatchEvent(new CustomEvent('ltx115:result', { detail: JSON.stringify({ id: req.id, ...r }) }));
    });
  }

  on('ltx115:add', ({ urls, target }) => {
    const add = Object.hasOwn(ADD, target?.type ?? 115) ? ADD[target?.type ?? 115] : null;
    return add ? add(checkLinks(urls), target ?? {}) : { ok: false, msg: '不支持的下载方式' };
  });
  on('ltx115:test', ({ target }) => test(target ?? {}));
})();
