(function () {
  "use strict";

  var SUPPORTED = ["en", "fr", "sw", "de", "it"];
  var NON_DEFAULT = ["fr", "sw", "de", "it"];
  var LANG_META = {
    en: { code: "EN", name: "English", aria: "Switch language to English" },
    fr: { code: "FR", name: "Français", aria: "Passer la langue en français" },
    sw: { code: "SW", name: "Kiswahili", aria: "Badili lugha kuwa Kiswahili" },
    de: { code: "DE", name: "Deutsch", aria: "Sprache auf Deutsch umstellen" },
    it: { code: "IT", name: "Italiano", aria: "Cambia lingua in italiano" }
  };

  var PRIVACY_COURTESY = {
    fr: {
      badge: "Traduction de courtoisie",
      text: "Cette version française de la politique de confidentialité est fournie à titre informatif. En cas de divergence d’interprétation, les versions allemande et anglaise font juridiquement foi.",
      enLink: "Version anglaise",
      deLink: "Version allemande"
    },
    sw: {
      badge: "Tafsiri ya Hisani",
      text: "Toleo hili la Kiswahili la Sera ya Faragha limetolewa kwa urahisi wa msomaji. Ikiwa kutakuwa na tofauti yoyote ya tafsiri ya kisheria, matoleo ya Kiingereza na Kijerumani ndiyo yatakayokuwa na nguvu ya kisheria.",
      enLink: "Toleo la Kiingereza",
      deLink: "Toleo la Kijerumani"
    },
    it: {
      badge: "Traduzione di cortesia",
      text: "Questa versione italiana dell’Informativa sulla Privacy è fornita esclusivamente per comodità di lettura. In caso di discrepanze interpretative, fanno legalmente fede le versioni in inglese e tedesco.",
      enLink: "Versione inglese",
      deLink: "Versione tedesca"
    }
  };

  var SKIP_TAGS = { SCRIPT: 1, STYLE: 1, SVG: 1, NOSCRIPT: 1, CODE: 1, PRE: 1, TEXTAREA: 1 };
  var ATTRS = ["placeholder", "title", "aria-label", "alt"];

  var dictCache = Object.create(null);
  var origTextMap = new WeakMap();
  var origAttrMap = new WeakMap();
  var origHrefMap = new WeakMap();
  var origMeta = {
    title: document.title || "",
    description: ""
  };
  var isApplying = false;
  var observer = null;
  var currentLang = "en";
  var pageKey = "home";
  var basePath = "/";

  function parseLocation(pathname) {
    var path = pathname || "/";
    var m = path.match(/^\/(en|fr|sw|de|it)(?:\/(.*))?$/);
    if (m) {
      var code = m[1];
      var rest = "/" + (m[2] || "");
      return { lang: code, basePath: rest };
    }
    return { lang: "en", basePath: path };
  }

  function buildLocalizedPath(path, lang) {
    var clean = path || "/";
    if (clean.charAt(0) !== "/") clean = "/" + clean;
    if (lang === "en") return clean;
    if (clean === "/") return "/" + lang + "/";
    return "/" + lang + clean;
  }

  function detectPageKey(cleanBase) {
    var attr = document.documentElement.getAttribute("data-i18n-page");
    if (attr) return attr;
    if (cleanBase === "/" || cleanBase === "/index.html") return "home";
    if (/^\/privacy(\/|$)/.test(cleanBase)) return "privacy";
    if (/^\/onboarding\/account(\/|$)/.test(cleanBase)) return "account";
    if (/^\/onboarding\/admin(\/|$)/.test(cleanBase)) return "admin";
    if (/^\/onboarding(\/|$)/.test(cleanBase)) return "onboarding";
    return "notfound";
  }

  function normalizeText(str) {
    return String(str || "").replace(/\s+/g, " ").trim();
  }

  function isSkippedNode(node) {
    var el = node.nodeType === 1 ? node : node.parentElement;
    while (el && el.nodeType === 1) {
      if (SKIP_TAGS[el.tagName]) return true;
      if (el.getAttribute("translate") === "no") return true;
      if (el.hasAttribute("data-i18n-ignore")) return true;
      el = el.parentElement;
    }
    return false;
  }

  function persistLang(lang) {
    try {
      window.localStorage.setItem("faber_lang", lang);
    } catch (_) {}
    try {
      document.cookie = "faber_lang=" + encodeURIComponent(lang) + "; Path=/; SameSite=Lax; Max-Age=31536000";
    } catch (_) {}
  }

  function compileDict(raw) {
    var t = (raw && raw.t) || {};
    var reverse = Object.create(null);
    var keys = Object.keys(t);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      var v = t[k];
      if (typeof v === "string" && v && !reverse[v]) {
        reverse[v] = k;
      }
    }
    var patterns = [];
    if (raw && Array.isArray(raw.p)) {
      for (var j = 0; j < raw.p.length; j++) {
        var pair = raw.p[j];
        if (Array.isArray(pair) && pair.length >= 2) {
          try {
            patterns.push([new RegExp(pair[0]), pair[1]]);
          } catch (_) {}
        }
      }
    }
    return {
      meta: (raw && raw.meta) || {},
      t: t,
      reverse: reverse,
      patterns: patterns
    };
  }

  function loadDict(lang) {
    if (lang === "en") return Promise.resolve(null);
    if (dictCache[lang]) return Promise.resolve(dictCache[lang]);
    var url = "/i18n/" + encodeURIComponent(pageKey) + "." + encodeURIComponent(lang) + ".json";
    return window
      .fetch(url, { credentials: "same-origin" })
      .then(function (res) {
        if (!res.ok) throw new Error("i18n dict " + res.status);
        return res.json();
      })
      .then(function (json) {
        var compiled = compileDict(json);
        dictCache[lang] = compiled;
        return compiled;
      })
      .catch(function () {
        return null;
      });
  }

  function translateValue(enNorm, dict) {
    if (!dict || !enNorm) return enNorm;
    if (Object.prototype.hasOwnProperty.call(dict.t, enNorm)) {
      return dict.t[enNorm];
    }
    for (var i = 0; i < dict.patterns.length; i++) {
      var re = dict.patterns[i][0];
      var tpl = dict.patterns[i][1];
      var m = enNorm.match(re);
      if (m) {
        return tpl.replace(/\$(\d+)/g, function (_, idxStr) {
          var group = m[Number(idxStr)] || "";
          var gNorm = normalizeText(group);
          if (gNorm && Object.prototype.hasOwnProperty.call(dict.t, gNorm)) {
            return dict.t[gNorm];
          }
          return group;
        });
      }
    }
    return enNorm;
  }

  function applyWhitespace(raw, translated) {
    var lead = raw.match(/^\s*/)[0];
    var trail = raw.match(/\s*$/)[0];
    return lead + translated + trail;
  }

  function isLocalizableInternalHref(href) {
    if (!href || href.charAt(0) !== "/" || href.indexOf("//") === 0) return false;
    if (href.indexOf("/api/") === 0 || href.indexOf("/i18n/") === 0) return false;
    var pathOnly = href.split(/[?#]/)[0];
    if (/\.[a-z0-9]{2,5}$/i.test(pathOnly) && !/\.html$/i.test(pathOnly)) return false;
    return true;
  }

  function rewriteInternalLinks(root, lang) {
    var links = (root || document).querySelectorAll("a[href]");
    for (var i = 0; i < links.length; i++) {
      var a = links[i];
      if (a.hasAttribute("data-faber-lang") || a.hasAttribute("data-i18n-raw-href")) continue;
      var origHref = origHrefMap.get(a);
      if (origHref === undefined) {
        var currentHref = a.getAttribute("href") || "";
        if (!isLocalizableInternalHref(currentHref)) continue;
        // Strip any existing language prefix from SSR links so origHref is canonical English
        var hashIdx = currentHref.indexOf("#");
        var hash = hashIdx >= 0 ? currentHref.slice(hashIdx) : "";
        var beforeHash = hashIdx >= 0 ? currentHref.slice(0, hashIdx) : currentHref;
        var qIdx = beforeHash.indexOf("?");
        var query = qIdx >= 0 ? beforeHash.slice(qIdx) : "";
        var pathPart = qIdx >= 0 ? beforeHash.slice(0, qIdx) : beforeHash;
        var parsed = parseLocation(pathPart);
        origHref = parsed.basePath + query + hash;
        origHrefMap.set(a, origHref);
      }
      var hIdx = origHref.indexOf("#");
      var h = hIdx >= 0 ? origHref.slice(hIdx) : "";
      var bh = hIdx >= 0 ? origHref.slice(0, hIdx) : origHref;
      var qi = bh.indexOf("?");
      var q = qi >= 0 ? bh.slice(qi) : "";
      var p = qi >= 0 ? bh.slice(0, qi) : bh;
      var nextHref = buildLocalizedPath(p, lang) + q + h;
      if (a.getAttribute("href") !== nextHref) {
        a.setAttribute("href", nextHref);
      }
    }
  }

  function processElementAttrs(el, dict, ssrReverse) {
    if (!el || el.nodeType !== 1 || isSkippedNode(el)) return;
    var stored = origAttrMap.get(el);
    for (var i = 0; i < ATTRS.length; i++) {
      var attr = ATTRS[i];
      if (!el.hasAttribute(attr)) continue;
      var cur = el.getAttribute(attr) || "";
      var normCur = normalizeText(cur);
      if (!normCur) continue;
      var enVal;
      if (stored && Object.prototype.hasOwnProperty.call(stored, attr)) {
        enVal = stored[attr];
      } else {
        enVal = (ssrReverse && ssrReverse[normCur]) || normCur;
        if (!stored) {
          stored = Object.create(null);
          origAttrMap.set(el, stored);
        }
        stored[attr] = enVal;
      }
      var nextVal = dict ? translateValue(enVal, dict) : enVal;
      if (nextVal !== cur) {
        el.setAttribute(attr, nextVal);
      }
    }
  }

  function processTextNode(node, dict, ssrReverse, isMutation) {
    if (!node || node.nodeType !== 3 || isSkippedNode(node)) return;
    var raw = node.nodeValue || "";
    var norm = normalizeText(raw);
    if (!norm) return;
    var rec = origTextMap.get(node);
    if (!rec) {
      var enKey = (ssrReverse && ssrReverse[norm]) || norm;
      rec = { en: enKey, raw: raw };
      origTextMap.set(node, rec);
    } else if (isMutation && currentLang !== "en" && dict) {
      // Only refresh canonical en key when page JS dynamically replaces this text node's content
      var expected = translateValue(rec.en, dict);
      if (norm !== expected && norm !== rec.en) {
        rec = { en: (ssrReverse && ssrReverse[norm]) || norm, raw: raw };
        origTextMap.set(node, rec);
      }
    }
    var target = dict ? translateValue(rec.en, dict) : rec.en;
    var finalText = applyWhitespace(raw, target);
    if (node.nodeValue !== finalText) {
      node.nodeValue = finalText;
    }
  }

  function translateSubtree(root, dict, ssrReverse, isMutation) {
    if (!root) return;
    isApplying = true;
    try {
      if (root.nodeType === 1) {
        processElementAttrs(root, dict, ssrReverse);
      }
      var walker = document.createTreeWalker(
        root,
        NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
        null
      );
      var node;
      while ((node = walker.nextNode())) {
        if (node.nodeType === 1) {
          processElementAttrs(node, dict, ssrReverse);
        } else if (node.nodeType === 3) {
          processTextNode(node, dict, ssrReverse, isMutation);
        }
      }
      rewriteInternalLinks(root.nodeType === 9 ? document : root, currentLang);
    } finally {
      isApplying = false;
    }
  }

  function updateMeta(lang, dict) {
    document.documentElement.lang = lang;
    document.documentElement.setAttribute("data-i18n-lang", lang);
    var descEl = document.querySelector('meta[name="description"]');
    if (!origMeta.description && descEl) {
      origMeta.description = descEl.getAttribute("content") || "";
    }
    if (lang === "en") {
      if (origMeta.title) document.title = origMeta.title;
      if (descEl && origMeta.description) descEl.setAttribute("content", origMeta.description);
    } else if (dict && dict.meta) {
      if (dict.meta.title) document.title = dict.meta.title;
      if (descEl && dict.meta.description) descEl.setAttribute("content", dict.meta.description);
    }
  }

  function updatePrivacyCourtesyBanner(lang) {
    var banner = document.getElementById("privacy-courtesy-banner");
    if (!banner) return;
    var info = PRIVACY_COURTESY[lang];
    if (!info) {
      banner.style.display = "none";
      banner.setAttribute("aria-hidden", "true");
      return;
    }
    banner.style.display = "block";
    banner.setAttribute("aria-hidden", "false");
    var badgeEl = banner.querySelector("[data-courtesy-badge]");
    var textEl = banner.querySelector("[data-courtesy-text]");
    var enEl = banner.querySelector("[data-courtesy-en]");
    var deEl = banner.querySelector("[data-courtesy-de]");
    if (badgeEl) badgeEl.textContent = info.badge;
    if (textEl) textEl.textContent = info.text;
    if (enEl) {
      enEl.textContent = info.enLink;
      enEl.setAttribute("href", "/privacy/");
    }
    if (deEl) {
      deEl.textContent = info.deLink;
      deEl.setAttribute("href", "/de/privacy/");
    }
  }

  function injectStyles() {
    if (document.getElementById("faber-i18n-styles")) return;
    var style = document.createElement("style");
    style.id = "faber-i18n-styles";
    style.textContent = [
      ".faber-lang-switcher{position:relative;display:inline-flex;align-items:center;font-family:Inter,-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;z-index:60;}",
      ".faber-lang-btn{display:inline-flex;align-items:center;gap:6px;padding:7px 11px;border-radius:6px;background:rgba(255,255,255,0.04);border:1px solid rgba(229,184,91,0.38);color:#F7EEDB;font-size:12px;font-weight:600;letter-spacing:0.08em;cursor:pointer;line-height:1;transition:border-color .18s ease,background .18s ease,color .18s ease;}",
      ".faber-lang-btn:hover,.faber-lang-btn[aria-expanded='true']{background:rgba(229,184,91,0.12);border-color:#E5B85B;color:#FFFFFF;}",
      ".faber-lang-btn svg{width:14px;height:14px;flex-shrink:0;color:#E5B85B;}",
      ".faber-lang-caret{width:11px!important;height:11px!important;opacity:.8;transition:transform .18s ease;}",
      ".faber-lang-btn[aria-expanded='true'] .faber-lang-caret{transform:rotate(180deg);}",
      ".faber-lang-menu{position:absolute;top:calc(100% + 8px);right:0;min-width:156px;padding:6px;border-radius:8px;background:#0D1526;border:1px solid rgba(229,184,91,0.38);box-shadow:0 16px 36px rgba(0,0,0,0.48);display:none;flex-direction:column;gap:2px;z-index:80;}",
      ".faber-lang-menu.is-open{display:flex;}",
      ".faber-lang-opt{display:flex;align-items:center;justify-content:space-between;gap:10px;padding:8px 10px;border-radius:5px;color:#CBD5E1;font-size:13px;font-weight:500;text-decoration:none!important;transition:background .15s ease,color .15s ease;}",
      ".faber-lang-opt:hover{background:rgba(229,184,91,0.12);color:#FFFFFF;}",
      ".faber-lang-opt.is-active{background:rgba(229,184,91,0.18);color:#E5B85B;font-weight:600;}",
      ".faber-lang-opt-code{font-size:11px;font-weight:700;letter-spacing:0.08em;opacity:0.85;}",
      ".faber-lang-inline{display:flex;flex-wrap:wrap;gap:6px;padding:8px 12px 4px;}",
      ".faber-lang-pill{display:inline-flex;align-items:center;gap:4px;padding:5px 9px;border-radius:5px;border:1px solid rgba(255,255,255,0.14);color:#CBD5E1;font-size:12px;font-weight:600;text-decoration:none!important;}",
      ".faber-lang-pill.is-active{border-color:#E5B85B;background:rgba(229,184,91,0.18);color:#E5B85B;}"
    ].join("");
    document.head.appendChild(style);
  }

  function closeAllMenus(except) {
    var menus = document.querySelectorAll(".faber-lang-menu.is-open");
    for (var i = 0; i < menus.length; i++) {
      if (menus[i] === except) continue;
      menus[i].classList.remove("is-open");
      var btn = menus[i].previousElementSibling;
      if (btn) btn.setAttribute("aria-expanded", "false");
    }
  }

  function buildSwitcherEl(variant) {
    var wrap = document.createElement("div");
    wrap.setAttribute("translate", "no");
    wrap.setAttribute("data-i18n-ignore", "1");

    if (variant === "inline") {
      wrap.className = "faber-lang-inline";
      for (var k = 0; k < SUPPORTED.length; k++) {
        var code = SUPPORTED[k];
        var meta = LANG_META[code];
        var a = document.createElement("a");
        a.className = "faber-lang-pill" + (code === currentLang ? " is-active" : "");
        a.setAttribute("data-faber-lang", code);
        a.setAttribute("href", buildLocalizedPath(basePath, code) + window.location.search + window.location.hash);
        a.setAttribute("aria-label", meta.aria);
        if (code === currentLang) a.setAttribute("aria-current", "true");
        a.textContent = meta.code;
        wrap.appendChild(a);
      }
      return wrap;
    }

    wrap.className = "faber-lang-switcher";
    var btn = document.createElement("button");
    btn.type = "button";
    btn.className = "faber-lang-btn";
    btn.setAttribute("aria-haspopup", "listbox");
    btn.setAttribute("aria-expanded", "false");
    btn.setAttribute("aria-label", "Select language");
    btn.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<circle cx="12" cy="12" r="10"></circle><path d="M2 12h20"></path>' +
      '<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path></svg>' +
      '<span data-lang-current>' + LANG_META[currentLang].code + "</span>" +
      '<svg class="faber-lang-caret" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<polyline points="6 9 12 15 18 9"></polyline></svg>';

    var menu = document.createElement("div");
    menu.className = "faber-lang-menu";
    menu.setAttribute("role", "listbox");

    for (var i = 0; i < SUPPORTED.length; i++) {
      var l = SUPPORTED[i];
      var m = LANG_META[l];
      var opt = document.createElement("a");
      opt.className = "faber-lang-opt" + (l === currentLang ? " is-active" : "");
      opt.setAttribute("role", "option");
      opt.setAttribute("data-faber-lang", l);
      opt.setAttribute("href", buildLocalizedPath(basePath, l) + window.location.search + window.location.hash);
      opt.setAttribute("aria-label", m.aria);
      if (l === currentLang) opt.setAttribute("aria-current", "true");
      opt.innerHTML = '<span>' + m.name + '</span><span class="faber-lang-opt-code">' + m.code + "</span>";
      menu.appendChild(opt);
    }

    btn.addEventListener("click", function (ev) {
      ev.stopPropagation();
      var willOpen = !menu.classList.contains("is-open");
      closeAllMenus(menu);
      menu.classList.toggle("is-open", willOpen);
      btn.setAttribute("aria-expanded", String(willOpen));
    });

    wrap.appendChild(btn);
    wrap.appendChild(menu);
    return wrap;
  }

  function refreshSwitchers() {
    var labels = document.querySelectorAll("[data-lang-current]");
    for (var i = 0; i < labels.length; i++) {
      labels[i].textContent = LANG_META[currentLang].code;
    }
    var opts = document.querySelectorAll("[data-faber-lang]");
    for (var j = 0; j < opts.length; j++) {
      var el = opts[j];
      var code = el.getAttribute("data-faber-lang");
      var isAct = code === currentLang;
      el.classList.toggle("is-active", isAct);
      if (isAct) el.setAttribute("aria-current", "true");
      else el.removeAttribute("aria-current");
      el.setAttribute("href", buildLocalizedPath(basePath, code) + window.location.search + window.location.hash);
    }
  }

  function mountSwitchers() {
    injectStyles();
    var slots = document.querySelectorAll("[data-lang-switcher]");
    for (var i = 0; i < slots.length; i++) {
      var slot = slots[i];
      if (slot.getAttribute("data-lang-mounted") === "1") continue;
      slot.setAttribute("data-lang-mounted", "1");
      var variant = slot.getAttribute("data-lang-switcher") || "dropdown";
      slot.appendChild(buildSwitcherEl(variant));
    }
  }

  function setLanguage(targetLang, opts) {
    opts = opts || {};
    if (SUPPORTED.indexOf(targetLang) === -1) targetLang = "en";
    if (targetLang === currentLang && !opts.force) {
      closeAllMenus();
      return Promise.resolve();
    }
    var prevLang = currentLang;
    var nextUrl = buildLocalizedPath(basePath, targetLang) + window.location.search + window.location.hash;
    return loadDict(targetLang).then(function (dict) {
      if (targetLang !== "en" && !dict) {
        persistLang(targetLang);
        window.location.assign(nextUrl);
        return;
      }
      currentLang = targetLang;
      persistLang(targetLang);

      // Update URL cleanly without reloading so form inputs and app state are preserved
      if (opts.updateUrl !== false) {
        if (window.location.pathname + window.location.search + window.location.hash !== nextUrl) {
          try {
            window.history.pushState({ faberLang: targetLang }, "", nextUrl);
          } catch (_) {}
        }
      }

      var prevDict = dictCache[prevLang] || null;
      var ssrReverse = opts.ssrReverse || (prevDict ? prevDict.reverse : null);
      updateMeta(targetLang, dict);
      translateSubtree(document.body, dict, ssrReverse, false);
      updatePrivacyCourtesyBanner(targetLang);
      refreshSwitchers();
      closeAllMenus();

      try {
        window.dispatchEvent(new CustomEvent("faber:langchange", { detail: { lang: targetLang, previous: prevLang } }));
      } catch (_) {}
    });
  }

  function startObserver() {
    if (observer || !window.MutationObserver || !document.body) return;
    observer = new MutationObserver(function (mutations) {
      if (isApplying || currentLang === "en") return;
      var dict = dictCache[currentLang];
      if (!dict) return;
      isApplying = true;
      try {
        for (var i = 0; i < mutations.length; i++) {
          var m = mutations[i];
          if (m.type === "characterData") {
            processTextNode(m.target, dict, null, true);
          } else if (m.type === "childList") {
            for (var j = 0; j < m.addedNodes.length; j++) {
              var n = m.addedNodes[j];
              if (n.nodeType === 3) {
                processTextNode(n, dict, null, true);
              } else if (n.nodeType === 1 && !isSkippedNode(n)) {
                translateSubtree(n, dict, null, true);
              }
            }
          }
        }
      } finally {
        isApplying = false;
      }
    });
    observer.observe(document.body, {
      childList: true,
      subtree: true,
      characterData: true
    });
  }

  // Wrap fetch to automatically include X-Faber-Lang on same-origin /api/* requests
  function patchApiFetch() {
    if (!window.fetch || window.fetch.__faberLangPatched) return;
    var nativeFetch = window.fetch.bind(window);
    function wrappedFetch(input, init) {
      var urlStr = typeof input === "string" ? input : (input && input.url) || "";
      if (urlStr.indexOf("/api/") === 0 || urlStr.indexOf(window.location.origin + "/api/") === 0) {
        var nextInit = Object.assign({}, init || {});
        var headers = new Headers(nextInit.headers || (input instanceof Request ? input.headers : undefined));
        if (!headers.has("X-Faber-Lang")) {
          headers.set("X-Faber-Lang", currentLang);
        }
        nextInit.headers = headers;
        return nativeFetch(input, nextInit);
      }
      return nativeFetch(input, init);
    }
    wrappedFetch.__faberLangPatched = true;
    window.fetch = wrappedFetch;
  }

  function init() {
    var parsed = parseLocation(window.location.pathname);
    currentLang = parsed.lang;
    basePath = parsed.basePath;
    pageKey = detectPageKey(basePath);

    // Capture original English metadata if loaded in English or preserved by Worker SSR
    var enTitleMeta = document.querySelector('meta[name="i18n-en-title"]');
    var descMeta = document.querySelector('meta[name="description"]');
    if (enTitleMeta && enTitleMeta.getAttribute("content")) {
      origMeta.title = enTitleMeta.getAttribute("content");
    }
    if (descMeta) {
      origMeta.description = descMeta.getAttribute("data-en") || descMeta.getAttribute("content") || "";
    }

    persistLang(currentLang);
    patchApiFetch();
    mountSwitchers();

    document.addEventListener("click", function (ev) {
      var target = ev.target && ev.target.closest ? ev.target.closest("[data-faber-lang], [data-courtesy-en], [data-courtesy-de]") : null;
      if (target) {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey || ev.button !== 0) return;
        var nextLang = target.getAttribute("data-faber-lang");
        if (!nextLang && target.hasAttribute("data-courtesy-en")) nextLang = "en";
        if (!nextLang && target.hasAttribute("data-courtesy-de")) nextLang = "de";
        if (nextLang) {
          ev.preventDefault();
          setLanguage(nextLang, { updateUrl: true });
          return;
        }
      }
      if (!ev.target || !ev.target.closest || !ev.target.closest(".faber-lang-switcher")) {
        closeAllMenus();
      }
    });

    document.addEventListener("keydown", function (ev) {
      if (ev.key === "Escape") closeAllMenus();
    });

    window.addEventListener("popstate", function () {
      var p = parseLocation(window.location.pathname);
      basePath = p.basePath;
      if (p.lang !== currentLang) {
        setLanguage(p.lang, { updateUrl: false });
      } else {
        refreshSwitchers();
      }
    });

    window.addEventListener("hashchange", function () {
      refreshSwitchers();
    });

    if (currentLang !== "en") {
      var wasSsr = document.documentElement.getAttribute("data-i18n-ssr") === "1";
      loadDict(currentLang).then(function (dict) {
        updateMeta(currentLang, dict);
        translateSubtree(document.body, dict, wasSsr && dict ? dict.reverse : null);
        updatePrivacyCourtesyBanner(currentLang);
        refreshSwitchers();
        startObserver();
      });
    } else {
      updatePrivacyCourtesyBanner("en");
      startObserver();
    }
  }

  window.FABER_I18N = {
    get lang() { return currentLang; },
    get basePath() { return basePath; },
    get pageKey() { return pageKey; },
    supported: SUPPORTED.slice(),
    setLanguage: setLanguage,
    buildUrl: function (path, lang) { return buildLocalizedPath(path, lang || currentLang); },
    t: function (enStr) {
      var dict = dictCache[currentLang];
      return currentLang === "en" || !dict ? enStr : translateValue(normalizeText(enStr), dict);
    }
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
