(() => {
  const $ = s => document.querySelector(s);
  const list = $('#videos'), status = $('#status'), admin = document.body.classList.contains('admin-page');
  let items = [], fingerprint = '', timer, loading = false;
  const date = v => new Date(v.created_at).toLocaleDateString('zh-CN', {year:'numeric',month:'2-digit',day:'2-digit'});
  const size = n => n >= 1073741824 ? `${(n / 1073741824).toFixed(1)} GB` : `${(n / 1048576).toFixed(1)} MB`;
  const duration = n => Number.isFinite(n) && n >= 0 ? `${Math.floor(n/60)}:${String(Math.floor(n%60)).padStart(2,'0')}` : '时长未知';
  const route = v => `/watch/${encodeURIComponent(v.id)}?autoplay=1`;
  function cover(v) {
    if (!v.coverUrl) return null;
    try { const u = new URL(v.coverUrl, location.origin); return u.origin === location.origin && /^https?:$/.test(u.protocol) ? u.href : null; } catch { return null; }
  }
  function art(v) {
    const box = document.createElement('div'); box.className = `cover ${v.coverStatus === 'pending' ? 'pending' : ''}`;
    const icon = document.createElement('span'); icon.className = 'cover-mark'; icon.textContent = v.coverStatus === 'pending' ? '◌' : '▷'; box.append(icon);
    const note = document.createElement('span'); note.className = 'cover-note';
    note.textContent = v.coverStatus === 'pending' ? '封面生成中' : (v.coverStatus === 'failed' || !v.coverUrl ? '暂无封面' : 'LUMEN ORIGINAL'); box.append(note);
    const url = cover(v);
    if (url) { const img = document.createElement('img'); img.alt = ''; img.loading = 'lazy'; img.onload = () => box.classList.add('ready'); img.onerror = () => { img.remove(); box.classList.remove('pending'); note.textContent = '暂无封面'; }; img.src = url; box.append(img); }
    const play = document.createElement('span'); play.className = 'play-icon'; play.textContent = '▶'; box.append(play);
    const time = document.createElement('span'); time.className = 'duration'; time.textContent = duration(v.durationSeconds); box.append(time);
    return box;
  }
  function card(v) {
    const article = document.createElement('article'); article.className = 'video-card'; article.dataset.id = v.id;
    const a = document.createElement('a'); a.className = 'card-link'; a.href = route(v); a.setAttribute('aria-label', `播放 ${v.name}`);
    const text = document.createElement('div'); text.className = 'card-copy';
    const h = document.createElement('h2'); h.textContent = v.name;
    const meta = document.createElement('p'); meta.textContent = `${date(v)} · ${size(v.size)}`;
    text.append(h, meta); a.append(art(v), text); article.append(a);
    if (admin) { const del = document.createElement('button'); del.className = 'delete-button'; del.textContent = '删除'; del.setAttribute('aria-label', `删除 ${v.name}`); del.onclick = () => confirmDelete(v); article.append(del); }
    return article;
  }
  function render() {
    const query = $('#search')?.value.trim().toLocaleLowerCase() || '';
    const shown = items.filter(v => v.name.toLocaleLowerCase().includes(query));
    $('#count').textContent = `${shown.length} 个视频`;
    const active = document.activeElement?.closest('[data-id]')?.dataset.id;
    const old = new Map([...list.children].map(n => [n.dataset.id, n]));
    const nodes = shown.map(v => { const key = JSON.stringify(v); let n = old.get(v.id); if (!n || n.dataset.value !== key) { n = card(v); n.dataset.value = key; } return n; });
    list.replaceChildren(...nodes); list.setAttribute('aria-busy','false');
    if (active && document.activeElement === document.body) [...list.children].find(n => n.dataset.id === active)?.querySelector('a')?.focus({preventScroll:true});
    if (!admin) status.textContent = !items.length ? '光影故事，从第一支视频开始。管理员可添加视频。' : !shown.length ? '没有找到匹配的视频，试试其他关键词。' : '';
    const hero = $('#hero');
    if (hero) {
      hero.hidden = !items.length || !!query;
      const v = items[0];
      if (v && hero.dataset.value !== JSON.stringify(v)) {
        hero.dataset.value = JSON.stringify(v); hero.replaceChildren();
        const visual = art(v); visual.classList.add('hero-art');
        const copy = document.createElement('div'); copy.className = 'hero-copy';
        const tag = document.createElement('span'); tag.className = 'hero-tag'; tag.textContent = '✦ 最新入库';
        const h = document.createElement('h2'); h.textContent = v.name;
        const sub = document.createElement('p'); sub.className = 'hero-sub'; sub.textContent = '让精彩，在此刻发生。';
        const meta = document.createElement('p'); meta.className = 'hero-meta'; meta.textContent = `${date(v)}　 ·　 ${duration(v.durationSeconds)}　 ·　 ${size(v.size)}`;
        const a = document.createElement('a'); a.className = 'button hero-play'; a.href = route(v); a.textContent = '▶　立即播放';
        copy.append(tag,h,sub,meta,a); hero.append(visual,copy);
      }
    }
  }
  async function load() {
    if (loading) return; loading = true;
    clearTimeout(timer);
    try {
      const response = await fetch('/api/videos', {credentials:'same-origin',cache:'no-store'});
      if (!response.ok) throw Error(); const data = await response.json(); if (!Array.isArray(data)) throw Error();
      items = data.sort((a,b) => new Date(b.created_at)-new Date(a.created_at));
      if (list) { const next = JSON.stringify(items); if (next !== fingerprint) { fingerprint = next; render(); } }
      else setupPlayer(items);
    } catch { if (!admin) status.textContent = '读取视频失败，请检查网络连接。'; }
    finally { loading = false; if (list) timer = setTimeout(load, items.some(v => v.coverStatus === 'pending') ? 4000 : 15000); }
  }
  function setupPlayer(videos) {
    const id = decodeURIComponent(location.pathname.split('/').pop());
    const v = videos.find(v => v.id === id); if (!v) { status.textContent = '找不到此视频，可能已被移除。'; $('#title').textContent = '视频不存在'; return; }
    $('#title').textContent = v.name; document.title = `${v.name} · 光影库`; $('#metadata').textContent = `${date(v)} · ${size(v.size)} · ${duration(v.durationSeconds)}`;
    const player = $('#player'); player.src = `/api/videos/${encodeURIComponent(id)}/stream`; if (cover(v)) player.poster = cover(v);
    const a = $('#download'); a.href = `/api/videos/${encodeURIComponent(id)}/download`; a.hidden = false;
    const playerError = '无法播放此编码或文件，请下载原文件。';
    player.addEventListener('error', () => status.textContent = playerError);
    const clearPlayerError = () => { if (status.textContent === playerError) status.textContent = ''; };
    ['loadeddata', 'canplay', 'playing'].forEach(event => player.addEventListener(event, clearPlayerError));
    $('#speed').onchange = e => player.playbackRate = Number(e.target.value);
    $('#fullscreen').onclick = async () => { try { if (player.requestFullscreen) await player.requestFullscreen(); else if (player.webkitEnterFullscreen) player.webkitEnterFullscreen(); else status.textContent = '请使用播放器的全屏按钮。'; } catch { status.textContent = '请使用播放器的全屏按钮。'; } };
    if (new URLSearchParams(location.search).get('autoplay') === '1') player.play().catch(() => { status.textContent = '浏览器暂未允许自动播放，点击播放器中的播放按钮即可。'; });
    $('#back').onclick = e => { if (document.referrer && new URL(document.referrer).origin === location.origin && new URL(document.referrer).pathname === '/') { e.preventDefault(); history.back(); } };
  }
  async function confirmDelete(v) {
    const dialog = $('#delete-dialog'); $('#delete-description').textContent = `即将删除「${v.name}」。`; $('#delete-status').textContent = ''; dialog.showModal();
    $('#delete-cancel').onclick = () => dialog.close();
    $('#delete-confirm').onclick = async () => {
      const button = $('#delete-confirm'); button.disabled = true;
      try { const r = await fetch(`/api/videos/${encodeURIComponent(v.id)}`, {method:'DELETE',credentials:'same-origin'}); if (r.status !== 204) { if (r.status === 401) window.dispatchEvent(new Event('session-expired')); throw Error(r.status === 401 ? '登录已过期，请重新登录。' : `删除失败（${r.status}），请稍后重试。`); } dialog.close(); load(); } catch (e) { $('#delete-status').textContent = e.message; } finally { button.disabled = false; }
    };
  }
  if ($('#search')) { $('#search').addEventListener('input',render); document.addEventListener('keydown', e => { if (e.key === '/' && !/INPUT|TEXTAREA/.test(document.activeElement.tagName)) { e.preventDefault(); $('#search').focus(); } }); }
  if (list && !admin) {
    document.addEventListener('click',e => { if (e.target.closest('a[href^="/watch/"]')) { try { sessionStorage.setItem('lumen-scroll',String(scrollY)); sessionStorage.setItem('lumen-search',$('#search').value); } catch {} } });
    try { $('#search').value = sessionStorage.getItem('lumen-search') || ''; } catch {}
    const restore = () => { try { const y = Number(sessionStorage.getItem('lumen-scroll')); if (y) { requestAnimationFrame(() => scrollTo(0,y)); } } catch {} };
    load().then(restore); window.addEventListener('pageshow',e => { if (e.persisted) restore(); });
  } else if (!admin) load();
  else { window.addEventListener('library-refresh',load); load(); }
  document.addEventListener('visibilitychange', () => { if (!document.hidden && list) load(); });
})();
