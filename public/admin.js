let request;
const form = document.querySelector('#upload');
const status = document.querySelector('#status');
const submit = document.querySelector('#submit');
const cancel = document.querySelector('#cancel');
const progress = document.querySelector('#progress');
form.addEventListener('submit', event => {
  event.preventDefault();
  const file = document.querySelector('#file').files[0];
  if (!file) return;
  if (file.size > 2147483648) { status.textContent = '文件超过 2 GiB。'; return; }
  const body = new FormData(); body.append('video', file);
  request = new XMLHttpRequest();
  request.open('POST', '/api/videos');
  request.timeout = 3600010;
  submit.disabled = true; cancel.disabled = false; progress.value = 0;
  status.textContent = '正在上传…';
  request.upload.onprogress = event => {
    if (event.lengthComputable) {
      const percent = Math.floor(event.loaded / event.total * 100);
      progress.value = percent;
      status.textContent = percent === 100 ? '已发送，服务器正在校验和保存…' : `正在上传 ${percent}%`;
    }
  };
  request.onload = () => {
    if (request.status === 201) status.textContent = '上传完成，视频已公开。';
    else { let message; try { message = JSON.parse(request.responseText).error; } catch {} status.textContent = `上传失败：${message || request.status}`; }
  };
  request.onerror = () => { status.textContent = '网络错误，未确认保存成功；请检查列表后重试。'; };
  request.ontimeout = () => { status.textContent = '上传超时，请检查列表后重试。'; };
  request.onabort = () => { status.textContent = '已取消上传；若已完成发送，请检查列表确认结果。'; };
  request.onloadend = () => { submit.disabled = false; cancel.disabled = true; request = null; };
  request.send(body);
});
cancel.addEventListener('click', () => request?.abort());

const passwordForm = document.querySelector('#password');
const passwordStatus = document.querySelector('#password-status');
passwordForm.addEventListener('submit', async event => {
  event.preventDefault();
  const newPassword = document.querySelector('#new-password').value;
  const confirmPassword = document.querySelector('#confirm-password').value;
  try {
    const response = await fetch('/admin/password', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ newPassword, confirmPassword }) });
    passwordStatus.textContent = response.ok ? 'Password changed. Reauthenticate with the new password; browsers may cache Basic credentials.' : 'Password change failed.';
    if (response.ok) passwordForm.reset();
  } catch { passwordStatus.textContent = 'Network error.'; }
});
