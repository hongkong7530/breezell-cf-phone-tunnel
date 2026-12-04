/* CF Phone Tunnel · 插件页面脚本（运行于 webview；支持中英双语自动跟随 Breezell 显示语言） */
(function () {
	'use strict';
	const vscode = acquireVsCodeApi();
	const $ = id => document.getElementById(id);
	const send = (cmd, extra) => vscode.postMessage(Object.assign({ cmd }, extra || {}));
	const saved = vscode.getState() || {};

	let S = null;
	let logLines = [];
	let zonesLoaded = false;
	let tab = saved.tab || 'domain';
	let lang = 'en';

	const NOISE = /ICMP proxy|curve preferences|Generated Connector ID|GOOS:|Settings: map|will not automatically update|origin-ca-pool|metrics server|Thank you for trying|precheck |\| {2}|\+---|Version 20/;

	const I18N = {
		en: {
			title: 'CF Phone Tunnel',
			subtitle: 'Cloudflare Tunnel · Connect your phone to Breezell from any network',
			otherWindow: 'Running in another window',
			nodePhone: 'Phone',
			nodeLocal: 'Local Breezell',
			publicUrl: 'Public URL',
			btnCopy: 'Copy',
			btnPhoneSettings: 'Phone Settings',
			btnStart: 'Start Tunnel',
			btnRestart: 'Restart',
			btnStop: 'Stop',
			pasteTip: 'Paste into Settings › Phone › External address, then rescan the QR code',
			statConn: 'Edge Connections',
			statProto: 'Protocol',
			statPub: 'Public Check',
			statReady: 'Connect Time',
			statUp: 'Uptime',
			tabDomain: 'Fixed Domain',
			tabSettings: 'Settings',
			tabLog: 'Logs',
			currentDomain: 'Current Fixed Domain',
			btnTeardown: 'Teardown (Delete Tunnel & DNS)',
			step1Desc: "Stored only in the editor's encrypted SecretStorage; never written to any file.",
			btnPasteKey: 'Enter API Token',
			btnImportKey: 'Import Local File',
			btnClear: 'Clear',
			step2Title: 'Choose Domain',
			step2Desc: 'Creates a proxied CNAME for this subdomain; refuses to overwrite if another record already exists.',
			zonePlaceholder: '(Add API Token first)',
			btnRefreshZones: 'Refresh Zones',
			step3Title: 'One-Click Setup',
			step3Desc: 'Create tunnel → write ingress → add DNS → start tunnel in seconds; reuses an existing tunnel if present.',
			btnSetup: 'Configure Fixed Domain & Start',
			setupAuto: 'Auto-connect when Breezell opens',
			setModeTitle: 'Tunnel Mode',
			setModeDesc: 'Fixed domain: stable URL with no rate limits. Quick tunnel: no account required, random URL per start.',
			modeNamed: 'Fixed Domain',
			modeQuick: 'Quick Tunnel',
			setAutoStartTitle: 'Auto Connect',
			setAutoStartDesc: 'Start the tunnel automatically when Breezell opens',
			setAutoRestartTitle: 'Auto Reconnect',
			setAutoRestartDesc: 'Reconnect with backoff if the tunnel exits unexpectedly',
			setProtoTitle: 'Protocol',
			setProtoDesc: 'auto tries QUIC first and falls back to http2; choose http2 on UDP-restricted networks',
			setPortTitle: 'Local Port',
			setPortDesc: 'Matches Settings › Phone port (default 7421)',
			setCopyTitle: 'Auto Copy URL',
			setCopyDesc: 'Copy the public URL to clipboard when connected',
			setBinTitle: 'cloudflared',
			btnInstall: 'Download / Update',
			setToolTitle: 'AI Tool',
			btnEnableTool: 'Allow AI Control',
			onlyKey: 'Key lines only',
			btnOutput: 'Output Panel',
			footPrefix: 'Cloudflare Tunnel → 127.0.0.1:',
			footSuffix: ' · Breezell account auth is still required · Tokens stay in local SecretStorage',
			statusRunning: 'Connected',
			statusStarting: 'Connecting…',
			statusError: 'Error',
			statusStopped: 'Stopped',
			flowCfStarting: 'Connecting…',
			flowCfIdle: 'Cloudflare Edge',
			flowPhoneOk: 'Reachable from any network',
			flowPhoneIdle: 'Mobile data / Wi-Fi',
			urlRunningNoHost: 'Connected (hostname not set)',
			urlStarting: 'Obtaining public URL…',
			urlStopped: 'No public URL yet — click "Start Tunnel"',
			connSubLive: 'Cloudflare edge',
			connSubIdle: 'Not connected',
			protoSub: 'Setting: ',
			pubOk: 'Passed',
			pubOkDirect: 'Verified directly',
			pubOkVia: 'Verified via CF edge ',
			pubFail: 'Failed',
			pubFailSub: 'Public /healthz unreachable',
			pubWait: 'Checking',
			pubWaitSub: 'Checking /healthz in background',
			pubIdleSub: 'Public /healthz',
			readySubOk: 'Start to connected',
			readySubIdle: 'Not connected yet',
			upSubPrefix: 'Started at ',
			upSubIdle: 'Not running',
			dayUnit: 'd ',
			hourUnit: 'h',
			keySaved: 'Saved · ',
			keySourceDefault: 'Local SecretStorage',
			keyNotSet: 'Not set',
			namedMetaPrefix: 'Tunnel ',
			namedTokenOk: ' · Run token saved',
			namedTokenMissing: ' · Missing run token, please reconfigure',
			previewPickZone: 'Choose a domain',
			previewNeedKey: 'Add an API Token to list domains',
			binMissing: 'Not found (downloads verified official release on first start)',
			toolOn: 'Breezell AI can inspect and control the tunnel via cf_tunnel',
			toolOff: 'Not granted: AI cannot call cf_tunnel',
			logEmpty: 'No logs yet. cloudflared output will appear here once started.',
			logLinesSuffix: ' lines',
			portInvalid: 'Port must be between 1024 and 65535',
		},
		'zh-CN': {
			title: 'CF 手机隧道',
			subtitle: 'Cloudflare Tunnel · 让手机在任何网络都能连回这台电脑的 Breezell',
			otherWindow: '另一个窗口运行中',
			nodePhone: '手机',
			nodeLocal: '本机 Breezell',
			publicUrl: '公网地址',
			btnCopy: '复制',
			btnPhoneSettings: '手机设置',
			btnStart: '启动隧道',
			btnRestart: '重启',
			btnStop: '停止',
			pasteTip: '地址填一次到「设置 → 手机 → 外部地址」，手机重新扫码即可',
			statConn: '边缘连接',
			statProto: '协议',
			statPub: '公网自检',
			statReady: '连通耗时',
			statUp: '运行时长',
			tabDomain: '固定域名',
			tabSettings: '设置',
			tabLog: '日志',
			currentDomain: '当前固定域名',
			btnTeardown: '撤销（删除隧道与 DNS）',
			step1Desc: '只保存在编辑器的加密存储里，不写入任何文件。',
			btnPasteKey: '输入 API Token',
			btnImportKey: '从本地文件导入',
			btnClear: '清除',
			step2Title: '选择域名',
			step2Desc: '会为这个子域名新建一条已代理的 CNAME；子域名已被其他记录占用时不会覆盖，直接报错。',
			zonePlaceholder: '（先添加 API Token）',
			btnRefreshZones: '刷新域名',
			step3Title: '一键配置',
			step3Desc: '创建隧道 → 写入转发规则 → 添加 DNS → 启动连接，通常几秒完成；已存在时直接复用。',
			btnSetup: '一键配置固定域名并启动',
			setupAuto: '以后打开 Breezell 自动连接',
			setModeTitle: '隧道类型',
			setModeDesc: '固定域名：地址不变、无限流；快速隧道：免账号，但地址每次变、可能被限流',
			modeNamed: '固定域名',
			modeQuick: '快速隧道',
			setAutoStartTitle: '自动连接',
			setAutoStartDesc: '打开 Breezell 后自动启动隧道',
			setAutoRestartTitle: '自动重连',
			setAutoRestartDesc: '意外断开时自动重连，间隔逐步拉长',
			setProtoTitle: '连接协议',
			setProtoDesc: 'auto 优先 QUIC，失败退回 http2；UDP 受限的网络选 http2',
			setPortTitle: '本机端口',
			setPortDesc: '「设置 → 手机」里的端口，默认 7421',
			setCopyTitle: '自动复制地址',
			setCopyDesc: '连通后把公网地址复制到剪贴板',
			setBinTitle: 'cloudflared',
			btnInstall: '下载 / 更新',
			setToolTitle: 'AI 工具',
			btnEnableTool: '允许 AI 控制隧道',
			onlyKey: '只看关键行',
			btnOutput: '输出面板',
			footPrefix: 'Cloudflare Tunnel → 127.0.0.1:',
			footSuffix: ' · 手机端仍需 Breezell 账号登录，隧道不绕过鉴权 · Token 只存本机加密存储',
			statusRunning: '已连通',
			statusStarting: '连接中…',
			statusError: '异常',
			statusStopped: '未启动',
			flowCfStarting: '正在建立连接…',
			flowCfIdle: 'Cloudflare 边缘网络',
			flowPhoneOk: '任何网络都可连接',
			flowPhoneIdle: '移动数据 / Wi-Fi',
			urlRunningNoHost: '已连通（未设置主机名）',
			urlStarting: '正在获取公网地址…',
			urlStopped: '尚无公网地址，点击「启动隧道」',
			connSubLive: 'Cloudflare 边缘连接',
			connSubIdle: '未连接',
			protoSub: '设置：',
			pubOk: '通过',
			pubOkDirect: '本机直连验证',
			pubOkVia: '经 CF 节点 ',
			pubFail: '未通过',
			pubFailSub: '公网 /healthz 不可达',
			pubWait: '检测中',
			pubWaitSub: '后台检查 /healthz',
			pubIdleSub: '公网 /healthz',
			readySubOk: '启动到连通',
			readySubIdle: '尚未连通',
			upSubPrefix: '启动于 ',
			upSubIdle: '未运行',
			dayUnit: '天 ',
			hourUnit: '时',
			keySaved: '已保存 · ',
			keySourceDefault: '本机加密存储',
			keyNotSet: '尚未设置',
			namedMetaPrefix: '隧道 ',
			namedTokenOk: ' · 运行 Token 已保存',
			namedTokenMissing: ' · 缺少运行 Token，请重新配置',
			previewPickZone: '请选择域名',
			previewNeedKey: '添加 API Token 后可选择域名',
			binMissing: '未找到（首次启动时可从官方 Release 下载并校验 SHA-256）',
			toolOn: '已允许 Breezell AI 通过 cf_tunnel 工具查看和控制隧道',
			toolOff: '尚未授权：AI 无法调用 cf_tunnel 工具',
			logEmpty: '暂无日志。启动隧道后，cloudflared 的输出会显示在这里。',
			logLinesSuffix: ' 行',
			portInvalid: '端口需在 1024–65535 之间',
		},
	};
	I18N['zh-TW'] = Object.assign({}, I18N['zh-CN'], {
		title: 'CF 手機隧道',
		subtitle: 'Cloudflare Tunnel · 讓手機在任何網路都能連回這台電腦的 Breezell',
		otherWindow: '另一個視窗執行中',
		nodePhone: '手機',
		nodeLocal: '本機 Breezell',
		publicUrl: '公網位址',
		btnCopy: '複製',
		btnPhoneSettings: '手機設定',
		btnStart: '啟動隧道',
		btnRestart: '重啟',
		btnStop: '停止',
		statConn: '邊緣連線',
		statProto: '協定',
		tabDomain: '固定網域',
		tabSettings: '設定',
		tabLog: '日誌',
		modeNamed: '固定網域',
		modeQuick: '快速隧道',
		btnPasteKey: '輸入 API Token',
		btnImportKey: '從本機檔案匯入',
		btnSetup: '一鍵配置固定網域並啟動',
		statusRunning: '已連通',
		statusStarting: '連線中…',
		statusStopped: '未啟動',
	});

	const tr = key => (I18N[lang] && I18N[lang][key]) || I18N.en[key] || key;

	function applyLocale() {
		document.documentElement.lang = lang;
		for (const el of document.querySelectorAll('[data-i18n]')) {
			const k = el.dataset.i18n;
			const v = tr(k);
			if (el.tagName === 'OPTION' && $('zone').options.length > 1) {
				continue;
			}
			el.textContent = v;
		}
	}

	// ───── 小工具 ─────
	function toast(text, level) {
		const box = $('toasts');
		const t = document.createElement('div');
		t.className = 'toast' + (level === 'error' ? ' error' : '');
		t.textContent = text;
		box.appendChild(t);
		while (box.children.length > 4) {
			box.firstChild.remove();
		}
		setTimeout(() => {
			t.classList.add('out');
			setTimeout(() => t.remove(), 260);
		}, level === 'error' ? 9000 : 4000);
	}

	function busy(id, on, text) {
		const b = $(id);
		if (!b) {
			return;
		}
		const lbl = b.querySelector('.lbl') || b;
		if (on) {
			if (b._t === undefined) {
				b._t = lbl.textContent;
			}
			b.disabled = true;
			b.classList.add('loading');
			if (text) {
				lbl.textContent = text;
			}
		} else {
			b.disabled = false;
			b.classList.remove('loading');
			if (b._t !== undefined) {
				lbl.textContent = b._t;
				b._t = undefined;
			}
			if (S) {
				render();
			}
		}
	}

	function fmtDur(ms) {
		const s = Math.max(0, Math.floor(ms / 1000));
		const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60), x = s % 60;
		const p = n => String(n).padStart(2, '0');
		if (d) {
			return d + tr('dayUnit') + h + tr('hourUnit');
		}
		if (h) {
			return h + ':' + p(m) + ':' + p(x);
		}
		return p(m) + ':' + p(x);
	}

	const timeOf = t => new Date(t).toLocaleTimeString('en-GB', { hour12: false });

	function setStat(id, value, sub, cls) {
		const v = $(id);
		v.textContent = value;
		v.className = 'v' + (cls ? ' ' + cls : '');
		v.title = value;
		$(id + 'Sub').textContent = sub;
	}

	// ───── 日志 ─────
	function classify(l) {
		if (/verified healthy via Cloudflare edge|经 Cloudflare 节点.*正常/.test(l)) {
			return 'warn';
		}
		if (/失败|错误|异常|不通|✘|\bERR\b|status [45]\d\d|failed|error|mismatch|unreachable/i.test(l)) {
			return 'err';
		}
		if (/\bWRN\b|警告|重连|限流|429|超时|timeout|reconnecting|rate-limited/i.test(l)) {
			return 'warn';
		}
		if (/✔|已连通|通过|成功|已保存|已创建|已写入|已新增|已导入|Registered tunnel connection|Connected in|passed|verified|ready|Created tunnel|Configured ingress|Created DNS/i.test(l)) {
			return 'ok';
		}
		return '';
	}

	function lineEl(l) {
		const div = document.createElement('div');
		const c = classify(l);
		div.className = 'ln' + (c ? ' ' + c : '');
		let rest = l;
		let ts = '';
		let m = /^\[(\d{2}:\d{2}:\d{2})\]\s*/.exec(l);
		if (m) {
			ts = m[1];
			rest = l.slice(m[0].length);
		} else if ((m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z)\s*/.exec(l))) {
			ts = timeOf(m[1]);
			rest = l.slice(m[0].length);
		}
		if (ts) {
			const s = document.createElement('span');
			s.className = 'ts';
			s.textContent = ts;
			div.appendChild(s);
		}
		div.appendChild(document.createTextNode(rest));
		return div;
	}

	function renderLog() {
		const term = $('log');
		const onlyKey = $('onlyKey').checked;
		const atBottom = term.scrollTop + term.clientHeight >= term.scrollHeight - 24;
		const lines = logLines.filter(l => !onlyKey || !NOISE.test(l)).slice(-500);
		term.textContent = '';
		if (!lines.length) {
			const e = document.createElement('div');
			e.className = 'empty';
			e.textContent = tr('logEmpty');
			term.appendChild(e);
		}
		const frag = document.createDocumentFragment();
		for (const l of lines) {
			frag.appendChild(lineEl(l));
		}
		term.appendChild(frag);
		$('logCount').textContent = lines.length + ' / ' + logLines.length + tr('logLinesSuffix');
		if (atBottom) {
			term.scrollTop = term.scrollHeight;
		}
	}

	// ───── 分页 ─────
	function persist() {
		vscode.setState({ tab, onlyKey: $('onlyKey').checked });
	}

	function setTab(t) {
		tab = t;
		for (const b of document.querySelectorAll('.tab')) {
			b.classList.toggle('on', b.dataset.tab === t);
		}
		for (const p of document.querySelectorAll('.pane')) {
			p.classList.toggle('on', p.id === 'pane-' + t);
		}
		if (t === 'log') {
			$('logDot').classList.add('hide');
			const term = $('log');
			term.scrollTop = term.scrollHeight;
		}
		persist();
	}

	// ───── 渲染 ─────
	function zoneName() {
		const z = $('zone');
		const o = z.options[z.selectedIndex];
		return o && o.dataset.name ? o.dataset.name : '';
	}

	function renderSteps() {
		if (!S) {
			return;
		}
		const keyOk = !!S.apiKey.saved;
		const sub = $('sub').value.trim();
		const zn = zoneName();
		const hostOk = keyOk && !!zn && !!sub;
		const done = [keyOk, hostOk, !!S.named];
		const first = done.indexOf(false);
		['step1', 'step2', 'step3'].forEach((id, i) => {
			$(id).classList.toggle('done', done[i]);
			$(id).classList.toggle('cur', i === first);
		});
		const pv = $('preview');
		pv.textContent = zn ? 'https://' + (sub || '…') + '.' + zn : (keyOk ? tr('previewPickZone') : tr('previewNeedKey'));
		$('previewBox').classList.toggle('none', !hostOk);
		const setup = $('setup');
		if (!setup.classList.contains('loading')) {
			setup.disabled = !hostOk;
		}
	}

	function renderUptime() {
		const st = S.status;
		const active = st === 'running' || st === 'starting';
		if (S.startedAt && active) {
			setStat('statUp', fmtDur(Date.now() - S.startedAt), tr('upSubPrefix') + timeOf(S.startedAt));
		} else {
			setStat('statUp', '—', tr('upSubIdle'));
		}
	}

	function render() {
		if (!S) {
			return;
		}
		if (S.lang && I18N[S.lang] && S.lang !== lang) {
			lang = S.lang;
			applyLocale();
			renderLog();
		} else if (!render._l10nInit) {
			render._l10nInit = true;
			applyLocale();
		}

		const st = S.status || 'stopped';
		const c = S.config;
		document.body.className = 'st-' + st;

		// 头部
		const stMap = {
			running: tr('statusRunning'),
			starting: tr('statusStarting'),
			error: tr('statusError'),
			stopped: tr('statusStopped'),
		};
		$('statusText').textContent = stMap[st] || st;
		const named = S.mode ? S.mode === 'named' : c.mode === 'named';
		$('modeTag').textContent = named ? tr('modeNamed') : tr('modeQuick');
		$('ownerTag').classList.toggle('hide', S.owner !== 'other');

		// 示意图
		$('flowCf').textContent = S.url ? S.url.replace(/^https?:\/\//, '') : (st === 'starting' ? tr('flowCfStarting') : tr('flowCfIdle'));
		$('flowPort').textContent = '127.0.0.1:' + c.port;
		$('flowPhone').textContent = S.publicOk === true ? tr('flowPhoneOk') : tr('flowPhoneIdle');

		// 地址栏
		const url = $('url');
		url.textContent = S.url || (st === 'running' ? tr('urlRunningNoHost') : st === 'starting' ? tr('urlStarting') : tr('urlStopped'));
		url.classList.toggle('empty', !S.url);
		$('copy').disabled = !S.url;
		$('error').classList.toggle('hide', !S.error);
		$('errorText').textContent = S.error || '';
		$('hint').classList.toggle('hide', !S.hint);
		$('hintText').textContent = S.hint || '';
		const active = st === 'running' || st === 'starting';
		$('start').disabled = active;
		$('stop').disabled = !active && st !== 'error';
		$('restart').disabled = st === 'stopped';

		// 状态卡片
		const live = st === 'running';
		setStat('statConn', live ? String(S.connections || 0) : '—', live ? tr('connSubLive') : tr('connSubIdle'), live ? (S.connections > 0 ? 'good' : 'wait') : '');
		setStat('statProto', S.protocol ? S.protocol.toUpperCase() : '—', tr('protoSub') + c.protocol);
		if (live && S.publicOk === true) {
			setStat('statPub', tr('pubOk'), S.publicVia && S.publicVia !== 'direct' ? tr('pubOkVia') + S.publicVia : tr('pubOkDirect'), 'good');
		} else if (live && S.publicOk === false) {
			setStat('statPub', tr('pubFail'), tr('pubFailSub'), 'bad');
		} else if (live) {
			setStat('statPub', tr('pubWait'), tr('pubWaitSub'), 'wait');
		} else {
			setStat('statPub', '—', tr('pubIdleSub'));
		}
		setStat('statReady', S.readyMs ? (S.readyMs / 1000).toFixed(1) + ' s' : '—', S.readyMs ? tr('readySubOk') : tr('readySubIdle'));
		renderUptime();

		// 固定域名
		const keyOk = !!S.apiKey.saved;
		$('keyState').classList.toggle('ok', keyOk);
		$('keyText').textContent = keyOk ? tr('keySaved') + (S.apiKey.source || tr('keySourceDefault')) : tr('keyNotSet');
		$('clearKey').classList.toggle('hide', !keyOk);
		$('zone').disabled = !keyOk;
		$('loadZones').disabled = !keyOk;
		$('namedCard').classList.toggle('hide', !S.named);
		if (S.named) {
			$('namedHost').textContent = 'https://' + S.named.hostname;
			$('namedMeta').textContent = tr('namedMetaPrefix') + S.named.tunnelName + (S.named.tokenSaved ? tr('namedTokenOk') : tr('namedTokenMissing'));
		}
		$('teardown').classList.toggle('hide', !S.named || !keyOk);
		if (keyOk && !zonesLoaded) {
			zonesLoaded = true;
			send('loadZones');
		}
		renderSteps();

		// 设置
		for (const seg of document.querySelectorAll('.seg')) {
			const cur = String(seg.dataset.key === 'mode' ? c.mode : c.protocol);
			for (const b of seg.querySelectorAll('button')) {
				b.classList.toggle('on', b.dataset.v === cur);
			}
		}
		$('autoStart').checked = !!c.autoStart;
		$('autoRestart').checked = !!c.autoRestart;
		$('copyOnReady').checked = !!c.copyOnReady;
		if (document.activeElement !== $('port')) {
			$('port').value = c.port;
		}
		$('bin').textContent = S.binary || tr('binMissing');
		$('toolState').textContent = S.toolGranted ? tr('toolOn') : tr('toolOff');
		$('toolState').classList.toggle('ok-text', !!S.toolGranted);
		$('enableTool').classList.toggle('hide', !!S.toolGranted);
		$('footPort').textContent = String(c.port);
	}

	// ───── 消息 ─────
	window.addEventListener('message', e => {
		const m = e.data || {};
		switch (m.type) {
			case 'state':
				S = m.state;
				render();
				break;
			case 'logs':
				logLines = (m.lines || []).slice();
				renderLog();
				break;
			case 'log':
				logLines.push(m.line);
				if (logLines.length > 1500) {
					logLines.splice(0, 500);
				}
				renderLog();
				if (tab !== 'log' && classify(m.line) === 'err' && !NOISE.test(m.line)) {
					$('logDot').classList.remove('hide');
				}
				break;
			case 'toast':
				toast(m.text, m.level);
				break;
			case 'busy':
				busy(m.id, m.on, m.text);
				break;
			case 'setupMsg':
				$('setupMsg').textContent = m.text;
				$('setupMsg').className = 'setupmsg' + (m.level === 'error' ? ' err' : '');
				break;
			case 'zones': {
				const sel = $('zone');
				const cur = zoneName() || (S && S.named && S.named.zoneName) || '';
				sel.textContent = '';
				for (const z of m.zones || []) {
					const o = document.createElement('option');
					o.value = z.id;
					o.textContent = z.name;
					o.dataset.name = z.name;
					sel.appendChild(o);
				}
				const match = cur && Array.from(sel.options).find(o => o.dataset.name === cur || o.value === cur);
				if (match) {
					sel.value = match.value;
				}
				if (S && S.named && S.named.zoneName) {
					const sub = S.named.hostname.slice(0, -(S.named.zoneName.length + 1));
					if (sub) {
						$('sub').value = sub;
					}
				}
				renderSteps();
				break;
			}
			default:
				break;
		}
	});

	// ───── 事件 ─────
	const on = (id, fn) => $(id).addEventListener('click', fn);
	on('start', () => send('start'));
	on('stop', () => send('stop'));
	on('restart', () => send('restart'));
	on('copy', () => send('copy'));
	on('phone', () => send('phoneSettings'));
	on('importKey', () => send('importKey'));
	on('pasteKey', () => send('pasteKey'));
	on('clearKey', () => send('clearKey'));
	on('loadZones', () => send('loadZones'));
	on('setup', () => {
		send('setup', { zoneId: $('zone').value, zoneName: zoneName(), sub: $('sub').value.trim(), autoStart: $('setupAuto').checked });
	});
	on('teardown', () => send('teardown'));
	on('install', () => send('install'));
	on('enableTool', () => send('enableTool'));
	on('clearLog', () => {
		logLines = [];
		renderLog();
	});
	on('showOut', () => send('showLog'));
	$('sub').addEventListener('input', renderSteps);
	$('zone').addEventListener('change', renderSteps);
	$('onlyKey').addEventListener('change', () => {
		renderLog();
		persist();
	});
	for (const b of document.querySelectorAll('.tab')) {
		b.addEventListener('click', () => setTab(b.dataset.tab));
	}
	for (const seg of document.querySelectorAll('.seg')) {
		for (const b of seg.querySelectorAll('button')) {
			b.addEventListener('click', () => {
				for (const x of seg.querySelectorAll('button')) {
					x.classList.toggle('on', x === b);
				}
				send('setConfig', { key: seg.dataset.key, value: b.dataset.v });
			});
		}
	}
	for (const id of ['autoStart', 'autoRestart', 'copyOnReady']) {
		$(id).addEventListener('change', () => send('setConfig', { key: id, value: $(id).checked }));
	}
	$('port').addEventListener('change', () => {
		const n = Number($('port').value);
		if (n >= 1024 && n <= 65535) {
			send('setConfig', { key: 'localPort', value: n });
		} else {
			toast(tr('portInvalid'), 'error');
		}
	});

	if (saved.onlyKey === false) {
		$('onlyKey').checked = false;
	}
	setTab(tab);
	setInterval(() => {
		if (S) {
			renderUptime();
		}
	}, 1000);
	send('ready');
}());
