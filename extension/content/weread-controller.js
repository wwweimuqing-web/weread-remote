(function () {
  if (window.__WEREAD_REMOTE_CONTROLLER__) return;
  window.__WEREAD_REMOTE_CONTROLLER__ = true;

  const CAM_FRAME_ID = 'weread-remote-cam-frame';
  const HUD_ID = 'weread-remote-hud';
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
      if (el.id === HUD_ID || el.id === CAM_FRAME_ID) continue;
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
        background: 'rgba(15, 23, 42, 0.82)',
        backdropFilter: 'blur(10px)',
        webkitBackdropFilter: 'blur(10px)',
        border: '1px solid rgba(45, 212, 191, 0.35)',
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
    }, 750);
  }

  function executeCommand(command, source, settings = {}) {
    if (command === 'PING') {
      return { ok: true, pong: true, url: location.href, isWeRead: IS_WEREAD };
    }

    if (isTypingInInput()) {
      return { ok: false, skipped: 'input_focused' };
    }

    const now = Date.now();
    const cooldownMs = typeof settings.cooldownMs === 'number' ? settings.cooldownMs : 350;
    if (now - lastActionAt < cooldownMs) {
      return { ok: false, skipped: 'cooldown' };
    }
    lastActionAt = now;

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
      // Universal web novel / long-form article engine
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
    const frame = document.getElementById(CAM_FRAME_ID);
    if (!frame) return;

    if (data.type === 'SET_COLLAPSED') {
      applyWidgetCollapsedStyle(frame, Boolean(data.collapsed));
    } else if (data.type === 'CLOSE_WIDGET') {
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
      const result = executeCommand(message.command, message.source, message.settings);
      sendResponse(result);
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
    }
  });

  chrome.storage.local.get('settings', ({ settings }) => {
    if (settings && settings.cameraEnabled) {
      syncCameraWidget(true);
    }
  });
})();
