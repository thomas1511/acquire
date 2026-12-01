import { LANGS, langName, lang, setLang, tr } from '../i18n';
import { call } from '../net/client';
import { inApp } from '../net/peer';
import {
  accountEmail,
  deletePlayer,
  nameAllowed,
  playerName,
  removeEmail,
  renameTo,
  sendCode,
  verifyCode,
} from '../net/identity';
import { disablePush, enablePush, pushState } from '../net/push';
import { APP, liveVersion, updateApp } from '../version';
import type { Ctx, Screen } from './ctx';
import { confirmDialog, fill, h, icon, rich, toast } from './dom';
import { setSound, soundOn } from './sound';

/**
 * Settings: your name, keeping it with an e-mail address, notifications, sound, language, deleting your player, and which
 * version you have (and whether the server has a newer one).
 */
export function settingsScreen(ctx: Ctx): Screen {
  const body = h('div', { class: 'settings' });
  const el = h(
    'div',
    { class: 'screen page' },
    h(
      'header',
      { class: 'topbar' },
      h('button', { class: 'icon-btn', onclick: () => history.length > 1 ? history.back() : ctx.go('#/'), attrs: { 'aria-label': tr('back') } }, icon('back')),
      h('div', { class: 'tb-title' }, h('h1', null, tr('settings.title'))),
    ),
    body,
  );

  // Which version is live: asked once, the line stays the same through every redraw.
  const versionState = h('p', { class: 'version-state' }, tr('version.checking'));
  void checkVersion(versionState);

  let emailStep: 'idle' | 'code' = 'idle';
  let pendingEmail = '';

  async function render(): Promise<void> {
    const answer = ctx.games();
    const email = answer?.email ?? accountEmail();
    const push = await pushState();
    const vapid = answer?.vapid ?? '';

    // Name
    const nameInput = h('input', { type: 'text', value: playerName(), maxLength: 16, attrs: { 'aria-label': tr('settings.name'), autocomplete: 'nickname' } });
    const nameForm = h('form', { class: 'inline-form' }, nameInput, h('button', { class: 'btn primary', type: 'submit' }, tr('save')));
    nameForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!nameAllowed(nameInput.value)) return toast(tr('name.refused'), 'error');
      const r = await renameTo(nameInput.value);
      if (r === 'ok') toast(tr('name.saved'), 'good');
      else if (r === 'offline') toast(tr('name.offline'));
      else toast(tr(r === 'taken' ? 'name.taken' : 'name.refused'), 'error');
      void ctx.refreshGames();
      void render();
    });

    // E-mail
    let emailBlock: HTMLElement;
    if (email) {
      emailBlock = h(
        'div',
        null,
        h('p', null, ...rich(tr('email.linked', { email }))),
        h(
          'div',
          { class: 'row' },
          h(
            'button',
            {
              class: 'btn ghost small',
              onclick: async () => {
                if (await removeEmail()) toast(tr('email.removed'));
                await ctx.refreshGames();
                void render();
              },
            },
            tr('email.remove'),
          ),
        ),
      );
    } else if (emailStep === 'code') {
      const codeInput = h('input', { type: 'text', maxLength: 6, placeholder: '123456', attrs: { inputmode: 'numeric', autocomplete: 'one-time-code', 'aria-label': tr('email.code') } });
      const form = h('form', { class: 'inline-form' }, codeInput, h('button', { class: 'btn primary', type: 'submit' }, tr('email.verify')));
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        let r = await verifyCode(pendingEmail, codeInput.value);
        if (r.result === 'switch') {
          const yes = await confirmDialog(tr('email.switchTitle'), tr('email.switchText', { name: r.name }), tr('email.switchYes', { name: r.name }), tr('cancel'));
          if (!yes) return;
          r = await verifyCode(pendingEmail, codeInput.value, true);
        }
        if (r.result === 'ok') {
          toast(r.switched ? tr('email.switched', { name: r.name }) : tr('email.done'), 'good');
          emailStep = 'idle';
          await ctx.refreshGames();
          void render();
        } else toast(tr(r.result === 'wrong' ? 'email.wrong' : r.result === 'expired' ? 'email.expired' : 'error.offline'), 'error');
      });
      emailBlock = h(
        'div',
        null,
        h('p', null, ...rich(tr('email.sent', { email: pendingEmail }))),
        form,
        h('button', { class: 'btn ghost small', onclick: () => ((emailStep = 'idle'), void render()) }, tr('cancel')),
      );
    } else {
      const input = h('input', { type: 'email', placeholder: tr('email.placeholder'), attrs: { autocomplete: 'email', 'aria-label': tr('email.placeholder') } });
      const form = h('form', { class: 'inline-form' }, input, h('button', { class: 'btn primary', type: 'submit' }, tr('email.send')));
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const r = await sendCode(input.value);
        if (r === 'ok') {
          pendingEmail = input.value.trim();
          emailStep = 'code';
          void render();
        } else toast(tr(`email.${r}` as 'email.invalid'), 'error');
      });
      emailBlock = h('div', null, h('p', { class: 'hint' }, tr('email.why')), form);
    }

    // Notifications
    const pushBlock = h(
      'div',
      null,
      push === 'install'
        ? h('p', { class: 'hint' }, tr('push.installText'))
        : push === 'unsupported'
          ? h('p', { class: 'hint' }, tr('push.unsupported'))
          : push === 'denied'
            ? h('p', { class: 'hint' }, tr('push.denied'))
            : h(
                'label',
                { class: 'switch' },
                h('input', {
                  type: 'checkbox',
                  checked: push === 'on',
                  disabled: !vapid && push !== 'on',
                  onchange: async (e: Event) => {
                    const on = (e.target as HTMLInputElement).checked;
                    if (on) toast(tr((await enablePush(vapid)) ? 'push.on' : 'push.failed'), 'info');
                    else await disablePush();
                    void render();
                  },
                }),
                h('span', null, tr('push.toggle'), h('small', null, vapid ? tr('push.toggleHint') : tr('push.noServer'))),
              ),
      h(
        'label',
        { class: 'switch' },
        h('input', {
          type: 'checkbox',
          checked: answer?.mail ?? false,
          disabled: !email,
          onchange: async (e: Event) => {
            const a = await call({ t: 'notify', mail: (e.target as HTMLInputElement).checked });
            if (!a.ok) toast(tr('error.offline'), 'error');
            await ctx.refreshGames();
            void render();
          },
        }),
        h('span', null, tr('mail.toggle'), h('small', null, email ? tr('mail.toggleHint') : tr('mail.needsEmail'))),
      ),
    );

    body.replaceChildren(
      card(tr('settings.name'), h('p', { class: 'hint' }, tr('settings.nameHint')), nameForm),
      card(tr('settings.email'), emailBlock),
      card(tr('settings.notify'), pushBlock),
      card(
        tr('settings.sound'),
        h(
          'label',
          { class: 'switch' },
          h('input', { type: 'checkbox', checked: soundOn(), onchange: (e: Event) => setSound((e.target as HTMLInputElement).checked) }),
          h('span', null, tr('sound.toggle'), h('small', null, tr('sound.hint'))),
        ),
      ),
      card(
        tr('settings.lang'),
        h(
          'div',
          { class: 'seg' },
          ...LANGS.map((l) =>
            h(
              'button',
              {
                class: l === lang() ? 'on' : '',
                onclick: () => {
                  setLang(l);
                  void call({ t: 'games', lang: l });
                  void render();
                },
              },
              langName(l),
            ),
          ),
        ),
      ),
      card(
        tr('settings.version'),
        h('p', { class: 'version' }, h('b', null, `v${APP.version}`), h('span', null, tr('version.built', { at: APP.built }))),
        versionState,
      ),
      card(
        tr('settings.delete'),
        h('p', { class: 'hint' }, tr('settings.deleteHint')),
        h(
          'button',
          {
            class: 'btn danger',
            onclick: async () => {
              if (!(await confirmDialog(tr('settings.delete'), tr('settings.deleteConfirm'), tr('settings.deleteYes'), tr('cancel'), true))) return;
              if (await deletePlayer()) {
                toast(tr('settings.deleted'), 'good');
                await ctx.refreshGames();
                void render();
              } else toast(tr('error.offline'), 'error');
            },
          },
          icon('trash', 16),
          tr('settings.deleteYes'),
        ),
      ),
      h(
        'footer',
        { class: 'about' },
        h('p', null, tr('about.credit')),
        h('p', null, h('a', { href: 'privacy.html', target: '_blank', rel: 'noopener' }, tr('privacy'))),
      ),
    );
  }

  void render();
  return { el, destroy() {} };
}

/** Compare this version with the one on the server: up to date, a newer one to update to, or no answer. */
async function checkVersion(el: HTMLElement): Promise<void> {
  if (import.meta.env.DEV) {
    el.textContent = tr('version.dev');
    return;
  }
  if (inApp()) {
    el.textContent = tr('version.app');
    return;
  }
  const live = await liveVersion();
  if (!live) {
    el.textContent = tr('version.offline');
    return;
  }
  if (live.version === APP.version && live.built === APP.built) {
    el.className = 'version-state good';
    fill(el, icon('check', 16), tr('version.latest'));
  } else if (live.built > APP.built) {
    el.className = 'version-state new';
    fill(
      el,
      h('span', null, tr('version.newer', { version: `v${live.version}`, at: live.built })),
      h('button', { class: 'btn primary small', type: 'button', onclick: () => void updateApp() }, icon('refresh', 16), tr('version.update')),
    );
  } else el.textContent = tr('version.ahead', { version: `v${live.version}` });
}

function card(title: string, ...children: (HTMLElement | null)[]): HTMLElement {
  return h('section', { class: 'card' }, h('h2', null, title), ...children);
}
