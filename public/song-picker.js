export function mountPicker(trigger, list, entries, choose, currentType, onOpen, heightFraction = 0.65) {
  const group = list.parentElement;
  const buttons = new Map();
  let current;

  function setCurrent(value) {
    if (current === value) return;
    buttons.get(current)?.removeAttribute('aria-current');
    buttons.get(value)?.setAttribute('aria-current', currentType);
    current = value;
  }

  function populate() {
    const focused = [...buttons].find(([,button]) => button === document.activeElement)?.[0];
    buttons.clear();
    list.replaceChildren(...entries().map(entry => {
      const row = document.createElement('li');
      if (entry.divider) row.className = 'picker-divider';
      if (!entry.value) {
        const text = document.createElement('small');
        text.textContent = entry.title;
        row.classList.add('picker-caption');
        row.append(text);
        return row;
      }
      const button = document.createElement('button');
      button.type = 'button';
      if (entry.glow) button.dataset.glow = entry.glow;
      if (entry.poster) {
        const image = document.createElement('img');
        image.alt = '';
        image.loading = 'lazy';
        image.src = entry.poster;
        button.append(image);
      }
      button.append(entry.title);
      if (entry.value === current) button.setAttribute('aria-current', currentType);
      if (entry.detail) {
        const detail = document.createElement('small');
        detail.textContent = entry.detail;
        button.append(detail);
      }
      button.addEventListener('click', () => {
        setOpen(false);
        trigger.focus({preventScroll:true});
        choose(entry.value, current);
      });
      row.append(button);
      buttons.set(entry.value, button);
      return row;
    }));
    if (focused) buttons.get(focused)?.focus({preventScroll:true});
  }

  function setOpen(open) {
    const wasClosed = list.hidden;
    list.hidden = !open;
    trigger.setAttribute('aria-expanded', String(open));
    if (!open) return;
    if (wasClosed) onOpen?.();
    list.classList.remove('opens-above');
    list.style.removeProperty('max-height');
    const below = innerHeight - list.getBoundingClientRect().top - 8;
    const stickyNav = trigger.closest('.song-nav') ? 0 : document.querySelector('.song-nav').getBoundingClientRect().bottom;
    const above = trigger.getBoundingClientRect().top - Math.max(0, stickyNav) - 8;
    if (list.scrollHeight > below && above > below) list.classList.add('opens-above');
    list.style.maxHeight = Math.min(innerHeight * heightFraction, Math.max(48, list.classList.contains('opens-above') ? above : below)) + 'px';
  }

  populate();
  trigger.addEventListener('click', () => {
    trigger.focus({preventScroll:true});
    if (list.hidden) populate();
    setOpen(list.hidden);
  });
  group.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !list.hidden) {
      event.preventDefault();
      setOpen(false);
      trigger.focus();
      return;
    }
    if (event.target !== trigger && !list.contains(event.target)) return;
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    if (list.hidden && (event.key === 'Home' || event.key === 'End')) return;
    if (list.hidden) populate();
    const options = [...buttons.values()];
    if (!options.length) return;
    const index = options.indexOf(event.target);
    let next;
    switch (event.key) {
      case 'ArrowDown': next = (index + 1) % options.length; break;
      case 'ArrowUp': next = index <= 0 ? options.length - 1 : index - 1; break;
      case 'Home': next = 0; break;
      case 'End': next = options.length - 1; break;
    }
    event.preventDefault();
    setOpen(true);
    options[next].focus();
  });
  for (const type of ['pointerdown', 'focusin']) {
    document.addEventListener(type, event => {
      if (event.target !== trigger && !trigger.contains(event.target) && !list.contains(event.target)) setOpen(false);
    });
  }
  window.addEventListener('pageshow', event => { if (event.persisted) setOpen(false); });
  return {setCurrent, close:() => setOpen(false), open:() => setOpen(true), refresh:() => { if (!list.hidden) { populate(); setOpen(true); } }};
}

function libraryDetail(job) {
  if (job.status === 'queued') return 'Queued';
  if (job.status === 'processing') return 'Transcribing…';
  const length = job.mode === 'full' ? 'Full track' : '15-second preview';
  if (job.primaryReviewEnabled === false) return length + ' · Audio only';
  if (job.reviewEngine !== 'astra') return length;
  const {reviewed, total} = job.reviewCoverage ?? {};
  if (Number.isSafeInteger(total) && total > 0 && Number.isSafeInteger(reviewed) && reviewed >= 0 && reviewed <= total) {
    if (reviewed === total) return length + ' · Astra reviewed';
    if (reviewed === 0) return length + ' · Audio draft';
    return length + ' · ' + reviewed + ' of ' + total + ' Astra passes';
  }
  return job.retryable ? length + ' · Review paused' : length;
}

export async function libraryEntries() {
  const response = await fetch('/api/library', {cache:'no-store'});
  if (!response.ok) throw new Error('Library unavailable');
  const {scope, jobs} = await response.json();
  const visible = scope === 'signed-out' ? [] : jobs.filter(job => ['queued','processing','ready'].includes(job.status));
  return visible.length ? [
    {title:scope === 'account' ? 'Your tabs' : 'Saved for this session', divider:true},
    ...visible.map(job => ({value:'/?job=' + encodeURIComponent(job.id), title:job.title || 'Your transcription',
      detail:libraryDetail(job)}))
  ] : [];
}

export function mountSongPicker(songs, navigate) {
  let section = [];
  let read = 0;
  async function refresh() {
    const turn = ++read;
    try {
      const entries = await libraryEntries();
      if (turn !== read) return;
      section = entries;
    } catch {
      // Keep the last available list. Reopening the picker fetches it again.
      return;
    }
    picker.refresh();
  }

  const picker = mountPicker(document.getElementById('song'), document.getElementById('song-list'), () => [
    ...songs.map(song => ({value:'/?song=' + song.id, title:song.title, detail:song.artist})),
    ...section,
    {value:'/?add=1', title:'Transcribe your own', divider:true},
  ], (value, current) => {
    if (value !== current) navigate(value);
  }, 'page', refresh);
  // Populate the initial menu without delaying the public song or player.
  refresh();
  document.addEventListener('library-job-ready', refresh);
  document.addEventListener('library-sign-out', () => { section = []; refresh(); });
  return {
    select(href) { picker.setCurrent(href); picker.close(); },
    open() { picker.open(); }
  };
}
