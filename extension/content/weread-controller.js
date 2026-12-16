(function () {
  if (window.__WEREAD_REMOTE_CONTROLLER__) return;
  window.__WEREAD_REMOTE_CONTROLLER__ = true;

  const CAM_FRAME_ID = 'weread-remote-cam-frame';
  const HUD_ID = 'weread-remote-hud';
  const FOCUS_OVERLAY_ID = 'weread-remote-underline-focus';
  const LASER_DOT_ID = 'weread-remote-laser-dot';
  const EXTENSION_ORIGIN = chrome.runtime.getURL('').replace(/\/$/, '');
  const IS_WEREAD =
    location.hostname === 'weread.qq.com' || location.hostname.endsWith('.weread.qq.com');

  const ACTION_LABELS = {
    NEXT_PAGE: '下一页 →',
    PREV_PAGE: '← 上一页',
    SCROLL_DOWN: '向下滚动 ↓',
    SCROLL_UP: '向上滚动 ↑'
  };

  let lastActionAt = 0;
  let lastTopHitAt = 0;
  let hudTimer = null;

  // WeRead popular underline & magnetic focus state
  let focusedUnderlineIdx = -1;
  let wasLaserPinching = false;
  let laserSnappedIdx = -1;

  function isElementVisible(el) {
    if (!el) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function isTypingInInput() {
    const active = document.activeElement;
    if (!active) return false;
    const tag = active.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
    return Boolean(active.isContentEditable);
  }

  function findFirstVisible(selectors) {
    for (const selector of selectors) {
      const candidates = document.querySelectorAll(selector);
      for (const el of candidates) {
        if (isElementVisible(el)) return el;
      }
    }
    return null;
  }

  function detectHorizontalMode(pageMode) {
    if (pageMode === 'horizontal') return true;
    if (pageMode === 'vertical') return false;
    if (!IS_WEREAD) return false;

    const horizontalMarker = findFirstVisible([
      '.renderTarget_pager_button_right',
      '.renderTarget_pager_button.right',
      '.renderTarget_pager_button_left',
      '.renderTarget_pager_button.left',
      '.wr_horizontalReader',
      '.readerControls_item.isHorizontalReader'
    ]);
    return Boolean(horizontalMarker);
  }

  function dispatchArrowKey(direction) {
    const isNext = direction === 'next';
    const eventInit = {
      key: isNext ? 'ArrowRight' : 'ArrowLeft',
      code: isNext ? 'ArrowRight' : 'ArrowLeft',
      keyCode: isNext ? 39 : 37,
      which: isNext ? 39 : 37,
      bubbles: true,
      cancelable: true
    };
    document.dispatchEvent(new KeyboardEvent('keydown', eventInit));
    window.dispatchEvent(new KeyboardEvent('keydown', eventInit));
  }

  function getWeReadScrollContainer() {
    return document.scrollingElement || document.documentElement || document.body;
  }

  function findBestScrollContainer() {
    const root = document.scrollingElement || document.documentElement || document.body;
    if (root && root.scrollHeight > window.innerHeight + 60) {
      return root;
    }

    let best = null;
    let bestArea = 0;
    const candidates = document.querySelectorAll('main, article, section, div');
    for (const el of candidates) {
      if (el.id === HUD_ID || el.id === CAM_FRAME_ID || el.id === FOCUS_OVERLAY_ID) continue;
      if (el.scrollHeight <= el.clientHeight + 60) continue;
      const style = window.getComputedStyle(el);
      if (style.overflowY !== 'auto' && style.overflowY !== 'scroll') continue;
      const rect = el.getBoundingClientRect();
      if (rect.width < 200 || rect.height < 200) continue;
      const area = rect.width * rect.height;
      if (area > bestArea) {
        bestArea = area;
        best = el;
      }
    }
    return best || root;
  }

  function findNovelChapterControl(direction) {
    const isNext = direction === 'next';
    const explicitSelectors = isNext
      ? [
          'a[rel="next"]',
          '#j_chapterNext',
          '#next_url',
          'a.next-chapter',
          'a[id*="next" i][href]',
          'a[class*="next" i][href]'
        ]
      : [
          'a[rel="prev"]',
          '#j_chapterPrev',
          '#prev_url',
          'a.prev-chapter',
          'a[id*="prev" i][href]',
          'a[class*="prev" i][href]'
        ];

    const oppositeWord = isNext ? /上一|prev/i : /下一|next/i;
    for (const selector of explicitSelectors) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        if (!isElementVisible(node)) continue;
        const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
        if (text.length <= 24 && !oppositeWord.test(text)) {
          return node;
        }
      }
    }

    const pattern = isNext
      ? /^(下一[章节页篇回话集卷]|下[章节页篇回]|后一[章节页]|Next(\s*(Chapter|Page|Episode))?(\s*[»›>→])?)$/i
      : /^(上一[章节页篇回话集卷]|上[章节页篇回]|前一[章节页]|([«‹<←]\s*)?Prev(ious)?(\s*(Chapter|Page|Episode))?)$/i;

    const clickables = document.querySelectorAll('a, button, [role="button"]');
    for (const el of clickables) {
      if (!isElementVisible(el)) continue;
      const text = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (text.length >= 2 && text.length <= 18 && pattern.test(text)) {
        return el;
      }
    }
    return null;
  }

  function showHud(text) {
    let hud = document.getElementById(HUD_ID);
    if (!hud) {
      hud = document.createElement('div');
      hud.id = HUD_ID;
      Object.assign(hud.style, {
        position: 'fixed',
        right: '24px',
        bottom: '24px',
        zIndex: '2147483646',
        padding: '8px 14px',
        borderRadius: '999px',
        background: 'rgba(15, 23, 42, 0.85)',
        backdropFilter: 'blur(10px)',
        webkitBackdropFilter: 'blur(10px)',
        border: '1px solid rgba(45, 212, 191, 0.4)',
        color: '#e2e8f0',
        fontSize: '13px',
        fontWeight: '500',
        fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
        boxShadow: '0 8px 24px rgba(0, 0, 0, 0.35)',
        pointerEvents: 'none',
        opacity: '0',
        transform: 'translateY(6px)',
        transition: 'opacity 160ms ease, transform 160ms ease'
      });
      document.documentElement.appendChild(hud);
    }

    hud.textContent = text;
    hud.style.opacity = '1';
    hud.style.transform = 'translateY(0)';

    if (hudTimer) clearTimeout(hudTimer);
    hudTimer = setTimeout(() => {
      hud.style.opacity = '0';
      hud.style.transform = 'translateY(6px)';
    }, 950);
  }

  // =========================================================================
  // WeRead Popular Underlines, Book-Friends' Thoughts & Magnetic Laser Engine
  // =========================================================================

  function collectPageUnderlines() {
    if (!IS_WEREAD) return [];
    const wrappers = document.querySelectorAll('.wr_underline_wrapper');
    const grouped = new Map();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    for (const w of wrappers) {
      if (!isElementVisible(w)) continue;
      const r = w.getBoundingClientRect();
      if (r.width < 5 || r.height < 4) continue;
      if (r.bottom < 12 || r.top > vh - 12 || r.right < 10 || r.left > vw - 10) continue;

      const keyEl = w.parentElement || w;
      if (!grouped.has(keyEl)) {
        grouped.set(keyEl, { parent: keyEl, rects: [] });
      }
      grouped.get(keyEl).rects.push({
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height
      });
    }

    const items = [];
    for (const entry of grouped.values()) {
      entry.rects.sort((a, b) => (Math.abs(a.top - b.top) > 6 ? a.top - b.top : a.left - b.left));
      const first = entry.rects[0];
      const left = Math.min(...entry.rects.map((x) => x.left));
      const top = Math.min(...entry.rects.map((x) => x.top));
      const right = Math.max(...entry.rects.map((x) => x.right));
      const bottom = Math.max(...entry.rects.map((x) => x.bottom));

      const hasThought = Boolean(entry.parent.querySelector('.wr_underline_thought'));
      const isMyNote = Boolean(
        entry.parent.closest('.wr_myNote') ||
        entry.parent.classList?.contains('wr_myNote') ||
        entry.parent.querySelector('.wr_underline_straight, .wr_underline_mark, .wr_underline_wave')
      );

      items.push({
        parent: entry.parent,
        rects: entry.rects,
        bounds: { left, top, right, bottom, width: right - left, height: bottom - top },
        clickX: Math.round(first.left + Math.min(28, first.width * 0.5)),
        clickY: Math.round(first.top + first.height * 0.5),
        hasThought,
        isMyNote
      });
    }

    const midX = vw * 0.5;
    const hasLeftCol = items.some((it) => it.clickX < midX - 30);
    const hasRightCol = items.some((it) => it.clickX > midX + 30);
    const dualCol = detectHorizontalMode('auto') && hasLeftCol && hasRightCol;

    items.sort((a, b) => {
      if (dualCol) {
        const colA = a.clickX < midX ? 0 : 1;
        const colB = b.clickX < midX ? 0 : 1;
        if (colA !== colB) return colA - colB;
      }
      if (Math.abs(a.bounds.top - b.bounds.top) > 10) {
        return a.bounds.top - b.bounds.top;
      }
      return a.bounds.left - b.bounds.left;
    });

    return items;
  }

  function clearUnderlineFocusOverlay() {
    const existing = document.getElementById(FOCUS_OVERLAY_ID);
    if (existing) existing.replaceChildren();
  }

  function renderUnderlineFocusOverlay(group, idx, total) {
    let overlay = document.getElementById(FOCUS_OVERLAY_ID);
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.id = FOCUS_OVERLAY_ID;
      Object.assign(overlay.style, {
        position: 'fixed',
        inset: '0',
        zIndex: '2147483643',
        pointerEvents: 'none'
      });
      document.documentElement.appendChild(overlay);
    }

    overlay.replaceChildren();
    if (!group) return;

    group.rects.forEach((r) => {
      const box = document.createElement('div');
      Object.assign(box.style, {
        position: 'fixed',
        left: `${Math.round(r.left - 4)}px`,
        top: `${Math.round(r.top - 2)}px`,
        width: `${Math.round(r.width + 8)}px`,
        height: `${Math.round(r.height + 4)}px`,
        borderRadius: '5px',
        border: '1.5px solid #2dd4bf',
        background: 'rgba(45, 212, 191, 0.14)',
        boxShadow: '0 0 12px rgba(45, 212, 191, 0.28)'
      });
      overlay.appendChild(box);
    });

    const first = group.rects[0];
    const badge = document.createElement('div');
    const kind = group.isMyNote ? '已划线' : '热门划线';
    badge.textContent = `${kind} ${idx + 1}/${total}`;
    Object.assign(badge.style, {
      position: 'fixed',
      left: `${Math.max(8, Math.round(first.left - 4))}px`,
      top: `${Math.max(8, Math.round(first.top - 22))}px`,
      padding: '2px 8px',
      borderRadius: '999px',
      background: '#0f172a',
      border: '1px solid rgba(45, 212, 191, 0.6)',
      color: '#2dd4bf',
      fontSize: '11px',
      fontWeight: '600',
      fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
      boxShadow: '0 4px 12px rgba(0, 0, 0, 0.35)'
    });
    overlay.appendChild(badge);
  }

  function simulatePointClick(x, y) {
    const overlay = document.getElementById(FOCUS_OVERLAY_ID);
    const laser = document.getElementById(LASER_DOT_ID);
    if (overlay) overlay.style.display = 'none';
    if (laser) laser.style.display = 'none';

    const target =
      document.elementFromPoint(x, y) ||
      document.querySelector('.renderTargetContainer') ||
      document.body;

    if (overlay) overlay.style.display = '';
    if (laser) laser.style.display = '';

    const init = {
      bubbles: true,
      cancelable: true,
      composed: true,
      view: window,
      clientX: x,
      clientY: y,
      screenX: x,
      screenY: y,
      button: 0,
      buttons: 1
    };

    if (typeof PointerEvent === 'function') {
      target.dispatchEvent(new PointerEvent('pointerdown', { ...init, pointerId: 1, isPrimary: true }));
    }
    target.dispatchEvent(new MouseEvent('mousedown', init));
    if (typeof PointerEvent === 'function') {
      target.dispatchEvent(new PointerEvent('pointerup', { ...init, buttons: 0, pointerId: 1, isPrimary: true }));
    }
    target.dispatchEvent(new MouseEvent('mouseup', { ...init, buttons: 0 }));
    target.dispatchEvent(new MouseEvent('click', { ...init, buttons: 0 }));
  }

  function getOpenReviewsPanel() {
    return findFirstVisible([
      '.reviews_panel',
      '.reader_floatReviewsPanel_content',
      '.readerReviewDetailPanel',
      '.reader_float_panel_reviewDetail'
    ]);
  }

  function isAnyReviewOrToolbarOpen() {
    return Boolean(
      getOpenReviewsPanel() ||
      findFirstVisible(['.reader_toolbar_container', '.review_section_toolbar_wrapper'])
    );
  }

  let pendingThought = null;
  let markPoll = null;

  function closeReviewsPanel() {
    clearTimeout(pendingThought);
    pendingThought = null;
    clearInterval(markPoll);
    if (!isAnyReviewOrToolbarOpen()) return false;

    const panel = getOpenReviewsPanel();
    const closeBtn = panel && [...panel.querySelectorAll(
      '[aria-label="关闭"], [title="关闭"], [class*="close" i]'
    )].find(isElementVisible);
    const mask = findFirstVisible([
      '.reader_float_review_with_range_panel_wrapper > [data-wr-ignore="1"]',
      '.reader_float_top_reviews_panel_wrapper > [data-wr-ignore="1"]',
      '.readerReviewDetailPanel_bg'
    ]);
    if (closeBtn || mask) {
      (closeBtn || mask).click();
    } else {
      document.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape', keyCode: 27, bubbles: true })
      );
      // Never click a guessed screen coordinate: the page edge can turn a page.
    }
    return true;
  }

  function dismissThoughts() {
    const wasPending = Boolean(pendingThought);
    const open = closeReviewsPanel();
    hidePad();
    clearUnderlineFocusOverlay();
    laserSnappedIdx = -1;
    if (!open && !wasPending) return { ok: false, reason: 'panel_closed' };
    return { ok: true, action: 'closed' };
  }

  function openAfterClose(target) {
    let attempts = 0;
    function reopen() {
      pendingThought = null;
      if (getOpenReviewsPanel()) {
        if (++attempts < 6) pendingThought = setTimeout(reopen, 50);
        else showHud('原想法仍然打开，请先关闭再换句');
        return;
      }
      if (isTypingInInput()) return;
      const current = collectPageUnderlines().find(item => item.parent === target.parent);
      if (current) simulatePointClick(current.clickX, current.clickY);
    }
    pendingThought = setTimeout(reopen, 80);
  }

  function stepUnderlineFocus(delta) {
    const items = collectPageUnderlines();
    if (!items.length) {
      showHud('本页暂无热门划线（请确认右下角已开启想法图标）');
      return { ok: false, reason: 'no_underlines' };
    }

    const reopen = Boolean(getOpenReviewsPanel() || pendingThought);
    closeReviewsPanel();

    if (focusedUnderlineIdx < 0 || focusedUnderlineIdx >= items.length) {
      focusedUnderlineIdx = delta >= 0 ? 0 : items.length - 1;
    } else {
      focusedUnderlineIdx = (focusedUnderlineIdx + delta + items.length) % items.length;
    }

    const current = items[focusedUnderlineIdx];
    renderUnderlineFocusOverlay(current, focusedUnderlineIdx, items.length);
    if (reopen) openAfterClose(current);
    showHud(`已选中划线 ${focusedUnderlineIdx + 1}/${items.length}`);
    return { ok: true, index: focusedUnderlineIdx, total: items.length };
  }

  function toggleFocusedThoughts(source) {
    if (pendingThought || isAnyReviewOrToolbarOpen()) {
      return dismissThoughts();
    }

    const items = collectPageUnderlines();
    if (!items.length) {
      showHud('本页暂无热门划线（请确认右下角已开启想法图标）');
      return { ok: false, reason: 'no_underlines' };
    }

    if (focusedUnderlineIdx < 0 || focusedUnderlineIdx >= items.length) {
      focusedUnderlineIdx = 0;
    }
    const target = items[focusedUnderlineIdx];
    renderUnderlineFocusOverlay(target, focusedUnderlineIdx, items.length);
    simulatePointClick(target.clickX, target.clickY);
    showHud(`打开书友想法 ${focusedUnderlineIdx + 1}/${items.length}${source ? ' · ' + source : ''}`);
    return { ok: true, action: 'opened', index: focusedUnderlineIdx };
  }

  function cycleThoughtsWithSingleGesture(source) {
    const items = collectPageUnderlines();
    if (!items.length) {
      showHud('本页暂无热门划线');
      return { ok: false, reason: 'no_underlines' };
    }

    const panelOpen = isAnyReviewOrToolbarOpen();
    if (!panelOpen) {
      if (focusedUnderlineIdx < 0 || focusedUnderlineIdx >= items.length) {
        focusedUnderlineIdx = 0;
      }
      const target = items[focusedUnderlineIdx];
      renderUnderlineFocusOverlay(target, focusedUnderlineIdx, items.length);
      simulatePointClick(target.clickX, target.clickY);
      showHud(`查看想法 ${focusedUnderlineIdx + 1}/${items.length}${source ? ' · ' + source : ''}`);
      return { ok: true, index: focusedUnderlineIdx };
    }

    // Panel already open: if not at last sentence, switch to next sentence's thoughts; otherwise close
    closeReviewsPanel();
    if (focusedUnderlineIdx + 1 < items.length) {
      focusedUnderlineIdx += 1;
      const nextTarget = items[focusedUnderlineIdx];
      renderUnderlineFocusOverlay(nextTarget, focusedUnderlineIdx, items.length);
      openAfterClose(nextTarget);
      showHud(`切到下一条想法 ${focusedUnderlineIdx + 1}/${items.length}`);
      return { ok: true, index: focusedUnderlineIdx };
    }

    focusedUnderlineIdx = -1;
    clearUnderlineFocusOverlay();
    showHud('已逛完本页想法 · 继续阅读');
    return { ok: true, finishedPage: true };
  }

  function scrollOpenThoughts(direction, pixels = null) {
    const panel = getOpenReviewsPanel();
    if (!panel) {
      if (pixels === null) showHud('请先打开想法');
      return { ok: false, reason: 'panel_closed' };
    }
    // Only scroll an actual viewport inside the panel. Never bubble into the book.
    let scrollEl = null;
    let maxRange = 0;
    for (const el of [panel, ...panel.querySelectorAll('div, section, ul, ol, main')]) {
      const range = el.scrollHeight - el.clientHeight;
      if (range <= maxRange || !el.clientHeight) continue;
      if (!/^(auto|scroll|overlay)$/.test(getComputedStyle(el).overflowY)) continue;
      scrollEl = el;
      maxRange = range;
    }
    if (!scrollEl) {
      if (pixels === null) showHud('当前想法区没有更多可滚动内容');
      return { ok: false, reason: 'no_scroll_area' };
    }
    const delta = pixels ?? (direction === 'down' ? 1 : -1) *
      Math.round(Math.min(420, scrollEl.clientHeight * 0.72));
    const atEdge = delta > 0 ? scrollEl.scrollTop >= maxRange - 1 : scrollEl.scrollTop <= 0;
    if (atEdge) {
      if (pixels === null) showHud(delta > 0 ? '已到评论底部' : '已到评论顶部');
      return { ok: false, reason: 'scroll_boundary' };
    }
    scrollEl.scrollBy({ top: delta, behavior: pixels === null ? 'smooth' : 'instant' });
    return { ok: true, action: 'scroll', delta };
  }

  function tryClickMarkToolbarButton() {
    const reviewMarkBtn = findFirstVisible(['.review_section_toolbar_item_underline']);
    if (reviewMarkBtn) {
      reviewMarkBtn.click();
      return 'marked';
    }

    const floatingItems = document.querySelectorAll('.reader_toolbar_container .toolbarItem');
    for (const btn of floatingItems) {
      if (!isElementVisible(btn)) continue;
      const label = (btn.innerText || btn.textContent || '').trim();
      if (/马克笔|波浪线|直线|划线/.test(label)) {
        btn.click();
        return 'marked';
      }
    }

    const alreadyDelBtn = findFirstVisible(['.review_section_toolbar_item_del_underline']);
    if (alreadyDelBtn) {
      return 'already_marked';
    }
    return null;
  }

  function markFocusedUnderline(source) {
    const immediate = tryClickMarkToolbarButton();
    if (immediate === 'marked') {
      showHud(`✨ 已同步划线这句${source ? ' · ' + source : ''}`);
      return { ok: true, status: 'marked' };
    }
    if (immediate === 'already_marked') {
      showHud('✓ 这句已经在你的划线笔记里了');
      return { ok: true, status: 'already_marked' };
    }

    const items = collectPageUnderlines();
    if (!items.length) {
      showHud('本页暂无可跟划的热门句子');
      return { ok: false, reason: 'no_underlines' };
    }

    if (focusedUnderlineIdx < 0 || focusedUnderlineIdx >= items.length) {
      focusedUnderlineIdx = 0;
    }
    const target = items[focusedUnderlineIdx];
    renderUnderlineFocusOverlay(target, focusedUnderlineIdx, items.length);
    simulatePointClick(target.clickX, target.clickY);

    let attempts = 0;
    clearInterval(markPoll);
    markPoll = setInterval(() => {
      attempts += 1;
      const res = tryClickMarkToolbarButton();
      if (res === 'marked') {
        clearInterval(markPoll);
        showHud(`✨ 已同步划线这句${source ? ' · ' + source : ''}`);
      } else if (res === 'already_marked') {
        clearInterval(markPoll);
        showHud('✓ 这句已经在你的划线笔记里了');
      } else if (attempts >= 8) {
        clearInterval(markPoll);
        showHud('已展开该句工具栏，可再次点击确认划线');
      }
    }, 75);

    return { ok: true, status: 'polling' };
  }

  function distancePointToRect(px, py, r) {
    const dx = Math.max(r.left - px, 0, px - r.right);
    const dy = Math.max(r.top - py, 0, py - r.bottom);
    return Math.hypot(dx, dy);
  }

  function nearestUnderline(items, x, y, radius) {
    let nearest = -1;
    items.forEach((group, idx) => {
      for (const rect of group.rects) {
        const distance = distancePointToRect(x, y, rect);
        if (distance < radius) {
          radius = distance;
          nearest = idx;
        }
      }
    });
    return nearest;
  }

  // The phone controls a reading cursor, never a general-purpose DOM click.
  const pad = { x: 0.5, y: 0.5, dot: null, snapped: null, timer: null };
  function hidePad() {
    clearTimeout(pad.timer);
    pad.dot?.remove();
    pad.dot = null;
    if (pad.snapped) clearUnderlineFocusOverlay();
    pad.snapped = null;
  }

  function handlePad(command, motion) {
    if (command === 'PAD_HIDE') {
      hidePad();
      return { ok: true };
    }
    const tap = command === 'PAD_TAP';
    const dx = Math.max(-1, Math.min(1, motion?.dx || 0));
    const dy = Math.max(-1, Math.min(1, motion?.dy || 0));
    if (pendingThought || isAnyReviewOrToolbarOpen()) {
      hidePad();
      if (tap || !dy || Math.abs(dx) > Math.abs(dy) * 1.5) return { ok: true };
      return scrollOpenThoughts(null, -dy * Math.min(1100, window.innerHeight * 1.2));
    }

    if (!tap) {
      pad.x = Math.max(0, Math.min(1, pad.x + dx * 1.15));
      pad.y = Math.max(0, Math.min(1, pad.y + dy * 1.15));
    }
    const px = Math.round(pad.x * (window.innerWidth - 1));
    const py = Math.round(pad.y * (window.innerHeight - 1));
    const items = collectPageUnderlines();
    const index = nearestUnderline(items, px, py, 40);
    const target = items[index];
    if (tap) {
      // Require a visible, still matching selection to avoid accidental clicks.
      if (pad.dot && (!target || pad.snapped !== target.parent)) {
        showHud('移到划线附近再轻点，或点“下一句”');
        return { ok: false, reason: 'no_target' };
      }
      if (pad.dot) focusedUnderlineIdx = index;
      hidePad();
      return toggleFocusedThoughts('手机轻点');
    }
    if (!pad.dot) {
      pad.dot = document.createElement('div');
      pad.dot.id = 'weread-remote-pad-cursor';
      pad.dot.style.cssText = 'position:fixed;pointer-events:none;z-index:2147483647;width:16px;height:16px;transform:translate(-50%,-50%);border:2px solid white;border-radius:50%;box-shadow:0 1px 8px #0f172a99';
      document.documentElement.appendChild(pad.dot);
    }
    pad.dot.style.left = px + 'px';
    pad.dot.style.top = py + 'px';
    pad.dot.style.background = target ? '#14b8a6' : '#334155';
    if (target) {
      focusedUnderlineIdx = index;
      if (target.parent !== pad.snapped) renderUnderlineFocusOverlay(target, index, items.length);
    } else {
      clearUnderlineFocusOverlay();
    }
    pad.snapped = target?.parent || null;
    clearTimeout(pad.timer);
    pad.timer = setTimeout(hidePad, 4000);
    return { ok: true };
  }

  function handleLaserCursor(data) {
    if (pad.dot && data.visible) return;
    let dot = document.getElementById(LASER_DOT_ID);
    if (!data.visible) {
      if (dot) dot.style.opacity = '0';
      wasLaserPinching = false;
      return;
    }

    if (!dot) {
      dot = document.createElement('div');
      dot.id = LASER_DOT_ID;
      Object.assign(dot.style, {
        position: 'fixed',
        width: '18px',
        height: '18px',
        marginLeft: '-9px',
        marginTop: '-9px',
        borderRadius: '50%',
        border: '2px solid #2dd4bf',
        background: 'rgba(45, 212, 191, 0.25)',
        boxShadow: '0 0 14px #2dd4bf',
        zIndex: '2147483647',
        pointerEvents: 'none',
        transition: 'transform 70ms linear, background 120ms ease'
      });
      document.documentElement.appendChild(dot);
    }

    let px = Math.round(data.x * window.innerWidth);
    let py = Math.round(data.y * window.innerHeight);

    const items = collectPageUnderlines();
    const bestIdx = nearestUnderline(items, px, py, 56);

    if (bestIdx >= 0) {
      const snapped = items[bestIdx];
      px = snapped.clickX;
      py = snapped.clickY;
      if (laserSnappedIdx !== bestIdx) {
        laserSnappedIdx = bestIdx;
        focusedUnderlineIdx = bestIdx;
        renderUnderlineFocusOverlay(snapped, bestIdx, items.length);
      }
    } else if (laserSnappedIdx !== -1) {
      laserSnappedIdx = -1;
      if (!isAnyReviewOrToolbarOpen()) {
        clearUnderlineFocusOverlay();
      }
    }

    dot.style.opacity = '1';
    dot.style.left = `${px}px`;
    dot.style.top = `${py}px`;
    dot.style.background = data.pinching
      ? '#2dd4bf'
      : bestIdx >= 0
        ? 'rgba(45, 212, 191, 0.45)'
        : 'rgba(45, 212, 191, 0.2)';
    dot.style.transform = data.pinching ? 'scale(0.8)' : bestIdx >= 0 ? 'scale(1.25)' : 'scale(1)';

    if (data.pinching && !wasLaserPinching) {
      if (bestIdx >= 0) {
        const target = items[bestIdx];
        simulatePointClick(target.clickX, target.clickY);
        showHud(`🚀 激光点开想法 ${bestIdx + 1}/${items.length}`);
      } else if (isAnyReviewOrToolbarOpen()) {
        const panel = getOpenReviewsPanel();
        const pr = panel ? panel.getBoundingClientRect() : null;
        const insidePanel = pr && px >= pr.left && px <= pr.right && py >= pr.top && py <= pr.bottom;
        if (!insidePanel) {
          closeReviewsPanel();
          showHud('🚀 已关闭想法面板');
        }
      }
    }
    wasLaserPinching = Boolean(data.pinching);
  }

  // =========================================================================
  // Core Command Dispatcher
  // =========================================================================

  function executeCommand(command, source, settings = {}, motion) {
    if (command === 'PING') {
      return { ok: true, pong: true, url: location.href, isWeRead: IS_WEREAD };
    }

    if (isTypingInInput()) {
      return { ok: false, skipped: 'input_focused' };
    }

    if (command === 'PAD_MOVE' || command === 'PAD_TAP' || command === 'PAD_HIDE') {
      if (!IS_WEREAD) {
        if (command === 'PAD_TAP') showHud('划线触控板仅支持微信读书');
        return { ok: false, skipped: 'not_weread' };
      }
      return handlePad(command, motion);
    }
    if (pad.dot) hidePad();

    // WeRead underline & thoughts commands
    if (
      command === 'NEXT_UNDERLINE' ||
      command === 'PREV_UNDERLINE' ||
      command === 'CLOSE_THOUGHTS' ||
      command === 'TOGGLE_THOUGHTS' ||
      command === 'CYCLE_THOUGHTS' ||
      command === 'SCROLL_THOUGHTS_DOWN' ||
      command === 'SCROLL_THOUGHTS_UP' ||
      command === 'MARK_UNDERLINE'
    ) {
      if (!IS_WEREAD) {
        showHud('划线与书友想法仅支持微信读书网页版');
        return { ok: false, skipped: 'not_weread' };
      }
      if (command === 'CLOSE_THOUGHTS') return dismissThoughts();
      if (command === 'NEXT_UNDERLINE') return stepUnderlineFocus(1);
      if (command === 'PREV_UNDERLINE') return stepUnderlineFocus(-1);
      if (command === 'TOGGLE_THOUGHTS') return toggleFocusedThoughts(source);
      if (command === 'CYCLE_THOUGHTS') return cycleThoughtsWithSingleGesture(source);
      if (command === 'SCROLL_THOUGHTS_DOWN') return scrollOpenThoughts('down');
      if (command === 'SCROLL_THOUGHTS_UP') return scrollOpenThoughts('up');
      if (command === 'MARK_UNDERLINE') return markFocusedUnderline(source);
    }

    const now = Date.now();
    const cooldownMs = typeof settings.cooldownMs === 'number' ? settings.cooldownMs : 350;
    if (now - lastActionAt < cooldownMs) {
      return { ok: false, skipped: 'cooldown' };
    }
    lastActionAt = now;

    // Keep the book stationary while reading reviews, including headset and tilt commands.
    if (IS_WEREAD && (pendingThought || isAnyReviewOrToolbarOpen())) {
      const down = command === 'NEXT_PAGE' || command === 'SCROLL_DOWN';
      return scrollOpenThoughts(down ? 'down' : 'up');
    }
    if (IS_WEREAD) {
      focusedUnderlineIdx = -1;
      clearUnderlineFocusOverlay();
    }

    const horizontal = detectHorizontalMode(settings.pageMode || 'auto');
    const scrollRatio = typeof settings.scrollRatio === 'number' ? settings.scrollRatio : 0.82;
    const autoNextChapter = settings.autoNextChapter !== false;
    let method = '';
    let customHudLabel = '';

    if (command === 'SCROLL_DOWN' || command === 'SCROLL_UP') {
      const container = IS_WEREAD ? getWeReadScrollContainer() : findBestScrollContainer();
      const viewportH = container === document.documentElement || container === document.body
        ? window.innerHeight
        : container.clientHeight || window.innerHeight;
      const delta = Math.round(viewportH * scrollRatio) * (command === 'SCROLL_DOWN' ? 1 : -1);
      container.scrollBy({ top: delta, behavior: 'smooth' });
      method = 'scroll';
    } else if (IS_WEREAD && horizontal) {
      if (command === 'NEXT_PAGE') {
        const btn = findFirstVisible([
          '.renderTarget_pager_button_right',
          '.renderTarget_pager_button.right'
        ]);
        if (btn) {
          btn.click();
          method = 'button_right';
        } else {
          dispatchArrowKey('next');
          method = 'key_right';
        }
      } else if (command === 'PREV_PAGE') {
        const btn = findFirstVisible([
          '.renderTarget_pager_button_left',
          '.renderTarget_pager_button.left'
        ]);
        if (btn) {
          btn.click();
          method = 'button_left';
        } else {
          dispatchArrowKey('prev');
          method = 'key_left';
        }
      }
    } else if (IS_WEREAD) {
      const container = getWeReadScrollContainer();
      if (command === 'NEXT_PAGE') {
        const nearBottom = container.scrollTop + container.clientHeight >= container.scrollHeight - 40;
        if (nearBottom && autoNextChapter) {
          const nextChapterBtn = findFirstVisible(['.readerFooter_button']);
          if (nextChapterBtn) {
            nextChapterBtn.click();
            method = 'next_chapter_button';
            customHudLabel = '下一章 →';
          }
        }
        if (!method) {
          container.scrollBy({ top: Math.round(window.innerHeight * scrollRatio), behavior: 'smooth' });
          method = 'scroll_down';
        }
      } else if (command === 'PREV_PAGE') {
        container.scrollBy({ top: -Math.round(window.innerHeight * scrollRatio), behavior: 'smooth' });
        method = 'scroll_up';
      }
    } else {
      const container = findBestScrollContainer();
      const viewportH = container === document.documentElement || container === document.body
        ? window.innerHeight
        : container.clientHeight || window.innerHeight;

      if (command === 'NEXT_PAGE') {
        lastTopHitAt = 0;
        const nearBottom = container.scrollTop + viewportH >= container.scrollHeight - 48;
        if (nearBottom && autoNextChapter) {
          const nextBtn = findNovelChapterControl('next');
          if (nextBtn) {
            nextBtn.click();
            method = 'novel_next_chapter';
            customHudLabel = '下一章 →';
          } else {
            dispatchArrowKey('next');
            method = 'novel_key_next';
            customHudLabel = '尝试下一章 →';
          }
        } else {
          container.scrollBy({ top: Math.round(viewportH * scrollRatio), behavior: 'smooth' });
          method = 'novel_scroll_down';
        }
      } else if (command === 'PREV_PAGE') {
        const atTop = container.scrollTop <= 12;
        if (atTop && autoNextChapter) {
          if (now - lastTopHitAt <= 2500) {
            lastTopHitAt = 0;
            const prevBtn = findNovelChapterControl('prev');
            if (prevBtn) {
              prevBtn.click();
              method = 'novel_prev_chapter';
            } else {
              dispatchArrowKey('prev');
              method = 'novel_key_prev';
            }
            customHudLabel = '← 上一章';
          } else {
            lastTopHitAt = now;
            method = 'novel_top_hint';
            customHudLabel = '已到章首 · 再按一次回上一章';
          }
        } else {
          lastTopHitAt = 0;
          container.scrollBy({ top: -Math.round(viewportH * scrollRatio), behavior: 'smooth' });
          method = 'novel_scroll_up';
        }
      }
    }

    const label = customHudLabel || ACTION_LABELS[command];
    if (settings.hudEnabled !== false && label) {
      const sourceText = source ? ` · ${source}` : '';
      showHud(`${label}${sourceText}`);
    }

    return { ok: true, command, method, horizontal, isWeRead: IS_WEREAD };
  }

  function applyWidgetCollapsedStyle(frame, collapsed) {
    if (collapsed) {
      Object.assign(frame.style, {
        width: '42px',
        height: '42px',
        borderRadius: '21px'
      });
    } else {
      Object.assign(frame.style, {
        width: '220px',
        height: '210px',
        borderRadius: '14px'
      });
    }
  }

  function syncCameraWidget(enabled) {
    const existing = document.getElementById(CAM_FRAME_ID);
    if (!enabled) {
      if (existing) existing.remove();
      handleLaserCursor({ visible: false });
      return;
    }
    if (existing) return;

    const frame = document.createElement('iframe');
    frame.id = CAM_FRAME_ID;
    frame.allow = 'camera';
    frame.src = chrome.runtime.getURL('pages/camera-widget.html');
    Object.assign(frame.style, {
      position: 'fixed',
      right: '20px',
      bottom: '70px',
      zIndex: '2147483645',
      border: '1px solid rgba(45, 212, 191, 0.35)',
      background: '#0b1120',
      boxShadow: '0 12px 32px rgba(0, 0, 0, 0.45)',
      transition: 'width 180ms ease, height 180ms ease, border-radius 180ms ease'
    });
    applyWidgetCollapsedStyle(frame, false);
    document.documentElement.appendChild(frame);
  }

  document.addEventListener('visibilitychange', () => {
    const frame = document.getElementById(CAM_FRAME_ID);
    if (frame?.contentWindow) {
      frame.contentWindow.postMessage(
        { source: 'weread-remote-host', type: 'HOST_VISIBILITY', hidden: document.hidden },
        '*'
      );
    }
  });

  window.addEventListener('message', (event) => {
    if (event.origin !== EXTENSION_ORIGIN) return;
    const data = event.data;
    if (!data || data.source !== 'weread-remote-camera-widget') return;

    if (data.type === 'LASER_CURSOR') {
      handleLaserCursor(data);
      return;
    }

    const frame = document.getElementById(CAM_FRAME_ID);
    if (!frame) return;

    if (data.type === 'SET_COLLAPSED') {
      applyWidgetCollapsedStyle(frame, Boolean(data.collapsed));
    } else if (data.type === 'CLOSE_WIDGET') {
      handleLaserCursor({ visible: false });
      chrome.storage.local.get('settings', ({ settings }) => {
        if (settings && settings.cameraEnabled) {
          chrome.storage.local.set({ settings: { ...settings, cameraEnabled: false } });
        }
      });
      frame.remove();
    }
  });

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (!message || !message.type) return false;

    if (message.type === 'EXECUTE_PAGE_ACTION') {
      const result = executeCommand(message.command, message.source, message.settings, message.motion);
      const report = () => {
        const reviewsOpen = IS_WEREAD && Boolean(getOpenReviewsPanel());
        if (result.action === 'closed') {
          if (reviewsOpen) {
            showHud('未能关闭想法，请点击面板的关闭键');
            sendResponse({ ok: false, reason: 'close_failed', reviewsOpen });
            return;
          }
          showHud('已关闭想法 · 返回阅读');
        }
        sendResponse({ ...result, reviewsOpen });
      };
      // Wait briefly for WeRead to mount or dismiss a panel before reporting the mode.
      if (result.ok && ['PAD_TAP', 'TOGGLE_THOUGHTS', 'CLOSE_THOUGHTS', 'NEXT_UNDERLINE',
        'PREV_UNDERLINE', 'CYCLE_THOUGHTS', 'MARK_UNDERLINE'].includes(message.command)) {
        setTimeout(report, pendingThought ? 450 : 300);
      } else {
        report();
      }
      return true;
    }

    if (message.type === 'SYNC_CAMERA_WIDGET') {
      syncCameraWidget(Boolean(message.enabled));
      sendResponse({ ok: true });
      return true;
    }

    return false;
  });

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes.settings) return;
    const nextSettings = changes.settings.newValue;
    if (nextSettings) {
      syncCameraWidget(Boolean(nextSettings.cameraEnabled));
      if (!nextSettings.laserPointerEnabled) {
        handleLaserCursor({ visible: false });
      }
    }
  });

  chrome.storage.local.get('settings', ({ settings }) => {
    if (settings && settings.cameraEnabled) {
      syncCameraWidget(true);
    }
  });
})();
