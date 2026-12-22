(function(){
  var DATA = window.XIMO_MAP || { stations: [], questions: {} };
  var PHASES = [
    { tag: 'PHASE 1', name: '起步', c: '#a85638', ids: [1, 2] },
    { tag: 'PHASE 2', name: '排程與分工', c: '#2e5a6e', ids: [3, 4, 5, 6] },
    { tag: 'PHASE 3', name: '成本與核銷', c: '#9a7b2d', ids: [7, 8, 9] },
    { tag: 'PHASE 4', name: '進度與風控', c: '#2f5d3a', ids: [10, 11, 12] }
  ];
  var XS = [150, 450, 750, 1050], YS = [130, 340, 550];
  var role = 'PM';
  var cur = 0;
  var step = 0;
  var returnTo = '';
  var returnPage = '';

  function $(s) { return document.querySelector(s); }
  function stationById(id) {
    return DATA.stations.find(function(s) { return s.id === id; });
  }
  function phaseOf(id) {
    return PHASES.find(function(p) { return p.ids.indexOf(id) >= 0; });
  }
  function pos(i) {
    var row = Math.floor(i / 4), k = i % 4, col = row % 2 ? 3 - k : k;
    return { x: XS[col], y: YS[row] };
  }
  function normalizeRole(raw) {
    var r = String(raw || '').trim();
    if (r === '管理员') return '管理員';
    if (r === '会计') return '會計';
    if (r === '设计师') return '設計師';
    if (r === '设计主管') return '設計主管';
    return r || 'PM';
  }
  function mapRole() {
    if (role === '會計') return 'PM';
    if (role === '管理員' || role === '設計師' || role === '設計主管' || role === 'PM') return role;
    return 'PM';
  }
  function skipsMap() {
    var r = mapRole();
    return r === '設計師' || r === '設計主管';
  }
  function visibleStations() {
    var r = mapRole();
    return DATA.stations.filter(function(st) {
      return (st.roles || []).indexOf(role) >= 0 || (st.roles || []).indexOf(r) >= 0;
    });
  }
  function visibleSteps(id) {
    var st = stationById(id);
    var list = (st && st.steps) || [];
    var r = mapRole();
    if (id === 1 && r !== '管理員') list = list.filter(function(s) { return !s.admin; });
    if (id === 5) {
      if (r === 'PM') list = list.filter(function(s) { return s.role === 'PM'; });
      else if (r === '設計師') list = list.filter(function(s) { return s.role === '設計師'; });
      else if (r === '設計主管') list = list.filter(function(s) { return s.role === '主管'; });
    }
    return list;
  }
  function nextVisibleStation(id) {
    var list = visibleStations();
    for (var i = 0; i < list.length; i++) {
      if (list[i].id > id) return list[i];
    }
    return null;
  }
  function readRole() {
    try {
      var stored = localStorage.getItem('ximo-manual-role') || '';
      if (stored) return normalizeRole(stored);
    } catch (e) {}
    try {
      var auth = JSON.parse(sessionStorage.getItem('ximo-auth-cache-v1') || 'null');
      if (auth && auth.role) return normalizeRole(auth.role);
    } catch (e2) {}
    return 'PM';
  }
  function escapeHtml(s) {
    return String(s || '').replace(/[&<>"']/g, function(ch) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch];
    });
  }
  function buildMap() {
    var shown = visibleStations();
    var shownIds = {};
    shown.forEach(function(st) { shownIds[st.id] = true; });
    var road = 'M150,130 L1050,130 C1190,130 1190,340 1050,340 L150,340 C10,340 10,550 150,550 L1050,550';
    var zones = PHASES.map(function(p) {
      var ids = p.ids.filter(function(id) { return shownIds[id]; });
      if (!ids.length) return '';
      var a = pos(ids[0] - 1), b = pos(ids[ids.length - 1] - 1);
      var row = Math.floor((ids[0] - 1) / 4);
      var mx = ids[0] === 3 ? 900 : (a.x + b.x) / 2;
      return '<span class="zone" style="background:' + p.c + ';left:' + (mx / 12) + '%;top:' + ((YS[row] - 108) / 6.6) + '%">' + p.tag + ' ' + p.name + '</span>';
    }).join('');
    var phase2 = PHASES[1].ids.filter(function(id) { return shownIds[id] && id >= 5; });
    var extra = phase2.length ? '<span class="zone" style="background:' + PHASES[1].c + ';left:' + (900 / 12) + '%;top:' + ((YS[1] - 108) / 6.6) + '%">' + PHASES[1].tag + ' ' + PHASES[1].name + '</span>' : '';
    var flags = '<span class="flag" style="left:' + (150 / 12) + '%;top:' + (34 / 6.6) + '%">START</span><span class="flag" style="left:' + (1140 / 12) + '%;top:' + (550 / 6.6) + '%">END</span>';
    var nodes = shown.map(function(st) {
      var p = pos(st.id - 1), ph = phaseOf(st.id);
      return '<button type="button" class="stn" data-id="' + st.id + '" style="--c:' + ph.c + ';left:' + (p.x / 12) + '%;top:' + (p.y / 6.6) + '%"' + (st.id === cur ? ' aria-current="true"' : '') + '>'
        + '<span class="dot">' + st.id + '</span><span class="txt"><b>' + st.name + '</b><small>' + st.subtitle + '</small></span></button>';
    }).join('');
    $('#map').innerHTML = '<svg viewBox="0 0 1200 660" preserveAspectRatio="none" aria-hidden="true"><path class="road-b" d="' + road + '"/><path class="road-l" d="' + road + '"/></svg>' + zones + extra + flags + nodes;
    $('#legend').innerHTML = PHASES.map(function(p) {
      return '<span><i style="background:' + p.c + '"></i>' + p.name + '</span>';
    }).join('');
  }
  function showMap() {
    var mapBlock = $('#map-block');
    var hero = $('.hero');
    if (mapBlock) mapBlock.hidden = skipsMap();
    if (hero) hero.hidden = skipsMap();
    if (!skipsMap()) buildMap();
  }
  function renderStep() {
    var list = visibleSteps(cur);
    var panel = $('#panel');
    var st = stationById(cur);
    var next = nextVisibleStation(cur);
    var stepsEl = $('#steps');
    if (stepsEl) stepsEl.hidden = !cur;
    $('#t-num').textContent = cur ? String(cur).padStart(2, '0') : '';
    $('#t-title').textContent = st ? st.name : '';
    if (!list.length) {
      $('#t-cnt').textContent = '';
      panel.innerHTML = '<div class="panel-body"><div class="step-n">第 ' + cur + ' 站</div><h3>' + escapeHtml(st ? st.name : '') + '</h3></div>';
      return;
    }
    var s = list[step];
    var last = step === list.length - 1;
    $('#t-cnt').textContent = (step + 1) + ' / ' + list.length;
    var img = $('#shotimg');
    img.src = s.image;
    img.alt = s.title;
    if (s.portrait) {
      img.style.width = 'auto';
      img.style.height = 'min(78vh,760px)';
      img.style.maxWidth = '100%';
      img.style.margin = '0 auto';
      img.style.objectFit = 'contain';
    } else {
      img.style.width = '100%';
      img.style.height = '';
      img.style.maxWidth = '';
      img.style.margin = '';
      img.style.objectFit = '';
    }
    var body = escapeHtml(s.text).replace(/。(?=[^\n])/g, '。<br>').replace(/\n/g, '<br>');
    panel.innerHTML = '<div class="panel-body">'
      + '<div class="prog" aria-hidden="true">' + list.map(function(_, i) { return '<i class="' + (i < step ? 'done' : i === step ? 'cur' : '') + '"></i>'; }).join('') + '</div>'
      + '<div class="step-n">第 ' + (step + 1) + ' 步 / 共 ' + list.length + ' 步</div>'
      + '<h3>' + escapeHtml(s.title).replace(/｜/g, '｜<wbr>') + '</h3>'
      + '<p>' + body + '</p>'
      + (next && !last ? '<div class="next-st">下一站：' + escapeHtml(next.name) + '</div>' : '')
      + (returnTo ? '<button class="btn" id="return-page" type="button">← 返回此頁面（' + escapeHtml(returnTo) + '）</button>' : '')
      + '</div>'
      + '<div class="nav"><button class="btn" id="prev"' + (step === 0 ? ' disabled' : '') + '>上一步</button>'
      + '<button class="btn pri" id="next">' + (last ? (next ? '完成，下一站' : '完成') : '下一步 →') + '</button></div>';
  }
  function go(d) {
    var list = visibleSteps(cur);
    if (!list.length) return;
    if (d > 0 && step === list.length - 1) {
      var next = nextVisibleStation(cur);
      if (next) openStation(next.id, 0, false);
      return;
    }
    step = Math.max(0, Math.min(list.length - 1, step + d));
    renderStep();
  }
  function openStation(id, startStep, scroll) {
    var r = mapRole();
    if ((r === '設計師' || r === '設計主管') && id !== 5) id = 5;
    if (!stationById(id) || visibleStations().every(function(st) { return st.id !== id; })) {
      var first = visibleStations()[0];
      id = first ? first.id : 5;
    }
    cur = id;
    var list = visibleSteps(cur);
    step = Math.max(0, Math.min(Math.max(list.length - 1, 0), startStep || 0));
    showMap();
    renderStep();
    if (scroll) {
      var stepsEl = $('#steps');
      if (stepsEl) stepsEl.scrollIntoView({ behavior: 'auto', block: 'start' });
    }
  }
  function openOriginalStep(stationId, originalStep) {
    var st = stationById(stationId);
    var all = (st && st.steps) || [];
    var target = all[originalStep - 1];
    var list = visibleSteps(stationId);
    var idx = 0;
    if (target) {
      idx = list.findIndex(function(s) { return s.title === target.title && s.image === target.image; });
      if (idx < 0) idx = 0;
    }
    openStation(stationId, idx, true);
  }
  function goBackToPage() {
    var pageId = returnPage;
    var name = returnTo;
    returnTo = '';
    returnPage = '';
    if (window.parent && window.parent !== window) {
      window.parent.postMessage({ type: 'ximo-map-return', pageId: pageId, pageName: name }, '*');
      return;
    }
    if (pageId) location.href = '/?manualReturn=' + encodeURIComponent(pageId);
    else location.href = '/';
  }
  function applyQuery() {
    var q = new URLSearchParams(location.search);
    var station = parseInt(q.get('station') || '', 10);
    var originalStep = parseInt(q.get('step') || '', 10);
    returnTo = q.get('from') || '';
    returnPage = q.get('page') || '';
    showMap();
    if (station) {
      openOriginalStep(station, originalStep || 1);
      return;
    }
    if (skipsMap()) {
      openStation(5, 0, false);
      return;
    }
    cur = 0;
    step = 0;
    var stepsEl = $('#steps');
    if (stepsEl) stepsEl.hidden = true;
  }

  window.ximoMapSetRole = function(nextRole) {
    role = normalizeRole(nextRole);
    applyQuery();
  };

  document.addEventListener('click', function(e) {
    var t = e.target.closest('button');
    if (!t) return;
    if (t.dataset.id) {
      returnTo = '';
      returnPage = '';
      openStation(+t.dataset.id, 0, true);
      return;
    }
    if (t.id === 'next') go(1);
    if (t.id === 'prev') go(-1);
    if (t.id === 'return-page') goBackToPage();
  });
  document.addEventListener('keydown', function(e) {
    if (!$('#steps') || $('#steps').hidden) return;
    if (e.key === 'ArrowRight') go(1);
    if (e.key === 'ArrowLeft') go(-1);
  });
  window.addEventListener('message', function(e) {
    if (!e.data || e.data.type !== 'ximo-map-role') return;
    role = normalizeRole(e.data.role);
    applyQuery();
  });

  role = readRole();
  applyQuery();
  if (window.parent && window.parent !== window) {
    window.parent.postMessage({ type: 'ximo-map-ready' }, '*');
  }
})();
