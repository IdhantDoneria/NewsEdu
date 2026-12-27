/** Crawlers may read the pages, not the API: every API call costs compute and some cost a model call. */
export default function robots() {
  return { rules: { userAgent: '*', allow: '/', disallow: '/api/' } };
}
