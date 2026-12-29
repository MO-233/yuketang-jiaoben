// ==UserScript==
// @name         雨课堂刷课助手
// @namespace    http://tampermonkey.net/
// @version      3.0.10
// @description  针对雨课堂视频进行自动播放，配置AI自动答题
// @author       风之子
// @license      GPL3
// @match        *://*.yuketang.cn/*
// @match        *://*.gdufemooc.cn/*
// @run-at       document-start
// @icon         http://yuketang.cn/favicon.ico
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        window.focus
// @connect      api.openai.com
// @connect      api.moonshot.cn
// @connect      api.deepseek.com
// @connect      dashscope.aliyuncs.com
// @connect      api.anthropic.com
// @connect      *
// @connect      cdn.jsdelivr.net
// @connect      unpkg.com
// @require      https://cdnjs.cloudflare.com/ajax/libs/html2canvas/1.4.1/html2canvas.min.js
// @require      https://unpkg.com/tesseract.js@v2.1.0/dist/tesseract.min.js
// @downloadURL https://update.greasyfork.org/scripts/466651/%E9%9B%A8%E8%AF%BE%E5%A0%82%E5%88%B7%E8%AF%BE%E5%8A%A9%E6%89%8B.user.js
// @updateURL https://update.greasyfork.org/scripts/466651/%E9%9B%A8%E8%AF%BE%E5%A0%82%E5%88%B7%E8%AF%BE%E5%8A%A9%E6%89%8B.meta.js
// ==/UserScript==

(() => {
  'use strict';

  let panel; // UI 面板实例后置初始化

  // ---- 脚本配置，用户可修改 ----
  const Config = {
    version: '3.0.10',     // 版本号
    playbackRate: 2,      // 视频播放默认倍速
    pptInterval: 3000,    // ppt翻页间隔
    storageKeys: {        // 使用者勿动
      progress: '[雨课堂脚本]刷课进度信息',
      ai: 'ykt_ai_conf',
      proClassCount: 'pro_lms_classCount',
      feature: 'ykt_feature_conf', // 是否开启AI作答/自动评论
      rate: 'ykt_rate_conf',       // 视频倍速配置（1 或 2）
      pendingAutoStart: 'ykt_pending_auto_start',
      directoryUrls: 'ykt_directory_urls'
    }
  };

  const Utils = {
    // 短暂睡眠，等待网页加载
    sleep: (ms = 1000) => new Promise(resolve => setTimeout(resolve, ms)),
    // 将一个 JSON 字符串解析为 JavaScript 对象
    safeJSONParse(value, fallback) {
      try {
        return JSON.parse(value);
      } catch (_) {
        return fallback;
      }
    },
    // 每隔一段时间检查某个条件是否满足（通过 checker 函数），如果满足就成功返回；如果超时仍未满足，就失败返回
    poll(checker, { interval = 1000, timeout = 20000 } = {}) {
      return new Promise(resolve => {
        const start = Date.now();
        const timer = setInterval(() => {
          if (checker()) {
            clearInterval(timer);
            resolve(true);
            return;
          }
          if (Date.now() - start > timeout) {
            clearInterval(timer);
            resolve(false);
          }
        }, interval);
      });
    },
    // 使用UI课程完成度来判别是否完成课程
    isProgressDone(text) {
      if (!text) return false;
      return /100(?:\.0+)?%|已完成/.test(String(text));
    },
    isGreenColor(colorStr) {
      if (!colorStr) return false;
      const s = String(colorStr).trim().toLowerCase();
      if (!s || s === 'none' || s === 'transparent' || s === 'currentcolor') return false;
      let r = 0, g = 0, b = 0, a = 1;
      const rgbMatch = s.match(/^rgba?\(\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)\s*[,\s]\s*(\d+(?:\.\d+)?)(?:\s*[,/]\s*(\d+(?:\.\d+)?))?\s*\)$/);
      if (rgbMatch) {
        r = Number(rgbMatch[1]);
        g = Number(rgbMatch[2]);
        b = Number(rgbMatch[3]);
        a = rgbMatch[4] !== undefined ? Number(rgbMatch[4]) : 1;
      } else {
        const hexMatch = s.match(/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/);
        if (!hexMatch) return false;
        let hex = hexMatch[1];
        if (hex.length === 3) {
          hex = hex.split('').map(ch => ch + ch).join('');
        }
        r = parseInt(hex.slice(0, 2), 16);
        g = parseInt(hex.slice(2, 4), 16);
        b = parseInt(hex.slice(4, 6), 16);
        if (hex.length === 8) a = parseInt(hex.slice(6, 8), 16) / 255;
      }
      if (a <= 0.1) return false;
      return g >= 110 && (g - r) >= 25 && (g - b) >= 20;
    },
    inspectCompletionFromVue(el) {
      if (!el) return null;
      const boolKeys = [
        'is_finished', 'isFinished', 'finished',
        'is_done', 'isDone', 'done',
        'is_completed', 'isCompleted', 'completed',
        'is_learned', 'isLearned'
      ];
      const rateKeys = ['finish_rate', 'finishRate', 'completion_rate', 'completionRate', 'rate'];
      const progressKeys = ['progress', 'percent', 'study_progress', 'watch_progress'];
      const statusKeys = ['status', 'status_text', 'statusText'];
      const nestedKeys = ['item', 'leaf', 'node', 'data', 'info', 'course'];

      const checkObj = obj => {
        if (!obj || typeof obj !== 'object') return null;
        for (const k of boolKeys) {
          if (typeof obj[k] === 'boolean') return obj[k];
        }
        for (const k of rateKeys) {
          if (typeof obj[k] === 'number' && Number.isFinite(obj[k])) {
            return obj[k] >= 0.995;
          }
        }
        for (const k of progressKeys) {
          if (typeof obj[k] === 'number' && Number.isFinite(obj[k])) {
            if (obj[k] >= 100) return true;
            if (obj[k] === 0) return false;
          }
        }
        for (const k of statusKeys) {
          const val = obj[k];
          if (typeof val === 'string') {
            if (/已完成|已读|100%/.test(val)) return true;
            if (/未开始|未完成|进行中/.test(val)) return false;
          }
        }
        return null;
      };

      const expandCandidates = rootObj => {
        const list = [];
        if (!rootObj || typeof rootObj !== 'object') return list;
        list.push(rootObj);
        for (const nk of nestedKeys) {
          try {
            const sub = rootObj[nk];
            if (sub && typeof sub === 'object') list.push(sub);
          } catch (_) {
            // ignore getter errors
          }
        }
        return list;
      };

      const targets = [el, el.firstElementChild, el.parentElement].filter(Boolean);
      for (const node of targets) {
        const sources = [];
        try {
          if (node.__vueParentComponent?.props) sources.push(node.__vueParentComponent.props);
          if (node.__vueParentComponent?.setupState) sources.push(node.__vueParentComponent.setupState);
          if (node.__vnode?.props) sources.push(node.__vnode.props);
          if (node.__vue__?.$props) sources.push(node.__vue__.$props);
          if (node.__vue__?.$data) sources.push(node.__vue__.$data);
        } catch (_) {
          // ignore access errors
        }
        for (const src of sources) {
          for (const cand of expandCandidates(src)) {
            const res = checkObj(cand);
            if (res !== null) return res;
          }
        }
      }
      return null;
    },
    detectElementCompletion(el) {
      if (!el) return { completed: false, reason: 'none' };

      // 1. 优先检查 Vue 组件属性/状态
      const vueResult = this.inspectCompletionFromVue(el);
      if (vueResult !== null) {
        return { completed: vueResult, reason: 'vue' };
      }

      // 2. 检查文本与语义属性
      const allNodes = [el, ...el.querySelectorAll('*')];
      const textParts = [el.innerText || ''];
      for (const node of allNodes) {
        const dataFinished = node.getAttribute?.('data-finished');
        const dataCompleted = node.getAttribute?.('data-completed');
        const dataDone = node.getAttribute?.('data-done');
        if (dataFinished === 'true' || dataCompleted === 'true' || dataDone === 'true') {
          return { completed: true, reason: 'text-or-attr' };
        }
        for (const attr of ['title', 'aria-label', 'alt', 'data-status', 'data-state']) {
          const val = node.getAttribute?.(attr);
          if (val) textParts.push(val);
        }
      }
      const combinedText = textParts.join(' ').replace(/\s+/g, ' ').trim();
      if (/未开始|未完成|未读|进行中|待完成|待学习/.test(combinedText)) {
        return { completed: false, reason: 'text-incomplete' };
      }
      const pctMatch = combinedText.match(/(\d+(?:\.\d+)?)\s*%/);
      if (pctMatch) {
        return { completed: Number(pctMatch[1]) >= 100, reason: 'percent' };
      }
      if (/已完成|已读|已学完|已通过/.test(combinedText)) {
        return { completed: true, reason: 'text-or-attr' };
      }

      // 3. 检查自身与子元素的类名、SVG <use> 与 <img> src
      const positiveRe = /yiwancheng|wancheng|finish|complete|done|success|passed|checked|check-circle|circle-check|el-icon-check|el-icon-success|icon-gou|icon-duihao|icon-zhengque|learned|studied|watched/i;
      const negativeRe = /weiwancheng|unfinish|incomplete|not-done|undone|uncheck|unfinished|in-progress|doing|not-start/i;
      for (const node of allNodes) {
        const cls = typeof node.className === 'string'
          ? node.className
          : String(node.getAttribute?.('class') || '');
        if (cls && positiveRe.test(cls) && !negativeRe.test(cls)) {
          return { completed: true, reason: 'class-or-icon' };
        }
        const tag = (node.tagName || '').toLowerCase();
        if (tag === 'use') {
          const href = `${node.getAttribute('xlink:href') || ''} ${node.getAttribute('href') || ''}`;
          if (href && positiveRe.test(href) && !negativeRe.test(href)) {
            return { completed: true, reason: 'class-or-icon' };
          }
        } else if (tag === 'img') {
          const src = node.getAttribute('src') || '';
          if (src && positiveRe.test(src) && !negativeRe.test(src)) {
            return { completed: true, reason: 'class-or-icon' };
          }
        }
      }

      // 4. 检查可见状态图标/SVG 是否呈绿色
      const typeOnlyRe = /video|shipin|audio|yinpin|exercise|zuoye|doc|ppt|pdf|tuwen/i;
      const statusHintRe = /status|check|done|finish|complete|success/i;
      const iconSelector = 'svg, svg path, svg circle, i, [class*="status"], [class*="state"], [class*="icon"], [class*="check"], [class*="dot"], [class*="circle"]';
      const iconNodes = el.querySelectorAll(iconSelector);
      const view = el.ownerDocument?.defaultView || window;
      for (const node of iconNodes) {
        const ownerClass = typeof node.className === 'string'
          ? node.className
          : String(node.getAttribute?.('class') || '');
        const parentClass = node.parentElement
          ? (typeof node.parentElement.className === 'string'
            ? node.parentElement.className
            : String(node.parentElement.getAttribute?.('class') || ''))
          : '';
        const ctxClass = `${ownerClass} ${parentClass}`;
        if (typeOnlyRe.test(ctxClass) && !statusHintRe.test(ctxClass)) continue;

        const rect = node.getBoundingClientRect();
        if (rect.width === 0 && rect.height === 0) continue;

        const style = view.getComputedStyle(node);
        if (style.display === 'none' || style.visibility === 'hidden') continue;

        const colors = [
          style.color,
          style.fill,
          style.stroke,
          style.backgroundColor,
          node.getAttribute?.('fill'),
          node.getAttribute?.('stroke')
        ];
        if (colors.some(c => this.isGreenColor(c))) {
          return { completed: true, reason: 'green-icon' };
        }
      }

      return { completed: false, reason: 'none' };
    },
    // 主要是规避firefox会创建多个iframe的问题
    inIframe() {
      return window.top !== window.self;
    },
    // 下滑到最底部，触发课程加载
    scrollToBottom(containerSelector) {
      const el = document.querySelector(containerSelector);
      if (el) el.scrollTop = el.scrollHeight;
    },
    async clickAndCaptureOpen(targetEl) {
      const beforeHref = location.href;
      let capturedUrl = '';
      const origWinOpen = window.open;
      const origUnsafeOpen = (typeof unsafeWindow !== 'undefined' && unsafeWindow && unsafeWindow !== window)
        ? unsafeWindow.open
        : null;
      const interceptor = function (url, ...args) {
        if (url) {
          try {
            capturedUrl = new URL(String(url), location.href).href;
          } catch (_) {
            capturedUrl = String(url);
          }
          return null;
        }
        return origUnsafeOpen ? origUnsafeOpen.apply(this, [url, ...args]) : origWinOpen.apply(this, [url, ...args]);
      };
      try {
        window.open = interceptor;
        if (origUnsafeOpen) unsafeWindow.open = interceptor;
        targetEl.click();
        await this.sleep(800);
      } finally {
        window.open = origWinOpen;
        if (origUnsafeOpen) unsafeWindow.open = origUnsafeOpen;
      }
      if (capturedUrl) return { status: 'open-captured', url: capturedUrl };
      if (location.href !== beforeHref) return { status: 'same-tab' };
      return { status: 'stayed' };
    },
    getCurrentClassroomId() {
      const query = new URLSearchParams(location.search);
      const queryId = query.get('classroom_id');
      if (queryId) return queryId;

      const path = location.pathname;
      return path.match(/^\/ai-workspace\/lms-graph\/([^/]+)/)?.[1]
        || path.match(/^\/v2\/web\/studentLog\/([^/]+)/)?.[1]
        || path.match(/\/(\d+)\/studycontent\/?$/)?.[1]
        || path.match(/^\/pro\/lms\/[^/]+\/(\d+)/)?.[1]
        || '';
    },
    returnUrl() { // 得到课程目录页的url
      if (
        location.pathname.includes('/v2/web/studentLog/')
        || (location.pathname.includes('/pro/lms/') && location.pathname.includes('/studycontent'))
      ) {
        return location.href;
      }
      return '';
    },
    isSupportedLearningPage() {
      const path = location.pathname;
      return path.includes('/ai-workspace/lms-graph/')
        || path.includes('/v2/web/')
        || path.includes('/pro/lms/');
    },
    waitForMountTarget(timeout = 15000) {
      const getTarget = () => document.body || document.documentElement;
      const existing = getTarget();
      if (existing) return Promise.resolve(existing);

      return new Promise(resolve => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          observer.disconnect();
          clearTimeout(timer);
          resolve(getTarget());
        };
        const observer = new MutationObserver(() => {
          if (getTarget()) finish();
        });
        observer.observe(document, { childList: true, subtree: true });
        document.addEventListener('DOMContentLoaded', finish, { once: true });
        window.addEventListener('load', finish, { once: true });
        const timer = setTimeout(finish, timeout);
      });
    },
    async getDDL() {
      const element = document.querySelector('video') || document.querySelector('audio');

      const fallback = 180_000;
      if (!element) return fallback;

      let duration = Number(element.duration);
      if (!Number.isFinite(duration) || duration <= 0) {
        await new Promise(resolve => element.addEventListener('loadedmetadata', resolve, { once: true }));
        duration = Number(element.duration);
      }

      const elementDurationMs = duration * 1000;               // 转为秒
      const timeout = Math.max(elementDurationMs * 3, 10_000); // 至少 10 秒（防极短视频）;
      return timeout;
    },
    // 关闭雨课堂的挂机/离开检测弹窗，避免遮罩拦截刷课流程
    dismissPopups() {
      const wrappers = document.querySelectorAll('.el-dialog__wrapper, .el-message-box__wrapper');
      for (const wrapper of wrappers) {
        const style = getComputedStyle(wrapper);
        const rect = wrapper.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0) continue;
        const text = wrapper.innerText || '';
        const buttons = [...wrapper.querySelectorAll('button')];
        const clickBtn = label => {
          const btn = buttons.find(b => (b.innerText || '').trim().includes(label));
          if (btn) btn.click();
        };
        if (text.includes('好好学习') || text.includes('继续观看')) {
          clickBtn('继续观看');
        } else if (text.includes('报告老师')) {
          clickBtn('取消');
        }
      }
    }
  };

  // ---- 存储工具 ----
  const Store = {
    getProgress(url) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {}) || { url: { outside: 0, inside: 0 } };
      if (!all[url]) {
        all[url] = { outside: 0, inside: 0 };
        localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
      }
      return { all, current: all[url] };
    },
    setProgress(url, outside, inside = 0) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {});
      all[url] = { outside, inside };
      localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
    },
    removeProgress(url) {
      const raw = localStorage.getItem(Config.storageKeys.progress);
      const all = Utils.safeJSONParse(raw, {});
      delete all[url];
      localStorage.setItem(Config.storageKeys.progress, JSON.stringify(all));
    },
    getAIConf() {
      const raw = localStorage.getItem(Config.storageKeys.ai);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      const conf = {
        url: saved.url ?? "https://api.deepseek.com/chat/completions",
        key: saved.key ?? "sk-xxxxxxx",
        model: saved.model ?? "deepseek-chat",
        apiFormat: saved.apiFormat ?? "openai", // openai 或 anthropic
        authMethod: saved.authMethod ?? "bearer", // bearer 或 x-api-key
      };
      localStorage.setItem(Config.storageKeys.ai, JSON.stringify(conf));
      return conf;
    },
    setAIConf(conf) {
      localStorage.setItem(Config.storageKeys.ai, JSON.stringify(conf));
    },
    getProClassCount() {
      const value = localStorage.getItem(Config.storageKeys.proClassCount);
      return value ? Number(value) : 1;
    },
    setProClassCount(count) {
      localStorage.setItem(Config.storageKeys.proClassCount, count);
    },
    getFeatureConf() {
      const raw = localStorage.getItem(Config.storageKeys.feature);
      const saved = Utils.safeJSONParse(raw, {}) || {};
      const conf = {
        autoAI: saved.autoAI ?? false,
        autoCommentGraphic: saved.autoCommentGraphic ?? false,
        autoCommentDiscussion: saved.autoCommentDiscussion ?? saved.autoComment ?? false,
      };
      localStorage.setItem(Config.storageKeys.feature, JSON.stringify(conf));
      return conf;
    },
    setFeatureConf(conf) {
      localStorage.setItem(Config.storageKeys.feature, JSON.stringify(conf));
    },
    getPlaybackRate() {
      const raw = localStorage.getItem(Config.storageKeys.rate);
      const val = Number(raw);
      return val === 1 ? 1 : (val === 2 ? 2 : Config.playbackRate);
    },
    setPlaybackRate(rate) {
      const normalized = Number(rate) === 1 ? 1 : 2;
      localStorage.setItem(Config.storageKeys.rate, String(normalized));
    },
    getPendingAutoStart() {
      const raw = localStorage.getItem(Config.storageKeys.pendingAutoStart);
      const saved = Utils.safeJSONParse(raw, null);
      if (!saved || !saved.classroomId || !saved.ts) return null;
      if (Date.now() - saved.ts > 30 * 60 * 1000) {
        localStorage.removeItem(Config.storageKeys.pendingAutoStart);
        return null;
      }
      return saved;
    },
    setPendingAutoStart(classroomId = '', returnUrl = '') {
      if (!classroomId) return;
      const prev = this.getPendingAutoStart() || {};
      localStorage.setItem(Config.storageKeys.pendingAutoStart, JSON.stringify({
        classroomId,
        returnUrl: returnUrl || prev.returnUrl || '',
        ts: Date.now()
      }));
    },
    clearPendingAutoStart() {
      localStorage.removeItem(Config.storageKeys.pendingAutoStart);
    },
    getDirectoryUrl(classroomId = '') {
      if (!classroomId) return '';
      const raw = localStorage.getItem(Config.storageKeys.directoryUrls);
      const map = Utils.safeJSONParse(raw, {}) || {};
      return typeof map[classroomId] === 'string' ? map[classroomId] : '';
    },
    setDirectoryUrl(classroomId = '', url = '') {
      if (!classroomId || !url) return;
      const raw = localStorage.getItem(Config.storageKeys.directoryUrls);
      const map = Utils.safeJSONParse(raw, {}) || {};
      map[classroomId] = url;
      localStorage.setItem(Config.storageKeys.directoryUrls, JSON.stringify(map));
    },
  };

  // ---- 本轮扫描会话追踪（防无限重试） ----
  const SessionTracker = {
    getKey(classroomId = '') {
      const id = classroomId || Utils.getCurrentClassroomId() || location.pathname;
      return `ykt_session_tracker_${id}`;
    },
    load(classroomId = '') {
      const raw = sessionStorage.getItem(this.getKey(classroomId));
      const data = Utils.safeJSONParse(raw, null);
      if (!data || typeof data !== 'object') {
        return { attempts: {}, skipped: {} };
      }
      return {
        attempts: data.attempts && typeof data.attempts === 'object' ? data.attempts : {},
        skipped: data.skipped && typeof data.skipped === 'object' ? data.skipped : {}
      };
    },
    save(data, classroomId = '') {
      try {
        sessionStorage.setItem(this.getKey(classroomId), JSON.stringify(data));
      } catch (_) {
        // ignore storage quota errors
      }
    },
    getAttempts(itemKey, classroomId = '') {
      if (!itemKey) return 0;
      const data = this.load(classroomId);
      return Number(data.attempts[itemKey] || 0);
    },
    incrementAttempt(itemKey, classroomId = '') {
      if (!itemKey) return 0;
      const data = this.load(classroomId);
      const next = Number(data.attempts[itemKey] || 0) + 1;
      data.attempts[itemKey] = next;
      this.save(data, classroomId);
      return next;
    },
    isSkipped(itemKey, classroomId = '') {
      if (!itemKey) return false;
      const data = this.load(classroomId);
      return Boolean(data.skipped[itemKey]);
    },
    markSkipped(itemKey, reason = 'skipped', classroomId = '') {
      if (!itemKey) return;
      const data = this.load(classroomId);
      data.skipped[itemKey] = reason || true;
      this.save(data, classroomId);
    },
    clear(classroomId = '') {
      try {
        sessionStorage.removeItem(this.getKey(classroomId));
      } catch (_) {
        // ignore
      }
    }
  };

  // ---- 桌面通知与提示音 ----
  const Notifier = {
    audioCtx: null,
    wavDataUrl: '',
    unlock() {
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          if (!this.audioCtx) this.audioCtx = new AudioCtx();
          if (this.audioCtx.state === 'suspended') {
            this.audioCtx.resume().catch(() => { });
          }
        }
      } catch (_) {
        // ignore audio init errors
      }
      try {
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
          Notification.requestPermission().catch(() => { });
        }
      } catch (_) {
        // ignore notification permission errors
      }
    },
    buildChimeWavDataUrl() {
      if (this.wavDataUrl) return this.wavDataUrl;
      const sampleRate = 22050;
      const notes = [880, 1175, 1397];
      const noteSec = 0.22;
      const totalSamples = Math.floor(sampleRate * noteSec * notes.length);
      const buffer = new ArrayBuffer(44 + totalSamples * 2);
      const view = new DataView(buffer);
      const writeStr = (off, str) => {
        for (let i = 0; i < str.length; i++) view.setUint8(off + i, str.charCodeAt(i));
      };
      writeStr(0, 'RIFF');
      view.setUint32(4, 36 + totalSamples * 2, true);
      writeStr(8, 'WAVE');
      writeStr(12, 'fmt ');
      view.setUint32(16, 16, true);
      view.setUint16(20, 1, true);
      view.setUint16(22, 1, true);
      view.setUint32(24, sampleRate, true);
      view.setUint32(28, sampleRate * 2, true);
      view.setUint16(32, 2, true);
      view.setUint16(34, 16, true);
      writeStr(36, 'data');
      view.setUint32(40, totalSamples * 2, true);
      const samplesPerNote = Math.floor(sampleRate * noteSec);
      for (let n = 0; n < notes.length; n++) {
        const freq = notes[n];
        for (let j = 0; j < samplesPerNote; j++) {
          const idx = n * samplesPerNote + j;
          if (idx >= totalSamples) break;
          const t = j / sampleRate;
          const env = Math.sin(Math.PI * (j / samplesPerNote));
          const val = Math.sin(2 * Math.PI * freq * t) * env * 0.45;
          view.setInt16(44 + idx * 2, Math.max(-1, Math.min(1, val)) * 0x7fff, true);
        }
      }
      const bytes = new Uint8Array(buffer);
      let bin = '';
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      this.wavDataUrl = 'data:audio/wav;base64,' + btoa(bin);
      return this.wavDataUrl;
    },
    playAlertSound() {
      let playedViaCtx = false;
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (AudioCtx) {
          if (!this.audioCtx) this.audioCtx = new AudioCtx();
          const ctx = this.audioCtx;
          if (ctx.state === 'suspended') {
            ctx.resume().catch(() => { });
          }
          if (ctx.state === 'running') {
            const notes = [880, 1175, 1397];
            const now = ctx.currentTime;
            notes.forEach((freq, i) => {
              const osc = ctx.createOscillator();
              const gain = ctx.createGain();
              osc.type = 'sine';
              osc.frequency.setValueAtTime(freq, now + i * 0.22);
              gain.gain.setValueAtTime(0.001, now + i * 0.22);
              gain.gain.exponentialRampToValueAtTime(0.32, now + i * 0.22 + 0.03);
              gain.gain.exponentialRampToValueAtTime(0.001, now + i * 0.22 + 0.2);
              osc.connect(gain);
              gain.connect(ctx.destination);
              osc.start(now + i * 0.22);
              osc.stop(now + i * 0.22 + 0.21);
            });
            playedViaCtx = true;
          }
        }
      } catch (err) {
        console.warn('AudioContext 播放提示音失败:', err);
      }
      if (!playedViaCtx) {
        try {
          const audio = new Audio(this.buildChimeWavDataUrl());
          audio.volume = 0.85;
          audio.play().catch(err => console.warn('HTMLAudio 提示音被浏览器拦截:', err));
        } catch (err) {
          console.warn('HTMLAudio 提示音失败:', err);
        }
      }
    },
    notifyDesktop(title, text, activePanel = null) {
      const hasGM = typeof GM_notification === 'function';
      const webPerm = typeof Notification !== 'undefined' ? Notification.permission : 'unsupported';
      let gmCreated = false;
      const sendWebNotification = () => {
        try {
          if (typeof Notification === 'undefined') return;
          const createToast = () => {
            const n = new Notification(title, {
              body: text,
              requireInteraction: true,
              silent: false
            });
            n.onclick = () => {
              try {
                window.focus();
                n.close();
              } catch (_) {
                // ignore
              }
            };
          };
          if (Notification.permission === 'granted') {
            createToast();
          } else if (Notification.permission === 'default') {
            Notification.requestPermission().then(perm => {
              if (perm === 'granted') {
                createToast();
              } else {
                activePanel?.warn?.(`浏览器通知权限未开启（${perm}），请在地址栏允许通知`);
              }
            }).catch(() => { });
          } else {
            activePanel?.warn?.('浏览器通知权限被拒绝（denied），请在站点设置中允许通知');
          }
        } catch (err) {
          console.warn('Notification 调用失败:', err);
        }
      };

      if (hasGM) {
        try {
          GM_notification({
            title,
            text,
            timeout: 15000,
            silent: false,
            oncreate: () => {
              gmCreated = true;
            },
            onclick: () => {
              try {
                window.focus();
              } catch (_) {
                // ignore
              }
            },
            ondone: () => { }
          });
          setTimeout(() => {
            if (!gmCreated) sendWebNotification();
          }, 400);
        } catch (err) {
          console.warn('GM_notification 调用失败:', err);
          sendWebNotification();
        }
      } else {
        sendWebNotification();
      }
      this.playAlertSound();
      return { hasGM, webPerm };
    }
  };

  // ---- 人机验证检测与暂停等待 ----
  const HumanVerify = {
    isElementShown(el) {
      if (!el || el.nodeType !== 1) return false;
      if (el.id === 'ykt-helper-iframe') return false;
      const view = el.ownerDocument?.defaultView || window;
      const style = view.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
        return false;
      }
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    },
    findCaptchaInDoc(doc, depth = 0) {
      if (!doc || !doc.body || depth > 2) return null;
      const iframeSrcRe = /captcha|tcaptcha|geetest|yidun|dun\.163|nc_|verify|ali-captcha|anti/i;
      const iframes = doc.querySelectorAll('iframe');
      for (const frame of iframes) {
        if (frame.id === 'ykt-helper-iframe') continue;
        const src = frame.getAttribute('src') || '';
        const idCls = `${frame.id || ''} ${frame.className || ''}`;
        if ((iframeSrcRe.test(src) || iframeSrcRe.test(idCls)) && this.isElementShown(frame)) {
          const rect = frame.getBoundingClientRect();
          if (rect.width >= 100 && rect.height >= 60) return frame;
        }
        try {
          if (frame.contentDocument && frame.contentDocument !== doc) {
            const nested = this.findCaptchaInDoc(frame.contentDocument, depth + 1);
            if (nested) return nested;
          }
        } catch (_) {
          // ignore cross-origin iframe
        }
      }

      const captchaSelectors = [
        '#tcaptcha_transform',
        '.tcaptcha-transform',
        '.geetest_panel',
        '.geetest_popup_box',
        '.geetest_wind',
        '.yidun_popup',
        '.yidun_modal',
        '.nc-container',
        '.nc_wrapper',
        '[id*="tcaptcha" i]',
        '[class*="captcha" i]',
        '[id*="captcha" i]',
        '[class*="verify-modal" i]',
        '[class*="verify-dialog" i]',
        '[class*="human-verify" i]',
        '[class*="slider-verify" i]',
        '[class*="draw-verify" i]'
      ].join(',');
      const captchaNodes = doc.querySelectorAll(captchaSelectors);
      for (const node of captchaNodes) {
        if (!this.isElementShown(node)) continue;
        const rect = node.getBoundingClientRect();
        const hasCanvasOrFrame = Boolean(node.querySelector('canvas, iframe'));
        if ((rect.width >= 100 && rect.height >= 60) || hasCanvasOrFrame) {
          return node;
        }
      }

      const verifyTextRe = /人机验证|安全验证|行为验证|请完成(?:安全)?验证|画线|连线|划线|拖动滑块|滑动拼图|滑动验证|图形验证码|点击验证|验证后继续|不是机器人|按住|拼图|轨迹|安全校验|请按顺序/;
      const ignoreTextRe = /好好学习|继续观看|报告老师/;
      const overlays = doc.querySelectorAll(
        '.el-dialog__wrapper, .el-message-box__wrapper, .rain-dialog, .ant-modal-wrap, [role="dialog"], .van-popup, [class*="modal"], [class*="popup"], [class*="mask"], [class*="dialog"]'
      );
      for (const overlay of overlays) {
        if (!this.isElementShown(overlay)) continue;
        const text = AiWorkspace.normalizeText(overlay.innerText || '');
        if (text && text.length <= 500 && !ignoreTextRe.test(text) && verifyTextRe.test(text)) {
          return overlay;
        }
      }

      const view = doc.defaultView || window;
      const allDivs = doc.querySelectorAll('body > div, body > section');
      for (const el of allDivs) {
        if (!this.isElementShown(el)) continue;
        const st = view.getComputedStyle(el);
        const z = parseInt(st.zIndex, 10) || 0;
        if (st.position !== 'fixed' || z < 100) continue;
        const text = AiWorkspace.normalizeText(el.innerText || '');
        if (ignoreTextRe.test(text)) continue;
        if (text && text.length <= 500 && verifyTextRe.test(text)) return el;
        const canvases = el.querySelectorAll('canvas');
        for (const cv of canvases) {
          if (!this.isElementShown(cv)) continue;
          const r = cv.getBoundingClientRect();
          if (r.width >= 100 && r.height >= 60) return el;
        }
      }
      return null;
    },
    findCaptchaElement(extraDoc = null) {
      const found = this.findCaptchaInDoc(document, 0);
      if (found) return found;
      if (extraDoc && extraDoc !== document) {
        try {
          return this.findCaptchaInDoc(extraDoc, 0);
        } catch (_) {
          // ignore cross-origin doc error
        }
      }
      return null;
    },
    isPresent(extraDoc = null) {
      return Boolean(this.findCaptchaElement(extraDoc));
    },
    async waitIfPresent(activePanel, extraDoc = null) {
      if (!this.isPresent(extraDoc)) return false;
      const origTitle = document.title;
      activePanel?.warn?.('🛑 检测到人机验证，已暂停答题！请完成人工验证后自动继续...');
      Notifier.notifyDesktop(
        '雨课堂刷课助手 - 需要人工验证',
        '作业答题触发人机验证（如画线/滑块），已暂停答题，请前往页面完成人工验证。'
      );
      let reminders = 0;
      let flash = false;
      const start = Date.now();
      let lastRemind = start;
      try {
        while (this.isPresent(extraDoc)) {
          flash = !flash;
          document.title = flash ? '【⚠️需要人工验证】雨课堂' : origTitle;
          await Utils.sleep(1000);
          const now = Date.now();
          if (reminders < 5 && now - lastRemind >= 20000) {
            reminders++;
            lastRemind = now;
            Notifier.notifyDesktop(
              `雨课堂刷课助手 - 仍在等待人工验证 (${reminders}/5)`,
              '请返回雨课堂页面完成人机验证，完成后脚本将自动继续答题。'
            );
            activePanel?.warn?.(`仍在等待人工完成验证（提醒 ${reminders}/5）...`);
          }
        }
      } finally {
        document.title = origTitle;
      }
      await Utils.sleep(1500);
      activePanel?.log?.('✅ 人机验证已完成，恢复继续答题');
      return true;
    }
  };

  // ---- UI 面板 ----
  function createPanel() {
    const iframe = document.createElement('iframe');
    iframe.style.position = 'fixed';
    iframe.style.top = '40px';
    iframe.style.left = '40px';
    iframe.style.width = '520px';
    iframe.style.height = '340px';
    iframe.style.zIndex = '999999';
    iframe.style.border = '1px solid #a3a3a3';
    iframe.style.borderRadius = '10px';
    iframe.style.background = '#fff';
    iframe.style.overflow = 'hidden';
    iframe.style.boxShadow = '6px 4px 17px 2px #000000';
    iframe.setAttribute('frameborder', '0');
    iframe.setAttribute('id', 'ykt-helper-iframe');
    iframe.setAttribute('allowtransparency', 'true');
    const mountTarget = document.body || document.documentElement;
    if (!mountTarget) {
      throw new Error('面板挂载点不存在');
    }
    mountTarget.appendChild(iframe);

    const doc = iframe.contentDocument || iframe.contentWindow.document;
    doc.open();
    doc.write(`
                  <style>
              /* 全局重置 */
              html, body { overflow: hidden; margin: 0; padding: 0; font-family: "Segoe UI", "PingFang SC", Avenir, Helvetica, Arial, sans-serif; color: #4a4a4a; background: transparent; }

              /* 主容器 */
              .mini-basic {
                position: absolute;
                inset: 0;
                background: #3a7afe;
                color: white;
                height: 100%;
                width: 100%;
                min-height: 42px;
                min-width: 42px;
                border-radius: 10px;
                text-align: center;
                line-height: 1;
                z-index: 1000000;
                cursor: pointer;
                display: none;
                align-items: center;
                justify-content: center;
                font-weight: bold;
                box-shadow: 0 4px 12px rgba(0,0,0,0);
              }
              .mini-basic.show {
                display: flex;
              }

              /* 面板主容器 */
              .panel {
                width: 100%;
                height: 100%;
                background: white;
                border-radius: 10px;
                position: relative;
                overflow: hidden;
              }

              /* 标题栏 */
              .header {
                text-align: center;
                height: 40px;
                background: #f7f7f7;
                color: #000;
                font-size: 18px;
                line-height: 40px;
                border-radius: 10px 10px 0 0;
                border-bottom: 2px solid #eee;
                cursor: move;
                position: relative;
                display: flex;
                align-items: center;
                justify-content: space-between;
                padding: 0 10px;
              }
              .tools ul {
                margin: 0;
                padding: 0;
                list-style: none;
                display: flex;
                gap: 5px;
              }
              .tools li {
                display: inline-block;
                cursor: pointer;
                font-size: 14px;
                padding: 0 5px;
              }

              /* 内容区 */
              .body {
                font-weight: normal;
                font-size: 13px;
                line-height: 22px;
                height: calc(100% - 85px);
                overflow-y: auto;
                padding: 6px 8px;
                box-sizing: border-box;
              }

              .info {
                margin: 0;
                padding: 0;
                list-style: none;
              }
              .info li {
                margin-bottom: 4px;
                color: #333;
              }

              /* 设置面板 */
              #settings {
                display: none;
                position: absolute;
                top: 40px;
                left: 0;
                width: 100%;
                height: calc(100% - 40px);
                background: white;
                z-index: 99;
                padding: 15px;
                box-sizing: border-box;
                overflow-y: auto;
              }

              /* 表单项 */
              .form-item {
                margin-bottom: 15px;
              }
              .form-item label {
                display: block;
                margin-bottom: 5px;
                font-size: 12px;
                color: #333;
              }
              .form-item input[type="text"],
              .form-item input[type="password"] {
                width: 100%;
                padding: 8px;
                border: 1px solid #ddd;
                border-radius: 4px;
                font-size: 12px;
                box-sizing: border-box;
              }

              /* 复选框标签优化：避免“启用”跑到右边 */
              .form-item .checkbox-label {
                display: flex;
                align-items: center;
                gap: 8px;
                font-size: 12px;
                cursor: pointer;
              }
              .form-item .checkbox-label input[type="checkbox"] {
                margin: 0;
                width: auto;
              }

              /* 底部按钮栏 */
              .footer {
                position: absolute;
                bottom: 0;
                left: 0;
                width: 100%;
                background: #f7f7f7;
                color: #c5c5c5;
                font-size: 13px;
                line-height: 25px;
                border-radius: 0 0 10px 10px;
                border-bottom: 2px solid #eee;
                display: flex;
                justify-content: center;
                align-items: center;
                padding: 6px 0;
                gap: 8px;
              }
              .footer button {
                border: none;
                border-radius: 6px;
                color: white;
                cursor: pointer;
                padding: 6px 10px;
                font-size: 12px;
                transition: all 0.2s ease;
              }
              #btn-rate {
                background-color: #13c2c2;
              }
              #btn-start {
                background-color: #1677ff;
              }
              #btn-start:hover {
                background-color: #f6ff00;
                color: black;
              }
              #btn-clear {
                background-color: #ff4d4f;
              }
              #btn-setting {
                background-color: #52c41a;
              }
              #btn-stop {
                background-color: #8c8c8c;
              }
              #btn-reload {
                background-color: #fa8c16;
              }

              /* 设置页底部按钮 */
              .settings-footer {
                text-align: center;
                margin-top: 12px;
                display: flex;
                justify-content: center;
                gap: 10px;
              }
              .settings-footer button {
                padding: 6px 15px;
                font-size: 12px;
                border-radius: 6px;
                border: none;
                cursor: pointer;
              }
              #save_settings {
                background-color: #1677ff;
                color: white;
              }
              #close_settings {
                background-color: #999;
                color: white;
              }
            </style>

            <div class="mini-basic" id="mini-basic">展开</div>
            <div class="panel" id="panel">
              <div class="header" id="header">
                雨课堂刷课助手
                <div class='tools'>
                  <ul>
                    <li class='minimality' id="minimality">_</li>
                    <li class='question' id="question">?</li>
                  </ul>
                </div>
              </div>
              <div class="body">
                <ul class="info" id="info">
                  <li>⭐ 脚本支持：雨课堂所有版本</li>
                  <li>🤖 <strong>支持模型：</strong>DeepSeek、Kimi(Moonshot)、通义千问、OpenAI、Claude(Anthropic)</li>
                  <li>📢 <strong>使用必读：</strong>自动答题需先点击<span style="color:green">[AI配置]</span>开启并填入API Key</li>
                  <li>🚀 配置完成后，点击<span style="color:blue">[开始刷课]</span>即可启动视频与作业挂机</li>
                  <li>🤝 脚本还有很多不足，欢迎各位一起完善代码</li>
                  <hr>
                </ul>
              </div>
              <div id="settings">
                <div class="form-item">
                  <label>API URL:</label>
                  <input type="text" id="ai_url" placeholder="https://api.deepseek.com/chat/completions">
                </div>
                <div class="form-item">
                  <label>API KEY:</label>
                  <input type="password" id="ai_key" placeholder="sk-xxxxxxxx">
                </div>
                <div class="form-item">
                  <label>Model Name:</label>
                  <input type="text" id="ai_model" placeholder="deepseek-chat">
                </div>
                <div class="form-item">
                  <label>API Format:</label>
                  <select id="ai_format" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:4px;font-size:12px;">
                    <option value="openai">OpenAI Format (Chat Completions)</option>
                    <option value="anthropic">Anthropic Format (Messages API)</option>
                  </select>
                </div>
                <div class="form-item">
                  <label>Auth Method:</label>
                  <select id="auth_method" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:4px;font-size:12px;">
                    <option value="bearer">Bearer Token (Authorization: Bearer)</option>
                    <option value="x-api-key">X-API-Key Header</option>
                  </select>
                </div>
                <div class="form-item">
                  <label>视频播放倍速:</label>
                  <select id="video_playback_rate" style="width:100%;padding:8px;border:1px solid #ddd;border-radius:4px;font-size:12px;">
                    <option value="1">1 倍速 (1x)</option>
                    <option value="2">2 倍速 (2x)</option>
                  </select>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="feature_auto_ai">
                    用 AI 自动作答（作业/题目）
                  </label>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="feature_auto_comment_graphic">
                    图文区自动回复
                  </label>
                </div>
                <div class="form-item">
                  <label class="checkbox-label">
                    <input type="checkbox" id="feature_auto_comment_discussion">
                    讨论区自动回复
                  </label>
                </div>
                <div class="settings-footer">
                  <button id="test_notify" style="background-color:#722ed1;color:white;">测试提醒</button>
                  <button id="save_settings">保存并关闭</button>
                  <button id="close_settings">取消</button>
                </div>
              </div>
              <div class="footer">
                <button id="btn-setting">AI配置</button>
                <button id="btn-rate">2x倍速</button>
                <button id="btn-clear">清除缓存</button>
                <button id="btn-start">开始刷课</button>
                <button id="btn-stop">停止刷课</button>
                <button id="btn-reload">重新加载</button>
              </div>
            </div>
    `);
    doc.close();

    const ui = {
      iframe,
      doc,
      panel: doc.getElementById('panel'),
      header: doc.getElementById('header'),
      info: doc.getElementById('info'),
      btnStart: doc.getElementById('btn-start'),
      btnRate: doc.getElementById('btn-rate'),
      btnClear: doc.getElementById('btn-clear'),
      btnSetting: doc.getElementById('btn-setting'),
      btnStop: doc.getElementById('btn-stop'),
      btnReload: doc.getElementById('btn-reload'),
      settings: doc.getElementById('settings'),
      saveSettings: doc.getElementById('save_settings'),
      closeSettings: doc.getElementById('close_settings'),
      aiUrlInput: doc.getElementById('ai_url'),
      aiKeyInput: doc.getElementById('ai_key'),
      aiModelInput: doc.getElementById('ai_model'),
      aiFormatSelect: doc.getElementById('ai_format'),
      authMethodSelect: doc.getElementById('auth_method'),
      videoRateSelect: doc.getElementById('video_playback_rate'),
      featureAutoAI: doc.getElementById('feature_auto_ai'),
      featureAutoCommentGraphic: doc.getElementById('feature_auto_comment_graphic'),
      featureAutoCommentDiscussion: doc.getElementById('feature_auto_comment_discussion'),
      testNotifyBtn: doc.getElementById('test_notify'),
      minimality: doc.getElementById('minimality'),
      question: doc.getElementById('question'),
      miniBasic: doc.getElementById('mini-basic')
    };

    let isDragging = false;
    let startX = 0, startY = 0, startLeft = 0, startTop = 0;
    const hostWindow = window.parent || window;
    const onMove = e => {
      if (!isDragging) return;
      const deltaX = e.screenX - startX;
      const deltaY = e.screenY - startY;
      const maxLeft = Math.max(0, hostWindow.innerWidth - iframe.offsetWidth);
      const maxTop = Math.max(0, hostWindow.innerHeight - iframe.offsetHeight);
      iframe.style.left = Math.min(Math.max(0, startLeft + deltaX), maxLeft) + 'px';
      iframe.style.top = Math.min(Math.max(0, startTop + deltaY), maxTop) + 'px';
    };
    const stopDrag = () => {
      if (!isDragging) return;
      isDragging = false;
      iframe.style.transition = '';
      doc.body.style.userSelect = '';
    };
    ui.header.addEventListener('mousedown', e => {
      isDragging = true;
      startX = e.screenX;
      startY = e.screenY;
      startLeft = parseFloat(iframe.style.left) || 0;
      startTop = parseFloat(iframe.style.top) || 0;
      iframe.style.transition = 'none';
      doc.body.style.userSelect = 'none';
      e.preventDefault();
    });
    doc.addEventListener('mousemove', onMove);
    hostWindow.addEventListener('mousemove', onMove);
    doc.addEventListener('mouseup', stopDrag);
    hostWindow.addEventListener('mouseup', stopDrag);
    hostWindow.addEventListener('blur', stopDrag);

    const normalSize = { width: parseFloat(iframe.style.width), height: parseFloat(iframe.style.height) };
    const miniSize = 64;
    let isMinimized = false;
    const enterMini = () => {
      if (isMinimized) return;
      isMinimized = true;
      ui.panel.style.display = 'none';
      ui.miniBasic.classList.add('show');
      iframe.style.width = miniSize + 'px';
      iframe.style.height = miniSize + 'px';
    };
    const exitMini = () => {
      if (!isMinimized) return;
      isMinimized = false;
      ui.panel.style.display = '';
      ui.miniBasic.classList.remove('show');
      iframe.style.width = normalSize.width + 'px';
      iframe.style.height = normalSize.height + 'px';
    };
    ui.minimality.addEventListener('click', enterMini);
    ui.miniBasic.addEventListener('click', exitMini);

    ui.question.addEventListener('click', () => {
      window.parent.alert('作者：niuwh.cn（重构版 by Codex）');
    });

    const log = message => {
      const li = doc.createElement('li');
      li.innerText = message;
      ui.info.appendChild(li);
      if (ui.info.lastElementChild) ui.info.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'end', inline: 'nearest' });
    };

    const warn = message => {
      const li = doc.createElement('li');
      li.innerText = '⚠️警告：' + message;
      ui.info.appendChild(li);
      if (ui.info.lastElementChild) ui.info.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'end', inline: 'nearest' });
    };

    const error = message => {
      const li = doc.createElement('li');
      li.innerText = '🚨报错：' + message;
      ui.info.appendChild(li);
      if (ui.info.lastElementChild) ui.info.lastElementChild.scrollIntoView({ behavior: 'smooth', block: 'end', inline: 'nearest' });
    };

    const defaultAI = { url: 'https://api.deepseek.com/chat/completions', key: 'sk-xxxxxxx', model: 'deepseek-chat', apiFormat: 'openai', authMethod: 'bearer' };
    const loadAIConf = () => {
      const saved = Store.getAIConf();
      ui.aiUrlInput.value = saved.url || defaultAI.url;
      ui.aiKeyInput.value = saved.key || defaultAI.key;
      ui.aiModelInput.value = saved.model || defaultAI.model;
      ui.aiFormatSelect.value = saved.apiFormat || defaultAI.apiFormat;
      ui.authMethodSelect.value = saved.authMethod || defaultAI.authMethod;
    };
    const syncRateUI = () => {
      const rate = Store.getPlaybackRate();
      ui.videoRateSelect.value = String(rate);
      ui.btnRate.innerText = `${rate}x倍速`;
    };
    const applyRateNow = () => {
      const rate = Store.getPlaybackRate();
      document.querySelectorAll('video, audio').forEach(m => {
        try { m.playbackRate = rate; } catch (_) { }
      });
      try { Player.applySpeed(); } catch (_) { }
    };
    const loadFeatureConf = () => {
      const saved = Store.getFeatureConf();
      ui.featureAutoAI.checked = saved.autoAI;
      ui.featureAutoCommentGraphic.checked = saved.autoCommentGraphic;
      ui.featureAutoCommentDiscussion.checked = saved.autoCommentDiscussion;
      syncRateUI();
    };
    loadAIConf();
    loadFeatureConf();
    ui.btnRate.onclick = () => {
      const next = Store.getPlaybackRate() === 1 ? 2 : 1;
      Store.setPlaybackRate(next);
      syncRateUI();
      applyRateNow();
      log(`⏩ 视频倍速已切换为 ${next}x`);
    };
    ui.btnSetting.onclick = () => {
      loadAIConf();
      loadFeatureConf();
      ui.settings.style.display = 'block';
    };
    ui.closeSettings.onclick = () => {
      ui.settings.style.display = 'none';
    };
    ui.testNotifyBtn.onclick = () => {
      Notifier.unlock();
      const diag = Notifier.notifyDesktop(
        '雨课堂刷课助手 - 提醒测试',
        '桌面弹窗与提示音测试成功！触发人机验证时将以此方式提醒你。',
        { log, warn, error }
      );
      log(`🔔 已发送测试提醒（GM_notification=${diag.hasGM}, 通知权限=${diag.webPerm}）`);
      log('如未看到系统弹窗，请检查 Windows 设置→系统→通知（确认 Chrome 与 ScriptCat 允许通知且未开勿扰模式）');
    };
    ui.saveSettings.onclick = () => {
      const conf = {
        url: ui.aiUrlInput.value.trim(),
        key: ui.aiKeyInput.value.trim(),
        model: ui.aiModelInput.value.trim(),
        apiFormat: ui.aiFormatSelect.value,
        authMethod: ui.authMethodSelect.value
      };
      Store.setAIConf(conf);
      const featureConf = {
        autoAI: ui.featureAutoAI.checked,
        autoCommentGraphic: ui.featureAutoCommentGraphic.checked,
        autoCommentDiscussion: ui.featureAutoCommentDiscussion.checked
      };
      Store.setFeatureConf(featureConf);
      Store.setPlaybackRate(Number(ui.videoRateSelect.value));
      syncRateUI();
      applyRateNow();
      ui.settings.style.display = 'none';
      log(`✅ 配置已保存（视频倍速：${Store.getPlaybackRate()}x）`);
    };

    ui.btnClear.onclick = () => {
      Store.removeProgress(window.parent.location.href);
      localStorage.removeItem(Config.storageKeys.proClassCount);
      Store.clearPendingAutoStart();
      SessionTracker.clear();
      log('已清除当前课程的刷课进度缓存');
    };

    // 停止刷课：清除自动恢复标记后刷新页面，刷新后脚本回到空闲状态（进度缓存保留）
    ui.btnStop.onclick = () => {
      Store.clearPendingAutoStart();
      log('已停止刷课，页面即将刷新');
      window.parent.location.reload();
    };

    // 重新加载：重建自动恢复标记后刷新页面，刷新后自动恢复刷课（停止后点击同样生效）
    ui.btnReload.onclick = () => {
      Store.setPendingAutoStart(Utils.getCurrentClassroomId());
      log('正在重新加载脚本...');
      window.parent.location.reload();
    };

    let startHandler = null;
    let running = false;
    const invokeStart = (isManual = true) => {
      if (running) {
        log('已在刷课中，忽略重复启动');
        return;
      }
      if (isManual) {
        Notifier.unlock();
        SessionTracker.clear();
      }
      running = true;
      log('启动中...');
      ui.btnStart.innerText = '刷课中...';
      startHandler && startHandler();
    };

    // 后面赋值给panel
    return {
      ...ui,
      log,
      warn,
      error,
      setStartHandler(fn) {
        startHandler = fn;
        ui.btnStart.onclick = () => invokeStart(true);
      },
      start(isManual = false) {
        invokeStart(isManual);
      },
      resetStartButton(text = '开始刷课') {
        ui.btnStart.innerText = text;
        if (text !== '刷课中...') running = false;
      }
    };
  }

  // ---- 播放器工具 ----
  const Player = {
    isNearEnd(media, threshold = 1) {
      if (!media) return false;
      const duration = Number(media.duration || 0);
      const currentTime = Number(media.currentTime || 0);
      return Number.isFinite(duration) && duration > 1 && currentTime > 0 && duration - currentTime <= threshold;
    },
    ensureVideoReplay(media) {
      if (!media) return false;
      const duration = Number(media.duration || 0);
      const currentTime = Number(media.currentTime || 0);
      if (media.ended || (Number.isFinite(duration) && duration > 1 && duration - currentTime <= 2)) {
        try {
          media.currentTime = 0;
          return true;
        } catch (_) {
          // ignore seek errors
        }
      }
      return false;
    },
    applySpeed() {
      const rate = Store.getPlaybackRate();
      const speedBtn = document.querySelector('xt-speedlist xt-button') || document.getElementsByTagName('xt-speedlist')[0]?.firstElementChild?.firstElementChild;
      const speedWrap = document.getElementsByTagName('xt-speedbutton')[0];
      if (speedBtn && speedWrap) {
        speedBtn.setAttribute('data-speed', rate);
        speedBtn.setAttribute('keyt', `${rate}.00`);
        speedBtn.innerText = `${rate}.00X`;
        const mousemove = document.createEvent('MouseEvent');
        mousemove.initMouseEvent('mousemove', true, true, unsafeWindow, 0, 10, 10, 10, 10, 0, 0, 0, 0, 0, null);
        speedWrap.dispatchEvent(mousemove);
        speedBtn.click();
      } else if (document.querySelector('video')) {
        document.querySelector('video').playbackRate = rate;
      }
    },
    mute() {
      const muteBtn = document.querySelector('#video-box > div > xt-wrap > xt-controls > xt-inner > xt-volumebutton > xt-icon');
      if (muteBtn) muteBtn.click();
      const video = document.querySelector('video');
      if (video) video.volume = 0;
    },
    applyMediaDefault(media) {
      if (!media) return;
      media.play();
      media.volume = 0;
      media.playbackRate = Store.getPlaybackRate();
    },
    observePause(video, shouldResume = () => true) {
      if (!video) return () => { };
      const canResume = () => shouldResume() && !video.ended && !this.isNearEnd(video);
      // 自动播放
      const playVideo = () => {
        if (!canResume()) return;
        video.play().catch(e => {
          if (!canResume()) return;
          console.warn('自动播放失败:', e);
          setTimeout(playVideo, 3000);
        });
      };
      playVideo();
      // 直接监听 pause 事件，不依赖播放器 UI 元素
      const onPause = () => { if (canResume()) playVideo(); };
      video.addEventListener('pause', onPause);
      // 定时兜底：防止 pause 事件被拦截
      const timer = setInterval(() => { if (video.paused && canResume()) playVideo(); }, 5000);
      // 播放器 UI 观察：按钮被点击暂停时 tip 变为「播放」
      const target = document.getElementsByClassName('play-btn-tip')[0];
      let observer = null;
      if (target) {
        observer = new MutationObserver(list => {
          for (const mutation of list) {
            if (mutation.type === 'childList' && target.innerText === '播放' && canResume()) {
              video.play();
            }
          }
        });
        observer.observe(target, { childList: true });
      }
      return () => {
        video.removeEventListener('pause', onPause);
        clearInterval(timer);
        if (observer) observer.disconnect();
      };
    },
    waitForEnd(media, timeout = 0) {
      return new Promise(resolve => {
        if (!media) return resolve();
        if (media.ended) return resolve();
        let timer;
        const onEnded = () => {
          clearTimeout(timer);
          resolve();
        };
        media.addEventListener('ended', onEnded, { once: true });
        if (timeout > 0) {
          timer = setTimeout(() => {
            media.removeEventListener('ended', onEnded);
            resolve();
          }, timeout);
        }
      });
    }
  };

  // ---- ai-workspace 路由工具 ----
  const AiWorkspace = {
    normalizeText(text) {
      return String(text || '').replace(/\s+/g, ' ').trim();
    },
    isVisibleElement(element) {
      if (!element || element.nodeType !== 1) return false;
      const view = element.ownerDocument?.defaultView || window;
      const style = view.getComputedStyle(element);
      const rect = element.getBoundingClientRect();
      return style.display !== 'none'
        && style.visibility !== 'hidden'
        && rect.width > 0
        && rect.height > 0;
    },
    getRoute() {
      const match = location.pathname.match(/^\/ai-workspace\/lms-graph\/([^/]+)\/([^/]+)\/([^/?#]+)/);
      if (!match) return null;
      const [, classroomId, type, leafId] = match;
      const query = new URLSearchParams(location.search);
      return {
        classroomId,
        type,
        leafId,
        nodeId: query.get('node_id') || ''
      };
    },
    getMediaCandidates() {
      return [...document.querySelectorAll('video, audio')].filter(media => {
        if (!(media instanceof HTMLMediaElement)) return false;
        const rect = media.getBoundingClientRect();
        const isVisible = rect.width > 0 && rect.height > 0;
        return isVisible || media.tagName.toLowerCase() === 'audio';
      });
    },
    getMedia() {
      const candidates = this.getMediaCandidates();
      if (!candidates.length) return document.querySelector('video') || document.querySelector('audio');
      const score = media => {
        const rect = media.getBoundingClientRect();
        const area = rect.width * rect.height;
        const playingBoost = !media.paused && !media.ended ? 1_000_000 : 0;
        const currentBoost = Number(media.currentTime || 0);
        return playingBoost + area + currentBoost;
      };
      return [...candidates].sort((a, b) => score(b) - score(a))[0];
    },
    isPlayerDone(media, { startTime = 0, minPlayedDelta = 0 } = {}) {
      if (!media) return false;
      const currentTime = Number(media?.currentTime || 0);
      const duration = Number(media?.duration || 0);
      const playedDelta = Math.max(0, currentTime - startTime);
      if (playedDelta < minPlayedDelta) return false;
      if (media?.ended) return true;
      if (duration > 1 && currentTime > 0 && duration - currentTime <= 1) return true;
      const display = document.querySelector('.xt_video_player_current_time_display')?.innerText?.trim() || '';
      const [current, total] = display.split(' / ').map(text => text?.trim());
      return Boolean(playedDelta >= minPlayedDelta && current && total && current === total);
    },
    keepAlive(shouldResume = () => true) {
      let lastMedia = null;
      const tick = () => {
        if (!shouldResume()) return;
        const media = this.getMedia();
        if (!media) return;
        if (lastMedia !== media) {
          lastMedia = media;
          media.addEventListener('pause', tick);
        }
        media.muted = true;
        media.defaultMuted = true;
        media.volume = 0;
        media.playbackRate = Store.getPlaybackRate();
        if (media.paused && !media.ended && !Player.isNearEnd(media)) {
          media.play().catch(() => { });
        }
      };
      const timer = setInterval(tick, 500);
      document.addEventListener('visibilitychange', tick);
      window.addEventListener('focus', tick);
      tick();
      return () => {
        clearInterval(timer);
        if (lastMedia) lastMedia.removeEventListener('pause', tick);
        document.removeEventListener('visibilitychange', tick);
        window.removeEventListener('focus', tick);
      };
    },
    getActiveLeafTitle() {
      return document.querySelector('.leaf-item.is-active')?.innerText?.replace(/\s+/g, ' ').trim() || '';
    },
    getExerciseDocument() {
      const localHasExercise = document.querySelector('#app .container-body .container-problem')
        || document.querySelector('#app .container-problem')
        || document.querySelector('.container-problem');
      if (localHasExercise) return document;

      const frames = [...document.querySelectorAll('iframe')];
      for (const frame of frames) {
        try {
          const doc = frame.contentDocument;
          if (!doc?.body) continue;
          if (
            doc.querySelector('.container-problem')
            || doc.querySelector('.subject-item')
            || doc.querySelector('.item-body')
          ) {
            return doc;
          }
        } catch (_) {
          // ignore cross-document access failures
        }
      }
      return null;
    },
    getExerciseContainer() {
      const exerciseDoc = this.getExerciseDocument();
      return exerciseDoc?.querySelector('#app .container-body .container-problem')
        || exerciseDoc?.querySelector('#app .container-problem')
        || exerciseDoc?.querySelector('.container-problem')
        || null;
    },
    getExerciseQuestionTabs(root = this.getExerciseContainer()) {
      if (!root) return [];
      const selectors = [
        '.subject-item.J_order',
        '.subject-item',
        '.problem-index-item',
        '.question-index-item',
        '[class*="subject-item"]',
        '[class*="problem-index"]',
        '[class*="question-index"]'
      ].join(',');
      const all = [...root.querySelectorAll(selectors)];
      return all.filter((el, index, arr) => {
        if (!this.isVisibleElement(el)) return false;
        if (arr.indexOf(el) !== index) return false;
        const text = this.normalizeText(el.innerText);
        return text && text.length <= 20;
      });
    },
    getExerciseQuestionBody(root = this.getExerciseContainer()) {
      if (!root) return null;
      const itemType = root.querySelector('.item-type');
      if (itemType?.parentElement && this.isVisibleElement(itemType.parentElement)) return itemType.parentElement;
      const selectors = [
        '.item-body',
        '.problem-content',
        '.question-content',
        '.problem-main',
        '.problem-body',
        '.question-body',
        '[class*="problem-content"]',
        '[class*="question-content"]',
        '[class*="problem-body"]',
        '[class*="question-body"]'
      ];
      for (const selector of selectors) {
        const match = [...root.querySelectorAll(selector)].find(el => this.isVisibleElement(el));
        if (match) return match;
      }
      return root;
    },
    isExerciseAnswered(root = this.getExerciseContainer()) {
      if (!root) return false;
      const disabled = root.querySelector('.el-button.el-button--info.is-disabled.is-plain')
        || root.querySelector('button[disabled]');
      if (disabled) return true;
      const opts = Solver.getOptionElements(root);
      if (opts.length >= 2) {
        const allDisabled = opts.every(o =>
          o.classList.contains('is-disabled')
          || o.getAttribute('aria-disabled') === 'true'
          || Boolean(o.querySelector('.el-radio.is-disabled, .el-checkbox.is-disabled, input[disabled]'))
        );
        if (allDisabled) return true;
      }
      const statusSelectors = [
        '.result',
        '.status',
        '.answer-status',
        '[class*="result"]',
        '[class*="status"]'
      ];
      for (const selector of statusSelectors) {
        const statusNode = [...root.querySelectorAll(selector)]
          .find(el => this.isVisibleElement(el) && /已完成|已作答|已提交|回答正确|回答错误/.test(this.normalizeText(el.innerText)));
        if (statusNode) return true;
      }
      return false;
    },
    getExerciseActionButton(root = this.getExerciseContainer(), pattern = /提交|保存|确认|确定|下一题|下一道|下一步|完成本题/) {
      if (!root) return null;
      const selectors = 'button, .el-button, [role="button"], [class*="button"]';
      const nodes = [
        ...root.querySelectorAll(selectors),
        ...document.querySelectorAll(selectors)
      ];
      return nodes.find(el => this.isVisibleElement(el) && pattern.test(this.normalizeText(el.innerText)));
    },
    getAllScourse() { // 获得ai-workspace的课程列表
      const list = document?.querySelectorAll(".nav-item-leaf-box")
      if (!list) panel.warn("没有发现课程资源")
      return list
    },
    getLeafCompletionInfo(leafEl) {
      return Utils.detectElementCompletion(leafEl);
    },
    isLeafCompleted(leafEl) {
      return this.getLeafCompletionInfo(leafEl).completed;
    },
    isGraphicLeaf(leafEl) {
      if (!leafEl) return false;
      const cls = `${leafEl.className || ''} ${leafEl.firstChild?.className || ''}`.toLowerCase();
      if (/tuwen|graphic|article/.test(cls)) return true;
      const iconNodes = leafEl.querySelectorAll('i, svg, [class*="icon"], [class*="tag"]');
      for (const node of iconNodes) {
        const nodeCls = String(node.getAttribute('class') || '').toLowerCase();
        if (/tuwen|graphic|article/.test(nodeCls)) return true;
        const tagText = this.normalizeText(node.textContent || '');
        if (tagText === '图文') return true;
      }
      const uses = leafEl.querySelectorAll('use');
      for (const u of uses) {
        const href = (u.getAttribute('xlink:href') || u.getAttribute('href') || '').toLowerCase();
        if (/tuwen|graphic|article/.test(href)) return true;
      }
      return false;
    }
  };

  // ---- 防切屏 ----
  function preventScreenCheck() {
    const win = unsafeWindow;
    const blackList = new Set(['visibilitychange', 'blur', 'pagehide']);
    win._addEventListener = win.addEventListener;
    win.addEventListener = (...args) => blackList.has(args[0]) ? undefined : win._addEventListener(...args);
    document._addEventListener = document.addEventListener;
    document.addEventListener = (...args) => blackList.has(args[0]) ? undefined : document._addEventListener(...args);
    Object.defineProperties(document, {
      hidden: { value: false },
      visibilityState: { value: 'visible' },
      hasFocus: { value: () => true },
      onvisibilitychange: { get: () => undefined, set: () => { } },
      onblur: { get: () => undefined, set: () => { } }
    });
    Object.defineProperties(win, {
      onblur: { get: () => undefined, set: () => { } },
      onpagehide: { get: () => undefined, set: () => { } }
    });
  }

  // ---- OCR & AI ----
  const Solver = {
    async recognize(element) {
      if (!element) return '无元素';
      try {
        panel.log('正在截图...');
        const canvas = await html2canvas(element, {
          useCORS: true,
          logging: false,
          scale: 2,
          backgroundColor: '#ffffff'
        });
        panel.log('正在 OCR 识别 (首轮较慢)...');
        const { data: { text } } = await Tesseract.recognize(canvas, 'chi_sim', {
          logger: m => {
            if (m.status === 'downloading tesseract lang') {
              console.log(`正在下载语言包 ${(m.progress * 100).toFixed(0)}%`);
            }
          }
        });
        return text.replace(/\s+/g, ' ').trim();
      } catch (err) {
        console.error('OCR error:', err);
        panel.log(`OCR 失败: ${err.message || '网络错误'}`);
        return 'OCR识别出错';
      }
    },
    async extractQuestionText(element) {
      if (!element) return '';
      const hasEncryptedFont = Boolean(
        element.classList?.contains('xuetangx-com-encrypted-font')
        || element.querySelector?.('.xuetangx-com-encrypted-font')
      );
      if (!hasEncryptedFont) {
        const bodyEl = element.querySelector('.problem-common__body') || element.querySelector('.item-body');
        const opts = this.getOptionElements(element);
        if (bodyEl && opts.length >= 2) {
          const stem = AiWorkspace.normalizeText(bodyEl.innerText || '');
          const optLines = opts.map((o, idx) => {
            const label = String.fromCharCode(65 + idx);
            const raw = AiWorkspace.normalizeText(o.innerText || '');
            return raw.startsWith(label) ? raw : `${label}. ${raw}`;
          });
          const structured = `${stem}\n${optLines.join('\n')}`.trim();
          if (structured.length > 5) {
            panel.log('已直接提取页面清晰题目文本（免 OCR）');
            return structured;
          }
        }
        const plain = AiWorkspace.normalizeText(element.innerText || '');
        if (plain.length > 5) {
          panel.log('已直接提取页面清晰题目文本（免 OCR）');
          return plain;
        }
      }
      const ocrResult = await this.recognize(element);
      if (ocrResult && ocrResult !== 'OCR识别出错' && ocrResult.length > 5) {
        return ocrResult;
      }
      const fallback = AiWorkspace.normalizeText(element?.innerText || '');
      if (fallback.length > 5) {
        panel.log('OCR 结果不足，已回退使用页面文本进行 AI 答题');
        return fallback;
      }
      return '';
    },
    async askAI(ocrText, optionCount = 0) {
      const saved = Store.getAIConf();
      const API_URL = saved.url;
      const API_KEY = saved.key;
      const MODEL_NAME = saved.model;
      const API_FORMAT = saved.apiFormat || 'openai';
      const AUTH_METHOD = saved.authMethod || 'bearer';
      return new Promise((resolve, reject) => {
        if (!API_KEY || API_KEY.includes('sk-xxxx')) {
          const msg = '⚠️ 请在 [AI配置] 中填写有效的 API Key';
          panel.log(msg);
          reject(msg);
          return;
        }
        const maxChar = String.fromCharCode(65 + Math.max(0, (optionCount || 4) - 1));
        const rangeStr = optionCount ? `A-${maxChar}` : 'A-D';
        const prompt = `
你是专业做题助手，请分析题目文本，判断题型后给出答案。
强约束：
1) 本题只有 ${optionCount || '若干'} 个选项，范围 ${rangeStr}
2) 忽略 OCR 错误的选项字母，按出现顺序映射 A/B/C/D...
3) 输出格式必须严格包含“正确答案：”前缀，例如：
   - 单选：正确答案：A
   - 多选：正确答案：ABD
   - 判断：正确答案：对 或 正确答案：错
4) 不要输出多余解释。
题目内容：
${ocrText}
`;
        const systemPrompt = "你是一个只输出最终答案的助手。输出格式必须严格为：正确答案：A（或 正确答案：ABD / 正确答案：对 / 正确答案：错），不要输出解释。";

        // 构建认证 header
        const authHeader = AUTH_METHOD === 'x-api-key'
          ? { 'x-api-key': API_KEY }
          : { 'Authorization': `Bearer ${API_KEY}` };

        if (API_FORMAT === 'anthropic') {
          // Anthropic API 格式
          const headers = {
            'Content-Type': 'application/json',
            ...authHeader
          };
          // 只有原生 Anthropic API 才需要 anthropic-version，代理通常不需要
          if (API_URL.includes('api.anthropic.com')) {
            headers['anthropic-version'] = '2023-06-01';
          }
          const requestBody = {
            model: MODEL_NAME,
            max_tokens: 1024,
            system: systemPrompt,
            messages: [
              { role: 'user', content: prompt }
            ]
          };
          console.log('[AI请求] URL:', API_URL);
          console.log('[AI请求] Headers:', headers);
          console.log('[AI请求] Body:', requestBody);
          panel.log(`请求 ${API_URL}...`);
          GM_xmlhttpRequest({
            method: 'POST',
            url: API_URL,
            headers,
            data: JSON.stringify(requestBody),
            timeout: 120000,
            onload: res => {
              console.log('[AI响应] Status:', res.status);
              console.log('[AI响应] Response:', res.responseText);
              if (res.status === 200) {
                try {
                  const json = JSON.parse(res.responseText);
                  let answerText = '';
                  if (Array.isArray(json.content)) {
                    answerText = json.content
                      .filter(b => b && b.type !== 'thinking' && typeof b.text === 'string')
                      .map(b => b.text)
                      .join('\n')
                      .trim();
                    if (!answerText) {
                      answerText = json.content
                        .filter(b => b && typeof b.text === 'string')
                        .map(b => b.text)
                        .join('\n')
                        .trim();
                    }
                  }
                  if (!answerText && json.choices?.[0]?.message?.content) {
                    const c = json.choices[0].message.content;
                    answerText = Array.isArray(c)
                      ? c.filter(b => b && typeof b.text === 'string').map(b => b.text).join('\n').trim()
                      : String(c).trim();
                  }
                  resolve(answerText);
                } catch (e) {
                  reject('JSON 解析失败');
                }
              } else {
                const err = `请求失败: HTTP ${res.status} - ${res.responseText}`;
                panel.log(err);
                reject(err);
              }
            },
            onerror: () => reject('网络错误'),
            ontimeout: () => reject('请求超时')
          });
        } else {
          // OpenAI API 格式（默认）
          GM_xmlhttpRequest({
            method: 'POST',
            url: API_URL,
            headers: {
              'Content-Type': 'application/json',
              ...authHeader
            },
            data: JSON.stringify({
              model: MODEL_NAME,
              messages: [
                { role: 'system', content: systemPrompt },
                { role: 'user', content: prompt }
              ],
              temperature: 0.1
            }),
            timeout: 120000,
            onload: res => {
              if (res.status === 200) {
                try {
                  const json = JSON.parse(res.responseText);
                  const rawContent = json.choices?.[0]?.message?.content;
                  const answerText = Array.isArray(rawContent)
                    ? rawContent.filter(b => b && typeof b.text === 'string').map(b => b.text).join('\n').trim()
                    : String(rawContent || '').trim();
                  resolve(answerText);
                } catch (e) {
                  reject('JSON 解析失败');
                }
              } else {
                const err = `请求失败: HTTP ${res.status}`;
                panel.log(err);
                reject(err);
              }
            },
            onerror: () => reject('网络错误'),
            ontimeout: () => reject('请求超时')
          });
        }
      });
    },
    parseAIAnswer(aiResponse) {
      if (!aiResponse) return null;
      const cleaned = String(aiResponse)
        .replace(/[*`_【】\[\]]/g, '')
        .replace(/\r/g, '')
        .trim();
      if (!cleaned) return null;

      const parseCandidate = candidate => {
        const text = String(candidate || '').trim();
        if (!text) return null;
        if (/^(?:正确|对|√|true|T)$/i.test(text)) {
          return { type: 'judge', value: true };
        }
        if (/^(?:错误|错|×|false|F)$/i.test(text)) {
          return { type: 'judge', value: false };
        }
        const stripped = text.replace(/选项\s*/g, '').replace(/[，,、;\s+和与及/]+/g, '').toUpperCase();
        if (/^[A-H]+$/.test(stripped)) {
          const letters = [...new Set(stripped.split(''))];
          const indices = letters.map(ch => ch.charCodeAt(0) - 65);
          return { type: 'choice', letters, indices };
        }
        const judgeInline = text.match(/(?:正确|错误|对|错|√|×)/);
        if (judgeInline && !/[A-H]/i.test(text)) {
          return { type: 'judge', value: judgeInline[0] === '正确' || judgeInline[0] === '对' || judgeInline[0] === '√' };
        }
        const letterTokens = text.match(/(?:^|[^A-Za-z])([A-H])(?=[^A-Za-z]|$)/gi);
        if (letterTokens && letterTokens.length) {
          const letters = [...new Set(letterTokens.map(t => t.replace(/[^A-H]/gi, '').toUpperCase()))];
          const indices = letters.map(ch => ch.charCodeAt(0) - 65);
          return { type: 'choice', letters, indices };
        }
        return null;
      };

      const prefixMatch = cleaned.match(/(?:正确|参考|最终)?答案\s*[：:是为]?\s*([^\n。]+)/i);
      if (prefixMatch) {
        const parsed = parseCandidate(prefixMatch[1]);
        if (parsed) return parsed;
      }
      const lines = cleaned.split('\n').map(l => l.trim()).filter(Boolean);
      for (const line of lines) {
        const parsed = parseCandidate(line);
        if (parsed) return parsed;
      }
      return parseCandidate(cleaned);
    },
    getOptionElements(root) {
      if (!root) return [];
      const isVisible = el => {
        if (!el || el.nodeType !== 1) return false;
        const view = el.ownerDocument?.defaultView || window;
        const style = view.getComputedStyle(el);
        const rect = el.getBoundingClientRect();
        return style.display !== 'none' && style.visibility !== 'hidden' && rect.width > 0 && rect.height > 0;
      };
      const selectorGroups = [
        '.problem-common__options > li',
        '.list-unstyled-radio > li',
        '.list-unstyled-checkbox > li',
        '.list-inline > li',
        'ul.list-unstyled > li',
        'ul.list > li',
        '.el-radio-group > *',
        '.el-checkbox-group > *',
        'label.el-radio',
        'label.el-checkbox',
        '[role="radio"]',
        '[role="checkbox"]',
        '.option-item',
        '.answer-item',
        '[class*="option-item"]',
        '[class*="answer-item"]',
        'ul > li'
      ];
      const excludeOpt = el =>
        el.closest('.subject-item.J_order, .problem-index-item, .question-index-item')
        || el.classList?.contains('homeworkElRadio');
      let matched = [];
      for (const sel of selectorGroups) {
        const nodes = [...root.querySelectorAll(sel)].filter(el => isVisible(el) && !excludeOpt(el));
        if (nodes.length >= 2) {
          matched = nodes;
          break;
        }
      }
      if (!matched.length) {
        matched = [...root.querySelectorAll('li, label.el-radio, label.el-checkbox, [role="radio"], [role="checkbox"]')]
          .filter(el => isVisible(el) && !excludeOpt(el));
      }
      // Deduplicate nested elements: keep the outermost canonical option element
      const unique = [];
      for (const el of matched) {
        if (unique.some(prev => prev === el || prev.contains(el))) continue;
        // If an earlier element is contained inside this one, prefer the outer container
        for (let i = unique.length - 1; i >= 0; i--) {
          if (el.contains(unique[i])) unique.splice(i, 1);
        }
        unique.push(el);
      }
      return unique;
    },
    getQuestionRoot(container) {
      if (!container) return null;
      const itemType = container.querySelector('.item-type');
      if (itemType) {
        let cur = itemType.parentElement;
        while (cur && cur !== container.ownerDocument?.body) {
          if (this.getOptionElements(cur).length >= 2) return cur;
          cur = cur.parentElement;
        }
      }
      const candidates = [
        container.querySelector('.item-body'),
        container.querySelector('.container-problem'),
        container
      ].filter(Boolean);
      for (const cand of candidates) {
        if (this.getOptionElements(cand).length >= 2) return cand;
      }
      return container.querySelector('.item-body') || container;
    },
    isOptionSelected(opt) {
      if (!opt) return false;
      const cls = String(opt.className || '');
      if (/(?:^|\s)(?:is-checked|active|selected|checked)(?:\s|$)/.test(cls)) return true;
      if (opt.getAttribute('aria-checked') === 'true') return true;
      const checkedInner = opt.querySelector('.is-checked, [aria-checked="true"], input:checked');
      return Boolean(checkedInner);
    },
    dispatchClickSequence(target) {
      if (!target) return;
      const view = target.ownerDocument?.defaultView || window;
      try {
        target.scrollIntoView({ behavior: 'auto', block: 'center' });
      } catch (_) {
        // ignore
      }
      try {
        target.click();
      } catch (_) {
        // fallback to dispatched events below
      }
      for (const type of ['mousedown', 'mouseup', 'click']) {
        try {
          target.dispatchEvent(new view.MouseEvent(type, { bubbles: true, cancelable: true, view }));
        } catch (_) {
          // ignore
        }
      }
    },
    async clickOption(opt) {
      if (!opt) return false;
      if (this.isOptionSelected(opt)) return true;
      const candidates = [
        opt.querySelector('label.el-radio'),
        opt.querySelector('label.el-checkbox'),
        opt.querySelector('.el-radio__input'),
        opt.querySelector('.el-checkbox__input'),
        opt.querySelector('.el-radio__label'),
        opt.querySelector('.el-checkbox__label'),
        opt.querySelector('[role="radio"]'),
        opt.querySelector('[role="checkbox"]'),
        opt.querySelector('input'),
        opt
      ].filter((el, idx, arr) => el && arr.indexOf(el) === idx);

      for (const target of candidates) {
        target.click();
        await Utils.sleep(120);
        if (this.isOptionSelected(opt)) return true;
      }
      // Final fallback: dispatch full MouseEvent sequence on primary target
      this.dispatchClickSequence(candidates[0]);
      await Utils.sleep(150);
      return this.isOptionSelected(opt);
    },
    findSubmitButton(itemBodyElement, exerciseDoc = null) {
      const ownerDoc = exerciseDoc || itemBodyElement?.ownerDocument || document;
      const roots = [itemBodyElement?.parentElement, itemBodyElement, ownerDoc].filter(Boolean);
      const matchText = text => {
        const t = AiWorkspace.normalizeText(text || '');
        if (!t || t.length > 16) return false;
        if (/上一题|下一题|跳过/.test(t)) return false;
        return /提交答案|提交|保存|确认|确定/.test(t);
      };
      const isEnabledVisible = btn => {
        if (!btn) return false;
        const view = btn.ownerDocument?.defaultView || window;
        const style = view.getComputedStyle(btn);
        const rect = btn.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0) return false;
        if (
          btn.disabled
          || btn.classList.contains('is-disabled')
          || btn.classList.contains('disabled')
          || btn.getAttribute('aria-disabled') === 'true'
        ) {
          return false;
        }
        return true;
      };
      const btnSel = '.student-action-button, .rain-btn, button, .el-button, [role="button"]';
      for (const root of roots) {
        const local = root.querySelectorAll(btnSel);
        for (const btn of local) {
          if (matchText(btn.innerText || '') && isEnabledVisible(btn)) return btn;
        }
      }
      const global = ownerDoc.querySelectorAll('.el-button.el-button--primary.el-button--medium');
      for (const btn of global) {
        if (matchText(btn.innerText || '') && isEnabledVisible(btn)) return btn;
      }
      return null;
    },
    async autoSelectAndSubmit(aiResponse, itemBodyElement, activePanel = panel, exerciseDoc = null) {
      const displayResp = AiWorkspace.normalizeText(aiResponse || '').slice(0, 120);
      activePanel?.log?.(`🤖 AI 原始回复：${displayResp || '(空)'}`);
      const parsed = this.parseAIAnswer(aiResponse);
      if (!parsed) {
        activePanel?.log?.('⚠️ 未提取到有效选项，请人工检查');
        return { selected: false, submitted: false };
      }

      const targetDoc = exerciseDoc || itemBodyElement?.ownerDocument || document;
      const options = this.getOptionElements(itemBodyElement);
      if (!options.length) {
        activePanel?.log?.('⚠️ 未找到选项元素');
        return { selected: false, submitted: false };
      }

      const targets = [];
      if (parsed.type === 'judge') {
        activePanel?.log?.(`✅ AI 建议选：${parsed.value ? '对' : '错'}`);
        const re = parsed.value ? /正确|对|true|√/i : /错误|错|false|×/i;
        const matchedOpt = options.find(el => re.test(AiWorkspace.normalizeText(el.innerText || '')));
        if (matchedOpt) {
          targets.push(matchedOpt);
        } else if (options[parsed.value ? 0 : 1]) {
          targets.push(options[parsed.value ? 0 : 1]);
        }
      } else {
        activePanel?.log?.(`✅ AI 建议选：${parsed.letters.join('')}`);
        for (let i = 0; i < parsed.letters.length; i++) {
          const letter = parsed.letters[i];
          const idx = parsed.indices[i];
          const prefixRe = new RegExp(`^${letter}(?:[.、:：\\s]|$)`, 'i');
          const byPrefix = options.find(el => prefixRe.test(AiWorkspace.normalizeText(el.innerText || '')));
          const chosen = byPrefix || options[idx];
          if (chosen && !targets.includes(chosen)) targets.push(chosen);
        }
      }

      if (!targets.length) {
        activePanel?.log?.('⚠️ 未匹配到对应选项元素');
        return { selected: false, submitted: false };
      }

      await HumanVerify.waitIfPresent(activePanel, targetDoc);
      let anySelected = false;
      for (const opt of targets) {
        const ok = await this.clickOption(opt);
        if (ok) anySelected = true;
        await Utils.sleep(150);
      }
      if (!anySelected) {
        activePanel?.warn?.('选项点击后未检测到选中状态，仍尝试查找提交按钮');
      }

      await HumanVerify.waitIfPresent(activePanel, targetDoc);
      await Utils.sleep(300);

      let submitBtn = null;
      const pollStart = Date.now();
      while (Date.now() - pollStart < 1500) {
        submitBtn = this.findSubmitButton(itemBodyElement, targetDoc);
        if (submitBtn) break;
        await Utils.sleep(250);
      }
      if (!submitBtn) {
        activePanel?.log?.('⚠️ 未找到可用的提交按钮，请手动提交');
        return { selected: anySelected, submitted: false };
      }

      activePanel?.log?.('正在提交...');
      submitBtn.click();
      await Utils.sleep(1000);
      const hadCaptcha = await HumanVerify.waitIfPresent(activePanel, targetDoc);
      if (hadCaptcha && !AiWorkspace.isExerciseAnswered(itemBodyElement)) {
        const retryBtn = this.findSubmitButton(itemBodyElement, targetDoc);
        if (retryBtn) {
          activePanel?.log?.('验证完成后重新点击提交...');
          retryBtn.click();
          await Utils.sleep(1000);
        }
      }
      return { selected: anySelected, submitted: true };
    },
    async solveExercisePage(activePanel = panel) {
      const ready = await Utils.poll(() => {
        const exDoc = AiWorkspace.getExerciseDocument() || document;
        return Boolean(
          exDoc.querySelector('.subject-item.J_order')
          || AiWorkspace.getExerciseContainer()
          || exDoc.querySelector('.item-body')
        );
      }, { interval: 500, timeout: 15000 });
      if (!ready) {
        activePanel?.log?.('未找到作业容器，停止当前作业');
        return false;
      }

      const maxRetry = 3;
      const getDoc = () => AiWorkspace.getExerciseDocument() || document;
      const getContainer = () => AiWorkspace.getExerciseContainer() || getDoc().body;
      const getTabs = () => {
        const doc = getDoc();
        const jOrders = [...doc.querySelectorAll('.subject-item.J_order')];
        if (jOrders.length) return jOrders;
        return AiWorkspace.getExerciseQuestionTabs(getContainer());
      };

      const solveCurrentQuestion = async label => {
        const exDoc = getDoc();
        await HumanVerify.waitIfPresent(activePanel, exDoc);
        const container = getContainer();
        const questionRoot = this.getQuestionRoot(container);
        if (!questionRoot) {
          activePanel?.log?.(`${label} 未找到题目容器，跳过`);
          return false;
        }
        if (AiWorkspace.isExerciseAnswered(container) || AiWorkspace.isExerciseAnswered(questionRoot)) {
          activePanel?.log?.(`${label} 已完成，跳过...`);
          return true;
        }
        const options = this.getOptionElements(questionRoot);
        if (!options.length) {
          activePanel?.log?.(`${label} 未找到选项，跳过`);
          return false;
        }
        const text = await this.extractQuestionText(questionRoot);
        if (!text) {
          activePanel?.log?.(`${label} 未能提取题目文本，跳过`);
          return false;
        }
        for (let retryCount = 0; retryCount < maxRetry; retryCount++) {
          try {
            await HumanVerify.waitIfPresent(activePanel, getDoc());
            if (retryCount > 0) {
              activePanel?.log?.(`🔄 ${label} 重试 ${retryCount}/${maxRetry}...`);
            }
            activePanel?.log?.('🤖 请求 AI 获取答案...');
            const aiText = await this.askAI(text, options.length);
            const res = await this.autoSelectAndSubmit(aiText, questionRoot, activePanel, getDoc());
            if (res.selected || res.submitted) return true;
            throw new Error('未能成功选择或提交选项');
          } catch (err) {
            activePanel?.log?.(`AI 答题失败：${err}`);
            if (retryCount < maxRetry - 1) {
              activePanel?.log?.('等待 5 秒后重试...');
              await Utils.sleep(5000);
            } else {
              activePanel?.log?.(`⚠️ ${label} 重试 ${maxRetry} 次后仍失败，跳过`);
            }
          }
        }
        return false;
      };

      let tabs = getTabs();
      if (tabs.length) {
        activePanel?.log?.(`检测到题目索引 ${tabs.length} 个，按题号顺序作答`);
        for (let i = 0; i < tabs.length; i++) {
          await HumanVerify.waitIfPresent(activePanel, getDoc());
          tabs = getTabs();
          const tab = tabs[i];
          if (!tab) break;
          tab.scrollIntoView({ behavior: 'smooth', block: 'center' });
          tab.click();
          await Utils.sleep(1500);
          await HumanVerify.waitIfPresent(activePanel, getDoc());
          await solveCurrentQuestion(`第 ${i + 1} 题`);
          await Utils.sleep(1200);
        }
        activePanel?.log?.(`所有题目处理完毕，共 ${tabs.length} 题`);
        return true;
      }

      activePanel?.log?.('未找到题号列表，尝试按下一题顺序推进');
      let previousFingerprint = '';
      for (let i = 0; i < 20; i++) {
        await HumanVerify.waitIfPresent(activePanel, getDoc());
        const currentRoot = getContainer();
        const questionRoot = this.getQuestionRoot(currentRoot);
        const fingerprint = AiWorkspace.normalizeText(questionRoot?.innerText || '').slice(0, 120);
        if (!fingerprint) break;
        if (i > 0 && fingerprint === previousFingerprint) break;
        await solveCurrentQuestion(`第 ${i + 1} 题`);
        previousFingerprint = fingerprint;
        const nextBtn = AiWorkspace.getExerciseActionButton(getContainer(), /下一题|下一道|下一步/);
        if (!nextBtn) break;
        nextBtn.click();
        const moved = await Utils.poll(() => {
          const latestRoot = this.getQuestionRoot(getContainer());
          const fp = AiWorkspace.normalizeText(latestRoot?.innerText || '').slice(0, 120);
          return fp && fp !== previousFingerprint;
        }, { interval: 500, timeout: 5000 });
        if (!moved) break;
      }
      return true;
    }
  };

  // ---- v2 逻辑 ----
  class V2Runner {
    constructor(panel) {
      this.panel = panel;
      this.baseUrl = location.href;
      this.shouldStop = false;
      this.maxAttempts = 3;
    }

    getItemKey(scope, type, title, idx) {
      const cleanTitle = AiWorkspace.normalizeText(title || '').slice(0, 80);
      return `${scope}|${type}|${idx}|${cleanTitle}`;
    }

    async waitForExternalHandoff(timeout = 1200) {
      await Utils.sleep(timeout);
      if (document.visibilityState === 'hidden' || !document.hasFocus()) {
        this.shouldStop = true;
        this.panel.log('已交给新页面继续，返回目录页后会自动续跑');
        return true;
      }
      return false;
    }
    async openEntry(targetEl) {
      const res = await Utils.clickAndCaptureOpen(targetEl);
      if (res.status === 'open-captured') {
        this.shouldStop = true;
        this.panel.log('捕获到新窗口跳转，改为当前标签页打开（避免弹窗拦截）...');
        location.href = res.url;
        return true;
      }
      if (res.status === 'stayed' && await this.waitForExternalHandoff(800)) {
        return true;
      }
      return false;
    }

    checkCompletionStatus(statusBox, statusText) {
      const text = String(statusText || '');
      // 1. 检查明确的完成状态文本
      if (text.includes('已完成') || text.includes('已读')) {
        return true;
      }

      // 2. 检查明确的未完成状态文本
      if (text.includes('未开始') || text.includes('未读') || text.includes('进行中') || text.includes('未完成')) {
        return false;
      }

      // 3. 检查百分比进度（严格 100% 才算完成）
      const pctMatch = text.match(/(\d+(?:\.\d+)?)\s*%/);
      if (pctMatch) {
        return Number(pctMatch[1]) >= 100;
      }

      // 4. 检查学习进度数字比例
      const progressMatch = text.match(/(\d+)\/(\d+)/);
      if (progressMatch) {
        const [, current, total] = progressMatch;
        const currentNum = parseInt(current, 10);
        const totalNum = parseInt(total, 10);

        // 根据数字进度判断：相等且大于0表示已完成
        return currentNum === totalNum && totalNum > 0;
      }

      // 默认返回false（未完成）
      return false;
    }

    getActiveLogsList() {
      const all = [...document.querySelectorAll('.logs-list')];
      return all.find(el => AiWorkspace.isVisibleElement(el)) || all[0] || null;
    }

    findScrollableContainers(listEl) {
      const res = [];
      let cur = listEl;
      while (cur && cur !== document.body && cur !== document.documentElement) {
        try {
          const st = getComputedStyle(cur);
          if (/(auto|scroll|overlay)/.test(st.overflowY) || cur.scrollHeight > cur.clientHeight + 20) {
            res.push(cur);
          }
        } catch (_) {
          // ignore
        }
        cur = cur.parentElement;
      }
      for (const sel of ['.viewContainer', '.el-main', '.el-scrollbar__wrap', '.student-log', '.content-wrap']) {
        document.querySelectorAll(sel).forEach(el => {
          if (AiWorkspace.isVisibleElement(el) && !res.includes(el)) res.push(el);
        });
      }
      if (document.scrollingElement && !res.includes(document.scrollingElement)) {
        res.push(document.scrollingElement);
      }
      return res;
    }

    isPageLoading() {
      const nodes = document.querySelectorAll('.el-loading-mask, .loading, [class*="loading"]');
      for (const n of nodes) {
        if (AiWorkspace.isVisibleElement(n)) return true;
      }
      return false;
    }

    async triggerLoadMore(listEl) {
      if (!listEl) return false;
      const beforeCount = listEl.children.length;
      const items = [...listEl.children];
      if (items.length > 0) {
        try {
          items[items.length - 1].scrollIntoView({ behavior: 'auto', block: 'end' });
        } catch (_) {
          // ignore
        }
      }
      for (const sc of this.findScrollableContainers(listEl)) {
        sc.scrollTop = sc.scrollHeight;
        sc.dispatchEvent(new Event('scroll', { bubbles: true }));
      }
      window.dispatchEvent(new Event('scroll'));

      const moreBtn = [...document.querySelectorAll('button, .el-button, .load-more, [class*="load-more"], [class*="loadMore"]')]
        .find(el => AiWorkspace.isVisibleElement(el) && /加载更多|查看更多|显示更多/.test(AiWorkspace.normalizeText(el.innerText)));
      if (moreBtn) moreBtn.click();

      const grew = await Utils.poll(() => {
        const curList = this.getActiveLogsList();
        return Boolean(curList && curList.children.length > beforeCount);
      }, { interval: 400, timeout: 3500 });
      const afterCount = this.getActiveLogsList()?.children?.length || 0;
      console.log('[YKT] v2-load-more', `before=${beforeCount}`, `after=${afterCount}`, `grew=${grew}`);
      return grew;
    }

    async ensureUnfinishedTab() {
      const ready = await Utils.poll(() => {
        return Boolean(
          document.querySelector('.unfinished-study')
          || [...document.querySelectorAll('.rain-tabs__nav-item')].some(el => (el.innerText || '').includes('未完成'))
          || document.querySelector('.logs-list')
        );
      }, { interval: 400, timeout: 10000 });
      if (!ready) return false;

      const unfinishedNav = [...document.querySelectorAll('.rain-tabs__nav-item')]
        .find(el => AiWorkspace.isVisibleElement(el) && (el.innerText || '').includes('未完成'));
      if (!unfinishedNav) {
        return Boolean(document.querySelector('.unfinished-study') && AiWorkspace.isVisibleElement(document.querySelector('.unfinished-study')));
      }
      if (!unfinishedNav.classList.contains('rain-tabs__nav-item--active')) {
        this.panel.log('正在切换到“未完成”标签页...');
        unfinishedNav.click();
        await Utils.poll(() => {
          const panelEl = document.querySelector('.unfinished-study');
          return Boolean(panelEl && AiWorkspace.isVisibleElement(panelEl));
        }, { interval: 400, timeout: 8000 });
        await Utils.sleep(800);
      }
      const classroomId = Utils.getCurrentClassroomId();
      if (classroomId && location.pathname.includes('/v2/web/studentLog/')) {
        Store.setDirectoryUrl(classroomId, location.href);
        Store.setPendingAutoStart(classroomId, location.href);
      }
      return Boolean(document.querySelector('.unfinished-study') && AiWorkspace.isVisibleElement(document.querySelector('.unfinished-study')));
    }

    getUnfinishedVueMap() {
      const map = new Map();
      try {
        const comp = document.querySelector('.unfinished-study')?.__vue__;
        const st = comp?._setupState || {};
        const list = Array.isArray(st.pagedList?.value)
          ? st.pagedList.value
          : (Array.isArray(st.pagedList) ? st.pagedList : []);
        for (const it of list) {
          if (it && it.leaf_id !== undefined && it.leaf_id !== null) {
            map.set(String(it.leaf_id), it);
          }
        }
      } catch (_) {
        // ignore vue read failures
      }
      return map;
    }

    async runUnfinishedView() {
      this.panel.log('已定位到“未完成”页面，开始从上到下检测第一个可刷条目...');
      while (true) {
        await Utils.poll(() => {
          const items = document.querySelectorAll('.unfinished-study__list > .unfinished-study__item');
          const empty = document.querySelector('.unfinished-study .el-empty, .unfinished-study [class*="empty"]');
          const countText = AiWorkspace.normalizeText(document.querySelector('.unfinished-tab-count')?.innerText || '');
          return items.length > 0 || (empty && AiWorkspace.isVisibleElement(empty)) || countText === '0';
        }, { interval: 500, timeout: 10000 });

        const domItems = [...document.querySelectorAll('.unfinished-study__list > .unfinished-study__item')];
        if (!domItems.length) {
          this.panel.log('“未完成”列表为空，课程刷完啦 🎉');
          this.panel.resetStartButton('刷完啦~');
          Store.clearPendingAutoStart();
          SessionTracker.clear();
          return;
        }

        const vueMap = this.getUnfinishedVueMap();
        const featureFlags = Store.getFeatureConf();
        const classroomId = Utils.getCurrentClassroomId();
        let handled = false;

        for (let i = 0; i < domItems.length; i++) {
          const li = domItems[i];
          const typeText = AiWorkspace.normalizeText(li.querySelector('.unfinished-study__type-text')?.innerText || '');
          const titleEl = li.querySelector('.unfinished-study__item-title');
          const title = AiWorkspace.normalizeText(titleEl?.innerText || `第${i + 1}项`);
          const leafId = titleEl?.getAttribute('data-title-key') || '';
          const statusText = AiWorkspace.normalizeText(li.querySelector('.unfinished-study__item-status')?.innerText || '');
          const vueItem = leafId ? vueMap.get(String(leafId)) : null;
          const itemKey = leafId ? `unfinished|${leafId}` : this.getItemKey('unfinished', typeText, title, i);

          console.log('[YKT] unfinished-item', i, leafId, typeText, title, statusText, vueItem?.link_url || '');

          if (Utils.isProgressDone(statusText)) continue;
          if (vueItem?.is_expired === true) {
            this.panel.log(`跳过已截止条目：${title}`);
            SessionTracker.markSkipped(itemKey, 'expired');
            continue;
          }
          if (SessionTracker.isSkipped(itemKey)) continue;
          if (SessionTracker.getAttempts(itemKey) >= this.maxAttempts) {
            this.panel.warn(`条目已达到最大重试次数(${this.maxAttempts})，本轮跳过：${title}`);
            SessionTracker.markSkipped(itemKey, 'max-attempts');
            continue;
          }

          if (typeText.includes('考试')) {
            this.panel.log(`考试条目已屏蔽，跳过：${title}`);
            SessionTracker.markSkipped(itemKey, 'kaoshi');
            continue;
          }
          if (typeText.includes('作业') && !featureFlags.autoAI) {
            this.panel.log(`已关闭AI自动答题，跳过作业：${title}`);
            SessionTracker.markSkipped(itemKey, 'auto-ai-off');
            continue;
          }
          if (typeText.includes('讨论') && !featureFlags.autoCommentDiscussion) {
            this.panel.log(`未开启讨论区自动回复，跳过讨论：${title}`);
            SessionTracker.markSkipped(itemKey, 'auto-comment-off');
            continue;
          }
          const isSupported = /视频|音频|作业|讨论|图文|课件|课堂/.test(typeText);
          if (!isSupported) {
            this.panel.log(`暂不支持类型 [${typeText}]，跳过：${title}`);
            SessionTracker.markSkipped(itemKey, `unsupported-${typeText}`);
            continue;
          }

          const attempt = SessionTracker.incrementAttempt(itemKey);
          if (classroomId) {
            Store.setDirectoryUrl(classroomId, location.href);
            Store.setPendingAutoStart(classroomId, location.href);
          }
          this.panel.log(`🔍 [未完成] 打开 [${i + 1}/${domItems.length}] (${attempt}/${this.maxAttempts}) [${typeText}] ${title} (${statusText})`);

          if (vueItem?.link_url) {
            this.shouldStop = true;
            location.href = vueItem.link_url;
            return;
          }

          const clickTarget = li.querySelector('button.unfinished-study__arrow') || li;
          if (await this.openEntry(clickTarget)) return;
          handled = true;
          break;
        }

        if (this.shouldStop) return;
        if (!handled) {
          this.panel.log('“未完成”列表中已无更多可处理条目，课程刷完啦 🎉');
          this.panel.resetStartButton('刷完啦~');
          Store.clearPendingAutoStart();
          SessionTracker.clear();
          return;
        }
        await Utils.sleep(1500);
      }
    }

    async run() {
      this.panel.log('启动全量扫描模式：优先切换到“未完成”页面选取条目...');
      // 在课件页恢复时直接续播当前内容，不重新走列表流程
      if (location.pathname.includes('/studentCards/')) {
        const videoBox = document.querySelector('.video-box');
        const boxText = videoBox?.innerText || '';
        if ((videoBox || document.querySelector('video')) && !boxText.includes('已完成')) {
          this.panel.log('检测到当前课件页，直接续播当前内容');
          await this.waitCoursewareVideo();
          history.back();
          await Utils.sleep(1500);
        }
      }
      if (location.pathname.includes('/v2/web/studentLog/') && await this.ensureUnfinishedTab()) {
        await this.runUnfinishedView();
        return;
      }
      while (true) {
        const ready = await Utils.poll(() => {
          const el = this.getActiveLogsList();
          return Boolean(el && el.children.length > 0);
        }, { interval: 500, timeout: 10000 });
        const listEl = this.getActiveLogsList();
        if (!ready || !listEl || !listEl.children.length) {
          // 可能停留在课件页：跳回目录页继续，避免无限重试
          const pending = Store.getPendingAutoStart();
          const returnUrl = pending?.returnUrl
            || (pending?.classroomId ? `/v2/web/studentLog/${pending.classroomId}` : '');
          if (returnUrl && !location.pathname.includes('/studentLog/')) {
            this.panel.log('当前页面无课程列表，返回目录页继续');
            location.href = returnUrl;
            return;
          }
          this.panel.log('未找到课程列表，稍后重试');
          await Utils.sleep(2000);
          continue;
        }

        let handled = false;
        let scanIdx = 0;
        let noGrowRetries = 0;

        while (true) {
          const curListEl = this.getActiveLogsList();
          const list = curListEl ? [...curListEl.children] : [];

          for (; scanIdx < list.length; scanIdx++) {
            const row = list[scanIdx];
            const course = row?.querySelector('.content-box')?.querySelector('section');
            if (!course) continue;
            const type = course.querySelector('.tag')?.querySelector('use')?.getAttribute('xlink:href') || 'piliang';
            const title = course.querySelector('h2')?.innerText?.trim() || `第${scanIdx + 1}项`;
            const statusBox = course.querySelector('.statistics-box .aside');
            const statusText = statusBox?.innerText || '';
            const itemKey = this.getItemKey('v2', type, title, scanIdx);
            const isCompleted = this.checkCompletionStatus(statusBox, statusText);
            console.log('[YKT] v2-item', scanIdx, title, type, AiWorkspace.normalizeText(statusText), isCompleted);

            if (isCompleted) continue;
            if (SessionTracker.isSkipped(itemKey)) continue;
            if (SessionTracker.getAttempts(itemKey) >= this.maxAttempts) {
              this.panel.warn(`条目已达到最大重试次数(${this.maxAttempts})，本轮跳过：${title}`);
              SessionTracker.markSkipped(itemKey, 'max-attempts');
              continue;
            }

            if (type.includes('piliang')) {
              handled = await this.handleBatch(course, row, scanIdx, title);
              if (this.shouldStop) return;
              if (handled) break; // 完成后从头重新扫描
              continue;
            }

            if (type.includes('tuwen')) {
              const featureFlags = Store.getFeatureConf();
              const attempt = SessionTracker.incrementAttempt(itemKey);
              this.panel.log(`🔍 检测到未完成图文 [${scanIdx + 1}/${list.length}] (${attempt}/${this.maxAttempts})：${title}`);
              await this.autoCommentItem(course, '图文', featureFlags.autoCommentGraphic);
              handled = true;
              break;
            }

            if (type.includes('kaoshi')) {
              this.panel.log(`考试区域脚本已屏蔽，跳过：${title}`);
              SessionTracker.markSkipped(itemKey, 'kaoshi');
              continue;
            }

            if (type.includes('shipin')) {
              const attempt = SessionTracker.incrementAttempt(itemKey);
              this.panel.log(`🔍 检测到未完成条目 [${scanIdx + 1}/${list.length}] (${attempt}/${this.maxAttempts})：${title}`);
              await this.handleVideo(course);
              handled = true;
              break;
            }
            if (type.includes('ketang')) {
              const attempt = SessionTracker.incrementAttempt(itemKey);
              this.panel.log(`🔍 检测到未完成课堂 [${scanIdx + 1}/${list.length}] (${attempt}/${this.maxAttempts})：${title}`);
              await this.handleClassroom(course);
              handled = true;
              break;
            }
            if (type.includes('kejian')) {
              const attempt = SessionTracker.incrementAttempt(itemKey);
              this.panel.log(`🔍 检测到未完成课件 [${scanIdx + 1}/${list.length}] (${attempt}/${this.maxAttempts})：${title}`);
              await this.handleCourseware(course, itemKey);
              handled = true;
              break;
            }
            if (type.includes('zuoye')) {
              const featureFlags = Store.getFeatureConf();
              if (!featureFlags.autoAI) {
                this.panel.log(`已关闭AI自动答题，跳过作业：${title}`);
                SessionTracker.markSkipped(itemKey, 'auto-ai-off');
                continue;
              }
              const attempt = SessionTracker.incrementAttempt(itemKey);
              this.panel.log(`🔍 检测到未完成作业 [${scanIdx + 1}/${list.length}] (${attempt}/${this.maxAttempts})：${title}`);
              await this.handleHomework(course);
              handled = true;
              break;
            }

            this.panel.log(`非视频/批量/课件/作业/考试，已跳过：${title}`);
            SessionTracker.markSkipped(itemKey, 'unsupported');
          }

          if (this.shouldStop) return;
          if (handled) break;

          // 当前已加载条目全部处理完，向下滚动加载下一页
          this.panel.log(`前 ${list.length} 项均已完成/跳过，正在向下加载更多条目...`);
          const grew = await this.triggerLoadMore(curListEl);
          if (grew) {
            noGrowRetries = 0;
            continue;
          }
          if (this.isPageLoading()) {
            await Utils.sleep(1500);
            continue;
          }
          noGrowRetries++;
          if (noGrowRetries >= 3) {
            break;
          }
          await Utils.sleep(1000);
        }

        if (this.shouldStop) return;
        if (!handled) {
          this.panel.log('未发现更多可处理的未完成条目，课程刷完啦 🎉');
          this.panel.resetStartButton('刷完啦~');
          Store.removeProgress(this.baseUrl);
          Store.clearPendingAutoStart();
          SessionTracker.clear();
          break;
        }
        await Utils.sleep(1500);
      }
    }

    async handleVideo(course) {
      if (await this.openEntry(course)) return;
      const hasVideo = await Utils.poll(() => Boolean(document.querySelector('video')), { interval: 500, timeout: 8000 });
      if (!hasVideo && location.pathname.includes('/studentLog/')) {
        this.panel.log('未进入播放页，跳过本次等待');
        return;
      }
      await Utils.sleep(1500);
      const progressNode = document.querySelector('.progress-wrap')?.querySelector('.text');
      const title = document.querySelector('.title')?.innerText || '视频';
      const isDeadline = document.querySelector('.box')?.innerText.includes('已过考核截止时间');
      if (isDeadline) this.panel.log(`${title} 已过截止，进度不再增加，将直接跳过`);
      const video = document.querySelector('video');
      if (video && !isDeadline) Player.ensureVideoReplay(video);
      Player.applySpeed();
      Player.mute();
      const stopObserve = Player.observePause(video);
      await Utils.poll(() => {
        Utils.dismissPopups();
        return isDeadline || Utils.isProgressDone(progressNode?.innerHTML);
      }, { interval: 5000, timeout: await Utils.getDDL() });
      stopObserve();
      await Utils.sleep(2000);
      history.back();
      await Utils.sleep(1500);
    }

    async handleBatch(course, row, outerIdx, batchTitle) {
      const wrap = row?.querySelector('.leaf_list__wrap');
      const hasVisibleActivities = wrap && wrap.querySelectorAll('.activity__wrap').length > 0
        && getComputedStyle(wrap).display !== 'none';
      if (!hasVisibleActivities) {
        const expandBtn = course.querySelector('.sub-info')?.querySelector('.gray')?.querySelector('span');
        if (!expandBtn) {
          this.panel.log(`未找到批量展开按钮，跳过：${batchTitle}`);
          return false;
        }
        expandBtn.click();
        await Utils.sleep(1200);
      }
      const activities = row?.querySelector('.leaf_list__wrap')?.querySelectorAll('.activity__wrap') || [];
      for (let idx = 0; idx < activities.length; idx++) {
        const item = activities[idx];
        if (!item) continue;

        const tagText = item.querySelector('.tag')?.innerText || '';
        const tagHref = item.querySelector('.tag')?.querySelector('use')?.getAttribute('xlink:href') || '';
        const title = item.querySelector('h2')?.innerText?.trim() || `第${idx + 1}项`;
        const statusBox = item.querySelector('.statistics-box .aside');
        const statusText = statusBox?.innerText || '';
        const itemKey = this.getItemKey(`batch_${outerIdx}`, tagHref || tagText, title, idx);

        if (this.checkCompletionStatus(statusBox, statusText)) continue;
        if (SessionTracker.isSkipped(itemKey)) continue;
        if (SessionTracker.getAttempts(itemKey) >= this.maxAttempts) {
          this.panel.warn(`子条目已达到最大重试次数(${this.maxAttempts})，本轮跳过：${title}`);
          SessionTracker.markSkipped(itemKey, 'max-attempts');
          continue;
        }

        if (tagText === '音频') {
          SessionTracker.incrementAttempt(itemKey);
          await this.playAudioItem(item, title);
          return true;
        }
        if (tagHref.includes('shipin')) {
          SessionTracker.incrementAttempt(itemKey);
          await this.playVideoItem(item, title);
          return true;
        }
        if (tagHref.includes('tuwen') || tagText.includes('图文')) {
          const featureFlags = Store.getFeatureConf();
          SessionTracker.incrementAttempt(itemKey);
          await this.autoCommentItem(item, '图文', featureFlags.autoCommentGraphic);
          return true;
        }
        if (tagHref.includes('taolun')) {
          const featureFlags = Store.getFeatureConf();
          if (!featureFlags.autoCommentDiscussion) {
            this.panel.log(`未开启讨论区自动回复功能，跳过：${title}`);
            SessionTracker.markSkipped(itemKey, 'auto-comment-off');
            continue;
          }
          SessionTracker.incrementAttempt(itemKey);
          await this.autoCommentItem(item, '讨论', true);
          return true;
        }
        if (tagHref.includes('zuoye')) {
          const featureFlags = Store.getFeatureConf();
          if (!featureFlags.autoAI) {
            this.panel.log(`已关闭AI自动答题，跳过：${title}`);
            SessionTracker.markSkipped(itemKey, 'auto-ai-off');
            continue;
          }
          SessionTracker.incrementAttempt(itemKey);
          await this.handleHomework(item);
          return true;
        }

        this.panel.log(`类型未知，已跳过：${title}`);
        SessionTracker.markSkipped(itemKey, 'unknown');
      }
      return false;
    }

    async playAudioItem(item, title) {
      this.panel.log(`开始播放音频：${title}`);
      if (await this.openEntry(item)) return;
      const hasAudio = await Utils.poll(() => Boolean(document.querySelector('audio')), { interval: 500, timeout: 8000 });
      if (!hasAudio && location.pathname.includes('/studentLog/')) {
        this.panel.log('未进入播放页，跳过本次等待');
        return;
      }
      await Utils.sleep(1500);
      const audio = document.querySelector('audio');
      if (audio) Player.ensureVideoReplay(audio);
      Player.applyMediaDefault(audio);
      const progressNode = document.querySelector('.progress-wrap')?.querySelector('.text');
      await Utils.poll(() => {
        Utils.dismissPopups();
        return Utils.isProgressDone(progressNode?.innerHTML);
      }, { interval: 3000, timeout: await Utils.getDDL() });
      this.panel.log(`${title} 播放完成，等待进度同步...`);
      await Utils.sleep(2000);
      history.back();
      await Utils.sleep(1500);
    }

    async playVideoItem(item, title) {
      this.panel.log(`开始播放视频：${title}`);
      if (await this.openEntry(item)) return;
      const hasVideo = await Utils.poll(() => Boolean(document.querySelector('video')), { interval: 500, timeout: 8000 });
      if (!hasVideo && location.pathname.includes('/studentLog/')) {
        this.panel.log('未进入播放页，跳过本次等待');
        return;
      }
      await Utils.sleep(1500);
      const video = document.querySelector('video');
      if (video) Player.ensureVideoReplay(video);
      Player.applySpeed();
      Player.mute();
      const stopObserve = Player.observePause(video);
      const progressNode = document.querySelector('.progress-wrap')?.querySelector('.text');
      await Utils.poll(() => {
        Utils.dismissPopups();
        return Utils.isProgressDone(progressNode?.innerHTML);
      }, { interval: 3000, timeout: await Utils.getDDL() });
      stopObserve();
      this.panel.log(`${title} 播放完成，等待进度同步...`);
      await Utils.sleep(2000);
      history.back();
      await Utils.sleep(1500);
    }

    async autoCommentItem(item, typeText, shouldPost = true) {
      this.panel.log(`开始处理${typeText}：${item.querySelector('h2')?.innerText || ''}`);
      if (await this.openEntry(item)) return;
      await Utils.sleep(1500);

      // 滚动页面触发已读状态与评论加载
      window.scrollTo(0, document.body.scrollHeight);
      await Utils.sleep(1000);
      window.scrollTo(0, 0);
      await Utils.sleep(1500);

      if (!shouldPost) {
        this.panel.log(`${typeText}已浏览（未开启${typeText}区自动回复）`);
        history.back();
        await Utils.sleep(1500);
        return;
      }

      const commentSelectors = [
        '.comment-text',
        '#new_discuss .new_discuss_list .cont_detail',
        '.new_discuss_list dd .cont_detail',
        '.cont_detail.word-break',
        '.comment-content',
        '.discuss-content'
      ];
      let firstComment = '';
      for (let retry = 0; retry < 30 && !firstComment; retry++) {
        for (const sel of commentSelectors) {
          const list = document.querySelectorAll(sel);
          for (const node of list) {
            const txt = AiWorkspace.normalizeText(node?.innerText || '');
            if (txt) {
              firstComment = txt;
              break;
            }
          }
          if (firstComment) break;
        }
        if (!firstComment) await Utils.sleep(500);
      }
      if (!firstComment) {
        this.panel.log('未找到评论内容，跳过自动回复');
      } else {
        const input = document.querySelector('.el-textarea__inner, textarea');
        if (input) {
          input.focus();
          input.value = firstComment;
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          await Utils.sleep(800);
          const sendBtn = document.querySelector('.el-button.submitComment') ||
            document.querySelector('.publish_discuss .postBtn button') ||
            [...document.querySelectorAll('button, .el-button, .rain-btn')].find(b =>
              AiWorkspace.isVisibleElement(b)
              && /发送|发表|发布|回复|提交/.test(AiWorkspace.normalizeText(b.innerText))
              && !b.disabled && !b.classList.contains('is-disabled') && !b.classList.contains('disabled')
            ) ||
            document.querySelector('.el-button--primary');
          if (sendBtn && !sendBtn.disabled && !sendBtn.classList.contains('is-disabled') && !sendBtn.classList.contains('disabled')) {
            sendBtn.click();
            this.panel.log(`已在${typeText}区发表评论`);
            await Utils.sleep(1000);
          } else {
            this.panel.log('发送按钮不可用或不存在');
          }
        } else {
          this.panel.log('未找到评论输入框，跳过');
        }
      }
      await Utils.sleep(1500);
      history.back();
      await Utils.sleep(1500);
    }

    async handleHomework(item) {
      this.panel.log('进入作业，启动 OCR + AI 自动答题');
      if (await this.openEntry(item)) return;
      await Utils.sleep(1500);
      await Solver.solveExercisePage(this.panel);
      history.back();
      await Utils.sleep(1500);
    }

    async handleClassroom(course) {
      this.panel.log('进入课堂模式...');
      if (await this.openEntry(course)) return;
      await Utils.sleep(5000);
      const iframe = document.querySelector('iframe.lesson-report-mobile');
      if (!iframe || !iframe.contentDocument) {
        this.panel.log('未找到课堂 iframe，跳过');
        return;
      }
      const video = iframe.contentDocument.querySelector('video');
      const audio = iframe.contentDocument.querySelector('audio');
      if (video) {
        Player.ensureVideoReplay(video);
        Player.applyMediaDefault(video);
        await Player.waitForEnd(video);
      }
      if (audio) {
        Player.ensureVideoReplay(audio);
        Player.applyMediaDefault(audio);
        await Player.waitForEnd(audio);
      }
      await Utils.sleep(2000);
      history.go(-1);
      await Utils.sleep(1500);
    }

    // 等待课件视频播放完毕；播放器被关闭（弹窗关闭/元素销毁）时自动重新打开
    async waitCoursewareVideo() {
      const deadline = await Utils.getDDL();
      const start = Date.now();
      let boundVideo = null;
      let stopObserve = () => { };
      let reopenAttempts = 0;
      try {
        while (Date.now() - start < deadline) {
          Utils.dismissPopups();
          const video = document.querySelector('video');
          const display = document.querySelector('.xt_video_player_current_time_display');
          if (!video) {
            // 播放器被关闭或视频元素被销毁，重新打开视频框
            const videoBox = document.querySelector('.video-box');
            if (videoBox && !videoBox.innerText.includes('已完成')) {
              this.panel.log('播放器被关闭，正在重新打开');
              videoBox.click();
              boundVideo = null;
            }
            reopenAttempts++;
            if (reopenAttempts >= 4) {
              this.panel.log('播放器恢复失败，刷新页面重试');
              location.reload();
              return false;
            }
            await Utils.sleep(2000);
            continue;
          }
          reopenAttempts = 0;
          if (!display) {
            // 播放器加载中，等待渲染
            await Utils.sleep(800);
            continue;
          }
          if (video !== boundVideo) {
            stopObserve();
            Player.ensureVideoReplay(video);
            Player.applySpeed();
            Player.mute();
            boundVideo = video;
            stopObserve = Player.observePause(video);
          }
          const times = display.innerText || '';
          const [nowTime, totalTime] = times.split(' / ');
          if (nowTime && totalTime && nowTime === totalTime) {
            await Utils.sleep(2000);
            return true;
          }
          await Utils.sleep(800);
        }
        return false;
      } finally {
        stopObserve();
      }
    }

    async handleCourseware(course, itemKey) {
      const tableData = course.parentNode?.parentNode?.parentNode?.__vue__?.tableData;
      const deadlinePassed = (tableData?.deadline || tableData?.end) ? (tableData.deadline < Date.now() || tableData.end < Date.now()) : false;
      if (deadlinePassed) {
        this.panel.log(`${course.querySelector('h2')?.innerText || '课件'} 已结课，跳过`);
        SessionTracker.markSkipped(itemKey, 'deadline');
        return;
      }
      if (await this.openEntry(course)) return;
      await Utils.sleep(3000);

      // 检测"查看课件"按钮（课件概况页专用）
      const checkBtn = document.querySelector('.ppt_img_box .check') || document.querySelector('p.check');
      if (checkBtn && checkBtn.innerText?.trim() === '查看课件') {
        this.panel.log('检测到"查看课件"按钮，正在点击...');
        checkBtn.click();
        await Utils.sleep(2000);
      }
      const classType = document.querySelector('.el-card__header')?.innerText || '';
      const className = document.querySelector('.dialog-header')?.firstElementChild?.innerText || '课件';
      if (classType.includes('PPT')) {
        const slides = document.querySelector('.swiper-wrapper')?.children || [];
        this.panel.log(`开始播放 PPT：${className}`);
        for (let i = 0; i < slides.length; i++) {
          slides[i].click();
          this.panel.log(`${className}：第 ${i + 1} 张`);
          await Utils.sleep(Config.pptInterval);
        }
        await Utils.sleep(Config.pptInterval);
        const videoBoxes = document.querySelectorAll('.video-box');
        if (videoBoxes?.length) {
          this.panel.log('PPT 中有视频，继续播放');
          for (let i = 0; i < videoBoxes.length; i++) {
            if (videoBoxes[i].innerText === '已完成') {
              this.panel.log(`第 ${i + 1} 个视频已完成，跳过`);
              continue;
            }
            videoBoxes[i].click();
            await Utils.sleep(2000);
            await this.waitCoursewareVideo();
          }
        }
        this.panel.log(`${className} 已播放完毕`);
      } else {
        const videoBox = document.querySelector('.video-box');
        if (videoBox) {
          videoBox.click();
          await Utils.sleep(1800);
          await this.waitCoursewareVideo();
          this.panel.log(`${className} 视频播放完毕`);
        }
      }
      await Utils.sleep(1500);
      history.back();
      await Utils.sleep(1500);
    }
  }

  // ---- pro/lms 旧版（扫描第一个未完成项） ----
  class ProOldRunner {
    constructor(panel) {
      this.panel = panel;
      this.maxAttempts = 3;
    }
    isLeafDone(el) {
      return Utils.detectElementCompletion(el).completed;
    }
    async run() {
      const ready = await Utils.poll(
        () => document.querySelectorAll('.leaf-detail').length > 0,
        { interval: 500, timeout: 15000 }
      );
      const leafDetail = [...document.querySelectorAll('.leaf-detail')];
      if (!ready || !leafDetail.length) {
        this.panel.log('未找到课程目录列表（.leaf-detail），请刷新或确认处于目录页');
        this.panel.resetStartButton('开始刷课');
        return;
      }
      const featureFlags = Store.getFeatureConf();
      for (let i = 0; i < leafDetail.length; i++) {
        const el = leafDetail[i];
        const iconCls = el.firstChild?.querySelector('i')?.className || '';
        const title = AiWorkspace.normalizeText(el.innerText || `第${i + 1}项`).slice(0, 80);
        const itemKey = `pro_old|${iconCls}|${i}|${title}`;
        const info = Utils.detectElementCompletion(el);
        console.log('[YKT] pro-leaf', i, title, info.completed, info.reason);
        if (info.completed) continue;
        if (SessionTracker.isSkipped(itemKey)) continue;
        if (SessionTracker.getAttempts(itemKey) >= this.maxAttempts) {
          SessionTracker.markSkipped(itemKey, 'max-attempts');
          continue;
        }
        const canHandle = iconCls.includes('shipin')
          || iconCls.includes('tuwen')
          || (iconCls.includes('zuoye') && featureFlags.autoAI);
        if (!canHandle) {
          this.panel.log(`课程暂不支持自动处理，已跳过：${title}`);
          SessionTracker.markSkipped(itemKey, 'unsupported');
          continue;
        }
        SessionTracker.incrementAttempt(itemKey);
        this.panel.log(`🔍 打开第一个未完成条目 [${i + 1}/${leafDetail.length}]：${title}`);
        const openRes = await Utils.clickAndCaptureOpen(el);
        if (openRes.status === 'open-captured') {
          this.panel.log('捕获到新窗口跳转，改为当前标签页打开（避免弹窗拦截）...');
          location.href = openRes.url;
        }
        return;
      }
      this.panel.log('未发现未完成条目，课程刷完啦 🎉');
      this.panel.resetStartButton('刷完啦~');
      Store.clearPendingAutoStart();
      SessionTracker.clear();
    }
  }

  // ---- pro/lms 新版（主要逻辑） ----
  class ProNewRunner {
    constructor(panel) {
      this.panel = panel;
    }
    getReturnUrl() {
      const classroomId = Utils.getCurrentClassroomId();
      if (!classroomId) return '';
      const pending = Store.getPendingAutoStart();
      if (pending && pending.classroomId === classroomId && pending.returnUrl && pending.returnUrl !== location.href) {
        return pending.returnUrl;
      }
      const savedDir = Store.getDirectoryUrl(classroomId);
      if (savedDir && savedDir !== location.href) return savedDir;
      return '';
    }
    async run() {
      preventScreenCheck();
      let classCount = Store.getProClassCount();
      while (true) {
        this.panel.log(`准备处理当前集（第 ${classCount} 步）...`);
        await Utils.sleep(2000);
        const className = document.querySelector('.header-bar')?.firstElementChild?.innerText || '';
        const classType = document.querySelector('.header-bar')?.firstElementChild?.firstElementChild?.getAttribute('class') || '';
        const classStatus = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
        if (classType.includes('tuwen')) {
          this.panel.log(`正在阅读图文：${className}`);
          window.scrollTo(0, document.body.scrollHeight);
          await Utils.sleep(1000);
          window.scrollTo(0, 0);
          await Utils.sleep(1500);
          if (Store.getFeatureConf().autoCommentGraphic) {
            await new AiWorkspaceRunner(this.panel).postAutoComment('图文');
          }
        } else if (classType.includes('taolun')) {
          this.panel.log(`讨论区暂不自动发帖，${className}`);
          await Utils.sleep(2000);
        } else if (classType.includes('shipin') && !Utils.isProgressDone(classStatus)) {
          this.panel.log(`2s 后开始播放：${className}`);
          await Utils.sleep(2000);
          let statusTimer;
          let videoTimer;
          try {
            statusTimer = setInterval(() => {
              const status = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
              if (Utils.isProgressDone(status)) {
                this.panel.log(`${className} 播放完毕`);
                clearInterval(statusTimer);
                statusTimer = null;
              }
            }, 200);

            const videoWaitStart = Date.now();
            videoTimer = setInterval(() => {
              const video = document.querySelector('video');
              if (video) {
                setTimeout(() => {
                  Player.ensureVideoReplay(video);
                  Player.applySpeed();
                  Player.mute();
                  Player.observePause(video);
                }, 2000);
                clearInterval(videoTimer);
                videoTimer = null;
              } else if (Date.now() - videoWaitStart > 20000) {
                location.reload();
              }
            }, 5000);

            await Utils.sleep(8000);
            await Utils.poll(() => {
              const status = document.querySelector('#app > div.app_index-wrapper > div.wrap > div.viewContainer.heightAbsolutely > div > div > div > div > section.title')?.lastElementChild?.innerText || '';
              return Utils.isProgressDone(status);
            }, { interval: 1000, timeout: await Utils.getDDL() });
            await Utils.sleep(2000);
          } finally {
            if (statusTimer) clearInterval(statusTimer);
            if (videoTimer) clearInterval(videoTimer);
          }
        } else if (classType.includes('zuoye')) {
          const featureFlags = Store.getFeatureConf();
          if (featureFlags.autoAI) {
            this.panel.log(`进入作业：${className}，启动 AI 自动答题`);
            await Solver.solveExercisePage(this.panel);
          } else {
            this.panel.log(`进入作业：${className}（未开启 AI 自动答题）`);
            await Utils.sleep(2000);
          }
        } else if (classType.includes('kaoshi')) {
          this.panel.log(`进入考试：${className}（不会自动答题）`);
          await Utils.sleep(2000);
        } else if (classType.includes('ketang')) {
          this.panel.log(`进入课堂：${className}（暂无自动功能）`);
          await Utils.sleep(2000);
        } else {
          this.panel.log(`已完成或已看过：${className}`);
          await Utils.sleep(2000);
        }

        const returnUrl = this.getReturnUrl();
        if (returnUrl) {
          const classroomId = Utils.getCurrentClassroomId();
          if (classroomId) Store.setPendingAutoStart(classroomId, returnUrl);
          this.panel.log('当前条目处理完毕，返回目录页重新检测第一个未完成条目');
          location.href = returnUrl;
          return;
        }

        this.panel.log(`第 ${classCount} 步处理完毕`);
        classCount++;
        Store.setProClassCount(classCount);
        const nextBtn = document.querySelector('.btn-next');
        if (nextBtn) {
          const event1 = new Event('mousemove', { bubbles: true });
          event1.clientX = 9999;
          event1.clientY = 9999;
          nextBtn.dispatchEvent(event1);
          nextBtn.dispatchEvent(new Event('click'));
        } else {
          localStorage.removeItem(Config.storageKeys.proClassCount);
          this.panel.log('课程播放完毕 🎉');
          Store.clearPendingAutoStart();
          SessionTracker.clear();
          this.panel.resetStartButton('开始刷课');
          break;
        }
      }
    }
  }

  // ---- ai-workspace 新版学习空间 ----
  class AiWorkspaceRunner {
    constructor(panel) {
      this.panel = panel;
      this.maxAttempts = 3;
    }

    // 获取要跳转回去的课程目录页地址（优先级：本次续跑记录 > 持久目录记忆 > referrer > opener > 默认 studentLog）
    getReturnUrl() {
      const route = AiWorkspace.getRoute();
      if (!route || !route.classroomId) return '';
      const isDirUrl = url => Boolean(url && (url.includes('/v2/web/studentLog/') || url.includes('/studycontent')));

      const pending = Store.getPendingAutoStart();
      if (pending && pending.classroomId === route.classroomId && isDirUrl(pending.returnUrl)) {
        return pending.returnUrl;
      }

      const savedDir = Store.getDirectoryUrl(route.classroomId);
      if (isDirUrl(savedDir)) {
        return savedDir;
      }

      try {
        if (document.referrer && new URL(document.referrer).origin === location.origin && isDirUrl(document.referrer)) {
          return document.referrer;
        }
      } catch (_) {
        // ignore invalid referrer
      }

      const sourceWindow = this.getSourceWindow();
      try {
        const openerHref = sourceWindow?.location?.href || '';
        if (isDirUrl(openerHref)) return openerHref;
      } catch (_) {
        // ignore cross-origin opener
      }

      return `${location.origin}/v2/web/studentLog/${route.classroomId}`;
    }

    getLeafKey(el, idx) {
      const title = AiWorkspace.normalizeText(el?.innerText || '').slice(0, 80);
      return `aiws|${idx}|${title}`;
    }

    async autoSelect() {
      const returnUrl = this.getReturnUrl();
      // 1. 从传统的 v2 - pro / lms 的目录新开标签页进入（开始刷课）的
      if (returnUrl) {
        await this.returnToSource(returnUrl);
      } else {
        // 2. 直接从 ai-workspace 页面进入（开始刷课）的：每次从头检测第一个未完成条目
        await this.findAndOpenFirstIncomplete();
      }
    }

    // 获取父窗口对象 window.opener
    getSourceWindow() {
      try {
        if (!window.opener || window.opener.closed) return null;
        if (window.opener.location.origin !== location.origin) return null;
        return window.opener;
      } catch (_) {
        return null;
      }
    }

    async returnToSource(returnUrl) {
      const route = AiWorkspace.getRoute();
      if (route?.classroomId) {
        Store.setPendingAutoStart(route.classroomId, returnUrl);
      }
      this.panel.log('处理完成，返回课程目录页重新检测第一个未完成条目');
      await Utils.sleep(1500);
      const sourceWindow = this.getSourceWindow();
      if (sourceWindow) {
        try {
          const sameBase = sourceWindow.location.href.split('#')[0] === returnUrl.split('#')[0];
          if (sameBase) {
            sourceWindow.location.reload();
          } else {
            sourceWindow.location.href = returnUrl;
          }
          sourceWindow.focus();
          this.panel.resetStartButton('已返回目录');
          window.close();
          return true;
        } catch (e) {
          console.error('跳转父窗口异常', e);
        }
      }
      if (location.href !== returnUrl) {
        location.href = returnUrl;
      } else {
        history.back();
      }
      return true;
    }

    async handleMedia(route) {
      const title = AiWorkspace.getActiveLeafTitle() || `${route.type} ${route.leafId}`;
      this.panel.log(`开始播放：${title}`);
      const ready = await Utils.poll(() => Boolean(AiWorkspace.getMedia()), { interval: 500, timeout: 20000 });
      let media = AiWorkspace.getMedia();
      if (!ready || !media) {
        this.panel.log('未找到视频/音频元素，停止当前轮次');
        return false;
      }

      const progressText = [
        document.querySelector('.progress-wrap .text')?.innerText,
        document.querySelector('.video-progress')?.innerText,
        document.querySelector('[class*="progress-text"]')?.innerText
      ].filter(Boolean).join(' ');
      if (Utils.isProgressDone(progressText)) {
        this.panel.log(`${title} 页面已显示完成，跳过播放并返回目录`);
        return true;
      }

      Player.ensureVideoReplay(media);
      const playbackState = { completed: false };
      const shouldResume = () => !playbackState.completed;
      let stopObserve = () => { };
      if (media.tagName.toLowerCase() === 'video') {
        Player.applySpeed();
        Player.mute();
        stopObserve = Player.observePause(media, shouldResume);
      } else {
        Player.applyMediaDefault(media);
      }
      const stopKeepAlive = AiWorkspace.keepAlive(shouldResume);
      this.panel.log(`已接管播放器：${media.tagName.toLowerCase()}，目标倍速 ${Store.getPlaybackRate()}x，静音开启`);
      try {
        let startTime = Number(media.currentTime || 0);
        const started = await Utils.poll(() => {
          const currentMedia = AiWorkspace.getMedia();
          if (currentMedia) media = currentMedia;
          if (!media) return false;
          const currentTime = Number(media.currentTime || 0);
          return currentTime > startTime + 0.5 || (!media.paused && media.readyState >= 2 && currentTime > startTime + 0.2);
        }, { interval: 500, timeout: 15000 });
        if (!started) {
          this.panel.log('未确认到视频实际开始播放，停止当前轮次');
          return false;
        }
        startTime = Number(media.currentTime || 0);

        let resolveEnded;
        const endedPromise = new Promise(resolve => {
          resolveEnded = resolve;
        });
        const onEnded = () => {
          playbackState.completed = true;
          resolveEnded(true);
        };
        media.addEventListener('ended', onEnded);
        const done = await Promise.race([
          endedPromise,
          Utils.poll(() => {
            if (playbackState.completed) return true;
            const currentMedia = AiWorkspace.getMedia();
            if (currentMedia) media = currentMedia;
            if (AiWorkspace.isPlayerDone(media, { startTime, minPlayedDelta: 3 })) {
              playbackState.completed = true;
              return true;
            }
            return false;
          }, { interval: 1000, timeout: await Utils.getDDL() })
        ]);
        media.removeEventListener('ended', onEnded);
        playbackState.completed = true;
        if (!done) {
          this.panel.log('等待播放完成超时，停止当前轮次');
          return false;
        }
      } finally {
        stopObserve();
        stopKeepAlive();
      }

      this.panel.log(`${title} 播放完成，等待进度同步...`);
      await Utils.sleep(2000);
      return true;
    }

    async handleExercise(route) {
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoAI) {
        this.panel.log('已关闭 AI 自动答题，作业将直接跳过');
        return true;
      }
      this.panel.log(`开始处理作业：${AiWorkspace.getActiveLeafTitle() || route.leafId}`);
      return Solver.solveExercisePage(this.panel);
    }

    async postAutoComment(typeText = '讨论') {
      const getDocs = () => {
        const docs = [document];
        for (const f of document.querySelectorAll('iframe')) {
          if (f.id === 'ykt-helper-iframe') continue;
          try {
            if (f.contentDocument?.body) docs.push(f.contentDocument);
          } catch (_) {
            // ignore cross-origin iframe
          }
        }
        return docs;
      };
      const commentSelectors = [
        '.comment-text',
        '#new_discuss .new_discuss_list .cont_detail',
        '.new_discuss_list dd .cont_detail',
        '.cont_detail.word-break',
        '.comment-content',
        '.discuss-content'
      ];
      let targetDoc = null;
      let firstComment = '';
      for (let retry = 0; retry < 20 && !firstComment; retry++) {
        for (const d of getDocs()) {
          for (const sel of commentSelectors) {
            const nodes = d.querySelectorAll(sel);
            for (const node of nodes) {
              const txt = AiWorkspace.normalizeText(node?.innerText || '');
              if (txt) {
                firstComment = txt;
                targetDoc = d;
                break;
              }
            }
            if (firstComment) break;
          }
          if (firstComment) break;
        }
        if (!firstComment) await Utils.sleep(500);
      }
      if (!firstComment || !targetDoc) {
        this.panel.log(`未找到可参考的${typeText}回复，跳过`);
        return false;
      }
      const input = targetDoc.querySelector('.el-textarea__inner, textarea');
      if (!input) {
        this.panel.log(`未找到${typeText}输入框，跳过`);
        return false;
      }
      input.focus();
      input.value = firstComment;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      input.dispatchEvent(new Event('change', { bubbles: true }));
      await Utils.sleep(800);
      const sendBtn = targetDoc.querySelector('.el-button.submitComment')
        || targetDoc.querySelector('.publish_discuss .postBtn button')
        || [...targetDoc.querySelectorAll('button, .el-button, .rain-btn')].find(b =>
          AiWorkspace.isVisibleElement(b)
          && /发送|发表|发布|回复|提交/.test(AiWorkspace.normalizeText(b.innerText))
          && !b.disabled && !b.classList.contains('is-disabled') && !b.classList.contains('disabled')
        )
        || targetDoc.querySelector('.el-button--primary');
      if (sendBtn && !sendBtn.disabled && !sendBtn.classList.contains('is-disabled') && !sendBtn.classList.contains('disabled')) {
        sendBtn.click();
        this.panel.log(`已在${typeText}区发表回复`);
        await Utils.sleep(1500);
        return true;
      }
      this.panel.log('未找到可用的发送按钮，跳过');
      return false;
    }

    async handleGraphic(route) {
      const featureFlags = Store.getFeatureConf();
      this.panel.log(`开始阅读图文：${AiWorkspace.getActiveLeafTitle() || route.leafId}`);
      await Utils.sleep(1200);
      for (const sel of ['.viewContainer', '.el-main', 'main', '.content']) {
        Utils.scrollToBottom(sel);
      }
      window.scrollTo(0, document.body.scrollHeight);
      await Utils.sleep(1000);
      window.scrollTo(0, 0);
      await Utils.sleep(1500);
      if (featureFlags.autoCommentGraphic) {
        await this.postAutoComment('图文');
      } else {
        this.panel.log('图文已阅读（未开启图文区自动回复）');
      }
      return true;
    }

    async handleForum(route) {
      const featureFlags = Store.getFeatureConf();
      if (!featureFlags.autoCommentDiscussion) {
        this.panel.log('未开启讨论区自动回复，跳过当前讨论');
        return true;
      }
      this.panel.log(`开始处理讨论区：${AiWorkspace.getActiveLeafTitle() || route.leafId}`);
      await this.postAutoComment('讨论');
      return true;
    }

    // 从头到尾扫描第一个未完成条目并打开
    async findAndOpenFirstIncomplete() {
      const list = [...(AiWorkspace.getAllScourse() || [])];
      if (!list.length) {
        this.panel.log('未找到课程目录列表');
        this.panel.resetStartButton('开始刷课');
        return false;
      }
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        const key = this.getLeafKey(el, i);
        const rawTitle = AiWorkspace.normalizeText(el.innerText || `第${i + 1}项`).slice(0, 40);
        const info = AiWorkspace.getLeafCompletionInfo(el);
        console.log('[YKT] leaf', i, rawTitle, info.completed, info.reason);
        if (info.completed) continue;
        if (SessionTracker.isSkipped(key)) continue;
        if (SessionTracker.getAttempts(key) >= this.maxAttempts) {
          const title = AiWorkspace.normalizeText(el.innerText || `第${i + 1}项`).slice(0, 40);
          this.panel.warn(`条目已达到最大重试次数(${this.maxAttempts})，本轮跳过：${title}`);
          SessionTracker.markSkipped(key, 'max-attempts');
          continue;
        }
        const attempt = SessionTracker.incrementAttempt(key);
        const title = AiWorkspace.normalizeText(el.innerText || `第${i + 1}项`).slice(0, 40);
        this.panel.log(`🔍 打开第一个未完成条目 [${i + 1}/${list.length}] (${attempt}/${this.maxAttempts})：${title}`);
        const clickTarget = el.firstChild || el;
        clickTarget.click();
        await Utils.sleep(2000);
        await this.run(false);
        return true;
      }
      this.panel.log('未发现更多未完成条目，课程刷完啦 🎉');
      this.panel.resetStartButton('刷完啦~');
      Store.clearPendingAutoStart();
      SessionTracker.clear();
      return false;
    }

    async run(preventScreenCheckSwitch = true) {
      // 仅开启一次防切屏
      if (preventScreenCheckSwitch) preventScreenCheck();
      const route = AiWorkspace.getRoute();
      if (!route) {
        this.panel.log('当前页面已离开 ai-workspace/lms-graph');
        return;
      }
      if (!route.leafId) {
        this.panel.log('未能识别当前知识点');
        return;
      }
      const returnUrl = this.getReturnUrl();
      if (preventScreenCheckSwitch && !returnUrl) {
        const activeBox = [...(AiWorkspace.getAllScourse() || [])]
          .find(el => el.firstChild?.classList?.contains('is-active'));
        if (activeBox && AiWorkspace.isLeafCompleted(activeBox)) {
          this.panel.log('当前条目已完成，从头检测第一个未完成条目...');
          await this.findAndOpenFirstIncomplete();
          return;
        }
      }
      let ok = false;
      if (route.type === 'video' || route.type === 'audio') {
        ok = await this.handleMedia(route);
      } else if (route.type === 'exercise') {
        ok = await this.handleExercise(route);
      } else if (route.type === 'forum') {
        ok = await this.handleForum(route);
      } else if (route.type === 'graph' || route.type === 'tuwen' || route.type === 'article') {
        ok = await this.handleGraphic(route);
      } else {
        this.panel.log(`当前类型为 ${route.type}，当前暂不自动处理此类型，自动跳过`);
        if (!returnUrl) {
          const list = [...(AiWorkspace.getAllScourse() || [])];
          const activeIdx = list.findIndex(el => el.firstChild?.classList?.contains('is-active'));
          if (activeIdx >= 0) {
            SessionTracker.markSkipped(this.getLeafKey(list[activeIdx], activeIdx), `unsupported-${route.type}`);
          }
        }
        await Utils.sleep(1500);
        ok = true;
      }
      if (!ok) this.panel.warn('(该条目可能未正常完成)，即将重新扫描...');
      await Utils.sleep(1500);
      await this.autoSelect();
    }
  }

  // ---- 路由 ----
  function start() {
    // ---- ai-workspace获取课程根目录信息并保存（处理完一个课程重定向到根目录） ----
    const classroomId = Utils.getCurrentClassroomId();
    const returnUrl = Utils.returnUrl()
    Store.setPendingAutoStart(classroomId, returnUrl);
    const aiRoute = AiWorkspace.getRoute();
    if (aiRoute) {
      panel.log(`正在匹配处理逻辑：ai-workspace/lms-graph/${aiRoute.type}`);
      new AiWorkspaceRunner(panel).run();
      return;
    }
    // ---- ai-workspace end
    const url = location.host;
    const path = location.pathname.split('/');
    const matchURL = `${url}${path[0]}/${path[1]}/${path[2]}`;
    panel.log(`正在匹配处理逻辑：${matchURL}`);
    if (matchURL.includes('yuketang.cn/v2/web') || matchURL.includes('gdufemooc.cn/v2/web')) {
      new V2Runner(panel).run();
    } else if (matchURL.includes('yuketang.cn/pro/lms') || matchURL.includes('gdufemooc.cn/pro/lms')) {
      const pathStr = location.pathname;
      const isStudyContent = pathStr.includes('/studycontent');
      const isLeafRoute = /\/(video|homework|exercise|article|forum|graph)\//.test(pathStr);
      if (isStudyContent) {
        new ProOldRunner(panel).run();
      } else if (document.querySelector('.btn-next') || isLeafRoute) {
        new ProNewRunner(panel).run();
      } else {
        new ProOldRunner(panel).run();
      }
    } else {
      panel.resetStartButton('开始刷课');
      panel.log('当前页面非刷课页面，应匹配 */v2/web/*、*/pro/lms/* 或 */ai-workspace/lms-graph/*');
    }
  }

  // ---- 启动 ----
  async function boot() {
    if (Utils.inIframe()) return;
    await Utils.waitForMountTarget();
    document.addEventListener('pointerdown', () => Notifier.unlock(), { capture: true, once: true });
    try {
      panel = createPanel();
      panel.log(`雨课堂刷课助手 v${Config.version} 已加载`);
      panel.setStartHandler(start);
      const currentClassroomId = Utils.getCurrentClassroomId();
      const currentDirUrl = Utils.returnUrl();
      if (currentClassroomId && currentDirUrl) {
        Store.setDirectoryUrl(currentClassroomId, currentDirUrl);
      }
      const pendingAutoStart = Store.getPendingAutoStart();
      if (
        pendingAutoStart
        && Utils.isSupportedLearningPage()
        && currentClassroomId
        && pendingAutoStart.classroomId === currentClassroomId
      ) {
        panel.log(`检测到跨页面跳转，自动恢复刷课：课堂 ${currentClassroomId}`);
        setTimeout(() => panel.start(false), 1200);
      }
    } catch (err) {
      console.error('面板初始化失败:', err);
    }
  }

  boot();

})();
