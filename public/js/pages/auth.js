// 登录、员工自助注册与修改密码页面
import { api, state, safeSet } from '../api.js';
import { icon } from '../icons.js';
import { el, btn, textField, pwField, pwScore, toast, askConfirm, runAction } from '../ui.js';
import { pageEnter, shake } from '../fx.js';

function themeToggleButton(onToggleTheme) {
  const isDark = () => document.documentElement.dataset.theme === 'dark' || document.documentElement.classList.contains('dark');
  const syncLabel = (elBtn, d) => {
    elBtn.replaceChildren(icon(d ? 'sun' : 'moon', 17));
    const lbl = d ? '切换亮色模式' : '切换暗色模式';
    elBtn.setAttribute('aria-label', lbl);
    elBtn.title = lbl;
  };
  const b = el('button', {
    type: 'button',
    class: 'btn auth-theme',
    'data-variant': 'outline',
    'data-size': 'icon',
    'aria-label': isDark() ? '切换亮色模式' : '切换暗色模式',
    title: isDark() ? '切换亮色模式' : '切换暗色模式',
    onclick: () => {
      const nextDark = !isDark();
      if (typeof state.applyTheme === 'function') {
        state.applyTheme(nextDark);
      } else if (typeof onToggleTheme === 'function') {
        onToggleTheme();
      }
      document.documentElement.dataset.theme = nextDark ? 'dark' : 'light';
      document.documentElement.classList.toggle('dark', nextDark);
      safeSet('lenen-theme', nextDark ? 'dark' : 'light');
      syncLabel(b, nextDark);
    },
  }, icon(isDark() ? 'sun' : 'moon', 17));
  return b;
}

export function renderLogin(app, { onSuccess, onToggleTheme }) {
  const org = state.settings.org_name || '乐恩教育';
  const camp = state.settings.camp_name || '报到管理系统';
  const mark = org.slice(0, 1) || '乐';
  const u = textField({ name: 'username', label: '账号', placeholder: '员工账号或手机号', autocomplete: 'username', autofocus: true, required: true });
  const p = pwField({ name: 'password', label: '密码', placeholder: '区分大小写，注意输入法', autocomplete: 'current-password', required: true });
  const submit = btn('登 录', { type: 'submit', size: 'lg' });
  submit.style.width = '100%';

  const loginCard = el('section', { class: 'auth-card', 'aria-labelledby': 'auth-h1' },
    el('div', { class: 'auth-brand' },
      el('div', { class: 'brand-mark', 'aria-hidden': 'true' }, mark),
      el('div', {}, el('h1', { id: 'auth-h1' }, org), el('p', { class: 'auth-sub' }, camp))
    ),
    el('form', {
      class: 'auth-form',
      onsubmit: async (e) => {
        e.preventDefault();
        p.setError('');
        await runAction(submit, async () => {
          try {
            const j = await api('/api/login', { username: u.input.value.trim(), password: p.input.value });
            state.me = j.user;
            onSuccess();
          } catch (err) {
            p.setError(err.message + '（请检查大小写与输入法）');
            shake(loginCard);
            p.input.focus();
          }
        });
      },
    }, u.wrap, p.wrap, submit),
    el('div', { class: 'auth-foot' },
      el('button', {
        type: 'button', class: 'link-btn',
        onclick: () => { loginCard.hidden = true; regCard.hidden = false; pageEnter(regCard); rn.input.focus(); },
      }, '新员工自助注册'),
      state.version ? el('span', { class: 'num' }, 'v' + state.version) : null
    ),
    el('div', { class: 'muted-sm', style: 'text-align:center;margin-top:8px;font-size:12px' }, '忘记密码请联系本校校长或系统管理员在「角色与人员」中重置')
  );

  const rn = textField({ name: 'rn', label: '真实姓名', placeholder: '用于校长核对身份', autocomplete: 'name', required: true });
  const ru = textField({ name: 'ru', label: '登录账号', placeholder: '小写字母、数字或下划线，3-20 位', autocomplete: 'username', required: true });
  const rp = pwField({ name: 'rp', label: '设置密码', placeholder: '至少 8 位，区分大小写', autocomplete: 'new-password', required: true });
  const regSubmit = btn('提交注册申请', { type: 'submit', size: 'lg' });
  regSubmit.style.width = '100%';

  const regCard = el('section', { class: 'auth-card', hidden: true, 'aria-labelledby': 'reg-h1' },
    el('div', { class: 'auth-brand' },
      el('div', { class: 'brand-mark', 'aria-hidden': 'true' }, mark),
      el('div', {}, el('h1', { id: 'reg-h1' }, '员工注册'), el('p', { class: 'auth-sub' }, '提交后由校长激活并分配岗位'))
    ),
    el('form', {
      class: 'auth-form',
      onsubmit: async (e) => {
        e.preventDefault();
        rp.setError('');
        await runAction(regSubmit, async () => {
          try {
            const username = ru.input.value.trim().toLowerCase();
            const j = await api('/api/register', { username, name: rn.input.value.trim(), password: rp.input.value });
            toast(j.msg || '已提交，等待校长激活', 'ok');
            u.input.value = username;
            p.input.value = '';
            rn.input.value = ''; ru.input.value = ''; rp.input.value = '';
            regCard.hidden = true; loginCard.hidden = false;
            pageEnter(loginCard);
            p.input.focus();
          } catch (err) {
            rp.setError(err.message);
            shake(regCard);
          }
        });
      },
    }, rn.wrap, ru.wrap, rp.wrap, regSubmit),
    el('div', { class: 'auth-foot' },
      el('button', {
        type: 'button', class: 'link-btn',
        onclick: () => { regCard.hidden = true; loginCard.hidden = false; pageEnter(loginCard); u.input.focus(); },
      }, '返回登录'),
      state.version ? el('span', { class: 'num' }, 'v' + state.version) : null
    )
  );

  app.replaceChildren(el('main', { class: 'auth-screen' }, themeToggleButton(onToggleTheme), loginCard, regCard));
  pageEnter(loginCard);
  setTimeout(() => u.input.focus(), 20);
}

export function renderChangePW(app, first, { onDone, onCancel, onToggleTheme }) {
  const o = pwField({ name: 'old', label: '当前密码', placeholder: '输入当前密码', autocomplete: 'current-password', autofocus: true });
  const n1 = pwField({ name: 'n1', label: '新密码', placeholder: '至少 8 位，建议字母、数字与符号组合', autocomplete: 'new-password' });
  const n2 = pwField({ name: 'n2', label: '确认新密码', placeholder: '再次输入新密码', autocomplete: 'new-password' });
  const meter = el('div', { class: 'pw-meter', 'aria-hidden': 'true' }, el('i'), el('i'), el('i'), el('i'));
  const meterTxt = el('div', { class: 'field-hint' }, '输入新密码查看强度');
  const lvNames = ['', '太弱：建议增加长度与字符种类', '较弱：建议加入数字或符号', '良好：中等强度', '强：安全性高'];

  const refresh = () => {
    const v = n1.input.value;
    const sc = pwScore(v);
    if (sc > 0) meter.dataset.lv = String(sc);
    else meter.removeAttribute('data-lv');
    meterTxt.textContent = !v ? '输入新密码查看强度' : (v.length < 8 ? '至少需要 8 位字符' : lvNames[sc]);
    const mismatch = n2.input.value.length > 0 && v !== n2.input.value;
    n2.setError(mismatch ? '两次输入的新密码不一致' : '');
  };
  n1.input.addEventListener('input', refresh);
  n2.input.addEventListener('input', refresh);

  const saveBtn = btn('保存新密码', { type: 'submit', size: 'lg' });
  saveBtn.style.width = '100%';
  const cancelBtn = first ? null : btn('取消并返回', { variant: 'outline', size: 'lg', onClick: () => onCancel() });
  if (cancelBtn) cancelBtn.style.width = '100%';

  const card = el('section', { class: 'auth-card', 'aria-labelledby': 'pw-h1' },
    el('div', { class: 'auth-brand' },
      el('div', { class: 'brand-mark', 'aria-hidden': 'true' }, icon('key-round', 18)),
      el('div', {},
        el('h1', { id: 'pw-h1' }, first ? '首次登录，请修改密码' : '修改登录密码'),
        el('p', { class: 'auth-sub' }, first ? '为保障学生信息安全，需先更换初始密码' : '修改成功后将自动撤销其他设备的登录状态')
      )
    ),
    el('form', {
      class: 'auth-form',
      onsubmit: async (e) => {
        e.preventDefault();
        o.setError(''); n1.setError(''); n2.setError('');
        const oldPw = o.input.value;
        const np = n1.input.value;
        const np2 = n2.input.value;
        if (!oldPw) { o.setError('请输入当前密码'); o.input.focus(); return; }
        if (np.length < 8) { n1.setError('新密码至少 8 位'); n1.input.focus(); return; }
        if (np !== np2) { n2.setError('两次输入的新密码不一致'); n2.input.focus(); return; }
        if (pwScore(np) < 2) {
          const ok = await askConfirm('密码强度偏低', '这个密码较容易被猜到，确定仍要使用吗？', { danger: true, ok: '仍要使用' });
          if (!ok) return;
        }
        await runAction(saveBtn, async () => {
          try {
            await api('/api/my/password', { old: oldPw, new: np });
            if (state.me) state.me.must_change = false;
            toast('密码修改成功', 'ok');
            onDone();
          } catch (err) {
            o.setError(err.message);
            shake(card);
          }
        });
      },
    }, o.wrap, el('div', { class: 'stack-sm' }, n1.wrap, meter, meterTxt), n2.wrap, saveBtn, cancelBtn)
  );

  app.replaceChildren(el('main', { class: 'auth-screen' }, themeToggleButton(onToggleTheme), card));
  pageEnter(card);
  setTimeout(() => o.input.focus(), 20);
}
