/** `value` with every regular-expression special character escaped, for a literal match inside a RegExp or $regex. */
export const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
