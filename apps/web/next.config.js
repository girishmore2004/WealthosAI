/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  transpilePackages: ["@wealthos/types"],
  // Every AI feature now lives in the one AI Agent (chat tools + the statement-import workspace).
  // The older single-feature pages are kept in the codebase but send visitors (and old bookmarks)
  // to the agent, so there is one place to go. Temporary redirects: easy to undo.
  async redirects() {
    return [
      { source: "/coach", destination: "/ai-agent", permanent: false },
      { source: "/ai-search", destination: "/ai-agent", permanent: false },
      { source: "/scenario-studio", destination: "/ai-agent", permanent: false },
      { source: "/copilot-ingestion", destination: "/ai-agent", permanent: false },
    ];
  },
};

module.exports = nextConfig;
