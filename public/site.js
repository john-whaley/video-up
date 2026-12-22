const status = document.querySelector('#status');
async function load() {
  const list = document.querySelector('#videos');
  try {
    const response = await fetch('/api/videos', { credentials: 'same-origin' });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const videos = await response.json();
    if (!Array.isArray(videos)) throw new Error('Invalid response');
    if (!list) {
      const id = location.pathname.split('/').pop();
      const video = videos.find(item => item.id === id);
      if (!video) { status.textContent = '找不到此视频，可能已被移除。'; return; }
      document.querySelector('#title').textContent = video.name;
      const player = document.querySelector('#player');
      player.src = `/api/videos/${encodeURIComponent(id)}/stream`;
      document.querySelector('#download').href = `/api/videos/${encodeURIComponent(id)}/download`;
      player.addEventListener('error', () => { status.textContent = '无法播放此编码或文件，请下载原文件。'; });
      status.textContent = '';
      return;
    }
    list.replaceChildren();
    if (!videos.length) { status.textContent = '还没有公开视频。'; return; }
    status.textContent = `${videos.length} 个视频`;
    for (const video of videos) {
      const article = document.createElement('article');
      article.className = 'video-card';
      const title = document.createElement('h2'); title.textContent = video.name;
      if (video.coverUrl) {
        const cover = document.createElement('img'); cover.src = video.coverUrl; cover.alt = `封面：${video.name}`; cover.loading = 'lazy'; cover.decoding = 'async';
        article.append(cover);
      }
      const duration = Number.isFinite(video.durationSeconds) ? ` · ${Math.floor(video.durationSeconds / 60)}:${String(Math.floor(video.durationSeconds % 60)).padStart(2, '0')}` : '';
      const size = document.createElement('p');
      size.textContent = `${(video.size / 1024 / 1024).toFixed(1)} MiB${duration} · ${new Date(video.created_at).toLocaleString()}`;
      const actions = document.createElement('div'); actions.className = 'actions';
      for (const [label, href] of [['播放', `/watch/${encodeURIComponent(video.id)}`], ['下载原文件', `/api/videos/${encodeURIComponent(video.id)}/download`]]) {
        const link = document.createElement('a'); link.className = 'button-link'; link.textContent = label; link.href = href; actions.append(link);
      }
      article.append(title, size, actions); list.append(article);
    }
  } catch { status.textContent = '读取视频失败，请检查网络连接后重试。'; }
}
load();
