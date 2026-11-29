import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { LiveWikiApiError, LiveWikiClient } from './client.js';

/**
 * Static tool catalog. This object is the tools/list payload for every
 * caller. Do not add tenant names, slugs, counts, or anything loaded from
 * the LiveWiki API.
 */
const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const;

export const TOOLS: Tool[] = [
  {
    name: 'livewiki_search',
    title: 'Search the wiki',
    description:
      'Search pages in the LiveWiki workspace. Mode "semantic" finds pages by meaning. Mode "keyword" matches literal words and returns highlighted fragments. Results are ranked and capped by limit. Read-only. Pass wiki_slugs to search specific wikis; omit it to search every wiki the credential can read.',
    annotations: { ...READ_ONLY, title: 'Search the wiki' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          description: 'Text to search for in the workspace pages.',
        },
        mode: {
          type: 'string',
          enum: ['semantic', 'keyword'],
          default: 'semantic',
          description:
            'semantic matches by meaning (the default). keyword matches literal words and includes highlighted fragments.',
        },
        wiki_slugs: {
          type: 'array',
          items: {
            type: 'string',
            description: 'Wiki slug to include. Use livewiki_list_wikis to discover slugs.',
          },
          description:
            'Optional list of wiki slugs to search. Omit to search every wiki the credential can read.',
        },
        wiki_slug: {
          type: 'string',
          description:
            'Deprecated single wiki slug. Prefer wiki_slugs. If both are set, wiki_slugs is used.',
        },
        limit: {
          type: 'number',
          default: 10,
          minimum: 1,
          maximum: 50,
          description: 'Maximum number of pages to return. Defaults to 10. Values above 50 are capped at 50.',
        },
      },
      required: ['query'],
    },
  },
  {
    name: 'livewiki_ask',
    title: 'Ask the wiki',
    description:
      'Answer a natural-language question from the workspace pages and cite the source pages. Read-only. Pass wiki_slugs to draw from specific wikis; omit it to draw from every wiki the credential can read.',
    annotations: { ...READ_ONLY, title: 'Ask the wiki' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        question: {
          type: 'string',
          description: 'Question to answer from the workspace pages.',
        },
        wiki_slugs: {
          type: 'array',
          items: {
            type: 'string',
            description: 'Wiki slug to include. Use livewiki_list_wikis to discover slugs.',
          },
          description:
            'Optional list of wiki slugs to draw from. Omit to use every wiki the credential can read.',
        },
        wiki_slug: {
          type: 'string',
          description:
            'Deprecated single wiki slug. Prefer wiki_slugs. If both are set, wiki_slugs is used.',
        },
      },
      required: ['question'],
    },
  },
  {
    name: 'livewiki_list_wikis',
    title: 'List wikis',
    description:
      'List the wikis in the workspace the credential can read. Returns each wiki name and slug. Read-only. Takes no arguments.',
    annotations: { ...READ_ONLY, title: 'List wikis' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
      description: 'No arguments.',
    },
  },
  {
    name: 'livewiki_list_pages',
    title: 'List pages',
    description:
      'List the pages in one wiki. Returns each page title and slug. Read-only. Use livewiki_get_page to read a page body.',
    annotations: { ...READ_ONLY, title: 'List pages' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        wiki_slug: {
          type: 'string',
          description: 'Slug of the wiki whose pages should be listed.',
        },
      },
      required: ['wiki_slug'],
    },
  },
  {
    name: 'livewiki_get_page',
    title: 'Read a page',
    description:
      'Read the markdown body of one wiki page. Read-only. Use livewiki_search or livewiki_list_pages to choose the page first.',
    annotations: { ...READ_ONLY, title: 'Read a page' },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        wiki_slug: {
          type: 'string',
          description: 'Slug of the wiki that contains the page.',
        },
        page_slug: {
          type: 'string',
          description: 'Slug of the page to read.',
        },
      },
      required: ['wiki_slug', 'page_slug'],
    },
  },
];

deepFreeze(TOOLS);

export interface ToolTextResult {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
}

class ToolInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolInputError';
  }
}

const SLUG = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_QUERY = 2_000;

export function listTools(): Tool[] {
  return structuredClone(TOOLS);
}

export async function executeTool(
  client: LiveWikiClient,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolTextResult> {
  try {
    switch (name) {
      case 'livewiki_search':
        return await runSearch(client, args);
      case 'livewiki_ask':
        return await runAsk(client, args);
      case 'livewiki_list_wikis':
        return await runListWikis(client);
      case 'livewiki_list_pages':
        return await runListPages(client, args);
      case 'livewiki_get_page':
        return await runGetPage(client, args);
      default:
        return errorResult('Unknown tool.');
    }
  } catch (err) {
    if (err instanceof ToolInputError) return errorResult(err.message);
    throw err;
  }
}

async function runSearch(client: LiveWikiClient, args: Record<string, unknown>): Promise<ToolTextResult> {
  const query = requiredString(args.query, 'query');
  if (query.length > MAX_QUERY) throw new ToolInputError('query is too long.');
  const mode = args.mode === 'keyword' ? 'keyword' : 'semantic';
  const wikiSlugs = normalizeWikiSlugs(args);
  const limit = clampLimit(args.limit);
  const results =
    mode === 'semantic'
      ? await client.searchSemantic(query, wikiSlugs, limit)
      : await client.searchKeyword(query, wikiSlugs, limit);
  return { content: [{ type: 'text', text: formatResults(mode, results, wikiSlugs) }] };
}

async function runAsk(client: LiveWikiClient, args: Record<string, unknown>): Promise<ToolTextResult> {
  const question = requiredString(args.question, 'question');
  if (question.length > MAX_QUERY) throw new ToolInputError('question is too long.');
  const wikiSlugs = normalizeWikiSlugs(args);
  const res = await client.ask(question, wikiSlugs);
  const scope = wikiSlugs && wikiSlugs.length > 0 ? ` (scoped to: ${wikiSlugs.join(', ')})` : '';
  const body = [
    res.answer,
    '',
    `Sources${scope}:`,
    ...res.sources.map(
      (s, i) =>
        `  [${i + 1}] ${s.pageTitle}${s.sectionPath ? ' > ' + s.sectionPath : ''} (relevance ${(s.relevance * 100).toFixed(0)}%)`,
    ),
  ].join('\n');
  return { content: [{ type: 'text', text: body }] };
}

async function runListWikis(client: LiveWikiClient): Promise<ToolTextResult> {
  const wikis = await client.listWikis();
  const text =
    wikis
      .map((w) => `- ${w.name} (slug: ${w.slug})${w.description ? ` — ${w.description}` : ''}`)
      .join('\n') || '(no wikis)';
  return { content: [{ type: 'text', text }] };
}

async function runListPages(client: LiveWikiClient, args: Record<string, unknown>): Promise<ToolTextResult> {
  const wikiSlug = slugArg(args.wiki_slug, 'wiki_slug');
  const pages = await client.listPages(wikiSlug);
  const text =
    pages
      .map((p) => `- ${p.title} (${p.slug})${p.tags?.length ? ' [' + p.tags.join(', ') + ']' : ''}`)
      .join('\n') || '(no pages)';
  return { content: [{ type: 'text', text }] };
}

async function runGetPage(client: LiveWikiClient, args: Record<string, unknown>): Promise<ToolTextResult> {
  const wikiSlug = slugArg(args.wiki_slug, 'wiki_slug');
  const pageSlug = slugArg(args.page_slug, 'page_slug');
  const page = await client.getPage(wikiSlug, pageSlug);
  return { content: [{ type: 'text', text: `# ${page.title}\n\n${page.content}` }] };
}

export function normalizeWikiSlugs(args: Record<string, unknown>): string[] | undefined {
  if (Array.isArray(args.wiki_slugs)) {
    const cleaned = args.wiki_slugs.map((item) => slugArg(item, 'wiki_slugs'));
    if (cleaned.length > 0) return cleaned;
  }
  if (typeof args.wiki_slug === 'string' && args.wiki_slug.trim()) {
    return [slugArg(args.wiki_slug, 'wiki_slug')];
  }
  return undefined;
}

export function isSlug(value: string): boolean {
  return SLUG.test(value);
}

function slugArg(value: unknown, label: string): string {
  if (typeof value !== 'string') throw new ToolInputError(`Invalid ${label}.`);
  const trimmed = value.trim();
  if (!SLUG.test(trimmed)) throw new ToolInputError(`Invalid ${label}.`);
  return trimmed;
}

function requiredString(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new ToolInputError(`${label} is required.`);
  }
  return value;
}

function clampLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return 10;
  return Math.min(50, Math.max(1, Math.floor(value)));
}

function errorResult(text: string): ToolTextResult {
  return { content: [{ type: 'text', text }], isError: true };
}

function formatResults(
  mode: 'semantic' | 'keyword',
  results:
    | Awaited<ReturnType<LiveWikiClient['searchSemantic']>>
    | Awaited<ReturnType<LiveWikiClient['searchKeyword']>>,
  scope?: string[],
): string {
  const header = scope && scope.length > 0 ? `(scoped to: ${scope.join(', ')})\n\n` : '';
  if (results.length === 0) return `${header}(no results)`;
  if (mode === 'semantic') {
    return (
      header +
      (results as Awaited<ReturnType<LiveWikiClient['searchSemantic']>>)
        .map((r, i) => {
          const score = (r.relevance * 100).toFixed(0);
          const section = r.sectionPath ? ` > ${r.sectionPath}` : '';
          return `[${i + 1}] (${score}%) ${r.title}${section} (slug: ${r.slug})\n    ${r.excerpt.replace(/\s+/g, ' ').slice(0, 240)}`;
        })
        .join('\n\n')
    );
  }
  return (
    header +
    (results as Awaited<ReturnType<LiveWikiClient['searchKeyword']>>)
      .map((r, i) => {
        const excerpt = r.headline.replace(/<\/?mark>/g, '**');
        return `[${i + 1}] (rank ${r.rank.toFixed(3)}) ${r.title} (slug: ${r.slug})\n    ${excerpt.replace(/\s+/g, ' ').slice(0, 260)}`;
      })
      .join('\n\n')
  );
}

function deepFreeze(value: unknown): void {
  if (!value || typeof value !== 'object' || Object.isFrozen(value)) return;
  Object.freeze(value);
  for (const child of Object.values(value)) deepFreeze(child);
}
