/* app.js —— 网页版路由与视图（今日 / 专题 / 编辑 / 群组 / 我的）
 * 功能规则与微信小程序端一致：单日聚焦、专题筛选（月/日/类别/关键词/重置）、
 * 整篇标题、checkbox 可选、首页卡片只显示标题+进度、模板、分类、共享字段、群组。
 */
import {
  PRESET_CATEGORIES, TODO_TEMPLATES, templateMeta, getDefaultTemplateByCategory, categoryOptions,
  getTodoTitlePreview, getTodoDate, filterTodos, tasksStat, isTodoCompleted, normalizeTasks,
  todayStr, shiftDate, dayInfo, fmtMinute, daysInMonth, tsToDateStr, esc, debounce, uid, uuid, formatDailyTodoTitle, getDailyTodoByDate, dailyHasContent, mergeDuplicateDailyTodos
} from './util.js?v31214';
import { TodoRepository, GroupRepository, getLocalUser, saveLocalUser, newTodoDoc, exportAll, importAll, uploadLocalToCloud } from './db.js?v31214';
import { USE_SUPABASE, SUPABASE_URL, SUPABASE_ANON_KEY } from './config.js?v31214';
import { initAuth, supaState, signInWithEmail, signOutCloud, verifyWithCode, signInWithPasswordOrSignup, CloudTodoRepository, CloudGroupRepository } from './supabase-db.js?v31214';
import { createPaperEditor } from './paper.js?v31214';
import { getTodoProgress, weekUnfinishedDates, fmtShortDate, sortTopicTodos, THEMES, THEME_BGS, datesForRule, hasTaskFromRule, defaultCalendar, isChinaLegalHoliday, safeTasksArray, isTodoSharedToGroupDoc, getCreatorIdOf, getCreatorColor, tasksStat as tasksStat2 } from './util.js?v31214';
import { getMeta, setMeta, localSnapshot, getTombstones, localPutTodo, localDelTodo, localPutGroup, localDelGroup } from './db.js?v31214';

const view = document.getElementById('view');
const tabbar = document.getElementById('tabbar');
const toastEl = document.getElementById('toast');
const offlineEl = document.getElementById('offline');

console.log('[App] root render start (module loaded)');
const state = {
  user: null,
  todos: [],
  groups: [],
  daily: { date: todayStr(), viewMode: 'tasks', doc: null, editor: null, draftId: null, creating: false },
  filters: { selectedMonth: '', selectedDay: '', selectedCategoryId: null, keyword: '' },
  edit: null, // { doc, isNew, editor, saveTimer, dirty }
  pref: { dailyMode: 'tasks', cateMode: 'expanded', lastCateTodoId: '' }, // 专题默认放大版（记忆上次浏览；无记录自动回缩小版）
  theme: { themeId: 'morandi-green', bgId: 'none' },
  bulkRules: [],
  workdayCal: null,
  cate: { doc: null, editor: null }
};

/* ---------- v2.3 主题 / 偏好 ---------- */
function applyTheme() {
  const t = state.theme || { themeId: 'cream', bgId: 'none' };
  document.documentElement.setAttribute('data-theme', t.themeId || 'cream');
  document.documentElement.setAttribute('data-bg', t.bgId || 'none');
}
async function loadPrefs() {
  try {
  const [pref, theme, rules, cal] = await Promise.all([
    getMeta('viewPref', null), getMeta('theme', null), getMeta('bulkRules', null), getMeta('workdayCal', null)
  ]);
  if (pref) state.pref = Object.assign(state.pref, pref);
  if (theme) state.theme = Object.assign(state.theme, theme);
  if (rules) state.bulkRules = rules;
  const yy = new Date().getFullYear();
  let wcal = cal;
  if (!wcal || ((!wcal.holidays || !wcal.holidays.length) && (!wcal.extraWorkdays || !wcal.extraWorkdays.length) && !wcal.userEdited)) {
    wcal = defaultCalendar(yy); // 内置中国日历；未内置年份 configured=false → 界面提示
  }
  state.workdayCal = wcal;
  state.daily.viewMode = state.pref.dailyMode === 'compact' ? 'compact' : 'tasks';
  state.daily.date = state.daily.date || todayStr();
  applyTheme();
  } catch (e) {
    console.error('[Prefs] load failed:', e);
    state.daily.viewMode = 'tasks';
    state.daily.date = state.daily.date || todayStr();
    applyTheme();
  }
}

function toast(msg) {
  toastEl.textContent = msg;
  toastEl.classList.remove('hide');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => toastEl.classList.add('hide'), 1800);
}
window.__toast = toast;

function sanitizeTodos(list) {
  const arr = Array.isArray(list) ? list : [];
  arr.forEach((t) => {
    if (!t || typeof t !== 'object') return;
    if (!Array.isArray(t.tasks)) {
      console.error('[DataRepair] todo.tasks 非数组，读时修复:', t.id, typeof t.tasks);
      t.tasks = safeTasksArray(t.tasks);
      TodoRepository.updateTodo(t).catch(() => {});
    }
  });
  return arr;
}

async function reloadAll() {
  // v2.5 本地优先：永远先读本机（无网络依赖、秒开）；云端由后台同步引擎合并
  const snap = await localSnapshot();
  let todos = sanitizeTodos(snap.todos);
  // v3.12.9：本地缓存异常/为空但 2 分钟内刚同步成功 → 用云端新鲜数据，避免界面被空本地覆盖
  if ((!todos || !todos.length) && window.__cloudOk && window.__cloudFresh && window.__cloudFresh.length) {
    console.warn('[Reload] 本地为空但云端有新数据，采用云端快照', window.__cloudFresh.length);
    todos = window.__cloudFresh;
  }
  state.todos = todos;
  let groups = Array.isArray(snap.groups) ? snap.groups : [];
  if ((!groups || !groups.length) && window.__cloudOk && window.__cloudFreshGroups && window.__cloudFreshGroups.length) {
    groups = window.__cloudFreshGroups;
  }
  state.groups = groups;
  state.user = snap.user;
}

/* ================= v2.5 后台云同步引擎（静默、可达才写、LWW 合并） ================= */
let syncRunning = false;
let syncRetried = false;
let syncTrace = [];
let syncStartedAt = 0;
let syncBadgeEl = null;
let lastSyncAt = 0;
function setBadge(mode) {
  if (!syncBadgeEl) {
    syncBadgeEl = document.createElement('div');
    syncBadgeEl.id = 'sync-badge';
    syncBadgeEl.onclick = async () => {
      if (syncBadgeEl.dataset.mode === 'login') { location.hash = '#/mine'; return; }
      toast('正在尝试连接云端…');
      await tryCloudSync();
      if (!window.__cloudOk && supaState().active) {
        toast('连接失败：' + (window.__cloudErr || '未知原因') + '；请到「我的 → 云端诊断」查看详情');
      }
    };
    document.body.appendChild(syncBadgeEl);
  }
  if (!USE_SUPABASE) { syncBadgeEl.style.display = 'none'; return; }
  if (!supaState().active) {
    // v2.6.1：未登录明确可见，避免「以为在同步其实一直单机」
    syncBadgeEl.style.display = '';
    syncBadgeEl.textContent = '☁ 未登录 · 点我登录';
    syncBadgeEl.dataset.mode = 'login';
    return;
  }
  syncBadgeEl.dataset.mode = '';
  syncBadgeEl.style.display = '';
  if (mode === 'ok') syncBadgeEl.textContent = '☁ 已同步';
  else if (mode === 'sync') syncBadgeEl.textContent = '☁ 同步中…';
  else syncBadgeEl.textContent = '⚠ 单机模式 · 点我重试';
}
async function tryCloudSync() {
  if (!USE_SUPABASE || !supaState().active) { setBadge('off'); return; }
  if (syncRunning) {
    // 看门狗：超过 40s 仍未结束的同步视为卡死，放行重试
    if (Date.now() - syncStartedAt > 40000) { syncTrace.push('[watchdog] release stuck sync'); window.__syncTrace = syncTrace; syncRunning = false; }
    else return;
  }
  syncRunning = true;
  syncStartedAt = Date.now();
  syncTrace = [];
  const step = (t) => { syncTrace.push(t); window.__syncTrace = syncTrace; console.log('[Sync]', t); };
  const withTimeout = (p, ms, label) => Promise.race([
    p,
    new Promise((_, rej) => setTimeout(() => rej(new Error(label + ' 超时(' + ms + 'ms)')), ms)),
  ]);
  setBadge('sync');
  try {
    step('1 云端读取开始');
    const cloudTodos = await withTimeout(CloudTodoRepository.getTodos(), 20000, '云端读取');
    step('1 云端读取完成 ' + ((cloudTodos || []).length) + ' 篇');
    const local = sanitizeTodos((await withTimeout(localSnapshot(), 15000, '本地快照')).todos);
    step('2 本地 ' + local.length + ' 篇');
    const tombs = await withTimeout(getTombstones(), 10000, '墓碑读取');
    step('3 墓碑 ' + ((tombs || []).length) + ' 条');
    for (const tb of tombs) { await CloudTodoRepository.deleteTodo(tb.id).catch(() => {}); }
    let pushed = 0;
    for (const lt of local) {
      const ct = cloudTodos.find((c) => c.id === lt.id);
      if (!ct) { await withTimeout(CloudTodoRepository.createTodo(lt), 20000, '上传新建'); pushed++; step('4 上传 ' + String(lt.id).slice(0, 6)); }
      else if ((lt.updateTime || 0) > (ct.updateTime || 0)) { await withTimeout(CloudTodoRepository.updateTodo(lt), 20000, '上传更新'); pushed++; step('4 更新 ' + String(lt.id).slice(0, 6)); }
    }
    step('4 上传完成 pushed=' + pushed);
    if (pushed > 0) toast('已同步 ' + pushed + ' 条改动到云端');
    const fresh = sanitizeTodos(await withTimeout(CloudTodoRepository.getTodos(), 20000, '云端回读'));
    step('5 云端回读 ' + fresh.length + ' 篇');
    const freshIds = {};
    for (const ft of fresh) { if (ft && ft.id) freshIds[ft.id] = 1; }
    const prevSync = lastSyncAt;
    for (const lt of local) {
      if (lt && !freshIds[lt.id] && (lt.updateTime || 0) <= prevSync) await localDelTodo(lt.id);
    }
    let pi = 0;
    for (const t of fresh) {
      if (!t || !t.id) { step('6 跳过坏行(undefined/无id)'); continue; }
      step('6 落盘 ' + String(t.id).slice(0, 6) + ' 开始');
      await withTimeout(localPutTodo(t), 10000, '本地落盘');
      pi++;
    }
    step('6 本地落盘 ' + pi + ' 篇完成');
    state.todos = fresh;
    try {
      const gs = await CloudGroupRepository.getMyGroups();
      state.groups = gs;
      window.__cloudFreshGroups = gs;
      window.__cloudFreshGroupsAt = Date.now();
      for (const g of gs) { await localPutGroup(g).catch(() => {}); }
    } catch (e) { /* 群组保留本地 */ }
    step('7 群组完成');
    lastSyncAt = Date.now();
    window.__cloudOk = true;
    window.__cloudFresh = fresh;
    window.__cloudFreshAt = Date.now();
    step('8 同步完成 state=' + fresh.length);
    setBadge('ok');
    maybeNotifyEditRecords();
    console.log('[Sync] cloud ok, todos:', fresh.length);
    // v3.12.7：同步完成后刷新当前视图（数据已在 state.todos，但屏幕可能还是同步前的空列表）；
    // 正在输入/编辑页时不打扰，避免抢焦点收键盘
    try {
      const ae = document.activeElement;
      const editing = ae && (ae.isContentEditable || ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT');
      const route = (location.hash || '#/daily').replace('#/', '').split('/')[0] || 'daily';
      if (!editing && route !== 'edit' && route !== 'panel') render();
    } catch (e) { console.error('[Sync] render after sync failed:', e); }
  } catch (e) {
    step('失败：' + ((e && e.message) || e) + ' |堆栈| ' + String((e && e.stack) || '').split('\n').slice(1, 3).join(' <- ').slice(0, 220));
    window.__cloudOk = false;
    window.__cloudErr = (e && (e.message || e.code || e)) || 'unknown';
    console.error('[Sync] cloud failed:', e);
    setBadge('local'); // v3.12.3：失败必须落回「单机模式·点我重试」，不能卡在「同步中」
  } finally {
    syncRunning = false;
  }
}

function showDiagModal(lines) {
  let el = document.getElementById('diag-modal');
  if (el) el.remove();
  el = document.createElement('div');
  el.id = 'diag-modal';
  el.style.cssText = 'position:fixed;inset:0;z-index:200;background:rgba(0,0,0,.45);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:16px';
  const box = document.createElement('div');
  box.style.cssText = 'max-width:560px;width:100%;max-height:64vh;overflow:auto;background:#fff;border-radius:14px;padding:14px;font-size:12px;line-height:1.7;white-space:pre-wrap;word-break:break-all';
  box.textContent = lines.join('\n');
  const btn = document.createElement('button');
  btn.className = 'btn ghost';
  btn.textContent = '关闭';
  btn.style.marginTop = '10px';
  btn.onclick = () => el.remove();
  el.appendChild(box);
  el.appendChild(btn);
  el.addEventListener('click', (e) => { if (e.target === el) el.remove(); });
  document.body.appendChild(el);
}
/* v3.12.2 云端诊断：逐步探测 网络/登录/读/写/群组，真实报错直接展示给用户 */
async function runCloudDiag() {
  const L = ['☁ 云端诊断 ' + new Date().toLocaleString()];
  const t0 = Date.now();
  try {
    const r = await fetch(SUPABASE_URL + '/rest/v1/todos?select=id&limit=1', { headers: { apikey: SUPABASE_ANON_KEY } });
    L.push('① 网络→supabase.co：HTTP ' + r.status + '，' + (Date.now() - t0) + 'ms ' + (r.ok ? '✓' : '✗'));
  } catch (e) { L.push('① 网络→supabase.co：失败 ✗ ' + ((e && e.message) || e) + '（当前网络连不上云端域名，请换 Wi‑Fi/手机流量后重试）'); }
  try {
    const s = supaState();
    L.push('② 登录状态：' + (s.active ? '已登录 ' + (s.email || s.uid) : '未登录 ✗（请先到下方登录）'));
  } catch (e) { L.push('② 登录状态异常：' + ((e && e.message) || e)); }
  try {
    const list = await CloudTodoRepository.getTodos();
    L.push('③ 云端读取 To Do：成功 ✓（' + ((list || []).length) + ' 篇）');
  } catch (e) { L.push('③ 云端读取 To Do：失败 ✗ ' + ((e && e.message) || e)); }
  try {
    const doc = { id: uuid(), title: 'diag-probe', titleCustom: true, titleStyle: null, moduleType: 'daily', categoryId: 1, categoryName: '日常每天 Todo', targetDate: todayStr(), tasks: [], templateId: 'none', colorKey: 'mint', isShared: false, groupId: '', shareGroupIds: [], isDone: false, isPinned: false, pinnedAt: '', createTime: Date.now(), updateTime: Date.now() };
    await CloudTodoRepository.createTodo(doc);
    await CloudTodoRepository.deleteTodo(doc.id);
    L.push('④ 云端写入+删除探测：成功 ✓');
  } catch (e) { L.push('④ 云端写入+删除探测：失败 ✗ ' + ((e && e.message) || e)); }
  try {
    const gs = await CloudGroupRepository.getMyGroups();
    L.push('⑤ 群组读取：成功 ✓（' + ((gs || []).length) + ' 个群）');
  } catch (e) { L.push('⑤ 群组读取：失败 ✗ ' + ((e && e.message) || e)); }
  if (window.__syncTrace && window.__syncTrace.length) {
    L.push('', '最近一次同步轨迹：');
    window.__syncTrace.slice(-14).forEach((t) => L.push('  · ' + t));
  }
  try {
    const snapN = await localSnapshot().then((x) => (x.todos || []).length).catch(() => 'err');
    L.push('', '当前界面数据：state.todos=' + state.todos.length + '；本地快照=' + snapN + '；云端=' + ((await CloudTodoRepository.getTodos().catch(() => [])) || []).length + '；资源版本=v3127r3');
  } catch (e) { /* noop */ }
  L.push('', '说明：①失败=网络屏蔽云端域名；③④⑤失败=请截图本窗口发给助手继续修。');
  showDiagModal(L);
}
function queueSync() { setTimeout(() => tryCloudSync(), 300); }
setInterval(() => tryCloudSync(), 45000);
window.addEventListener('online', () => queueSync());
document.addEventListener('visibilitychange', () => { if (!document.hidden) queueSync(); });

/* ================= 路由 ================= */
function parseHash() {
  const h = (location.hash || '#/daily').replace(/^#\/?/, '');
  const [path, query] = h.split('?');
  const parts = path.split('/').filter(Boolean); // ['edit','id']
  const params = new URLSearchParams(query || '');
  return { parts, params };
}

async function render() {
  let parts, params;
  try {
  ({ parts, params } = parseHash());
  flushEditSave();
  flushDailySave();
  flushCateSave();
  if (parts[0] !== 'edit') document.body.classList.remove('edit-settings-open'); // v3.1 离开编辑页收起设置抽屉
  const editingDraft = parts[0] === 'edit' && state.daily.draftId && parts[1] === state.daily.draftId;
  if (!editingDraft) cleanupDailyDraft();
  if (state.edit && state.edit.editor) { state.edit.editor.destroy(); state.edit.editor = null; }
  destroyDailyEditor();
  state.edit = null;
  await reloadAll();

  const route = parts[0] || 'daily';
  if (route !== 'daily') clearSelMode(); // v3.5：离开今日页清空选择状态
  document.querySelectorAll('#tabbar a').forEach((a) => {
    a.classList.toggle('active', a.dataset.tab === route);
  });

  {
    if (route === 'daily') renderDaily();
    else if (route === 'cate') renderCate();
    else if (route === 'groups') renderGroups();
    else if (route === 'group') renderGroupDetail(parts[1] || '');
    else if (route === 'mine') renderMine();
    else if (route === 'edit') {
      // v3.7：整篇编辑独立页取消——已有 ToDo 重定向回所属页面（新建仍走 renderEdit）
      const rid = parts[1];
      const rt = rid && rid !== 'new' ? state.todos.find((x) => x.id === rid) : null;
      if (rt && rt.moduleType === 'categorized') {
        state.pref.cateMode = 'expanded';
        state.pref.lastCateTodoId = rt.id;
        setMeta('viewPref', state.pref);
        history.replaceState(null, '', '#/cate');
        renderCate();
      } else if (rt && rt.moduleType === 'daily') {
        if (rt.targetDate) state.daily.date = rt.targetDate;
        state.daily.viewMode = 'tasks';
        state.pref.dailyMode = 'tasks';
        setMeta('viewPref', state.pref);
        history.replaceState(null, '', '#/daily');
        renderDaily();
      } else {
        await renderEdit(parts[1], params);
      }
    }
    else if (route === 'panel') renderPanelPage(parts[1]);
    else renderDaily();
  }
  window.__booted = true;
  if (USE_SUPABASE && supaState().active && window.__cloudOk !== true) queueSync();
  } catch (err) {
    console.error('[DailyPage] load failed:', err);
    window.__booted = true; // 错误边界也算启动成功（有可见反馈）
    try {
      view.innerHTML = `<div class="card empty">
        <div>页面加载失败</div>
        <div class="t-mut" style="margin:8px 0">${esc(String((err && err.message) || err))}</div>
        <button class="btn primary" id="r-retry">重试</button>
      </div>`;
      const rb = document.getElementById('r-retry');
      if (rb) rb.onclick = () => render();
    } catch (_) { /* 视图容器都不可用时至少控制台有日志 */ }
  }

  window.scrollTo(0, 0);
}
window.addEventListener('error', (ev) => {
  console.error('[GlobalError]', ev.message, ev.filename, ev.lineno);
  if (window.__toast) window.__toast('页面异常：' + ev.message);
});
window.addEventListener('unhandledrejection', (ev) => {
  console.error('[UnhandledPromiseRejection]', ev.reason);
});
window.addEventListener('hashchange', () => {
  console.log('[Navigation] hashchange:', location.hash);
  render();
});
document.addEventListener('click', (e) => {
  const tab = e.target.closest && e.target.closest('#tabbar a');
  if (tab) console.log('[Navigation] tab click:', tab.dataset.tab, tab.getAttribute('href'));
}, true);

/* ================= 通用：Todo 卡片 ================= */
function todoCardHtml(todo) {
  const st = tasksStat(todo.tasks);
  const badges = [];
  if (todo.isPinned) badges.push('<span class="badge share">置顶</span>');
  if (todo.isShared) badges.push('<span class="badge share">共享</span>');
  if (todo.isDone) badges.push('<span class="badge done">已完成</span>');
  const cat = todo.moduleType === 'categorized' && todo.categoryId ? `<span>${esc(todo.categoryName || '')}</span>` : '';
  return `<div class="card todo-card ${selState.mode ? 'is-selection-mode' : ''} ${selState.ids.has(todo.id) ? 'is-selected' : ''}" data-id="${todo.id}" data-sel-id="${todo.id}">
    ${selState.mode ? `<div class="todo-mini-select-indicator ${selState.ids.has(todo.id) ? 'is-selected' : ''}">${selState.ids.has(todo.id) ? '✓' : ''}</div>` : ''}
    <div class="title">${isTodoCompleted(todo) ? '<span class="todo-completed-label">【已完成】</span>' : ''}${esc(getTodoTitlePreview(todo, 24))}</div>
    <div class="meta">
      ${badges.join('')}
      ${cat}
      ${st.total ? `<span>已完成 ${st.done}/${st.total}</span>` : '<span>无勾选框任务</span>'}
      <span class="spacer"></span>
      <span>${esc(fmtMinute(todo.updateTime || todo.createTime))}</span>
    </div>
    <div class="card-progress"><div class="fill" style="width:${st.percent}%"></div></div>
  </div>`;
}

function bindCards(container) {
  container.addEventListener('click', (e) => {
    const card = e.target.closest('.todo-card');
    if (card) location.hash = '#/edit/' + card.dataset.id;
  });
}

/** template id → 纸张类名（装饰边框 + 纸张底纹 lines/grid/dots） */
function paperClassOf(tplId) {
  const m = templateMeta(tplId) || {};
  return (m.cls ? m.cls + ' ' : '') + (m.paper && m.paper !== 'plain' ? 'ps-' + m.paper : '');
}

/* ============ 今日（v2.0：每天仅一篇 daily Todo，默认直接展开 tasks） ============ */
let dailyMergeDone = false;
let dailySave = null; // { timer, dirty, doc, editor }

/** 旧数据兼容：同一天多篇 daily 自动合并落库（tasks 串接进最早一篇，其余删除；幂等） */
async function persistDailyMerge() {
  if (dailyMergeDone) return;
  const merged = mergeDuplicateDailyTodos(state.todos);
  const dups = merged.filter((t) => t._mergedFrom && t._mergedFrom.length > 1);
  if (!dups.length) return;
  dailyMergeDone = true;
  try {
    for (const g of dups) {
      const first = state.todos.find((t) => t.id === g._mergedFrom[0]);
      if (!first) continue;
      first.tasks = g.tasks;
      first.title = formatDailyTodoTitle(g.targetDate);
      first.titleCustom = true;
      first.createTime = g.createTime;
      first.updateTime = g.updateTime;
      first.isDone = isTodoCompleted(g.tasks);
      await TodoRepository.updateTodo(first);
      for (const id of g._mergedFrom.slice(1)) {
        await TodoRepository.deleteTodo(id);
        state.todos = state.todos.filter((t) => t.id !== id);
      }
    }
    destroyDailyEditor();
    toast('已自动合并同一天的重复 Todo');
    renderDaily();
  } catch (e) {
    dailyMergeDone = false;
    toast('合并失败：' + e.message);
  }
}

/** 懒创建：只有点「＋ 添加任务」才创建当天唯一一篇 Todo（标题=YYYYMMDD）；打开/切换日期不创建空 Todo */
async function createDailyDoc() {
  if (state.daily.creating) return;
  state.daily.creating = true;
  try {
    const date = state.daily.date;
    const doc = newTodoDoc({
      moduleType: 'daily',
      targetDate: date,
      title: formatDailyTodoTitle(date),
      titleCustom: true,
      templateId: 'none', // v3.6：新建不强制套用默认模板
      paperStyle: 'plain',
      tasks: [{ id: uid('t'), text: '', completed: false, hasCheckbox: true }]
    }, state.user);
    await TodoRepository.createTodo(doc);
    state.todos.push(doc);
    state.daily.draftId = doc.id; // 始终没输入内容则离开时回收，保证不留空 Todo
    return doc;
  } finally {
    state.daily.creating = false;
  }
}

function scheduleDailySave() {
  if (!dailySave) return;
  dailySave.dirty = true;
  clearTimeout(dailySave.timer);
  dailySave.timer = setTimeout(() => { flushDailySave(); }, 700);
}

/** 自动保存当天 Todo：daily 标题锁死为日期，不接受编辑器标题修改 */
async function flushDailySave() {
  if (!dailySave || !dailySave.dirty) return;
  const { doc, editor } = dailySave;
  dailySave.dirty = false;
  const tasks = normalizeTasks(editor.getPayload().tasks);
  doc.tasks = tasks;
  doc.isDone = isTodoCompleted(tasks);
  doc.updateTime = Date.now();
  doc.lastEditedBy = state.user ? state.user.ownerId : '';
  doc.lastEditedByName = state.user ? state.user.nickName : '';
  doc.title = formatDailyTodoTitle(doc.targetDate);
  doc.titleCustom = true;
  try {
    await TodoRepository.updateTodo(doc);
    queueSync(); // v2.6：落库后触发后台云同步
    const i = state.todos.findIndex((t) => t.id === doc.id);
    if (i >= 0) state.todos[i] = doc;
    if (state.daily.draftId === doc.id && tasks.some((t) => (t.text || '').trim())) state.daily.draftId = null;
  } catch (e) {
    dailySave.dirty = true;
    toast('保存失败：' + e.message);
  }
}

function destroyDailyEditor() {
  if (state.daily.editor) { state.daily.editor.destroy(); state.daily.editor = null; }
  if (dailySave) { clearTimeout(dailySave.timer); dailySave = null; }
  window.__flushDailySave = null;
}

/** 懒创建后始终没有任何输入的空草稿 → 切日期/切视图/离开路由时删除 */
function cleanupDailyDraft() {
  const st = state.daily;
  if (!st.draftId) return;
  let tasks = [];
  if (st.editor) tasks = normalizeTasks(st.editor.getPayload().tasks);
  else if (dailySave && dailySave.doc) tasks = dailySave.doc.tasks || [];
  const hasText = tasks.some((t) => (t.text || '').trim());
  const id = st.draftId;
  st.draftId = null;
  if (!hasText) {
    TodoRepository.deleteTodo(id);
    state.todos = state.todos.filter((t) => t.id !== id);
  }
}

function updateProgressDom(prefix, tasks) {
  const p = getTodoProgress({ tasks });
  const pct = document.getElementById(prefix + '-pct');
  if (!pct) return;
  pct.textContent = p.progressPercent + '%';
  const st = document.getElementById(prefix + '-stat');
  if (st) st.textContent = p.completedTasks + ' / ' + p.totalTasks + ' 项带勾选框任务';
  const fl = document.getElementById(prefix + '-fill');
  if (fl) fl.style.width = p.progressPercent + '%';
}

function renderDaily() {
  const d = state.daily.date || todayStr();
  state.daily.date = d;
  const info = dayInfo(d);
  const isToday = d === todayStr();
  document.body.classList.remove('editing');
  destroyCateEditor();

  const allDaily = state.todos.filter((t) => t.moduleType === 'daily');
  const mergedAll = mergeDuplicateDailyTodos(allDaily);
  const dayTodo = getDailyTodoByDate(mergedAll, d);
  if (dayTodo && dayTodo._mergedFrom) delete dayTodo._mergedFrom;
  // v3.10：每日缩小版 = 全部「每日 ToDo」（不按日期过滤、不含专题；专题 ToDo 只在专题页显示；置顶仅影响每日内部排序）
  const compactList = mergedAll.map((t) => {
    const s = getTodoProgress(t);
    const isCate = t.moduleType === 'categorized';
    return {
      id: t.id,
      moduleType: t.moduleType || 'daily',
      isPinned: !!t.isPinned,
      categoryName: t.categoryName || '',
      title: (t.title || '').trim() || (isCate ? getTodoTitlePreview(t, 24) : formatDailyTodoTitle(t.targetDate)),
      date: isCate ? fmtMinute(t.createTime || t.updateTime || Date.now()).slice(0, 10) : t.targetDate,
      upd: t.updateTime || t.createTime || 0,
      done: s.completedTasks, total: s.totalTasks, percent: s.progressPercent,
      doneAll: isTodoCompleted(t)
    };
  }).sort((a, b) => ((b.isPinned ? 1 : 0) - (a.isPinned ? 1 : 0))
    || (a.date === b.date ? (b.upd - a.upd) : ((a.date || '') < (b.date || '') ? 1 : -1))); // v3.11: 每日缩小版按当篇日期从晚到早
  if (state.daily.viewMode !== 'compact') clearSelMode(); // v3.5：切换出缩小版时清空选择状态
  const stat = dayTodo ? getTodoProgress(dayTodo) : null;
  const week = weekUnfinishedDates(state.todos, todayStr());
  console.log('[DailyPage] selectedDate:', d, 'viewMode:', state.daily.viewMode, 'dailyTodo:', dayTodo ? dayTodo.id : null);

  const head = `
    <div class="today-compact-header">
      <div class="today-date-week-row">
        <button class="arrow-btn" id="d-prev">‹</button>
        <span class="today-date-text">${esc(info.label)}</span>
        ${isToday ? `<span class="today-week-text">${esc(info.week)}</span>` : ''}
        <button class="arrow-btn" id="d-next">›</button>
        ${isToday ? '' : '<button class="arrow-btn today-back" id="d-today">今天</button>'}
      </div>
      <div class="today-action-row">
        <input type="date" class="today-date-filter" id="d-pick" value="${d}" />
        <button class="btn" id="d-mode">${state.daily.viewMode === 'tasks' ? '切换缩小' : '展开视图'}</button>
        <button class="btn primary" id="d-add">新建 todo</button>
      </div>
    </div>`;
  const weekRow = week.length ? `
    <div class="card week-chips">
      <span class="lbl">过去一周还有未完成：</span>
      ${week.map((w) => `<button class="chip-btn" data-wdate="${w.date}">${fmtShortDate(w.date)}　${w.count} 项未完成</button>`).join('')}
    </div>` : '';

  if (state.daily.viewMode === 'compact') {
    destroyDailyEditor();
    view.innerHTML = head + weekRow + `
      <div id="d-compact">
        ${compactList.length ? compactList.map((c) => `
        <div class="card daily-compact-card ${selState.mode ? 'is-selection-mode' : ''} ${selState.ids.has(c.id) ? 'is-selected' : ''}" data-date="${esc(c.date)}" data-mod="${esc(c.moduleType)}" data-sel-id="${esc(c.id)}">
          ${selState.mode ? `<div class="todo-mini-select-indicator ${selState.ids.has(c.id) ? 'is-selected' : ''}">${selState.ids.has(c.id) ? '✓' : ''}</div>` : ''}
          <div class="dcc-row">
            <span class="dcc-title">${c.isPinned ? '<span class="badge share">置顶</span>' : ''}${c.moduleType === 'categorized' ? `<span class="badge">专题${c.categoryName && c.categoryName !== '未分类' ? '·' + esc(c.categoryName) : ''}</span>` : ''}${c.doneAll ? '<span class="todo-completed-label">【已完成】</span>' : ''}${esc(c.title)}</span>
            <span class="dcc-stat">${c.moduleType === 'categorized' ? esc(c.date) + ' · ' : ''}完成 ${c.done} / ${c.total} · ${c.percent}%</span>
          </div>
          <div class="progress-track"><div class="progress-fill" style="width:${c.percent}%"></div></div>
        </div>`).join('') : '<div class="empty">还没有带任务的 ToDo，切回展开视图添加第一条任务</div>'}
      </div>
      ${selState.mode ? selectionBarHtml() : ''}`;
    bindDailyHead(d);
    bindWeekChips();
    const dcomp = document.getElementById('d-compact');
    if (selState.mode) bindSelectionBar(() => renderDaily());
    attachLongPressSelect(dcomp, () => renderDaily());
    dcomp.addEventListener('click', (e) => {
      const card = e.target.closest('.daily-compact-card');
      if (!card) return;
      if (card.dataset.mod === 'categorized') {
        // v3.7：点专题卡片 → 跳到专题页放大版直接编辑
        state.pref.cateMode = 'expanded';
        state.pref.lastCateTodoId = card.dataset.selId;
        setMeta('viewPref', state.pref);
        location.hash = '#/cate';
        return;
      }
      state.daily.date = card.dataset.date;
      state.daily.viewMode = 'tasks';
      state.pref.dailyMode = 'tasks';
      setMeta('viewPref', state.pref);
      renderDaily();
    });
    persistDailyMerge();
    return;
  }

  /* 展开视图：只读 task list（可勾选），编辑能力点「修改 ›」进入 */
  view.innerHTML = head + weekRow + `
    <div class="todo-page ${dayTodo ? paperClassOf(dayTodo.templateId) : ''}" id="d-page">
      <div class="card progress-card mini-progress" id="d-progcard" ${dayTodo ? '' : 'hidden'}>
        <div class="row"><span class="pct" id="d-pct">${stat ? stat.progressPercent : 0}%</span><div class="spacer"></div>
        <span id="d-stat">${stat ? stat.completedTasks + ' / ' + stat.totalTasks : '0 / 0'} 项带勾选框任务</span></div>
        <div class="progress-track"><div class="progress-fill" id="d-fill" style="width:${stat ? stat.progressPercent : 0}%"></div></div>
      </div>
      ${dayTodo ? `<div id="daily-mount"></div>
        <div class="card todo-bottom-actions" id="d-bottom">
          <button class="btn" data-pinbtn>${dayTodo.isPinned ? '取消置顶' : '整篇置顶'}</button>
          <button class="btn" data-bpan="bulk">批量添加</button>
          <button class="btn" data-bpan="tpl">模板</button>
          <button class="btn" data-bpan="share">共享</button>
        </div>
        <div class="tool-pan pan-slot" id="d-bslot" hidden></div>`
      : `<div class="empty" id="daily-empty">
          <div>${isToday ? '今日还没有任务' : '这一天还没有任务'}</div>
          <div class="t-mut">添加第一条任务时才会创建当天 Todo（标题自动为 ${esc(formatDailyTodoTitle(d))}；查看日期不会创建空 Todo）</div>
          <button class="btn primary" id="d-add-first">＋ 添加任务</button>
        </div>`}
    </div>`;

  bindDailyHead(d);
  bindWeekChips();
  persistDailyMerge();

  const addBtn = document.getElementById('d-add-first');
  if (addBtn) {
    addBtn.onclick = async () => {
      console.log('[AddTask] clicked (empty state), selectedDate:', d);
      try {
        const doc = await createDailyDoc(); // 当天没有 → 创建唯一一篇
        renderDaily();                       // 立即内联显示，无需刷新/跳转
        const el = document.querySelector('#daily-mount .task-content');
        if (el) el.focus();                  // 新行自动聚焦
      } catch (e) {
        console.error('[AddTask] create failed:', e);
        toast('创建失败：' + ((e && e.message) || e));
      }
    };
    destroyDailyEditor();
    return;
  }
  const headAdd = document.getElementById('d-add');
  if (headAdd) {
    headAdd.onclick = () => {
      // v3.1：顶部「新建 todo」与专题「＋ 新建」行为一致 → 进入编辑页新建
      console.log('[CreateTodo] head button clicked, selectedDate:', d);
      location.hash = `#/edit/new?module=daily&date=${d}`;
    };
  }

  if (state.daily.editor && dailySave && dailySave.doc && dailySave.doc.id === dayTodo.id) return;
  destroyDailyEditor();
  state.daily.editor = createPaperEditor({
    mount: document.getElementById('daily-mount'),
    hideTitle: true,
    editable: true, // v2.3.2 hotfix：放大版=可编辑+一级编辑栏可点开（上轮只读化是回归根因）
    paperClass: '', // 模板样式由整页容器 .todo-page 承载，避免双层背景
    initial: { title: '', titleStyle: null, tasks: dayTodo.tasks || [] },
    onChange: (payload) => { updateProgressDom('d', payload.tasks); scheduleDailySave(); }
  });
  bindBottomActions('d-bottom', 'd-bslot',
    makePanelOpener(() => state.daily.editor, () => (dailySave && dailySave.doc) || dayTodo, () => scheduleDailySave()),
    { getDoc: () => (dailySave && dailySave.doc) || dayTodo, afterChange: () => scheduleDailySave() });
  dailySave = { timer: 0, dirty: false, doc: dayTodo, editor: state.daily.editor };
  window.__flushDailySave = flushDailySave;
}

function bindWeekChips() {
  view.querySelectorAll('[data-wdate]').forEach((b) => {
    b.onclick = () => {
      flushDailySave();
      cleanupDailyDraft();
      state.daily.date = b.dataset.wdate;
      state.daily.viewMode = 'tasks';
      state.pref.dailyMode = 'tasks';
      setMeta('viewPref', state.pref);
      renderDaily();
    };
  });
}

/* ---------- 专题放大版自动保存 ---------- */
let cateSave = null;
function scheduleCateSave() {
  if (!cateSave) return;
  cateSave.dirty = true;
  clearTimeout(cateSave.timer);
  cateSave.timer = setTimeout(flushCateSave, 700);
}
async function flushCateSave() {
  if (!cateSave || !cateSave.dirty) return;
  cateSave.dirty = false;
  const doc = cateSave.doc;
  const payload = cateSave.editor.getPayload();
  doc.tasks = normalizeTasks(payload.tasks);
  // v3.7：标题在放大版内直接编辑，随 titleStyle 一起保存；清空标题回落派生标题
  const titleText = (payload.title || '').trim();
  doc.titleCustom = !!titleText;
  doc.title = titleText || ((doc.tasks.find((t) => (t.text || '').trim()) || {}).text || '').trim() || '未命名 Todo';
  doc.titleStyle = payload.titleStyle || null;
  doc.isDone = isTodoCompleted(doc.tasks);
  doc.updateTime = Date.now();
  doc.lastEditedBy = state.user.ownerId;
  doc.lastEditedByName = state.user.nickName;
  try { await TodoRepository.updateTodo(doc); queueSync(); } catch (e) { toast('保存失败：' + e.message); }
}
function destroyCateEditor() {
  if (cateSave) { clearTimeout(cateSave.timer); if (cateSave.editor) cateSave.editor.destroy(); }
  cateSave = null;
  state.cate.doc = null;
  state.cate.editor = null;
}

function bindDailyHead(d) {
  const set = (date) => {
    flushDailySave();
    cleanupDailyDraft();
    state.daily.date = date;
    renderDaily();
  };
  document.getElementById('d-prev').onclick = () => set(shiftDate(d, -1));
  document.getElementById('d-next').onclick = () => set(shiftDate(d, 1));
  const tb = document.getElementById('d-today');
  if (tb) tb.onclick = () => set(todayStr());
  document.getElementById('d-pick').onchange = (e) => { if (e.target.value) set(e.target.value); };
  document.getElementById('d-mode').onclick = () => {
    flushDailySave();
    cleanupDailyDraft();
    state.daily.viewMode = state.daily.viewMode === 'tasks' ? 'compact' : 'tasks';
    state.pref.dailyMode = state.daily.viewMode;
    setMeta('viewPref', state.pref);
    renderDaily();
  };
  // v3.9: d-add has real handler in ALL view modes / network states / dates
  const dAdd = document.getElementById('d-add');
  if (dAdd) {
    dAdd.onclick = async () => {
      console.log('[AddTask] d-add clicked, viewMode:', state.daily.viewMode, 'date:', d);
      try {
        if (state.daily.viewMode === 'compact') {
          flushDailySave();
          state.daily.viewMode = 'tasks';
          state.pref.dailyMode = 'tasks';
          setMeta('viewPref', state.pref);
          const exists = getDailyTodoByDate(state.todos.filter((x) => x && x.moduleType !== 'categorized'), state.daily.date || d);
          if (!exists) await createDailyDoc();
          renderDaily();
        } else if (state.daily.editor && state.daily.editor.addRow) {
          state.daily.editor.addRow();
          return;
        } else {
          await createDailyDoc();
          renderDaily();
        }
        const el = document.querySelector('#daily-mount .task-content');
        if (el) el.focus();
      } catch (err) {
        console.error('[AddTask] create failed', err);
        toast('新建失败：' + ((err && err.message) || err) + '，请重试');
      }
    };
  }
}

function renderCate() {
  console.log('[PageMounted] CatePage');
  clearSelMode(); // v3.6：进入专题页先退出选择模式（与今日页共用 selState）
  document.body.classList.remove('editing');
  destroyDailyEditor();
  destroyCateEditor();
  const opts = categoryOptions(state.user.customCategories);
  const f = state.filters;
  const mode = state.pref.cateMode === 'expanded' ? 'expanded' : 'compact';

  view.innerHTML = `
    <div class="card cate-toolbar">
      <div class="row" style="flex-wrap:wrap">
        <span class="lbl">月份</span>
        <input type="month" id="f-month" value="${esc(f.selectedMonth)}" />
        <span class="lbl">日期</span>
        <select id="f-day"><option value="">不限</option>${
          Array.from({ length: f.selectedMonth ? daysInMonth(f.selectedMonth) : 31 }, (_, i) => i + 1)
            .map((dd) => `<option value="${String(dd).padStart(2, '0')}" ${f.selectedDay === String(dd).padStart(2, '0') ? 'selected' : ''}>${dd} 日</option>`).join('')
        }</select>
      </div>
      <div class="row" style="flex-wrap:wrap;margin-top:10px">
        <span class="lbl">类别</span>
        <select id="f-cat">
          <option value="">全部类别</option>
          ${opts.map((o) => `<option value="${o.id}" ${String(f.selectedCategoryId) === String(o.id) ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}
        </select>
        <input class="cat-input" id="f-kw" placeholder="关键词搜索" value="${esc(f.keyword)}" style="flex:1" />
        <button class="btn ghost" id="f-reset">重置筛选</button>
        <div class="spacer"></div>
        <button class="btn" id="f-mode">${mode === 'compact' ? '切换为放大版' : '切换为缩小版'}</button>
        <button class="btn" id="f-new">＋ 新建</button>
        <button class="btn" id="f-more">更多设置</button>
      </div>
    </div>
    <div id="c-body"></div>`;

  const monthEl = document.getElementById('f-month');
  const dayEl = document.getElementById('f-day');
  const catEl = document.getElementById('f-cat');
  const kwEl = document.getElementById('f-kw');

  function filteredList() {
    const month = monthEl.value;
    const day = dayEl.value;
    const selectedDate = month && day ? `${month}-${day}` : '';
    const catId = catEl.value === '' ? null : Number(catEl.value);
    return filterTodos(
      state.todos.filter((t) => t.moduleType === 'categorized'),
      { selectedMonth: month, selectedDate, selectedCategoryId: catId, keyword: kwEl.value }
    );
  }

  let moreOpen = false;
  function cateMoreDrawer(inner) {
    return `<div class="cate-more-drawer" id="c-more" ${moreOpen ? '' : 'hidden'}>
      <div class="row drawer-head"><b>更多设置</b><div class="spacer"></div><button type="button" class="btn ghost sm" id="c-more-close">关闭</button></div>
      ${inner}
    </div>`;
  }
  function bindCateMore() {
    const mc = document.getElementById('c-more-close');
    if (mc) mc.onclick = () => {
      moreOpen = false;
      const d = document.getElementById('c-more'); if (d) d.hidden = true;
      const mb = document.getElementById('f-more'); if (mb) mb.classList.remove('on');
    };
    const mb = document.getElementById('f-more'); if (mb) mb.classList.toggle('on', moreOpen);
  }

  function updateList() {
    const body = document.getElementById('c-body');
    const list = filteredList();
    if (mode === 'compact') {
      const sorted = sortTopicTodos(list);
      body.innerHTML = (sorted.length
        ? sorted.map(todoCardHtml).join('')
        : '<div class="empty">没有符合条件的专题 Todo（专题不记录开始/结束日，只按创建与修改时间管理）</div>')
        + cateMoreDrawer(`<div class="card todo-bottom-actions" id="c-bottom">
            <button class="btn" data-bpan="bulk">批量添加</button>
          </div>
          <div class="tool-pan pan-slot" id="c-bslot" hidden></div>`)
        + (selState.mode ? selectionBarHtml() : '');
      if (sorted.length) attachLongPressSelect(body, updateList); // v3.6：专题缩小版长按/右键多选删除
      bindBottomActions('c-bottom', 'c-bslot', makePanelOpener(() => null, () => null, () => {}), null);
      body.onclick = (e) => {
        if (e.defaultPrevented || selState.mode) return; // 选择模式/长按刚触发时不打开
        const card = e.target.closest('.todo-card');
        if (!card) return;
        state.pref.lastCateTodoId = card.dataset.id;
        state.pref.cateMode = 'expanded';
        setMeta('viewPref', state.pref);
        renderCate();
      };
      if (selState.mode) bindSelectionBar(updateList);
      bindCateMore();
      return;
    }
    /* 放大版：默认打开上一次浏览的专题 Todo */
    let doc = state.todos.find((t) => t.id === state.pref.lastCateTodoId && t.moduleType === 'categorized');
    if (!doc || (list.length && !list.some((t) => t.id === doc.id))) doc = list[0];
    if (!doc) {
      // 空数据/上次记录的 Todo 已删除 → 回缩小版；必须走 renderCate 重读偏好，
      // 不能递归 updateList（mode 常量未变会死循环，导致专题页栈溢出白屏）
      state.pref.cateMode = 'compact';
      setMeta('viewPref', state.pref);
      renderCate();
      return;
    }
    const stat = getTodoProgress(doc);
    // v3.7：「整篇编辑」独立入口删除——标题/格式/设置直接在放大版内使用
    body.innerHTML = `
      <div class="todo-page ${paperClassOf(doc.templateId)}" id="c-page">
        <div class="card progress-card mini-progress">
          <div class="row"><span class="pct" id="c-pct">${stat.progressPercent}%</span><div class="spacer"></div>
          <span id="c-stat">${stat.completedTasks} / ${stat.totalTasks} 项带勾选框任务</span></div>
          <div class="progress-track"><div class="progress-fill" id="c-fill" style="width:${stat.progressPercent}%"></div></div>
        </div>
        <div id="cate-mount"></div>
      </div>
      ${cateMoreDrawer(`<div class="form-row drawer-pick"><span class="lbl">ToDo 类别</span>
          <select id="c-pick" class="cat-input">
            ${categoryOptions(state.user.customCategories).filter((o) => Number(o.id) !== 1).map((o) => `<option value="${o.id}" ${Number(doc.categoryId) === Number(o.id) ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}
          </select>
        </div>
        <div class="card todo-bottom-actions" id="c-bottom">
          <button class="btn" data-pinbtn>${doc.isPinned ? '取消置顶' : '整篇置顶'}</button>
          <button class="btn" data-bpan="bulk">批量添加</button>
          <button class="btn" data-bpan="tpl">模板</button>
          <button class="btn" data-bpan="share">共享</button>
        </div>
        <div class="tool-pan pan-slot" id="c-bslot" hidden></div>`)}
      ${selState.mode ? selectionBarHtml() : ''}`;
    document.getElementById('c-pick').onchange = (e) => {
      // v3.8：「切换专题」= 修改当前这篇 ToDo 的类别字段（不只是切换展示）
      const opt = e.target.options[e.target.selectedIndex];
      doc.categoryId = Number(e.target.value);
      doc.categoryName = opt ? opt.textContent : '';
      doc.updateTime = Date.now();
      doc.lastEditedBy = state.user.ownerId;
      doc.lastEditedByName = state.user.nickName;
      TodoRepository.updateTodo(doc);
      if (cateSave && cateSave.doc === doc) cateSave.dirty = true;
      toast('已移入类别「' + doc.categoryName + '」');
      renderCate();
    };
    const editor = createPaperEditor({
      mount: document.getElementById('cate-mount'),
      hideTitle: false,
      editable: true,
      paperClass: '',
      initial: { title: doc.title || '', titleStyle: doc.titleStyle || null, tasks: doc.tasks || [] },
      onChange: (payload) => { updateProgressDom('c', payload.tasks); scheduleCateSave(); }
    });
    bindBottomActions('c-bottom', 'c-bslot',
      makePanelOpener(() => state.cate.editor, () => (cateSave && cateSave.doc) || doc, () => scheduleCateSave()),
      { getDoc: () => (cateSave && cateSave.doc) || doc, afterChange: () => scheduleCateSave() });
    cateSave = { timer: 0, dirty: false, doc, editor };
    state.cate.doc = doc;
    state.cate.editor = editor;
    bindCateMore();
  }

  monthEl.onchange = () => {
    state.filters.selectedMonth = monthEl.value;
    const n = monthEl.value ? daysInMonth(monthEl.value) : 31;
    dayEl.innerHTML = '<option value="">不限</option>' + Array.from({ length: n }, (_, i) => `<option value="${String(i + 1).padStart(2, '0')}">${i + 1} 日</option>`).join('');
    state.filters.selectedDay = '';
    updateList();
  };
  dayEl.onchange = () => { state.filters.selectedDay = dayEl.value; updateList(); };
  catEl.onchange = () => { state.filters.selectedCategoryId = catEl.value === '' ? null : Number(catEl.value); updateList(); };
  kwEl.oninput = debounce(() => { state.filters.keyword = kwEl.value; updateList(); }, 350);
  document.getElementById('f-reset').onclick = () => {
    state.filters = { selectedMonth: '', selectedDay: '', selectedCategoryId: null, keyword: '' };
    renderCate();
  };
  document.getElementById('f-mode').onclick = () => {
    flushCateSave();
    clearSelMode();
    state.pref.cateMode = mode === 'compact' ? 'expanded' : 'compact';
    setMeta('viewPref', state.pref);
    renderCate();
  };
  document.getElementById('f-new').onclick = () => { location.hash = '#/edit/new?module=categorized'; };
  const fmore = document.getElementById('f-more');
  if (fmore) fmore.onclick = () => {
    moreOpen = !moreOpen;
    const d = document.getElementById('c-more'); if (d) d.hidden = !moreOpen;
    fmore.classList.toggle('on', moreOpen);
  };
  updateList();
}

/* ---------- v2.4 Todo 下方独立设置区（模板/共享/更多），与文字编辑栏分离 ---------- */
function bindBottomActions(barId, slotId, opener, pinInfo) {
  const bar = document.getElementById(barId);
  const slot = document.getElementById(slotId);
  if (!bar || !slot) return;
  // v3.2：批量添加 / 模板 / 共享 → 跳转独立面板页（#/panel/<id>），不再在当前页 inline 展开
  bar.addEventListener('click', (e) => {
    const b = e.target.closest('[data-bpan]');
    if (!b) return;
    const id = b.dataset.bpan;
    console.log('[BottomBar] open as page:', id);
    bar.querySelectorAll('[data-bpan]').forEach((x) => x.classList.remove('on'));
    const cur = location.hash || '#/daily';
    panelCtx = {
      id,
      back: cur.indexOf('#/panel') === 0 ? '#/daily' : cur,
      getEditor: () => null,
      getDoc: (pinInfo && pinInfo.getDoc) || (() => null),
      afterChange: async () => {
        const d0 = pinInfo && pinInfo.getDoc && pinInfo.getDoc();
        if (d0 && d0.id) {
          try { await TodoRepository.updateTodo(d0); } catch (err) { console.error('[PanelSave]', err); }
        } else if (pinInfo && pinInfo.afterChange) {
          try { pinInfo.afterChange(); } catch (err) { console.error('[PanelAfterChange]', err); }
        }
      }
    };
    slot.hidden = true;
    location.hash = '#/panel/' + id;
  });
  // v3.0：整篇置顶 = 一级入口（与 批量添加/模板/共享 同行）
  const pb = bar.querySelector('[data-pinbtn]');
  if (pb && pinInfo) {
    pb.onclick = async () => {
      const d0 = pinInfo.getDoc && pinInfo.getDoc();
      if (!d0) { toast('尚未创建，无法置顶'); return; }
      d0.isPinned = !d0.isPinned;
      d0.pinnedAt = d0.isPinned ? new Date().toISOString() : '';
      pb.textContent = d0.isPinned ? '取消置顶' : '整篇置顶';
      const sp = document.getElementById('e-pin');
      if (sp) sp.textContent = d0.isPinned ? '取消置顶' : '置顶（专题缩小版顶部）';
      await pinInfo.afterChange();
      toast(d0.isPinned ? '已置顶' : '已取消置顶');
    };
  }
}

/* ---------- v3.5 缩小版长按选择 + 单个/批量删除 ---------- */
const selState = { mode: false, ids: new Set() };
let selLpTimer = 0;
let selLpFired = false;
function clearSelMode() { selState.mode = false; selState.ids.clear(); }
function selectionBarHtml() {
  return `<div class="todo-selection-action-bar" id="sel-bar">
    <button type="button" class="todo-selection-cancel-button" id="sel-cancel">取消</button>
    <div class="todo-selection-count" id="sel-count">已选 ${selState.ids.size} 项</div>
    <button type="button" class="todo-selection-delete-button" id="sel-del" ${selState.ids.size ? '' : 'disabled'}>删除</button>
  </div>`;
}
function bindSelectionBar(rerender) {
  const c = document.getElementById('sel-cancel');
  const d = document.getElementById('sel-del');
  if (c) c.onclick = () => { clearSelMode(); rerender(); };
  if (d) d.onclick = () => { deleteTodosByIdsPreserveScroll([...selState.ids], rerender); };
}
async function deleteTodosByIdsPreserveScroll(ids, rerender) {
  if (!ids || !ids.length) return;
  const msg = ids.length === 1 ? '确定删除这个 ToDo 吗？' : ('确定删除选中的 ' + ids.length + ' 个 ToDo 吗？');
  if (!window.confirm(msg)) return;
  const sy = window.scrollY || 0;
  let n = 0;
  try {
    for (const id of ids) { await TodoRepository.deleteTodo(id); n++; }
  } catch (e) { console.error('[BulkDelete]', e); toast('删除失败：' + ((e && e.message) || e)); }
  await reloadAll(); // v3.5：从存储刷新 state.todos，避免缩小版列表残留幽灵卡片
  clearSelMode();
  if (rerender) rerender();
  // 删除后页面不跳动：双 rAF 复原滚动位置（缩小版无输入法场景）
  requestAnimationFrame(() => { try { window.scrollTo(0, sy); } catch (e) {} requestAnimationFrame(() => { try { window.scrollTo(0, sy); } catch (e) {} }); });
  if (n) toast('已删除 ' + n + ' 个 ToDo');
}
function attachLongPressSelect(container, rerender) {
  if (!container || container.__lpBound) return;
  container.__lpBound = true;
  let sx = 0, sy = 0;
  const cancel = () => { if (selLpTimer) { clearTimeout(selLpTimer); selLpTimer = 0; } };
  container.addEventListener('pointerdown', (e) => {
    const card = e.target.closest && e.target.closest('[data-sel-id]');
    if (!card || selState.mode) return;           // 选择模式下不再触发长按
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    cancel();
    selLpFired = false;
    const id = card.dataset.selId;
    sx = e.clientX || 0; sy = e.clientY || 0;
    selLpTimer = setTimeout(() => {
      selLpFired = true;
      selState.mode = true;
      selState.ids.add(id);
      if (navigator.vibrate) { try { navigator.vibrate(15); } catch (err) { /* noop */ } }
      rerender();
    }, 500);
  });
  container.addEventListener('pointermove', (e) => {
    if (selLpTimer && (Math.abs((e.clientX || 0) - sx) > 10 || Math.abs((e.clientY || 0) - sy) > 10)) cancel();
  });
  container.addEventListener('pointerup', cancel);
  container.addEventListener('pointercancel', cancel);
  container.addEventListener('contextmenu', (e) => {
    e.preventDefault(); // 移动端禁系统长按菜单
    // v3.6：PC 端右键卡片 = 直接进入选择模式并选中该卡片
    const card = e.target.closest && e.target.closest('[data-sel-id]');
    if (!card) return;
    cancel();
    if (!selState.mode) { selState.mode = true; selLpFired = true; }
    selState.ids.add(card.dataset.selId);
    rerender();
  });
  // 捕获阶段拦截点击：选择模式=切换选中；长按刚触发=吞掉本次点击；否则放行原有打开逻辑
  container.addEventListener('click', (e) => {
    const card = e.target.closest && e.target.closest('[data-sel-id]');
    if (!card) return;
    if (selLpFired) { e.preventDefault(); e.stopPropagation(); selLpFired = false; return; }
    if (!selState.mode) return;
    e.preventDefault(); e.stopPropagation();
    const id = card.dataset.selId;
    if (selState.ids.has(id)) selState.ids.delete(id); else selState.ids.add(id);
    if (selState.ids.size === 0) { clearSelMode(); }
    rerender();
  }, true);
}

/* ---------- v3.2 二级功能独立页面：#/panel/tpl | share | bulk ---------- */
const PANEL_TITLES = { tpl: '模板', share: '共享', bulk: '批量添加' };
let panelCtx = null;

function renderPanelPage(id) {
  console.log('[PageMounted] PanelPage', id);
  document.body.classList.remove('editing');
  destroyDailyEditor();
  if (!panelCtx || panelCtx.id !== id) { location.hash = '#/daily'; return; }
  const ctx = panelCtx;
  view.innerHTML = `
    <div class="edit-head panel-head">
      <a class="btn" id="pan-back" href="${esc(ctx.back)}">← 返回</a>
      <div style="font-weight:700">${esc(PANEL_TITLES[id] || id)}</div>
      <div class="spacer"></div>
    </div>
    <div class="card tool-pan panel-page-slot" id="pan-page-slot"></div>`;
  const backBtn = document.getElementById('pan-back');
  if (backBtn) backBtn.onclick = () => { panelCtx = null; };
  const slot = document.getElementById('pan-page-slot');
  const opener = makePanelOpener(ctx.getEditor, ctx.getDoc, ctx.afterChange);
  opener(id, slot);
}

/* ---------- v2.3.2 共享面板生成器：今日/专题放大版的编辑工具面板 ---------- */
function makePanelOpener(getEditor, getDoc, afterChange) {
  return (id, slot) => {
    const editor = (typeof getEditor === 'function' && getEditor()) || null;
    const doc = (typeof getDoc === 'function' && getDoc()) || null;
    if (!doc && id !== 'bulk') return; // v3.2：面板页里 editor 可为空；批量添加不依赖 doc
    if (id === 'tpl') {
      // v3.3：点击模板名称 → 套用并在下方显示缩小版预览（标题「今日任务」/ task「修改模板」）；
      // 预览复用正式样式类（paper + tpl-* + ps-* + todo-title-input + task-row），字体格式与当篇 todo 一致
      const paintTplPreview = (tplId) => {
        const pv = slot.querySelector('#tpl-preview');
        if (!pv) return;
        const meta = TODO_TEMPLATES.find((t) => t.id === tplId) || TODO_TEMPLATES[0];
        pv.innerHTML = `
          <div class="paper tpl-preview-paper ${esc(meta.cls || '')} ps-${esc(meta.paper || 'plain')}">
            <div class="todo-title-input todo-title-static">今日任务</div>
            <div class="task-row level-1 tpl-preview-row"><span class="pcheck"></span><div class="task-content">修改模板</div></div>
          </div>`;
      };
      slot.innerHTML = `<div class="pan-lbl">模板（点击名称即套用，下方为缩小预览）</div>
        <div class="tpl-names tpl-names-grid">${TODO_TEMPLATES.map((t) => `<button class="chip-btn ${doc.templateId === t.id ? 'on' : ''}" data-tpl="${t.id}">${esc(t.name)}</button>`).join('')}</div>
        <div class="tpl-preview-panel" id="tpl-preview"></div>`;
      paintTplPreview(doc.templateId);
      slot.onclick = (e) => {
        const b = e.target.closest('[data-tpl]');
        if (!b) return;
        doc.templateId = b.dataset.tpl;
        if (editor) editor.setPaperAppearance(paperClassOf(doc.templateId));
        const pg = slot.closest('.todo-page');
        if (pg) {
          pg.className = pg.className.split(/\s+/).filter((c) => !/^tpl-/.test(c) && !/^ps-/.test(c)).join(' ') + ' ' + paperClassOf(doc.templateId);
        }
        slot.querySelectorAll('[data-tpl]').forEach((x) => x.classList.toggle('on', x === b));
        paintTplPreview(doc.templateId);
        afterChange();
      };
    } else if (id === 'share') {
      slot.innerHTML = `<div class="pan-lbl">共享设置</div>
        <div class="form-row"><span class="lbl">是否共享</span><div class="switch ${doc.isShared ? 'on' : ''}" id="p-share"></div></div>
        <div class="form-row"><select id="p-group" ${doc.isShared ? '' : 'disabled'}>
          <option value="">选择群组…</option>
          ${state.groups.map((g) => `<option value="${g.id}" ${doc.groupId === g.id ? 'selected' : ''}>${esc(g.name)}</option>`).join('')}
        </select></div>
        ${doc.groupId ? '<div class="form-row"><button class="btn ghost" id="p-copy">复制邀请码</button></div>' : ''}
        ${!state.groups.length ? '<div class="t-mut">还没有群组：登录云端后在「群组」页创建</div>' : ''}`;
      const sw = slot.querySelector('#p-share');
      const gp = slot.querySelector('#p-group');
      sw.onclick = () => { doc.isShared = !doc.isShared; sw.classList.toggle('on', doc.isShared); gp.disabled = !doc.isShared; afterChange(); };
      gp.onchange = () => { doc.groupId = gp.value; afterChange(); };
      const cp = slot.querySelector('#p-copy');
      if (cp) cp.onclick = () => {
        const g = state.groups.find((x) => x.id === doc.groupId);
        if (!g) return;
        const txt = g.inviteCode;
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(txt).then(() => toast('邀请码已复制：' + txt), () => toast('邀请码：' + txt));
        else toast('邀请码：' + txt);
      };
    } else if (id === 'bulk' || id === 'more') {
      renderBulkPanel(slot);
    }
  };
}

/* ================= 批量添加（规则 → 每日 Todo） ================= */
function renderBulkPanel(slot) {
  const cal = state.workdayCal || defaultCalendar(new Date().getFullYear());
  const wdNames = ['', '周一', '周二', '周三', '周四', '周五', '周六', '周日'];
  slot.innerHTML = `
    <div class="pan-lbl">批量添加（按规则写入每日 Todo）</div>
    <div class="form-row"><input class="cat-input" id="bk-text" placeholder="任务文字，如：早上吃药" /></div>
    <div class="form-row">
      <select id="bk-type" class="cat-input">
        <option value="weekly">每周重复</option>
        <option value="legal-workday">中国法定工作日</option>
        <option value="legal-holiday">中国法定节假日</option>
        <option value="date-range">指定日期范围</option>
      </select>
    </div>
    <div class="form-row" id="bk-wdrow">${[1, 2, 3, 4, 5, 6, 7].map((i) => `<span class="chip-btn" data-wd="${i}">${wdNames[i]}</span>`).join('')}</div>
    <div class="form-row" id="bk-rangerow" hidden>
      <input type="date" id="bk-start" value="${todayStr()}" />
      <input type="date" id="bk-end" value="${shiftDate(todayStr(), 30)}" />
    </div>
    <div class="form-row"><label class="t-mut"><input type="checkbox" id="bk-check" checked /> 带勾选框（参与完成统计）</label></div>
    <div class="form-row"><button class="btn primary" id="bk-run">生成到每日 Todo</button></div>
    ${cal.configured === false ? `<div class="t-mut" style="margin:6px 0">『${cal.year} 年』中国法定节假日尚未内置（以国务院当年通知为准），请在下方手动配置节假日与调休补班日。</div>` : `<div class="t-mut" style="margin:6px 0">已按中国 ${cal.year} 年日历识别节假日/调休；可在下方手动修正。</div>`}
    <div class="pan-lbl" style="margin-top:10px">法定节假日日历（本地配置，可调休）</div>
    <div class="form-row"><textarea class="cat-input" id="bk-hol" rows="2" placeholder="节假日，逗号分隔：2026-01-01,2026-01-02">${(cal.holidays || []).join(',')}</textarea></div>
    <div class="form-row"><textarea class="cat-input" id="bk-extra" rows="2" placeholder="调休上班日，逗号分隔">${(cal.extraWorkdays || []).join(',')}</textarea></div>
    <div class="form-row"><button class="btn ghost" id="bk-cal">保存日历</button></div>
    ${state.bulkRules.length ? `<div class="pan-lbl" style="margin-top:10px">已有规则</div>` + state.bulkRules.map((r) => `<div class="form-row t-mut">${esc(r.taskText)} · ${r.type === 'weekly' ? '每周' + (r.weekdays || []).map((w) => wdNames[w]).join('/') : r.type === 'legal-workday' ? '法定工作日' : esc(r.startDate || '') + '~' + esc(r.endDate || '')}<div class="spacer"></div><button class="btn ghost sm" data-bkdel="${r.id}">删除</button></div>`).join('') : ''}
    <div class="form-row" style="margin-top:10px"><a class="btn ghost" href="#/mine">主题设置 ›</a></div>`;
  const typeEl = slot.querySelector('#bk-type');
  const syncRows = () => {
    slot.querySelector('#bk-wdrow').hidden = typeEl.value !== 'weekly';
    slot.querySelector('#bk-rangerow').hidden = typeEl.value !== 'date-range';
  };
  typeEl.onchange = syncRows;
  syncRows();
  slot.querySelectorAll('[data-wd]').forEach((c) => { c.onclick = () => c.classList.toggle('on'); });
  slot.querySelector('#bk-cal').onclick = () => {
    const parse = (v) => String(v || '').split(/[,，\s]+/).map((x) => x.trim()).filter(Boolean);
    state.workdayCal = Object.assign({}, cal, { holidays: parse(slot.querySelector('#bk-hol').value), extraWorkdays: parse(slot.querySelector('#bk-extra').value), userEdited: true });
    setMeta('workdayCal', state.workdayCal);
    toast('日历已保存');
  };
  slot.querySelector('#bk-run').onclick = async () => {
    const text = slot.querySelector('#bk-text').value.trim();
    if (!text) { toast('请输入任务文字'); return; }
    const rule = {
      id: uid('r'),
      type: typeEl.value,
      taskText: text,
      weekdays: Array.from(slot.querySelectorAll('[data-wd].on')).map((c) => Number(c.dataset.wd)),
      startDate: slot.querySelector('#bk-start').value,
      endDate: slot.querySelector('#bk-end').value,
      hasCheckbox: slot.querySelector('#bk-check').checked,
      createdAt: Date.now()
    };
    if (rule.type === 'weekly' && !rule.weekdays.length) { toast('请至少选择一个星期几'); return; }
    const start = rule.type === 'date-range' ? (rule.startDate || todayStr()) : todayStr();
    const end = rule.type === 'date-range' ? (rule.endDate || todayStr()) : shiftDate(todayStr(), 30);
    const dates = datesForRule(rule, start, end, state.workdayCal);
    let added = 0, skipped = 0;
    for (const date of dates) {
      let todo = state.todos.find((t) => t.moduleType === 'daily' && t.targetDate === date);
      if (!todo) {
        todo = newTodoDoc({ moduleType: 'daily', targetDate: date, title: formatDailyTodoTitle(date), titleCustom: true, templateId: 'none', tasks: [] }, state.user);
        await TodoRepository.createTodo(todo);
        state.todos.push(todo);
      }
      if (hasTaskFromRule(todo, rule.id)) { skipped++; continue; }
      todo.tasks = normalizeTasks(todo.tasks).concat([{ id: uid('t'), text, completed: false, hasCheckbox: rule.hasCheckbox, level: 1, sourceRuleId: rule.id }]);
      todo.isDone = isTodoCompleted(todo.tasks);
      todo.updateTime = Date.now();
      todo.lastEditedBy = state.user.ownerId;
      todo.lastEditedByName = state.user.nickName;
      await TodoRepository.updateTodo(todo);
      added++;
    }
    state.bulkRules.push(rule);
    setMeta('bulkRules', state.bulkRules);
    toast(`已生成 ${added} 条任务${skipped ? '，跳过重复 ' + skipped + ' 条' : ''}`);
    renderBulkPanel(slot);
  };
  slot.querySelectorAll('[data-bkdel]').forEach((b) => {
    b.onclick = () => {
      state.bulkRules = state.bulkRules.filter((r) => r.id !== b.dataset.bkdel);
      setMeta('bulkRules', state.bulkRules);
      renderBulkPanel(slot);
    };
  });
}

/* ================= 编辑页（详情即编辑，自动保存） ================= */
async function renderEdit(idOrNew, params) {
  console.log('[PageMounted] EditPage', idOrNew, params && String(params));
  document.body.classList.add('editing');
  const isNew = !idOrNew || idOrNew === 'new';
  let doc;
  if (isNew) {
    const moduleType = params.get('module') === 'categorized' ? 'categorized' : 'daily';
    const catId = params.get('cat') != null ? Number(params.get('cat')) : 0;
    doc = newTodoDoc({
      moduleType,
      targetDate: moduleType === 'daily' ? (params.get('date') || todayStr()) : '',
      categoryId: moduleType === 'daily' ? 1 : catId,
      templateId: getDefaultTemplateByCategory(moduleType === 'daily' ? 1 : catId),
      tasks: [{ id: 't0', text: '', completed: false, hasCheckbox: true }]
    }, state.user);
  } else {
    doc = await TodoRepository.getTodoById(idOrNew);
    if (!doc) { toast('To Do 不存在或已删除'); location.hash = '#/daily'; return; }
    doc.tasks = normalizeTasks(doc.tasks);
  }

  const saveStateEl = () => document.getElementById('save-state');
  view.innerHTML = `
    <div class="edit-head">
      <button class="icon-btn" id="e-back">‹</button>
      <div>
        <div style="font-weight:700">${isNew ? '新建 To Do' : 'To Do'}</div>
        <div class="save-state" id="save-state">${isNew ? '未保存' : '创建 ' + esc(fmtMinute(doc.createTime)) + ' · 修改 ' + esc(fmtMinute(doc.updateTime))}</div>
      </div>
      <div class="spacer"></div>
      <button class="btn" id="e-save">${isNew ? '保存' : '保存'}</button>
    </div>
    <div class="edit-layout">
      <div class="edit-main"><div id="pe-mount"></div>
        <div class="card todo-bottom-actions" id="e-bottom">
          <button class="btn" id="e-settings-btn">设置</button>
          <button class="btn" data-bpan="bulk">批量添加</button>
          <button class="btn" data-bpan="tpl">模板</button>
          <button class="btn" data-bpan="share">共享</button>
        </div>
        <div class="tool-pan pan-slot" id="e-bslot" hidden></div>
      </div>
      <aside class="edit-side edit-settings" id="e-side">
        <div class="card settings-card">
          <div class="row" style="margin-bottom:6px"><b>设置</b><div class="spacer"></div><button class="btn ghost sm" id="e-settings-close">收起 ▾</button></div>
          <div class="form-row">
            <span class="lbl">模块</span>
            <div class="seg-select" id="e-module">
              <span class="seg ${doc.moduleType === 'daily' ? 'active' : ''}" data-m="daily">每日 Todo</span>
              <span class="seg ${doc.moduleType === 'categorized' ? 'active' : ''}" data-m="categorized">分类专题</span>
            </div>
          </div>
          <div class="form-row" id="e-daterow" style="${doc.moduleType === 'daily' ? '' : 'display:none'}">
            <span class="lbl">归属日</span>
            <input type="date" id="e-date" value="${esc(doc.targetDate || todayStr())}" />
          </div>
          <div class="form-row" id="e-catrow" style="${doc.moduleType === 'categorized' ? '' : 'display:none'}">
            <span class="lbl">类别</span>
            <select id="e-cat">
              ${categoryOptions(state.user.customCategories).map((o) => `<option value="${o.id}" ${doc.categoryId === o.id ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}
            </select>
            <span class="t-mut">专题不填开始/结束日，只自动记录创建与修改时间</span>
          </div>
          ${!isNew ? `<div class="form-row"><button class="btn ghost" id="e-pin">${doc.isPinned ? '取消置顶' : '置顶（专题缩小版顶部）'}</button></div>` : ''}
          <div class="form-row">
            <span class="t-mut">创建 ${esc(fmtMinute(doc.createTime))} · 最近修改 ${esc(fmtMinute(doc.updateTime))}${doc.lastEditedByName ? ' · 最近由 ' + esc(doc.lastEditedByName) : ''}</span>
          </div>
          ${!isNew ? '<div class="form-row"><button class="btn danger" id="e-del">删除这条 To Do</button></div>' : ''}
        </div>
      </aside>
    </div>`;

  state.edit = { doc, isNew, editor: null, saveTimer: null, dirty: false };
  // v2.3：模板/共享改由编辑工具面板维护（与编辑工具同级）
  const cur = { templateId: doc.templateId || 'plain-paper', isShared: !!doc.isShared, groupId: doc.groupId || '' };


  function wrapPageClass() {
    /* 编辑页模板由纸张自身承载；整页覆盖只作用于今日/专题放大版容器 */
    const main = document.querySelector('.edit-main');
    if (main) main.className = 'edit-main';
  }

  const editor = createPaperEditor({
    mount: document.getElementById('pe-mount'),
    initial: { title: isNew ? '' : (doc.titleCustom ? (doc.title || '') : ''), titleStyle: doc.titleStyle, tasks: doc.tasks },
    paperClass: paperClassOf(doc.templateId),
    onChange: () => { state.edit.dirty = true; scheduleAutoSave(); }
  });
  state.edit.editor = editor;
  wrapPageClass();
  bindBottomActions('e-bottom', 'e-bslot',
    makePanelOpener(() => state.edit.editor, () => cur, () => { state.edit.dirty = true; scheduleAutoSave(); }),
    { getDoc: () => cur, afterChange: async () => { state.edit.dirty = true; await saveNow('silent'); } });

  // v3.6：设置模块固定底部；「设置」按钮开合紧凑抽屉（移动端），按钮不吃焦点（键盘不下滑）
  const setBtn = document.getElementById('e-settings-btn');
  const toggleSettings = (open) => {
    if (open === undefined) open = !document.body.classList.contains('edit-settings-open');
    document.body.classList.toggle('edit-settings-open', open);
    if (setBtn) setBtn.classList.toggle('on', open);
  };
  if (setBtn) {
    setBtn.addEventListener('pointerdown', (e) => { e.preventDefault(); e.stopPropagation(); });
    setBtn.addEventListener('touchstart', (e) => { e.preventDefault(); e.stopPropagation(); }, { passive: false });
    setBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); toggleSettings(); });
  }
  const setClose = document.getElementById('e-settings-close');
  if (setClose) setClose.onclick = () => toggleSettings(false);
  state.edit.closeSettings = () => document.body.classList.remove('edit-settings-open');

  // 桌面端把「编辑工具」模块移到右侧栏（移动端保持在纸张下方）
  const toolsEl = document.getElementById('pe-tools');
  const sideEl = document.getElementById('e-side');
  function placeTools() {
    if (window.innerWidth >= 860) sideEl.insertBefore(toolsEl, sideEl.firstChild);
    else document.getElementById('pe-mount').appendChild(toolsEl);
  }
  placeTools();
  window.addEventListener('resize', placeTools);
  state.edit.cleanupResize = () => window.removeEventListener('resize', placeTools);

  const pinBtn = document.getElementById('e-pin');
  if (pinBtn) pinBtn.onclick = async () => {
    doc.isPinned = !doc.isPinned;
    doc.pinnedAt = doc.isPinned ? new Date().toISOString() : '';
    state.edit.dirty = true;
    await saveNow('silent');
    pinBtn.textContent = doc.isPinned ? '取消置顶' : '置顶（专题缩小版顶部）';
    toast(doc.isPinned ? '已置顶' : '已取消置顶');
  };
  state.edit.syncPinLabel = () => { /* 置顶入口移至设置抽屉（e-pin），底部栏不再放整篇置顶 */ };

  function collectSettings() {
    const moduleType = document.querySelector('#e-module .seg.active').dataset.m;
    const targetDate = moduleType === 'daily' ? (document.getElementById('e-date').value || todayStr()) : '';
    const categoryId = moduleType === 'daily' ? 1 : Number(document.getElementById('e-cat').value || 0);
    const categoryName = moduleType === 'daily' ? PRESET_CATEGORIES[1]
      : (categoryOptions(state.user.customCategories).find((o) => o.id === categoryId) || { name: '未分类' }).name;
    return { moduleType, targetDate, categoryId, categoryName,
      templateId: cur.templateId, isShared: cur.isShared && !!cur.groupId ? true : !!cur.groupId, groupId: cur.groupId };
  }

  function buildDoc() {
    const payload = editor.getPayload();
    const s = collectSettings();
    const m = templateMeta(s.templateId);
    const title = payload.title;
    return Object.assign({}, state.edit.doc, {
      title: title,
      titleCustom: !!title,
      titleStyle: payload.titleStyle,
      tasks: payload.tasks,
      moduleType: s.moduleType,
      targetDate: s.targetDate,
      categoryId: s.categoryId,
      categoryName: s.categoryName,
      templateId: s.templateId,
      isShared: s.isShared && !!s.groupId ? s.isShared : !!s.groupId,
      groupId: s.groupId,
      isDone: isTodoCompleted(payload.tasks),
      lastEditedBy: state.user.ownerId,
      lastEditedByName: state.user.nickName,
      updateTime: Date.now()
    });
  }

  async function saveNow(showTips) {
    if (!state.edit) return;
    const next = buildDoc();
    if (state.edit.isNew) {
      await TodoRepository.createTodo(next);
      queueSync();
      state.edit.isNew = false;
      state.edit.doc = next;
      state.todos.push(next);
      if (showTips !== 'silent') toast('已保存');
      // 切到「已有」地址（避免刷新丢失），用 replaceState 不触发重渲染
      history.replaceState(null, '', '#/edit/' + next.id);
      if (saveStateEl()) saveStateEl().textContent = '已保存 ' + fmtMinute(next.updateTime);
    } else {
      await TodoRepository.updateTodo(next);
      queueSync();
      state.edit.doc = next;
      const i = state.todos.findIndex((t) => t.id === next.id);
      if (i >= 0) state.todos[i] = next;
      if (showTips === true) toast('已保存');
      if (saveStateEl()) saveStateEl().textContent = '已保存 ' + fmtMinute(next.updateTime);
    }
    state.edit.dirty = false;
  }

  function scheduleAutoSave() {
    clearTimeout(state.edit.saveTimer);
    if (saveStateEl()) saveStateEl().textContent = '编辑中…';
    state.edit.saveTimer = setTimeout(() => saveNow(), 700);
  }
  function flushEditSaveLocal() {
    if (state.edit && state.edit.dirty) { clearTimeout(state.edit.saveTimer); saveNow('silent'); }
  }
  window.__flushEditSave = flushEditSaveLocal;

  // 事件
  document.getElementById('e-back').onclick = () => { flushEditSaveLocal(); history.length > 1 ? history.back() : (location.hash = '#/daily'); };
  document.getElementById('e-save').onclick = () => saveNow(true);
  document.getElementById('e-module').onclick = (e) => {
    const seg = e.target.closest('.seg');
    if (!seg) return;
    document.querySelectorAll('#e-module .seg').forEach((s) => s.classList.toggle('active', s === seg));
    const daily = seg.dataset.m === 'daily';
    document.getElementById('e-daterow').style.display = daily ? '' : 'none';
    document.getElementById('e-catrow').style.display = daily ? 'none' : '';
    if (!daily && doc.categoryId === 1) {
      // 从每日切到专题时默认回到「未分类」，可再选
      document.getElementById('e-cat').value = '0';
    }
    state.edit.dirty = true;
    scheduleAutoSave();
  };
  document.getElementById('e-date').onchange = () => { state.edit.dirty = true; scheduleAutoSave(); };
  document.getElementById('e-cat').onchange = () => { state.edit.dirty = true; scheduleAutoSave(); };
  const tplPanelEl = document.getElementById('e-tpl');
  if (tplPanelEl) tplPanelEl.onclick = (e) => {
    const item = e.target.closest('.tpl-item');
    if (!item) return;
    document.querySelectorAll('#e-tpl .tpl-item').forEach((t) => t.classList.toggle('active', t === item));
    editor.setPaperAppearance(paperClassOf(item.dataset.id));
    state.edit.dirty = true;
    scheduleAutoSave();
  };
  const shareToggleEl = document.getElementById('e-share');
  if (shareToggleEl) shareToggleEl.onclick = () => {
    const sw = document.getElementById('e-share');
    sw.classList.toggle('on');
    document.getElementById('e-group').disabled = !sw.classList.contains('on');
    if (sw.classList.contains('on') && !state.groups.length) {
      toast('还没有群组，请先到「群组」页创建');
      sw.classList.remove('on');
      document.getElementById('e-group').disabled = true;
      return;
    }
    state.edit.dirty = true;
    scheduleAutoSave();
  };
  const groupSelEl = document.getElementById('e-group');
  if (groupSelEl) groupSelEl.onchange = () => { state.edit.dirty = true; scheduleAutoSave(); };
  const delBtn = document.getElementById('e-del');
  if (delBtn) delBtn.onclick = async () => {
    if (!window.confirm('确认删除这条 To Do？')) return;
    state.edit.dirty = false;
    await TodoRepository.deleteTodo(state.edit.doc.id);
    toast('已删除');
    location.hash = '#/daily';
  };
}

function flushEditSave() {
  if (window.__flushEditSave) window.__flushEditSave();
  if (state.edit && state.edit.cleanupResize) state.edit.cleanupResize();
}
window.addEventListener('beforeunload', () => { flushEditSave(); flushDailySave(); flushCateSave(); cleanupDailyDraft(); });

/* ================= 群组（本地演示，字段与小程序一致） ================= */
function renderGroups() {
  console.log('[PageMounted] GroupsPage');
  document.body.classList.remove('editing');
  destroyCateEditor();
  const cloud = USE_SUPABASE && supaState().active;
  view.innerHTML = `
    <div class="hint-card">${cloud
      ? '群组已接入云端：创建 / 加入 / 删除跨设备生效；把 To Do 共享给群组后，成员可见并协同编辑任务内容。注意：云端修复前（2026-12-04 前）生成的旧邀请码与微信小程序端群组同网页端不互通，请在网页端新建群组获取新邀请码。'
      : (USE_SUPABASE
        ? '当前未登录云端：登录后群组可跨设备创建与加入；未登录时邀请码仅在本机浏览器有效。'
        : '网页端群组数据保存在本机浏览器（IndexedDB）；跨设备共享请在微信小程序端使用。')}</div>
    <div class="card">
      <div class="row">
        <input class="cat-input" id="g-name" placeholder="新群组名称" style="flex:1" />
        <button class="btn" id="g-create">创建群组</button>
      </div>
      <div class="row" style="margin-top:10px">
        <input class="cat-input" id="g-code" placeholder="输入邀请码加入" style="flex:1" />
        <button class="btn ghost" id="g-join">加入</button>
      </div>
    </div>
    <div id="g-list">
      ${state.groups.length ? state.groups.map((g) => `
        <div class="card group-item" data-id="${g.id}">
          <div>
            <div style="font-weight:700">${esc(g.name)}${g.ownerId === state.user.ownerId ? ' <span class="badge share">我创建的</span>' : ''}</div>
            <div class="t-mut" style="margin-top:4px">邀请码 <span class="code">${esc(g.inviteCode)}</span> · 创建 ${esc(fmtMinute(g.createTime))}</div>
          </div>
          <span style="display:flex;gap:6px;flex-wrap:wrap"><a class="btn sm" href="#/group/${g.id}">群 ToDos ›</a>${g.ownerId === state.user.ownerId ? `<button class="btn danger" data-del="${g.id}">删除</button>` : `<button class="btn ghost" data-leave="${g.id}">退出群组</button>`}</span>
        </div>`).join('') : '<div class="empty">还没有群组</div>'}
    </div>`;

  document.getElementById('g-create').onclick = async () => {
    const name = document.getElementById('g-name').value.trim();
    if (!name) { toast('请输入群组名称'); return; }
    try {
      const { inviteCode } = await import('./util.js');
      const g = { id: 'g-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6), name, inviteCode: inviteCode(), createTime: Date.now(), ownerId: state.user.ownerId };
      await GroupRepository.createGroup(g);
      toast('已创建群组，邀请码 ' + g.inviteCode);
      await reloadAll();
      renderGroups();
    } catch (e) { toast('创建失败：' + (e.message || e)); }
  };
  document.getElementById('g-join').onclick = async () => {
    const code = document.getElementById('g-code').value.trim();
    console.log('[JoinGroup] before join', { isLoggedIn: !!(USE_SUPABASE && supaState().active), currentUserId: state.user && state.user.ownerId, inviteCode: code });
    if (!code) { toast('请输入邀请码'); return; }
    try {
      const msg = await GroupRepository.joinByCode(code);
      console.log('[JoinGroup] success', msg);
      toast(msg);
      const gs = await CloudGroupRepository.getMyGroups().catch(() => []);
      if (gs && gs.length) {
        state.groups = gs;
        window.__cloudFreshGroups = gs;
        window.__cloudFreshGroupsAt = Date.now();
        for (const g of gs) { await localPutGroup(g).catch(() => {}); }
      }
      await reloadAll();
      renderGroups();
    } catch (e) {
      console.error('[JoinGroup] failed', e);
      toast(e && e.message ? '加入群组失败：' + e.message : '加入群组失败，请重试');
    }
  };
  document.getElementById('g-list').onclick = async (e) => {
    const leaveId = e.target.dataset && e.target.dataset.leave;
    if (leaveId) {
      if (!window.confirm('退出该群组？退出后不再看到共享给该群的 To Do。')) return;
      try {
        await CloudGroupRepository.leaveGroup(leaveId).catch(() => {});
        await localDelGroup(leaveId).catch(() => {});
        state.groups = (state.groups || []).filter((g) => g.id !== leaveId);
        if (window.__cloudFreshGroups) window.__cloudFreshGroups = window.__cloudFreshGroups.filter((g) => g.id !== leaveId);
        renderGroups();
        toast('已退出群组');
      } catch (err) { toast(err.message || '退出失败'); }
      return;
    }
    const id = e.target.dataset && e.target.dataset.del;
    if (!id) return;
    if (!window.confirm('删除这个群组？（不会删除已共享的 To Do，但其共享状态需重新选择群组）')) return;
    try {
      await localDelGroup(id).catch(() => {});
      await CloudGroupRepository.deleteGroup(id).catch(() => {});
      state.groups = (state.groups || []).filter((g) => g.id !== id);
      if (window.__cloudFreshGroups) window.__cloudFreshGroups = window.__cloudFreshGroups.filter((g) => g.id !== id);
      renderGroups();
      toast('群组已删除');
    } catch (err) { toast(err.message || '删除失败'); }
  };
}

/* ================= v3.13 群组详情（共享视图：引用原 ToDo，不复制） ================= */
const gdState = { gid: '', group: null, members: [], todos: [], creator: 'all', interactions: {} };
function renderGroupDetail(gid) {
  console.log('[PageMounted] GroupDetailPage', gid);
  document.body.classList.remove('editing');
  destroyDailyEditor();
  destroyCateEditor();
  view.innerHTML = `
    <div class="card">
      <div class="row"><button class="btn ghost" id="gd-back">‹ 群组</button><b id="gd-title">加载中…</b></div>
      <div class="chips" id="gd-creators" style="margin-top:8px"></div>
    </div>
    <div id="gd-list"><div class="empty">加载中…</div></div>`;
  document.getElementById('gd-back').onclick = () => { location.hash = '#/groups'; };
  gdState.gid = gid;
  gdState.creator = 'all';
  loadGroupDetail(gid);
}
async function loadGroupDetail(gid) {
  try {
    const g = await CloudGroupRepository.getGroupById(gid);
    gdState.group = g;
    const members = await CloudGroupRepository.membersOf(gid).catch(() => []);
    const profs = await CloudGroupRepository.profilesOf((members || []).map((m) => m.user_id)).catch(() => []);
    gdState.members = (members || []).map((m) => ({ id: m.user_id, name: ((profs || []).find((p) => p.id === m.user_id) || {}).nickname || ('成员' + String(m.user_id).slice(0, 4)) }));
    const todos = await CloudGroupRepository.getSharedToGroup(gid);
    gdState.todos = (todos || []).sort((a, b) => (b.updateTime || 0) - (a.updateTime || 0)); // 按最新编辑倒序
    const inters = await CloudGroupRepository.getInteractionsFor(gid).catch(() => []);
    gdState.interactions = {};
    (inters || []).forEach((it) => { gdState.interactions[it.todo_id] = it; });
    drawGroupDetail();
  } catch (e) {
    const el = document.getElementById('gd-list');
    if (el) el.innerHTML = '<div class="empty">加载失败：' + esc((e && e.message) || e) + '（若提示表不存在，请先在 Supabase 执行 schema4.sql）</div>';
  }
}
function gdCreatorName(cid) {
  const m = gdState.members.find((x) => x.id === cid);
  if (m) return m.name;
  const uid = supaState().uid;
  if (cid === uid) return '我';
  return '成员' + String(cid).slice(0, 4);
}
function drawGroupDetail() {
  const uid = supaState().uid;
  document.getElementById('gd-title').textContent = gdState.group ? gdState.group.name : '群组';
  const creators = [];
  gdState.todos.forEach((t) => { const cid = getCreatorIdOf(t); if (cid && creators.indexOf(cid) < 0) creators.push(cid); });
  document.getElementById('gd-creators').innerHTML =
    `<button class="chip-btn ${gdState.creator === 'all' ? 'on' : ''}" data-gdc="all">全部</button>` +
    creators.map((cid) => `<button class="chip-btn ${gdState.creator === cid ? 'on' : ''}" data-gdc="${esc(cid)}">${esc(gdCreatorName(cid))}</button>`).join('');
  document.getElementById('gd-creators').onclick = (e) => {
    const b = e.target.closest('[data-gdc]');
    if (!b) return;
    gdState.creator = b.dataset.gdc;
    drawGroupDetail();
  };
  const list = gdState.todos.filter((t) => gdState.creator === 'all' || getCreatorIdOf(t) === gdState.creator);
  const box = document.getElementById('gd-list');
  if (!list.length) { box.innerHTML = '<div class="empty">该群还没有共享的 To Do（在每日/专题的共享设置里选择本群即可出现）</div>'; return; }
  box.innerHTML = list.map((t) => {
    const cid = getCreatorIdOf(t);
    const color = getCreatorColor(cid);
    const st = tasksStat(t.tasks || []);
    const it = gdState.interactions[t.id] || { likes: [], comments: [] };
    const liked = (it.likes || []).indexOf(uid) >= 0;
    const mine = cid === uid || t.ownerId === uid;
    return `
    <div class="card group-mini-todo-card" style="--creator-color:${color}">
      <div class="row"><b>${esc(getTodoTitlePreview(t, 26))}</b>
        <span class="badge">${t.moduleType === 'categorized' ? '专题' + (t.categoryName && t.categoryName !== '未分类' ? '·' + esc(t.categoryName) : '') : '每日' + (t.targetDate ? ' ' + esc(t.targetDate) : '')}</span></div>
      <div class="t-mut" style="margin-top:4px">${esc(gdCreatorName(cid))} 创建 · 更新 ${esc(fmtMinute(t.updateTime || t.createTime))} · 完成 ${st.done}/${st.total}</div>
      <div class="row" style="margin-top:8px;gap:6px;flex-wrap:wrap">
        <a class="btn sm" href="#/edit/${esc(t.id)}">打开原篇编辑</a>
        <button class="btn sm ${liked ? 'primary' : 'ghost'}" data-gdlike="${esc(t.id)}">👍 ${(it.likes || []).length}${liked ? '·已赞' : ''}</button>
        <button class="btn sm ghost" data-gdcmt="${esc(t.id)}">💬 ${(it.comments || []).length}</button>
        ${mine ? `<button class="btn sm ghost" data-gdunshare="${esc(t.id)}">取消共享</button>` : ''}
      </div>
      <div id="gd-cmts-${esc(t.id)}" hidden style="margin-top:8px">
        ${(it.comments || []).map((cm) => `<div class="t-mut" style="margin:2px 0">${esc(gdCreatorName(cm.userId))}：${esc(cm.content)}</div>`).join('')}
        <div class="row" style="margin-top:6px"><input class="cat-input" id="gd-ci-${esc(t.id)}" placeholder="写留言/评论…" style="flex:1" /><button class="btn sm" data-gdsend="${esc(t.id)}">发送</button></div>
      </div>
    </div>`;
  }).join('');
  box.onclick = async (e) => {
    const like = e.target.closest('[data-gdlike]');
    const cmt = e.target.closest('[data-gdcmt]');
    const send = e.target.closest('[data-gdsend]');
    const unsh = e.target.closest('[data-gdunshare]');
    try {
      if (like) { await CloudGroupRepository.toggleLike(like.dataset.gdlike, gdState.gid, uid); const it = await CloudGroupRepository.getInteractionsFor(gdState.gid).catch(() => []); gdState.interactions = {}; (it || []).forEach((x) => { gdState.interactions[x.todo_id] = x; }); drawGroupDetail(); }
      else if (cmt) { const el = document.getElementById('gd-cmts-' + cmt.dataset.gdcmt); if (el) el.hidden = !el.hidden; }
      else if (send) {
        const inp = document.getElementById('gd-ci-' + send.dataset.gdsend);
        const txt = (inp && inp.value || '').trim();
        if (!txt) { toast('请输入内容'); return; }
        await CloudGroupRepository.addComment(send.dataset.gdsend, gdState.gid, uid, txt);
        const it = await CloudGroupRepository.getInteractionsFor(gdState.gid).catch(() => []);
        gdState.interactions = {}; (it || []).forEach((x) => { gdState.interactions[x.todo_id] = x; });
        drawGroupDetail();
        const el2 = document.getElementById('gd-cmts-' + send.dataset.gdsend); if (el2) el2.hidden = false;
      } else if (unsh) {
        if (!window.confirm('取消共享到本群？原 ToDo 不受影响。')) return;
        const todo = state.todos.find((x) => x.id === unsh.dataset.gdunshare) || gdState.todos.find((x) => x.id === unsh.dataset.gdunshare);
        if (todo) {
          todo.isShared = false;
          todo.groupId = '';
          todo.shareGroupIds = (todo.shareGroupIds || []).filter((x) => x !== gdState.gid);
          todo.updateTime = Date.now();
          await TodoRepository.updateTodo(todo);
          toast('已取消共享');
          loadGroupDetail(gdState.gid);
        }
      }
    } catch (err) { toast((err && err.message) || '操作失败'); }
  };
}

/* ================= v3.13 上线批量通知未通知的修改记录 ================= */
let lastNotifyAt = 0;
function showNoticeModal(lines) {
  let el = document.getElementById('notice-modal');
  if (el) el.remove();
  el = document.createElement('div');
  el.id = 'notice-modal';
  el.style.cssText = 'position:fixed;inset:0;z-index:210;background:rgba(0,0,0,.45);display:flex;flex-direction:column;align-items:center;justify-content:center;padding:16px';
  const box = document.createElement('div');
  box.style.cssText = 'max-width:520px;width:100%;max-height:60vh;overflow:auto;background:#fff;border-radius:14px;padding:16px;font-size:13px;line-height:1.8';
  box.innerHTML = '<b>你的帖子有新的修改</b><div style="margin-top:8px">' + lines.map((l) => '<div style="margin:4px 0">· ' + esc(l) + '</div>').join('') + '</div>';
  const btn = document.createElement('button');
  btn.className = 'btn primary';
  btn.textContent = '知道了';
  btn.style.marginTop = '12px';
  btn.onclick = () => el.remove();
  el.appendChild(box);
  el.appendChild(btn);
  document.body.appendChild(el);
}
async function maybeNotifyEditRecords() {
  if (!USE_SUPABASE || !supaState().active) return;
  if (Date.now() - lastNotifyAt < 60000) return;
  lastNotifyAt = Date.now();
  try {
    const recs = await CloudTodoRepository.getUnnotifiedRecords();
    if (!recs || !recs.length) return;
    const uids = [];
    recs.forEach((r) => { if (uids.indexOf(r.editor_id) < 0) uids.push(r.editor_id); });
    const profs = await CloudGroupRepository.profilesOf(uids).catch(() => []);
    const nameOf = (id) => ((profs || []).find((p) => p.id === id) || {}).nickname || ('成员' + String(id).slice(0, 4));
    showNoticeModal(recs.map((r) => nameOf(r.editor_id) + ' 在 ' + fmtMinute(r.edited_at) + ' 修改了你的帖子，修改内容为：' + (r.change_summary || '内容修改')));
    await CloudTodoRepository.markRecordsNotified(recs.map((r) => r.id), supaState().uid);
  } catch (e) { console.warn('[Notify] skip:', e && e.message); }
}

/* ================= 我的 ================= */
function renderMine() {
  console.log('[PageMounted] MinePage');
  document.body.classList.remove('editing');
  const supa = supaState();
  const total = state.todos.length;
  const doneCnt = state.todos.filter((t) => t.isDone).length;
  const stat = state.todos.reduce((acc, t) => {
    const s = tasksStat(t.tasks);
    acc.total += s.total; acc.done += s.done;
    return acc;
  }, { total: 0, done: 0 });
  view.innerHTML = `
    <div class="card">
      <div class="stat-grid">
        <div><div class="num">${total}</div><div class="t-mut">To Do 总数</div></div>
        <div><div class="num">${doneCnt}</div><div class="t-mut">整篇已完成</div></div>
        <div><div class="num">${stat.done}/${stat.total}</div><div class="t-mut">勾选框任务</div></div>
      </div>
    </div>

    ${USE_SUPABASE ? `
    <div class="card">
      <div class="row" style="margin-bottom:8px"><b>账号与云同步（Supabase）</b></div>
      ${supa.active ? `
      <div class="t-mut">已登录：${esc(supa.email)}</div>
      <div class="row" style="flex-wrap:wrap;margin-top:8px">
        <button class="btn primary" id="m-upcloud">上传本机数据到云端</button>
        <button class="btn ghost" id="m-diag">云端诊断</button>
        <button class="btn ghost" id="m-signout">退出登录</button>
      </div>
      <div class="t-mut" style="margin-top:8px">已登录且在线时，To Do 读写云端（多设备同步）；离线或未登录时回落本机存储。</div>` : `
      <div class="t-mut" style="line-height:1.8">输入邮箱 → 点「发送验证邮件」→ 两种方式任选其一完成登录（无密码）：① 点击邮件里的登录链接；② 链接打不开时（国内网络常见），把邮件里的 <b>6 位验证码</b> 填到下面登录。登录后 To Do 存云端，可在多台设备同步；首次登录后建议点「上传本机数据到云端」完成迁移。</div>
      <div class="form-row"><input class="cat-input" id="m-email" type="email" placeholder="you@example.com" /></div>
      <div class="form-row"><button class="btn primary" id="m-login">发送验证邮件</button></div>
      <div class="form-row"><input class="cat-input" id="m-code" placeholder="邮件里的 6 位验证码" maxlength="6" inputmode="numeric" style="flex:1" /><button class="btn ghost" id="m-verify">验证码登录/验证</button></div>
      <div class="form-row"><button class="btn ghost" id="m-resend">重新发送验证邮件</button></div>
      <div class="t-mut">链接在国内打不开时：在邮件里长按/右键复制那条链接，取其中 <b>token=</b> 后面的 6 位数字填入验证码框；或点「重新发送验证邮件」获取新验证码（旧验证码自动失效）。</div>
      <div class="row" style="margin-top:6px"><b style="font-size:12px">推荐：密码登录 / 注册（不走邮件，国内网络最稳）</b></div>
      <div class="form-row"><input class="cat-input" id="m-pass" type="password" placeholder="设置密码（≥6 位，注册与登录同密码）" style="flex:1" /><button class="btn primary" id="m-pw">密码登录/注册</button></div>
      <div class="t-mut">已有账号=直接登录；没注册过=自动注册并登录（已开自动确认，无需点邮件）。</div>`}
    </div>
    ` : ''}
    <div class="card">
      <div class="row" style="margin-bottom:8px"><b>主题（温柔治愈 · 莫兰迪）</b></div>
      <div class="row" style="flex-wrap:wrap">
        ${THEMES.map((t) => `<button class="chip-btn ${state.theme.themeId === t.id ? 'on' : ''}" data-theme-id="${t.id}">${t.name}</button>`).join('')}
      </div>
      <div class="row" style="flex-wrap:wrap;margin-top:8px">
        ${THEME_BGS.map((b) => `<button class="chip-btn ${state.theme.bgId === b.id ? 'on' : ''}" data-bg-id="${b.id}">${b.name}</button>`).join('')}
      </div>
      <div class="t-mut" style="margin-top:8px">主题与背景全局生效（含今日/专题/详情/编辑工具/进度条），仅显示名称、不显示预览图。</div>
    </div>

    <div class="card">
      <div class="row" style="margin-bottom:8px"><b>像 App 一样使用</b></div>
      <div class="t-mut" style="line-height:1.8">
        点击浏览器菜单，选择「添加到主屏幕 / 安装应用」，即可像 App 一样使用（Android Chrome 与 iOS Safari 均支持）。<br />
        <button class="btn" id="m-install" style="margin-top:8px">安装到桌面</button>
      </div>
    </div>

    <div class="card">
      <div class="row" style="margin-bottom:8px"><b>自定义分类（专题模块 6-10）</b></div>
      ${[0, 1, 2, 3, 4].map((i) => `
        <div class="form-row">
          <span class="lbl">槽位 ${6 + i}</span>
          <input class="cat-input" data-cati="${i}" value="${esc(state.user.customCategories[i] || '')}" placeholder="自定义分类名称" maxlength="8" />
        </div>`).join('')}
      <div class="form-row"><button class="btn ghost" id="m-catsave">保存分类</button></div>
    </div>

    <div class="card">
      <div class="row" style="margin-bottom:8px"><b>数据</b></div>
      <div class="row" style="flex-wrap:wrap">
        <button class="btn ghost" id="m-export">导出 JSON</button>
        <button class="btn ghost" id="m-import">导入 JSON</button>
        <input type="file" id="m-file" accept="application/json" style="display:none" />
        <div class="spacer"></div>
        <button class="btn danger" id="m-wipe">清空本机数据</button>
      </div>
      <div class="t-mut" style="margin-top:8px">数据保存在本机浏览器（IndexedDB），离线可用；网页版 v1.0 · 与小程序数据模型一致</div>
    </div>`;

  document.getElementById('m-install').onclick = () => {
    if (window.__deferredPrompt) {
      window.__deferredPrompt.prompt();
      window.__deferredPrompt.userChoice.then(() => { window.__deferredPrompt = null; });
    } else {
      toast('请用浏览器菜单「添加到主屏幕」安装');
    }
  };
  const mLoginBtn = document.getElementById('m-login');
  if (mLoginBtn) mLoginBtn.onclick = async () => {
    const email = (document.getElementById('m-email').value || '').trim();
    if (!email || !email.includes('@')) { toast('请输入有效的邮箱地址'); return; }
    mLoginBtn.disabled = true;
    try { await signInWithEmail(email); toast('登录链接已发送，请到邮箱点击链接完成登录'); }
    catch (e) { toast('发送失败：' + (e.message || e)); }
    mLoginBtn.disabled = false;
  };
  const mResendBtn = document.getElementById('m-resend');
  if (mResendBtn) mResendBtn.onclick = async () => {
    const email = (document.getElementById('m-email').value || '').trim();
    if (!email || !email.includes('@')) { toast('请先填写邮箱地址'); return; }
    console.log('[Auth] resend verification email:', email);
    try { await signInWithEmail(email); toast('已重新发送：取邮件链接中 token= 后的 6 位数字即可验证'); }
    catch (e) { toast('发送失败：' + (e.message || e)); }
  };
  const mVerifyBtn = document.getElementById('m-verify');
  if (mVerifyBtn) mVerifyBtn.onclick = async () => {
    const email = (document.getElementById('m-email').value || '').trim();
    const code = (document.getElementById('m-code').value || '').trim();
    if (!email || !code) { toast('请先填邮箱和 6 位验证码'); return; }
    mVerifyBtn.disabled = true;
    try {
      await verifyWithCode(email, code);
      toast('登录成功，正在切换云端数据…');
    } catch (e) {
      console.error('[Auth] verify failed:', e);
      toast(e.message || '验证失败，请重发验证码');
    }
    mVerifyBtn.disabled = false;
  };
  const mPwBtn = document.getElementById('m-pw');
  if (mPwBtn) mPwBtn.onclick = async () => {
    const email = (document.getElementById('m-email').value || '').trim();
    const pw = document.getElementById('m-pass').value || '';
    if (!email || !email.includes('@')) { toast('请先填写邮箱地址'); return; }
    if (pw.length < 6) { toast('密码至少 6 位'); return; }
    mPwBtn.disabled = true;
    mPwBtn.textContent = '登录中…';
    try {
      await signInWithPasswordOrSignup(email, pw);
      toast('登录成功，正在切换云端数据…');
    } catch (e) {
      const msg = e.message || '登录失败';
      toast(msg);
      if (/注册|验证/.test(msg)) {
        const codeEl = document.getElementById('m-code');
        if (codeEl) codeEl.focus();
      }
    }
    mPwBtn.disabled = false;
    mPwBtn.textContent = '密码登录/注册';
  };
  const mDiagBtn = document.getElementById('m-diag');
  if (mDiagBtn) mDiagBtn.onclick = () => { runCloudDiag(); };
  const mUpBtn = document.getElementById('m-upcloud');
  if (mUpBtn) mUpBtn.onclick = async () => {
    mUpBtn.disabled = true;
    try {
      await tryCloudSync();
      if (window.__cloudOk) toast('已同步到云端');
      else {
        const why = window.__cloudErr || '';
        toast('同步失败：' + (why || '云端不可达') + (String(why).indexOf('fetch') >= 0 || String(why).indexOf('Load') >= 0 || String(why).indexOf('network') >= 0 ? '（网络连不上云端，请切换 Wi-Fi/流量后重试）' : ''));
      }
      render();
    } catch (e) { toast('同步失败：' + (e.message || e)); mUpBtn.disabled = false; }
  };
  view.querySelectorAll('[data-theme-id]').forEach((b) => {
    b.onclick = () => {
      state.theme.themeId = b.dataset.themeId;
      setMeta('theme', state.theme);
      applyTheme();
      view.querySelectorAll('[data-theme-id]').forEach((x) => x.classList.toggle('on', x === b));
    };
  });
  view.querySelectorAll('[data-bg-id]').forEach((b) => {
    b.onclick = () => {
      state.theme.bgId = b.dataset.bgId;
      setMeta('theme', state.theme);
      applyTheme();
      view.querySelectorAll('[data-bg-id]').forEach((x) => x.classList.toggle('on', x === b));
    };
  });
  const mOutBtn = document.getElementById('m-signout');
  if (mOutBtn) mOutBtn.onclick = async () => {
    if (!window.confirm('退出登录？云端数据保留，本机回到离线存储模式。')) return;
    try { await signOutCloud(); toast('已退出登录'); } catch (e) { /* 网络异常忽略 */ }
    render();
  };
  document.getElementById('m-catsave').onclick = async () => {
    const cats = ['', '', '', '', ''];
    document.querySelectorAll('[data-cati]').forEach((inp) => { cats[Number(inp.dataset.cati)] = inp.value.trim(); });
    state.user.customCategories = cats;
    await saveLocalUser(state.user);
    toast('已保存自定义分类');
  };
  document.getElementById('m-export').onclick = async () => {
    const data = await exportAll();
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = `一起todo-backup-${tsToDateStr(Date.now())}.json`;
    a.click();
    URL.revokeObjectURL(a.href);
  };
  document.getElementById('m-import').onclick = () => document.getElementById('m-file').click();
  document.getElementById('m-file').onchange = async (e) => {
    const f = e.target.files[0];
    if (!f) return;
    try {
      const data = JSON.parse(await f.text());
      const n = await importAll(data, 'merge');
      toast(`已导入 ${n} 条 To Do`);
      render();
    } catch (err) {
      toast('导入失败：' + err.message);
    }
    e.target.value = '';
  };
  document.getElementById('m-wipe').onclick = async () => {
    if (!window.confirm('清空本机全部 To Do 与群组数据？建议先「导出 JSON」备份。')) return;
    await Promise.all(state.todos.map((t) => TodoRepository.deleteTodo(t.id)));
    await Promise.all(state.groups.map((g) => GroupRepository.deleteGroup(g.id)));
    toast('已清空');
    render();
  };
}

/* ================= PWA / 全局 ================= */
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  window.__deferredPrompt = e;
});
function syncOffline() { offlineEl.classList.toggle('hide', navigator.onLine); }
window.addEventListener('online', syncOffline);
window.addEventListener('offline', syncOffline);
syncOffline();

const SW_ENABLED = false; // v2.4.1 排障期临时关闭 SW：保证所有设备立刻拿最新代码；稳定后改回 true
if (SW_ENABLED && 'serviceWorker' in navigator && location.protocol !== 'file:') {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('./sw.js').catch(() => { /* 部分环境（如 file://）不支持 */ });
  });
}

/* v2.2.1：首渲染立即执行、不被 SDK 加载阻塞；登录会话后台恢复，完成后自动整页刷新 */
loadPrefs().then(() => {
  const h = location.hash || '';
  if (h.indexOf('#error=') === 0) {
    const p = new URLSearchParams(h.slice(7));
    const desc = p.get('error_description') || p.get('error_code') || '验证失败';
    console.error('[Auth] redirect error:', h);
    setTimeout(() => toast('邮箱验证未通过：' + decodeURIComponent(desc.replace(/\+/g, ' ')) + '。请改用「重新发送验证邮件 + 6 位验证码」登录'), 600);
    history.replaceState(null, '', location.pathname + location.search + '#/mine');
  }
  render();
});
initAuth(() => { setBadge('sync'); queueSync(); render(); })
  .then(() => { if (supaState().active) render(); })
  .catch(() => { /* SDK 加载失败：保持本地模式，登录按钮会提示重试 */ });
