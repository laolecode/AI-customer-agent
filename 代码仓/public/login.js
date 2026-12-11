const form = document.querySelector('#login-form');
const submit = form.querySelector('button');
const feedback = document.querySelector('#login-status');
submit.disabled = false;
form.addEventListener('submit', async (event) => {
  event.preventDefault();
  submit.disabled = true;
  feedback.textContent = '正在登录…';
  feedback.removeAttribute('data-error');
  try {
    const response = await fetch('/api/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Zhida-Request': '1' },
      body: JSON.stringify(Object.fromEntries(new FormData(form))),
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || '登录失败，请重试。');
    sessionStorage.removeItem('zhida-trial-session');
    location.replace('/dashboard');
  } catch (cause) {
    feedback.setAttribute('data-error', '');
    feedback.textContent = cause.message;
    submit.disabled = false;
  }
});
