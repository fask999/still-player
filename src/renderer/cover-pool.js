'use strict';

(() => {
  const isSafeCoverUrl = url => typeof url === 'string' && (
    /^still-cover:\/\/art\/[a-f0-9]{64}\.(?:jpe?g|png|gif|webp|avif)$/i.test(url) ||
    /^still-online-art:\/\/art\/[a-f0-9]{64}$/.test(url) ||
    (url.length <= 2 * 1024 * 1024 && /^data:image\/(?:png|jpeg|gif|webp|avif);base64,[A-Za-z0-9+/=]+$/i.test(url))
  );

  function coverUrl(track, tier = 'thumbnail') {
    return (tier === 'large' ? track?.coverLargeUrl : track?.coverThumbnailUrl) || track?.coverUrl || '';
  }

  function createCoverPool({
    icon,
    requestCovers,
    VisibilityObserver = globalThis.IntersectionObserver,
    getTrack = () => null,
    doc = typeof document !== 'undefined' ? document : null,
    maxPooledImages = 64,
    maxPooledBytes = 32 * 1024 * 1024,
    maxPerUrl = 2
  } = {}) {
    const coverBindings = new WeakMap();
    const imageOwners = new WeakMap();
    const imageState = new WeakMap();
    const pooledSize = new WeakMap();
    const activeCovers = new Set();
    const releasedCovers = new Map();
    const coverPool = new Map();
    const coverDependencies = new Map();
    const visibility = requestCovers && VisibilityObserver ? new VisibilityObserver(entries => {
      const visible = new Set();
      for (const {target, isIntersecting} of entries) {
        if (!isIntersecting) continue;
        visibility.unobserve(target);
        const binding = coverBindings.get(target);
        if (!binding || binding.url) continue;
        const id = binding.ids.find(value => getTrack(value)?.coverMetadataStatus === 'idle');
        if (id) visible.add(id);
      }
      const ids = [...visible];
      for (let offset = 0; offset < ids.length; offset += 128) requestCovers(ids.slice(offset, offset + 128));
    }) : null;
    let pooledImages = 0;
    let pooledBytes = 0;

    const makeFallbackIcon = typeof icon === 'function'
      ? icon
      : name => {
          const svg = doc?.createElementNS?.('http://www.w3.org/2000/svg', 'svg') || doc?.createElement?.('svg');
          if (!svg) return '';
          const use = doc?.createElementNS?.('http://www.w3.org/2000/svg', 'use');
          svg.setAttribute?.('class', 'icon');
          svg.setAttribute?.('aria-hidden', 'true');
          if (use) {
            use.setAttribute?.('href', `#i-${name}`);
            svg.append?.(use);
          }
          return svg;
        };

    function coverReference(ids, tier = 'thumbnail') {
      const selected = [...new Set((Array.isArray(ids) ? ids : []).filter(id => typeof id === 'string'))];
      return {
        ids: selected,
        resolve: () => selected.map(id => coverUrl(getTrack(id), tier)).find(Boolean) || ''
      };
    }

    function updateCoverDependencies(binding, options) {
      for (const id of binding.ids || []) {
        const entries = coverDependencies.get(id);
        entries?.delete(binding.container);
        if (entries?.size === 0) coverDependencies.delete(id);
      }
      binding.options = options || binding.options || {};
      binding.ids = [...new Set((binding.options.ids || []).filter(id => typeof id === 'string'))];
      if (visibility && !binding.url && binding.ids.some(id => getTrack(id)?.coverMetadataStatus === 'idle')) visibility.observe(binding.container);
      else visibility?.unobserve(binding.container);
      for (const id of binding.ids) {
        if (!coverDependencies.has(id)) coverDependencies.set(id, new Set());
        coverDependencies.get(id).add(binding.container);
      }
    }

    function recycleImage(image, url) {
      if (!imageState.get(image)?.loaded || image.parentElement) return;
      if (maxPerUrl <= 0 || maxPooledImages <= 0 || maxPooledBytes <= 0) return;
      const width = Number(image.naturalWidth);
      const height = Number(image.naturalHeight);
      const bytes = width * height * 4;
      if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 || !Number.isSafeInteger(bytes) || bytes > maxPooledBytes) return;
      const pool = coverPool.get(url) || [];
      if (pool.length >= maxPerUrl) return;
      pool.push(image);
      pooledSize.set(image, bytes);
      coverPool.delete(url);
      coverPool.set(url, pool);
      pooledImages++;
      pooledBytes += bytes;
      while (pooledImages > maxPooledImages || pooledBytes > maxPooledBytes) {
        const first = coverPool.keys().next().value;
        const entries = coverPool.get(first);
        const discarded = entries.shift();
        pooledImages--;
        pooledBytes -= pooledSize.get(discarded) || 0;
        pooledSize.delete(discarded);
        if (!entries.length) coverPool.delete(first);
      }
    }

    function releaseCover(container, retain = false) {
      if (!container) return;
      const binding = coverBindings.get(container);
      if (!binding) {
        if (!retain) releasedCovers.delete(container);
        return;
      }
      updateCoverDependencies(binding, {ids: []});
      coverBindings.delete(container);
      activeCovers.delete(container);
      if (binding.image) {
        imageOwners.delete(binding.image);
        if (container.children[0] === binding.image) container.replaceChildren(makeFallbackIcon(binding.fallback));
        else if (binding.image.parentElement === container) binding.image.remove();
        if (!binding.failed) {
          if (imageState.get(binding.image)?.loaded) recycleImage(binding.image, binding.url);
          else if (!binding.image.parentElement) binding.image.removeAttribute?.('src');
        }
      }
      if (retain) releasedCovers.set(container, {url: binding.url, fallback: binding.fallback, options: binding.restoreOptions});
      else releasedCovers.delete(container);
    }

    function releaseCovers(root, retain = false) {
      if (!root) return;
      if (typeof root.querySelectorAll === 'function' && activeCovers.size > 64) {
        if (activeCovers.has(root)) releaseCover(root, retain);
        for (const container of root.querySelectorAll('[data-cover-url]')) {
          if (activeCovers.has(container)) releaseCover(container, retain);
          else if (!retain) releasedCovers.delete(container);
        }
        if (!retain) releasedCovers.delete(root);
        return;
      }
      for (const container of [...activeCovers]) {
        if (container === root || root.contains?.(container)) releaseCover(container, retain);
      }
      if (!retain) {
        for (const container of [...releasedCovers.keys()]) {
          if (container === root || root.contains?.(container)) releasedCovers.delete(container);
        }
      }
    }

    function cover(container, url, fallback = 'music', options = {}) {
      if (!container) return;
      const safe = isSafeCoverUrl(url) ? url : '';
      const restoreOptions = options && typeof options === 'object'
        ? ('retry' in options ? (({retry: _retry, ...rest}) => rest)(options) : options)
        : {};
      const previous = coverBindings.get(container);
      if (previous && previous.url === safe && previous.fallback === fallback && !options?.retry && (previous.failed || previous.image != null || !safe)) {
        updateCoverDependencies(previous, restoreOptions);
        previous.restoreOptions = previous.options;
        return;
      }
      releaseCover(container);
      const binding = {container, url: safe, fallback, image: null, failed: false, ids: [], restoreOptions};
      coverBindings.set(container, binding);
      activeCovers.add(container);
      updateCoverDependencies(binding, restoreOptions);
      delete container.dataset.coverFailed;
      container.dataset.coverUrl = safe;
      container.dataset.coverFallback = fallback;
      container.replaceChildren(makeFallbackIcon(fallback));
      if (!safe) return;
      const pool = !options?.retry && coverPool.get(safe);
      let image = null;
      let fromPool = false;
      if (pool?.length) {
        image = pool.pop();
        pooledImages--;
        pooledBytes -= pooledSize.get(image) || 0;
        pooledSize.delete(image);
        coverPool.delete(safe);
        if (pool.length) coverPool.set(safe, pool);
        if (image.parentElement) image = null;
        else fromPool = true;
      }
      if (!image) {
        if (!doc?.createElement) return;
        image = doc.createElement('img');
        image.alt = '';
        image.decoding = 'async';
        imageState.set(image, {loaded: false});
        image.addEventListener('load', () => {
          const entry = imageState.get(image);
          if (entry) entry.loaded = true;
          const owner = imageOwners.get(image);
          if (owner && owner.image === image) {
            owner.failed = false;
            delete owner.container.dataset.coverFailed;
            if (owner.container.children[0] !== image) owner.container.replaceChildren(image);
          }
        });
        image.addEventListener('error', () => {
          const owner = imageOwners.get(image);
          if (owner && owner.image === image) {
            owner.failed = true;
            owner.container.dataset.coverFailed = owner.url;
            if (owner.container.children[0] === image) owner.container.replaceChildren(makeFallbackIcon(owner.fallback));
          }
        });
        binding.image = image;
        imageOwners.set(image, binding);
        image.src = safe;
      } else {
        binding.image = image;
        imageOwners.set(image, binding);
      }
      if (fromPool || (image.complete && Number(image.naturalWidth) > 0)) {
        const entry = imageState.get(image);
        if (entry) entry.loaded = true;
        container.replaceChildren(image);
      }
    }

    function restoreCovers(root) {
      if (!root) return;
      for (const [container, record] of [...releasedCovers]) {
        if (container === root || root.contains?.(container)) {
          releasedCovers.delete(container);
          const url = record.options?.resolve ? record.options.resolve() : record.url;
          cover(container, url, record.fallback, record.options);
        }
      }
    }

    function refreshTrackCovers(ids) {
      if (!ids) return;
      const targets = new Set();
      for (const id of ids) {
        for (const target of coverDependencies.get(id) || []) targets.add(target);
      }
      for (const target of targets) {
        const binding = coverBindings.get(target);
        if (binding?.options?.resolve) cover(target, binding.options.resolve(), binding.fallback, binding.options);
      }
    }

    function retryVisibleArtwork() {
      if (!doc?.querySelectorAll) return;
      for (const container of doc.querySelectorAll('[data-cover-failed]')) {
        if (container.dataset.coverFailed && container.dataset.coverFailed === container.dataset.coverUrl) {
          cover(container, container.dataset.coverUrl, container.dataset.coverFallback || 'music', {
            ...coverBindings.get(container)?.options,
            retry: true
          });
        }
      }
    }

    function dispose(root = doc?.body) {
      visibility?.disconnect();
      if (root) releaseCovers(root);
      for (const container of [...activeCovers]) releaseCover(container);
      coverPool.clear();
      releasedCovers.clear();
      coverDependencies.clear();
      activeCovers.clear();
      pooledImages = 0;
      pooledBytes = 0;
    }

    return Object.freeze({
      isSafeCoverUrl,
      coverUrl,
      coverReference,
      cover,
      releaseCover,
      releaseCovers,
      restoreCovers,
      refreshTrackCovers,
      retryVisibleArtwork,
      stats: () => ({
        activeCount: activeCovers.size,
        pooledImages,
        pooledBytes,
        dependencyCount: coverDependencies.size,
        releasedCount: releasedCovers.size
      }),
      dispose
    });
  }

  const api = {isSafeCoverUrl, coverUrl, createCoverPool};
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (typeof window !== 'undefined') (window.StillModules ||= []).push({name: 'coverPool', create: () => api});
})();
