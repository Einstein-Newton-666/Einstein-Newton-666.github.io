(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.EditorPreview = api;
}(typeof globalThis === 'undefined' ? this : globalThis, function () {
  /* ------------------------------------------------------------------
   * 预览：优先请求本机精确预览服务（同源 unified + remark-math + rehype-katex 管线），
   * 服务不可用时退回前端轻量渲染，并明确告知差异。
   * ------------------------------------------------------------------ */

  const DEFAULT_ENDPOINT = 'http://127.0.0.1:4001';
  const STORAGE_KEY = 'einblog.admin.preview-endpoint.v1';

  /**
   * 浏览器会拦截 HTTPS 页面发往 http:// 的请求（混合内容，哪怕目标是 localhost）。
   * 线上 /admin/ 是 https，所以默认不能去试 http 的本地预览服务，否则每次预览都白失败一次。
   * 本地开发（http）与 file:// 打开时才允许尝试。
   */
  function shouldAttemptExact(protocol, endpoint) {
    const pageScheme = String(protocol || '').replace(':', '').toLowerCase();
    const endpointScheme = (String(endpoint || '').match(/^([a-z][a-z0-9+.-]*):\/\//i) || [])[1];
    if (!endpointScheme) return false;
    if (pageScheme === 'https' && endpointScheme.toLowerCase() === 'http') return false;
    return true;
  }

  function escapeHtml(text) {
    return String(text ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  /** 轻量渲染：只覆盖常用语法，明确不作为「与线上一致」的保证 */
  function renderFallback(markdown) {
    const lines = String(markdown ?? '').replace(/\r\n?/g, '\n').split('\n');
    const out = [];
    let inCode = false;
    let codeLanguage = '';
    let codeLines = [];
    let listType = null;

    const flushCode = () => {
      if (!inCode) return;
      out.push(`<pre class="preview-code"><code data-language="${escapeHtml(codeLanguage)}">${escapeHtml(codeLines.join('\n'))}</code></pre>`);
      inCode = false;
      codeLanguage = '';
      codeLines = [];
    };
    const closeList = () => {
      if (listType) {
        out.push(`</${listType}>`);
        listType = null;
      }
    };
    const inline = (text) => escapeHtml(text)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>')
      .replace(/!\[([^\]]*)\]\(([^)]+)\)/g, '<img alt="$1" src="$2">')
      .replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');

    for (const line of lines) {
      const fence = line.match(/^\s*```\s*(\S*)\s*$/);
      if (fence) {
        if (inCode) flushCode();
        else {
          closeList();
          inCode = true;
          codeLanguage = fence[1] || '';
        }
        continue;
      }
      if (inCode) {
        codeLines.push(line);
        continue;
      }
      if (/^\s*$/.test(line)) {
        closeList();
        continue;
      }
      const heading = line.match(/^(#{1,6})\s+(.*)$/);
      if (heading) {
        closeList();
        const level = heading[1].length;
        out.push(`<h${level}>${inline(heading[2])}</h${level}>`);
        continue;
      }
      const bullet = line.match(/^\s*[-*+]\s+(.*)$/);
      const ordered = line.match(/^\s*\d+\.\s+(.*)$/);
      if (bullet || ordered) {
        const type = bullet ? 'ul' : 'ol';
        if (listType !== type) {
          closeList();
          out.push(`<${type}>`);
          listType = type;
        }
        out.push(`<li>${inline((bullet || ordered)[1])}</li>`);
        continue;
      }
      const quote = line.match(/^\s*>\s?(.*)$/);
      if (quote) {
        closeList();
        out.push(`<blockquote>${inline(quote[1])}</blockquote>`);
        continue;
      }
      const asset = line.match(/^\s*\{%\s*asset_img\s+(\S+)(?:\s+"([^"]*)")?\s*%\}\s*$/);
      if (asset) {
        closeList();
        out.push(`<p class="preview-asset">［配图：${escapeHtml(asset[1])}${asset[2] ? `（${escapeHtml(asset[2])}）` : ''}］</p>`);
        continue;
      }
      closeList();
      out.push(`<p>${inline(line)}</p>`);
    }
    flushCode();
    closeList();
    return out.join('\n');
  }

  /** 把渲染结果里的图片 src 换成可访问地址：
   *  · 本地新增（未提交）的图片 → blob URL
   *  · 已提交/仓库里已有的配图 → 本机预览服务的资源接口 */
  function rewriteAssetSources(html, sources = {}, assetBase = '') {
    return String(html ?? '').replace(/\bsrc=(["'])([^"']+)\1/gi, (match, quote, source) => {
      if (/^(?:[a-z][\w+.-]*:|\/\/|#)/i.test(source)) return match;
      const path = source.split(/[?#]/)[0].replace(/^\.\//, '').split('/').map(part => {
        try { return decodeURIComponent(part); } catch { return part; }
      });
      if (path.some(part => part === '..' || /[\\/]/.test(part))) return match;
      const relative = path.join('/');
      const name = path.at(-1);
      const local = sources?.[relative] || sources?.[name];
      if (typeof local === 'string' && local) return `src="${escapeHtml(local)}"`;
      if (!assetBase) return match;
      if (relative.startsWith('/')) {
        const origin = assetBase.match(/^(https?:\/\/[^/]+)/i)?.[1];
        return origin ? `src="${origin}/api/assets?path=${encodeURIComponent('static' + relative)}"` : match;
      }
      return `src="${assetBase}${encodeURIComponent(relative)}"`;
    });
  }

  function createController(options = {}) {
    let endpoint = options.endpoint || DEFAULT_ENDPOINT;
    // 混合内容不可用时直接进入降级模式，避免每次预览都白跑一次被拦的请求
    let mode = shouldAttemptExact(globalThis.location?.protocol, endpoint) ? 'exact' : 'fallback';
    try {
      const saved = globalThis.localStorage?.getItem(STORAGE_KEY);
      if (saved) endpoint = saved;
      mode = shouldAttemptExact(globalThis.location?.protocol, endpoint) ? 'exact' : 'fallback';
    } catch (error) {
      /* 隐私模式下忽略 */
    }

    function setEndpoint(value) {
      endpoint = String(value || DEFAULT_ENDPOINT).replace(/\/+$/, '');
      // 换了地址就按新地址重新判断能不能用精确预览
      mode = shouldAttemptExact(globalThis.location?.protocol, endpoint) ? 'exact' : 'fallback';
      try {
        globalThis.localStorage?.setItem(STORAGE_KEY, endpoint);
      } catch (error) {
        /* 忽略 */
      }
    }

    async function checkExact() {
      try {
        const response = await fetch(`${endpoint}/api/health`, { cache: 'no-store' });
        if (!response.ok) return { ok: false, error: `本机预览服务返回 ${response.status}` };
        const data = await response.json();
        return { ok: data?.ok === true, service: data?.service || '', endpoint };
      } catch (error) {
        return { ok: false, error: '未检测到本机预览服务' };
      }
    }

    async function renderExact(payload) {
      const response = await fetch(`${endpoint}/api/render`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = await response.json();
      if (!data.ok) throw new Error(data.error || '预览渲染失败');
      return { html: data.html, files: data.files, warnings: data.warnings || [], ms: data.ms, mode: 'exact' };
    }

    async function render(payload) {
      const assetBase = payload.assetBase || `${endpoint}/api/assets?path=${encodeURIComponent(`src/content/posts/${payload.slug}/`)}`;
      if (mode === 'exact') {
        try {
          const result = await renderExact(payload);
          return Object.assign(result, {
            stale: false,
            html: rewriteAssetSources(result.html, payload.sources, assetBase),
          });
        } catch (error) {
          mode = 'fallback';
          return {
            html: rewriteAssetSources(renderFallback(payload.markdown), payload.sources, ''),
            warnings: [],
            mode: 'fallback',
            error: error.message,
          };
        }
      }
      return {
        html: rewriteAssetSources(renderFallback(payload.markdown), payload.sources, ''),
        warnings: [],
        mode: 'fallback',
      };
    }

    return {
      render,
      checkExact,
      setEndpoint,
      getEndpoint: () => endpoint,
      getMode: () => mode,
      setMode: (value) => { mode = value === 'fallback' ? 'fallback' : 'exact'; },
    };
  }

  return { createController, renderFallback, rewriteAssetSources, shouldAttemptExact, escapeHtml, DEFAULT_ENDPOINT, STORAGE_KEY };
}));
