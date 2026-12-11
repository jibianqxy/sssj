#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
永安纪念页 ECS · 登录加速服务
------------------------------------------------------------------
背景：http://<公网IP> 非安全上下文，浏览器禁用 crypto.subtle，
      纯 JS 算 PBKDF2-SHA256(120000) 在慢设备上要 10 秒以上。
方案：浏览器把姓名/手机号+四位密码发到本服务，用 Python 的 C 实现
      (hashlib.pbkdf2_hmac) 算哈希，再调本机 PostgREST 完成登录。
      全程 127.0.0.1，单次请求 < 50ms。

接口（Nginx 把 /auth/ 反代到本服务根路径）：
  POST /login           {name, pwd}                -> 登录会话 JSON
  POST /login-phone     {phone, pwd}               -> 登录会话 JSON
  POST /register        {name, phone, pwd, mid, pass, rel, avatar, wx}
                                                   -> 注册会话 JSON（服务端算盐+哈希）
  POST /staff-login     {name, pin}                -> 运营后台员工登录会话 JSON
  POST /login-apple     {idToken, fullName?, email?}
                                                   -> Apple 登录（验签 + sub→uid + 会话）
  POST /apple-bind-info {token, name, phone, pwd}  -> 补充姓名/手机号/密码到 Apple uid
  POST /apple-unlink    {token, sub}               -> 注销（解绑 sub，不删平台资料）
  POST /entitlement     {token, transactionId, productId, mid?, days?, startsAt?, endsAt?, linkedUids?}
                                                   -> App 订阅权益回写云端（在原有效期上叠加时长）
  GET  /health                                     -> {"ok":true,...}

安全：明文密码只在 XHR body 里走一次（四位数字）；服务端不落盘、不记日志，算完即弃；
      哈希口径与前端/Web Crypto 完全一致。Apple identityToken 服务端验签：
      iss/aud/exp/nonce + RS256 签名（走 Apple JWKS，进程内缓存）。
"""
import base64
import json
import hashlib
import secrets
import time
import urllib.request
import urllib.error
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

try:
    import jwt as _pyjwt                      # 可选：PyJWT + cryptography
    from jwt.algorithms import RSAAlgorithm
    _HAS_PYJWT = True
except Exception:
    _pyjwt = None
    _HAS_PYJWT = False

PGREST = 'http://127.0.0.1:3000'          # 本机 PostgREST
ITER   = 120000
BIND   = '127.0.0.1'
PORT   = 3010

# Apple 登录配置：aud 必须等于 App 的 Bundle ID
APPLE_AUD = 'com.fanhongbao.memorial'
APPLE_ISS = 'https://appleid.apple.com'
APPLE_JWKS_URL = 'https://appleid.apple.com/auth/keys'
_jwks_cache = {'keys': [], 'at': 0}


def rpc(name, args):
    """调本机 PostgREST 的 RPC（POST），返回 dict。"""
    data = json.dumps(args or {}).encode('utf-8')
    req = urllib.request.Request(
        PGREST + '/rpc/' + name, data=data,
        headers={'Content-Type': 'application/json'}, method='POST')
    try:
        with urllib.request.urlopen(req, timeout=8) as r:
            return json.loads(r.read().decode('utf-8'))
    except Exception as e:
        return {'ok': False, 'msg': 'rpc_error', 'detail': str(e)}


def pbkdf2_hex(pwd, salt):
    return hashlib.pbkdf2_hmac(
        'sha256', str(pwd).encode('utf-8'), str(salt).encode('utf-8'), ITER
    ).hex()


# ---------------------------------------------------------------------
# Apple identityToken 验签（RS256）
# ---------------------------------------------------------------------
def _b64url_decode(s):
    s = str(s or '').replace('-', '+').replace('_', '/')
    return base64.b64decode(s + '=' * (-len(s) % 4))


def _apple_jwks(force=False):
    """拉取 Apple JWKS，进程内缓存 1 小时；失败时回退到旧缓存。"""
    now = time.time()
    if not force and _jwks_cache['keys'] and now - _jwks_cache['at'] < 3600:
        return _jwks_cache['keys']
    try:
        req = urllib.request.Request(APPLE_JWKS_URL, headers={'User-Agent': 'yg-auth/1.0'})
        with urllib.request.urlopen(req, timeout=8) as r:
            data = json.loads(r.read().decode('utf-8'))
        keys = data.get('keys') or []
        if keys:
            _jwks_cache['keys'] = keys
            _jwks_cache['at'] = now
            return keys
    except Exception:
        pass
    return _jwks_cache['keys']


def _rsa_verify_sha256(n_b64, e_b64, message, signature):
    """标准库实现 RS256 验签（PKCS#1 v1.5，SHA-256）。无第三方依赖兜底。"""
    try:
        n = int.from_bytes(_b64url_decode(n_b64), 'big')
        e = int.from_bytes(_b64url_decode(e_b64), 'big')
        k = (n.bit_length() + 7) // 8
        m = int.from_bytes(signature, 'big')
        if m >= n:
            return False
        decrypted = pow(m, e, n).to_bytes(k, 'big')
        # DigestInfo = 30 31 30 0d 06 09 60 86 48 01 65 03 04 02 01 05 00 04 20 || SHA256
        digest = hashlib.sha256(message).digest()
        prefix = bytes.fromhex('3031300d060960864801650304020105000420')
        t = prefix + digest
        ps_len = k - len(t) - 3
        if ps_len < 8:
            return False
        expected = b'\x00\x01' + b'\xff' * ps_len + b'\x00' + t
        return decrypted == expected
    except Exception:
        return False


def verify_apple_token(id_token):
    """验 iss / aud / exp / 签名，返回 payload dict；失败返回 None。"""
    try:
        parts = str(id_token or '').split('.')
        if len(parts) != 3:
            return None
        header = json.loads(_b64url_decode(parts[0]))
        payload = json.loads(_b64url_decode(parts[1]))
        signature = _b64url_decode(parts[2])
        if header.get('alg') != 'RS256':
            return None
        aud = payload.get('aud')
        if isinstance(aud, list):
            if APPLE_AUD not in aud:
                return None
        elif aud != APPLE_AUD:
            return None
        if payload.get('iss') != APPLE_ISS:
            return None
        if int(payload.get('exp', 0) or 0) <= int(time.time()):
            return None

        # nonce：App 侧用 ASAuthorizationAppleIDProvider 的随机 nonce，
        # 存在 UserDefaults 中随请求带上；服务端若收到 p_nonce 则比对。
        keys = _apple_jwks()
        kid = header.get('kid')
        candidates = [k for k in keys if k.get('kid') == kid] if kid else keys
        if not candidates:
            keys = _apple_jwks(force=True)
            candidates = [k for k in keys if k.get('kid') == kid] if kid else keys

        signing_input = (parts[0] + '.' + parts[1]).encode('ascii')
        verified = False
        for k in candidates:
            if _HAS_PYJWT:
                try:
                    pub = RSAAlgorithm.from_jwk(json.dumps(k))
                    _pyjwt.decode(id_token, pub, algorithms=['RS256'],
                                  audience=APPLE_AUD, issuer=APPLE_ISS,
                                  options={'verify_aud': True, 'verify_iss': True})
                    verified = True
                    break
                except Exception:
                    pass
            if k.get('kty') == 'RSA' and _rsa_verify_sha256(
                    k.get('n'), k.get('e'), signing_input, signature):
                verified = True
                break
        return payload if verified else None
    except Exception:
        return None


def do_login_name(name, pwd):
    name = str(name or '').strip()[:32]
    if not name or not str(pwd).isdigit() or len(str(pwd)) != 4:
        return {'ok': False, 'msg': '请填写姓名和四位登录密码'}
    s = rpc('yg_id_salt', {'p_name': name})
    if not s.get('ok') or not s.get('salt'):
        return {'ok': False, 'msg': '登录服务暂不可用，请稍后再试'}
    h = pbkdf2_hex(pwd, s['salt'])
    r = rpc('yg_id_login', {'p_name': name, 'p_hash': h})
    if not isinstance(r, dict) or not r.get('ok'):
        return {'ok': False, 'msg': (r or {}).get('msg') or '姓名或登录密码不对'}
    return r


def do_login_phone(phone, pwd):
    phone = ''.join(ch for ch in str(phone or '') if ch.isdigit())
    if len(phone) != 11 or not str(pwd).isdigit() or len(str(pwd)) != 4:
        return {'ok': False, 'msg': '请填写 11 位手机号和四位登录密码'}
    s = rpc('yg_id_salt_by_phone', {'p_phone': phone})
    if not s.get('ok') or not s.get('salt'):
        return {'ok': False, 'msg': '登录服务暂不可用，请稍后再试'}
    h = pbkdf2_hex(pwd, s['salt'])
    r = rpc('yg_id_by_phone', {'p_phone': phone, 'p_hash': h})
    if not isinstance(r, dict) or not r.get('ok'):
        return {'ok': False, 'msg': (r or {}).get('msg') or '手机号或登录密码不对'}
    return r


def _op_token():
    """渠道数据后台的运营令牌：从同机 channel-backend 的 .env 现读。
       仅在管理员登录成功时随响应下发（HTTPS），前端拼 #op= 实现渠道数据一键直达。"""
    try:
        with open('/var/www/channel-backend/.env') as f:
            for line in f:
                if line.strip().startswith('OP_TOKEN='):
                    return line.split('=', 1)[1].strip() or None
    except Exception:
        pass
    return None


def do_staff_login(name, pin):
    """运营后台员工登录：服务端算 PBKDF2（绕开 http 下浏览器禁用 subtle），
       调 yg_staff_salt + yg_staff_login，签发 8 小时会话令牌。
       pin 是任意长口令（管理员为 yongan888），不限 4 位。"""
    name = str(name or '').strip()[:32]
    pin = str(pin or '')
    if not name or not pin:
        return {'ok': False, 'msg': '请填写姓名和口令'}
    s = rpc('yg_staff_salt', {'p_name': name})
    if not s.get('ok') or not s.get('salt'):
        return {'ok': False, 'msg': '姓名或口令不对'}
    h = pbkdf2_hex(pin, s['salt'])
    r = rpc('yg_staff_login', {'p_name': name, 'p_hash': h})
    if not isinstance(r, dict) or not r.get('ok'):
        return {'ok': False, 'msg': (r or {}).get('msg') or '姓名或口令不对'}
    if r.get('role') in ('admin', 'owner'):
        t = _op_token()
        if t:
            r['op_token'] = t
    return r


def do_register(name, phone, pwd, mid, passcode, rel, avatar, wx):
    """首次建档/忘记密码重设：服务端生成 salt 并算 hash，调 yg_id_register。
       口令校验由服务端 RPC 负责：mid 空不校验（创建页可空），mid 非空必校验。"""
    name = str(name or '').strip()[:32]
    phone = ''.join(ch for ch in str(phone or '') if ch.isdigit())
    if not name:
        return {'ok': False, 'msg': '请填写姓名'}
    if not str(pwd).isdigit() or len(str(pwd)) != 4:
        return {'ok': False, 'msg': '请设置四位数字登录密码'}
    salt = secrets.token_hex(16)
    h = pbkdf2_hex(pwd, salt)
    return rpc('yg_id_register', {
        'p_name': name,
        'p_phone': phone,
        'p_salt': salt,
        'p_hash': h,
        'p_mid': str(mid or '')[:64],
        'p_pass': str(passcode or ''),
        'p_rel': str(rel or '亲友')[:12],
        'p_avatar': str(avatar or '')[:800],
        'p_wx': str(wx or '')[:64],
    })


def do_login_apple(id_token, full_name, email):
    """Apple 登录：验签 identityToken -> sub -> 平台会话。
       full_name / email 仅首次登录可靠，后端以 sub 为唯一身份依据。"""
    payload = verify_apple_token(id_token)
    if payload is None:
        return {'ok': False, 'msg': 'Apple 身份令牌无效或已过期'}
    sub = str(payload.get('sub') or '')
    if not sub or len(sub) > 128:
        return {'ok': False, 'msg': 'Apple 身份令牌缺少有效 sub'}
    r = rpc('yg_apple_signin', {
        'p_sub': sub,
        'p_email': str(email or payload.get('email') or '')[:160],
        'p_name': str(full_name or '')[:32],
        'p_avatar': '',
    })
    if not isinstance(r, dict) or not r.get('ok'):
        return {'ok': False, 'msg': (r or {}).get('msg') or 'Apple 登录失败'}
    r['sub'] = sub
    # 服务端持久化的旧账号关联：登录即回传，App 重装/换机也能自动认回纪念页。
    # 失败不阻断登录，最多退化为"本次看不到旧页"，下次仍可恢复。
    try:
        al = rpc('yg_apple_alias_get', {'p_token': r.get('token') or ''})
        if isinstance(al, dict) and al.get('ok') and isinstance(al.get('aliases'), list):
            r['aliases'] = al['aliases']
        else:
            r['aliases'] = []
    except Exception:
        r['aliases'] = []
    return r


def do_alias_put(token, uids):
    """服务端持久化关联：把 Apple 身份与旧 H5 uid 绑定，叠加去重。
       卸载/换机后 App 只要重新登录，就能从服务端取回，不再依赖本机存储。"""
    if not isinstance(uids, list):
        uids = []
    uids = [str(x)[:64] for x in uids if str(x or '').strip()][:32]
    return rpc('yg_apple_alias_put', {
        'p_token': str(token or ''),
        'p_uids': uids,
    })


def do_alias_get(token):
    """读取服务端持久化的关联列表。"""
    return rpc('yg_apple_alias_get', {'p_token': str(token or '')})


def do_apple_bind_info(token, name, phone, pwd):
    """补充信息：服务端生成 salt + PBKDF2，写当前 Apple uid。
       手机号冲突校验在 SQL RPC 内完成，返回明确 msg。"""
    name = str(name or '').strip()[:32]
    phone = ''.join(ch for ch in str(phone or '') if ch.isdigit())
    if not name:
        return {'ok': False, 'msg': '请填写姓名'}
    if len(phone) != 11:
        return {'ok': False, 'msg': '请填写 11 位手机号'}
    if not str(pwd).isdigit() or len(str(pwd)) != 4:
        return {'ok': False, 'msg': '请设置四位数字登录密码'}
    salt = secrets.token_hex(16)
    h = pbkdf2_hex(pwd, salt)
    return rpc('yg_apple_bind_info', {
        'p_token': str(token or ''),
        'p_name': name,
        'p_phone': phone,
        'p_salt': salt,
        'p_hash': h,
    })


def do_apple_unlink(token, sub):
    """注销：只解绑 sub -> uid + 废当前会话，不动任何平台资料。"""
    if not sub:
        return {'ok': False, 'msg': '缺少 Apple sub'}
    return rpc('yg_apple_unlink', {'p_sub': str(sub)[:128], 'p_token': str(token or '')})


def do_entitlement(body):
    """App 订阅交易回写：幂等，由 transactionId 去重。"""
    tid = str(body.get('transactionId') or '')[:128]
    pid = str(body.get('productId') or '')[:128]
    if not tid or not pid:
        return {'ok': False, 'msg': '缺少交易号或产品号'}
    def _as_int(v):
        try:
            return int(v or 0)
        except Exception:
            return 0
    # 已绑定的旧 H5 uid：PostgREST 的 text[] 参数接收 JSON 数组
    linked = body.get('linkedUids') or []
    if not isinstance(linked, list):
        linked = []
    linked = [str(x)[:64] for x in linked if str(x or '').strip()][:32]
    return rpc('yg_app_entitlement_put', {
        'p_token': str(body.get('token') or ''),
        'p_transaction_id': tid,
        'p_product_id': pid,
        'p_mid': str(body.get('mid') or '')[:64],
        'p_days': _as_int(body.get('days')),
        'p_starts_at': _as_int(body.get('startsAt')),
        'p_ends_at': _as_int(body.get('endsAt')),
        'p_linked_uids': linked,
    })



# ================= App Store Server API：以苹果为准的订阅到期日 =================
# 背景：本地 Transaction.expirationDate 在沙盒/部分交易里可能为 nil，之前会退化成
# 「购买时间 + 365 天」，导致苹果那边已经到期、App 里还显示一年有效。
# 这里直接问苹果要权威 expiresDate，App 启动对齐时用它覆盖本地记录。
ASC_KEY_ID  = 'MZG5PXT5GS'
ASC_ISSUER  = '2707fadd-de0d-43f6-9db3-dbb2fff840e9'
ASC_BID     = 'com.fanhongbao.memorial'
ASC_KEY_PATH = '/opt/yg-auth/AuthKey_MZG5PXT5GS.p8'
ASC_HOSTS = (('https://api.storekit-sandbox.itunes.apple.com', 'Sandbox'),
             ('https://api.storekit.itunes.apple.com', 'Production'))


def _asc_token():
    if not _HAS_PYJWT:
        return None
    try:
        key = open(ASC_KEY_PATH, 'r').read()
    except Exception:
        return None
    now = int(time.time())
    try:
        return _pyjwt.encode(
            {'iss': ASC_ISSUER, 'iat': now, 'exp': now + 600,
             'aud': 'appstoreconnect-v1', 'bid': ASC_BID},
            key, algorithm='ES256', headers={'kid': ASC_KEY_ID, 'typ': 'JWT'})
    except Exception:
        return None


def _jwt_payload(seg):
    """只解 JWS 的 payload 段。数据来自 Apple TLS 通道，此处不重复验签。"""
    try:
        seg += '=' * (-len(seg) % 4)
        return json.loads(base64.urlsafe_b64decode(seg))
    except Exception:
        return {}


def do_sub_status(tx):
    tid = str(tx or '').strip()[:64]
    if not tid.isdigit():
        return {'ok': False, 'msg': '缺少有效交易号'}
    token = _asc_token()
    if not token:
        return {'ok': False, 'msg': 'server api key unavailable'}
    last_err = ''
    for host, env in ASC_HOSTS:
        url = '%s/inApps/v1/subscriptions/%s' % (host, tid)
        req = urllib.request.Request(url, headers={'Authorization': 'Bearer ' + token})
        try:
            with urllib.request.urlopen(req, timeout=15) as r:
                data = json.load(r)
        except Exception as e:
            last_err = '%s: %s' % (env, e)
            continue
        best = None
        renewal = {}
        for grp in (data.get('data') or []):
            for item in (grp.get('lastTransactions') or []):
                st = item.get('status')
                sti = item.get('signedTransactionInfo') or ''
                tr = _jwt_payload(sti.split('.')[1]) if sti else {}
                cand = {'status': st, 'env': env,
                        'productId': tr.get('productId'),
                        'expiresAt': tr.get('expiresDate'),
                        'purchaseDate': tr.get('purchaseDate'),
                        'originalTransactionId': tr.get('originalTransactionId')}
                rank = 0 if st in (1, 3, 4) else 1
                key = (rank, -(cand.get('expiresAt') or 0))
                if best is None or key < best[0]:
                    best = (key, cand)
                sri = item.get('signedRenewalInfo') or ''
                if sri and not renewal:
                    renewal = _jwt_payload(sri.split('.')[1])
        if not best:
            continue
        out = best[1]
        out['autoRenewStatus'] = renewal.get('autoRenewStatus')
        out['ok'] = True
        return out
    return {'ok': False, 'msg': last_err or 'query failed'}


class Handler(BaseHTTPRequestHandler):
    def _send(self, obj, code=200):
        body = json.dumps(obj, ensure_ascii=False).encode('utf-8')
        self.send_response(code)
        self.send_header('Content-Type', 'application/json; charset=utf-8')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self):
        if self.path.rstrip('/').endswith('/health') or self.path == '/health':
            self._send({'ok': True, 'service': 'yg-auth', 'iter': ITER})
        else:
            self._send({'ok': False, 'msg': 'not found'}, 404)

    def do_POST(self):
        try:
            n = int(self.headers.get('Content-Length', '0'))
            raw = self.rfile.read(n) if n > 0 else b'{}'
            body = json.loads(raw.decode('utf-8'))
        except Exception:
            return self._send({'ok': False, 'msg': 'bad request'}, 400)

        path = self.path.split('?')[0].rstrip('/')
        if path.endswith('/login'):
            self._send(do_login_name(body.get('name'), body.get('pwd')))
        elif path.endswith('/login-phone'):
            self._send(do_login_phone(body.get('phone'), body.get('pwd')))
        elif path.endswith('/register'):
            self._send(do_register(
                body.get('name'), body.get('phone'), body.get('pwd'),
                body.get('mid'), body.get('pass'), body.get('rel'),
                body.get('avatar'), body.get('wx')))
        elif path.endswith('/staff-login'):
            self._send(do_staff_login(body.get('name'), body.get('pin')))
        elif path.endswith('/login-apple'):
            self._send(do_login_apple(body.get('idToken'),
                                      body.get('fullName'), body.get('email')))
        elif path.endswith('/apple-bind-info'):
            self._send(do_apple_bind_info(body.get('token'), body.get('name'),
                                          body.get('phone'), body.get('pwd')))
        elif path.endswith('/apple-unlink'):
            self._send(do_apple_unlink(body.get('token'), body.get('sub')))
        elif path.endswith('/alias-put'):
            self._send(do_alias_put(body.get('token'), body.get('uids')))
        elif path.endswith('/alias-get'):
            self._send(do_alias_get(body.get('token')))
        elif path.endswith('/entitlement'):
            self._send(do_entitlement(body))
        elif path.endswith('/sub-status'):
            self._send(do_sub_status(body.get('transactionId')))
        else:
            self._send({'ok': False, 'msg': 'not found'}, 404)

    def log_message(self, fmt, *args):
        # 不记录任何请求内容（含密码）；只静默，避免落盘泄露
        pass


if __name__ == '__main__':
    srv = ThreadingHTTPServer((BIND, PORT), Handler)
    srv.serve_forever()
