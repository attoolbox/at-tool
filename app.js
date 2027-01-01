'use strict';

/* =========================================================
 * AT 工具箱 — 自用版
 * 功能对齐 atmaster.netlify.app（中兴微 / ASR / 展锐），
 * 并增加：持续读取串口、波特率可选、原始响应缓冲解析、
 *        自定义指令按钮（本地保存）、交互日志。
 * ========================================================= */

/* ---------------- DOM 小工具 ---------------- */
function el(tag, attrs, children) {
  var e = document.createElement(tag);
  if (attrs) {
    Object.keys(attrs).forEach(function (k) {
      var v = attrs[k];
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = v;
      else if (k === 'value') e.value = v;
      else if (k === 'checked') e.checked = v;
      else if (k === 'onclick') e.addEventListener('click', v);
      else if (k === 'oninput') e.addEventListener('input', v);
      else if (k === 'onchange') e.addEventListener('change', v);
      else if (v === true) e.setAttribute(k, '');
      else if (v === false || v == null) { /* 跳过 */ }
      else e.setAttribute(k, v);
    });
  }
  (children || []).forEach(function (c) {
    if (c == null) return;
    e.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
  });
  return e;
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

/* localStorage 安全封装（file:// 打开时可能不可用） */
function lsGet(key, dflt) {
  try {
    var v = localStorage.getItem(key);
    return v == null ? dflt : v;
  } catch (e) { return dflt; }
}
function lsSet(key, val) {
  try { localStorage.setItem(key, val); } catch (e) { /* ignore */ }
}

/* ---------------- 日志 ---------------- */
var logEl = el('textarea', { class: 'log', readonly: true, spellcheck: 'false' });

function logLine(prefix, text) {
  var ts = new Date().toTimeString().slice(0, 8);
  var body = String(text).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  logEl.value += '[' + ts + '] ' + prefix + body + '\n';
  if (logEl.value.length > 300000) logEl.value = logEl.value.slice(-150000);
  logEl.scrollTop = logEl.scrollHeight;
}
function logInfo(t) { logLine('· ', t); }
function logTx(t) { logLine('→ ', t); }
function logRx(t) { logLine('← ', t); }

/* ---------------- 串口 ---------------- */
var serial = {
  port: null,
  writer: null,
  reader: null,
  running: false,
  isOpen: function () { return !!(this.port && this.port.readable); },

  toggle: async function (baud) {
    if (!('serial' in navigator)) {
      alert('该浏览器不支持 Web Serial。请使用 Chrome / Edge 等 Chromium 内核桌面浏览器，并通过 https 或 localhost 打开本页。');
      return;
    }
    if (this.isOpen()) { await this.close(); refreshPortBar(); return; }
    try {
      this.port = await navigator.serial.requestPort();
      await this.port.open({ baudRate: baud, dataBits: 8, stopBits: 1, parity: 'none', flowControl: 'none' });
      this.writer = this.port.writable.getWriter();
      this.running = true;
      logInfo('已打开端口，波特率 ' + baud);
      this.loop();
      setTimeout(function () { if (autoRead) { try { autoRead(); } catch (e) {} } }, 300);
    } catch (e) {
      var msg = (e && e.message) || String(e);
      if (!/No port selected by the user/i.test(msg)) alert(msg);
      logInfo('打开端口失败：' + msg);
    }
    refreshPortBar();
  },

  loop: async function () {
    while (this.running && this.port && this.port.readable) {
      var reader = this.port.readable.getReader();
      this.reader = reader;
      try {
        while (true) {
          var r = await reader.read();
          if (r.done) break;
          if (r.value && r.value.length) onSerialData(new TextDecoder().decode(r.value));
        }
      } catch (e) {
        if (this.running) logInfo('读取中断：' + ((e && e.message) || e));
      } finally {
        try { reader.releaseLock(); } catch (e) { /* ignore */ }
      }
      if (!this.running) break;
      await sleep(50);
    }
  },

  write: async function (text) {
    if (!text) return;
    if (!this.port || !this.writer) { logInfo('端口未打开，请先点“选择端口”'); return; }
    logTx(text);
    try {
      await this.writer.write(new TextEncoder().encode(text + '\r\n'));
    } catch (e) {
      logInfo('发送失败：' + ((e && e.message) || e));
    }
  },

  close: async function () {
    this.running = false;
    try { if (this.reader) await this.reader.cancel(); } catch (e) { /* ignore */ }
    try { if (this.writer) this.writer.releaseLock(); } catch (e) { /* ignore */ }
    try { if (this.port) await this.port.close(); } catch (e) { /* ignore */ }
    this.port = null; this.writer = null; this.reader = null;
    logInfo('端口已关闭');
    refreshPortBar();
  }
};

/* ---------------- 收数据的分发 ---------------- */
var activeHandler = null;   // 当前页面的解析函数
var autoRead = null;        // 打开端口后自动读取序列（与原站一致：开端口即读）
var rxBuf = '';             // 回滚缓冲，避免分包截断

function onSerialData(text) {
  logRx(text);
  rxBuf = (rxBuf + text).slice(-8000);
  if (activeHandler) {
    try { activeHandler(rxBuf); } catch (e) { console.error(e); }
  }
}
function resetRxBuf() { rxBuf = ''; }

/* 取缓冲里最后一次匹配，避免旧值覆盖新值 */
function lastMatch(buf, re) {
  var r = new RegExp(re.source, 'g');
  var m, last = null;
  while ((m = r.exec(buf)) !== null) {
    last = m;
    if (m.index === r.lastIndex) r.lastIndex++;
  }
  return last;
}

/* 取缓冲里最后一次匹配的位置，用于判断“裸 IMEI 行”是否比带前缀的更新 */
function lastMatchIdx(buf, re) {
  var r = new RegExp(re.source, 'g'), m, last = null;
  while ((m = r.exec(buf)) !== null) {
    last = { m: m, index: m.index };
    if (m.index === r.lastIndex) r.lastIndex++;
  }
  return last;
}

/* IMEI 兼容两种回法：带前缀 "+CGSN: 869..."，或只回一行裸 15 位数字（前后空行） */
function parseImei(buf, prefixedRe) {
  var p = lastMatchIdx(buf, prefixedRe);
  var b = lastMatchIdx(buf, /(?:^|[\r\n])[ \t]*(\d{15})[ \t]*(?=[\r\n]|$)/);
  if (b && (!p || b.index > p.index)) return b.m[1];
  return p ? p.m[1] : null;
}

/* ---------------- 通用控件 ---------------- */
function mkBtn(label, fn, cls) {
  return el('button', { class: 'btn' + (cls ? ' ' + cls : ''), text: label, onclick: fn });
}
function mkInput(store, key, placeholder, width) {
  var i = el('input', { class: 'input', type: 'text', placeholder: placeholder || '' });
  i.value = store[key] != null ? store[key] : '';
  if (width) i.style.width = width;
  i.addEventListener('input', function () { store[key] = i.value; });
  return i;
}
function setVal(input, v) {
  if (input && document.activeElement !== input) input.value = (v == null ? '' : v);
}
function group(title, children) {
  return el('div', { class: 'group' }, [el('div', { class: 'gtitle', text: title })].concat(children || []));
}
function row(children) { return el('div', { class: 'row' }, children); }
function lbl(t) { return el('label', { class: 'lbl', text: t }); }

/* 端口工具条 */
var portBtnRef = null;
var baudRef = null;

function portBar() {
  baudRef = el('select', { class: 'select' }, ['9600', '19200', '38400', '57600', '115200', '921600'].map(function (b) {
    return el('option', { value: b, text: b });
  }));
  baudRef.value = lsGet('at-tool.baud', '9600');
  baudRef.addEventListener('change', function () { lsSet('at-tool.baud', baudRef.value); });

  portBtnRef = mkBtn('选择端口（未开启）', function () { serial.toggle(+baudRef.value); });

  var bar = el('div', { class: 'portbar' }, [
    portBtnRef,
    lbl('波特率'), baudRef,
    mkBtn('关闭端口', function () { serial.close(); }),
    el('span', { class: 'spacer' }),
    el('span', { class: 'tip', text: '串口请选 AT 端口' })
  ]);
  refreshPortBar();
  return bar;
}
function refreshPortBar() {
  if (!portBtnRef) return;
  var open = serial.isOpen();
  portBtnRef.textContent = '选择端口（' + (open ? '已开启' : '未开启') + '）';
  portBtnRef.className = 'btn' + (open ? ' primary' : '');
}

function logPanel() {
  return el('div', { class: 'logpanel' }, [
    el('div', { class: 'gtitle', text: '交互日志' }),
    logEl,
    row([
      mkBtn('清理日志', function () { logEl.value = ''; resetRxBuf(); }),
      mkBtn('复制日志', function () { logEl.select(); document.execCommand('copy'); })
    ])
  ]);
}

/* 打开设备网页接口（https 页面无法 fetch http，只能开新标签） */
function openUrl(u) {
  logInfo('打开 ' + u);
  window.open(u, '_blank');
}

/* ---------------- 状态 ---------------- */
var state = {
  zc: { ip: '192.168.0.1', imei: '', mac: '', mac2: '', bands: [], checked: [], arfcn: '', pci: '', lock: false, iccid: '', qos: '' },
  asr: { imei: '', sn: '', mac: '', bands: [1, 3, 5, 8, 38, 39, 40, 41], checked: [], bandStr: '', iccid: '', qos: '' },
  sprd: { imei1: '', imei2: '', bands: [1, 3, 5, 8, 38, 39, 40, 41], checked: [], bandStr: '', slot: 1, iccid: '', qos: '' },
  tool: { list: [] }
};
var ui = {};   // 各页面 DOM 引用

/* ---------------- 频段工具 ---------------- */
function bandsFromBytes(str) {
  var out = [];
  String(str).split(',').forEach(function (v, idx) {
    var n = parseInt(v, 10);
    if (!isFinite(n)) return;
    for (var r = 0; r < 8; r++) if ((n >> r) & 1) out.push(idx * 8 + r + 1);
  });
  return out;
}
function bandBox(bands, checked, hint) {
  var box = el('div', { class: 'bands' });
  if (!bands || !bands.length) {
    box.appendChild(el('span', { class: 'tip', text: hint || '先读取频段' }));
    return box;
  }
  bands.forEach(function (b) {
    var cb = el('input', { type: 'checkbox' });
    cb.checked = checked.indexOf(b) >= 0;
    cb.addEventListener('change', function () {
      var i = checked.indexOf(b);
      if (cb.checked) { if (i < 0) checked.push(b); }
      else if (i >= 0) checked.splice(i, 1);
    });
    box.appendChild(el('label', { class: 'band' }, [cb, el('span', { text: 'B' + b })]));
  });
  return box;
}
function refreshBandBox(container, bands, checked, hint) {
  if (!container) return;
  container.textContent = '';
  container.appendChild(bandBox(bands, checked, hint));
}

var ZC_ICCID_SEQ = ['AT+ICCID', 'AT+ZICCID?', 'AT+CCID', 'AT+CRSM=176,12258,0,0,10'];
var SPRD_ICCID_SEQ = ['AT+ICCID', 'AT+SPICCID?', 'AT+CCID', 'AT+CRSM=176,12258,0,0,10'];

/* =========================================================
 * 一、中兴微
 * ========================================================= */
function viewZc() {
  var s = state.zc;
  var r = {};

  r.ip = mkInput(s, 'ip');
  r.imei = mkInput(s, 'imei', '如 869123456789012（15位）');
  r.imei.addEventListener('input', function () { s.imeiUser = r.imei.value; s.imeiHold = true; });
  r.mac = mkInput(s, 'mac', '如 001122334455');
  r.mac.addEventListener('input', function () { s.macUser = r.mac.value; s.macHold = true; });
  r.mac2 = mkInput(s, 'mac2', '如 001122334456');
  r.mac2.addEventListener('input', function () { s.mac2User = r.mac2.value; s.mac2Hold = true; });
  r.arfcn = mkInput(s, 'arfcn', '频点', '150px');
  r.pci = mkInput(s, 'pci', '小区', '110px');
  r.lock = el('input', { type: 'checkbox' });
  r.lock.checked = !!s.lock;
  r.lock.addEventListener('change', function () { s.lock = r.lock.checked; });
  r.bandBox = el('div', { class: 'bands' }, [el('span', { class: 'tip', text: '先点“读取频段”获取设备支持的频段' })]);
  r.dataW = el('input', { class: 'input wide', type: 'text', placeholder: '发送自定义 AT 指令' });
  r.iccid = el('input', { class: 'input wide', type: 'text', readonly: true, placeholder: '点右侧查询' });
  r.rate = el('input', { class: 'input wide', type: 'text', readonly: true, placeholder: '点右侧查询' });
  r.qosRaw = el('input', { class: 'input wide', type: 'text', readonly: true, placeholder: 'QoS 原始回包' });
  r.slot = el('select', { class: 'input' }, [
    el('option', { value: '', text: '当前卡（自动）' }),
    el('option', { value: '0', text: '内置卡' }),
    el('option', { value: '1', text: '外置卡' })
  ]);
  r.slot.addEventListener('change', function () { s.slotSel = r.slot.value; });

  var wrap = el('div', { class: 'view' });
  var ctrl = el('div', { class: 'controls' }, [portBar(),
    group('设备网页接口（浏览器需在设备同一局域网）', [
      row([lbl('ip:'), r.ip,
        mkBtn('开启adb', function () { openUrl('http://' + s.ip + '/goform/goform_set_cmd_process?goformId=SET_DEVICE_MODE&debug_enable=1'); }),
        mkBtn('关闭adb', function () { openUrl('http://' + s.ip + '/goform/goform_set_cmd_process?goformId=SET_DEVICE_MODE&debug_enable=0'); }),
        mkBtn('开启adb2', function () { openUrl('http://' + s.ip + '/reqproc/proc_post?goformId=SET_DEVICE_MODE&debug_enable=1'); }),
        mkBtn('关闭adb2', function () { openUrl('http://' + s.ip + '/reqproc/proc_post?goformId=SET_DEVICE_MODE&debug_enable=0'); }),
        mkBtn('重启', function () { openUrl('http://' + s.ip + '/goform/goform_set_cmd_process?goformId=REBOOT_DEVICE'); }),
        mkBtn('重启2', function () { openUrl('http://' + s.ip + '/reqproc/proc_post?isTest=false&goformId=REBOOT_DEVICE'); })
      ]),
      el('div', { class: 'tip', text: '注：站点是 https，浏览器不允许 fetch 到 http 设备，所以这些按钮开新标签页执行。' })
    ]),
    group('工厂模式', [
      row([
        mkBtn('工厂模式', function () { serial.write('AT+ZMODE=1'); }),
        mkBtn('退出工厂模式', function () { serial.write('AT+ZMODE=0'); })
      ])
    ]),
    group('IMEI', [
      row([
        lbl('IMEI:'), r.imei,
        mkBtn('读取', function () { s.imeiHold = false; serial.write('AT+CGSN'); }),
        mkBtn('写入', function () { serial.write('AT+MODIMEI=' + zcImeiShown()); }, 'danger')
      ])
    ]),
    group('无线 MAC', [
      row([
        lbl('MAC:'), r.mac,
        mkBtn('读取', function () { s.macHold = false; serial.write('AT+MAC?'); }),
        mkBtn('写入', function () { serial.write('AT+MAC=' + zcMacShown()); }, 'danger')
      ])
    ]),
    group('有线 MAC', [
      row([
        lbl('MAC2:'), r.mac2,
        mkBtn('读取', function () { s.mac2Hold = false; serial.write('AT+MAC2?'); }),
        mkBtn('写入', function () { serial.write('AT+MAC2=' + zcMac2Shown()); }, 'danger')
      ])
    ]),
    group('LTE 频段锁定', [
      r.bandBox,
      row([
        mkBtn('读取频段', function () { zcGetBand(); }),
        mkBtn('读取当前锁定', function () { serial.write('AT+ZLTEBAND?'); }),
        mkBtn('锁定频段', function () { zcSubmitBand(); }, 'primary'),
        mkBtn('刷新全部', function () { zcReadAll(); })
      ])
    ]),
    group('小区锁定', [
      row([lbl('频点:'), r.arfcn, lbl('小区:'), r.pci, r.lock, lbl('锁定')]),
      row([
        mkBtn('读取', function () { serial.write('AT+ZLC?'); }),
        mkBtn('写入', function () {
          serial.write('AT+ZLC=' + (s.lock ? 1 : 0) + ',' + (s.arfcn || '') + ',' + (s.pci || ''));
        }, 'danger')
      ]),
      el('div', { class: 'tip', text: '显示的是之前写入锁定小区的值，不代表当前实际接入小区。' })
    ]),
    group('SIM 卡 / 签约速率', [
      row([lbl('卡位:'), r.slot, mkBtn('查询当前卡位', function () { s.slotCur = ''; serial.write('AT+ZUSIM?'); })]),
      row([lbl('ICCID:'), r.iccid, mkBtn('查询 ICCID', function () { zcQueryIccid(); })]),
      row([lbl('签约速率:'), r.rate, mkBtn('查签约速率', function () { serial.write('AT+CGEQOSRDP=1'); }, 'primary')]),
      row([lbl('原始串:'), r.qosRaw]),
      el('div', { class: 'tip', text: 'ICCID 依次试 AT+ICCID / AT+ZICCID? / AT+CCID / AT+CRSM 读 EF_ICCID，哪条回值就用哪条。签约速率取 +CGEQOSRDP 的上下行 AMBR（kbps→Mbps），运营商没下发显示 0。' })
    ]),
    group('其它', [
      row([
        mkBtn('重启网络', function () { zcResetNet(); }, 'primary')
      ]),
      el('div', { class: 'tip', text: '重启网络：AT+CFUN=4 关射频，5 秒后 AT+CFUN=1 恢复（与原站一致）。' })
    ]),
    group('自定义指令', [
      row([r.dataW, mkBtn('发送', function () { serial.write(r.dataW.value.trim()); }, 'primary')])
    ])
  ]);

  ui.zc = r;
  wrap.appendChild(ctrl);
  wrap.appendChild(logPanel());
  activeHandler = zcParse;
  autoRead = zcReadAll;
  resetRxBuf();
  zcRefresh();
  return wrap;
}

/* 手填值优先：输入框显示手填值，不被设备回读覆盖；点“读取”才显示设备值 */
function zcMacShown() {
  var s = state.zc;
  return String((s.macHold ? s.macUser : (s.macDev || s.macUser || s.mac)) || '').trim();
}

function zcMac2Shown() {
  var s = state.zc;
  return String((s.mac2Hold ? s.mac2User : (s.mac2Dev || s.mac2User || s.mac2)) || '').trim();
}

function zcImeiShown() {
  var s = state.zc;
  return String((s.imeiHold ? s.imeiUser : (s.imeiDev || s.imeiUser)) || '').trim();
}

/* 卡位下拉：把当前正在使用的那张标出来 */
function refreshSlotOptions(r, s) {
  if (!r || !r.slot) return;
  var names = { '': '当前卡（自动）', '0': '内置卡', '1': '外置卡' };
  ['', '0', '1'].forEach(function (v, i) {
    var o = r.slot.options[i];
    if (!o) return;
    var t = names[v];
    if (s.slotCur !== '' && s.slotCur !== undefined && v === s.slotCur) t += '（当前使用）';
    if (o.text !== t) o.text = t;
  });
  if (document.activeElement !== r.slot && r.slot.value !== (s.slotSel || '')) r.slot.value = s.slotSel || '';
}

function zcRefresh() {
  var r = ui.zc, s = state.zc;
  if (!r) return;
  setVal(r.imei, zcImeiShown());
  setVal(r.mac, zcMacShown());
  setVal(r.mac2, zcMac2Shown());
  setVal(r.arfcn, s.arfcn);
  setVal(r.pci, s.pci);
  setVal(r.iccid, s.iccid);
  setVal(r.qosRaw, s.qos);
  setVal(r.rate, fmtQosRate(s.qos));
  refreshSlotOptions(r, s);
  if (document.activeElement !== r.lock) r.lock.checked = !!s.lock;
  refreshBandBox(r.bandBox, s.bands, s.checked, '先点“读取频段”获取设备支持的频段');
}

function zcParse(buf) {
  var s = state.zc, m, changed = false;

  m = lastMatch(buf, /ZLTEAMTBAND:\s*([0-9,\s]+)/);
  if (m) { var list = bandsFromBytes(m[1]); if (list.length) { s.bands = list; changed = true; } }

  m = lastMatch(buf, /\+ZLTEBAND:\s*([0-9,\s]+)/);
  if (m) {
    var locked = bandsFromBytes(m[1]);
    s.checked = s.bands.length ? locked.filter(function (b) { return s.bands.indexOf(b) >= 0; }) : locked;
    changed = true;
  }

  var im = parseImei(buf, /\+CGSN:\s*(\d{10,20})/);
  if (im) { s.imeiDev = im; if (!s.imeiHold) { s.imei = im; } changed = true; }
  m = lastMatch(buf, /\+MAC2:\s*([0-9A-Za-z]+)/);
  if (m) { s.mac2Dev = m[1]; if (!s.mac2Hold) s.mac2 = m[1]; changed = true; }
  m = lastMatch(buf, /\+MAC:\s*([0-9A-Za-z]+)/);
  if (m) { s.macDev = m[1]; if (!s.macHold) s.mac = m[1]; changed = true; }

  m = lastMatch(buf, /\+ZUSIM:\s*([0-9])/);
  if (m) { s.slotCur = m[1]; changed = true; }
  var icZc = parseIccid(buf); if (icZc) { s.iccid = icZc; changed = true; }
  var qZc = parseQosRaw(buf); if (qZc) { s.qos = qZc; changed = true; }

  m = lastMatch(buf, /\+ZLC:\s*([0-9,\s]*)/);
  if (m) {
    var p = m[1].split(',');
    s.lock = String(p[0]).trim() === '1';
    s.arfcn = (p[1] || '').trim();
    s.pci = (p[2] || '').trim();
    changed = true;
  }

  if (changed) zcRefresh();
}

function zcSubmitBand() {
  var s = state.zc;
  if (!s.bands.length) { logInfo('还没有读到支持频段，请先点“读取频段”'); return; }
  var bytes = [];
  for (var g = 0; g < 8; g++) {
    var v = 0;
    for (var b = 0; b < 8; b++) {
      if (s.checked.indexOf(g * 8 + b + 1) >= 0) v |= (1 << b);
    }
    bytes.push(v);
  }
  serial.write('AT+ZLTEBAND=' + bytes.join(','));
}

async function zcGetBand() {
  await serial.write('AT+ZLTEAMTBAND?');
  await sleep(300);
  await serial.write('AT+ZLTEBAND?');
}

async function zcQueryIccid() {
  var s = state.zc;
  if (s.slotCur === '' || s.slotCur === undefined) {
    await serial.write('AT+ZUSIM?'); await sleep(600);
    if (s.slotCur === '' || s.slotCur === undefined) {
      logInfo('本机不支持 AT+ZUSIM?（没回 +ZUSIM），查不到卡位、也读不了非当前卡；下面读到的是设备当前在用那张卡的 ICCID');
    }
  }
  if (s.slotSel && s.slotCur !== '' && s.slotCur !== undefined && s.slotSel !== s.slotCur) {
    logInfo('选的是' + (s.slotSel === '1' ? '外置卡' : '内置卡') + '，但设备当前用的是' + (s.slotCur === '1' ? '外置卡' : '内置卡')
      + '；AT 只能读当前卡的 ICCID，读另一张需要切卡或到设备网页看（本工具不会动你的卡）');
    return;
  }
  await iccidLadder(ZC_ICCID_SEQ, function () { return state.zc.iccid; }, function () {
    state.zc.iccid = ''; if (ui.zc) ui.zc.iccid.value = '';
  });
}

async function zcResetNet() {
  logInfo('重启网络：AT+CFUN=4，5 秒后 AT+CFUN=1');
  await serial.write('AT+CFUN=4');
  await sleep(5000);
  await serial.write('AT+CFUN=1');
}

async function zcReadAll() {
  var seq = ['AT+CGSN', 'AT+MAC?', 'AT+MAC2?', 'AT+ZUSIM?', 'AT+ZLTEAMTBAND?', 'AT+ZLTEBAND?', 'AT+ZLC?'];
  for (var i = 0; i < seq.length; i++) { await serial.write(seq[i]); await sleep(400); }
}

/* =========================================================
 * 二、ASR
 * ========================================================= */
function viewAsr() {
  var s = state.asr;
  var r = {};
  r.imei = mkInput(s, 'imei', '如 869123456789012（15位）');
  r.imei.addEventListener('input', function () { s.imeiUser = r.imei.value; s.imeiHold = true; });
  r.sn = mkInput(s, 'sn', 'SN（仅部分设备有，如 1234567890AB）');
  r.sn.addEventListener('input', function () { s.snUser = r.sn.value; s.snHold = true; });
  r.mac = mkInput(s, 'mac', '如 001122334455');
  r.mac.addEventListener('input', function () { s.macUser = r.mac.value; s.macHold = true; });
  r.bandStr = mkInput(s, 'bandStr', '原始频段串', '100%');
  r.bandBox = el('div', { class: 'bands' }, [el('span', { class: 'tip', text: '先点“读取频段”' })]);
  r.dataW = el('input', { class: 'input wide', type: 'text', placeholder: '发送自定义 AT 指令' });
  r.iccid = el('input', { class: 'input wide', type: 'text', readonly: true, placeholder: '点右侧查询' });
  r.rate = el('input', { class: 'input wide', type: 'text', readonly: true, placeholder: '点右侧查询' });
  r.qosRaw = el('input', { class: 'input wide', type: 'text', readonly: true, placeholder: 'QoS 原始回包' });

  var wrap = el('div', { class: 'view' });
  var ctrl = el('div', { class: 'controls' }, [portBar(),
    group('工厂模式 / Flash 写保护（写号前必须先做）', [
      row([
        mkBtn('工厂模式', function () { serial.write('AT*PROD=1'); }),
        mkBtn('退出工厂模式', function () { serial.write('AT*PROD=0'); }),
        mkBtn('查询工厂模式', function () { serial.write('AT*PROD?'); }),
        mkBtn('刷新全部', function () { asrReadAll(); })
      ]),
      row([
        mkBtn('关闭写保护', function () { serial.write('AT+FLASHBP=1'); }, 'primary'),
        mkBtn('开启写保护', function () { serial.write('AT+FLASHBP=0'); })
      ]),
      el('div', { class: 'tip', text: '写号顺序：工厂模式 → 关闭写保护 → 读/删/写入 IMEI·SN·MAC → 开启写保护 → 退出工厂模式 → 重启' })
    ]),
    group('IMEI', [
      row([
        lbl('IMEI:'), r.imei,
        mkBtn('读取', function () { s.imeiHold = false; asrReadImei(); }),
        mkBtn('删除', function () { serial.write('AT*MRD_IMEI=D'); }, 'danger'),
        mkBtn('写入', function () { serial.write('AT*MRD_IMEI=W,0,01JAN1970,' + asrImeiShown()); }, 'danger')
      ])
    ]),
    group('SN', [
      row([
        lbl('SN:'), r.sn,
        mkBtn('读取', function () { s.snHold = false; serial.write('AT*MRD_SN?'); }),
        mkBtn('删除', function () { serial.write('AT*MRD_SN=D'); }, 'danger'),
        mkBtn('写入', function () { serial.write('AT*MRD_SN=W,0,01JAN1970,' + asrSnShown()); }, 'danger')
      ])
    ]),
    group('WIFI MAC', [
      row([
        lbl('MAC:'), r.mac,
        mkBtn('读取', function () { s.macHold = false; serial.write('AT*MRD_WIFIID?'); }),
        mkBtn('删除', function () { serial.write('AT*MRD_WIFIID=D'); }, 'danger'),
        mkBtn('写入', function () { serial.write('AT*MRD_WIFIID=W,0,01JAN1970,' + asrMacShown()); }, 'danger')
      ])
    ]),
    group('SIM 卡 / 签约速率', [
      row([lbl('ICCID:'), r.iccid, mkBtn('查询 ICCID', function () { asrQueryIccid(); })]),
      row([lbl('签约速率:'), r.rate, mkBtn('查签约速率', function () { asrQueryRate(); }, 'primary')]),
      row([lbl('原始串:'), r.qosRaw]),
      el('div', { class: 'tip', text: 'ICCID：先发 AT+ICCID，设备不支持时自动补发 AT+CRSM 读 EF_ICCID。签约速率：AT+CGEQOSRDP=1 的 AMBR（kbps 换算 Mbps），运营商没下发就显示 0。' })
    ]),
    group('切卡 / 重启', [
      row([
        mkBtn('切到卡1', function () { serial.write('AT+SWSIM=0'); }),
        mkBtn('切到卡2', function () { serial.write('AT+SWSIM=1'); }),
        mkBtn('重启', function () { serial.write('AT+RESET'); }, 'danger')
      ])
    ]),
    group('LTE 频段锁定', [
      r.bandBox,
      row([lbl('原始串:'), r.bandStr]),
      row([
        mkBtn('读取频段', function () { serial.write('AT*BAND?'); }),
        mkBtn('锁定频段', function () { asrSubmitBand(); }, 'primary')
      ]),
      el('div', { class: 'tip', text: '显示的频段不一定都支持，能成功锁定才算支持。锁定失败时可直接改上面“原始串”后重试。' })
    ]),
    group('自定义指令', [
      row([r.dataW, mkBtn('发送', function () { serial.write(r.dataW.value.trim()); }, 'primary')])
    ])
  ]);

  ui.asr = r;
  wrap.appendChild(ctrl);
  wrap.appendChild(logPanel());
  activeHandler = asrParse;
  autoRead = asrReadAll;
  resetRxBuf();
  return wrap;
}

function asrParse(buf) {
  var s = state.asr, m, changed = false;

  m = lastMatch(buf, /\*BAND:\s*([0-9,\s]+)/);
  if (m) {
    s.bandStr = m[1].trim();
    var v = s.bandStr.split(',');
    var hi = parseInt(v[3], 10) || 0;
    var lo = parseInt(v[4], 10) || 0;
    var list = [];
    for (var i = 0; i < 8; i++) {
      if ((hi >> i) & 1) {
        if (i === 5) list.push(38);
        else if (i === 6) list.push(39);
        else if (i === 7) list.push(40);
        else if (i === 8) list.push(41);
      }
    }
    for (var j = 0; j < 20; j++) {
      if ((lo >> j) & 1 && [1, 3, 5, 8].indexOf(j + 1) >= 0) list.push(j + 1);
    }
    s.checked = list;
    changed = true;
  }

  var im = parseImei(buf, /(?:\+CGSN|\*MRD_IMEI):\s*(\d{10,20})/);
  if (im) { s.imeiDev = im; if (!s.imeiHold) s.imei = im; changed = true; }
  m = lastMatch(buf, /\*MRD_SN:\s*([0-9A-Za-z]+)/);
  if (m) { s.snDev = m[1]; if (!s.snHold) s.sn = m[1]; changed = true; }
  m = lastMatch(buf, /\*MRD_WIFIID:\s*([0-9A-Fa-f:]+)/);
  if (m) { s.macDev = m[1].replace(/:/g, ''); if (!s.macHold) s.mac = m[1].replace(/:/g, ''); changed = true; }

  m = lastMatch(buf, /\+ICCID:\s*([0-9A-Fa-f]+)/); if (m) { s.iccid = m[1].replace(/[Ff]/g, ''); changed = true; }
  m = lastMatch(buf, /\+CRSM:\s*\d+,\d+,\s*"([0-9A-Fa-f]+)"/);
  if (m) { var ic = bcdToIccid(m[1]); if (ic.length >= 18) { s.iccid = ic; changed = true; } }

  m = lastMatch(buf, /\+CGEQOSRDP:\s*([0-9,\s]+)/); if (m) { s.qos = m[1].trim().replace(/\s+/g, ''); changed = true; }

  if (changed) {
    var r = ui.asr;
    if (r) {
      setVal(r.imei, asrImeiShown());
      setVal(r.iccid, s.iccid);
      setVal(r.qosRaw, s.qos);
      setVal(r.rate, fmtQosRate(s.qos));
      setVal(r.sn, asrSnShown());
      setVal(r.mac, asrMacShown());
      setVal(r.bandStr, s.bandStr);
      refreshBandBox(r.bandBox, s.bands, s.checked, '先点“读取频段”');
    }
  }
}

function asrSubmitBand() {
  var s = state.asr;
  var hi = 0, lo = 0;
  s.checked.forEach(function (b) {
    if (b >= 38 && b <= 41) hi += Math.pow(2, b - 33);
    else if (b >= 1 && b <= 20) lo += Math.pow(2, b - 1);
  });
  var parts = (s.bandStr || '').split(',');
  if (parts.length < 5) { logInfo('还没有原始频段串，请先点“读取频段”'); return; }
  parts[3] = String(hi);
  parts[4] = String(lo);
  serial.write('AT*BAND=' + parts.join(','));
}

/* EF_ICCID 是 BCD，按字节高低半字节互换还原数字 */
function bcdToIccid(hex) {
  hex = (hex || '').replace(/[^0-9A-Fa-f]/g, '');
  var out = '';
  for (var i = 0; i + 1 < hex.length; i += 2) {
    out += hex[i + 1] + hex[i];
  }
  return out.replace(/[Ff]+$/, '');   // 只去掉末尾的 F 填充，ICCID 中间的 F 是有效位
}

/* +CGEQOSRDP 末尾两个字段是下行/上行 AMBR（kbps） */
function fmtQosRate(raw) {
  if (!raw) return '';
  // 回包形如：+CGEQOSRDP: 1,9,"","","524200,104000"  —— AMBR 在最后一组引号里（下行,上行，单位 kbps）
  var q = raw.match(/"\s*(\d+)\s*,\s*(\d+)\s*"\s*$/);
  if (!q) q = raw.match(/(\d+)\s*,\s*(\d+)\s*$/);
  if (!q) return '';
  var dl = parseInt(q[1], 10), ul = parseInt(q[2], 10);
  function m(k) { if (!isFinite(k) || k <= 0) return '0'; return (k / 1000).toFixed(1); }
  return '下行 ' + m(dl) + ' Mbps / 上行 ' + m(ul) + ' Mbps';
}

var ASR_ICCID_SEQ = ['AT+ICCID', 'AT+CCID', 'AT+CRSM=176,12258,0,0,10'];

async function asrQueryIccid() {
  await iccidLadder(ASR_ICCID_SEQ, function () { return state.asr.iccid; }, function () {
    state.asr.iccid = ''; if (ui.asr) ui.asr.iccid.value = '';
  });
}

async function asrQueryRate() {
  await serial.write('AT+CGEQOSRDP=1');
}

/* ICCID 通用解析：+ICCID / +CCID / +ZICCID，或 +CRSM 里 BCD 还原 */
function parseIccid(buf) {
  var m = lastMatch(buf, /\+(?:ICCID|CCID|ZICCID):\s*([0-9A-Fa-f]+)/);
  if (m) {
    var raw = m[1].replace(/[Ff]+$/, '');   // 只去末尾 F 填充，中间 F 保留
    if (raw.length >= 18) return raw;
  }
  m = lastMatch(buf, /\+CRSM:\s*\d+,\d+,\s*"([0-9A-Fa-f]+)"/);
  if (m) { var ic = bcdToIccid(m[1]); if (ic.length >= 18) return ic; }
  return null;
}

/* ICCID 阶梯查询：逐条试，拿到就停 */
async function iccidLadder(seq, getIccid, clear) {
  if (clear) clear();
  for (var i = 0; i < seq.length; i++) {
    await serial.write(seq[i]);
    await sleep(700);
    if (getIccid()) return true;
  }
  logInfo('ICCID 未读到：设备对此组指令都没返回值，可点“自定义指令”手发 AT+CCID 试');
  return false;
}

/* +CGEQOSRDP 原始串 */
function parseQosRaw(buf) {
  var m = lastMatch(buf, /\+(?:CGEQOSRDP|CGQOSRDP):[ \t]*([^\r\n]*)/);
  return m ? m[1].trim() : null;
}

function asrImeiShown() {
  var s = state.asr;
  return String((s.imeiHold ? s.imeiUser : (s.imeiDev || s.imeiUser || s.imei)) || '').trim();
}
function asrSnShown() {
  var s = state.asr;
  return String((s.snHold ? s.snUser : (s.snDev || s.snUser || s.sn)) || '').trim();
}
function asrMacShown() {
  var s = state.asr;
  return String((s.macHold ? s.macUser : (s.macDev || s.macUser || s.mac)) || '').trim();
}

async function asrReadImei() {
  await serial.write('AT*MRD_IMEI?');
  await sleep(300);
  await serial.write('AT+CGSN');
}

async function asrReadAll() {
  var seq = ['AT*MRD_IMEI?', 'AT+CGSN', 'AT*MRD_SN?', 'AT*MRD_WIFIID?', 'AT*BAND?'];
  for (var i = 0; i < seq.length; i++) { await serial.write(seq[i]); await sleep(400); }
}

/* =========================================================
 * 三、展锐
 * ========================================================= */
function viewSprd() {
  var s = state.sprd;
  var r = {};
  r.imei1 = mkInput(s, 'imei1', 'IMEI1（卡1），15位', '170px');
  r.imei1.addEventListener('input', function () { s.imei1User = r.imei1.value; s.imei1Hold = true; });
  r.imei2 = mkInput(s, 'imei2', 'IMEI2（卡2），15位', '170px');
  r.imei2.addEventListener('input', function () { s.imei2User = r.imei2.value; s.imei2Hold = true; });
  r.bandStr = mkInput(s, 'bandStr', '原始频段串', '100%');
  r.bandBox = el('div', { class: 'bands' }, [el('span', { class: 'tip', text: '先点“读取频段”' })]);
  r.dataW = el('input', { class: 'input wide', type: 'text', placeholder: '发送自定义 AT 指令' });
  r.iccid = el('input', { class: 'input wide', type: 'text', readonly: true, placeholder: '点右侧查询' });
  r.rate = el('input', { class: 'input wide', type: 'text', readonly: true, placeholder: '点右侧查询' });
  r.qosRaw = el('input', { class: 'input wide', type: 'text', readonly: true, placeholder: 'QoS 原始回包' });

  var wrap = el('div', { class: 'view' });
  var ctrl = el('div', { class: 'controls' }, [portBar(),
    group('IMEI1（卡1）', [
      row([
        lbl('IMEI1:'), r.imei1,
        mkBtn('读取', function () { s.imei1Hold = false; sprdReadImei(0); }),
        mkBtn('写入', function () { serial.write('AT+SPIMEI =0,"' + sprdImeiShown(1) + '"'); }, 'danger')
      ])
    ]),
    group('IMEI2（卡2）', [
      row([
        lbl('IMEI2:'), r.imei2,
        mkBtn('读取', function () { s.imei2Hold = false; sprdReadImei(1); }),
        mkBtn('写入', function () { serial.write('AT+SPIMEI =1,"' + sprdImeiShown(2) + '"'); }, 'danger')
      ])
    ]),
    group('SIM 卡 / 签约速率', [
      row([lbl('ICCID:'), r.iccid, mkBtn('查询 ICCID', function () { sprdQueryIccid(); })]),
      row([lbl('签约速率:'), r.rate, mkBtn('查签约速率', function () { serial.write('AT+CGEQOSRDP=1'); }, 'primary')]),
      row([lbl('原始串:'), r.qosRaw]),
      el('div', { class: 'tip', text: 'ICCID 依次试 AT+ICCID / AT+SPICCID? / AT+CCID / AT+CRSM 读 EF_ICCID，哪条回值就用哪条。签约速率取 +CGEQOSRDP 的上下行 AMBR（kbps→Mbps）。' })
    ]),
    group('重启', [
      row([mkBtn('重启', function () { serial.write('AT+RESET=1'); }, 'danger')])
    ]),
    group('LTE 频段锁定', [
      r.bandBox,
      row([lbl('原始串:'), r.bandStr]),
      row([
        mkBtn('读取频段', function () { serial.write('AT+SPLBAND=0'); }),
        mkBtn('锁定频段', function () { sprdSubmitBand(); }, 'primary')
      ])
    ]),
    group('自定义指令', [
      row([r.dataW, mkBtn('发送', function () { serial.write(r.dataW.value.trim()); }, 'primary')])
    ])
  ]);

  ui.sprd = r;
  wrap.appendChild(ctrl);
  wrap.appendChild(logPanel());
  activeHandler = sprdParse;
  autoRead = sprdReadAll;
  resetRxBuf();
  return wrap;
}

async function sprdReadAll() {
  await sprdReadImei(0);
  await sleep(800);
  await sprdReadImei(1);
  await sleep(800);
  await serial.write('AT+SPLBAND=0');
}

function sprdImeiShown(slot) {
  var s = state.sprd;
  if (slot === 1) return String((s.imei1Hold ? s.imei1User : (s.imei1Dev || s.imei1User || s.imei1)) || '').trim();
  return String((s.imei2Hold ? s.imei2User : (s.imei2Dev || s.imei2User || s.imei2)) || '').trim();
}

async function sprdQueryIccid() {
  await iccidLadder(SPRD_ICCID_SEQ, function () { return state.sprd.iccid; }, function () {
    state.sprd.iccid = ''; if (ui.sprd) ui.sprd.iccid.value = '';
  });
}

async function sprdReadImei(slot) {
  state.sprd.slot = slot + 1;   // 1 或 2
  await serial.write('AT+SPACTCARD=' + slot);
  await sleep(200);
  await serial.write('AT+SPIMEI?');
}

function sprdParse(buf) {
  var s = state.sprd, m, changed = false;

  m = lastMatch(buf, /\+SPLBAND:\s*([^]*?)(?:OK|ERROR|\r\n\r\n)/);
  if (m) {
    s.bandStr = m[1].trim().replace(/\s+/g, '');
    var v = s.bandStr.split(',');
    var hi = parseInt(v[1], 10) || 0;
    var lo = parseInt(v[3], 10) || 0;
    var list = [];
    for (var i = 0; i < 8; i++) if ((hi >> i) & 1 && i >= 5) list.push(33 + i);
    for (var j = 0; j < 32; j++) if ((lo >> j) & 1) list.push(j + 1);
    s.checked = list.filter(function (b) { return [1, 3, 5, 8, 38, 39, 40, 41].indexOf(b) >= 0; });
    changed = true;
  }

  // IMEI：原版按“长度 15 且上下行都为空行”的特征行识别
  var lines = buf.split('\r\n');
  for (var k = 1; k < lines.length - 1; k++) {
    if (lines[k].length === 15 && /^\d{15}$/.test(lines[k]) &&
        lines[k - 1].trim() === '' && lines[k + 1].trim() === '') {
      if (s.slot === 1) { s.imei1Dev = lines[k]; if (!s.imei1Hold) s.imei1 = lines[k]; }
      else { s.imei2Dev = lines[k]; if (!s.imei2Hold) s.imei2 = lines[k]; }
      changed = true;
    }
  }

  var icSp = parseIccid(buf); if (icSp) { s.iccid = icSp; changed = true; }
  var qSp = parseQosRaw(buf); if (qSp) { s.qos = qSp; changed = true; }

  if (changed) {
    var r = ui.sprd;
    if (r) {
      setVal(r.imei1, sprdImeiShown(1));
      setVal(r.imei2, sprdImeiShown(2));
      setVal(r.bandStr, s.bandStr);
      setVal(r.iccid, s.iccid);
      setVal(r.qosRaw, s.qos);
      setVal(r.rate, fmtQosRate(s.qos));
      refreshBandBox(r.bandBox, s.bands, s.checked, '先点“读取频段”');
    }
  }
}

function sprdSubmitBand() {
  var s = state.sprd;
  var hi = 0, lo = 0;
  s.checked.forEach(function (b) {
    if (b >= 38 && b <= 41) hi += Math.pow(2, b - 33);
    else if (b >= 1 && b <= 20) lo += Math.pow(2, b - 1);
  });
  serial.write('AT+SPLBAND=1,0,' + hi + ',0,' + lo + ',0');
}

/* =========================================================
 * 四、自定义指令（本地保存，随便加按钮）
 * ========================================================= */
var CUSTOM_KEY = 'at-tool.custom';

function loadCustom() {
  try {
    var raw = lsGet(CUSTOM_KEY, '');
    var arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr : [];
  } catch (e) { return []; }
}
function saveCustom(list) {
  lsSet(CUSTOM_KEY, JSON.stringify(list));
}

function viewTool() {
  var s = state.tool;
  s.list = loadCustom();

  var nameIn = el('input', { class: 'input', type: 'text', placeholder: '按钮名称，例如 读取温度' });
  var cmdIn = el('input', { class: 'input', type: 'text', placeholder: 'AT 指令，例如 AT+TEMP?' });
  var listBox = el('div', { class: 'custom-list' });
  var dataW = el('input', { class: 'input wide', type: 'text', placeholder: '临时发送一条 AT 指令' });

  function renderList() {
    listBox.textContent = '';
    if (!s.list.length) {
      listBox.appendChild(el('span', { class: 'tip', text: '还没有自定义按钮，下面填名称和指令后点“添加”。' }));
      return;
    }
    s.list.forEach(function (item, idx) {
      listBox.appendChild(el('div', { class: 'custom-item' }, [
        mkBtn(item.name, function () { serial.write(item.cmd); }),
        el('span', { class: 'cmd', text: item.cmd }),
        mkBtn('删除', function () {
          s.list.splice(idx, 1);
          saveCustom(s.list);
          renderList();
        }, 'danger')
      ]));
    });
  }

  function add() {
    var name = (nameIn.value || '').trim();
    var cmd = (cmdIn.value || '').trim();
    if (!name || !cmd) { alert('名称和指令都要填'); return; }
    s.list.push({ name: name, cmd: cmd });
    saveCustom(s.list);
    nameIn.value = '';
    cmdIn.value = '';
    renderList();
  }

  var wrap = el('div', { class: 'view' });
  var ctrl = el('div', { class: 'controls' }, [portBar(),
    group('我的指令按钮', [listBox]),
    group('添加指令按钮', [
      row([nameIn, cmdIn, mkBtn('添加', add, 'primary')]),
      el('div', { class: 'tip', text: '保存在本浏览器（localStorage），换电脑不会同步。' })
    ]),
    group('临时发送', [
      row([dataW, mkBtn('发送', function () { serial.write(dataW.value.trim()); }, 'primary')])
    ])
  ]);

  wrap.appendChild(ctrl);
  wrap.appendChild(logPanel());
  activeHandler = null;
  autoRead = null;
  resetRxBuf();
  renderList();
  return wrap;
}

/* =========================================================
 * 导航
 * ========================================================= */
var TABS = [
  { id: 'zc', name: '中兴微', render: viewZc },
  { id: 'asr', name: 'ASR', render: viewAsr },
  { id: 'sprd', name: '展锐', render: viewSprd },
  /* “自定义”页已按用户要求去掉 */
];

var viewsEl = document.getElementById('views');
var tabsEl = document.getElementById('tabs');

var currentId = null;

function activate(id) {
  var tab = TABS.filter(function (t) { return t.id === id; })[0] || TABS[0];
  currentId = tab.id;
  viewsEl.textContent = '';
  viewsEl.appendChild(tab.render());
  Array.prototype.forEach.call(tabsEl.children, function (b) {
    b.className = 'tab' + (b.dataset.id === tab.id ? ' active' : '');
  });
  location.hash = '#/' + tab.id;
}

TABS.forEach(function (t) {
  var b = el('button', { class: 'tab', text: t.name, onclick: function () { activate(t.id); } });
  b.dataset.id = t.id;
  tabsEl.appendChild(b);
});

window.addEventListener('hashchange', function () {
  var id = (location.hash || '').replace(/^#\/?/, '') || 'zc';
  if (id !== currentId) activate(id);
});

(function boot() {
  if (!('serial' in navigator)) {
    var banner = document.getElementById('banner');
    banner.hidden = false;
    banner.textContent = '当前浏览器不支持 Web Serial：请用 Chrome / Edge 桌面版，并通过 https 或 localhost 打开本页（file:// 打开无法使用串口）。';
  }
  var id = (location.hash || '').replace(/^#\/?/, '') || 'zc';
  activate(id);
})();
