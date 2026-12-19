// The kinds of document the editor offers for AI placement. Kept apart from
// ai-fields.ts so the browser bundle does not pull in the prompt and parser.
export const aiFieldPresets = ["general", "legal", "medical"] as const;

export type AiFieldPreset = (typeof aiFieldPresets)[number];
