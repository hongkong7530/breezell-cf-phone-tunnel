'use strict';
/*
 * CF Phone Tunnel / CF 手机隧道
 *
 * Breezell 的手机端控制由主进程 PhoneBridge 提供：监听 0.0.0.0:<端口>（默认 7421），
 * HTTP GET /healthz 返回 "ok"，手机 App 通过 WebSocket /host 连接，并用 Breezell 账号 token 鉴权。
 * Breezell 设置 → 手机 → 外部地址 接受 https://xxx.trycloudflare.com 或固定域名并写入配对二维码。
 *
 * 本插件负责：定位或经官方 GitHub Release（含 SHA-256 校验）下载 cloudflared、
 * 启动 Cloudflare 隧道指向 127.0.0.1:<端口>、解析公网地址、公网自检（/healthz）、
 * 断线退避重连、多窗口单实例协调、独立插件页面与 AI 工具（cf_tunnel）。
 */

const vscode = require('vscode');
const cp = require('child_process');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const dns = require('dns');
const cfapi = require('./cfapi');
const { createPanelHost } = require('./panel');
const { detectLanguage, t } = require('./i18n');

const SECTION = 'cfPhoneTunnel';
const SECRET_TOKEN = 'cfPhoneTunnel.namedToken';
const SECRET_API = 'cfPhoneTunnel.apiToken';
const STATE_NAMED = 'namedTunnel';
const STATE_API_SOURCE = 'apiKeySource';
const LOG_KEEP = 1500;
const GH_RELEASE_API = 'https://api.github.com/repos/cloudflare/cloudflared/releases/latest';
const GH_DOWNLOAD_PREFIX = 'https://github.com/cloudflare/cloudflared/releases/download/';
const QUICK_URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/i;
const REGISTERED_RE = /Registered tunnel connection/i;
const RATE_LIMIT_RE = /status 429|Too Many Requests|error code: 1015/i;
const REGISTER_TIMEOUT_MS = 45_000;
const BACKOFF_S = [3, 10, 30, 60, 120];
const STABLE_RESET_MS = 5 * 60_000;
const LOCK_POLL_MS = 2_000;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function isAlive(pid) {
	if (!Number.isInteger(pid) || pid <= 0) {
		return false;
	}
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e && e.code === 'EPERM';
	}
}

function processImageName(pid) {
	try {
		if (process.platform === 'win32') {
			const out = cp.execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
			const m = /^"([^"]+)"/m.exec(out);
			return m ? m[1].toLowerCase() : '';
		}
		return cp.execFileSync('ps', ['-p', String(pid), '-o', 'comm='], { encoding: 'utf8', timeout: 8000 }).trim().toLowerCase();
	} catch {
		return '';
	}
}

function assetName() {
	const arch = process.arch;
	switch (process.platform) {
		case 'win32': return arch === 'ia32' ? 'cloudflared-windows-386.exe' : 'cloudflared-windows-amd64.exe';
		case 'darwin': return arch === 'arm64' ? 'cloudflared-darwin-arm64.tgz' : 'cloudflared-darwin-amd64.tgz';
		case 'linux': return arch === 'arm64' ? 'cloudflared-linux-arm64' : arch === 'arm' ? 'cloudflared-linux-arm' : arch === 'ia32' ? 'cloudflared-linux-386' : 'cloudflared-linux-amd64';
		default: return undefined;
	}
}

function exeName() {
	return process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared';
}

function normalizeHostname(value) {
	const v = String(value || '').trim().replace(/^https?:\/\//i, '').replace(/[/?#].*$/, '');
	return /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/i.test(v) ? v.toLowerCase() : '';
}

/*
 * 新快速隧道的域名需要数秒生效；过早查询系统 DNS 会被缓存为 NXDOMAIN，
 * 公网自检优先询问公共 DNS，绕过系统负缓存；失败时回退系统解析。
 */
const publicResolver = new dns.Resolver({ timeout: 4000, tries: 1 });
publicResolver.setServers(['1.1.1.1', '8.8.8.8', '1.0.0.1']);
function freshLookup(hostname, options, callback) {
	if (typeof options === 'function') {
		callback = options;
		options = {};
	}
	publicResolver.resolve4(hostname, (err, addresses) => {
		if (!err && addresses && addresses.length) {
			if (options && options.all) {
				callback(null, addresses.map(address => ({ address, family: 4 })));
			} else {
				callback(null, addresses[0], 4);
			}
			return;
		}
		dns.lookup(hostname, options, callback);
	});
}

function httpText(url, timeoutMs, fresh = false, pinIp = '') {
	return new Promise(resolve => {
		const mod = url.startsWith('https:') ? https : http;
		let done = false;
		const finish = value => { if (!done) { done = true; resolve(value); } };
		const lookup = pinIp
			? (_h, o, cb) => { if (typeof o === 'function') { cb = o; o = {}; } return o && o.all ? cb(null, [{ address: pinIp, family: 4 }]) : cb(null, pinIp, 4); }
			: fresh ? freshLookup : undefined;
		try {
			const req = mod.get(url, { headers: { 'user-agent': 'cf-phone-tunnel', 'cache-control': 'no-cache' }, ...(lookup ? { lookup } : {}) }, res => {
				let body = '';
				res.setEncoding('utf8');
				res.on('data', chunk => { if (body.length < 4096) { body += chunk; } });
				res.on('end', () => finish({ status: res.statusCode || 0, body }));
				res.on('error', e => finish({ status: 0, body: '', error: e.message }));
			});
			req.setTimeout(timeoutMs, () => req.destroy(new Error('timeout')));
			req.on('error', e => finish({ status: 0, body: '', error: e.message }));
		} catch (e) {
			finish({ status: 0, body: '', error: e.message });
		}
	});
}

function httpsJson(url, timeoutMs, token, redirects = 0) {
	return new Promise((resolve, reject) => {
		if (!/^https:\/\//i.test(url)) {
			reject(new Error(`Only https:// requests are allowed: ${url}`));
			return;
		}
		const req = https.get(url, {
			headers: {
				'user-agent': 'cf-phone-tunnel',
				accept: 'application/vnd.github+json',
			},
		}, res => {
			const status = res.statusCode || 0;
			if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
				res.resume();
				if (redirects >= 8) {
					reject(new Error('Too many redirects'));
					return;
				}
				resolve(httpsJson(new URL(res.headers.location, url).toString(), timeoutMs, token, redirects + 1));
				return;
			}
			let text = '';
			res.setEncoding('utf8');
			res.on('data', c => { if (text.length < 512_000) { text += c; } });
			res.on('end', () => {
				if (status !== 200) {
					reject(new Error(`GitHub API HTTP ${status}`));
					return;
				}
				try {
					resolve(JSON.parse(text));
				} catch (e) {
					reject(new Error(`Invalid GitHub API JSON: ${e.message}`));
				}
			});
			res.on('error', reject);
		});
		req.setTimeout(timeoutMs, () => req.destroy(new Error('GitHub API timed out')));
		req.on('error', reject);
		if (token) {
			token.onCancellationRequested(() => req.destroy(new Error('Cancelled')));
		}
	});
}

/** 从官方 GitHub Releases API 查询最新版本资产下载地址与官方 SHA-256 */
async function fetchOfficialReleaseAsset(asset, token) {
	const rel = await httpsJson(GH_RELEASE_API, 20_000, token);
	const assets = Array.isArray(rel && rel.assets) ? rel.assets : [];
	const item = assets.find(a => a && a.name === asset);
	if (!item || typeof item.browser_download_url !== 'string' || !item.browser_download_url.startsWith(GH_DOWNLOAD_PREFIX)) {
		throw new Error(`Official release does not contain asset ${asset}`);
	}
	let expectedSha = '';
	if (typeof item.digest === 'string' && /^sha256:[a-f0-9]{64}$/i.test(item.digest.trim())) {
		expectedSha = item.digest.trim().slice(7).toLowerCase();
	}
	if (!expectedSha && typeof rel.body === 'string') {
		const escaped = asset.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
		const m = new RegExp(`^${escaped}:\\s*([a-f0-9]{64})\\s*$`, 'im').exec(rel.body);
		if (m) {
			expectedSha = m[1].toLowerCase();
		}
	}
	if (!expectedSha) {
		throw new Error(t('releaseNoDigest', asset));
	}
	return {
		tag: String(rel.tag_name || 'latest'),
		url: item.browser_download_url,
		sha256: expectedSha,
	};
}

function downloadFile(url, dest, onProgress, token, redirects = 0) {
	return new Promise((resolve, reject) => {
		if (!/^https:\/\//i.test(url)) {
			reject(new Error(`Only https:// downloads are allowed: ${url}`));
			return;
		}
		const req = https.get(url, { headers: { 'user-agent': 'cf-phone-tunnel' } }, res => {
			const status = res.statusCode || 0;
			if ([301, 302, 303, 307, 308].includes(status) && res.headers.location) {
				res.resume();
				if (redirects >= 8) {
					reject(new Error('Too many redirects'));
					return;
				}
				resolve(downloadFile(new URL(res.headers.location, url).toString(), dest, onProgress, token, redirects + 1));
				return;
			}
			if (status !== 200) {
				res.resume();
				reject(new Error(`HTTP ${status}`));
				return;
			}
			const total = Number(res.headers['content-length']) || 0;
			let received = 0;
			const hash = crypto.createHash('sha256');
			const out = fs.createWriteStream(dest);
			res.on('data', chunk => {
				received += chunk.length;
				hash.update(chunk);
				onProgress(received, total);
			});
			res.on('aborted', () => reject(new Error('Connection aborted')));
			res.on('error', reject);
			out.on('error', reject);
			out.on('finish', () => out.close(() => {
				if (total && received !== total) {
					reject(new Error(`Incomplete download ${received}/${total}`));
				} else {
					resolve({ received, total, sha256: hash.digest('hex') });
				}
			}));
			res.pipe(out);
		});
		req.setTimeout(30_000, () => req.destroy(new Error('Download timed out (30s without data)')));
		req.on('error', reject);
		if (token) {
			token.onCancellationRequested(() => req.destroy(new Error('Cancelled')));
		}
	});
}

function execVersion(bin) {
	return new Promise(resolve => {
		cp.execFile(bin, ['--version'], { timeout: 15_000, windowsHide: true }, (err, stdout, stderr) => {
			const text = `${stdout || ''}${stderr || ''}`.trim();
			resolve(err ? undefined : (text.split(/\r?\n/)[0] || 'cloudflared'));
		});
	});
}

function findOnPath() {
	try {
		const cmd = process.platform === 'win32' ? 'where' : 'which';
		const out = cp.execFileSync(cmd, ['cloudflared'], { encoding: 'utf8', windowsHide: true, timeout: 8000 });
		const first = out.split(/\r?\n/).map(s => s.trim()).find(Boolean);
		return first && fs.existsSync(first) ? first : undefined;
	} catch {
		return undefined;
	}
}

/** @param {vscode.ExtensionContext} context */
function activate(context) {
	const breezell = vscode.breezell;
	const out = vscode.window.createOutputChannel('CF Phone Tunnel');
	const storageDir = context.globalStorageUri.fsPath;
	const binDir = path.join(storageDir, 'bin');
	const lockPath = path.join(storageDir, 'tunnel.json');
	fs.mkdirSync(binDir, { recursive: true });

	const cfg = () => vscode.workspace.getConfiguration(SECTION);
	/** 页面日志的环形缓冲 */
	const logBuf = [];
	let panelHost;
	const emit = line => {
		out.appendLine(line);
		logBuf.push(line);
		if (logBuf.length > LOG_KEEP) {
			logBuf.splice(0, logBuf.length - LOG_KEEP);
		}
		if (panelHost) {
			panelHost.pushLog(line);
		}
	};
	const log = line => emit(`[${new Date().toLocaleTimeString('en-GB', { hour12: false })}] ${line}`);

	/** 本窗口持有的隧道状态 */
	const state = {
		status: 'stopped', // stopped | starting | running | error
		url: '',
		mode: '',
		protocol: '',
		connections: 0,
		publicOk: undefined,
		publicVia: '',
		error: '',
		startedAt: 0,
		/** @type {cp.ChildProcess | undefined} */
		proc: undefined,
		userStopped: true,
		restarts: 0,
		forceHttp2: false,
		restartTimer: undefined,
		registerTimer: undefined,
		announcedUrl: '',
		requestedAt: 0,
		readyMs: 0,
		hint: '',
	};
	/** 其他窗口持有的隧道（从锁文件读取） */
	let remote;
	let secretToken = '';

	// ---------- 锁文件：多窗口只运行一个 cloudflared ----------
	const readLock = () => {
		try {
			return JSON.parse(fs.readFileSync(lockPath, 'utf8'));
		} catch {
			return undefined;
		}
	};
	const writeLock = extra => {
		const data = {
			ownerPid: process.pid,
			childPid: state.proc ? state.proc.pid : 0,
			status: state.status,
			url: state.url,
			mode: state.mode,
			protocol: state.protocol,
			connections: state.connections,
			publicOk: state.publicOk,
			publicVia: state.publicVia,
			error: state.error,
			startedAt: state.startedAt,
			readyMs: state.readyMs,
			updatedAt: Date.now(),
			...extra,
		};
		try {
			fs.writeFileSync(lockPath, JSON.stringify(data, null, 2));
		} catch (e) {
			log(`Failed to write lock file: ${e.message}`);
		}
	};
	const ownsLock = () => {
		const lock = readLock();
		return !!lock && lock.ownerPid === process.pid;
	};
	const liveOtherOwner = () => {
		const lock = readLock();
		if (lock && lock.ownerPid !== process.pid && isAlive(lock.ownerPid) && (lock.status === 'running' || lock.status === 'starting')) {
			return lock;
		}
		return undefined;
	};
	const cleanupOrphan = () => {
		const lock = readLock();
		if (!lock || lock.ownerPid === process.pid || isAlive(lock.ownerPid)) {
			return;
		}
		if (lock.childPid && isAlive(lock.childPid) && processImageName(lock.childPid).includes('cloudflared')) {
			try {
				process.kill(lock.childPid);
				log(`Terminated orphaned cloudflared (PID ${lock.childPid})`);
			} catch (e) {
				log(`Failed to terminate orphaned cloudflared: ${e.message}`);
			}
		}
		try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
	};

	// ---------- 状态栏 ----------
	const bar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
	bar.command = 'cfPhoneTunnel.openPanel';
	bar.name = t('title');
	const view = () => {
		if (state.proc || state.status === 'error' || state.status === 'starting') {
			return { ...state, owner: 'self' };
		}
		if (remote) {
			return { ...remote, owner: 'other' };
		}
		return { ...state, owner: 'self' };
	};
	const statusWord = st => t(({
		running: 'statusRunning',
		starting: 'statusStarting',
		error: 'statusError',
		stopped: 'statusStopped',
	})[st] || 'statusStopped');

	const render = () => {
		const v = view();
		const icon = v.status === 'running' ? (v.publicOk === false ? '$(warning)' : '$(cloud-upload)')
			: v.status === 'starting' ? '$(sync~spin)'
				: v.status === 'error' ? '$(error)' : '$(cloud)';
		const label = v.status === 'running' ? t('barRunning')
			: v.status === 'starting' ? t('barStarting')
				: v.status === 'error' ? t('barError') : t('barStopped');
		bar.name = t('title');
		bar.text = `${icon} ${label}`;
		const md = new vscode.MarkdownString(undefined, true);
		md.appendMarkdown(`**${t('title')}**\n\n`);
		md.appendMarkdown(t('tipStatus', statusWord(v.status)));
		if (v.owner === 'other') {
			md.appendMarkdown(t('otherWindowSuffix'));
		}
		md.appendMarkdown('\n\n');
		if (v.url) {
			md.appendMarkdown(`${t('tipUrl', v.url)}\n\n`);
		}
		if (v.status === 'running') {
			const protoPart = v.protocol ? ` (${v.protocol})` : '';
			const pubWord = v.publicOk === true ? t('tipPubOk') : v.publicOk === false ? t('tipPubFail') : t('tipPubPending');
			md.appendMarkdown(`${t('tipEdge', v.connections || 0, protoPart, pubWord)}\n\n`);
		}
		if (v.error) {
			md.appendMarkdown(`${t('tipError', v.error)}\n\n`);
		}
		md.appendMarkdown(t('tipOpenPage'));
		bar.tooltip = md;
		bar.backgroundColor = v.status === 'error' ? new vscode.ThemeColor('statusBarItem.errorBackground') : undefined;
		bar.show();
		pushPanel();
	};
	let lastPanelJson = '';
	const pushPanel = () => {
		if (!panelHost) {
			return;
		}
		const json = JSON.stringify(snapshot());
		if (json !== lastPanelJson) {
			lastPanelJson = json;
			panelHost.pushState();
		}
	};
	const changed = () => {
		if (state.proc || ownsLock()) {
			writeLock();
		}
		render();
	};

	// 监视其他窗口写的锁文件；本窗口持有时处理它们发来的请求
	const pollLock = () => {
		const lock = readLock();
		if (!lock) {
			remote = undefined;
		} else if (lock.ownerPid === process.pid) {
			remote = undefined;
			if (lock.request && lock.requestId !== lastHandledRequest) {
				lastHandledRequest = lock.requestId;
				log(`Received request from another window: ${lock.request}`);
				writeLock({ request: undefined, requestId: undefined });
				void runAction(lock.request, false);
			}
		} else if (isAlive(lock.ownerPid)) {
			remote = lock;
		} else {
			remote = undefined;
		}
		render();
	};
	let lastHandledRequest = '';
	const lockTimer = setInterval(pollLock, LOCK_POLL_MS);

	// ---------- cloudflared 准备（官方 GitHub Release + SHA-256 强制校验） ----------
	const managedBin = () => path.join(binDir, exeName());
	const locateBinary = () => {
		const custom = String(cfg().get('cloudflaredPath') || '').trim();
		if (custom) {
			return fs.existsSync(custom) ? custom : undefined;
		}
		if (fs.existsSync(managedBin())) {
			return managedBin();
		}
		return findOnPath();
	};

	const installCloudflared = async () => {
		const asset = assetName();
		if (!asset) {
			throw new Error(t('unsupportedPlatform', process.platform, process.arch));
		}
		const rawMirrors = cfg().get('downloadMirrors');
		const mirrors = Array.isArray(rawMirrors) && rawMirrors.length ? rawMirrors : [''];
		const part = path.join(binDir, asset + '.part');
		return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: t('downloadingTitle'), cancellable: true }, async (progress, token) => {
			progress.report({ message: t('fetchingRelease') });
			const release = await fetchOfficialReleaseAsset(asset, token);
			log(`Official cloudflared release ${release.tag} (${asset}, sha256=${release.sha256})`);
			const errors = [];
			for (const mirror of mirrors) {
				if (token.isCancellationRequested) {
					break;
				}
				const prefix = String(mirror || '').trim();
				if (prefix && !/^https:\/\//i.test(prefix)) {
					errors.push(t('invalidMirror', prefix));
					continue;
				}
				const url = prefix ? `${prefix.replace(/\/+$/, '')}/${release.url}` : release.url;
				log(`Downloading ${url}`);
				progress.report({ message: prefix ? t('mirrorLabel', prefix) : t('directGitHub') });
				let lastPct = 0;
				try {
					const dl = await downloadFile(url, part, (got, total) => {
						if (total) {
							const pct = Math.floor(got * 100 / total);
							if (pct > lastPct) {
								progress.report({ increment: pct - lastPct, message: `${prefix || 'GitHub'} ${pct}%` });
								lastPct = pct;
							}
						}
					}, token);
					const size = fs.statSync(part).size;
					if (size < 5 * 1024 * 1024) {
						throw new Error(t('fileTooSmall', size));
					}
					if (dl.sha256 !== release.sha256) {
						throw new Error(t('shaMismatch', release.sha256, dl.sha256));
					}
					log(t('shaVerified', dl.sha256));
					const target = managedBin();
					if (asset.endsWith('.tgz')) {
						cp.execFileSync('tar', ['-xzf', part, '-C', binDir], { timeout: 60_000 });
						fs.unlinkSync(part);
					} else {
						try { fs.unlinkSync(target); } catch { /* not present */ }
						fs.renameSync(part, target);
					}
					if (process.platform !== 'win32') {
						fs.chmodSync(target, 0o755);
					}
					const version = await execVersion(target);
					if (!version) {
						throw new Error(t('binaryNotRunnable'));
					}
					log(`cloudflared ready: ${version}`);
					return target;
				} catch (e) {
					errors.push(`${prefix || 'GitHub'}: ${e.message}`);
					log(`Download attempt failed: ${e.message}`);
					try { fs.unlinkSync(part); } catch { /* ignore */ }
				}
			}
			throw new Error(t('downloadFailed', errors.join('\n')));
		});
	};

	const ensureBinary = async () => {
		const found = locateBinary();
		if (found) {
			return found;
		}
		const dlBtn = t('btnDownload');
		const pick = await vscode.window.showInformationMessage(t('askDownload'), dlBtn, t('btnCancel'));
		if (pick !== dlBtn) {
			throw new Error(t('missingBinary'));
		}
		return installCloudflared();
	};

	// ---------- 隧道生命周期 ----------
	const clearTimers = () => {
		if (state.restartTimer) { clearTimeout(state.restartTimer); state.restartTimer = undefined; }
		if (state.registerTimer) { clearTimeout(state.registerTimer); state.registerTimer = undefined; }
	};

	const publicCheck = async url => {
		await sleep(1500);
		const isOk = r => r.status === 200 && r.body.trim() === 'ok';
		for (let i = 0; i < 12 && state.url === url && state.proc; i++) {
			const res = await httpText(`${url}/healthz`, 10_000, true);
			if (isOk(res)) {
				state.publicVia = 'direct';
				return true;
			}
			if (!res.status) {
				/*
				 * 网络层失败（常见为本机网络重置了到该域名所分配 Cloudflare IP 的连接）：
				 * 换几个 Cloudflare 其它节点 IP（同样的 SNI/Host）再验，能通就说明隧道本身正常。
				 */
				for (const ip of (cfg().get('checkFallbackIps') || [])) {
					const alt = await httpText(`${url}/healthz`, 8000, false, ip);
					if (isOk(alt)) {
						state.publicVia = ip;
						log(`Direct check to ${url} failed (${res.error}); tunnel verified healthy via Cloudflare edge ${ip}`);
						state.hint = t('hintFallbackIp', ip);
						return true;
					}
				}
			}
			log(`Public check #${i + 1}: ${res.status || res.error || 'no response'}`);
			await sleep(5000);
		}
		return false;
	};

	const announce = async () => {
		const url = state.url;
		if (state.announcedUrl === url) {
			return;
		}
		state.announcedUrl = url;
		const quick = state.mode === 'quick';
		const lastUrl = context.globalState.get('lastAnnouncedUrl');
		await context.globalState.update('lastAnnouncedUrl', url);
		if (cfg().get('copyOnReady')) {
			await vscode.env.clipboard.writeText(url);
		}
		const sameAsBefore = lastUrl === url;
		if (sameAsBefore && !quick) {
			log(`Connected: ${url} (unchanged)`);
			return;
		}
		const tip = sameAsBefore ? t('tipSameUrl') : quick ? t('tipQuickUrl') : t('tipNamedFirst');
		const copied = cfg().get('copyOnReady') ? t('copiedTag') : '';
		const btnSettings = t('btnOpenPhoneSettings');
		const btnCopy = t('btnCopyUrl');
		const btnLog = t('btnLog');
		const choice = await vscode.window.showInformationMessage(t('readyNotice', copied, url, tip), btnSettings, btnCopy, btnLog);
		if (choice === btnSettings) {
			await vscode.commands.executeCommand('cfPhoneTunnel.openPhoneSettings');
		} else if (choice === btnCopy) {
			await vscode.env.clipboard.writeText(url);
		} else if (choice === btnLog) {
			out.show(true);
		}
	};

	const scheduleRestart = (reason, minDelayS = 0) => {
		if (state.userStopped || !cfg().get('autoRestart')) {
			return;
		}
		const idx = Math.min(state.restarts, BACKOFF_S.length - 1);
		const delay = Math.max(BACKOFF_S[idx], minDelayS);
		state.restarts++;
		state.status = 'starting';
		state.error = `${reason}; reconnecting in ${delay}s (#${state.restarts})`;
		log(state.error);
		changed();
		state.restartTimer = setTimeout(() => {
			state.restartTimer = undefined;
			void spawnTunnel().catch(e => fail(e.message));
		}, delay * 1000);
	};

	const fail = message => {
		state.status = 'error';
		state.error = message;
		log(`Error: ${message}`);
		changed();
	};

	const spawnTunnel = async () => {
		if (state.proc || state.userStopped) {
			return;
		}
		const config = cfg();
		const bin = await ensureBinary();
		const port = Number(config.get('localPort')) || 7421;
		const mode = config.get('mode') === 'named' ? 'named' : 'quick';
		const proto = state.forceHttp2 ? 'http2' : String(config.get('protocol') || 'auto');
		const extra = (config.get('extraArgs') || []).filter(a => typeof a === 'string' && a);

		const local = await httpText(`http://127.0.0.1:${port}/healthz`, 3000);
		if (!(local.status === 200 && local.body.trim() === 'ok')) {
			log(`Local 127.0.0.1:${port}/healthz unreachable (${local.status || local.error})`);
			void vscode.window.showWarningMessage(t('localHealthzWarn', port), t('btnOpenPhoneSettings'))
				.then(c => { if (c) { void vscode.commands.executeCommand('cfPhoneTunnel.openPhoneSettings'); } });
		}

		const args = ['tunnel', '--no-autoupdate', ...(proto !== 'auto' ? ['--protocol', proto] : []), ...extra];
		const env = { ...process.env };
		let hostname = '';
		if (mode === 'named') {
			if (!secretToken) {
				secretToken = (await context.secrets.get(SECRET_TOKEN)) || '';
			}
			hostname = normalizeHostname(config.get('namedHostname'));
			if (!secretToken && hostname) {
				try {
					log(`Named hostname ${hostname} has no local tunnel token yet; attempting auto-provisioning with saved CF Key…`);
					await autoProvision(hostname);
				} catch (e) {
					log(`Auto-provision skipped/failed: ${e.message}`);
				}
			}
			if (!secretToken) {
				state.userStopped = true;
				throw new Error(t('namedNotConfigured'));
			}
			env.TUNNEL_TOKEN = secretToken;
			args.push('run');
		} else {
			args.push('--url', `http://127.0.0.1:${port}`);
		}

		state.status = 'starting';
		state.mode = mode;
		state.url = mode === 'named' && hostname ? `https://${hostname}` : '';
		state.connections = 0;
		state.publicOk = undefined;
		state.publicVia = '';
		state.protocol = '';
		state.error = '';
		state.hint = '';
		log(`Starting: ${path.basename(bin)} ${args.join(' ')}`);
		let rateLimited = false;
		let child;
		try {
			child = cp.spawn(bin, args, { env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
		} catch (e) {
			throw new Error(`Unable to start cloudflared: ${e.message}`);
		}
		state.proc = child;
		state.startedAt = Date.now();
		changed();

		const mask = s => (secretToken ? s.split(secretToken).join('***') : s);
		const onLine = line => {
			if (!line.trim()) {
				return;
			}
			emit(mask(line));
			if (RATE_LIMIT_RE.test(line)) {
				rateLimited = true;
				if (mode === 'quick') {
					state.hint = t('hintRateLimit');
				}
			}
			if (mode === 'quick' && !state.url) {
				const m = QUICK_URL_RE.exec(line);
				if (m && !/api\.trycloudflare\.com/i.test(m[0])) {
					state.url = m[0].toLowerCase();
					log(`Quick tunnel URL: ${state.url}`);
					changed();
				}
			}
			if (REGISTERED_RE.test(line)) {
				state.connections++;
				const pm = /protocol=(\w+)/.exec(line);
				if (pm) {
					state.protocol = pm[1];
				}
				if (state.status !== 'running') {
					if (state.registerTimer) { clearTimeout(state.registerTimer); state.registerTimer = undefined; }
					state.status = 'running';
					state.hint = '';
					if (state.requestedAt && !state.readyMs) {
						state.readyMs = Date.now() - state.requestedAt;
						log(`Connected in ${(state.readyMs / 1000).toFixed(1)}s`);
					}
					state.error = mode === 'named' && !state.url ? t('errNamedNoHost') : '';
					changed();
					const url = state.url;
					if (url) {
						void announce();
						void publicCheck(url).then(ok => {
							if (state.url !== url) {
								return;
							}
							state.publicOk = ok;
							if (!ok) {
								state.error = t('errPublicCheck');
							} else {
								log(`Public healthz passed: ${url}/healthz`);
							}
							changed();
						});
					}
				} else {
					changed();
				}
			}
		};
		const pipeLines = stream => {
			let buf = '';
			stream.setEncoding('utf8');
			stream.on('data', chunk => {
				buf += chunk;
				let i;
				while ((i = buf.indexOf('\n')) >= 0) {
					onLine(buf.slice(0, i).replace(/\r$/, ''));
					buf = buf.slice(i + 1);
				}
			});
			stream.on('end', () => { if (buf) { onLine(buf); buf = ''; } });
		};
		pipeLines(child.stdout);
		pipeLines(child.stderr);

		state.registerTimer = setTimeout(() => {
			state.registerTimer = undefined;
			if (state.proc === child && state.status !== 'running') {
				const autoProto = String(cfg().get('protocol') || 'auto') === 'auto';
				log(`No Cloudflare edge connection within ${REGISTER_TIMEOUT_MS / 1000}s${autoProto && !state.forceHttp2 ? '; switching to http2' : ''}`);
				if (autoProto) {
					state.forceHttp2 = true;
				}
				try { child.kill(); } catch { /* ignore */ }
			}
		}, REGISTER_TIMEOUT_MS);

		child.on('error', e => {
			log(`cloudflared process error: ${e.message}`);
		});
		child.on('exit', (code, signal) => {
			if (state.proc !== child) {
				return;
			}
			const ranMs = Date.now() - state.startedAt;
			state.proc = undefined;
			if (state.registerTimer) { clearTimeout(state.registerTimer); state.registerTimer = undefined; }
			log(`cloudflared exited (code=${code}${signal ? `, signal=${signal}` : ''}, ran ${Math.round(ranMs / 1000)}s)`);
			if (state.userStopped) {
				state.status = 'stopped';
				state.url = '';
				state.error = '';
				state.connections = 0;
				changed();
				try { if (ownsLock()) { fs.unlinkSync(lockPath); } } catch { /* ignore */ }
				render();
				return;
			}
			if (ranMs > STABLE_RESET_MS) {
				state.restarts = 0;
			}
			if (mode === 'quick') {
				state.url = '';
			}
			state.connections = 0;
			if (!cfg().get('autoRestart')) {
				fail(`cloudflared exited unexpectedly (code=${code})`);
				return;
			}
			scheduleRestart(rateLimited ? 'trycloudflare rate-limited (429)' : `cloudflared exited (code=${code})`, rateLimited ? 30 : 0);
		});
	};

	const start = async (interactive = true) => {
		const other = liveOtherOwner();
		if (other) {
			if (interactive) {
				const btnCopy = t('btnCopyUrl');
				void vscode.window.showInformationMessage(t('otherRunning', other.url ? `: ${other.url}` : ''), btnCopy)
					.then(c => { if (c && other.url) { void vscode.env.clipboard.writeText(other.url); } });
			}
			return;
		}
		if (state.proc) {
			if (interactive) {
				void vscode.window.showInformationMessage(state.url ? t('alreadyRunning', state.url) : t('alreadyStarting'));
			}
			return;
		}
		clearTimers();
		cleanupOrphan();
		state.userStopped = false;
		state.restarts = 0;
		state.forceHttp2 = false;
		state.announcedUrl = '';
		state.requestedAt = Date.now();
		state.readyMs = 0;
		writeLock({ status: 'starting' });
		try {
			await spawnTunnel();
		} catch (e) {
			fail(e.message);
			if (interactive) {
				void vscode.window.showErrorMessage(t('startFailed', e.message), t('btnLog')).then(c => { if (c) { out.show(true); } });
			}
		}
	};

	const stop = async () => {
		state.userStopped = true;
		clearTimers();
		const child = state.proc;
		if (child) {
			try { child.kill(); } catch { /* ignore */ }
			for (let i = 0; i < 30 && state.proc === child; i++) {
				await sleep(100);
			}
		}
		state.proc = undefined;
		state.status = 'stopped';
		state.url = '';
		state.error = '';
		state.hint = '';
		state.connections = 0;
		try { if (ownsLock()) { fs.unlinkSync(lockPath); } } catch { /* ignore */ }
		render();
	};

	/** 动作入口：本窗口持有或无人持有时直接执行；另一窗口持有时转发请求 */
	const runAction = async (action, interactive = true) => {
		const other = liveOtherOwner();
		if (other && action !== 'status') {
			if (action === 'start') {
				return start(interactive);
			}
			const lock = readLock() || {};
			const requestId = `${process.pid}-${Date.now()}`;
			try {
				fs.writeFileSync(lockPath, JSON.stringify({ ...lock, request: action, requestId }, null, 2));
			} catch (e) {
				log(`Failed to forward request: ${e.message}`);
			}
			return;
		}
		switch (action) {
			case 'start': return start(interactive);
			case 'stop': return stop();
			case 'restart':
				await stop();
				return start(interactive);
			default: return undefined;
		}
	};

	// ---------- 命令 ----------
	const currentUrl = () => view().url || '';
	const reg = (id, fn) => context.subscriptions.push(vscode.commands.registerCommand(id, fn));

	reg('cfPhoneTunnel.start', () => runAction('start'));
	reg('cfPhoneTunnel.stop', () => runAction('stop'));
	reg('cfPhoneTunnel.restart', () => runAction('restart'));
	reg('cfPhoneTunnel.showLog', () => out.show(true));
	reg('cfPhoneTunnel.copyUrl', async () => {
		const url = currentUrl();
		if (!url) {
			void vscode.window.showWarningMessage(t('noUrlYet'));
			return;
		}
		await vscode.env.clipboard.writeText(url);
		void vscode.window.showInformationMessage(t('copiedMsg', url));
	});
	reg('cfPhoneTunnel.openPhoneSettings', async () => {
		try {
			await vscode.commands.executeCommand('workbench.action.openBreezellSettings');
			void vscode.window.showInformationMessage(t('openSettingsGuide'));
		} catch {
			void vscode.window.showWarningMessage(t('openSettingsFailed'));
		}
	});
	reg('cfPhoneTunnel.setNamedToken', async () => {
		const value = await vscode.window.showInputBox({
			title: t('namedTokenTitle'),
			prompt: t('namedTokenPrompt'),
			password: true,
			ignoreFocusOut: true,
			validateInput: v => (v && v.trim().length > 40 ? undefined : t('namedTokenBad')),
		});
		if (!value) {
			return;
		}
		const token = value.trim().replace(/^.*--token\s+/, '').split(/\s+/)[0];
		await context.secrets.store(SECRET_TOKEN, token);
		secretToken = token;
		const config = cfg();
		if (config.get('mode') !== 'named') {
			await config.update('mode', 'named', vscode.ConfigurationTarget.Global);
		}
		if (!normalizeHostname(config.get('namedHostname'))) {
			const host = await vscode.window.showInputBox({
				title: t('namedHostTitle'),
				prompt: t('namedHostPrompt'),
				ignoreFocusOut: true,
				validateInput: v => (normalizeHostname(v) ? undefined : t('namedHostBad')),
			});
			if (host) {
				await config.update('namedHostname', normalizeHostname(host), vscode.ConfigurationTarget.Global);
			}
		}
		void vscode.window.showInformationMessage(t('namedTokenSaved'), t('btnStartNow')).then(c => { if (c) { void runAction('restart'); } });
	});
	reg('cfPhoneTunnel.clearNamedToken', async () => {
		await context.secrets.delete(SECRET_TOKEN);
		secretToken = '';
		void vscode.window.showInformationMessage(t('namedTokenCleared'));
	});
	reg('cfPhoneTunnel.installCloudflared', async () => {
		const wasRunning = !!state.proc;
		if (wasRunning) {
			await stop();
		}
		try {
			const bin = await installCloudflared();
			void vscode.window.showInformationMessage(t('binReady', bin));
		} catch (e) {
			void vscode.window.showErrorMessage(e.message);
		}
		if (wasRunning) {
			void start(false);
		}
	});
	reg('cfPhoneTunnel.enableAgentTool', async () => {
		if (!breezell || !breezell.requestPermission) {
			void vscode.window.showWarningMessage(t('toolUnsupported'));
			return;
		}
		try {
			const result = await breezell.requestPermission('agent.tools');
			log(`agent.tools permission: ${JSON.stringify(result)}`);
			syncTool();
		} catch (e) {
			void vscode.window.showWarningMessage(t('toolRequestFailed', e.message));
		}
	});
	reg('cfPhoneTunnel.menu', async () => {
		const v = view();
		const running = v.status === 'running' || v.status === 'starting';
		const items = [
			{ label: `$(window) ${t('menuOpenPanel')}`, id: 'panel' },
			...(running ? [] : [{ label: `$(play) ${t('menuStart')}`, id: 'start' }]),
			...(v.url ? [{ label: `$(copy) ${t('menuCopy')}`, description: v.url, id: 'copy' }] : []),
			{ label: `$(gear) ${t('menuSettings')}`, id: 'settings' },
			...(running ? [{ label: `$(debug-restart) ${t('menuRestart')}`, description: v.mode === 'quick' ? t('menuRestartQuickDesc') : '', id: 'restart' }, { label: `$(debug-stop) ${t('menuStop')}`, id: 'stop' }] : []),
			{ label: `$(output) ${t('menuLog')}`, id: 'log' },
			{ label: `$(key) ${t('menuToken')}`, id: 'token' },
			{ label: `$(cloud-download) ${t('menuInstall')}`, id: 'install' },
			{ label: `$(settings-gear) ${t('menuPrefs')}`, id: 'prefs' },
		];
		const picked = await vscode.window.showQuickPick(items, {
			title: `${t('title')} · ${statusWord(v.status)}${v.owner === 'other' ? t('otherWindowShort') : ''}`,
			placeHolder: v.error || v.url || t('menuPlaceholder'),
		});
		switch (picked && picked.id) {
			case 'panel': return vscode.commands.executeCommand('cfPhoneTunnel.openPanel');
			case 'start': return runAction('start');
			case 'stop': return runAction('stop');
			case 'restart': return runAction('restart');
			case 'copy': return vscode.commands.executeCommand('cfPhoneTunnel.copyUrl');
			case 'settings': return vscode.commands.executeCommand('cfPhoneTunnel.openPhoneSettings');
			case 'log': return out.show(true);
			case 'token': return vscode.commands.executeCommand('cfPhoneTunnel.setNamedToken');
			case 'install': return vscode.commands.executeCommand('cfPhoneTunnel.installCloudflared');
			case 'prefs': return vscode.commands.executeCommand('workbench.action.openSettings', `@ext:${context.extension.id}`);
			default: return undefined;
		}
	});

	// ---------- 插件页面 / 固定域名 ----------
	let toolGranted = false;
	let apiTokenCache;
	const getApiToken = async () => {
		if (apiTokenCache === undefined) {
			apiTokenCache = (await context.secrets.get(SECRET_API)) || '';
		}
		return apiTokenCache;
	};
	void getApiToken().then(() => render());
	void context.secrets.get(SECRET_TOKEN).then(tVal => { secretToken = secretToken || tVal || ''; render(); });

	function snapshot() {
		const v = view();
		const c = cfg();
		const named = context.globalState.get(STATE_NAMED);
		return {
			lang: detectLanguage(),
			status: v.status,
			url: v.url || '',
			mode: v.mode || '',
			protocol: v.protocol || '',
			connections: v.connections || 0,
			publicOk: v.publicOk,
			publicVia: v.publicVia || '',
			error: v.error || '',
			hint: v.owner === 'self' ? state.hint : '',
			owner: v.owner,
			startedAt: v.startedAt || 0,
			readyMs: v.readyMs || 0,
			config: {
				mode: c.get('mode') === 'named' ? 'named' : 'quick',
				port: Number(c.get('localPort')) || 7421,
				autoStart: !!c.get('autoStart'),
				autoRestart: !!c.get('autoRestart'),
				copyOnReady: !!c.get('copyOnReady'),
				protocol: String(c.get('protocol') || 'auto'),
				namedHostname: normalizeHostname(c.get('namedHostname')),
			},
			apiKey: { saved: !!apiTokenCache, source: context.globalState.get(STATE_API_SOURCE) || '' },
			named: named ? { hostname: named.hostname, tunnelName: named.tunnelName, zoneName: named.zoneName, tokenSaved: !!secretToken } : null,
			binary: locateBinary() || '',
			toolGranted,
		};
	}

	const saveApiToken = async (token, source) => {
		const info = await cfapi.verify(token);
		if (!info || info.status !== 'active') {
			throw new Error(t('keyStatusBad', info && info.status));
		}
		await context.secrets.store(SECRET_API, token);
		apiTokenCache = token;
		await context.globalState.update(STATE_API_SOURCE, source);
		log(`Cloudflare API Token verified and saved (${source})`);
		render();
	};

	const importLocalKey = async (allowDialog = true) => {
		let file = String(cfg().get('apiKeyFile') || '').trim();
		if (!file) {
			if (!allowDialog || typeof vscode.window.showOpenDialog !== 'function') {
				return undefined;
			}
			const picked = await vscode.window.showOpenDialog({
				canSelectFiles: true,
				canSelectFolders: false,
				canSelectMany: false,
				title: t('pickKeyTitle'),
			});
			if (!picked || !picked[0]) {
				return undefined;
			}
			file = picked[0].fsPath;
		}
		const token = await cfapi.readKeyFile(file);
		await saveApiToken(token, path.basename(file));
		return file;
	};

	const pasteKey = async () => {
		const value = await vscode.window.showInputBox({
			title: t('pasteKeyTitle'),
			prompt: t('pasteKeyPrompt'),
			password: true,
			ignoreFocusOut: true,
			validateInput: v => (v && v.trim().length >= 20 ? undefined : t('pasteKeyBad')),
		});
		if (!value) {
			return false;
		}
		await saveApiToken(value.trim(), t('keySourceManual'));
		return true;
	};

	const provisionHost = async (token, zone, hostname, onProgress) => {
		const port = Number(cfg().get('localPort')) || 7421;
		const res = await cfapi.provision(token, { zone, hostname, port, log: m => { log(m); if (onProgress) { onProgress(m); } } });
		await context.secrets.store(SECRET_TOKEN, res.runToken);
		secretToken = res.runToken;
		await context.globalState.update(STATE_NAMED, {
			tunnelId: res.tunnelId,
			tunnelName: res.tunnelName,
			accountId: res.accountId,
			zoneId: zone.id,
			zoneName: zone.name,
			hostname,
		});
		const c = cfg();
		await c.update('namedHostname', hostname, vscode.ConfigurationTarget.Global);
		await c.update('mode', 'named', vscode.ConfigurationTarget.Global);
		return res;
	};

	const setupNamed = async ({ zoneId, zoneName, sub, autoStart }, onProgress) => {
		const token = await getApiToken();
		if (!token || !zoneId || !zoneName) {
			throw new Error(t('needKeyAndZone'));
		}
		const clean = String(sub || '').trim().toLowerCase().replace(/\.+$/, '');
		if (!clean || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(clean)) {
			throw new Error(t('badSubdomain'));
		}
		const hostname = `${clean}.${zoneName}`;
		const zones = await cfapi.listZones(token);
		const zone = zones.find(z => z.id === zoneId) || zones.find(z => z.name === zoneName);
		if (!zone) {
			throw new Error(`Zone not found: ${zoneName}`);
		}
		const t0 = Date.now();
		await provisionHost(token, zone, hostname, onProgress);
		if (autoStart !== undefined) {
			await cfg().update('autoStart', !!autoStart, vscode.ConfigurationTarget.Global);
		}
		log(`Fixed domain configured (${((Date.now() - t0) / 1000).toFixed(1)}s): https://${hostname}`);
		render();
		await runAction('restart', false);
		return hostname;
	};

	/** 只知道主机名时：用已保存的 Key（或用户配置了 apiKeyFile 时自动读取）找到所属域名并配置 */
	const autoProvision = async hostname => {
		let token = await getApiToken();
		if (!token) {
			const configuredFile = String(cfg().get('apiKeyFile') || '').trim();
			if (!configuredFile || !fs.existsSync(configuredFile)) {
				throw new Error('No saved Cloudflare API Token');
			}
			await importLocalKey(false);
			token = apiTokenCache;
		}
		const zones = await cfapi.listZones(token);
		const zone = zones.filter(z => hostname === z.name || hostname.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0];
		if (!zone) {
			throw new Error(`${hostname} does not belong to any zone accessible by this API Token`);
		}
		await provisionHost(token, zone, hostname);
	};

	const teardownNamed = async () => {
		const info = context.globalState.get(STATE_NAMED);
		const token = await getApiToken();
		if (!info || !token) {
			return;
		}
		const delBtn = t('btnDelete');
		const pick = await vscode.window.showWarningMessage(t('teardownConfirm', info.hostname, info.tunnelName), { modal: true }, delBtn);
		if (pick !== delBtn) {
			return;
		}
		if (cfg().get('mode') === 'named') {
			await runAction('stop', false);
		}
		await cfapi.teardown(token, info, log);
		await context.secrets.delete(SECRET_TOKEN);
		secretToken = '';
		await context.globalState.update(STATE_NAMED, undefined);
		const c = cfg();
		await c.update('namedHostname', undefined, vscode.ConfigurationTarget.Global);
		await c.update('mode', undefined, vscode.ConfigurationTarget.Global);
		render();
	};

	const CONFIG_KEYS = new Set(['mode', 'autoStart', 'autoRestart', 'copyOnReady', 'protocol', 'localPort']);
	const onPanelMessage = async (msg, reply) => {
		const busy = (id, on, text) => reply({ type: 'busy', id, on, text });
		switch (msg && msg.cmd) {
			case 'start': case 'stop': case 'restart':
				return runAction(msg.cmd);
			case 'copy': return vscode.commands.executeCommand('cfPhoneTunnel.copyUrl');
			case 'phoneSettings': return vscode.commands.executeCommand('cfPhoneTunnel.openPhoneSettings');
			case 'showLog': return out.show(true);
			case 'install': return vscode.commands.executeCommand('cfPhoneTunnel.installCloudflared');
			case 'enableTool': return vscode.commands.executeCommand('cfPhoneTunnel.enableAgentTool');
			case 'importKey': {
				busy('importKey', true, detectLanguage() === 'en' ? 'Importing…' : '导入中…');
				try {
					const file = await importLocalKey(true);
					if (file) {
						reply({ type: 'toast', text: t('keyImportedToast', path.basename(file)) });
						reply({ type: 'zones', zones: await cfapi.listZones(apiTokenCache) });
					}
				} finally {
					busy('importKey', false);
				}
				return undefined;
			}
			case 'pasteKey':
				if (await pasteKey()) {
					reply({ type: 'toast', text: t('keySavedToast') });
					reply({ type: 'zones', zones: await cfapi.listZones(apiTokenCache) });
				}
				return undefined;
			case 'clearKey':
				await context.secrets.delete(SECRET_API);
				apiTokenCache = '';
				await context.globalState.update(STATE_API_SOURCE, undefined);
				log(t('keyClearedLog'));
				render();
				return undefined;
			case 'loadZones': {
				const token = await getApiToken();
				if (token) {
					reply({ type: 'zones', zones: await cfapi.listZones(token) });
				}
				return undefined;
			}
			case 'setup': {
				busy('setup', true, detectLanguage() === 'en' ? 'Configuring…' : '配置中…');
				const say = text => reply({ type: 'setupMsg', text });
				try {
					const host = await setupNamed(msg, say);
					say(t('setupDoneMsg', host));
				} catch (e) {
					reply({ type: 'setupMsg', text: t('setupFailedMsg', e.message), level: 'error' });
					log(`Fixed domain setup failed: ${e.message}`);
				} finally {
					busy('setup', false);
				}
				return undefined;
			}
			case 'teardown':
				await teardownNamed();
				return undefined;
			case 'setConfig':
				if (CONFIG_KEYS.has(msg.key)) {
					await cfg().update(msg.key, msg.value, vscode.ConfigurationTarget.Global);
					render();
				}
				return undefined;
			default:
				return undefined;
		}
	};
	panelHost = createPanelHost(context, { snapshot, logs: () => logBuf.slice(), onMessage: onPanelMessage, getLang: detectLanguage });
	reg('cfPhoneTunnel.openPanel', () => panelHost.open());
	reg('cfPhoneTunnel.importApiKey', async () => {
		try {
			const file = await importLocalKey(true);
			if (file) {
				void vscode.window.showInformationMessage(t('keyImportedToast', path.basename(file)));
			}
		} catch (e) {
			void vscode.window.showErrorMessage(e.message);
		}
	});

	// ---------- Breezell AI 工具 ----------
	const describe = () => {
		const v = view();
		return JSON.stringify({
			status: v.status,
			url: v.url || null,
			mode: v.mode || cfg().get('mode'),
			edgeConnections: v.connections || 0,
			protocol: v.protocol || null,
			publicHealthz: v.publicOk === undefined ? null : v.publicOk,
			publicCheckVia: v.publicVia || null,
			error: v.error || null,
			ranByOtherWindow: v.owner === 'other',
			localPort: cfg().get('localPort'),
			note: v.url ? 'Paste url into Settings > Phone > External address if it changed, then rescan the QR code on the phone.' : undefined,
		}, null, 2);
	};
	const waitSettled = async ms => {
		const end = Date.now() + ms;
		while (Date.now() < end) {
			const v = view();
			if (v.status !== 'starting' && (v.status !== 'running' || v.publicOk !== undefined || !v.url)) {
				return;
			}
			await sleep(1000);
		}
	};
	let toolRegistration;
	const syncTool = () => {
		if (toolRegistration || !breezell || !breezell.tools || !Array.isArray(breezell.permissions) || !breezell.permissions.includes('agent.tools')) {
			return;
		}
		Promise.resolve(breezell.permissionState('agent.tools')).then(s => {
			toolGranted = s === 'granted';
			render();
			if (s !== 'granted' || toolRegistration) {
				return;
			}
			toolRegistration = breezell.tools.register('cf_tunnel', {
				invoke: async input => {
					const action = input && typeof input.action === 'string' ? input.action : 'status';
					if (!['status', 'start', 'stop', 'restart'].includes(action)) {
						return { text: `Unknown action: ${action}`, isError: true };
					}
					if (action !== 'status') {
						await runAction(action, false);
						await waitSettled(90_000);
					}
					return describe();
				},
			});
			context.subscriptions.push(toolRegistration);
			log('Registered Breezell AI tool: cf_tunnel');
		}, () => undefined);
	};
	if (breezell && breezell.onDidChangePermissions) {
		context.subscriptions.push(breezell.onDidChangePermissions(() => syncTool()));
	}
	if (breezell && breezell.onDidChangeLanguage) {
		context.subscriptions.push(breezell.onDidChangeLanguage(() => render()));
	}
	syncTool();

	// ---------- 启动 ----------
	context.subscriptions.push(out, bar, {
		dispose: () => {
			clearInterval(lockTimer);
			clearTimers();
		},
	});
	context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(e => {
		if (e.affectsConfiguration(SECTION)) {
			render();
		}
	}));
	cleanupOrphan();
	pollLock();
	render();
	if (cfg().get('autoStart')) {
		setTimeout(() => {
			if (!liveOtherOwner()) {
				void start(false);
			}
		}, 1500 + Math.floor(Math.random() * 2500));
	}

	deactivateHook = () => {
		state.userStopped = true;
		clearTimers();
		clearInterval(lockTimer);
		if (state.proc) {
			try { state.proc.kill(); } catch { /* ignore */ }
			state.proc = undefined;
		}
		try { if (ownsLock()) { fs.unlinkSync(lockPath); } } catch { /* ignore */ }
	};

	return {
		state: () => JSON.parse(describe()),
		start: () => runAction('start', false),
		stop: () => runAction('stop', false),
	};
}

let deactivateHook;
function deactivate() {
	if (deactivateHook) {
		deactivateHook();
	}
}

module.exports = { activate, deactivate };
