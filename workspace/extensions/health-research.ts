import { defineExtension, defineTool } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';

/**
 * Constrained health reference research tools.
 *
 * Only HTTPS URLs whose hostname is (or is a subdomain of) an allowlisted
 * knowledge base may be fetched. Defaults: NHS, CDC, Wikipedia. Override with
 * HEALTH_RESEARCH_DOMAINS="nhs.uk,cdc.gov,wikipedia.org".
 *
 * These tools are read-only and replay-safe. They are intentionally separate
 * from health-subagents.ts so specialist child conversations (which remove the
 * health-subagents extension to prevent recursion) keep their research tools.
 */

const DEFAULT_DOMAINS = ['nhs.uk', 'cdc.gov', 'wikipedia.org'];
const ALLOWED_DOMAINS = (process.env.HEALTH_RESEARCH_DOMAINS || DEFAULT_DOMAINS.join(','))
  .split(',')
  .map((domain) => domain.trim().toLowerCase().replace(/^\.+|\.+$/g, ''))
  .filter(Boolean);

const USER_AGENT = 'personal-health-agent-research/1.0 (local constrained research tool)';
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_FETCH_BYTES = 1_000_000;
const DEFAULT_QUERY_LIMIT = 4;
const MAX_QUERY_LIMIT = 8;
const DEFAULT_MAX_CHARS = 8_000;
const MAX_MAX_CHARS = 20_000;

type SourceKey = 'all' | 'nhs' | 'cdc' | 'wikipedia';
type SearchResult = { source: string; title: string; url: string; snippet: string };
type ProviderStatus = { source: string; status: 'ok' | 'error'; count?: number; error?: string };

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/, '');
}

function isAllowedHost(hostname: string): boolean {
  const host = normalizeHost(hostname);
  if (!host || host.includes('..')) return false;
  return ALLOWED_DOMAINS.some((domain) => host === domain || host.endsWith(`.${domain}`));
}

function isAllowedUrl(url: URL): boolean {
  if (url.protocol !== 'https:') return false;
  if (url.username || url.password) return false;
  if (url.port && url.port !== '443') return false;
  // Reject IP-literal hosts outright; the allowlist is domain-based.
  if (/^\[?[0-9a-f:.]+\]?$/i.test(url.hostname)) return false;
  return isAllowedHost(url.hostname);
}

function sourceForHost(hostname: string): string {
  const host = normalizeHost(hostname);
  if (host === 'nhs.uk' || host.endsWith('.nhs.uk')) return 'NHS';
  if (host === 'cdc.gov' || host.endsWith('.cdc.gov')) return 'CDC';
  if (host === 'wikipedia.org' || host.endsWith('.wikipedia.org')) return 'Wikipedia';
  return host;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_m, hex: string) => {
      try {
        return String.fromCodePoint(parseInt(hex, 16));
      } catch {
        return ' ';
      }
    })
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      try {
        return String.fromCodePoint(Number(dec));
      } catch {
        return ' ';
      }
    })
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'");
}

function stripHtml(text: string): string {
  return decodeEntities(
    text
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
  )
    .replace(/\s+/g, ' ')
    .trim();
}

function htmlToText(html: string): string {
  let body = html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ');
  const main = body.match(/<main[\s\S]*?<\/main>/i) || body.match(/<article[\s\S]*?<\/article>/i);
  if (main) body = main[0];
  body = body
    .replace(/<\/?(h[1-6]|p|div|section|article|main|li|ul|ol|tr|td|th|br|blockquote)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');
  return decodeEntities(body)
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function extractTitle(html: string): string {
  const match =
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i) ||
    html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  return match ? stripHtml(match[1]) : '';
}

async function readLimitedText(response: Response, maxBytes: number): Promise<string> {
  const length = Number(response.headers.get('content-length') || '0');
  if (length > maxBytes) {
    // Do not download unbounded responses.
    try {
      await response.body?.cancel();
    } catch {
      // Ignore cancel errors.
    }
    throw new Error(`Response too large (${length} bytes; limit ${maxBytes}).`);
  }
  const reader = response.body?.getReader();
  if (!reader) return '';
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      const remaining = value.byteLength - (total - maxBytes);
      if (remaining > 0) chunks.push(value.subarray(0, remaining));
      try {
        await reader.cancel();
      } catch {
        // Ignore cancel errors.
      }
      break;
    }
    chunks.push(value);
  }
  return new TextDecoder('utf-8').decode(Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))));
}

async function fetchAllowed(urlString: string): Promise<{
  finalUrl: string;
  contentType: string;
  text: string;
}> {
  let current = new URL(urlString);
  if (!isAllowedUrl(current)) {
    throw new Error(
      `Blocked URL ${current.href}: only allowlisted HTTPS sources are permitted (${ALLOWED_DOMAINS.join(', ')}).`
    );
  }

  for (let hop = 0; hop <= 5; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    const timeoutError = () =>
      new Error(`Request to ${current.href} timed out after ${REQUEST_TIMEOUT_MS}ms.`);
    try {
      let response: Response;
      try {
        response = await fetch(current, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            'user-agent': USER_AGENT,
            accept: 'text/html,application/json,text/plain;q=0.9,*/*;q=0.5',
            'accept-language': 'en-GB,en;q=0.9'
          }
        });
      } catch (error) {
        if (controller.signal.aborted) throw timeoutError();
        throw error;
      }

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) throw new Error(`Redirect from ${current.href} had no Location header.`);
        try {
          await response.body?.cancel();
        } catch {
          // Ignore cancel errors.
        }
        const next = new URL(location, current);
        if (!isAllowedUrl(next)) {
          throw new Error(`Blocked redirect to disallowed URL: ${next.href}`);
        }
        current = next;
        continue;
      }

      if (!response.ok) {
        try {
          await response.body?.cancel();
        } catch {
          // Ignore cancel errors.
        }
        throw new Error(`HTTP ${response.status} from ${current.href}`);
      }
      const contentType = response.headers.get('content-type') || '';
      let text: string;
      try {
        // Keep the abort timer active through the body read, not just response headers.
        text = await readLimitedText(response, MAX_FETCH_BYTES);
      } catch (error) {
        if (controller.signal.aborted) throw timeoutError();
        throw error;
      }
      return { finalUrl: current.href, contentType, text };
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error('Too many redirects while fetching allowlisted source.');
}

async function fetchJson(urlString: string): Promise<unknown> {
  const { text } = await fetchAllowed(urlString);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`Expected JSON from ${urlString}.`);
  }
}

async function searchWikipedia(query: string, limit: number): Promise<SearchResult[]> {
  const url = new URL('https://en.wikipedia.org/w/api.php');
  url.searchParams.set('action', 'query');
  url.searchParams.set('list', 'search');
  url.searchParams.set('srsearch', query);
  url.searchParams.set('srlimit', String(limit));
  url.searchParams.set('format', 'json');
  url.searchParams.set('utf8', '1');
  const data = (await fetchJson(url.href)) as {
    query?: { search?: Array<{ title?: string; snippet?: string }> };
  };
  const rows = data.query?.search ?? [];
  return rows
    .filter((row) => typeof row.title === 'string' && row.title.trim())
    .slice(0, limit)
    .map((row) => ({
      source: 'Wikipedia',
      title: row.title!.trim(),
      url: `https://en.wikipedia.org/wiki/${encodeURIComponent(row.title!.trim().replace(/ /g, '_'))}`,
      snippet: stripHtml(row.snippet ?? '')
    }));
}

function decodeNhsHref(rawHref: string): string | undefined {
  try {
    const href = new URL(decodeEntities(rawHref), 'https://www.nhs.uk');
    const target = href.searchParams.get('url');
    const resolved = target ? new URL(target, 'https://www.nhs.uk') : href;
    return isAllowedUrl(resolved) ? resolved.href : undefined;
  } catch {
    return undefined;
  }
}

async function searchNhs(query: string, limit: number): Promise<SearchResult[]> {
  const url = `https://www.nhs.uk/search/?q=${encodeURIComponent(query)}`;
  const { text } = await fetchAllowed(url);
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  const itemPattern =
    /<a[^>]*class="[^"]*app-search-results-item[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>[\s\S]*?<p[^>]*>([\s\S]*?)<\/p>/gi;
  let match: RegExpExecArray | null;
  while ((match = itemPattern.exec(text)) && results.length < limit) {
    const resolved = decodeNhsHref(match[1]);
    const title = stripHtml(match[2]);
    if (!resolved || !title || seen.has(resolved)) continue;
    seen.add(resolved);
    results.push({
      source: 'NHS',
      title,
      url: resolved,
      snippet: stripHtml(match[3])
    });
  }
  return results;
}

async function searchCdc(query: string, limit: number): Promise<SearchResult[]> {
  // CDC's search page is client-rendered; when its payload is server-rendered
  // we parse result links, otherwise the caller gets an honest provider warning
  // and can use fetch_health_source with a direct allowlisted cdc.gov URL.
  const url = `https://search.cdc.gov/search/?query=${encodeURIComponent(query)}`;
  const { text } = await fetchAllowed(url);
  const results: SearchResult[] = [];
  const seen = new Set<string>();
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length >= 3);
  const linkPattern = /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let match: RegExpExecArray | null;
  while ((match = linkPattern.exec(text)) && results.length < limit) {
    const rawHref = decodeEntities(match[1]);
    if (!rawHref || rawHref.startsWith('#') || rawHref.startsWith('mailto:') || rawHref.startsWith('tel:')) {
      continue;
    }
    let resolved: URL;
    try {
      resolved = new URL(rawHref, 'https://search.cdc.gov');
    } catch {
      continue;
    }
    if (!isAllowedUrl(resolved)) continue;
    if (resolved.hostname !== 'www.cdc.gov' && resolved.hostname !== 'cdc.gov') continue;
    if (/\/(TemplatePackage|JScript|Other|other|about|media|foia|budget|cdc-info|policies)\b/i.test(resolved.pathname)) {
      continue;
    }
    const title = stripHtml(match[2]);
    if (!title || seen.has(resolved.href)) continue;
    const haystack = `${title} ${resolved.pathname}`.toLowerCase();
    if (terms.length && !terms.some((term) => haystack.includes(term))) continue;
    seen.add(resolved.href);
    results.push({
      source: 'CDC',
      title,
      url: resolved.href,
      snippet: ''
    });
  }
  return results;
}

async function fetchWikipediaExtract(url: URL): Promise<{ title: string; text: string } | undefined> {
  const match = url.pathname.match(/^\/wiki\/(.+)$/);
  if (!match) return undefined;
  let title: string;
  try {
    title = decodeURIComponent(match[1]).replace(/_/g, ' ');
  } catch {
    return undefined;
  }
  const api = new URL(`https://${url.hostname}/w/api.php`);
  api.searchParams.set('action', 'query');
  api.searchParams.set('prop', 'extracts');
  api.searchParams.set('explaintext', '1');
  api.searchParams.set('redirects', '1');
  api.searchParams.set('titles', title);
  api.searchParams.set('format', 'json');
  const data = (await fetchJson(api.href)) as {
    query?: { pages?: Record<string, { title?: string; extract?: string }> };
  };
  const pages = Object.values(data.query?.pages ?? {});
  const page = pages.find((item) => typeof item.extract === 'string' && item.extract.trim());
  if (!page) return undefined;
  return { title: page.title ?? title, text: page.extract!.trim() };
}

function normalizeSource(value: string | undefined): SourceKey {
  const source = (value ?? 'all').trim().toLowerCase();
  if (source === '' || source === 'all') return 'all';
  if (source === 'nhs' || source === 'nhs.uk') return 'nhs';
  if (source === 'cdc' || source === 'cdc.gov') return 'cdc';
  if (source === 'wikipedia' || source === 'wiki' || source === 'wikipedia.org') return 'wikipedia';
  throw new Error(`Unknown source "${value}". Use "all", "nhs", "cdc", or "wikipedia".`);
}

const search_health_sources = defineTool({
  name: 'search_health_sources',
  description:
    'Search only allowlisted public health knowledge bases (default: NHS nhs.uk, CDC cdc.gov, Wikipedia wikipedia.org) for general health information. Use general topic keywords only — never include personal or synthetic health data, identifiers, or measurements in the query. Returns titles, URLs, and snippets for citation; use fetch_health_source to read a result.',
  parameters: obj({
    query: str({
      description:
        'General health topic/keywords only (e.g. "adult sleep hygiene", "insomnia red flags"). Never include personal health data, names, dates, or measurements.'
    }),
    source: opt(
      str({
        description:
          'Optional source filter: "all" (default), "nhs", "cdc", or "wikipedia".'
      })
    ),
    limit: opt(
      num({
        description: `Maximum results per source (default ${DEFAULT_QUERY_LIMIT}, max ${MAX_QUERY_LIMIT}).`
      })
    )
  }),
  // Read-only external GET against an allowlist: safe to rerun after a crash.
  replay: 'safe',
  async execute(args) {
    const rawArgs = args as { query?: string; source?: string; limit?: number };
    const query = rawArgs.query?.trim() ?? '';
    if (!query) throw new Error('Search query must not be empty.');
    if (query.length > 300) throw new Error('Search query is too long (max 300 characters).');
    const source = normalizeSource(rawArgs.source);
    const limit = Math.min(
      Math.max(Math.trunc(Number(rawArgs.limit ?? DEFAULT_QUERY_LIMIT)) || DEFAULT_QUERY_LIMIT, 1),
      MAX_QUERY_LIMIT
    );

    const selected: string[] =
      source === 'all'
        ? ['nhs', 'cdc', 'wikipedia']
        : [source];
    const results: SearchResult[] = [];
    const providerStatus: ProviderStatus[] = [];

    const outcomes = await Promise.all(
      selected.map(async (provider) => {
        try {
          let rows: SearchResult[] = [];
          if (provider === 'nhs') rows = await searchNhs(query, limit);
          else if (provider === 'cdc') rows = await searchCdc(query, limit);
          else rows = await searchWikipedia(query, limit);
          return { provider, rows, error: undefined as string | undefined };
        } catch (error) {
          return {
            provider,
            rows: [] as SearchResult[],
            error: error instanceof Error ? error.message : String(error)
          };
        }
      })
    );
    // Assemble in selection order so result/status ordering stays deterministic.
    for (const outcome of outcomes) {
      if (outcome.error !== undefined) {
        providerStatus.push({
          source: outcome.provider,
          status: 'error',
          error: outcome.error
        });
      } else {
        results.push(...outcome.rows);
        providerStatus.push({ source: outcome.provider, status: 'ok', count: outcome.rows.length });
      }
    }

    const retrievedAt = new Date().toISOString();
    if (!results.length) {
      const failures = providerStatus
        .filter((status) => status.status === 'error')
        .map((status) => `${status.source}: ${status.error}`)
        .join('; ');
      return {
        output: [
          {
            type: 'text',
            text:
              `No results returned for "${query}" from allowlisted sources (${ALLOWED_DOMAINS.join(', ')}).` +
              (failures ? ` Provider errors: ${failures}` : ' Try broader keywords or fetch a known allowlisted URL directly.') +
              '\nDo not fabricate a source or URL.'
          }
        ],
        details: {
          tool: 'search_health_sources',
          query,
          retrievedAt,
          allowedDomains: ALLOWED_DOMAINS,
          providers: providerStatus,
          results: []
        }
      };
    }

    const lines = [
      `Allowlisted health sources (${ALLOWED_DOMAINS.join(', ')}) — retrieved ${retrievedAt}`,
      ...results.map(
        (result) =>
          `- [${result.source}] ${result.title}\n  ${result.url}${result.snippet ? `\n  ${result.snippet}` : ''}`
      )
    ];
    const failed = providerStatus.filter((status) => status.status === 'error');
    if (failed.length) {
      lines.push(
        '',
        'Provider notes: ' +
          failed.map((status) => `${status.source} unavailable (${status.error})`).join('; ')
      );
    }
    lines.push(
      '',
      'Cite the exact title and URL you use. For medical/safety guidance prefer NHS or CDC over Wikipedia. Never fabricate citations.'
    );

    return {
      output: [{ type: 'text', text: lines.join('\n') }],
      details: {
        tool: 'search_health_sources',
        query,
        source,
        retrievedAt,
        allowedDomains: ALLOWED_DOMAINS,
        providers: providerStatus,
        results: results.map((result) => ({ source: result.source, title: result.title, url: result.url }))
      }
    };
  }
});

const fetch_health_source = defineTool({
  name: 'fetch_health_source',
  description:
    'Fetch and extract readable text from one allowlisted HTTPS health reference URL (default allowlist: nhs.uk, cdc.gov, wikipedia.org). Rejects any other host, non-HTTPS URL, and disallowed redirects. Use after search_health_sources; cite the title and URL.',
  parameters: obj({
    url: str({
      description:
        'HTTPS URL on an allowlisted knowledge base (for example https://www.nhs.uk/conditions/insomnia/ or https://www.cdc.gov/...).'
    }),
    max_chars: opt(
      num({
        description: `Maximum extracted characters to return (default ${DEFAULT_MAX_CHARS}, max ${MAX_MAX_CHARS}).`
      })
    )
  }),
  replay: 'safe',
  async execute(args) {
    const rawArgs = args as { url?: string; max_chars?: number };
    const rawUrl = rawArgs.url?.trim() ?? '';
    if (!rawUrl) throw new Error('URL is required.');
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error('Invalid URL.');
    }
    if (!isAllowedUrl(parsed)) {
      throw new Error(
        `Blocked source "${parsed.href}". Only allowlisted HTTPS knowledge bases are permitted: ${ALLOWED_DOMAINS.join(', ')}.`
      );
    }
    const maxChars = Math.min(
      Math.max(Math.trunc(Number(rawArgs.max_chars ?? DEFAULT_MAX_CHARS)) || DEFAULT_MAX_CHARS, 500),
      MAX_MAX_CHARS
    );
    const retrievedAt = new Date().toISOString();
    const source = sourceForHost(parsed.hostname);

    let title = '';
    let finalUrl = parsed.href;
    let content = '';

    if (source === 'Wikipedia') {
      try {
        const extract = await fetchWikipediaExtract(parsed);
        if (extract) {
          title = extract.title;
          content = extract.text;
          finalUrl = `https://${parsed.hostname}/wiki/${encodeURIComponent(extract.title.replace(/ /g, '_'))}`;
        }
      } catch {
        // Fall back to fetching the article HTML below.
      }
    }

    if (!content) {
      const fetched = await fetchAllowed(parsed.href);
      finalUrl = fetched.finalUrl;
      if (fetched.contentType.toLowerCase().includes('json')) {
        content = fetched.text;
        title = parsed.pathname;
      } else {
        title = extractTitle(fetched.text) || parsed.pathname;
        content = htmlToText(fetched.text);
      }
    }

    if (!content.trim()) {
      throw new Error(`No readable text extracted from ${finalUrl}.`);
    }
    const truncated = content.length > maxChars;
    const excerpt = content.slice(0, maxChars).trim();

    return {
      output: [
        {
          type: 'text',
          text: [
            `Source: ${source}`,
            `Title: ${title || '(untitled)'}`,
            `URL: ${finalUrl}`,
            `Retrieved: ${retrievedAt}${truncated ? ` (truncated to ${maxChars} chars)` : ''}`,
            '',
            excerpt
          ].join('\n')
        }
      ],
      details: {
        tool: 'fetch_health_source',
        source,
        title,
        url: parsed.href,
        finalUrl,
        retrievedAt,
        chars: excerpt.length,
        truncated,
        allowedDomains: ALLOWED_DOMAINS
      }
    };
  }
});

export default defineExtension({
  name: 'health-research',
  tools: [search_health_sources, fetch_health_source]
});
