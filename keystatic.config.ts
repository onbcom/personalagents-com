import { config, fields, collection } from '@keystatic/core';

export default config({
  storage: {
    kind: 'local',
  },
  collections: {
    articles: collection({
      label: 'Articles',
      slugField: 'title',
      path: 'src/content/articles/*',
      format: { contentField: 'content' },
      schema: {
        title: fields.slug({ name: { label: 'Title' } }),
        publishDate: fields.date({ label: 'Publish date' }),
        excerpt: fields.text({ label: 'Excerpt', multiline: true }),
        category: fields.select({
          label: 'Category',
          options: [
            { label: 'Guides', value: 'guides' },
            { label: 'Directory', value: 'directory' },
            { label: 'Use cases', value: 'use-cases' },
            { label: 'Privacy', value: 'privacy' },
          ],
          defaultValue: 'guides',
        }),
        featuredImage: fields.image({
          label: 'Featured image',
          directory: 'public/images',
          publicPath: '/images/',
        }),
        content: fields.markdoc({ label: 'Content' }),
      },
    }),

    personas: collection({
      label: 'Personas',
      slugField: 'persona',
      path: 'src/content/personas/*',
      format: { contentField: 'content' },
      schema: {
        persona: fields.slug({ name: { label: 'Persona name' } }),
        heroSubhead: fields.text({ label: 'Hero subhead', multiline: true }),
        topBenefits: fields.array(fields.text({ label: 'Benefit' }), {
          label: 'Top 3 benefits',
          itemLabel: props => props.value,
        }),
        recommendedStack: fields.text({ label: 'Recommended agent stack', multiline: true }),
        caseStudyText: fields.text({ label: 'Case study text', multiline: true }),
        content: fields.markdoc({ label: 'Body (optional)' }),
      },
    }),

    tools: collection({
      label: 'Tools',
      slugField: 'title',
      path: 'src/content/tools/*',
      format: { contentField: 'content' },
      schema: {
        title: fields.slug({ name: { label: 'Title' } }),
        description: fields.text({ label: 'Description', multiline: true }),
        content: fields.markdoc({ label: 'Content' }),
      },
    }),
  },
});
