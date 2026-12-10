'use strict';

const defaultDirectoryOrigin = 'http://127.0.0.1:4396';
const formType = 'application/x-www-form-urlencoded';
const bodyLimit = 4096;
const viewHeader = 'X-TAGTOG-Directory-View';
const viewVersion = 'content-v1';
const nameAction = /^\/directory\/companies\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\/name$/;
const decisionAction = /^\/directory\/review\/crm-\d{1,20}-pms-\d{1,20}\/decision$/;

const isDirectoryPage = pathname => ['/directory', '/directory/', '/directory/review', '/directory/new'].includes(pathname);
const isDirectoryAction = pathname => pathname === '/directory/companies/new' || nameAction.test(pathname) || decisionAction.test(pathname);

function composeDirectoryPage(template, content) {
  const body = '<body class="workspace-page" data-session-state="loading">';
  const styles = '<!-- directory-styles -->';
  const view = '<!-- directory-view -->';
  if (![body, styles, view].every(marker => template.includes(marker))) {
    throw new Error('Directory slots are missing from the workspace template');
  }
  return template
    .replace(/<title>[^<]*<\/title>/, '<title>Direktori Perusahaan · TAGTOG</title>')
    .replace(body, '<body class="workspace-page" data-session-state="loading" data-workspace-view="directory">')
    .replace(styles, '<link rel="stylesheet" href="/assets/company-directory.css">')
    .replace(view, () => content);
}

function createDirectoryBridge({pilot, portalOrigin, fetch, HttpError}) {
  if (pilot === undefined) return null;
  const portalUrl = new URL(portalOrigin);
  const directoryOrigin = new URL(pilot?.origin ?? defaultDirectoryOrigin);
  const allowedPortal = pilot?.live === true
    ? portalUrl.origin === 'https://portal.tagtog.id' && pilot.companyId === 1
    : portalUrl.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(portalUrl.hostname);
  if (
    !allowedPortal ||
    directoryOrigin.protocol !== 'http:' || directoryOrigin.hostname !== '127.0.0.1' ||
    !directoryOrigin.port || directoryOrigin.href !== directoryOrigin.origin + '/' ||
    portalUrl.origin === directoryOrigin.origin || !pilot || !Number.isSafeInteger(pilot.companyId) || pilot.companyId < 1 ||
    typeof pilot.key !== 'string' || !/^[0-9a-f]{64}$/.test(pilot.key)
  ) {
    throw new Error('Invalid Directory bridge configuration');
  }

  async function readForm(request) {
    const site = request.headers['sec-fetch-site'];
    if (request.headers.origin !== portalOrigin || (site !== undefined && site !== 'same-origin')) {
      throw new HttpError(403, 'Kirim perubahan dari halaman Direktori TAGTOG.');
    }
    const mime = String(request.headers['content-type'] || '').split(';', 1)[0].trim().toLowerCase();
    if (mime !== formType) throw new HttpError(415, 'Format formulir Direktori tidak didukung.');
    if (Number(request.headers['content-length']) > bodyLimit) {
      throw new HttpError(413, 'Formulir Direktori terlalu panjang.');
    }
    const chunks = [];
    let bytes = 0;
    for await (const chunk of request) {
      bytes += chunk.length;
      if (bytes > bodyLimit) throw new HttpError(413, 'Formulir Direktori terlalu panjang.');
      chunks.push(chunk);
    }
    return Buffer.concat(chunks);
  }

  function isDirectoryLocation(location) {
    if (!location?.startsWith('/directory') || /[\\\r\n]/.test(location)) return false;
    const url = new URL(location, portalOrigin);
    if (!isDirectoryPage(url.pathname)) return false;
    return !url.hash || (url.pathname !== '/directory/review' && /^#company-[0-9a-f-]{36}$/.test(url.hash));
  }

  async function forward(request, res, url, renderPage) {
    const headers = {
      'X-TAGTOG-Directory-Bridge': pilot.key,
      [viewHeader]: viewVersion
    };
    let body;
    if (request.method === 'POST') {
      body = await readForm(request);
      headers['Content-Type'] = formType;
      headers.Origin = portalOrigin;
    }

    const unavailable = () => new HttpError(502, 'Direktori Perusahaan sedang tidak tersedia.');
    let response;
    try {
      response = await fetch(directoryOrigin.origin + url.pathname + url.search, {
        method: request.method, headers, body, redirect: 'manual', signal: AbortSignal.timeout(5000)
      });
    } catch {
      throw unavailable();
    }

    const output = {'Cache-Control': 'no-store'};
    if (response.status === 303) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (!isDirectoryLocation(location)) throw unavailable();
      res.writeHead(303, {...output, Location: location});
      res.end();
      return;
    }

    const contentType = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    const html = contentType === 'text/html';
    const jsonError = response.status >= 400 && contentType === 'application/json';
    if (response.status >= 500 || (response.status >= 300 && response.status < 400) ||
        (!jsonError && (!html || response.headers.get(viewHeader) !== viewVersion))) {
      await response.body?.cancel();
      throw unavailable();
    }
    let content;
    try {
      content = await response.text();
    } catch {
      throw unavailable();
    }
    if (html) {
      const fragment = content.trim();
      if (!fragment.startsWith('<div class="company-directory-view" lang="id">') || !fragment.endsWith('</div>')) {
        throw unavailable();
      }
      return renderPage(fragment, response.status);
    }
    res.writeHead(response.status, {...output, 'Content-Type': 'application/json; charset=utf-8'});
    res.end(content);
  }

  return {companyId: pilot.companyId, forward};
}

module.exports = {composeDirectoryPage, createDirectoryBridge, isDirectoryPage, isDirectoryAction};
