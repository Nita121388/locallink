import crypto from 'node:crypto';
import fs from 'node:fs';
import https from 'node:https';

/**
 * 证书固定（certSha256）+ 流式 HTTPS 客户端。
 * 与 Windows Agent / ll.mjs 的约定一致：服务端为自签证书，靠**指纹固定**防中间人，
 * 每个连接在 secureConnect 阶段复核，绝不使用 NODE_TLS_REJECT_UNAUTHORIZED=0。
 */

export function fingerprintOfCert(cert) {
  if (!cert || !cert.raw) return '';
  return crypto.createHash('sha256').update(cert.raw).digest('hex');
}

export function verifySocketPin(socket, expected) {
  if (!expected) return true;
  const fp = fingerprintOfCert(socket.getPeerCertificate(true));
  if (fp !== String(expected).toLowerCase()) {
    const err = new Error(`服务端证书指纹不匹配（期望 ${expected.slice(0, 16)}…，实际 ${fp.slice(0, 16)}…）`);
    err.code = 'E_TLS_PIN';
    throw err;
  }
  return true;
}

/**
 * 发起 HTTPS 请求（返回 IncomingMessage，供流式读写）。
 * @param {object} opts
 * @param {string} opts.url
 * @param {string} [opts.method]
 * @param {object} [opts.headers]
 * @param {string} [opts.certSha256]
 */
export function requestStream({ url, method = 'GET', headers = {}, certSha256 = '', timeoutMs = 60000 }) {
  const target = new URL(url);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch {}
      reject(err);
    };
    const req = https.request(
      {
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        method,
        headers,
        agent: false,
        rejectUnauthorized: false,
      },
      (res) => {
        if (settled) return;
        settled = true;
        res.setTimeout(timeoutMs, () => {
          try { res.destroy(new Error('读取超时')); } catch {}
        });
        resolve(res);
      }
    );
    req.setTimeout(timeoutMs, () => fail(new Error('请求超时')));
    req.on('socket', (socket) => {
      const check = () => {
        try {
          verifySocketPin(socket, certSha256);
        } catch (err) {
          fail(err);
        }
      };
      if (socket.encrypted && !socket.connecting) check();
      else socket.once('secureConnect', check);
    });
    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    req.end();
  });
}

/** 下载 url → dest 文件（支持 Range 续传），返回 { size, sha256 } */
export async function downloadToFile({ url, dest, certSha256, expectedSize = 0, onProgress = () => {} }) {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const cryptoMod = await import('node:crypto');
  const dir = path.dirname(dest);
  fs.mkdirSync(dir, { recursive: true });
  let offset = 0;
  try {
    offset = fs.statSync(dest).size;
  } catch {
    offset = 0;
  }
  if (expectedSize > 0 && offset > expectedSize) {
    fs.rmSync(dest, { force: true });
    offset = 0;
  }
  const headers = offset > 0 ? { Range: `bytes=${offset}-` } : {};
  const res = await requestStream({ url, headers, certSha256 });
  if (res.statusCode !== 200 && res.statusCode !== 206) {
    const err = new Error(`下载失败 HTTP ${res.statusCode}`);
    err.code = 'E_TRANSFER';
    throw err;
  }
  const hash = cryptoMod.createHash('sha256');
  const existed = offset > 0 && res.statusCode === 206;
  if (existed) {
    // 续传：先对已有部分重算哈希
    await new Promise((resolve, reject) => {
      fs.createReadStream(dest)
        .on('data', (c) => hash.update(c))
        .on('end', resolve)
        .on('error', reject);
    });
  } else if (offset > 0 && res.statusCode === 200) {
    fs.rmSync(dest, { force: true });
    offset = 0;
  }
  let total = offset;
  const ws = fs.createWriteStream(dest, { flags: offset > 0 && res.statusCode === 206 ? 'a' : 'w' });
  await new Promise((resolve, reject) => {
    res.on('data', (chunk) => {
      total += chunk.length;
      hash.update(chunk);
      if (!ws.write(chunk)) res.pause();
      ws.once('drain', () => res.resume());
      onProgress(total, Number(res.headers['content-length'] || 0) + offset);
    });
    res.on('end', () => ws.end());
    res.on('error', reject);
    ws.on('error', reject);
    ws.on('finish', resolve);
  });
  return { size: total, sha256: hash.digest('hex') };
}

/** 上传本地文件 → url（流式），返回 { status, json, bytes } */
export function uploadFile({ url, srcPath, certSha256, sha256 = '', onProgress = () => {} }) {
  const target = new URL(url);
  const stat = fs.statSync(srcPath);
  const headers = { 'Content-Type': 'application/octet-stream', 'Content-Length': stat.size };
  if (sha256) headers['X-File-Sha256'] = String(sha256);
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { req.destroy(); } catch {}
      reject(err);
    };
    const req = https.request(
      {
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        method: 'PUT',
        headers,
        agent: false,
        rejectUnauthorized: false,
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          if (settled) return;
          settled = true;
          if (res.statusCode !== 200 && res.statusCode !== 201) {
            return reject(new Error(`上传失败 HTTP ${res.statusCode}`));
          }
          let json = null;
          try { json = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch {}
          resolve({ status: res.statusCode, json, bytes: Buffer.concat(chunks).length });
        });
        res.on('error', fail);
      }
    );
    req.setTimeout(60000, () => fail(new Error('上传超时')));
    req.on('socket', (socket) => {
      const check = () => {
        try { verifySocketPin(socket, certSha256); } catch (e) { fail(e); }
      };
      if (socket.encrypted && !socket.connecting) check();
      else socket.once('secureConnect', check);
    });
    req.on('error', fail);
    const rs = fs.createReadStream(srcPath);
    let done = 0;
    rs.on('data', (chunk) => {
      done += chunk.length;
      onProgress(done, stat.size);
    });
    rs.on('error', fail);
    rs.pipe(req);
  });
}
