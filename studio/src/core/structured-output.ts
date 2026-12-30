import { z } from 'zod';

// Only project the provider's constrained-output subset. Local parsing still enforces
// refinements (grounding, length and coverage), which are not provider instructions.
function fieldSchema(field: unknown): object {
  if (field instanceof z.ZodString) return { type: 'string' };
  if (field instanceof z.ZodBoolean) return { type: 'boolean' };
  if (field instanceof z.ZodNull) return { type: 'null' };
  if (field instanceof z.ZodNullable) return { anyOf: [fieldSchema(field.unwrap()), { type: 'null' }] };
  if (field instanceof z.ZodEnum) return { type: 'string', enum: field.options };
  if (field instanceof z.ZodArray) return { type: 'array', items: fieldSchema(field.element) };
  if (field instanceof z.ZodUnion) return { anyOf: field.options.map(fieldSchema) };
  if (field instanceof z.ZodEffects) return fieldSchema(field.innerType());
  if (field instanceof z.ZodObject) return responseSchema(field);
  throw new Error('Unsupported structured response field.');
}

export function responseSchema(row: z.AnyZodObject) {
  const fields = Object.entries(row.shape).map(([name, field]) => [name, fieldSchema(field)] as const);
  return {
    type: 'object', additionalProperties: false, required: Object.keys(row.shape), properties: Object.fromEntries(fields),
  };
}

// Match the longest label once, including joined spellings, without rewriting the replacement itself.
export function blindIdentities(identities: string[], facts: string[] = []) {
  const alternatives = [...new Set(identities.filter(name => name && !/^\d+$/.test(name)))]
    .sort((a, b) => b.length - a.length)
    .map(name => {
      const literal = name.replace(/[.*+?^\x24{}()|[\]\\]/g, '\\$&');
      return /[^-_ ]/.test(literal) ? literal.replace(/[-_ ]+/g, '[-_ ]*') : literal;
    }).join('|');
  const labels = alternatives && new RegExp('(?<![\\p{L}\\p{N}_-])(?:' + alternatives + ')(?![\\p{L}\\p{N}_-])', 'giu');
  // A literal already in the supplied rubric carries no new identity information.
  const terms = new Set(labels ? facts.flatMap(f => f.match(labels) ?? []).map(m => m.toLowerCase()) : []);
  return (text: string) => labels ? text.replace(labels, m => terms.has(m.toLowerCase()) ? m : '[workflow]') : text;
}
