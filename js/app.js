/* 升级助手 —— 本地实现
 * 读取游戏导出的玩家 JSON，列出正在进行的升级与完成时刻。
 * 数据只存在本机浏览器里，不联网，不上传。
 */
(function () {
  'use strict';

  var STORE_KEY = 'coc_local_accounts_v1';

  var CATEGORIES = [
    { key: 'buildings',      label: '建筑',        icon: '🏰', kind: 'build' },
    { key: 'heroes',         label: '英雄',        icon: '🦸', kind: 'build' },
    { key: 'traps',          label: '陷阱',        icon: '💣', kind: 'build' },
    { key: 'guardians',      label: '守卫',        icon: '🛡️', kind: 'build' },
    { key: 'units',          label: '兵种',        icon: '⚔️', kind: 'lab' },
    { key: 'spells',         label: '法术',        icon: '✨', kind: 'lab' },
    { key: 'siege_machines', label: '攻城机器',    icon: '🚚', kind: 'lab' },
    { key: 'pets',           label: '战宠',        icon: '🐾', kind: 'pet' },
    { key: 'buildings2',     label: '夜世界建筑',  icon: '🌙', kind: 'night' },
    { key: 'heroes2',        label: '夜世界英雄',  icon: '🌙', kind: 'night' },
    { key: 'units2',         label: '夜世界兵种',  icon: '🌙', kind: 'night' },
    { key: 'traps2',         label: '夜世界陷阱',  icon: '🌙', kind: 'night' }
  ];

  /* 按升级途径分组：同一个工人或实验室带的项目放在一起 */
  var GROUPS = [
    { label: '建筑工人', keys: ['buildings', 'heroes', 'traps', 'guardians'], slots: 'builders' },
    { label: '实验室', keys: ['units', 'spells', 'siege_machines'], slots: 1 },
    { label: '战宠小屋', keys: ['pets'], slots: 1 },
    { label: '建筑大师', keys: ['buildings2', 'heroes2', 'traps2'], slots: 3 },
    { label: '星空实验室', keys: ['units2'], slots: 1 }
  ];

  var state = { accounts: {}, order: [], current: null };
  var tickTimer = null;

  /* ---------- DOM ---------- */

  var el = {
    tabs: document.getElementById('tabs'),
    empty: document.getElementById('empty'),
    board: document.getElementById('board'),
    bottombar: document.getElementById('bottombar'),
    modal: document.getElementById('modal'),
    input: document.getElementById('json-input'),
    file: document.getElementById('file-input'),
    msg: document.getElementById('msg')
  };

  /* ---------- 存储 ---------- */

  function load() {
    try {
      var raw = localStorage.getItem(STORE_KEY);
      if (!raw) return;
      var saved = JSON.parse(raw);
      if (saved && saved.accounts) {
        state.accounts = saved.accounts;
        state.order = saved.order || Object.keys(saved.accounts);
        state.current = saved.current || null;
        if (!state.current || !state.accounts[state.current]) {
          state.current = state.order.length ? state.order[0] : null;
        }
      }
    } catch (e) {
      console.warn('读取本地数据失败', e);
    }
  }

  function save() {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(state));
    } catch (e) {
      console.warn('保存失败', e);
    }
  }

  function current() {
    return state.current ? state.accounts[state.current] : null;
  }

  /* ---------- 数据解析 ---------- */

  function nameOf(id) {
    var table = window.ITEM_NAMES || {};
    var hit = table[String(id)];
    return hit || ('未知(' + id + ')');
  }

  function num(v) {
    var n = Number(v);
    return isFinite(n) ? n : 0;
  }

  /* 剩余时间(秒) 依据加速状态压缩后的完成时刻 */
  function finishAt(item, data) {
    var ts = num(data.timestamp) || Math.floor(Date.now() / 1000);
    var end = ts + item.timer;
    var boosts = data.boosts || {};
    var helpers = Array.isArray(data.helpers) ? data.helpers : [];

    // 助手：每点减少若干秒，减少量覆盖全程时改为按倍速压缩
    if (item.helperTimer > 0) {
      var ids = item.kind === 'lab'
        ? [93000001, 124000001]
        : [93000000, 124000000];
      var helper = null;
      for (var i = 0; i < helpers.length; i++) {
        if (ids.indexOf(num(helpers[i].data)) >= 0) { helper = helpers[i]; break; }
      }
      if (helper) {
        var lvl = num(helper.lvl);
        var cut = item.helperTimer * lvl;
        if (cut >= item.timer) {
          end = ts + Math.ceil(item.timer / (lvl + 1));
        } else {
          end = end - cut;
        }
      }
    }

    // 药水：剩余量 b 秒。b 秒内可削减 b*削减比，剩余不足 b*阈值时按倍速压缩
    function shrink(m, b, cutMul, thrMul, speed) {
      var remain = m - ts;
      if (remain <= 0) return m;
      if (remain <= b * thrMul) return ts + Math.ceil(remain / speed);
      return Math.max(ts, m - Math.round(b * cutMul));
    }
    function boost(name) { return num(boosts[name]); }

    var v;
    if (item.kind === 'build') {
      v = boost('builder_boost');
      if (v > 0) end = shrink(end, v, 9, 10, 10);
      v = boost('builder_consumable');
      if (v > 0) end = shrink(end, v, 1, 2, 2);
    } else if (item.kind === 'lab' || item.kind === 'pet') {
      v = boost('lab_boost');
      if (v > 0) end = shrink(end, v, 23, 24, 24);
      v = boost('lab_consumable');
      if (v > 0) end = shrink(end, v, 3, 4, 4);
    } else if (item.kind === 'night') {
      v = boost('clocktower_boost');
      if (v > 0) end = shrink(end, v, 9, 10, 10);
    }

    return isFinite(end) ? end : ts + item.timer;
  }

  /* ---------- 导入 ---------- */

  function parseImport(text, persist) {
    var data;
    try {
      data = JSON.parse(text);
    } catch (e) {
      throw new Error('这段内容不是合法的 JSON');
    }
    if (!data || typeof data !== 'object') throw new Error('数据为空');

    // 本应用「备份数据」导出的整包文件，直接还原
    if (data.accounts && typeof data.accounts === 'object') {
      var keys = Object.keys(data.accounts);
      if (!keys.length) throw new Error('备份文件里没有账号');
      var order = Array.isArray(data.order) ? data.order.filter(function (k) {
        return data.accounts[k];
      }) : [];
      keys.forEach(function (k) { if (order.indexOf(k) < 0) order.push(k); });
      state.accounts = data.accounts;
      state.order = order;
      state.current = data.accounts[data.current] ? data.current : order[0];
      if (persist !== false) save();
      return state.accounts[state.current];
    }

    var tag = data.tag || data.playerTag || data.player_tag;
    if (!tag) throw new Error('找不到玩家标签，可能不是玩家数据');
    tag = String(tag).toUpperCase();

    var ts = num(data.timestamp);
    if (!ts) throw new Error('缺少导出时间戳，无法计算完成时刻');

    var record = {
      tag: tag,
      name: data.name || data.playerName || '',
      data: data,
      importedAt: Date.now()
    };
    record.items = collectWithData(data);

    state.accounts[tag] = record;
    if (state.order.indexOf(tag) < 0) state.order.push(tag);
    state.current = tag;
    if (persist !== false) save();
    return record;
  }

  function collectWithData(data) {
    var items = [];
    CATEGORIES.forEach(function (cat) {
      var list = data[cat.key];
      if (!Array.isArray(list)) return;
      list.forEach(function (raw) {
        if (num(raw.data) === 1000097 && Array.isArray(raw.types)) {
          raw.types.forEach(function (type) {
            (type.modules || []).forEach(function (mod) {
              if (!(num(mod.timer) > 0)) return;
              var it = {
                key: cat.key, label: cat.label, icon: cat.icon, kind: cat.kind,
                id: num(mod.data), lvl: num(mod.lvl), timer: num(mod.timer),
                helperTimer: num(mod.helper_timer) || num(raw.helper_timer),
                helperOn: mod.helper_recurrent === true || raw.helper_recurrent === true,
                name: nameOf(num(mod.data)) + ' 精制'
              };
              it.finish = finishAt(it, data);
              it.helperEnd = it.helperTimer > 0 ? Math.min(num(data.timestamp) + it.helperTimer, it.finish) : (it.helperOn ? it.finish : 0);
              items.push(it);
            });
          });
          return;
        }
        if (num(raw.timer) > 0) {
          var it = {
            key: cat.key, label: cat.label, icon: cat.icon, kind: cat.kind,
            id: num(raw.data), lvl: num(raw.lvl), timer: num(raw.timer),
            helperTimer: num(raw.helper_timer), name: nameOf(num(raw.data)),
            helperOn: raw.helper_recurrent === true
          };
          it.finish = finishAt(it, data);
          it.helperEnd = it.helperTimer > 0 ? Math.min(num(data.timestamp) + it.helperTimer, it.finish) : (it.helperOn ? it.finish : 0);
          items.push(it);
        }
      });
    });
    items.sort(function (a, b) { return a.finish - b.finish; });
    return items;
  }

  /* ---------- 时间格式 ---------- */

  function remainingText(sec) {
    if (sec <= 0) return '已完成';
    var d = Math.floor(sec / 86400);
    var h = Math.floor((sec % 86400) / 3600);
    var m = Math.floor((sec % 3600) / 60);
    var s = Math.floor(sec % 60);
    if (d > 0) return d + '天 ' + h + '时';
    if (h > 0) return h + '时 ' + m + '分';
    if (m > 0) return m + '分 ' + s + '秒';
    return s + '秒';
  }

  function whenText(ts) {
    var d = new Date(ts * 1000);
    var now = new Date();
    var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    var hm = pad(d.getHours()) + ':' + pad(d.getMinutes());
    var sameDay = d.toDateString() === now.toDateString();
    var tomorrow = new Date(now.getTime() + 86400000);
    if (sameDay) return '今天 ' + hm;
    if (d.toDateString() === tomorrow.toDateString()) return '明天 ' + hm;
    return (d.getMonth() + 1) + '月' + d.getDate() + '日 ' + hm;
  }

  function clockText(ts) {
    var d = new Date(ts * 1000);
    var pad = function (n) { return n < 10 ? '0' + n : '' + n; };
    return pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  /* ---------- 渲染 ---------- */

  function render() {
    var acct = current();
    if (!acct) {
      el.empty.hidden = false;
      el.board.innerHTML = '';
      el.bottombar.hidden = true;
      el.tabs.innerHTML = '';
      return;
    }
    el.empty.hidden = true;
    el.bottombar.hidden = false;

    renderTabs();
    renderBoard(acct);
    startTick();
    syncPush(false);
  }

  function renderTabs() {
    if (state.order.length <= 1) {
      el.tabs.innerHTML = '';
      return;
    }
    el.tabs.innerHTML = state.order.map(function (tag) {
      var on = tag === state.current ? ' active' : '';
      return '<button class="tab' + on + '" data-tag="' + tag + '">' + tag + '</button>';
    }).join('');
  }

  /* 药水与加速道具的剩余时间。boosts 里存的是导出那一刻的剩余秒数，
     所以要减去从导出到现在过去的时间 */
  var BOOST_NAMES = [
    ['builder_boost', '建筑工人药水'],
    ['builder_consumable', '工人大餐'],
    ['lab_boost', '研究药水'],
    ['lab_consumable', '研究浓汤'],
    ['pet_boost', '宠物药水'],
    ['clocktower_boost', '时光钟楼']
  ];

  function boostText(sec) {
    if (sec >= 86400) {
      var d = Math.floor(sec / 86400);
      var h = Math.floor((sec % 86400) / 3600);
      return d + '天' + (h ? ' ' + h + '时' : '');
    }
    if (sec >= 3600) {
      var hh = Math.floor(sec / 3600);
      var mm = Math.floor((sec % 3600) / 60);
      return hh + '时' + (mm ? ' ' + mm + '分' : '');
    }
    return Math.max(1, Math.floor(sec / 60)) + '分钟';
  }

  function boostRow(acct, now) {
    var data = acct.data || {};
    var b = data.boosts || {};
    var ts = num(data.timestamp) || now;
    var parts = [];
    BOOST_NAMES.forEach(function (p) {
      var left = num(b[p[0]]) - (now - ts);
      if (left > 60) {
        parts.push('<span class="boost"><i>' + p[1] + '</i>' + boostText(left) + '</span>');
      }
    });
    if (!parts.length) return '';
    return '<div class="boosts">' + parts.join('') + '</div>';
  }

  var HELPER_NAMES = {
    93000000: '工人助手',
    93000001: '实验室助手',
    93000002: '炼金术师',
    93000003: '探矿者'
  };

  /* 帮手小屋里每个助手的冷却状态 */
  function helperRow(acct, now) {
    var data = acct.data || {};
    var list = Array.isArray(data.helpers) ? data.helpers : [];
    var ts = num(data.timestamp) || now;
    var parts = [];
    list.forEach(function (h) {
      var id = num(h.data);
      var name = HELPER_NAMES[id];
      if (!name) return;
      var cd = num(h.helper_cooldown) - (now - ts);
      var cls = cd > 0 ? ' helper-cooling' : '';
      parts.push('<span class="helper-chip' + cls + '">' +
        '<img src="img/' + id + '.webp" alt="" onerror="this.style.display=\'none\'">' +
        '<i>' + name + '</i><b data-cool="' + (cd > 0 ? (ts + num(h.helper_cooldown)) : 0) + '">' +
        (cd > 0 ? '冷却中 ' + boostText(cd) : '可用') + '</b></span>');
    });
    if (!parts.length) return '';
    return '<div class="helpers">' + parts.join('') + '</div>';
  }

  function renderBoard(acct) {
    var now = Math.floor(Date.now() / 1000);
    var items = acct.items || [];
    var live = items.filter(function (i) { return i.finish > now - 60; });

    var first = live.length ? live[0].finish : 0;

    var html = '';
    html += '<div class="panel">' +
      '<div class="panel-head"><span class="panel-tag">' + acct.tag + '</span>' +
      (acct.name ? '<span class="panel-name">' + escapeHtml(acct.name) + '</span>' : '') +
      '</div>' +
      '<div class="stats">' +
      '<div class="stat hi"><div class="k">进行中</div><div class="v">' + live.length + '</div></div>' +
      '<div class="stat"><div class="k">最近完成</div><div class="v">' + (first ? clockText(first) : '—') + '</div></div>' +
      '<div class="stat"><div class="k">数据导出</div><div class="v">' + clockText(num(acct.data.timestamp)) + '</div></div>' +
      '</div>' +
      '<div class="meta">当前 <b>' + whenText(now) + '</b></div>' +
      boostRow(acct, now) +
      helperRow(acct, now) +
      '</div>';

    var buckets = {};
    GROUPS.forEach(function (g) { buckets[g.label] = []; });
    live.forEach(function (i) {
      GROUPS.forEach(function (g) {
        if (g.keys.indexOf(i.key) >= 0) buckets[g.label].push(i);
      });
    });

    // 主世界工人数 = 工人小屋数；夜世界小博控制室升到 5 级后主世界多一个
    var builderSlots = 0;
    (acct.data.buildings || []).forEach(function (b) {
      if (num(b.data) === 1000015) builderSlots += num(b.cnt) || 1;
    });
    (acct.data.buildings2 || []).forEach(function (b) {
      if (num(b.data) === 1000065 && num(b.lvl) >= 5) builderSlots += 1;
    });


    var n = 0;
    GROUPS.forEach(function (g) {
      var list = buckets[g.label];
      n += 1;
      var count;
      if (g.slots === 'builders' && builderSlots > 0) {
        count = list.length + ' / ' + Math.max(builderSlots, 1);
      } else if (typeof g.slots === 'number') {
        count = list.length + ' / ' + g.slots;
      } else if (g.slots === 'dynamic') {
        count = list.length ? list.length + ' / ' + list.length : '—';
      } else {
        count = list.length ? list.length + ' 项' : '—';
      }
      html += '<div class="group' + (list.length ? '' : ' group-empty') + '">' +
        '<div class="ghead">' +
        '<span class="idx">' + (n < 10 ? '0' + n : n) + '</span>' +
        '<span>' + g.label + '</span>' +
        '<span class="n">' + count + '</span></div>';
      if (list.length) {
        list.forEach(function (i) { html += cardHtml(i, now); });
      } else {
        html += '<div class="gempty">没有在升级的项</div>';
      }
      html += '</div>';
    });

    if (!live.length) {
      html += '<div class="empty"><div class="empty-icon">✅</div><p class="empty-title">没有进行中的升级</p>' +
        '<p class="hint">重新导出一次数据再导入</p></div>';
    }

    el.board.innerHTML = html;
    bindIcons();
  }

  // 图标缺失时退回分类符号
  function bindIcons() {
    var imgs = el.board.querySelectorAll('.card-img');
    for (var i = 0; i < imgs.length; i++) {
      (function (img) {
        function fallback() {
          img.parentNode.classList.add('no-img');
          img.remove();
        }
        if (img.complete && img.naturalWidth === 0) fallback();
        else img.addEventListener('error', fallback);
      })(imgs[i]);
    }
  }

  /* 倒计时颜色分档：1 小时内红、1-6 小时黄、6-24 小时蓝、更久黑 */
  function toneOf(sec) {
    if (sec <= 0) return 't0';
    if (sec <= 3600) return 't1';
    if (sec <= 21600) return 't2';
    if (sec <= 86400) return 't3';
    return 't4';
  }

  function cardHtml(item, now) {
    var remain = item.finish - now;
    var cls = 'card';
    if (remain <= 0) cls += ' done';
    else if (remain <= 600) cls += ' soon';
    var lvl = item.lvl ? ('Lv.' + item.lvl + ' <span class="arrow">→</span> Lv.' + (item.lvl + 1)) : '';
    var helperMark = '';
    if (item.helperOn || item.helperTimer > 0) {
      var hid = item.kind === 'lab' ? '93000001' : '93000000';
      var hname = HELPER_NAMES[hid] || '助手';
      helperMark = '<div class="card-helper" data-helper="' + item.helperEnd + '">' +
        '<img src="img/' + hid + '.webp" alt="">' +
        '<em>' + hname + '</em>' +
        '<span class="state">' + (item.helperTimer > 0 ? boostText(item.helperTimer) : '加速中') + '</span></div>';
    }
    return '<div class="' + cls + '">' +
      '<div class="card-icon"><img class="card-img" src="img/' + item.id + '.webp" alt="">' +
      '<span class="card-emoji">' + item.icon + '</span></div>' +
      '<div class="card-main"><div class="card-name">' + escapeHtml(item.name) + '</div>' +
      (lvl ? '<div class="card-lvl">' + lvl + '</div>' : '') + '</div>' +
      '<div class="card-time">' + helperMark +
      '<div class="card-remain ' + toneOf(remain) + '" data-finish="' + item.finish + '">' +
      remainingText(remain) + '</div><div class="card-when">' + whenText(item.finish) + '</div></div>' +
      '</div>';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* 每秒刷新剩余时间，不重排列表 */
  function startTick() {
    if (tickTimer) return;
    tickTimer = setInterval(function () {
      var now = Math.floor(Date.now() / 1000);
      var nodes = el.board.querySelectorAll('[data-finish]');
      for (var i = 0; i < nodes.length; i++) {
        var rem = num(nodes[i].getAttribute('data-finish')) - now;
        nodes[i].textContent = remainingText(rem);
        nodes[i].className = 'card-remain ' + toneOf(rem);
      }
      var hs = el.board.querySelectorAll('[data-helper]');
      for (var j = 0; j < hs.length; j++) {
        var left = num(hs[j].getAttribute('data-helper')) - now;
        var sp = hs[j].querySelector('span');
        if (sp) sp.textContent = left > 0 ? boostText(left) : '已结束';
      }
      var cs = el.board.querySelectorAll('[data-cool]');
      for (var k = 0; k < cs.length; k++) {
        var cd = num(cs[k].getAttribute('data-cool')) - now;
        cs[k].textContent = cd > 0 ? '冷却中 ' + boostText(cd) : '可用';
        var chip = cs[k].parentNode;
        if (chip) chip.className = 'helper-chip' + (cd > 0 ? ' helper-cooling' : '');
      }
    }, 1000);
  }

  function download(filename, text, mime) {
    var blob = new Blob([text], { type: mime || 'text/plain;charset=utf-8' });
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(function () {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 1000);
  }

  /* ---------- 事件 ---------- */

  function openModal() {
    el.msg.textContent = '';
    el.msg.className = 'msg';
    el.modal.hidden = false;
    if (!window.matchMedia('(pointer: coarse)').matches) {
      setTimeout(function () { el.input.focus(); }, 60);
    }
  }

  function closeModal() {
    el.modal.hidden = true;
  }

  function doImport(text) {
    var rec;
    try {
      rec = parseImport(text);
    } catch (e) {
      el.msg.textContent = e.message;
      el.msg.className = 'msg';
      return;
    }
    closeModal();
    el.input.value = '';
    render();
    afterImport(rec);
  }

  /* 导入完立刻同步一次，并明确告诉用户传上去了没有 */
  function afterImport(rec) {
    if (!rec) return;
    var n = (rec.items || []).length;
    if (!pushUrl()) {
      toast('已导入 ' + n + ' 项', 3000);
      return;
    }
    toast('正在同步 ' + n + ' 项…', 2500);
    uploadAccount(rec);
    syncPush(true).then(function (r) {
      if (r && r.ok) toast('已同步 ' + n + ' 项', 3000);
      else toast('同步失败：' + ((r && r.msg) || '点铃铛重试'), 6000);
    });
  }

  document.getElementById('btn-import').addEventListener('click', openModal);
  document.getElementById('btn-import-2').addEventListener('click', openModal);
  document.getElementById('modal-close').addEventListener('click', closeModal);
  document.getElementById('btn-parse').addEventListener('click', function () {
    doImport(el.input.value);
  });

  function showMsg(text) {
    el.msg.textContent = text;
    el.msg.className = 'msg';
  }

  document.getElementById('btn-clip').addEventListener('click', function () {
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      showMsg('这个浏览器不给读剪贴板，手动粘贴吧');
      el.input.focus();
      return;
    }
    navigator.clipboard.readText().then(function (text) {
      if (!text || !text.trim()) {
        showMsg('剪贴板是空的');
        return;
      }
      el.input.value = text;
      doImport(text);
    }).catch(function () {
      showMsg('没读到剪贴板。系统问「允许粘贴」时要点是，或者直接长按输入框粘贴');
      el.input.focus();
    });
  });

  el.file.addEventListener('change', function () {
    var f = el.file.files && el.file.files[0];
    if (!f) return;
    var reader = new FileReader();
    reader.onload = function () { doImport(String(reader.result)); };
    reader.readAsText(f, 'utf-8');
    el.file.value = '';
  });

  el.tabs.addEventListener('click', function (e) {
    var btn = e.target.closest('.tab');
    if (!btn) return;
    state.current = btn.getAttribute('data-tag');
    save();
    render();
  });

  document.getElementById('btn-import-3').addEventListener('click', function () {
    openModal();
  });

  document.getElementById('btn-backup').addEventListener('click', function () {
    download('升级助手备份-' + Math.floor(Date.now() / 1000) + '.json',
      JSON.stringify(state, null, 2), 'application/json');
  });

  /* ---------- 推送设置 ---------- */

  var pushModal = document.getElementById('push-modal');

  function openPushModal() {
    if (!pushModal) return;
    pushModal.hidden = false;
    var box = document.getElementById('push-state');
    box.textContent = '正在读取订阅…';
    currentSub().then(function (sub) {
      box.textContent = sub
        ? '已订阅 · 通道尾号 ' + String(sub.endpoint).slice(-10)
        : '当前没有订阅。点「重建订阅」开启提醒。';
    });
  }

  function closePushModal() { if (pushModal) pushModal.hidden = true; }

  /* 逐个判空：页面和脚本版本不一致时，不能让一个缺失的元素打断后面所有绑定 */
  function on(id, fn) {
    var n = document.getElementById(id);
    if (n) n.addEventListener('click', fn);
  }

  on('btn-push', openPushModal);
  on('push-close', closePushModal);
  if (pushModal) {
    pushModal.addEventListener('click', function (e) {
      if (e.target === pushModal) closePushModal();
    });
  }

  on('push-sync', function () {
    closePushModal();
    toast('正在同步…');
    var ep = null;
    currentSub().then(function (sub) {
      if (!sub) throw new Error('没有订阅，请点重建订阅');
      ep = sub.endpoint;
      lastSync = Date.now();
      return api('/sub', { subscription: sub.toJSON(), items: pushItems() });
    }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '同步失败');
      toast('已同步 ' + (res.count || 0) + ' 项，正在发测试通知…');
      return api('/test', { endpoint: ep });
    }).then(function () {
      toast('测试通知已发出，看锁屏。', 6000);
    }).catch(function (err) {
      toast('失败：' + (err && err.message ? err.message : '未知原因'), 8000);
    });
  });

  /* 必须从这次点击的同步栈里发起，权限弹窗才认 */
  on('push-rebuild', function () {
    closePushModal();
    enablePush();
  });

  el.modal.addEventListener('click', function (e) {
    if (e.target === el.modal) closeModal();
  });

  /* ---------- 示例数据（仅预览，不写入本地） ---------- */

  function loadDemo() {
    var now = Math.floor(Date.now() / 1000);
    var sample = {
      tag: '#DEMO0JQ0',
      name: '示例账号',
      timestamp: now,
      buildings: [
        { data: 1000008, lvl: 11, timer: 1273 },
        { data: 1000014, lvl: 11, timer: 11447 },
        { data: 1000007, lvl: 12, timer: 11489 },
        { data: 1000027, lvl: 6, timer: 12651 },
        { data: 1000009, lvl: 15, timer: 33272 },
        { data: 1000068, lvl: 6, timer: 79047 }
      ],
      heroes: [{ data: 28000002, lvl: 18, timer: 12000 }],
      units: [{ data: 4000004, lvl: 6, timer: 6400 }],
      spells: [],
      pets: [{ data: 73000000, lvl: 3, timer: 8800 }],
      traps: [],
      boosts: {},
      helpers: []
    };
    parseImport(JSON.stringify(sample), false);
  }

  /* ---------- 主题 ---------- */

  function applyTheme(mode) {
    document.documentElement.setAttribute('data-theme', mode);
    var btn = document.getElementById('btn-theme');
    btn.setAttribute('data-mode', mode);
    btn.textContent = '';
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', mode === 'dark' ? '#141619' : '#f4f4f5');
  }

  applyTheme(document.documentElement.getAttribute('data-theme') || 'light');

  document.getElementById('btn-theme').addEventListener('click', function () {
    var next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    try { localStorage.setItem('coc_theme', next); } catch (e) {}
  });

  /* ---------- 推送提醒 ---------- */

  var VAPID_PUBLIC = 'BNrhP8Q3U6bft3Hed1Ipi2HoQ8Uu4v0nj81oxo8SNUJbNp_RlKcNMP0jUwSKuHlZ0ArqdAyJJ_SHdjXtvVGn3O0';
  var PUSH_URL_DEFAULT = 'https://coc-notify-push.dosomethingforme.workers.dev';
  var PUSH_URL_KEY = 'coc_push_url';
  var lastSync = 0;

  function pushUrl() {
    try { return localStorage.getItem(PUSH_URL_KEY) || PUSH_URL_DEFAULT; } catch (e) { return PUSH_URL_DEFAULT; }
  }

  function b64uToU8(s) {
    s = s.replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    var out = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  }

  var toastTimer = null;

  function toast(msg, ms) {
    var box = document.getElementById('toast');
    if (!box) { alert(msg); return; }
    var el = document.createElement('div');
    el.className = 'toast-item';
    el.textContent = msg;
    box.appendChild(el);
    while (box.children.length > 4) box.removeChild(box.firstChild);
    setTimeout(function () {
      el.classList.add('out');
      setTimeout(function () {
        if (el.parentNode) el.parentNode.removeChild(el);
      }, 260);
    }, ms || 3200);
  }

  function setBell(on) {
    var btn = document.getElementById('btn-bell');
    if (!btn) return;
    btn.setAttribute('data-on', on ? '1' : '0');
    btn.title = on ? '提醒已开启' : '开启提醒';
    btn.setAttribute('aria-label', btn.title);
  }

  function pushItems() {
    var acct = current();
    if (!acct || !acct.items) return [];
    var now = Math.floor(Date.now() / 1000);
    return acct.items.filter(function (it) {
      return it.finish > now;
    }).map(function (it) {
      return {
        id: acct.tag + '-' + it.key,
        title: it.name + ' 已完成',
        body: 'Lv.' + it.lvl + ' → Lv.' + (it.lvl + 1),
        at: it.finish
      };
    });
  }

  function request(path, payload) {
    var url = pushUrl();
    if (!url) return Promise.reject(new Error('还没有配置推送地址'));
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, 15000);
    var opt = { signal: ctrl ? ctrl.signal : undefined };
    if (payload === undefined) {
      opt.method = 'GET';
    } else {
      opt.method = 'POST';
      opt.headers = { 'Content-Type': 'application/json' };
      opt.body = JSON.stringify(payload);
    }
    return fetch(url + path, opt).then(function (res) {
      clearTimeout(timer);
      return res.json();
    }).catch(function (err) {
      clearTimeout(timer);
      if (err && err.name === 'AbortError') throw new Error('连接超时');
      if (err instanceof TypeError) throw new Error('连不上服务器');
      throw err;
    });
  }

  /* workers.dev 在国内时通时不通，失败之后隔一会儿再试两次 */
  function api(path, payload, left) {
    var retries = left === undefined ? 2 : left;
    return request(path, payload).catch(function (e) {
      if (retries <= 0) throw e;
      return new Promise(function (r) { setTimeout(r, 1300); }).then(function () {
        return api(path, payload, retries - 1);
      });
    });
  }

  /* 按玩家标签在云端存一份，另一个设备按同一标签取回 */
  function uploadAccount(rec) {
    if (!rec || !rec.tag || !pushUrl()) return Promise.resolve({ ok: false, msg: '没有推送地址' });
    return api('/acct', { tag: rec.tag, data: rec.data, items: rec.items })
      .then(function (r) { return { ok: !(r && r.ok === false) }; })
      .catch(function (e) { return { ok: false, msg: e.message }; });
  }

  function fetchAccount(tagStr) {
    if (!tagStr || !pushUrl()) return Promise.resolve(null);
    return api('/acct?tag=' + encodeURIComponent(tagStr.toUpperCase()), undefined)
      .then(function (r) { return (r && r.ok) ? r : null; })
      .catch(function () { return null; });
  }

  /* 打开页面时把本地每个账号跟云端对一次，云端更新就整体覆盖 */
  function pullAccounts() {
    var tags = (state.order || []).slice();
    if (!tags.length) return Promise.resolve(0);
    var newer = 0;
    return tags.reduce(function (chain, tag) {
      return chain.then(function () {
        return fetchAccount(tag).then(function (r) {
          if (!r || !r.data) return;
          var local = state.accounts[tag];
          var localAt = local && local.importedAt ? (local.importedAt < 1e12 ? local.importedAt * 1000 : local.importedAt) : 0;
          if (r.updated && r.updated <= localAt) return;
          state.accounts[tag] = {
            tag: tag,
            name: (local && local.name) || '',
            data: r.data,
            importedAt: r.updated || Date.now(),
            items: Array.isArray(r.items) ? r.items : collectWithData(r.data)
          };
          newer += 1;
        });
      });
    }, Promise.resolve()).then(function () {
      if (newer > 0) { save(); render(); }
      return newer;
    });
  }

  /* 等 Service Worker 真正激活再取订阅，页面刚打开时 getRegistration 常常是空的 */
  function currentSub() {
    if (!('serviceWorker' in navigator)) return Promise.resolve(null);
    return navigator.serviceWorker.ready.then(function (reg) {
      return reg.pushManager.getSubscription();
    }).catch(function () { return null; });
  }

  /* 同步时连订阅的密钥一起上传：设备重装后 endpoint 变了而 KV 里还留着旧密钥，
     服务器按旧密钥加密，手机解不开，通知会被系统直接丢掉 */
  function syncPush(force) {
    if (!pushUrl()) return Promise.resolve({ ok: false, msg: '还没有配置推送地址' });
    if (!force && Date.now() - lastSync < 60000) {
      return Promise.resolve({ ok: true, skipped: true, n: 0 });
    }
    /* 先跟云端对一次：云端更新就用云端的，否则把本地的推上去 */
    var acct = state.accounts[state.current];
    var pre = Promise.resolve({ pulled: false });
    if (acct && acct.data && acct.tag) {
      var localAt = acct.importedAt ? (acct.importedAt < 1e12 ? acct.importedAt * 1000 : acct.importedAt) : 0;
      pre = fetchAccount(acct.tag).then(function (r) {
        if (r && r.data && r.updated && r.updated > localAt) {
          state.accounts[acct.tag] = {
            tag: acct.tag,
            name: acct.name || '',
            data: r.data,
            importedAt: r.updated,
            items: Array.isArray(r.items) ? r.items : collectWithData(r.data)
          };
          save();
          render();
          return { pulled: true };
        }
        return uploadAccount(acct).then(function (u) {
          /* 上传成功就把本地时间对齐到这一刻，下次比较不会把自己当成云端的新数据 */
          if (u && u.ok) { acct.importedAt = Date.now(); save(); }
          return u;
        });
      });
    }
    return pre.then(function (res) {
      return currentSub().then(function (sub) {
        if (!sub) return { ok: false, msg: '这台设备还没有订阅' };
        lastSync = Date.now();
        var items = pushItems();
        return api('/sub', { subscription: sub.toJSON(), items: items }).then(function (resp) {
          return {
            ok: !(resp && resp.ok === false),
            n: items.length,
            pulled: !!(res && res.pulled)
          };
        });
      });
    }).catch(function (e) {
      return { ok: false, msg: (e && e.message) || '同步失败' };
    });
  }

  function enablePush() {
    if (!('serviceWorker' in navigator) || !window.PushManager) {
      toast('这个浏览器不支持推送。iPhone 上要先添加到主屏幕，再从主屏幕图标打开。', 6000);
      return;
    }
    var subRef = null;
    toast('正在申请通知权限…');
    /* 必须在点击的同步调用栈里申请权限，iOS 只认这一次手势 */
    Notification.requestPermission().then(function (perm) {
      toast('权限状态：' + perm);
      if (perm !== 'granted') throw new Error('没有拿到通知权限，去 设置 → 通知 里打开');
      return navigator.serviceWorker.register('sw.js');
    }).then(function (reg) {
      /* 旧的订阅可能是设备端已经作废的僵尸对象，先退订再重建 */
      return reg.pushManager.getSubscription().then(function (sub) {
        if (!sub) return null;
        return sub.unsubscribe().catch(function () {}).then(function () { return null; });
      }).then(function () {
        return reg.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: b64uToU8(VAPID_PUBLIC)
        });
      });
    }).then(function (sub) {
      subRef = sub;
      toast('已拿到订阅，正在上传…');
      return api('/sub', { subscription: sub.toJSON(), items: pushItems() });
    }).then(function (res) {
      if (!res || !res.ok) throw new Error((res && res.error) || '服务端没有接受订阅');
      setBell(true);
      return api('/test', { endpoint: subRef.endpoint });
    }).then(function () {
      toast('提醒已开启。刚发了一条测试通知，退出去看锁屏。', 6000);
    }).catch(function (err) {
      toast('开启失败：' + (err && err.message ? err.message : '未知原因'), 8000);
    });
  }

  /* 长按铃铛：显示本机订阅密钥前 8 位，用于和服务端记录比对 */
  function showSubKeys() {
    currentSub().then(function (sub) {
      if (!sub) { toast('本机没有订阅', 8000); return; }
      var j = sub.toJSON();
      toast('P ' + String(j.keys.p256dh).slice(0, 8) + ' / A ' + String(j.keys.auth).slice(0, 8), 20000);
    });
  }

  var bellTimer = null;
  var bellLong = false;
  var bellBtn = document.getElementById('btn-bell');
  ['touchstart', 'mousedown'].forEach(function (ev) {
    bellBtn.addEventListener(ev, function () {
      bellLong = false;
      bellTimer = setTimeout(function () {
        bellTimer = null;
        bellLong = true;
        showSubKeys();
      }, 700);
    });
  });
  ['touchend', 'touchcancel', 'mouseup', 'mouseleave'].forEach(function (ev) {
    bellBtn.addEventListener(ev, function () {
      if (bellTimer) { clearTimeout(bellTimer); bellTimer = null; }
    });
  });

  var lastBellClick = 0;

  bellBtn.addEventListener('click', function () {
    if (bellLong) { bellLong = false; return; }
    /* 双击：在这一次手势里重建订阅。系统端把旧订阅删了、页面这边还拿着它时，
       只有退订重订才能拿到一条真正有效的通道。权限请求必须紧贴这次点击。 */
    var now = Date.now();
    if (now - lastBellClick < 900) {
      lastBellClick = 0;
      toast('正在重建订阅…', 4000);
      enablePush();
      return;
    }
    lastBellClick = now;
    var btn = document.getElementById('btn-bell');
    if (btn.getAttribute('data-on') === '1') {
      toast('正在同步…');
      currentSub().then(function (sub) {
        if (!sub) throw new Error('没有找到订阅，请双击铃铛重建');
        lastSync = Date.now();
        return api('/sub', { subscription: sub.toJSON(), items: pushItems() }).then(function (res) {
          if (!res || !res.ok) throw new Error((res && res.error) || '同步失败');
          toast('已同步 ' + (res.count || 0) + ' 项，正在发一条测试通知…');
          return api('/test', { endpoint: sub.endpoint });
        });
      }).then(function () {
        toast('同步完成，测试通知已发出，看锁屏。', 6000);
      }).catch(function (err) {
        toast('失败：' + (err && err.message ? err.message : '未知原因'), 8000);
      });
      return;
    }
    enablePush();
  });

  if ('serviceWorker' in navigator) {
    currentSub().then(function (sub) {
      if (!sub || !pushUrl()) return;
      setBell(true);
      syncPush(false);
    }).catch(function () {});
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible') syncPush(false);
    });
  }

  function checkPushLog() {
    if (!('caches' in window)) return;
    caches.open('coc-push-log').then(function (c) {
      return c.match('/__log');
    }).then(function (r) {
      return r ? r.json() : [];
    }).then(function (arr) {
      if (!Array.isArray(arr) || !arr.length) return;
      var last = arr[0];
      var d = new Date(last.at);
      var hh = ('0' + d.getHours()).slice(-2);
      var mm = ('0' + d.getMinutes()).slice(-2);
      toast('收件记录 ' + arr.length + ' 条 · 最近 ' + hh + ':' + mm + ' · ' + (last.title || '无标题'), 9000);
    }).catch(function () {});
  }

  /* ---------- 启动 ---------- */

  load();
  if (/(^|[?&])demo=1/.test(location.search)) loadDemo();
  render();
  setTimeout(checkPushLog, 2500);
  /* 拉云端：同一玩家标签在另一台设备导入过，这里自动跟上 */
  setTimeout(function () {
    pullAccounts().then(function (n) {
      if (n > 0) toast('已从云端更新 ' + n + ' 个账号', 3500);
    });
  }, 1200);
})();
