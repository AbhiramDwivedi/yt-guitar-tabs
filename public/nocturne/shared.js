// A shared study has its own public assets. Never resolve a share through the
// private job API or trust paths in its metadata or browser storage.
export const isShare = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);

export async function sharedSong(token, signal, readAsset = fetch) {
  if (!isShare(token)) throw new Error('Invalid share');
  const data = '/studies/' + token;
  const response = await readAsset(data + '/song.json', { signal });
  if (!response.ok) throw new Error('Missing share');
  const { title, artist, videoId, sourceStart = 0, durationSeconds, preview, timing, shareCard } = await response.json();
  if (typeof title !== 'string' || !title.trim() || typeof artist !== 'string' ||
      !/^[\w-]{11}$/.test(videoId) || !Number.isFinite(sourceStart) || sourceStart < 0 ||
      !Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new Error('Invalid study');
  return {
    id: token, share: token, title, artist, videoId, sourceStart, durationSeconds, preview, timing,
    shareCard: shareCard === true, data, poster: data + '/poster.jpg', video: data + '/performance.mp4',
  };
}

const key = 'tab-session/saved-shares';

function localShares() {
  try { return JSON.parse(localStorage.getItem(key) || '[]').filter(isShare); }
  catch { return []; }
}

export async function savedShares() {
  const response = await fetch('/api/saved', { cache: 'no-store' });
  // The standalone player has no account service.
  if (response.status === 404) return { signedIn: false, shares: localShares() };
  if (!response.ok) throw new Error('Library unavailable');
  const { signedIn, shares } = await response.json();
  return signedIn ? { signedIn: true, shares: shares.filter(isShare) } : { signedIn: false, shares: localShares() };
}

export async function saveShare(share, saved, signedIn) {
  if (!isShare(share)) throw new Error('Invalid share');
  if (!signedIn) {
    const others = localShares().filter(token => token !== share);
    localStorage.setItem(key, JSON.stringify(saved ? [share, ...others] : others));
    return;
  }
  const response = await fetch('/api/saved', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ share, saved }),
  });
  if (!response.ok) throw new Error('Save failed');
}

export async function savedEntries() {
  const { shares } = await savedShares();
  const songs = await Promise.all(shares.map(token => sharedSong(token).catch(() => null)));
  const entries = songs.filter(Boolean).map(song => ({
    value: '/?share=' + song.share, title: song.title, detail: song.artist, poster: song.poster,
  }));
  return entries.length ? [{ title: 'My Library', divider: true }, ...entries] : [];
}

export function mountSave(button, status, onChange) {
  let current, state, timer;
  function notify(text) {
    clearTimeout(timer);
    status.textContent = text;
    timer = setTimeout(() => { status.textContent = ''; }, 3000);
  }
  function render(saved) {
    button.setAttribute('aria-pressed', String(saved));
    button.title = saved ? 'Remove from My Library' : 'Save to My Library';
    button.setAttribute('aria-label', button.title);
    button.disabled = false;
  }
  async function select(share) {
    current = share;
    status.textContent = '';
    button.hidden = !share;
    if (!share) return;
    button.disabled = true;
    button.setAttribute('aria-pressed', 'false');
    const library = await savedShares().catch(() => null);
    if (share !== current) return;
    state = library;
    render(state?.shares.includes(share) ?? false);
  }
  button.addEventListener('click', async () => {
    const share = current;
    button.disabled = true;
    try {
      if (!state) {
        await select(share);
        if (!state) throw new Error('Library unavailable');
        return;
      }
      const saved = !state.shares.includes(share);
      await saveShare(share, saved, state.signedIn);
      onChange();
      if (share !== current) return;
      state.shares = saved ? [share, ...state.shares] : state.shares.filter(id => id !== share);
      render(saved);
      notify(saved ? (state.signedIn ? 'Saved to My Library' : 'Saved to My Library on this device') : 'Removed from My Library');
    } catch {
      if (share !== current) return;
      notify('Could not update My Library. Try again.');
      button.disabled = false;
    }
  });
  window.addEventListener('storage', event => { if (event.key === key) select(current); });
  window.addEventListener('pageshow', event => { if (event.persisted) select(current); });
  return select;
}
