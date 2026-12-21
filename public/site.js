async function load() {
  const status = document.querySelector('#status');
  try {
    const response = await fetch('/api/videos');
    if (!response.ok) throw Error();
    const videos = await response.json();
    const player = document.querySelector('#player');
    if (player) {
      const id = location.pathname.split('/').pop();
      const video = videos.find(v => v.id === id);
      if (!video) throw Error();
      document.querySelector('#title').textContent = video.name;
      player.src = `/media/${id}`;
      document.querySelector('#download').href = `/download/${id}`;
      player.addEventListener('error', () => { status.textContent = '无法播放此编码或文件，请下载原文件。'; });
      status.textContent = '';
      return;
    }
    status.textContent = videos.length ? `${videos.length} 个视频` : '还没有视频。';
    for (const video of videos) {
      const article = document.createElement('article');
      const title = document.createElement('h2');
      title.textContent = video.name;
      const size = document.createElement('p');
      size.textContent = `${(video.size / 1024 / 1024).toFixed(1)} MiB · ${new Date(video.created_at).toLocaleString()}`;
      article.append(title, size);
      for (const [label, href] of [['播放', `/watch/${video.id}`], ['下载原文件', `/download/${video.id}`]]) {
        const link = document.createElement('a'); link.textContent = label; link.href = href; article.append(link);
      }
      document.querySelector('#videos').append(article);
    }
  } catch { status.textContent = '读取视频失败，请稍后重试。'; }
}
load();
