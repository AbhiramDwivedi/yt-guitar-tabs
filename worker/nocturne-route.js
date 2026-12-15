export function nocturneRedirect(url, method) {
  if (method !== 'GET' && method !== 'HEAD') return;
  const canonical = '/nocturne/';
  if (url.pathname === '/' && url.searchParams.get('view') === 'nocturne' && entryDirectory(url, method) === canonical) {
    const params = new URLSearchParams(url.search);
    params.delete('view');
    return canonical + (params.size ? '?' + params : '');
  }
  if (url.pathname !== canonical && /^\/(?:%5c)?nocturne\/?$/i.test(url.pathname)) {
    return canonical + url.search;
  }
}

// Serve the player at the requested URL. Only checkout and private jobs
// need the transcription workspace, including their OpenRouter callbacks.
export function entryDirectory(url, method) {
  if (!['GET', 'HEAD'].includes(method)) return;
  if (['/nocturne/', '/nocturne/index.html'].includes(url.pathname)) return '/nocturne/';
  if (!['/', '/index.html'].includes(url.pathname)) return;
  const params = url.searchParams;
  return params.has('job') || params.get('add') === '1' ? '/' : '/nocturne/';
}
