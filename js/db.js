/* 数据访问层 —— 双适配器（v2.2 接 Supabase）
 * 抽象接口 TodoRepository：getTodos / getTodoById / createTodo / updateTodo / deleteTodo
 * 路由规则（业务层 app.js/paper.js/util.js 零感知）：
 *   - useCloud() = config.js 已填凭据 && 已登录 && 在线 → CloudTodoRepository（Supabase）；
 *   - 否则 → 本机 IndexedDB（离线可用，也是未启用云同步时的默认存储）。
 * 小程序端仍走微信云开发，互不影响。
 */
import { uuid, todayStr } from './util.js?v31212';
import { USE_SUPABASE } from './config.js?v31212';
import { supaState, getCloudUser, saveCloudUser, CloudTodoRepository, CloudGroupRepository } from './supabase-db.js?v31212';

/* 在线走云端、离线回本机（离线期间的改动回到在线后可用「上传本机数据到云端」补传；自动队列在 P3） */
/* v2.5 本地优先：读取永远走本机（秒开、无网络依赖）；
   云端在后台同步引擎确认可达（window.__cloudOk）后进行双写与合并。 */
function cloudOn() {
  return window.__cloudOk === true;
}
function cloudSafe(fn) {
  if (!cloudOn()) return Promise.resolve();
  return fn().catch((e) => {
    console.warn('[cloud] 写失败，保留本机副本：', e && e.message);
    window.__cloudOk = false;
    return null;
  });
}
function useCloud() { return cloudOn(); }

const DB_NAME = 'yiqi-todo-web';
const DB_VER = 2; // v3.12.4：bump 版本，旧库 onupgradeneeded 会补齐缺失的 object store
let DB_BUMP = 0;
let dbRepair = 0;
let dbPromise = null;
let MEM = null; // IndexedDB 不可用（隐私模式/个别手机浏览器）时降级内存，保证不白屏

function memStore(store) {
  if (!MEM) MEM = { todos: [], groups: [], meta: [] };
  if (!MEM[store]) MEM[store] = [];
  return MEM[store];
}

function openDB() {
  if (MEM) return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VER + DB_BUMP);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('todos')) {
        const s = db.createObjectStore('todos', { keyPath: 'id' });
        s.createIndex('moduleType', 'moduleType');
        s.createIndex('targetDate', 'targetDate');
        s.createIndex('createTime', 'createTime');
      }
      if (!db.objectStoreNames.contains('groups')) {
        const g = db.createObjectStore('groups', { keyPath: 'id' });
        g.createIndex('inviteCode', 'inviteCode', { unique: true });
      }
      if (!db.objectStoreNames.contains('meta')) {
        db.createObjectStore('meta', { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }).catch((e) => {
    console.error('[Storage] IndexedDB 打开失败，降级为内存存储（本次会话修改不持久化）:', e);
    MEM = { todos: [], groups: [], meta: [] };
    return null;
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return openDB().then((db) => {
    if (db) {
      return new Promise((resolve, reject) => {
        let t;
        try {
          t = db.transaction(store, mode);
        } catch (e) {
          reject(e);
          return;
        }
        const req = fn(t.objectStore(store));
        t.oncomplete = () => resolve(req && req.result !== undefined ? req.result : undefined);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error);
      }).catch((e) => {
        const msg = String((e && e.message) || e);
        // v3.12.4：旧库缺 object store / 连接失效 → 关库、升版本重建、重试一次；仍失败则降级内存，绝不阻塞同步
        if (/not found|NotFoundError|InvalidState|closing/i.test(msg)) {
          if (dbRepair === 0) {
            dbRepair = 1;
            DB_BUMP = 1;
            console.warn('[Storage] 本地库结构异常，升级重建重试：', msg);
            try { db.close(); } catch (e2) { /* noop */ }
            dbPromise = null;
            return tx(store, mode, fn);
          }
          if (dbRepair === 1) {
            dbRepair = 2;
            console.warn('[Storage] 重建仍失败，本次会话降级为内存存储：', msg);
            try { db.close(); } catch (e2) { /* noop */ }
            MEM = { todos: [], groups: [], meta: [] };
            dbPromise = Promise.resolve(null);
            return tx(store, mode, fn);
          }
        }
        throw e;
      });
    }
    // 内存降级路径（v3.12.6 全防御：undefined 值/坏元素一律忽略，绝不抛错中断同步）
    const arr = memStore(store);
    for (let mi = arr.length - 1; mi >= 0; mi--) { if (!arr[mi] || typeof arr[mi] !== 'object') arr.splice(mi, 1); }
    const fakeReq = { result: undefined };
    const keyOf = (v) => (v ? (store === 'meta' ? v.key : v.id) : undefined);
    const fakeStore = {
      getAll: () => { fakeReq.result = arr.filter((x) => x && typeof x === 'object').map((x) => Object.assign({}, x)); return fakeReq; },
      get: (k) => { const hit = arr.find((x) => x && keyOf(x) === k); fakeReq.result = hit ? Object.assign({}, hit) : undefined; return fakeReq; },
      put: (v) => {
        if (!v || typeof v !== 'object' || keyOf(v) === undefined) { console.warn('[Storage] mem put 忽略无效值, store=', store); return fakeReq; }
        const vk = keyOf(v);
        const i = arr.findIndex((x) => x && keyOf(x) === vk);
        if (i >= 0) arr[i] = Object.assign({}, v); else arr.push(Object.assign({}, v));
        return fakeReq;
      },
      delete: (k) => { const i = arr.findIndex((x) => x && keyOf(x) === k); if (i >= 0) arr.splice(i, 1); return fakeReq; }
    };
    const req = fn(fakeStore);
    return Promise.resolve(req && req.result !== undefined ? req.result : undefined);
  });
}

const getAll = (store) => tx(store, 'readonly', (s) => s.getAll());
const getOne = (store, key) => tx(store, 'readonly', (s) => s.get(key));
const put = (store, val) => {
  if (val === undefined || val === null) {
    console.warn('[Storage] put 忽略 undefined/null, store=', store);
    return Promise.resolve();
  }
  return tx(store, 'readwrite', (s) => s.put(val));
};
const del = (store, key) => tx(store, 'readwrite', (s) => s.delete(key));

/* ---------- Web 端本地用户（无登录系统时字段保留，接后端后可替换） ---------- */
export async function getLocalUser() {
  const m = await getOne('meta', 'user');
  if (m && m.value) return m.value;
  const user = {
    ownerId: 'web-' + uuid().slice(0, 8),
    nickName: '网页用户',
    customCategories: ['', '', '', '', '']
  };
  await put('meta', { key: 'user', value: user });
  return user;
}
export async function saveLocalUser(user) {
  await put('meta', { key: 'user', value: user });
  return cloudSafe(() => saveCloudUser(user));
}

/* ---------- 新建 Todo 的默认结构（与小程序端 doCreate 对齐） ---------- */
export function newTodoDoc(partial, user) {
  const now = Date.now();
  const moduleType = partial.moduleType === 'categorized' ? 'categorized' : 'daily';
  return Object.assign({
    id: uuid(),
    title: '',
    titleCustom: false,
    titleStyle: null,
    moduleType,
    categoryId: moduleType === 'daily' ? 1 : 0,
    categoryName: moduleType === 'daily' ? '日常每天 Todo' : '未分类',
    targetDate: moduleType === 'daily' ? (partial.targetDate || todayStr()) : '',
    tasks: [],
    templateId: 'none', // v3.6 新建默认不套用模板
    colorKey: 'mint',
    isShared: false,
    groupId: '',
    isDone: false,
    ownerId: user ? user.ownerId : 'web-local',
    lastEditedBy: user ? user.ownerId : 'web-local',
    lastEditedByName: user ? user.nickName : '网页用户',
    createTime: now,
    updateTime: now
  }, partial);
}

/* 删除墓碑：离线删除也要在联网后同步到云端（保留 7 天） */
export async function addTombstone(id) {
  const m = await getOne('meta', 'tomb');
  const list = (m && m.value) || [];
  list.push({ id: id, ts: Date.now() });
  const cut = Date.now() - 7 * 86400000;
  return put('meta', { key: 'tomb', value: list.filter((x) => x.ts > cut) });
}
export async function getTombstones() {
  const m = await getOne('meta', 'tomb');
  return (m && m.value) || [];
}

export const TodoRepository = {
  getTodos: () => getAll('todos'),
  getTodoById: (id) => getOne('todos', id).then((v) => v || null),
  createTodo: (todo) => put('todos', todo).then(() => cloudSafe(() => CloudTodoRepository.createTodo(todo))),
  updateTodo: (todo) => put('todos', todo).then(() => cloudSafe(() => CloudTodoRepository.updateTodo(todo))),
  deleteTodo: (id) => addTombstone(id)
    .then(() => del('todos', id))
    .then(() => cloudSafe(() => CloudTodoRepository.deleteTodo(id)))
};

/* ---------- 本机数据一键上云（首次登录迁移 / 离线改动补传） ---------- */
export async function uploadLocalToCloud() {
  if (!supaState().active) throw new Error('云端未启用或未登录');
  const todos = await getAll('todos');
  const n = await CloudTodoRepository.upsertMany(todos);
  return n;
}
export { getAll as localGetAllTodos, del as localDelTodo, put as localPutTodo };
export const localPutGroup = (g) => put('groups', g);
export const localDelGroup = (id) => del('groups', id);

/* ---------- 本地快照（云端不可用时兜底，保证页面一定能开） ---------- */
export async function localSnapshot() {
  const [todos, groups, user] = await Promise.all([getAll('todos'), getAll('groups'), getLocalUser()]);
  return { todos, groups, user };
}

/* ---------- 通用 meta（视图偏好/主题/批量规则/日历） ---------- */
export function getMeta(key, dflt) {
  return getOne('meta', key).then((m) => (m && m.value !== undefined ? m.value : dflt));
}
export function setMeta(key, value) {
  return put('meta', { key, value });
}

/* ---------- 群组：登录云端走 Supabase（跨设备），否则本机演示 ---------- */
export const GroupRepository = {
  getGroups: () => getAll('groups'),
  getGroupById: (id) => getOne('groups', id).then((v) => v || null),
  createGroup: (g) => put('groups', g).then(async () => {
    // v3.12.12：登录态下建群必须真正写入云端，失败要抛错提示，避免「本地有、云端没有」
    if (cloudOn()) await CloudGroupRepository.createGroup(g);
  }),
  deleteGroup: (id) => del('groups', id).then(() => cloudSafe(() => CloudGroupRepository.deleteGroup(id))),
  findByCode: (code) => (cloudOn()
    ? CloudGroupRepository.findByCode(code)
    : getAll('groups').then((all) => all.find((g) => g.inviteCode === String(code || '').trim().toUpperCase()) || null)),
  joinByCode: async (code) => {
    if (cloudOn()) return CloudGroupRepository.joinByCode(code).then((msg) => {
      // 加入成功后把群信息落到本机，离线也可见
      return CloudGroupRepository.findByCode(code).then((g) => { if (g) return put('groups', g).then(() => msg); return msg; });
    });
    const all = await getAll('groups');
    const g = all.find((x) => x.inviteCode === String(code || '').trim().toUpperCase());
    if (!g) throw new Error('群组不存在：未登录云端时邀请码仅同机同浏览器有效；跨设备请先登录云端或在小程序端加入');
    return `已找到并加入「${g.name}」（本地演示）`;
  }
};

/* ---------- 数据导出 / 导入 ---------- */
export async function exportAll() {
  const [todos, groups] = await Promise.all([getAll('todos'), getAll('groups')]);
  const user = await getLocalUser();
  return { app: 'yiqi-todo-web', version: 1, exportedAt: Date.now(), user, todos, groups };
}
export async function importAll(data, mode = 'merge') {
  if (!data || !Array.isArray(data.todos)) throw new Error('文件格式不正确');
  if (mode === 'replace') {
    const todos = await getAll('todos');
    await Promise.all(todos.map((t) => del('todos', t.id)));
    const groups = await getAll('groups');
    await Promise.all(groups.map((g) => del('groups', g.id)));
  }
  for (const t of data.todos) {
    if (t && t.id) await put('todos', t);
  }
  for (const g of (data.groups || [])) {
    if (g && g.id) await put('groups', g).catch(() => { /* 邀请码冲突跳过 */ });
  }
  return data.todos.length;
}
