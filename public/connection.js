const account = document.getElementById('connection');
const disconnect = document.getElementById('disconnect');
const message = document.getElementById('connection-message');
const dollars = new Intl.NumberFormat('en-US', {style:'currency', currency:'USD'});
let connected = false;
let accountSignedIn = false;
export function hasLibraryAccount() { return accountSignedIn; }
let remaining = null;
let expiryMs = null;
export function grantExpiry() { return expiryMs; }
export function remainingCredit() { return remaining; }
const subscribers = new Set();

export function observeConnection(listener, signal) {
  if (signal?.aborted) return;
  subscribers.add(listener);
  signal?.addEventListener('abort', () => subscribers.delete(listener), {once:true});
  listener(connected);
}

function setConnected(value, changed=false) {
  if (connected === value && !changed) return;
  connected = value;
  for (const listener of subscribers) listener(value);
}

function notice(text) {
  message.textContent = text;
  message.hidden = !text;
}

function render(connection) {
  const previousAccount = accountSignedIn;
  accountSignedIn = connection.signedIn === true;
  const previousExpiry = expiryMs, previousRemaining = remaining;
  expiryMs = connection.expiresAt ? Date.parse(connection.expiresAt) : null;
  remaining = Number.isFinite(connection.remaining) ? connection.remaining : null;
  setConnected(connection.connected === true, accountSignedIn !== previousAccount || expiryMs !== previousExpiry || remaining !== previousRemaining);
  account.hidden = !connection.connected && !connection.signedIn;
  account.querySelector('summary').textContent = connection.connected ? (remaining === null ? 'OpenRouter connected' : 'OpenRouter · ' + dollars.format(remaining) + ' left') : 'Your account';
  if (!connection.connected) {
    account.open = false;
    document.getElementById('credit-limit').textContent = connection.signedIn ? 'Signed in to your library' : '';
    document.getElementById('key-expiry').textContent = '';
    return;
  }
  const credit = document.getElementById('credit-limit');
  credit.textContent = Number.isFinite(connection.limit)
    ? 'Key limit ' + dollars.format(connection.limit) + (remaining === null ? '' : ' · ' + dollars.format(remaining) + ' remaining')
    : 'Key has no spending limit';
  const expiry = document.getElementById('key-expiry');
  const date = new Date(connection.expiresAt);
  expiry.textContent = connection.expiresAt && Number.isFinite(date.getTime())
    ? 'Expires ' + date.toLocaleString(undefined, {month:'short',day:'numeric',hour:'numeric',minute:'2-digit'})
    : '';
}

export function connectionExpired() {
  render({connected:false});
  notice('Your OpenRouter connection expired. Reconnect from Transcribe your own.');
}

export async function refreshConnection(signal) {
  try {
    const response = await fetch('/api/connection', {cache:'no-store', signal});
    if (!response.ok) throw new Error('Connection unavailable');
    const state = await response.json();
    if (signal?.aborted) return null;
    render(state);
    return state.connected === true;
  } catch {
    if (signal?.aborted) return null;
    setConnected(false);
    account.hidden = true;
    notice('OpenRouter connection status is unavailable. Refresh to try again.');
    return null;
  }
}

disconnect.addEventListener('click', async () => {
  disconnect.disabled = true;
  try {
    const response = await fetch('/auth/disconnect', {method:'POST', cache:'no-store'});
    if (!response.ok) throw new Error('Disconnect failed');
    render(await response.json());
    document.dispatchEvent(new Event('library-sign-out'));
    notice('Signed out of this browser.');
    document.getElementById(document.body.classList.contains('player-checkout') ? 'library-signin' : 'song').focus();
  } catch {
    notice('Could not disconnect. Try again.');
  } finally {
    disconnect.disabled = false;
  }
});

const page = new URL(location.href);
if (page.searchParams.has('connection')) {
  const result = page.searchParams.get('connection');
  if (result === 'denied' || result === 'error') {
    // A previous grant can remain usable when a new request was canceled.
    page.searchParams.delete('action');
    page.searchParams.delete('library');
  }
  if (result === 'denied') notice('OpenRouter authorization was canceled.');
  if (result === 'error') notice('Could not connect to OpenRouter. Try connecting again.');
  page.searchParams.delete('connection');
  history.replaceState(null, '', page.pathname + page.search + page.hash);
}
refreshConnection();
window.addEventListener('pageshow', e => { if (e.persisted) refreshConnection(); });
account.addEventListener('toggle', () => { if(account.open) refreshConnection(); });
