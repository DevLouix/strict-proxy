/**
 * Admin dashboard shell: session bootstrap, navigation, view mounting.
 */
import { ApiClient, getSession, clearSession, setUnauthorizedHandler } from './api.js';
import { h, mount, toast, emailInput } from './dom.js';
import { createSidebar, navIcon } from './nav.js';
import { passwordField } from './password-toggle.js';
import { overviewView, usersView, nodesView, enrollmentsView, paymentsView, usageView } from './views.js';
import { settingsView } from './settings-view.js';
import { plansView, subscriptionsView } from './billing-ops-view.js';
import { couponsView } from './coupons-view.js';
import { linksView } from './links-view.js';
import { vpnPolicyView } from './vpn-policy-view.js';
import { clientAppsView } from './client-apps-view.js';
import { disputesView } from './disputes-view.js';
import { auditView } from './audit-view.js';
import { backupView } from './backup-view.js';

const api = new ApiClient();
const root = document.getElementById('root');

const VIEWS = [
  { id: 'overview', label: 'Overview', render: overviewView },
  { id: 'users', label: 'Users', render: usersView },
  { id: 'nodes', label: 'Nodes', render: nodesView },
  { id: 'enrollments', label: 'Enrollments', render: enrollmentsView },
  { id: 'vpn-policy', label: 'VPN Shield', render: vpnPolicyView },
  { id: 'payments', label: 'Payments', render: paymentsView },
  { id: 'disputes', label: 'Disputes', render: disputesView },
  { id: 'audit', label: 'Audit log', render: auditView },
  { id: 'usage', label: 'Usage', render: usageView },
  { id: 'plans', label: 'Plans', render: plansView },
  { id: 'coupons', label: 'Coupons', render: couponsView },
  { id: 'links', label: 'Links', render: linksView },
  { id: 'subscriptions', label: 'Subscriptions', render: subscriptionsView },
  { id: 'client-apps', label: 'Client apps', render: clientAppsView },
  { id: 'backup', label: 'Backup', render: backupView },
  { id: 'settings', label: 'Settings', render: settingsView },
];

function loginScreen() {
  const email = emailInput({ placeholder: 'admin@strict.local', autocomplete: 'username' });
  const password = h('input', { type: 'password', placeholder: '••••••••••', autocomplete: 'current-password' });
  const error = h('p', { class: 'muted small', style: 'min-height:18px' });
  const submit = h('button', { class: 'btn primary', type: 'submit' }, 'Sign in');
  const subtitle = h('p', { class: 'sub' }, 'Sign in with an administrator account.');
  let bootstrapMode = false;

  const form = h('form', {
    onSubmit: async (e) => {
      e.preventDefault();
      error.textContent = '';
      submit.disabled = true;
      submit.textContent = bootstrapMode ? 'Creating admin…' : 'Signing in…';
      try {
        if (bootstrapMode) {
          const res = await fetch('/api/v1/auth/bootstrap', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ email: email.value.trim(), password: password.value }),
          });
          const body = await res.json().catch(() => ({}));
          if (!res.ok) throw new Error(body.error || `Setup failed (${res.status})`);
          await api.login(email.value.trim(), password.value);
          await boot();
          return;
        }
        await api.login(email.value.trim(), password.value);
        await boot();
      } catch (err) {
        error.textContent = err.message || 'Sign-in failed';
        submit.disabled = false;
        submit.textContent = bootstrapMode ? 'Create Admin Account' : 'Sign in';
      }
    },
  },
    h('label', { class: 'field' }, h('span', {}, 'Email'), email),
    h('label', { class: 'field' }, h('span', {}, 'Password'), passwordField(password)),
    error,
    submit,
  );

  mount(root,
    h('div', { class: 'login-wrap' },
      h('div', { class: 'login-card' },
        h('h1', {}, 'StrictProxy Admin'),
        subtitle,
        form,
      ),
    ),
  );
  email.focus();

  fetch('/api/v1/auth/bootstrap-status')
    .then((r) => (r.ok ? r.json() : null))
    .then((info) => {
      if (info && info.needsSetup) {
        bootstrapMode = true;
        subtitle.textContent = 'First-run setup: claim the administrator account (min 10 characters).';
        password.placeholder = 'Choose a strong admin password';
        password.autocomplete = 'new-password';
        submit.textContent = 'Create Admin Account';
      }
    })
    .catch(() => undefined);
}

let currentView = 'overview';
let sidebar = null;
let menuButton = null;
let mobileTitle = null;

async function renderView(viewId) {
  const view = VIEWS.find((v) => v.id === viewId) ?? VIEWS[0];
  currentView = view.id;

  const main = document.getElementById('main');
  if (!main) return;

  // Reflect the active item before awaiting data.
  sidebar?.setActive(view.id);
  if (mobileTitle) mobileTitle.textContent = view.label;
  for (const el of document.querySelectorAll('.nav-item')) {
    el.classList.toggle('active', el.dataset.view === view.id);
  }
  if (location.hash.slice(1) !== view.id) location.hash = view.id;

  mount(main, h('div', { class: 'page-head' }, h('div', { class: 'muted' }, h('span', { class: 'spinner' }), ' Loading…')));

  try {
    const node = await view.render(api, () => renderView(view.id));
    mount(main, node);
    window.scrollTo({ top: 0, behavior: 'auto' });
  } catch (err) {
    if (err?.status === 401 || err?.status === 403) {
      clearSession();
      await boot();
      return;
    }
    toast(err.message || 'Failed to load view', 'err');
    mount(main,
      h('div', { class: 'page-head' }, h('div', {}, h('h2', {}, 'Something went wrong'))),
      h('div', { class: 'panel' }, h('div', { class: 'empty' }, err.message || 'Failed to load this view.')),
    );
  }
}

/** Close the mobile drawer; safe to call on desktop. */
function closeDrawer(restoreFocus = false) {
  const wasOpen = document.body.classList.contains('nav-open');
  document.body.classList.remove('nav-open');
  menuButton?.setAttribute('aria-expanded', 'false');
  if (restoreFocus && wasOpen) menuButton?.focus();
}

/** Attach horizontal swipe-left gesture to close the mobile drawer. */
function bindDrawerSwipe(el) {
  let startX = 0;
  let startY = 0;
  let tracking = false;
  el.addEventListener('touchstart', (e) => {
    if (!document.body.classList.contains('nav-open') || e.touches.length !== 1) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    tracking = true;
  }, { passive: true });
  el.addEventListener('touchend', (e) => {
    if (!tracking || e.changedTouches.length !== 1) return;
    tracking = false;
    const dx = e.changedTouches[0].clientX - startX;
    const dy = Math.abs(e.changedTouches[0].clientY - startY);
    if (dx < -55 && dy < 70) closeDrawer(false);
  }, { passive: true });
}

/** Two-letter monogram for the account card. */
function initials(email) {
  const local = String(email ?? '').split('@')[0].replace(/[^a-zA-Z0-9]+/g, ' ').trim();
  const parts = local.split(/\s+/).filter(Boolean);
  const letters = parts.length > 1
    ? (parts[0][0] ?? '') + (parts[1][0] ?? '')
    : (parts[0] ?? '?').slice(0, 2);
  return letters.toUpperCase();
}

function shell(email) {
  const nav = createSidebar({
    views: VIEWS,
    activeId: currentView,
    onNavigate: (id) => { closeDrawer(); renderView(id); },
  });
  sidebar = nav;

  menuButton = h('button', {
    class: 'icon-btn menu-btn',
    type: 'button',
    'aria-label': 'Open navigation',
    'aria-controls': 'sidebar',
    'aria-expanded': 'false',
    onClick: () => {
      const open = document.body.classList.toggle('nav-open');
      menuButton.setAttribute('aria-expanded', String(open));
      if (open) {
        const firstFocusable = document.querySelector('#sidebar .nav-item, #sidebar input');
        if (firstFocusable instanceof HTMLElement) firstFocusable.focus();
      }
    },
  }, navIcon('menu', 'menu-ico'));

  const signOut = async () => {
    closeDrawer();
    sidebar = null;
    await api.logout();
    await boot();
  };

  mount(root,
    h('div', { class: 'shell' },
      h('header', { class: 'mobile-bar' },
        menuButton,
        h('span', { class: 'brand-logo' }, navIcon('shield', 'brand-ico')),
        h('span', { class: 'brand-name' }, 'StrictProxy'),
        mobileTitle = h('span', { class: 'mobile-title' }, VIEWS.find((v) => v.id === currentView)?.label ?? 'Overview'),
      ),
      h('aside', { class: 'sidebar', id: 'sidebar' },
        h('div', { class: 'brand' },
          h('span', { class: 'brand-logo' }, navIcon('shield', 'brand-ico')),
          h('div', { class: 'brand-text' },
            h('span', { class: 'brand-name' }, 'StrictProxy'),
            h('span', { class: 'brand-sub' }, 'Control plane'),
          ),
        ),
        nav.el,
        h('div', { class: 'spacer' }),
        h('div', { class: 'who' },
          h('div', { class: 'who-id' },
            h('span', { class: 'avatar', 'aria-hidden': 'true' }, initials(email)),
            h('div', { style: 'min-width:0' },
              h('span', { class: 'who-mail', title: email }, email),
              h('span', { class: 'who-role' }, 'Administrator'),
            ),
          ),
          h('button', {
            class: 'icon-btn',
            type: 'button',
            title: 'Sign out',
            'aria-label': 'Sign out',
            onClick: signOut,
          }, navIcon('logout', 'signout-ico')),
        ),
      ),
      h('div', { class: 'nav-backdrop', onClick: () => closeDrawer(true) }),
      h('main', { class: 'main', id: 'main' }),
    ),
  );
  const drawer = document.getElementById('sidebar');
  if (drawer) bindDrawerSwipe(drawer);
}

document.addEventListener('keydown', (event) => {
  const target = event.target;
  const typing = target instanceof HTMLElement
    && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
      || target.tagName === 'SELECT' || target.isContentEditable);

  if (event.key === '/' && !typing) {
    event.preventDefault();
    sidebar?.focusSearch();
  }
  if (event.key === 'Escape') closeDrawer(true);
});

async function boot() {
  const session = getSession();
  if (!session?.accessToken) {
    loginScreen();
    return;
  }

  // Validate the stored token (refreshing if needed) before showing the shell,
  // so a stale session lands on the login screen rather than an error view.
  let profile;
  try {
    profile = await api.me();
  } catch {
    clearSession();
    loginScreen();
    return;
  }

  if (profile?.user?.role !== 'admin') {
    clearSession();
    loginScreen();
    toast('That account is not an administrator.', 'err');
    return;
  }

  const email = profile.user.email;
  shell(email);
  const requested = location.hash.slice(1);
  await renderView(VIEWS.some((v) => v.id === requested) ? requested : 'overview');
}

setUnauthorizedHandler(() => {
  clearSession();
  loginScreen();
});

window.addEventListener('hashchange', () => {
  if (getSession()) renderView(location.hash.slice(1) || 'overview');
});

boot();