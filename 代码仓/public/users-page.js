export async function usersPage({ api, element, status, formatTime, user }) {
  const $ = (selector) => document.querySelector(selector);
  const dialog = $('#user-dialog');
  const form = $('#user-form');
  const submit = form.querySelector('[type=submit]');
  const message = $('#user-status');
  let account;
  function edit(target) {
    account = target;
    form.reset();
    $('#user-dialog-title').textContent = target ? '重置「' + target.name + '」的密码' : '新增管理员';
    $('#user-name-label').hidden = !!target;
    form.elements.username.disabled = !!target;
    status(message, '');
    dialog.showModal();
    (target ? form.elements.password : form.elements.username).focus();
  }
  async function refresh() {
    const rows = await api('/api/users');
    $('#user-rows').replaceChildren(...rows.map((item) => {
      const row = element('tr');
      const action = element('td');
      const reset = element('button', '重置密码');
      reset.type = 'button';
      reset.addEventListener('click', () => edit(item));
      action.append(reset);
      row.append(element('td', item.name + (item.id === user.id ? '（当前账号）' : '')),
        element('td', '管理员'), element('td', formatTime(item.createdAt)), action);
      return row;
    }));
  }
  $('#add-user').addEventListener('click', () => edit(null));
  $('#user-cancel').addEventListener('click', () => dialog.close());
  dialog.addEventListener('cancel', (event) => { if (submit.disabled) event.preventDefault(); });
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    const data = Object.fromEntries(new FormData(form));
    const cancel = $('#user-cancel');
    submit.disabled = cancel.disabled = true;
    status(message, '正在保存…');
    try {
      if (account) await api('/api/users/' + encodeURIComponent(account.id) + '/password', data, 'PATCH');
      else await api('/api/users', data);
      if (account?.id === user.id) return location.replace('/login');
      form.reset();
      dialog.close();
      await refresh();
      status($('#users-status'), account ? '密码已重置。' : '管理员账号已新增。');
    } catch (cause) {
      status(dialog.open ? message : $('#users-status'), cause.message, true);
    } finally {
      submit.disabled = cancel.disabled = false;
    }
  });
  await refresh();
}
