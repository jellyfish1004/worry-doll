/*!
 * worrydoll-cloud.js — 「걱정인형 (WORRY DOLL)」 iOS 1.0 · Apple 로그인 + 클라우드 백업 모듈
 *
 * · Capacitor 네이티브(iOS 앱)에서만 window.WorryDollCloud 를 정의한다.
 *   웹 브라우저에서 열면 아무 것도 정의하지 않으므로 앱은 로컬 전용으로 동작한다.
 * · 외부 SDK 번들 없이 Firebase REST 만 사용한다 (오프라인에서도 앱이 가볍고 뜬다):
 *     - Auth  : Identity Toolkit REST — Apple idToken → Firebase 세션 교환, refresh, 계정 삭제
 *     - Store : Cloud Firestore REST — users/{uid} , users/{uid}/backups/latest · prev
 * · API 키는 Firebase Web 의 공개 클라이언트 식별자(비밀 키 아님). 실제 접근 제어는
 *   Firebase 보안 규칙(본인 UID 만 읽기·쓰기·삭제, list 금지 — firestore.rules 참고)이 담당한다.
 * · ASAuthorizationError.unknown(코드 1000)은 사용자 취소가 아니므로 'cancel' 로 삼키지 않고
 *   'apple_error' + appleCode:'1000' 으로 돌려준다 → UI 가 명확한 안내 토스트를 띄운다.
 *   (진짜 취소 = ASAuthorizationError.canceled 1001 · Swift 패치가 'canceled' 로 구분)
 *
 * ── 릴리스 전 채워야 하는 값 ─────────────────────────────────────────────
 *   아래 FIREBASE_CONFIG 의 apiKey / projectId / appId 를 Firebase 프로젝트 생성 후 채우고
 *   `node scripts/sync-cloud.mjs` 로 www/worrydoll-cloud.js 에 복사한다.
 *   (테스트는 window.__WD_FIREBASE_CONFIG 로 런타임 덮어쓰기 가능)
 */
(function () {
  'use strict';

  var Cap = window.Capacitor;
  var isNative = !!(Cap && typeof Cap.isNativePlatform === 'function' && Cap.isNativePlatform());
  if (!isNative) return; // 웹 브라우저: 클라우드 모듈 비활성 (로컬 전용)

  var APP_VERSION = '1.0';
  var APPLE_CLIENT_ID = 'com.anna.worrydoll';
  var APPLE_SCOPES = ''; // 이메일·이름은 요청하지 않음 (Apple → Firebase 사용자 ID 만 사용)

  var FIREBASE_CONFIG = {
    apiKey: 'AIzaSyBsFpHta_cJGknIrx1hvRnkQsahjjuusl8',
    authDomain: 'worry-doll-app.firebaseapp.com',
    projectId: 'worry-doll-app',
    storageBucket: 'worry-doll-app.firebasestorage.app',
    messagingSenderId: '242469043786',
    appId: '1:242469043786:web:9fea451db3538298b570b3'
  };
  if (window.__WD_FIREBASE_CONFIG && typeof window.__WD_FIREBASE_CONFIG === 'object') {
    FIREBASE_CONFIG = Object.assign({}, FIREBASE_CONFIG, window.__WD_FIREBASE_CONFIG);
  }
  var configured = !!(FIREBASE_CONFIG.apiKey && FIREBASE_CONFIG.projectId);

  var SESSION_KEY = 'wd_cloud_session';
  var JSON_ENC_MAX_BYTES = 400000;   // encoding:'json' 일 때 JSON 원문 UTF-8 바이트 상한
  var B64_MAX_CHARS = 700000;        // encoding:'gzip+base64' 일 때 payload 문자열 상한

  var st = { ready: false, signedIn: false, uid: '' };
  var listeners = [];
  var busy = false;
  var signingIn = false;

  function snapshot() {
    return { ready: st.ready, signedIn: st.signedIn, uid: st.uid, configured: configured };
  }
  function emit() {
    var s = snapshot();
    listeners.slice().forEach(function (cb) { try { cb(s); } catch (e) {} });
  }

  /* ---------- 세션 저장 (localStorage) ---------- */
  function readSession() {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY) || 'null'); } catch (e) { return null; }
  }
  function persist(uid, idToken, refreshToken, expiresIn) {
    var s = {
      uid: uid,
      idToken: idToken,
      refreshToken: refreshToken,
      exp: Date.now() + ((Number(expiresIn) || 3600) * 1000)
    };
    try { localStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch (e) {}
  }
  function clearSession() {
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
  }

  /* ---------- 유틸 ---------- */
  function randomNonce() {
    var A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
    var s = '';
    var a = new Uint8Array(32);
    if (window.crypto && crypto.getRandomValues) crypto.getRandomValues(a);
    else for (var i = 0; i < 32; i++) a[i] = Math.floor(Math.random() * 256);
    for (var j = 0; j < 32; j++) s += A[a[j] % A.length];
    return s;
  }
  function sha256Hex(str) {
    if (window.__wd && typeof window.__wd.sha256Hex === 'function') {
      return Promise.resolve(window.__wd.sha256Hex(str));
    }
    try {
      return crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(str))).then(function (buf) {
        return Array.prototype.map.call(new Uint8Array(buf), function (b) { return ('0' + b.toString(16)).slice(-2); }).join('');
      });
    } catch (e) { return Promise.reject(new Error('sha256-unavailable')); }
  }
  function utf8Bytes(s) { return new TextEncoder().encode(s); }
  function b64FromBytes(u8) {
    var CH = 0x8000, out = '';
    for (var i = 0; i < u8.length; i += CH) out += String.fromCharCode.apply(null, u8.subarray(i, i + CH));
    return btoa(out);
  }
  function bytesFromB64(s) {
    var bin = atob(s);
    var u8 = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  function gzipBytes(u8) {
    var cs = new CompressionStream('gzip');
    var w = cs.writable.getWriter();
    w.write(u8); w.close();
    return new Response(cs.readable).arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
  }
  function gunzipBytes(u8) {
    var ds = new DecompressionStream('gzip');
    var w = ds.writable.getWriter();
    w.write(u8); w.close();
    return new Response(ds.readable).arrayBuffer().then(function (buf) { return new Uint8Array(buf); });
  }

  async function encodePayload(jsonStr) {
    var raw = utf8Bytes(jsonStr);
    if (raw.length <= JSON_ENC_MAX_BYTES) {
      return { encoding: 'json', payload: jsonStr, bytes: raw.length };
    }
    if (typeof CompressionStream !== 'function' || typeof DecompressionStream !== 'function') {
      return { error: 'tooBig' };
    }
    try {
      var b64 = b64FromBytes(await gzipBytes(raw));
      if (b64.length > B64_MAX_CHARS) return { error: 'tooBig' };
      return { encoding: 'gzip+base64', payload: b64, bytes: b64.length };
    } catch (e) { return { error: 'tooBig' }; }
  }
  async function decodePayload(encoding, payload) {
    if (encoding === 'json') return payload;
    if (encoding === 'gzip+base64') {
      if (typeof DecompressionStream !== 'function') {
        throw Object.assign(new Error('unsupported'), { code: 'unsupported' });
      }
      var bytes = await gunzipBytes(bytesFromB64(payload));
      return new TextDecoder().decode(bytes);
    }
    throw Object.assign(new Error('corrupt'), { code: 'corrupt' });
  }

  /* ---------- fetch 유틸 ---------- */
  function fetchJson(url, init, timeoutMs) {
    var ctl = new AbortController();
    var t = setTimeout(function () { ctl.abort(); }, timeoutMs || 15000);
    return fetch(url, Object.assign({ cache: 'no-store' }, init || {}, { signal: ctl.signal }))
      .then(function (res) {
        return res.text().then(function (txt) {
          var j = null;
          try { j = txt ? JSON.parse(txt) : null; } catch (e) {}
          return { status: res.status, ok: res.ok, json: j };
        });
      })
      .catch(function () {
        throw Object.assign(new Error('network'), { code: 'offline' });
      })
      .then(function (r) { clearTimeout(t); return r; },
            function (e) { clearTimeout(t); throw e; });
  }

  /* ---------- Firebase Auth REST ---------- */
  var IDP_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=';
  var TOKEN_URL = 'https://securetoken.googleapis.com/v1/token?key=';
  var DELETE_URL = 'https://identitytoolkit.googleapis.com/v1/accounts:delete?key=';

  function mapFirebaseAuthError(r) {
    var code = (r && r.json && r.json.error && r.json.error.message) || '';
    var c = String(code).toUpperCase();
    if (/NETWORK/.test(c) || r.status === 0) return { ok: false, code: 'offline', firebaseCode: code };
    if (/INVALID_IDP_RESPONSE|INVALID_ID_TOKEN|MISSING_OR_INVALID_NONCE|INVALID_NONCE|OPERATION_NOT_ALLOWED|INVALID_OAUTH_CLIENT_ID|INVALID_OAUTH_PROVIDER|CREDENTIAL_TOO_OLD|TOKEN_EXPIRED|USER_DISABLED/.test(c)) {
      return { ok: false, code: 'auth', firebaseCode: code };
    }
    return { ok: false, code: 'unknown', firebaseCode: code || ('http-' + r.status) };
  }

  async function exchangeApple(idToken, rawNonce) {
    var postBody = 'id_token=' + encodeURIComponent(idToken) + '&providerId=apple.com' +
      (rawNonce ? '&nonce=' + encodeURIComponent(rawNonce) : '');
    return fetchJson(IDP_URL + encodeURIComponent(FIREBASE_CONFIG.apiKey), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ postBody: postBody, requestUri: 'http://localhost', returnSecureToken: true })
    });
  }

  async function ensureIdToken() {
    var s = readSession();
    if (!s || !s.refreshToken) throw Object.assign(new Error('signedOut'), { code: 'auth' });
    if (s.idToken && s.exp && s.exp > Date.now() + 60000) return s.idToken;
    var r = await fetchJson(TOKEN_URL + encodeURIComponent(FIREBASE_CONFIG.apiKey), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token&refresh_token=' + encodeURIComponent(s.refreshToken)
    });
    if (r.ok && r.json && r.json.id_token) {
      var uid = r.json.user_id || s.uid || '';
      persist(uid, r.json.id_token, r.json.refresh_token || s.refreshToken, r.json.expires_in);
      st.signedIn = true; st.uid = uid;
      return r.json.id_token;
    }
    // refresh 실패: 만료·폐기된 세션이면 지우고 signedOut
    var msg = (r.json && r.json.error && r.json.error.message) || '';
    if (/INVALID_GRANT|USER_NOT_FOUND|TOKEN_EXPIRED|INVALID_REFRESH_TOKEN/i.test(String(msg)) || r.status === 400) {
      clearSession();
      st.signedIn = false; st.uid = '';
      emit();
    }
    throw Object.assign(new Error('auth'), { code: 'auth' });
  }

  /* ---------- Apple 로그인 ---------- */
  async function signIn() {
    if (!configured) return { ok: false, code: 'not_configured' };
    var P = (window.Capacitor && window.Capacitor.Plugins) || {};
    var ASI = P.SignInWithApple;
    if (!ASI || typeof ASI.authorize !== 'function') return { ok: false, code: 'unavailable' };
    if (signingIn) return { ok: false, code: 'busy' };
    signingIn = true;
    try {
      var rawNonce = randomNonce();
      var hashed = await sha256Hex(rawNonce);
      var res;
      try {
        res = await ASI.authorize({
          clientId: APPLE_CLIENT_ID,
          redirectURI: '',
          scopes: APPLE_SCOPES,
          state: rawNonce.slice(0, 16),
          nonce: hashed
        });
      } catch (e) {
        var ec = (e && e.code != null) ? String(e.code) : '';
        var em = String((e && e.message) || '');
        // 사용자가 실제로 취소한 경우만 조용히 'cancel'.
        // ASAuthorizationError.canceled = 1001 · Swift 패치에서는 code 'canceled'.
        // ASAuthorizationError.unknown = 1000 등은 절대 cancel 로 삼키지 않는다.
        if (ec === 'canceled' || ec === 'cancel' || ec === '1001') return { ok: false, code: 'cancel' };
        var am = ec.match(/^apple-(\d+)$/) || ec.match(/^(100\d)$/) ||
                 em.match(/AuthorizationError[^0-9]{0,40}(\d{4})/i) || em.match(/\berror\s+(100\d)\b/i);
        var appleCode = am ? am[1] : '';
        return { ok: false, code: 'apple_error', errorCode: ec || 'unknown', appleCode: appleCode, message: em };
      }
      var idTokenStr = res && res.response && res.response.identityToken;
      if (!idTokenStr) {
        return { ok: false, code: 'apple_error', errorCode: 'no_token', appleCode: '', message: 'Apple returned no identityToken.' };
      }
      var r = await exchangeApple(idTokenStr, rawNonce);
      if (!r.ok) return mapFirebaseAuthError(r);
      var j = r.json || {};
      if (!j.idToken || !j.localId) return { ok: false, code: 'auth', firebaseCode: 'invalid-response' };
      st.ready = true; st.signedIn = true; st.uid = j.localId;
      persist(st.uid, j.idToken, j.refreshToken, j.expiresIn);
      emit();
      return { ok: true, uid: st.uid };
    } catch (e) {
      return { ok: false, code: (e && e.code) || 'unknown', message: String((e && e.message) || e) };
    } finally { signingIn = false; }
  }

  async function restoreSession() {
    if (!configured) { st.ready = true; emit(); return snapshot(); }
    var s = readSession();
    if (!s || !s.refreshToken) { st.ready = true; st.signedIn = false; st.uid = ''; emit(); return snapshot(); }
    st.ready = true;
    st.signedIn = true; st.uid = s.uid || '';
    try { await ensureIdToken(); } catch (e) { /* offline 이면 로그인 표시 유지(다음 요청에서 재시도), auth 실패면 위에서 정리됨 */ }
    st.ready = true;
    st.signedIn = !!readSession();
    emit();
    return snapshot();
  }

  async function signOut() {
    clearSession();
    st.ready = true; st.signedIn = false; st.uid = '';
    emit();
    return { ok: true };
  }

  function isSignedIn() { return !!st.signedIn; }

  /* ---------- Firestore REST ---------- */
  var FS_BASE = 'https://firestore.googleapis.com/v1/projects/' + FIREBASE_CONFIG.projectId + '/databases/(default)/documents/';
  function fsUrl(path, extraQuery) {
    return FS_BASE + path.split('/').map(encodeURIComponent).join('/') + '?key=' + encodeURIComponent(FIREBASE_CONFIG.apiKey) + (extraQuery ? '&' + extraQuery : '');
  }
  async function fsFetch(path, init, extraQuery) {
    var tok = await ensureIdToken();
    var r = await fetchJson(fsUrl(path, extraQuery), Object.assign({}, init || {}, {
      headers: Object.assign({ Authorization: 'Bearer ' + tok }, (init && init.headers) || {})
    }));
    if (r.status === 401 || r.status === 403) throw Object.assign(new Error('auth'), { code: 'auth' });
    return r;
  }
  function V_s(v) { return { stringValue: String(v == null ? '' : v) }; }
  function V_i(v) { return { integerValue: String(Math.round(Number(v) || 0)) }; }
  function V_ts(ms) { return { timestampValue: new Date(ms).toISOString() }; }
  function V_map(obj) {
    var f = {};
    Object.keys(obj || {}).forEach(function (k) { f[k] = V_i(obj[k]); });
    return { mapValue: { fields: f } };
  }
  function D_s(f, k) { return f && f[k] && typeof f[k].stringValue === 'string' ? f[k].stringValue : ''; }
  function D_i(f, k) { return f && f[k] ? Number(f[k].integerValue || 0) : 0; }
  function D_ts(f, k) { return f && f[k] && f[k].timestampValue ? new Date(f[k].timestampValue).getTime() : 0; }
  function D_map(f, k) {
    var out = {};
    var m = (f && f[k] && f[k].mapValue && f[k].mapValue.fields) || {};
    Object.keys(m).forEach(function (kk) { out[kk] = Number(m[kk].integerValue || 0); });
    return out;
  }
  function maskOf(fields) {
    return Object.keys(fields).map(function (k) { return 'updateMask.fieldPaths=' + encodeURIComponent(k); }).join('&');
  }
  async function fsGetDoc(path) {
    var r = await fsFetch(path, { method: 'GET' });
    if (r.status === 404) return null;
    if (!r.ok) throw Object.assign(new Error('fs-' + r.status), { code: 'unknown' });
    return r.json && r.json.fields ? r.json.fields : null;
  }
  async function fsPatchDoc(path, fields) {
    var r = await fsFetch(path, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ fields: fields })
    }, maskOf(fields));
    if (!r.ok) throw Object.assign(new Error('fs-' + r.status), { code: 'unknown' });
    return r.json;
  }
  async function fsDeleteDoc(path) {
    var r = await fsFetch(path, { method: 'DELETE' });
    if (r.status === 404) return true;
    if (!r.ok) throw Object.assign(new Error('fs-' + r.status), { code: 'unknown' });
    return true;
  }

  /* ---------- 프로필 users/{uid} ---------- */
  async function ensureProfile(now) {
    var uid = st.uid;
    if (!uid) return { ok: false, code: 'auth' };
    var ts = now || Date.now();
    try {
      var cur = await fsGetDoc('users/' + uid);
      if (!cur) {
        await fsPatchDoc('users/' + uid, {
          schema: V_i(1),
          createdAt: V_ts(ts),
          updatedAt: V_ts(ts),
          lastBackupAt: V_ts(ts),
          appVersion: V_s(APP_VERSION)
        });
      } else {
        await fsPatchDoc('users/' + uid, {
          schema: V_i(1),
          updatedAt: V_ts(ts),
          lastBackupAt: V_ts(ts),
          appVersion: V_s(APP_VERSION)
        });
      }
      return { ok: true };
    } catch (e) { return { ok: false, code: (e && e.code) || 'unknown' }; }
  }

  /* ---------- 백업 저장 (latest · prev) ---------- */
  function metaOf(slot, f) {
    return {
      slot: slot,
      createdAt: D_ts(f, 'createdAt'),
      updatedAt: D_ts(f, 'updatedAt'),
      bytes: D_i(f, 'bytes'),
      encoding: D_s(f, 'encoding'),
      checksum: D_s(f, 'checksum'),
      counts: D_map(f, 'counts'),
      appVersion: D_s(f, 'appVersion')
    };
  }
  async function saveBackup(arg) {
    var uid = st.uid;
    if (!uid) return { ok: false, code: 'auth' };
    if (busy) return { ok: false, code: 'busy' };
    busy = true;
    try {
      var jsonStr = arg.jsonStr, checksum = arg.checksum, counts = arg.counts || {};
      var enc = await encodePayload(jsonStr);
      if (enc.error) return { ok: false, code: enc.error };

      var latestPath = 'users/' + uid + '/backups/latest';
      var prevPath = 'users/' + uid + '/backups/prev';
      var old;
      try { old = await fsGetDoc(latestPath); }
      catch (e) { return { ok: false, code: (e && e.code) || 'unknown' }; }

      if (old && D_s(old, 'checksum') === checksum) {
        return {
          ok: true, skipped: true, at: D_ts(old, 'createdAt') || Date.now(),
          checksum: checksum, counts: D_map(old, 'counts'),
          encoding: D_s(old, 'encoding')
        };
      }
      var now = Date.now();
      try {
        if (old) {
          await fsPatchDoc(prevPath, {
            schema: V_i(1),
            uid: V_s(uid),
            createdAt: { timestampValue: old.createdAt.timestampValue },
            updatedAt: { timestampValue: old.updatedAt.timestampValue },
            appVersion: V_s(D_s(old, 'appVersion') || APP_VERSION),
            encoding: V_s(D_s(old, 'encoding')),
            bytes: V_i(D_i(old, 'bytes')),
            checksum: V_s(D_s(old, 'checksum')),
            counts: { mapValue: { fields: old.counts.mapValue.fields } },
            payload: V_s(D_s(old, 'payload'))
          });
        }
        await fsPatchDoc(latestPath, {
          schema: V_i(1),
          uid: V_s(uid),
          createdAt: V_ts(now),
          updatedAt: V_ts(now),
          appVersion: V_s(APP_VERSION),
          encoding: V_s(enc.encoding),
          bytes: V_i(enc.bytes),
          checksum: V_s(checksum),
          counts: V_map(counts),
          payload: V_s(enc.payload)
        });
      } catch (e) { return { ok: false, code: (e && e.code) || 'unknown' }; }
      await ensureProfile(now).catch(function () {});
      return { ok: true, at: now, checksum: checksum, counts: counts, encoding: enc.encoding };
    } catch (e) {
      return { ok: false, code: (e && e.code) || 'unknown' };
    } finally { busy = false; }
  }

  async function loadBackups() {
    var uid = st.uid;
    if (!uid) return { ok: false, code: 'auth' };
    try {
      var pair = await Promise.all([
        fsGetDoc('users/' + uid + '/backups/latest'),
        fsGetDoc('users/' + uid + '/backups/prev')
      ]);
      return {
        ok: true,
        latest: pair[0] ? metaOf('latest', pair[0]) : null,
        prev: pair[1] ? metaOf('prev', pair[1]) : null
      };
    } catch (e) { return { ok: false, code: (e && e.code) || 'unknown' }; }
  }

  async function loadBackupPayload(slot) {
    var uid = st.uid;
    if (!uid) return { ok: false, code: 'auth' };
    if (slot !== 'latest' && slot !== 'prev') return { ok: false, code: 'noBackup' };
    try {
      var f = await fsGetDoc('users/' + uid + '/backups/' + slot);
      if (!f) return { ok: false, code: 'noBackup' };
      var encoding = D_s(f, 'encoding');
      var payload = D_s(f, 'payload');
      var checksum = D_s(f, 'checksum');
      var meta = metaOf(slot, f);
      var jsonStr;
      try { jsonStr = await decodePayload(encoding, payload); }
      catch (e) { return { ok: false, code: (e && e.code) || 'corrupt' }; }
      var hash = '';
      try { hash = await sha256Hex(jsonStr); } catch (e) { hash = ''; }
      if (!hash || hash !== checksum) return { ok: false, code: 'corrupt' };
      var parsed;
      try { parsed = JSON.parse(jsonStr); } catch (e) { return { ok: false, code: 'corrupt' }; }
      return { ok: true, payload: parsed, meta: meta, encoding: encoding };
    } catch (e) { return { ok: false, code: (e && e.code) || 'unknown' }; }
  }

  /* ---------- 계정 삭제 (App Store 5.1.1(v)) ---------- */
  async function deleteAccount() {
    var uid = st.uid;
    if (!uid) return { ok: false, code: 'auth' };
    if (!configured) return { ok: false, code: 'not_configured' };
    if (busy) return { ok: false, code: 'busy' };
    busy = true;
    try {
      var fresh = await signIn();          // Apple 재인증(새 nonce) → 최근 로그인 요건 충족
      if (!fresh.ok) return fresh;
      if (fresh.uid !== uid) return { ok: false, code: 'differentAccount' };
      try {
        var tok = await ensureIdToken();
        await fsDeleteDoc('users/' + uid + '/backups/latest');
        await fsDeleteDoc('users/' + uid + '/backups/prev');
        await fsDeleteDoc('users/' + uid);
        var del = await fetchJson(DELETE_URL + encodeURIComponent(FIREBASE_CONFIG.apiKey), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ idToken: tok })
        });
        if (!del.ok) {
          var msg = (del.json && del.json.error && del.json.error.message) || '';
          if (/TOKEN_EXPIRED|INVALID_ID_TOKEN|CREDENTIAL_TOO_OLD/.test(String(msg))) return { ok: false, code: 'auth' };
          return { ok: false, code: 'unknown', message: String(msg) };
        }
      } catch (e) { return { ok: false, code: (e && e.code) || 'unknown' }; }
      clearSession();
      st.signedIn = false; st.uid = '';
      emit();
      return { ok: true };
    } finally { busy = false; }
  }

  window.WorryDollCloud = {
    available: true,
    version: APP_VERSION,
    configured: configured,
    onState: function (cb) { if (typeof cb === 'function') listeners.push(cb); },
    offState: function (cb) { listeners = listeners.filter(function (x) { return x !== cb; }); },
    restoreSession: restoreSession,
    signIn: signIn,
    signOut: signOut,
    isSignedIn: isSignedIn,
    ensureProfile: ensureProfile,
    saveBackup: saveBackup,
    loadBackups: loadBackups,
    loadBackupPayload: loadBackupPayload,
    deleteAccount: deleteAccount,
    _test: {
      config: FIREBASE_CONFIG,
      limits: { JSON_ENC_MAX_BYTES: JSON_ENC_MAX_BYTES, B64_MAX_CHARS: B64_MAX_CHARS },
      encodePayload: encodePayload,
      decodePayload: decodePayload,
      randomNonce: randomNonce
    }
  };
})();
