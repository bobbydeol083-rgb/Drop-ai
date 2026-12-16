/* Drop AI - CEP panel action center.
 *
 * Handles: Quick Actions buttons, Library Assets browser (file-synced from
 * the launcher), and B-roll auto-detection (file-based request/response
 * with the launcher's Node side).
 *
 * Asset sync: launcher writes <dataDir>/panel/panel-assets.json (local
 * reference assets) and <dataDir>/panel/panel-library.json (backend catalog
 * presets + installed presets) whenever assets change. The Library overlay
 * shows both under [Library | Assets] tabs.
 * B-roll: panel writes <dataDir>/panel/broll-request.json,
 * launcher runs shot detection and writes <dataDir>/panel/broll-result.json.
 * The panel polls for the result.
 *
 * Quick Actions (silence / transcribe / captions / references / style) use
 * the same file-based bridge via panelBridge(): the launcher's
 * watchPanelRequests() (packages/launcher/panel-sync.js) computes each
 * request with ffmpeg/Whisper/HyperFrames and writes <kind>-result.json.
 * Reframe and the ExtendScript half of silence/style/captions run directly
 * through the __dropai helpers in jsx/premiere-lib.jsx.
 */
(function () {
  'use strict';

  var csInterface = new CSInterface();
  var panelDir = null; // resolved via ExtendScript (app data dir)
  var brollPollTimer = null;
  var assetFetchPollTimer = null;

  function $(id) { return document.getElementById(id); }

  function log(msg, cls) {
    if (typeof window.__dropaiLog === 'function') { window.__dropaiLog(msg, cls); return; }
    var el = $('log'); if (!el) return;
    var line = document.createElement('div');
    line.innerHTML = '<span class="t">[' + new Date().toLocaleTimeString() + ']</span> ' +
      '<span class="' + (cls || '') + '"></span>';
    line.lastChild.textContent = msg;
    el.appendChild(line);
    el.scrollTop = el.scrollHeight;
  }

  // Resolve the panel sync dir via ExtendScript (Folder.userData).
  function getPanelDir(cb) {
    if (panelDir) { cb(panelDir); return; }
    csInterface.evalScript(
      'JSON.stringify({dir: Folder.userData.fsName})',
      function (res) {
        try {
          var parsed = JSON.parse(res);
          // Drop AI data dir: %APPDATA%/DropAI, panel sync subfolder
          var base = parsed.dir.replace(/\\/g, '/');
          // Folder.userData = C:/Users/x/AppData/Roaming -> DropAI/panel
          panelDir = base + '/DropAI/panel';
          cb(panelDir);
        } catch (e) { log('Could not resolve data dir: ' + e, 'err'); }
      }
    );
  }

  function readJsonFile(filePath, cb) {
    var jsx =
      'try { var f = new File(' + JSON.stringify(filePath) + ');' +
      ' if (!f.exists) { JSON.stringify({__missing:true}); }' +
      ' else { f.open("r"); var t = f.read(); f.close(); t; }' +
      '} catch(e) { JSON.stringify({__error:String(e)}); }';
    csInterface.evalScript(jsx, function (res) {
      try {
        if (!res || res === 'undefined') { cb(null); return; }
        var parsed = JSON.parse(res);
        if (parsed && (parsed.__missing || parsed.__error)) { cb(null); return; }
        cb(typeof parsed === 'string' ? JSON.parse(parsed) : parsed);
      } catch (e) { cb(null); }
    });
  }

  function writeJsonFile(filePath, obj, cb) {
    var jsx =
      'try { var f = new File(' + JSON.stringify(filePath) + ');' +
      ' var parent = f.parent; if (!parent.exists) parent.create();' +
      ' f.open("w"); f.write(' + JSON.stringify(JSON.stringify(obj)) + '); f.close();' +
      ' JSON.stringify({ok:true}); } catch(e) { JSON.stringify({__error:String(e)}); }';
    csInterface.evalScript(jsx, function (res) { if (cb) cb(res); });
  }

  // ---- Library view ----
  // Clicking the Library card opens a full-panel view with asset CARDS:
  // GIF preview, name, category, and a one-click Place (local assets) or
  // Install (backend catalog entries) button with progress feedback.
  // Pure view-model logic (filtering, categories, button states) lives in
  // js/library-view-model.js so it stays unit-testable; this file only
  // touches the DOM.
  //
  // Two tabs, two files:
  //   Library -> panel-library.json (backend catalog presets + installed presets)
  //   Assets  -> panel-assets.json  (local reference / reverse-engineered assets)
  var panelAssets = [];
  var panelLibrary = [];
  var assetsSyncedAt = null;
  var librarySyncedAt = null;
  var activeLibTab = 'library'; // 'library' | 'assets'
  var activeCategory = 'all';
  var searchQuery = '';
  var libPage = 1;
  var LIB_PAGE_SIZE = 48;
  var libViewOpen = false;
  var installPollTimer = null;

  function VM() { return window.DropAiLibraryViewModel || null; }

  /** The list the Library overlay is currently showing. */
  function activeList() {
    return activeLibTab === 'library' ? panelLibrary : panelAssets;
  }

  function activeSyncedAt() {
    return activeLibTab === 'library' ? librarySyncedAt : assetsSyncedAt;
  }

  function openLibraryView() {
    libViewOpen = true;
    $('view-library').hidden = false;
    loadPanelData();
    log('Library opened.', 'info');
  }

  function closeLibraryView() {
    libViewOpen = false;
    $('view-library').hidden = true;
    if (installPollTimer) { clearInterval(installPollTimer); installPollTimer = null; }
  }

  // ---- Tool screen navigation -------------------------------------------
  // Hub cards still run their tool on click (unchanged behavior); the tool's
  // settings and results now render on this dedicated screen instead of in
  // inline sections on the hub. Only the active tool's section is shown.
  function openToolView(title) {
    var t = $('tool-view-title');
    if (t) t.textContent = title || 'Tool';
    $('view-tool').hidden = false;
  }

  function closeToolView() {
    $('view-tool').hidden = true;
  }

  function el(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function timeAgo(ts) {
    if (!ts) return '';
    var s = Math.max(0, Math.round((Date.now() - ts) / 1000));
    if (s < 60) return s + 's ago';
    var m = Math.round(s / 60);
    if (m < 60) return m + 'm ago';
    return Math.round(m / 60) + 'h ago';
  }

  function loadPanelData() {
    var refreshBtn = $('lib-refresh');
    if (refreshBtn) refreshBtn.disabled = true;
    setLibStatus('Loading…');
    getPanelDir(function (dir) {
      var pending = 2;
      var done = function () {
        pending--;
        if (pending > 0) return;
        if (refreshBtn) refreshBtn.disabled = false;
        if (libViewOpen) renderLibrary();
      };
      readJsonFile(dir + '/panel-library.json', function (data) {
        if (data && Array.isArray(data.assets)) {
          panelLibrary = data.assets;
          librarySyncedAt = data.syncedAt || null;
        } else {
          panelLibrary = [];
          librarySyncedAt = null;
        }
        done();
      });
      readJsonFile(dir + '/panel-assets.json', function (data) {
        if (data && Array.isArray(data.assets)) {
          panelAssets = data.assets;
          assetsSyncedAt = data.syncedAt || null;
        } else {
          panelAssets = [];
          assetsSyncedAt = null;
        }
        done();
      });
    });
  }

  function setLibStatus(html, cls) {
    var st = $('lib-status');
    if (!st) return;
    st.innerHTML = '';
    var span = el('span', cls || null);
    span.textContent = html;
    st.appendChild(span);
  }

  function renderLibrary() {
    var vm = VM();
    if (!vm) { setLibStatus('Library view failed to load.', 'err'); return; }
    bindSourceTabs();
    renderLibMainTabs();
    renderLibTabs(vm);
    renderLibGrid(vm);
    if (panelLibrary.length === 0 && panelAssets.length === 0) {
      setLibStatus('Nothing synced yet — open the Drop AI launcher to sync.', 'err');
      return;
    }
    var list = activeList();
    var n = vm.filterAssets(list, activeCategory, searchQuery).length;
    var syncedAt = activeSyncedAt();
    setLibStatus(
      n + (activeLibTab === 'library' ? ' preset(s)' : ' asset(s)') +
      (syncedAt ? ' · synced ' + timeAgo(syncedAt) : '')
    );
  }

  function renderLibMainTabs() {
    // New EffectsFlow-style: two source tabs in the sidebar.
    // 'library' -> Premiere Pro Assets, 'assets' -> User Library
    var tabPremiere = $('tab-premiere-assets');
    var tabUser = $('tab-user-library');
    if (!tabPremiere || !tabUser) return;
    tabPremiere.classList.toggle('active', activeLibTab === 'library');
    tabUser.classList.toggle('active', activeLibTab === 'assets');
  }

  function bindSourceTabs() {
    var tabPremiere = $('tab-premiere-assets');
    var tabUser = $('tab-user-library');
    if (tabPremiere && !tabPremiere._bound) {
      tabPremiere._bound = true;
      tabPremiere.addEventListener('click', function () {
        if (activeLibTab !== 'library') {
          activeLibTab = 'library';
          activeCategory = 'all';
          renderLibrary();
        }
      });
    }
    if (tabUser && !tabUser._bound) {
      tabUser._bound = true;
      tabUser.addEventListener('click', function () {
        if (activeLibTab !== 'assets') {
          activeLibTab = 'assets';
          activeCategory = 'all';
          renderLibrary();
        }
      });
    }
  }

  /** Icon for a category name (EffectsFlow-style sidebar). */
  function catIconFor(name) {
    var n = String(name || '').toLowerCase();
    if (n === 'all') return '📁';
    if (n.indexOf('mogrt') >= 0) return '🎬';
    if (n.indexOf('caption') >= 0) return '💬';
    if (n.indexOf('transition') >= 0) return '🔀';
    if (n.indexOf('lut') >= 0) return '🎨';
    if (n.indexOf('audio') >= 0 || n.indexOf('music') >= 0) return '🎵';
    if (n.indexOf('video') >= 0 || n.indexOf('broll') >= 0 || n.indexOf('b-roll') >= 0) return '📹';
    if (n.indexOf('effect') >= 0) return '✨';
    if (n.indexOf('background') >= 0) return '🖼️';
    if (n.indexOf('text') >= 0) return '🔤';
    if (n.indexOf('favorite') >= 0) return '⭐';
    if (n.indexOf('recent') >= 0) return '🕐';
    return '📦';
  }

  function renderLibTabs(vm) {
    // New: sidebar category list (EffectsFlow-style)
    var wrap = $('lib-cats');
    if (!wrap) return;
    wrap.innerHTML = '';
    var list = activeList();
    var cats = vm.categoriesOf(list);
    var total = list.length;
    var mkCat = function (id, label, count, badge) {
      var btn = el('button', 'ef-cat' + (activeCategory === id ? ' active' : ''));
      var icon = el('span', 'ef-cat-icon', catIconFor(id === 'all' ? 'all' : label));
      var lab = el('span', 'ef-cat-label', label);
      btn.appendChild(icon);
      btn.appendChild(lab);
      if (badge) {
        var b = el('span', 'ef-cat-badge', badge);
        btn.appendChild(b);
      }
      var cnt = el('span', 'ef-cat-count', String(count));
      btn.appendChild(cnt);
      btn.addEventListener('click', function () {
        activeCategory = id;
        libPage = 1;
        renderLibrary();
      });
      return btn;
    };
    wrap.appendChild(mkCat('all', 'All', total));
    cats.forEach(function (c) {
      wrap.appendChild(mkCat(c.id, c.label, c.count));
    });
  }

  /**
   * Check if a MOGRT asset is compatible with the current Premiere version.
   * Returns { compatible: bool, reason: string }.
   */
  function checkMogrtCompat(asset) {
    // Find the mogrt file metadata.
    var files = asset.files || [];
    var mogrtMeta = null;
    for (var i = 0; i < files.length; i++) {
      if (files[i].meta && files[i].meta.mogrt) {
        mogrtMeta = files[i].meta.mogrt;
        break;
      }
    }
    if (!mogrtMeta || !mogrtMeta.minPremiere) return { compatible: true, reason: '' };
    // Parse "Premiere Pro 2024+" -> 2024
    var m = /Premiere Pro (\d+)/.exec(mogrtMeta.minPremiere);
    if (!m) return { compatible: true, reason: '' };
    var minYear = parseInt(m[1], 10);
    // Get current Premiere version (e.g. "24.2.1" -> 2024, "25.0" -> 2025).
    // Premiere version 24.x = 2024, 25.x = 2025, etc.
    var curVer = '';
    try {
      curVer = String(window.__dropaiPremiereVersion || '');
    } catch (e) {}
    var curYear = 0;
    var vm = /^(\d+)\./.exec(curVer);
    if (vm) {
      var major = parseInt(vm[1], 10);
      // Map major version to year: 24->2024, 25->2025, 23->2023, etc.
      curYear = major >= 20 ? 2000 + major : major;
    }
    if (curYear > 0 && curYear < minYear) {
      return { compatible: false, reason: 'Requires Premiere Pro ' + minYear + '+' };
    }
    return { compatible: true, reason: '' };
  }

  function renderLibGrid(vm) {
    var grid = $('lib-grid');
    grid.innerHTML = '';
    var list = activeList();
    var filtered = vm.filterAssets(list, activeCategory, searchQuery);
    // Filter out incompatible MOGRTs (don't show what can't be used).
    filtered = filtered.filter(function (a) {
      var type = String(a.type || '').toLowerCase();
      if (type === 'mogrt') {
        var compat = checkMogrtCompat(a);
        if (!compat.compatible) return false;
      }
      return true;
    });
    if (filtered.length === 0) {
      var emptyTitle = list.length === 0
        ? (activeLibTab === 'library' ? 'No presets yet' : 'Library is empty')
        : 'No matches';
      var emptySub = list.length === 0
        ? (activeLibTab === 'library'
          ? 'Install presets from the backend catalog<br>or add them in the Drop AI launcher.'
          : 'Upload your own assets using the ⤴ button above.')
        : 'Try a different search or category.';
      var emptyDiv = el('div', 'ef-empty');
      emptyDiv.appendChild(el('div', 'ef-empty-icon', '📦'));
      emptyDiv.appendChild(el('div', 'ef-empty-title', emptyTitle));
      var sub = el('div', 'ef-empty-sub');
      sub.innerHTML = emptySub;
      emptyDiv.appendChild(sub);
      grid.appendChild(emptyDiv);
      return;
    }
    // Pagination (48 per page)
    var totalPages = Math.max(1, Math.ceil(filtered.length / LIB_PAGE_SIZE));
    if (libPage > totalPages) libPage = totalPages;
    var start = (libPage - 1) * LIB_PAGE_SIZE;
    var pageItems = filtered.slice(start, start + LIB_PAGE_SIZE);
    pageItems.forEach(function (a) {
      grid.appendChild(buildCard(vm, a));
    });
    if (totalPages > 1) {
      var pager = el('div', 'ef-pager');
      var prevBtn = el('button', 'ef-btn ef-btn-sm');
      prevBtn.textContent = '← Prev';
      prevBtn.disabled = libPage <= 1;
      prevBtn.addEventListener('click', function () {
        if (libPage > 1) { libPage--; renderLibGrid(vm); }
      });
      var info = el('span', 'ef-pager-info');
      info.textContent = 'Page ' + libPage + ' of ' + totalPages + ' (' + filtered.length + ')';
      var nextBtn = el('button', 'ef-btn ef-btn-sm');
      nextBtn.textContent = 'Next →';
      nextBtn.disabled = libPage >= totalPages;
      nextBtn.addEventListener('click', function () {
        if (libPage < totalPages) { libPage++; renderLibGrid(vm); }
      });
      pager.appendChild(prevBtn);
      pager.appendChild(info);
      pager.appendChild(nextBtn);
      grid.appendChild(pager);
    }
  }

  function thumbIconFor(type) {
    switch (String(type || '').toLowerCase()) {
      case 'mogrt': return '🎬';
      case 'lut': return '🎨';
      case 'audio': return '🎵';
      case 'broll':
      case 'video': return '📹';
      default: return '📦';
    }
  }

  function buildCard(vm, asset) {
    var model = vm.cardModel(asset);
    var card = el('div', 'ef-card');

    // Thumbnail: video preview on hover (like EffectsFlow), static image otherwise.
    var thumb = el('div', 'ef-card-thumb');
    var previewVideo = asset.previewVideo || null;
    if (previewVideo) {
      var video = document.createElement('video');
      video.muted = true;
      video.loop = true;
      video.playsInline = true;
      video.preload = 'metadata';
      video.src = 'file:///' + String(previewVideo).replace(/\\/g, '/');
      video.className = 'ef-thumb-video';
      // Play on hover, pause on leave (like EffectsFlow)
      card.addEventListener('mouseenter', function () {
        video.play().catch(function () {});
      });
      card.addEventListener('mouseleave', function () {
        video.pause();
        video.currentTime = 0;
      });
      video.addEventListener('error', function () {
        // Fallback to static thumbnail if video fails
        thumb.innerHTML = '';
        if (model.thumbnail) {
          var img = document.createElement('img');
          img.alt = '';
          img.src = 'file:///' + String(model.thumbnail).replace(/\\/g, '/');
          thumb.appendChild(img);
        } else {
          thumb.appendChild(el('span', 'ef-thumb-fallback', thumbIconFor(asset.type)));
        }
      });
      thumb.appendChild(video);
    } else if (model.thumbnail) {
      var img = document.createElement('img');
      img.alt = '';
      img.src = 'file:///' + String(model.thumbnail).replace(/\\/g, '/');
      img.addEventListener('error', function () {
        thumb.innerHTML = '';
        thumb.appendChild(el('span', 'ef-thumb-fallback', '🎞️'));
      });
      thumb.appendChild(img);
    } else {
      thumb.appendChild(el('span', 'ef-thumb-fallback', thumbIconFor(asset.type)));
    }
    // Catalog badge (like EffectsFlow's FREE badge).
    if (model.tags.indexOf('catalog') >= 0) {
      thumb.appendChild(el('span', 'ef-card-badge', 'NEW'));
    }
    // Duration/meta overlay.
    if (model.sub) {
      thumb.appendChild(el('span', 'ef-card-meta', model.sub));
    }
    card.appendChild(thumb);

    // Info.
    var body = el('div', 'ef-card-body');
    var name = el('div', 'ef-card-name', model.name);
    name.title = model.name;
    body.appendChild(name);
    var cat = vm.assetCategory ? vm.assetCategory(asset) : '';
    if (cat) body.appendChild(el('div', 'ef-card-sub', cat));
    card.appendChild(body);

    // Action button with progress feedback.
    var actions = el('div', 'ef-card-actions');
    var btn = el('button', 'ef-btn', model.actionLabel);
    actions.appendChild(btn);
    body.appendChild(actions);
    var note = null;

    var setState = function (state, noteText) {
      var bs = vm.buttonState(state, model.actionLabel);
      btn.disabled = bs.disabled;
      btn.className = 'ef-btn' + (bs.cls ? ' ' + bs.cls : '');
      btn.innerHTML = '';
      if (bs.spinner) {
        var sp = el('span', 'spinner');
        btn.appendChild(sp);
      }
      btn.appendChild(document.createTextNode(bs.label));
      if (note) { note.remove(); note = null; }
      if (noteText) {
        note = el('div', 'ef-card-sub', noteText);
        note.style.color = '#ff9b9b';
        body.appendChild(note);
      }
    };

    if (model.action === 'none') {
      // Not placeable on this host (e.g. .aep in the Premiere panel):
      // disabled button, no click handler.
      btn.disabled = true;
      btn.className = 'ef-btn is-disabled';
    } else if (model.action === 'place') {
      btn.addEventListener('click', function () {
        setState('working');
        placeAsset(asset, function (ok, errMsg, progress) {
          if (ok) {
            setState('done');
            setTimeout(function () { setState('idle'); }, 2500);
          } else if (progress) {
            // Remote download still in flight: show live percent on the button.
            btn.innerHTML = '';
            btn.appendChild(el('span', 'spinner'));
            btn.appendChild(document.createTextNode(
              typeof progress.percent === 'number'
                ? 'Downloading… ' + progress.percent + '%'
                : 'Downloading…'
            ));
          } else {
            setState('error', errMsg || 'Place failed.');
          }
        });
      });
    } else {
      btn.addEventListener('click', function () {
        setState('working');
        setLibStatus('Installing "' + model.name + '"…');
        installCatalogAsset(model.slug, function (ok, errMsg, progress) {
          if (ok) {
            setState('done');
            setLibStatus('Installed "' + model.name + '" — refreshing…', 'ok');
            // Clear search so the installed item doesn't "vanish" behind the filter.
            var searchInput = $('lib-search');
            if (searchInput) searchInput.value = '';
            searchQuery = '';
            setTimeout(loadPanelData, 1200);
          } else if (progress) {
            // Still working: update the button label with phase info.
            var bs = vm.buttonState('working', model.actionLabel);
            btn.innerHTML = '';
            btn.appendChild(el('span', 'spinner'));
            btn.appendChild(document.createTextNode(
              progress.phase === 'registering' ? 'Registering…' : 'Downloading…'
            ));
            btn.className = 'ef-btn ' + bs.cls;
          } else {
            setState('error', errMsg || 'Install failed.');
          }
        });
      });
    }
    return card;
  }

  /**
   * One-click Place. Local assets place immediately. Remote-backed assets
   * (Google Drive: asset.storage.backend !== 'local') download on demand
   * first: the panel writes asset-fetch-request.json, the launcher's Node
   * side downloads with progress into its local cache and writes
   * asset-fetch-result.json, then we place the downloaded file.
   * cb(ok, errMsg, progress) — progress is non-terminal (downloading).
   */
  function placeAsset(asset, cb) {
    var vm = VM();
    var remote = vm ? vm.isRemoteAsset(asset) : !!(
      asset && asset.storage && asset.storage.backend && asset.storage.backend !== 'local'
    );
    if (remote) {
      fetchRemoteAsset(asset, function (ok, localPathOrErr, progress) {
        if (!ok && progress) { cb(false, null, progress); return; }
        if (!ok) {
          log('Place failed: ' + localPathOrErr, 'err');
          cb(false, String(localPathOrErr));
          return;
        }
        placeLocalFile(localPathOrErr, asset, cb);
      });
      return;
    }
    if (!asset.path) {
      log('Place failed: asset has no local file.', 'err');
      cb(false, 'asset has no local file');
      return;
    }
    placeLocalFile(asset.path, asset, cb);
  }

  /**
   * Request an on-demand download of a remote asset from the launcher and
   * poll for progress + result. cb(true, localPath) | cb(false, errMsg) |
   * cb(false, null, { percent }) while downloading.
   */
  function fetchRemoteAsset(asset, cb) {
    getPanelDir(function (dir) {
      writeJsonFile(dir + '/asset-fetch-request.json', {
        assetId: asset.id,
        requestedAt: Date.now(),
      }, function () {
        log('Downloading "' + (asset.name || asset.id) + '" from Google Drive…', 'info');
        var lastProgressAt = Date.now();
        var lastPct = -1;
        if (assetFetchPollTimer) clearInterval(assetFetchPollTimer);
        assetFetchPollTimer = setInterval(function () {
          readJsonFile(dir + '/asset-fetch-progress.json', function (progress) {
            if (progress && progress.assetId === asset.id &&
                (progress.state === 'downloading' || progress.state === 'cached' || progress.state === 'queued')) {
              lastProgressAt = Date.now();
              var pct = typeof progress.percent === 'number' ? Math.floor(progress.percent) : -1;
              if (pct !== lastPct) {
                lastPct = pct;
                cb(false, null, { percent: pct < 0 ? null : pct, phase: progress.state });
              }
            }
          });
          readJsonFile(dir + '/asset-fetch-result.json', function (result) {
            if (!result || result.assetId !== asset.id) {
              // No result yet: stall out if the launcher went quiet for 10 min.
              if (Date.now() - lastProgressAt > 10 * 60 * 1000) {
                clearInterval(assetFetchPollTimer);
                assetFetchPollTimer = null;
                log('Download stalled — is the Drop AI launcher running?', 'err');
                cb(false, 'download stalled — is the Drop AI launcher running?');
              }
              return;
            }
            clearInterval(assetFetchPollTimer);
            assetFetchPollTimer = null;
            if (result.ok && result.localPath) {
              log('Download complete.', 'ok');
              cb(true, result.localPath);
            } else {
              cb(false, result.error || 'download failed');
            }
          });
        }, 1000);
      });
    });
  }

  function placeLocalFile(localPath, asset, cb) {
    log('Placing asset: ' + (asset.name || localPath), 'info');
    // Import via ExtendScript, then insert at playhead (audio → audio track,
    // video → V2; MOGRTs place natively via __dropai.placeMogrt;
    // prfpset/LUT are import-only). The JSX is built by the
    // shared, tested jsx-builders module.
    var builders = (typeof window !== 'undefined' && window.DropAiJsxBuilders) || null;
    var jsx;
    if (builders) {
      jsx = builders.buildPlaceJsx(localPath);
    } else if (/\.mogrt$/i.test(localPath)) {
      // Fallback without the builders module: same native MOGRT placement
      // as the builders path — never the old file-insert path.
      jsx = 'try { var seq = app.project.activeSequence;' +
        ' if (!seq) throw "no active sequence";' +
        ' var ticks = String(seq.getPlayerPosition().ticks);' +
        ' __dropai.placeMogrt(' + JSON.stringify(localPath) + ', ticks); } catch(e) { JSON.stringify({__error:String(e)}); }';
    } else {
      jsx = 'function dropaiFindItem(parent, needle, depth) {' +
        ' if (!parent || !parent.children || depth > 6) return null;' +
        ' for (var i = 0; i < parent.children.numItems; i++) {' +
        '  var c = parent.children[i];' +
        '  try { var mp = c.getMediaPath();' +
        '   if (mp && mp.split("\\\\").join("/").toLowerCase() === needle) return c;' +
        '  } catch(e) {}' +
        '  if (c.type === 2) { var r = dropaiFindItem(c, needle, depth + 1); if (r) return r; }' +
        ' } return null; }' +
        'try { var p = new File(' + JSON.stringify(localPath) + ');' +
        ' var okImp = app.project.importFiles([p.fsName]);' +
        ' if (!okImp) throw "import failed";' +
        ' var item = dropaiFindItem(app.project.rootItem, p.fsName.split("\\\\").join("/").toLowerCase(), 0);' +
        ' if (!item) throw "imported item not found in project";' +
        ' var seq = app.project.activeSequence;' +
        ' var isAudio = /\\.(mp3|wav|aac|m4a|ogg|flac|aif|aiff)$/i.test(' + JSON.stringify(localPath) + ');' +
        ' var track = isAudio ? seq.audioTracks[0] : (seq.videoTracks[1] || seq.videoTracks[0]);' +
        ' track.insertClip(item, seq.getPlayerPosition());' +
        ' JSON.stringify({ok:true}); } catch(e) { JSON.stringify({__error:String(e)}); }';
    }
    csInterface.evalScript(jsx, function (res) {
      try {
        var parsed = JSON.parse(res);
        if (parsed && parsed.__error) {
          log('Place failed: ' + parsed.__error, 'err');
          cb(false, String(parsed.__error));
        } else if (parsed && parsed.error) {
          // Typed refusal from __dropai.placeMogrt (e.g. no free track,
          // importMGT unavailable) — surface it, never report success
          // through the generic branch below.
          log('Place failed: ' + parsed.error, 'err');
          cb(false, String(parsed.error));
        } else if (parsed && parsed.placed && parsed.assetKind === 'mogrt') {
          log('MOGRT placed on track ' + parsed.track + (parsed.trackAdded ? ' (new track)' : '') + '.', 'ok');
          cb(true, null, { mogrtPlaced: true, track: parsed.track, clipName: parsed.clipName });
        } else if (parsed && parsed.mogrt) {
          // Legacy shape from older jsx-builders (import-only): kept for
          // backward compatibility; current builders return placed above.
          log('MOGRT imported — drag it from Essential Graphics panel to your timeline.', 'ok');
          cb(true, null, { mogrtImported: true });
        } else if (parsed && parsed.preset) {
          log('Preset imported — find it in the Effects panel under Presets and drag it onto a clip.', 'ok');
          cb(true, null, { presetImported: true });
        } else if (parsed && parsed.lut) {
          log('LUT downloaded — apply it from the Lumetri Color panel (Creative → Look).', 'ok');
          cb(true, null, { lutInfo: true });
        } else if (parsed && parsed.font) {
          // Backfill for fonts downloaded before OS install existed: install
          // the font on the OS now (per-user, no admin) instead of telling
          // the user to do it by hand. Slug from the catalog entry (or the
          // asset id for local presets); without one, keep the old guidance
          // rather than guessing a directory.
          var fontSlug = (asset && asset.catalog && asset.catalog.slug) || (asset && (asset.slug || asset.id)) || '';
          if (!fontSlug) {
            log('Font is in your Drop AI presets folder — install it on Windows (right-click the .ttf file → Install), then restart Premiere Pro.', 'ok');
            cb(true, null, { fontInfo: true });
          } else {
            installFontOs(fontSlug, function (fontOk, fontErr) {
              // installFontOs already logged success ("installed — restart
              // Premiere") or failure; here only report the outcome.
              if (fontOk) {
                cb(true, null, { fontInstalled: true });
              } else {
                cb(false, fontErr);
              }
            });
          }
        } else if (parsed && parsed.audio) {
          log('Sound placed on the audio track at playhead.', 'ok');
          cb(true);
        } else {
          log('Asset placed at playhead.', 'ok');
          cb(true);
        }
      } catch (e) {
        log('Place result unclear.', 'err');
        cb(false, 'unexpected result from Premiere');
      }
    });
  }

  /**
   * Real OS install of a font preset (after its catalog download).
   * Writes panel/font-install-request.json; the launcher's Node side
   * installs the font on the OS (per-user, no admin) and writes
   * panel/font-install-result.json, which we poll.
   * cb(ok, errMsg) — terminal only (no progress phases beyond installing).
   */
  function installFontOs(slug, cb) {
    var vm = VM();
    getPanelDir(function (dir) {
      writeJsonFile(dir + '/font-install-request.json', vm.fontInstallRequestPayload(slug), function () {
        log('Font install requested for preset "' + slug + '".', 'info');
        var attempts = 0;
        var fontTimer = setInterval(function () {
          attempts++;
          readJsonFile(dir + '/font-install-result.json', function (result) {
            var verdict = vm.interpretFontInstallResult(result, slug);
            if (verdict.terminal) {
              clearInterval(fontTimer);
              if (verdict.ok) {
                log('Font "' + slug + '" installed on the OS — restart Premiere Pro to use it.', 'ok');
                cb(true);
              } else {
                log('Font install failed: ' + verdict.message, 'err');
                cb(false, verdict.message);
              }
              return;
            }
            if (attempts > 150) { // 5 min timeout
              clearInterval(fontTimer);
              log('Font install timed out waiting for the launcher.', 'err');
              cb(false, 'timed out — is the Drop AI launcher running?');
            }
          });
        }, 2000);
      });
    });
  }

  /**
   * One-click Install of a backend catalog preset.
   * Writes panel/library-request.json; the launcher's Node side downloads +
   * registers the preset and writes panel/library-result.json, which we poll.
   * cb(ok, errMsg, progressInfo) — progressInfo is non-terminal (downloading).
   */
  function installCatalogAsset(slug, cb) {
    var vm = VM();
    getPanelDir(function (dir) {
      writeJsonFile(dir + '/library-request.json', vm.installRequestPayload(slug), function () {
        log('Install requested for preset "' + slug + '".', 'info');
        var attempts = 0;
        if (installPollTimer) clearInterval(installPollTimer);
        installPollTimer = setInterval(function () {
          attempts++;
          readJsonFile(dir + '/library-result.json', function (result) {
            var verdict = vm.interpretInstallResult(result, slug);
            if (verdict.terminal) {
              clearInterval(installPollTimer);
              installPollTimer = null;
              if (verdict.ok) {
                log('Preset "' + slug + '" installed.', 'ok');
                cb(true);
              } else {
                log('Install failed: ' + verdict.message, 'err');
                cb(false, verdict.message);
              }
              return;
            }
            if (verdict.progress) cb(false, null, verdict.progress);
            if (attempts > 150) { // 5 min timeout
              clearInterval(installPollTimer);
              installPollTimer = null;
              log('Install timed out waiting for the launcher.', 'err');
              cb(false, 'timed out — is the Drop AI launcher running?');
            }
          });
        }, 2000);
      });
    });
  }

  // ---- B-roll detection ----
  function detectBroll() {
    var btn = $('btn-detect-broll');
    btn.disabled = true;
    $('broll-section').style.display = 'block';
    $('action-section').classList.remove('visible');
    openToolView('B-roll Segments');
    $('broll-status').innerHTML = '<span class="spinner"></span>Getting timeline clip paths…';
    $('broll-list').innerHTML = '';

    // Get source file paths of clips in the active sequence via ExtendScript
    var jsx =
      'try { var seq = app.project.activeSequence;' +
      ' if (!seq) throw "no active sequence";' +
      ' var paths = [];' +
      ' for (var ti = 0; ti < seq.videoTracks.numTracks; ti++) {' +
      '   var track = seq.videoTracks[ti];' +
      '   for (var ci = 0; ci < track.clips.numItems; ci++) {' +
      '     var clip = track.clips[ci];' +
      '     try { var pm = clip.projectItem.getMediaPath();' +
      '       if (pm && paths.indexOf(pm) < 0) paths.push(pm); } catch(e) {}' +
      '   }' +
      ' }' +
      ' JSON.stringify({paths: paths}); } catch(e) { JSON.stringify({__error:String(e)}); }';

    csInterface.evalScript(jsx, function (res) {
      try {
        var parsed = JSON.parse(res);
        if (parsed.__error) { $('broll-status').textContent = 'Error: ' + parsed.__error; btn.disabled = false; return; }
        if (!parsed.paths || parsed.paths.length === 0) {
          $('broll-status').textContent = 'No video clips found in the active sequence.';
          btn.disabled = false; return;
        }
        // Write request for the launcher's Node side
        getPanelDir(function (dir) {
          writeJsonFile(dir + '/broll-request.json', {
            paths: parsed.paths,
            requestedAt: Date.now(),
          }, function () {
            $('broll-status').innerHTML = '<span class="spinner"></span>Analyzing ' +
              parsed.paths.length + ' clip(s) for b-roll segments…';
            log('B-roll detection requested for ' + parsed.paths.length + ' clip(s).', 'info');
            pollBrollResult(dir, btn);
          });
        });
      } catch (e) {
        $('broll-status').textContent = 'Failed to read timeline.';
        btn.disabled = false;
      }
    });
  }

  function pollBrollResult(dir, btn) {
    var attempts = 0;
    if (brollPollTimer) clearInterval(brollPollTimer);
    brollPollTimer = setInterval(function () {
      attempts++;
      readJsonFile(dir + '/broll-result.json', function (data) {
        if (data && data.segments) {
          clearInterval(brollPollTimer);
          btn.disabled = false;
          renderBroll(data);
          return;
        }
        if (data && data.error) {
          clearInterval(brollPollTimer);
          btn.disabled = false;
          $('broll-status').textContent = 'Detection failed: ' + data.error;
          return;
        }
        if (attempts > 120) { // 4 min timeout
          clearInterval(brollPollTimer);
          btn.disabled = false;
          $('broll-status').textContent = 'Timed out waiting for analysis.';
        }
      });
    }, 2000);
  }

  function renderBroll(data) {
    var segs = data.segments || [];
    if (segs.length === 0) {
      $('broll-status').textContent = 'No b-roll segments detected.';
      return;
    }
    $('broll-status').innerHTML = segs.length + ' b-roll segment(s) found. ' +
      '<button id="btn-split-timeline" class="broll-split-btn">✂️ Split Timeline at B-roll</button>';
    $('btn-split-timeline').addEventListener('click', function () { splitTimelineAtBroll(segs); });
    var list = $('broll-list');
    list.innerHTML = '';
    segs.forEach(function (s, i) {
      var item = document.createElement('div');
      item.className = 'broll-item';
      var label = document.createElement('div');
      label.innerHTML = '<b>Segment ' + (i + 1) + '</b> — ' + (s.label || 'b-roll candidate');
      var meta = document.createElement('div');
      meta.className = 'meta';
      var fname = (s.sourcePath || '').split(/[\\/]/).pop();
      meta.textContent = fname + ' · ' + fmtTime(s.start) + ' → ' + fmtTime(s.end) +
        ' (' + (s.end - s.start).toFixed(1) + 's)' +
        (s.reason ? ' · ' + s.reason : '');
      var row = document.createElement('div');
      row.className = 'row';
      var copyBtn = document.createElement('button');
      copyBtn.textContent = 'Insert at Playhead';
      copyBtn.onclick = function () { insertBrollSegment(s); };
      row.appendChild(copyBtn);
      item.appendChild(label);
      item.appendChild(meta);
      item.appendChild(row);
      list.appendChild(item);
    });
    log('B-roll detection complete: ' + segs.length + ' segment(s).', 'ok');
  }

  function fmtTime(sec) {
    var m = Math.floor(sec / 60), s = (sec % 60).toFixed(1);
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function insertBrollSegment(seg) {
    log('Inserting b-roll segment at playhead…', 'info');
    var builders = (typeof window !== 'undefined' && window.DropAiJsxBuilders) || null;
    var jsx;
    try {
      if (!builders || !builders.buildBrollInsertJsx) throw new Error('b-roll builder unavailable');
      jsx = builders.buildBrollInsertJsx(seg);
    } catch (e) {
      log('Insert failed: ' + (e && e.message ? e.message : e), 'err');
      return;
    }
    csInterface.evalScript(jsx, function (res) {
      try {
        var parsed = JSON.parse(res);
        if (parsed && parsed.__error) { log('Insert failed: ' + parsed.__error, 'err'); }
        else if (parsed.inPoint !== parsed.expectIn || parsed.outPoint !== parsed.expectOut) {
          log('Inserted, but the trim to the detected segment did not take — full clip placed ' +
            '(in=' + parsed.inPoint + ' expected ' + parsed.expectIn + ').', 'err');
        }
        else { log('B-roll segment inserted (' + (seg.end - seg.start).toFixed(1) + 's).', 'ok'); }
      } catch (e) { log('Insert result unclear.', 'err'); }
    });
  }

  function splitTimelineAtBroll(segments) {
    if (!segments || segments.length === 0) { log('No segments to split.', 'err'); return; }
    log('Splitting timeline at ' + segments.length + ' b-roll boundaries…', 'info');
    // Group cut points by source (only split clips from the analyzed files)
    var cuts = {};
    segments.forEach(function (s) {
      var key = s.sourcePath.replace(/\\\\/g, '/').toLowerCase();
      if (!cuts[key]) cuts[key] = [];
      cuts[key].push(s.start, s.end);
    });
    var jsx =
      'try { var seq = app.project.activeSequence;' +
      ' if (!seq) throw "no active sequence";' +
      ' var cutsByPath = ' + JSON.stringify(cuts) + ';' +
      ' var splitCount = 0;' +
      ' for (var ti = 0; ti < seq.videoTracks.numTracks; ti++) {' +
      '   var track = seq.videoTracks[ti];' +
      '   var toSplit = [];' +
      '   for (var ci = 0; ci < track.clips.numItems; ci++) {' +
      '     var clip = track.clips[ci];' +
      '     try {' +
      '       var mp = clip.projectItem.getMediaPath().replace(/\\\\/g, "/").toLowerCase();' +
      '       var pts = cutsByPath[mp];' +
      '       if (!pts) continue;' +
      '       var clipStart = parseFloat(clip.start.ticks) / 254016000000;' +
      '       pts.forEach(function(pt) {' +
      '         var rel = pt - parseFloat(clip.inPoint.ticks) / 254016000000 + clipStart;' +
      '         if (rel > clipStart + 0.1) toSplit.push({clip: clip, at: rel});' +
      '       });' +
      '     } catch(e) {}' +
      '   }' +
      '   toSplit.forEach(function(s) {' +
      '     try { var t = new Time(); t.ticks = Math.round(s.at * 254016000000).toString();' +
      '       track.razorClip ? track.razorClip(s.clip, t) : null; splitCount++; } catch(e) {}' +
      '   });' +
      ' }' +
      ' JSON.stringify({ok:true, splitCount: splitCount});' +
      '} catch(e) { JSON.stringify({__error:String(e)}); }';
    csInterface.evalScript(jsx, function (res) {
      try {
        var parsed = JSON.parse(res);
        if (parsed && parsed.__error) { log('Split failed: ' + parsed.__error, 'err'); }
        else { log('Timeline split at b-roll boundaries.', 'ok'); }
      } catch (e) { log('Split result unclear.', 'err'); }
    });
  }

  // ---- Quick-action bridge -------------------------------------------------
  // The panel cannot run Node/ffmpeg/Whisper itself. Quick Actions use the
  // same file-based request/response pattern as b-roll:
  //   panel writes <kind>-request.json -> launcher's watchPanelRequests()
  //   computes it -> launcher writes <kind>-result.json -> panel polls.
  // Kinds: silence, transcribe, captions, references, style.
  function panelBridge(kind, payload, onDone, opts) {
    opts = opts || {};
    var timeoutMs = opts.timeoutMs || 10 * 60 * 1000;
    var reqFile = kind + '-request.json';
    var resFile = kind + '-result.json';
    var timer = null;
    var start = Date.now();
    getPanelDir(function (dir) {
      writeJsonFile(dir + '/' + reqFile, payload, function () {
        timer = setInterval(function () {
          if (Date.now() - start > timeoutMs) {
            clearInterval(timer);
            onDone({ error: 'Timed out waiting for the launcher — is it running?' });
            return;
          }
          readJsonFile(dir + '/' + resFile, function (data) {
            if (!data) return;
            clearInterval(timer);
            onDone(data);
          });
        }, 2000);
      });
    });
  }

  // ---- Action-section UI (CSP-clean: classes + textContent only) ----
  function showAction(title) {
    $('action-section').classList.add('visible');
    $('broll-section').style.display = 'none';
    $('action-title').textContent = title;
    actionStatus('');
    $('action-list').innerHTML = '';
    openToolView(title);
  }

  function actionStatus(msg, cls) {
    var st = $('action-status');
    st.innerHTML = '';
    st.appendChild(el('span', cls || null, msg));
  }

  function actionStatusBusy(msg) {
    var st = $('action-status');
    st.innerHTML = '';
    st.appendChild(el('span', 'spinner'));
    st.appendChild(document.createTextNode(msg));
  }

  // Audio clips with source media paths + timeline mapping (for silence
  // detection and transcription). Uses the __dropai ExtendScript helper.
  function getAudioSources(cb) {
    csInterface.evalScript('__dropai.getAudioClipSources()', function (res) {
      try {
        var parsed = JSON.parse(res);
        if (parsed && parsed.error) { cb({ error: parsed.error }); return; }
        cb({ sources: (parsed && parsed.sources) || [] });
      } catch (e) { cb({ error: 'Could not read audio clips: ' + e }); }
    });
  }

  // ---- Silence Cutter (one-click) ----
  function silenceCut() {
    var btn = $('btn-silence-cut');
    btn.disabled = true;
    showAction('Silence Cutter');
    actionStatusBusy('Reading audio clips from the timeline…');
    getAudioSources(function (r) {
      if (r.error) { actionStatus('Error: ' + r.error, 'err'); btn.disabled = false; return; }
      if (r.sources.length === 0) {
        actionStatus('No audio clips with source media in the active sequence.', 'err');
        btn.disabled = false;
        return;
      }
      actionStatusBusy('Detecting silence with ffmpeg (' + r.sources.length + ' clip(s))…');
      log('Silence detection requested for ' + r.sources.length + ' audio clip(s).', 'info');
      panelBridge('silence',
        { sources: r.sources, noiseDb: -30, minDur: 0.5, requestedAt: Date.now() },
        function (data) {
          btn.disabled = false;
          if (data.error) { actionStatus('Detection failed: ' + data.error, 'err'); return; }
          renderSilenceSpans(data.spans || []);
        });
    });
  }

  function renderSilenceSpans(spans) {
    var list = $('action-list');
    if (spans.length === 0) {
      actionStatus('No silence found — nothing to cut.', 'ok');
      return;
    }
    var total = spans.reduce(function (a, s) { return a + (s.end - s.start); }, 0);
    actionStatus(spans.length + ' silence span(s), ' + total.toFixed(1) + 's total. Untick any span to keep it, then cut:');
    var checks = [];
    spans.forEach(function (s) {
      var item = el('div', 'action-item');
      var label = el('label', 'action-check');
      var box = document.createElement('input');
      box.type = 'checkbox';
      box.checked = true;
      label.appendChild(box);
      label.appendChild(el('span', null,
        fmtTime(s.start) + ' → ' + fmtTime(s.end) + ' (' + (s.end - s.start).toFixed(1) + 's)'));
      item.appendChild(label);
      list.appendChild(item);
      checks.push({ box: box, span: s });
    });
    var footer = el('div', 'action-item');
    var row = el('div', 'row');
    var cutBtn = el('button', 'action-btn primary', '✂️ Ripple-delete selected');
    cutBtn.addEventListener('click', function () {
      var sel = checks
        .filter(function (c) { return c.box.checked; })
        .map(function (c) { return { start: c.span.start, end: c.span.end }; });
      if (sel.length === 0) { actionStatus('Nothing selected.', 'err'); return; }
      cutBtn.disabled = true;
      actionStatusBusy('Ripple-deleting ' + sel.length + ' span(s)…');
      csInterface.evalScript(
        '__dropai.silenceRippleDelete(' + JSON.stringify(sel) + ')',
        function (res) {
          try {
            var parsed = JSON.parse(res);
            if (parsed && parsed.error) {
              actionStatus('Cut failed: ' + parsed.error, 'err');
              log('Silence cut failed: ' + parsed.error, 'err');
            } else {
              actionStatus(
                'Done: ' + (parsed.clipsRemoved || 0) + ' clip(s) removed, ' +
                (parsed.clipsShifted || 0) + ' shifted, gaps closed.', 'ok');
              log('Silence ripple-delete: ' + (parsed.spansProcessed || 0) + ' span(s), ' +
                (parsed.clipsRemoved || 0) + ' removed, ' + (parsed.clipsShifted || 0) + ' shifted.', 'ok');
            }
          } catch (e) { actionStatus('Cut result unclear.', 'err'); }
          cutBtn.disabled = false;
        });
    });
    row.appendChild(cutBtn);
    footer.appendChild(row);
    footer.appendChild(el('div', 'action-note warn',
      'Removes the range from ALL tracks (video + audio) and closes the gaps. ' +
      'Best for talking-head / A-roll — not for music edits where video must keep playing.'));
    list.appendChild(footer);
    log('Silence detection complete: ' + spans.length + ' span(s).', 'ok');
  }

  // ---- Transcribe (one-click, Whisper local) ----
  function transcribe() {
    showAction('Transcribe');
    actionStatusBusy('Reading audio clips from the timeline…');
    getAudioSources(function (r) {
      if (r.error) { actionStatus('Error: ' + r.error, 'err'); return; }
      if (r.sources.length === 0) {
        actionStatus('No audio clips with source media in the active sequence.', 'err');
        return;
      }
      actionStatusBusy('Transcribing with Whisper — local, may take a while for long timelines…');
      log('Transcription requested for ' + r.sources.length + ' audio clip(s).', 'info');
      panelBridge('transcribe',
        { sources: r.sources, requestedAt: Date.now() },
        function (data) {
          if (data.error) { actionStatus('Transcription failed: ' + data.error, 'err'); return; }
          renderTranscript(data);
        },
        { timeoutMs: 30 * 60 * 1000 });
    });
  }

  function renderTranscript(data) {
    var words = data.words || [];
    var shown = data.wordCount > words.length
      ? ' (showing first ' + words.length + ' of ' + data.wordCount + ')'
      : '';
    actionStatus(data.wordCount + ' word(s) transcribed' + shown + '.', 'ok');
    var list = $('action-list');
    list.appendChild(el('div', 'action-transcript', data.text || ''));
    if (data.srtPath) {
      var item = el('div', 'action-item');
      var row = el('div', 'row');
      var impBtn = el('button', 'action-btn primary', 'Import SRT into Premiere');
      impBtn.addEventListener('click', function () {
        impBtn.disabled = true;
        actionStatusBusy('Importing captions…');
        var jsx =
          'try { var okImp = app.project.importFiles([' + JSON.stringify(data.srtPath) + ']);' +
          ' JSON.stringify({ok: !!okImp}); }' +
          ' catch(e) { JSON.stringify({__error: String(e)}); }';
        csInterface.evalScript(jsx, function (res) {
          try {
            var parsed = JSON.parse(res);
            if (parsed && parsed.__error) {
              actionStatus('Import failed: ' + parsed.__error, 'err');
            } else {
              actionStatus('Captions imported into the Project panel — drag the SRT onto the timeline.', 'ok');
              log('Transcript SRT imported.', 'ok');
            }
          } catch (e) { actionStatus('Import result unclear.', 'err'); }
          impBtn.disabled = false;
        });
      });
      row.appendChild(impBtn);
      item.appendChild(row);
      item.appendChild(el('div', 'meta', data.srtPath));
      list.appendChild(item);
    }
    log('Transcription complete: ' + data.wordCount + ' word(s).', 'ok');
  }

  // ---- Captions (one-click, HyperFrames overlay) ----
  function captions() {
    showAction('Captions');
    actionStatusBusy('Rendering kinetic captions — needs a transcript (click Transcribe first if you have not)…');
    log('Caption render requested.', 'info');
    panelBridge('captions',
      { style: {}, requestedAt: Date.now() },
      function (data) {
        if (data.error) { actionStatus('Caption render failed: ' + data.error, 'err'); return; }
        actionStatus(data.wordCount + ' word(s) rendered.', 'ok');
        var list = $('action-list');
        var item = el('div', 'action-item');
        item.appendChild(el('div', null, 'Transparent WebM overlay + editable SRT sidecar ready.'));
        item.appendChild(el('div', 'meta', data.webmPath));
        var row = el('div', 'row');
        var placeBtn = el('button', 'action-btn primary', 'Place overlay on V2');
        placeBtn.addEventListener('click', function () {
          placeBtn.disabled = true;
          actionStatusBusy('Placing caption overlay…');
          csInterface.evalScript(
            '__dropai.importAndInsertOnTrack(' + JSON.stringify(data.webmPath) + ', 1, "0")',
            function (res) {
              try {
                var parsed = JSON.parse(res);
                if (parsed && parsed.error) {
                  actionStatus('Place failed: ' + parsed.error, 'err');
                } else {
                  actionStatus('Caption overlay placed at the timeline start on V2.', 'ok');
                  log('Caption overlay placed on V2.', 'ok');
                }
              } catch (e) { actionStatus('Place result unclear.', 'err'); }
              placeBtn.disabled = false;
            });
        });
        row.appendChild(placeBtn);
        item.appendChild(row);
        list.appendChild(item);
        log('Captions rendered: ' + data.webmPath, 'ok');
      },
      { timeoutMs: 15 * 60 * 1000 });
  }

  // ---- Style Transfer (one-click, reference look LUT) ----
  function styleTransfer() {
    showAction('Style Transfer');
    actionStatusBusy('Listing reference videos…');
    panelBridge('references', { requestedAt: Date.now() }, function (data) {
      if (data.error) { actionStatus('Failed: ' + data.error, 'err'); return; }
      var refs = data.references || [];
      if (refs.length === 0) {
        actionStatus('No reference videos yet — ask Claude Desktop to run reference_analyze on a reference video first.', 'err');
        return;
      }
      actionStatus('Pick a reference — its look LUT is installed and applied to every video clip:');
      var list = $('action-list');
      refs.forEach(function (ref) {
        var item = el('div', 'action-item');
        item.appendChild(el('div', null, ref.name || ref.slug));
        item.appendChild(el('div', 'meta',
          'slug: ' + ref.slug + (ref.duration ? ' · ' + ref.duration.toFixed(0) + 's' : '')));
        var row = el('div', 'row');
        var applyBtn = el('button', 'action-btn primary', 'Apply look');
        applyBtn.addEventListener('click', function () { applyReferenceLook(ref, applyBtn); });
        row.appendChild(applyBtn);
        item.appendChild(row);
        list.appendChild(item);
      });
    });
  }

  function applyReferenceLook(ref, btn) {
    btn.disabled = true;
    actionStatusBusy('Installing LUT for "' + (ref.name || ref.slug) + '"…');
    panelBridge('style', { slug: ref.slug, requestedAt: Date.now() }, function (data) {
      if (data.error) {
        actionStatus('Style transfer failed: ' + data.error, 'err');
        btn.disabled = false;
        return;
      }
      actionStatusBusy('Applying "' + data.lookName + '" to timeline clips…');
      csInterface.evalScript(
        '__dropai.applyLutToClips("all", ' + JSON.stringify(data.lookName) + ')',
        function (res) {
          try {
            var parsed = JSON.parse(res);
            if (parsed && parsed.error) {
              actionStatus('Apply failed: ' + parsed.error, 'err');
            } else {
              var results = parsed.results || [];
              var okN = results.filter(function (r) { return r.lookApplied; }).length;
              var failed = results.filter(function (r) { return r.error; });
              actionStatus(
                'Look applied to ' + okN + ' clip(s).' +
                (failed.length ? ' ' + failed.length + ' failed — see log.' : ''), okN ? 'ok' : 'err');
              failed.forEach(function (f) { log('LUT apply failed on ' + f.clip + ': ' + f.error, 'err'); });
              log('Style transfer applied: ' + data.lookName, 'ok');
            }
          } catch (e) { actionStatus('Apply result unclear.', 'err'); }
          btn.disabled = false;
        });
    });
  }

  // ---- Auto Reframe (one-click) ----
  function reframe() {
    showAction('Auto Reframe');
    actionStatusBusy('Applying the Auto Reframe effect to video clips…');
    csInterface.evalScript('__dropai.applyAutoReframe("all")', function (res) {
      try {
        var parsed = JSON.parse(res);
        if (parsed && parsed.error) {
          actionStatus('Reframe failed: ' + parsed.error, 'err');
          return;
        }
        var results = parsed.results || [];
        var applied = results.filter(function (r) { return r.applied; }).length;
        var failed = results.filter(function (r) { return r.error; });
        actionStatus('Auto Reframe applied to ' + applied + ' clip(s)' +
          (failed.length ? ', ' + failed.length + ' failed (see log).' : '.'), applied ? 'ok' : 'err');
        failed.forEach(function (f) { log('Reframe failed on ' + f.clip + ': ' + f.error, 'err'); });
        var item = el('div', 'action-item');
        item.appendChild(el('div', 'action-note warn',
          'Honest limit: the effect reframes WITHIN the current sequence frame' +
          (parsed.sequenceFrameSize
            ? ' (' + parsed.sequenceFrameSize.width + '×' + parsed.sequenceFrameSize.height + ')'
            : '') +
          '. Premiere cannot change a sequence to vertical via scripting — ' +
          'use Sequence > Auto Reframe Sequence for a true 1080×1920 sequence, ' +
          'then fine-tune each clip in Effect Controls.'));
        $('action-list').appendChild(item);
        log('Auto Reframe applied to ' + applied + ' clip(s).', 'ok');
      } catch (e) { actionStatus('Reframe result unclear.', 'err'); }
    });
  }

  // ---- Transitions: wire to the existing Library machinery ----
  // Overlay-style transitions are one-click placeable from the Library.
  // Native NLE transitions (dip-to-black, cross-dissolve…) have NO
  // ExtendScript API — the tool says so honestly instead of faking it.
  function transitions() {
    activeLibTab = 'assets'; // overlay transitions are local/reference assets
    activeCategory = 'Transitions';
    openLibraryView();
    log('Transitions: pick an overlay transition from the Assets tab for one-click placement at the playhead. ' +
      'Native transitions (Dip to Black, Cross Dissolve…) cannot be applied by scripting — ' +
      'drag them from Effects > Video Transitions onto the cut.', 'info');
  }

  // ---- AI Chat (relay-routed to the launcher's backend LLM) ----
  // The panel has no backend token: messages go through the existing relay
  // WebSocket via window.__dropaiChatSend (js/main.js), which matches
  // { type:'panel-chat-reply', requestId } responses with a 60s timeout.
  var chatOpen = false;
  var chatHistory = []; // [{ role: 'user'|'assistant', content }] — last 10
  var chatPending = false;

  function openChat() {
    chatOpen = true;
    $('view-chat').hidden = false;
    if ($('chat-messages').children.length === 0) {
      appendChatMessage('ai', 'Hi! Ask me anything about editing in Premiere Pro.');
    }
    var input = $('chat-input');
    if (input) input.focus();
    log('AI Chat opened.', 'info');
  }

  function closeChat() {
    chatOpen = false;
    $('view-chat').hidden = true;
  }

  function appendChatMessage(role, text, isErr) {
    var box = $('chat-messages');
    box.appendChild(el('div', 'chat-msg ' + role + (isErr ? ' err' : ''), text));
    box.scrollTop = box.scrollHeight;
  }

  function setChatTyping(on) {
    $('chat-typing').hidden = !on;
    var sendBtn = $('chat-send');
    if (sendBtn) sendBtn.disabled = on;
  }

  function chatErrorMessage(err) {
    var low = String(err || '').toLowerCase();
    // The launcher forwards the backend's plan-gate error verbatim; map the
    // common phrasings to the upgrade prompt. (Checked against substrings
    // like "pro plan"/"upgrade" rather than bare "pro" so words like
    // "problem" don't false-positive.)
    if (low.indexOf('upgrade') >= 0 || low.indexOf('pro plan') >= 0 ||
        low.indexOf('pro feature') >= 0 || low.indexOf('requires pro') >= 0 ||
        low.indexOf('requires_pro') >= 0 || low.indexOf('subscription') >= 0) {
      return 'Chat is a Pro feature — upgrade in the Drop AI launcher.';
    }
    if (low.indexOf('timeout') >= 0) {
      return 'Chat timed out — is the Drop AI launcher running?';
    }
    if (low.indexOf('not-connected') >= 0 || low.indexOf('not connected') >= 0) {
      return 'Not connected to the Drop AI launcher — check the relay status at the top.';
    }
    return 'Chat failed: ' + err;
  }

  function onChatReply(res) {
    chatPending = false;
    setChatTyping(false);
    if (res && res.reply) {
      appendChatMessage('ai', String(res.reply));
      chatHistory.push({ role: 'assistant', content: String(res.reply) });
      chatHistory = chatHistory.slice(-10);
    } else {
      appendChatMessage('ai', chatErrorMessage(res && res.error), true);
      log('AI Chat error: ' + ((res && res.error) || 'unknown'), 'err');
    }
  }

  function sendChatMessage() {
    var input = $('chat-input');
    var text = (input.value || '').trim();
    if (!text || chatPending) return;
    input.value = '';
    appendChatMessage('user', text);
    chatHistory.push({ role: 'user', content: text });
    chatHistory = chatHistory.slice(-10);
    chatPending = true;
    setChatTyping(true);
    var transport = window.__dropaiChatSend;
    if (typeof transport !== 'function') {
      onChatReply({ error: 'not-connected' });
      return;
    }
    transport(text, chatHistory.slice(), onChatReply);
  }

  // ---- Wire up ----
  /**
   * User Library upload: user selects files, panel writes a request that
   * the launcher picks up, uploads to the backend, and the assets appear
   * in the User Library tab (and in the backend for the admin).
   */
  var uploadPollTimer = null;
  function bindUserUpload() {
    var btn = $('lib-upload-btn');
    var input = $('lib-upload-input');
    if (!btn || !input) return;
    btn.addEventListener('click', function () {
      // Switch to User Library tab when uploading.
      if (activeLibTab !== 'assets') {
        activeLibTab = 'assets';
        activeCategory = 'all';
        renderLibrary();
      }
      input.click();
    });
    input.addEventListener('change', function () {
      var files = input.files;
      if (!files || files.length === 0) return;
      // In CEP, File objects may expose .path; otherwise use the input value.
      var paths = [];
      for (var i = 0; i < files.length; i++) {
        var fp = files[i].path || null;
        if (fp) paths.push(fp);
      }
      if (paths.length === 0) {
        // Fallback: use CEP file dialog to get real paths.
        try {
          var res = window.cep.fs.showOpenDialogEx({ allowMultipleSelection: true });
          if (res && res.data && res.data.length > 0) paths = res.data;
        } catch (e) { /* no cep.fs */ }
      }
      if (paths.length === 0) {
        setLibStatus('Could not read selected file paths.', 'err');
        return;
      }
      requestUserUpload(paths);
      input.value = '';
    });
  }

  function requestUserUpload(paths) {
    setLibStatus('Uploading ' + paths.length + ' file(s) to your library…');
    getPanelDir(function (dir) {
      writeJsonFile(dir + '/user-upload-request.json', {
        at: Date.now(),
        files: paths
      }, function () {
        log('User upload requested: ' + paths.length + ' file(s).', 'info');
        var attempts = 0;
        if (uploadPollTimer) clearInterval(uploadPollTimer);
        uploadPollTimer = setInterval(function () {
          attempts++;
          readJsonFile(dir + '/user-upload-result.json', function (result) {
            if (!result || !result.at) {
              if (attempts > 60) {
                clearInterval(uploadPollTimer); uploadPollTimer = null;
                setLibStatus('Upload timed out — is the Drop AI launcher running?', 'err');
              }
              return;
            }
            clearInterval(uploadPollTimer); uploadPollTimer = null;
            if (result.ok) {
              setLibStatus('Uploaded ' + (result.uploaded || paths.length) + ' file(s) to your library.', 'ok');
              log('User library upload complete.', 'ok');
              setTimeout(loadPanelData, 1000);
            } else {
              setLibStatus('Upload failed: ' + (result.error || 'unknown error'), 'err');
            }
          });
        }, 1000);
      });
    });
  }

  document.addEventListener('DOMContentLoaded', function () {
    var on = function (id, fn) { var el = $(id); if (el) el.addEventListener('click', fn); };
    // Logo fallback: show the "D" tile when the icon file is missing.
    var logoImg = $('logo-img');
    if (logoImg) {
      logoImg.addEventListener('error', function () {
        logoImg.style.display = 'none';
        var fb = $('logo-fallback');
        if (fb) fb.style.display = 'flex';
      });
    }
    on('btn-detect-broll', detectBroll);
    on('tool-back', closeToolView);
    // Library card opens the Library view (cards with GIF previews,
    // one-click Place/Install). Refresh happens inside the view.
    on('btn-refresh-assets', function () { openLibraryView(); });
    on('lib-back', function () { closeLibraryView(); });
    on('lib-refresh', function () {
      // Ask the launcher for a fresh backend sync (not just re-read local files).
      getPanelDir(function (dir) {
        writeJsonFile(dir + '/sync-request.json', { at: Date.now() }, function () {
          // Re-read local files immediately; the launcher sync lands within seconds.
          loadPanelData();
          setTimeout(loadPanelData, 3000);
        });
      });
    });
    var search = $('lib-search');
    if (search) {
      search.addEventListener('input', function () {
        searchQuery = search.value || '';
        libPage = 1;
        if (libViewOpen) renderLibrary();
      });
    }
    on('btn-transcribe', transcribe);
    on('btn-ask-claude', function () {
      log('Open Claude Desktop — the Drop AI MCP tools are ready when the launcher is running.', 'info');
    });
    on('btn-style-transfer', styleTransfer);
    on('btn-captions', captions);
    on('btn-silence-cut', silenceCut);
    on('btn-transitions', transitions);
    on('btn-reframe', reframe);
    on('btn-ai-chat', openChat);
    on('chat-back', closeChat);
    on('chat-send', sendChatMessage);
    // User Library upload
    bindUserUpload();
    var chatInput = $('chat-input');
    if (chatInput) {
      chatInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter') sendChatMessage();
      });
    }
    loadPanelData();
    // Refresh both panel files every 60s in case the launcher synced new
    // ones; re-render only while the Library view is open.
    setInterval(function () {
      getPanelDir(function (dir) {
        readJsonFile(dir + '/panel-library.json', function (data) {
          if (data && Array.isArray(data.assets)) {
            panelLibrary = data.assets;
            librarySyncedAt = data.syncedAt || null;
            if (libViewOpen) renderLibrary();
          }
        });
        readJsonFile(dir + '/panel-assets.json', function (data) {
          if (data && Array.isArray(data.assets)) {
            panelAssets = data.assets;
            assetsSyncedAt = data.syncedAt || null;
            if (libViewOpen) renderLibrary();
          }
        });
      });
    }, 60000);
  });

  // Allow main.js to hook its logger
  window.__panelActionsReady = true;
})();
