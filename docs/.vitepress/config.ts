import { defineConfig } from 'vitepress';

const guideItems = [
  { text: 'Quick Start', link: '/quick-start' },
  { text: 'Installation', link: '/installation' },
  { text: 'Deployment', link: '/deployment' },
  { text: 'Configuration', link: '/configuration' }
];

const productItems = [
  { text: 'How It Works', link: '/how-it-works' },
  { text: 'Features', link: '/features' },
  { text: 'Efficiency', link: '/efficiency' },
  { text: 'Media Processing', link: '/media-processing' },
  { text: 'The Context of an Analysis', link: '/ai-analysis-context' },
  { text: 'Security', link: '/security' }
];

const referenceItems = [
  { text: 'API', link: '/api' },
  { text: 'Telemetry', link: '/telemetry' },
  { text: 'Development', link: '/development' },
  { text: 'Troubleshooting', link: '/troubleshooting' },
  { text: 'FAQ', link: '/faq' }
];

export default defineConfig({
  title: 'Hypergram',
  description:
    'Documentation for Hypergram, the Postgres-backed, AI-aware gallery for your local folders.',
  lang: 'en-US',
  cleanUrls: true,
  lastUpdated: true,
  head: [
    ['link', { rel: 'icon', type: 'image/svg+xml', href: '/logo.svg' }],
    ['link', { rel: 'apple-touch-icon', href: '/logo.svg' }],
    ['meta', { name: 'theme-color', content: '#6366f1' }]
  ],
  themeConfig: {
    logo: '/logo.svg',
    siteTitle: 'Hypergram',
    search: {
      provider: 'local'
    },
    nav: [
      { text: 'Quick Start', link: '/quick-start' },
      { text: 'Installation', link: '/installation' },
      { text: 'Deployment', link: '/deployment' },
      { text: 'Configuration', link: '/configuration' },
      { text: 'How It Works', link: '/how-it-works' },
      { text: 'API', link: '/api' },
      { text: 'Security', link: '/security' },
      { text: 'Upstream', link: 'https://github.com/foldergram/foldergram' }
    ],
    socialLinks: [
      { icon: 'github', link: 'https://github.com/Talleyrand-34/hypergram' }
    ],
    sidebar: [
      {
        text: 'Guide',
        items: guideItems
      },
      {
        text: 'Product',
        items: productItems
      },
      {
        text: 'Reference',
        items: referenceItems
      }
    ],
    outline: {
      level: [2, 3],
      label: 'On this page'
    },
    footer: {
      message:
        'Released under the AGPL-3.0 License. Hypergram is a fork of Foldergram by Sajjad Ali.',
      copyright: 'Copyright © 2026 Sajjad Ali and the Hypergram contributors'
    }
  }
});
