/* paper.js —— 纸张编辑器（整篇标题 + Task List + 独立编辑工具模块 + 浮动格式条）
 * 交互规则（与小程序端一致）：
 *  - 一整篇 Todo 只有一个标题，位于所有 task 上方；默认黑色/加粗/大字号，创建后可改文本与格式
 *  - 先输入文字 → 选中文字（原生拖选） → 在编辑工具模块 / 浮动条中改格式；格式只作用于选中范围
 *  - 未拉选区但选中了某行 → 工具作用于整行；点过标题 → 工具作用于标题整体
 *  - checkbox 是 task 的可选元素：默认有；添加/删除统一在编辑工具模块中；删除不删除文本与格式
 *  - 富文本内部模型 = segs 片段 [{t,b,i,u,s,c,bg,size,f}]（不落 HTML 源码，天然防 XSS）
 */
import {
  segsFromTask, richFromSegs, segStyle, segSig, emptyStyle, normalizeTitleStyle, titleStyleCss,
  UNDERLINES, COLORS, uid, esc, isHex
} from './util.js';

let seq = 0;

function newRow(task, idx) {
  seq += 1;
  const t = task || {};
  return {
    key: 'w' + seq + '_' + (idx || 0),
    id: t.id || uid('t'),
    completed: !!t.completed,
    hasCheckbox: t.hasCheckbox !== false,
    // v2.1：level 1|2（旧数据缺省一级，方形勾选框）；二级为圆圈并记录 parentId
    level: t.level === 2 ? 2 : 1,
    parentId: t.level === 2 ? (t.parentId || '') : '',
    textType: t.textType === 'heading1' || t.textType === 'heading2' ? t.textType : 'normal',
    countInProgress: t.countInProgress === false ? false : undefined,
    segs: segsFromTask(t)
  };
}

function segsToHtml(segs, done) {
  if (!segs.length) return '';
  return segs.map((s, i) =>
    `<span data-si="${i}" data-b="${s.b ? 1 : 0}" data-i="${s.i ? 1 : 0}" data-u="${esc(s.u)}" data-s="${s.s ? 1 : 0}" data-c="${esc(s.c)}" data-bg="${esc(s.bg)}" data-size="${s.size || 0}" data-f="${esc(s.f)}" style="${esc(segStyle(s, done))}">${esc(s.t)}</span>`
  ).join('');
}

export function createPaperEditor(opts) {
  const mount = opts.mount;
  const readonly = opts.editable === false; // 必须在所有使用点之前声明（TDZ 修复）
  // 浮动条已废弃（v2.4 改为 sticky 工具卡），保留桩对象兼容旧引用
  const floatBar = { classList: { add() {}, remove() {}, toggle() {} }, style: {}, addEventListener() {}, remove() {} };
  const onChange = opts.onChange || (() => {});
  const rawInit = opts.initial && opts.initial.tasks;
  const initTasks = Array.isArray(rawInit) ? rawInit
    : (rawInit && typeof rawInit === 'object' ? Object.values(rawInit).filter((x) => x && typeof x === 'object') : []);
  const rows = (initTasks.length ? initTasks : [null]).map((t, i) => newRow(t, i));
  let titleVal = (opts.initial && opts.initial.title) || '';
  let titleSt = normalizeTitleStyle(opts.initial && opts.initial.titleStyle);
  let activeRowKey = '';
  let titleFocused = false;
  let sel = null; // { key, start, end }
  let destroyed = false;

  /* ---------- 骨架 ---------- */
  mount.innerHTML = `
    <div class="paper ${esc(opts.paperClass || '')}" id="pe-paper">
      <input class="todo-title-input" id="pe-title" value="${esc(titleVal)}" placeholder="请输入标题" maxlength="80" ${opts.hideTitle ? 'hidden' : ''} />
      <div class="todo-title-divider" ${opts.hideTitle ? 'hidden' : ''}></div>
      <div id="pe-rows"></div>
      ${readonly ? '' : `<div class="checkbox-control-bar" id="pe-ckbar">
        <button class="ckbar-btn" data-ckbar="1" title="给当前任务添加/删除一级方形勾选框；未选中任务时新建一级任务">☐ 一级</button>
        <button class="ckbar-btn" data-ckbar="2" title="给当前任务添加/删除二级圆形勾选框；未选中任务时新建二级任务">○ 二级</button>
        <span class="t-mut">作用于当前选中的任务行</span>
      </div>`}
      <div class="paper-add" id="pe-add">＋ 添加任务</div>
    </div>
    <div class="card tools-card is-hidden" id="pe-tools">
      <div class="tools-head">
        <span class="tools-title">文字编辑</span>
        <span class="t-mut" id="pe-target">当前选中：未选择</span>
        <span class="spacer"></span>
        <span class="tool-close" id="pe-close" title="收起编辑栏">×</span>
      </div>
      <div class="tool-l1">
        <button class="tool-btn l1 chip-i" data-fmt="i" title="斜体">I</button>
        <button class="tool-btn l1 chip-u" data-fmt="u" title="下划线（点击循环）">U</button>
        <button class="tool-btn l1 chip-s" data-fmt="s" title="删除线">S</button>
        <button class="tool-btn l1" data-pan="size" title="字号">字号</button>
        <button class="tool-btn l1" data-pan="color" title="文字颜色">文字色</button>
        <button class="tool-btn l1" data-pan="bg" title="文字背景色">背景色</button>
        <button class="tool-btn l1 danger" id="pe-clear" title="清除格式（无选中文字时还原整条 task）">清除</button>
        <button class="tool-btn l1 ckbtn" data-ck="1" title="添加/删除一级方形勾选框">☐ 一级</button>
        <button class="tool-btn l1 ckbtn" data-ck="2" title="添加/删除二级圆形勾选框">○ 二级</button>
      </div>
      <div class="tool-pan" id="pe-pan-size" hidden>
        <span class="tool" data-size="0">标准</span>
        <span class="tool" data-size="1">小</span>
        <span class="tool" data-size="2">大</span>
        <span class="tool" data-size="3">特大</span>
      </div>
      <div class="tool-pan" id="pe-pan-color" hidden>
        <span class="dot none" data-c=""></span>
        ${COLORS.map((c) => `<span class="dot" data-c="${c.accent}" style="background:${c.accent}" title="${c.name}"></span>`).join('')}
        <input class="hex-input" id="pe-hexc" placeholder="#7fcf91" maxlength="7" />
      </div>
      <div class="tool-pan" id="pe-pan-bg" hidden>
        <span class="dot none" data-bg=""></span>
        ${COLORS.map((c) => `<span class="dot" data-bg="${c.soft}" style="background:${c.soft}" title="${c.name}"></span>`).join('')}
        <input class="hex-input" id="pe-hexbg" placeholder="#f8e7a1" maxlength="7" />
      </div>
    </div>`;

  const $ = (sel2) => mount.querySelector(sel2);
  if (readonly) mount.classList.add('pe-readonly');
  const rowsEl = $('#pe-rows');
  const titleEl = $('#pe-title');
  const targetEl = $('#pe-target');

  titleEl.style.cssText = titleStyleCss(titleSt);

  /* ---------- 渲染 ---------- */
  function rowHtml(r) {
    const done = r.hasCheckbox && r.completed;
    const check = `<span class="pcheck ${r.level === 2 ? 'circle' : ''} ${done ? 'on' : ''} ${r.hasCheckbox === false ? 'pcheck-hidden' : ''}" data-act="check" data-key="${r.key}" aria-label="${done ? '取消完成' : '标记完成'}"></span>`;
    return `<div class="task-row ${r.level === 2 ? 'level-2' : 'level-1'} ${r.hasCheckbox === false ? 'no-ctrl' : ''} ${activeRowKey === r.key ? 'active' : ''}" data-key="${r.key}">
        ${check}
        <div class="task-content ${done ? 'done' : ''} ${r.textType === 'heading1' ? 'heading-1' : r.textType === 'heading2' ? 'heading-2' : ''}" contenteditable="${readonly ? 'false' : 'true'}" spellcheck="false"
          data-ph="写一条任务…" data-key="${r.key}">${segsToHtml(r.segs, done)}</div>
        ${readonly ? '' : `<span class="task-tb" data-act="tb" data-key="${r.key}" title="打开文字编辑栏">✎</span><span class="task-del" data-act="del" data-key="${r.key}">⋯</span>`}
      </div>`;
  }

  function renderRows() {
    rowsEl.innerHTML = rows.map(rowHtml).join('');
    placeToolsAfterActive(); // v2.4.3：innerHTML 重建后把编辑栏挂回当前 task 下方
  }

  function rowByKey(key) { return rows.find((r) => r.key === key); }
  function rowIdx(key) { return rows.findIndex((r) => r.key === key); }
  function elByKey(key) { return rowsEl.querySelector(`.task-content[data-key="${key}"]`); }

  function syncTarget() {
    let label = '未选择';
    if (titleFocused) label = '标题';
    else if (sel) label = `第 ${rowIdx(sel.key) + 1} 行 · 已选中文字`;
    else if (activeRowKey) {
      const ar = rowByKey(activeRowKey);
      label = `第 ${rowIdx(activeRowKey) + 1} 行${ar && ar.level === 2 ? ' · 二级' : ''}`;
    }
    const t = $('#pe-target');
    if (t) t.textContent = '当前选中：' + label;
    // v2.8：一级/二级按钮点亮当前行标题层级
    const ar2 = !titleFocused && activeRowKey ? rowByKey(activeRowKey) : null;
    const b1 = mount.querySelector('[data-ttb="heading1"]');
    const b2 = mount.querySelector('[data-ttb="heading2"]');
    if (b1) b1.classList.toggle('on', !!(ar2 && ar2.textType === 'heading1'));
    if (b2) b2.classList.toggle('on', !!(ar2 && ar2.textType === 'heading2'));
  }

  function emit() { onChange(getPayload()); }

  function getPayload() {
    return {
      title: titleVal.trim(),
      titleStyle: titleSt,
      tasks: rows.map((r) => {
        const text = r.segs.map((s) => s.t).join('');
        const rich = richFromSegs(r.segs);
        const task = {
          id: r.id,
          text,
          completed: !!(r.hasCheckbox && r.completed),
          hasCheckbox: r.hasCheckbox,
          level: r.level === 2 ? 2 : 1,
          textType: r.textType && r.textType !== 'normal' ? r.textType : undefined,
          countInProgress: typeof r.countInProgress === 'boolean' ? r.countInProgress : undefined
        };
        if (task.level === 2 && r.parentId) task.parentId = r.parentId;
        if (rich) task.rich = rich;
        return task;
      })
    };
  }

  /* ---------- DOM → segs ---------- */
  function parseRowEl(el) {
    const chars = [];
    const readNode = (node, style) => {
      if (node.nodeType === Node.TEXT_NODE) {
        for (const ch of node.textContent) chars.push(Object.assign({ ch }, style));
      } else if (node.nodeType === Node.ELEMENT_NODE) {
        const st = node.dataset && node.dataset.si !== undefined ? {
          b: node.dataset.b === '1' ? 1 : 0, i: node.dataset.i === '1' ? 1 : 0,
          u: node.dataset.u || '', s: node.dataset.s === '1' ? 1 : 0,
          c: node.dataset.c || '', bg: node.dataset.bg || '',
          size: Number(node.dataset.size) || 0, f: node.dataset.f || ''
        } : emptyStyle();
        node.childNodes.forEach((n) => readNode(n, st));
      }
    };
    el.childNodes.forEach((n) => readNode(n, null));
    // 相邻同样式合并
    const segs = [];
    for (const c of chars) {
      const st = Object.assign(emptyStyle(), c);
      delete st.ch; // 先取纯样式
      const styleOnly = { b: c.b || 0, i: c.i || 0, u: c.u || '', s: c.s || 0, c: c.c || '', bg: c.bg || '', size: c.size || 0, f: c.f || '' };
      const last = segs[segs.length - 1];
      if (last && segSig(last) === segSig(styleOnly)) last.t += c.ch;
      else segs.push(Object.assign({ t: c.ch }, styleOnly));
      void st;
    }
    return segs.filter((s) => s.t !== '' || segs.length === 1);
  }

  function charsOf(row) {
    const arr = [];
    row.segs.forEach((s) => {
      for (const ch of s.t) {
        arr.push({ ch, b: s.b ? 1 : 0, i: s.i ? 1 : 0, u: s.u || '', s: s.s ? 1 : 0, c: s.c || '', bg: s.bg || '', size: s.size || 0, f: s.f || '' });
      }
    });
    return arr;
  }

  function rebuildRow(row, arr) {
    const segs = [];
    for (const c of arr) {
      const st = { b: c.b || 0, i: c.i || 0, u: c.u || '', s: c.s || 0, c: c.c || '', bg: c.bg || '', size: c.size || 0, f: c.f || '' };
      const last = segs[segs.length - 1];
      if (last && segSig(last) === segSig(st)) last.t += c.ch;
      else segs.push(Object.assign({ t: c.ch }, st));
    }
    row.segs = segs;
  }

  function rerenderRow(key, caretOffset) {
    const row = rowByKey(key);
    const el = elByKey(key);
    if (!row || !el) return;
    const done = row.hasCheckbox && row.completed;
    el.classList.toggle('done', done);
    el.innerHTML = segsToHtml(row.segs, done);
    el.classList.toggle('heading-1', row.textType === 'heading1');
    el.classList.toggle('heading-2', row.textType === 'heading2');
    const rowEl = el.parentNode;
    const old = rowEl.querySelector('.pcheck, .pcheck-ghost');
    if (row.hasCheckbox === false) {
      if (old) old.classList.add('pcheck-hidden');
      rowEl.classList.add('no-ctrl');
    } else {
      rowEl.classList.remove('no-ctrl');
      const cls = `pcheck ${row.level === 2 ? 'circle' : ''} ${done ? 'on' : ''}`;
      if (old) old.className = cls;
      else {
        const sp = document.createElement('span');
        sp.className = cls; sp.dataset.act = 'check'; sp.dataset.key = row.key;
        rowEl.insertBefore(sp, el);
      }
    }
    rowEl.classList.toggle('level-2', row.level === 2);
    rowEl.classList.toggle('level-1', row.level !== 2);
    if (caretOffset != null) setCaret(el, caretOffset);
  }

  /* v2.6.5：只重绘行外壳（勾选控件/层级类/标题类），不碰 contenteditable 内容 → 输入法不跳 */
  function rerenderRowChrome(key) {
    const row = rowByKey(key);
    const el = elByKey(key);
    if (!row || !el) return;
    const done = row.hasCheckbox && row.completed;
    el.classList.toggle('done', done);
    el.classList.toggle('heading-1', row.textType === 'heading1');
    el.classList.toggle('heading-2', row.textType === 'heading2');
    const rowEl = el.parentNode;
    const old = rowEl.querySelector('.pcheck, .pcheck-ghost');
    if (row.hasCheckbox === false) {
      if (old) old.classList.add('pcheck-hidden'); // v2.6.7：不 remove 节点，避免移动端 blur
      rowEl.classList.add('no-ctrl');
    } else {
      rowEl.classList.remove('no-ctrl');
      const cls = `pcheck ${row.level === 2 ? 'circle' : ''} ${done ? 'on' : ''}`;
      if (old) old.className = cls;
      else {
        const sp = document.createElement('span');
        sp.className = cls; sp.dataset.act = 'check'; sp.dataset.key = row.key;
        rowEl.insertBefore(sp, el);
      }
    }
    rowEl.classList.toggle('level-2', row.level === 2);
    rowEl.classList.toggle('level-1', row.level !== 2);
  }

  /* v2.7.1 task 更多菜单：⋯ 只开菜单；「删除任务」菜单项 + confirm 才删；「复制任务」向下复制 */
  let moreMenuEl = null;
  let activeTaskMenuKey = '';
  function closeTaskMoreMenu() {
    if (moreMenuEl) { moreMenuEl.remove(); moreMenuEl = null; }
    if (activeTaskMenuKey) console.log('[TaskMoreMenu] close', activeTaskMenuKey);
    activeTaskMenuKey = '';
  }
  function openTaskMoreMenu(key, anchorEl) {
    console.log('[TaskMoreMenu] open', key);
    closeTaskMoreMenu();
    activeTaskMenuKey = key;
    const m = document.createElement('div');
    m.className = 'task-more-menu';
    m.setAttribute('data-task-control', 'true');
    m.innerHTML = '<button type="button" tabindex="-1" data-mm="copy">复制任务</button><button type="button" tabindex="-1" class="danger" data-mm="del">删除任务</button>';
    document.body.appendChild(m);
    const r = anchorEl && anchorEl.getBoundingClientRect ? anchorEl.getBoundingClientRect() : null;
    const mw = m.offsetWidth || 150, mh = m.offsetHeight || 90;
    let left = r ? Math.min(r.right - mw, window.innerWidth - mw - 8) : 20;
    let top = r ? r.bottom + 6 : 20;
    if (left < 8) left = 8;
    if (top + mh > window.innerHeight - 8) top = Math.max(8, (r ? r.top : top) - mh - 6);
    m.style.left = left + 'px';
    m.style.top = top + 'px';
    moreMenuEl = m;
    m.addEventListener('pointerdown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
    m.addEventListener('mousedown', (ev) => { ev.preventDefault(); ev.stopPropagation(); });
    m.addEventListener('touchstart', (ev) => { ev.stopPropagation(); }, { passive: true });
    m.addEventListener('click', (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const btn = ev.target.closest ? ev.target.closest('[data-mm]') : null;
      const k = activeTaskMenuKey;
      if (!btn || !k) { closeTaskMoreMenu(); return; }
      const row = rowByKey(k);
      if (!row) { closeTaskMoreMenu(); return; }
      // v3.3：删除任务改为「原地二次点击确认」——原生 window.confirm 会导致键盘下滑/收键盘
      if (btn.dataset.mm === 'del' && !btn.classList.contains('confirming')) {
        btn.classList.add('confirming');
        btn.textContent = '再点一次确认删除';
        clearTimeout(m._cfmTimer);
        m._cfmTimer = setTimeout(() => closeTaskMoreMenu(), 3000);
        return; // 不关菜单、不删除；3 秒内再点一次才删
      }
      clearTimeout(m._cfmTimer);
      closeTaskMoreMenu();
      if (btn.dataset.mm === 'copy') {
        const idx = rowIdx(k);
        const copy = newRow(null, 0);
        copy.segs = JSON.parse(JSON.stringify(row.segs || []));
        copy.hasCheckbox = row.hasCheckbox !== false;
        copy.completed = false;
        copy.level = row.level === 2 ? 2 : 1;
        copy.parentId = row.parentId || '';
        copy.textType = row.textType || 'normal';
        if (row.countInProgress === false) copy.countInProgress = false;
        rows.splice(idx + 1, 0, copy);
        renderRows();
        activeRowKey = copy.key;
        sel = null;
        syncTarget();
        emit();
        const ce = elByKey(copy.key);
        if (ce) { ce.focus({ preventScroll: true }); setCaret(ce, (ce.textContent || '').length); }
        toast('已复制一条任务');
      } else {
        deleteSingleTaskPreserveKeyboardAndScroll(row); // v3.3：删整条走保键盘/保滚动通道
        toast('已删除任务');
      }
    });
  }

  /* v2.7 统一删除：先把焦点转移到相邻行（仍存在），再删当前行 → 键盘不收回、页面不跳动 */
  /* v3.2：删除整条 task —— 焦点先行转移(preventScroll) + 外科删除 + rAF 复原焦点与滚动位置，
     全程不 blur、不 scrollIntoView、不收键盘、页面不跳动 */
  /* 隐藏键盘保活输入框兜底（规范要求四.4）：删除期间焦点不落 body，避免移动端收键盘 */
  function focusKeyboardKeeper() {
    const k = document.getElementById('keyboard-keeper');
    if (!k || !k.focus) return;
    try { k.focus({ preventScroll: true }); } catch (e) { try { k.focus(); } catch (e2) { /* noop */ } }
  }
  /* v3.4 统一安全删除入口：所有"删除单条 task"路径（⋯菜单二次确认 / Backspace 分层 / 空行快捷删除 /
     heading1 无框删除整条）都必须走这里。全程：不 blur、不清 activeTaskId、不 scrollIntoView、
     不做整页回顶；焦点先行转移(preventScroll) → 外科删除 → 三重 rAF 复原滚动+焦点；
     visualViewport 明显变化（键盘开合）时不与系统滚动对抗，只做监听兜底复原。 */
  function deleteSingleTaskPreserveKeyboardAndScroll(row) {
    const sc = document.querySelector('[data-task-scroll-container="true"]');
    const sy = sc ? (sc.scrollTop || 0) : (window.scrollY || 0);
    const vvh = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
    const ae0 = document.activeElement;
    const editingInside = ae0 && ae0.closest && ae0.closest('#pe-rows');
    if (!editingInside) focusKeyboardKeeper(); // 兜底 keyboard-keeper：焦点不在编辑区时防浏览器收回 body
    deleteRowPreserveFocus(row.key);           // 焦点先行转移 → 删数据 → 删 DOM（外科式，绝不整列表重建）
    const restoreAndFocus = () => {
      const vvNow = (window.visualViewport && window.visualViewport.height) || window.innerHeight;
      const keyboardChanged = Math.abs(vvNow - vvh) > 20;
      if (sc) {
        if (sc.scrollTop !== sy) sc.scrollTop = sy;
      } else if (!keyboardChanged && (window.scrollY || 0) !== sy) {
        try { window.scrollTo(0, sy); } catch (e) { /* noop */ }
      }
      const el2 = elByKey(activeRowKey);
      const ae = document.activeElement;
      if (el2 && ae !== el2 && !(el2.contains && el2.contains(ae))) {
        try { el2.focus({ preventScroll: true }); } catch (e) { el2.focus(); }
      }
    };
    requestAnimationFrame(() => {
      restoreAndFocus();
      requestAnimationFrame(() => {
        restoreAndFocus();
        requestAnimationFrame(restoreAndFocus);
      });
    });
    if (window.visualViewport && window.visualViewport.addEventListener) {
      const vv = window.visualViewport;
      const onVV = () => { try { restoreAndFocus(); } catch (e) { /* noop */ } };
      try {
        vv.addEventListener('resize', onVV);
        setTimeout(() => { try { vv.removeEventListener('resize', onVV); } catch (e) { /* noop */ } }, 350);
      } catch (e) { /* noop */ }
    }
  }

  function deleteRowPreserveFocus(key) {
    const idx = rowIdx(key);
    if (idx < 0) return;
    let targetKey = idx > 0 ? rows[idx - 1].key : (rows[idx + 1] ? rows[idx + 1].key : '');
    let targetOff = 0;
    const curRowEl = rowsEl.querySelector(`.task-row[data-key="${key}"]`);
    if (idx > 0) {
      const pe = elByKey(targetKey);
      targetOff = pe ? (pe.textContent || '').length : rows[idx - 1].segs.map((x) => x.t).join('').length;
    }
    if (!targetKey) {
      // 没有任何相邻行：先建一条空行作为焦点承接点（DOM 级插入，不重建列表）
      const nr = newRow(null, 0);
      rows.splice(idx, 0, nr);
      targetKey = nr.key;
      const wrap = document.createElement('div');
      wrap.innerHTML = rowHtml(nr);
      const node = wrap.firstElementChild;
      if (curRowEl && curRowEl.parentNode) curRowEl.parentNode.insertBefore(node, curRowEl);
      else rowsEl.appendChild(node);
    }
    const te = elByKey(targetKey);
    if (te) { te.focus({ preventScroll: true }); setCaret(te, targetOff); } // ① 先转移焦点
    const delIdx = rowIdx(key);
    if (delIdx >= 0) rows.splice(delIdx, 1);                                  // ② 再删数据
    if (curRowEl) curRowEl.remove();                                          // ③ 再删 DOM（焦点已不在其中）
    activeRowKey = targetKey;
    sel = null;
    syncTarget();
    emit();
  }

  /* 恢复光标但不引起手机键盘跳动：已在编辑则不重复 focus */
  function restoreCaret(key, offset) {
    requestAnimationFrame(() => {
      const el2 = elByKey(key);
      if (!el2) return;
      const ae = document.activeElement;
      if (ae !== el2 && !(el2.contains && el2.contains(ae))) {
        el2.focus({ preventScroll: true });
      }
      setCaret(el2, offset);
    });
  }

  /* 受控合并：当前行文字(+富文本)追加到上一行末尾，删除当前行，光标落在上一行原文末尾 */
  function mergeIntoPrevious(row) {
    const idx = rowIdx(row.key);
    if (idx <= 0) {
      restoreCaret(row.key, 0); // 没有上一条：保留当前行，不乱合并
      return;
    }
    const prev = rows[idx - 1];
    const prevEl = elByKey(prev.key);
    const caretOff = prevEl ? (prevEl.textContent || '').length : prev.segs.map((x) => x.t).join('').length;
    prev.segs = prev.segs.concat(row.segs);
    const curRowEl = rowsEl.querySelector(`.task-row[data-key="${row.key}"]`);
    rerenderRow(prev.key, caretOff);            // 只重渲染上一行内容（焦点仍在当前行，不受影响）
    const pe2 = elByKey(prev.key);
    if (pe2) { pe2.focus({ preventScroll: true }); setCaret(pe2, caretOff); } // ① 焦点先转移
    rows.splice(idx, 1);                         // ② 再删数据
    if (curRowEl) curRowEl.remove();             // ③ 再删 DOM
    activeRowKey = prev.key;
    sel = null;
    syncTarget();
    emit();
    toast('已合并到上一条');
  }

  function setCaret(el, offset) {
    const range = document.createRange();
    const selObj = window.getSelection();
    let idx = 0;
    let placed = false;
    const walk = (node) => {
      if (placed) return;
      if (node.nodeType === Node.TEXT_NODE) {
        const len = node.textContent.length;
        if (idx + len >= offset) {
          range.setStart(node, Math.max(0, Math.min(offset - idx, len)));
          placed = true;
          return;
        }
        idx += len;
      } else {
        node.childNodes.forEach(walk);
        if (!placed && idx === offset) { range.setStart(node.parentNode || node, 0); placed = true; }
      }
    };
    walk(el);
    if (!placed) range.selectNodeContents(el), range.collapse(false);
    range.collapse(true);
    selObj.removeAllRanges();
    selObj.addRange(range);
  }

  /* ---------- 选区跟踪 ---------- */
  function readSelection() {
    const s = window.getSelection();
    if (!s || s.rangeCount === 0) return null;
    const r = s.getRangeAt(0);
    let el = null;
    if (r.startContainer.nodeType === Node.TEXT_NODE) el = r.startContainer.parentElement;
    else el = r.startContainer;
    const content = el && el.closest ? el.closest('.task-content') : null;
    if (!content || !rowsEl.contains(content)) return null;
    // 逐文本节点算字符偏移
    let idx = 0; let start = null; let end = null;
    const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) {
      const n = walker.currentNode;
      const len = n.textContent.length;
      if (n === r.startContainer) start = idx + r.startOffset;
      if (n === r.endContainer) end = idx + r.endOffset;
      idx += len;
    }
    if (start == null || end == null) return null;
    if (start > end) { const t2 = start; start = end; end = t2; }
    return { key: content.dataset.key, start, end };
  }

  function positionFloatBar() {
    const s = window.getSelection();
    if (!s || s.rangeCount === 0 || s.isCollapsed) { floatBar.classList.remove('show'); return; }
    const rect = s.getRangeAt(0).getBoundingClientRect();
    if (!rect || (!rect.width && !rect.height)) { floatBar.classList.remove('show'); return; }
    floatBar.classList.add('show');
    const x = Math.min(Math.max(rect.left + rect.width / 2, 150), window.innerWidth - 150);
    floatBar.style.left = x + 'px';
    floatBar.style.top = (rect.top + window.scrollY - 8) + 'px';
  }

  function onSelectionChange() {
    if (destroyed) return;
    const r = readSelection();
    if (r && r.start !== r.end) {
      sel = r;
      activeRowKey = r.key;
      titleFocused = false;
      positionFloatBar();
    } else {
      sel = null;
      floatBar.classList.remove('show');
      const ae = document.activeElement;
      if (ae && ae.classList && ae.classList.contains('task-content')) {
        activeRowKey = ae.dataset.key;
        titleFocused = false;
      }
    }
    syncTarget();
  }

  /* ---------- 工具动作 ---------- */
  function toast(msg) {
    const t = document.getElementById('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.remove('hide');
    clearTimeout(toast._timer);
    toast._timer = setTimeout(() => t.classList.add('hide'), 1800);
  }
  paper_toast = toast;

  function applyToSelection(mut) {
    if (!sel) return false;
    const row = rowByKey(sel.key);
    if (!row) return false;
    const arr = charsOf(row);
    for (let i = sel.start; i < sel.end && i < arr.length; i++) mut(arr[i]);
    rebuildRow(row, arr);
    rerenderRow(sel.key, sel.end);
    sel = null;
    floatBar.classList.remove('show');
    syncTarget();
    emit();
    return true;
  }

  function applyWholeRow(mut) {
    const row = rowByKey(activeRowKey);
    if (!row) return false;
    const arr = charsOf(row);
    if (!arr.length) { toast('请先输入内容，再选中修改格式'); return false; }
    arr.forEach(mut);
    rebuildRow(row, arr);
    rerenderRow(activeRowKey, null);
    emit();
    return true;
  }

  function applyTitle(mut) {
    titleSt = Object.assign({}, titleSt);
    mut(titleSt);
    titleEl.style.cssText = titleStyleCss(titleSt);
    emit();
  }

  /** 分发：选中文字 > 标题 > 当前行 */
  function dispatch(selFn, titleFn, rowFn) {
    if (sel) { selFn(); return; }
    if (titleFocused) { titleFn(); return; }
    if (activeRowKey) { rowFn(); return; }
    toast('请先选择一行内容');
  }

  function toggleField(field) {
    dispatch(
      () => {
        const row = rowByKey(sel.key);
        const arr = charsOf(row);
        let all = true;
        for (let i = sel.start; i < sel.end && i < arr.length; i++) if (!arr[i][field]) { all = false; break; }
        applyToSelection((st) => { st[field] = all ? 0 : 1; });
      },
      () => applyTitle((st) => { st[field] = st[field] ? 0 : 1; }),
      () => {
        const arr = charsOf(rowByKey(activeRowKey));
        let all = arr.length > 0;
        arr.forEach((c) => { if (!c[field]) all = false; });
        applyWholeRow((st) => { st[field] = all ? 0 : 1; });
      }
    );
  }

  function cycleU() {
    const nextOf = (cur) => UNDERLINES[(UNDERLINES.indexOf(cur || '') + 1) % UNDERLINES.length];
    dispatch(
      () => {
        const row = rowByKey(sel.key);
        const arr = charsOf(row);
        const next = nextOf(arr[sel.start] && arr[sel.start].u);
        applyToSelection((st) => { st.u = next; });
      },
      () => applyTitle((st) => { const n = nextOf(st.u); if (n) st.u = n; else delete st.u; }),
      () => {
        const arr = charsOf(rowByKey(activeRowKey));
        if (!arr.length) { toast('请先输入内容，再选中修改格式'); return; }
        const next = nextOf(arr[0].u);
        applyWholeRow((st) => { st.u = next; });
      }
    );
  }

  function setSize(size) {
    dispatch(
      () => applyToSelection((st) => { st.size = size; }),
      () => applyTitle((st) => { if (size) st.size = size; else delete st.size; }),
      () => applyWholeRow((st) => { st.size = size; })
    );
  }

  function setColor(field, v) {
    if (v && !isHex(v)) { toast('色号格式如 #7fcf91'); return; }
    dispatch(
      () => applyToSelection((st) => { if (field === 'c') st.c = st.c === v ? '' : v; else st.bg = st.bg === v ? '' : v; }),
      () => applyTitle((st) => { if (v) st[field] = v; else delete st[field]; }),
      () => applyWholeRow((st) => { if (field === 'c') st.c = st.c === v ? '' : v; else st.bg = st.bg === v ? '' : v; })
    );
  }

  function clearFormat() {
    dispatch(
      () => applyToSelection((st) => Object.assign(st, emptyStyle())),
      () => { titleSt = normalizeTitleStyle({ b: 1 }); titleEl.style.cssText = titleStyleCss(titleSt); emit(); },
      () => applyWholeRow((st) => Object.assign(st, emptyStyle()))
    );
  }

  /* ---------- 事件绑定 ---------- */
  titleEl.addEventListener('input', () => {
    titleVal = titleEl.value;
    emit();
  });
  titleEl.addEventListener('focus', () => {
    titleFocused = true;
    sel = null;
    floatBar.classList.remove('show');
    syncTarget();
  });

  rowsEl.addEventListener('input', (e) => {
    const el = e.target.closest('.task-content');
    if (!el) return;
    const row = rowByKey(el.dataset.key);
    if (!row) return;
    row.segs = parseRowEl(el);
    activeRowKey = el.dataset.key;
    titleFocused = false;
    syncTarget();
    emit();
  });
  rowsEl.addEventListener('focusin', (e) => {
    const el = e.target.closest('.task-content');
    if (!el) return;
    activeRowKey = el.dataset.key;
    titleFocused = false;
    rowsEl.querySelectorAll('.task-row').forEach((tr) => tr.classList.toggle('active', tr.dataset.key === activeRowKey));
    placeToolsAfterActive(); // v2.8：focus 只进入文字编辑状态，不自动弹编辑栏（仅 ✎ 入口可弹）
    syncTarget();
  });
  rowsEl.addEventListener('click', (e) => {
    const act = e.target.dataset && e.target.dataset.act;
    const key = e.target.dataset && e.target.dataset.key;
    if (!act || !key) return;
    const row = rowByKey(key);
    if (!row) return;
    if (act === 'tb') { // v2.8：✎ 编辑按钮 = 文字编辑栏唯一入口
      openTextToolbarForKey(key);
      return;
    }
    if (act === 'check') {
      if (!row.hasCheckbox) return;
      const elc = elByKey(key);
      const wasActive = elc && (document.activeElement === elc || (elc.contains && elc.contains(document.activeElement)));
      const off = wasActive ? caretOffset(elc) : -1;
      row.completed = !row.completed; // 仅切换完成 + 进度 + 保存，不弹编辑栏
      const touched = [key];
      const idxC = rowIdx(key);
      if (isL2Row(row)) {
        // v2.9 勾二级任务：按所属一级下全部二级的完成状态，自动更新一级 completed
        const p = refreshParentHeading1(idxC);
        if (p) touched.push(p.key);
      } else if (isCountedRow(row)) {
        // v2.9 手动勾一级：有子二级 → 级联全部子级；无子级只改自己
        const kids = childHeading2Rows(idxC);
        kids.forEach((k) => { k.completed = row.completed; touched.push(k.key); });
      }
      touched.forEach((k) => rerenderRow(k, null));
      if (wasActive && elc) { const el2 = elByKey(key); if (el2) { el2.focus({ preventScroll: true }); setCaret(el2, Math.max(0, off)); } }
      emit();
    } else if (act === 'activate') {
      activeRowKey = key;
      titleFocused = false;
      elByKey(key) && elByKey(key).focus();
      syncTarget();
    } else if (act === 'del') {
      // v2.7.1：三个点=只打开更多菜单（复制/删除）；删除必须在菜单项里并经 confirm
      openTaskMoreMenu(key, e.target);
    }
  });

  function addRowAt() {
    if (rows.length >= 50) { toast('一张纸最多 50 行'); return null; }
    const r = newRow(null, rows.length);
    rows.push(r);
    renderRows();
    activeRowKey = r.key;
    syncTarget();
    const el = elByKey(r.key);
    if (el) el.focus();
    emit();
    return r;
  }
  $('#pe-add').addEventListener('click', () => addRowAt());
  const ckbar = $('#pe-ckbar');
  if (ckbar) {
    ckbar.addEventListener('mousedown', (e) => e.preventDefault()); // 不抢 editor 焦点 → 键盘不收起
    ckbar.addEventListener('click', (e) => {
      const b = e.target.closest && e.target.closest('[data-ckbar]');
      if (!b) return;
      const level = Number(b.dataset.ckbar);
      const row = currentRow();
      if (!row) {
        // 未选中任务：直接新建对应类型任务并聚焦
        if (rows.length >= 50) { toast('一张纸最多 50 行'); return; }
        let parentId = '';
        if (level === 2) {
          for (let i = rows.length - 1; i >= 0; i--) { if ((rows[i].level || 1) === 1) { parentId = rows[i].id; break; } }
        }
        const nr = newRow({ id: uid('t'), hasCheckbox: true, completed: false, level: level, parentId: parentId, textType: 'normal' }, rows.length);
        rows.push(nr);
        renderRows();
        activeRowKey = nr.key;
        syncTarget();
        const el2 = elByKey(nr.key);
        if (el2) el2.focus({ preventScroll: true }); // v2.8：新建只聚焦可输入，不自动弹编辑栏
        emit();
        return;
      }
      toggleCheckLevel(level);
    });
  }

  /* ---------- v2.1 层级：提升为一级 / 降级为二级 ---------- */
  function promoteRow() {
    const row = rowByKey(activeRowKey);
    if (!row || titleFocused) { toast('请先选择一行内容'); return; }
    if (row.level !== 2) { toast('当前已是一级任务'); return; }
    row.level = 1;
    row.parentId = '';
    renderRows();
    syncTarget();
    emit();
    toast('已提升为一级任务（方形勾选框）');
  }

  function demoteRow() {
    const row = rowByKey(activeRowKey);
    if (!row || titleFocused) { toast('请先选择一行内容'); return; }
    if (row.level === 2) { toast('当前已是二级任务'); return; }
    const idx = rowIdx(row.key);
    let parent = null;
    for (let i = idx - 1; i >= 0; i--) {
      if ((rows[i].level || 1) === 1) { parent = rows[i]; break; }
    }
    if (!parent) { toast('上方没有可归属的一级任务'); return; }
    row.level = 2;
    row.parentId = parent.id;
    renderRows();
    syncTarget();
    emit();
    toast('已降级为二级任务（圆圈）');
  }

  /* ---------- v2.1 键盘：Enter=下方新建二级；行首 Backspace=删除勾选控件 ---------- */
  /* v2.6.3 稳定光标判断：字符 offset（兼容 caret 落在元素节点/空行/嵌套 span 的情况） */
  function caretOffset(el) {
    const s2 = window.getSelection();
    if (!s2 || !s2.rangeCount) return -1;
    const r = s2.getRangeAt(0);
    if (!r.collapsed) return -1;
    if (!el.contains(r.startContainer)) return -1;
    const pre = r.cloneRange();
    pre.selectNodeContents(el);
    pre.setEnd(r.startContainer, r.startOffset);
    return pre.toString().length;
  }
  function caretAtEnd(el) {
    const off = caretOffset(el);
    return off >= 0 && off === (el.textContent || '').length;
  }
  function caretAtStart(el) {
    return caretOffset(el) === 0;
  }

  let composing = false; // 中文输入法组合态：期间不响应删除键控控件
  rowsEl.addEventListener('compositionstart', () => { composing = true; });
  rowsEl.addEventListener('compositionend', () => { composing = false; });
  let lastDelLock = null; // keydown 与 beforeinput 双触发 80ms 锁
  function dupDeleteLocked(key) {
    const now = Date.now();
    if (lastDelLock && lastDelLock.key === key && now - lastDelLock.t < 80) return true;
    lastDelLock = { key: key, t: now };
    return false;
  }

  /* v2.6.2 行首删除键统一规则：标题行按标题语义，普通行按层级语义 */
  function deleteBackwardAtStart(row, el) {
    // v3.0/v3.2/v3.3：普通一级空行（无勾选框）→ 直接删整行（保键盘保滚动）。
    // heading1/heading2/level2 结构行以及带勾选框的空行必须走下面的分层链路：
    // 第一次删框 → 第二次 升一级(二级/heading2)或删除整条(一级/heading1)（规范十一）
    const isEmptyRow = !(row.segs.some((sg) => (sg.t || '').trim()) || String(row.plain || '').trim());
    if (isEmptyRow && row.hasCheckbox === false
      && row.textType !== 'heading1' && row.textType !== 'heading2' && row.level !== 2) {
      console.log('[TaskDeleteBackward] empty row deleted, preserve keyboard:', row.key);
      deleteSingleTaskPreserveKeyboardAndScroll(row);
      return true;
    }
    const isH1 = row.textType === 'heading1';
    const isH2 = row.textType === 'heading2';
    const hasCk = row.hasCheckbox !== false;
    const finish = () => {
      syncTarget();
      emit();
      const el2 = elByKey(row.key);
      const ae = document.activeElement;
      // 焦点仍在该行编辑区：光标本就在行首，无需任何 selection/focus 操作 → 键盘零抖动
      if (el2 && ae && (ae === el2 || (el2.contains && el2.contains(ae)))) return;
      restoreCaret(row.key, 0);
    };
    if (isH2 && hasCk) {
      row.hasCheckbox = false; row.completed = false; // textType 保持 heading2
      const prH2 = refreshParentHeading1(rowIdx(row.key));
      rerenderRowChrome(row.key);
      if (prH2) rerenderRowChrome(prH2.key);
      finish(); toast('已删除圆圈（仍是二级标题）'); return true;
    }
    // v3.2：heading2 无框再删 = 切换为 heading1（文本保留、不强制加框、计入统计、键盘不收）
    if (isH2 && !hasCk) { row.textType = 'heading1'; row.level = 1; row.parentId = ''; row.hasCheckbox = false; row.completed = false; row.countInProgress = true; rerenderRowChrome(row.key); finish(); toast('已切换为一级标题'); return true; }
    if (isH1 && hasCk) { row.hasCheckbox = false; row.completed = false; rerenderRowChrome(row.key); finish(); toast('已删除勾选框（仍是一级标题）'); return true; }
    // v3.2：heading1 无框再删 = 删除整条 task（焦点移交上一条/下一条，键盘不收，页面不跳）
    if (isH1 && !hasCk) {
      console.log('[TaskDeleteBackward] heading1 without checkbox → delete whole row:', row.key);
      deleteSingleTaskPreserveKeyboardAndScroll(row);
      return true;
    }
    if (!isH1 && !isH2) {
      if (hasCk) {
        if (row.level === 2) {
          // v3.1：二级任务删勾选控件 → 仍是二级（保留 level/parentId），父级自动回退未完成
          row.hasCheckbox = false; row.completed = false;
          const prL2b = refreshParentHeading1(rowIdx(row.key));
          rerenderRowChrome(row.key);
          if (prL2b) rerenderRowChrome(prL2b.key);
          finish(); toast('已删除圆圈（仍是二级任务）');
        }
        else { row.hasCheckbox = false; row.completed = false; row.countInProgress = false; rerenderRowChrome(row.key); finish(); toast('已删除勾选框（文字保留）'); }
        return true;
      }
      // v3.2：二级任务（无勾选框）再删 = 切换为一级（文本保留、焦点保留、键盘不收）
      if (row.level === 2) {
        row.level = 1; row.parentId = '';
        rerenderRowChrome(row.key); finish(); toast('已切换为一级任务');
        return true;
      }
      const hasText = row.segs.some((sg) => (sg.t || '').trim()) || String(row.plain || '').trim();
      if (hasText) {
        console.log('[TaskDeleteBackward] normal task has text, do not delete task:', row.key);
        return true; // 拦截：有文字的普通无框行不允许 Backspace 删整条/误合并
      }
      deleteSingleTaskPreserveKeyboardAndScroll(row);
      toast('已删除空文本行');
      return true;
    }
    return false;
  }

  function handleDeleteBackward(el, source) {
    const row = rowByKey(el.dataset.key);
    if (!row) return false;
    if (composing) return false; // 输入法组合中不误触
    const off = caretOffset(el);
    if (off !== 0) return false;
    console.log('[TaskDeleteBackward]', source, row.key, 'textType:', row.textType, 'level:', row.level, 'hasCheckbox:', row.hasCheckbox);
    if (dupDeleteLocked(row.key)) return true; // 另一通道 80ms 内已处理
    return deleteBackwardAtStart(row, el);
  }
  rowsEl.addEventListener('beforeinput', (e) => {
    if (!e.inputType || e.inputType !== 'deleteContentBackward') return;
    const el = e.target && e.target.closest ? e.target.closest('.task-content') : null;
    if (!el) return;
    if (handleDeleteBackward(el, 'beforeinput')) e.preventDefault();
  });

  rowsEl.addEventListener('keydown', (e) => {
    const el = e.target.closest && e.target.closest('.task-content');
    if (!el) return;
    const key = el.dataset.key;
    const row = rowByKey(key);
    if (!row) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      row.segs = parseRowEl(el); // 先固化当前行输入
      if (rows.length >= 50) { toast('一张纸最多 50 行'); return; }
      const atEnd = caretAtEnd(el);
      let nr;
      if (row.textType === 'heading1' && atEnd) {
        // 一级标题末尾换行 → 新建二级标题
        nr = newRow({ id: uid('t'), hasCheckbox: row.hasCheckbox !== false, completed: false, level: 2, parentId: row.id, textType: 'heading2', countInProgress: false }, rows.length);
      } else if (row.textType === 'heading2' && atEnd) {
        // 二级标题末尾换行 → 再建一个二级标题
        nr = newRow({ id: uid('t'), hasCheckbox: row.hasCheckbox !== false, completed: false, level: 2, parentId: row.parentId || '', textType: 'heading2', countInProgress: false }, rows.length);
      } else {
        let parentId = '';
        if (row.level === 2) {
          parentId = row.parentId || '';
          if (!parentId) {
            const idx = rowIdx(key);
            for (let i = idx - 1; i >= 0; i--) {
              if ((rows[i].level || 1) === 1) { parentId = rows[i].id; break; }
            }
          }
        } else {
          parentId = row.id;
        }
        nr = newRow(parentId
          ? { id: uid('t'), hasCheckbox: true, level: 2, parentId }
          : { id: uid('t'), hasCheckbox: true, level: 1 }, rows.length);
      }
      rows.splice(rowIdx(key) + 1, 0, nr);
      activeRowKey = nr.key;
      sel = null;
      renderRows();
      syncTarget();
      emit();
      const nEl = elByKey(nr.key);
      if (nEl) nEl.focus();
    } else if (e.key === 'Backspace') {
      if (handleDeleteBackward(el, 'keydown')) e.preventDefault();
    } else if (e.key === 'Delete') {
      // 选中行内文字时按 Delete：只删该行的勾选控件，不删文字
      const s2 = window.getSelection();
      if (s2 && !s2.isCollapsed && row.hasCheckbox !== false) {
        e.preventDefault();
        row.hasCheckbox = false;
        row.completed = false;
        rerenderRow(key, null);
        syncTarget();
        emit();
        toast(row.level === 2 ? '已删除圆圈（文字保留）' : '已删除勾选框（文字保留）');
      }
    }
  });

  // 一级按钮 → 展开/收起对应二级面板
  function togglePan(id) {
    console.log('[Toolbar] clicked panel:', id);
    const target = mount.querySelector('#pe-pan-' + id);
    const isOpen = target && !target.hidden;
    mount.querySelectorAll('.tool-pan').forEach((p) => { p.hidden = true; });
    mount.querySelectorAll('.tool-btn.l1').forEach((b) => b.classList.remove('on'));
    if (!isOpen && target) {
      target.hidden = false;
      const btn = mount.querySelector(`.tool-btn.l1[data-pan="${id}"]`);
      if (btn) btn.classList.add('on');
    }
  }

  /* ---- v2.6 标题类型 / 勾选控件开关（作用于当前行或选区所在行，操作后编辑栏保持打开） ---- */
  function currentRow() {
    if (sel) return rowByKey(sel.key);
    if (activeRowKey && !titleFocused) return rowByKey(activeRowKey);
    return null;
  }
  function applyTextType(tt) {
    const row = currentRow();
    if (!row) { toast('请先点一条任务再设置标题层级'); return; }
    row.textType = tt;
    // v2.8：一级标题计入任务总数；二级标题永不计入（统计端以 textType 为准，这里保持数据自洽）
    row.countInProgress = tt === 'heading2' ? false : (tt === 'heading1' ? true : undefined);
    if (tt === 'heading1') {
      // 一级标题完成状态由其下属二级联动：先按当前子级重算
      const idx = rowIdx(row.key);
      const kids = childHeading2Rows(idx);
      if (kids.length) row.completed = kids.every((k) => k.completed);
    } else if (tt === 'heading2') {
      // 变为二级后，回头刷新原所属一级标题的完成状态
      refreshParentHeading1(rowIdx(row.key));
    }
    rerenderRowChrome(row.key); // 不碰输入区 DOM → 键盘不跳
    rows.forEach((r2) => { if (r2 !== row) rerenderRowChrome(r2.key); }); // 联动刷新受影响的勾选显示（chrome-only 不重建输入区）
    syncTarget();
    emit();
  }
  /* v2.9 任务量口径：二级任务(level2/heading2)不计入，一级任务计入；
        一级下属二级 = 其后连续的二级任务（直到下一个计入统计的一级任务为止） */
  function isL2Row(r) { return !!r && (r.level === 2 || r.textType === 'heading2'); }
  function isCountedRow(r) {
    if (!r) return false;
    if (r.textType === 'heading2') return false;
    if (r.level === 2) return false;
    if (r.textType === 'heading1') return r.hasCheckbox !== false || r.countInProgress === true; // v3.2
    if (r.hasCheckbox === false) return false;
    return r.countInProgress !== false;
  }
  function childHeading2Rows(idx1) {
    const out = [];
    for (let j = idx1 + 1; j < rows.length; j++) {
      if (isCountedRow(rows[j])) break;
      if (isL2Row(rows[j])) out.push(rows[j]);
    }
    return out;
  }
  function parentHeading1Idx(idx) {
    for (let j = idx - 1; j >= 0; j--) { if (isCountedRow(rows[j])) return j; }
    return -1;
  }
  function refreshParentHeading1(idx) {
    const pIdx = parentHeading1Idx(idx);
    if (pIdx < 0) return null;
    const p = rows[pIdx];
    const kids = childHeading2Rows(pIdx);
    p.completed = kids.length > 0 && kids.every((k) => k.hasCheckbox !== false && !!k.completed);
    return p;
  }
  function toggleCheckLevel(level) {
    const row = currentRow();
    if (!row) { toast('请先点一条任务再操作勾选控件'); return; }
    const isHead = row.textType === 'heading1' || row.textType === 'heading2';
    if (level === 1) {
      if (row.level === 1 && row.hasCheckbox !== false) {
        row.hasCheckbox = false; row.completed = false; row.parentId = '';
      } else {
        row.hasCheckbox = true; row.completed = false; row.level = 1; row.parentId = '';
        row.countInProgress = isHead ? false : undefined;
      }
    } else {
      if (row.level === 2 && row.hasCheckbox !== false) {
        // v3.1：只删勾选控件——保留二级缩进 / parentId / textType，不回退成一级或 normal
        row.hasCheckbox = false; row.completed = false;
        const prL2 = refreshParentHeading1(rowIdx(row.key)); // 无勾选控件的二级视为未完成 → 父级自动回退
        rerenderRowChrome(row.key);
        if (prL2) rerenderRowChrome(prL2.key);
        syncTarget();
        emit();
        return;
      } else {
        row.hasCheckbox = true; row.completed = false; row.level = 2;
        if (!row.parentId) {
          const idx = rowIdx(row.key);
          for (let i = idx - 1; i >= 0; i--) { if ((rows[i].level || 1) === 1) { row.parentId = rows[i].id; break; } }
        }
        row.countInProgress = isHead ? false : undefined;
      }
    }
    rerenderRowChrome(row.key); // 不重建输入区 → 输入法保持打开
    syncTarget();
    emit();
  }

  // 工具面板 + 浮动条的事件委托（data-pan / data-fmt / data-size / data-c / data-bg / data-clear / data-tt / data-ck）
  function onToolClick(e) {
    const d = e.target.dataset;
    if (!d) return;
    if (d.ttb) {
      // v2.8：一级/二级按钮永远作用于整条 task（不看选区）；再次点击同类型 → 还原普通文字
      const row0 = currentRow();
      if (row0 && row0.textType === d.ttb) applyTextType('normal');
      else applyTextType(d.ttb);
      e.preventDefault();
      return;
    }
    if (d.tt) { applyTextType(d.tt); e.preventDefault(); return; }
    if (d.ck) { toggleCheckLevel(Number(d.ck)); e.preventDefault(); return; }
    if (d.pan) { togglePan(d.pan); e.preventDefault(); return; }
    if (d.fmt === 'b') toggleField('b');
    else if (d.fmt === 'i') toggleField('i');
    else if (d.fmt === 's') toggleField('s');
    else if (d.fmt === 'u') cycleU();
    else if (d.size !== undefined && d.size !== '') setSize(Number(d.size));
    else if (d.c !== undefined) setColor('c', d.c);
    else if (d.bg !== undefined) setColor('bg', d.bg);
    else if (d.clear) clearFormat();
    else return;
    e.preventDefault();
  }
  $('#pe-tools').addEventListener('click', onToolClick);

  const hexc = $('#pe-hexc');
  const hexbg = $('#pe-hexbg');
  const commitHex = (input, field) => () => {
    const v = input.value.trim();
    if (!v) return;
    setColor(field, v);
    input.value = '';
  };
  hexc.addEventListener('change', commitHex(hexc, 'c'));
  hexc.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitHex(hexc, 'c')(); hexc.blur(); } });
  hexbg.addEventListener('change', commitHex(hexbg, 'bg'));
  hexbg.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commitHex(hexbg, 'bg')(); hexbg.blur(); } });

  $('#pe-clear').addEventListener('click', clearFormat);

  /* ---- v2.6.6 内部控件防抢焦点（移动端输入法不跳的关键）：
        勾选框/工具栏/控制区/底部设置区在 pointerdown 阶段 preventDefault，
        焦点始终留在 contenteditable 上；select/input/textarea 除外 ---- */
  const KEEP_FOCUS_SEL = '#pe-tools, #pe-ckbar, .pcheck, .task-tb, .task-more-menu, .todo-bottom-actions, .tool-pan, .tool-l1, .tool-close';
  const onKeepFocusPD = (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('select, input, textarea')) return;
    if (t.closest(KEEP_FOCUS_SEL)) e.preventDefault();
  };
  document.addEventListener('pointerdown', onKeepFocusPD, true);
  /* v2.6.8：iOS/部分安卓只在 touchstart preventDefault 才能保住 contenteditable 焦点；
     取消 touchstart 后浏览器不再发 click → 在 touchend 手动补一次合成 click，动作不丢 */
  let touchCtlTarget = null;
  const onKeepTouchStart = (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('select, input, textarea')) return;
    if (!t.closest(KEEP_FOCUS_SEL)) return;
    e.preventDefault();
    touchCtlTarget = t;
  };
  const onKeepTouchEnd = () => {
    if (!touchCtlTarget) return;
    const t = touchCtlTarget;
    touchCtlTarget = null;
    t.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }));
  };
  const onKeepTouchCancel = () => { touchCtlTarget = null; };
  document.addEventListener('touchstart', onKeepTouchStart, { capture: true, passive: false });
  document.addEventListener('touchend', onKeepTouchEnd, { capture: true });
  document.addEventListener('touchcancel', onKeepTouchCancel, { capture: true });

  /* ---- v2.4 工具卡自动显隐：点进 task 出现，失焦 180ms 后收起 ---- */
  let hideTimer = 0;
  // 编辑栏放到当前正在编辑的 task 正下方（不悬浮遮挡）
  function placeToolsAfterActive() {
    const t = $('#pe-tools');
    if (!t) return;
    const row = rowsEl.querySelector('.task-row.active') || rowsEl.querySelector('.task-row:last-child');
    if (row && row.nextElementSibling !== t) row.insertAdjacentElement('afterend', t);
  }
  function showTools() {
    clearTimeout(hideTimer);
    const t = $('#pe-tools');
    if (t && !readonly) {
      placeToolsAfterActive();
      t.classList.remove('is-hidden');
    }
  }
  function scheduleHideTools() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      const t = $('#pe-tools');
      if (t) t.classList.add('is-hidden');
    }, 180);
  }
  function openTextToolbarForKey(key) {
    if (!key) return;
    console.log('[ToolbarOpen]', key);
    activeRowKey = key;
    titleFocused = false;
    rowsEl.querySelectorAll('.task-row').forEach((tr) => tr.classList.toggle('active', tr.dataset.key === key));
    placeToolsAfterActive();
    showTools();
    syncTarget();
  }
  // v2.8：点 task 文本 = 只进入文字编辑状态（设 active + 键盘可输入），绝不自动弹编辑栏
  ['pointerdown', 'touchstart', 'click'].forEach((evName) => {
    mount.addEventListener(evName, (e) => {
      const t = e.target;
      if (!t || !t.closest) return;
      if (t.closest('.pcheck')) return;
      const content = t.closest('.task-content');
      if (content && content.dataset.key) setActiveTaskOnly(content.dataset.key);
    }, { passive: true });
  });
  function setActiveTaskOnly(key) {
    if (!key) return;
    activeRowKey = key;
    titleFocused = false;
    rowsEl.querySelectorAll('.task-row').forEach((tr) => tr.classList.toggle('active', tr.dataset.key === key));
    syncTarget();
  }
  // v2.4.1：blur 不再自动收起（选色号/字号会触发 blur，导致编辑栏闪退）
  // 收起只由：关闭按钮 / 点击编辑栏与任务区之外的空白 / 页面切换（编辑器销毁）触发
  function hideToolsNow() {
    clearTimeout(hideTimer);
    const t = $('#pe-tools');
    if (t) t.classList.add('is-hidden');
    mount.querySelectorAll('.tool-pan').forEach((p) => { p.hidden = true; });
    mount.querySelectorAll('.tool-btn.l1').forEach((b) => b.classList.remove('on'));
  }
  const onClose = () => hideToolsNow();
  const closeBtn = $('#pe-close');
  if (closeBtn) closeBtn.addEventListener('click', onClose);
  // 点工具栏内部不丢焦点/选区，也不触发外部关闭
  const toolsEl = $('#pe-tools');
  if (toolsEl) {
    toolsEl.addEventListener('mousedown', (e) => e.preventDefault());
    toolsEl.addEventListener('pointerdown', (e) => e.stopPropagation());
    toolsEl.addEventListener('click', (e) => e.stopPropagation());
  }
  const onDocPointerDown = (e) => {
    const t = e.target;
    if (!t || !t.closest) return;
    if (moreMenuEl && !t.closest('.task-more-menu')) closeTaskMoreMenu(); // 点菜单外任意处=关菜单
    // v2.7：只有点「真·空白」（编辑器/工具栏/勾选控制区/添加按钮/行内/底部操作之外）才收起
    if (t.closest('#pe-tools, #pe-rows, #pe-title, #pe-ckbar, #pe-add, .task-row, .task-content, .task-del, .task-tb, .pcheck, .tool-pan, .tool-l1, .tool-close, .task-more-menu, .todo-bottom-actions')) return;
    hideToolsNow(); // blur/收键盘交给浏览器默认行为，不额外 blur()
  };
  document.addEventListener('pointerdown', onDocPointerDown);

  document.addEventListener('selectionchange', onSelectionChange);

  renderRows();
  syncTarget();

  /* ---------- 对外 ---------- */
  return {
    getPayload,
    setPaperAppearance(paperClass) {
      const paper = $('#pe-paper');
      paper.className = 'paper ' + (paperClass || '');
    },
    togglePan,
    addRow: addRowAt,
    destroy() {
      destroyed = true;
      document.removeEventListener('selectionchange', onSelectionChange);
      document.removeEventListener('pointerdown', onDocPointerDown);
      closeTaskMoreMenu();
      document.removeEventListener('pointerdown', onKeepFocusPD, true);
      document.removeEventListener('touchstart', onKeepTouchStart, { capture: true });
      document.removeEventListener('touchend', onKeepTouchEnd, { capture: true });
      document.removeEventListener('touchcancel', onKeepTouchCancel, { capture: true });
      mount.innerHTML = '';
    }
  };
}

let paper_toast = null; // 供内部引用占位（无副作用）
