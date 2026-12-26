// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Generic company career page scraper using Playwright
// For companies that don't have standard ATS APIs but have public career pages
// Uses the existing browser-extract infrastructure

import { fetchJson as defaultFetchJson, fetchText as defaultFetchText } from './_http.mjs';
import { rejectPrivateOrInvalid } from './_ip-guard.mjs';

const GENERIC_TIMEOUT_MS = 30_000;
const LISTING_WAIT_MS = 3_000;

// Common selectors for job listing links across various career pages
const JOB_LINK_SELECTORS = [
  'a[href*="/job/"]',
  'a[href*="/careers/"]',
  'a[href*="/jobs/"]',
  'a[href*="/position/"]',
  'a[href*="/opening/"]',
  'a[href*="/vacancy/"]',
  'a[href*="/opportunity/"]',
  '[data-testid*="job"] a',
  '[data-cy*="job"] a',
  '.job-title a',
  '.job-link',
  '.career-link',
  'article a[href]',
  '.listing a[href]',
  '.posting a[href]',
];

// Selectors to exclude (navigation, not job postings)
const EXCLUDE_SELECTORS = [
  'nav a',
  'header a',
  'footer a',
  '.pagination a',
  '.social a',
  'a[href*="linkedin"]',
  'a[href*="twitter"]',
  'a[href*="facebook"]',
  'a[href*="instagram"]',
  'a[href*="youtube"]',
];

/**
 * Check if a URL looks like a job posting
 */
function looksLikeJobUrl(href, baseUrl) {
  try {
    const url = new URL(href, baseUrl);
    const path = url.pathname.toLowerCase();
    
    // Must be same domain
    if (url.origin !== new URL(baseUrl).origin) return false;
    
    // Common job path patterns
    const jobPatterns = [
      '/job/', '/jobs/', '/career/', '/careers/', '/position/', '/positions/',
      '/opening/', '/openings/', '/vacancy/', '/vacancies/', '/opportunity/',
      '/opportunities/', '/apply/', '/job-detail/', '/jobview/', '/job-view/',
      '/requisition/', '/req/', '/posting/', '/postings/'
    ];
    
    if (!jobPatterns.some(p => path.includes(p))) return false;
    
    // Exclude obvious non-job pages
    const excludePatterns = [
      '/search', '/filter', '/category', '/tag', '/location', '/department',
      '/team', '/login', '/signin', '/register', '/signup', '/contact',
      '/about', '/privacy', '/terms', '/cookie', '/sitemap', '/rss', '/feed'
    ];
    
    if (excludePatterns.some(p => path.includes(p))) return false;
    
    return true;
  } catch {
    return false;
  }
}

/**
 * Extract job title from link element
 */
function extractJobTitle(element) {
  // Try various title sources
  const text = element.textContent?.trim();
  const titleAttr = element.getAttribute('title') || element.getAttribute('aria-label');
  const dataTitle = element.dataset.title || element.dataset.jobTitle;
  
  return dataTitle || titleAttr || text || '';
}

/**
 * Scrape a generic company career page for job listings
 */
async function scrapeGenericCareerPage(url, { fetchJson = defaultFetchJson, fetchText = defaultFetchText } = {}) {
  // We'll use Playwright via dynamic import
  const { chromium } = await import('playwright');
  
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage']
  });
  
  const context = await browser.newContext({
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
    viewport: { width: 1920, height: 1080 },
    locale: 'en-US',
    timezoneId: 'America/Los_Angeles',
  });
  
  const page = await context.newPage();
  
  try {
    // Block unnecessary resources to speed up
    await page.route('**/*', (route) => {
      const resourceType = route.request().resourceType();
      if (['image', 'stylesheet', 'font', 'media'].includes(resourceType)) {
        route.abort();
      } else {
        route.continue();
      }
    });
    
    // Navigate to the career page
    const response = await page.goto(url, { 
      waitUntil: 'domcontentloaded', 
      timeout: GENERIC_TIMEOUT_MS 
    });
    
    if (!response || response.status() >= 400) {
      throw new Error(`HTTP ${response?.status() || 'failed'}: ${url}`);
    }
    
    // Wait for dynamic content to load
    await page.waitForTimeout(LISTING_WAIT_MS);
    
    // Try to find job links using multiple strategies
    const jobs = await page.evaluate((selectors, excludeSelectors, baseUrl) => {
      const results = [];
      const seen = new Set();
      
      // Try each selector
      for (const selector of selectors) {
        try {
          const elements = document.querySelectorAll(selector);
          for (const el of elements) {
            const href = el.getAttribute('href');
            if (!href) continue;
            
            // Resolve relative URLs
            let fullUrl;
            try {
              fullUrl = new URL(href, baseUrl).href;
            } catch {
              continue;
            }
            
            // Skip if already seen
            if (seen.has(fullUrl)) continue;
            
            // Check if it looks like a job URL
            const path = new URL(fullUrl).pathname.toLowerCase();
            const jobPatterns = ['/job/', '/career/', '/position/', '/opening/', '/vacancy/', '/opportunity/', '/apply/', '/job-detail/', '/requisition/', '/posting/'];
            const isJob = jobPatterns.some(p => path.includes(p));
            
            if (!isJob) continue;
            
            // Exclude patterns
            const excludePatterns = ['/search', '/filter', '/category', '/tag', '/login', '/contact', '/about', '/privacy', '/terms'];
            if (excludePatterns.some(p => path.includes(p))) continue;
            
            // Extract title
            const title = el.textContent?.trim() || el.getAttribute('title') || el.getAttribute('aria-label') || el.dataset.title || '';
            
            if (title && title.length > 3) {
              seen.add(fullUrl);
              results.push({
                title: title.slice(0, 200),
                url: fullUrl,
                location: '' // Will need to extract from detail page
              });
            }
          }
        } catch (e) {
          // Selector failed, continue
        }
      }
      
      return results;
    }, JOB_LINK_SELECTORS, EXCLUDE_SELECTORS, url);
    
    // Deduplicate
    const uniqueJobs = [];
    const seenUrls = new Set();
    for (const job of jobs) {
      if (!seenUrls.has(job.url)) {
        seenUrls.add(job.url);
        uniqueJobs.push(job);
      }
    }
    
    return uniqueJobs;
    
  } finally {
    await browser.close();
  }
}

/**
 * Provider interface for generic career pages
 */
export const genericCareerProvider = {
  id: 'generic-career',
  
  detect(entry) {
    // Only claim entries explicitly marked with this provider
    if (entry.provider === 'generic-career') {
      const url = entry.careers_url || entry.url;
      if (typeof url === 'string' && url.startsWith('http')) {
        return { url };
      }
    }
    return null;
  },
  
  async fetch(entry, ctx) {
    const url = entry.careers_url || entry.url;
    if (!url) return [];
    
    const fetchJson = ctx?.fetchJson || (await import('./_http.mjs')).fetchJson;
    const fetchText = ctx?.fetchText || (await import('./_http.mjs')).fetchText;
    
    try {
      const jobs = await scrapeGenericCareerPage(url, { fetchJson, fetchText });
      return jobs.map(job => ({
        title: job.title,
        url: job.url,
        location: job.location || entry.location_filter || '',
        company: entry.name,
        source: 'generic-career'
      }));
    } catch (err) {
      console.error(`generic-career: failed for ${entry.name}:`, err.message);
      return [];
    }
  }
};

export default genericCareerProvider;