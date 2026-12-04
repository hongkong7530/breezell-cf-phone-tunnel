// 冒烟测试：在 Node 里模拟 vscode + vscode.breezell，测试打包后的 dist/extension.js（或 src/extension.js）。
// 用法：node tools/smoke.cjs                                         快速隧道（默认）
//       node tools/smoke.cjs --named --host=phone.example.com --key=/path/to/token.txt
//       node tools/smoke.cjs --auto  --host=phone.example.com --key=/path/to/token.txt
'use strict';
const Module = require('module');
const path = require('path');
const os = require('os');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const dns = require('dns');

const resolver = new dns.Resolver({ timeout: 4000, tries: 1 });
resolver.setServers(['1.1.1.1', '8.8.8.8', '1.0.0.1']);
const freshLookup = (h, o, cb) => {
	if (typeof o === 'function') { cb = o; o = {}; }
	resolver.resolve4(h, (e, a) => (!e && a && a.length ? (o && o.all ? cb(null, a.map(address => ({ address, family: 4 }))) : cb(null, a[0], 4)) : dns.lookup(h, o, cb)));
};

const root = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const storage = path.join(os.tmpdir(), 'cf-phone-tunnel-smoke');
fs.rmSync(storage, { recursive: true, force: true });
fs.mkdirSync(storage, { recursive: true });

// 复用本机已有的 cloudflared（优先从环境/Breezell 插件目录查找，避免测试重复下载）
const existingBin = path.join(process.env.APPDATA || '', 'Breezell', 'User', 'globalStorage', `${pkg.publisher}.${pkg.name}`, 'bin', process.platform === 'win32' ? 'cloudflared.exe' : 'cloudflared');

const defaults = {};
for (const [k, v] of Object.entries(pkg.contributes.configuration.properties)) {
	defaults[k] = v.default;
}
if (fs.existsSync(existingBin)) {
	defaults['cfPhoneTunnel.cloudflaredPath'] = existingBin;
}

const keyArg = process.argv.find(a => a.startsWith('--key='));
if (keyArg) {
	defaults['cfPhoneTunnel.apiKeyFile'] = keyArg.slice(6);
}

const commands = new Map();
const tools = new Map();
const providers = new Map();
const disposable = () => ({ dispose() {} });

const vscodeMock = {
	StatusBarAlignment: { Left: 1, Right: 2 },
	ProgressLocation: { Notification: 15 },
	ConfigurationTarget: { Global: 1 },
	ViewColumn: { Active: -1 },
	Uri: { joinPath: (...p) => ({ fsPath: path.join(...p.map(x => (typeof x === 'string' ? x : x.fsPath))) }) },
	ThemeIcon: class { constructor(id) { this.id = id; } },
	ThemeColor: class { constructor(id) { this.id = id; } },
	MarkdownString: class { constructor() { this.value = ''; } appendMarkdown(s) { this.value += s; return this; } },
	env: { language: 'en', clipboard: { writeText: async t => console.log(`  [clipboard] ${t}`) } },
	window: {
		createOutputChannel: () => ({ appendLine: l => console.log(`  │ ${l}`), show() {}, dispose() {} }),
		createStatusBarItem: () => ({ show() {}, dispose() {}, set text(v) { if (v !== this._t) { console.log(`  [statusBar] ${v}`); this._t = v; } }, get text() { return this._t; } }),
		showInformationMessage: async m => { console.log(`  [info] ${m}`); return undefined; },
		showWarningMessage: async m => { console.log(`  [warn] ${m}`); return undefined; },
		showErrorMessage: async m => { console.log(`  [error] ${m}`); return undefined; },
		showQuickPick: async () => undefined,
		showInputBox: async () => undefined,
		showOpenDialog: async () => undefined,
		withProgress: (_o, fn) => fn({ report() {} }, { isCancellationRequested: false, onCancellationRequested: disposable }),
		registerWebviewViewProvider: (id, p) => { providers.set(id, p); return disposable(); },
		createWebviewPanel: () => { throw new Error('smoke does not open editor tab'); },
	},
	workspace: {
		getConfiguration: section => ({
			get: key => defaults[`${section}.${key}`],
			update: async (key, value) => { defaults[`${section}.${key}`] = value; },
		}),
		onDidChangeConfiguration: disposable,
	},
	commands: {
		registerCommand: (id, fn) => { commands.set(id, fn); return disposable(); },
		executeCommand: async (id, ...a) => (commands.has(id) ? commands.get(id)(...a) : undefined),
	},
	breezell: {
		apiVersion: 1,
		language: 'en',
		permissions: ['agent.tools'],
		permissionState: async () => 'granted',
		requestPermission: async () => 'granted',
		onDidChangePermissions: disposable,
		onDidChangeLanguage: disposable,
		tools: { register: (name, impl) => { tools.set(name, impl); return disposable(); } },
	},
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
	return request === 'vscode' ? 'vscode' : origResolve.call(this, request, ...rest);
};
require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscodeMock };

const memento = () => { const m = new Map(); return { get: k => m.get(k), update: async (k, v) => { m.set(k, v); } }; };
const secretMap = new Map();
const context = {
	subscriptions: [],
	extensionUri: { fsPath: root },
	globalStorageUri: { fsPath: storage },
	globalState: memento(),
	secrets: { get: async k => secretMap.get(k), store: async (k, v) => { secretMap.set(k, v); }, delete: async k => { secretMap.delete(k); } },
	extension: { id: `${pkg.publisher}.${pkg.name}` },
};

function openFakePage() {
	const provider = providers.get('cfPhoneTunnel.view');
	if (!provider) {
		throw new Error('cfPhoneTunnel.view not registered');
	}
	const inbox = [];
	let handler;
	const webview = {
		cspSource: 'vscode-resource:', options: {}, html: '',
		postMessage: async m => { inbox.push(m); if (m.type === 'toast' || m.type === 'setupMsg') { console.log(`  [page ${m.type}] ${m.text}`); } return true; },
		onDidReceiveMessage: fn => { handler = fn; return disposable(); },
	};
	provider.resolveWebviewView({ webview, onDidDispose: disposable });
	if (!/acquireVsCodeApi/.test(webview.html) || !/Configure Fixed Domain/.test(webview.html)) {
		throw new Error('Incomplete page HTML');
	}
	return { inbox, send: msg => handler(msg), last: type => [...inbox].reverse().find(m => m.type === type) };
}

function wsUpgrade(url, pinIp) {
	return new Promise(resolve => {
		const u = new URL(url);
		const lookup = pinIp ? (_h, o, cb) => (o && o.all ? cb(null, [{ address: pinIp, family: 4 }]) : cb(null, pinIp, 4)) : freshLookup;
		const req = https.request({ host: u.host, servername: u.host, path: '/host', timeout: 15000, lookup, headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': crypto.randomBytes(16).toString('base64') } });
		req.on('upgrade', (res, socket) => { socket.destroy(); resolve(res.statusCode); });
		req.on('response', res => { res.resume(); resolve(res.statusCode); });
		req.on('error', e => resolve(`ERR ${e.message}`));
		req.on('timeout', () => req.destroy(new Error('timeout')));
		req.end();
	});
}

(async () => {
	const entry = fs.existsSync(path.join(root, 'dist', 'extension.js')) ? path.join(root, 'dist', 'extension.js') : path.join(root, 'src', 'extension.js');
	console.log(`Entry: ${entry}`);
	const named = process.argv.includes('--named');
	const auto = process.argv.includes('--auto');
	const hostArg = process.argv.find(a => a.startsWith('--host='));
	if (auto) {
		if (!hostArg) {
			throw new Error('--auto requires --host=<hostname>');
		}
		defaults['cfPhoneTunnel.mode'] = 'named';
		defaults['cfPhoneTunnel.namedHostname'] = hostArg.slice(7);
	}
	const ext = require(entry);
	const api = ext.activate(context);
	await new Promise(r => setTimeout(r, 200));

	const tool = tools.get('cf_tunnel');
	if (!tool) {
		throw new Error('cf_tunnel tool not registered');
	}
	console.log('▶ cf_tunnel {action:"status"}');
	console.log(await tool.invoke({ action: 'status' }));

	const page = openFakePage();
	await page.send({ cmd: 'ready' });
	const s0 = page.last('state');
	if (!s0 || !s0.state || s0.state.status !== 'stopped') {
		throw new Error('Initial page state invalid');
	}
	console.log(`▶ page ready: status=${s0.state.status}, lang=${s0.state.lang}`);

	let res;
	if (named) {
		if (!hostArg || !keyArg) {
			throw new Error('--named requires --host=<hostname> and --key=<path>');
		}
		const targetHost = hostArg.slice(7);
		await page.send({ cmd: 'importKey' });
		const zones = (page.last('zones') || {}).zones || [];
		const zone = zones.filter(z => targetHost.endsWith(`.${z.name}`)).sort((a, b) => b.name.length - a.name.length)[0];
		if (!zone) {
			throw new Error(`No matching zone for ${targetHost}`);
		}
		const sub = targetHost.slice(0, -(zone.name.length + 1));
		await page.send({ cmd: 'setup', zoneId: zone.id, zoneName: zone.name, sub, autoStart: true });
		for (let i = 0; i < 60; i++) {
			const cur = api.state();
			if (cur.status === 'running' && cur.publicHealthz !== null) {
				break;
			}
			await new Promise(r => setTimeout(r, 1000));
		}
		res = JSON.stringify(api.state(), null, 2);
	} else {
		console.log('▶ cf_tunnel {action:"start"}');
		res = await tool.invoke({ action: 'start' });
	}
	console.log(res);
	const st = JSON.parse(res);
	if (st.status !== 'running' || !st.url || st.publicHealthz !== true) {
		throw new Error(`Tunnel not healthy: ${res}`);
	}
	const pin = st.publicCheckVia && st.publicCheckVia !== 'direct' ? st.publicCheckVia : '';
	const ws = await wsUpgrade(st.url, pin);
	console.log(`Public WebSocket /host upgrade${pin ? ` (via ${pin})` : ''}: ${ws}`);
	if (ws !== 101) {
		throw new Error(`WebSocket upgrade failed: ${ws}`);
	}

	console.log('▶ cf_tunnel {action:"stop"}');
	const after = JSON.parse(await tool.invoke({ action: 'stop' }));
	console.log('After stop:', after.status);
	ext.deactivate();
	fs.rmSync(storage, { recursive: true, force: true });
	console.log('SMOKE PASS');
})().catch(e => {
	console.error('SMOKE FAIL:', e);
	process.exit(1);
});
