// 离线预览插件页面：生成 dist/preview-<场景>.html，可用浏览器打开或无头截图。
// 用法：node tools/preview.cjs [--lang=en|zh-CN] [--tab=domain|settings|log]
'use strict';
const Module = require('module');
const fs = require('fs');
const path = require('path');

const vscodeMock = {
	window: { registerWebviewViewProvider: () => ({ dispose() {} }) },
	ViewColumn: { Active: -1 },
	Uri: { joinPath: (...p) => ({ fsPath: path.join(...p.map(x => (typeof x === 'string' ? x : x.fsPath))) }) },
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
	return request === 'vscode' ? 'vscode' : origResolve.call(this, request, ...rest);
};
require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscodeMock };

const root = path.join(__dirname, '..');
const { createPanelHost } = require(path.join(root, 'src', 'panel.js'));
let resolved;
const langArg = (process.argv.find(a => a.startsWith('--lang=')) || '--lang=en').slice(7);
const ctx = { subscriptions: [], extensionUri: { fsPath: root } };
vscodeMock.window.registerWebviewViewProvider = (_id, p) => { resolved = p; return { dispose() {} }; };
createPanelHost(ctx, { snapshot: () => ({}), logs: () => [], onMessage: async () => {}, getLang: () => langArg });
const webview = { cspSource: 'https://preview', options: {}, html: '', postMessage: async () => true, onDidReceiveMessage: () => ({ dispose() {} }) };
resolved.resolveWebviewView({ webview, onDidDispose: () => {} });

const theme = `:root{--vscode-font-family:"Segoe UI","Microsoft YaHei",sans-serif;--vscode-font-size:13px;--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;
--vscode-editor-background:#1f1f1f;--vscode-sideBar-background:#181818;--vscode-panel-border:#2b2b2b;--vscode-input-background:#313131;--vscode-input-border:#3c3c3c;
--vscode-input-foreground:#cccccc;--vscode-button-background:#0078d4;--vscode-button-foreground:#ffffff;--vscode-button-secondaryBackground:#313131;--vscode-button-secondaryForeground:#cccccc;
--vscode-textCodeBlock-background:#2b2b2b;--vscode-editor-font-family:Consolas,"Cascadia Mono",monospace;--vscode-focusBorder:#0078d4;--vscode-errorForeground:#f85149;--vscode-textLink-foreground:#4daafc;
--vscode-notifications-background:#202020;--vscode-notifications-border:#2b2b2b;--vscode-dropdown-background:#313131}`;

const now = Date.now();
const scenes = {
	running: {
		lang: langArg,
		status: 'running', url: 'https://phone.example.com', mode: 'named', protocol: 'quic', connections: 4, publicOk: true, publicVia: 'direct',
		error: '', hint: '', owner: 'self', startedAt: now - 3 * 60e3 - 17e3, readyMs: 900,
		config: { mode: 'named', port: 7421, autoStart: true, autoRestart: true, copyOnReady: true, protocol: 'auto', namedHostname: 'phone.example.com' },
		apiKey: { saved: true, source: 'Entered manually' },
		named: { hostname: 'phone.example.com', tunnelName: 'breezell-phone-workstation', zoneName: 'example.com', tokenSaved: true },
		binary: '/usr/local/bin/cloudflared', toolGranted: true,
	},
	stopped: {
		lang: langArg,
		status: 'stopped', url: '', mode: '', protocol: '', connections: 0, publicOk: null, publicVia: '', error: '', hint: '', owner: 'self', startedAt: 0, readyMs: 0,
		config: { mode: 'quick', port: 7421, autoStart: false, autoRestart: true, copyOnReady: true, protocol: 'auto', namedHostname: '' },
		apiKey: { saved: false, source: '' }, named: null, binary: '', toolGranted: false,
	},
};
const logs = [
	'[11:21:44] Reusing existing tunnel breezell-phone-workstation (00000000-0000-4000-8000-000000000000)',
	'[11:21:46] DNS already points to this tunnel, no changes needed',
	'2026-12-04T03:21:49Z INF Registered tunnel connection connIndex=0 ip=198.41.200.23 location=lax13 protocol=quic',
	'[11:21:49] Connected in 0.9s',
	'[11:21:53] Public healthz passed: https://phone.example.com/healthz',
];

const tabArg = process.argv.find(a => a.startsWith('--tab='));
for (const [name, state] of Object.entries(scenes)) {
	const nonce = /nonce-([^']+)'/.exec(webview.html)[1];
	const mock = `<script nonce="${nonce}">
window.acquireVsCodeApi = () => ({
	getState: () => (${JSON.stringify(tabArg ? { tab: tabArg.slice(6) } : {})}),
	setState() {},
	postMessage(m) {
		if (m.cmd === 'ready') setTimeout(() => {
			window.postMessage({ type: 'state', state: ${JSON.stringify(state)} }, '*');
			window.postMessage({ type: 'logs', lines: ${JSON.stringify(logs)} }, '*');
			window.postMessage({ type: 'zones', zones: [{ id: 'z1', name: 'example.com' }, { id: 'z2', name: 'example.org' }] }, '*');
		}, 0);
	},
});
</script>`;
	const out = webview.html
		.replace('<style>', `<style>${theme}</style><style>`)
		.replace(`<script nonce="${nonce}">`, `${mock}<script nonce="${nonce}">`);
	fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
	const file = path.join(root, 'dist', `preview-${name}-${langArg}.html`);
	fs.writeFileSync(file, out);
	console.log(file);
}
