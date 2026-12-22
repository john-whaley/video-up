const $ = selector => document.querySelector(selector);
const status = $('#status');
const loginPanel = $('#login-panel');
const adminPanel = $('#admin-panel');
const form = $('#upload');
const uploadStatus = $('#upload-status');
const submit = $('#submit');
const cancel = $('#cancel');
const progress = $('#progress');
let request;

function showLoggedIn(value) {
  loginPanel.hidden = value;
  adminPanel.hidden = !value;
}
async function sessionCheck() {
  try {
    const response = await fetch('/api/auth/session', { credentials: 'same-origin' });
    if (response.status === 401) {
      showLoggedIn(false);
      status.textContent = '请使用管理员密码登录后上传或修改密码。';
      return;
    }
    if (!response.ok) throw new Error(await errorMessage(response));
    const data = await response.json();
    if (data.authenticated !== true) throw new Error('服务器返回了无效的会话状态。');
    showLoggedIn(true);
    status.textContent = '已登录。';
  } catch (error) {
    showLoggedIn(false);
    status.textContent = error instanceof TypeError
      ? '无法连接服务器，请稍后重试。'
      : `无法确认登录状态：${error.message}`;
  }
}
$('#login-form').addEventListener('submit', async event => {
  event.preventDefault(); status.textContent = '正在登录…';
  try {
    const response = await fetch('/api/auth/login', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ password: $('#login-password').value }) });
    if (!response.ok) throw new Error(await errorMessage(response));
    $('#login-password').value = '';
    showLoggedIn(true); status.textContent = '已登录。';
  } catch (error) { status.textContent = `登录失败：${error.message}`; }
});
$('#logout').addEventListener('click', async () => {
  try {
    const response = await fetch('/api/auth/session', { method: 'DELETE', credentials: 'same-origin' });
    if (!response.ok) throw new Error(await errorMessage(response));
    showLoggedIn(false); status.textContent = '已退出登录。';
  } catch (error) { status.textContent = `退出失败：${error.message}`; }
});
form.addEventListener('submit', event => {
  event.preventDefault();
  const file = $('#file').files[0];
  if (!file) return;
  if (file.size > 2147483648) { uploadStatus.textContent = '上传失败：文件超过 2 GiB（2,147,483,648 字节）。'; return; }
  const body = new FormData(); body.append('file', file);
  request = new XMLHttpRequest(); request.open('POST', '/api/videos'); request.withCredentials = true; request.timeout = 3600010;
  submit.disabled = true; cancel.disabled = false; progress.value = 0; progress.removeAttribute('value');
  uploadStatus.textContent = '正在准备上传…';
  request.upload.onprogress = event => {
    if (event.lengthComputable) {
      const percent = Math.floor(event.loaded / event.total * 100);
      progress.value = percent;
      uploadStatus.textContent = percent === 100 ? '已发送，等待服务器确认保存…' : `正在上传 ${percent}%`;
    }
  };
  request.onload = async () => {
    if (request.status >= 200 && request.status < 300) { progress.value = 100; uploadStatus.textContent = '上传完成，视频已公开。'; }
    else uploadStatus.textContent = `上传失败：${await errorMessage({ status: request.status, responseText: request.responseText })}`;
  };
  request.onerror = () => { uploadStatus.textContent = '网络错误，无法确认保存结果；请检查公开视频列表后再重试。'; };
  request.ontimeout = () => { uploadStatus.textContent = '上传超时，无法确认保存结果；请检查公开视频列表后再重试。'; };
  request.onabort = () => { uploadStatus.textContent = '已取消上传；请检查公开视频列表确认是否已完成保存。'; };
  request.onloadend = () => { submit.disabled = false; cancel.disabled = true; request = null; };
  request.send(body);
});
cancel.addEventListener('click', () => request?.abort());
$('#password-form').addEventListener('submit', async event => {
  event.preventDefault(); status.textContent = '正在修改密码…';
  try {
    const response = await fetch('/api/admin/password', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPassword: $('#current-password').value, newPassword: $('#new-password').value }) });
    if (!response.ok) throw new Error(await errorMessage(response));
    $('#current-password').value = ''; $('#new-password').value = '';
    showLoggedIn(false); status.textContent = '密码已修改，旧会话已失效，请使用新密码重新登录。';
  } catch (error) { status.textContent = `修改密码失败：${error.message}`; }
});
async function errorMessage(response) {
  try { const data = typeof response.json === 'function' ? await response.json() : JSON.parse(response.responseText); return data.error || `HTTP ${response.status}`; }
  catch { return `HTTP ${response.status}`; }
}
sessionCheck();
