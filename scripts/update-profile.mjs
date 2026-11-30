#!/usr/bin/env node
/**
 * Regenerates the automatically maintained sections of README.md.
 *
 * Sections are delimited by HTML comment markers:
 *   <!-- AUTO:<name>:start --> ... <!-- AUTO:<name>:end -->
 * Everything outside the markers is left untouched.
 *
 * - projects:      public repositories listed in profile.config.json (allowlist only)
 * - contributions: recent merged pull requests to public repositories
 *
 * Behaviour:
 * - If a section's API calls fail, its previous content is kept as is.
 * - If a section has nothing to show, it is rendered empty (hidden).
 * - README.md is written only when its content actually changes.
 * - Logs contain counts and HTTP status codes only, never tokens or repository names.
 *
 * Usage:
 *   GITHUB_TOKEN=... node scripts/update-profile.mjs [--dry-run]
 * The token is optional when running locally (unauthenticated requests have lower rate limits).
 */

import { readFile, writeFile, appendFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.github.com';
const TOKEN = process.env.GITHUB_TOKEN ?? '';
const DRY_RUN = process.argv.includes('--dry-run');

const MAX_RETRIES = 2;
const MAX_RATE_LIMIT_WAIT_MS = 60_000;
const REQUEST_TIMEOUT_MS = 15_000;
const SEARCH_PAGE_SIZE = 100;
const SEARCH_MAX_PAGES = 3;
const DESCRIPTION_MAX = 120;

const REPO_NAME = /^[A-Za-z0-9_.-]+$/;
const FULL_NAME = /^[A-Za-z0-9-]+\/[A-Za-z0-9_.-]+$/;

/* ----------------------------------------------------------------------------
 * Logging (GitHub Actions annotations when available)
 * ------------------------------------------------------------------------- */

const log = (msg) => console.log(msg);
const warn = (msg) =>
  console.log(process.env.GITHUB_ACTIONS ? `::warning::${msg}` : `warning: ${msg}`);

/* ----------------------------------------------------------------------------
 * GitHub API client
 * ------------------------------------------------------------------------- */

class ApiError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function rateLimitWait(res) {
  const retryAfter = Number(res.headers.get('retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) return retryAfter * 1000;

  if (res.headers.get('x-ratelimit-remaining') === '0') {
    const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000;
    if (Number.isFinite(reset)) return Math.max(reset - Date.now(), 0) + 1000;
  }
  return null;
}

/**
 * GET a GitHub API path. Returns parsed JSON, or null for 404.
 * Retries transient failures and short rate-limit windows; throws ApiError otherwise.
 */
async function gh(pathname, attempt = 0) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'profile-readme-updater',
  };
  if (TOKEN) headers.Authorization = `Bearer ${TOKEN}`;

  let res;
  try {
    res = await fetch(`${API}${pathname}`, {
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    if (attempt < MAX_RETRIES) {
      await sleep(1000 * 2 ** attempt);
      return gh(pathname, attempt + 1);
    }
    throw new ApiError(`network error (${error.name})`, 0);
  }

  if (res.status === 404) return null;

  if (res.status === 403 || res.status === 429) {
    const wait = rateLimitWait(res);
    if (wait !== null) {
      if (wait <= MAX_RATE_LIMIT_WAIT_MS && attempt < MAX_RETRIES) {
        log(`rate limited, retrying in ${Math.ceil(wait / 1000)}s`);
        await sleep(wait);
        return gh(pathname, attempt + 1);
      }
      throw new ApiError('rate limit exceeded', res.status);
    }
  }

  if (res.status >= 500 && attempt < MAX_RETRIES) {
    await sleep(1000 * 2 ** attempt);
    return gh(pathname, attempt + 1);
  }

  if (!res.ok) throw new ApiError(`GitHub API responded ${res.status}`, res.status);
  return res.json();
}

/* ----------------------------------------------------------------------------
 * Markdown helpers
 * ------------------------------------------------------------------------- */

const dateFormat = new Intl.DateTimeFormat('en-GB', {
  day: 'numeric',
  month: 'short',
  year: 'numeric',
  timeZone: 'UTC',
});

const formatDate = (iso) => (iso ? dateFormat.format(new Date(iso)) : '—');

function cell(value) {
  return String(value ?? '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

const linkText = (value) => cell(value).replace(/\[/g, '\\[').replace(/\]/g, '\\]');

function truncate(text, max) {
  if (!text) return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, max - 1).trimEnd()}…` : clean;
}

const isGitHubUrl = (url) => typeof url === 'string' && url.startsWith('https://github.com/');

/* ----------------------------------------------------------------------------
 * Section: selected projects (explicit allowlist only)
 * ------------------------------------------------------------------------- */

function normaliseAllowlist(config) {
  const entries = config.projects?.allowlist ?? [];
  if (!Array.isArray(entries)) throw new Error('projects.allowlist must be an array');

  const seen = new Set();
  const result = [];
  for (const raw of entries) {
    if (typeof raw !== 'string') continue;
    const entry = raw.trim();
    const full = REPO_NAME.test(entry) ? `${config.username}/${entry}` : entry;
    if (!FULL_NAME.test(full)) {
      warn('ignored an allowlist entry that is not a valid repository name');
      continue;
    }
    const key = full.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(full);
    }
  }
  return result;
}

async function buildProjects(config) {
  const allowlist = normaliseAllowlist(config);
  if (allowlist.length === 0) {
    log('projects: allowlist is empty, section hidden');
    return '';
  }

  const repos = [];
  let skipped = 0;
  for (const fullName of allowlist) {
    const repo = await gh(`/repos/${fullName}`);
    // Only ever publish repositories that are public right now.
    if (!repo || repo.private || (repo.visibility && repo.visibility !== 'public')) {
      skipped += 1;
      continue;
    }
    repos.push(repo);
  }

  if (skipped) warn(`projects: ${skipped} allowlisted repositor${skipped === 1 ? 'y was' : 'ies were'} skipped (not found or not public)`);
  log(`projects: ${repos.length} shown`);
  if (repos.length === 0) return '';

  const rows = repos.map((repo) =>
    [
      `[${linkText(repo.name)}](${repo.html_url})`,
      cell(truncate(repo.description, DESCRIPTION_MAX)) || '—',
      cell(repo.language) || '—',
      String(repo.stargazers_count ?? 0),
      formatDate(repo.pushed_at),
    ].join(' | '),
  );

  return [
    '### Selected projects',
    '',
    '| Project | Description | Language | Stars | Updated |',
    '| :-- | :-- | :-- | --: | :-- |',
    ...rows.map((row) => `| ${row} |`),
  ].join('\n');
}

/* ----------------------------------------------------------------------------
 * Section: open-source contributions (merged PRs to public repositories)
 * ------------------------------------------------------------------------- */

function repoFromApiUrl(url) {
  const match = /\/repos\/([^/]+)\/([^/]+)$/.exec(url ?? '');
  return match ? { owner: match[1], name: match[2], fullName: `${match[1]}/${match[2]}` } : null;
}

async function searchMergedPullRequests(username) {
  const query = encodeURIComponent(`is:pr is:merged is:public author:${username}`);
  const items = [];

  for (let page = 1; page <= SEARCH_MAX_PAGES; page += 1) {
    const data = await gh(
      `/search/issues?q=${query}&sort=updated&order=desc&per_page=${SEARCH_PAGE_SIZE}&page=${page}`,
    );
    const batch = data?.items ?? [];
    items.push(...batch);
    if (batch.length < SEARCH_PAGE_SIZE || items.length >= (data?.total_count ?? 0)) break;
  }
  return items;
}

async function buildContributions(config) {
  const username = config.username;
  const limit = Math.max(1, Math.min(Number(config.contributions?.limit) || 5, 20));
  const includeOwn = Boolean(config.contributions?.includeOwnRepos);
  const excluded = new Set(
    (config.contributions?.excludeRepos ?? []).map((name) => String(name).toLowerCase()),
  );

  const items = await searchMergedPullRequests(username);

  const candidates = [];
  for (const item of items) {
    const repo = repoFromApiUrl(item.repository_url);
    if (!repo || !item.pull_request || !isGitHubUrl(item.html_url)) continue;
    if (excluded.has(repo.fullName.toLowerCase())) continue;
    candidates.push({
      repo,
      external: repo.owner.toLowerCase() !== username.toLowerCase(),
      title: item.title,
      url: item.html_url,
      number: item.number,
      mergedAt: item.pull_request.merged_at ?? null,
    });
  }

  // Contributions to repositories owned by other users or organisations come first.
  const external = candidates.filter((c) => c.external);
  const own = includeOwn ? candidates.filter((c) => !c.external) : [];

  const byMergeDate = (a, b) => (b.mergedAt ?? '').localeCompare(a.mergedAt ?? '');
  const ranked = [...external.sort(byMergeDate), ...own.sort(byMergeDate)];

  // The search API may omit merged_at; fill it in for the entries we will show.
  const selected = [];
  for (const candidate of ranked) {
    if (selected.length >= limit) break;
    if (!candidate.mergedAt) {
      const pr = await gh(`/repos/${candidate.repo.fullName}/pulls/${candidate.number}`);
      if (!pr?.merged_at) continue;
      candidate.mergedAt = pr.merged_at;
    }
    selected.push(candidate);
  }

  log(`contributions: ${selected.length} shown (${external.length} external found)`);
  if (selected.length === 0) return '';

  const rows = selected.map((c) =>
    [
      `[${linkText(c.repo.fullName)}](https://github.com/${c.repo.fullName})`,
      `[${linkText(c.title)}](${c.url})`,
      formatDate(c.mergedAt),
    ].join(' | '),
  );

  return [
    '### Open-source contributions',
    '',
    '| Repository | Pull request | Merged |',
    '| :-- | :-- | :-- |',
    ...rows.map((row) => `| ${row} |`),
  ].join('\n');
}

/* ----------------------------------------------------------------------------
 * README section replacement
 * ------------------------------------------------------------------------- */

function sectionPattern(name) {
  return new RegExp(`(<!-- AUTO:${name}:start -->)([\\s\\S]*?)(<!-- AUTO:${name}:end -->)`);
}

function replaceSection(readme, name, content) {
  const pattern = sectionPattern(name);
  if (!pattern.test(readme)) throw new Error(`markers for section "${name}" not found in README`);
  const body = content ? `\n${content}\n` : '\n';
  return readme.replace(pattern, (_, start, __, end) => `${start}${body}${end}`);
}

/* ----------------------------------------------------------------------------
 * Main
 * ------------------------------------------------------------------------- */

async function main() {
  const config = JSON.parse(await readFile(path.join(ROOT, 'profile.config.json'), 'utf8'));
  if (!config.username || !/^[A-Za-z0-9-]+$/.test(config.username)) {
    throw new Error('profile.config.json: "username" is missing or invalid');
  }

  const readmePath = path.join(ROOT, config.readme ?? 'README.md');
  const original = await readFile(readmePath, 'utf8');
  let readme = original;

  const sections = [
    ['projects', buildProjects],
    ['contributions', buildContributions],
  ];

  for (const [name, build] of sections) {
    // Fail fast on missing markers before calling the API.
    if (!sectionPattern(name).test(readme)) {
      throw new Error(`markers for section "${name}" not found in README`);
    }
    try {
      readme = replaceSection(readme, name, await build(config));
    } catch (error) {
      const reason = error instanceof ApiError ? error.message : error.name;
      warn(`${name}: update failed (${reason}); previous content kept`);
    }
  }

  const changed = readme !== original;
  if (changed && !DRY_RUN) await writeFile(readmePath, readme);

  if (DRY_RUN && changed) process.stdout.write(`\n--- README preview ---\n${readme}`);
  log(changed ? 'README updated' : 'README unchanged');

  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, `changed=${changed}\n`);
  }
}

main().catch((error) => {
  console.error(`update-profile: ${error.message}`);
  process.exit(1);
});
