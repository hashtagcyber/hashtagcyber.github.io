import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const postSchema = z.object({
  title: z.string(),
  description: z.string().optional(),
  pubDate: z.coerce.date(),
  tags: z.array(z.string()).optional(),
});

// The glob loader uses each post's frontmatter `slug` as its id, which keeps
// the original mixed-case URLs.
const posts = (name: string) =>
  defineCollection({
    loader: glob({ pattern: '**/*.md', base: `./src/content/${name}` }),
    schema: postSchema,
  });

export const collections = {
  leadership: posts('leadership'),
  security: posts('security'),
  talks: posts('talks'),
};
