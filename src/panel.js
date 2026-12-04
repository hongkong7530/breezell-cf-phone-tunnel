'use strict';
/*
 * 独立插件页面：同一份界面既可作为编辑器标签页（WebviewPanel）打开，
 * 也挂在活动栏的“CF Phone Tunnel”视图里（WebviewView）。
 * 页面只发命令、收状态；所有逻辑在 extension.js。
 * 样式与页面脚本放在 media/panel.css、media/panel-app.js，生成 HTML 时内联（CSP 用 nonce，不加载任何外部资源）。
 */
const vscode = require('vscode');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const VIEW_ID = 'cfPhoneTunnel.view';

/**
 * @param {vscode.ExtensionContext} context
 * @param {{ snapshot: () => any, logs: () => string[], onMessage: (msg: any, reply: (m: any) => void) => any, getLang?: () => string }} host
 */
function createPanelHost(context, host) {
	const extRoot = (context.extensionUri && context.extensionUri.fsPath) || path.join(__dirname, '..');
	const mediaDir = path.join(extRoot, 'media');
	const version = readVersion(extRoot);
	const readMedia = name => fs.readFileSync(path.join(mediaDir, name), 'utf8');

	/** @type {Set<vscode.Webview>} */
	const webviews = new Set();
	/** @type {vscode.WebviewPanel | undefined} */
	let panel;

	const post = msg => {
		for (const w of webviews) {
			void w.postMessage(msg);
		}
	};

	const panelTitle = () => {
		const lang = host.getLang ? host.getLang() : 'en';
		return lang === 'zh-TW' ? 'CF 手機隧道' : lang === 'zh-CN' ? 'CF 手机隧道' : 'CF Phone Tunnel';
	};

	const attach = (webview, onDispose) => {
		webview.options = { enableScripts: true, localResourceRoots: [] };
		webview.html = buildHtml(webview, { version, readMedia });
		webviews.add(webview);
		const sub = webview.onDidReceiveMessage(async msg => {
			if (msg && msg.cmd === 'ready') {
				void webview.postMessage({ type: 'state', state: host.snapshot() });
				void webview.postMessage({ type: 'logs', lines: host.logs() });
				return;
			}
			try {
				await host.onMessage(msg, m => void webview.postMessage(m));
			} catch (e) {
				void webview.postMessage({ type: 'toast', level: 'error', text: e && e.message ? e.message : String(e) });
			}
		});
		onDispose(() => {
			webviews.delete(webview);
			sub.dispose();
		});
	};

	const open = () => {
		if (panel) {
			panel.title = panelTitle();
			panel.reveal(vscode.ViewColumn.Active);
			return;
		}
		panel = vscode.window.createWebviewPanel('cfPhoneTunnel.panel', panelTitle(), vscode.ViewColumn.Active, { enableScripts: true, retainContextWhenHidden: true });
		if (context.extensionUri && vscode.Uri && typeof vscode.Uri.joinPath === 'function') {
			panel.iconPath = vscode.Uri.joinPath(context.extensionUri, 'media', 'icon.png');
		}
		attach(panel.webview, fn => panel.onDidDispose(() => { fn(); panel = undefined; }));
	};

	context.subscriptions.push(vscode.window.registerWebviewViewProvider(VIEW_ID, {
		resolveWebviewView(view) {
			attach(view.webview, fn => view.onDidDispose(fn));
		},
	}, { webviewOptions: { retainContextWhenHidden: true } }));

	return {
		open,
		pushState: () => {
			if (panel) {
				panel.title = panelTitle();
			}
			post({ type: 'state', state: host.snapshot() });
		},
		pushLog: line => post({ type: 'log', line }),
		post,
	};
}

function readVersion(extRoot) {
	try {
		return JSON.parse(fs.readFileSync(path.join(extRoot, 'package.json'), 'utf8')).version || '1.0.0';
	} catch {
		return '1.0.0';
	}
}

// ───── 线条图标（24×24，stroke=currentColor） ─────
const ICONS = {
	phone: '<rect x="7" y="2" width="10" height="20" rx="2.5"/><path d="M11 18h2"/>',
	cloud: '<path d="M17.5 19a4.5 4.5 0 0 0 .5-8.97A6 6 0 0 0 6.34 8.5 4.25 4.25 0 0 0 6.5 19z"/>',
	monitor: '<rect x="2" y="3" width="20" height="14" rx="2"/><path d="M8 21h8M12 17v4"/>',
	lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
	copy: '<rect x="9" y="9" width="12" height="12" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>',
	play: '<path d="M7 4.5v15l12-7.5z"/>',
	refresh: '<path d="M21 12a9 9 0 1 1-2.64-6.36L21 8"/><path d="M21 3v5h-5"/>',
	stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
	key: '<circle cx="7.5" cy="15.5" r="4.5"/><path d="M10.7 12.3 21 2M16 7l3 3M18.5 4.5l2 2"/>',
	globe: '<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20M12 2a15 15 0 0 0 0 20"/>',
	zap: '<path d="M13 2 3 14h9l-1 8 10-12h-9z"/>',
	trash: '<path d="M3 6h18M8 6V4h8v2M19 6l-1 14H6L5 6M10 11v6M14 11v6"/>',
	sliders: '<path d="M4 21v-7M4 10V3M12 21v-9M12 8V3M20 21v-5M20 12V3M1 14h6M9 8h6M17 16h6"/>',
	terminal: '<path d="m4 17 6-6-6-6M12 19h8"/>',
	link: '<path d="M10 13a5 5 0 0 0 7.07 0l3-3a5 5 0 0 0-7.07-7.07l-1.5 1.5"/><path d="M14 11a5 5 0 0 0-7.07 0l-3 3a5 5 0 0 0 7.07 7.07l1.5-1.5"/>',
	clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
	activity: '<path d="M22 12h-4l-3 9L9 3l-3 9H2"/>',
	shield: '<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="m9 12 2 2 4-4"/>',
	download: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3"/>',
	bot: '<rect x="3" y="8" width="18" height="12" rx="3"/><path d="M12 8V4M9 4h6M8 14h.01M16 14h.01"/>',
	check: '<path d="M20 6 9 17l-5-5"/>',
	alert: '<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>',
	info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4M12 8h.01"/>',
	power: '<path d="M18.36 6.64a9 9 0 1 1-12.73 0M12 2v10"/>',
	repeat: '<path d="m17 1 4 4-4 4"/><path d="M3 11V9a4 4 0 0 1 4-4h14M7 23l-4-4 4-4"/><path d="M21 13v2a4 4 0 0 1-4 4H3"/>',
	plug: '<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a6 6 0 0 1-12 0V8z"/>',
	clipboard: '<rect x="8" y="2" width="8" height="4" rx="1"/><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/>',
	route: '<circle cx="6" cy="19" r="3"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><circle cx="18" cy="5" r="3"/>',
	box: '<path d="M21 16V8l-9-5-9 5v8l9 5 9-5z"/><path d="M3.3 7 12 12l8.7-5M12 22V12"/>',
	external: '<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6M15 3h6v6M10 14 21 3"/>',
	layers: '<path d="m12 2 10 5-10 5L2 7z"/><path d="m2 17 10 5 10-5M2 12l10 5 10-5"/>',
	gauge: '<path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/>',
	smartphoneCog: '<rect x="5" y="2" width="14" height="20" rx="2.5"/><path d="M12 18h.01M9 7h6M9 11h6"/>',
};
const ic = name => `<svg class="i" viewBox="0 0 24 24" aria-hidden="true">${ICONS[name] || ''}</svg>`;

const LOGO = `<svg viewBox="0 0 48 48" aria-hidden="true">
<path d="M33.5 32a6.5 6.5 0 0 0 .8-12.95A9 9 0 0 0 17 16.6 6 6 0 0 0 14 32z" fill="#fff"/>
<rect x="28.5" y="23.5" width="11" height="18" rx="2.6" fill="#1f6feb" stroke="#fff" stroke-width="2.2"/>
<path d="M32.5 37.6h3" stroke="#fff" stroke-width="1.8" stroke-linecap="round"/>
<path d="M19 26.5c1.6-1.6 4.4-1.6 6 0M21 28.6c.6-.5 1.4-.5 2 0" stroke="#f6821f" stroke-width="1.8" fill="none" stroke-linecap="round"/>
</svg>`;

const setRow = (icon, color, titleKey, titleText, descKey, descText, control, descId) =>
	`<div class="set" style="--c:${color}"><div class="ic">${ic(icon)}</div><div class="txt"><b data-i18n="${titleKey}">${titleText}</b><small${descId ? ` id="${descId}"` : ''}${descKey ? ` data-i18n="${descKey}"` : ''}>${descText}</small></div><div class="ctl">${control}</div></div>`;
const toggle = id => `<label class="switch"><input id="${id}" type="checkbox"><span></span></label>`;
const stat = (id, icon, color, labelKey, labelText) =>
	`<div class="stat" style="--c:${color}"><div class="k">${ic(icon)}<span data-i18n="${labelKey}">${labelText}</span></div><div class="v" id="${id}">—</div><div class="s" id="${id}Sub">&nbsp;</div></div>`;

function buildHtml(webview, { version, readMedia }) {
	const nonce = crypto.randomBytes(16).toString('base64');
	return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>CF Phone Tunnel</title>
<style>${readMedia('panel.css')}</style>
</head>
<body class="st-stopped">
<div class="app">

<header class="hero">
	<div class="brand">
		<div class="logo">${LOGO}</div>
		<div>
			<h1><span data-i18n="title">CF Phone Tunnel</span> <span class="ver">v${version}</span></h1>
			<p data-i18n="subtitle">Cloudflare Tunnel · Connect your phone to Breezell from any network</p>
		</div>
	</div>
	<div class="hero-right">
		<span class="pill"><i></i><b id="statusText">Loading…</b></span>
		<span id="modeTag" class="tag">—</span>
		<span id="ownerTag" class="tag hide" data-i18n="otherWindow">Running in another window</span>
	</div>
</header>

<section class="card flow" aria-label="Connection topology">
	<div class="node"><div class="ic">${ic('phone')}</div><b data-i18n="nodePhone">Phone</b><small id="flowPhone">Mobile data / Wi-Fi</small></div>
	<div class="link"></div>
	<div class="node cf"><div class="ic">${ic('cloud')}</div><b>Cloudflare</b><small id="flowCf">Cloudflare Edge</small></div>
	<div class="link"></div>
	<div class="node"><div class="ic">${ic('monitor')}</div><b data-i18n="nodeLocal">Local Breezell</b><small id="flowPort">127.0.0.1:7421</small></div>
</section>

<section class="card">
	<div class="card-title">${ic('link')}<span data-i18n="publicUrl">Public URL</span></div>
	<div class="urlbox">
		${ic('lock')}<div id="url" class="empty">Loading…</div>
		<button id="copy" class="sm blue">${ic('copy')}<span class="lbl" data-i18n="btnCopy">Copy</span></button>
		<button id="phone" class="sm ghost">${ic('smartphoneCog')}<span class="lbl" data-i18n="btnPhoneSettings">Phone Settings</span></button>
	</div>
	<div id="error" class="banner err hide">${ic('alert')}<span id="errorText"></span></div>
	<div id="hint" class="banner info hide">${ic('info')}<span id="hintText"></span></div>
	<div class="actions">
		<button id="start" class="primary lg">${ic('play')}<span class="lbl" data-i18n="btnStart">Start Tunnel</span></button>
		<button id="restart" class="ghost">${ic('refresh')}<span class="lbl" data-i18n="btnRestart">Restart</span></button>
		<button id="stop" class="danger">${ic('stop')}<span class="lbl" data-i18n="btnStop">Stop</span></button>
		<span class="spacer"></span>
		<span class="muted small" data-i18n="pasteTip">Paste into Settings › Phone › External address, then rescan the QR code</span>
	</div>
</section>

<section class="stats">
	${stat('statConn', 'activity', '#2f81f7', 'statConn', 'Edge Connections')}
	${stat('statProto', 'route', '#a371f7', 'statProto', 'Protocol')}
	${stat('statPub', 'shield', '#3fb950', 'statPub', 'Public Check')}
	${stat('statReady', 'gauge', '#f6821f', 'statReady', 'Connect Time')}
	${stat('statUp', 'clock', '#39c5cf', 'statUp', 'Uptime')}
</section>

<nav class="tabs" role="tablist">
	<button class="tab" data-tab="domain">${ic('globe')}<span data-i18n="tabDomain">Fixed Domain</span></button>
	<button class="tab" data-tab="settings">${ic('sliders')}<span data-i18n="tabSettings">Settings</span></button>
	<button class="tab" data-tab="log">${ic('terminal')}<span data-i18n="tabLog">Logs</span><span id="logDot" class="dot hide"></span></button>
</nav>

<section id="pane-domain" class="pane card">
	<div id="namedCard" class="domaincard hide">
		<div class="ic">${ic('shield')}</div>
		<div class="body"><div class="muted small" data-i18n="currentDomain">Current Fixed Domain</div><div class="big" id="namedHost"></div><div class="muted small" id="namedMeta"></div></div>
		<button id="teardown" class="danger sm">${ic('trash')}<span class="lbl" data-i18n="btnTeardown">Teardown (Delete Tunnel & DNS)</span></button>
	</div>
	<div class="steps">
		<div class="step" id="step1">
			<div class="num"><span>1</span>${ic('check')}</div>
			<div>
				<h3>Cloudflare API Token</h3>
				<p data-i18n="step1Desc">Stored only in the editor's encrypted SecretStorage; never written to any file.</p>
				<div class="row">
					<span id="keyState" class="keystate">${ic('key')}<span id="keyText">Not set</span></span>
					<button id="pasteKey" class="blue sm">${ic('clipboard')}<span class="lbl" data-i18n="btnPasteKey">Enter API Token</span></button>
					<button id="importKey" class="ghost sm">${ic('download')}<span class="lbl" data-i18n="btnImportKey">Import Local File</span></button>
					<button id="clearKey" class="danger sm hide">${ic('trash')}<span class="lbl" data-i18n="btnClear">Clear</span></button>
				</div>
			</div>
		</div>
		<div class="step" id="step2">
			<div class="num"><span>2</span>${ic('check')}</div>
			<div>
				<h3 data-i18n="step2Title">Choose Domain</h3>
				<p data-i18n="step2Desc">Creates a proxied CNAME for this subdomain; refuses to overwrite if another record already exists.</p>
				<div class="row">
					<div class="hostin">
						<input id="sub" type="text" placeholder="phone" value="breezell" spellcheck="false">
						<span class="sep">.</span>
						<select id="zone"><option value="" data-i18n="zonePlaceholder">(Add API Token first)</option></select>
					</div>
					<button id="loadZones" class="ghost sm">${ic('refresh')}<span class="lbl" data-i18n="btnRefreshZones">Refresh Zones</span></button>
				</div>
				<div id="previewBox" class="preview none">${ic('globe')}<span id="preview"></span></div>
			</div>
		</div>
		<div class="step" id="step3">
			<div class="num"><span>3</span>${ic('check')}</div>
			<div>
				<h3 data-i18n="step3Title">One-Click Setup</h3>
				<p data-i18n="step3Desc">Create tunnel → write ingress → add DNS → start tunnel in seconds; reuses an existing tunnel if present.</p>
				<div class="row">
					<button id="setup" class="primary">${ic('zap')}<span class="lbl" data-i18n="btnSetup">Configure Fixed Domain & Start</span></button>
					<label class="chk"><span class="switch"><input id="setupAuto" type="checkbox" checked><span></span></span><span data-i18n="setupAuto">Auto-connect when Breezell opens</span></label>
				</div>
				<div id="setupMsg" class="setupmsg"></div>
			</div>
		</div>
	</div>
</section>

<section id="pane-settings" class="pane card">
	${setRow('layers', '#f6821f', 'setModeTitle', 'Tunnel Mode', 'setModeDesc', 'Fixed domain: stable URL with no rate limits. Quick tunnel: no account required, random URL per start.', `<div class="seg" data-key="mode"><button data-v="named" data-i18n="modeNamed">Fixed Domain</button><button data-v="quick" data-i18n="modeQuick">Quick Tunnel</button></div>`)}
	${setRow('power', '#3fb950', 'setAutoStartTitle', 'Auto Connect', 'setAutoStartDesc', 'Start the tunnel automatically when Breezell opens', toggle('autoStart'))}
	${setRow('repeat', '#a371f7', 'setAutoRestartTitle', 'Auto Reconnect', 'setAutoRestartDesc', 'Reconnect with backoff if the tunnel exits unexpectedly', toggle('autoRestart'))}
	${setRow('route', '#2f81f7', 'setProtoTitle', 'Protocol', 'setProtoDesc', 'auto tries QUIC first and falls back to http2; choose http2 on UDP-restricted networks', `<div class="seg" data-key="protocol"><button data-v="auto">auto</button><button data-v="http2">http2</button><button data-v="quic">quic</button></div>`)}
	${setRow('plug', '#db61a2', 'setPortTitle', 'Local Port', 'setPortDesc', 'Matches Settings › Phone port (default 7421)', '<input id="port" type="number" min="1024" max="65535">')}
	${setRow('copy', '#39c5cf', 'setCopyTitle', 'Auto Copy URL', 'setCopyDesc', 'Copy the public URL to clipboard when connected', toggle('copyOnReady'))}
	${setRow('box', '#8b949e', 'setBinTitle', 'cloudflared', '', '', `<button id="install" class="ghost sm">${ic('download')}<span class="lbl" data-i18n="btnInstall">Download / Update</span></button>`, 'bin')}
	${setRow('bot', '#d29922', 'setToolTitle', 'AI Tool', '', '', `<button id="enableTool" class="blue sm">${ic('check')}<span class="lbl" data-i18n="btnEnableTool">Allow AI Control</span></button>`, 'toolState')}
</section>

<section id="pane-log" class="pane card">
	<div class="logbar">
		<label class="chk"><span class="switch"><input id="onlyKey" type="checkbox" checked><span></span></span><span data-i18n="onlyKey">Key lines only</span></label>
		<span id="logCount" class="muted small"></span>
		<span class="spacer"></span>
		<button id="clearLog" class="ghost sm">${ic('trash')}<span class="lbl" data-i18n="btnClear">Clear</span></button>
		<button id="showOut" class="ghost sm">${ic('external')}<span class="lbl" data-i18n="btnOutput">Output Panel</span></button>
	</div>
	<div class="termwrap">
		<div class="termhead"><i style="background:#ff5f56"></i><i style="background:#ffbd2e"></i><i style="background:#27c93f"></i><span>cloudflared · CF Phone Tunnel</span></div>
		<div id="log" class="term"></div>
	</div>
</section>

<div class="foot"><span data-i18n="footPrefix">Cloudflare Tunnel → 127.0.0.1:</span><span id="footPort">7421</span><span data-i18n="footSuffix"> · Breezell account auth is still required · Tokens stay in local SecretStorage</span></div>
</div>
<div id="toasts"></div>
<script nonce="${nonce}">${readMedia('panel-app.js')}</script>
</body></html>`;
}

module.exports = { createPanelHost, VIEW_ID };
