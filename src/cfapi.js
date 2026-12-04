'use strict';
/*
 * Cloudflare API 封装：用用户自己的 API Token 创建 / 复用远程管理的命名隧道，
 * 写入 ingress（主机名 → 本机手机端口），创建代理 CNAME，获取隧道运行 Token。
 * Token 仅在内存与 VS Code SecretStorage 中流转，不写日志、不写配置或源码文件。
 */
const https = require('https');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');

const API = 'https://api.cloudflare.com/client/v4';
const DNS_COMMENT = 'Breezell CF Phone Tunnel';
const LEGACY_DNS_COMMENTS = new Set([DNS_COMMENT, 'Breezell CF 手机隧道']);

function request(token, method, apiPath, body) {
	return new Promise((resolve, reject) => {
		const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
		const req = https.request(API + apiPath, {
			method,
			headers: {
				authorization: `Bearer ${token}`,
				'content-type': 'application/json',
				'user-agent': 'cf-phone-tunnel',
				...(data ? { 'content-length': data.length } : {}),
			},
		}, res => {
			let text = '';
			res.setEncoding('utf8');
			res.on('data', c => { text += c; });
			res.on('end', () => {
				let json;
				try { json = JSON.parse(text); } catch { json = undefined; }
				if (json && json.success) {
					resolve(json.result);
					return;
				}
				const errs = json && Array.isArray(json.errors) ? json.errors.map(e => `${e.code}: ${e.message}`).join('; ') : text.slice(0, 200);
				reject(new Error(`Cloudflare API ${method} ${apiPath.split('?')[0]} → HTTP ${res.statusCode} ${errs}`));
			});
			res.on('error', reject);
		});
		req.setTimeout(20_000, () => req.destroy(new Error('Cloudflare API request timed out')));
		req.on('error', reject);
		if (data) {
			req.write(data);
		}
		req.end();
	});
}

const verify = token => request(token, 'GET', '/user/tokens/verify');

const listZones = async token => {
	const zones = await request(token, 'GET', '/zones?per_page=50&status=active');
	return zones.map(z => ({ id: z.id, name: z.name, accountId: z.account && z.account.id }));
};

function tunnelName() {
	const host = os.hostname().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '') || 'pc';
	return `breezell-phone-${host}`;
}

/**
 * 一键配置固定域名。
 * @returns {Promise<{ tunnelId: string, tunnelName: string, accountId: string, zoneId: string, hostname: string, runToken: string }>}
 */
async function provision(token, { zone, hostname, port, log }) {
	const accountId = zone.accountId;
	const name = tunnelName();
	const say = m => log && log(m);

	let tunnel = (await request(token, 'GET', `/accounts/${accountId}/cfd_tunnel?is_deleted=false&name=${encodeURIComponent(name)}`))[0];
	if (tunnel) {
		say(`Reusing existing tunnel ${name} (${tunnel.id})`);
	} else {
		tunnel = await request(token, 'POST', `/accounts/${accountId}/cfd_tunnel`, { name, config_src: 'cloudflare' });
		say(`Created tunnel ${name} (${tunnel.id})`);
	}

	await request(token, 'PUT', `/accounts/${accountId}/cfd_tunnel/${tunnel.id}/configurations`, {
		config: {
			ingress: [
				{ hostname, service: `http://127.0.0.1:${port}`, originRequest: {} },
				{ service: 'http_status:404' },
			],
		},
	});
	say(`Configured ingress: ${hostname} → http://127.0.0.1:${port}`);

	const target = `${tunnel.id}.cfargotunnel.com`;
	const existing = await request(token, 'GET', `/zones/${zone.id}/dns_records?name=${encodeURIComponent(hostname)}`);
	const record = existing[0];
	if (!record) {
		await request(token, 'POST', `/zones/${zone.id}/dns_records`, { type: 'CNAME', name: hostname, content: target, proxied: true, ttl: 1, comment: DNS_COMMENT });
		say(`Created DNS: ${hostname} CNAME ${target} (proxied)`);
	} else if (record.type === 'CNAME' && record.content === target) {
		say(`DNS already points to this tunnel, no changes needed`);
	} else if (record.type === 'CNAME' && /\.cfargotunnel\.com$/i.test(record.content) && LEGACY_DNS_COMMENTS.has(record.comment)) {
		await request(token, 'PATCH', `/zones/${zone.id}/dns_records/${record.id}`, { content: target, proxied: true, comment: DNS_COMMENT });
		say(`Updated plugin-managed DNS record to point to the tunnel`);
	} else {
		throw new Error(`${hostname} already has a ${record.type} record (${record.content}). Refusing to overwrite an existing record — pick another subdomain.`);
	}

	const runToken = await request(token, 'GET', `/accounts/${accountId}/cfd_tunnel/${tunnel.id}/token`);
	return { tunnelId: tunnel.id, tunnelName: name, accountId, zoneId: zone.id, hostname, runToken };
}

/** 撤销：删除指向该隧道的 DNS 记录与隧道本身 */
async function teardown(token, info, log) {
	const say = m => log && log(m);
	const target = `${info.tunnelId}.cfargotunnel.com`;
	const recs = await request(token, 'GET', `/zones/${info.zoneId}/dns_records?name=${encodeURIComponent(info.hostname)}`);
	for (const r of recs) {
		if (r.type === 'CNAME' && r.content === target) {
			await request(token, 'DELETE', `/zones/${info.zoneId}/dns_records/${r.id}`);
			say(`Deleted DNS: ${info.hostname}`);
		}
	}
	try {
		await request(token, 'DELETE', `/accounts/${info.accountId}/cfd_tunnel/${info.tunnelId}/connections`);
	} catch { /* ignore when no active connections exist */ }
	await request(token, 'DELETE', `/accounts/${info.accountId}/cfd_tunnel/${info.tunnelId}`);
	say(`Deleted tunnel ${info.tunnelName || info.tunnelId}`);
}

function parseTokenText(text) {
	const tokenLine = String(text || '').trim().split(/\r?\n/).map(s => s.trim()).filter(l => l && !l.startsWith('#')).pop() || '';
	const value = tokenLine.includes('=') ? tokenLine.split('=').pop().trim().replace(/^["']|["']$/g, '') : tokenLine;
	if (value.length < 20) {
		throw new Error('File content does not look like a Cloudflare API Token');
	}
	return value;
}

/** 用当前 Windows 用户的 DPAPI 解密 .dpapi 文件；明文只通过 stdout 回到本进程 */
function readDpapiFile(file) {
	return new Promise((resolve, reject) => {
		if (process.platform !== 'win32') {
			reject(new Error('Windows DPAPI decryption is only available on Windows'));
			return;
		}
		if (!fs.existsSync(file)) {
			reject(new Error(`Key file not found: ${file}`));
			return;
		}
		const script = 'Add-Type -AssemblyName System.Security; $b=[IO.File]::ReadAllBytes($env:CFPT_KEY_FILE); '
			+ '$p=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser); '
			+ '[Console]::Out.Write([Convert]::ToBase64String($p))';
		cp.execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script], {
			env: { ...process.env, CFPT_KEY_FILE: file },
			windowsHide: true,
			timeout: 20_000,
		}, (err, stdout, stderr) => {
			if (err) {
				reject(new Error(`DPAPI decrypt failed: ${(stderr || err.message).trim().split(/\r?\n/)[0]}`));
				return;
			}
			try {
				const text = Buffer.from(String(stdout).trim(), 'base64').toString('utf8');
				resolve(parseTokenText(text));
			} catch (e) {
				reject(e);
			}
		});
	});
}

/** 读取本地 Token 文件：.dpapi 走 Windows DPAPI 解密，其余按纯文本读取 */
async function readKeyFile(file) {
	if (!file || !fs.existsSync(file)) {
		throw new Error(`Key file not found: ${file || '(empty)'}`);
	}
	if (/\.dpapi$/i.test(file)) {
		return readDpapiFile(file);
	}
	return parseTokenText(fs.readFileSync(file, 'utf8'));
}

module.exports = { verify, listZones, provision, teardown, tunnelName, readDpapiFile, readKeyFile, DNS_COMMENT };
