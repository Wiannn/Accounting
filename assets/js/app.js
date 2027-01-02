'use strict';

/* ---------- 基础工具 ---------- */
const $  = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const todayStr = () => {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
};
const monthStr = () => todayStr().slice(0, 7);
const { sumMoney, addMoney, subtractMoney, compareMoney } = LedgerCore;
const round2 = LedgerCore.round2;
const fmt = n => '¥' + round2(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmt2 = n => round2(n).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fmtShort = n => '¥' + round2(n).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
const fmtInt = n => '¥' + Math.round(Number(n) || 0).toLocaleString('zh-CN');
const fmtWage = n => (Number(n) > 0) ? fmtInt(n) : '<span class="muted">未设定</span>';
const wagePaid = w => sumMoney((w.payments || []).map(p => p.amount));
function wageStatus(w) {
  const total = Number(w.amount) || 0;
  const paid = wagePaid(w);
  if (compareMoney(total, 0) <= 0) return compareMoney(paid, 0) > 0 ? 'partial' : 'pending';
  if (compareMoney(paid, 0) <= 0) return 'pending';
  if (compareMoney(paid, total) >= 0) return 'paid';
  return 'partial';
}
const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const daysBetween = (from, to) => Math.floor((new Date(to) - new Date(from)) / 86400000);
const stBadge = k => k === 'settled' ? 'ok' : k === 'partial' ? 'info' : 'warn';
// 多行输入框随内容自动增高：内容换行后立即撑开，最多 200px 再内部滚动
function autoGrow(el) {
  if (!el) return;
  const max = 200;
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, max) + 'px';
  el.classList.toggle('over', el.scrollHeight > max);
}
function bindAutoGrow(el) {
  if (!el) return;
  if (!el._agBound) {
    el._agBound = true;
    el.addEventListener('input', () => autoGrow(el));
  }
  autoGrow(el);
}

// 工资支出与工资单发放互相同步：以 payment.expenseId 关联
function refreshWagePaidDate(w) {
  const sorted = (w.payments || []).slice().sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  w.paidDate = sorted.length ? sorted[0].date : null;
}
function linkedWagePayment(wages, expenseId) {
  for (const w of wages || []) {
    const p = (w.payments || []).find(x => x.expenseId === expenseId);
    if (p) return { wage: w, payment: p };
  }
  return null;
}
// 按支出重算关联工资单的发放记录，返回需要写库的工资单
function applyExpenseToWages(exp, wages) {
  const touched = [];
  (wages || []).forEach(w => {
    const pays = w.payments || [];
    const kept = pays.filter(p => p.expenseId !== exp.id);
    if (kept.length !== pays.length) { w.payments = kept; touched.push(w); }
  });
  const target = (exp.category === '工资' && exp.employeeId && exp.wagePeriod && exp.status !== 'pending' && !exp.wageId && exp.sub !== '报销')
    ? (wages || []).find(w => w.employeeId === exp.employeeId && w.period === exp.wagePeriod)
    : null;
  if (target) {
    target.payments = (target.payments || []).filter(p => p.expenseId !== exp.id);
    target.payments.push({ id: uid(), amount: Number(exp.amount) || 0, date: exp.date || '', note: exp.note || '', expenseId: exp.id });
    if (!touched.includes(target)) touched.push(target);
  }
  touched.forEach(refreshWagePaidDate);
  // 发放移走后只剩「应发未设定」的自动工资单，直接删除，避免员工页残留旧月份
  const removed = [];
  for (let i = wages.length - 1; i >= 0; i--) {
    const w = wages[i];
    if (touched.includes(w) && (Number(w.amount) || 0) <= 0 && !(w.payments || []).length) {
      wages.splice(i, 1);
      removed.push(w);
    }
  }
  return { touched: touched.filter(w => !removed.includes(w)), removed };
}
// 某张工资单所在月份、尚未计入发放的工资支出
function unlinkedWageExpenses(w) {
  return S.expenses.filter(x => x.category === '工资' && !x.wageId && x.status !== 'pending' && x.sub !== '报销'
    && x.employeeId === w.employeeId
    && (x.wagePeriod ? x.wagePeriod === w.period : (x.date || '').slice(0, 7) === w.period)
    && !linkedWagePayment(S.wages, x.id));
}
// 记一笔的工资支出找不到对应工资单时，自动补建一张（应发金额待补）
function ensureWageForExpense(exp, wages) {
  if (exp.category !== '工资' || !exp.employeeId || !exp.wagePeriod || exp.status === 'pending' || exp.sub === '报销') return null;
  const exist = wages.find(w => w.employeeId === exp.employeeId && w.period === exp.wagePeriod);
  if (exist) return exist;
  const w = { id: uid(), employeeId: exp.employeeId, period: exp.wagePeriod, amount: 0, absence: 0, absenceDates: [], paidDate: null, payments: [], createdAt: Date.now() };
  wages.push(w);
  return w;
}
// 历史工资支出：未计入任何工资单的，按员工+月份汇总，供手动同步
function pendingWageSyncItems() {
  const map = new Map();
  S.expenses.forEach(e => {
    if (e.category !== '工资' || !e.employeeId || e.status === 'pending' || e.wageId) return;
    if (e.sub === '报销') return;
    if (!S.employees.some(x => x.id === e.employeeId)) return;
    if (linkedWagePayment(S.wages, e.id)) return;
    const period = e.wagePeriod || (e.date || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(period)) return;
    const key = e.employeeId + '|' + period;
    const it = map.get(key) || { employeeId: e.employeeId, period: period, amount: 0, expenses: [] };
    it.amount = addMoney(it.amount, e.amount);
    it.expenses.push(e);
    map.set(key, it);
  });
  return Array.from(map.values()).sort((a, b) => b.period.localeCompare(a.period));
}
function syncDupHint(it) {
  const w = S.wages.find(x => x.employeeId === it.employeeId && x.period === it.period);
  if (!w) return '';
  const hit = it.expenses.filter(e => (w.payments || []).some(p => !p.expenseId && Number(p.amount) === Number(e.amount) && (p.date || '') === (e.date || ''))).length;
  return hit ? ' <span class="badge badge-warn">疑似已登记</span>' : '';
}
function openWageSyncModal() {
  const items = pendingWageSyncItems();
  if (!items.length) { toast('没有需要同步的工资支出'); return; }
  const total = sumMoney(items.map(it => it.amount));
  const rows = items.map((it, i) =>
    '<tr><td>' + esc(empName(it.employeeId)) + '</td>'
    + '<td><input type="month" class="sync-period" data-sync-idx="' + i + '" value="' + esc(it.period) + '" style="width:118px"></td>'
    + '<td>' + it.expenses.length + ' 笔' + syncDupHint(it) + '</td><td style="text-align:right">' + fmtInt(it.amount) + '</td></tr>'
  ).join('');
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>同步工资支出</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<p class="muted" style="margin-bottom:10px">共 ' + items.length + ' 个月、合计 ' + fmtInt(total) + '。确认后自动生成对应工资单（应发待补）并计入发放。</p>'
    + '<p class="muted" style="margin:-4px 0 10px">月份可直接修改；若这些支出已在工资明细里登记过发放，请勿重复同步。</p>'
    + '<table><thead><tr><th>员工</th><th>月份</th><th>笔数</th><th style="text-align:right">合计</th></tr></thead><tbody>' + rows + '</tbody></table>'
    + '<div class="modal-foot"><button class="ghost" data-close>取消</button><button class="primary" id="btn-wage-sync-run">生成 ' + items.length + ' 张工资单</button></div>';
  $('#modal-mask').classList.remove('hidden');
}
async function syncWageExpenses(items) {
  const wages = [];
  items.forEach(it => {
    let w = S.wages.find(x => x.employeeId === it.employeeId && x.period === it.period);
    if (!w) {
      w = { id: uid(), employeeId: it.employeeId, period: it.period, amount: 0, absence: 0, absenceDates: [], paidDate: null, payments: [], createdAt: Date.now() };
      S.wages.push(w);
    }
    w.payments = w.payments || [];
    it.expenses.forEach(e => {
      e.wagePeriod = it.period;
      w.payments.push({ id: uid(), amount: Number(e.amount) || 0, date: e.date || '', note: e.note || '', expenseId: e.id });
    });
    refreshWagePaidDate(w);
    wages.push(w);
  });
  await dbAtomicWrite(['wages', 'expenses'], tx => {
    wages.forEach(w => tx.objectStore('wages').put(w));
    items.forEach(it => it.expenses.forEach(e => tx.objectStore('expenses').put(e)));
  });
  await loadState();
}

function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.remove('hidden');
  t.classList.add('show');
  clearTimeout(t._tm);
  t._tm = setTimeout(() => { t.classList.remove('show'); t.classList.add('hidden'); }, 2200);
}

const isNativeApp = () => Boolean(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
    reader.onerror = () => reject(reader.error || new Error('文件编码失败'));
    reader.readAsDataURL(blob);
  });
}

async function shareNativeFile(filename, base64) {
  const plugins = window.Capacitor && window.Capacitor.Plugins;
  if (!plugins || !plugins.Filesystem || !plugins.Share) throw new Error('系统分享组件不可用');
  const file = await plugins.Filesystem.writeFile({ path: filename, data: base64, directory: 'CACHE' });
  await plugins.Share.share({ title: filename, url: file.uri, dialogTitle: '保存或分享文件' });
}

async function exportWorkbook(wb, filename) {
  if (!isNativeApp()) {
    XLSX.writeFile(wb, filename);
    return;
  }
  const base64 = XLSX.write(wb, { type: 'base64', bookType: 'xlsx' });
  await shareNativeFile(filename, base64);
}

/* ---------- 数据层（IndexedDB） ---------- */
// 全局错误兜底：任何静默失败都以提示浮出，便于定位
window.addEventListener('error', e => { try { toast('出错了：' + (e.message || '未知错误')); } catch (_) {} });
window.addEventListener('unhandledrejection', e => { try { const r = e.reason; toast('操作失败：' + ((r && r.message) || r || '未知错误')); } catch (_) {} });
const STORES = ['customers', 'incomes', 'expenses', 'bills', 'payments', 'invoices', 'employees', 'wages', 'meta', 'billFiles'];
let _db = null;

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('company-ledger', 8);
    req.onupgradeneeded = e => {
      const db = e.target.result;
      STORES.forEach(s => { if (!db.objectStoreNames.contains(s)) db.createObjectStore(s, { keyPath: 'id' }); });
      // 已删除功能的存储清理
      if (db.objectStoreNames.contains('assets')) db.deleteObjectStore('assets');
      if (db.objectStoreNames.contains('purchases')) db.deleteObjectStore('purchases');
      if (db.objectStoreNames.contains('reimbursements')) db.deleteObjectStore('reimbursements');
    };
    req.onsuccess = e => {
      _db = e.target.result;
      _db.onversionchange = () => { _db.close(); };
      resolve(_db);
    };
    req.onerror = () => reject(req.error);
    req.onblocked = () => {
      alert('本软件在另一个标签页/窗口中还开着旧版本，数据库无法升级。\n\n请把其他打开本软件的页面全部关闭，本页会自动恢复正常（无需手动刷新）。');
    };
  });
}
const dbGetAll = store => new Promise((resolve, reject) => {
  const r = _db.transaction(store).objectStore(store).getAll();
  r.onsuccess = () => resolve(r.result || []);
  r.onerror = () => reject(r.error);
});
const dbPut = (store, val) => new Promise((resolve, reject) => {
  const tx = _db.transaction(store, 'readwrite');
  tx.objectStore(store).put(val);
  tx.oncomplete = resolve;
  tx.onerror = () => reject(tx.error);
});
const dbDel = (store, key) => new Promise((resolve, reject) => {
  const tx = _db.transaction(store, 'readwrite');
  tx.objectStore(store).delete(key);
  tx.oncomplete = resolve;
  tx.onerror = () => reject(tx.error);
});
const dbClear = store => new Promise((resolve, reject) => {
  const tx = _db.transaction(store, 'readwrite');
  tx.objectStore(store).clear();
  tx.oncomplete = resolve;
  tx.onerror = () => reject(tx.error);
});
// 同一笔业务的所有请求必须同步登记；任一步失败都会中止并回滚整个事务。
function dbAtomicWrite(stores, write) {
  return new Promise((resolve, reject) => {
    let failure = null;
    let result;
    let tx;
    try { tx = _db.transaction(stores, 'readwrite'); } catch (err) { reject(err); return; }
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(failure || tx.error || new Error('数据库写入已回滚'));
    try {
      result = write(tx);
    } catch (err) {
      failure = err;
      tx.abort();
    }
  });
}

const DEFAULTS = {
  overdueDays: 30,
  seeded: false,
  catGroups: {
    '仓库': ['办公用品', '工具材料', '油费'],
    '车队': ['上车费', '高速费', '油费', '打印费'],
    '工资': ['员工工资']
  },
  incomeFees: ['进仓费', '打印费']
};
const LEGACY_CATS = { '工资': ['员工', '员工工资'], '办公用品': ['仓库', '办公用品'], '仓库工具': ['仓库', '工具材料'], '车队报销': ['车队', '其他'] };
const ROLE_ORDER = ['叉车工', '装卸工', '司机', '调度', '操作', '换单'];
let S = { customers: [], incomes: [], expenses: [], bills: [], payments: [], invoices: [], employees: [], wages: [], billFiles: [], settings: Object.assign({}, DEFAULTS) };

async function loadState() {
  const [customers, incomes, expenses, bills, payments, invoices, employees, wages, meta, billFiles] = await Promise.all(STORES.map(dbGetAll));
  S.customers = customers.sort((a, b) => a.createdAt - b.createdAt);
  S.incomes = incomes; S.expenses = expenses; S.bills = bills; S.payments = payments; S.invoices = invoices;
  S.billFiles = billFiles || [];
  S.employees = employees.sort((a, b) => a.createdAt - b.createdAt); S.wages = wages;
  // 迁移：旧工资单若有 paidDate 但无 payments → 用已生成的支出记录反推一条 payment
  let needSave = false;
  for (const w of S.wages) {
    if (w.paidDate && (!w.payments || w.payments.length === 0)) {
      const ex = S.expenses.find(x => x.wageId === w.id);
      w.payments = [{ id: uid(), amount: ex ? Number(ex.amount) : Number(w.amount) || 0, date: w.paidDate, note: '' }];
      needSave = true;
    } else if (!w.payments) {
      w.payments = [];
    }
  }
  if (needSave) {
    for (const w of S.wages) {
      if (w.payments && w.payments.length === 1 && !w.payments[0].__migrated) {
        await dbPut('wages', w);
        w.payments[0].__migrated = true;
      }
    }
  }
  // 迁移：历史账单收款生成的收入曾被标成「进仓费」，统一改为「账单收款」
  for (const i of S.incomes) {
    if (i.paymentId && i.type !== '账单收款') {
      i.type = '账单收款';
      await dbPut('incomes', i);
    }
  }
  const m = {};
  meta.forEach(r => { m[r.id] = r.value; });
  S.settings = Object.assign({}, DEFAULTS, m);
  S.settings.catGroups = Object.assign({}, DEFAULTS.catGroups, S.settings.catGroups || {});
  // 一次性清理：应发未设定且没有任何发放记录的空工资单（自动补建后未使用的残留）
  if (!S.settings.emptyWageCleaned) {
    const empties = S.wages.filter(w => (Number(w.amount) || 0) <= 0 && !(w.payments || []).length);
    for (const w of empties) await dbDel('wages', w.id);
    if (empties.length) S.wages = S.wages.filter(w => !empties.includes(w));
    S.settings.emptyWageCleaned = true;
    await saveSetting('emptyWageCleaned', true);
  }
}
const saveSetting = (key, value) => dbPut('meta', { id: key, value: value });

async function migrateCategories() {
  // 一次性统一车队默认子分类；之后用户自行新增的分类不再被覆盖
  const FLEET_SUBS = ['上车费', '高速费', '油费', '打印费'];
  if (!S.settings.fleetSubsMigrated) {
    const cur = S.settings.catGroups['车队'] || [];
    if (!cur.some(x => !FLEET_SUBS.includes(x))) S.settings.catGroups['车队'] = FLEET_SUBS.slice();
    S.settings.fleetSubsMigrated = true;
    await saveSetting('catGroups', S.settings.catGroups);
    await saveSetting('fleetSubsMigrated', true);
  }
  // 确保工资分类有子分类（员工工资 / 报销），兼容历史上用户自行新增的条目
  if (!(S.settings.catGroups['工资'] || []).includes('员工工资')) {
    S.settings.catGroups['工资'] = (S.settings.catGroups['工资'] || []).concat(['员工工资']);
    await saveSetting('catGroups', S.settings.catGroups);
  }
  // 一次性迁移：旧版工资相关支出 category='员工'（子分类'员工工资'/'报销'）统一改成 category='工资'
  if (!S.settings.wageCatMigrated) {
    let changed = false;
    for (const e2 of S.expenses) {
      if (e2.category === '员工') {
        e2.category = '工资';
        await dbPut('expenses', e2);
        changed = true;
      }
    }
    // 用户 settings 里自定义的"员工"分类（如曾经在分类设置里改过）也统一迁成"工资"
    if (S.settings.catGroups['员工'] && !S.settings.catGroups['工资']) {
      S.settings.catGroups['工资'] = S.settings.catGroups['员工'];
      delete S.settings.catGroups['员工'];
      await saveSetting('catGroups', S.settings.catGroups);
    }
    S.settings.wageCatMigrated = true;
    await saveSetting('wageCatMigrated', true);
    if (changed) await loadState();
  }
  if (S.settings.catMigrated) return;
  let changed = false;
  for (const e2 of S.expenses) {
    const map = LEGACY_CATS[e2.category];
    if (map && !e2.sub) {
      e2.category = map[0];
      e2.sub = map[1];
      await dbPut('expenses', e2);
      changed = true;
    }
  }
  await saveSetting('catMigrated', true);
  if (changed) await loadState();
}

/* ---------- 派生状态 ---------- */
const custName = id => { if (!id) return ''; const c = S.customers.find(c => c.id === id); return c ? c.name : '(已删除客户)'; };
const empName = id => { const e2 = S.employees.find(x => x.id === id); return e2 ? e2.name : '(已删除员工)'; };
const paidOf = billId => sumMoney(S.payments.filter(p => p.billId === billId).map(p => p.amount));
// 记一笔的"现结收入"：没有挂账单、也不是账单收款（含客户级整笔收款）的收入
const isCashIncome = i => !i.billId && !i.receiptId;
// 结账日期：取该账单最近一次登记收款的日期
const lastPayDate = billId => S.payments.filter(p => p.billId === billId).map(p => p.date || '').filter(Boolean).sort().pop() || '';
// 账单应收净额：账单金额扣除减免（抹零 / 差额核销）
const billBase = b => Math.max(0, subtractMoney(b.amount, b.writeOff || 0));
function billState(b) {
  return LedgerCore.getBillMetrics(b, S.payments);
}
// 导出台账的「减免/多收」列：减免记正数，多收记负数
function billAdjustValue(b, st) {
  const off = Number(b.writeOff || 0);
  if (off > 0) return off;
  return st.overpaid > 0 ? -st.overpaid : 0;
}
function invState(b) {
  const invoiced = sumMoney(S.invoices.filter(i => i.billId === b.id).map(i => Number(i.amount) > 0 ? i.amount : billBase(b)));
  const remaining = Math.max(0, subtractMoney(billBase(b), invoiced));
  let key = 'none', label = '待开票';
  // 手动覆盖开票状态：待开票/部分开票/已开票
  if (b.invOverride === 'done' || b.invOverride === 'partial' || b.invOverride === 'none') {
    key = b.invOverride;
    label = key === 'done' ? '已开票' : key === 'partial' ? '部分开票' : '待开票';
  } else if (invoiced > 0 && remaining <= 0) { key = 'done'; label = '已开票'; }
  else if (invoiced > 0) { key = 'partial'; label = '部分开票'; }
  return { invoiced, remaining, key, label };
}
const invBadge = k => k === 'done' ? 'ok' : k === 'partial' ? 'info' : 'gray';
/* ---------- 员工报销已并入记一笔支出（待报销挂账模式） ---------- */

/* ---------- 页面切换 ---------- */
let currentPage = 'add';
$$('.nav-btn').forEach(b => b.addEventListener('click', () => switchPage(b.dataset.page)));
function switchPage(p) {
  currentPage = p;
  $$('.nav-btn').forEach(b => b.classList.toggle('active', b.dataset.page === p));
  $$('.page').forEach(pg => pg.classList.toggle('active', pg.id === 'page-' + p));
  renderPage(p);
  syncMobileNav();
}
// 手机端底部导航：仅在四个主页面显示，进入次级页面（客户管理、编辑客户、账单明细、客户统计、支出统计）时隐藏
function syncMobileNav() {
  const nav = $('#mobile-nav');
  if (!nav) return;
  const inSubPage = ['cust-admin', 'cust-edit', 'cust-detail', 'cust-stats-page', 'stats-page', 'emp-detail'].some(id => {
    const el = $('#' + id);
    return el && !el.classList.contains('hidden');
  });
  nav.classList.toggle('hidden', inSubPage);
}
function renderPage(p) {
  if (p === 'bills') {
    $('#cust-admin').classList.add('hidden');
    $('#cust-edit').classList.add('hidden');
    $('#cust-detail').classList.add('hidden');
    $('#bills-main').classList.remove('hidden');
  }
  if (p === 'wages') {
    $('#emp-detail').classList.add('hidden');
    $('#wage-main').classList.remove('hidden');
  }
  ({ add: renderAdd, bills: renderBills, wages: renderWages }[p] || function () {})();
  if (p === 'settings') renderBackupHint();
}

/* ---------- 客户页顶部统计 ---------- */
// 本年收入（按客户汇总，降序）：收入流水为主；历史收款（未生成收入流水的 payments）按收款台账兜底补计，不重复
// 收入按客户汇总：收入流水为主；历史收款（未生成收入流水的 payments）按收款台账兜底补计，不重复
// prefix 为 'YYYY'（按年）或 'YYYY-MM'（按月）
function incomeRowsByPrefix(prefix) {
  // 归属时间：优先业务日期；无日期按应收账期归属；再没有用创建时间（兼容早期无日期的收款记录）
  const keyOf = (d, createdAt, period) => {
    if (d) return d;
    if (period) return period;
    if (createdAt) {
      const dt = new Date(createdAt);
      return dt.getFullYear() + '-' + String(dt.getMonth() + 1).padStart(2, '0');
    }
    return '';
  };
  const sums = {};
  const covered = new Set(); // 已计入的收入对应的收款，避免漏计
  S.incomes.forEach(i => {
    if (!keyOf(i.date, i.createdAt).startsWith(prefix)) return;
    sums[i.customerId] = addMoney(sums[i.customerId], i.amount);
    if (i.paymentId) covered.add(i.paymentId);
  });
  S.payments.forEach(p => {
    if (covered.has(p.id)) return;
    const b = S.bills.find(x => x.id === p.billId);
    if (!b) return;
    if (!keyOf(p.date, p.createdAt, b.period).startsWith(prefix)) return;
    sums[b.customerId] = addMoney(sums[b.customerId], p.amount);
  });
  return Object.keys(sums)
    .map(cid => ({ cid, amount: round2(sums[cid]) }))
    .sort((a, b) => b.amount - a.amount);
}

function yearIncomeRows() {
  return incomeRowsByPrefix(String(new Date().getFullYear()));
}

function renderUnpaid() {
  const unsettled = S.bills.map(b => ({ b, st: billState(b) })).filter(x => x.st.key !== 'settled');
  $('#stat-unpaid').textContent = fmtInt(sumMoney(unsettled.map(x => x.st.remaining)));
  // 本年收入：本年度全部收入（含记一笔现结收入、账单收款及历史收款）
  const rows = yearIncomeRows();
  $('#year-income-label').textContent = new Date().getFullYear() + '年收入';
  $('#stat-year-income').textContent = fmtInt(sumMoney(rows.map(r => r.amount)));
}

// === 客户统计次页面（收入按客户 + 待收排名）===
let custStatsTab = 'income';
let custStatsMode = 'year';

function openCustStatsPage(defaultTab, defaultMode) {
  custStatsTab = defaultTab || 'income';
  custStatsMode = defaultMode || 'year';
  $('#bills-main').classList.add('hidden');
  $('#cust-admin').classList.add('hidden');
  $('#cust-detail').classList.add('hidden');
  $('#cust-stats-page').classList.remove('hidden');
  syncMobileNav();
  renderCustStatsPage();
}
function exitCustStatsPage() {
  $('#cust-stats-page').classList.add('hidden');
  $('#bills-main').classList.remove('hidden');
  syncMobileNav();
}
function custStatsPeriod() {
  const m = $('#ledger-month').value || todayStr().slice(0, 7);
  return custStatsMode === 'month' ? m : m.slice(0, 4);
}
function syncCustStatsPeriodPicker() {
  const lm = $('#ledger-month');
  const period = lm.value || todayStr().slice(0, 7);
  $('#cust-stats-period-month').value = period;
  $('#cust-stats-period-year').value = period.slice(0, 4);
  $('#cust-stats-period-month').classList.toggle('hidden', custStatsMode !== 'month');
  $('#cust-stats-period-year').classList.toggle('hidden', custStatsMode !== 'year');
}
function shiftCustStatsPeriod(delta) {
  const lm = $('#ledger-month');
  const cur = lm.value || todayStr().slice(0, 7);
  if (custStatsMode === 'year') {
    lm.value = String(Number(cur.slice(0, 4)) + delta) + '-' + cur.slice(5, 7);
  } else {
    const [y, m] = cur.split('-').map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    lm.value = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }
  renderBills();
  renderCustStatsPage();
}
function setCustStatsPeriod() {
  const lm = $('#ledger-month');
  if (custStatsMode === 'month') {
    const v = $('#cust-stats-period-month').value;
    if (v) lm.value = v;
  } else {
    const v = $('#cust-stats-period-year').value;
    if (v) lm.value = v + '-' + (lm.value ? lm.value.slice(5, 7) : '01');
  }
  renderBills();
  renderCustStatsPage();
}
function renderCustStatsPage() {
  const period = custStatsPeriod();
  $$('[data-cust-stats-mode]').forEach(b => b.classList.toggle('active', b.dataset.custStatsMode === custStatsMode));
  $$('[data-cust-stats-tab]').forEach(b => b.classList.toggle('active', b.dataset.custStatsTab === custStatsTab));
  syncCustStatsPeriodPicker();
  const body = $('#cust-stats-body');
  if (custStatsTab === 'income') {
    body.innerHTML = renderCustIncomeTable(period);
  } else {
    body.innerHTML = renderUnpaidByCustomer(period);
  }
}
// 客户统计页收入表：三列口径拆分（应收=当期账单原始应收；已收=当期账单当前实收；现结=当期记一笔散收入）
// 对账关系：应收 = 已收 + 待收；实际到手 = 已收 + 现结
function renderCustIncomeTable(period) {
  const agg = {};
  const row = cid => (agg[cid] = agg[cid] || { receivable: 0, writeOff: 0, received: 0, cash: 0 });
  S.bills.forEach(b => {
    if (!(b.period || '').startsWith(period)) return;
    const r = row(b.customerId);
    r.receivable = addMoney(r.receivable, b.amount);
    r.writeOff = addMoney(r.writeOff, b.writeOff || 0);
    // 已收取实际收款合计，不受手动待收影响
    r.received = addMoney(r.received, paidOf(b.id));
  });
  S.incomes.forEach(i => {
    if (!isCashIncome(i)) return;
    if (!(i.date || '').startsWith(period)) return;
    row(i.customerId).cash = addMoney(row(i.customerId).cash, i.amount);
  });
  const rows = Object.keys(agg).map(cid => ({
    cid,
    receivable: round2(agg[cid].receivable),
    writeOff: round2(agg[cid].writeOff),
    received: round2(agg[cid].received),
    cash: round2(agg[cid].cash),
  })).sort((a, b) => compareMoney(addMoney(b.received, b.cash), addMoney(a.received, a.cash)) || compareMoney(b.receivable, a.receivable));
  if (!rows.length) {
    return '<div class="empty" style="padding:24px;text-align:center;color:var(--muted)">' + (period.length === 4 ? '本年' : '本月') + '暂无收入</div>';
  }
  const tot = rows.reduce((t, r) => ({
    receivable: addMoney(t.receivable, r.receivable),
    writeOff: addMoney(t.writeOff, r.writeOff),
    received: addMoney(t.received, r.received),
    cash: addMoney(t.cash, r.cash),
  }), { receivable: 0, writeOff: 0, received: 0, cash: 0 });
  const label = period.length === 4 ? '当年' : '当月';
  const head = '<table class="mini-table cust-income-table"><thead><tr>'
    + '<th>客户</th><th style="text-align:right">应收</th><th style="text-align:right">已收</th><th style="text-align:right">现结</th>'
    + '</tr></thead><tbody>';
  const bodyRows = rows.map(r =>
    '<tr' + (!r.cid ? ' class="clickable" data-unassigned-row="1"' : '') + '><td>' + esc(custName(r.cid) || '未选客户') + '</td>'
    + '<td style="text-align:right">' + fmtInt(r.receivable) + (r.writeOff > 0 ? '<div class="muted">减免 ' + fmtInt(r.writeOff) + '</div>' : '') + '</td>'
    + '<td style="text-align:right" class="pos">' + fmtInt(r.received) + '</td>'
    + '<td style="text-align:right" class="pos">' + fmtInt(r.cash) + '</td></tr>'
  ).join('');
  const foot = '</tbody><tfoot><tr><th>合计</th>'
    + '<th style="text-align:right">' + fmtInt(tot.receivable) + (tot.writeOff > 0 ? '<div class="muted">减免 ' + fmtInt(tot.writeOff) + '</div>' : '') + '</th>'
    + '<th style="text-align:right" class="pos">' + fmtInt(tot.received) + '</th>'
    + '<th style="text-align:right" class="pos">' + fmtInt(tot.cash) + '</th></tr></tfoot>';
  return head + bodyRows + foot + '</table>'
    + '<p class="muted">实际到手＝已收 ' + fmtInt(tot.received) + ' ＋ 现结 ' + fmtInt(tot.cash) + ' ＝ <b class="pos">' + fmtInt(addMoney(tot.received, tot.cash)) + '</b></p>';
}
// 待收排名：按账期归属过滤（月=当月账期，年=当年账期），仅统计当前仍未收清的账单
function renderUnpaidByCustomer(period) {
  const sums = {};
  S.bills.forEach(b => {
    if (!(b.period || '').startsWith(period)) return;
    const remain = billState(b).remaining;
    if (remain <= 0) return;
    sums[b.customerId] = addMoney(sums[b.customerId], remain);
  });
  const rows = Object.keys(sums)
    .map(cid => ({ cid, amount: round2(sums[cid]) }))
    .sort((a, b) => b.amount - a.amount);
  const total = sumMoney(rows.map(r => r.amount));
  if (!rows.length) {
    return '<div class="empty" style="padding:24px;text-align:center;color:var(--muted)">' + (period.length === 4 ? '本年' : '本月') + '暂无待收账款</div>';
  }
  const max = rows.length ? rows[0].amount : 0;
  const head = '<div class="rank-sum"><span>待收合计 <b class="neg">' + fmt(total) + '</b></span><span class="muted">共 ' + rows.length + ' 家</span></div>';
  return head + '<div class="rank-list">' + rows.map((r, i) => {
    const pct = total > 0 ? (r.amount / total * 100).toFixed(1) : '0.0';
    const width = max > 0 ? Math.max(2, r.amount / max * 100).toFixed(1) : '0';
    return '<div class="rank-row">'
      + '<span class="rank-no' + (i < 3 ? ' top' : '') + '">' + (i + 1) + '</span>'
      + '<div class="rank-body">'
      + '<div class="rank-head"><span class="rank-name">' + esc(custName(r.cid)) + '</span>'
      + '<span class="rank-amt">' + fmt(r.amount) + ' <span class="rank-pct">' + pct + '%</span></span></div>'
      + '<div class="rank-track"><div class="rank-fill" style="width:' + width + '%"></div></div>'
      + '</div>'
      + '</div>';
  }).join('') + '</div>'
    + '<p class="muted" style="margin-top:12px">口径：' + (period.length === 4 ? '当年' : '当月') + '账期账单中仍未收清的金额；百分比为占待收合计的比例</p>';
}

// 「未选客户」明细：列出当前周期未归属客户的实际收入与账单，可补选客户
function unassignedRecords(period) {
  return {
    incomes: S.incomes.filter(i => isCashIncome(i) && !i.customerId && (i.date || '').startsWith(period)),
    bills: S.bills.filter(b => !b.customerId && (b.period || '').startsWith(period))
  };
}
function openUnassignedModal() {
  const period = custStatsPeriod();
  const { incomes, bills } = unassignedRecords(period);
  if (!incomes.length && !bills.length) { toast('当前周期没有未选客户的记录'); return; }
  const rows = incomes.map(i => ({
    kind: 'income', id: i.id, date: i.date || '',
    label: '现结收入 · ' + (i.type || '进仓费'),
    amount: Number(i.amount) || 0, note: i.note || ''
  })).concat(bills.map(b => {
    const st = billState(b);
    return {
      kind: 'bill', id: b.id, date: b.period || '',
      label: '应收账单',
      amount: Number(b.amount) || 0,
      note: '已收 ' + fmtInt(paidOf(b.id)) + ' · 待收 ' + fmtInt(st.remaining)
    };
  })).sort((a, b) => String(b.date).localeCompare(String(a.date)));
  const total = sumMoney(rows.map(r => r.amount));
  const hasCust = S.customers.length > 0;
  const picker = hasCust
    ? '<div class="kv" style="display:block"><span>归入客户</span><select id="unassigned-cust" style="width:100%"><option value="">请选择客户</option>'
      + S.customers.map(c => '<option value="' + c.id + '">' + esc(c.name) + '</option>').join('') + '</select></div>'
    : '<p class="muted">还没有客户，请先在「客户管理」新增客户后再归入。</p>';
  const listRows = rows.map(r =>
    '<tr><td>' + esc(r.date || '—') + '</td>'
    + '<td>' + esc(r.label) + (r.note ? '<div class="muted">' + esc(r.note) + '</div>' : '') + '</td>'
    + '<td style="text-align:right">' + fmtInt(r.amount) + '</td>'
    + '<td style="text-align:right"><button class="mini-btn unassigned-assign" data-kind="' + r.kind + '" data-rid="' + r.id + '">归入</button></td></tr>'
  ).join('');
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>未选客户 · 明细</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<p class="muted" style="margin-bottom:10px">' + (period.length === 4 ? period + ' 年' : period) + ' 共 ' + rows.length + ' 笔，合计 ' + fmtInt(total) + '</p>'
    + picker
    + (hasCust ? '<button class="primary" id="btn-unassigned-all" style="margin:10px 0 14px">全部归入所选客户</button>' : '')
    + '<table><thead><tr><th>日期</th><th>项目</th><th style="text-align:right">金额</th><th></th></tr></thead><tbody>' + listRows + '</tbody></table>';
  $('#modal-mask').classList.remove('hidden');
}
async function assignUnassigned(cid, items) {
  if (!cid) { toast('请先选择客户'); return; }
  if (!items.length) return;
  const incMap = new Map();
  const bills = [];
  items.forEach(it => {
    if (it.kind === 'income') {
      const inc = S.incomes.find(x => x.id === it.id);
      if (inc) { inc.customerId = cid; incMap.set(inc.id, inc); }
      return;
    }
    const b = S.bills.find(x => x.id === it.id);
    if (!b) return;
    b.customerId = cid;
    bills.push(b);
    // 账单收款生成的收入同步归属，避免统计遗漏
    S.incomes.filter(i => i.billId === b.id).forEach(i => { i.customerId = cid; incMap.set(i.id, i); });
  });
  const stores = [];
  if (incMap.size) stores.push('incomes');
  if (bills.length) stores.push('bills');
  if (!stores.length) return;
  await dbAtomicWrite(stores, tx => {
    incMap.forEach(i => tx.objectStore('incomes').put(i));
    bills.forEach(b => tx.objectStore('bills').put(b));
  });
  await loadState();
  renderBills();
  renderUnpaid();
  renderCustStatsPage();
  toast('已归入 ' + custName(cid));
  const left = unassignedRecords(custStatsPeriod());
  if (left.incomes.length || left.bills.length) openUnassignedModal(); else closeModal();
}

// 事件绑定
$('#btn-cust-stats-back').addEventListener('click', exitCustStatsPage);
$('#cust-stats-body').addEventListener('click', e => {
  if (e.target.closest('[data-unassigned-row]')) openUnassignedModal();
});
$$('[data-cust-stats-mode]').forEach(b => b.addEventListener('click', () => {
  custStatsMode = b.dataset.custStatsMode;
  renderCustStatsPage();
}));
$$('[data-cust-stats-tab]').forEach(b => b.addEventListener('click', () => {
  custStatsTab = b.dataset.custStatsTab;
  renderCustStatsPage();
}));
$('#btn-cust-period-prev').addEventListener('click', () => shiftCustStatsPeriod(-1));
$('#btn-cust-period-next').addEventListener('click', () => shiftCustStatsPeriod(1));
$('#cust-stats-period-month').addEventListener('change', setCustStatsPeriod);
$('#cust-stats-period-year').addEventListener('change', setCustStatsPeriod);
$('#card-year-income').addEventListener('click', () => openCustStatsPage('income', 'year'));
$('#card-unpaid').addEventListener('click', () => openCustStatsPage('unpaid', 'year'));

/* ---------- 记一笔 ---------- */
const catLabel = r => r.sub ? r.category + ' · ' + r.sub : (r.category || '');

function renderAdd() {
  // page-add 显示月账本，表单按需弹出
  const lm = $('#ledger-month');
  if (lm && !lm.value) lm.value = todayStr().slice(0, 7);
  renderLedger();
}

let statsMode = 'month';
let ledgerMonthCache = null;

// === 支出统计页面 ===
function openStatsPage() {
  statsMode = 'month';
  $('.ledger-topbar').style.display = 'none';
  $('.ledger-search').style.display = 'none';
  $('.ledger-list').style.display = 'none';
  $('#fab-add').style.display = 'none';
  $('#stats-page').classList.remove('hidden');
  syncMobileNav();
  renderStatsPage();
}
function exitStatsPage() {
  $('#stats-page').classList.add('hidden');
  $('.ledger-topbar').style.display = '';
  $('.ledger-search').style.display = '';
  $('.ledger-list').style.display = '';
  $('#fab-add').style.display = '';
  syncMobileNav();
}
function statsPeriod() {
  const lm = $('#ledger-month').value || todayStr().slice(0, 7);
  return statsMode === 'month' ? lm : lm.slice(0, 4);
}
// 同步统计页的 period picker 状态 + 值
function syncStatsPeriodPicker() {
  const lm = $('#ledger-month');
  const period = lm.value || todayStr().slice(0, 7);
  $('#stats-period-month').value = period;
  $('#stats-period-year').value = period.slice(0, 4);
  $('#stats-period-month').classList.toggle('hidden', statsMode !== 'month');
  $('#stats-period-year').classList.toggle('hidden', statsMode !== 'year');
}
function renderStatsPage() {
  const period = statsPeriod();
  $$('[data-stats-mode]').forEach(b => b.classList.toggle('active', b.dataset.statsMode === statsMode));
  syncStatsPeriodPicker();
  const body = $('#stats-body');
  let trendHtml = '';
  if (statsMode === 'year') trendHtml = renderYearTrend(period);
  body.innerHTML = trendHtml + renderExpenseSub(period);
}
function shiftStatsPeriod(delta) {
  const lm = $('#ledger-month');
  const cur = lm.value || todayStr().slice(0, 7);
  if (statsMode === 'year') {
    const y = String(Number(cur.slice(0, 4)) + delta);
    lm.value = y + '-' + cur.slice(5, 7);
  } else {
    // month
    const [y, m] = cur.split('-').map(Number);
    const d = new Date(y, m - 1 + delta, 1);
    lm.value = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  }
  renderLedger();
  renderStatsPage();
}
function setStatsPeriodFromPicker() {
  const lm = $('#ledger-month');
  if (statsMode === 'month') {
    const v = $('#stats-period-month').value;
    if (v) lm.value = v;
  } else {
    const v = $('#stats-period-year').value;
    if (v) lm.value = v + '-' + (lm.value ? lm.value.slice(5, 7) : '01');
  }
  renderLedger();
  renderStatsPage();
}

function renderExpenseMain(period) {
  const sums = {};
  let reimbSum = 0, payableSum = 0;
  S.expenses.forEach(e => {
    if (!(e.date || '').startsWith(period)) return;
    if (e.status === 'pending') {
      if (e.pendingKind === 'payable') payableSum = addMoney(payableSum, e.amount);
      else reimbSum = addMoney(reimbSum, e.amount);
      return;
    }
    const g = e.category || '其他';
    sums[g] = addMoney(sums[g], e.amount);
  });
  const rows = Object.keys(sums).map(k => ({ k, amt: round2(sums[k]) })).sort((a, b) => b.amt - a.amt);
  const total = sumMoney(rows.map(r => r.amt));
  if (!rows.length) {
    return '<div class="empty" style="padding:24px;text-align:center;color:var(--muted)">' + (statsMode === 'month' ? '本月' : '本年') + '暂无支出</div>'
      + (reimbSum || payableSum ? '<p class="muted" style="margin-top:10px;text-align:center">挂账 ' + fmt(payableSum) + ' · 待报销 ' + fmt(reimbSum) + '（未计入）</p>' : '');
  }
  return rows.map(r => {
    const pct = total > 0 ? (r.amt / total * 100).toFixed(1) : '0.0';
    return '<div class="exp-bar-row">'
      + '<div class="exp-bar-head"><span class="exp-bar-name">' + esc(r.k) + '</span><span class="exp-bar-amt">' + fmt(r.amt) + ' <span class="muted" style="font-size:12px">' + pct + '%</span></span></div>'
      + '<div class="exp-bar-track"><div class="exp-bar-fill" style="width:' + pct + '%"></div></div>'
      + '</div>';
  }).join('')
  + '<div class="exp-total-row"><span class="strong">合计</span><span class="strong neg">' + fmt(total) + '</span></div>'
  + (reimbSum || payableSum ? '<p class="muted" style="margin-top:10px">另有（未计入支出）：' + [reimbSum > 0 ? '待报销 ' + fmt(reimbSum) : '', payableSum > 0 ? '挂账 ' + fmt(payableSum) : ''].filter(Boolean).join('、') + '</p>' : '');
}
function renderExpenseSub(period) {
  const buckets = {};
  const driverBuckets = {}; // 车队支出按司机汇总
  const empBuckets = {};    // 工资支出按员工汇总
  let reimbSum = 0, payableSum = 0;
  S.expenses.forEach(e => {
    if (!(e.date || '').startsWith(period)) return;
    if (e.status === 'pending') {
      if (e.pendingKind === 'payable') payableSum = addMoney(payableSum, e.amount);
      else reimbSum = addMoney(reimbSum, e.amount);
      return;
    }
    const g = e.category || '其他';
    const s = e.sub || '(无)';
    if (!buckets[g]) buckets[g] = {};
    buckets[g][s] = addMoney(buckets[g][s], e.amount);
    // 车队支出额外按司机归集，未指定司机单独成块
    if (g === '车队') {
      const dn = e.driverId ? empName(e.driverId) : '未指定司机';
      driverBuckets[dn] = addMoney(driverBuckets[dn], e.amount);
    }
    // 工资支出按员工归集
    if (g === '工资') {
      const en = e.employeeId ? empName(e.employeeId) : '未关联员工';
      empBuckets[en] = addMoney(empBuckets[en], e.amount);
    }
  });
  // 主分类固定为仓库、车队、工资；历史数据里的其他分类仍然展示，避免金额凭空消失
  const ORDER = ['仓库', '车队', '工资'];
  const cats = Object.keys(buckets).sort((a, b) => {
    const ra = ORDER.indexOf(a), rb = ORDER.indexOf(b);
    return (ra < 0 ? 99 : ra) - (rb < 0 ? 99 : rb);
  });
  if (!cats.length) {
    return '<div class="empty" style="padding:24px;text-align:center;color:var(--muted)">' + (statsMode === 'month' ? '本月' : '本年') + '暂无支出</div>';
  }
  return cats.map(cat => {
    const map = buckets[cat];
    const items = Object.keys(map).map(k => ({ k, amt: round2(map[k]) })).sort((a, b) => b.amt - a.amt);
    const total = sumMoney(items.map(r => r.amt));
    const card = renderDonutCard(cat + '支出', items, total, { cat: cat, dim: 'sub', period: period });
    if (cat === '车队') {
      const dItems = Object.keys(driverBuckets).map(k => ({ k, amt: round2(driverBuckets[k]) })).sort((a, b) => b.amt - a.amt);
      const dTotal = sumMoney(dItems.map(r => r.amt));
      return card + (dItems.length ? renderDonutCard('按司机支出', dItems, dTotal, { cat: '车队', dim: 'driver', period: period }) : '');
    }
    if (cat === '工资') {
      const wItems = Object.keys(empBuckets).map(k => ({ k, amt: round2(empBuckets[k]) })).sort((a, b) => b.amt - a.amt);
      const wTotal = sumMoney(wItems.map(r => r.amt));
      return card + (wItems.length ? renderDonutCard('按员工支出', wItems, wTotal, { cat: '工资', dim: 'employee', period: period }) : '');
    }
    return card;
  }).join('')
  + (reimbSum || payableSum ? '<p class="muted" style="margin-top:10px">另有（未计入支出）：' + [reimbSum > 0 ? '待报销 ' + fmt(reimbSum) : '', payableSum > 0 ? '挂账 ' + fmt(payableSum) : ''].filter(Boolean).join('、') + '</p>' : '');
}
function renderYearTrend(year) {
  const months = [];
  for (let m = 1; m <= 12; m++) {
    const mm = String(m).padStart(2, '0');
    const key = year + '-' + mm;
    let expense = 0;
    S.expenses.forEach(e => {
      if ((e.date || '').startsWith(key) && e.status !== 'pending') expense = addMoney(expense, e.amount);
    });
    months.push({ label: mm + '月', expense: round2(expense) });
  }
  const max = Math.max(1, ...months.map(m => m.expense));
  const W = 320, H = 150, padL = 40, padR = 8, padT = 14, padB = 22;
  const plotW = W - padL - padR, plotH = H - padT - padB;
  const gap = plotW / 12;
  let expensePts = [], labels = '';
  months.forEach((m, i) => {
    const cx = padL + i * gap + gap / 2;
    const ye = padT + plotH - (m.expense / max) * plotH;
    expensePts.push(cx + ',' + ye);
    labels += '<text x="' + cx + '" y="' + (H - 6) + '" text-anchor="middle" font-size="10" fill="var(--muted)">' + m.label + '</text>';
  });
  let svg = '';
  [0, 0.5, 1].forEach(ratio => {
    const y = padT + plotH * (1 - ratio);
    const val = round2(max * ratio);
    const label = val >= 10000 ? (val / 10000).toFixed(1) + 'w' : Math.round(val);
    svg += '<line x1="' + padL + '" y1="' + y + '" x2="' + (W - padR) + '" y2="' + y + '" stroke="#eef0f4" stroke-width="1"></line>'
      + '<text x="' + (padL - 4) + '" y="' + (y + 3) + '" text-anchor="end" font-size="10" fill="var(--muted)">' + label + '</text>';
  });
  const expensePath = expensePts.join(' ');
  // 先画 polyline（在底层）
  svg += '<polygon points="' + padL + ',' + (padT + plotH) + ' ' + expensePath + ' ' + (W - padR) + ',' + (padT + plotH) + '" fill="#CE3A3A" opacity="0.12"></polygon>'
    + '<polyline points="' + expensePath + '" fill="none" stroke="#CE3A3A" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" id="trend-polyline"></polyline>';
  // 每月两个 circle：透明大圈（热区 r=14）+ 实心小圈（视觉 r=5），都带 data 属性
  months.forEach((m, i) => {
    const cx = padL + i * gap + gap / 2;
    const ye = padT + plotH - (m.expense / max) * plotH;
    svg += '<circle class="hit" cx="' + cx + '" cy="' + ye + '" r="14" fill="transparent" data-month="' + m.label + '" data-expense="' + fmt(m.expense) + '"></circle>'
      + '<circle class="dot" cx="' + cx + '" cy="' + ye + '" r="5" fill="#CE3A3A" stroke="#fff" stroke-width="1.8" data-month="' + m.label + '" data-expense="' + fmt(m.expense) + '"></circle>';
  });
  svg += labels;
  const totalExpense = sumMoney(months.map(m => m.expense));
  return '<div class="year-trend-card">'
    + '<div class="donut-title">' + year + '年 · 支出趋势</div>'
    + '<svg width="100%" viewBox="0 0 ' + W + ' ' + H + '" preserveAspectRatio="xMidYMid meet">' + svg + '</svg>'
    + '<div class="trend-legend"><span class="trend-dot" style="background:#CE3A3A"></span>支出合计 ' + fmt(totalExpense) + '</div>'
  + '</div>';
}

const DONUT_PALETTE = ['#0064FA', '#3BB346', '#F59E0B', '#8B5CF6', '#06B6D4', '#14B8A6', '#F97316', '#84CC16', '#6366F1', '#8B949E'];
function renderDonutCard(title, items, total, clickCtx) {
  // clickCtx 可选：{ cat, dim, period }
  //   cat: '仓库' | '车队' | '工资'
  //   dim: 'sub' 按子分类 | 'driver' 按司机 | 'employee' 按员工
  //   period: '2026' 或 '2026-11'
  // 点击某条 legend 时，会用 cat + dim + 该 legend 的 key 过滤支出记录并弹窗展示
  // 明细不再合并小项，所有子分类都原样列出
  const merged = items;

  // 用实心扇形路径（而非 stroke-dasharray）绘制，填充图形抗锯齿更平滑，不会再出现锯齿
  const size = 140, stroke = 26, cx = size / 2, cy = size / 2;
  const rOut = size / 2 - 1, rIn = rOut - stroke;
  const n = (v) => Math.round(v * 1000) / 1000;
  const pt = (r, a) => [n(cx + r * Math.cos(a)), n(cy + r * Math.sin(a))];
  const sector = (a0, a1) => {
    const large = (a1 - a0) > Math.PI ? 1 : 0;
    const o1 = pt(rOut, a0), o2 = pt(rOut, a1), i2 = pt(rIn, a1), i1 = pt(rIn, a0);
    return 'M' + o1[0] + ' ' + o1[1]
      + 'A' + rOut + ' ' + rOut + ' 0 ' + large + ' 1 ' + o2[0] + ' ' + o2[1]
      + 'L' + i2[0] + ' ' + i2[1]
      + 'A' + rIn + ' ' + rIn + ' 0 ' + large + ' 0 ' + i1[0] + ' ' + i1[1] + 'Z';
  };
  const GAP = 0.02; // 相邻扇区间留约 1° 缝隙
  // 不再丢弃细小扇区：全部按真实占比绘制，极细处不留缝，保证与下方明细一致
  const list = merged;
  const multi = list.length > 1;
  let angle = -Math.PI / 2;
  const segs = list.map((it, i) => {
    const sweep = (total > 0 ? it.amt / total : 0) * Math.PI * 2;
    const a0 = angle;
    const a1 = angle + sweep;
    angle = a1;
    // 只剩一块时画完整圆环，避免首尾接缝
    if (!multi) {
      const ring = 'M' + n(cx) + ' ' + n(cy - rOut) + 'A' + rOut + ' ' + rOut + ' 0 1 1 ' + n(cx) + ' ' + n(cy + rOut)
        + 'A' + rOut + ' ' + rOut + ' 0 1 1 ' + n(cx) + ' ' + n(cy - rOut) + 'Z'
        + 'M' + n(cx) + ' ' + n(cy - rIn) + 'A' + rIn + ' ' + rIn + ' 0 1 0 ' + n(cx) + ' ' + n(cy + rIn)
        + 'A' + rIn + ' ' + rIn + ' 0 1 0 ' + n(cx) + ' ' + n(cy - rIn) + 'Z';
      return '<path d="' + ring + '" fill="' + DONUT_PALETTE[0] + '" fill-rule="evenodd" />';
    }
    const d = sweep > GAP + 0.004 ? sector(a0 + GAP / 2, a1 - GAP / 2) : sector(a0, a1);
    return '<path d="' + d + '" fill="' + DONUT_PALETTE[i % DONUT_PALETTE.length] + '" />';
  }).join('');
  const legend = list.map((it, i) => {
    const pct = total > 0 ? (it.amt / total * 100).toFixed(1) : '0.0';
    const interactive = !!clickCtx;
    const ctxAttr = clickCtx
      ? ' data-cat="' + esc(clickCtx.cat || '') + '" data-dim="' + esc(clickCtx.dim || '') + '" data-period="' + esc(clickCtx.period || '') + '"'
      : '';
    return '<div class="donut-legend-row' + (interactive ? ' clickable' : '') + '"' + ctxAttr + ' data-key="' + esc(it.k) + '">'
      + '<span class="donut-dot" style="background:' + DONUT_PALETTE[i % DONUT_PALETTE.length] + '"></span>'
      + '<span class="donut-legend-name">' + esc(it.k) + '</span>'
      + '<span class="donut-legend-amt">' + fmt(it.amt) + ' <span class="muted" style="font-size:11px">' + pct + '%</span></span>'
      + '</div>';
  }).join('');
  return '<div class="donut-card">'
    + '<div class="donut-body">'
      + '<svg width="' + size + '" height="' + size + '" viewBox="0 0 ' + size + ' ' + size + '" shape-rendering="geometricPrecision">' + segs
        // 环形图中间两行文字：第一行分类名，第二行合计金额
        + '<text x="' + cx + '" y="' + (cy - 3) + '" text-anchor="middle" font-size="11" fill="var(--muted)">' + esc(title) + '</text>'
        + '<text x="' + cx + '" y="' + (cy + 14) + '" text-anchor="middle" font-size="12" font-weight="600" fill="var(--text)">' + fmt(total) + '</text>'
      + '</svg>'
      + '<div class="donut-legend">' + legend + '</div>'
    + '</div>'
  + '</div>';
}

document.addEventListener('click', e => {
  const row = e.target.closest('.donut-legend-row.clickable');
  if (row) {
    showDonutDetail(row.dataset.cat, row.dataset.dim, row.dataset.period, row.dataset.key);
  }
});

function showDonutDetail(cat, dim, period, key) {
  let rows = S.expenses.filter(e => {
    if ((e.date || '').startsWith(period) === false) return false;
    if ((e.category || '其他') !== cat) return false;
    if (dim === 'sub') return (e.sub || '(无)') === key;
    if (dim === 'driver') {
      const dn = e.driverId ? empName(e.driverId) : '未指定司机';
      return dn === key;
    }
    if (dim === 'employee') {
      const en = e.employeeId ? empName(e.employeeId) : '未关联员工';
      return en === key;
    }
    return false;
  }).sort((a, b) => (b.date || '').localeCompare(a.date || ''));

  const total = sumMoney(rows.map(r => r.amount));
  const catLabel = { 'sub': '子分类', 'driver': '司机', 'employee': '员工' }[dim] || '';

  if (!rows.length) {
    $('#modal').innerHTML = '<div class="panel" style="text-align:center;color:var(--muted);padding:32px">' + esc(cat) + ' · ' + esc(catLabel) + '：' + esc(key) + '<p style="margin-top:10px">暂无明细记录</p></div>';
    $('#modal-mask').classList.remove('hidden');
    return;
  }

  // 根据 period 长度判断：年统计（4位）用可折叠月卡片，月统计（7位）用扁平表格
  const isYear = period.length === 4;
  const headers = ['日期', '金额', '备注'];

  let html = '';
  if (isYear) {
    // 按月份分组 → 折叠卡片（默认收起）
    const groups = {};
    rows.forEach(r => {
      const m = (r.date || '').slice(0, 7);
      if (!groups[m]) groups[m] = [];
      groups[m].push(r);
    });
    const sortedMonths = Object.keys(groups).sort().reverse();
    sortedMonths.forEach(m => {
      const g = groups[m];
      const mSum = sumMoney(g.map(r => r.amount));
      const mLabel = m.slice(5) + '月';
      const gid = 'md-' + m;
      const detailRows = g.map(r => {
        const mmdd = (r.date || '').slice(5) || '--';
        const cols = [esc(mmdd), fmt(r.amount), esc(r.note || '')];
        return '<tr><td>' + cols.join('</td><td>') + '</td></tr>';
      }).join('');
      html += '<div class="month-card">'
        + '<div class="month-card-head" data-target="' + gid + '">'
          + '<span class="month-card-label">' + esc(mLabel) + '</span>'
          + '<span class="month-card-meta">' + g.length + ' 条 · ' + fmt(mSum) + '</span>'
          + '<span class="month-card-caret">▾</span>'
        + '</div>'
        + '<div class="month-card-body hidden" id="' + gid + '">'
          + '<table class="mini-table"><thead><tr>' + headers.map(h => '<th>' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' + detailRows + '</tbody></table>'
        + '</div>'
      + '</div>';
    });
  } else {
    // 月统计：扁平表格，不分月
    const tbody = rows.map(r => {
      const mmdd = (r.date || '').slice(5) || '--';
      const cols = [esc(mmdd), fmt(r.amount), esc(r.note || '')];
      return '<tr><td>' + cols.join('</td><td>') + '</td></tr>';
    }).join('');
    html = '<table class="mini-table"><thead><tr>' + headers.map(h => '<th>' + esc(h) + '</th>').join('') + '</tr></thead><tbody>' + tbody + '</tbody></table>';
  }

  $('#modal').innerHTML = '<div class="panel donut-detail-panel">'
    + '<div class="panel-title">' + esc(cat) + '支出 · ' + esc(key) + '</div>'
    + '<div class="panel-desc">' + esc(periodLabel(period)) + ' · 共 ' + rows.length + ' 条 · 合计 ' + fmt(total) + '</div>'
    + html
    + '</div>';
  // 绑定折叠展开
  $$('#modal .month-card-head').forEach(el => el.addEventListener('click', () => {
    const body = $('#' + el.dataset.target);
    if (!body) return;
    body.classList.toggle('hidden');
    el.querySelector('.month-card-caret').style.transform = body.classList.contains('hidden') ? '' : 'rotate(180deg)';
  }));
  $('#modal-mask').classList.remove('hidden');
}
function periodLabel(period) {
  if (!period) return '';
  if (period.length === 4) return period + '年';
  if (period.length === 7) return period.replace('-', '年') + '月';
  return period;
}

// 折线图圆点点击 → 浮层显示月份+支出（兼容手机触屏）
document.addEventListener('click', e => {
  const t = e.target;
  let c = null;
  // 1) 直接命中：带 data-month 的 circle（.hit 或 .dot）
  if (t.nodeName === 'circle' && t.dataset && t.dataset.month) c = t;
  // 2) 兜底：点到 polyline → 反查最近的月份点
  if (!c && t.nodeName === 'polyline') {
    const svg = t.ownerSVGElement;
    const rect = svg.getBoundingClientRect();
    const vb = svg.viewBox.baseVal;
    // 屏幕坐标 → viewBox 坐标
    const px = ((e.clientX - rect.left) / rect.width) * vb.width;
    const py = ((e.clientY - rect.top) / rect.height) * vb.height;
    const circles = svg.querySelectorAll('circle[data-month]');
    let best = null, bestD = Infinity;
    circles.forEach(cc => {
      const cx = Number(cc.getAttribute('cx'));
      const cy = Number(cc.getAttribute('cy'));
      const d = Math.hypot(cx - px, cy - py);
      if (d < bestD) { bestD = d; best = cc; }
    });
    // 阈值：半个月份间距（viewBox 单位）
    const gap = vb.width / 12;
    if (best && bestD <= gap * 0.9) c = best;
  }
  if (!c) {
    const tip = document.getElementById('trend-tip');
    if (tip) tip.remove();
    return;
  }
  if (!c.ownerSVGElement || !c.ownerSVGElement.closest('.year-trend-card')) return;
  const svg = c.ownerSVGElement;
  const rect = svg.getBoundingClientRect();
  const vb = svg.viewBox.baseVal;
  const cx = Number(c.getAttribute('cx'));
  const cy = Number(c.getAttribute('cy'));
  const sx = rect.left + (cx / vb.width) * rect.width;
  const sy = rect.top + (cy / vb.height) * rect.height;
  const month = c.dataset.month;
  const expense = c.dataset.expense;
  const old = document.getElementById('trend-tip');
  if (old) old.remove();
  const tip = document.createElement('div');
  tip.id = 'trend-tip';
  tip.textContent = month + '  ' + expense;
  document.body.appendChild(tip);
  const tipW = tip.offsetWidth, tipH = tip.offsetHeight;
  let left = sx - tipW / 2;
  let top = sy - tipH - 10;
  if (left < 6) left = 6;
  if (left + tipW > window.innerWidth - 6) left = window.innerWidth - tipW - 6;
  if (top < 6) top = sy + 14;
  tip.style.left = left + 'px';
  tip.style.top = top + 'px';
});

// === 事件绑定 ===
$('#btn-stats-back').addEventListener('click', exitStatsPage);
$$('[data-stats-mode]').forEach(b => b.addEventListener('click', () => {
  statsMode = b.dataset.statsMode;
  renderStatsPage();
}));
$('#stat-month-expense').addEventListener('click', () => openStatsPage());
$('#btn-period-prev').addEventListener('click', () => shiftStatsPeriod(-1));
$('#btn-period-next').addEventListener('click', () => shiftStatsPeriod(1));
$('#stats-period-month').addEventListener('change', setStatsPeriodFromPicker);
$('#stats-period-year').addEventListener('change', setStatsPeriodFromPicker);

// 已迁入统一统计页面

function renderLedger() {
  const period = $('#ledger-month').value || todayStr().slice(0, 7);
  ledgerMonthCache = period;
  const [y, m] = period.split('-').map(Number);
  $('#ledger-month-text').textContent = m + '月';
  $('#ledger-year').textContent = y + '年';
  // 当月收支（挂账支出不计入统计）
  // 当月收入：仅现结收入，账单收款（客户页已结清）不计入记一笔
  const income = sumMoney(S.incomes.filter(i => isCashIncome(i) && (i.date || '').startsWith(period)).map(i => i.amount));
  let expense = 0, reimbSum = 0, payableSum = 0;
  S.expenses.forEach(e => {
    if (!(e.date || '').startsWith(period)) return;
    if (e.status === 'pending') {
      if (e.pendingKind === 'payable') payableSum = addMoney(payableSum, e.amount);
      else reimbSum = addMoney(reimbSum, e.amount);
    } else expense = addMoney(expense, e.amount);
  });
  const pendNote = [reimbSum > 0 ? '待报销 ' + fmt2(reimbSum) : '', payableSum > 0 ? '挂账 ' + fmt2(payableSum) : ''].filter(Boolean).join('、');
  $('#ledger-income').textContent = '+' + fmt2(income);
  $('#ledger-expense').textContent = '−' + fmt2(expense) + (pendNote ? '（另有' + pendNote + '）' : '');
  if (!$('#ledger-month').value) $('#ledger-month').value = period;
  // 月流水列表（按日期分组）；有搜索词时搜索全部月份
  // 账单收款（客户页已结清）不计入记一笔流水
  const all = S.incomes.filter(isCashIncome).map(i => ({ id: i.id, store: 'incomes', date: i.date, type: 'income', cat: i.type || '其他收入', who: custName(i.customerId), amount: Number(i.amount), note: i.note }))
    .concat(S.expenses.map(e => ({ id: e.id, store: 'expenses', date: e.date, type: 'expense', cat: catLabel(e), who: (e.employeeId ? empName(e.employeeId) : '') || (e.driverId ? empName(e.driverId) : ''), amount: Number(e.amount), note: e.note, pending: e.status === 'pending', kind: e.pendingKind === 'payable' ? 'payable' : 'reimb' })))
    .sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || 0) - (a.createdAt || 0));
  // 搜索过滤：匹配分类、客户、备注、金额、日期（全部月份）
  const kw = (($('#ledger-search') && $('#ledger-search').value) || '').trim().toLowerCase();
  const filtered = kw
    ? all.filter(r => (r.cat + ' ' + (r.who || '') + ' ' + (r.note || '') + ' ' + r.amount + ' ' + r.date).toLowerCase().includes(kw))
    : all.filter(r => (r.date || '').startsWith(period));
  if (!all.length) {
    const hasAny = S.incomes.length + S.expenses.length > 0;
    $('#ledger-list').innerHTML = '<div class="ledger-list-empty">本月暂无收支<br><span style="font-size:12px">'
      + (hasAny ? '用上方 ‹ › 切换月份查看其他月份记录' : '点右下角 + 添加第一条')
      + '</span></div>';
    return;
  }
  if (!filtered.length) {
    $('#ledger-list').innerHTML = kw
      ? '<div class="ledger-list-empty">没有匹配「' + esc(kw) + '」的收支<br><span style="font-size:12px">换个关键词试试（搜索范围：全部月份）</span></div>'
      : '<div class="ledger-list-empty">本月暂无收支<br><span style="font-size:12px">用上方 ‹ › 切换月份查看其他月份记录</span></div>';
    return;
  }
  const weekday = d => {
    const arr = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];
    return arr[new Date(d).getDay()];
  };
  let html = '';
  let lastDate = '';
  if (kw) {
    html += '<div class="ledger-search-meta">搜索全部月份 · 共 ' + filtered.length + ' 条 <button type="button" class="link-btn" data-clear-search>清空搜索</button></div>';
  }
  filtered.forEach(r => {
    if (r.date !== lastDate) {
      if (lastDate) html += '</div>';
      html += '<div class="ledger-day-group"><div class="ledger-day-head"><span class="ledger-day-date">' + r.date.slice(5) + '</span><span class="muted">' + weekday(r.date) + '</span><span style="flex:1"></span>';
      const dayInc = sumMoney(filtered.filter(x => x.date === r.date && x.type === 'income').map(x => x.amount));
      const dayExp = sumMoney(filtered.filter(x => x.date === r.date && x.type === 'expense').map(x => x.amount));
      if (dayInc) html += '<span class="pos" style="font-size:12px;margin-left:8px">收 +' + fmt2(dayInc) + '</span>';
      if (dayExp) html += '<span style="font-size:12px;margin-left:6px;color:var(--danger)">支 −' + fmt2(dayExp) + '</span>';
      html += '</div>';
      lastDate = r.date;
    }
    const amtSign = r.type === 'income' ? '+' : '−';
    const amtStyle = r.pending ? ' style="color:var(--warn)"' : '';
    const pendBadge = r.pending ? ' <span class="badge badge-warn">' + (r.kind === 'payable' ? '挂账' : '待报销') + '</span>' : '';
    html += '<div class="ledger-item ' + r.type + '" data-ledger="' + r.store + ':' + r.id + '">'
      + '<div class="li-main">'
      + '<div class="li-cat">' + esc(r.cat) + (r.who ? ' · ' + esc(r.who) : '') + pendBadge + '</div>'
      + '<div class="li-note">' + esc(r.note || '') + '</div>'
      + '</div>'
      + '<div class="li-amt"' + amtStyle + '>' + amtSign + fmt2(r.amount) + '</div>'
      + '<div class="li-date"></div>'
      + '</div>';
  });
  if (lastDate) html += '</div>';
  $('#ledger-list').innerHTML = html;
}

function renderTxSubs() {
  const g = $('#tx-group').value;
  // 切换主分类会重绘子分类下拉，这里保留用户已输入的金额，避免被清空
  const amountEl = $('#tx-amount');
  const keptAmount = amountEl ? amountEl.value : '';
  const wrap = $('#wrap-subcategory');
  const subs = S.settings.catGroups[g] || [];
  if (g === '工资' || !subs.length) {
    wrap.classList.add('hidden');
  } else {
    wrap.classList.remove('hidden');
    $('#tx-category').innerHTML = subs.map(s => '<option>' + esc(s) + '</option>').join('');
    $('#tx-category')._sync && $('#tx-category')._sync();
  }
  // 车队支出可关联司机
  const drvWrap = $('#wrap-tx-driver');
  if (drvWrap) {
    drvWrap.classList.toggle('hidden', g !== '车队');
    if (g === '车队') {
      const keep = $('#tx-driver').value;
      $('#tx-driver').innerHTML = driverOptions(keep);
      $('#tx-driver').value = keep; // 触发劫持的 value setter 自动 sync
    }
  }
  // 工资支出可关联员工（用 initCustPick 绑定的，手动 sync 按钮文字）
  const empWrap = $('#wrap-tx-employee');
  if (empWrap) {
    empWrap.classList.toggle('hidden', g !== '工资');
    if (g === '工资') {
      const sel = $('#tx-employee');
      const keep = sel.value;
      sel.innerHTML = empOptions(keep);
      sel.value = keep;
      const label = $('#tx-emp-label');
      if (label) {
        const o = sel.options[sel.selectedIndex];
        label.textContent = (o && o.value) ? o.textContent : '选择员工';
      }
    }
  }
  if (amountEl) amountEl.value = keptAmount;
  // 工资支出可指定归属的工资月份，默认取记账日期所在月
  const wageWrap = $('#wrap-tx-wage-period');
  if (wageWrap) {
    wageWrap.classList.toggle('hidden', g !== '工资');
    if (g === '工资') {
      const wp = $('#tx-wage-period');
      if (wp && !wp.value) {
        const dv = $('#tx-date') && $('#tx-date').value;
        wp.value = dv ? dv.slice(0, 7) : monthStr();
      }
    }
  }
}

function empOptions(selected) {
  const list = S.employees.filter(e2 => e2.active !== false)
    .sort((a, b) => (a.role || '').localeCompare(b.role || '', 'zh') || a.name.localeCompare(b.name, 'zh'));
  let html = '<option value=""' + (selected ? '' : ' selected') + '>不关联</option>'
    + list.map(e2 => '<option value="' + e2.id + '"' + (e2.id === selected ? ' selected' : '') + '>' + esc(e2.name) + '</option>').join('');
  if (selected && !list.some(e2 => e2.id === selected)) html += '<option value="' + selected + '" selected>' + esc(empName(selected)) + '</option>';
  return html;
}

// 司机下拉：仅在职的「司机」职位员工
function driverOptions(selected) {
  const list = S.employees.filter(e2 => e2.active !== false && e2.role === '司机')
    .sort((a, b) => a.name.localeCompare(b.name, 'zh'));
  let html = '<option value=""' + (selected ? '' : ' selected') + '>不关联</option>'
    + list.map(e2 => '<option value="' + e2.id + '"' + (e2.id === selected ? ' selected' : '') + '>' + esc(e2.name) + '</option>').join('');
  if (selected && !list.some(e2 => e2.id === selected)) html += '<option value="' + selected + '" selected>' + esc(empName(selected)) + '</option>';
  return html;
}

/* ---------- 子分类 / 费用类型管理页 ---------- */
const CAT_UNCATEGORIZED = '未分类';
let catKind = 'expense';   // expense 子分类 / income 费用类型
let catGroup = '';         // 支出时对应的主分类
let catEditing = '';       // 正在改名的分类
let catDeleting = '';      // 正在确认删除的分类

function catList() {
  return catKind === 'expense' ? (S.settings.catGroups[catGroup] || []) : (S.settings.incomeFees || []);
}
// 该分类下已关联的账目笔数（支出看 sub，收入看 type）
function catRecordCount(name) {
  return catKind === 'expense'
    ? S.expenses.filter(e => e.category === catGroup && e.sub === name).length
    : S.incomes.filter(i => i.type === name).length;
}
function catMetaValue(nextList) {
  return catKind === 'expense'
    ? Object.assign({}, S.settings.catGroups, { [catGroup]: nextList })
    : nextList;
}
function catMetaKey() { return catKind === 'expense' ? 'catGroups' : 'incomeFees'; }
function catUntouchedRecords(name, dest) {
  return catKind === 'expense'
    ? S.expenses.filter(e => e.category === catGroup && e.sub === name).map(e => Object.assign({}, e, { sub: dest }))
    : S.incomes.filter(i => i.type === name).map(i => Object.assign({}, i, { type: dest }));
}

function openCatManage(kind, group) {
  catKind = kind;
  catGroup = kind === 'expense' ? (group || '') : '';
  catEditing = '';
  catDeleting = '';
  $('#cat-manage').classList.remove('hidden');
  renderCatManage();
}
function closeCatManage() {
  catEditing = '';
  catDeleting = '';
  closeCatSheet();
  $('#cat-manage').classList.add('hidden');
  if ($('#tx-category')) renderTxSubs();
  if ($('#inc-type')) renderIncTypes();
}
function catDelPanelHtml(name, n) {
  const others = catList().filter(x => x !== name);
  if (!n) {
    return '<div class="cat-del-panel"><p>「' + esc(name) + '」名下暂无账目，可直接删除。</p>'
      + '<div class="cat-del-foot"><button class="ghost small" data-cat-del-cancel="1">取消</button>'
      + '<button class="danger-btn" data-cat-del-confirm="1">确认删除</button></div></div>';
  }
  return '<div class="cat-del-panel">'
    + '<p>「' + esc(name) + '」名下有 ' + n + ' 笔账目，删除分类后这些账目：</p>'
    + '<label class="cat-del-opt"><input type="radio" name="cat-del-mode" value="clear" checked> 保留记录，改为「未分类」</label>'
    + '<label class="cat-del-opt"><input type="radio" name="cat-del-mode" value="move"' + (others.length ? '' : ' disabled') + '> 移动到其他分类'
    + (others.length ? '' : '（没有其他分类可选）') + '</label>'
    + '<select class="cat-del-target" id="cat-del-target"' + (others.length ? '' : ' disabled') + '>'
    + (others.map(x => '<option value="' + esc(x) + '">' + esc(x) + '</option>').join('') || '<option value="">无可用分类</option>')
    + '</select>'
    + '<div class="cat-del-foot"><button class="ghost small" data-cat-del-cancel="1">取消</button>'
    + '<button class="danger-btn" data-cat-del-confirm="1">确认删除</button></div></div>';
}
/* 分类操作面板：点「…」从底部滑出，只保留「修改名称」「删除分类」两项 */
let catSheet = null;
function renderCatSheet() {
  const mask = $('#sheet-mask');
  const sheet = $('#sheet');
  if (!mask || !sheet) return;
  if (!catSheet) {
    mask.classList.remove('open');
    sheet.innerHTML = '';
    setTimeout(() => { if (!catSheet) mask.classList.add('hidden'); }, 220);
    return;
  }
  const name = catSheet.name;
  sheet.innerHTML = catSheet.view === 'del'
    ? '<div class="sheet-title">删除「' + esc(name) + '」</div><div class="sheet-body">' + catDelPanelHtml(name, catRecordCount(name)) + '</div>'
    : '<div class="sheet-title">' + esc(name) + '</div>'
      + '<button class="sheet-item" data-cat-rename="' + esc(name) + '">修改名称</button>'
      + '<button class="sheet-item danger" data-cat-del="' + esc(name) + '">删除分类</button>'
      + '<button class="sheet-item cancel" data-sheet-close="1">取消</button>';
  mask.classList.remove('hidden');
  requestAnimationFrame(() => mask.classList.add('open'));
}
function openCatSheet(name) { catSheet = { name: name, view: 'menu' }; renderCatSheet(); }
function closeCatSheet() { catSheet = null; renderCatSheet(); }
function catStartRename(name) {
  closeCatSheet();
  catEditing = name;
  catDeleting = '';
  renderCatManage();
  const el = $('#cat-rename-input');
  if (el) { el.focus(); el.select(); }
}
function renderCatManage() {
  const isExp = catKind === 'expense';
  const list = catList();
  $('#cat-manage-title').textContent = isExp ? (catGroup || '') + ' · 子分类管理' : '费用类型管理';
  const rows = list.map(name => {
    if (name === catEditing) {
      return '<div class="cat-row">'
        + '<input type="text" class="cat-rename-input" id="cat-rename-input" value="' + esc(name) + '" autocomplete="off">'
        + '<button class="link-btn" data-cat-rename-save="' + esc(name) + '">保存</button>'
        + '<button class="link-btn" data-cat-rename-cancel="1">取消</button></div>';
    }
    const n = catRecordCount(name);
    return '<div class="cat-row" data-name="' + esc(name) + '">'
      + '<div class="cat-row-main"><div class="cat-row-name">' + esc(name) + '</div>'
      + '<div class="cat-row-sub">' + (n ? n + ' 笔账目' : '暂无账目') + '</div></div>'
      + '<button class="cat-more-btn" data-cat-more="' + esc(name) + '" aria-label="更多操作">…</button></div>';
  }).join('');
  $('#cat-manage-body').innerHTML =
    '<div class="cat-add-row"><input type="text" id="cat-add-input" autocomplete="off" placeholder="分类名称">'
    + '<button class="primary small" id="btn-cat-add">添加</button></div>'
    + '<p class="panel-desc">共 ' + list.length + ' 个' + (isExp ? '子分类' : '费用类型') + ' · 长按可拖动排序</p>'
    + (rows || '<div class="empty">还没有分类，先在上方添加</div>');
}
async function catAdd(name) {
  const nextList = catList().concat([name]);
  const key = catMetaKey();
  const value = catMetaValue(nextList);
  await dbAtomicWrite(['meta'], tx => tx.objectStore('meta').put({ id: key, value: value }));
  await loadState();
  renderCatManage();
  toast('已添加：' + name);
}
async function catRename(oldName, newName) {
  if (!newName) { toast('名称不能为空'); return; }
  if (newName === CAT_UNCATEGORIZED) { toast('「未分类」是系统保留名称'); return; }
  if (newName !== oldName && catList().includes(newName)) { toast('该分类已存在'); return; }
  catEditing = '';
  if (newName === oldName) { renderCatManage(); return; }
  const nextList = catList().map(x => x === oldName ? newName : x);
  const touched = catUntouchedRecords(oldName, newName);
  const key = catMetaKey();
  const value = catMetaValue(nextList);
  await dbAtomicWrite(['expenses', 'incomes', 'meta'], tx => {
    touched.forEach(r => tx.objectStore(catKind === 'expense' ? 'expenses' : 'incomes').put(r));
    tx.objectStore('meta').put({ id: key, value: value });
  });
  await loadState();
  renderCatManage();
  toast('已改名为：' + newName);
}
async function catDelete(name, mode, target) {
  if (mode === 'move' && !target) { toast('请选择要移动到的分类'); return; }
  const dest = mode === 'move' ? target : CAT_UNCATEGORIZED;
  const count = catRecordCount(name);
  const nextList = catList().filter(x => x !== name);
  const touched = catUntouchedRecords(name, dest);
  const key = catMetaKey();
  const value = catMetaValue(nextList);
  catDeleting = '';
  await dbAtomicWrite(['expenses', 'incomes', 'meta'], tx => {
    touched.forEach(r => tx.objectStore(catKind === 'expense' ? 'expenses' : 'incomes').put(r));
    tx.objectStore('meta').put({ id: key, value: value });
  });
  await loadState();
  renderCatManage();
  toast(count ? '已删除，' + count + ' 笔账目改为「' + dest + '」' : '已删除：' + name);
}
async function catAddFromInput() {
  const input = $('#cat-add-input');
  const name = (input ? input.value : '').trim();
  if (!name) { toast('请输入名称'); return; }
  if (name === CAT_UNCATEGORIZED) { toast('「未分类」是系统保留名称'); return; }
  if (catList().includes(name)) { toast('该分类已存在'); return; }
  await catAdd(name);
}
$('#cat-manage').addEventListener('click', async e => {
  const t = e.target;
  if (t.closest('#btn-cat-manage-back')) { closeCatManage(); return; }
  if (t.id === 'btn-cat-add') { await catAddFromInput(); return; }
  if (t.dataset.catMore) { openCatSheet(t.dataset.catMore); return; }
  if (t.dataset.catRename) { catStartRename(t.dataset.catRename); return; }
  if (t.dataset.catRenameCancel) { catEditing = ''; renderCatManage(); return; }
  if (t.dataset.catRenameSave) {
    const input = $('#cat-rename-input');
    await catRename(t.dataset.catRenameSave, (input ? input.value : '').trim());
    return;
  }
});
// 底部操作面板：分类的修改 / 删除都在这里完成
$('#sheet-mask').addEventListener('click', async e => {
  const t = e.target;
  if (t.id === 'sheet-mask' || t.closest('[data-sheet-close]')) { closeCatSheet(); return; }
  if (t.dataset.catRename) { catStartRename(t.dataset.catRename); return; }
  if (t.dataset.catDel) { catSheet = { name: t.dataset.catDel, view: 'del' }; renderCatSheet(); return; }
  if (t.dataset.catDelCancel) {
    if (catSheet) { catSheet.view = 'menu'; renderCatSheet(); }
    return;
  }
  if (t.dataset.catDelConfirm) {
    if (!catSheet) return;
    const name = catSheet.name;
    const hasRecords = catRecordCount(name) > 0;
    const checked = $('input[name=cat-del-mode]:checked');
    const mode = hasRecords ? ((checked && checked.value) || 'clear') : 'clear';
    const targetEl = $('#cat-del-target');
    const target = targetEl ? targetEl.value : '';
    closeCatSheet();
    await catDelete(name, mode, target);
    return;
  }
});
$('#cat-manage').addEventListener('keydown', e => {
  if (e.key !== 'Enter') return;
  if (e.target.id === 'cat-add-input') { e.preventDefault(); catAddFromInput(); }
  if (e.target.id === 'cat-rename-input') {
    e.preventDefault();
    catRename(catEditing, (e.target.value || '').trim());
  }
});
/* ---------- 长按拖动排序 ---------- */
let catDrag = null;
function catRowNames() {
  return Array.from(document.querySelectorAll('#cat-manage-body .cat-row[data-name]')).map(el => el.dataset.name);
}
async function catSaveOrder(names) {
  if (!names.length) return;
  const current = catList();
  if (names.length !== current.length || names.every((n, i) => n === current[i])) return;
  const key = catMetaKey();
  const value = catMetaValue(names);
  await dbAtomicWrite(['meta'], tx => tx.objectStore('meta').put({ id: key, value: value }));
  await loadState();
  renderCatManage();
  toast('排序已保存');
}
function catDragCancel() {
  if (!catDrag) return;
  clearTimeout(catDrag.timer);
  catDrag = null;
}
function catDragArm(row, x, y) {
  catDragCancel();
  catDrag = {
    row: row,
    startX: x,
    startY: y,
    rect: row.getBoundingClientRect(),
    active: false,
    timer: setTimeout(catDragStart, 400)
  };
}
function catDragRow(target) {
  if (catEditing || catDeleting) return null;
  const row = target.closest('.cat-row[data-name]');
  if (!row) return null;
  if (target.closest('button, input, select, a')) return null;
  return row;
}
function catDragStart() {
  if (!catDrag) return;
  const row = catDrag.row;
  catDrag.active = true;
  catDrag.offsetY = catDrag.startY - catDrag.rect.top;
  const ph = document.createElement('div');
  ph.className = 'cat-row-placeholder';
  ph.style.height = catDrag.rect.height + 'px';
  row.parentNode.insertBefore(ph, row);
  catDrag.ph = ph;
  row.classList.add('cat-dragging');
  row.style.width = catDrag.rect.width + 'px';
  row.style.left = catDrag.rect.left + 'px';
  row.style.top = catDrag.rect.top + 'px';
  document.body.classList.add('cat-drag-mode');
  if (navigator.vibrate) { try { navigator.vibrate(12); } catch (_) {} }
}
function catDragMoveAt(x, y) {
  if (!catDrag || !catDrag.active) return;
  const row = catDrag.row;
  row.style.top = (y - catDrag.offsetY) + 'px';
  const ph = catDrag.ph;
  const others = Array.from(document.querySelectorAll('#cat-manage-body .cat-row[data-name]')).filter(el => el !== row);
  let target = null;
  for (const o of others) {
    const r = o.getBoundingClientRect();
    if (y < r.top + r.height / 2) { target = o; break; }
  }
  if (target) {
    if (ph.nextElementSibling !== target) target.parentNode.insertBefore(ph, target);
  } else {
    const last = others[others.length - 1];
    if (last && ph.previousElementSibling !== last) last.parentNode.insertBefore(ph, last.nextElementSibling);
  }
}
function catDragReset(d) {
  d.row.classList.remove('cat-dragging');
  d.row.style.position = '';
  d.row.style.left = '';
  d.row.style.top = '';
  d.row.style.width = '';
  document.body.classList.remove('cat-drag-mode');
  if (d.ph && d.ph.parentNode) { d.ph.parentNode.insertBefore(d.row, d.ph); d.ph.remove(); }
}
async function catDragEnd() {
  if (!catDrag) return;
  clearTimeout(catDrag.timer);
  const { row, ph, active } = catDrag;
  catDrag = null;
  if (!active) return;
  row.classList.remove('cat-dragging');
  row.style.position = '';
  row.style.left = '';
  row.style.top = '';
  row.style.width = '';
  document.body.classList.remove('cat-drag-mode');
  if (ph && ph.parentNode) {
    ph.parentNode.insertBefore(row, ph);
    ph.remove();
  }
  await catSaveOrder(catRowNames());
}
function catDragAbort() {
  if (!catDrag) return;
  clearTimeout(catDrag.timer);
  const d = catDrag;
  catDrag = null;
  if (!d.active) return;
  catDragReset(d);
}
// 鼠标走 pointer 事件；手指必须走 touch 事件——系统一旦接管滚动就会把 pointer 取消，长按拖动会中断
$('#cat-manage-body').addEventListener('pointerdown', e => {
  if (e.pointerType !== 'mouse' || e.button !== 0) return;
  const row = catDragRow(e.target);
  if (!row) return;
  catDragArm(row, e.clientX, e.clientY);
});
$('#cat-manage-body').addEventListener('touchstart', e => {
  if (e.touches.length !== 1) { catDragCancel(); return; }
  const row = catDragRow(e.target);
  if (!row) return;
  catDragArm(row, e.touches[0].clientX, e.touches[0].clientY);
}, { passive: true });
document.addEventListener('pointermove', e => {
  if (!catDrag || e.pointerType !== 'mouse') return;
  if (!catDrag.active) {
    if (Math.abs(e.clientY - catDrag.startY) > 8 || Math.abs(e.clientX - catDrag.startX) > 8) catDragCancel();
    return;
  }
  e.preventDefault();
  catDragMoveAt(e.clientX, e.clientY);
}, { passive: false });
document.addEventListener('touchmove', e => {
  if (!catDrag) return;
  const t = e.touches[0];
  if (!t) return;
  if (!catDrag.active) {
    if (Math.abs(t.clientY - catDrag.startY) > 8 || Math.abs(t.clientX - catDrag.startX) > 8) catDragCancel();
    return;
  }
  // 拖动中阻止页面跟随滚动，位移全部用于排序
  if (e.cancelable) e.preventDefault();
  catDragMoveAt(t.clientX, t.clientY);
}, { passive: false });
document.addEventListener('pointerup', () => { catDragEnd(); });
document.addEventListener('touchend', () => { catDragEnd(); });
document.addEventListener('pointercancel', () => { catDragAbort(); });
document.addEventListener('touchcancel', () => { catDragAbort(); });

// 按钮位于弹窗模板内，挂载后才存在，使用事件委托绑定
document.addEventListener('click', e => {
  if (e.target.closest('#btn-manage-sub')) { e.preventDefault(); openCatManage('expense', $('#tx-group').value); }
  if (e.target.closest('#btn-manage-inc-type')) { e.preventDefault(); openCatManage('income', ''); }
  if (e.target.closest('#btn-add-role')) { e.preventDefault(); openRoleModal(); }
});

/* ---------- 自定义收入费用类型 ---------- */
function renderIncTypes(selected) {
  const list = S.settings.incomeFees && S.settings.incomeFees.length ? S.settings.incomeFees : ['进仓费', '打印费'];
  const keep = selected || ($('#inc-type') && $('#inc-type').value);
  $('#inc-type').innerHTML = list.map(s => '<option' + (s === keep ? ' selected' : '') + '>' + esc(s) + '</option>').join('');
  $('#inc-type')._sync && $('#inc-type')._sync();
}

/* ---------- 自定义员工职位 ---------- */
function roleList() {
  const base = (S.settings.roles && S.settings.roles.length) ? S.settings.roles : ROLE_ORDER;
  const list = base.slice();
  S.employees.forEach(e2 => { if (e2.role && !list.includes(e2.role)) list.push(e2.role); });
  return list;
}
function renderRoleOptions(selected) {
  const sel = $('#emp-role');
  if (!sel) return;
  const keep = selected || sel.value;
  sel.innerHTML = '<option value="">请选择</option>' + roleList().map(r => '<option' + (r === keep ? ' selected' : '') + '>' + esc(r) + '</option>').join('');
}
function closeSubcatModal() {
  $('#subcat-mask').classList.add('hidden');
  $('#subcat-modal').innerHTML = '';
}
function openRoleModal() {
  $('#subcat-modal').innerHTML =
    '<div class="modal-head"><h2>新增职位</h2><button class="modal-x" id="btn-subcat-x">&times;</button></div>'
    + '<label style="display:block">职位名称<input type="text" id="subcat-name" autocomplete="off" style="width:100%;margin-top:6px"></label>'
    + '<div class="modal-foot"><button class="ghost" id="btn-subcat-cancel">取消</button><button class="primary" id="btn-role-save">保存</button></div>';
  $('#subcat-mask').classList.remove('hidden');
  $('#btn-subcat-x').addEventListener('click', closeSubcatModal);
  $('#btn-subcat-cancel').addEventListener('click', closeSubcatModal);
  $('#btn-role-save').addEventListener('click', saveRole);
  $('#subcat-name').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveRole(); } });
  $('#subcat-name').focus();
}
async function saveRole() {
  const name = ($('#subcat-name').value || '').trim();
  if (!name) { toast('请输入职位名称'); return; }
  if (roleList().includes(name)) { toast('该职位已存在'); return; }
  const list = (S.settings.roles && S.settings.roles.length ? S.settings.roles.slice() : ROLE_ORDER.slice());
  list.push(name);
  S.settings.roles = list;
  await saveSetting('roles', list);
  renderRoleOptions(name);
  closeSubcatModal();
  toast('已新增职位：' + name);
}

function initTxForm() {
  // 沿用上一笔的分类与日期（金额从空开始，方便录入新一笔）
  const last = S.settings.lastTx || {};
  const groups = ['仓库', '车队', '工资'];
  const group = groups.includes(last.group) ? last.group : '仓库';
  $('#tx-date').value = last.date || todayStr();
  $('#tx-group').value = group;
  $('#tx-amount').value = '';
  $('#tx-note').value = '';
  $('#wrap-tx-date').classList.remove('hidden');
  renderTxSubs();
  if (last.group === group && last.category) {
    const catSel = $('#tx-category');
    if (catSel && Array.from(catSel.options).some(o => o.value === last.category)) catSel.value = last.category;
  }
  renderIncTypes();
  const lastInc = S.settings.lastIncCustomer;
  $('#inc-customer').value = (lastInc && S.customers.some(c => c.id === lastInc)) ? lastInc : '';
  setTxTab('expense');
  // 滚动到顶部（抽屉页的滚动容器是 #modal）
  const mask = $('#modal-mask');
  if (mask) mask.scrollTop = 0;
  const panel = $('#modal');
  if (panel) panel.scrollTop = 0;
}

let txTab = 'expense';
function setTxTab(t) {
  txTab = t;
  const inc = t === 'income';
  const g = $('#tx-group').value;
  $('#seg-expense').classList.toggle('active', !inc);
  $('#seg-income').classList.toggle('active', inc);
  $('#wrap-tx-group').classList.toggle('hidden', inc);
  // 子分类：收入 tab 隐藏；支出 tab 只有仓库/车队才显示（工资无子分类）
  const needSub = !inc && (g === '仓库' || g === '车队');
  $('#wrap-subcategory').classList.toggle('hidden', !needSub);
  $('#wrap-tx-driver').classList.toggle('hidden', inc || g !== '车队');
  $('#wrap-tx-employee').classList.toggle('hidden', inc || g !== '工资');
  $('#wrap-tx-wage-period').classList.toggle('hidden', inc || g !== '工资');
  $('#wrap-inc-customer').classList.toggle('hidden', !inc);
  $('#wrap-inc-type').classList.toggle('hidden', !inc);
  if (inc) renderIncTypes();
  $('#wrap-tx-date').classList.remove('hidden');
}

function openTxForm() {
  const tpl = $('#tx-form-modal');
  const mask = $('#modal-mask');
  $('#modal').innerHTML = tpl.innerHTML;
  // 以右侧滑出的抽屉页展示，而不是居中弹窗
  mask.classList.add('drawer-mode');
  mask.classList.remove('hidden');
  void mask.offsetWidth; // 触发一次重排，让滑入动画生效
  mask.classList.add('open');
  $('#inc-customer').innerHTML = '<option value="">不选客户</option>' + S.customers.map(c => '<option value="' + c.id + '">' + esc(c.name) + '</option>').join('');

  // 把抽屉里的原生 select 全部变成 cust-pick 风格
  pickifySelect($('#tx-group'), { placeholder: '仓库' });
  pickifySelect($('#tx-driver'), { placeholder: '不关联' });
  pickifySelect($('#tx-category'), { placeholder: '选择子分类' });
  pickifySelect($('#inc-type'), { placeholder: '选择费用类型' });

  initTxForm();
  initCustPick({ select: '#inc-customer', btn: '#inc-cust-btn', pop: '#inc-cust-pop', label: '#inc-cust-label', placeholder: '不选客户' });
  initCustPick({ select: '#tx-employee', btn: '#tx-emp-btn', pop: '#tx-emp-pop', label: '#tx-emp-label', placeholder: '选择员工' });
  bindTxFormEvents();
}

// 客户页：添加月账单（应收台账，与收支无关）
function openBillForm() {
  $('#modal').innerHTML = $('#bill-form-modal').innerHTML;
  $('#modal-mask').classList.remove('hidden');
  const prev = $('#bill3-customer').value;
  $('#bill3-customer').innerHTML = S.customers.map(c => '<option value="' + c.id + '">' + esc(c.name) + '</option>').join('');
  const lastC = prev || S.settings.lastBillCustomer;
  if (lastC && S.customers.some(c => c.id === lastC)) $('#bill3-customer').value = lastC;
  initBillCustPick();
  $('#bill3-period').value = monthStr();
  $('#bill3-amount').value = '';
  $('#bill3-note').value = '';
  $('#btn-save-bill3').addEventListener('click', saveBill3);
  $('#bill3-amount').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveBill3(); } });
}

// 把一个已存在的原生 <select> 改造成 cust-pick 风格的下拉
// 下拉弹层按可用空间展开：下方不够时向上翻，并临时放开容器的 overflow，避免被弹窗裁掉
function clearPickOverflow() {}
// 下拉始终向下展开，高度只取「按钮到容器底边」之间的空间，不超出弹窗
function placePickPop(btn, pop) {
  const r = btn.getBoundingClientRect();
  const vh = window.innerHeight || document.documentElement.clientHeight;
  let bottom = vh;
  let p = btn.parentElement;
  while (p && p !== document.body) {
    const cs = getComputedStyle(p);
    if (/(auto|scroll|hidden)/.test(cs.overflowY)) {
      const pr = p.getBoundingClientRect();
      if (pr.height > 0) bottom = Math.min(bottom, pr.bottom);
      break;
    }
    p = p.parentElement;
  }
  const space = bottom - r.bottom - 16;
  pop.classList.remove('up');
  pop.style.maxHeight = Math.max(96, Math.min(320, space)) + 'px';
}
function pickifySelect(selectEl, opts) {
  if (!selectEl || selectEl._pickified) return null;
  // 如果 select 已经在 cust-pick wrapper 里（比如 initCustPick 处理过的），跳过
  if (selectEl.closest('.cust-pick')) return null;
  opts = opts || {};
  const placeholder = opts.placeholder || '选择';

  const id = selectEl.id || ('sel_' + Math.random().toString(36).slice(2, 8));
  selectEl.id = id;

  // 把原 select 从文档流中拿出来，放在 wrapper 里隐藏（保留兄弟元素在父级）
  const wrapper = document.createElement('span');
  wrapper.className = 'cust-pick cust-pick-enhanced';
  selectEl.parentNode.replaceChild(wrapper, selectEl);
  selectEl.classList.add('hidden');
  selectEl.style.display = 'none';
  wrapper.appendChild(selectEl);

  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'cust-pick-btn';
  btn.id = id + '_btn';

  const label = document.createElement('span');
  label.id = id + '_label';
  const caret = document.createElement('span');
  caret.className = 'cust-pick-caret';
  caret.textContent = '▾';
  btn.appendChild(label);
  btn.appendChild(caret);

  const pop = document.createElement('div');
  pop.className = 'cust-pick-pop hidden';
  pop.id = id + '_pop';

  wrapper.insertBefore(btn, selectEl);
  wrapper.appendChild(pop);

  const sync = () => {
    const o = selectEl.options[selectEl.selectedIndex];
    label.textContent = (o && o.value) ? o.textContent : placeholder;
  };
  const renderPop = () => {
    pop.innerHTML = Array.from(selectEl.options).map(o =>
      '<div class="cust-pick-item' + (o.value === selectEl.value ? ' active' : '') + '" data-v="' + esc(o.value) + '">' + esc(o.textContent) + '</div>'
    ).join('') || '<div class="cust-pick-empty">—</div>';
  };

  btn.addEventListener('click', e => {
    e.stopPropagation();
    renderPop();
    if (pop.classList.contains('hidden')) {
      pop.classList.remove('hidden');
      placePickPop(btn, pop);
    } else {
      pop.classList.add('hidden');
      clearPickOverflow();
    }
  });

  pop.addEventListener('click', e => {
    const item = e.target.closest('[data-v]');
    if (!item) return;
    e.preventDefault();
    e.stopPropagation();
    selectEl.value = item.dataset.v;
    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    pop.classList.add('hidden');
    clearPickOverflow();
  });

  // 劫持 .value setter —— 让 JS 代码直接改 select.value 时按钮文字也自动刷新
  try {
    const origDesc = Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value');
    Object.defineProperty(selectEl, 'value', {
      configurable: true,
      enumerable: origDesc.enumerable,
      get: origDesc.get,
      set: function(v) { origDesc.set.call(this, v); sync(); }
    });
  } catch (_) { /* 某些环境无法劫持，忽略 */ }

  sync();
  selectEl._pickified = true;
  selectEl._sync = sync;
  return { wrapper, btn, pop, label, sync };
}

function initCustPick(cfg) {
  const sel = $(cfg.select), btn = $(cfg.btn), pop = $(cfg.pop), label = $(cfg.label);
  if (!sel || !btn) return;
  const sync = () => {
    const o = sel.options[sel.selectedIndex];
    label.textContent = (o && o.value) ? o.textContent : (cfg.placeholder || '选择客户');
  };
  const renderPop = () => {
    const opts = Array.from(sel.options);
    pop.innerHTML = opts.map(o =>
      '<div class="cust-pick-item' + (o.value === sel.value ? ' active' : '') + '" data-v="' + esc(o.value) + '">' + esc(o.textContent) + '</div>'
    ).join('') || '<div class="cust-pick-empty">暂无客户</div>';
  };
  btn.addEventListener('click', e => {
    e.stopPropagation();
    renderPop();
    if (pop.classList.contains('hidden')) {
      pop.classList.remove('hidden');
      placePickPop(btn, pop);
    } else {
      pop.classList.add('hidden');
      clearPickOverflow();
    }
  });
  pop.addEventListener('click', e => {
    const item = e.target.closest('[data-v]');
    if (!item) return;
    e.preventDefault();
    e.stopPropagation();
    sel.value = item.dataset.v;
    sync();
    sel.dispatchEvent(new Event('change', { bubbles: true }));
    pop.classList.add('hidden');
    clearPickOverflow();
  });
  sync();
}
function initBillCustPick() {
  initCustPick({ select: '#bill3-customer', btn: '#bill3-cust-btn', pop: '#bill3-cust-pop', label: '#bill3-cust-label', placeholder: '选择客户' });
}
document.addEventListener('click', e => {
  if (!e.target.closest('.cust-pick')) {
    $$('.cust-pick-pop').forEach(p => p.classList.add('hidden'));
    clearPickOverflow();
  }
});

async function saveBill3() {
  const cid = $('#bill3-customer').value;
  const period = $('#bill3-period').value;
  const amount = round2($('#bill3-amount').value);
  const note = $('#bill3-note').value.trim();
  if (!cid) { toast('请先添加顾客'); return; }
  if (!period) { toast('请选择月份'); return; }
  if (!amount || amount <= 0) { toast('请输入正确金额'); return; }
  const dup = S.bills.some(b => b.customerId === cid && b.period === period);
  if (dup && !confirm('该顾客这个月份已有账单，确定再添加一张吗？')) return;
  const bill = { id: uid(), customerId: cid, feeType: '进仓费', period: period, amount: amount, note: note, billDate: '', createdAt: Date.now() };
  // 有预收余额时自动抵扣这张新账单（钱已在收款时计入收入，这里不再生成收入）
  const c = S.customers.find(x => x.id === cid);
  let usedPrepaid = 0;
  if (c && Number(c.prepaid || 0) > 0) usedPrepaid = Math.min(round2(c.prepaid), amount);
  const nextCustomer = c ? Object.assign({}, c, { lastActiveAt: Date.now() }) : null;
  if (nextCustomer && usedPrepaid > 0) nextCustomer.prepaid = Math.max(0, subtractMoney(nextCustomer.prepaid, usedPrepaid));
  const prepaidPay = usedPrepaid > 0
    ? { id: uid(), billId: bill.id, date: todayStr(), amount: usedPrepaid, note: '预收余额抵扣', createdAt: Date.now(), fromPrepaid: true }
    : null;
  await dbAtomicWrite(['bills', 'customers', 'payments', 'meta'], tx => {
    tx.objectStore('bills').put(bill);
    if (nextCustomer) tx.objectStore('customers').put(nextCustomer);
    if (prepaidPay) tx.objectStore('payments').put(prepaidPay);
    tx.objectStore('meta').put({ id: 'lastBillCustomer', value: cid });
  });
  await loadState();
  closeModal();
  renderBills();
  toast(usedPrepaid > 0 ? ('月账单已添加，预收抵扣 ' + fmtInt(usedPrepaid)) : '月账单已添加（待收）');
}

// 弹窗内容是动态注入的，事件必须在注入后再绑定
function bindTxFormEvents() {
  $('#seg-expense').addEventListener('click', () => setTxTab('expense'));
  $('#seg-income').addEventListener('click', () => setTxTab('income'));
  $('#tx-group').addEventListener('change', renderTxSubs);
  $('#btn-save-tx').addEventListener('click', saveTx);
  ['#tx-amount', '#tx-note'].forEach(sel => {
    $(sel).addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); saveTx(); }
    });
  });
}

// 保存后跳到记录所在月份，滚动定位并高亮新增条目
function revealLedgerRecord(store, id, date) {
  if (currentPage !== 'add') { renderUnpaid(); return; }
  const period = (date || '').slice(0, 7);
  if (period) $('#ledger-month').value = period;
  renderLedger();
  setTimeout(() => {
    const el = document.querySelector('[data-ledger="' + store + ':' + id + '"]');
    if (!el) return;
    el.classList.add('flash-new');
    if (el.scrollIntoView) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setTimeout(() => el.classList.remove('flash-new'), 1800);
  }, 30);
}

async function saveTx() {
  const amount = round2($('#tx-amount').value);
  const note = $('#tx-note').value.trim();
  if (!amount || amount <= 0) { toast('请输入正确金额'); return; }
  if (txTab === 'income') {
    const cid = $('#inc-customer').value;
    const date = $('#tx-date').value;
    if (!date) { toast('请选择日期'); return; }
    const newId = uid();
    const income = { id: newId, date: date, type: $('#inc-type').value, customerId: cid || '', amount: amount, note: note, createdAt: Date.now() };
    const lastTx = Object.assign({}, S.settings.lastTx || {}, { date: date });
    await dbAtomicWrite(['incomes', 'meta'], tx => {
      tx.objectStore('incomes').put(income);
      tx.objectStore('meta').put({ id: 'lastIncCustomer', value: cid || '' });
      tx.objectStore('meta').put({ id: 'lastTx', value: lastTx });
    });
    await loadState();
    closeModal();
    revealLedgerRecord('incomes', newId, date);
    toast(cid ? '收入已保存，计入客户现结收入' : '收入已保存');
    return;
  }
  const date = $('#tx-date').value;
  if (!date) { toast('请选择日期'); return; }
  if (S.expenses.some(r => r.date === date && compareMoney(r.amount, amount) === 0)) {
    if (!confirm(date + ' 已有一笔相同金额的支出，是否重复录入？')) return;
  }
  const group = $('#tx-group').value;
  const needSub = (group === '仓库' || group === '车队');
  const sub = needSub ? ($('#tx-category').value || '') : '';
  const newId = uid();
  const driverId = group === '车队' ? ($('#tx-driver').value || null) : null;
  const employeeId = group === '工资' ? ($('#tx-employee').value || null) : null;
  const wagePeriod = group === '工资' ? (($('#tx-wage-period') && $('#tx-wage-period').value) || (date || '').slice(0, 7)) : null;
  const expense = { id: newId, date: date, category: group, sub: sub, amount: amount, note: note, driverId: driverId, employeeId: employeeId, wagePeriod: wagePeriod, status: null, pendingKind: null, createdAt: Date.now() };
  const newWage = ensureWageForExpense(expense, S.wages);
  const { touched, removed } = applyExpenseToWages(expense, S.wages);
  if (newWage && !touched.includes(newWage)) touched.push(newWage);
  await dbAtomicWrite(['expenses', 'meta', 'wages'], tx => {
    tx.objectStore('expenses').put(expense);
    tx.objectStore('meta').put({ id: 'lastTx', value: { group: group, category: sub, date: date } });
    touched.forEach(w => tx.objectStore('wages').put(w));
    removed.forEach(w => tx.objectStore('wages').delete(w.id));
  });
  await loadState();
  closeModal();
  revealLedgerRecord('expenses', newId, date);
  if (group === '工资' && employeeId && wagePeriod) {
    toast(newWage ? '已保存，并生成 ' + wagePeriod + ' 工资单（应发待补）' : '已保存，并计入 ' + wagePeriod + ' 工资发放');
  } else {
    toast('已保存');
  }
}

let currentLedgerId = null;
$('#ledger-search').addEventListener('input', renderLedger);
$('#ledger-list').addEventListener('click', e => {
  if (e.target.closest('[data-clear-search]')) {
    $('#ledger-search').value = '';
    renderLedger();
    return;
  }
  const item = e.target.closest('[data-ledger]');
  if (!item) return;
  const [store, id] = item.dataset.ledger.split(':');
  const rec = store === 'incomes' ? S.incomes.find(x => x.id === id) : S.expenses.find(x => x.id === id);
  if (!rec) return;
  currentLedgerId = { store: store, id: id };
  if (store === 'expenses') { openExpenseDetail(rec); return; }
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>收入详情</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<div class="kv"><span>客户</span><b>' + esc(custName(rec.customerId) || '未选客户') + '</b></div>'
    + '<div class="kv"><span>费用类型</span><b>' + esc(rec.type || '—') + '</b></div>'
    + '<div class="form-grid" style="margin-top:12px;margin-bottom:0">'
    + '<label>日期 <input type="date" id="le-date" value="' + (rec.date || '') + '"></label>'
    + '<label>金额（元） <input type="number" id="le-amount" min="0.01" step="0.01" inputmode="decimal" value="' + rec.amount + '"></label>'
    + '<label class="span2">备注 <input type="text" id="le-note" value="' + esc(rec.note || '') + '"></label>'
    + '</div>'
    + '<button class="primary" id="btn-ledger-save" style="margin-top:12px">保存修改</button>'
    + '<div class="modal-foot"><button class="ghost danger" id="btn-ledger-del">删除这条记录</button></div>';
  $('#modal-mask').classList.remove('hidden');
});

/* 支出详情：可直接改主分类、子分类，切换主分类时重建弹窗并保留已填内容 */
function expenseDraft(rec) {
  return {
    date: rec.date || '',
    amount: rec.amount,
    note: rec.note || '',
    group: rec.category || '仓库',
    sub: rec.sub || '',
    driverId: rec.driverId || '',
    employeeId: rec.employeeId || '',
    wagePeriod: rec.wagePeriod || (rec.date || '').slice(0, 7)
  };
}
function openExpenseDetail(rec, draft) {
  const d = draft || expenseDraft(rec);
  const pending = rec.status === 'pending';
  const kind = rec.pendingKind === 'payable' ? 'payable' : 'reimb';
  const pendLabel = kind === 'payable' ? '挂账' : '待报销';
  const payLabel = kind === 'payable' ? '登记付款' : '确认报销';
  const groups = ['仓库', '车队', '工资'];
  if (d.group && !groups.includes(d.group)) groups.push(d.group);  // 历史分类（如「其他」）保留可选
  const subs = (S.settings.catGroups[d.group] || []).slice();
  if (d.sub && !subs.includes(d.sub)) subs.unshift(d.sub);
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>支出详情' + (pending ? ' <span class="badge badge-warn">' + pendLabel + '</span>' : '') + '</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<div class="form-grid" style="margin-top:12px;margin-bottom:0">'
    + '<div class="field">主分类 <select id="le-group">' + groups.map(g => '<option value="' + esc(g) + '"' + (g === d.group ? ' selected' : '') + '>' + esc(g) + '</option>').join('') + '</select></div>'
    + (d.group === '工资' ? '' : '<div class="field">子分类 <select id="le-sub">' + subs.map(s => '<option value="' + esc(s) + '"' + (s === d.sub ? ' selected' : '') + '>' + esc(s) + '</option>').join('') + '</select></div>')
    + '<label' + (pending ? ' class="span2"' : '') + '>日期 <input type="date" id="le-date" value="' + esc(d.date) + '"' + (pending ? ' disabled' : '') + '></label>'
    + '<label>金额（元） <input type="number" id="le-amount" min="0.01" step="0.01" inputmode="decimal" value="' + esc(d.amount) + '"></label>'
    + '<label class="span2">备注 <input type="text" id="le-note" value="' + esc(d.note) + '"></label>'
    + (d.group === '车队' ? '<div class="field span2">司机 <select id="le-driver">' + driverOptions(d.driverId) + '</select></div>' : '')
    + (d.group === '工资' ? '<div class="field">员工 <select id="le-employee">' + empOptions(d.employeeId) + '</select></div>' : '')
    + (d.group === '工资' ? '<label>工资月份 <input type="month" id="le-wage-period" value="' + esc(d.wagePeriod) + '"></label>' : '')
    + '</div>'
    + '<button class="primary" id="btn-ledger-save" style="margin-top:12px">保存修改</button>'
    + (pending
      ? '<div class="inline-form" style="margin-top:12px"><input type="date" id="ledger-pay-date" value="' + todayStr() + '"><button class="primary small" id="btn-ledger-pay">' + payLabel + '</button></div>'
        + '<p class="muted" style="margin-top:8px">确认后计入所选日期的支出统计（原挂账日期为 ' + esc(rec.date || '—') + '）</p>'
      : '')
    + '<div class="modal-foot"><button class="ghost danger" id="btn-ledger-del">删除这条记录</button></div>';
  $('#modal-mask').classList.remove('hidden');
  pickifySelect($('#le-group'), { placeholder: '仓库' });
  pickifySelect($('#le-sub'), { placeholder: '选择子分类' });
  pickifySelect($('#le-driver'), { placeholder: '不关联' });
  pickifySelect($('#le-employee'), { placeholder: '不关联' });
  const groupEl = $('#le-group');
  if (groupEl) groupEl.addEventListener('change', () => {
    const g = groupEl.value;
    openExpenseDetail(rec, {
      group: g,
      sub: g === '工资' ? '' : ((S.settings.catGroups[g] || [])[0] || ''),
      date: $('#le-date') ? $('#le-date').value : d.date,
      amount: $('#le-amount') ? $('#le-amount').value : d.amount,
      note: $('#le-note') ? $('#le-note').value : d.note,
      driverId: $('#le-driver') ? $('#le-driver').value : '',
      employeeId: $('#le-employee') ? $('#le-employee').value : '',
      wagePeriod: $('#le-wage-period') ? $('#le-wage-period').value : d.wagePeriod
    });
  });
}


// FAB 打开新增表单
$('#fab-add').addEventListener('click', openTxForm);
$('#card-add-bill').addEventListener('click', () => {
  openBillForm();
});

// 月份切换
$('#ledger-month').addEventListener('change', function () {
  renderLedger();
  if (!$('#stats-page').classList.contains('hidden')) renderStatsPage();
});
$('#ledger-month').addEventListener('click', function () {
  if (this.showPicker) {
    try { this.showPicker(); } catch (_) {}
  }
});
function shiftMonth(delta) {
  const [y, m] = ($('#ledger-month').value || todayStr().slice(0, 7)).split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  $('#ledger-month').value = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
  renderLedger();
}
// 滚到底部再往下 → 上个月；滚到顶部再往上 → 下个月
(function ledgerSwipe() {
  const THRESHOLD = 70;
  let startY = 0, startX = 0, tracking = false, lastJump = 0;
  const scroller = () => document.scrollingElement || document.documentElement;
  const atBottom = () => {
    const s = scroller();
    return s.scrollTop + window.innerHeight >= s.scrollHeight - 4;
  };
  const atTop = () => scroller().scrollTop <= 2;
  const canJump = () => Date.now() - lastJump > 700;

  window.addEventListener('touchstart', e => {
    if (!document.getElementById('page-add').classList.contains('active')) return;
    if (e.touches.length !== 1) return;
    startY = e.touches[0].clientY;
    startX = e.touches[0].clientX;
    tracking = true;
  }, { passive: true });

  window.addEventListener('touchend', e => {
    if (!tracking) return;
    tracking = false;
    if (!document.getElementById('page-add').classList.contains('active')) return;
    const t = e.changedTouches[0];
    const dy = t.clientY - startY;
    const dx = t.clientX - startX;
    if (Math.abs(dx) > Math.abs(dy)) return;      // 横向滑动忽略
    if (Math.abs(dy) < THRESHOLD) return;
    if (!canJump()) return;
    if (atBottom() && dy < 0) {                   // 到底后继续往下滑 → 上个月
      lastJump = Date.now();
      shiftMonth(-1);
      window.scrollTo(0, 0);
    } else if (atTop() && dy > 0) {               // 到顶后继续往上拉 → 下个月
      lastJump = Date.now();
      shiftMonth(1);
      window.scrollTo(0, 0);
    }
  }, { passive: true });

  // 电脑端：鼠标滚轮在边界继续滚动同样切月
  window.addEventListener('wheel', e => {
    if (!document.getElementById('page-add').classList.contains('active')) return;
    if (!canJump()) return;
    if (atBottom() && e.deltaY > 0) {
      lastJump = Date.now();
      shiftMonth(-1);
      window.scrollTo(0, 0);
    } else if (atTop() && e.deltaY < 0) {
      lastJump = Date.now();
      shiftMonth(1);
      window.scrollTo(0, 0);
    }
  }, { passive: true });
})();

/* ---------- 应收账单 ---------- */
function renderBills() {
  // 固定只展示待收（含部分收款）的账单
  const list = S.bills.slice()
    .sort((a, b) => b.period.localeCompare(a.period) || (b.billDate || '').localeCompare(a.billDate || ''))
    .filter(b => ['unpaid', 'partial'].includes(billState(b).key));

  // 按顾客折叠分组（组头含客户信息），默认收起
  const billCardHtml = b => {
    const st = billState(b);
    const ist = invState(b);
    const periodText = b.period ? b.period.replace('-', '年') + '月' : '未设账期';
    return '<div class="item-card" data-bill="' + b.id + '">'
      + '<div class="ic-main">'
      + '<div class="ic-title"><span class="badge badge-' + stBadge(st.key) + '">' + st.label + '</span><span class="badge badge-' + invBadge(ist.key) + '">' + ist.label + '</span></div>'
      + '<div class="ic-sub">' + esc(periodText) + ' · 已收 ' + fmtInt(paidOf(b.id)) + (Number(b.writeOff || 0) > 0 ? ' · 减免 ' + fmtInt(b.writeOff) : '') + '</div>'
      + '</div>'
      + '<div class="ic-right"><div class="ic-amt">' + fmtInt(b.amount) + '</div><div class="ic-sub2">待收 ' + fmtInt(st.remaining) + '</div></div>'
      + '</div>';
  };
  // 默认展示所有客户，无待收账单的客户显示「全部已结清」
  // 客户排序：最近新增月账单或登记收款的客户在前，其余按创建顺序
  const lastBillAt = {};
  S.bills.forEach(b => { lastBillAt[b.customerId] = Math.max(lastBillAt[b.customerId] || 0, Number(b.createdAt) || 0); });
  const billCust = {};
  S.bills.forEach(b => { billCust[b.id] = b.customerId; });
  S.payments.forEach(p => {
    const cid = p.customerId || billCust[p.billId];
    if (!cid || !lastBillAt[cid]) return;
    lastBillAt[cid] = Math.max(lastBillAt[cid] || 0, Number(p.createdAt) || (Date.parse(p.date) || 0));
  });
  const order = S.customers
    .map((c, i) => ({ id: c.id, at: Math.max(lastBillAt[c.id] || 0, Number(c.lastActiveAt) || 0), i }))
    .sort((a, b) => (b.at - a.at) || (a.i - b.i))
    .map(c => c.id);
  list.forEach(b => { if (!order.includes(b.customerId)) order.push(b.customerId); });
  const yearReceived = {};
  yearIncomeRows().forEach(r => { yearReceived[r.cid] = r.amount; });
  const html = order.map(cid => {
    const bills = list.filter(b => b.customerId === cid);
    const sum = { remaining: sumMoney(bills.map(b => billState(b).remaining)) };
    const isOpen = expandedBillGroups.has(cid);
    // 展开后按账期年份分组，跨年时旧账与新账分层，避免被新月份盖住
    const years = [];
    bills.forEach(b => {
      const y = /^\d{4}/.test(b.period || '') ? b.period.slice(0, 4) : '未设账期';
      let g = years[years.length - 1];
      if (!g || g.year !== y) { g = { year: y, bills: [] }; years.push(g); }
      g.bills.push(b);
    });
    const innerHtml = years.map(g => {
      const rem = sumMoney(g.bills.map(b => billState(b).remaining));
      return '<div class="bill-year-head"><span class="bill-year-label">' + esc(g.year) + (g.year.length === 4 ? ' 年' : '') + '</span>'
        + '<span>' + g.bills.length + ' 笔 · 待收 ' + fmtInt(rem) + '</span></div>'
        + g.bills.map(billCardHtml).join('');
    }).join('');
    return '<div class="bill-group">'
      + '<div class="item-card bill-group-head" data-group="' + cid + '">'
      + '<div class="bill-group-top"><div class="ic-title bill-group-name">' + esc(custName(cid)) + '</div><div class="ic-sub2 bill-group-toggle">' + (isOpen ? '收起 ▲' : '展开 ▼') + '</div></div>'
      + '<div class="bill-group-summary">'
      + '<div class="bill-group-stat"><span>本年已收</span><strong>' + fmtInt(yearReceived[cid] || 0) + '</strong></div>'
      + '<div class="bill-group-stat"><span>待收金额</span><strong class="' + (sum.remaining > 0 ? 'neg' : '') + '">' + fmtInt(sum.remaining > 0 ? sum.remaining : 0) + '</strong></div>'
      + '</div>'
      + '</div>'
      + (isOpen ? '<div class="bill-group-inner">' + innerHtml + '<div class="group-foot"><button class="ghost small" data-custdetail="' + cid + '">账单明细</button><button class="ghost small" data-custinfo="' + cid + '">收费标准</button></div></div>' : '')
      + '</div>';
  }).join('') || '<div class="empty" style="padding:18px;text-align:center;color:var(--muted)">暂无客户，点上方「客户管理」添加</div>';
  $('#bills-list').innerHTML = html;
  renderUnpaid();
}
const expandedBillGroups = new Set();

$('#bills-list').addEventListener('click', e => {
  const head = e.target.closest('.bill-group-head');
  if (head) {
    const cid = head.dataset.group;
    if (expandedBillGroups.has(cid)) expandedBillGroups.delete(cid);
    else expandedBillGroups.add(cid);
    renderBills();
    return;
  }
  const tr = e.target.closest('.item-card[data-bill]');
  if (tr) { openBillModal(tr.dataset.bill); return; }
  const cd = e.target.closest('[data-custdetail]');
  if (cd) { openCustDetail(cd.dataset.custdetail); return; }
  const ci = e.target.closest('[data-custinfo]');
  if (ci) openCustInfoModal(ci.dataset.custinfo);
});

/* ---------- 账单详情弹窗 ---------- */
let currentBillId = null;

// 收款、对应收入、客户活动时间和手动待收调整必须作为一个业务整体提交。
async function addBillPayment(bill, amount, date, note) {
  const amt = round2(amount);
  if (!(amt > 0)) return null;
  const pay = { id: uid(), billId: bill.id, date: date, amount: amt, note: note || '', createdAt: Date.now() };
  const income = { id: uid(), date: date, type: '账单收款', customerId: bill.customerId, amount: amt, note: note, billId: bill.id, paymentId: pay.id, createdAt: Date.now() };
  const rcust = S.customers.find(x => x.id === bill.customerId);
  const nextCustomer = rcust ? Object.assign({}, rcust, { lastActiveAt: Date.now() }) : null;
  const nextBill = Object.assign({}, bill);
  let updateBill = false;
  if (nextBill.remainingOverride !== undefined && nextBill.remainingOverride !== null && isFinite(Number(nextBill.remainingOverride))) {
    nextBill.remainingOverride = Math.max(0, subtractMoney(nextBill.remainingOverride, amt));
    const naturalAfter = Math.max(0, subtractMoney(billBase(nextBill), addMoney(paidOf(nextBill.id), amt)));
    if (nextBill.remainingOverride <= 0 || compareMoney(nextBill.remainingOverride, naturalAfter) === 0) delete nextBill.remainingOverride;
    updateBill = true;
  }
  await dbAtomicWrite(['payments', 'incomes', 'bills', 'customers'], tx => {
    tx.objectStore('payments').put(pay);
    tx.objectStore('incomes').put(income);
    if (updateBill) tx.objectStore('bills').put(nextBill);
    if (nextCustomer) tx.objectStore('customers').put(nextCustomer);
  });
  return pay;
}


function openBillModal(billId) {
  const b = S.bills.find(x => x.id === billId);
  if (!b) return;
  currentBillId = billId;
  const st = billState(b);
  const ist = invState(b);
  const invs = S.invoices.filter(i => i.billId === b.id).sort((a, b2) => a.date.localeCompare(b2.date));
  const pays = S.payments.filter(p => p.billId === b.id).sort((a, b2) => a.date.localeCompare(b2.date));

  $('#modal').innerHTML =
    '<div class="modal-head"><h2>' + esc(custName(b.customerId)) + ' · ' + esc(b.period) + ' 账单</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<div class="kv"><span>应收</span><b>' + fmtInt(b.amount) + ' <button class="link-btn" id="btn-edit-bill">修改</button></b></div>'
    + (Number(b.writeOff || 0) > 0 ? '<div class="kv"><span>减免</span><b class="muted">' + fmtInt(b.writeOff) + '</b></div>' : '')
    + '<div class="kv"><span>已收 / 待收</span><b>' + fmtInt(paidOf(b.id)) + ' / <span class="strong">' + fmtInt(st.remaining) + '</span></b></div>'
    + (st.overpaid > 0 ? '<div class="kv"><span>多收</span><b class="muted">' + fmtInt(st.overpaid) + '（收款合计超出应收）</b></div>' : '')
    + '<div class="kv"><span>收款状态</span><b><span class="badge badge-' + stBadge(st.key) + '">' + st.label + '</span></b></div>'
    + '<div class="kv"><span>开票状态</span><b><span class="badge badge-' + invBadge(ist.key) + '">' + ist.label + '</span></b></div>'
    + '<div class="kv"><span>已开票 / 待开</span><b>' + fmtInt(ist.invoiced) + ' / <span class="strong">' + fmtInt(ist.remaining) + '</span></b></div>'
    + '<div class="sub-title">收款记录</div>'
    + '<table class="mini-table"><thead><tr><th>日期</th><th>金额</th><th>备注</th><th></th></tr></thead><tbody>'
    + (pays.map(p => '<tr><td>' + (p.date || '—') + '</td><td>' + fmtInt(p.amount) + '</td><td>' + esc(p.note || '') + '</td>'
        + '<td><button class="link-btn danger" data-delpay="' + p.id + '">删除</button></td></tr>').join('')
      || '<tr><td colspan="4" class="empty">还没有收款</td></tr>')
    + '</tbody></table>'
    + (st.key !== 'settled'
      ? '<div class="inline-form">'
        + '<input type="date" id="pay-date" value="' + todayStr() + '">'
        + '<input type="number" id="pay-amount" placeholder="金额" step="0.01" min="0.01" value="' + (st.remaining > 0 ? st.remaining : '') + '">'
        + '<input type="text" id="pay-note" placeholder="备注（选填）">'
        + '<button class="primary small" id="btn-add-pay">登记收款</button></div>'
        + '<p class="muted" style="margin-top:8px">登记收款后自动在「记一笔」生成收入流水</p>'
      : '<p class="muted" style="margin-top:8px">账单已结清</p>')
    + '<div class="sub-title">开票记录</div>'
    + '<table class="mini-table"><thead><tr><th>日期</th><th>开票金额</th><th></th></tr></thead><tbody>'
    + (invs.map(v => '<tr><td>' + (v.date || '—') + '</td><td>' + fmtInt(Number(v.amount) > 0 ? v.amount : billBase(b)) + '</td>'
        + '<td><button class="link-btn danger" data-delinv="' + v.id + '">删除</button></td></tr>').join('')
      || '<tr><td colspan="3" class="empty">还没有开票</td></tr>')
    + '</tbody></table>'
    + (ist.key !== 'done'
      ? '<div class="inline-form">'
        + '<input type="number" id="inv-amount" placeholder="开票金额" step="0.01" min="0.01" inputmode="decimal" value="' + (ist.remaining > 0 ? ist.remaining : '') + '">'
        + '<input type="date" id="inv-date" value="' + todayStr() + '">'
        + '<button class="primary small" id="btn-add-inv">登记开票</button></div>'
      : '<p class="muted" style="margin-top:8px">发票已全部开完</p>')
    + '<div class="modal-foot">'
    + (st.remaining > 0 ? '<button class="ghost" id="btn-writeoff">差额核销 ' + fmtInt(st.remaining) + '</button>' : '')
    + '<button class="ghost danger" id="btn-del-bill">删除整张账单</button></div>';
  $('#modal-mask').classList.remove('hidden');
}

function closeModal() {
  $('#modal').classList.remove('modal-tall');
  const mask = $('#modal-mask');
  currentBillId = null; currentWageId = null;
  if (mask.classList.contains('drawer-mode')) {
    // 抽屉页先滑出再隐藏
    mask.classList.remove('open');
    setTimeout(() => { mask.classList.add('hidden'); mask.classList.remove('drawer-mode'); }, 240);
    return;
  }
  mask.classList.add('hidden');
}
$('#modal-mask').addEventListener('click', e => { if (e.target.id === 'modal-mask') closeModal(); });

// 弹窗打开时锁定页面滚动，关闭后恢复（含抽屉滑出动画）
function syncBodyScrollLock() {
  const locked = ['#modal-mask', '#subcat-mask'].some(sel => {
    const el = $(sel);
    return el && !el.classList.contains('hidden');
  });
  document.body.classList.toggle('modal-open', locked);
}
['#modal-mask', '#subcat-mask'].forEach(sel => {
  const el = $(sel);
  if (el) new MutationObserver(syncBodyScrollLock).observe(el, { attributes: true, attributeFilter: ['class'] });
});

/* 软键盘：--vvh 为可视视口高度，--kbh 为键盘高度
   安卓开启边到边后系统不再缩放 WebView，visualViewport 也不会随键盘收缩，
   因此 APK 内的键盘高度必须由 Capacitor Keyboard 插件上报；网页端则回退到 visualViewport */
function keyboardHeight() {
  const v = parseFloat(document.documentElement.style.getPropertyValue('--kbh'));
  return Number.isFinite(v) ? v : 0;
}
function visibleHeight() {
  const vv = window.visualViewport;
  return Math.min((vv && vv.height) || window.innerHeight, window.innerHeight) - keyboardHeight();
}
function syncViewportHeight() {
  const h = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
  document.documentElement.style.setProperty('--vvh', Math.round(h) + 'px');
}
// 输入框被键盘挡住时才滚到可见区中间，避免每次聚焦都跳一下
function scrollFieldIntoView(el) {
  if (!el || !document.contains(el)) return;
  syncViewportHeight();
  const box = el.getBoundingClientRect();
  const visible = visibleHeight();
  if (box.bottom > visible - 12 || box.top < 8) {
    try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (_) { el.scrollIntoView(); }
  }
}
function setKeyboardHeight(px) {
  const h = Math.max(0, Math.round(Number(px) || 0));
  document.documentElement.style.setProperty('--kbh', h + 'px');
  document.body.classList.toggle('kb-open', h > 0);
  if (h > 0) setTimeout(() => scrollFieldIntoView(document.activeElement), 120);
}
syncViewportHeight();
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', syncViewportHeight);
  window.visualViewport.addEventListener('scroll', syncViewportHeight);
}
window.addEventListener('resize', syncViewportHeight);
window.addEventListener('orientationchange', () => setTimeout(syncViewportHeight, 300));
document.addEventListener('focusin', e => {
  const el = e.target;
  if (!el || !/^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName)) return;
  setTimeout(() => scrollFieldIntoView(el), 300);
});
(function bindNativeKeyboard() {
  const P = window.Capacitor && window.Capacitor.Plugins;
  const kb = P && P.Keyboard;
  if (!kb || !kb.addListener) return;
  const onShow = info => setKeyboardHeight(info && info.keyboardHeight);
  const onHide = () => setKeyboardHeight(0);
  try {
    kb.addListener('keyboardWillShow', onShow);
    kb.addListener('keyboardDidShow', onShow);
    kb.addListener('keyboardWillHide', onHide);
    kb.addListener('keyboardDidHide', onHide);
  } catch (_) {}
})();
syncBodyScrollLock();

const handleModalClick = async e => {
  const t = e.target;
  if (t.closest('[data-close]')) { closeModal(); return; }

  if (t.id === 'btn-unassigned-all') {
    const cid = $('#unassigned-cust').value;
    if (!cid) { toast('请先选择客户'); return; }
    const { incomes, bills } = unassignedRecords(custStatsPeriod());
    await assignUnassigned(cid, incomes.map(i => ({ kind: 'income', id: i.id })).concat(bills.map(b => ({ kind: 'bill', id: b.id }))));
    return;
  }
  if (t.classList.contains('unassigned-assign')) {
    const cid = $('#unassigned-cust').value;
    if (!cid) { toast('请先选择客户'); return; }
    await assignUnassigned(cid, [{ kind: t.dataset.kind, id: t.dataset.rid }]);
    return;
  }

  if (t.id === 'btn-add-emp') {
    const name = $('#emp-name').value.trim();
    const role = $('#emp-role').value;
    if (!name) { toast('请输入员工姓名'); return; }
    if (!role) { toast('请选择职位'); return; }
    if (S.employees.some(e2 => e2.name === name)) { toast('员工已存在'); return; }
    await dbPut('employees', { id: uid(), name: name, role: role, active: true, createdAt: Date.now() });
    await loadState();
    $('#emp-name').value = '';
    $('#emp-role').value = '';
    renderEmpList();
    toast('员工已添加');
    return;
  }
  if (t.dataset.editEmp) {
    openEmpEdit(t.dataset.editEmp);
    return;
  }
  if (t.id === 'btn-save-emp') {
    const emp = S.employees.find(x => x.id === currentEmpEditId);
    if (!emp) return;
    const name = $('#emp-edit-name').value.trim();
    const role = $('#emp-edit-role').value;
    if (!name) { toast('请输入员工姓名'); return; }
    if (!role) { toast('请选择职位'); return; }
    if (S.employees.some(e2 => e2.name === name && e2.id !== emp.id)) { toast('员工已存在'); return; }
    emp.name = name;
    emp.role = role;
    emp.active = $('#emp-edit-active').value === '1';
    emp.lastActiveAt = Date.now();
    await dbPut('employees', emp);
    await loadState();
    closeModal();
    currentEmpEditId = null;
    renderEmpList();
    renderWageList();
    toast('员工已更新');
    return;
  }
  if (t.dataset.delEmp) {
    const emp = S.employees.find(x => x.id === t.dataset.delEmp);
    if (!emp) return;
    if (S.wages.some(w => w.employeeId === emp.id)) { alert('该员工已有工资单记录，不能删除；可设为离职'); return; }
    if (!confirm('确定删除员工「' + emp.name + '」？')) return;
    await dbDel('employees', emp.id);
    await loadState();
    renderEmpList();
    toast('员工已删除');
    return;
  }
  if (t.id === 'btn-gen-wages') {
    const period = $('#wage-period').value;
    if (!period) { toast('请选择工资月份'); return; }
    const empId = $('#wage-emp-select').value;
    if (!empId) { toast('请选择员工'); return; }
    const amount = Math.round(Number($('#wage-amount').value) || 0);
    const absence = Math.max(0, Math.round(Number($('#wage-absence').value) || 0));
    if (S.wages.some(w => w.employeeId === empId && w.period === period)) { toast('该员工本月工资已生成'); return; }
    await dbPut('wages', { id: uid(), employeeId: empId, period: period, amount: amount, absence: absence, absenceDates: [], paidDate: null, payments: [], createdAt: Date.now() });
    await loadState();
    closeModal();
    renderWageList();
    toast('已生成 ' + empName(empId) + ' ' + period + ' 工资');
    return;
  }

  if (t.id === 'btn-gen-wages-all') {
    const period = $('#wage-period').value;
    if (!period) { toast('请选择工资月份'); return; }
    const todo = S.employees.filter(e2 => e2.active && !S.wages.some(w => w.employeeId === e2.id && w.period === period));
    if (!todo.length) { toast('在职员工本月工资均已生成'); return; }
    if (!confirm('为 ' + todo.length + ' 位在职员工生成 ' + period + ' 工资单？\n应发沿用上一张工资单金额，没有则留空待补。')) return;
    const rows = todo.map(e2 => {
      const prev = S.wages.filter(w => w.employeeId === e2.id && (w.period || '') < period)
        .sort((a, b) => b.period.localeCompare(a.period))[0];
      return { id: uid(), employeeId: e2.id, period: period, amount: prev ? Number(prev.amount) || 0 : 0, absence: 0, absenceDates: [], paidDate: null, payments: [], createdAt: Date.now() };
    });
    await dbAtomicWrite(['wages'], tx => { rows.forEach(w => tx.objectStore('wages').put(w)); });
    await loadState();
    closeModal();
    renderWageList();
    toast('已批量生成 ' + rows.length + ' 张工资单');
    return;
  }

  if (t.id === 'btn-add-cust') {
    const name = $('#cust-name').value.trim();
    if (!name) { toast('请输入客户名称'); return; }
    if (S.customers.some(c => c.name === name)) { toast('客户已存在'); return; }
    await dbPut('customers', { id: uid(), name: name, business: $('#cust-business').value.trim(), pricing: { cash: $('#cust-pricing-cash').value.trim(), monthly: $('#cust-pricing-monthly').value.trim() }, createdAt: Date.now() });
    await loadState();
    closeModal();
    renderBills();
    toast('客户已添加');
    $('#card-cust-manage').click(); // 刷新客户管理页
    return;
  }
  if (t.closest('[data-rencust-modal]')) {
    openCustEdit(t.closest('[data-rencust-modal]').dataset.rencustModal);
    return;
  }
  if (t.id === 'btn-cust-rename-save') {
    const cid = t.dataset.custId;
    const c = S.customers.find(x => x.id === cid);
    if (!c) return;
    const name = $('#cust-rename').value.trim();
    if (!name) { toast('请输入客户名称'); return; }
    if (S.customers.some(x => x.name === name && x.id !== cid)) { toast('客户已存在'); return; }
    await dbPut('customers', Object.assign({}, c, { name: name, contact: $('#cust-contact-edit').value.trim(), business: $('#cust-business-edit').value.trim(), pricing: { cash: $('#cust-pricing-cash-edit').value.trim(), monthly: $('#cust-pricing-monthly-edit').value.trim() } }));
    await loadState();
    closeModal();
    renderBills();
    toast('已保存');
    $('#card-cust-manage').click(); // 刷新客户管理页
    return;
  }
  if (t.closest('[data-delcust-modal]')) {
    const del = t.closest('[data-delcust-modal]');
    const cid = del.dataset.delcustModal;
    const c = S.customers.find(x => x.id === cid);
    if (!c) return;
    const used = S.incomes.some(i => i.customerId === cid) || S.bills.some(b => b.customerId === cid);
    if (used) { toast('该客户已有收入/账单记录，不能删除'); return; }
    if (!confirm('确定删除客户「' + c.name + '」？')) return;
    await dbDel('customers', cid);
    await loadState();
    renderBills();
    $('#card-cust-manage').click(); // 刷新客户管理页
    return;
  }

  if (t.id === 'btn-add-pay') {
    const date = $('#pay-date').value || todayStr();
    const amount = round2($('#pay-amount').value);
    const note = $('#pay-note').value.trim();
    if (!amount || amount <= 0) { toast('请输入正确金额'); return; }
    const bill = S.bills.find(x => x.id === currentBillId);
    if (!bill) return;
    // 收款与对应收入流水在同一事务中生成，删除收款时仍会联动删除。
    await addBillPayment(bill, amount, date, note);
    await loadState();
    openBillModal(currentBillId);
    renderBills();
    toast('收款已登记，收入已计入记一笔');
    return;
  }
  if (t.id === 'btn-edit-bill') {
    if (currentBillId) openBillEditModal(currentBillId);
    return;
  }
  // 差额核销（抹零）：把剩余待收记为减免，账单置为已结清
  if (t.id === 'btn-writeoff') {
    const bill = S.bills.find(x => x.id === currentBillId);
    if (!bill) return;
    const st = billState(bill);
    const rem = st.remaining;
    if (!(rem > 0)) return;
    const beforeOff = Math.max(0, round2(bill.writeOff || 0));
    const nextOff = LedgerCore.getWriteOffAmount(bill, S.payments);
    const addedOff = Math.max(0, subtractMoney(nextOff, beforeOff));
    const tip = addedOff > 0
      ? '把待收 ' + fmtInt(rem) + ' 记为减免（抹零），这张账单将置为已结清？'
      : '实收已覆盖应收，将清除手动待收并置为已结清？';
    if (!confirm(tip)) return;
    if (nextOff > 0) bill.writeOff = nextOff; else delete bill.writeOff;
    delete bill.remainingOverride;
    await dbPut('bills', bill);
    await loadState();
    openBillModal(currentBillId);
    renderBills();
    toast(addedOff > 0 ? '已核销 ' + fmtInt(addedOff) : '待收已按实收清零');
    return;
  }
  if (t.dataset.delpay) {
    if (!confirm('删除这笔收款？「记一笔」中对应的收入将一并删除。')) return;
    const delPay = S.payments.find(p => p.id === t.dataset.delpay);
    const delBill = S.bills.find(x => x.id === currentBillId);
    const relatedIncomes = S.incomes.filter(i => i.paymentId === t.dataset.delpay);
    const nextBill = delBill ? Object.assign({}, delBill) : null;
    let updateBill = false;
    // 若账单被手动设置过待收金额，删除收款后同步回补该待收金额；封顶为账单金额，避免翻倍
    if (delPay && nextBill && nextBill.remainingOverride !== undefined && nextBill.remainingOverride !== null && isFinite(Number(nextBill.remainingOverride))) {
      nextBill.remainingOverride = Math.min(
        billBase(nextBill),
        addMoney(nextBill.remainingOverride, delPay.amount)
      );
      const naturalAfter = Math.max(0, subtractMoney(billBase(nextBill), subtractMoney(paidOf(nextBill.id), delPay.amount)));
      if (compareMoney(nextBill.remainingOverride, naturalAfter) === 0) delete nextBill.remainingOverride;
      updateBill = true;
    }
    await dbAtomicWrite(['incomes', 'payments', 'bills'], tx => {
      for (const inc of relatedIncomes) tx.objectStore('incomes').delete(inc.id);
      tx.objectStore('payments').delete(t.dataset.delpay);
      if (updateBill) tx.objectStore('bills').put(nextBill);
    });
    await loadState();
    openBillModal(currentBillId);
    renderBills();
    return;
  }
  if (t.id === 'btn-add-inv') {
    const amount = round2($('#inv-amount').value);
    const date = $('#inv-date').value;
    if (!amount || amount <= 0) { toast('请输入正确金额'); return; }
    await dbPut('invoices', { id: uid(), billId: currentBillId, invoiceNo: '', amount: amount, date: date, createdAt: Date.now() });
    await loadState();
    openBillModal(currentBillId);
    renderBills();
    toast('开票已登记');
    return;
  }
  if (t.dataset.delinv) {
    if (!confirm('删除这条发票记录？')) return;
    await dbDel('invoices', t.dataset.delinv);
    await loadState();
    openBillModal(currentBillId);
    renderBills();
    return;
  }
  if (t.id === 'btn-del-bill') {
    if (!confirm('删除账单将同时删除它的收款、发票记录及记一笔中生成的收入，确定吗？')) return;
    const bid = currentBillId;
    await dbAtomicWrite(['incomes', 'payments', 'invoices', 'bills'], tx => {
      for (const inc of S.incomes.filter(i => i.billId === bid)) tx.objectStore('incomes').delete(inc.id);
      for (const p of S.payments.filter(p => p.billId === bid)) tx.objectStore('payments').delete(p.id);
      for (const iv of S.invoices.filter(i => i.billId === bid)) tx.objectStore('invoices').delete(iv.id);
      tx.objectStore('bills').delete(bid);
    });
    await loadState();
    closeModal();
    renderBills();
    toast('账单已删除');
  }

  if (t.id === 'btn-wage-amount-save') {
    const w = S.wages.find(x => x.id === currentWageId);
    if (!w) return;
    const input = $('#wage-amount-edit');
    const raw = String(input.value || '').trim();
    const val = Math.round(Number(raw) || 0);
    if (!raw || val <= 0) { toast('应发金额需大于 0'); input.value = Number(w.amount) || ''; return; }
    if (val === (Number(w.amount) || 0)) return;
    w.amount = val;
    await dbPut('wages', w);
    await loadState();
    refreshWageModalSections();
    renderWages();
    toast('应发金额已更新');
    return;
  }
  if (t.id === 'btn-wage-sync-run') {
    const items = pendingWageSyncItems();
    if (!items.length) { closeModal(); toast('没有需要同步的工资支出'); return; }
    const bad = $$('#modal [data-sync-idx]').some(inp => {
      const i = Number(inp.dataset.syncIdx);
      if (!/^\d{4}-\d{2}$/.test(inp.value)) return true;
      if (items[i]) items[i].period = inp.value;
      return false;
    });
    if (bad) { toast('请选择正确的工资月份'); return; }
    await syncWageExpenses(items);
    closeModal();
    renderWages();
    toast('已同步 ' + items.length + ' 个月工资');
    return;
  }
  if (t.id === 'btn-wage-link-exp') {
    const w = S.wages.find(x => x.id === currentWageId);
    if (!w) return;
    const list = unlinkedWageExpenses(w);
    if (!list.length) { toast('没有需要计入的工资支出'); return; }
    const sum = sumMoney(list.map(x => x.amount));
    if (!confirm('将把这 ' + list.length + ' 笔工资支出（合计 ' + fmtInt(sum) + '）计入发放，确定吗？')) return;
    w.payments = w.payments || [];
    list.forEach(x => {
      w.payments.push({ id: uid(), amount: Number(x.amount) || 0, date: x.date || '', note: x.note || '', expenseId: x.id });
      x.wagePeriod = w.period;
    });
    refreshWagePaidDate(w);
    await dbAtomicWrite(['wages', 'expenses'], tx => {
      tx.objectStore('wages').put(w);
      list.forEach(x => tx.objectStore('expenses').put(x));
    });
    await loadState();
    openWageModal(currentWageId);
    renderWages();
    toast('已计入 ' + list.length + ' 笔工资支出');
    return;
  }
  if (t.id === 'btn-wage-pay-add') {
    const w = S.wages.find(x => x.id === currentWageId);
    if (!w) return;
    const total = Number(w.amount) || 0;
    if (total <= 0) { toast('请先填写工资金额'); return; }
    const paidBefore = wagePaid(w);
    const remain = Math.max(0, subtractMoney(total, paidBefore));
    let amt = Math.round(Number($('#wage-pay-amount').value) || 0);
    if (!amt || amt <= 0) amt = remain; // 留空=全部剩余
    const date = $('#wage-pay-date').value;
    const note = $('#wage-pay-note').value.trim();
    if (!date) { toast('请选择发放日期'); return; }
    if (amt > remain) { if (!confirm('本次发放金额（' + fmtInt(amt) + '）超过剩余待发（' + fmtInt(remain) + '），确定吗？')) return; }
    w.payments = w.payments || [];
    const pid = uid();
    const expenseId = uid();
    w.payments.push({ id: pid, amount: amt, date: date, note: note, expenseId: expenseId });
    w.paidDate = date;
    // 发放同时生成一笔工资支出，记一笔里可见
    const expense = { id: expenseId, date: date, category: '工资', sub: '', amount: amt, note: note, driverId: null, employeeId: w.employeeId, wagePeriod: w.period, status: null, pendingKind: null, createdAt: Date.now() };
    await dbAtomicWrite(['wages', 'expenses'], tx => {
      tx.objectStore('wages').put(w);
      tx.objectStore('expenses').put(expense);
    });
    await loadState();
    openWageModal(currentWageId);
    renderWages();
    const stAfter = wageStatus(w);
    toast((stAfter === 'paid' ? '已全额发放' : '登记发放成功（累计 ' + fmtInt(wagePaid(w)) + '）') + '，已同步记一笔支出');
    return;
  }
  if (t.dataset.delWagePay) {
    const existingWage = S.wages.find(x => x.id === currentWageId);
    if (!existingWage) return;
    const w = Object.assign({}, existingWage);
    const pid = t.dataset.delWagePay;
    const pay = (w.payments || []).find(p => p.id === pid);
    if (!pay) return;
    if (!confirm('删除这条发放记录？对应的工资支出也会一并删除。')) return;
    // 删除关联支出；同时清理历史上（改版前）登记发放时自动生成的 expense
    const oldEx = S.expenses.filter(x => (pay.expenseId && x.id === pay.expenseId)
      || (x.wageId === w.id && (x.paymentId === pid || (!x.paymentId && !x.expenseId && x.amount == pay.amount))));
    w.payments = (w.payments || []).filter(p => p.id !== pid);
    refreshWagePaidDate(w);
    const emptyWage = (Number(w.amount) || 0) <= 0 && !w.payments.length;
    await dbAtomicWrite(['expenses', 'wages'], tx => {
      for (const ex of oldEx) tx.objectStore('expenses').delete(ex.id);
      if (emptyWage) tx.objectStore('wages').delete(w.id); else tx.objectStore('wages').put(w);
    });
    await loadState();
    if (emptyWage) closeModal(); else openWageModal(currentWageId);
    renderWages();
    return;
  }
  if (t.id === 'btn-wage-del') {
    const w = S.wages.find(x => x.id === currentWageId);
    if (!w) return;
    const hasPay = (w.payments || []).length > 0;
    if (!confirm('删除这张工资单？' + (hasPay ? '所有发放记录及对应工资支出将一并清除。' : ''))) return;
    const expIds = new Set((w.payments || []).map(p => p.expenseId).filter(Boolean));
    await dbAtomicWrite(['expenses', 'wages'], tx => {
      for (const ex of S.expenses.filter(x => x.wageId === w.id || expIds.has(x.id))) tx.objectStore('expenses').delete(ex.id);
      tx.objectStore('wages').delete(w.id);
    });
    await loadState();
    closeModal();
    renderWages();
    toast('工资单已删除');
  }

  if (t.id === 'btn-ledger-save') {
    if (!currentLedgerId) return;
    const store = currentLedgerId.store;
    const rec = (store === 'incomes' ? S.incomes : S.expenses).find(x => x.id === currentLedgerId.id);
    if (!rec) return;
    const amt = Number($('#le-amount').value);
    if (!isFinite(amt) || amt <= 0) { toast('金额需大于 0'); return; }
    const dateEl = $('#le-date');
    if (dateEl) {
      if (!dateEl.value) { toast('请选择日期'); return; }
      rec.date = dateEl.value;
    }
    rec.amount = amt;
    rec.note = $('#le-note').value.trim();
    // 重新选择分类：主分类变了就重置子分类，切走车队/工资时清掉对应关联字段
    const groupEl = $('#le-group');
    if (groupEl) {
      const prevGroup = rec.category;
      const g = groupEl.value;
      rec.category = g;
      const subEl = $('#le-sub');
      if (subEl) rec.sub = subEl.value || '';
      else rec.sub = (g === prevGroup ? (rec.sub || '') : '');
      if (g !== '车队') rec.driverId = null;
      if (g !== '工资') { rec.employeeId = null; rec.wagePeriod = null; }
    }
    const drvEl = $('#le-driver');
    if (drvEl) rec.driverId = drvEl.value || null;
    const empEl = $('#le-employee');
    if (empEl) rec.employeeId = empEl.value || null;
    const wpEl = $('#le-wage-period');
    if (wpEl) rec.wagePeriod = wpEl.value || null;
    if (store === 'expenses') {
      if (rec.category === '工资' && !rec.employeeId) { toast('工资支出需选择员工'); return; }
      if (rec.category === '工资' && !rec.wagePeriod) rec.wagePeriod = (rec.date || '').slice(0, 7);
      const newWage = ensureWageForExpense(rec, S.wages);
      const { touched, removed } = applyExpenseToWages(rec, S.wages);
      if (newWage && !touched.includes(newWage)) touched.push(newWage);
      await dbAtomicWrite(['expenses', 'wages'], tx => {
        tx.objectStore('expenses').put(rec);
        touched.forEach(w => tx.objectStore('wages').put(w));
        removed.forEach(w => tx.objectStore('wages').delete(w.id));
      });
    } else {
      await dbPut(store, rec);
    }
    await loadState();
    closeModal();
    currentLedgerId = null;
    renderLedger(); renderBills(); renderUnpaid(); renderWages();
    toast('已保存修改');
    return;
  }

  if (t.id === 'btn-ledger-pay') {
    if (!currentLedgerId) return;
    const rec = S.expenses.find(x => x.id === currentLedgerId.id);
    if (!rec) return;
    const date = $('#ledger-pay-date').value;
    if (!date) { toast('请选择报销日期'); return; }
    const wasPayable = rec.pendingKind === 'payable';
    rec.date = date;
    rec.status = null;
    rec.pendingKind = null;
    const newWage = ensureWageForExpense(rec, S.wages);
    const { touched, removed } = applyExpenseToWages(rec, S.wages);
    if (newWage && !touched.includes(newWage)) touched.push(newWage);
    await dbAtomicWrite(['expenses', 'wages'], tx => {
      tx.objectStore('expenses').put(rec);
      touched.forEach(w => tx.objectStore('wages').put(w));
      removed.forEach(w => tx.objectStore('wages').delete(w.id));
    });
    await loadState();
    closeModal();
    currentLedgerId = null;
    renderLedger(); renderWages();
    toast(wasPayable ? '付款已登记，计入 ' + date + ' 支出' : '已确认报销，计入 ' + date + ' 支出');
    return;
  }
  if (t.id === 'btn-ledger-del') {
    if (!currentLedgerId) return;
    if (!confirm('删除这条记录？')) return;
    const linked = currentLedgerId.store === 'expenses' ? linkedWagePayment(S.wages, currentLedgerId.id) : null;
    if (linked) {
      linked.wage.payments = (linked.wage.payments || []).filter(p => p.expenseId !== currentLedgerId.id);
      refreshWagePaidDate(linked.wage);
      // 自动补建的空工资单随支出一起清掉，避免员工页残留 ¥0 月份
      const emptyWage = (Number(linked.wage.amount) || 0) <= 0 && !(linked.wage.payments || []).length;
      await dbAtomicWrite(['expenses', 'wages'], tx => {
        tx.objectStore('expenses').delete(currentLedgerId.id);
        if (emptyWage) tx.objectStore('wages').delete(linked.wage.id);
        else tx.objectStore('wages').put(linked.wage);
      });
      await loadState();
      renderWages();
    } else {
      await dbDel(currentLedgerId.store, currentLedgerId.id);
      await loadState();
    }
    closeModal();
    currentLedgerId = null;
    renderLedger();
    toast('已删除');
    return;
  }

  if (t.classList.contains('cal-day') && t.dataset.absDay) {
    if (t.disabled) return;
    const w = S.wages.find(x => x.id === currentWageId);
    if (!w) return;
    const day = Number(t.dataset.absDay);
    const d = w.period + '-' + String(day).padStart(2, '0');
    const att = Object.assign({}, w.attendance || {});
    const absSet = new Set(w.absenceDates || []);
    // 兼容旧数据：absenceDates 里有但 attendance 没记的，视为缺勤
    const cur = att[d] || (absSet.has(d) ? 'absent' : '');
    // 循环：无 → 出勤 → 加班 → 缺勤 → 无
    const next = cur === 'work' ? 'overtime' : cur === 'overtime' ? 'absent' : cur === 'absent' ? '' : 'work';
    if (next) att[d] = next; else delete att[d];
    if (next === 'absent') absSet.add(d); else absSet.delete(d);
    const dates = Array.from(absSet);
    w.attendance = att;
    w.absenceDates = dates;
    w.absence = dates.length;
    await dbPut('wages', w);
    await loadState();
    // 就地更新格子与统计，不重建弹窗，避免丢失未保存的应发金额和滚动位置
    const w2 = S.wages.find(x => x.id === currentWageId);
    if (!w2) return;
    const st2 = (w2.attendance || {})[d] || (new Set(w2.absenceDates || []).has(d) ? 'absent' : '');
    t.className = 'cal-day' + (st2 === 'work' ? ' cal-work' : st2 === 'absent' ? ' cal-absent' : st2 === 'overtime' ? ' cal-overtime' : '');
    const mm = Number(w2.period.split('-')[1]);
    const label = mm + '月' + day + '日' + (ATT_LABEL[st2] ? ' ' + ATT_LABEL[st2] : '');
    t.setAttribute('aria-label', label);
    t.title = label;
    const stats = wageAttStats(w2);
    const statsEl = $('#wage-cal-stats');
    if (statsEl) statsEl.textContent = '出勤 ' + stats.work + ' 天 · 缺勤 ' + stats.absent + ' 天 · 加班 ' + stats.overtime + ' 天';
    renderWages();
    return;
  }
};
$('#modal').addEventListener('click', handleModalClick);
$('#cust-admin').addEventListener('click', e => {
  handleModalClick(e);
});
// 员工管理独立页面也复用同一套 handler（新增/离职/恢复/删除）
$('#page-emp-manage').addEventListener('click', e => {
  handleModalClick(e);
});
$('#btn-emp-manage-back').addEventListener('click', () => {
  $('#page-emp-manage').classList.remove('active');
  $('#page-emp-manage').classList.add('hidden');
  $('#page-wages').classList.remove('hidden');
  $('#page-wages').classList.add('active');
  renderWageList();
});

$('#modal').addEventListener('keydown', e => {
  if ((e.target.id === 'wage-pay-amount' || e.target.id === 'wage-pay-date' || e.target.id === 'wage-pay-note') && e.key === 'Enter') {
    e.preventDefault();
    const btn = $('#btn-wage-pay-add');
    if (btn && !btn.disabled) btn.click();
  }
  if (e.target.id === 'cust-name' && e.key === 'Enter') {
    e.preventDefault();
    const btn = $('#btn-add-cust');
    if (btn) btn.click();
  }
  if (e.target.id === 'emp-name' && e.key === 'Enter') {
    e.preventDefault();
    const btn = $('#btn-add-emp');
    if (btn) btn.click();
  }
  if ((e.target.id === 'wage-amount' || e.target.id === 'wage-absence' || e.target.id === 'wage-emp-select') && e.key === 'Enter') {
    e.preventDefault();
    const btn = $('#btn-gen-wages');
    if (btn) btn.click();
  }
});

$('#modal').addEventListener('change', e => {
  if (e.target.id === 'wage-period') renderWageGen();
});

// 发放记录备注：与记一笔工资支出的备注双向同步
$('#modal').addEventListener('change', async e => {
  if (e.target.id === 'wage-amount-edit') {
    const w = S.wages.find(x => x.id === currentWageId);
    if (!w) return;
    const raw = String(e.target.value || '').trim();
    const val = Math.round(Number(raw) || 0);
    if (!raw || val <= 0) { toast('应发金额需大于 0'); e.target.value = Number(w.amount) || ''; return; }
    if (val === (Number(w.amount) || 0)) return;
    w.amount = val;
    await dbPut('wages', w);
    await loadState();
    refreshWageModalSections();
    renderWages();
    toast('应发金额已更新');
    return;
  }
  const input = e.target.closest('[data-note-pay]');
  if (!input) return;
  const w = S.wages.find(x => x.id === currentWageId);
  if (!w) return;
  const pay = (w.payments || []).find(p => p.id === input.dataset.notePay);
  if (!pay) return;
  const val = input.value.trim();
  if (val === (pay.note || '')) return;
  pay.note = val;
  const linked = pay.expenseId ? S.expenses.find(x => x.id === pay.expenseId) : null;
  if (linked) linked.note = val;
  await dbAtomicWrite(['wages', 'expenses'], tx => {
    tx.objectStore('wages').put(w);
    if (linked) tx.objectStore('expenses').put(linked);
  });
  await loadState();
  renderLedger();
  renderWages();
  toast('备注已更新');
});

$('#card-emp-manage').addEventListener('click', openEmpManage);
$('#card-wage-gen').addEventListener('click', openWageGen);
$('#btn-wage-sync').addEventListener('click', openWageSyncModal);

/* ---------- 客户 ---------- */
// 客户管理：只显示名称与编辑、删除
function renderCustAdmin() {
  const el = $('#cust-admin-list');
  if (!el) return;
  $('#cust-admin-count').textContent = S.customers.length + ' 个';
  el.innerHTML = S.customers.map(c =>
    '<div class="item-card">'
    + '<div class="ic-main"><div class="ic-title">' + esc(c.name) + '</div></div>'
    + '<div class="ic-act"><button class="link-btn" data-rencust-modal="' + c.id + '">编辑</button><button class="link-btn danger" data-delcust-modal="' + c.id + '">删除</button></div>'
    + '</div>').join('') || '<div class="empty" style="padding:18px;text-align:center;color:var(--muted)">暂无客户，点右上角「添加客户」</div>';
}
function openCustAdmin() {
  $('#bills-main').classList.add('hidden');
  $('#cust-edit').classList.add('hidden');
  $('#cust-detail').classList.add('hidden');
  $('#cust-admin').classList.remove('hidden');
  renderCustAdmin();
  syncMobileNav();
}
// 兼容旧的单文本收费记录：原内容放到现结，保存后转为现结/月结两部分
function pricingParts(c) {
  const p = c && c.pricing;
  if (p && typeof p === 'object') return { cash: String(p.cash || ''), monthly: String(p.monthly || '') };
  return { cash: String(p || ''), monthly: '' };
}
// 编辑客户：完整页面（非弹窗），现结/月结分开填写
function openCustEdit(cid) {
  const c = S.customers.find(x => x.id === cid);
  if (!c) return;
  $('#cust-rename').value = c.name || '';
  $('#cust-contact-edit').value = c.contact || '';
  $('#cust-business-edit').value = c.business || '';
  const pricing = pricingParts(c);
  $('#cust-pricing-cash-edit').value = pricing.cash;
  $('#cust-pricing-monthly-edit').value = pricing.monthly;
  $('#btn-cust-rename-save').dataset.custId = cid;
  $('#cust-admin').classList.add('hidden');
  $('#bills-main').classList.add('hidden');
  $('#cust-detail').classList.add('hidden');
  $('#cust-edit').classList.remove('hidden');
  // 页面显示后再计算高度，隐藏状态下 scrollHeight 为 0
  ['#cust-business-edit', '#cust-pricing-cash-edit', '#cust-pricing-monthly-edit'].forEach(s => bindAutoGrow($(s)));
  syncMobileNav();
}
$('#cust-edit').addEventListener('click', handleModalClick);
$('#btn-cust-edit-back').addEventListener('click', openCustAdmin);
// 新增客户：点按钮才弹窗，不自动聚焦
function openAddCustModal() {
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>添加客户</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<div class="form-grid">'
    + '<label class="span2">客户名称 <input type="text" id="cust-name" placeholder="输入客户名称"></label>'
    + '<label class="span2">业务 <textarea id="cust-business" class="auto-grow" rows="2" enterkeyhint="enter" placeholder="如：电梯件、垃圾袋、铁路件（可选）"></textarea></label>'
    + '<label class="span2">现结 <textarea id="cust-pricing-cash" class="auto-grow" rows="2" placeholder="填写现结收费情况"></textarea></label>'
    + '<label class="span2">月结 <textarea id="cust-pricing-monthly" class="auto-grow" rows="2" placeholder="填写月结收费情况"></textarea></label>'
    + '</div>'
    + '<button class="primary" id="btn-add-cust">添加客户</button>';
  ['#cust-business', '#cust-pricing-cash', '#cust-pricing-monthly'].forEach(s => bindAutoGrow($(s)));
  $('#modal-mask').classList.remove('hidden');
}
$('#btn-open-add-cust').addEventListener('click', openAddCustModal);
$('#card-cust-manage').addEventListener('click', openCustAdmin);
$('#btn-cust-back').addEventListener('click', () => {
  $('#cust-admin').classList.add('hidden');
  $('#bills-main').classList.remove('hidden');
  renderBills();
  syncMobileNav();
});

// 收费标准弹窗：展示业务、联系方式、现结、月结
function openCustInfoModal(cid) {
  const c = S.customers.find(x => x.id === cid);
  if (!c) return;
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>' + esc(c.name) + ' · 收费标准</h2><button class="modal-x" data-close>&times;</button></div>'
    + customerInfoHtml(c);
  $('#modal-mask').classList.remove('hidden');
}
// 客户资料（业务、联系方式、现结、月结）
function customerInfoHtml(c) {
  const pricing = pricingParts(c);
  return '<div class="kv pricing-detail"><span>业务</span><div class="pricing-text">' + (c.business ? esc(c.business) : '<span class="muted">未填写</span>') + '</div></div>'
    + '<div class="kv pricing-detail"><span>联系方式</span><div class="pricing-text">' + (c.contact ? esc(c.contact) : '<span class="muted">未填写</span>') + '</div></div>'
    + '<div class="kv pricing-detail"><span>现结</span><div class="pricing-text">' + (pricing.cash ? esc(pricing.cash) : '<span class="muted">未填写</span>') + '</div></div>'
    + '<div class="kv pricing-detail" style="border-bottom:none"><span>月结</span><div class="pricing-text">' + (pricing.monthly ? esc(pricing.monthly) : '<span class="muted">未填写</span>') + '</div></div>';
}

// 账单明细：完整页面（非弹窗）
let custDetailYear = String(new Date().getFullYear());
let custDetailCid = null;
function openCustDetail(cid) {
  custDetailCid = cid;
  const c = S.customers.find(x => x.id === cid);
  if (!c) return;
  const incs = S.incomes.filter(i => i.customerId === cid).sort((a, b) => b.date.localeCompare(a.date));
  const cashIncs = incs.filter(isCashIncome);
  const bills = S.bills.filter(b => b.customerId === cid).sort((a, b) => b.period.localeCompare(a.period));
  const yearPrefix = custDetailYear;
  // 四行合计统一按选择年份计算
  const yearBills = bills.filter(b => (b.period || '').startsWith(yearPrefix));
  const owed = sumMoney(yearBills.map(b => billState(b).remaining));
  const receivedTotal = sumMoney(yearBills.map(b => paidOf(b.id)));
  const incTotal = sumMoney(cashIncs.filter(i => (i.date || '').startsWith(yearPrefix)).map(i => i.amount));
  const yearReceivable = sumMoney(yearBills.map(b => b.amount));
  const yearWriteOff = sumMoney(yearBills.map(b => b.writeOff || 0));

  $('#cust-detail-name').textContent = c.name;
  const yearLabel = $('#cust-detail-year-label');
  if (yearLabel) yearLabel.textContent = yearPrefix + '年';
  $('#cust-detail-body').innerHTML =
    '<div class="panel">'
    + '<div class="kv"><span>现结合计</span><b>' + fmtInt(incTotal) + '</b></div>'
    + '<div class="kv"><span>应收合计</span><b>' + fmtInt(yearReceivable) + '</b></div>'
    + (yearWriteOff > 0 ? '<div class="kv"><span>减免合计</span><b class="muted">' + fmtInt(yearWriteOff) + '</b></div>' : '')
    + '<div class="kv"><span>已收合计</span><b>' + fmtInt(receivedTotal) + '</b></div>'
    + '<div class="kv"><span>待收欠款</span><b class="' + (owed > 0 ? 'neg' : '') + '">' + fmtInt(owed) + '</b></div>'
    + (Number(c.prepaid || 0) > 0 ? '<div class="kv"><span>预收余额</span><b>' + fmtInt(c.prepaid) + '</b></div>' : '')
    + '<div class="sub-title">应收账单</div>'
    + '<table class="mini-table"><thead><tr><th>账期</th><th>应收</th><th>实收</th><th>待收</th><th>收款状态</th><th>结账日期</th><th>开票状态</th><th>备注</th></tr></thead><tbody>'
    + (bills.map(b => {
        const st = billState(b);
        const ist = invState(b);
        const realPaid = paidOf(b.id);
        return '<tr class="clickable" data-custbill="' + b.id + '"><td>' + esc(b.period) + '</td><td>' + fmtInt(b.amount) + (Number(b.writeOff || 0) > 0 ? '<div class="muted">减免 ' + fmtInt(b.writeOff) + '</div>' : '') + '</td><td>' + fmtInt(realPaid) + (st.overpaid > 0 ? '<div class="muted">多收 ' + fmtInt(st.overpaid) + '</div>' : '') + '</td><td>' + fmtInt(st.remaining) + '</td>'
          + '<td><span class="badge badge-' + stBadge(st.key) + '">' + st.label + '</span></td>'
          + '<td>' + (lastPayDate(b.id) || '—') + '</td>'
          + '<td><span class="badge badge-' + invBadge(ist.key) + '">' + ist.label + '</span></td>'
          + '<td>' + esc(b.note || '') + '</td>'
          + '</tr>';
      }).join('') || '<tr><td colspan="8" class="empty">暂无账单</td></tr>')
    + '</tbody></table>'
    + '<div class="sub-title">现结收入记录</div>'
    + '<table class="mini-table"><thead><tr><th>日期</th><th>类型</th><th>金额</th><th>备注</th></tr></thead><tbody>'
    + (cashIncs.slice(0, 30).map(i => '<tr><td>' + i.date + '</td><td>' + esc(i.type || '进仓费') + '</td><td>' + fmtInt(i.amount) + '</td><td>' + esc(i.note || '') + '</td></tr>').join('')
      || '<tr><td colspan="4" class="empty">暂无收入记录</td></tr>')
    + '</tbody></table>'
    + '</div>';
  $('#bills-main').classList.add('hidden');
  $('#cust-admin').classList.add('hidden');
  $('#cust-edit').classList.add('hidden');
  $('#cust-detail').classList.remove('hidden');
  syncMobileNav();
}
$('#btn-cust-detail-back').addEventListener('click', () => {
  $('#cust-detail').classList.add('hidden');
  $('#bills-main').classList.remove('hidden');
  renderBills();
  syncMobileNav();
});
// 客户详情页年份切换
$('#btn-cust-year-prev').addEventListener('click', () => {
  custDetailYear = String(Number(custDetailYear) - 1);
  if (custDetailCid) openCustDetail(custDetailCid);
});
$('#btn-cust-year-next').addEventListener('click', () => {
  custDetailYear = String(Number(custDetailYear) + 1);
  if (custDetailCid) openCustDetail(custDetailCid);
});
// 手机端没有鼠标双击：单击账单行同样打开修改弹窗
$('#cust-detail-body').addEventListener('click', e => {
  const row = e.target.closest('[data-custbill]');
  if (row) openBillEditModal(row.dataset.custbill);
});

/* ---------- 应收账单交互 ---------- */
let editingBillId = null;
function openBillEditModal(billId) {
  const b = S.bills.find(x => x.id === billId);
  if (!b) return;
  editingBillId = billId;
  const st = billState(b);
  const hasPays = S.payments.some(p => p.billId === b.id);
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>修改账单</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<div class="kv"><span>客户</span><b>' + esc(custName(b.customerId)) + '</b></div>'
    + '<label class="edit-line">账期<input type="month" id="edit-bill-period" value="' + esc(b.period || '') + '"></label>'
    + '<label class="edit-line">应收<input type="number" id="edit-bill-amount" step="1" min="1" inputmode="numeric" value="' + (round2(b.amount) || '') + '"></label>'
    + '<label class="edit-line">减免<input type="number" id="edit-bill-writeoff" step="1" min="0" inputmode="numeric" value="' + (round2(b.writeOff || 0)) + '"></label>'
    + '<label class="edit-line">实收<input type="number" id="edit-bill-paid" step="1" min="0" inputmode="numeric" value="' + paidOf(b.id) + '"></label>'
    + '<div class="edit-line">收款状态<select id="edit-bill-status">'
    + '<option value="unpaid"' + (st.key === 'unpaid' ? ' selected' : '') + '>待收</option>'
    + '<option value="partial"' + (st.key === 'partial' ? ' selected' : '') + '>部分收款</option>'
    + '<option value="settled"' + (st.key === 'settled' ? ' selected' : '') + '>已结清</option>'
    + '</select></div>'
    + '<label class="edit-line">待收<input type="number" id="edit-bill-remaining" step="1" min="0" inputmode="numeric" value="' + (st.remaining || 0) + '"></label>'
    + '<label class="edit-line">结账日期<input type="date" id="edit-bill-settledate" value="' + esc(lastPayDate(b.id)) + '"' + (hasPays ? '' : ' disabled') + '></label>'
    + (hasPays ? '' : '<div class="muted" style="font-size:12px;margin:-4px 0 10px">该账单暂无收款记录，结账日期来自「登记收款」</div>')
    + '<div class="edit-line">开票状态<select id="edit-bill-inv">'
    + '<option value="none"' + (invState(b).key === 'none' ? ' selected' : '') + '>待开票</option>'
    + '<option value="partial"' + (invState(b).key === 'partial' ? ' selected' : '') + '>部分开票</option>'
    + '<option value="done"' + (invState(b).key === 'done' ? ' selected' : '') + '>已开票</option>'
    + '</select></div>'
    + '<label class="edit-line">备注<input type="text" id="edit-bill-note" value="' + esc(b.note || '') + '"></label>'
    + '<div class="modal-foot"><button class="ghost" data-close>取消</button><button class="primary" id="btn-edit-bill-save">保存</button></div>';
  $('#modal-mask').classList.remove('hidden');
  pickifySelect($('#edit-bill-status'), { placeholder: '待收' });
  pickifySelect($('#edit-bill-inv'), { placeholder: '自动' });
  $('#btn-edit-bill-save').addEventListener('click', saveBillEdit);
  ['#edit-bill-amount', '#edit-bill-writeoff', '#edit-bill-paid', '#edit-bill-remaining'].forEach(s => {
    const el = $(s);
    if (el) el.addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); saveBillEdit(); } });
  });
  // 待收 = 应收 − 减免 − 实收，随输入实时联动；收款状态随之同步
  const syncRemaining = () => {
    const rec = round2($('#edit-bill-amount').value);
    const off = round2($('#edit-bill-writeoff').value || 0);
    const paid = round2($('#edit-bill-paid').value);
    const rem = Math.max(0, subtractMoney(subtractMoney(rec, off), paid));
    $('#edit-bill-remaining').value = rem;
    $('#edit-bill-status').value = rem <= 0 ? 'settled' : (paid <= 0 ? 'unpaid' : 'partial');
  };
  ['#edit-bill-amount', '#edit-bill-writeoff', '#edit-bill-paid'].forEach(s => $(s).addEventListener('input', syncRemaining));
  // 选「已结清」待收清零；选「待收 / 部分收款」按差额回填
  $('#edit-bill-status').addEventListener('change', e => {
    const rec = round2($('#edit-bill-amount').value);
    const off = round2($('#edit-bill-writeoff').value || 0);
    const paid = round2($('#edit-bill-paid').value);
    $('#edit-bill-remaining').value = e.target.value === 'settled' ? 0 : Math.max(0, subtractMoney(subtractMoney(rec, off), paid));
  });
}
async function saveBillEdit() {
  const originalBill = S.bills.find(x => x.id === editingBillId);
  if (!originalBill) return;
  const b = Object.assign({}, originalBill);
  const period = $('#edit-bill-period').value;
  const receivable = round2($('#edit-bill-amount').value);
  const writeOffInput = Math.max(0, round2($('#edit-bill-writeoff').value || 0));
  const paidInput = Math.max(0, round2($('#edit-bill-paid').value));
  const remainingInput = Math.max(0, round2($('#edit-bill-remaining').value));
  if (!period) { toast('请选择账期'); return; }
  if (!receivable || receivable <= 0) { toast('请输入正确金额'); return; }
  if (writeOffInput > receivable) { toast('减免不能大于应收'); return; }
  const cid = b.customerId;
  // 应收与减免分别保存，互不影响；待收 = 应收 − 减免 − 实收
  b.period = period;
  b.amount = receivable;
  if (writeOffInput > 0) b.writeOff = writeOffInput; else delete b.writeOff;
  // 实收：差额通过补登/削减收款记录调整，保证收入流水与收款明细一致
  const adjustment = LedgerCore.planPaymentAdjustment({
    payments: S.payments,
    incomes: S.incomes,
    billId: b.id,
    customerId: cid,
    targetPaid: paidInput,
    date: $('#edit-bill-settledate').value || todayStr(),
    today: todayStr(),
    createId: uid,
    createdAt: Date.now()
  });
  const paymentPuts = new Map(adjustment.paymentPuts.map(p => [p.id, p]));
  const paymentDeletes = new Set(adjustment.paymentDeletes);
  const addedPayments = adjustment.addedPayments;
  const incomePuts = new Map(adjustment.incomePuts.map(i => [i.id, i]));
  const incomeDeletes = new Set(adjustment.incomeDeletes);
  // 待收金额独立保存；与「应收 − 减免 − 实收」一致时不保留覆盖值，恢复自动计算
  const netReceivable = Math.max(0, subtractMoney(receivable, writeOffInput));
  const naturalRemaining = Math.max(0, subtractMoney(netReceivable, paidInput));
  if (compareMoney(remainingInput, naturalRemaining) !== 0) b.remainingOverride = Math.min(netReceivable, remainingInput);
  else delete b.remainingOverride;
  // 开票状态：默认按 invoices 自动算，用户手动选不同的才存为覆盖值
  const invSel = $('#edit-bill-inv').value;
  const autoInv = invState(b).key;
  if (invSel === autoInv) delete b.invOverride;
  else b.invOverride = invSel;
  b.note = $('#edit-bill-note').value.trim();
  // 基于调整后的收款集合回写结账日期，避免已删除记录被重新写入。
  const settleDate = $('#edit-bill-settledate').value;
  if (settleDate) {
    const pays = S.payments.filter(p => p.billId === b.id && !paymentDeletes.has(p.id))
      .map(p => paymentPuts.get(p.id) || p)
      .concat(addedPayments)
      .sort((x, y) => (x.date || '').localeCompare(y.date || ''));
    const last = pays[pays.length - 1];
    if (last && last.date !== settleDate) {
      const nextLast = Object.assign({}, last, { date: settleDate });
      paymentPuts.set(nextLast.id, nextLast);
      const generatedIncome = Array.from(incomePuts.values()).find(i => i.paymentId === nextLast.id);
      if (generatedIncome) {
        incomePuts.set(generatedIncome.id, Object.assign({}, generatedIncome, { date: settleDate }));
      } else {
        const inc = S.incomes.find(i => i.paymentId === nextLast.id && !incomeDeletes.has(i.id));
        if (inc) incomePuts.set(inc.id, Object.assign({}, inc, { date: settleDate }));
      }
    }
  }
  const existingCustomer = S.customers.find(x => x.id === cid);
  const nextCustomer = existingCustomer ? Object.assign({}, existingCustomer, { lastActiveAt: Date.now() }) : null;
  await dbAtomicWrite(['payments', 'incomes', 'bills', 'customers'], tx => {
    for (const id of paymentDeletes) tx.objectStore('payments').delete(id);
    for (const p of paymentPuts.values()) tx.objectStore('payments').put(p);
    for (const id of incomeDeletes) tx.objectStore('incomes').delete(id);
    for (const inc of incomePuts.values()) tx.objectStore('incomes').put(inc);
    tx.objectStore('bills').put(b);
    if (nextCustomer) tx.objectStore('customers').put(nextCustomer);
  });
  await loadState();
  closeModal();
  renderBills();
  if (!$('#cust-detail').classList.contains('hidden')) openCustDetail(cid);
  toast('账单已更新');
}

/* ---------- 员工工资 ---------- */
function renderWages() {
  renderEmpList(); // 弹窗未打开时 #emp-list 不存在，内部安全返回
  renderWageList();
  if (empDetailId && !$('#emp-detail').classList.contains('hidden')) renderEmpDetail(empDetailId);
}

function renderEmpList() {
  const el = $('#emp-list');
  if (!el) return;
  const sortedEmps = S.employees.slice().sort((a, b) => {
    // 离职排最下面
    if (!!a.active !== !!b.active) return (b.active ? 1 : 0) - (a.active ? 1 : 0);
    const ai = ROLE_ORDER.indexOf(a.role);
    const bi = ROLE_ORDER.indexOf(b.role);
    const ar = ai < 0 ? ROLE_ORDER.length : ai;
    const br = bi < 0 ? ROLE_ORDER.length : bi;
    if (ar !== br) return ar - br;
    return (a.name || '').localeCompare(b.name || '', 'zh-CN');
  });
  el.innerHTML = sortedEmps.map(e2 =>
    '<div class="item-card' + (e2.active ? '' : ' inactive') + '">'
    + '<div class="ic-main">'
    + '<div class="ic-title">' + esc(e2.name) + ' ' + (e2.role ? '<span class="badge badge-info">' + esc(e2.role) + '</span>' : '') + '</div>'
    + '</div>'
    + '<div class="ic-act">'
    + (e2.active ? '<span class="badge badge-ok">在职</span>' : '<span class="badge badge-gray">离职</span>')
    + '<button class="link-btn" data-edit-emp="' + e2.id + '">编辑</button>'
    + '<button class="link-btn danger" data-del-emp="' + e2.id + '">删除</button>'
    + '</div></div>'
  ).join('') || '<div class="empty" style="padding:18px;text-align:center;color:var(--muted)">暂无员工</div>';
  const cnt = $('#emp-count');
  if (cnt) cnt.textContent = S.employees.length;
}

function openEmpManage() {
  $('#page-wages').classList.remove('active');
  $('#page-wages').classList.add('hidden');
  $('#page-emp-manage').classList.remove('hidden');
  $('#page-emp-manage').classList.add('active');
  renderEmpList();
  renderRoleOptions();
  const nameInput = $('#emp-name');
  if (nameInput) nameInput.value = '';
}

let currentEmpEditId = null;
function openEmpEdit(empId) {
  const emp = S.employees.find(x => x.id === empId);
  if (!emp) return;
  currentEmpEditId = empId;
  const roles = roleList();
  if (emp.role && !roles.includes(emp.role)) roles.push(emp.role);
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>编辑员工</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<div class="form-grid">'
    + '<label>姓名 <input type="text" id="emp-edit-name" value="' + esc(emp.name) + '"></label>'
    + '<label>职位 <select id="emp-edit-role">'
    + '<option value="">请选择</option>'
    + roles.map(r => '<option' + (r === emp.role ? ' selected' : '') + '>' + esc(r) + '</option>').join('')
    + '</select></label>'
    + '<label>状态 <select id="emp-edit-active">'
    + '<option value="1"' + (emp.active ? ' selected' : '') + '>在职</option>'
    + '<option value="0"' + (emp.active ? '' : ' selected') + '>离职</option>'
    + '</select></label>'
    + '</div>'
    + '<button class="primary block" id="btn-save-emp">保存修改</button>';
  $('#modal-mask').classList.remove('hidden');
  const nameInput = $('#emp-edit-name');
  if (nameInput) nameInput.focus();
}

function openWageGen() {
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>生成月工资单</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<div class="form-grid">'
    + '<label>工资月份 <input type="month" id="wage-period"></label>'
    + '<div class="field">员工 <span class="cust-pick">'
    + '<button type="button" class="cust-pick-btn" id="wage-emp-btn"><span id="wage-emp-label">选择员工</span><span class="cust-pick-caret">▾</span></button>'
    + '<div class="cust-pick-pop hidden" id="wage-emp-pop"></div>'
    + '<select id="wage-emp-select" class="hidden"></select>'
    + '</span></div>'
    + '<label>工资金额（元） <input type="number" min="0" step="1" inputmode="numeric" id="wage-amount"></label>'
    + '<label>缺勤（天） <input type="number" min="0" step="1" inputmode="numeric" id="wage-absence"></label>'
    + '</div>'
    + '<button class="primary" id="btn-gen-wages">生成工资单</button>'
    + '<div style="border-top:1px solid var(--border);margin:14px 0 10px"></div>'
    + '<p class="muted" style="font-size:12px;margin-bottom:8px">批量生成：为所选月份尚未生成工资单的在职员工一次生成，应发沿用该员工上一张工资单金额，没有则留空待补。</p>'
    + '<button class="ghost" id="btn-gen-wages-all" style="width:100%;padding:9px 0">批量生成在职员工工资单</button>';
  renderWageGen();
  initCustPick({ select: '#wage-emp-select', btn: '#wage-emp-btn', pop: '#wage-emp-pop', label: '#wage-emp-label', placeholder: '选择员工' });
  $('#modal-mask').classList.remove('hidden');
}

function renderWageGen() {
  const periodInput = $('#wage-period');
  if (!periodInput) return;
  if (!periodInput.value) periodInput.value = monthStr();
  const period = periodInput.value;
  const actives = S.employees.filter(e2 => e2.active);
  const pending = actives.filter(e2 => !S.wages.some(w => w.employeeId === e2.id && w.period === period));
  const sel = $('#wage-emp-select');
  const prev = sel.value;
  sel.innerHTML = pending.length
    ? pending.map(e2 => '<option value="' + e2.id + '">' + esc(e2.name) + '</option>').join('')
    : '<option value="">' + (actives.length ? '本月工资已全部生成' : '暂无在职员工') + '</option>';
  const okVals = Array.from(sel.options).map(o => o.value);
  sel.value = okVals.includes(prev) ? prev : (okVals[0] || '');
  sel.disabled = !pending.length;
  $('#wage-emp-pop') && $('#wage-emp-pop').classList.add('hidden');
  const btn = $('#wage-emp-btn');
  if (btn) {
    btn.disabled = !pending.length;
    btn.classList.toggle('is-disabled', !pending.length);
  }
  const label = $('#wage-emp-label');
  if (label) {
    const o = sel.options[sel.selectedIndex];
    label.textContent = (o && o.value) ? o.textContent : '选择员工';
  }
  $('#wage-amount').disabled = !pending.length;
}

let empDetailId = null;
let empDetailYear = String(new Date().getFullYear());
let wageOpenEmp = null;
function wageEmpSort(a, b) {
  // 离职排最下面，其余按最近更新在前
  if (!!a.active !== !!b.active) return (b.active ? 1 : 0) - (a.active ? 1 : 0);
  if ((b._at || 0) !== (a._at || 0)) return (b._at || 0) - (a._at || 0);
  const ai = ROLE_ORDER.indexOf(a.role);
  const bi = ROLE_ORDER.indexOf(b.role);
  const ar = ai < 0 ? ROLE_ORDER.length : ai;
  const br = bi < 0 ? ROLE_ORDER.length : bi;
  if (ar !== br) return ar - br;
  return (a.name || '').localeCompare(b.name || '', 'zh-CN');
}
// 员工最近活动时间：新增工资单或登记发放的时间，用于列表置顶
function wageEmpActivity() {
  const map = {};
  S.wages.forEach(w => {
    let at = Math.max(map[w.employeeId] || 0, Number(w.createdAt) || 0);
    (w.payments || []).forEach(p => {
      at = Math.max(at, Number(p.createdAt) || 0, Date.parse(p.date) || 0);
    });
    map[w.employeeId] = at;
  });
  return map;
}
const wageBadge = s => s === 'paid' ? '<span class="badge badge-ok">已发</span>' : s === 'partial' ? '<span class="badge badge-info">部分发放</span>' : '<span class="badge badge-gray">待发</span>';

// 发放日期：单笔显示日期，多笔显示全部发放日期
function wagePayDateText(w) {
  const pays = (w.payments || []).slice().sort((a, b) => (a.date || '').localeCompare(b.date || ''));
  if (!pays.length) return '—';
  return pays.map(p => p.date || '—').join('、');
}

let wageSearch = '';
let wageActiveOnly = false;
$('#wage-search').addEventListener('input', e => { wageSearch = e.target.value.trim().toLowerCase(); renderWageList(); });
$('#wage-active-only').addEventListener('change', e => { wageActiveOnly = e.target.checked; renderWageList(); });

function renderWageList() {
  const list = S.wages;
  const groups = {};
  list.forEach(w => { (groups[w.employeeId] = groups[w.employeeId] || []).push(w); });
  const activity = wageEmpActivity();
  const emps = Object.keys(groups).map(id => {
    const src = S.employees.find(e2 => e2.id === id) || { id, name: empName(id) || '未命名员工', role: '', active: true };
    const at = Math.max(activity[id] || 0, Number(src.lastActiveAt) || 0, Number(src.createdAt) || 0);
    return Object.assign({}, src, { _at: at });
  }).filter(e2 => {
    if (wageActiveOnly && !e2.active) return false;
    if (wageSearch && !String(e2.name || '').toLowerCase().includes(wageSearch)) return false;
    return true;
  });
  emps.sort(wageEmpSort);
  const emptyText = (wageSearch || wageActiveOnly) ? '没有匹配的员工' : '暂无工资单';
  $('#wage-list').innerHTML = emps.map(e2 => {
    const ws = groups[e2.id].slice().sort((a, b) => b.period.localeCompare(a.period));
    // 展开框只显示未结清的月份，已发工资收进「工资明细」
    const pendingWs = ws.filter(w => wageStatus(w) !== 'paid');
    const pendingLeft = Math.max(0, subtractMoney(
      sumMoney(pendingWs.map(w => w.amount)),
      sumMoney(pendingWs.map(w => wagePaid(w)))
    ));
    const open = wageOpenEmp === e2.id;
    const noDue = pendingWs.filter(w => (Number(w.amount) || 0) <= 0).length;
    const monthsHtml = pendingWs.map(w => {
      const due = Number(w.amount) || 0;
      const paid = wagePaid(w);
      const left = Math.max(0, subtractMoney(due, paid));
      return '<tr class="clickable" data-wage="' + w.id + '"><td>' + esc(w.period) + '</td>'
        + '<td>' + (due > 0 ? fmtInt(due) : '<span class="muted">未设定</span>') + '</td>'
        + '<td>' + fmtInt(paid) + '</td><td>' + (due > 0 ? fmtInt(left) : '<span class="muted">—</span>') + '</td>'
        + '<td>' + wageBadge(wageStatus(w)) + '</td></tr>';
    }).join('') || '<tr><td colspan="5" class="empty">暂无待发工资</td></tr>';
    return '<div class="wage-emp' + (open ? ' open' : '') + '">'
      + '<div class="item-card wage-emp-head" data-emp-toggle="' + e2.id + '">'
      + '<div class="ic-main">'
      + '<div class="ic-title">' + esc(e2.name)
      + (e2.role ? ' <span class="badge badge-info">' + esc(e2.role) + '</span>' : '')
      + (e2.active ? '' : ' <span class="badge badge-gray">离职</span>')
      + ' <span class="wage-caret">' + (open ? '▾' : '▸') + '</span></div>'
      + '<div class="ic-sub">' + (pendingWs.length
        ? '待发 ' + pendingWs.length + ' 个月 · 待发合计 ' + fmtInt(pendingLeft) + (noDue ? ' · ' + noDue + ' 个月待补应发' : '')
        : '工资已全部发放') + '</div>'
      + '</div>'
      + '</div>'
      + (open ? '<div class="wage-expand">'
        + '<table class="mini-table"><thead><tr><th>月份</th><th>应发</th><th>实发</th><th>待发</th><th>状态</th></tr></thead><tbody>'
        + monthsHtml + '</tbody></table>'
        + '<div class="wage-expand-foot"><button class="ghost small" data-empdetail="' + e2.id + '">工资明细</button></div>'
        + '</div>' : '')
      + '</div>';
  }).join('') || '<div class="empty" style="padding:18px;text-align:center;color:var(--muted)">' + emptyText + '</div>';
}

function openEmpDetail(eid) {
  const e2 = S.employees.find(x => x.id === eid);
  if (!e2) return;
  empDetailId = eid;
  $('#wage-main').classList.add('hidden');
  $('#emp-detail').classList.remove('hidden');
  renderEmpDetail(eid);
  syncMobileNav();
}

function renderEmpDetail(eid) {
  const e2 = S.employees.find(x => x.id === eid);
  if (!e2) return;
  const ws = S.wages.filter(w => w.employeeId === eid && (w.period || '').startsWith(empDetailYear))
    .sort((a, b) => b.period.localeCompare(a.period));
  const sumDue = sumMoney(ws.map(w => w.amount));
  const sumPaid = sumMoney(ws.map(w => wagePaid(w)));
  const sumLeft = Math.max(0, subtractMoney(sumDue, sumPaid));
  const payCount = ws.reduce((n, w) => n + ((w.payments || []).length), 0);
  $('#emp-detail-name').textContent = e2.name || '未命名员工';
  $('#emp-detail-year-label').textContent = empDetailYear + '年';
  $('#emp-detail-body').innerHTML =
    '<div class="panel">'
    + '<div class="kv"><span>应发合计</span><b>' + fmtInt(sumDue) + '</b></div>'
    + '<div class="kv"><span>实发合计</span><b class="neg">' + fmtInt(sumPaid) + '</b></div>'
    + '<div class="kv"><span>待发合计</span><b class="' + (sumLeft > 0 ? 'neg' : '') + '">' + fmtInt(sumLeft) + '</b></div>'
    + '<div class="kv"><span>发放笔数</span><b>' + payCount + ' 笔</b></div>'
    + '<div class="sub-title">月度工资</div>'
    + '<table class="mini-table"><thead><tr><th>月份</th><th>应发</th><th>实发</th><th>待发</th><th>发放状态</th><th>发放日期</th><th>缺勤</th></tr></thead><tbody>'
    + (ws.map(w => {
        const due = Number(w.amount) || 0;
        const paid = wagePaid(w);
        const left = Math.max(0, subtractMoney(due, paid));
        const att = wageAttStats(w);
        const hasAtt = Object.keys(w.attendance || {}).length > 0 || (w.absenceDates || []).length > 0;
        return '<tr class="clickable" data-wage="' + w.id + '"><td>' + esc(w.period) + '</td>'
          + '<td>' + (due > 0 ? fmtInt(due) : '<span class="muted">未设定</span>') + '</td>'
          + '<td>' + fmtInt(paid) + '</td>'
          + '<td>' + fmtInt(left) + '</td>'
          + '<td>' + wageBadge(wageStatus(w)) + '</td>'
          + '<td>' + esc(wagePayDateText(w)) + '</td>'
          + '<td>' + (att.absent > 0 ? '缺勤 ' + att.absent + ' 天' : (hasAtt ? '全勤' : '—')) + '</td></tr>';
      }).join('') || '<tr><td colspan="7" class="empty">本年度暂无工资单</td></tr>')
    + '</tbody></table>'
    + '<p class="muted" style="margin-top:8px">点击月份可查看发放明细、登记发放或修改工资</p>'
    + '</div>';
}

$('#wage-list').addEventListener('click', e => {
  const detailBtn = e.target.closest('[data-empdetail]');
  if (detailBtn) { openEmpDetail(detailBtn.dataset.empdetail); return; }
  const month = e.target.closest('[data-wage]');
  if (month) { openWageModal(month.dataset.wage); return; }
  const head = e.target.closest('[data-emp-toggle]');
  if (head) {
    wageOpenEmp = wageOpenEmp === head.dataset.empToggle ? null : head.dataset.empToggle;
    renderWageList();
  }
});
$('#emp-detail-body').addEventListener('click', e => {
  const row = e.target.closest('[data-wage]');
  if (row) openWageModal(row.dataset.wage);
});
$('#btn-emp-detail-back').addEventListener('click', () => {
  wageOpenEmp = empDetailId;
  $('#emp-detail').classList.add('hidden');
  $('#wage-main').classList.remove('hidden');
  renderWageList();
  syncMobileNav();
});
$('#btn-emp-year-prev').addEventListener('click', () => {
  empDetailYear = String(Number(empDetailYear) - 1);
  if (empDetailId) renderEmpDetail(empDetailId);
});
$('#btn-emp-year-next').addEventListener('click', () => {
  empDetailYear = String(Number(empDetailYear) + 1);
  if (empDetailId) renderEmpDetail(empDetailId);
});

let currentWageId = null;
const ATT_LABEL = { work: '出勤', overtime: '加班', absent: '缺勤' };
// 打卡统计：attendance 优先，absenceDates 仅作旧数据兼容
function wageAttStats(w) {
  const att = w.attendance || {};
  const absLegacy = new Set(w.absenceDates || []);
  const days = new Set(Object.keys(att).concat(Array.from(absLegacy)));
  let work = 0, overtime = 0, absent = 0;
  days.forEach(d => {
    const v = att[d] || (absLegacy.has(d) ? 'absent' : '');
    if (v === 'work') work++;
    else if (v === 'overtime') overtime++;
    else if (v === 'absent') absent++;
  });
  return { work: work, overtime: overtime, absent: absent };
}
function wageStatusBadge(w) {
  const st = wageStatus(w);
  return st === 'paid' ? '<span class="badge badge-ok">已发</span>' : st === 'partial' ? '<span class="badge badge-info">部分发放</span>' : '<span class="badge badge-gray">待发</span>';
}
function wageRemainHtml(w) {
  const total = Number(w.amount) || 0;
  const paid = wagePaid(w);
  const remain = Math.max(0, subtractMoney(total, paid));
  return wageStatus(w) === 'paid'
    ? '<div class="kv"><span>已全额发放</span><b>' + fmtInt(paid) + '</b></div>'
    : '<div class="kv"><span>已发放</span><b>' + fmtInt(paid) + '</b></div>'
      + (total > 0 ? '<div class="kv"><span>剩余待发</span><b>' + fmtInt(remain) + '</b></div>' : '');
}
function wagePayBlockHtml(w) {
  const total = Number(w.amount) || 0;
  const paid = wagePaid(w);
  const remain = Math.max(0, subtractMoney(total, paid));
  if (total <= 0) return '<p class="muted" style="font-size:12px">先补全工资金额后再登记发放。</p>';
  if (remain <= 0) return '<p class="muted" style="font-size:12px">工资已全额发放，无需继续登记。</p>';
  return '<div class="form-grid" style="margin-top:10px">'
    + '<label>发放金额 <input type="number" id="wage-pay-amount" min="0" step="1" inputmode="numeric" value="' + remain + '" placeholder="留空等于剩余待发"></label>'
    + '<label>发放日期 <input type="date" id="wage-pay-date" value="' + todayStr() + '"></label>'
    + '<label class="span2">备注 <input type="text" id="wage-pay-note"></label>'
    + '</div>'
    + '<button class="primary" id="btn-wage-pay-add">登记发放</button>';
}
function refreshWageModalSections() {
  const w = S.wages.find(x => x.id === currentWageId);
  if (!w) return;
  const stEl = $('#wage-status');
  if (stEl) stEl.innerHTML = wageStatusBadge(w);
  const remEl = $('#wage-remain');
  if (remEl) remEl.innerHTML = wageRemainHtml(w);
  const payEl = $('#wage-pay-block');
  if (payEl) payEl.innerHTML = wagePayBlockHtml(w);
}
function openWageModal(wid) {
  const w = S.wages.find(x => x.id === wid);
  if (!w) return;
  currentWageId = wid;
  const [y, m] = w.period.split('-').map(Number);
  const firstWeekday = new Date(y, m - 1, 1).getDay();
  const daysInMonth = new Date(y, m, 0).getDate();
  const absSet = new Set(w.absenceDates || []);
  const att = w.attendance || {};
  const unlinkedExp = unlinkedWageExpenses(w);
  const unlinkedSum = sumMoney(unlinkedExp.map(x => x.amount));
  const attStats = wageAttStats(w);
  const weekNames = ['日', '一', '二', '三', '四', '五', '六'];
  let calCells = weekNames.map(n => '<div class="cal-head">' + n + '</div>').join('');
  for (let i = 0; i < firstWeekday; i++) calCells += '<div class="cal-day empty"></div>';
  for (let d = 1; d <= daysInMonth; d++) {
    const dateStr = w.period + '-' + String(d).padStart(2, '0');
    const state = att[dateStr] || (absSet.has(dateStr) ? 'absent' : '');
    const cls = state === 'work' ? ' cal-work' : state === 'absent' ? ' cal-absent' : state === 'overtime' ? ' cal-overtime' : '';
    const label = m + '月' + d + '日' + (ATT_LABEL[state] ? ' ' + ATT_LABEL[state] : '');
    const future = dateStr > todayStr();
    calCells += '<button class="cal-day' + cls + '" data-abs-day="' + d + '"' + (future ? ' disabled aria-disabled="true"' : '') + ' aria-label="' + label + '" title="' + label + '">' + d + '</button>';
  }
  const pad = (7 - ((firstWeekday + daysInMonth) % 7)) % 7;
  for (let i = 0; i < pad; i++) calCells += '<div class="cal-day empty"></div>';
  // 发放记录列表
  const payments = (w.payments || []).slice().sort((a, b) => (b.date || '').localeCompare(a.date || ''));
  const payListHtml = payments.length
    ? payments.map(p => '<tr><td>' + esc(p.date) + '</td><td>' + fmtInt(p.amount) + '</td><td><input class="wage-note-input" type="text" data-note-pay="' + p.id + '" value="' + esc(p.note || '') + '" placeholder="添加备注"></td><td><button class="link-btn danger" data-del-wage-pay="' + p.id + '">删除</button></td></tr>').join('')
    : '<tr><td colspan="4" class="empty">暂无发放记录</td></tr>';
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>' + esc(empName(w.employeeId)) + ' · ' + esc(w.period) + ' 工资明细</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<div class="kv"><span>工资金额</span><input type="number" id="wage-amount-edit" value="' + w.amount + '" min="0" step="1" style="width:120px"> <button class="ghost small" id="btn-wage-amount-save">保存</button></div>'
    + '<div class="kv"><span>状态</span><b id="wage-status">' + wageStatusBadge(w) + '</b></div>'
    + '<div id="wage-remain">' + wageRemainHtml(w) + '</div>'
    + (unlinkedExp.length
      ? '<div class="kv" style="display:block"><span>发现 ' + unlinkedExp.length + ' 笔工资支出未计入发放（合计 ' + fmtInt(unlinkedSum) + '）<button class="link-btn" id="btn-wage-link-exp">计入发放</button></span></div>'
      : '')
    + '<div class="kv"><span>打卡统计</span><b id="wage-cal-stats">出勤 ' + attStats.work + ' 天 · 缺勤 ' + attStats.absent + ' 天 · 加班 ' + attStats.overtime + ' 天</b></div>'
    + '<div class="kv" style="display:block"><span>点击日期切换：无 → 出勤 → 加班 → 缺勤 → 无（未来日期不可选）</span>'
    + '<div class="cal-legend"><span><i class="work"></i>出勤</span><span><i class="overtime"></i>加班</span><span><i class="absent"></i>缺勤</span></div>'
    + '<div class="cal-grid" id="wage-abs-cal">' + calCells + '</div></div>'
    + '<div style="border-top:1px solid var(--border);margin:12px 0"></div>'
    + '<div class="sub-title">发放记录</div>'
    + '<table style="width:100%;margin:6px 0"><thead><tr><th style="text-align:left">日期</th><th style="text-align:left">金额</th><th style="text-align:left">备注</th><th></th></tr></thead><tbody>' + payListHtml + '</tbody></table>'
    + '<div id="wage-pay-block">' + wagePayBlockHtml(w) + '</div>'
    + '<div style="margin-top:10px"><button class="ghost" id="btn-wage-del">删除工资单</button></div>';
  $('#modal-mask').classList.remove('hidden');
}

/* ---------- 设置页（报表/备份） ---------- */
// 月度报表导出：面板只留标题与入口，参数放到小弹窗里确认
function syncReportFilter() {
  const all = $('#report-all').checked;
  const rng = $('#report-range-on').checked;
  $('#report-month').disabled = all || rng;
  $('#report-range-on').disabled = all;
  $('#report-range-row').classList.toggle('hidden', !rng);
  $('#report-start').disabled = all || !rng;
  $('#report-end').disabled = all || !rng;
}
function openReportExportModal() {
  const ms = monthStr();
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>月度报表</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<p class="panel-desc">收入、支出、应收台账、收款、发票、工资。可按月份、自定义日期范围，或导出全部。</p>'
    + '<div class="form-grid"><label>报表月份 <input type="month" id="report-month" value="' + ms + '"></label></div>'
    + '<label class="check settings-check"><input type="checkbox" id="report-range-on"> 自定义日期范围（精确到天）</label>'
    + '<div class="form-grid hidden" id="report-range-row">'
    + '<label>开始日期 <input type="date" id="report-start" value="' + ms + '-01"></label>'
    + '<label>结束日期 <input type="date" id="report-end" value="' + todayStr() + '"></label>'
    + '</div>'
    + '<label class="check settings-check"><input type="checkbox" id="report-all"> 导出全部数据（不做筛选）</label>'
    + '<div class="modal-foot"><button class="ghost" data-close>取消</button><button class="primary" id="btn-export-xlsx">导出</button></div>';
  $('#modal-mask').classList.remove('hidden');
  $('#report-all').addEventListener('change', syncReportFilter);
  $('#report-range-on').addEventListener('change', syncReportFilter);
  $('#btn-export-xlsx').addEventListener('click', runReportExport);
  syncReportFilter();
}
$('#btn-open-report').addEventListener('click', openReportExportModal);

// Excel 导出库按需加载：首屏只下载页面本身，点导出时才下载 xlsx.min.js
let xlsxLoading = null;
function ensureXLSX() {
  if (typeof XLSX !== 'undefined') return Promise.resolve();
  if (xlsxLoading) return xlsxLoading;
  xlsxLoading = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = 'assets/vendor/xlsx.min.js';
    s.onload = resolve;
    s.onerror = () => { xlsxLoading = null; reject(new Error('导出组件加载失败，请检查网络后重试')); };
    document.head.appendChild(s);
  });
  return xlsxLoading;
}

async function runReportExport() {
  const all = $('#report-all').checked;
  const useRange = !all && $('#report-range-on').checked;
  const m = $('#report-month').value;
  const start = ($('#report-start').value || '').slice(0, 10);
  const end = ($('#report-end').value || '').slice(0, 10);
  if (useRange && (!start || !end)) { toast('请填写开始和结束日期'); return; }
  if (useRange && start > end) { toast('开始日期不能晚于结束日期'); return; }
  const dayHit = d => { const s = String(d || '').slice(0, 10); return !!s && s >= start && s <= end; };
  const rangeMonthHit = p => { const s = String(p || '').slice(0, 7); return !!s && s >= start.slice(0, 7) && s <= end.slice(0, 7); };
  const inMonth = d => all ? true : (useRange ? dayHit(d) : (!m || String(d || '').indexOf(m) === 0));
  const billInMonth = b => all ? true : (useRange ? rangeMonthHit(b.period) : (!m || b.period === m));
  const label = all ? '全部' : (useRange ? (start + '至' + end) : (m || '全部'));
  if (typeof XLSX === 'undefined') {
    toast('首次导出需加载组件，请稍候…');
    try { await ensureXLSX(); } catch (err) { alert(err.message); return; }
  }

  const wb = XLSX.utils.book_new();

  // 工作表1：收支明细
  const r1 = [['日期', '收支', '类别', '客户', '收入(元)', '支出(元)', '备注']];
  S.incomes.filter(i => inMonth(i.date)).forEach(i => r1.push([i.date, '收入', i.type || '进仓费', custName(i.customerId), Number(i.amount), '', i.note || '']));
  S.expenses.filter(e2 => inMonth(e2.date)).forEach(e2 => r1.push([e2.date, '支出', catLabel(e2), (e2.employeeId ? empName(e2.employeeId) : '') || (e2.driverId ? empName(e2.driverId) : ''), '', Number(e2.amount), e2.note || '']));
  const ws1 = XLSX.utils.aoa_to_sheet([r1[0]].concat(r1.slice(1).sort((a, b) => a[0].localeCompare(b[0]))));
  ws1['!cols'] = [{ wch: 12 }, { wch: 6 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 28 }];
  XLSX.utils.book_append_sheet(wb, ws1, '收支明细');

  // 工作表2：应收台账
  const r2 = [['客户', '账期', '应收(元)', '减免/多收(元)', '已收(元)', '未收(元)', '收款状态', '开票状态', '说明', '备注']];
  S.bills.filter(billInMonth).sort((a, b) => custName(a.customerId).localeCompare(custName(b.customerId), 'zh') || (a.period || '').localeCompare(b.period || '')).forEach(b => {
    const st = billState(b);
    const adjust = billAdjustValue(b, st);
    r2.push([custName(b.customerId), b.period, b.amount, adjust, paidOf(b.id), st.remaining, st.label, invState(b).label, adjust > 0 ? '减免' : (adjust < 0 ? '多收' : ''), b.note || '']);
  });
  const ws2 = XLSX.utils.aoa_to_sheet(r2);
  ws2['!cols'] = [{ wch: 12 }, { wch: 10 }, { wch: 12 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 8 }, { wch: 28 }];
  XLSX.utils.book_append_sheet(wb, ws2, '应收台账');

  // 工作表3：收款记录
  const r3 = [['日期', '客户', '账期', '金额(元)', '备注']];
  S.payments.filter(p => inMonth(p.date)).sort((a, b) => a.date.localeCompare(b.date)).forEach(p => {
    const b = S.bills.find(x => x.id === p.billId);
    r3.push([p.date, b ? custName(b.customerId) : '', b ? b.period : '', Number(p.amount), p.note || '']);
  });
  const ws3 = XLSX.utils.aoa_to_sheet(r3);
  ws3['!cols'] = [{ wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 12 }, { wch: 24 }];
  XLSX.utils.book_append_sheet(wb, ws3, '收款记录');

  // 工作表4：发票台账
  const r4 = [['开票日期', '客户', '账期', '开票金额(元)', '账单金额(元)']];
  S.invoices.filter(i => inMonth(i.date)).sort((a, b) => a.date.localeCompare(b.date)).forEach(i => {
    const b = S.bills.find(x => x.id === i.billId);
    r4.push([i.date || '', b ? custName(b.customerId) : '', b ? b.period : '', Number(i.amount) > 0 ? Number(i.amount) : (b ? billBase(b) : ''), b ? billBase(b) : '']);
  });
  const ws4 = XLSX.utils.aoa_to_sheet(r4);
  ws4['!cols'] = [{ wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 12 }, { wch: 12 }];
  XLSX.utils.book_append_sheet(wb, ws4, '发票台账');

  // 工作表5：工资表
  const r5 = [['月份', '员工', '金额(元)', '已发放(元)', '剩余(元)', '出勤(天)', '加班(天)', '缺勤(天)', '状态']];
  S.wages.filter(w => all || (useRange ? rangeMonthHit(w.period) : (!m || w.period === m)))
    .sort((a, b) => a.period.localeCompare(b.period) || empName(a.employeeId).localeCompare(empName(b.employeeId), 'zh'))
    .forEach(w => {
      const st = wageStatus(w);
      const att = wageAttStats(w);
      r5.push([w.period, empName(w.employeeId), Math.round(Number(w.amount) || 0), Math.round(wagePaid(w)), Math.max(0, subtractMoney(Math.round(Number(w.amount) || 0), Math.round(wagePaid(w)))), att.work, att.overtime, att.absent, st === 'paid' ? '已发' : st === 'partial' ? '部分发放' : '待发']);
    });
  const ws5 = XLSX.utils.aoa_to_sheet(r5);
  ws5['!cols'] = [{ wch: 10 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 9 }, { wch: 9 }, { wch: 9 }, { wch: 10 }];
  XLSX.utils.book_append_sheet(wb, ws5, '工资表');

  try {
    await exportWorkbook(wb, '账本报表_' + label + '.xlsx');
    toast(isNativeApp() ? 'Excel 已生成，可保存或分享' : 'Excel 已导出');
    closeModal();
  } catch (err) {
    alert('Excel 导出失败：' + err.message);
  }
}

// 客户选择下拉：弹窗打开后按客户名填充
function renderExportCustSelect() {
  const sel = $('#export-cust-select');
  if (!sel) return;
  pickifySelect(sel, { placeholder: '选择客户' });
  const prev = sel.value;
  sel.innerHTML = S.customers.slice().sort((a, b) => a.name.localeCompare(b.name, 'zh'))
    .map(c => '<option value="' + c.id + '">' + esc(c.name) + '</option>').join('');
  sel.value = prev; // 劫持 setter 自动 sync
}

// 按客户导出：面板只留入口，客户在弹窗里选
function openCustExportModal() {
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>客户账单</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<p class="panel-desc">单个客户的月账单与日收入，含备注。</p>'
    + '<div class="form-grid"><label>选择客户 <select id="export-cust-select"></select></label></div>'
    + '<div class="modal-foot"><button class="ghost" data-close>取消</button><button class="primary" id="btn-export-cust">导出</button></div>';
  $('#modal').classList.add('modal-tall');
  $('#modal-mask').classList.remove('hidden');
  renderExportCustSelect();
  $('#btn-export-cust').addEventListener('click', runCustExport);
}
$('#btn-open-cust-export').addEventListener('click', openCustExportModal);

// 按客户导出全部月账单 + 记一笔日收入（含备注）
async function runCustExport() {
  const cid = $('#export-cust-select').value;
  if (!cid) { toast('请先选择客户'); return; }
  if (typeof XLSX === 'undefined') {
    toast('首次导出需加载组件，请稍候…');
    try { await ensureXLSX(); } catch (err) { alert(err.message); return; }
  }
  const wb = XLSX.utils.book_new();

  // 月账单
  const r1 = [['客户', '账期', '应收(元)', '减免/多收(元)', '已收(元)', '待收(元)', '收款状态', '开票状态', '说明', '备注']];
  S.bills.filter(b => b.customerId === cid)
    .sort((a, b) => (a.period || '').localeCompare(b.period || ''))
    .forEach(b => {
      const st = billState(b);
      const adjust = billAdjustValue(b, st);
      r1.push([custName(cid), b.period || '', b.amount || 0, adjust, paidOf(b.id), st.remaining, st.label, invState(b).label, adjust > 0 ? '减免' : (adjust < 0 ? '多收' : ''), b.note || '']);
    });
  const ws1 = XLSX.utils.aoa_to_sheet(r1);
  ws1['!cols'] = [{ wch: 12 }, { wch: 10 }, { wch: 14 }, { wch: 14 }, { wch: 12 }, { wch: 12 }, { wch: 10 }, { wch: 10 }, { wch: 8 }, { wch: 28 }];
  XLSX.utils.book_append_sheet(wb, ws1, '月账单');

  // 记一笔日收入（现结收入，不含账单收款）
  const r2 = [['日期', '费用类型', '金额(元)', '备注']];
  S.incomes.filter(i => i.customerId === cid && isCashIncome(i))
    .sort((a, b) => (a.date || '').localeCompare(b.date || ''))
    .forEach(i => r2.push([i.date || '', i.type || '进仓费', Number(i.amount) || 0, i.note || '']));
  const ws2 = XLSX.utils.aoa_to_sheet(r2);
  ws2['!cols'] = [{ wch: 12 }, { wch: 12 }, { wch: 12 }, { wch: 28 }];
  XLSX.utils.book_append_sheet(wb, ws2, '日收入');

  try {
    await exportWorkbook(wb, '客户账单_' + custName(cid) + '_' + todayStr() + '.xlsx');
    toast(isNativeApp() ? '客户账单已生成，可保存或分享' : '客户账单已导出');
    closeModal();
  } catch (err) {
    alert('客户账单导出失败：' + err.message);
  }
}

/* ---------- 备份与恢复 ---------- */
const BACKUP_STORES = ['customers', 'incomes', 'expenses', 'bills', 'payments', 'invoices', 'employees', 'wages', 'billFiles'];
const BACKUP_TEXT_FIELDS = {
  customers: ['name'], incomes: ['date'], expenses: ['date'], bills: ['period'], payments: ['date'],
  invoices: ['date'], employees: ['name'], wages: ['period'], billFiles: []
};
const BACKUP_AMOUNT_REQUIRED = new Set(['incomes', 'expenses', 'bills', 'payments', 'wages']);

function backupData() {
  return {
    app: 'company-ledger', version: 1, exportedAt: new Date().toISOString(),
    customers: S.customers, incomes: S.incomes, expenses: S.expenses,
    bills: S.bills, payments: S.payments, invoices: S.invoices,
    employees: S.employees, wages: S.wages, billFiles: S.billFiles,
    settings: S.settings
  };
}

async function exportBackupFile(filename) {
  const blob = new Blob([JSON.stringify(backupData(), null, 2)], { type: 'application/json' });
  if (isNativeApp()) {
    await shareNativeFile(filename, await blobToBase64(blob));
    return;
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

function validateBackup(data) {
  const invalid = message => new Error('备份文件无效：' + message);
  if (!data || data.app !== 'company-ledger' || !Array.isArray(data.customers)) throw invalid('这不是本软件的备份文件');
  if (data.version !== 1) throw invalid('不支持此备份版本，请使用当前版本软件重新导出');
  if (data.settings !== undefined && (!data.settings || typeof data.settings !== 'object' || Array.isArray(data.settings))) {
    throw invalid('settings 必须是对象');
  }
  const settings = data.settings || {};
  if (settings.incomeFees !== undefined && (!Array.isArray(settings.incomeFees) || settings.incomeFees.some(x => typeof x !== 'string'))) {
    throw invalid('收入费用类型格式不正确');
  }
  if (settings.roles !== undefined && (!Array.isArray(settings.roles) || settings.roles.some(x => typeof x !== 'string'))) {
    throw invalid('员工职位格式不正确');
  }
  if (settings.catGroups !== undefined) {
    if (!settings.catGroups || typeof settings.catGroups !== 'object' || Array.isArray(settings.catGroups)) throw invalid('支出分类格式不正确');
    for (const values of Object.values(settings.catGroups)) {
      if (!Array.isArray(values) || values.some(x => typeof x !== 'string')) throw invalid('支出子分类格式不正确');
    }
  }
  for (const store of BACKUP_STORES) {
    const rows = data[store] === undefined ? [] : data[store];
    if (!Array.isArray(rows)) throw invalid(store + ' 必须是数组');
    const ids = new Set();
    rows.forEach((r, index) => {
      const where = store + ' 第 ' + (index + 1) + ' 条';
      if (!r || typeof r !== 'object' || Array.isArray(r)) throw invalid(where + '不是有效记录');
      if (typeof r.id !== 'string' || !r.id.trim()) throw invalid(where + '缺少有效 id');
      if (ids.has(r.id)) throw invalid(where + '存在重复 id');
      ids.add(r.id);
      for (const field of BACKUP_TEXT_FIELDS[store]) {
        if (typeof r[field] !== 'string') throw invalid(where + '的 ' + field + ' 格式不正确');
      }
      if ((BACKUP_AMOUNT_REQUIRED.has(store) || r.amount !== undefined) && (typeof r.amount !== 'number' || !isFinite(r.amount))) {
        throw invalid(where + '的 amount 必须是有效数字');
      }
      if (r.createdAt !== undefined && (typeof r.createdAt !== 'number' || !isFinite(r.createdAt))) throw invalid(where + '的 createdAt 格式不正确');
      if (store === 'wages') {
        if (r.payments !== undefined && !Array.isArray(r.payments)) throw invalid(where + '的发放记录必须是数组');
        (r.payments || []).forEach((p, payIndex) => {
          if (!p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id.trim() || typeof p.date !== 'string' || typeof p.amount !== 'number' || !isFinite(p.amount)) {
            throw invalid(where + '的第 ' + (payIndex + 1) + ' 条发放记录格式不正确');
          }
        });
        if (r.absenceDates !== undefined && (!Array.isArray(r.absenceDates) || r.absenceDates.some(d => typeof d !== 'string'))) throw invalid(where + '的缺勤日期格式不正确');
      }
    });
  }
}

function dbRestore(data) {
  return new Promise((resolve, reject) => {
    let failure = null;
    let tx;
    try { tx = _db.transaction(STORES, 'readwrite'); } catch (err) { reject(err); return; }
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(failure || tx.error || new Error('数据库写入已回滚'));
    try {
      STORES.forEach(store => tx.objectStore(store).clear());
      BACKUP_STORES.forEach(store => (data[store] || []).forEach(record => tx.objectStore(store).put(record)));
      const settings = data.settings || {};
      Object.keys(settings).forEach(key => tx.objectStore('meta').put({ id: key, value: settings[key] }));
    } catch (err) {
      failure = err;
      tx.abort();
    }
  });
}

function renderBackupHint() {
  const el = $('#backup-hint');
  if (!el) return;
  const last = Number(S.settings.lastBackupAt) || 0;
  if (!last) {
    el.textContent = '尚未备份过，建议立即导出备份';
    el.style.color = 'var(--danger)';
    return;
  }
  const days = Math.floor((Date.now() - last) / 86400000);
  const d = new Date(last);
  const dateStr = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  el.textContent = days >= 30 ? '上次备份 ' + dateStr + '，已 ' + days + ' 天未备份' : '上次备份：' + dateStr;
  el.style.color = days >= 30 ? 'var(--warn)' : 'var(--muted)';
}

$('#btn-backup').addEventListener('click', async () => {
  try {
    await exportBackupFile('账本备份_' + todayStr() + '.json');
    S.settings.lastBackupAt = Date.now();
    await saveSetting('lastBackupAt', S.settings.lastBackupAt);
    renderBackupHint();
    toast(isNativeApp() ? '备份已生成，可保存或分享' : '备份文件已下载');
  } catch (err) {
    const msg = String((err && err.message) || err);
    alert(/cancel/i.test(msg) ? '已取消导出，未生成备份文件' : '备份导出失败：' + msg);
  }
});

/* ---------- Excel 导入现结收入 ---------- */
// 二维数组解析与判重由纯计算核心执行，页面和自动测试共用同一实现。
function parseIncomeAOA(aoa, fallbackName) {
  return LedgerCore.parseIncomeAOA(aoa, fallbackName, S.incomes, S.customers);
}

// 遍历所有工作表收集收入行；识别不了表头的工作表跳过并记录
function collectIncomeRows(wb, fileCust) {
  const allRows = [], skippedSheets = [];
  wb.SheetNames.forEach(sn => {
    const aoa = XLSX.utils.sheet_to_json(wb.Sheets[sn], { header: 1, raw: true, defval: '' });
    const r = parseIncomeAOA(aoa, fileCust);
    if (r.error) { skippedSheets.push(sn); return; }
    r.rows.forEach(row => { row.sheet = sn; allRows.push(row); });
  });
  // 同一文件、不同工作表之间也按「客户 + 业务编号」去重
  LedgerCore.dedupeIncomeRows(allRows);
  return { rows: allRows, skippedSheets };
}

// 导入预览弹窗：核对后确认写入
function openImportPreview(result) {
  if (result.error) { alert(result.error); return; }
  const rows = result.rows;
  const selectedRows = () => rows.filter(r => r.ok && !r.dup && r.selected);
  const dupCount = rows.filter(r => r.ok && r.dup).length;
  const possibleDupCount = rows.filter(r => r.ok && r.possibleDup).length;
  const badRows = rows.filter(r => !r.ok);

  const updateSummary = () => {
    const selected = selectedRows();
    const newCusts = [...new Set(selected.filter(r => r.newCust).map(r => r.name))];
    const total = sumMoney(selected.map(r => r.amount));
    $('#import-count').textContent = selected.length;
    $('#import-total').textContent = fmt(total);
    $('#import-newcust-count').textContent = newCusts.length;
    const btn = $('#btn-do-import');
    btn.disabled = !selected.length;
    btn.textContent = '确认导入 ' + selected.length + ' 条';
  };
  const rowHtml = (r, index) => {
    if (!r.ok) return '<div class="kv"><span>' + esc(r.name || '(空行)') + ' · ' + esc(r.reason) + '</span><span class="badge badge-danger">跳过</span></div>';
    if (r.dup) return '<div class="kv" style="opacity:.55"><span>' + esc(r.name) + ' · ' + r.date + (r.no ? ' · ' + esc(r.no) : '') + '</span><span>' + fmt(r.amount) + ' <span class="badge badge-gray">' + (r.fileDup ? '文件内编号重复' : '编号重复') + '</span></span></div>';
    return '<div class="kv"><span><label class="check"><input type="checkbox" data-import-index="' + index + '"' + (r.selected ? ' checked' : '') + '><span>'
      + esc(r.name) + (r.newCust ? ' <span class="badge badge-info">新客户</span>' : '') + (r.possibleDup ? ' <span class="badge badge-warn">无编号疑似重复</span>' : '')
      + '<br>' + r.date + (r.no ? ' · ' + esc(r.no) : '') + '</span></label></span><span class="pos strong">' + fmt(r.amount) + '</span></div>';
  };
  $('#modal').innerHTML =
    '<div class="modal-head"><h2>导入预览</h2><button class="modal-x" data-close>&times;</button></div>'
    + '<p class="muted" style="margin-bottom:10px">当前勾选 <b id="import-count">0</b> 条现结收入（进仓费），合计 <b id="import-total">¥0.00</b>；新建客户 <b id="import-newcust-count">0</b> 个。'
    + '<br>编号重复跳过 ' + dupCount + ' 条；无编号疑似重复 ' + possibleDupCount + ' 条（默认不勾选，可手动选择）；无效跳过 ' + badRows.length + ' 条。'
    + (result.skippedSheets && result.skippedSheets.length ? '<br>未识别、已跳过的工作表：' + result.skippedSheets.map(esc).join('、') : '')
    + '<br>已识别工作表：' + [...new Set(rows.map(r => r.sheet).filter(Boolean))].map(esc).join('、') + '</p>'
    + '<div id="import-rows" style="max-height:45vh;overflow:auto;margin-bottom:12px">' + rows.map(rowHtml).join('') + '</div>'
    + '<button class="primary" id="btn-do-import" disabled>确认导入 0 条</button>';
  $('#modal-mask').classList.remove('hidden');
  updateSummary();
  $('#import-rows').addEventListener('change', e => {
    if (!e.target.matches('[data-import-index]')) return;
    rows[Number(e.target.getAttribute('data-import-index'))].selected = e.target.checked;
    updateSummary();
  });
  $('#btn-do-import').addEventListener('click', async () => {
    const toImport = selectedRows();
    if (!toImport.length) return;
    const btn = $('#btn-do-import');
    btn.disabled = true; btn.textContent = '导入中…';
    $$('#import-rows input[type="checkbox"]').forEach(input => { input.disabled = true; });
    try {
      const nameToId = {};
      S.customers.forEach(c => { nameToId[c.name.trim()] = c.id; });
      await dbAtomicWrite(['customers', 'incomes'], tx => {
        for (const r of toImport) {
          if (!nameToId[r.name]) {
            const id = uid();
            tx.objectStore('customers').put({ id, name: r.name, createdAt: Date.now() });
            nameToId[r.name] = id;
          }
          tx.objectStore('incomes').put({ id: uid(), date: r.date, type: '进仓费', customerId: nameToId[r.name], amount: r.amount, bizNo: r.no || '', note: r.no || 'Excel导入', createdAt: Date.now() });
        }
      });
      await loadState();
      closeModal();
      renderAdd(); renderBills(); renderUnpaid();
      toast('已导入 ' + toImport.length + ' 条收入');
    } catch (err) {
      btn.disabled = false; btn.textContent = '重试导入';
      $$('#import-rows input[type="checkbox"]').forEach(input => { input.disabled = false; });
      alert('导入失败：' + err.message);
    }
  });
}

// 导入说明气泡：点灰色问号展开，固定在最上层，避免被下方面板盖住
function showImportHint(btn) {
  const pop = $('#import-hint-pop');
  pop.classList.remove('hidden');
  const r = btn.getBoundingClientRect();
  const width = Math.min(360, window.innerWidth - 24);
  const ph = pop.offsetHeight;
  const below = window.innerHeight - r.bottom - 12;
  const top = below >= ph + 8 ? r.bottom + 8 : Math.max(12, r.top - ph - 8);
  const left = Math.min(Math.max(12, r.left - 12), window.innerWidth - width - 12);
  pop.style.width = width + 'px';
  pop.style.left = left + 'px';
  pop.style.top = top + 'px';
}
function hideImportHint() {
  const pop = $('#import-hint-pop');
  const btn = $('#btn-import-hint');
  if (pop) pop.classList.add('hidden');
  if (btn) btn.setAttribute('aria-expanded', 'false');
}
$('#btn-import-hint').addEventListener('click', e => {
  e.stopPropagation();
  const pop = $('#import-hint-pop');
  if (pop.classList.contains('hidden')) {
    showImportHint(e.currentTarget);
    e.currentTarget.setAttribute('aria-expanded', 'true');
  } else {
    hideImportHint();
  }
});
document.addEventListener('click', e => {
  if (e.target.closest('#import-hint-pop') || e.target.closest('#btn-import-hint')) return;
  hideImportHint();
});
// 滚动或切换页面时收起，避免气泡位置错乱
window.addEventListener('scroll', () => hideImportHint(), true);
$('#btn-import-xlsx').addEventListener('click', () => $('#import-xlsx-file').click());
$('#import-xlsx-file').addEventListener('change', e => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  (async () => {
    try { await ensureXLSX(); } catch (err) { alert(err.message); return; }
    const reader = new FileReader();
    reader.onload = () => {
      try {
        const wb = XLSX.read(reader.result, { type: 'array', cellDates: true });
        const fileCust = file.name.replace(/\.(xlsx|xls)$/i, '').trim();
        const result = collectIncomeRows(wb, fileCust);
        if (!result.rows.length) { alert('未识别到有效数据：工作表需要「日期、进仓费（或金额）」列；客户列可选，无客户列时用文件名作为客户名'); return; }
        openImportPreview(result);
      } catch (err) { alert('Excel 解析失败：' + err.message); }
    };
    reader.onerror = () => alert('文件读取失败，请重试');
    reader.readAsArrayBuffer(file);
  })();
});

$('#btn-restore').addEventListener('click', () => $('#restore-file').click());
$('#restore-file').addEventListener('change', e => {
  const f = e.target.files[0];
  e.target.value = '';
  if (f) importBackup(f);
});
async function importBackup(file) {
  let data;
  try { data = JSON.parse(await file.text()); } catch (_) { alert('无法解析备份文件，请确认是本软件导出的 JSON'); return; }
  try { validateBackup(data); } catch (err) { alert(err.message + '\n\n当前数据未做任何修改。'); return; }
  if (!confirm('导入备份会覆盖当前全部数据，确定继续吗？')) return;
  try {
    await dbRestore(data);
  } catch (err) {
    alert('恢复失败，数据库已回滚，原数据未改变：' + (err.message || err));
    return;
  }
  try {
    await loadState();
    renderPage(currentPage);
    toast('备份已恢复');
  } catch (err) {
    alert('数据已恢复，但页面刷新失败，请重新打开软件：' + (err.message || err));
  }
}

/* ---------- 初始化 ---------- */
(async function init() {
  try {
    await openDB();
  } catch (err) {
    return;
  }
  await loadState();
  await migrateCategories();
  if (!S.settings.seeded) {
    await dbAtomicWrite(['customers', 'meta'], tx => {
      for (const n of ['祺盾', '孙海洋', '陈武', '傲通']) {
        tx.objectStore('customers').put({ id: uid(), name: n, createdAt: Date.now() });
      }
      tx.objectStore('meta').put({ id: 'seeded', value: true });
    });
    await loadState();
  }
  if ($('#tx-date')) $('#tx-date').value = todayStr();
  renderPage(currentPage); // 打开网页即渲染当前页（默认记一笔），避免首屏空白需切页才出数据
  renderUnpaid();
})();

// PWA：注册离线缓存，安装到手机桌面后可全屏、离线打开。
if (!isNativeApp() && 'serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost')) {
  window.addEventListener('load', () => {
    const hadController = !!navigator.serviceWorker.controller;
    navigator.serviceWorker.register('./sw.js').then(reg => {
      if (reg.waiting) showUpdateBar(reg);
      reg.addEventListener('updatefound', () => {
        const nw = reg.installing;
        if (!nw) return;
        nw.addEventListener('statechange', () => {
          if (nw.state === 'installed' && navigator.serviceWorker.controller) showUpdateBar(reg);
        });
      });
      setInterval(() => { reg.update().catch(() => {}); }, 3600000);
    }).catch(() => {});
    // 新版本接管后提示刷新（首次安装不提示）
    if (hadController) navigator.serviceWorker.addEventListener('controllerchange', () => showUpdateBar());
  });
}
function showUpdateBar(reg) {
  if (document.getElementById('update-bar')) return;
  const bar = document.createElement('div');
  bar.id = 'update-bar';
  bar.innerHTML = '<span>发现新版本</span><button type="button">立即刷新</button>';
  bar.querySelector('button').addEventListener('click', () => {
    if (reg && reg.waiting) reg.waiting.postMessage('SKIP_WAITING');
    setTimeout(() => location.reload(), 300);
  });
  document.body.appendChild(bar);
}
