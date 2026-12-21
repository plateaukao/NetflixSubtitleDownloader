// This script runs in the PAGE context (not content script) so it can
// intercept JSON.parse / JSON.stringify / fetch / XHR used by Netflix.

(function (ALL_FORMATS) {
  const MANIFEST_PATTERN = /manifest|licensedManifest/;

  const getStorage = (key, fallback) => {
    try { return localStorage.getItem(key); } catch (_) { return fallback; }
  };
  const forceSubs = getStorage('NSD_force-all-lang', null) !== 'false';
  const prefLocale = getStorage('NSD_pref-locale', '') || '';

  // When navigating away from /watch, tell the content script to hide menu
  window.addEventListener('popstate', () => {
    window.dispatchEvent(new CustomEvent('netflix_sub_downloader_data', {
      detail: { type: 'popstate', data: document.location.pathname }
    }));
  });

  // Hijack JSON.parse, JSON.stringify, XHR open, and fetch
  const origParse = JSON.parse;
  const origStringify = JSON.stringify;
  const origOpen = XMLHttpRequest.prototype.open;
  const origFetch = window.fetch;

  // Deduplicate GraphQL metadata events (may be observed via both fetch and JSON.parse)
  let lastGraphqlKey = null;
  const emitGraphqlMetadata = gqlData => {
    if (!gqlData || !Array.isArray(gqlData.entities) || gqlData.entities.length === 0) return;
    const entity = gqlData.entities[0];
    if (!entity || !entity.videoId) return;
    const key = `${entity.videoId}:${document.location.pathname}`;
    if (key === lastGraphqlKey) return;
    lastGraphqlKey = key;
    window.dispatchEvent(new CustomEvent('netflix_sub_downloader_data', {
      detail: { type: 'graphql_metadata', data: gqlData }
    }));
  };

  JSON.parse = function (...args) {
    const data = origParse.apply(this, args);
    if (data && data.result && (data.result.textTracks || data.result.timedtexttracks) && data.result.movieId) {
      window.dispatchEvent(new CustomEvent('netflix_sub_downloader_data', {
        detail: { type: 'subs', data: data.result }
      }));
    }
    if (data && data.data && Array.isArray(data.data.entities)) {
      emitGraphqlMetadata(data.data);
    }
    return data;
  };

  JSON.stringify = function (...args) {
    const data = args[0];
    if (data && typeof data.url === 'string' && data.url.search(MANIFEST_PATTERN) > -1) {
      for (const v of Object.values(data)) {
        try {
          if (v && typeof v === 'object') {
            if (Array.isArray(v.profiles)) {
              for (const profile of ALL_FORMATS) {
                if (!v.profiles.includes(profile)) {
                  v.profiles.unshift(profile);
                }
              }
            }
            if ((v.showAllSubDubTracks != null || Array.isArray(v.profiles)) && forceSubs)
              v.showAllSubDubTracks = true;
            if (prefLocale !== '')
              v.preferredTextLocale = prefLocale;
          }
        } catch (e) {
          if (!(e instanceof TypeError)) throw e;
        }
      }
    }
    if (data && typeof data.movieId === 'number') {
      try {
        const videoId = data.params.sessionParams.uiplaycontext.video_id;
        if (typeof videoId === 'number' && videoId !== data.movieId)
          window.dispatchEvent(new CustomEvent('netflix_sub_downloader_data', {
            detail: { type: 'id_override', data: [videoId, data.movieId] }
          }));
      } catch (_) {}
    }
    return origStringify.apply(this, args);
  };

  XMLHttpRequest.prototype.open = function () {
    if (arguments[1] && arguments[1].includes('/metadata?')) {
      this.addEventListener('load', async function () {
        let d = this.response;
        if (d instanceof Blob) d = JSON.parse(await d.text());
        else if (typeof d === 'string') d = JSON.parse(d);
        window.dispatchEvent(new CustomEvent('netflix_sub_downloader_data', {
          detail: { type: 'metadata', data: d }
        }));
      }, false);
    }
    origOpen.apply(this, arguments);
  };

  window.fetch = async (...args) => {
    const response = origFetch(...args);
    const url = typeof args[0] === 'string' ? args[0] : (args[0] && args[0].url) || '';
    if (url.includes('/metadata?')) {
      try {
        const copied = (await response).clone();
        const data = await copied.json();
        window.dispatchEvent(new CustomEvent('netflix_sub_downloader_data', {
          detail: { type: 'metadata', data: data }
        }));
      } catch (_) {}
    } else if (url.includes('/graphql')) {
      try {
        const copied = (await response).clone();
        const data = await copied.json();
        if (data && data.data && Array.isArray(data.data.entities)) {
          emitGraphqlMetadata(data.data);
        }
      } catch (_) {}
    }
    return response;
  };

  // Extract boxart URL from Falcor cache (portrait poster for book covers)
  const extractBoxart = () => {
    try {
      const videoId = window.location.pathname.split('/').pop();
      const cache = window.netflix && window.netflix.falcorCache;
      if (!cache || !cache.videos || !cache.videos[videoId]) return;
      const video = cache.videos[videoId];
      // Look for boxart entries — Netflix stores them at various sizes like _342x684, _400x566
      const boxartKeys = Object.keys(video).filter(k => k.startsWith('boxart'));
      for (const key of boxartKeys) {
        const entries = video[key];
        if (!entries) continue;
        // entries might have size keys like _342x684
        for (const sizeKey of Object.keys(entries)) {
          const val = entries[sizeKey];
          if (val && val.value && val.value.url) {
            window.dispatchEvent(new CustomEvent('netflix_sub_downloader_data', {
              detail: { type: 'boxart', data: val.value.url }
            }));
            return;
          }
        }
      }
    } catch (_) {}
  };
  // Run after a delay to let Falcor cache populate
  setTimeout(extractBoxart, 3000);
  setTimeout(extractBoxart, 8000);

  // Scroll fix for language selector
  const observer = new MutationObserver(mutations => {
    for (const mutation of mutations) {
      for (const node of mutation.addedNodes) {
        try {
          (node.parentNode || node).querySelector('.watch-video--selector-audio-subtitle')
            .parentNode.style.overflowY = 'scroll';
        } catch (_) {}
      }
    }
  });
  const startObserver = () => {
    const target = document.body || document.documentElement;
    if (target) observer.observe(target, { childList: true, subtree: true });
  };
  if (document.body || document.documentElement) startObserver();
  else window.addEventListener('DOMContentLoaded', startObserver, { once: true });
})(["imsc1.1", "dfxp-ls-sdh", "webvtt-lssdh-ios8", "simplesdh"]);
